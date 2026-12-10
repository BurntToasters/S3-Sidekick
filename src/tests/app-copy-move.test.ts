import { beforeEach, describe, expect, it, vi } from "vitest";

const mockEnqueueCopyMoveEntries = vi.fn();
const mockShowConfirm = vi.fn<(...args: unknown[]) => Promise<boolean>>();
const mockInvoke = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const mockClearSelection = vi.fn();
const mockSftpListDir = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const mockSftpRename = vi.fn<(...args: unknown[]) => Promise<unknown>>();

/** Mirrors the transfers.ts EnqueueResult for an accepted batch. */
function acceptedEnqueue(entries: unknown[]): {
  accepted: boolean;
  count: number;
} {
  return { accepted: true, count: entries.length };
}

vi.mock("../transfers.ts", () => ({
  enqueueCopyMoveEntries: (...args: unknown[]) =>
    mockEnqueueCopyMoveEntries(...args),
}));

vi.mock("../browser.ts", () => ({
  clearSelection: (...args: unknown[]) => mockClearSelection(...args),
}));

vi.mock("../dialogs.ts", () => ({
  showConfirm: (...args: unknown[]) => mockShowConfirm(...args),
  showConfirmWithCheckbox: (...args: unknown[]) =>
    mockShowConfirm(...args).then((confirmed) => ({
      confirmed,
      checked: false,
    })),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock("../sftp-commands.ts", () => ({
  sftpListDir: (...args: unknown[]) => mockSftpListDir(...args),
  sftpRename: (...args: unknown[]) => mockSftpRename(...args),
}));

function renderCopyMoveFixture(): void {
  document.body.innerHTML = `
    <div id="copy-move-overlay">
      <h2 id="copy-move-heading">Copy / move</h2>
      <p id="copy-move-desc"></p>
      <select id="copy-move-bucket"></select>
      <label for="copy-move-path"></label>
      <input id="copy-move-path" />
      <button id="copy-move-copy-btn"></button>
      <button id="copy-move-move-btn"></button>
      <button id="copy-move-cancel"></button>
      <button id="copy-move-close"></button>
      <div id="copy-move-recent-wrap" hidden>
        <div id="copy-move-recent-list"></div>
      </div>
      <div id="copy-move-browser" hidden></div>
      <button id="copy-move-browse-toggle"></button>
      <div id="copy-move-browser-crumbs"></div>
      <div id="copy-move-browser-list"></div>
    </div>
    <span id="status"></span>
  `;
  const overlay = document.getElementById("copy-move-overlay");
  if (overlay) {
    overlay.insertAdjacentHTML(
      "beforeend",
      '<p id="copy-move-error" role="alert" hidden></p><p id="copy-move-move-reason" hidden></p>',
    );
  }
}

describe("copy/move chooser account binding", () => {
  beforeEach(async () => {
    vi.resetModules();
    mockEnqueueCopyMoveEntries.mockReset().mockImplementation(acceptedEnqueue);
    mockShowConfirm.mockReset();
    mockInvoke.mockReset();
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return false;
      if (cmd === "list_objects") {
        return {
          objects: [],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      return undefined;
    });
    localStorage.clear();
    renderCopyMoveFixture();

    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "conn-1";
    state.connectionIdentity = "ident-1";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.buckets = [{ name: "bucket-a", creation_date: "" }];
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    state.currentSettings.conflictPolicy = "replace";
    state.conditionalDeleteSupported = true;
  });

  it("queues against the snapshot identity captured when the dialog opened", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            sourceBucket: "bucket-a",
            sourceKey: "docs/file.txt",
            destinationBucket: "bucket-a",
            destinationKey: "archive/file.txt",
          }),
        ],
        {
          bucket: "bucket-a",
          connectionId: "conn-1",
          connectionIdentity: "ident-1",
        },
      );
    });
  });

  it("aborts when the session changes before copy is submitted", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    const { state } = await import("../state.ts");
    state.connectionId = "conn-2";
    state.connectionIdentity = "ident-2";
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(document.getElementById("status")?.textContent).toContain(
        "connection or selection changed",
      );
    });
    expect(mockEnqueueCopyMoveEntries).not.toHaveBeenCalled();
  });

  it("queues moves without offering an unversioned deletion override", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-move-btn") as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
        [expect.objectContaining({ operation: "move" })],
        expect.anything(),
      );
    });
    expect(mockShowConfirm).not.toHaveBeenCalled();
    expect(
      localStorage.getItem("s3-sidekick.move-unversioned-warning.v1"),
    ).toBeNull();
  });
});

