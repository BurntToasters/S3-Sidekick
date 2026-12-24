#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { isDirectExecution } from "./direct-execution.js";
import {
  assertBetaManifestSetBinding,
  expectedBetaChecksumNames,
  expectedBetaManifestNames,
  normalizeUpdaterSignature,
  verifyUpdaterSignature,
} from "./gpg-sign.js";

const require = createRequire(import.meta.url);
const {
  assertGitHubCliAuthenticated,
  downloadReleaseAsset,
  githubApi,
} = require("./github-cli.cjs");
const {
  assertExpectedRelease,
  assertNoMisnamedVersionDrafts,
  isExpectedRelease,
} = require("./release-draft-metadata.cjs");
const { assertStableReleaseOverridesAllowed } = require("./release-policy.cjs");
const { releaseTargetMatchesCommit } = require("./release-draft-target.cjs");
const {
  verifyReleaseAssetIntegrity,
} = require("./release-asset-verification.cjs");
const {
  assertNoSignatureSkips,
  assertProductionSignatureEnvironment,
  verifyDownloadedArtifactSignature,
} = require("./release-signature-gate.cjs");

const root = fileURLToPath(new URL("..", import.meta.url));
const packageJson = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);
const VERSION = packageJson.version;
const TAG = `v${VERSION}`;
const IS_BETA_VERSION = /-beta\.\d+$/.test(VERSION);
const REPO_OWNER = process.env.GH_REPO_OWNER || "BurntToasters";
const REPO_NAME = process.env.GH_REPO_NAME || "S3-Sidekick";

export function requiredDraftInstallerNames() {
  return [
    "S3-Sidekick-Windows-x64.exe",
    "S3-Sidekick-Windows-x64.msi",
    "S3-Sidekick-Windows-arm64.exe",
    "S3-Sidekick-Windows-arm64.msi",
    "S3-Sidekick-macOS.app.tar.gz",
    "S3-Sidekick-macOS.dmg",
    "S3-Sidekick-macOS.zip",
    "S3-Sidekick-Linux-x64.AppImage",
    "S3-Sidekick-Linux-x64.flatpak",
  ];
}

export function requiredDraftManifestNames(_version = VERSION) {
  return [
    "windows-x86_64",
    "windows-aarch64",
    "darwin-x86_64",
    "darwin-aarch64",
    "linux-x86_64",
    "windows-beta-x86_64",
    "windows-beta-aarch64",
    "darwin-beta-x86_64",
    "darwin-beta-aarch64",
    "linux-beta-x86_64",
  ].map((key) => `latest-${key}.json`);
}

function updaterArtifacts() {
  return [
    "S3-Sidekick-Windows-x64.exe",
    "S3-Sidekick-Windows-arm64.exe",
    "S3-Sidekick-macOS.app.tar.gz",
    "S3-Sidekick-Linux-x64.AppImage",
  ];
}

export function requiredDraftAssetNames() {
  const installers = requiredDraftInstallerNames();
  const sidecars = installers.flatMap((name) => [
    `${name}.asc`,
    ...(updaterArtifacts().includes(name) ? [`${name}.sig`] : []),
  ]);
  const checksums = [
    "windows-x86_64",
    "windows-aarch64",
    "darwin-x86_64",
    "darwin-aarch64",
    "linux-x86_64",
    "windows-beta-x86_64",
    "windows-beta-aarch64",
    "darwin-beta-x86_64",
    "darwin-beta-aarch64",
    "linux-beta-x86_64",
  ].flatMap((key) => [`SHA256SUMS-${key}.txt`, `SHA256SUMS-${key}.txt.asc`]);
  return [
    ...installers,
    ...sidecars,
    ...requiredDraftManifestNames().flatMap((name) => [name, `${name}.asc`]),
    ...checksums,
  ].sort();
}

export function assertDraftReleaseShape({
  release,
  assetNames,
  headCommit,
  version = VERSION,
}) {
  const tag = `v${version}`;
  const expectedPrerelease = /-beta\.\d+$/.test(version);
  if (!release?.draft) throw new Error(`Release ${tag} must still be a draft.`);
  if (Boolean(release.prerelease) !== expectedPrerelease) {
    throw new Error(`Release ${tag} has incorrect prerelease state.`);
  }
  if (
    headCommit &&
    !releaseTargetMatchesCommit(release.target_commitish, headCommit, {
      isPrerelease: expectedPrerelease,
      root,
    })
  ) {
    throw new Error(`Release ${tag} does not target HEAD ${headCommit}.`);
  }
  const required = requiredDraftAssetNames();
  const requiredSet = new Set(required);
  const duplicates = [];
  const present = new Set();
  for (const name of assetNames) {
    if (present.has(name) && !duplicates.includes(name)) {
      duplicates.push(name);
    }
    present.add(name);
  }
  if (duplicates.length > 0) {
    throw new Error(
      `Draft ${tag} contains duplicate assets: ${duplicates.join(", ")}.`,
    );
  }
  const missing = required.filter((name) => !present.has(name));
  if (missing.length > 0) {
    throw new Error(
      `Draft ${tag} is missing required assets: ${missing.join(", ")}.`,
    );
  }
  const unexpected = assetNames.filter((name) => !requiredSet.has(name));
  if (unexpected.length > 0) {
    throw new Error(
      `Draft ${tag} contains unexpected assets: ${unexpected.join(", ")}.`,
    );
  }
  return true;
}

