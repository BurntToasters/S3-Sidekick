#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { isDirectExecution } from "./direct-execution.js";
import { verifyReleaseSession } from "./release-session.js";
import githubCli from "./github-cli.cjs";

const {
  assertGitHubCliAuthenticated,
  deleteReleaseAssetById,
  downloadReleaseAsset,
  githubApi,
  uploadReleaseAssetById,
} = githubCli;
const require = createRequire(import.meta.url);
const { signDetachedFile } = require("./release-integrity.cjs");
const {
  assertProductionSignatureEnvironment,
} = require("./release-signature-gate.cjs");
const {
  approvedFingerprint,
  sha256: sha256FileDigest,
  verifyGpgSignature,
} = require("./release-asset-verification.cjs");
const {
  assertStableReleaseOverridesAllowed,
  isExplicitTruthy,
  isStableReleaseVersion,
} = require("./release-policy.cjs");
const {
  assertExpectedRelease,
  assertNoMisnamedVersionDrafts,
  isExpectedRelease,
} = require("./release-draft-metadata.cjs");
const { assertReleaseTargetsHead } = require("./release-draft-target.cjs");

const root = fileURLToPath(new URL("..", import.meta.url));
const releaseDir = path.join(root, "release");
const pkg = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);
const tauriConfig = JSON.parse(
  fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"),
);
const VERSION = pkg.version;
const TAG = `v${VERSION}`;
const NUMERIC_VERSION = "(?:0|[1-9]\\d*)";
const BETA_VERSION = new RegExp(
  `^${NUMERIC_VERSION}\\.${NUMERIC_VERSION}\\.${NUMERIC_VERSION}-beta\\.${NUMERIC_VERSION}$`,
);
const STABLE_VERSION = new RegExp(
  `^${NUMERIC_VERSION}\\.${NUMERIC_VERSION}\\.${NUMERIC_VERSION}$`,
);
if (!BETA_VERSION.test(VERSION) && !STABLE_VERSION.test(VERSION)) {
  throw new Error(
    `Unsupported release version '${VERSION}'; S3-Sidekick releases use beta or stable versions only.`,
  );
}
const IS_PRERELEASE = BETA_VERSION.test(VERSION);
const EXPECTED_TAG = (process.env.EXPECTED_TAG || "").trim();
const REPO_OWNER = process.env.GH_REPO_OWNER || "BurntToasters";
const REPO_NAME = process.env.GH_REPO_NAME || "S3-Sidekick";
const REPOSITORY = `${REPO_OWNER}/${REPO_NAME}`;
const RELEASE_NOTES = process.env.RELEASE_NOTES || "";
const RELEASE_PUB_DATE =
  process.env.RELEASE_PUB_DATE || new Date().toISOString();
const UPDATER_PUBLIC_KEY = tauriConfig.plugins?.updater?.pubkey;
const TAG_DOWNLOAD_BASE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/${encodeURIComponent(TAG)}`;
const RELEASE_BASE_URL = (
  process.env.RELEASE_DOWNLOAD_BASE_URL || TAG_DOWNLOAD_BASE_URL
).replace(/\/+$/, "");
const ALLOW_ASSET_REPLACE = isExplicitTruthy(process.env.ALLOW_ASSET_REPLACE);
const ENFORCE_LINUX_X64_PACKAGE_SET =
  isStableReleaseVersion(VERSION) ||
  !/^(0|false|no|off)$/i.test(
    String(process.env.ENFORCE_LINUX_X64_PACKAGE_SET || "").trim(),
  );
const BETA_SYNC_LOCK_NAME = "s3-sidekick-beta-manifest-sync-lock";
const BETA_SYNC_LOCK_RETRIES = 30;
const ARTIFACT_RULES = [
  /\.(?:exe|msi|dmg|flatpak)$/i,
  /\.(?:appimage|app\.tar\.gz|zip)$/i,
];
const SIGN_RULES = ARTIFACT_RULES;
const MANIFEST_PATTERN = /^latest-[a-z0-9_-]+\.json$/i;
const CHECKSUM_PATTERN = /^SHA256SUMS-[a-z0-9_-]+\.txt$/i;
const BETA_MANIFEST_TARGETS = [
  "windows-beta-x86_64",
  "windows-beta-aarch64",
  "darwin-beta-x86_64",
  "darwin-beta-aarch64",
  "linux-beta-x86_64",
];

function expectedBetaManifestNames() {
  return BETA_MANIFEST_TARGETS.map((target) => `latest-${target}.json`);
}

function expectedBetaChecksumNames() {
  return expectedBetaManifestNames().map((name) => {
    const target = name.slice("latest-".length, -".json".length);
    return `SHA256SUMS-${target}.txt`;
  });
}

function betaSyncAssetNames() {
  return BETA_MANIFEST_TARGETS.flatMap((target) => {
    const manifest = `latest-${target}.json`;
    const checksum = `SHA256SUMS-${target}.txt`;
    return [manifest, `${manifest}.asc`, checksum, `${checksum}.asc`];
  });
}

function currentCommit() {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!/^[0-9a-f]{40}$/i.test(commit)) {
    throw new Error("Could not resolve an exact release commit from git HEAD.");
  }
  return commit;
}

function assertReleaseTargetsCommit(
  release,
  commit,
  env = process.env,
  log = console,
) {
  return assertReleaseTargetsHead(release, commit, {
    action: "uploading assets",
    env,
    isPrerelease: IS_PRERELEASE,
    log,
    root,
    tag: TAG,
  });
}

function isArtifact(name) {
  return ARTIFACT_RULES.some((pattern) => pattern.test(name));
}

function isSignable(name) {
  return SIGN_RULES.some((pattern) => pattern.test(name));
}

function releaseArtifactSearchDirs(
  targetRoot = path.join(root, "src-tauri", "target"),
) {
  const dirs = [
    path.join(targetRoot, "release", "bundle"),
    path.join(root, "dist"),
  ];
  try {
    for (const entry of fs.readdirSync(targetRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      dirs.push(path.join(targetRoot, entry.name, "release", "bundle"));
    }
  } catch {
    // Missing target/ is fine before the first host build.
  }
  return dirs;
}

function walk(directory, result = []) {
  if (!fs.existsSync(directory)) return result;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(fullPath, result);
    else if (entry.isFile() && isArtifact(entry.name)) result.push(fullPath);
  }
  return result;
}

function artifactMatchesVersion(name, releaseVersion = VERSION) {
  const versions = name.match(
    /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/g,
  );
  return !versions || versions.some((value) => value === releaseVersion);
}

function inferArch(name) {
  if (/(?:^|[-_.])(aarch64|arm64)(?:[-_.]|$)/i.test(name)) return "aarch64";
  if (/(?:^|[-_.])(x86_64|amd64|x64)(?:[-_.]|$)/i.test(name)) return "x86_64";
  return null;
}

function resolveUpdaterTargets(name) {
  if (/\.app\.tar\.gz$/i.test(name)) {
    return ["x86_64", "aarch64"].map((arch) => ({
      arch,
      installer: "app",
      os: "darwin",
    }));
  }
  const arch = inferArch(name);
  if (!arch) return [];
  if (/\.exe$/i.test(name)) return [{ arch, installer: "nsis", os: "windows" }];
  if (/\.appimage$/i.test(name)) {
    return [{ arch, installer: "appimage", os: "linux" }];
  }
  return [];
}

function cleanArtifactName(name) {
  if (/\.app\.tar\.gz$/i.test(name)) return "S3-Sidekick-macOS.app.tar.gz";
  if (/\.dmg$/i.test(name)) return "S3-Sidekick-macOS.dmg";
  if (/^S3(?:[ ._-])Sidekick\.zip$/i.test(name)) {
    return "S3-Sidekick-macOS.zip";
  }
  if (/x64-setup\.exe$/i.test(name)) return "S3-Sidekick-Windows-x64.exe";
  if (/arm64-setup\.exe$/i.test(name)) return "S3-Sidekick-Windows-arm64.exe";
  if (/_x64_en-US\.msi$/i.test(name)) return "S3-Sidekick-Windows-x64.msi";
  if (/_arm64_en-US\.msi$/i.test(name)) return "S3-Sidekick-Windows-arm64.msi";
  if (/amd64\.AppImage$/i.test(name)) return "S3-Sidekick-Linux-x64.AppImage";
  if (/aarch64\.AppImage$/i.test(name))
    return "S3-Sidekick-Linux-arm64.AppImage";
  return name;
}

function assertLinuxX64PackageSet(
  byName,
  { enforce = ENFORCE_LINUX_X64_PACKAGE_SET } = {},
) {
  if (!enforce) return;
  const names = [...byName.keys()].filter((name) => !name.endsWith(".sig"));
  if (!names.some((name) => /^S3-Sidekick-Linux-x64\./i.test(name))) return;
  const required = [
    "S3-Sidekick-Linux-x64.AppImage",
    "S3-Sidekick-Linux-x64.flatpak",
  ];
  const missing = required.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(
      `Incomplete Linux x86_64 bundle set: missing ${missing.join(", ")} artifact(s).`,
    );
  }
}

function readBuildSession() {
  try {
    return verifyReleaseSession(root);
  } catch (error) {
    throw new Error(
      `Release build session is missing or invalid. Run npm run release:prepare before building: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function wasBuiltInSession(filePath, session) {
  try {
    return fs.statSync(filePath).mtimeMs >= session.startedAt - 2000;
  } catch {
    return false;
  }
}

