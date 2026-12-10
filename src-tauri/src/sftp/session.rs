//! The live SFTP session and the registered access that SFTP commands take.
//!
//! Folder reads run on a second SFTP channel (the listing channel), which
//! closes its own handles. See docs/ARCHITECTURE.md for the design.
//!
//! Failure modes of a folder read:
//! - The server refuses the second channel, its init fails, or its open hangs.
//!   The refusal is kept; listings use `SftpSession::read_dir`.
//! - The open is cancelled. Nothing is stored, so the next listing reopens.
//! - An OPENDIR reply arrives after a cancel. Its handle is closed on arrival.
//! - A READDIR fails, times out, or the transport dies. No partial listing returns.
//! - A read is cancelled or dropped. The guard sends CLOSE on the runtime.
//! - A CLOSE fails after every batch arrived. The listing is complete; the
//!   channel ends with the session.
//! - A folder exceeds the ceiling. A listing keeps the names that sort first and
//!   counts the rest; a delete walk refuses once the count passes its limit.
//! - A name fails the caller's check. The check sees every entry, kept or not.
//! - A batch is empty, or holds only `.` and `..`. Neither is counted.

use std::future::Future;
use std::sync::Arc;

use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::rawsession::RawSftpSession;
use russh_sftp::protocol::{FileAttributes, StatusCode};
use tokio::sync::Mutex;

use super::connect::{open_listing_channel, ClientHandler};
use super::fs::{race, CallError};
use crate::s3::{cancelled_error, require_connection_session, CancelToken, TransferGuard};
use crate::{lock_s3_state, AppState};

/// State of the optional second SFTP channel for directory listing.
/// `Unavailable` means opening refused/failed or the channel closed while the
/// main session stayed alive; listings fall back to `SftpSession::read_dir`.
pub(crate) enum ListingChannelState {
    Unopened,
    Open(Arc<RawSftpSession>),
    Unavailable,
}

pub(crate) type ListingChannel = Mutex<ListingChannelState>;

/// A live SFTP session, stored in `S3State::sftp` while it is the current one.
pub(crate) struct SftpHandle {
    /// SFTP subsystem channel on the SSH connection.
    pub(crate) sftp: russh_sftp::client::SftpSession,
    /// Second SFTP channel for directory listing, opened on the first listing.
    /// It ends with the session, when the handle drops.
    pub(crate) listing: ListingChannel,
    /// The SSH transport. Dropping it alone does not end the connection: the
    /// SFTP channel still holds a sender into it, so `Drop` below closes the
    /// socket through `shutdown`.
    pub(crate) ssh: russh::client::Handle<ClientHandler>,
    /// Normalized `sftp://host:port` endpoint.
    pub(crate) endpoint: String,
    /// The login name. With the endpoint it names whose files a path refers to:
    /// a server that chroots each user gives one path a different file per user.
    pub(crate) username: String,
    /// Canonical home directory of the login, absolute.
    pub(crate) home: String,
    /// Whether the server advertises the hardlink extension.
    pub(crate) hardlink_supported: bool,
    /// Closes the TCP socket when cancelled. Cancelled on drop.
    pub(crate) shutdown: CancelToken,
}

impl Drop for SftpHandle {
    /// Close the socket, so the server ends the SSH session and its SFTP
    /// subsystem, even while the SFTP channel still holds the transport open.
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

/// The directory operations a folder read needs. `RawSftpSession` implements
/// it; the tests use a fake.
pub(super) trait DirChannel: Send + Sync + 'static {
    /// Open a folder and return its handle.
    fn opendir(&self, path: String) -> impl Future<Output = Result<String, SftpError>> + Send;
    /// Read one batch. The end of the folder is an `Eof` status error.
    fn readdir(
        &self,
        handle: String,
    ) -> impl Future<Output = Result<Vec<(String, FileAttributes)>, SftpError>> + Send;
    /// Close a folder handle.
    fn close(&self, handle: String) -> impl Future<Output = Result<(), SftpError>> + Send;
}

impl DirChannel for RawSftpSession {
    async fn opendir(&self, path: String) -> Result<String, SftpError> {
        RawSftpSession::opendir(self, path)
            .await
            .map(|dir| dir.handle)
    }

