// Failure-mode inventory, written before the beta release-feed fixes:
// 1. Draft signing uploads a beta manifest and then mutates /releases/latest
//    before the release is published or its assets are verified.
// 2. Beta publication succeeds but sync is skipped, or sync runs before the
//    final published asset receipt check.
// 3. Stable publication calls the beta manifest sync.
// 4. Publication succeeds and sync fails without stating that the release is
//    already published and the exact recovery command.
// 5. The published beta platform set is incomplete, has extras, or a manifest
//    belongs to another tag/version or references another release's asset.
// 6. A beta manifest, its .asc, its beta checksum, or the checksum .asc is
//    missing, empty, or carries a bad or foreign-key GPG signature.
// 7. A beta checksum is a legacy mixed sum containing installer or updater
//    hashes, which would replace stable payload coverage when copied.
// 8. Normal platform checksums stop covering installers, updater .sig files,
//    or the normal manifest, breaking existing stable releases incl. v0.13.0.
// 9. The latest stable release is missing or resolves to the beta release;
//    sync must fail before any live mutation.
// 10. Only some of the four beta files per target are copied, or the copy is
//     not transactional under the existing beta-sync lock and rollback.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertBetaManifestBinding,
  assertBetaSyncFileSet,
  assertLatestStableSyncTarget,
  assertLinuxX64PackageSet,
  assertReleaseTargetsCommit,
  betaSyncAssetNames,
  expectedBetaChecksumNames,
  expectedBetaManifestNames,
  generateChecksums,
  isArtifact,
  releaseArtifactSearchDirs,
  releaseBetaManifestSyncLock,
  syncBetaManifestsAfterPublish,
  targetKeysForArtifact,
  verifyBetaManifestAssets,
  verifyBetaManifestChecksums,
  withBetaManifestSyncLock,
} from "./gpg-sign.js";
import {
  configuredSecretValues,
  isSecretEnvironmentFile,
  primeGpgAgent,
  runFlatpakBuild,
  withoutSecretEnvironment,
} from "./flatpak-bundle.js";
import {
  assertDraftBetaManifestSet,
  assertManifestReferences,
  requiredDraftAssetNames,
  requiredDraftInstallerNames,
  requiredDraftManifestNames,
} from "./verify-release-draft.js";
import { hasMinisignEnvelope } from "./validate-updater-manifest.js";

const packageVersion = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
).version;
const packageTag = `v${packageVersion}`;

test("syncBetaManifestsAfterPublish is a real named export for the publish route", () => {
  assert.equal(typeof syncBetaManifestsAfterPublish, "function");
});

test("retired DEB and RPM bundles are not collected as release artifacts", () => {
  for (const name of [
    "S3 Sidekick_0.12.0-beta.1_amd64.deb",
    "S3 Sidekick-0.12.0-beta.1-1.x86_64.rpm",
    "S3-Sidekick-Linux-x64.deb",
    "S3-Sidekick-Linux-x64.rpm",
  ]) {
    assert.equal(isArtifact(name), false, name);
  }
  for (const name of [
    "S3 Sidekick_0.12.0-beta.1_amd64.AppImage",
    "S3-Sidekick-Linux-x64.flatpak",
  ]) {
    assert.equal(isArtifact(name), true, name);
  }
});

test("draft matrix does not require DEB or RPM assets", () => {
  assert.equal(
    requiredDraftAssetNames().some((name) =>
      /\.(?:deb|rpm)(?:\.|$)/i.test(name),
    ),
    false,
  );
});

test("Linux x64 package set requires only AppImage and Flatpak", () => {
  assert.throws(
    () =>
      assertLinuxX64PackageSet(
        new Map([["S3-Sidekick-Linux-x64.AppImage", "/tmp/a"]]),
      ),
    /missing S3-Sidekick-Linux-x64\.flatpak/,
  );
  assert.throws(
    () =>
      assertLinuxX64PackageSet(
        new Map([["S3-Sidekick-Linux-x64.flatpak", "/tmp/d"]]),
      ),
    /missing S3-Sidekick-Linux-x64\.AppImage/,
  );
  assert.doesNotThrow(() =>
    assertLinuxX64PackageSet(
      new Map([
        ["S3-Sidekick-Linux-x64.AppImage", "/tmp/a"],
        ["S3-Sidekick-Linux-x64.flatpak", "/tmp/d"],
      ]),
    ),
  );
  assert.doesNotThrow(() =>
    assertLinuxX64PackageSet(
      new Map([["S3-Sidekick-Linux-x64.AppImage", "/tmp/a"]]),
      { enforce: false },
    ),
  );
});

