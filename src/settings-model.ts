export type ThemePreference = "system" | "light" | "dark";
export type UpdateChannel = "release" | "beta";
export type ConflictPolicy = "ask" | "skip" | "replace";
export type TransferPerformancePreset = "safe" | "balanced" | "max";

/** Value lists start with the default, which the normalizers fall back to. */
export const DENSITY_VALUES = ["comfortable", "compact"] as const;
export const SIZE_UNIT_VALUES = ["binary", "decimal", "iec"] as const;
export const DATE_FORMAT_VALUES = ["locale", "iso", "relative"] as const;

export type Density = (typeof DENSITY_VALUES)[number];
/** binary: 1024 with KB labels; decimal: 1000 with KB labels; iec: 1024 with KiB labels. */
export type SizeUnits = (typeof SIZE_UNIT_VALUES)[number];
export type DateFormat = (typeof DATE_FORMAT_VALUES)[number];

export interface UserSettings {
  theme: ThemePreference;
  density: Density;
  sizeUnits: SizeUnits;
  dateFormat: DateFormat;
  autoCheckUpdates: boolean;
  updateChannel: UpdateChannel;
  presignedUrlExpiration: number;
  maxConcurrentTransfers: number;
  transferRetryAttempts: number;
  transferRetryBaseMs: number;
  conflictPolicy: ConflictPolicy;
  rememberDownloadPath: boolean;
  transferPerformancePreset: TransferPerformancePreset;
  downloadParallelThresholdMb: number;
  downloadPartSizeMb: number;
  downloadPartConcurrency: number;
  uploadPartSizeMb: number;
  uploadPartConcurrency: number;
  enableTransferResume: boolean;
  enableTransferChecksumVerification: boolean;
  transferCheckpointTtlHours: number;
  bandwidthLimitMbps: number;
  openTransferDrawerOnStart: boolean;
  confirmUnguardedWrites: boolean;
  desktopNotifications: boolean;
  windowWidth: number;
  windowHeight: number;
}

export const SETTING_DEFAULTS: UserSettings = {
  theme: "system",
  density: "comfortable",
  sizeUnits: "binary",
  dateFormat: "locale",
  autoCheckUpdates: true,
  updateChannel: "release",
  presignedUrlExpiration: 3600,
  maxConcurrentTransfers: 3,
  transferRetryAttempts: 3,
  transferRetryBaseMs: 400,
  conflictPolicy: "ask",
  rememberDownloadPath: true,
  transferPerformancePreset: "balanced",
  downloadParallelThresholdMb: 128,
  downloadPartSizeMb: 32,
  downloadPartConcurrency: 6,
  uploadPartSizeMb: 32,
  uploadPartConcurrency: 6,
  enableTransferResume: true,
  enableTransferChecksumVerification: false,
  transferCheckpointTtlHours: 168,
  bandwidthLimitMbps: 0,
  openTransferDrawerOnStart: true,
  confirmUnguardedWrites: true,
  desktopNotifications: true,
  windowWidth: 1100,
  windowHeight: 720,
};

