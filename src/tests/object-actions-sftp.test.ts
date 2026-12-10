import { beforeEach, describe, expect, it, vi } from "vitest";

// The registry only needs the pure rules here, so the modules it drives are
// replaced with empty stand-ins (the same graph the context-menu suite uses).
vi.mock("../browser.ts", () => ({
  CONNECTION_RESET_EVENT: "s3-sidekick:connection-reset",
}));
vi.mock("../info-panel.ts", () => ({
  infoPanelShowsEntries: () => false,
  openInfoPanel: () => Promise.resolve(),
}));
vi.mock("../preview.ts", () => ({
  canPreview: () => false,
  openPreview: () => Promise.resolve(),
}));
vi.mock("../app-objects.ts", () => ({
  isAwsEndpoint: () => false,
}));
vi.mock("../app-downloads.ts", () => ({}));
vi.mock("../app-upload.ts", () => ({}));
vi.mock("../app-copy-move.ts", () => ({}));
vi.mock("../activity-log.ts", () => ({}));
vi.mock("../app-status.ts", () => ({}));
vi.mock("../app-layout.ts", () => ({ syncModalLayerState: () => undefined }));
vi.mock("../connection.ts", () => ({
  invokeS3: () => Promise.resolve(""),
  invokeS3For: () => Promise.resolve(""),
  captureConnectionSnapshot: () => ({
    connectionId: "conn-1",
    connectionIdentity: "ident-1",
    endpoint: "https://s3.example.test",
    bucket: "reports",
    prefix: "",
  }),
  connectionIdentityChanged: () => false,
}));

import {
  getObjectAction,
  isOfferedFor,
  openShareLinkDialog,
  resolveActionLabel,
  restoreBarDeleteAfterRun,
  syncSelectionBar,
  type ObjectActionContext,
} from "../object-actions.ts";
import { state } from "../state.ts";
import { SFTP_LOSSY_REASON } from "../sftp-move.ts";

/*
 * Failure modes, written before the change:
 * - An S3-only action (copy URL, share link, S3 URI, ARN, copy to) is offered
 *   for an SFTP selection.
 * - "Copy path" copies or labels as a key, or an SFTP move is labelled copy.
 * - A non-UTF-8 selection leaves rename, delete, move, download, preview
 *   or open enabled, though the backend refuses every read of such a name.
 * - S3 selections lose an action or gain the SFTP-only label.
 * - An SFTP folder-only, single-folder or mixed selection has no Download,
 *   so the folder download the backend supports is unreachable.
 * - An S3 folder-only selection gains Download (S3 folders cannot download).
 */

function context(
  overrides: Partial<ObjectActionContext> = {},
): ObjectActionContext {
  return {
    fileKeys: [],
    folderPrefixes: [],
    total: 0,
    arnSupported: false,
    moveSupported: false,
    canPreviewSingle: false,
    listingLoading: false,
    deleteInFlight: false,
    ...overrides,
  };
}

function available(id: string, value: ObjectActionContext): boolean {
  const action = getObjectAction(id);
  if (!action) throw new Error(`no action ${id}`);
  return action.isAvailable(value);
}

const sftpFile = (overrides: Partial<ObjectActionContext> = {}) =>
  context({
    protocol: "sftp",
    fileKeys: ["home/demo/notes.txt"],
    total: 1,
    moveSupported: true,
    ...overrides,
  });

