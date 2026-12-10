import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function rect(width: number): DOMRect {
  return {
    width,
    height: 0,
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: width,
    bottom: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

function renderFixture(): void {
  document.body.innerHTML = `
    <div id="main-layout">
      <button id="sidebar-backdrop" hidden></button>
      <aside id="bucket-panel"></aside>
      <div id="sidebar-resizer" role="separator"></div>
      <div class="content">
        <div class="content-body">
          <div class="content-main"></div>
          <div id="inspector-resizer" role="separator" hidden></div>
          <aside id="inspector-panel" hidden></aside>
        </div>
      </div>
      <button id="sidebar-toggle"></button>
    </div>
  `;
}

describe("desktop panel width preferences", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    renderFixture();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1000,
    });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    });

    const layout = document.getElementById("main-layout")!;
    const sidebar = document.getElementById("bucket-panel")!;
    const sidebarResizer = document.getElementById("sidebar-resizer")!;
    const inspector = document.getElementById("inspector-panel")!;
    const inspectorResizer = document.getElementById("inspector-resizer")!;
    vi.spyOn(layout, "getBoundingClientRect").mockImplementation(() =>
      rect(window.innerWidth),
    );
    vi.spyOn(sidebar, "getBoundingClientRect").mockImplementation(() =>
      rect(
        Number.parseFloat(
          document.documentElement.style.getPropertyValue("--sidebar-width"),
        ) || 240,
      ),
    );
    vi.spyOn(sidebarResizer, "getBoundingClientRect").mockReturnValue(rect(8));
    vi.spyOn(inspector, "getBoundingClientRect").mockImplementation(() =>
      rect(
        Number.parseFloat(
          document.documentElement.style.getPropertyValue("--inspector-width"),
        ) || 360,
      ),
    );
    vi.spyOn(inspectorResizer, "getBoundingClientRect").mockReturnValue(
      rect(8),
    );
  });

  // The browser layout harness owns pixel geometry checks. This unit fixture
  // covers the reduction order and preference bookkeeping around the layout
  // coordinator without treating jsdom as a layout engine.
  it("shrinks the inspector first, then the sidebar, without changing preferences", async () => {
    localStorage.setItem("s3-sidekick.sidebar.width", "420");
    localStorage.setItem("s3-sidekick.inspector.width", "560");

    const layout = await import("../app-layout.ts");
    layout.wireLayoutControls();
    layout.wireInspectorControls();
    document.getElementById("inspector-panel")!.removeAttribute("hidden");
    document.getElementById("inspector-resizer")!.removeAttribute("hidden");
    layout.syncPanelWidths();

    expect(
      document.documentElement.style.getPropertyValue("--inspector-width"),
    ).toBe("280px");
    expect(
      document.documentElement.style.getPropertyValue("--sidebar-width"),
    ).toBe("344px");
    expect(localStorage.getItem("s3-sidekick.sidebar.width")).toBe("420");
    expect(localStorage.getItem("s3-sidekick.inspector.width")).toBe("560");
    expect(
      document
        .getElementById("inspector-resizer")
        ?.getAttribute("aria-valuenow"),
    ).toBe("280");
  });

  it("restores preferred widths when the viewport has room again", async () => {
    localStorage.setItem("s3-sidekick.sidebar.width", "420");
    localStorage.setItem("s3-sidekick.inspector.width", "560");

    const layout = await import("../app-layout.ts");
    layout.wireLayoutControls();
    layout.wireInspectorControls();
    document.getElementById("inspector-panel")!.removeAttribute("hidden");
    document.getElementById("inspector-resizer")!.removeAttribute("hidden");
    layout.syncPanelWidths();

    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1400,
    });
    layout.syncPanelWidths();

    expect(
      document.documentElement.style.getPropertyValue("--inspector-width"),
    ).toBe("560px");
    expect(
      document.documentElement.style.getPropertyValue("--sidebar-width"),
    ).toBe("420px");
  });

  it("anchors resizer input to fitted widths and preserves new preferences", async () => {
    localStorage.setItem("s3-sidekick.sidebar.width", "420");
    localStorage.setItem("s3-sidekick.inspector.width", "560");

    const layout = await import("../app-layout.ts");
    layout.wireLayoutControls();
    layout.wireInspectorControls();

    const inspector = document.getElementById("inspector-panel")!;
    const inspectorResizer = document.getElementById("inspector-resizer")!;
    const sidebarResizer = document.getElementById("sidebar-resizer")!;
    const contentMain = document.querySelector<HTMLElement>(".content-main")!;
    inspector.removeAttribute("hidden");
    inspectorResizer.removeAttribute("hidden");

    vi.spyOn(contentMain, "getBoundingClientRect").mockImplementation(() => {
      const width = (name: string, fallback: number): number =>
        Number.parseFloat(
          document.documentElement.style.getPropertyValue(name),
        ) || fallback;
      const sidebarWidth = width("--sidebar-width", 240);
      const inspectorWidth = width("--inspector-width", 360);
      const inspectorVisible = !inspector.hidden;
      return rect(
        window.innerWidth -
          sidebarWidth -
          8 -
          (inspectorVisible ? inspectorWidth + 8 : 0),
      );
    });

    // No resize event is dispatched: fitting must happen as the resizer
    // interaction itself updates the preferred width.
    layout.syncPanelWidths();
    expect(
      document.documentElement.style.getPropertyValue("--sidebar-width"),
    ).toBe("344px");
    expect(
      document.documentElement.style.getPropertyValue("--inspector-width"),
    ).toBe("280px");

    // Begin from the visible fitted sidebar (344px), then shrink it by 40px.
    // The preferred 420px value must not make the handle appear stuck.
    sidebarResizer.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        clientX: 100,
      }),
    );
    document.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, clientX: 60 }),
    );

    expect(
      document.documentElement.style.getPropertyValue("--sidebar-width"),
    ).toBe("304px");
    expect(contentMain.getBoundingClientRect().width).toBeGreaterThanOrEqual(
      360,
    );
    expect(sidebarResizer.getAttribute("aria-valuenow")).toBe("304");
    expect(localStorage.getItem("s3-sidekick.sidebar.width")).toBe("420");

    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    expect(localStorage.getItem("s3-sidekick.sidebar.width")).toBe("304");

    // The inspector is now visibly fitted to 320px. Shrinking from that
    // effective width must move it immediately and save 280px on release.
    inspectorResizer.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        clientX: 500,
      }),
    );
    document.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, clientX: 540 }),
    );
    expect(
      document.documentElement.style.getPropertyValue("--inspector-width"),
    ).toBe("280px");
    expect(contentMain.getBoundingClientRect().width).toBeGreaterThanOrEqual(
      360,
    );
    expect(inspectorResizer.getAttribute("aria-valuenow")).toBe("280");
    expect(localStorage.getItem("s3-sidekick.inspector.width")).toBe("560");
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    expect(localStorage.getItem("s3-sidekick.inspector.width")).toBe("280");

    // Arrow keys use the visible fitted width as their anchor too.
    sidebarResizer.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowLeft",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(
      document.documentElement.style.getPropertyValue("--sidebar-width"),
    ).toBe("288px");
    expect(sidebarResizer.getAttribute("aria-valuenow")).toBe("288");
    expect(localStorage.getItem("s3-sidekick.sidebar.width")).toBe("288");

    inspectorResizer.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowLeft",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(
      document.documentElement.style.getPropertyValue("--inspector-width"),
    ).toBe("296px");
    expect(inspectorResizer.getAttribute("aria-valuenow")).toBe("296");
    expect(localStorage.getItem("s3-sidekick.inspector.width")).toBe("296");

    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1400,
    });
    layout.syncPanelWidths();
    expect(
      document.documentElement.style.getPropertyValue("--sidebar-width"),
    ).toBe("288px");
    expect(
      document.documentElement.style.getPropertyValue("--inspector-width"),
    ).toBe("296px");
  });

  describe("when layout storage throws", () => {
    let spies: Array<{ mockRestore: () => void }> = [];

    beforeEach(() => {
      // Earlier tests leave fitted widths on <html>; start from the defaults.
      document.documentElement.style.removeProperty("--sidebar-width");
      document.documentElement.style.removeProperty("--inspector-width");
      // Disabled storage and quota errors both surface as thrown exceptions.
      const denied = (): never => {
        throw new Error("denied");
      };
      spies = [
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(denied),
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(denied),
        vi.spyOn(Storage.prototype, "removeItem").mockImplementation(denied),
      ];
    });

    afterEach(() => {
      for (const spy of spies) spy.mockRestore();
    });

    it("finishes layout setup on default widths without throwing", async () => {
      const layout = await import("../app-layout.ts");

      expect(() => {
        layout.wireLayoutControls();
        layout.wireInspectorControls();
        document.getElementById("inspector-panel")!.removeAttribute("hidden");
        document.getElementById("inspector-resizer")!.removeAttribute("hidden");
        layout.syncPanelWidths();
      }).not.toThrow();

      expect(
        document.documentElement.style.getPropertyValue("--sidebar-width"),
      ).toBe("240px");
      expect(
        document.documentElement.style.getPropertyValue("--inspector-width"),
      ).toBe("360px");
    });

    it("keeps keyboard resizing and double-click reset working without throwing", async () => {
      const errors: ErrorEvent[] = [];
      const onError = (event: ErrorEvent) => errors.push(event);
      window.addEventListener("error", onError);
      try {
        const layout = await import("../app-layout.ts");
        layout.wireLayoutControls();
        layout.wireInspectorControls();
        document.getElementById("inspector-panel")!.removeAttribute("hidden");
        document.getElementById("inspector-resizer")!.removeAttribute("hidden");
        layout.syncPanelWidths();

        const sidebarResizer = document.getElementById("sidebar-resizer")!;
        const inspectorResizer = document.getElementById("inspector-resizer")!;

        // Each ArrowLeft step is 16px. Both writes to storage are denied.
        sidebarResizer.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowLeft",
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(
          document.documentElement.style.getPropertyValue("--sidebar-width"),
        ).toBe("224px");

        inspectorResizer.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowLeft",
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(
          document.documentElement.style.getPropertyValue("--inspector-width"),
        ).toBe("376px");

        // Double-click reset removes the stored width, which is denied too.
        sidebarResizer.dispatchEvent(
          new MouseEvent("dblclick", { bubbles: true, cancelable: true }),
        );
        expect(
          document.documentElement.style.getPropertyValue("--sidebar-width"),
        ).toBe("240px");
        expect(errors).toEqual([]);
      } finally {
        window.removeEventListener("error", onError);
      }
    });
  });
});