function clearStaging() {
  fs.mkdirSync(releaseDir, { recursive: true });
  for (const name of fs.readdirSync(releaseDir)) {
    if (
      isArtifact(name) ||
      name.endsWith(".asc") ||
      name.endsWith(".sig") ||
      MANIFEST_PATTERN.test(name) ||
      CHECKSUM_PATTERN.test(name)
    ) {
      fs.rmSync(path.join(releaseDir, name), { force: true });
    }
  }
}

function updaterSignatureText(filePath) {
  return fs.readFileSync(filePath, "utf8").trim();
}

function normalizeUpdaterSignature(filePath) {
  const value = updaterSignatureText(filePath);
  if (!value) throw new Error(`Updater signature is empty: ${filePath}`);
  try {
    const decoded = Buffer.from(value, "base64").toString("utf8");
    if (decoded.includes("untrusted comment:")) return value;
  } catch {
    // Treat non-base64 input as raw Minisign text.
  }
  return value.includes("untrusted comment:")
    ? Buffer.from(value, "utf8").toString("base64")
    : value;
}

function decodeSignature(value, label) {
  const decoded = Buffer.from(String(value).replace(/\s/g, ""), "base64");
  if (!decoded.length) throw new Error(`Malformed ${label}.`);
  return decoded;
}

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
const TRUSTED_VERSION_FIELD = "version:";

// Semver precedence key: a leading "v" is ignored and build metadata does not
// affect precedence. Returns null for anything that is not a semver version.
function semverPrecedenceKey(value) {
  const text = String(value ?? "")
    .trim()
    .replace(/^v/, "");
  return SEMVER_PATTERN.test(text) ? text.split("+")[0] : null;
}

// The updater plugin (requireSignedVersion) rejects an update whose Minisign
// trusted comment does not carry the manifest version, so release gates must
// require the same signed `version:<v>` field and fail closed on anything else.
function assertUpdaterTrustedCommentVersion(trustedComment, expectedVersion) {
  const expected = semverPrecedenceKey(expectedVersion);
  if (!expected) {
    throw new Error(
      `Expected release version is missing or malformed: ${JSON.stringify(expectedVersion ?? "")}.`,
    );
  }
  const versions = String(trustedComment)
    .split("\t")
    .filter((field) => field.startsWith(TRUSTED_VERSION_FIELD))
    .map((field) => field.slice(TRUSTED_VERSION_FIELD.length));
  if (versions.length === 0) {
    throw new Error(
      "Updater trusted comment has no version:<version> field; requireSignedVersion would reject it.",
    );
  }
  if (versions.length > 1) {
    throw new Error("Updater trusted comment has multiple version fields.");
  }
  const signed = semverPrecedenceKey(versions[0]);
  if (!signed) {
    throw new Error(
      `Updater trusted comment has a malformed version: ${JSON.stringify(versions[0])}.`,
    );
  }
  if (signed !== expected) {
    throw new Error(
      `Updater trusted comment version ${versions[0]} does not match release ${expectedVersion}.`,
    );
  }
  return true;
}

