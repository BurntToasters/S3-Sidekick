import {
  invokeS3For,
  captureConnectionSnapshot,
  connectionIdentityChanged,
  refreshObjects,
  type ConnectionSnapshot,
} from "./connection.ts";
import { state } from "./state.ts";
import { clearSelection, renderObjectTable } from "./browser.ts";
import {
  isSftpConnectionLost,
  sftpPathFromKey,
  sftpVirtualBucket,
} from "./sftp.ts";
import {
  displayLocation,
  protocolLabels,
  sessionProtocol,
} from "./protocol-labels.ts";
import { sftpListDir, sftpRename } from "./sftp-commands.ts";
import {
  describeSftpMoveSummary,
  isSftpNameLossy,
  planSftpMove,
  reportSftpConnectionLost,
  runSftpMove,
  setSftpConnectionLostHandler,
  SFTP_LOSSY_REASON,
  sftpLeafName,
} from "./sftp-move.ts";
import { handleSftpConnectionLost } from "./app-connection.ts";
import {
  enqueueCopyMoveEntries,
  type CopyMoveQueueEntry,
  type TransferEnqueueTarget,
} from "./transfers.ts";
import { basename, friendlyError, getIconHtml, plural } from "./utils.ts";
import { logActivity } from "./activity-log.ts";
import { setStatus } from "./app-status.ts";
import { getSelectedFileKeys, getSelectedPrefixes } from "./app-selection.ts";
import {
  resolveObjectConflict,
  resolveAbsentObjectWriteIntent,
  resolveConflictChoice,
  type ConflictPromptSession,
} from "./app-conflicts.ts";
import type { ConflictPolicy } from "./settings-model.ts";
import { SMALL_OBJECT_BYTE_LENGTH } from "./create-only-capabilities.ts";

/// Which backend a recent destination belongs to. S3 and SFTP destinations
/// never mix: an S3 bucket name is not an SFTP path, and the reverse.
type RecentProtocol = "s3" | "sftp";

interface RecentCopyMoveDestination {
  protocol: RecentProtocol;
  /// S3: the destination bucket. SFTP: the host the folder lives on.
  bucket: string;
  /// Destination location: a prefix, or "" for the bucket root.
  path: string;
  /// Scopes S3 recents to the account/endpoint identity that saved them.
  connectionIdentity?: string;
}

/// The folder a destination path points into. Recents store locations only,
/// so a single-file key, a renamed folder and a multi-item prefix can be
/// reused by any later dialog mode without writing a file onto a folder key
/// or nesting items under a file name. Older entries that hold a full key
/// normalize to their parent folder.
function destinationLocation(path: string): string {
  const trimmed = path.trim().replace(/^\/+/, "");
  if (trimmed === "" || trimmed.endsWith("/")) return trimmed;
  return trimmed.slice(0, trimmed.lastIndexOf("/") + 1);
}

const MOVE_UNSUPPORTED_REASON =
  "This provider can't safely delete the source. Use copy, then delete.";
const SELF_COPY_MESSAGE =
  "Can't copy onto itself: the source and destination are the same. Choose a different destination.";
const INTO_ITSELF_MESSAGE =
  "Can't copy a folder into itself. Choose a destination outside it.";

// The disconnect flow handles a lost SFTP connection for every SFTP module.
// Object actions load this module at startup, so the handler is set once here.
setSftpConnectionLostHandler(handleSftpConnectionLost);

/// Closes the open Copy/Move dialog through its own close path, so an
/// in-flight destination check is cancelled with it.
let activeCloseCopyMove: (() => void) | null = null;

export function closeCopyMoveDialog(): void {
  activeCloseCopyMove?.();
}

/// Default name for a copy: "report.txt" becomes "report copy.txt".
function suffixedName(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0
    ? `${name.slice(0, dot)} copy${name.slice(dot)}`
    : `${name} copy`;
}

const RECENT_COPY_MOVE_DESTS_STORAGE_KEY =
  "s3-sidekick.recent-copy-move-destinations.v1";
/// Shown per dialog and per protocol host.
const RECENT_DESTINATION_LIMIT = 8;
/// Everything stored, across protocols. Entries written before protocols were
/// recorded have no tag and count as S3.
const RECENT_STORE_LIMIT = 32;
let copyMoveDialogGeneration = 0;

