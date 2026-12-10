//! Backend-issued grants for local filesystem paths.
//!
//! Failure modes this module closes, written before the implementation:
//! - A compromised webview names `/Users/<user>/.ssh/id_ed25519` as an upload
//!   source, a download destination, a reveal target, or an export target and
//!   the backend obeys because the path arrived as a string.
//! - A token is reused for a different purpose than the dialog that minted it.
//! - A token is guessed, or lives in localStorage and still works after a
//!   restart that the user did not consent to.
//! - A renderer-supplied child name (`../..`, an absolute path, a drive root)
//!   escapes the directory the user picked.
//! - A file selected as a plain file is swapped for a symbolic link between
//!   the picker and the read.
//!
//! The only minting surface is the native dialog commands in `main.rs` and the
//! native drag-drop event, which receives paths from the operating system
//! rather than from the webview. Grants live in process memory: a restart
//! invalidates every token, so recovery re-asks through a native dialog.

use std::collections::{HashMap, VecDeque};
use std::fs::{File, Metadata, OpenOptions};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use rand::RngCore;

/// 256 bits of entropy, hex encoded. Long enough that guessing is not a threat
/// and fixed length so a malformed token is rejected before any hashing.
const TOKEN_BYTES: usize = 32;
const TOKEN_HEX_LEN: usize = TOKEN_BYTES * 2;

/// Grants survive a long working session but not forever. Expiry is a second
/// line of defence; the process boundary is the primary one.
const GRANT_TTL: Duration = Duration::from_secs(12 * 60 * 60);
/// Minimum time between sweeps of expired grants. Expired grants are refused
/// at use whether or not a sweep has run; the sweep only bounds table growth.
const GRANT_SWEEP_INTERVAL: Duration = Duration::from_secs(60);

/// A single drag can carry a folder tree. The paths themselves are minted on
/// demand during the scan, so only the drop roots are queued here.
const MAX_PENDING_DROP_PATHS: usize = 256;

/// What a grant was minted for. Each purpose maps to the command families that
/// may spend it; see [`GrantPurpose::allows`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GrantPurpose {
    UploadFile,
    UploadRoot,
    DownloadDestination,
    ExportText,
    Reveal,
}

/// The capability a command asks for. Kept separate from purpose so one grant
/// can authorize a narrow set of related operations (for example a download
/// destination may be revealed in the file manager) without granting write
/// access to a file the user picked for upload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GrantUse {
    ReadUploadFile,
    ScanUploadRoot,
    WriteDownload,
    ExportText,
    QueryPath,
    Reveal,
}

impl GrantPurpose {
    pub(crate) fn allows(self, use_: GrantUse) -> bool {
        match use_ {
            // Free-space probes are only meaningful for a download destination
            // (the preflight asks whether that volume can hold the queued
            // files). Reusing an upload or reveal token as a path-existence
            // oracle is not a capability the picker offered (M8).
            GrantUse::QueryPath => self == GrantPurpose::DownloadDestination,
            GrantUse::Reveal => !matches!(self, GrantPurpose::ExportText),
            GrantUse::ReadUploadFile => self == GrantPurpose::UploadFile,
            GrantUse::ScanUploadRoot => self == GrantPurpose::UploadRoot,
            GrantUse::WriteDownload => self == GrantPurpose::DownloadDestination,
            GrantUse::ExportText => self == GrantPurpose::ExportText,
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            GrantPurpose::UploadFile => "upload file",
            GrantPurpose::UploadRoot => "upload folder",
            GrantPurpose::DownloadDestination => "download destination",
            GrantPurpose::ExportText => "text export",
            GrantPurpose::Reveal => "reveal",
        }
    }
}

#[derive(Clone, Debug)]
struct Grant {
    path: PathBuf,
    purpose: GrantPurpose,
    is_dir: bool,
    expected_len: Option<u64>,
    /// Canonical identity at mint time. For an existing item this is the
    /// item's canonical path; for a new download/export destination it is the
    /// canonical parent directory. A re-pointed ancestor changes it even
    /// though the path string is unchanged.
    canonical_identity: Option<PathBuf>,
    /// Path whose canonical form must still equal `canonical_identity`.
    identity_path: PathBuf,
    expires_at: Instant,
}

