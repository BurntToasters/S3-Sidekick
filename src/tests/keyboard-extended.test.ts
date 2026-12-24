import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockHideContextMenu = vi.fn();
const mockIsDialogActive = vi.fn();
const mockClosePreview = vi.fn();
const mockCloseInfoPanel = vi.fn();
const mockRequestCloseInfoPanel = vi.fn(async () => {
  mockCloseInfoPanel();
  return true;
});
const mockCloseLicensesModal = vi.fn();
const mockCloseDrawer = vi.fn();
const mockIsDrawerOpen = vi.fn();
const mockCloseSettingsModal = vi.fn<(...args: unknown[]) => Promise<void>>();
const mockOpenPalette = vi.fn();
const mockClosePalette = vi.fn();
const mockIsPaletteOpen = vi.fn();
const mockNavigateUp = vi.fn<() => Promise<void>>();
const mockNavigateBack = vi.fn<() => Promise<void>>();
const mockNavigateForward = vi.fn<() => Promise<void>>();
const mockGetSelectableKeys = vi.fn();
const mockHandleSelectAll = vi.fn();
const mockUpdateSelectionUI = vi.fn();
const mockClearSelection = vi.fn();

vi.mock("../context-menu.ts", () => ({
  hideContextMenu: mockHideContextMenu,
  isContextMenuOpen: () => false,
}));

const mockShowContentDialog = vi.fn<
  (title: string, body: HTMLElement) => Promise<void>
>(async () => {});

vi.mock("../dialogs.ts", () => ({
  isDialogActive: mockIsDialogActive,
  showContentDialog: mockShowContentDialog,
}));

vi.mock("../preview.ts", () => ({
  closePreview: mockClosePreview,
}));

vi.mock("../info-panel.ts", () => ({
  invalidateInfoPanelCaches: vi.fn(),
  INFO_PANEL_CLOSED_EVENT: "s3-sidekick:info-panel-closed",
  closeInfoPanel: mockCloseInfoPanel,
  requestCloseInfoPanel: mockRequestCloseInfoPanel,
  // Reporting the panel as already showing the selection skips the
  // discard guard, so these keyboard tests see no unsaved-edit prompt.
  infoPanelShowsEntries: vi.fn(() => true),
  hasUnsavedInfoChanges: vi.fn(() => false),
  confirmDiscardInfoProperties: vi.fn(async () => true),
  getInfoPanelEntries: vi.fn(() => []),
}));

vi.mock("../licenses.ts", () => ({
  closeLicensesModal: mockCloseLicensesModal,
}));

vi.mock("../bottom-drawer.ts", () => ({
  closeDrawer: mockCloseDrawer,
  isDrawerOpen: mockIsDrawerOpen,
}));

vi.mock("../settings.ts", () => ({
  closeSettingsModal: mockCloseSettingsModal,
}));

vi.mock("../command-palette.ts", () => ({
  openPalette: mockOpenPalette,
  closePalette: mockClosePalette,
  isPaletteOpen: mockIsPaletteOpen,
}));

const mockCloseCopyMoveDialog = vi.fn();

vi.mock("../app-copy-move.ts", () => ({
  closeCopyMoveDialog: mockCloseCopyMoveDialog,
}));

vi.mock("../browser.ts", () => ({
  navigateUp: mockNavigateUp,
  navigateBack: mockNavigateBack,
  navigateForward: mockNavigateForward,
  getSelectableEntries: mockGetSelectableKeys,
  selectedObjectRevisions: vi.fn(() => []),
  handleSelectAll: mockHandleSelectAll,
  updateSelectionUI: mockUpdateSelectionUI,
  clearSelection: mockClearSelection,
}));

function renderFixture(): void {
  document.body.innerHTML = `
    <div id="main-layout"></div>
    <div id="preview-overlay"></div>
    <div id="info-overlay"></div>
    <div id="licenses-overlay"></div>
    <div id="settings-overlay"></div>
    <div id="setup-wizard-overlay" hidden></div>
    <div id="support-overlay" hidden>
      <button id="support-no" type="button">Dismiss</button>
    </div>
    <input id="filter-input" />
  `;
}

function createHandlers() {
  return {
    setSidebarOpen: vi.fn(),
    handleDelete: vi.fn(async () => {}),
    handleRefresh: vi.fn(async () => {}),
    handleRename: vi.fn(async () => {}),
    handleUploadButton: vi.fn(async () => {}),
    handleUploadFolderButton: vi.fn(async () => {}),
    handleCreateFolder: vi.fn(async () => {}),
  };
}

