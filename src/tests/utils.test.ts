import { afterEach, describe, expect, it, vi } from "vitest";
import { initializeIcons } from "../icons.ts";
import {
  plural,
  $,
  $$,
  findClosest,
  escapeHtml,
  safeHref,
  formatSize,
  formatDate,
  setFormatPreferences,
  basename,
  isEditableElement,
  getIconHtml,
  splitNameExt,
  joinPath,
  pathSeparator,
  friendlyError,
  safeFileName,
} from "../utils.ts";

describe("escapeHtml", () => {
  it("escapes ampersands", () => {
    expect(escapeHtml("foo & bar")).toBe("foo &amp; bar");
  });

  it("escapes angle brackets", () => {
    expect(escapeHtml("<script>")).toBe("&lt;script&gt;");
  });

  it("escapes quotes", () => {
    expect(escapeHtml(`"it's"`)).toBe("&quot;it&#39;s&quot;");
  });

  it("returns empty string unchanged", () => {
    expect(escapeHtml("")).toBe("");
  });

  it("handles already-escaped entities", () => {
    expect(escapeHtml("&amp;")).toBe("&amp;amp;");
  });
});

describe("safeHref", () => {
  it("passes through http URLs", () => {
    expect(safeHref("http://example.com")).toBe("http://example.com");
  });

  it("passes through https URLs", () => {
    expect(safeHref("https://example.com/path?q=1")).toBe(
      "https://example.com/path?q=1",
    );
  });

  it("blocks javascript: URLs", () => {
    expect(safeHref("javascript:alert(1)")).toBe("#");
  });

  it("blocks data: URLs", () => {
    expect(safeHref("data:text/html,<h1>hi</h1>")).toBe("#");
  });

  it("blocks empty string", () => {
    expect(safeHref("")).toBe("#");
  });

  it("escapes HTML entities in the URL", () => {
    expect(safeHref("https://example.com/?a=1&b=2")).toBe(
      "https://example.com/?a=1&amp;b=2",
    );
  });
});

describe("DOM helpers", () => {
  it("$ and $$ resolve elements and throw when not found", () => {
    document.body.innerHTML = `
      <div id="root">
        <button id="run-btn" class="run">Run</button>
      </div>
    `;
    expect($("run-btn").id).toBe("run-btn");
    const root = $("root");
    expect($$(".run", root).id).toBe("run-btn");
    expect(() => $("missing-id")).toThrow("Element #missing-id not found");
    expect(() => $$(".missing", root)).toThrow("No element matches: .missing");
  });

  it("findClosest and isEditableElement handle common targets", () => {
    document.body.innerHTML = `
      <div class="card">
        <button class="child">Go</button>
      </div>
      <input id="input-el" />
      <textarea id="textarea-el"></textarea>
    `;

    const button = document.querySelector(".child") as HTMLButtonElement;
    const event = new MouseEvent("click", { bubbles: true });
    Object.defineProperty(event, "target", {
      value: button,
      configurable: true,
    });
    expect(findClosest(event, ".card")).not.toBeNull();
    expect(findClosest(event, ".missing")).toBeNull();

    const inputEl = document.getElementById("input-el");
    const textareaEl = document.getElementById("textarea-el");
    expect(isEditableElement(inputEl)).toBe(true);
    expect(isEditableElement(textareaEl)).toBe(true);
    expect(isEditableElement(document.createElement("div"))).toBe(false);
    expect(isEditableElement(null)).toBe(false);
  });

  it("builds icons with escaped attributes", () => {
    expect(getIconHtml("upload")).toContain('data-icon="upload"');

    const decorative = getIconHtml("rocket", {
      className: `icon"bad`,
      alt: "",
    });
    expect(decorative).toContain('aria-hidden="true"');
    expect(decorative).toContain('class="icon&quot;bad"');

    const labeled = getIconHtml("rocket", {
      alt: "Rocket",
      decorative: false,
    });
    expect(labeled).toContain('role="img" aria-label="Rocket"');
    expect(labeled).not.toContain('aria-hidden="true"');
  });

  it("keeps a placeholder's id when it is swapped for an icon", () => {
    document.body.innerHTML = `<span id="bookmark-save-icon" class="lucide-icon" data-icon="bookmark"></span>`;
    initializeIcons();
    const icon = document.getElementById("bookmark-save-icon");
    expect(icon?.tagName.toLowerCase()).toBe("svg");
    expect(icon?.getAttribute("data-icon")).toBe("bookmark");
    document.body.innerHTML = "";
  });
});

