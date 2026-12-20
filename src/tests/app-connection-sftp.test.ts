import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bookmark } from "../bookmarks.ts";

/**
 * Failure modes, written before the implementation:
 * - A form draft with a missing host, port, username, password, key, or
 *   passphrase is accepted and sent to the backend.
 * - A saved host key is applied to another host or another user, so the pin
 *   for one server silently covers a different server.
 * - A bookmark without a pin falls back to a stale last-connection pin, so a
 *   reset does not stick.
 * - A connection-lost error from an S3 session, or a non-lost error from an
 *   SFTP session, is handled as a lost SFTP connection.
 * - An SFTP saved record is loaded through the S3 input setter.
 * - An SFTP endpoint is passed to the S3 connect path from the switcher.
 * - A passphrase prompt answered after the connect was cancelled reconnects.
 * - Several failures of one lost SFTP session each disconnect and warn.
 * - A test session that fails to close is swallowed without a report.
 * - A pin survives its bookmark's deletion or the vault lock and is sent on
 *   the next connect.
 */

const showToastMock = vi.fn();
const showConfirmMock = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const requestCloseInspectorMock = vi.fn<() => Promise<boolean>>(
  async () => true,
);
const disconnectMock = vi.fn<(id?: string) => Promise<boolean>>(
  async () => true,
);
const connectMock = vi.fn(async () => "");
const connectSftpMock = vi.fn();
const saveSftpConnectionMock = vi.fn(async () => undefined);
const setStatusMock = vi.fn();
const showPromptMock = vi.fn<(...args: unknown[]) => Promise<string | null>>(
  async () => null,
);
const removeBookmarkMock = vi.fn<(...args: unknown[]) => Promise<void>>(
  async () => undefined,
);
const renderBookmarkListMock = vi.fn<(...args: unknown[]) => void>();
const getBookmarksMock = vi.fn((): Bookmark[] => []);
const updateBookmarkMock = vi.fn(async () => true);
const addBookmarkMock = vi.fn(async () => true);
const navigateToFolderMock = vi.fn<(prefix: string) => Promise<boolean>>(
  async () => true,
);

vi.mock("../toast.ts", () => ({ showToast: showToastMock }));

vi.mock("../dialogs.ts", () => ({
  showConfirm: showConfirmMock,
  showPrompt: showPromptMock,
}));

vi.mock("../bookmarks.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../bookmarks.ts")>();
  return {
    ...actual,
    removeBookmark: removeBookmarkMock,
    renderBookmarkList: renderBookmarkListMock,
    getBookmarks: getBookmarksMock,
    updateBookmark: updateBookmarkMock,
    addBookmark: addBookmarkMock,
  };
});

vi.mock("../inspector.ts", () => ({
  refreshInspectorEmptySummary: vi.fn(),
  requestCloseInspector: requestCloseInspectorMock,
  setInspectorOpen: vi.fn(),
}));

vi.mock("../activity-log.ts", () => ({ logActivity: vi.fn() }));

vi.mock("../app-status.ts", () => ({ setStatus: setStatusMock }));

vi.mock("../app-layout.ts", () => ({
  clearFilterInputDebounce: vi.fn(),
  setSidebarOpen: vi.fn(),
}));

vi.mock("../settings.ts", () => ({ openSettingsModal: vi.fn() }));

vi.mock("../security.ts", () => ({ handleLockNow: vi.fn() }));

vi.mock("../transfers.ts", () => ({
  recoverPendingTransfers: vi.fn(async () => undefined),
  resumeRecoveredTransfersAfterConnect: vi.fn(async () => undefined),
}));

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
  navigateToFolder: navigateToFolderMock,
  currentNavigationGeneration: vi.fn(() => 0),
  setListingSort: vi.fn(),
  readSavedSortPreference: vi.fn(() => null),
  updateFilterClearButton: vi.fn(),
  renderObjectTable: vi.fn(),
  restoreNavHistory: vi.fn(),
  captureNavHistory: vi.fn(() => ({ entries: [], index: -1 })),
}));

vi.mock("../connection.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../connection.ts")>();
  return {
    ...actual,
    connect: connectMock,
    connectSftp: connectSftpMock,
    disconnect: disconnectMock,
    refreshBuckets: vi.fn(async () => undefined),
    saveConnection: vi.fn(async () => undefined),
    saveSftpConnection: saveSftpConnectionMock,
    currentConnectionGeneration: () => 1,
    finishConnecting: vi.fn(),
  };
});

function renderFixture(): void {
  document.body.innerHTML = `
    <span id="connection-status"></span>
    <button id="connect-btn">Connect</button>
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
    <button id="bookmark-save-btn"></button>
    <p id="conn-form-error" hidden></p>
    <span id="status"></span>
  `;
}

const sftpEndpoint = "sftp://files.example.test:22";

describe("sftpRowLabel", () => {
  it("shows user@host:port for a canonical SFTP endpoint", async () => {
    const app = await import("../app-connection.ts");
    expect(app.sftpRowLabel(sftpEndpoint, "demo")).toBe(
      "demo@files.example.test:22",
    );
    expect(app.sftpRowLabel("sftp://[::1]:2222", "ops")).toBe("ops@[::1]:2222");
  });

  it("falls back to the raw endpoint when it does not parse", async () => {
    const app = await import("../app-connection.ts");
    expect(app.sftpRowLabel("sftp://no-port", "demo")).toBe(
      "demo@sftp://no-port",
    );
  });
});