describe("macOS delete keys and modal Escape routing", () => {
  // Detach every listener this block registers, so earlier suites in this file
  // (which keep theirs attached) cannot inflate shared mock counts.
  const unwires: Array<() => void> = [];
  afterEach(() => {
    for (const unwire of unwires.splice(0)) unwire();
  });

  beforeEach(async () => {
    vi.resetModules();
    mockHideContextMenu.mockReset();
    mockIsDialogActive.mockReset();
    mockIsDialogActive.mockReturnValue(false);
    mockIsDrawerOpen.mockReset();
    mockIsDrawerOpen.mockReturnValue(false);
    mockIsPaletteOpen.mockReset();
    mockIsPaletteOpen.mockReturnValue(false);
    mockNavigateUp.mockReset();
    mockNavigateUp.mockResolvedValue(undefined);
    mockCloseCopyMoveDialog.mockReset();
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.browserVisible = true;
    state.platformName = "windows";
    state.selectedKeys.clear();
  });

  it("routes Escape on the copy/move dialog through its cancel path", async () => {
    document.body.innerHTML += `<div id="copy-move-overlay" class="modal-overlay active"></div>`;
    const keyboard = await import("../keyboard.ts");
    unwires.push(keyboard.wireKeyboardShortcuts(createHandlers()));

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(mockCloseCopyMoveDialog).toHaveBeenCalledTimes(1);
    expect(
      document
        .getElementById("copy-move-overlay")
        ?.classList.contains("active"),
    ).toBe(true);
  });

  it("on macOS, plain Backspace goes up a folder even with a selection", async () => {
    const { state } = await import("../state.ts");
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    state.platformName = "macos";
    state.selectedKeys.add("one.txt");
    unwires.push(keyboard.wireKeyboardShortcuts(handlers));

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", cancelable: true }),
    );
    expect(handlers.handleDelete).not.toHaveBeenCalled();
    expect(mockNavigateUp).toHaveBeenCalledTimes(1);
  });

  it("on macOS, Command+Backspace deletes the selection", async () => {
    const { state } = await import("../state.ts");
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    state.platformName = "macos";
    state.selectedKeys.add("one.txt");
    unwires.push(keyboard.wireKeyboardShortcuts(handlers));

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", metaKey: true }),
    );
    expect(handlers.handleDelete).toHaveBeenCalledTimes(1);
    expect(mockNavigateUp).not.toHaveBeenCalled();
  });

  it("on macOS, Backspace with no selection still goes up a folder", async () => {
    const { state } = await import("../state.ts");
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    state.platformName = "macos";
    unwires.push(keyboard.wireKeyboardShortcuts(handlers));

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace" }));
    expect(handlers.handleDelete).not.toHaveBeenCalled();
    expect(mockNavigateUp).toHaveBeenCalledTimes(1);
  });

  it("ignores Delete and Backspace-delete while the listing is loading", async () => {
    const { state } = await import("../state.ts");
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    state.platformName = "macos";
    state.selectedKeys.add("one.txt");
    document.body.innerHTML += `<div id="object-panel" aria-busy="true"></div>`;
    unwires.push(keyboard.wireKeyboardShortcuts(handlers));

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", metaKey: true }),
    );
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" }));
    expect(handlers.handleDelete).not.toHaveBeenCalled();
    expect(mockNavigateUp).not.toHaveBeenCalled();
  });

  it("a focused row checkbox does not block Delete", async () => {
    const { state } = await import("../state.ts");
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    state.selectedKeys.add("one.txt");
    document.body.innerHTML += `<input id="row-checkbox" type="checkbox" />`;
    unwires.push(keyboard.wireKeyboardShortcuts(handlers));

    const checkbox = document.getElementById(
      "row-checkbox",
    ) as HTMLInputElement;
    checkbox.focus();
    checkbox.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Delete",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(handlers.handleDelete).toHaveBeenCalledTimes(1);
  });
});

