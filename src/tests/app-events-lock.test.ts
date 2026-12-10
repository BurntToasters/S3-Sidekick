import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SECURITY_LOCKED_EVENT } from "../security.ts";

// Event wiring and lock teardown for app-events.ts. The shared spies below are
// reached through partial mocks, so the real modules still load and run.

const calls = vi.hoisted(() => ({
  closeAllDialogs: vi.fn(),
  closeSettingsModalForLock: vi.fn(),
  clearConnectionFormForLock: vi.fn(),
  closeCopyMoveDialog: vi.fn(),
  closeLicensesModal: vi.fn(),
  closePalette: vi.fn(),
  hideContextMenu: vi.fn(),
  navigateToFolder: vi.fn(),
  selectOnlyEntry: vi.fn(),
  openPreview: vi.fn(),
  openInfoPanel: vi.fn(),
  setStatus: vi.fn(),
  registerCommands: vi.fn(),
  captureActiveTabView: vi.fn(),
  rememberActiveConnectionLocation: vi.fn(),
}));

const dragDrop = vi.hoisted(() => ({
  handler: null as null | ((event: { payload: unknown }) => void),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve(null)),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(() => Promise.resolve("0.13.0")),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (handler: (event: { payload: unknown }) => void) => {
      dragDrop.handler = handler;
      return Promise.resolve(() => {});
    },
  }),
}));

vi.mock("../dialogs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dialogs.ts")>()),
  closeAllDialogs: calls.closeAllDialogs,
}));

vi.mock("../settings.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settings.ts")>()),
  closeSettingsModalForLock: calls.closeSettingsModalForLock,
}));

vi.mock("../app-connection.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-connection.ts")>()),
  clearConnectionFormForLock: calls.clearConnectionFormForLock,
  captureActiveTabView: calls.captureActiveTabView,
  rememberActiveConnectionLocation: calls.rememberActiveConnectionLocation,
}));

vi.mock("../app-copy-move.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-copy-move.ts")>()),
  closeCopyMoveDialog: calls.closeCopyMoveDialog,
}));

vi.mock("../licenses.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../licenses.ts")>()),
  closeLicensesModal: calls.closeLicensesModal,
}));

vi.mock("../command-palette.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../command-palette.ts")>()),
  closePalette: calls.closePalette,
  registerCommands: calls.registerCommands,
}));

vi.mock("../context-menu.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context-menu.ts")>()),
  hideContextMenu: calls.hideContextMenu,
}));

vi.mock("../browser.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser.ts")>()),
  navigateToFolder: calls.navigateToFolder,
  selectOnlyEntry: calls.selectOnlyEntry,
}));

vi.mock("../preview.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../preview.ts")>()),
  openPreview: calls.openPreview,
}));

vi.mock("../info-panel.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../info-panel.ts")>()),
  openInfoPanel: calls.openInfoPanel,
}));

vi.mock("../app-status.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-status.ts")>()),
  setStatus: calls.setStatus,
}));

const INDEX_HTML = readFileSync(
  path.join(process.cwd(), "src", "index.html"),
  "utf8",
);

function mountIndexFixture(): void {
  const bodyMatch = INDEX_HTML.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  document.body.innerHTML =
    bodyMatch?.[1]?.replace(
      '<script type="module" src="main.ts"></script>',
      "",
    ) ?? "";
}

