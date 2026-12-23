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
 * Beta 1 workspace audit (added before the regression tests below):
 *
 * 26. While a delayed B to A restore is still listing A's root, an upload shortcut or a native file drop
 *     reaches the still-current B bucket and folder.
 * 27. A failed A root restore re-renders B's objects under A, and leaving A stores B's location in A, so
 *     returning opens B instead of retrying A.
 * 28. A stale A root response that resolves after B was fully restored continues into A's folder listing
 *     even though B is the active tab.
 * 29. Closing a tab whose form has a revealed secret and session token, then disconnecting the live tab,
 *     leaves those credentials in the shared form or web storage and leaves the reveal toggles on.
 * 30. A cross-server connect whose old-session disconnect is delayed binds the session to whichever tab is
 *     clicked during the wait instead of the tab that started the connect.
 * 31. A successful native connect followed by a failed list_buckets leaves the form disabled or the tabs
 *     blocked, with no visible error.
 * 32. A same-session SFTP tab restore that hits "SFTP connection lost" shows a navigation error instead of
 *     disconnecting and offering the reconnect form.
 * 33. A cross-server saved reconnect restores only the bucket/folder and drops the tab's filters, sort, and
 *     back/forward history.
 * 34. A restore commits its bucket root, then the nonempty folder listing fails. The failure clears every
 *     intermediate destination (no root crumb or rows), but Ctrl+U or a drop can still reach the root
 *     picker/upload behind that empty surface, and a folder chosen manually after the Retry row is not kept
 *     when the tab is left and restored.
 * 35. While A's stale root restore is held, a fully restored B is still reported inactive, so B's upload
 *     shortcut does nothing.
 * 36. Cancelling a held connect does not release connection work, so a new tab cannot open before the old
 *     response arrives, which then publishes or tears down a session under that new tab.
 *
 * Beta 1 coverage (one line per item above):
 * 26, 27. "a delayed B to A restore blocks upload and a failed root keeps B out of A"
 * 28, 35. "a stale A root response after B is restored does not navigate A again"
 * 29. "closing a drafted tab and disconnecting the live tab clears revealed secrets"
 * 30. "a connect whose teardown is delayed binds its initiator, not a tab clicked meanwhile"
 * 31. "a failed bucket list after connect leaves the form editable, the error visible, and tabs usable"
 * 32. "an SFTP lost connection during a same-session tab restore disconnects and offers reconnect"
 * 33. "a cross-server saved reconnect restores filters, sort, and back/forward history"
 * 34. "a failed folder restore blocks root upload and keeps a manually chosen folder"
 * 36. "a cancelled held connect does not publish into a new tab"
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
 * Gate, form, sort, and shortcut audit (E2E for the 0.13.1 beta 1 fixes):
 *
 * 37. A native menu newTab or closeTab runs while a dialog or the lock view is up.
 * 38. Closing a live background tab rewrites the active tab's typed endpoint, key, secret, or name.
 * 39. Disconnecting the live active tab leaves its secret in the connect form, or drops its identity.
 * 40. A first connect in a new tab ignores the saved sort preference and shows name ascending.
 * 41. The keyboard shortcut dialog omits "Close window" on macOS, or lists it on other platforms.
 * 42. "+" is pinned to the far edge of the window instead of following the last tab, or is pushed out of view when
 *     the tabs overflow. Covered by "the tab strip does not overlap +, the brand, or the switcher at 820px and
 *     700px" and "the strip caps at 12 tabs".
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
  grantMockDroppedUploadFiles,
  holdNextListing,
  installLayoutTauriMock,
  openMockListing,
  readMockCallLog,
  releaseHeldListings,
  releaseMockDisconnect,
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

/** Gap in px between the last tab's right edge and the + button's left edge. */
async function trailingTabGap(page: Page): Promise<number> {
  return page.evaluate(() => {
    const last = Array.from(
      document.querySelectorAll("#tab-list .tab-strip__tab"),
    )
      .map((el) => el.getBoundingClientRect())
      .sort((a, b) => b.right - a.right)[0];
    const add = document.getElementById("tab-new")?.getBoundingClientRect();
    if (!last || !add) throw new Error("tab strip elements missing");
    return add.left - last.right;
  });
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

/** Open a bucket from the sidebar and wait for its listing panel. */
async function enterBucket(page: Page, name: string): Promise<void> {
  await page.locator("#bucket-list .list__item-btn", { hasText: name }).click();
  await expect(page.locator("#object-panel")).toBeVisible();
}

/** Open a folder row by its trailing-slash S3 prefix. */
async function enterFolder(page: Page, prefix: string): Promise<void> {
  await page.locator(`.object-row--folder[data-prefix="${prefix}"]`).focus();
  await page.keyboard.press("Enter");
  const leaf = prefix.replace(/\/$/, "").split("/").pop() ?? prefix;
  await expect(
    page.locator(".breadcrumb__segment", { hasText: leaf }),
  ).toBeVisible();
}

/** Emit a native drag-and-drop event through the mocked Tauri event bus. */
async function emitDragDrop(
  page: Page,
  event: "tauri://drag-enter" | "tauri://drag-drop" | "tauri://drag-leave",
  payload: Record<string, unknown>,
): Promise<void> {
  await page.evaluate(
    ({ eventName, eventPayload }) =>
      (
        window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (command: string, args: object) => Promise<unknown>;
          };
        }
      ).__TAURI_INTERNALS__.invoke("plugin:event|emit", {
        event: eventName,
        payload: eventPayload,
      }),
    { eventName: event, eventPayload: payload },
  );
}

