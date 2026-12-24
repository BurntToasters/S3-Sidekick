import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertSkipCheckAllowed, parseReleaseArgs } from "./run-release.js";
import {
  assertDraftReleaseShape,
  requiredDraftAssetNames,
  requiredDraftInstallerNames,
  requiredDraftManifestNames,
} from "./verify-release-draft.js";
import { collectManifestArtifactRefs } from "./validate-updater-live.js";
import { commandRequiresShell } from "./npm-safe-update.mjs";
import {
  assertStableReleaseOverridesAllowed,
  isStableReleaseVersion,
} from "./release-policy.cjs";
import {
  assertExpectedRelease,
  isExpectedRelease,
} from "./release-draft-metadata.cjs";
import { getCleanTargets } from "./dist-tools.js";
import { shouldStage } from "./flatpak-bundle.js";
import {
  finalizeReleaseAssets,
  isMirrorableReleaseEntry,
} from "./post-release-assets.js";
import { assertNoSignatureSkips } from "./release-signature-gate.cjs";
import {
  assertLiveAssetsMatchReceipt,
  assertPublishedResponse,
  assertReceiptMatchesRelease,
  betaSyncFailureMessage,
  loadBetaManifestSync,
  runPostPublishBetaSync,
  shouldSyncBetaManifestsAfterPublish,
} from "./publish-release.cjs";
import {
  betaSyncAssetNames,
  expectedBetaManifestNames,
  syncBetaManifestsAfterPublish,
  verifyBetaManifestAssets,
  verifyBetaManifestChecksums,
} from "./gpg-sign.js";
import {
  artifactMatchesVersion,
  collectUpdaterArtifacts,
  readAppVersion,
  signerArgs,
} from "./updater-sign.js";
import { hasMinisignEnvelope } from "./validate-updater-manifest.js";
import {
  bundleConfig,
  msiVersionForAppVersion,
  runWindowsBuild,
  windowsBuildCommand,
} from "./tauri-windows-build.js";
import { spawnSync } from "node:child_process";
import { commandLine } from "./with-source-date-epoch.mjs";
import {
  OWN_PACKAGE_LICENSE,
  applyOwnPackageLicense,
  stripLicensePaths,
} from "./generate-cargo-licenses.js";

const packageJson = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
);
const packageVersion = packageJson.version;

test("release entry points require local proof without querying CI status", () => {
  for (const [name, command] of Object.entries(packageJson.scripts)) {
    if (name.startsWith("release:")) {
      assert.doesNotMatch(command, /release-ci-status|release:ci-status/, name);
    }
  }
  assert.equal(packageJson.scripts["release:ci-status"], undefined);
  assert.match(packageJson.scripts["release:prepare"], /npm run test:all/);
  for (const name of ["win", "mac", "linux:x64"]) {
    assert.match(
      packageJson.scripts[`release:${name}:continue`],
      /npm run release:session:verify/,
    );
  }
  for (const file of ["publish-release.cjs", "finalize-release-assets.js"]) {
    const source = fs.readFileSync(path.join("scripts", file), "utf8");
    assert.doesNotMatch(source, /release-ci-status|runReleaseCiStatus/);
    assert.match(source, /verifyReleaseSession\(/);
  }
});
const packageTag = `v${packageVersion}`;

test("run-release accepts only canonical host commands", () => {
  assert.equal(
    parseReleaseArgs(["win"]).continueScript,
    "release:win:continue",
  );
  assert.equal(
    parseReleaseArgs(["linux", "--skip-check"]).continueScript,
    "release:linux:continue",
  );
  assert.throws(() => parseReleaseArgs(["linux:arm64"]), /Usage/);
  assert.throws(
    () => parseReleaseArgs(["win", "--unknown"]),
    /Unknown release flag/,
  );
  assert.throws(
    () => parseReleaseArgs(["win", "--skip-e2e"]),
    /Unknown release flag/,
  );
  assert.doesNotMatch(packageJson.scripts["release:prepare"], /--skip-e2e/);
});

test("S3 draft matrix is static and Linux x64-only", () => {
  const installers = requiredDraftInstallerNames();
  assert.ok(installers.includes("S3-Sidekick-Linux-x64.flatpak"));
  assert.equal(
    installers.some((name) => name.includes("Linux-arm64")),
    false,
  );
  assert.ok(requiredDraftManifestNames().includes("latest-linux-x86_64.json"));
  assert.ok(
    requiredDraftManifestNames("0.11.0").includes(
      "latest-linux-beta-x86_64.json",
    ),
  );
  assert.equal(
    requiredDraftManifestNames().some(
      (name) => name.includes("linux") && name.includes("aarch64"),
    ),
    false,
  );
  assert.ok(
    requiredDraftAssetNames().includes("SHA256SUMS-windows-x86_64.txt"),
  );
});

test("release metadata accepts beta and stable drafts only", () => {
  const beta = {
    draft: true,
    id: 1,
    name: "0.11.0-beta.5",
    tag_name: "v0.11.0-beta.5",
  };
  assert.equal(isExpectedRelease(beta, "v0.11.0-beta.5"), true);
  assert.equal(assertExpectedRelease(beta, "v0.11.0-beta.5"), beta);
  assert.equal(isStableReleaseVersion("0.11.0"), true);
  assert.equal(isStableReleaseVersion("0.11.0-beta.5"), false);
});

test("stable release rejects recovery overrides", () => {
  assert.doesNotThrow(() => assertStableReleaseOverridesAllowed({}, "0.11.0"));
  assert.doesNotThrow(() =>
    assertStableReleaseOverridesAllowed(
      { ENFORCE_LINUX_X64_PACKAGE_SET: "0" },
      "0.11.0",
    ),
  );
  assert.throws(
    () =>
      assertStableReleaseOverridesAllowed(
        { SKIP_RELEASE_MIRROR: "1" },
        "0.11.0",
      ),
    /refuses SKIP_RELEASE_MIRROR/,
  );
});

test("macOS SSH wrapper invokes the release runner directly", () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
  );
  assert.equal(
    packageJson.scripts["release:mac:ssh"],
    "npm run mac:ssh:keychain && node scripts/run-release.js mac",
  );
  assert.equal("release:sync-beta-manifests" in packageJson.scripts, true);
});

