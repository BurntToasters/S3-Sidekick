import { beforeEach, describe, expect, it, vi } from "vitest";
import { closeTab, initTabs, openNewTab, switchToTab } from "../app-tabs.ts";
import {
  MAX_TABS,
  createTab,
  getActiveTab,
  getTabs,
  resetTabsForTests,
} from "../tabs.ts";
import {
  beginTabTransition,
  invalidateTabTransition,
  isTabTransitionActive,
} from "../state.ts";

/*
 * Failure modes (pure controller logic, reached by shortcuts the E2E lock case
 * cannot reach when #lock-view is not shown):
 * 1. A tab action runs while saved connections or connection access are locked
 *    and creates or removes a tab behind the lock.
 * 2. An unlocked New tab disconnects the live session instead of opening a tab.
 * 3. A native menu tab command with a payload other than "newTab" or "closeTab" runs a tab action.
 * 4. A native menu tab command runs behind a modal layer or the lock view.
 * 5. A failed listen for menu-tab-command throws out of initTabs and breaks startup.
 */

const mocks = vi.hoisted(() => ({
  savedLocked: { value: false },
  accessLocked: { value: false },
  handleNewConnection: vi.fn(async () => undefined),
  handleDisconnect: vi.fn(async () => true),
  refreshConnectionSurface: vi.fn(),
  captureActiveTabView: vi.fn(),
  requestCloseInspector: vi.fn(async () => true),
  listen: vi.fn(),
  runTabCommand: vi.fn(),
  tabBlocked: { value: false },
  connectionBusy: { value: false },
  reportAsyncActionFailure: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}));

vi.mock("../browser.ts", () => ({
  LISTING_COMMITTED_EVENT: "s3-sidekick:listing-committed",
}));

vi.mock("../app-connection.ts", () => ({
  applyConnectionFormDraft: vi.fn(),
  captureActiveTabView: mocks.captureActiveTabView,
  clearConnectionFormSecrets: vi.fn(),
  confirmSessionTeardown: vi.fn(async () => true),
  findSavedConnectionForIdentity: vi.fn(() => null),
  handleDisconnect: mocks.handleDisconnect,
  handleNewConnection: mocks.handleNewConnection,
  isConnectionWorkInFlight: () => mocks.connectionBusy.value,
  isSavedConnectionsLocked: () => mocks.savedLocked.value,
  liveConnectionIdentity: () => null,
  openSavedConnectionForIdentity: vi.fn(async () => false),
  prefillConnectionForm: vi.fn(),
  readConnectionFormDraft: vi.fn(() => ({
    protocol: "s3",
    endpoint: "",
    region: "",
    accessKey: "",
  })),
  refreshConnectionSurface: mocks.refreshConnectionSurface,
  restoreActiveTabLocation: vi.fn(async () => undefined),
  savedConnectionNameForIdentity: vi.fn(() => null),
  settleActiveTabAfterCommittedNavigation: vi.fn(),
  setNewTabHandler: vi.fn(),
  TABS_SURFACE_EVENT: "s3-sidekick:tabs-surface",
}));

vi.mock("../connection.ts", () => ({
  isConnectionAccessLocked: () => mocks.accessLocked.value,
}));

vi.mock("../inspector.ts", () => ({
  requestCloseInspector: mocks.requestCloseInspector,
}));

vi.mock("../keyboard.ts", () => ({
  setTabCommandHandlers: vi.fn(),
  runTabCommand: mocks.runTabCommand,
  tabCommandsBlocked: () => mocks.tabBlocked.value,
}));

vi.mock("../app-status.ts", () => ({
  setStatus: vi.fn(),
}));

vi.mock("../async-action-report.ts", () => ({
  reportAsyncActionFailure: mocks.reportAsyncActionFailure,
}));

vi.mock("../icons.ts", () => ({
  getIconHtml: () => "",
}));

