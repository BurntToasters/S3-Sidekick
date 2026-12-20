import { beforeEach, describe, expect, it, vi } from "vitest";
import { fileEntry, type SelectionEntry } from "../app-selection.ts";

const { syncInspectorMock, markInspectorHasContentMock } = vi.hoisted(() => ({
  syncInspectorMock: vi.fn<
    (selectedEntries?: readonly SelectionEntry[]) => Promise<void>
  >(async () => {}),
  markInspectorHasContentMock: vi.fn(),
}));

vi.mock("../inspector.ts", () => ({
  refreshInspectorEmptySummary: vi.fn(),
  closeInspectorOnMobile: vi.fn(),
  isInspectorOpen: () => true,
  markInspectorHasContent: markInspectorHasContentMock,
  resetInspectorSelectionSync: vi.fn(),
  syncInspectorFromSelection: syncInspectorMock,
}));

const refreshObjectsMock = vi.fn(
  async (bucket: string, prefix: string): Promise<boolean> => {
    const { state } = await import("../state.ts");
    state.currentBucket = bucket;
    state.currentPrefix = prefix;
    state.selectedKeys.clear();
    return true;
  },
);

vi.mock("../connection.ts", () => ({
  cancelObjectListing: vi.fn(),
  refreshObjects: refreshObjectsMock,
  MAX_ACCUMULATED_LISTING_ITEMS: 5000,
}));

vi.mock("../info-panel.ts", () => ({
  invalidateInfoPanelCaches: vi.fn(),
  INFO_PANEL_CLOSED_EVENT: "s3-sidekick:info-panel-closed",
  hasUnsavedInfoChanges: () => false,
  confirmDiscardInfoProperties: async () => true,
}));

function renderFixture(): void {
  document.body.innerHTML = `
    <section class="content" aria-label="Object browser">
    <button id="sidebar-backdrop" class="sidebar-backdrop" aria-label="Close bucket sidebar" hidden></button>
    <input id="filter-input" />
    <button id="filter-clear" class="btn btn--icon filter-clear" type="button" title="Clear object filter" aria-label="Clear object filter" disabled></button>
    <input id="bucket-filter-input" />
    <ul id="bucket-list"></ul>
    <nav id="location-omnibar-browse" class="breadcrumb"></nav>
    <div id="object-panel" style="display:none"></div>
    <div id="empty-state"></div>
    <table class="object-table" aria-label="Objects">
      <thead>
        <tr>
          <th data-sort="name"><span id="sort-name"></span></th>
          <th data-sort="size"><span id="sort-size"></span></th>
          <th data-sort="modified"><span id="sort-modified"></span></th>
        </tr>
      </thead>
      <tbody id="object-tbody"></tbody>
    </table>
    <input id="select-all" type="checkbox" />
    <div id="batch-toolbar">
      <span id="batch-count"></span>
      <div id="batch-toolbar-actions" hidden>
        <button id="batch-download"></button>
        <button id="batch-delete"></button>
        <button id="batch-copy-urls"></button>
        <button id="batch-deselect"></button>
        <button id="batch-more"></button>
      </div>
    </div>
    <div id="load-more-row"></div>
    <span id="statusbar-count"></span>
    <span id="object-count"></span>
    <button id="sidebar-toggle"><span class="lucide-icon" data-icon="database"></span></button>
    <button id="nav-back"></button>
    <button id="nav-forward"></button>
    <button id="nav-up"></button>
    <input id="location-omnibar-edit" type="text" hidden />
    <span id="status"></span>
    </section>
  `;
}

