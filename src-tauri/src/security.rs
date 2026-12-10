use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params as Argon2Params, Version as Argon2Version};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use pbkdf2::pbkdf2_hmac;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};
use subtle::ConstantTimeEq;
use zeroize::{Zeroize, Zeroizing};

use crate::{
    atomic_write, bookmarks_backup_path, bookmarks_path, collect_transfer_checkpoint_scratch_paths,
    connection_path, fsync_parent, lock_storage_meta, lock_storage_ops, lock_vault_file,
    purge_transfer_checkpoints, security_journal_path, security_path, transfer_manifest_path,
    try_lock_storage_ops,
};

#[cfg(not(test))]
pub(crate) const PBKDF2_ITERATIONS: u32 = 600_000;
/// Reduced work factor for tests only.
///
/// The suite performs dozens of derivations and an unoptimised PBKDF2 at the
/// production count costs seconds each, which would push the test run into
/// minutes. Still above `MIN_PBKDF2_ITERATIONS` so the validation paths under
/// test behave exactly as they do in production.
#[cfg(test)]
pub(crate) const PBKDF2_ITERATIONS: u32 = 120_000;
const MIN_PBKDF2_ITERATIONS: u32 = 100_000;
/// Upper bound on the stored iteration count.
///
/// PBKDF2 runs before the vault can be opened, so an absurd value in
/// `security.json` would otherwise hang unlock indefinitely with no way to
/// recover short of editing the file by hand.
const MAX_PBKDF2_ITERATIONS: u32 = 10_000_000;
/// Argon2id work factors for vaults created or rekeyed by this release.
const ARGON2_MEMORY_KIB: u32 = 64 * 1024;
const ARGON2_ITERATIONS: u32 = 3;
const ARGON2_PARALLELISM: u32 = 1;
/// Bounds for Argon2 parameters read from disk.
///
/// Argon2 also runs before the vault can be opened, so a config that asks for
/// an absurd amount of memory or work must be rejected rather than allowed to
/// exhaust the machine during unlock.
const MIN_ARGON2_MEMORY_KIB: u32 = 8 * 1024;
const MAX_ARGON2_MEMORY_KIB: u32 = 256 * 1024;
const MIN_ARGON2_ITERATIONS: u32 = 1;
const MAX_ARGON2_ITERATIONS: u32 = 32;
const MIN_ARGON2_PARALLELISM: u32 = 1;
const MAX_ARGON2_PARALLELISM: u32 = 16;
/// Current policy schema. Schema 2 requires a keyed policy tag.
const POLICY_SCHEMA_LEGACY: u8 = 1;
/// Schema 2 signed only the mutable policy fields below the salt/verifier
/// pair. It remains readable so a vault written by an earlier 0.12 build can
/// upgrade in place instead of failing closed.
const POLICY_SCHEMA_PREVIOUS: u8 = 2;
/// Schema 3 additionally binds the fields that select encrypted mode, the
/// initialization flag, and the salt/verifier pair.
const POLICY_SCHEMA_CURRENT: u8 = 3;
pub(crate) const KEY_LEN: usize = 32;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
/// Bytes of the key verifier embedded in each payload as a key-check value.
const KEY_CHECK_LEN: usize = 8;
/// Auto-lock target for configurations created by this release.
const DEFAULT_LOCK_TIMEOUT_MINUTES: u16 = 15;
/// Longest auto-lock a caller may request (24 hours).
const MAX_LOCK_TIMEOUT_MINUTES: u16 = 1440;
/// Minimum spacing between activity touches accepted from the webview.
const MIN_ACTIVITY_TOUCH_INTERVAL: Duration = Duration::from_secs(5);
/// Failed unlocks after which the in-memory throttle always waits the maximum
/// backoff window. The window is bounded and expires, so a retry never needs a
/// restart.
const MAX_UNLOCK_FAILURES: u32 = 10;
#[cfg(not(test))]
const UNLOCK_BACKOFF_BASE: Duration = Duration::from_secs(1);
#[cfg(test)]
const UNLOCK_BACKOFF_BASE: Duration = Duration::from_millis(1);
const MAX_UNLOCK_BACKOFF: Duration = Duration::from_secs(60);
/// Encrypted payloads written by this release carry a keyed metadata tag.
const PAYLOAD_VERSION_LEGACY: u8 = 1;
const PAYLOAD_VERSION_CURRENT: u8 = 2;
/// Current durable factory-reset journal. Version 2 binds the replay to the
/// vault key that authorised the reset.
const FACTORY_RESET_JOURNAL_VERSION: u8 = 2;

struct KeyState {
    key: Option<[u8; KEY_LEN]>,
    last_activity: Option<SystemTime>,
    /// Wall-clock instant at which the key must be retired.
    ///
    /// Stored separately from `last_activity` so a deadline survives a clock
    /// that moves backwards: that case is detected against `last_activity` and
    /// fails closed instead of extending the session.
    expires_at: Option<SystemTime>,
    lock_timeout_secs: u64,
}

impl Drop for KeyState {
    fn drop(&mut self) {
        if let Some(ref mut k) = self.key {
            k.zeroize();
        }
    }
}

static KEY_STATE: OnceLock<Mutex<KeyState>> = OnceLock::new();
static MIGRATION_RECOVERY_FAILURE: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static SECURITY_ENCRYPTION_ENABLED: AtomicBool = AtomicBool::new(true);
static S3_SESSION_RETIREMENT_REQUIRED: AtomicBool = AtomicBool::new(false);
static UNLOCK_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
/// Set when a legacy vault's missing/zero auto-lock value is replaced by the
/// 15-minute default. The UI shows a one-time notice for this process.
static LEGACY_LOCK_TIMEOUT_DEFAULTED: AtomicBool = AtomicBool::new(false);

#[derive(Default)]
struct UnlockThrottle {
    /// Identifies the vault configuration these failures belong to.
    marker: String,
    failures: u32,
    blocked_until: Option<SystemTime>,
}

static UNLOCK_THROTTLE: OnceLock<Mutex<UnlockThrottle>> = OnceLock::new();

fn unlock_throttle() -> &'static Mutex<UnlockThrottle> {
    UNLOCK_THROTTLE.get_or_init(|| Mutex::new(UnlockThrottle::default()))
}

fn unlock_vault_marker(config: &SecurityConfig) -> String {
    format!(
        "{}:{}:{:?}:{}:{}:{}:{}",
        config.salt,
        config.verifier,
        config.kdf,
        config.pbkdf2_iterations,
        config.argon2_memory_kib,
        config.argon2_iterations,
        config.argon2_parallelism
    )
}

/// Refuse an unlock that is still inside its backoff window.
///
/// In-memory only, so restarting the app clears it. The window is bounded and
/// never becomes a permanent lockout: once it expires the same password path is
/// retried without a restart.
fn check_unlock_throttle(config: &SecurityConfig) -> Result<(), String> {
    let marker = unlock_vault_marker(config);
    let mut throttle = unlock_throttle()
        .lock()
        .map_err(|_| "Unlock attempt state is unavailable".to_string())?;
    if throttle.marker != marker {
        *throttle = UnlockThrottle {
            marker,
            ..UnlockThrottle::default()
        };
    }
    if let Some(until) = throttle.blocked_until {
        if let Ok(remaining) = until.duration_since(SystemTime::now()) {
            let seconds = remaining.as_secs();
            let wait = if seconds == 0 {
                "less than a second".to_string()
            } else {
                format!("{} seconds", seconds)
            };
            return Err(format!(
                "Too many failed unlock attempts. Try again in {}.",
                wait
            ));
        }
        throttle.blocked_until = None;
    }
    Ok(())
}

/// Count a failed password check and return the backoff to apply.
///
/// The caller must sleep only after dropping the protected-storage lock so a
/// throttle delay cannot stall unrelated vault operations. Failures past the
/// threshold keep using the maximum bounded window instead of blocking the
/// password path until restart.
fn record_unlock_failure(config: &SecurityConfig) -> Duration {
    let marker = unlock_vault_marker(config);
    let mut throttle = match unlock_throttle().lock() {
        Ok(throttle) => throttle,
        Err(poisoned) => poisoned.into_inner(),
    };
    if throttle.marker != marker {
        *throttle = UnlockThrottle {
            marker,
            ..UnlockThrottle::default()
        };
    }
    throttle.failures = throttle.failures.saturating_add(1);
    let exponent = if throttle.failures >= MAX_UNLOCK_FAILURES {
        6
    } else {
        (throttle.failures.saturating_sub(1)).min(6)
    };
    let delay = UNLOCK_BACKOFF_BASE
        .saturating_mul(1u32 << exponent)
        .min(MAX_UNLOCK_BACKOFF);
    throttle.blocked_until = SystemTime::now().checked_add(delay);
    delay
}

fn clear_unlock_failures() {
    if let Ok(mut throttle) = unlock_throttle().lock() {
        *throttle = UnlockThrottle::default();
    }
}

struct UnlockAttemptGuard;

impl UnlockAttemptGuard {
    fn acquire() -> Result<Self, String> {
        UNLOCK_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "An unlock attempt is already in progress".to_string())?;
        Ok(Self)
    }
}

impl Drop for UnlockAttemptGuard {
    fn drop(&mut self) {
        UNLOCK_IN_PROGRESS.store(false, Ordering::Release);
    }
}

fn migration_recovery_failure() -> &'static Mutex<Option<String>> {
    MIGRATION_RECOVERY_FAILURE.get_or_init(|| Mutex::new(None))
}

fn set_migration_recovery_failure(error: Option<String>) {
    if let Ok(mut failure) = migration_recovery_failure().lock() {
        *failure = error;
    }
}

pub(crate) fn ensure_migration_recovered() -> Result<(), String> {
    let failure = migration_recovery_failure()
        .lock()
        .map_err(|_| "Migration recovery state is unavailable".to_string())?;
    if let Some(error) = failure.as_deref() {
        return Err(format!(
            "Protected storage is unavailable until vault migration recovery succeeds: {}",
            error
        ));
    }
    Ok(())
}

fn migration_recovery_is_healthy() -> bool {
    migration_recovery_failure()
        .lock()
        .map(|failure| failure.is_none())
        .unwrap_or(false)
}

/// Key-derivation function recorded in the vault configuration.
///
/// Legacy configurations have no `kdf` field and deserialize to PBKDF2. They
/// are rekeyed to Argon2id on the next successful password unlock.
#[derive(serde::Serialize, serde::Deserialize, Default, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum KdfAlgorithm {
    #[default]
    Pbkdf2,
    Argon2id,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub(crate) struct SecurityConfig {
    pub initialized: bool,
    pub encryption_enabled: bool,
    pub salt: String,
    pub verifier: String,
    #[serde(default = "default_lock_timeout_minutes")]
    pub lock_timeout_minutes: u16,
    #[serde(default = "default_pbkdf2_iterations")]
    pub pbkdf2_iterations: u32,
    #[serde(default)]
    pub kdf: KdfAlgorithm,
    #[serde(default = "default_argon2_memory_kib")]
    pub argon2_memory_kib: u32,
    #[serde(default = "default_argon2_iterations")]
    pub argon2_iterations: u32,
    #[serde(default = "default_argon2_parallelism")]
    pub argon2_parallelism: u32,
    /// Policy schema version. Missing in configurations written before the
    /// keyed policy tag became mandatory, which is the population that still
    /// tolerates an absent tag during upgrade.
    #[serde(default = "default_policy_schema")]
    pub policy_schema: u8,
    #[serde(default)]
    pub biometric_enrolled: bool,
    /// True once every file an earlier release may have left in plaintext has
    /// been adopted into this vault.
    ///
    /// Absent in configurations written before this release, which is exactly
    /// the population that can still hold legacy plaintext. Once the sweep
    /// completes, plaintext in a protected file is treated as tampering again.
    #[serde(default)]
    pub legacy_plaintext_adopted: bool,
    /// Keyed proof that the one-time plaintext adoption sweep completed.
    ///
    /// The compatibility boolean above is unauthenticated and is consulted only
    /// for configurations written before this field existed. Once present, this
    /// proof is authoritative and a local edit to the boolean cannot re-arm the
    /// migration.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub legacy_plaintext_adoption_proof: String,
    /// Keyed tag over the security policy fields.
    ///
    /// `lock_timeout_minutes`, `biometric_enrolled`, `legacy_plaintext_adopted`
    /// and `legacy_plaintext_adoption_proof` do not affect the key derivation,
    /// so nothing else authenticates them: a local edit could disable auto-lock
    /// or re-arm plaintext adoption. Schema 3 also binds `encryption_enabled`,
    /// `initialized`, `salt`, and `verifier` so a keyed verification refuses a
    /// payload whose encrypted-mode claim disagrees with the signed state. This
    /// tag is derived from the vault key and verified after the password is
    /// proven. Schema 1 configurations may omit the tag and are upgraded to the
    /// current schema on their next successful unlock.
    ///
    /// Residual: an attacker with write access to `security.json` can still
    /// delete the tag *and* downgrade `policy_schema` to 1, which is
    /// indistinguishable from a genuinely old configuration. Solving that
    /// requires an integrity anchor outside the vault directory (OS keychain or
    /// equivalent), which is not available on every platform. Schema 2 at
    /// least makes accidental or naive tag removal fail closed; it does not
    /// claim to stop a deliberate full rollback.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub policy_mac: String,
}

/// Whether a protected file may legitimately still be plaintext.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum LegacyPlaintext {
    /// The file was written unprotected by an earlier release, so plaintext is
    /// expected until the one-time adoption sweep has run.
    Adopt,
    /// The file has always been encrypted when the vault is on, so plaintext
    /// means it was replaced and must not be trusted.
    Reject,
}

fn default_pbkdf2_iterations() -> u32 {
    PBKDF2_ITERATIONS
}

fn default_lock_timeout_minutes() -> u16 {
    DEFAULT_LOCK_TIMEOUT_MINUTES
}

fn default_argon2_memory_kib() -> u32 {
    ARGON2_MEMORY_KIB
}

fn default_argon2_iterations() -> u32 {
    ARGON2_ITERATIONS
}

fn default_argon2_parallelism() -> u32 {
    ARGON2_PARALLELISM
}

fn default_policy_schema() -> u8 {
    POLICY_SCHEMA_LEGACY
}

#[derive(serde::Serialize, Debug)]
pub(crate) struct SecurityStatus {
    initialized: bool,
    encryption_enabled: bool,
    unlocked: bool,
    lock_timeout_minutes: u16,
    biometric_available: bool,
    biometric_enrolled: bool,
    /// A legacy vault was migrated to the current 15-minute auto-lock default.
    /// The UI shows this once so the change is not silent.
    lock_timeout_defaulted: bool,
    /// Set when a security operation committed but secondary cleanup (for
    /// example biometric credential removal) still needs to be retried. The
    /// new vault is usable; this is a warning, not a failure.
    #[serde(skip_serializing_if = "Option::is_none")]
    cleanup_warning: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct EncryptedPayload {
    v: u8,
    nonce: String,
    ciphertext: String,
    /// Truncated key verifier identifying which key produced this payload.
    ///
    /// Lets migration recovery tell an old-key payload from a new-key payload
    /// without possessing either key. Defaulted so payloads written before this
    /// field existed still decrypt.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    kv: String,
    /// Keyed authentication tag over the payload metadata.
    ///
    /// Payloads written before this field existed still decrypt; for those the
    /// AES-GCM tag remains the only authenticator. New payloads bind `v`,
    /// `nonce`, `ciphertext`, and `kv` together so migration recovery cannot be
    /// steered by editing the unauthenticated key-check value.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    mac: String,
}

/// True when `raw` is shaped like an encrypted payload.
///
/// Used to detect ciphertext sitting behind a config that claims encryption is
/// off, which is the signature of a lost or reset `security.json`.
pub(crate) fn looks_encrypted(raw: &str) -> bool {
    let trimmed = raw.trim();
    if !trimmed.starts_with('{') {
        return false;
    }
    serde_json::from_str::<EncryptedPayload>(trimmed)
        .map(|payload| !payload.nonce.is_empty() && !payload.ciphertext.is_empty())
        .unwrap_or(false)
}

/// Key-check value for a key: the first bytes of its verifier, base64 encoded.
fn key_check_value(key: &[u8; KEY_LEN]) -> String {
    let verifier = key_verifier(key);
    B64.encode(&verifier[..KEY_CHECK_LEN])
}

/// HMAC-SHA256 (RFC 2104) from the `hmac` crate.
///
/// Every caller passes a 32-byte domain-separated key. The key is placed at
/// the start of one zeroed 64-byte block, which is exactly what HMAC does with
/// any key no longer than the SHA-256 block size, so construction goes through
/// the infallible `KeyInit::new` and needs no error path.
fn hmac_sha256(key: &[u8; KEY_LEN], parts: &[&[u8]]) -> [u8; 32] {
    use hmac::Mac;
    let mut block = Zeroizing::new([0u8; 64]);
    block[..KEY_LEN].copy_from_slice(key);
    let mut mac = <hmac::Hmac<Sha256> as KeyInit>::new(&(*block).into());
    for part in parts {
        mac.update(part);
    }
    mac.finalize().into_bytes().into()
}

fn payload_mac_key(key: &[u8; KEY_LEN]) -> Zeroizing<[u8; KEY_LEN]> {
    let mut hasher = Sha256::new();
    hasher.update(key);
    hasher.update(b"s3-sidekick-payload-metadata-v1");
    let digest = hasher.finalize();
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    out.copy_from_slice(&digest[..KEY_LEN]);
    out
}

fn payload_mac(key: &[u8; KEY_LEN], v: u8, nonce: &str, ciphertext: &str, kv: &str) -> String {
    let mac_key = payload_mac_key(key);
    let mut tag = hmac_sha256(
        &mac_key,
        &[
            b"s3-sidekick-payload-metadata",
            &[v],
            nonce.as_bytes(),
            ciphertext.as_bytes(),
            kv.as_bytes(),
        ],
    );
    let encoded = B64.encode(tag);
    tag.zeroize();
    encoded
}

fn verify_payload_mac(payload: &EncryptedPayload, key: &[u8; KEY_LEN]) -> Result<(), String> {
    if payload.mac.is_empty() {
        if payload.v >= PAYLOAD_VERSION_CURRENT {
            // New payloads must carry the metadata tag. Accepting a stripped
            // tag would let a local writer change the unauthenticated `kv`
            // field without detection.
            return Err("Encrypted payload is missing its metadata authentication tag".to_string());
        }
        // Written by an earlier release: AES-GCM still authenticates the
        // ciphertext and nonce, and `kv` never authorises a replace by itself.
        return Ok(());
    }
    let expected = payload_mac(
        key,
        payload.v,
        &payload.nonce,
        &payload.ciphertext,
        &payload.kv,
    );
    let stored = payload.mac.as_bytes();
    let valid = constant_time_eq(stored, expected.as_bytes());
    if !valid {
        return Err("Encrypted payload metadata failed authentication".to_string());
    }
    Ok(())
}

fn validate_payload_version(payload: &EncryptedPayload) -> Result<(), String> {
    if (PAYLOAD_VERSION_LEGACY..=PAYLOAD_VERSION_CURRENT).contains(&payload.v) {
        Ok(())
    } else {
        Err(format!(
            "Unsupported encrypted payload version {}",
            payload.v
        ))
    }
}

/// Confirm the unlocked key is the one the configuration describes.
///
/// A stale or swapped in-memory key must never be used to encrypt over data it
/// cannot read back.
fn validate_config_key(config: &SecurityConfig, key: &[u8; KEY_LEN]) -> Result<(), String> {
    let stored = B64
        .decode(&config.verifier)
        .map_err(|_| "Security configuration has an invalid verifier".to_string())?;
    if stored.len() != KEY_LEN {
        return Err("Security configuration has an invalid verifier length".to_string());
    }
    let mut verifier = key_verifier(key);
    let matches = constant_time_eq(&verifier, &stored);
    verifier.zeroize();
    if !matches {
        return Err(
            "The unlocked key does not match the security configuration; refusing to touch \
             protected data."
                .to_string(),
        );
    }
    Ok(())
}

/// Read the key-check value out of a payload without decrypting it.
fn payload_key_check(raw: &str) -> Option<String> {
    serde_json::from_str::<EncryptedPayload>(raw.trim())
        .ok()
        .map(|payload| payload.kv)
        .filter(|kv| !kv.is_empty())
}

/// The key-check value implied by a configuration's stored verifier.
///
/// `verifier` is the full `key_verifier(key)` and the key-check value is its
/// first bytes, so a configuration alone is enough to recognise payloads
/// belonging to its key — no password required. That is what lets migration
/// recovery validate staged files at startup.
fn config_key_check(config: &SecurityConfig) -> Option<String> {
    if !config.encryption_enabled {
        return None;
    }
    let verifier = B64.decode(&config.verifier).ok()?;
    if verifier.len() < KEY_CHECK_LEN {
        return None;
    }
    Some(B64.encode(&verifier[..KEY_CHECK_LEN]))
}

pub(crate) fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.ct_eq(right).into()
}

/// The vault key, locked through the global lock order (innermost rank).
struct KeyStateLock(&'static Mutex<KeyState>);

impl KeyStateLock {
    fn lock(
        &self,
    ) -> Result<
        crate::lock_order::OrderedGuard<'static, KeyState>,
        std::sync::PoisonError<std::sync::MutexGuard<'static, KeyState>>,
    > {
        crate::lock_order::OrderedGuard::lock(self.0, crate::lock_order::LockRank::KeyState)
    }
}

fn key_state() -> KeyStateLock {
    KeyStateLock(key_state_mutex())
}

fn key_state_mutex() -> &'static Mutex<KeyState> {
    KEY_STATE.get_or_init(|| {
        Mutex::new(KeyState {
            key: None,
            last_activity: None,
            expires_at: None,
            lock_timeout_secs: 0,
        })
    })
}

/// Whether protected payloads can be read right now.
///
/// Distinguishes "this data is unusable" from "the vault happens to be locked",
/// which callers must never confuse: the second is temporary and says nothing
/// about the payload.
pub(crate) fn vault_is_readable(security: &SecurityConfig) -> bool {
    !security.encryption_enabled || is_unlocked()
}

fn check_s3_access_state(
    encryption_enabled: bool,
    unlocked: bool,
    retirement_required: &AtomicBool,
) -> Result<(), &'static str> {
    if retirement_required.load(Ordering::Acquire) {
        return Err("S3 session is waiting for secure retirement");
    }
    if encryption_enabled && !unlocked {
        retirement_required.store(true, Ordering::Release);
        return Err("Encrypted storage is locked");
    }
    Ok(())
}

/// Admit S3 commands only while encrypted storage is open and the previous
/// locked session has completed its native retirement drain.
pub(crate) fn require_s3_access() -> Result<(), String> {
    let encryption_enabled = SECURITY_ENCRYPTION_ENABLED.load(Ordering::Acquire);
    let unlocked = !encryption_enabled || is_unlocked();
    check_s3_access_state(
        encryption_enabled,
        unlocked,
        &S3_SESSION_RETIREMENT_REQUIRED,
    )
    .map_err(str::to_string)
}

/// A fresh native connection may clear the retirement latch only when no old
/// session remains and the vault is open. An existing client must be drained
/// through `disconnect` first.
pub(crate) fn prepare_s3_connect(has_active_session: bool) -> Result<(), String> {
    let encryption_enabled = SECURITY_ENCRYPTION_ENABLED.load(Ordering::Acquire);
    if encryption_enabled && !is_unlocked() {
        S3_SESSION_RETIREMENT_REQUIRED.store(true, Ordering::Release);
        return Err("Encrypted storage is locked".to_string());
    }
    if has_active_session {
        if S3_SESSION_RETIREMENT_REQUIRED.load(Ordering::Acquire) {
            return Err("S3 session is waiting for secure retirement".to_string());
        }
    } else {
        S3_SESSION_RETIREMENT_REQUIRED.store(false, Ordering::Release);
    }
    Ok(())
}

pub(crate) fn clear_s3_retirement_required() {
    S3_SESSION_RETIREMENT_REQUIRED.store(false, Ordering::Release);
}

fn is_unlocked() -> bool {
    let mut guard = match key_state().lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    if guard.key.is_none() {
        return false;
    }
    if expire_key_if_needed(&mut guard, SystemTime::now()) {
        return false;
    }
    true
}

fn expiry_deadline(now: SystemTime, lock_timeout_secs: u64) -> Option<SystemTime> {
    if lock_timeout_secs == 0 {
        None
    } else {
        now.checked_add(Duration::from_secs(lock_timeout_secs))
    }
}

/// Zeroize and drop the key once the wall-clock deadline has passed.
///
/// `SystemTime` keeps advancing while the machine sleeps, unlike the monotonic
/// clock on some platforms, so an idle vault locks after a laptop lid closes
/// instead of pausing the timer. No separate suspend/resume hook is registered
/// (the Tauri run loop belongs to `main.rs`), so the wall-clock deadline is the
/// portable resume path: the next vault access or renderer poll observes the
/// expired deadline and retires the key. A wall clock that jumps backwards also
/// fails closed because the elapsed duration cannot be trusted.
fn expire_key_if_needed(guard: &mut KeyState, now: SystemTime) -> bool {
    if guard.key.is_none() || guard.lock_timeout_secs == 0 {
        return false;
    }
    let Some(last) = guard.last_activity else {
        // A key with a timeout but no activity stamp has no trustworthy
        // deadline; fail closed instead of keeping it open indefinitely.
        retire_key(guard);
        return true;
    };
    let expired = match guard.expires_at {
        Some(deadline) => now >= deadline || now < last,
        None => true,
    };
    if !expired {
        return false;
    }
    retire_key(guard);
    true
}

fn retire_key(guard: &mut KeyState) {
    if let Some(ref mut k) = guard.key {
        k.zeroize();
    }
    guard.key = None;
    guard.last_activity = None;
    guard.expires_at = None;
    S3_SESSION_RETIREMENT_REQUIRED.store(true, Ordering::Release);
}

pub(crate) fn set_unlocked_key(
    key: Option<[u8; KEY_LEN]>,
    lock_timeout_secs: u64,
) -> Result<(), String> {
    let mut guard = key_state()
        .lock()
        .map_err(|_| "Internal key state error".to_string())?;
    if let Some(ref mut old_key) = guard.key {
        old_key.zeroize();
    }
    let now = SystemTime::now();
    guard.last_activity = if key.is_some() { Some(now) } else { None };
    guard.expires_at = if key.is_some() {
        expiry_deadline(now, lock_timeout_secs)
    } else {
        None
    };
    guard.key = key;
    guard.lock_timeout_secs = lock_timeout_secs;
    Ok(())
}

/// Clear the unlocked key and return whether one was present.
///
/// Used by lock paths that must retire the key even when the configuration
/// cannot be read, so a damaged security file can never leave the vault open.
fn clear_unlocked_key() -> bool {
    match key_state().lock() {
        Ok(mut guard) => {
            let had_key = guard.key.is_some();
            if let Some(ref mut key) = guard.key {
                key.zeroize();
            }
            guard.key = None;
            guard.last_activity = None;
            guard.expires_at = None;
            had_key
        }
        Err(poisoned) => {
            let mut guard = poisoned.into_inner();
            let had_key = guard.key.is_some();
            if let Some(ref mut key) = guard.key {
                key.zeroize();
            }
            guard.key = None;
            guard.last_activity = None;
            guard.expires_at = None;
            had_key
        }
    }
}

/// Hand out the unlocked master key wrapped so callers cannot leak it.
///
/// Returning a bare `[u8; KEY_LEN]` used to place an unprotected copy of the
/// AES key on every caller's stack, outside the zeroizing discipline that
/// `KeyState` itself maintains.
pub(crate) fn require_unlocked_key() -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    let mut guard = key_state()
        .lock()
        .map_err(|_| "Internal key state error".to_string())?;
    expire_key_if_needed(&mut guard, SystemTime::now());
    let key = guard
        .key
        .ok_or_else(|| "Encrypted storage is locked. Unlock with your password.".to_string())?;
    let now = SystemTime::now();
    guard.last_activity = Some(now);
    guard.expires_at = expiry_deadline(now, guard.lock_timeout_secs);
    Ok(Zeroizing::new(key))
}

fn default_security_config() -> SecurityConfig {
    SecurityConfig {
        initialized: false,
        // Fresh installs encrypt by default: the first save through
        // `write_protected_file` requires the vault key, so plaintext can only
        // ever be written after an explicit opt-out (setup-wizard Skip). See
        // `load_security_config` for the pre-vault legacy upgrade path.
        encryption_enabled: true,
        salt: String::new(),
        verifier: String::new(),
        lock_timeout_minutes: DEFAULT_LOCK_TIMEOUT_MINUTES,
        pbkdf2_iterations: PBKDF2_ITERATIONS,
        kdf: KdfAlgorithm::Argon2id,
        argon2_memory_kib: ARGON2_MEMORY_KIB,
        argon2_iterations: ARGON2_ITERATIONS,
        argon2_parallelism: ARGON2_PARALLELISM,
        policy_schema: POLICY_SCHEMA_CURRENT,
        biometric_enrolled: false,
        // A configuration created now has no history, so there is nothing to
        // adopt and plaintext never has a legitimate explanation. Unencrypted
        // configurations have no key with which to create an adoption proof.
        legacy_plaintext_adopted: true,
        legacy_plaintext_adoption_proof: String::new(),
        policy_mac: String::new(),
    }
}

