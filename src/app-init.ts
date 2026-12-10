import { invoke } from "./ipc.ts";
import { getVersion } from "@tauri-apps/api/app";
import { state, dom } from "./state.ts";
import {
  loadSettings,
  incrementLaunchCount,
  markSupportPromptDismissed,
  isSupportPromptDismissed,
} from "./settings.ts";
import {
  loadConnection,
  setConnectionAccessLocked,
  getConnectionLoadError,
} from "./connection.ts";
import {
  getBookmarkLoadError,
  loadBookmarks,
  setBookmarkChangeHandler,
} from "./bookmarks.ts";
import { initUpdater, autoCheckUpdates } from "./updater.ts";
import { logActivity } from "./activity-log.ts";
import {
  ensureSecurityReady,
  SECURITY_LOCKED_EVENT,
  startAutoLockWatcher,
} from "./security.ts";
import { showAlert, isDialogActive } from "./dialogs.ts";
import { isPaletteOpen } from "./command-palette.ts";
import {
  shouldShowSetupWizard,
  showSetupWizard,
  markSetupComplete,
} from "./setup-wizard.ts";
import { setStatus } from "./app-status.ts";
import {
  applyPlatformClass,
  updateShortcutChips,
  getActiveModalOverlay,
} from "./app-layout.ts";
import {
  setConnectionInputs,
  loadSftpSavedConnectionIntoForm,
  refreshBookmarkBar,
  setConnectionUI,
  setSavedConnectionsLocked,
  setUnlockSavedConnectionsHandler,
  setLockNowHandler,
  cancelPendingConnect,
  cancelPendingTestConnection,
  isSavedConnectionsLocked,
} from "./app-connection.ts";
import {
  clearSessionAfterAutoLock,
  runManualLockNow,
  wireEvents,
} from "./app-events.ts";
import {
  autoLockActivityTransferCount,
  prepareTransferRecovery,
  recoverPendingTransfers,
} from "./transfers.ts";
import { initializeIcons } from "./icons.ts";
import { wireTitlebar } from "./titlebar.ts";
import { initTabs } from "./app-tabs.ts";
import { showToast } from "./toast.ts";
import {
  enableWindowSizePersistence,
  restoreWindowSize,
} from "./window-size.ts";

async function checkSupportPrompt(retry = false): Promise<void> {
  try {
    if (isSupportPromptDismissed()) return;
    if (!retry) {
      const count = await incrementLaunchCount();
      if (count < 2) return;
    }

    setTimeout(() => {
      // A locked vault is a lock-time surface: the prompt waits for unlock.
      if (
        isDialogActive() ||
        getActiveModalOverlay() ||
        isPaletteOpen() ||
        isSavedConnectionsLocked()
      ) {
        setTimeout(() => void checkSupportPrompt(true), 2000);
        return;
      }
      const overlay = document.getElementById("support-overlay");
      const dismissButton = document.getElementById(
        "support-no",
      ) as HTMLButtonElement | null;
      const confirmButton = document.getElementById(
        "support-yes",
      ) as HTMLButtonElement | null;
      if (!overlay || !dismissButton || !confirmButton) return;

      const persistDismissal = () => {
        void markSupportPromptDismissed().catch((err) => {
          console.warn("Failed to persist support prompt dismissal:", err);
          logActivity("Failed to save support prompt preference.", "warning");
        });
      };

      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        overlay.setAttribute("hidden", "");
        document.removeEventListener("keydown", onEsc, true);
        window.removeEventListener(SECURITY_LOCKED_EVENT, onVaultLocked);
        overlay.removeEventListener("click", onOverlayClick);
        dismissButton.removeEventListener("click", onDismiss);
        confirmButton.removeEventListener("click", onConfirm);
      };

      // Dismissed without persisting: a lock is not the user's answer.
      const onVaultLocked = () => close();

      const onDismiss = () => {
        close();
        persistDismissal();
      };

      const onConfirm = () => {
        close();
        persistDismissal();
        void invoke("open_external_url", {
          url: "https://rosie.run/support",
        }).catch((err) =>
          logActivity(`Failed to open support page: ${String(err)}`, "warning"),
        );
      };

      const onOverlayClick = (event: MouseEvent) => {
        if (event.target === overlay) {
          onDismiss();
        }
      };

      const onEsc = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      };

      overlay.removeAttribute("hidden");
      dismissButton.focus();
      dismissButton.addEventListener("click", onDismiss);
      confirmButton.addEventListener("click", onConfirm);
      overlay.addEventListener("click", onOverlayClick);
      document.addEventListener("keydown", onEsc, true);
      window.addEventListener(SECURITY_LOCKED_EVENT, onVaultLocked);
    }, 1500);
  } catch (err) {
    console.warn("Support prompt unavailable:", err);
    logActivity("Support prompt unavailable this launch.", "warning");
  }
}

