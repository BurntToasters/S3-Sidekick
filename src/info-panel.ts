import {
  invokeS3,
  invokeS3For,
  captureConnectionSnapshot,
  connectionIdentityChanged,
} from "./connection.ts";
import type { ConnectionSnapshot } from "./connection.ts";
import {
  $,
  escapeHtml,
  formatSize,
  formatDate,
  basename,
  getIconHtml,
  friendlyError,
  plural,
} from "./utils.ts";
import { state } from "./state.ts";
import type { SelectionEntry } from "./app-selection.ts";
import { showConfirm } from "./dialogs.ts";
import { sftpPathFromKey, type SftpEntry, type SftpEntryKind } from "./sftp.ts";
import { sftpStat } from "./sftp-commands.ts";
import {
  formatSftpPermissions,
  reportSftpConnectionLost,
  isSftpNameLossy,
  SFTP_LOSSY_REASON,
} from "./sftp-move.ts";
import { restoreTableSelectionFromInspector } from "./layout-render-bridge.ts";
import type { InspectorInfoTab } from "./inspector.ts";
import {
  getInfoTitleEl,
  getInfoBodyEl,
  getInfoSaveBtn,
  setInfoOverlayActive,
  clearInfoOverlayActive,
  shouldUseInspectorMount,
} from "./inspector-mount.ts";
import {
  ensureInspectorOpenForPane,
  focusInspectorInfoPane,
  markInspectorHasContent,
  setInspectorTitle,
} from "./inspector-host.ts";

interface HeadObjectResponse {
  content_type: string;
  content_length: number;
  last_modified: string;
  etag: string;
  storage_class: string;
  cache_control: string;
  content_disposition: string;
  content_encoding: string;
  server_side_encryption: string;
  metadata: Record<string, string>;
}

interface AclGrant {
  grantee: string;
  permission: string;
}

interface AclResponse {
  owner: string;
  grants: AclGrant[];
}

type ObjectVisibility = "private" | "public-read";
type VisibilitySelection = "unchanged" | ObjectVisibility;

/** Fired after the Properties pane closes, so the inspector can re-render. */
export const INFO_PANEL_CLOSED_EVENT = "s3-sidekick:info-panel-closed";

let currentKey = "";
let batchKeys: string[] = [];
// The selection the pane was opened for; Keep editing selects it again.
let shownEntries: SelectionEntry[] = [];
let batchFolderCount = 0;
let headData: HeadObjectResponse | null = null;
let aclData: AclResponse | null = null;
let metadataRows: { key: string; value: string }[] = [];
// `general` and `s3` exist only for the legacy overlay tabs; the inspector
// shows the merged `details` view instead.
let activeTab: InspectorInfoTab | "general" | "s3" = "details";
let panelRequestToken = 0;
/** Latest URL build; a superseded render must not append a second block. */
let urlBuildToken = 0;
let metadataDirty = false;
let aclDirty = false;
let selectedVisibility: VisibilitySelection = "unchanged";
let initialSingleVisibility: ObjectVisibility | null = null;

const HEADER_SUGGESTIONS: string[] = [
  "Content-Type",
  "Cache-Control",
  "Content-Disposition",
  "Content-Encoding",
  "Content-Language",
  "Expires",
];

const VALUE_SUGGESTIONS: Record<string, string[]> = {
  "Content-Type": [
    "application/json",
    "application/octet-stream",
    "application/pdf",
    "application/xml",
    "application/zip",
    "application/gzip",
    "application/javascript",
    "audio/mpeg",
    "audio/ogg",
    "font/woff2",
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/svg+xml",
    "image/webp",
    "text/css",
    "text/csv",
    "text/html",
    "text/plain",
    "video/mp4",
    "video/webm",
  ],
  "Cache-Control": [
    "no-cache",
    "no-store",
    "max-age=3600",
    "max-age=86400",
    "max-age=31536000",
    "max-age=31536000, immutable",
    "public, max-age=3600",
    "public, max-age=86400",
    "private, max-age=3600",
    "no-cache, no-store, must-revalidate",
  ],
  "Content-Disposition": ["inline", "attachment"],
  "Content-Encoding": ["gzip", "br", "deflate", "identity"],
  "Content-Language": [
    "en",
    "en-US",
    "es",
    "fr",
    "de",
    "ja",
    "zh",
    "pt",
    "ar",
    "ru",
  ],
};

function normalizeVisibility(value: string): ObjectVisibility | null {
  if (value === "private" || value === "public-read") {
    return value;
  }
  return null;
}

function deriveAclVisibility(data: AclResponse): ObjectVisibility {
  const hasPublicRead = data.grants.some((grant) => {
    const permission = grant.permission.trim().toUpperCase();
    if (permission !== "READ") return false;
    const grantee = grant.grantee.toLowerCase();
    return grantee.includes("allusers") || grantee.includes("/global/allusers");
  });
  return hasPublicRead ? "public-read" : "private";
}

function setInspectorFooterVisible(visible: boolean): void {
  if (!shouldUseInspectorMount()) return;
  const footer = document
    .getElementById("inspector-info-save")
    ?.closest(".inspector-panel__footer");
  if (footer instanceof HTMLElement) {
    footer.hidden = !visible;
  }
}

/**
 * Inspector footer rule: the footer appears only on the Metadata or
 * Permissions view, and only while an edit is unsaved. A batch has no
 * sub-tabs and edits both sections on one screen, so it counts as editable.
 * The legacy overlay footer always shows and is unaffected.
 */
function updateInspectorFooter(): void {
  if (!shouldUseInspectorMount()) return;
  const onEditableTab =
    batchKeys.length > 0 ||
    activeTab === "metadata" ||
    activeTab === "permissions";
  setInspectorFooterVisible(onEditableTab && (metadataDirty || aclDirty));
}

function resetEditorState(): void {
  metadataDirty = false;
  aclDirty = false;
  selectedVisibility = "unchanged";
  initialSingleVisibility = null;
  updateInspectorFooter();
}

/**
 * Forget fetched HEAD and ACL responses so the next render re-reads them.
 * Manual Refresh calls this; unsaved edits stay intact.
 */
export function invalidateInfoPanelCaches(): void {
  headData = null;
  aclData = null;
  // Invalidate an in-flight HEAD/ACL read so it cannot repopulate the cache
  // with the pre-refresh response.
  panelRequestToken += 1;
  urlBuildToken += 1;
}

function fileKeysOf(entries: readonly SelectionEntry[]): string[] {
  return entries
    .filter((entry) => entry.kind === "file")
    .map((entry) => entry.key);
}

/**
 * Whether the Properties pane already shows these entries, so a re-selection
 * of the same object does not ask to discard edits.
 */