describe("formatSize", () => {
  it("formats zero bytes", () => {
    expect(formatSize(0)).toBe("0 B");
  });

  it("formats negative as dash", () => {
    expect(formatSize(-1)).toBe("—");
  });

  it("formats bytes under 1 KB", () => {
    expect(formatSize(512)).toBe("512 B");
  });

  it("formats exact 1 KB", () => {
    expect(formatSize(1024)).toBe("1.0 KB");
  });

  it("formats megabytes", () => {
    expect(formatSize(1048576)).toBe("1.0 MB");
  });

  it("formats gigabytes", () => {
    expect(formatSize(1073741824)).toBe("1.0 GB");
  });

  it("formats terabytes", () => {
    expect(formatSize(1099511627776)).toBe("1.0 TB");
  });

  it("formats fractional sizes", () => {
    expect(formatSize(1536)).toBe("1.5 KB");
  });
});

describe("formatDate", () => {
  it("returns dash for empty string", () => {
    expect(formatDate("")).toBe("—");
  });

  it("returns the original string for garbage input", () => {
    expect(formatDate("not-a-date")).toBe("not-a-date");
  });

  it("formats a valid ISO date", () => {
    const result = formatDate("2024-01-15T10:30:00Z");
    expect(result).not.toBe("—");
    expect(result).not.toBe("2024-01-15T10:30:00Z");
    expect(result).toContain("2024");
  });
});

describe("basename", () => {
  it("extracts filename from a path", () => {
    expect(basename("folder/subfolder/file.txt")).toBe("file.txt");
  });

  it("returns the key when no slashes", () => {
    expect(basename("file.txt")).toBe("file.txt");
  });

  it("handles folder keys with trailing slash", () => {
    expect(basename("folder/subfolder/")).toBe("subfolder/");
  });

  it("handles root-level folder", () => {
    expect(basename("myfolder/")).toBe("myfolder/");
  });

  it("handles deeply nested path", () => {
    expect(basename("a/b/c/d/e/f.txt")).toBe("f.txt");
  });

  it("handles empty string", () => {
    expect(basename("")).toBe("");
  });
});

describe("safeFileName", () => {
  it("keeps ordinary names on macOS and Linux", () => {
    expect(safeFileName("photos/cat.jpg", "macos")).toBe("cat.jpg");
    expect(safeFileName("photos/cat.jpg", "linux")).toBe("cat.jpg");
  });

  it("encodes dot segments that would traverse directories", () => {
    expect(safeFileName("a/..", "linux")).toBe("%2E%2E");
    expect(safeFileName("a/.", "macos")).toBe("%2E");
    expect(safeFileName("a/..", "windows")).toBe("%2E%2E");
  });

  it("percent-encodes Windows-illegal characters injectively", () => {
    expect(safeFileName('a<b>c:d"e|f?g*h.txt', "windows")).toBe(
      "a%3Cb%3Ec%3Ad%22e%7Cf%3Fg%2Ah.txt",
    );
    expect(safeFileName("back\\slash.txt", "windows")).toBe("back%5Cslash.txt");
    expect(safeFileName("100%.txt", "windows")).toBe("100%25.txt");
  });

  it("encodes trailing dots and spaces and reserved device names", () => {
    expect(safeFileName("report.", "windows")).toBe("report%2E");
    expect(safeFileName("report ", "windows")).toBe("report%20");
    expect(safeFileName("CON.txt", "windows")).toBe("%43ON.txt");
    expect(safeFileName("lpt9", "windows")).toBe("%6Cpt9");
  });

  it("keeps names portable when the folder is later used from Windows (M10)", () => {
    expect(safeFileName("a:b.txt", "macos")).toBe("a%3Ab.txt");
    expect(safeFileName("what?.txt", "linux")).toBe("what%3F.txt");
    expect(safeFileName("report.", "macos")).toBe("report%2E");
    expect(safeFileName("NUL.txt", "linux")).toBe("%4EUL.txt");
    expect(safeFileName("100%.txt", "macos")).toBe("100%25.txt");
  });

  it("folds Unicode to NFC", () => {
    expect(safeFileName("cafe\u0301.txt", "macos")).toBe("caf\u00e9.txt");
  });
});

describe("splitNameExt", () => {
  it("splits a normal filename", () => {
    expect(splitNameExt("photo.jpg")).toEqual({ stem: "photo", ext: ".jpg" });
  });

  it("splits a filename with multiple dots", () => {
    expect(splitNameExt("archive.tar.gz")).toEqual({
      stem: "archive.tar",
      ext: ".gz",
    });
  });

  it("returns no extension for dotfiles", () => {
    expect(splitNameExt(".gitignore")).toEqual({
      stem: ".gitignore",
      ext: "",
    });
  });

  it("returns no extension for files without one", () => {
    expect(splitNameExt("Makefile")).toEqual({ stem: "Makefile", ext: "" });
  });

  it("returns no extension for trailing dot", () => {
    expect(splitNameExt("file.")).toEqual({ stem: "file.", ext: "" });
  });

  it("handles empty string", () => {
    expect(splitNameExt("")).toEqual({ stem: "", ext: "" });
  });
});