/** Queue one failing SFTP response, as a server that just dropped the link. */
async function failNextSftp(
  page: Page,
  command: string,
  message: string,
): Promise<void> {
  await page.evaluate(
    ([cmd, text]) => {
      (
        window as unknown as {
          __S3_SFTP_MOCK__: {
            failNext: (name: string, error: string) => void;
          };
        }
      ).__S3_SFTP_MOCK__.failNext(cmd, text);
    },
    [command, message] as const,
  );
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

/**
 * Hold the next `connect` response until `releaseHeldConnect`. The gate records
 * that it is holding, so a test can cancel while the invoke is still pending.
 */
async function installReleasableConnectGate(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const gate: {
      hold: boolean;
      held: boolean;
      release: (() => void) | null;
    } = { hold: true, held: false, release: null };
    (
      window as unknown as { __CONNECT_RELEASE_GATE__: typeof gate }
    ).__CONNECT_RELEASE_GATE__ = gate;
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
      if (command !== "connect" || !gate.hold) return result;
      gate.hold = false;
      gate.held = true;
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      return result;
    };
  });
}

async function connectIsHeld(page: Page): Promise<boolean> {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          __CONNECT_RELEASE_GATE__?: { held: boolean };
        }
      ).__CONNECT_RELEASE_GATE__?.held === true,
  );
}

