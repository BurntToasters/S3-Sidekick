#!/usr/bin/env node
import { spawnSync, execSync } from "child_process";
import { fileURLToPath } from "url";

function commandRequiresShell(cmd, platform = process.platform) {
  return platform === "win32" && /\.(?:cmd|bat)$/iu.test(String(cmd));
}

const cleanTreeCheck = fileURLToPath(
  new URL("./require-clean-tree.mjs", import.meta.url),
);

function run(cmd, args) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: commandRequiresShell(cmd),
  });
  if (res.status !== 0) {
    console.error(`Command failed: ${cmd} ${args.join(" ")}`);
    process.exit(res.status || 1);
  }
}

try {
  // Refuse before any reset or clean can discard local work.
  run(process.execPath, [cleanTreeCheck]);
  run("git", ["fetch", "origin"]);
  run("git", ["reset", "--hard", "@{u}"]);
  run("git", ["clean", "-fd"]);
  run("git", ["pull"]);
  run(process.platform === "win32" ? "npm.cmd" : "npm", [
    "ci",
    "--ignore-scripts",
  ]);

  const branch = execSync("git rev-parse --abbrev-ref HEAD", {
    encoding: "utf8",
  }).trim();
  const green = "\x1b[32m";
  const reset = "\x1b[0m";
  console.log(
    `\n${green}VM Setup Complete. You are on Branch ${branch}.${reset}\n`,
  );
} catch (err) {
  console.error("vi script failed:", err);
  process.exit(1);
}