describe("lock teardown (H-09)", () => {
  beforeEach(() => {
    mountIndexFixture();
    calls.closeSettingsModalForLock.mockResolvedValue(undefined);
  });

  it("closes the copy/move, licenses, palette and context-menu layers", async () => {
    const events = await import("../app-events.ts");

    await events.teardownLockedSession();

    expect(calls.closeCopyMoveDialog).toHaveBeenCalledTimes(1);
    expect(calls.closeLicensesModal).toHaveBeenCalledTimes(1);
    expect(calls.closePalette).toHaveBeenCalledTimes(1);
    expect(calls.hideContextMenu).toHaveBeenCalledTimes(1);
  });

  it("asks the support prompt to close through its lock listener", async () => {
    const events = await import("../app-events.ts");
    const onLocked = vi.fn();
    window.addEventListener(SECURITY_LOCKED_EVENT, onLocked);

    try {
      await events.teardownLockedSession();
    } finally {
      window.removeEventListener(SECURITY_LOCKED_EVENT, onLocked);
    }

    expect(onLocked).toHaveBeenCalled();
  });

  it("clears the connection form's typed credentials and pin on lock", async () => {
    const events = await import("../app-events.ts");

    await events.teardownLockedSession();

    expect(calls.clearConnectionFormForLock).toHaveBeenCalledTimes(1);
  });

  it("closes the connection switcher menu on lock (H-09a)", async () => {
    const menu = document.getElementById("conn-switcher-menu") as HTMLElement;
    const btn = document.getElementById("conn-switcher-btn") as HTMLElement;
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    const events = await import("../app-events.ts");

    await events.teardownLockedSession();

    expect(menu.hidden).toBe(true);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
  });

  it("teardownLockedSession dismisses active toasts and removes any share-link overlay", async () => {
    const toastRegion = document.getElementById("toast-region") as HTMLElement;
    const { showToast } = await import("../toast.ts");
    showToast("Presigned URL copied", { type: "success", duration: 0 });
    expect(toastRegion.querySelectorAll(".toast").length).toBe(1);

    const { state } = await import("../state.ts");
    state.connected = true;
    state.browserVisible = true;
    state.connectionId = "conn-1";
    state.connectionIdentity = "ident-1";
    state.currentBucket = "bucket-a";
    state.selectedKeys.clear();
    state.selectedKeys.add("secret.txt");
    const actions = await import("../object-actions.ts");
    actions.openShareLinkDialog();
    expect(document.getElementById("share-link-overlay")).not.toBeNull();

    const events = await import("../app-events.ts");
    await events.teardownLockedSession();

    expect(document.getElementById("share-link-overlay")).toBeNull();
    expect(
      toastRegion.querySelectorAll(".toast:not(.toast--leaving)").length,
    ).toBe(0);
  });
});

describe("object table and command palette wiring (H-17)", () => {
  beforeEach(async () => {
    mountIndexFixture();
    calls.navigateToFolder.mockResolvedValue(undefined);
    calls.openPreview.mockResolvedValue(undefined);
    calls.openInfoPanel.mockResolvedValue(undefined);
    const { state } = await import("../state.ts");
    state.connected = true;
    state.browserVisible = true;
    state.protocol = "sftp";
    state.currentBucket = "box";
    state.currentPrefix = "";
  });

  async function wire(): Promise<void> {
    const events = await import("../app-events.ts");
    events.wireEvents();
  }

  function lossyFolderRow(): HTMLElement {
    const tbody = document.getElementById("object-tbody") as HTMLElement;
    tbody.innerHTML = `
      <tr class="object-row object-row--folder object-row--lossy" data-prefix="bad�/" tabindex="0">
        <td class="col-check"><input type="checkbox" class="row-check" /></td>
        <td class="col-name"><span>bad�</span></td>
      </tr>`;
    return tbody.querySelector<HTMLElement>(".object-row") as HTMLElement;
  }

  function lossyFileRow(): HTMLElement {
    const tbody = document.getElementById("object-tbody") as HTMLElement;
    tbody.innerHTML = `
      <tr class="object-row object-row--lossy" data-key="bad�.txt" tabindex="0">
        <td class="col-check"><input type="checkbox" class="row-check" /></td>
        <td class="col-name"><span>bad�.txt</span></td>
      </tr>`;
    return tbody.querySelector<HTMLElement>(".object-row") as HTMLElement;
  }

  it("Enter on a non-UTF-8 folder does not navigate into it", async () => {
    await wire();
    const row = lossyFolderRow();

    row.querySelector<HTMLElement>(".col-name")?.focus();
    row.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );

    expect(calls.navigateToFolder).not.toHaveBeenCalled();
  });

  it("double-clicking a non-UTF-8 folder does not navigate into it", async () => {
    await wire();
    const row = lossyFolderRow();

    row
      .querySelector<HTMLElement>(".col-name")
      ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));

    expect(calls.navigateToFolder).not.toHaveBeenCalled();
  });

  it("Enter on a non-UTF-8 file opens neither a preview nor properties", async () => {
    await wire();
    const row = lossyFileRow();

    row.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );

    expect(calls.openPreview).not.toHaveBeenCalled();
    expect(calls.openInfoPanel).not.toHaveBeenCalled();
  });

  it("double-clicking a non-UTF-8 file opens neither a preview nor properties", async () => {
    await wire();
    const row = lossyFileRow();

    row
      .querySelector<HTMLElement>(".col-name")
      ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));

    expect(calls.openPreview).not.toHaveBeenCalled();
    expect(calls.openInfoPanel).not.toHaveBeenCalled();
  });

  it("does not offer a palette command whose action is disabled for the selection", async () => {
    const { state } = await import("../state.ts");
    state.objects = [
      {
        key: "bad�.txt",
        size: 1,
        last_modified: "",
        is_folder: false,
        name_lossy: true,
      },
    ];
    await wire();
    const registered = calls.registerCommands.mock.calls.flatMap(
      (call) => call[0] as { id: string; available?: () => boolean }[],
    );
    const { addSelection, fileEntry } = await import("../app-selection.ts");
    addSelection(fileEntry("bad�.txt"));

    const download = registered.find((command) => command.id === "download");
    expect(download).toBeDefined();
    expect(download?.available?.() ?? false).toBe(false);
  });
});

