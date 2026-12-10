import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const mockPickDownloadFile =
  vi.fn<(fileName?: string, title?: string) => Promise<unknown>>();
const mockPickUploadFiles = vi.fn<() => Promise<unknown[]>>();
const mockShowConfirm = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockShowChoiceDialog = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const mockListen =
  vi.fn<
    (event: string, callback: (event: unknown) => void) => Promise<() => void>
  >();
const TEST_RECOVERY_SESSION = "a".repeat(64);
const TEST_SOURCE_FINGERPRINT = "1".repeat(64);
const TEST_SOURCE_ACL_FINGERPRINT = "2".repeat(64);
const TEST_SOURCE_TAG_FINGERPRINT = "3".repeat(64);
const TEST_DESTINATION_FINGERPRINT = "4".repeat(64);
const TEST_DESTINATION_ACL_FINGERPRINT = "5".repeat(64);
const TEST_DESTINATION_TAG_FINGERPRINT = "6".repeat(64);
const EMPTY_HYDRATION = {
  recovery_session: TEST_RECOVERY_SESSION,
  manifest_json: "",
  legacy_import_allowed: false,
};
let disposeTransfers: (() => void) | undefined;
const removeNetworkListeners: Array<() => void> = [];

function renderFixture(): void {
  document.body.innerHTML = `
    <button id="activity-toggle"></button>
    <span id="activity-badge" style="display:none"></span>
    <button id="transfer-toggle">
      <span id="transfer-badge" style="display:none"></span>
    </button>
    <div id="bottom-drawer" class="bottom-drawer" hidden>
      <div class="bottom-drawer__resize-handle"></div>
      <div class="bottom-drawer__header">
        <div class="bottom-drawer__tabs">
          <button class="bottom-drawer__tab bottom-drawer__tab--active" id="drawer-tab-activity" role="tab" aria-selected="true" aria-controls="drawer-panel-activity" tabindex="0">Activity <span id="drawer-activity-badge" class="drawer-badge" style="display:none"></span></button>
          <button class="bottom-drawer__tab" id="drawer-tab-transfers" role="tab" aria-selected="false" aria-controls="drawer-panel-transfers" tabindex="-1">Transfers <span id="drawer-transfer-badge" class="drawer-badge" style="display:none"></span></button>
        </div>
        <div class="bottom-drawer__actions">
          <button id="drawer-clear" class="btn btn--ghost btn--sm">Clear</button>
          <button id="drawer-minimize" class="btn btn--icon"></button>
          <button id="drawer-close" class="btn btn--icon"></button>
        </div>
      </div>
      <div class="bottom-drawer__body">
        <div id="drawer-panel-activity" class="bottom-drawer__panel" role="tabpanel" aria-labelledby="drawer-tab-activity">
          <div id="activity-list" class="activity-list"></div>
        </div>
        <div id="drawer-panel-transfers" class="bottom-drawer__panel" role="tabpanel" aria-labelledby="drawer-tab-transfers" hidden>
          <div id="transfer-list" class="transfer-list"></div>
        </div>
      </div>
    </div>
  `;
}

async function loadTransfersModule() {
  vi.doMock("@tauri-apps/api/core", () => ({
    invoke: mockInvoke,
  }));
  vi.doMock("@tauri-apps/api/event", () => ({
    listen: mockListen,
  }));
  vi.doMock("../path-grants.ts", () => ({
    pickDownloadFile: (fileName?: string, title?: string) =>
      mockPickDownloadFile(fileName, title),
    pickUploadFiles: () => mockPickUploadFiles(),
  }));
  vi.doMock("../dialogs.ts", () => ({
    showConfirm: mockShowConfirm,
    showChoiceDialog: mockShowChoiceDialog,
    showConfirmWithCheckbox: (...args: unknown[]) =>
      mockShowConfirm(...args).then((confirmed) => ({
        confirmed,
        checked: false,
      })),
  }));
  const drawer = await import("../bottom-drawer.ts");
  drawer.initDrawer();
  const transfers = await import("../transfers.ts");
  disposeTransfers = transfers.disposeTransferQueueUI;
  const { state } = await import("../state.ts");
  state.connectionId = "test-connection";
  state.connectionIdentity = "test-identity";
  state.connected = true;
  return transfers;
}

async function flushMicrotasks(cycles = 2): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.resetModules();
  // resetModules does not remove listeners from the shared jsdom window.
  // Old online handlers would restart queues against the next test's mocks.
  const addWindowListener = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation(
    (type, listener, options) => {
      if (type === "online" || type === "offline") {
        removeNetworkListeners.push(() =>
          window.removeEventListener(type, listener, options),
        );
      }
      addWindowListener(type, listener, options);
    },
  );
  mockPickDownloadFile.mockReset();
  mockPickDownloadFile.mockImplementation(async (fileName) => {
    const name = fileName ?? "download.bin";
    return {
      token: "test-grant",
      path: `C:\\tmp\\${name}`,
      name,
      isDir: false,
      directoryToken: null,
      directoryPath: null,
    };
  });
  mockPickUploadFiles.mockReset();
  mockPickUploadFiles.mockResolvedValue([]);
  mockInvoke.mockReset();
  mockInvoke.mockImplementation(async (cmd, payload) => {
    if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
    if (cmd === "transfer_checkpoint_gc") return 0;
    if (cmd === "object_exists" || cmd === "path_exists") return false;
    if (cmd === "download_object") return 1234;
    if (cmd === "head_object") {
      const key =
        payload &&
        typeof payload === "object" &&
        "key" in (payload as Record<string, unknown>)
          ? String((payload as Record<string, unknown>).key)
          : "";
      if (key.endsWith("small.txt")) return { content_length: 5 };
      if (key.endsWith("progress-upload.txt")) return { content_length: 100 };
      return { content_length: 0 };
    }
    return undefined;
  });
  mockListen.mockReset();
  mockListen.mockResolvedValue(() => {});
  mockShowConfirm.mockReset();
  mockShowConfirm.mockResolvedValue(false);
  mockShowChoiceDialog.mockReset();
  // Default: "Decide later" on the recovery prompt, which keeps the manifest.
  mockShowChoiceDialog.mockResolvedValue("later");
  localStorage.clear();
  // Concrete ids make progress-event fixtures deterministic. The production
  // fallback for storage-less sequences is entropy-seeded (M2); tests pin it.
  localStorage.setItem("s3-sidekick.transfer-id-sequence.v1", "1");
  renderFixture();
});

afterEach(async () => {
  // Stop old stall tickers before replacing the fixture. Otherwise a pending
  // transfer can repaint a later test's DOM every five seconds.
  disposeTransfers?.();
  disposeTransfers = undefined;
  for (const removeListener of removeNetworkListeners.splice(0)) {
    removeListener();
  }
  vi.useRealTimers();
  // Drain an already scheduled render while this test still owns the DOM.
  await new Promise<void>((resolve) =>
    window.requestAnimationFrame(() => resolve()),
  );
});

/** A backend-granted upload selection; the token is opaque to the frontend. */
function uploadSelection(path: string): { path: string; token: string } {
  return { path, token: `test-grant-${path.length}` };
}