// Runs before the "extended" suite below: that suite keeps its document
// listeners attached, and they would also fire on these chord presses.
describe("keyboard shortcuts dialog chord", () => {
  const unwires: Array<() => void> = [];
  afterEach(() => {
    for (const unwire of unwires.splice(0)) unwire();
  });

  beforeEach(async () => {
    vi.resetModules();
    mockIsDialogActive.mockReset();
    mockIsDialogActive.mockReturnValue(false);
    mockIsPaletteOpen.mockReset();
    mockIsPaletteOpen.mockReturnValue(false);
    mockShowContentDialog.mockClear();
    renderFixture();
    document.body.insertAdjacentHTML(
      "beforeend",
      `<input id="inline-editor" />`,
    );
    const { state } = await import("../state.ts");
    state.platformName = "windows";
    state.selectedKeys.clear();
  });

  // Failure modes: the list opens as a plain-text alert, its title drifts
  // from the catalog wording, or the rows lose their key chips.
  it("Ctrl+/ opens the shortcut list as a titled content dialog", async () => {
    const keyboard = await import("../keyboard.ts");
    unwires.push(keyboard.wireKeyboardShortcuts(createHandlers()));

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "/",
        ctrlKey: true,
        cancelable: true,
      }),
    );

    expect(mockShowContentDialog).toHaveBeenCalledTimes(1);
    const [title, body] = mockShowContentDialog.mock.calls[0];
    expect(title).toBe("Keyboard shortcuts");
    expect(
      body.querySelectorAll(".shortcut-row").length,
    ).toBeGreaterThanOrEqual(20);
    const chips = Array.from(body.querySelectorAll("kbd")).map(
      (chip) => chip.textContent,
    );
    expect(chips).toContain("Ctrl");
    expect(chips).toContain("K");
    expect(chips).toContain("F5");
  });

  it("Cmd+/ opens the list on macOS, labelled with Command", async () => {
    const { state } = await import("../state.ts");
    state.platformName = "macos";
    const keyboard = await import("../keyboard.ts");
    unwires.push(keyboard.wireKeyboardShortcuts(createHandlers()));

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "/", metaKey: true }),
    );

    expect(mockShowContentDialog).toHaveBeenCalledTimes(1);
    const body = mockShowContentDialog.mock.calls[0][1];
    const chips = Array.from(body.querySelectorAll("kbd")).map(
      (chip) => chip.textContent,
    );
    expect(chips).toContain("⌘");
    expect(chips).not.toContain("Ctrl");
  });

  // Failure modes checked before implementation:
  // - Windows or Linux show a "Close window" row with no keys, because the
  //   dialog does not filter by platform.
  // - macOS drops the Close window row, or its keys are not ⌘ ⇧ W.
  it("lists Close window with ⌘⇧W on macOS and omits it on other platforms", async () => {
    const { state } = await import("../state.ts");
    const keyboard = await import("../keyboard.ts");
    unwires.push(keyboard.wireKeyboardShortcuts(createHandlers()));

    const closeWindowRow = (body: HTMLElement) =>
      Array.from(body.querySelectorAll<HTMLElement>(".shortcut-row")).find(
        (row) =>
          row.querySelector(".shortcut-row__action")?.textContent ===
          "Close window",
      );

    for (const platform of ["windows", "linux"]) {
      mockShowContentDialog.mockClear();
      state.platformName = platform;
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "/",
          ctrlKey: true,
          cancelable: true,
        }),
      );
      expect(mockShowContentDialog).toHaveBeenCalledTimes(1);
      const body = mockShowContentDialog.mock.calls[0][1];
      expect(closeWindowRow(body), platform).toBeUndefined();
    }

    mockShowContentDialog.mockClear();
    state.platformName = "macos";
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "/", metaKey: true }),
    );
    expect(mockShowContentDialog).toHaveBeenCalledTimes(1);
    const macBody = mockShowContentDialog.mock.calls[0][1];
    const row = closeWindowRow(macBody);
    expect(row).toBeDefined();
    const chips = Array.from(row?.querySelectorAll("kbd") ?? []).map(
      (chip) => chip.textContent,
    );
    expect(chips).toEqual(["⌘", "⇧", "W"]);
  });

  it("is ignored while an editable field has focus", async () => {
    const keyboard = await import("../keyboard.ts");
    unwires.push(keyboard.wireKeyboardShortcuts(createHandlers()));
    const input = document.getElementById("inline-editor") as HTMLInputElement;
    input.focus();

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "/", ctrlKey: true }),
    );

    expect(mockShowContentDialog).not.toHaveBeenCalled();
  });

  it("is ignored while a modal layer is open", async () => {
    const keyboard = await import("../keyboard.ts");
    unwires.push(keyboard.wireKeyboardShortcuts(createHandlers()));
    // Real modal overlays carry the modal-overlay class; see index.html.
    document
      .getElementById("settings-overlay")
      ?.classList.add("modal-overlay", "active");

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "/", ctrlKey: true }),
    );

    expect(mockShowContentDialog).not.toHaveBeenCalled();
  });

  it("is a no-op while the command palette owns the keyboard", async () => {
    mockIsPaletteOpen.mockReturnValue(true);
    const keyboard = await import("../keyboard.ts");
    unwires.push(keyboard.wireKeyboardShortcuts(createHandlers()));

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "/", ctrlKey: true }),
    );

    expect(mockShowContentDialog).not.toHaveBeenCalled();
  });
});

