/**
 * Workspace tab store. Pure state: no DOM, no IPC, and no imports from the
 * app modules. A tab remembers which saved connection it was opened on
 * (identity) and where the user was browsing (view). Liveness is never
 * stored; it is derived from the single live session by the caller.
 *
 * The identity holds only protocol, endpoint and access key. It never holds a
 * secret key, a session token, a password, or a connection session ID.
 */

export type TabIdentity = {
  protocol: "s3" | "sftp";
  endpoint: string;
  accessKey: string;
};

export type TabHistoryEntry = { bucket: string; prefix: string };

export type TabView = {
  bucket: string;
  prefix: string;
  history: TabHistoryEntry[];
  historyIndex: number;
  sortColumn: "name" | "size" | "modified";
  sortAsc: boolean;
  filterText: string;
  bucketFilterText: string;
};

/**
 * What a tab's connect form held when the user left it, so switching back does
 * not lose typing. Only non-secret fields: never a secret key, session token,
 * password, passphrase or private key.
 */
export type TabFormDraft =
  | { protocol: "s3"; endpoint: string; region: string; accessKey: string }
  | {
      protocol: "sftp";
      host: string;
      port: string;
      username: string;
      auth: "password" | "key" | "keyboard-interactive";
    };

export type WorkspaceTab = {
  id: string;
  identity: TabIdentity | null;
  view: TabView | null;
  draft: TabFormDraft | null;
  settled: boolean;
};

export const MAX_TABS = 12;

const NEW_TAB_LABEL = "New tab";
const LABEL_SEPARATOR = " · ";

type TabStore = { tabs: WorkspaceTab[]; activeId: string };

const listeners = new Set<() => void>();
let nextTabNumber = 1;

function newUnboundTab(): WorkspaceTab {
  const tab: WorkspaceTab = {
    id: `tab-${nextTabNumber}`,
    identity: null,
    view: null,
    draft: null,
    settled: true,
  };
  nextTabNumber += 1;
  return tab;
}

function freshStore(): TabStore {
  const tab = newUnboundTab();
  return { tabs: [tab], activeId: tab.id };
}

let store: TabStore = freshStore();

function copyIdentity(identity: TabIdentity): TabIdentity {
  return {
    protocol: identity.protocol,
    endpoint: identity.endpoint,
    accessKey: identity.accessKey,
  };
}

function copyView(view: TabView): TabView {
  return {
    bucket: view.bucket,
    prefix: view.prefix,
    history: view.history.map((entry) => ({
      bucket: entry.bucket,
      prefix: entry.prefix,
    })),
    historyIndex: view.historyIndex,
    sortColumn: view.sortColumn,
    sortAsc: view.sortAsc,
    filterText: view.filterText,
    bucketFilterText: view.bucketFilterText,
  };
}

/** Copy only the known non-secret fields, so an extra field passed in is never kept. */
function copyDraft(draft: TabFormDraft): TabFormDraft {
  if (draft.protocol === "sftp") {
    return {
      protocol: "sftp",
      host: draft.host,
      port: draft.port,
      username: draft.username,
      auth: draft.auth,
    };
  }
  return {
    protocol: "s3",
    endpoint: draft.endpoint,
    region: draft.region,
    accessKey: draft.accessKey,
  };
}

function replaceTab(id: string, next: WorkspaceTab): void {
  store = {
    tabs: store.tabs.map((tab) => (tab.id === id ? next : tab)),
    activeId: store.activeId,
  };
}