describe("transfers queue UI", () => {
  it("keeps transfer toggle visible when idle", async () => {
    const transfers = await loadTransfersModule();
    await transfers.initTransferQueueUI();

    const toggle = document.getElementById(
      "transfer-toggle",
    ) as HTMLButtonElement;
    const drawer = document.getElementById("bottom-drawer") as HTMLDivElement;

    expect(toggle.hidden).toBe(false);
    expect(toggle.classList.contains("statusbar__transfer--idle")).toBe(true);
    expect(drawer.hidden).toBe(true);
  });

  it("shows transfer controls after enqueueing files", async () => {
    const transfers = await loadTransfersModule();
    await transfers.initTransferQueueUI();
    transfers.enqueuePaths([uploadSelection("C:\\tmp\\photo.png")], "uploads/");

    const toggle = document.getElementById(
      "transfer-toggle",
    ) as HTMLButtonElement;
    const drawer = document.getElementById("bottom-drawer") as HTMLDivElement;
    const list = document.getElementById("transfer-list") as HTMLDivElement;

    expect(toggle.hidden).toBe(false);
    expect(drawer.hidden).toBe(false);
    await flushMicrotasks(8);
    expect(mockInvoke).toHaveBeenCalledWith(
      "object_exists",
      expect.objectContaining({ key: "uploads/photo.png" }),
    );
    expect(mockInvoke).toHaveBeenCalledWith(
      "upload_object",
      expect.objectContaining({
        key: "uploads/photo.png",
      }),
    );
    const uploadCall = mockInvoke.mock.calls.find(
      ([cmd]) => cmd === "upload_object",
    );
    expect(uploadCall).toBeTruthy();
    const uploadPayload = uploadCall?.[1] as Record<string, unknown>;
    expect(uploadPayload).not.toHaveProperty("checkpointId");
    // Completed rows stay until the user clears them.
    await vi.waitFor(() => {
      expect(list.textContent).toContain("Completed");
    });
    transfers.clearCompletedTransfers();
    expect(list.textContent).not.toContain("photo.png");
  });

  it("serializes unconditional-write consent and applies one batch choice", async () => {
    const promptResolvers: Array<(value: boolean) => void> = [];
    mockShowConfirm.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          promptResolvers.push(resolve);
        }),
    );
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 3;
    state.createOnlyCapabilities = {
      put_object: false,
      complete_multipart: false,
      copy_object: false,
    };
    await transfers.initTransferQueueUI();

    transfers.enqueuePaths(
      [
        uploadSelection("C:\\tmp\\one.txt"),
        uploadSelection("C:\\tmp\\two.txt"),
        uploadSelection("C:\\tmp\\three.txt"),
      ],
      "uploads/",
    );

    await vi.waitFor(() => expect(mockShowConfirm).toHaveBeenCalledTimes(1));
    promptResolvers.shift()?.(true);
    await vi.waitFor(() => expect(mockShowConfirm).toHaveBeenCalledTimes(2));
    expect(mockShowConfirm.mock.calls[1]?.[0]).toBe(
      "Apply to all remaining conflicts",
    );
    promptResolvers.shift()?.(true);

    await vi.waitFor(() => {
      const uploadCalls = mockInvoke.mock.calls.filter(
        ([cmd]) => cmd === "upload_object",
      );
      expect(uploadCalls).toHaveLength(3);
      for (const [, payload] of uploadCalls) {
        expect(payload).toEqual(expect.objectContaining({ overwrite: true }));
      }
    });
    expect(mockShowConfirm).toHaveBeenCalledTimes(2);
  });

  it("reports declined unconditional writes as cancellations", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    state.createOnlyCapabilities = {
      put_object: false,
      complete_multipart: false,
      copy_object: false,
    };
    await transfers.initTransferQueueUI();

    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\declined.txt")],
      "uploads/",
    );

    await vi.waitFor(() => expect(mockShowConfirm).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => {
      expect(
        (document.getElementById("activity-list") as HTMLDivElement)
          .textContent,
      ).toContain("unconditional write was not authorized");
    });
    expect(mockInvoke.mock.calls.some(([cmd]) => cmd === "upload_object")).toBe(
      false,
    );
    expect(
      (document.getElementById("activity-list") as HTMLDivElement).textContent,
    ).not.toContain("destination exists");
  });

  it("rechecks explicit create-only copy intent against provider capability", async () => {
    mockShowConfirm.mockResolvedValueOnce(true);
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    state.createOnlyCapabilities = {
      put_object: false,
      complete_multipart: false,
      copy_object: false,
    };
    await transfers.initTransferQueueUI();

    transfers.enqueueCopyMoveEntries([
      {
        operation: "copy",
        sourceBucket: "source",
        sourceKey: "old.txt",
        fileName: "old.txt",
        destinationBucket: "destination",
        destinationKey: "new.txt",
        overwrite: false,
        size: 10,
      },
    ]);

    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith(
        "copy_object_to",
        expect.objectContaining({
          srcKey: "old.txt",
          dstKey: "new.txt",
          overwrite: true,
          requireImmutableSourceVersion: false,
          automaticMove: false,
        }),
      );
    });
    expect(mockShowConfirm).toHaveBeenCalledTimes(1);
  });

  it("marks transfer toggle idle after completed history is cleared", async () => {
    const transfers = await loadTransfersModule();
    await transfers.initTransferQueueUI();
    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\archive.zip")],
      "uploads/",
    );
    await flushMicrotasks(8);

    transfers.clearCompletedTransfers();

    const toggle = document.getElementById(
      "transfer-toggle",
    ) as HTMLButtonElement;

    expect(toggle.hidden).toBe(false);
    expect(toggle.classList.contains("statusbar__transfer--idle")).toBe(true);
  });

  it("queues downloads and calls download_object", async () => {
    const transfers = await loadTransfersModule();
    await transfers.initTransferQueueUI();

    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "docs/readme.txt",
        destination: "C:\\tmp\\readme.txt",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(8);

    expect(mockInvoke).toHaveBeenCalledWith("path_exists", {
      token: "test-grant",
      name: null,
    });
    expect(mockInvoke).toHaveBeenCalledWith(
      "download_object",
      expect.objectContaining({
        bucket: "bucket-a",
        key: "docs/readme.txt",
        destinationToken: "test-grant",
        destinationName: null,
      }),
    );
  });

  it("passes checksum verification flag to download and upload commands", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    state.currentSettings.enableTransferChecksumVerification = true;
    await transfers.initTransferQueueUI();

    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "docs/readme.txt",
        destination: "C:\\tmp\\readme.txt",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(8);
    expect(mockInvoke).toHaveBeenCalledWith(
      "download_object",
      expect.objectContaining({
        key: "docs/readme.txt",
        checksumVerification: true,
      }),
    );

    await vi.waitFor(() => {
      expect(
        (document.getElementById("activity-list") as HTMLDivElement)
          .textContent,
      ).toContain("Downloaded bucket-a/docs/readme.txt");
    });
    await flushMicrotasks(4);
    transfers.clearCompletedTransfers();
    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\checksummed.txt")],
      "uploads/",
    );
    await flushMicrotasks(12);
    expect(mockInvoke).toHaveBeenCalledWith(
      "upload_object",
      expect.objectContaining({
        key: "uploads/checksummed.txt",
        checksumVerification: true,
      }),
    );
  });

  // The queue manifest names buckets, keys and local paths. Web storage is
  // never encrypted, so an unhydrated queue must not write it there.
  it("never writes the queue manifest to web storage when backend manifest load is unavailable", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;

    let resolveDownload: (value: number) => void = () => {};
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") {
        throw new Error("unknown command");
      }
      if (cmd === "transfer_checkpoint_gc") return undefined;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 0 };
      if (cmd === "download_object" || cmd === "download_object_parallel") {
        return new Promise<number>((resolve) => {
          resolveDownload = resolve;
        });
      }
      if (cmd === "cancel_transfer") return undefined;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "docs/persist.txt",
        destination: "C:\\tmp\\persist.txt",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(8);

    expect(localStorage.getItem("s3-sidekick.transfer-manifest.v1")).toBeNull();
    expect(JSON.stringify({ ...localStorage })).not.toContain(
      "docs/persist.txt",
    );

    resolveDownload(0);
    await flushMicrotasks(8);
  });

  it("does not persist in-flight uploads (they cannot resume part-way)", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;

    let resolveUpload = () => {};
    const savedManifests: string[] = [];
    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "save_transfer_manifest") {
        savedManifests.push(String((payload as { json?: unknown }).json));
        return undefined;
      }
      if (cmd === "transfer_checkpoint_gc") return undefined;
      if (cmd === "object_exists") return false;
      if (cmd === "head_object") return { content_length: 0 };
      if (cmd === "upload_object") {
        return new Promise<void>((resolve) => {
          resolveUpload = resolve;
        });
      }
      if (cmd === "cancel_transfer") return undefined;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\persist.txt")],
      "uploads/",
    );
    await flushMicrotasks(8);

    // The upload is now in-flight ("uploading"). It is persisted as queued +
    // paused so an app kill surfaces the row for explicit retry instead of
    // silently vanishing (M2); it is never offered as an automatic resume.
    const raw = savedManifests.at(-1);
    const parsed = JSON.parse(raw ?? "{}") as {
      items?: Array<{ status?: string; paused?: boolean; operation?: string }>;
    };
    expect(
      parsed.items?.some(
        (item) => item.operation === "upload" && item.paused === true,
      ),
    ).toBe(true);

    resolveUpload();
    await flushMicrotasks(8);
  });

  it("explains the unavailable pause on in-flight uploads but shows pause for downloads", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 2;

    let resolveUpload = () => {};
    let resolveDownload: (value: number) => void = () => {};
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") throw new Error("unknown command");
      if (cmd === "transfer_checkpoint_gc") return undefined;
      if (cmd === "object_exists") return false;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 0 };
      if (cmd === "upload_object") {
        return new Promise<void>((resolve) => {
          resolveUpload = resolve;
        });
      }
      if (cmd === "download_object" || cmd === "download_object_parallel") {
        return new Promise<number>((resolve) => {
          resolveDownload = resolve;
        });
      }
      if (cmd === "cancel_transfer") return undefined;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    transfers.enqueuePaths([uploadSelection("C:\\tmp\\up.txt")], "uploads/");
    transfers.enqueueDownloads([
      {
        bucket: "b",
        key: "down.txt",
        destination: "C:\\tmp\\down.txt",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(8);

    const list = document.getElementById("transfer-list")!;
    const rows = Array.from(list.querySelectorAll(".transfer-item"));
    expect(rows.length).toBe(2);

    const uploadRow = rows.find((r) =>
      r.textContent?.includes("up.txt"),
    ) as HTMLElement;
    const downloadRow = rows.find((r) =>
      r.textContent?.includes("down.txt"),
    ) as HTMLElement;

    // In-flight upload: a disabled pause control and a visible reason.
    // In-flight download: pause is available.
    const uploadPause =
      uploadRow.querySelector<HTMLButtonElement>(".transfer-pause");
    expect(uploadPause).not.toBeNull();
    expect(uploadPause?.disabled).toBe(true);
    expect(uploadPause?.title).toContain("Pause unavailable during upload");
    expect(uploadRow.textContent).toContain("Pause unavailable during upload");
    expect(downloadRow.querySelector(".transfer-pause")).not.toBeNull();

    resolveUpload();
    resolveDownload(0);
    await flushMicrotasks(8);
  });

  it("uses parallel download without synthetic completed-part indexes", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    state.currentSettings.enableTransferResume = true;
    state.currentSettings.downloadParallelThresholdMb = 1;
    state.currentSettings.downloadPartConcurrency = 2;
    state.currentSettings.downloadPartSizeMb = 16;

    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") {
        const key =
          payload &&
          typeof payload === "object" &&
          "key" in (payload as Record<string, unknown>)
            ? String((payload as Record<string, unknown>).key)
            : "";
        if (key === "docs/big.bin") return { content_length: 5 * 1024 * 1024 };
        return { content_length: 0 };
      }
      if (cmd === "download_object_parallel") return 5 * 1024 * 1024;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "docs/big.bin",
        destination: "C:\\tmp\\big.bin",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(12);

    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(
          ([cmd]) => cmd === "download_object_parallel",
        ),
      ).toBe(true);
    });

    const parallelCall = mockInvoke.mock.calls.find(
      ([cmd]) => cmd === "download_object_parallel",
    );
    expect(parallelCall).toBeTruthy();
    const payload = parallelCall?.[1] as Record<string, unknown>;
    expect(payload.recoverySession).toBe(TEST_RECOVERY_SESSION);
    expect("resumeCompletedParts" in payload).toBe(false);
  });

  it("reports completion summary for successful transfer runs", async () => {
    const transfers = await loadTransfersModule();
    const onComplete = vi.fn();
    transfers.setTransferCompleteHandler(onComplete);
    await transfers.initTransferQueueUI();

    transfers.enqueuePaths([uploadSelection("C:\\tmp\\first.txt")], "uploads/");
    await vi.waitFor(() => {
      expect(onComplete.mock.calls.length).toBe(1);
      expect(onComplete.mock.calls.at(-1)?.[0]).toEqual({
        hadUpload: true,
        hadDownload: false,
        hadListingChange: true,
        uploadCount: 1,
        downloadCount: 0,
        copyCount: 0,
        moveCount: 0,
        errorCount: 0,
        skippedCount: 0,
      });
    });

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "path_exists") return false;
      if (cmd === "download_object") return 250;
      if (cmd === "object_exists") return false;
      if (cmd === "head_object") return { content_length: 0 };
      return undefined;
    });
    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "docs/guide.txt",
        destination: "C:\\tmp\\guide.txt",
        destinationToken: "test-grant",
      },
    ]);
    await vi.waitFor(() => {
      expect(onComplete.mock.calls.length).toBe(2);
      expect(onComplete.mock.calls.at(-1)?.[0]).toEqual({
        hadUpload: false,
        hadDownload: true,
        hadListingChange: false,
        uploadCount: 0,
        downloadCount: 1,
        copyCount: 0,
        moveCount: 0,
        errorCount: 0,
        skippedCount: 0,
      });
    });

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return false;
      if (cmd === "upload_object") throw new Error("upload failed");
      if (cmd === "head_object") return { content_length: 0 };
      return undefined;
    });
    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\second.txt")],
      "uploads/",
    );
    await flushMicrotasks(20);
    await vi.waitFor(() => {
      expect(onComplete.mock.calls.length).toBe(3);
      expect(onComplete.mock.calls.at(-1)?.[0]).toEqual({
        hadUpload: false,
        hadDownload: false,
        hadListingChange: false,
        uploadCount: 0,
        downloadCount: 0,
        copyCount: 0,
        moveCount: 0,
        errorCount: 1,
        skippedCount: 0,
      });
    });
  });

  it("uses browser-file upload fallback and surfaces oversize browser upload errors", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    state.currentBucket = "bucket-a";
    await transfers.initTransferQueueUI();

    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "object_exists") return false;
      if (cmd === "upload_object_bytes") return undefined;
      if (cmd === "head_object") {
        const key =
          payload &&
          typeof payload === "object" &&
          "key" in (payload as Record<string, unknown>)
            ? String((payload as Record<string, unknown>).key)
            : "";
        if (key.endsWith("small.txt")) return { content_length: 5 };
        return { content_length: 0 };
      }
      return undefined;
    });

    const small = new File(["hello"], "small.txt", { type: "text/plain" });
    transfers.enqueueFiles([small], "web/");
    await flushMicrotasks(8);
    expect(mockInvoke).toHaveBeenCalledWith(
      "upload_object_bytes",
      expect.objectContaining({
        key: "web/small.txt",
        bytesBase64: "aGVsbG8=",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    transfers.clearCompletedTransfers();

    const tooLarge = {
      name: "huge.bin",
      size: 17 * 1024 * 1024,
      arrayBuffer: async () => new ArrayBuffer(1),
    } as unknown as File;
    transfers.enqueueFiles([tooLarge], "web/");
    await flushMicrotasks(10);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const hugeRow = Array.from(
      document.querySelectorAll<HTMLDivElement>(".transfer-item"),
    ).find((row) => row.textContent?.includes("huge.bin"));
    expect(hugeRow).toBeTruthy();
    expect(hugeRow?.textContent).toContain("16MB");
  });

  it("supports canceling uploading and queued transfer rows", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    await transfers.initTransferQueueUI();

    // The backend honors cancel_transfer by rejecting the running command.
    let rejectUpload = (_err: Error) => {};
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "upload_object") {
        return new Promise<void>((_resolve, reject) => {
          rejectUpload = reject;
        });
      }
      if (cmd === "cancel_transfer") return undefined;
      return undefined;
    });

    transfers.enqueuePaths([uploadSelection("C:\\tmp\\slow.txt")], "uploads/");
    await flushMicrotasks(4);
    const slowCancel = document.querySelector(
      ".transfer-item .transfer-cancel",
    ) as HTMLButtonElement;
    slowCancel.click();
    await flushMicrotasks(2);
    expect(mockInvoke).toHaveBeenCalledWith(
      "cancel_transfer",
      expect.objectContaining({
        connectionId: "test-connection",
        transferId: expect.any(Number),
      }),
    );

    rejectUpload(new Error("Transfer cancelled"));
    await flushMicrotasks(8);
    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("Cancelled");
    });
    const summary = document.getElementById("transfer-queue-summary");
    expect(summary?.textContent ?? "").not.toMatch(/failed/i);
    // Cancelled is neutral: it is not a completed row, so clearing completed keeps it.
    transfers.clearCompletedTransfers();
    expect(
      (document.getElementById("transfer-list") as HTMLDivElement).textContent,
    ).toContain("slow.txt");
    const cancelledRow = document.querySelector<HTMLElement>(".transfer-item");
    await transfers.removeTransfer(Number(cancelledRow?.dataset.id));
    expect(
      (document.getElementById("transfer-list") as HTMLDivElement).textContent,
    ).not.toContain("slow.txt");

    state.currentSettings.maxConcurrentTransfers = 0;
    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\queued.txt")],
      "uploads/",
    );
    await flushMicrotasks(2);
    const queuedRow = Array.from(
      document.querySelectorAll<HTMLDivElement>(".transfer-item"),
    ).find((row) => row.textContent?.includes("queued.txt"));
    expect(queuedRow).toBeTruthy();
    (queuedRow?.querySelector(".transfer-cancel") as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("Cancelled");
    });
  });

  it("waits for an active download to stop before ordered recovery cleanup", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    state.currentSettings.enableTransferResume = true;
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();

    const events: string[] = [];
    let stopDownload = () => {};
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "path_exists" || cmd === "object_exists") return false;
      if (cmd === "head_object") return { content_length: 1 };
      if (cmd === "download_object") {
        return new Promise<number>((_resolve, reject) => {
          stopDownload = () => {
            events.push("transfer-stopped");
            reject(new Error("Transfer cancelled"));
          };
        });
      }
      if (cmd === "cancel_transfer") {
        events.push("cancel-signal");
        stopDownload();
        return undefined;
      }
      if (cmd === "discard_download_scratch") {
        events.push("scratch-discarded");
        return undefined;
      }
      if (cmd === "transfer_checkpoint_remove") {
        events.push("checkpoint-removed");
        return undefined;
      }
      return undefined;
    });

    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "docs/cancel-me.txt",
        destination: "C:\\tmp\\cancel-me.txt",
        destinationToken: "test-grant",
      },
    ]);
    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "download_object"),
      ).toBe(true);
    });

    const row = Array.from(
      document.querySelectorAll<HTMLDivElement>(".transfer-item"),
    ).find((entry) => entry.textContent?.includes("cancel-me.txt"));
    (row?.querySelector(".transfer-cancel") as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(events).toEqual([
        "cancel-signal",
        "transfer-stopped",
        "scratch-discarded",
        "checkpoint-removed",
      ]);
    });
    expect(mockInvoke).toHaveBeenCalledWith("transfer_checkpoint_remove", {
      checkpointId: expect.any(String),
      recoverySession: TEST_RECOVERY_SESSION,
    });
    expect(
      (document.getElementById("transfer-list") as HTMLDivElement).textContent,
    ).toContain("Cancelled");
  });

  it("retains paused recovery state when cancellation cleanup fails", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    state.currentSettings.enableTransferResume = true;
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();

    let stopDownload = () => {};
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "path_exists" || cmd === "object_exists") return false;
      if (cmd === "head_object") return { content_length: 1 };
      if (cmd === "download_object") {
        return new Promise<number>((_resolve, reject) => {
          stopDownload = () => reject(new Error("Transfer cancelled"));
        });
      }
      if (cmd === "cancel_transfer") {
        stopDownload();
        return undefined;
      }
      if (cmd === "discard_download_scratch") {
        throw new Error("scratch busy");
      }
      return undefined;
    });

    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "docs/retain-me.txt",
        destination: "C:\\tmp\\retain-me.txt",
        destinationToken: "test-grant",
      },
    ]);
    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "download_object"),
      ).toBe(true);
    });
    const row = Array.from(
      document.querySelectorAll<HTMLDivElement>(".transfer-item"),
    ).find((entry) => entry.textContent?.includes("retain-me.txt"));
    (row?.querySelector(".transfer-cancel") as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("Cancellation cleanup failed");
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "transfer_checkpoint_remove",
      expect.anything(),
    );
    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(
          ([cmd, payload]) =>
            cmd === "save_transfer_manifest" &&
            typeof payload === "object" &&
            payload !== null &&
            String((payload as { json?: unknown }).json).includes(
              "retain-me.txt",
            ),
        ),
      ).toBe(true);
    });
    const manifestSave = [...mockInvoke.mock.calls]
      .reverse()
      .find(
        ([cmd, payload]) =>
          cmd === "save_transfer_manifest" &&
          typeof payload === "object" &&
          payload !== null &&
          String((payload as { json?: unknown }).json).includes(
            "retain-me.txt",
          ),
      );
    expect(manifestSave?.[1]).toEqual(
      expect.objectContaining({ recoverySession: TEST_RECOVERY_SESSION }),
    );
    const manifest = JSON.parse(
      String(
        (manifestSave?.[1] as { json?: unknown } | undefined)?.json ?? "{}",
      ),
    ) as { items?: Array<{ paused?: boolean; destination?: string }> };
    expect(manifest.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          paused: true,
          destination: "C:\\tmp\\retain-me.txt",
        }),
      ]),
    );
  });

  it("updates progress via transfer events and cleans up listeners on dispose", async () => {
    let uploadProgressCb: (event: { payload: unknown }) => void = () => {};
    let downloadProgressCb: (event: { payload: unknown }) => void = () => {};
    const unlistenUpload = vi.fn(() => undefined);
    const unlistenDownload = vi.fn(() => undefined);
    mockListen.mockImplementation(async (event, callback) => {
      if (event === "upload-progress") {
        uploadProgressCb = callback as (event: { payload: unknown }) => void;
        return unlistenUpload;
      }
      downloadProgressCb = callback as (event: { payload: unknown }) => void;
      return unlistenDownload;
    });

    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 2;
    let resolveUpload = () => {};
    let resolveDownload = () => {};
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "upload_object") {
        return new Promise<void>((resolve) => {
          resolveUpload = resolve;
        });
      }
      if (cmd === "download_object") {
        return new Promise<number>((resolve) => {
          resolveDownload = () => resolve(50);
        });
      }
      return undefined;
    });
    await transfers.initTransferQueueUI();

    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\progress-upload.txt")],
      "uploads/",
    );
    await flushMicrotasks(4);
    uploadProgressCb({
      payload: { transfer_id: 1, bytes_sent: 50, total_bytes: 100 },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "docs/progress-download.txt",
        destination: "C:\\tmp\\progress-download.txt",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(4);
    downloadProgressCb({
      payload: { transfer_id: 2, bytes_sent: 25, total_bytes: 50 },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(
      (document.getElementById("transfer-list") as HTMLDivElement).textContent,
    ).toContain("50%");

    resolveUpload();
    resolveDownload();
    await flushMicrotasks(4);

    await transfers.disposeTransferQueueUI();
    expect(unlistenUpload).toHaveBeenCalledTimes(1);
    expect(unlistenDownload).toHaveBeenCalledTimes(1);
  });

  it("covers drawer toggle, folder enqueue filtering, and transfer validation errors", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    await transfers.initTransferQueueUI();

    transfers.toggleTransferQueue();
    expect(
      (document.getElementById("bottom-drawer") as HTMLDivElement).hidden,
    ).toBe(false);

    // Folder entries carry their stat'ed size, but the backend returns the
    // stat'ed file size as a u64 so verification adopts it: return 2 while
    // the queued entry starts at 1, so a missing totalBytes update would
    // fail verification (expected 1, found 2).
    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "object_exists" || cmd === "path_exists") return false;
      if (cmd === "upload_object") return 2;
      if (cmd === "download_object") return 1234;
      if (cmd === "head_object") {
        const key =
          payload &&
          typeof payload === "object" &&
          "key" in (payload as Record<string, unknown>)
            ? String((payload as Record<string, unknown>).key)
            : "";
        if (key.endsWith("nested/a.txt")) return { content_length: 2 };
        return { content_length: 0 };
      }
      return undefined;
    });
    transfers.enqueueFolderEntries(
      [
        {
          file_path: "C:\\tmp\\a.txt",
          relative_path: "/nested/a.txt",
          size: 1,
          file_token: "test-grant-nested",
        },
        {
          file_path: "C:\\tmp\\skip.txt",
          relative_path: "",
          size: 1,
          file_token: "test-grant-skip",
        },
      ],
      "pref/",
    );
    await flushMicrotasks(8);
    expect(mockInvoke).toHaveBeenCalledWith(
      "upload_object",
      expect.objectContaining({ key: "pref/nested/a.txt" }),
    );
    expect(
      (document.getElementById("transfer-list") as HTMLDivElement).textContent,
    ).not.toContain("Verification failed");

    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "docs/no-destination.txt",
        destination: "",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(8);
    expect(
      (document.getElementById("transfer-list") as HTMLDivElement).textContent,
    ).toContain("no-destination.txt");
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "download_object",
      expect.objectContaining({ key: "docs/no-destination.txt" }),
    );

    transfers.enqueuePaths([uploadSelection("")], "");
    await flushMicrotasks(8);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      (document.getElementById("transfer-list") as HTMLDivElement).textContent,
    ).toContain("No upload source available");
  });

  it("covers empty-queue visibility guard and unknown content-type fallback", async () => {
    const transfers = await loadTransfersModule();
    await transfers.initTransferQueueUI();

    transfers.showTransferQueue();
    expect(
      (document.getElementById("bottom-drawer") as HTMLDivElement).hidden,
    ).toBe(true);

    transfers.enqueuePaths([uploadSelection("C:\\tmp\\noext")], "uploads/");
    await flushMicrotasks(4);
    expect(mockInvoke).toHaveBeenCalledWith(
      "upload_object",
      expect.objectContaining({
        uploadToken: uploadSelection("C:\\tmp\\noext").token,
        contentType: "application/octet-stream",
      }),
    );
  });

  it("covers cancel-click guard clauses and unknown transfer id cancellation", async () => {
    const transfers = await loadTransfersModule();
    await transfers.initTransferQueueUI();
    const list = document.getElementById("transfer-list") as HTMLDivElement;

    list.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    const detachedCancel = document.createElement("button");
    detachedCancel.className = "transfer-cancel";
    list.appendChild(detachedCancel);
    detachedCancel.click();

    const zeroRow = document.createElement("div");
    zeroRow.className = "transfer-item";
    zeroRow.dataset.id = "0";
    const zeroCancel = document.createElement("button");
    zeroCancel.className = "transfer-cancel";
    zeroRow.appendChild(zeroCancel);
    list.appendChild(zeroRow);
    zeroCancel.click();

    const missingRow = document.createElement("div");
    missingRow.className = "transfer-item";
    missingRow.dataset.id = "999";
    const missingCancel = document.createElement("button");
    missingCancel.className = "transfer-cancel";
    missingRow.appendChild(missingCancel);
    list.appendChild(missingRow);
    missingCancel.click();
    await flushMicrotasks(2);

    expect(mockInvoke).not.toHaveBeenCalledWith(
      "cancel_transfer",
      expect.anything(),
    );
  });

  it("covers processing re-entry, requestAnimationFrame fallback, and download filename fallback", async () => {
    let uploadProgressCb: (event: { payload: unknown }) => void = () => {};
    mockListen.mockImplementation(async (event, callback) => {
      if (event === "upload-progress") {
        uploadProgressCb = callback as (event: { payload: unknown }) => void;
      }
      return () => undefined;
    });
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    await transfers.initTransferQueueUI();

    const rafValue = window.requestAnimationFrame;
    Object.defineProperty(window, "requestAnimationFrame", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    let resolveUpload = () => {};
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "upload_object") {
        return new Promise<void>((resolve) => {
          resolveUpload = resolve;
        });
      }
      if (cmd === "download_object") return 10;
      return undefined;
    });

    transfers.enqueuePaths([uploadSelection("C:\\tmp\\first.txt")], "uploads/");
    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\second.txt")],
      "uploads/",
    );
    uploadProgressCb({
      payload: { transfer_id: 1, bytes_sent: 1, total_bytes: 2 },
    });
    uploadProgressCb({
      payload: { transfer_id: 1, bytes_sent: 2, total_bytes: 2 },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    resolveUpload();
    await flushMicrotasks(5);

    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "docs/folder/",
        destination: "C:\\tmp\\folder",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(4);
    expect(
      (document.getElementById("transfer-list") as HTMLDivElement).textContent,
    ).toContain("docs/folder/");

    Object.defineProperty(window, "requestAnimationFrame", {
      value: rafValue,
      configurable: true,
      writable: true,
    });
  });

  it("durably saves copy identities before exact source deletion", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    const receipt = {
      source_key: "source/file.txt",
      source_etag: '"source-etag"',
      source_fingerprint: TEST_SOURCE_FINGERPRINT,
      source_acl_fingerprint: TEST_SOURCE_ACL_FINGERPRINT,
      source_tag_fingerprint: TEST_SOURCE_TAG_FINGERPRINT,
      source_version_id: "source-version-1",
      destination_key: "archive/file.txt",
      destination_etag: '"destination-etag"',
      destination_fingerprint: TEST_DESTINATION_FINGERPRINT,
      destination_acl_fingerprint: TEST_DESTINATION_ACL_FINGERPRINT,
      destination_tag_fingerprint: TEST_DESTINATION_TAG_FINGERPRINT,
      destination_version_id: null,
      ownership_ambiguous: false,
    };

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "copy_object_to") return receipt;
      if (cmd === "save_transfer_manifest") return undefined;
      if (cmd === "delete_copied_objects") return 1;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueCopyMoveEntries([
      {
        operation: "move",
        sourceBucket: "source-bucket",
        sourceKey: receipt.source_key,
        fileName: "file.txt",
        destinationBucket: "destination-bucket",
        destinationKey: receipt.destination_key,
      },
    ]);

    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "delete_copied_objects"),
      ).toBe(true);
    });

    expect(mockInvoke).toHaveBeenCalledWith(
      "copy_object_to",
      expect.objectContaining({
        transferId: expect.any(Number),
        requireImmutableSourceVersion: false,
        automaticMove: true,
      }),
    );
    expect(mockInvoke).toHaveBeenCalledWith("delete_copied_objects", {
      srcBucket: "source-bucket",
      dstBucket: "destination-bucket",
      receipts: [receipt],
      transferId: expect.any(Number),
      connectionId: "test-connection",
    });
    const markerSaveIndex = mockInvoke.mock.calls.findIndex(
      ([cmd, payload]) =>
        cmd === "save_transfer_manifest" &&
        typeof payload === "object" &&
        payload !== null &&
        String((payload as { json?: unknown }).json).includes(
          '"movePhase":"copied"',
        ) &&
        String((payload as { json?: unknown }).json).includes(
          '"destination_etag":"\\"destination-etag\\""',
        ),
    );
    const deleteIndex = mockInvoke.mock.calls.findIndex(
      ([cmd]) => cmd === "delete_copied_objects",
    );
    expect(markerSaveIndex).toBeGreaterThanOrEqual(0);
    expect(mockInvoke.mock.calls[markerSaveIndex]?.[1]).toEqual(
      expect.objectContaining({ recoverySession: TEST_RECOVERY_SESSION }),
    );
    const markerPayload = mockInvoke.mock.calls[markerSaveIndex]?.[1] as {
      json: string;
    };
    const markerManifest = JSON.parse(markerPayload.json) as {
      version: number;
      items: Array<{ receipts?: Array<Record<string, unknown>> }>;
    };
    expect(markerManifest.version).toBe(6);
    expect(markerManifest.items[0]?.receipts?.[0]).toEqual(
      expect.objectContaining({
        source_fingerprint: TEST_SOURCE_FINGERPRINT,
        source_acl_fingerprint: TEST_SOURCE_ACL_FINGERPRINT,
        source_tag_fingerprint: TEST_SOURCE_TAG_FINGERPRINT,
        destination_fingerprint: TEST_DESTINATION_FINGERPRINT,
        destination_acl_fingerprint: TEST_DESTINATION_ACL_FINGERPRINT,
        destination_tag_fingerprint: TEST_DESTINATION_TAG_FINGERPRINT,
      }),
    );
    expect(deleteIndex).toBeGreaterThan(markerSaveIndex);
  });

  it("keeps a cancelled move awaiting source deletion as a recoverable failure", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    const receipt = {
      source_key: "source/file.txt",
      source_etag: '"source-etag"',
      source_fingerprint: TEST_SOURCE_FINGERPRINT,
      source_acl_fingerprint: TEST_SOURCE_ACL_FINGERPRINT,
      source_tag_fingerprint: TEST_SOURCE_TAG_FINGERPRINT,
      source_version_id: "source-version-1",
      destination_key: "archive/file.txt",
      destination_etag: '"destination-etag"',
      destination_fingerprint: TEST_DESTINATION_FINGERPRINT,
      destination_acl_fingerprint: TEST_DESTINATION_ACL_FINGERPRINT,
      destination_tag_fingerprint: TEST_DESTINATION_TAG_FINGERPRINT,
      destination_version_id: null,
      ownership_ambiguous: false,
    };
    let deleteStarted = false;
    let rejectDelete = (_err: Error) => {};
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "copy_object_to") return receipt;
      if (cmd === "save_transfer_manifest") return undefined;
      if (cmd === "delete_copied_objects") {
        deleteStarted = true;
        return new Promise<number>((_resolve, reject) => {
          rejectDelete = reject;
        });
      }
      if (cmd === "cancel_transfer") return undefined;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueCopyMoveEntries([
      {
        operation: "move",
        sourceBucket: "source-bucket",
        sourceKey: receipt.source_key,
        fileName: "file.txt",
        destinationBucket: "destination-bucket",
        destinationKey: receipt.destination_key,
      },
    ]);
    await vi.waitFor(() => expect(deleteStarted).toBe(true));

    const row = Array.from(
      document.querySelectorAll<HTMLDivElement>(".transfer-item"),
    ).find((entry) => entry.textContent?.includes("file.txt"));
    (row?.querySelector(".transfer-cancel") as HTMLButtonElement).click();
    rejectDelete(new Error("Transfer cancelled"));

    const list = document.getElementById("transfer-list") as HTMLDivElement;
    await vi.waitFor(() => {
      expect(list.textContent).toContain("Failed");
    });
    expect(list.textContent).toContain("source deletion");
    expect(
      mockInvoke.mock.calls.some(
        ([cmd, payload]) =>
          cmd === "save_transfer_manifest" &&
          typeof payload === "object" &&
          payload !== null &&
          String((payload as { json?: unknown }).json).includes(
            '"failed":true',
          ) &&
          String((payload as { json?: unknown }).json).includes(
            '"movePhase":"copied"',
          ) &&
          String((payload as { json?: unknown }).json).includes(
            '"source_key":"source/file.txt"',
          ),
      ),
    ).toBe(true);
  });

  it("refuses malformed fresh receipts before persistence or deletion", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    const malformedReceipt = {
      source_key: "source/file.txt",
      source_etag: '"source-etag"',
      source_fingerprint: TEST_SOURCE_FINGERPRINT,
      source_acl_fingerprint: TEST_SOURCE_ACL_FINGERPRINT,
      source_version_id: "source-version-1",
      destination_key: "archive/file.txt",
      destination_etag: '"destination-etag"',
      destination_fingerprint: TEST_DESTINATION_FINGERPRINT,
      destination_acl_fingerprint: TEST_DESTINATION_ACL_FINGERPRINT,
      destination_tag_fingerprint: TEST_DESTINATION_TAG_FINGERPRINT,
      destination_version_id: null,
    };

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "copy_object_to") return malformedReceipt;
      if (cmd === "save_transfer_manifest") return undefined;
      if (cmd === "delete_copied_objects") return 1;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueCopyMoveEntries([
      {
        operation: "move",
        sourceBucket: "source-bucket",
        sourceKey: malformedReceipt.source_key,
        fileName: "file.txt",
        destinationBucket: "destination-bucket",
        destinationKey: malformedReceipt.destination_key,
      },
    ]);

    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("incomplete source/destination safety fingerprints");
    });
    expect(
      mockInvoke.mock.calls.some(
        ([cmd, payload]) =>
          cmd === "save_transfer_manifest" &&
          typeof payload === "object" &&
          payload !== null &&
          String((payload as { json?: unknown }).json).includes(
            '"movePhase":"copied"',
          ),
      ),
    ).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "delete_copied_objects",
      expect.anything(),
    );
  });

  it("surfaces move versioning preflight refusal without persisting copied authority", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "copy_object_to") {
        throw new Error(
          "Automatic move requires object versioning; no destination was changed.",
        );
      }
      if (cmd === "save_transfer_manifest") return undefined;
      if (cmd === "delete_copied_objects") return 1;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueCopyMoveEntries([
      {
        operation: "move",
        sourceBucket: "source-bucket",
        sourceKey: "source/file.txt",
        fileName: "file.txt",
        destinationBucket: "destination-bucket",
        destinationKey: "archive/file.txt",
      },
    ]);

    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("requires object versioning");
    });
    expect(mockInvoke).toHaveBeenCalledWith(
      "copy_object_to",
      expect.objectContaining({
        requireImmutableSourceVersion: false,
        automaticMove: true,
      }),
    );
    expect(
      mockInvoke.mock.calls.some(
        ([cmd, payload]) =>
          cmd === "save_transfer_manifest" &&
          typeof payload === "object" &&
          payload !== null &&
          String((payload as { json?: unknown }).json).includes(
            '"movePhase":"copied"',
          ),
      ),
    ).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "delete_copied_objects",
      expect.anything(),
    );
  });

  it("keeps the bound session for source deletion after a mid-move reconnect", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    const receipt = {
      source_key: "source/file.txt",
      source_etag: '"source-etag"',
      source_fingerprint: TEST_SOURCE_FINGERPRINT,
      source_acl_fingerprint: TEST_SOURCE_ACL_FINGERPRINT,
      source_tag_fingerprint: TEST_SOURCE_TAG_FINGERPRINT,
      source_version_id: "source-version-1",
      destination_key: "archive/file.txt",
      destination_etag: '"destination-etag"',
      destination_fingerprint: TEST_DESTINATION_FINGERPRINT,
      destination_acl_fingerprint: TEST_DESTINATION_ACL_FINGERPRINT,
      destination_tag_fingerprint: TEST_DESTINATION_TAG_FINGERPRINT,
      destination_version_id: null,
      ownership_ambiguous: false,
    };

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "copy_object_to") {
        state.connectionId = "reconnected-session";
        state.connectionIdentity = "test-identity";
        return receipt;
      }
      if (cmd === "save_transfer_manifest") return undefined;
      if (cmd === "delete_copied_objects") return 1;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueCopyMoveEntries([
      {
        operation: "move",
        sourceBucket: "source-bucket",
        sourceKey: receipt.source_key,
        fileName: "file.txt",
        destinationBucket: "destination-bucket",
        destinationKey: receipt.destination_key,
      },
    ]);

    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "delete_copied_objects"),
      ).toBe(true);
    });

    expect(mockInvoke).toHaveBeenCalledWith("copy_object_to", {
      srcBucket: "source-bucket",
      srcKey: receipt.source_key,
      dstBucket: "destination-bucket",
      dstKey: receipt.destination_key,
      overwrite: false,
      transferId: expect.any(Number),
      requireImmutableSourceVersion: false,
      automaticMove: true,
      connectionId: "test-connection",
    });
    expect(mockInvoke).toHaveBeenCalledWith("delete_copied_objects", {
      srcBucket: "source-bucket",
      dstBucket: "destination-bucket",
      receipts: [receipt],
      transferId: expect.any(Number),
      connectionId: "test-connection",
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "delete_copied_objects",
      expect.objectContaining({ connectionId: "reconnected-session" }),
    );
  });

  it("deletes prefix-move sources using collected copy receipts", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    const receipt = {
      source_key: "docs/folder/file.txt",
      source_etag: '"source-etag"',
      source_fingerprint: TEST_SOURCE_FINGERPRINT,
      source_acl_fingerprint: TEST_SOURCE_ACL_FINGERPRINT,
      source_tag_fingerprint: TEST_SOURCE_TAG_FINGERPRINT,
      source_version_id: "source-version-1",
      destination_key: "archive/folder/file.txt",
      destination_etag: '"destination-etag"',
      destination_fingerprint: TEST_DESTINATION_FINGERPRINT,
      destination_acl_fingerprint: TEST_DESTINATION_ACL_FINGERPRINT,
      destination_tag_fingerprint: TEST_DESTINATION_TAG_FINGERPRINT,
      destination_version_id: null,
      ownership_ambiguous: false,
    };

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "list_objects") {
        return {
          objects: [],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      if (cmd === "copy_prefix_to") return [receipt];
      if (cmd === "save_transfer_manifest") return undefined;
      if (cmd === "delete_copied_objects") return 1;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueCopyMoveEntries([
      {
        operation: "move",
        sourceBucket: "source-bucket",
        sourcePrefix: "docs/folder/",
        fileName: "folder",
        destinationBucket: "destination-bucket",
        destinationPrefix: "archive/folder/",
      },
    ]);

    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "delete_copied_objects"),
      ).toBe(true);
    });

    expect(mockInvoke).toHaveBeenCalledWith(
      "copy_prefix_to",
      expect.objectContaining({
        srcPrefix: "docs/folder/",
        dstPrefix: "archive/folder/",
        overwrite: false,
        connectionId: "test-connection",
        collectReceipts: true,
      }),
    );
    expect(mockInvoke).toHaveBeenCalledWith("delete_copied_objects", {
      srcBucket: "source-bucket",
      dstBucket: "destination-bucket",
      receipts: [receipt],
      transferId: expect.any(Number),
      connectionId: "test-connection",
    });
  });

  it("does not delete prefix-move sources when copy returns no receipts", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "list_objects") {
        return {
          objects: [],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      if (cmd === "copy_prefix_to") return [];
      if (cmd === "save_transfer_manifest") return undefined;
      if (cmd === "delete_copied_objects") return 1;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueCopyMoveEntries([
      {
        operation: "move",
        sourceBucket: "source-bucket",
        sourcePrefix: "docs/empty/",
        fileName: "empty",
        destinationBucket: "destination-bucket",
        destinationPrefix: "archive/empty/",
      },
    ]);

    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "copy_prefix_to"),
      ).toBe(true);
    });
    await flushMicrotasks(8);
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "delete_copied_objects",
      expect.anything(),
    );
  });

  it("refuses queued transfers after reconnecting a different account", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 0;

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "copy_object_to") {
        throw new Error("copy must not run against a different account");
      }
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueCopyMoveEntries([
      {
        operation: "copy",
        sourceBucket: "source-bucket",
        sourceKey: "docs/file.txt",
        fileName: "file.txt",
        destinationBucket: "destination-bucket",
        destinationKey: "archive/file.txt",
      },
    ]);

    state.connectionId = "other-connection";
    state.connectionIdentity = "other-identity";
    state.currentSettings.maxConcurrentTransfers = 1;
    transfers.enqueueCopyMoveEntries([]);

    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("Connection changed");
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "copy_object_to",
      expect.anything(),
    );
  });

  it("refuses source deletion when the durable move marker cannot be saved", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    const receipt = {
      source_key: "source/file.txt",
      source_etag: '"source-etag"',
      source_fingerprint: TEST_SOURCE_FINGERPRINT,
      source_acl_fingerprint: TEST_SOURCE_ACL_FINGERPRINT,
      source_tag_fingerprint: TEST_SOURCE_TAG_FINGERPRINT,
      source_version_id: "source-version-1",
      destination_key: "archive/file.txt",
      destination_etag: '"destination-etag"',
      destination_fingerprint: TEST_DESTINATION_FINGERPRINT,
      destination_acl_fingerprint: TEST_DESTINATION_ACL_FINGERPRINT,
      destination_tag_fingerprint: TEST_DESTINATION_TAG_FINGERPRINT,
      destination_version_id: null,
      ownership_ambiguous: false,
    };

    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "copy_object_to") return receipt;
      if (
        cmd === "save_transfer_manifest" &&
        typeof payload === "object" &&
        payload !== null &&
        String((payload as { json?: unknown }).json).includes(
          '"movePhase":"copied"',
        )
      ) {
        throw new Error(
          "Transfer recovery session is stale or missing; reload the application.",
        );
      }
      if (cmd === "delete_copied_objects") return 1;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueCopyMoveEntries([
      {
        operation: "move",
        sourceBucket: "source-bucket",
        sourceKey: receipt.source_key,
        fileName: "file.txt",
        destinationBucket: "destination-bucket",
        destinationKey: receipt.destination_key,
      },
    ]);

    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("reload the application");
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "delete_copied_objects",
      expect.anything(),
    );
  });

  it("handles missing transfer list and safe dispose before initialization", async () => {
    const transfers = await loadTransfersModule();
    await transfers.disposeTransferQueueUI();

    document.getElementById("transfer-list")?.remove();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    await transfers.initTransferQueueUI();
    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\headless.txt")],
      "uploads/",
    );
    await flushMicrotasks(4);

    expect(mockInvoke).toHaveBeenCalledWith(
      "upload_object",
      expect.objectContaining({
        uploadToken: uploadSelection("C:\\tmp\\headless.txt").token,
      }),
    );
  });

  it("covers unknown progress events, queued retention on clear, hide no-op, and browser-file uploads", async () => {
    let uploadProgressCb: (event: { payload: unknown }) => void = () => {};
    let downloadProgressCb: (event: { payload: unknown }) => void = () => {};
    mockListen.mockImplementation(async (event, callback) => {
      if (event === "upload-progress") {
        uploadProgressCb = callback as (event: { payload: unknown }) => void;
      } else {
        downloadProgressCb = callback as (event: { payload: unknown }) => void;
      }
      return () => undefined;
    });

    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    await transfers.initTransferQueueUI();
    transfers.hideTransferQueue();

    state.currentSettings.maxConcurrentTransfers = 0;
    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\queued-only.txt")],
      "uploads/",
    );
    await flushMicrotasks(3);
    uploadProgressCb({
      payload: { transfer_id: 1, bytes_sent: 0, total_bytes: 0 },
    });
    downloadProgressCb({
      payload: { transfer_id: 1, bytes_sent: 0, total_bytes: 0 },
    });
    uploadProgressCb({
      payload: { transfer_id: 999, bytes_sent: 1, total_bytes: 1 },
    });
    downloadProgressCb({
      payload: { transfer_id: 999, bytes_sent: 1, total_bytes: 1 },
    });
    transfers.clearCompletedTransfers();
    expect(
      (document.getElementById("transfer-toggle") as HTMLButtonElement).hidden,
    ).toBe(false);

    state.currentSettings.maxConcurrentTransfers = 1;
    const pseudoFile = {
      name: "path-backed.txt",
      size: 5,
      path: "C:\\tmp\\path-backed.txt",
      arrayBuffer: async () => new ArrayBuffer(5),
    } as unknown as File;
    transfers.enqueueFiles([pseudoFile], "direct/");
    await flushMicrotasks(12);

    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(
          ([cmd, payload]) =>
            cmd === "upload_object_bytes" &&
            typeof payload === "object" &&
            payload !== null &&
            (payload as { key?: string }).key === "direct/path-backed.txt",
        ),
      ).toBe(true);
    });
  });
});