export function infoPanelShowsEntries(
  entries: readonly SelectionEntry[],
): boolean {
  if (entries.length === 1) {
    return (
      currentKey !== "" &&
      entries[0].kind === "file" &&
      currentKey === entries[0].key
    );
  }
  const files = fileKeysOf(entries);
  return (
    currentKey === "" &&
    files.length === batchKeys.length &&
    files.every((key, i) => key === batchKeys[i])
  );
}

/** The entries the Properties pane was last opened for. */
export function getInfoPanelEntries(): SelectionEntry[] {
  return shownEntries.map((entry) => ({ ...entry }));
}

export async function openInfoPanel(
  entries: readonly SelectionEntry[],
  tab: InspectorInfoTab = "details",
): Promise<void> {
  // Switching to another object would reset the editor; ask first instead of
  // silently dropping unsaved metadata or visibility edits.
  if (
    !infoPanelShowsEntries(entries) &&
    !(await confirmDiscardInfoProperties())
  ) {
    restoreTableSelectionFromInspector(getInfoPanelEntries());
    return;
  }
  shownEntries = entries.map((entry) => ({ ...entry }));
  ensureInspectorOpenForPane(tab);
  if (shouldUseInspectorMount()) {
    focusInspectorInfoPane(tab);
    markInspectorHasContent();
    showHeaderFor(entries);
  }

  const title = getInfoTitleEl();
  const saveBtn = getInfoSaveBtn();
  saveBtn.textContent = "Save";

  // SFTP properties are read-only and come from lstat, never from head_object.
  if (state.protocol === "sftp") {
    await openSftpProperties(entries);
    return;
  }

  if (entries.length > 1) {
    panelRequestToken += 1;
    currentKey = "";
    batchKeys = fileKeysOf(entries);
    metadataRows = [{ key: "", value: "" }];
    headData = null;
    aclData = null;
    resetEditorState();

    const folderCount = entries.length - batchKeys.length;
    batchFolderCount = folderCount;
    if (batchKeys.length === 0) {
      title.textContent = `${folderCount} folder${folderCount === 1 ? "" : "s"}`;
      setInfoOverlayActive(true);
      saveBtn.style.display = "none";
      setTabsVisible(false);
      updateInspectorFooter();
      const body = getInfoBodyEl();
      body.setAttribute("aria-busy", "false");
      body.innerHTML =
        `<div class="metadata-batch-info">` +
        `<p><strong>${folderCount} folder${folderCount === 1 ? "" : "s"}</strong> selected.</p>` +
        `<p class="metadata-batch-hint">Properties editing applies to files only.</p>` +
        `</div>`;
      return;
    }

    title.textContent =
      folderCount > 0
        ? `${batchKeys.length} file${batchKeys.length === 1 ? "" : "s"}, ${folderCount} folder${folderCount === 1 ? "" : "s"}`
        : `${batchKeys.length} item${batchKeys.length === 1 ? "" : "s"}`;
    setInfoOverlayActive(true);
    saveBtn.style.display = "";
    setInspectorFooterVisible(false);
    saveBtn.disabled = false;
    setTabsVisible(false);
    renderBatchView(getInfoBodyEl(), batchKeys, folderCount);
    return;
  }

  batchKeys = [];

  if (entries.length === 1 && entries[0].kind === "folder") {
    panelRequestToken += 1;
    currentKey = "";
    headData = null;
    aclData = null;
    metadataRows = [];
    resetEditorState();
    const folderPrefix = entries[0].key;
    title.textContent = basename(folderPrefix) || folderPrefix;
    setInfoOverlayActive(true);
    saveBtn.style.display = "none";
    setTabsVisible(false);
    updateInspectorFooter();
    renderFolderProperties(getInfoBodyEl(), folderPrefix);
    return;
  }

  const requestToken = ++panelRequestToken;
  currentKey = entries[0].key;
  const selectedKey = currentKey;
  title.textContent = basename(currentKey);
  setInfoOverlayActive(true);
  saveBtn.style.display = "";
  setInspectorFooterVisible(false);
  saveBtn.disabled = true;
  setTabsVisible(true);
  activeTab = tab;
  updateTabUI();

  headData = null;
  aclData = null;
  metadataRows = [];
  resetEditorState();

  const body = getInfoBodyEl();
  body.setAttribute("aria-busy", "true");
  body.innerHTML = `<div class="metadata-loading" role="status"><span class="spinner" aria-hidden="true"></span>Loading&#8230;</div>`;

  try {
    const nextHeadData = await invokeS3<HeadObjectResponse>("head_object", {
      bucket: state.currentBucket,
      key: selectedKey,
    });
    if (requestToken !== panelRequestToken || currentKey !== selectedKey) {
      return;
    }
    headData = nextHeadData;

    metadataRows = [{ key: "Content-Type", value: headData.content_type }];
    for (const [k, v] of Object.entries(headData.metadata ?? {})) {
      metadataRows.push({ key: k, value: v });
    }

    saveBtn.disabled = false;
    body.setAttribute("aria-busy", "false");
    renderTab();
  } catch (err) {
    if (requestToken !== panelRequestToken || currentKey !== selectedKey) {
      return;
    }
    body.setAttribute("aria-busy", "false");
    renderLoadError(body, `Failed to load: ${escapeHtml(friendlyError(err))}`);
  }
}

function sftpKindLabel(kind: SftpEntryKind): string {
  switch (kind) {
    case "file":
      return "File";
    case "dir":
      return "Folder";
    case "symlink":
      return "Symbolic link";
    case "other":
      return "Other";
  }
}

/** Owner or group: the name when the server sent one, else the numeric id. */
function sftpOwnerLabel(name: string | null, id: number | null): string {
  if (name) return name;
  return id === null ? "—" : String(id);
}

function sftpNotesHtml(notes: string[]): string {
  return notes
    .filter(Boolean)
    .map((note) => `<p class="metadata-batch-hint">${escapeHtml(note)}</p>`)
    .join("");
}

/** Formats an SFTP mtime (seconds since Unix epoch), refusing out-of-range dates. */
export function mtimeToIso(mtime: number | null): string {
  if (mtime === null || !Number.isFinite(mtime)) return "—";
  const ms = mtime * 1000;
  // JS Date accepts ±8.64e15 ms from the epoch; anything outside throws RangeError.
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return "—";
  return formatDate(new Date(ms).toISOString());
}

function sftpDetailsHtml(stat: SftpEntry, path: string): string {
  const sizeText =
    stat.kind === "dir" || stat.size === null ? "—" : formatSize(stat.size);
  const modifiedText = mtimeToIso(stat.mtime);
  const notes = [
    stat.kind === "symlink"
      ? "Symbolic link. Links are shown but not followed."
      : "",
    stat.name_lossy ? SFTP_LOSSY_REASON : "",
  ];
  return (
    `<div data-sftp-details>` +
    infoSection("Name & path") +
    infoRow("Name", stat.name) +
    infoRowCopyable("Path", path, true) +
    infoSection("Type & size") +
    infoRow("Kind", sftpKindLabel(stat.kind)) +
    infoRow("Size", sizeText) +
    infoRow("Last modified", modifiedText) +
    infoSection("Permissions & owner") +
    infoRow("Permissions", formatSftpPermissions(stat.permissions), true) +
    infoRow("Owner", sftpOwnerLabel(stat.owner, stat.uid)) +
    infoRow("Group", sftpOwnerLabel(stat.group, stat.gid)) +
    sftpNotesHtml(notes) +
    `</div>`
  );
}