/// Explicit opt-out / reset target: uninitialized and unencrypted.
///
/// Resets and the setup-wizard Skip path must be able to name plaintext
/// directly — they cannot use the fresh-install default above, which encrypts.
fn uninitialized_plaintext_config() -> SecurityConfig {
    SecurityConfig {
        initialized: false,
        encryption_enabled: false,
        salt: String::new(),
        verifier: String::new(),
        lock_timeout_minutes: DEFAULT_LOCK_TIMEOUT_MINUTES,
        pbkdf2_iterations: PBKDF2_ITERATIONS,
        kdf: KdfAlgorithm::Argon2id,
        argon2_memory_kib: ARGON2_MEMORY_KIB,
        argon2_iterations: ARGON2_ITERATIONS,
        argon2_parallelism: ARGON2_PARALLELISM,
        policy_schema: POLICY_SCHEMA_CURRENT,
        biometric_enrolled: false,
        legacy_plaintext_adopted: true,
        legacy_plaintext_adoption_proof: String::new(),
        policy_mac: String::new(),
    }
}

/// What a missing `security.json` says about the files already on disk.
enum FreshInstallState {
    /// No managed data, so the encrypted fresh default is safe.
    Empty,
    /// Plaintext left by a release before the vault existed.
    LegacyPlaintext,
}

/// Classify a fresh install without ever guessing that ciphertext is plaintext.
///
/// A missing `security.json` with non-empty managed files used to be treated as
/// "legacy plaintext". If the config was actually lost while the files are
/// encrypted, that handed the renderer raw ciphertext and the next save
/// overwrote the only copy of the data. Ciphertext (including payloads from
/// older releases) now fails closed instead.
fn classify_fresh_install<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<FreshInstallState, String> {
    let paths = [
        bookmarks_path(app),
        connection_path(app),
        bookmarks_backup_path(app),
        transfer_manifest_path(app),
    ];
    let mut saw_plaintext = false;
    for path in paths {
        let path = match path {
            Ok(path) => path,
            Err(_) => {
                return Err(
                    "Cannot inspect managed files because their storage path is unavailable"
                        .to_string(),
                )
            }
        };
        let metadata = match std::fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                return Err(format!(
                    "Cannot inspect '{}' while classifying storage: {}",
                    path.display(),
                    err
                ))
            }
        };
        if metadata.len() == 0 {
            continue;
        }
        let raw = std::fs::read_to_string(&path).map_err(|err| {
            format!(
                "Cannot read '{}' while classifying storage: {}",
                path.display(),
                err
            )
        })?;
        if looks_encrypted(&raw) {
            return Err(format!(
                "'{}' is encrypted but 'security.json' is missing. The key material may have \
                 been lost or the configuration replaced. Restore the matching 'security.json' \
                 (or 'security.json.corrupt') before opening this vault, or use Factory Reset to \
                 delete the unreadable data deliberately.",
                path.display()
            ));
        }
        if !raw.trim().is_empty() {
            saw_plaintext = true;
        }
    }
    Ok(if saw_plaintext {
        FreshInstallState::LegacyPlaintext
    } else {
        FreshInstallState::Empty
    })
}

/// Refuse to commit a plaintext configuration while managed files still hold
/// ciphertext. Without this, an interrupted disable or a lost key followed by
/// "Skip encryption" would overwrite the only readable configuration and make
/// the remaining files permanently unopenable.
fn ensure_no_encrypted_managed_files<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<(), String> {
    for path in [
        bookmarks_path(app),
        connection_path(app),
        bookmarks_backup_path(app),
        transfer_manifest_path(app),
    ] {
        let path = match path {
            Ok(path) => path,
            Err(_) => continue,
        };
        let raw = match std::fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                return Err(format!(
                    "Cannot inspect '{}' before disabling encryption: {}",
                    path.display(),
                    err
                ))
            }
        };
        if looks_encrypted(&raw) {
            return Err(format!(
                "Refusing to disable encryption because '{}' still holds encrypted data that \
                 this configuration cannot read. Restore the matching 'security.json' or use \
                 Factory Reset to delete it deliberately.",
                path.display()
            ));
        }
    }
    Ok(())
}

pub(crate) fn load_security_config<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<SecurityConfig, String> {
    let path = security_path(app)?;
    if !path.exists() {
        return match classify_fresh_install(app)? {
            FreshInstallState::LegacyPlaintext => {
                Ok(remember_security_config(uninitialized_plaintext_config()))
            }
            FreshInstallState::Empty => Ok(remember_security_config(default_security_config())),
        };
    }

    let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    match serde_json::from_str::<SecurityConfig>(&raw) {
        Ok(config) => {
            // A configuration written before `lock_timeout_minutes` existed
            // defaults to the current 15-minute policy instead of silently
            // meaning "never". Record that once so the UI can say so.
            if config.initialized
                && config.encryption_enabled
                && config.policy_schema < POLICY_SCHEMA_CURRENT
                && !json_object_has_field(&raw, "lock_timeout_minutes")
            {
                LEGACY_LOCK_TIMEOUT_DEFAULTED.store(true, Ordering::Release);
            }
            // A plaintext configuration must never retain material that only an
            // encrypted vault can produce. Leaving the tag, salt, or verifier
            // behind while flipping `encryption_enabled` is the obvious way to
            // try to make ciphertext look like a legitimate plaintext install.
            // (A deliberate attacker can still clear all of them; that is the
            // documented schema-1 rollback residual, indistinguishable from a
            // genuinely plaintext install without an external anchor.)
            if !config.encryption_enabled
                && (!config.policy_mac.is_empty()
                    || !config.salt.is_empty()
                    || !config.verifier.is_empty())
            {
                return Err(
                    "Security configuration claims plaintext while carrying encrypted policy \
                     material; refusing to trust it. Restore 'security.json' from a backup or \
                     reset security."
                        .to_string(),
                );
            }
            if !config.initialized && config.encryption_enabled && !config.policy_mac.is_empty() {
                return Err(
                    "Security configuration claims an uninitialized vault while carrying an \
                     encrypted policy tag; refusing to trust it. Restore 'security.json' from a \
                     backup or reset security."
                        .to_string(),
                );
            }
            validate_loaded_policy(&config)?;
            validate_argon2_parameters(&config)?;
            Ok(remember_security_config(config))
        }
        Err(e) => {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or_default();
            let backup = path.with_file_name(format!(
                "security.json.corrupt.{}.{}",
                std::process::id(),
                stamp
            ));
            match std::fs::rename(&path, &backup) {
                Ok(()) => match fsync_parent(&backup) {
                    Ok(()) => Err(format!(
                        "Security config was corrupted and has been backed up to '{}'. Please restart the app. ({})",
                        backup.display(),
                        e
                    )),
                    Err(sync_error) => Err(format!(
                        "Security config was corrupted and moved to '{}', but the backup could not be made durable: {} ({})",
                        backup.display(),
                        sync_error,
                        e
                    )),
                },
                Err(rename_error) => Err(format!(
                    "Security config was corrupted, but its backup could not be created: {} ({})",
                    rename_error, e
                )),
            }
        }
    }
}

fn remember_security_config(config: SecurityConfig) -> SecurityConfig {
    SECURITY_ENCRYPTION_ENABLED.store(config.encryption_enabled, Ordering::Release);
    config
}

fn json_object_has_field(raw: &str, field: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(raw)
        .ok()
        .and_then(|value| value.as_object().map(|object| object.contains_key(field)))
        .unwrap_or(false)
}

/// Replace a pre-policy legacy zero auto-lock with the current default.
///
/// Schema 2 configurations may legitimately choose "never" (with a native
/// confirmation), but a schema-1 configuration with zero predates the
/// 15-minute default. Preserve the visible setting and warn instead of
/// re-signing the old no-timeout behaviour as if the user had chosen it.
pub(crate) fn normalize_legacy_lock_timeout(config: &mut SecurityConfig) {
    if config.encryption_enabled
        && config.policy_schema < POLICY_SCHEMA_CURRENT
        && config.lock_timeout_minutes == 0
    {
        config.lock_timeout_minutes = DEFAULT_LOCK_TIMEOUT_MINUTES;
        LEGACY_LOCK_TIMEOUT_DEFAULTED.store(true, Ordering::Release);
    }
}

pub(crate) fn save_security_config<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    config: &SecurityConfig,
) -> Result<(), String> {
    let path = security_path(app)?;
    let json = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    // Cross-process guard: STORAGE_OP_LOCK is in-process only. Hold an OS
    // exclusive lock so a second instance cannot interleave vault writes.
    let _vault_guard = path.parent().map(lock_vault_file).transpose()?;
    atomic_write(&path, &json)?;
    SECURITY_ENCRYPTION_ENABLED.store(config.encryption_enabled, Ordering::Release);
    Ok(())
}

/// Refuse a policy schema that this release cannot interpret, and enforce the
/// schema-2 rule that an encrypted vault always carries a keyed policy tag.
///
/// Schema 1 is the only version allowed to omit the tag. It is upgraded after
/// the password is proven, not at load time, because signing needs the key.
fn validate_loaded_policy(config: &SecurityConfig) -> Result<(), String> {
    if !config.initialized || !config.encryption_enabled {
        return Ok(());
    }
    if !(POLICY_SCHEMA_LEGACY..=POLICY_SCHEMA_CURRENT).contains(&config.policy_schema) {
        return Err(format!(
            "Security configuration has unsupported policy schema {}; refusing to trust it. \
             Restore 'security.json' from a backup or reset security.",
            config.policy_schema
        ));
    }
    if config.policy_schema >= POLICY_SCHEMA_PREVIOUS && config.policy_mac.is_empty() {
        return Err(
            "Security configuration uses policy schema 2 or newer but has no policy authentication \
             tag; refusing to unlock. Restore 'security.json' from a backup or reset security."
                .to_string(),
        );
    }
    Ok(())
}

fn validate_argon2_parameters(config: &SecurityConfig) -> Result<(), String> {
    if config.kdf != KdfAlgorithm::Argon2id {
        return Ok(());
    }
    if !(MIN_ARGON2_MEMORY_KIB..=MAX_ARGON2_MEMORY_KIB).contains(&config.argon2_memory_kib) {
        return Err(format!(
            "Security configuration appears corrupted (Argon2 memory must be between {} and {} KiB). Please reset security.",
            MIN_ARGON2_MEMORY_KIB, MAX_ARGON2_MEMORY_KIB
        ));
    }
    if !(MIN_ARGON2_ITERATIONS..=MAX_ARGON2_ITERATIONS).contains(&config.argon2_iterations) {
        return Err(format!(
            "Security configuration appears corrupted (Argon2 iterations must be between {} and {}). Please reset security.",
            MIN_ARGON2_ITERATIONS, MAX_ARGON2_ITERATIONS
        ));
    }
    if !(MIN_ARGON2_PARALLELISM..=MAX_ARGON2_PARALLELISM).contains(&config.argon2_parallelism) {
        return Err(format!(
            "Security configuration appears corrupted (Argon2 parallelism must be between {} and {}). Please reset security.",
            MIN_ARGON2_PARALLELISM, MAX_ARGON2_PARALLELISM
        ));
    }
    Argon2Params::new(
        config.argon2_memory_kib,
        config.argon2_iterations,
        config.argon2_parallelism,
        Some(KEY_LEN),
    )
    .map(|_| ())
    .map_err(|err| {
        format!(
            "Security configuration appears corrupted (invalid Argon2 parameters: {}). Please reset security.",
            err
        )
    })
}

/// Validate the key-derivation parameters read from disk before using them.
fn validate_kdf_params(config: &SecurityConfig) -> Result<Vec<u8>, String> {
    match config.kdf {
        KdfAlgorithm::Pbkdf2 => {
            if config.pbkdf2_iterations < MIN_PBKDF2_ITERATIONS {
                return Err(
                    "Security configuration appears corrupted (iteration count too low). Please reset security.".to_string(),
                );
            }
            if config.pbkdf2_iterations > MAX_PBKDF2_ITERATIONS {
                return Err(format!(
                    "Security configuration appears corrupted (iteration count above the {} maximum). Please reset security.",
                    MAX_PBKDF2_ITERATIONS
                ));
            }
        }
        KdfAlgorithm::Argon2id => validate_argon2_parameters(config)?,
    }
    let salt = B64
        .decode(&config.salt)
        .map_err(|e| format!("Invalid security salt: {}", e))?;
    if salt.len() != SALT_LEN {
        return Err(
            "Security configuration appears corrupted (unexpected salt length). Please reset security."
                .to_string(),
        );
    }
    Ok(salt)
}

fn derive_key(password: &str, salt: &[u8], iterations: u32) -> Zeroizing<[u8; KEY_LEN]> {
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    pbkdf2_hmac::<Sha256>(password.as_bytes(), salt, iterations, &mut *key);
    key
}

fn derive_argon2_key(
    password: &str,
    salt: &[u8],
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    let params = Argon2Params::new(memory_kib, iterations, parallelism, Some(KEY_LEN))
        .map_err(|err| format!("Invalid Argon2 parameters: {}", err))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Argon2Version::V0x13, params);
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    argon2
        .hash_password_into(password.as_bytes(), salt, &mut *key)
        .map_err(|err| format!("Argon2 key derivation failed: {}", err))?;
    Ok(key)
}

/// Derive with whatever KDF the configuration records.
fn derive_config_key(
    password: &str,
    salt: &[u8],
    config: &SecurityConfig,
) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    match config.kdf {
        KdfAlgorithm::Pbkdf2 => Ok(derive_key(password, salt, config.pbkdf2_iterations)),
        KdfAlgorithm::Argon2id => derive_argon2_key(
            password,
            salt,
            config.argon2_memory_kib,
            config.argon2_iterations,
            config.argon2_parallelism,
        ),
    }
}

/// Build an Argon2id configuration from a freshly derived key and salt.
fn argon2_config(salt: &[u8], verifier: &[u8; KEY_LEN], key: &[u8; KEY_LEN]) -> SecurityConfig {
    let mut config = SecurityConfig {
        initialized: true,
        encryption_enabled: true,
        salt: B64.encode(salt),
        verifier: B64.encode(verifier),
        lock_timeout_minutes: DEFAULT_LOCK_TIMEOUT_MINUTES,
        pbkdf2_iterations: PBKDF2_ITERATIONS,
        kdf: KdfAlgorithm::Argon2id,
        argon2_memory_kib: ARGON2_MEMORY_KIB,
        argon2_iterations: ARGON2_ITERATIONS,
        argon2_parallelism: ARGON2_PARALLELISM,
        policy_schema: POLICY_SCHEMA_CURRENT,
        biometric_enrolled: false,
        legacy_plaintext_adopted: true,
        legacy_plaintext_adoption_proof: adoption_proof_string(key),
        policy_mac: String::new(),
    };
    sign_policy(&mut config, key);
    config
}

pub(crate) fn key_verifier(key: &[u8; KEY_LEN]) -> [u8; KEY_LEN] {
    let mut hasher = Sha256::new();
    hasher.update(key);
    hasher.update(b"s3-sidekick-vault-verifier");
    let digest = hasher.finalize();
    let mut out = [0u8; KEY_LEN];
    out.copy_from_slice(&digest[..KEY_LEN]);
    out
}

fn legacy_plaintext_adoption_proof(key: &[u8; KEY_LEN]) -> [u8; KEY_LEN] {
    let mut hasher = Sha256::new();
    hasher.update(key);
    hasher.update(b"s3-sidekick-legacy-plaintext-adopted-v1");
    let digest = hasher.finalize();
    let mut out = [0u8; KEY_LEN];
    out.copy_from_slice(&digest[..KEY_LEN]);
    out
}

/// Return the authenticated adoption state for an already-verified vault key.
///
/// Configurations from earlier releases have no proof and bootstrap from the
/// old boolean exactly once. A present proof is authoritative: changing or
/// clearing only the boolean cannot re-enable plaintext adoption.
fn legacy_plaintext_adoption_completed(
    config: &SecurityConfig,
    key: &[u8; KEY_LEN],
) -> Result<bool, String> {
    if !config.encryption_enabled {
        return Ok(true);
    }
    if config.legacy_plaintext_adoption_proof.is_empty() {
        return Ok(config.legacy_plaintext_adopted);
    }

    let stored = B64
        .decode(&config.legacy_plaintext_adoption_proof)
        .map_err(|_| {
            "Security configuration has an invalid legacy-adoption proof; plaintext migration was refused."
                .to_string()
        })?;
    let mut expected = legacy_plaintext_adoption_proof(key);
    let valid = constant_time_eq(&stored, &expected);
    expected.zeroize();
    if !valid {
        return Err(
            "Security configuration has an invalid legacy-adoption proof; plaintext migration was refused."
                .to_string(),
        );
    }
    Ok(true)
}

fn adoption_proof_string(key: &[u8; KEY_LEN]) -> String {
    let mut proof = legacy_plaintext_adoption_proof(key);
    let encoded = B64.encode(proof);
    proof.zeroize();
    encoded
}

/// Domain-separated HMAC key for the mutable security-policy tag.
fn policy_mac_key(key: &[u8; KEY_LEN]) -> Zeroizing<[u8; KEY_LEN]> {
    let mut hasher = Sha256::new();
    hasher.update(key);
    hasher.update(b"s3-sidekick-security-policy-v1");
    let digest = hasher.finalize();
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    out.copy_from_slice(&digest[..KEY_LEN]);
    out
}

fn policy_kdf_label(kdf: KdfAlgorithm) -> &'static str {
    match kdf {
        KdfAlgorithm::Pbkdf2 => "pbkdf2",
        KdfAlgorithm::Argon2id => "argon2id",
    }
}

fn policy_mac_tag(config: &SecurityConfig, key: &[u8; KEY_LEN]) -> [u8; 32] {
    let mac_key = policy_mac_key(key);
    // Schema 1 tags were produced by older releases over the original v1
    // payload. Schema 2 added the KDF choice and parameters but still left the
    // encrypted-mode selector outside the tag. Both must keep verifying so an
    // existing vault can be upgraded; schema 3 binds every security-relevant
    // field except the tag itself.
    let (domain, payload) = match config.policy_schema {
        POLICY_SCHEMA_LEGACY => (
            b"s3-sidekick-security-policy".as_slice(),
            format!(
                "v1\n{}\n{}\n{}\n{}",
                config.lock_timeout_minutes,
                u8::from(config.biometric_enrolled),
                u8::from(config.legacy_plaintext_adopted),
                config.legacy_plaintext_adoption_proof,
            ),
        ),
        POLICY_SCHEMA_PREVIOUS => (
            b"s3-sidekick-security-policy-v2".as_slice(),
            format!(
                "v2\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
                config.policy_schema,
                policy_kdf_label(config.kdf),
                config.argon2_memory_kib,
                config.argon2_iterations,
                config.argon2_parallelism,
                config.pbkdf2_iterations,
                config.lock_timeout_minutes,
                u8::from(config.biometric_enrolled),
                u8::from(config.legacy_plaintext_adopted),
                config.legacy_plaintext_adoption_proof,
            ),
        ),
        _ => (
            b"s3-sidekick-security-policy-v3".as_slice(),
            format!(
                "v3\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
                config.policy_schema,
                u8::from(config.initialized),
                u8::from(config.encryption_enabled),
                config.salt,
                config.verifier,
                policy_kdf_label(config.kdf),
                config.argon2_memory_kib,
                config.argon2_iterations,
                config.argon2_parallelism,
                config.pbkdf2_iterations,
                config.lock_timeout_minutes,
                u8::from(config.biometric_enrolled),
                u8::from(config.legacy_plaintext_adopted),
                config.legacy_plaintext_adoption_proof,
            ),
        ),
    };
    let mut tag = hmac_sha256(&mac_key, &[domain, payload.as_bytes()]);
    let out = tag;
    tag.zeroize();
    out
}

fn policy_mac_string(config: &SecurityConfig, key: &[u8; KEY_LEN]) -> String {
    let mut tag = policy_mac_tag(config, key);
    let encoded = B64.encode(tag);
    tag.zeroize();
    encoded
}

/// Verify the keyed policy tag when one is present.
///
/// Configuration written before this field existed has an empty tag: accepting
/// that once is what keeps existing installs open, and the unlock path writes a
/// tag afterwards. A present tag that does not match means the mutable policy
/// fields were changed without the vault key, so refuse to open until the file
/// is restored or security is reset. An out-of-range auto-lock value is rejected
/// even without a tag because no supported release could have written it.
pub(crate) fn verify_policy_integrity(
    config: &SecurityConfig,
    key: &[u8; KEY_LEN],
) -> Result<(), String> {
    if !config.encryption_enabled {
        return Ok(());
    }
    if !(POLICY_SCHEMA_LEGACY..=POLICY_SCHEMA_CURRENT).contains(&config.policy_schema) {
        return Err(format!(
            "Security configuration has unsupported policy schema {}; refusing to unlock. \
             Restore the file from a backup or reset security.",
            config.policy_schema
        ));
    }
    if config.lock_timeout_minutes > MAX_LOCK_TIMEOUT_MINUTES {
        return Err(
            "Security configuration has an invalid auto-lock timeout; refusing to unlock. Restore \
             the file from a backup or reset security."
                .to_string(),
        );
    }
    if config.policy_mac.is_empty() {
        if config.policy_schema >= POLICY_SCHEMA_PREVIOUS {
            return Err(
                "Security configuration uses policy schema 2 or newer but has no policy \
                 authentication tag; refusing to unlock. Restore 'security.json' from a backup or \
                 reset security."
                    .to_string(),
            );
        }
        return Ok(());
    }
    let stored = B64.decode(&config.policy_mac).map_err(|_| {
        "Security policy integrity tag is invalid; refusing to unlock. Restore the file from a \
         backup or reset security."
            .to_string()
    })?;
    let mut expected = policy_mac_tag(config, key);
    let valid = constant_time_eq(&stored, &expected);
    expected.zeroize();
    if !valid {
        return Err(
            "Security policy was modified without the vault key; refusing to unlock. Restore \
             'security.json' from a backup or reset security."
                .to_string(),
        );
    }
    Ok(())
}

/// Add the policy tag for a configuration that is about to be saved.
///
/// Signing always promotes the configuration to the current schema: every
/// successful unlock or settings change writes a schema-2 tag. Configurations
/// whose tag is cleared while the vault is locked are demoted explicitly by
/// `refresh_policy_mac_for_config` so the next unlock can re-establish it.
fn sign_policy(config: &mut SecurityConfig, key: &[u8; KEY_LEN]) {
    if config.encryption_enabled {
        config.policy_schema = POLICY_SCHEMA_CURRENT;
        config.policy_mac = policy_mac_string(config, key);
    } else {
        config.policy_schema = POLICY_SCHEMA_CURRENT;
        config.policy_mac.clear();
    }
}

/// Re-sign mutable policy when the vault key happens to be available.
///
/// Used by credential cleanup paths that must also work while locked. Clearing
/// the tag in that case is deliberate: the next password unlock re-establishes
/// it, and leaving a stale tag would make a legitimate state change look like
/// tampering and brick the vault. The schema is downgraded to 1 at the same
/// time so the schema-2 fail-closed rule does not reject a tag the locked
/// process could not produce. This is the documented rollback residual; it is
/// only used by native cleanup paths, never by a renderer-supplied config.
pub(crate) fn refresh_policy_mac_for_config(config: &mut SecurityConfig) {
    if !config.encryption_enabled {
        config.policy_schema = POLICY_SCHEMA_CURRENT;
        config.policy_mac.clear();
        return;
    }
    match require_unlocked_key() {
        Ok(key) => sign_policy(config, &key),
        Err(_) => {
            config.policy_schema = POLICY_SCHEMA_LEGACY;
            config.policy_mac.clear();
        }
    }
}

/// Native confirmation for a destructive security-state change.
///
/// Runs on the blocking pool (the dialog blocks its caller) and returns false
/// when the user declines or closes the prompt. Command wrappers call this so a
/// compromised renderer cannot disable encryption, auto-lock, biometric unlock
/// or the vault itself without a fresh native user decision.
pub(crate) fn confirm_security_state_change<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    title: &str,
    message: &str,
    confirm_label: &str,
) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            confirm_label.to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show()
}

/// Error returned by a security command whose native confirmation was declined.
pub(crate) const SECURITY_CONFIRMATION_CANCELLED: &str =
    "Cancelled by the user; no security settings were changed.";

pub(crate) fn encrypt_text(plain: &str, key: &[u8; KEY_LEN]) -> Result<String, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, plain.as_bytes())
        .map_err(|e| format!("Encryption failed: {}", e))?;

    let payload = EncryptedPayload {
        v: PAYLOAD_VERSION_CURRENT,
        nonce: B64.encode(nonce_bytes),
        ciphertext: B64.encode(ciphertext),
        kv: key_check_value(key),
        mac: String::new(),
    };
    let mac = payload_mac(
        key,
        payload.v,
        &payload.nonce,
        &payload.ciphertext,
        &payload.kv,
    );
    let payload = EncryptedPayload { mac, ..payload };
    serde_json::to_string(&payload).map_err(|e| e.to_string())
}

pub(crate) fn decrypt_text(encoded: &str, key: &[u8; KEY_LEN]) -> Result<String, String> {
    let payload: EncryptedPayload =
        serde_json::from_str(encoded).map_err(|e| format!("Invalid encrypted payload: {}", e))?;
    validate_payload_version(&payload)?;
    verify_payload_mac(&payload, key)?;

    let nonce_bytes = B64
        .decode(payload.nonce)
        .map_err(|e| format!("Invalid nonce encoding: {}", e))?;
    if nonce_bytes.len() != NONCE_LEN {
        return Err("Invalid nonce length".to_string());
    }
    let ciphertext = B64
        .decode(payload.ciphertext)
        .map_err(|e| format!("Invalid ciphertext encoding: {}", e))?;

    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let plain = cipher
        .decrypt(nonce, ciphertext.as_ref())
        .map_err(|_| "Invalid password or corrupted encrypted data".to_string())?;
    String::from_utf8(plain).map_err(|e| format!("Decrypted data is not valid UTF-8: {}", e))
}

pub(crate) fn read_protected_file(
    path: &std::path::Path,
    default_value: &str,
    security: &SecurityConfig,
) -> Result<String, String> {
    read_protected_file_with_legacy(path, default_value, security, LegacyPlaintext::Reject)
}

pub(crate) fn read_protected_file_with_legacy(
    path: &std::path::Path,
    default_value: &str,
    security: &SecurityConfig,
    legacy: LegacyPlaintext,
) -> Result<String, String> {
    ensure_migration_recovered()?;
    let raw = match std::fs::read_to_string(path) {
        Ok(data) => data,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(default_value.to_string());
        }
        Err(e) => return Err(e.to_string()),
    };
    if !security.encryption_enabled {
        // Fail closed. Ciphertext behind a config that says encryption is off
        // means the key material was lost (reset, corrupted, or restored from a
        // partial backup). Returning the raw payload would let the frontend
        // parse it as garbage, fall back to defaults, and then overwrite the
        // only copy of the data on the next save.
        if looks_encrypted(&raw) {
            return Err(format!(
                "'{}' is still encrypted but the current configuration has no key material. \
                 This happens when 'security.json' was reset or replaced, or when disabling \
                 encryption was interrupted. Restore the matching 'security.json' (or \
                 'security.json.corrupt') to recover it, or delete this file to start fresh.",
                path.display()
            ));
        }
        return Ok(raw);
    }

    // Require the key before anything is returned, so a locked vault never
    // serves protected content — legacy or not.
    let key = require_unlocked_key()?;

    // Accept a plaintext payload only where an upgrade can explain it: a file an
    // earlier release wrote in the clear, and only until the one-time adoption
    // sweep has completed. The keyed proof, when present, is authoritative over
    // the legacy plaintext boolean in security.json.
    let adoption_completed = legacy_plaintext_adoption_completed(security, &key)?;
    if !looks_encrypted(&raw) && legacy == LegacyPlaintext::Adopt && !adoption_completed {
        return Ok(raw);
    }

    decrypt_text(&raw, &key)
}

