use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use zeroize::Zeroizing;

use crate::security::{
    constant_time_eq, ensure_migration_recovered, key_verifier, load_security_config,
    normalize_legacy_lock_timeout, refresh_policy_mac_for_config, require_unlocked_key,
    save_security_config, security_status, set_unlocked_key, verify_policy_integrity, KdfAlgorithm,
    SecurityConfig, SecurityStatus, KEY_LEN,
};
use crate::{
    atomic_write, fsync_parent, lock_storage_ops, security_journal_path, try_lock_storage_ops,
};

/// Prefix of the error a platform backend returns when the credential store
/// has no biometric key. Only this means "removed"; transient prompt errors
/// (Windows Hello can also report 0x80070490) must never unenroll the user.
const BIOMETRIC_KEY_MISSING: &str = "Biometric credential is missing";

// Security limitation: biometric prompts gate the UI before the AES key is read
// from the OS credential store, but the key is not cryptographically bound to
// biometrics. On macOS, the Keychain item lacks biometric SecAccessControl, so
// same-user processes can read it without Touch ID. On Windows, the stored
// GenericCredential is protected only by the UserConsentVerifier UI gate.
// Treat this as defense-in-depth, not hardware-bound protection. A stronger
// implementation should use Secure Enclave access control on macOS and
// KeyCredentialManager or DPAPI-NG with Windows Hello on Windows.

pub fn is_available() -> bool {
    #[cfg(test)]
    {
        test_backend::is_available()
    }
    #[cfg(not(test))]
    {
        platform::is_available()
    }
}

#[cfg(test)]
mod test_backend {
    use super::KEY_LEN;
    use std::sync::{Mutex, OnceLock};
    use zeroize::Zeroizing;

    static STORED_KEY: OnceLock<Mutex<Option<Zeroizing<[u8; KEY_LEN]>>>> = OnceLock::new();

    fn stored_key() -> &'static Mutex<Option<Zeroizing<[u8; KEY_LEN]>>> {
        STORED_KEY.get_or_init(|| Mutex::new(None))
    }

    pub fn is_available() -> bool {
        true
    }

    pub fn store_key(key: &[u8; KEY_LEN]) -> Result<(), String> {
        let mut stored = stored_key()
            .lock()
            .map_err(|_| "Test biometric backend is unavailable".to_string())?;
        *stored = Some(Zeroizing::new(*key));
        Ok(())
    }

    pub fn retrieve_key() -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
        let stored = stored_key()
            .lock()
            .map_err(|_| "Test biometric backend is unavailable".to_string())?;
        stored
            .as_ref()
            .map(|key| Zeroizing::new(**key))
            .ok_or_else(|| super::BIOMETRIC_KEY_MISSING.to_string())
    }

    pub fn remove_key() {
        if let Ok(mut stored) = stored_key().lock() {
            *stored = None;
        }
    }

    pub fn has_stored_key() -> Result<bool, String> {
        let stored = stored_key()
            .lock()
            .map_err(|_| "Test biometric backend is unavailable".to_string())?;
        Ok(stored.is_some())
    }
}

fn store_key(key: &[u8; KEY_LEN]) -> Result<(), String> {
    #[cfg(test)]
    {
        test_backend::store_key(key)
    }
    #[cfg(not(test))]
    {
        platform::store_key(key)
    }
}

fn retrieve_key(window: Option<&tauri::Window>) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    #[cfg(test)]
    {
        let _ = window;
        test_backend::retrieve_key()
    }
    #[cfg(not(test))]
    {
        platform::retrieve_key(window)
    }
}

fn remove_key() {
    #[cfg(test)]
    {
        test_backend::remove_key();
    }
    #[cfg(not(test))]
    {
        platform::remove_key();
    }
}

fn has_stored_key() -> Result<bool, String> {
    #[cfg(test)]
    {
        test_backend::has_stored_key()
    }
    #[cfg(not(test))]
    {
        platform::has_stored_key()
    }
}

/// Remove the biometric key and prove it is no longer present.
///
/// Credential-store deletion APIs can fail silently (for example, because the
/// Keychain is unavailable). Destructive security operations must not report
/// success until a non-prompting presence check confirms the key is gone.
pub fn clear_stored_key_verified() -> Result<(), String> {
    remove_key();
    if has_stored_key()? {
        Err(
            "The stored biometric key could not be removed from the system credential store. \
             Remove it manually before using this device again."
                .to_string(),
        )
    } else {
        Ok(())
    }
}

/// What a pending cleanup journal means for the stored credential.
///
/// The distinction matters because the committed configuration is only
/// sometimes evidence about the credential. When a transition can still roll
/// back to an enrolled state, `biometric_enrolled = true` proves the key is
/// still wanted. When the caller has already destroyed vault state, no config
/// bit can justify keeping the key.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum BiometricCleanupMode {
    /// Remove the credential unless the committed config still claims enrollment.
    ClearUnlessEnrolled,
    /// Remove the credential regardless of what the config claims.
    ClearUnconditionally,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct BiometricCleanupJournal {
    v: u8,
    mode: BiometricCleanupMode,
}

fn biometric_cleanup_journal_path<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<std::path::PathBuf, String> {
    let security_journal = security_journal_path(app)?;
    let parent = security_journal
        .parent()
        .ok_or_else(|| "Security journal has no parent directory".to_string())?;
    Ok(parent.join("biometric-cleanup.journal"))
}

fn write_biometric_cleanup_journal<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    mode: BiometricCleanupMode,
) -> Result<(), String> {
    let journal = serde_json::to_string_pretty(&BiometricCleanupJournal { v: 1, mode })
        .map_err(|err| err.to_string())?;
    atomic_write(&biometric_cleanup_journal_path(app)?, &journal)
}

