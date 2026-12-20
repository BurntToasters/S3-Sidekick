import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot } from "../connection.ts";
import { fileEntry, folderEntry } from "../app-selection.ts";

const mockInvoke = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetVersion = vi.fn<() => Promise<string>>();
const mockPickUploadFiles = vi.fn<() => Promise<unknown[]>>();
const mockPickUploadFolder = vi.fn<() => Promise<unknown[]>>();
const mockPickDownloadFile = vi.fn<() => Promise<unknown>>();
const mockPickDownloadDirectory = vi.fn<() => Promise<unknown>>();
const mockTakeDroppedUploadGrants = vi.fn<() => Promise<unknown[]>>();

function localGrant(
  grantPath: string,
  isDir = false,
): {
  token: string;
  path: string;
  name: string;
  isDir: boolean;
  directoryToken: string | null;
  directoryPath: string | null;
} {
  return {
    token: `grant-${grantPath}`,
    path: grantPath,
    name: grantPath.split(/[\\/]/).pop() ?? grantPath,
    isDir,
    directoryToken: null,
    directoryPath: null,
  };
}

const mockLoadSettings = vi.fn<() => Promise<boolean>>();
const mockOpenSettingsModal = vi.fn();
const mockCloseSettingsModal = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockResetSettings = vi.fn();
const mockSaveSettings = vi.fn<() => Promise<void>>();
const mockSetBookmarkSelectHandler = vi.fn();
const mockSwitchSettingsTab = vi.fn();
const mockIncrementLaunchCount = vi.fn<() => Promise<number>>();
const mockMarkSupportPromptDismissed = vi.fn<() => Promise<void>>();
const mockIsSupportPromptDismissed = vi.fn();

const mockConnect = vi.fn<(...args: unknown[]) => Promise<string>>();
const mockDisconnect = vi.fn<() => Promise<boolean>>();
const mockSaveConnection = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockLoadConnection = vi.fn<() => Promise<unknown>>();
const mockRefreshBuckets = vi.fn<() => Promise<void>>();
const mockRefreshObjects = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockLoadMoreObjects = vi.fn<() => Promise<void>>();
const mockFinishConnecting = vi.fn<(generation: number) => void>();
const mockCaptureConnectionSnapshot = vi.fn<() => ConnectionSnapshot>();
const mockConnectionSnapshotChanged = vi.fn<
  (snap: ConnectionSnapshot) => boolean
>(() => false);
const mockConnectionIdentityChanged = vi.fn<
  (
    snap: Pick<
      ConnectionSnapshot,
      "connectionId" | "connectionIdentity" | "endpoint" | "bucket"
    >,
  ) => boolean
>(() => false);

const mockRenderBucketList = vi.fn();
const mockRenderObjectTable = vi.fn();
const mockRenderBreadcrumb = vi.fn();
const mockNavigateToFolder = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockSelectBucket = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockShowEmptyState = vi.fn();
const mockHandleRowClick = vi.fn();
const mockHandleSelectAll = vi.fn();
const mockClearSelection = vi.fn();
const mockUpdateSelectionUI = vi.fn();
const mockClearFilter = vi.fn();
const mockUpdateFilterClearButton = vi.fn();
const mockGetSelectableKeys = vi.fn();
const mockToggleSort = vi.fn();
const mockNavigateUp = vi.fn<() => Promise<void>>();
const mockNavigateBack = vi.fn<() => Promise<void>>();
const mockNavigateForward = vi.fn<() => Promise<void>>();
const mockClearNavHistory = vi.fn();
const mockPruneStaleSelection = vi.fn();
const mockReadLastBucket = vi.fn<() => string | null>(() => null);
const mockHandleBucketListKeydown = vi.fn();

const mockInitUpdater = vi.fn<() => Promise<void>>();
const mockAutoCheckUpdates = vi.fn<() => Promise<void>>();
const mockCheckUpdates = vi.fn<() => Promise<void>>();
const mockSetUpdateChannel = vi.fn();

const mockAddBookmark = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockGetBookmarks = vi.fn<() => unknown[]>(() => []);
const mockUpdateBookmark = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockSuggestBookmarkName = vi.fn<() => string>(() => "suggested");
const mockRenderBookmarkBar = vi.fn();
const mockLoadBookmarks = vi.fn<() => Promise<void>>();
const mockSetBookmarkChangeHandler = vi.fn();

const mockOpenLicensesModal = vi.fn();
const mockCloseLicensesModal = vi.fn();

const mockShowContextMenu = vi.fn();
const mockHideContextMenu = vi.fn();

const mockOpenInfoPanel = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockCloseInfoPanel = vi.fn();
const mockRequestCloseInfoPanel = vi.fn(async () => {
  mockCloseInfoPanel();
  return true;
});
const mockSaveInfoPanel = vi.fn<() => Promise<void>>();
const mockSwitchTab = vi.fn();

const mockToggleTransferQueue = vi.fn();
const mockClearCompletedTransfers = vi.fn();
const mockEnqueuePaths = vi.fn();
const mockSetTransferCompleteHandler = vi.fn();
const mockInitTransferQueueUI = vi.fn<() => Promise<void>>();
const mockPrepareTransferRecovery = vi.fn();
const mockRecoverPendingTransfers = vi.fn<() => Promise<void>>();
const mockResumeRecoveredTransfersAfterConnect = vi.fn<() => Promise<void>>();
const mockEnqueueFiles = vi.fn();
const mockDisposeTransferQueueUI = vi.fn<() => Promise<void>>();
const mockEnqueueDownloads = vi.fn();
const mockEnqueueFolderEntries = vi.fn();
const mockEnqueueCopyMoveEntries = vi.fn();

/** Mirrors the transfers.ts EnqueueResult for an accepted batch of `items`. */
function acceptedEnqueue(items: unknown[]): {
  accepted: boolean;
  count: number;
} {
  return { accepted: true, count: items.length };
}

const mockWireKeyboardShortcuts = vi.fn();
const mockCanPreview = vi.fn();
const mockOpenPreview = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockClosePreview = vi.fn();

const mockLogActivity = vi.fn();
const mockToggleActivityLog = vi.fn();
const mockClearActivityLog = vi.fn();

const mockInitDrawer = vi.fn();
const mockGetActiveTab = vi.fn();

const mockEnsureSecurityReady = vi.fn<() => Promise<boolean>>();
const mockHandleSecurityChangePassword =
  vi.fn<(...args: unknown[]) => Promise<void>>();
const mockHandleSecurityToggle = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockHandleLockNow = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockHandleLockTimeoutChange = vi.fn<() => Promise<void>>();
const mockHandleBiometricToggle =
  vi.fn<(...args: unknown[]) => Promise<void>>();

const mockShowConfirm = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockShowPrompt = vi.fn<(...args: unknown[]) => Promise<string | null>>();
const mockShowAlert = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockIsDialogActive = vi.fn();

const mockInitPalette = vi.fn();
const mockRegisterCommands = vi.fn();
const mockIsPaletteOpen = vi.fn();
const mockOpenPalette = vi.fn();
const mockClosePalette = vi.fn();

const mockSetSize = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockGetCurrentWindow = vi.fn();

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: mockGetCurrentWindow,
}));

vi.mock("@tauri-apps/api/dpi", () => ({
  LogicalSize: class {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }
  },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockInvoke,
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: mockGetVersion,
}));

type DragDropPayload =
  | { type: "enter"; paths: string[]; position: { x: number; y: number } }
  | { type: "over"; position: { x: number; y: number } }
  | { type: "drop"; paths: string[]; position: { x: number; y: number } }
  | { type: "leave" };

let capturedDragDropHandler:
  ((event: { payload: DragDropPayload }) => void) | null = null;

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (
      handler: (event: { payload: DragDropPayload }) => void,
    ) => {
      capturedDragDropHandler = handler;
      return Promise.resolve(() => {});
    },
  }),
}));

vi.mock("../path-grants.ts", () => ({
  pickUploadFiles: () => mockPickUploadFiles(),
  pickUploadFolder: () => mockPickUploadFolder(),
  pickDownloadFile: () => mockPickDownloadFile(),
  pickDownloadDirectory: () => mockPickDownloadDirectory(),
  pickTextExport: async () => localGrant("C:\\tmp\\activity.txt"),
  takeDroppedUploadGrants: () => mockTakeDroppedUploadGrants(),
}));

vi.mock("../settings.ts", () => ({
  loadSettings: mockLoadSettings,
  openSettingsModal: mockOpenSettingsModal,
  closeSettingsModal: mockCloseSettingsModal,
  resetSettings: mockResetSettings,
  saveSettings: mockSaveSettings,
  setBookmarkSelectHandler: mockSetBookmarkSelectHandler,
  switchSettingsTab: mockSwitchSettingsTab,
  incrementLaunchCount: mockIncrementLaunchCount,
  markSupportPromptDismissed: mockMarkSupportPromptDismissed,
  isSupportPromptDismissed: mockIsSupportPromptDismissed,
}));

vi.mock("../connection.ts", () => ({
  connect: mockConnect,
  disconnect: mockDisconnect,
  saveConnection: mockSaveConnection,
  loadConnection: mockLoadConnection,
  setConnectionAccessLocked: vi.fn(),
  isConnectionAccessLocked: vi.fn(() => false),
  refreshBuckets: mockRefreshBuckets,
  refreshObjects: mockRefreshObjects,
  loadMoreObjects: mockLoadMoreObjects,
  invokeS3: (cmd: string, args: Record<string, unknown> = {}) =>
    mockInvoke(cmd, { ...args, connectionId: "test-connection" }),
  invokeS3For: (
    connectionId: string,
    cmd: string,
    args: Record<string, unknown> = {},
  ) => mockInvoke(cmd, { ...args, connectionId }),
  currentConnectionGeneration: () => 1,
  currentListingGeneration: () => 1,
  CONNECTION_MEMORY_STORAGE_KEY: "s3-sidekick.connection-memory",
  connectionMemoryKey: (name: string, endpoint: string) =>
    `${name}\n${endpoint}`,
  forgetConnectionLocation: vi.fn(),
  finishConnecting: (generation: number) => mockFinishConnecting(generation),
  captureConnectionSnapshot: () => mockCaptureConnectionSnapshot(),
  connectionSnapshotChanged: (snap: ConnectionSnapshot) =>
    mockConnectionSnapshotChanged(snap),
  connectionIdentityChanged: (
    snap: Pick<
      ConnectionSnapshot,
      "connectionId" | "connectionIdentity" | "endpoint" | "bucket"
    >,
  ) => mockConnectionIdentityChanged(snap),
}));

vi.mock("../browser.ts", () => ({
  renderBucketList: mockRenderBucketList,
  renderBucketListSkeleton: vi.fn(),
  renderObjectTableSkeleton: vi.fn(),
  renderObjectTable: mockRenderObjectTable,
  renderBreadcrumb: mockRenderBreadcrumb,
  navigateToFolder: mockNavigateToFolder,
  selectBucket: mockSelectBucket,
  currentNavigationGeneration: vi.fn(() => 0),
  // Mirrors the real reportNavFailure's status line (toast omitted).
  reportNavFailure: vi.fn((message: string) => {
    const status = document.getElementById("status");
    if (status) status.textContent = message;
  }),
  selectOnlyEntry: vi.fn(),
  focusObjectTableRow: vi.fn(() => false),
  renderedIndexOfSelection: vi.fn(() => -1),
  revealRow: vi.fn(() => false),
  isLocationEditMode: vi.fn(() => false),
  enterLocationEditMode: vi.fn(),
  exitLocationEditMode: vi.fn(),
  showEmptyState: mockShowEmptyState,
  handleRowClick: mockHandleRowClick,
  handleBucketListKeydown: mockHandleBucketListKeydown,
  handleSelectAll: mockHandleSelectAll,
  clearSelection: mockClearSelection,
  clearFilter: mockClearFilter,
  updateFilterClearButton: mockUpdateFilterClearButton,
  prepareTabListingRestore: vi.fn(),
  setListingSort: vi.fn(),
  readSavedSortPreference: vi.fn(() => null),
  setLastClickedEntry: vi.fn(),
  updateSelectionUI: mockUpdateSelectionUI,
  invalidateInspectorSelectionSync: vi.fn(),
  getSelectableEntries: mockGetSelectableKeys,
  toggleSort: mockToggleSort,
  navigateUp: mockNavigateUp,
  navigateBack: mockNavigateBack,
  navigateForward: mockNavigateForward,
  navigateToLocationPath: vi.fn(async () => true),
  clearNavHistory: mockClearNavHistory,
  pruneStaleSelection: mockPruneStaleSelection,
  readLastBucket: mockReadLastBucket,
  CONNECTION_RESET_EVENT: "s3-sidekick:connection-reset",
  LOCATION_FLUSH_EVENT: "s3-sidekick:flush-location",
  LISTING_COMMITTED_EVENT: "s3-sidekick:listing-committed",
}));

vi.mock("../updater.ts", () => ({
  initUpdater: mockInitUpdater,
  autoCheckUpdates: mockAutoCheckUpdates,
  checkUpdates: mockCheckUpdates,
  setUpdateChannel: mockSetUpdateChannel,
}));

vi.mock("../bookmarks.ts", () => ({
  addBookmark: mockAddBookmark,
  renderBookmarkBar: mockRenderBookmarkBar,
  loadBookmarks: mockLoadBookmarks,
  setBookmarkChangeHandler: mockSetBookmarkChangeHandler,
  getBookmarkLoadError: vi.fn().mockReturnValue(null),
  isEndpointBookmarked: vi.fn().mockReturnValue(false),
  clearBookmarks: vi.fn(),
  renderBookmarkList: vi.fn(),
  removeBookmark: vi.fn(),
  getBookmarks: mockGetBookmarks,
  updateBookmark: mockUpdateBookmark,
  suggestBookmarkName: mockSuggestBookmarkName,
}));

vi.mock("../licenses.ts", () => ({
  openLicensesModal: mockOpenLicensesModal,
  closeLicensesModal: mockCloseLicensesModal,
}));

vi.mock("../context-menu.ts", () => ({
  showContextMenu: mockShowContextMenu,
  hideContextMenu: mockHideContextMenu,
}));

