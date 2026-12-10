import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bookmark } from "../bookmarks.ts";

const connectMock = vi.fn(async () => "us-east-1");
const disconnectMock = vi.fn(async () => true);
const saveConnectionMock = vi.fn(async () => undefined);
const refreshBucketsMock = vi.fn(async () => undefined);
const selectBucketMock = vi.fn(async () => undefined);
const renderBucketListMock = vi.fn();
const renderBucketListSkeletonMock = vi.fn();
const showEmptyStateMock = vi.fn();
const clearSelectionMock = vi.fn();
const clearNavHistoryMock = vi.fn();
const addBookmarkMock = vi.fn(async () => true);
const renderBookmarkBarMock = vi.fn();
const isEndpointBookmarkedMock = vi.fn(() => false);
const renderBookmarkListMock = vi.fn();
const removeBookmarkMock = vi.fn(async () => undefined);
const updateBookmarkMock = vi.fn(async () => true);
const logActivityMock = vi.fn();
const setStatusMock = vi.fn();
const clearFilterInputDebounceMock = vi.fn();
const showConfirmMock = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const showPromptMock = vi.fn<(...args: unknown[]) => Promise<string | null>>(
  async () => null,
);
const requestCloseInspectorMock = vi.fn<() => Promise<boolean>>(
  async () => true,
);
const readLastBucketMock = vi.fn((): string | null => null);

vi.mock("../connection.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../connection.ts")>();
  return {
    ...actual,
    connect: connectMock,
    disconnect: disconnectMock,
    saveConnection: saveConnectionMock,
    refreshBuckets: refreshBucketsMock,
    currentConnectionGeneration: () => 1,
    finishConnecting: vi.fn(),
  };
});

vi.mock("../browser.ts", () => ({
  renderBucketList: renderBucketListMock,
  renderBucketListSkeleton: renderBucketListSkeletonMock,
  selectBucket: selectBucketMock,
  showEmptyState: showEmptyStateMock,
  clearSelection: clearSelectionMock,
  clearNavHistory: clearNavHistoryMock,
  readLastBucket: readLastBucketMock,
  navigateToFolder: vi.fn(async () => undefined),
  captureNavHistory: vi.fn(() => ({ entries: [], index: -1 })),
  restoreNavHistory: vi.fn(),
  setListingSort: vi.fn(),
  renderObjectTable: vi.fn(),
  updateFilterClearButton: vi.fn(),
}));

vi.mock("../bookmarks.ts", () => ({
  addBookmark: addBookmarkMock,
  clearBookmarks: vi.fn(),
  getBookmarks: vi.fn(() => []),
  getBookmarkLoadError: vi.fn(() => null),
  renderBookmarkBar: renderBookmarkBarMock,
  isEndpointBookmarked: isEndpointBookmarkedMock,
  renderBookmarkList: renderBookmarkListMock,
  removeBookmark: removeBookmarkMock,
  updateBookmark: updateBookmarkMock,
}));

vi.mock("../activity-log.ts", () => ({
  logActivity: logActivityMock,
}));

vi.mock("../app-status.ts", () => ({
  setStatus: setStatusMock,
}));

vi.mock("../app-layout.ts", () => ({
  clearFilterInputDebounce: clearFilterInputDebounceMock,
  setSidebarOpen: vi.fn(),
}));

vi.mock("../dialogs.ts", () => ({
  showConfirm: showConfirmMock,
  showPrompt: showPromptMock,
}));

vi.mock("../inspector.ts", () => ({
  refreshInspectorEmptySummary: vi.fn(),
  requestCloseInspector: requestCloseInspectorMock,
  setInspectorOpen: vi.fn(),
}));

/**
 * connect() is mocked, so this publishes the session fields the real connect()
 * sets. The surface and the tab identity both read them.
 */
async function publishSessionLikeConnect(endpoint?: string): Promise<string> {
  const { state } = await import("../state.ts");
  state.connected = true;
  state.protocol = "s3";
  state.endpoint = endpoint ?? "https://alpha.example.com";
  state.connectionId = "conn-test";
  return "us-east-1";
}

function renderFixture(): void {
  document.body.innerHTML = `
    <span id="connection-status"></span>
    <button id="connect-btn">Connect</button>
    <button id="disconnect-btn" style="display:none">Disconnect</button>
    <div id="main-layout" style="display:none"></div>
    <div id="connection-screen" style="display:flex"></div>
    <div id="bookmark-bar"></div>
    <ul id="conn-saved-list"></ul>
    <input id="conn-endpoint" />
    <input id="conn-region" />
    <input id="conn-access-key" />
    <input id="conn-secret-key" />
    <input id="conn-name" />
    <button type="button" id="secret-key-toggle">Show</button>
    <button type="button" id="reconnect-card-btn">Reconnect</button>
    <button id="bookmark-save-btn"><span id="bookmark-save-icon" class="lucide-icon"></span>Save connection</button>
    <p id="conn-form-error" hidden></p>
    <span id="status"></span>
  `;
}