function verifyUpdaterSignature(filePath, signaturePath, expectedVersion) {
  const encodedSignature = normalizeUpdaterSignature(signaturePath);
  if (!UPDATER_PUBLIC_KEY) {
    throw new Error("Updater public key is missing from tauri.conf.json.");
  }
  const signatureText = decodeSignature(
    encodedSignature,
    `updater signature ${path.basename(signaturePath)}`,
  ).toString("utf8");
  const signatureLines = signatureText.trim().split(/\r?\n/);
  if (
    signatureLines.length < 4 ||
    !signatureLines[0].startsWith("untrusted comment: ") ||
    !signatureLines[2].startsWith("trusted comment: ")
  ) {
    throw new Error(
      `Malformed updater signature: ${path.basename(signaturePath)}`,
    );
  }
  const signed = decodeSignature(signatureLines[1], "updater signature");
  const global = decodeSignature(signatureLines[3], "updater global signature");
  if (
    signed.length !== 74 ||
    global.length !== 64 ||
    signed.subarray(0, 2).toString() !== "ED"
  ) {
    throw new Error(
      `Unsupported updater signature: ${path.basename(signaturePath)}`,
    );
  }
  const publicText = decodeSignature(
    UPDATER_PUBLIC_KEY,
    "updater public key",
  ).toString("utf8");
  const publicLines = publicText.trim().split(/\r?\n/);
  const publicBytes = decodeSignature(publicLines[1], "updater public key");
  if (
    publicBytes.length !== 42 ||
    publicBytes.subarray(0, 2).toString() !== "Ed"
  ) {
    throw new Error("Malformed updater public key.");
  }
  if (
    !crypto.timingSafeEqual(signed.subarray(2, 10), publicBytes.subarray(2, 10))
  ) {
    throw new Error(`Updater key mismatch: ${path.basename(filePath)}`);
  }
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      publicBytes.subarray(10, 42),
    ]),
    format: "der",
    type: "spki",
  });
  const digest = crypto
    .createHash("blake2b512")
    .update(fs.readFileSync(filePath))
    .digest();
  if (!crypto.verify(null, digest, publicKey, signed.subarray(10))) {
    throw new Error(
      `Updater signature verification failed: ${path.basename(filePath)}`,
    );
  }
  const trustedComment = signatureLines[2].slice("trusted comment: ".length);
  const trusted = Buffer.concat([
    signed.subarray(10),
    Buffer.from(trustedComment),
  ]);
  if (!crypto.verify(null, trusted, publicKey, global)) {
    throw new Error(
      `Updater trusted-comment verification failed: ${path.basename(filePath)}`,
    );
  }
  // Checked only after the global signature proves the comment is authentic.
  try {
    assertUpdaterTrustedCommentVersion(trustedComment, expectedVersion);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)} (${path.basename(filePath)})`,
    );
  }
  return true;
}

function releaseAssetUrl(name, baseUrl = RELEASE_BASE_URL) {
  return `${baseUrl}/${encodeURIComponent(name)}`;
}

function validateGeneratedManifests(generated) {
  const validation = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "validate-updater-manifest.js"), ...generated],
    { cwd: root, encoding: "utf8" },
  );
  if (validation.error) throw validation.error;
  if (validation.status !== 0) {
    throw new Error(
      `Generated updater manifest validation failed: ${validation.stderr || validation.stdout}`,
    );
  }
}

function generateUpdaterManifests(files, outputDirectory = releaseDir) {
  const byName = new Map(
    files.map((filePath) => [path.basename(filePath), filePath]),
  );
  const signatures = new Map(
    files
      .filter((filePath) => path.basename(filePath).endsWith(".sig"))
      .map((filePath) => [path.basename(filePath).slice(0, -4), filePath]),
  );
  const channels = [
    { baseUrl: RELEASE_BASE_URL, suffix: "" },
    { baseUrl: RELEASE_BASE_URL, suffix: "-beta" },
  ];
  const manifests = new Map();
  for (const [name, filePath] of byName) {
    if (name.endsWith(".sig")) continue;
    const targets = resolveUpdaterTargets(name);
    if (targets.length === 0) continue;
    const signaturePath = signatures.get(name);
    if (!signaturePath)
      throw new Error(`Missing updater signature: ${name}.sig`);
    verifyUpdaterSignature(filePath, signaturePath, VERSION);
    for (const channel of channels) {
      for (const target of targets) {
        const targetName = `${target.os}${channel.suffix}`;
        const manifestName = `latest-${targetName}-${target.arch}.json`;
        const manifest = manifests.get(manifestName) || {
          notes: RELEASE_NOTES,
          platforms: {},
          pub_date: RELEASE_PUB_DATE,
          version: VERSION,
        };
        const installerKey = `${targetName}-${target.arch}-${target.installer}`;
        const fallbackKey = `${targetName}-${target.arch}`;
        const entry = {
          signature: normalizeUpdaterSignature(signaturePath),
          url: releaseAssetUrl(name, channel.baseUrl),
        };
        manifest.platforms[installerKey] = entry;
        if (!manifest.platforms[fallbackKey])
          manifest.platforms[fallbackKey] = entry;
        if (
          channel.suffix === "-beta" &&
          target.installer ===
            { darwin: "app", windows: "nsis", linux: "appimage" }[target.os]
        ) {
          manifest.platforms[targetName] = entry;
        }
        manifests.set(manifestName, manifest);
      }
    }
  }
  const output = [];
  for (const [name, manifest] of [...manifests.entries()].sort()) {
    const filePath = path.join(outputDirectory, name);
    fs.writeFileSync(filePath, `${JSON.stringify(manifest, null, 2)}\n`);
    output.push(filePath);
  }
  if (output.length > 0) validateGeneratedManifests(output);
  return output;
}

function targetKeysForArtifact(name) {
  const manifest = name.match(/^latest-([a-z0-9_-]+)\.json$/i);
  if (manifest) return [manifest[1].toLowerCase()];
  // Installers, updater payloads, and their .sig files belong only to the
  // normal platform checksum files. Those sums already cover every stable
  // payload, so a beta checksum can never replace stable payload hashes when
  // it is copied to the latest stable feed.
  const baseName = name.endsWith(".sig") ? name.slice(0, -4) : name;
  const targets = resolveUpdaterTargets(baseName);
  if (targets.length > 0) {
    return targets.map((target) => `${target.os}-${target.arch}`);
  }
  const arch = inferArch(baseName);
  if (/^S3-Sidekick-Linux-(?:x64|arm64)\.flatpak$/i.test(baseName)) {
    return [`linux-${arch}`];
  }
  if (/^S3-Sidekick-Windows-(?:x64|arm64)\.msi$/i.test(baseName)) {
    return [`windows-${arch}`];
  }
  if (/^S3-Sidekick-macOS\.(?:dmg|zip)$/i.test(baseName)) {
    return ["darwin-x86_64", "darwin-aarch64"];
  }
  return ["generic"];
}

function sha256(filePath) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
}

function generateChecksums(files, outputDirectory = releaseDir) {
  const buckets = new Map();
  for (const filePath of files) {
    const name = path.basename(filePath);
    if (name.endsWith(".asc") || CHECKSUM_PATTERN.test(name)) continue;
    for (const key of targetKeysForArtifact(name)) {
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(filePath);
    }
  }
  return [...buckets.entries()].sort().map(([key, values]) => {
    const filePath = path.join(outputDirectory, `SHA256SUMS-${key}.txt`);
    const lines = [...new Set(values)]
      .sort((left, right) =>
        path.basename(left).localeCompare(path.basename(right)),
      )
      .map((value) => `${sha256(value)}  ${path.basename(value)}`);
    fs.writeFileSync(filePath, `${lines.join("\n")}\n`);
    return filePath;
  });
}

function signFile(filePath) {
  const signaturePath = `${filePath}.asc`;
  signDetachedFile(filePath, signaturePath, { environment: process.env });
  return signaturePath;
}

function signFiles(files) {
  return files
    .filter((filePath) => {
      const name = path.basename(filePath);
      return (
        isSignable(name) ||
        MANIFEST_PATTERN.test(name) ||
        CHECKSUM_PATTERN.test(name)
      );
    })
    .map(signFile);
}

function listGithubPages(endpoint) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = githubApi(
      "GET",
      `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

