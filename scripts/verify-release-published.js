#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { isDirectExecution } from "./direct-execution.js";
import { requiredDraftAssetNames } from "./verify-release-draft.js";
import {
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
  verifyReleaseAssetIntegrity,
} = require("./release-asset-verification.cjs");
const {
  assertNoSignatureSkips,
  assertProductionSignatureEnvironment,
  verifyDownloadedArtifactSignature,
} = require("./release-signature-gate.cjs");
const { releaseTargetMatchesCommit } = require("./release-draft-target.cjs");
const { assertStableReleaseOverridesAllowed } = require("./release-policy.cjs");

const root = fileURLToPath(new URL("..", import.meta.url));
const version = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
).version;
const tag = `v${version}`;
const isPrerelease = /-beta\.\d+$/.test(version);
const owner = process.env.GH_REPO_OWNER || "BurntToasters";
const repository = process.env.GH_REPO_NAME || "S3-Sidekick";

function currentCommit() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const commit = String(result.stdout || "").trim();
  if (result.status !== 0 || !/^[0-9a-f]{40}$/i.test(commit)) {
    throw new Error(
      "Could not resolve an exact release commit from git HEAD; published release verification must bind to a commit.",
    );
  }
  return commit;
}

function loadRelease() {
  const release = githubApi(
    "GET",
    `/repos/${owner}/${repository}/releases/tags/${tag}`,
  );
  if (release.draft) throw new Error(`${tag} is still a draft.`);
  if (Boolean(release.prerelease) !== isPrerelease) {
    throw new Error(`${tag} has incorrect prerelease state.`);
  }
  return release;
}

function listAssets(releaseId) {
  const assets = [];
  for (let page = 1; ; page += 1) {
    const batch = githubApi(
      "GET",
      `/repos/${owner}/${repository}/releases/${releaseId}/assets?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    assets.push(...batch);
    if (batch.length < 100) break;
  }
  return assets;
}

async function verifyUpdaterAssets(assets) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "s3-sidekick-live-"));
  try {
    for (const asset of assets.filter((item) => item.name.endsWith(".sig"))) {
      const artifactName = asset.name.slice(0, -4);
      if (
        !/\.app\.tar\.gz$|\.exe$|\.AppImage$/i.test(artifactName) ||
        !requiredDraftAssetNames().includes(artifactName)
      ) {
        continue;
      }
      const artifact = assets.find((item) => item.name === artifactName);
      if (!artifact)
        throw new Error(`Missing live updater artifact ${artifactName}.`);
      const artifactPath = path.join(temp, artifactName);
      const signaturePath = path.join(temp, asset.name);
      downloadReleaseAsset(`${owner}/${repository}`, artifact.id, artifactPath);
      verifyDownloadedArtifactSignature(artifactName, artifactPath);
      downloadReleaseAsset(`${owner}/${repository}`, asset.id, signaturePath);
      normalizeUpdaterSignature(signaturePath);
      verifyUpdaterSignature(artifactPath, signaturePath, version);
    }
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
}

async function main() {
  assertProductionSignatureEnvironment(process.env);
  assertNoSignatureSkips(process.env);
  assertStableReleaseOverridesAllowed(process.env, version);
  assertGitHubCliAuthenticated();
  const commit = currentCommit();
  const release = loadRelease();
  if (
    !releaseTargetMatchesCommit(release.target_commitish, commit, {
      isPrerelease,
      root,
    })
  ) {
    throw new Error(
      `Published release ${tag} targets ${release.target_commitish}, not verified commit ${commit}.`,
    );
  }
  const assets = listAssets(release.id);
  const required = requiredDraftAssetNames();
  const requiredSet = new Set(required);
  const duplicates = [];
  const names = new Set();
  for (const asset of assets) {
    if (names.has(asset.name) && !duplicates.includes(asset.name)) {
      duplicates.push(asset.name);
    }
    names.add(asset.name);
  }
  if (duplicates.length > 0) {
    throw new Error(
      `Published release contains duplicate assets: ${duplicates.join(", ")}.`,
    );
  }
  for (const name of required) {
    if (!names.has(name))
      throw new Error(`Published release is missing ${name}.`);
  }
  const unexpected = assets
    .map((asset) => asset.name)
    .filter((name) => !requiredSet.has(name));
  if (unexpected.length > 0) {
    throw new Error(
      `Published release contains unexpected assets: ${unexpected.join(", ")}.`,
    );
  }
  verifyReleaseAssetIntegrity({
    assets,
    repository: `${owner}/${repository}`,
    requiredNames: required,
    verifyArtifact: verifyDownloadedArtifactSignature,
  });
  await verifyUpdaterAssets(assets);
  const live = spawnSync(
    process.execPath,
    [
      path.join(root, "scripts", "validate-updater-live.js"),
      "--expected-version=current",
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        ...process.env,
        UPDATER_LIVE_BASE_URL:
          process.env.UPDATER_LIVE_BASE_URL ||
          `https://github.com/${owner}/${repository}/releases/latest/download`,
      },
    },
  );
  if (live.error) throw live.error;
  if (live.status !== 0) {
    throw new Error(
      `Live /releases/latest updater verification failed; ${isPrerelease ? "beta" : "stable"} clients cannot ${isPrerelease ? "discover" : "update from"} this feed.`,
    );
  }
  console.log(`verify-published: ok (${tag}, ${assets.length} assets).`);
}

if (isDirectExecution(import.meta.url)) {
  main().catch((error) => {
    console.error(
      `verify-published: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