describe("connection UX polish", () => {
  beforeEach(async () => {
    vi.resetModules();
    connectMock.mockReset().mockResolvedValue("us-east-1");
    disconnectMock.mockReset().mockResolvedValue(true);
    saveConnectionMock.mockReset().mockResolvedValue(undefined);
    refreshBucketsMock.mockReset().mockResolvedValue(undefined);
    selectBucketMock.mockReset().mockResolvedValue(undefined);
    renderBucketListMock.mockReset();
    renderBucketListSkeletonMock.mockReset();
    showEmptyStateMock.mockReset();
    clearSelectionMock.mockReset();
    clearNavHistoryMock.mockReset();
    renderBookmarkBarMock.mockReset();
    renderBookmarkListMock.mockReset();
    logActivityMock.mockReset();
    setStatusMock.mockReset();
    clearFilterInputDebounceMock.mockReset();
    showConfirmMock.mockReset().mockResolvedValue(true);
    requestCloseInspectorMock.mockReset().mockResolvedValue(true);
    readLastBucketMock.mockReset().mockReturnValue(null);
    renderFixture();

    const { state } = await import("../state.ts");
    state.connected = false;
    state.connecting = false;
    state.endpoint = "";
    state.region = "";
    state.buckets = [];
  });

  it("connects immediately when selecting a bookmark while disconnected", async () => {
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    state.buckets = [{ name: "bucket-a", creation_date: "2024-01-01" }];

    await app.switchToBookmark(
      "alpha",
      "https://alpha.example.com",
      "us-east-1",
      "AKIA",
      "secret",
    );

    expect(
      (document.getElementById("conn-endpoint") as HTMLInputElement).value,
    ).toBe("https://alpha.example.com");
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(connectMock).toHaveBeenCalledWith(
      "https://alpha.example.com",
      "us-east-1",
      "AKIA",
      "secret",
      "",
    );
  });

  it("supersedes an in-progress connect when switching bookmarks rapidly", async () => {
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    state.connecting = true;

    await app.switchToBookmark(
      "alpha",
      "https://alpha.example.com",
      "us-east-1",
      "AKIA",
      "secret",
    );

    // The second click is not dropped; its generation supersedes the first.
    expect(connectMock).toHaveBeenCalled();
  });

  it("shows inline validation errors on the connection form", async () => {
    const app = await import("../app-connection.ts");

    await app.handleConnect();

    const error = document.getElementById("conn-form-error") as HTMLElement;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("required");
    expect(connectMock).not.toHaveBeenCalled();
  });

  it("shows a busy connect button label while connecting", async () => {
    let resolveConnect: ((value: string) => void) | null = null;
    connectMock.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveConnect = resolve;
        }),
    );

    const app = await import("../app-connection.ts");
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://alpha.example.com";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "secret";

    const pending = app.handleConnect();
    await Promise.resolve();

    // While connecting, the same button cancels the attempt.
    const btn = document.getElementById("connect-btn") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toContain("Cancel");
    expect(btn.querySelector(".spinner")).not.toBeNull();

    resolveConnect!("us-east-1");
    await pending;

    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe("Connect");
  });

  it("requires confirmation for non-local cleartext HTTP", async () => {
    const app = await import("../app-connection.ts");
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "http://storage.example.com";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "secret";

    showConfirmMock.mockResolvedValueOnce(false);
    await app.handleConnect();

    expect(showConfirmMock).toHaveBeenCalledWith(
      "Insecure connection",
      expect.stringContaining("storage.example.com"),
      expect.objectContaining({ okDanger: true }),
    );
    expect(connectMock).not.toHaveBeenCalled();
  });

  it("confirmSessionTeardown resolves true without asking when nothing is active", async () => {
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    state.activeTransferCount = 0;

    await expect(app.confirmSessionTeardown("Disconnect")).resolves.toBe(true);
    expect(showConfirmMock).not.toHaveBeenCalled();
  });

  it("confirmSessionTeardown asks with the transfer count and returns the answer", async () => {
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    state.activeTransferCount = 2;

    showConfirmMock.mockResolvedValueOnce(false);
    await expect(app.confirmSessionTeardown("Disconnect")).resolves.toBe(false);
    expect(showConfirmMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining("2 transfers are still running or queued"),
      expect.objectContaining({ okLabel: "Continue" }),
    );
    expect(showConfirmMock.mock.calls[0][1]).toContain(
      "Disconnect will pause them until you reconnect",
    );

    showConfirmMock.mockResolvedValueOnce(true);
    await expect(app.confirmSessionTeardown("Disconnect")).resolves.toBe(true);
  });

  it("switching connections asks before pausing active transfers and keeps the session when declined", async () => {
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "conn-live";
    state.activeTransferCount = 1;
    showConfirmMock.mockResolvedValueOnce(false);

    await app.switchToBookmark(
      "beta",
      "https://beta.example.com",
      "us-east-1",
      "AKIA",
      "secret",
    );

    expect(showConfirmMock).toHaveBeenCalledTimes(1);
    expect(disconnectMock).not.toHaveBeenCalled();
    expect(connectMock).not.toHaveBeenCalled();
    state.connected = false;
    state.connectionId = "";
  });

  it("empty submit marks the first missing field invalid and focuses it", async () => {
    const app = await import("../app-connection.ts");
    const endpoint = document.getElementById(
      "conn-endpoint",
    ) as HTMLInputElement;
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";

    await app.handleConnect();

    expect(document.activeElement).toBe(endpoint);
    expect(endpoint.getAttribute("aria-invalid")).toBe("true");
    expect(endpoint.getAttribute("aria-describedby")).toBe("conn-form-error");
    expect(
      (
        document.getElementById("conn-access-key") as HTMLInputElement
      ).hasAttribute("aria-invalid"),
    ).toBe(false);
  });

  it("the Connect button cancels a pending connect and tears down its late session", async () => {
    let resolveConnect: ((value: string) => void) | null = null;
    connectMock.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveConnect = resolve;
        }),
    );
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://alpha.example.com";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "secret";

    const pending = app.handleConnect();
    await Promise.resolve();
    const btn = document.getElementById("connect-btn") as HTMLButtonElement;
    expect(btn.textContent).toContain("Cancel");

    app.handleConnectButton();
    expect(btn.textContent).toBe("Connect");
    expect(btn.disabled).toBe(false);
    expect(
      (document.getElementById("conn-endpoint") as HTMLInputElement).disabled,
    ).toBe(false);

    // The backend finishes the cancelled connect after the user gave up.
    state.connectionId = "conn-late";
    resolveConnect!("us-east-1");
    await pending;

    expect(disconnectMock).toHaveBeenCalledWith("conn-late");
    expect(saveConnectionMock).not.toHaveBeenCalled();
    expect(document.getElementById("connection-screen")!.style.display).toBe(
      "flex",
    );
    state.connectionId = "";
  });

  it("declining a cleartext confirm for a second connect leaves the running connect's busy state alone", async () => {
    let resolveConnect!: (value: string) => void;
    connectMock.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveConnect = resolve;
        }),
    );
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://alpha.example.com";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "secret";

    const first = app.handleConnect();
    await vi.waitFor(() => expect(connectMock).toHaveBeenCalledTimes(1));
    const btn = document.getElementById("connect-btn") as HTMLButtonElement;

    // A second connect to plain HTTP is declined while the first still runs.
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "http://storage.example.com";
    showConfirmMock.mockResolvedValueOnce(false);
    await app.handleConnect();

    expect(showConfirmMock).toHaveBeenCalledTimes(1);
    expect(btn.dataset.busy).toBe("true");
    expect(state.connecting).toBe(true);

    resolveConnect("us-east-1");
    await first;
    expect(connectMock).toHaveBeenCalledTimes(1);
  });

  it("reports a test session that fails to close instead of swallowing it", async () => {
    const { state } = await import("../state.ts");
    connectMock.mockImplementation(async () => {
      state.connected = true;
      state.connectionId = "conn-test";
      return "us-east-1";
    });
    disconnectMock.mockRejectedValueOnce(new Error("socket already closed"));
    const app = await import("../app-connection.ts");
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://alpha.example.com";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "secret";

    await app.handleTestConnection();

    expect(disconnectMock).toHaveBeenCalledWith("conn-test");
    expect(setStatusMock).toHaveBeenLastCalledWith(
      expect.stringContaining("cleanup failed"),
      8000,
    );
    expect(logActivityMock).toHaveBeenCalledWith(
      expect.stringContaining("cleanup failed"),
      "error",
    );
    state.connected = false;
    state.connectionId = "";
  });

  it("cancelling during credential save tears down the unpublished session", async () => {
    let resolveSave: (() => void) | null = null;
    saveConnectionMock.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          resolveSave = () => resolve(undefined);
        }),
    );
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    connectMock.mockImplementation(async () => {
      state.connected = true;
      state.connectionId = "conn-live";
      return "us-east-1";
    });
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://alpha.example.com";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "secret";

    const pending = app.handleConnect();
    await vi.waitFor(() => expect(saveConnectionMock).toHaveBeenCalledTimes(1));
    app.handleConnectButton();
    resolveSave!();
    await pending;

    expect(disconnectMock).toHaveBeenCalledWith("conn-live");
    expect(refreshBucketsMock).not.toHaveBeenCalled();
    expect(document.getElementById("main-layout")!.style.display).toBe("none");
    expect(state.connecting).toBe(false);
    state.connected = false;
    state.connectionId = "";
  });

  it("keeps the session when unsaved Properties edits are not discarded", async () => {
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "conn-live";
    requestCloseInspectorMock.mockResolvedValueOnce(false);

    await expect(app.handleDisconnect()).resolves.toBe(false);

    expect(disconnectMock).not.toHaveBeenCalled();
    expect(state.connected).toBe(true);
    state.connected = false;
    state.connectionId = "";
  });

  it("does not start a real connect while a test connection is in flight", async () => {
    let resolveTest!: (value: string) => void;
    const { state } = await import("../state.ts");
    connectMock.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveTest = (value) => {
            state.connectionId = "conn-test";
            resolve(value);
          };
        }),
    );
    const app = await import("../app-connection.ts");
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://alpha.example.com";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "secret";

    const testing = app.handleTestConnection();
    await vi.waitFor(() => expect(connectMock).toHaveBeenCalledTimes(1));
    await app.handleConnect();

    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(setStatusMock).toHaveBeenCalledWith(
      expect.stringContaining("connection test"),
      5000,
    );

    resolveTest("us-east-1");
    await testing;
    expect(disconnectMock).toHaveBeenCalledWith("conn-test");
    state.connectionId = "";
  });
});