describe("object actions over SFTP", () => {
  it("hides the S3-only actions for an SFTP selection", () => {
    state.currentBucket = "files.example.test";
    const value = sftpFile({ arnSupported: false });
    expect(available("copy-url", value)).toBe(false);
    expect(available("share-link", value)).toBe(false);
    expect(available("copy-s3-uri", value)).toBe(false);
    expect(available("copy-arns", value)).toBe(false);
  });

  it("keeps the actions SFTP supports", () => {
    const value = sftpFile();
    expect(
      available("preview", context({ ...value, canPreviewSingle: true })),
    ).toBe(true);
    expect(available("properties", value)).toBe(true);
    expect(available("rename", value)).toBe(true);
    expect(available("delete", value)).toBe(true);
    expect(available("download", value)).toBe(true);
    expect(available("copy-keys", value)).toBe(true);
    expect(available("copy-move", value)).toBe(true);
  });

  it("offers Move instead of Copy and never the separate Move entry", () => {
    const value = sftpFile();
    const copyMove = getObjectAction("copy-move");
    expect(copyMove && resolveActionLabel(copyMove, value)).toBe("Move to…");
    expect(available("move", value)).toBe(false);
  });

  it("names the copied text as a path", () => {
    const one = getObjectAction("copy-keys");
    const many = getObjectAction("copy-keys");
    expect(one && resolveActionLabel(one, sftpFile())).toBe("Copy path");
    expect(
      many &&
        resolveActionLabel(
          many,
          sftpFile({
            fileKeys: ["home/demo/a.txt", "home/demo/b.txt"],
            total: 2,
          }),
        ),
    ).toBe("Copy 2 paths");
  });

  it("disables rename, delete, move, download, preview and open for a non-UTF-8 selection with the reason", () => {
    const lossy = sftpFile({ lossySelection: true, canPreviewSingle: true });
    const lossyIds = [
      "rename",
      "delete",
      "copy-move",
      "download",
      "preview",
      "open-folder",
    ];
    for (const id of lossyIds) {
      const action = getObjectAction(id);
      expect(action?.disabledReason?.(lossy)).toBe(SFTP_LOSSY_REASON);
    }
    const clean = sftpFile({ lossySelection: false, canPreviewSingle: true });
    for (const id of lossyIds) {
      expect(getObjectAction(id)?.disabledReason?.(clean)).toBeNull();
    }
  });

  it("states the lossy reason as what cannot be done, not as a beta limit", () => {
    expect(SFTP_LOSSY_REASON).toBe(
      "Names that are not valid UTF-8 cannot be opened, downloaded or changed.",
    );
  });
});

describe("object actions over S3 are unchanged by SFTP rules", () => {
  it("keeps the S3 copy and share actions for an S3 selection", () => {
    state.currentBucket = "reports";
    const value = context({
      protocol: "s3",
      fileKeys: ["a.txt"],
      total: 1,
      moveSupported: true,
      canPreviewSingle: true,
    });
    expect(available("copy-url", value)).toBe(true);
    expect(available("share-link", value)).toBe(true);
    expect(available("copy-s3-uri", value)).toBe(true);
    const copyMove = getObjectAction("copy-move");
    expect(copyMove && resolveActionLabel(copyMove, value)).toBe(
      "Copy / move…",
    );
    expect(available("move", value)).toBe(false);
  });

  it("labels Copy to when the S3 provider cannot move", () => {
    const value = context({
      protocol: "s3",
      fileKeys: ["a.txt"],
      total: 1,
      moveSupported: false,
    });
    const copyMove = getObjectAction("copy-move");
    expect(copyMove && resolveActionLabel(copyMove, value)).toBe("Copy to…");
    expect(available("move", value)).toBe(true);
  });

  it("never disables an S3 action for a lossy-looking key", () => {
    const value = context({
      protocol: "s3",
      fileKeys: ["bad�name.txt"],
      total: 1,
      lossySelection: false,
    });
    expect(getObjectAction("delete")?.disabledReason?.(value)).toBeNull();
    expect(getObjectAction("rename")?.disabledReason?.(value)).toBeNull();
  });
});

describe("isOfferedFor", () => {
  it("withholds the S3-only entries from SFTP and offers the rest", () => {
    const sftpValue = sftpFile();
    for (const id of ["copy-url", "share-link", "copy-s3-uri", "copy-arns"]) {
      expect(isOfferedFor(id, sftpValue), id).toBe(false);
    }
    for (const id of [
      "rename",
      "delete",
      "download",
      "copy-keys",
      "copy-move",
    ]) {
      expect(isOfferedFor(id, sftpValue), id).toBe(true);
    }
  });

  it("offers every entry for S3 and refuses an unknown id", () => {
    const s3 = context({ protocol: "s3", fileKeys: ["a.txt"], total: 1 });
    expect(isOfferedFor("copy-url", s3)).toBe(true);
    expect(isOfferedFor("no-such-action", s3)).toBe(false);
  });
});

describe("download availability for folders", () => {
  const sftpFolder = (overrides: Partial<ObjectActionContext> = {}) =>
    context({
      protocol: "sftp",
      folderPrefixes: ["home/demo/bundle/"],
      total: 1,
      ...overrides,
    });

  it("offers Download for an SFTP folder-only selection", () => {
    const value = sftpFolder({
      folderPrefixes: ["home/demo/bundle/", "home/demo/archive/"],
      total: 2,
    });
    expect(available("download", value)).toBe(true);
  });

  it("offers Download for a single SFTP folder", () => {
    expect(available("download", sftpFolder())).toBe(true);
  });

  it("offers Download for an SFTP mixed selection", () => {
    const value = sftpFolder({
      fileKeys: ["home/demo/notes.txt"],
      total: 2,
    });
    expect(available("download", value)).toBe(true);
  });

  it("keeps Download unavailable for an S3 folder-only selection", () => {
    const value = context({
      protocol: "s3",
      folderPrefixes: ["reports/2024/"],
      total: 1,
    });
    expect(available("download", value)).toBe(false);
  });

  it("keeps Download available for an S3 file selection", () => {
    const value = context({
      protocol: "s3",
      fileKeys: ["reports/a.csv"],
      total: 1,
    });
    expect(available("download", value)).toBe(true);
  });
});