describe("transfer recovery ownership", () => {
  const recoveredDownload = (
    version: 3 | 4 | 5 | 6,
    withIdentity: boolean,
  ) => ({
    version,
    items: [
      {
        operation: "download",
        bucket: "bucket-a",
        fileName: "recovered.txt",
        filePath: "",
        key: "docs/recovered.txt",
        destination: "C:\\tmp\\recovered.txt",
        size: 5,
        totalBytes: 5,
        attempt: 1,
        maxAttempts: 3,
        conflictResolution: "replace",
        ...(withIdentity
          ? {
              connectionId: "previous-session",
              connectionIdentity: "test-identity",
            }
          : {}),
      },
    ],
  });

  const recoveredReceipt = {
    source_key: "source/recovered.txt",
    source_etag: '"source-old"',
    source_fingerprint: TEST_SOURCE_FINGERPRINT,
    source_acl_fingerprint: TEST_SOURCE_ACL_FINGERPRINT,
    source_tag_fingerprint: TEST_SOURCE_TAG_FINGERPRINT,
    source_version_id: "source-version-1",
    destination_key: "archive/recovered.txt",
    destination_etag: '"destination-old"',
    destination_fingerprint: TEST_DESTINATION_FINGERPRINT,
    destination_acl_fingerprint: TEST_DESTINATION_ACL_FINGERPRINT,
    destination_tag_fingerprint: TEST_DESTINATION_TAG_FINGERPRINT,
    destination_version_id: null,
    ownership_ambiguous: false,
  };

  const recoveredMove = (version: 1 | 2 | 3 | 4 | 5 | 6, receipt: object) => ({
    version,
    items: [
      {
        operation: "move",
        bucket: "source-bucket",
        fileName: "recovered.txt",
        filePath: "",
        key: recoveredReceipt.source_key,
        sourceBucket: "source-bucket",
        sourceKey: recoveredReceipt.source_key,
        destinationBucket: "destination-bucket",
        destinationKey: recoveredReceipt.destination_key,
        size: 5,
        totalBytes: 5,
        attempt: 1,
        maxAttempts: 1,
        conflictResolution: "replace",
        movePhase: "copied",
        receipts: [receipt],
        connectionId: "previous-session",
        connectionIdentity: "test-identity",
      },
    ],
  });

  it("hydrates while disconnected without running or clearing recovered work", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connectionId = "";
    state.connectionIdentity = "";
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div id="dialog-overlay"></div>',
    );
    mockShowChoiceDialog.mockResolvedValue("resume");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") {
        return {
          ...EMPTY_HYDRATION,
          manifest_json: JSON.stringify(recoveredDownload(5, true)),
        };
      }
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "discard_download_scratch") return undefined;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 5 };
      if (cmd === "download_object") return 5;
      return undefined;
    });

    await transfers.recoverPendingTransfers();
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "download_object",
      expect.anything(),
    );
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "clear_transfer_manifest",
      expect.anything(),
    );

    state.connected = true;
    state.connectionId = "new-session";
    state.connectionIdentity = "test-identity";
    await transfers.resumeRecoveredTransfersAfterConnect();
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith(
        "download_object",
        expect.objectContaining({
          connectionId: "new-session",
          key: "docs/recovered.txt",
        }),
      );
    });
  });

  it("rejects a re-selected upload whose name does not match the manifest", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div id="dialog-overlay"></div>',
    );
    mockShowChoiceDialog.mockResolvedValue("resume");
    const manifest = {
      version: 6,
      items: [
        {
          operation: "upload",
          bucket: "bucket-a",
          fileName: "photo.png",
          filePath: "/tmp/photo.png",
          key: "uploads/photo.png",
          size: 3,
          totalBytes: 3,
          attempt: 1,
          maxAttempts: 1,
          conflictResolution: "replace",
          connectionId: "previous-session",
          connectionIdentity: "test-identity",
        },
      ],
    };
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") {
        return {
          recovery_session: TEST_RECOVERY_SESSION,
          manifest_json: JSON.stringify(manifest),
          legacy_import_allowed: false,
        };
      }
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      return undefined;
    });
    mockPickUploadFiles.mockResolvedValue([
      {
        token: "wrong-grant",
        path: "/tmp/other.png",
        name: "other.png",
        isDir: false,
        directoryToken: null,
        directoryPath: null,
      },
    ]);

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    await vi.waitFor(() => {
      expect(
        document.getElementById("transfer-list")?.textContent ?? "",
      ).toContain("does not match the recovered upload");
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "upload_object",
      expect.anything(),
    );
    expect(document.querySelector('[data-action="reselect"]')).not.toBeNull();
  });

  it("holds queued retries while disconnected instead of failing them", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connectionId = "";
    state.connectionIdentity = "";
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div id="dialog-overlay"></div>',
    );
    mockShowChoiceDialog.mockResolvedValue("resume");
    const recoveredFailed = recoveredDownload(6, true);
    const failedManifest = {
      ...recoveredFailed,
      items: [
        {
          ...recoveredFailed.items[0],
          failed: true,
          error: "Access denied",
        },
      ],
    };
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") {
        return {
          ...EMPTY_HYDRATION,
          manifest_json: JSON.stringify(failedManifest),
        };
      }
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "discard_download_scratch") return undefined;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 5 };
      if (cmd === "download_object") return 5;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    const list = document.getElementById("transfer-list") as HTMLDivElement;
    expect(list.textContent).toContain("Failed");

    transfers.retryFailedTransfers();
    await new Promise<void>((resolve) =>
      window.requestAnimationFrame(() => resolve()),
    );
    expect(list.textContent).toContain("Connect to resume");
    expect(list.textContent).not.toContain("Failed");
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "download_object",
      expect.anything(),
    );

    window.dispatchEvent(new Event("online"));
    await flushMicrotasks(4);
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "download_object",
      expect.anything(),
    );

    state.connected = true;
    state.connectionId = "new-session";
    state.connectionIdentity = "test-identity";
    await transfers.resumeRecoveredTransfersAfterConnect();
    await vi.waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith(
        "download_object",
        expect.objectContaining({
          connectionId: "new-session",
          key: "docs/recovered.txt",
        }),
      );
    });
  });

  it("keeps receipts when a queued recovered move is cancelled before deletion", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 0;
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div id="dialog-overlay"></div>',
    );
    mockShowChoiceDialog.mockResolvedValue("resume");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") {
        return {
          ...EMPTY_HYDRATION,
          manifest_json: JSON.stringify(recoveredMove(6, recoveredReceipt)),
        };
      }
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "save_transfer_manifest") return undefined;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    const row = Array.from(
      document.querySelectorAll<HTMLDivElement>(".transfer-item"),
    ).find((entry) => entry.textContent?.includes("recovered.txt"));
    expect(row?.textContent).toContain("Queued");
    (row?.querySelector(".transfer-cancel") as HTMLButtonElement).click();

    const list = document.getElementById("transfer-list") as HTMLDivElement;
    await vi.waitFor(() => {
      expect(list.textContent).toContain("Failed");
    });
    expect(list.textContent).toContain("source deletion");
    expect(
      mockInvoke.mock.calls.some(
        ([cmd, payload]) =>
          cmd === "save_transfer_manifest" &&
          typeof payload === "object" &&
          payload !== null &&
          String((payload as { json?: unknown }).json).includes(
            '"failed":true',
          ) &&
          String((payload as { json?: unknown }).json).includes(
            '"movePhase":"copied"',
          ) &&
          String((payload as { json?: unknown }).json).includes(
            '"source_key":"source/recovered.txt"',
          ),
      ),
    ).toBe(true);
  });

  it.each([1, 2, 3, 4, 5] as const)(
    "drops copied deletion authority from v%s manifests and recopies",
    async (version) => {
      const transfers = await loadTransfersModule();
      document.body.insertAdjacentHTML(
        "beforeend",
        '<div id="dialog-overlay"></div>',
      );
      mockShowChoiceDialog.mockResolvedValue("resume");
      const freshReceipt = {
        ...recoveredReceipt,
        source_etag: '"source-fresh"',
        source_fingerprint: "4".repeat(64),
        source_acl_fingerprint: "5".repeat(64),
        source_tag_fingerprint: "6".repeat(64),
        destination_etag: '"destination-fresh"',
      };
      mockInvoke.mockImplementation(async (cmd) => {
        if (cmd === "load_transfer_manifest") {
          return {
            ...EMPTY_HYDRATION,
            manifest_json: JSON.stringify(
              recoveredMove(version, recoveredReceipt),
            ),
          };
        }
        if (cmd === "transfer_checkpoint_gc") return 0;
        if (cmd === "object_exists") return false;
        if (cmd === "copy_object_to") return freshReceipt;
        if (cmd === "save_transfer_manifest") return undefined;
        if (cmd === "delete_copied_objects") return 1;
        return undefined;
      });

      await transfers.recoverPendingTransfers();
      await vi.waitFor(() => {
        expect(
          mockInvoke.mock.calls.some(
            ([cmd]) => cmd === "delete_copied_objects",
          ),
        ).toBe(true);
      });

      const copyIndex = mockInvoke.mock.calls.findIndex(
        ([cmd]) => cmd === "copy_object_to",
      );
      const deleteIndex = mockInvoke.mock.calls.findIndex(
        ([cmd]) => cmd === "delete_copied_objects",
      );
      expect(copyIndex).toBeGreaterThanOrEqual(0);
      expect(deleteIndex).toBeGreaterThan(copyIndex);
      expect(mockInvoke).toHaveBeenCalledWith(
        "delete_copied_objects",
        expect.objectContaining({ receipts: [freshReceipt] }),
      );
    },
  );

  it("resumes a copied move from a complete v6 receipt without recopying", async () => {
    const transfers = await loadTransfersModule();
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div id="dialog-overlay"></div>',
    );
    mockShowChoiceDialog.mockResolvedValue("resume");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") {
        return {
          ...EMPTY_HYDRATION,
          manifest_json: JSON.stringify(recoveredMove(6, recoveredReceipt)),
        };
      }
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "delete_copied_objects") return 1;
      return undefined;
    });

    await transfers.recoverPendingTransfers();
    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "delete_copied_objects"),
      ).toBe(true);
    });
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "copy_object_to",
      expect.anything(),
    );
    expect(mockInvoke).toHaveBeenCalledWith(
      "delete_copied_objects",
      expect.objectContaining({ receipts: [recoveredReceipt] }),
    );
  });

  it.each([
    [
      "missing destination tag fingerprint",
      (({ destination_tag_fingerprint: _missing, ...receipt }) => receipt)(
        recoveredReceipt,
      ),
    ],
    ["empty source version", { ...recoveredReceipt, source_version_id: "" }],
  ] as const)(
    "drops malformed v6 copied authority (%s) before source deletion",
    async (_case, malformedReceipt) => {
      const transfers = await loadTransfersModule();
      document.body.insertAdjacentHTML(
        "beforeend",
        '<div id="dialog-overlay"></div>',
      );
      mockShowChoiceDialog.mockResolvedValue("resume");
      const freshReceipt = {
        ...recoveredReceipt,
        source_etag: '"source-fresh"',
        destination_etag: '"destination-fresh"',
      };
      mockInvoke.mockImplementation(async (cmd) => {
        if (cmd === "load_transfer_manifest") {
          return {
            ...EMPTY_HYDRATION,
            manifest_json: JSON.stringify(recoveredMove(6, malformedReceipt)),
          };
        }
        if (cmd === "transfer_checkpoint_gc") return 0;
        if (cmd === "object_exists") return false;
        if (cmd === "copy_object_to") return freshReceipt;
        if (cmd === "save_transfer_manifest") return undefined;
        if (cmd === "delete_copied_objects") return 1;
        return undefined;
      });

      await transfers.recoverPendingTransfers();
      await vi.waitFor(() => {
        expect(
          mockInvoke.mock.calls.some(
            ([cmd]) => cmd === "delete_copied_objects",
          ),
        ).toBe(true);
      });
      const copyIndex = mockInvoke.mock.calls.findIndex(
        ([cmd]) => cmd === "copy_object_to",
      );
      const deleteIndex = mockInvoke.mock.calls.findIndex(
        ([cmd]) => cmd === "delete_copied_objects",
      );
      expect(copyIndex).toBeGreaterThanOrEqual(0);
      expect(deleteIndex).toBeGreaterThan(copyIndex);
      expect(mockInvoke).toHaveBeenCalledWith(
        "delete_copied_objects",
        expect.objectContaining({ receipts: [freshReceipt] }),
      );
    },
  );

  it("requires explicit durable account binding before a beta.4 manifest runs", async () => {
    const transfers = await loadTransfersModule();
    document.body.insertAdjacentHTML(
      "beforeend",
      '<div id="dialog-overlay"></div>',
    );
    mockShowChoiceDialog.mockResolvedValue("resume");
    mockShowConfirm.mockResolvedValue(true);
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") {
        return {
          ...EMPTY_HYDRATION,
          manifest_json: JSON.stringify(recoveredDownload(3, false)),
        };
      }
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "discard_download_scratch") return undefined;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 5 };
      if (cmd === "download_object") return 5;
      return undefined;
    });

    await transfers.recoverPendingTransfers();
    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "download_object"),
      ).toBe(true);
    });
    expect(mockShowChoiceDialog).toHaveBeenCalledTimes(1);
    expect(mockShowConfirm).toHaveBeenCalledTimes(1);
    expect(mockShowConfirm.mock.calls[0]?.[0]).toBe("Bind recovered transfers");
    const bindingSaveIndex = mockInvoke.mock.calls.findIndex(
      ([cmd, payload]) =>
        cmd === "save_transfer_manifest" &&
        typeof payload === "object" &&
        payload !== null &&
        String((payload as { json?: unknown }).json).includes(
          '"connectionIdentity":"test-identity"',
        ),
    );
    const downloadIndex = mockInvoke.mock.calls.findIndex(
      ([cmd]) => cmd === "download_object",
    );
    expect(bindingSaveIndex).toBeGreaterThanOrEqual(0);
    expect(downloadIndex).toBeGreaterThan(bindingSaveIndex);
  });

  describe("bind prompt while the session changes", () => {
    const legacyDownloadManifest = {
      ...EMPTY_HYDRATION,
      manifest_json: JSON.stringify(recoveredDownload(3, false)),
    };

    function legacyRecoveryInvoke(cmd: string): unknown {
      if (cmd === "load_transfer_manifest") return legacyDownloadManifest;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "discard_download_scratch") return undefined;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 5 };
      if (cmd === "download_object") return 5;
      return undefined;
    }

    /** Latest saved copy of the recovered row, as the durable manifest holds it. */
    function lastSavedRecoveredRow(): Record<string, unknown> | undefined {
      const saves = mockInvoke.mock.calls.filter(
        ([cmd]) => cmd === "save_transfer_manifest",
      );
      for (let i = saves.length - 1; i >= 0; i -= 1) {
        const payload = saves[i]?.[1] as { json?: unknown } | undefined;
        const manifest = JSON.parse(String(payload?.json ?? "{}")) as {
          items?: Array<Record<string, unknown>>;
        };
        const row = manifest.items?.find(
          (item) => item.key === "docs/recovered.txt",
        );
        if (row) return row;
      }
      return undefined;
    }

    async function answerBindPromptAfterSessionChange(
      mutateSession: (state: {
        connected: boolean;
        connectionId: string;
        connectionIdentity: string;
      }) => void,
    ): Promise<void> {
      const transfers = await loadTransfersModule();
      const { state } = await import("../state.ts");
      document.body.insertAdjacentHTML(
        "beforeend",
        '<div id="dialog-overlay"></div>',
      );
      mockShowChoiceDialog.mockResolvedValue("resume");
      let answerBindPrompt: (confirmed: boolean) => void = () => undefined;
      mockShowConfirm.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            answerBindPrompt = resolve;
          }),
      );
      mockInvoke.mockImplementation(async (cmd) =>
        legacyRecoveryInvoke(String(cmd)),
      );

      const recovering = transfers.recoverPendingTransfers();
      await vi.waitFor(() => expect(mockShowConfirm).toHaveBeenCalledTimes(1));
      // The user disconnects or switches account while the prompt is open.
      mutateSession(state);
      answerBindPrompt(true);
      await recovering;
    }

    it("keeps legacy rows unbound when the account changes while the prompt is open", async () => {
      await answerBindPromptAfterSessionChange((state) => {
        state.connectionId = "switched-session";
        state.connectionIdentity = "other-identity";
      });

      expect(mockInvoke).not.toHaveBeenCalledWith(
        "download_object",
        expect.anything(),
      );
      await vi.waitFor(() => {
        expect(lastSavedRecoveredRow()).toMatchObject({
          paused: true,
          legacyConnectionUnbound: true,
        });
      });
      const row = lastSavedRecoveredRow();
      expect(row?.connectionId).not.toBe("switched-session");
      expect(row?.connectionIdentity).toBeUndefined();
    });

    it("keeps legacy rows unbound when the app disconnects while the prompt is open", async () => {
      await answerBindPromptAfterSessionChange((state) => {
        state.connected = false;
      });

      expect(mockInvoke).not.toHaveBeenCalledWith(
        "download_object",
        expect.anything(),
      );
      await vi.waitFor(() => {
        expect(lastSavedRecoveredRow()).toMatchObject({
          paused: true,
          legacyConnectionUnbound: true,
        });
      });
      const row = lastSavedRecoveredRow();
      expect(row?.connectionId).toBeUndefined();
      expect(row?.connectionIdentity).toBeUndefined();
    });
  });

  it("keeps terminal failures in the durable manifest", async () => {
    const transfers = await loadTransfersModule();
    await transfers.recoverPendingTransfers();
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return false;
      if (cmd === "upload_object") throw new Error("provider unavailable");
      return undefined;
    });

    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\failed.txt")],
      "uploads/",
    );
    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(
          ([cmd, payload]) =>
            cmd === "save_transfer_manifest" &&
            typeof payload === "object" &&
            payload !== null &&
            String((payload as { json?: unknown }).json).includes(
              '"failed":true',
            ) &&
            String((payload as { json?: unknown }).json).includes("failed.txt"),
        ),
      ).toBe(true);
    });
  });

  it("clears a malformed legacy recovery dead end through an explicit discard", async () => {
    const transfers = await loadTransfersModule();
    localStorage.setItem("s3-sidekick.transfer-manifest.v1", "{not valid json");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") {
        return {
          recovery_session: TEST_RECOVERY_SESSION,
          manifest_json: "",
          legacy_import_allowed: true,
        };
      }
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      return undefined;
    });

    await expect(transfers.recoverPendingTransfers()).rejects.toThrow(
      /malformed/i,
    );
    const refused = transfers.enqueuePaths(
      [uploadSelection("/tmp/blocked.txt")],
      "uploads/",
    );
    expect(refused.accepted).toBe(false);

    await transfers.discardMalformedRecovery();
    expect(localStorage.getItem("s3-sidekick.transfer-manifest.v1")).toBeNull();
    const accepted = transfers.enqueuePaths(
      [uploadSelection("/tmp/allowed.txt")],
      "uploads/",
    );
    expect(accepted.accepted).toBe(true);
  });

  it("retries hydration after a transient failure", async () => {
    const transfers = await loadTransfersModule();
    let loads = 0;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") {
        loads += 1;
        if (loads === 1) throw new Error("vault temporarily locked");
        return EMPTY_HYDRATION;
      }
      if (cmd === "transfer_checkpoint_gc") return 0;
      return undefined;
    });

    transfers.prepareTransferRecovery();
    await expect(transfers.recoverPendingTransfers()).rejects.toThrow(
      "vault temporarily locked",
    );
    await expect(transfers.recoverPendingTransfers()).resolves.toBeUndefined();
    expect(loads).toBe(2);
  });

  it("retains malformed native recovery data instead of clearing it", async () => {
    const transfers = await loadTransfersModule();
    mockShowChoiceDialog.mockResolvedValue("keep");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") {
        return { ...EMPTY_HYDRATION, manifest_json: "{malformed" };
      }
      return undefined;
    });

    // The user is asked, and "Keep for repair" leaves the data untouched.
    await transfers.recoverPendingTransfers();
    expect(mockShowChoiceDialog).toHaveBeenCalledWith(
      "Transfer recovery data is damaged",
      expect.stringMatching(/malformed or from an unsupported version/i),
      expect.any(Array),
      expect.objectContaining({ cancelValue: "keep" }),
    );
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "clear_transfer_manifest",
      expect.anything(),
    );
  });
});

