import { isBrowserActive, state } from "./state.ts";
import { selectionCount } from "./app-selection.ts";
import { isEditableElement } from "./utils.ts";
import { hideContextMenu, isContextMenuOpen } from "./context-menu.ts";
import { isDialogActive, showContentDialog } from "./dialogs.ts";
import {
  shortcutGroups,
  shortcutKeyChips,
  type ShortcutEntry,
} from "./shortcut-catalog.ts";
import { closePreview } from "./preview.ts";
import { requestCloseInfoPanel } from "./info-panel.ts";
import { closeLicensesModal } from "./licenses.ts";
import { closeDrawer, isDrawerOpen } from "./bottom-drawer.ts";
import { closeSettingsModal } from "./settings.ts";
import { closeCopyMoveDialog } from "./app-copy-move.ts";
import { openPalette, closePalette, isPaletteOpen } from "./command-palette.ts";
import {
  navigateUp,
  navigateBack,
  navigateForward,
  handleSelectAll,
  clearSelection,
  enterLocationEditMode,
} from "./browser.ts";
import {
  isInspectorOpen,
  requestCloseInspector,
  toggleInspector,
} from "./inspector.ts";

export interface KeyboardHandlers {
  setSidebarOpen: (open: boolean) => void;
  handleDelete: () => Promise<void>;
  handleRefresh: () => Promise<void>;
  handleRename: () => Promise<void>;
  handleUploadButton: () => Promise<void>;
  handleUploadFolderButton: () => Promise<void>;
  handleCreateFolder: () => Promise<void>;
}

export interface TabCommandHandlers {
  newTab: () => void;
  closeTab: () => void;
  nextTab: () => void;
  previousTab: () => void;
}

let tabCommandHandlers: TabCommandHandlers | null = null;

/** Registered by the tab controller; tab shortcuts and palette entries route here. */
export function setTabCommandHandlers(handlers: TabCommandHandlers): void {
  tabCommandHandlers = handlers;
}

/** Run one tab command. A no-op until the tab controller registers its handlers. */
export function runTabCommand(command: keyof TabCommandHandlers): void {
  tabCommandHandlers?.[command]();
}

/** Show the shortcut list, labelled for the current platform. */
export function openKeyboardShortcuts(): Promise<void> {
  return showContentDialog(
    "Keyboard shortcuts",
    buildShortcutList(state.platformName),
    { okLabel: "Close" },
  );
}

/** One heading per group, one row per shortcut, and a chip per key. */
function buildShortcutList(platformName: string): HTMLElement {
  const isMac = platformName === "macos";
  const root = document.createElement("div");
  root.className = "shortcut-list";
  for (const group of shortcutGroups(platformName)) {
    const section = document.createElement("div");
    section.className = "shortcut-group";
    const heading = document.createElement("h3");
    heading.className = "shortcut-group__title";
    heading.textContent = group.title;
    const rows = document.createElement("ul");
    rows.className = "shortcut-group__rows";
    for (const entry of group.entries) {
      rows.appendChild(buildShortcutRow(entry, isMac));
    }
    section.append(heading, rows);
    root.appendChild(section);
  }
  return root;
}

function buildShortcutRow(entry: ShortcutEntry, isMac: boolean): HTMLElement {
  const row = document.createElement("li");
  row.className = "shortcut-row";
  const action = document.createElement("span");
  action.className = "shortcut-row__action";
  action.textContent = entry.action;
  const keys = document.createElement("span");
  keys.className = "shortcut-row__keys";
  const combos = isMac ? entry.macos : entry.other;
  combos.forEach((combo, index) => {
    if (index > 0) {
      const or = document.createElement("span");
      or.className = "shortcut-row__or";
      or.textContent = "or";
      keys.appendChild(or);
    }
    const chord = document.createElement("span");
    chord.className = "shortcut-combo";
    for (const key of shortcutKeyChips(combo)) {
      const chip = document.createElement("kbd");
      chip.className = "shortcut-key";
      chip.textContent = key;
      chord.appendChild(chip);
    }
    keys.appendChild(chord);
  });
  row.append(action, keys);
  return row;
}

export function hasAccelModifier(e: MouseEvent | KeyboardEvent): boolean {
  if (state.platformName === "macos") {
    return e.metaKey && !e.ctrlKey;
  }
  return e.ctrlKey;
}

function isModalLayerActive(): boolean {
  const overlays = document.querySelectorAll<HTMLElement>(
    ".modal-overlay.active, .dialog-overlay.active",
  );
  return overlays.length > 0;
}