describe("header + and New connection with a live session", () => {
  beforeEach(async () => {
    vi.resetModules();
    disconnectMock.mockReset().mockResolvedValue(true);
    showConfirmMock.mockReset().mockResolvedValue(true);
    requestCloseInspectorMock.mockReset().mockResolvedValue(true);
    setStatusMock.mockReset();
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "conn-live";
    state.activeTransferCount = 1;
  });

  afterEach(async () => {
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connectionId = "";
    state.activeTransferCount = 0;
  });

  it("keeps the live session and never asks or disconnects while transfers run", async () => {
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");

    await app.handleNewConnection();

    expect(showConfirmMock).not.toHaveBeenCalled();
    expect(disconnectMock).not.toHaveBeenCalled();
    expect(state.connected).toBe(true);
    expect(state.connectionId).toBe("conn-live");
  });

  it("clears the form and focuses the endpoint without touching the session", async () => {
    const app = await import("../app-connection.ts");
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://alpha.example.com";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "secret";

    await app.handleNewConnection();

    expect(
      (document.getElementById("conn-endpoint") as HTMLInputElement).value,
    ).toBe("");
    expect(
      (document.getElementById("conn-access-key") as HTMLInputElement).value,
    ).toBe("");
    expect(
      (document.getElementById("conn-secret-key") as HTMLInputElement).value,
    ).toBe("");
    expect(document.activeElement).toBe(
      document.getElementById("conn-endpoint"),
    );
    expect(disconnectMock).not.toHaveBeenCalled();
  });
});

