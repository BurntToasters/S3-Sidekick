//! Sequential and parallel (resumable) downloads.

use super::*;

/// How a download pins the generation its HEAD observed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DownloadPin<'a> {
    /// An immutable version ID pins the bytes on its own.
    Version(&'a str),
    /// A conditional read on the observed ETag (unversioned or mutable objects).
    Etag(&'a str),
}

impl<'a> DownloadPin<'a> {
    /// The immutable version a request must name, if any.
    fn version(self) -> Option<&'a str> {
        match self {
            DownloadPin::Version(version_id) => Some(version_id),
            DownloadPin::Etag(_) => None,
        }
    }
}

/// The pin for a download, or `None` when no immutable generation is known.
/// A literal `null` version is mutable on a versioning-suspended bucket, so it
/// never pins on its own: the ETag must (M-01).
fn download_pin<'a>(etag: &'a str, version_id: Option<&'a str>) -> Option<DownloadPin<'a>> {
    if let Some(version_id) = immutable_version_id(version_id) {
        Some(DownloadPin::Version(version_id))
    } else if !etag.is_empty() {
        Some(DownloadPin::Etag(etag))
    } else {
        None
    }
}

/// Resolve and validate the user-granted destination. Grant lookup, path checks
/// and the write-target check touch disk and shared state, so they run off the
/// Tokio workers (M-14).
async fn prepare_download_destination(
    app: &tauri::AppHandle,
    destination_token: &str,
    destination_name: Option<&str>,
    overwrite: bool,
) -> Result<PathBuf, String> {
    let app = app.clone();
    let token = destination_token.to_owned();
    let name = destination_name.map(str::to_owned);
    crate::security::run_blocking(move || {
        let destination_path = crate::resolve_download_destination(&token, name.as_deref())?;
        if overwrite {
            validate_destination_path_allow_overwrite_parsed(&destination_path)?;
        } else {
            validate_destination_path_parsed(&destination_path)?;
        }
        crate::validate_user_write_target(&app, &destination_path)?;
        Ok(destination_path)
    })
    .await
}

#[tauri::command]
pub(crate) async fn download_object(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    key: String,
    destination_token: String,
    destination_name: Option<String>,
    transfer_id: u32,
    overwrite: bool,
    attempt: Option<u32>,
    checksum_verification: Option<bool>,
) -> Result<u64, String> {
    // Register before waiting for the storage gate so a pause or cancel
    // sent during the wait reaches this transfer instead of being dropped.
    let client = require_client(&state, &connection_id, Some(transfer_id))?;
    let _storage_guard = acquire_transfer_storage_cancellable(&client.token()).await?;
    validate_bucket_name(&bucket)?;
    validate_readable_key(&key, "Object key")?;
    // The destination is the file the user picked in a native save dialog, or
    // one backend-validated file name inside the folder they picked. The
    // webview never supplies an absolute destination path.
    let destination_path = prepare_download_destination(
        &app,
        &destination_token,
        destination_name.as_deref(),
        overwrite,
    )
    .await?;
    // The scratch path is derived here rather than accepted from the caller.
    // Accepting it meant any script in the webview could name an arbitrary
    // existing file and have the backend truncate and overwrite it.
    let temp_path = crate::download_temp_path(&destination_path);
    if temp_path == destination_path {
        return Err("Temp path must be different from destination".to_string());
    }
    let cancel = client.token();
    let _temp_guard = claim_download_temp_async(&temp_path, &destination_path).await?;
    let parent_identity = _temp_guard.parent_identity();
    let download_lease_nonce =
        issue_download_lease_async(&app, &destination_path, &temp_path).await?;
    // Every exit after the lease is issued runs through this block, so the
    // lease is released once on success and on every early return (L-07b).
    let outcome: Result<u64, String> = async {
    if tokio::fs::try_exists(&temp_path).await.unwrap_or(false) {
        clear_download_scratch_async(&temp_path).await?;
    }
    let attempt = normalize_attempt(attempt);
    let started_at = Instant::now();
    let checksum_enabled = checksum_verification.unwrap_or(false);

    if client.is_cancelled() {
        return Err(cancelled_error());
    }

    let head_request = client.head_object().bucket(&bucket).key(&key).send();
    let generation_head = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = head_request => {
            result.map_err(|e| {
                structured_transfer_sdk_error(
                    "Failed to read object metadata",
                    &e,
                    "download_head",
                    true,
                )
            })?
        }
    };
    let object_etag = generation_head
        .e_tag()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
        .to_string();
    let object_version_id = generation_head
        .version_id()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    // An immutable version ID pins the bytes even when a provider omits ETag
    // (some S3-compatible gateways do). Without either, a sequential read has
    // no generation identity to verify before publication (M6). A mutable
    // `null` version does not count as a pin (M-01).
    let Some(pin) = download_pin(&object_etag, object_version_id.as_deref()) else {
        return Err(encode_transfer_error(
            "generation_unavailable",
            false,
            None,
            "Sequential download is unsafe because the provider returned neither an ETag nor an immutable version ID."
                .to_string(),
        ));
    };
    let expected_checksum = if checksum_enabled {
        Some(expected_download_checksum(&client, &bucket, &key, &generation_head, &cancel).await?)
    } else {
        None
    };
    let expected_object_bytes = sanitized_content_length(generation_head.content_length());

    let download_request = client.get_object().bucket(&bucket).key(&key);
    let download_request = match pin {
        DownloadPin::Version(version_id) => download_request.version_id(version_id),
        DownloadPin::Etag(etag) => download_request.if_match(etag),
    };
    let download_request = download_request
        .customize()
        .config_override(body_attempt_timeout_override(expected_object_bytes))
        .send();
    let output = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = download_request => {
            result.map_err(|e| {
                structured_transfer_sdk_error("Failed to download", &e, "download", true)
            })?
        }
    };

    let total_bytes = sanitized_content_length(output.content_length());
    emit_transfer_progress(
        &app,
        "download-progress",
        transfer_id,
        0,
        total_bytes,
        attempt,
        "running",
        started_at,
        None,
        None,
        None,
        Some(false),
    );

    // Stream into the scratch file in a scope that owns the handle, so every
    // failure path closes the file *before* the caller tries to unlink it.
    // Removing a file that is still open fails outright on Windows, and the
    // previous code discarded that failure, orphaning the scratch file.
    let stream_result = stream_body_to_temp(
        &app,
        output,
        &temp_path,
        transfer_id,
        attempt,
        total_bytes,
        started_at,
        &cancel,
    )
    .await;

    let written = match stream_result {
        Ok(written) => written,
        Err(err) => {
            remove_download_scratch(&temp_path).await;
            return Err(err);
        }
    };

    if total_bytes > 0 && written != total_bytes {
        remove_download_scratch(&temp_path).await;
        return Err(format!(
            "Downloaded byte count mismatch. Expected {}, wrote {}.",
            total_bytes, written
        ));
    }

    if let Some(expected) = expected_checksum.as_ref() {
        if let Err(err) = verify_file_checksum(&temp_path, expected, &cancel).await {
            remove_download_scratch(&temp_path).await;
            return Err(err);
        }
    }

    if let Err(err) = sync_completed_download_file(&temp_path).await {
        remove_download_scratch(&temp_path).await;
        return Err(err);
    }
    let still_current = match current_identity_matches(
        &client,
        &bucket,
        &key,
        &object_etag,
        None,
        pin.version(),
        None,
        &cancel,
    )
    .await
    {
        Ok(result) => result,
        Err(err) => {
            remove_download_scratch(&temp_path).await;
            return Err(err);
        }
    };
    if still_current != Some(true) {
        remove_download_scratch(&temp_path).await;
        return Err(encode_transfer_error(
            "stale_object",
            false,
            None,
            format!(
                "'{}' changed while it was being downloaded, so stale bytes were not published over '{}'.",
                key,
                destination_path.display()
            ),
        ));
    }

    let scratch_identity = match open_download_scratch_async(&temp_path, false, None).await {
        Ok((_, identity)) => identity,
        Err(err) => {
            remove_download_scratch(&temp_path).await;
            return Err(err);
        }
    };
    if let Err(err) = publish_verified_download_file(
        &temp_path,
        &scratch_identity,
        &destination_path,
        overwrite,
        false,
        parent_identity,
    )
    .await
    {
        // A non-checkpointed sequential download has nothing to resume, so a
        // failed publication must not strand a full-size scratch file or its
        // lease beside the destination.
        remove_download_scratch(&temp_path).await;
        return Err(err);
    }

    emit_transfer_progress(
        &app,
        "download-progress",
        transfer_id,
        written,
        written,
        attempt,
        "verifying",
        started_at,
        None,
        None,
        None,
        Some(false),
    );

    Ok(written)
    }
    .await;
    release_download_lease_async(&app, &destination_path, &download_lease_nonce).await;
    outcome
}

