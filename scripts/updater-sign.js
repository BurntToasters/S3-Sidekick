#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDirectExecution } from "./direct-execution.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const packageJsonPath = path.join(root, "package.json");
const tauriCli = fileURLToPath(
  new URL("../node_modules/@tauri-apps/cli/tauri.js", import.meta.url),
);
const targetRoot = path.join(root, "src-tauri", "target");

function readAppVersion({ packageJsonFile = packageJsonPath } = {}) {
  let packageJson;
  try {
    packageJson = JSON.parse(fs.readFileSync(packageJsonFile, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read the updater app version from ${packageJsonFile}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const version =
    typeof packageJson.version === "string" ? packageJson.version.trim() : "";
  if (!version) {
    throw new Error(
      `package.json at ${packageJsonFile} has no version; refusing to sign updater artifacts without --app-version.`,
    );
  }
  return version;
}

function signerArgs(artifact, appVersion) {
  const version = String(appVersion || "").trim();
  if (!version) {
    throw new Error(
      "Updater signing requires an app version for the signer --app-version flag.",
    );
  }
  return ["signer", "sign", "--app-version", version, artifact];
}

function updaterSearchDirs(targetRootPath = targetRoot) {
  const dirs = [path.join(targetRootPath, "release", "bundle")];
  try {
    for (const entry of fs.readdirSync(targetRootPath, {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory()) continue;
      dirs.push(path.join(targetRootPath, entry.name, "release", "bundle"));
    }
  } catch {
    // Missing target/ surfaces as no artifacts found below.
  }
  return dirs;
}

function walk(directory) {
  if (!fs.existsSync(directory)) return [];
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(fullPath));
    else if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

function artifactMatchesVersion(name, releaseVersion) {
  if (!/\d+\.\d+\.\d+/.test(name)) return true;
  const escaped = releaseVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match exact version tokens without swallowing installer suffixes like `-setup.exe`,
  // while still rejecting prerelease/sub-patch extensions such as `-beta.2` or `.1`.
  const pattern = new RegExp(
    `(?:^|[^0-9A-Za-z.])${escaped}(?!(?:-(?:alpha|beta|rc|pre|preview|dev|nightly|canary|next|snapshot)\\b|-\\d|\\.\\d))(?=$|[^0-9A-Za-z])`,
    "i",
  );
  return pattern.test(name);
}

function isUpdaterArtifact(filePath) {
  const name = path.basename(filePath);
  if (name.endsWith(".sig")) return false;
  return (
    /\.app\.tar\.gz$/i.test(name) ||
    /\.appimage$/i.test(name) ||
    /\.appimage\.tar\.gz$/i.test(name) ||
    /\.nsis\.zip$/i.test(name) ||
    /-setup\.exe$/i.test(name)
  );
}

function assertSigningCredential(environment = process.env) {
  if (
    !environment.TAURI_SIGNING_PRIVATE_KEY?.trim() &&
    !environment.TAURI_SIGNING_PRIVATE_KEY_PATH?.trim()
  ) {
    throw new Error(
      "TAURI_SIGNING_PRIVATE_KEY or TAURI_SIGNING_PRIVATE_KEY_PATH is required for the isolated updater-signing phase.",
    );
  }
}

function collectUpdaterArtifacts(targetRootPath = targetRoot, appVersion) {
  const version = appVersion ?? readAppVersion();
  const artifacts = updaterSearchDirs(targetRootPath)
    .flatMap((directory) => walk(directory))
    .filter(
      (filePath) =>
        isUpdaterArtifact(filePath) &&
        artifactMatchesVersion(path.basename(filePath), version),
    );
  const byBasename = new Map();
  for (const artifact of artifacts) {
    const base = path.basename(artifact);
    const existing = byBasename.get(base);
    if (existing) {
      throw new Error(
        `Conflicting updater artifacts found for ${base}: ${existing} and ${artifact}.`,
      );
    }
    byBasename.set(base, artifact);
  }
  return artifacts;
}

function signUpdaterArtifacts({
  targetRootPath = targetRoot,
  environment = process.env,
  appVersion,
} = {}) {
  const version = appVersion ?? readAppVersion();
  assertSigningCredential(environment);
  const artifacts = collectUpdaterArtifacts(targetRootPath, version);
  if (artifacts.length === 0) {
    throw new Error(`No updater artifacts found under ${targetRootPath}.`);
  }
  for (const artifact of artifacts) {
    const signaturePath = `${artifact}.sig`;
    fs.rmSync(signaturePath, { force: true });
    const result = spawnSync(
      process.execPath,
      [tauriCli, ...signerArgs(artifact, version)],
      { cwd: root, env: environment, stdio: "inherit" },
    );
    if (result.error) throw result.error;
    if (result.status !== 0 || !fs.existsSync(signaturePath)) {
      throw new Error(`Updater signing failed for ${artifact}.`);
    }
    console.log(`[updater-sign] Signed ${path.basename(artifact)}`);
  }
  return artifacts.map((artifact) => `${artifact}.sig`);
}

function main() {
  signUpdaterArtifacts();
}

if (isDirectExecution(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(
      `updater-sign: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

export {
  artifactMatchesVersion,
  assertSigningCredential,
  collectUpdaterArtifacts,
  isUpdaterArtifact,
  readAppVersion,
  signUpdaterArtifacts,
  signerArgs,
  walk,
};