describe("validateSftpDraft", () => {
  const valid = {
    host: "files.example.test",
    port: "22",
    username: "demo",
    auth: "password" as const,
    password: "secret",
    keyChosen: false,
    keyEncrypted: null,
    passphrase: "",
  };

  it("accepts a complete password draft", async () => {
    const app = await import("../app-connection.ts");
    expect(app.validateSftpDraft(valid)).toBeNull();
  });

  it("names the field for each missing or invalid value", async () => {
    const app = await import("../app-connection.ts");
    expect(app.validateSftpDraft({ ...valid, host: "" })?.fieldId).toBe(
      "conn-sftp-host",
    );
    expect(app.validateSftpDraft({ ...valid, host: "bad host" })?.fieldId).toBe(
      "conn-sftp-host",
    );
    expect(app.validateSftpDraft({ ...valid, port: "" })?.fieldId).toBe(
      "conn-sftp-port",
    );
    expect(app.validateSftpDraft({ ...valid, port: "022" })?.fieldId).toBe(
      "conn-sftp-port",
    );
    expect(app.validateSftpDraft({ ...valid, port: "70000" })?.fieldId).toBe(
      "conn-sftp-port",
    );
    expect(app.validateSftpDraft({ ...valid, username: " " })?.fieldId).toBe(
      "conn-sftp-username",
    );
    expect(app.validateSftpDraft({ ...valid, password: "" })?.fieldId).toBe(
      "conn-sftp-password",
    );
  });

  it("requires a key for key auth and a passphrase only for an encrypted key", async () => {
    const app = await import("../app-connection.ts");
    const key = { ...valid, auth: "key" as const, password: "" };
    expect(app.validateSftpDraft(key)?.fieldId).toBe("conn-sftp-key-choose");
    expect(
      app.validateSftpDraft({ ...key, keyChosen: true, keyEncrypted: false }),
    ).toBeNull();
    expect(
      app.validateSftpDraft({ ...key, keyChosen: true, keyEncrypted: true })
        ?.fieldId,
    ).toBe("conn-sftp-passphrase");
    expect(
      app.validateSftpDraft({
        ...key,
        keyChosen: true,
        keyEncrypted: true,
        passphrase: "pw",
      }),
    ).toBeNull();
    // A saved key of unknown encryption is left to the backend to report.
    expect(
      app.validateSftpDraft({ ...key, keyChosen: true, keyEncrypted: null }),
    ).toBeNull();
  });

  it("needs no secret for keyboard-interactive auth", async () => {
    const app = await import("../app-connection.ts");
    expect(
      app.validateSftpDraft({
        ...valid,
        auth: "keyboard-interactive",
        password: "",
      }),
    ).toBeNull();
  });
});

describe("pinnedHostKeyFor", () => {
  const pinned = {
    name: "Files",
    endpoint: sftpEndpoint,
    region: "",
    access_key: "demo",
    secret_key: "",
    protocol: "sftp" as const,
    sftp: { auth: "password" as const, host_key: "ssh-ed25519 PINNED" },
  };

  it("uses the matching bookmark pin", async () => {
    const app = await import("../app-connection.ts");
    expect(app.pinnedHostKeyFor([pinned], null, sftpEndpoint, "demo")).toBe(
      "ssh-ed25519 PINNED",
    );
  });

  it("treats a bookmark without a pin as authoritative over the last-connection pin", async () => {
    const app = await import("../app-connection.ts");
    const unpinned = { ...pinned, sftp: { auth: "password" as const } };
    expect(
      app.pinnedHostKeyFor(
        [unpinned],
        {
          endpoint: sftpEndpoint,
          username: "demo",
          hostKey: "ssh-ed25519 OLD",
        },
        sftpEndpoint,
        "demo",
      ),
    ).toBeUndefined();
  });

  it("falls back to the last-connection pin only for the same host and user", async () => {
    const app = await import("../app-connection.ts");
    const last = {
      endpoint: sftpEndpoint,
      username: "demo",
      hostKey: "ssh-ed25519 LAST",
    };
    expect(app.pinnedHostKeyFor([], last, sftpEndpoint, "demo")).toBe(
      "ssh-ed25519 LAST",
    );
    expect(
      app.pinnedHostKeyFor([], last, sftpEndpoint, "other"),
    ).toBeUndefined();
    expect(
      app.pinnedHostKeyFor([], last, "sftp://other.test:22", "demo"),
    ).toBeUndefined();
  });

  it("never applies an S3 bookmark's endpoint and key as a pin", async () => {
    const app = await import("../app-connection.ts");
    const s3 = {
      name: "S3",
      endpoint: sftpEndpoint,
      region: "us-east-1",
      access_key: "demo",
      secret_key: "k",
    };
    expect(
      app.pinnedHostKeyFor([s3], null, sftpEndpoint, "demo"),
    ).toBeUndefined();
  });
});

describe("host key and encrypted-key error recognition", () => {
  it("recognizes the backend's encrypted key refusal", async () => {
    const app = await import("../app-connection.ts");
    expect(
      app.isEncryptedKeyError(
        "The private key is encrypted. Enter its passphrase.",
      ),
    ).toBe(true);
    expect(app.isEncryptedKeyError("Authentication failed.")).toBe(false);
  });
});