function isSupportOverlayVisible(): boolean {
  const overlay = document.getElementById("support-overlay");
  return !!overlay && !overlay.hasAttribute("hidden");
}

function isSetupWizardVisible(): boolean {
  const overlay = document.getElementById("setup-wizard-overlay");
  return !!overlay && !overlay.hasAttribute("hidden");
}

/** Map a chord to a tab command: Accel+T, Accel+W, Ctrl+Tab and Ctrl+Shift+Tab. */
function tabCommandForChord(
  e: KeyboardEvent,
  key: string,
): keyof TabCommandHandlers | null {
  if (e.key === "Tab" && e.ctrlKey && !e.metaKey && !e.altKey) {
    return e.shiftKey ? "previousTab" : "nextTab";
  }
  if (!hasAccelModifier(e) || e.altKey || e.shiftKey) return null;
  // On macOS the native app menu owns Cmd+T and Cmd+W and emits
  // menu-tab-command. Handling them here too would run each command twice.
  if (state.platformName === "macos") return null;
  if (key === "t") return "newTab";
  if (key === "w") return "closeTab";
  return null;
}

function isLockViewVisible(): boolean {
  const view = document.getElementById("lock-view");
  return !!view && !view.hasAttribute("hidden");
}

/** A modal layer, the support prompt, the setup wizard or the lock view owns the keyboard. */
function modalLayerOpen(): boolean {
  return (
    isModalLayerActive() ||
    isSupportOverlayVisible() ||
    isSetupWizardVisible() ||
    isLockViewVisible()
  );
}

/**
 * True when the key handler would return before reaching the tab chords: a
 * context menu, the command palette, a modal layer, the setup wizard or the
 * lock view. The native menu's tab commands (macOS) use the same gate.
 */
export function tabCommandsBlocked(): boolean {
  return isContextMenuOpen() || isPaletteOpen() || modalLayerOpen();
}

