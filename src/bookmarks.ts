import { invoke } from "./ipc.ts";
import {
  isSftpSettings,
  isValidSftpEndpoint,
  looksLikeSftpEndpoint,
  type SftpSettings,
} from "./sftp.ts";
import { escapeHtml, getIconHtml, parseJsonArray } from "./utils.ts";

/**
 * A saved connection. An S3 bookmark has no protocol. An SFTP bookmark sets
 * `protocol: "sftp"` and `sftp`; there `access_key` is the username and
 * `secret_key` is the password or the key passphrase.
 */
export interface Bookmark {
  name: string;
  endpoint: string;
  region: string;
  access_key: string;
  secret_key: string;
  session_token?: string;
  protocol?: "sftp";
  sftp?: SftpSettings;
}

let bookmarks: Bookmark[] = [];
/**
 * Why the last load could not read the stored bookmarks, or null when it
 * could. While set, mutations are refused: saving the in-memory (empty) list
 * would overwrite the only stored copies, including encrypted ones the
 * backend deliberately refused to read.
 */
let loadError: string | null = null;
/**
 * True while the in-memory list came from the backup because the primary copy
 * could not be read. Writes stay refused until a later load verifies the
 * primary again, so the unreadable primary is preserved byte-for-byte.
 */
let loadedFromBackup = false;
let persistPromise: Promise<void> = Promise.resolve();
let onChangeCallback: (() => void) | null = null;
export const MAX_IMPORT_BYTES = 1_048_576;
const MAX_IMPORT_BOOKMARKS = 1_000;
const MAX_BOOKMARK_NAME_LENGTH = 256;
const MAX_BOOKMARK_ENDPOINT_LENGTH = 2_048;
const MAX_BOOKMARK_REGION_LENGTH = 128;
const MAX_BOOKMARK_ACCESS_KEY_LENGTH = 256;
const MAX_BOOKMARK_SECRET_KEY_LENGTH = 4_096;
const MAX_BOOKMARK_SESSION_TOKEN_LENGTH = 16_384;

export function setBookmarkChangeHandler(handler: () => void): void {
  onChangeCallback = handler;
}

export function getBookmarks(): Bookmark[] {
  return bookmarks;
}

export function clearBookmarks(): void {
  bookmarks = [];
  // Cleared on lock: nothing is loaded, so nothing may be saved over storage.
  loadError = "Encrypted storage is locked.";
  loadedFromBackup = false;
}

export function getBookmarkLoadError(): string | null {
  return loadError;
}

function requireBookmarksLoaded(): void {
  if (loadError !== null) {
    const fallbackNote = loadedFromBackup
      ? " The loaded backup is read-only until the primary file can be read again."
      : "";
    throw new Error(
      `Saved bookmarks could not be loaded (${loadError}) Resolve that before changing bookmarks.${fallbackNote}`,
    );
  }
}

function sameBookmark(
  left: Pick<Bookmark, "endpoint" | "access_key">,
  right: Pick<Bookmark, "endpoint" | "access_key">,
): boolean {
  return (
    left.endpoint === right.endpoint && left.access_key === right.access_key
  );
}

export function isEndpointBookmarked(
  endpoint: string,
  accessKey?: string,
): boolean {
  // Composite key: same endpoint with different credentials is distinct.
  if (accessKey !== undefined) {
    return bookmarks.some(
      (b) => b.endpoint === endpoint && b.access_key === accessKey,
    );
  }
  return bookmarks.some((b) => b.endpoint === endpoint);
}

/**
 * The protocol and its settings must agree with the endpoint. An S3 bookmark
 * (no protocol) carries no SFTP settings and no sftp:// endpoint. An SFTP
 * bookmark needs a parseable SFTP endpoint and valid settings. Any other
 * protocol value is refused.
 */