describe("pathSeparator", () => {
  it("returns backslash for windows", () => {
    expect(pathSeparator("windows")).toBe("\\");
  });

  it("returns forward slash for macos", () => {
    expect(pathSeparator("macos")).toBe("/");
  });

  it("returns forward slash for linux", () => {
    expect(pathSeparator("linux")).toBe("/");
  });

  it("returns forward slash for unknown platform", () => {
    expect(pathSeparator("")).toBe("/");
  });
});

describe("joinPath", () => {
  it("joins with forward slash on macOS", () => {
    expect(joinPath("/Users/test/Downloads", "file.txt", "macos")).toBe(
      "/Users/test/Downloads/file.txt",
    );
  });

  it("joins with backslash on Windows", () => {
    expect(joinPath("C:\\Users\\test\\Downloads", "file.txt", "windows")).toBe(
      "C:\\Users\\test\\Downloads\\file.txt",
    );
  });

  it("strips trailing forward slash from base", () => {
    expect(joinPath("/Users/test/Downloads/", "file.txt", "macos")).toBe(
      "/Users/test/Downloads/file.txt",
    );
  });

  it("strips trailing backslash from base", () => {
    expect(joinPath("C:\\Users\\test\\", "file.txt", "windows")).toBe(
      "C:\\Users\\test\\file.txt",
    );
  });

  it("strips multiple trailing slashes", () => {
    expect(joinPath("/Users/test///", "file.txt", "linux")).toBe(
      "/Users/test/file.txt",
    );
  });

  it("handles base with mixed separators on Windows", () => {
    expect(joinPath("C:/Users/test/", "file.txt", "windows")).toBe(
      "C:/Users/test\\file.txt",
    );
  });
});

describe("friendlyError", () => {
  it("maps 403 errors", () => {
    expect(friendlyError("403 Forbidden")).toBe(
      "Access denied. Check your credentials and permissions.",
    );
  });

  it("maps 404 errors", () => {
    expect(friendlyError("NoSuchBucket: bucket-name")).toBe(
      "Resource not found. It may have been deleted or moved.",
    );
  });

  it("maps timeout errors", () => {
    expect(friendlyError("ETIMEDOUT")).toBe(
      "Request timed out. Check your network connection and endpoint.",
    );
  });

  it("maps network errors", () => {
    expect(friendlyError("ECONNREFUSED")).toBe(
      "Network error. Verify the endpoint URL and your internet connection.",
    );
  });

  it("maps 401 authentication errors", () => {
    expect(friendlyError("InvalidAccessKeyId")).toBe(
      "Authentication failed. Verify your access key and secret key.",
    );
  });

  it("maps 500 server errors", () => {
    expect(friendlyError("500 InternalError")).toBe(
      "Server error. The storage service may be experiencing issues.",
    );
  });

  it("maps rate limiting errors", () => {
    expect(friendlyError("429 TooManyRequests")).toBe(
      "Rate limited. Too many requests \u2014 wait a moment and try again.",
    );
  });

  it("passes through unknown errors unchanged", () => {
    expect(friendlyError("something unexpected happened")).toBe(
      "something unexpected happened",
    );
  });

  it("converts non-string errors to string", () => {
    expect(friendlyError(new Error("403 Forbidden"))).toBe(
      "Access denied. Check your credentials and permissions.",
    );
  });
});

describe("plural", () => {
  it("uses the singular form for exactly one", () => {
    expect(plural(1, "file")).toBe("1 file");
  });

  it("appends s for zero and many", () => {
    expect(plural(0, "file")).toBe("0 files");
    expect(plural(2, "transfer")).toBe("2 transfers");
  });

  it("accepts an irregular plural form", () => {
    expect(plural(3, "entry", "entries")).toBe("3 entries");
    expect(plural(1, "entry", "entries")).toBe("1 entry");
  });

  it("groups large counts with the user's locale", () => {
    expect(plural(1000, "file")).toBe(`${(1000).toLocaleString()} files`);
  });
});

describe("isEditableElement text-entry controls", () => {
  it("treats checkboxes, radios and buttons as non-typing controls", () => {
    for (const type of ["checkbox", "radio", "button", "range", "file"]) {
      const input = document.createElement("input");
      input.type = type;
      expect(isEditableElement(input), type).toBe(false);
    }
  });

  it("keeps text-entry inputs editable", () => {
    for (const type of [
      "text",
      "search",
      "email",
      "url",
      "password",
      "number",
    ]) {
      const input = document.createElement("input");
      input.type = type;
      expect(isEditableElement(input), type).toBe(true);
    }
    expect(isEditableElement(document.createElement("input"))).toBe(true);
  });
});