fn remove_biometric_cleanup_journal<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<(), String> {
    let path = biometric_cleanup_journal_path(app)?;
    match std::fs::remove_file(&path) {
        Ok(()) => fsync_parent(&path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!(
            "Failed to remove biometric cleanup journal '{}': {}",
            path.display(),
            err
        )),
    }
}

/// Check the policy tag before a cleanup re-signs it.
///
/// Only an open vault holds the key that can verify the tag. A locked cleanup
/// has no key, so it falls through to `refresh_policy_mac_for_config`, which
/// drops the tag instead of signing it.
fn verify_policy_before_resign(config: &SecurityConfig) -> Result<(), String> {
    if !config.encryption_enabled {
        return Ok(());
    }
    match require_unlocked_key() {
        Ok(key) => verify_policy_integrity(config, &key),
        Err(_) => Ok(()),
    }
}

/// Complete credential cleanup recorded before a biometric state transition.
/// The journal is removed last, making both enrollment rollback and disablement
/// recoverable across crashes and credential-store failures.
pub(crate) fn recover_pending_biometric_cleanup<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<(), String> {
    let path = biometric_cleanup_journal_path(app)?;
    if !path.exists() {
        return Ok(());
    }
    let raw = std::fs::read_to_string(&path).map_err(|err| {
        format!(
            "Biometric cleanup journal '{}' is unreadable and was retained: {}",
            path.display(),
            err
        )
    })?;
    let journal: BiometricCleanupJournal = serde_json::from_str(&raw).map_err(|err| {
        format!(
            "Biometric cleanup journal '{}' is invalid and was retained: {}",
            path.display(),
            err
        )
    })?;
    if journal.v != 1 {
        return Err(format!(
            "Unsupported biometric cleanup journal version {}; journal retained",
            journal.v
        ));
    }

    let mut config = load_security_config(app)?;
    match journal.mode {
        BiometricCleanupMode::ClearUnlessEnrolled if config.biometric_enrolled => {
            // The committed configuration still claims enrollment, so the
            // transition rolled back and the key is still the one that config
            // describes. Retaining it keeps config and credential consistent.
        }
        BiometricCleanupMode::ClearUnlessEnrolled => {
            clear_stored_key_verified()?;
        }
        BiometricCleanupMode::ClearUnconditionally => {
            if config.biometric_enrolled {
                // Verify before re-signing: a tampered policy must never be
                // re-signed as if it were the state the user chose.
                verify_policy_before_resign(&config)?;
                config.biometric_enrolled = false;
                refresh_policy_mac_for_config(&mut config);
                save_security_config(app, &config)?;
            }
            clear_stored_key_verified()?;
        }
    }

    remove_biometric_cleanup_journal(app)
}

/// Record that a transition is moving to `biometric_enrolled = false` but may
/// still roll back. Use only where a surviving `biometric_enrolled = true`
/// genuinely means the old credential is still the correct one.
pub(crate) fn journal_cleanup_unless_enrolled<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<(), String> {
    write_biometric_cleanup_journal(app, BiometricCleanupMode::ClearUnlessEnrolled)
}

/// Record that the credential must go no matter what the configuration says.
///
/// Callers that have already discarded vault data or key material cannot treat
/// a surviving `biometric_enrolled = true` as evidence, because that bit may
/// simply be the stale configuration they failed to overwrite.
pub(crate) fn journal_unconditional_cleanup<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<(), String> {
    write_biometric_cleanup_journal(app, BiometricCleanupMode::ClearUnconditionally)
}

fn disable_biometric_durably<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    journal_unconditional_cleanup(app)?;
    crate::security::recover_interrupted_migration(app)
}

/// Enrollments made before 0.11.1 used a roaming (ENTERPRISE) credential on
/// Windows. Rewrite it with the local-only policy after a verified unlock.
fn refresh_key_persistence(key: &[u8; KEY_LEN]) -> Result<(), String> {
    #[cfg(all(target_os = "windows", not(test)))]
    {
        platform::rewrite_key(key)
            .map_err(|err| format!("Failed to make the biometric credential local-only: {err}"))
    }
    #[cfg(not(all(target_os = "windows", not(test))))]
    {
        let _ = key;
        Ok(())
    }
}

// The biometric commands take the blocking storage lock and may wait on an OS
// prompt, so they run on the blocking pool rather than a Tokio worker thread.
#[tauri::command]
pub(crate) async fn enable_biometric(app: tauri::AppHandle) -> Result<SecurityStatus, String> {
    crate::security::run_blocking(move || {
        // Enabling stores the vault key in the OS credential store, exactly as
        // disabling removes it. A renderer call alone must not be able to
        // persist that key without a fresh native user decision.
        if !crate::security::confirm_security_state_change(
            &app,
            "Enable Biometric Unlock",
            "The vault key will be stored in the system credential store so this device can unlock encrypted storage. Continue?",
            "Enable Biometric Unlock",
        ) {
            return Err(crate::security::SECURITY_CONFIRMATION_CANCELLED.to_string());
        }
        enable_biometric_inner(&app)
    })
    .await
}

