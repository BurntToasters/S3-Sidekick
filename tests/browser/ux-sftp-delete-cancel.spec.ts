import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { commandCalls, countOf, saveArtifact } from "./helpers";
import {
  installLayoutTauriMock,
  readMockCallLog,
  releaseMockSftpTransfers,
  type MockCall,
  type MockSftpEntry,
  type MockSftpOptions,
  type MockSftpTransfers,
} from "./tauri-layout";

/**
 * Cancelling an SFTP folder delete from the progress toast, driven through the
 * mock SFTP server in tauri-layout.ts. `holdDeletes` keeps each
 * `sftp_delete_dir` pending until Cancel (cancel_transfer with its transfer id)
 * or the release hook settles it.
 *
 * Failure-mode inventory, written before the implementation:
 * - Deleting folders shows no progress toast, or the toast has no Cancel
 *   action, so a slow recursive walk cannot be stopped.
 * - Cancel sends cancel_transfer without the transfer id of the folder that is
 *   running, or the folder call never settles after cancel.
 * - A cancelled run deletes the folder anyway, drops it from the selection, or
 *   reports it as a generic failure instead of "Delete cancelled".
 * - A cancel that lands before the native side deletes anything (during the
 *   lease wait or the pre-delete walk) rejects the call with "Transfer
 *   cancelled" instead of returning a result, and the run reports that as
 *   "Delete failed".
 * - Folders not yet started after Cancel still reach sftp_delete_dir.
 * - The progress toast outlives success, cancel or a lost connection.
 * - A file-only delete shows the folder progress toast.
 */

const SUITE = "ux-sftp-delete-cancel";
const HOST = "files.example.test";
const HOME = "/home/demo";
const PASSWORD = "sftp-password";

/** The home folder: two folders with content, and a file to delete alone. */
function seedFiles(): MockSftpEntry[] {
  return [
    { path: HOME, kind: "dir", owner: "demo", group: "demo" },
    {
      path: `${HOME}/notes.txt`,
      text: "Meeting notes\nFirst line of the seeded notes file.",
      mtime: 1_700_000_000,
      permissions: 0o644,
      owner: "demo",
      group: "demo",
    },
    {
      path: `${HOME}/report.txt`,
      text: "Quarterly report",
      mtime: 1_700_000_100,
      permissions: 0o640,
      owner: "demo",
      group: "demo",
    },
    {
      path: `${HOME}/archive`,
      kind: "dir",
      mtime: 1_700_000_200,
      owner: "demo",
      group: "demo",
    },
    {
      path: `${HOME}/archive/2019.txt`,
      text: "Archived in 2019",
      permissions: 0o600,
      owner: "demo",
      group: "demo",
    },
    { path: `${HOME}/photos`, kind: "dir", owner: "demo", group: "demo" },
    {
      path: `${HOME}/photos/beach.txt`,
      text: "Beach photo notes",
      permissions: 0o600,
      owner: "demo",
      group: "demo",
    },
  ];
}

async function connectSftp(
  page: Page,
  transfers?: MockSftpTransfers,
): Promise<void> {
  const sftp: MockSftpOptions = {
    hostKey: "unknown",
    homePath: HOME,
    files: seedFiles(),
    transfers,
  };
  await installLayoutTauriMock(page, { sftp });
  await page.goto("/");
  await expect(page.locator("#connection-screen")).toBeVisible();
  await page.getByRole("radio", { name: "SFTP", exact: true }).check();
  await page.locator("#conn-sftp-host").fill(HOST);
  await page.locator("#conn-sftp-username").fill("demo");
  await page.locator("#conn-sftp-password").fill(PASSWORD);
  await page.locator("#connect-btn").click();
  await page.getByRole("button", { name: "Trust and connect" }).click();
  await expect(page.locator("#main-layout")).toBeVisible();
  await expect(fileRow(page, "notes.txt")).toBeVisible();
}

function rowFor(page: Page, kind: "file" | "folder", name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page.locator(`.object-row--${kind}`).filter({
    has: page.locator(".object-name__text", {
      hasText: new RegExp(`(^|/)${escaped}/?$`),
    }),
  });
}

function fileRow(page: Page, name: string) {
  return rowFor(page, "file", name);
}

function folderRow(page: Page, name: string) {
  return rowFor(page, "folder", name);
}

/** Make `row` the only selected item, clearing any earlier selection first. */
async function selectOnly(page: Page, row: ReturnType<typeof fileRow>) {
  if (await page.locator("#batch-deselect").isVisible()) {
    await page.locator("#batch-deselect").click();
  }
  await row.locator(".row-check").check();
}

function dialogMessage(page: Page) {
  return page.locator("#dialog-message");
}

/** Remove secret material from the IPC log before it is written as an artifact. */
function redactCalls(calls: MockCall[]): MockCall[] {
  return calls.map((call) => ({
    command: call.command,
    args: JSON.parse(
      JSON.stringify(call.args, (key, value: unknown) =>
        /password|passphrase|key_text|private|secret|token|bytes/i.test(key)
          ? "<redacted>"
          : value,
      ),
    ) as unknown,
  }));
}

async function saveDeleteArtifact(
  page: Page,
  testInfo: TestInfo,
  name: string,
): Promise<void> {
  await saveArtifact(
    page,
    testInfo,
    SUITE,
    name,
    redactCalls(await readMockCallLog(page)),
  );
}