function hasConsistentProtocol(
  row: Bookmark & Record<string, unknown>,
): boolean {
  if (row.protocol === undefined) {
    return row.sftp === undefined && !looksLikeSftpEndpoint(row.endpoint);
  }
  return (
    row.protocol === "sftp" &&
    isValidSftpEndpoint(row.endpoint) &&
    isSftpSettings(row.sftp)
  );
}

function isBookmark(value: unknown): value is Bookmark {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Bookmark & Record<string, unknown>;
  return (
    typeof row.name === "string" &&
    row.name.length > 0 &&
    row.name.length <= MAX_BOOKMARK_NAME_LENGTH &&
    typeof row.endpoint === "string" &&
    row.endpoint.length > 0 &&
    row.endpoint.length <= MAX_BOOKMARK_ENDPOINT_LENGTH &&
    typeof row.region === "string" &&
    row.region.length <= MAX_BOOKMARK_REGION_LENGTH &&
    typeof row.access_key === "string" &&
    row.access_key.length > 0 &&
    row.access_key.length <= MAX_BOOKMARK_ACCESS_KEY_LENGTH &&
    typeof row.secret_key === "string" &&
    row.secret_key.length <= MAX_BOOKMARK_SECRET_KEY_LENGTH &&
    (row.session_token === undefined ||
      (typeof row.session_token === "string" &&
        row.session_token.length <= MAX_BOOKMARK_SESSION_TOKEN_LENGTH)) &&
    hasConsistentProtocol(row)
  );
}

function parseBookmarksArray(raw: string): Bookmark[] | null {
  const parsed = parseJsonArray(raw);
  if (parsed === null) return null;
  // Filter out invalid entries instead of rejecting the whole file so one
  // corrupt bookmark doesn't wipe the rest. A non-empty file where every
  // entry is invalid is corruption, not an empty list: returning [] here
  // would overwrite the good backup with nothing.
  const valid = parsed.filter(isBookmark);
  if (parsed.length > 0 && valid.length === 0) return null;
  return valid;
}

interface BookmarkFileState {
  present: boolean;
  contents: string;
  error?: string | null;
}

interface BookmarksState {
  primary: BookmarkFileState;
  backup: BookmarkFileState;
}

function bookmarkFileError(file: BookmarkFileState): string | null {
  return file.error ?? null;
}

export async function loadBookmarks(): Promise<void> {
  let state: BookmarksState;
  try {
    state = await invoke<BookmarksState>("load_bookmarks_state");
  } catch (err) {
    bookmarks = [];
    loadError = err instanceof Error ? err.message : String(err);
    loadedFromBackup = false;
    return;
  }

  let primaryError = bookmarkFileError(state.primary);
  if (state.primary.present && primaryError === null) {
    const primary = parseBookmarksArray(state.primary.contents);
    if (primary !== null) {
      bookmarks = primary;
      loadError = null;
      loadedFromBackup = false;
      // Loading never writes the backup: a bad primary must not replace the
      // only good copy with an empty in-memory list.
      return;
    }
    primaryError = "the bookmark file is corrupt.";
  }

  if (state.backup.present && !state.backup.error) {
    const backup = parseBookmarksArray(state.backup.contents);
    if (backup !== null) {
      bookmarks = backup;
      if (state.primary.present) {
        // The backup is readable, but the primary is not. Keep the failure
        // sticky so no save replaces the unreadable primary with this fallback
        // list; only a later load that reads the primary clears it.
        loadedFromBackup = true;
        loadError =
          primaryError ??
          "the primary bookmark file could not be read. The saved backup was loaded instead.";
        console.warn(
          "Primary bookmarks were unavailable; loaded the saved backup instead. Bookmark changes stay disabled until the primary is readable again.",
        );
      } else {
        loadedFromBackup = false;
        loadError = null;
        console.warn(
          "Primary bookmarks were missing; loaded the saved backup instead.",
        );
      }
      return;
    }
  }

  bookmarks = [];
  loadedFromBackup = false;
  if (state.primary.present) {
    loadError = primaryError ?? "the bookmark file is corrupt.";
  } else if (state.backup.present) {
    loadError = state.backup.error ?? "the bookmark backup is corrupt.";
  } else {
    // Fresh install: both files are absent, which is an empty list, not an
    // unreadable one.
    loadError = null;
  }
}