/*
 * Failure modes, written before the change:
 * - The macOS Delete chord is frozen at import, while platformName is still
 *   "unknown", so the menu and palette show "Delete" (M-30).
 * - The Share link dialog title carries the menu's ellipsis (L-24c).
 * - The Copy/move bar button keeps its first title and aria-label after the
 *   label changes to Move to… or Copy to… (H-19f).
 * - A name_lossy selection can re-enable Delete after a run, and a run's
 *   end leaves Delete disabled with no reason (H-17).
 */
describe("shortcut labels resolve against the live platform", () => {
  let previousPlatform = "";
  beforeEach(() => {
    previousPlatform = state.platformName;
  });

  it("shows the macOS Delete chord once the platform is known", () => {
    state.platformName = "macos";
    expect(getObjectAction("delete")?.shortcut).toBe("\u2318\u232b");
    expect(getObjectAction("rename")?.shortcut).toBe("F2");
    state.platformName = previousPlatform;
  });

  it("shows plain Delete off macOS", () => {
    state.platformName = "windows";
    expect(getObjectAction("delete")?.shortcut).toBe("Delete");
    state.platformName = previousPlatform;
  });
});

describe("share link dialog title", () => {
  it("is titled Share link without the menu ellipsis", () => {
    state.currentBucket = "reports";
    state.connected = true;
    state.selectedKeys.clear();
    state.selectedKeys.add("a.txt");
    document.body.innerHTML = "";
    openShareLinkDialog();
    expect(document.getElementById("share-link-title")?.textContent).toBe(
      "Share link",
    );
    const shareAction = getObjectAction("share-link");
    expect(shareAction && resolveActionLabel(shareAction, context())).toBe(
      "Share link\u2026",
    );
    document.getElementById("share-link-overlay")?.remove();
    state.selectedKeys.clear();
  });
});

