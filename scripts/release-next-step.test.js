import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { releaseNextStepMessage } from "./release-next-step.js";

const packageJson = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
);

test("next-step message appears for betas and never for stable releases", () => {
  assert.equal(
    releaseNextStepMessage("0.13.1-beta.1"),
    'Run "npm run release:publish" to finish the beta.',
  );
  assert.equal(releaseNextStepMessage("0.13.1"), null);
});

test("next-step script prints only what the package version calls for", () => {
  const result = spawnSync(
    process.execPath,
    [path.join("scripts", "release-next-step.js")],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout.trim(),
    releaseNextStepMessage(packageJson.version) ?? "",
  );
});

test("only the Windows release chain ends with the publish reminder", () => {
  const { scripts } = packageJson;
  assert.match(
    scripts["release:win:continue"],
    /npm run release:finalize && node scripts\/release-next-step\.js$/,
  );
  for (const name of ["release:mac:continue", "release:linux:x64:continue"]) {
    assert.doesNotMatch(scripts[name], /release-next-step/);
  }
});
