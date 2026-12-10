//! Remote filesystem commands: list, stat, create, rename, delete, and preview.
//!
//! Commands that take `tauri::State` return a boxed future, as S3 commands do.
//!
//! Failure modes, enumerated before the bodies:
//! - A path reaches the server unvalidated, or a lossy (U+FFFD) name addresses
//!   another entry. Every command validates first. A lossy path is refused, and a
//!   folder holding a lossy entry is refused before anything in it is deleted.
//! - A symlink is followed by list, stat, delete, or the walk. Metadata is lstat,
//!   and a link is unlinked, never opened. Preview resolves a link once.
//! - A listing is unbounded or unsorted. It is sorted by name and cut at 5,000.
//! - A rename replaces an existing target, a folder target, or removes the target
//!   before a failing rename. The target is checked first.
//! - A recursive delete removes home, `/`, or an ancestor of home, or reports
//!   success for a folder that still holds entries. The canonical path is checked,
//!   the tree is counted before any removal, and a failed child blocks its parents.
//! - A cancelled or dead transport reports success or a generic error. Each call
//!   races the cancel token, and a dead transport carries the lost-connection prefix.
//! - A preview opens a FIFO or device and blocks, or reads without a cap. Only
//!   regular files are opened, and reads go through `read_preview_body`.
//! - An unknown-type file is shown as text only when `looks_like_text` accepts its
//!   bytes. Known binary extensions are never read this way.
//! - Two mutations of one path interleave. Renames and folder deletes take prefix
//!   leases; other mutations take key leases through the S3 lease registry.

use std::collections::HashSet;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::protocol::{FileAttributes, StatusCode};

use super::path::{join_remote, normalize_remote_path, split_parent};
use super::session::{
    listing_channel, map_sftp_error, mark_listing_channel_unavailable, read_batches,
    require_session, Accumulator, Ceiling, FolderFailure, Listed, SftpHandle, SFTP_CONNECTION_LOST,
};
use super::types::{
    SftpDeleteFailure, SftpDeleteResult, SftpEntry, SftpEntryKind, SftpListResponse,
    SftpRenameOutcome,
};
use crate::s3::{
    cancelled_error, is_text_content_type, plan_preview, read_preview_body, CancelToken,
    PreviewPlan, PreviewResponse, MAX_PREFIX_TRANSACTION_OBJECTS,
};
use crate::{AppState, S3MutationScope};

/// Most entries one listing returns. A larger folder is listed as truncated.
const MAX_LIST_ENTRIES: usize = 5_000;

/// The replacement character russh-sftp writes for a name that is not UTF-8.
const REPLACEMENT_CHAR: char = '\u{FFFD}';

/// S3 bucket names are never empty, so an SFTP lease scope cannot overlap an
/// S3 scope even when the two share a connection ID.
pub(super) const LEASE_NAMESPACE: &str = "";

/// Longest file name most filesystems accept, in bytes.
pub(super) const MAX_NAME_BYTES: usize = 255;

/// Random backup names tried before an overwrite is refused.
const BACKUP_NAME_ATTEMPTS: usize = 8;

/// Longest a best-effort cleanup request (removing a leftover temp or backup, or
/// closing a download's read handle) may wait. When it expires the request is
/// abandoned and the SFTP session stays open, so other transfers on the
/// connection keep working. A request that is really dead is still caught by the
/// 45 s request timeout in `map_sftp_error`.
pub(super) const BEST_EFFORT_CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);

/// How a bounded best-effort cleanup request ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CleanupOutcome {
    Done,
    Failed,
    TimedOut,
}

/// Await one cleanup request for at most `limit`. Expiry drops the request
/// future, which russh-sftp handles by forgetting the request id. It never
/// touches the session or its shutdown token.
pub(super) async fn bounded_cleanup<T, E, F>(limit: Duration, fut: F) -> CleanupOutcome
where
    F: Future<Output = Result<T, E>>,
{
    match tokio::time::timeout(limit, fut).await {
        Ok(Ok(_)) => CleanupOutcome::Done,
        Ok(Err(_)) => CleanupOutcome::Failed,
        Err(_) => CleanupOutcome::TimedOut,
    }
}

/// Remove a leftover temp or backup path with a bounded wait. Returns true only
/// when the removal succeeded. A timeout abandons the request and leaves the
/// session open, so a slow cleanup never fails the other transfers on it.
pub(super) async fn best_effort_remove_file(handle: &SftpHandle, path: &str) -> bool {
    matches!(
        bounded_cleanup(
            BEST_EFFORT_CLEANUP_TIMEOUT,
            handle.sftp.remove_file(path.to_string()),
        )
        .await,
        CleanupOutcome::Done
    )
}

const S_IFMT: u32 = 0o170_000;
const S_IFDIR: u32 = 0o040_000;
const S_IFREG: u32 = 0o100_000;
const S_IFLNK: u32 = 0o120_000;

const UNDECODABLE_PATH: &str =
    "Remote path contains a name that could not be decoded as UTF-8 and cannot be addressed safely";
const UNDECODABLE_ENTRY: &str =
    "Folder contains an entry whose name could not be decoded as UTF-8; nothing was deleted";
const NOT_REMOVED_BLOCKED: &str = "Not removed: an entry inside it could not be deleted";

/// List one directory of the live SFTP session.
#[tauri::command(async)]
pub(crate) fn sftp_list_dir(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
) -> impl std::future::Future<Output = Result<SftpListResponse, String>> + Send + use<'_> {
    Box::pin(sftp_list_dir_inner(state, connection_id, path))
}

async fn sftp_list_dir_inner(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<SftpListResponse, String> {
    let path = validated_path(&path)?;
    let registered = require_session(&state, &connection_id, None)?;
    let token = registered.token();
    let handle = &registered.handle;
    let context = format!("list {}", path);
    // lstat the folder first: opendir would follow a symlink to a folder.
    let attrs = call(
        handle,
        &token,
        &context,
        handle.sftp.symlink_metadata(path.clone()),
    )
    .await
    .map_err(|err| err.into_message(&path))?;
    if is_symlink(&attrs) {
        return Err(format!(
            "Remote path is a symbolic link and is not followed: {}",
            path
        ));
    }
    if !is_dir(&attrs) {
        return Err(format!("Remote path is not a folder: {}", path));
    }
    let child_of = |name: &str| {
        join_remote(&path, name).map_err(|err| {
            format!(
                "Folder listing refused: an entry name is not a single path segment ({})",
                err
            )
        })
    };
    let listed = read_folder(
        handle,
        &token,
        &context,
        &path,
        Ceiling::Keep(MAX_LIST_ENTRIES),
        &|name: &str| child_of(name).map(|_| ()),
    )
    .await
    .map_err(|failure| match failure {
        FolderFailure::Call(err) => err.into_message(&path),
        FolderFailure::Refused(message) => message,
        FolderFailure::Overflow => format!("Folder holds more than {} entries", MAX_LIST_ENTRIES),
    })?;
    let truncated = listed.total > MAX_LIST_ENTRIES;
    let mut entries = Vec::with_capacity(listed.rows.len());
    for (name, attrs) in listed.rows {
        let child = child_of(&name)?;
        entries.push(entry_from(name, child, &attrs));
    }
    Ok(SftpListResponse {
        path,
        entries,
        truncated,
    })
}

/// Return the metadata of one remote path, without following a final symlink.
#[tauri::command(async)]
pub(crate) fn sftp_stat(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
) -> impl std::future::Future<Output = Result<SftpEntry, String>> + Send + use<'_> {
    Box::pin(sftp_stat_inner(state, connection_id, path))
}