describe("drop zone Escape and location text (M-29, M-31)", () => {
  beforeEach(async () => {
    mountIndexFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.browserVisible = true;
    state.protocol = "sftp";
    state.currentBucket = "box";
    state.currentPrefix = "docs/";
  });

  function showDropZone(): HTMLElement {
    dragDrop.handler?.({
      payload: {
        type: "enter",
        paths: ["/tmp/file.txt"],
        position: { x: 0, y: 0 },
      },
    });
    return document.getElementById("drop-zone-overlay") as HTMLElement;
  }

  it("shows the SFTP destination as an absolute path, not host/path", async () => {
    const events = await import("../app-events.ts");
    events.wireEvents();

    showDropZone();

    expect(document.getElementById("drop-zone-path")?.textContent).toBe(
      "/docs/",
    );
  });

  it("Escape closes only the drop zone", async () => {
    const events = await import("../app-events.ts");
    events.wireEvents();
    const overlay = showDropZone();
    expect(overlay.hidden).toBe(false);

    // A lower layer listening on the document must not also see this Escape.
    const lowerLayer = vi.fn();
    document.addEventListener("keydown", lowerLayer);
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    try {
      document.body.dispatchEvent(escape);
    } finally {
      document.removeEventListener("keydown", lowerLayer);
    }

    expect(overlay.hidden).toBe(true);
    expect(escape.defaultPrevented).toBe(true);
    expect(lowerLayer).not.toHaveBeenCalled();
  });
});

describe("index.html ARIA wiring (L-25)", () => {
  function indexDocument(): Document {
    return new DOMParser().parseFromString(INDEX_HTML, "text/html");
  }

  it("does not mark the inspector toggle with a static aria-pressed", () => {
    const toggle = indexDocument().getElementById("btn-inspector");
    expect(toggle?.hasAttribute("aria-pressed")).toBe(false);
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  });

  it("gives the transfer overflow button menu semantics", () => {
    const more = indexDocument().getElementById("transfer-more");
    expect(more?.getAttribute("aria-haspopup")).toBe("menu");
    expect(more?.hasAttribute("aria-expanded")).toBe(true);
  });
});