/// Copy a response body into `temp_path`, returning the byte count.
///
/// Owns the file handle for its whole lifetime so the handle is always closed by
/// the time this returns, whether it succeeds or fails.
pub(super) async fn stream_body_to_temp(
    app: &tauri::AppHandle,
    output: aws_sdk_s3::operation::get_object::GetObjectOutput,
    temp_path: &Path,
    transfer_id: u32,
    attempt: u32,
    total_bytes: u64,
    started_at: Instant,
    cancel: &CancelToken,
) -> Result<u64, String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let mut reader = output.body.into_async_read();
    let mut options = tokio::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options
        .open(temp_path)
        .await
        .map_err(|e| format!("Failed to create temp file: {}", e))?;

    let mut written = 0u64;
    let mut last_emitted = 0u64;
    let mut last_emitted_at = Instant::now();
    let mut buf = [0u8; 64 * 1024];
    const PROGRESS_INTERVAL: u64 = 256 * 1024;
    // Bandwidth-proportional events would flood the IPC bridge on fast links;
    // keep byte granularity but never emit more than ten times a second. The
    // caller emits the terminal update after this returns.
    const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(100);
    // A body read that yields nothing for this long is a stalled endpoint, not
    // a slow transfer: fail retryably instead of hanging the transfer forever.
    const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

    loop {
        if cancel.is_cancelled() {
            return Err(cancelled_error());
        }

        let count = tokio::select! {
            _ = cancel.cancelled() => return Err(cancelled_error()),
            result = tokio::time::timeout(BODY_IDLE_TIMEOUT, reader.read(&mut buf)) => {
                match result {
                    Ok(read_result) => read_result
                        .map_err(|e| format!("Failed to read body: {}", e))?,
                    Err(_) => {
                        return Err(encode_transfer_error(
                            "stalled",
                            true,
                            None,
                            format!(
                                "Download stalled: no data received for {} seconds.",
                                BODY_IDLE_TIMEOUT.as_secs()
                            ),
                        ));
                    }
                }
            }
        };
        if count == 0 {
            break;
        }

        tokio::select! {
            _ = cancel.cancelled() => return Err(cancelled_error()),
            result = file.write_all(&buf[..count]) => {
                result.map_err(|e| format!("Failed to write temp file: {}", e))?;
            }
        }
        written += count as u64;

        if written - last_emitted >= PROGRESS_INTERVAL
            && last_emitted_at.elapsed() >= PROGRESS_MIN_INTERVAL
        {
            emit_transfer_progress(
                app,
                "download-progress",
                transfer_id,
                written,
                total_bytes,
                attempt,
                "running",
                started_at,
                None,
                None,
                None,
                Some(false),
            );
            last_emitted = written;
            last_emitted_at = Instant::now();
        }
    }

    file.flush()
        .await
        .map_err(|e| format!("Failed to flush temp file: {}", e))?;
    file.sync_all()
        .await
        .map_err(|e| format!("Failed to sync temp file: {}", e))?;

    Ok(written)
}

/// Publish a completed download over its destination.
///
/// `std::fs::rename` replaces an existing destination atomically on every
/// platform this app targets — on Windows it maps to `MoveFileExW` /
/// `SetFileInformationByHandle`, which replace rather than fail. The previous
/// implementation moved the destination aside to a backup first and only then
/// renamed the scratch file into place. That extra step bought nothing and
/// created a window in which the destination did not exist at all: losing the
/// process in between left the user with no file at the destination and an
/// opaque `.download-backup.<pid>.<n>.tmp` beside it that nothing would ever
/// clean up (the startup sweep only covers the app data directory).
pub(super) async fn sync_completed_download_file(temp_path: &Path) -> Result<(), String> {
    // Async open + sync: the scratch file can be gigabytes and sync_all
    // flushes real bytes, so this must never park a Tokio worker thread.
    // Windows FlushFileBuffers requires GENERIC_WRITE; a read-only handle
    // returns ERROR_ACCESS_DENIED, so open with write as well.
    let file = tokio::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(temp_path)
        .await
        .map_err(|e| format!("Failed to sync completed download: {}", e))?;
    file.sync_all()
        .await
        .map_err(|e| format!("Failed to sync completed download: {}", e))
}

/// File identity for the scratch inode trusted by one parallel download.
/// Workers reopen the pathname independently so each has its own seek cursor,
/// but they must all resolve to this original file.
#[cfg(unix)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct DownloadScratchIdentity {
    device: u64,
    inode: u64,
}

#[cfg(windows)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct DownloadScratchIdentity {
    volume: u32,
    file_index: u64,
}

#[cfg(not(any(unix, windows)))]
#[derive(Clone, Debug, PartialEq, Eq)]
struct DownloadScratchIdentity;

fn download_scratch_identity(file: &std::fs::File) -> std::io::Result<DownloadScratchIdentity> {
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "download scratch is not a regular file",
        ));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(DownloadScratchIdentity {
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };

        if metadata.file_attributes() & 0x0000_0400 != 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "download scratch is a Windows reparse point",
            ));
        }
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }.map_err(
            |error| {
                std::io::Error::other(format!(
                    "download scratch identity lookup failed: {}",
                    error
                ))
            },
        )?;
        if info.dwFileAttributes & 0x0000_0400 != 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "download scratch is a Windows reparse point",
            ));
        }
        let file_index = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
        if info.dwVolumeSerialNumber == 0 || file_index == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "download scratch stable file identity is unavailable",
            ));
        }
        Ok(DownloadScratchIdentity {
            volume: info.dwVolumeSerialNumber,
            file_index,
        })
    }

    #[cfg(not(any(unix, windows)))]
    {
        let _ = metadata;
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "download scratch identity is unsupported on this platform",
        ))
    }
}