fn enable_biometric_inner(app: &tauri::AppHandle) -> Result<SecurityStatus, String> {
    let app = app.clone();
    let _guard = try_lock_storage_ops()?;
    ensure_migration_recovered()?;
    let mut config = load_security_config(&app)?;
    if !config.encryption_enabled {
        return Err("Encryption is not enabled".to_string());
    }
    if config.biometric_enrolled {
        return Ok(security_status(&config));
    }
    if !is_available() {
        return Err("Biometric authentication is not available on this device".to_string());
    }

    // Record rollback intent before placing the key in the credential store. If
    // the process dies before the config commit, startup removes the key; if the
    // committed config says enrolled, recovery knows the enrollment succeeded.
    let key = require_unlocked_key()?;
    // Do not launder a policy file that was edited after this vault was opened.
    verify_policy_integrity(&config, &key)?;
    write_biometric_cleanup_journal(&app, BiometricCleanupMode::ClearUnlessEnrolled)?;
    if let Err(store_error) = store_key(&key) {
        let cleanup = crate::security::recover_interrupted_migration(&app);
        return match cleanup {
            Ok(()) => Err(store_error),
            Err(cleanup_error) => Err(format!(
                "{}. Biometric rollback also failed: {}",
                store_error, cleanup_error
            )),
        };
    }

    config.biometric_enrolled = true;
    refresh_policy_mac_for_config(&mut config);
    let save_result = save_security_config(&app, &config);
    let cleanup_result = crate::security::recover_interrupted_migration(&app);
    if let Err(save_error) = save_result {
        return match cleanup_result {
            Ok(()) => Err(save_error),
            Err(cleanup_error) => Err(format!(
                "{}. Biometric enrollment recovery also failed: {}",
                save_error, cleanup_error
            )),
        };
    }
    cleanup_result?;
    Ok(security_status(&config))
}

#[tauri::command]
pub(crate) async fn disable_biometric(app: tauri::AppHandle) -> Result<SecurityStatus, String> {
    crate::security::run_blocking(move || {
        // Disabling biometric unlock removes the stored vault key from the OS
        // credential store. A renderer call alone must not be able to erase that
        // security state, so ask for a fresh native decision first.
        if !crate::security::confirm_security_state_change(
            &app,
            "Disable Biometric Unlock",
            "The stored vault key will be removed from the system credential store. You will need your password to unlock encrypted storage. Continue?",
            "Disable Biometric Unlock",
        ) {
            return Err(crate::security::SECURITY_CONFIRMATION_CANCELLED.to_string());
        }
        disable_biometric_inner(&app)
    })
    .await
}

fn disable_biometric_inner(app: &tauri::AppHandle) -> Result<SecurityStatus, String> {
    let app = app.clone();
    let _guard = try_lock_storage_ops()?;
    ensure_migration_recovered()?;
    // Persist intent first. Recovery commits `biometric_enrolled = false`,
    // removes the key, verifies absence, and only then clears the journal.
    disable_biometric_durably(&app)?;
    let config = load_security_config(&app)?;
    Ok(security_status(&config))
}

#[tauri::command]
pub(crate) async fn unlock_biometric(
    app: tauri::AppHandle,
    window: tauri::Window,
) -> Result<SecurityStatus, String> {
    crate::security::run_blocking(move || unlock_biometric_inner(&app, &window)).await
}

fn check_biometric_unlock_config(config: &crate::security::SecurityConfig) -> Result<(), String> {
    if !config.encryption_enabled || !config.biometric_enrolled {
        return Err("Biometric unlock is not configured".to_string());
    }
    // Argon2id rekeying needs the password, which a biometric unlock does not
    // have. Refusing here (instead of deriving a new key from the biometric
    // key) keeps the stored verifier honest: the vault is upgraded by one
    // password unlock, after which biometric works normally again.
    if config.kdf != KdfAlgorithm::Argon2id {
        return Err(
            "Biometric unlock requires a one-time password unlock to upgrade encrypted storage after updating S3 Sidekick. Unlock with your password once, then biometric unlock will work again."
                .to_string(),
        );
    }
    Ok(())
}

fn unlock_biometric_inner(
    app: &tauri::AppHandle,
    window: &tauri::Window,
) -> Result<SecurityStatus, String> {
    let app = app.clone();
    // Show the OS prompt before taking the global storage lock: holding it
    // through Touch ID / Windows Hello would stall every other storage command
    // for as long as the prompt stays open.
    {
        let _meta = crate::lock_storage_meta()?;
        check_biometric_unlock_config(&load_security_config(&app)?)?;
    }
    let retrieved = retrieve_key(Some(window));

    // Wait for the lock like password unlock does (this runs on the blocking
    // pool). The non-blocking form is for settings changes; for an unlock it
    // would refuse with a settings error whenever a transfer is running.
    let _guard = lock_storage_ops()?;
    // Re-read under the lock: enrollment or the vault may have changed while
    // the prompt was open.
    let config = load_security_config(&app)?;
    check_biometric_unlock_config(&config)?;

    let key = match retrieved {
        Ok(k) => k,
        Err(err) => {
            if err.starts_with(BIOMETRIC_KEY_MISSING) {
                disable_biometric_durably(&app)?;
                return Err(
                    "Biometric credential was removed from the system. Please unlock with your password and re-enable biometric unlock."
                        .to_string(),
                );
            }
            return Err(
                "Biometric authentication failed. Please try again or unlock with your password."
                    .to_string(),
            );
        }
    };

    let expected = B64
        .decode(&config.verifier)
        .map_err(|e| format!("Invalid verifier: {}", e))?;
    if expected.len() != KEY_LEN {
        disable_biometric_durably(&app)?;
        return Err("Invalid security configuration".to_string());
    }

    let computed = key_verifier(&key);
    if !constant_time_eq(&computed, &expected) {
        disable_biometric_durably(&app)?;
        return Err(
            "Stored biometric key is no longer valid. Please unlock with your password and re-enable biometric unlock."
                .to_string(),
        );
    }

    // The stored key proves vault possession the same way the password does,
    // so the policy tag can be checked before any protected data is served.
    verify_policy_integrity(&config, &key)?;

    refresh_key_persistence(&key)?;
    let config = finish_biometric_unlock(&app, &key, config)?;
    Ok(security_status(&config))
}