async fn sftp_stat_inner(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<SftpEntry, String> {
    let path = validated_path(&path)?;
    let registered = require_session(&state, &connection_id, None)?;
    let token = registered.token();
    let handle = &registered.handle;
    let context = format!("stat {}", path);
    let attrs = call(
        handle,
        &token,
        &context,
        handle.sftp.symlink_metadata(path.clone()),
    )
    .await
    .map_err(|err| err.into_message(&path))?;
    Ok(entry_from(leaf_name(&path), path, &attrs))
}

/// Report whether a remote path exists.
#[tauri::command(async)]
pub(crate) fn sftp_exists(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
) -> impl std::future::Future<Output = Result<bool, String>> + Send + use<'_> {
    Box::pin(sftp_exists_inner(state, connection_id, path))
}

async fn sftp_exists_inner(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<bool, String> {
    let path = validated_path(&path)?;
    let registered = require_session(&state, &connection_id, None)?;
    let token = registered.token();
    let handle = &registered.handle;
    let context = format!("exists {}", path);
    // lstat, so a dangling symlink exists and a link is never followed.
    match call(
        handle,
        &token,
        &context,
        handle.sftp.symlink_metadata(path.clone()),
    )
    .await
    {
        Ok(_) => Ok(true),
        Err(CallError::NotFound) => Ok(false),
        Err(err) => Err(err.into_message(&path)),
    }
}

/// Create one remote directory. The parent must already exist.
#[tauri::command(async)]
pub(crate) fn sftp_create_dir(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
) -> impl std::future::Future<Output = Result<(), String>> + Send + use<'_> {
    Box::pin(sftp_create_dir_inner(state, connection_id, path))
}

async fn sftp_create_dir_inner(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<(), String> {
    let path = validated_path(&path)?;
    let registered = require_session(&state, &connection_id, None)?;
    let token = registered.token();
    let handle = &registered.handle;
    let _lease = crate::acquire_s3_mutation_cancellable(
        vec![S3MutationScope::key(&connection_id, LEASE_NAMESPACE, &path)],
        &token,
    )
    .await?;
    let context = format!("create folder {}", path);
    match call(
        handle,
        &token,
        &context,
        handle.sftp.symlink_metadata(path.clone()),
    )
    .await
    {
        Ok(_) => return Err(already_exists(&path)),
        Err(CallError::NotFound) => {}
        Err(err) => return Err(err.into_message(&path)),
    }
    match call(
        handle,
        &token,
        &context,
        handle.sftp.create_dir(path.clone()),
    )
    .await
    {
        Ok(()) => Ok(()),
        Err(CallError::NotFound) => Err(format!("Parent folder not found for {}", path)),
        Err(err @ (CallError::Cancelled | CallError::Lost(_))) => Err(err.into_message(&path)),
        Err(err) => {
            // OpenSSH reports an existing path as a generic failure, so look again
            // before reporting one.
            if call(
                handle,
                &token,
                &context,
                handle.sftp.symlink_metadata(path.clone()),
            )
            .await
            .is_ok()
            {
                return Err(already_exists(&path));
            }
            Err(err.into_message(&path))
        }
    }
}

/// Rename a remote path. `overwrite` must be true to replace an existing target.
#[tauri::command(async)]
pub(crate) fn sftp_rename(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    from_path: String,
    to_path: String,
    overwrite: bool,
) -> impl std::future::Future<Output = Result<SftpRenameOutcome, String>> + Send + use<'_> {
    Box::pin(sftp_rename_inner(
        state,
        connection_id,
        from_path,
        to_path,
        overwrite,
    ))
}

async fn sftp_rename_inner(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    from_path: String,
    to_path: String,
    overwrite: bool,
) -> Result<SftpRenameOutcome, String> {
    let from = validated_path(&from_path)?;
    let to = validated_path(&to_path)?;
    if from == "/" {
        return Err("The root folder cannot be renamed".to_string());
    }
    if from == to {
        return Err("Source and destination are the same path".to_string());
    }
    if to.starts_with(&format!("{}/", from)) {
        return Err("A folder cannot be moved into itself or one of its descendants".to_string());
    }
    let registered = require_session(&state, &connection_id, None)?;
    let token = registered.token();
    let handle = &registered.handle;
    // Prefix leases cover a whole subtree, so a rename of an ancestor waits for
    // a delete below it, and the reverse.
    let mut scopes = subtree_scopes(&connection_id, &from);
    scopes.extend(subtree_scopes(&connection_id, &to));
    let _lease = crate::acquire_s3_mutation_cancellable(scopes, &token).await?;
    let context = format!("rename {}", from);
    let source = call(
        handle,
        &token,
        &context,
        handle.sftp.symlink_metadata(from.clone()),
    )
    .await
    .map_err(|err| match err {
        CallError::NotFound => format!("Source not found: {}", from),
        other => other.into_message(&from),
    })?;
    let existing = match call(
        handle,
        &token,
        &context,
        handle.sftp.symlink_metadata(to.clone()),
    )
    .await
    {
        Ok(attrs) => Some(attrs),
        Err(CallError::NotFound) => None,
        Err(err) => return Err(err.into_message(&to)),
    };
    // Overwrite is a backup swap. The existing target is renamed aside, so the
    // original stays reachable until the source is in place. russh-sftp 3.0.1
    // sends a plain SSH_FXP_RENAME, which cannot replace a target in one step (no
    // posix-rename extension). Remaining non-atomic window: between the two renames
    // the target name is absent, so a reader or writer in that window sees no target.
    if let Some(target) = &existing {
        if !overwrite {
            return Err(already_exists(&to));
        }
        if is_dir(target) {
            return Err(format!("Refusing to replace the folder {}", to));
        }
        if is_dir(&source) {
            return Err(format!("Refusing to replace the file {} with a folder", to));
        }
        let backup_path = free_backup_path(handle, &token, &context, &to).await?;
        let step_context = context.as_str();
        let sftp = &handle.sftp;
        run_swap(&token, &from, &to, &backup_path, |old_name, new_name| {
            settle(handle, step_context, sftp.rename(old_name, new_name))
        })
        .await?;
        // The new target is in place, so a failed removal leaves only the hidden
        // backup behind. The user is told, because it still holds the replaced content.
        let warning = (!best_effort_remove_file(handle, &backup_path).await)
            .then(|| leftover_backup_warning(&to, &backup_path));
        return Ok(SftpRenameOutcome { warning });
    }
    match call(
        handle,
        &token,
        &context,
        handle.sftp.rename(from.clone(), to.clone()),
    )
    .await
    {
        Ok(()) => Ok(SftpRenameOutcome { warning: None }),
        Err(err) => {
            let message = match err {
                CallError::NotFound => format!("Destination folder not found for {}", to),
                other => other.into_message(&from),
            };
            // Nothing was replaced. OpenSSH refuses an existing regular-file target with a
            // generic failure, so look again before reporting the failure as-is.
            if !overwrite
                && call(
                    handle,
                    &token,
                    &context,
                    handle.sftp.symlink_metadata(to.clone()),
                )
                .await
                .is_ok()
            {
                return Err(already_exists(&to));
            }
            Err(message)
        }
    }
}

/// Run the two renames of an overwrite swap: the target aside to `backup`, then the
/// source into the target's name. If the second rename fails, the backup is renamed
/// back. `step(from, to)` performs one rename.
///
/// Cancellation is checked once, before the first rename is sent. After that every
/// step runs to a settled end, so the swap never stops between the renames. A cancel
/// is reported only when the swap did not commit.
pub(super) async fn run_swap<F, Fut>(
    token: &CancelToken,
    source: &str,
    target: &str,
    backup: &str,
    mut step: F,
) -> Result<(), String>
where
    F: FnMut(String, String) -> Fut,
    Fut: Future<Output = Result<(), CallError>>,
{
    if token.is_cancelled() {
        return Err(cancelled_error());
    }
    step(target.to_string(), backup.to_string())
        .await
        .map_err(|err| err.into_message(target))?;
    let message = match step(source.to_string(), target.to_string()).await {
        Ok(()) => return Ok(()),
        Err(CallError::NotFound) => format!("Destination folder not found for {}", target),
        Err(other) => other.into_message(source),
    };
    match step(backup.to_string(), target.to_string()).await {
        Ok(()) if token.is_cancelled() => Err(cancelled_error()),
        Ok(()) => Err(message),
        Err(restore) => Err(format!(
            "{}; the original destination could not be restored and is kept at {} ({})",
            message,
            backup,
            restore.into_message(target)
        )),
    }
}