function listReleaseAssets(releaseId) {
  return listGithubPages(
    `/repos/${REPO_OWNER}/${REPO_NAME}/releases/${releaseId}/assets`,
  );
}

function listReleases() {
  return listGithubPages(`/repos/${REPO_OWNER}/${REPO_NAME}/releases`);
}

function findDraft() {
  const commit = currentCommit();
  let tagged;
  try {
    tagged = githubApi(
      "GET",
      `/repos/${REPO_OWNER}/${REPO_NAME}/releases/tags/${TAG}`,
    );
  } catch (error) {
    if (error?.statusCode !== 404) throw error;
  }
  if (tagged) {
    return assertReleaseTargetsCommit(
      assertExpectedRelease(tagged, TAG, VERSION, "Signing release"),
      commit,
    );
  }
  const releases = listReleases();
  assertNoMisnamedVersionDrafts(releases, TAG, VERSION);
  const drafts = releases.filter(
    (release) => release?.draft && isExpectedRelease(release, TAG, VERSION),
  );
  if (drafts.length !== 1) {
    throw new Error(
      `Expected one draft release ${TAG}; found ${drafts.length}. No GitHub release exists for ${TAG}. Create the draft with npm run release:draft on Windows first; Mac/Linux wait for that draft.`,
    );
  }
  return assertReleaseTargetsCommit(
    assertExpectedRelease(drafts[0], TAG, VERSION, "Signing release"),
    commit,
  );
}

function isGitHubConflict(error) {
  if (error?.statusCode === 422) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\((?:HTTP )?422\)|"status"\s*:\s*"?422"?/.test(message);
}

function isRetryableUploadError(error) {
  if (isGitHubConflict(error)) return false;
  return [408, 409, 425, 429, 500, 502, 503, 504].includes(
    Number(error?.statusCode),
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function uploadAssetOnce(release, filePath) {
  const uploaded = uploadReleaseAssetById(REPOSITORY, release.id, filePath);
  if (!uploaded || typeof uploaded.id !== "number") {
    throw new Error(
      `Upload ${path.basename(filePath)} succeeded but GitHub returned no asset id.`,
    );
  }
  return uploaded;
}

async function uploadAsset(release, filePath) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await uploadAssetOnce(release, filePath);
    } catch (error) {
      lastError = error;
      if (
        isGitHubConflict(error) ||
        attempt === 3 ||
        !isRetryableUploadError(error)
      ) {
        throw error;
      }
      await sleep(attempt * 1000);
    }
  }
  throw lastError;
}

async function uploadAssetWithReplace(release, filePath) {
  try {
    await uploadAsset(release, filePath);
  } catch (error) {
    if (!isGitHubConflict(error)) throw error;
    const name = path.basename(filePath);
    const existing = listReleaseAssets(release.id).find(
      (asset) => asset?.name === name && typeof asset.id === "number",
    );
    if (!existing) throw error;
    const remoteDigest = String(existing.digest || "").replace(/^sha256:/, "");
    if (remoteDigest && remoteDigest === sha256(filePath)) return;
    if (!release.draft && !ALLOW_ASSET_REPLACE) {
      throw new Error(
        `Refusing to replace existing asset "${name}" on published release ${TAG}. Set ALLOW_ASSET_REPLACE=true to override.`,
      );
    }
    deleteReleaseAssetById(REPOSITORY, existing.id);
    await uploadAsset(release, filePath);
  }
}

function collectArtifacts() {
  const session = readBuildSession();
  const discovered = releaseArtifactSearchDirs()
    .flatMap((directory) => walk(directory))
    .filter(
      (filePath) =>
        artifactMatchesVersion(path.basename(filePath)) &&
        wasBuiltInSession(filePath, session),
    );
  if (discovered.length === 0) {
    throw new Error("No current release artifacts found.");
  }
  clearStaging();
  const selected = new Map();
  for (const source of discovered) {
    const name = cleanArtifactName(path.basename(source));
    const existing = selected.get(name);
    if (
      !existing ||
      fs.statSync(source).mtimeMs > fs.statSync(existing).mtimeMs
    ) {
      selected.set(name, source);
    }
  }
  assertLinuxX64PackageSet(selected);
  const artifacts = [];
  const updaterSignatures = [];
  for (const [name, source] of selected) {
    const destination = path.join(releaseDir, name);
    fs.copyFileSync(source, destination);
    artifacts.push(destination);
    const sourceSignature = `${source}.sig`;
    if (fs.existsSync(sourceSignature)) {
      const destinationSignature = `${destination}.sig`;
      fs.copyFileSync(sourceSignature, destinationSignature);
      updaterSignatures.push(destinationSignature);
    }
  }
  const manifests = generateUpdaterManifests([
    ...artifacts,
    ...updaterSignatures,
  ]);
  return [...artifacts, ...updaterSignatures, ...manifests];
}