describe("copy/move validation", () => {
  beforeEach(async () => {
    vi.resetModules();
    mockEnqueueCopyMoveEntries.mockReset().mockImplementation(acceptedEnqueue);
    mockShowConfirm.mockReset();
    mockInvoke.mockReset();
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return false;
      if (cmd === "list_objects") {
        return {
          objects: [],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      return undefined;
    });
    localStorage.clear();
    renderCopyMoveFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "conn-1";
    state.connectionIdentity = "ident-1";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.buckets = [{ name: "bucket-a", creation_date: "" }];
    state.objects = [];
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    state.currentSettings.conflictPolicy = "ask";
    state.createOnlyCapabilities = {
      put_object: true,
      complete_multipart: true,
      copy_object: true,
    };
  });

  it("rejects an empty destination path", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "   ";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(document.getElementById("copy-move-error")?.textContent).toContain(
        "Destination path is required",
      );
    });
    expect(document.getElementById("status")?.textContent).toBe("");
    expect(mockEnqueueCopyMoveEntries).not.toHaveBeenCalled();
  });

  it("skips a single file when the destination exists and user skips", async () => {
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return true;
      if (cmd === "list_objects") {
        return {
          objects: [],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      return undefined;
    });
    mockShowConfirm.mockResolvedValue(false);
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(document.getElementById("status")?.textContent).toContain(
        "Skipped",
      );
    });
    expect(mockEnqueueCopyMoveEntries).not.toHaveBeenCalled();
  });

  it("cancels a single file when unguarded write is declined", async () => {
    const { state } = await import("../state.ts");
    state.createOnlyCapabilities = {
      put_object: false,
      complete_multipart: false,
      copy_object: false,
    };
    mockShowConfirm.mockResolvedValue(false);
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(document.getElementById("status")?.textContent).toContain(
        "unconditional write was not authorized",
      );
    });
    expect(mockEnqueueCopyMoveEntries).not.toHaveBeenCalled();
  });

  it("queues overwrite true when policy is replace and destination exists", async () => {
    const { state } = await import("../state.ts");
    state.currentSettings.conflictPolicy = "replace";
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return true;
      if (cmd === "list_objects") {
        return {
          objects: [],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      return undefined;
    });
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
        [expect.objectContaining({ overwrite: true })],
        expect.anything(),
      );
    });
    expect(mockShowConfirm).not.toHaveBeenCalled();
  });

  it("includes known source size in the queued entry", async () => {
    const { state } = await import("../state.ts");
    state.objects = [
      { key: "docs/file.txt", size: 42, last_modified: "", is_folder: false },
    ];
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
        [expect.objectContaining({ size: 42 })],
        expect.anything(),
      );
    });
  });

  it("labels single file vs multi-select destinations", async () => {
    const { state } = await import("../state.ts");
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    expect(
      document.querySelector('label[for="copy-move-path"]')?.textContent,
    ).toBe("Destination key");
    expect(
      (document.getElementById("copy-move-desc") as HTMLElement).textContent,
    ).toContain("File:");

    state.selectedKeys.clear();
    state.selectedKeys.add("docs/a.txt");
    state.selectedKeys.add("docs/b.txt");
    state.selectedPrefixes.add("docs/folder/");
    openCopyMoveDialog();
    expect(
      (document.getElementById("copy-move-desc") as HTMLElement).textContent,
    ).toContain("2 files");
    expect(
      (document.getElementById("copy-move-desc") as HTMLElement).textContent,
    ).toContain("1 folder");
    expect(
      document.querySelector('label[for="copy-move-path"]')?.textContent,
    ).toBe("Destination prefix");
  });

  it("falls back to the current bucket when no buckets are listed", async () => {
    const { state } = await import("../state.ts");
    state.buckets = [];
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    const select = document.getElementById(
      "copy-move-bucket",
    ) as HTMLSelectElement;
    expect(select.options.length).toBe(1);
    expect(select.value).toBe("bucket-a");
  });

  it("close and cancel buttons dismiss the dialog", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    const overlay = document.getElementById(
      "copy-move-overlay",
    ) as HTMLDivElement;
    expect(overlay.classList.contains("active")).toBe(true);
    (document.getElementById("copy-move-cancel") as HTMLButtonElement).click();
    expect(overlay.classList.contains("active")).toBe(false);
    openCopyMoveDialog();
    (document.getElementById("copy-move-close") as HTMLButtonElement).click();
    expect(overlay.classList.contains("active")).toBe(false);
  });
});

