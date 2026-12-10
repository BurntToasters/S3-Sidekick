import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const mockShowConfirm = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockShowPrompt = vi.fn<(...args: unknown[]) => Promise<string | null>>();
const mockShowAlert = vi.fn<(...args: unknown[]) => Promise<void>>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockInvoke,
}));

vi.mock("../dialogs.ts", () => ({
  showConfirm: mockShowConfirm,
  showPrompt: mockShowPrompt,
  showAlert: mockShowAlert,
}));

function renderFixture(): void {
  document.body.innerHTML = `
    <div id="security-status-card">
      <span id="security-status-icon"></span>
      <p id="security-status-text"></p>
      <p id="security-status-detail"></p>
    </div>
    <button id="security-setup-btn" hidden></button>
    <button id="security-unlock-btn" hidden></button>
    <button id="security-lock-btn" hidden></button>
    <button id="security-change-password" hidden></button>
    <button id="security-disable-btn" hidden></button>
    <div id="security-warning" hidden></div>
    <div id="security-lock-settings" hidden></div>
    <select id="security-lock-timeout">
      <option value="5">5</option>
      <option value="15" selected>15</option>
      <option value="30">30</option>
    </select>
    <div id="security-biometric-settings" hidden>
      <span class="setting-label"></span>
      <span id="biometric-security-note"></span>
      <label for="biometric-toggle"></label>
    </div>
    <button id="biometric-toggle"></button>
    <div id="lock-view" class="lock-view" hidden>
      <p id="lock-view-notice" hidden></p>
      <form id="lock-view-form">
        <input id="lock-view-password" type="password" />
        <button type="button" id="lock-view-reveal"></button>
        <p id="lock-view-error" hidden></p>
        <button type="submit" id="lock-view-unlock"></button>
        <button type="button" id="lock-view-biometric" hidden></button>
      </form>
      <button type="button" id="lock-view-forgot"></button>
      <button type="button" id="lock-view-continue"></button>
      <div id="biometric-overlay" hidden>
        <h3 id="biometric-overlay-title"></h3>
        <p id="biometric-overlay-desc"></p>
        <button type="button" id="biometric-overlay-cancel"></button>
      </div>
    </div>
  `;
}

/**
 * The lock view replaces the old Unlock prompt. Waits until it is on screen,
 * no biometric wait is open, and no password check is in flight, then types
 * the password and submits, or picks "Continue locked" when `password` is null.
 */
async function answerLockView(password: string | null): Promise<void> {
  await vi.waitFor(() => {
    const view = document.getElementById("lock-view");
    const overlay = document.getElementById("biometric-overlay");
    const input = document.getElementById(
      "lock-view-password",
    ) as HTMLInputElement | null;
    expect(
      !!view &&
        !view.hidden &&
        (!overlay || overlay.hidden) &&
        !!input &&
        !input.disabled,
    ).toBe(true);
  });
  if (password === null) {
    document.getElementById("lock-view-continue")!.click();
    return;
  }
  (document.getElementById("lock-view-password") as HTMLInputElement).value =
    password;
  document
    .getElementById("lock-view-form")!
    .dispatchEvent(new Event("submit", { cancelable: true }));
}

function makeStatus(overrides: Record<string, unknown> = {}) {
  return {
    initialized: true,
    encryption_enabled: false,
    unlocked: true,
    lock_timeout_minutes: 15,
    biometric_available: false,
    biometric_enrolled: false,
    ...overrides,
  };
}