/// Serialize the inode/device identity into checkpoint-safe integers.
#[cfg(unix)]
fn download_scratch_stamp(identity: &DownloadScratchIdentity) -> (Option<u64>, Option<u64>) {
    (Some(identity.device), Some(identity.inode))
}

#[cfg(windows)]
fn download_scratch_stamp(identity: &DownloadScratchIdentity) -> (Option<u64>, Option<u64>) {
    (Some(identity.volume as u64), Some(identity.file_index))
}

#[cfg(not(any(unix, windows)))]
fn download_scratch_stamp(_identity: &DownloadScratchIdentity) -> (Option<u64>, Option<u64>) {
    (None, None)
}

/// Recomputed digest of one completed scratch range. A checkpoint is trusted
/// only when every recorded range still hashes to what was written: file length
/// alone accepts a same-size replaced or preallocated scratch file.
async fn verify_download_part_digest(
    path: &Path,
    identity: &DownloadScratchIdentity,
    start: u64,
    end: u64,
    expected_hex: &str,
    cancel: &CancelToken,
) -> Result<(), String> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let (mut file, _) = open_download_scratch_async(path, false, Some(identity.clone())).await?;
    file.seek(std::io::SeekFrom::Start(start))
        .await
        .map_err(|error| format!("Failed to seek resumable scratch: {}", error))?;
    let mut remaining = end.saturating_sub(start) + 1;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    while remaining > 0 {
        let want = std::cmp::min(remaining, buffer.len() as u64) as usize;
        let count = tokio::select! {
            _ = cancel.cancelled() => return Err(cancelled_error()),
            result = file.read(&mut buffer[..want]) => {
                result.map_err(|error| format!("Failed to read resumable scratch: {}", error))?
            }
        };
        if count == 0 {
            return Err("Resumable scratch ended before a checkpointed part".to_string());
        }
        hasher.update(&buffer[..count]);
        remaining -= count as u64;
    }
    let actual = digest_to_hex(&hasher.finalize());
    if actual != expected_hex {
        return Err("Resumable scratch digest does not match its checkpoint".to_string());
    }
    Ok(())
}

fn open_download_scratch_file(
    path: &Path,
    create: bool,
    expected_identity: Option<&DownloadScratchIdentity>,
) -> std::io::Result<(std::fs::File, DownloadScratchIdentity)> {
    let mut options = std::fs::OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create(create)
        .truncate(false);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // libc supplies the O_NOFOLLOW value for this exact Unix target.
        options.custom_flags(crate::path_authority::no_follow_open_flag());
        options.mode(0o600);
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }

    #[cfg(not(any(unix, windows)))]
    return Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "no-follow download scratch opens are unsupported on this platform",
    ));

    let file = options.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // `mode` only applies on creation. Tighten a scratch file left by an
        // older build or created under a laxer umask as well.
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    // Reject a reparse point or non-regular file before anything path-based
    // runs. `harden_private_file` rewrites the DACL by path, so on Windows it
    // must never see a reparse target the open was supposed to refuse (M-09).
    let identity = download_scratch_identity(&file)?;
    if expected_identity.is_some_and(|expected| expected != &identity) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "download scratch file identity changed",
        ));
    }
    // Scratch may contain object bytes and can live on a shared volume. Set an
    // owner-only DACL where the filesystem supports one, but keep downloads
    // working on FAT/exFAT where ACLs are unavailable (best-effort, unlike the
    // fail-closed vault/checkpoint write in main.rs).
    if let Err(err) = crate::harden_private_file(path) {
        eprintln!(
            "Download scratch '{}' could not be restricted to its owner: {}",
            path.display(),
            err
        );
    }
    Ok((file, identity))
}

async fn open_download_scratch_async(
    path: &Path,
    create: bool,
    expected_identity: Option<DownloadScratchIdentity>,
) -> Result<(tokio::fs::File, DownloadScratchIdentity), String> {
    let path = path.to_path_buf();
    let (file, identity) = tokio::task::spawn_blocking(move || {
        open_download_scratch_file(&path, create, expected_identity.as_ref())
    })
    .await
    .map_err(|error| format!("Download scratch open task failed: {}", error))?
    .map_err(|error| {
        format!(
            "Failed to open download scratch without following links; scratch and checkpoint were retained: {}",
            error
        )
    })?;
    Ok((tokio::fs::File::from_std(file), identity))
}

async fn verify_download_scratch_checksum(
    path: &Path,
    identity: &DownloadScratchIdentity,
    expected: &ExpectedChecksum,
    cancel: &CancelToken,
) -> Result<(), String> {
    use tokio::io::AsyncReadExt;

    let (mut file, _) = open_download_scratch_async(path, false, Some(identity.clone())).await?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 256 * 1024];
    loop {
        if cancel.is_cancelled() {
            return Err(cancelled_error());
        }
        let count = tokio::select! {
            _ = cancel.cancelled() => return Err(cancelled_error()),
            result = file.read(&mut buffer) => {
                result.map_err(|error| format!("Failed to read verified download scratch: {}", error))?
            }
        };
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    let digest = hasher.finalize();
    match expected {
        ExpectedChecksum::Hex(hex) => {
            let actual = digest_to_hex(&digest);
            if actual != *hex {
                return Err(encode_transfer_error(
                    "checksum_mismatch",
                    false,
                    None,
                    format!(
                        "Checksum verification failed: expected {}, got {}.",
                        hex, actual
                    ),
                ));
            }
        }
        ExpectedChecksum::Base64(base64) => {
            let actual = digest_to_base64(&digest);
            if actual != *base64 {
                return Err(encode_transfer_error(
                    "checksum_mismatch",
                    false,
                    None,
                    "Checksum verification failed.".to_string(),
                ));
            }
        }
    }
    Ok(())
}

async fn sync_verified_download_scratch_file(
    temp_path: &Path,
    identity: &DownloadScratchIdentity,
) -> Result<(), String> {
    let (file, _) = open_download_scratch_async(temp_path, false, Some(identity.clone())).await?;
    file.sync_all()
        .await
        .map_err(|error| format!("Failed to sync verified download scratch: {}", error))
}

async fn publish_verified_download_file(
    temp_path: &Path,
    identity: &DownloadScratchIdentity,
    destination_path: &Path,
    overwrite: bool,
    keep_temp_on_failure: bool,
    parent_identity: crate::DestinationParentIdentity,
) -> Result<(), String> {
    let temp_path = temp_path.to_path_buf();
    let identity = identity.clone();
    let destination_path = destination_path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let (_validated_file, _) = open_download_scratch_file(&temp_path, false, Some(&identity))
            .map_err(|error| {
            format!(
                "Download scratch identity changed before publication: {}",
                error
            )
        })?;
        // Reject a destination parent swapped for a symlink since the
        // scratch claim pinned it. The rename below must never run against
        // a different directory than the user granted.
        crate::verify_destination_parent_identity(&destination_path, &parent_identity)?;
        crate::publish_download_temp_file(
            &temp_path,
            &destination_path,
            overwrite,
            keep_temp_on_failure,
        )
    })
    .await
    .map_err(|error| format!("Download finalize task failed: {}", error))?
    .map_err(|error| format!("Failed to finalize download: {}", error))
}

