import { webcrypto } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bookmark } from "../bookmarks.ts";

/**
 * Failure modes, written before the implementation:
 * - A form connect for the identity the live session holds reuses it even when
 *   the typed secret is wrong, so a wrong secret "connects".
 * - A form connect with a secret reuses a live session that was opened without
 *   a secret (no proof), instead of refusing it.
 * - A proof from a previous session survives a disconnect, so the old secret
 *   still matches after a reconnect with a different secret.
 * - The secret, or anything derived from it in plain form, lands in the tab
 *   store, web storage, or a logged/status message.
 * - A mismatch that is not reported on the secret field fails silently.
 */

const connectMock = vi.fn(async () => "us-east-1");
const connectSftpMock = vi.fn();
const disconnectMock = vi.fn(async () => true);
const saveConnectionMock = vi.fn(async () => undefined);
const saveSftpConnectionMock = vi.fn(async () => undefined);
const setStatusMock = vi.fn();
const logActivityMock = vi.fn();
const showConfirmMock = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const showPromptMock = vi.fn<(...args: unknown[]) => Promise<string | null>>(
  async () => null,
);
const requestCloseInspectorMock = vi.fn<() => Promise<boolean>>(
  async () => true,
);
const getBookmarksMock = vi.fn((): Bookmark[] => []);

vi.mock("../connection.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../connection.ts")>();
  return {
    ...actual,
    connect: connectMock,
    connectSftp: connectSftpMock,
    disconnect: disconnectMock,
    saveConnection: saveConnectionMock,
    saveSftpConnection: saveSftpConnectionMock,
    refreshBuckets: vi.fn(async () => undefined),
    currentConnectionGeneration: () => 1,
    finishConnecting: vi.fn(),
  };
});

vi.mock("../browser.ts", () => ({
  renderBucketList: vi.fn(),
  renderBucketListSkeleton: vi.fn(),
  selectBucket: vi.fn(async () => true),
  reportNavFailure: vi.fn(),
  showEmptyState: vi.fn(),
  clearSelection: vi.fn(),
  clearNavHistory: vi.fn(),
  prepareTabListingRestore: vi.fn(),
  readLastBucket: vi.fn(() => null),
  navigateToFolder: vi.fn(async () => true),
  currentNavigationGeneration: vi.fn(() => 0),
  captureNavHistory: vi.fn(() => ({ entries: [], index: -1 })),
  restoreNavHistory: vi.fn(),
  setListingSort: vi.fn(),
  readSavedSortPreference: vi.fn(() => null),
  renderObjectTable: vi.fn(),
  updateFilterClearButton: vi.fn(),
}));

vi.mock("../bookmarks.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../bookmarks.ts")>();
  return {
    ...actual,
    getBookmarks: getBookmarksMock,
    addBookmark: vi.fn(async () => true),
    renderBookmarkBar: vi.fn(),
    renderBookmarkList: vi.fn(),
    removeBookmark: vi.fn(async () => undefined),
    updateBookmark: vi.fn(async () => true),
  };
});