describe("switcher and + action failures are reported (pure logic)", () => {
  beforeEach(() => {
    vi.resetModules();
    setStatusMock.mockReset();
    logActivityMock.mockReset();
  });

  it("reports the status line and an error log entry as '<label> failed: <message>'", async () => {
    const { reportAsyncActionFailure } =
      await import("../async-action-report.ts");

    reportAsyncActionFailure("Start new connection", new Error("Boom"));

    const message = "Start new connection failed: Boom";
    expect(setStatusMock).toHaveBeenCalledWith(message);
    expect(logActivityMock).toHaveBeenCalledWith(message, "error");
  });

  it("uses the friendly form of a non-Error rejection", async () => {
    const { reportAsyncActionFailure } =
      await import("../async-action-report.ts");

    reportAsyncActionFailure("Lock now", "AccessDenied: nope");

    expect(setStatusMock).toHaveBeenCalledWith(
      "Lock now failed: Access denied. Check your credentials and permissions.",
    );
  });
});

describe("connect shows the layout before restoring the last bucket", () => {
  beforeEach(async () => {
    vi.resetModules();
    connectMock.mockReset().mockImplementation(publishSessionLikeConnect);
    disconnectMock.mockReset().mockResolvedValue(true);
    saveConnectionMock.mockReset().mockResolvedValue(undefined);
    refreshBucketsMock.mockReset().mockResolvedValue(undefined);
    showConfirmMock.mockReset().mockResolvedValue(true);
    readLastBucketMock.mockReset().mockReturnValue("bucket-a");
    selectBucketMock
      .mockReset()
      .mockImplementation(() => new Promise<undefined>(() => undefined));
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connecting = false;
    state.connectionId = "";
    renderFixture();
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://alpha.example.com";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "secret";
  });

  it("reveals the main layout while the restored listing is still pending", async () => {
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    state.buckets = [{ name: "bucket-a", creation_date: "2024-01-01" }];

    void app.handleConnect();

    await vi.waitFor(() => {
      expect(document.getElementById("main-layout")!.style.display).toBe(
        "flex",
      );
    });
    expect(selectBucketMock).toHaveBeenCalledWith("bucket-a");
    expect(document.getElementById("connection-screen")!.style.display).toBe(
      "none",
    );
    expect(showEmptyStateMock).not.toHaveBeenCalled();
  });

  it("the connecting tab is unsettled while its restored listing is still pending", async () => {
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    const { state } = await import("../state.ts");
    state.buckets = [{ name: "bucket-a", creation_date: "2024-01-01" }];

    void app.handleConnect();

    await vi.waitFor(() => {
      expect(selectBucketMock).toHaveBeenCalledWith("bucket-a");
    });
    expect(tabs.getActiveTab().settled).toBe(false);
  });

  it("a tab switch during the post-connect bucket selection stops the folder restore", async () => {
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.buckets = [{ name: "bucket-a", creation_date: "2024-01-01" }];
    // The tab already holds the identity the form connects with, so its view
    // survives the bind and names the folder the restore should open.
    tabs.bindActiveTab({
      protocol: "s3",
      endpoint: "https://alpha.example.com",
      accessKey: "AKIA",
    });
    const connecting = tabs.getActiveTab();
    tabs.setTabView(connecting.id, {
      bucket: "bucket-a",
      prefix: "docs/",
      history: [],
      historyIndex: -1,
      sortColumn: "name",
      sortAsc: true,
      filterText: "",
      bucketFilterText: "",
    });
    let finishSelect: (() => void) | undefined;
    selectBucketMock.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finishSelect = () => {
            state.currentBucket = "bucket-a";
            resolve(undefined);
          };
        }),
    );

    const restoring = app.handleConnect();
    await vi.waitFor(() => {
      expect(selectBucketMock).toHaveBeenCalledWith("bucket-a");
    });
    // The user clicks another tab while the bucket listing is pending.
    const other = tabs.createTab();
    expect(other).not.toBeNull();
    finishSelect?.();
    await restoring;

    expect(tabs.getActiveTab().id).toBe(other?.id);
    expect(vi.mocked(browser.navigateToFolder)).not.toHaveBeenCalled();
  });
});

const MEMORY_STORAGE_KEY = "s3-sidekick.connection-memory";

