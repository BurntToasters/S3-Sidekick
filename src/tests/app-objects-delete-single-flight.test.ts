import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  selectedFiles: ["docs/file.txt"] as string[],
  selectedPrefixes: [] as string[],
  captureConnectionSnapshot: vi.fn(() => ({
    connectionId: "connection-a",
    bucket: "bucket-a",
    prefix: "docs/",
  })),
  connectionSnapshotChanged: vi.fn(() => false),
  invokeS3For: vi.fn(),
  refreshObjects: vi.fn(async () => true),
  showConfirm: vi.fn(),
  updateSelectionUI: vi.fn(),
  invalidateInspectorSelectionSync: vi.fn(),
  logActivity: vi.fn(),
  setStatus: vi.fn(),
  showToast: vi.fn(),
  dismissToastById: vi.fn(),
  sftpDelete: vi.fn(),
  sftpDeleteDir: vi.fn(),
  noteAutoLockActivity: vi.fn(),
  restoreBarDeleteAfterRun: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("../connection.ts", () => ({
  CONNECTION_MEMORY_STORAGE_KEY: "s3-sidekick.connection-memory",
  captureConnectionSnapshot: mocks.captureConnectionSnapshot,
  connectionSnapshotChanged: mocks.connectionSnapshotChanged,
  invokeS3: vi.fn(),
  invokeS3For: mocks.invokeS3For,
  refreshObjects: mocks.refreshObjects,
  refreshBuckets: vi.fn(),
}));
vi.mock("../browser.ts", () => ({
  renderObjectTable: vi.fn(),
  renderBreadcrumb: vi.fn(),
  renderBucketList: vi.fn(),
  navigateToFolder: vi.fn(),
  clearSelection: vi.fn(() => {
    mocks.selectedFiles = [];
    mocks.selectedPrefixes = [];
  }),
  updateSelectionUI: mocks.updateSelectionUI,
  invalidateInspectorSelectionSync: mocks.invalidateInspectorSelectionSync,
  revealRow: vi.fn(() => true),
  renderedIndexOfSelection: vi.fn(() => -1),
  focusObjectTableRow: vi.fn(() => false),
}));
vi.mock("../bottom-drawer.ts", () => ({ openDrawer: vi.fn() }));
vi.mock("../toast.ts", () => ({
  showToast: mocks.showToast,
  dismissToastById: mocks.dismissToastById,
}));
vi.mock("../sftp-commands.ts", () => ({
  sftpCreateDir: vi.fn(),
  sftpDelete: mocks.sftpDelete,
  sftpDeleteDir: mocks.sftpDeleteDir,
  sftpRename: vi.fn(),
}));
// The selection bar's registry is covered by object-actions-sftp.test.ts. Here
// the delete flow only has to hand Delete back to it after a run.
vi.mock("../object-actions.ts", () => ({
  restoreBarDeleteAfterRun: mocks.restoreBarDeleteAfterRun,
}));
vi.mock("../security.ts", () => ({
  noteAutoLockActivity: mocks.noteAutoLockActivity,
}));
vi.mock("../dialogs.ts", () => ({
  showConfirm: mocks.showConfirm,
  showPrompt: vi.fn(),
}));
vi.mock("../activity-log.ts", () => ({
  logActivity: mocks.logActivity,
  exportActivityLogText: vi.fn(),
}));
vi.mock("../app-status.ts", () => ({ setStatus: mocks.setStatus }));
vi.mock("../app-selection.ts", () => ({
  getSelectedFileKeys: () => [...mocks.selectedFiles],
  getSelectedPrefixes: () => [...mocks.selectedPrefixes],
  addSelection: vi.fn(),
  clearAllSelection: vi.fn(),
  fileEntry: (key: string) => ({ kind: "file", key }),
  folderEntry: (key: string) => ({ kind: "folder", key }),
}));
vi.mock("../app-conflicts.ts", () => ({
  resolveAbsentObjectWriteIntent: vi.fn(),
  resolveObjectConflict: vi.fn(),
  resolveConflictChoice: vi.fn(),
}));

function renderFixture(): void {
  document.body.innerHTML = `
    <button id="batch-delete">
      <span class="batch-toolbar__label">Delete</span>
    </button>
  `;
}

describe("destructive delete single-flight", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.selectedFiles = ["docs/file.txt"];
    mocks.selectedPrefixes = [];
    mocks.captureConnectionSnapshot.mockClear();
    mocks.connectionSnapshotChanged.mockClear().mockReturnValue(false);
    mocks.invokeS3For.mockReset().mockResolvedValue({
      deleted: 1,
      failed: 0,
      incomplete: false,
      errors: [],
    });
    mocks.refreshObjects.mockClear().mockResolvedValue(true);
    mocks.showConfirm.mockReset();
    mocks.updateSelectionUI.mockClear();
    mocks.invalidateInspectorSelectionSync.mockClear();
    mocks.logActivity.mockClear();
    mocks.setStatus.mockClear();
    renderFixture();
  });

  it("shares one confirmation and backend operation across duplicate activation", async () => {
    let resolveConfirmation: ((confirmed: boolean) => void) | undefined;
    mocks.showConfirm.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirmation = resolve;
        }),
    );
    const objects = await import("../app-objects.ts");

    const first = objects.handleDelete();
    const duplicate = objects.handleDelete();
    const button = document.getElementById("batch-delete") as HTMLButtonElement;

    expect(duplicate).toBe(first);
    expect(objects.isDeleteInProgress()).toBe(true);
    expect(mocks.showConfirm).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.textContent).toContain("Deleting");

    resolveConfirmation?.(true);
    await first;

    expect(mocks.invokeS3For).toHaveBeenCalledTimes(1);
    expect(mocks.invokeS3For).toHaveBeenCalledWith(
      "connection-a",
      "delete_objects",
      { bucket: "bucket-a", keys: ["docs/file.txt"] },
    );
    expect(objects.isDeleteInProgress()).toBe(false);
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect(button.textContent).toContain("Delete");

    mocks.selectedFiles = ["docs/other.txt"];
    mocks.showConfirm.mockResolvedValueOnce(false);
    await objects.handleDelete();
    expect(mocks.showConfirm).toHaveBeenCalledTimes(2);
    expect(mocks.invokeS3For).toHaveBeenCalledTimes(1);
  });

  it("invalidates inspector data after an explicit object refresh", async () => {
    const { state } = await import("../state.ts");
    state.connected = true;
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    const objects = await import("../app-objects.ts");

    await objects.handleRefresh();

    expect(mocks.refreshObjects).toHaveBeenCalledWith("bucket-a", "docs/", {
      preserveSelection: true,
      supersedePending: false,
    });
    expect(mocks.invalidateInspectorSelectionSync).toHaveBeenCalledTimes(1);
  });

  it("queues mutation refreshes behind an in-flight navigation", async () => {
    const { state } = await import("../state.ts");
    state.connected = true;
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    const objects = await import("../app-objects.ts");
    mocks.showConfirm.mockResolvedValueOnce(true);

    await objects.handleDelete();

    expect(mocks.refreshObjects).toHaveBeenCalledWith("bucket-a", "docs/", {
      supersedePending: false,
    });
  });
});

