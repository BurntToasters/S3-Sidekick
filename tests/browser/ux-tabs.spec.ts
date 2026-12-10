/*
 * Failure-mode inventory (0.13.1 workspace tabs), written before the feature:
 *
 * 1. "+" disconnects or replaces the live session (the 0.13.0 bug).
 * 2. "+" adds no tab, or the new tab is not the active one.
 * 3. A browse action (drop upload, delete, refresh, new folder, select all) runs against the hidden tab while
 *    the connect screen is shown.
 * 4. Switching tabs on one connection loses or cross-contaminates bucket, folder, history, sort, or filter.
 * 5. Rapid A→B→A switching stores B's location under A.
 * 6. Picking the live connection in a new tab reconnects (extra `connect`/`disconnect` IPC) instead of binding.
 * 7. Activating a tab on another server skips the transfer teardown prompt; or Cancel leaves the wrong tab active.
 * 8. Reconnect for an offline tab fails: tab must stay, show the connect screen and the error; other tabs intact.
 * 9. Closing the last tab on the live connection leaves a session with no tab; or disconnects without the prompt.
 * 10. Closing the only tab leaves an empty strip.
 * 11. Closing a tab auto-reconnects a neighbor without the user asking.
 * 12. A tab action during an in-flight connect or test binds the result to the wrong tab.
 * 13. Tab strip is operable, or shows labels, behind the lock view; tabs must survive lock and unlock.
 * 14. Unsaved inspector edits are dropped silently by a tab switch or close.
 * 15. Tab state holds a secret or a session ID (assert via the IPC log and the store shape).
 * 16. Deleting a saved connection that a tab is bound to breaks the strip (tab falls back to prefilled connect screen).
 * 17. Strip overflows or overlaps `#tab-new`, the brand, or the switcher at 820px and 700px; 12-tab cap.
 * 18. Keyboard: Cmd/Ctrl+T, Cmd/Ctrl+W, Ctrl+Tab fire inside modals or behind the lock view; roving focus and
 *     `aria-selected` are wrong.
 * 19. SFTP: a tab's remembered folder is gone on reconnect (existing home-fallback must still apply per tab).
 * 20. A new tab joins the live connection with a typed secret that does not match the one the session was opened with.
 * 21. A listing started in one tab commits after the user switched to a tab at the bucket list; state then names a
 *     bucket the screen does not show.
 * 22. A tab left unsettled by a superseded restore is reconnected and never captured again; its location is lost on
 *     the next switch.
 * 23. The restore that follows a connect keeps navigating after the user switched to another tab.
 * 24. A tab showing the connect form loses what the user typed when they switch away and back.
 * 25. The form a tab brings back holds a secret key, password, passphrase, session token or private key.
 *
 * Coverage (one line per item above; test titles are in this file):
 * 1. "+ and the switcher New item open a New tab without disconnecting the live session"
 * 2. "+ and the switcher New item open a New tab without disconnecting the live session"
 * 3. "browse shortcuts do nothing on the connect screen over a live session". Drop upload: not reachable in the
 *    browser mock. Native drag/drop is unavailable under the mock (src/app-upload.ts falls back when the drop
 *    tracker cannot install), so only the keyboard and button browse actions are covered.
 * 4. "each tab keeps its own folder, filter, sort, and history on one connection"
 * 5. "rapid A to B to A switching keeps each tab's folder"
 * 6. "a New tab that connects the live connection binds to it with no connect or disconnect IPC"
 * 7. "activating a tab on another server asks about transfers, and Cancel keeps the live tab active".
 *    The Continue branch of that prompt is not asserted here.
 * 8. "an offline saved tab reconnects on click; an offline unsaved tab shows the prefilled connect screen"
 * 9. "closing the live tab with transfers running asks first, and Cancel keeps it";
 *    "closing a tab never reconnects its neighbor, and closing the last live tab disconnects"
 * 10. "closing the only tab leaves exactly one New tab"
 * 11. "closing a tab never reconnects its neighbor, and closing the last live tab disconnects"
 * 12. "a tab click during an in-flight connect is ignored";
 *     "a tab click during an in-flight connection test is ignored"
 * 13. "the lock hides the strip, the lock view blocks Ctrl+T, and tabs survive unlock"
 * 14. "unsaved inspector edits: a tab switch asks, and Cancel keeps the edit"
 * 15. "tab state holds no secret or session ID"
 * 16. "deleting a saved connection a tab is bound to keeps the tab"
 * 17. "the tab strip does not overlap +, the brand, or the switcher at 820px and 700px";
 *     "the strip caps at 12 tabs"
 * 18. "Ctrl+T, Ctrl+W, Ctrl+Tab and Ctrl+Shift+Tab work"; "Ctrl+T is ignored inside a modal dialog";
 *     "on macOS the app menu's New Tab and Close Tab drive the strip, and Meta+T in the page does not double-fire"
 * 19. "a new tab connecting a saved SFTP bookmark whose remembered folder is gone opens home with a notice"
 * 20. "a new tab with a different typed secret does not join the live session"
 * 21. "a listing that commits after a switch to a top-level tab does not leak into it"
 * 22. "a tab left unsettled by a superseded restore keeps its folder after it reconnects"
 * 23. "a tab switch during the post-connect restore stops the folder step" (src/tests/app-connection-ux.test.ts)
 * 24, 25. "a new tab keeps its typed S3 form across a switch, without the secret" and
 *     "a new tab keeps its typed SFTP form across a switch, without the password"; the store keeps only the
 *     non-secret fields (src/tests/tabs.test.ts, "setTabDraft").
 *
 * Extra checks not in the inventory: tab labels and aria-selected stay correct after switching; the strip's
 * DOM contract (no `#conn-switcher-add`).
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  FULL_CREATE_ONLY,
  countOf,
  openCopyMoveFromRow,
  saveArtifact,
} from "./helpers";
import {
  MOCK_SFTP_SERVER_KEY,
  connectMockListing,
  installLayoutTauriMock,
  openMockListing,
  readMockCallLog,
  setMockCommandError,
  setMockListingHold,
  type LayoutMockOptions,
} from "./tauri-layout";

const ARTIFACT_SUITE = "ux-tabs";
const ENDPOINT = "https://layout-test.invalid";
const OTHER_ENDPOINT = "https://other-test.invalid";
const ACCESS_KEY = "layout-access-key";
const SECRET = "layout-secret-key";
const FILE_ROW = ".object-row--file";
const ARCHIVE_FOLDER = '.object-row--folder[data-prefix="archive/"]';
const TRANSFER_PROMPT = "Transfers in progress";

const PRODUCTION = {
  name: "Production",
  endpoint: ENDPOINT,
  region: "us-east-1",
  access_key: ACCESS_KEY,
  secret_key: "stored-secret",
};

const STAGING = {
  name: "Staging",
  endpoint: OTHER_ENDPOINT,
  region: "us-east-1",
  access_key: ACCESS_KEY,
  secret_key: "stored-secret",
};

const SFTP_FILES = {
  name: "Files",
  endpoint: "sftp://files.example.test:22",
  region: "",
  access_key: "demo",
  secret_key: "sftp-password",
  protocol: "sftp",
  sftp: { auth: "password", host_key: MOCK_SFTP_SERVER_KEY },
};

/** One object in the root, a copy target, and transfers held until released. */
const COPY_LISTING: LayoutMockOptions = {
  objectCount: 1,
  prefixes: [],
  createOnlyCapabilities: FULL_CREATE_ONLY,
  listObjectsByPrefix: { "destination/": { objects: [], prefixes: [] } },
  transferBackend: { holdCopies: true },
};