describe("copy/move conflict routing", () => {
  beforeEach(async () => {
    vi.resetModules();
    mockEnqueueCopyMoveEntries.mockReset().mockImplementation(acceptedEnqueue);
    mockShowConfirm.mockReset();
    mockInvoke.mockReset();
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return false;
      if (cmd === "list_objects") {
        return {
          objects: [],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      return undefined;
    });
    localStorage.clear();
    renderCopyMoveFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "conn-1";
    state.connectionIdentity = "ident-1";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.buckets = [{ name: "bucket-a", creation_date: "" }];
    state.objects = [];
    state.selectedKeys.clear();
    state.currentSettings.conflictPolicy = "ask";
    state.createOnlyCapabilities = {
      put_object: true,
      complete_multipart: true,
      copy_object: true,
    };
  });

  it("queues multi-file destinations under a normalized prefix", async () => {
    const { state } = await import("../state.ts");
    state.selectedKeys.add("docs/a.txt");
    state.selectedKeys.add("docs/b.txt");
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalled();
    });
    const entries = mockEnqueueCopyMoveEntries.mock.calls[0][0] as Array<{
      destinationKey: string;
    }>;
    expect(entries).toHaveLength(2);
    expect(entries[0].destinationKey).toBe("archive/a.txt");
    expect(entries[1].destinationKey).toBe("archive/b.txt");
  });

  it("counts skipped files and folders in a mixed batch", async () => {
    const { state } = await import("../state.ts");
    state.selectedKeys.add("docs/a.txt");
    state.selectedKeys.add("docs/b.txt");
    state.selectedPrefixes.add("docs/folder/");
    mockInvoke.mockImplementation(async (cmd, args) => {
      if (cmd === "object_exists") {
        const key = (args as { key?: string }).key ?? "";
        return key.endsWith("a.txt");
      }
      if (cmd === "list_objects") {
        const prefix = (args as { prefix?: string }).prefix ?? "";
        if (prefix.includes("folder")) {
          return {
            objects: [{ key: "bucket-a/docs/folder/x" }],
            prefixes: [],
            truncated: false,
            next_continuation_token: "",
          };
        }
        return {
          objects: [],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      return undefined;
    });
    mockShowConfirm.mockResolvedValue(false);
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalled();
    });
    const entries = mockEnqueueCopyMoveEntries.mock.calls[0][0] as unknown[];
    expect(entries).toHaveLength(1);
    await vi.waitFor(() => {
      expect(document.getElementById("status")?.textContent).toContain(
        "Skipped 2",
      );
    });
  });

  it("creates a lone folder without conflict as overwrite when policy is replace", async () => {
    const { state } = await import("../state.ts");
    state.currentSettings.conflictPolicy = "replace";
    state.selectedPrefixes.add("docs/folder/");
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
        [expect.objectContaining({ overwrite: true })],
        expect.anything(),
      );
    });
  });

  it("accepts unguarded folder creation when consent is given", async () => {
    const { state } = await import("../state.ts");
    state.selectedPrefixes.add("docs/folder/");
    state.createOnlyCapabilities = {
      put_object: false,
      complete_multipart: false,
      copy_object: false,
    };
    mockShowConfirm.mockResolvedValue(true);
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
        [expect.objectContaining({ overwrite: true })],
        expect.anything(),
      );
    });
  });

  it("cancels folder creation when unguarded consent is declined", async () => {
    const { state } = await import("../state.ts");
    state.selectedPrefixes.add("docs/folder/");
    state.createOnlyCapabilities = {
      put_object: false,
      complete_multipart: false,
      copy_object: false,
    };
    mockShowConfirm.mockResolvedValue(false);
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(document.getElementById("status")?.textContent).toContain(
        "unconditional writes were not authorized",
      );
    });
    expect(mockEnqueueCopyMoveEntries).not.toHaveBeenCalled();
  });

  it("skips conflicting folders under skip policy without prompting", async () => {
    const { state } = await import("../state.ts");
    state.currentSettings.conflictPolicy = "skip";
    state.selectedPrefixes.add("docs/folder/");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "list_objects") {
        return {
          objects: [{ key: "x" }],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      return undefined;
    });
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(document.getElementById("status")?.textContent).toContain(
        "all conflicts were skipped",
      );
    });
    expect(mockEnqueueCopyMoveEntries).not.toHaveBeenCalled();
    expect(mockShowConfirm).not.toHaveBeenCalled();
  });

  it("replaces conflicting folders when the user confirms", async () => {
    const { state } = await import("../state.ts");
    state.selectedPrefixes.add("docs/folder/");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "list_objects") {
        return {
          objects: [{ key: "x" }],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      return undefined;
    });
    mockShowConfirm.mockResolvedValue(true);
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
        [expect.objectContaining({ overwrite: true })],
        expect.anything(),
      );
    });
  });

  it("treats folder existence probe errors as conflicts", async () => {
    const { state } = await import("../state.ts");
    state.currentSettings.conflictPolicy = "replace";
    state.selectedPrefixes.add("docs/folder/");
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "list_objects") throw new Error("throttled");
      return undefined;
    });
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
        [expect.objectContaining({ overwrite: true })],
        expect.anything(),
      );
    });
  });

  it("maps enqueue failures to user-facing messages", async () => {
    mockEnqueueCopyMoveEntries.mockImplementation(() => {
      throw new Error("403 Forbidden");
    });
    const { state } = await import("../state.ts");
    state.selectedKeys.add("docs/file.txt");
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(document.getElementById("status")?.textContent).toContain(
        "Access denied",
      );
    });
  });

  it("remembers successful destinations for later picks", async () => {
    const { state } = await import("../state.ts");
    state.selectedKeys.add("docs/file.txt");
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalled();
    });
    const raw = localStorage.getItem(
      "s3-sidekick.recent-copy-move-destinations.v1",
    );
    // Recents store the destination folder, not the full key.
    expect(raw).toContain('"path":"archive/"');
    expect(raw).toContain('"protocol":"s3"');
  });
});

