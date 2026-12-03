import { escapeHtml, getIconHtml } from "./utils.ts";

export type ToastType = "info" | "success" | "warning" | "error";

export interface ToastAction {
  label: string;
  /** Runs when the button is pressed; the toast is dismissed afterwards. */
  onClick: () => void;
}

export interface ToastOptions {
  type?: ToastType;
  /** Auto-dismiss delay in ms. Pass 0 to keep the toast until dismissed. */
  duration?: number;
  /** Optional inline action button (e.g. "Undo", "View"). */
  actionLabel?: string;
  onAction?: () => void;
  /** Ordered action buttons, e.g. "Show failed" and "Retry failed". */
  actions?: ToastAction[];
  /**
   * Stable identity for a toast the caller later dismisses with
   * `dismissToastById`. A toast with an id is never merged with a toast that
   * has a different id, even when the text matches.
   */
  id?: string;
  /**
   * Whether the × button is shown (default true). An in-flight operation that
   * owns its own Cancel passes false, so the only way out stays visible.
   */
  dismissible?: boolean;
  /**
   * Groups repeats of a recurring warning. While a toast with this key is
   * showing, a new call replaces its text and bumps its count instead of
   * adding a toast, so the stack keeps its earlier alerts.
   */
  key?: string;
}

const DEFAULT_DURATION: Record<ToastType, number> = {
  info: 4000,
  success: 4000,
  warning: 6000,
  error: 8000,
};

const TYPE_ICON: Record<ToastType, string> = {
  info: "info",
  success: "check-circle",
  warning: "alert-triangle",
  error: "alert-circle",
};

const MAX_VISIBLE = 4;
/**
 * A burst of identical errors must not keep resetting its own auto-dismiss
 * timer forever. The badge still counts every repeat, but only the first few
 * repeats refresh the countdown.
 */
const MAX_DEDUP_REFRESHES = 5;

interface ActiveToast {
  el: HTMLElement;
  key: string;
  id?: string;
  groupKey?: string;
  count: number;
  refreshCount: number;
  countEl: HTMLElement;
  msgEl: HTMLElement;
  /** 0 = sticky (persistent): exempt from auto-eviction so errors survive. */
  duration: number;
  remaining: number;
  pausedReasons: Set<"hover" | "focus">;
  timer?: ReturnType<typeof setTimeout>;
  timerStartedAt?: number;
  timerGeneration: number;
}

const active: ActiveToast[] = [];

function getRegion(): HTMLElement | null {
  let region = document.getElementById("toast-region");
  if (!region) {
    if (!document.body) return null;
    region = document.createElement("div");
    region.id = "toast-region";
    region.className = "toast-region";
    // Single live strategy: the region itself is NOT a live region. Each
    // toast carries its own role (status/alert), so screen readers announce
    // every toast exactly once instead of double-announcing (polite region +
    // alert) for errors/warnings.
    region.setAttribute("role", "region");
    region.setAttribute("aria-label", "Notifications");
    document.body.appendChild(region);
  }
  return region;
}

function clearTimer(toast: ActiveToast): void {
  toast.timerGeneration += 1;
  if (toast.timer !== undefined) {
    clearTimeout(toast.timer);
    toast.timer = undefined;
  }
  toast.timerStartedAt = undefined;
}

function armTimer(toast: ActiveToast): void {
  clearTimer(toast);
  if (
    toast.duration <= 0 ||
    toast.remaining <= 0 ||
    toast.pausedReasons.size > 0 ||
    !toast.el.isConnected
  ) {
    return;
  }

  const startedAt = Date.now();
  const generation = toast.timerGeneration;
  toast.timerStartedAt = startedAt;
  toast.timer = setTimeout(() => {
    if (toast.timerGeneration !== generation || toast.pausedReasons.size > 0) {
      return;
    }
    toast.timer = undefined;
    toast.timerStartedAt = undefined;
    toast.remaining = Math.max(
      0,
      toast.remaining - Math.max(0, Date.now() - startedAt),
    );
    if (toast.remaining <= 0) {
      dismissToast(toast.el);
    } else {
      // A timer can fire late under load. Continue with the unelapsed
      // remainder instead of dismissing early.
      armTimer(toast);
    }
  }, toast.remaining);
}