    async fn readdir(&self, handle: String) -> Result<Vec<(String, FileAttributes)>, SftpError> {
        RawSftpSession::readdir(self, handle).await.map(|name| {
            name.files
                .into_iter()
                .map(|file| (file.filename, file.attrs))
                .collect()
        })
    }

    async fn close(&self, handle: String) -> Result<(), SftpError> {
        RawSftpSession::close(self, handle).await.map(|_| ())
    }
}

/// An open folder handle, closed once.
///
/// `close` sends CLOSE and waits for the reply. A guard still open when it drops
/// (an error, a cancel, or a listing future that was dropped) sends the same CLOSE
/// on the runtime, because `Drop` cannot await. With no runtime to spawn on, the
/// handle is left to the end of the channel.
pub(super) struct DirGuard<C: DirChannel> {
    channel: Arc<C>,
    handle: String,
    open: bool,
}

impl<C: DirChannel> DirGuard<C> {
    pub(super) fn new(channel: Arc<C>, handle: String) -> Self {
        Self {
            channel,
            handle,
            open: true,
        }
    }

    /// Send CLOSE and wait for it. The handle is not closed again on drop, even
    /// when the CLOSE fails.
    pub(super) async fn close(mut self) -> Result<(), SftpError> {
        let result = self.channel.close(self.handle.clone()).await;
        self.open = false;
        result
    }
}

impl<C: DirChannel> Drop for DirGuard<C> {
    fn drop(&mut self) {
        if !self.open {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let channel = Arc::clone(&self.channel);
        let handle = std::mem::take(&mut self.handle);
        runtime.spawn(async move {
            let _ = channel.close(handle).await;
        });
    }
}

/// How a folder read bounds its entries.
#[derive(Clone, Copy)]
pub(super) enum Ceiling {
    /// Keep the entries that sort first by name, up to this many, and count all.
    Keep(usize),
    /// Stop as soon as more than this many entries are seen.
    Refuse(usize),
}

/// The entries of a folder read, with the count of every entry seen.
pub(super) struct Listed<T> {
    pub(super) rows: Vec<(String, T)>,
    pub(super) total: usize,
}

/// Why a folder read produced no listing.
pub(super) enum FolderFailure {
    /// The read failed or was cancelled.
    Call(CallError),
    /// The caller's check refused an entry name.
    Refused(String),
    /// A `Refuse` ceiling was passed.
    Overflow,
}

/// Folds batches into one bounded vector. Memory stays near twice the keep
/// limit, however many entries the server sends.
pub(super) struct Accumulator<T> {
    ceiling: Ceiling,
    rows: Vec<(String, T)>,
    total: usize,
}

impl<T> Accumulator<T> {
    pub(super) fn new(ceiling: Ceiling) -> Self {
        Self {
            ceiling,
            rows: Vec::new(),
            total: 0,
        }
    }

    /// Fold one batch in. `.` and `..` are skipped, and every other name passes
    /// `check` before it is counted.
    pub(super) fn push(
        &mut self,
        batch: Vec<(String, T)>,
        check: &(dyn Fn(&str) -> Result<(), String> + Sync),
    ) -> Result<(), FolderFailure> {
        for (name, value) in batch {
            if name == "." || name == ".." {
                continue;
            }
            check(&name).map_err(FolderFailure::Refused)?;
            self.total += 1;
            if let Ceiling::Refuse(max) = self.ceiling {
                if self.total > max {
                    return Err(FolderFailure::Overflow);
                }
            }
            self.rows.push((name, value));
            if let Ceiling::Keep(max) = self.ceiling {
                if self.rows.len() > max.saturating_mul(2) {
                    self.rows.sort_by(by_name);
                    self.rows.truncate(max);
                }
            }
        }
        Ok(())
    }