/// Await one SFTP call without the cancel race. Mutating steps of a multi-step
/// change use this, so a cancel cannot stop them between two steps.
pub(super) async fn settle<T>(
    handle: &SftpHandle,
    context: &str,
    future: impl Future<Output = Result<T, SftpError>>,
) -> Result<T, CallError> {
    future.await.map_err(|err| classify(handle, context, &err))
}

/// A free hidden sibling of `target` to hold its backup during an overwrite. The
/// name carries 16 random hex digits, and lstat confirms nothing has that name, so
/// no existing entry is renamed over.
pub(super) async fn free_backup_path(
    handle: &SftpHandle,
    token: &CancelToken,
    context: &str,
    target: &str,
) -> Result<String, String> {
    let (parent, leaf) = split_parent(target)?;
    for _ in 0..BACKUP_NAME_ATTEMPTS {
        let Some(backup_leaf) = backup_leaf(&leaf, rand::random::<u64>()) else {
            return Err(format!(
                "Cannot overwrite {}: its name is too long for a backup name",
                target
            ));
        };
        let candidate = join_remote(&parent, &backup_leaf)?;
        match call(
            handle,
            token,
            context,
            handle.sftp.symlink_metadata(candidate.clone()),
        )
        .await
        {
            Err(CallError::NotFound) => return Ok(candidate),
            Ok(_) => continue,
            Err(err) => return Err(err.into_message(&candidate)),
        }
    }
    Err(format!(
        "Cannot overwrite {}: no free backup name was found",
        target
    ))
}

/// The hidden backup name for `leaf`: `.<leaf>.s3sk-bak-<16 hex digits>`. `None`
/// when that name would exceed the file-name limit.
fn backup_leaf(leaf: &str, nonce: u64) -> Option<String> {
    let name = format!(".{}.s3sk-bak-{:016x}", leaf, nonce);
    (name.len() <= MAX_NAME_BYTES).then_some(name)
}

/// Delete a batch of remote files. Each path is reported as deleted or failed.
#[tauri::command(async)]
pub(crate) fn sftp_delete(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    paths: Vec<String>,
) -> impl std::future::Future<Output = Result<SftpDeleteResult, String>> + Send + use<'_> {
    Box::pin(sftp_delete_inner(state, connection_id, paths))
}

async fn sftp_delete_inner(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    paths: Vec<String>,
) -> Result<SftpDeleteResult, String> {
    if paths.len() > MAX_PREFIX_TRANSACTION_OBJECTS {
        return Err(format!(
            "Delete request exceeds the {}-path limit; nothing was deleted",
            MAX_PREFIX_TRANSACTION_OBJECTS
        ));
    }
    // Every path is validated before anything is deleted, so one bad path refuses the batch.
    let mut targets: Vec<String> = Vec::with_capacity(paths.len());
    let mut seen = HashSet::new();
    for path in &paths {
        let path = validated_path(path)?;
        if seen.insert(path.clone()) {
            targets.push(path);
        }
    }
    let registered = require_session(&state, &connection_id, None)?;
    let token = registered.token();
    let handle = &registered.handle;
    let Some(scopes) = delete_lease_scopes(&connection_id, &targets) else {
        return Ok(SftpDeleteResult {
            deleted: Vec::new(),
            failed: Vec::new(),
        });
    };
    let _lease = crate::acquire_s3_mutation_cancellable(scopes, &token).await?;
    let mut result = SftpDeleteResult {
        deleted: Vec::new(),
        failed: Vec::new(),
    };
    for path in targets {
        let context = format!("delete {}", path);
        let attrs = match call(
            handle,
            &token,
            &context,
            handle.sftp.symlink_metadata(path.clone()),
        )
        .await
        {
            Ok(attrs) => attrs,
            Err(err @ (CallError::Cancelled | CallError::Lost(_))) => {
                return Err(abort_message(err, result.deleted.len()))
            }
            Err(err) => {
                let error = err.into_message(&path);
                result.failed.push(SftpDeleteFailure { path, error });
                continue;
            }
        };
        if is_dir(&attrs) {
            result.failed.push(SftpDeleteFailure {
                path,
                error: "Remote path is a folder; delete it with the folder delete command"
                    .to_string(),
            });
            continue;
        }
        // remove_file unlinks a symlink itself, so a link is never followed.
        match call(
            handle,
            &token,
            &context,
            handle.sftp.remove_file(path.clone()),
        )
        .await
        {
            Ok(()) => result.deleted.push(path),
            Err(err @ (CallError::Cancelled | CallError::Lost(_))) => {
                return Err(abort_message(err, result.deleted.len()))
            }
            Err(err) => {
                let error = err.into_message(&path);
                result.failed.push(SftpDeleteFailure { path, error });
            }
        }
    }
    Ok(result)
}

/// Delete a remote directory tree. The transfer ID makes it cancellable.
#[tauri::command(async)]
pub(crate) fn sftp_delete_dir(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
    transfer_id: Option<u32>,
) -> impl std::future::Future<Output = Result<SftpDeleteResult, String>> + Send + use<'_> {
    Box::pin(sftp_delete_dir_inner(
        state,
        connection_id,
        path,
        transfer_id,
    ))
}

/// One entry of a folder tree: its path, whether it is a folder, and the index
/// of the folder that holds it. Entries are appended after their folder, so
/// walking the list backwards removes every entry before its folder.
struct WalkNode {
    path: String,
    is_dir: bool,
    parent: Option<usize>,
}

