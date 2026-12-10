import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertLinuxX64PackageSet,
  assertReleaseTargetsCommit,
  isArtifact,
  releaseArtifactSearchDirs,
} from "./gpg-sign.js";
import {
  configuredSecretValues,
  isSecretEnvironmentFile,
  primeGpgAgent,
  runFlatpakBuild,
  withoutSecretEnvironment,
} from "./flatpak-bundle.js";
import {
  assertManifestReferences,
  requiredDraftAssetNames,
  requiredDraftManifestNames,
} from "./verify-release-draft.js";
import { hasMinisignEnvelope } from "./validate-updater-manifest.js";

const packageVersion = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
).version;
const packageTag = `v${packageVersion}`;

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
