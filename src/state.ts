import { type UserSettings, SETTING_DEFAULTS } from "./settings-model.ts";
import {
  FULL_CREATE_ONLY_CAPABILITIES,
  type CreateOnlyCapabilities,
} from "./create-only-capabilities.ts";
import { $ } from "./utils.ts";

export interface BucketInfo {
  name: string;
  creation_date: string;
}

export interface ObjectInfo {
  key: string;
  size: number;
  last_modified: string;
  is_folder: boolean;
  /** SFTP only: the entry kind the server reported (lstat). Absent for S3. */
  sftp_kind?: "file" | "symlink" | "other";
  /** SFTP only: the server sent a name that is not valid UTF-8 (read-only). */
  name_lossy?: boolean;
}

export const state = {
  currentSettings: { ...SETTING_DEFAULTS } as UserSettings,
  lastPersistedSettings: { ...SETTING_DEFAULTS } as UserSettings,
  settingsExtras: {} as Record<string, unknown>,
  connected: false,
  /** True while the browser (not the connect screen) is the visible surface. */
  browserVisible: false,
  connecting: false,
  /** The session is being torn down; queued transfers park until reconnect. */
  transfersHeldForDisconnect: false,
  /** Running or queued transfers, kept current by the transfer queue. */
  activeTransferCount: 0,
  /** Transfers running right now (not queued or paused). */
  runningTransferCount: 0,
  endpoint: "",
  region: "",
  connectionId: "",
  connectionIdentity: "",
  createOnlyCapabilities: {
    ...FULL_CREATE_ONLY_CAPABILITIES,
  } as CreateOnlyCapabilities,
  /**
   * Provider verifies DeleteObject If-Match, so a move may retire its source.
   * Fails closed: false until a connect result says otherwise.
   */
  conditionalDeleteSupported: false,
  /** Backend of the live session; "s3" until an SFTP connect succeeds. */
  protocol: "s3" as "s3" | "sftp",
  /** Remote home directory of the live SFTP session; empty for S3. */
  sftpHomePath: "",
  currentBucket: "",
  currentPrefix: "",
  buckets: [] as BucketInfo[],
  objects: [] as ObjectInfo[],
  prefixes: [] as string[],
  selectedKeys: new Set<string>(),
  selectedPrefixes: new Set<string>(),
  listingCapped: false,
  continuationToken: "",
  hasMore: false,
  sortColumn: "name" as "name" | "size" | "modified",
  sortAsc: true,
  filterText: "",
  bucketFilterText: "",
  platformName: "",
  statusTimeout: undefined as ReturnType<typeof setTimeout> | undefined,
};

/**
 * The restore that currently owns the active tab, or null. A newer restore or
 * a tab change replaces the token, so a stale finally cannot clear it.
 */
let activeTabTransition: number | null = null;
let nextTabTransitionToken = 0;
/**
 * The active tab's last restore failed, so no destination is committed. It
 * stays blocked until a retry or a committed user navigation settles it.
 */
let tabLocationBlocked = false;

/**
 * True only when a live session is shown in the browser, no tab restore is
 * still deciding that tab's destination, and the last restore did not fail.
 * Mutating actions fail closed until the tab owns a committed location.
 */
export function isBrowserActive(): boolean {
  return (
    state.connected &&
    state.browserVisible &&
    !isTabTransitionActive() &&
    !isTabLocationBlocked()
  );
}

/** Start a restore for the active tab. Returns the token its finally must pass back. */
export function beginTabTransition(): number {
  const token = ++nextTabTransitionToken;
  activeTabTransition = token;
  return token;
}

export function endTabTransition(token: number): void {
  if (activeTabTransition === token) activeTabTransition = null;
}

/** True when this restore still owns the active tab's transition. */
export function ownsTabTransition(token: number): boolean {
  return activeTabTransition === token;
}

/** Clear the active tab's transition and failed-location block on leave or disconnect. */
export function invalidateTabTransition(): void {
  activeTabTransition = null;
  tabLocationBlocked = false;
}

export function isTabTransitionActive(): boolean {
  return activeTabTransition !== null;
}

export function setTabLocationBlocked(blocked: boolean): void {
  tabLocationBlocked = blocked;
}

export function isTabLocationBlocked(): boolean {
  return tabLocationBlocked;
}

export const dom = {
  get app() {
    return $("app");
  },
  get bucketList() {
    return $("bucket-list");
  },
  get objectTbody() {
    return $("object-tbody");
  },
  get breadcrumb() {
    const omnibar = document.getElementById("location-omnibar-browse");
    if (omnibar) return omnibar as HTMLElement;
    return $("breadcrumb");
  },
  get statusEl() {
    return $("status");
  },
  get versionLabel() {
    return $("version-label");
  },
  get connectBtn() {
    return $<HTMLButtonElement>("connect-btn");
  },
  get emptyState() {
    return $("empty-state");
  },
  get objectPanel() {
    return $("object-panel");
  },
  get bucketPanel() {
    return $("bucket-panel");
  },
};