describe("copy/move browser and recents", () => {
  beforeEach(async () => {
    vi.resetModules();
    mockEnqueueCopyMoveEntries.mockReset().mockImplementation(acceptedEnqueue);
    mockShowConfirm.mockReset();
    mockInvoke.mockReset();
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return false;
      if (cmd === "list_objects") {
        return {
          objects: [],
          prefixes: [],
          truncated: false,
          next_continuation_token: "",
        };
      }
      return undefined;
    });
    localStorage.clear();
    renderCopyMoveFixture();
    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "conn-1";
    state.connectionIdentity = "ident-1";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.buckets = [{ name: "bucket-a", creation_date: "" }];
    state.objects = [];
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    state.currentSettings.conflictPolicy = "ask";
    state.createOnlyCapabilities = {
      put_object: true,
      complete_multipart: true,
      copy_object: true,
    };
  });

  it("hides recents when storage holds invalid JSON", async () => {
    localStorage.setItem(
      "s3-sidekick.recent-copy-move-destinations.v1",
      "{bad json",
    );
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    expect(
      (document.getElementById("copy-move-recent-wrap") as HTMLElement).hidden,
    ).toBe(true);
  });

  it("hides recents when storage holds a non-array payload", async () => {
    localStorage.setItem(
      "s3-sidekick.recent-copy-move-destinations.v1",
      JSON.stringify({ bucket: "bucket-a", path: "x" }),
    );
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    expect(
      (document.getElementById("copy-move-recent-wrap") as HTMLElement).hidden,
    ).toBe(true);
  });

  it("renders recent destinations with preferred bucket first", async () => {
    localStorage.setItem(
      "s3-sidekick.recent-copy-move-destinations.v1",
      JSON.stringify([
        { bucket: "bucket-b", path: "other/" },
        { bucket: "bucket-a", path: "archive/" },
        { bucket: "", path: "" },
        { bucket: "bucket-a", path: "archive/" },
      ]),
    );
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    const wrap = document.getElementById(
      "copy-move-recent-wrap",
    ) as HTMLElement;
    expect(wrap.hidden).toBe(false);
    const items = Array.from(
      document.querySelectorAll(".copy-move-recent-item"),
    ).map((el) => el.textContent);
    expect(items[0]).toContain("bucket-a/archive/");
    (items[0]
      ? (document.querySelector(".copy-move-recent-item") as HTMLButtonElement)
      : null
    )?.click();
    expect(
      (document.getElementById("copy-move-path") as HTMLInputElement).value,
    ).toBe("archive/file.txt");
  });

  it("browses subfolders and picks a destination on click", async () => {
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return false;
      if (cmd === "list_objects") {
        return {
          objects: [],
          prefixes: ["docs/sub/"],
          truncated: false,
          next_continuation_token: "",
        };
      }
      return undefined;
    });
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (
      document.getElementById("copy-move-browse-toggle") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(document.querySelector(".copy-move-folder-item")).not.toBeNull();
    });
    expect(
      (document.getElementById("copy-move-browser-crumbs") as HTMLElement)
        .textContent,
    ).toContain("docs");
    (
      document.querySelector(".copy-move-folder-item") as HTMLButtonElement
    ).click();
    expect(
      (document.getElementById("copy-move-path") as HTMLInputElement).value,
    ).toBe("docs/sub/file.txt");
  });

  it("shows an empty state when a folder has no subfolders", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (
      document.getElementById("copy-move-browse-toggle") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(
        (document.getElementById("copy-move-browser-list") as HTMLElement)
          .textContent,
      ).toContain("No subfolders");
    });
  });

  it("shows a failure state when folder listing fails", async () => {
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "list_objects") throw new Error("boom");
      return false;
    });
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (
      document.getElementById("copy-move-browse-toggle") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(
        (document.getElementById("copy-move-browser-list") as HTMLElement)
          .textContent,
      ).toContain("Failed to load folders");
    });
  });

  it("does not prefill the source location as the destination", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    expect(
      (document.getElementById("copy-move-path") as HTMLInputElement).value,
    ).not.toBe("docs/file.txt");
  });

  it("blocks a destination equal to the source inline without queuing", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "docs/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();

    const error = document.getElementById("copy-move-error") as HTMLElement;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("source and destination");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockEnqueueCopyMoveEntries).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "copy_object_to",
      expect.anything(),
    );
  });

  it("disables Move with an explanation when conditional delete is unsupported", async () => {
    const { state } = await import("../state.ts");
    state.conditionalDeleteSupported = false;
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();

    const moveBtn = document.getElementById(
      "copy-move-move-btn",
    ) as HTMLButtonElement;
    const reason = document.getElementById(
      "copy-move-move-reason",
    ) as HTMLElement;
    expect(moveBtn.disabled).toBe(true);
    expect(reason.hidden).toBe(false);
    expect(reason.textContent).toBe(
      "This provider can't safely delete the source. Use copy, then delete.",
    );
    expect(
      (document.getElementById("copy-move-copy-btn") as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    moveBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockEnqueueCopyMoveEntries).not.toHaveBeenCalled();
  });

  it("closeCopyMoveDialog cancels an in-flight destination check", async () => {
    let releaseExists: ((exists: boolean) => void) | undefined;
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") {
        return new Promise<boolean>((resolve) => {
          releaseExists = resolve;
        });
      }
      return undefined;
    });
    const { openCopyMoveDialog, closeCopyMoveDialog } =
      await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(releaseExists).toBeDefined();
    });

    closeCopyMoveDialog();
    expect(
      document
        .getElementById("copy-move-overlay")
        ?.classList.contains("active"),
    ).toBe(false);
    releaseExists?.(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockEnqueueCopyMoveEntries).not.toHaveBeenCalled();
  });
});