/// Finish a biometric unlock once the stored key has been verified.
///
/// Recovery can rewrite the committed configuration: a cleanup can unenroll
/// biometrics and a reset can disable encryption. The configuration is
/// therefore reloaded after recovery, and the unlock stops if encryption is no
/// longer enabled. Legacy auto-lock normalization runs as it does for password
/// unlock, so a schema-1 "never" is not re-signed as a deliberate choice.
pub(crate) fn finish_biometric_unlock<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    key: &Zeroizing<[u8; KEY_LEN]>,
    config: SecurityConfig,
) -> Result<SecurityConfig, String> {
    let mut config = config;
    normalize_legacy_lock_timeout(&mut config);
    let timeout = config.lock_timeout_minutes as u64 * 60;
    set_unlocked_key(Some(**key), timeout)?;
    if let Err(err) = crate::security::recover_interrupted_migration(app) {
        let _ = set_unlocked_key(None, 0);
        return Err(err);
    }
    let mut config = match load_security_config(app) {
        Ok(config) => config,
        Err(err) => {
            let _ = set_unlocked_key(None, 0);
            return Err(err);
        }
    };
    if !config.encryption_enabled {
        let _ = set_unlocked_key(None, 0);
        return Err(
            "Encrypted storage changed while unlocking. Unlock with your password instead."
                .to_string(),
        );
    }
    normalize_legacy_lock_timeout(&mut config);
    if let Err(err) = crate::security::adopt_legacy_plaintext_files(app, &mut config) {
        let _ = set_unlocked_key(None, 0);
        return Err(err);
    }
    // Upgrade a legacy configuration and re-sign flags changed by adoption.
    // Best-effort for the same reason as password unlock.
    let previous_mac = config.policy_mac.clone();
    refresh_policy_mac_for_config(&mut config);
    if config.policy_mac != previous_mac {
        let _ = save_security_config(app, &config);
    }
    Ok(config)
}

// ---------------------------------------------------------------------------
// macOS: Keychain with biometric access control + LAContext availability check
// ---------------------------------------------------------------------------
#[cfg(all(target_os = "macos", not(test)))]
mod platform {
    use super::KEY_LEN;
    use core_foundation::base::{kCFAllocatorDefault, CFRelease, TCFType};
    use core_foundation::data::CFData;
    use core_foundation::string::CFString;
    use security_framework_sys::base::errSecSuccess;
    use std::ffi::c_void;
    use std::ptr;
    use zeroize::Zeroizing;

    #[link(name = "LocalAuthentication", kind = "framework")]
    extern "C" {}

    extern "C" {
        static kSecClass: *const c_void;
        static kSecClassGenericPassword: *const c_void;
        static kSecAttrService: *const c_void;
        static kSecAttrAccount: *const c_void;
        static kSecValueData: *const c_void;
        static kSecReturnData: *const c_void;
        static kSecReturnAttributes: *const c_void;
        static kSecMatchLimit: *const c_void;
        static kSecMatchLimitOne: *const c_void;
        static kSecAttrAccessible: *const c_void;
        static kSecAttrAccessibleWhenUnlockedThisDeviceOnly: *const c_void;
        static kCFBooleanTrue: *const c_void;

        fn SecItemAdd(attributes: *const c_void, result: *mut *const c_void) -> i32;
        fn SecItemCopyMatching(query: *const c_void, result: *mut *const c_void) -> i32;
        fn SecItemDelete(query: *const c_void) -> i32;

        fn CFDictionaryCreateMutable(
            allocator: *const c_void,
            capacity: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> *mut c_void;

        fn CFDictionarySetValue(dict: *mut c_void, key: *const c_void, value: *const c_void);

        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
    }

    const SERVICE: &str = "run.rosie.s3-sidekick";
    const ACCOUNT: &str = "biometric-encryption-key";

    // Touch ID via LAContext avoids the keychain-access-groups entitlement.
    // Two correctness hazards are handled here:
    // 1. The reply block was wrongly tagged global, making Block_copy a no-op and
    //    leaving LocalAuthentication with a stack pointer after timeout. Blocks
    //    are now heap allocated and retained while the framework may call them.
    // 2. A single untagged result slot let a timed-out prompt satisfy a later
    //    unlock. Requests and replies now carry generations, and waiters accept
    //    only their own generation.

    use std::sync::atomic::{AtomicU64, Ordering};

    #[derive(Default)]
    struct AuthSlot {
        /// Generation the current waiter is expecting, if any.
        awaiting: Option<u64>,
        /// The most recent reply, tagged with the generation it belongs to.
        result: Option<(u64, bool)>,
    }

    struct AuthState {
        slot: std::sync::Mutex<AuthSlot>,
        condvar: std::sync::Condvar,
    }

    static AUTH_STATE: std::sync::OnceLock<AuthState> = std::sync::OnceLock::new();
    static AUTH_GENERATION: AtomicU64 = AtomicU64::new(1);
    /// Serialises authentication attempts so two prompts never overlap.
    static AUTH_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    const BLOCK_IS_GLOBAL: i32 = 1 << 28;
    const LA_POLICY_DEVICE_OWNER_AUTHENTICATION_WITH_BIOMETRICS: isize = 1;
    const AUTH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

    fn auth_state() -> &'static AuthState {
        AUTH_STATE.get_or_init(|| AuthState {
            slot: std::sync::Mutex::new(AuthSlot::default()),
            condvar: std::sync::Condvar::new(),
        })
    }

