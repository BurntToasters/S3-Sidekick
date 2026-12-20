/**
 * Workspace tab controller. The tab store (tabs.ts) holds what each tab
 * remembers; this module renders the strip and decides what a tab action
 * does to the single live session. It never reconnects a neighbor on its own,
 * and it never disconnects unless a tab that owns the live session is closed.
 */
import { invalidateTabTransition, state } from "./state.ts";
import {
  applyConnectionFormDraft,
  captureActiveTabView,
  clearConnectionFormSecrets,
  confirmSessionTeardown,
  findSavedConnectionForIdentity,
  handleDisconnect,
  handleNewConnection,
  isConnectionWorkInFlight,
  isSavedConnectionsLocked,
  liveConnectionIdentity,
  openSavedConnectionForIdentity,
  prefillConnectionForm,
  readConnectionFormDraft,
  refreshConnectionSurface,
  restoreActiveTabLocation,
  savedConnectionNameForIdentity,
  settleActiveTabAfterCommittedNavigation,
  setNewTabHandler,
  TABS_SURFACE_EVENT,
} from "./app-connection.ts";
import { LISTING_COMMITTED_EVENT } from "./browser.ts";
import { listen } from "@tauri-apps/api/event";
import { isConnectionAccessLocked } from "./connection.ts";
import { requestCloseInspector } from "./inspector.ts";
import {
  runTabCommand,
  setTabCommandHandlers,
  tabCommandsBlocked,
} from "./keyboard.ts";
import { setStatus } from "./app-status.ts";
import { reportAsyncActionFailure } from "./async-action-report.ts";
import { getIconHtml } from "./icons.ts";
import {
  MAX_TABS,
  createTab,
  getActiveTab,
  getTab,
  getTabs,
  removeTab,
  setActiveTab,
  setTabDraft,
  subscribe,
  tabIsLive,
  tabLabel,
  tabsOnIdentity,
  type TabIdentity,
  type WorkspaceTab,
} from "./tabs.ts";

const BUSY_MESSAGE = "Wait for the connection to finish before changing tabs.";
const RECONNECT_SECRET_MESSAGE = "Enter the secret to reconnect this tab.";

/**
 * Bumped by every tab action. An action that awaited something stops applying
 * its remaining steps once a newer action has started, so rapid clicks never
 * leave a stale tab active or a stale location restored.
 */
let tabActionGeneration = 0;

/**
 * A connect, teardown, saved-connection switch, secret proof, or test owns the
 * form and the active tab. Read the connection layer's real busy state instead
 * of a disabled control, because a stuck disabled button must never become the
 * authority that blocks every tab.
 */
function tabWorkInFlight(): boolean {
  return isConnectionWorkInFlight();
}

/**
 * Saved connections or connection access locked: the strip is hidden, and a
 * tab action reached by a shortcut must do nothing, silently.
 */
function tabsLocked(): boolean {
  return isSavedConnectionsLocked() || isConnectionAccessLocked();
}

/** Refuse a tab change while a connect or test is in flight. Returns true when refused. */
function refuseWhileBusy(): boolean {
  if (!tabWorkInFlight()) return false;
  setStatus(BUSY_MESSAGE, 5000);
  return true;
}

function runTabAction(label: string, action: () => Promise<void>): void {
  void action().catch((err: unknown) => reportAsyncActionFailure(label, err));
}

/**
 * Show the surface that matches the active tab: the browser when its live
 * session is this tab's, otherwise the connect form for what the tab holds.
 */
async function showActiveTabSurface(): Promise<void> {
  const tab = getActiveTab();
  if (tabIsLive(tab, liveConnectionIdentity())) {
    refreshConnectionSurface();
    await restoreActiveTabLocation();
    return;
  }
  refreshConnectionSurface();
  if (tab.identity === null) {
    await handleNewConnection();
  } else {
    prefillConnectionForm(tab.identity);
  }
  // What the user typed before leaving this tab wins over the blank or
  // prefilled form. The draft never holds a secret, so those fields stay empty.
  const draft = getActiveTab().draft;
  if (draft !== null) applyConnectionFormDraft(draft);
}