/** Calls to `command` as the mock recorded them, in order. */
function callsTo(calls: MockCall[], command: string): unknown[] {
  return commandCalls(calls, command).map((call) => call.args);
}

/** The progress toast for a folder delete, found by its text. */
function progressToast(page: Page, text: string) {
  return page.locator(".toast").filter({ hasText: text });
}

test.describe("SFTP folder delete cancel", () => {
  test("cancelling a two-folder delete keeps both folders and reports the cancel", async ({
    page,
  }, testInfo) => {
    await connectSftp(page, { holdDeletes: true });
    await selectOnly(page, folderRow(page, "archive"));
    await folderRow(page, "photos").locator(".row-check").check();

    await page.locator("#batch-delete").click();
    await expect(dialogMessage(page)).toContainText(
      "Delete 2 folders and everything inside them?",
    );
    await page.locator("#dialog-ok").click();

    const progress = progressToast(page, "Deleting 2 folders…");
    await expect(progress).toBeVisible();
    await expect(
      progress.getByRole("button", { name: "Cancel", exact: true }),
    ).toBeVisible();
    await expect
      .poll(async () => countOf(await readMockCallLog(page), "sftp_delete_dir"))
      .toBe(1);

    await progress.getByRole("button", { name: "Cancel", exact: true }).click();

    await expect(progress).toHaveCount(0);
    await expect(
      page.locator(".toast--warning").filter({ hasText: "Delete cancelled" }),
    ).toBeVisible();
    await expect(folderRow(page, "archive")).toHaveCount(1);
    await expect(folderRow(page, "photos")).toHaveCount(1);

    await saveDeleteArtifact(page, testInfo, "cancel-two-folder-delete");
    const calls = await readMockCallLog(page);
    const deleteDirs = callsTo(calls, "sftp_delete_dir");
    const cancels = callsTo(calls, "cancel_transfer");
    expect(deleteDirs).toHaveLength(1);
    expect(cancels).toEqual([
      expect.objectContaining({
        transferId: (deleteDirs[0] as { transferId: number }).transferId,
      }),
    ]);
  });

  test("cancelling during the pre-delete walk reports the cancel, not a failure", async ({
    page,
  }, testInfo) => {
    await connectSftp(page, { holdDeletes: true, deleteCancelPhase: "walk" });
    await selectOnly(page, folderRow(page, "archive"));
    await folderRow(page, "photos").locator(".row-check").check();

    await page.locator("#batch-delete").click();
    await expect(dialogMessage(page)).toContainText(
      "Delete 2 folders and everything inside them?",
    );
    await page.locator("#dialog-ok").click();

    const progress = progressToast(page, "Deleting 2 folders…");
    await expect(progress).toBeVisible();
    await expect
      .poll(async () => countOf(await readMockCallLog(page), "sftp_delete_dir"))
      .toBe(1);

    await progress.getByRole("button", { name: "Cancel", exact: true }).click();

    await expect(progress).toHaveCount(0);
    await expect(
      page.locator(".toast--warning").filter({ hasText: "Delete cancelled" }),
    ).toBeVisible();
    await expect(page.locator(".toast--error")).toHaveCount(0);
    await expect(
      page.locator(".toast").filter({ hasText: "Delete failed" }),
    ).toHaveCount(0);
    await expect(folderRow(page, "archive")).toHaveCount(1);
    await expect(folderRow(page, "photos")).toHaveCount(1);

    await saveDeleteArtifact(page, testInfo, "cancel-during-walk");
    const calls = await readMockCallLog(page);
    expect(countOf(calls, "sftp_delete_dir")).toBe(1);
    expect(countOf(calls, "cancel_transfer")).toBe(1);
  });

  test("releasing a held folder delete removes the folder and clears the progress toast", async ({
    page,
  }, testInfo) => {
    await connectSftp(page, { holdDeletes: true });
    await selectOnly(page, folderRow(page, "archive"));

    await page.locator("#batch-delete").click();
    await expect(dialogMessage(page)).toContainText("permanently");
    await page.locator("#dialog-ok").click();

    const progress = progressToast(page, "Deleting 1 folder…");
    await expect(progress).toBeVisible();
    await expect
      .poll(async () => countOf(await readMockCallLog(page), "sftp_delete_dir"))
      .toBe(1);

    await releaseMockSftpTransfers(page);

    await expect(folderRow(page, "archive")).toHaveCount(0);
    await expect(progress).toHaveCount(0);
    await saveDeleteArtifact(page, testInfo, "release-folder-delete");

    const calls = await readMockCallLog(page);
    expect(countOf(calls, "cancel_transfer")).toBe(0);
  });

  test("a file-only delete shows no folder progress toast", async ({
    page,
  }, testInfo) => {
    await connectSftp(page, { holdDeletes: true });
    await selectOnly(page, fileRow(page, "report.txt"));

    await page.locator("#batch-delete").click();
    await expect(dialogMessage(page)).toContainText("Delete 1 file?");
    await page.locator("#dialog-ok").click();

    await expect(fileRow(page, "report.txt")).toHaveCount(0);
    await expect(
      page.locator(".toast").filter({ hasText: "Deleting" }),
    ).toHaveCount(0);
    await saveDeleteArtifact(page, testInfo, "file-only-delete");

    const calls = await readMockCallLog(page);
    expect(countOf(calls, "sftp_delete_dir")).toBe(0);
    expect(countOf(calls, "cancel_transfer")).toBe(0);
  });
});