async function releaseHeldConnect(page: Page): Promise<void> {
  await page.evaluate(() => {
    const gate = (
      window as unknown as {
        __CONNECT_RELEASE_GATE__?: { release: (() => void) | null };
      }
    ).__CONNECT_RELEASE_GATE__;
    gate?.release?.();
  });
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
    await expect(tabs(page)).toHaveCount(1);
    const singleTabGap = await trailingTabGap(page);
    expect(singleTabGap).toBeGreaterThanOrEqual(0);
    expect(singleTabGap).toBeLessThanOrEqual(12);
    await openNewTab(page);
    await openNewTab(page);
    await expect(tabs(page)).toHaveCount(3);
    const defaultGap = await trailingTabGap(page);
    expect(defaultGap).toBeGreaterThanOrEqual(0);
    expect(defaultGap).toBeLessThanOrEqual(12);

    for (const width of [820, 700]) {
      await page.setViewportSize({ width, height: 640 });
      await expect(tabNew(page)).toBeVisible();
      const narrowGap = await trailingTabGap(page);
      expect(narrowGap, `width ${width}`).toBeGreaterThanOrEqual(0);
      expect(narrowGap, `width ${width}`).toBeLessThanOrEqual(12);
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

    await page.setViewportSize({ width: 700, height: 640 });
    const overflow = await page.evaluate(() => {
      const list = document.getElementById("tab-list");
      const strip = document.getElementById("tab-strip");
      const add = document.getElementById("tab-new");
      if (!list || !strip || !add) throw new Error("tab strip missing");
      const listRect = list.getBoundingClientRect();
      const stripRect = strip.getBoundingClientRect();
      const addRect = add.getBoundingClientRect();
      // 1px tolerance covers subpixel rounding from centering the button.
      const rounding = 1;
      return {
        overflows: list.scrollWidth > list.clientWidth,
        listRight: listRect.right,
        addLeft: addRect.left,
        addInsideStrip:
          addRect.left >= stripRect.left - rounding &&
          addRect.right <= stripRect.right + rounding &&
          addRect.top >= stripRect.top - rounding &&
          addRect.bottom <= stripRect.bottom + rounding,
      };
    });
    expect(overflow.overflows).toBe(true);
    expect(overflow.addInsideStrip).toBe(true);
    expect(overflow.addLeft).toBeGreaterThanOrEqual(overflow.listRight - 1);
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

  test("a delayed B to A restore blocks upload and a failed root keeps B out of A", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION],
      buckets: [{ name: "one" }, { name: "two" }],
      objectCount: 0,
      dropUploadFiles: [{ name: "dropped.txt", size: 12 }],
      listObjectsByBucket: {
        one: {
          objects: [
            {
              key: "a-only.txt",
              size: 16,
              last_modified: "2025-01-01T12:00:00.000Z",
              is_folder: false,
            },
          ],
          prefixes: ["A/"],
        },
        two: {
          objects: [
            {
              key: "b-only.txt",
              size: 32,
              last_modified: "2025-01-01T12:00:00.000Z",
              is_folder: false,
            },
          ],
          prefixes: ["B/"],
        },
      },
    });
    await expect(page.locator("#object-tbody")).toContainText("a-only.txt");
    await enterFolder(page, "A/");

    // B joins the one live session and settles at two/B/.
    await openNewTab(page);
    await joinLiveSession(page);
    await enterBucket(page, "two");
    await expect(page.locator("#object-tbody")).toContainText("b-only.txt");
    await enterFolder(page, "B/");
    await expect(page.locator("#object-tbody")).toContainText("b-only.txt");

    // Prove the native drop event path reaches the app before relying on it.
    await emitDragDrop(page, "tauri://drag-enter", {
      paths: ["/tmp/dropped.txt"],
      position: { x: 1, y: 1 },
    });
    await expect(page.locator("#drop-zone-overlay")).toBeVisible();
    await emitDragDrop(page, "tauri://drag-leave", {
      paths: [],
      position: { x: 0, y: 0 },
    });
    await expect(page.locator("#drop-zone-overlay")).toBeHidden();

    // Hold A's root listing: the browser still owns B's bucket and folder.
    await holdNextListing(page, { bucket: "one", prefix: "" });
    const listings = await callCount(page, "list_objects");
    await tabSelect(page, 0).click();
    await expect.poll(() => callCount(page, "list_objects")).toBe(listings + 1);

    const uploads = await callCount(page, "pick_upload_files");
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await page.keyboard.press("Control+u");
    await emitDragDrop(page, "tauri://drag-drop", {
      paths: ["/tmp/dropped.txt"],
      position: { x: 1, y: 1 },
    });
    await page.evaluate(
      () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    );
    expect(await callCount(page, "pick_upload_files")).toBe(uploads);

    // The held root fails: A must not expose B or capture B as its own view.
    await releaseHeldListings(page, "Mock root listing failed");
    await expect(page.locator("#status")).toContainText(
      "Mock root listing failed",
    );
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "two" }),
    ).toHaveCount(0);
    await expect(page.locator("#object-tbody")).not.toContainText("b-only.txt");

    await tabSelect(page, 1).click();
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "two" }),
    ).toBeVisible();
    await expect(page.locator("#object-tbody")).toContainText("b-only.txt");

    // Returning to A retries A's own location; B must not have been saved into it.
    await tabSelect(page, 0).click();
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "one" }),
    ).toBeVisible();
    await expect(page.locator("#object-tbody")).toContainText("a-only.txt");
    await expect(page.locator("#object-tbody")).not.toContainText("b-only.txt");

    // A drop that reached B would have queued an upload under B/ by now.
    const droppedLeak = (await readMockCallLog(page)).filter(
      (call) =>
        ["object_exists", "head_object", "upload_object"].includes(
          call.command,
        ) && JSON.stringify(call.args).includes("dropped.txt"),
    );
    expect(droppedLeak).toEqual([]);
    await expect(page.locator("#transfer-list")).not.toContainText(
      "dropped.txt",
    );

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "delayed-restore-upload-guard",
      await readMockCallLog(page),
    );
  });

  test("a failed folder restore blocks root upload and keeps a manually chosen folder", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION],
      objectCount: 1,
      prefixes: ["left/", "right/", "fresh/"],
    });
    await enterBucket(page, "layout-test-bucket");
    await enterFolder(page, "left/");

    await openNewTab(page);
    await joinLiveSession(page);
    await enterBucket(page, "layout-test-bucket");
    await enterFolder(page, "right/");

    const droppedCalls = async () =>
      (await readMockCallLog(page)).filter(
        (call) =>
          ["object_exists", "head_object", "upload_object"].includes(
            call.command,
          ) && JSON.stringify(call.args).includes("dropped.txt"),
      );

    // Hold only the nonempty left/ listing; the bucket root must commit first.
    await holdNextListing(page, { prefix: "left/" });
    const beforeRestore = (await readMockCallLog(page)).length;
    await tabSelect(page, 0).click();
    await expect
      .poll(async () => {
        const calls = (await readMockCallLog(page)).slice(beforeRestore);
        return (
          calls.some(
            (call) =>
              call.command === "list_objects" &&
              String((call.args as { prefix?: unknown }).prefix) === "",
          ) &&
          calls.some(
            (call) =>
              call.command === "list_objects" &&
              String((call.args as { prefix?: unknown }).prefix) === "left/",
          )
        );
      })
      .toBe(true);

    // Held: neither the shortcut nor a drop may reach a picker or upload.
    await grantMockDroppedUploadFiles(page, [
      { name: "dropped.txt", size: 12 },
    ]);
    const uploads = await callCount(page, "pick_upload_files");
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await page.keyboard.press("Control+u");
    await emitDragDrop(page, "tauri://drag-drop", {
      paths: ["/tmp/dropped.txt"],
      position: { x: 1, y: 1 },
    });
    await page.evaluate(
      () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    );
    expect(await callCount(page, "pick_upload_files")).toBe(uploads);
    expect(await droppedCalls()).toEqual([]);

    // The failure clears every intermediate destination: no root crumb or rows,
    // only the Retry row and the sidebar.
    await releaseHeldListings(page, "Mock folder listing failed");
    await expect(page.locator("#status")).toContainText(
      "Mock folder listing failed",
    );
    const retryRow = page.locator("#object-tbody [data-nav-error]");
    await expect(retryRow).toBeVisible();
    await expect(retryRow.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(page.locator(".breadcrumb__segment")).toHaveCount(0);
    await expect(page.locator("#object-tbody .object-row")).toHaveCount(0);
    await expect(
      page.locator("#bucket-list .list__item-btn", {
        hasText: "layout-test-bucket",
      }),
    ).toBeVisible();
    await expect(page.locator("#transfer-list")).not.toContainText(
      "dropped.txt",
    );

    // Failed: the empty surface is not a root upload destination either.
    await grantMockDroppedUploadFiles(page, [
      { name: "dropped.txt", size: 12 },
    ]);
    const uploadsAfterError = await callCount(page, "pick_upload_files");
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await page.keyboard.press("Control+u");
    await emitDragDrop(page, "tauri://drag-drop", {
      paths: ["/tmp/dropped.txt"],
      position: { x: 1, y: 1 },
    });
    await page.evaluate(
      () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    );
    expect(await callCount(page, "pick_upload_files")).toBe(uploadsAfterError);
    expect(await droppedCalls()).toEqual([]);
    await expect(page.locator("#transfer-list")).not.toContainText(
      "dropped.txt",
    );

    // Re-open the bucket explicitly, then choose fresh/ as the recovery.
    await enterBucket(page, "layout-test-bucket");
    await enterFolder(page, "fresh/");

    await tabSelect(page, 1).click();
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "right" }),
    ).toBeVisible();
    await tabSelect(page, 0).click();
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "fresh" }),
    ).toBeVisible();
    await expect(page.locator("#transfer-list")).not.toContainText(
      "dropped.txt",
    );

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "failed-folder-restore-manual-folder",
      await readMockCallLog(page),
    );
  });

  test("a stale A root response after B is restored does not navigate A again", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION],
      objectCount: 1,
      prefixes: ["one/", "two/"],
    });
    await enterBucket(page, "layout-test-bucket");
    await enterFolder(page, "one/");
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "one" }),
    ).toBeVisible();

    // B joins the same session and fully restores two/.
    await openNewTab(page);
    await joinLiveSession(page);
    await enterBucket(page, "layout-test-bucket");
    await enterFolder(page, "two/");
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "two" }),
    ).toBeVisible();

    // Hold A's root response, then finish B's restore while A is still in flight.
    await holdNextListing(page, { prefix: "" });
    const listings = await callCount(page, "list_objects");
    await tabSelect(page, 0).click();
    await expect.poll(() => callCount(page, "list_objects")).toBe(listings + 1);
    await tabSelect(page, 1).click();
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "two" }),
    ).toBeVisible();
    await expect(page.locator("#object-tbody")).toBeVisible();

    // B is fully restored, so its upload shortcut must reach the picker while
    // A's stale root is still held. The picker returns no files, so nothing
    // uploads.
    const pickers = await callCount(page, "pick_upload_files");
    const uploadObjects = await callCount(page, "upload_object");
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await page.keyboard.press("Control+u");
    await expect
      .poll(() => callCount(page, "pick_upload_files"))
      .toBe(pickers + 1);
    expect(await callCount(page, "upload_object")).toBe(uploadObjects);

    const beforeRelease = (await readMockCallLog(page)).length;
    await releaseHeldListings(page);
    const afterRelease = (await readMockCallLog(page)).slice(beforeRelease);

    // A's stale continuation must not issue its folder listing or repaint B.
    expect(
      afterRelease.filter(
        (call) =>
          call.command === "list_objects" &&
          String((call.args as { prefix?: unknown }).prefix) === "one/",
      ),
    ).toEqual([]);
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "two" }),
    ).toBeVisible();

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "stale-root-after-restore",
      await readMockCallLog(page),
    );
  });

  test("closing a drafted tab and disconnecting the live tab clears revealed secrets", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await openNewTab(page);

    const endpoint = "https://draft-secret.example.test";
    const secret = "fake-reveal-secret-123";
    const token = "fake-reveal-token-456";
    await page.locator("#conn-endpoint").fill(endpoint);
    await page.locator("#conn-access-key").fill("draft-access-key");
    await page.locator("#conn-secret-key").fill(secret);
    await page.locator("#conn-session-token").fill(token);
    await page.locator("#secret-key-toggle").click();
    await page.locator("#session-token-toggle").click();
    await expect(page.locator("#conn-secret-key")).toHaveAttribute(
      "type",
      "text",
    );
    await expect(page.locator("#conn-session-token")).toHaveAttribute(
      "type",
      "text",
    );
    await expect(page.locator("#conn-secret-key")).toHaveValue(secret);
    await expect(page.locator("#conn-session-token")).toHaveValue(token);

    await tabClose(page, 1).click();
    await expect(tabs(page)).toHaveCount(1);
    await expect(page.locator("#main-layout")).toBeVisible();

    await page.locator("#conn-switcher-btn").click();
    await page.locator("#conn-switcher-disconnect").click();
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect(page.locator("#main-layout")).toBeHidden();

    await expect(page.locator("#conn-secret-key")).toHaveValue("");
    await expect(page.locator("#conn-session-token")).toHaveValue("");
    await expect(page.locator("#conn-secret-key")).toHaveAttribute(
      "type",
      "password",
    );
    await expect(page.locator("#conn-session-token")).toHaveAttribute(
      "type",
      "password",
    );
    await expect(page.locator("#secret-key-toggle")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await expect(page.locator("#session-token-toggle")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    const leaked = await page.evaluate(() => ({
      inputs: Array.from(document.querySelectorAll("input"))
        .map((input) => input.value)
        .join("\n"),
      local: JSON.stringify(localStorage),
      session: JSON.stringify(sessionStorage),
      markup: document.body.innerHTML,
    }));
    for (const haystack of [
      leaked.inputs,
      leaked.local,
      leaked.session,
      leaked.markup,
    ]) {
      expect(haystack).not.toContain(secret);
      expect(haystack).not.toContain(token);
    }

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "closed-draft-secrets-cleared",
      await readMockCallLog(page),
    );
  });

  test("a connect whose teardown is delayed binds its initiator, not a tab clicked meanwhile", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION, STAGING],
      holdDisconnect: true,
    });
    await openNewTab(page);
    await joinLiveSession(page);
    await openNewTab(page);
    await expect(tabs(page)).toHaveCount(3);

    // C starts the cross-server connect; its teardown of A's session is held.
    await page
      .locator("#conn-saved-list .bookmark-item", { hasText: "Staging" })
      .locator(".bookmark-item__connect")
      .click();
    await expect.poll(() => callCount(page, "disconnect")).toBe(1);

    // The user tries to visit B while the old disconnect is still in flight.
    // Whether that click is accepted or refused, it must not steal C's session.
    await tabSelect(page, 1).click();

    await releaseMockDisconnect(page);
    await expect.poll(() => callCount(page, "connect")).toBe(2);

    // The session belongs to C; the tabs clicked during the delay keep Production.
    await expect(tabSelect(page, 2)).toContainText("Staging");
    await expect(tabs(page).nth(2)).toHaveAttribute("data-live", "true");
    for (const index of [0, 1]) {
      await expect(tabSelect(page, index)).toContainText("Production");
      await expect(tabs(page).nth(index)).toHaveAttribute("data-live", "false");
    }

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "delayed-teardown-initiator",
      await readMockCallLog(page),
    );
  });

  test("a cancelled held connect does not publish into a new tab", async ({
    page,
  }, testInfo) => {
    await installLayoutTauriMock(page, { bookmarks: [PRODUCTION] });
    await installReleasableConnectGate(page);
    await page.goto("/");
    await expect(page.locator("#connection-screen")).toBeVisible();
    await page.locator("#conn-endpoint").fill(ENDPOINT);
    await page.locator("#conn-access-key").fill(ACCESS_KEY);
    await page.locator("#conn-secret-key").fill(SECRET);
    await page.locator("#connect-btn").click();
    await expect.poll(() => connectIsHeld(page)).toBe(true);
    await expect(page.locator("#connect-btn")).toHaveText("Cancel");

    // Cancel while the native response is still held, then open a new tab before
    // that response can arrive.
    await page.locator("#connect-btn").click();
    await expect(page.locator("#connect-btn")).toHaveText("Connect");
    await tabNew(page).click();
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");

    await releaseHeldConnect(page);
    await expect.poll(() => callCount(page, "disconnect")).toBe(1);
    await expect(page.locator("#main-layout")).toBeHidden();
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect(tabSelect(page, 0)).toHaveText("New tab");
    await expect(tabSelect(page, 1)).toHaveText("New tab");
    expect(await callCount(page, "connect")).toBe(1);

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "cancelled-held-connect-new-tab",
      await readMockCallLog(page),
    );
  });

  test("a failed bucket list after connect leaves the form editable, the error visible, and tabs usable", async ({
    page,
  }, testInfo) => {
    await installLayoutTauriMock(page, {
      bookmarks: [PRODUCTION],
      errors: { list_buckets: "Mock list_buckets failed" },
    });
    await page.goto("/");
    await expect(page.locator("#connection-screen")).toBeVisible();
    await page.locator("#conn-endpoint").fill(ENDPOINT);
    await page.locator("#conn-access-key").fill(ACCESS_KEY);
    await page.locator("#conn-secret-key").fill(SECRET);
    await page.locator("#connect-btn").click();

    await expect(page.locator("#conn-form-error")).toContainText(
      "Mock list_buckets failed",
    );
    await expect(page.locator("#main-layout")).toBeHidden();
    await expect(page.locator("#connect-btn")).toHaveText("Connect");
    await expect(page.locator("#connect-btn")).toBeEnabled();
    await expect(page.locator("#conn-endpoint")).toBeEnabled();
    await page
      .locator("#conn-endpoint")
      .fill("https://retry-target.example.test");
    await expect(page.locator("#conn-endpoint")).toHaveValue(
      "https://retry-target.example.test",
    );
    expect(await callCount(page, "connect")).toBe(1);

    await tabNew(page).click();
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabSelect(page, 1)).toHaveAttribute("aria-selected", "true");
    await tabSelect(page, 0).click();
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#connection-screen")).toBeVisible();

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "list-buckets-failure-form",
      await readMockCallLog(page),
    );
  });

  test("an SFTP lost connection during a same-session tab restore disconnects and offers reconnect", async ({
    page,
  }, testInfo) => {
    await installLayoutTauriMock(page, {
      bookmarks: [SFTP_FILES],
      sftp: {
        hostKey: "pinned-ok",
        homePath: "/home/demo",
        files: [
          { path: "/home/demo", kind: "dir" },
          { path: "/home/demo/notes.txt", kind: "file", text: "hello" },
        ],
      },
    });
    await page.goto("/");
    await page
      .locator("#conn-saved-list .bookmark-item", { hasText: "Files" })
      .locator(".bookmark-item__connect")
      .click();
    await expect(page.locator("#main-layout")).toBeVisible();
    await expect(page.locator("#object-tbody")).toContainText("notes.txt");

    // A second tab joins the same SFTP session.
    await openNewTab(page);
    await page
      .locator("#conn-saved-list .bookmark-item", { hasText: "Files" })
      .locator(".bookmark-item__connect")
      .click();
    await expect(page.locator("#main-layout")).toBeVisible();
    await expect(page.locator("#object-tbody")).toContainText("notes.txt");
    await expect(tabs(page)).toHaveCount(2);

    await failNextSftp(page, "sftp_list_dir", "SFTP connection lost: test");
    await tabSelect(page, 0).click();

    await expect.poll(() => callCount(page, "disconnect")).toBe(1);
    await expect(page.locator("#main-layout")).toBeHidden();
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect(page.locator("#conn-sftp-host")).toBeVisible();
    await expect(page.locator("#conn-sftp-host")).toHaveValue(
      "files.example.test",
    );
    await expect(page.locator("#conn-sftp-username")).toHaveValue("demo");
    await expect(page.locator("#status")).toContainText(
      "SFTP connection was lost",
    );
    await expect(page.locator("#connect-btn")).toHaveText("Connect");
    await expect(page.locator("#connect-btn")).toBeEnabled();
    await expect(tabs(page)).toHaveCount(2);

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "sftp-lost-on-tab-restore",
      await readMockCallLog(page),
    );
  });

  test("a cross-server saved reconnect restores filters, sort, and back/forward history", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      bookmarks: [PRODUCTION, STAGING],
      objectCount: 3,
      prefixes: ["archive/", "logs/"],
    });
    await enterBucket(page, "layout-test-bucket");
    await enterFolder(page, "archive/");
    await enterFolder(page, "logs/");
    await page.locator("#nav-back").click();
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "archive" }),
    ).toBeVisible();
    await page.locator("#filter-input").fill("000");
    await page.locator('th[data-sort="size"] .sort-trigger').click();
    await expect(page.locator('th[data-sort="size"]')).toHaveAttribute(
      "aria-sort",
      "descending",
    );

    // B takes the live session on the other server; A keeps its view.
    await openNewTab(page);
    await page
      .locator("#conn-saved-list .bookmark-item", { hasText: "Staging" })
      .locator(".bookmark-item__connect")
      .click();
    await expect(page.locator("#main-layout")).toBeVisible();
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "true");
    await expect(tabSelect(page, 1)).toContainText("Staging");
    const connects = await callCount(page, "connect");

    // Returning to A reconnects its saved server and restores the whole view.
    await tabSelect(page, 0).click();
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "true");
    await expect.poll(() => callCount(page, "connect")).toBe(connects + 1);
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "archive" }),
    ).toBeVisible();
    await expect(page.locator("#filter-input")).toHaveValue("000");
    await expect(page.locator('th[data-sort="size"]')).toHaveAttribute(
      "aria-sort",
      "descending",
    );
    await expect(page.locator("#nav-back")).toBeEnabled();
    await expect(page.locator("#nav-forward")).toBeEnabled();

    await page.locator("#nav-forward").click();
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "logs" }),
    ).toBeVisible();
    await page.locator("#nav-back").click();
    await expect(
      page.locator(".breadcrumb__segment", { hasText: "archive" }),
    ).toBeVisible();

    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "cross-server-view-restore",
      await readMockCallLog(page),
    );
  });

  // Failure mode 37: the native menu's tab commands skip the gate that the
  // keyboard chords use. Each blocked command is followed by an allowed one, so
  // the exact count proves the blocked commands changed nothing.
  test("menu tab commands do nothing while a dialog is open, and the next allowed newTab adds exactly one tab", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await openNewTab(page);
    await connectMockListing(page, ENDPOINT);
    await expect(tabs(page)).toHaveCount(2);
    const disconnects = await callCount(page, "disconnect");

    await page.keyboard.press("Control+/");
    await expect(page.locator("#dialog-overlay")).toHaveClass(/active/);
    await emitMenuTabCommand(page, "newTab");
    await emitMenuTabCommand(page, "closeTab");
    await expect(page.locator("#dialog-overlay")).toHaveClass(/active/);
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabs(page).nth(1)).toHaveAttribute("data-live", "true");
    expect(await callCount(page, "disconnect")).toBe(disconnects);

    await page.keyboard.press("Escape");
    await expect(page.locator("#dialog-overlay")).not.toHaveClass(/active/);
    await emitMenuTabCommand(page, "newTab");
    await expect(tabs(page)).toHaveCount(3);
    await expect(tabSelect(page, 2)).toHaveAttribute("aria-selected", "true");
    expect(await callCount(page, "disconnect")).toBe(disconnects);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "menu-tab-commands-blocked-by-dialog",
      await readMockCallLog(page),
    );
  });

  // Failure mode 37 again, for the lock view. Tabs are still counted while the
  // strip is hidden, so the exact count after unlock is the check.
  test("menu tab commands do nothing while the lock view shows, and tabs are unchanged after unlock", async ({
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
    // Locking closes the live session, so the baseline is taken after the lock.
    const disconnects = await callCount(page, "disconnect");

    await emitMenuTabCommand(page, "newTab");
    await emitMenuTabCommand(page, "closeTab");
    await expect(page.locator("#lock-view")).toBeVisible();
    await expect(tabs(page)).toHaveCount(2);
    expect(await callCount(page, "disconnect")).toBe(disconnects);

    await page.locator("#lock-view-password").fill("correct-password");
    await page.locator("#lock-view-unlock").click();
    await expect(page.locator("#lock-view")).toBeHidden();
    await expect(page.locator("#tab-strip")).toBeVisible();
    // The settings overlay that opened the lock view stays open after unlock,
    // and an open modal blocks tab commands. Close it before the allowed newTab.
    await expect(page.locator("#settings-overlay")).toHaveClass(/active/);
    await page.locator("#settings-close").click();
    await expect(page.locator("#settings-overlay")).not.toHaveClass(/active/);
    await emitMenuTabCommand(page, "newTab");
    await expect(tabs(page)).toHaveCount(3);
    await expect(tabSelect(page, 2)).toHaveAttribute("aria-selected", "true");
    expect(await callCount(page, "disconnect")).toBe(disconnects);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "menu-tab-commands-blocked-by-lock",
      await readMockCallLog(page),
    );
  });

  // Failure mode 38: closing a background tab that owns the live session
  // re-prefills the shared form with the closed tab's identity.
  test("closing a live background tab keeps the active tab's typed endpoint, key, secret, and name", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await openNewTab(page);
    await page.locator("#conn-endpoint").fill(OTHER_ENDPOINT);
    await page.locator("#conn-access-key").fill("draft-access-key");
    await page.locator("#conn-secret-key").fill("draft-secret-key");
    await page.locator("#conn-name").fill("Draft connection");
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "true");
    const connects = await callCount(page, "connect");
    const disconnects = await callCount(page, "disconnect");

    await tabClose(page, 0).click();
    await expect(tabs(page)).toHaveCount(1);
    await expect(tabSelect(page, 0)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect(page.locator("#main-layout")).toBeHidden();
    await expect
      .poll(() => callCount(page, "disconnect"))
      .toBe(disconnects + 1);
    expect(await callCount(page, "connect")).toBe(connects);

    await expect(page.locator("#conn-endpoint")).toHaveValue(OTHER_ENDPOINT);
    await expect(page.locator("#conn-access-key")).toHaveValue(
      "draft-access-key",
    );
    await expect(page.locator("#conn-secret-key")).toHaveValue(
      "draft-secret-key",
    );
    await expect(page.locator("#conn-name")).toHaveValue("Draft connection");
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "background-close-keeps-form",
      await readMockCallLog(page),
    );
  });

  // Failure mode 39: the counterpart. Disconnecting the live active tab must
  // show that tab's identity, and the secret must not survive the disconnect.
  test("disconnecting the live active tab shows its identity in the form, with the secret empty", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "true");
    const disconnects = await callCount(page, "disconnect");

    await page.locator("#conn-switcher-btn").click();
    await page.locator("#conn-switcher-disconnect").click();
    await expect(page.locator("#connection-screen")).toBeVisible();
    await expect(page.locator("#main-layout")).toBeHidden();
    await expect(tabs(page).nth(0)).toHaveAttribute("data-live", "false");
    await expect(page.locator("#conn-endpoint")).toHaveValue(ENDPOINT);
    await expect(page.locator("#conn-access-key")).toHaveValue(ACCESS_KEY);
    await expect(page.locator("#conn-secret-key")).toHaveValue("");
    expect(await callCount(page, "disconnect")).toBe(disconnects + 1);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "live-disconnect-prefills-identity",
      await readMockCallLog(page),
    );
  });

  // Failure mode 40: a tab with no saved view must read the saved sort
  // preference. toggleSort writes that preference when the header is clicked.
  test("a first connect in a new tab uses the saved size sort, not name ascending", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await page.locator('th[data-sort="size"] .sort-trigger').click();
    await expect(page.locator('th[data-sort="size"]')).toHaveAttribute(
      "aria-sort",
      "descending",
    );

    await page.locator("#conn-switcher-btn").click();
    await page.locator("#conn-switcher-disconnect").click();
    await expect(page.locator("#connection-screen")).toBeVisible();

    await openNewTab(page);
    await connectMockListing(page, ENDPOINT);
    await expect(page.locator('th[data-sort="size"]')).toHaveAttribute(
      "aria-sort",
      "descending",
    );
    await expect(page.locator('th[data-sort="name"]')).toHaveAttribute(
      "aria-sort",
      "none",
    );
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "first-connect-uses-saved-sort",
      await readMockCallLog(page),
    );
  });

  // Failure mode 41: the shortcut list is platform-specific. Close window is
  // ⇧⌘W on macOS and has no binding elsewhere, so it must not be listed there.
  test("on macOS the keyboard shortcut dialog lists Close window as Command Shift W", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION], platform: "macos" });
    await page.keyboard.press("Meta+/");
    await expect(page.locator("#dialog-overlay")).toHaveClass(/active/);
    await expect(page.locator("#dialog-title")).toHaveText(
      "Keyboard shortcuts",
    );
    const row = page.locator("#dialog-message .shortcut-row", {
      hasText: "Close window",
    });
    await expect(row).toHaveCount(1);
    await expect(row.locator(".shortcut-row__keys")).toHaveText("⌘⇧W");
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "macos-close-window-row",
      await readMockCallLog(page),
    );
  });

  test("off macOS the keyboard shortcut dialog has no Close window row", async ({
    page,
  }, testInfo) => {
    await openMockListing(page, { bookmarks: [PRODUCTION] });
    await page.keyboard.press("Control+/");
    await expect(page.locator("#dialog-overlay")).toHaveClass(/active/);
    await expect(
      page.locator("#dialog-message .shortcut-row", { hasText: "Close tab" }),
    ).toHaveCount(1);
    await expect(
      page.locator("#dialog-message .shortcut-row", {
        hasText: "Close window",
      }),
    ).toHaveCount(0);
    await saveArtifact(
      page,
      testInfo,
      ARTIFACT_SUITE,
      "non-macos-no-close-window-row",
      await readMockCallLog(page),
    );
  });
});