    /// Raw Objective-C block layout for the LAContext reply handler.
    ///
    /// `generation` is a captured variable: it identifies which request this
    /// block belongs to so the callback can be attributed correctly.
    #[repr(C)]
    struct LAReplyBlock {
        isa: *const c_void,
        flags: i32,
        reserved: i32,
        invoke: unsafe extern "C" fn(*mut LAReplyBlock, i8, *const c_void),
        descriptor: *const LAReplyBlockDesc,
        generation: u64,
    }

    #[repr(C)]
    struct LAReplyBlockDesc {
        reserved: usize,
        size: usize,
    }

    extern "C" {
        static _NSConcreteGlobalBlock: c_void;
    }

    static LA_REPLY_DESC: LAReplyBlockDesc = LAReplyBlockDesc {
        reserved: 0,
        size: std::mem::size_of::<LAReplyBlock>(),
    };

    fn lock_slot(m: &std::sync::Mutex<AuthSlot>) -> std::sync::MutexGuard<'_, AuthSlot> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Allocate one process-lifetime reply block tagged with `generation`.
    ///
    /// LocalAuthentication may retain its reference after invoking the callback,
    /// so callback completion is not proof that the allocation can be reused or
    /// mutated. Each prompt therefore receives a stable leaked block. Prompt
    /// creation is rare, and preserving framework-owned pointer validity is more
    /// important than reclaiming these few bytes.
    ///
    /// # Safety
    /// The returned pointer stays valid and immutable for the remainder of the process.
    unsafe fn allocate_reply_block(generation: u64) -> *mut LAReplyBlock {
        Box::into_raw(Box::new(LAReplyBlock {
            isa: &_NSConcreteGlobalBlock as *const c_void,
            flags: BLOCK_IS_GLOBAL,
            reserved: 0,
            invoke: la_reply_invoke,
            descriptor: &LA_REPLY_DESC,
            generation,
        }))
    }

    unsafe extern "C" fn la_reply_invoke(
        block: *mut LAReplyBlock,
        success: i8,
        _error: *const c_void,
    ) {
        let generation = if block.is_null() {
            0
        } else {
            (*block).generation
        };

        let state = auth_state();
        {
            let mut slot = lock_slot(&state.slot);
            // Only record a reply the current waiter is actually expecting.
            // Anything else belongs to an abandoned prompt and must be dropped.
            if slot.awaiting == Some(generation) {
                slot.result = Some((generation, success != 0));
                state.condvar.notify_all();
            }
        }
    }

    fn authenticate_touch_id() -> Result<(), String> {
        // One prompt at a time.
        let _serial = AUTH_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        let state = auth_state();
        let generation = AUTH_GENERATION.fetch_add(1, Ordering::Relaxed);

        // Each Objective-C call runs in its own autorelease pool so the objects
        // it autoreleases are freed per call, not when the surrounding thread
        // eventually drains its outermost pool.
        let ctx: objc2::rc::Retained<objc2::runtime::AnyObject> =
            objc2::rc::autoreleasepool(|_| -> Result<_, String> {
                unsafe {
                    let cls = objc2::runtime::AnyClass::get(c"LAContext")
                        .ok_or_else(|| "Touch ID not available".to_string())?;
                    let ctx: objc2::rc::Retained<objc2::runtime::AnyObject> =
                        objc2::msg_send![cls, new];
                    Ok(ctx)
                }
            })?;

        unsafe {
            let reason = CFString::new("Unlock S3 Sidekick encrypted storage");
            let block = allocate_reply_block(generation);

            {
                let mut slot = lock_slot(&state.slot);
                slot.awaiting = Some(generation);
                slot.result = None;
            }

            objc2::rc::autoreleasepool(|_| {
                let _: () = objc2::msg_send![
                    &*ctx,
                    evaluatePolicy: LA_POLICY_DEVICE_OWNER_AUTHENTICATION_WITH_BIOMETRICS,
                    localizedReason: reason.as_concrete_TypeRef() as *const c_void,
                    reply: block as *const c_void
                ];
            });

            let mut slot = lock_slot(&state.slot);
            let outcome = loop {
                if let Some((gen, success)) = slot.result.take() {
                    if gen == generation {
                        break Some(success);
                    }
                    // A reply for some other request; ignore and keep waiting.
                    continue;
                }
                let (next, wait_result) = state
                    .condvar
                    .wait_timeout(slot, AUTH_TIMEOUT)
                    .unwrap_or_else(|e| e.into_inner());
                slot = next;
                if wait_result.timed_out() && slot.result.is_none() {
                    break None;
                }
            };

            // Stop expecting a reply. Any callback that arrives from here on finds
            // no matching generation and is discarded.
            slot.awaiting = None;
            drop(slot);

            match outcome {
                Some(true) => Ok(()),
                Some(false) => Err("Touch ID authentication failed or was canceled".to_string()),
                None => {
                    // Tear the prompt down so it cannot linger and fire later.
                    objc2::rc::autoreleasepool(|_| {
                        let _: () = objc2::msg_send![&*ctx, invalidate];
                    });
                    Err("Touch ID authentication timed out".to_string())
                }
            }
        }
    }

    pub fn is_available() -> bool {
        objc2::rc::autoreleasepool(|_| unsafe {
            let cls = objc2::runtime::AnyClass::get(c"LAContext");
            let Some(cls) = cls else { return false };
            let ctx: objc2::rc::Retained<objc2::runtime::AnyObject> = objc2::msg_send![cls, new];
            let mut err: *mut objc2::runtime::AnyObject = ptr::null_mut();
            let can: objc2::runtime::Bool =
                objc2::msg_send![&*ctx, canEvaluatePolicy: 1_isize, error: &mut err];
            can.as_bool()
        })
    }