#[cfg(test)]
pub(super) async fn publish_completed_download_file(
    temp_path: &Path,
    destination_path: &Path,
    overwrite: bool,
    keep_temp_on_failure: bool,
) -> Result<(), String> {
    // publish_download_temp_file performs rename/hard_link/fsync — blocking
    // syscalls on potentially large files — so run it on the blocking pool
    // following the files.rs::list_local_files_recursive pattern. Tests run
    // without a scratch guard, so the parent identity is captured here.
    let temp_path = temp_path.to_path_buf();
    let destination_path = destination_path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let parent_identity = crate::destination_parent_identity(&destination_path)?;
        crate::verify_destination_parent_identity(&destination_path, &parent_identity)?;
        crate::publish_download_temp_file(
            &temp_path,
            &destination_path,
            overwrite,
            keep_temp_on_failure,
        )
    })
    .await
    .map_err(|err| format!("Download finalize task failed: {}", err))?
    .map_err(|err| format!("Failed to finalize download: {}", err))
}

/// Async wrappers for the remaining blocking scratch/lease filesystem work on
/// the download paths (canonicalize, create_dir_all, small-file read/remove).
/// Each is fast in isolation but must not run on a Tokio worker thread.
pub(super) async fn claim_download_temp_async(
    temp_path: &Path,
    destination: &Path,
) -> Result<crate::DownloadTempGuard, String> {
    let temp_path = temp_path.to_path_buf();
    let destination = destination.to_path_buf();
    tokio::task::spawn_blocking(move || crate::claim_download_temp(&temp_path, &destination))
        .await
        .map_err(|err| format!("Download scratch claim task failed: {}", err))?
}

pub(super) async fn issue_download_lease_async(
    app: &tauri::AppHandle,
    destination: &Path,
    temp_path: &Path,
) -> Result<String, String> {
    let app = app.clone();
    let destination = destination.to_path_buf();
    let temp_path = temp_path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        crate::issue_download_scratch_lease(&app, &destination, &temp_path)
    })
    .await
    .map_err(|err| format!("Download lease task failed: {}", err))?
}

pub(super) async fn release_download_lease_async(
    app: &tauri::AppHandle,
    destination: &Path,
    nonce: &str,
) {
    let app = app.clone();
    let destination = destination.to_path_buf();
    let nonce = nonce.to_owned();
    let _ = tokio::task::spawn_blocking(move || {
        crate::release_download_scratch_lease(&app, &destination, &nonce);
    })
    .await;
}

pub(super) async fn clear_download_scratch_async(temp_path: &Path) -> Result<(), String> {
    let temp_path = temp_path.to_path_buf();
    tokio::task::spawn_blocking(move || crate::clear_unusable_download_scratch(&temp_path))
        .await
        .map_err(|err| format!("Download scratch cleanup task failed: {}", err))?
}

pub(super) async fn remove_download_scratch(path: &Path) {
    let _ = tokio::fs::remove_file(path).await;
}

#[cfg(test)]
pub(super) async fn finalize_download_file(
    temp_path: &Path,
    destination_path: &Path,
    overwrite: bool,
) -> Result<(), String> {
    // Publish only bytes that have reached stable storage. Keeping the sync as
    // a separate step lets network downloads perform their final remote
    // generation check after disk flush and immediately before publication.
    sync_completed_download_file(temp_path).await?;
    publish_completed_download_file(temp_path, destination_path, overwrite, false).await
}

/// Confirm a response actually honoured the byte range that was requested.
///
/// A server that ignores `Range` answers with 200 and the whole object. Without
/// this check every worker would write the entire object at its own offset,
/// inflating the scratch file to `workers * object size` and corrupting it,
/// with the mismatch only surfacing later as a confusing byte-count error.
pub(super) fn ensure_range_honoured(
    content_range: Option<&str>,
    content_length: Option<i64>,
    start: u64,
    end: u64,
) -> Result<(), String> {
    let expected_len = end - start + 1;

    if let Some(range) = content_range {
        // Expected shape: "bytes <start>-<end>/<total>".
        let spec = range.trim().strip_prefix("bytes").unwrap_or(range).trim();
        let spec = spec.split('/').next().unwrap_or("").trim();
        let mut halves = spec.split('-');
        let got_start = halves.next().and_then(|v| v.trim().parse::<u64>().ok());
        let got_end = halves.next().and_then(|v| v.trim().parse::<u64>().ok());
        if got_start == Some(start) && got_end == Some(end) {
            return Ok(());
        }
        return Err(format!(
            "{}: server returned Content-Range '{}' for requested bytes {}-{}",
            RANGE_UNSUPPORTED_CODE, range, start, end
        ));
    }

    // No Content-Range at all means the response was not a partial one. Accept it
    // only in the degenerate case where the requested range is the whole object
    // and the length still matches.
    match content_length {
        Some(len) if len as u64 == expected_len => Ok(()),
        _ => Err(format!(
            "{}: server did not return a Content-Range header for requested bytes {}-{}",
            RANGE_UNSUPPORTED_CODE, start, end
        )),
    }
}

async fn download_parallel_part(
    client: Client,
    bucket: String,
    key: String,
    temp_path: PathBuf,
    temp_identity: DownloadScratchIdentity,
    start: u64,
    end: u64,
    version_id: Option<String>,
    etag: String,
    cancel: CancelToken,
) -> Result<(u64, String), String> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

    if cancel.is_cancelled() {
        return Err(cancelled_error());
    }

    let expected_len = end - start + 1;

    let mut request = client
        .get_object()
        .bucket(&bucket)
        .key(&key)
        .range(format!("bytes={}-{}", start, end));
    if let Some(version_id) = version_id {
        request = request.version_id(version_id);
    } else {
        request = request.if_match(etag);
    }
    let request = request
        .customize()
        .config_override(body_attempt_timeout_override(expected_len))
        .send();
    let output = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = request => {
            result.map_err(|e| {
                generation_pinned_download_error(
                    &format!("Failed ranged download {}-{}", start, end),
                    &e,
                )
            })?
        }
    };

    ensure_range_honoured(output.content_range(), output.content_length(), start, end)?;

    let mut reader = output.body.into_async_read();
    let (mut file, _) = open_download_scratch_async(&temp_path, false, Some(temp_identity)).await?;
    file.seek(std::io::SeekFrom::Start(start))
        .await
        .map_err(|e| format!("Failed to seek temp file: {}", e))?;

    let mut written = 0u64;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 128 * 1024];
    loop {
        if cancel.is_cancelled() {
            return Err(cancelled_error());
        }
        let count = tokio::select! {
            _ = cancel.cancelled() => return Err(cancelled_error()),
            result = reader.read(&mut buf) => {
                result.map_err(|e| format!("Failed to read ranged body: {}", e))?
            }
        };
        if count == 0 {
            break;
        }

        // Never write past the requested range, even if the body keeps going.
        if written + count as u64 > expected_len {
            return Err(format!(
                "{}: server sent more than the requested {} bytes for range {}-{}",
                RANGE_UNSUPPORTED_CODE, expected_len, start, end
            ));
        }

        tokio::select! {
            _ = cancel.cancelled() => return Err(cancelled_error()),
            result = file.write_all(&buf[..count]) => {
                result.map_err(|e| format!("Failed to write ranged temp file: {}", e))?;
            }
        }
        hasher.update(&buf[..count]);
        written += count as u64;
    }

    if written != expected_len {
        return Err(format!(
            "Ranged download {}-{} returned {} bytes, expected {}.",
            start, end, written, expected_len
        ));
    }

    file.flush()
        .await
        .map_err(|e| format!("Failed to flush ranged temp file: {}", e))?;
    // The coordinator records this range in the resumable checkpoint as soon as
    // the worker returns. Make the bytes durable first so a power loss cannot
    // leave a checkpoint claiming a range that only lived in the page cache.
    file.sync_all()
        .await
        .map_err(|e| format!("Failed to sync ranged temp file: {}", e))?;
    Ok((written, digest_to_hex(&hasher.finalize())))
}