/** A non-UTF-8 name cannot be stat'ed by the backend, so only its name and the reason are shown. */
function sftpLossyDetailsHtml(name: string): string {
  return (
    `<div data-sftp-details>` +
    infoSection("Name & path") +
    infoRow("Name", name) +
    sftpNotesHtml([SFTP_LOSSY_REASON]) +
    `</div>`
  );
}

/**
 * Properties of the SFTP selection. One item is read with `sftp_stat`; several
 * items get a count. Tabs and Save stay hidden: S3 metadata does not apply.
 */
async function openSftpProperties(
  entries: readonly SelectionEntry[],
): Promise<void> {
  const title = getInfoTitleEl();
  const saveBtn = getInfoSaveBtn();
  const body = getInfoBodyEl();
  const requestToken = ++panelRequestToken;
  currentKey = "";
  batchKeys = [];
  headData = null;
  aclData = null;
  metadataRows = [];
  resetEditorState();
  setInfoOverlayActive(true);
  saveBtn.style.display = "none";
  setInspectorFooterVisible(false);
  setTabsVisible(false);
  updateInspectorFooter();

  if (entries.length > 1) {
    title.textContent = `${plural(entries.length, "item")} selected`;
    body.setAttribute("aria-busy", "false");
    body.innerHTML =
      `<div class="metadata-batch-info">` +
      `<p><strong>${entries.length} items</strong> selected.</p>` +
      `<p class="metadata-batch-hint">Open one item to see its properties.</p>` +
      `</div>`;
    return;
  }

  const entry = entries[0];
  const path = sftpPathFromKey(entry.key);
  const leaf = basename(entry.key.replace(/\/$/, ""));
  title.textContent = leaf;
  if (entry.kind === "file") currentKey = entry.key;
  if (isSftpNameLossy(leaf)) {
    body.setAttribute("aria-busy", "false");
    body.innerHTML = sftpLossyDetailsHtml(leaf);
    return;
  }
  body.setAttribute("aria-busy", "true");
  body.innerHTML = `<div class="metadata-loading" role="status"><span class="spinner" aria-hidden="true"></span>Loading&#8230;</div>`;
  try {
    const stat = await sftpStat(state.connectionId, path);
    if (requestToken !== panelRequestToken) return;
    body.innerHTML = sftpDetailsHtml(stat, path);
    attachCopyButtons(body);
    body.setAttribute("aria-busy", "false");
  } catch (err) {
    if (requestToken !== panelRequestToken) return;
    if (await reportSftpConnectionLost(err)) return;
    renderLoadError(body, `Failed to load: ${escapeHtml(friendlyError(err))}`);
  }
}

/**
 * Names the opened selection in the inspector header, the one place the
 * inspector shows a file name. Matches what a selection sync shows, so a
 * direct Properties open does not leave the header on a stale title.
 */
function showHeaderFor(entries: readonly SelectionEntry[]): void {
  if (entries.length === 1) {
    setInspectorTitle(basename(entries[0].key), entries[0]);
  } else {
    setInspectorTitle(`${entries.length} selected`, null);
  }
}

/**
 * Load-error state: an alert with a Retry that re-issues the same request.
 * Shown for HEAD and ACL failures alike.
 */
function renderLoadError(body: HTMLElement, message: string): void {
  body.setAttribute("aria-busy", "false");
  body.innerHTML =
    `<div class="metadata-loading" role="alert">` +
    `${message} ` +
    `<button type="button" class="btn btn--sm" data-info-retry>Retry</button>` +
    `</div>`;
  body
    .querySelector<HTMLButtonElement>("[data-info-retry]")
    ?.addEventListener("click", () => {
      void retryInfoLoad();
    });
}

/** Re-runs the load that failed, for the entries the pane was opened for. */
function retryInfoLoad(): void {
  const tab: InspectorInfoTab =
    activeTab === "permissions"
      ? "permissions"
      : activeTab === "metadata"
        ? "metadata"
        : "details";
  const reportOpenFailure = (err: unknown): void => {
    setStatus(`Failed to reopen properties: ${friendlyError(err)}`);
  };
  if (batchKeys.length > 0) {
    void openInfoPanel(
      shownEntries.map((entry) => ({ ...entry })),
      tab,
    ).catch(reportOpenFailure);
    return;
  }
  if (currentKey) {
    void openInfoPanel([{ kind: "file", key: currentKey }], tab).catch(
      reportOpenFailure,
    );
    return;
  }
  if (shownEntries.length === 1 && shownEntries[0].kind === "folder") {
    void openInfoPanel([{ ...shownEntries[0] }], tab).catch(reportOpenFailure);
  }
}

/**
 * Explicit inspector tab switch (Details/Permissions/Metadata). Renders from
 * the already loaded object when possible instead of refetching.
 */
export function showInfoPanelTab(tab: InspectorInfoTab): void {
  activeTab = tab;
  updateTabUI();
  updateInspectorFooter();
  if (!headData && currentKey) {
    const entry: SelectionEntry = { kind: "file", key: currentKey };
    void openInfoPanel([entry], tab).catch((err) => {
      setStatus(`Failed to show ${tab}: ${friendlyError(err)}`);
    });
    return;
  }
  if (batchKeys.length > 0) {
    renderBatchView(getInfoBodyEl(), batchKeys, batchFolderCount);
    return;
  }
  renderTab();
}

function infoTabRoot(): ParentNode | null {
  if (shouldUseInspectorMount()) {
    return document.getElementById("inspector-pane-info");
  }
  return document.getElementById("info-overlay");
}

function setTabsVisible(visible: boolean): void {
  const root = infoTabRoot();
  const tabs = root?.querySelector<HTMLElement>(".info-tabs");
  if (tabs) {
    tabs.style.display = visible ? "" : "none";
  }
}

function updateTabUI(): void {
  const root = infoTabRoot();
  const tabs = root?.querySelectorAll<HTMLElement>(".info-tab") ?? [];
  for (const tab of tabs) {
    const isActive = tab.dataset.tab === activeTab;
    tab.classList.toggle("info-tab--active", isActive);
    tab.setAttribute("aria-selected", String(isActive));
    tab.setAttribute("tabindex", isActive ? "0" : "-1");
  }
  if (!shouldUseInspectorMount()) {
    // The legacy overlay has one panel that the tab bar controls. Name it after
    // the active tab only when that tab exists; Details has no legacy tab.
    const body = document.getElementById("info-body");
    const labelId = `info-tab-${activeTab}`;
    if (body && document.getElementById(labelId)) {
      body.setAttribute("aria-labelledby", labelId);
    } else {
      body?.removeAttribute("aria-labelledby");
    }
  }
}