/// A resolved grant. The caller must still re-check the filesystem at use.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct GrantedPath {
    pub path: PathBuf,
    pub is_dir: bool,
    pub expected_len: Option<u64>,
    pub canonical_identity: Option<PathBuf>,
    pub identity_path: PathBuf,
}

impl GrantedPath {
    /// Confirm the canonical identity minted with the grant still matches.
    ///
    /// Re-pointing a parent directory (for example replacing it with a symlink)
    /// leaves the path string unchanged but changes the canonical identity.
    pub(crate) fn verify_identity(&self) -> Result<(), String> {
        let Some(expected) = &self.canonical_identity else {
            return Ok(());
        };
        let now = std::fs::canonicalize(&self.identity_path).map_err(|err| {
            format!(
                "Granted path is no longer accessible: {} ({})",
                self.identity_path.display(),
                err
            )
        })?;
        if &now != expected {
            return Err(format!(
                "Granted path now resolves elsewhere: {}",
                self.path.display()
            ));
        }
        Ok(())
    }

    /// Reject a symbolic link or Windows reparse point at the granted path.
    /// Dialog picks resolve to the selected item; a link that replaced it
    /// afterwards is not the item the user chose.
    pub(crate) fn reject_symlink(&self) -> Result<(), String> {
        let metadata = match self.path.symlink_metadata() {
            Ok(metadata) => metadata,
            // A missing final component has no link to reject. Every other
            // metadata failure is treated as unsafe rather than "not a link".
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => {
                return Err(format!(
                    "Cannot inspect granted path '{}': {}",
                    self.path.display(),
                    err
                ));
            }
        };
        if metadata_is_link_or_reparse(&metadata) {
            return Err(format!(
                "Refusing to use a symbolic link or reparse point for the granted path: {}",
                self.path.display()
            ));
        }
        Ok(())
    }
}

/// True for a symbolic link or, on Windows, a reparse point of any kind.
pub(crate) fn metadata_is_link_or_reparse(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn grant_identity(path: &Path) -> (PathBuf, Option<PathBuf>) {
    match std::fs::canonicalize(path) {
        Ok(identity) => (path.to_path_buf(), Some(identity)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let Some(parent) = path.parent() else {
                return (path.to_path_buf(), None);
            };
            (parent.to_path_buf(), std::fs::canonicalize(parent).ok())
        }
        // An unreadable canonical identity is not replaced with a weaker one.
        Err(_) => (path.to_path_buf(), None),
    }
}

fn grants() -> &'static Mutex<HashMap<String, Grant>> {
    static GRANTS: OnceLock<Mutex<HashMap<String, Grant>>> = OnceLock::new();
    GRANTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pending_drops() -> &'static Mutex<VecDeque<PathBuf>> {
    static DROPS: OnceLock<Mutex<VecDeque<PathBuf>>> = OnceLock::new();
    DROPS.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn mint_token() -> String {
    let mut bytes = [0u8; TOKEN_BYTES];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{:02x}", byte)).collect()
}

fn insert_grant(
    purpose: GrantPurpose,
    path: &Path,
    is_dir: bool,
    expected_len: Option<u64>,
    ttl: Duration,
) -> String {
    let token = mint_token();
    // Normalize once at mint so later equality checks do not trip over
    // Windows extended prefixes or a relative form the callback returned.
    let normalized = PathBuf::from(crate::files::absolute_path_string_no_follow(path));
    let (identity_path, canonical_identity) = grant_identity(&normalized);
    let grant = Grant {
        path: normalized,
        purpose,
        is_dir,
        expected_len,
        canonical_identity,
        identity_path,
        expires_at: Instant::now() + ttl,
    };
    if let Ok(mut table) = grants().lock() {
        table.insert(token.clone(), grant);
        // Expired entries are never spendable, but drop them now and then so
        // a long session does not grow the table without bound. A sweep per
        // insert made a large folder scan quadratic under this lock.
        let now = Instant::now();
        if let Ok(mut last_sweep) = last_grant_sweep().lock() {
            if sweep_due(*last_sweep, now) {
                table.retain(|_, entry| entry.expires_at > now);
                *last_sweep = Some(now);
            }
        }
    }
    token
}

/// When the last expired-grant sweep ran. Only taken while the grant table
/// lock is held, so it adds no lock-order edge of its own.
fn last_grant_sweep() -> &'static Mutex<Option<Instant>> {
    static LAST_SWEEP: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    LAST_SWEEP.get_or_init(|| Mutex::new(None))
}