describe("security flows", () => {
  beforeEach(() => {
    vi.resetModules();
    mockInvoke.mockReset();
    mockShowConfirm.mockReset();
    mockShowPrompt.mockReset();
    mockShowAlert.mockReset();
    mockShowConfirm.mockResolvedValue(false);
    mockShowPrompt.mockResolvedValue(null);
    mockShowAlert.mockResolvedValue(undefined);
    renderFixture();
  });

  it("refreshes UI for uninitialized and encrypted unlocked states", async () => {
    let status = makeStatus({ initialized: false, unlocked: false });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "windows";
      return undefined;
    });

    const security = await import("../security.ts");
    await security.refreshSecuritySettingsUI();
    expect(
      (document.getElementById("security-status-text") as HTMLDivElement)
        .textContent,
    ).toBe("Not initialized");
    expect(
      (document.getElementById("security-setup-btn") as HTMLButtonElement)
        .hidden,
    ).toBe(false);
    expect(
      (document.getElementById("security-disable-btn") as HTMLButtonElement)
        .hidden,
    ).toBe(true);

    status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: true,
      lock_timeout_minutes: 5,
      biometric_available: true,
      biometric_enrolled: true,
    });
    await security.refreshSecuritySettingsUI();

    expect(
      (document.getElementById("security-status-text") as HTMLDivElement)
        .textContent,
    ).toContain("unlocked");
    expect(
      (document.getElementById("security-setup-btn") as HTMLButtonElement)
        .hidden,
    ).toBe(true);
    expect(
      (document.getElementById("security-disable-btn") as HTMLButtonElement)
        .hidden,
    ).toBe(false);
    expect(
      (document.getElementById("security-change-password") as HTMLButtonElement)
        .hidden,
    ).toBe(false);
    expect(
      (document.getElementById("security-lock-timeout") as HTMLSelectElement)
        .value,
    ).toBe("5");
    expect(
      (document.getElementById("biometric-toggle") as HTMLButtonElement)
        .textContent,
    ).toBe("Disable Windows Hello");
  });

  it("initializes security without encryption from toggle handler", async () => {
    let status = makeStatus({
      initialized: false,
      encryption_enabled: false,
      unlocked: false,
    });
    mockShowConfirm.mockResolvedValue(false);
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "initialize_security") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: false,
          unlocked: true,
        });
        return status;
      }
      if (cmd === "get_platform_info") return "linux";
      return undefined;
    });

    const setStatus = vi.fn();
    const security = await import("../security.ts");
    await security.handleSecurityToggle(setStatus, "setup");

    expect(mockInvoke).toHaveBeenCalledWith("initialize_security", {
      enableEncryption: false,
      password: null,
    });
    expect(setStatus).toHaveBeenCalledWith(
      "Security initialized without encryption.",
    );
    expect(
      (document.getElementById("security-setup-btn") as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  // H-10c: while the biometric wait is on screen, Tab stays inside it. The
  // password field and the other lock-view controls sit behind the overlay.
  it("keeps Tab inside the biometric wait overlay until the wait ends (H-10)", async () => {
    let status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: true,
      biometric_enrolled: true,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "macos";
      // The OS prompt never settles on its own in this test.
      if (cmd === "unlock_biometric") return new Promise(() => undefined);
      if (cmd === "unlock_security") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: true,
          biometric_available: true,
          biometric_enrolled: true,
        });
        return status;
      }
      return undefined;
    });

    const security = await import("../security.ts");
    const unlocking = security.ensureSecurityReady();
    await vi.waitFor(() => {
      expect(document.getElementById("biometric-overlay")?.hidden).toBe(false);
    });

    const cancel = document.getElementById(
      "biometric-overlay-cancel",
    ) as HTMLButtonElement;
    expect(document.activeElement).toBe(cancel);
    for (const shiftKey of [false, false, true, true]) {
      const tab = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      document.activeElement?.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(cancel);
    }

    // Cancel returns to the password field, and Tab then leaves the overlay.
    cancel.click();
    await vi.waitFor(() => {
      expect(document.getElementById("biometric-overlay")?.hidden).toBe(true);
    });
    (document.getElementById("lock-view-password") as HTMLInputElement).value =
      "supersecret";
    document
      .getElementById("lock-view-form")!
      .dispatchEvent(new Event("submit", { cancelable: true }));
    await expect(unlocking).resolves.toBe(true);
  });

  // H-10a: with the custom titlebar, the lock view starts below the titlebar
  // so the drag strip and window caption buttons stay usable while locked.
  // jsdom's cascade drops var() offsets, so this reads the authored rule.
  it("offsets the lock view below the custom titlebar (H-10)", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync("src/styles/lock-screen.css", "utf8");
    document.head.appendChild(style);
    const lockView = document.getElementById("lock-view") as HTMLElement;

    try {
      document.body.classList.add("titlebar-custom");
      expect(lockView.matches("body.titlebar-custom .lock-view")).toBe(true);
      const rule = Array.from(style.sheet?.cssRules ?? []).find(
        (candidate): candidate is CSSStyleRule =>
          candidate instanceof CSSStyleRule &&
          candidate.selectorText === "body.titlebar-custom .lock-view",
      );
      expect(rule?.style.getPropertyValue("top")).toBe(
        "var(--titlebar-height)",
      );
    } finally {
      document.body.classList.remove("titlebar-custom");
      style.remove();
    }
  });

  it("unlocks encrypted credentials after biometric fails", async () => {
    let status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: true,
      biometric_enrolled: true,
    });

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "unlock_biometric") {
        throw new Error("canceled");
      }
      if (cmd === "unlock_security") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: true,
          biometric_available: true,
          biometric_enrolled: true,
        });
        return status;
      }
      if (cmd === "get_platform_info") return "windows";
      return undefined;
    });

    const setStatus = vi.fn();
    const security = await import("../security.ts");
    const unlocking = security.handleSecurityToggle(setStatus, "unlock");
    await answerLockView("supersecret");
    await expect(unlocking).resolves.toBe(true);

    expect(mockInvoke).toHaveBeenCalledWith("unlock_biometric");
    expect(mockInvoke).toHaveBeenCalledWith("unlock_security", {
      password: "supersecret",
    });
    expect(setStatus).toHaveBeenCalledWith("Credentials unlocked.");
  });

  it("changes password with validation and successful update", async () => {
    let status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: true,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "change_security_password") return status;
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "linux";
      return undefined;
    });

    const security = await import("../security.ts");
    const setStatus = vi.fn();

    mockShowPrompt
      .mockResolvedValueOnce("")
      .mockResolvedValueOnce("old-password")
      .mockResolvedValueOnce("new-password")
      .mockResolvedValueOnce("new-password");
    await security.handleSecurityChangePassword(setStatus);
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      "Current password is required.",
    );

    await security.handleSecurityChangePassword(setStatus);
    expect(mockInvoke).toHaveBeenCalledWith("change_security_password", {
      currentPassword: "old-password",
      newPassword: "new-password",
    });
    expect(setStatus).toHaveBeenCalledWith(
      "Credential encryption password updated.",
    );
  });

  it("handles lock now, lock timeout, and biometric enable/disable", async () => {
    let status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: true,
      biometric_available: true,
      biometric_enrolled: false,
      lock_timeout_minutes: 15,
    });

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "lock_security") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: false,
          biometric_available: true,
          biometric_enrolled: false,
        });
        return status;
      }
      if (cmd === "set_lock_timeout") return status;
      if (cmd === "get_security_status") return status;
      if (cmd === "enable_biometric") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: true,
          biometric_available: true,
          biometric_enrolled: true,
        });
        return status;
      }
      if (cmd === "disable_biometric") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: true,
          biometric_available: true,
          biometric_enrolled: false,
        });
        return status;
      }
      if (cmd === "get_platform_info") return "windows";
      return undefined;
    });

    const setStatus = vi.fn();
    const security = await import("../security.ts");

    await security.handleLockNow(setStatus);
    expect(mockInvoke).toHaveBeenCalledWith("lock_security");
    expect(setStatus).toHaveBeenCalledWith("Encrypted storage locked.");

    const timeoutSelect = document.getElementById(
      "security-lock-timeout",
    ) as HTMLSelectElement;
    timeoutSelect.value = "30";
    await security.handleLockTimeoutChange();
    expect(mockInvoke).toHaveBeenCalledWith("set_lock_timeout", {
      minutes: 30,
    });

    await security.handleBiometricToggle(setStatus);
    expect(mockInvoke).toHaveBeenCalledWith("enable_biometric");
    expect(setStatus).toHaveBeenCalledWith("Windows Hello enabled.");

    await security.handleBiometricToggle(setStatus);
    expect(mockInvoke).toHaveBeenCalledWith("disable_biometric");
    expect(setStatus).toHaveBeenCalledWith("Windows Hello disabled.");
  });

  it("treats a declined native confirmation as a quiet no-op", async () => {
    const status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: true,
      biometric_available: true,
      biometric_enrolled: true,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "windows";
      if (
        cmd === "set_lock_timeout" ||
        cmd === "disable_biometric" ||
        cmd === "set_security_encryption"
      ) {
        throw new Error("Cancelled by the user; no security settings changed.");
      }
      return status;
    });
    mockShowConfirm.mockResolvedValueOnce(true);
    mockShowPrompt.mockResolvedValueOnce("current-pass");

    const security = await import("../security.ts");
    const setStatus = vi.fn();

    const timeoutSelect = document.getElementById(
      "security-lock-timeout",
    ) as HTMLSelectElement;
    timeoutSelect.value = "5";
    await security.handleLockTimeoutChange();
    await security.handleBiometricToggle(setStatus);
    await security.handleSecurityToggle(setStatus, "disable");

    expect(mockShowAlert).not.toHaveBeenCalled();
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("ensures ready by initializing and then unlocking with password fallback", async () => {
    let status = makeStatus({
      initialized: false,
      encryption_enabled: false,
      unlocked: false,
      biometric_available: false,
      biometric_enrolled: false,
    });

    mockShowConfirm.mockResolvedValueOnce(true);
    mockShowPrompt
      .mockResolvedValueOnce("strong-pass")
      .mockResolvedValueOnce("strong-pass");

    mockInvoke.mockImplementation(async (cmd, payload) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "initialize_security") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: false,
          biometric_available: false,
          biometric_enrolled: false,
        });
        return status;
      }
      if (cmd === "get_platform_info") return "linux";
      if (cmd === "unlock_security") {
        if ((payload as { password?: string } | undefined)?.password) {
          status = makeStatus({
            initialized: true,
            encryption_enabled: true,
            unlocked: true,
            biometric_available: false,
            biometric_enrolled: false,
          });
        }
        return status;
      }
      return undefined;
    });

    const security = await import("../security.ts");
    const ready = security.ensureSecurityReady();
    await answerLockView("strong-pass");
    await expect(ready).resolves.toBe(true);
  });

  it("returns false when status cannot be read or setup is canceled", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("status unavailable"));
    const security = await import("../security.ts");
    await expect(security.ensureSecurityReady()).resolves.toBe(false);
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      expect.stringContaining("Could not read the security status"),
    );

    mockInvoke.mockReset();
    mockShowAlert.mockReset();
    mockInvoke.mockResolvedValueOnce(
      makeStatus({
        initialized: false,
        encryption_enabled: false,
        unlocked: false,
      }),
    );
    mockShowConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mockShowPrompt.mockResolvedValueOnce(null);
    await expect(security.ensureSecurityReady()).resolves.toBe(false);
  });

  it("shows alert failures for lock, timeout, and biometric update handlers", async () => {
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "lock_security") throw new Error("lock failed");
      if (cmd === "set_lock_timeout") throw new Error("timeout failed");
      if (cmd === "get_security_status") throw new Error("status failed");
      return undefined;
    });
    const setStatus = vi.fn();
    const security = await import("../security.ts");

    await security.handleLockNow(setStatus);
    await security.handleLockTimeoutChange();
    await security.handleBiometricToggle(setStatus);

    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      expect.stringContaining("Could not lock encrypted storage"),
    );
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      expect.stringContaining("Could not change auto-lock"),
    );
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      expect.stringContaining("Could not change biometric unlock"),
    );
  });

  it("handles initialization password validation (short, mismatch) and status-read errors", async () => {
    let status = makeStatus({
      initialized: false,
      encryption_enabled: false,
      unlocked: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "linux";
      return status;
    });
    const setStatus = vi.fn();
    const security = await import("../security.ts");

    // Length and match rules are enforced inline by the dialog's validate
    // hooks, so the flow never aborts with an alert on a typo.
    type ValidateOptions = {
      validate: (value: string) => Promise<boolean | string>;
    };
    mockShowConfirm.mockResolvedValueOnce(true);
    mockShowPrompt.mockResolvedValueOnce(null);
    await security.handleSecurityToggle(setStatus, "setup");
    const lengthRule = mockShowPrompt.mock.calls.at(-1)?.[2] as ValidateOptions;
    expect(await lengthRule.validate("short")).toBe(false);
    expect(await lengthRule.validate("long-pass-12")).toBe(true);

    mockShowConfirm.mockResolvedValueOnce(true);
    mockShowPrompt
      .mockResolvedValueOnce("long-pass")
      .mockResolvedValueOnce(null);
    await security.handleSecurityToggle(setStatus, "setup");
    const matchRule = mockShowPrompt.mock.calls.at(-1)?.[2] as ValidateOptions;
    expect(await matchRule.validate("wrong-pass")).toBe(false);
    expect(await matchRule.validate("long-pass")).toBe(true);

    mockInvoke.mockRejectedValueOnce(new Error("status boom"));
    await security.handleSecurityToggle(setStatus, "setup");
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      expect.stringContaining("Could not read encryption status"),
    );
  });

  it("covers disable/enable encryption branches and update failure handling", async () => {
    let status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: true,
      biometric_available: false,
      biometric_enrolled: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "set_security_encryption") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: false,
          unlocked: true,
          biometric_available: false,
          biometric_enrolled: false,
        });
        return status;
      }
      if (cmd === "get_platform_info") return "linux";
      return status;
    });
    const security = await import("../security.ts");
    const setStatus = vi.fn();

    mockShowConfirm.mockResolvedValueOnce(true);
    mockShowPrompt.mockResolvedValueOnce("");
    await security.handleSecurityToggle(setStatus, "disable");
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      "Current password is required.",
    );

    mockShowConfirm.mockResolvedValueOnce(true);
    mockShowPrompt.mockResolvedValueOnce("current-pass");
    await security.handleSecurityToggle(setStatus, "disable");
    expect(mockInvoke).toHaveBeenCalledWith("set_security_encryption", {
      enableEncryption: false,
      currentPassword: "current-pass",
      newPassword: null,
    });
    expect(setStatus).toHaveBeenCalledWith(
      "Credential encryption disabled. Saved credentials are unencrypted.",
    );

    status = makeStatus({
      initialized: true,
      encryption_enabled: false,
      unlocked: true,
      biometric_available: false,
      biometric_enrolled: false,
    });
    mockShowPrompt
      .mockResolvedValueOnce("new-pass-123")
      .mockResolvedValueOnce("new-pass-123");
    await security.handleSecurityToggle(setStatus, "setup");
    expect(mockInvoke).toHaveBeenCalledWith("set_security_encryption", {
      enableEncryption: true,
      currentPassword: null,
      newPassword: "new-pass-123",
    });

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "set_security_encryption") {
        throw new Error("set failed");
      }
      if (cmd === "get_platform_info") return "linux";
      return status;
    });
    mockShowPrompt
      .mockResolvedValueOnce("newer-pass-123")
      .mockResolvedValueOnce("newer-pass-123");
    await security.handleSecurityToggle(setStatus, "setup");
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      expect.stringContaining("Could not update encryption"),
    );
  });

  it("waits for focus on windows biometric startup path and falls back to password", async () => {
    vi.useFakeTimers();
    let status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: true,
      biometric_enrolled: true,
    });

    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    vi.spyOn(document, "hasFocus").mockImplementation(() => false);
    mockShowPrompt.mockImplementation(async (_title, _msg, options) => {
      const validate = (
        options as { validate?: (value: string) => Promise<boolean> }
      )?.validate;
      if (validate) {
        const ok = await validate("win-pass-123");
        if (!ok) return null;
      }
      return "win-pass-123";
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "windows";
      if (cmd === "unlock_biometric") {
        throw new Error("biometric failed 0x8010000A canceled");
      }
      if (cmd === "unlock_security") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: true,
          biometric_available: true,
          biometric_enrolled: true,
        });
        return status;
      }
      return status;
    });

    const security = await import("../security.ts");
    const promise = security.ensureSecurityReady();
    await vi.advanceTimersByTimeAsync(4000);
    await answerLockView("win-pass-123");
    await expect(promise).resolves.toBe(true);
    vi.useRealTimers();
  });

  it("covers ensureSecurityReady initialization fallback and init failures", async () => {
    const security = await import("../security.ts");

    let status = makeStatus({
      initialized: false,
      encryption_enabled: false,
      unlocked: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "initialize_security") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: false,
          unlocked: false,
        });
        return status;
      }
      if (cmd === "get_platform_info") return "linux";
      return status;
    });
    mockShowConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    mockShowPrompt.mockResolvedValueOnce(null);
    await expect(security.ensureSecurityReady()).resolves.toBe(true);

    mockInvoke.mockReset();
    mockShowAlert.mockReset();
    status = makeStatus({
      initialized: false,
      encryption_enabled: false,
      unlocked: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "initialize_security") throw new Error("init failed");
      return status;
    });
    mockShowConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    mockShowPrompt.mockResolvedValueOnce(null);
    await expect(security.ensureSecurityReady()).resolves.toBe(false);
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      expect.stringContaining("Could not finish setup"),
    );

    mockInvoke.mockReset();
    mockShowAlert.mockReset();
    status = makeStatus({
      initialized: false,
      encryption_enabled: false,
      unlocked: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "initialize_security") throw new Error("enable failed");
      return status;
    });
    mockShowConfirm.mockResolvedValueOnce(true);
    mockShowPrompt
      .mockResolvedValueOnce("new-pass-123")
      .mockResolvedValueOnce("new-pass-123");
    await expect(security.ensureSecurityReady()).resolves.toBe(false);
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      expect.stringContaining("Could not turn on encryption"),
    );

    mockInvoke.mockReset();
    mockShowAlert.mockReset();
    status = makeStatus({
      initialized: false,
      encryption_enabled: false,
      unlocked: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "initialize_security") throw new Error("skip failed");
      return status;
    });
    mockShowConfirm.mockResolvedValueOnce(false);
    await expect(security.ensureSecurityReady()).resolves.toBe(false);
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      expect.stringContaining("Could not finish setup"),
    );
  });

  it("returns false when password confirmation is canceled during setup", async () => {
    const security = await import("../security.ts");
    const status = makeStatus({
      initialized: false,
      encryption_enabled: false,
      unlocked: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      return status;
    });
    mockShowConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mockShowPrompt
      .mockResolvedValueOnce("new-pass-123")
      .mockResolvedValueOnce(null);
    await expect(security.ensureSecurityReady()).resolves.toBe(false);
  });

  it("covers unlocked short-circuit, platform fallback, biometric success, and failed password validation", async () => {
    const security = await import("../security.ts");

    let status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: true,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      return status;
    });
    await expect(security.ensureSecurityReady()).resolves.toBe(true);

    status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: true,
      biometric_enrolled: true,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") throw new Error("no platform");
      if (cmd === "unlock_biometric") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: true,
          biometric_available: true,
          biometric_enrolled: true,
        });
        return status;
      }
      return status;
    });
    await expect(security.ensureSecurityReady()).resolves.toBe(true);

    status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: false,
      biometric_enrolled: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "linux";
      if (cmd === "unlock_security") throw new Error("Invalid password");
      return status;
    });
    const pending = security.ensureSecurityReady();
    await answerLockView("");
    await vi.waitFor(() => {
      expect(document.getElementById("lock-view-error")?.textContent).toContain(
        "Enter your password",
      );
    });
    await answerLockView("wrong-pass");
    await vi.waitFor(() => {
      expect(document.getElementById("lock-view-error")?.textContent).toContain(
        "incorrect",
      );
    });
    await answerLockView(null);
    await expect(pending).resolves.toBe(false);
  });

  it("handles refreshSecuritySettingsUI guards and errors, including macOS biometric label", async () => {
    document.body.innerHTML = "";
    const security = await import("../security.ts");
    await expect(security.refreshSecuritySettingsUI()).resolves.toBeUndefined();

    renderFixture();
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") throw new Error("status down");
      if (cmd === "get_platform_info") return "linux";
      return undefined;
    });
    await security.refreshSecuritySettingsUI();
    expect(
      (document.getElementById("security-status-text") as HTMLDivElement)
        .textContent,
    ).toContain("Could not read encryption status");

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") {
        return makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: true,
          biometric_available: true,
          biometric_enrolled: true,
        });
      }
      if (cmd === "get_platform_info") return "macos";
      return undefined;
    });
    await security.refreshSecuritySettingsUI();
    expect(
      (document.getElementById("biometric-toggle") as HTMLButtonElement)
        .textContent,
    ).toBe("Disable Touch ID");
  });

  it("covers remaining toggle and password-handler early-return branches", async () => {
    const security = await import("../security.ts");
    const setStatus = vi.fn();

    let status = makeStatus({
      initialized: false,
      encryption_enabled: false,
      unlocked: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "initialize_security") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: true,
        });
        return status;
      }
      if (cmd === "get_platform_info") return "linux";
      return status;
    });
    mockShowConfirm.mockResolvedValueOnce(true);
    mockShowPrompt
      .mockResolvedValueOnce("valid-pass-1")
      .mockResolvedValueOnce("valid-pass-1");
    await security.handleSecurityToggle(setStatus, "setup");
    expect(setStatus).toHaveBeenCalledWith("Credential encryption enabled.");

    status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: true,
      biometric_enrolled: true,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "unlock_biometric") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: true,
          biometric_available: true,
          biometric_enrolled: true,
        });
        return status;
      }
      if (cmd === "get_platform_info") return "linux";
      return status;
    });
    await security.handleSecurityToggle(setStatus, "unlock");
    expect(setStatus).toHaveBeenCalledWith("Credentials unlocked.");

    status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: false,
      biometric_enrolled: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "unlock_security") throw new Error("bad");
      if (cmd === "get_platform_info") return "linux";
      return status;
    });
    const unlocking = security.handleSecurityToggle(setStatus, "unlock");
    await answerLockView("wrong");
    await vi.waitFor(() => {
      expect(document.getElementById("lock-view-error")?.hidden).toBe(false);
    });
    await answerLockView(null);
    await expect(unlocking).resolves.toBe(false);

    status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: true,
      biometric_available: false,
      biometric_enrolled: false,
    });
    mockShowConfirm.mockResolvedValueOnce(false);
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      return status;
    });
    await security.handleSecurityToggle(setStatus, "disable");

    mockShowConfirm.mockResolvedValueOnce(true);
    mockShowPrompt.mockResolvedValueOnce(null);
    await security.handleSecurityToggle(setStatus, "disable");

    status = makeStatus({
      initialized: true,
      encryption_enabled: false,
      unlocked: true,
      biometric_available: false,
      biometric_enrolled: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      return status;
    });
    mockShowPrompt.mockResolvedValueOnce(null);
    await security.handleSecurityToggle(setStatus, "setup");

    mockShowPrompt.mockResolvedValueOnce(null);
    await security.handleSecurityChangePassword(setStatus);

    mockShowPrompt
      .mockResolvedValueOnce("old-pass")
      .mockResolvedValueOnce(null);
    await security.handleSecurityChangePassword(setStatus);

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "change_security_password") throw new Error("update failed");
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "linux";
      return status;
    });
    mockShowPrompt
      .mockResolvedValueOnce("old-pass")
      .mockResolvedValueOnce("new-password")
      .mockResolvedValueOnce("new-password");
    await security.handleSecurityChangePassword(setStatus);
    expect(mockShowAlert).toHaveBeenCalledWith(
      "Error",
      expect.stringContaining("Could not change the password"),
    );

    document.getElementById("security-lock-timeout")?.remove();
    await expect(security.handleLockTimeoutChange()).resolves.toBeUndefined();
  });

  it("covers windows focus wait via immediate focus, focus event, and visibility event", async () => {
    vi.useFakeTimers();
    const security = await import("../security.ts");
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });

    let focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    let status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: true,
      biometric_enrolled: true,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "windows";
      if (cmd === "unlock_biometric") {
        status = makeStatus({
          initialized: true,
          encryption_enabled: true,
          unlocked: true,
          biometric_available: true,
          biometric_enrolled: true,
        });
        return status;
      }
      return status;
    });
    const immediatePromise = security.ensureSecurityReady();
    await vi.advanceTimersByTimeAsync(1100);
    await expect(immediatePromise).resolves.toBe(true);

    focused = false;
    status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: true,
      biometric_enrolled: true,
    });
    const focusPromise = security.ensureSecurityReady();
    focused = true;
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(1100);
    await expect(focusPromise).resolves.toBe(true);

    focused = false;
    status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: true,
      biometric_enrolled: true,
    });
    const visibilityPromise = security.ensureSecurityReady();
    focused = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(1100);
    await expect(visibilityPromise).resolves.toBe(true);

    vi.useRealTimers();
  });

  it("covers security UI/handler paths when optional controls are missing", async () => {
    document.body.innerHTML = `
      <div id="security-status-text"></div>
      <button id="security-setup-btn" hidden>Set up encryption</button>
      <button id="security-change-password" style="display:none"></button>
      <div id="security-warning" style="display:none"></div>
    `;
    let status = makeStatus({
      initialized: false,
      encryption_enabled: false,
      unlocked: false,
    });
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "linux";
      return status;
    });

    const security = await import("../security.ts");
    await security.refreshSecuritySettingsUI();

    status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: true,
      biometric_available: true,
      biometric_enrolled: true,
    });
    await security.refreshSecuritySettingsUI();

    status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: true,
      biometric_enrolled: true,
    });
    await security.refreshSecuritySettingsUI();

    status = makeStatus({
      initialized: true,
      encryption_enabled: false,
      unlocked: true,
    });
    await security.refreshSecuritySettingsUI();

    document.getElementById("security-setup-btn")?.remove();
    mockInvoke.mockRejectedValueOnce(new Error("status boom"));
    await security.handleSecurityToggle(vi.fn(), "setup");

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") {
        return makeStatus({
          initialized: true,
          encryption_enabled: false,
          unlocked: true,
        });
      }
      if (cmd === "get_platform_info") return "linux";
      return status;
    });
    mockShowPrompt.mockResolvedValueOnce(null);
    await security.handleSecurityToggle(vi.fn(), "setup");

    document.getElementById("biometric-toggle")?.remove();
    await security.handleBiometricToggle(vi.fn());
  });

  it("covers credential-removed and error-code biometric fallback messages", async () => {
    const security = await import("../security.ts");
    let status = makeStatus({
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      biometric_available: true,
      biometric_enrolled: true,
    });

    const noticeText = () =>
      document.getElementById("lock-view-notice")?.textContent ?? "";

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "linux";
      if (cmd === "unlock_biometric") {
        throw new Error("The credential was removed from the system");
      }
      return status;
    });
    const removed = security.ensureSecurityReady();
    await vi.waitFor(() => {
      expect(noticeText()).toContain("credential was removed");
    });
    await answerLockView(null);
    await expect(removed).resolves.toBe(false);

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "linux";
      if (cmd === "unlock_biometric") {
        throw new Error("Biometric transport error 0x8010000A");
      }
      return status;
    });
    const code = security.ensureSecurityReady();
    await vi.waitFor(() => {
      expect(noticeText()).toContain("0x8010000A");
    });
    await answerLockView(null);
    await expect(code).resolves.toBe(false);

    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "get_security_status") return status;
      if (cmd === "get_platform_info") return "linux";
      if (cmd === "unlock_biometric") {
        throw new Error(
          "A one-time password unlock is required to upgrade encrypted storage after updating S3 Sidekick.",
        );
      }
      return status;
    });
    const upgrade = security.ensureSecurityReady();
    await vi.waitFor(() => {
      expect(noticeText()).toContain("one-time password unlock");
    });
    await answerLockView(null);
    await expect(upgrade).resolves.toBe(false);
  });
});