describe("handleSftpConnectionLost", () => {
  beforeEach(async () => {
    vi.resetModules();
    showToastMock.mockReset();
    showConfirmMock.mockReset().mockResolvedValue(true);
    requestCloseInspectorMock.mockReset().mockResolvedValue(true);
    disconnectMock.mockReset().mockImplementation(async () => {
      const { state } = await import("../state.ts");
      state.connected = false;
      state.connectionId = "";
      return true;
    });
    setStatusMock.mockReset();
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connecting = false;
    state.connectionId = "sftp-session-1";
    state.endpoint = sftpEndpoint;
    state.protocol = "sftp";
  });

  it("disconnects an SFTP session that the server dropped and says so", async () => {
    const app = await import("../app-connection.ts");
    const handled = await app.handleSftpConnectionLost(
      new Error("SFTP connection lost: keepalive timed out"),
    );

    expect(handled).toBe(true);
    expect(disconnectMock).toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledWith(
      "The SFTP connection was lost. Reconnect to continue.",
      expect.objectContaining({ type: "warning" }),
    );
  });

  it("ignores an error that is not a lost connection", async () => {
    const app = await import("../app-connection.ts");
    expect(
      await app.handleSftpConnectionLost(new Error("Permission denied")),
    ).toBe(false);
    expect(disconnectMock).not.toHaveBeenCalled();
  });

  it("ignores a lost-connection message while an S3 session is live", async () => {
    const { state } = await import("../state.ts");
    state.protocol = "s3";
    const app = await import("../app-connection.ts");
    expect(await app.handleSftpConnectionLost("SFTP connection lost")).toBe(
      false,
    );
    expect(disconnectMock).not.toHaveBeenCalled();
  });

  it("runs one disconnect and logs one warning when several failures of the same session arrive together", async () => {
    const { logActivity } = await import("../activity-log.ts");
    const app = await import("../app-connection.ts");
    const lost = new Error("SFTP connection lost: keepalive timed out");

    const results = await Promise.all([
      app.handleSftpConnectionLost(lost),
      app.handleSftpConnectionLost(lost),
      app.handleSftpConnectionLost(lost),
    ]);

    expect(results).toEqual([true, true, true]);
    expect(disconnectMock).toHaveBeenCalledTimes(1);
    const warnings = vi
      .mocked(logActivity)
      .mock.calls.filter(([message]) =>
        String(message).includes("The SFTP connection was lost"),
      );
    expect(warnings).toHaveLength(1);
  });
});