export function normalizeUserSettings(
  raw: Partial<UserSettings>,
): UserSettings {
  const theme =
    raw.theme === "light" || raw.theme === "dark" || raw.theme === "system"
      ? raw.theme
      : SETTING_DEFAULTS.theme;

  const density =
    DENSITY_VALUES.find((value) => value === raw.density) ??
    SETTING_DEFAULTS.density;
  const sizeUnits =
    SIZE_UNIT_VALUES.find((value) => value === raw.sizeUnits) ??
    SETTING_DEFAULTS.sizeUnits;
  const dateFormat =
    DATE_FORMAT_VALUES.find((value) => value === raw.dateFormat) ??
    SETTING_DEFAULTS.dateFormat;

  const autoCheckUpdates =
    typeof raw.autoCheckUpdates === "boolean"
      ? raw.autoCheckUpdates
      : SETTING_DEFAULTS.autoCheckUpdates;

  const updateChannel =
    raw.updateChannel === "beta" || raw.updateChannel === "release"
      ? raw.updateChannel
      : SETTING_DEFAULTS.updateChannel;

  const rawExpiration = raw.presignedUrlExpiration;
  const presignedUrlExpiration =
    typeof rawExpiration === "number" &&
    Number.isFinite(rawExpiration) &&
    rawExpiration >= 60 &&
    rawExpiration <= 604800
      ? Math.round(rawExpiration)
      : SETTING_DEFAULTS.presignedUrlExpiration;

  const rawConcurrent = raw.maxConcurrentTransfers;
  const maxConcurrentTransfers =
    typeof rawConcurrent === "number" &&
    Number.isInteger(rawConcurrent) &&
    rawConcurrent >= 1 &&
    rawConcurrent <= 10
      ? rawConcurrent
      : SETTING_DEFAULTS.maxConcurrentTransfers;

  const rawRetryAttempts = raw.transferRetryAttempts;
  const transferRetryAttempts =
    typeof rawRetryAttempts === "number" &&
    Number.isInteger(rawRetryAttempts) &&
    rawRetryAttempts >= 0 &&
    rawRetryAttempts <= 10
      ? rawRetryAttempts
      : SETTING_DEFAULTS.transferRetryAttempts;

  const rawRetryBaseMs = raw.transferRetryBaseMs;
  const transferRetryBaseMs =
    typeof rawRetryBaseMs === "number" &&
    Number.isInteger(rawRetryBaseMs) &&
    rawRetryBaseMs >= 50 &&
    rawRetryBaseMs <= 10000
      ? rawRetryBaseMs
      : SETTING_DEFAULTS.transferRetryBaseMs;

  const conflictPolicy =
    raw.conflictPolicy === "ask" ||
    raw.conflictPolicy === "skip" ||
    raw.conflictPolicy === "replace"
      ? raw.conflictPolicy
      : SETTING_DEFAULTS.conflictPolicy;

  const rememberDownloadPath =
    typeof raw.rememberDownloadPath === "boolean"
      ? raw.rememberDownloadPath
      : SETTING_DEFAULTS.rememberDownloadPath;

  const transferPerformancePreset =
    raw.transferPerformancePreset === "safe" ||
    raw.transferPerformancePreset === "balanced" ||
    raw.transferPerformancePreset === "max"
      ? raw.transferPerformancePreset
      : SETTING_DEFAULTS.transferPerformancePreset;

  const rawDownloadParallelThresholdMb = raw.downloadParallelThresholdMb;
  const downloadParallelThresholdMb =
    typeof rawDownloadParallelThresholdMb === "number" &&
    Number.isInteger(rawDownloadParallelThresholdMb) &&
    rawDownloadParallelThresholdMb >= 16 &&
    rawDownloadParallelThresholdMb <= 10240
      ? rawDownloadParallelThresholdMb
      : SETTING_DEFAULTS.downloadParallelThresholdMb;

  const rawDownloadPartSizeMb = raw.downloadPartSizeMb;
  const downloadPartSizeMb =
    typeof rawDownloadPartSizeMb === "number" &&
    Number.isInteger(rawDownloadPartSizeMb) &&
    rawDownloadPartSizeMb >= 16 &&
    rawDownloadPartSizeMb <= 128
      ? rawDownloadPartSizeMb
      : SETTING_DEFAULTS.downloadPartSizeMb;

  const rawDownloadPartConcurrency = raw.downloadPartConcurrency;
  const downloadPartConcurrency =
    typeof rawDownloadPartConcurrency === "number" &&
    Number.isInteger(rawDownloadPartConcurrency) &&
    rawDownloadPartConcurrency >= 1 &&
    rawDownloadPartConcurrency <= 16
      ? rawDownloadPartConcurrency
      : SETTING_DEFAULTS.downloadPartConcurrency;

  const rawUploadPartSizeMb = raw.uploadPartSizeMb;
  const uploadPartSizeMb =
    typeof rawUploadPartSizeMb === "number" &&
    Number.isInteger(rawUploadPartSizeMb) &&
    rawUploadPartSizeMb >= 16 &&
    rawUploadPartSizeMb <= 128
      ? rawUploadPartSizeMb
      : SETTING_DEFAULTS.uploadPartSizeMb;

  const rawUploadPartConcurrency = raw.uploadPartConcurrency;
  const uploadPartConcurrency =
    typeof rawUploadPartConcurrency === "number" &&
    Number.isInteger(rawUploadPartConcurrency) &&
    rawUploadPartConcurrency >= 1 &&
    rawUploadPartConcurrency <= 16
      ? rawUploadPartConcurrency
      : SETTING_DEFAULTS.uploadPartConcurrency;

  const enableTransferResume =
    typeof raw.enableTransferResume === "boolean"
      ? raw.enableTransferResume
      : SETTING_DEFAULTS.enableTransferResume;

  const enableTransferChecksumVerification =
    typeof raw.enableTransferChecksumVerification === "boolean"
      ? raw.enableTransferChecksumVerification
      : SETTING_DEFAULTS.enableTransferChecksumVerification;

  const rawTransferCheckpointTtlHours = raw.transferCheckpointTtlHours;
  const transferCheckpointTtlHours =
    typeof rawTransferCheckpointTtlHours === "number" &&
    Number.isInteger(rawTransferCheckpointTtlHours) &&
    rawTransferCheckpointTtlHours >= 1 &&
    rawTransferCheckpointTtlHours <= 720
      ? rawTransferCheckpointTtlHours
      : SETTING_DEFAULTS.transferCheckpointTtlHours;

  const rawBandwidthLimitMbps = raw.bandwidthLimitMbps;
  const bandwidthLimitMbps =
    typeof rawBandwidthLimitMbps === "number" &&
    Number.isInteger(rawBandwidthLimitMbps) &&
    rawBandwidthLimitMbps >= 0 &&
    rawBandwidthLimitMbps <= 10000
      ? rawBandwidthLimitMbps
      : SETTING_DEFAULTS.bandwidthLimitMbps;

  const openTransferDrawerOnStart =
    typeof raw.openTransferDrawerOnStart === "boolean"
      ? raw.openTransferDrawerOnStart
      : SETTING_DEFAULTS.openTransferDrawerOnStart;

  const confirmUnguardedWrites =
    typeof raw.confirmUnguardedWrites === "boolean"
      ? raw.confirmUnguardedWrites
      : SETTING_DEFAULTS.confirmUnguardedWrites;

  // Missing or non-boolean values keep today's behavior: notifications stay on.
  const desktopNotifications =
    typeof raw.desktopNotifications === "boolean"
      ? raw.desktopNotifications
      : SETTING_DEFAULTS.desktopNotifications;

  const rawWidth = raw.windowWidth;
  const windowWidth =
    typeof rawWidth === "number" &&
    Number.isInteger(rawWidth) &&
    rawWidth >= 400 &&
    rawWidth <= 10000
      ? rawWidth
      : SETTING_DEFAULTS.windowWidth;

  const rawHeight = raw.windowHeight;
  const windowHeight =
    typeof rawHeight === "number" &&
    Number.isInteger(rawHeight) &&
    rawHeight >= 300 &&
    rawHeight <= 10000
      ? rawHeight
      : SETTING_DEFAULTS.windowHeight;

  return {
    theme,
    density,
    sizeUnits,
    dateFormat,
    autoCheckUpdates,
    updateChannel,
    presignedUrlExpiration,
    maxConcurrentTransfers,
    transferRetryAttempts,
    transferRetryBaseMs,
    conflictPolicy,
    rememberDownloadPath,
    transferPerformancePreset,
    downloadParallelThresholdMb,
    downloadPartSizeMb,
    downloadPartConcurrency,
    uploadPartSizeMb,
    uploadPartConcurrency,
    enableTransferResume,
    enableTransferChecksumVerification,
    transferCheckpointTtlHours,
    bandwidthLimitMbps,
    openTransferDrawerOnStart,
    confirmUnguardedWrites,
    desktopNotifications,
    windowWidth,
    windowHeight,
  };
}