test("macOS release uses Tauri signing and notarization like Zinnia", () => {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
  );
  const scripts = packageJson.scripts;
  // Release builds run through the SOURCE_DATE_EPOCH wrapper so two builds of
  // one commit embed identical timestamps; the underlying command still loads
  // the host .env and uses Tauri signing/notarization.
  assert.match(
    scripts["build:mac:universal:prepared"],
    /^(?:node scripts\/with-source-date-epoch\.mjs )?dotenv -e \.env -- tauri build/,
  );
  assert.doesNotMatch(scripts["build:mac:universal:prepared"], /--no-sign/);
  assert.doesNotMatch(scripts["release:mac:continue"], /build:mac:trust/);
  assert.equal("build:mac:trust" in scripts, false);
  assert.equal(
    Object.values(scripts).some((command) =>
      /release-env|macos-release/.test(command),
    ),
    false,
  );
  assert.doesNotMatch(
    fs.readFileSync(path.join(process.cwd(), ".env.example"), "utf8"),
    /APPLE_NOTARY_PROFILE/,
  );
  assert.match(
    fs.readFileSync(path.join(process.cwd(), ".env.example"), "utf8"),
    /AZURE_ARTIFACT_SIGNING_PUBLISHER_DN/,
  );
});

test("Windows beta MSI version uses numeric WiX override", () => {
  assert.equal(msiVersionForAppVersion("0.11.0-beta.5"), "0.11.0.5");
  assert.equal(msiVersionForAppVersion("0.11.0"), null);
  assert.equal(
    bundleConfig("0.11.0-beta.5").bundle.windows.wix.version,
    "0.11.0.5",
  );
  assert.throws(
    () => msiVersionForAppVersion("0.11.0-beta.65536"),
    /WiX limits/,
  );
});

test("Windows build is one tauri build like Zinnia, not compile-then-bundle", () => {
  const command = windowsBuildCommand([
    "--target",
    "x86_64-pc-windows-msvc",
    "--bundles",
    "nsis,msi",
  ]);
  assert.equal(command[1], "build");
  assert.equal(command.includes("bundle"), false);
  assert.equal(command.includes("--no-bundle"), false);
  assert.equal(command.includes("--no-sign"), false);
  const config = JSON.parse(command[command.indexOf("--config") + 1]);
  assert.equal(config.bundle.createUpdaterArtifacts, false);
  const msiVersion = msiVersionForAppVersion(packageVersion);
  if (msiVersion) {
    assert.equal(config.bundle.windows.wix.version, msiVersion);
  } else {
    assert.equal(config.bundle.windows, undefined);
  }
  assert.deepEqual(command.slice(-2), ["--", "--locked"]);
});

test("release metadata stays aligned with package.json", () => {
  const tauriConfig = JSON.parse(
    fs.readFileSync(
      path.join(process.cwd(), "src-tauri", "tauri.conf.json"),
      "utf8",
    ),
  );
  const cargoToml = fs.readFileSync(
    path.join(process.cwd(), "src-tauri", "Cargo.toml"),
    "utf8",
  );
  const cargoLock = fs.readFileSync(
    path.join(process.cwd(), "src-tauri", "Cargo.lock"),
    "utf8",
  );
  const cargoVersion = cargoToml.match(
    /^\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/m,
  )?.[1];
  const lockVersion = cargoLock.match(
    /^\[\[package\]\]\r?\nname = "s3-sidekick"\r?\nversion = "([^"]+)"/m,
  )?.[1];

  assert.equal(tauriConfig.version, packageVersion);
  assert.equal(cargoVersion, packageVersion);
  assert.equal(lockVersion, packageVersion);
  assert.match(packageJson.scripts.u, /npm run sync-version/);
});