function tabs(page: Page): Locator {
  return page.locator("#tab-list .tab-strip__tab");
}

function tabSelect(page: Page, index: number): Locator {
  return page.locator('#tab-list [role="tab"]').nth(index);
}

function tabClose(page: Page, index: number): Locator {
  return page.locator("#tab-list .tab-strip__close").nth(index);
}

function tabNew(page: Page): Locator {
  return page.locator("#tab-new");
}

function breadcrumbs(page: Page): Locator {
  return page.locator(".breadcrumb__segment");
}

function archiveCrumb(page: Page): Locator {
  return page.locator(".breadcrumb__segment", { hasText: "archive" });
}

/** Emit a native menu tab command through the mocked Tauri event bus. */
async function emitMenuTabCommand(
  page: Page,
  payload: "newTab" | "closeTab",
): Promise<void> {
  await page.evaluate(
    (menuPayload) =>
      (
        window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (command: string, args: object) => Promise<unknown>;
          };
        }
      ).__TAURI_INTERNALS__.invoke("plugin:event|emit", {
        event: "menu-tab-command",
        payload: menuPayload,
      }),
    payload,
  );
}

async function callCount(page: Page, command: string): Promise<number> {
  return countOf(await readMockCallLog(page), command);
}

/** Open a New tab with the header-independent `#tab-new` button. */
async function openNewTab(page: Page): Promise<void> {
  await tabNew(page).click();
  await expect(page.locator("#connection-screen")).toBeVisible();
  await expect(page.locator("#main-layout")).toBeHidden();
}

/**
 * Join the live session from a New tab. The typed secret stays empty, so the
 * open connection is reused and no connect runs.
 */
async function joinLiveSession(page: Page): Promise<void> {
  await page.locator("#conn-endpoint").fill(ENDPOINT);
  await page.locator("#conn-access-key").fill(ACCESS_KEY);
  await page.locator("#conn-secret-key").fill("");
  await page.locator("#connect-btn").click();
  await expect(page.locator("#main-layout")).toBeVisible();
}

async function enterArchive(page: Page): Promise<void> {
  await page.locator(ARCHIVE_FOLDER).focus();
  await page.keyboard.press("Enter");
  await expect(archiveCrumb(page)).toBeVisible();
}

async function startCopyOfFirstFile(page: Page): Promise<void> {
  await openCopyMoveFromRow(page, page.locator(FILE_ROW).first());
  await page.locator("#copy-move-path").fill("destination/");
  await page.locator("#copy-move-copy-btn").click();
  await expect(page.locator("#copy-move-overlay")).not.toHaveClass(/active/);
}