    unsafe fn new_dict() -> *mut c_void {
        CFDictionaryCreateMutable(
            kCFAllocatorDefault,
            0,
            &kCFTypeDictionaryKeyCallBacks as *const c_void,
            &kCFTypeDictionaryValueCallBacks as *const c_void,
        )
    }

    unsafe fn set_base_attrs(dict: *mut c_void) {
        let service = CFString::new(SERVICE);
        let account = CFString::new(ACCOUNT);
        CFDictionarySetValue(dict, kSecClass, kSecClassGenericPassword);
        CFDictionarySetValue(dict, kSecAttrService, service.as_concrete_TypeRef() as _);
        CFDictionarySetValue(dict, kSecAttrAccount, account.as_concrete_TypeRef() as _);
    }

    pub fn store_key(key: &[u8; KEY_LEN]) -> Result<(), String> {
        remove_key();

        unsafe {
            let dict = new_dict();
            set_base_attrs(dict);

            let data = CFData::from_buffer(key);
            CFDictionarySetValue(dict, kSecValueData, data.as_concrete_TypeRef() as _);
            CFDictionarySetValue(
                dict,
                kSecAttrAccessible,
                kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            );

            let status = SecItemAdd(dict, ptr::null_mut());
            CFRelease(dict);

            if status == errSecSuccess {
                Ok(())
            } else {
                Err(format!(
                    "Failed to store biometric key in Keychain (OSStatus {})",
                    status
                ))
            }
        }
    }

    pub fn retrieve_key(
        _window: Option<&tauri::Window>,
    ) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
        // Authenticate with Touch ID before reading the key from keychain
        authenticate_touch_id()?;