/*
 * Failure modes, written before the change:
 * - A name_lossy selection is refused, but the Delete button's busy reset
 *   re-enables it and overwrites its title, so Delete can be pressed again (H-17).
 * - The folder-delete progress toast can be dismissed with × while the delete
 *   keeps running, and Cancel gives no "Cancelling…" feedback (M-28).
 * - A long SFTP folder delete never counts as user activity, so auto-lock
 *   can lock the session under a running delete (M-21).
 */
describe("SFTP delete keeps its controls and the session alive", () => {
  beforeEach(async () => {
    vi.resetModules();
    mocks.selectedFiles = [];
    mocks.selectedPrefixes = [];
    mocks.showConfirm.mockReset().mockResolvedValue(true);
    mocks.setStatus.mockClear();
    mocks.showToast.mockClear();
    mocks.dismissToastById.mockClear();
    mocks.sftpDelete.mockReset();
    mocks.sftpDeleteDir.mockReset();
    mocks.noteAutoLockActivity.mockClear();
    mocks.restoreBarDeleteAfterRun.mockClear();
    document.body.innerHTML = `
      <div id="batch-toolbar-actions">
        <button id="batch-delete">
          <span class="batch-toolbar__label">Delete</span>
        </button>
      </div>
    `;
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "connection-a";
    state.connectionIdentity = "identity-a";
    state.endpoint = "sftp://files.example.test:22";
    state.currentBucket = "files.example.test";
    state.currentPrefix = "";
    state.protocol = "sftp";
  });

  it("hands the bar back to the registry after a refused name_lossy delete", async () => {
    mocks.selectedPrefixes = ["docs/bad\uFFFD/"];
    const objects = await import("../app-objects.ts");
    const { SFTP_LOSSY_REASON } = await import("../sftp-move.ts");

    await objects.handleDelete();

    expect(objects.isDeleteInProgress()).toBe(false);
    expect(mocks.setStatus).toHaveBeenCalledWith(SFTP_LOSSY_REASON, 5000);
    // Restoring the bar is the registry's job: it reads the lossy selection
    // and keeps Delete disabled with the reason.
    expect(mocks.restoreBarDeleteAfterRun).toHaveBeenCalled();
    const button = document.getElementById("batch-delete") as HTMLButtonElement;
    expect(button.getAttribute("aria-busy")).toBe("false");
  });

  it("makes the folder-delete progress toast non-dismissible and answers Cancel with Cancelling…", async () => {
    mocks.selectedPrefixes = ["docs/sub/"];
    let finishFolder: ((value: unknown) => void) | undefined;
    mocks.sftpDeleteDir.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishFolder = resolve;
        }),
    );
    const objects = await import("../app-objects.ts");

    const running = objects.handleDelete();
    await vi.waitFor(() => expect(finishFolder).toBeDefined());

    expect(mocks.showToast).toHaveBeenCalledWith(
      "Deleting 1 folder\u2026",
      expect.objectContaining({
        duration: 0,
        dismissible: false,
        actionLabel: "Cancel",
      }),
    );
    const progress = mocks.showToast.mock.calls[0]?.[1] as {
      onAction: () => void;
    };
    progress.onAction();
    expect(mocks.setStatus).toHaveBeenCalledWith("Cancelling\u2026");

    finishFolder?.({ deleted: [], failed: [], incomplete: false, errors: [] });
    await running;
  });

  it("counts an in-flight SFTP folder delete as user activity for auto-lock", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      mocks.selectedPrefixes = ["docs/sub/"];
      let finishFolder: ((value: unknown) => void) | undefined;
      mocks.sftpDeleteDir.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishFolder = resolve;
          }),
      );
      const objects = await import("../app-objects.ts");

      const running = objects.handleDelete();
      await vi.waitFor(() => expect(finishFolder).toBeDefined());
      const beforeWait = mocks.noteAutoLockActivity.mock.calls.length;
      expect(beforeWait).toBeGreaterThan(0);

      vi.advanceTimersByTime(60_000);
      expect(mocks.noteAutoLockActivity.mock.calls.length).toBeGreaterThan(
        beforeWait,
      );

      finishFolder?.({
        deleted: [],
        failed: [],
        incomplete: false,
        errors: [],
      });
      await running;
    } finally {
      vi.useRealTimers();
    }
  });
});