test("Windows signed build re-signs leftover runtime then verifies the release dir", () => {
  const calls = [];
  const target = "x86_64-pc-windows-msvc";
  const targetReleaseDir = path.join(
    process.cwd(),
    "src-tauri",
    "target",
    target,
    "release",
  );
  const runtimePath = path.join(targetReleaseDir, "s3-sidekick.exe");
  const installer = path.join(
    targetReleaseDir,
    "bundle",
    "nsis",
    "S3 Sidekick_0.11.0-beta.5_x64-setup.exe",
  );
  const signingEnv = {
    AZURE_CLIENT_ID: "id",
    AZURE_TENANT_ID: "tenant",
    AZURE_CLIENT_SECRET: "secret",
    AZURE_ARTIFACT_SIGNING_ENDPOINT: "https://example.invalid",
    AZURE_ARTIFACT_SIGNING_ACCOUNT: "account",
    AZURE_ARTIFACT_SIGNING_PROFILE: "profile",
    AZURE_ARTIFACT_SIGNING_PUBLISHER: "Rosie Software LLC",
    AZURE_ARTIFACT_SIGNING_PUBLISHER_DN: "CN=Rosie Software LLC",
  };
  runWindowsBuild({
    args: ["--target", target, "--bundles", "nsis,msi"],
    environment: signingEnv,
    platform: "win32",
    execute: (_command, args) => {
      calls.push(args);
    },
    fileExists: (filePath) => filePath === runtimePath,
    findInstallers: () => [installer],
    listRuntimes: () => [runtimePath],
    assertSource: () => "a".repeat(40),
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[0][1], "build");
  assert.equal(calls[0].includes("--no-bundle"), false);
  assert.equal(calls[1].includes("-FilePath"), true);
  assert.equal(calls[1].includes(runtimePath), true);
  assert.equal(calls[2].includes("-TargetReleaseDir"), true);
  assert.equal(calls[2].includes(targetReleaseDir), true);
  assert.equal(calls[2].includes("-ExpectedRuntimePath"), false);
  assert.equal(calls[2].includes("-InstallerPathsJson"), false);
  assert.equal(
    calls.some((args) => args.includes(installer)),
    false,
  );
});

test("Windows Authenticode verifier checks release-dir signatures only", () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), "scripts", "verify-windows-authenticode.ps1"),
    "utf8",
  );
  assert.match(source, /TargetReleaseDir/);
  assert.match(source, /AZURE_ARTIFACT_SIGNING_PUBLISHER_DN/);
  assert.match(source, /TimeStamperCertificate/);
  assert.doesNotMatch(source, /InstallerPathsJson|ExpectedRuntimePath/);
  assert.doesNotMatch(source, /TAURI_BUNDLE_TYPE|msiexec|7z\.exe/);
});

test("Flatpak npm 12 install overrides sandbox offline mode", () => {
  const yaml = fs.readFileSync(
    path.join(process.cwd(), "run.rosie.s3-sidekick.yml"),
    "utf8",
  );
  assert.match(yaml, /npm_config_offline:\s*"true"/);
  assert.match(yaml, /npm install --global npm@12\.2\.1 --no-offline /);
  assert.match(yaml, /--share=network/);
  assert.match(yaml, /CARGO_NET_OFFLINE:\s*"true"/);
});

// --skip-check only bypasses the draft target commit check (FORCE_UPLOAD=1);
// release:prepare still runs. It is allowed on beta and stable so a
// platform-only fix can be uploaded to an existing draft.
test("--skip-check is allowed with a warning on beta and stable", () => {
  assert.equal(assertSkipCheckAllowed(false), false);
  const warnings = [];
  const log = { warn: (message) => warnings.push(message) };
  assert.equal(assertSkipCheckAllowed(true, { version: "0.12.0", log }), true);
  assert.match(warnings[0], /stable 0\.12\.0.*FORCE_UPLOAD=1/);
  assert.equal(
    assertSkipCheckAllowed(true, { version: "0.12.0-beta.1", log }),
    true,
  );
  assert.match(warnings[1], /beta 0\.12\.0-beta\.1.*FORCE_UPLOAD=1/);
});

test("release cleanup is non-destructive and guarded", () => {
  const scripts = packageJson.scripts;
  assert.equal(
    scripts["release:cleanup:checkout"],
    "node scripts/release-cleanup-checkout.mjs",
  );
  const guard = fs.readFileSync(
    path.join(process.cwd(), "scripts", "release-cleanup-checkout.mjs"),
    "utf8",
  );
  assert.match(guard, /ALLOW_RELEASE_CLEANUP_STASH/);
  assert.match(guard, /merge", "--ff-only/);
  assert.doesNotMatch(guard, /reset", "--hard|clean", "-fd/);
  assert.match(scripts["release:finalize"], /npm run release:cleanup:checkout/);
  for (const name of [
    "release:win:continue",
    "release:mac:continue",
    "release:linux:x64:continue",
  ]) {
    assert.match(scripts[name], /npm run release:session:verify/);
    assert.match(scripts[name], /npm run release:finalize/);
    assert.doesNotMatch(scripts[name], /ALLOW_RELEASE_CLEANUP_STASH/);
  }
  assert.equal(
    scripts["release:linux:continue"],
    "npm run release:linux:x64:continue",
  );
  assert.match(scripts["release:prepare"], /npm run test:all/);
});