describe("copy/move consumes the queue's enqueue result", () => {
  beforeEach(async () => {
    vi.resetModules();
    mockEnqueueCopyMoveEntries.mockReset();
    mockClearSelection.mockReset();
    mockShowConfirm.mockReset();
    mockInvoke.mockReset();
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "object_exists") return false;
      return undefined;
    });
    localStorage.clear();
    renderCopyMoveFixture();

    const { state } = await import("../state.ts");
    state.connected = true;
    state.connectionId = "conn-1";
    state.connectionIdentity = "ident-1";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.buckets = [{ name: "bucket-a", creation_date: "" }];
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");
    state.currentSettings.conflictPolicy = "replace";
    state.conditionalDeleteSupported = true;
  });

  it("keeps the dialog and selection open, shows the reason, and never reports Queued when refused", async () => {
    const reason =
      "Pending transfers from the last session are not resolved yet. Resume or discard them before starting new transfers.";
    mockEnqueueCopyMoveEntries.mockImplementation(() => ({
      accepted: false,
      count: 0,
      reason,
    }));
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(document.getElementById("copy-move-error")?.textContent).toBe(
        reason,
      );
    });
    expect(
      document
        .getElementById("copy-move-overlay")
        ?.classList.contains("active"),
    ).toBe(true);
    expect(mockClearSelection).not.toHaveBeenCalled();
    expect(
      (document.getElementById("copy-move-copy-btn") as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    expect(document.getElementById("status")?.textContent ?? "").not.toContain(
      "Queued",
    );
  });

  it("reports an accepted batch by item count without a plural placeholder", async () => {
    mockEnqueueCopyMoveEntries.mockImplementation((entries: unknown[]) => ({
      accepted: true,
      count: entries.length,
    }));
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "archive/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(document.getElementById("status")?.textContent).toContain(
        "Queued 1 item",
      );
    });
    expect(document.getElementById("status")?.textContent).not.toContain("(s)");
    expect(
      document
        .getElementById("copy-move-overlay")
        ?.classList.contains("active"),
    ).toBe(false);
    expect(mockClearSelection).toHaveBeenCalled();
  });
});