// jsdom has no `inert` support, so the fixture gives each page element a
// writable property. The module under test then sets and reads it as it would
// in the webview.
function withInertProperty(root: Element): void {
  for (const element of [root, ...Array.from(root.querySelectorAll("*"))]) {
    Object.defineProperty(element, "inert", {
      configurable: true,
      writable: true,
      value: false,
    });
  }
}

describe("lock view in the modal layer (H-10)", () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = `
      <div id="app">
        <header>
          <button id="header-action">Settings</button>
          <div id="titlebar-win-controls">
            <button id="titlebar-close">Close</button>
          </div>
        </header>
        <div id="main-layout">
          <button id="page-control">Open</button>
        </div>
      </div>
      <div id="lock-view" role="dialog" aria-modal="true" hidden>
        <button id="lock-unlock">Unlock</button>
      </div>
    `;
    withInertProperty(document.body);
  });

  afterEach(async () => {
    const layout = await import("../app-layout.ts");
    layout.disposeModalLayerObserver();
  });

  async function flushObservers(): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  it("makes the lock view the active modal and inerts the page behind it", async () => {
    const layout = await import("../app-layout.ts");
    layout.initModalLayerObserver();
    const app = document.getElementById("app")!;
    const lockView = document.getElementById("lock-view")!;
    const opener = document.getElementById("page-control")!;
    opener.focus();

    expect(layout.getActiveModalOverlay()).toBeNull();
    lockView.hidden = false;
    await flushObservers();

    expect(layout.getActiveModalOverlay()).toBe(lockView);
    expect(document.body.classList.contains("modal-open")).toBe(true);
    expect((app as HTMLElement & { inert: boolean }).inert).toBe(false);
    expect(
      (
        document.getElementById("main-layout") as HTMLElement & {
          inert: boolean;
        }
      ).inert,
    ).toBe(true);
    expect(
      (
        document.getElementById("header-action") as HTMLElement & {
          inert: boolean;
        }
      ).inert,
    ).toBe(true);
    // The window caption buttons stay operable above the lock view.
    expect(
      (
        document.getElementById("titlebar-close") as HTMLElement & {
          inert: boolean;
        }
      ).inert,
    ).toBe(false);
    // Focus moves into the lock view (jsdom has no layout, so the overlay
    // itself takes it rather than the button).
    expect(lockView.contains(document.activeElement)).toBe(true);

    lockView.hidden = true;
    await flushObservers();

    expect(layout.getActiveModalOverlay()).toBeNull();
    expect(document.body.classList.contains("modal-open")).toBe(false);
    expect(
      (
        document.getElementById("main-layout") as HTMLElement & {
          inert: boolean;
        }
      ).inert,
    ).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it("sets initial nav-back and nav-forward shortcut tooltips for macOS and non-macOS", async () => {
    const navBack = document.createElement("button");
    navBack.id = "nav-back";
    navBack.title = "Back (Alt+Left)";
    const navForward = document.createElement("button");
    navForward.id = "nav-forward";
    navForward.title = "Forward (Alt+Right)";
    document.body.append(navBack, navForward);

    const { state } = await import("../state.ts");
    const layout = await import("../app-layout.ts");

    state.platformName = "macos";
    layout.updateShortcutChips();
    expect(navBack.title).toBe("Back (\u2325\u2190)");
    expect(navForward.title).toBe("Forward (\u2325\u2192)");

    state.platformName = "windows";
    layout.updateShortcutChips();
    expect(navBack.title).toBe("Back (Alt+Left)");
    expect(navForward.title).toBe("Forward (Alt+Right)");
  });
});