async function recoverTransfersAfterSecurityReady(): Promise<void> {
  try {
    await recoverPendingTransfers();
  } catch (err) {
    console.error("Pending transfer recovery failed:", err);
    logActivity(
      `Pending transfer recovery deferred: ${String(err)}`,
      "warning",
    );
  }
}

// Update checks are deferrable: run them when the browser is idle (with a
// timeout fallback) instead of blocking startup behind network IO.
function scheduleAutoCheckUpdates(): void {
  const run = (): void => {
    void autoCheckUpdates();
  };
  const idle = (
    window as unknown as {
      requestIdleCallback?: (
        cb: () => void,
        opts?: { timeout: number },
      ) => void;
    }
  ).requestIdleCallback;
  if (typeof idle === "function") {
    idle.call(window, run, { timeout: 5000 });
  } else {
    window.setTimeout(run, 1500);
  }
}

/** True while secure storage was not unlocked at startup and no unlock has happened since. */
let startupLocked = false;

const SAVED_CONNECTIONS_LOCKED_MESSAGE =
  "Secure storage is locked. Saved connections are unavailable until you unlock them.";

function lockSavedConnectionsAtStartup(): void {
  startupLocked = true;
  cancelPendingConnect();
  cancelPendingTestConnection();
  setConnectionAccessLocked(true);
  setSavedConnectionsLocked(true);
  refreshBookmarkBar();
  setStatus(SAVED_CONNECTIONS_LOCKED_MESSAGE);
  logActivity(SAVED_CONNECTIONS_LOCKED_MESSAGE, "warning");
}

/**
 * Unlock secure storage and load saved connections. Shared by the Unlock
 * button in the saved-connections list and the auto-lock watcher.
 */
async function unlockSavedConnections(): Promise<boolean> {
  if (!(await ensureSecurityReady())) {
    setStatus(
      "Secure storage is still locked. Saved connections stay unavailable.",
      5000,
    );
    return false;
  }
  const wasStartupLocked = startupLocked;
  startupLocked = false;
  setConnectionAccessLocked(false);
  setSavedConnectionsLocked(false);
  if (wasStartupLocked) {
    await recoverTransfersAfterSecurityReady();
  }
  await Promise.all([loadBookmarksIntoBar(), loadSavedConnectionIntoInputs()]);
  return true;
}

function startAutoLock(): void {
  startAutoLockWatcher(
    async () => {
      const retired = await clearSessionAfterAutoLock();
      if (!retired) {
        setStatus(
          "Encrypted storage is locked. Waiting to close the S3 session.",
        );
        return false;
      }
      setStatus("Encrypted storage locked after inactivity.");
      logActivity("Encrypted storage locked after inactivity.", "info");
      await unlockSavedConnections();
      return true;
    },
    // Saved connections still unlocked in memory need cleanup even when the
    // watcher has no session and never saw the unlock.
    () => !isSavedConnectionsLocked(),
    // Transfers parked on a user prompt do not hold the vault open (M-21).
    () => autoLockActivityTransferCount(),
  );
}

async function loadBookmarksIntoBar(): Promise<void> {
  try {
    await loadBookmarks();
    setBookmarkChangeHandler(refreshBookmarkBar);
    refreshBookmarkBar();
    const loadError = getBookmarkLoadError();
    if (loadError) {
      const message = `Saved bookmarks could not be loaded (${loadError}) Bookmark changes and export are disabled so the stored copy is not overwritten.`;
      logActivity(message, "warning");
      setStatus(message, 10000);
      showToast(message, { type: "warning", duration: 10000 });
    }
  } catch (err) {
    console.warn("Failed to load bookmarks:", err);
    logActivity("Failed to load bookmarks.", "warning");
  }
}