function removeFromActive(el: HTMLElement): ActiveToast | undefined {
  const idx = active.findIndex((t) => t.el === el);
  if (idx !== -1) {
    const [toast] = active.splice(idx, 1);
    clearTimer(toast);
    toast.pausedReasons.clear();
    return toast;
  }
  return undefined;
}

export function dismissToast(el: HTMLElement): void {
  removeFromActive(el);
  if (!el.isConnected) return;
  if (el.classList.contains("toast--leaving")) return;
  el.classList.add("toast--leaving");
  let removed = false;
  const finish = (): void => {
    if (removed) return;
    removed = true;
    el.remove();
  };
  el.addEventListener("animationend", finish, { once: true });
  // Fallback in case the leave animation never fires (e.g. reduced motion).
  setTimeout(finish, 240);
}

/** Dismisses the active toast(s) shown with `id`; does nothing if none. */
export function dismissToastById(id: string): void {
  for (const toast of active.filter((t) => t.id === id)) {
    dismissToast(toast.el);
  }
}

export interface ClearToastOptions {
  /** Keep sticky (duration 0) toasts mounted; transient toasts still leave. */
  preserveSticky?: boolean;
}

export function clearToasts(options: ClearToastOptions = {}): void {
  for (const toast of active.slice()) {
    if (options.preserveSticky && toast.duration <= 0) continue;
    dismissToast(toast.el);
  }
}

function setToastMessage(toast: ActiveToast, message: string): void {
  const text = toast.msgEl.firstChild;
  if (text) text.textContent = message;
}

function actionList(options: ToastOptions): ToastAction[] {
  const actions: ToastAction[] = [...(options.actions ?? [])];
  if (options.actionLabel && options.onAction) {
    actions.push({ label: options.actionLabel, onClick: options.onAction });
  }
  return actions;
}

/** Counts one more repeat on a toast, refreshing its timer a bounded number of times. */
function noteRepeat(
  region: HTMLElement,
  existing: ActiveToast,
  duration: number,
): void {
  existing.count += 1;
  existing.countEl.textContent = `\u00d7${existing.count}`;
  existing.countEl.hidden = false;
  // Re-inserting a node restarts its CSS entrance animation and blurs any
  // focused button inside it. Only move a repeat that is not already the
  // newest toast and does not hold focus.
  if (
    region.lastElementChild !== existing.el &&
    !existing.el.contains(document.activeElement)
  ) {
    region.appendChild(existing.el);
  }
  if (existing.refreshCount < MAX_DEDUP_REFRESHES) {
    existing.refreshCount += 1;
    existing.duration = duration;
    existing.remaining = duration;
    armTimer(existing);
  }
}

