"use strict";

// Failure-mode inventory for the release-notes lookup in
// scripts/ensure-draft-release.cjs:
// - The closing backtick of the `## Changes in ...` heading is read as notes,
//   so a heading with no body passes validation.
// - A heading with no body, or a body of only blank lines, is accepted at EOF
//   or before the next release heading.
// - A missing section is reported as empty, or a different version's section
//   satisfies the lookup.
// - Section bounds break on CRLF input, so notes run past the next heading.
// - A valid section is not returned as the complete changelog that becomes the
//   draft release body.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const {
  changelogReleaseNotes,
  readChangelogReleaseBody,
} = require("./ensure-draft-release.cjs");

const NOTES = "- **Fixed:** the old notes stay.";

function changelogFixture(eol = "\n") {
  return [
    "# ⬇️ Downloads",
    "",
    "## Changes in `v0.13.1:`",
    "",
    NOTES,
    "",
    "## Changes in `v0.13.0:`",
    "",
    "- **Added:** older notes stay.",
    "",
  ].join(eol);
}

test("release notes stop before the next heading with LF or CRLF", () => {
  for (const eol of ["\n", "\r\n"]) {
    assert.equal(
      changelogReleaseNotes(changelogFixture(eol), "0.13.1"),
      NOTES,
      `notes for ${JSON.stringify(eol)}`,
    );
  }
});

test("release notes run to the end of the file", () => {
  for (const eol of ["\n", "\r\n"]) {
    const changelog = [
      "# ⬇️ Downloads",
      "",
      "## Changes in `v0.13.1:`",
      "",
      NOTES,
    ].join(eol);
    assert.equal(changelogReleaseNotes(changelog, "0.13.1"), NOTES);
  }
});

test("another version's section does not satisfy the release lookup", () => {
  for (const version of ["0.13.1-beta.1", "0.13.10"]) {
    assert.throws(
      () => changelogReleaseNotes(changelogFixture(), version),
      /has no ## Changes in/,
    );
  }
});

test("absent, empty, and whitespace-only sections are rejected", () => {
  const absent = "# ⬇️ Downloads\n\n## Changes in `v0.13.0:`\n\n- older\n";
  assert.throws(() => changelogReleaseNotes(absent, "0.13.1"), /has no/);

  for (const eol of ["\n", "\r\n"]) {
    const emptySections = [
      // Heading only at EOF: the closing backtick must not count as notes.
      "## Changes in `v0.13.1:`",
      `## Changes in \`v0.13.1:\`${eol}${eol}${eol}`,
      // Next heading follows: the blank gap must not count as notes.
      `## Changes in \`v0.13.1:\`${eol}${eol}## Changes in \`v0.13.0:\`${eol}${eol}- older${eol}`,
    ];
    for (const changelog of emptySections) {
      assert.throws(
        () => changelogReleaseNotes(changelog, "0.13.1"),
        /is empty/,
        `empty section for ${JSON.stringify(eol)}`,
      );
    }
  }
});

test("draft release notes contain the complete changelog", () => {
  const packageJson = require("../package.json");
  const changelog = fs.readFileSync(
    path.join(__dirname, "..", "CHANGELOG.md"),
    "utf8",
  );
  const isBeta = /-beta\.\d+$/.test(packageJson.version);

  assert.equal(readChangelogReleaseBody(), changelog);
  assert.match(changelog, /^# ⬇️ Downloads$/m);
  assert.match(changelog, /^## ℹ️ Release Info$/m);
  if (isBeta) {
    assert.match(changelog, /^> \[!NOTE\]/);
    assert.match(changelog, /This is a beta build/);
  } else {
    // Stable keeps the beta banner commented out for the next beta cut.
    assert.match(changelog, /<!-- > \[!NOTE\]/);
    assert.doesNotMatch(changelog, /^> \[!NOTE\]/);
  }
});