describe("loading a saved SFTP record into the form", () => {
  beforeEach(async () => {
    vi.resetModules();
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = false;
  });

  it("switches to SFTP, fills host, port, user, and password, and never touches the S3 fields", async () => {
    const app = await import("../app-connection.ts");
    app.loadSftpSavedConnectionIntoForm({
      endpoint: sftpEndpoint,
      region: "",
      access_key: "demo",
      secret_key: "stored-password",
      protocol: "sftp",
      sftp: { auth: "password", host_key: "ssh-ed25519 PINNED" },
    });

    expect(
      (document.getElementById("conn-protocol-sftp") as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(
      (document.getElementById("conn-sftp-host") as HTMLInputElement).value,
    ).toBe("files.example.test");
    expect(
      (document.getElementById("conn-sftp-port") as HTMLInputElement).value,
    ).toBe("22");
    expect(
      (document.getElementById("conn-sftp-username") as HTMLInputElement).value,
    ).toBe("demo");
    expect(
      (document.getElementById("conn-sftp-password") as HTMLInputElement).value,
    ).toBe("stored-password");
    expect(
      (document.getElementById("conn-endpoint") as HTMLInputElement).value,
    ).toBe("");
    expect(connectMock).not.toHaveBeenCalled();
  });

  it("refuses to switch an SFTP endpoint into the S3 connect path", async () => {
    const app = await import("../app-connection.ts");
    await app.switchToBookmark(
      "Files",
      sftpEndpoint,
      "",
      "demo",
      "stored-password",
    );
    expect(connectMock).not.toHaveBeenCalled();
    expect(connectSftpMock).not.toHaveBeenCalled();
    expect(setStatusMock).toHaveBeenCalledWith(
      expect.stringContaining("SFTP"),
      expect.anything(),
    );
  });
});

/** Fill the SFTP part of the form the way a user would. */
function fillSftpFixture(
  auth: "password" | "key" | "keyboard-interactive" = "password",
): void {
  (document.getElementById("conn-protocol-sftp") as HTMLInputElement).checked =
    true;
  (document.getElementById("conn-sftp-host") as HTMLInputElement).value =
    "files.example.test";
  (document.getElementById("conn-sftp-port") as HTMLInputElement).value = "22";
  (document.getElementById("conn-sftp-username") as HTMLInputElement).value =
    "demo";
  (document.getElementById("conn-sftp-auth") as HTMLSelectElement).value = auth;
  (document.getElementById("conn-sftp-password") as HTMLInputElement).value =
    "sftp-password";
}

/** Make the mocked connectSftp publish a session the way the real one does. */
function publishSftpSession(hostKey: string): void {
  connectSftpMock.mockImplementation(async () => {
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connecting = false;
    state.protocol = "sftp";
    state.connectionId = "sftp-session-1";
    state.endpoint = sftpEndpoint;
    state.sftpHomePath = "/home/demo";
    return {
      endpoint: sftpEndpoint,
      hostKey,
      hostKeyFingerprint: "SHA256:fp",
      homePath: "/home/demo",
    };
  });
}

describe("SFTP connect from the form", () => {
  beforeEach(async () => {
    vi.resetModules();
    showToastMock.mockReset();
    setStatusMock.mockReset();
    connectSftpMock.mockReset();
    saveSftpConnectionMock.mockReset().mockResolvedValue(undefined);
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connecting = false;
    state.connectionId = "";
    state.protocol = "s3";
    state.sftpHomePath = "";
  });

  it("connects, saves the SFTP record with the trusted host key, and pins it for the next connect", async () => {
    const hostKey = "ssh-ed25519 TRUSTED";
    publishSftpSession(hostKey);
    fillSftpFixture();
    const app = await import("../app-connection.ts");

    await app.handleConnect();

    expect(connectSftpMock).toHaveBeenCalledTimes(1);
    expect(connectSftpMock.mock.calls[0]?.[0]).toMatchObject({
      host: "files.example.test",
      port: 22,
      username: "demo",
      authMethod: "password",
      password: "sftp-password",
    });
    expect(saveSftpConnectionMock).toHaveBeenCalledWith(
      "sftp-session-1",
      expect.objectContaining({
        endpoint: sftpEndpoint,
        username: "demo",
        secret: "sftp-password",
        auth: "password",
        hostKey,
      }),
    );

    // The next connect to the same host and user presents the pin.
    app.setConnectionInputs("", "", "", "");
    fillSftpFixture();
    await app.handleConnect();
    expect(connectSftpMock.mock.calls[1]?.[0]).toMatchObject({
      pinnedHostKey: hostKey,
    });
  });

  it("refuses an invalid SFTP form before any connect", async () => {
    fillSftpFixture();
    (document.getElementById("conn-sftp-host") as HTMLInputElement).value = "";
    const app = await import("../app-connection.ts");

    await app.handleConnect();

    expect(connectSftpMock).not.toHaveBeenCalled();
    const error = document.getElementById("conn-form-error") as HTMLElement;
    expect(error.textContent).toBe("Host is required.");
    expect(
      document.getElementById("conn-sftp-host")?.getAttribute("aria-invalid"),
    ).toBe("true");
  });

  it("reports a declined host key as a cancellation, not a failure", async () => {
    connectSftpMock.mockRejectedValue(new Error("Connection cancelled"));
    fillSftpFixture();
    const app = await import("../app-connection.ts");

    await app.handleConnect();

    expect(setStatusMock).toHaveBeenCalledWith("Connection cancelled.", 5000);
    expect(
      (document.getElementById("conn-form-error") as HTMLElement).hidden,
    ).toBe(true);
    expect(saveSftpConnectionMock).not.toHaveBeenCalled();
  });

  it("shows the backend's refusal in the form error", async () => {
    connectSftpMock.mockRejectedValue(
      new Error(
        "The SSH host key for sftp://files.example.test:22 changed. The server presented SHA256:x, which does not match the saved host key. Reset the saved host key only if the change is expected.",
      ),
    );
    fillSftpFixture();
    const app = await import("../app-connection.ts");

    await app.handleConnect();

    const error = document.getElementById("conn-form-error") as HTMLElement;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("changed");
  });

  it("tests an SFTP connection and disconnects the session it made", async () => {
    publishSftpSession("ssh-ed25519 TRUSTED");
    fillSftpFixture();
    const app = await import("../app-connection.ts");

    await app.handleTestConnection();

    expect(connectSftpMock).toHaveBeenCalledTimes(1);
    expect(disconnectMock).toHaveBeenCalledWith("sftp-session-1");
    expect(saveSftpConnectionMock).not.toHaveBeenCalled();
    expect(setStatusMock).toHaveBeenCalledWith(
      "Connection test succeeded.",
      5000,
    );
  });

  it("drops the picked key and passphrase when the protocol switches", async () => {
    fillSftpFixture("key");
    const app = await import("../app-connection.ts");
    app.wireConnectionScreenExtras();
    const radioS3 = document.getElementById(
      "conn-protocol-s3",
    ) as HTMLInputElement;
    const radioSftp = document.getElementById(
      "conn-protocol-sftp",
    ) as HTMLInputElement;
    radioS3.checked = true;
    radioS3.dispatchEvent(new Event("change"));
    radioSftp.checked = true;
    radioSftp.dispatchEvent(new Event("change"));
    expect(
      (document.getElementById("conn-sftp-key-status") as HTMLElement)
        .textContent,
    ).toBe("No key chosen.");
    expect(app.currentFormProtocol()).toBe("sftp");
  });

  it("reports a test session that fails to close instead of swallowing it", async () => {
    publishSftpSession("ssh-ed25519 TRUSTED");
    fillSftpFixture();
    disconnectMock.mockRejectedValueOnce(new Error("socket already closed"));
    const app = await import("../app-connection.ts");

    await app.handleTestConnection();

    expect(disconnectMock).toHaveBeenCalledWith("sftp-session-1");
    expect(setStatusMock).toHaveBeenLastCalledWith(
      expect.stringContaining("cleanup failed"),
      8000,
    );
    expect(showToastMock).toHaveBeenCalledWith(
      expect.stringContaining("cleanup failed"),
      expect.objectContaining({ type: "error" }),
    );
  });

  it("does not reconnect when the user cancels during the passphrase prompt", async () => {
    const app = await import("../app-connection.ts");
    app.loadSftpSavedConnectionIntoForm({
      endpoint: sftpEndpoint,
      region: "",
      access_key: "demo",
      secret_key: "",
      protocol: "sftp",
      sftp: { auth: "key", private_key: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    });
    connectSftpMock
      .mockRejectedValueOnce(
        new Error("The private key is encrypted; a passphrase is needed."),
      )
      .mockRejectedValue(new Error("reconnected after cancel"));
    showPromptMock.mockImplementationOnce(async () => {
      app.cancelPendingConnect();
      return "typed-passphrase";
    });

    await app.handleConnect({ promptForPassphrase: true });

    expect(showPromptMock).toHaveBeenCalledTimes(1);
    expect(connectSftpMock).toHaveBeenCalledTimes(1);
  });

  it("resets the saved host key only after the user confirms", async () => {
    const { getBookmarks } = await import("../bookmarks.ts");
    const { state } = await import("../state.ts");
    expect(getBookmarks()).toEqual([]);
    showConfirmMock.mockResolvedValue(false);
    fillSftpFixture();
    const app = await import("../app-connection.ts");
    app.wireConnectionScreenExtras();
    const reset = document.getElementById(
      "conn-sftp-reset-hostkey",
    ) as HTMLButtonElement;
    reset.hidden = false;

    reset.click();
    await vi.waitFor(() => expect(showConfirmMock).toHaveBeenCalled());
    expect(showConfirmMock.mock.calls[0]?.[0]).toBe("Reset host key?");
    expect(state.connected).toBe(false);
  });
});

describe("SFTP host key pin cleared with its connection", () => {
  const PINNED_RECORD = {
    endpoint: sftpEndpoint,
    region: "",
    access_key: "demo",
    secret_key: "stored-password",
    protocol: "sftp" as const,
    sftp: { auth: "password" as const, host_key: "ssh-ed25519 PINNED" },
  };

  beforeEach(async () => {
    vi.resetModules();
    showToastMock.mockReset();
    setStatusMock.mockReset();
    connectSftpMock.mockReset();
    showConfirmMock.mockReset().mockResolvedValue(true);
    renderBookmarkListMock.mockReset();
    removeBookmarkMock.mockReset().mockResolvedValue(undefined);
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connecting = false;
    state.connectionId = "";
    state.protocol = "s3";
  });

  /** Run one connect that is refused before any session exists, and return the pin it presented. */
  async function presentedPin(
    app: typeof import("../app-connection.ts"),
  ): Promise<unknown> {
    connectSftpMock.mockRejectedValueOnce(new Error("Connection cancelled"));
    fillSftpFixture();
    await app.handleConnect();
    return connectSftpMock.mock.calls.at(-1)?.[0]?.pinnedHostKey;
  }

  it("clearLastSftpPinFor forgets the pin only for the same endpoint and user", async () => {
    const app = await import("../app-connection.ts");
    app.loadSftpSavedConnectionIntoForm(PINNED_RECORD);

    app.clearLastSftpPinFor(sftpEndpoint, "someone-else");
    expect(await presentedPin(app)).toBe("ssh-ed25519 PINNED");

    app.clearLastSftpPinFor(sftpEndpoint, "demo");
    expect(await presentedPin(app)).toBeUndefined();
  });

  it("forgets the pin when its saved connection is deleted", async () => {
    const app = await import("../app-connection.ts");
    app.loadSftpSavedConnectionIntoForm(PINNED_RECORD);
    app.refreshSavedConnectionsList();
    const onDelete = renderBookmarkListMock.mock.calls.at(-1)?.[2] as
      ((bookmark: Bookmark) => void) | undefined;
    expect(onDelete).toBeTypeOf("function");

    onDelete?.({
      name: "Files",
      endpoint: sftpEndpoint,
      region: "",
      access_key: "demo",
      secret_key: "stored-password",
      protocol: "sftp",
      sftp: { auth: "password", host_key: "ssh-ed25519 PINNED" },
    });
    await vi.waitFor(() => expect(removeBookmarkMock).toHaveBeenCalledTimes(1));
    // Let the delete flow finish after the backend call resolves.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(await presentedPin(app)).toBeUndefined();
  });

  it("clearConnectionFormForLock forgets the pin, the name, the R2 account, and typed secrets", async () => {
    const app = await import("../app-connection.ts");
    app.loadSftpSavedConnectionIntoForm(PINNED_RECORD);
    fillSftpFixture();
    const field = (id: string): HTMLInputElement =>
      document.getElementById(id) as HTMLInputElement;
    field("conn-name").value = "Files";
    field("conn-r2-account").value = "account-123";
    field("conn-session-token").value = "typed-token";
    field("conn-secret-key").value = "typed-secret";

    app.clearConnectionFormForLock();

    for (const id of [
      "conn-name",
      "conn-r2-account",
      "conn-session-token",
      "conn-secret-key",
      "conn-sftp-host",
      "conn-sftp-password",
      "conn-sftp-passphrase",
    ]) {
      expect(field(id).value, id).toBe("");
    }
    expect(await presentedPin(app)).toBeUndefined();
  });
});

describe("SFTP saved connection save, prompt, and store wording", () => {
  const stored = (overrides: Partial<Bookmark> = {}): Bookmark => ({
    name: "Files",
    endpoint: sftpEndpoint,
    region: "",
    access_key: "demo",
    secret_key: "stored-password",
    protocol: "sftp",
    sftp: { auth: "password", host_key: "ssh-ed25519 PINNED" },
    ...overrides,
  });

  beforeEach(async () => {
    vi.resetModules();
    showToastMock.mockReset();
    setStatusMock.mockReset();
    showConfirmMock.mockReset().mockResolvedValue(false);
    showPromptMock.mockReset().mockResolvedValue(null);
    connectSftpMock.mockReset();
    saveSftpConnectionMock.mockReset().mockResolvedValue(undefined);
    getBookmarksMock.mockReset().mockReturnValue([]);
    updateBookmarkMock.mockReset().mockResolvedValue(true);
    addBookmarkMock.mockReset().mockResolvedValue(true);
    renderBookmarkListMock.mockReset();
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = false;
    state.connecting = false;
    state.connectionId = "";
    state.protocol = "s3";
  });

  it("replaces the auth method, key, and secret after confirming, with the S3 confirmation", async () => {
    getBookmarksMock.mockReturnValue([
      stored({
        secret_key: "old-passphrase",
        sftp: {
          auth: "key",
          private_key: "KEY-A",
          host_key: "ssh-ed25519 PINNED",
        },
      }),
    ]);
    showConfirmMock.mockResolvedValueOnce(true);
    fillSftpFixture("password");
    const app = await import("../app-connection.ts");

    await app.handleBookmarkSave();

    expect(showConfirmMock).toHaveBeenCalledWith(
      "Update saved connection",
      expect.stringContaining("sign-in settings"),
      expect.anything(),
    );
    expect(updateBookmarkMock).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: sftpEndpoint, access_key: "demo" }),
      {
        secret_key: "sftp-password",
        sftp: {
          auth: "password",
          private_key: null,
          host_key: "ssh-ed25519 PINNED",
        },
      },
    );
    expect(showToastMock).toHaveBeenCalledWith(
      expect.stringContaining('Updated "Files"'),
      expect.anything(),
    );
  });

  it("replaces a changed private key with the key the form holds", async () => {
    getBookmarksMock.mockReturnValue([
      stored({
        secret_key: "",
        sftp: {
          auth: "key",
          private_key: "KEY-A",
          host_key: "ssh-ed25519 PINNED",
        },
      }),
    ]);
    showConfirmMock.mockResolvedValueOnce(true);
    const app = await import("../app-connection.ts");
    app.loadSftpSavedConnectionIntoForm({
      endpoint: sftpEndpoint,
      region: "",
      access_key: "demo",
      secret_key: "",
      protocol: "sftp",
      sftp: { auth: "key", private_key: "KEY-B" },
    });

    await app.handleBookmarkSave();

    expect(updateBookmarkMock).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: sftpEndpoint, access_key: "demo" }),
      {
        secret_key: "",
        sftp: {
          auth: "key",
          private_key: "KEY-B",
          host_key: "ssh-ed25519 PINNED",
        },
      },
    );
  });

  it("writes nothing when the auth-method change is declined", async () => {
    getBookmarksMock.mockReturnValue([
      stored({ secret_key: "", sftp: { auth: "key", private_key: "KEY-A" } }),
    ]);
    showConfirmMock.mockResolvedValueOnce(false);
    fillSftpFixture("password");
    const app = await import("../app-connection.ts");

    await app.handleBookmarkSave();

    expect(showConfirmMock).toHaveBeenCalledTimes(1);
    expect(updateBookmarkMock).not.toHaveBeenCalled();
    expect(showToastMock).not.toHaveBeenCalledWith(
      expect.stringContaining("already saved"),
    );
  });

  it("replaces the stored password after confirming, with password wording", async () => {
    getBookmarksMock.mockReturnValue([stored()]);
    showConfirmMock.mockResolvedValueOnce(true);
    fillSftpFixture("password");
    const app = await import("../app-connection.ts");

    await app.handleBookmarkSave();

    expect(showConfirmMock).toHaveBeenCalledWith(
      "Update saved connection",
      expect.stringContaining("password"),
      expect.anything(),
    );
    expect(showConfirmMock.mock.calls[0]?.[1]).not.toContain("secret key");
    expect(updateBookmarkMock).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: sftpEndpoint, access_key: "demo" }),
      { secret_key: "sftp-password" },
    );
  });

  it("says already saved only when the password and auth method are unchanged", async () => {
    getBookmarksMock.mockReturnValue([stored({ secret_key: "sftp-password" })]);
    fillSftpFixture("password");
    const app = await import("../app-connection.ts");

    await app.handleBookmarkSave();

    expect(showConfirmMock).not.toHaveBeenCalled();
    expect(updateBookmarkMock).not.toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledWith(
      expect.stringContaining("already saved"),
    );
  });

  it("names the username, not the hidden access key, when a duplicate collides", async () => {
    const existing = stored();
    getBookmarksMock.mockReturnValue([existing]);
    const app = await import("../app-connection.ts");
    app.refreshSavedConnectionsList();
    const options = renderBookmarkListMock.mock.calls.at(-1)?.[3] as
      { onDuplicate: (bookmark: Bookmark) => void } | undefined;
    options?.onDuplicate(existing);

    await app.handleBookmarkSave();

    const error = document.getElementById("conn-form-error");
    expect(error?.textContent).toContain("username");
    expect(error?.textContent).not.toContain("access key");
    expect(
      document
        .getElementById("conn-sftp-username")
        ?.getAttribute("aria-invalid"),
    ).toBe("true");
    expect(document.activeElement?.id).toBe("conn-sftp-username");
  });

  it("keeps a prompted SFTP password's spaces when it is sent to the server", async () => {
    getBookmarksMock.mockReturnValue([stored({ secret_key: "" })]);
    showPromptMock.mockResolvedValueOnce("  pa ss  ");
    publishSftpSession("ssh-ed25519 PINNED");
    const app = await import("../app-connection.ts");

    await app.switchToBookmark("Files", sftpEndpoint, "", "demo", "", "");

    expect(connectSftpMock.mock.calls[0]?.[0]).toMatchObject({
      password: "  pa ss  ",
    });
  });

  it("asks to store a prompted password with password wording, and never writes it to the last connection", async () => {
    getBookmarksMock.mockReturnValue([stored({ secret_key: "" })]);
    showPromptMock.mockResolvedValueOnce("  pa ss  ");
    showConfirmMock.mockResolvedValueOnce(false);
    publishSftpSession("ssh-ed25519 PINNED");
    const app = await import("../app-connection.ts");

    await app.switchToBookmark("Files", sftpEndpoint, "", "demo", "", "");

    expect(showConfirmMock).toHaveBeenCalledWith(
      "Store password?",
      expect.stringContaining("password"),
      expect.anything(),
    );
    // Declined: the one record written at connect time keeps no secret.
    expect(saveSftpConnectionMock).toHaveBeenCalledTimes(1);
    expect(saveSftpConnectionMock).toHaveBeenCalledWith(
      "sftp-session-1",
      expect.objectContaining({ username: "demo", secret: "" }),
    );
    expect(updateBookmarkMock).not.toHaveBeenCalled();
  });

  it("records an agreed prompted password in the last connection after storing it", async () => {
    getBookmarksMock.mockReturnValue([stored({ secret_key: "" })]);
    showPromptMock.mockResolvedValueOnce("  pa ss  ");
    showConfirmMock.mockResolvedValueOnce(true);
    publishSftpSession("ssh-ed25519 PINNED");
    const app = await import("../app-connection.ts");

    await app.switchToBookmark("Files", sftpEndpoint, "", "demo", "", "");

    expect(updateBookmarkMock).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: sftpEndpoint, access_key: "demo" }),
      { secret_key: "  pa ss  " },
    );
    // The connect wrote the record without the secret; the agreed store rewrites it.
    expect(saveSftpConnectionMock).toHaveBeenCalledTimes(2);
    expect(saveSftpConnectionMock).toHaveBeenLastCalledWith(
      "sftp-session-1",
      expect.objectContaining({ username: "demo", secret: "  pa ss  " }),
    );
  });

  it("asks to store a prompted passphrase with passphrase wording", async () => {
    getBookmarksMock.mockReturnValue([
      stored({
        secret_key: "",
        sftp: { auth: "key", private_key: "ENCRYPTED-KEY" },
      }),
    ]);
    connectSftpMock.mockRejectedValueOnce(
      new Error("The private key is encrypted. Enter its passphrase."),
    );
    showPromptMock.mockResolvedValueOnce("pass phrase");
    showConfirmMock.mockResolvedValueOnce(false);
    publishSftpSession("ssh-ed25519 PINNED");
    const app = await import("../app-connection.ts");

    await app.switchToBookmark("Files", sftpEndpoint, "", "demo", "", "");

    expect(showConfirmMock).toHaveBeenCalledWith(
      "Store passphrase?",
      expect.stringContaining("passphrase"),
      expect.anything(),
    );
  });
});

