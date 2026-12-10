import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_TABS,
  bindActiveTab,
  createTab,
  getActiveTab,
  getTab,
  getTabs,
  notifyTabsChanged,
  removeTab,
  resetTabsForTests,
  sameIdentity,
  setActiveTab,
  setTabDraft,
  setTabSettled,
  setTabView,
  subscribe,
  tabIsLive,
  tabLabel,
  tabsOnIdentity,
  type TabIdentity,
  type TabView,
  type WorkspaceTab,
} from "../tabs.ts";

/**
 * Failure-mode inventory, written before src/tabs.ts:
 * - A tab keeps the browsing view of a different connection after it is
 *   rebound, so the next server shows the previous bucket, folder or history.
 * - bindActiveTab or setTabView stores the caller's object, so a later caller
 *   mutation changes the stored identity or view.
 * - A tab identity carries a secret, a session ID, or any extra field passed in.
 * - removeTab activates the wrong neighbor, or leaves the strip empty.
 * - A refused or unknown-id call still notifies listeners, so the strip
 *   re-renders for nothing; a successful call notifies zero or twice.
 * - A tab id is reused after removal, so a stale reference points at a new tab.
 * - tabLabel prints a raw URL for a valid endpoint, ignores a saved name, or
 *   shows an empty leaf when the prefix ends with a slash.
 * - tabIsLive or tabsOnIdentity treats an unbound tab as live or matches null.
 * - A tab's connect-form draft keeps a secret, password, passphrase, session
 *   token, private key or any extra field passed in, or outlives a connect.
 */

const S3_ALPHA: TabIdentity = {
  protocol: "s3",
  endpoint: "https://s3.alpha.example.test",
  accessKey: "AKIAALPHA",
};

const S3_BETA: TabIdentity = {
  protocol: "s3",
  endpoint: "https://s3.beta.example.test",
  accessKey: "AKIABETA",
};

const SFTP_HOST: TabIdentity = {
  protocol: "sftp",
  endpoint: "files.example.test",
  accessKey: "deploy",
};

function makeView(overrides: Partial<TabView> = {}): TabView {
  return {
    bucket: "media",
    prefix: "",
    history: [{ bucket: "media", prefix: "" }],
    historyIndex: 0,
    sortColumn: "name",
    sortAsc: true,
    filterText: "",
    bucketFilterText: "",
    ...overrides,
  };
}

function mustCreate(): WorkspaceTab {
  const tab = createTab();
  if (tab === null) {
    throw new Error("createTab unexpectedly refused a tab");
  }
  return tab;
}

function mustTab(id: string): WorkspaceTab {
  const tab = getTab(id);
  if (tab === undefined) {
    throw new Error(`expected tab ${id} to exist`);
  }
  return tab;
}

function activeId(): string {
  return getActiveTab().id;
}

function idsOf(tabs: readonly WorkspaceTab[]): string[] {
  return tabs.map((tab) => tab.id);
}

function boundTab(identity: TabIdentity, view?: TabView): WorkspaceTab {
  bindActiveTab(identity);
  if (view !== undefined) {
    setTabView(activeId(), view);
  }
  return getActiveTab();
}

beforeEach(() => {
  resetTabsForTests();
});

describe("initial state", () => {
  it("starts with one unbound, settled tab that is active", () => {
    const tabs = getTabs();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toEqual({
      id: expect.any(String),
      identity: null,
      view: null,
      draft: null,
      settled: true,
    });
    expect(getActiveTab()).toEqual(tabs[0]);
  });
});

describe("createTab", () => {
  it("appends a new unbound tab after the existing ones and activates it", () => {
    const first = getActiveTab();
    const created = mustCreate();

    expect(idsOf(getTabs())).toEqual([first.id, created.id]);
    expect(activeId()).toBe(created.id);
    expect(created).toEqual({
      id: expect.any(String),
      identity: null,
      view: null,
      draft: null,
      settled: true,
    });
  });

  it("gives every tab a unique id and never reuses a removed id", () => {
    const seen = [activeId()];
    for (let i = 0; i < 3; i++) {
      seen.push(mustCreate().id);
    }
    expect(new Set(seen).size).toBe(seen.length);

    const last = seen[seen.length - 1];
    removeTab(last);
    const replacement = mustCreate();
    expect(seen).not.toContain(replacement.id);
  });

  it("refuses a tab past MAX_TABS and changes nothing", () => {
    for (let i = 1; i < MAX_TABS; i++) {
      expect(createTab()).not.toBeNull();
    }
    expect(getTabs()).toHaveLength(MAX_TABS);
    const before = idsOf(getTabs());
    const activeBefore = activeId();

    expect(createTab()).toBeNull();
    expect(idsOf(getTabs())).toEqual(before);
    expect(activeId()).toBe(activeBefore);
  });
});