/*
 * Failure modes, written before the change:
 * - A name_lossy SFTP selection opens the dialog (H-17).
 * - Heading stays "Copy / move" over SFTP or without move (H-19a).
 * - Recents mix S3 buckets and SFTP hosts (H-19b).
 * - A capped SFTP folder list offers "Load more" forever (H-19c).
 * - An empty destination reports behind the modal (H-19d).
 * - A closed SFTP move changes the new session's state (H-19e).
 */
async function setSftpSession(): Promise<void> {
  const { state } = await import("../state.ts");
  state.protocol = "sftp";
  state.connected = true;
  state.connectionId = "sftp-1";
  state.connectionIdentity = "sftp-ident-1";
  state.endpoint = "sftp://files.example.test:22";
  state.currentBucket = "files.example.test";
  state.currentPrefix = "";
  state.sftpHomePath = "/home/demo";
  state.buckets = [];
  state.objects = [];
  state.selectedKeys.clear();
  state.selectedPrefixes.clear();
  state.selectedKeys.add("home/demo/notes.txt");
  state.conditionalDeleteSupported = false;
}

function sftpDir(name: string) {
  return {
    name,
    path: `/home/demo/${name}`,
    kind: "dir",
    size: null,
    mtime: null,
    permissions: null,
    uid: null,
    gid: null,
    owner: null,
    group: null,
    name_lossy: false,
  };
}