async function removeAssetBestEffort(asset, label) {
  if (!asset || typeof asset.id !== "number") return;
  try {
    deleteReleaseAssetById(REPOSITORY, asset.id);
  } catch (error) {
    console.warn(
      `  ! could not remove ${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function isTransactionalStagingAssetName(name) {
  return /^(?:default\.)?s3-sidekick-(?:pending|previous|rollback)-/i.test(
    name,
  );
}

async function findBetaManifestSyncLock(releaseId) {
  return (
    listReleaseAssets(releaseId).find(
      (asset) => asset?.name === BETA_SYNC_LOCK_NAME,
    ) ?? null
  );
}

async function assertOwnsBetaManifestSyncLock(
  release,
  acquired,
  find = findBetaManifestSyncLock,
) {
  if (!acquired || typeof acquired.id !== "number") {
    throw new Error("Beta-manifest synchronization lock was not acquired.");
  }
  const current = await find(release.id);
  if (!current || current.id !== acquired.id) {
    throw new Error(
      "Lost the beta-manifest synchronization lock before mutating live feeds.",
    );
  }
}

async function replaceReleaseAssetsTransactionally(
  release,
  files,
  { assertStillHeld = null } = {},
) {
  if (files.length === 0) return;
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "s3-sidekick-release-replace-"),
  );
  const token = crypto.randomBytes(8).toString("hex");
  const staged = [];
  const swapped = [];
  try {
    const assets = listReleaseAssets(release.id);
    for (const filePath of files) {
      const name = path.basename(filePath);
      const existing = assets.find((asset) => asset?.name === name);
      const stagedName = `s3-sidekick-pending-${token}-${name}`;
      const stagedPath = path.join(temporaryDirectory, stagedName);
      fs.copyFileSync(filePath, stagedPath);
      const uploaded = await uploadAsset(release, stagedPath);
      staged.push({
        name,
        existing: existing && typeof existing.id === "number" ? existing : null,
        uploaded,
        backupName: `s3-sidekick-previous-${token}-${name}`,
        previousRenamed: false,
      });
    }
    if (typeof assertStillHeld === "function") {
      await assertStillHeld();
    }
    for (const item of staged) {
      if (item.existing) {
        githubApi(
          "PATCH",
          `/repos/${REPO_OWNER}/${REPO_NAME}/releases/assets/${item.existing.id}`,
          { name: item.backupName },
        );
        item.previousRenamed = true;
      }
      try {
        githubApi(
          "PATCH",
          `/repos/${REPO_OWNER}/${REPO_NAME}/releases/assets/${item.uploaded.id}`,
          { name: item.name },
        );
      } catch (error) {
        if (item.existing) {
          githubApi(
            "PATCH",
            `/repos/${REPO_OWNER}/${REPO_NAME}/releases/assets/${item.existing.id}`,
            { name: item.name },
          );
          item.previousRenamed = false;
        }
        throw error;
      }
      swapped.push(item);
    }
    for (const item of staged) {
      if (!item.existing) continue;
      try {
        githubApi(
          "DELETE",
          `/repos/${REPO_OWNER}/${REPO_NAME}/releases/assets/${item.existing.id}`,
        );
      } catch (error) {
        console.warn(
          `  ! could not remove previous feed asset ${item.backupName}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const item of swapped.reverse()) {
      try {
        if (item.existing) {
          githubApi(
            "PATCH",
            `/repos/${REPO_OWNER}/${REPO_NAME}/releases/assets/${item.uploaded.id}`,
            { name: `s3-sidekick-rollback-${token}-${item.name}` },
          );
          try {
            githubApi(
              "PATCH",
              `/repos/${REPO_OWNER}/${REPO_NAME}/releases/assets/${item.existing.id}`,
              { name: item.name },
            );
          } catch (restoreError) {
            githubApi(
              "PATCH",
              `/repos/${REPO_OWNER}/${REPO_NAME}/releases/assets/${item.uploaded.id}`,
              { name: item.name },
            );
            throw restoreError;
          }
          item.previousRenamed = false;
        }
        githubApi(
          "DELETE",
          `/repos/${REPO_OWNER}/${REPO_NAME}/releases/assets/${item.uploaded.id}`,
        );
      } catch (rollbackError) {
        rollbackErrors.push(
          `${item.name}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
    }
    const swappedIds = new Set(swapped.map((item) => item.uploaded.id));
    for (const item of staged) {
      if (swappedIds.has(item.uploaded.id)) continue;
      try {
        if (item.existing && item.previousRenamed) {
          githubApi(
            "PATCH",
            `/repos/${REPO_OWNER}/${REPO_NAME}/releases/assets/${item.existing.id}`,
            { name: item.name },
          );
          item.previousRenamed = false;
        }
        githubApi(
          "DELETE",
          `/repos/${REPO_OWNER}/${REPO_NAME}/releases/assets/${item.uploaded.id}`,
        );
      } catch (cleanupError) {
        rollbackErrors.push(
          `${item.name} staged cleanup: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
      }
    }
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}${
        rollbackErrors.length
          ? `; live-feed rollback failed: ${rollbackErrors.join("; ")}`
          : ""
      }`,
    );
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

const betaManifestSyncLockIo = {
  find: findBetaManifestSyncLock,
  remove: (asset) => deleteReleaseAssetById(REPOSITORY, asset.id),
  upload: uploadAsset,
};

// Cleanup runs after the sync has already succeeded or failed. Its lookup or
// delete can fail on its own, so it throws a manual-cleanup error for the caller
// to log or surface, and it deletes only the lock this run acquired.
async function releaseBetaManifestSyncLock(
  release,
  acquired,
  io = betaManifestSyncLockIo,
) {
  if (!acquired || typeof acquired.id !== "number") return;
  const manualCleanup = (detail) =>
    new Error(
      `Could not clean up beta-manifest sync lock asset "${BETA_SYNC_LOCK_NAME}" on the latest stable release (${detail}). Confirm no release signer is still running, then manually delete that GitHub release asset before retrying.`,
    );
  let current;
  try {
    current = await io.find(release.id);
  } catch (error) {
    throw manualCleanup(
      `lookup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (current?.id !== acquired.id) return;
  try {
    await io.remove(acquired);
  } catch (error) {
    throw manualCleanup(
      `delete failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function withBetaManifestSyncLock(
  release,
  operation,
  io = betaManifestSyncLockIo,
) {
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "s3-sidekick-beta-sync-lock-"),
  );
  const lockToken = crypto.randomBytes(16).toString("hex");
  const lockPath = path.join(temporaryDirectory, BETA_SYNC_LOCK_NAME);
  fs.writeFileSync(
    lockPath,
    `${JSON.stringify({
      tag: TAG,
      pid: process.pid,
      token: lockToken,
      createdAt: new Date(),
    })}\n`,
  );

  let acquired = null;
  try {
    let outcome;
    try {
      for (let attempt = 1; attempt <= BETA_SYNC_LOCK_RETRIES; attempt += 1) {
        try {
          acquired = await io.upload(release, lockPath);
          break;
        } catch (error) {
          if (!isGitHubConflict(error)) throw error;
          if (attempt === BETA_SYNC_LOCK_RETRIES) {
            // The timeout is the error to report; a failed lookup must not replace it.
            let lock = null;
            try {
              lock = await io.find(release.id);
            } catch {
              lock = null;
            }
            const createdAt = lock?.created_at
              ? ` (created ${lock.created_at})`
              : "";
            throw new Error(
              `Timed out waiting for another release VM to finish beta-manifest synchronization${createdAt}. If no release signer is still running, manually delete the GitHub release asset named "${BETA_SYNC_LOCK_NAME}" from the latest stable release, then retry. Never remove the lock while another signer is active.`,
            );
          }
          await sleep(2000);
        }
      }
      if (!acquired) {
        throw new Error(
          "Could not acquire the beta-manifest synchronization lock.",
        );
      }
      await assertOwnsBetaManifestSyncLock(release, acquired, io.find);
      outcome = await operation({
        assertStillHeld: () =>
          assertOwnsBetaManifestSyncLock(release, acquired, io.find),
      });
    } catch (error) {
      // The sync failure is the one to report. A cleanup failure is logged so it
      // cannot replace it; the message names the lock for manual removal.
      await releaseBetaManifestSyncLock(release, acquired, io).catch(
        (cleanupError) => {
          console.warn(
            `  ! ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          );
        },
      );
      throw error;
    }
    await releaseBetaManifestSyncLock(release, acquired, io);
    return outcome;
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function cleanupTransactionalStagingAssets(release) {
  for (const asset of listReleaseAssets(release.id).filter((item) =>
    isTransactionalStagingAssetName(item?.name ?? ""),
  )) {
    await removeAssetBestEffort(asset, `orphan feed asset ${asset.name}`);
  }
}