        unsafe {
            let dict = new_dict();
            set_base_attrs(dict);
            CFDictionarySetValue(dict, kSecReturnData, kCFBooleanTrue);
            CFDictionarySetValue(dict, kSecMatchLimit, kSecMatchLimitOne);

            let mut result: *const c_void = ptr::null();
            let status = SecItemCopyMatching(dict, &mut result);

            CFRelease(dict);

            if status != errSecSuccess || result.is_null() {
                if !result.is_null() {
                    CFRelease(result);
                }
                let msg = match status {
                    -128 => "Authentication was canceled".to_string(),
                    -25293 => "Authentication failed".to_string(),
                    // Only a stable item-not-found proves the credential was
                    // removed. errSecMissingEntitlement (-34018) is a signing /
                    // access-group configuration error; unenrolling on it would
                    // delete a perfectly valid key.
                    -25300 => {
                        format!("{} (OSStatus {})", super::BIOMETRIC_KEY_MISSING, status)
                    }
                    -34018 => format!(
                        "Biometric credential store is unavailable (missing entitlement, OSStatus {})",
                        status
                    ),
                    _ => format!("Biometric authentication failed (OSStatus {})", status),
                };
                return Err(msg);
            }

            let cf_data = CFData::wrap_under_create_rule(result as _);
            let bytes = cf_data.bytes();
            if bytes.len() != KEY_LEN {
                return Err("Invalid biometric key length".to_string());
            }

            let mut key = Zeroizing::new([0u8; KEY_LEN]);
            key.copy_from_slice(bytes);
            Ok(key)
        }
    }

    pub fn remove_key() {
        unsafe {
            let dict = new_dict();
            set_base_attrs(dict);
            let _ = SecItemDelete(dict);
            CFRelease(dict);
        }
    }

    /// Whether the Keychain still holds our item.
    ///
    /// Deliberately does not request the data, so this never prompts for Touch ID
    /// — it only asks whether the item exists.
    pub fn has_stored_key() -> Result<bool, String> {
        const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

        unsafe {
            let dict = new_dict();
            set_base_attrs(dict);
            CFDictionarySetValue(dict, kSecReturnAttributes, kCFBooleanTrue);
            CFDictionarySetValue(dict, kSecMatchLimit, kSecMatchLimitOne);
            let mut result: *const c_void = ptr::null();
            let status = SecItemCopyMatching(dict, &mut result);
            if !result.is_null() {
                CFRelease(result);
            }
            CFRelease(dict);
            if status == errSecSuccess {
                Ok(true)
            } else if status == ERR_SEC_ITEM_NOT_FOUND {
                Ok(false)
            } else {
                Err(format!(
                    "Failed to verify biometric key removal (OSStatus {})",
                    status
                ))
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Windows: UserConsentVerifier + Win32 Credential Manager
// ---------------------------------------------------------------------------
#[cfg(all(target_os = "windows", not(test)))]
mod platform {
    use super::KEY_LEN;
    use std::ptr;
    use std::thread;
    use std::time::Duration;
    use zeroize::{Zeroize, Zeroizing};

    use windows::core::{factory, Error, HSTRING, PCWSTR, PWSTR};
    use windows::Foundation::IAsyncOperation;
    use windows::Security::Credentials::UI::{
        UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability,
    };
    use windows::Win32::Foundation::{FILETIME, HWND};
    use windows::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_FLAGS, CRED_PERSIST,
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;

    const TARGET: &str = "run.rosie.s3-sidekick/biometric-key";
    const WINDOWS_HELLO_RETRY_HRESULT: i32 = 0x80098044u32 as i32;
    /// `ERROR_NOT_FOUND` (1168) as an HRESULT — no matching generic credential.
    const WINDOWS_HELLO_NOT_FOUND_HRESULT: i32 = 0x80070490u32 as i32;
    /// `ERROR_NO_SUCH_LOGON_SESSION` (1312). Common on headless/RDP/test VMs
    /// where Credential Manager has no usable interactive logon session.
    const WINDOWS_NO_SUCH_LOGON_SESSION_HRESULT: i32 = 0x80070520u32 as i32;
    const WINDOWS_CREDREAD_RETRY_DELAY_MS: u64 = 500;
    const WINDOWS_HELLO_VERIFY_RETRY_DELAY_MS: u64 = 800;
    const WINDOWS_HELLO_VERIFY_MAX_RETRIES: usize = 2;

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn is_available() -> bool {
        let result = UserConsentVerifier::CheckAvailabilityAsync().and_then(|op| op.get());
        matches!(result, Ok(UserConsentVerifierAvailability::Available))
    }

    fn is_retryable_error(err: &Error) -> bool {
        let code = err.code().0;
        code == WINDOWS_HELLO_RETRY_HRESULT || code == WINDOWS_HELLO_NOT_FOUND_HRESULT
    }

    enum VerifyError {
        WindowsHello(Error),
        Other(String),
    }

    fn verify_user_once(window: Option<&tauri::Window>) -> Result<(), VerifyError> {
        let message = HSTRING::from("Unlock S3 Sidekick encrypted storage");
        let result = if let Some(win) = window {
            let raw_hwnd = win
                .hwnd()
                .map_err(|e| VerifyError::Other(format!("Failed to get window handle: {}", e)))?;
            let hwnd = HWND(raw_hwnd.0 as *mut _);
            let interop: IUserConsentVerifierInterop =
                factory::<UserConsentVerifier, IUserConsentVerifierInterop>().map_err(|e| {
                    VerifyError::Other(format!("Windows Hello interop factory error: {}", e))
                })?;
            unsafe {
                interop
                    .RequestVerificationForWindowAsync::<
                        HWND,
                        IAsyncOperation<UserConsentVerificationResult>,
                    >(hwnd, &message)
                    .map_err(VerifyError::WindowsHello)?
                    .get()
                    .map_err(VerifyError::WindowsHello)?
            }
        } else {
            UserConsentVerifier::RequestVerificationAsync(&message)
                .map_err(VerifyError::WindowsHello)?
                .get()
                .map_err(VerifyError::WindowsHello)?
        };

        match result {
            UserConsentVerificationResult::Verified => Ok(()),
            UserConsentVerificationResult::Canceled => Err(VerifyError::Other(
                "Authentication was canceled".to_string(),
            )),
            _ => Err(VerifyError::Other(
                "Windows Hello authentication failed".to_string(),
            )),
        }
    }

    fn verify_user(window: Option<&tauri::Window>) -> Result<(), String> {
        for attempt in 0..WINDOWS_HELLO_VERIFY_MAX_RETRIES {
            match verify_user_once(window) {
                Ok(()) => return Ok(()),
                Err(VerifyError::WindowsHello(e))
                    if attempt + 1 < WINDOWS_HELLO_VERIFY_MAX_RETRIES =>
                {
                    if is_retryable_error(&e) {
                        thread::sleep(Duration::from_millis(WINDOWS_HELLO_VERIFY_RETRY_DELAY_MS));
                        continue;
                    }
                    return Err(format!("Windows Hello error: {}", e));
                }
                Err(VerifyError::WindowsHello(e)) => {
                    return Err(format!("Windows Hello error: {}", e))
                }
                Err(VerifyError::Other(msg)) => return Err(msg),
            }
        }
        Err("Windows Hello authentication failed after retries".to_string())
    }

    pub fn store_key(key: &[u8; KEY_LEN]) -> Result<(), String> {
        remove_key();
        // LOCAL_MACHINE: the vault key must never roam with a roaming profile
        // to other domain machines, where any process running as this user
        // could read it without Windows Hello.
        write_credential(key, CRED_PERSIST_LOCAL_MACHINE)
    }

    /// Overwrite the enrolled credential in place (no delete first, so a
    /// failure cannot unenroll) with the current persistence policy.
    pub fn rewrite_key(key: &[u8; KEY_LEN]) -> Result<(), String> {
        write_credential(key, CRED_PERSIST_LOCAL_MACHINE)
    }

    fn write_credential(key: &[u8; KEY_LEN], persist: CRED_PERSIST) -> Result<(), String> {
        let mut target_name = to_wide(TARGET);
        let mut user_name = to_wide("s3-sidekick");
        let cred = CREDENTIALW {
            Flags: CRED_FLAGS(0),
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(target_name.as_mut_ptr()),
            Comment: PWSTR::null(),
            LastWritten: FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            },
            CredentialBlobSize: key.len() as u32,
            CredentialBlob: key.as_ptr() as *mut u8,
            Persist: persist,
            AttributeCount: 0,
            Attributes: ptr::null_mut(),
            TargetAlias: PWSTR::null(),
            UserName: PWSTR(user_name.as_mut_ptr()),
        };

        unsafe { CredWriteW(&cred, 0).map_err(|e| format!("Failed to store credential: {}", e)) }
    }

    pub fn retrieve_key(
        window: Option<&tauri::Window>,
    ) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
        verify_user(window)?;

        let target_wide = to_wide(TARGET);
        let mut pcred: *mut CREDENTIALW = ptr::null_mut();
        let mut read_err: Option<Error> = None;

        for attempt in 0..2 {
            pcred = ptr::null_mut();
            let result = unsafe {
                CredReadW(
                    PCWSTR(target_wide.as_ptr()),
                    CRED_TYPE_GENERIC,
                    0,
                    &mut pcred,
                )
            };
            match result {
                Ok(_) => {
                    read_err = None;
                    break;
                }
                Err(err) if attempt == 0 && is_retryable_error(&err) => {
                    thread::sleep(Duration::from_millis(WINDOWS_CREDREAD_RETRY_DELAY_MS));
                }
                Err(err) => {
                    read_err = Some(err);
                    break;
                }
            }
        }

        if let Some(err) = read_err {
            if err.code().0 == WINDOWS_HELLO_NOT_FOUND_HRESULT {
                return Err(format!("{} ({})", super::BIOMETRIC_KEY_MISSING, err));
            }
            return Err(format!("Failed to read credential: {}", err));
        }

        unsafe {
            if pcred.is_null() {
                return Err(super::BIOMETRIC_KEY_MISSING.to_string());
            }

            let cred = &*pcred;
            // `CredentialBlob` can be null even when `CredReadW` succeeded.
            // Constructing a slice from it is undefined behaviour, so check the
            // pointer and length before touching the memory.
            if cred.CredentialBlob.is_null() || cred.CredentialBlobSize as usize != KEY_LEN {
                free_credential(pcred);
                return Err("Invalid credential length".to_string());
            }
            let blob =
                std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize);

            let mut key = Zeroizing::new([0u8; KEY_LEN]);
            key.copy_from_slice(blob);

            free_credential(pcred);
            Ok(key)
        }
    }

    /// Wipe the credential blob in place, then return the record to the OS.
    ///
    /// The blob holds the raw vault key, and `CredFree` does not clear it.
    ///
    /// # Safety
    /// `pcred` must be a non-null pointer returned by a successful `CredReadW`
    /// and not used again after this call.
    unsafe fn free_credential(pcred: *mut CREDENTIALW) {
        let cred = &*pcred;
        if !cred.CredentialBlob.is_null() && cred.CredentialBlobSize > 0 {
            std::slice::from_raw_parts_mut(cred.CredentialBlob, cred.CredentialBlobSize as usize)
                .zeroize();
        }
        CredFree(pcred as *const std::ffi::c_void);
    }

    pub fn remove_key() {
        let target_wide = to_wide(TARGET);
        unsafe {
            let _ = CredDeleteW(PCWSTR(target_wide.as_ptr()), CRED_TYPE_GENERIC, 0);
        }
    }

    /// Whether the credential still exists and is readable. Does not prompt.
    ///
    /// Only an explicit "not found" proves removal. An unreachable credential
    /// store (for example, no logon session) cannot prove the key is gone, so
    /// it fails closed and the cleanup journal is retained for a later retry.
    pub fn has_stored_key() -> Result<bool, String> {
        let target_wide = to_wide(TARGET);
        for attempt in 0..2 {
            unsafe {
                let mut pcred: *mut CREDENTIALW = ptr::null_mut();
                match CredReadW(
                    PCWSTR(target_wide.as_ptr()),
                    CRED_TYPE_GENERIC,
                    0,
                    &mut pcred,
                ) {
                    Ok(()) => {
                        if !pcred.is_null() {
                            free_credential(pcred);
                        }
                        return Ok(true);
                    }
                    Err(err) if err.code().0 == WINDOWS_HELLO_NOT_FOUND_HRESULT => {
                        // A transient not-found immediately after CredDeleteW
                        // must not be accepted as proof of removal.
                        if attempt == 0 {
                            thread::sleep(Duration::from_millis(WINDOWS_CREDREAD_RETRY_DELAY_MS));
                            continue;
                        }
                        return Ok(false);
                    }
                    Err(err) if err.code().0 == WINDOWS_NO_SUCH_LOGON_SESSION_HRESULT => {
                        return Err(format!(
                            "Cannot verify biometric credential removal because the credential store is unavailable: {}",
                            err
                        ));
                    }
                    Err(err) => {
                        return Err(format!(
                            "Failed to verify biometric credential removal: {}",
                            err
                        ));
                    }
                }
            }
        }
        Err("Failed to verify biometric credential removal after retry".to_string())
    }
}