fn sweep_due(last_sweep: Option<Instant>, now: Instant) -> bool {
    last_sweep.is_none_or(|last| now.saturating_duration_since(last) >= GRANT_SWEEP_INTERVAL)
}

/// Mint a grant for a path the user chose in a native dialog.
pub(crate) fn mint(
    purpose: GrantPurpose,
    path: &Path,
    is_dir: bool,
    expected_len: Option<u64>,
) -> String {
    insert_grant(purpose, path, is_dir, expected_len, GRANT_TTL)
}

fn validate_token_shape(token: &str) -> Result<&str, String> {
    let token = token.trim();
    if token.len() != TOKEN_HEX_LEN || !token.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("A local path grant is required; choose the path again.".to_string());
    }
    Ok(token)
}

/// True when a renderer-supplied file name is a single safe path component.
pub(crate) fn is_valid_child_name(name: &str) -> bool {
    validate_child_name(name).is_ok()
}

/// Spend a grant for one operation. The token is reusable for further uses of
/// the same capability until it expires or the process exits.
pub(crate) fn authorize(token: &str, use_: GrantUse) -> Result<GrantedPath, String> {
    let token = validate_token_shape(token)?;
    let mut table = grants()
        .lock()
        .map_err(|_| "Local path grants are unavailable".to_string())?;
    let Some(grant) = table.get(token).cloned() else {
        return Err("That local path grant is no longer valid; choose the path again.".to_string());
    };
    if Instant::now() >= grant.expires_at {
        table.remove(token);
        return Err("That local path grant expired; choose the path again.".to_string());
    }
    if !grant.purpose.allows(use_) {
        return Err(format!(
            "A {} grant cannot be used for this operation; choose the path again.",
            grant.purpose.label()
        ));
    }
    let granted = GrantedPath {
        path: grant.path,
        is_dir: grant.is_dir,
        expected_len: grant.expected_len,
        canonical_identity: grant.canonical_identity,
        identity_path: grant.identity_path,
    };
    granted.verify_identity()?;
    Ok(granted)
}

/// Reject a renderer-supplied child name.
///
/// The webview computes download file names from S3 keys, but a compromised
/// webview can send anything. Only a single normal path component is allowed,
/// so the result always stays directly inside the granted directory.
fn validate_child_name(name: &str) -> Result<&str, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("A file name is required for this grant.".to_string());
    }
    if trimmed.contains('\0') || trimmed.contains('/') || trimmed.contains('\\') {
        return Err(format!(
            "File name must not contain path separators: {}",
            trimmed
        ));
    }
    if matches!(trimmed, "." | "..") {
        return Err(format!("File name is not allowed: {}", trimmed));
    }
    let mut components = Path::new(trimmed).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => {
            // Enforce Windows-portable rules on every host so a download
            // name cannot become an unopenable device name, trailing-dot
            // alias, or ADS path if the folder is later used from Windows.
            crate::validate_portable_child_name(trimmed)?;
            Ok(trimmed)
        }
        _ => Err(format!(
            "File name must be a single relative component: {}",
            trimmed
        )),
    }
}