const INFO_TAB_KEYS: readonly string[] = [
  "details",
  "permissions",
  "metadata",
  "general",
  "s3",
];

function isInfoTabKey(
  value: string,
): value is InspectorInfoTab | "general" | "s3" {
  return INFO_TAB_KEYS.includes(value);
}

export function switchTab(tab: string): void {
  if (!isInfoTabKey(tab)) return;
  activeTab = tab;
  updateTabUI();
  updateInspectorFooter();
  renderTab();
}

function renderTab(): void {
  if (!headData) return;
  const body = getInfoBodyEl();
  body.setAttribute("aria-busy", "false");

  if (activeTab === "details") {
    renderDetails(body);
  } else if (activeTab === "general") {
    renderGeneral(body);
  } else if (activeTab === "permissions") {
    void renderPermissions(body);
  } else if (activeTab === "metadata") {
    renderMetadata(body);
  } else if (activeTab === "s3") {
    renderS3(body);
  }
}

/**
 * The merged Details view: the old General and S3 tabs combined, with the
 * rows that appeared in both (Storage Class, Encryption, ETag) shown once.
 * The file name lives in the inspector header, so only the path repeats here.
 */
function renderDetails(body: HTMLElement): void {
  if (!headData) return;

  const httpHeaderRows = [
    infoRow("Content type", headData.content_type),
    headData.cache_control
      ? infoRow("Cache-Control", headData.cache_control)
      : "",
    headData.content_disposition
      ? infoRow("Content-Disposition", headData.content_disposition)
      : "",
    headData.content_encoding
      ? infoRow("Content-Encoding", headData.content_encoding)
      : "",
  ].filter(Boolean);

  body.innerHTML =
    infoSection("Name & path") +
    infoRowCopyable("Path", currentKey, true) +
    infoSection("Size & dates") +
    infoRow("Size", formatSize(headData.content_length)) +
    infoRow("Last modified", formatDate(headData.last_modified)) +
    infoRow("Storage class", headData.storage_class || "STANDARD") +
    infoRow("Encryption", headData.server_side_encryption || "None") +
    infoRowCopyable("ETag", headData.etag, true) +
    (httpHeaderRows.length > 0
      ? infoSection("HTTP headers") + httpHeaderRows.join("")
      : "");

  attachCopyButtons(body);
  void buildUrlAsync(body, currentKey, panelRequestToken, ++urlBuildToken);
}

function renderGeneral(body: HTMLElement): void {
  if (!headData) return;

  const storageClass = headData.storage_class || "STANDARD";
  const encryption = headData.server_side_encryption || "None";
  const httpHeaderRows = [
    infoRow("Content type", headData.content_type),
    headData.cache_control
      ? infoRow("Cache-Control", headData.cache_control)
      : "",
    headData.content_disposition
      ? infoRow("Content-Disposition", headData.content_disposition)
      : "",
    headData.content_encoding
      ? infoRow("Content-Encoding", headData.content_encoding)
      : "",
  ].filter(Boolean);

  body.innerHTML =
    infoSection("Name & path") +
    infoRow("Name", basename(currentKey)) +
    infoRowCopyable("Path", currentKey, true) +
    infoSection("Size & dates") +
    infoRow("Size", formatSize(headData.content_length)) +
    infoRow("Last modified", formatDate(headData.last_modified)) +
    infoRow("Storage class", storageClass) +
    infoRow("Encryption", encryption) +
    infoRowCopyable("ETag", headData.etag, true) +
    (httpHeaderRows.length > 0
      ? infoSection("HTTP headers") + httpHeaderRows.join("")
      : "");

  attachCopyButtons(body);
  void buildUrlAsync(body, currentKey, panelRequestToken, ++urlBuildToken);
}

function renderFolderProperties(body: HTMLElement, folderPrefix: string): void {
  const displayName = basename(folderPrefix) || folderPrefix;
  body.setAttribute("aria-busy", "false");
  body.innerHTML =
    infoSection("Location") +
    infoRow("Name", displayName) +
    infoRowCopyable("Path", folderPrefix, true) +
    `<p class="metadata-batch-hint">Folder selected. Property editing applies to files only.</p>`;
  attachCopyButtons(body);
}

async function buildUrlAsync(
  body: HTMLElement,
  expectedKey: string,
  requestToken: number,
  buildToken: number,
): Promise<void> {
  try {
    const url = await invokeS3<string>("build_object_url", {
      bucket: state.currentBucket,
      key: expectedKey,
    });
    if (
      buildToken === urlBuildToken &&
      requestToken === panelRequestToken &&
      (activeTab === "details" || activeTab === "general") &&
      currentKey === expectedKey &&
      url
    ) {
      body.querySelector(".metadata-url-block")?.remove();
      const urlBlock = document.createElement("div");
      urlBlock.className = "metadata-url-block";
      urlBlock.innerHTML =
        infoSection("Link") +
        `<div class="metadata-info-row metadata-info-row--copyable">` +
        `<span class="metadata-label">URL</span>` +
        `<span class="metadata-info-row__value metadata-value-url" title="${escapeHtml(url)}">${escapeHtml(url)}</span>` +
        `<button type="button" class="btn btn--ghost btn--sm metadata-copy-btn" data-copy-encoded="${encodeURIComponent(url)}" data-copy-label="URL" aria-label="Copy URL">Copy</button>` +
        `</div>`;
      body.appendChild(urlBlock);
      attachCopyButtons(urlBlock);
    }
  } catch {
    return;
  }
}

