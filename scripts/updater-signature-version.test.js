import assert from "node:assert/strict";
import test from "node:test";
import { assertUpdaterTrustedCommentVersion } from "./gpg-sign.js";

const comment = (...fields) => fields.join("\t");

test("trusted comment with the expected version passes", () => {
  assert.doesNotThrow(() =>
    assertUpdaterTrustedCommentVersion(
      comment(
        "timestamp:1",
        "file:S3-Sidekick-Windows-x64.exe",
        "version:0.13.0",
      ),
      "0.13.0",
    ),
  );
});

test("a leading v on either side is not a version difference", () => {
  assert.doesNotThrow(() =>
    assertUpdaterTrustedCommentVersion(
      comment("timestamp:1", "version:v0.13.0"),
      "0.13.0",
    ),
  );
  assert.doesNotThrow(() =>
    assertUpdaterTrustedCommentVersion(
      comment("timestamp:1", "version:0.13.0-beta.2"),
      "v0.13.0-beta.2",
    ),
  );
});

test("missing version field fails closed", () => {
  assert.throws(
    () =>
      assertUpdaterTrustedCommentVersion(
        comment("timestamp:1", "file:S3-Sidekick-Windows-x64.exe"),
        "0.13.0",
      ),
    /no version/i,
  );
});

test("a version that only appears inside another field does not count", () => {
  assert.throws(
    () =>
      assertUpdaterTrustedCommentVersion(
        comment("timestamp:1", "file:app-version:0.13.0"),
        "0.13.0",
      ),
    /no version/i,
  );
});

test("a different signed version fails, including a stale prerelease", () => {
  assert.throws(
    () =>
      assertUpdaterTrustedCommentVersion(
        comment("timestamp:1", "version:0.12.0"),
        "0.13.0",
      ),
    /does not match/i,
  );
  assert.throws(
    () =>
      assertUpdaterTrustedCommentVersion(
        comment("timestamp:1", "version:0.13.0-beta.2"),
        "0.13.0",
      ),
    /does not match/i,
  );
});

test("duplicate or malformed signed versions fail", () => {
  assert.throws(
    () =>
      assertUpdaterTrustedCommentVersion(
        comment("timestamp:1", "version:0.13.0", "version:0.13.0"),
        "0.13.0",
      ),
    /multiple version/i,
  );
  assert.throws(
    () =>
      assertUpdaterTrustedCommentVersion(
        comment("timestamp:1", "version:latest"),
        "0.13.0",
      ),
    /malformed/i,
  );
});

test("missing or malformed expected version fails closed", () => {
  assert.throws(
    () =>
      assertUpdaterTrustedCommentVersion(
        comment("timestamp:1", "version:0.13.0"),
        "",
      ),
    /expected release version/i,
  );
});