/// Resolve a grant, optionally joining one renderer-supplied child name.
///
/// Naming a child is only valid when the grant is a directory; a file grant is
/// spent exactly on the file the user picked.
pub(crate) fn resolve(
    token: &str,
    use_: GrantUse,
    name: Option<&str>,
) -> Result<GrantedPath, String> {
    let granted = authorize(token, use_)?;
    let Some(name) = name.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(granted);
    };
    if !granted.is_dir {
        return Err(
            "The granted path is a file, so it cannot take a child name; choose the path again."
                .to_string(),
        );
    }
    let child = validate_child_name(name)?;
    let resolved = GrantedPath {
        path: granted.path.join(child),
        is_dir: false,
        expected_len: None,
        canonical_identity: granted.canonical_identity,
        // Keep the directory identity: a child path may not exist yet, but a
        // swapped parent still has to be caught before it is used.
        identity_path: granted.identity_path,
    };
    resolved.verify_identity()?;
    Ok(resolved)
}

/// An upload source opened from the validated grant.
///
/// The handle, not the path string, is the authority from this point on: a
/// rename or symlink swap after this call cannot redirect the bytes that are
/// hashed and streamed.
#[derive(Debug)]
pub(crate) struct OpenedUploadSource {
    pub file: File,
    pub size: u64,
}

/// `O_NOFOLLOW` for this Unix target, from libc. Every no-follow open in the
/// crate uses this one helper: a hardcoded value is wrong on some targets
/// (Linux ARM64 uses 0x8000, not the x86_64 0x20000) and then the open
/// silently follows a final-component symlink.
#[cfg(unix)]
pub(crate) fn no_follow_open_flag() -> i32 {
    libc::O_NOFOLLOW
}

#[cfg(unix)]
fn open_upload_source_no_follow(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;

    OpenOptions::new()
        .read(true)
        .custom_flags(no_follow_open_flag() | libc::O_NONBLOCK)
        .open(path)
}

#[cfg(windows)]
fn open_upload_source_no_follow(path: &Path) -> std::io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;

    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(not(any(unix, windows)))]
fn open_upload_source_no_follow(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().read(true).open(path)
}

#[cfg(unix)]
fn same_file_handle(handle: &Metadata, path: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    handle.dev() == path.dev() && handle.ino() == path.ino()
}

#[cfg(not(unix))]
fn same_file_handle(handle: &Metadata, path: &Metadata) -> bool {
    // Windows stable file ids need a separate handle query; the canonical
    // identity check below still pins the path. Windows remains the manual
    // residual for handle-level identity.
    handle.len() == path.len()
}

/// Re-check an `upload-file` grant immediately before the bytes are read.
///
/// The picker resolved the file once; this second look catches a file that was
/// replaced by a symbolic link, became unreadable, or changed size while the
/// transfer sat in the queue. The returned handle is the one the upload must
/// stream: reopening the path here would reintroduce the swap window.
pub(crate) fn revalidate_upload_source(token: &str) -> Result<OpenedUploadSource, String> {
    let granted = authorize(token, GrantUse::ReadUploadFile)?;
    // Reject a link/reparse point on the final component before opening it.
    granted.reject_symlink()?;
    let file = open_upload_source_no_follow(&granted.path).map_err(|err| {
        format!(
            "Local file is no longer readable: {} ({})",
            granted.path.display(),
            err
        )
    })?;
    let handle_metadata = file.metadata().map_err(|err| {
        format!(
            "Cannot inspect upload source '{}': {}",
            granted.path.display(),
            err
        )
    })?;
    if !handle_metadata.is_file() {
        return Err(format!(
            "Granted upload path is not a file: {}",
            granted.path.display()
        ));
    }
    let current = std::fs::metadata(&granted.path).map_err(|err| {
        format!(
            "Local file is no longer accessible: {} ({})",
            granted.path.display(),
            err
        )
    })?;
    if !current.is_file() || !same_file_handle(&handle_metadata, &current) {
        return Err(format!(
            "Granted upload path changed before it could be read: {}",
            granted.path.display()
        ));
    }
    if handle_metadata.len() != current.len() {
        return Err(format!(
            "Granted upload path changed before it could be read: {}",
            granted.path.display()
        ));
    }
    if let Some(expected) = granted.expected_len {
        if handle_metadata.len() != expected {
            return Err(format!(
                "Local file changed since it was selected (expected {} bytes, found {}); re-select the file.",
                expected,
                handle_metadata.len()
            ));
        }
    }
    let current_path = crate::files::absolute_path_string_no_follow(&granted.path);
    if current_path != granted.path.to_string_lossy() {
        return Err(format!(
            "Granted upload path now resolves elsewhere: {}",
            granted.path.display()
        ));
    }
    granted.verify_identity()?;
    Ok(OpenedUploadSource {
        file,
        size: handle_metadata.len(),
    })
}