describe("friendlyError internal failures", () => {
  const generic =
    "Something went wrong talking to the app backend. Try again; details are in the activity log.";

  it("replaces JavaScript runtime errors with a generic sentence", () => {
    expect(
      friendlyError(
        new TypeError("Cannot read properties of undefined (reading 'bucket')"),
      ),
    ).toBe(generic);
    expect(friendlyError("x is not a function")).toBe(generic);
    expect(friendlyError("ReferenceError: foo is not defined")).toBe(generic);
  });

  it("replaces unexpected response shapes with a generic sentence", () => {
    expect(friendlyError("Unexpected response shape")).toBe(generic);
  });

  it("keeps ordinary backend messages that have no mapping", () => {
    expect(friendlyError("Bucket policy rejected the request")).toBe(
      "Bucket policy rejected the request",
    );
  });

  it("hides raw TypeError-family instances rather than showing their text", () => {
    expect(
      friendlyError(
        new TypeError("Cannot convert undefined or null to object"),
      ),
    ).toBe(generic);
    expect(friendlyError(new RangeError("Invalid array length"))).toBe(generic);
    expect(friendlyError(new SyntaxError("Unexpected token } in JSON"))).toBe(
      generic,
    );
  });
});

describe("friendlyError SFTP timeouts", () => {
  it("keeps structured phase timeouts from the SFTP backend", () => {
    expect(friendlyError("Timed out resolving the host.")).toBe(
      "Timed out resolving the host.",
    );
    expect(friendlyError("Timed out during the SSH handshake")).toBe(
      "Timed out during the SSH handshake",
    );
  });

  it("still maps S3-style timeouts to the generic endpoint wording", () => {
    expect(friendlyError("Request timed out")).toBe(
      "Request timed out. Check your network connection and endpoint.",
    );
  });
});

describe("display format preferences", () => {
  afterEach(() => {
    setFormatPreferences({ sizeUnits: "binary", dateFormat: "locale" });
    vi.useRealTimers();
  });

  it("keeps the default size output byte-for-byte", () => {
    setFormatPreferences({ sizeUnits: "binary", dateFormat: "locale" });
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(4608)).toBe("4.5 KB");
    expect(formatSize(1048576)).toBe("1.0 MB");
  });

  it("decimal size units divide by 1000 and keep KB labels", () => {
    setFormatPreferences({ sizeUnits: "decimal", dateFormat: "locale" });
    expect(formatSize(0)).toBe("0 B");
    expect(formatSize(999)).toBe("999 B");
    expect(formatSize(1500)).toBe("1.5 KB");
    expect(formatSize(1990)).toBe("2.0 KB");
    expect(formatSize(4608)).toBe("4.6 KB");
    expect(formatSize(1_000_000_000)).toBe("1.0 GB");
    expect(formatSize(-1)).toBe("\u2014");
  });

  it("IEC size units divide by 1024 and label KiB and MiB", () => {
    setFormatPreferences({ sizeUnits: "iec", dateFormat: "locale" });
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(1536)).toBe("1.5 KiB");
    expect(formatSize(1048576)).toBe("1.0 MiB");
  });

  it("ISO date format prints local YYYY-MM-DD HH:mm", () => {
    setFormatPreferences({ sizeUnits: "binary", dateFormat: "iso" });
    const iso = new Date(2024, 0, 15, 9, 5).toISOString();
    expect(formatDate(iso)).toBe("2024-01-15 09:05");
    expect(formatDate("")).toBe("\u2014");
    expect(formatDate("not-a-date")).toBe("not-a-date");
  });

  it("relative date format reads recent times and falls back past seven days", () => {
    setFormatPreferences({ sizeUnits: "binary", dateFormat: "relative" });
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2024, 0, 15, 12, 0));
    expect(formatDate(new Date(2024, 0, 15, 11, 57).toISOString())).toBe(
      "3 min ago",
    );
    expect(formatDate(new Date(2024, 0, 15, 11, 59, 30).toISOString())).toBe(
      "just now",
    );
    expect(formatDate(new Date(2024, 0, 15, 10, 0).toISOString())).toBe(
      "2 h ago",
    );
    expect(formatDate(new Date(2024, 0, 12, 12, 0).toISOString())).toBe(
      "3 d ago",
    );
    const old = new Date(2024, 0, 1, 12, 0);
    setFormatPreferences({ sizeUnits: "binary", dateFormat: "locale" });
    const localeText = formatDate(old.toISOString());
    setFormatPreferences({ sizeUnits: "binary", dateFormat: "relative" });
    expect(formatDate(old.toISOString())).toBe(localeText);
  });
});