/**
 * Keep the non-secret fields of the connect form before leaving a tab that
 * shows it. A live tab shows the browser, so it has no form to keep.
 */
function captureActiveTabDraft(): void {
  const tab = getActiveTab();
  if (tabIsLive(tab, liveConnectionIdentity())) return;
  setTabDraft(tab.id, readConnectionFormDraft());
}

/** Open a New tab without disconnecting the live session. */
export async function openNewTab(): Promise<void> {
  if (tabsLocked()) return;
  if (refuseWhileBusy()) return;
  const generation = ++tabActionGeneration;
  if (!(await requestCloseInspector())) return;
  if (generation !== tabActionGeneration || tabWorkInFlight()) return;
  // The inspector await can span a lock. Do not create a tab behind it.
  if (tabsLocked()) return;

  captureActiveTabView();
  captureActiveTabDraft();
  const tab = createTab();
  if (tab === null) {
    setStatus(`Tab limit reached (${MAX_TABS}).`, 5000);
    return;
  }
  // Only a tab that actually opened may invalidate the previous transition.
  invalidateTabTransition();
  refreshConnectionSurface();
  await handleNewConnection();
}

/** Activate a tab, reconnecting its saved connection when the tab is offline. */
export async function switchToTab(id: string): Promise<void> {
  if (tabsLocked()) return;
  if (getTab(id) === undefined) return;
  if (getActiveTab().id === id) return;
  if (refuseWhileBusy()) return;

  const generation = ++tabActionGeneration;
  if (!(await requestCloseInspector())) return;
  if (
    generation !== tabActionGeneration ||
    getTab(id) === undefined ||
    tabWorkInFlight()
  ) {
    return;
  }
  if (tabsLocked()) return;

  captureActiveTabView();
  captureActiveTabDraft();
  // The draft holds only non-secret fields. Drop the previous tab's secrets
  // before any prompt or await, so a cancelled reconnect cannot leave them in
  // the shared form either.
  clearConnectionFormSecrets();
  const previousId = getActiveTab().id;
  if (!setActiveTab(id)) return;
  // The tab being left no longer owns a transition or a failed-location block.
  invalidateTabTransition();
  const target = getTab(id);
  if (target === undefined) return;
  const identity = target.identity;

  if (identity === null || tabIsLive(target, liveConnectionIdentity())) {
    await showActiveTabSurface();
    return;
  }
  if (findSavedConnectionForIdentity(identity) === null) {
    await showActiveTabSurface();
    setStatus(RECONNECT_SECRET_MESSAGE, 5000);
    return;
  }

  refreshConnectionSurface();
  const reconnected = await openSavedConnectionForIdentity(identity);
  if (generation !== tabActionGeneration || reconnected) return;
  if (liveConnectionIdentity() !== null) {
    // The user cancelled the transfer prompt, so the live session stays and
    // the tab they were on stays active.
    setActiveTab(previousId);
    await showActiveTabSurface();
    return;
  }
  // No session is live: keep the form and its connect error as the connection
  // layer left them. The target stays active on the connect screen.
  refreshConnectionSurface();
}

/** Close a tab. Closing the last tab on the live session tears it down after a transfer check. */
export async function closeTab(id: string): Promise<void> {
  if (tabsLocked()) return;
  if (getTab(id) === undefined) return;
  if (refuseWhileBusy()) return;

  const generation = ++tabActionGeneration;
  const wasActive = getActiveTab().id === id;
  if (wasActive && !(await requestCloseInspector())) return;
  const closing = getTab(id);
  if (
    generation !== tabActionGeneration ||
    closing === undefined ||
    tabWorkInFlight()
  ) {
    return;
  }
  if (tabsLocked()) return;

  const live = liveConnectionIdentity();
  if (tabIsLive(closing, live) && tabsOnIdentity(live).length === 1) {
    if (!(await confirmSessionTeardown("Closing this tab"))) return;
    if (generation !== tabActionGeneration) return;
    if (!(await handleDisconnect())) return;
  }

  const activeBefore = getActiveTab().id;
  removeTab(id);
  // The store picks the neighbor; it is activated passively and never reconnected.
  if (getActiveTab().id !== activeBefore) {
    invalidateTabTransition();
    await showActiveTabSurface();
  } else {
    refreshConnectionSurface();
  }
}