async function renderPermissions(body: HTMLElement): Promise<void> {
  const requestToken = panelRequestToken;
  const selectedKey = currentKey;
  body.setAttribute("aria-busy", "true");
  body.innerHTML = `<div class="metadata-loading" role="status"><span class="spinner" aria-hidden="true"></span>Loading permissions&#8230;</div>`;

  if (!aclData) {
    try {
      const nextAclData = await invokeS3<AclResponse>("get_object_acl", {
        bucket: state.currentBucket,
        key: selectedKey,
      });
      if (
        requestToken !== panelRequestToken ||
        currentKey !== selectedKey ||
        activeTab !== "permissions"
      ) {
        return;
      }
      aclData = nextAclData;
    } catch (err) {
      if (
        requestToken !== panelRequestToken ||
        currentKey !== selectedKey ||
        activeTab !== "permissions"
      ) {
        return;
      }
      renderLoadError(
        body,
        `Failed to load permissions: ${escapeHtml(friendlyError(err))}`,
      );
      return;
    }
  }

  const currentVisibility = deriveAclVisibility(aclData);
  if (initialSingleVisibility === null) {
    initialSingleVisibility = currentVisibility;
    if (selectedVisibility === "unchanged") {
      selectedVisibility = currentVisibility;
    }
  }

  let html = infoRow("Owner", aclData.owner || "N/A");
  html += `<div class="setting-section">Visibility</div>`;
  html +=
    `<div class="metadata-permissions-editor">` +
    `<label for="permissions-visibility" class="metadata-label">Access</label>` +
    `<select id="permissions-visibility" class="field metadata-visibility-select">` +
    `<option value="private">Private</option>` +
    `<option value="public-read">Public (read-only)</option>` +
    `</select>` +
    `<p class="metadata-batch-hint">Public allows anonymous read access to this object.</p>` +
    `</div>`;

  if (aclData.grants.length > 0) {
    html += `<div class="setting-section">Grants</div>`;
    html += `<table class="acl-table">`;
    html += `<thead><tr><th>Grantee</th><th>Permission</th></tr></thead><tbody>`;
    for (const g of aclData.grants) {
      html += `<tr><td>${escapeHtml(g.grantee)}</td><td>${escapeHtml(g.permission)}</td></tr>`;
    }
    html += `</tbody></table>`;
  } else {
    html += `<div class="acl-empty" role="status">No ACL grants found.</div>`;
  }

  body.setAttribute("aria-busy", "false");
  body.innerHTML = html;

  const visibilitySelect = body.querySelector<HTMLSelectElement>(
    "#permissions-visibility",
  );
  if (!visibilitySelect || !initialSingleVisibility) {
    return;
  }

  const effectiveSelection =
    selectedVisibility === "unchanged"
      ? initialSingleVisibility
      : selectedVisibility;
  visibilitySelect.value = effectiveSelection;
  aclDirty = effectiveSelection !== initialSingleVisibility;
  updateInspectorFooter();

  visibilitySelect.addEventListener("change", () => {
    const next = normalizeVisibility(visibilitySelect.value);
    if (!next || !initialSingleVisibility) return;
    selectedVisibility = next;
    aclDirty = next !== initialSingleVisibility;
    updateInspectorFooter();
  });
}

function renderBatchView(
  body: HTMLElement,
  keys: string[],
  folderCount: number,
): void {
  // Ctrl+A on a capped listing can select thousands of keys; rendering one
  // list item each froze the panel. It is informational, so cap the preview.
  const MAX_LISTED = 100;
  const shown = keys.slice(0, MAX_LISTED);
  const listItems = shown
    .map((k) => `<li>${escapeHtml(basename(k))}</li>`)
    .join("");
  const more =
    keys.length > shown.length
      ? `<li class="metadata-batch-more">+${keys.length - shown.length} more…</li>`
      : "";
  const folderNote =
    folderCount > 0
      ? `<p class="metadata-batch-hint">Folder selections are not edited; changes below apply to files only.</p>`
      : "";
  body.setAttribute("aria-busy", "false");
  body.innerHTML =
    `<div class="metadata-batch-info">` +
    `<p><strong>${escapeHtml(plural(keys.length, "file"))}</strong> in this selection.</p>` +
    folderNote +
    `<ul class="metadata-batch-list">${listItems}${more}</ul>` +
    `</div>` +
    `<div class="setting-section">Permissions</div>` +
    `<div class="metadata-permissions-editor">` +
    `<label for="batch-visibility" class="metadata-label">Access</label>` +
    `<select id="batch-visibility" class="field metadata-visibility-select">` +
    `<option value="unchanged">Keep unchanged</option>` +
    `<option value="private">Set private</option>` +
    `<option value="public-read">Set public (read-only)</option>` +
    `</select>` +
    `<p class="metadata-batch-hint">Use this to set all selected files to private or publicly readable.</p>` +
    `</div>` +
    `<div class="setting-section">Metadata</div>` +
    `<p class="metadata-batch-hint">Headers below will be merged into each file's existing metadata.</p>` +
    `<div id="metadata-entries"></div>` +
    `<button type="button" id="metadata-add-row" class="btn btn--ghost metadata-add-btn">+ Add header</button>`;

  const visibilitySelect =
    body.querySelector<HTMLSelectElement>("#batch-visibility");
  if (visibilitySelect) {
    visibilitySelect.value = selectedVisibility;
    visibilitySelect.addEventListener("change", () => {
      const next = visibilitySelect.value;
      if (
        next === "unchanged" ||
        next === "private" ||
        next === "public-read"
      ) {
        selectedVisibility = next;
      } else {
        selectedVisibility = "unchanged";
      }
      aclDirty = selectedVisibility !== "unchanged";
      updateInspectorFooter();
    });
  }

  renderEntryRows();
  const addRowBtn = body.querySelector<HTMLButtonElement>("#metadata-add-row");
  if (addRowBtn) {
    addRowBtn.addEventListener("click", () => {
      metadataRows.push({ key: "", value: "" });
      metadataDirty = true;
      renderEntryRows();
    });
  }
}

function renderMetadata(body: HTMLElement): void {
  let html = "";
  if (batchKeys.length === 0) {
    // Row 0 is the system Content-Type header; the rest are user metadata.
    html += `<div class="metadata-section-heading">System metadata</div>`;
    html += `<div data-metadata-section="system" id="metadata-system-entries"></div>`;
    html += `<div class="metadata-section-heading">User metadata</div>`;
  }
  html += `<div data-metadata-section="${batchKeys.length === 0 ? "user" : "all"}" id="metadata-entries"></div>`;
  html += `<button type="button" id="metadata-add-row" class="btn btn--ghost metadata-add-btn">+ Add header</button>`;
  body.innerHTML = html;
  renderEntryRows();
  const addRowBtn = body.querySelector<HTMLButtonElement>("#metadata-add-row");
  if (addRowBtn) {
    addRowBtn.addEventListener("click", () => {
      metadataRows.push({ key: "", value: "" });
      metadataDirty = true;
      updateInspectorFooter();
      renderEntryRows();
    });
  }
}

function buildValueDatalist(
  id: string,
  headerName: string,
): HTMLDataListElement {
  const datalist = document.createElement("datalist");
  datalist.id = id;
  const suggestions = VALUE_SUGGESTIONS[headerName] ?? [];
  for (const s of suggestions) {
    const opt = document.createElement("option");
    opt.value = s;
    datalist.appendChild(opt);
  }
  return datalist;
}