test("retired Linux package formats are never mirrored", () => {
  assert.equal(isMirrorableReleaseEntry("S3-Sidekick-Linux-x64.deb"), false);
  assert.equal(isMirrorableReleaseEntry("S3-Sidekick-Linux-x64.rpm"), false);
  assert.equal(
    isMirrorableReleaseEntry("S3-Sidekick-Linux-x64.AppImage"),
    true,
  );
  assert.equal(isMirrorableReleaseEntry("S3-Sidekick-Linux-x64.flatpak"), true);
  assert.equal(
    isMirrorableReleaseEntry("S3 Sidekick_0.12.0-beta.1_amd64.deb"),
    false,
  );
});

test("release verification fails closed when signing was skipped", () => {
  assert.doesNotThrow(() => assertNoSignatureSkips({}));
  assert.throws(
    () => assertNoSignatureSkips({ SKIP_WIN_CODESIGN: "1" }),
    /refuses SKIP_WIN_CODESIGN/,
  );
  assert.throws(
    () => assertNoSignatureSkips({ SKIP_MAC_NOTARIZATION: "true" }),
    /refuses SKIP_MAC_NOTARIZATION/,
  );
});

test("published response must actually leave draft state", () => {
  const isPrerelease = /-beta\.\d+$/.test(packageVersion);
  const published = {
    draft: false,
    prerelease: isPrerelease,
    tag_name: packageTag,
  };
  assert.equal(assertPublishedResponse(published), published);
  assert.throws(
    () => assertPublishedResponse({ ...published, draft: true }),
    /still reports draft=true/,
  );
  assert.throws(
    () => assertPublishedResponse({ ...published, prerelease: !isPrerelease }),
    /prerelease/,
  );
  assert.throws(
    () => assertPublishedResponse({ ...published, tag_name: "untagged-abc" }),
    /tag_name/,
  );
  assert.throws(
    () =>
      assertPublishedResponse(
        { ...published, target_commitish: "b".repeat(40) },
        { commit: "a".repeat(40) },
      ),
    /targets/,
  );
});

test("publish receipt rejects changed release assets", () => {
  const receipt = {
    suite: "release-draft-verification",
    version: packageVersion,
    tag: packageTag,
    release: {
      id: 7,
      tag_name: packageTag,
      draft: true,
    },
    assets: [
      { id: 1, name: "a.exe", size: 10, digest: "sha256:aa" },
      { id: 2, name: "a.exe.asc", size: 5, digest: "sha256:bb" },
    ],
  };
  const release = {
    id: 7,
    tag_name: packageTag,
    draft: true,
  };
  assert.doesNotThrow(() => assertReceiptMatchesRelease(release, receipt));
  assert.throws(
    () => assertReceiptMatchesRelease({ ...release, id: 8 }, receipt),
    /changed after verification/,
  );
  assert.doesNotThrow(() =>
    assertLiveAssetsMatchReceipt(receipt.assets, receipt),
  );
  assert.throws(
    () =>
      assertLiveAssetsMatchReceipt(
        [...receipt.assets, { id: 3, name: "extra.exe", size: 1 }],
        receipt,
      ),
    /unexpected: extra\.exe/,
  );
  assert.throws(
    () =>
      assertLiveAssetsMatchReceipt(
        [{ ...receipt.assets[0], digest: "sha256:cc" }, receipt.assets[1]],
        receipt,
      ),
    /changed after verification/,
  );
});