/** Activate the tab after the active one, wrapping at the end. */
export async function nextTab(): Promise<void> {
  await cycleTab(1);
}

/** Activate the tab before the active one, wrapping at the start. */
export async function previousTab(): Promise<void> {
  await cycleTab(-1);
}

async function cycleTab(step: 1 | -1): Promise<void> {
  const tabs = getTabs();
  if (tabs.length < 2) return;
  const index = tabs.findIndex((tab) => tab.id === getActiveTab().id);
  const target = tabs[(index + step + tabs.length) % tabs.length];
  if (target === undefined) return;
  await switchToTab(target.id);
}

function savedNameFor(tab: WorkspaceTab): string | null {
  return tab.identity === null
    ? null
    : savedConnectionNameForIdentity(tab.identity);
}

function buildTabElement(
  tab: WorkspaceTab,
  live: TabIdentity | null,
  active: boolean,
): HTMLElement {
  const label = tabLabel(tab, savedNameFor(tab));

  const wrap = document.createElement("div");
  wrap.className = "tab-strip__tab";
  wrap.dataset.tabId = tab.id;
  wrap.dataset.live = String(tabIsLive(tab, live));
  wrap.dataset.active = String(active);

  const select = document.createElement("button");
  select.type = "button";
  select.className = "tab-strip__select";
  select.setAttribute("role", "tab");
  select.setAttribute("aria-selected", String(active));
  select.tabIndex = active ? 0 : -1;
  select.textContent = label;
  select.title = label;

  const close = document.createElement("button");
  close.type = "button";
  close.className = "tab-strip__close";
  close.setAttribute("aria-label", `Close tab: ${label}`);
  // The icon markup is a static registry string, never tab data.
  close.innerHTML = getIconHtml("x");

  wrap.append(select, close);
  return wrap;
}

interface FocusedTabControl {
  tabId: string;
  kind: "select" | "close";
}

function focusedTabControl(list: HTMLElement): FocusedTabControl | null {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || !list.contains(focused)) return null;
  const tabId = focused.closest<HTMLElement>(".tab-strip__tab")?.dataset.tabId;
  if (!tabId) return null;
  return {
    tabId,
    kind: focused.classList.contains("tab-strip__close") ? "close" : "select",
  };
}

function restoreTabFocus(
  list: HTMLElement,
  focus: FocusedTabControl | null,
): void {
  if (!focus) return;
  const tabEl = Array.from(
    list.querySelectorAll<HTMLElement>(".tab-strip__tab"),
  ).find((el) => el.dataset.tabId === focus.tabId);
  const selector =
    focus.kind === "close" ? ".tab-strip__close" : ".tab-strip__select";
  tabEl?.querySelector<HTMLElement>(selector)?.focus();
}

function focusTabSelect(id: string): void {
  const tabEl = Array.from(
    document.querySelectorAll<HTMLElement>("#tab-list .tab-strip__tab"),
  ).find((el) => el.dataset.tabId === id);
  tabEl?.querySelector<HTMLElement>(".tab-strip__select")?.focus();
}

/**
 * Rebuild the strip from the tab store. Hidden while saved connections or
 * connection access are locked; the tabs themselves survive the lock.
 */