function findTab(id: string): WorkspaceTab | undefined {
  return store.tabs.find((tab) => tab.id === id);
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyTabsChanged(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

export function getTabs(): readonly WorkspaceTab[] {
  return store.tabs;
}

export function getActiveTab(): WorkspaceTab {
  const active = findTab(store.activeId);
  return active ?? store.tabs[0];
}

export function getTab(id: string): WorkspaceTab | undefined {
  return findTab(id);
}

export function createTab(): WorkspaceTab | null {
  if (store.tabs.length >= MAX_TABS) {
    return null;
  }
  const tab = newUnboundTab();
  store = { tabs: [...store.tabs, tab], activeId: tab.id };
  notifyTabsChanged();
  return tab;
}

export function removeTab(id: string): WorkspaceTab | null {
  const index = store.tabs.findIndex((tab) => tab.id === id);
  if (index === -1) {
    return null;
  }

  if (store.tabs.length === 1) {
    const replacement = newUnboundTab();
    store = { tabs: [replacement], activeId: replacement.id };
    notifyTabsChanged();
    return replacement;
  }

  const remaining = store.tabs.filter((tab) => tab.id !== id);
  let activeId = store.activeId;
  if (store.activeId === id) {
    // The right neighbor takes the removed tab's slot; at the right edge
    // the left neighbor is the last tab left.
    const neighbor =
      index < remaining.length ? remaining[index] : remaining.at(-1);
    activeId = neighbor?.id ?? store.activeId;
  }
  store = { tabs: remaining, activeId };
  notifyTabsChanged();
  return getActiveTab();
}

export function setActiveTab(id: string): boolean {
  if (findTab(id) === undefined) {
    return false;
  }
  if (store.activeId !== id) {
    store = { tabs: store.tabs, activeId: id };
    notifyTabsChanged();
  }
  return true;
}

/** Bind one exact tab, not whichever tab happens to be active when a connect returns. */
export function bindTab(id: string, identity: TabIdentity): void {
  const current = findTab(id);
  if (current === undefined) {
    return;
  }
  const next = copyIdentity(identity);
  const view = sameIdentity(current.identity, next) ? current.view : null;
  // A connected tab shows its identity, so an earlier form draft is stale.
  replaceTab(id, { ...current, identity: next, view, draft: null });
  notifyTabsChanged();
}

export function bindActiveTab(identity: TabIdentity): void {
  bindTab(getActiveTab().id, identity);
}

export function setTabView(id: string, view: TabView | null): void {
  const tab = findTab(id);
  if (tab === undefined) {
    return;
  }
  replaceTab(id, { ...tab, view: view === null ? null : copyView(view) });
  notifyTabsChanged();
}

export function setTabDraft(id: string, draft: TabFormDraft | null): void {
  const tab = findTab(id);
  if (tab === undefined) {
    return;
  }
  replaceTab(id, { ...tab, draft: draft === null ? null : copyDraft(draft) });
  notifyTabsChanged();
}

export function setTabSettled(id: string, settled: boolean): void {
  const tab = findTab(id);
  if (tab === undefined || tab.settled === settled) {
    return;
  }
  replaceTab(id, { ...tab, settled });
  notifyTabsChanged();
}

export function sameIdentity(
  a: TabIdentity | null,
  b: TabIdentity | null,
): boolean {
  if (a === null || b === null) {
    return false;
  }
  return (
    a.protocol === b.protocol &&
    a.endpoint === b.endpoint &&
    a.accessKey === b.accessKey
  );
}

export function tabIsLive(
  tab: WorkspaceTab,
  liveIdentity: TabIdentity | null,
): boolean {
  return sameIdentity(tab.identity, liveIdentity);
}

export function tabsOnIdentity(identity: TabIdentity | null): WorkspaceTab[] {
  return store.tabs.filter((tab) => sameIdentity(tab.identity, identity));
}

function hostOf(endpoint: string): string | null {
  try {
    return new URL(endpoint).host || null;
  } catch {
    return null;
  }
}

function endpointLabel(endpoint: string): string {
  const trimmed = endpoint.trim();
  return hostOf(trimmed) ?? trimmed;
}

function leafOf(view: TabView): string {
  const segments = view.prefix
    .split("/")
    .filter((segment) => segment.length > 0);
  return segments.at(-1) ?? view.bucket;
}

export function tabLabel(tab: WorkspaceTab, savedName: string | null): string {
  if (tab.identity === null) {
    return NEW_TAB_LABEL;
  }
  const base =
    savedName !== null && savedName.length > 0
      ? savedName
      : endpointLabel(tab.identity.endpoint);
  if (tab.view === null) {
    return base;
  }
  const leaf = leafOf(tab.view);
  return leaf.length > 0 ? `${base}${LABEL_SEPARATOR}${leaf}` : base;
}

export function resetTabsForTests(): void {
  store = freshStore();
  listeners.clear();
}