export function showToast(message: string, options: ToastOptions = {}): void {
  const region = getRegion();
  if (!region) return;

  // A view transition or test fixture can remove a region while a toast is
  // still tracked. Drop stale entries and their timers before looking for a
  // repeated message.
  for (const toast of active.slice()) {
    if (!toast.el.isConnected) removeFromActive(toast.el);
  }

  const type = options.type ?? "info";
  const requestedDuration = options.duration ?? DEFAULT_DURATION[type];
  const duration = Number.isFinite(requestedDuration)
    ? Math.max(0, requestedDuration)
    : DEFAULT_DURATION[type];
  const actions = actionList(options);
  // Actions are part of the identity: "Retry" and "Show failed" on the same
  // message are different user choices and must not be merged.
  const actionSignature = JSON.stringify(actions.map((action) => action.label));
  // The id is part of the identity so a progress toast is never folded into,
  // or folded with, a toast that merely shares its text.
  const key = JSON.stringify([
    type,
    message,
    actionSignature,
    options.id ?? null,
  ]);

  // A keyed toast absorbs every later call with its key: the text becomes the
  // latest message and the count shows how many arrived.
  const keyed =
    options.key === undefined
      ? undefined
      : active.find((t) => t.groupKey === options.key);
  if (keyed) {
    keyed.key = key;
    setToastMessage(keyed, message);
    noteRepeat(region, keyed, duration);
    return;
  }

  // Collapse repeats of the same message instead of stacking duplicates.
  const existing = active.find((t) => t.key === key);
  if (existing) {
    noteRepeat(region, existing, duration);
    return;
  }

  const el = document.createElement("div");
  el.className = `toast toast--${type}`;
  if (duration === 0) el.classList.add("toast--persistent");
  if (type === "error" || type === "warning") {
    el.setAttribute("role", "alert");
  } else {
    el.setAttribute("role", "status");
  }

  const actionButtons = actions
    .map(
      (action) =>
        `<button type="button" class="toast__action">${escapeHtml(action.label)}</button>`,
    )
    .join("");

  const closeButton =
    options.dismissible === false
      ? ""
      : `<button type="button" class="toast__close" aria-label="Dismiss notification">${getIconHtml("x", { className: "lucide-icon toast__close-svg", decorative: true })}</button>`;
  el.innerHTML =
    `<span class="toast__icon" aria-hidden="true">${getIconHtml(TYPE_ICON[type], { className: "lucide-icon toast__icon-svg", decorative: true })}</span>` +
    `<span class="toast__msg">${escapeHtml(message)}<span class="toast__count" hidden></span></span>` +
    `<span class="toast__actions">${actionButtons}</span>` +
    closeButton;

  const countEl = el.querySelector<HTMLElement>(".toast__count")!;
  const msgEl = el.querySelector<HTMLElement>(".toast__msg")!;
  el.querySelector<HTMLButtonElement>(".toast__close")?.addEventListener(
    "click",
    () => dismissToast(el),
  );
  el.querySelectorAll<HTMLButtonElement>(".toast__action").forEach(
    (button, index) => {
      const action = actions[index];
      button.addEventListener("click", () => {
        try {
          action.onClick();
        } finally {
          dismissToast(el);
        }
      });
    },
  );

  const toast: ActiveToast = {
    el,
    key,
    id: options.id,
    groupKey: options.key,
    count: 1,
    refreshCount: 0,
    countEl,
    msgEl,
    duration,
    remaining: duration,
    pausedReasons: new Set(),
    timerGeneration: 0,
  };

  const pause = (reason: "hover" | "focus"): void => {
    if (!active.includes(toast) || toast.pausedReasons.has(reason)) return;
    if (toast.pausedReasons.size === 0 && toast.timerStartedAt !== undefined) {
      toast.remaining = Math.max(
        0,
        toast.remaining - Math.max(0, Date.now() - toast.timerStartedAt),
      );
      clearTimer(toast);
    }
    toast.pausedReasons.add(reason);
  };

  const resume = (reason: "hover" | "focus"): void => {
    if (!toast.pausedReasons.delete(reason)) return;
    if (toast.pausedReasons.size === 0) {
      // Sticky toasts intentionally have no countdown. Their remaining value
      // is zero by design and must not turn a hover/focus transition into a
      // dismissal; only timed toasts expire here.
      if (toast.duration > 0 && toast.remaining <= 0) dismissToast(toast.el);
      else armTimer(toast);
    }
  };

  // One pointer family only. Registering both mouseenter and pointerenter
  // made a leave from one family resume the timer while the other still held
  // the toast hovered.
  el.addEventListener("mouseenter", () => pause("hover"));
  el.addEventListener("mouseleave", () => resume("hover"));
  el.addEventListener("focusin", () => pause("focus"));
  el.addEventListener("focusout", (event) => {
    const related = event.relatedTarget;
    if (!(related instanceof Node) || !el.contains(related)) {
      resume("focus");
    }
  });

  active.push(toast);
  region.appendChild(el);
  armTimer(toast);

  // Keep the stack bounded, but never auto-evict sticky (duration 0)
  // toasts: those are persistent errors/warnings the user must dismiss.
  // Evict the oldest auto-dismissing toast instead; only if every visible
  // toast is sticky does the oldest sticky give way to preserve the bound.
  while (active.length > MAX_VISIBLE) {
    const evictable = active.find((t) => t.duration > 0) ?? active[0];
    dismissToast(evictable.el);
  }
}