/// Bring files an earlier version left in plaintext under the active vault.
///
/// Runs once per unlock, before any migration, so that rekeying, enabling or
/// disabling encryption, factory reset, checkpoint GC and download resume all
/// see a consistently encrypted vault. Every write is atomic and idempotent, so
/// an interruption simply leaves the remaining files for the next unlock.
pub(crate) fn adopt_legacy_plaintext_files<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    config: &mut SecurityConfig,
) -> Result<(), String> {
    if !config.encryption_enabled {
        return Ok(());
    }

    let key = require_unlocked_key()?;
    if legacy_plaintext_adoption_completed(config, &key)? {
        // Bootstrap old completed configurations into authenticated state. If
        // only the old boolean was tampered after a proof was written, the valid
        // proof wins and no plaintext sweep is re-opened.
        if config.legacy_plaintext_adoption_proof.is_empty() {
            let _ = mark_legacy_plaintext_adopted(app, config, &key);
        } else {
            config.legacy_plaintext_adopted = true;
        }
        return Ok(());
    }

    // Only files an earlier release wrote unprotected can be legacy plaintext,
    // and all of them hold recreatable state. No failure here may block unlock:
    // a file that cannot be adopted stays plaintext, where the tolerated read
    // path still handles it, and the sweep is not recorded as complete so the
    // next unlock tries again. Refusing to unlock instead would turn one
    // read-only file into the loss of the entire vault.
    let mut pending = false;
    let mut paths = Vec::new();
    for id in LEGACY_PLAINTEXT_CAPABLE_FILES {
        match managed_data_file(app, *id) {
            Ok((path, _)) => paths.push(path),
            Err(_) => pending = true,
        }
    }
    match crate::transfer_checkpoint_files(app) {
        Ok(checkpoints) => paths.extend(checkpoints),
        Err(_) => pending = true,
    }

    for path in paths {
        match plaintext_needing_adoption(&path) {
            Ok(None) => {}
            Ok(Some(raw)) => {
                if write_protected_file(&path, &raw, config).is_err() {
                    pending = true;
                }
            }
            Err(_) => pending = true,
        }
    }

    if !pending {
        // The sweep itself succeeded. If only bookkeeping fails, leave the old
        // pending state in memory and on disk so the idempotent sweep retries.
        let _ = mark_legacy_plaintext_adopted(app, config, &key);
    }
    Ok(())
}

/// Record, with a proof derived from the unlocked vault key, that no file can
/// still be legitimately plaintext.
fn mark_legacy_plaintext_adopted<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    config: &mut SecurityConfig,
    key: &[u8; KEY_LEN],
) -> Result<(), String> {
    let mut updated = config.clone();
    updated.legacy_plaintext_adopted = true;
    updated.legacy_plaintext_adoption_proof = adoption_proof_string(key);
    sign_policy(&mut updated, key);
    save_security_config(app, &updated)?;
    *config = updated;
    Ok(())
}

/// Files that an earlier release wrote without encryption.
const LEGACY_PLAINTEXT_CAPABLE_FILES: &[ManagedDataId] = &[ManagedDataId::TransferManifest];

fn plaintext_needing_adoption(path: &std::path::Path) -> Result<Option<String>, String> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(format!(
                "Failed to inspect '{}' while upgrading vault storage: {}",
                path.display(),
                err
            ))
        }
    };
    if raw.trim().is_empty() || looks_encrypted(&raw) {
        return Ok(None);
    }
    Ok(Some(raw))
}

pub(crate) fn write_protected_file(
    path: &std::path::Path,
    json: &str,
    security: &SecurityConfig,
) -> Result<(), String> {
    ensure_migration_recovered()?;
    let output = if security.encryption_enabled {
        let key = require_unlocked_key()?;
        validate_config_key(security, &key)?;
        encrypt_text(json, &key)?
    } else {
        // Fail closed when the key material is gone but the destination still
        // holds ciphertext. Returning early here would let the next save
        // overwrite the only copy of the data with a plaintext default.
        match std::fs::read_to_string(path) {
            Ok(existing) if looks_encrypted(&existing) => {
                return Err(format!(
                    "Refusing to overwrite '{}': it is still encrypted but the current \
                     configuration has no key material. Restore the matching 'security.json' \
                     or delete the file deliberately.",
                    path.display()
                ));
            }
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!(
                    "Refusing to overwrite '{}' without reading it first: {}",
                    path.display(),
                    err
                ))
            }
        }
        json.to_string()
    };

    atomic_write(path, &output)
}

struct MigrationPlan {
    id: ManagedDataId,
    path: std::path::PathBuf,
    staged: std::path::PathBuf,
    transformed: String,
}

/// Identity of a vault configuration, used to decide whether an interrupted
/// migration had reached its commit point.
#[derive(serde::Serialize, serde::Deserialize, Clone, PartialEq, Eq)]
struct ConfigFingerprint {
    encryption_enabled: bool,
    salt: String,
    verifier: String,
}

fn fingerprint(config: &SecurityConfig) -> ConfigFingerprint {
    ConfigFingerprint {
        encryption_enabled: config.encryption_enabled,
        salt: config.salt.clone(),
        verifier: config.verifier.clone(),
    }
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum ManagedDataId {
    Bookmarks,
    Connection,
    BookmarksBackup,
    TransferManifest,
}

impl ManagedDataId {
    /// Whether losing this file costs the user data they cannot recreate.
    ///
    /// The transfer manifest only describes queued and resumable transfers, so
    /// discarding it restarts those transfers. Bookmarks, saved connections and
    /// the bookmarks backup are user data and must never be discarded silently.
    fn is_disposable(self) -> bool {
        matches!(self, Self::TransferManifest)
    }

    fn stage_name(self) -> &'static str {
        match self {
            Self::Bookmarks => ".security-migration-bookmarks.stage",
            Self::Connection => ".security-migration-connection.stage",
            Self::BookmarksBackup => ".security-migration-bookmarks-backup.stage",
            Self::TransferManifest => ".security-migration-transfer-manifest.stage",
        }
    }
}

/// Write-ahead record of an in-flight vault migration.
///
/// Holds no key material and no plaintext: recovery only needs to know which
/// staged files belong to which destinations, and whether the configuration on
/// disk is still the pre-migration one.
#[derive(serde::Serialize, serde::Deserialize)]
struct MigrationJournal {
    v: u8,
    previous: ConfigFingerprint,
    target: SecurityConfig,
    entries: Vec<ManagedDataId>,
    #[serde(default)]
    checkpoint_scratch_paths: Vec<crate::CheckpointScratchPath>,
}

/// Durable intent record for a factory reset.
///
/// Once this file reaches disk, recovery always finishes the reset. This makes
/// deletion, the security/settings commits, checkpoint cleanup, and biometric
/// key removal one retryable transaction instead of a sequence that can stop in
/// an irreversibly mixed state.
#[derive(serde::Serialize, serde::Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct FactoryResetJournal {
    v: u8,
    settings_json: String,
    entries: Vec<ManagedDataId>,
    checkpoint_scratch_paths: Vec<crate::CheckpointScratchPath>,
    #[serde(default)]
    target_recovery_session: Option<String>,
    /// Vault configuration the reset was requested against. Replay only trusts
    /// a tagged journal while the live configuration still matches, so an old
    /// journal cannot reset a newer vault.
    #[serde(default)]
    previous: Option<ConfigFingerprint>,
    /// Keyed tag over every other field, produced with the vault key when the
    /// vault was open at reset time. Startup replay requires this tag: a local
    /// writer cannot forge a reset that deletes a locked encrypted vault.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    mac: String,
}

/// How a factory-reset journal replay was authorised.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FactoryResetReplay {
    /// Startup/unlock recovery. Only a journal authenticated by the current
    /// vault key may run without asking the user again.
    Automatic,
    /// The caller just obtained a fresh native confirmation and wrote the
    /// journal itself. Untagged journals are acceptable in this case.
    CallerConfirmed,
}

fn factory_reset_journal_path<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<std::path::PathBuf, String> {
    let migration_journal = security_journal_path(app)?;
    let parent = migration_journal
        .parent()
        .ok_or_else(|| "Security journal has no parent directory".to_string())?;
    Ok(parent.join("factory-reset.journal"))
}

fn factory_reset_mac_key(key: &[u8; KEY_LEN]) -> Zeroizing<[u8; KEY_LEN]> {
    let mut hasher = Sha256::new();
    hasher.update(key);
    hasher.update(b"s3-sidekick-factory-reset-journal-v1");
    let digest = hasher.finalize();
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    out.copy_from_slice(&digest[..KEY_LEN]);
    out
}

#[derive(serde::Serialize)]
struct FactoryResetJournalMacPayload<'a> {
    v: u8,
    settings_json: &'a str,
    entries: &'a [ManagedDataId],
    checkpoint_scratch_paths: &'a [crate::CheckpointScratchPath],
    target_recovery_session: &'a Option<String>,
    previous: &'a Option<ConfigFingerprint>,
}

fn factory_reset_mac(journal: &FactoryResetJournal, key: &[u8; KEY_LEN]) -> Result<String, String> {
    let mac_key = factory_reset_mac_key(key);
    let payload = FactoryResetJournalMacPayload {
        v: journal.v,
        settings_json: &journal.settings_json,
        entries: &journal.entries,
        checkpoint_scratch_paths: &journal.checkpoint_scratch_paths,
        target_recovery_session: &journal.target_recovery_session,
        previous: &journal.previous,
    };
    let mut encoded = serde_json::to_vec(&payload)
        .map_err(|err| format!("Factory-reset journal could not be serialized: {}", err))?;
    let mut tag = hmac_sha256(&mac_key, &[b"s3-sidekick-factory-reset-journal", &encoded]);
    let out = B64.encode(tag);
    tag.zeroize();
    encoded.zeroize();
    Ok(out)
}

fn verify_factory_reset_mac(
    journal: &FactoryResetJournal,
    key: &[u8; KEY_LEN],
) -> Result<(), String> {
    let expected = factory_reset_mac(journal, key)?;
    let valid = constant_time_eq(journal.mac.as_bytes(), expected.as_bytes());
    if !valid {
        return Err(
            "Factory-reset journal failed authentication; journal retained and no data changed"
                .to_string(),
        );
    }
    Ok(())
}

fn sign_factory_reset_journal(
    journal: &mut FactoryResetJournal,
    key: &[u8; KEY_LEN],
) -> Result<(), String> {
    journal.mac = factory_reset_mac(journal, key)?;
    Ok(())
}

/// Remove every migration stage file, optionally keeping stages named in a
/// live journal. A crash between writing plaintext stages and the durable
/// journal used to leave unprotected copies of user data behind forever.
fn sweep_stray_migration_stages<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    keep: &[ManagedDataId],
) -> Result<(), String> {
    for id in [
        ManagedDataId::Bookmarks,
        ManagedDataId::Connection,
        ManagedDataId::BookmarksBackup,
        ManagedDataId::TransferManifest,
    ] {
        if keep.contains(&id) {
            continue;
        }
        let staged = migration_stage_path(app, id)?;
        remove_file_if_present(&staged)?;
    }
    Ok(())
}

fn quarantine_record(path: &std::path::Path) -> Result<(), String> {
    let stamp = SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or_default();
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "record".to_string());
    let quarantined =
        path.with_file_name(format!("{}.corrupt.{}.{}", name, std::process::id(), stamp));
    std::fs::rename(path, &quarantined).map_err(|err| {
        format!(
            "Failed to quarantine unreadable recovery record '{}': {}",
            path.display(),
            err
        )
    })?;
    fsync_parent(&quarantined)
}

/// Move download-lease records that cannot be parsed aside so destructive
/// cleanup is not wedged by a single corrupt file.
///
/// `quarantine_encrypted` is used only during factory reset, where the vault
/// may be locked and the lease is about to be deleted anyway. Routine migration
/// keeps encrypted legacy leases because the unlocked vault can still read them.
fn quarantine_unreadable_leases<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    quarantine_encrypted: bool,
) -> Result<(), String> {
    let dir = crate::resolved_app_data_dir(app)?.join("download-leases");
    let iter = match std::fs::read_dir(&dir) {
        Ok(iter) => iter,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.to_string()),
    };
    for entry in iter {
        let entry = entry.map_err(|err| err.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let raw = match std::fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(_) => {
                quarantine_record(&path)?;
                continue;
            }
        };
        let unreadable = raw.trim().is_empty() || {
            let looks_like_cipher = looks_encrypted(&raw);
            let valid_lease = serde_json::from_str::<serde_json::Value>(&raw)
                .ok()
                .and_then(|value| {
                    let object = value.as_object()?;
                    let string_field = |key: &str| {
                        object
                            .get(key)
                            .and_then(serde_json::Value::as_str)
                            .is_some_and(|value| !value.is_empty())
                    };
                    Some(
                        string_field("destination")
                            && string_field("temp_path")
                            && string_field("nonce"),
                    )
                })
                .unwrap_or(false);
            (quarantine_encrypted && looks_like_cipher) || (!looks_like_cipher && !valid_lease)
        };
        if unreadable {
            quarantine_record(&path)?;
        }
    }
    Ok(())
}

/// Evidence that a destructive reset supersedes, not preserves.
///
/// The factory-reset journal is already durable at this point, so deleting the
/// migration journal and stages cannot lose data the reset intends to keep.
/// Corrupt download leases are quarantined because cleanup cannot parse them
/// and a single bad file must not make "Delete Everything" impossible.
fn clear_recovery_evidence_for_reset<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<(), String> {
    let journal_path = security_journal_path(app)?;
    remove_file_if_present(&journal_path)?;
    sweep_stray_migration_stages(app, &[])?;
    quarantine_unreadable_leases(app, true)?;
    set_migration_recovery_failure(None);
    Ok(())
}

/// Every file whose contents follow the vault's encryption state.
///
/// Any path that is read or written through `read_protected_file` /
/// `write_protected_file` must appear here, otherwise enabling, disabling, or
/// rekeying the vault leaves it encrypted under a key that no longer exists.
/// `migration_invariant_covers_all_protected_files` guards this.
fn managed_data_file<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    id: ManagedDataId,
) -> Result<(std::path::PathBuf, &'static str), String> {
    match id {
        ManagedDataId::Bookmarks => Ok((bookmarks_path(app)?, "[]")),
        ManagedDataId::Connection => Ok((connection_path(app)?, "")),
        ManagedDataId::BookmarksBackup => Ok((bookmarks_backup_path(app)?, "[]")),
        ManagedDataId::TransferManifest => Ok((transfer_manifest_path(app)?, "")),
    }
}

fn migration_stage_path<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    id: ManagedDataId,
) -> Result<std::path::PathBuf, String> {
    let journal = security_journal_path(app)?;
    let parent = journal
        .parent()
        .ok_or_else(|| "Security journal has no parent directory".to_string())?;
    Ok(parent.join(id.stage_name()))
}

fn managed_data_files<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<Vec<(ManagedDataId, std::path::PathBuf, &'static str)>, String> {
    [
        ManagedDataId::Bookmarks,
        ManagedDataId::Connection,
        ManagedDataId::BookmarksBackup,
        ManagedDataId::TransferManifest,
    ]
    .into_iter()
    .map(|id| {
        let (path, default_value) = managed_data_file(app, id)?;
        Ok((id, path, default_value))
    })
    .collect()
}

fn build_migration_plans<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    enable_encryption: bool,
    key: &[u8; KEY_LEN],
) -> Result<Vec<MigrationPlan>, String> {
    let mut plans = Vec::new();

    for (id, path, default_value) in managed_data_files(app)? {
        if !path.exists() {
            continue;
        }

        let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let already_encrypted = looks_encrypted(&raw);
        let next = if enable_encryption {
            if already_encrypted && id.is_disposable() {
                // Recovery state, not user data. A stale encrypted copy left by
                // an interrupted disable would otherwise block enabling
                // encryption at all, so discard it and start from the default.
                encrypt_text(default_value, key)?
            } else if already_encrypted {
                return Err(format!(
                    "Refusing to enable encryption because '{}' still holds ciphertext from a \
                     previous vault whose key is gone (the current configuration says encryption \
                     is off). Restore the matching 'security.json', or reset security and confirm \
                     deleting that file, then enable encryption again.",
                    path.display()
                ));
            } else {
                encrypt_text(&raw, key)?
            }
        } else if raw.trim().is_empty() {
            default_value.to_string()
        } else if !already_encrypted {
            // Plaintext inside an encrypted vault is either unadopted legacy
            // state (the unlock sweep handles it before this runs) or replaced
            // data. Skipping it used to leave a plaintext destination behind
            // after a disable, so the operation now fails closed instead.
            return Err(format!(
                "Refusing to disable encryption because '{}' is already unencrypted. \
                 Unlock the vault first so the upgrade sweep can adopt legacy plaintext, or \
                 delete the file deliberately.",
                path.display()
            ));
        } else {
            decrypt_text(&raw, key)?
        };

        plans.push(MigrationPlan {
            id,
            staged: migration_stage_path(app, id)?,
            path,
            transformed: next,
        });
    }

    Ok(plans)
}

fn build_rekey_plans<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    old_key: &[u8; KEY_LEN],
    new_key: &[u8; KEY_LEN],
    legacy_plaintext_allowed: bool,
) -> Result<Vec<MigrationPlan>, String> {
    let mut plans = Vec::new();

    for (id, path, _) in managed_data_files(app)? {
        if !path.exists() {
            continue;
        }

        let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let plain = if raw.trim().is_empty() {
            String::new()
        } else if looks_encrypted(&raw) {
            decrypt_text(&raw, old_key)?
        } else if legacy_plaintext_allowed && LEGACY_PLAINTEXT_CAPABLE_FILES.contains(&id) {
            // A managed file can legitimately be plaintext inside an encrypted
            // vault: upgrades add files to the managed set that earlier versions
            // wrote unencrypted (the transfer manifest is one). Attempting to
            // decrypt those used to fail and made rekeying impossible, so adopt
            // them into the vault under the new key instead. The same scope and
            // one-shot marker as the read path apply, so this cannot be used to
            // launder plaintext that a read would reject.
            raw.clone()
        } else {
            return Err(format!(
                "'{}' holds unencrypted data inside an encrypted vault, so it cannot be \
                 re-keyed. Restore the file from a backup, or delete it to start fresh.",
                path.display()
            ));
        };
        let next = encrypt_text(&plain, new_key)?;

        plans.push(MigrationPlan {
            id,
            staged: migration_stage_path(app, id)?,
            path,
            transformed: next,
        });
    }

    Ok(plans)
}

/// Write every transformed payload to its staging file and flush it to disk.
fn stage_migration(plans: &[MigrationPlan]) -> Result<(), String> {
    for plan in plans {
        atomic_write(&plan.staged, &plan.transformed)?;
    }
    Ok(())
}

fn discard_staged(plans: &[MigrationPlan]) {
    for plan in plans {
        let _ = std::fs::remove_file(&plan.staged);
    }
}

/// Move staged payloads over their destinations.
///
/// A missing stage is only acceptable when the destination already holds the
/// exact payload this migration planned; otherwise the commit would drop the
/// only copy of the data and still remove the recovery journal.
fn commit_staged(plans: &[MigrationPlan]) -> Result<(), String> {
    for plan in plans {
        if !plan.staged.exists() {
            match std::fs::read_to_string(&plan.path) {
                Ok(existing) if existing == plan.transformed => continue,
                Ok(_) => {
                    return Err(format!(
                        "Vault migration staging for '{}' is missing and the destination is not in the intended state",
                        plan.path.display()
                    ))
                }
                Err(err) => {
                    return Err(format!(
                        "Vault migration staging for '{}' is missing and the destination could not be read: {}",
                        plan.path.display(),
                        err
                    ))
                }
            }
        }
        let staged = std::fs::read_to_string(&plan.staged).map_err(|err| {
            format!(
                "Failed to verify staged vault migration '{}': {}",
                plan.staged.display(),
                err
            )
        })?;
        if staged != plan.transformed {
            return Err(format!(
                "Refusing to publish '{}': staged payload changed after it was written",
                plan.path.display()
            ));
        }
        std::fs::rename(&plan.staged, &plan.path).map_err(|e| {
            format!(
                "Failed to publish migrated file '{}': {}",
                plan.path.display(),
                e
            )
        })?;
        fsync_parent(&plan.path)?;
    }
    Ok(())
}

/// Authenticate a staged payload against the committed target configuration.
///
/// The old check compared only the 8-byte `kv` field the payload advertises
/// about itself. That value is attacker-writable and says nothing about whether
/// the ciphertext belongs to the committed vault. New payloads carry a keyed
/// metadata tag; every payload must also decrypt under the unlocked target key.
fn verify_staged_payload(path: &std::path::Path, target: &SecurityConfig) -> Result<(), String> {
    let raw = std::fs::read_to_string(path).map_err(|err| {
        format!(
            "Failed to inspect staged vault migration '{}': {}",
            path.display(),
            err
        )
    })?;
    if !target.encryption_enabled {
        if looks_encrypted(&raw) {
            return Err(format!(
                "Staged vault migration '{}' is encrypted but the committed configuration is plaintext",
                path.display()
            ));
        }
        return Ok(());
    }

    let key = require_unlocked_key().map_err(|_| {
        format!(
            "Staged vault migration '{}' cannot be authenticated while the vault is locked. Unlock with your password to finish recovery.",
            path.display()
        )
    })?;
    validate_config_key(target, &key)?;
    let payload: EncryptedPayload = serde_json::from_str(raw.trim()).map_err(|err| {
        format!(
            "Staged vault migration '{}' is not a valid encrypted payload: {}",
            path.display(),
            err
        )
    })?;
    if payload.v != PAYLOAD_VERSION_LEGACY && payload.v != PAYLOAD_VERSION_CURRENT {
        return Err(format!(
            "Staged vault migration '{}' has an unsupported payload version",
            path.display()
        ));
    }
    verify_payload_mac(&payload, &key)?;
    let plain = decrypt_text(&raw, &key)?;
    if plain.is_empty() {
        // The transform is allowed to be empty (the connection default is an
        // empty string), but it must still be a decryptable payload. Nothing
        // further to check.
    }
    Ok(())
}

fn migrated_payload_matches(
    path: &std::path::Path,
    target: &SecurityConfig,
) -> Result<bool, String> {
    let raw = std::fs::read_to_string(path).map_err(|err| {
        format!(
            "Failed to inspect migrated file '{}': {}",
            path.display(),
            err
        )
    })?;
    if target.encryption_enabled {
        let Some(expected) = config_key_check(target) else {
            return Err("Target security configuration has no valid key check".to_string());
        };
        if payload_key_check(&raw).as_deref() != Some(expected.as_str()) {
            return Ok(false);
        }
        let key = require_unlocked_key().map_err(|_| {
            format!(
                "Cannot authenticate migrated file '{}' while the vault is locked",
                path.display()
            )
        })?;
        validate_config_key(target, &key)?;
        match decrypt_text(&raw, &key) {
            Ok(_) => Ok(true),
            Err(_) => Ok(false),
        }
    } else {
        Ok(!looks_encrypted(&raw))
    }
}

/// Perform a vault migration so that no crash can lose data.
fn run_migration<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    plans: &[MigrationPlan],
    previous: &SecurityConfig,
    target: &SecurityConfig,
) -> Result<(), String> {
    let journal_path = security_journal_path(app)?;
    let checkpoint_scratch_paths = collect_transfer_checkpoint_scratch_paths(app, previous)?;

    if let Err(err) = stage_migration(plans) {
        discard_staged(plans);
        return Err(err);
    }

    let journal = MigrationJournal {
        v: 2,
        previous: fingerprint(previous),
        target: target.clone(),
        entries: plans.iter().map(|plan| plan.id).collect(),
        checkpoint_scratch_paths,
    };
    let journal_json = match serde_json::to_string_pretty(&journal) {
        Ok(json) => json,
        Err(err) => {
            discard_staged(plans);
            return Err(err.to_string());
        }
    };
    if let Err(err) = atomic_write(&journal_path, &journal_json) {
        discard_staged(plans);
        return Err(err);
    }

    // Commit point. `atomic_write` renames before syncing the parent directory,
    // so an error does not necessarily mean the target config was not written.
    // Only discard recovery evidence when the on-disk config is provably still
    // the previous one; otherwise leave the journal/stages intact and fail
    // closed so startup can decide which side survived the crash.
    if let Err(err) = save_security_config(app, target) {
        match load_security_config(app) {
            Ok(current) if fingerprint(&current) == fingerprint(previous) => {
                discard_staged(plans);
                if let Err(cleanup_error) = remove_file_if_present(&journal_path) {
                    set_migration_recovery_failure(Some(cleanup_error.clone()));
                    return Err(format!(
                        "{}. The old vault configuration is intact, but its uncommitted journal could not be removed: {}",
                        err, cleanup_error
                    ));
                }
                return Err(err);
            }
            Ok(current) if fingerprint(&current) == fingerprint(target) => {
                let recovery_error = format!(
                    "Vault configuration may have committed but its directory sync failed: {}. Migration journal and staging were retained for recovery",
                    err
                );
                set_migration_recovery_failure(Some(recovery_error.clone()));
                let _ = set_unlocked_key(None, 0);
                return Err(recovery_error);
            }
            Ok(_) => {
                let recovery_error = format!(
                    "Vault configuration is neither the previous nor target state after a failed commit: {}. Migration journal and staging were retained",
                    err
                );
                set_migration_recovery_failure(Some(recovery_error.clone()));
                let _ = set_unlocked_key(None, 0);
                return Err(recovery_error);
            }
            Err(inspect_error) => {
                let recovery_error = format!(
                    "Vault configuration commit failed and its on-disk state could not be verified: {} (inspection failed: {}). Migration journal and staging were retained",
                    err, inspect_error
                );
                set_migration_recovery_failure(Some(recovery_error.clone()));
                let _ = set_unlocked_key(None, 0);
                return Err(recovery_error);
            }
        }
    }

    if let Err(publish_error) = commit_staged(plans) {
        // Try to complete immediately while the old key is still available for
        // any remaining cleanup. If that also fails, recovery remains journaled
        // and all protected I/O is blocked; never continue with a target config
        // and a stale in-memory key.
        if let Err(recovery_error) = recover_interrupted_migration(app) {
            let _ = set_unlocked_key(None, 0);
            return Err(format!(
                "{}. Immediate vault recovery also failed: {}",
                publish_error, recovery_error
            ));
        }
        return Ok(());
    }

    if let Err(quarantine_error) = quarantine_unreadable_leases(app, false) {
        set_migration_recovery_failure(Some(quarantine_error.clone()));
        let _ = set_unlocked_key(None, 0);
        return Err(format!(
            "Vault data was migrated, but unreadable recovery records could not be quarantined: {}",
            quarantine_error
        ));
    }
    if let Err(cleanup_error) = purge_transfer_checkpoints(app, &journal.checkpoint_scratch_paths) {
        set_migration_recovery_failure(Some(cleanup_error.clone()));
        let _ = set_unlocked_key(None, 0);
        return Err(format!(
            "Vault data was migrated, but checkpoint cleanup failed and protected I/O has been blocked: {}",
            cleanup_error
        ));
    }

    if let Err(err) = std::fs::remove_file(&journal_path).map_err(|err| err.to_string()) {
        set_migration_recovery_failure(Some(err.clone()));
        let _ = set_unlocked_key(None, 0);
        return Err(format!(
            "Vault migration committed, but its recovery journal could not be removed: {}",
            err
        ));
    }
    if let Err(err) = fsync_parent(&journal_path) {
        set_migration_recovery_failure(Some(err.clone()));
        let _ = set_unlocked_key(None, 0);
        return Err(format!(
            "Vault migration committed, but journal cleanup was not durable: {}",
            err
        ));
    }
    set_migration_recovery_failure(None);
    Ok(())
}

fn run_biometric_invalidating_migration<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    plans: &[MigrationPlan],
    previous: &SecurityConfig,
    target: &SecurityConfig,
) -> Result<Option<String>, String> {
    // A failed migration restores `biometric_enrolled = true`, and in that case
    // the retained credential is still the one the committed config describes.
    crate::biometric::journal_cleanup_unless_enrolled(app)?;
    let migration_result = run_migration(app, plans, previous, target);

    if let Err(migration_error) = migration_result {
        let journal_pending = security_journal_path(app)
            .map(|path| path.exists())
            .map_err(|path_error| {
                format!(
                    "{}. Biometric cleanup intent was retained because migration state could not be inspected: {}",
                    migration_error, path_error
                )
            })?;
        if journal_pending {
            return Err(migration_error);
        }

        return match recover_interrupted_migration(app) {
            Ok(()) => Err(migration_error),
            Err(cleanup_error) => {
                let _ = set_unlocked_key(None, 0);
                Err(format!(
                    "{}. Biometric cleanup recovery also failed: {}",
                    migration_error, cleanup_error
                ))
            }
        };
    }

    // The vault migration is committed. A failure here only leaves the old
    // biometric credential queued for cleanup; it must not revoke the new key
    // or report the rekey as failed. Callers keep the new vault usable and
    // surface this warning to the user.
    if let Err(cleanup_error) = recover_interrupted_migration(app) {
        eprintln!(
            "Vault migration committed, but biometric cleanup is pending and will be retried: {}",
            cleanup_error
        );
        return Ok(Some(format!(
            "Your new vault is active, but biometric cleanup is still pending and will be retried: {}",
            cleanup_error
        )));
    }
    Ok(None)
}