describe("transfer coverage lift", () => {
  it("scales part concurrency down as active transfers rise", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    state.currentSettings.downloadParallelThresholdMb = 16;
    state.currentSettings.downloadPartSizeMb = 32;
    state.currentSettings.downloadPartConcurrency = 10;
    state.currentSettings.enableTransferResume = false;

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 200 * 1024 * 1024 };
      if (cmd === "download_object_parallel") return 200 * 1024 * 1024;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueDownloads([
      {
        bucket: "b",
        key: "big.bin",
        destination: "C:\\tmp\\big.bin",
        destinationToken: "test-grant",
      },
    ]);
    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(
          ([cmd]) => cmd === "download_object_parallel",
        ),
      ).toBe(true);
    });
    const single = mockInvoke.mock.calls.find(
      ([cmd]) => cmd === "download_object_parallel",
    )?.[1] as Record<string, unknown>;
    // 1 active: floor(256/32)=8, min(10,8)=8.
    expect(single?.partConcurrency).toBe(8);
    transfers.clearCompletedTransfers();
  });

  it("clamps fleet budget to one slot with ten active transfers", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 10;
    state.currentSettings.downloadParallelThresholdMb = 16;
    state.currentSettings.downloadPartSizeMb = 32;
    state.currentSettings.downloadPartConcurrency = 10;
    state.currentSettings.enableTransferResume = false;

    let release!: (v: number) => void;
    const gate = new Promise<number>((resolve) => {
      release = resolve;
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 200 * 1024 * 1024 };
      if (cmd === "download_object_parallel") return gate;
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueDownloads(
      Array.from({ length: 10 }, (_, i) => ({
        bucket: "b",
        key: `big-${i}.bin`,
        destination: `C:\\tmp\\big-${i}.bin`,
      })),
    );
    await vi.waitFor(() => {
      const calls = mockInvoke.mock.calls.filter(
        ([cmd]) => cmd === "download_object_parallel",
      );
      expect(calls.length).toBe(10);
    });
    const calls = mockInvoke.mock.calls.filter(
      ([cmd]) => cmd === "download_object_parallel",
    );
    for (const [, payload] of calls) {
      // 10 active: floor(256/320)=0 -> clamp 1.
      expect((payload as Record<string, unknown>).partConcurrency).toBe(1);
    }
    release(200 * 1024 * 1024);
    await flushMicrotasks(10);
  });

  it("renders indeterminate progress for small in-flight uploads", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    let releaseUpload!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "upload_object_bytes") return gate;
      if (cmd === "head_object") return { content_length: 0 };
      return undefined;
    });
    await transfers.initTransferQueueUI();
    const small = new File(["hello"], "small-ind.txt", {
      type: "text/plain",
    });
    transfers.enqueueFiles([small], "web/");
    await flushMicrotasks(6);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const list = document.getElementById("transfer-list")!;
    expect(list.innerHTML).toContain("transfer-progress--indeterminate");
    expect(list.innerHTML).not.toContain("transfer-progress__label");
    releaseUpload();
    await flushMicrotasks(6);
  });

  it("adopts backend u64 size for verification", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "upload_object") return 777;
      if (cmd === "head_object") {
        const key =
          payload &&
          typeof payload === "object" &&
          "key" in (payload as Record<string, unknown>)
            ? String((payload as Record<string, unknown>).key)
            : "";
        if (key.endsWith("adopt.txt")) return { content_length: 777 };
        return { content_length: 0 };
      }
      return undefined;
    });
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueFolderEntries(
      [
        {
          file_path: "C:\\tmp\\adopt.txt",
          relative_path: "adopt.txt",
          size: 1,
          file_token: "test-grant-adopt",
        },
      ],
      "pref/",
    );
    await vi.waitFor(() => {
      expect(
        (document.getElementById("activity-list") as HTMLDivElement)
          .textContent,
      ).toContain("Uploaded adopt.txt");
    });
    expect(
      (document.getElementById("transfer-list") as HTMLDivElement).textContent,
    ).not.toContain("Verification failed");
  });

  it("base64-encodes browser payloads across chunk boundaries", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "upload_object_bytes") return undefined;
      if (cmd === "head_object") return { content_length: 0 };
      return undefined;
    });
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    const bytes = new Uint8Array(40000);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251;
    const file = new File([bytes as unknown as BlobPart], "chunked.bin");
    transfers.enqueueFiles([file], "web/");
    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "upload_object_bytes"),
      ).toBe(true);
    });
    const call = mockInvoke.mock.calls.find(
      ([cmd]) => cmd === "upload_object_bytes",
    )?.[1] as Record<string, unknown>;
    const encoded = call?.bytesBase64 as string;
    expect(typeof encoded).toBe("string");
    const decoded = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    expect(decoded.length).toBe(40000);
    expect(decoded[0]).toBe(0);
    expect(decoded[1234]).toBe(1234 % 251);
  });

  it("discards recovery state on clearFailedTransfers after confirmation", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    state.currentSettings.enableTransferResume = true;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 5 };
      if (cmd === "download_object") throw new Error("forbidden nope");
      return undefined;
    });
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueDownloads([
      {
        bucket: "b",
        key: "clear-me.txt",
        destination: "C:\\tmp\\clear-me.txt",
        destinationToken: "test-grant",
      },
    ]);
    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("Failed");
    });
    // Clearing completed rows must not touch a failed row or its recovery state.
    transfers.clearCompletedTransfers();
    expect(
      (document.getElementById("transfer-list") as HTMLDivElement).textContent,
    ).toContain("clear-me.txt");
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "discard_download_scratch",
      expect.anything(),
    );
    mockInvoke.mockClear();
    mockInvoke.mockImplementation(async () => undefined);
    mockShowConfirm.mockResolvedValue(true);
    await transfers.clearFailedTransfers();
    await flushMicrotasks(4);
    expect(mockShowConfirm).toHaveBeenCalledWith(
      "Clear failed transfers?",
      expect.any(String),
      expect.objectContaining({ okLabel: "Remove", okDanger: true }),
    );
    expect(mockInvoke).toHaveBeenCalledWith("discard_download_scratch", {
      destinationToken: "test-grant",
      destinationName: null,
    });
    expect(mockInvoke).toHaveBeenCalledWith(
      "transfer_checkpoint_remove",
      expect.objectContaining({
        checkpointId: expect.any(String),
        recoverySession: TEST_RECOVERY_SESSION,
      }),
    );
    expect(mockInvoke).toHaveBeenCalledWith(
      "transfer_checkpoint_gc",
      expect.objectContaining({
        keepCheckpointIds: [],
        recoverySession: TEST_RECOVERY_SESSION,
      }),
    );
  });

  it("discards recovery state on removeTransfer after confirmation", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    state.currentSettings.enableTransferResume = true;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 5 };
      if (cmd === "download_object") throw new Error("forbidden nope");
      return undefined;
    });
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueDownloads([
      {
        bucket: "b",
        key: "clear-nonactive.txt",
        destination: "C:\\tmp\\clear-nonactive.txt",
        destinationToken: "test-grant",
      },
    ]);
    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("Failed");
    });
    mockInvoke.mockClear();
    mockInvoke.mockImplementation(async () => undefined);
    mockShowConfirm.mockResolvedValue(true);
    const failedRow = document.querySelector<HTMLElement>(".transfer-item");
    await transfers.removeTransfer(Number(failedRow?.dataset.id));
    await flushMicrotasks(4);
    expect(mockInvoke).toHaveBeenCalledWith("discard_download_scratch", {
      destinationToken: "test-grant",
      destinationName: null,
    });
  });

  it("parks the queue while offline and resumes when online", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 5 };
      if (cmd === "download_object") return 5;
      return undefined;
    });
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    window.dispatchEvent(new Event("offline"));
    transfers.enqueueDownloads([
      {
        bucket: "b",
        key: "offline.txt",
        destination: "C:\\tmp\\offline.txt",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(6);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      mockInvoke.mock.calls.some(([cmd]) => cmd === "download_object"),
    ).toBe(false);

    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => {
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "download_object"),
      ).toBe(true);
    });
  });

  it("treats unregistered scratch as nothing-to-discard on queued cancel", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 0;
    state.currentSettings.enableTransferResume = true;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "discard_download_scratch")
        throw new Error("unregistered download scratch path");
      return undefined;
    });
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueDownloads([
      {
        bucket: "b",
        key: "queued.txt",
        destination: "C:\\tmp\\queued.txt",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(3);
    const row = Array.from(
      document.querySelectorAll<HTMLDivElement>(".transfer-item"),
    ).find((entry) => entry.textContent?.includes("queued.txt"));
    expect(row).toBeTruthy();
    (row?.querySelector(".transfer-cancel") as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("Cancelled");
    });
  });

  it("parks queued cancel when scratch discard fails", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 0;
    state.currentSettings.enableTransferResume = true;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "discard_download_scratch") throw new Error("scratch busy");
      return undefined;
    });
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueDownloads([
      {
        bucket: "b",
        key: "parked.txt",
        destination: "C:\\tmp\\parked.txt",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(3);
    const row = Array.from(
      document.querySelectorAll<HTMLDivElement>(".transfer-item"),
    ).find((entry) => entry.textContent?.includes("parked.txt"));
    (row?.querySelector(".transfer-cancel") as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(
        (document.getElementById("transfer-list") as HTMLDivElement)
          .textContent,
      ).toContain("Cancellation cleanup failed");
    });
  });

  it("surfaces uploading cancel failures without clearing intent", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    let releaseUpload!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "head_object") return { content_length: 0 };
      if (cmd === "upload_object") return gate;
      if (cmd === "cancel_transfer") throw new Error("cancel busy");
      return undefined;
    });
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\cancel-fail.txt")],
      "uploads/",
    );
    await flushMicrotasks(4);
    const row = Array.from(
      document.querySelectorAll<HTMLDivElement>(".transfer-item"),
    ).find((entry) => entry.textContent?.includes("cancel-fail.txt"));
    (row?.querySelector(".transfer-cancel") as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(
        (document.getElementById("activity-list") as HTMLDivElement)
          .textContent,
      ).toContain("Could not cancel cancel-fail.txt");
    });
    releaseUpload();
    await flushMicrotasks(6);
  });

  it("re-selects an expired upload grant instead of failing the row", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    let uploadCalls = 0;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "upload_object") {
        uploadCalls += 1;
        if (uploadCalls === 1) {
          throw new Error(
            "That local path grant expired; choose the path again.",
          );
        }
        return 3;
      }
      if (cmd === "head_object") return { content_length: 3 };
      return undefined;
    });
    mockPickUploadFiles.mockResolvedValue([
      {
        token: "fresh-grant",
        path: "/tmp/photo.png",
        name: "photo.png",
        isDir: false,
        directoryToken: null,
        directoryPath: null,
        size: 3,
      },
    ]);

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueuePaths(
      [{ path: "/tmp/photo.png", token: "old-grant", size: 3 }],
      "uploads/",
    );

    await vi.waitFor(() => {
      expect(
        document.getElementById("transfer-list")?.textContent ?? "",
      ).toContain("Completed");
    });
    expect(mockPickUploadFiles).toHaveBeenCalled();
    expect(uploadCalls).toBe(2);
    const uploadCallsWithToken = mockInvoke.mock.calls.filter(
      ([cmd]) => cmd === "upload_object",
    );
    expect(uploadCallsWithToken.at(-1)?.[1]).toEqual(
      expect.objectContaining({ uploadToken: "fresh-grant" }),
    );
  });

  it("retries a transient failure after backoff (fake timers)", async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const transfers = await loadTransfersModule();
      const { state } = await import("../state.ts");
      state.currentSettings.maxConcurrentTransfers = 1;
      state.currentSettings.transferRetryAttempts = 1;
      state.currentSettings.transferRetryBaseMs = 1000;
      let attempts = 0;
      mockInvoke.mockImplementation(async (cmd) => {
        if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
        if (cmd === "transfer_checkpoint_gc") return 0;
        if (cmd === "path_exists") return false;
        if (cmd === "head_object") return { content_length: 5 };
        if (cmd === "download_object") {
          attempts += 1;
          if (attempts === 1) throw new Error("network timeout");
          return 5;
        }
        return undefined;
      });
      await transfers.initTransferQueueUI();
      await transfers.recoverPendingTransfers();
      transfers.enqueueDownloads([
        {
          bucket: "b",
          key: "retry.txt",
          destination: "C:\\tmp\\retry.txt",
          destinationToken: "test-grant",
        },
      ]);
      // Reach the retry_wait backoff.
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(attempts).toBe(1);
      // Backoff is 1000ms with zero jitter; firing it runs attempt 2.
      await vi.advanceTimersByTimeAsync(1000);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(attempts).toBe(2);
      expect(
        mockInvoke.mock.calls.some(([cmd]) => cmd === "download_object"),
      ).toBe(true);
    } finally {
      randomSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("cancels promptly during backoff without a second attempt", async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const transfers = await loadTransfersModule();
      const { state } = await import("../state.ts");
      state.currentSettings.maxConcurrentTransfers = 1;
      state.currentSettings.transferRetryAttempts = 1;
      state.currentSettings.transferRetryBaseMs = 5000;
      let attempts = 0;
      mockInvoke.mockImplementation(async (cmd) => {
        if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
        if (cmd === "transfer_checkpoint_gc") return 0;
        if (cmd === "path_exists") return false;
        if (cmd === "head_object") return { content_length: 5 };
        if (cmd === "download_object") {
          attempts += 1;
          throw new Error("network timeout");
        }
        if (cmd === "cancel_transfer") return undefined;
        if (cmd === "discard_download_scratch") return undefined;
        if (cmd === "transfer_checkpoint_remove") return undefined;
        return undefined;
      });
      await transfers.initTransferQueueUI();
      await transfers.recoverPendingTransfers();
      transfers.enqueueDownloads([
        {
          bucket: "b",
          key: "cancel-backoff.txt",
          destination: "C:\\tmp\\cancel-backoff.txt",
          destinationToken: "test-grant",
        },
      ]);
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(attempts).toBe(1);
      // Cancel while the 5s backoff is pending; the 50ms probe wakes early.
      const row = Array.from(
        document.querySelectorAll<HTMLDivElement>(".transfer-item"),
      ).find((entry) => entry.textContent?.includes("cancel-backoff.txt"));
      expect(row).toBeTruthy();
      (row?.querySelector(".transfer-cancel") as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(60);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      // Prompt wake: only 60ms elapsed of a 5000ms backoff, no retry fired.
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(5000);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(attempts).toBe(1);
    } finally {
      randomSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("parks a retry as offline when connectivity drops during backoff", async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const transfers = await loadTransfersModule();
      const { state } = await import("../state.ts");
      state.currentSettings.maxConcurrentTransfers = 1;
      state.currentSettings.transferRetryAttempts = 2;
      state.currentSettings.transferRetryBaseMs = 1000;
      let attempts = 0;
      mockInvoke.mockImplementation(async (cmd) => {
        if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
        if (cmd === "transfer_checkpoint_gc") return 0;
        if (cmd === "path_exists") return false;
        if (cmd === "head_object") return { content_length: 5 };
        if (cmd === "download_object") {
          attempts += 1;
          if (attempts === 1) throw new Error("network timeout");
          return 5;
        }
        return undefined;
      });
      await transfers.initTransferQueueUI();
      await transfers.recoverPendingTransfers();
      transfers.enqueueDownloads([
        {
          bucket: "b",
          key: "offline-backoff.txt",
          destination: "C:\\tmp\\offline-backoff.txt",
          destinationToken: "test-grant",
        },
      ]);
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(attempts).toBe(1);
      window.dispatchEvent(new Event("offline"));
      await vi.advanceTimersByTimeAsync(1100);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      // Parked offline: backoff elapsed but no second attempt ran.
      expect(attempts).toBe(1);
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(attempts).toBe(2);
    } finally {
      randomSpy.mockRestore();
      vi.useRealTimers();
      window.dispatchEvent(new Event("online"));
    }
  });

  it("removes queue UI listeners on dispose and re-initializes once", async () => {
    const transfers = await loadTransfersModule();
    await transfers.initTransferQueueUI();
    await transfers.initTransferQueueUI();
    transfers.disposeTransferQueueUI();

    const activity = document.getElementById("activity-list") as HTMLDivElement;
    activity.innerHTML = "";
    window.dispatchEvent(new Event("offline"));
    await flushMicrotasks(2);
    expect(activity.textContent).not.toContain("Network offline");

    await transfers.initTransferQueueUI();
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("offline"));
    await flushMicrotasks(2);
    expect((activity.textContent.match(/Network offline/g) ?? []).length).toBe(
      1,
    );
    transfers.disposeTransferQueueUI();
  });

  it("shares one listener registration across concurrent init calls", async () => {
    const transfers = await loadTransfersModule();
    await Promise.all([
      transfers.initTransferQueueUI(),
      transfers.initTransferQueueUI(),
    ]);
    expect(mockListen).toHaveBeenCalledTimes(2);
    expect(mockListen.mock.calls.map(([event]) => event).sort()).toEqual([
      "download-progress",
      "upload-progress",
    ]);
  });

  it("keeps only the most recent terminal history", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();

    // Rendering 205 rows while they finish is not what this test measures; the
    // list is restored once for the final bounded history.
    document.getElementById("transfer-list")?.remove();
    const runFinished = new Promise<void>((resolve) => {
      transfers.setTransferCompleteHandler(() => resolve());
    });
    const entries = Array.from({ length: 205 }, (_, index) => ({
      bucket: "bulk-bucket",
      key: `bulk-${index}.txt`,
      destination: `C:\\tmp\\bulk-${index}.txt`,
    }));
    transfers.enqueueDownloads(entries);
    await runFinished;

    const list = document.createElement("div");
    list.id = "transfer-list";
    list.className = "transfer-list";
    document.getElementById("drawer-panel-transfers")?.append(list);
    transfers.showTransferQueue();

    expect(list.textContent).toContain("bulk-204.txt");
    expect(list.querySelectorAll(".transfer-item").length).toBe(200);
    expect(list.textContent).not.toContain("bulk-0.txt");
    // Leave the next test's afterEach with an empty list instead of 200 rows.
    transfers.clearCompletedTransfers();
  });
});