function renderEntryRows(): void {
  const container = $("metadata-entries");
  container.innerHTML = "";
  const isBatch = batchKeys.length > 0;
  const systemContainer = document.getElementById("metadata-system-entries");
  if (systemContainer) systemContainer.innerHTML = "";

  const keyDatalist = document.createElement("datalist");
  keyDatalist.id = "metadata-header-names";
  for (const name of HEADER_SUGGESTIONS) {
    const opt = document.createElement("option");
    opt.value = name;
    keyDatalist.appendChild(opt);
  }
  container.appendChild(keyDatalist);

  for (let i = 0; i < metadataRows.length; i++) {
    const row = document.createElement("div");
    row.className = "metadata-entry";
    // Single-file row 0 is the system Content-Type header; it renders in the
    // system section instead of the user metadata list.
    const isSystemRow = !isBatch && i === 0 && systemContainer !== null;

    // Numbered only when several rows exist, so each input has its own name.
    const rowLabel = (base: string): string =>
      metadataRows.length > 1 ? `${base} ${i + 1}` : base;

    const keyInput = document.createElement("input");
    keyInput.type = "text";
    keyInput.className = "field metadata-entry__key";
    keyInput.setAttribute("aria-label", rowLabel("Metadata key"));
    keyInput.value = metadataRows[i].key;
    keyInput.placeholder = "Header name";
    keyInput.readOnly = !isBatch && i === 0;
    if (!keyInput.readOnly) {
      keyInput.setAttribute("list", "metadata-header-names");
    }

    const valDatalistId = `metadata-val-${i}`;
    const valDatalist = buildValueDatalist(valDatalistId, metadataRows[i].key);
    (isSystemRow ? systemContainer : container).appendChild(valDatalist);

    const valInput = document.createElement("input");
    valInput.type = "text";
    valInput.className = "field metadata-entry__value";
    valInput.setAttribute("aria-label", rowLabel("Metadata value"));
    valInput.value = metadataRows[i].value;
    valInput.placeholder = "Value";
    valInput.setAttribute("list", valDatalistId);

    keyInput.addEventListener("input", () => {
      metadataRows[i].key = keyInput.value;
      metadataDirty = true;
      updateInspectorFooter();
      const newDatalist = buildValueDatalist(valDatalistId, keyInput.value);
      const old = document.getElementById(valDatalistId);
      if (old) old.replaceWith(newDatalist);
    });

    valInput.addEventListener("input", () => {
      metadataRows[i].value = valInput.value;
      metadataDirty = true;
      updateInspectorFooter();
    });

    row.appendChild(keyInput);
    row.appendChild(valInput);

    if (isBatch || i > 0) {
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn--icon metadata-entry__delete";
      delBtn.innerHTML = getIconHtml("x", {
        className: "lucide-icon",
        decorative: true,
      });
      delBtn.title = "Remove";
      delBtn.setAttribute("aria-label", "Remove metadata row");
      delBtn.addEventListener("click", () => {
        metadataRows.splice(i, 1);
        metadataDirty = true;
        updateInspectorFooter();
        renderEntryRows();
      });
      row.appendChild(delBtn);
    } else {
      // Matches the 32px delete button so single-file rows align with
      // multi-row entries (the old 30px spacer left a 2px misalignment).
      const spacer = document.createElement("span");
      spacer.className = "metadata-entry__spacer";
      row.appendChild(spacer);
    }

    (isSystemRow ? systemContainer : container).appendChild(row);
  }
  if (!isBatch && !container.querySelector(".metadata-entry")) {
    const hint = document.createElement("p");
    hint.className = "metadata-empty";
    hint.textContent = "No user metadata yet.";
    container.appendChild(hint);
  }
  updateInspectorFooter();
}

function renderS3(body: HTMLElement): void {
  if (!headData) return;
  body.innerHTML = [
    infoRow("Storage class", headData.storage_class || "STANDARD"),
    infoRow(
      "Server-side encryption",
      headData.server_side_encryption || "None",
    ),
    infoRow("ETag", headData.etag, true),
  ].join("");
}

function infoRow(label: string, value: string, mono = false): string {
  const cls = mono ? "metadata-value-mono" : "";
  return (
    `<div class="metadata-info-row">` +
    `<span class="metadata-label">${escapeHtml(label)}</span>` +
    `<span class="metadata-info-row__value ${cls}">${escapeHtml(value)}</span>` +
    `</div>`
  );
}

function infoSection(title: string): string {
  return `<div class="metadata-section-heading">${escapeHtml(title)}</div>`;
}

/**
 * Escaped text with a line-break opportunity after each slash, so long paths
 * wrap between segments. The copy button still copies the raw value.
 */
function wrappableText(value: string): string {
  return escapeHtml(value).replace(/\//g, "/<wbr>");
}

function infoRowCopyable(label: string, value: string, mono = false): string {
  const cls = mono ? "metadata-value-mono" : "";
  return (
    `<div class="metadata-info-row metadata-info-row--copyable">` +
    `<span class="metadata-label">${escapeHtml(label)}</span>` +
    `<span class="metadata-info-row__value ${cls}" title="${escapeHtml(value)}">${wrappableText(value)}</span>` +
    `<button type="button" class="btn btn--ghost btn--sm metadata-copy-btn" data-copy-encoded="${encodeURIComponent(value)}" data-copy-label="${escapeHtml(label)}" aria-label="Copy ${escapeHtml(label)}">Copy</button>` +
    `</div>`
  );
}

async function copyPropertyValue(value: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    setStatus(`${label} copied to clipboard.`, 5000);
  } catch (err) {
    setStatus(`Failed to copy: ${friendlyError(err)}`);
  }
}

function attachCopyButtons(root: ParentNode): void {
  root
    .querySelectorAll<HTMLButtonElement>(".metadata-copy-btn")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const encoded = btn.dataset.copyEncoded ?? "";
        const label = btn.dataset.copyLabel ?? "Value";
        void copyPropertyValue(decodeURIComponent(encoded), label);
      });
    });
}

function errorText(err: unknown): string {
  return friendlyError(err);
}

export function hasUnsavedInfoChanges(): boolean {
  return metadataDirty || aclDirty;
}

export async function confirmDiscardInfoProperties(): Promise<boolean> {
  if (!hasUnsavedInfoChanges()) return true;
  const discard = await showConfirm(
    "Discard changes?",
    "You have unsaved property changes.",
    {
      okLabel: "Discard",
      okDanger: true,
      cancelLabel: "Keep editing",
    },
  );
  // Once discarded the edits are gone; leaving the dirty flags set would
  // re-ask on every later navigation or close for changes no longer shown.
  if (discard) resetEditorState();
  return discard;
}

export async function requestCloseInfoPanel(): Promise<boolean> {
  if (!(await confirmDiscardInfoProperties())) return false;
  closeInfoPanel();
  return true;
}

function collectSingleMetadata(): {
  contentType: string;
  metadata: Record<string, string>;
} {
  const contentType =
    metadataRows.length > 0
      ? metadataRows[0].value
      : "application/octet-stream";
  const customMeta: Record<string, string> = {};
  for (let i = 1; i < metadataRows.length; i++) {
    const k = metadataRows[i].key.trim();
    const v = metadataRows[i].value;
    if (k) customMeta[k] = v;
  }
  return { contentType, metadata: customMeta };
}