fn recover_interrupted_migration_inner<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<(), String> {
    let journal_path = security_journal_path(app)?;
    if !journal_path.exists() {
        sweep_stray_migration_stages(app, &[])?;
        return Ok(());
    }

    let raw = std::fs::read_to_string(&journal_path).map_err(|err| err.to_string())?;
    let journal: MigrationJournal = serde_json::from_str(&raw).map_err(|err| {
        format!(
            "Vault migration journal '{}' is unreadable; it and all staging files were retained: {}",
            journal_path.display(),
            err
        )
    })?;
    if journal.v != 2 {
        return Err(format!(
            "Unsupported vault migration journal version {}; journal retained",
            journal.v
        ));
    }

    let current = load_security_config(app)?;
    let current_fingerprint = fingerprint(&current);
    let committed = current_fingerprint == fingerprint(&journal.target);
    let uncommitted = current_fingerprint == journal.previous;
    if !committed && !uncommitted {
        return Err(
            "Security configuration matches neither side of the pending vault migration; journal retained"
                .to_string(),
        );
    }

    if committed {
        for id in &journal.entries {
            let (path, _) = managed_data_file(app, *id)?;
            let staged = migration_stage_path(app, *id)?;
            if staged.is_file() {
                verify_staged_payload(&staged, &journal.target)?;
                std::fs::rename(&staged, &path).map_err(|err| {
                    format!(
                        "Failed to complete vault migration for '{}': {}",
                        path.display(),
                        err
                    )
                })?;
                fsync_parent(&path)?;
            } else if !path.is_file() || !migrated_payload_matches(&path, &journal.target)? {
                return Err(format!(
                    "Vault migration staging for '{}' is missing and the destination is not in the committed state",
                    path.display()
                ));
            }
        }
        quarantine_unreadable_leases(app, false)?;
        purge_transfer_checkpoints(app, &journal.checkpoint_scratch_paths)?;
    } else {
        // The commit point was never reached, so originals must stay intact.
        for id in &journal.entries {
            let staged = migration_stage_path(app, *id)?;
            match std::fs::remove_file(&staged) {
                Ok(()) => fsync_parent(&staged)?,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    return Err(format!(
                        "Failed to discard uncommitted migration stage '{}': {}",
                        staged.display(),
                        err
                    ));
                }
            }
        }
    }

    std::fs::remove_file(&journal_path).map_err(|err| err.to_string())?;
    fsync_parent(&journal_path)?;
    sweep_stray_migration_stages(app, &[])?;
    Ok(())
}

/// Finish or unwind a migration interrupted by a crash or power loss, then
/// finish any factory reset whose durable intent was recorded.
///
/// The two recoveries run independently: a broken migration journal must not
/// prevent a durable factory reset from being replayed (and vice versa). Errors
/// are aggregated and only the storage failures latch protected I/O. A biometric
/// cleanup failure is reported but deliberately cannot block password unlock:
/// the credential journal stays on disk and is retried on the next operation.
pub(crate) fn recover_interrupted_migration<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<(), String> {
    let mut errors = Vec::new();
    let migration_result = recover_interrupted_migration_inner(app);
    let reset_pending = factory_reset_journal_path(app)
        .map(|path| path.exists())
        .unwrap_or(true);
    let reset_result = recover_interrupted_factory_reset_inner(app, FactoryResetReplay::Automatic);
    let reset_succeeded = reset_pending && reset_result.is_ok();
    let mut storage_failed = false;
    if let Err(error) = migration_result {
        storage_failed = true;
        errors.push(error);
    }
    if let Err(error) = reset_result {
        storage_failed = true;
        errors.push(error);
    }
    if let Err(error) = crate::biometric::recover_pending_biometric_cleanup(app) {
        errors.push(error);
    }
    if reset_succeeded {
        // The reset journal supersedes any migration evidence it just cleared.
        set_migration_recovery_failure(None);
    } else if storage_failed {
        set_migration_recovery_failure(Some(errors.join("; ")));
    } else {
        set_migration_recovery_failure(None);
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

/// Recover storage state without letting a stuck biometric credential block
/// password unlock. The biometric journal is retained for a later retry.
fn recover_interrupted_storage<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<(), String> {
    let mut errors = Vec::new();
    let migration_result = recover_interrupted_migration_inner(app);
    let reset_pending = factory_reset_journal_path(app)
        .map(|path| path.exists())
        .unwrap_or(true);
    let reset_result = recover_interrupted_factory_reset_inner(app, FactoryResetReplay::Automatic);
    let reset_succeeded = reset_pending && reset_result.is_ok();
    let mut storage_failed = false;
    if let Err(error) = migration_result {
        storage_failed = true;
        errors.push(error);
    }
    if let Err(error) = reset_result {
        storage_failed = true;
        errors.push(error);
    }
    if reset_succeeded {
        set_migration_recovery_failure(None);
    } else if storage_failed {
        set_migration_recovery_failure(Some(errors.join("; ")));
    } else {
        set_migration_recovery_failure(None);
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

pub(crate) fn security_status(config: &SecurityConfig) -> SecurityStatus {
    security_status_with_warning(config, None)
}

fn security_status_with_warning(
    config: &SecurityConfig,
    cleanup_warning: Option<String>,
) -> SecurityStatus {
    SECURITY_ENCRYPTION_ENABLED.store(config.encryption_enabled, Ordering::Release);
    SecurityStatus {
        initialized: config.initialized,
        encryption_enabled: config.encryption_enabled,
        unlocked: is_unlocked(),
        lock_timeout_minutes: config.lock_timeout_minutes,
        biometric_available: crate::biometric::is_available(),
        biometric_enrolled: config.biometric_enrolled,
        lock_timeout_defaulted: LEGACY_LOCK_TIMEOUT_DEFAULTED.load(Ordering::Acquire),
        cleanup_warning,
    }
}

/// Run a vault operation off the async executor.
///
/// Every one of these commands performs a PBKDF2 derivation (600,000 HMAC
/// rounds by default) and holds the blocking storage mutex. Doing that directly
/// inside an async command body stalls a Tokio worker for the duration; moving
/// the whole body onto the blocking pool keeps the runtime responsive and keeps
/// the `MutexGuard` from ever crossing an await point.
///
/// Also shared by the metadata commands in `main.rs`, whose small-file reads
/// and writes likewise must not stall async workers.
pub(crate) async fn run_blocking<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    match tokio::task::spawn_blocking(work).await {
        Ok(result) => result,
        Err(err) => Err(format!("Security task failed: {}", err)),
    }
}

#[tauri::command]
pub(crate) async fn get_security_status(app: tauri::AppHandle) -> Result<SecurityStatus, String> {
    run_blocking(move || {
        let _storage_guard = lock_storage_meta()?;
        let config = load_security_config(&app)?;
        Ok(security_status(&config))
    })
    .await
}

#[tauri::command]
pub(crate) async fn initialize_security(
    app: tauri::AppHandle,
    enable_encryption: bool,
    password: Option<String>,
) -> Result<SecurityStatus, String> {
    run_blocking(move || initialize_security_inner(&app, enable_encryption, password)).await
}

fn initialize_security_inner<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    enable_encryption: bool,
    password: Option<String>,
) -> Result<SecurityStatus, String> {
    let _storage_guard = lock_storage_ops()?;
    ensure_migration_recovered()?;
    let mut password = Zeroizing::new(password);
    let current = load_security_config(app)?;
    if current.initialized {
        // Initialization never changes an existing vault. Reporting success
        // for a different request (another password, or the other encryption
        // mode) would tell the user their new password was set when it was
        // silently ignored.
        let differs = enable_encryption != current.encryption_enabled
            || (enable_encryption && password.as_deref().is_some_and(|p| !p.is_empty()));
        if differs {
            return Err(
                "Secure storage is already set up. Change encryption or the password in Settings > Security."
                    .to_string(),
            );
        }
        return Ok(security_status(&current));
    }

    if !enable_encryption {
        ensure_no_encrypted_managed_files(app)?;
        let config = SecurityConfig {
            initialized: true,
            encryption_enabled: false,
            salt: String::new(),
            verifier: String::new(),
            lock_timeout_minutes: DEFAULT_LOCK_TIMEOUT_MINUTES,
            pbkdf2_iterations: 0,
            kdf: KdfAlgorithm::Argon2id,
            argon2_memory_kib: ARGON2_MEMORY_KIB,
            argon2_iterations: ARGON2_ITERATIONS,
            argon2_parallelism: ARGON2_PARALLELISM,
            policy_schema: POLICY_SCHEMA_CURRENT,
            biometric_enrolled: false,
            legacy_plaintext_adopted: true,
            legacy_plaintext_adoption_proof: String::new(),
            policy_mac: String::new(),
        };
        set_unlocked_key(None, 0)?;
        save_security_config(app, &config)?;
        clear_unlock_failures();
        return Ok(security_status(&config));
    }

    let pw = Zeroizing::new(
        password
            .take()
            .filter(|p| !p.is_empty())
            .ok_or_else(|| "Password is required to enable encryption".to_string())?,
    );
    validate_password_length(&pw)?;
    let mut salt = [0u8; SALT_LEN];
    rand::rngs::OsRng.fill_bytes(&mut salt);
    let key = derive_argon2_key(
        &pw,
        &salt,
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
    )?;
    let mut verifier = key_verifier(&key);
    let config = argon2_config(&salt, &verifier, &key);
    verifier.zeroize();

    let plans = build_migration_plans(app, true, &key)?;
    run_migration(app, &plans, &current, &config)?;

    set_unlocked_key(Some(*key), config.lock_timeout_minutes as u64 * 60)?;
    clear_unlock_failures();
    Ok(security_status(&config))
}

fn validate_password_length(password: &str) -> Result<(), String> {
    if password.chars().count() < 12 {
        return Err("Password must be at least 12 characters".to_string());
    }
    if password.chars().count() > 256 {
        return Err("Password must be at most 256 characters".to_string());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn unlock_security(
    app: tauri::AppHandle,
    password: String,
) -> Result<SecurityStatus, String> {
    run_blocking(move || unlock_security_inner(&app, password)).await
}

fn unlock_security_inner<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    password: String,
) -> Result<SecurityStatus, String> {
    let _attempt = UnlockAttemptGuard::acquire()?;
    let storage_guard = lock_storage_ops()?;
    let password = Zeroizing::new(password);
    let mut config = load_security_config(app)?;
    if !config.initialized || !config.encryption_enabled {
        set_unlocked_key(None, 0)?;
        clear_unlock_failures();
        return Ok(security_status(&config));
    }

    check_unlock_throttle(&config)?;
    let salt = validate_kdf_params(&config)?;
    let expected_verifier = B64
        .decode(&config.verifier)
        .map_err(|e| format!("Invalid security verifier: {}", e))?;
    if expected_verifier.len() != KEY_LEN {
        return Err("Invalid security verifier length".to_string());
    }

    let key = derive_config_key(&password, &salt, &config)?;
    let mut verifier = key_verifier(&key);
    if !constant_time_eq(verifier.as_slice(), expected_verifier.as_slice()) {
        verifier.zeroize();
        let delay = record_unlock_failure(&config);
        // Backoff must never hold the protected-storage lock: a wrong password
        // would otherwise stall every vault operation for up to a minute.
        drop(storage_guard);
        std::thread::sleep(delay);
        return Err("Invalid password".to_string());
    }
    verifier.zeroize();

    // The password proves possession of the vault key; only now can the keyed
    // policy tag be checked. A mismatch is tampering, not a typo, so it must not
    // count against the password throttle.
    verify_policy_integrity(&config, &key)?;
    // A legacy zero predates the current default. Do not re-sign "never" as if
    // the user had chosen it; adopt 15 minutes and let the UI show a notice.
    normalize_legacy_lock_timeout(&mut config);

    let timeout_secs = config.lock_timeout_minutes as u64 * 60;
    set_unlocked_key(Some(*key), timeout_secs)?;
    if let Err(err) = recover_interrupted_storage(app) {
        let _ = set_unlocked_key(None, 0);
        return Err(err);
    }
    // Credential cleanup is best-effort here: a missing or wedged platform
    // credential store must never turn a correct password into a failed unlock.
    // The cleanup journal is retained so the operation retries later.
    let _ = crate::biometric::recover_pending_biometric_cleanup(app);
    // Re-read config immediately so flags cleared or migrated during recovery are
    // visible before adoption and Argon2id rekey persist or inspect them.
    if let Ok(mut recovered) = load_security_config(app) {
        normalize_legacy_lock_timeout(&mut recovered);
        config = recovered;
    }

    let mut cleanup_warning = None;
    if config.encryption_enabled {
        // Must precede the rekey below: a migration reads every managed file and
        // checkpoint, so any file an earlier version left in plaintext has to be
        // adopted before that read happens.
        if let Err(err) = adopt_legacy_plaintext_files(app, &mut config) {
            let _ = set_unlocked_key(None, 0);
            return Err(err);
        }

        if config.kdf == KdfAlgorithm::Pbkdf2 {
            cleanup_warning =
                lazily_rekey_to_argon2id(app, &mut config, &password, &key, timeout_secs)?;
        }
    }
    // Upgrade a configuration written before the policy tag existed, and
    // re-sign after adoption or credential cleanup changed the legacy flags.
    // Re-read first so a cleanup that ran during recovery is not overwritten by
    // the stale snapshot this unlock started with. Best-effort: a read-only data
    // directory must not turn a correct password into a failed unlock.
    if let Ok(current_key) = require_unlocked_key() {
        if let Ok(mut current) = load_security_config(app) {
            normalize_legacy_lock_timeout(&mut current);
            if current.encryption_enabled
                && (current.policy_schema < POLICY_SCHEMA_CURRENT
                    || current.policy_mac != policy_mac_string(&current, &current_key))
            {
                sign_policy(&mut current, &current_key);
                let _ = save_security_config(app, &current);
            }
            config = current;
        }
    }
    clear_unlock_failures();

    Ok(security_status_with_warning(&config, cleanup_warning))
}

/// Rekey a legacy PBKDF2 vault to Argon2id after the password was proven.
///
/// The old configuration stays authoritative until `run_migration` commits its
/// journaled target. A failure before that point is deliberately non-fatal:
/// the user keeps a working PBKDF2 vault and the migration is retried on the
/// next unlock. A failure after the commit point is returned as an error
/// because the on-disk configuration and staged files must be recovered; the
/// caller relocks in that case rather than leaving a stale in-memory key.
fn lazily_rekey_to_argon2id<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    config: &mut SecurityConfig,
    password: &str,
    old_key: &[u8; KEY_LEN],
    timeout_secs: u64,
) -> Result<Option<String>, String> {
    let previous = config.clone();
    let mut new_salt = [0u8; SALT_LEN];
    rand::rngs::OsRng.fill_bytes(&mut new_salt);
    let new_key = derive_argon2_key(
        password,
        &new_salt,
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
    )?;
    let mut new_verifier = key_verifier(&new_key);

    let legacy_plaintext_allowed = match legacy_plaintext_adoption_completed(&previous, old_key) {
        Ok(completed) => !completed,
        Err(err) => {
            new_verifier.zeroize();
            return Err(err);
        }
    };
    let plans = match build_rekey_plans(app, old_key, &new_key, legacy_plaintext_allowed) {
        Ok(plans) => plans,
        Err(err) => {
            new_verifier.zeroize();
            return continue_unlock_after_deferred_rekey(app, config, &previous, &err)
                .map(|()| None);
        }
    };

    let mut target = previous.clone();
    target.salt = B64.encode(new_salt);
    target.verifier = B64.encode(new_verifier);
    new_verifier.zeroize();
    target.kdf = KdfAlgorithm::Argon2id;
    target.argon2_memory_kib = ARGON2_MEMORY_KIB;
    target.argon2_iterations = ARGON2_ITERATIONS;
    target.argon2_parallelism = ARGON2_PARALLELISM;
    target.pbkdf2_iterations = PBKDF2_ITERATIONS;
    target.biometric_enrolled = false;
    // Every managed file is rewritten and every checkpoint purged by the
    // migration below, so nothing can still be legitimately plaintext.
    target.legacy_plaintext_adopted = true;
    target.legacy_plaintext_adoption_proof = adoption_proof_string(&new_key);
    sign_policy(&mut target, &new_key);

    let cleanup_warning =
        match run_biometric_invalidating_migration(app, &plans, &previous, &target) {
            Ok(warning) => warning,
            Err(err) => {
                continue_unlock_after_deferred_rekey(app, config, &previous, &err)?;
                return Ok(None);
            }
        };

    if let Err(err) = set_unlocked_key(Some(*new_key), timeout_secs) {
        let _ = set_unlocked_key(None, 0);
        return Err(err);
    }
    *config = target;
    Ok(cleanup_warning)
}

/// Keep the old PBKDF2 vault usable when an Argon2 rekey failed before commit.
///
/// Continuing is only safe when the on-disk configuration is provably still the
/// previous one, no migration journal remains, recovery is healthy, and the old
/// key is still resident. Otherwise the failure reached the commit point and
/// the caller must relock so startup recovery sees a consistent state.
fn continue_unlock_after_deferred_rekey<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    config: &mut SecurityConfig,
    previous: &SecurityConfig,
    error: &str,
) -> Result<(), String> {
    let previous_intact = ensure_migration_recovered().is_ok()
        && security_journal_path(app)
            .map(|path| !path.exists())
            .unwrap_or(false)
        && require_unlocked_key().is_ok()
        && load_security_config(app)
            .map(|current| fingerprint(&current) == fingerprint(previous))
            .unwrap_or(false);
    if !previous_intact {
        let _ = set_unlocked_key(None, 0);
        return Err(error.to_string());
    }
    eprintln!(
        "Vault rekey to Argon2id was deferred; the existing PBKDF2 configuration remains in use \
         and the migration will be retried on the next unlock: {}",
        error
    );
    *config = previous.clone();
    Ok(())
}

#[tauri::command]
pub(crate) async fn set_security_encryption(
    app: tauri::AppHandle,
    enable_encryption: bool,
    current_password: Option<String>,
    new_password: Option<String>,
) -> Result<SecurityStatus, String> {
    run_blocking(move || {
        // Turning encryption off destroys the only key that can read the vault.
        // Require a fresh native decision, not just whatever the webview sent.
        if !enable_encryption
            && !confirm_security_state_change(
                &app,
                "Turn Off Encryption",
                "Saved connections and your last-used connection will be stored unencrypted on this device. Continue?",
                "Turn Off Encryption",
            )
        {
            return Err(SECURITY_CONFIRMATION_CANCELLED.to_string());
        }
        set_security_encryption_inner(&app, enable_encryption, current_password, new_password)
    })
    .await
}

fn set_security_encryption_inner<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    enable_encryption: bool,
    current_password: Option<String>,
    new_password: Option<String>,
) -> Result<SecurityStatus, String> {
    let current_password = Zeroizing::new(current_password);
    let new_password = Zeroizing::new(new_password);
    let storage_guard = try_lock_storage_ops()?;
    ensure_migration_recovered()?;
    let mut config = load_security_config(app)?;
    if !config.initialized {
        return Err("Security is not initialized".to_string());
    }
    if config.encryption_enabled == enable_encryption {
        return Ok(security_status(&config));
    }
    let previous = config.clone();

    if enable_encryption {
        // A plaintext configuration may carry `0` (auto-lock was meaningless
        // before the vault existed). Never preserve that as an encrypted
        // "never" policy without a separate native confirmation.
        if config.lock_timeout_minutes == 0 {
            config.lock_timeout_minutes = DEFAULT_LOCK_TIMEOUT_MINUTES;
        }
        let pw = Zeroizing::new(
            new_password
                .as_ref()
                .filter(|password| !password.is_empty())
                .cloned()
                .ok_or_else(|| "New password is required".to_string())?,
        );
        validate_password_length(&pw)?;
        let mut salt = [0u8; SALT_LEN];
        rand::rngs::OsRng.fill_bytes(&mut salt);
        let key = derive_argon2_key(
            &pw,
            &salt,
            ARGON2_MEMORY_KIB,
            ARGON2_ITERATIONS,
            ARGON2_PARALLELISM,
        )?;
        let mut verifier = key_verifier(&key);

        let plans = build_migration_plans(app, true, &key)?;
        config.encryption_enabled = true;
        config.salt = B64.encode(salt);
        config.verifier = B64.encode(verifier);
        verifier.zeroize();
        config.pbkdf2_iterations = PBKDF2_ITERATIONS;
        config.kdf = KdfAlgorithm::Argon2id;
        config.argon2_memory_kib = ARGON2_MEMORY_KIB;
        config.argon2_iterations = ARGON2_ITERATIONS;
        config.argon2_parallelism = ARGON2_PARALLELISM;
        config.legacy_plaintext_adopted = true;
        config.legacy_plaintext_adoption_proof = adoption_proof_string(&key);
        sign_policy(&mut config, &key);

        run_migration(app, &plans, &previous, &config)?;

        set_unlocked_key(Some(*key), config.lock_timeout_minutes as u64 * 60)?;
        clear_unlock_failures();
        return Ok(security_status(&config));
    }

    let current_password = Zeroizing::new(
        current_password
            .as_ref()
            .filter(|password| !password.is_empty())
            .cloned()
            .ok_or_else(|| "Current password is required".to_string())?,
    );
    check_unlock_throttle(&config)?;
    let salt = validate_kdf_params(&config)?;
    let key = derive_config_key(&current_password, &salt, &config)?;
    let mut verifier = key_verifier(&key);
    let expected_verifier = B64
        .decode(&config.verifier)
        .map_err(|e| format!("Invalid security verifier: {}", e))?;
    if !constant_time_eq(verifier.as_slice(), expected_verifier.as_slice()) {
        verifier.zeroize();
        let delay = record_unlock_failure(&config);
        drop(storage_guard);
        std::thread::sleep(delay);
        return Err("Invalid password".to_string());
    }
    verifier.zeroize();

    // Refuse to turn off encryption for a policy file that was edited after the
    // vault was last verified; that state must be repaired, not laundered into
    // a fresh plaintext configuration.
    verify_policy_integrity(&config, &key)?;

    let plans = build_migration_plans(app, false, &key)?;
    drop(key);

    config.encryption_enabled = false;
    config.salt.clear();
    config.verifier.clear();
    config.biometric_enrolled = false;
    config.legacy_plaintext_adopted = true;
    config.legacy_plaintext_adoption_proof.clear();
    config.policy_schema = POLICY_SCHEMA_CURRENT;
    config.policy_mac.clear();

    let cleanup_warning = run_biometric_invalidating_migration(app, &plans, &previous, &config)?;

    set_unlocked_key(None, 0)?;
    clear_unlock_failures();
    Ok(security_status_with_warning(&config, cleanup_warning))
}

#[tauri::command]
pub(crate) async fn change_security_password(
    app: tauri::AppHandle,
    current_password: String,
    new_password: String,
) -> Result<SecurityStatus, String> {
    run_blocking(move || change_security_password_inner(&app, current_password, new_password)).await
}

fn change_security_password_inner<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    current_password: String,
    new_password: String,
) -> Result<SecurityStatus, String> {
    let current_password = Zeroizing::new(current_password);
    let new_password = Zeroizing::new(new_password);
    let storage_guard = try_lock_storage_ops()?;
    ensure_migration_recovered()?;
    let mut config = load_security_config(app)?;
    if !config.initialized || !config.encryption_enabled {
        return Err("Encryption is not enabled".to_string());
    }
    validate_password_length(&new_password)?;

    check_unlock_throttle(&config)?;
    let old_salt = validate_kdf_params(&config)?;
    let old_key = derive_config_key(&current_password, &old_salt, &config)?;
    let mut old_verifier = key_verifier(&old_key);
    let expected_verifier = B64
        .decode(&config.verifier)
        .map_err(|e| format!("Invalid security verifier: {}", e))?;
    if !constant_time_eq(old_verifier.as_slice(), expected_verifier.as_slice()) {
        old_verifier.zeroize();
        let delay = record_unlock_failure(&config);
        drop(storage_guard);
        std::thread::sleep(delay);
        return Err("Invalid password".to_string());
    }
    old_verifier.zeroize();
    verify_policy_integrity(&config, &old_key)?;
    normalize_legacy_lock_timeout(&mut config);
    let previous = config.clone();

    let mut new_salt = [0u8; SALT_LEN];
    rand::rngs::OsRng.fill_bytes(&mut new_salt);
    let new_key = derive_argon2_key(
        &new_password,
        &new_salt,
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
    )?;
    let mut new_verifier = key_verifier(&new_key);

    let legacy_plaintext_allowed = match legacy_plaintext_adoption_completed(&config, &old_key) {
        Ok(completed) => !completed,
        Err(err) => {
            new_verifier.zeroize();
            return Err(err);
        }
    };
    let plans = match build_rekey_plans(app, &old_key, &new_key, legacy_plaintext_allowed) {
        Ok(plans) => plans,
        Err(err) => {
            new_verifier.zeroize();
            return Err(err);
        }
    };
    drop(old_key);

    config.salt = B64.encode(new_salt);
    config.verifier = B64.encode(new_verifier);
    new_verifier.zeroize();
    config.pbkdf2_iterations = PBKDF2_ITERATIONS;
    config.kdf = KdfAlgorithm::Argon2id;
    config.argon2_memory_kib = ARGON2_MEMORY_KIB;
    config.argon2_iterations = ARGON2_ITERATIONS;
    config.argon2_parallelism = ARGON2_PARALLELISM;
    config.biometric_enrolled = false;
    config.legacy_plaintext_adopted = true;
    config.legacy_plaintext_adoption_proof = adoption_proof_string(&new_key);
    sign_policy(&mut config, &new_key);

    let cleanup_warning = run_biometric_invalidating_migration(app, &plans, &previous, &config)?;

    set_unlocked_key(Some(*new_key), config.lock_timeout_minutes as u64 * 60)?;
    clear_unlock_failures();

    Ok(security_status_with_warning(&config, cleanup_warning))
}

#[tauri::command]
pub(crate) async fn lock_security(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> Result<SecurityStatus, String> {
    // Close registration before clearing the key so no new S3 client can slip
    // in behind the lock, then cancel and drain every registered client. The
    // key is cleared even when the drain times out; security wins over
    // transfer cleanup.
    let mut registry_error = None;
    let mut gate = None;
    let drain_result = match crate::s3::close_transfer_registry() {
        Ok((registry_gate, tokens)) => {
            gate = Some(registry_gate);
            crate::s3::cancel_tokens(tokens);
            crate::s3::cancel_all_registered_transfers("lock").await
        }
        Err(err) => {
            registry_error = Some(err);
            Ok(())
        }
    };
    let invalidation = crate::lock_s3_state(&state).map(|mut s3| {
        crate::s3::invalidate_connection_session(&mut s3);
    });
    let lock_result = run_blocking(move || lock_security_inner(&app)).await;
    // Reopening is safe only after a successful drain: the vault stays locked
    // and `require_s3_access` still gates every new registration. A failed
    // drain keeps the gate closed (security wins over cleanup).
    if let Some(registry_gate) = gate.as_mut() {
        if drain_result.is_ok() {
            registry_gate.reopen();
        } else {
            registry_gate.keep_closed();
        }
    }
    let status = lock_result?;
    invalidation?;
    if let Some(err) = registry_error {
        return Err(format!(
            "Encrypted storage was locked, but the transfer registry could not be closed: {}",
            err
        ));
    }
    drain_result?;
    Ok(status)
}

fn lock_security_inner<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
) -> Result<SecurityStatus, String> {
    // Take the storage gate before clearing the key. An unlock or rekey that
    // already started holds this gate and will be waited out; one that starts
    // afterwards cannot install a key until this lock has cleared it. Clearing
    // first allowed a concurrent unlock to revive the vault after the lock
    // returned. A damaged security.json must still never leave the vault open.
    let storage_guard = lock_storage_meta();
    S3_SESSION_RETIREMENT_REQUIRED.store(true, Ordering::Release);
    clear_unlocked_key();
    let config = match storage_guard {
        Ok(guard) => {
            let config = load_security_config(app);
            drop(guard);
            config
        }
        Err(err) => Err(err),
    };
    let config = config?;
    Ok(security_status(&config))
}

/// Whether a new auto-lock value needs a fresh native decision.
///
/// Any increase weakens auto-lock, and any value above the current default
/// weakens it even when it shortens a previously longer custom value. Turning
/// auto-lock off is the strongest weakening. Turning it on from "Never" (0) is
/// a strengthening, because "Never" is the weakest setting of all.
fn lock_timeout_change_weakens(current: u16, requested: u16) -> bool {
    if requested == current || current == 0 {
        return false;
    }
    requested == 0 || requested > current || requested > DEFAULT_LOCK_TIMEOUT_MINUTES
}