// Failure modes covered before implementation (0.13.0 audit H-11, H-12, L-13, M-21):
// - Resume All clears the pause-cancel flag of a row whose cancel has not landed.
// - A clean disconnect and reconnect parks rows, toasts, or un-pauses a user pause.
// - A user pause on a row that a disconnect auto-parked is released on reconnect.
// - A row waiting on a prompt counts as running activity for auto-lock.
// - Prioritize moves a row that is not queued (done, cancelled, error, uploading).
describe("transfer audit 0.13.0 queue fixes", () => {
  it("keeps a paused row cancelling when Resume All runs before the cancel lands", async () => {
    const resumeAll = document.createElement("button");
    resumeAll.id = "transfer-resume-all";
    document.body.append(resumeAll);
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;

    let downloadCalls = 0;
    let rejectFirstAttempt: (err: Error) => void = () => undefined;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 0 };
      if (cmd === "download_object") {
        downloadCalls += 1;
        if (downloadCalls === 1) {
          return new Promise<number>((_resolve, reject) => {
            rejectFirstAttempt = reject;
          });
        }
        return 1234;
      }
      return undefined;
    });

    await transfers.initTransferQueueUI();
    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "held.txt",
        destination: "C:\\tmp\\held.txt",
        destinationToken: "test-grant",
      },
    ]);
    await vi.waitFor(() => expect(downloadCalls).toBe(1));

    document
      .querySelector<HTMLButtonElement>(".transfer-item .transfer-pause")
      ?.click();
    await flushMicrotasks(2);
    // Resume All while the backend still owns the attempt being cancelled.
    resumeAll.click();
    await flushMicrotasks(2);

    // The cancelled attempt settles. It must run again, not fail.
    rejectFirstAttempt(new Error("Transfer cancelled"));
    await vi.waitFor(() => expect(downloadCalls).toBe(2));
    await vi.waitFor(() =>
      expect(
        document.getElementById("activity-list")?.textContent ?? "",
      ).toContain("Downloaded"),
    );
    expect(
      document.getElementById("transfer-queue-summary")?.textContent ?? "",
    ).not.toMatch(/failed/i);
    resumeAll.remove();
  });

  it("does not re-park, toast, or un-pause user-paused rows after a clean disconnect and reconnect", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    const { disconnect } = await import("../connection.ts");
    state.currentSettings.maxConcurrentTransfers = 0;
    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "kept.txt",
        destination: "C:\\tmp\\kept.txt",
        destinationToken: "test-grant",
      },
      {
        bucket: "bucket-a",
        key: "free.txt",
        destination: "C:\\tmp\\free.txt",
        destinationToken: "test-grant",
      },
    ]);
    await flushMicrotasks(4);
    const keptRow = Array.from(
      document.querySelectorAll<HTMLElement>(".transfer-item"),
    ).find((row) => row.textContent?.includes("kept.txt"));
    keptRow?.querySelector<HTMLButtonElement>(".transfer-pause")?.click();
    await flushMicrotasks(2);

    // The real teardown path: disconnect() sets the gate, then closes the session.
    await disconnect();
    expect(state.connected).toBe(false);

    // Reconnect to the same account with a fresh session id.
    state.connectionId = "fresh-connection";
    state.connectionIdentity = "test-identity";
    state.connected = true;
    state.currentSettings.maxConcurrentTransfers = 1;
    await transfers.resumeRecoveredTransfersAfterConnect();

    await vi.waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith(
        "download_object",
        expect.objectContaining({ key: "free.txt" }),
      ),
    );
    await flushMicrotasks(8);
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "download_object",
      expect.objectContaining({ key: "kept.txt" }),
    );
    expect(document.body.textContent ?? "").not.toContain(
      "live session was replaced",
    );
    expect(keptRow?.textContent ?? "").toContain("Paused");
  });

  it("keeps a user-paused in-flight row paused and cancels it on the old session when the session is replaced", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 1;

    let downloadCalls = 0;
    let rejectAttempt: (err: Error) => void = () => undefined;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "path_exists") return false;
      if (cmd === "head_object") return { content_length: 0 };
      if (cmd === "download_object") {
        downloadCalls += 1;
        return new Promise<number>((_resolve, reject) => {
          rejectAttempt = reject;
        });
      }
      return undefined;
    });

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "paused.txt",
        destination: "C:\\tmp\\paused.txt",
        destinationToken: "test-grant",
      },
    ]);
    await vi.waitFor(() => expect(downloadCalls).toBe(1));
    document
      .querySelector<HTMLButtonElement>(".transfer-item .transfer-pause")
      ?.click();
    await flushMicrotasks(2);

    // A new live session replaces the old one while the paused attempt is cancelling.
    state.connectionId = "replacement-connection";
    await transfers.resumeRecoveredTransfersAfterConnect();
    await flushMicrotasks(4);

    expect(mockInvoke).toHaveBeenCalledWith(
      "cancel_transfer",
      expect.objectContaining({ connectionId: "test-connection" }),
    );
    expect(document.body.textContent ?? "").not.toContain(
      "live session was replaced",
    );

    rejectAttempt(new Error("Transfer cancelled"));
    await flushMicrotasks(8);
    expect(downloadCalls).toBe(1);
    expect(
      document.querySelector<HTMLElement>(".transfer-item")?.textContent ?? "",
    ).toContain("Paused");
  });

  it("does not count a transfer waiting on a conflict prompt as auto-lock activity", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 2;
    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "head_object") return { content_length: 0 };
      if (cmd === "object_exists") {
        const key = String((payload as { key?: string }).key ?? "");
        return key.endsWith("prompted.txt");
      }
      if (cmd === "upload_object") return new Promise<void>(() => undefined);
      return undefined;
    });
    // The conflict prompt stays unanswered.
    mockShowChoiceDialog.mockImplementation(
      () => new Promise<unknown>(() => undefined),
    );

    await transfers.initTransferQueueUI();
    expect(transfers.autoLockActivityTransferCount()).toBe(0);
    transfers.enqueuePaths(
      [
        uploadSelection("C:\\tmp\\prompted.txt"),
        uploadSelection("C:\\tmp\\busy.txt"),
      ],
      "uploads/",
    );
    await vi.waitFor(() =>
      expect(
        mockInvoke.mock.calls.filter(([cmd]) => cmd === "upload_object"),
      ).toHaveLength(1),
    );
    await flushMicrotasks(8);

    // busy.txt is running. prompted.txt is blocked on the user and is not activity.
    expect(transfers.autoLockActivityTransferCount()).toBe(1);
  });

  it("only moves queued rows to the front", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 0;
    await transfers.initTransferQueueUI();

    transfers.enqueuePaths(
      [
        uploadSelection("C:\\tmp\\first.txt"),
        uploadSelection("C:\\tmp\\second.txt"),
      ],
      "uploads/",
    );
    await flushMicrotasks(2);
    const rowFor = (name: string) =>
      Array.from(document.querySelectorAll<HTMLElement>(".transfer-item")).find(
        (row) => row.textContent?.includes(name),
      );
    rowFor("second.txt")
      ?.querySelector<HTMLButtonElement>(".transfer-cancel")
      ?.click();
    await vi.waitFor(() =>
      expect(rowFor("second.txt")?.textContent).toContain("Cancelled"),
    );

    // The cancelled row is selected; it is not queued, so it must not move.
    rowFor("second.txt")?.click();
    transfers.prioritizeSelectedTransfer();
    await new Promise<void>((resolve) =>
      window.requestAnimationFrame(() => resolve()),
    );

    const order = Array.from(
      document.querySelectorAll<HTMLElement>(".transfer-item"),
    ).map((row) => row.textContent ?? "");
    expect(order[0]).toContain("first.txt");
    expect(order[1]).toContain("second.txt");
  });

  it("resets conflictApplyAll when only paused rows remain so the next batch prompts again", async () => {
    const resumeAll = document.createElement("button");
    resumeAll.id = "transfer-resume-all";
    document.body.append(resumeAll);
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.conflictPolicy = "ask";
    state.currentSettings.maxConcurrentTransfers = 1;

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return true;
      if (cmd === "head_object") return { content_length: 0 };
      return undefined;
    });
    // Batch 1: confirm replace AND apply-to-all across two queued files.
    mockShowConfirm.mockResolvedValue(true);

    await transfers.initTransferQueueUI();
    state.currentBucket = "bucket-a";
    transfers.enqueuePaths(
      [
        uploadSelection("C:\\tmp\\batch1-a.txt"),
        uploadSelection("C:\\tmp\\batch1-b.txt"),
      ],
      "uploads/",
    );
    await vi.waitFor(() => {
      const done = Array.from(
        document.querySelectorAll<HTMLElement>("#transfer-list .transfer-item"),
      ).filter((row) => row.textContent?.includes("Completed"));
      expect(done).toHaveLength(2);
    });

    // Enqueue a row for another account and pause it before adding a fresh batch.
    state.currentSettings.maxConcurrentTransfers = 0;
    state.connectionIdentity = "other-ident";
    transfers.enqueuePaths([uploadSelection("C:\\tmp\\other-acct.txt")], "p/");
    await flushMicrotasks(2);
    const otherRow = Array.from(
      document.querySelectorAll<HTMLElement>("#transfer-list .transfer-item"),
    ).find((row) => row.textContent?.includes("other-acct.txt"));
    otherRow?.querySelector<HTMLButtonElement>(".transfer-pause")?.click();
    await vi.waitFor(() =>
      expect(otherRow?.textContent ?? "").toContain("Paused"),
    );

    // Switch back and queue a fresh upload: conflict prompt must appear again.
    state.currentSettings.maxConcurrentTransfers = 1;
    state.connectionIdentity = "test-identity";
    const callsBeforeBatch2 = mockShowConfirm.mock.calls.length;
    mockShowConfirm.mockResolvedValue(false);
    transfers.enqueuePaths(
      [uploadSelection("C:\\tmp\\batch2.txt")],
      "uploads/",
    );
    await vi.waitFor(() =>
      expect(mockShowConfirm.mock.calls.length).toBeGreaterThan(
        callsBeforeBatch2,
      ),
    );
    // Resume All only unpauses matching identity/protocol, leaving other-ident paused.
    resumeAll.click();
    await flushMicrotasks(4);
    expect(
      Array.from(document.querySelectorAll(".transfer-item")).some(
        (row) =>
          row.textContent?.includes("other-acct.txt") &&
          row.textContent?.includes("Paused"),
      ),
    ).toBe(true);
    resumeAll.remove();
  });

  it("does not treat error keywords inside quoted filenames as transient retries", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentBucket = "bucket-a";
    state.currentSettings.transferRetryAttempts = 2;
    let calls = 0;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "head_object") return { content_length: 10 };
      if (cmd === "download_object") {
        calls += 1;
        throw new Error(
          "NoSuchKey: object 'archive/timeout.txt' does not exist",
        );
      }
      return undefined;
    });

    await transfers.initTransferQueueUI();
    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "archive/timeout.txt",
        destination: "C:\\tmp\\timeout.txt",
        destinationToken: "grant",
      },
    ]);
    await vi.waitFor(() =>
      expect(
        document.getElementById("transfer-list")?.textContent ?? "",
      ).toContain("Failed"),
    );
    expect(calls).toBe(1);
  });

  it("still retries real timeout errors that end with sentence punctuation", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentBucket = "bucket-a";
    state.currentSettings.transferRetryAttempts = 2;
    state.currentSettings.transferRetryBaseMs = 1;
    let calls = 0;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "load_transfer_manifest") return EMPTY_HYDRATION;
      if (cmd === "transfer_checkpoint_gc") return 0;
      if (cmd === "object_exists") return false;
      if (cmd === "head_object") return { content_length: 10 };
      if (cmd === "download_object") {
        calls += 1;
        if (calls === 1) {
          throw new Error("Request timed out.");
        }
        return 10;
      }
      return undefined;
    });

    await transfers.initTransferQueueUI();
    transfers.enqueueDownloads([
      {
        bucket: "bucket-a",
        key: "archive/report.txt",
        destination: "C:\\tmp\\report.txt",
        destinationToken: "grant",
      },
    ]);
    await vi.waitFor(() =>
      expect(
        document.getElementById("transfer-list")?.textContent ?? "",
      ).toContain("Completed"),
    );
    expect(calls).toBe(2);
  });

  it("disables and explains the per-row resume control for another connection's paused transfer", async () => {
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 0;
    state.connectionIdentity = "other-ident";

    await transfers.initTransferQueueUI();
    await transfers.recoverPendingTransfers();
    transfers.enqueuePaths([uploadSelection("C:\\tmp\\foreign.txt")], "p/");
    await flushMicrotasks(2);

    const getForeignRow = () =>
      Array.from(
        document.querySelectorAll<HTMLElement>("#transfer-list .transfer-item"),
      ).find((row) => row.textContent?.includes("foreign.txt"));

    getForeignRow()
      ?.querySelector<HTMLButtonElement>(".transfer-pause")
      ?.click();
    await vi.waitFor(() =>
      expect(getForeignRow()?.textContent ?? "").toContain("Paused"),
    );

    state.connectionId = "test-connection-2";
    state.connectionIdentity = "test-identity";
    await transfers.resumeRecoveredTransfersAfterConnect();
    await vi.waitFor(() => {
      const btn =
        getForeignRow()?.querySelector<HTMLButtonElement>(".transfer-pause");
      expect(btn?.disabled).toBe(true);
      expect(btn?.title).toContain("Switch back to the original connection");
    });
  });
});