describe("SFTP and R2 field errors", () => {
  beforeEach(async () => {
    vi.resetModules();
    renderFixture();
  });

  it("clears aria-invalid from every SFTP credential field and the R2 account", async () => {
    const app = await import("../app-connection.ts");
    for (const id of [
      "conn-sftp-host",
      "conn-sftp-port",
      "conn-sftp-username",
      "conn-sftp-auth",
      "conn-sftp-password",
      "conn-sftp-passphrase",
      "conn-r2-account",
    ]) {
      app.setConnectionFormError("Check this field.", id, { focus: false });
      expect(
        document.getElementById(id)?.getAttribute("aria-invalid"),
        id,
      ).toBe("true");
      app.setConnectionFormError(null);
      expect(
        document.getElementById(id)?.hasAttribute("aria-invalid"),
        id,
      ).toBe(false);
    }
  });

  it("adds and removes only its own token in aria-describedby", async () => {
    const app = await import("../app-connection.ts");
    const passphrase = document.getElementById(
      "conn-sftp-passphrase",
    ) as HTMLInputElement;
    passphrase.setAttribute("aria-describedby", "conn-sftp-passphrase-hint");

    app.setConnectionFormError(
      "Enter the passphrase.",
      "conn-sftp-passphrase",
      {
        focus: false,
      },
    );
    expect(passphrase.getAttribute("aria-describedby")).toBe(
      "conn-sftp-passphrase-hint conn-form-error",
    );

    app.setConnectionFormError(null);
    expect(passphrase.getAttribute("aria-describedby")).toBe(
      "conn-sftp-passphrase-hint",
    );
  });

  it("does not repopulate S3 secrets or inputs when vault locks during disconnect in switchToBookmark", async () => {
    const { state } = await import("../state.ts");
    const app = await import("../app-connection.ts");
    state.connected = true;
    state.connectionId = "conn-live";
    showConfirmMock.mockResolvedValueOnce(true);
    disconnectMock.mockImplementationOnce(async () => {
      app.setSavedConnectionsLocked(true);
      state.connected = false;
      state.connectionId = "";
      return true;
    });

    await app.switchToBookmark(
      "Prod",
      "https://s3.example.com",
      "us-east-1",
      "AKIASECRET",
      "SUPERSECRET",
    );

    expect(
      (document.getElementById("conn-access-key") as HTMLInputElement).value,
    ).toBe("");
    expect(
      (document.getElementById("conn-secret-key") as HTMLInputElement).value,
    ).toBe("");
  });

  it("clears previous protocol credentials when toggling protocol radio", async () => {
    const app = await import("../app-connection.ts");
    app.wireConnectionScreenExtras();
    const s3Access = document.getElementById(
      "conn-access-key",
    ) as HTMLInputElement;
    const s3Secret = document.getElementById(
      "conn-secret-key",
    ) as HTMLInputElement;
    const sftpRadio = document.getElementById(
      "conn-protocol-sftp",
    ) as HTMLInputElement;
    const s3Radio = document.getElementById(
      "conn-protocol-s3",
    ) as HTMLInputElement;
    const sftpPassword = document.getElementById(
      "conn-sftp-password",
    ) as HTMLInputElement;

    s3Access.value = "AKIA";
    s3Secret.value = "SECRET";
    sftpRadio.checked = true;
    sftpRadio.dispatchEvent(new Event("change"));
    expect(s3Access.value).toBe("");
    expect(s3Secret.value).toBe("");

    sftpPassword.value = "ssh-pw";
    const sftpReveal = document.getElementById(
      "sftp-password-toggle",
    ) as HTMLButtonElement;
    sftpReveal.click();
    expect(sftpPassword.type).toBe("text");
    expect(sftpReveal.getAttribute("aria-pressed")).toBe("true");

    s3Radio.checked = true;
    s3Radio.dispatchEvent(new Event("change"));
    expect(sftpPassword.value).toBe("");
    expect(sftpPassword.type).toBe("password");
    expect(sftpReveal.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("SFTP lost during a same-session tab restore", () => {
  beforeEach(async () => {
    vi.resetModules();
    showToastMock.mockReset();
    setStatusMock.mockReset();
    connectSftpMock.mockReset();
    saveSftpConnectionMock.mockReset().mockResolvedValue(undefined);
    disconnectMock.mockReset().mockResolvedValue(true);
    navigateToFolderMock.mockReset().mockResolvedValue(true);
    renderFixture();
    const { state } = await import("../state.ts");
    const browser = await import("../browser.ts");
    vi.mocked(browser.prepareTabListingRestore).mockImplementation(() => {
      state.currentBucket = "";
      state.currentPrefix = "";
      state.objects = [];
      state.prefixes = [];
    });
    state.connected = false;
    state.connecting = false;
    state.connectionId = "";
    state.protocol = "s3";
    state.sftpHomePath = "";
  });

  it("runs the lost-session teardown instead of reporting a navigation failure", async () => {
    publishSftpSession("ssh-ed25519 TRUSTED");
    fillSftpFixture();
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    const { state } = await import("../state.ts");
    await app.handleConnect();
    const tab = tabs.getActiveTab();
    tabs.setTabView(tab.id, {
      bucket: "files.example.test",
      prefix: "docs/",
      history: [],
      historyIndex: -1,
      sortColumn: "name",
      sortAsc: true,
      filterText: "",
      bucketFilterText: "",
    });
    state.currentBucket = "files.example.test";
    state.currentPrefix = "docs/";
    navigateToFolderMock.mockRejectedValueOnce(
      new Error("SFTP connection lost: socket closed"),
    );
    disconnectMock.mockImplementationOnce(async () => {
      state.connected = false;
      state.connectionId = "";
      state.protocol = "s3";
      return true;
    });

    await app.restoreActiveTabLocation();

    expect(disconnectMock).toHaveBeenCalledTimes(1);
    expect(state.connected).toBe(false);
    expect(setStatusMock).toHaveBeenCalledWith(
      "The SFTP connection was lost. Reconnect to continue.",
      8000,
    );
    expect(tabs.getTab(tab.id)?.settled).toBe(false);
    expect(tabs.getTab(tab.id)?.view?.prefix).toBe("docs/");
  });

  it("settles the tab after a successful retry of the post-connect folder", async () => {
    publishSftpSession("ssh-ed25519 TRUSTED");
    fillSftpFixture();
    const app = await import("../app-connection.ts");
    const tabs = await import("../tabs.ts");
    const browser = await import("../browser.ts");
    const { state, isBrowserActive, isTabLocationBlocked } =
      await import("../state.ts");
    tabs.bindActiveTab({
      protocol: "sftp",
      endpoint: sftpEndpoint,
      accessKey: "demo",
    });
    const tab = tabs.getActiveTab();
    tabs.setTabView(tab.id, {
      bucket: "files.example.test",
      prefix: "docs/",
      history: [],
      historyIndex: -1,
      sortColumn: "name",
      sortAsc: true,
      filterText: "",
      bucketFilterText: "",
    });
    // The remembered folder and the home fallback both fail, so Retry stays.
    navigateToFolderMock
      .mockRejectedValueOnce(new Error("No such remote folder"))
      .mockRejectedValueOnce(new Error("Home unavailable"));

    await app.handleConnect();

    expect(tabs.getTab(tab.id)?.settled).toBe(false);
    expect(isBrowserActive()).toBe(false);
    expect(isTabLocationBlocked()).toBe(true);
    const retry = vi.mocked(browser.reportNavFailure).mock.calls.at(-1)?.[1];
    expect(retry).toBeTypeOf("function");

    navigateToFolderMock.mockImplementationOnce(async (prefix: string) => {
      state.currentPrefix = prefix;
      return true;
    });
    retry?.();
    await vi.waitFor(() => expect(tabs.getTab(tab.id)?.settled).toBe(true));

    expect(state.currentPrefix).toBe("docs/");
    expect(isBrowserActive()).toBe(true);
    expect(isTabLocationBlocked()).toBe(false);
  });
});