/// Remember paths delivered by the operating system's drag-drop event.
///
/// The renderer never supplies these paths: the window event carries the OS
/// payload, and the webview can only ask to spend whatever the last native
/// drop handed over.
pub(crate) fn record_native_drop(paths: Vec<PathBuf>) {
    let Ok(mut queue) = pending_drops().lock() else {
        return;
    };
    for path in paths {
        if queue.len() >= MAX_PENDING_DROP_PATHS {
            break;
        }
        if !path.is_absolute() {
            continue;
        }
        queue.push_back(path);
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DroppedPathGrant {
    pub token: String,
    pub path: String,
    pub name: String,
    pub is_dir: bool,
}

/// Whether a dropped entry may become a grant. A symbolic link or Windows
/// reparse point never may: the grant would name the link, not the item the
/// user dropped (L-04).
fn drop_entry_is_grantable(metadata: &Metadata) -> bool {
    !metadata_is_link_or_reparse(metadata)
}

/// Take the paths of the most recent native drop as freshly minted grants.
pub(crate) fn take_native_drop_grants() -> Vec<DroppedPathGrant> {
    let mut queue = match pending_drops().lock() {
        Ok(queue) => queue,
        Err(_) => return Vec::new(),
    };
    let mut out = Vec::new();
    while let Some(path) = queue.pop_front() {
        let Ok(metadata) = path.symlink_metadata() else {
            continue;
        };
        if !drop_entry_is_grantable(&metadata) {
            continue;
        }
        let is_dir = metadata.is_dir();
        if !is_dir && !metadata.is_file() {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_string();
        if name.is_empty() {
            continue;
        }
        let purpose = if is_dir {
            GrantPurpose::UploadRoot
        } else {
            GrantPurpose::UploadFile
        };
        let expected_len = if is_dir { None } else { Some(metadata.len()) };
        let token = mint(purpose, &path, is_dir, expected_len);
        out.push(DroppedPathGrant {
            token,
            path: crate::files::absolute_path_string_no_follow(&path),
            name,
            is_dir,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn scratch_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "s3-sidekick-path-authority-{}-{}-{}",
            label,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn tokens_are_unguessable_and_not_reused() {
        let dir = scratch_dir("tokens");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"a").unwrap();
        let first = mint(GrantPurpose::UploadFile, &file, false, Some(1));
        let second = mint(GrantPurpose::UploadFile, &file, false, Some(1));
        assert_eq!(first.len(), TOKEN_HEX_LEN);
        assert_ne!(first, second);
        assert!(first.chars().all(|c| c.is_ascii_hexdigit()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_grant_is_spendable_only_for_its_purpose() {
        let dir = scratch_dir("purpose");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"a").unwrap();
        let token = mint(GrantPurpose::UploadFile, &file, false, Some(1));
        assert!(authorize(&token, GrantUse::ReadUploadFile).is_ok());
        assert!(authorize(&token, GrantUse::Reveal).is_ok());
        for denied in [
            GrantUse::ScanUploadRoot,
            GrantUse::WriteDownload,
            GrantUse::ExportText,
            GrantUse::QueryPath,
        ] {
            let err = authorize(&token, denied).expect_err("purpose must bind the grant");
            assert!(err.contains("cannot be used"), "unexpected error: {}", err);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unknown_or_malformed_token_is_rejected() {
        for token in ["", "abc", &"z".repeat(TOKEN_HEX_LEN)] {
            assert!(authorize(token, GrantUse::QueryPath).is_err());
        }
        assert!(authorize(&"0".repeat(TOKEN_HEX_LEN), GrantUse::QueryPath)
            .expect_err("random token must not authorize")
            .contains("no longer valid"));
    }

    /// A 20,000-file folder scan mints 20,000 grants that live 12 hours. A
    /// full-table sweep on every insert made each mint walk the whole table
    /// while holding the lock running uploads need, so sweeps are rate-limited.
    #[test]
    fn expired_grant_sweeps_run_at_most_once_per_interval() {
        let base = Instant::now();
        assert!(sweep_due(None, base));
        assert!(!sweep_due(Some(base), base));
        assert!(!sweep_due(
            Some(base),
            base + GRANT_SWEEP_INTERVAL - Duration::from_millis(1)
        ));
        assert!(sweep_due(Some(base), base + GRANT_SWEEP_INTERVAL));
    }

    #[test]
    fn an_expired_grant_is_rejected_and_forgotten() {
        let dir = scratch_dir("expiry");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"a").unwrap();
        let token = insert_grant(
            GrantPurpose::UploadFile,
            &file,
            false,
            Some(1),
            Duration::from_millis(1),
        );
        std::thread::sleep(Duration::from_millis(5));
        // Another test's mint may sweep the expired entry between the sleep
        // and this call, so both "expired" and "no longer valid" are correct
        // refusals; what matters is that it cannot authorize.
        let err = authorize(&token, GrantUse::ReadUploadFile)
            .expect_err("expired grant must not authorize");
        assert!(err.contains("grant"), "unexpected error: {}", err);
        assert!(!grants().lock().unwrap().contains_key(&token));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn child_names_cannot_escape_the_granted_directory() {
        for name in ["../escape", "/etc/passwd", "a/b", "a\\b", "..", ".", ""] {
            assert!(
                validate_child_name(name).is_err(),
                "name must be rejected: {:?}",
                name
            );
        }
        assert_eq!(validate_child_name("photo 1.png").unwrap(), "photo 1.png");
    }

    #[test]
    fn child_names_are_windows_portable_on_every_host() {
        // A download saved on macOS/Linux must still open from Windows (M10).
        for name in ["CON.txt", "lpt9", "report.", "a:b.txt", "a?.txt"] {
            assert!(
                validate_child_name(name).is_err(),
                "non-portable name must be rejected: {:?}",
                name
            );
        }
        // The boundary trims surrounding whitespace before validating, so a
        // trailing space is normalized away rather than saved verbatim.
        assert_eq!(validate_child_name("report ").unwrap(), "report");
        assert_eq!(validate_child_name("report.txt").unwrap(), "report.txt");
    }

    #[test]
    fn a_directory_grant_joins_one_child_but_a_file_grant_does_not() {
        let dir = scratch_dir("join");
        let dir_token = mint(GrantPurpose::DownloadDestination, &dir, true, None);
        let resolved = resolve(&dir_token, GrantUse::WriteDownload, Some("out.bin")).unwrap();
        assert_eq!(resolved.path, dir.join("out.bin"));
        assert!(!resolved.is_dir);

        let file = dir.join("picked.bin");
        let file_token = mint(GrantPurpose::DownloadDestination, &file, false, None);
        assert!(resolve(&file_token, GrantUse::WriteDownload, Some("other.bin")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_swapped_parent_directory_invalidates_a_grant() {
        let base = scratch_dir("swap-parent");
        let parent = base.join("picked");
        let outside = base.join("outside");
        std::fs::create_dir_all(&parent).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let file = parent.join("a.txt");
        std::fs::write(&file, b"original").unwrap();
        std::fs::write(outside.join("a.txt"), b"outside").unwrap();
        let token = mint(GrantPurpose::UploadFile, &file, false, Some(8));

        std::fs::rename(&parent, base.join("picked-old")).unwrap();
        std::os::unix::fs::symlink(&outside, &parent).unwrap();

        let err = authorize(&token, GrantUse::ReadUploadFile)
            .expect_err("a re-pointed parent must invalidate the grant");
        assert!(
            err.contains("resolves elsewhere") || err.contains("no longer accessible"),
            "unexpected error: {}",
            err
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_joined_child_keeps_the_directory_identity() {
        let dir = scratch_dir("child-identity");
        let token = mint(GrantPurpose::DownloadDestination, &dir, true, None);
        let resolved = resolve(&token, GrantUse::WriteDownload, Some("out.bin")).unwrap();
        assert_eq!(resolved.identity_path, dir);
        assert!(resolved.canonical_identity.is_some());
        assert_eq!(
            resolved.canonical_identity,
            std::fs::canonicalize(&dir).ok()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_joined_child_rejects_a_swapped_root_directory() {
        let base = scratch_dir("child-swap");
        let root = base.join("root");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let token = mint(GrantPurpose::DownloadDestination, &root, true, None);

        std::fs::rename(&root, base.join("root-old")).unwrap();
        std::os::unix::fs::symlink(&outside, &root).unwrap();

        let err = resolve(&token, GrantUse::WriteDownload, Some("out.bin"))
            .expect_err("a joined child must verify the root identity");
        assert!(
            err.contains("resolves elsewhere") || err.contains("no longer accessible"),
            "unexpected error: {}",
            err
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn upload_revalidation_returns_the_checked_handle() {
        use std::io::Read;

        let dir = scratch_dir("opened-handle");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"original").unwrap();
        let token = mint(GrantPurpose::UploadFile, &file, false, Some(8));
        let mut source = revalidate_upload_source(&token).unwrap();

        // Replace the path after validation. The returned handle must still
        // read the bytes that were checked, not the replacement file.
        std::fs::rename(&file, dir.join("old.txt")).unwrap();
        std::fs::write(&file, b"replaced").unwrap();
        let mut bytes = Vec::new();
        source.file.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"original");
        assert_eq!(source.size, 8);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn upload_revalidation_rejects_a_final_symlink() {
        let dir = scratch_dir("upload-link");
        let target = dir.join("target.txt");
        std::fs::write(&target, b"target").unwrap();
        let link = dir.join("link.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let token = mint(GrantPurpose::UploadFile, &link, false, Some(6));
        let err = revalidate_upload_source(&token)
            .expect_err("a final symlink must be rejected before reading");
        assert!(
            err.contains("symbolic link") || err.contains("reparse point"),
            "unexpected error: {}",
            err
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn native_drop_grants_are_minted_once_per_path() {
        let dir = scratch_dir("drop");
        let file = dir.join("dropped.txt");
        let mut handle = std::fs::File::create(&file).unwrap();
        handle.write_all(b"drop").unwrap();
        drop(handle);
        record_native_drop(vec![file.clone()]);
        let first = take_native_drop_grants();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].name, "dropped.txt");
        assert!(!first[0].is_dir);
        assert!(authorize(&first[0].token, GrantUse::ReadUploadFile).is_ok());
        assert!(take_native_drop_grants().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn no_follow_open_flag_is_the_libc_value_for_this_target() {
        assert_eq!(no_follow_open_flag(), libc::O_NOFOLLOW);
    }

    #[cfg(unix)]
    #[test]
    fn upload_source_open_refuses_a_final_symlink() {
        let dir = scratch_dir("open-symlink");
        let target = dir.join("target.txt");
        std::fs::write(&target, b"target").unwrap();
        let link = dir.join("link.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(
            open_upload_source_no_follow(&link).is_err(),
            "the no-follow open must refuse a final symlink"
        );
        assert!(open_upload_source_no_follow(&target).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_dropped_symlink_is_never_granted() {
        let dir = scratch_dir("drop-symlink");
        let target = dir.join("target.txt");
        std::fs::write(&target, b"t").unwrap();
        let link = dir.join("link.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let link_meta = link.symlink_metadata().unwrap();
        assert!(!drop_entry_is_grantable(&link_meta));
        let target_meta = target.symlink_metadata().unwrap();
        assert!(drop_entry_is_grantable(&target_meta));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn upload_source_open_does_not_block_on_a_fifo() {
        let dir = scratch_dir("fifo-upload");
        let fifo = dir.join("pipe.txt");
        let made = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("run mkfifo");
        assert!(made.success(), "mkfifo must create the fixture");
        let token = mint(GrantPurpose::UploadFile, &fifo, false, Some(0));
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(revalidate_upload_source(&token).is_err());
        });
        let refused = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("revalidating a FIFO upload source must not block");
        assert!(refused);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