describe("browser core rendering and selection", () => {
  beforeEach(async () => {
    vi.resetModules();
    // The sort preference is read when browser.ts loads; a stored sort from an
    // earlier test would otherwise leak into this one.
    window.localStorage.clear();
    refreshObjectsMock.mockClear();
    syncInspectorMock.mockClear();
    markInspectorHasContentMock.mockClear();
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.platformName = "windows";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "";
    state.buckets = [];
    state.objects = [];
    state.prefixes = [];
    state.filterText = "";
    state.sortColumn = "name";
    state.sortAsc = true;
    state.selectedKeys.clear();
    state.continuationToken = "";
    state.hasMore = false;
  });

  it("renders bucket list empty and active states", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");

    browser.renderBucketList();
    expect(
      (document.getElementById("bucket-list") as HTMLUListElement).innerHTML,
    ).toContain("No buckets found");

    state.buckets = [
      { name: "bucket-a", creation_date: "2024-01-01" },
      { name: "bucket-b", creation_date: "2024-01-02" },
    ];
    state.currentBucket = "bucket-b";
    browser.renderBucketList();
    const active = document.querySelector(
      '.list__item-btn[data-bucket="bucket-b"]',
    ) as HTMLButtonElement;
    expect(active.getAttribute("aria-current")).toBe("true");

    state.bucketFilterText = "a";
    browser.renderBucketList();
    const filteredActive = document.querySelector(
      '.list__item-btn[data-bucket="bucket-a"]',
    ) as HTMLButtonElement;
    expect(filteredActive.tabIndex).toBe(0);
    expect(
      document.querySelector('.list__item-btn[data-bucket="bucket-b"]'),
    ).toBeNull();

    const bucketFilter = document.getElementById(
      "bucket-filter-input",
    ) as HTMLInputElement;
    bucketFilter.focus();
    state.bucketFilterText = "a";
    browser.renderBucketList();
    expect(document.activeElement).toBe(bucketFilter);
  });

  it("renders object table, breadcrumb, counts, and selection UI", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.prefixes = ["docs/folder/"];
    state.objects = [
      {
        key: "docs/file-a.txt",
        size: 100,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "docs/file-b.txt",
        size: 300,
        last_modified: "2024-01-02T00:00:00Z",
        is_folder: false,
      },
    ];

    browser.renderObjectTable();
    browser.renderBreadcrumb();

    const rows = document.querySelectorAll("#object-tbody .object-row");
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector(".object-name")?.tagName).toBe("TD");
    expect(rows[0].querySelector(".object-name__inner")).toBeTruthy();
    const folderSize = rows[0].querySelector(".object-size");
    expect(folderSize?.textContent).toBe("Folder");
    expect(folderSize?.classList.contains("object-size--folder")).toBe(true);
    expect(rows[0].querySelector(".object-modified")?.textContent).toBe("—");
    expect(
      (document.getElementById("statusbar-count") as HTMLSpanElement)
        .textContent,
    ).toContain("1 folder, 2 files");
    expect(
      (document.getElementById("location-omnibar-browse") as HTMLElement)
        .textContent,
    ).toContain("bucket-a");
    expect(
      (document.getElementById("location-omnibar-edit") as HTMLInputElement)
        .value,
    ).toBe("bucket-a/docs/");
    expect(
      (document.getElementById("location-omnibar-browse") as HTMLElement)
        .textContent,
    ).toContain("bucket-a");
    expect(
      (document.getElementById("nav-up") as HTMLButtonElement).disabled,
    ).toBe(false);

    state.selectedKeys.add("docs/file-a.txt");
    state.selectedKeys.add("docs/file-b.txt");
    browser.updateSelectionUI();
    expect(
      (document.getElementById("batch-toolbar") as HTMLDivElement).hidden,
    ).toBe(false);
    expect(
      (document.getElementById("batch-count") as HTMLSpanElement).textContent,
    ).toContain("2 files selected");
    expect(
      (document.getElementById("batch-download") as HTMLButtonElement).disabled,
    ).toBe(false);

    const objectPanel = document.getElementById("object-panel") as HTMLElement;
    objectPanel.setAttribute("aria-busy", "true");
    browser.updateSelectionUI();
    expect(
      (document.getElementById("batch-count") as HTMLSpanElement).textContent,
    ).toContain("2 files selected");
    expect(
      (document.getElementById("batch-delete") as HTMLButtonElement).disabled,
    ).toBe(true);
    objectPanel.setAttribute("aria-busy", "false");
    browser.updateSelectionUI();

    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file-a.txt");
    browser.updateSelectionUI();
    expect(
      (document.getElementById("batch-toolbar") as HTMLDivElement).hidden,
    ).toBe(false);
    expect(
      (document.getElementById("batch-count") as HTMLSpanElement).textContent,
    ).toBe("1 file selected");
    expect(
      (document.getElementById("batch-download") as HTMLButtonElement).disabled,
    ).toBe(false);

    state.selectedKeys.clear();
    browser.updateSelectionUI();
    expect(
      (document.getElementById("batch-toolbar") as HTMLDivElement).hidden,
    ).toBe(false);
    expect(
      (document.getElementById("batch-count") as HTMLSpanElement).textContent,
    ).toContain("1 folder, 2 files loaded");
    expect(
      (document.getElementById("batch-download") as HTMLButtonElement).disabled,
    ).toBe(true);

    state.selectedPrefixes.add("folder/");
    browser.updateSelectionUI();
    expect(
      (document.getElementById("batch-download") as HTMLButtonElement).disabled,
    ).toBe(true);

    // The skeleton waits 150 ms so warm navigations never flash it.
    vi.useFakeTimers();
    try {
      browser.renderObjectTableSkeleton(1);
      expect(
        document.querySelector(".object-row--skeleton .object-name__inner"),
      ).toBeNull();
      vi.advanceTimersByTime(150);
      expect(
        document.querySelector(".object-row--skeleton .object-name__inner"),
      ).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports row click multi-selection and select-all", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.prefixes = ["folder/"];
    state.objects = [
      {
        key: "file-a.txt",
        size: 1,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "file-b.txt",
        size: 2,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "file-c.txt",
        size: 3,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
    ];

    browser.renderObjectTable();

    browser.handleRowClick(
      fileEntry("file-a.txt"),
      new MouseEvent("click", { bubbles: true }),
    );
    expect(state.selectedKeys.has("file-a.txt")).toBe(true);

    browser.handleRowClick(
      fileEntry("file-b.txt"),
      new MouseEvent("click", { bubbles: true, ctrlKey: true }),
    );
    expect(state.selectedKeys.has("file-a.txt")).toBe(true);
    expect(state.selectedKeys.has("file-b.txt")).toBe(true);

    browser.handleRowClick(
      fileEntry("file-c.txt"),
      new MouseEvent("click", { bubbles: true, shiftKey: true }),
    );
    expect(state.selectedKeys.has("file-c.txt")).toBe(true);

    browser.handleSelectAll(true);
    expect(
      (document.getElementById("select-all") as HTMLInputElement).checked,
    ).toBe(true);

    browser.clearSelection();
    expect(state.selectedKeys.size).toBe(0);
  });

  it("covers macOS accel toggle, reverse shift range, and stale selection pruning", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.platformName = "macos";
    state.prefixes = ["folder/"];
    state.objects = [
      {
        key: "file-a.txt",
        size: 1,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "file-b.txt",
        size: 2,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "file-c.txt",
        size: 3,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "ignored-folder-marker",
        size: 0,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: true,
      },
    ];
    browser.renderObjectTable();

    browser.handleRowClick(
      fileEntry("file-c.txt"),
      new MouseEvent("click", { bubbles: true }),
    );
    browser.handleRowClick(
      fileEntry("file-a.txt"),
      new MouseEvent("click", { bubbles: true, shiftKey: true }),
    );
    expect(state.selectedKeys.has("file-a.txt")).toBe(true);
    expect(state.selectedKeys.has("file-b.txt")).toBe(true);
    expect(state.selectedKeys.has("file-c.txt")).toBe(true);

    browser.handleRowClick(
      fileEntry("file-a.txt"),
      new MouseEvent("click", { bubbles: true, metaKey: true }),
    );
    expect(state.selectedKeys.has("file-a.txt")).toBe(false);

    state.selectedKeys.add("ghost-file");
    browser.updateSelectionUI();
    expect(state.selectedKeys.has("ghost-file")).toBe(false);
    expect(
      browser
        .getSelectableEntries()
        .some((entry) => entry.key === "ignored-folder-marker"),
    ).toBe(false);
  });

  it("filters rows, updates modified sort, and handles hasMore toggle", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.currentPrefix = "docs/";
    state.filterText = "leaf";
    state.sortColumn = "modified";
    state.sortAsc = true;
    state.hasMore = true;
    state.prefixes = ["docs/leaf-folder/", "docs/other-folder/"];
    state.objects = [
      {
        key: "docs/leaf-a.txt",
        size: 0,
        last_modified: "2024-01-02T00:00:00Z",
        is_folder: false,
      },
      {
        key: "docs/leaf-b.txt",
        size: 10,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "docs/other.txt",
        size: 25,
        last_modified: "2024-01-03T00:00:00Z",
        is_folder: false,
      },
    ];

    browser.renderObjectTable();
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>("#object-tbody .object-row"),
    );
    expect(rows).toHaveLength(3);
    expect(rows[0].dataset.prefix).toBe("docs/leaf-folder/");
    expect(rows[1].dataset.key).toBe("docs/leaf-b.txt");
    expect(rows[2].dataset.key).toBe("docs/leaf-a.txt");
    expect(
      (document.getElementById("load-more-row") as HTMLDivElement).style
        .display,
    ).toBe("");
    // Size cells carry no data-bar gradient: the bar read as a rendering fault.
    expect(
      (rows[1].querySelector(".object-size") as HTMLElement).getAttribute(
        "style",
      ),
    ).toBe(null);
    expect(
      (rows[2].querySelector(".object-size") as HTMLElement).getAttribute(
        "style",
      ),
    ).toBe(null);

    state.hasMore = false;
    browser.renderObjectTable();
    expect(
      (document.getElementById("load-more-row") as HTMLDivElement).style
        .display,
    ).toBe("none");
  });

  it("uses sorted filtered rows for ranges, including virtualized rows", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.sortColumn = "size";
    state.sortAsc = true;
    state.filterText = "match";
    state.objects = Array.from({ length: 260 }, (_, index) => ({
      key: `match-${String(260 - index).padStart(3, "0")}.txt`,
      size: 260 - index,
      last_modified: "2024-01-01T00:00:00Z",
      is_folder: false,
    }));
    state.objects.push({
      key: "other.txt",
      size: 0,
      last_modified: "2024-01-01T00:00:00Z",
      is_folder: false,
    });

    browser.renderObjectTable();
    const visible = browser.getVisibleSelectableEntries();
    expect(visible).toHaveLength(260);
    expect(visible[0]).toEqual(fileEntry("match-001.txt"));
    expect(visible.at(-1)).toEqual(fileEntry("match-260.txt"));

    browser.handleRowClick(
      visible[0],
      new MouseEvent("click", { bubbles: true }),
    );
    browser.handleRowClick(
      visible.at(-1)!,
      new MouseEvent("click", { bubbles: true, shiftKey: true }),
    );
    expect(state.selectedKeys.size).toBe(260);
    expect(
      (document.getElementById("batch-count") as HTMLSpanElement).textContent,
    ).toContain("260 files selected");
  });

  it("selects the clicked row when the Shift anchor is filtered away", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.objects = [
      {
        key: "anchor.txt",
        size: 1,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "clicked.txt",
        size: 2,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "middle.txt",
        size: 3,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
    ];
    browser.renderObjectTable();
    browser.handleRowClick(
      fileEntry("anchor.txt"),
      new MouseEvent("click", { bubbles: true }),
    );
    state.filterText = "clicked";
    browser.renderObjectTable();
    browser.handleRowClick(
      fileEntry("clicked.txt"),
      new MouseEvent("click", { bubbles: true, shiftKey: true }),
    );

    expect([...state.selectedKeys]).toEqual(["clicked.txt"]);
  });

  it("keeps shift ranges aligned with ascending and descending sort orders", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    const objects = [
      {
        key: "z.txt",
        size: 30,
        last_modified: "2024-03-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "m.txt",
        size: 20,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "a.txt",
        size: 10,
        last_modified: "2024-02-01T00:00:00Z",
        is_folder: false,
      },
    ];
    const scenarios: Array<{
      column: "name" | "size" | "modified";
      asc: boolean;
      expected: string[];
    }> = [
      {
        column: "name",
        asc: true,
        expected: ["a.txt", "m.txt", "z.txt"],
      },
      {
        column: "name",
        asc: false,
        expected: ["z.txt", "m.txt", "a.txt"],
      },
      {
        column: "modified",
        asc: true,
        expected: ["m.txt", "a.txt", "z.txt"],
      },
      {
        column: "modified",
        asc: false,
        expected: ["z.txt", "a.txt", "m.txt"],
      },
      {
        column: "size",
        asc: false,
        expected: ["z.txt", "m.txt", "a.txt"],
      },
    ];

    for (const scenario of scenarios) {
      state.sortColumn = scenario.column;
      state.sortAsc = scenario.asc;
      state.filterText = "";
      state.objects = objects.map((object) => ({ ...object }));
      state.selectedKeys.clear();
      browser.setLastClickedEntry(null);
      browser.renderObjectTable();

      const ordered = browser.getVisibleSelectableEntries();
      expect(ordered.map((entry) => entry.key)).toEqual(scenario.expected);
      browser.handleRowClick(
        ordered[0],
        new MouseEvent("click", { bubbles: true }),
      );
      browser.handleRowClick(
        ordered.at(-1)!,
        new MouseEvent("click", { bubbles: true, shiftKey: true }),
      );
      expect([...state.selectedKeys].sort()).toEqual(
        [...scenario.expected].sort(),
      );
    }
  });

  it("retains hidden selection while select-all changes matching rows", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.filterText = "txt";
    state.prefixes = ["txt-folder/", "hidden-folder/"];
    state.objects = [
      {
        key: "visible.txt",
        size: 1,
        last_modified: "",
        is_folder: false,
      },
      {
        key: "hidden.json",
        size: 1,
        last_modified: "",
        is_folder: false,
      },
    ];
    browser.renderObjectTable();
    // Idle filter status names matching and loaded counts and explains scope.
    expect(
      (document.getElementById("batch-count") as HTMLSpanElement).textContent,
    ).toContain("1 folder, 1 file matching · 2 folders, 2 files loaded");
    expect(
      (document.getElementById("batch-count") as HTMLSpanElement).textContent,
    ).toContain("Filter searches loaded listing only");
    // Selection is retained across filters; hidden rows stay selected.
    state.selectedKeys.add("hidden.json");
    browser.updateSelectionUI();
    expect(state.selectedKeys.has("hidden.json")).toBe(true);
    browser.pruneStaleSelection();
    expect(state.selectedKeys.has("hidden.json")).toBe(true);
    expect(
      (document.getElementById("batch-count") as HTMLSpanElement).textContent,
    ).toContain("1 hidden by filter");
    const batchCount = document.getElementById(
      "batch-count",
    ) as HTMLSpanElement;
    expect(batchCount.dataset.compactCount).toBe("1 selected · 1 hidden");
    expect(batchCount.getAttribute("aria-label")).toContain(
      "1 hidden by filter",
    );
    browser.handleSelectAll(true);
    expect(
      (await import("../app-selection.ts"))
        .getSelectionEntries()
        .map((entry) => `${entry.kind}:${entry.key}`)
        .sort(),
    ).toEqual(["file:hidden.json", "file:visible.txt", "folder:txt-folder/"]);

    // Select-all only changes matching loaded entries; hidden selection stays
    // selected when the matching rows are cleared.
    browser.handleSelectAll(false);
    expect(state.selectedKeys.has("hidden.json")).toBe(true);
    expect(state.selectedKeys.has("visible.txt")).toBe(false);
    expect(state.selectedPrefixes.has("txt-folder/")).toBe(false);
  });

  it("uses folder and file wording for SFTP listings and S3 wording otherwise", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    document.body.insertAdjacentHTML(
      "beforeend",
      `<div id="listing-cap-notice" hidden></div>`,
    );
    state.objects = [
      { key: "a.txt", size: 1, last_modified: "", is_folder: false },
    ];
    state.listingCapped = true;
    const filter = document.getElementById("filter-input") as HTMLInputElement;
    const notice = document.getElementById("listing-cap-notice");

    state.protocol = "sftp";
    browser.renderObjectTable();
    expect(filter.getAttribute("aria-label")).toBe("Filter files");
    expect(notice?.textContent).toContain("Narrow the folder path");
    expect(notice?.textContent).not.toContain("prefix");

    state.protocol = "s3";
    browser.renderObjectTable();
    expect(filter.getAttribute("aria-label")).toBe("Filter objects");
    expect(notice?.textContent).toContain(
      "Narrow the prefix to reach the rest.",
    );
  });

  it("names the sidebar, filter, grid and section for SFTP and restores the S3 words", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.objects = [
      { key: "a.txt", size: 1, last_modified: "", is_folder: false },
    ];
    const readLabels = () => {
      const backdrop = document.getElementById("sidebar-backdrop");
      const clear = document.getElementById("filter-clear");
      return {
        backdrop: backdrop?.getAttribute("aria-label"),
        clearTitle: clear?.getAttribute("title"),
        clearLabel: clear?.getAttribute("aria-label"),
        grid: document
          .querySelector(".object-table")
          ?.getAttribute("aria-label"),
        section: document
          .querySelector("section.content")
          ?.getAttribute("aria-label"),
      };
    };

    state.protocol = "sftp";
    browser.renderBucketList();
    browser.renderObjectTable();
    expect(readLabels()).toEqual({
      backdrop: "Close server sidebar",
      clearTitle: "Clear file filter",
      clearLabel: "Clear file filter",
      grid: "Files",
      section: "File browser",
    });

    state.protocol = "s3";
    browser.renderBucketList();
    browser.renderObjectTable();
    expect(readLabels()).toEqual({
      backdrop: "Close bucket sidebar",
      clearTitle: "Clear object filter",
      clearLabel: "Clear object filter",
      grid: "Objects",
      section: "Object browser",
    });
  });

  it("updates sort indicators and handles empty state", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.objects = [
      {
        key: "a.txt",
        size: 5,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "b.txt",
        size: 1,
        last_modified: "2024-01-03T00:00:00Z",
        is_folder: false,
      },
    ];
    browser.renderObjectTable();

    // Size starts largest-first; a second click flips it to ascending.
    browser.toggleSort("size");
    expect(
      (document.getElementById("sort-size") as HTMLElement).innerHTML,
    ).not.toBe("");
    expect(
      (
        document.querySelector('th[data-sort="size"]') as HTMLElement
      ).getAttribute("aria-sort"),
    ).toBe("descending");
    browser.toggleSort("size");
    expect(
      (
        document.querySelector('th[data-sort="size"]') as HTMLElement
      ).getAttribute("aria-sort"),
    ).toBe("ascending");

    state.objects = [];
    state.prefixes = [];
    browser.renderObjectTable();
    // The listing is the bucket root here, so the copy names the bucket.
    expect(
      (document.getElementById("object-tbody") as HTMLElement).textContent,
    ).toContain("This bucket is empty");

    browser.showEmptyState();
    expect(
      (document.getElementById("object-panel") as HTMLDivElement).style.display,
    ).toBe("none");
    expect(
      (document.getElementById("bucket-list") as HTMLUListElement).innerHTML,
    ).toBe("");
  });

  it("covers descending prefix sort, zero-size bars, and singular count labels", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.sortAsc = false;
    state.prefixes = ["docs/a/", "docs/z/"];
    state.objects = [
      {
        key: "docs/only.txt",
        size: 0,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
    ];

    browser.renderObjectTable();
    const rows = Array.from(
      document.querySelectorAll<HTMLElement>("#object-tbody .object-row"),
    );
    expect(rows[0].dataset.prefix).toBe("docs/z/");
    expect(rows[1].dataset.prefix).toBe("docs/a/");
    expect(rows[2].dataset.key).toBe("docs/only.txt");
    expect(
      (rows[2].querySelector(".object-size") as HTMLElement).getAttribute(
        "style",
      ),
    ).toBe(null);
    expect(
      (document.getElementById("statusbar-count") as HTMLSpanElement)
        .textContent,
    ).toContain("1 file");
  });

  it("handles missing selection and count/status elements", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    document.getElementById("select-all")?.remove();
    document.getElementById("statusbar-count")?.remove();
    document.getElementById("object-count")?.remove();
    state.prefixes = ["folder/"];
    state.objects = [
      {
        key: "single.txt",
        size: 1,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
    ];

    expect(() => browser.renderObjectTable()).not.toThrow();
    document.getElementById("status")?.remove();
    expect(() => browser.showEmptyState()).not.toThrow();
  });

  it("separates visual repaint from semantic inspector selection sync", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.objects = [
      {
        key: "selected.txt",
        size: 10,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
      {
        key: "other.txt",
        size: 20,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
    ];
    state.selectedKeys.add("selected.txt");

    browser.renderObjectTable();
    expect(syncInspectorMock).toHaveBeenCalledTimes(1);
    const selectionSnapshot = syncInspectorMock.mock
      .calls[0]?.[0] as readonly SelectionEntry[];
    expect(selectionSnapshot).toEqual([fileEntry("selected.txt")]);

    browser.updateSelectionUI();
    browser.renderObjectTable();
    browser.toggleSort("size");
    expect(syncInspectorMock).toHaveBeenCalledTimes(1);

    state.objects[0].size = 11;
    browser.renderObjectTable();
    expect(syncInspectorMock).toHaveBeenCalledTimes(2);

    browser.invalidateInspectorSelectionSync();
    browser.renderObjectTable();
    expect(syncInspectorMock).toHaveBeenCalledTimes(3);

    state.filterText = "other";
    browser.renderObjectTable();
    // Filtering hides but retains selection.
    expect(state.selectedKeys.size).toBe(1);
    expect(state.selectedKeys.has("selected.txt")).toBe(true);
    // Retained selection keeps the inspector signature stable: no resync.
    expect(syncInspectorMock).toHaveBeenCalledTimes(3);
    expect(selectionSnapshot).toEqual([fileEntry("selected.txt")]);
  });

  it("benchmarks a 50k-object virtual window with bounded keyed DOM work", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    const panel = document.getElementById("object-panel") as HTMLDivElement;
    Object.defineProperty(panel, "clientHeight", {
      configurable: true,
      value: 360,
    });
    state.objects = Array.from({ length: 50_000 }, (_, index) => ({
      key: `file-${String(index).padStart(5, "0")}.txt`,
      size: index,
      last_modified: "2024-01-01T00:00:00Z",
      is_folder: false,
    }));

    const started = performance.now();
    browser.renderObjectTable();
    const elapsedMs = performance.now() - started;
    const initialRows = document.querySelectorAll("#object-tbody .object-row");
    expect(initialRows.length).toBeLessThanOrEqual(30);
    expect(
      document.querySelector(".object-table")?.getAttribute("aria-rowcount") ??
        document.querySelector("table")?.getAttribute("aria-rowcount"),
    ).toBe("50001");
    expect(elapsedMs).toBeLessThan(5_000);

    const retained = document.querySelector<HTMLElement>(
      '[data-key="file-00010.txt"]',
    );
    panel.scrollTop = 5 * 36;
    browser.renderObjectTable();
    expect(document.querySelector('[data-key="file-00010.txt"]')).toBe(
      retained,
    );
    retained?.focus();

    panel.scrollTop = 50_000 * 36;
    browser.renderObjectTable();
    const finalRows = document.querySelectorAll("#object-tbody .object-row");
    expect(finalRows.length).toBeLessThanOrEqual(30);
    expect(document.querySelector('[data-key="file-49999.txt"]')).toBeTruthy();
    expect(
      document
        .querySelector('[data-key="file-49999.txt"]')
        ?.getAttribute("aria-rowindex"),
    ).toBe("50001");
    expect(
      (document.activeElement as HTMLElement | null)?.classList.contains(
        "object-row",
      ),
    ).toBe(true);

    state.objects = state.objects.slice(0, 300);
    browser.renderObjectTable();
    const shrunkRows = document.querySelectorAll("#object-tbody .object-row");
    expect(shrunkRows.length).toBeGreaterThan(0);
    expect(shrunkRows.length).toBeLessThanOrEqual(30);
    expect(document.querySelector('[data-key="file-00299.txt"]')).toBeTruthy();
    expect(
      (document.activeElement as HTMLElement | null)?.classList.contains(
        "object-row",
      ),
    ).toBe(true);
  });

  it("resets the inspector selection sync on invalidation (H6)", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    const inspector = await import("../inspector.ts");
    state.objects = [
      {
        key: "same.txt",
        size: 1,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
    ];
    state.selectedKeys.add("same.txt");
    browser.renderObjectTable();
    expect(syncInspectorMock).toHaveBeenCalled();
    expect(inspector.resetInspectorSelectionSync).toHaveBeenCalledTimes(0);
    browser.invalidateInspectorSelectionSync();
    expect(inspector.resetInspectorSelectionSync).toHaveBeenCalledTimes(1);
    browser.renderObjectTable();
    expect(syncInspectorMock.mock.calls.length).toBeGreaterThan(1);
  });

  it("ignores filter renders while the skeleton is loading (H7)", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.objects = [
      {
        key: "old.txt",
        size: 1,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
    ];
    browser.renderObjectTable();
    browser.renderObjectTableSkeleton(1);
    const panel = document.getElementById("object-panel") as HTMLElement;
    expect(panel.getAttribute("aria-busy")).toBe("true");
    // The debounced filter path must not clear the loading guard.
    const bridge = await import("../layout-render-bridge.ts");
    state.filterText = "old";
    bridge.renderObjectTableFromLayout();
    expect(panel.getAttribute("aria-busy")).toBe("true");
    // A listing commit still renders and clears it.
    browser.renderObjectTable();
    expect(panel.getAttribute("aria-busy")).toBe("false");
  });

  it("does not act on stale rows while loading (H8)", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.objects = [
      {
        key: "a.txt",
        size: 1,
        last_modified: "2024-01-01T00:00:00Z",
        is_folder: false,
      },
    ];
    browser.renderObjectTable();
    browser.renderObjectTableSkeleton(1);
    const row = document.querySelector<HTMLElement>(
      "#object-tbody .object-row",
    );
    expect(row).toBeTruthy();
    expect(() =>
      row!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
          cancelable: true,
        }),
      ),
    ).not.toThrow();
    expect(state.selectedKeys.size).toBe(0);
  });

  it("flushes location through a bubbling event (M1)", async () => {
    const browser = await import("../browser.ts");
    const seen: string[] = [];
    window.addEventListener(browser.LOCATION_FLUSH_EVENT, () =>
      seen.push("flushed"),
    );
    // Any real navigation dispatches the flush before the bucket changes.
    await browser
      .navigateToLocationPath("other-bucket/")
      .catch(() => undefined);
    expect(seen.length).toBeGreaterThan(0);
  });

  it("renders scroll spacers for > 250 buckets so scrolling reaches tail buckets (H15)", async () => {
    const scrollWrap = document.createElement("div");
    const list = document.getElementById("bucket-list") as HTMLElement;
    list.replaceWith(scrollWrap);
    scrollWrap.appendChild(list);

    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.buckets = Array.from({ length: 400 }, (_, i) => ({
      name: `bucket-${String(i).padStart(3, "0")}`,
      creation_date: "",
    }));
    browser.renderBucketList();

    expect(list.querySelector('[data-bucket="bucket-000"]')).not.toBeNull();
    expect(list.querySelector('[data-bucket="bucket-399"]')).toBeNull();

    // Simulate scrolling down to the end of the bucket list.
    scrollWrap.scrollTop = 32 * 350;
    scrollWrap.dispatchEvent(new Event("scroll"));

    expect(list.querySelector<HTMLElement>(".list__spacer")).not.toBeNull();
    expect(list.querySelector('[data-bucket="bucket-399"]')).not.toBeNull();
  });

  it("updates the sidebar-toggle icon between server and database for SFTP vs S3", async () => {
    const browser = await import("../browser.ts");
    const { state } = await import("../state.ts");
    state.connected = true;
    state.protocol = "sftp";
    state.buckets = [{ name: "files.example.test", creation_date: "" }];
    browser.renderBucketList();

    expect(
      document
        .querySelector("#sidebar-toggle .lucide-icon")
        ?.getAttribute("data-icon"),
    ).toBe("server");

    state.protocol = "s3";
    browser.renderBucketList();
    expect(
      document
        .querySelector("#sidebar-toggle .lucide-icon")
        ?.getAttribute("data-icon"),
    ).toBe("database");
  });
});