vi.mock("../info-panel.ts", () => ({
  invalidateInfoPanelCaches: vi.fn(),
  INFO_PANEL_CLOSED_EVENT: "s3-sidekick:info-panel-closed",
  openInfoPanel: mockOpenInfoPanel,
  closeInfoPanel: mockCloseInfoPanel,
  requestCloseInfoPanel: mockRequestCloseInfoPanel,
  saveInfoPanel: mockSaveInfoPanel,
  switchTab: mockSwitchTab,
  infoPanelShowsEntries: vi.fn(() => true),
  hasUnsavedInfoChanges: vi.fn(() => false),
  confirmDiscardInfoProperties: vi.fn(async () => true),
  getInfoPanelEntries: vi.fn(() => []),
}));

vi.mock("../transfers.ts", () => ({
  toggleTransferQueue: mockToggleTransferQueue,
  clearCompletedTransfers: mockClearCompletedTransfers,
  enqueuePaths: mockEnqueuePaths,
  setTransferCompleteHandler: mockSetTransferCompleteHandler,
  initTransferQueueUI: mockInitTransferQueueUI,
  prepareTransferRecovery: mockPrepareTransferRecovery,
  recoverPendingTransfers: mockRecoverPendingTransfers,
  resumeRecoveredTransfersAfterConnect:
    mockResumeRecoveredTransfersAfterConnect,
  enqueueFiles: mockEnqueueFiles,
  autoLockActivityTransferCount: vi.fn(() => 0),
  disposeTransferQueueUI: mockDisposeTransferQueueUI,
  enqueueDownloads: mockEnqueueDownloads,
  enqueueFolderEntries: mockEnqueueFolderEntries,
  enqueueCopyMoveEntries: mockEnqueueCopyMoveEntries,
}));

vi.mock("../keyboard.ts", () => ({
  wireKeyboardShortcuts: mockWireKeyboardShortcuts,
  setTabCommandHandlers: vi.fn(),
  runTabCommand: vi.fn(),
}));

vi.mock("../preview.ts", () => ({
  canPreview: mockCanPreview,
  openPreview: mockOpenPreview,
  closePreview: mockClosePreview,
}));

vi.mock("../activity-log.ts", () => ({
  logActivity: mockLogActivity,
  toggleActivityLog: mockToggleActivityLog,
  clearActivityLog: mockClearActivityLog,
}));

vi.mock("../bottom-drawer.ts", () => ({
  initDrawer: mockInitDrawer,
  getActiveTab: mockGetActiveTab,
}));

vi.mock("../security.ts", () => ({
  ensureSecurityReady: mockEnsureSecurityReady,
  handleSecurityChangePassword: mockHandleSecurityChangePassword,
  handleSecurityToggle: mockHandleSecurityToggle,
  handleLockNow: mockHandleLockNow,
  handleLockTimeoutChange: mockHandleLockTimeoutChange,
  handleBiometricToggle: mockHandleBiometricToggle,
  setForgotPasswordHandler: vi.fn(),
  startAutoLockWatcher: vi.fn(),
  SECURITY_LOCKED_EVENT: "s3-sidekick:security-locked",
}));

vi.mock("../dialogs.ts", () => ({
  showConfirm: mockShowConfirm,
  showConfirmWithCheckbox: (...args: unknown[]) =>
    mockShowConfirm(...args).then((confirmed) => ({
      confirmed,
      checked: false,
    })),
  showPrompt: mockShowPrompt,
  showAlert: mockShowAlert,
  isDialogActive: mockIsDialogActive,
}));

vi.mock("../command-palette.ts", () => ({
  initPalette: mockInitPalette,
  registerCommands: mockRegisterCommands,
  isPaletteOpen: mockIsPaletteOpen,
  openPalette: mockOpenPalette,
  closePalette: mockClosePalette,
}));

const mockShouldShowSetupWizard = vi.fn(() => false);
const mockShowSetupWizard = vi.fn<() => Promise<null>>();
const mockMarkSetupComplete = vi.fn<() => Promise<void>>();

vi.mock("../setup-wizard.ts", () => ({
  shouldShowSetupWizard: mockShouldShowSetupWizard,
  showSetupWizard: mockShowSetupWizard,
  markSetupComplete: mockMarkSetupComplete,
}));

const INDEX_HTML = fs.readFileSync(
  path.join(process.cwd(), "src", "index.html"),
  "utf8",
);
let clipboardWriteText = vi.fn<(data: string) => Promise<void>>();

function mountIndexFixture(): void {
  const bodyMatch = INDEX_HTML.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const bodyHtml =
    bodyMatch?.[1]?.replace(
      '<script type="module" src="main.ts"></script>',
      "",
    ) ?? "";
  document.body.innerHTML = bodyHtml;
}

async function flushMicrotasks(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve();
  }
}

/**
 * The browser mock never renders the selection, so the selection bar (and with
 * it Delete's enabled state) is synced here, as updateSelectionUI does in the app.
 */
async function syncBarToSelection(): Promise<void> {
  const objectActions = await import("../object-actions.ts");
  objectActions.syncSelectionBar();
}