async fn sftp_delete_dir_inner(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
    transfer_id: Option<u32>,
) -> Result<SftpDeleteResult, String> {
    let root = validated_path(&path)?;
    if root == "/" {
        return Err("The root folder cannot be deleted".to_string());
    }
    let registered = require_session(&state, &connection_id, transfer_id)?;
    let token = registered.token();
    let handle = &registered.handle;
    let _lease =
        crate::acquire_s3_mutation_cancellable(subtree_scopes(&connection_id, &root), &token)
            .await?;
    let context = format!("delete folder {}", root);
    let attrs = call(
        handle,
        &token,
        &context,
        handle.sftp.symlink_metadata(root.clone()),
    )
    .await
    .map_err(|err| match err {
        CallError::NotFound => format!("Folder not found: {}", root),
        other => other.into_message(&root),
    })?;
    if is_symlink(&attrs) {
        return Err(format!(
            "Remote path is a symbolic link and is not followed; delete it as a file: {}",
            root
        ));
    }
    if !is_dir(&attrs) {
        return Err(format!("Remote path is not a folder: {}", root));
    }
    // Resolve intermediate symlinks before the protected-folder check, so an
    // alias of home is refused the same way home is. The server's answer may carry a
    // trailing slash, so it is normalized and validated before the comparison. Both
    // the requested root and the resolved path are guarded.
    let canonical = call(
        handle,
        &token,
        &context,
        handle.sftp.canonicalize(root.clone()),
    )
    .await
    .map_err(|err| err.into_message(&root))?;
    let canonical = validated_path(without_trailing_slashes(&canonical))?;
    refuse_protected_folder(&root, &handle.home)?;
    refuse_protected_folder(&canonical, &handle.home)?;

    // Walk the whole tree before deleting anything, so an over-limit tree is
    // refused with nothing removed.
    let mut nodes = vec![WalkNode {
        path: root.clone(),
        is_dir: true,
        parent: None,
    }];
    let mut cursor = 0usize;
    while let Some((folder, folder_is_dir)) = nodes
        .get(cursor)
        .map(|node| (node.path.clone(), node.is_dir))
    {
        if folder_is_dir {
            // A folder past the limit stops the read early. Every such folder
            // fails the count below too, since the walk already holds the root.
            let listed = read_folder(
                handle,
                &token,
                &context,
                &folder,
                Ceiling::Refuse(MAX_PREFIX_TRANSACTION_OBJECTS.saturating_sub(nodes.len())),
                &|_: &str| Ok(()),
            )
            .await
            .map_err(|failure| match failure {
                FolderFailure::Call(err) => err.into_message(&folder),
                FolderFailure::Refused(message) => message,
                FolderFailure::Overflow => format!(
                    "Folder holds more than {} entries; nothing was deleted",
                    MAX_PREFIX_TRANSACTION_OBJECTS
                ),
            })?;
            let mut names = Vec::with_capacity(listed.rows.len());
            for (name, attrs) in listed.rows {
                // READDIR attributes are lstat results on OpenSSH, but the
                // protocol does not promise that. Only "not a folder" is
                // trusted from them: a link reported as a folder is checked
                // again below, so the walk never descends through a link.
                let surely_not_dir = surely_not_a_dir(attrs.permissions);
                names.push((name, surely_not_dir));
            }
            if nodes.len() + names.len() > MAX_PREFIX_TRANSACTION_OBJECTS {
                return Err(format!(
                    "Folder holds more than {} entries; nothing was deleted",
                    MAX_PREFIX_TRANSACTION_OBJECTS
                ));
            }
            for (name, surely_not_dir) in names {
                if name.contains(REPLACEMENT_CHAR) {
                    return Err(UNDECODABLE_ENTRY.to_string());
                }
                let child = join_remote(&folder, &name).map_err(|err| {
                    format!(
                        "Folder contains an entry whose name is not a single path segment; nothing was deleted ({})",
                        err
                    )
                })?;
                let child_is_dir = if surely_not_dir {
                    false
                } else {
                    let child_attrs = call(
                        handle,
                        &token,
                        &context,
                        handle.sftp.symlink_metadata(child.clone()),
                    )
                    .await
                    .map_err(|err| match err {
                        CallError::NotFound => format!(
                            "Entry changed during the walk; nothing was deleted: {}",
                            child
                        ),
                        other => other.into_message(&child),
                    })?;
                    is_dir(&child_attrs)
                };
                nodes.push(WalkNode {
                    is_dir: child_is_dir,
                    path: child,
                    parent: Some(cursor),
                });
            }
        }
        cursor += 1;
    }

    // Children before folders. A child that could not be removed blocks each
    // ancestor, so a folder is reported as removed only when it is gone.
    let total = nodes.len();
    let mut blocked = vec![false; total];
    let mut failed = Vec::new();
    let mut removed = 0usize;
    let mut interrupted = None;
    for (index, node) in nodes.iter().enumerate().rev() {
        if blocked.get(index).copied().unwrap_or(false) {
            failed.push(SftpDeleteFailure {
                path: node.path.clone(),
                error: NOT_REMOVED_BLOCKED.to_string(),
            });
            block_parent(&mut blocked, node.parent);
            continue;
        }
        let outcome = if node.is_dir {
            call(
                handle,
                &token,
                &context,
                handle.sftp.remove_dir(node.path.clone()),
            )
            .await
        } else {
            call(
                handle,
                &token,
                &context,
                handle.sftp.remove_file(node.path.clone()),
            )
            .await
        };
        match outcome {
            Ok(()) => removed += 1,
            Err(CallError::Cancelled) => {
                interrupted = Some(cancelled_error());
                break;
            }
            Err(err @ CallError::Lost(_)) => return Err(abort_message(err, removed)),
            Err(err) => {
                failed.push(SftpDeleteFailure {
                    path: node.path.clone(),
                    error: err.into_message(&node.path),
                });
                block_parent(&mut blocked, node.parent);
            }
        }
    }
    if let Some(reason) = interrupted {
        // The root is processed last, so an interrupted walk always leaves it in place.
        failed.push(SftpDeleteFailure {
            path: root,
            error: format!(
                "{}; {} of {} entries were deleted and the folder still exists",
                reason, removed, total
            ),
        });
        return Ok(SftpDeleteResult {
            deleted: Vec::new(),
            failed,
        });
    }
    if failed.is_empty() {
        return Ok(SftpDeleteResult {
            deleted: vec![root],
            failed,
        });
    }
    Ok(SftpDeleteResult {
        deleted: Vec::new(),
        failed,
    })
}

/// Return a bounded preview of one remote file, planned like an S3 preview.
#[tauri::command(async)]
pub(crate) fn sftp_preview(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
) -> impl std::future::Future<Output = Result<PreviewResponse, String>> + Send + use<'_> {
    Box::pin(sftp_preview_inner(state, connection_id, path))
}

async fn sftp_preview_inner(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<PreviewResponse, String> {
    let path = validated_path(&path)?;
    let registered = require_session(&state, &connection_id, None)?;
    let token = registered.token();
    let handle = &registered.handle;
    let context = format!("preview {}", path);
    let link = call(
        handle,
        &token,
        &context,
        handle.sftp.symlink_metadata(path.clone()),
    )
    .await
    .map_err(|err| err.into_message(&path))?;
    // A symlink is resolved once, so its target's kind decides what is read.
    let attrs = if is_symlink(&link) {
        call(handle, &token, &context, handle.sftp.metadata(path.clone()))
            .await
            .map_err(|err| err.into_message(&path))?
    } else {
        link
    };
    match kind_of(attrs.permissions) {
        SftpEntryKind::File => {}
        SftpEntryKind::Dir => return Err(format!("Remote path is a folder, not a file: {}", path)),
        // Opening a FIFO or device would block the server, so only regular files are read.
        SftpEntryKind::Symlink | SftpEntryKind::Other => {
            return Err(format!("Remote path is not a regular file: {}", path))
        }
    }
    let total_size = attrs.size.ok_or_else(|| {
        format!(
            "Preview is unavailable because the size of {} is unknown",
            path
        )
    })?;
    let total = i64::try_from(total_size).unwrap_or(i64::MAX);
    let name = leaf_name(&path);
    let guessed = guess_content_type(&name);
    // A file of unknown type is read as text, and answered as text only when its
    // bytes look like text. A known binary extension is never read this way.
    let probe = guessed == "application/octet-stream" && !is_known_binary_name(&name);
    let read_type = if probe { "text/plain" } else { guessed };
    if plan_preview(read_type, total) != PreviewPlan::Read {
        return Ok(unsupported_preview(guessed, total));
    }
    let file = call(handle, &token, &context, handle.sftp.open(path.clone()))
        .await
        .map_err(|err| err.into_message(&path))?;
    // A read that times out goes through the shared classifier, which closes the
    // socket, so the failure is reported as a lost connection below. The file handle
    // closes when `reader` drops. read_preview_body enforces the per-type cap and
    // honours the cancel token.
    let mut reader = TimeoutWatch {
        inner: file,
        on_timeout: |err: &io::Error| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                map_sftp_error(handle, &context, err),
            )
        },
    };
    let body = read_preview_body(&mut reader, read_type, &token)
        .await
        .map_err(|message| {
            if message == cancelled_error() || !handle.is_lost() {
                message
            } else {
                format!("{}: preview {}", SFTP_CONNECTION_LOST, path)
            }
        })?;
    if probe && !looks_like_text(&body.bytes, body.truncated) {
        return Ok(unsupported_preview(guessed, total));
    }
    let content_type = read_type.to_string();
    let is_text = is_text_content_type(&content_type);
    let data = if is_text {
        String::from_utf8_lossy(&body.bytes).into_owned()
    } else {
        B64.encode(&body.bytes)
    };
    Ok(PreviewResponse {
        content_type,
        data,
        is_text,
        truncated: body.truncated,
        total_size: total,
    })
}