test("beta manifest recovery refuses a duplicate or incomplete asset set", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "s3sk-beta-manifest-"),
  );
  const complete = betaSyncAssetNames().map((name, index) => ({
    name,
    id: index + 1,
  }));
  try {
    assert.throws(
      () =>
        verifyBetaManifestAssets(
          [{ name: expectedBetaManifestNames()[0], id: 1 }],
          [expectedBetaManifestNames()[0]],
          directory,
        ),
      /exact|missing|unexpected/i,
    );
    assert.throws(
      () =>
        verifyBetaManifestAssets(
          [...complete, { ...complete[0], id: 999 }],
          expectedBetaManifestNames(),
          directory,
        ),
      /Duplicate release asset/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("beta manifest recovery verifies signed checksum bytes before copying", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "s3sk-beta-checksum-"),
  );
  const manifest = "latest-windows-beta-x86_64.json";
  const checksum = "SHA256SUMS-windows-beta-x86_64.txt";
  const manifestPath = path.join(directory, manifest);
  try {
    fs.writeFileSync(manifestPath, '{"version":"0.12.0-beta.1"}\n');
    const digest = crypto
      .createHash("sha256")
      .update(fs.readFileSync(manifestPath))
      .digest("hex");
    fs.writeFileSync(
      path.join(directory, checksum),
      `${digest}  ${manifest}\n`,
    );
    assert.doesNotThrow(() =>
      verifyBetaManifestChecksums([manifest], directory),
    );
    fs.appendFileSync(manifestPath, "\n");
    assert.throws(
      () => verifyBetaManifestChecksums([manifest], directory),
      /does not match/i,
    );
    fs.writeFileSync(path.join(directory, checksum), "not a checksum\n");
    assert.throws(
      () => verifyBetaManifestChecksums([manifest], directory),
      /Malformed checksum entry/,
    );
    fs.writeFileSync(
      path.join(directory, checksum),
      `${digest}  ${manifest}\n${"0".repeat(64)}  S3-Sidekick-Windows-x64.exe\n`,
    );
    assert.throws(
      () => verifyBetaManifestChecksums([manifest], directory),
      /only|mixed legacy/i,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("stable publish never syncs beta manifests and beta publish does", async () => {
  assert.equal(shouldSyncBetaManifestsAfterPublish("0.13.0"), false);
  assert.equal(shouldSyncBetaManifestsAfterPublish("0.13.0-beta.2"), true);
  let calls = 0;
  const sync = async () => {
    calls += 1;
  };
  await runPostPublishBetaSync(sync, { isPrerelease: false });
  assert.equal(calls, 0);
  await runPostPublishBetaSync(sync, { isPrerelease: true });
  assert.equal(calls, 1);
});

test("publish route resolves the real gpg-sign beta sync function", async () => {
  const loaded = await loadBetaManifestSync();
  assert.equal(typeof loaded, "function");
  assert.equal(loaded, syncBetaManifestsAfterPublish);
  assert.equal(
    await runPostPublishBetaSync(loaded, { isPrerelease: false }),
    false,
  );
});

test("post-publish beta sync failure names the published state and exact recovery command", async () => {
  await assert.rejects(
    runPostPublishBetaSync(
      async () => {
        throw new Error("signed checksum mismatch");
      },
      { isPrerelease: true, tag: "v0.13.0-beta.2" },
    ),
    (error) => {
      const message = betaSyncFailureMessage(
        new Error("signed checksum mismatch"),
        "v0.13.0-beta.2",
      );
      assert.match(message, /v0\.13\.0-beta\.2/);
      assert.match(message, /already published/i);
      assert.match(message, /signed checksum mismatch/);
      assert.match(message, /npm run release:sync-beta-manifests/);
      assert.match(error.message, /already published/i);
      assert.equal(error.message.includes(message), true);
      return true;
    },
  );
});

test("draft signing never touches the live feed; beta sync follows verified publish", () => {
  const signing = fs.readFileSync(
    path.join(process.cwd(), "scripts", "gpg-sign.js"),
    "utf8",
  );
  const mainBody = signing.slice(
    signing.indexOf("async function main()"),
    signing.indexOf("if (isDirectExecution(import.meta.url))"),
  );
  assert.doesNotMatch(mainBody, /syncBetaManifests/);
  assert.doesNotMatch(mainBody, /withBetaManifestSyncLock/);

  const publishing = fs.readFileSync(
    path.join(process.cwd(), "scripts", "publish-release.cjs"),
    "utf8",
  );
  const patch = publishing.indexOf('"PATCH"');
  const finalReceipt = publishing.lastIndexOf(
    "assertLiveAssetsMatchReceipt(listReleaseAssets(draft.id), receipt)",
  );
  const sync = publishing.indexOf("await runPostPublishBetaSync(");
  assert.ok(patch >= 0, "publish PATCH call exists");
  assert.ok(finalReceipt > patch, "final receipt check follows PATCH");
  assert.ok(sync > finalReceipt, "beta sync follows the final receipt check");
});

test("updater signing binds signatures to the package version", () => {
  const version = readAppVersion();
  assert.equal(version, packageVersion);
  assert.deepEqual(signerArgs("/tmp/app.tar.gz", version), [
    "signer",
    "sign",
    "--app-version",
    version,
    "/tmp/app.tar.gz",
  ]);
  assert.throws(() => signerArgs("/tmp/app.tar.gz", ""), /app version/);

  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "s3sk-updater-version-"),
  );
  try {
    const packageJsonFile = path.join(directory, "package.json");
    fs.writeFileSync(packageJsonFile, "{}\n");
    assert.throws(
      () => readAppVersion({ packageJsonFile }),
      /no version|version is required/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }

  const config = JSON.parse(
    fs.readFileSync(
      path.join(process.cwd(), "src-tauri", "tauri.conf.json"),
      "utf8",
    ),
  );
  assert.equal(config.plugins.updater.requireSignedVersion, true);
});

test("minisign envelope rejects malformed and truncated signatures", () => {
  assert.equal(hasMinisignEnvelope("not-base64"), false);
  assert.equal(
    hasMinisignEnvelope(
      Buffer.from(
        "untrusted comment: test\nAAAA\ntrusted comment: test\nAAAA\n",
      ).toString("base64"),
    ),
    false,
  );
  assert.equal(
    hasMinisignEnvelope(Buffer.from("short").toString("base64")),
    false,
  );
});

test("stable release rejects every signing/upload bypass", () => {
  for (const name of [
    "SKIP_WIN_CODESIGN",
    "SKIP_RELEASE_MIRROR",
    "ALLOW_ASSET_REPLACE",
  ]) {
    assert.throws(
      () => assertStableReleaseOverridesAllowed({ [name]: "1" }, "0.12.0"),
      new RegExp(`refuses ${name}`),
    );
  }
});

test("stable release allows FORCE_UPLOAD for platform-only draft fixes", () => {
  // FORCE_UPLOAD only bypasses the draft target commit check. Draft and
  // published verification still re-check the uploaded bytes and signatures.
  assert.doesNotThrow(() =>
    assertStableReleaseOverridesAllowed({ FORCE_UPLOAD: "1" }, "0.12.0"),
  );
});

test("Flatpak staging and clean omit nested builder caches", () => {
  const root = process.cwd();
  assert.equal(shouldStage(path.join(root, "package.json")), true);
  assert.equal(shouldStage(path.join(root, ".flatpak-builder")), false);
  assert.equal(
    shouldStage(path.join(root, ".flatpak-builder", "build", "s3-sidekick-11")),
    false,
  );
  const yaml = fs.readFileSync(
    path.join(root, "run.rosie.s3-sidekick.yml"),
    "utf8",
  );
  assert.match(yaml, /^\s+- \.flatpak-builder$/m);
  const cleaned = getCleanTargets("clean-flatpak", root);
  assert.equal(cleaned.includes(".flatpak-builder"), true);
  assert.equal(cleaned.includes(".flatpak-source"), true);
});

test("license feeds omit build-host path and licenseFile", () => {
  assert.deepEqual(
    stripLicensePaths({
      "left-pad@1.0.0": {
        licenses: "MIT",
        repository: "https://example.test/left-pad",
        path: "/Users/builder/S3-Sidekick/node_modules/left-pad",
        licenseFile: "/Users/builder/S3-Sidekick/node_modules/left-pad/LICENSE",
      },
      "cargo:serde@1.0.0": {
        licenses: "MIT OR Apache-2.0",
        packageManager: "cargo",
      },
    }),
    {
      "left-pad@1.0.0": {
        licenses: "MIT",
        repository: "https://example.test/left-pad",
      },
      "cargo:serde@1.0.0": {
        licenses: "MIT OR Apache-2.0",
        packageManager: "cargo",
      },
    },
  );
});

test("npm license feed keeps the app's own entry with the app license", () => {
  const licenses = {
    "s3-sidekick@0.13.0": { licenses: "UNLICENSED", private: true },
    "left-pad@1.0.0": { licenses: "MIT" },
  };
  const rewritten = applyOwnPackageLicense(licenses, {
    ownPackagePrefix: "s3-sidekick@",
  });
  assert.deepEqual(rewritten, {
    "s3-sidekick@0.13.0": { licenses: OWN_PACKAGE_LICENSE, private: true },
    "left-pad@1.0.0": { licenses: "MIT" },
  });
  const cargoToml = fs.readFileSync(
    path.join(process.cwd(), "src-tauri", "Cargo.toml"),
    "utf8",
  );
  assert.equal(
    cargoToml.match(/^license\s*=\s*"([^"]+)"/m)?.[1],
    OWN_PACKAGE_LICENSE,
  );
});

test("desktop and AppStream metadata advertise SFTP", () => {
  const root = process.cwd();
  const desktop = fs.readFileSync(
    path.join(root, "run.rosie.s3-sidekick.desktop"),
    "utf8",
  );
  const keywords = desktop.match(/^Keywords=(.*)$/m)?.[1] ?? "";
  assert.ok(
    keywords.split(";").includes("SFTP"),
    "desktop Keywords lists SFTP",
  );
  assert.match(desktop, /^Comment=.*SFTP/m);
  const metainfo = fs.readFileSync(
    path.join(root, "run.rosie.s3-sidekick.metainfo.xml"),
    "utf8",
  );
  assert.match(metainfo, /<component type="desktop-application">/);
  assert.match(metainfo, /<summary>[^<]*SFTP[^<]*<\/summary>/);
  assert.match(metainfo, /<description>\s*<p>[^<]*SFTP[^<]*<\/p>/);
});

test("source-date-epoch wrapper reports spawn failures and quotes Windows command lines", () => {
  const wrapper = path.join(
    process.cwd(),
    "scripts",
    "with-source-date-epoch.mjs",
  );
  const missing = spawnSync(
    process.execPath,
    [wrapper, "s3-sidekick-no-such-command"],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, SOURCE_DATE_EPOCH: "1700000000" },
    },
  );
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /s3-sidekick-no-such-command/);

  assert.equal(
    commandLine("dotenv", [
      "-e",
      ".env",
      "--",
      "node",
      "scripts/flatpak-bundle.js",
    ]),
    "dotenv -e .env -- node scripts/flatpak-bundle.js",
  );
  assert.equal(
    commandLine("C:\\Program Files\\nodejs\\npx.cmd", ["--no-install", "a b"]),
    '"C:\\Program Files\\nodejs\\npx.cmd" --no-install "a b"',
  );
  assert.throws(() => commandLine("dotenv", ["a&calc"]), /metacharacter/);
});