/** Every valid stored entry, newest first. */
function readStoredRecentDestinations(): RecentCopyMoveDestination[] {
  try {
    const raw = localStorage.getItem(RECENT_COPY_MOVE_DESTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const rows: RecentCopyMoveDestination[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const tagged = (entry as { protocol?: unknown }).protocol;
      const protocol: RecentProtocol = tagged === "sftp" ? "sftp" : "s3";
      const bucket = String(
        (entry as { bucket?: unknown }).bucket ?? "",
      ).trim();
      const path = destinationLocation(
        String((entry as { path?: unknown }).path ?? ""),
      );
      if (!bucket) continue;
      const rawIdentity = (entry as { connectionIdentity?: unknown })
        .connectionIdentity;
      const connectionIdentity =
        typeof rawIdentity === "string" && rawIdentity.trim().length > 0
          ? rawIdentity.trim()
          : undefined;
      const key = `${protocol}\n${connectionIdentity ?? ""}\n${bucket}\n${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        protocol,
        bucket,
        path,
        ...(connectionIdentity ? { connectionIdentity } : {}),
      });
    }
    return rows;
  } catch {
    return [];
  }
}

/** Recents for one dialog: current account's S3 entries, or only this SFTP host's. */
function recentDestinationsFor(
  protocol: RecentProtocol,
  host: string,
  connectionIdentity = "",
): RecentCopyMoveDestination[] {
  return readStoredRecentDestinations()
    .filter((entry) =>
      protocol === "s3"
        ? entry.protocol === "s3" &&
          (!entry.connectionIdentity ||
            !connectionIdentity ||
            entry.connectionIdentity === connectionIdentity)
        : entry.protocol === "sftp" && entry.bucket === host,
    )
    .slice(0, RECENT_DESTINATION_LIMIT);
}

function writeRecentCopyMoveDestinations(
  entries: RecentCopyMoveDestination[],
): void {
  try {
    localStorage.setItem(
      RECENT_COPY_MOVE_DESTS_STORAGE_KEY,
      JSON.stringify(entries.slice(0, RECENT_STORE_LIMIT)),
    );
  } catch {
    // best effort
  }
}

function rememberCopyMoveDestination(
  protocol: RecentProtocol,
  bucket: string,
  location: string,
  connectionIdentity?: string,
): void {
  const normalizedBucket = bucket.trim();
  const normalizedPath = destinationLocation(location);
  const trimmedIdentity = connectionIdentity?.trim() ?? "";
  const normalizedIdentity = trimmedIdentity ? trimmedIdentity : undefined;
  if (!normalizedBucket) return;
  const current = readStoredRecentDestinations().filter(
    (entry) =>
      !(
        entry.protocol === protocol &&
        entry.bucket === normalizedBucket &&
        entry.path === normalizedPath &&
        (entry.connectionIdentity ?? undefined) === normalizedIdentity
      ),
  );
  current.unshift({
    protocol,
    bucket: normalizedBucket,
    path: normalizedPath,
    ...(normalizedIdentity ? { connectionIdentity: normalizedIdentity } : {}),
  });
  writeRecentCopyMoveDestinations(current);
}

/** The SFTP host a session's folders live on: its one virtual bucket. */
function sftpHostOf(endpoint: string): string {
  try {
    return sftpVirtualBucket(endpoint);
  } catch {
    return "";
  }
}

/** A selection holding a non-UTF-8 name cannot be read, copied or moved. */
function selectionHasLossyName(
  fileKeys: string[],
  prefixes: string[],
): boolean {
  const lossyFiles = new Set(
    state.objects.filter((object) => object.name_lossy).map((o) => o.key),
  );
  return (
    fileKeys.some((key) => lossyFiles.has(key)) ||
    prefixes.some((prefix) =>
      isSftpNameLossy(basename(prefix.replace(/\/$/, ""))),
    )
  );
}

export function openCopyMoveDialog(): void {
  const fileKeys = getSelectedFileKeys();
  const prefixes = getSelectedPrefixes();
  if (fileKeys.length === 0 && prefixes.length === 0) return;
  // The backend refuses every read or change of a non-UTF-8 name, so the
  // dialog never opens over one.
  if (state.protocol === "sftp" && selectionHasLossyName(fileKeys, prefixes)) {
    setStatus(SFTP_LOSSY_REASON, 5000);
    return;
  }
  const dialogGeneration = ++copyMoveDialogGeneration;
  // SFTP has no server-side copy: the dialog only moves, by renaming.
  const sftp = state.protocol === "sftp";
  const recentHost = sftp ? sftpHostOf(state.endpoint) : "";

  let sourceSnap: ConnectionSnapshot;
  try {
    sourceSnap = captureConnectionSnapshot();
  } catch {
    setStatus(protocolLabels(sessionProtocol(state)).connectFirst, 5000);
    return;
  }
  const capturedFileKeys = [...fileKeys];
  const capturedPrefixes = [...prefixes];
  const sourceTarget: TransferEnqueueTarget = {
    bucket: sourceSnap.bucket,
    connectionId: sourceSnap.connectionId,
    connectionIdentity: sourceSnap.connectionIdentity,
  };

  function sourceChanged(): boolean {
    return (
      connectionIdentityChanged(sourceSnap) ||
      JSON.stringify(getSelectedFileKeys()) !==
        JSON.stringify(capturedFileKeys) ||
      JSON.stringify(getSelectedPrefixes()) !== JSON.stringify(capturedPrefixes)
    );
  }

  const overlay = document.getElementById("copy-move-overlay")!;
  const descEl = document.getElementById("copy-move-desc") as HTMLElement;
  const bucketSelect = document.getElementById(
    "copy-move-bucket",
  ) as HTMLSelectElement;
  const pathInput = document.getElementById(
    "copy-move-path",
  ) as HTMLInputElement;
  const pathLabel = document.querySelector(
    'label[for="copy-move-path"]',
  ) as HTMLLabelElement;
  const copyBtn = document.getElementById(
    "copy-move-copy-btn",
  ) as HTMLButtonElement;
  const moveBtn = document.getElementById(
    "copy-move-move-btn",
  ) as HTMLButtonElement;
  const cancelBtn = document.getElementById(
    "copy-move-cancel",
  ) as HTMLButtonElement;
  const closeBtn = document.getElementById(
    "copy-move-close",
  ) as HTMLButtonElement;
  const errorEl = document.getElementById(
    "copy-move-error",
  ) as HTMLElement | null;
  const moveReasonEl = document.getElementById(
    "copy-move-move-reason",
  ) as HTMLElement | null;
  const recentWrap = document.getElementById(
    "copy-move-recent-wrap",
  ) as HTMLElement | null;
  const recentList = document.getElementById(
    "copy-move-recent-list",
  ) as HTMLElement | null;

  bucketSelect.innerHTML = "";
  for (const b of state.buckets) {
    const opt = document.createElement("option");
    opt.value = b.name;
    opt.textContent = b.name;
    if (b.name === state.currentBucket) opt.selected = true;
    bucketSelect.appendChild(opt);
  }
  if (bucketSelect.options.length === 0) {
    const opt = document.createElement("option");
    opt.value = state.currentBucket;
    opt.textContent = state.currentBucket;
    bucketSelect.appendChild(opt);
  }

  const isSingleFile = fileKeys.length === 1 && prefixes.length === 0;
  const isSingleFolder = prefixes.length === 1 && fileKeys.length === 0;
  const singleFolderName = isSingleFolder
    ? basename(prefixes[0].replace(/\/$/, ""))
    : "";

  /// Fill the path input from a destination location (a browsed folder or a
  /// recent entry) in the shape the current mode expects.
  function pathForLocation(location: string): string {
    // An SFTP move names a destination folder; keep "/" distinct from empty.
    if (sftp) return location === "" ? "/" : location;
    if (isSingleFile) return location + basename(fileKeys[0]);
    if (isSingleFolder) return location + singleFolderName + "/";
    return location;
  }

  /// Returns the inline error when the destination would copy an item onto
  /// itself (or a folder into its own subtree), or null when it is allowed.
  function findSelfDestinationError(dstPath: string): string | null {
    // Cross-bucket S3 copy/move to the same key/prefix is valid; only block same-bucket self-targets.
    if (sftp || bucketSelect.value !== sourceSnap.bucket) return null;
    if (isSingleFile) {
      return dstPath === fileKeys[0] ? SELF_COPY_MESSAGE : null;
    }
    const folder = dstPath.endsWith("/") ? dstPath : `${dstPath}/`;
    if (fileKeys.some((key) => folder + basename(key) === key)) {
      return SELF_COPY_MESSAGE;
    }
    for (const srcPrefix of prefixes) {
      const target = isSingleFolder
        ? folder
        : folder + basename(srcPrefix.replace(/\/$/, "")) + "/";
      if (target === srcPrefix) return SELF_COPY_MESSAGE;
      if (target.startsWith(srcPrefix)) return INTO_ITSELF_MESSAGE;
    }
    return null;
  }

  // Prefill a copy destination that differs from the source. Prefilling the
  // source itself would make the default action a self-copy.
  if (isSingleFile) {
    descEl.textContent = `File: ${fileKeys[0]}`;
    pathInput.value = state.currentPrefix + suffixedName(basename(fileKeys[0]));
    pathLabel.textContent = "Destination key";
  } else if (isSingleFolder) {
    descEl.textContent = `Folder: ${prefixes[0]}`;
    pathInput.value = `${state.currentPrefix}${singleFolderName} copy/`;
    pathLabel.textContent = "Destination prefix";
  } else {
    const parts: string[] = [];
    if (fileKeys.length > 0)
      parts.push(`${fileKeys.length} file${fileKeys.length !== 1 ? "s" : ""}`);
    if (prefixes.length > 0)
      parts.push(
        `${prefixes.length} folder${prefixes.length !== 1 ? "s" : ""}`,
      );
    descEl.textContent = `${parts.join(" + ")} — items placed under destination prefix`;
    // Multi-item destinations are chosen by the user: the current folder
    // would place each item on top of its own source.
    pathInput.value = "";
    pathLabel.textContent = "Destination prefix";
  }

  // SFTP has one virtual bucket (the host), so the bucket selector is hidden
  // and the destination is a folder on the server.
  const bucketField = bucketSelect.closest<HTMLElement>(".setting-item");
  if (bucketField) bucketField.hidden = sftp;
  if (sftp) {
    descEl.textContent = `Move ${plural(fileKeys.length + prefixes.length, "item")} into a folder on the server. Each item is renamed; nothing is copied.`;
    pathInput.value = "";
    pathLabel.textContent = "Destination folder on the server";
  }

  function showDestinationError(message: string | null): void {
    if (errorEl) {
      errorEl.textContent = message ?? "";
      errorEl.hidden = message === null;
    }
    if (message === null) {
      pathInput.removeAttribute("aria-invalid");
    } else {
      pathInput.setAttribute("aria-invalid", "true");
    }
  }
  /// A queue refusal is about the whole batch, not the destination path, so it
  /// shares the error line without marking the path field invalid.
  function showRefusal(message: string): void {
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }
  }
  pathInput.oninput = () => showDestinationError(null);
  showDestinationError(null);

  // Move needs a provider that verifies DeleteObject If-Match. Without it the
  // button stays visible with the reason, so the limit is explained.
  const moveSupported = state.conditionalDeleteSupported || sftp;
  const heading = document.getElementById("copy-move-heading");
  if (heading) {
    heading.textContent = sftp
      ? "Move to folder"
      : moveSupported
        ? "Copy / move"
        : "Copy";
  }
  copyBtn.hidden = sftp;
  if (moveReasonEl) {
    moveReasonEl.hidden = moveSupported;
    moveReasonEl.textContent = moveSupported ? "" : MOVE_UNSUPPORTED_REASON;
  }

  const browserPanel = document.getElementById(
    "copy-move-browser",
  ) as HTMLElement;
  const browserToggle = document.getElementById(
    "copy-move-browse-toggle",
  ) as HTMLButtonElement;
  const browserCrumbs = document.getElementById(
    "copy-move-browser-crumbs",
  ) as HTMLElement;
  const browserList = document.getElementById(
    "copy-move-browser-list",
  ) as HTMLElement;

  function renderRecentDestinations(): void {
    if (!recentWrap || !recentList) return;
    const recent = recentDestinationsFor(
      sftp ? "sftp" : "s3",
      recentHost,
      sourceSnap.connectionIdentity,
    );
    if (recent.length === 0) {
      recentWrap.hidden = true;
      recentList.innerHTML = "";
      return;
    }
    const preferredBucket = bucketSelect.value || state.currentBucket;
    const ordered = [
      ...recent.filter((entry) => entry.bucket === preferredBucket),
      ...recent.filter((entry) => entry.bucket !== preferredBucket),
    ];
    if (ordered.length === 0) {
      recentWrap.hidden = true;
      recentList.innerHTML = "";
      return;
    }
    recentWrap.hidden = false;
    recentList.innerHTML = "";
    for (const entry of ordered) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "copy-move-recent-item";
      button.textContent = `${entry.bucket}/${entry.path}`;
      button.title = `${entry.bucket}/${entry.path}`;
      button.addEventListener("click", () => {
        // An SFTP host is the dialog's one fixed location: only S3 has a bucket to pick.
        if (!sftp) bucketSelect.value = entry.bucket;
        pathInput.value = pathForLocation(entry.path);
        pathInput.focus();
      });
      recentList.appendChild(button);
    }
  }

  browserPanel.hidden = true;
  browserToggle.textContent = "Browse folders ▶";
  renderRecentDestinations();

  let loadFolderSeq = 0;
  const isBrowseStale = (seq: number, expectedBucket?: string): boolean =>
    seq !== loadFolderSeq ||
    dialogGeneration !== copyMoveDialogGeneration ||
    (!sftp &&
      expectedBucket !== undefined &&
      bucketSelect.value !== expectedBucket);

  interface FolderPage {
    prefixes: string[];
    truncated: boolean;
    nextToken: string;
  }

  async function fetchFolderPage(
    prefix: string,
    token: string,
  ): Promise<FolderPage> {
    if (sftp) {
      // A folder is a directory entry. Links are not followed, and a folder
      // whose name the server sent as non-UTF-8 cannot be a destination.
      const listing = await sftpListDir(
        sourceSnap.connectionId,
        sftpPathFromKey(prefix),
      );
      return {
        prefixes: listing.entries
          .filter(
            (entry) => entry.kind === "dir" && !isSftpNameLossy(entry.name),
          )
          .map((entry) => `${prefix}${entry.name}/`),
        truncated: listing.truncated,
        nextToken: "",
      };
    }
    const resp = await invokeS3For<{
      prefixes: string[];
      truncated: boolean;
      next_continuation_token: string;
    }>(sourceSnap.connectionId, "list_objects", {
      bucket: bucketSelect.value,
      prefix,
      delimiter: "/",
      continuationToken: token,
    });
    return {
      prefixes: resp.prefixes,
      truncated: resp.truncated === true,
      nextToken: resp.next_continuation_token ?? "",
    };
  }

  function renderFolderRows(prefix: string, folders: string[]): void {
    for (const p of folders) {
      const name = p.slice(prefix.length).replace(/\/$/, "");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "copy-move-folder-item";
      btn.setAttribute("aria-pressed", "false");
      const icon = document.createElement("span");
      icon.className = "copy-move-folder-item__icon";
      icon.innerHTML = getIconHtml("folder", { decorative: true });
      const label = document.createElement("span");
      label.textContent = name;
      btn.append(icon, label);
      btn.addEventListener("dblclick", () => void loadFolders(p));
      btn.addEventListener("click", () => {
        pathInput.value = pathForLocation(p);
        showDestinationError(null);
        for (const item of browserList.querySelectorAll<HTMLElement>(
          ".copy-move-folder-item",
        )) {
          item.setAttribute("aria-pressed", String(item === btn));
        }
      });
      btn.addEventListener("keydown", (e) => {
        if (e.key === "Enter") void loadFolders(p);
      });
      browserList.appendChild(btn);
    }
  }

  function renderLoadMore(
    prefix: string,
    token: string,
    seq: number,
    expectedBucket: string,
  ): void {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "btn btn--ghost copy-move-browser-more";
    more.textContent = "Load more folders";
    more.addEventListener("click", () => {
      more.disabled = true;
      void (async () => {
        try {
          const page = await fetchFolderPage(prefix, token);
          if (isBrowseStale(seq, expectedBucket)) return;
          more.remove();
          renderFolderRows(prefix, page.prefixes);
          if (page.truncated)
            renderMoreFolders(prefix, page.nextToken, seq, expectedBucket);
        } catch (err) {
          if (isBrowseStale(seq, expectedBucket)) return;
          // The button stays, so clicking it again is the retry.
          more.disabled = false;
          setStatus(`Could not load more folders: ${friendlyError(err)}`, 5000);
        }
      })();
    });
    browserList.appendChild(more);
  }

  /// SFTP folder listings stop at a fixed entry cap with no token to resume
  /// from, so the dialog says so instead of offering a Load more that repeats.
  function renderFolderCapNote(): void {
    const note = document.createElement("div");
    note.className = "copy-move-browser-empty copy-move-browser-note";
    note.setAttribute("role", "note");
    note.textContent =
      "Only the first 5,000 entries in this folder are listed. Type the destination folder to reach the rest.";
    browserList.appendChild(note);
  }

  /// Continues a truncated folder listing: Load more for S3, the cap note for SFTP.
  function renderMoreFolders(
    prefix: string,
    token: string,
    seq: number,
    expectedBucket: string,
  ): void {
    if (sftp) renderFolderCapNote();
    else renderLoadMore(prefix, token, seq, expectedBucket);
  }

  function renderFolderError(message: string, retry: () => void): void {
    const wrap = document.createElement("div");
    wrap.className = "copy-move-browser-empty";
    wrap.setAttribute("role", "alert");
    const text = document.createElement("span");
    text.textContent = message;
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "btn btn--ghost";
    retryBtn.textContent = "Retry";
    retryBtn.addEventListener("click", retry);
    wrap.append(text, " ", retryBtn);
    browserList.appendChild(wrap);
  }

  async function loadFolders(prefix: string): Promise<void> {
    const seq = ++loadFolderSeq;
    const expectedBucket = bucketSelect.value;
    browserList.innerHTML = "";
    browserList.insertAdjacentHTML(
      "beforeend",
      '<div class="copy-move-browser-loading">Loading…</div>',
    );
    renderBrowserCrumbs(prefix);

    try {
      const page = await fetchFolderPage(prefix, "");
      if (isBrowseStale(seq, expectedBucket)) return;
      browserList.innerHTML = "";
      if (page.prefixes.length === 0 && !page.truncated) {
        browserList.insertAdjacentHTML(
          "beforeend",
          '<div class="copy-move-browser-empty">No subfolders</div>',
        );
        return;
      }
      renderFolderRows(prefix, page.prefixes);
      if (page.truncated)
        renderMoreFolders(prefix, page.nextToken, seq, expectedBucket);
    } catch (err) {
      if (isBrowseStale(seq, expectedBucket)) return;
      browserList.innerHTML = "";
      renderFolderError(`Failed to load folders: ${friendlyError(err)}`, () => {
        void loadFolders(prefix);
      });
    }
  }

  function renderBrowserCrumbs(prefix: string): void {
    browserCrumbs.innerHTML = "";
    const rootBtn = document.createElement("button");
    rootBtn.type = "button";
    rootBtn.textContent = "/";
    rootBtn.addEventListener("click", () => void loadFolders(""));
    browserCrumbs.appendChild(rootBtn);

    if (prefix) {
      const parts = prefix.replace(/\/$/, "").split("/");
      let accumulated = "";
      for (let i = 0; i < parts.length; i++) {
        accumulated += parts[i] + "/";
        const sep = document.createElement("span");
        sep.className = "crumb-sep";
        sep.textContent = "/";
        browserCrumbs.appendChild(sep);

        if (i === parts.length - 1) {
          const current = document.createElement("span");
          current.className = "crumb-current";
          current.textContent = parts[i];
          browserCrumbs.appendChild(current);
        } else {
          const crumbBtn = document.createElement("button");
          crumbBtn.type = "button";
          crumbBtn.textContent = parts[i];
          const target = accumulated;
          crumbBtn.addEventListener("click", () => void loadFolders(target));
          browserCrumbs.appendChild(crumbBtn);
        }
      }
    }
  }

  browserToggle.onclick = () => {
    const willShow = browserPanel.hidden;
    browserPanel.hidden = !willShow;
    browserToggle.textContent = willShow
      ? "Browse folders ▼"
      : "Browse folders ▶";
    if (willShow) void loadFolders(state.currentPrefix);
  };

  bucketSelect.onchange = () => {
    const typedPath = pathInput.value.trim();
    const resolvedPath =
      isSingleFile && typedPath.endsWith("/")
        ? typedPath + basename(fileKeys[0])
        : typedPath;
    showDestinationError(
      resolvedPath ? findSelfDestinationError(resolvedPath) : null,
    );
    renderRecentDestinations();
    if (!browserPanel.hidden) void loadFolders("");
  };

  let operationGeneration = 0;
  const runIsCurrent = (runGeneration: number): boolean =>
    dialogGeneration === copyMoveDialogGeneration &&
    runGeneration === operationGeneration;

  // Move stays disabled on providers without verified conditional delete,
  // even while a copy runs or after the dialog resets.
  const setOperationBusy = (busy: boolean): void => {
    copyBtn.disabled = busy;
    moveBtn.disabled = busy || !moveSupported;
  };

  const closeFn = () => {
    // A stale async run from an earlier dialog must not close a dialog that was
    // opened later against the same shared DOM nodes.
    if (dialogGeneration !== copyMoveDialogGeneration) return;
    setOperationBusy(false);
    copyMoveDialogGeneration += 1;
    operationGeneration += 1;
    overlay.classList.remove("active");
    browserPanel.hidden = true;
  };

  const srcBucket = sourceSnap.bucket;
  const conflictSession: ConflictPromptSession = { applyAll: null };
  let operationInFlight = false;

  /// SFTP move: each item is renamed into the chosen folder. No transfer rows
  /// and no copy receipts; a failed item is listed in one summary.
  const runSftpMoveFromDialog = async (): Promise<void> => {
    if (operationInFlight) return;
    if (sourceChanged()) {
      setStatus(
        "Move cancelled because connection or selection changed.",
        5000,
      );
      closeFn();
      return;
    }
    const typed = pathInput.value.trim();
    if (!typed) {
      showDestinationError("Destination folder is required.");
      pathInput.focus();
      return;
    }
    const folderKey = typed.replace(/^\/+/, "").replace(/\/+$/, "");
    let destination: string;
    let sources: string[];
    try {
      destination = sftpPathFromKey(folderKey);
      sources = [...fileKeys, ...prefixes].map((key) => sftpPathFromKey(key));
    } catch (err) {
      showDestinationError(friendlyError(err));
      pathInput.focus();
      return;
    }
    const plan = planSftpMove(sources, destination);
    if (plan.refusal !== null) {
      showDestinationError(plan.refusal);
      pathInput.focus();
      return;
    }

    operationInFlight = true;
    setOperationBusy(true);
    // Closing the dialog or switching session makes this run stale, so it
    // must not change the selection or status of whatever is current then.
    const runGeneration = ++operationGeneration;
    const connectionId = sourceSnap.connectionId;
    try {
      setStatus("Moving…");
      const summary = await runSftpMove(plan.items, {
        rename: (fromPath, toPath) =>
          sftpRename(connectionId, fromPath, toPath, false),
        isConnectionLost: isSftpConnectionLost,
      });
      if (summary.lostError !== null) {
        await reportSftpConnectionLost(summary.lostError);
        closeFn();
        return;
      }
      const folderName = destination === "/" ? "/" : sftpLeafName(destination);
      const sentence = describeSftpMoveSummary(
        summary,
        plan.items.length,
        folderName,
      );
      rememberCopyMoveDestination(
        "sftp",
        recentHost,
        folderKey === "" ? "" : `${folderKey}/`,
      );
      if (!runIsCurrent(runGeneration)) {
        // The moves happened, so the activity log keeps the result. The
        // selection and status belong to the session that is current now.
        logActivity(
          sentence.message,
          sentence.tone === "success" ? "success" : "warning",
        );
        return;
      }
      clearSelection();
      try {
        const committed = await refreshObjects(
          sourceSnap.bucket,
          sourceSnap.prefix,
          { supersedePending: false },
        );
        if (committed && !connectionIdentityChanged(sourceSnap)) {
          renderObjectTable();
        }
      } catch (refreshErr) {
        if (await reportSftpConnectionLost(refreshErr)) {
          closeFn();
          return;
        }
        logActivity(
          `Listing refresh after move failed: ${friendlyError(refreshErr)}`,
          "warning",
        );
      }
      setStatus(
        sentence.message,
        sentence.tone === "success" ? 8000 : undefined,
      );
      logActivity(
        sentence.message,
        sentence.tone === "success" ? "success" : "warning",
      );
      closeFn();
    } catch (err) {
      if (await reportSftpConnectionLost(err)) {
        closeFn();
        return;
      }
      if (!runIsCurrent(runGeneration)) {
        logActivity(`Move failed: ${friendlyError(err)}`, "error");
        return;
      }
      setStatus(`Move failed: ${friendlyError(err)}`);
      logActivity(`Move failed: ${friendlyError(err)}`, "error");
    } finally {
      operationInFlight = false;
      if (dialogGeneration === copyMoveDialogGeneration) {
        setOperationBusy(false);
      }
    }
  };

  const runCopy = async (move: boolean) => {
    if (operationInFlight) return;
    if (sftp) {
      if (move) await runSftpMoveFromDialog();
      return;
    }
    if (move && !state.conditionalDeleteSupported) return;
    const runGeneration = ++operationGeneration;
    if (sourceChanged()) {
      setStatus(
        `${move ? "Move" : "Copy"} cancelled because connection or selection changed.`,
        5000,
      );
      closeFn();
      return;
    }
    conflictSession.applyAll = null;
    conflictSession.unguardedWriteAuthorized = false;
    const dstBucket = bucketSelect.value;
    const typedPath = pathInput.value.trim();
    // A single file sent to "folder/" goes inside that folder. Written
    // verbatim it would become the folder marker's bytes and, on a move, the
    // source would be deleted while the file hid behind an empty folder.
    const dstPath =
      isSingleFile && typedPath.endsWith("/")
        ? typedPath + basename(fileKeys[0])
        : typedPath;
    if (!dstPath) {
      showDestinationError("Destination path is required.");
      pathInput.focus();
      return;
    }
    const selfError = findSelfDestinationError(dstPath);
    if (selfError !== null) {
      showDestinationError(selfError);
      pathInput.focus();
      return;
    }
    const action = move ? "move" : "copy";
    operationInFlight = true;
    setOperationBusy(true);

    try {
      setStatus(`Preparing ${action} transfers…`);
      const queuedEntries: CopyMoveQueueEntry[] = [];
      let skippedFiles = 0;
      let skippedFolders = 0;
      let cancelledWrites = 0;

      if (isSingleFile) {
        const sourceSize =
          state.objects.find((object) => object.key === fileKeys[0])?.size ??
          undefined;
        const intent = await resolveObjectConflict(
          sourceSnap.connectionId,
          dstBucket,
          dstPath,
          conflictSession,
          false,
          { operation: "copy", byteLength: sourceSize },
        );
        if (!runIsCurrent(runGeneration)) return;
        if (intent === "skip") {
          setStatus(
            `Skipped "${basename(fileKeys[0])}" (destination exists).`,
            5000,
          );
          return;
        }
        if (intent === "cancel") {
          setStatus(
            `${move ? "Move" : "Copy"} cancelled: unconditional write was not authorized.`,
            5000,
          );
          return;
        }
        queuedEntries.push({
          operation: move ? "move" : "copy",
          sourceBucket: srcBucket,
          fileName: basename(fileKeys[0]),
          sourceKey: fileKeys[0],
          destinationBucket: dstBucket,
          destinationKey: dstPath,
          conflictResolution: state.currentSettings.conflictPolicy,
          overwrite: intent.overwrite,
          ...(sourceSize === undefined ? {} : { size: sourceSize }),
        });
      } else {
        const prefix = dstPath.endsWith("/") ? dstPath : dstPath + "/";
        for (const [fileIndex, key] of fileKeys.entries()) {
          const dstKey = prefix + basename(key);
          const sourceSize =
            state.objects.find((object) => object.key === key)?.size ??
            undefined;
          const intent = await resolveObjectConflict(
            sourceSnap.connectionId,
            dstBucket,
            dstKey,
            conflictSession,
            true,
            {
              operation: "copy",
              byteLength: sourceSize,
              remainingCount: fileKeys.length - fileIndex - 1 + prefixes.length,
            },
          );
          if (!runIsCurrent(runGeneration)) return;
          if (intent === "skip") {
            skippedFiles += 1;
            continue;
          }
          if (intent === "cancel") {
            cancelledWrites += 1;
            continue;
          }
          queuedEntries.push({
            operation: move ? "move" : "copy",
            sourceBucket: srcBucket,
            fileName: basename(key),
            sourceKey: key,
            destinationBucket: dstBucket,
            destinationKey: dstKey,
            conflictResolution: state.currentSettings.conflictPolicy,
            overwrite: intent.overwrite,
            ...(sourceSize === undefined ? {} : { size: sourceSize }),
          });
        }
        for (const [prefixIndex, srcPrefix] of prefixes.entries()) {
          const folderName = basename(srcPrefix.replace(/\/$/, ""));
          const dstPrefix = isSingleFolder ? prefix : prefix + folderName + "/";
          let folderHasConflict = false;
          try {
            const existing = await invokeS3For<{
              objects: Array<{ key: string }>;
              prefixes: string[];
            }>(sourceSnap.connectionId, "list_objects", {
              bucket: dstBucket,
              prefix: dstPrefix,
              delimiter: "",
              continuationToken: "",
            });
            if (!runIsCurrent(runGeneration)) return;
            folderHasConflict =
              existing.objects.length > 0 || existing.prefixes.length > 0;
          } catch (err) {
            if (!runIsCurrent(runGeneration)) return;
            folderHasConflict = true;
            logActivity(
              `Could not check whether ${displayLocation(state.protocol, dstBucket, dstPrefix)} exists (${friendlyError(err)}). ` +
                "Treating it as a conflict.",
              "warning",
            );
          }
          if (folderHasConflict) {
            let decision: Exclude<ConflictPolicy, "ask">;
            if (conflictSession.applyAll) {
              decision = conflictSession.applyAll;
            } else if (state.currentSettings.conflictPolicy === "replace") {
              decision = "replace";
            } else if (state.currentSettings.conflictPolicy === "skip") {
              decision = "skip";
            } else {
              decision = await resolveConflictChoice(
                displayLocation(state.protocol, dstBucket, dstPrefix),
                conflictSession,
                true,
                { remainingCount: prefixes.length - prefixIndex - 1 },
              );
              if (!runIsCurrent(runGeneration)) return;
            }
            if (decision === "skip") {
              skippedFolders += 1;
              continue;
            }
            queuedEntries.push({
              operation: move ? "move" : "copy",
              sourceBucket: srcBucket,
              fileName: folderName,
              sourcePrefix: srcPrefix,
              destinationBucket: dstBucket,
              destinationPrefix: dstPrefix,
              conflictResolution: state.currentSettings.conflictPolicy,
              overwrite: true,
            });
            continue;
          }

          const absentIntent =
            state.currentSettings.conflictPolicy === "replace" ||
            conflictSession.applyAll === "replace"
              ? { overwrite: true }
              : await resolveAbsentObjectWriteIntent(conflictSession, true, {
                  operation: "copy",
                  byteLength: SMALL_OBJECT_BYTE_LENGTH,
                });
          if (!runIsCurrent(runGeneration)) return;
          if (absentIntent === "cancel") {
            cancelledWrites += 1;
            continue;
          }
          queuedEntries.push({
            operation: move ? "move" : "copy",
            sourceBucket: srcBucket,
            fileName: folderName,
            sourcePrefix: srcPrefix,
            destinationBucket: dstBucket,
            destinationPrefix: dstPrefix,
            conflictResolution: state.currentSettings.conflictPolicy,
            overwrite: absentIntent.overwrite,
          });
        }
      }

      if (queuedEntries.length === 0) {
        const reason =
          cancelledWrites > 0
            ? "unconditional writes were not authorized"
            : "all conflicts were skipped";
        setStatus(`No copy/move transfers queued (${reason}).`, 5000);
        return;
      }

      if (!runIsCurrent(runGeneration)) return;
      if (sourceChanged()) {
        setStatus(
          `${move ? "Move" : "Copy"} cancelled because connection or selection changed.`,
          5000,
        );
        closeFn();
        return;
      }

      const queueResult = enqueueCopyMoveEntries(queuedEntries, sourceTarget);
      if (!queueResult.accepted) {
        // The queue has already logged and toasted the reason. Keep the dialog
        // and selection so the user can resolve recovery and submit again.
        showRefusal(
          queueResult.reason ?? "The transfer queue did not accept this.",
        );
        return;
      }
      const destinationPrefix = dstPath.endsWith("/") ? dstPath : `${dstPath}/`;
      rememberCopyMoveDestination(
        "s3",
        dstBucket,
        isSingleFile
          ? destinationLocation(dstPath)
          : isSingleFolder
            ? destinationLocation(destinationPrefix.replace(/\/+$/, ""))
            : destinationPrefix,
        sourceSnap.connectionIdentity,
      );
      const skippedTotal = skippedFiles + skippedFolders;
      const skippedLabel =
        skippedTotal > 0
          ? ` Skipped ${skippedTotal} due to destination conflicts.`
          : "";
      const cancelledLabel =
        cancelledWrites > 0
          ? ` Cancelled ${cancelledWrites} unconditional write${cancelledWrites === 1 ? "" : "s"}.`
          : "";
      setStatus(
        `Queued ${plural(queueResult.count, "item")}.${skippedLabel}${cancelledLabel}`,
        5000,
      );
      logActivity(
        `Queued ${plural(queueResult.count, `${action} transfer`)} to "${displayLocation(state.protocol, dstBucket, dstPath)}".${skippedLabel}${cancelledLabel}`,
        "success",
      );
      closeFn();
      clearSelection();
    } catch (err) {
      if (!runIsCurrent(runGeneration)) return;
      setStatus(`${move ? "Move" : "Copy"} failed: ${friendlyError(err)}`);
      logActivity(
        `${move ? "Move" : "Copy"} failed: ${friendlyError(err)}`,
        "error",
      );
    } finally {
      operationInFlight = false;
      if (dialogGeneration === copyMoveDialogGeneration) {
        setOperationBusy(false);
      }
    }
  };

  copyBtn.onclick = () => void runCopy(false);
  moveBtn.onclick = () => void runCopy(true);
  cancelBtn.onclick = closeFn;
  closeBtn.onclick = closeFn;

  setOperationBusy(false);
  activeCloseCopyMove = closeFn;
  overlay.classList.add("active");
  pathInput.focus();
  pathInput.select();
}