/// Why one SFTP call did not produce its value.
pub(super) enum CallError {
    /// The transfer was cancelled or the session was disconnected mid-call.
    Cancelled,
    /// The server reported that the path does not exist.
    NotFound,
    /// The SSH transport closed. The message starts with `SFTP connection lost`.
    Lost(String),
    /// Any other failure, with its context.
    Failed(String),
}

impl CallError {
    /// The message the webview shows when this failure ends the command.
    pub(super) fn into_message(self, path: &str) -> String {
        match self {
            CallError::Cancelled => cancelled_error(),
            CallError::NotFound => format!("Remote path not found: {}", path),
            CallError::Lost(message) | CallError::Failed(message) => message,
        }
    }
}

/// Race one future against the cancel token. A cancel wins at once, and the future
/// is dropped unanswered.
pub(super) async fn race<T, F>(token: &CancelToken, future: F) -> Result<T, CallError>
where
    F: Future<Output = T>,
{
    tokio::select! {
        biased;
        _ = token.cancelled() => Err(CallError::Cancelled),
        outcome = future => Ok(outcome),
    }
}

/// Run one SFTP call, racing it against the cancel token and classifying a failure.
pub(super) async fn call<T, F>(
    handle: &SftpHandle,
    token: &CancelToken,
    context: &str,
    future: F,
) -> Result<T, CallError>
where
    F: Future<Output = Result<T, SftpError>>,
{
    race(token, future)
        .await?
        .map_err(|err| classify(handle, context, &err))
}

async fn read_folder_fallback(
    handle: &SftpHandle,
    token: &CancelToken,
    path: &str,
    ceiling: Ceiling,
    check: &(dyn Fn(&str) -> Result<(), String> + Sync),
    fail: &(dyn Fn(&SftpError) -> CallError + Sync),
) -> Result<Listed<FileAttributes>, FolderFailure> {
    let dir = race(token, handle.sftp.read_dir(path.to_string()))
        .await
        .map_err(FolderFailure::Call)?
        .map_err(|err| FolderFailure::Call(fail(&err)))?;
    let mut acc = Accumulator::new(ceiling);
    acc.push(
        dir.map(|entry| (entry.file_name(), entry.metadata()))
            .collect(),
        check,
    )?;
    Ok(acc.finish())
}

/// Read one folder. The listing channel does the reads when the server accepted
/// it. Otherwise `SftpSession::read_dir` does, and its entries go through the same
/// accumulator, so the ceiling and the name check behave the same either way.
pub(super) async fn read_folder(
    handle: &SftpHandle,
    token: &CancelToken,
    context: &str,
    path: &str,
    ceiling: Ceiling,
    check: &(dyn Fn(&str) -> Result<(), String> + Sync),
) -> Result<Listed<FileAttributes>, FolderFailure> {
    let channel_broken = AtomicBool::new(false);
    let fail = |err: &SftpError| {
        if !matches!(err, SftpError::Status(_)) {
            channel_broken.store(true, Ordering::Relaxed);
        }
        classify(handle, context, err)
    };
    match listing_channel(handle, token)
        .await
        .map_err(FolderFailure::Call)?
    {
        Some(channel) => match read_batches(channel, token, path, ceiling, check, &fail).await {
            Err(FolderFailure::Call(CallError::Failed(_)))
                if !handle.is_lost() && channel_broken.load(Ordering::Relaxed) =>
            {
                mark_listing_channel_unavailable(handle).await;
                read_folder_fallback(handle, token, path, ceiling, check, &fail).await
            }
            other => other,
        },
        None => read_folder_fallback(handle, token, path, ceiling, check, &fail).await,
    }
}

pub(super) fn classify(handle: &SftpHandle, context: &str, err: &SftpError) -> CallError {
    let message = map_sftp_error(handle, context, err);
    if handle.is_lost() {
        CallError::Lost(message)
    } else if matches!(err, SftpError::Status(status) if status.status_code == StatusCode::NoSuchFile)
    {
        CallError::NotFound
    } else {
        CallError::Failed(message)
    }
}

/// The message for a command that stopped on a cancelled or lost call. The
/// lost-connection message keeps its prefix and reports how far the batch got.
fn abort_message(err: CallError, confirmed: usize) -> String {
    match err {
        CallError::Lost(message) => format!(
            "{} ({} path(s) deleted before the connection closed)",
            message, confirmed
        ),
        CallError::Cancelled => cancelled_error(),
        CallError::NotFound => format!("Remote path not found; {} path(s) deleted", confirmed),
        CallError::Failed(message) => message,
    }
}

/// Warning for a replaced file whose backup could not be removed.
pub(super) fn leftover_backup_warning(path: &str, backup: &str) -> String {
    format!(
        "{} was replaced, but the previous version could not be removed and is still on the server at {}. Delete it once it is no longer needed.",
        path, backup
    )
}

/// Refusal for a target that already exists. The webview treats only errors that
/// start with this text as a conflict (`SFTP_ALREADY_EXISTS` in `src/sftp.ts`).
pub(super) const ALREADY_EXISTS_PREFIX: &str = "Remote path already exists: ";

pub(super) fn already_exists(path: &str) -> String {
    format!("{}{}", ALREADY_EXISTS_PREFIX, path)
}

/// Validate a remote path, then refuse one whose name the decoder replaced.
pub(super) fn validated_path(path: &str) -> Result<String, String> {
    let path = normalize_remote_path(path)?;
    if path.contains(REPLACEMENT_CHAR) {
        return Err(UNDECODABLE_PATH.to_string());
    }
    Ok(path)
}

/// The file type of a mode word, from its type bits. A mode without a known
/// type is `Other`, and so is a missing mode.
pub(super) fn kind_of(mode: Option<u32>) -> SftpEntryKind {
    match mode.map(|mode| mode & S_IFMT) {
        Some(S_IFDIR) => SftpEntryKind::Dir,
        Some(S_IFREG) => SftpEntryKind::File,
        Some(S_IFLNK) => SftpEntryKind::Symlink,
        _ => SftpEntryKind::Other,
    }
}

pub(super) fn is_dir(attrs: &FileAttributes) -> bool {
    matches!(kind_of(attrs.permissions), SftpEntryKind::Dir)
}

pub(super) fn is_symlink(attrs: &FileAttributes) -> bool {
    matches!(kind_of(attrs.permissions), SftpEntryKind::Symlink)
}

/// Build one entry. The permission bits are the mode without its type bits,
/// which `kind` already reports.
fn entry_from(name: String, path: String, attrs: &FileAttributes) -> SftpEntry {
    let name_lossy = name.contains(REPLACEMENT_CHAR);
    SftpEntry {
        kind: kind_of(attrs.permissions),
        size: attrs.size,
        mtime: attrs.mtime.map(u64::from),
        permissions: attrs.permissions.map(|mode| mode & 0o7777),
        uid: attrs.uid,
        gid: attrs.gid,
        owner: attrs.user.clone(),
        group: attrs.group.clone(),
        name_lossy,
        name,
        path,
    }
}

/// The last segment of a validated path. The root is named `/`.
fn leaf_name(path: &str) -> String {
    match split_parent(path) {
        Ok((_, leaf)) => leaf,
        Err(_) => "/".to_string(),
    }
}

/// Refuse a recursive delete of `/`, of the home directory, or of any folder
/// that contains home. `canonical` is the resolved path and `home` the canonical
/// home directory of the session. Both are compared without trailing slashes, so
/// a server that reports `/home/u/` cannot slip past the check.
fn refuse_protected_folder(canonical: &str, home: &str) -> Result<(), String> {
    let canonical = without_trailing_slashes(canonical);
    let home = without_trailing_slashes(home);
    if canonical == "/" {
        return Err("The root folder cannot be deleted".to_string());
    }
    if canonical == home {
        return Err("The home directory cannot be deleted".to_string());
    }
    if home.starts_with(&format!("{}/", canonical)) {
        return Err("A folder that contains the home directory cannot be deleted".to_string());
    }
    Ok(())
}