async function loadSavedConnectionIntoInputs(): Promise<void> {
  try {
    const saved = await loadConnection();
    if (saved) {
      // An SFTP record never goes through the S3 input setter.
      if (saved.protocol === "sftp") {
        loadSftpSavedConnectionIntoForm(saved);
      } else {
        setConnectionInputs(
          saved.endpoint,
          saved.region,
          saved.access_key,
          saved.secret_key,
          saved.session_token ?? "",
        );
      }
      return;
    }
    const loadError = getConnectionLoadError();
    if (loadError) {
      const message = `Saved connection could not be loaded (${loadError}) Enter credentials to connect.`;
      logActivity(message, "warning");
      setStatus(message, 10000);
    }
  } catch (err) {
    setStatus(`Failed to load saved connection: ${String(err)}`);
    logActivity(`Failed to load saved connection: ${String(err)}`, "error");
  }
}

export async function init(): Promise<void> {
  initializeIcons();
  setUnlockSavedConnectionsHandler(unlockSavedConnections);
  setLockNowHandler(runManualLockNow);
  setConnectionUI(false);

  try {
    state.platformName = await invoke<string>("get_platform_info");
  } catch (err) {
    state.platformName = "";
    console.warn("Platform detection unavailable:", err);
    logActivity(
      "Platform-specific window styling and shortcut labels are unavailable this launch.",
      "warning",
    );
  }
  applyPlatformClass();
  prepareTransferRecovery();
  wireEvents();
  initTabs();
  wireTitlebar();

  // Independent of settings IO below: start early so it settles in parallel.
  // Failures only affect the label, never startup.
  const versionPromise = getVersion().then(
    (version) => {
      dom.versionLabel.textContent = `v${version}`;
    },
    (err) => {
      console.warn("Version label unavailable:", err);
    },
  );

  let settingsValid = true;
  try {
    settingsValid = await loadSettings();
    if (settingsValid) {
      void restoreWindowSize();
    } else {
      enableWindowSizePersistence();
    }
  } catch (err) {
    enableWindowSizePersistence();
    setStatus(`Failed to load settings: ${String(err)}`);
  }

  if (!settingsValid) {
    await showAlert(
      "Settings corrupted",
      "The settings file could not be read (it may be from an incompatible version). Settings will be reset to defaults. Your saved connections and last-used connection are unaffected.",
    );
    try {
      await invoke("save_settings", { json: "{}" });
    } catch {
      /* best effort */
    }
    try {
      await invoke("relaunch_app");
    } catch {
      window.location.assign(window.location.href);
    }
    return;
  }

  if (shouldShowSetupWizard()) {
    const result = await showSetupWizard();
    if (result) {
      state.currentSettings.theme = result.theme;
      state.currentSettings.autoCheckUpdates = result.autoCheckUpdates;
      state.currentSettings.updateChannel = result.updateChannel;
      await markSetupComplete();
    }

    try {
      await loadSettings();
      void restoreWindowSize();
    } catch (err) {
      enableWindowSizePersistence();
      setStatus(`Failed to load settings: ${String(err)}`);
      logActivity(`Failed to load settings: ${String(err)}`, "error");
    }

    const wizardSecurityReady = await ensureSecurityReady();
    if (!wizardSecurityReady) {
      lockSavedConnectionsAtStartup();
    } else {
      await recoverTransfersAfterSecurityReady();
    }

    updateShortcutChips();
    await versionPromise;

    if (wizardSecurityReady) {
      await loadBookmarksIntoBar();
      await loadSavedConnectionIntoInputs();
    }

    await initUpdater();
    scheduleAutoCheckUpdates();
    startAutoLock();
    return;
  }

  const securityReady = await ensureSecurityReady();
  if (!securityReady) {
    lockSavedConnectionsAtStartup();
  } else {
    await recoverTransfersAfterSecurityReady();
  }

  void checkSupportPrompt();

  updateShortcutChips();
  await versionPromise;

  if (securityReady) {
    // Bookmarks and the saved connection are independent: load concurrently.
    await Promise.all([
      loadBookmarksIntoBar(),
      loadSavedConnectionIntoInputs(),
    ]);
  }

  await initUpdater();
  scheduleAutoCheckUpdates();
  startAutoLock();
}