function collectBatchMetadata(): Record<string, string> {
  const newMeta: Record<string, string> = {};
  for (const row of metadataRows) {
    const k = row.key.trim();
    if (k) newMeta[k] = row.value;
  }
  return newMeta;
}

export async function saveInfoPanel(): Promise<void> {
  if (batchKeys.length > 0) {
    await saveBatchChanges();
    return;
  }
  await saveSingleChanges();
}

/**
 * Removed keys: the pane may still edit an object the listing no longer has.
 * Pass the same discard gate as navigation, then close instead of saving into
 * a dangling row or re-adding it.
 */
async function confirmEditedObjectsStillListed(
  keys: string[],
): Promise<boolean> {
  if (keys.length === 0) return true;
  const listed = new Set(
    state.objects.filter((object) => !object.is_folder).map((o) => o.key),
  );
  if (keys.every((key) => listed.has(key))) return true;
  const discard = await confirmDiscardInfoProperties();
  if (!discard) return false;
  closeInfoPanel();
  setStatus(
    "The edited object is no longer in the listing. Properties were closed.",
    5000,
  );
  return false;
}

async function saveSingleChanges(): Promise<void> {
  const selectedKey = currentKey;
  let target: ConnectionSnapshot;
  try {
    target = captureConnectionSnapshot();
  } catch {
    setStatus("Save cancelled: not connected.", 5000);
    return;
  }
  const requestToken = panelRequestToken;
  if (!selectedKey) return;
  if (!(await confirmEditedObjectsStillListed([selectedKey]))) return;
  if (requestToken !== panelRequestToken) return;

  const isCurrentRequest = () =>
    requestToken === panelRequestToken &&
    currentKey === selectedKey &&
    !connectionIdentityChanged(target);

  const requestedVisibility = normalizeVisibility(selectedVisibility);
  const shouldApplyAcl =
    aclDirty &&
    requestedVisibility !== null &&
    initialSingleVisibility !== null;
  const shouldApplyMetadata = metadataDirty;

  if (!shouldApplyAcl && !shouldApplyMetadata) {
    setStatus("No property changes to apply.", 3000);
    return;
  }

  if (
    shouldApplyAcl &&
    requestedVisibility === "public-read" &&
    initialSingleVisibility !== "public-read"
  ) {
    const confirmed = await showConfirm(
      "Make object public?",
      `Anyone with the object URL will be able to read ${target.bucket}/${selectedKey}. Continue?`,
      { okLabel: "Make public", cancelLabel: "Cancel", okDanger: true },
    );
    if (!confirmed || !isCurrentRequest()) return;
  }

  const saveBtn = getInfoSaveBtn();
  saveBtn.disabled = true;
  saveBtn.textContent = "Saving\u2026";

  let metadataError: string | null = null;
  let aclError: string | null = null;

  try {
    if (shouldApplyMetadata) {
      try {
        if (!isCurrentRequest()) return;
        const payload = collectSingleMetadata();
        await invokeS3For(target.connectionId, "update_metadata", {
          bucket: target.bucket,
          key: selectedKey,
          contentType: payload.contentType,
          metadata: payload.metadata,
        });
        if (!isCurrentRequest()) return;
      } catch (err) {
        metadataError = errorText(err);
      }
    }

    if (shouldApplyAcl && requestedVisibility) {
      try {
        if (!isCurrentRequest()) return;
        await invokeS3For(target.connectionId, "set_object_acl", {
          bucket: target.bucket,
          key: selectedKey,
          visibility: requestedVisibility,
        });
        if (!isCurrentRequest()) return;
      } catch (err) {
        aclError = errorText(err);
      }
    }

    if (!isCurrentRequest()) return;

    if (!metadataError && !aclError) {
      finishSaveSingle(selectedKey);
      if (shouldApplyMetadata && shouldApplyAcl) {
        setStatus("Properties updated.", 5000);
      } else if (shouldApplyAcl) {
        setStatus("Permissions updated.", 5000);
      } else {
        setStatus("Metadata updated.", 5000);
      }
      return;
    }

    if (metadataError && aclError) {
      setStatus(
        `Failed to update properties: metadata (${metadataError}); permissions (${aclError})`,
      );
      return;
    }

    if (metadataError) {
      setStatus(`Failed to update metadata: ${metadataError}`);
      return;
    }

    setStatus(`Failed to update permissions: ${aclError ?? "Unknown error"}`);
  } finally {
    if (isCurrentRequest()) {
      saveBtn.disabled = false;
      saveBtn.textContent = "Save";
    }
  }
}