describe("removeTab", () => {
  it("activates the right neighbor when the active tab is removed", () => {
    const a = getActiveTab();
    const b = mustCreate();
    const c = mustCreate();
    setActiveTab(b.id);

    const next = removeTab(b.id);

    expect(next).not.toBeNull();
    expect(next?.id).toBe(c.id);
    expect(idsOf(getTabs())).toEqual([a.id, c.id]);
    expect(activeId()).toBe(c.id);
  });

  it("activates the left neighbor when the rightmost active tab is removed", () => {
    const a = getActiveTab();
    const b = mustCreate();
    const c = mustCreate();
    setActiveTab(c.id);

    const next = removeTab(c.id);

    expect(next?.id).toBe(b.id);
    expect(idsOf(getTabs())).toEqual([a.id, b.id]);
    expect(activeId()).toBe(b.id);
  });

  it("keeps the active tab when a non-active tab is removed", () => {
    const a = getActiveTab();
    const b = mustCreate();
    const c = mustCreate();
    expect(activeId()).toBe(c.id);

    const fromLeft = removeTab(a.id);
    expect(fromLeft?.id).toBe(c.id);
    expect(activeId()).toBe(c.id);

    const fromMiddle = removeTab(b.id);
    expect(fromMiddle?.id).toBe(c.id);
    expect(idsOf(getTabs())).toEqual([c.id]);
  });

  it("replaces the only tab with a fresh unbound tab that is active", () => {
    const only = getActiveTab();

    const replacement = removeTab(only.id);

    expect(replacement).not.toBeNull();
    expect(replacement?.id).not.toBe(only.id);
    expect(getTabs()).toHaveLength(1);
    expect(getTabs()[0].id).toBe(replacement?.id);
    expect(activeId()).toBe(replacement?.id);
    expect(replacement?.identity).toBeNull();
    expect(replacement?.view).toBeNull();
    expect(replacement?.settled).toBe(true);
  });

  it("returns null and changes nothing for an unknown id", () => {
    const before = idsOf(getTabs());
    const activeBefore = activeId();

    expect(removeTab("tab-does-not-exist")).toBeNull();
    expect(idsOf(getTabs())).toEqual(before);
    expect(activeId()).toBe(activeBefore);
  });
});

describe("setActiveTab", () => {
  it("returns false and keeps the active tab for an unknown id", () => {
    const before = activeId();
    expect(setActiveTab("tab-does-not-exist")).toBe(false);
    expect(activeId()).toBe(before);
  });

  it("switches the active tab to a known id", () => {
    const first = getActiveTab();
    mustCreate();
    expect(setActiveTab(first.id)).toBe(true);
    expect(activeId()).toBe(first.id);
  });
});

describe("bindActiveTab", () => {
  it("stores the identity on an unbound tab with no view", () => {
    bindActiveTab(S3_ALPHA);
    expect(getActiveTab().identity).toEqual(S3_ALPHA);
    expect(getActiveTab().view).toBeNull();
  });

  it("keeps the view when the identity is the same value", () => {
    const view = makeView({ prefix: "photos/" });
    boundTab(S3_ALPHA, view);

    bindActiveTab({ ...S3_ALPHA });

    expect(getActiveTab().view).toEqual(makeView({ prefix: "photos/" }));
  });

  it("resets the view when the identity differs", () => {
    boundTab(S3_ALPHA, makeView({ prefix: "photos/" }));

    bindActiveTab(S3_BETA);

    expect(getActiveTab().identity).toEqual(S3_BETA);
    expect(getActiveTab().view).toBeNull();
  });

  it("resets the view when only the protocol or access key differs", () => {
    boundTab(S3_ALPHA, makeView());
    bindActiveTab({ ...S3_ALPHA, protocol: "sftp" });
    expect(getActiveTab().view).toBeNull();

    boundTab(S3_ALPHA, makeView());
    bindActiveTab({ ...S3_ALPHA, accessKey: "AKIAOTHER" });
    expect(getActiveTab().view).toBeNull();
  });

  it("stores a copy, so later mutation of the caller's identity does not leak in", () => {
    const mutable = { ...S3_ALPHA };
    bindActiveTab(mutable);

    mutable.endpoint = "https://evil.example.test";

    expect(getActiveTab().identity).toEqual(S3_ALPHA);
  });
});