describe("copy/move over SFTP", () => {
  beforeEach(async () => {
    vi.resetModules();
    mockEnqueueCopyMoveEntries.mockReset().mockImplementation(acceptedEnqueue);
    mockShowConfirm.mockReset();
    mockClearSelection.mockReset();
    mockInvoke.mockReset();
    mockInvoke.mockImplementation(async () => undefined);
    mockSftpListDir.mockReset().mockResolvedValue({
      path: "/",
      entries: [],
      truncated: false,
    });
    mockSftpRename.mockReset().mockResolvedValue(undefined);
    localStorage.clear();
    renderCopyMoveFixture();
    await setSftpSession();
  });

  it("refuses a selection that holds a name_lossy folder before opening the dialog", async () => {
    const { state } = await import("../state.ts");
    state.selectedKeys.clear();
    state.selectedPrefixes.add("home/demo/bad�/");
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    const { SFTP_LOSSY_REASON } = await import("../sftp-move.ts");

    openCopyMoveDialog();

    expect(
      document
        .getElementById("copy-move-overlay")
        ?.classList.contains("active"),
    ).toBe(false);
    expect(document.getElementById("status")?.textContent).toBe(
      SFTP_LOSSY_REASON,
    );
    expect(mockSftpListDir).not.toHaveBeenCalled();
  });

  it("titles the dialog Move to folder over SFTP", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    expect(document.getElementById("copy-move-heading")?.textContent).toBe(
      "Move to folder",
    );
  });

  it("keeps the S3 heading Copy / move when the provider can move", async () => {
    const { state } = await import("../state.ts");
    state.protocol = "s3";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.buckets = [{ name: "bucket-a", creation_date: "" }];
    state.conditionalDeleteSupported = true;
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    expect(document.getElementById("copy-move-heading")?.textContent).toBe(
      "Copy / move",
    );
  });

  it("titles an S3 dialog Copy when the provider cannot move", async () => {
    const { state } = await import("../state.ts");
    state.protocol = "s3";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.buckets = [{ name: "bucket-a", creation_date: "" }];
    state.conditionalDeleteSupported = false;
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    expect(document.getElementById("copy-move-heading")?.textContent).toBe(
      "Copy",
    );
  });

  it("shows only the current protocol's recents: SFTP hosts match, S3 buckets and other hosts do not", async () => {
    localStorage.setItem(
      "s3-sidekick.recent-copy-move-destinations.v1",
      JSON.stringify([
        { bucket: "bucket-a", path: "archive/" },
        { protocol: "sftp", bucket: "files.example.test", path: "uploads/" },
        { protocol: "sftp", bucket: "other.example.test", path: "elsewhere/" },
      ]),
    );
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();

    const items = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        "#copy-move-recent-list .copy-move-recent-item",
      ),
    ).map((button) => button.textContent);
    expect(items).toEqual(["files.example.test/uploads/"]);
  });

  it("does not show SFTP recents to an S3 dialog", async () => {
    localStorage.setItem(
      "s3-sidekick.recent-copy-move-destinations.v1",
      JSON.stringify([
        { protocol: "sftp", bucket: "files.example.test", path: "uploads/" },
      ]),
    );
    const { state } = await import("../state.ts");
    state.protocol = "s3";
    state.endpoint = "https://s3.example.com";
    state.currentBucket = "bucket-a";
    state.buckets = [{ name: "bucket-a", creation_date: "" }];
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    expect(
      (document.getElementById("copy-move-recent-wrap") as HTMLElement).hidden,
    ).toBe(true);
  });

  it("tags a remembered SFTP destination with the protocol and host", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "uploads";
    (
      document.getElementById("copy-move-move-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      const raw = localStorage.getItem(
        "s3-sidekick.recent-copy-move-destinations.v1",
      );
      expect(raw).toContain('"protocol":"sftp"');
      expect(raw).toContain('"bucket":"files.example.test"');
    });
  });

  it("shows a non-interactive cap note instead of Load more when the folder listing is capped", async () => {
    mockSftpListDir.mockResolvedValue({
      path: "/home/demo",
      entries: [sftpDir("bundle")],
      truncated: true,
    });
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (
      document.getElementById("copy-move-browse-toggle") as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(
        document.querySelector(
          "#copy-move-browser-list .copy-move-folder-item",
        ),
      ).not.toBeNull();
    });
    const list = document.getElementById(
      "copy-move-browser-list",
    ) as HTMLElement;
    expect(list.querySelector(".copy-move-browser-more")).toBeNull();
    expect(
      Array.from(list.querySelectorAll("button")).some(
        (button) => button.textContent === "Load more folders",
      ),
    ).toBe(false);
    expect(
      list.querySelector(".copy-move-browser-note")?.textContent,
    ).toContain("5,000");
  });

  it("reports an empty SFTP destination inline, not on the status bar", async () => {
    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "   ";
    (
      document.getElementById("copy-move-move-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(document.getElementById("copy-move-error")?.textContent).toContain(
        "Destination folder is required",
      );
    });
    expect(document.getElementById("status")?.textContent).toBe("");
    expect(mockSftpRename).not.toHaveBeenCalled();
  });

  it("does not touch the new session's selection or status when the dialog closes mid-move", async () => {
    const { state } = await import("../state.ts");
    let finishRename: ((value: unknown) => void) | undefined;
    mockSftpRename.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRename = resolve;
        }),
    );
    const { openCopyMoveDialog, closeCopyMoveDialog } =
      await import("../app-copy-move.ts");
    openCopyMoveDialog();
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "uploads";
    (
      document.getElementById("copy-move-move-btn") as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      expect(finishRename).toBeDefined();
    });

    closeCopyMoveDialog();
    // A new session is current by the time the old move finishes.
    state.connectionId = "sftp-2";
    state.connectionIdentity = "sftp-ident-2";
    state.selectedKeys.clear();
    state.selectedKeys.add("home/demo/other.txt");
    document.getElementById("status")!.textContent = "Connected.";

    finishRename?.(undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockClearSelection).not.toHaveBeenCalled();
    expect(state.selectedKeys.has("home/demo/other.txt")).toBe(true);
    expect(document.getElementById("status")?.textContent).toBe("Connected.");
  });

  it("allows cross-bucket copy to the same destination key and scopes S3 recents by connectionIdentity", async () => {
    localStorage.setItem(
      "s3-sidekick.recent-copy-move-destinations.v1",
      JSON.stringify([
        {
          protocol: "s3",
          bucket: "other-acct-bucket",
          path: "secret/",
          connectionIdentity: "ident-other",
        },
        {
          protocol: "s3",
          bucket: "bucket-b",
          path: "shared/",
          connectionIdentity: "ident-1",
        },
      ]),
    );
    const { state } = await import("../state.ts");
    state.protocol = "s3";
    state.connectionId = "conn-1";
    state.connectionIdentity = "ident-1";
    state.currentBucket = "bucket-a";
    state.currentPrefix = "docs/";
    state.buckets = [
      { name: "bucket-a", creation_date: "" },
      { name: "bucket-b", creation_date: "" },
    ];
    state.selectedKeys.clear();
    state.selectedKeys.add("docs/file.txt");

    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();

    const recents = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".copy-move-recent-item"),
    ).map((b) => b.textContent);
    expect(recents).toEqual(["bucket-b/shared/"]);

    const bucketSelect = document.getElementById(
      "copy-move-bucket",
    ) as HTMLSelectElement;
    bucketSelect.value = "bucket-b";
    bucketSelect.dispatchEvent(new Event("change"));
    (document.getElementById("copy-move-path") as HTMLInputElement).value =
      "docs/file.txt";
    (
      document.getElementById("copy-move-copy-btn") as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(mockEnqueueCopyMoveEntries).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            sourceBucket: "bucket-a",
            sourceKey: "docs/file.txt",
            destinationBucket: "bucket-b",
            destinationKey: "docs/file.txt",
          }),
        ],
        expect.anything(),
      );
    });
  });

  it("preserves root '/' when clicking an SFTP root recent destination", async () => {
    localStorage.setItem(
      "s3-sidekick.recent-copy-move-destinations.v1",
      JSON.stringify([
        { protocol: "sftp", bucket: "files.example.test", path: "" },
      ]),
    );
    const { state } = await import("../state.ts");
    state.protocol = "sftp";
    state.endpoint = "sftp://files.example.test:22";
    state.currentBucket = "files.example.test";
    state.currentPrefix = "home/demo/";
    state.selectedKeys.clear();
    state.selectedKeys.add("home/demo/report.txt");

    const { openCopyMoveDialog } = await import("../app-copy-move.ts");
    openCopyMoveDialog();
    const recentBtn = document.querySelector(
      ".copy-move-recent-item",
    ) as HTMLButtonElement;
    expect(recentBtn.textContent).toBe("files.example.test/");
    recentBtn.click();
    expect(
      (document.getElementById("copy-move-path") as HTMLInputElement).value,
    ).toBe("/");
  });
});