function listReleases() {
  const releases = [];
  for (let page = 1; ; page += 1) {
    const batch = githubApi(
      "GET",
      `/repos/${REPO_OWNER}/${REPO_NAME}/releases?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  return releases;
}

function loadDraft() {
  const releases = listReleases();
  assertNoMisnamedVersionDrafts(releases, TAG);
  const matches = releases.filter((release) =>
    isExpectedRelease(release, TAG, VERSION),
  );
  const drafts = matches.filter((release) => release.draft);
  if (drafts.length !== 1) {
    throw new Error(
      `Expected one draft release ${TAG}; found ${drafts.length}.`,
    );
  }
  return assertExpectedRelease(drafts[0], TAG, VERSION, "Draft verification");
}

function currentHead() {
  return execSync("git rev-parse HEAD", {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function assertManifestReferences(
  manifest,
  name,
  assetNames,
  { repoOwner = REPO_OWNER, repoName = REPO_NAME, tag = TAG } = {},
) {
  if (manifest?.version !== VERSION) {
    throw new Error(
      `${name} reports version ${JSON.stringify(manifest?.version)}.`,
    );
  }
  const platforms = manifest?.platforms;
  if (!platforms || Object.keys(platforms).length === 0) {
    throw new Error(`${name} has no platform entries.`);
  }
  for (const [target, entry] of Object.entries(platforms)) {
    if (
      typeof entry?.url !== "string" ||
      typeof entry?.signature !== "string"
    ) {
      throw new Error(`${name} has invalid platform ${target}.`);
    }
    const url = new URL(entry.url);
    if (url.protocol !== "https:") {
      throw new Error(`${name} platform ${target} is not https: ${entry.url}`);
    }
    const fileName = decodeURIComponent(url.pathname.split("/").at(-1) || "");
    const expectedPrefix =
      `/` + `${repoOwner}/${repoName}/releases/download/${tag}/`;
    if (
      url.hostname.toLowerCase() !== "github.com" ||
      url.port !== "" ||
      url.username ||
      url.password ||
      url.hash ||
      !url.pathname.toLowerCase().startsWith(expectedPrefix.toLowerCase())
    ) {
      throw new Error(`${name} points outside this draft: ${entry.url}`);
    }
    if (
      !fileName ||
      fileName !== path.posix.basename(fileName) ||
      fileName !== path.win32.basename(fileName) ||
      path.posix.isAbsolute(fileName) ||
      path.win32.isAbsolute(fileName) ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName.includes(":") ||
      fileName === "." ||
      fileName === ".."
    ) {
      throw new Error(
        `${name} platform ${target} has an unsafe artifact filename: ${fileName}`,
      );
    }
    if (!assetNames.has(fileName)) {
      throw new Error(`${name} points outside this draft: ${entry.url}`);
    }
    if (!assetNames.has(`${fileName}.sig`)) {
      throw new Error(`${name} references ${fileName} without its .sig asset.`);
    }
  }
}

// Beta drafts run the same manifest-only checksum and platform/arch/tag/version
// binding as the post-publish feed sync, so a bad beta feed fails here instead
// of after PATCH publish. The caller must already have written the beta
// manifests into `directory`; this downloads their beta checksums.
export function assertDraftBetaManifestSet({
  assets,
  directory,
  repository = `${REPO_OWNER}/${REPO_NAME}`,
  download = downloadReleaseAsset,
}) {
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  for (const name of expectedBetaChecksumNames()) {
    const asset = byName.get(name);
    if (!asset) {
      throw new Error(`Draft ${TAG} is missing beta checksum ${name}.`);
    }
    download(repository, asset.id, path.join(directory, name));
  }
  return assertBetaManifestSetBinding(
    expectedBetaManifestNames(),
    directory,
    new Set(byName.keys()),
  );
}

async function verifyUpdaterArtifacts(release, assets, manifests) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "s3-sidekick-draft-"));
  try {
    const byName = new Map(assets.map((asset) => [asset.name, asset]));
    const records = new Map();
    for (const { manifest, name: manifestName } of manifests) {
      for (const [target, entry] of Object.entries(manifest.platforms || {})) {
        const parsed = new URL(entry.url);
        const artifactName = decodeURIComponent(
          parsed.pathname.split("/").filter(Boolean).at(-1) || "",
        );
        const previous = records.get(artifactName);
        if (previous && previous.signature !== entry.signature) {
          throw new Error(
            `${manifestName} platform ${target} disagrees on the updater signature for ${artifactName}.`,
          );
        }
        records.set(artifactName, { signature: entry.signature });
      }
    }
    if (records.size === 0) {
      throw new Error("Draft manifests reference no updater artifacts.");
    }
    for (const [name, record] of records) {
      const artifact = byName.get(name);
      const signature = byName.get(`${name}.sig`);
      if (!artifact || !signature)
        throw new Error(`Missing updater asset ${name}.`);
      const artifactPath = path.join(temp, name);
      const signaturePath = `${artifactPath}.sig`;
      downloadReleaseAsset(
        `${REPO_OWNER}/${REPO_NAME}`,
        artifact.id,
        artifactPath,
      );
      verifyDownloadedArtifactSignature(name, artifactPath);
      downloadReleaseAsset(
        `${REPO_OWNER}/${REPO_NAME}`,
        signature.id,
        signaturePath,
      );
      const manifestSignaturePath = `${artifactPath}.manifest.sig`;
      fs.writeFileSync(manifestSignaturePath, `${record.signature}\n`);
      if (
        normalizeUpdaterSignature(signaturePath) !==
        normalizeUpdaterSignature(manifestSignaturePath)
      ) {
        throw new Error(
          `Draft asset ${name}.sig does not match updater signature in its manifest.`,
        );
      }
      verifyUpdaterSignature(artifactPath, signaturePath, VERSION);
    }
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
  return release;
}

export function receiptPathFromArgs(argv = process.argv.slice(2)) {
  const inline = argv.find((arg) => arg.startsWith("--receipt="));
  if (inline) return inline.slice("--receipt=".length);
  const index = argv.indexOf("--receipt");
  return index >= 0 ? argv[index + 1] || "" : "";
}

function writeVerificationReceipt(receiptPath, release, assets, fingerprint) {
  if (!receiptPath) return;
  const absolute = path.resolve(receiptPath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(
    absolute,
    `${JSON.stringify(
      {
        suite: "release-draft-verification",
        version: VERSION,
        tag: TAG,
        verifiedAt: Date.now(),
        fingerprint,
        release: {
          id: release.id,
          name: release.name,
          tag_name: release.tag_name,
          target_commitish: release.target_commitish,
          draft: Boolean(release.draft),
          prerelease: Boolean(release.prerelease),
        },
        assets: assets
          .map((asset) => ({
            id: asset.id,
            name: asset.name,
            size: asset.size,
            digest: asset.digest ?? null,
          }))
          .sort((left, right) => String(left.name).localeCompare(right.name)),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
}

async function main() {
  assertProductionSignatureEnvironment(process.env);
  assertNoSignatureSkips(process.env);
  assertStableReleaseOverridesAllowed(process.env, VERSION);
  assertGitHubCliAuthenticated();
  const release = loadDraft();
  const assets = [];
  for (let page = 1; ; page += 1) {
    const batch = githubApi(
      "GET",
      `/repos/${REPO_OWNER}/${REPO_NAME}/releases/${release.id}/assets?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    assets.push(...batch);
    if (batch.length < 100) break;
  }
  const assetNames = new Set(assets.map((asset) => asset.name));
  assertDraftReleaseShape({
    assetNames: [...assetNames],
    headCommit: currentHead(),
    release,
  });
  const integrity = verifyReleaseAssetIntegrity({
    assets,
    repository: `${REPO_OWNER}/${REPO_NAME}`,
    requiredNames: requiredDraftAssetNames(),
    verifyArtifact: verifyDownloadedArtifactSignature,
  });
  const manifests = [];
  const manifestDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "s3-sidekick-manifest-"),
  );
  try {
    for (const asset of assets.filter((item) =>
      /^latest-[a-z0-9_-]+\.json$/i.test(item.name),
    )) {
      const manifestPath = path.join(manifestDirectory, asset.name);
      downloadReleaseAsset(
        `${REPO_OWNER}/${REPO_NAME}`,
        asset.id,
        manifestPath,
      );
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      assertManifestReferences(manifest, asset.name, assetNames);
      manifests.push({ manifest, name: asset.name });
    }
    if (IS_BETA_VERSION) {
      assertDraftBetaManifestSet({
        assets,
        directory: manifestDirectory,
      });
    }
  } finally {
    fs.rmSync(manifestDirectory, { force: true, recursive: true });
  }
  await verifyUpdaterArtifacts(release, assets, manifests);
  writeVerificationReceipt(
    receiptPathFromArgs(),
    release,
    assets,
    integrity.fingerprint,
  );
  console.log(`verify-draft: ok (${TAG}, ${assets.length} assets).`);
}

export { writeVerificationReceipt };

if (isDirectExecution(import.meta.url)) {
  main().catch((error) => {
    console.error(
      `verify-draft: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