async function saveBatchChanges(): Promise<void> {
  const requestToken = panelRequestToken;
  let target: ConnectionSnapshot;
  try {
    target = captureConnectionSnapshot();
  } catch {
    setStatus("Save cancelled: not connected.", 5000);
    return;
  }
  const targetKeys = [...batchKeys];
  const isCurrentRequest = () =>
    requestToken === panelRequestToken && !connectionIdentityChanged(target);
  if (!(await confirmEditedObjectsStillListed(targetKeys))) return;
  if (requestToken !== panelRequestToken) return;
  const requestedVisibility = normalizeVisibility(selectedVisibility);
  const shouldApplyAcl = aclDirty && requestedVisibility !== null;

  const newMeta = collectBatchMetadata();
  const shouldApplyMetadata = metadataDirty && Object.keys(newMeta).length > 0;

  if (metadataDirty && !shouldApplyMetadata && !shouldApplyAcl) {
    setStatus("Add at least one metadata header to apply.");
    return;
  }

  if (!shouldApplyMetadata && !shouldApplyAcl) {
    setStatus("No property changes to apply.", 3000);
    return;
  }

  if (shouldApplyAcl && requestedVisibility === "public-read") {
    const confirmed = await showConfirm(
      "Make selected objects public?",
      `This will allow anonymous read access to ${targetKeys.length} object(s) in bucket ${target.bucket}. Continue?`,
      { okLabel: "Make public", cancelLabel: "Cancel", okDanger: true },
    );
    if (!confirmed || !isCurrentRequest()) return;
  }

  const saveBtn = getInfoSaveBtn();
  saveBtn.disabled = true;
  let succeeded = 0;
  let failed = 0;
  let partial = 0;
  let firstError: string | null = null;
  let stoppedEarly = false;

  const BATCH_CONCURRENCY = 6;
  let processed = 0;

  const actionLabel =
    shouldApplyMetadata && shouldApplyAcl
      ? "properties"
      : shouldApplyAcl
        ? "permissions"
        : "metadata";
  const capitalized = `${actionLabel[0].toUpperCase()}${actionLabel.slice(1)}`;

  try {
    for (let i = 0; i < targetKeys.length; i += BATCH_CONCURRENCY) {
      if (!isCurrentRequest()) {
        stoppedEarly = true;
        break;
      }
      const chunk = targetKeys.slice(i, i + BATCH_CONCURRENCY);
      const results = await Promise.allSettled(
        chunk.map(async (key) => {
          let metadataFailed = false;
          let aclFailed = false;
          let error: string | null = null;

          if (shouldApplyMetadata) {
            try {
              const head = await invokeS3For<HeadObjectResponse>(
                target.connectionId,
                "head_object",
                {
                  bucket: target.bucket,
                  key,
                },
              );
              const merged: Record<string, string> = {
                ...head.metadata,
                ...newMeta,
              };
              await invokeS3For(target.connectionId, "update_metadata", {
                bucket: target.bucket,
                key,
                contentType: head.content_type,
                metadata: merged,
              });
            } catch (err) {
              metadataFailed = true;
              error = errorText(err);
            }
          }

          if (shouldApplyAcl && requestedVisibility) {
            try {
              await invokeS3For(target.connectionId, "set_object_acl", {
                bucket: target.bucket,
                key,
                visibility: requestedVisibility,
              });
            } catch (err) {
              aclFailed = true;
              error ??= errorText(err);
            }
          }

          return { metadataFailed, aclFailed, error };
        }),
      );

      for (const result of results) {
        processed++;
        if (requestToken === panelRequestToken) {
          saveBtn.textContent = `Saving ${processed}/${targetKeys.length}\u2026`;
        }
        if (result.status === "rejected") {
          failed++;
          firstError ??= errorText(result.reason);
          continue;
        }
        const { metadataFailed, aclFailed, error } = result.value;
        if (metadataFailed || aclFailed) {
          failed++;
          firstError ??= error ?? "Unknown error";
          if (
            shouldApplyMetadata &&
            shouldApplyAcl &&
            metadataFailed !== aclFailed
          ) {
            partial++;
          }
        } else {
          succeeded++;
        }
      }

      if (!isCurrentRequest()) {
        stoppedEarly = true;
        break;
      }
    }
  } finally {
    // Keep Save usable for a retry. A newer panel generation owns its own
    // button state, so never overwrite that one from a stale save.
    if (requestToken === panelRequestToken) {
      saveBtn.disabled = false;
      saveBtn.textContent = "Save";
    }
  }

  if (stoppedEarly) {
    if (requestToken === panelRequestToken && processed > 0) {
      const suffix = firstError ? ` First error: ${firstError}` : "";
      setStatus(
        `${capitalized} saved on ${succeeded} of ${targetKeys.length} files before stopping, ${failed} failed.${suffix}`,
      );
    }
    return;
  }

  if (failed === 0) {
    if (requestToken !== panelRequestToken) return;
    finishSaveBatch();
    setStatus(`${capitalized} updated on ${plural(succeeded, "file")}.`, 5000);
  } else {
    if (requestToken !== panelRequestToken) return;
    const partialSuffix =
      shouldApplyMetadata && shouldApplyAcl && partial > 0
        ? ` (${partial} partial)`
        : "";
    const errorSuffix = firstError ? ` First error: ${firstError}` : "";
    setStatus(
      `${capitalized} saved on ${succeeded} of ${targetKeys.length} files, ${failed} failed${partialSuffix}.${errorSuffix}`,
    );
  }
}

/**
 * Inspector mode keeps the Properties pane on the object after a save: the
 * object is re-read so the saved values and new ETag show, and the active tab
 * stays where the user left it. Legacy overlays still close after saving.
 */
function finishSaveSingle(savedKey: string): void {
  if (!shouldUseInspectorMount()) {
    closeInfoPanel();
    return;
  }
  void refreshInfoAfterSave(savedKey);
}

function finishSaveBatch(): void {
  if (!shouldUseInspectorMount()) {
    closeInfoPanel();
    return;
  }
  resetEditorState();
  metadataRows = [{ key: "", value: "" }];
  const body = getInfoBodyEl();
  const saveBtn = getInfoSaveBtn();
  saveBtn.textContent = "Save";
  saveBtn.disabled = false;
  renderBatchView(body, batchKeys, batchFolderCount);
}

async function refreshInfoAfterSave(savedKey: string): Promise<void> {
  const requestToken = ++panelRequestToken;
  resetEditorState();
  headData = null;
  aclData = null;
  metadataRows = [];
  const saveBtn = getInfoSaveBtn();
  saveBtn.textContent = "Save";
  saveBtn.disabled = true;
  updateInspectorFooter();
  const body = getInfoBodyEl();
  body.innerHTML = `<div class="metadata-loading"><span class="spinner"></span>Loading&#8230;</div>`;
  try {
    const nextHeadData = await invokeS3<HeadObjectResponse>("head_object", {
      bucket: state.currentBucket,
      key: savedKey,
    });
    if (requestToken !== panelRequestToken || currentKey !== savedKey) return;
    headData = nextHeadData;
    metadataRows = [{ key: "Content-Type", value: headData.content_type }];
    for (const [k, v] of Object.entries(headData.metadata ?? {})) {
      metadataRows.push({ key: k, value: v });
    }
    saveBtn.disabled = false;
    renderTab();
  } catch (err) {
    if (requestToken !== panelRequestToken || currentKey !== savedKey) return;
    renderLoadError(
      body,
      `Saved, but failed to reload: ${escapeHtml(friendlyError(err))}`,
    );
  }
}

export function closeInfoPanel(): void {
  panelRequestToken += 1;
  clearInfoOverlayActive();
  for (const id of ["inspector-info-body", "info-body"]) {
    document.getElementById(id)?.replaceChildren();
  }
  headData = null;
  aclData = null;
  metadataRows = [];
  currentKey = "";
  batchKeys = [];
  resetEditorState();
  for (const id of ["inspector-info-save", "info-save"]) {
    const saveBtn = document.getElementById(id) as HTMLButtonElement | null;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = "Save";
    }
  }
  // The inspector caches the last completed selection. Closing this pane
  // removes what that selection rendered, so the next sync must run again.
  document.dispatchEvent(new Event(INFO_PANEL_CLOSED_EVENT));
}

function setStatus(text: string, autoResetMs?: number): void {
  if (state.statusTimeout !== undefined) {
    clearTimeout(state.statusTimeout);
    state.statusTimeout = undefined;
  }
  const el = document.getElementById("status");
  if (el) el.textContent = text;
  if (autoResetMs && autoResetMs > 0) {
    state.statusTimeout = setTimeout(() => {
      state.statusTimeout = undefined;
      if (typeof document === "undefined") return;
      const el2 = document.getElementById("status");
      if (el2) el2.textContent = "";
    }, autoResetMs);
  }
}