    /// The rows in name order, cut to the keep limit when there is one.
    pub(super) fn finish(mut self) -> Listed<T> {
        if let Ceiling::Keep(max) = self.ceiling {
            self.rows.sort_by(by_name);
            self.rows.truncate(max);
        }
        Listed {
            rows: self.rows,
            total: self.total,
        }
    }
}

fn by_name<T>(left: &(String, T), right: &(String, T)) -> std::cmp::Ordering {
    left.0.as_bytes().cmp(right.0.as_bytes())
}

/// Open a folder on the channel. A cancel that lands while the OPENDIR is in
/// flight returns at once; the request still runs, and if the server answers, the
/// handle it opened is closed.
async fn open_directory<C: DirChannel>(
    channel: &Arc<C>,
    token: &CancelToken,
    path: &str,
    fail: &(dyn Fn(&SftpError) -> CallError + Sync),
) -> Result<String, FolderFailure> {
    if token.is_cancelled() {
        return Err(FolderFailure::Call(CallError::Cancelled));
    }
    let mut request = Box::pin({
        let channel = Arc::clone(channel);
        let path = path.to_string();
        async move { channel.opendir(path).await }
    });
    let outcome = tokio::select! {
        biased;
        _ = token.cancelled() => {
            let late = Arc::clone(channel);
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    if let Ok(handle) = request.await {
                        let _ = late.close(handle).await;
                    }
                });
            }
            return Err(FolderFailure::Call(CallError::Cancelled));
        }
        outcome = &mut request => outcome,
    };
    outcome.map_err(|err| FolderFailure::Call(fail(&err)))
}

/// Read a whole folder on the channel: OPENDIR, READDIR batch by batch until the
/// end, then CLOSE. Every error returns no listing, and the guard closes the
/// handle on every exit path.
pub(super) async fn read_batches<C: DirChannel>(
    channel: Arc<C>,
    token: &CancelToken,
    path: &str,
    ceiling: Ceiling,
    check: &(dyn Fn(&str) -> Result<(), String> + Sync),
    fail: &(dyn Fn(&SftpError) -> CallError + Sync),
) -> Result<Listed<FileAttributes>, FolderFailure> {
    let handle = open_directory(&channel, token, path, fail).await?;
    let dir = DirGuard::new(Arc::clone(&channel), handle);
    let mut acc = Accumulator::new(ceiling);
    loop {
        let batch = race(token, dir.channel.readdir(dir.handle.clone()))
            .await
            .map_err(FolderFailure::Call)?;
        match batch {
            Ok(files) => acc.push(files, check)?,
            Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => break,
            Err(err) => return Err(FolderFailure::Call(fail(&err))),
        }
    }
    // Every batch arrived, so the listing is complete. A failed CLOSE leaves
    // nothing the listing needs, and the channel ends with the session.
    let _ = dir.close().await;
    Ok(acc.finish())
}

/// The session's listing channel, opened on first use. A refusal or a failed
/// init moves the state to `Unavailable`, so later listings do not retry. A
/// cancel leaves it `Unopened` so the next listing opens again.
pub(super) async fn listing_channel(
    handle: &SftpHandle,
    token: &CancelToken,
) -> Result<Option<Arc<RawSftpSession>>, CallError> {
    let mut guard = race(token, handle.listing.lock()).await?;
    match &*guard {
        ListingChannelState::Open(channel) => Ok(Some(Arc::clone(channel))),
        ListingChannelState::Unavailable => Ok(None),
        ListingChannelState::Unopened => {
            let opened = race(token, open_listing_channel(&handle.ssh)).await?;
            match opened {
                Ok(raw) => {
                    let channel = Arc::new(raw);
                    *guard = ListingChannelState::Open(Arc::clone(&channel));
                    Ok(Some(channel))
                }
                Err(_) => {
                    *guard = ListingChannelState::Unavailable;
                    Ok(None)
                }
            }
        }
    }
}

/// Downgrade a previously opened listing channel after a non-status channel
/// failure so later listings go directly to `SftpSession::read_dir`.
pub(super) async fn mark_listing_channel_unavailable(handle: &SftpHandle) {
    let mut guard = handle.listing.lock().await;
    if matches!(*guard, ListingChannelState::Open(_)) {
        *guard = ListingChannelState::Unavailable;
    }
}

/// Message for an SFTP operation that failed because the SSH connection closed.
pub(crate) const SFTP_CONNECTION_LOST: &str = "SFTP connection lost";