describe("setTabView", () => {
  it("stores a deep copy, so later mutation of the input does not change the stored view", () => {
    bindActiveTab(S3_ALPHA);
    const id = activeId();
    const view = makeView({
      prefix: "photos/",
      history: [
        { bucket: "media", prefix: "" },
        { bucket: "media", prefix: "photos/" },
      ],
      historyIndex: 1,
    });
    const expected = makeView({
      prefix: "photos/",
      history: [
        { bucket: "media", prefix: "" },
        { bucket: "media", prefix: "photos/" },
      ],
      historyIndex: 1,
    });

    setTabView(id, view);
    view.prefix = "changed/";
    view.bucket = "other";
    view.history.push({ bucket: "other", prefix: "" });
    view.history[0].prefix = "mutated/";

    expect(mustTab(id).view).toEqual(expected);
  });

  it("clears the view when given null", () => {
    boundTab(S3_ALPHA, makeView());
    setTabView(activeId(), null);
    expect(getActiveTab().view).toBeNull();
  });

  it("only changes the tab it names", () => {
    const first = getActiveTab();
    bindActiveTab(S3_ALPHA);
    const second = mustCreate();
    bindActiveTab(S3_BETA);

    setTabView(second.id, makeView({ prefix: "logs/" }));

    expect(mustTab(first.id).view).toBeNull();
    expect(mustTab(second.id).view).toEqual(makeView({ prefix: "logs/" }));
  });

  it("is a no-op for an unknown id", () => {
    const before = getTabs();
    expect(() => setTabView("tab-does-not-exist", makeView())).not.toThrow();
    expect(getTabs()).toEqual(before);
  });
});