test("vi setup refuses to reset a checkout with local changes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "s3-sidekick-vi-"));
  try {
    fs.mkdirSync(path.join(directory, "scripts"));
    fs.writeFileSync(
      path.join(directory, "package.json"),
      '{"type":"module"}\n',
    );
    for (const file of ["vi.js", "require-clean-tree.mjs"]) {
      fs.copyFileSync(
        path.join(process.cwd(), "scripts", file),
        path.join(directory, "scripts", file),
      );
    }
    assert.equal(
      spawnSync("git", ["init", "--quiet"], { cwd: directory }).status,
      0,
    );
    fs.writeFileSync(path.join(directory, "work.txt"), "uncommitted\n");

    const run = spawnSync(process.execPath, ["scripts/vi.js"], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, ALLOW_DISCARD_LOCAL_CHANGES: "" },
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /require-clean-tree/);
    assert.equal(
      fs.readFileSync(path.join(directory, "work.txt"), "utf8"),
      "uncommitted\n",
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("release warning describes cleanup as stash-and-fast-forward, not destructive", () => {
  const warning = spawnSync(
    process.execPath,
    [path.join(process.cwd(), "scripts", "release-warning.js")],
    { encoding: "utf8" },
  );
  assert.equal(warning.status, 0);
  assert.doesNotMatch(warning.stderr, /DESTRUCTIVE|will be lost/);
  assert.match(warning.stderr, /stash/);
  assert.match(warning.stderr, /ALLOW_RELEASE_CLEANUP_STASH=1/);
});

test("CI workflow coverage job, cache, branches, and SDK comment stay accurate", () => {
  const root = process.cwd();
  const ci = fs.readFileSync(
    path.join(root, ".github", "workflows", "ci.yml"),
    "utf8",
  );
  const jobBody = (name) =>
    ci.match(
      new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|(?![\\s\\S]))`, "m"),
    )?.[0] ?? "";

  const coverage = jobBody("rust-coverage");
  assert.ok(coverage, "rust-coverage job exists");
  assert.doesNotMatch(coverage, /name: Rust coverage \(report only\)/);
  assert.match(coverage, /--fail-under-lines 40/);
  assert.match(coverage, /Swatinem\/rust-cache@/);

  assert.match(ci, /^  pull_request:[\s\S]*?branches: \[[^\]]*"next-\*"/m);

  const manifest = fs.readFileSync(
    path.join(root, "run.rosie.s3-sidekick.yml"),
    "utf8",
  );
  const sdk = manifest.match(/^runtime-version: "(\d+)"/m)?.[1];
  assert.ok(sdk, "Flatpak manifest pins runtime-version");
  const cited = jobBody("flatpak-smoke").match(
    /\b(\d+)\s+(?:#\s*)?SDK no longer ships/,
  )?.[1];
  assert.equal(cited, sdk, "flatpak-smoke comment cites the pinned SDK");
});

test("development config cannot use the production updater feed", () => {
  const root = process.cwd();
  const base = JSON.parse(
    fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"),
  );
  const dev = JSON.parse(
    fs.readFileSync(
      path.join(root, "src-tauri", "tauri.dev.conf.json"),
      "utf8",
    ),
  );
  assert.ok(base.plugins.updater.endpoints.length > 0);
  assert.deepEqual(dev.plugins.updater.endpoints, []);
  assert.equal(dev.bundle.createUpdaterArtifacts, false);
  assert.equal(dev.identifier, "run.rosie.dev.s3-sidekick");
});

test("release:mirror preserves .build-session.json without mirroring it", () => {
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "s3sk-mirror-session-"),
  );
  const releaseDir = path.join(tempRoot, "release");
  const mirrorDir = path.join(tempRoot, "mirror");
  try {
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(releaseDir, ".build-session.json"),
      '{"version":"0.13.0"}\n',
    );
    fs.writeFileSync(
      path.join(releaseDir, "builder-debug.yml"),
      "debug: true\n",
    );
    fs.writeFileSync(
      path.join(releaseDir, "S3-Sidekick-macOS.dmg"),
      "dmg-bytes",
    );

    const result = finalizeReleaseAssets({
      releaseDir,
      environment: { AFTER_PACK_LOC: mirrorDir },
      logger: { error: () => {} },
      version: "0.13.0",
    });

    assert.equal(result.mirrored, true);
    assert.equal(
      fs.existsSync(path.join(releaseDir, ".build-session.json")),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(releaseDir, "builder-debug.yml")),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(mirrorDir, ".build-session.json")),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(mirrorDir, "S3-Sidekick-macOS.dmg")),
      true,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("vi.js avoids shell wrapping for Node and git paths with spaces", () => {
  assert.equal(
    commandRequiresShell("C:\\Program Files\\nodejs\\node.exe", "win32"),
    false,
  );
  assert.equal(commandRequiresShell("git", "win32"), false);
  assert.equal(commandRequiresShell("npm.cmd", "win32"), true);
  assert.equal(commandRequiresShell("npm.cmd", "darwin"), false);
  const viSource = fs.readFileSync(
    path.join(process.cwd(), "scripts", "vi.js"),
    "utf8",
  );
  assert.match(viSource, /commandRequiresShell\(cmd\)/);
  assert.doesNotMatch(viSource, /shell:\s*process\.platform\s*===\s*"win32"/);
});

test("draft shape rejects unexpected extra assets and live updater rejects signature conflicts", () => {
  const required = requiredDraftAssetNames();
  assert.throws(
    () =>
      assertDraftReleaseShape({
        release: { draft: true, prerelease: false },
        assetNames: [...required, "S3-Sidekick-Linux-x64.deb"],
        version: "0.13.0",
      }),
    /unexpected assets.*S3-Sidekick-Linux-x64\.deb/,
  );

  assert.throws(
    () =>
      assertDraftReleaseShape({
        release: { draft: true, prerelease: false },
        assetNames: [...required, required[0]],
        version: "0.13.0",
      }),
    /duplicate assets/,
  );

  const manifestA = JSON.stringify({
    version: "0.13.0",
    platforms: {
      "darwin-x86_64": {
        url: "https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.13.0/S3-Sidekick-macOS.app.tar.gz",
        signature: "sig-one",
      },
    },
  });
  const manifestB = JSON.stringify({
    version: "0.13.0",
    platforms: {
      "darwin-aarch64": {
        url: "https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.13.0/S3-Sidekick-macOS.app.tar.gz",
        signature: "sig-two",
      },
    },
  });
  assert.throws(
    () => collectManifestArtifactRefs([manifestA, manifestB]),
    /conflicting signatures/,
  );
});

test("Flatpak staging excludes test-results and report artifacts", () => {
  const root = process.cwd();
  for (const name of ["test-results", "playwright-report", "blob-report"]) {
    assert.equal(shouldStage(path.join(root, name)), false, name);
  }
});

test("updater-sign matches hyphenated installers and rejects conflicting duplicate bundles", () => {
  assert.equal(
    artifactMatchesVersion("S3 Sidekick_0.13.0_x64-setup.exe", "0.13.0"),
    true,
  );
  assert.equal(
    artifactMatchesVersion("S3-Sidekick-0.13.0-setup.exe", "0.13.0"),
    true,
  );
  assert.equal(
    artifactMatchesVersion("S3-Sidekick-0.13.0-beta.2-setup.exe", "0.13.0"),
    false,
  );
  assert.equal(
    artifactMatchesVersion(
      "S3-Sidekick-0.13.0-beta.2-setup.exe",
      "0.13.0-beta.2",
    ),
    true,
  );
  assert.equal(
    artifactMatchesVersion("S3 Sidekick.app.tar.gz", "0.13.0"),
    true,
  );
  for (const name of [
    "S3-Sidekick-0.13.0-nightly.1-setup.exe",
    "S3-Sidekick-0.13.0-preview-setup.exe",
    "S3-Sidekick-0.13.0-canary.3-setup.exe",
    "S3-Sidekick-0.13.0-snapshot-setup.exe",
    "S3-Sidekick-0.13.0-next.1-setup.exe",
  ]) {
    assert.equal(artifactMatchesVersion(name, "0.13.0"), false, name);
  }
  for (const name of [
    "S3-Sidekick-0.13.0-x64-setup.exe",
    "S3-Sidekick-0.13.0-aarch64.dmg",
  ]) {
    assert.equal(artifactMatchesVersion(name, "0.13.0"), true, name);
  }

  const tempTarget = fs.mkdtempSync(
    path.join(os.tmpdir(), "s3sk-updater-dups-"),
  );
  try {
    const staleDir = path.join(tempTarget, "release", "bundle", "macos");
    const universalDir = path.join(
      tempTarget,
      "universal-apple-darwin",
      "release",
      "bundle",
      "macos",
    );
    fs.mkdirSync(staleDir, { recursive: true });
    fs.mkdirSync(universalDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, "S3 Sidekick.app.tar.gz"), "stale");
    fs.writeFileSync(
      path.join(universalDir, "S3 Sidekick.app.tar.gz"),
      "universal",
    );
    assert.throws(
      () => collectUpdaterArtifacts(tempTarget, "0.13.0"),
      /Conflicting updater artifacts.*S3 Sidekick\.app\.tar\.gz/,
    );
  } finally {
    fs.rmSync(tempTarget, { recursive: true, force: true });
  }
});