/// An error an SFTP call can fail with, and whether it was the request timeout.
pub(crate) trait SftpFailure: std::fmt::Display {
    fn timed_out(&self) -> bool {
        false
    }
}

impl SftpFailure for russh_sftp::client::error::Error {
    fn timed_out(&self) -> bool {
        matches!(self, russh_sftp::client::error::Error::Timeout)
    }
}

impl SftpFailure for std::io::Error {
    fn timed_out(&self) -> bool {
        self.kind() == std::io::ErrorKind::TimedOut
    }
}

impl SftpFailure for str {}
impl SftpFailure for String {}

impl<T: SftpFailure + ?Sized> SftpFailure for &T {
    fn timed_out(&self) -> bool {
        (**self).timed_out()
    }
}

impl SftpHandle {
    /// True once the connection is gone, or was declared gone after a request
    /// went unanswered.
    pub(crate) fn is_lost(&self) -> bool {
        self.ssh.is_closed() || self.shutdown.is_cancelled()
    }
}

/// Map a failed SFTP operation to the message the webview shows.
///
/// A closed SSH transport is reported as a lost connection, so the webview can
/// offer a reconnect instead of a generic failure. A request that timed out is
/// treated the same way: the server stopped answering, so the socket is closed
/// and every later call on this session reports the loss at once. Any other
/// failure keeps the operation's context and the underlying error.
pub(crate) fn map_sftp_error(handle: &SftpHandle, context: &str, err: impl SftpFailure) -> String {
    if err.timed_out() {
        handle.shutdown.cancel();
    }
    if handle.is_lost() {
        format!("{}: {}", SFTP_CONNECTION_LOST, context)
    } else {
        format!("{}: {}", context, err)
    }
}

/// A session handle held together with the transfer registration that keeps
/// the session's work cancellable for as long as the command runs.
///
/// Declaration order is the drop order: the handle is released before its
/// registration is removed, so a drain never observes an empty registry while a
/// clone of the old session is still alive. This matches `RegisteredClient`.
pub(crate) struct RegisteredSftp {
    pub(crate) handle: Arc<SftpHandle>,
    pub(crate) guard: TransferGuard,
}

impl RegisteredSftp {
    /// Cancellation token for the command's work.
    pub(crate) fn token(&self) -> CancelToken {
        self.guard.token()
    }

    /// True once the transfer has been cancelled, paused, or drained.
    pub(crate) fn is_cancelled(&self) -> bool {
        self.guard.is_cancelled()
    }
}

/// Take a registered, cancellable handle to the live SFTP session.
///
/// Mirrors `require_client` in the S3 layer: register the transfer before taking
/// `S3State`, verify the connection ID against the live session, and clone the
/// handle out so no lock is held across an await. An S3 session has no SFTP
/// handle, so this refuses it as not connected.
pub(crate) fn require_session(
    state: &tauri::State<'_, AppState>,
    connection_id: &str,
    transfer_id: Option<u32>,
) -> Result<RegisteredSftp, String> {
    crate::security::require_s3_access()?;
    let guard = TransferGuard::register_optional(Some(connection_id), transfer_id)?;
    if guard.is_cancelled() {
        return Err(cancelled_error());
    }
    let handle = {
        let s3 = lock_s3_state(state)?;
        crate::security::require_s3_access()?;
        if guard.is_cancelled() {
            return Err(cancelled_error());
        }
        require_connection_session(&s3, connection_id)?;
        s3.sftp.clone().ok_or_else(|| "Not connected".to_string())?
    };
    let registered = RegisteredSftp { handle, guard };
    if registered.is_cancelled() {
        return Err(cancelled_error());
    }
    crate::security::require_s3_access()?;
    Ok(registered)
}

#[cfg(test)]
mod tests {
    use super::SftpFailure;
    use russh_sftp::client::error::Error as SftpError;

    #[test]
    fn only_request_timeouts_count_as_timed_out() {
        assert!(SftpError::Timeout.timed_out());
        assert!(std::io::Error::from(SftpError::Timeout).timed_out());
        assert!(std::io::Error::new(std::io::ErrorKind::TimedOut, "slow").timed_out());
        let by_reference: &SftpError = &SftpError::Timeout;
        assert!(SftpFailure::timed_out(&by_reference));
        assert!(!SftpError::IO("broken pipe".to_string()).timed_out());
        assert!(!SftpError::UnexpectedPacket.timed_out());
        assert!(!std::io::Error::other("eof").timed_out());
        assert!(!"boom".timed_out());
        assert!(!"Timeout".to_string().timed_out());
    }
}