async function saveBookmarksBackupSafe(next: Bookmark[]): Promise<void> {
  try {
    await invoke("save_bookmarks_backup", {
      json: JSON.stringify(next, null, 2),
    });
  } catch (err) {
    console.warn("Failed to update bookmark backup:", err);
  }
}

async function persistBookmarksSnapshot(next: Bookmark[]): Promise<void> {
  const serialized = JSON.stringify(next, null, 2);
  persistPromise = persistPromise
    // Prior persist failure must not break the chain; it was already surfaced.
    .catch(() => undefined)
    .then(async () => {
      await invoke("save_bookmarks", { json: serialized });
      await saveBookmarksBackupSafe(next);
    });
  await persistPromise;
}

let mutationQueue: Promise<void> = Promise.resolve();

function enqueueBookmarkMutation<T>(work: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(work, work);
  mutationQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function addBookmark(bookmark: Bookmark): Promise<boolean> {
  return enqueueBookmarkMutation(async () => {
    requireBookmarksLoaded();
    // Every field the loader would reject is refused here too, so a save can
    // never write a row that the next launch silently drops as invalid.
    if (!isBookmark(bookmark)) {
      throw new Error(
        "Those details are not valid for a saved connection. Check the name length, endpoint, region, and access key.",
      );
    }
    const exists = bookmarks.some(
      (b) =>
        b.endpoint === bookmark.endpoint &&
        b.access_key === bookmark.access_key,
    );
    if (exists) return false;
    const next = [...bookmarks, bookmark];
    await persistBookmarksSnapshot(next);
    bookmarks = next;
    onChangeCallback?.();
    return true;
  });
}

/// Remove by identity, not list position: a queued second delete (or a
/// render older than the list) must never hit whichever bookmark shifted
/// into the clicked slot.
export async function removeBookmark(
  target: Pick<Bookmark, "endpoint" | "access_key">,
): Promise<void> {
  return enqueueBookmarkMutation(async () => {
    requireBookmarksLoaded();
    if (!bookmarks.some((b) => sameBookmark(b, target))) return;
    const next = bookmarks.filter((b) => !sameBookmark(b, target));
    await persistBookmarksSnapshot(next);
    bookmarks = next;
    onChangeCallback?.();
  });
}

/**
 * Name suggested when saving a connection. Endpoint, region, and a masked
 * access key tell apart connections that share a host or a generic name.
 * Keys of eight characters or fewer are omitted rather than partly shown.
 */
export function suggestBookmarkName(
  endpoint: string,
  region: string,
  accessKey: string,
): string {
  const parts = [deriveProviderLabelFromEndpoint(endpoint)];
  const trimmedRegion = region.trim();
  if (trimmedRegion) parts.push(trimmedRegion);
  const key = accessKey.trim();
  if (key.length > 8) parts.push(`${key.slice(0, 4)}…${key.slice(-4)}`);
  return parts.join(" · ");
}

/**
 * SFTP settings a patch may change. `null` clears the pinned host key or the
 * private key. The auth method, key, and secret are replaced together by the
 * caller, which must keep them consistent.
 */
export interface SftpBookmarkPatch {
  host_key?: string | null;
  auth?: SftpSettings["auth"];
  private_key?: string | null;
}

export type BookmarkPatch = Partial<
  Pick<
    Bookmark,
    | "name"
    | "endpoint"
    | "region"
    | "access_key"
    | "secret_key"
    | "session_token"
  >
> & { sftp?: SftpBookmarkPatch };

function applyBookmarkPatch(
  bookmark: Bookmark,
  patch: BookmarkPatch,
): Bookmark {
  const { sftp: sftpPatch, ...fields } = patch;
  const next: Bookmark = { ...bookmark, ...fields };
  if (sftpPatch === undefined) return next;
  if (bookmark.sftp === undefined) {
    throw new Error("Only SFTP connections have a host key.");
  }
  const sftp: SftpSettings = { ...bookmark.sftp };
  if (sftpPatch.auth !== undefined) sftp.auth = sftpPatch.auth;
  if (sftpPatch.private_key === null) {
    delete sftp.private_key;
  } else if (sftpPatch.private_key !== undefined) {
    sftp.private_key = sftpPatch.private_key;
  }
  if (sftpPatch.host_key === null) {
    delete sftp.host_key;
  } else if (sftpPatch.host_key !== undefined) {
    sftp.host_key = sftpPatch.host_key;
  }
  return { ...next, sftp };
}

/**
 * Edit a saved connection in place, matched by identity like removeBookmark.
 * Resolves false when it is no longer saved, so a stale edit cannot re-add it.
 * Rejects, and saves nothing, when the edited row would not load again or
 * would duplicate another saved endpoint and access key.
 */
export async function updateBookmark(
  target: Pick<Bookmark, "endpoint" | "access_key">,
  patch: BookmarkPatch,
): Promise<boolean> {
  return enqueueBookmarkMutation(async () => {
    requireBookmarksLoaded();
    if (!bookmarks.some((b) => sameBookmark(b, target))) return false;
    const edited = bookmarks
      .filter((b) => sameBookmark(b, target))
      .map((b) => applyBookmarkPatch(b, patch));
    if (!edited.every(isBookmark)) {
      throw new Error(
        "Those details are not valid for a saved connection. Check the name, endpoint, and access key.",
      );
    }
    for (const row of edited) {
      const clash = bookmarks.some(
        (b) => !sameBookmark(b, target) && sameBookmark(b, row),
      );
      if (clash) {
        throw new Error(
          "Another saved connection already uses this endpoint and access key.",
        );
      }
    }
    const next = bookmarks.map((b) =>
      sameBookmark(b, target) ? applyBookmarkPatch(b, patch) : b,
    );
    await persistBookmarksSnapshot(next);
    bookmarks = next;
    onChangeCallback?.();
    return true;
  });
}

export function exportBookmarksJson(includeSecrets = false): string {
  if (loadError !== null) {
    throw new Error(
      `Saved connections could not be loaded (${loadError}). Export is disabled so an incomplete list is never mistaken for the stored one.`,
    );
  }
  // Explicit field whitelist: a future bookmark field must be added here (and
  // considered for secret disclosure) instead of being exported by default.
  const exported = bookmarks.map((bookmark) => {
    const row: Bookmark = {
      name: bookmark.name,
      endpoint: bookmark.endpoint,
      region: bookmark.region,
      access_key: bookmark.access_key,
      secret_key: includeSecrets ? bookmark.secret_key : "",
    };
    if (includeSecrets && bookmark.session_token !== undefined) {
      row.session_token = bookmark.session_token;
    }
    if (bookmark.protocol !== undefined) {
      row.protocol = bookmark.protocol;
    }
    if (bookmark.sftp !== undefined) {
      // The private key is secret material; the host key is public.
      const sftp: SftpSettings = { auth: bookmark.sftp.auth };
      if (bookmark.sftp.host_key !== undefined) {
        sftp.host_key = bookmark.sftp.host_key;
      }
      if (includeSecrets && bookmark.sftp.private_key !== undefined) {
        sftp.private_key = bookmark.sftp.private_key;
      }
      row.sftp = sftp;
    }
    return row;
  });
  return JSON.stringify(exported, null, 2);
}

export interface BookmarkImportResult {
  imported: number;
  /** Entries not imported: `duplicates` plus `invalid`. */
  skipped: number;
  duplicates?: number;
  invalid?: number;
  error?: string;
}

export async function importBookmarksJson(
  json: string,
): Promise<BookmarkImportResult> {
  if (typeof json !== "string" || json.length > MAX_IMPORT_BYTES) {
    return { imported: 0, skipped: 0, error: "Bookmark import is too large" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { imported: 0, skipped: 0, error: "Invalid JSON" };
  }

  if (!Array.isArray(parsed)) {
    return { imported: 0, skipped: 0, error: "Expected a JSON array" };
  }
  if (parsed.length > MAX_IMPORT_BOOKMARKS) {
    return {
      imported: 0,
      skipped: 0,
      error: `Bookmark import is limited to ${MAX_IMPORT_BOOKMARKS} entries`,
    };
  }

  const valid = parsed.filter(isBookmark);
  const invalid = parsed.length - valid.length;
  if (valid.length === 0) {
    return { imported: 0, skipped: parsed.length, duplicates: 0, invalid };
  }

  try {
    return await enqueueBookmarkMutation(async () => {
      requireBookmarksLoaded();
      let imported = 0;
      let duplicates = 0;
      const nextBookmarks = [...bookmarks];
      for (const b of valid) {
        const exists = nextBookmarks.some(
          (existing) =>
            existing.endpoint === b.endpoint &&
            existing.access_key === b.access_key,
        );
        if (exists) {
          duplicates++;
        } else {
          nextBookmarks.push(b);
          imported++;
        }
      }

      if (imported > 0) {
        await persistBookmarksSnapshot(nextBookmarks);
        bookmarks = nextBookmarks;
        onChangeCallback?.();
      }

      return {
        imported,
        skipped: duplicates + invalid,
        duplicates,
        invalid,
      };
    });
  } catch (err) {
    return {
      imported: 0,
      skipped: parsed.length,
      error: `Failed to save imported bookmarks: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function deriveProviderLabelFromEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) return "Custom";
  if (looksLikeSftpEndpoint(trimmed)) return "SFTP";
  try {
    const url = new URL(
      trimmed.includes("://") ? trimmed : `https://${trimmed}`,
    );
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1") return "Local";
    if (host.includes("amazonaws.com")) return "AWS";
    if (host.includes("digitaloceanspaces.com")) return "Spaces";
    if (host.includes("backblazeb2.com")) return "B2";
    if (host.includes("r2.cloudflarestorage.com")) return "R2";
    if (host.includes("wasabisys.com")) return "Wasabi";
    return host.length > 24 ? `${host.slice(0, 21)}…` : host;
  } catch {
    return trimmed.length > 24 ? `${trimmed.slice(0, 21)}…` : trimmed;
  }
}

export function renderBookmarkList(
  listEl: HTMLElement,
  onSelect: (bookmark: Bookmark) => void,
  onDelete: (bookmark: Bookmark) => void,
  options: {
    emptyMessage?: string;
    emptyTitle?: string;
    layout?: "default" | "connection";
    onRename?: (bookmark: Bookmark) => void;
    onEdit?: (bookmark: Bookmark) => void;
    onDuplicate?: (bookmark: Bookmark) => void;
    /** Case-insensitive name/endpoint filter for the connection layout. */
    filterText?: string;
    /** Ready-made last-used marker text for a row, or null to hide it. */
    lastUsedLabel?: (bookmark: Bookmark) => string | null;
    /**
     * True while the owner is busy (a connect or test owns the form). Selecting
     * a row or its connect button then does nothing; edit, rename, and delete
     * are unaffected.
     */
    isBusy?: () => boolean;
  } = {},
): void {
  const layout = options.layout ?? "default";
  // Handlers resolve rows against this render's snapshot, so a click on a
  // list rendered before a change still names the bookmark it shows.
  const filter = options.filterText?.trim().toLowerCase() ?? "";
  const all = [...bookmarks];
  const rendered = filter
    ? all.filter(
        (b) =>
          b.name.toLowerCase().includes(filter) ||
          b.endpoint.toLowerCase().includes(filter),
      )
    : all;
  const lastUsed = options.lastUsedLabel ?? (() => null);
  if (rendered.length === 0) {
    const emptyDueToFilter = filter && all.length > 0;
    const message = emptyDueToFilter
      ? "No saved connections match that filter."
      : (options.emptyMessage ?? "No saved connections");
    if (layout === "connection") {
      const title = options.emptyTitle ?? "No saved connections";
      listEl.innerHTML =
        `<li class="conn-saved-empty">` +
        `<p class="conn-saved-empty__title">${escapeHtml(emptyDueToFilter ? "No matches" : title)}</p>` +
        `<p class="conn-saved-empty__text">${escapeHtml(message)}</p>` +
        `</li>`;
    } else {
      listEl.innerHTML = `<li class="bookmark-empty">${escapeHtml(message)}</li>`;
    }
    listEl.onkeydown = null;
    listEl.onclick = null;
    return;
  }

  const deleteButton = (b: Bookmark, i: number) =>
    `<button type="button" class="bookmark__delete" data-delete="${i}" aria-label="Delete ${escapeHtml(b.name)}" title="Delete ${escapeHtml(b.name)}">${getIconHtml("x", { className: "lucide-icon bookmark__delete-icon", decorative: true })}</button>`;
  const editButton = (b: Bookmark, i: number) =>
    `<button type="button" class="bookmark__edit" data-edit="${i}" aria-label="Edit ${escapeHtml(b.name)}" title="Edit ${escapeHtml(b.name)}">Edit</button>`;

  // The icon registry has no ellipsis glyph; more-horizontal is the ⋯ menu.
  const rowMenuButton = (b: Bookmark, i: number) =>
    `<button type="button" class="bookmark__menu" data-menu="${i}" aria-label="More actions for ${escapeHtml(b.name)}" aria-haspopup="menu" aria-expanded="false" title="More actions for ${escapeHtml(b.name)}">${getIconHtml("more-horizontal", { className: "lucide-icon bookmark__menu-icon", decorative: true })}</button>`;
  const rowMenu = (b: Bookmark, i: number) =>
    `<div class="bookmark-row-menu" role="menu" aria-label="Actions for ${escapeHtml(b.name)}" hidden>` +
    (options.onEdit
      ? `<button type="button" class="bookmark-row-menu__item" role="menuitem" data-edit="${i}" aria-label="Edit ${escapeHtml(b.name)}">Edit</button>`
      : "") +
    (options.onRename
      ? `<button type="button" class="bookmark-row-menu__item" role="menuitem" data-rename="${i}" aria-label="Rename ${escapeHtml(b.name)}">Rename</button>`
      : "") +
    (options.onDuplicate
      ? `<button type="button" class="bookmark-row-menu__item" role="menuitem" data-duplicate="${i}" aria-label="Duplicate ${escapeHtml(b.name)}">Duplicate</button>`
      : "") +
    `<button type="button" class="bookmark-row-menu__item bookmark-row-menu__item--danger" role="menuitem" data-delete="${i}" aria-label="Delete ${escapeHtml(b.name)}">Delete</button>` +
    `</div>`;

  listEl.innerHTML = rendered
    .map((b, i) => {
      const regionPart = b.region ? ` (${escapeHtml(b.region)})` : "";
      if (layout === "connection") {
        const rawProvider = deriveProviderLabelFromEndpoint(b.endpoint);
        const isNamedProvider =
          rawProvider === "AWS" ||
          rawProvider === "SFTP" ||
          rawProvider === "Spaces" ||
          rawProvider === "B2" ||
          rawProvider === "R2" ||
          rawProvider === "Wasabi" ||
          rawProvider === "Local";
        const providerBadge = isNamedProvider
          ? `<span class="bookmark__provider">${escapeHtml(rawProvider)}</span>`
          : "";
        const used = lastUsed(b);
        const usedMarker = used
          ? `<span class="bookmark__last-used">${escapeHtml(used)}</span>`
          : "";
        return `<li class="bookmark-item bookmark-item--connection" data-index="${i}" title="${escapeHtml(b.endpoint)}${regionPart}">
          <button type="button" class="bookmark-item__connect" data-connect="${i}">
            <span class="bookmark-item__connect-body">
              <span class="bookmark-item__top">
                <span class="bookmark__name">${escapeHtml(b.name)}</span>
                ${providerBadge}
              </span>
              <span class="bookmark__endpoint">${escapeHtml(b.endpoint)}${regionPart}</span>
            </span>
            ${usedMarker}
          </button>
          ${rowMenuButton(b, i)}
          ${rowMenu(b, i)}
        </li>`;
      }
      // The row carries no role of its own: the activatable part is a real
      // button, so Edit and Delete are not nested inside a button role.
      return `<li class="bookmark-item" data-index="${i}" title="${escapeHtml(b.endpoint)}${regionPart}">
          <button type="button" class="bookmark-item__select">
            <span class="bookmark__name">${escapeHtml(b.name)}</span>
            <span class="bookmark__endpoint">${escapeHtml(b.endpoint)}${regionPart}</span>
          </button>
          ${options.onEdit ? editButton(b, i) : ""}
          ${deleteButton(b, i)}
        </li>`;
    })
    .join("");

  const closeRowMenus = (except?: HTMLElement): void => {
    listEl.querySelectorAll<HTMLElement>(".bookmark-row-menu").forEach((el) => {
      if (el === except) return;
      el.hidden = true;
    });
    listEl
      .querySelectorAll<HTMLElement>(".bookmark__menu")
      .forEach((el) => el.setAttribute("aria-expanded", "false"));
  };

  listEl.onclick = (e) => {
    const target = e.target as HTMLElement;
    const menuButton = target.closest<HTMLElement>("[data-menu]");
    if (menuButton) {
      e.stopPropagation();
      const idx = parseInt(menuButton.dataset.menu!, 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < rendered.length) {
        const li = menuButton.closest<HTMLElement>(".bookmark-item");
        const menu = li?.querySelector<HTMLElement>(".bookmark-row-menu");
        if (menu) {
          const open = menu.hidden;
          closeRowMenus(open ? menu : undefined);
          menu.hidden = !open;
          menuButton.setAttribute("aria-expanded", String(open));
        }
      }
      return;
    }
    // Any other click (an item, the Connect button, a row) dismisses the menus.
    closeRowMenus();
    const deleteBtn = target.closest<HTMLElement>("[data-delete]");
    if (deleteBtn) {
      e.stopPropagation();
      const idx = parseInt(deleteBtn.dataset.delete!, 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < rendered.length) {
        onDelete(rendered[idx]);
      }
      return;
    }
    const renameBtn = target.closest<HTMLElement>("[data-rename]");
    if (renameBtn) {
      e.stopPropagation();
      const idx = parseInt(renameBtn.dataset.rename!, 10);
      if (
        options.onRename &&
        Number.isInteger(idx) &&
        idx >= 0 &&
        idx < rendered.length
      ) {
        options.onRename(rendered[idx]);
      }
      return;
    }
    const editBtn = target.closest<HTMLElement>("[data-edit]");
    if (editBtn) {
      e.stopPropagation();
      const idx = parseInt(editBtn.dataset.edit!, 10);
      if (
        options.onEdit &&
        Number.isInteger(idx) &&
        idx >= 0 &&
        idx < rendered.length
      ) {
        options.onEdit(rendered[idx]);
      }
      return;
    }
    const duplicateBtn = target.closest<HTMLElement>("[data-duplicate]");
    if (duplicateBtn) {
      e.stopPropagation();
      const idx = parseInt(duplicateBtn.dataset.duplicate!, 10);
      if (
        options.onDuplicate &&
        Number.isInteger(idx) &&
        idx >= 0 &&
        idx < rendered.length
      ) {
        options.onDuplicate(rendered[idx]);
      }
      return;
    }
    const connectBtn = target.closest<HTMLElement>("[data-connect]");
    if (connectBtn) {
      const idx = parseInt(connectBtn.dataset.connect!, 10);
      if (
        !options.isBusy?.() &&
        Number.isInteger(idx) &&
        idx >= 0 &&
        idx < rendered.length
      ) {
        onSelect(rendered[idx]);
      }
      return;
    }
    const item = target.closest<HTMLElement>(".bookmark-item");
    if (item && layout !== "connection" && !options.isBusy?.()) {
      highlightBookmarkListItem(listEl, item);
      const idx = parseInt(item.dataset.index!, 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < rendered.length) {
        onSelect(rendered[idx]);
      }
    }
  };

  listEl.onkeydown = (e) => {
    // Controls inside a row keep their own keys: Enter on Delete must ask
    // to delete, not connect through the row.
    const target = e.target as HTMLElement;
    if (
      target.closest(
        "[data-delete], [data-rename], [data-edit], [data-duplicate], [data-menu]",
      )
    ) {
      if (e.key === "Escape") {
        // Escape closes an open row menu only. Stopping it here keeps the
        // same keypress from also closing the modal or panel around the list.
        const menuOpen =
          listEl.querySelector(".bookmark-row-menu:not([hidden])") !== null;
        closeRowMenus();
        const menuBtn = target.closest<HTMLElement>(".bookmark-item");
        menuBtn?.querySelector<HTMLElement>(".bookmark__menu")?.focus();
        if (menuOpen) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
      return;
    }
    if (e.key === "Escape") {
      closeRowMenus();
      return;
    }
    if (e.key !== "Enter" && e.key !== " ") return;
    // A native button turns Enter and Space into a click, which the click
    // handler routes to onSelect. Handling the key here as well would select twice.
    if (target.closest(".bookmark-item__select")) return;
    const connectButton = target.closest<HTMLElement>(
      ".bookmark-item__connect",
    );
    if (connectButton) {
      e.preventDefault();
      const idx = parseInt(connectButton.dataset.connect!, 10);
      if (
        !options.isBusy?.() &&
        Number.isInteger(idx) &&
        idx >= 0 &&
        idx < rendered.length
      ) {
        onSelect(rendered[idx]);
      }
      return;
    }
    const item = target.closest<HTMLElement>(".bookmark-item");
    if (item && layout !== "connection" && !options.isBusy?.()) {
      e.preventDefault();
      highlightBookmarkListItem(listEl, item);
      const idx = parseInt(item.dataset.index!, 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < rendered.length) {
        onSelect(rendered[idx]);
      }
    }
  };

  // Close any open row menu when the pointer goes down elsewhere on the page.
  wireRowMenuOutsideClose();
}

/** One document-level listener closes whichever row menu is open. */
let rowMenuOutsideCloseWired = false;
function wireRowMenuOutsideClose(): void {
  if (rowMenuOutsideCloseWired) return;
  rowMenuOutsideCloseWired = true;
  document.addEventListener("pointerdown", (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest(".bookmark-row-menu, .bookmark__menu")) return;
    document
      .querySelectorAll<HTMLElement>(".bookmark-row-menu")
      .forEach((el) => {
        el.hidden = true;
      });
    document
      .querySelectorAll<HTMLElement>(".bookmark__menu")
      .forEach((el) => el.setAttribute("aria-expanded", "false"));
  });
}

function highlightBookmarkListItem(
  listEl: HTMLElement,
  active: HTMLElement,
): void {
  listEl.querySelectorAll(".bookmark-item").forEach((el) => {
    el.classList.toggle("bookmark-item--selected", el === active);
  });
}
