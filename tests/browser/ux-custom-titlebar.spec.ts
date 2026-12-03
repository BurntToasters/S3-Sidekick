// Failure-mode inventory for the custom titlebar (macOS overlay, Windows
// frameless), written before the spec:
// - The header connection switcher sits inside the titlebar drag region, so a
//   click starts a native window drag instead of opening #conn-switcher-menu
//   (audit H-16). Its wrap must compute -webkit-app-region: no-drag.
// - The drag region itself is missing, so the no-drag check passes vacuously.
// - The switcher is a drag target only on one platform (the no-drag rule is
//   scoped to a non-custom titlebar).
// - While the vault is locked, #lock-view starts at the window top, covering
//   the drag strip and the Windows caption buttons (audit H-10). Its top must
//   equal --titlebar-height, and the caption buttons must be the hit target.
// - --titlebar-height disagrees with the height the lock view offsets by.
import { expect, test, type Page } from "@playwright/test";
import { saveArtifact } from "./helpers";
import {
  installLayoutTauriMock,
  openMockListing,
  readMockCallLog,
} from "./tauri-layout";

const SUITE = "ux-custom-titlebar";
const PLATFORMS = ["macos", "windows"] as const;

const SAVED_CONNECTIONS = [
  {
    name: "Production",
    endpoint: "https://layout-test.invalid",
    region: "us-east-1",
    access_key: "layout-access-key",
    secret_key: "stored-secret",
  },
  {
    name: "Staging",
    endpoint: "https://layout-test.invalid",
    region: "eu-west-1",
    access_key: "staging-access-key",
    secret_key: "staging-secret",
  },
];

const ENCRYPTED_LOCKED = {
  initialized: true,
  encryption_enabled: true,
  unlocked: false,
  lock_timeout_minutes: 30,
};

/** Computed -webkit-app-region of the first element matching `selector`. */
async function appRegion(page: Page, selector: string): Promise<string> {
  return page
    .locator(selector)
    .first()
    .evaluate((element) =>
      getComputedStyle(element).getPropertyValue("-webkit-app-region").trim(),
    );
}

for (const platform of PLATFORMS) {
  test(`the connection switcher is a no-drag click target on ${platform}`, async ({
    page,
  }, testInfo) => {
    await openMockListing(page, {
      platform,
      bookmarks: SAVED_CONNECTIONS,
    });
    await expect(page.locator("body")).toHaveClass(/titlebar-custom/);

    // -webkit-app-region is a Chromium (WebView2) property. Engines that do
    // not parse it cannot express the drag region, so the computed checks run
    // only where the property is supported; the click below runs everywhere.
    const regionSupported = await page.evaluate(() =>
      CSS.supports("-webkit-app-region", "no-drag"),
    );
    if (regionSupported) {
      // The strip around the switcher is a drag region. Without this, the
      // no-drag assertions below would pass for the wrong reason.
      await expect.poll(() => appRegion(page, ".titlebar__main")).toBe("drag");
      await expect
        .poll(() => appRegion(page, ".conn-switcher-wrap"))
        .toBe("no-drag");
      await expect
        .poll(() => appRegion(page, "#conn-switcher-btn"))
        .not.toBe("drag");
    }

    // Playwright's click checks that the button is the hit target, so a
    // covering element fails here; the no-drag check covers native hit testing.
    await page.locator("#conn-switcher-btn").click();
    await expect(page.locator("#conn-switcher-menu")).toBeVisible();
    if (regionSupported) {
      await expect
        .poll(() => appRegion(page, "#conn-switcher-menu"))
        .toBe("no-drag");
    }
    await saveArtifact(
      page,
      testInfo,
      SUITE,
      `switcher-open-${platform}`,
      await readMockCallLog(page),
    );
  });
}

for (const platform of PLATFORMS) {
  test(`the locked lock view starts below the ${platform} titlebar`, async ({
    page,
  }, testInfo) => {
    await installLayoutTauriMock(page, {
      objectCount: 0,
      prefixes: [],
      platform,
      security: ENCRYPTED_LOCKED,
      unlockPasswords: ["correct-horse-1"],
    });
    await page.goto("/");
    await expect(page.locator("#lock-view")).toBeVisible();
    await expect(page.locator("body")).toHaveClass(/titlebar-custom/);

    const offsets = await page.evaluate(() => {
      const titlebarHeight = parseFloat(
        getComputedStyle(document.body)
          .getPropertyValue("--titlebar-height")
          .trim(),
      );
      const lockView = document
        .getElementById("lock-view")!
        .getBoundingClientRect();
      return { titlebarHeight, lockTop: lockView.top };
    });
    expect(offsets.titlebarHeight).toBeGreaterThan(0);
    expect(offsets.lockTop).toBe(offsets.titlebarHeight);

    // The point just inside the titlebar band, at the right edge, belongs to
    // the titlebar (or the page behind it), never to the lock view.
    const bandHit = await page.evaluate(() => {
      const height = parseFloat(
        getComputedStyle(document.body)
          .getPropertyValue("--titlebar-height")
          .trim(),
      );
      const element = document.elementFromPoint(
        window.innerWidth - 20,
        height / 2,
      );
      return { inLockView: Boolean(element?.closest("#lock-view")) };
    });
    expect(bandHit.inLockView, "titlebar band is not covered").toBe(false);

    // Windows caption buttons must be the hit target at their own centre.
    if (platform === "windows") {
      const caption = await page.evaluate(() => {
        const target = document.getElementById("titlebar-close");
        if (!target) return { found: false, inside: false };
        const box = target.getBoundingClientRect();
        const element = document.elementFromPoint(
          box.left + box.width / 2,
          box.top + box.height / 2,
        );
        return {
          found: true,
          inside: Boolean(element && target.contains(element)),
        };
      });
      expect(caption.found, "Windows caption close button is rendered").toBe(
        true,
      );
      expect(caption.inside, "caption close button is not covered").toBe(true);
    }

    await saveArtifact(
      page,
      testInfo,
      SUITE,
      `lock-view-${platform}`,
      await readMockCallLog(page),
    );
  });
}
