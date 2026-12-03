"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  buildMacNotarizationCommands,
  buildWindowsAuthenticodeInvocation,
  verifyDownloadedArtifactSignature,
} = require("./release-signature-gate.cjs");

const DMG_PATH = "/tmp/release/S3 Sidekick_0.13.0_universal.dmg";
const EXE_PATH = "C:\\release\\S3 Sidekick_0.13.0_x64-setup.exe";
const PUBLISHER = "Contoso Signing";
const PUBLISHER_DN = "CN=Contoso Signing, O=Contoso, C=US";

function windowsEnvironment(overrides = {}) {
  return {
    AZURE_ARTIFACT_SIGNING_PUBLISHER: PUBLISHER,
    AZURE_ARTIFACT_SIGNING_PUBLISHER_DN: PUBLISHER_DN,
    ...overrides,
  };
}

test("macOS disk images are assessed with the disk-image primary-signature form", () => {
  const commands = buildMacNotarizationCommands(DMG_PATH);
  const spctl = commands.find(({ command }) => command === "spctl");

  assert.ok(spctl, "spctl assessment must be part of the macOS gate");
  assert.deepEqual(spctl.args, [
    "--assess",
    "--type",
    "open",
    "--context",
    "context:primary-signature",
    "-vv",
    DMG_PATH,
  ]);
  assert.equal(
    spctl.args.includes("install"),
    false,
    "--type install is for installer packages, not disk images",
  );
});

test("macOS gate keeps the stapler ticket validation for disk images", () => {
  const commands = buildMacNotarizationCommands(DMG_PATH);

  assert.deepEqual(commands[0], {
    command: "xcrun",
    args: ["stapler", "validate", DMG_PATH],
  });
});

test("Windows Authenticode check imports the bundled Security module before verifying", () => {
  const invocation = buildWindowsAuthenticodeInvocation(
    EXE_PATH,
    windowsEnvironment(),
  );
  const script = invocation.args[invocation.args.length - 1];

  assert.equal(invocation.command, "powershell.exe");
  assert.match(script, /Import-BundledPowerShellSecurityModule/);
  assert.ok(
    script.indexOf("Import-BundledPowerShellSecurityModule") <
      script.indexOf("Get-AuthenticodeSignature"),
    "the security module must be imported before Get-AuthenticodeSignature runs",
  );
  assert.equal(invocation.env.S3_SIDEKICK_VERIFY_FILE, EXE_PATH);
});

test("Windows Authenticode check pins both the publisher and the subject DN", () => {
  const invocation = buildWindowsAuthenticodeInvocation(
    EXE_PATH,
    windowsEnvironment(),
  );
  const script = invocation.args[invocation.args.length - 1];

  assert.match(script, /\$env:AZURE_ARTIFACT_SIGNING_PUBLISHER/);
  assert.match(script, /\$env:AZURE_ARTIFACT_SIGNING_PUBLISHER_DN/);
  assert.match(script, /GetNameInfo\(/);
  assert.match(script, /Subject/);
  assert.match(script, /exit 5/);
  assert.match(script, /exit 6/);
  // The file path travels through the environment, never inside the script.
  assert.equal(script.includes(EXE_PATH), false);
});

test("Windows Authenticode check fails closed when the expected publisher is missing", () => {
  for (const value of [undefined, "", "   "]) {
    assert.throws(
      () =>
        buildWindowsAuthenticodeInvocation(
          EXE_PATH,
          windowsEnvironment({ AZURE_ARTIFACT_SIGNING_PUBLISHER: value }),
        ),
      /AZURE_ARTIFACT_SIGNING_PUBLISHER is required/,
    );
  }
});

test("Windows Authenticode check fails closed when the expected subject DN is missing", () => {
  for (const value of [undefined, "", "   "]) {
    assert.throws(
      () =>
        buildWindowsAuthenticodeInvocation(
          EXE_PATH,
          windowsEnvironment({ AZURE_ARTIFACT_SIGNING_PUBLISHER_DN: value }),
        ),
      /AZURE_ARTIFACT_SIGNING_PUBLISHER_DN is required/,
    );
  }
});

test("Windows Authenticode check fails closed when the bundled signing tools are missing", () => {
  assert.throws(
    () =>
      buildWindowsAuthenticodeInvocation(EXE_PATH, windowsEnvironment(), {
        signingToolsPath: "/nonexistent/artifact-signing-tools.ps1",
      }),
    /bundled signing tools .* not found/,
  );
});

test("release gate rejects a Windows artifact before spawning when expected identity is unset", () => {
  assert.throws(
    () =>
      verifyDownloadedArtifactSignature(
        "S3 Sidekick_0.13.0_x64-setup.exe",
        EXE_PATH,
        {
          environment: windowsEnvironment({
            AZURE_ARTIFACT_SIGNING_PUBLISHER: undefined,
          }),
          platform: "win32",
        },
      ),
    /AZURE_ARTIFACT_SIGNING_PUBLISHER is required/,
  );
});