/**
 * Failure-mode inventory for the per-connection location memory: the key
 * must be name+endpoint only, records must never carry secrets, and every
 * malformed storage state must read as "nothing remembered" instead of
 * throwing or leaking.
 */
describe("connection location memory (pure logic)", () => {
  let app: typeof import("../app-connection.ts");

  beforeEach(async () => {
    vi.resetModules();
    window.localStorage.clear();
    app = await import("../app-connection.ts");
  });

  it("keys memory on the connection name and endpoint only", () => {
    expect(app.connectionMemoryKey("Production", "https://x.example.com")).toBe(
      "Production\nhttps://x.example.com",
    );
    // Same name, different endpoint: a distinct connection.
    expect(app.connectionMemoryKey("a", "https://x")).not.toBe(
      app.connectionMemoryKey("a", "https://y"),
    );
    // Same endpoint, different name: also distinct.
    expect(app.connectionMemoryKey("a", "https://x")).not.toBe(
      app.connectionMemoryKey("b", "https://x"),
    );
  });

  it("round-trips bucket and prefix and never stores credentials", () => {
    app.rememberConnectionLocation(
      "Production",
      "https://x.example.com",
      "bucket-a",
      "docs/",
      1_000,
    );

    const stored = JSON.parse(
      window.localStorage.getItem(MEMORY_STORAGE_KEY) ?? "{}",
    ) as Record<string, unknown>;
    const record = stored["Production\nhttps://x.example.com"] as Record<
      string,
      unknown
    >;
    expect(Object.keys(record).sort()).toEqual([
      "bucket",
      "lastUsedAt",
      "prefix",
    ]);
    expect(record.bucket).toBe("bucket-a");
    expect(record.prefix).toBe("docs/");

    expect(
      app.readConnectionLocation("Production", "https://x.example.com"),
    ).toEqual({
      bucket: "bucket-a",
      prefix: "docs/",
      lastUsedAt: 1_000,
    });
  });

  it("returns null for connections that were never remembered", () => {
    expect(app.readConnectionLocation("Ghost", "https://x.example.com")).toBe(
      null,
    );
    expect(app.readConnectionLocation("", "")).toBe(null);
  });

  it("overwrites the previous location for the same connection", () => {
    app.rememberConnectionLocation("a", "https://x", "bucket-1", "", 100);
    app.rememberConnectionLocation("a", "https://x", "bucket-2", "new/", 200);

    expect(app.readConnectionLocation("a", "https://x")).toEqual({
      bucket: "bucket-2",
      prefix: "new/",
      lastUsedAt: 200,
    });
  });

  it("reads nothing when the stored memory is corrupt JSON", () => {
    window.localStorage.setItem(MEMORY_STORAGE_KEY, "not-json{");
    expect(app.readConnectionLocation("a", "https://x")).toBe(null);
  });

  it("rejects memory that is not a key-to-record map", () => {
    window.localStorage.setItem(MEMORY_STORAGE_KEY, "42");
    expect(app.readConnectionLocation("a", "https://x")).toBe(null);
  });

  it("rejects individual records with malformed fields", () => {
    window.localStorage.setItem(
      MEMORY_STORAGE_KEY,
      JSON.stringify({
        "a\nhttps://x": { bucket: 7, prefix: "", lastUsedAt: 5 },
        "b\nhttps://x": { bucket: "ok", prefix: "", lastUsedAt: "soon" },
        "c\nhttps://x": { bucket: "ok", prefix: "", lastUsedAt: NaN },
      }),
    );
    expect(app.readConnectionLocation("a", "https://x")).toBe(null);
    expect(app.readConnectionLocation("b", "https://x")).toBe(null);
    expect(app.readConnectionLocation("c", "https://x")).toBe(null);
  });

  it("survives storage that refuses writes", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(() =>
      app.rememberConnectionLocation("a", "https://x", "bucket-a", "", 5),
    ).not.toThrow();
    vi.restoreAllMocks();
  });

  it("survives storage that refuses reads", () => {
    window.localStorage.setItem(
      MEMORY_STORAGE_KEY,
      JSON.stringify({
        "a\nhttps://x": { bucket: "b", prefix: "", lastUsedAt: 1 },
      }),
    );
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(app.readConnectionLocation("a", "https://x")).toBe(null);
    vi.restoreAllMocks();
  });

  it("forgets a removed connection", () => {
    app.rememberConnectionLocation("a", "https://x", "bucket-a", "", 5);
    app.forgetConnectionLocation("a", "https://x");
    expect(app.readConnectionLocation("a", "https://x")).toBe(null);
  });

  it("picks the most recent remembered connection that still exists", () => {
    app.rememberConnectionLocation("gone", "https://gone", "b", "", 300);
    app.rememberConnectionLocation("kept", "https://kept", "b", "", 100);
    app.rememberConnectionLocation("kept2", "https://kept2", "b", "", 200);

    // "gone" was removed from the saved list, so it is not a candidate.
    expect(
      app.mostRecentRememberedConnection([
        { name: "kept", endpoint: "https://kept" },
        { name: "kept2", endpoint: "https://kept2" },
      ]),
    ).toEqual({ name: "kept2", endpoint: "https://kept2", lastUsedAt: 200 });
  });

  it("returns null when no remembered connection matches a saved one", () => {
    app.rememberConnectionLocation("gone", "https://gone", "b", "", 300);
    expect(app.mostRecentRememberedConnection([])).toBe(null);
    expect(
      app.mostRecentRememberedConnection([
        { name: "x", endpoint: "https://x" },
      ]),
    ).toBe(null);
  });
});