export function wireKeyboardShortcuts(handlers: KeyboardHandlers): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    // A more specific layer (for example a dialog or context menu) may have
    // already consumed this key while listening in capture/target phase.
    if (e.defaultPrevented) return;

    if (e.key === "Escape") {
      // The Setup Wizard owns Escape while it is up; lower layers must not act.
      if (isSetupWizardVisible()) return;

      if (hideContextMenu()) {
        e.preventDefault();
        return;
      }

      if (isPaletteOpen()) {
        e.preventDefault();
        closePalette();
        return;
      }

      if (isSupportOverlayVisible()) {
        e.preventDefault();
        const dismiss = document.getElementById(
          "support-no",
        ) as HTMLButtonElement | null;
        dismiss?.click();
        return;
      }

      if (isDialogActive()) return;

      const previewOverlay = document.getElementById("preview-overlay");
      if (previewOverlay?.classList.contains("active")) {
        e.preventDefault();
        closePreview();
        return;
      }

      const infoOverlay = document.getElementById("info-overlay");
      if (infoOverlay?.classList.contains("active")) {
        e.preventDefault();
        void requestCloseInfoPanel();
        return;
      }

      const copyMoveOverlay = document.getElementById("copy-move-overlay");
      if (copyMoveOverlay?.classList.contains("active")) {
        e.preventDefault();
        // Cancel through the dialog's own close path so an in-flight
        // destination check cannot reopen or act on a dismissed dialog.
        closeCopyMoveDialog();
        return;
      }

      const licensesOverlay = document.getElementById("licenses-overlay");
      if (licensesOverlay?.classList.contains("active")) {
        e.preventDefault();
        closeLicensesModal();
        return;
      }

      const settingsOverlay = document.getElementById("settings-overlay");
      if (settingsOverlay?.classList.contains("active")) {
        e.preventDefault();
        void closeSettingsModal(false);
        return;
      }

      if (isDrawerOpen()) {
        e.preventDefault();
        closeDrawer();
        return;
      }

      const layout = document.getElementById("main-layout");
      if (layout?.classList.contains("main-layout--sidebar-open")) {
        e.preventDefault();
        handlers.setSidebarOpen(false);
        return;
      }

      if (isInspectorOpen()) {
        // Escape dismisses the docked inspector as a whole, including any
        // preview it is showing. Closing only the preview would leave the
        // panel open with no keyboard-visible way to dismiss it.
        e.preventDefault();
        void requestCloseInspector();
        return;
      }

      // Clearing the object selection is the last layer: it runs only when no
      // layer above consumed the press, and never while a field has focus.
      if (selectionCount() > 0 && !isEditableElement(document.activeElement)) {
        e.preventDefault();
        clearSelection();
        return;
      }
    }

    // The context menu owns the keyboard while open (its own handler covers
    // arrows, Tab and Escape). Global shortcuts would otherwise act on a
    // changed selection while stale menu actions stay clickable.
    if (isContextMenuOpen()) return;

    const inInput = isEditableElement(document.activeElement);
    const modalOpen = modalLayerOpen();
    const accel = hasAccelModifier(e);
    const key = e.key.toLowerCase();

    if (isPaletteOpen()) {
      if (accel && key === "k") {
        e.preventDefault();
        closePalette();
      }
      return;
    }

    // macOS keyboards have no Delete key, so Command+Backspace (Finder's
    // delete chord) acts as Delete when a selection exists. Plain Backspace
    // always means "go up", even with rows selected.
    const macDeleteChord =
      state.platformName === "macos" && e.key === "Backspace" && e.metaKey;
    if ((e.key === "Delete" || macDeleteChord) && selectionCount() > 0) {
      if (inInput || modalOpen || !isBrowserActive()) return;
      e.preventDefault();
      // Deleting from a listing that is still loading would act on a stale
      // selection, so the key is consumed but does nothing.
      const listingLoading =
        document.getElementById("object-panel")?.getAttribute("aria-busy") ===
        "true";
      if (!listingLoading) void handlers.handleDelete();
      return;
    }

    if (e.key === "F5" || (accel && key === "r")) {
      e.preventDefault();
      if (modalOpen || !isBrowserActive()) return;
      void handlers.handleRefresh();
      return;
    }

    if (modalOpen) return;

    // Tab chords work from the connect screen (a new tab opens there), so they
    // are not gated on a live session. The modal layers and the lock view
    // (shown while locked) returned above.
    const tabCommand = tabCommandForChord(e, key);
    if (tabCommand) {
      e.preventDefault();
      runTabCommand(tabCommand);
      return;
    }

    if (!inInput && isBrowserActive()) {
      if (e.key === "F2" && selectionCount() === 1) {
        e.preventDefault();
        void handlers.handleRename();
      }

      // Command+Backspace is Finder's delete shortcut; with nothing selected it
      // should not silently change folders.
      const backspaceGoesUp = e.key === "Backspace" && !macDeleteChord;
      if (backspaceGoesUp || (e.altKey && e.key === "ArrowUp")) {
        e.preventDefault();
        void navigateUp();
      }

      if (e.altKey && e.key === "ArrowLeft") {
        e.preventDefault();
        void navigateBack();
      }

      if (e.altKey && e.key === "ArrowRight") {
        e.preventDefault();
        void navigateForward();
      }
    }

    // Ctrl+L / Cmd+L opens the location editor (Ctrl also works on macOS, where
    // the browser convention is Cmd+L; both are accepted).
    if (key === "l" && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
      if (!isBrowserActive()) return;
      e.preventDefault();
      enterLocationEditMode();
      return;
    }

    // Ctrl+/ and Cmd+/ open the shortcut list. Like Ctrl+L, either modifier
    // is accepted on every platform. Modal layers returned above; an editable
    // field keeps the key, so typing never opens the list.
    if (
      key === "/" &&
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      !e.shiftKey &&
      !inInput
    ) {
      e.preventDefault();
      void openKeyboardShortcuts();
      return;
    }

    if (accel) {
      if (key === "k") {
        e.preventDefault();
        if (isPaletteOpen()) closePalette();
        else openPalette();
        return;
      }

      if (key === "a" && !inInput && isBrowserActive()) {
        e.preventDefault();
        handleSelectAll(true);
      }

      if (key === "u" && !inInput && isBrowserActive()) {
        e.preventDefault();
        if (e.shiftKey) {
          void handlers.handleUploadFolderButton();
        } else {
          void handlers.handleUploadButton();
        }
      }

      if (key === "n" && !inInput && isBrowserActive()) {
        e.preventDefault();
        void handlers.handleCreateFolder();
      }

      if (key === "i" && e.shiftKey && !inInput && isBrowserActive()) {
        e.preventDefault();
        toggleInspector();
        return;
      }

      if (key === "f") {
        e.preventDefault();
        const targetId = isBrowserActive()
          ? "filter-input"
          : "conn-saved-filter";
        const filterEl = document.getElementById(
          targetId,
        ) as HTMLInputElement | null;
        if (filterEl && !filterEl.hidden) {
          filterEl.focus();
          filterEl.select();
        }
      }
    }
  };

  document.addEventListener("keydown", onKeyDown);
  return () => document.removeEventListener("keydown", onKeyDown);
}