describe("failed restore presentation", () => {
  beforeEach(async () => {
    vi.resetModules();
    renderFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.browserVisible = true;
    state.protocol = "s3";
    state.connectionId = "conn-1";
    state.connectionIdentity = "ident-1";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "left/";
  });

  it("ends the skeleton and busy state before showing Retry", async () => {
    const browser = await import("../browser.ts");
    const panel = document.getElementById("object-panel") as HTMLElement;

    browser.prepareTabListingRestore();
    expect(panel.getAttribute("aria-busy")).toBe("true");
    expect(
      document.querySelectorAll("#object-tbody .object-row--skeleton").length,
    ).toBeGreaterThan(0);

    browser.renderObjectTable();
    browser.reportNavFailure("Failed to open this tab's location.", () => {});

    expect(panel.getAttribute("aria-busy")).toBe("false");
    expect(
      document.querySelectorAll("#object-tbody .object-row--skeleton").length,
    ).toBe(0);
    expect(
      document.querySelector("#object-tbody [data-nav-error]"),
    ).not.toBeNull();
    expect(
      document.querySelector("#object-tbody [data-table-placeholder]"),
    ).toBeNull();
    expect(
      document.querySelector("#object-tbody [data-nav-error] button")
        ?.textContent,
    ).toBe("Retry");
  });
});