function assertBetaSyncFileSet(files) {
  const names = files.map((filePath) => path.basename(filePath));
  const unique = new Set(names);
  const duplicates = names.filter(
    (name, index) => names.indexOf(name) !== index,
  );
  if (duplicates.length > 0) {
    throw new Error(
      `Beta manifest sync file set contains duplicate entries: ${duplicates.join(", ")}.`,
    );
  }
  const expected = betaSyncAssetNames();
  const missing = expected.filter((name) => !unique.has(name));
  const unexpected = [...unique].filter((name) => !expected.includes(name));
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `Beta manifest sync requires exactly four verified files per beta target (missing: ${missing.join(", ") || "none"}; unexpected: ${unexpected.join(", ") || "none"}).`,
    );
  }
  return files;
}

function assertLatestStableSyncTarget(latestStable, currentReleaseId) {
  if (!latestStable || !Number.isFinite(latestStable.id)) {
    throw new Error(
      "No latest stable release exists for beta manifest sync; publish a stable release before syncing beta manifests.",
    );
  }
  if (latestStable.id === currentReleaseId) {
    throw new Error(
      `Latest stable resolves to the beta release ${TAG} itself; refusing to copy beta manifests onto their own release.`,
    );
  }
  assertBetaAheadOfLatestStable(latestStable);
  return latestStable;
}

// Beta versions are synced only when they have higher semver precedence than
// the latest stable. Stable tags are strict vX.Y.Z, so comparing the numeric
// core is exact: 0.13.1-beta.1 sorts below 0.13.1 and must not overwrite it.
function assertBetaAheadOfLatestStable(latestStable) {
  const tag = String(latestStable.tag_name ?? "");
  const stableVersion = tag.startsWith("v") ? semverPrecedenceKey(tag) : null;
  if (!stableVersion || !STABLE_VERSION.test(stableVersion)) {
    throw new Error(
      `Latest stable tag ${JSON.stringify(tag)} is not a vX.Y.Z release tag; refusing the beta feed sync because version order cannot be verified.`,
    );
  }
  const betaCore = VERSION.split("-")[0].split(".").map(Number);
  const stableCore = stableVersion.split(".").map(Number);
  let order = 0;
  for (let index = 0; index < 3 && order === 0; index += 1) {
    order = Math.sign(betaCore[index] - stableCore[index]);
  }
  if (order <= 0) {
    throw new Error(
      `Beta ${TAG} does not have higher semver precedence than latest stable ${tag}; refusing to sync beta manifests over a newer or equal stable feed.`,
    );
  }
}

async function syncBetaManifestsToLatestStable(
  uploadedFiles,
  currentReleaseId,
) {
  assertBetaSyncFileSet(uploadedFiles);
  let latestStable;
  try {
    latestStable = githubApi(
      "GET",
      `/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (error?.statusCode === 404) {
      throw new Error(
        `No latest stable release exists for beta manifest sync; publish a stable release before syncing beta manifests. ${detail}`,
      );
    }
    throw new Error(
      `Could not load latest stable release for beta manifest sync: ${detail}`,
    );
  }

  const stable = assertLatestStableSyncTarget(latestStable, currentReleaseId);
  await withBetaManifestSyncLock(stable, async ({ assertStillHeld }) => {
    await assertStillHeld();
    await replaceReleaseAssetsTransactionally(stable, uploadedFiles, {
      assertStillHeld,
    });
    await assertStillHeld();
    await cleanupTransactionalStagingAssets(stable);
  });
  for (const filePath of uploadedFiles) {
    console.log(
      `  ~ synced ${path.basename(filePath)} to latest stable release`,
    );
  }
}

function parseBetaChecksumEntries(name, directory) {
  const filePath = path.join(directory, name);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing beta checksum ${name}.`);
  }
  const lines = fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
  if (lines.length === 0) {
    throw new Error(`Beta checksum ${name} is empty.`);
  }
  const entries = new Map();
  for (const line of lines) {
    const match = line.match(/^([a-f0-9]{64}) {2}([^\r\n]+)$/i);
    if (!match) throw new Error(`Malformed checksum entry in ${name}.`);
    const [, expected, payload] = match;
    if (payload !== path.posix.basename(payload)) {
      throw new Error(`Unsafe checksum filename in ${name}.`);
    }
    if (entries.has(payload)) {
      throw new Error(`Duplicate checksum entry for ${payload} in ${name}.`);
    }
    entries.set(payload, expected.toLowerCase());
  }
  return entries;
}

function verifyBetaManifestChecksums(manifestNames, directory) {
  const seenChecksums = new Set();
  for (const manifest of manifestNames) {
    const match = manifest.match(
      /^latest-([a-z0-9]+)-beta-([a-z0-9_-]+)\.json$/i,
    );
    if (!match) {
      throw new Error(
        `Beta manifest checksum verification received a non-beta manifest: ${manifest}.`,
      );
    }
    const target = `${match[1].toLowerCase()}-beta-${match[2].toLowerCase()}`;
    const checksum = `SHA256SUMS-${target}.txt`;
    if (seenChecksums.has(checksum)) {
      throw new Error(`Duplicate beta checksum ${checksum}.`);
    }
    seenChecksums.add(checksum);
    const entries = parseBetaChecksumEntries(checksum, directory);
    if (entries.size !== 1) {
      throw new Error(
        `Beta checksum ${checksum} contains ${entries.size} entries; it must contain only ${manifest}. Mixed legacy checksum manifests are rejected rather than replacing stable payload hashes.`,
      );
    }
    if (!entries.has(manifest)) {
      throw new Error(
        `Beta checksum ${checksum} must contain only ${manifest}; found ${[...entries.keys()].join(", ")}.`,
      );
    }
    const actual = sha256FileDigest(path.join(directory, manifest));
    if (entries.get(manifest) !== actual) {
      throw new Error(
        `Beta manifest ${manifest} does not match its signed checksum.`,
      );
    }
  }
  return [...seenChecksums];
}

