"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const SKIP_ENV = ["SKIP_WIN_CODESIGN", "SKIP_MAC_NOTARIZATION"];
const SIGNING_TOOLS_PATH = path.join(__dirname, "artifact-signing-tools.ps1");

// Inline PowerShell: the file path and signing tools path travel through the
// environment, never inside the script text. The security module is imported
// before Get-AuthenticodeSignature because Launch-VsDevShell can strip inbox
// module autoloading from the child process.
const WINDOWS_AUTHENTICODE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  ". $env:S3_SIDEKICK_SIGNING_TOOLS_PATH",
  "Import-BundledPowerShellSecurityModule",
  "$expected = ([string]$env:AZURE_ARTIFACT_SIGNING_PUBLISHER).Trim()",
  "$expectedSubject = ([string]$env:AZURE_ARTIFACT_SIGNING_PUBLISHER_DN).Trim()",
  "if (-not $expected -or -not $expectedSubject) { Write-Error 'Expected Authenticode publisher and subject DN are required'; exit 3 }",
  "$sig = Get-AuthenticodeSignature -LiteralPath $env:S3_SIDEKICK_VERIFY_FILE",
  'if ($sig.Status -ne [System.Management.Automation.SignatureStatus]::Valid) { Write-Error "Invalid Authenticode signature: $($sig.Status)"; exit 1 }',
  "if (-not $sig.SignerCertificate) { Write-Error 'Missing signer certificate'; exit 4 }",
  "$publisher = $sig.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)",
  "if ($publisher -ne $expected) { Write-Error \"Unexpected publisher: '$publisher'\"; exit 5 }",
  "$subject = $sig.SignerCertificate.Subject.Trim()",
  "if ($subject -ne $expectedSubject) { Write-Error \"Unexpected certificate Subject. Expected '$expectedSubject', got '$subject'.\"; exit 6 }",
  "if (-not $sig.TimeStamperCertificate) { Write-Error 'Missing RFC3161 timestamp'; exit 2 }",
  "Write-Output 'valid'",
].join("; ");

function isTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value || "").trim());
}

/** Release verification must never accept an artifact whose signing was skipped. */
/**
 * Production release commands must never run with the synthetic-installer
 * fixture bypass. Only the test harness may set it, and only when invoking
 * the verification helpers directly rather than the published CLI.
 */
function assertProductionSignatureEnvironment(environment = process.env) {
  if (
    environment.S3_SIDEKICK_RELEASE_FIXTURE === "1" &&
    environment.S3_SIDEKICK_RELEASE_E2E !== "1"
  ) {
    throw new Error(
      "S3_SIDEKICK_RELEASE_FIXTURE is test-only and cannot be used by a release command.",
    );
  }
}

function assertNoSignatureSkips(environment = process.env) {
  const skipped = SKIP_ENV.filter((name) => isTruthy(environment[name]));
  if (skipped.length > 0) {
    throw new Error(
      `Release verification refuses ${skipped.join(", ")}. Rebuild with signed artifacts before verifying or publishing.`,
    );
  }
}

/**
 * Build the macOS checks for a notarized disk image. `spctl --type open` with
 * the primary-signature context is the form that assesses a .dmg; `--type
 * install` is reserved for installer packages.
 */
function buildMacNotarizationCommands(filePath) {
  return [
    { command: "xcrun", args: ["stapler", "validate", filePath] },
    {
      command: "spctl",
      args: [
        "--assess",
        "--type",
        "open",
        "--context",
        "context:primary-signature",
        "-vv",
        filePath,
      ],
    },
  ];
}

/**
 * Build the PowerShell invocation that verifies one Windows artifact. Throws
 * before anything is spawned when the expected publisher or subject DN is
 * missing or blank, or when the bundled signing tools cannot be found.
 */
function buildWindowsAuthenticodeInvocation(
  filePath,
  environment,
  { signingToolsPath = SIGNING_TOOLS_PATH } = {},
) {
  if (!String(environment.AZURE_ARTIFACT_SIGNING_PUBLISHER || "").trim()) {
    throw new Error(
      "AZURE_ARTIFACT_SIGNING_PUBLISHER is required for Authenticode verification.",
    );
  }
  if (!String(environment.AZURE_ARTIFACT_SIGNING_PUBLISHER_DN || "").trim()) {
    throw new Error(
      "AZURE_ARTIFACT_SIGNING_PUBLISHER_DN is required for full Authenticode identity verification.",
    );
  }
  if (!fs.existsSync(signingToolsPath)) {
    throw new Error(
      `The bundled signing tools were not found; Authenticode identity cannot be verified: ${signingToolsPath}`,
    );
  }
  return {
    command: "powershell.exe",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      WINDOWS_AUTHENTICODE_SCRIPT,
    ],
    env: {
      ...environment,
      S3_SIDEKICK_VERIFY_FILE: filePath,
      S3_SIDEKICK_SIGNING_TOOLS_PATH: signingToolsPath,
    },
  };
}

function verifyWindowsAuthenticode(filePath, environment) {
  const { command, args, env } = buildWindowsAuthenticodeInvocation(
    filePath,
    environment,
  );
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env,
    timeout: 120_000,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (
    result.status !== 0 ||
    !/^\s*valid\s*$/m.test(String(result.stdout || ""))
  ) {
    throw new Error(
      `Windows Authenticode verification failed for ${filePath}: ${String(result.stderr || result.stdout || "").trim()}`,
    );
  }
}

function verifyMacNotarization(filePath, environment) {
  for (const { command, args } of buildMacNotarizationCommands(filePath)) {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      env: environment,
      timeout: 120_000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        `macOS notarization verification failed for ${filePath} (${command}): ${String(result.stderr || result.stdout || "").trim()}`,
      );
    }
  }
}

/**
 * Verify the signature that the publishing host can actually check. Signing
 * gates remain fail-closed on hosts without the matching verifier: the
 * skipped-signing flags above are rejected everywhere.
 */
function verifyDownloadedArtifactSignature(
  name,
  filePath,
  { environment = process.env, platform = process.platform } = {},
) {
  assertNoSignatureSkips(environment);
  // The release-assets E2E serves synthetic installer bytes. It sets this
  // explicit fixture flag; production release verification never does.
  if (environment.S3_SIDEKICK_RELEASE_FIXTURE === "1") return true;
  if (platform === "win32" && /\.(?:exe|msi)$/i.test(name)) {
    verifyWindowsAuthenticode(filePath, environment);
  }
  if (platform === "darwin" && /\.dmg$/i.test(name)) {
    verifyMacNotarization(filePath, environment);
  }
  return true;
}

module.exports = {
  SKIP_ENV,
  assertNoSignatureSkips,
  assertProductionSignatureEnvironment,
  buildMacNotarizationCommands,
  buildWindowsAuthenticodeInvocation,
  verifyDownloadedArtifactSignature,
};