describe("last-used marker label (pure logic)", () => {
  let app: typeof import("../app-connection.ts");

  beforeEach(async () => {
    vi.resetModules();
    app = await import("../app-connection.ts");
  });

  it("labels fresh, recent, and older uses", () => {
    const now = 1_000_000_000;
    expect(app.lastUsedLabel(now - 10_000, now)).toBe("just now");
    expect(app.lastUsedLabel(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(app.lastUsedLabel(now - 90 * 60_000, now)).toBe("1 hr ago");
    expect(app.lastUsedLabel(now - 3 * 3_600_000, now)).toBe("3 hr ago");
    expect(app.lastUsedLabel(now - 86_400_000, now)).toBe("1 day ago");
    expect(app.lastUsedLabel(now - 2 * 86_400_000, now)).toBe("2 days ago");
  });

  it("hides the marker for invalid or stale timestamps", () => {
    const now = 1_000_000_000;
    expect(app.lastUsedLabel(0, now)).toBe(null);
    expect(app.lastUsedLabel(Number.NaN, now)).toBe(null);
    expect(app.lastUsedLabel(now + 120_000, now)).toBe(null);
    expect(app.lastUsedLabel(now - 40 * 86_400_000, now)).toBe(null);
  });
});

describe("busy state, form reset, and saved-connection controls", () => {
  const WORK: Bookmark = {
    name: "Work",
    endpoint: "https://s3.example.test",
    region: "us-east-1",
    access_key: "AKIA",
    secret_key: "sek",
  };

  function fillS3Form(): void {
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      "https://s3.example.test";
    (document.getElementById("conn-region") as HTMLInputElement).value =
      "us-east-1";
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      "AKIA";
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      "sek";
  }

  function fillSavedList(): HTMLElement {
    const list = document.getElementById("conn-saved-list") as HTMLElement;
    list.innerHTML =
      `<li class="bookmark-item" data-index="0">` +
      `<button type="button" class="bookmark__edit">Edit</button>` +
      `</li>`;
    return list;
  }

  function saveLabel(): string {
    return (
      document.getElementById("bookmark-save-btn")?.textContent ?? ""
    ).trim();
  }

  beforeEach(async () => {
    vi.resetModules();
    disconnectMock.mockReset().mockResolvedValue(true);
    showConfirmMock.mockReset().mockResolvedValue(true);
    showPromptMock.mockReset().mockResolvedValue(null);
    updateBookmarkMock.mockReset().mockResolvedValue(true);
    saveConnectionMock.mockReset().mockResolvedValue(undefined);
    setStatusMock.mockReset();
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connecting = false;
    state.connectionId = "";
    state.activeTransferCount = 0;
  });

  afterEach(async () => {
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connecting = false;
    state.connectionId = "";
    state.activeTransferCount = 0;
  });

  it("disables the reconnect card and the saved-connection buttons while a connect is busy", async () => {
    let finishConnect: (region: string) => void = () => undefined;
    connectMock.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishConnect = resolve;
        }),
    );
    const list = fillSavedList();
    fillS3Form();
    const app = await import("../app-connection.ts");

    const pending = app.handleConnect();
    await vi.waitFor(() => expect(connectMock).toHaveBeenCalled());

    const reconnect = document.getElementById(
      "reconnect-card-btn",
    ) as HTMLButtonElement;
    expect(reconnect.disabled).toBe(true);
    expect(list.querySelector("button")?.disabled).toBe(true);

    finishConnect("us-east-1");
    await pending;
  });

  it("ignores New connection while a connect is busy, so typed details survive", async () => {
    let finishConnect: (region: string) => void = () => undefined;
    connectMock.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishConnect = resolve;
        }),
    );
    fillS3Form();
    const app = await import("../app-connection.ts");
    const pending = app.handleConnect();
    await vi.waitFor(() => expect(connectMock).toHaveBeenCalled());

    await app.handleNewConnection();

    expect(
      (document.getElementById("conn-endpoint") as HTMLInputElement).value,
    ).toBe("https://s3.example.test");

    finishConnect("us-east-1");
    await pending;
  });

  it("re-masks a revealed secret when starting a new connection", async () => {
    const secret = document.getElementById(
      "conn-secret-key",
    ) as HTMLInputElement;
    const toggle = document.getElementById(
      "secret-key-toggle",
    ) as HTMLButtonElement;
    secret.type = "text";
    toggle.textContent = "Hide";
    toggle.setAttribute("aria-pressed", "true");
    const app = await import("../app-connection.ts");

    await app.handleNewConnection();

    expect(secret.type).toBe("password");
    expect(toggle.textContent).toBe("Show");
  });

  it("does not switch to edit mode when the disconnect is declined", async () => {
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "conn-live";
    state.activeTransferCount = 1;
    showConfirmMock.mockResolvedValueOnce(false);
    const app = await import("../app-connection.ts");

    app.editSavedConnectionInline(WORK);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(disconnectMock).not.toHaveBeenCalled();
    expect(saveLabel()).toBe("Save connection");
    expect(
      (document.getElementById("conn-name") as HTMLInputElement).value,
    ).toBe("");
  });

  it("switches to edit mode once the disconnect is confirmed", async () => {
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "conn-live";
    state.activeTransferCount = 1;
    showConfirmMock.mockResolvedValueOnce(true);
    // The backend ends the session; the mock has to clear the state the same way.
    disconnectMock.mockImplementationOnce(async () => {
      state.connected = false;
      state.connectionId = "";
      return true;
    });
    const app = await import("../app-connection.ts");

    app.editSavedConnectionInline(WORK);

    await vi.waitFor(() => expect(saveLabel()).toBe("Update connection"));
    expect(disconnectMock).toHaveBeenCalled();
    expect(
      (document.getElementById("conn-name") as HTMLInputElement).value,
    ).toBe("Work");
  });

  it("keeps the save button's icon when the edit label changes", async () => {
    const app = await import("../app-connection.ts");
    const icon = document.getElementById("bookmark-save-icon");
    const saveBtn = document.getElementById(
      "bookmark-save-btn",
    ) as HTMLButtonElement;

    app.editSavedConnectionInline(WORK);

    expect(saveLabel()).toBe("Update connection");
    expect(document.getElementById("bookmark-save-icon")).toBe(icon);
    expect(saveBtn.contains(icon)).toBe(true);
  });

  it("leaves saved-connection rows out of the tab order after a connect ends", async () => {
    const list = fillSavedList();
    fillS3Form();
    connectMock.mockRejectedValueOnce(new Error("Refused."));
    const app = await import("../app-connection.ts");

    await app.handleConnect();

    const row = list.querySelector("li") as HTMLElement;
    expect(row.hasAttribute("tabindex")).toBe(false);
    expect(list.querySelector("button")?.disabled).toBe(false);
  });

  /** A connect that leaves a live session, as the real connect does. */
  function connectPublishesSession(): void {
    connectMock.mockImplementationOnce(async () => {
      const { state } = await import("../state.ts");
      state.connected = true;
      state.connectionId = "conn-1";
      state.endpoint = "https://s3.example.test";
      return "us-east-1";
    });
  }

  it("does not write a prompted secret to the last connection when the store is declined", async () => {
    connectPublishesSession();
    showPromptMock.mockResolvedValueOnce("typed-secret");
    showConfirmMock.mockResolvedValueOnce(false);
    const app = await import("../app-connection.ts");

    await app.switchToBookmark(
      "Work",
      "https://s3.example.test",
      "us-east-1",
      "AKIA",
      "",
      "",
    );

    expect(showConfirmMock).toHaveBeenCalledWith(
      "Store secret key?",
      expect.any(String),
      expect.anything(),
    );
    expect(updateBookmarkMock).not.toHaveBeenCalled();
    // Only the connect's record exists, and it keeps no secret.
    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
    expect(saveConnectionMock).toHaveBeenCalledWith(
      "conn-1",
      "https://s3.example.test",
      "us-east-1",
      "AKIA",
      "",
      "",
    );
  });

  it("writes an agreed prompted secret to the last connection after storing it", async () => {
    connectPublishesSession();
    showPromptMock.mockResolvedValueOnce("typed-secret");
    showConfirmMock.mockResolvedValueOnce(true);
    const app = await import("../app-connection.ts");

    await app.switchToBookmark(
      "Work",
      "https://s3.example.test",
      "us-east-1",
      "AKIA",
      "",
      "",
    );

    expect(updateBookmarkMock).toHaveBeenCalledWith(
      { endpoint: "https://s3.example.test", access_key: "AKIA" },
      { secret_key: "typed-secret" },
    );
    expect(saveConnectionMock).toHaveBeenCalledTimes(2);
    expect(saveConnectionMock).toHaveBeenLastCalledWith(
      "conn-1",
      "https://s3.example.test",
      "us-east-1",
      "AKIA",
      "typed-secret",
      "",
    );
  });
});