vi.mock("../activity-log.ts", () => ({ logActivity: logActivityMock }));
vi.mock("../app-status.ts", () => ({ setStatus: setStatusMock }));
vi.mock("../app-layout.ts", () => ({
  clearFilterInputDebounce: vi.fn(),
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
vi.mock("../toast.ts", () => ({ showToast: vi.fn() }));
vi.mock("../settings.ts", () => ({ openSettingsModal: vi.fn() }));
vi.mock("../security.ts", () => ({ handleLockNow: vi.fn() }));
vi.mock("../transfers.ts", () => ({
  recoverPendingTransfers: vi.fn(async () => undefined),
  resumeRecoveredTransfersAfterConnect: vi.fn(async () => undefined),
}));

const ENDPOINT = "https://alpha.example.com";
const ACCESS_KEY = "AKIA-SECRET-TEST";
const BETA_ENDPOINT = "https://beta.example.com";
const BETA_ACCESS_KEY = "AKIA-BETA-TEST";
const SECRET_A = "wJalrXUtnFEMI-SECRET-A-DO-NOT-STORE";
const SECRET_B = "wJalrXUtnFEMI-SECRET-B-DO-NOT-STORE";
const SFTP_ENDPOINT = "sftp://files.example.test:22";
const SFTP_USER = "demo";
const SFTP_PASSWORD_A = "sftp-password-A-DO-NOT-STORE";
const SFTP_PASSWORD_B = "sftp-password-B-DO-NOT-STORE";
const MISMATCH =
  "This connection is already open in another tab with a different secret. Clear the secret to use the open connection.";

function renderFixture(): void {
  document.body.innerHTML = `
    <span id="connection-status"></span>
    <button id="connect-btn">Connect</button>
    <button id="disconnect-btn" style="display:none">Disconnect</button>
    <div id="main-layout" style="display:none"></div>
    <div id="connection-screen" style="display:flex"></div>
    <ul id="conn-saved-list"></ul>
    <input type="radio" name="conn-protocol" id="conn-protocol-s3" value="s3" checked />
    <input type="radio" name="conn-protocol" id="conn-protocol-sftp" value="sftp" />
    <input id="conn-endpoint" />
    <input id="conn-region" />
    <input id="conn-access-key" />
    <input id="conn-secret-key" />
    <input id="conn-session-token" />
    <input id="conn-name" />
    <div id="conn-r2-account-row" hidden><input id="conn-r2-account" /></div>
    <input id="conn-sftp-host" />
    <input id="conn-sftp-port" value="22" />
    <input id="conn-sftp-username" />
    <select id="conn-sftp-auth"><option value="password">Password</option><option value="key">Private key</option><option value="keyboard-interactive">Keyboard-interactive</option></select>
    <input id="conn-sftp-password" type="password" />
    <button type="button" id="sftp-password-toggle" aria-pressed="false">Show</button>
    <input id="conn-sftp-passphrase" type="password" />
    <button type="button" id="sftp-passphrase-toggle" aria-pressed="false">Show</button>
    <span id="conn-sftp-key-status"></span>
    <button type="button" id="conn-sftp-reset-hostkey" hidden>Reset host key</button>
    <button type="button" id="secret-key-toggle">Show</button>
    <button type="button" id="reconnect-card-btn">Reconnect</button>
    <button id="bookmark-save-btn"><span id="bookmark-save-icon" class="lucide-icon"></span>Save connection</button>
    <p id="conn-form-error" hidden></p>
    <span id="status"></span>
  `;
}

/** Makes the mocked connect() publish the session fields the real one sets. */
async function publishS3Session(): Promise<string> {
  const { state } = await import("../state.ts");
  state.connected = true;
  state.connecting = false;
  state.protocol = "s3";
  state.endpoint = ENDPOINT;
  state.connectionId = "s3-session-1";
  state.region = "us-east-1";
  return "us-east-1";
}

/** Makes the mocked connectSftp() publish the session fields the real one sets. */
async function publishSftpSession(): Promise<{
  endpoint: string;
  hostKey: string;
  hostKeyFingerprint: string;
  homePath: string;
}> {
  const { state } = await import("../state.ts");
  state.connected = true;
  state.connecting = false;
  state.protocol = "sftp";
  state.connectionId = "sftp-session-1";
  state.endpoint = SFTP_ENDPOINT;
  state.sftpHomePath = "/home/demo";
  return {
    endpoint: SFTP_ENDPOINT,
    hostKey: "ssh-ed25519 TRUSTED",
    hostKeyFingerprint: "SHA256:fp",
    homePath: "/home/demo",
  };
}

/** Clears the session when the mocked disconnect() runs, as the real one does. */
async function clearSessionOnDisconnect(): Promise<boolean> {
  const { state } = await import("../state.ts");
  state.connected = false;
  state.connecting = false;
  state.endpoint = "";
  state.connectionId = "";
  return true;
}

function fillS3Form(secret: string): void {
  (document.getElementById("conn-protocol-s3") as HTMLInputElement).checked =
    true;
  (document.getElementById("conn-endpoint") as HTMLInputElement).value =
    ENDPOINT;
  (document.getElementById("conn-access-key") as HTMLInputElement).value =
    ACCESS_KEY;
  (document.getElementById("conn-secret-key") as HTMLInputElement).value =
    secret;
}

function fillSftpForm(password: string): void {
  (document.getElementById("conn-protocol-sftp") as HTMLInputElement).checked =
    true;
  (document.getElementById("conn-sftp-host") as HTMLInputElement).value =
    "files.example.test";
  (document.getElementById("conn-sftp-port") as HTMLInputElement).value = "22";
  (document.getElementById("conn-sftp-username") as HTMLInputElement).value =
    SFTP_USER;
  (document.getElementById("conn-sftp-auth") as HTMLSelectElement).value =
    "password";
  (document.getElementById("conn-sftp-password") as HTMLInputElement).value =
    password;
}

/** Every key and value in local and session storage, as one string. */
function allWebStorageText(): string {
  const parts: string[] = [];
  for (const storage of [window.localStorage, window.sessionStorage]) {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i) ?? "";
      parts.push(key, storage.getItem(key) ?? "");
    }
  }
  return parts.join("\n");
}

if (globalThis.crypto?.subtle === undefined) {
  Object.defineProperty(globalThis, "crypto", {
    value: webcrypto,
    configurable: true,
  });
}

describe("form reuse of the live session checks the typed secret", () => {
  beforeEach(async () => {
    vi.resetModules();
    renderFixture();
    connectMock.mockReset().mockImplementation(publishS3Session);
    connectSftpMock.mockReset().mockImplementation(publishSftpSession);
    disconnectMock.mockReset().mockImplementation(clearSessionOnDisconnect);
    saveConnectionMock.mockReset().mockResolvedValue(undefined);
    saveSftpConnectionMock.mockReset().mockResolvedValue(undefined);
    setStatusMock.mockReset();
    logActivityMock.mockReset();
    showConfirmMock.mockReset().mockResolvedValue(true);
    requestCloseInspectorMock.mockReset().mockResolvedValue(true);
    getBookmarksMock.mockReset().mockReturnValue([]);
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connecting = false;
    state.connectionId = "";
    state.endpoint = "";
    state.buckets = [];
    state.browserVisible = false;
  });

  describe("S3", () => {
    it("binds a new tab to the live session for the same identity and the same secret, with no connect or disconnect", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillS3Form(SECRET_A);
      await app.handleConnect();
      tabs.createTab();
      app.refreshConnectionSurface();
      connectMock.mockClear();
      disconnectMock.mockClear();

      fillS3Form(SECRET_A);
      await app.handleConnect();

      expect(connectMock).not.toHaveBeenCalled();
      expect(disconnectMock).not.toHaveBeenCalled();
      expect(tabs.getActiveTab().identity).toEqual({
        protocol: "s3",
        endpoint: ENDPOINT,
        accessKey: ACCESS_KEY,
      });
    });

    it("refuses a different secret for the same identity: no bind, no connect or disconnect, error on the secret field", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillS3Form(SECRET_A);
      await app.handleConnect();
      tabs.createTab();
      app.refreshConnectionSurface();
      connectMock.mockClear();
      disconnectMock.mockClear();
      setStatusMock.mockClear();

      fillS3Form(SECRET_B);
      await app.handleConnect();

      expect(connectMock).not.toHaveBeenCalled();
      expect(disconnectMock).not.toHaveBeenCalled();
      expect(tabs.getActiveTab().identity).toBeNull();
      const secretField = document.getElementById(
        "conn-secret-key",
      ) as HTMLInputElement;
      expect(secretField.getAttribute("aria-invalid")).toBe("true");
      const error = document.getElementById("conn-form-error") as HTMLElement;
      expect(error.hidden).toBe(false);
      expect(error.textContent).toBe(MISMATCH);
      expect(setStatusMock).toHaveBeenCalledWith(MISMATCH);
    });

    it("binds with an empty secret, which opens the connection that is already open", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillS3Form(SECRET_A);
      await app.handleConnect();
      tabs.createTab();
      app.refreshConnectionSurface();
      connectMock.mockClear();
      disconnectMock.mockClear();

      fillS3Form("");
      await app.handleConnect();

      expect(connectMock).not.toHaveBeenCalled();
      expect(disconnectMock).not.toHaveBeenCalled();
      expect(tabs.getActiveTab().identity).toEqual({
        protocol: "s3",
        endpoint: ENDPOINT,
        accessKey: ACCESS_KEY,
      });
    });

    it("after a disconnect and a reconnect with secret B, only secret B proves the live session", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillS3Form(SECRET_A);
      await app.handleConnect();
      await app.handleDisconnect();
      expect(app.liveConnectionIdentity()).toBeNull();

      fillS3Form(SECRET_B);
      await app.handleConnect();
      expect(app.liveConnectionIdentity()).toEqual({
        protocol: "s3",
        endpoint: ENDPOINT,
        accessKey: ACCESS_KEY,
      });
      tabs.createTab();
      app.refreshConnectionSurface();
      connectMock.mockClear();
      disconnectMock.mockClear();

      fillS3Form(SECRET_A);
      await app.handleConnect();
      expect(tabs.getActiveTab().identity).toBeNull();
      expect(connectMock).not.toHaveBeenCalled();
      expect(disconnectMock).not.toHaveBeenCalled();

      fillS3Form(SECRET_B);
      await app.handleConnect();
      expect(tabs.getActiveTab().identity).toEqual({
        protocol: "s3",
        endpoint: ENDPOINT,
        accessKey: ACCESS_KEY,
      });
      expect(connectMock).not.toHaveBeenCalled();
      expect(disconnectMock).not.toHaveBeenCalled();
    });

    it("never keeps the secret in the tab store or web storage", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillS3Form(SECRET_A);
      await app.handleConnect();
      tabs.createTab();
      app.refreshConnectionSurface();
      fillS3Form(SECRET_B);
      await app.handleConnect();
      fillS3Form(SECRET_A);
      await app.handleConnect();

      expect(JSON.stringify(tabs.getTabs())).not.toContain(SECRET_A);
      expect(JSON.stringify(tabs.getTabs())).not.toContain(SECRET_B);
      const webStorage = allWebStorageText();
      expect(webStorage).not.toContain(SECRET_A);
      expect(webStorage).not.toContain(SECRET_B);
    });
  });

  describe("SFTP password auth", () => {
    it("binds a new tab for the same identity and the same password", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillSftpForm(SFTP_PASSWORD_A);
      await app.handleConnect();
      expect(connectSftpMock).toHaveBeenCalledTimes(1);
      tabs.createTab();
      app.refreshConnectionSurface();
      connectSftpMock.mockClear();
      disconnectMock.mockClear();

      fillSftpForm(SFTP_PASSWORD_A);
      await app.handleConnect();

      expect(connectSftpMock).not.toHaveBeenCalled();
      expect(disconnectMock).not.toHaveBeenCalled();
      expect(tabs.getActiveTab().identity).toEqual({
        protocol: "sftp",
        endpoint: SFTP_ENDPOINT,
        accessKey: SFTP_USER,
      });
    });

    it("refuses a different password for the same identity and reports it on the password field", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillSftpForm(SFTP_PASSWORD_A);
      await app.handleConnect();
      tabs.createTab();
      app.refreshConnectionSurface();
      connectSftpMock.mockClear();
      disconnectMock.mockClear();
      setStatusMock.mockClear();

      fillSftpForm(SFTP_PASSWORD_B);
      await app.handleConnect();

      expect(connectSftpMock).not.toHaveBeenCalled();
      expect(disconnectMock).not.toHaveBeenCalled();
      expect(tabs.getActiveTab().identity).toBeNull();
      const passwordField = document.getElementById(
        "conn-sftp-password",
      ) as HTMLInputElement;
      expect(passwordField.getAttribute("aria-invalid")).toBe("true");
      expect(
        (document.getElementById("conn-form-error") as HTMLElement).textContent,
      ).toBe(MISMATCH);
      expect(setStatusMock).toHaveBeenCalledWith(MISMATCH);
    });

    it("never keeps the password in the tab store or web storage", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillSftpForm(SFTP_PASSWORD_A);
      await app.handleConnect();
      tabs.createTab();
      app.refreshConnectionSurface();
      fillSftpForm(SFTP_PASSWORD_B);
      await app.handleConnect();

      expect(JSON.stringify(tabs.getTabs())).not.toContain(SFTP_PASSWORD_A);
      expect(JSON.stringify(tabs.getTabs())).not.toContain(SFTP_PASSWORD_B);
      const webStorage = allWebStorageText();
      expect(webStorage).not.toContain(SFTP_PASSWORD_A);
      expect(webStorage).not.toContain(SFTP_PASSWORD_B);
    });
  });

  it("clears and remasks the shared form's secrets when the browser takes ownership, then prefills the offline tab identity", async () => {
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    fillS3Form(SECRET_A);
    await app.handleConnect();
    const live = tabs.getActiveTab();
    tabs.createTab();
    app.refreshConnectionSurface();

    const secret = document.getElementById(
      "conn-secret-key",
    ) as HTMLInputElement;
    const token = document.getElementById(
      "conn-session-token",
    ) as HTMLInputElement;
    const password = document.getElementById(
      "conn-sftp-password",
    ) as HTMLInputElement;
    const passphrase = document.getElementById(
      "conn-sftp-passphrase",
    ) as HTMLInputElement;
    secret.value = SECRET_B;
    secret.type = "text";
    token.value = "session-token-B";
    token.type = "text";
    password.value = SFTP_PASSWORD_A;
    password.type = "text";
    passphrase.value = "passphrase-B";
    passphrase.type = "text";

    // The live tab owns the browser now; the shared form keeps no secret for
    // a later disconnect to expose.
    tabs.setActiveTab(live.id);
    app.refreshConnectionSurface();

    expect(secret.value).toBe("");
    expect(token.value).toBe("");
    expect(password.value).toBe("");
    expect(passphrase.value).toBe("");
    for (const input of [secret, token, password, passphrase]) {
      expect(input.type).toBe("password");
    }
    expect(document.getElementById("sftp-password-toggle")?.textContent).toBe(
      "Show",
    );
    expect(document.getElementById("sftp-passphrase-toggle")?.textContent).toBe(
      "Show",
    );
    expect(document.getElementById("conn-sftp-key-status")?.textContent).toBe(
      "No key chosen.",
    );

    await app.handleDisconnect();

    expect(
      (document.getElementById("conn-endpoint") as HTMLInputElement).value,
    ).toBe(ENDPOINT);
    expect(
      (document.getElementById("conn-access-key") as HTMLInputElement).value,
    ).toBe(ACCESS_KEY);
    expect(secret.value).toBe("");
    expect(secret.type).toBe("password");
  });

  it("restores the connected tab's own name on disconnect, never another tab's", async () => {
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    fillS3Form(SECRET_A);
    (document.getElementById("conn-name") as HTMLInputElement).value = "Alpha";
    await app.handleConnect();
    const live = tabs.getActiveTab();

    tabs.createTab();
    app.refreshConnectionSurface();
    (document.getElementById("conn-name") as HTMLInputElement).value = "Beta";
    tabs.setActiveTab(live.id);
    app.refreshConnectionSurface();

    await app.handleDisconnect();

    expect(
      (document.getElementById("conn-name") as HTMLInputElement).value,
    ).toBe("Alpha");
    expect(
      (document.getElementById("conn-secret-key") as HTMLInputElement).value,
    ).toBe("");
  });

  describe("teardown of a tab that is not showing the live session", () => {
    it("leaves the active tab's typed form, name, and focus alone when a background tab's session is torn down", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillS3Form(SECRET_A);
      (document.getElementById("conn-name") as HTMLInputElement).value =
        "Alpha";
      await app.handleConnect();
      tabs.createTab();
      app.refreshConnectionSurface();
      const endpoint = document.getElementById(
        "conn-endpoint",
      ) as HTMLInputElement;
      const accessKey = document.getElementById(
        "conn-access-key",
      ) as HTMLInputElement;
      const secret = document.getElementById(
        "conn-secret-key",
      ) as HTMLInputElement;
      const name = document.getElementById("conn-name") as HTMLInputElement;
      endpoint.value = BETA_ENDPOINT;
      accessKey.value = BETA_ACCESS_KEY;
      secret.value = SECRET_B;
      name.value = "Beta";
      endpoint.focus();

      await app.handleDisconnect();

      expect(disconnectMock).toHaveBeenCalledTimes(1);
      expect(app.liveConnectionIdentity()).toBeNull();
      expect(endpoint.value).toBe(BETA_ENDPOINT);
      expect(accessKey.value).toBe(BETA_ACCESS_KEY);
      expect(secret.value).toBe(SECRET_B);
      expect(name.value).toBe("Beta");
      expect(document.activeElement).toBe(endpoint);
    });

    it("prefills the offline tab, restores its name, clears secrets, and focuses Connect when the live session was showing", async () => {
      const app = await import("../app-connection.ts");
      fillS3Form(SECRET_A);
      (document.getElementById("conn-name") as HTMLInputElement).value =
        "Alpha";
      await app.handleConnect();
      const secret = document.getElementById(
        "conn-secret-key",
      ) as HTMLInputElement;
      const name = document.getElementById("conn-name") as HTMLInputElement;
      const endpoint = document.getElementById(
        "conn-endpoint",
      ) as HTMLInputElement;

      await app.handleDisconnect();

      expect(endpoint.value).toBe(ENDPOINT);
      expect(name.value).toBe("Alpha");
      expect(secret.value).toBe("");
      expect(document.activeElement).toBe(
        document.getElementById("connect-btn"),
      );
    });

    it.each(["location-blocked", "transitioning"] as const)(
      "prefills the live tab's identity and focuses Connect when that tab is %s at disconnect",
      async (condition) => {
        const app = await import("../app-connection.ts");
        const state = await import("../state.ts");
        fillS3Form(SECRET_A);
        (document.getElementById("conn-name") as HTMLInputElement).value =
          "Alpha";
        await app.handleConnect();
        const endpoint = document.getElementById(
          "conn-endpoint",
        ) as HTMLInputElement;
        endpoint.value = BETA_ENDPOINT;
        if (condition === "location-blocked") {
          state.setTabLocationBlocked(true);
        } else {
          state.beginTabTransition();
        }

        await app.handleDisconnect();

        expect(disconnectMock).toHaveBeenCalledTimes(1);
        expect(endpoint.value).toBe(ENDPOINT);
        expect(
          (document.getElementById("conn-access-key") as HTMLInputElement)
            .value,
        ).toBe(ACCESS_KEY);
        expect(
          (document.getElementById("conn-name") as HTMLInputElement).value,
        ).toBe("Alpha");
        expect(document.activeElement).toBe(
          document.getElementById("connect-btn"),
        );
      },
    );
  });

  describe("cross-server failure keeps the form", () => {
    it("keeps the typed endpoint, key, secret, and name when a cross-server connect from a background tab fails", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillS3Form(SECRET_A);
      (document.getElementById("conn-name") as HTMLInputElement).value =
        "Alpha";
      await app.handleConnect();
      tabs.createTab();
      app.refreshConnectionSurface();
      connectMock.mockClear();
      disconnectMock.mockClear();
      connectMock.mockRejectedValueOnce(new Error("endpoint unreachable"));
      const endpoint = document.getElementById(
        "conn-endpoint",
      ) as HTMLInputElement;
      const accessKey = document.getElementById(
        "conn-access-key",
      ) as HTMLInputElement;
      const secret = document.getElementById(
        "conn-secret-key",
      ) as HTMLInputElement;
      const name = document.getElementById("conn-name") as HTMLInputElement;
      endpoint.value = BETA_ENDPOINT;
      accessKey.value = BETA_ACCESS_KEY;
      secret.value = SECRET_B;
      name.value = "Beta";

      await app.handleConnect();

      expect(disconnectMock).toHaveBeenCalledTimes(1);
      expect(connectMock).toHaveBeenCalledTimes(1);
      expect(endpoint.value).toBe(BETA_ENDPOINT);
      expect(accessKey.value).toBe(BETA_ACCESS_KEY);
      expect(secret.value).toBe(SECRET_B);
      expect(name.value).toBe("Beta");
    });
  });

  describe("the store offer after a prompted secret", () => {
    it("saves the live session's region even when the connect form's region changed before the offer", async () => {
      const app = await import("../app-connection.ts");
      const { state } = await import("../state.ts");
      connectMock.mockImplementationOnce(async () => {
        await publishS3Session();
        state.region = "eu-west-1";
        return "eu-west-1";
      });
      showPromptMock.mockResolvedValueOnce(SECRET_B);
      showConfirmMock.mockImplementationOnce(async () => {
        (document.getElementById("conn-region") as HTMLInputElement).value =
          "ap-south-1";
        return true;
      });

      await app.switchToBookmark(
        "alpha",
        ENDPOINT,
        "us-east-1",
        ACCESS_KEY,
        "",
      );

      expect(saveConnectionMock).toHaveBeenLastCalledWith(
        "s3-session-1",
        ENDPOINT,
        "eu-west-1",
        ACCESS_KEY,
        SECRET_B,
        "",
      );
    });
  });

  describe("saved-row clicks", () => {
    it("reuse the live session without a secret check", async () => {
      const app = await import("../app-connection.ts");
      const tabs = await import("../tabs.ts");
      fillS3Form(SECRET_A);
      await app.handleConnect();
      tabs.createTab();
      app.refreshConnectionSurface();
      connectMock.mockClear();
      disconnectMock.mockClear();

      await app.switchToBookmark(
        "alpha",
        ENDPOINT,
        "us-east-1",
        ACCESS_KEY,
        "",
      );

      expect(connectMock).not.toHaveBeenCalled();
      expect(disconnectMock).not.toHaveBeenCalled();
      expect(tabs.getActiveTab().identity).toEqual({
        protocol: "s3",
        endpoint: ENDPOINT,
        accessKey: ACCESS_KEY,
      });
    });
  });
});