export function renderTabStrip(): void {
  const strip = document.getElementById("tab-strip");
  const list = document.getElementById("tab-list");
  const newButton = document.getElementById(
    "tab-new",
  ) as HTMLButtonElement | null;
  if (!strip || !list || !newButton) return;

  strip.hidden = isSavedConnectionsLocked() || isConnectionAccessLocked();
  newButton.disabled = getTabs().length >= MAX_TABS || state.connecting;

  const focus = focusedTabControl(list);
  const live = liveConnectionIdentity();
  const activeId = getActiveTab().id;
  list.replaceChildren(
    ...getTabs().map((tab) => buildTabElement(tab, live, tab.id === activeId)),
  );
  restoreTabFocus(list, focus);
}

function onTabListClick(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target : null;
  const id = target?.closest<HTMLElement>(".tab-strip__tab")?.dataset.tabId;
  if (!id || !target) return;
  if (target.closest(".tab-strip__close")) {
    runTabAction("Close tab", () => closeTab(id));
    return;
  }
  if (target.closest(".tab-strip__select")) {
    runTabAction("Switch tab", () => switchToTab(id));
  }
}

/** Left and Right move between tabs and activate the one reached, as a tablist does. */
function onTabListKeydown(event: KeyboardEvent): void {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const target = event.target instanceof Element ? event.target : null;
  const focusedId =
    target?.closest<HTMLElement>(".tab-strip__tab")?.dataset.tabId;
  if (!focusedId) return;

  const tabs = getTabs();
  const index = tabs.findIndex((tab) => tab.id === focusedId);
  if (index < 0) return;
  event.preventDefault();
  const step = event.key === "ArrowRight" ? 1 : -1;
  const nextId = tabs[(index + step + tabs.length) % tabs.length]?.id;
  if (!nextId) return;
  runTabAction("Switch tab", async () => {
    await switchToTab(nextId);
    if (getActiveTab().id === nextId) focusTabSelect(nextId);
  });
}

/** Emitted by the macOS app menu's New Tab (Cmd+T) and Close Tab (Cmd+W) items. */
const MENU_TAB_COMMAND_EVENT = "menu-tab-command";

type MenuTabCommand = "newTab" | "closeTab";

/** Accept only the exact payloads the native menu emits. Anything else is ignored. */
function menuTabCommand(payload: unknown): MenuTabCommand | null {
  if (payload === "newTab" || payload === "closeTab") return payload;
  return null;
}

/**
 * Run the tab command the native menu asked for, behind the same gate the
 * keyboard chords use. A failed listen is reported, never thrown at startup.
 */
function listenForMenuTabCommands(): void {
  void listen<unknown>(MENU_TAB_COMMAND_EVENT, (event) => {
    const command = menuTabCommand(event.payload);
    if (command === null || tabCommandsBlocked()) return;
    runTabCommand(command);
  }).catch((err: unknown) =>
    reportAsyncActionFailure("Listening for tab menu commands", err),
  );
}

/** Wire the strip and the command entry points. Call once at startup, after the switcher is wired. */
export function initTabs(): void {
  document
    .getElementById("tab-new")
    ?.addEventListener("click", () => runTabAction("New tab", openNewTab));
  const list = document.getElementById("tab-list");
  list?.addEventListener("click", onTabListClick);
  list?.addEventListener("keydown", onTabListKeydown);

  subscribe(renderTabStrip);
  document.addEventListener(TABS_SURFACE_EVENT, renderTabStrip);
  // A committed user navigation (bucket, folder, breadcrumb, history) settles
  // the active tab unless a restore still owns it.
  document.addEventListener(LISTING_COMMITTED_EVENT, () =>
    settleActiveTabAfterCommittedNavigation(),
  );

  setNewTabHandler(() => runTabAction("New tab", openNewTab));
  setTabCommandHandlers({
    newTab: () => runTabAction("New tab", openNewTab),
    closeTab: () =>
      runTabAction("Close tab", () => closeTab(getActiveTab().id)),
    nextTab: () => runTabAction("Next tab", nextTab),
    previousTab: () => runTabAction("Previous tab", previousTab),
  });
  listenForMenuTabCommands();
  renderTabStrip();
}