describe("resume all feedback", () => {
  const mockShowToast = vi.fn<(...args: unknown[]) => void>();
  const CONNECT_TO_RESUME = "Connect to resume paused transfers.";

  beforeEach(() => {
    vi.doMock("../toast.ts", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../toast.ts")>()),
      showToast: mockShowToast,
    }));
    mockShowToast.mockReset();
  });

  afterEach(() => {
    vi.doUnmock("../toast.ts");
  });

  function connectToResumeToasts(): unknown[][] {
    return mockShowToast.mock.calls.filter(
      ([text]) => text === CONNECT_TO_RESUME,
    );
  }

  async function pausedUploadRow(
    transfers: Awaited<ReturnType<typeof loadTransfersModule>>,
  ): Promise<void> {
    transfers.enqueuePaths([uploadSelection("C:\\tmp\\resume-all.txt")], "p/");
    await flushMicrotasks(2);
    document
      .querySelector<HTMLButtonElement>(".transfer-item .transfer-pause")
      ?.click();
    await vi.waitFor(() =>
      expect(
        document.querySelector(".transfer-item")?.textContent ?? "",
      ).toContain("Paused"),
    );
  }

  it("tells the user to connect when Resume All cannot resume paused rows while disconnected", async () => {
    const resumeAll = document.createElement("button");
    resumeAll.id = "transfer-resume-all";
    document.body.append(resumeAll);
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 0;
    await transfers.initTransferQueueUI();
    await pausedUploadRow(transfers);

    state.connected = false;
    state.connectionIdentity = "";
    resumeAll.click();
    await flushMicrotasks(4);

    expect(connectToResumeToasts()).toHaveLength(1);
    expect(connectToResumeToasts()[0]?.[1]).toEqual({ type: "info" });
    expect(
      document.querySelector(".transfer-item")?.textContent ?? "",
    ).toContain("Paused");
    resumeAll.remove();
  });

  it("does not show the connect hint when Resume All runs while connected", async () => {
    const resumeAll = document.createElement("button");
    resumeAll.id = "transfer-resume-all";
    document.body.append(resumeAll);
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 0;
    await transfers.initTransferQueueUI();
    await pausedUploadRow(transfers);

    resumeAll.click();
    await flushMicrotasks(4);

    expect(connectToResumeToasts()).toHaveLength(0);
    resumeAll.remove();
  });

  it("does not show the connect hint when disconnected with no paused rows", async () => {
    const resumeAll = document.createElement("button");
    resumeAll.id = "transfer-resume-all";
    document.body.append(resumeAll);
    const transfers = await loadTransfersModule();
    const { state } = await import("../state.ts");
    state.currentSettings.maxConcurrentTransfers = 0;
    await transfers.initTransferQueueUI();
    transfers.enqueuePaths([uploadSelection("C:\\tmp\\queued.txt")], "p/");
    await flushMicrotasks(2);

    state.connected = false;
    state.connectionIdentity = "";
    resumeAll.click();
    await flushMicrotasks(4);

    expect(connectToResumeToasts()).toHaveLength(0);
    resumeAll.remove();
  });
});