/**
 * Wrap `invoke` so a `connect` can be held in flight. The call is still
 * recorded by the mock before the hold, so `connect` counts stay exact.
 */
async function installConnectGate(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const gate = { hold: false };
    (window as unknown as { __CONNECT_GATE__: typeof gate }).__CONNECT_GATE__ =
      gate;
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: (command: string, args: unknown) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__;
    const original = internals.invoke;
    internals.invoke = async (command: string, args: unknown) => {
      const result = await original(command, args);
      if (command === "connect" && gate.hold) {
        return new Promise<never>(() => undefined);
      }
      return result;
    };
  });
}

async function setConnectGate(page: Page, hold: boolean): Promise<void> {
  await page.evaluate((value) => {
    (
      window as unknown as { __CONNECT_GATE__: { hold: boolean } }
    ).__CONNECT_GATE__.hold = value;
  }, hold);
}

test.describe("workspace tabs", () => {
  test("+ and the switcher New item open a New tab without disconnecting the live session", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await expect(page.locator("#conn-switcher-add")).toHaveCount(0);
    const disconnects = await callCount(page, "disconnect");

    await openNewTab(page);
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabSelect(page, 1)).toHaveText("New tab");
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "false");
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "true");
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "false");
    expect(await callCount(page, "disconnect")).toBe(disconnects);

    await page.locator("#conn-switcher-btn").click();
    await expect(page.locator("#conn-switcher-menu")).toBeVisible();
    await page.locator("#conn-switcher-new").click();
    await expect(tabs(page)).toHaveCount(3);
    await expect(tabSelect(page, 2)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#connection-screen")).toBeVisible();
    expect(await callCount(page, "disconnect")).toBe(disconnects);

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "plus-opens-new-tab",
      await readMockCallLog(page),
    );
  });

  test("a New tab that connects the live connection binds to it with no connect or disconnect IPC", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    const connects = await callCount(page, "connect");
    const disconnects = await callCount(page, "disconnect");

    await openNewTab(page);
    await connectMockListing(page, ENDPOINT);

    await expect(page.locator("#main-layout")).toBeVisible();
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "true");
    await expect(tabSelect(page, 1)).toHaveText(/^Production/);
    expect(await callCount(page, "connect")).toBe(connects);
    expect(await callCount(page, "disconnect")).toBe(disconnects);

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "same-connection-binds",
      await readMockCallLog(page),
    );
  });

  test("a new tab with a different typed secret does not join the live session", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    const connects = await callCount(page, "connect");
    const disconnects = await callCount(page, "disconnect");

    await openNewTab(page);
    await page.locator("#conn-endpoint").fill(ENDPOINT);
    await page.locator("#conn-access-key").fill(ACCESS_KEY);
    await page.locator("#conn-secret-key").fill("wrong-secret");
    await page.locator("#connect-btn").click();

    await expect(page.locator("#conn-form-error")).toHaveText(
      "This connection is already open in another tab with a different secret. Clear the secret to use the open connection.",
    );
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect(page.locator("#main-layout")).toBeHidden();
    await expect(tabSelect(page, 1)).toHaveText("New tab");
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "false");
    expect(await callCount(page, "connect")).toBe(connects);
    expect(await callCount(page, "disconnect")).toBe(disconnects);

    await page.locator("#conn-secret-key").fill("");
    await page.locator("#connect-btn").click();
    await expect(page.locator("#main-layout")).toBeVisible();
    await expect(tabSelect(page, 1)).toHaveText(/^Production/);
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "true");
    expect(await callCount(page, "connect")).toBe(connects);
    expect(await callCount(page, "disconnect")).toBe(disconnects);

    const storage = await page.evaluate(() =>
      JSON.stringify({
        local: Object.fromEntries(
          Object.keys(localStorage).map((key) => [
            key,
            localStorage.getItem(key),
          ]),
        ),
        session: Object.fromEntries(
          Object.keys(sessionStorage).map((key) => [
            key,
            sessionStorage.getItem(key),
          ]),
        ),
      }),
    );
    expect(storage).not.toContain("wrong-secret");
    expect(storage).not.toContain(SECRET);

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "different-secret-does-not-join",
      await readMockCallLog(page),
    );
  });

  test("each tab keeps its own folder, filter, sort, and history on one connection", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION],
      objectCount: 3,
      prefixes: ["archive/"],
    });
    await enterArchive(page);
    await page.locator("#filter-input").fill("000");
    await page.locator('th[data-sort="size"] .sort-trigger').click();
    await expect(page.locator('th[data-sort="size"]')).toHaveAttribute(
      "aria-sort",
      "descending",
    );

    await openNewTab(page);
    await connectMockListing(page, ENDPOINT);
    await expect(breadcrumbs(page)).toHaveCount(1);
    await expect(page.locator("#filter-input")).toHaveValue("");
    await expect(page.locator('th[data-sort="size"]')).not.toHaveAttribute(
      "aria-sort",
      "descending",
    );

    await tabSelect(page, 0).click();
    await expect(archiveCrumb(page)).toBeVisible();
    await expect(page.locator("#filter-input")).toHaveValue("000");
    await expect(page.locator('th[data-sort="size"]')).toHaveAttribute(
      "aria-sort",
      "descending",
    );
    await expect(page.locator("#nav-back")).toBeEnabled();
    await page.locator("#nav-back").click();
    await expect(breadcrumbs(page)).toHaveCount(1);

    expect(await callCount(page, "connect")).toBe(1);
    expect(await callCount(page, "disconnect")).toBe(0);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "per-tab-view-state",
      await readMockCallLog(page),
    );
  });

  test("rapid A to B to A switching keeps each tab's folder", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION],
      objectCount: 3,
      prefixes: ["archive/"],
    });
    await enterArchive(page);
    await openNewTab(page);
    await connectMockListing(page, ENDPOINT);

    await tabSelect(page, 0).click();
    await tabSelect(page, 1).click();
    await tabSelect(page, 0).click();
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(archiveCrumb(page)).toBeVisible();

    await tabSelect(page, 1).click();
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(breadcrumbs(page)).toHaveCount(1);
    await expect(archiveCrumb(page)).toHaveCount(0);

    expect(await callCount(page, "connect")).toBe(1);
    expect(await callCount(page, "disconnect")).toBe(0);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "rapid-switch-keeps-folders",
      await readMockCallLog(page),
    );
  });

  test("activating a tab on another server asks about transfers, and Cancel keeps the live tab active", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      ...COPY_LISTING,
      bookmarks: [PRODUCTION, STAGING],
    });
    await openNewTab(page);
    await connectMockListing(page, OTHER_ENDPOINT);
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "false");
    await startCopyOfFirstFile(page);
    await expect.poll(() => callCount(page, "copy_object_to")).toBe(1);
    const connects = await callCount(page, "connect");
    const disconnects = await callCount(page, "disconnect");

    await tabSelect(page, 0).click();
    await expect(page.locator("#dialog-title")).toHaveText(TRANSFER_PROMPT);
    await page.locator("#dialog-cancel").click();
    await expect(page.locator("#dialog-overlay")).toBeHidden();

    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "false");
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "true");
    await expect(page.locator("#main-layout")).toBeVisible();
    expect(await callCount(page, "connect")).toBe(connects);
    expect(await callCount(page, "disconnect")).toBe(disconnects);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "activate-transfer-prompt-cancel",
      await readMockCallLog(page),
    );
  });

  test("an offline saved tab reconnects on click; an offline unsaved tab shows the prefilled connect screen", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await openNewTab(page);
    await connectMockListing(page, OTHER_ENDPOINT);
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "false");

    const connects = await callCount(page, "connect");
    await tabSelect(page, 0).click();
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "true");
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#main-layout")).toBeVisible();
    expect(await callCount(page, "connect")).toBe(connects + 1);

    await tabSelect(page, 1).click();
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect(page.locator("#main-layout")).toBeHidden();
    await expect(page.locator("#conn-endpoint")).toHaveValue(OTHER_ENDPOINT);
    await expect(page.locator("#conn-access-key")).toHaveValue(ACCESS_KEY);
    await expect(page.locator("#conn-secret-key")).toHaveValue("");
    expect(await callCount(page, "connect")).toBe(connects + 1);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "offline-tab-reconnect",
      await readMockCallLog(page),
    );
  });

  test("a failed reconnect keeps the tab, shows the connect screen, and leaves other tabs intact", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await openNewTab(page);
    await connectMockListing(page, OTHER_ENDPOINT);
    await setMockCommandError(page, "connect", "Mock connect refused");

    await tabSelect(page, 0).click();
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect(page.locator("#main-layout")).toBeHidden();
    await expect(page.getByText("Mock connect refused").first()).toBeVisible();

    await expect(tabs(page)).toHaveCount(2);
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "false");
    await expect(tabs(page).nth(0)).toContainText("Production");
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "false");
    await expect(tabs(page).nth(1)).toContainText("other-test.invalid");
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "failed-reconnect-keeps-tab",
      await readMockCallLog(page),
    );
  });

  test("closing a tab never reconnects its neighbor, and closing the last live tab disconnects", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await openNewTab(page);
    await connectMockListing(page, OTHER_ENDPOINT);
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "false");
    const connects = await callCount(page, "connect");
    const disconnects = await callCount(page, "disconnect");

    await tabClose(page, 1).click();
    await expect(tabs(page)).toHaveCount(1);
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect(page.locator("#main-layout")).toBeHidden();
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "false");
    expect(await callCount(page, "connect")).toBe(connects);
    expect(await callCount(page, "disconnect")).toBe(disconnects + 1);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "close-no-auto-reconnect",
      await readMockCallLog(page),
    );
  });

  test("closing the live tab with transfers running asks first, and Cancel keeps it", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { ...COPY_LISTING, bookmarks: [PRODUCTION] });
    await startCopyOfFirstFile(page);
    await expect.poll(() => callCount(page, "copy_object_to")).toBe(1);

    await tabClose(page, 0).click();
    await expect(page.locator("#dialog-title")).toHaveText(TRANSFER_PROMPT);
    await page.locator("#dialog-cancel").click();
    await expect(page.locator("#dialog-overlay")).toBeHidden();
    await expect(tabs(page)).toHaveCount(1);
    await expect(page.locator("#main-layout")).toBeVisible();
    expect(await callCount(page, "disconnect")).toBe(0);

    await tabClose(page, 0).click();
    await expect(page.locator("#dialog-title")).toHaveText(TRANSFER_PROMPT);
    await page.locator("#dialog-ok").click();
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect.poll(() => callCount(page, "disconnect")).toBe(1);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "close-transfer-prompt",
      await readMockCallLog(page),
    );
  });

  test("closing the only tab leaves exactly one New tab", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await tabClose(page, 0).click();

    await expect(tabs(page)).toHaveCount(1);
    await expect(tabSelect(page, 0)).toHaveText("New tab");
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "false");
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect.poll(() => callCount(page, "disconnect")).toBe(1);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "only-tab-close",
      await readMockCallLog(page),
    );
  });

  test("a tab click during an in-flight connect is ignored", async ({
    page,
  }, testInfo) => {
    await installLayoutTauriMock(page, { bookmarks: [PRODUCTION] });
    await installConnectGate(page);
    await page.goto("/");
    await connectMockListing(page, ENDPOINT);
    await openNewTab(page);

    await setConnectGate(page, true);
    await page.locator("#conn-endpoint").fill(OTHER_ENDPOINT);
    await page.locator("#conn-access-key").fill(ACCESS_KEY);
    await page.locator("#conn-secret-key").fill(SECRET);
    await page.locator("#connect-btn").click();
    await expect(page.locator("#connect-btn")).toHaveText("Cancel");
    const connects = await callCount(page, "connect");

    await tabSelect(page, 0).click({ force: true });
    await tabNew(page).click({ force: true });
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "false");
    expect(await callCount(page, "connect")).toBe(connects);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "in-flight-connect-tab-click",
      await readMockCallLog(page),
    );
  });

  test("a tab click during an in-flight connection test is ignored", async ({
    page,
  }, testInfo) => {
    // Test connection returns early while a session is live, so no session
    // is connected here: the test runs from the unbound start state.
    await installLayoutTauriMock(page, { bookmarks: [PRODUCTION] });
    await installConnectGate(page);
    await page.goto("/");
    await tabNew(page).click();
    await expect(tabs(page)).toHaveCount(2);

    await setConnectGate(page, true);
    await page.locator("#conn-endpoint").fill(OTHER_ENDPOINT);
    await page.locator("#conn-access-key").fill(ACCESS_KEY);
    await page.locator("#conn-secret-key").fill(SECRET);
    await page.locator("#conn-test-btn").click();
    await expect(page.locator("#conn-test-btn")).toBeDisabled();

    await tabSelect(page, 0).click({ force: true });
    await tabNew(page).click({ force: true });
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "false");
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "in-flight-test-tab-click",
      await readMockCallLog(page),
    );
  });

  test("deleting a saved connection a tab is bound to keeps the tab", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION, STAGING] });
    await openNewTab(page);
    await page
      .locator(
        '#conn-saved-list .bookmark__menu[aria-label="More actions for Production"]',
      )
      .click();
    await page
      .locator('#conn-saved-list [role="menuitem"][data-delete="0"]')
      .click();
    await expect(page.locator("#dialog-title")).toContainText(
      /delete saved connection/i,
    );
    await page.locator("#dialog-ok").click();

    await expect(
      page.locator("#conn-saved-list .bookmark-item", {
        hasText: "Production",
      }),
    ).toHaveCount(0);
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "true");
    await expect(tabs(page).nth(0)).toContainText("layout-test.invalid");

    await tabSelect(page, 0).click();
    await expect(page.locator("#main-layout")).toBeVisible();
    await expect(page.locator("#connection-screen")).toBeHidden();
    expect(await callCount(page, "connect")).toBe(1);
    expect(await callCount(page, "disconnect")).toBe(0);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "delete-saved-while-bound",
      await readMockCallLog(page),
    );
  });

  test("unsaved inspector edits: a tab switch asks, and Cancel keeps the edit", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION], objectCount: 2 });
    await openNewTab(page);
    await connectMockListing(page, ENDPOINT);

    await page.locator(`${FILE_ROW} .object-name`).first().click();
    const inspector = page.locator("#inspector-panel");
    if (await inspector.isHidden()) {
      await page.locator("#btn-inspector").click();
    }
    await expect(inspector).toBeVisible();
    await inspector.locator('[data-inspector-tab="metadata"]').click();
    await page.locator("#metadata-add-row").click();
    await page.locator(".metadata-entry__key").last().fill("x-audit");

    await tabSelect(page, 0).click();
    await expect(page.locator("#dialog-title")).toHaveText("Discard changes?");
    await page.locator("#dialog-cancel").click();
    await expect(page.locator("#dialog-overlay")).toBeHidden();

    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(inspector).toBeVisible();
    await expect(page.locator(".metadata-entry__key").last()).toHaveValue(
      "x-audit",
    );
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "inspector-edit-tab-switch",
      await readMockCallLog(page),
    );
  });

  test("tab state holds no secret or session ID", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await openNewTab(page);
    await connectMockListing(page, ENDPOINT);
    await openNewTab(page);
    await connectMockListing(page, OTHER_ENDPOINT);
    await expect(tabs(page)).toHaveCount(3);

    const strip = JSON.stringify(
      await page.locator("#tab-strip").evaluate((root) =>
        [root, ...Array.from(root.querySelectorAll("*"))].map((el) => ({
          data: Object.fromEntries(
            Array.from(el.attributes)
              .filter((attr) => attr.name.startsWith("data-"))
              .map((attr) => [attr.name, attr.value]),
          ),
          label: el.textContent?.trim() ?? "",
          aria: el.getAttribute("aria-label") ?? "",
        })),
      ),
    );
    const storage = await page.evaluate(() =>
      JSON.stringify({
        local: Object.fromEntries(
          Object.keys(localStorage).map((key) => [
            key,
            localStorage.getItem(key),
          ]),
        ),
        session: Object.fromEntries(
          Object.keys(sessionStorage).map((key) => [
            key,
            sessionStorage.getItem(key),
          ]),
        ),
      }),
    );

    expect(strip).toContain("Production");
    for (const haystack of [strip, storage]) {
      expect(haystack).not.toContain(SECRET);
      expect(haystack).not.toContain("browser-layout-connection");
    }
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "no-secret-in-tab-state",
      await readMockCallLog(page),
    );
  });

  test("browse shortcuts do nothing on the connect screen over a live session", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION],
      objectCount: 3,
      prefixes: ["archive/"],
    });
    await page.locator(FILE_ROW).first().click();
    await openNewTab(page);
    const listings = await callCount(page, "list_objects");
    const deletes = await callCount(page, "delete_objects");
    const folders = await callCount(page, "create_folder");
    const uploads = await callCount(page, "pick_upload_files");

    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    for (const key of ["Delete", "Control+a", "F5", "Control+n", "Control+u"]) {
      await page.keyboard.press(key);
    }
    await expect(page.locator("#dialog-overlay")).not.toHaveClass(/active/);
    await expect(page.locator("#connection-screen")).toBeVisible();
    expect(await callCount(page, "list_objects")).toBe(listings);
    expect(await callCount(page, "delete_objects")).toBe(deletes);
    expect(await callCount(page, "create_folder")).toBe(folders);
    expect(await callCount(page, "pick_upload_files")).toBe(uploads);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "browse-shortcuts-blocked",
      await readMockCallLog(page),
    );
  });

  test("the lock hides the strip, the lock view blocks Ctrl+T, and tabs survive unlock", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION],
      security: { encryption_enabled: true, unlocked: true },
      unlockPasswords: ["correct-password"],
    });
    await openNewTab(page);
    await connectMockListing(page, ENDPOINT);
    await expect(tabs(page)).toHaveCount(2);

    await page.locator("#settings-btn").click();
    await page.locator("#settings-tab-security").click();
    await page.locator("#security-lock-btn").click();
    await expect(page.locator("#tab-strip")).toBeHidden();

    await page.locator("#settings-btn").click();
    await page.locator("#settings-tab-security").click();
    await page.locator("#security-unlock-btn").click();
    await expect(page.locator("#lock-view")).toBeVisible();
    await page.keyboard.press("Control+t");
    await expect(tabs(page)).toHaveCount(2);

    await page.locator("#lock-view-password").fill("correct-password");
    await page.locator("#lock-view-unlock").click();
    await expect(page.locator("#lock-view")).toBeHidden();
    await expect(page.locator("#tab-strip")).toBeVisible();
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "lock-hides-strip",
      await readMockCallLog(page),
    );
  });

  test("a new tab connecting a saved SFTP bookmark whose remembered folder is gone opens home with a notice", async ({
    page,
  }, testInfo) => {
    await installLayoutTauriMock(page, {
      bookmarks: [PRODUCTION, SFTP_FILES],
      sftp: {
        hostKey: "pinned-ok",
        homePath: "/home/demo",
        files: [
          { path: "/home/demo", kind: "dir" },
          { path: "/home/demo/notes.txt", kind: "file", text: "hello" },
        ],
      },
    });
    await page.addInitScript(
      ({ key }) => {
        window.localStorage.setItem(
          "s3-sidekick.connection-memory",
          JSON.stringify({
            [key]: {
              bucket: "files.example.test",
              prefix: "var/gone/",
              lastUsedAt: 1_700_000_000_000,
            },
          }),
        );
      },
      { key: `${SFTP_FILES.name}\n${SFTP_FILES.endpoint}` },
    );
    await page.goto("/");
    await connectMockListing(page, ENDPOINT);
    await openNewTab(page);

    await page
      .locator("#conn-saved-list .bookmark-item", { hasText: "Files" })
      .locator(".bookmark-item__connect")
      .click();
    await expect(page.locator("#status")).toHaveText(
      "/var/gone is no longer available. Opened your home folder.",
    );
    await expect(page.locator("#object-tbody")).toContainText("notes.txt");

    const listed = (await readMockCallLog(page))
      .filter((call) => call.command === "sftp_list_dir")
      .map((call) => String((call.args as { path?: unknown }).path));
    expect(listed).toEqual(["/var/gone", "/home/demo"]);
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "true");
    await expect(tabs(page).nth(1)).toContainText("Files");
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "false");
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "sftp-remembered-folder-gone",
      await readMockCallLog(page),
    );
  });

  test("the tab strip does not overlap +, the brand, or the switcher at 820px and 700px", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await openNewTab(page);
    await openNewTab(page);
    await expect(tabs(page)).toHaveCount(3);

    for (const width of [820, 700]) {
      await page.setViewportSize({ width, height: 640 });
      await expect(tabNew(page)).toBeVisible();
      const overlaps = await page.evaluate(() => {
        const named: Array<[string, DOMRect | null]> = [];
        document
          .querySelectorAll("#tab-list .tab-strip__tab")
          .forEach((el, index) =>
            named.push([`tab ${index}`, el.getBoundingClientRect()]),
          );
        named.push([
          "brand",
          document.querySelector(".header__brand")?.getBoundingClientRect() ??
            null,
        ]);
        named.push([
          "switcher",
          document
            .getElementById("conn-switcher-btn")
            ?.getBoundingClientRect() ?? null,
        ]);
        const add = document.getElementById("tab-new")?.getBoundingClientRect();
        const hit = (a: DOMRect | undefined, b: DOMRect | null): boolean =>
          Boolean(
            a &&
            b &&
            a.width > 0 &&
            b.width > 0 &&
            a.left < b.right &&
            b.left < a.right &&
            a.top < b.bottom &&
            b.top < a.bottom,
          );
        return named.filter(([, rect]) => hit(add, rect)).map(([name]) => name);
      });
      expect(overlaps, `width ${width}`).toEqual([]);
    }
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "narrow-width-no-overlap",
      await readMockCallLog(page),
    );
  });

  test("the strip caps at 12 tabs", async ({ page }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    for (let count = 2; count <= 12; count += 1) {
      await tabNew(page).click();
      await expect(tabs(page)).toHaveCount(count);
    }

    // Either the button is disabled or the extra click adds nothing.
    await tabNew(page).click({ force: true });
    await expect(tabs(page)).toHaveCount(12);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "twelve-tab-cap",
      await readMockCallLog(page),
    );
  });

  test("Ctrl+T, Ctrl+W, Ctrl+Tab and Ctrl+Shift+Tab work", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await page.keyboard.press("Control+t");
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#connection-screen")).toBeVisible();
    expect(await callCount(page, "disconnect")).toBe(0);

    await connectMockListing(page, ENDPOINT);
    await page.keyboard.press("Control+Tab");
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "false");
    await page.keyboard.press("Control+Shift+Tab");
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("Control+w");
    await expect(tabs(page)).toHaveCount(1);
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#main-layout")).toBeVisible();
    expect(await callCount(page, "disconnect")).toBe(0);
    expect(await callCount(page, "connect")).toBe(1);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "keyboard-tabs",
      await readMockCallLog(page),
    );
  });

  test("Ctrl+T is ignored inside a modal dialog", async ({
    page,
  }, testInfo) => {
    // Test connection returns early while a session is live, so no session
    // is connected here: the dialog is opened from the unbound start state.
    await installLayoutTauriMock(page, { bookmarks: [PRODUCTION] });
    await page.goto("/");
    await page.locator("#conn-endpoint").fill("http://remote.example.com");
    await page.locator("#conn-access-key").fill(ACCESS_KEY);
    await page.locator("#conn-secret-key").fill(SECRET);
    await page.locator("#conn-test-btn").click();
    await expect(page.locator("#dialog-title")).toHaveText(
      "Insecure connection",
    );
    await page.keyboard.press("Control+t");
    await expect(tabs(page)).toHaveCount(1);
    await page.locator("#dialog-cancel").click();
    await expect(page.locator("#dialog-overlay")).toBeHidden();
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "modal-blocks-ctrl-t",
      await readMockCallLog(page),
    );
  });

  test("on macOS the app menu's New Tab and Close Tab drive the strip, and Meta+T in the page does not double-fire", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION], platform: "macos" });
    // The native menu owns Cmd+T, and the browser mock has no menu, so the
    // page keydown must leave the strip alone.
    await page.keyboard.press("Meta+t");
    await expect(tabs(page)).toHaveCount(1);

    await emitMenuTabCommand(page, "newTab");
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");

    await emitMenuTabCommand(page, "closeTab");
    await expect(tabs(page)).toHaveCount(1);
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    expect(await callCount(page, "disconnect")).toBe(0);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "macos-meta-shortcuts",
      await readMockCallLog(page),
    );
  });

  test("a new tab keeps its typed S3 form across a switch, without the secret", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    const connects = await callCount(page, "connect");
    await openNewTab(page);
    await page.locator("#conn-endpoint").fill("https://draft.example.test");
    await page.locator("#conn-region").fill("eu-west-1");
    await page.locator("#conn-access-key").fill("draft-access-key");
    await page.locator("#conn-secret-key").fill("draft-secret");

    await tabSelect(page, 0).click();
    await expect(page.locator("#main-layout")).toBeVisible();
    await tabSelect(page, 1).click();
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#connection-screen")).toBeVisible();

    await expect(page.locator("#conn-endpoint")).toHaveValue(
      "https://draft.example.test",
    );
    await expect(page.locator("#conn-region")).toHaveValue("eu-west-1");
    await expect(page.locator("#conn-access-key")).toHaveValue(
      "draft-access-key",
    );
    await expect(page.locator("#conn-secret-key")).toHaveValue("");
    expect(await callCount(page, "connect")).toBe(connects);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "s3-form-draft-kept",
      await readMockCallLog(page),
    );
  });

  test("a new tab keeps its typed SFTP form across a switch, without the password", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await openNewTab(page);
    await page.getByRole("radio", { name: "SFTP", exact: true }).check();
    await page.locator("#conn-sftp-host").fill("files.draft.example.test");
    await page.locator("#conn-sftp-port").fill("2222");
    await page.locator("#conn-sftp-username").fill("deploy");
    await page.locator("#conn-sftp-password").fill("draft-password");

    await tabSelect(page, 0).click();
    await expect(page.locator("#main-layout")).toBeVisible();
    await tabSelect(page, 1).click();
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#connection-screen")).toBeVisible();

    await expect(
      page.getByRole("radio", { name: "SFTP", exact: true }),
    ).toBeChecked();
    await expect(page.locator("#conn-sftp-host")).toHaveValue(
      "files.draft.example.test",
    );
    await expect(page.locator("#conn-sftp-port")).toHaveValue("2222");
    await expect(page.locator("#conn-sftp-username")).toHaveValue("deploy");
    await expect(page.locator("#conn-sftp-password")).toHaveValue("");
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "sftp-form-draft-kept",
      await readMockCallLog(page),
    );
  });

  test("a listing that commits after a switch to a top-level tab does not leak into it", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION],
      objectCount: 3,
      prefixes: ["archive/"],
    });
    const connects = await callCount(page, "connect");
    await openNewTab(page);
    await joinLiveSession(page);
    await expect(breadcrumbs(page)).toHaveCount(0);

    await tabSelect(page, 0).click();
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(breadcrumbs(page)).toHaveCount(1);

    // Hold the folder listing in A, then switch to B before it resolves.
    await setMockListingHold(page, true);
    const listings = await callCount(page, "list_objects");
    await page.locator(ARCHIVE_FOLDER).focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => callCount(page, "list_objects")).toBe(listings + 1);

    await tabSelect(page, 1).click();
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await setMockListingHold(page, false);

    await expect(page.locator("#object-panel")).toBeHidden();
    await expect(breadcrumbs(page)).toHaveCount(0);
    await expect(
      page.locator("#bucket-list .list__item-btn").first(),
    ).toBeVisible();

    // A keeps its committed bucket root; B's label must not pick up A's folder.
    await tabSelect(page, 0).click();
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(breadcrumbs(page)).toHaveCount(1);
    await expect(archiveCrumb(page)).toHaveCount(0);

    await tabSelect(page, 1).click();
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(tabSelect(page, 1)).toHaveText("Production");
    await expect(breadcrumbs(page)).toHaveCount(0);

    expect(await callCount(page, "connect")).toBe(connects);
    expect(await callCount(page, "disconnect")).toBe(0);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "stale-listing-top-level-tab",
      await readMockCallLog(page),
    );
  });

  test("a tab left unsettled by a superseded restore keeps its folder after it reconnects", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION, STAGING],
      objectCount: 3,
      prefixes: ["archive/"],
    });
    // B joins the live session and opens the bucket.
    await openNewTab(page);
    await joinLiveSession(page);
    await page.locator("#bucket-list .list__item-btn").first().click();
    await expect(breadcrumbs(page)).toHaveCount(1);

    // C takes the live session on the second server; A and B go offline.
    await openNewTab(page);
    await connectMockListing(page, OTHER_ENDPOINT);
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "false");
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "false");

    // A reconnects Production, so B is live again on the same session.
    await tabSelect(page, 0).click();
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "true");
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "true");

    // Click B, then A, while B's listing is held: B's restore is superseded.
    await setMockListingHold(page, true);
    const listings = await callCount(page, "list_objects");
    await tabSelect(page, 1).click();
    await expect
      .poll(() => callCount(page, "list_objects"))
      .toBeGreaterThan(listings);
    await tabSelect(page, 0).click();
    await expect
      .poll(() => callCount(page, "list_objects"))
      .toBeGreaterThan(listings + 1);
    await setMockListingHold(page, false);
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(breadcrumbs(page)).toHaveCount(1);

    // The second-server tab takes the session, then B reconnects Production.
    await tabSelect(page, 2).click();
    await expect(tabs(page).nth(2)).toHaveAttribute("data-live", "true");
    await tabSelect(page, 1).click();
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "true");
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(breadcrumbs(page)).toHaveCount(1);

    // Open a folder in B, switch away and back: B must show the new folder.
    await enterArchive(page);
    await tabSelect(page, 0).click();
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await tabSelect(page, 1).click();
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(archiveCrumb(page)).toBeVisible();
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "unsettled-tab-keeps-folder",
      await readMockCallLog(page),
    );
  });
});