describe("keyboard shortcuts extended", () => {
  beforeEach(async () => {
    vi.resetModules();
    mockHideContextMenu.mockReset();
    mockIsDialogActive.mockReset();
    mockClosePreview.mockReset();
    mockCloseInfoPanel.mockReset();
    mockRequestCloseInfoPanel.mockReset();
    mockRequestCloseInfoPanel.mockImplementation(async () => {
      mockCloseInfoPanel();
      return true;
    });
    mockCloseLicensesModal.mockReset();
    mockCloseDrawer.mockReset();
    mockIsDrawerOpen.mockReset();
    mockCloseSettingsModal.mockReset();
    mockOpenPalette.mockReset();
    mockClosePalette.mockReset();
    mockIsPaletteOpen.mockReset();
    mockNavigateUp.mockReset();
    mockNavigateBack.mockReset();
    mockNavigateForward.mockReset();
    mockGetSelectableKeys.mockReset();
    mockHandleSelectAll.mockReset();
    mockUpdateSelectionUI.mockReset();

    mockIsDialogActive.mockReturnValue(false);
    mockIsDrawerOpen.mockReturnValue(false);
    mockIsPaletteOpen.mockReturnValue(false);
    mockCloseSettingsModal.mockResolvedValue(undefined);
    mockNavigateUp.mockResolvedValue(undefined);
    mockNavigateBack.mockResolvedValue(undefined);
    mockNavigateForward.mockResolvedValue(undefined);
    mockGetSelectableKeys.mockReturnValue(["file-a.txt", "file-b.txt"]);

    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.browserVisible = true;
    state.platformName = "windows";
    state.selectedKeys.clear();
  });

  it("handles Escape overlays in precedence order", async () => {
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    keyboard.wireKeyboardShortcuts(handlers);

    const preview = document.getElementById(
      "preview-overlay",
    ) as HTMLDivElement;
    const info = document.getElementById("info-overlay") as HTMLDivElement;
    const licenses = document.getElementById(
      "licenses-overlay",
    ) as HTMLDivElement;
    const layout = document.getElementById("main-layout") as HTMLDivElement;
    const settings = document.getElementById(
      "settings-overlay",
    ) as HTMLDivElement;

    preview.classList.add("active");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(mockClosePreview).toHaveBeenCalled();

    preview.classList.remove("active");
    info.classList.add("active");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(mockRequestCloseInfoPanel).toHaveBeenCalled();

    info.classList.remove("active");
    licenses.classList.add("active");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(mockCloseLicensesModal).toHaveBeenCalled();

    licenses.classList.remove("active");
    settings.classList.add("active");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(mockCloseSettingsModal).toHaveBeenCalledWith(false);
    settings.classList.remove("active");
    mockCloseSettingsModal.mockClear();

    mockIsDrawerOpen.mockReturnValue(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(mockCloseDrawer).toHaveBeenCalled();
    mockIsDrawerOpen.mockReturnValue(false);

    layout.classList.add("main-layout--sidebar-open");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(handlers.setSidebarOpen).toHaveBeenCalledWith(false);

    layout.classList.remove("main-layout--sidebar-open");
    document.body.insertAdjacentHTML(
      "beforeend",
      `<aside id="inspector-panel"></aside><button id="btn-inspector"></button>`,
    );
    const inspector = await import("../inspector.ts");
    inspector.setInspectorOpen(true);
    settings.classList.add("active");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(mockCloseSettingsModal).toHaveBeenCalledWith(false);
    expect(inspector.isInspectorOpen()).toBe(true);
  });

  it("consumes Escape after dismissing a context menu", async () => {
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    keyboard.wireKeyboardShortcuts(handlers);
    mockHideContextMenu.mockReturnValue(true);
    mockIsDrawerOpen.mockReturnValue(true);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
    );

    expect(mockHideContextMenu).toHaveBeenCalledTimes(1);
    expect(mockCloseDrawer).not.toHaveBeenCalled();
  });

  it("does not dismiss a later layer when Escape was already prevented", async () => {
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    keyboard.wireKeyboardShortcuts(handlers);
    mockIsDrawerOpen.mockReturnValue(true);

    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    event.preventDefault();
    document.dispatchEvent(event);

    expect(mockHideContextMenu).not.toHaveBeenCalled();
    expect(mockCloseDrawer).not.toHaveBeenCalled();
  });

  it("fires accel/navigation shortcuts and select-all behavior", async () => {
    const { state } = await import("../state.ts");
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    keyboard.wireKeyboardShortcuts(handlers);

    state.selectedKeys.add("one.txt");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" }));
    expect(handlers.handleDelete).toHaveBeenCalled();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5" }));
    expect(handlers.handleRefresh).toHaveBeenCalled();

    state.selectedKeys.clear();
    state.selectedKeys.add("one.txt");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "F2" }));
    expect(handlers.handleRename).toHaveBeenCalled();

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true }),
    );
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true }),
    );
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true }),
    );
    expect(mockNavigateUp).toHaveBeenCalled();
    expect(mockNavigateBack).toHaveBeenCalled();
    expect(mockNavigateForward).toHaveBeenCalled();

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "a", ctrlKey: true }),
    );
    expect(mockHandleSelectAll).toHaveBeenCalledWith(true);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "u", ctrlKey: true }),
    );
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "u", ctrlKey: true, shiftKey: true }),
    );
    expect(handlers.handleUploadButton).toHaveBeenCalled();
    expect(handlers.handleUploadFolderButton).toHaveBeenCalled();

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "n", ctrlKey: true }),
    );
    expect(handlers.handleCreateFolder).toHaveBeenCalled();

    const filter = document.getElementById("filter-input") as HTMLInputElement;
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", ctrlKey: true }),
    );
    expect(document.activeElement).toBe(filter);

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", ctrlKey: true }),
    );
    expect(mockOpenPalette).toHaveBeenCalled();
  });

  it("blocks selected shortcuts in palette/modal/input contexts", async () => {
    const { state } = await import("../state.ts");
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    keyboard.wireKeyboardShortcuts(handlers);

    mockIsPaletteOpen.mockReturnValue(true);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", ctrlKey: true }),
    );
    expect(mockClosePalette).toHaveBeenCalled();

    const input = document.getElementById("filter-input") as HTMLInputElement;
    input.focus();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "a", ctrlKey: true }),
    );
    expect(mockUpdateSelectionUI).not.toHaveBeenCalled();

    input.blur();
    state.selectedKeys.add("x.txt");
    (
      document.getElementById("settings-overlay") as HTMLDivElement
    ).classList.add("active");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" }));
    expect(handlers.handleDelete).not.toHaveBeenCalled();

    const supportOverlay = document.getElementById(
      "support-overlay",
    ) as HTMLDivElement;
    supportOverlay.removeAttribute("hidden");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5" }));
    expect(handlers.handleRefresh).not.toHaveBeenCalled();
  });

  it("blocks refresh while setup wizard is visible", async () => {
    const keyboard = await import("../keyboard.ts");
    const handlers = createHandlers();
    keyboard.wireKeyboardShortcuts(handlers);

    document.getElementById("setup-wizard-overlay")?.removeAttribute("hidden");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5" }));
    expect(handlers.handleRefresh).not.toHaveBeenCalled();
  });

  it("uses Command on macOS for accel detection", async () => {
    const { state } = await import("../state.ts");
    const keyboard = await import("../keyboard.ts");
    state.platformName = "macos";

    expect(
      keyboard.hasAccelModifier(
        new KeyboardEvent("keydown", { metaKey: true, ctrlKey: false }),
      ),
    ).toBe(true);
    expect(
      keyboard.hasAccelModifier(
        new KeyboardEvent("keydown", { metaKey: false, ctrlKey: true }),
      ),
    ).toBe(false);
  });
});