#[tauri::command]
pub(crate) async fn set_lock_timeout(
    app: tauri::AppHandle,
    minutes: u16,
) -> Result<SecurityStatus, String> {
    if minutes > MAX_LOCK_TIMEOUT_MINUTES {
        return Err(format!(
            "Lock timeout must be between 0 and {} minutes",
            MAX_LOCK_TIMEOUT_MINUTES
        ));
    }
    run_blocking(move || {
        let current = {
            let _storage_guard = lock_storage_meta()?;
            load_security_config(&app)?.lock_timeout_minutes
        };
        // Any increase weakens auto-lock; any value beyond the 15-minute
        // default also weakens it even when it shortens a previously longer
        // custom value. Turning it off is the strongest weakening. All of these
        // need a fresh native decision, not just a renderer call.
        let weakens = lock_timeout_change_weakens(current, minutes);
        if weakens {
            let (title, message, confirm_label) = if minutes == 0 {
                (
                    "Turn Off Auto-Lock",
                    "Auto-lock will be disabled and encrypted storage will stay unlocked until you lock it or quit S3 Sidekick. Continue?".to_string(),
                    "Turn Off Auto-Lock",
                )
            } else {
                (
                    "Weaken Auto-Lock",
                    format!(
                        "Auto-lock will be extended to {} minutes. Encrypted storage may stay unlocked longer while you are away. Continue?",
                        minutes
                    ),
                    "Extend Auto-Lock",
                )
            };
            if !confirm_security_state_change(&app, title, &message, confirm_label) {
                return Err(SECURITY_CONFIRMATION_CANCELLED.to_string());
            }
        }
        set_lock_timeout_inner(&app, minutes, current)
    })
    .await
}

/// Apply a new auto-lock value that was confirmed against `observed_current`.
///
/// The confirmation decision was made from a value read before the native
/// dialog, so the stored value is re-checked under the storage lock. If it moved
/// in the meantime the confirmation no longer describes this change: refuse and
/// let the user decide again instead of applying a weakening nobody confirmed.
fn set_lock_timeout_inner<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    minutes: u16,
    observed_current: u16,
) -> Result<SecurityStatus, String> {
    let _storage_guard = lock_storage_meta()?;
    let mut config = load_security_config(app)?;
    // Changing the idle policy is a vault operation. Allowing it while locked
    // let an unauthenticated caller silently disable auto-lock (or shorten it)
    // before the password was ever presented.
    if config.encryption_enabled && !is_unlocked() {
        return Err(
            "Unlock encrypted storage with your password before changing auto-lock.".to_string(),
        );
    }
    if config.lock_timeout_minutes != observed_current {
        return Err("Auto-lock changed while confirming. Try the change again.".to_string());
    }
    if config.encryption_enabled {
        let key = require_unlocked_key().map_err(|_| {
            "Unlock encrypted storage with your password before changing auto-lock.".to_string()
        })?;
        // Refuse to launder a policy file that was edited after the process
        // last verified it: the new choice must be signed, not the old one.
        verify_policy_integrity(&config, &key)?;
        config.lock_timeout_minutes = minutes;
        sign_policy(&mut config, &key);
    } else {
        config.lock_timeout_minutes = minutes;
        config.policy_schema = POLICY_SCHEMA_CURRENT;
        config.policy_mac.clear();
    }
    save_security_config(app, &config)?;
    let mut guard = key_state()
        .lock()
        .map_err(|_| "Internal key state error".to_string())?;
    expire_key_if_needed(&mut guard, SystemTime::now());
    guard.lock_timeout_secs = minutes as u64 * 60;
    // Measure the new timeout from now. Against the old activity stamp,
    // shortening or enabling it could lock the vault the moment it is set.
    if guard.key.is_some() {
        let now = SystemTime::now();
        guard.last_activity = Some(now);
        guard.expires_at = expiry_deadline(now, guard.lock_timeout_secs);
    } else {
        guard.expires_at = None;
    }
    drop(guard);
    Ok(security_status(&config))
}

/// Record user activity in the app so the auto-lock timeout measures idle time,
/// not time since the last vault read. Never unlocks: an expired or locked
/// key stays locked. Touches are rate-limited in the backend too, so a
/// compromised renderer cannot keep the vault alive by spamming the command.
#[tauri::command(async)]
pub(crate) fn touch_security_activity() {
    let now = SystemTime::now();
    let Ok(mut guard) = key_state().lock() else {
        return;
    };
    if guard.key.is_none() || expire_key_if_needed(&mut guard, now) {
        return;
    }
    if let Some(last) = guard.last_activity {
        if now
            .duration_since(last)
            .map(|elapsed| elapsed < MIN_ACTIVITY_TOUCH_INTERVAL)
            .unwrap_or(true)
        {
            return;
        }
    }
    guard.last_activity = Some(now);
    guard.expires_at = expiry_deadline(now, guard.lock_timeout_secs);
}

pub(crate) fn remove_file_if_present(path: &std::path::Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => fsync_parent(path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("Failed to remove '{}': {}", path.display(), err)),
    }
}

fn validate_factory_settings(settings_json: &str) -> Result<(), String> {
    // Destructive endpoint: fail closed on oversized or misshapen payloads
    // before the preflight reads. A reset restores UI preferences, never
    // security or setup state: `_setupComplete` and other underscored extras
    // are rejected so a forged journal cannot skip the setup wizard or weaken
    // later prompts.
    if settings_json.len() > 256 * 1024 {
        return Err("Factory settings payload is too large".to_string());
    }
    let settings_value: serde_json::Value = serde_json::from_str(settings_json)
        .map_err(|err| format!("Invalid factory settings JSON: {}", err))?;
    let settings = settings_value
        .as_object()
        .ok_or_else(|| "Factory settings payload must be a JSON object".to_string())?;
    for key in settings.keys() {
        if matches!(
            key.as_str(),
            "__proto__" | "constructor" | "prototype" | "_setupComplete"
        ) {
            return Err(format!(
                "Factory settings payload must not contain '{}'",
                key
            ));
        }
        if key.starts_with('_') && key != "_schemaVersion" {
            return Err(format!(
                "Factory settings payload must not contain setup extras ('{}')",
                key
            ));
        }
    }
    Ok(())
}

/// Complete a factory reset after its intent journal is durable.
///
/// Every step is idempotent and the journal is removed last, so a crash after
/// any individual write/delete resumes toward the same fully reset state.
///
/// `Automatic` replay (startup or unlock) requires a journal authenticated by
/// the current vault key. A locally written journal without that tag is left
/// untouched: it cannot silently delete a locked vault, bookmarks, or settings.
/// `CallerConfirmed` is used only after the reset command obtained a fresh
/// native confirmation and wrote the journal itself.
fn recover_interrupted_factory_reset_inner<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    replay: FactoryResetReplay,
) -> Result<(), String> {
    let journal_path = factory_reset_journal_path(app)?;
    if !journal_path.exists() {
        return Ok(());
    }

    let raw = std::fs::read_to_string(&journal_path).map_err(|err| {
        format!(
            "Factory-reset journal '{}' is unreadable and was retained: {}",
            journal_path.display(),
            err
        )
    })?;
    let mut journal: FactoryResetJournal = serde_json::from_str(&raw).map_err(|err| {
        format!(
            "Factory-reset journal '{}' is invalid and was retained: {}",
            journal_path.display(),
            err
        )
    })?;
    if journal.v != 1 && journal.v != FACTORY_RESET_JOURNAL_VERSION {
        return Err(format!(
            "Unsupported factory-reset journal version {}; journal retained",
            journal.v
        ));
    }
    validate_factory_settings(&journal.settings_json)?;

    // Verify the keyed tag before any destructive step. A journal written while
    // the vault was unlocked is bound to that vault; a tagged journal whose
    // previous fingerprint no longer matches is stale or forged. When the vault
    // is locked the tag cannot be checked, so automatic replay waits until the
    // key is available (unlock calls recovery again) and never guesses.
    let mut authenticated = false;
    if !journal.mac.is_empty() {
        match require_unlocked_key() {
            Ok(key) => {
                let current = load_security_config(app)?;
                let matches_previous = journal
                    .previous
                    .as_ref()
                    .is_some_and(|previous| fingerprint(&current) == *previous);
                if matches_previous {
                    if current.encryption_enabled {
                        validate_config_key(&current, &key)?;
                    }
                    verify_factory_reset_mac(&journal, &key)?;
                    authenticated = true;
                } else if replay == FactoryResetReplay::Automatic {
                    return Err(
                        "Factory-reset journal does not match the current vault configuration; \
                         journal retained and no data changed"
                            .to_string(),
                    );
                }
            }
            Err(_) => {
                if replay == FactoryResetReplay::Automatic {
                    // Do not consume an unverifiable journal. Unlock runs
                    // recovery again with the key resident.
                    return Err(
                        "Factory-reset journal cannot be authenticated while the vault is locked; \
                         journal retained and no data changed"
                            .to_string(),
                    );
                }
            }
        }
    }
    if !authenticated && replay == FactoryResetReplay::Automatic {
        return Err(
            "Factory-reset journal is not authenticated by the current vault key; journal \
             retained and no data changed. Run Factory Reset from Settings to continue."
                .to_string(),
        );
    }

    // Previous releases committed v1 journals without a recovery-session
    // target. Choose it once, then durably add it to the journal before any
    // replay action so every retry rotates to the same value. A v2 journal
    // always carries one; its absence is corruption, not an upgrade case.
    if journal.target_recovery_session.is_none() {
        if journal.v >= FACTORY_RESET_JOURNAL_VERSION {
            return Err(
                "Factory-reset journal has no recovery session; journal retained".to_string(),
            );
        }
        journal.target_recovery_session = Some(crate::mint_transfer_recovery_session());
        let upgraded = serde_json::to_string_pretty(&journal).map_err(|err| err.to_string())?;
        atomic_write(&journal_path, &upgraded)?;
    }
    let target_recovery_session = journal.target_recovery_session.as_deref().ok_or_else(|| {
        "Factory-reset journal has no recovery session; journal retained".to_string()
    })?;
    // Rotation is the first replay action. Old webviews blocked behind the
    // metadata mutex will fail their next manifest/checkpoint mutation instead
    // of recreating state after cleanup.
    crate::set_transfer_recovery_session_unchecked(app, target_recovery_session).map_err(
        |err| {
            format!(
                "Factory-reset recovery session is invalid; journal retained: {}",
                err
            )
        },
    )?;
    // This fence is deliberately outside managed data, so reset cleanup cannot
    // rearm a one-time browser manifest import. Close it immediately after
    // session rotation while replay is still protected by the storage lock.
    crate::close_transfer_legacy_import_unchecked(app).map_err(|err| {
        format!(
            "Factory-reset legacy transfer-import fence could not be closed; journal retained: {}",
            err
        )
    })?;

    // A factory reset is the escape hatch from a wedged migration or biometric
    // recovery. Its own intent journal is durable, so any earlier recovery
    // evidence can be discarded instead of blocking the destructive cleanup.
    clear_recovery_evidence_for_reset(app)?;

    // Security and settings are both replayed from the durable journal. If a
    // crash lands between them, protected I/O stays latched until this function
    // writes the missing half on the next startup.
    // A reset returns to explicit plaintext, not the encrypted fresh-install
    // default: there is no key yet, and the setup wizard records the next
    // choice.
    let default = uninitialized_plaintext_config();
    save_security_config(app, &default)?;
    atomic_write(&crate::settings_path(app)?, &journal.settings_json)?;

    for id in &journal.entries {
        let (path, _) = managed_data_file(app, *id)?;
        remove_file_if_present(&path)?;
    }
    purge_transfer_checkpoints(app, &journal.checkpoint_scratch_paths)?;

    // Always remove and verify the credential. A previous disable attempt writes
    // `biometric_enrolled = false` before deletion, so the config bit cannot
    // prove that no orphaned credential remains.
    crate::biometric::clear_stored_key_verified()?;
    set_unlocked_key(None, 0)?;

    std::fs::remove_file(&journal_path).map_err(|err| {
        format!(
            "Factory reset completed, but its recovery journal could not be removed: {}",
            err
        )
    })?;
    fsync_parent(&journal_path)?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn factory_reset(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    settings_json: String,
) -> Result<SecurityStatus, String> {
    // Ask natively before stopping transfers or writing the durable intent
    // journal. Declining must leave running transfers and every file untouched.
    let prompt_app = app.clone();
    let confirmed = run_blocking(move || {
        Ok::<bool, String>(confirm_security_state_change(
            &prompt_app,
            "Delete All App Data?",
            "This permanently deletes saved connections, encrypted storage, transfer checkpoints, and partial downloads. This cannot be undone.",
            "Delete Everything",
        ))
    })
    .await?;
    if !confirmed {
        return Err(SECURITY_CONFIRMATION_CANCELLED.to_string());
    }

    let mut reset_gate = match crate::s3::stop_all_transfers_for_reset().await {
        Ok(gate) => gate,
        Err(err) => return Err(err),
    };

    let reset_app = app.clone();
    let result = run_blocking(move || factory_reset_inner(&reset_app, &settings_json)).await;
    if result.is_err() {
        // Before the journal is durable, the reset has not begun and transfers
        // may safely resume. After that commit point, keep them disabled until
        // journal recovery finishes rather than writing into a partial reset.
        let reset_pending = factory_reset_journal_path(&app)
            .map(|path| path.exists())
            .unwrap_or(true);
        if reset_pending {
            reset_gate.keep_closed();
        } else {
            reset_gate.reopen();
        }
        return result;
    }

    // A native relaunch normally follows, but the frontend deliberately falls
    // back to reloading the webview if relaunch is unavailable. Restore backend
    // runtime invariants here so that fallback cannot inherit a live S3 session
    // or a permanently disabled transfer registry.
    let invalidation = crate::lock_s3_state(&state).map(|mut s3| {
        crate::s3::invalidate_connection_session(&mut s3);
    });
    reset_gate.reopen();
    invalidation?;
    result
}

fn factory_reset_inner<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    settings_json: &str,
) -> Result<SecurityStatus, String> {
    let _storage_guard = lock_storage_ops()?;
    // Deliberately no `ensure_migration_recovered`: factory reset is the
    // supported escape hatch from a wedged migration or credential cleanup.
    validate_factory_settings(settings_json)?;

    // The configuration only decides whether checkpoint scratch paths can be
    // named. A corrupt or missing security.json must not make deletion
    // impossible, so its failure is downgraded to "vault not readable".
    let config = load_security_config(app).ok();
    let managed = managed_data_files(app)?;
    // Complete every fallible read before recording reset intent, so a broken
    // filesystem is reported before anything is destroyed. A factory reset
    // deletes this data by definition, so being able to *decrypt* it is not a
    // precondition; only I/O readability is checked.
    for (_, path, _) in &managed {
        if !path.exists() {
            continue;
        }
        std::fs::read_to_string(path).map(|_| ()).map_err(|err| {
            format!(
                "Factory reset preflight failed for '{}': {}",
                path.display(),
                err
            )
        })?;
    }
    // Without a readable vault the checkpoints cannot name their partial
    // download files. Those files are then left on disk: the reset removes the
    // records that point at them, so nothing can reclaim them automatically
    // afterwards. Blocking the reset instead would trap a user who cannot
    // unlock, so the leak is the deliberate cost of keeping the escape hatch
    // open.
    let vault_open = config.as_ref().is_some_and(vault_is_readable);
    let checkpoint_scratch_paths = if vault_open && migration_recovery_is_healthy() {
        match config.as_ref() {
            Some(config) => {
                collect_transfer_checkpoint_scratch_paths(app, config).unwrap_or_default()
            }
            None => Vec::new(),
        }
    } else {
        Vec::new()
    };

    let previous = config.as_ref().map(fingerprint);
    let mut journal = FactoryResetJournal {
        v: FACTORY_RESET_JOURNAL_VERSION,
        settings_json: settings_json.to_string(),
        entries: managed.iter().map(|(id, _, _)| *id).collect(),
        checkpoint_scratch_paths,
        target_recovery_session: Some(crate::mint_transfer_recovery_session()),
        previous,
        mac: String::new(),
    };
    // When the vault is open, bind the journal to the vault key so startup
    // replay can prove the reset was authorised by this vault rather than by a
    // local file writer. A locked/plaintext reset has no key; it is still
    // replayed immediately under the caller's fresh native confirmation.
    if let Some(current) = config.as_ref() {
        if let Ok(key) = require_unlocked_key() {
            if validate_config_key(current, &key).is_ok() {
                sign_factory_reset_journal(&mut journal, &key)?;
            }
        }
    }
    let journal_json = serde_json::to_string_pretty(&journal).map_err(|err| err.to_string())?;
    let journal_path = factory_reset_journal_path(app)?;
    atomic_write(&journal_path, &journal_json)?;

    let result = recover_interrupted_factory_reset_inner(app, FactoryResetReplay::CallerConfirmed);
    match &result {
        Ok(()) => set_migration_recovery_failure(None),
        Err(error) => set_migration_recovery_failure(Some(error.clone())),
    }
    result?;

    // Match what recovery persisted: explicit plaintext, so the setup wizard
    // re-runs and records the next encryption choice.
    let default = uninitialized_plaintext_config();
    Ok(security_status(&default))
}

