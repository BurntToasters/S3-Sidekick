#!/usr/bin/env node
import { createRequire } from "node:module";
import { isDirectExecution } from "./direct-execution.js";

const require = createRequire(import.meta.url);
const {
  isStableReleaseVersion,
  readPackageVersion,
} = require("./release-policy.cjs");

export function releaseNextStepMessage(version = readPackageVersion()) {
  if (isStableReleaseVersion(version)) return null;
  return 'Run "npm run release:publish" to finish the beta.';
}

if (isDirectExecution(import.meta.url)) {
  const message = releaseNextStepMessage();
  if (message) console.log(`\n${message}\n`);
}