#[cfg(test)]
mod listing_tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;

    use russh_sftp::protocol::Status;
    use tokio::sync::Notify;

    use crate::s3::CancelFlag;

    type Batch = Result<Vec<(String, FileAttributes)>, SftpError>;

    /// A directory channel that serves queued batches and records every CLOSE.
    #[derive(Default)]
    struct FakeDir {
        batches: Mutex<VecDeque<Batch>>,
        /// When set, OPENDIR waits for this before it answers with handle `h1`.
        open_gate: Option<Arc<Notify>>,
        /// When set, READDIR never answers.
        hang_reads: bool,
        reads: AtomicUsize,
        closed: Mutex<Vec<String>>,
    }

    impl FakeDir {
        fn with_batches(batches: Vec<Batch>) -> Arc<Self> {
            Arc::new(Self {
                batches: Mutex::new(batches.into()),
                ..Self::default()
            })
        }

        fn closes(&self) -> usize {
            self.closed.lock().map(|closed| closed.len()).unwrap_or(0)
        }

        fn closed_handles(&self) -> Vec<String> {
            self.closed
                .lock()
                .map(|closed| closed.clone())
                .unwrap_or_default()
        }
    }

    impl DirChannel for FakeDir {
        async fn opendir(&self, _path: String) -> Result<String, SftpError> {
            if let Some(gate) = &self.open_gate {
                gate.notified().await;
            }
            Ok("h1".to_string())
        }

        async fn readdir(
            &self,
            _handle: String,
        ) -> Result<Vec<(String, FileAttributes)>, SftpError> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            if self.hang_reads {
                return std::future::pending().await;
            }
            self.batches
                .lock()
                .ok()
                .and_then(|mut queue| queue.pop_front())
                .unwrap_or_else(|| Err(eof()))
        }

        async fn close(&self, handle: String) -> Result<(), SftpError> {
            if let Ok(mut closed) = self.closed.lock() {
                closed.push(handle);
            }
            Ok(())
        }
    }

    fn eof() -> SftpError {
        SftpError::Status(Status {
            id: 0,
            status_code: StatusCode::Eof,
            error_message: String::new(),
            language_tag: String::new(),
        })
    }

    fn batch(names: &[&str]) -> Batch {
        Ok(names
            .iter()
            .map(|name| (name.to_string(), FileAttributes::default()))
            .collect())
    }

    fn token() -> CancelToken {
        Arc::new(CancelFlag::default())
    }

    fn no_check(_: &str) -> Result<(), String> {
        Ok(())
    }

    fn fail(err: &SftpError) -> CallError {
        CallError::Failed(err.to_string())
    }

    /// Wait until the spawned CLOSE of a dropped guard has reached the fake.
    async fn settle_closes(dir: &FakeDir, expected: usize) {
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            while dir.closes() < expected {
                tokio::task::yield_now().await;
            }
        })
        .await;
    }

    fn names(listed: &Listed<FileAttributes>) -> Vec<&str> {
        listed.rows.iter().map(|(name, _)| name.as_str()).collect()
    }

    #[tokio::test]
    async fn batches_append_in_arrival_order_until_the_end_of_the_directory() {
        let dir = FakeDir::with_batches(vec![batch(&["b", "c"]), batch(&["a"]), Err(eof())]);
        let result = read_batches(
            Arc::clone(&dir),
            &token(),
            "/d",
            Ceiling::Refuse(10),
            &no_check,
            &fail,
        )
        .await;
        let Ok(listed) = result else {
            panic!("a complete read must list");
        };
        assert_eq!(names(&listed), vec!["b", "c", "a"]);
        assert_eq!(listed.total, 3);
        assert_eq!(dir.reads.load(Ordering::SeqCst), 3);
        settle_closes(&dir, 1).await;
        assert_eq!(dir.closed_handles(), vec!["h1".to_string()]);
    }

    #[tokio::test]
    async fn an_empty_folder_lists_nothing_and_closes_once() {
        let dir = FakeDir::with_batches(vec![Err(eof())]);
        let result = read_batches(
            Arc::clone(&dir),
            &token(),
            "/d",
            Ceiling::Keep(5),
            &no_check,
            &fail,
        )
        .await;
        let Ok(listed) = result else {
            panic!("an empty folder must list");
        };
        assert!(listed.rows.is_empty());
        assert_eq!(listed.total, 0);
        settle_closes(&dir, 1).await;
        assert_eq!(dir.closes(), 1);
    }

    #[tokio::test]
    async fn keep_ceiling_keeps_the_names_that_sort_first_and_counts_every_entry() {
        // Five entries against a keep of two: the set is compacted on the way.
        let dir = FakeDir::with_batches(vec![
            batch(&["c", "a"]),
            batch(&["e", "b"]),
            batch(&["d"]),
            Err(eof()),
        ]);
        let result = read_batches(
            Arc::clone(&dir),
            &token(),
            "/d",
            Ceiling::Keep(2),
            &no_check,
            &fail,
        )
        .await;
        let Ok(listed) = result else {
            panic!("a keep ceiling must list");
        };
        assert_eq!(names(&listed), vec!["a", "b"]);
        assert_eq!(listed.total, 5);
    }

    #[tokio::test]
    async fn refuse_ceiling_stops_reading_once_the_count_passes_the_limit() {
        let dir = FakeDir::with_batches(vec![batch(&["a", "b", "c"]), batch(&["d"]), Err(eof())]);
        let result = read_batches(
            Arc::clone(&dir),
            &token(),
            "/d",
            Ceiling::Refuse(2),
            &no_check,
            &fail,
        )
        .await;
        assert!(matches!(result, Err(FolderFailure::Overflow)));
        assert_eq!(dir.reads.load(Ordering::SeqCst), 1);
        settle_closes(&dir, 1).await;
        assert_eq!(dir.closes(), 1);
    }

    #[tokio::test]
    async fn dot_entries_are_neither_listed_nor_counted() {
        let dir = FakeDir::with_batches(vec![batch(&[".", "..", "a"]), Err(eof())]);
        let result = read_batches(
            Arc::clone(&dir),
            &token(),
            "/d",
            Ceiling::Keep(5),
            &no_check,
            &fail,
        )
        .await;
        let Ok(listed) = result else {
            panic!("dot entries must not fail a listing");
        };
        assert_eq!(names(&listed), vec!["a"]);
        assert_eq!(listed.total, 1);
    }

    #[tokio::test]
    async fn the_name_check_sees_every_entry_even_one_that_would_not_be_kept() {
        let dir = FakeDir::with_batches(vec![batch(&["a", "x/y"]), Err(eof())]);
        let check = |name: &str| {
            if name.contains('/') {
                Err("bad name".to_string())
            } else {
                Ok(())
            }
        };
        let result = read_batches(
            Arc::clone(&dir),
            &token(),
            "/d",
            Ceiling::Keep(1),
            &check,
            &fail,
        )
        .await;
        assert!(
            matches!(result, Err(FolderFailure::Refused(ref message)) if message == "bad name")
        );
        settle_closes(&dir, 1).await;
        assert_eq!(dir.closes(), 1);
    }

    #[tokio::test]
    async fn a_failed_batch_returns_no_listing_and_closes_the_handle() {
        let dir = FakeDir::with_batches(vec![batch(&["a"]), Err(SftpError::Timeout)]);
        let result = read_batches(
            Arc::clone(&dir),
            &token(),
            "/d",
            Ceiling::Keep(5),
            &no_check,
            &fail,
        )
        .await;
        assert!(matches!(
            result,
            Err(FolderFailure::Call(CallError::Failed(_)))
        ));
        settle_closes(&dir, 1).await;
        assert_eq!(dir.closed_handles(), vec!["h1".to_string()]);
    }

    #[tokio::test]
    async fn a_cancel_during_a_read_stops_it_and_closes_the_handle() {
        let dir = Arc::new(FakeDir {
            hang_reads: true,
            ..FakeDir::default()
        });
        let cancel = token();
        let canceller = {
            let cancel = Arc::clone(&cancel);
            tokio::spawn(async move {
                tokio::task::yield_now().await;
                cancel.cancel();
            })
        };
        let result = read_batches(
            Arc::clone(&dir),
            &cancel,
            "/d",
            Ceiling::Keep(5),
            &no_check,
            &fail,
        )
        .await;
        assert!(matches!(
            result,
            Err(FolderFailure::Call(CallError::Cancelled))
        ));
        let _ = canceller.await;
        settle_closes(&dir, 1).await;
        assert_eq!(dir.closed_handles(), vec!["h1".to_string()]);
    }

    #[tokio::test]
    async fn dropping_the_listing_mid_read_closes_the_handle() {
        let dir = Arc::new(FakeDir {
            hang_reads: true,
            ..FakeDir::default()
        });
        let outcome = tokio::time::timeout(
            Duration::from_millis(20),
            read_batches(
                Arc::clone(&dir),
                &token(),
                "/d",
                Ceiling::Keep(5),
                &no_check,
                &fail,
            ),
        )
        .await;
        assert!(outcome.is_err(), "the read must still be pending");
        settle_closes(&dir, 1).await;
        assert_eq!(dir.closed_handles(), vec!["h1".to_string()]);
    }

    #[tokio::test]
    async fn a_cancelled_opendir_that_answers_later_has_its_handle_closed() {
        let gate = Arc::new(Notify::new());
        let dir = Arc::new(FakeDir {
            open_gate: Some(Arc::clone(&gate)),
            ..FakeDir::default()
        });
        let cancel = token();
        let canceller = {
            let cancel = Arc::clone(&cancel);
            tokio::spawn(async move {
                tokio::task::yield_now().await;
                cancel.cancel();
            })
        };
        let result = read_batches(
            Arc::clone(&dir),
            &cancel,
            "/d",
            Ceiling::Keep(5),
            &no_check,
            &fail,
        )
        .await;
        assert!(matches!(
            result,
            Err(FolderFailure::Call(CallError::Cancelled))
        ));
        let _ = canceller.await;
        // The server answers OPENDIR only now, after the cancel.
        gate.notify_one();
        settle_closes(&dir, 1).await;
        assert_eq!(dir.closed_handles(), vec!["h1".to_string()]);
    }

    #[tokio::test]
    async fn an_explicit_close_sends_one_close_and_drop_after_it_sends_none() {
        let dir = FakeDir::with_batches(Vec::new());
        let guard = DirGuard::new(Arc::clone(&dir), "h7".to_string());
        let closed = guard.close().await;
        assert!(closed.is_ok());
        settle_closes(&dir, 1).await;
        assert_eq!(dir.closed_handles(), vec!["h7".to_string()]);
    }

    #[tokio::test]
    async fn a_guard_dropped_while_open_sends_its_close() {
        let dir = FakeDir::with_batches(Vec::new());
        drop(DirGuard::new(Arc::clone(&dir), "h8".to_string()));
        settle_closes(&dir, 1).await;
        assert_eq!(dir.closed_handles(), vec!["h8".to_string()]);
    }

    #[test]
    fn a_guard_dropped_without_a_runtime_does_not_panic() {
        let dir = FakeDir::with_batches(Vec::new());
        drop(DirGuard::new(Arc::clone(&dir), "h9".to_string()));
        assert_eq!(dir.closes(), 0);
    }

    #[tokio::test]
    async fn open_directory_with_cancelled_token_returns_cancelled_without_sending_opendir() {
        let dir = FakeDir::with_batches(Vec::new());
        let cancel: CancelToken = Arc::new(CancelFlag::default());
        cancel.cancel();
        let no_check = |_: &str| Ok(());
        let fail = |err: &SftpError| CallError::Failed(err.to_string());
        let result = read_batches(
            Arc::clone(&dir),
            &cancel,
            "/d",
            Ceiling::Keep(5),
            &no_check,
            &fail,
        )
        .await;
        assert!(matches!(
            result,
            Err(FolderFailure::Call(CallError::Cancelled))
        ));
        assert_eq!(dir.closes(), 0);
    }
}