/// Discard the vault configuration.
///
/// `destroy_encrypted_data` decides what happens to data that is still
/// encrypted. Without it, resetting the configuration used to leave ciphertext
/// on disk with no key: the next read handed that ciphertext to the frontend as
/// though it were plaintext, and the next save overwrote it with defaults. The
/// reset now either refuses, or removes the unreadable files deliberately.
// Not exposed over IPC: it can wipe encrypted data without a password and the
// UI never used it. Factory reset is the supported path; the tests keep
// exercising this core.
#[cfg(test)]
fn reset_security_inner<R: tauri::Runtime, M: tauri::Manager<R>>(
    app: &M,
    destroy_encrypted_data: bool,
) -> Result<SecurityStatus, String> {
    let _storage_guard = lock_storage_ops()?;
    // Destructive reset is also an escape hatch from failed recovery.
    let config = load_security_config(app)?;
    if destroy_encrypted_data {
        quarantine_unreadable_leases(app, true)?;
    }
    // Scratch paths can only be read while the vault is open. When the caller has
    // already accepted the loss of encrypted data, a locked vault must not block
    // the reset: the checkpoints are removed either way, and the only cost is
    // that their partial download files cannot be identified for cleanup.
    let checkpoint_scratch_paths = match collect_transfer_checkpoint_scratch_paths(app, &config) {
        Ok(paths) => paths,
        Err(err) if destroy_encrypted_data => {
            let _ = err;
            Vec::new()
        }
        Err(err) => return Err(err),
    };

    // Find files that would become unreadable once the key material is gone.
    // Every read is a preflight check: any I/O failure aborts before key,
    // biometric, file, or configuration state is changed.
    let mut stranded: Vec<std::path::PathBuf> = Vec::new();
    for (_, path, _) in managed_data_files(app)? {
        if !path.exists() {
            continue;
        }
        let raw = std::fs::read_to_string(&path).map_err(|err| {
            format!(
                "Failed to inspect protected file '{}': {}",
                path.display(),
                err
            )
        })?;
        if looks_encrypted(&raw) {
            stranded.push(path);
        }
    }

    if !stranded.is_empty() && !destroy_encrypted_data {
        let names = stranded
            .iter()
            .map(|p| {
                p.file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| p.display().to_string())
            })
            .collect::<Vec<_>>()
            .join(", ");
        return Err(format!(
            "Resetting security would leave {} permanently unreadable because the \
             encryption key is being discarded. Unlock and disable encryption to keep \
             this data, or confirm the reset to delete it. ({})",
            if stranded.len() == 1 {
                "1 file"
            } else {
                "these files"
            },
            names
        ));
    }

    // Record credential-removal intent before the commit point. Because the
    // configuration is committed before anything is destroyed, an interruption
    // before that commit means the reset never happened, and a surviving
    // `biometric_enrolled = true` still describes the credential that is still
    // wanted. After the commit the flag is false and recovery removes the key.
    crate::biometric::journal_cleanup_unless_enrolled(app)?;

    // Commit the configuration before destroying anything. The reset has one
    // commit point, and the deletions after it are idempotent, so an interruption
    // can only leave unreadable files behind while the configuration already says
    // encryption is off. `read_protected_file` refuses ciphertext without a key,
    // so those files fail closed and a repeated reset finishes removing them.
    // Deleting first would instead leave the data gone while the configuration
    // still claimed an enabled vault. The reset target is explicit plaintext,
    // never the encrypted fresh-install default.
    let default = uninitialized_plaintext_config();
    save_security_config(app, &default)?;
    let _ = set_unlocked_key(None, 0);

    // Retire the credential immediately after the commit, before any fallible
    // deletion. Doing it last meant a failed file removal returned early and left
    // the old vault key in the OS credential store until the next startup.
    crate::biometric::recover_pending_biometric_cleanup(app).map_err(|err| {
        format!(
            "Security was reset, but the stored biometric key could not be removed: {}",
            err
        )
    })?;

    // Failures after the commit point are reported but deliberately do not latch
    // protected I/O. The configuration is already consistent, and any file left
    // behind is ciphertext that `read_protected_file` refuses on its own, so
    // latching would block unrelated plaintext storage for the rest of the
    // session with no way to clear it short of a restart. Re-running the reset
    // retries these deletions.
    for path in &stranded {
        std::fs::remove_file(path).map_err(|e| {
            format!(
                "Security was reset, but the unreadable file '{}' could not be removed: {}. \
                 Reset again to retry.",
                path.display(),
                e
            )
        })?;
    }
    if let Err(cleanup_error) = purge_transfer_checkpoints(app, &checkpoint_scratch_paths) {
        return Err(format!(
            "Security was reset, but checkpoint cleanup failed: {}. Reset again to retry.",
            cleanup_error
        ));
    }
    Ok(security_status(&default))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::sync::{Mutex, MutexGuard, OnceLock};

    fn unique_test_suffix(label: &str) -> String {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        format!("{label}-{}-{nanos}", std::process::id())
    }

    fn test_env_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    /// Take the environment lock without propagating poisoning.
    ///
    /// These tests share process-wide environment variables, so one failing
    /// assertion used to poison the mutex and turn a single real failure into a
    /// cascade of unrelated panics that hid it.
    fn lock_test_env() -> MutexGuard<'static, ()> {
        test_env_lock()
            .lock()
            .unwrap_or_else(|err| err.into_inner())
    }

    fn restore_env_var(key: &str, value: &Option<OsString>) {
        if let Some(value) = value {
            std::env::set_var(key, value);
        } else {
            std::env::remove_var(key);
        }
    }

    struct TestEnvGuard {
        _lock: MutexGuard<'static, ()>,
        root: std::path::PathBuf,
        home: Option<OsString>,
        appdata: Option<OsString>,
        localappdata: Option<OsString>,
        xdg_data_home: Option<OsString>,
        test_app_data: Option<OsString>,
    }

    impl TestEnvGuard {
        fn new(label: &str) -> Self {
            let lock = lock_test_env();
            let root = std::env::temp_dir().join(format!(
                "s3-sidekick-security-test-{}",
                unique_test_suffix(label)
            ));
            let home = root.join("home");
            let appdata = root.join("appdata");
            let localappdata = root.join("localappdata");
            let xdg_data_home = root.join("xdg-data-home");
            // Dedicated override: Windows Known Folders ignore APPDATA, and
            // tauri::test::mock_app can resolve app_data_dir to the roaming root.
            let test_app_data = root.join("app-data");

            std::fs::create_dir_all(&home).unwrap();
            std::fs::create_dir_all(&appdata).unwrap();
            std::fs::create_dir_all(&localappdata).unwrap();
            std::fs::create_dir_all(&xdg_data_home).unwrap();
            std::fs::create_dir_all(&test_app_data).unwrap();

            let prior_home = std::env::var_os("HOME");
            let prior_appdata = std::env::var_os("APPDATA");
            let prior_localappdata = std::env::var_os("LOCALAPPDATA");
            let prior_xdg_data_home = std::env::var_os("XDG_DATA_HOME");
            let prior_test_app_data = std::env::var_os("S3_SIDEKICK_TEST_APP_DATA");

            std::env::set_var("HOME", &home);
            std::env::set_var("APPDATA", &appdata);
            std::env::set_var("LOCALAPPDATA", &localappdata);
            std::env::set_var("XDG_DATA_HOME", &xdg_data_home);
            std::env::set_var("S3_SIDEKICK_TEST_APP_DATA", &test_app_data);
            // Process-global latch: one failed biometric/migration cleanup must
            // not poison every later test in the same cargo-test process.
            set_migration_recovery_failure(None);
            LEGACY_LOCK_TIMEOUT_DEFAULTED.store(false, Ordering::Release);
            let _ = set_unlocked_key(None, 0);

            Self {
                _lock: lock,
                root,
                home: prior_home,
                appdata: prior_appdata,
                localappdata: prior_localappdata,
                xdg_data_home: prior_xdg_data_home,
                test_app_data: prior_test_app_data,
            }
        }
    }

    impl Drop for TestEnvGuard {
        fn drop(&mut self) {
            set_migration_recovery_failure(None);
            LEGACY_LOCK_TIMEOUT_DEFAULTED.store(false, Ordering::Release);
            let _ = set_unlocked_key(None, 0);
            restore_env_var("HOME", &self.home);
            restore_env_var("APPDATA", &self.appdata);
            restore_env_var("LOCALAPPDATA", &self.localappdata);
            restore_env_var("XDG_DATA_HOME", &self.xdg_data_home);
            restore_env_var("S3_SIDEKICK_TEST_APP_DATA", &self.test_app_data);
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn make_test_app() -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_app()
    }

    struct TestAppDataGuard {
        path: std::path::PathBuf,
    }

    impl TestAppDataGuard {
        fn new<R: tauri::Runtime, M: tauri::Manager<R>>(app: &M) -> Self {
            let path = crate::resolved_app_data_dir(app).unwrap();
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TestAppDataGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn constant_time_eq_equal_slices() {
        assert!(constant_time_eq(b"hello", b"hello"));
    }

    #[test]
    fn constant_time_eq_different_slices() {
        assert!(!constant_time_eq(b"hello", b"world"));
    }

    #[test]
    fn constant_time_eq_different_lengths() {
        assert!(!constant_time_eq(b"hi", b"hello"));
    }

    #[test]
    fn constant_time_eq_empty_slices() {
        assert!(constant_time_eq(b"", b""));
    }

    /// The throttle must stay a bounded window: repeated failures may delay a
    /// retry, but never require an app restart.
    #[test]
    fn unlock_throttle_is_bounded_and_expires() {
        let _env = TestEnvGuard::new("unlock-throttle");
        let config = default_security_config();
        clear_unlock_failures();
        let mut delay = Duration::ZERO;
        for _ in 0..(MAX_UNLOCK_FAILURES + 5) {
            delay = record_unlock_failure(&config);
        }
        assert!(delay <= MAX_UNLOCK_BACKOFF);
        assert!(
            check_unlock_throttle(&config).is_err(),
            "window must be active"
        );

        // Simulate the bounded window elapsing. The same password path is
        // accepted again without clearing process state or restarting.
        {
            let mut throttle = unlock_throttle().lock().unwrap();
            throttle.blocked_until = Some(SystemTime::now() - Duration::from_secs(1));
        }
        assert!(check_unlock_throttle(&config).is_ok());
        clear_unlock_failures();
    }

    #[test]
    fn lock_timeout_increases_and_values_above_default_require_confirmation() {
        assert!(!lock_timeout_change_weakens(15, 15));
        assert!(!lock_timeout_change_weakens(15, 5));
        // "Never" (0) is the weakest setting, so turning auto-lock on from it
        // strengthens the policy and needs no weakening confirmation.
        assert!(!lock_timeout_change_weakens(0, 0));
        assert!(!lock_timeout_change_weakens(0, 15));
        assert!(!lock_timeout_change_weakens(0, 30));
        assert!(lock_timeout_change_weakens(15, 0));
        assert!(lock_timeout_change_weakens(5, 15));
        assert!(lock_timeout_change_weakens(5, 30));
        assert!(lock_timeout_change_weakens(60, 30));
        assert!(!lock_timeout_change_weakens(60, 60));
    }

    fn hex_bytes(hex: &str) -> Vec<u8> {
        assert_eq!(hex.len() % 2, 0);
        (0..hex.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&hex[index..index + 2], 16).unwrap())
            .collect()
    }

    /// RFC 4231 test vectors 2, 6, and 7 against the `hmac` + `sha2`
    /// configuration `hmac_sha256` uses. The long-key cases catch a build that
    /// folds key bytes instead of hashing keys longer than one block.
    #[test]
    fn hmac_sha256_matches_rfc_4231_vectors() {
        use hmac::Mac;
        let rfc = |key: &[u8], data: &[u8]| -> Vec<u8> {
            let mut mac = <hmac::Hmac<Sha256> as Mac>::new_from_slice(key).unwrap();
            mac.update(data);
            mac.finalize().into_bytes().to_vec()
        };
        assert_eq!(
            rfc(b"Jefe", b"what do ya want for nothing?"),
            hex_bytes("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843")
        );
        let long_key = [0xaau8; 131];
        assert_eq!(
            rfc(
                &long_key,
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            ),
            hex_bytes("60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54")
        );
        assert_eq!(
            rfc(
                &long_key,
                b"This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm."
            ),
            hex_bytes("9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2")
        );
    }

    /// Existing vaults carry tags made by the hand-written HMAC this crate
    /// used before 0.13.0. These outputs (cross-checked with Python's `hmac`)
    /// must not change, or stored policy, payload and journal tags stop
    /// verifying.
    #[test]
    fn hmac_sha256_keeps_the_tags_existing_vaults_were_written_with() {
        let tag = hmac_sha256(&[7u8; KEY_LEN], &[b"a", b"bc"]);
        assert_eq!(
            tag.as_slice(),
            hex_bytes("127da4ced6a839b8f6118bc244684d2663e70cb5ff0adeefca89d7e74d5a0525")
        );
        let mut key = [0u8; KEY_LEN];
        for (index, byte) in key.iter_mut().enumerate() {
            *byte = index as u8;
        }
        let tag = hmac_sha256(&key, &[b"s3-sidekick-factory-reset-journal", b"{\"x\":1}"]);
        assert_eq!(
            tag.as_slice(),
            hex_bytes("3619d8288662cac520fa64c529b2de3463f5eece230e2cd64a56c35b854691b8")
        );
        // Splitting the message across parts never changes the tag.
        assert_eq!(
            hmac_sha256(&key, &[b"ab", b"", b"c"]),
            hmac_sha256(&key, &[b"abc"])
        );
    }

    #[test]
    fn derive_key_produces_correct_length() {
        let key = derive_key("testpassword", b"testsalt12345678", 1000);
        assert_eq!(key.len(), KEY_LEN);
    }

    #[test]
    fn derive_key_deterministic() {
        let k1 = derive_key("password", b"salt1234salt1234", 1000);
        let k2 = derive_key("password", b"salt1234salt1234", 1000);
        assert_eq!(k1, k2);
    }

    #[test]
    fn derive_key_different_passwords_differ() {
        let k1 = derive_key("password1", b"salt1234salt1234", 1000);
        let k2 = derive_key("password2", b"salt1234salt1234", 1000);
        assert_ne!(k1, k2);
    }

    #[test]
    fn key_verifier_deterministic() {
        let key = derive_key("password", b"salt1234salt1234", 1000);
        let v1 = key_verifier(&key);
        let v2 = key_verifier(&key);
        assert_eq!(v1, v2);
    }

    #[test]
    fn encrypt_decrypt_roundtrip() {
        let key = derive_key("my-password", b"test-salt-16byte", 1000);
        let original = "{\"endpoint\":\"https://example.com\"}";
        let encrypted = encrypt_text(original, &key).unwrap();
        assert_ne!(encrypted, original);
        let decrypted = decrypt_text(&encrypted, &key).unwrap();
        assert_eq!(decrypted, original);
    }

    #[test]
    fn encrypted_payload_is_tagged_with_its_key() {
        let key1 = derive_key("password-one", b"salt1234salt1234", 1000);
        let key2 = derive_key("password-two", b"salt5678salt5678", 1000);
        let payload = encrypt_text("secret", &key1).unwrap();

        // The key-check value identifies which key produced a payload without
        // needing to decrypt it, which is what makes migration state auditable.
        assert_eq!(payload_key_check(&payload), Some(key_check_value(&key1)));
        assert_ne!(payload_key_check(&payload), Some(key_check_value(&key2)));
    }

    #[test]
    fn payload_key_check_ignores_untagged_payloads() {
        // Payloads written before the field existed have no key-check value and
        // must still be readable.
        let legacy = "{\"v\":1,\"nonce\":\"abc\",\"ciphertext\":\"def\"}";
        assert_eq!(payload_key_check(legacy), None);
        assert!(looks_encrypted(legacy));
    }

    #[test]
    fn decrypt_with_wrong_key_fails() {
        let key1 = derive_key("password-one", b"salt1234salt1234", 1000);
        let key2 = derive_key("password-two", b"salt5678salt5678", 1000);
        let encrypted = encrypt_text("secret", &key1).unwrap();
        assert!(decrypt_text(&encrypted, &key2).is_err());
    }

    #[test]
    fn default_security_config_is_uninitialized() {
        let config = default_security_config();
        assert!(!config.initialized);
        assert!(config.encryption_enabled);
        assert_eq!(config.pbkdf2_iterations, PBKDF2_ITERATIONS);
        assert_eq!(config.kdf, KdfAlgorithm::Argon2id);
        assert_eq!(config.policy_schema, POLICY_SCHEMA_CURRENT);
    }

    #[tokio::test]
    async fn unlock_security_migrates_legacy_pbkdf2_vault() {
        let _env = TestEnvGuard::new("pbkdf2-migration");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let app_handle = app.handle().clone();

        set_unlocked_key(None, 0).unwrap();

        let legacy_password = "correct horse battery staple";
        // Must sit between the floor and the current count so the rekey path fires.
        let legacy_iterations = MIN_PBKDF2_ITERATIONS + 5_000;
        let legacy_salt = *b"legacy-salt-1234";
        let legacy_key = derive_key(legacy_password, &legacy_salt, legacy_iterations);
        let legacy_verifier = key_verifier(&legacy_key);

        let connection_plain =
            "{\"endpoint\":\"https://example.com\",\"region\":\"us-east-1\",\"access_key\":\"abc\",\"secret_key\":\"def\"}";
        let bookmarks_plain =
            "[{\"name\":\"prod\",\"endpoint\":\"https://example.com\",\"region\":\"us-east-1\",\"access_key\":\"abc\",\"secret_key\":\"def\"}]";
        let bookmarks_backup_plain = bookmarks_plain;

        let connection_path = crate::connection_path(&app_handle).unwrap();
        let bookmarks_path = crate::bookmarks_path(&app_handle).unwrap();
        let bookmarks_backup_path = crate::bookmarks_backup_path(&app_handle).unwrap();
        let security_path = crate::security_path(&app_handle).unwrap();

        let legacy_connection_cipher = encrypt_text(connection_plain, &legacy_key).unwrap();
        let legacy_bookmarks_cipher = encrypt_text(bookmarks_plain, &legacy_key).unwrap();
        let legacy_bookmarks_backup_cipher =
            encrypt_text(bookmarks_backup_plain, &legacy_key).unwrap();

        std::fs::write(&connection_path, &legacy_connection_cipher).unwrap();
        std::fs::write(&bookmarks_path, &legacy_bookmarks_cipher).unwrap();
        std::fs::write(&bookmarks_backup_path, &legacy_bookmarks_backup_cipher).unwrap();

        let legacy_config = SecurityConfig {
            initialized: true,
            encryption_enabled: true,
            salt: B64.encode(legacy_salt),
            verifier: B64.encode(legacy_verifier),
            lock_timeout_minutes: 15,
            pbkdf2_iterations: legacy_iterations,
            kdf: KdfAlgorithm::Pbkdf2,
            argon2_memory_kib: ARGON2_MEMORY_KIB,
            argon2_iterations: ARGON2_ITERATIONS,
            argon2_parallelism: ARGON2_PARALLELISM,
            policy_schema: POLICY_SCHEMA_LEGACY,
            biometric_enrolled: false,
            legacy_plaintext_adopted: false,
            legacy_plaintext_adoption_proof: String::new(),
            policy_mac: String::new(),
        };
        save_security_config(&app_handle, &legacy_config).unwrap();

        let status = unlock_security_inner(&app_handle, legacy_password.to_string()).unwrap();
        assert!(status.unlocked);
        assert_eq!(status.lock_timeout_minutes, 15);

        let migrated_config = load_security_config(&app_handle).unwrap();
        assert_eq!(migrated_config.pbkdf2_iterations, PBKDF2_ITERATIONS);
        assert_eq!(migrated_config.kdf, KdfAlgorithm::Argon2id);
        assert_eq!(migrated_config.argon2_memory_kib, ARGON2_MEMORY_KIB);
        assert_eq!(migrated_config.argon2_iterations, ARGON2_ITERATIONS);
        assert_eq!(migrated_config.argon2_parallelism, ARGON2_PARALLELISM);
        assert_eq!(migrated_config.policy_schema, POLICY_SCHEMA_CURRENT);
        assert!(!migrated_config.policy_mac.is_empty());
        assert_ne!(migrated_config.salt, legacy_config.salt);
        assert_ne!(migrated_config.verifier, legacy_config.verifier);

        let migrated_connection_cipher = std::fs::read_to_string(&connection_path).unwrap();
        let migrated_bookmarks_cipher = std::fs::read_to_string(&bookmarks_path).unwrap();
        let migrated_bookmarks_backup_cipher =
            std::fs::read_to_string(&bookmarks_backup_path).unwrap();
        assert_ne!(migrated_connection_cipher, legacy_connection_cipher);
        assert_ne!(migrated_bookmarks_cipher, legacy_bookmarks_cipher);
        assert_ne!(
            migrated_bookmarks_backup_cipher,
            legacy_bookmarks_backup_cipher
        );

        let connection_roundtrip =
            read_protected_file(&connection_path, "", &migrated_config).unwrap();
        let bookmarks_roundtrip =
            read_protected_file(&bookmarks_path, "[]", &migrated_config).unwrap();
        let bookmarks_backup_roundtrip =
            read_protected_file(&bookmarks_backup_path, "[]", &migrated_config).unwrap();
        assert_eq!(connection_roundtrip, connection_plain);
        assert_eq!(bookmarks_roundtrip, bookmarks_plain);
        assert_eq!(bookmarks_backup_roundtrip, bookmarks_backup_plain);

        let security_json = std::fs::read_to_string(security_path).unwrap();
        assert!(security_json.contains(&format!("\"pbkdf2_iterations\": {}", PBKDF2_ITERATIONS)));

        set_unlocked_key(None, 0).unwrap();
    }

    // -----------------------------------------------------------------------
    // Migration invariants and crash-window recovery
    // -----------------------------------------------------------------------

    /// Write every managed data file with recognisable plaintext.
    fn seed_managed_files<R: tauri::Runtime, M: tauri::Manager<R>>(
        app: &M,
    ) -> Vec<(std::path::PathBuf, String)> {
        let mut seeded = Vec::new();
        for (index, (_, path, _)) in managed_data_files(app).unwrap().into_iter().enumerate() {
            let contents = format!("{{\"managed_file\":{}}}", index);
            std::fs::write(&path, &contents).unwrap();
            seeded.push((path, contents));
        }
        seeded
    }

    /// T1: every file reached through `read_protected_file` /
    /// `write_protected_file` must be covered by the migration set.
    ///
    /// This is the regression guard for the transfer manifest having been left
    /// out: enabling encryption used to encrypt it (because the command routed
    /// through `write_protected_file`) while the migration set did not know about
    /// it, so disabling encryption again left it undecryptable forever.
    #[test]
    fn migration_covers_every_protected_file() {
        let _env = TestEnvGuard::new("migration-coverage");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let seeded = seed_managed_files(&handle);
        assert_eq!(
            seeded.len(),
            4,
            "expected bookmarks, bookmarks backup, connection and transfer manifest"
        );

        // Turn encryption on.
        initialize_security_inner(&handle, false, None).unwrap();
        set_security_encryption_inner(&handle, true, None, Some("correct horse".to_string()))
            .unwrap();

        let encrypted_config = load_security_config(&handle).unwrap();
        assert!(encrypted_config.encryption_enabled);
        for (path, _) in &seeded {
            let raw = std::fs::read_to_string(path).unwrap();
            assert!(
                looks_encrypted(&raw),
                "{} was not encrypted by the migration",
                path.display()
            );
        }

        // Turn it back off; everything must come back byte for byte.
        set_security_encryption_inner(&handle, false, Some("correct horse".to_string()), None)
            .unwrap();
        let plain_config = load_security_config(&handle).unwrap();
        assert!(!plain_config.encryption_enabled);
        for (path, original) in &seeded {
            let raw = std::fs::read_to_string(path).unwrap();
            assert_eq!(&raw, original, "{} did not round-trip", path.display());
        }

        set_unlocked_key(None, 0).unwrap();
    }

    /// A full password change must leave every managed file readable with the
    /// new password.
    #[test]
    fn change_password_rekeys_every_managed_file() {
        let _env = TestEnvGuard::new("rekey-roundtrip");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let seeded = seed_managed_files(&handle);
        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        change_security_password_inner(
            &handle,
            "first password".to_string(),
            "second password".to_string(),
        )
        .unwrap();

        // The old password must no longer unlock, the new one must.
        set_unlocked_key(None, 0).unwrap();
        assert!(unlock_security_inner(&handle, "first password".to_string()).is_err());
        unlock_security_inner(&handle, "second password".to_string()).unwrap();

        let config = load_security_config(&handle).unwrap();
        assert_eq!(config.kdf, KdfAlgorithm::Argon2id);
        for (path, original) in &seeded {
            let value = read_protected_file(path, "", &config).unwrap();
            assert_eq!(&value, original, "{} lost its contents", path.display());
        }

        set_unlocked_key(None, 0).unwrap();
    }

    /// The full v0.11.0-beta.2 upgrade shape: an encrypted vault whose transfer
    /// manifest and download checkpoints were written in the clear by the older
    /// build. Unlocking must adopt them, after which every vault operation that
    /// reads them works.
    #[test]
    fn unlocking_adopts_plaintext_files_left_by_an_earlier_version() {
        let _env = TestEnvGuard::new("adopt-legacy-plaintext");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        set_unlocked_key(None, 0).unwrap();

        // A configuration written by the older release has no adoption marker,
        // which is what makes its plaintext files explainable.
        let mut upgraded = load_security_config(&handle).unwrap();
        upgraded.legacy_plaintext_adopted = false;
        upgraded.legacy_plaintext_adoption_proof.clear();
        upgraded.policy_mac.clear();
        upgraded.policy_schema = POLICY_SCHEMA_LEGACY;
        save_security_config(&handle, &upgraded).unwrap();

        let manifest = crate::transfer_manifest_path(&handle).unwrap();
        let manifest_json = "{\"v\":3,\"items\":[]}";
        std::fs::write(&manifest, manifest_json).unwrap();

        let checkpoint = crate::transfer_checkpoint_dir(&handle)
            .unwrap()
            .join(format!("{}.json", crate::checkpoint_file_name("legacy")));
        let checkpoint_json = "{\"completedParts\":[1]}";
        std::fs::write(&checkpoint, checkpoint_json).unwrap();

        unlock_security_inner(&handle, "first password".to_string())
            .expect("unlock must tolerate legacy plaintext files");

        for (path, original) in [(&manifest, manifest_json), (&checkpoint, checkpoint_json)] {
            let raw = std::fs::read_to_string(path).unwrap();
            assert!(
                looks_encrypted(&raw),
                "{} was not adopted into the vault",
                path.display()
            );
            let config = load_security_config(&handle).unwrap();
            assert_eq!(read_protected_file(path, "", &config).unwrap(), original);
        }

        // The tolerance is one-shot: once the sweep completes, plaintext in a
        // protected file is treated as tampering again.
        let adopted = load_security_config(&handle).unwrap();
        assert!(adopted.legacy_plaintext_adopted);
        std::fs::write(&manifest, manifest_json).unwrap();
        assert!(
            read_protected_file_with_legacy(&manifest, "", &adopted, LegacyPlaintext::Adopt)
                .is_err(),
            "plaintext must be refused once the upgrade sweep has completed"
        );
        write_protected_file(&manifest, manifest_json, &adopted).unwrap();

        // The operation that used to wedge on a plaintext checkpoint.
        change_security_password_inner(
            &handle,
            "first password".to_string(),
            "second password".to_string(),
        )
        .expect("password change must work after an upgrade");

        set_unlocked_key(None, 0).unwrap();
    }

    /// Once a keyed completion proof exists, editing or removing the legacy
    /// boolean cannot re-arm plaintext adoption and launder replacement data.
    #[test]
    fn authenticated_adoption_proof_prevents_rearming_the_sweep() {
        let _env = TestEnvGuard::new("adoption-proof-rearm");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();

        // Simulate an older encrypted config and complete its one-time sweep.
        let mut old = load_security_config(&handle).unwrap();
        old.legacy_plaintext_adopted = false;
        old.legacy_plaintext_adoption_proof.clear();
        old.policy_mac.clear();
        old.policy_schema = POLICY_SCHEMA_LEGACY;
        save_security_config(&handle, &old).unwrap();
        set_unlocked_key(None, 0).unwrap();
        unlock_security_inner(&handle, "first password".to_string()).unwrap();
        let adopted = load_security_config(&handle).unwrap();
        assert!(!adopted.legacy_plaintext_adoption_proof.is_empty());

        // Remove the unauthenticated compatibility marker and the policy tag,
        // as a configuration written before the tag existed would look, while
        // retaining the keyed proof. The proof must still prevent re-arming.
        let security_file = security_path(&handle).unwrap();
        let mut raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&security_file).unwrap()).unwrap();
        raw.as_object_mut()
            .unwrap()
            .remove("legacy_plaintext_adopted");
        raw.as_object_mut().unwrap().remove("policy_mac");
        raw.as_object_mut().unwrap().remove("policy_schema");
        atomic_write(&security_file, &serde_json::to_string_pretty(&raw).unwrap()).unwrap();

        let manifest = crate::transfer_manifest_path(&handle).unwrap();
        let replacement = "{\"items\":[{\"untrusted\":true}]}";
        std::fs::write(&manifest, replacement).unwrap();
        set_unlocked_key(None, 0).unwrap();
        unlock_security_inner(&handle, "first password".to_string())
            .expect("the valid proof should allow unlocking without re-running adoption");

        assert_eq!(std::fs::read_to_string(&manifest).unwrap(), replacement);
        let tampered = load_security_config(&handle).unwrap();
        assert!(
            read_protected_file_with_legacy(&manifest, "", &tampered, LegacyPlaintext::Adopt,)
                .is_err(),
            "a valid completion proof must keep replacement plaintext untrusted"
        );

        set_unlocked_key(None, 0).unwrap();
    }

    /// The tolerance must not become a way to read protected data while locked,
    /// and it must not extend to files that were always encrypted.
    #[test]
    fn legacy_tolerance_is_scoped_to_unlocked_vaults_and_legacy_files() {
        let _env = TestEnvGuard::new("legacy-tolerance-scope");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let mut config = load_security_config(&handle).unwrap();
        config.legacy_plaintext_adopted = false;
        config.legacy_plaintext_adoption_proof.clear();
        config.policy_mac.clear();
        config.policy_schema = POLICY_SCHEMA_LEGACY;
        save_security_config(&handle, &config).unwrap();

        let manifest = crate::transfer_manifest_path(&handle).unwrap();
        std::fs::write(&manifest, "{\"items\":[]}").unwrap();
        let bookmarks = crate::bookmarks_path(&handle).unwrap();
        std::fs::write(&bookmarks, "[]").unwrap();

        // Locked: even a legacy-capable file must not be served.
        set_unlocked_key(None, 0).unwrap();
        assert!(
            read_protected_file_with_legacy(&manifest, "", &config, LegacyPlaintext::Adopt)
                .is_err(),
            "a locked vault must not serve protected content"
        );

        unlock_security_inner(&handle, "first password".to_string()).unwrap();

        // Bookmarks were always encrypted, so plaintext there is not legacy.
        std::fs::write(&bookmarks, "[]").unwrap();
        assert!(
            read_protected_file(&bookmarks, "[]", &config).is_err(),
            "plaintext must stay untrusted for files that were never legacy"
        );

        set_unlocked_key(None, 0).unwrap();
    }

    /// The destructive escape hatches must stay reachable while locked, which is
    /// the state a user who has lost their password is in.
    #[test]
    fn destructive_resets_work_on_a_locked_vault() {
        let _env = TestEnvGuard::new("locked-destructive-reset");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let config = load_security_config(&handle).unwrap();
        let bookmarks = crate::bookmarks_path(&handle).unwrap();
        write_protected_file(&bookmarks, "[{\"name\":\"prod\"}]", &config).unwrap();
        // An encrypted checkpoint makes scratch-path collection need the key too.
        let checkpoint = crate::transfer_checkpoint_dir(&handle)
            .unwrap()
            .join(format!("{}.json", crate::checkpoint_file_name("live")));
        write_protected_file(&checkpoint, "{\"completedParts\":[1]}", &config).unwrap();
        set_unlocked_key(None, 0).unwrap();

        // Confirmed destruction must not require the key.
        reset_security_inner(&handle, true)
            .expect("a confirmed reset must not require unlocking first");
        assert!(!bookmarks.exists());
        assert!(!checkpoint.exists(), "the reset must clear checkpoints");
        assert!(!load_security_config(&handle).unwrap().encryption_enabled);

        // And the same for a full factory reset, again with protected state that
        // cannot be decrypted while locked.
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, true, Some("second password".to_string())).unwrap();
        let config = load_security_config(&handle).unwrap();
        write_protected_file(&bookmarks, "[{\"name\":\"prod\"}]", &config).unwrap();
        write_protected_file(&checkpoint, "{\"completedParts\":[1]}", &config).unwrap();
        set_unlocked_key(None, 0).unwrap();

        factory_reset_inner(&handle, "{}").expect("factory reset must work while locked");
        assert!(!bookmarks.exists());
        assert!(
            !checkpoint.exists(),
            "the factory reset must clear checkpoints it could not read"
        );

        set_unlocked_key(None, 0).unwrap();
    }

    /// A locked vault fails every protected read, which must never be mistaken
    /// for "this data is unusable". A refused reset has to leave live resumable
    /// state exactly where it was.
    #[test]
    fn a_locked_vault_does_not_lose_live_checkpoints() {
        let _env = TestEnvGuard::new("locked-keeps-checkpoints");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let config = load_security_config(&handle).unwrap();

        let checkpoint = crate::transfer_checkpoint_dir(&handle)
            .unwrap()
            .join(format!("{}.json", crate::checkpoint_file_name("live")));
        write_protected_file(&checkpoint, "{\"completedParts\":[1]}", &config).unwrap();

        // Lock the vault, then ask for something that inspects checkpoints.
        set_unlocked_key(None, 0).unwrap();
        assert!(
            reset_security_inner(&handle, false).is_err(),
            "a locked vault cannot classify protected data"
        );
        assert!(
            checkpoint.exists(),
            "a locked vault must not discard resumable state"
        );
    }

    /// A checkpoint that cannot be adopted must not block unlock, and must leave
    /// the sweep incomplete so a later unlock retries it.
    #[cfg(unix)]
    #[test]
    fn an_unwritable_checkpoint_leaves_the_sweep_pending_without_blocking_unlock() {
        use std::os::unix::fs::PermissionsExt;

        let _env = TestEnvGuard::new("legacy-unwritable-checkpoint");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let mut upgraded = load_security_config(&handle).unwrap();
        upgraded.legacy_plaintext_adopted = false;
        upgraded.legacy_plaintext_adoption_proof.clear();
        upgraded.policy_mac.clear();
        upgraded.policy_schema = POLICY_SCHEMA_LEGACY;
        save_security_config(&handle, &upgraded).unwrap();
        set_unlocked_key(None, 0).unwrap();

        let dir = crate::transfer_checkpoint_dir(&handle).unwrap();
        let checkpoint = dir.join(format!("{}.json", crate::checkpoint_file_name("legacy")));
        std::fs::write(&checkpoint, "{\"completedParts\":[1]}").unwrap();
        // Adoption writes atomically, so a read-only directory is what makes the
        // rewrite fail while the file itself stays readable.
        let original = std::fs::metadata(&dir).unwrap().permissions();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();

        let unlocked = unlock_security_inner(&handle, "first password".to_string());
        std::fs::set_permissions(&dir, original).unwrap();
        unlocked.expect("an unwritable checkpoint must not block unlock");

        assert!(
            !load_security_config(&handle)
                .unwrap()
                .legacy_plaintext_adopted,
            "an incomplete sweep must stay pending so a later unlock retries it"
        );
        assert_eq!(
            std::fs::read_to_string(&checkpoint).unwrap(),
            "{\"completedParts\":[1]}",
            "the checkpoint must be left intact for the retry"
        );

        set_unlocked_key(None, 0).unwrap();
    }

    /// Ciphertext from a vault whose key is gone is neither adoptable nor
    /// resumable. It must not block unlock, and the migration path discards it as
    /// unusable recovery state rather than wedging later vault operations.
    #[test]
    fn a_stale_checkpoint_does_not_block_unlock() {
        let _env = TestEnvGuard::new("legacy-stale-checkpoint");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let mut upgraded = load_security_config(&handle).unwrap();
        upgraded.legacy_plaintext_adopted = false;
        upgraded.legacy_plaintext_adoption_proof.clear();
        upgraded.policy_mac.clear();
        upgraded.policy_schema = POLICY_SCHEMA_LEGACY;
        save_security_config(&handle, &upgraded).unwrap();
        set_unlocked_key(None, 0).unwrap();

        // Ciphertext from a vault whose key is gone: unreadable and unadoptable.
        let lost_key = derive_key("gone", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let checkpoint = crate::transfer_checkpoint_dir(&handle)
            .unwrap()
            .join(format!("{}.json", crate::checkpoint_file_name("stale")));
        std::fs::write(&checkpoint, encrypt_text("{}", &lost_key).unwrap()).unwrap();

        unlock_security_inner(&handle, "first password".to_string())
            .expect("an unadoptable checkpoint must never block unlock");

        // Enabling/changing the vault must not be wedged by it either; the
        // migration path discards unreadable recovery state.
        change_security_password_inner(
            &handle,
            "first password".to_string(),
            "second password".to_string(),
        )
        .expect("stale recovery state must not wedge a password change");
        assert!(
            !checkpoint.exists(),
            "unreadable checkpoint must be discarded"
        );

        set_unlocked_key(None, 0).unwrap();
    }

    /// Upgrading from a build with a smaller managed set leaves newly managed
    /// files plaintext inside an encrypted vault. Rekeying must adopt them
    /// instead of trying to decrypt them, which used to make changing the
    /// password impossible after upgrading.
    #[test]
    fn rekeying_adopts_files_left_plaintext_by_an_earlier_version() {
        let _env = TestEnvGuard::new("rekey-plaintext-upgrade");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();

        // The state an upgrade produces: encryption on, no adoption marker, and
        // this file written by a version that did not manage it.
        let mut upgraded = load_security_config(&handle).unwrap();
        upgraded.legacy_plaintext_adopted = false;
        upgraded.legacy_plaintext_adoption_proof.clear();
        upgraded.policy_mac.clear();
        upgraded.policy_schema = POLICY_SCHEMA_LEGACY;
        save_security_config(&handle, &upgraded).unwrap();

        let manifest = crate::transfer_manifest_path(&handle).unwrap();
        let legacy = "{\"items\":[]}";
        std::fs::write(&manifest, legacy).unwrap();
        assert!(!looks_encrypted(
            &std::fs::read_to_string(&manifest).unwrap()
        ));

        change_security_password_inner(
            &handle,
            "first password".to_string(),
            "second password".to_string(),
        )
        .expect("rekeying must tolerate a plaintext managed file");

        let raw = std::fs::read_to_string(&manifest).unwrap();
        assert!(
            looks_encrypted(&raw),
            "the adopted file must end up encrypted"
        );
        let config = load_security_config(&handle).unwrap();
        assert_eq!(read_protected_file(&manifest, "", &config).unwrap(), legacy);

        set_unlocked_key(None, 0).unwrap();
    }

    /// T2: a crash before the commit point must leave the originals untouched.
    #[test]
    fn interrupted_migration_before_commit_restores_originals() {
        let _env = TestEnvGuard::new("journal-precommit");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let seeded = seed_managed_files(&handle);
        let previous = default_security_config();
        save_security_config(&handle, &previous).unwrap();

        // Simulate reaching step 2 (staged + journal written) and then dying.
        let key = derive_key("pw", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let plans = build_migration_plans(&handle, true, &key).unwrap();
        assert_eq!(plans.len(), seeded.len());
        stage_migration(&plans).unwrap();
        let target = SecurityConfig {
            initialized: true,
            encryption_enabled: true,
            salt: B64.encode(b"salt1234salt1234"),
            verifier: B64.encode(key_verifier(&key)),
            lock_timeout_minutes: 0,
            pbkdf2_iterations: MIN_PBKDF2_ITERATIONS,
            kdf: KdfAlgorithm::Pbkdf2,
            argon2_memory_kib: ARGON2_MEMORY_KIB,
            argon2_iterations: ARGON2_ITERATIONS,
            argon2_parallelism: ARGON2_PARALLELISM,
            policy_schema: POLICY_SCHEMA_LEGACY,
            biometric_enrolled: false,
            legacy_plaintext_adopted: true,
            legacy_plaintext_adoption_proof: adoption_proof_string(&key),
            policy_mac: String::new(),
        };
        let journal_path = crate::security_journal_path(&handle).unwrap();
        let journal = MigrationJournal {
            v: 2,
            previous: fingerprint(&previous),
            target,
            entries: plans.iter().map(|plan| plan.id).collect(),
            checkpoint_scratch_paths: Vec::new(),
        };
        atomic_write(
            &journal_path,
            &serde_json::to_string_pretty(&journal).unwrap(),
        )
        .unwrap();

        // Startup recovery.
        recover_interrupted_migration(&handle).unwrap();

        assert!(!journal_path.exists(), "journal should be cleared");
        for plan in &plans {
            assert!(
                !plan.staged.exists(),
                "staging file {} should be discarded",
                plan.staged.display()
            );
        }
        for (path, original) in &seeded {
            assert_eq!(
                &std::fs::read_to_string(path).unwrap(),
                original,
                "{} must be untouched before the commit point",
                path.display()
            );
        }

        set_unlocked_key(None, 0).unwrap();
    }

    /// T2: a crash after the commit point must be completed, not rolled back.
    #[test]
    fn interrupted_migration_after_commit_is_completed() {
        let _env = TestEnvGuard::new("journal-postcommit");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let seeded = seed_managed_files(&handle);
        let previous = default_security_config();
        save_security_config(&handle, &previous).unwrap();

        let salt = *b"salt1234salt1234";
        let key = derive_key("pw", &salt, MIN_PBKDF2_ITERATIONS);
        let plans = build_migration_plans(&handle, true, &key).unwrap();
        stage_migration(&plans).unwrap();

        let target = SecurityConfig {
            initialized: true,
            encryption_enabled: true,
            salt: B64.encode(salt),
            verifier: B64.encode(key_verifier(&key)),
            lock_timeout_minutes: 0,
            pbkdf2_iterations: MIN_PBKDF2_ITERATIONS,
            kdf: KdfAlgorithm::Pbkdf2,
            argon2_memory_kib: ARGON2_MEMORY_KIB,
            argon2_iterations: ARGON2_ITERATIONS,
            argon2_parallelism: ARGON2_PARALLELISM,
            policy_schema: POLICY_SCHEMA_LEGACY,
            biometric_enrolled: false,
            legacy_plaintext_adopted: true,
            legacy_plaintext_adoption_proof: adoption_proof_string(&key),
            policy_mac: String::new(),
        };
        let journal_path = crate::security_journal_path(&handle).unwrap();
        let journal = MigrationJournal {
            v: 2,
            previous: fingerprint(&previous),
            target: target.clone(),
            entries: plans.iter().map(|plan| plan.id).collect(),
            checkpoint_scratch_paths: Vec::new(),
        };
        atomic_write(
            &journal_path,
            &serde_json::to_string_pretty(&journal).unwrap(),
        )
        .unwrap();
        // Commit the configuration, then "die" before publishing the renames.
        save_security_config(&handle, &target).unwrap();
        // The target key is needed to authenticate staged ciphertext; startup
        // recovery without it deliberately defers until the user unlocks.
        set_unlocked_key(Some(*key), 0).unwrap();

        recover_interrupted_migration(&handle).unwrap();

        assert!(!journal_path.exists(), "journal should be cleared");
        let config = load_security_config(&handle).unwrap();
        assert!(config.encryption_enabled);
        for (path, original) in &seeded {
            let raw = std::fs::read_to_string(path).unwrap();
            assert!(
                looks_encrypted(&raw),
                "{} should have been published as ciphertext",
                path.display()
            );
            assert_eq!(&decrypt_text(&raw, &key).unwrap(), original);
        }

        set_unlocked_key(None, 0).unwrap();
    }

    #[test]
    fn enabling_encryption_rejects_unowned_existing_ciphertext() {
        let _env = TestEnvGuard::new("enable-over-ciphertext");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        save_security_config(&handle, &default_security_config()).unwrap();

        let old_key = derive_key("lost-password", b"salt1234salt1234", 1000);
        let target_key = derive_key("new-password", b"salt5678salt5678", 1000);
        let path = crate::bookmarks_path(&handle).unwrap();
        let ciphertext = encrypt_text("[]", &old_key).unwrap();
        std::fs::write(&path, &ciphertext).unwrap();

        let Err(err) = build_migration_plans(&handle, true, &target_key) else {
            panic!("foreign ciphertext must not be stranded behind a new key");
        };
        assert!(
            err.contains("still holds ciphertext"),
            "unexpected error: {err}"
        );
        assert_eq!(std::fs::read_to_string(path).unwrap(), ciphertext);
    }

    /// Stale ciphertext in disposable recovery state must not block the vault.
    ///
    /// An interrupted disable can leave the transfer manifest encrypted under a
    /// key that no longer exists. Refusing to enable encryption over it would
    /// trap the user, so it is discarded rather than treated as user data.
    #[test]
    fn enabling_encryption_discards_stale_ciphertext_in_disposable_state() {
        let _env = TestEnvGuard::new("enable-over-stale-manifest");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let lost_key = derive_key("gone", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let manifest = crate::transfer_manifest_path(&handle).unwrap();
        std::fs::write(
            &manifest,
            encrypt_text("{\"items\":[{\"id\":1}]}", &lost_key).unwrap(),
        )
        .unwrap();

        let new_key = derive_key("new", b"salt5678salt5678", MIN_PBKDF2_ITERATIONS);
        let plans = build_migration_plans(&handle, true, &new_key)
            .expect("stale recovery state must not block enabling encryption");
        let plan = plans
            .iter()
            .find(|plan| plan.path == manifest)
            .expect("the manifest must still be migrated");
        let (_, default_value) =
            managed_data_file(&handle, ManagedDataId::TransferManifest).unwrap();
        assert_eq!(
            decrypt_text(&plan.transformed, &new_key).unwrap(),
            default_value,
            "unreadable recovery state must be replaced by its default"
        );
    }

    /// H2: ciphertext with no key material must be reported, never handed back
    /// as if it were plaintext.
    #[test]
    fn read_protected_file_refuses_ciphertext_without_key() {
        let _env = TestEnvGuard::new("fail-closed");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();

        let key = derive_key("pw", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let path = crate::bookmarks_path(&handle).unwrap();
        std::fs::write(&path, encrypt_text("[{\"name\":\"prod\"}]", &key).unwrap()).unwrap();

        // Config says encryption is off, which is what a lost or reset
        // security.json looks like.
        let config = uninitialized_plaintext_config();
        let err = read_protected_file(&path, "[]", &config)
            .expect_err("must not return ciphertext as plaintext");
        assert!(err.contains("still encrypted"), "unexpected error: {}", err);
    }

    /// H2: resetting must not silently orphan data it cannot read.
    #[test]
    fn reset_security_requires_confirmation_to_destroy_encrypted_data() {
        let _env = TestEnvGuard::new("reset-guard");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let key = derive_key("pw", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let path = crate::bookmarks_path(&handle).unwrap();
        // A lost security.json with ciphertext on disk is classified as
        // unrecoverable and refused earlier; seed the plaintext config so this
        // test exercises the reset confirmation instead.
        save_security_config(&handle, &uninitialized_plaintext_config()).unwrap();
        std::fs::write(&path, encrypt_text("[]", &key).unwrap()).unwrap();

        let err = reset_security_inner(&handle, false)
            .expect_err("reset must refuse while readable data would be stranded");
        assert!(err.contains("unreadable"), "unexpected error: {}", err);
        assert!(path.exists(), "nothing should have been deleted yet");

        reset_security_inner(&handle, true).unwrap();
        assert!(
            !path.exists(),
            "confirmed reset should remove the unreadable file"
        );

        set_unlocked_key(None, 0).unwrap();
    }

    fn biometric_cleanup_journal<R: tauri::Runtime, M: tauri::Manager<R>>(
        handle: &M,
    ) -> std::path::PathBuf {
        crate::security_journal_path(handle)
            .unwrap()
            .parent()
            .unwrap()
            .join("biometric-cleanup.journal")
    }

    fn enrolled_config() -> SecurityConfig {
        SecurityConfig {
            initialized: true,
            encryption_enabled: true,
            salt: B64.encode([7u8; SALT_LEN]),
            verifier: B64.encode([9u8; KEY_LEN]),
            lock_timeout_minutes: 15,
            pbkdf2_iterations: PBKDF2_ITERATIONS,
            kdf: KdfAlgorithm::Argon2id,
            argon2_memory_kib: ARGON2_MEMORY_KIB,
            argon2_iterations: ARGON2_ITERATIONS,
            argon2_parallelism: ARGON2_PARALLELISM,
            policy_schema: POLICY_SCHEMA_LEGACY,
            biometric_enrolled: true,
            legacy_plaintext_adopted: true,
            legacy_plaintext_adoption_proof: String::new(),
            policy_mac: String::new(),
        }
    }

    /// A rolled-back transition leaves `biometric_enrolled = true`, which is
    /// genuine evidence that the credential is still the right one.
    #[test]
    fn rollback_style_biometric_cleanup_keeps_a_still_enrolled_credential() {
        let _env = TestEnvGuard::new("biometric-rollback-keep");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        save_security_config(&handle, &enrolled_config()).unwrap();
        crate::biometric::journal_cleanup_unless_enrolled(&handle).unwrap();
        let journal = biometric_cleanup_journal(&handle);
        assert!(journal.exists(), "cleanup intent must be durable");

        crate::biometric::recover_pending_biometric_cleanup(&handle).unwrap();

        assert!(
            !journal.exists(),
            "completed cleanup must clear its journal"
        );
        assert!(
            load_security_config(&handle).unwrap().biometric_enrolled,
            "a rolled-back transition must not silently unenroll"
        );
    }

    /// A committed transition leaves `biometric_enrolled = false`, so the old
    /// credential must go.
    #[test]
    fn rollback_style_biometric_cleanup_clears_an_unenrolled_credential() {
        let _env = TestEnvGuard::new("biometric-rollback-clear");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let mut config = enrolled_config();
        config.biometric_enrolled = false;
        save_security_config(&handle, &config).unwrap();
        crate::biometric::journal_cleanup_unless_enrolled(&handle).unwrap();

        crate::biometric::recover_pending_biometric_cleanup(&handle).unwrap();

        let journal = biometric_cleanup_journal(&handle);
        assert!(
            !journal.exists(),
            "completed cleanup must clear its journal"
        );
        assert!(!load_security_config(&handle).unwrap().biometric_enrolled);
    }

    /// `disable_biometric` and factory reset commit their intent before the
    /// configuration is known to be rewritten, so recovery must remove the
    /// credential even while the config still claims enrollment.
    #[test]
    fn unconditional_cleanup_clears_a_credential_despite_a_stale_enrolled_flag() {
        let _env = TestEnvGuard::new("biometric-reset-clear");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        save_security_config(&handle, &enrolled_config()).unwrap();
        crate::biometric::journal_unconditional_cleanup(&handle).unwrap();

        crate::biometric::recover_pending_biometric_cleanup(&handle).unwrap();

        let journal = biometric_cleanup_journal(&handle);
        assert!(
            !journal.exists(),
            "completed cleanup must clear its journal"
        );
        assert!(
            !load_security_config(&handle).unwrap().biometric_enrolled,
            "an interrupted reset must not leave the config claiming enrollment"
        );
    }

    /// A recovery that runs while a biometric unlock is in progress can change
    /// the committed configuration. The unlock must continue from what is on
    /// disk, not from the snapshot it read before recovery, or it writes the
    /// stale `biometric_enrolled = true` back.
    #[test]
    fn biometric_unlock_does_not_resurrect_a_config_recovery_unenrolled() {
        let _env = TestEnvGuard::new("biometric-unlock-reload");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        let key = Zeroizing::new([7u8; KEY_LEN]);
        set_unlocked_key(Some(*key), 900).unwrap();

        // The snapshot the unlock read before recovery: enrolled, legacy policy.
        let stale = enrolled_config();
        save_security_config(&handle, &stale).unwrap();
        crate::biometric::journal_unconditional_cleanup(&handle).unwrap();
        crate::biometric::recover_pending_biometric_cleanup(&handle).unwrap();
        assert!(!load_security_config(&handle).unwrap().biometric_enrolled);

        crate::biometric::finish_biometric_unlock(&handle, &key, stale).unwrap();

        assert!(
            !load_security_config(&handle).unwrap().biometric_enrolled,
            "the pre-recovery snapshot resurrected biometric enrollment"
        );
        set_unlocked_key(None, 0).unwrap();
    }

    /// If recovery leaves encryption disabled, a biometric unlock must not
    /// keep the vault key unlocked as if the vault were still encrypted.
    #[test]
    fn biometric_unlock_stops_when_recovery_disables_encryption() {
        let _env = TestEnvGuard::new("biometric-unlock-disabled");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        let key = Zeroizing::new([7u8; KEY_LEN]);
        set_unlocked_key(Some(*key), 900).unwrap();

        let mut disabled = enrolled_config();
        disabled.encryption_enabled = false;
        save_security_config(&handle, &disabled).unwrap();

        assert!(
            crate::biometric::finish_biometric_unlock(&handle, &key, enrolled_config()).is_err(),
            "an unencrypted vault must not complete a biometric unlock"
        );
        assert!(
            require_unlocked_key().is_err(),
            "the key must be dropped when the unlock is refused"
        );
    }

    /// Disabling biometric unlock while the vault is open must not re-sign a
    /// policy whose tag no longer matches its fields.
    #[test]
    fn unconditional_cleanup_refuses_to_resign_a_tampered_policy() {
        let _env = TestEnvGuard::new("biometric-cleanup-tampered");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        let key = Zeroizing::new([7u8; KEY_LEN]);
        set_unlocked_key(Some(*key), 900).unwrap();

        let mut signed = enrolled_config();
        sign_policy(&mut signed, &key);
        save_security_config(&handle, &signed).unwrap();

        // Edit a signed field without the vault key.
        let mut tampered = load_security_config(&handle).unwrap();
        tampered.lock_timeout_minutes = 0;
        save_security_config(&handle, &tampered).unwrap();

        crate::biometric::journal_unconditional_cleanup(&handle).unwrap();
        crate::biometric::recover_pending_biometric_cleanup(&handle)
            .expect_err("a tampered policy must stop the cleanup");

        let on_disk = load_security_config(&handle).unwrap();
        assert_eq!(
            on_disk.policy_mac, signed.policy_mac,
            "a tampered policy must not be re-signed"
        );
        assert!(
            on_disk.biometric_enrolled,
            "the refused cleanup must not rewrite the enrollment flag"
        );
        assert!(
            biometric_cleanup_journal(&handle).exists(),
            "the refused cleanup must keep its journal for a later retry"
        );
        set_unlocked_key(None, 0).unwrap();
    }

    /// The same cleanup on an untampered, open vault still completes.
    #[test]
    fn unconditional_cleanup_completes_for_a_verified_policy_while_unlocked() {
        let _env = TestEnvGuard::new("biometric-cleanup-verified");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        let key = Zeroizing::new([7u8; KEY_LEN]);
        set_unlocked_key(Some(*key), 900).unwrap();

        let mut signed = enrolled_config();
        sign_policy(&mut signed, &key);
        save_security_config(&handle, &signed).unwrap();

        crate::biometric::journal_unconditional_cleanup(&handle).unwrap();
        crate::biometric::recover_pending_biometric_cleanup(&handle).unwrap();

        assert!(!load_security_config(&handle).unwrap().biometric_enrolled);
        assert!(!biometric_cleanup_journal(&handle).exists());
        set_unlocked_key(None, 0).unwrap();
    }

    /// The reset commits its configuration before deleting anything and clears
    /// both the credential and its journal on the way out.
    #[test]
    fn security_reset_journals_credential_removal_before_destroying_data() {
        let _env = TestEnvGuard::new("biometric-reset-order");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let key = derive_key("pw", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let bookmarks = crate::bookmarks_path(&handle).unwrap();
        std::fs::write(&bookmarks, encrypt_text("[]", &key).unwrap()).unwrap();
        save_security_config(&handle, &enrolled_config()).unwrap();

        reset_security_inner(&handle, true).unwrap();

        assert!(
            !bookmarks.exists(),
            "confirmed reset must remove ciphertext"
        );
        assert!(
            !biometric_cleanup_journal(&handle).exists(),
            "a successful reset must complete and clear its cleanup journal"
        );
        let config = load_security_config(&handle).unwrap();
        assert!(!config.biometric_enrolled);
        assert!(!config.encryption_enabled);

        set_unlocked_key(None, 0).unwrap();
    }

    #[test]
    fn failed_journal_recovery_blocks_protected_io_and_retains_evidence() {
        let _env = TestEnvGuard::new("journal-fail-closed");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let bookmarks = crate::bookmarks_path(&handle).unwrap();
        std::fs::write(&bookmarks, "[]").unwrap();
        let journal = crate::security_journal_path(&handle).unwrap();
        std::fs::write(&journal, "{not-valid-json").unwrap();

        assert!(recover_interrupted_migration(&handle).is_err());
        assert!(journal.exists(), "failed recovery must retain the journal");
        let err = read_protected_file(&bookmarks, "[]", &default_security_config())
            .expect_err("protected I/O must remain blocked");
        assert!(
            err.contains("migration recovery"),
            "unexpected error: {err}"
        );

        std::fs::remove_file(&journal).unwrap();
        recover_interrupted_migration(&handle).unwrap();
        assert_eq!(
            read_protected_file(&bookmarks, "[]", &uninitialized_plaintext_config()).unwrap(),
            "[]"
        );
    }

    #[test]
    fn empty_existing_checkpoint_is_corruption_not_absence() {
        let _env = TestEnvGuard::new("empty-checkpoint");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, false, None).unwrap();

        crate::save_transfer_checkpoint_json_unchecked(&handle, "empty-checkpoint", "").unwrap();
        let err = crate::load_transfer_checkpoint_json_unchecked(&handle, "empty-checkpoint")
            .expect_err("an existing empty checkpoint must fail closed");
        assert!(
            err.contains("exists but is empty"),
            "unexpected error: {err}"
        );
        assert!(
            crate::transfer_checkpoint_path(&handle, "empty-checkpoint")
                .unwrap()
                .exists(),
            "corrupt checkpoint evidence must be retained"
        );
    }

    #[test]
    fn factory_reset_removes_manifest_checkpoints_and_owned_scratch() {
        let _env = TestEnvGuard::new("factory-reset-transaction");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, false, None).unwrap();
        let recovery_session_before_reset =
            crate::load_or_create_transfer_recovery_session_unchecked(&handle).unwrap();
        let seeded = seed_managed_files(&handle);

        let destination = crate::resolved_app_data_dir(&handle)
            .unwrap()
            .join("download.bin");
        let scratch = crate::download_temp_path(&destination);
        std::fs::write(&scratch, b"partial").unwrap();
        let checkpoint = serde_json::json!({
            "destination": destination.to_string_lossy(),
            "temp_path": scratch.to_string_lossy(),
            "updated_at_ms": 1
        })
        .to_string();
        crate::save_transfer_checkpoint_json_unchecked(&handle, "factory-reset", &checkpoint)
            .unwrap();

        let status = factory_reset_inner(&handle, "{\"theme\":\"system\"}").unwrap();
        let recovery_session_after_reset =
            crate::load_or_create_transfer_recovery_session_unchecked(&handle).unwrap();
        assert_ne!(
            recovery_session_after_reset, recovery_session_before_reset,
            "factory reset must rotate the recovery session"
        );
        let stale_error = crate::save_transfer_checkpoint_json(
            &handle,
            "factory-reset",
            "{}",
            &recovery_session_before_reset,
        )
        .expect_err("a pre-reset page must not recreate checkpoint state");
        assert!(stale_error.contains("reload the application"));
        assert!(!status.initialized);
        assert!(!status.encryption_enabled);
        assert!(!scratch.exists(), "owned scratch file should be removed");
        for (path, _) in seeded {
            assert!(!path.exists(), "managed data survived: {}", path.display());
        }
        assert_eq!(
            std::fs::read_to_string(crate::settings_path(&handle).unwrap()).unwrap(),
            "{\"theme\":\"system\"}"
        );
        assert!(
            crate::load_transfer_checkpoint_json_unchecked(&handle, "factory-reset")
                .unwrap()
                .is_none()
        );
        assert!(!factory_reset_journal_path(&handle).unwrap().exists());
    }

    #[test]
    fn interrupted_factory_reset_replays_partial_commit() {
        let _env = TestEnvGuard::new("factory-reset-recovery");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, false, None).unwrap();
        let seeded = seed_managed_files(&handle);
        atomic_write(
            &crate::settings_path(&handle).unwrap(),
            "{\"theme\":\"dark\"}",
        )
        .unwrap();

        let recovery_session_before_replay =
            crate::load_or_create_transfer_recovery_session_unchecked(&handle).unwrap();
        let mut journal = FactoryResetJournal {
            v: 1,
            settings_json: "{\"theme\":\"system\"}".to_string(),
            entries: managed_data_files(&handle)
                .unwrap()
                .iter()
                .map(|(id, _, _)| *id)
                .collect(),
            checkpoint_scratch_paths: Vec::new(),
            target_recovery_session: Some("malformed".to_string()),
            previous: None,
            mac: String::new(),
        };
        let journal_path = factory_reset_journal_path(&handle).unwrap();
        atomic_write(
            &journal_path,
            &serde_json::to_string_pretty(&journal).unwrap(),
        )
        .unwrap();
        assert!(
            recover_interrupted_factory_reset_inner(&handle, FactoryResetReplay::CallerConfirmed)
                .is_err(),
            "a malformed journal session must fail closed"
        );
        assert!(journal_path.exists(), "malformed journal must be retained");
        assert_eq!(
            crate::load_or_create_transfer_recovery_session_unchecked(&handle).unwrap(),
            recovery_session_before_replay,
            "malformed replay must not rotate the current session"
        );

        // Rewrite the durable record in the exact legacy shape (no target
        // session). Replay must mint and persist a target before cleanup.
        journal.target_recovery_session = None;
        atomic_write(
            &journal_path,
            &serde_json::to_string_pretty(&journal).unwrap(),
        )
        .unwrap();

        // Simulate a crash after only one side of the config/settings commit and
        // one destructive cleanup step reached disk.
        save_security_config(&handle, &default_security_config()).unwrap();
        remove_file_if_present(&seeded[0].0).unwrap();

        recover_interrupted_factory_reset_inner(&handle, FactoryResetReplay::CallerConfirmed)
            .unwrap();

        assert_ne!(
            crate::load_or_create_transfer_recovery_session_unchecked(&handle).unwrap(),
            recovery_session_before_replay,
            "legacy committed reset replay must rotate the recovery session"
        );
        assert!(
            !journal_path.exists(),
            "recovery must clear the reset journal"
        );
        assert_eq!(
            std::fs::read_to_string(crate::settings_path(&handle).unwrap()).unwrap(),
            "{\"theme\":\"system\"}"
        );
        let config = load_security_config(&handle).unwrap();
        assert!(!config.initialized);
        assert!(!config.encryption_enabled);
        for (path, _) in seeded {
            assert!(
                !path.exists(),
                "managed data survived recovery: {}",
                path.display()
            );
        }
    }

    /// A locally written factory-reset journal must not delete an encrypted
    /// vault, downgrade it to plaintext, or change settings at startup.
    #[test]
    fn forged_factory_reset_journal_cannot_wipe_or_downgrade_the_vault() {
        let _env = TestEnvGuard::new("factory-reset-forged");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let seeded = seed_managed_files(&handle);
        let settings_path = crate::settings_path(&handle).unwrap();
        atomic_write(&settings_path, "{\"theme\":\"dark\"}").unwrap();

        let config = load_security_config(&handle).unwrap();
        let entries: Vec<ManagedDataId> = managed_data_files(&handle)
            .unwrap()
            .iter()
            .map(|(id, _, _)| *id)
            .collect();
        let mut journal = FactoryResetJournal {
            v: FACTORY_RESET_JOURNAL_VERSION,
            settings_json: "{\"theme\":\"system\"}".to_string(),
            entries,
            checkpoint_scratch_paths: Vec::new(),
            target_recovery_session: Some(crate::mint_transfer_recovery_session()),
            previous: Some(fingerprint(&config)),
            mac: B64.encode([0u8; 32]),
        };
        let journal_path = factory_reset_journal_path(&handle).unwrap();
        atomic_write(
            &journal_path,
            &serde_json::to_string_pretty(&journal).unwrap(),
        )
        .unwrap();

        let err = recover_interrupted_migration(&handle)
            .expect_err("a forged tagged journal must not replay");
        assert!(err.contains("authentication"), "unexpected error: {err}");
        assert!(journal_path.exists(), "forged journal must be retained");
        let still_encrypted = load_security_config(&handle).unwrap();
        assert!(still_encrypted.initialized && still_encrypted.encryption_enabled);
        assert_eq!(
            std::fs::read_to_string(&settings_path).unwrap(),
            "{\"theme\":\"dark\"}"
        );
        for (path, _) in &seeded {
            assert!(path.exists(), "forged reset deleted {}", path.display());
        }

        // An unauthenticated journal cannot replay while the vault is locked.
        journal.mac.clear();
        atomic_write(
            &journal_path,
            &serde_json::to_string_pretty(&journal).unwrap(),
        )
        .unwrap();
        set_unlocked_key(None, 0).unwrap();
        let err = recover_interrupted_migration(&handle)
            .expect_err("an unauthenticated journal must not replay while locked");
        assert!(
            err.contains("authenticated") || err.contains("locked"),
            "unexpected error: {err}"
        );
        assert!(journal_path.exists());
        assert_eq!(
            std::fs::read_to_string(&settings_path).unwrap(),
            "{\"theme\":\"dark\"}"
        );
        for (path, _) in &seeded {
            assert!(
                path.exists(),
                "locked vault data deleted: {}",
                path.display()
            );
        }

        // `_setupComplete` is not a factory preference: it must never be set by
        // the reset payload, which is what would skip the setup wizard.
        let err = factory_reset_inner(&handle, "{\"_setupComplete\":true}")
            .expect_err("setup state must not be settable through factory reset");
        assert!(err.contains("_setupComplete"), "unexpected error: {err}");
        assert_eq!(
            std::fs::read_to_string(&settings_path).unwrap(),
            "{\"theme\":\"dark\"}"
        );

        // The same tampering inside a durable journal is rejected at replay.
        journal.settings_json = "{\"_setupComplete\":true}".to_string();
        atomic_write(
            &journal_path,
            &serde_json::to_string_pretty(&journal).unwrap(),
        )
        .unwrap();
        let err =
            recover_interrupted_factory_reset_inner(&handle, FactoryResetReplay::CallerConfirmed)
                .expect_err("journal settings must not skip the setup wizard");
        assert!(err.contains("_setupComplete"), "unexpected error: {err}");
        assert!(journal_path.exists(), "rejected journal must be retained");
        assert_eq!(
            std::fs::read_to_string(&settings_path).unwrap(),
            "{\"theme\":\"dark\"}"
        );

        set_unlocked_key(None, 0).unwrap();
    }

    /// A broken migration journal must not prevent an authenticated factory
    /// reset from finishing, and the reset must remove the migration evidence it
    /// supersedes.
    #[test]
    fn factory_reset_recovery_runs_even_when_migration_recovery_fails() {
        let _env = TestEnvGuard::new("factory-reset-independent");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let seeded = seed_managed_files(&handle);
        let settings_path = crate::settings_path(&handle).unwrap();
        atomic_write(&settings_path, "{\"theme\":\"dark\"}").unwrap();

        let config = load_security_config(&handle).unwrap();
        let key = require_unlocked_key().unwrap();
        let mut journal = FactoryResetJournal {
            v: FACTORY_RESET_JOURNAL_VERSION,
            settings_json: "{\"theme\":\"system\"}".to_string(),
            entries: managed_data_files(&handle)
                .unwrap()
                .iter()
                .map(|(id, _, _)| *id)
                .collect(),
            checkpoint_scratch_paths: Vec::new(),
            target_recovery_session: Some(crate::mint_transfer_recovery_session()),
            previous: Some(fingerprint(&config)),
            mac: String::new(),
        };
        sign_factory_reset_journal(&mut journal, &key).unwrap();
        drop(key);
        let journal_path = factory_reset_journal_path(&handle).unwrap();
        atomic_write(
            &journal_path,
            &serde_json::to_string_pretty(&journal).unwrap(),
        )
        .unwrap();

        // The migration journal is corrupt and will fail recovery; the reset
        // journal is authenticated and must still be replayed.
        let migration_journal = crate::security_journal_path(&handle).unwrap();
        std::fs::write(&migration_journal, "{not-valid-json").unwrap();

        let err = recover_interrupted_migration(&handle)
            .expect_err("the migration failure must still be reported");
        assert!(err.contains("unreadable"), "unexpected error: {err}");
        assert!(!journal_path.exists(), "factory reset must complete");
        assert!(
            !migration_journal.exists(),
            "reset must clear migration evidence"
        );
        assert_eq!(
            std::fs::read_to_string(&settings_path).unwrap(),
            "{\"theme\":\"system\"}"
        );
        let config = load_security_config(&handle).unwrap();
        assert!(!config.initialized && !config.encryption_enabled);
        for (path, _) in seeded {
            assert!(!path.exists(), "managed data survived: {}", path.display());
        }

        set_unlocked_key(None, 0).unwrap();
    }

    /// M11: key-derivation parameters read from disk are bounded.
    #[test]
    fn kdf_params_are_validated() {
        let mut config = SecurityConfig {
            initialized: true,
            encryption_enabled: true,
            salt: B64.encode(b"salt1234salt1234"),
            verifier: String::new(),
            lock_timeout_minutes: 0,
            pbkdf2_iterations: PBKDF2_ITERATIONS,
            kdf: KdfAlgorithm::Pbkdf2,
            argon2_memory_kib: ARGON2_MEMORY_KIB,
            argon2_iterations: ARGON2_ITERATIONS,
            argon2_parallelism: ARGON2_PARALLELISM,
            policy_schema: POLICY_SCHEMA_LEGACY,
            biometric_enrolled: false,
            legacy_plaintext_adopted: true,
            legacy_plaintext_adoption_proof: String::new(),
            policy_mac: String::new(),
        };
        assert!(validate_kdf_params(&config).is_ok());

        config.pbkdf2_iterations = MIN_PBKDF2_ITERATIONS - 1;
        assert!(validate_kdf_params(&config).is_err(), "floor not enforced");

        config.pbkdf2_iterations = MAX_PBKDF2_ITERATIONS + 1;
        assert!(
            validate_kdf_params(&config).is_err(),
            "ceiling not enforced; a huge count would hang unlock"
        );

        config.pbkdf2_iterations = PBKDF2_ITERATIONS;
        config.salt = B64.encode(b"short");
        assert!(
            validate_kdf_params(&config).is_err(),
            "salt length not enforced"
        );

        // Argon2 parameters are bounded independently of the PBKDF2 fields.
        config.salt = B64.encode(b"salt1234salt1234");
        config.kdf = KdfAlgorithm::Argon2id;
        config.pbkdf2_iterations = 0;
        assert!(
            validate_kdf_params(&config).is_ok(),
            "PBKDF2 metadata must not gate an Argon2 vault"
        );

        config.argon2_memory_kib = MIN_ARGON2_MEMORY_KIB - 1;
        assert!(
            validate_kdf_params(&config).is_err(),
            "Argon2 memory floor not enforced"
        );
        config.argon2_memory_kib = MAX_ARGON2_MEMORY_KIB + 1;
        assert!(
            validate_kdf_params(&config).is_err(),
            "Argon2 memory ceiling not enforced"
        );

        config.argon2_memory_kib = ARGON2_MEMORY_KIB;
        config.argon2_iterations = MIN_ARGON2_ITERATIONS - 1;
        assert!(
            validate_kdf_params(&config).is_err(),
            "Argon2 iteration floor not enforced"
        );
        config.argon2_iterations = MAX_ARGON2_ITERATIONS + 1;
        assert!(
            validate_kdf_params(&config).is_err(),
            "Argon2 iteration ceiling not enforced"
        );

        config.argon2_iterations = ARGON2_ITERATIONS;
        config.argon2_parallelism = MIN_ARGON2_PARALLELISM - 1;
        assert!(
            validate_kdf_params(&config).is_err(),
            "Argon2 parallelism floor not enforced"
        );
        config.argon2_parallelism = MAX_ARGON2_PARALLELISM + 1;
        assert!(
            validate_kdf_params(&config).is_err(),
            "Argon2 parallelism ceiling not enforced"
        );
        config.argon2_parallelism = ARGON2_PARALLELISM;
        assert!(validate_kdf_params(&config).is_ok());
    }

    #[test]
    fn corrupt_argon2_parameters_are_rejected_on_load() {
        let _env = TestEnvGuard::new("argon2-load-bounds");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let mut config = load_security_config(&handle).unwrap();
        config.argon2_memory_kib = MIN_ARGON2_MEMORY_KIB - 1;
        save_security_config(&handle, &config).unwrap();

        let err = match load_security_config(&handle) {
            Ok(_) => panic!("out-of-range Argon2 memory must not load"),
            Err(err) => err,
        };
        assert!(err.contains("Argon2"), "unexpected error: {err}");

        set_unlocked_key(None, 0).unwrap();
    }

    #[test]
    fn looks_encrypted_distinguishes_plaintext_from_payloads() {
        let key = derive_key("pw", b"salt1234salt1234", 1000);
        assert!(looks_encrypted(&encrypt_text("[]", &key).unwrap()));
        assert!(!looks_encrypted("[]"));
        assert!(!looks_encrypted("{\"name\":\"prod\"}"));
        assert!(!looks_encrypted(""));
        assert!(!looks_encrypted("   "));
    }

    #[test]
    fn fresh_install_without_config_refuses_ciphertext() {
        let _env = TestEnvGuard::new("fresh-install-ciphertext");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let key = derive_key("pw", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let path = crate::bookmarks_path(&handle).unwrap();
        std::fs::write(&path, encrypt_text("[{\"name\":\"prod\"}]", &key).unwrap()).unwrap();

        let err = match load_security_config(&handle) {
            Ok(_) => panic!("ciphertext without security.json must fail closed"),
            Err(err) => err,
        };
        assert!(err.contains("security.json"), "unexpected error: {err}");
        assert!(
            !security_path(&handle).unwrap().exists(),
            "classification must not create a plaintext configuration"
        );
    }

    #[test]
    fn plaintext_write_refuses_to_overwrite_ciphertext() {
        let _env = TestEnvGuard::new("plaintext-write-guard");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let key = derive_key("pw", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let path = crate::bookmarks_path(&handle).unwrap();
        let ciphertext = encrypt_text("[{\"name\":\"prod\"}]", &key).unwrap();
        std::fs::write(&path, &ciphertext).unwrap();

        let err = write_protected_file(&path, "[]", &uninitialized_plaintext_config())
            .expect_err("plaintext must not overwrite ciphertext");
        assert!(err.contains("still encrypted"), "unexpected error: {err}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), ciphertext);
    }

    #[test]
    fn disable_migration_rejects_plaintext_managed_file() {
        let _env = TestEnvGuard::new("disable-plaintext-guard");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let key = derive_key("pw", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let path = crate::bookmarks_path(&handle).unwrap();
        std::fs::write(&path, "[{\"name\":\"prod\"}]").unwrap();

        let err = match build_migration_plans(&handle, false, &key) {
            Ok(_) => panic!("plaintext inside an encrypted vault must block disable"),
            Err(err) => err,
        };
        assert!(
            err.contains("already unencrypted"),
            "unexpected error: {err}"
        );
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "[{\"name\":\"prod\"}]"
        );
    }

    #[test]
    fn factory_reset_bypasses_recovery_latch() {
        let _env = TestEnvGuard::new("factory-reset-latch");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, false, None).unwrap();
        let seeded = seed_managed_files(&handle);

        set_migration_recovery_failure(Some("simulated wedged recovery".to_string()));
        assert!(ensure_migration_recovered().is_err());
        factory_reset_inner(&handle, "{}").expect("factory reset must bypass the latch");
        assert!(ensure_migration_recovered().is_ok());
        for (path, _) in seeded {
            assert!(!path.exists(), "managed data survived: {}", path.display());
        }
    }

    #[test]
    fn set_lock_timeout_requires_an_unlocked_vault() {
        let _env = TestEnvGuard::new("lock-timeout-auth");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        assert_eq!(
            load_security_config(&handle).unwrap().lock_timeout_minutes,
            DEFAULT_LOCK_TIMEOUT_MINUTES
        );

        set_unlocked_key(None, 0).unwrap();
        let err = set_lock_timeout_inner(&handle, 30, DEFAULT_LOCK_TIMEOUT_MINUTES)
            .expect_err("locked vault must not change");
        assert!(err.contains("Unlock"), "unexpected error: {err}");
        assert_eq!(
            load_security_config(&handle).unwrap().lock_timeout_minutes,
            DEFAULT_LOCK_TIMEOUT_MINUTES
        );

        unlock_security_inner(&handle, "first password".to_string()).unwrap();
        set_lock_timeout_inner(&handle, 30, DEFAULT_LOCK_TIMEOUT_MINUTES).unwrap();
        assert_eq!(
            load_security_config(&handle).unwrap().lock_timeout_minutes,
            30
        );
        set_unlocked_key(None, 0).unwrap();
    }

    #[test]
    fn set_lock_timeout_refuses_a_value_changed_while_confirming() {
        let _env = TestEnvGuard::new("lock-timeout-toctou");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        unlock_security_inner(&handle, "first password".to_string()).unwrap();

        // The confirmation was shown for a change from 15 minutes. Another
        // caller then moves the stored value to 5 before the change applies.
        set_lock_timeout_inner(&handle, 5, DEFAULT_LOCK_TIMEOUT_MINUTES).unwrap();
        let err = set_lock_timeout_inner(&handle, 0, DEFAULT_LOCK_TIMEOUT_MINUTES)
            .expect_err("a stale confirmation must not apply");
        assert!(
            err.contains("changed while confirming"),
            "unexpected error: {err}"
        );
        assert_eq!(
            load_security_config(&handle).unwrap().lock_timeout_minutes,
            5,
            "a refused change must leave the stored value alone"
        );

        // Re-confirming against the value that is actually stored succeeds.
        set_lock_timeout_inner(&handle, 0, 5).unwrap();
        assert_eq!(
            load_security_config(&handle).unwrap().lock_timeout_minutes,
            0
        );
        set_unlocked_key(None, 0).unwrap();
    }

    #[test]
    fn lock_clears_the_key_when_the_config_is_unreadable() {
        let _env = TestEnvGuard::new("lock-unreadable-config");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        assert!(require_unlocked_key().is_ok());

        std::fs::write(security_path(&handle).unwrap(), "{not-valid-json").unwrap();
        lock_security_inner(&handle).expect_err("unreadable config must still report an error");
        assert!(
            require_unlocked_key().is_err(),
            "lock must clear the key before trying to read the config"
        );
    }

    /// The lock must take the storage gate before clearing the key. Otherwise a
    /// concurrent unlock/rekey could install a key after the lock returned.
    #[test]
    fn lock_waits_for_storage_gate_before_clearing_the_key() {
        let _env = TestEnvGuard::new("lock-storage-gate");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();
        initialize_security_inner(&handle, false, None).unwrap();
        set_unlocked_key(Some([7u8; KEY_LEN]), 60).unwrap();

        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _gate = lock_storage_ops().unwrap();
            ready_tx.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(100));
            // Simulate a rekey finishing while the lock is waiting.
            set_unlocked_key(Some([9u8; KEY_LEN]), 60).unwrap();
        });

        ready_rx.recv().unwrap();
        let started = std::time::Instant::now();
        lock_security_inner(&handle).unwrap();
        assert!(
            started.elapsed() >= Duration::from_millis(50),
            "lock returned while a vault writer still held the storage gate"
        );
        worker.join().unwrap();
        assert!(
            require_unlocked_key().is_err(),
            "a key installed before the lock acquired the gate must be cleared"
        );
    }

    #[test]
    fn password_policy_requires_twelve_characters() {
        assert!(validate_password_length("short").is_err());
        assert!(validate_password_length("elevenchars").is_err());
        assert!(validate_password_length("twelve-chars-ok").is_ok());
        assert!(validate_password_length("this-password-is-definitely-long-enough").is_ok());
    }

    #[test]
    fn payload_metadata_tampering_is_rejected() {
        let key = derive_key("pw", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let payload = encrypt_text("{\"secret\":true}", &key).unwrap();
        let mut value: serde_json::Value = serde_json::from_str(&payload).unwrap();
        value.as_object_mut().unwrap().insert(
            "kv".to_string(),
            serde_json::Value::String("forged".to_string()),
        );
        let tampered = serde_json::to_string(&value).unwrap();
        assert!(decrypt_text(&tampered, &key).is_err());

        // Payloads from before the metadata tag existed still decrypt because
        // AES-GCM authenticates the ciphertext itself.
        let legacy = "{\"v\":1,\"nonce\":\"abc\",\"ciphertext\":\"def\"}";
        assert!(decrypt_text(legacy, &key).is_err());
    }

    #[test]
    fn stripped_payload_mac_is_rejected_for_new_payloads() {
        let key = derive_key("pw", b"salt1234salt1234", MIN_PBKDF2_ITERATIONS);
        let payload = encrypt_text("{\"secret\":true}", &key).unwrap();
        let mut value: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(value.get("v").and_then(|v| v.as_u64()), Some(2));
        value.as_object_mut().unwrap().remove("mac");
        let stripped = serde_json::to_string(&value).unwrap();
        let err = decrypt_text(&stripped, &key)
            .expect_err("a new payload without its metadata tag must fail closed");
        assert!(err.contains("metadata authentication tag"), "{err}");

        // Rewriting a genuinely old payload as version 1 keeps it readable.
        let mut legacy = serde_json::from_str::<serde_json::Value>(&payload).unwrap();
        legacy.as_object_mut().unwrap().remove("mac");
        legacy.as_object_mut().unwrap().insert(
            "v".to_string(),
            serde_json::Value::Number(serde_json::Number::from(1)),
        );
        assert_eq!(
            decrypt_text(&serde_json::to_string(&legacy).unwrap(), &key).unwrap(),
            "{\"secret\":true}"
        );
    }

    #[test]
    fn stray_migration_stages_are_swept_without_a_journal() {
        let _env = TestEnvGuard::new("stage-sweep");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let staged = migration_stage_path(&handle, ManagedDataId::Bookmarks).unwrap();
        std::fs::write(&staged, "plaintext stage").unwrap();
        recover_interrupted_migration(&handle).unwrap();
        assert!(
            !staged.exists(),
            "an orphaned stage file must be removed at startup"
        );
    }

    #[test]
    fn policy_tampering_is_rejected_and_legacy_configs_are_upgraded() {
        let _env = TestEnvGuard::new("policy-integrity");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        set_unlocked_key(None, 0).unwrap();
        unlock_security_inner(&handle, "first password".to_string()).unwrap();
        let signed = load_security_config(&handle).unwrap();
        assert!(
            !signed.policy_mac.is_empty(),
            "a fresh encrypted config must carry a policy tag"
        );
        assert_eq!(signed.policy_schema, POLICY_SCHEMA_CURRENT);

        // A configuration from before the tag existed still unlocks and is
        // upgraded in place instead of being treated as tampering.
        let security_file = security_path(&handle).unwrap();
        let mut raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&security_file).unwrap()).unwrap();
        raw.as_object_mut().unwrap().remove("policy_mac");
        raw.as_object_mut().unwrap().remove("policy_schema");
        atomic_write(&security_file, &serde_json::to_string_pretty(&raw).unwrap()).unwrap();
        set_unlocked_key(None, 0).unwrap();
        unlock_security_inner(&handle, "first password".to_string())
            .expect("a legacy config without a tag must still unlock");
        let upgraded = load_security_config(&handle).unwrap();
        assert!(!upgraded.policy_mac.is_empty());
        assert_eq!(upgraded.policy_schema, POLICY_SCHEMA_CURRENT);

        // Editing a covered field without the vault key is refused.
        let mut tampered = load_security_config(&handle).unwrap();
        tampered.lock_timeout_minutes = 0;
        save_security_config(&handle, &tampered).unwrap();
        set_unlocked_key(None, 0).unwrap();
        let err = unlock_security_inner(&handle, "first password".to_string())
            .expect_err("a policy tag mismatch must fail closed");
        assert!(err.contains("policy"), "unexpected error: {err}");

        // Flipping only the encryption flag leaves the encrypted-vault tag
        // behind, which is an obvious tamper rather than a plaintext install.
        let mut downgraded = tampered;
        downgraded.encryption_enabled = false;
        save_security_config(&handle, &downgraded).unwrap();
        let err = match load_security_config(&handle) {
            Ok(_) => panic!("mixed plaintext state must be refused"),
            Err(err) => err,
        };
        assert!(err.contains("plaintext"), "unexpected error: {err}");

        set_unlocked_key(None, 0).unwrap();
    }

    /// A schema-1 vault with the old implicit zero timeout is migrated to the
    /// 15-minute default instead of being re-signed as "never" without consent.
    #[test]
    fn legacy_zero_lock_timeout_is_defaulted_and_flagged() {
        let _env = TestEnvGuard::new("legacy-lock-timeout");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let mut legacy = load_security_config(&handle).unwrap();
        legacy.policy_schema = POLICY_SCHEMA_LEGACY;
        legacy.policy_mac.clear();
        legacy.lock_timeout_minutes = 0;
        save_security_config(&handle, &legacy).unwrap();
        set_unlocked_key(None, 0).unwrap();
        LEGACY_LOCK_TIMEOUT_DEFAULTED.store(false, Ordering::Release);

        let status = unlock_security_inner(&handle, "first password".to_string()).unwrap();
        assert_eq!(status.lock_timeout_minutes, DEFAULT_LOCK_TIMEOUT_MINUTES);
        assert!(
            status.lock_timeout_defaulted,
            "the automatic default change must be visible"
        );
        let migrated = load_security_config(&handle).unwrap();
        assert_eq!(migrated.lock_timeout_minutes, DEFAULT_LOCK_TIMEOUT_MINUTES);
        assert_eq!(migrated.policy_schema, POLICY_SCHEMA_CURRENT);
        assert!(!migrated.policy_mac.is_empty());

        set_unlocked_key(None, 0).unwrap();
    }

    #[test]
    fn argon2id_vault_unlocks_with_the_recorded_parameters() {
        let _env = TestEnvGuard::new("argon2-roundtrip");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let config = load_security_config(&handle).unwrap();
        assert_eq!(config.kdf, KdfAlgorithm::Argon2id);
        assert_eq!(config.argon2_memory_kib, ARGON2_MEMORY_KIB);
        assert_eq!(config.argon2_iterations, ARGON2_ITERATIONS);
        assert_eq!(config.argon2_parallelism, ARGON2_PARALLELISM);
        assert_eq!(config.policy_schema, POLICY_SCHEMA_CURRENT);
        assert!(!config.policy_mac.is_empty());

        set_unlocked_key(None, 0).unwrap();
        assert!(unlock_security_inner(&handle, "wrong password".to_string()).is_err());
        unlock_security_inner(&handle, "first password".to_string())
            .expect("Argon2id unlock must use the recorded parameters");

        set_unlocked_key(None, 0).unwrap();
    }

    #[test]
    fn schema_two_without_a_policy_tag_fails_closed() {
        let _env = TestEnvGuard::new("schema-two-missing-tag");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        set_unlocked_key(None, 0).unwrap();

        let security_file = security_path(&handle).unwrap();
        let mut raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&security_file).unwrap()).unwrap();
        raw.as_object_mut().unwrap().remove("policy_mac");
        atomic_write(&security_file, &serde_json::to_string_pretty(&raw).unwrap()).unwrap();

        let err = match load_security_config(&handle) {
            Ok(_) => panic!("schema 2 without a policy tag must not load"),
            Err(err) => err,
        };
        assert!(err.contains("schema 2"), "unexpected error: {err}");
        assert!(security_file.exists(), "the config must be retained");
        let err = unlock_security_inner(&handle, "first password".to_string())
            .expect_err("schema 2 without a policy tag must not unlock");
        assert!(err.contains("schema 2"), "unexpected error: {err}");

        set_unlocked_key(None, 0).unwrap();
    }

    #[test]
    fn schema_one_tag_is_verified_and_upgraded() {
        let _env = TestEnvGuard::new("schema-one-upgrade");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        initialize_security_inner(&handle, true, Some("first password".to_string())).unwrap();
        let key = require_unlocked_key().unwrap();
        let mut legacy = load_security_config(&handle).unwrap();
        legacy.policy_schema = POLICY_SCHEMA_LEGACY;
        legacy.policy_mac = policy_mac_string(&legacy, &key);
        let legacy_tag = legacy.policy_mac.clone();
        save_security_config(&handle, &legacy).unwrap();
        drop(key);

        set_unlocked_key(None, 0).unwrap();
        unlock_security_inner(&handle, "first password".to_string())
            .expect("a schema-1 tag must verify and unlock");

        let upgraded = load_security_config(&handle).unwrap();
        assert_eq!(upgraded.policy_schema, POLICY_SCHEMA_CURRENT);
        assert!(!upgraded.policy_mac.is_empty());
        assert_ne!(
            upgraded.policy_mac, legacy_tag,
            "the upgrade must replace the schema-1 tag with a schema-2 tag"
        );

        set_unlocked_key(None, 0).unwrap();
    }

    /// A PBKDF2 vault already at the legacy iteration count still migrates to
    /// Argon2id: the KDF choice, not only the work factor, triggers the rekey.
    #[test]
    fn current_pbkdf2_vault_is_lazily_rekeyed_to_argon2id() {
        let _env = TestEnvGuard::new("lazy-argon2-current-pbkdf2");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let password = "correct horse battery staple";
        let salt = *b"legacy-salt-1234";
        let key = derive_key(password, &salt, PBKDF2_ITERATIONS);
        let verifier = key_verifier(&key);
        let bookmarks = crate::bookmarks_path(&handle).unwrap();
        let plain = "[{\"name\":\"legacy\"}]";
        std::fs::write(&bookmarks, encrypt_text(plain, &key).unwrap()).unwrap();

        let legacy = SecurityConfig {
            initialized: true,
            encryption_enabled: true,
            salt: B64.encode(salt),
            verifier: B64.encode(verifier),
            lock_timeout_minutes: 15,
            pbkdf2_iterations: PBKDF2_ITERATIONS,
            kdf: KdfAlgorithm::Pbkdf2,
            argon2_memory_kib: ARGON2_MEMORY_KIB,
            argon2_iterations: ARGON2_ITERATIONS,
            argon2_parallelism: ARGON2_PARALLELISM,
            policy_schema: POLICY_SCHEMA_LEGACY,
            biometric_enrolled: false,
            legacy_plaintext_adopted: true,
            legacy_plaintext_adoption_proof: adoption_proof_string(&key),
            policy_mac: String::new(),
        };
        save_security_config(&handle, &legacy).unwrap();

        unlock_security_inner(&handle, password.to_string())
            .expect("legacy PBKDF2 unlock must succeed");

        let migrated = load_security_config(&handle).unwrap();
        assert_eq!(migrated.kdf, KdfAlgorithm::Argon2id);
        assert_eq!(migrated.policy_schema, POLICY_SCHEMA_CURRENT);
        assert_ne!(migrated.salt, legacy.salt);
        assert_ne!(migrated.verifier, legacy.verifier);
        assert_eq!(
            read_protected_file(&bookmarks, "[]", &migrated).unwrap(),
            plain
        );

        set_unlocked_key(None, 0).unwrap();
    }

    /// A rekey that fails before its commit point must not lock the user out.
    /// The old PBKDF2 vault stays usable and the retry happens on the next
    /// unlock once the blocking file is repaired.
    #[test]
    fn failed_lazy_rekey_keeps_the_pbkdf2_vault_unlocked_and_retries() {
        let _env = TestEnvGuard::new("lazy-argon2-deferred");
        let app = make_test_app();
        let _guard = TestAppDataGuard::new(&app);
        let handle = app.handle().clone();
        set_unlocked_key(None, 0).unwrap();

        let password = "correct horse battery staple";
        let salt = *b"legacy-salt-1234";
        let key = derive_key(password, &salt, PBKDF2_ITERATIONS);
        let verifier = key_verifier(&key);
        let connection = crate::connection_path(&handle).unwrap();
        let connection_plain = "{\"endpoint\":\"https://example.com\"}";
        std::fs::write(&connection, encrypt_text(connection_plain, &key).unwrap()).unwrap();
        // A plaintext bookmarks file is not legacy-capable, so building the
        // rekey plans fails while the old configuration is still intact.
        let bookmarks = crate::bookmarks_path(&handle).unwrap();
        std::fs::write(&bookmarks, "[]").unwrap();

        let legacy = SecurityConfig {
            initialized: true,
            encryption_enabled: true,
            salt: B64.encode(salt),
            verifier: B64.encode(verifier),
            lock_timeout_minutes: 15,
            pbkdf2_iterations: PBKDF2_ITERATIONS,
            kdf: KdfAlgorithm::Pbkdf2,
            argon2_memory_kib: ARGON2_MEMORY_KIB,
            argon2_iterations: ARGON2_ITERATIONS,
            argon2_parallelism: ARGON2_PARALLELISM,
            policy_schema: POLICY_SCHEMA_LEGACY,
            biometric_enrolled: false,
            legacy_plaintext_adopted: true,
            legacy_plaintext_adoption_proof: adoption_proof_string(&key),
            policy_mac: String::new(),
        };
        save_security_config(&handle, &legacy).unwrap();

        unlock_security_inner(&handle, password.to_string())
            .expect("a failed rekey must keep the old vault usable");
        let deferred = load_security_config(&handle).unwrap();
        assert_eq!(deferred.kdf, KdfAlgorithm::Pbkdf2);
        assert_eq!(deferred.salt, legacy.salt);
        assert_eq!(
            read_protected_file(&connection, "", &deferred).unwrap(),
            connection_plain
        );
        assert_eq!(std::fs::read_to_string(&bookmarks).unwrap(), "[]");

        // Repair the blocking file, then the next unlock must complete the
        // Argon2id migration.
        std::fs::write(&bookmarks, encrypt_text("[]", &key).unwrap()).unwrap();
        set_unlocked_key(None, 0).unwrap();
        unlock_security_inner(&handle, password.to_string())
            .expect("the retry must complete the deferred rekey");
        let rekeyed = load_security_config(&handle).unwrap();
        assert_eq!(rekeyed.kdf, KdfAlgorithm::Argon2id);
        assert_eq!(
            read_protected_file(&connection, "", &rekeyed).unwrap(),
            connection_plain
        );
        assert_eq!(
            read_protected_file(&bookmarks, "[]", &rekeyed).unwrap(),
            "[]"
        );

        set_unlocked_key(None, 0).unwrap();
    }

    #[test]
    fn wall_clock_deadline_retires_the_key_after_a_suspend() {
        let _env = TestEnvGuard::new("wall-clock-deadline");
        set_unlocked_key(Some([3u8; KEY_LEN]), 60).unwrap();

        // Simulate a machine that slept past the deadline: the wall clock moved
        // forward while no activity touch could run.
        {
            let mut guard = key_state().lock().unwrap();
            let past = SystemTime::now() - Duration::from_secs(120);
            guard.last_activity = Some(past);
            guard.expires_at = Some(past + Duration::from_secs(60));
        }
        assert!(
            require_unlocked_key().is_err(),
            "a suspended machine must not keep the vault open"
        );

        // A clock that jumped backwards cannot prove elapsed idle time, so the
        // key is retired rather than kept alive indefinitely.
        set_unlocked_key(Some([4u8; KEY_LEN]), 60).unwrap();
        {
            let mut guard = key_state().lock().unwrap();
            let future = SystemTime::now() + Duration::from_secs(120);
            guard.last_activity = Some(future);
            guard.expires_at = Some(future + Duration::from_secs(60));
        }
        assert!(
            require_unlocked_key().is_err(),
            "a backwards wall clock must fail closed"
        );

        set_unlocked_key(None, 0).unwrap();
    }

    #[test]
    fn s3_access_stays_blocked_after_unlock_until_session_retirement() {
        let retirement_required = std::sync::atomic::AtomicBool::new(false);

        assert!(check_s3_access_state(true, true, &retirement_required).is_ok());
        assert!(check_s3_access_state(true, false, &retirement_required).is_err());
        assert!(retirement_required.load(std::sync::atomic::Ordering::Acquire));
        assert!(
            check_s3_access_state(true, true, &retirement_required).is_err(),
            "unlock must not revive the previous S3 session"
        );

        retirement_required.store(false, std::sync::atomic::Ordering::Release);
        assert!(check_s3_access_state(true, true, &retirement_required).is_ok());
        assert!(check_s3_access_state(false, false, &retirement_required).is_ok());
    }

    #[test]
    fn normalization_after_config_reload_preserves_zero_legacy_timeout_upgrade() {
        let mut reloaded = SecurityConfig {
            initialized: true,
            encryption_enabled: true,
            salt: String::new(),
            verifier: String::new(),
            lock_timeout_minutes: 0,
            pbkdf2_iterations: PBKDF2_ITERATIONS,
            kdf: KdfAlgorithm::Pbkdf2,
            argon2_memory_kib: ARGON2_MEMORY_KIB,
            argon2_iterations: ARGON2_ITERATIONS,
            argon2_parallelism: ARGON2_PARALLELISM,
            policy_schema: 1,
            biometric_enrolled: false,
            legacy_plaintext_adopted: false,
            legacy_plaintext_adoption_proof: String::new(),
            policy_mac: String::new(),
        };
        normalize_legacy_lock_timeout(&mut reloaded);
        assert_eq!(reloaded.lock_timeout_minutes, DEFAULT_LOCK_TIMEOUT_MINUTES);
        reloaded.encryption_enabled = false;
        reloaded.lock_timeout_minutes = 0;
        normalize_legacy_lock_timeout(&mut reloaded);
        assert_eq!(reloaded.lock_timeout_minutes, 0);
    }
}
