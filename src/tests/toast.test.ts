import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showToast, clearToasts, dismissToastById } from "../toast.ts";

function region(): HTMLElement | null {
  return document.getElementById("toast-region");
}

function toasts(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".toast"));
}

describe("toast notifications", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = `<div id="toast-region" class="toast-region"></div>`;
  });

  afterEach(() => {
    clearToasts();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("renders a toast with the message and type class", () => {
    showToast("Saved", { type: "success" });
    const els = toasts();
    expect(els).toHaveLength(1);
    expect(els[0].classList.contains("toast--success")).toBe(true);
    expect(els[0].querySelector(".toast__msg")?.textContent).toContain("Saved");
    expect(els[0].getAttribute("role")).toBe("status");
    expect(els[0].querySelector(".toast__close svg")).not.toBeNull();
  });

  it("marks error and warning toasts as alerts", () => {
    showToast("Boom", { type: "error" });
    expect(toasts()[0].getAttribute("role")).toBe("alert");
  });

  it("collapses duplicate messages into a single counted toast", () => {
    showToast("Same", { type: "info" });
    showToast("Same", { type: "info" });
    showToast("Same", { type: "info" });
    const els = toasts();
    expect(els).toHaveLength(1);
    const count = els[0].querySelector<HTMLElement>(".toast__count");
    expect(count?.hidden).toBe(false);
    expect(count?.textContent).toBe("\u00d73");
  });

  it("auto-dismisses after the given duration", () => {
    showToast("Bye", { type: "info", duration: 1000 });
    expect(toasts()).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    // Leave animation fallback timer removes the node.
    vi.advanceTimersByTime(240);
    expect(toasts()).toHaveLength(0);
  });

  it("pauses for hover and resumes with the remaining timeout", () => {
    showToast("Wait", { type: "info", duration: 1000 });
    const toast = toasts()[0];
    vi.advanceTimersByTime(300);
    toast.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    vi.advanceTimersByTime(700);
    expect(toasts()).toHaveLength(1);

    toast.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    vi.advanceTimersByTime(699);
    expect(toasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(240);
    expect(toasts()).toHaveLength(0);
  });

  it("keeps the timer paused while focus and hover overlap", () => {
    showToast("Interact", { type: "info", duration: 1000 });
    const toast = toasts()[0];
    const close = toast.querySelector<HTMLButtonElement>(".toast__close")!;
    vi.advanceTimersByTime(300);
    close.focus();
    toast.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    vi.advanceTimersByTime(700);
    close.blur();
    vi.advanceTimersByTime(700);
    expect(toasts()).toHaveLength(1);

    toast.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    vi.advanceTimersByTime(699);
    expect(toasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(240);
    expect(toasts()).toHaveLength(0);
  });

  it("keeps sticky toasts when duration is 0", () => {
    showToast("Stay", { type: "info", duration: 0 });
    vi.advanceTimersByTime(60000);
    expect(toasts()).toHaveLength(1);
  });

  it("keeps sticky toasts through hover and focus transitions", () => {
    showToast("Stay interactive", { type: "info", duration: 0 });
    const toast = toasts()[0];
    const close = toast.querySelector<HTMLButtonElement>(".toast__close")!;

    close.focus();
    toast.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    close.blur();
    toast.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    vi.advanceTimersByTime(60000);

    expect(toasts()).toHaveLength(1);
  });

  it("keeps a repeated toast sticky while it is paused", () => {
    showToast("Repeat me", { type: "info", duration: 1000 });
    const toast = toasts()[0];
    const close = toast.querySelector<HTMLButtonElement>(".toast__close")!;

    close.focus();
    vi.advanceTimersByTime(300);
    showToast("Repeat me", { type: "info", duration: 0 });
    close.blur();
    vi.advanceTimersByTime(60000);

    expect(toasts()).toHaveLength(1);
    expect(toast.querySelector<HTMLElement>(".toast__count")?.textContent).toBe(
      "×2",
    );
  });

  it("dismisses via the close button", () => {
    showToast("Close me", { type: "info" });
    const closeBtn =
      toasts()[0].querySelector<HTMLButtonElement>(".toast__close");
    closeBtn?.click();
    vi.advanceTimersByTime(240);
    expect(toasts()).toHaveLength(0);
  });

  it("invokes the action callback and dismisses", () => {
    const onAction = vi.fn();
    showToast("Undo?", { type: "info", actionLabel: "Undo", onAction });
    const actionBtn =
      toasts()[0].querySelector<HTMLButtonElement>(".toast__action");
    actionBtn?.click();
    expect(onAction).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(240);
    expect(toasts()).toHaveLength(0);
  });

  it("caps auto-dismissing toasts", () => {
    for (let i = 0; i < 8; i += 1) {
      showToast(`Message ${i}`, { type: "info" });
    }
    // Let the leave-animation fallback remove the dropped (oldest) toasts.
    vi.advanceTimersByTime(240);
    expect(toasts().length).toBeLessThanOrEqual(4);
  });

  it("never auto-evicts sticky toasts to make room", () => {
    showToast("Sticky A", { type: "error", duration: 0 });
    showToast("Sticky B", { type: "error", duration: 0 });
    for (let i = 0; i < 6; i += 1) {
      showToast(`Transient ${i}`, { type: "info" });
    }
    vi.advanceTimersByTime(240);
    const texts = toasts().map((el) => el.textContent ?? "");
    expect(texts.some((t) => t.includes("Sticky A"))).toBe(true);
    expect(texts.some((t) => t.includes("Sticky B"))).toBe(true);
  });

  it("lazily creates the region if missing", () => {
    region()?.remove();
    expect(region()).toBeNull();
    showToast("Hello");
    expect(region()).not.toBeNull();
    expect(toasts()).toHaveLength(1);
  });

  // Failure-mode inventory for repeated toasts (dedup branch of showToast):
  // 1. Re-appending a repeat that is already newest restarts the toast-in
  //    CSS animation, so the toast visibly replays its entrance.
  // 2. Re-appending a toast that holds focus blurs its Dismiss/action button,
  //    dropping keyboard focus.
  // 3. Re-appending an older repeat must still move it to the end (newest).
  it("does not re-insert a repeated toast that is already newest", () => {
    showToast("Newest", { type: "info" });
    const el = region()!;
    const observer = new MutationObserver(() => {});
    observer.observe(el, { childList: true });
    showToast("Newest", { type: "info" });
    const records = observer.takeRecords();
    observer.disconnect();

    expect(records).toHaveLength(0);
    expect(
      toasts()[0].querySelector<HTMLElement>(".toast__count")?.textContent,
    ).toBe("×2");
  });

  it("keeps focus on a toast button when a repeat arrives", () => {
    showToast("Focused", { type: "info" });
    showToast("Other", { type: "info" });
    const first = toasts()[0];
    const close = first.querySelector<HTMLButtonElement>(".toast__close")!;
    close.focus();

    showToast("Focused", { type: "info" });

    expect(document.activeElement).toBe(close);
  });

  it("still moves a repeated older toast to the end when nothing is focused", () => {
    showToast("First", { type: "info" });
    showToast("Second", { type: "info" });
    const first = toasts()[0];

    showToast("First", { type: "info" });

    expect(region()!.lastElementChild).toBe(first);
  });

  // Failure-mode inventory for id toasts (written before the implementation):
  // 1. A toast with an id merges into a same-text toast without an id, so the
  //    id-bearing progress toast loses its own identity and Cancel button.
  // 2. dismissToastById removes a toast whose id does not match, or none.
  // 3. An unknown id throws or dismisses an unrelated toast.
  it("does not merge an id toast with a same-text toast", () => {
    showToast("Deleting 2 folders…", { type: "info", duration: 0 });
    showToast("Deleting 2 folders…", {
      type: "info",
      duration: 0,
      id: "progress",
    });

    expect(toasts()).toHaveLength(2);
    const counts = toasts().map(
      (el) => el.querySelector<HTMLElement>(".toast__count")?.hidden,
    );
    expect(counts).toEqual([true, true]);
  });

  it("dismissToastById removes only the toast with that id", () => {
    showToast("Working", { type: "info", duration: 0, id: "job-a" });
    showToast("Working", { type: "info", duration: 0, id: "job-b" });
    showToast("Other", { type: "info", duration: 0 });

    dismissToastById("job-a");
    vi.advanceTimersByTime(240);

    const texts = toasts().map(
      (el) => el.querySelector(".toast__msg")?.textContent ?? "",
    );
    expect(toasts()).toHaveLength(2);
    expect(texts.filter((t) => t.includes("Working"))).toHaveLength(1);
    expect(texts.some((t) => t.includes("Other"))).toBe(true);
  });

  it("dismissToastById with an unknown id is a no-op", () => {
    showToast("Stay", { type: "info", duration: 0 });
    showToast("Stay too", { type: "info", duration: 0, id: "known" });

    expect(() => dismissToastById("missing")).not.toThrow();
    vi.advanceTimersByTime(240);

    expect(toasts()).toHaveLength(2);
  });

  it("a reused id dismisses only the toast that currently holds it", () => {
    showToast("First run", { type: "info", duration: 0, id: "progress" });
    dismissToastById("progress");
    vi.advanceTimersByTime(240);
    showToast("Second run", { type: "info", duration: 0, id: "progress" });

    dismissToastById("progress");
    vi.advanceTimersByTime(240);

    expect(toasts()).toHaveLength(0);
  });

  /*
   * Failure modes, written before the change:
   * - A non-dismissible in-flight toast still shows a × that removes the only
   *   Cancel control while the operation keeps running (M-28).
   * - Repeated sticky warnings with the same key stack, and each new one
   *   pushes earlier sticky alerts out of the four-toast bound (L-18).
   */
  it("omits the dismiss button when the caller marks the toast non-dismissible", () => {
    showToast("Deleting 2 folders…", {
      type: "info",
      duration: 0,
      dismissible: false,
      actionLabel: "Cancel",
      onAction: () => undefined,
    });

    const [el] = toasts();
    expect(el.querySelector(".toast__close")).toBeNull();
    expect(
      Array.from(el.querySelectorAll<HTMLButtonElement>(".toast__action")).map(
        (button) => button.textContent,
      ),
    ).toEqual(["Cancel"]);
  });

  it("keeps the dismiss button on a toast that does not opt out", () => {
    showToast("Deleting 2 folders…", { type: "info", duration: 0 });
    expect(toasts()[0].querySelector(".toast__close")).not.toBeNull();
  });

  it("folds repeated toasts with one key into a single toast that shows the latest text", () => {
    showToast("First leftover file", {
      type: "warning",
      duration: 0,
      key: "sftp-leftovers",
    });
    showToast("Second leftover file", {
      type: "warning",
      duration: 0,
      key: "sftp-leftovers",
    });
    showToast("Third leftover file", {
      type: "warning",
      duration: 0,
      key: "sftp-leftovers",
    });

    const els = toasts();
    expect(els).toHaveLength(1);
    expect(els[0].querySelector(".toast__msg")?.textContent).toContain(
      "Third leftover file",
    );
    expect(els[0].querySelector(".toast__count")?.textContent).toBe("×3");
  });

  it("does not let a keyed warning run evict earlier sticky alerts", () => {
    showToast("Unrelated sticky error", { type: "error", duration: 0 });
    for (let i = 0; i < 6; i += 1) {
      showToast(`Leftover ${i}`, {
        type: "warning",
        duration: 0,
        key: "sftp-leftovers",
      });
    }

    const texts = toasts().map(
      (el) => el.querySelector(".toast__msg")?.textContent ?? "",
    );
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain("Unrelated sticky error");
    expect(texts[1]).toContain("Leftover 5");
  });

  it("starts a new toast once the keyed toast has been dismissed", () => {
    showToast("Old leftover", {
      type: "warning",
      duration: 0,
      key: "sftp-leftovers",
    });
    toasts()[0].querySelector<HTMLButtonElement>(".toast__close")?.click();
    vi.advanceTimersByTime(240);
    showToast("New leftover", {
      type: "warning",
      duration: 0,
      key: "sftp-leftovers",
    });

    const els = toasts();
    expect(els).toHaveLength(1);
    expect(els[0].querySelector(".toast__count")?.hasAttribute("hidden")).toBe(
      true,
    );
  });
});