describe("setTabDraft", () => {
  it("keeps only the S3 endpoint, region and access key", () => {
    const id = getActiveTab().id;
    const typed = {
      protocol: "s3" as const,
      endpoint: "https://s3.alpha.example.test",
      region: "eu-west-1",
      accessKey: "AKIAALPHA",
      secretKey: "typed-secret",
      sessionToken: "typed-token",
    };
    setTabDraft(id, typed);
    expect(getTab(id)?.draft).toEqual({
      protocol: "s3",
      endpoint: "https://s3.alpha.example.test",
      region: "eu-west-1",
      accessKey: "AKIAALPHA",
    });
  });

  it("keeps only the SFTP host, port, username and auth method", () => {
    const id = getActiveTab().id;
    const typed = {
      protocol: "sftp" as const,
      host: "files.example.test",
      port: "2222",
      username: "deploy",
      auth: "key" as const,
      password: "typed-password",
      passphrase: "typed-passphrase",
      key: { keyText: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    };
    setTabDraft(id, typed);
    expect(getTab(id)?.draft).toEqual({
      protocol: "sftp",
      host: "files.example.test",
      port: "2222",
      username: "deploy",
      auth: "key",
    });
  });

  it("stores a copy, so later mutation of the input does not change it", () => {
    const id = getActiveTab().id;
    const typed = {
      protocol: "s3" as const,
      endpoint: "https://s3.alpha.example.test",
      region: "",
      accessKey: "AKIAALPHA",
    };
    setTabDraft(id, typed);
    typed.endpoint = "https://changed.example.test";
    const draft = getTab(id)?.draft;
    expect(draft?.protocol === "s3" ? draft.endpoint : null).toBe(
      "https://s3.alpha.example.test",
    );
  });

  it("clears the draft when given null, and notifies once", () => {
    const id = getActiveTab().id;
    setTabDraft(id, {
      protocol: "s3",
      endpoint: "https://s3.alpha.example.test",
      region: "",
      accessKey: "AKIAALPHA",
    });
    const listener = vi.fn();
    subscribe(listener);
    setTabDraft(id, null);
    expect(getTab(id)?.draft).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("is a no-op for an unknown id", () => {
    const listener = vi.fn();
    subscribe(listener);
    setTabDraft("tab-missing", {
      protocol: "s3",
      endpoint: "https://s3.alpha.example.test",
      region: "",
      accessKey: "AKIAALPHA",
    });
    expect(listener).not.toHaveBeenCalled();
  });

  it("is dropped when the tab binds a connection", () => {
    const id = getActiveTab().id;
    setTabDraft(id, {
      protocol: "s3",
      endpoint: "https://s3.alpha.example.test",
      region: "",
      accessKey: "AKIAALPHA",
    });
    bindActiveTab(S3_ALPHA);
    expect(getTab(id)?.draft).toBeNull();
  });
});

describe("setTabSettled", () => {
  it("updates the settled flag of the named tab", () => {
    const tab = getActiveTab();
    setTabSettled(tab.id, false);
    expect(mustTab(tab.id).settled).toBe(false);
  });

  it("is a no-op for an unknown id", () => {
    const before = getTabs();
    expect(() => setTabSettled("tab-does-not-exist", false)).not.toThrow();
    expect(getTabs()).toEqual(before);
  });
});

describe("sameIdentity", () => {
  it("is true for two value-equal identities", () => {
    expect(sameIdentity(S3_ALPHA, { ...S3_ALPHA })).toBe(true);
  });

  it("is false when either side is null", () => {
    expect(sameIdentity(null, S3_ALPHA)).toBe(false);
    expect(sameIdentity(S3_ALPHA, null)).toBe(false);
    expect(sameIdentity(null, null)).toBe(false);
  });

  it("is false when protocol, endpoint or access key differs", () => {
    expect(sameIdentity(S3_ALPHA, { ...S3_ALPHA, protocol: "sftp" })).toBe(
      false,
    );
    expect(
      sameIdentity(S3_ALPHA, { ...S3_ALPHA, endpoint: "https://x.test" }),
    ).toBe(false);
    expect(
      sameIdentity(S3_ALPHA, { ...S3_ALPHA, accessKey: "AKIAOTHER" }),
    ).toBe(false);
  });
});

describe("tabIsLive", () => {
  it("is true when the live identity equals the tab identity", () => {
    const tab = boundTab(S3_ALPHA);
    expect(tabIsLive(tab, { ...S3_ALPHA })).toBe(true);
  });

  it("is false when the live identity is a different connection", () => {
    const tab = boundTab(S3_ALPHA);
    expect(tabIsLive(tab, S3_BETA)).toBe(false);
  });

  it("is false when no session is live", () => {
    const tab = boundTab(S3_ALPHA);
    expect(tabIsLive(tab, null)).toBe(false);
  });

  it("is false for an unbound tab, even when a session is live", () => {
    const tab = getActiveTab();
    expect(tabIsLive(tab, S3_ALPHA)).toBe(false);
    expect(tabIsLive(tab, null)).toBe(false);
  });
});

describe("tabsOnIdentity", () => {
  it("returns the matching tabs in strip order", () => {
    const first = boundTab(S3_ALPHA);
    mustCreate();
    boundTab(S3_BETA);
    const third = mustCreate();
    bindActiveTab(S3_ALPHA);

    expect(idsOf(tabsOnIdentity(S3_ALPHA))).toEqual([first.id, third.id]);
    expect(tabsOnIdentity(S3_BETA)).toHaveLength(1);
  });

  it("returns an empty list for null, even when unbound tabs exist", () => {
    mustCreate();
    expect(tabsOnIdentity(null)).toEqual([]);
  });

  it("returns an empty list for an identity no tab uses", () => {
    boundTab(S3_ALPHA);
    expect(tabsOnIdentity(SFTP_HOST)).toEqual([]);
  });
});

describe("tabLabel", () => {
  it("labels an unbound tab New tab", () => {
    expect(tabLabel(getActiveTab(), null)).toBe("New tab");
  });

  it("uses the saved name when it is non-empty", () => {
    const tab = boundTab(S3_ALPHA);
    expect(tabLabel(tab, "Work")).toBe("Work");
  });

  it("falls back to the endpoint host when the saved name is empty or null", () => {
    const tab = boundTab(S3_ALPHA);
    expect(tabLabel(tab, "")).toBe("s3.alpha.example.test");
    expect(tabLabel(tab, null)).toBe("s3.alpha.example.test");
  });

  it("uses the raw trimmed endpoint when it is not a URL", () => {
    const tab = boundTab(SFTP_HOST);
    expect(tabLabel(tab, null)).toBe("files.example.test");

    const padded = boundTab({
      protocol: "s3",
      endpoint: "  not a url  ",
      accessKey: "AKIAPADDED",
    });
    expect(tabLabel(padded, null)).toBe("not a url");
  });

  it("uses the raw endpoint when the URL has no host", () => {
    const tab = boundTab({
      protocol: "s3",
      endpoint: "data:text/plain,hello",
      accessKey: "AKIADATA",
    });
    expect(tabLabel(tab, null)).toBe("data:text/plain,hello");
  });

  it("appends the leaf of a prefix that ends with a slash", () => {
    const tab = boundTab(S3_ALPHA, makeView({ prefix: "photos/2024/" }));
    expect(tabLabel(tab, null)).toBe("s3.alpha.example.test · 2024");
    expect(tabLabel(tab, "Work")).toBe("Work · 2024");
  });

  it("appends the leaf of a prefix that does not end with a slash", () => {
    const tab = boundTab(S3_ALPHA, makeView({ prefix: "photos/2024" }));
    expect(tabLabel(tab, null)).toBe("s3.alpha.example.test · 2024");
  });

  it("appends the bucket when the prefix is empty", () => {
    const tab = boundTab(S3_ALPHA, makeView({ bucket: "media", prefix: "" }));
    expect(tabLabel(tab, null)).toBe("s3.alpha.example.test · media");
  });

  it("adds no separator when both bucket and prefix are empty", () => {
    const tab = boundTab(S3_ALPHA, makeView({ bucket: "", prefix: "" }));
    expect(tabLabel(tab, null)).toBe("s3.alpha.example.test");
  });

  it("shows only the base when the tab has no view", () => {
    const tab = boundTab(S3_ALPHA);
    expect(tabLabel(tab, "Work")).toBe("Work");
  });
});

describe("subscribe and notifyTabsChanged", () => {
  it("calls a listener once per successful mutation", () => {
    const listener = vi.fn();
    subscribe(listener);

    const first = getActiveTab();
    mustCreate();
    expect(listener).toHaveBeenCalledTimes(1);

    mustCreate();
    expect(listener).toHaveBeenCalledTimes(2);

    removeTab(activeId());
    expect(listener).toHaveBeenCalledTimes(3);

    setActiveTab(first.id);
    expect(listener).toHaveBeenCalledTimes(4);

    bindActiveTab(S3_ALPHA);
    expect(listener).toHaveBeenCalledTimes(5);

    setTabView(activeId(), makeView());
    expect(listener).toHaveBeenCalledTimes(6);

    setTabSettled(activeId(), false);
    expect(listener).toHaveBeenCalledTimes(7);
  });

  it("calls every listener from notifyTabsChanged", () => {
    const a = vi.fn();
    const b = vi.fn();
    subscribe(a);
    subscribe(b);

    notifyTabsChanged();

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("stops calling a listener after it unsubscribes", () => {
    const listener = vi.fn();
    const unsubscribe = subscribe(listener);

    unsubscribe();
    mustCreate();

    expect(listener).not.toHaveBeenCalled();
  });

  it("does not notify for refused, unknown-id, or no-op calls", () => {
    for (let i = 1; i < MAX_TABS; i++) {
      mustCreate();
    }
    const listener = vi.fn();
    subscribe(listener);

    expect(createTab()).toBeNull();
    expect(removeTab("tab-does-not-exist")).toBeNull();
    expect(setActiveTab("tab-does-not-exist")).toBe(false);
    setTabView("tab-does-not-exist", makeView());
    setTabSettled("tab-does-not-exist", false);
    setActiveTab(activeId());
    setTabSettled(activeId(), true);

    expect(listener).not.toHaveBeenCalled();
  });

  it("drops every listener on resetTabsForTests", () => {
    const listener = vi.fn();
    subscribe(listener);

    resetTabsForTests();
    listener.mockClear();
    mustCreate();

    expect(listener).not.toHaveBeenCalled();
  });
});

describe("tab and identity shape", () => {
  it("keeps a tab to exactly id, identity, view, draft and settled", () => {
    const tab = boundTab(S3_ALPHA, makeView());
    expect(Object.keys(tab).sort()).toEqual([
      "draft",
      "id",
      "identity",
      "settled",
      "view",
    ]);
  });

  it("keeps an identity to exactly accessKey, endpoint and protocol", () => {
    const tab = boundTab(S3_ALPHA);
    expect(Object.keys(tab.identity ?? {}).sort()).toEqual([
      "accessKey",
      "endpoint",
      "protocol",
    ]);
  });

  it("drops secret-bearing and session fields a caller passes in", () => {
    const withSecrets = {
      ...S3_ALPHA,
      secretKey: "super-secret-value",
      sessionToken: "token-value",
      sessionId: "session-id-value",
    };

    const tab = boundTab(withSecrets);

    expect(Object.keys(tab.identity ?? {}).sort()).toEqual([
      "accessKey",
      "endpoint",
      "protocol",
    ]);
    expect(JSON.stringify(getTabs())).not.toContain("super-secret-value");
    expect(JSON.stringify(getTabs())).not.toContain("token-value");
    expect(JSON.stringify(getTabs())).not.toContain("session-id-value");
  });
});