#[tauri::command]
pub(crate) async fn download_object_parallel(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    key: String,
    destination_token: String,
    destination_name: Option<String>,
    transfer_id: u32,
    overwrite: bool,
    attempt: Option<u32>,
    parallel_threshold_mb: Option<u32>,
    part_size_mb: Option<u32>,
    part_concurrency: Option<u32>,
    bandwidth_limit_mbps: Option<u32>,
    checkpoint_id: Option<String>,
    recovery_session: String,
    enable_resume: Option<bool>,
    checksum_verification: Option<bool>,
) -> Result<u64, String> {
    // Register before waiting for the storage gate so a pause or cancel
    // sent during the wait reaches this transfer instead of being dropped.
    let client = require_client(&state, &connection_id, Some(transfer_id))?;
    let _storage_guard = acquire_transfer_storage_cancellable(&client.token()).await?;
    validate_bucket_name(&bucket)?;
    let checkpoint_enabled = enable_resume.unwrap_or(true)
        && checkpoint_id
            .as_ref()
            .map(|id| !id.trim().is_empty())
            .unwrap_or(false);
    if checkpoint_enabled {
        let session_app = app.clone();
        let session = recovery_session.clone();
        crate::security::run_blocking(move || {
            validate_transfer_recovery_session(&session_app, &session)
        })
        .await?;
    }
    // Same dot-tolerant read validation as `download_object`: the key never
    // becomes a local path (the destination is caller-chosen and validated
    // separately), so `.`/`..` segments must remain downloadable.
    validate_readable_key(&key, "Object key")?;
    // The destination is the file the user picked in a native save dialog, or
    // one backend-validated file name inside the folder they picked. The
    // webview never supplies an absolute destination path.
    let destination_path = prepare_download_destination(
        &app,
        &destination_token,
        destination_name.as_deref(),
        overwrite,
    )
    .await?;
    // Derived, not caller-supplied: see `download_object`.
    let temp_path = crate::download_temp_path(&destination_path);
    if temp_path == destination_path {
        return Err("Temp path must be different from destination".to_string());
    }
    let cancel = client.token();
    let _temp_guard = claim_download_temp_async(&temp_path, &destination_path).await?;
    let parent_identity = _temp_guard.parent_identity();
    let download_lease_nonce =
        issue_download_lease_async(&app, &destination_path, &temp_path).await?;
    // Same single release point as `download_object` (L-07b). The sequential
    // hand-off below runs inside this block, so it receives clones.
    let outcome: Result<u64, String> = async {
    let attempt = normalize_attempt(attempt);
    let started_at = Instant::now();
    let threshold_mb = parallel_threshold_mb
        .unwrap_or(PARALLEL_DOWNLOAD_THRESHOLD_MB)
        .max(1);
    let checksum_enabled = checksum_verification.unwrap_or(false);

    if client.is_cancelled() {
        return Err(cancelled_error());
    }

    let head_request = client.head_object().bucket(&bucket).key(&key).send();
    let head = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = head_request => {
            result.map_err(|e| {
                structured_transfer_sdk_error(
                    "Failed to read object metadata",
                    &e,
                    "download_head",
                    true,
                )
            })?
        }
    };
    let total_bytes = sanitized_content_length(head.content_length());
    let object_etag = head.e_tag().unwrap_or_default().to_string();
    let object_version_id = head
        .version_id()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let expected_checksum = if checksum_enabled {
        Some(expected_download_checksum(&client, &bucket, &key, &head, &cancel).await?)
    } else {
        None
    };
    let threshold_bytes = (threshold_mb as u64) * 1024 * 1024;

    if total_bytes < threshold_bytes || total_bytes == 0 {
        // Hand off to the sequential path. Release our registered client first
        // so disconnect/reset never observes an untracked credential clone.
        drop(client);
        drop(_storage_guard);
        drop(_temp_guard);
        return download_object(
            app.clone(),
            state.clone(),
            connection_id,
            bucket,
            key,
            destination_token,
            destination_name,
            transfer_id,
            overwrite,
            Some(attempt),
            Some(checksum_enabled),
        )
        .await;
    }

    let part_size =
        (clamp_part_size_mb(part_size_mb, DEFAULT_DOWNLOAD_PART_SIZE_MB) as u64) * 1024 * 1024;
    let total_parts_u64 = total_bytes.div_ceil(part_size);
    if total_parts_u64 > MAX_DOWNLOAD_PARTS {
        return Err(format!(
            "Object metadata reports {} bytes ({} parts), beyond the supported download range.",
            total_bytes, total_parts_u64
        ));
    }
    let total_parts = total_parts_u64 as u32;
    if total_parts <= 1 {
        // Hand off to the sequential path. Release our registered client first
        // so disconnect/reset never observes an untracked credential clone.
        drop(client);
        drop(_storage_guard);
        drop(_temp_guard);
        return download_object(
            app.clone(),
            state.clone(),
            connection_id,
            bucket,
            key,
            destination_token,
            destination_name,
            transfer_id,
            overwrite,
            Some(attempt),
            Some(checksum_enabled),
        )
        .await;
    }

    let requested_workers = clamp_transfer_concurrency(part_concurrency);
    let part_workers = clamp_concurrency_for_budget(
        requested_workers,
        part_size as usize,
        MAX_DOWNLOAD_INFLIGHT_BYTES,
    );
    let bandwidth_limit_bps = clamp_bandwidth_limit_bps(bandwidth_limit_mbps);

    // Preflight: confirm the endpoint really implements ranged reads and pin
    // the probe to the same immutable generation every worker will request.
    let Some(pin) = download_pin(&object_etag, object_version_id.as_deref()) else {
        return Err(encode_transfer_error(
            "generation_unavailable",
            false,
            None,
            "Parallel download is unsafe because the provider returned neither an immutable version ID nor an ETag."
                .to_string(),
        ));
    };
    let probe_request = client
        .get_object()
        .bucket(&bucket)
        .key(&key)
        .range("bytes=0-0");
    let probe_request = match pin {
        DownloadPin::Version(version_id) => probe_request.version_id(version_id),
        DownloadPin::Etag(etag) => probe_request.if_match(etag),
    };
    let probe_request = probe_request.send();
    let probe_result = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = probe_request => result,
    };
    match probe_result {
        Ok(probe) => {
            ensure_range_honoured(probe.content_range(), probe.content_length(), 0, 0)?;
        }
        Err(err) => {
            let mapped = generation_pinned_download_error("Ranged download preflight failed", &err);
            if maybe_range_unsupported(&mapped) {
                return Err(format!("{}: {}", RANGE_UNSUPPORTED_CODE, mapped));
            }
            return Err(mapped);
        }
    }

    // Decide whether a resume is actually safe before trusting any completed
    // parts. Read the length from the no-follow handle: a missing or truncated
    // scratch cannot validate a checkpoint, and a same-length symlink is never
    // accepted as the scratch file.
    let (init_file, temp_identity) = open_download_scratch_async(&temp_path, true, None).await?;
    let temp_len = init_file
        .metadata()
        .await
        .map_err(|error| format!("Failed to inspect opened download scratch: {}", error))
        .map(|metadata| metadata.len())?;
    let temp_usable = temp_len == total_bytes;
    let (scratch_device, scratch_inode) = download_scratch_stamp(&temp_identity);

    let mut completed = vec![false; total_parts as usize];
    let mut part_digests: Vec<Option<String>> = vec![None; total_parts as usize];

    if checkpoint_enabled {
        if let Some(id) = checkpoint_id.as_deref() {
            let load_app = app.clone();
            let load_id = id.to_string();
            let load_session = recovery_session.clone();
            let checkpoint_json = crate::security::run_blocking(move || {
                load_transfer_checkpoint_json(&load_app, &load_id, &load_session)
            })
            .await
            .map_err(|err| {
                format!(
                    "Failed to load resumable download checkpoint '{}'; checkpoint and scratch data were retained: {}",
                    id, err
                )
            })?;
            if let Some(json) = checkpoint_json {
                let payload = checkpoint_from_json(&json).map_err(|err| {
                    format!(
                        "Failed to parse resumable download checkpoint '{}'; checkpoint and scratch data were retained: {}",
                        id, err
                    )
                })?;
                // Require the recorded immutable generation to match. Versioned
                // objects must have the exact version ID; unversioned objects
                // are pinned by ETag. Old versioned checkpoints lack a version
                // ID and therefore restart cleanly.
                let generation_matches = checkpoint_generation_matches(
                    &payload,
                    &object_etag,
                    object_version_id.as_deref(),
                );
                // A recorded scratch identity must exist and match. Without it
                // a same-size replaced or preallocated file would satisfy the
                // length check and let stale bytes publish.
                let identity_matches = scratch_device.is_some()
                    && payload.scratch_device == scratch_device
                    && payload.scratch_inode == scratch_inode;
                if temp_usable
                    && identity_matches
                    && payload.mode == "download_parallel"
                    && payload.bucket == bucket
                    && payload.key == key
                    && payload.temp_path == temp_path.to_string_lossy()
                    && payload.total_bytes == total_bytes
                    && payload.part_size == part_size
                    && generation_matches
                {
                    for part in normalize_checkpoint_parts(&payload.completed_parts, total_parts) {
                        let Some(digest) = payload.part_digests.iter().find(|digest| {
                            digest.part == part
                                && digest.sha256.len() == 64
                                && digest.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
                        }) else {
                            // Legacy or malformed checkpoint entry: re-fetch it.
                            continue;
                        };
                        let start = (part as u64) * part_size;
                        let end = std::cmp::min(start + part_size, total_bytes) - 1;
                        match verify_download_part_digest(
                            &temp_path,
                            &temp_identity,
                            start,
                            end,
                            &digest.sha256,
                            &cancel,
                        )
                        .await
                        {
                            Ok(()) => {
                                completed[part as usize] = true;
                                part_digests[part as usize] = Some(digest.sha256.clone());
                            }
                            Err(err) if cancel.is_cancelled() => return Err(err),
                            Err(_) => {
                                // Replaced or preallocated range: re-download it.
                            }
                        }
                    }
                }
            }
        }
    }

    // Keep the initial no-follow handle through sizing and sync. When resume is
    // rejected, every part is scheduled again and overwrites its full range, so
    // unlinking a pathname here would add a race without clearing usable bytes.
    init_file
        .set_len(total_bytes)
        .await
        .map_err(|e| format!("Failed to size opened download scratch: {}", e))?;
    init_file
        .sync_all()
        .await
        .map_err(|e| format!("Failed to sync opened download scratch: {}", e))?;
    drop(init_file);

    let mut completed_bytes = 0u64;
    for index in 0..total_parts {
        if completed[index as usize] {
            let start = (index as u64) * part_size;
            let end = std::cmp::min(start + part_size, total_bytes);
            completed_bytes += end - start;
        }
    }

    let _progress_baseline = ProgressBaseline::set(transfer_id, completed_bytes);
    emit_transfer_progress(
        &app,
        "download-progress",
        transfer_id,
        completed_bytes,
        total_bytes,
        attempt,
        if completed_bytes > 0 {
            "resuming"
        } else {
            "running"
        },
        started_at,
        Some(completed.iter().filter(|v| **v).count() as u32),
        Some(total_parts),
        checkpoint_id.as_deref(),
        Some(checkpoint_enabled),
    );

    let bytes_done = Arc::new(AtomicU64::new(completed_bytes));
    let mut join_set = tokio::task::JoinSet::new();
    let mut next_part = 0u32;
    // Maintained incrementally: a full rescan per completed part is O(parts²)
    // on a long download (M4).
    let mut completed_count = completed.iter().filter(|v| **v).count() as u32;
    let mut last_checkpoint_saved_at = Instant::now();
    let mut last_checkpoint_saved_parts = completed_count;

    while next_part < total_parts || !join_set.is_empty() {
        if cancel.is_cancelled() {
            // `abort_all` only *requests* cancellation. Workers may still hold
            // the scratch file open and be mid-write, so drain the set before
            // touching it: unlinking an open handle fails outright on Windows
            // (orphaning a full-size scratch file) and on Unix lets surviving
            // workers keep writing into the unlinked inode.
            join_set.abort_all();
            while join_set.join_next().await.is_some() {}
            if !checkpoint_enabled {
                remove_download_scratch(&temp_path).await;
            }
            return Err(cancelled_error());
        }

        while join_set.len() < part_workers && next_part < total_parts {
            let index = next_part;
            next_part += 1;
            if completed[index as usize] {
                continue;
            }
            let start = (index as u64) * part_size;
            let end = std::cmp::min(start + part_size, total_bytes) - 1;
            let bucket_clone = bucket.clone();
            let key_clone = key.clone();
            let path_clone = temp_path.clone();
            let identity_clone = temp_identity.clone();
            let client_clone = client.clone();
            let version_id_clone = pin.version().map(str::to_string);
            let etag_clone = object_etag.clone();
            let part_cancel = Arc::clone(&cancel);
            join_set.spawn(async move {
                let (size, digest) = download_parallel_part(
                    client_clone,
                    bucket_clone,
                    key_clone,
                    path_clone,
                    identity_clone,
                    start,
                    end,
                    version_id_clone,
                    etag_clone,
                    part_cancel,
                )
                .await?;
                Ok::<(u32, u64, String), String>((index, size, digest))
            });
        }

        let joined = tokio::select! {
            _ = cancel.cancelled() => {
                join_set.abort_all();
                while join_set.join_next().await.is_some() {}
                if !checkpoint_enabled {
                    remove_download_scratch(&temp_path).await;
                }
                return Err(cancelled_error());
            }
            result = join_set.join_next() => result,
        };

        match joined {
            Some(Ok(Ok((index, written, digest)))) => {
                if !completed[index as usize] {
                    completed[index as usize] = true;
                    completed_count = completed_count.saturating_add(1);
                }
                part_digests[index as usize] = Some(digest);
                let sent = bytes_done.fetch_add(written, Ordering::Relaxed) + written;
                if bandwidth_limit_bps > 0 {
                    let elapsed = started_at.elapsed().as_secs_f64();
                    let target = sent as f64 / bandwidth_limit_bps as f64;
                    if target > elapsed
                        && !cancel
                            .sleep_unless_cancelled(Duration::from_secs_f64(target - elapsed))
                            .await
                    {
                        continue;
                    }
                }
                if checkpoint_enabled {
                    if let Some(id) = checkpoint_id.as_deref() {
                        let elapsed_ms = last_checkpoint_saved_at.elapsed().as_millis() as u64;
                        // Checkpoint writes serialize every completed part and
                        // fsync, so writing every 8 parts or 1.5 s was churn on
                        // a fast link. Still save the final part and resume
                        // promptly: at most 16 parts or 3 s of progress is at
                        // risk on a crash (M4).
                        if completed_count == total_parts
                            || completed_count.saturating_sub(last_checkpoint_saved_parts) >= 16
                            || elapsed_ms >= 3000
                        {
                            let payload = TransferCheckpoint {
                                version: 1,
                                mode: "download_parallel".to_string(),
                                bucket: bucket.clone(),
                                key: key.clone(),
                                destination: Some(destination_path.to_string_lossy().to_string()),
                                temp_path: temp_path.to_string_lossy().to_string(),
                                total_bytes,
                                part_size,
                                completed_parts: completed
                                    .iter()
                                    .enumerate()
                                    .filter_map(
                                        |(i, done)| if *done { Some(i as u32) } else { None },
                                    )
                                    .collect(),
                                updated_at_ms: now_ms(),
                                etag: object_etag.clone(),
                                version_id: object_version_id.clone(),
                                scratch_device,
                                scratch_inode,
                                part_digests: part_digests
                                    .iter()
                                    .enumerate()
                                    .filter_map(|(part, digest)| {
                                        digest.as_ref().map(|sha256| TransferPartDigest {
                                            part: part as u32,
                                            sha256: sha256.clone(),
                                        })
                                    })
                                    .collect(),
                            };
                            if let Err(err) = persist_checkpoint_and_advance(
                                &mut last_checkpoint_saved_at,
                                &mut last_checkpoint_saved_parts,
                                completed_count,
                                {
                                    let save_app = app.clone();
                                    let save_id = id.to_string();
                                    let save_session = recovery_session.clone();
                                    let save_payload = payload;
                                    move || async move {
                                        tokio::task::spawn_blocking(move || {
                                            save_checkpoint_payload(
                                                &save_app,
                                                &save_id,
                                                &save_payload,
                                                &save_session,
                                            )
                                        })
                                        .await
                                        .map_err(
                                            |err| format!("Checkpoint writer task failed: {}", err),
                                        )?
                                    }
                                },
                            )
                            .await
                            {
                                // Other workers may still be writing later
                                // ranges. Stop and drain them before returning,
                                // while retaining both checkpoint and scratch so
                                // the failed persistence can be diagnosed/retried.
                                join_set.abort_all();
                                while join_set.join_next().await.is_some() {}
                                return Err(format!(
                                    "Failed to persist resumable download checkpoint '{}'; scratch data was retained: {}",
                                    id, err
                                ));
                            }
                        }
                    }
                }

                emit_transfer_progress(
                    &app,
                    "download-progress",
                    transfer_id,
                    sent,
                    total_bytes,
                    attempt,
                    "running",
                    started_at,
                    Some(completed_count),
                    Some(total_parts),
                    checkpoint_id.as_deref(),
                    Some(checkpoint_enabled),
                );
            }
            Some(Ok(Err(err))) => {
                join_set.abort_all();
                while join_set.join_next().await.is_some() {}
                if !checkpoint_enabled {
                    remove_download_scratch(&temp_path).await;
                }
                if maybe_range_unsupported(&err) {
                    return Err(format!("{}: {}", RANGE_UNSUPPORTED_CODE, err));
                }
                return Err(err);
            }
            Some(Err(err)) => {
                join_set.abort_all();
                while join_set.join_next().await.is_some() {}
                if !checkpoint_enabled {
                    remove_download_scratch(&temp_path).await;
                }
                return Err(format!("Parallel worker failed: {}", err));
            }
            None => break,
        }
    }

    let final_bytes = bytes_done.load(Ordering::Relaxed);
    let missing_parts = completed.iter().filter(|done| !**done).count();
    let (scratch_file, _) =
        open_download_scratch_async(&temp_path, false, Some(temp_identity.clone())).await?;
    let on_disk = scratch_file
        .metadata()
        .await
        .map_err(|error| format!("Failed to inspect verified download scratch: {}", error))?
        .len();
    drop(scratch_file);
    // Aggregate byte accounting alone cannot prove the file is intact, so check
    // the part bitmap and the actual file length too.
    if final_bytes != total_bytes || missing_parts > 0 || on_disk != total_bytes {
        if !checkpoint_enabled {
            remove_download_scratch(&temp_path).await;
        }
        return Err(format!(
            "Download incomplete: expected {} bytes across {} part(s), accounted for {} bytes \
             with {} part(s) missing, scratch file is {} bytes.",
            total_bytes, total_parts, final_bytes, missing_parts, on_disk
        ));
    }

    if let Some(expected) = expected_checksum.as_ref() {
        if let Err(err) =
            verify_download_scratch_checksum(&temp_path, &temp_identity, expected, &cancel).await
        {
            if !checkpoint_enabled {
                remove_download_scratch(&temp_path).await;
            }
            return Err(err);
        }
    }

    if let Err(err) = sync_verified_download_scratch_file(&temp_path, &temp_identity).await {
        if !checkpoint_enabled {
            remove_download_scratch(&temp_path).await;
        }
        return Err(err);
    }

    // Pinning every range to one generation guarantees the assembled bytes are
    // self-consistent, but it says nothing about whether that generation is still
    // the object. A resumed download can span an arbitrary amount of wall clock,
    // so the pinned version may have been superseded — or expired — while the
    // ranges were being fetched, and publishing it would silently overwrite the
    // destination with a stale object. Confirm the pinned generation is still
    // current immediately before the rename, and treat anything else as stale
    // without touching the destination. The scratch file and checkpoint are kept
    // so the transfer stays resumable and nothing has to be re-downloaded once
    // the user re-runs it against the new generation.
    let still_current = match current_identity_matches(
        &client,
        &bucket,
        &key,
        &object_etag,
        None,
        pin.version(),
        None,
        &cancel,
    )
    .await
    {
        Ok(result) => result,
        Err(err) => {
            // The generation could not be confirmed either way, so publishing
            // would be a guess. Fail without renaming, and apply the same scratch
            // retention rule as the stale case below.
            if !checkpoint_enabled {
                remove_download_scratch(&temp_path).await;
            }
            return Err(err);
        }
    };
    if still_current != Some(true) {
        // Resumable transfers keep their scratch file and checkpoint, exactly as
        // every other late failure in this function does, so re-running against
        // the new generation reuses whatever is still valid. Without checkpoints
        // there is nothing to resume, and the scratch file lives beside the
        // destination where no sweep would ever reclaim it, so it goes now.
        if !checkpoint_enabled {
            remove_download_scratch(&temp_path).await;
        }
        return Err(encode_transfer_error(
            "stale_object",
            false,
            None,
            format!(
                "'{}' changed while it was being downloaded, so a partially stale copy was not \
                 published over '{}'.",
                key,
                destination_path.display()
            ),
        ));
    }

    // A checkpointed download keeps its finished scratch if publication fails
    // (for example the old destination is open in another app), so a retry
    // publishes it instead of downloading every byte again.
    publish_verified_download_file(
        &temp_path,
        &temp_identity,
        &destination_path,
        overwrite,
        checkpoint_enabled,
        parent_identity,
    )
    .await?;

    emit_transfer_progress(
        &app,
        "download-progress",
        transfer_id,
        total_bytes,
        total_bytes,
        attempt,
        "finalizing",
        started_at,
        Some(total_parts),
        Some(total_parts),
        checkpoint_id.as_deref(),
        Some(checkpoint_enabled),
    );

    if checkpoint_enabled {
        if let Some(id) = checkpoint_id.as_deref() {
            // The destination is already durably published. A metadata cleanup
            // failure must not turn a successful create-only download into a
            // failed transfer that retries against the completed destination.
            // The retained unreferenced checkpoint remains eligible for GC.
            let remove_app = app.clone();
            let remove_id = id.to_string();
            let remove_session = recovery_session.clone();
            let removed = crate::security::run_blocking(move || {
                remove_transfer_checkpoint(&remove_app, &remove_id, &remove_session)
            })
            .await;
            if let Err(err) = removed {
                eprintln!(
                    "Download completed, but checkpoint '{}' cleanup was deferred: {}",
                    id, err
                );
            }
        }
    }

    Ok(total_bytes)
    }
    .await;
    release_download_lease_async(&app, &destination_path, &download_lease_nonce).await;
    outcome
}

