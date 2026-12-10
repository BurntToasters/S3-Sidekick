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

/** True only when a live session is shown in the browser; the connect screen fails closed. */
export function isBrowserActive(): boolean {
  return state.connected && state.browserVisible;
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
