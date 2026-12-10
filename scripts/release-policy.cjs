"use strict";

const fs = require("node:fs");
const path = require("node:path");

// FORCE_UPLOAD is not listed: it only bypasses the draft target commit check,
// which a platform-only fix to an existing stable draft needs.
const STABLE_FORBIDDEN_ENV = [
  "SKIP_WIN_CODESIGN",
  "SKIP_RELEASE_MIRROR",
  "ALLOW_ASSET_REPLACE",
];
const STABLE_CANONICAL_ENV = Object.freeze({
  GH_REPO_NAME: "S3-Sidekick",
  GH_REPO_OWNER: "BurntToasters",
});

function isExplicitTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value || "").trim());
}

function isExplicitFalsy(value) {
  return /^(0|false|no|off)$/i.test(String(value || "").trim());
}

function isStableReleaseVersion(version) {
  return /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(
    String(version || ""),
  );
}

function readPackageVersion(root = path.join(__dirname, "..")) {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  );
  return String(packageJson.version || "").trim();
}

function assertStableReleaseOverridesAllowed(
  environment = process.env,
  version = readPackageVersion(),
) {
  if (!isStableReleaseVersion(version)) return;
  const blocked = STABLE_FORBIDDEN_ENV.filter((name) =>
    isExplicitTruthy(environment[name]),
  );
  if (blocked.length > 0) {
    throw new Error(
      `Stable release ${version} refuses ${blocked.join(", ")}. Those overrides are beta recovery paths only.`,
    );
  }
  const mismatches = [];
  for (const [name, canonical] of Object.entries(STABLE_CANONICAL_ENV)) {
    const value = String(environment[name] || "").trim();
    if (value && value !== canonical) mismatches.push(`${name}="${value}"`);
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Stable release ${version} refuses non-canonical GitHub targets: ${mismatches.join(", ")}.`,
    );
  }
}

module.exports = {
  STABLE_FORBIDDEN_ENV,
  STABLE_CANONICAL_ENV,
  assertStableReleaseOverridesAllowed,
  isExplicitFalsy,
  isExplicitTruthy,
  isStableReleaseVersion,
  readPackageVersion,
};