/// `path` without trailing slashes. The root stays `/`.
fn without_trailing_slashes(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        "/"
    } else {
        trimmed
    }
}

/// Lease scopes for a path and everything under it: the exact key, and the prefix
/// `path/`. The slash keeps a sibling such as `/a/bc` out of the scope of `/a/b`.
/// The root's prefix is `/`, which every absolute path starts with.
pub(super) fn subtree_scopes(connection_id: &str, path: &str) -> Vec<S3MutationScope> {
    let prefix = if path == "/" {
        "/".to_string()
    } else {
        format!("{}/", path)
    };
    vec![
        S3MutationScope::key(connection_id, LEASE_NAMESPACE, path),
        S3MutationScope::prefix(connection_id, LEASE_NAMESPACE, &prefix),
    ]
}

/// Lease scopes for a batch delete, or `None` when there is nothing to delete. An
/// empty batch takes no lease, because a lease needs at least one scope.
fn delete_lease_scopes(connection_id: &str, targets: &[String]) -> Option<Vec<S3MutationScope>> {
    if targets.is_empty() {
        return None;
    }
    Some(
        targets
            .iter()
            .map(|path| S3MutationScope::key(connection_id, LEASE_NAMESPACE, path))
            .collect(),
    )
}

/// Whether a READDIR mode proves the entry is not a folder. Only a mode with type
/// bits counts: a mode without them says nothing about the type.
fn surely_not_a_dir(mode: Option<u32>) -> bool {
    mode.is_some_and(|mode| {
        (mode & S_IFMT) != 0 && !matches!(kind_of(Some(mode)), SftpEntryKind::Dir)
    })
}

/// Reader adapter for a preview read. A read that times out is passed to
/// `on_timeout`, whose error replaces it. Other reads pass through unchanged.
struct TimeoutWatch<R, F> {
    inner: R,
    on_timeout: F,
}

impl<R, F> tokio::io::AsyncRead for TimeoutWatch<R, F>
where
    R: tokio::io::AsyncRead + Unpin,
    F: FnMut(&io::Error) -> io::Error + Unpin,
{
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_read(cx, buf) {
            Poll::Ready(Err(err)) if err.kind() == io::ErrorKind::TimedOut => {
                Poll::Ready(Err((this.on_timeout)(&err)))
            }
            other => other,
        }
    }
}

fn block_parent(blocked: &mut [bool], parent: Option<usize>) {
    if let Some(flag) = parent.and_then(|index| blocked.get_mut(index)) {
        *flag = true;
    }
}

/// The content type a preview gives a file, from its name. It starts from the
/// webview's upload table in `guessContentType` (`src/transfers.ts`) and adds
/// text extensions for preview. SFTP stores no content type, so the two tables
/// can differ for the text extensions added here.
fn guess_content_type(name: &str) -> &'static str {
    let extension = name
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" => "application/javascript",
        "json" => "application/json",
        "xml" => "application/xml",
        "txt" => "text/plain",
        "csv" => "text/csv",
        "md" | "markdown" => "text/markdown",
        "tsv" => "text/tab-separated-values",
        // Source, config, and log files. Each is plain text, so a text/* type
        // lets the preview read it.
        "log" | "yaml" | "yml" | "toml" | "ini" | "conf" | "cfg" | "env" | "properties" | "sh"
        | "bash" | "zsh" | "py" | "rb" | "pl" | "php" | "rs" | "go" | "c" | "h" | "cpp" | "hpp"
        | "java" | "kt" | "swift" | "ts" | "tsx" | "jsx" | "mjs" | "cjs" | "sql" | "diff"
        | "patch" | "rst" | "tex" => "text/plain",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "gz" => "application/gzip",
        "tar" => "application/x-tar",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => "application/octet-stream",
    }
}

/// Extensions whose files are binary by convention. A name with one of these is
/// never read as a possible text file, even when its bytes happen to be text.
const KNOWN_BINARY_EXTENSIONS: &[&str] = &[
    "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "tar", "exe", "dll", "so", "dylib", "bin", "iso",
    "img", "dmg", "deb", "rpm", "jar", "class", "o", "a", "pyc", "mp3", "mp4", "mov", "avi", "mkv",
    "wav", "flac", "ogg", "woff", "woff2", "ttf", "otf", "sqlite", "sqlite3", "db", "pdf", "png",
    "jpg", "jpeg", "gif", "webp", "ico", "webm", "bmp", "tif", "tiff", "heic", "avif", "wasm",
    "zst", "lz4", "lzma", "cab", "msi", "apk", "appimage", "flatpak", "docx", "xlsx", "pptx",
    "odt", "ods", "odp", "epub", "parquet", "avro", "orc", "m4a", "m4v", "aac", "psd", "ttc",
    "eot",
];

/// Whether a name's extension is one of the known binary extensions.
fn is_known_binary_name(name: &str) -> bool {
    name.rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .is_some_and(|extension| KNOWN_BINARY_EXTENSIONS.contains(&extension.as_str()))
}

/// Whether bytes read from a file of unknown type are text. A NUL byte means
/// binary. The bytes must be valid UTF-8, except that when `truncated` is true
/// the read stopped at the preview cap, so an incomplete character at the very
/// end is allowed. An empty file is text.
fn looks_like_text(bytes: &[u8], truncated: bool) -> bool {
    if bytes.contains(&0) {
        return false;
    }
    match std::str::from_utf8(bytes) {
        Ok(_) => true,
        // `error_len() == None` means the input ended inside a character.
        Err(err) => truncated && err.error_len().is_none(),
    }
}