export interface LoadSettingsResult {
  settings: UserSettings;
  extras: Record<string, unknown>;
  malformed: boolean;
}

export const SETTINGS_SCHEMA_VERSION = 2;

// Extras carried alongside settings. Unknown keys from older/newer clients
// are pruned on load so stale experiments cannot accumulate; add new keys
// here explicitly.
const KNOWN_EXTRAS = new Set([
  "_schemaVersion",
  "_setupComplete",
  "launchCount",
  "supportPromptDismissed",
  "transfersHintDismissed",
  "windowMaximized",
]);

export function parseSettingsRaw(json: string): LoadSettingsResult {
  let parsed: Record<string, unknown>;
  let malformed = false;
  try {
    parsed = JSON.parse(json);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      parsed = {};
      malformed = true;
    }
  } catch {
    parsed = {};
    malformed = true;
  }

  const extras: Record<string, unknown> = {};
  const settingsRaw: Partial<UserSettings> = {};

  for (const [key, value] of Object.entries(parsed)) {
    // `__proto__` and friends would mutate Object.prototype through the
    // `extras[key] = value` assignment below.
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      malformed = true;
      continue;
    }
    if (key.startsWith("_")) {
      extras[key] = value;
    } else if (Object.prototype.hasOwnProperty.call(SETTING_DEFAULTS, key)) {
      (settingsRaw as Record<string, unknown>)[key] = value;
    } else if (KNOWN_EXTRAS.has(key)) {
      extras[key] = value;
    }
    // Unknown non-underscore keys are pruned (schema v2): neither settings
    // nor known extras, so dropping them cannot lose user intent.
  }
  extras._schemaVersion = SETTINGS_SCHEMA_VERSION;

  return {
    settings: normalizeUserSettings(settingsRaw),
    extras,
    malformed,
  };
}

export function mergeSettingsPayload(
  settings: UserSettings,
  extras: Record<string, unknown>,
): string {
  return JSON.stringify(
    { ...extras, ...settings, _schemaVersion: SETTINGS_SCHEMA_VERSION },
    null,
    2,
  );
}