describe("workspace tab actions", () => {
  beforeEach(() => {
    resetTabsForTests();
    mocks.savedLocked.value = false;
    mocks.accessLocked.value = false;
    mocks.tabBlocked.value = false;
    mocks.connectionBusy.value = false;
    vi.clearAllMocks();
  });

  it("with saved connections locked, openNewTab creates no tab and runs no connection flow", async () => {
    mocks.savedLocked.value = true;

    await openNewTab();

    expect(getTabs()).toHaveLength(1);
    expect(mocks.requestCloseInspector).not.toHaveBeenCalled();
    expect(mocks.handleNewConnection).not.toHaveBeenCalled();
    expect(mocks.handleDisconnect).not.toHaveBeenCalled();
  });

  it("with connection access locked, openNewTab creates no tab", async () => {
    mocks.accessLocked.value = true;

    await openNewTab();

    expect(getTabs()).toHaveLength(1);
    expect(mocks.handleNewConnection).not.toHaveBeenCalled();
  });

  it("with the lock held, closeTab removes no tab and never disconnects", async () => {
    const extra = createTab();
    expect(extra).not.toBeNull();
    mocks.savedLocked.value = true;

    await closeTab(extra?.id ?? "");

    expect(getTabs()).toHaveLength(2);
    expect(mocks.handleDisconnect).not.toHaveBeenCalled();
  });

  it("with the lock held, switchToTab leaves the active tab alone", async () => {
    const first = getActiveTab();
    createTab();
    mocks.accessLocked.value = true;

    await switchToTab(first.id);

    expect(getActiveTab().id).not.toBe(first.id);
    expect(mocks.refreshConnectionSurface).not.toHaveBeenCalled();
  });

  it("unlocked, openNewTab adds an active unbound tab and shows the connect form without disconnecting", async () => {
    await openNewTab();

    const tabs = getTabs();
    expect(tabs).toHaveLength(2);
    expect(getActiveTab().id).toBe(tabs[1]?.id);
    expect(getActiveTab().identity).toBeNull();
    expect(mocks.captureActiveTabView).toHaveBeenCalledTimes(1);
    expect(mocks.handleNewConnection).toHaveBeenCalledTimes(1);
    expect(mocks.handleDisconnect).not.toHaveBeenCalled();
  });

  it("refuses a tab switch while the connection layer reports work in flight", async () => {
    const first = getActiveTab();
    const second = createTab();
    expect(second).not.toBeNull();
    mocks.connectionBusy.value = true;

    await switchToTab(first.id);

    expect(getActiveTab().id).toBe(second?.id);
    expect(mocks.refreshConnectionSurface).not.toHaveBeenCalled();
    expect(mocks.handleDisconnect).not.toHaveBeenCalled();
  });

  it("keeps the active transition when a new tab is refused at the limit", async () => {
    while (getTabs().length < MAX_TABS) createTab();
    beginTabTransition();

    await openNewTab();

    expect(getTabs()).toHaveLength(MAX_TABS);
    expect(isTabTransitionActive()).toBe(true);
    expect(mocks.handleNewConnection).not.toHaveBeenCalled();
    invalidateTabTransition();
  });

  it("settles the active tab when a user navigation commits its listing", async () => {
    mocks.listen.mockResolvedValue(() => undefined);
    const app = await import("../app-connection.ts");
    initTabs();
    const settle = vi.mocked(app.settleActiveTabAfterCommittedNavigation);
    settle.mockClear();

    document.dispatchEvent(new Event("s3-sidekick:listing-committed"));

    expect(settle).toHaveBeenCalled();
  });
});

type MenuListener = (event: { payload: unknown }) => void;

describe("native tab menu commands", () => {
  let menuListener: MenuListener | null = null;

  beforeEach(() => {
    resetTabsForTests();
    menuListener = null;
    mocks.listen.mockImplementation(
      async (_name: string, handler: MenuListener) => {
        menuListener = handler;
        return () => undefined;
      },
    );
  });

  async function startTabs(): Promise<MenuListener> {
    initTabs();
    await vi.waitFor(() => expect(menuListener).not.toBeNull());
    if (menuListener === null) throw new Error("menu listener not registered");
    return menuListener;
  }

  it("subscribes to menu-tab-command at startup", async () => {
    await startTabs();
    expect(mocks.listen).toHaveBeenCalledWith(
      "menu-tab-command",
      expect.any(Function),
    );
  });

  it("runs newTab and closeTab for the exact menu payloads", async () => {
    const listener = await startTabs();

    listener({ payload: "newTab" });
    expect(mocks.runTabCommand).toHaveBeenLastCalledWith("newTab");

    listener({ payload: "closeTab" });
    expect(mocks.runTabCommand).toHaveBeenLastCalledWith("closeTab");
    expect(mocks.runTabCommand).toHaveBeenCalledTimes(2);
  });

  it("ignores any other payload", async () => {
    const listener = await startTabs();

    for (const payload of [
      "nextTab",
      "previousTab",
      "NewTab",
      "",
      null,
      undefined,
      { command: "newTab" },
    ]) {
      listener({ payload });
    }
    expect(mocks.runTabCommand).not.toHaveBeenCalled();
  });

  it("ignores menu tab commands while a modal layer or the lock view is open", async () => {
    const listener = await startTabs();
    mocks.tabBlocked.value = true;

    listener({ payload: "newTab" });
    listener({ payload: "closeTab" });
    expect(mocks.runTabCommand).not.toHaveBeenCalled();
  });

  it("reports a failed listen without breaking startup", async () => {
    const failure = new Error("event bridge unavailable");
    mocks.listen.mockRejectedValue(failure);

    expect(() => initTabs()).not.toThrow();
    await vi.waitFor(() =>
      expect(mocks.reportAsyncActionFailure).toHaveBeenCalledWith(
        "Listening for tab menu commands",
        failure,
      ),
    );
  });
});