test("FORCE_UPLOAD bypasses draft commit mismatch", () => {
  const release = { target_commitish: "aaa" };
  assert.throws(
    () => assertReleaseTargetsCommit(release, "bbb", {}),
    /not HEAD bbb/,
  );
  const warnings = [];
  assert.equal(
    assertReleaseTargetsCommit(
      release,
      "bbb",
      { FORCE_UPLOAD: "1" },
      { warn: (message) => warnings.push(message) },
    ),
    release,
  );
  assert.match(warnings[0], /FORCE_UPLOAD=1/);
});

test("artifact discovery stays in canonical bundle roots", () => {
  const dirs = releaseArtifactSearchDirs("/tmp/s3-sidekick-target");
  assert.ok(dirs.some((dir) => dir.endsWith(path.join("release", "bundle"))));
  assert.equal(
    dirs.some((dir) => dir === "/tmp/s3-sidekick-target"),
    false,
  );
});

const updaterPayloads = [
  "S3-Sidekick-Windows-x64.exe",
  "S3-Sidekick-Windows-arm64.exe",
  "S3-Sidekick-macOS.app.tar.gz",
  "S3-Sidekick-Linux-x64.AppImage",
];

function checksumEntries(directory, name) {
  return new Map(
    fs
      .readFileSync(path.join(directory, name), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.match(/^([a-f0-9]{64}) {2}(.+)$/i))
      .map((match) => [match[2], match[1]]),
  );
}