const PLATFORM_KEY_PATTERN =
  /^(windows|darwin|linux)(-beta)?(?:-(x86_64|aarch64))?(?:-(nsis|app|appimage))?$/;

function parsePlatformKey(key) {
  const match = PLATFORM_KEY_PATTERN.exec(String(key || ""));
  if (!match) return null;
  return {
    os: match[1],
    beta: Boolean(match[2]),
    arch: match[3] || null,
    installer: match[4] || null,
  };
}

function assertBetaManifestBinding(manifest, name, assetNames) {
  if (manifest?.version !== VERSION) {
    throw new Error(
      `${name} reports version ${JSON.stringify(manifest?.version)}, expected ${VERSION}.`,
    );
  }
  const targetMatch = name.match(
    /^latest-([a-z0-9]+-beta-[a-z0-9_-]+)\.json$/i,
  );
  const target = targetMatch ? targetMatch[1].toLowerCase() : "";
  const targetPlatform = parsePlatformKey(target);
  if (!targetPlatform || !targetPlatform.beta || !targetPlatform.arch) {
    throw new Error(`${name} does not name a beta platform and architecture.`);
  }
  const platforms = manifest?.platforms;
  if (!platforms || Object.keys(platforms).length === 0) {
    throw new Error(`${name} has no platform entries.`);
  }
  if (!platforms[target]) {
    throw new Error(`${name} does not define its ${target} platform.`);
  }
  const expectedPrefix = `/${REPO_OWNER}/${REPO_NAME}/releases/download/${encodeURIComponent(TAG)}/`;
  for (const [platform, entry] of Object.entries(platforms)) {
    const parsed = parsePlatformKey(platform);
    if (!parsed || !parsed.beta) {
      throw new Error(
        `${name} has an unsupported or non-beta platform key ${platform}.`,
      );
    }
    if (
      parsed.os !== targetPlatform.os ||
      (parsed.arch && parsed.arch !== targetPlatform.arch)
    ) {
      throw new Error(
        `${name} platform ${platform} does not match its ${target} platform and architecture.`,
      );
    }
    if (
      typeof entry?.url !== "string" ||
      typeof entry?.signature !== "string" ||
      entry.signature.length === 0
    ) {
      throw new Error(`${name} has invalid platform ${platform}.`);
    }
    let url;
    try {
      url = new URL(entry.url);
    } catch {
      throw new Error(`${name} platform ${platform} has an invalid URL.`);
    }
    if (
      url.protocol !== "https:" ||
      url.hostname.toLowerCase() !== "github.com" ||
      url.port !== "" ||
      url.username ||
      url.password ||
      entry.url.includes("?") ||
      url.hash ||
      !url.pathname.startsWith(expectedPrefix)
    ) {
      throw new Error(`${name} points outside this beta release: ${entry.url}`);
    }
    const rawFileName = url.pathname.slice(expectedPrefix.length);
    if (!rawFileName || rawFileName.includes("/")) {
      throw new Error(
        `${name} platform ${platform} does not name a single artifact under ${TAG}.`,
      );
    }
    let fileName;
    try {
      fileName = decodeURIComponent(rawFileName);
    } catch {
      throw new Error(
        `${name} platform ${platform} has an unsafe artifact filename.`,
      );
    }
    if (
      !fileName ||
      fileName !== path.posix.basename(fileName) ||
      fileName !== path.win32.basename(fileName) ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName.includes(":") ||
      fileName === "." ||
      fileName === ".."
    ) {
      throw new Error(
        `${name} platform ${platform} has an unsafe artifact filename: ${fileName}`,
      );
    }
    if (!assetNames.has(fileName) || !assetNames.has(`${fileName}.sig`)) {
      throw new Error(
        `${name} platform ${platform} references ${fileName}, which is not an asset on ${TAG} with its .sig.`,
      );
    }
    const resolved = resolveUpdaterTargets(fileName);
    const matchesPlatform = resolved.some(
      (candidate) =>
        candidate.os === parsed.os &&
        (!parsed.arch || candidate.arch === parsed.arch) &&
        (!parsed.installer || candidate.installer === parsed.installer),
    );
    if (!matchesPlatform) {
      throw new Error(
        `${name} platform ${platform} advertises ${fileName}, which does not match its platform and architecture.`,
      );
    }
  }
  return true;
}

// Shared by draft verification and the post-publish feed sync: every beta
// checksum must carry only its own manifest, and every manifest must bind to
// its platform/arch, tag, and version before its bytes can reach /latest.
function assertBetaManifestSetBinding(manifestNames, directory, assetNames) {
  verifyBetaManifestChecksums(manifestNames, directory);
  for (const name of manifestNames) {
    let manifest;
    try {
      manifest = JSON.parse(
        fs.readFileSync(path.join(directory, name), "utf8"),
      );
    } catch {
      throw new Error(`Beta manifest ${name} is not valid JSON.`);
    }
    assertBetaManifestBinding(manifest, name, assetNames);
  }
  return true;
}

function verifyBetaManifestAssets(assets, manifestNames, destination) {
  const byName = new Map();
  for (const asset of assets) {
    if (byName.has(asset.name)) {
      throw new Error(`Duplicate release asset: ${asset.name}.`);
    }
    byName.set(asset.name, asset);
  }
  const expected = [...expectedBetaManifestNames()].sort();
  const discovered = [...manifestNames].sort();
  const missing = expected.filter((name) => !discovered.includes(name));
  const unexpected = discovered.filter((name) => !expected.includes(name));
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `Published beta release must contain exactly the expected beta manifest set (missing: ${missing.join(", ") || "none"}; unexpected: ${unexpected.join(", ") || "none"}).`,
    );
  }
  const betaAssetNames = assets
    .map((asset) => asset?.name ?? "")
    .filter((name) => /^latest-[a-z0-9]+-beta-[a-z0-9_-]+\.json$/i.test(name))
    .sort();
  if (
    betaAssetNames.length !== expected.length ||
    betaAssetNames.some((name, index) => name !== expected[index])
  ) {
    throw new Error(
      `Published beta release must contain exactly the expected beta manifest assets; found ${betaAssetNames.join(", ") || "none"}.`,
    );
  }
  const expectedChecksums = expectedBetaChecksumNames().sort();
  const betaChecksumAssets = assets
    .map((asset) => asset?.name ?? "")
    .filter((name) =>
      /^SHA256SUMS-[a-z0-9]+-beta-[a-z0-9_-]+\.txt$/i.test(name),
    )
    .sort();
  if (
    betaChecksumAssets.length !== expectedChecksums.length ||
    betaChecksumAssets.some((name, index) => name !== expectedChecksums[index])
  ) {
    throw new Error(
      `Published beta release must contain exactly the expected beta checksum set; found ${betaChecksumAssets.join(", ") || "none"}.`,
    );
  }

  const requiredNames = betaSyncAssetNames();
  const fingerprint = approvedFingerprint(process.env);
  for (const name of requiredNames) {
    const asset = byName.get(name);
    if (!asset) {
      throw new Error(`Recovery is missing required release asset ${name}.`);
    }
    const file = path.join(destination, name);
    downloadReleaseAsset(REPOSITORY, asset.id, file);
    if (fs.statSync(file).size === 0) {
      throw new Error(`Recovery asset ${name} is empty.`);
    }
  }
  for (const name of requiredNames.filter((name) => name.endsWith(".asc"))) {
    const payload = name.slice(0, -4);
    if (!requiredNames.includes(payload)) {
      throw new Error(`Recovery signature has no payload: ${name}.`);
    }
    verifyGpgSignature(
      path.join(destination, payload),
      path.join(destination, name),
      fingerprint,
      process.env,
    );
  }
  assertBetaManifestSetBinding(
    expectedBetaManifestNames(),
    destination,
    new Set(byName.keys()),
  );
  return requiredNames.map((name) => path.join(destination, name));
}

