import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Failure mode: a <button> with no type attribute defaults to type="submit".
 * Inside any form, a stray click then submits the form, which can start a
 * connect or a save the user never asked for. Every button in index.html must
 * state its type explicitly.
 */

const INDEX_HTML = readFileSync(
  path.resolve(import.meta.dirname, "..", "index.html"),
  "utf8",
);

const ALLOWED_TYPES = new Set(["button", "submit", "reset"]);

describe("index.html buttons", () => {
  it("gives every <button> an explicit type of button, submit, or reset", () => {
    const doc = new DOMParser().parseFromString(INDEX_HTML, "text/html");
    const offenders = Array.from(doc.querySelectorAll("button"))
      .filter((button) => !ALLOWED_TYPES.has(button.getAttribute("type") ?? ""))
      .map((button) => button.id || button.className || "(no id or class)");

    expect(
      offenders,
      `buttons without an explicit type: ${offenders.join(", ")}`,
    ).toEqual([]);
  });
});
