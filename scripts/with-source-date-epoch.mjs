#!/usr/bin/env node
// Run a release command with SOURCE_DATE_EPOCH pinned to the commit time.
//
// Two builds of one commit must embed the same timestamps for a byte-for-byte
// rebuild comparison to mean anything (H16). An explicit environment value
// wins so CI or a host can pin a different epoch deliberately.
import { execFileSync, spawnSync } from "node:child_process";
import { isDirectExecution } from "./direct-execution.js";

export function sourceDateEpoch({
  environment = process.env,
  git = execFileSync,
} = {}) {
  const configured = String(environment.SOURCE_DATE_EPOCH ?? "").trim();
  if (/^\d+$/.test(configured)) return configured;
  const seconds = git("git", ["log", "-1", "--format=%ct"], {
    encoding: "utf8",
  }).trim();
  if (!/^\d+$/.test(seconds)) {
    throw new Error(
      "Could not resolve the release commit timestamp for SOURCE_DATE_EPOCH.",
    );
  }
  return seconds;
}

/**
 * One cmd.exe command line for Windows. npm and dotenv ship `.cmd` shims, which
 * only cmd.exe resolves, so Windows runs through a shell. Each argument is
 * quoted, and cmd metacharacters are refused rather than escaped.
 */
export function commandLine(command, args = []) {
  const quote = (value) => {
    const text = String(value);
    if (/[\r\n\0"%!^&|<>]/u.test(text)) {
      throw new Error(
        `Refusing to pass a cmd.exe metacharacter in argument: ${text}`,
      );
    }
    return /[\s()]/u.test(text) || text === "" ? `"${text}"` : text;
  };
  return [command, ...args].map(quote).join(" ");
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    console.error("usage: with-source-date-epoch.mjs <command> [args...]");
    process.exit(1);
  }
  const epoch = sourceDateEpoch();
  console.log(
    `[reproducible] SOURCE_DATE_EPOCH=${epoch} ${command} ${args.join(" ")}`,
  );
  const options = {
    stdio: "inherit",
    env: { ...process.env, SOURCE_DATE_EPOCH: epoch },
  };
  const result =
    process.platform === "win32"
      ? spawnSync(commandLine(command, args), { ...options, shell: true })
      : spawnSync(command, args, options);
  if (result.error) {
    console.error(
      `[reproducible] could not start ${command}: ${result.error.message}`,
    );
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

if (isDirectExecution(import.meta.url)) {
  main();
}