test("normal checksums keep full payload coverage while beta checksums cover only their manifest", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "s3sk-checksum-layout-"),
  );
  try {
    const files = [];
    for (const name of requiredDraftInstallerNames()) {
      const file = path.join(directory, name);
      fs.writeFileSync(file, `${name}\n`);
      files.push(file);
      if (updaterPayloads.includes(name)) {
        const signature = `${file}.sig`;
        fs.writeFileSync(signature, "minisign\n");
        files.push(signature);
      }
    }
    for (const name of requiredDraftManifestNames()) {
      const file = path.join(directory, name);
      fs.writeFileSync(file, "{}\n");
      files.push(file);
    }
    const outputs = generateChecksums(files, directory).map((file) =>
      path.basename(file),
    );
    const normalKeys = [
      "windows-x86_64",
      "windows-aarch64",
      "darwin-x86_64",
      "darwin-aarch64",
      "linux-x86_64",
    ];
    const normalCoverage = new Set();
    for (const key of normalKeys) {
      const name = `SHA256SUMS-${key}.txt`;
      assert.ok(outputs.includes(name), name);
      const entries = checksumEntries(directory, name);
      for (const payload of entries.keys()) {
        assert.equal(
          targetKeysForArtifact(payload).includes(key),
          true,
          `${payload} belongs in ${name}`,
        );
        normalCoverage.add(payload);
      }
    }
    for (const name of requiredDraftInstallerNames()) {
      assert.equal(normalCoverage.has(name), true, name);
    }
    for (const name of updaterPayloads) {
      assert.equal(normalCoverage.has(`${name}.sig`), true, `${name}.sig`);
    }
    for (const name of requiredDraftManifestNames().filter(
      (name) => !name.includes("-beta-"),
    )) {
      assert.equal(normalCoverage.has(name), true, name);
    }
    for (const name of requiredDraftManifestNames().filter((name) =>
      name.includes("-beta-"),
    )) {
      const key = name.slice("latest-".length, -".json".length);
      const entries = checksumEntries(directory, `SHA256SUMS-${key}.txt`);
      assert.deepEqual([...entries.keys()], [name], name);
      assert.equal(normalCoverage.has(name), false, name);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("installer and updater signature checksum targets stay out of beta checksum files", () => {
  for (const name of [
    ...requiredDraftInstallerNames(),
    ...updaterPayloads.map((name) => `${name}.sig`),
  ]) {
    const keys = targetKeysForArtifact(name);
    assert.equal(
      keys.some((key) => key.includes("-beta-")),
      false,
      name,
    );
    assert.equal(keys.length > 0, true, name);
  }
  for (const name of requiredDraftManifestNames()) {
    const key = name.slice("latest-".length, -".json".length);
    assert.deepEqual(targetKeysForArtifact(name), [key], name);
  }
});

test("beta manifest binding rejects another version, tag, target, or asset", () => {
  const name = "latest-windows-beta-x86_64.json";
  const target = "windows-beta-x86_64";
  const artifact = "S3-Sidekick-Windows-x64.exe";
  const baseUrl = `https://github.com/BurntToasters/S3-Sidekick/releases/download/${packageTag}`;
  const assets = new Set([artifact, `${artifact}.sig`]);
  const entry = {
    signature: "sig",
    url: `${baseUrl}/${artifact}`,
  };
  const manifest = {
    version: packageVersion,
    platforms: {
      [target]: entry,
      "windows-beta-x86_64-nsis": entry,
      "windows-beta": entry,
    },
  };
  assert.doesNotThrow(() => assertBetaManifestBinding(manifest, name, assets));
  assert.throws(
    () =>
      assertBetaManifestBinding(
        { ...manifest, version: "0.0.1-beta.1" },
        name,
        assets,
      ),
    /version/,
  );
  assert.throws(
    () =>
      assertBetaManifestBinding(
        {
          ...manifest,
          platforms: {
            [target]: {
              ...entry,
              url: `https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.0.1-beta.1/${artifact}`,
            },
          },
        },
        name,
        assets,
      ),
    /outside this beta release/,
  );
  assert.throws(
    () =>
      assertBetaManifestBinding(
        {
          ...manifest,
          platforms: {
            [target]: {
              ...entry,
              url: `${baseUrl}/S3-Sidekick-Linux-x64.AppImage`,
            },
          },
        },
        name,
        assets,
      ),
    /not an asset|outside this beta release/,
  );
  assert.throws(
    () =>
      assertBetaManifestBinding(
        { ...manifest, platforms: { "linux-beta-x86_64": {} } },
        name,
        assets,
      ),
    /platform/,
  );
  for (const url of [
    `${baseUrl}/${artifact}/nested`,
    `${baseUrl}/${artifact}?download=1`,
    `https://github.com/BurntToasters/S3-Sidekick/releases/download/${packageTag.toUpperCase()}/${artifact}`,
  ]) {
    assert.throws(
      () =>
        assertBetaManifestBinding(
          { ...manifest, platforms: { [target]: { ...entry, url } } },
          name,
          assets,
        ),
      /outside this beta release|single artifact/,
      url,
    );
  }
  assert.throws(
    () =>
      assertBetaManifestBinding(
        {
          ...manifest,
          platforms: {
            [target]: {
              ...entry,
              url: `${baseUrl}/S3-Sidekick-Windows-arm64.exe`,
            },
          },
        },
        name,
        new Set([
          "S3-Sidekick-Windows-arm64.exe",
          "S3-Sidekick-Windows-arm64.exe.sig",
        ]),
      ),
    /platform|arch|payload/i,
  );
  assert.throws(
    () =>
      assertBetaManifestBinding(
        {
          ...manifest,
          platforms: {
            [target]: entry,
            "windows-beta-aarch64": {
              ...entry,
              url: `${baseUrl}/S3-Sidekick-Windows-arm64.exe`,
            },
          },
        },
        name,
        new Set([
          artifact,
          `${artifact}.sig`,
          "S3-Sidekick-Windows-arm64.exe",
          "S3-Sidekick-Windows-arm64.exe.sig",
        ]),
      ),
    /platform|arch|payload/i,
  );
  assert.throws(
    () => assertBetaManifestBinding(manifest, name, new Set([artifact])),
    /sig/i,
  );
});

test("beta checksum verification rejects mixed legacy sums before mutation", () => {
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
    fs.writeFileSync(
      path.join(directory, checksum),
      `${digest}  ${manifest}\n${"0".repeat(64)}  S3-Sidekick-Windows-x64.exe\n`,
    );
    assert.throws(
      () => verifyBetaManifestChecksums([manifest], directory),
      /only|mixed legacy/i,
    );
    fs.writeFileSync(
      path.join(directory, checksum),
      `${digest}  ${manifest}\n${digest}  ${manifest}\n`,
    );
    assert.throws(
      () => verifyBetaManifestChecksums([manifest], directory),
      /duplicate/i,
    );
    fs.writeFileSync(
      path.join(directory, checksum),
      `${"0".repeat(64)}  ${manifest}\n`,
    );
    assert.throws(
      () => verifyBetaManifestChecksums([manifest], directory),
      /does not match/i,
    );
    fs.rmSync(path.join(directory, checksum));
    assert.throws(
      () => verifyBetaManifestChecksums([manifest], directory),
      /Missing beta checksum/i,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("beta sync requires the exact complete beta platform set and all four files per target", () => {
  assert.deepEqual(expectedBetaManifestNames(), [
    "latest-windows-beta-x86_64.json",
    "latest-windows-beta-aarch64.json",
    "latest-darwin-beta-x86_64.json",
    "latest-darwin-beta-aarch64.json",
    "latest-linux-beta-x86_64.json",
  ]);
  const files = betaSyncAssetNames();
  assert.equal(files.length, 20);
  assert.doesNotThrow(() => assertBetaSyncFileSet(files));
  for (const target of expectedBetaManifestNames().map((name) =>
    name.slice("latest-".length, -".json".length),
  )) {
    for (const name of [
      `latest-${target}.json`,
      `latest-${target}.json.asc`,
      `SHA256SUMS-${target}.txt`,
      `SHA256SUMS-${target}.txt.asc`,
    ]) {
      assert.equal(files.includes(name), true, name);
    }
  }
  assert.throws(() => assertBetaSyncFileSet(files.slice(1)), /missing|exact/i);
  assert.throws(
    () => assertBetaSyncFileSet([...files, "latest-windows-x86_64.json"]),
    /unexpected|exact/i,
  );
});

test("beta manifest recovery requires the published exact beta set", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "s3sk-beta-set-"));
  try {
    assert.throws(
      () =>
        verifyBetaManifestAssets(
          [{ name: "latest-windows-beta-x86_64.json", id: 1 }],
          ["latest-windows-beta-x86_64.json"],
          directory,
        ),
      /exact|missing|unexpected/i,
    );
    const complete = betaSyncAssetNames().map((name, index) => ({
      name,
      id: index + 1,
    }));
    assert.throws(
      () =>
        verifyBetaManifestAssets(
          [...complete, { name: "SHA256SUMS-linux-beta-aarch64.txt", id: 100 }],
          expectedBetaManifestNames(),
          directory,
        ),
      /exact|beta checksum set/i,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("beta sync refuses a missing stable release or the beta release itself", () => {
  assert.throws(
    () => assertLatestStableSyncTarget(null, 10),
    /latest stable|missing/i,
  );
  assert.throws(
    () => assertLatestStableSyncTarget({ id: 10 }, 10),
    /itself|beta release/i,
  );
  assert.equal(
    assertLatestStableSyncTarget({ id: 11, tag_name: "v0.0.1" }, 10).id,
    11,
  );
});

test("beta sync refuses a latest stable that is not older than the beta version", () => {
  // The beta being synced must have higher semver precedence than /latest.
  // Syncing 0.13.1-beta.1 after 0.13.1 would overwrite 0.13.1's feed.
  const core = packageVersion.split("-")[0];
  assert.throws(
    () => assertLatestStableSyncTarget({ id: 11, tag_name: `v${core}` }, 10),
    /precedence/i,
  );
  assert.throws(
    () =>
      assertLatestStableSyncTarget(
        { id: 11, tag_name: `v${core.replace(/\d+$/, "0")}-beta.9` },
        10,
      ),
    /vX\.Y\.Z/,
  );
  // Fail closed: an unparsable or missing stable tag cannot prove order.
  assert.throws(
    () => assertLatestStableSyncTarget({ id: 11, tag_name: "latest" }, 10),
    /vX\.Y\.Z/,
  );
  assert.throws(() => assertLatestStableSyncTarget({ id: 11 }, 10), /vX\.Y\.Z/);
});

test("beta manifest sync lock cleanup never hides the sync error or deletes an unowned lock", async () => {
  const release = { id: 10 };
  const lock = { id: 77, name: "s3-sidekick-beta-manifest-sync-lock" };
  const removed = [];
  const io = (find, remove = async (asset) => removed.push(asset.id)) => ({
    find,
    remove,
    upload: async () => lock,
  });
  const onlyOwnershipCheckSucceeds = () => {
    let calls = 0;
    return async () => {
      calls += 1;
      if (calls === 1) return lock;
      throw new Error("GitHub list outage");
    };
  };

  // Original sync failure propagates; the cleanup lookup error must not replace it.
  await assert.rejects(
    withBetaManifestSyncLock(
      release,
      async () => {
        throw new Error("feed copy failed");
      },
      io(onlyOwnershipCheckSucceeds()),
    ),
    /feed copy failed/,
  );

  // A cleanup failure on the success path surfaces, names the lock, and says
  // how to clean up manually.
  await assert.rejects(
    withBetaManifestSyncLock(
      release,
      async () => "synced",
      io(
        async () => lock,
        async () => {
          throw new Error("delete refused");
        },
      ),
    ),
    (error) =>
      /s3-sidekick-beta-manifest-sync-lock/.test(error.message) &&
      /manually delete/i.test(error.message),
  );

  // Another run's lock (different id) is never deleted.
  let calls = 0;
  const other = { id: 99, name: lock.name };
  const result = await withBetaManifestSyncLock(
    release,
    async () => "synced",
    io(async () => {
      calls += 1;
      return calls === 1 ? lock : other;
    }),
  );
  assert.equal(result, "synced");
  assert.deepEqual(removed, []);
});

test("releaseBetaManifestSyncLock refuses to delete a lock it does not own", async () => {
  const removed = [];
  await releaseBetaManifestSyncLock(
    { id: 10 },
    { id: 5, name: "s3-sidekick-beta-manifest-sync-lock" },
    {
      find: async () => ({
        id: 6,
        name: "s3-sidekick-beta-manifest-sync-lock",
      }),
      remove: async (asset) => removed.push(asset.id),
    },
  );
  assert.deepEqual(removed, []);
});

test("Flatpak secret scanner does not treat the public GPG key ID as a secret", () => {
  // The key ID is often the signer email, which also appears in the
  // Cargo.toml `authors` line; matching it aborts every signed release.
  const values = configuredSecretValues({
    GPG_KEY_ID: "code@rosie.run",
    GPG_PASSPHRASE: "super-secret-passphrase",
  });
  assert.equal(values.includes("code@rosie.run"), false);
  assert.equal(values.includes("super-secret-passphrase"), true);
});

test("Flatpak secret scanner ignores npm package metadata", () => {
  const values = configuredSecretValues({
    npm_package_name: "s3-sidekick",
    PATH: "/usr/bin",
    GPG_PASSPHRASE: "super-secret-passphrase",
  });
  assert.equal(values.includes("s3-sidekick"), false);
  assert.equal(values.includes("/usr/bin"), false);
  assert.equal(values.includes("super-secret-passphrase"), true);
  assert.equal(
    isSecretEnvironmentFile(
      "/tmp/s3-sidekick/.flatpak-source/node_modules/dotenv-cli/.env",
    ),
    false,
  );
  assert.equal(isSecretEnvironmentFile("/tmp/s3-sidekick/.env"), true);
});

test("stable and beta drafts both require beta-transition manifests", () => {
  assert.ok(
    requiredDraftManifestNames("0.11.0").includes(
      "latest-windows-beta-x86_64.json",
    ),
  );
  assert.ok(
    requiredDraftManifestNames("0.11.0-beta.5").includes(
      "latest-linux-beta-x86_64.json",
    ),
  );
});

test("manifest URL validation rejects credentials, fragments, and traversal", () => {
  const valid = {
    version: packageVersion,
    platforms: {
      "linux-x86_64": {
        signature: "sig",
        url: `https://github.com/BurntToasters/S3-Sidekick/releases/download/${packageTag}/S3-Sidekick-Linux-x64.AppImage`,
      },
    },
  };
  const assets = new Set([
    "S3-Sidekick-Linux-x64.AppImage",
    "S3-Sidekick-Linux-x64.AppImage.sig",
  ]);
  assert.doesNotThrow(() =>
    assertManifestReferences(valid, "latest-linux-x86_64.json", assets),
  );
  assert.throws(
    () =>
      assertManifestReferences(
        {
          ...valid,
          platforms: {
            "linux-x86_64": {
              signature: "sig",
              url: `http://github.com/BurntToasters/S3-Sidekick/releases/download/${packageTag}/S3-Sidekick-Linux-x64.AppImage`,
            },
          },
        },
        "latest-linux-x86_64.json",
        assets,
      ),
    /not https/,
  );
  assert.throws(
    () =>
      assertManifestReferences(
        {
          ...valid,
          platforms: {
            "linux-x86_64": {
              signature: "sig",
              url: `https://user:pass@github.com/BurntToasters/S3-Sidekick/releases/download/${packageTag}/S3-Sidekick-Linux-x64.AppImage`,
            },
          },
        },
        "latest-linux-x86_64.json",
        assets,
      ),
    /outside this draft/,
  );
  assert.throws(
    () =>
      assertManifestReferences(
        {
          ...valid,
          platforms: {
            "linux-x86_64": {
              signature: "sig",
              url: `https://github.com/BurntToasters/S3-Sidekick/releases/download/${packageTag}/%2e%2e%2fsecret`,
            },
          },
        },
        "latest-linux-x86_64.json",
        assets,
      ),
    /unsafe artifact filename/,
  );
});

test("minisign envelope helper rejects raw strings", () => {
  assert.equal(hasMinisignEnvelope("not-a-signature"), false);
});

const packageScripts = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
).scripts;
const readDoc = (name) =>
  fs.readFileSync(path.join(process.cwd(), "docs", name), "utf8");

function withRecordingFlatpakBuild(environment, overrides, run) {
  const calls = [];
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), "s3sk-flatpak-dist-"));
  const options = {
    platform: "linux",
    arch: "x64",
    environment,
    execute: (command, args = []) => {
      calls.push({ command, args: [...args] });
      return "";
    },
    stageSource: () => assert.fail("source was staged"),
    sanitizeSource: () => true,
    assertSource: () => "0".repeat(40),
    primeAgent: () => {
      calls.push({ command: "gpg-agent-prime", args: [] });
      return true;
    },
    distDir,
    ...overrides,
  };
  try {
    return run({ calls, options });
  } finally {
    fs.rmSync(distDir, { force: true, recursive: true });
  }
}

test("flatpak --require-sign fails closed before any build step without GPG_KEY_ID", () => {
  for (const keyId of [undefined, "", "   "]) {
    const environment = {
      SOURCE_DATE_EPOCH: "1700000000",
      GPG_PASSPHRASE: "correct-horse-battery-staple",
    };
    if (keyId !== undefined) environment.GPG_KEY_ID = keyId;
    withRecordingFlatpakBuild(
      environment,
      { requireSign: true },
      ({ calls, options }) => {
        assert.throws(() => runFlatpakBuild(options), /GPG_KEY_ID/);
        assert.deepEqual(calls, []);
      },
    );
  }
});

test("unsigned local Flatpak builds stay unsigned without --require-sign", () => {
  withRecordingFlatpakBuild(
    { SOURCE_DATE_EPOCH: "1700000000" },
    {
      stageSource: () => path.join(process.cwd(), ".flatpak-source"),
    },
    ({ calls, options }) => {
      runFlatpakBuild(options);
      assert.equal(
        calls.some((call) => call.command === "gpg-agent-prime"),
        false,
      );
      assert.equal(
        calls.some(
          (call) => call.command === "flatpak" && call.args[0] === "build-sign",
        ),
        false,
      );
      assert.equal(calls.at(-1).command, "flatpak");
      assert.equal(calls.at(-1).args[0], "build-bundle");
    },
  );
});

test("signed Flatpak builds prime gpg-agent before build-sign and keep the passphrase out of argv", () => {
  const passphrase = "correct-horse-battery-staple";
  const keyId = "0123456789ABCDEF0123456789ABCDEF01234567";
  withRecordingFlatpakBuild(
    {
      GPG_KEY_ID: keyId,
      GPG_PASSPHRASE: passphrase,
      SOURCE_DATE_EPOCH: "1700000000",
    },
    {
      requireSign: true,
      stageSource: () => path.join(process.cwd(), ".flatpak-source"),
    },
    ({ calls, options }) => {
      runFlatpakBuild(options);
      const order = calls.map((call) =>
        call.command === "flatpak" ? `flatpak ${call.args[0]}` : call.command,
      );
      assert.deepEqual(order, [
        "flatpak-builder",
        "gpg-agent-prime",
        "flatpak build-sign",
        "flatpak build-bundle",
      ]);
      assert.ok(calls[2].args.includes(`--gpg-sign=${keyId}`));
      assert.equal(JSON.stringify(calls).includes(passphrase), false);
    },
  );
});

test("flatpak-builder gets no undocumented --env flag; the epoch reaches it only through the wrapper", () => {
  withRecordingFlatpakBuild(
    { SOURCE_DATE_EPOCH: "1700000000" },
    {
      stageSource: () => path.join(process.cwd(), ".flatpak-source"),
    },
    ({ calls, options }) => {
      runFlatpakBuild(options);
      assert.equal(calls[0].command, "flatpak-builder");
      assert.equal(
        calls[0].args.some((arg) => arg.startsWith("--env")),
        false,
      );
      assert.equal(calls[0].args.at(-1), "run.rosie.s3-sidekick.yml");
    },
  );
});

test("release runbook says the sandbox build does not receive the epoch yet", () => {
  assert.match(
    readDoc("RELEASE.md"),
    /sandbox build does not receive the epoch yet/,
  );
});

test("gpg-agent priming passes the passphrase on stdin, never argv or the child environment", () => {
  const passphrase = "correct-horse-battery-staple";
  const seen = [];
  const execute = (command, args, options) => {
    seen.push({ command, args, options });
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.equal(
    primeGpgAgent(
      { GPG_KEY_ID: "ABCD1234EFGH", GPG_PASSPHRASE: passphrase },
      { execute },
    ),
    true,
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].command, "gpg");
  assert.equal(seen[0].args.join("\n").includes(passphrase), false);
  assert.ok(seen[0].args.includes("loopback"));
  assert.ok(seen[0].args.includes("--passphrase-fd"));
  assert.equal(String(seen[0].options.input).includes(passphrase), true);
  assert.equal(seen[0].options.env.GPG_PASSPHRASE, undefined);
  assert.equal(
    primeGpgAgent({ GPG_KEY_ID: "ABCD1234EFGH" }, { execute }),
    false,
  );
  assert.equal(seen.length, 1);
});

test("gpg-agent priming fails closed when gpg rejects the passphrase", () => {
  assert.throws(
    () =>
      primeGpgAgent(
        { GPG_KEY_ID: "ABCD1234EFGH", GPG_PASSPHRASE: "wrong-passphrase" },
        {
          execute: () => ({ status: 2, stdout: "", stderr: "bad passphrase" }),
        },
      ),
    /GPG detached signing failed/,
  );
});

test("Flatpak child processes do not inherit release secrets", () => {
  const environment = withoutSecretEnvironment({
    PATH: "/usr/bin",
    SOURCE_DATE_EPOCH: "1700000000",
    npm_config_cache: "/tmp/npm-cache",
    GPG_PASSPHRASE: "correct-horse-battery-staple",
    GPG_KEY_ID: "ABCD1234EFGH",
    TAURI_SIGNING_PRIVATE_KEY: "private-key-material",
    GITHUB_TOKEN: "ghp_example_token",
  });
  assert.deepEqual(Object.keys(environment).sort(), [
    "PATH",
    "SOURCE_DATE_EPOCH",
    "npm_config_cache",
  ]);
});

test("win-compiler:x64 PowerShell command has balanced quotes", () => {
  const command = packageScripts["win-compiler:x64"];
  assert.equal((command.match(/"/g) || []).length % 2, 0);
  assert.ok(command.endsWith('-SkipAutomaticLocation"'));
});

test("prepared Flatpak bundle loads .env, pins the epoch, and requires signing", () => {
  assert.equal(
    packageScripts["flatpak:bundle:prepared"],
    "node scripts/with-source-date-epoch.mjs dotenv -e .env -- node scripts/flatpak-bundle.js --require-sign",
  );
  assert.match(packageScripts["flatpak:bundle"], /with-source-date-epoch\.mjs/);
});

test("Linux release continuation signs through the prepared Flatpak step", () => {
  const steps = packageScripts["release:linux:x64:continue"].split(" && ");
  assert.ok(steps.includes("npm run flatpak:bundle:prepared"));
  assert.equal(steps.includes("npm run flatpak:bundle"), false);
});

test("Flatpak rustup bootstrap is hash-checked or documented as unpinned", () => {
  const manifest = fs.readFileSync(
    path.join(process.cwd(), "run.rosie.s3-sidekick.yml"),
    "utf8",
  );
  const pipesRemoteScript = /sh\.rustup\.rs[^\n]*\|\s*sh\b/.test(manifest);
  if (!pipesRemoteScript && /sha256sum\s+-c/.test(manifest)) return;
  assert.match(manifest, /# UNPINNED: rustup-init/);
  assert.match(readDoc("RELEASE.md"), /rustup-init[\s\S]{0,400}unpinned/i);
});

test("SUPPORT explains that the Flatpak SSH key picker opens the portal default folder", () => {
  assert.match(
    readDoc("SUPPORT.md"),
    /SSH key picker[\s\S]*Flatpak[\s\S]*~\/\.ssh[\s\S]*portal/i,
  );
});

test("release runbook documents the prepared Flatpak signing path", () => {
  const doc = readDoc("RELEASE.md");
  assert.match(doc, /flatpak:bundle:prepared/);
  assert.match(doc, /--require-sign/);
  assert.match(
    doc,
    /GPG_PASSPHRASE[\s\S]*loopback|loopback[\s\S]*GPG_PASSPHRASE/,
  );
});

test("draft beta verification enforces the publish-time beta checksum and binding rules", () => {
  // Draft verification must reject what the post-publish feed sync rejects, so
  // a mixed beta checksum or wrong arch binding fails before PATCH publish.
  const artifacts = {
    "windows-beta-x86_64": "S3-Sidekick-Windows-x64.exe",
    "windows-beta-aarch64": "S3-Sidekick-Windows-arm64.exe",
    "darwin-beta-x86_64": "S3-Sidekick-macOS.app.tar.gz",
    "darwin-beta-aarch64": "S3-Sidekick-macOS.app.tar.gz",
    "linux-beta-x86_64": "S3-Sidekick-Linux-x64.AppImage",
  };
  const baseUrl = `https://github.com/BurntToasters/S3-Sidekick/releases/download/${packageTag}`;
  const names = expectedBetaManifestNames();
  const build = (options = {}) => {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), "s3sk-draft-src-"));
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "s3sk-draft-dir-"));
    const assets = [];
    for (const name of names) {
      const target = name.slice("latest-".length, -".json".length);
      const artifact = options.arch?.[target] ?? artifacts[target];
      const manifest = {
        version: packageVersion,
        platforms: {
          [target]: { signature: "sig", url: `${baseUrl}/${artifact}` },
        },
      };
      fs.writeFileSync(path.join(directory, name), JSON.stringify(manifest));
      assets.push({ name, id: name });
      const checksum = `SHA256SUMS-${target}.txt`;
      const digest = crypto
        .createHash("sha256")
        .update(fs.readFileSync(path.join(directory, name)))
        .digest("hex");
      const lines = [`${digest}  ${name}`];
      if (options.mixed === target) {
        lines.push(`${"0".repeat(64)}  ${artifact}`);
      }
      fs.writeFileSync(path.join(source, checksum), `${lines.join("\n")}\n`);
      assets.push({ name: checksum, id: checksum });
    }
    for (const artifact of new Set(Object.values(artifacts))) {
      assets.push({ name: artifact, id: artifact });
      assets.push({ name: `${artifact}.sig`, id: `${artifact}.sig` });
    }
    return {
      assets,
      directory,
      download: (_repository, id, filePath) =>
        fs.copyFileSync(path.join(source, id), filePath),
      cleanup: () => {
        fs.rmSync(source, { recursive: true, force: true });
        fs.rmSync(directory, { recursive: true, force: true });
      },
    };
  };

  const valid = build();
  try {
    assert.equal(assertDraftBetaManifestSet(valid), true);
  } finally {
    valid.cleanup();
  }

  const mixed = build({ mixed: "windows-beta-x86_64" });
  try {
    assert.throws(
      () => assertDraftBetaManifestSet(mixed),
      /must contain only|contains 2 entries/,
    );
  } finally {
    mixed.cleanup();
  }

  // An aarch64 manifest that advertises the x64 installer is bound to the wrong arch.
  const wrongArch = build({
    arch: { "windows-beta-aarch64": "S3-Sidekick-Windows-x64.exe" },
  });
  try {
    assert.throws(
      () => assertDraftBetaManifestSet(wrongArch),
      /does not match its platform and architecture/,
    );
  } finally {
    wrongArch.cleanup();
  }
});

test("beta checksum names are derived from the beta manifest set", () => {
  assert.deepEqual(
    expectedBetaChecksumNames(),
    expectedBetaManifestNames().map((name) =>
      name.replace(/^latest-/, "SHA256SUMS-").replace(/\.json$/, ".txt"),
    ),
  );
});
