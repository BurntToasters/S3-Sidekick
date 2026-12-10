import { beforeEach, describe, expect, it, vi } from "vitest";
import { closeTab, openNewTab, switchToTab } from "../app-tabs.ts";
import {
  createTab,
  getActiveTab,
  getTabs,
  resetTabsForTests,
} from "../tabs.ts";

/*
 * Failure modes (pure controller logic, reached by shortcuts the E2E lock case
 * cannot reach when #lock-view is not shown):
 * 1. A tab action runs while saved connections or connection access are locked
 *    and creates or removes a tab behind the lock.
 * 2. An unlocked New tab disconnects the live session instead of opening a tab.
 */

const mocks = vi.hoisted(() => ({
  savedLocked: { value: false },
  accessLocked: { value: false },
  handleNewConnection: vi.fn(async () => undefined),
  handleDisconnect: vi.fn(async () => true),
  refreshConnectionSurface: vi.fn(),
  captureActiveTabView: vi.fn(),
  requestCloseInspector: vi.fn(async () => true),
}));

vi.mock("../app-connection.ts", () => ({
  captureActiveTabView: mocks.captureActiveTabView,
  confirmSessionTeardown: vi.fn(async () => true),
  findSavedConnectionForIdentity: vi.fn(() => null),
  handleDisconnect: mocks.handleDisconnect,
  handleNewConnection: mocks.handleNewConnection,
  isSavedConnectionsLocked: () => mocks.savedLocked.value,
  liveConnectionIdentity: () => null,
  openSavedConnectionForIdentity: vi.fn(async () => false),
  prefillConnectionForm: vi.fn(),
  refreshConnectionSurface: mocks.refreshConnectionSurface,
  restoreActiveTabLocation: vi.fn(async () => undefined),
  savedConnectionNameForIdentity: vi.fn(() => null),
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
}));

vi.mock("../app-status.ts", () => ({
  setStatus: vi.fn(),
}));

vi.mock("../async-action-report.ts", () => ({
  reportAsyncActionFailure: vi.fn(),
}));

vi.mock("../icons.ts", () => ({
  getIconHtml: () => "",
}));

describe("workspace tab actions", () => {
  beforeEach(() => {
    resetTabsForTests();
    mocks.savedLocked.value = false;
    mocks.accessLocked.value = false;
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
});