describe("selection bar sync", () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div id="batch-toolbar-actions">
        <button id="batch-copy-move" title="Copy / move…" aria-label="Copy / move…">
          <span class="batch-toolbar__label">Copy / move…</span>
        </button>
        <button id="batch-delete" title="Delete">
          <span class="batch-toolbar__label">Delete</span>
        </button>
      </div>
    `;
    state.selectedKeys.clear();
    state.selectedPrefixes.clear();
    state.objects = [];
  });

  it("keeps the Copy/move title and aria-label equal to the visible Move label over SFTP", () => {
    state.protocol = "sftp";
    state.selectedKeys.add("home/demo/notes.txt");
    syncSelectionBar();
    const button = document.getElementById("batch-copy-move") as HTMLElement;
    expect(button.querySelector(".batch-toolbar__label")?.textContent).toBe(
      "Move to\u2026",
    );
    expect(button.getAttribute("aria-label")).toBe("Move to\u2026");
    expect(button.title).toBe("Move to\u2026");
    state.selectedKeys.clear();
    state.protocol = "s3";
  });

  it("follows the S3 label to Copy to when the provider cannot move", () => {
    state.protocol = "s3";
    state.conditionalDeleteSupported = false;
    state.selectedKeys.add("a.txt");
    syncSelectionBar();
    const button = document.getElementById("batch-copy-move") as HTMLElement;
    expect(button.getAttribute("aria-label")).toBe("Copy to\u2026");
    expect(button.title).toBe("Copy to\u2026");
    state.selectedKeys.clear();
  });

  it("disables Delete with the lossy reason for a name_lossy folder", () => {
    state.protocol = "sftp";
    state.selectedPrefixes.add("docs/bad\uFFFD/");
    syncSelectionBar();
    const button = document.getElementById("batch-delete") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe(SFTP_LOSSY_REASON);
    state.selectedPrefixes.clear();
    state.protocol = "s3";
  });

  it("re-enables Delete with its count after a run, when the selection is clean", () => {
    state.protocol = "sftp";
    state.selectedKeys.add("home/demo/notes.txt");
    const button = document.getElementById("batch-delete") as HTMLButtonElement;
    button.disabled = true;
    button.title = "Delete in progress";
    button.dataset.operationInFlight = "false";
    restoreBarDeleteAfterRun();
    expect(button.disabled).toBe(false);
    expect(button.title).toBe("Delete 1 selected item");
    state.selectedKeys.clear();
    state.protocol = "s3";
  });

  /*
   * Regression: the Playwright folder-download spec reads the Download
   * tooltip that browser.ts sets. A later registry sync must not replace it.
   */
  it("keeps the folder download hint that browser.ts set through a bar sync", () => {
    document.body.innerHTML = `
      <div id="batch-toolbar-actions">
        <button id="batch-download" title="Download">
          <span class="batch-toolbar__label">Download</span>
        </button>
      </div>
    `;
    state.protocol = "sftp";
    state.selectedPrefixes.add("home/demo/bundle/");
    const download = document.getElementById("batch-download") as HTMLElement;
    download.title =
      "Download \u2014 folders download the files directly inside them";
    syncSelectionBar();
    expect(download.title).toBe(
      "Download \u2014 folders download the files directly inside them",
    );
    state.selectedPrefixes.clear();
    state.protocol = "s3";
  });

  it("leaves Delete's tooltip to browser.ts when no registry reason applies", () => {
    document.body.innerHTML = `
      <div id="batch-toolbar-actions">
        <button id="batch-delete" title="Delete 2 selected items">
          <span class="batch-toolbar__label">Delete</span>
        </button>
      </div>
    `;
    state.protocol = "sftp";
    state.selectedKeys.add("home/demo/notes.txt");
    syncSelectionBar();
    const button = document.getElementById("batch-delete") as HTMLButtonElement;
    expect(button.title).toBe("Delete 2 selected items");
    state.selectedKeys.clear();
    state.protocol = "s3";
  });

  it("leaves the Delete button alone while a run is in flight", () => {
    state.protocol = "sftp";
    state.selectedKeys.add("home/demo/notes.txt");
    const button = document.getElementById("batch-delete") as HTMLButtonElement;
    button.dataset.operationInFlight = "true";
    button.disabled = true;
    button.title = "Delete in progress";
    syncSelectionBar();
    expect(button.disabled).toBe(true);
    expect(button.title).toBe("Delete in progress");
    expect(button.querySelector(".batch-toolbar__label")?.textContent).toBe(
      "Delete",
    );
    state.selectedKeys.clear();
    state.protocol = "s3";
  });

  it("clears stale bar disabled reasons when selection clears before switching back to S3 (H17)", () => {
    document.body.innerHTML = `
      <div id="batch-toolbar-actions">
        <button id="batch-download" title="Download">Download</button>
        <button id="batch-copy-move" title="Copy / move"><span class="batch-toolbar__label">Copy / move</span></button>
        <button id="batch-rename" title="Rename"><span class="batch-toolbar__label">Rename</span></button>
        <button id="batch-copy-urls" title="Copy URLs"><span class="batch-toolbar__label">Copy URLs</span></button>
        <button id="batch-delete" title="Delete"><span class="batch-toolbar__label">Delete</span></button>
        <button id="batch-deselect" title="Deselect"><span class="batch-toolbar__label">Deselect</span></button>
      </div>
    `;
    state.protocol = "sftp";
    state.objects = [
      {
        key: "home/demo/bad\uFFFD.txt",
        size: 1,
        last_modified: "",
        is_folder: false,
        name_lossy: true,
      },
    ];
    state.selectedKeys.add("home/demo/bad\uFFFD.txt");
    syncSelectionBar();
    const moveBtn = document.getElementById(
      "batch-copy-move",
    ) as HTMLButtonElement;
    const copyUrls = document.getElementById(
      "batch-copy-urls",
    ) as HTMLButtonElement;
    expect(moveBtn.disabled).toBe(true);
    expect(copyUrls.hidden).toBe(true);

    // Deselect hides the bar while leaving SFTP, then switches to S3.
    const actions = document.getElementById(
      "batch-toolbar-actions",
    ) as HTMLElement;
    state.selectedKeys.clear();
    actions.hidden = true;
    state.protocol = "s3";
    syncSelectionBar();

    expect(moveBtn.disabled).toBe(false);
    expect(moveBtn.title).toBe("Move to\u2026");
    expect(copyUrls.hidden).toBe(false);
    state.objects = [];
  });
});
