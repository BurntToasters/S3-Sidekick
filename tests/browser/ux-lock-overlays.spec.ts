// Failure-mode inventory for lock overlays, written before the spec:
// - Locking while the command palette is open leaves #palette-overlay (z 400)
//   above #lock-view (z 261), so the locked bucket and object names stay visible.
// - The palette reopens, or its input keeps focus, after unlock (audit H-09).
// - Locking while the copy/move dialog is open leaves #copy-move-overlay
//   (z 320) above the lock view, or the dialog comes back after unlock (H-09).
// - While the lock view shows, Tab moves focus to controls behind it.
// - While the Touch ID / Windows Hello wait overlay shows, Tab reaches the
//   password, Unlock or Forgot controls behind the overlay (audit H-10).
// - The biometric wait overlay is not shown, so the Tab check passes vacuously.
import { expect, test, type Page } from "@playwright/test";
import { openCopyMoveFromRow, saveArtifact } from "./helpers";
import {
  installLayoutTauriMock,
  openMockListing,
  readMockCallLog,
} from "./tauri-layout";

const SUITE = "ux-lock-overlays";
const PASSWORD = "correct-horse-1";

const UNLOCKED_ENCRYPTED = {
  initialized: true,
  encryption_enabled: true,
  unlocked: true,
  lock_timeout_minutes: 1,
};

/**
 * Let the fake clock run the vault's idle auto-lock (60 s of no activity)
 * while the page keeps whatever overlay is open. The auto-lock watcher polls
 * every 15 s, so advance in 15 s steps until the lock view appears.
 */
async function autoLockWhileOpen(page: Page): Promise<void> {
  for (let step = 0; step < 12; step += 1) {
    if (await page.locator("#lock-view").isVisible()) break;
    await page.clock.runFor(15_000);
  }
  await expect(page.locator("#lock-view")).toBeVisible();
}

async function unlockWithPassword(page: Page): Promise<void> {
  await page.locator("#lock-view-password").fill(PASSWORD);
  await page.locator("#lock-view-unlock").click();
  await expect(page.locator("#lock-view")).toBeHidden();
}

/** Computed visibility of the toast stack, which must hide under the lock view. */
async function toastVisibility(page: Page): Promise<string> {
  return page
    .locator("#toast-region")
    .evaluate((el) => getComputedStyle(el).visibility);
}

/** Tab repeatedly and report whether focus ever leaves the scope selector. */
async function tabStaysWithin(page: Page, scope: string): Promise<boolean> {
  for (let press = 0; press < 8; press += 1) {
    await page.keyboard.press("Tab");
    const inside = await page.evaluate(
      (selector) => !!document.activeElement?.closest(selector),
      scope,
    );
    if (!inside) return false;
  }
  return true;
}

async function openUnlockedListing(page: Page): Promise<void> {
  await page.clock.install();
  await openMockListing(page, {
    objectCount: 3,
    prefixes: [],
    security: UNLOCKED_ENCRYPTED,
    autoLockAfterMs: 60_000,
    unlockPasswords: [PASSWORD],
  });
}

test("locking with the command palette open closes it, and it stays closed after unlock", async ({
  page,
}, testInfo) => {
  await openUnlockedListing(page);
  await page.keyboard.press("Control+k");
  await expect(page.locator("#palette-overlay")).toBeVisible();

  await autoLockWhileOpen(page);
  await expect(page.locator("#palette-overlay")).toBeHidden();
  expect(await tabStaysWithin(page, "#lock-view")).toBe(true);

  await unlockWithPassword(page);
  await expect(page.locator("#palette-overlay")).toBeHidden();
  await expect(page.locator("#connection-screen")).toBeVisible();

  await saveArtifact(
    page,
    testInfo,
    SUITE,
    "palette-closed-by-lock",
    await readMockCallLog(page),
  );
});

test("locking with the copy/move dialog open closes it, and it stays closed after unlock", async ({
  page,
}, testInfo) => {
  await openUnlockedListing(page);
  await openCopyMoveFromRow(page, page.locator(".object-row--file").first());
  await expect(page.locator("#copy-move-overlay")).toHaveClass(/active/);

  await autoLockWhileOpen(page);
  await expect(page.locator("#copy-move-overlay")).not.toHaveClass(/active/);
  expect(await tabStaysWithin(page, "#lock-view")).toBe(true);

  await unlockWithPassword(page);
  await expect(page.locator("#copy-move-overlay")).not.toHaveClass(/active/);
  await expect(page.locator("#connection-screen")).toBeVisible();

  await saveArtifact(
    page,
    testInfo,
    SUITE,
    "copy-move-closed-by-lock",
    await readMockCallLog(page),
  );
});

test("Tab stays inside the Touch ID wait overlay while it is shown", async ({
  page,
}, testInfo) => {
  await installLayoutTauriMock(page, {
    objectCount: 0,
    prefixes: [],
    platform: "macos",
    // Hold the biometric prompt so the wait overlay stays up for the Tab checks.
    holdBiometric: true,
    security: {
      initialized: true,
      encryption_enabled: true,
      unlocked: false,
      lock_timeout_minutes: 30,
      biometric_available: true,
      biometric_enrolled: true,
    },
    unlockPasswords: [PASSWORD],
  });
  await page.goto("/");
  await expect(page.locator("#biometric-overlay")).toBeVisible();
  await expect(page.locator("#lock-view")).toBeVisible();

  expect(await tabStaysWithin(page, "#biometric-overlay")).toBe(true);
  await expect(page.locator("#lock-view-password")).not.toBeFocused();
  await expect(page.locator("#lock-view-unlock")).not.toBeFocused();

  await saveArtifact(
    page,
    testInfo,
    SUITE,
    "biometric-wait-tab-trap",
    await readMockCallLog(page),
  );
});

test("toasts stay hidden while the lock view is shown", async ({
  page,
}, testInfo) => {
  await openUnlockedListing(page);
  await expect.poll(() => toastVisibility(page)).toBe("visible");

  await autoLockWhileOpen(page);
  await expect.poll(() => toastVisibility(page)).toBe("hidden");

  await unlockWithPassword(page);
  await expect.poll(() => toastVisibility(page)).toBe("visible");

  await saveArtifact(
    page,
    testInfo,
    SUITE,
    "toasts-hidden-under-lock",
    await readMockCallLog(page),
  );
});