async function syncBetaManifestsAfterPublish() {
  if (!IS_PRERELEASE) {
    throw new Error(
      "release:sync-beta-manifests is only for beta versions (syncs latest-*-beta-*.json onto /releases/latest).",
    );
  }
  assertGitHubCliAuthenticated();
  let currentRelease;
  try {
    currentRelease = githubApi(
      "GET",
      `/repos/${REPO_OWNER}/${REPO_NAME}/releases/tags/${TAG}`,
    );
  } catch (error) {
    if (error?.statusCode === 404) {
      throw new Error(
        `Published release ${TAG} not found. Publish the draft on GitHub, then re-run release:sync-beta-manifests.`,
      );
    }
    throw error;
  }
  if (!currentRelease || typeof currentRelease.id !== "number") {
    throw new Error(`Could not load published release ${TAG}.`);
  }
  if (currentRelease.draft) {
    throw new Error(
      `Release ${TAG} is still a draft. Publish it on GitHub before syncing beta manifests to /latest.`,
    );
  }
  assertExpectedRelease(currentRelease, TAG, VERSION, "Beta manifest sync");
  if (Boolean(currentRelease.prerelease) !== IS_PRERELEASE) {
    throw new Error(
      `Release ${TAG} has prerelease=${Boolean(currentRelease.prerelease)}, expected ${IS_PRERELEASE}; refusing the beta feed sync.`,
    );
  }
  const assets = listReleaseAssets(currentRelease.id);
  const betaManifestNames = assets
    .filter((asset) =>
      /^latest-[a-z0-9]+-beta-[a-z0-9_-]+\.json$/i.test(asset?.name ?? ""),
    )
    .map((asset) => asset.name);
  if (betaManifestNames.length === 0) {
    throw new Error(`Published release ${TAG} has no beta updater manifests.`);
  }
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "s3-sidekick-beta-manifests-"),
  );
  try {
    // Recovery must not copy unverified bytes into the stable feed. Verify the
    // exact platform set, detached GPG signatures, manifest-only signed
    // checksums, and tag/version binding before the transactional replacement;
    // any mismatch aborts with the live feed intact.
    const files = verifyBetaManifestAssets(
      assets,
      betaManifestNames,
      temporaryDirectory,
    );
    console.log(
      `Verified ${files.length} beta feed file(s) from ${TAG} before syncing…`,
    );
    await syncBetaManifestsToLatestStable(files, currentRelease.id);
    console.log("Done: beta manifests synced to latest stable release.\n");
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function main() {
  assertProductionSignatureEnvironment(process.env);
  assertStableReleaseOverridesAllowed(process.env, VERSION);
  assertGitHubCliAuthenticated();
  verifyReleaseSession(root);
  if (EXPECTED_TAG && EXPECTED_TAG !== TAG) {
    throw new Error(
      `Version/tag mismatch: package.json is ${TAG} but EXPECTED_TAG is ${EXPECTED_TAG}.`,
    );
  }
  if (!process.env.GPG_PASSPHRASE || !process.env.GPG_KEY_ID) {
    throw new Error("GPG_KEY_ID and GPG_PASSPHRASE are required.");
  }
  const artifacts = collectArtifacts();
  const checksums = generateChecksums(artifacts);
  const signatures = signFiles([...artifacts, ...checksums]);
  const release = findDraft();
  if (!release?.draft && !ALLOW_ASSET_REPLACE) {
    throw new Error(
      `Release ${TAG} already exists as published. Refusing to mutate it without ALLOW_ASSET_REPLACE=true.`,
    );
  }
  const everything = [...artifacts, ...checksums, ...signatures];
  for (const filePath of everything) {
    await uploadAssetWithReplace(release, filePath);
    console.log(`uploaded ${path.basename(filePath)}`);
  }
  // Draft signing writes only the draft. The live latest-stable feed is
  // mutated after a verified beta PATCH publish (or the explicit recovery
  // route), never while the release is still a draft.
  console.log(`Uploaded ${TAG} assets to draft.`);
}

if (isDirectExecution(import.meta.url)) {
  const run = process.argv.includes("--sync-beta-manifests")
    ? syncBetaManifestsAfterPublish
    : main;
  run().catch((error) => {
    console.error(
      `gpg-sign: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}

export {
  artifactMatchesVersion,
  assertBetaManifestBinding,
  assertBetaManifestSetBinding,
  assertBetaSyncFileSet,
  assertLatestStableSyncTarget,
  assertLinuxX64PackageSet,
  assertReleaseTargetsCommit,
  assertUpdaterTrustedCommentVersion,
  betaSyncAssetNames,
  cleanArtifactName,
  collectArtifacts,
  expectedBetaChecksumNames,
  expectedBetaManifestNames,
  generateChecksums,
  generateUpdaterManifests,
  inferArch,
  isArtifact,
  isGitHubConflict,
  isTransactionalStagingAssetName,
  normalizeUpdaterSignature,
  releaseArtifactSearchDirs,
  releaseBetaManifestSyncLock,
  resolveUpdaterTargets,
  syncBetaManifestsAfterPublish,
  targetKeysForArtifact,
  verifyBetaManifestAssets,
  verifyBetaManifestChecksums,
  verifyUpdaterSignature,
  withBetaManifestSyncLock,
};