// ---------------------------------------------------------------------------
// Linux / other: biometric not supported
// ---------------------------------------------------------------------------
#[cfg(all(not(test), not(any(target_os = "macos", target_os = "windows"))))]
mod platform {
    use super::KEY_LEN;
    use zeroize::Zeroizing;

    pub fn is_available() -> bool {
        false
    }

    pub fn store_key(_: &[u8; KEY_LEN]) -> Result<(), String> {
        Err("Biometric authentication is not supported on this platform".to_string())
    }

    pub fn retrieve_key(
        _window: Option<&tauri::Window>,
    ) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
        Err("Biometric authentication is not supported on this platform".to_string())
    }

    pub fn remove_key() {}

    pub fn has_stored_key() -> Result<bool, String> {
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::check_biometric_unlock_config;
    use crate::security::{KdfAlgorithm, SecurityConfig};

    fn biometric_config(kdf: KdfAlgorithm) -> SecurityConfig {
        SecurityConfig {
            initialized: true,
            encryption_enabled: true,
            salt: "c2FsdA==".to_string(),
            verifier: "dmVyaWZpZXI=".to_string(),
            lock_timeout_minutes: 15,
            pbkdf2_iterations: 600_000,
            kdf,
            argon2_memory_kib: 65_536,
            argon2_iterations: 3,
            argon2_parallelism: 4,
            policy_schema: 3,
            biometric_enrolled: true,
            legacy_plaintext_adopted: true,
            legacy_plaintext_adoption_proof: String::new(),
            policy_mac: "dGFn".to_string(),
        }
    }

    #[test]
    fn biometric_refuses_a_pbkdf2_vault_until_password_unlock() {
        let err = check_biometric_unlock_config(&biometric_config(KdfAlgorithm::Pbkdf2))
            .expect_err("a PBKDF2 vault cannot be rekeyed without the password");
        assert!(
            err.contains("one-time password unlock"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn biometric_accepts_an_argon2id_vault() {
        check_biometric_unlock_config(&biometric_config(KdfAlgorithm::Argon2id))
            .expect("an Argon2id vault needs no key-only migration");
    }
}