/// The answer for a file the preview cannot show: no data and the type the name gives.
fn unsupported_preview(content_type: &str, total_size: i64) -> PreviewResponse {
    PreviewResponse {
        content_type: content_type.to_string(),
        data: String::new(),
        is_text: false,
        truncated: false,
        total_size,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bounded_cleanup_abandons_a_request_that_never_answers() {
        let started = std::time::Instant::now();
        let outcome = bounded_cleanup(
            Duration::from_millis(20),
            std::future::pending::<Result<(), ()>>(),
        )
        .await;
        assert!(matches!(outcome, CleanupOutcome::TimedOut));
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn bounded_cleanup_reports_done_for_a_successful_request() {
        let outcome = bounded_cleanup(Duration::from_secs(1), async { Ok::<(), ()>(()) }).await;
        assert!(matches!(outcome, CleanupOutcome::Done));
    }

    #[tokio::test]
    async fn bounded_cleanup_reports_failed_for_a_request_error() {
        let outcome = bounded_cleanup(Duration::from_secs(1), async { Err::<(), ()>(()) }).await;
        assert!(matches!(outcome, CleanupOutcome::Failed));
    }

    #[test]
    fn kind_reads_the_file_type_bits_and_ignores_permissions() {
        assert!(matches!(kind_of(Some(0o040755)), SftpEntryKind::Dir));
        assert!(matches!(kind_of(Some(0o100644)), SftpEntryKind::File));
        assert!(matches!(kind_of(Some(0o120777)), SftpEntryKind::Symlink));
        assert!(matches!(kind_of(Some(0o010644)), SftpEntryKind::Other));
        assert!(matches!(kind_of(Some(0o140755)), SftpEntryKind::Other));
        assert!(matches!(kind_of(Some(0o000755)), SftpEntryKind::Other));
        assert!(matches!(kind_of(None), SftpEntryKind::Other));
    }

    #[test]
    fn content_type_follows_the_webview_table_and_ignores_case() {
        assert_eq!(guess_content_type("photo.PNG"), "image/png");
        assert_eq!(guess_content_type("a.b.jpeg"), "image/jpeg");
        assert_eq!(guess_content_type("notes.txt"), "text/plain");
        assert_eq!(guess_content_type("archive.tar.gz"), "application/gzip");
        assert_eq!(guess_content_type("README"), "application/octet-stream");
        assert_eq!(guess_content_type("bundle.bmp"), "image/bmp");
        assert_eq!(guess_content_type("photo.AVIF"), "image/avif");
        assert_eq!(guess_content_type(".png"), "image/png");
    }

    #[test]
    fn text_extensions_are_typed_as_text_in_any_case() {
        assert_eq!(guess_content_type("NOTES.md"), "text/markdown");
        assert_eq!(guess_content_type("guide.Markdown"), "text/markdown");
        assert_eq!(guess_content_type("app.log"), "text/plain");
        assert_eq!(guess_content_type("ci.YAML"), "text/plain");
        assert_eq!(guess_content_type("deploy.sh"), "text/plain");
        assert_eq!(guess_content_type("main.rs"), "text/plain");
        assert_eq!(guess_content_type("Component.TSX"), "text/plain");
        assert_eq!(guess_content_type("patch.diff"), "text/plain");
        assert_eq!(
            guess_content_type("export.tsv"),
            "text/tab-separated-values"
        );
        assert_eq!(guess_content_type(".env"), "text/plain");
    }

    #[test]
    fn names_without_a_known_text_type_stay_octet_stream() {
        assert_eq!(guess_content_type("README"), "application/octet-stream");
        assert_eq!(guess_content_type(".bashrc"), "application/octet-stream");
        assert_eq!(
            guess_content_type("notes.weird"),
            "application/octet-stream"
        );
    }

    #[test]
    fn known_binary_names_are_never_probed_as_text() {
        assert!(is_known_binary_name("data.bin"));
        assert!(is_known_binary_name("backup.SQLITE"));
        assert!(is_known_binary_name("disk.iso"));
        assert!(is_known_binary_name("photo.bmp"));
        assert!(!is_known_binary_name("notes.weird"));
        assert!(!is_known_binary_name(".bashrc"));
        assert!(!is_known_binary_name("README"));
    }

    #[test]
    fn plain_ascii_and_utf8_multibyte_text_looks_like_text() {
        assert!(looks_like_text(b"hello world\n", false));
        assert!(looks_like_text("héllo 名前 🦀\n".as_bytes(), false));
        assert!(looks_like_text("héllo 名前 🦀\n".as_bytes(), true));
    }

    #[test]
    fn a_nul_byte_is_never_text() {
        assert!(!looks_like_text(b"abc\0def", false));
        assert!(!looks_like_text(b"\0", true));
    }

    #[test]
    fn invalid_utf8_is_not_text() {
        assert!(!looks_like_text(&[0x66, 0xff, 0x67], false));
        // A lead byte followed by a non-continuation byte is invalid, not incomplete.
        assert!(!looks_like_text(&[0xc3, 0x28], false));
        assert!(!looks_like_text(&[0xc3, 0x28], true));
    }

    #[test]
    fn a_character_cut_at_the_read_cap_is_text_only_when_truncated() {
        let cut = &"名".as_bytes()[..2];
        assert!(looks_like_text(cut, true));
        assert!(!looks_like_text(cut, false));
    }

    #[test]
    fn an_invalid_byte_before_the_cut_is_not_excused_by_truncation() {
        assert!(!looks_like_text(&[0x61, 0xff, 0xe5, 0x90], true));
    }

    #[test]
    fn empty_content_is_text() {
        assert!(looks_like_text(&[], false));
        assert!(looks_like_text(&[], true));
    }

    #[test]
    fn leaf_name_is_the_last_segment_and_the_root_is_slash() {
        assert_eq!(leaf_name("/a/b c.txt"), "b c.txt");
        assert_eq!(leaf_name("/x"), "x");
        assert_eq!(leaf_name("/"), "/");
    }

    #[test]
    fn a_path_with_the_replacement_character_is_refused_before_any_call() {
        assert_eq!(validated_path("/a/b").expect("plain path"), "/a/b");
        assert_eq!(
            validated_path("/a/lossy-\u{FFFD}").expect_err("lossy path"),
            UNDECODABLE_PATH
        );
        // Ordinary validation still runs first.
        assert_eq!(
            validated_path("relative\u{FFFD}").expect_err("relative"),
            "Remote path must be absolute"
        );
    }

    #[test]
    fn protected_folders_are_root_home_and_the_ancestors_of_home() {
        let home = "/home/u";
        assert!(refuse_protected_folder("/", home).is_err());
        assert!(refuse_protected_folder("/home/u", home).is_err());
        assert!(refuse_protected_folder("/home", home).is_err());
        assert!(refuse_protected_folder("/home/u/sub", home).is_ok());
        assert!(refuse_protected_folder("/home/u2", home).is_ok());
        assert!(refuse_protected_folder("/home/uu", home).is_ok());
        assert!(refuse_protected_folder("/srv", home).is_ok());
    }

    #[test]
    fn backup_names_are_hidden_siblings_with_sixteen_hex_digits() {
        let leaf = backup_leaf("report.txt", 0xabc).expect("short name");
        assert_eq!(leaf, ".report.txt.s3sk-bak-0000000000000abc");
        let hex = leaf.rsplit('-').next().unwrap_or_default();
        assert_eq!(hex.len(), 16);
        assert!(hex.bytes().all(|byte| byte.is_ascii_hexdigit()));
    }

    #[test]
    fn backup_names_refuse_a_leaf_that_would_exceed_the_name_limit() {
        assert!(backup_leaf(&"a".repeat(200), 1).is_some());
        assert!(backup_leaf(&"a".repeat(255), 1).is_none());
    }

    #[test]
    fn a_block_marks_only_its_parent_and_ignores_the_root() {
        let mut blocked = vec![false, false, false];
        block_parent(&mut blocked, Some(0));
        assert_eq!(blocked, vec![true, false, false]);
        block_parent(&mut blocked, None);
        block_parent(&mut blocked, Some(99));
        assert_eq!(blocked, vec![true, false, false]);
    }

    type StepLog = std::cell::RefCell<Vec<(String, String)>>;

    /// Record one rename step and return its index in the log.
    fn log_step(log: &StepLog, from: String, to: String) -> usize {
        let mut calls = log.borrow_mut();
        calls.push((from, to));
        calls.len() - 1
    }

    fn new_token() -> crate::s3::CancelToken {
        std::sync::Arc::new(crate::s3::CancelFlag::default())
    }

    const SOURCE: &str = "/d/new";
    const TARGET: &str = "/d/old";
    const BACKUP: &str = "/d/.old.s3sk-bak-1";

    #[tokio::test]
    async fn a_cancel_after_the_first_swap_rename_still_runs_the_second() {
        let token = new_token();
        let log = StepLog::default();
        let result = run_swap(&token, SOURCE, TARGET, BACKUP, |from, to| {
            if log_step(&log, from, to) == 0 {
                token.cancel();
            }
            std::future::ready(Ok(()))
        })
        .await;
        assert_eq!(result, Ok(()));
        assert_eq!(
            *log.borrow(),
            vec![
                (TARGET.to_string(), BACKUP.to_string()),
                (SOURCE.to_string(), TARGET.to_string()),
            ]
        );
    }

    #[tokio::test]
    async fn a_cancel_before_the_second_rename_fails_still_restores_the_target() {
        let token = new_token();
        let log = StepLog::default();
        let result = run_swap(&token, SOURCE, TARGET, BACKUP, |from, to| {
            let step = log_step(&log, from, to);
            if step == 0 {
                token.cancel();
            }
            std::future::ready(if step == 1 {
                Err(CallError::Failed("boom".to_string()))
            } else {
                Ok(())
            })
        })
        .await;
        assert_eq!(result, Err(cancelled_error()));
        let calls = log.borrow();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[2], (BACKUP.to_string(), TARGET.to_string()));
    }

    #[tokio::test]
    async fn a_swap_refuses_to_start_once_cancelled() {
        let token = new_token();
        token.cancel();
        let log = StepLog::default();
        let result = run_swap(&token, SOURCE, TARGET, BACKUP, |from, to| {
            log_step(&log, from, to);
            std::future::ready(Ok(()))
        })
        .await;
        assert_eq!(result, Err(cancelled_error()));
        assert!(log.borrow().is_empty());
    }

    #[tokio::test]
    async fn a_failed_first_rename_stops_the_swap_without_a_rollback() {
        let token = new_token();
        let log = StepLog::default();
        let result = run_swap(&token, SOURCE, TARGET, BACKUP, |from, to| {
            log_step(&log, from, to);
            std::future::ready(Err(CallError::Failed("nope".to_string())))
        })
        .await;
        assert_eq!(result, Err("nope".to_string()));
        assert_eq!(log.borrow().len(), 1);
    }

    #[tokio::test]
    async fn a_failed_second_rename_restores_the_target_and_reports_its_error() {
        let token = new_token();
        let log = StepLog::default();
        let result = run_swap(&token, SOURCE, TARGET, BACKUP, |from, to| {
            let step = log_step(&log, from, to);
            std::future::ready(if step == 1 {
                Err(CallError::Failed("boom".to_string()))
            } else {
                Ok(())
            })
        })
        .await;
        assert_eq!(result, Err("boom".to_string()));
        let calls = log.borrow();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[2], (BACKUP.to_string(), TARGET.to_string()));
    }

    #[tokio::test]
    async fn a_missing_destination_folder_is_named_when_the_second_rename_finds_none() {
        let token = new_token();
        let log = StepLog::default();
        let result = run_swap(&token, SOURCE, TARGET, BACKUP, |from, to| {
            let step = log_step(&log, from, to);
            std::future::ready(if step == 1 {
                Err(CallError::NotFound)
            } else {
                Ok(())
            })
        })
        .await;
        assert_eq!(
            result,
            Err("Destination folder not found for /d/old".to_string())
        );
    }

    #[tokio::test]
    async fn a_failed_restore_keeps_the_backup_path_in_the_message() {
        let token = new_token();
        let log = StepLog::default();
        let result = run_swap(&token, SOURCE, TARGET, BACKUP, |from, to| {
            let step = log_step(&log, from, to);
            std::future::ready(match step {
                1 => Err(CallError::Failed("boom".to_string())),
                2 => Err(CallError::Failed("restore failed".to_string())),
                _ => Ok(()),
            })
        })
        .await;
        let message = result.expect_err("the swap failed");
        assert!(message.contains("boom"), "{message}");
        assert!(
            message.contains(&format!("kept at {}", BACKUP)),
            "{message}"
        );
    }

    /// A reader that returns scripted reads, so a test controls each one.
    struct ScriptedRead(std::collections::VecDeque<std::io::Result<Vec<u8>>>);

    impl tokio::io::AsyncRead for ScriptedRead {
        fn poll_read(
            mut self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            use std::task::Poll;
            match self.0.pop_front() {
                Some(Ok(bytes)) => {
                    buf.put_slice(&bytes);
                    Poll::Ready(Ok(()))
                }
                Some(Err(err)) => Poll::Ready(Err(err)),
                None => Poll::Ready(Ok(())),
            }
        }
    }

    #[tokio::test]
    async fn a_timed_out_preview_read_goes_through_the_mapper_and_other_errors_do_not() {
        use tokio::io::AsyncReadExt;
        let mapped = std::cell::Cell::new(0usize);
        let reader = ScriptedRead(std::collections::VecDeque::from(vec![
            Ok(b"abc".to_vec()),
            Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "slow")),
            Err(std::io::Error::other("broken")),
        ]));
        let mut watch = TimeoutWatch {
            inner: reader,
            on_timeout: |err: &std::io::Error| {
                mapped.set(mapped.get() + 1);
                std::io::Error::new(std::io::ErrorKind::TimedOut, format!("mapped: {}", err))
            },
        };
        let mut buf = [0u8; 8];
        let read = watch.read(&mut buf).await.expect("first read");
        assert_eq!(&buf[..read], b"abc");
        let timed_out = watch.read(&mut buf).await.expect_err("timed out");
        assert_eq!(timed_out.kind(), std::io::ErrorKind::TimedOut);
        assert_eq!(timed_out.to_string(), "mapped: slow");
        let other = watch.read(&mut buf).await.expect_err("other error");
        assert_eq!(other.to_string(), "broken");
        assert_eq!(mapped.get(), 1);
    }

    #[tokio::test]
    async fn a_subtree_lease_covers_its_children_and_not_a_sibling_with_the_same_prefix() {
        let connection = "conn-subtree-lease-test";
        let held = crate::acquire_s3_mutation(subtree_scopes(connection, "/a/b"))
            .await
            .expect("first lease");
        let sibling = tokio::time::timeout(
            std::time::Duration::from_millis(200),
            crate::acquire_s3_mutation(subtree_scopes(connection, "/a/bc")),
        )
        .await;
        assert!(matches!(sibling, Ok(Ok(_))), "/a/bc is not under /a/b");
        let child = tokio::time::timeout(
            std::time::Duration::from_millis(200),
            crate::acquire_s3_mutation(subtree_scopes(connection, "/a/b/c")),
        )
        .await;
        assert!(child.is_err(), "/a/b/c is under /a/b and must wait");
        drop(held);
    }

    #[test]
    fn an_empty_delete_takes_no_lease() {
        assert!(delete_lease_scopes("conn", &[]).is_none());
        assert_eq!(
            delete_lease_scopes("conn", &["/a".to_string()]).map(|scopes| scopes.len()),
            Some(1)
        );
    }

    #[test]
    fn trailing_slashes_are_stripped_and_root_stays_root() {
        assert_eq!(without_trailing_slashes("/home/u/"), "/home/u");
        assert_eq!(without_trailing_slashes("/home/u//"), "/home/u");
        assert_eq!(without_trailing_slashes("/"), "/");
        assert_eq!(without_trailing_slashes("//"), "/");
    }

    #[test]
    fn a_trailing_slash_does_not_hide_home_or_its_ancestors() {
        let home = "/home/u/";
        assert!(refuse_protected_folder("/home/u", home).is_err());
        assert!(refuse_protected_folder("/home/u/", "/home/u").is_err());
        assert!(refuse_protected_folder("/home/", home).is_err());
        assert!(refuse_protected_folder("/", "/home/u/").is_err());
        assert!(refuse_protected_folder("/home/u/sub/", home).is_ok());
        assert!(refuse_protected_folder("/home/u2/", home).is_ok());
    }

    #[test]
    fn only_a_typed_mode_that_is_not_a_folder_is_surely_not_a_folder() {
        assert!(surely_not_a_dir(Some(0o100644)));
        assert!(surely_not_a_dir(Some(0o120777)));
        assert!(surely_not_a_dir(Some(0o010644)));
        assert!(!surely_not_a_dir(Some(0o040755)));
        assert!(!surely_not_a_dir(Some(0o000644)));
        assert!(!surely_not_a_dir(None));
    }

    #[test]
    fn office_documents_archives_and_packages_are_known_binary() {
        for name in [
            "bundle.tar.zst",
            "report.DOCX",
            "book.xlsx",
            "deck.pptx",
            "data.parquet",
            "Tool.AppImage",
            "setup.msi",
            "app.apk",
            "table.avro",
        ] {
            assert!(is_known_binary_name(name), "{name} should be binary");
        }
        assert!(!is_known_binary_name("notes.weird"));
    }
}