describe("workspace tabs over the live session", () => {
  const ENDPOINT = "https://alpha.example.com";
  const OTHER_ENDPOINT = "https://beta.example.com";
  const ACCESS_KEY = "AKIA-TAB-TEST";
  const SECRET = "wJalrXUtnFEMI-SECRET-KEY-DO-NOT-STORE";

  function fillS3Form(endpoint: string, secret: string): void {
    (document.getElementById("conn-endpoint") as HTMLInputElement).value =
      endpoint;
    (document.getElementById("conn-access-key") as HTMLInputElement).value =
      ACCESS_KEY;
    (document.getElementById("conn-secret-key") as HTMLInputElement).value =
      secret;
  }

  beforeEach(async () => {
    vi.resetModules();
    connectMock.mockReset().mockImplementation(publishSessionLikeConnect);
    disconnectMock.mockReset().mockResolvedValue(true);
    saveConnectionMock.mockReset().mockResolvedValue(undefined);
    refreshBucketsMock.mockReset().mockResolvedValue(undefined);
    showConfirmMock.mockReset().mockResolvedValue(true);
    requestCloseInspectorMock.mockReset().mockResolvedValue(true);
    readLastBucketMock.mockReset().mockReturnValue(null);
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connecting = false;
    state.connectionId = "";
    state.endpoint = "";
    state.buckets = [];
    state.browserVisible = false;
  });

  it("liveConnectionIdentity is null without a session and the identity once connected", async () => {
    const app = await import("../app-connection.ts");
    expect(app.liveConnectionIdentity()).toBeNull();

    fillS3Form(ENDPOINT, SECRET);
    await app.handleConnect();

    expect(app.liveConnectionIdentity()).toEqual({
      protocol: "s3",
      endpoint: ENDPOINT,
      accessKey: ACCESS_KEY,
    });
  });

  it("a same-identity form connect over a live session binds the new tab with no connect or disconnect", async () => {
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    const { state } = await import("../state.ts");
    fillS3Form(ENDPOINT, SECRET);
    await app.handleConnect();
    tabs.createTab();
    app.refreshConnectionSurface();
    expect(document.getElementById("connection-screen")!.style.display).toBe(
      "flex",
    );
    connectMock.mockClear();
    disconnectMock.mockClear();

    // No secret typed: the live session already holds this identity.
    fillS3Form(ENDPOINT, "");
    await app.handleConnect();

    expect(connectMock).not.toHaveBeenCalled();
    expect(disconnectMock).not.toHaveBeenCalled();
    expect(tabs.getActiveTab().identity).toEqual({
      protocol: "s3",
      endpoint: ENDPOINT,
      accessKey: ACCESS_KEY,
    });
    expect(state.browserVisible).toBe(true);
    expect(document.getElementById("main-layout")!.style.display).toBe("flex");
    await vi.waitFor(() => {
      expect(tabs.getActiveTab().settled).toBe(true);
    });
  });

  it("a different-identity form connect closes the live session before connecting", async () => {
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    const { state } = await import("../state.ts");
    fillS3Form(ENDPOINT, SECRET);
    await app.handleConnect();
    tabs.createTab();
    app.refreshConnectionSurface();
    disconnectMock.mockImplementationOnce(async () => {
      state.connected = false;
      state.endpoint = "";
      state.connectionId = "";
      return true;
    });
    connectMock.mockClear();

    fillS3Form(OTHER_ENDPOINT, SECRET);
    await app.handleConnect();

    expect(disconnectMock).toHaveBeenCalledTimes(1);
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(app.liveConnectionIdentity()).toEqual({
      protocol: "s3",
      endpoint: OTHER_ENDPOINT,
      accessKey: ACCESS_KEY,
    });
  });

  it("a different-identity connect while the browser is visible supersedes without disconnecting or prompting", async () => {
    const app = await import("../app-connection.ts");
    const { state } = await import("../state.ts");
    fillS3Form(ENDPOINT, SECRET);
    await app.handleConnect();
    expect(state.browserVisible).toBe(true);
    connectMock.mockClear();
    disconnectMock.mockClear();
    showConfirmMock.mockClear();
    // A pending transfer would make the teardown prompt; none may appear here.
    state.activeTransferCount = 1;

    fillS3Form(OTHER_ENDPOINT, SECRET);
    await app.handleConnect();
    state.activeTransferCount = 0;

    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(disconnectMock).not.toHaveBeenCalled();
    expect(showConfirmMock).not.toHaveBeenCalled();
  });

  it("setConnectionUI(true) shows the connect screen while the active tab is unbound", async () => {
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    const { state } = await import("../state.ts");
    fillS3Form(ENDPOINT, SECRET);
    await app.handleConnect();
    tabs.createTab();

    app.setConnectionUI(true);

    expect(document.getElementById("connection-screen")!.style.display).toBe(
      "flex",
    );
    expect(document.getElementById("main-layout")!.style.display).toBe("none");
    expect(state.connected).toBe(true);
    expect(state.browserVisible).toBe(false);
  });

  it("captureActiveTabView stores nothing while the active tab is not settled or not live", async () => {
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    fillS3Form(ENDPOINT, SECRET);
    await app.handleConnect();
    const liveTab = tabs.getActiveTab();

    tabs.setTabSettled(liveTab.id, false);
    app.captureActiveTabView();
    expect(tabs.getTab(liveTab.id)?.view).toBeNull();

    tabs.setTabSettled(liveTab.id, true);
    const newTab = tabs.createTab();
    app.refreshConnectionSurface();
    app.captureActiveTabView();
    expect(tabs.getTab(newTab!.id)?.view).toBeNull();
    expect(tabs.getTab(liveTab.id)?.view).toBeNull();

    // The same call stores the view once the live tab is active and settled.
    tabs.setActiveTab(liveTab.id);
    app.refreshConnectionSurface();
    app.captureActiveTabView();
    expect(tabs.getTab(liveTab.id)?.view).not.toBeNull();
  });

  it("a successful connect settles the connecting tab that a superseded restore left unsettled", async () => {
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    const { state } = await import("../state.ts");
    const connecting = tabs.getActiveTab();
    // A restore that a later tab click superseded leaves its tab unsettled.
    tabs.setTabSettled(connecting.id, false);
    fillS3Form(ENDPOINT, SECRET);

    await app.handleConnect();

    expect(tabs.getTab(connecting.id)?.settled).toBe(true);
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    app.captureActiveTabView();
    expect(tabs.getTab(connecting.id)?.view?.prefix).toBe("docs/");
  });

  it("a captured tab view never contains the secret key", async () => {
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    const { state } = await import("../state.ts");
    fillS3Form(ENDPOINT, SECRET);
    await app.handleConnect();
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";

    app.captureActiveTabView();

    const view = tabs.getActiveTab().view;
    expect(view).not.toBeNull();
    expect(view?.bucket).toBe("bucket-a");
    expect(JSON.stringify(tabs.getTabs())).not.toContain(SECRET);
  });
});