describe("SFTP sidebar context menu (H16)", () => {
  it("never offers Copy bucket ARN when connected over SFTP to an AWS hostname", async () => {
    mountIndexFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.browserVisible = true;
    state.protocol = "sftp";
    state.endpoint = "sftp://s3.us-east-1.amazonaws.com:22";
    state.currentBucket = "sftp.us-east-1.amazonaws.com";

    const list = document.getElementById("bucket-list") as HTMLElement;
    list.innerHTML = `<li class="list__item"><button type="button" class="list__item-btn" data-bucket="/home">home</button></li>`;

    const menuMod = await import("../app-context-menu.ts");
    document
      .getElementById("bucket-panel")!
      .addEventListener("contextmenu", menuMod.handleBucketContextMenu);

    const btn = list.querySelector<HTMLElement>(".list__item-btn")!;
    btn.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
    const items = Array.from(
      document.querySelectorAll('.context-menu [role="menuitem"]'),
    ).map((el) => el.textContent?.trim() ?? "");
    expect(items).toContain("Copy host name");
    expect(items).not.toContain("Copy bucket ARN");
  });

  it("disables overflowed Delete in More menu while a delete operation is in flight", async () => {
    mountIndexFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.browserVisible = true;
    state.protocol = "s3";
    state.currentBucket = "test-bucket";
    state.selectedKeys.add("file.txt");

    const batchDelete = document.getElementById("batch-delete")!;
    batchDelete.dataset.operationInFlight = "true";
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const styleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((el, pseudo) => {
        if ((el as HTMLElement).id === "batch-delete") {
          return { display: "none" } as CSSStyleDeclaration;
        }
        return origGetComputedStyle(el, pseudo);
      });

    try {
      const { moreMenuItems } = await import("../app-events.ts");
      const deleteItem = moreMenuItems().find(
        (item) => "action" in item && item.action === "delete",
      );
      expect(deleteItem).toBeDefined();
      expect(
        deleteItem && "disabled" in deleteItem && deleteItem.disabled,
      ).toBe(true);
      expect(
        deleteItem &&
          "disabledReason" in deleteItem &&
          deleteItem.disabledReason,
      ).toBe("Delete in progress");
    } finally {
      styleSpy.mockRestore();
    }
  });
});

describe("auto-lock location capture", () => {
  beforeEach(() => {
    mountIndexFixture();
    calls.captureActiveTabView.mockReset();
    calls.rememberActiveConnectionLocation.mockReset();
  });

  it("captures the tab view before the location snapshot, while the browser is still shown", async () => {
    const events = await import("../app-events.ts");
    const order: string[] = [];
    calls.captureActiveTabView.mockImplementation(() => {
      order.push("capture");
    });
    calls.rememberActiveConnectionLocation.mockImplementation(() => {
      order.push("remember");
    });

    await events.clearSessionAfterAutoLock();

    expect(order).toEqual(["capture", "remember"]);
  });
});

describe("connect-screen palette availability", () => {
  beforeEach(async () => {
    mountIndexFixture();
    calls.registerCommands.mockClear();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.browserVisible = false;
    const connection = await import("../connection.ts");
    connection.setConnectionAccessLocked(false);
  });

  it("offers browse commands only while the session is shown, and tab commands while unlocked", async () => {
    const { state } = await import("../state.ts");
    const events = await import("../app-events.ts");
    events.wireEvents();
    const registered = calls.registerCommands.mock.calls.flatMap(
      (call) => call[0] as { id: string; available?: () => boolean }[],
    );
    const available = (id: string): boolean | undefined =>
      registered.find((command) => command.id === id)?.available?.();

    expect(available("refresh")).toBe(false);
    expect(available("upload-files")).toBe(false);
    expect(available("new-tab")).toBe(true);
    expect(available("close-tab")).toBe(true);
    expect(available("next-tab")).toBe(true);
    expect(available("previous-tab")).toBe(true);

    const connection = await import("../connection.ts");
    connection.setConnectionAccessLocked(true);
    expect(available("new-tab")).toBe(false);
    // Locking drops the live connection flag, so the session is restored here.
    connection.setConnectionAccessLocked(false);
    state.connected = true;
    state.browserVisible = true;
    expect(available("refresh")).toBe(true);
  });
});