#[cfg(all(test, unix))]
mod file_safety_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn scratch_test_dir() -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "s3-sidekick-download-scratch-{}-{}",
            std::process::id(),
            nonce
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    async fn ranged_response_server() -> (Client, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut byte = [0u8; 1];
            while !request.ends_with(b"\r\n\r\n") {
                if stream.read_exact(&mut byte).await.is_err() {
                    panic!("client closed before completing the request headers");
                }
                request.push(byte[0]);
                assert!(
                    request.len() < 16 * 1024,
                    "request headers exceeded fixture limit"
                );
            }
            stream
                .write_all(
                    b"HTTP/1.1 206 Partial Content\r\nContent-Length: 4\r\nContent-Range: bytes 0-3/4\r\nETag: \"fixture-etag\"\r\nConnection: close\r\n\r\nEVIL",
                )
                .await
                .unwrap();
        });

        let credentials = aws_sdk_s3::config::Credentials::new(
            "fixture-access",
            "fixture-secret",
            None,
            None,
            "scratch-safety-test",
        );
        let config = aws_sdk_s3::config::Builder::new()
            .endpoint_url(endpoint)
            .region(aws_sdk_s3::config::Region::new("us-east-1"))
            .credentials_provider(credentials)
            .retry_config(aws_sdk_s3::config::retry::RetryConfig::disabled())
            .force_path_style(true)
            .behavior_version_latest()
            .build();
        (Client::from_conf(config), server)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ranged_worker_rejects_same_length_scratch_symlink_without_mutating_target() {
        use std::os::unix::fs::symlink;

        let dir = scratch_test_dir();
        let temp_path = dir.join("download.tmp");
        let external_target = dir.join("important.bin");
        std::fs::write(&external_target, b"SAFE").unwrap();
        let (_, external_identity) =
            open_download_scratch_file(&external_target, false, None).unwrap();
        symlink(&external_target, &temp_path).unwrap();
        assert_eq!(std::fs::metadata(&temp_path).unwrap().len(), 4);

        let (client, server) = ranged_response_server().await;
        let cancel: CancelToken = Arc::new(CancelFlag::default());
        let result = download_parallel_part(
            client,
            "bucket".to_string(),
            "object.bin".to_string(),
            temp_path,
            external_identity,
            0,
            3,
            None,
            "\"fixture-etag\"".to_string(),
            cancel,
        )
        .await;
        server.await.unwrap();

        assert!(
            result.is_err(),
            "ranged worker must reject a symlink scratch entry"
        );
        assert_eq!(
            std::fs::read(&external_target).unwrap(),
            b"SAFE",
            "the symlink target must remain unchanged"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn open_download_scratch_file_refuses_a_symlink_to_an_existing_file() {
        use std::os::unix::fs::symlink;

        let dir = scratch_test_dir();
        let target = dir.join("important.bin");
        std::fs::write(&target, b"SAFE").unwrap();
        let link = dir.join("download.tmp");
        symlink(&target, &link).unwrap();

        assert!(
            open_download_scratch_file(&link, false, None).is_err(),
            "a read-write scratch open must refuse a final symlink"
        );
        assert!(
            open_download_scratch_file(&link, true, None).is_err(),
            "a creating scratch open must refuse a final symlink"
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"SAFE");
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod generation_pin_tests {
    use super::*;

    #[test]
    fn download_pin_uses_only_immutable_versions() {
        // An immutable version pins the bytes on its own.
        assert_eq!(
            download_pin("etag", Some("v1")),
            Some(DownloadPin::Version("v1"))
        );
        assert_eq!(
            download_pin("", Some("v1")),
            Some(DownloadPin::Version("v1"))
        );
        // The literal `null` version is mutable (versioning suspended): the
        // ETag must pin it, and without one the generation is unpinned (M-01).
        assert_eq!(
            download_pin("etag", Some("null")),
            Some(DownloadPin::Etag("etag"))
        );
        assert_eq!(
            download_pin("etag", Some("NULL")),
            Some(DownloadPin::Etag("etag"))
        );
        assert_eq!(download_pin("", Some("null")), None);
        assert_eq!(download_pin("", Some("NULL")), None);
        // No version: the ETag is the pin, and an empty ETag is unpinned.
        assert_eq!(download_pin("etag", None), Some(DownloadPin::Etag("etag")));
        assert_eq!(
            download_pin("etag", Some("  ")),
            Some(DownloadPin::Etag("etag"))
        );
        assert_eq!(download_pin("", None), None);
    }

    #[test]
    fn download_pin_exposes_only_an_immutable_version() {
        let version =
            |etag, version_id| download_pin(etag, version_id).and_then(|pin| pin.version());
        assert_eq!(version("etag", Some("v1")), Some("v1"));
        assert_eq!(version("etag", Some("null")), None);
        assert_eq!(version("etag", None), None);
        assert_eq!(version("", None), None);
    }
}