function setupMatchMedia(matches = false): void {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function setupClipboard(writeText: (data: string) => Promise<void>): void {
  if (!navigator.clipboard) {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    return;
  }
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
}

describe("main integration", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.restoreAllMocks();
    mountIndexFixture();
    setupMatchMedia(false);
    capturedDragDropHandler = null;

    mockInvoke.mockReset();
    mockGetVersion.mockReset();
    mockSetSize.mockReset();
    mockGetCurrentWindow.mockReset();

    mockSetSize.mockResolvedValue(undefined);
    mockGetCurrentWindow.mockReturnValue({
      setSize: mockSetSize,
    });

    mockPickUploadFiles.mockReset();
    mockPickUploadFolder.mockReset();
    mockPickDownloadFile.mockReset();
    mockPickDownloadDirectory.mockReset();
    mockTakeDroppedUploadGrants.mockReset();
    mockPickUploadFiles.mockResolvedValue([
      localGrant("C:\\tmp\\upload-a.txt"),
      localGrant("C:\\tmp\\upload-b.txt"),
    ]);
    mockPickUploadFolder.mockResolvedValue([
      localGrant("C:\\tmp\\folder", true),
    ]);
    mockPickDownloadFile.mockResolvedValue(localGrant("C:\\tmp\\download.txt"));
    mockPickDownloadDirectory.mockResolvedValue(
      localGrant("C:\\tmp\\downloads", true),
    );
    mockTakeDroppedUploadGrants.mockResolvedValue([
      localGrant("C:\\tmp\\dropped", true),
    ]);
    mockLoadSettings.mockReset();
    mockOpenSettingsModal.mockReset();
    mockCloseSettingsModal.mockReset();
    mockResetSettings.mockReset();
    mockSaveSettings.mockReset();
    mockSaveSettings.mockResolvedValue(undefined);
    mockSetBookmarkSelectHandler.mockReset();
    mockSwitchSettingsTab.mockReset();
    mockIncrementLaunchCount.mockReset();
    mockMarkSupportPromptDismissed.mockReset();
    mockIsSupportPromptDismissed.mockReset();
    mockConnect.mockReset();
    mockDisconnect.mockReset();
    mockSaveConnection.mockReset();
    mockLoadConnection.mockReset();
    mockRefreshBuckets.mockReset();
    mockRefreshObjects.mockReset();
    mockLoadMoreObjects.mockReset();
    mockFinishConnecting.mockReset();
    mockCaptureConnectionSnapshot.mockReset();
    mockConnectionSnapshotChanged.mockReset();
    mockConnectionIdentityChanged.mockReset();
    mockRenderBucketList.mockReset();
    mockRenderObjectTable.mockReset();
    mockRenderBreadcrumb.mockReset();
    mockNavigateToFolder.mockReset();
    mockSelectBucket.mockReset();
    mockShowEmptyState.mockReset();
    mockHandleRowClick.mockReset();
    mockHandleSelectAll.mockReset();
    mockClearSelection.mockReset();
    mockUpdateSelectionUI.mockReset();
    mockClearFilter.mockReset();
    mockUpdateFilterClearButton.mockReset();
    mockGetSelectableKeys.mockReset();
    mockToggleSort.mockReset();
    mockNavigateUp.mockReset();
    mockNavigateBack.mockReset();
    mockNavigateForward.mockReset();
    mockClearNavHistory.mockReset();
    mockPruneStaleSelection.mockReset();
    mockInitUpdater.mockReset();
    mockAutoCheckUpdates.mockReset();
    mockCheckUpdates.mockReset();
    mockSetUpdateChannel.mockReset();
    mockAddBookmark.mockReset();
    mockGetBookmarks.mockReset().mockReturnValue([]);
    mockUpdateBookmark.mockReset().mockResolvedValue(true);
    mockSuggestBookmarkName.mockReset().mockReturnValue("suggested");
    mockRenderBookmarkBar.mockReset();
    mockLoadBookmarks.mockReset();
    mockSetBookmarkChangeHandler.mockReset();
    mockOpenLicensesModal.mockReset();
    mockCloseLicensesModal.mockReset();
    mockShowContextMenu.mockReset();
    mockHideContextMenu.mockReset();
    mockOpenInfoPanel.mockReset().mockResolvedValue(undefined);
    mockCloseInfoPanel.mockReset();
    mockRequestCloseInfoPanel.mockReset();
    mockRequestCloseInfoPanel.mockImplementation(async () => {
      mockCloseInfoPanel();
      return true;
    });
    mockSaveInfoPanel.mockReset();
    mockSwitchTab.mockReset();
    mockToggleTransferQueue.mockReset();
    mockClearCompletedTransfers.mockReset();
    mockEnqueuePaths.mockReset().mockImplementation(acceptedEnqueue);
    mockSetTransferCompleteHandler.mockReset();
    mockInitTransferQueueUI.mockReset();
    mockPrepareTransferRecovery.mockReset();
    mockRecoverPendingTransfers.mockReset();
    mockResumeRecoveredTransfersAfterConnect.mockReset();
    mockEnqueueFiles.mockReset().mockImplementation(acceptedEnqueue);
    mockDisposeTransferQueueUI.mockReset();
    mockEnqueueDownloads.mockReset().mockImplementation(acceptedEnqueue);
    mockEnqueueFolderEntries.mockReset().mockImplementation(acceptedEnqueue);
    mockEnqueueCopyMoveEntries.mockReset().mockImplementation(acceptedEnqueue);
    mockWireKeyboardShortcuts.mockReset();
    mockCanPreview.mockReset();
    mockOpenPreview.mockReset().mockResolvedValue(undefined);
    mockClosePreview.mockReset();
    mockLogActivity.mockReset();
    mockToggleActivityLog.mockReset();
    mockClearActivityLog.mockReset();
    mockInitDrawer.mockReset();
    mockGetActiveTab.mockReset();
    mockEnsureSecurityReady.mockReset();
    mockHandleSecurityChangePassword.mockReset();
    mockHandleSecurityToggle.mockReset();
    mockHandleLockNow.mockReset();
    mockHandleLockTimeoutChange.mockReset();
    mockHandleBiometricToggle.mockReset();
    mockShowConfirm.mockReset();
    mockShowPrompt.mockReset();
    mockShowAlert.mockReset();
    mockIsDialogActive.mockReset();
    mockInitPalette.mockReset();
    mockRegisterCommands.mockReset();
    mockIsPaletteOpen.mockReset();
    mockOpenPalette.mockReset();
    mockClosePalette.mockReset();

    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "get_platform_info") return "windows";
      if (cmd === "delete_objects") {
        return { deleted: 1, failed: 0, incomplete: false, errors: [] };
      }
      if (cmd === "build_object_url") {
        return `https://example.com/${(payload as { key?: string }).key ?? ""}`;
      }
      if (cmd === "generate_presigned_url") {
        return `https://signed/${(payload as { key?: string }).key ?? ""}`;
      }
      if (cmd === "rename_object") return undefined;
      if (cmd === "head_object") return { content_length: 128 };
      if (cmd === "object_exists") return false;
      if (cmd === "path_exists") return false;
      if (cmd === "create_folder") return undefined;
      if (cmd === "download_object") return 128;
      if (cmd === "list_local_files_recursive") {
        return {
          entries: [
            {
              file_path: "C:\\tmp\\folder\\a.txt",
              relative_path: "a.txt",
              size: 1,
              file_token: "grant-file-a",
            },
          ],
          warnings: [],
          warning_count: 0,
        };
      }
      if (cmd === "open_external_url") return undefined;
      return undefined;
    });
    mockGetVersion.mockResolvedValue("0.6.0");

    mockLoadSettings.mockResolvedValue(true);
    mockCloseSettingsModal.mockResolvedValue(undefined);
    mockIncrementLaunchCount.mockResolvedValue(1);
    mockMarkSupportPromptDismissed.mockResolvedValue(undefined);
    mockIsSupportPromptDismissed.mockReturnValue(false);
    mockConnect.mockResolvedValue("us-west-2");
    mockDisconnect.mockResolvedValue(true);
    mockSaveConnection.mockResolvedValue(undefined);
    mockLoadConnection.mockResolvedValue({
      endpoint: "https://saved.example.com",
      region: "us-east-1",
      access_key: "saved-access",
      secret_key: "saved-secret",
    });
    mockRefreshBuckets.mockResolvedValue(undefined);
    mockRefreshObjects.mockResolvedValue(true);
    mockLoadMoreObjects.mockResolvedValue(undefined);
    mockNavigateToFolder.mockResolvedValue(true);
    mockSelectBucket.mockResolvedValue(true);
    mockGetSelectableKeys.mockReturnValue(["a.txt", "b.txt"]);
    mockNavigateUp.mockResolvedValue(undefined);
    mockNavigateBack.mockResolvedValue(undefined);
    mockNavigateForward.mockResolvedValue(undefined);
    mockInitUpdater.mockResolvedValue(undefined);
    mockAutoCheckUpdates.mockResolvedValue(undefined);
    mockCheckUpdates.mockResolvedValue(undefined);
    mockAddBookmark.mockResolvedValue(true);
    mockLoadBookmarks.mockResolvedValue(undefined);
    mockInitTransferQueueUI.mockResolvedValue(undefined);
    mockRecoverPendingTransfers.mockResolvedValue(undefined);
    mockResumeRecoveredTransfersAfterConnect.mockResolvedValue(undefined);
    mockDisposeTransferQueueUI.mockResolvedValue(undefined);
    mockCanPreview.mockReturnValue(true);
    mockOpenPreview.mockResolvedValue(undefined);
    mockGetActiveTab.mockReturnValue("activity");
    mockEnsureSecurityReady.mockResolvedValue(true);
    mockHandleSecurityChangePassword.mockResolvedValue(undefined);
    mockHandleSecurityToggle.mockResolvedValue(undefined);
    mockHandleLockNow.mockResolvedValue(true);
    mockHandleLockTimeoutChange.mockResolvedValue(undefined);
    mockHandleBiometricToggle.mockResolvedValue(undefined);
    mockShowConfirm.mockResolvedValue(true);
    mockShowPrompt.mockResolvedValue("renamed.txt");
    mockIsDialogActive.mockReturnValue(false);
    mockIsPaletteOpen.mockReturnValue(false);

    clipboardWriteText = vi.fn(async (_data: string) => undefined);
    setupClipboard(clipboardWriteText);

    const { state } = await import("../state.ts");
    state.connected = false;
    state.connecting = false;
    state.currentBucket = "";
    state.currentPrefix = "";
    state.platformName = "";
    state.selectedKeys.clear();
    mockFinishConnecting.mockImplementation(() => {
      state.connecting = false;
    });
    mockCaptureConnectionSnapshot.mockImplementation(() => {
      if (
        !state.connected ||
        !state.connectionId ||
        !state.connectionIdentity ||
        !state.currentBucket
      ) {
        throw new Error("Not connected");
      }
      return {
        connectionId: state.connectionId,
        connectionIdentity: state.connectionIdentity,
        endpoint: state.endpoint,
        bucket: state.currentBucket,
        prefix: state.currentPrefix,
      };
    });
    mockConnectionSnapshotChanged.mockImplementation(
      (snap: ConnectionSnapshot) =>
        !state.connected ||
        state.connectionId !== snap.connectionId ||
        state.connectionIdentity !== snap.connectionIdentity ||
        state.endpoint !== snap.endpoint ||
        state.currentBucket !== snap.bucket ||
        state.currentPrefix !== snap.prefix,
    );
    mockConnectionIdentityChanged.mockImplementation(
      (
        snap: Pick<
          ConnectionSnapshot,
          "connectionId" | "connectionIdentity" | "endpoint" | "bucket"
        >,
      ) =>
        !state.connected ||
        state.connectionId !== snap.connectionId ||
        state.connectionIdentity !== snap.connectionIdentity ||
        state.endpoint !== snap.endpoint ||
        state.currentBucket !== snap.bucket,
    );
  });

  afterEach(async () => {
    const { state } = await import("../state.ts");
    if (state.statusTimeout !== undefined) {
      clearTimeout(state.statusTimeout);
      state.statusTimeout = undefined;
    }
  });

  it("initializes app and wires base controls", async () => {
    await import("../main.ts");
    await flushMicrotasks();

    expect(mockEnsureSecurityReady).toHaveBeenCalledTimes(1);
    expect(mockLoadSettings).toHaveBeenCalledTimes(1);
    expect(mockInitUpdater).toHaveBeenCalledTimes(1);
    // Update checks are deferred to idle: wait for the scheduled run.
    await vi.waitFor(
      () => {
        expect(mockAutoCheckUpdates).toHaveBeenCalledTimes(1);
      },
      { timeout: 5000 },
    );
    expect(
      (document.getElementById("version-label") as HTMLSpanElement).textContent,
    ).toBe("v0.6.0");
    expect(
      (document.getElementById("conn-endpoint") as HTMLInputElement).value,
    ).toBe("https://saved.example.com");

    const secretInput = document.getElementById(
      "conn-secret-key",
    ) as HTMLInputElement;
    const secretToggle = document.getElementById(
      "secret-key-toggle",
    ) as HTMLButtonElement;
    secretToggle.click();
    expect(secretInput.type).toBe("text");
    expect(secretToggle.getAttribute("aria-pressed")).toBe("true");
    expect(secretToggle.textContent).toBe("Hide");
    secretToggle.click();
    expect(secretInput.type).toBe("password");
    expect(secretToggle.getAttribute("aria-pressed")).toBe("false");
    expect(secretToggle.textContent).toBe("Show");

    const preset = document.getElementById(
      "conn-provider-preset",
    ) as HTMLSelectElement;
    const endpoint = document.getElementById(
      "conn-endpoint",
    ) as HTMLInputElement;
    const region = document.getElementById("conn-region") as HTMLInputElement;
    preset.value = "do";
    preset.dispatchEvent(new Event("change", { bubbles: true }));
    expect(endpoint.value).toContain("digitaloceanspaces.com");
    expect(region.value).toBe("nyc3");
    // The chosen provider stays selected so the user can see what was applied.
    expect(preset.value).toBe("do");

    const presets: Array<{ value: string; endpoint: string; region: string }> =
      [
        {
          value: "aws",
          endpoint: "https://s3.us-east-1.amazonaws.com",
          region: "us-east-1",
        },
        {
          value: "backblaze",
          endpoint: "https://s3.us-west-004.backblazeb2.com",
          region: "us-west-004",
        },
        {
          value: "cloudflare",
          // R2 builds its endpoint from the Account ID field as it is typed.
          endpoint: "",
          region: "auto",
        },
        {
          value: "minio",
          endpoint: "http://localhost:9000",
          region: "us-east-1",
        },
        {
          value: "wasabi",
          endpoint: "https://s3.wasabisys.com",
          region: "us-east-1",
        },
      ];
    for (const item of presets) {
      preset.value = item.value;
      preset.dispatchEvent(new Event("change", { bubbles: true }));
      expect(endpoint.value).toBe(item.endpoint);
      expect(region.value).toBe(item.region);
      expect(preset.value).toBe(item.value);
    }
    endpoint.value = "https://custom.example.com";
    region.value = "custom-region";
    preset.value = "unknown-provider";
    preset.dispatchEvent(new Event("change", { bubbles: true }));
    expect(endpoint.value).toBe("https://custom.example.com");
    expect(region.value).toBe("custom-region");
    expect(preset.value).toBe("");

    const channelSelect = document.getElementById(
      "setting-update-channel",
    ) as HTMLSelectElement;
    channelSelect.value = "beta";
    (
      document.getElementById("settings-check-updates") as HTMLButtonElement
    ).click();
    await flushMicrotasks();
    expect(mockSetUpdateChannel).toHaveBeenCalledWith("beta");
    expect(mockSetUpdateChannel).toHaveBeenCalledWith("release");

    channelSelect.value = "release";
    (
      document.getElementById("settings-check-updates") as HTMLButtonElement
    ).click();
    await flushMicrotasks();
    expect(mockSetUpdateChannel).toHaveBeenCalledWith("release");
  });

  it("handles connect, refresh, upload, and disconnect flows", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://service.example.com";
    (document.getElementById("conn-region") as HTMLInputElement).value =
      "us-east-1";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "ak";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "sk";

    (document.getElementById("connect-btn") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(mockConnect).toHaveBeenCalledWith(
      "https://service.example.com",
      "us-east-1",
      "ak",
      "sk",
      "",
    );
    expect(mockRefreshBuckets).toHaveBeenCalledTimes(1);
    expect(mockSaveConnection).toHaveBeenCalledTimes(1);

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";

    (document.getElementById("btn-refresh") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(mockRefreshObjects).toHaveBeenCalledWith("bucket-a", "docs/", {
      preserveSelection: true,
      supersedePending: false,
    });

    mockShowPrompt.mockResolvedValueOnce("new-folder");
    (document.getElementById("btn-new-folder") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(mockInvoke).toHaveBeenCalledWith("create_folder", {
      bucket: "bucket-a",
      key: "docs/new-folder",
      overwrite: false,
      connectionId: "test-connection",
    });

    // The toolbar upload button opens the Upload menu; the file and folder
    // pickers launch from the menu actions.
    (document.getElementById("btn-upload") as HTMLButtonElement).click();
    const uploadMenuAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    expect(uploadMenuAction).toBeTruthy();
    uploadMenuAction?.("upload-files");
    await flushMicrotasks();
    expect(mockEnqueuePaths).toHaveBeenCalledWith(
      [
        { path: "C:\\tmp\\upload-a.txt", token: "grant-C:\\tmp\\upload-a.txt" },
        { path: "C:\\tmp\\upload-b.txt", token: "grant-C:\\tmp\\upload-b.txt" },
      ],
      "docs/",
      expect.objectContaining({
        bucket: "bucket-a",
        connectionId: "test-connection",
        connectionIdentity: "test-identity",
      }),
    );

    uploadMenuAction?.("upload-folder");
    await flushMicrotasks();
    expect(mockEnqueueFolderEntries).toHaveBeenCalledWith(
      expect.any(Array),
      "docs/",
      expect.objectContaining({
        bucket: "bucket-a",
        connectionId: "test-connection",
      }),
    );

    vi.useFakeTimers();
    const filter = document.getElementById("filter-input") as HTMLInputElement;
    filter.value = "abc";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    filter.value = "abcd";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(130);
    expect(mockRenderObjectTable).toHaveBeenCalled();
    vi.useRealTimers();

    (document.getElementById("btn-load-more") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(mockLoadMoreObjects).toHaveBeenCalledTimes(1);

    const emptyStateCallsBefore = mockShowEmptyState.mock.calls.length;
    mockDisconnect.mockResolvedValueOnce(false);
    (
      document.getElementById("conn-switcher-disconnect") as HTMLButtonElement
    ).click();
    await flushMicrotasks();
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
    expect(mockShowEmptyState).toHaveBeenCalledTimes(emptyStateCallsBefore);
    expect(state.connected).toBe(true);

    mockDisconnect.mockImplementationOnce(async () => {
      state.connected = false;
      return true;
    });
    (
      document.getElementById("conn-switcher-disconnect") as HTMLButtonElement
    ).click();
    await flushMicrotasks();
    expect(mockDisconnect).toHaveBeenCalledTimes(2);
    expect(mockShowEmptyState).toHaveBeenCalledTimes(emptyStateCallsBefore + 1);
  });

  it("handles bookmark select callback and overlay close controls", async () => {
    await import("../main.ts");
    await flushMicrotasks();

    expect(mockSetBookmarkSelectHandler).toHaveBeenCalledTimes(1);
    const onBookmarkSelect = mockSetBookmarkSelectHandler.mock.calls[0][0] as (
      bookmark: Record<string, string>,
    ) => void;
    onBookmarkSelect({
      name: "Pinned",
      endpoint: "https://bookmarked.example.com",
      region: "us-west-2",
      access_key: "bookmark-access",
      secret_key: "bookmark-secret",
    });
    await flushMicrotasks();
    expect(
      (document.getElementById("conn-endpoint") as HTMLInputElement).value,
    ).toBe("https://bookmarked.example.com");
    expect(
      (document.getElementById("conn-region") as HTMLInputElement).value,
    ).toBe("us-west-2");
    expect(
      (document.getElementById("conn-access-key") as HTMLInputElement).value,
    ).toBe("bookmark-access");
    expect(
      (document.getElementById("conn-secret-key") as HTMLInputElement).value,
    ).toBe("bookmark-secret");
    expect(mockConnect).toHaveBeenCalledWith(
      "https://bookmarked.example.com",
      "us-west-2",
      "bookmark-access",
      "bookmark-secret",
      "",
    );
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Connected");

    (document.getElementById("settings-close") as HTMLButtonElement).click();
    (document.getElementById("settings-cancel") as HTMLButtonElement).click();
    (document.getElementById("settings-save") as HTMLButtonElement).click();
    (
      document.getElementById("settings-overlay") as HTMLDivElement
    ).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushMicrotasks();
    expect(mockCloseSettingsModal).toHaveBeenCalledWith(false);
    expect(mockCloseSettingsModal).toHaveBeenCalledWith(true);

    (
      document.getElementById("licenses-overlay") as HTMLDivElement
    ).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    (document.getElementById("info-overlay") as HTMLDivElement).dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
    (
      document.getElementById("preview-overlay") as HTMLDivElement
    ).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(mockCloseLicensesModal).toHaveBeenCalled();
    expect(mockRequestCloseInfoPanel).toHaveBeenCalled();
    expect(mockClosePreview).toHaveBeenCalled();
  });

  it("handles object row interactions and context menu actions", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();
    // ARN actions are AWS-only, so this flow runs against an AWS endpoint.
    state.endpoint = "https://s3.us-east-1.amazonaws.com";

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.selectedKeys.clear();

    const tbody = document.getElementById(
      "object-tbody",
    ) as HTMLTableSectionElement;
    tbody.innerHTML = `
      <tr class="object-row object-row--folder" data-prefix="docs/folder/">
        <td class="col-name">folder</td>
      </tr>
      <tr class="object-row object-row--folder" data-prefix="docs/folder-check/" tabindex="0">
        <td class="col-check"><input class="row-check" type="checkbox" /></td>
        <td class="col-name">folder-check</td>
      </tr>
      <tr class="object-row" data-key="docs/file.txt" tabindex="0">
        <td class="col-check"><input class="row-check" type="checkbox" /></td>
        <td class="col-name">file.txt</td>
      </tr>
    `;

    const folderRow = tbody.querySelector(".object-row--folder") as HTMLElement;
    const folderCheckRow = tbody.querySelector(
      '[data-prefix="docs/folder-check/"]',
    ) as HTMLElement;
    const fileRow = tbody.querySelector(
      '[data-key="docs/file.txt"]',
    ) as HTMLElement;
    const rowCheck = fileRow.querySelector(".row-check") as HTMLInputElement;

    folderRow.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    // Single click selects (file-manager behavior); open on dblclick/Enter.
    expect(mockHandleRowClick).toHaveBeenCalledWith(
      folderEntry("docs/folder/"),
      expect.any(MouseEvent),
    );
    // Clicking the checkbox cell (outside the 13px box) toggles the checkbox
    // itself; selection follows from its change event, not a row click.
    const rowClicksBeforeCell = mockHandleRowClick.mock.calls.length;
    const folderCheckBox =
      folderCheckRow.querySelector<HTMLInputElement>(".row-check");
    folderCheckRow
      .querySelector(".col-check")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(folderCheckBox?.checked).toBe(true);
    expect(mockHandleRowClick.mock.calls.length).toBe(rowClicksBeforeCell);

    fileRow.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(mockOpenPreview).toHaveBeenCalledWith("docs/file.txt");

    folderRow.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(mockNavigateToFolder).toHaveBeenCalledWith("docs/folder/");

    folderRow.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(mockNavigateToFolder).toHaveBeenCalledWith("docs/folder/");

    fileRow.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await flushMicrotasks();
    expect(mockOpenPreview).toHaveBeenCalledWith("docs/file.txt");

    mockCanPreview.mockReturnValue(false);
    fileRow.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await flushMicrotasks();
    expect(mockOpenInfoPanel).toHaveBeenCalledWith([
      fileEntry("docs/file.txt"),
    ]);
    fileRow.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await flushMicrotasks();
    expect(mockOpenInfoPanel).toHaveBeenCalledWith([
      fileEntry("docs/file.txt"),
    ]);

    rowCheck.checked = true;
    rowCheck.dispatchEvent(new Event("change", { bubbles: true }));
    expect(mockUpdateSelectionUI).toHaveBeenCalled();
    rowCheck.checked = false;
    rowCheck.dispatchEvent(new Event("change", { bubbles: true }));
    expect(mockUpdateSelectionUI).toHaveBeenCalled();
    const previewCallsBeforeCheckboxDblclick =
      mockOpenPreview.mock.calls.length;
    rowCheck.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await flushMicrotasks();
    expect(mockOpenPreview.mock.calls.length).toBe(
      previewCallsBeforeCheckboxDblclick,
    );
    // A double-click on the checkbox CELL (not only the input) must not open.
    fileRow
      .querySelector(".col-check")
      ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await flushMicrotasks();
    expect(mockOpenPreview.mock.calls.length).toBe(
      previewCallsBeforeCheckboxDblclick,
    );
    const folderCheck = folderCheckRow.querySelector(
      ".row-check",
    ) as HTMLInputElement;
    const navigateCallsBeforeFolderCheckboxDblclick =
      mockNavigateToFolder.mock.calls.length;
    folderCheck.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await flushMicrotasks();
    expect(mockNavigateToFolder.mock.calls.length).toBe(
      navigateCallsBeforeFolderCheckboxDblclick,
    );
    folderCheckRow
      .querySelector(".col-check")
      ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await flushMicrotasks();
    expect(mockNavigateToFolder.mock.calls.length).toBe(
      navigateCallsBeforeFolderCheckboxDblclick,
    );

    state.selectedKeys.delete("docs/file.txt");
    fileRow.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true }),
    );
    expect(state.selectedKeys.has("docs/file.txt")).toBe(true);
    fileRow.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true }),
    );
    expect(state.selectedKeys.has("docs/file.txt")).toBe(false);
    expect(mockUpdateSelectionUI).toHaveBeenCalled();

    fileRow.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 20,
      }),
    );
    const ctxCall = mockShowContextMenu.mock.calls.at(-1);
    expect(ctxCall).toBeTruthy();
    const onAction = ctxCall?.[3] as ((action: string) => void) | undefined;
    expect(onAction).toBeTruthy();

    if (onAction) {
      onAction("copy-url");
      onAction("share-link");
      (document.getElementById("share-link-copy") as HTMLButtonElement).click();
      onAction("copy-keys");
      onAction("copy-arns");
      onAction("copy-move");
      onAction("rename");
      onAction("download");
      onAction("delete");
      onAction("properties");
      await flushMicrotasks(10);
    }

    expect(mockInvoke).toHaveBeenCalledWith("build_object_url", {
      bucket: "bucket-a",
      key: "docs/file.txt",
      connectionId: "test-connection",
    });
    expect(mockInvoke).toHaveBeenCalledWith("generate_presigned_url", {
      bucket: "bucket-a",
      key: "docs/file.txt",
      expiresInSecs: expect.any(Number),
      connectionId: "test-connection",
    });
    expect(clipboardWriteText).toHaveBeenCalledWith("docs/file.txt");
    expect(clipboardWriteText).toHaveBeenCalledWith(
      "arn:aws:s3:::bucket-a/docs/file.txt",
    );
    expect(mockInvoke).toHaveBeenCalledWith("rename_object", {
      bucket: "bucket-a",
      oldKey: "docs/file.txt",
      newKey: "docs/renamed.txt",
      overwrite: false,
      connectionId: "test-connection",
    });
    expect(mockInvoke).toHaveBeenCalledWith("delete_objects", {
      bucket: "bucket-a",
      keys: ["docs/file.txt"],
      connectionId: "test-connection",
    });
    expect(mockOpenInfoPanel).toHaveBeenCalledWith([
      fileEntry("docs/file.txt"),
    ]);
    expect(mockEnqueueDownloads).toHaveBeenCalledWith(
      [
        {
          bucket: "bucket-a",
          key: "docs/file.txt",
          destination: "C:\\tmp\\download.txt",
          destinationToken: "grant-C:\\tmp\\download.txt",
          // The save dialog already confirmed replacing an existing file.
          conflictResolution: "replace",
        },
      ],
      expect.objectContaining({
        bucket: "bucket-a",
        connectionId: "test-connection",
        connectionIdentity: "test-identity",
      }),
    );
  });

  it("opens compact batch actions and follows shared menu dismissal", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.currentBucket = "bucket-a";
    state.selectedKeys.add("docs/file.txt");
    // Copy ARNs is AWS-only; the More menu runs against an AWS endpoint here.
    state.endpoint = "https://s3.us-east-1.amazonaws.com";

    const batchMore = document.getElementById(
      "batch-more",
    ) as HTMLButtonElement;
    batchMore.hidden = false;
    batchMore.disabled = false;

    let sharedDismiss: (() => void) | undefined;
    mockShowContextMenu.mockImplementation((...args: unknown[]) => {
      sharedDismiss = args[4] as (() => void) | undefined;
    });

    batchMore.click();
    const menuItems = mockShowContextMenu.mock.calls.at(-1)?.[2] as Array<{
      label: string;
      disabled?: boolean;
    }>;
    expect(
      menuItems
        .filter(
          (item): item is { label: string; disabled?: boolean } =>
            !("separator" in item && item.separator),
        )
        .map((item) => item.label),
    ).toEqual([
      "Copy keys",
      "Copy ARNs",
      "Share link\u2026",
      "Copy S3 URI",
      "Properties",
    ]);
    expect(menuItems.some((item) => item.disabled)).toBe(false);
    expect(batchMore.getAttribute("aria-expanded")).toBe("true");

    sharedDismiss?.();
    expect(batchMore.getAttribute("aria-expanded")).toBe("false");

    batchMore.click();
    expect(batchMore.getAttribute("aria-expanded")).toBe("true");
    sharedDismiss?.();
    expect(batchMore.getAttribute("aria-expanded")).toBe("false");
  });

  it("builds preview and multi-select properties context menu variants", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    const tbody = document.getElementById(
      "object-tbody",
    ) as HTMLTableSectionElement;
    tbody.innerHTML = `
      <tr class="object-row" data-key="docs/file-a.txt" tabindex="0">
        <td class="col-name">file-a.txt</td>
      </tr>
    `;
    const row = tbody.querySelector(".object-row") as HTMLElement;
    // Copy ARNs is AWS-only; model an AWS endpoint for the multi-select menu.
    state.endpoint = "https://s3.us-east-1.amazonaws.com";

    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file-a.txt");
    mockCanPreview.mockReturnValue(true);
    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 12,
        clientY: 14,
      }),
    );
    const singleItems = mockShowContextMenu.mock.calls.at(-1)?.[2] as Array<{
      label?: string;
      action?: string;
    }>;
    expect(singleItems.some((item) => item.label === "Preview")).toBe(true);

    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file-a.txt");
    state.selectedKeys.add("docs/file-b.txt");
    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 18,
        clientY: 19,
      }),
    );
    const multiItems = mockShowContextMenu.mock.calls.at(-1)?.[2] as Array<{
      label?: string;
      action?: string;
    }>;
    expect(
      multiItems.some((item) => item.label === "Properties (2 items)"),
    ).toBe(true);
    expect(multiItems.some((item) => item.label === "Download 2 files")).toBe(
      true,
    );
    expect(multiItems.some((item) => item.label === "Copy 2 keys")).toBe(true);
    expect(multiItems.some((item) => item.label === "Copy URLs")).toBe(true);
    expect(multiItems.some((item) => item.label === "Copy 2 ARNs")).toBe(true);
  });

  it("opens copy/move dialog and performs copy and move operations", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    // Move is gated on the connect result; the mocked connect does not
    // report it, so model a provider that supports conditional delete.
    state.conditionalDeleteSupported = true;
    state.buckets = [
      { name: "bucket-a", creation_date: "" },
      { name: "bucket-b", creation_date: "" },
    ];

    const tbody = document.getElementById(
      "object-tbody",
    ) as HTMLTableSectionElement;
    tbody.innerHTML = `
      <tr class="object-row" data-key="docs/file.txt" tabindex="0">
        <td class="col-name">file.txt</td>
      </tr>
    `;
    const fileRow = tbody.querySelector(".object-row") as HTMLElement;
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    mockCanPreview.mockReturnValue(false);

    // Open dialog via context menu action
    fileRow.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 20,
      }),
    );
    const onAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    onAction?.("copy-move");
    await flushMicrotasks();

    const overlay = document.getElementById(
      "copy-move-overlay",
    ) as HTMLDivElement;
    expect(overlay.classList.contains("active")).toBe(true);

    // The destination no longer pre-fills the source key (it would conflict
    // with itself); the default is a non-conflicting copy name.
    const pathInput = document.getElementById(
      "copy-move-path",
    ) as HTMLInputElement;
    expect(pathInput.value).toBe("docs/file copy.txt");

    // Test Copy button
    pathInput.value = "archive/file.txt";
    const bucketSelect = document.getElementById(
      "copy-move-bucket",
    ) as HTMLSelectElement;
    bucketSelect.value = "bucket-b";

    const copyBtn = document.getElementById(
      "copy-move-copy-btn",
    ) as HTMLButtonElement;
    copyBtn.click();
    await flushMicrotasks(6);

    expect(mockInvoke).toHaveBeenCalledWith("object_exists", {
      bucket: "bucket-b",
      key: "archive/file.txt",
      connectionId: "test-connection",
    });
    expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
      [
        {
          operation: "copy",
          sourceBucket: "bucket-a",
          fileName: "file.txt",
          sourceKey: "docs/file.txt",
          destinationBucket: "bucket-b",
          destinationKey: "archive/file.txt",
          conflictResolution: "ask",
          overwrite: false,
        },
      ],
      expect.objectContaining({
        bucket: "bucket-a",
        connectionId: "test-connection",
        connectionIdentity: "test-identity",
      }),
    );
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "delete_objects",
      expect.objectContaining({ keys: ["docs/file.txt"] }),
    );

    // Re-open for move test
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    fileRow.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 20,
      }),
    );
    const onAction2 = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    onAction2?.("copy-move");
    await flushMicrotasks();

    const pathInput2 = document.getElementById(
      "copy-move-path",
    ) as HTMLInputElement;
    pathInput2.value = "moved/file.txt";
    const bucketSelect2 = document.getElementById(
      "copy-move-bucket",
    ) as HTMLSelectElement;
    bucketSelect2.value = "bucket-a";

    const moveBtn = document.getElementById(
      "copy-move-move-btn",
    ) as HTMLButtonElement;
    moveBtn.click();
    await flushMicrotasks(6);

    expect(mockInvoke).toHaveBeenCalledWith("object_exists", {
      bucket: "bucket-a",
      key: "moved/file.txt",
      connectionId: "test-connection",
    });
    expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
      [
        {
          operation: "move",
          sourceBucket: "bucket-a",
          fileName: "file.txt",
          sourceKey: "docs/file.txt",
          destinationBucket: "bucket-a",
          destinationKey: "moved/file.txt",
          conflictResolution: "ask",
          overwrite: false,
        },
      ],
      expect.objectContaining({
        bucket: "bucket-a",
        connectionId: "test-connection",
        connectionIdentity: "test-identity",
      }),
    );
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "copy_object_to",
      expect.anything(),
    );

    // Cancel should close without action
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    fileRow.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 10,
        clientY: 20,
      }),
    );
    const onAction3 = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    onAction3?.("copy-move");
    await flushMicrotasks();
    expect(overlay.classList.contains("active")).toBe(true);
    (document.getElementById("copy-move-cancel") as HTMLButtonElement).click();
    expect(overlay.classList.contains("active")).toBe(false);
  });

  it("covers validation and guard paths for connect/bookmark/upload/create", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    (document.getElementById("conn-endpoint") as HTMLInputElement).value = "";
    (document.getElementById("conn-access-key") as HTMLInputElement).value = "";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value = "";
    (document.getElementById("connect-btn") as HTMLButtonElement).click();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("required");

    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "ftp://not-http";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "ak";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "sk";
    (document.getElementById("connect-btn") as HTMLButtonElement).click();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("http:// or https://");

    (document.getElementById("conn-endpoint") as HTMLInputElement).value = "";
    (document.getElementById("conn-access-key") as HTMLInputElement).value = "";
    (document.getElementById("bookmark-save-btn") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Fill in endpoint");

    state.connected = false;
    state.currentBucket = "";
    // The upload button opens its menu even while disconnected; the guard
    // lives on the menu actions.
    (document.getElementById("btn-upload") as HTMLButtonElement).click();
    const disconnectedUploadAction = mockShowContextMenu.mock.calls.at(
      -1,
    )?.[3] as ((action: string) => void) | undefined;
    disconnectedUploadAction?.("upload-files");
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Connect to a bucket first.");
    disconnectedUploadAction?.("upload-folder");
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Connect to a bucket first.");
    (document.getElementById("btn-new-folder") as HTMLButtonElement).click();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Connect to a bucket first.");

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "";
    mockShowPrompt
      .mockResolvedValueOnce("   ")
      .mockResolvedValueOnce("bad/name");
    (document.getElementById("btn-new-folder") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("cannot be empty");
    (document.getElementById("btn-new-folder") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("cannot contain");
  });

  it("covers bucket/object context menus, sidebar controls, and drag-drop paths", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";

    const bucketList = document.getElementById(
      "bucket-list",
    ) as HTMLUListElement;
    bucketList.innerHTML =
      '<li><button class="list__item-btn" data-bucket="bucket-a">bucket-a</button></li>';
    const bucketBtn = bucketList.querySelector(
      ".list__item-btn",
    ) as HTMLButtonElement;
    bucketBtn.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 20,
        clientY: 30,
      }),
    );
    let ctx = mockShowContextMenu.mock.calls.at(-1);
    let onBucketAction = ctx?.[3] as ((action: string) => void) | undefined;
    if (onBucketAction) {
      onBucketAction("copy-bucket-name");
      onBucketAction("copy-bucket-arn");
      onBucketAction("refresh-buckets");
      onBucketAction("open-bucket");
      await flushMicrotasks();
    }
    expect(clipboardWriteText).toHaveBeenCalledWith("bucket-a");
    expect(clipboardWriteText).toHaveBeenCalledWith("arn:aws:s3:::bucket-a");
    expect(mockRefreshBuckets).toHaveBeenCalled();
    expect(mockSelectBucket).toHaveBeenCalledWith("bucket-a");

    const bucketPanel = document.getElementById(
      "bucket-panel",
    ) as HTMLDivElement;
    bucketPanel.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 5,
        clientY: 8,
      }),
    );
    ctx = mockShowContextMenu.mock.calls.at(-1);
    const onPanelAction = ctx?.[3] as (() => void) | undefined;
    if (onPanelAction) {
      onPanelAction();
      await flushMicrotasks();
    }
    expect(mockRefreshBuckets).toHaveBeenCalled();

    const objectPanel = document.getElementById(
      "object-panel",
    ) as HTMLDivElement;
    const breadcrumb = document.getElementById(
      "location-omnibar-browse",
    ) as HTMLElement;
    breadcrumb.innerHTML =
      '<button type="button" class="breadcrumb__segment" data-prefix="docs/ctx/"></button>';
    const breadcrumbSeg = breadcrumb.querySelector(
      ".breadcrumb__segment",
    ) as HTMLButtonElement;
    breadcrumbSeg.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(mockNavigateToFolder).toHaveBeenCalledWith("docs/ctx/");
    const breadcrumbCallCount = mockNavigateToFolder.mock.calls.length;
    breadcrumb.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(mockNavigateToFolder.mock.calls.length).toBe(breadcrumbCallCount);

    const selectAll = document.getElementById("select-all") as HTMLInputElement;
    selectAll.checked = true;
    selectAll.dispatchEvent(new Event("change", { bubbles: true }));
    expect(mockHandleSelectAll).toHaveBeenCalledWith(true);

    const dragOver = new Event("dragover", { bubbles: true, cancelable: true });
    objectPanel.dispatchEvent(dragOver);
    expect(dragOver.defaultPrevented).toBe(true);

    objectPanel.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 11,
        clientY: 12,
      }),
    );
    ctx = mockShowContextMenu.mock.calls.at(-1);
    const onObjectPanelAction = ctx?.[3] as
      ((action: string) => void) | undefined;
    if (onObjectPanelAction) {
      mockShowPrompt.mockResolvedValueOnce("from-context");
      onObjectPanelAction("new-folder");
      onObjectPanelAction("upload-files");
      onObjectPanelAction("upload-folder");
      onObjectPanelAction("refresh");
      await flushMicrotasks(6);
    }
    expect(mockInvoke).toHaveBeenCalledWith("create_folder", {
      bucket: "bucket-a",
      key: "docs/from-context",
      overwrite: false,
      connectionId: "test-connection",
    });
    expect(mockEnqueuePaths).toHaveBeenCalled();
    expect(mockEnqueueFolderEntries).toHaveBeenCalled();
    expect(mockRefreshObjects).toHaveBeenCalledWith("bucket-a", "docs/", {
      supersedePending: false,
    });

    const tbody = document.getElementById(
      "object-tbody",
    ) as HTMLTableSectionElement;
    tbody.innerHTML =
      '<tr class="object-row object-row--folder" data-prefix="docs/ctx/"><td>ctx</td></tr>';
    const folderRow = tbody.querySelector(".object-row--folder") as HTMLElement;
    folderRow.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 15,
        clientY: 16,
      }),
    );
    // ARN actions are AWS-only; this folder flow runs against an AWS endpoint.
    (await import("../state.ts")).state.endpoint =
      "https://s3.us-east-1.amazonaws.com";
    ctx = mockShowContextMenu.mock.calls.at(-1);
    const onFolderAction = ctx?.[3] as ((action: string) => void) | undefined;
    if (onFolderAction) {
      onFolderAction("open-folder");
      onFolderAction("copy-keys");
      onFolderAction("copy-arns");
      await flushMicrotasks();
    }
    expect(mockNavigateToFolder).toHaveBeenCalledWith("docs/ctx/");
    expect(clipboardWriteText).toHaveBeenCalledWith("docs/ctx/");
    expect(clipboardWriteText).toHaveBeenCalledWith(
      "arn:aws:s3:::bucket-a/docs/ctx/",
    );

    const overlay = document.getElementById(
      "drop-zone-overlay",
    ) as HTMLDivElement;
    expect(capturedDragDropHandler).toBeTruthy();
    capturedDragDropHandler!({
      payload: {
        type: "enter",
        paths: ["/tmp/overlay.txt"],
        position: { x: 0, y: 0 },
      },
    });
    expect(overlay.hidden).toBe(false);

    // Escape dismisses the target; the native drop that follows is ignored.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(overlay.hidden).toBe(true);
    const dropsBeforeEscape = mockEnqueueFolderEntries.mock.calls.length;
    capturedDragDropHandler!({
      payload: {
        type: "drop",
        paths: ["/tmp/overlay.txt"],
        position: { x: 0, y: 0 },
      },
    });
    await flushMicrotasks();
    expect(mockEnqueueFolderEntries.mock.calls.length).toBe(dropsBeforeEscape);

    capturedDragDropHandler!({
      payload: {
        type: "enter",
        paths: ["/tmp/overlay.txt"],
        position: { x: 0, y: 0 },
      },
    });
    expect(overlay.hidden).toBe(false);
    capturedDragDropHandler!({
      payload: {
        type: "drop",
        paths: ["/tmp/overlay.txt"],
        position: { x: 0, y: 0 },
      },
    });
    await flushMicrotasks();
    expect(mockEnqueueFolderEntries).toHaveBeenCalled();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Dropped 1 item. Queued 1 file for upload.");
    expect(overlay.hidden).toBe(true);

    capturedDragDropHandler!({
      payload: {
        type: "enter",
        paths: ["/tmp/a.txt"],
        position: { x: 0, y: 0 },
      },
    });
    capturedDragDropHandler!({ payload: { type: "leave" } });
    expect(overlay.hidden).toBe(true);

    state.connected = false;
    state.currentBucket = "";
    capturedDragDropHandler!({
      payload: {
        type: "drop",
        paths: ["/tmp/a.txt"],
        position: { x: 0, y: 0 },
      },
    });
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Connect to a bucket first.");

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    capturedDragDropHandler!({
      payload: {
        type: "drop",
        paths: ["C:\\tmp\\a.txt"],
        position: { x: 0, y: 0 },
      },
    });
    await flushMicrotasks();
    expect(mockEnqueueFolderEntries).toHaveBeenCalled();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Dropped 1 item. Queued 1 file for upload.");

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "list_local_files_recursive") {
        throw new Error("scan failed");
      }
      return undefined;
    });
    capturedDragDropHandler!({
      payload: {
        type: "drop",
        paths: ["C:\\tmp\\a.txt"],
        position: { x: 0, y: 0 },
      },
    });
    await flushMicrotasks();
    // A failed scan is also a failed safety check: nothing is queued.
    expect(mockEnqueuePaths).not.toHaveBeenCalledWith(
      ["C:\\tmp\\a.txt"],
      "docs/",
      expect.anything(),
    );
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Upload not started");

    const sidebar = document.getElementById("bucket-panel") as HTMLElement;
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue({
      width: 220,
      height: 0,
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      toJSON: () => ({}),
    } as DOMRect);

    // The toolbar toggle now collapses the sidebar on desktop; this block
    // exercises the unchanged mobile overlay path.
    setupMatchMedia(true);
    (document.getElementById("sidebar-toggle") as HTMLButtonElement).click();
    expect(
      (
        document.getElementById("main-layout") as HTMLDivElement
      ).classList.contains("main-layout--sidebar-open"),
    ).toBe(true);
    (document.getElementById("sidebar-backdrop") as HTMLButtonElement).click();
    expect(
      (
        document.getElementById("main-layout") as HTMLDivElement
      ).classList.contains("main-layout--sidebar-open"),
    ).toBe(false);
    setupMatchMedia(false);

    const resizer = document.getElementById(
      "sidebar-resizer",
    ) as HTMLDivElement;
    resizer.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, clientX: 100 }),
    );
    document.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, clientX: 140 }),
    );
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    resizer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    resizer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    resizer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
    );
    resizer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true }),
    );
    expect(
      window.localStorage.getItem("s3-sidekick.sidebar.width"),
    ).toBeTruthy();
  });

  it("handles transfer init and bucket interaction failure branches", async () => {
    const { state } = await import("../state.ts");
    mockInitTransferQueueUI.mockRejectedValueOnce(
      new Error("queue init failed"),
    );
    await import("../main.ts");
    await flushMicrotasks(4);
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.stringContaining("Transfer queue events unavailable"),
      "warning",
    );

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "";

    const bucketList = document.getElementById(
      "bucket-list",
    ) as HTMLUListElement;
    bucketList.innerHTML =
      '<li><button class="list__item-btn" data-bucket="bucket-a">bucket-a</button></li>';
    const bucketBtn = bucketList.querySelector(
      ".list__item-btn",
    ) as HTMLButtonElement;

    mockSelectBucket.mockRejectedValueOnce(new Error("open bucket failed"));
    bucketBtn.click();
    await flushMicrotasks(6);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain('Failed to open bucket "bucket-a"');
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.stringContaining('Failed to open bucket "bucket-a"'),
      "error",
    );

    clipboardWriteText.mockRejectedValueOnce(new Error("clipboard blocked"));
    bucketBtn.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 50,
        clientY: 40,
      }),
    );
    const ctx = mockShowContextMenu.mock.calls.at(-1);
    const onBucketAction = ctx?.[3] as ((action: string) => void) | undefined;
    onBucketAction?.("copy-bucket-name");
    await flushMicrotasks(6);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Failed to copy bucket name");
  });

  it("handles sort-trigger clicks and successful bucket open mobile-close path", async () => {
    await import("../main.ts");
    await flushMicrotasks();

    const sortTriggers =
      document.querySelectorAll<HTMLElement>(".sort-trigger");
    expect(sortTriggers.length).toBeGreaterThan(0);
    sortTriggers[0].click();
    expect(mockToggleSort).toHaveBeenCalled();

    setupMatchMedia(true);
    const layout = document.getElementById("main-layout") as HTMLDivElement;
    layout.classList.add("main-layout--sidebar-open");

    const bucketList = document.getElementById(
      "bucket-list",
    ) as HTMLUListElement;
    bucketList.innerHTML =
      '<li><button class="list__item-btn" data-bucket="bucket-mobile">bucket-mobile</button></li>';
    (bucketList.querySelector(".list__item-btn") as HTMLButtonElement).click();
    await flushMicrotasks();

    expect(mockSelectBucket).toHaveBeenCalledWith("bucket-mobile");
    expect(layout.classList.contains("main-layout--sidebar-open")).toBe(false);
  });

  it("queues dropped paths via Tauri events and refreshes after upload completion", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";

    mockTakeDroppedUploadGrants.mockResolvedValue([
      localGrant("/home/user", true),
    ]);
    capturedDragDropHandler!({
      payload: {
        type: "drop",
        paths: ["/home/user/local.txt"],
        position: { x: 0, y: 0 },
      },
    });
    await flushMicrotasks();
    expect(mockTakeDroppedUploadGrants).toHaveBeenCalled();
    expect(mockInvoke).toHaveBeenCalledWith("list_local_files_recursive", {
      rootTokens: ["grant-/home/user"],
    });
    expect(mockEnqueueFolderEntries).toHaveBeenCalled();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Dropped 1 item. Queued 1 file for upload.");

    const transferHandler = mockSetTransferCompleteHandler.mock
      .calls[0]?.[0] as
      ((summary: { hadUpload: boolean }) => Promise<void>) | undefined;
    expect(transferHandler).toBeTruthy();

    await transferHandler?.({ hadUpload: false });
    expect(mockRefreshObjects).not.toHaveBeenCalledWith("bucket-a", "docs/");

    await transferHandler?.({ hadUpload: true });
    expect(mockRefreshObjects).toHaveBeenCalledWith("bucket-a", "docs/", {
      supersedePending: false,
      preserveSelection: true,
    });
    expect(mockPruneStaleSelection).toHaveBeenCalled();
    expect(mockRenderObjectTable).toHaveBeenCalled();
  });

  it("cancels a confirmed delete when the connection changes", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.endpoint = "https://old.example.com";
    state.connectionId = "old-connection";
    state.connectionIdentity = "old-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.selectedKeys.add("docs/file.txt");

    const priorDeleteCalls = mockInvoke.mock.calls.filter(
      ([cmd]) => cmd === "delete_objects",
    ).length;
    mockShowConfirm.mockImplementationOnce(async () => {
      state.endpoint = "https://new.example.com";
      state.connectionId = "new-connection";
      state.connectionIdentity = "new-identity";
      return true;
    });

    await syncBarToSelection();
    (document.getElementById("batch-delete") as HTMLButtonElement).click();
    await flushMicrotasks(6);

    expect(
      mockInvoke.mock.calls.filter(([cmd]) => cmd === "delete_objects").length,
    ).toBe(priorDeleteCalls);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("connection or selection changed");
  });

  it("handles settings/info tab interactions, wrapper button handlers, and unload cleanup", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file-a.txt");
    state.selectedKeys.add("docs/file-b.txt");

    const settingsBookmarks = document.querySelector(
      '[data-settings-tab="bookmarks"]',
    ) as HTMLButtonElement;
    settingsBookmarks.click();
    expect(mockSwitchSettingsTab).toHaveBeenCalledWith("bookmarks");

    const settingsGeneral = document.querySelector(
      '[data-settings-tab="appearance"]',
    ) as HTMLButtonElement;
    settingsGeneral.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(mockSwitchSettingsTab).toHaveBeenCalled();
    settingsGeneral.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    settingsGeneral.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
    );
    settingsGeneral.dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true }),
    );
    const settingsCallCount = mockSwitchSettingsTab.mock.calls.length;
    settingsGeneral.dispatchEvent(
      new KeyboardEvent("keydown", { key: "a", bubbles: true }),
    );
    expect(mockSwitchSettingsTab.mock.calls.length).toBe(settingsCallCount);

    const settingsTabs = document.querySelector(
      ".settings-tabs",
    ) as HTMLElement;
    const straySettingsTab = document.createElement("button");
    straySettingsTab.setAttribute("role", "tab");
    settingsTabs.appendChild(straySettingsTab);
    straySettingsTab.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    expect(mockSwitchSettingsTab.mock.calls.length).toBe(settingsCallCount);

    const infoPermissions = document.querySelector(
      '[data-tab="permissions"]',
    ) as HTMLButtonElement;
    infoPermissions.click();
    expect(mockSwitchTab).toHaveBeenCalledWith("permissions");

    const infoGeneral = document.querySelector(
      '[data-tab="general"]',
    ) as HTMLButtonElement;
    infoGeneral.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(mockSwitchTab).toHaveBeenCalled();
    infoGeneral.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
    );
    infoGeneral.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
    );
    infoGeneral.dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true }),
    );
    const infoCallCount = mockSwitchTab.mock.calls.length;
    infoGeneral.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", bubbles: true }),
    );
    expect(mockSwitchTab.mock.calls.length).toBe(infoCallCount);

    const infoTabs = document.querySelector(".info-tabs") as HTMLElement;
    const strayInfoTab = document.createElement("button");
    strayInfoTab.setAttribute("role", "tab");
    infoTabs.appendChild(strayInfoTab);
    strayInfoTab.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    expect(mockSwitchTab.mock.calls.length).toBe(infoCallCount);

    (document.getElementById("batch-copy-urls") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(mockInvoke).toHaveBeenCalledWith("build_object_url", {
      bucket: "bucket-a",
      key: "docs/file-a.txt",
      connectionId: "test-connection",
    });
    expect(clipboardWriteText).toHaveBeenCalled();

    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file-a.txt");
    (document.getElementById("batch-download") as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(mockEnqueueDownloads).toHaveBeenCalled();
    });

    await syncBarToSelection();
    (document.getElementById("batch-delete") as HTMLButtonElement).click();
    await flushMicrotasks(4);
    expect(mockInvoke).toHaveBeenCalledWith(
      "delete_objects",
      expect.objectContaining({ bucket: "bucket-a" }),
    );

    (document.getElementById("batch-deselect") as HTMLButtonElement).click();
    expect(mockClearSelection).toHaveBeenCalled();

    mockGetActiveTab.mockReturnValueOnce("activity");
    (document.getElementById("drawer-clear") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(mockShowConfirm).toHaveBeenCalledWith(
      "Clear activity log?",
      expect.any(String),
      expect.objectContaining({ okLabel: "Clear", cancelLabel: "Keep" }),
    );
    expect(mockClearActivityLog).toHaveBeenCalled();
    mockGetActiveTab.mockReturnValueOnce("transfers");
    (document.getElementById("drawer-clear") as HTMLButtonElement).click();
    expect(mockClearCompletedTransfers).toHaveBeenCalled();

    state.connected = false;
    (
      document.getElementById("security-disable-btn") as HTMLButtonElement
    ).click();
    (
      document.getElementById("security-change-password") as HTMLButtonElement
    ).click();
    (document.getElementById("security-lock-btn") as HTMLButtonElement).click();
    (
      document.getElementById("security-lock-timeout") as HTMLSelectElement
    ).dispatchEvent(new Event("change", { bubbles: true }));
    (document.getElementById("biometric-toggle") as HTMLButtonElement).click();
    expect(mockHandleSecurityToggle).toHaveBeenCalled();
    expect(mockHandleSecurityChangePassword).toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(mockHandleLockNow).toHaveBeenCalled();
    });
    expect(mockHandleLockTimeoutChange).toHaveBeenCalled();
    expect(mockHandleBiometricToggle).toHaveBeenCalled();

    document
      .getElementById("nav-back")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    document
      .getElementById("nav-forward")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(mockNavigateBack).toHaveBeenCalled();
    expect(mockNavigateForward).toHaveBeenCalled();

    const app = document.getElementById("app") as HTMLElement & {
      inert?: boolean;
    };
    Object.defineProperty(app, "inert", {
      value: false,
      writable: true,
      configurable: true,
    });
    const winControls = document.getElementById(
      "titlebar-win-controls",
    ) as HTMLElement & { inert?: boolean };
    Object.defineProperty(winControls, "inert", {
      value: false,
      writable: true,
      configurable: true,
    });
    (document.getElementById("settings-btn") as HTMLButtonElement).focus();
    const settingsOverlay = document.getElementById(
      "settings-overlay",
    ) as HTMLDivElement;
    settingsOverlay.classList.add("active");
    await flushMicrotasks(4);
    expect(document.body.classList.contains("modal-open")).toBe(true);
    expect(mockHideContextMenu).toHaveBeenCalled();
    expect(app.getAttribute("aria-hidden")).toBeNull();
    expect(winControls.inert).toBe(false);
    expect(winControls.closest("[inert]")).toBeNull();

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }),
    );
    settingsOverlay.classList.remove("active");
    await flushMicrotasks(4);
    expect(document.body.classList.contains("modal-open")).toBe(false);

    const filterInput = document.getElementById(
      "filter-input",
    ) as HTMLInputElement;
    filterInput.value = "cleanup";
    filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    window.dispatchEvent(new Event("beforeunload"));
    await flushMicrotasks();
    expect(mockDisposeTransferQueueUI).toHaveBeenCalled();
  });

  it("executes registered command actions and availability predicates", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    const commands = mockRegisterCommands.mock.calls[0]?.[0] as
      | Array<{
          id: string;
          action: () => void;
          available?: () => boolean;
        }>
      | undefined;
    expect(commands).toBeTruthy();
    const getCommand = (id: string) => {
      const found = commands?.find((command) => command.id === id);
      expect(found).toBeTruthy();
      return found!;
    };

    state.connected = false;
    state.currentPrefix = "";
    state.selectedKeys.clear();
    expect(getCommand("upload-files").available?.()).toBe(false);
    expect(getCommand("upload-folder").available?.()).toBe(false);
    expect(getCommand("create-folder").available?.()).toBe(false);
    expect(getCommand("refresh").available?.()).toBe(false);
    expect(getCommand("download").available?.()).toBe(false);
    expect(getCommand("delete").available?.()).toBe(false);
    expect(getCommand("select-all").available?.()).toBe(false);
    expect(getCommand("deselect-all").available?.()).toBe(false);
    expect(getCommand("filter").available?.()).toBe(false);
    expect(getCommand("go-up").available?.()).toBe(false);

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file-a.txt");
    state.selectedKeys.add("docs/file-b.txt");
    mockGetSelectableKeys.mockReturnValue([
      "docs/file-a.txt",
      "docs/file-b.txt",
    ]);
    expect(getCommand("upload-files").available?.()).toBe(true);
    expect(getCommand("upload-folder").available?.()).toBe(true);
    expect(getCommand("create-folder").available?.()).toBe(true);
    expect(getCommand("refresh").available?.()).toBe(true);
    expect(getCommand("download").available?.()).toBe(true);
    expect(getCommand("delete").available?.()).toBe(true);
    expect(getCommand("select-all").available?.()).toBe(true);
    expect(getCommand("deselect-all").available?.()).toBe(true);
    expect(getCommand("filter").available?.()).toBe(true);
    expect(getCommand("go-up").available?.()).toBe(true);
    state.selectedKeys.clear();
    expect(getCommand("deselect-all").available?.()).toBe(false);
    state.selectedKeys.add("docs/file-a.txt");
    state.selectedKeys.add("docs/file-b.txt");

    const filterInput = document.getElementById(
      "filter-input",
    ) as HTMLInputElement;
    const focusSpy = vi
      .spyOn(filterInput, "focus")
      .mockImplementation(() => undefined);
    mockShowPrompt.mockResolvedValueOnce("cmd-folder");

    getCommand("upload-files").action();
    getCommand("upload-folder").action();
    getCommand("create-folder").action();
    getCommand("refresh").action();
    getCommand("download").action();
    getCommand("delete").action();
    getCommand("select-all").action();
    getCommand("deselect-all").action();
    getCommand("filter").action();
    getCommand("activity").action();
    getCommand("settings").action();
    getCommand("go-up").action();
    await flushMicrotasks(10);

    expect(mockEnqueuePaths).toHaveBeenCalled();
    expect(mockEnqueueFolderEntries).toHaveBeenCalled();
    expect(mockInvoke).toHaveBeenCalledWith("create_folder", {
      bucket: "bucket-a",
      key: "docs/cmd-folder",
      overwrite: false,
      connectionId: "test-connection",
    });
    expect(mockRefreshObjects).toHaveBeenCalledWith("bucket-a", "docs/", {
      supersedePending: false,
    });
    expect(mockInvoke).toHaveBeenCalledWith(
      "delete_objects",
      expect.objectContaining({ bucket: "bucket-a" }),
    );
    expect(mockHandleSelectAll).toHaveBeenCalledWith(true);
    expect(mockClearSelection).toHaveBeenCalled();
    expect(focusSpy).toHaveBeenCalled();
    expect(mockToggleActivityLog).toHaveBeenCalled();
    expect(mockOpenSettingsModal).toHaveBeenCalled();
    expect(mockNavigateUp).toHaveBeenCalled();
  });

  it("covers additional action guard and error branches", async () => {
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";

    const tbody = document.getElementById(
      "object-tbody",
    ) as HTMLTableSectionElement;
    tbody.innerHTML = `
      <tr class="object-row" data-key="docs/file.txt" tabindex="0">
        <td class="col-name">file.txt</td>
      </tr>
    `;
    const row = tbody.querySelector(".object-row") as HTMLElement;

    const baseInvoke = mockInvoke.getMockImplementation();
    let failDelete = false;
    let failRename = false;
    let failCreateFolder = false;
    let failPresigned = false;
    let listMode: "normal" | "empty" | "throw" = "normal";
    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "delete_objects" && failDelete) {
        return {
          deleted: 1,
          failed: 1,
          incomplete: false,
          errors: ["docs/other.txt: access denied"],
        };
      }
      if (cmd === "rename_object" && failRename) {
        throw new Error("rename failed");
      }
      if (cmd === "object_exists") return false;
      if (cmd === "create_folder" && failCreateFolder) {
        throw new Error("create folder failed");
      }
      if (cmd === "generate_presigned_url" && failPresigned) {
        throw new Error("presigned failed");
      }
      if (cmd === "list_local_files_recursive") {
        if (listMode === "throw") throw new Error("scan failed");
        if (listMode === "empty") {
          return { entries: [], warnings: [], warning_count: 0 };
        }
      }
      if (baseInvoke) return baseInvoke(cmd, payload);
      return undefined;
    });

    mockRefreshBuckets.mockImplementationOnce(async () => {
      state.buckets = [{ name: "first-bucket", creation_date: "" }];
    });
    mockReadLastBucket.mockReturnValueOnce("first-bucket");
    mockSaveConnection.mockRejectedValueOnce(new Error("save creds failed"));
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://service.example.com";
    (document.getElementById("conn-region") as HTMLInputElement).value =
      "us-east-1";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "ak";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "sk";
    (document.getElementById("connect-btn") as HTMLButtonElement).click();
    await flushMicrotasks(6);
    expect(mockSelectBucket).toHaveBeenCalledWith(
      "first-bucket",
      expect.objectContaining({ internalRestore: true }),
    );
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("credentials not saved");

    mockConnect.mockRejectedValueOnce(new Error("connect failed"));
    (document.getElementById("connect-btn") as HTMLButtonElement).click();
    await flushMicrotasks(4);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Connection failed");

    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://alpha.example.com/path";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "ak";
    // Saving prompts for a name first; the prompt answer is the saved name.
    mockShowPrompt.mockResolvedValueOnce("alpha");
    mockAddBookmark.mockResolvedValueOnce(true);
    (document.getElementById("bookmark-save-btn") as HTMLButtonElement).click();
    await flushMicrotasks(6);
    expect(mockAddBookmark).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "alpha" }),
    );

    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "not-a-url:9000/path";
    mockShowPrompt.mockResolvedValueOnce("beta");
    mockAddBookmark.mockResolvedValueOnce(false);
    (document.getElementById("bookmark-save-btn") as HTMLButtonElement).click();
    await flushMicrotasks(6);
    // An already-saved endpoint is reported as a toast, not the status line.
    expect(document.getElementById("toast-region")?.textContent).toContain(
      '"beta" is already saved.',
    );

    // A failed save is reported on the connection form, not the status line.
    mockShowPrompt.mockResolvedValueOnce("gamma");
    mockAddBookmark.mockRejectedValueOnce(new Error("bookmark failed"));
    (document.getElementById("bookmark-save-btn") as HTMLButtonElement).click();
    await flushMicrotasks(6);
    expect(
      (document.getElementById("conn-form-error") as HTMLParagraphElement)
        .textContent,
    ).toContain("Could not save the connection");

    state.selectedKeys.clear();
    const saveBeforeNoSelection = mockPickDownloadFile.mock.calls.length;
    (document.getElementById("batch-download") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(mockPickDownloadFile.mock.calls.length).toBe(saveBeforeNoSelection);

    state.selectedKeys.add("docs/file.txt");
    mockPickDownloadFile.mockResolvedValueOnce(null);
    const enqueueBeforeSingleNull = mockEnqueueDownloads.mock.calls.length;
    (document.getElementById("batch-download") as HTMLButtonElement).click();
    await flushMicrotasks(4);
    expect(mockEnqueueDownloads.mock.calls.length).toBe(
      enqueueBeforeSingleNull,
    );

    state.selectedKeys.add("other/file.txt");
    mockPickDownloadDirectory.mockResolvedValueOnce(
      localGrant("C:\\tmp\\downloads", true),
    );
    (document.getElementById("batch-download") as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(mockEnqueueDownloads.mock.calls.length).toBeGreaterThan(
        enqueueBeforeSingleNull,
      );
    });
    const uniqueEntries = mockEnqueueDownloads.mock.calls.at(-1)?.[0] as Array<{
      destination: string;
    }>;
    expect(uniqueEntries.length).toBe(2);
    expect(
      uniqueEntries.some((entry) => entry.destination.endsWith("\\file.txt")),
    ).toBe(true);
    expect(
      uniqueEntries.some((entry) =>
        entry.destination.endsWith("\\file (2).txt"),
      ),
    ).toBe(true);

    state.selectedKeys.clear();
    const clipBeforeNoSelection = clipboardWriteText.mock.calls.length;
    (document.getElementById("batch-copy-urls") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(clipboardWriteText.mock.calls.length).toBe(clipBeforeNoSelection);

    state.selectedKeys.add("docs/file.txt");
    state.selectedKeys.add("other/file.txt");
    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 30,
        clientY: 31,
      }),
    );
    let onAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    // Share link only applies to a single file; nothing opens for a
    // multi-selection.
    onAction?.("share-link");
    await flushMicrotasks(3);
    expect(document.getElementById("share-link-overlay")).toBeNull();

    clipboardWriteText.mockRejectedValueOnce(new Error("clipboard blocked"));
    (document.getElementById("batch-copy-urls") as HTMLButtonElement).click();
    await flushMicrotasks(6);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Failed to copy URL");

    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    state.currentSettings.presignedUrlExpiration = 300;
    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 32,
        clientY: 33,
      }),
    );
    onAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    onAction?.("share-link");
    (document.getElementById("share-link-expiry") as HTMLSelectElement).value =
      "300";
    (document.getElementById("share-link-copy") as HTMLButtonElement).click();
    await flushMicrotasks(4);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("5 minutes");
    expect(document.getElementById("share-link-overlay")).toBeNull();

    state.currentSettings.presignedUrlExpiration = 604800;
    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 34,
        clientY: 35,
      }),
    );
    onAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    onAction?.("share-link");
    (document.getElementById("share-link-expiry") as HTMLSelectElement).value =
      "604800";
    (document.getElementById("share-link-copy") as HTMLButtonElement).click();
    await flushMicrotasks(4);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("7 days");

    failPresigned = true;
    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 36,
        clientY: 37,
      }),
    );
    onAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    onAction?.("share-link");
    (document.getElementById("share-link-copy") as HTMLButtonElement).click();
    await flushMicrotasks(4);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Failed to create share link");
    failPresigned = false;

    const renameInvokeCount = mockInvoke.mock.calls.filter(
      ([cmd]) => cmd === "rename_object",
    ).length;
    mockShowPrompt.mockResolvedValueOnce("file.txt");
    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 38,
        clientY: 39,
      }),
    );
    onAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    onAction?.("rename");
    await flushMicrotasks(4);
    expect(
      mockInvoke.mock.calls.filter(([cmd]) => cmd === "rename_object").length,
    ).toBe(renameInvokeCount);

    failRename = true;
    mockShowPrompt.mockResolvedValueOnce("renamed-file.txt");
    row.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 40,
        clientY: 41,
      }),
    );
    onAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    onAction?.("rename");
    await flushMicrotasks(10);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Rename failed");
    failRename = false;

    state.selectedKeys.clear();
    state.selectedPrefixes.add("docs/folder/");
    mockShowConfirm.mockResolvedValueOnce(false);
    await syncBarToSelection();
    (document.getElementById("batch-delete") as HTMLButtonElement).click();
    await flushMicrotasks(4);
    expect(mockShowConfirm).toHaveBeenCalledWith(
      "Delete",
      expect.stringContaining("folder"),
      expect.objectContaining({ okDanger: true }),
    );

    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    const deleteCountBeforeConfirmCancel = mockInvoke.mock.calls.filter(
      ([cmd]) => cmd === "delete_objects",
    ).length;
    mockShowConfirm.mockResolvedValueOnce(false);
    await syncBarToSelection();
    (document.getElementById("batch-delete") as HTMLButtonElement).click();
    await flushMicrotasks(4);
    expect(
      mockInvoke.mock.calls.filter(([cmd]) => cmd === "delete_objects").length,
    ).toBe(deleteCountBeforeConfirmCancel);

    failDelete = true;
    mockShowConfirm.mockResolvedValueOnce(true);
    await syncBarToSelection();
    (document.getElementById("batch-delete") as HTMLButtonElement).click();
    await flushMicrotasks(6);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Delete failed");
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("deleted 1 item");
    failDelete = false;

    mockShowPrompt.mockResolvedValueOnce(null);
    (document.getElementById("btn-new-folder") as HTMLButtonElement).click();
    await flushMicrotasks();
    failCreateFolder = true;
    mockShowPrompt.mockResolvedValueOnce("will-fail");
    (document.getElementById("btn-new-folder") as HTMLButtonElement).click();
    await flushMicrotasks(10);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Failed to create folder");
    failCreateFolder = false;

    mockPickUploadFiles.mockResolvedValueOnce([]);
    (document.getElementById("btn-upload") as HTMLButtonElement).click();
    const uploadMenuErrorAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    uploadMenuErrorAction?.("upload-files");
    await flushMicrotasks();
    mockPickUploadFolder.mockResolvedValueOnce([]);
    uploadMenuErrorAction?.("upload-folder");
    await flushMicrotasks();
    mockPickUploadFolder.mockResolvedValueOnce([
      { ...localGrant("C:\\tmp\\folder", true), token: "" },
    ]);
    uploadMenuErrorAction?.("upload-folder");
    await flushMicrotasks();
    listMode = "empty";
    mockPickUploadFolder.mockResolvedValueOnce([
      localGrant("C:\\tmp\\folder", true),
    ]);
    uploadMenuErrorAction?.("upload-folder");
    await flushMicrotasks(6);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("contain no files");
    listMode = "throw";
    mockPickUploadFolder.mockResolvedValueOnce([
      localGrant("C:\\tmp\\folder", true),
    ]);
    uploadMenuErrorAction?.("upload-folder");
    await flushMicrotasks(6);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Folder upload failed");
  });

  it("rename binds connection snapshot and preserves create-only overwrite intent", async () => {
    const { state } = await import("../state.ts");
    const { handleRename } = await import("../app-objects.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");

    mockShowPrompt.mockResolvedValueOnce("renamed-only.txt");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return false;
      if (cmd === "rename_object") return undefined;
      return undefined;
    });

    await handleRename();
    await flushMicrotasks();

    expect(mockInvoke).toHaveBeenCalledWith("rename_object", {
      bucket: "bucket-a",
      oldKey: "docs/file.txt",
      newKey: "docs/renamed-only.txt",
      overwrite: false,
      connectionId: "test-connection",
    });

    mockInvoke.mockClear();
    let snapshotChecks = 0;
    mockConnectionSnapshotChanged.mockImplementation(() => {
      snapshotChecks += 1;
      return snapshotChecks >= 2;
    });
    mockShowPrompt.mockResolvedValueOnce("renamed-after-switch.txt");
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    await handleRename();
    await flushMicrotasks();
    expect(mockInvoke.mock.calls.some(([cmd]) => cmd === "rename_object")).toBe(
      false,
    );
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("location changed");

    mockInvoke.mockClear();
    mockConnectionSnapshotChanged.mockImplementation(
      (snap: ConnectionSnapshot) =>
        !state.connected ||
        state.connectionId !== snap.connectionId ||
        state.connectionIdentity !== snap.connectionIdentity ||
        state.endpoint !== snap.endpoint ||
        state.currentBucket !== snap.bucket ||
        state.currentPrefix !== snap.prefix,
    );
    state.currentSettings.conflictPolicy = "replace";
    mockShowPrompt.mockResolvedValueOnce("replaced.txt");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return true;
      if (cmd === "rename_object") return undefined;
      return undefined;
    });
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    await handleRename();
    await flushMicrotasks();
    expect(mockInvoke).toHaveBeenCalledWith("rename_object", {
      bucket: "bucket-a",
      oldKey: "docs/file.txt",
      newKey: "docs/replaced.txt",
      overwrite: true,
      connectionId: "test-connection",
    });
    state.currentSettings.conflictPolicy = "ask";
  });

  it("folder rename requires consent when create-only copy cannot be enforced", async () => {
    const { state } = await import("../state.ts");
    const { handleRename } = await import("../app-objects.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.createOnlyCapabilities = {
      put_object: false,
      complete_multipart: false,
      copy_object: false,
    };
    state.selectedKeys.clear();
    state.selectedPrefixes.add("docs/folder/");

    mockShowPrompt.mockResolvedValueOnce("renamed-folder");
    mockShowConfirm.mockResolvedValueOnce(false);
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "list_objects") return { objects: [], prefixes: [] };
      return undefined;
    });

    await handleRename();
    await flushMicrotasks();

    expect(mockShowConfirm).toHaveBeenCalledWith(
      "Unconditional write",
      expect.stringContaining("cannot enforce create-only writes"),
      expect.anything(),
    );
    expect(mockInvoke.mock.calls.some(([cmd]) => cmd === "rename_prefix")).toBe(
      false,
    );
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("unconditional write was not authorized");
  });

  it("reports connection change instead of skip when reconnect happens during rename probe", async () => {
    const { state } = await import("../state.ts");
    const { handleRename } = await import("../app-objects.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.currentSettings.conflictPolicy = "skip";
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");

    let probeFinished = false;
    mockConnectionSnapshotChanged.mockImplementation(() => probeFinished);
    mockShowPrompt.mockResolvedValueOnce("other-name.txt");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") {
        probeFinished = true;
        return true;
      }
      return undefined;
    });

    await handleRename();
    await flushMicrotasks();

    expect(mockInvoke.mock.calls.some(([cmd]) => cmd === "rename_object")).toBe(
      false,
    );
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("location changed");
    state.currentSettings.conflictPolicy = "ask";
  });

  it("dot-segment object keys normalize away in browser URL paths", () => {
    const url = new URL("https://example.com/bucket/data/%2E%2E/odd.txt");
    expect(url.pathname).toBe("/bucket/odd.txt");
  });

  it("covers additional table, context-menu, and layout guard branches", async () => {
    const { state } = await import("../state.ts");
    setupMatchMedia(true);
    await import("../main.ts");
    await flushMicrotasks();

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";

    const bucketList = document.getElementById(
      "bucket-list",
    ) as HTMLUListElement;
    const bucketClickCalls = mockSelectBucket.mock.calls.length;
    bucketList.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(mockSelectBucket.mock.calls.length).toBe(bucketClickCalls);

    const bucketPanel = document.getElementById(
      "bucket-panel",
    ) as HTMLDivElement;
    bucketPanel.innerHTML =
      '<button class="list__item-btn" data-bucket="bucket-ctx">bucket-ctx</button>';
    state.connected = false;
    const ctxBeforeDisconnected = mockShowContextMenu.mock.calls.length;
    (
      bucketPanel.querySelector(".list__item-btn") as HTMLButtonElement
    ).dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 12,
        clientY: 13,
      }),
    );
    expect(mockShowContextMenu.mock.calls.length).toBe(ctxBeforeDisconnected);

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    mockSelectBucket.mockRejectedValueOnce(new Error("ctx open failed"));
    (
      bucketPanel.querySelector(".list__item-btn") as HTMLButtonElement
    ).dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 14,
        clientY: 15,
      }),
    );
    let onBucketAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    onBucketAction?.("open-bucket");
    await flushMicrotasks(6);
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain('Failed to open bucket "bucket-ctx"');

    const tbody = document.getElementById(
      "object-tbody",
    ) as HTMLTableSectionElement;
    tbody.innerHTML = "";
    tbody.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    tbody.innerHTML = `
      <tr class="object-row object-row--folder" data-prefix="docs/folder/" tabindex="0">
        <td class="col-name">folder</td>
      </tr>
      <tr class="object-row" tabindex="0">
        <td class="col-check"><input class="row-check" type="checkbox" /></td>
        <td class="col-name">missing-key</td>
      </tr>
    `;
    const folderRow = tbody.querySelector(".object-row--folder") as HTMLElement;
    const keylessRow = tbody.querySelectorAll<HTMLElement>(".object-row")[1];
    const rowCheck = keylessRow.querySelector(".row-check") as HTMLInputElement;

    const rowClickCalls = mockHandleRowClick.mock.calls.length;
    rowCheck.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(mockHandleRowClick.mock.calls.length).toBe(rowClickCalls);

    tbody.dispatchEvent(new Event("change", { bubbles: true }));
    const detachedCheck = document.createElement("input");
    detachedCheck.className = "row-check";
    detachedCheck.dispatchEvent(new Event("change", { bubbles: true }));
    keylessRow.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true }),
    );
    keylessRow.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    tbody.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true }),
    );
    rowCheck.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true }),
    );
    tbody.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    keylessRow.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));

    state.selectedKeys.clear();
    state.selectedPrefixes.add("docs/folder/");
    state.selectedPrefixes.add("docs/other/");
    const menuBeforeMultiFolder = mockShowContextMenu.mock.calls.length;
    folderRow.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 16,
        clientY: 17,
      }),
    );
    expect(mockShowContextMenu.mock.calls.length).toBe(
      menuBeforeMultiFolder + 1,
    );
    const multiFolderMenu = mockShowContextMenu.mock.calls.at(-1)?.[2] as
      { label: string }[] | undefined;
    expect(
      multiFolderMenu?.some((item) => item.label.includes("Properties")),
    ).toBe(true);

    tbody.innerHTML = `
      <tr class="object-row" data-key="docs/preview.txt" tabindex="0">
        <td class="col-name">preview.txt</td>
      </tr>
    `;
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/preview.txt");
    const previewRow = tbody.querySelector(".object-row") as HTMLElement;
    previewRow.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 18,
        clientY: 19,
      }),
    );
    const onObjectAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    onObjectAction?.("preview");
    await flushMicrotasks();
    expect(mockOpenPreview).toHaveBeenCalledWith("docs/preview.txt");

    const resizer = document.getElementById(
      "sidebar-resizer",
    ) as HTMLDivElement;
    resizer.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        clientX: 80,
      }),
    );
    resizer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    setupMatchMedia(false);
    resizer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "a", bubbles: true }),
    );

    const layout = document.getElementById("main-layout");
    const backdrop = document.getElementById("sidebar-backdrop");
    layout?.remove();
    backdrop?.remove();
    window.dispatchEvent(new Event("resize"));
    (
      document.getElementById("sidebar-toggle") as HTMLButtonElement | null
    )?.click();
  });

  it("covers additional support prompt early-return branches", async () => {
    vi.useFakeTimers();
    mockIsSupportPromptDismissed.mockReturnValue(true);
    await import("../main.ts");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1600);
    expect(
      (document.getElementById("support-overlay") as HTMLDivElement).hidden,
    ).toBe(true);
    vi.useRealTimers();

    vi.resetModules();
    mountIndexFixture();
    setupMatchMedia(false);
    vi.useFakeTimers();
    mockIncrementLaunchCount.mockResolvedValue(2);
    mockIsSupportPromptDismissed.mockReturnValue(false);
    await import("../main.ts");
    await flushMicrotasks();
    const supportOverlay = document.getElementById("support-overlay");
    supportOverlay?.querySelector("#support-yes")?.remove();
    await vi.advanceTimersByTimeAsync(1600);
    expect(
      (document.getElementById("support-overlay") as HTMLDivElement).hidden,
    ).toBe(true);
    vi.useRealTimers();

    vi.resetModules();
    mountIndexFixture();
    setupMatchMedia(false);
    vi.useFakeTimers();
    mockIncrementLaunchCount.mockResolvedValue(2);
    mockIsSupportPromptDismissed.mockReturnValue(false);
    await import("../main.ts");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1600);
    const overlay = document.getElementById(
      "support-overlay",
    ) as HTMLDivElement;
    expect(overlay.hidden).toBe(false);
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(overlay.hidden).toBe(false);
    vi.useRealTimers();
  });

  it("handles support prompt dismiss flows and persistence failures", async () => {
    vi.useFakeTimers();
    mockIncrementLaunchCount.mockResolvedValue(2);
    mockMarkSupportPromptDismissed.mockRejectedValueOnce(
      new Error("persist failed"),
    );
    await import("../main.ts");
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1600);
    const overlay = document.getElementById(
      "support-overlay",
    ) as HTMLDivElement;
    const noBtn = document.getElementById("support-no") as HTMLButtonElement;
    expect(overlay.hidden).toBe(false);

    noBtn.click();
    await flushMicrotasks(4);
    expect(overlay.hidden).toBe(true);
    expect(mockLogActivity).toHaveBeenCalledWith(
      "Failed to save support prompt preference.",
      "warning",
    );

    vi.useRealTimers();
  });

  it("suppresses support prompt when a dialog is active", async () => {
    vi.useFakeTimers();
    mockIncrementLaunchCount.mockResolvedValue(2);
    mockIsDialogActive.mockReturnValue(true);
    await import("../main.ts");
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1600);
    const overlay = document.getElementById(
      "support-overlay",
    ) as HTMLDivElement;
    expect(overlay.hidden).toBe(true);
    expect(mockMarkSupportPromptDismissed).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("opens support URL when support prompt confirm is clicked", async () => {
    vi.useFakeTimers();
    mockIncrementLaunchCount.mockResolvedValue(2);
    mockMarkSupportPromptDismissed.mockResolvedValue(undefined);
    await import("../main.ts");
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1600);
    const yesBtn = document.getElementById("support-yes") as HTMLButtonElement;
    yesBtn.click();
    await flushMicrotasks(4);
    expect(mockInvoke).toHaveBeenCalledWith("open_external_url", {
      url: "https://rosie.run/support",
    });
    vi.useRealTimers();
  });

  it("opens the support URL from the settings sidebar button", async () => {
    await import("../main.ts");
    await flushMicrotasks();

    const supportBtn = document.getElementById(
      "settings-support-me",
    ) as HTMLButtonElement;
    expect(supportBtn.textContent).toMatch(/Support me/);
    mockInvoke.mockClear();
    supportBtn.click();
    await flushMicrotasks(4);
    expect(mockInvoke).toHaveBeenCalledWith("open_external_url", {
      url: "https://rosie.run/support",
    });
  });

  it("closes support prompt when clicking the overlay backdrop", async () => {
    vi.useFakeTimers();
    mockIncrementLaunchCount.mockResolvedValue(2);
    mockMarkSupportPromptDismissed.mockResolvedValue(undefined);
    await import("../main.ts");
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1600);
    const overlay = document.getElementById(
      "support-overlay",
    ) as HTMLDivElement;
    expect(overlay.hidden).toBe(false);

    overlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushMicrotasks(4);
    expect(overlay.hidden).toBe(true);
    expect(mockMarkSupportPromptDismissed).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("closes support prompt when Escape is pressed", async () => {
    vi.useFakeTimers();
    mockIncrementLaunchCount.mockResolvedValue(2);
    await import("../main.ts");
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(1600);
    const overlay = document.getElementById(
      "support-overlay",
    ) as HTMLDivElement;
    expect(overlay.hidden).toBe(false);

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(overlay.hidden).toBe(true);
    vi.useRealTimers();
  });

  it("logs warning when support prompt checks throw", async () => {
    mockIsSupportPromptDismissed.mockImplementation(() => {
      throw new Error("support check failed");
    });
    await import("../main.ts");
    await flushMicrotasks();

    expect(mockLogActivity).toHaveBeenCalledWith(
      "Support prompt unavailable this launch.",
      "warning",
    );
  });

  it("covers init warning/error branches and top-level init catch", async () => {
    mockEnsureSecurityReady.mockResolvedValue(false);
    await import("../main.ts");
    await flushMicrotasks();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Secure storage is locked");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.stringContaining("Secure storage is locked"),
      "warning",
    );

    vi.resetModules();
    mountIndexFixture();
    setupMatchMedia(false);
    mockLoadSettings.mockRejectedValue(new Error("settings failed"));
    mockEnsureSecurityReady.mockResolvedValue(true);
    await import("../main.ts");
    await flushMicrotasks();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Failed to load settings");
    mockLoadSettings.mockReset();

    vi.resetModules();
    mountIndexFixture();
    setupMatchMedia(false);
    mockLoadSettings.mockResolvedValue(true);
    mockLoadBookmarks.mockRejectedValueOnce(new Error("bookmark fail"));
    mockLoadConnection.mockRejectedValueOnce(new Error("connection fail"));
    await import("../main.ts");
    await flushMicrotasks();
    expect(mockLogActivity).toHaveBeenCalledWith(
      "Failed to load bookmarks.",
      "warning",
    );
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Failed to load saved connection");

    vi.resetModules();
    mountIndexFixture();
    setupMatchMedia(false);
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_platform_info") throw new Error("platform fail");
      return undefined;
    });
    await import("../main.ts");
    await flushMicrotasks(6);
    expect(mockLogActivity).toHaveBeenCalledWith(
      "Platform-specific window styling and shortcut labels are unavailable this launch.",
      "warning",
    );
  });

  it("covers additional modal focus trap, tab keyboard, and disconnected/drop guard branches", async () => {
    // Earlier tests re-import main.ts into fresh module instances, and each
    // instance's document focus trap stays registered until unload disposes it.
    // Unload here so this test sees a single trap.
    window.dispatchEvent(new Event("beforeunload"));
    const { state } = await import("../state.ts");
    await import("../main.ts");
    await flushMicrotasks();

    const noOverlayTab = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(noOverlayTab);

    const overlay = document.createElement("div");
    overlay.className = "modal-overlay active";
    const first = document.createElement("button");
    first.textContent = "first";
    const last = document.createElement("button");
    last.textContent = "last";
    overlay.append(first, last);
    document.body.appendChild(overlay);
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getClientRects")
      .mockImplementation(function (this: HTMLElement) {
        if (this === first || this === last) {
          return [{ width: 1, height: 1 }] as unknown as DOMRectList;
        }
        return [] as unknown as DOMRectList;
      });

    (document.getElementById("connect-btn") as HTMLButtonElement).focus();
    const toFirst = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(toFirst);
    expect(document.activeElement).toBe(first);
    expect(toFirst.defaultPrevented).toBe(true);

    first.focus();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(last);
    last.focus();
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(first);
    rectSpy.mockRestore();

    const settingsTabs = document.querySelector(
      ".settings-tabs",
    ) as HTMLElement;
    settingsTabs.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
      }),
    );
    const firstSettingsTab = document.querySelector(
      ".settings-tab",
    ) as HTMLButtonElement;
    firstSettingsTab.focus();
    firstSettingsTab.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowUp",
        bubbles: true,
        cancelable: true,
      }),
    );
    document.querySelectorAll(".settings-tab").forEach((tab) => tab.remove());
    settingsTabs.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowLeft",
        bubbles: true,
        cancelable: true,
      }),
    );

    state.connected = false;
    state.currentBucket = "";
    state.currentPrefix = "";
    const refreshObjectsBefore = mockRefreshObjects.mock.calls.length;
    (document.getElementById("btn-refresh") as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(mockRefreshObjects.mock.calls.length).toBe(refreshObjectsBefore);

    const openDialogBefore = mockPickUploadFiles.mock.calls.length;
    // The upload menu's actions carry the disconnected guard.
    (document.getElementById("btn-upload") as HTMLButtonElement).click();
    const guardMenuAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    guardMenuAction?.("upload-files");
    guardMenuAction?.("upload-folder");
    await flushMicrotasks();
    expect(mockPickUploadFiles.mock.calls.length).toBe(openDialogBefore);

    const filterInput = document.getElementById(
      "filter-input",
    ) as HTMLInputElement;
    filterInput.value = "pending";
    filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    (
      document.getElementById("conn-switcher-disconnect") as HTMLButtonElement
    ).click();
    await flushMicrotasks();
    expect(filterInput.value).toBe("");

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    const bucketPanel = document.getElementById(
      "bucket-panel",
    ) as HTMLDivElement;
    bucketPanel.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 9,
        clientY: 10,
      }),
    );
    const onBucketAction = mockShowContextMenu.mock.calls.at(-1)?.[3] as
      ((action: string) => void) | undefined;
    const refreshBucketsBefore = mockRefreshBuckets.mock.calls.length;
    state.connected = false;
    onBucketAction?.("refresh-buckets");
    await flushMicrotasks();
    expect(mockRefreshBuckets.mock.calls.length).toBe(refreshBucketsBefore);

    state.connected = true;

    state.browserVisible = true;
    state.connectionId = "test-connection";
    state.connectionIdentity = "test-identity";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";

    capturedDragDropHandler!({
      payload: { type: "drop", paths: [], position: { x: 0, y: 0 } },
    });
    await flushMicrotasks();
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("No dropped files detected.");

    const baseInvoke = mockInvoke.getMockImplementation();
    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "list_local_files_recursive") {
        return { entries: [], warnings: [], warning_count: 0 };
      }
      if (baseInvoke) return baseInvoke(cmd, payload);
      return undefined;
    });
    capturedDragDropHandler!({
      payload: {
        type: "drop",
        paths: ["C:\\tmp\\dropped.txt"],
        position: { x: 0, y: 0 },
      },
    });
    await flushMicrotasks(6);
    // An empty scan means no readable files, not "fall back to raw paths".
    expect(mockEnqueuePaths).not.toHaveBeenCalledWith(
      ["C:\\tmp\\dropped.txt"],
      "docs/",
      expect.anything(),
    );
    expect(
      (document.getElementById("status") as HTMLSpanElement).textContent,
    ).toContain("Nothing to upload");

    capturedDragDropHandler!({
      payload: {
        type: "drop",
        paths: ["/home/user/from-tauri.txt"],
        position: { x: 0, y: 0 },
      },
    });
    await flushMicrotasks(6);
    expect(mockEnqueuePaths).not.toHaveBeenCalledWith(
      ["/home/user/from-tauri.txt"],
      "docs/",
      expect.anything(),
    );

    const tbody = document.getElementById(
      "object-tbody",
    ) as HTMLTableSectionElement;
    tbody.innerHTML = `
      <tr class="object-row object-row--folder" data-prefix="docs/folder/" tabindex="0">
        <td class="col-check"><input class="row-check" type="checkbox" /></td>
      </tr>
    `;
    const looseCheck = document.createElement("input");
    looseCheck.className = "row-check";
    tbody.appendChild(looseCheck);
    looseCheck.dispatchEvent(new Event("change", { bubbles: true }));

    state.selectedKeys.clear();
    const folderCheck = tbody.querySelector(
      ".object-row .row-check",
    ) as HTMLInputElement;
    folderCheck.checked = true;
    folderCheck.dispatchEvent(new Event("change", { bubbles: true }));
    expect(state.selectedPrefixes.has("docs/folder/")).toBe(true);

    const folderRow = tbody.querySelector(".object-row") as HTMLElement;
    folderRow.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: " ",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(state.selectedPrefixes.has("docs/folder/")).toBe(false);

    const resizer = document.getElementById(
      "sidebar-resizer",
    ) as HTMLDivElement;
    resizer.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    document.getElementById("main-layout")?.remove();
    (
      document.getElementById("sidebar-toggle") as HTMLButtonElement | null
    )?.click();
  });

  it("covers init guards for missing bookmark bar and sidebar resizer", async () => {
    document.getElementById("bookmark-bar")?.remove();
    document.getElementById("sidebar-resizer")?.remove();

    await import("../main.ts");
    await flushMicrotasks();

    const onBookmarkChanged = mockSetBookmarkChangeHandler.mock.calls.at(
      -1,
    )?.[0] as (() => void) | undefined;
    expect(() => onBookmarkChanged?.()).not.toThrow();
  });

  it("applies platform class and shortcut chips for macOS", async () => {
    const baseInvoke = mockInvoke.getMockImplementation();
    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "get_platform_info") return "macos";
      if (baseInvoke) return baseInvoke(cmd, payload);
      return undefined;
    });

    await import("../main.ts");
    await flushMicrotasks();

    expect(document.body.getAttribute("data-platform")).toBe("macos");
    expect(document.body.classList.contains("platform-macos")).toBe(true);
    const chips = Array.from(
      document.querySelectorAll<HTMLElement>(".shortcut-chip"),
    ).map((chip) => chip.textContent ?? "");
    expect(chips.some((text) => text.startsWith("⌘"))).toBe(true);
  });

  it("restores window size on startup and listens to debounced resize events", async () => {
    const { state } = await import("../state.ts");
    state.currentSettings.windowWidth = 900;
    state.currentSettings.windowHeight = 650;

    await import("../main.ts");
    await flushMicrotasks();

    expect(mockGetCurrentWindow).toHaveBeenCalled();
    expect(mockSetSize).toHaveBeenCalledWith(
      expect.objectContaining({ width: 900, height: 650 }),
    );

    vi.useFakeTimers();
    Object.defineProperty(window, "innerWidth", {
      value: 950,
      configurable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      value: 700,
      configurable: true,
    });

    // Startup persistence is unrelated to the resize debounce and can land late
    // when the suite runs under load. Only saves caused by this resize matter.
    mockSaveSettings.mockClear();

    window.dispatchEvent(new Event("resize"));
    vi.advanceTimersByTime(200);
    expect(mockSaveSettings).not.toHaveBeenCalled();

    vi.advanceTimersByTime(350);
    await flushMicrotasks();
    expect(state.currentSettings.windowWidth).toBe(950);
    expect(state.currentSettings.windowHeight).toBe(700);
    expect(mockSaveSettings).toHaveBeenCalled();

    vi.useRealTimers();
  });
});
