import {
  state,
  dom,
  beginTabTransition,
  endTabTransition,
  invalidateTabTransition,
  isTabTransitionActive,
  ownsTabTransition,
  setTabLocationBlocked,
} from "./state.ts";
import { invoke } from "./ipc.ts";
import {
  connect,
  connectSftp,
  disconnect,
  saveConnection,
  saveSftpConnection,
  refreshBuckets,
  currentConnectionGeneration,
  finishConnecting,
  isConnectionAccessLocked,
  cancelSftpConnectInFlight,
  cancelObjectListing,
  CONNECTION_MEMORY_STORAGE_KEY,
  connectionMemoryKey,
  forgetConnectionLocation,
  type SftpConnectCallbacks,
  type SftpConnectOutcome,
  type SftpConnectParams,
  type SftpSavedConnectionInput,
} from "./connection.ts";
import {
  formatSftpEndpoint,
  isSftpAuthMethod,
  isSftpConnectionLost,
  looksLikeSftpEndpoint,
  parseSftpEndpoint,
  sftpFailureFocusTarget,
  sftpHomeFallbackMessage,
  sftpKeyFromPath,
  sftpVirtualBucket,
  type SftpAuthMethod,
  type SftpSettings,
} from "./sftp.ts";
import { pickSshPrivateKey } from "./sftp-commands.ts";
import {
  closeSftpConnectDialogs,
  promptSftpHostKeyTrust,
  promptSftpKeyboardInteractive,
  type SftpConnectPurpose,
} from "./sftp-connect-dialogs.ts";
import {
  renderBucketList,
  renderBucketListSkeleton,
  selectBucket,
  reportNavFailure,
  showEmptyState,
  clearSelection,
  clearNavHistory,
  currentNavigationGeneration,
  prepareTabListingRestore,
  readLastBucket,
  readSavedSortPreference,
  type SortPreference,
  navigateToFolder,
  captureNavHistory,
  restoreNavHistory,
  renderObjectTable,
  setListingSort,
  updateFilterClearButton,
} from "./browser.ts";
import {
  bindTab,
  getActiveTab,
  sameIdentity,
  setActiveTab,
  setTabSettled,
  setTabView,
  tabIsLive,
  type TabFormDraft,
  type TabIdentity,
  type TabView,
} from "./tabs.ts";
import {
  addBookmark,
  getBookmarks,
  getBookmarkLoadError,
  renderBookmarkList,
  isEndpointBookmarked,
  removeBookmark,
  suggestBookmarkName,
  updateBookmark,
  type Bookmark,
  type BookmarkPatch,
  type SftpBookmarkPatch,
} from "./bookmarks.ts";
import { friendlyError, isLocalEndpoint, plural, escapeHtml } from "./utils.ts";
import { logActivity } from "./activity-log.ts";
import { setStatus } from "./app-status.ts";
import { reportAsyncActionFailure } from "./async-action-report.ts";
import { clearFilterInputDebounce, setSidebarOpen } from "./app-layout.ts";
import { requestCloseInspector, setInspectorOpen } from "./inspector.ts";
import { showConfirm, showPrompt } from "./dialogs.ts";
import { showToast } from "./toast.ts";
import { openSettingsModal } from "./settings.ts";
import {
  recoverPendingTransfers,
  resumeRecoveredTransfersAfterConnect,
} from "./transfers.ts";

/** One user-initiated connect. Cancel flips `cancelled` so the flow discards its result. */
interface ConnectAttempt {
  cancelled: boolean;
  /** Session published by connect(), once it resolves. */
  sessionId: string;
  /** Releases this attempt's tab-ownership reservation immediately on Cancel. */
  releaseWork?: () => void;
}

const CREDENTIAL_FIELD_IDS = [
  "conn-endpoint",
  "conn-region",
  "conn-r2-account",
  "conn-access-key",
  "conn-secret-key",
  "conn-session-token",
  "conn-sftp-host",
  "conn-sftp-port",
  "conn-sftp-username",
  "conn-sftp-auth",
  "conn-sftp-password",
  "conn-sftp-passphrase",
  "conn-sftp-key-choose",
];

/**
 * Add or remove one id in a field's aria-describedby. Other ids (such as a hint)
 * stay, so an error never overwrites the field's own description.
 */
function setDescribedByToken(
  field: Element,
  token: string,
  present: boolean,
): void {
  const tokens = (field.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter((t) => t !== "" && t !== token);
  if (present) tokens.push(token);
  if (tokens.length > 0) {
    field.setAttribute("aria-describedby", tokens.join(" "));
  } else {
    field.removeAttribute("aria-describedby");
  }
}

let pendingConnectAttempt: ConnectAttempt | null = null;
/**
 * A connect or saved-connection switch owns the form and the active tab from
 * its first synchronous line through teardown, proof checks, and the bind. A
 * tab change in that window would bind the result to the wrong tab.
 */
let connectionWorkDepth = 0;

function beginConnectionWork(): () => void {
  connectionWorkDepth += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    connectionWorkDepth = Math.max(0, connectionWorkDepth - 1);
  };
}

/**
 * Real busy signals for tab actions. A disabled form control is presentation,
 * not authority; this stays true while a teardown or secret proof is pending.
 */
export function isConnectionWorkInFlight(): boolean {
  return (
    connectionWorkDepth > 0 ||
    state.connecting ||
    testConnectionInFlight ||
    formDisabledByWork
  );
}
/** Access key of the live session; identifies the active saved connection. */
let connectedAccessKey = "";
/**
 * Non-secret connection name typed on the tab that opened the live session.
 * Restored to that tab's form on disconnect, never to another tab's.
 */
let connectedTabName: { tabId: string; name: string } | null = null;
/**
 * Proof of the secret the live session was opened with; set and cleared with
 * connectedAccessKey. Null when the session has no secret or no proof exists.
 */
let liveSecretProof: Promise<LiveSecretProof | null> | null = null;
/** Startup or explicit lock: saved connections are unavailable until unlocked. */
let savedConnectionsLocked = false;
let unlockHandler: (() => Promise<boolean>) | null = null;
/** Manual Lock now flow shared with Settings; registered by app-init. */
let lockNowHandler: (() => Promise<void>) | null = null;
/** Opens a workspace tab for the switcher's "New…" item; registered by app-tabs. */
let newTabHandler: (() => void) | null = null;

/** Dispatched when the tab strip may need to re-render (surface or bookmark bar changed). */
export const TABS_SURFACE_EVENT = "s3-sidekick:tabs-surface";

/** Which backend the connect form is set up for. S3 is the default. */
export type ConnectionProtocol = "s3" | "sftp";

/**
 * A private key held for the SFTP form. The key text lives in memory only: it
 * is never written to the DOM, a log, or a status line. `encrypted` is null for
 * a saved key, whose encryption the form cannot read back.
 */
interface SftpFormKey {
  keyText: string;
  label: string;
  algorithm: string;
  encrypted: boolean | null;
}

/** Everything the SFTP part of the form holds, read or written as one unit. */
interface SftpFormValues {
  host: string;
  port: string;
  username: string;
  auth: SftpAuthMethod;
  password: string;
  passphrase: string;
  key: SftpFormKey | null;
}

/** The host key this view last learned for one SFTP endpoint and user. */
export interface LastSftpPin {
  endpoint: string;
  username: string;
  hostKey: string;
}

/** Shape of a saved connection, as loadConnection() returns it. */
export interface SavedConnectionRecord {
  endpoint: string;
  region: string;
  access_key: string;
  secret_key: string;
  session_token?: string;
  protocol?: "sftp";
  sftp?: SftpSettings;
}

/** The key the SFTP form holds right now, or null. Cleared on protocol switch and lock. */
let sftpFormKey: SftpFormKey | null = null;
/** The host key pinned by the last saved SFTP record, when it is still in view. */
let lastSftpPin: LastSftpPin | null = null;
/** True while the form is disabled by a connect, test, or save in flight. */
let formDisabledByWork = false;
const USER_CANCELLED_CONNECT = "Connection cancelled";

/**
 * One explanation for locked saved connections. The connect screen sidebar,
 * header switcher and reconnect card all use this copy.
 */
const LOCKED_SAVED_CONNECTIONS_MESSAGE =
  "Saved connections stay unavailable until you unlock encrypted storage with your password.";

export function awsRegionalEndpoint(region: string): string {
  const trimmed = region.trim() || "us-east-1";
  return `https://s3.${trimmed}.amazonaws.com`;
}

export function getConnectionInputs() {
  const endpoint = (
    document.getElementById("conn-endpoint") as HTMLInputElement
  ).value.trim();
  const region = (
    document.getElementById("conn-region") as HTMLInputElement
  ).value.trim();
  const accessKey = (
    document.getElementById("conn-access-key") as HTMLInputElement
  ).value.trim();
  const secretKey = (
    document.getElementById("conn-secret-key") as HTMLInputElement
  ).value.trim();
  const sessionToken =
    (
      document.getElementById("conn-session-token") as HTMLInputElement | null
    )?.value.trim() ?? "";
  return { endpoint, region, accessKey, secretKey, sessionToken };
}

export function setConnectionInputs(
  endpoint: string,
  region: string,
  accessKey: string,
  secretKey: string,
  sessionToken = "",
): void {
  (document.getElementById("conn-endpoint") as HTMLInputElement).value =
    endpoint;
  (document.getElementById("conn-region") as HTMLInputElement).value = region;
  (document.getElementById("conn-access-key") as HTMLInputElement).value =
    accessKey;
  (document.getElementById("conn-secret-key") as HTMLInputElement).value =
    secretKey;
  const sessionInput = document.getElementById(
    "conn-session-token",
  ) as HTMLInputElement | null;
  if (sessionInput) sessionInput.value = sessionToken;
  // An S3 record or a reset returns the form to S3 and drops any SFTP fields and
  // the picked key text, so an SFTP record never reaches this setter.
  clearSftpFormFields();
  setFormProtocol("s3");
  resetSecretRevealState();
  updateBookmarkBtn();
}

export function updateBookmarkBtn(): void {
  const btn = document.getElementById("bookmark-save-btn");
  if (!btn) return;
  const identity = currentFormIdentity();
  const active = identity
    ? isEndpointBookmarked(identity.endpoint, identity.accessKey || undefined)
    : false;
  btn.classList.toggle("bookmark-save-btn--active", active);
  refreshSftpResetButton();
}

/* ==========================================================================
 * SFTP form: protocol switch, key picker, identity, pins, and validation.
 *
 * The form shows one protocol at a time. S3 keeps every field it had; SFTP
 * adds host, port, username, authentication, and the password or key rows.
 * The picked key text lives in `sftpFormKey` only, never in the DOM.
 * ========================================================================== */

const S3_FORM_ROW_IDS = [
  "conn-preset-row",
  "conn-endpoint-row",
  "conn-access-row",
  "conn-secret-row",
  "conn-token-row",
];

/** A form draft as validation sees it. Pure: no DOM reads. */
export interface SftpDraft {
  host: string;
  port: string;
  username: string;
  auth: SftpAuthMethod;
  password: string;
  keyChosen: boolean;
  /** null when the form cannot tell (a saved key). */
  keyEncrypted: boolean | null;
  passphrase: string;
}

/** Why a draft cannot be used, and the field to point at. */
export interface SftpDraftError {
  fieldId: string;
  message: string;
}

function formElement<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function formInput(id: string): HTMLInputElement | null {
  return formElement<HTMLInputElement>(id);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The backend's refusal of an encrypted key with no passphrase. */
export function isEncryptedKeyError(message: string): boolean {
  return /private key is encrypted/i.test(message);
}

/** `user@host:port` for an SFTP row, with IPv6 hosts bracketed. */
export function sftpRowLabel(endpoint: string, username: string): string {
  try {
    const { host, port } = parseSftpEndpoint(endpoint);
    const shown = host.includes(":") ? `[${host}]` : host;
    return `${username}@${shown}:${port}`;
  } catch {
    return `${username}@${endpoint}`;
  }
}

/**
 * The host key to pin for one SFTP endpoint and user. A saved SFTP bookmark for
 * that identity is authoritative, including when it has no pin. Only without a
 * bookmark does the last saved record apply, and only for the same host and user.
 */
export function pinnedHostKeyFor(
  bookmarks: readonly Bookmark[],
  lastPin: LastSftpPin | null,
  endpoint: string,
  username: string,
): string | undefined {
  const bookmark = bookmarks.find(
    (b) =>
      b.protocol === "sftp" &&
      b.endpoint === endpoint &&
      b.access_key === username,
  );
  if (bookmark) {
    const pin = bookmark.sftp?.host_key ?? "";
    return pin === "" ? undefined : pin;
  }
  if (lastPin?.endpoint === endpoint && lastPin.username === username) {
    return lastPin.hostKey;
  }
  return undefined;
}

/**
 * Validate an SFTP draft in form order. `requireSecret` is false when saving,
 * so a password or passphrase can be left for the connect-time prompt. A key is
 * always needed to save a key connection.
 */
export function validateSftpDraft(
  draft: SftpDraft,
  options: { requireSecret?: boolean } = {},
): SftpDraftError | null {
  const requireSecret = options.requireSecret ?? true;
  const host = draft.host.trim();
  if (host === "") {
    return { fieldId: "conn-sftp-host", message: "Host is required." };
  }
  try {
    formatSftpEndpoint(host, 22);
  } catch (err) {
    return { fieldId: "conn-sftp-host", message: errorText(err) };
  }
  const port = draft.port.trim();
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    return {
      fieldId: "conn-sftp-port",
      message: "Port must be a number from 1 to 65535.",
    };
  }
  if (draft.username.trim() === "") {
    return { fieldId: "conn-sftp-username", message: "Username is required." };
  }
  if (draft.auth === "password") {
    if (requireSecret && draft.password === "") {
      return {
        fieldId: "conn-sftp-password",
        message: "Password is required.",
      };
    }
  } else if (draft.auth === "key") {
    if (!draft.keyChosen) {
      return {
        fieldId: "conn-sftp-key-choose",
        message: "Choose a private key file.",
      };
    }
    if (
      requireSecret &&
      draft.keyEncrypted === true &&
      draft.passphrase === ""
    ) {
      return {
        fieldId: "conn-sftp-passphrase",
        message: "Enter the passphrase for this key.",
      };
    }
  }
  return null;
}

function sftpDraftFromForm(form: SftpFormValues): SftpDraft {
  return {
    host: form.host,
    port: form.port,
    username: form.username,
    auth: form.auth,
    password: form.password,
    keyChosen: form.key !== null,
    keyEncrypted: form.key?.encrypted ?? null,
    passphrase: form.passphrase,
  };
}

/** The protocol the connect form is set up for, from the radio group. */
export function currentFormProtocol(): ConnectionProtocol {
  return formElement<HTMLInputElement>("conn-protocol-sftp")?.checked
    ? "sftp"
    : "s3";
}

function currentSftpAuth(): SftpAuthMethod {
  const value = formElement<HTMLSelectElement>("conn-sftp-auth")?.value ?? "";
  return isSftpAuthMethod(value) ? value : "password";
}

function readSftpForm(): SftpFormValues {
  return {
    host: (formInput("conn-sftp-host")?.value ?? "").trim(),
    port: (formInput("conn-sftp-port")?.value ?? "").trim(),
    username: (formInput("conn-sftp-username")?.value ?? "").trim(),
    auth: currentSftpAuth(),
    password: formInput("conn-sftp-password")?.value ?? "",
    passphrase: formInput("conn-sftp-passphrase")?.value ?? "",
    key: sftpFormKey,
  };
}

function writeSftpForm(values: SftpFormValues): void {
  const setValue = (id: string, value: string): void => {
    const input = formInput(id);
    if (input) input.value = value;
  };
  setValue("conn-sftp-host", values.host);
  setValue("conn-sftp-port", values.port);
  setValue("conn-sftp-username", values.username);
  setValue("conn-sftp-password", values.password);
  setValue("conn-sftp-passphrase", values.passphrase);
  const auth = formElement<HTMLSelectElement>("conn-sftp-auth");
  if (auth) auth.value = values.auth;
  sftpFormKey = values.key;
  renderSftpKeyStatus();
}

function clearSftpFormFields(): void {
  writeSftpForm({
    host: "",
    port: "22",
    username: "",
    auth: "password",
    password: "",
    passphrase: "",
    key: null,
  });
}

/** Status line beside the key button: file name, algorithm, and encryption. */
function renderSftpKeyStatus(): void {
  const status = formElement("conn-sftp-key-status");
  if (!status) return;
  const key = sftpFormKey;
  if (!key) {
    status.textContent = "No key chosen.";
    return;
  }
  const parts = [key.label];
  if (key.algorithm) parts.push(key.algorithm);
  if (key.encrypted === true) parts.push("encrypted");
  status.textContent = parts.join(" · ");
}

/**
 * The passphrase field is usable only for a key that reports encryption. A saved
 * key cannot report it, so the field stays usable for that key.
 */
function refreshSftpKeyControls(): void {
  const passphrase = formInput("conn-sftp-passphrase");
  if (passphrase) {
    const usable =
      currentSftpAuth() === "key" &&
      sftpFormKey !== null &&
      sftpFormKey.encrypted !== false;
    passphrase.disabled = formDisabledByWork || !usable;
    const passphraseToggle = formElement<HTMLButtonElement>(
      "sftp-passphrase-toggle",
    );
    if (passphraseToggle) passphraseToggle.disabled = passphrase.disabled;
  }
  const chooseKey = formElement<HTMLButtonElement>("conn-sftp-key-choose");
  if (chooseKey) chooseKey.disabled = formDisabledByWork;
}

function setRowHidden(id: string, hidden: boolean): void {
  const row = formElement(id);
  if (row) row.hidden = hidden;
}

/** Show the rows for one protocol, and the SFTP auth rows for the chosen method. */
function applyProtocolLayout(protocol: ConnectionProtocol): void {
  const sftp = protocol === "sftp";
  for (const id of S3_FORM_ROW_IDS) setRowHidden(id, sftp);
  const preset = formElement<HTMLSelectElement>("conn-provider-preset");
  setRowHidden("conn-r2-account-row", sftp || preset?.value !== "cloudflare");
  setRowHidden("conn-sftp-host-row", !sftp);
  setRowHidden("conn-sftp-user-row", !sftp);
  setRowHidden("conn-sftp-auth-row", !sftp);
  const auth = currentSftpAuth();
  setRowHidden("conn-sftp-password-row", !sftp || auth !== "password");
  setRowHidden("conn-sftp-key-row", !sftp || auth !== "key");
  setRowHidden("conn-sftp-passphrase-row", !sftp || auth !== "key");
  const title = formElement("conn-screen-title");
  if (title) {
    title.textContent = sftp
      ? "Connect to SFTP server"
      : "Connect to S3 storage";
  }
  refreshSftpKeyControls();
  refreshSftpResetButton();
}

function setFormProtocol(protocol: ConnectionProtocol): void {
  const radio = formElement<HTMLInputElement>(
    protocol === "sftp" ? "conn-protocol-sftp" : "conn-protocol-s3",
  );
  if (radio) radio.checked = true;
  applyProtocolLayout(protocol);
}

function setProtocolRadiosDisabled(disabled: boolean): void {
  for (const radio of document.querySelectorAll<HTMLInputElement>(
    'input[name="conn-protocol"]',
  )) {
    radio.disabled = disabled;
  }
}

/** Switching protocol drops secrets and picked keys from the previous tab. */
function handleProtocolChange(): void {
  const nextProtocol = currentFormProtocol();
  sftpFormKey = null;
  if (nextProtocol === "s3") {
    for (const id of ["conn-sftp-password", "conn-sftp-passphrase"]) {
      const input = formInput(id);
      if (input) input.value = "";
    }
  } else {
    for (const id of [
      "conn-access-key",
      "conn-secret-key",
      "conn-session-token",
    ]) {
      const input = formInput(id);
      if (input) input.value = "";
    }
  }
  resetSecretRevealState();
  renderSftpKeyStatus();
  setConnectionFormError(null);
  applyProtocolLayout(nextProtocol);
  updateBookmarkBtn();
}

/** The endpoint and user the form points at, for the save button and pins. */
function currentFormIdentity(): { endpoint: string; accessKey: string } | null {
  if (currentFormProtocol() === "sftp") {
    const form = readSftpForm();
    if (form.username === "") return null;
    try {
      return {
        endpoint: formatSftpEndpoint(form.host, Number(form.port)),
        accessKey: form.username,
      };
    } catch {
      return null;
    }
  }
  const { endpoint, accessKey } = getConnectionInputs();
  return endpoint ? { endpoint, accessKey } : null;
}

/** The SFTP identity an inline edit or the form points at, or null. */
function currentSftpIdentity(): { endpoint: string; username: string } | null {
  if (inlineEditingBookmark?.protocol === "sftp") {
    return {
      endpoint: inlineEditingBookmark.endpoint,
      username: inlineEditingBookmark.access_key,
    };
  }
  const form = readSftpForm();
  try {
    return {
      endpoint: formatSftpEndpoint(form.host, Number(form.port)),
      username: form.username,
    };
  } catch {
    return null;
  }
}

function sftpPinFor(endpoint: string, username: string): string | undefined {
  return pinnedHostKeyFor(getBookmarks(), lastSftpPin, endpoint, username);
}

/** Show "Reset host key" only when a pin applies to the identity on screen. */
function refreshSftpResetButton(): void {
  const btn = formElement<HTMLButtonElement>("conn-sftp-reset-hostkey");
  if (!btn) return;
  let visible = false;
  if (currentFormProtocol() === "sftp") {
    const identity = currentSftpIdentity();
    visible =
      identity !== null &&
      sftpPinFor(identity.endpoint, identity.username) !== undefined;
  }
  btn.hidden = !visible;
}

/** Form values for a saved SFTP record or bookmark. The secret is the password or the passphrase. */
function sftpFormValuesFrom(
  endpoint: string,
  username: string,
  secret: string,
  sftp: SftpSettings,
): SftpFormValues {
  const { host, port } = parseSftpEndpoint(endpoint);
  const key: SftpFormKey | null =
    sftp.auth === "key" && sftp.private_key
      ? {
          keyText: sftp.private_key,
          label: "Saved private key",
          algorithm: "",
          encrypted: null,
        }
      : null;
  return {
    host,
    port: String(port),
    username,
    auth: sftp.auth,
    password: sftp.auth === "password" ? secret : "",
    passphrase: sftp.auth === "key" ? secret : "",
    key,
  };
}

function sftpValuesFromBookmark(bookmark: Bookmark): SftpFormValues {
  return sftpFormValuesFrom(
    bookmark.endpoint,
    bookmark.access_key,
    bookmark.secret_key,
    bookmark.sftp ?? { auth: "password" },
  );
}

function setSftpConnectionInputs(values: SftpFormValues): void {
  writeSftpForm(values);
  setFormProtocol("sftp");
  resetSecretRevealState();
  updateBookmarkBtn();
}

/**
 * Load a saved SFTP record (the last connection) into the form. Its host key is
 * kept as the pin for that identity, so the next connect is checked against it.
 */
export function loadSftpSavedConnectionIntoForm(
  record: SavedConnectionRecord,
): void {
  const sftp = record.sftp;
  if (record.protocol !== "sftp" || !sftp) return;
  lastSftpPin = sftp.host_key
    ? {
        endpoint: record.endpoint,
        username: record.access_key,
        hostKey: sftp.host_key,
      }
    : null;
  setSftpConnectionInputs(
    sftpFormValuesFrom(
      record.endpoint,
      record.access_key,
      record.secret_key,
      sftp,
    ),
  );
}

async function chooseSftpKey(): Promise<void> {
  let picked: Awaited<ReturnType<typeof pickSshPrivateKey>>;
  try {
    picked = await pickSshPrivateKey();
  } catch (err) {
    setConnectionFormError(friendlyError(err));
    return;
  }
  // A cancelled picker keeps whichever key the form already holds.
  if (picked === null) return;
  sftpFormKey = {
    keyText: picked.key_text,
    label: picked.file_name,
    algorithm: picked.algorithm,
    encrypted: picked.encrypted,
  };
  const passphrase = formInput("conn-sftp-passphrase");
  if (passphrase) passphrase.value = "";
  renderSftpKeyStatus();
  refreshSftpKeyControls();
  setConnectionFormError(null);
}

/** Forget the pinned host key for one identity, after the user confirms. */
async function resetSftpHostKey(): Promise<void> {
  const identity = currentSftpIdentity();
  if (!identity) return;
  const label = sftpRowLabel(identity.endpoint, identity.username);
  const confirmed = await showConfirm(
    "Reset host key?",
    `Reset the saved host key for ${label}? Only do this if the server was reinstalled or its key was replaced on purpose. Until the next key is trusted, a man-in-the-middle could impersonate the server and capture your credentials.`,
    { okLabel: "Reset", okDanger: true },
  );
  if (!confirmed) return;
  const bookmark = getBookmarks().find(
    (b) =>
      b.protocol === "sftp" &&
      b.endpoint === identity.endpoint &&
      b.access_key === identity.username,
  );
  try {
    if (bookmark?.sftp?.host_key) {
      await updateBookmark(bookmark, { sftp: { host_key: null } });
    }
  } catch (err) {
    setConnectionFormError(
      `Could not reset the host key: ${friendlyError(err)}`,
    );
    return;
  }
  clearLastSftpPinFor(identity.endpoint, identity.username);
  refreshSftpResetButton();
  logActivity(`Reset the saved host key for ${label}.`, "warning");
  showToast(
    `Reset the host key for ${label}. The next connection asks you to trust the server.`,
    { type: "success" },
  );
}

/** The connection-lost run in flight for each session, keyed by connection ID. */
const sftpConnectionLostInFlight = new Map<string, Promise<void>>();

async function reportSftpConnectionLost(connectionId: string): Promise<void> {
  // The lost session may already have been replaced while the failure was in
  // flight. Only the session that reported the loss may be disconnected.
  if (
    state.protocol === "sftp" &&
    state.connected &&
    state.connectionId === connectionId
  ) {
    await handleDisconnect();
  }
  const message = "The SFTP connection was lost. Reconnect to continue.";
  setStatus(message, 8000);
  logActivity(message, "warning");
  showToast(message, { type: "warning", duration: 8000 });
}

/**
 * A live SFTP session lost its connection. Disconnect through the usual flow and
 * say so. Concurrent failures of the same session share one run, so the session
 * is disconnected and reported once. Resolves false for anything else, so
 * callers keep their own handling.
 */
export async function handleSftpConnectionLost(
  error: unknown,
): Promise<boolean> {
  if (state.protocol !== "sftp" || !isSftpConnectionLost(error)) return false;
  const connectionId = state.connectionId;
  const inFlight = sftpConnectionLostInFlight.get(connectionId);
  if (inFlight) {
    await inFlight;
    return true;
  }
  const run = reportSftpConnectionLost(connectionId);
  sftpConnectionLostInFlight.set(connectionId, run);
  try {
    await run;
  } finally {
    sftpConnectionLostInFlight.delete(connectionId);
  }
  return true;
}

/**
 * Forget the last SFTP host-key pin when it belongs to this endpoint and user.
 * Called when a saved connection's host key is reset or the connection is
 * deleted, so the old pin cannot come back on the next connect.
 */
export function clearLastSftpPinFor(endpoint: string, username: string): void {
  if (lastSftpPin?.endpoint === endpoint && lastSftpPin.username === username) {
    lastSftpPin = null;
  }
}

/** Store a host key learned by a trusted connect in the saved bookmark that has none. */
async function pinSftpBookmarkHostKey(
  endpoint: string,
  username: string,
  hostKey: string,
): Promise<void> {
  if (isSavedConnectionsLocked() || isConnectionAccessLocked()) return;
  const bookmark = getBookmarks().find(
    (b) =>
      b.protocol === "sftp" &&
      b.endpoint === endpoint &&
      b.access_key === username,
  );
  if (!bookmark || bookmark.sftp?.host_key) return;
  try {
    if (isSavedConnectionsLocked() || isConnectionAccessLocked()) return;
    await updateBookmark(bookmark, { sftp: { host_key: hostKey } });
  } catch (err) {
    logActivity(
      `Could not store the host key for "${bookmark.name}": ${friendlyError(err)}`,
      "warning",
    );
  }
}

/** Whether saved connections are hidden behind an Unlock action. */
export function isSavedConnectionsLocked(): boolean {
  return savedConnectionsLocked;
}

/**
 * Lock or unlock the saved-connections view (startup, auto-lock, unlock).
 * Callers refresh the lists afterwards.
 */
export function setSavedConnectionsLocked(locked: boolean): void {
  savedConnectionsLocked = locked;
}

/** Registers the unlock flow used by the locked saved-connections Unlock button. */
export function setUnlockSavedConnectionsHandler(
  handler: () => Promise<boolean>,
): void {
  unlockHandler = handler;
}

/** Registers the manual Lock now flow that Settings and the switcher both run. */
export function setLockNowHandler(handler: () => Promise<void>): void {
  lockNowHandler = handler;
}

/** Registers the workspace-tab flow that the switcher's "New…" item runs. */
export function setNewTabHandler(handler: () => void): void {
  newTabHandler = handler;
}

/**
 * Run the registered unlock flow (startup/auto-lock/Settings share it), so
 * bookmarks reload and the change handler is registered in one place.
 */
export async function unlockSavedConnectionsNow(): Promise<boolean> {
  if (!unlockHandler) return false;
  return unlockHandler();
}

/* ==========================================================================
 * Per-connection location memory.
 *
 * The last bucket and prefix are remembered per saved connection so
 * switching connections lands where the user left off. The memory is keyed
 * on the connection NAME + ENDPOINT only — never on credentials — and
 * carries no secret material: a record is `{ bucket, prefix, lastUsedAt }`.
 * ========================================================================== */

export interface ConnectionLocationMemory {
  bucket: string;
  prefix: string;
  /** Epoch ms of the most recent use; drives the last-used markers. */
  lastUsedAt: number;
}

const CONNECTION_MEMORY_KEY = CONNECTION_MEMORY_STORAGE_KEY;

export { connectionMemoryKey, forgetConnectionLocation } from "./connection.ts";

function readConnectionMemoryStore(): Record<string, unknown> {
  try {
    const raw = window.localStorage.getItem(CONNECTION_MEMORY_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    // Corrupt or unreadable storage reads as "nothing remembered".
    return {};
  }
}

function sanitizeLocationRecord(
  value: unknown,
): ConnectionLocationMemory | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  const lastUsedAt = row.lastUsedAt;
  if (typeof lastUsedAt !== "number" || !Number.isFinite(lastUsedAt)) {
    return null;
  }
  if (typeof row.bucket !== "string") return null;
  return {
    bucket: row.bucket,
    prefix: typeof row.prefix === "string" ? row.prefix : "",
    lastUsedAt,
  };
}

/** Last remembered bucket/prefix for one saved connection, or null. */
export function readConnectionLocation(
  name: string,
  endpoint: string,
): ConnectionLocationMemory | null {
  try {
    const store = readConnectionMemoryStore();
    return sanitizeLocationRecord(store[connectionMemoryKey(name, endpoint)]);
  } catch {
    return null;
  }
}

/**
 * Record the last bucket/prefix (and use time) for one saved connection.
 * Best effort: private-mode storage failures never break the flow.
 */
export function rememberConnectionLocation(
  name: string,
  endpoint: string,
  bucket: string,
  prefix: string,
  lastUsedAt: number = Date.now(),
): void {
  if (!name || !endpoint) return;
  try {
    const store = readConnectionMemoryStore();
    const key = connectionMemoryKey(name, endpoint);
    if (!bucket) {
      // A blank location is not knowledge. Keep the last real bucket/prefix
      // and only refresh the use time, so a teardown or failed restore never
      // erases where the connection actually was.
      const existing = sanitizeLocationRecord(store[key]);
      if (!existing?.bucket) return;
      bucket = existing.bucket;
      prefix = existing.prefix;
    }
    store[key] = {
      bucket,
      prefix,
      lastUsedAt,
    };
    window.localStorage.setItem(CONNECTION_MEMORY_KEY, JSON.stringify(store));
  } catch {
    // Storage unavailable; the memory is best effort.
  }
}

/**
 * The saved connection used most recently, restricted to connections that
 * still exist in the saved list. Drives the "Reconnect to <last>" card.
 */
export function mostRecentRememberedConnection(
  bookmarks: ReadonlyArray<Pick<Bookmark, "name" | "endpoint">>,
): { name: string; endpoint: string; lastUsedAt: number } | null {
  let best: { name: string; endpoint: string; lastUsedAt: number } | null =
    null;
  for (const bookmark of bookmarks) {
    const memory = readConnectionLocation(bookmark.name, bookmark.endpoint);
    if (!memory) continue;
    if (!best || memory.lastUsedAt > best.lastUsedAt) {
      best = {
        name: bookmark.name,
        endpoint: bookmark.endpoint,
        lastUsedAt: memory.lastUsedAt,
      };
    }
  }
  return best;
}

/** Short relative label for a last-used marker, or null when it should hide. */
export function lastUsedLabel(timestamp: number, now: number): string | null {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const elapsed = now - timestamp;
  if (elapsed < 0) return null;
  if (elapsed < 45_000) return "just now";
  const minutes = Math.max(1, Math.floor(elapsed / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(elapsed / 3_600_000);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(elapsed / 86_400_000);
  if (days > 30) return null;
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/** The saved connection matching the live session, or null. */
function activeSavedConnection(): Bookmark | null {
  if (!state.connected || !state.endpoint || !connectedAccessKey) return null;
  return (
    getBookmarks().find(
      (b) =>
        b.endpoint === state.endpoint && b.access_key === connectedAccessKey,
    ) ?? null
  );
}

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return endpoint;
  }
}

/* ==========================================================================
 * Header connection switcher.
 *
 * Replaces the old chip strip + status badge + header Disconnect button.
 * The button shows the status dot, the active connection name, and the
 * endpoint host; its menu lists the saved connections (current one marked
 * with aria-current) and the New/Manage/Disconnect/Lock-now actions.
 * ========================================================================== */

let switcherWired = false;
/** Cached "vault on and unlocked" verdict; refreshed on every menu open. */
let switcherVaultUnlocked: boolean | null = null;

function setSwitcherDot(dotState: "on" | "busy" | "off"): void {
  const dot = document.getElementById("conn-switcher-dot");
  if (dot) dot.dataset.state = dotState;
}

function isSwitcherMenuOpen(): boolean {
  const menu = document.getElementById("conn-switcher-menu");
  return Boolean(menu && !menu.hidden);
}

function setSwitcherMenuOpen(open: boolean): void {
  const menu = document.getElementById("conn-switcher-menu");
  const btn = document.getElementById("conn-switcher-btn");
  if (!menu || !btn) return;
  if (open) renderSwitcherMenu();
  menu.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));
  if (open) void refreshSwitcherVaultStatus();
}

/** Close the connection switcher if it is open. Lock teardown calls this (H-09a). */
export function closeSwitcherMenu(): void {
  if (isSwitcherMenuOpen()) setSwitcherMenuOpen(false);
}

/**
 * Vault state for the Lock now item, fetched fresh on every menu open.
 * Fail closed: when the status cannot be read, Lock now stays hidden.
 */
async function refreshSwitcherVaultStatus(): Promise<void> {
  const lockItem = document.getElementById("conn-switcher-lock");
  if (!lockItem) return;
  try {
    const status = await invoke<{
      encryption_enabled?: boolean;
      unlocked?: boolean;
    }>("get_security_status");
    switcherVaultUnlocked =
      status.encryption_enabled === true && status.unlocked === true;
  } catch {
    switcherVaultUnlocked = false;
  }
  lockItem.hidden = !switcherVaultUnlocked;
}

/**
 * Switcher Lock now runs the same flow as Settings (app-events), so the lock
 * teardown cannot drift between the two entry points. Fails loudly when no
 * flow is registered rather than leaving the vault unlocked without a report.
 */
async function handleSwitcherLockNow(): Promise<void> {
  if (!lockNowHandler) throw new Error("Lock now is not available yet.");
  await lockNowHandler();
}

/** Repaint the switcher button: status dot, connection name, host. */
export function refreshConnectionSwitcher(): void {
  const btn = document.getElementById("conn-switcher-btn");
  if (!btn) return;
  const nameEl = document.getElementById("conn-switcher-name");
  const hostEl = document.getElementById("conn-switcher-host");
  const dotState = state.connected ? "on" : state.connecting ? "busy" : "off";
  setSwitcherDot(dotState);

  let name = "No connection";
  let host = "";
  if (state.connected) {
    const active = activeSavedConnection();
    const rawHost = endpointHost(state.endpoint);
    name = active?.name ?? rawHost;
    host = active && active.name !== rawHost ? rawHost : "";
    if (state.protocol === "sftp") {
      host = sftpRowLabel(state.endpoint, connectedAccessKey);
    }
  } else if (state.connecting) {
    name = "Connecting…";
  }
  if (nameEl) nameEl.textContent = name;
  if (hostEl) {
    hostEl.textContent = host;
    hostEl.hidden = host === "";
  }
  if (isSwitcherMenuOpen()) renderSwitcherMenu();
}

/** (Re)render the switcher menu body: saved connections then the actions. */
function renderSwitcherMenu(): void {
  const saved = document.getElementById("conn-switcher-saved");
  if (!saved) return;
  if (isSavedConnectionsLocked()) {
    saved.innerHTML =
      `<p class="conn-switcher__locked">${LOCKED_SAVED_CONNECTIONS_MESSAGE}</p>` +
      `<button type="button" role="menuitem" class="conn-switcher__connection" data-unlock>Unlock</button>`;
    saved.onclick = (event) => {
      if ((event.target as HTMLElement | null)?.closest("[data-unlock]")) {
        closeSwitcherMenu();
        void unlockHandler?.().catch((err) =>
          reportAsyncActionFailure("Unlock saved connections", err),
        );
      }
    };
    return;
  }
  const bookmarks = getBookmarks();
  if (bookmarks.length === 0) {
    saved.innerHTML = `<p class="conn-switcher__locked">No saved connections yet.</p>`;
    saved.onclick = null;
    return;
  }
  const active = activeSavedConnection();
  saved.innerHTML = bookmarks
    .map((bookmark) => {
      const current =
        active !== null &&
        active.endpoint === bookmark.endpoint &&
        active.access_key === bookmark.access_key;
      const isSftp = bookmark.protocol === "sftp";
      const hostLabel = isSftp
        ? sftpRowLabel(bookmark.endpoint, bookmark.access_key)
        : endpointHost(bookmark.endpoint);
      return (
        `<button type="button" role="menuitem" class="conn-switcher__connection"${current ? ' aria-current="true"' : ""} data-index="${bookmarks.indexOf(bookmark)}">` +
        `<span class="conn-switcher__connection-name">${escapeHtml(bookmark.name)}</span>` +
        (isSftp ? `<span class="bookmark__provider">SFTP</span>` : "") +
        `<span class="conn-switcher__connection-host">${escapeHtml(hostLabel)}</span>` +
        `</button>`
      );
    })
    .join("");
  saved.onclick = (event) => {
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(
      ".conn-switcher__connection",
    );
    if (!row?.dataset.index) return;
    const bookmark = bookmarks[Number(row.dataset.index)];
    if (!bookmark) return;
    closeSwitcherMenu();
    void switchToBookmark(
      bookmark.name,
      bookmark.endpoint,
      bookmark.region,
      bookmark.access_key,
      bookmark.secret_key,
      bookmark.session_token ?? "",
    ).catch((err) => reportAsyncActionFailure("Open bookmark", err));
  };
}

/** Wire the header switcher (idempotent; called from the form wiring). */
export function wireConnectionSwitcher(): void {
  const btn = document.getElementById("conn-switcher-btn");
  const menu = document.getElementById("conn-switcher-menu");
  if (!btn || switcherWired) return;
  switcherWired = true;
  btn.setAttribute("aria-controls", "conn-switcher-menu");
  btn.setAttribute("aria-haspopup", "menu");
  menu?.setAttribute("role", "menu");
  const enabledItems = (): HTMLElement[] =>
    Array.from(
      menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
    ).filter((item) => !item.hidden && !item.hasAttribute("disabled"));
  const focusItem = (position: "first" | "last"): void => {
    const items = enabledItems();
    const target = position === "first" ? items[0] : items[items.length - 1];
    target?.focus();
  };
  btn.addEventListener("click", () => {
    setSwitcherMenuOpen(!isSwitcherMenuOpen());
  });
  btn.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (!isSwitcherMenuOpen()) setSwitcherMenuOpen(true);
    focusItem(event.key === "ArrowDown" ? "first" : "last");
  });
  menu?.addEventListener("keydown", (event) => {
    if (event.key === "Tab") {
      closeSwitcherMenu();
      return;
    }
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const items = enabledItems();
    if (items.length === 0) return;
    if (event.key === "Home") {
      items[0]?.focus();
      return;
    }
    if (event.key === "End") {
      items[items.length - 1]?.focus();
      return;
    }
    const current = items.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next =
      current < 0 ? (delta > 0 ? 0 : items.length - 1) : current + delta;
    items[(next + items.length) % items.length]?.focus();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!isSwitcherMenuOpen()) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(".conn-switcher-wrap")) return;
    closeSwitcherMenu();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !isSwitcherMenuOpen()) return;
    // Consume the press here; the global shortcut handler would otherwise
    // close the next layer underneath in the same keypress.
    event.preventDefault();
    event.stopPropagation();
    closeSwitcherMenu();
    btn.focus();
  });

  const newBtn = document.getElementById("conn-switcher-new");
  newBtn?.setAttribute("role", "menuitem");
  newBtn?.addEventListener("click", () => {
    closeSwitcherMenu();
    if (newTabHandler) {
      newTabHandler();
      return;
    }
    startNewConnectionFromSwitcher();
  });
  const manageBtn = document.getElementById("conn-switcher-manage");
  manageBtn?.setAttribute("role", "menuitem");
  manageBtn?.addEventListener("click", () => {
    closeSwitcherMenu();
    // Open on Saved connections before the overlay becomes visible, so the
    // Appearance panel is never painted first.
    openSettingsModal("bookmarks");
  });
  const disconnectBtn = document.getElementById("conn-switcher-disconnect");
  disconnectBtn?.setAttribute("role", "menuitem");
  disconnectBtn?.addEventListener("click", () => {
    closeSwitcherMenu();
    void handleDisconnectRequest().catch((err) =>
      reportAsyncActionFailure("Disconnect", err),
    );
  });
  const lockBtn = document.getElementById("conn-switcher-lock");
  lockBtn?.setAttribute("role", "menuitem");
  lockBtn?.addEventListener("click", () => {
    closeSwitcherMenu();
    void handleSwitcherLockNow().catch((err) =>
      reportAsyncActionFailure("Lock now", err),
    );
  });
}

/** "New…" starts a new tab's connect form and reports its own failures. */
function startNewConnectionFromSwitcher(): void {
  void handleNewConnection().catch((err) =>
    reportAsyncActionFailure("Start new connection", err),
  );
}

/**
 * Ask before a teardown that would pause running or queued transfers.
 * Resolves true immediately when nothing would be interrupted.
 */
export async function confirmSessionTeardown(action: string): Promise<boolean> {
  const count = state.activeTransferCount;
  if (count <= 0) return true;
  const verb = count === 1 ? "is" : "are";
  const pronoun = count === 1 ? "it" : "them";
  return showConfirm(
    "Transfers in progress",
    `${plural(count, "transfer")} ${verb} still running or queued. ${action} will pause ${pronoun} until you reconnect. Downloads can resume, but in-progress uploads start over.`,
    { okLabel: "Continue", cancelLabel: "Cancel", okDanger: true },
  );
}

function renderLockedSavedConnections(list: HTMLElement): void {
  list.innerHTML =
    `<li class="conn-saved-empty conn-saved-empty--locked">` +
    `<p class="conn-saved-empty__title">Saved connections are locked</p>` +
    `<p class="conn-saved-empty__text">${LOCKED_SAVED_CONNECTIONS_MESSAGE}</p>` +
    `<button type="button" class="btn btn--sm" data-unlock>Unlock</button>` +
    `</li>`;
  list.onclick = (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("[data-unlock]")) {
      void unlockHandler?.();
    }
  };
  list.onkeydown = null;
}

async function renameSavedConnection(bookmark: Bookmark): Promise<void> {
  const entered = await showPrompt(
    "Rename saved connection",
    "New name for this saved connection:",
    {
      inputDefault: bookmark.name,
      okLabel: "Rename",
      validate: async (value: string) =>
        value.trim().length > 0 || "Enter a name for this connection.",
    },
  );
  if (entered === null) return;
  const name = entered.trim();
  if (name === bookmark.name) return;
  try {
    const updated = await updateBookmark(bookmark, { name });
    if (updated) {
      forgetConnectionLocation(bookmark.name, bookmark.endpoint);
      showToast(`Renamed to "${name}".`, { type: "success" });
    } else {
      setStatus("That saved connection is no longer saved.", 5000);
    }
  } catch (err) {
    setStatus(`Could not rename: ${friendlyError(err)}`, 8000);
  }
}

/**
 * Edit a saved connection inline on the connect screen: the form is prefilled
 * with its credentials and Save updates that row instead of adding a new one.
 */
let inlineEditingBookmark: Bookmark | null = null;
/** Bumped whenever the inline edit opens, switches, or closes. */
let inlineEditRevision = 0;
/** One inline save at a time, even if Save is double-clicked. */
let inlineEditSaving = false;
/**
 * True while the form holds a Duplicate of a saved connection. A copy shares
 * the endpoint and access key until one of them changes, and a saved
 * connection's identity is that pair, so the save must say so.
 */
let duplicateDraft = false;

function isInlineEditing(): boolean {
  return inlineEditingBookmark !== null;
}

/**
 * Discard any in-progress inline saved-connection edit and duplicate draft.
 * Used by session teardown: the session being torn down owns the form, so
 * stale credentials must not survive it (H5).
 */
export function cancelInlineSavedConnectionEdit(): void {
  if (!isInlineEditing() && !duplicateDraft) return;
  setInlineEditBookmark(null);
  setConnectionInputs("", "", "", "");
  const nameInput = document.getElementById(
    "conn-name",
  ) as HTMLInputElement | null;
  if (nameInput) nameInput.value = "";
}

/**
 * Force the secret/session inputs back to masked with their reveal toggles
 * reset. Teardown clears the input values; leaving a revealed secret visible
 * on the lock screen would defeat the mask.
 */
export function resetSecretRevealState(): void {
  for (const [toggleId, inputId] of [
    ["secret-key-toggle", "conn-secret-key"],
    ["session-token-toggle", "conn-session-token"],
    ["sftp-password-toggle", "conn-sftp-password"],
    ["sftp-passphrase-toggle", "conn-sftp-passphrase"],
  ] as const) {
    const toggle = document.getElementById(
      toggleId,
    ) as HTMLButtonElement | null;
    const input = document.getElementById(inputId) as HTMLInputElement | null;
    if (!toggle || !input) continue;
    input.type = "password";
    toggle.textContent = "Show";
    toggle.setAttribute("aria-pressed", "false");
  }
}

/**
 * Drop every secret the shared connect form can hold: S3 secret and session
 * token, SFTP password and passphrase, and the picked key text (the private
 * key lives only in module state). Reveal masks are reset. Non-secret fields
 * stay, so a tab's captured draft still owns them.
 */
export function clearConnectionFormSecrets(): void {
  for (const id of [
    "conn-secret-key",
    "conn-session-token",
    "conn-sftp-password",
    "conn-sftp-passphrase",
  ]) {
    const input = formInput(id);
    if (!input) continue;
    input.value = "";
    // A toggle may be absent from a reduced surface; the input still masks.
    input.type = "password";
  }
  sftpFormKey = null;
  renderSftpKeyStatus();
  resetSecretRevealState();
}

/**
 * Clear connection-form state that must not survive a vault lock: the last SFTP
 * host-key pin, the connection name, the R2 account, the inline edit, and every
 * typed credential (S3 and SFTP, including a picked key). Reveal masks are reset
 * by resetSecretRevealState().
 */
export function clearConnectionFormForLock(): void {
  lastSftpPin = null;
  connectedTabName = null;
  setInlineEditBookmark(null);
  const nameInput = document.getElementById(
    "conn-name",
  ) as HTMLInputElement | null;
  if (nameInput) nameInput.value = "";
  setConnectionInputs("", "", "", "");
  resetProviderPresetFields();
  setConnectionFormError(null);
}

/**
 * Set the Save button's text without touching its icon. The label is a span
 * inside the button; a button without one gets it, and loses its bare text.
 */
function setBookmarkSaveLabel(text: string): void {
  const btn = document.getElementById("bookmark-save-btn");
  if (!btn) return;
  let label = btn.querySelector<HTMLElement>(".bookmark-save-btn__label");
  if (!label) {
    for (const node of Array.from(btn.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) node.remove();
    }
    label = document.createElement("span");
    label.className = "bookmark-save-btn__label";
    btn.appendChild(label);
  }
  label.textContent = text;
}

function setInlineEditBookmark(bookmark: Bookmark | null): void {
  inlineEditRevision += 1;
  inlineEditingBookmark = bookmark;
  duplicateDraft = false;
  // A saved connection keeps its protocol: the radios stay put while editing.
  setProtocolRadiosDisabled(bookmark !== null || formDisabledByWork);
  setBookmarkSaveLabel(bookmark ? "Update connection" : "Save connection");
  const nameInput = document.getElementById(
    "conn-name",
  ) as HTMLInputElement | null;
  if (nameInput) nameInput.value = bookmark ? bookmark.name : "";
}

/** Open the connect form prefilled for editing one saved connection. */
export function editSavedConnectionInline(bookmark: Bookmark): void {
  if (!state.connected) {
    applySavedConnectionEdit(bookmark);
    return;
  }
  // The live session must end first. The form stays as it is unless the user
  // confirms and the disconnect succeeds.
  void (async () => {
    if (!(await confirmSessionTeardown("Editing a saved connection"))) return;
    if (!(await handleDisconnect())) return;
    if (isSavedConnectionsLocked() || isConnectionAccessLocked()) return;
    applySavedConnectionEdit(bookmark);
  })().catch((err) => reportAsyncActionFailure("Edit saved connection", err));
}

function applySavedConnectionEdit(bookmark: Bookmark): void {
  setInlineEditBookmark(bookmark);
  if (bookmark.protocol === "sftp" && bookmark.sftp) {
    setSftpConnectionInputs(sftpValuesFromBookmark(bookmark));
  } else {
    setConnectionInputs(
      bookmark.endpoint,
      bookmark.region,
      bookmark.access_key,
      bookmark.secret_key,
      bookmark.session_token ?? "",
    );
  }
  setConnectionFormError(null);
  const endpoint = document.getElementById(
    "conn-endpoint",
  ) as HTMLInputElement | null;
  if (bookmark.protocol === "sftp") {
    formElement<HTMLInputElement>("conn-sftp-host")?.focus();
  } else {
    endpoint?.focus();
  }
  setStatus(`Editing "${bookmark.name}". Save to keep your changes.`, 5000);
}

/** Load a copy of a saved connection into the form as a new connection. */
function duplicateSavedConnection(bookmark: Bookmark): void {
  setInlineEditBookmark(null);
  if (bookmark.protocol === "sftp" && bookmark.sftp) {
    setSftpConnectionInputs(sftpValuesFromBookmark(bookmark));
  } else {
    setConnectionInputs(
      bookmark.endpoint,
      bookmark.region,
      bookmark.access_key,
      bookmark.secret_key,
      bookmark.session_token ?? "",
    );
  }
  duplicateDraft = true;
  const nameInput = document.getElementById(
    "conn-name",
  ) as HTMLInputElement | null;
  if (nameInput) nameInput.value = `${bookmark.name} (copy)`;
  setConnectionFormError(null);
  (document.getElementById("conn-name") as HTMLInputElement | null)?.focus();
  setStatus(
    `Duplicated "${bookmark.name}". Adjust the details and save.`,
    5000,
  );
}

/**
 * The shared row renderer shows an SFTP row's endpoint URL. Replace it with
 * user@host:port here, using the same filter the renderer applied.
 */
function labelSftpSavedRows(list: HTMLElement, filterText: string): void {
  const filter = filterText.trim().toLowerCase();
  const all = getBookmarks();
  const visible = filter
    ? all.filter(
        (b) =>
          b.name.toLowerCase().includes(filter) ||
          b.endpoint.toLowerCase().includes(filter),
      )
    : all;
  list
    .querySelectorAll<HTMLElement>(".bookmark-item[data-index]")
    .forEach((item) => {
      const bookmark = visible[Number(item.dataset.index)];
      if (bookmark?.protocol !== "sftp") return;
      const label = sftpRowLabel(bookmark.endpoint, bookmark.access_key);
      const endpointEl = item.querySelector<HTMLElement>(".bookmark__endpoint");
      if (endpointEl) endpointEl.textContent = label;
      item.title = label;
    });
}

export function refreshSavedConnectionsList(): void {
  const savedList = document.getElementById("conn-saved-list");
  if (!savedList) return;
  const locked = isSavedConnectionsLocked();
  const filterInput = document.getElementById(
    "conn-saved-filter",
  ) as HTMLInputElement | null;
  if (filterInput) {
    const showFilter = !locked && getBookmarks().length > 8;
    if (!showFilter) filterInput.value = "";
    filterInput.hidden = !showFilter;
  }
  if (locked) {
    renderLockedSavedConnections(savedList);
    return;
  }
  renderBookmarkList(
    savedList,
    (bookmark) => {
      void switchToBookmark(
        bookmark.name,
        bookmark.endpoint,
        bookmark.region,
        bookmark.access_key,
        bookmark.secret_key,
        bookmark.session_token ?? "",
      );
    },
    (bookmark) => {
      void (async () => {
        const confirmed = await showConfirm(
          "Delete saved connection",
          `Delete saved connection "${bookmark.name}"? Its stored credentials are removed.`,
          { okLabel: "Delete", okDanger: true },
        );
        if (!confirmed) return;
        try {
          await removeBookmark(bookmark);
          forgetConnectionLocation(bookmark.name, bookmark.endpoint);
          clearLastSftpPinFor(bookmark.endpoint, bookmark.access_key);
          if (isInlineEditing()) setInlineEditBookmark(null);
        } catch (err) {
          const message = `Could not delete "${bookmark.name}": ${friendlyError(err)}`;
          logActivity(message, "error");
          setStatus(message, 8000);
        }
      })();
    },
    {
      layout: "connection",
      emptyTitle: "No saved connections yet",
      emptyMessage:
        "Enter credentials and choose save connection to keep them here.",
      filterText: filterInput?.value ?? "",
      lastUsedLabel: (bookmark) => {
        const memory = readConnectionLocation(bookmark.name, bookmark.endpoint);
        return memory ? lastUsedLabel(memory.lastUsedAt, Date.now()) : null;
      },
      onRename: (bookmark) => {
        void renameSavedConnection(bookmark);
      },
      onEdit: (bookmark) => {
        editSavedConnectionInline(bookmark);
      },
      isBusy: () => formDisabledByWork,
      onDuplicate: (bookmark) => {
        duplicateSavedConnection(bookmark);
      },
    },
  );
  labelSftpSavedRows(savedList, filterInput?.value ?? "");
  // A list re-rendered during a busy connect keeps its buttons disabled.
  setSavedListButtonsDisabled(savedList, formDisabledByWork);
  const loadError = getBookmarkLoadError();
  if (loadError) {
    // The list may be the readable backup, but it is read-only. Say so where
    // the user picks connections, not only in a transient status line.
    savedList.insertAdjacentHTML(
      "afterbegin",
      `<li class="conn-saved-empty conn-saved-empty--locked">` +
        `<p class="conn-saved-empty__title">Saved connections could not be loaded</p>` +
        `<p class="conn-saved-empty__text">${escapeHtml(loadError)} Changes are disabled so the stored copy is not overwritten.</p>` +
        `</li>`,
    );
  }
}

export function focusConnectionScreen(): void {
  const targetId =
    currentFormProtocol() === "sftp" ? "conn-sftp-host" : "conn-endpoint";
  const field = document.getElementById(targetId) as HTMLInputElement | null;
  field?.focus();
}

/**
 * Most recently used connection from the location-memory store. Used while the
 * vault is locked, when the bookmark list is cleared and only the non-secret
 * name/endpoint memory remains.
 */
function mostRecentRememberedConnectionFromStore(): {
  name: string;
  endpoint: string;
} | null {
  let best: { name: string; endpoint: string; lastUsedAt: number } | null =
    null;
  for (const [key, value] of Object.entries(readConnectionMemoryStore())) {
    const separator = key.indexOf("\n");
    if (separator <= 0) continue;
    const memory = sanitizeLocationRecord(value);
    if (!memory) continue;
    if (!best || memory.lastUsedAt > best.lastUsedAt) {
      best = {
        name: key.slice(0, separator),
        endpoint: key.slice(separator + 1),
        lastUsedAt: memory.lastUsedAt,
      };
    }
  }
  return best ? { name: best.name, endpoint: best.endpoint } : null;
}

/** Show or hide the "Reconnect to <last>" card on the connect screen. */
function refreshReconnectCard(): void {
  const card = document.getElementById("reconnect-card");
  if (!card) return;
  const locked = isSavedConnectionsLocked();
  const recent = locked
    ? mostRecentRememberedConnectionFromStore()
    : !state.connected
      ? mostRecentRememberedConnection(getBookmarks())
      : null;
  if (!recent) {
    card.hidden = true;
    return;
  }
  const titleEl = document.getElementById("reconnect-card-title");
  const nameEl = document.getElementById("reconnect-card-name");
  const endpointEl = document.getElementById("reconnect-card-endpoint");
  const protocolEl = document.getElementById("reconnect-card-protocol");
  const lockedEl = document.getElementById("reconnect-card-locked");
  const button = document.getElementById(
    "reconnect-card-btn",
  ) as HTMLButtonElement | null;
  if (locked) {
    if (titleEl) titleEl.hidden = true;
    if (endpointEl) endpointEl.hidden = true;
    if (protocolEl) protocolEl.hidden = true;
    if (lockedEl) {
      lockedEl.textContent = LOCKED_SAVED_CONNECTIONS_MESSAGE;
      lockedEl.hidden = false;
    }
    if (button) {
      button.textContent = "Unlock";
      button.setAttribute("aria-label", "Unlock saved connections");
    }
  } else {
    if (titleEl) titleEl.hidden = false;
    if (endpointEl) endpointEl.hidden = false;
    if (lockedEl) lockedEl.hidden = true;
    const saved = getBookmarks().find(
      (b) => b.name === recent.name && b.endpoint === recent.endpoint,
    );
    const isSftp = saved?.protocol === "sftp";
    if (nameEl) nameEl.textContent = recent.name;
    if (endpointEl) {
      endpointEl.textContent =
        isSftp && saved
          ? sftpRowLabel(saved.endpoint, saved.access_key)
          : endpointHost(recent.endpoint);
    }
    if (protocolEl) protocolEl.hidden = !isSftp;
    if (button) {
      button.textContent = "Reconnect";
      button.setAttribute("aria-label", `Reconnect to ${recent.name}`);
    }
  }
  card.hidden = false;
}

export function refreshBookmarkBar(): void {
  refreshSavedConnectionsList();
  refreshReconnectCard();
  refreshConnectionSwitcher();
  updateBookmarkBtn();
  document.dispatchEvent(new Event(TABS_SURFACE_EVENT));
}

/**
 * The connect form for a new tab: clears it and focuses the endpoint. A live
 * session stays open; it belongs to the tab that holds it.
 */
export async function handleNewConnection(): Promise<void> {
  // A connect or test owns the form; clearing it now would pull inputs from under it.
  if (formDisabledByWork) return;
  setConnectionInputs("", "", "", "");
  setInlineEditBookmark(null);
  resetProviderPresetFields();
  resetSecretRevealState();
  setConnectionFormError(null);
  (document.getElementById("conn-endpoint") as HTMLInputElement).focus();
  setStatus("Ready for a new connection.", 5000);
}

type MissingSecretKind = "secret" | "password" | "passphrase";

const MISSING_SECRET_COPY: Record<
  MissingSecretKind,
  {
    title: string;
    placeholder: string;
    empty: string;
    body: (name: string) => string;
  }
> = {
  secret: {
    title: "Secret key needed",
    placeholder: "Secret key",
    empty: "Enter the secret key.",
    body: (name) =>
      `"${name}" was saved without its secret key. Enter it to connect.`,
  },
  password: {
    title: "Password needed",
    placeholder: "Password",
    empty: "Enter the password.",
    body: (name) =>
      `"${name}" was saved without its password. Enter it to connect.`,
  },
  passphrase: {
    title: "Passphrase needed",
    placeholder: "Passphrase",
    empty: "Enter the passphrase for this key.",
    body: (name) =>
      `"${name}" uses an encrypted key. Enter its passphrase to connect.`,
  },
};

/**
 * An S3 secret key is trimmed, as its stored form always was. An SFTP password
 * or passphrase is sent exactly as typed, spaces included.
 */
function normalizeTypedSecret(kind: MissingSecretKind, value: string): string {
  return kind === "secret" ? value.trim() : value;
}

async function promptForMissingSecret(
  name: string,
  kind: MissingSecretKind = "secret",
): Promise<string | null> {
  const copy = MISSING_SECRET_COPY[kind];
  const entered = await showPrompt(copy.title, copy.body(name), {
    inputType: "password",
    inputPlaceholder: copy.placeholder,
    okLabel: "Connect",
    validate: async (value: string) =>
      normalizeTypedSecret(kind, value).length > 0 || copy.empty,
  });
  if (entered === null) {
    setStatus("Connection cancelled.", 5000);
    return null;
  }
  return normalizeTypedSecret(kind, entered);
}

/** The word the secret prompts and store offers use for each kind of secret. */
const SECRET_NOUN: Record<MissingSecretKind, string> = {
  secret: "secret key",
  password: "password",
  passphrase: "passphrase",
};

async function offerToStoreSecret(
  name: string,
  endpoint: string,
  accessKey: string,
  secretKey: string,
  kind: MissingSecretKind = "secret",
): Promise<boolean> {
  const noun = SECRET_NOUN[kind];
  const store = await showConfirm(
    `Store ${noun}?`,
    `Save the ${noun} with "${name}" so you are not asked for it next time?`,
    { okLabel: "Store" },
  );
  if (!store) return false;
  try {
    const updated = await updateBookmark(
      { endpoint, access_key: accessKey },
      { secret_key: secretKey },
    );
    setStatus(
      updated
        ? `Stored the ${noun} for "${name}".`
        : "That saved connection is no longer saved.",
      5000,
    );
    return updated;
  } catch (err) {
    setStatus(`Could not store the ${noun}: ${friendlyError(err)}`, 8000);
    return false;
  }
}

/**
 * The connect wrote the last-connection record without a typed secret. When the
 * user agreed to store it, the record is written again with it, so a restart
 * restores the secret as it did before. A declined store never reaches here.
 */
async function rememberAgreedSecretS3(
  endpoint: string,
  accessKey: string,
  secret: string,
  sessionToken: string,
): Promise<void> {
  const connectionId = state.connectionId;
  if (!connectionId) return;
  try {
    // The live session's region: the connect form may have changed while the
    // store offer was open, or a new tab may have replaced it.
    await saveConnection(
      connectionId,
      endpoint,
      state.region,
      accessKey,
      secret,
      sessionToken,
    );
  } catch (err) {
    logActivity(
      `Could not update the last connection: ${friendlyError(err)}`,
      "warning",
    );
  }
}

/** SFTP twin of rememberAgreedSecretS3: the record keeps its host key and key. */
async function rememberAgreedSecretSftp(
  bookmark: Bookmark,
  secret: string,
): Promise<void> {
  const connectionId = state.connectionId;
  const sftp = bookmark.sftp;
  if (!connectionId || !sftp) return;
  const input: SftpSavedConnectionInput = {
    endpoint: bookmark.endpoint,
    username: bookmark.access_key,
    secret,
    auth: sftp.auth,
  };
  if (sftp.auth === "key" && sftp.private_key) {
    input.privateKey = sftp.private_key;
  }
  const hostKey = sftpPinFor(bookmark.endpoint, bookmark.access_key);
  if (hostKey) input.hostKey = hostKey;
  try {
    await saveSftpConnection(connectionId, input);
  } catch (err) {
    logActivity(
      `Could not update the last connection: ${friendlyError(err)}`,
      "warning",
    );
  }
}

/**
 * Connect to the identity the live session already holds, from a tab that is
 * not live. This tab is bound to it and shown; no connect, disconnect or secret
 * prompt runs. Returns false when the rule does not apply.
 */
function reuseLiveSessionFor(identity: TabIdentity): boolean {
  const live = reusableLiveIdentity(identity);
  if (live === null) return false;
  bindTab(getActiveTab().id, live);
  setConnectionUI(true);
  // Synchronous on purpose: no extra microtask before the form's own checks.
  void restoreActiveTabLocation();
  return true;
}

/** The live identity this tab could reuse for `identity`, or null when the rule does not apply. */
function reusableLiveIdentity(identity: TabIdentity): TabIdentity | null {
  const live = liveConnectionIdentity();
  if (live === null || !sameIdentity(live, identity)) return null;
  if (tabIsLive(getActiveTab(), live)) return null;
  return live;
}

/** Proof of a session's secret: an HMAC under a per-session, non-extractable key. */
interface LiveSecretProof {
  key: CryptoKey;
  mac: Uint8Array;
}

const SECRET_MISMATCH_MESSAGE =
  "This connection is already open in another tab with a different secret. Clear the secret to use the open connection.";

async function hmacOfSecret(
  subtle: SubtleCrypto,
  key: CryptoKey,
  secret: string,
): Promise<Uint8Array> {
  const data = new TextEncoder().encode(secret);
  return new Uint8Array(await subtle.sign("HMAC", key, data));
}

/**
 * Proof for the secret a session was opened with. An empty secret, or no
 * subtle crypto, yields no proof; a failure also yields none. Never rejects.
 */
async function proveLiveSecret(
  secret: string,
): Promise<LiveSecretProof | null> {
  const subtle = globalThis.crypto?.subtle;
  if (secret === "" || !subtle) return null;
  try {
    const key = await subtle.generateKey(
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return { key, mac: await hmacOfSecret(subtle, key, secret) };
  } catch {
    return null;
  }
}

/** Equal length and bytes; every byte is compared, so timing does not reveal the first mismatch. */
function bytesEqualConstantTime(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Whether the typed secret is the one the live session was opened with. Fails
 * closed: no proof, no subtle crypto, or an error is a mismatch.
 */
async function typedSecretProvesLive(
  proof: Promise<LiveSecretProof | null> | null,
  secret: string,
): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || proof === null) return false;
  try {
    const stored = await proof;
    if (stored === null) return false;
    const typedMac = await hmacOfSecret(subtle, stored.key, secret);
    return bytesEqualConstantTime(typedMac, stored.mac);
  } catch {
    return false;
  }
}

/**
 * Form connect for the identity the live session holds. An empty secret reuses
 * as before. A typed secret must prove the live session: a mismatch shows the
 * error on `fieldId` and neither reuses nor connects. Returns true when the
 * form's connect was handled here; false leaves it to the normal connect path.
 */
async function reuseLiveSessionFromForm(
  identity: TabIdentity,
  secret: string,
  fieldId: string,
): Promise<boolean> {
  if (secret === "") return reuseLiveSessionFor(identity);
  if (reusableLiveIdentity(identity) === null) return false;
  const tabId = getActiveTab().id;
  const proof = liveSecretProof;
  const proven = await typedSecretProvesLive(proof, secret);
  if (liveSecretProof !== proof) {
    // The live session changed during the check: nothing was decided for it.
    setStatus("The open connection changed. Press Connect again.", 5000);
    return true;
  }
  if (getActiveTab().id !== tabId) {
    // The connect reservation should already stop this; never bind a tab that
    // replaced the one that asked to reuse the session.
    setStatus("The active tab changed. Press Connect again.", 5000);
    return true;
  }
  if (!proven) {
    setConnectionFormError(SECRET_MISMATCH_MESSAGE, fieldId);
    setStatus(SECRET_MISMATCH_MESSAGE);
    return true;
  }
  return reuseLiveSessionFor(identity);
}

/** The secret an SFTP form authenticates with: the password, or the passphrase of a key. */
function sftpFormSecret(form: SftpFormValues, passphrase: string): string {
  if (form.auth === "password") return form.password;
  if (form.auth === "key") return passphrase;
  return "";
}

function sftpFormSecretField(form: SftpFormValues): string {
  return form.auth === "key" ? "conn-sftp-passphrase" : "conn-sftp-password";
}

/** Identity the SFTP form names, or null while its host, port or username is invalid. */
function sftpFormIdentity(form: SftpFormValues): TabIdentity | null {
  if (
    validateSftpDraft(sftpDraftFromForm(form), { requireSecret: false }) !==
    null
  ) {
    return null;
  }
  return {
    protocol: "sftp",
    endpoint: formatSftpEndpoint(form.host, Number(form.port)),
    accessKey: form.username,
  };
}

/** The saved connection for a tab's identity, or null. Locked saved connections never match. */
export function findSavedConnectionForIdentity(
  identity: TabIdentity,
): Bookmark | null {
  if (isSavedConnectionsLocked()) return null;
  return (
    getBookmarks().find(
      (b) =>
        (b.protocol ?? "s3") === identity.protocol &&
        b.endpoint === identity.endpoint &&
        b.access_key === identity.accessKey,
    ) ?? null
  );
}

export function savedConnectionNameForIdentity(
  identity: TabIdentity,
): string | null {
  return findSavedConnectionForIdentity(identity)?.name ?? null;
}

/**
 * Connect a tab's saved connection through the same path a saved-row click
 * uses. Resolves whether the live session now has this identity. No saved
 * connection means no IPC at all.
 */
export async function openSavedConnectionForIdentity(
  identity: TabIdentity,
): Promise<boolean> {
  const saved = findSavedConnectionForIdentity(identity);
  if (saved === null) return false;
  await switchToBookmark(
    saved.name,
    saved.endpoint,
    saved.region,
    saved.access_key,
    saved.secret_key,
    saved.session_token ?? "",
  );
  return sameIdentity(liveConnectionIdentity(), identity);
}

/**
 * Fill the connect form for a tab's identity. Protocol, endpoint and access key
 * or username only: every secret, password, passphrase and token stays empty.
 */
/** The connect form's non-secret fields, kept by a tab the user leaves. */
export function readConnectionFormDraft(): TabFormDraft {
  if (currentFormProtocol() === "sftp") {
    const form = readSftpForm();
    return {
      protocol: "sftp",
      host: form.host,
      port: form.port,
      username: form.username,
      auth: form.auth,
    };
  }
  const { endpoint, region, accessKey } = getConnectionInputs();
  return { protocol: "s3", endpoint, region, accessKey };
}

/** Put a tab's draft back into the connect form. Every secret field stays empty. */
export function applyConnectionFormDraft(draft: TabFormDraft): void {
  if (draft.protocol === "sftp") {
    setSftpConnectionInputs({
      host: draft.host,
      port: draft.port,
      username: draft.username,
      auth: draft.auth,
      password: "",
      passphrase: "",
      key: null,
    });
    return;
  }
  setConnectionInputs(draft.endpoint, draft.region, draft.accessKey, "");
}

export function prefillConnectionForm(identity: TabIdentity): void {
  setInlineEditBookmark(null);
  setConnectionFormError(null);
  if (identity.protocol === "sftp") {
    setSftpConnectionInputs(
      sftpFormValuesFrom(identity.endpoint, identity.accessKey, "", {
        auth: "password",
      }),
    );
    return;
  }
  setConnectionInputs(identity.endpoint, "", identity.accessKey, "");
}

export async function switchToBookmark(
  name: string,
  endpoint: string,
  region: string,
  accessKey: string,
  secretKey: string,
  sessionToken = "",
): Promise<void> {
  // A switch owns the form and the active tab through its teardown prompt,
  // disconnect, secret prompt, and connect. A tab click in that window would
  // make the connect bind the newly selected tab instead.
  const endConnectionWork = beginConnectionWork();
  try {
    await switchToBookmarkCore(
      name,
      endpoint,
      region,
      accessKey,
      secretKey,
      sessionToken,
      endConnectionWork,
    );
  } finally {
    endConnectionWork();
  }
}

async function switchToBookmarkCore(
  name: string,
  endpoint: string,
  region: string,
  accessKey: string,
  secretKey: string,
  sessionToken: string,
  releaseConnectionWork: () => void,
): Promise<void> {
  if (looksLikeSftpEndpoint(endpoint)) {
    // An SFTP entry connects with its own host key and authentication settings,
    // found by identity. The S3 path below never receives an SFTP endpoint.
    const saved = getBookmarks().find(
      (b) =>
        b.protocol === "sftp" &&
        b.endpoint === endpoint &&
        b.access_key === accessKey,
    );
    if (!saved) {
      setStatus("That SFTP connection is no longer saved.", 5000);
      return;
    }
    await switchToSftpBookmark(saved, releaseConnectionWork);
    return;
  }
  // A switch supersedes any inline edit of the form.
  setInlineEditBookmark(null);
  if (reuseLiveSessionFor({ protocol: "s3", endpoint, accessKey })) {
    return;
  }
  let secret = secretKey;
  let secretWasPrompted = false;
  if (!secret) {
    const entered = await promptForMissingSecret(name);
    if (entered === null) return;
    secret = entered;
    secretWasPrompted = true;
  }
  if (state.connected) {
    if (!(await confirmSessionTeardown("Switching connections"))) return;
    if (!(await handleDisconnect())) return;
    if (isSavedConnectionsLocked() || isConnectionAccessLocked()) return;
  }
  // Teardown is over. The connect that follows reserves itself before its
  // first await, so the tab may switch again during a slow post-connect
  // listing without letting this switch bind someone else's tab.
  releaseConnectionWork();
  // Supersede instead of dropping: a rapid second click updates inputs and
  // starts a newer connect generation that wins via generation guards.
  setConnectionInputs(endpoint, region, accessKey, secret, sessionToken);
  setStatus(`Connecting to "${name}"…`, 5000);
  await handleConnect({ secretIsOneTime: secretWasPrompted });
  if (
    secretWasPrompted &&
    state.connected &&
    state.endpoint === endpoint &&
    connectedAccessKey === accessKey
  ) {
    const stored = await offerToStoreSecret(name, endpoint, accessKey, secret);
    if (stored) {
      await rememberAgreedSecretS3(endpoint, accessKey, secret, sessionToken);
    }
  }
}

/**
 * Connect a saved SFTP entry. A password entry with no stored password asks for
 * it first, as S3 does. A key entry with an encrypted key asks for the
 * passphrase during the connect and offers to store it afterwards.
 */
async function switchToSftpBookmark(
  bookmark: Bookmark,
  releaseConnectionWork: () => void,
): Promise<void> {
  setInlineEditBookmark(null);
  if (
    reuseLiveSessionFor({
      protocol: "sftp",
      endpoint: bookmark.endpoint,
      accessKey: bookmark.access_key,
    })
  ) {
    return;
  }
  const values = sftpValuesFromBookmark(bookmark);
  let secret = values.auth === "key" ? values.passphrase : values.password;
  let secretWasPrompted = false;
  if (values.auth === "password" && secret === "") {
    const entered = await promptForMissingSecret(bookmark.name, "password");
    if (entered === null) return;
    secret = entered;
    secretWasPrompted = true;
  }
  if (state.connected) {
    if (!(await confirmSessionTeardown("Switching connections"))) return;
    if (!(await handleDisconnect())) return;
    if (isSavedConnectionsLocked() || isConnectionAccessLocked()) return;
  }
  // The teardown is over; handleConnect reserves the tab again before its own
  // first await, through publish and bind but not through the slow listing.
  releaseConnectionWork();
  setSftpConnectionInputs(
    values.auth === "key"
      ? { ...values, passphrase: secret }
      : { ...values, password: secret },
  );
  setStatus(`Connecting to "${bookmark.name}"…`, 5000);
  const passphraseSink: { value: string | null } = { value: null };
  await handleConnect({
    promptForPassphrase: true,
    passphraseSink,
    secretIsOneTime: secretWasPrompted,
  });
  const enteredSecret =
    passphraseSink.value ?? (secretWasPrompted ? secret : null);
  if (
    enteredSecret !== null &&
    state.connected &&
    state.endpoint === bookmark.endpoint &&
    connectedAccessKey === bookmark.access_key
  ) {
    const stored = await offerToStoreSecret(
      bookmark.name,
      bookmark.endpoint,
      bookmark.access_key,
      enteredSecret,
      values.auth === "key" ? "passphrase" : "password",
    );
    if (stored) await rememberAgreedSecretSftp(bookmark, enteredSecret);
  }
}

/**
 * Show a form-level error. When `invalidFieldId` is given, that field is
 * marked aria-invalid and described by the error. Pass `{ focus: false }`
 * for per-field blur validation, which must not steal focus back.
 */
export function setConnectionFormError(
  message: string | null,
  invalidFieldId?: string,
  options: { focus?: boolean } = {},
): void {
  const shouldFocus = options.focus ?? true;
  for (const id of CREDENTIAL_FIELD_IDS) {
    const field = document.getElementById(id);
    if (!field) continue;
    field.removeAttribute("aria-invalid");
    setDescribedByToken(field, "conn-form-error", false);
  }
  const el = document.getElementById("conn-form-error");
  if (el) {
    if (message) {
      el.textContent = message;
      el.hidden = false;
    } else {
      el.textContent = "";
      el.hidden = true;
    }
  }
  if (message && invalidFieldId) {
    const field = document.getElementById(invalidFieldId);
    if (field) {
      field.setAttribute("aria-invalid", "true");
      if (el) setDescribedByToken(field, "conn-form-error", true);
      if (shouldFocus) field.focus();
    }
  }
}

function focusConnectionField(id: string): void {
  (document.getElementById(id) as HTMLElement | null)?.focus();
}

function setConnectButtonBusy(busy: boolean): void {
  const btn = dom.connectBtn;
  btn.disabled = false;
  if (busy) {
    // While connecting the same control cancels the attempt.
    btn.dataset.busy = "true";
    btn.innerHTML = `<span class="spinner spinner--btn" aria-hidden="true"></span> Cancel`;
  } else {
    delete btn.dataset.busy;
    btn.textContent = "Connect";
  }
  setConnectionFormDisabled(busy);
  refreshConnectionSwitcher();
  // Re-pick the strip's New-tab disabled state from the real busy flags.
  document.dispatchEvent(new Event(TABS_SURFACE_EVENT));
}

function setConnectionFormDisabled(disabled: boolean): void {
  formDisabledByWork = disabled;
  const ids = [
    "conn-provider-preset",
    "conn-name",
    "conn-endpoint",
    "conn-region",
    "conn-r2-account",
    "conn-access-key",
    "conn-secret-key",
    "conn-session-token",
    "conn-sftp-host",
    "conn-sftp-port",
    "conn-sftp-username",
    "conn-sftp-auth",
    "conn-sftp-password",
    "sftp-password-toggle",
    "conn-sftp-key-choose",
    "conn-sftp-reset-hostkey",
    "conn-new-btn",
    // A new tab would clear the form under a running connect or test.
    "tab-new",
    "conn-switcher-new",
    "conn-saved-filter",
    "bookmark-save-btn",
    "reconnect-card-btn",
  ];
  for (const id of ids) {
    const el = document.getElementById(id) as
      HTMLInputElement | HTMLSelectElement | HTMLButtonElement | null;
    if (el) el.disabled = disabled;
  }
  // Test connection is never available over a live session or another test.
  const testBtn = document.getElementById(
    "conn-test-btn",
  ) as HTMLButtonElement | null;
  if (testBtn) {
    testBtn.disabled = disabled || state.connected || testConnectionInFlight;
  }
  setProtocolRadiosDisabled(disabled || isInlineEditing());
  refreshSftpKeyControls();
  const savedList = document.getElementById("conn-saved-list");
  if (savedList) {
    savedList.classList.toggle("conn-saved-list--disabled", disabled);
    setSavedListButtonsDisabled(savedList, disabled);
  }
}

/**
 * Disable or enable the buttons inside each saved row. The rows themselves keep
 * their tab order; the buttons are what a keyboard user reaches.
 */
function setSavedListButtonsDisabled(
  list: HTMLElement,
  disabled: boolean,
): void {
  list
    .querySelectorAll<HTMLButtonElement>(".bookmark-item button")
    .forEach((button) => {
      button.disabled = disabled;
    });
}

/** Cancel the in-flight connect. Any session it establishes is torn down. */
export function cancelPendingConnect(): void {
  const attempt = pendingConnectAttempt;
  if (!attempt && !state.connecting) return;
  if (attempt) attempt.cancelled = true;
  // The backend attempt may not have reported a step yet, so the webview has
  // no attempt ID to cancel; this reaches it anyway.
  cancelSftpConnectInFlight();
  // A host key or sign-in dialog would otherwise hold the SFTP attempt open.
  closeSftpConnectDialogs();
  // Release this attempt's reservation now; the IPC call may take seconds and
  // must not keep every tab blocked after the user cancelled.
  attempt?.releaseWork?.();
  pendingConnectAttempt = null;
  state.connecting = false;
  // Begin teardown now rather than waiting for a slow save/listing await to
  // return: the session is already established, so it must not stay live.
  if (attempt?.sessionId) void releaseEstablishedSession(attempt.sessionId);
  setConnectButtonBusy(false);
  setConnectionFormError(null);
  setStatus("Connection cancelled.", 5000);
}

/** Connect button: starts a connect, or cancels the one in flight. */
export function handleConnectButton(): void {
  if (dom.connectBtn.dataset.busy === "true") {
    cancelPendingConnect();
    return;
  }
  void handleConnect();
}

/**
 * Identity of the live session, or null when none is live. Workspace tabs
 * compare it with the identity they hold; no secret or session ID is in it.
 */
export function liveConnectionIdentity(): TabIdentity | null {
  if (!state.connected || !state.endpoint || !connectedAccessKey) return null;
  return {
    protocol: state.protocol,
    endpoint: state.endpoint,
    accessKey: connectedAccessKey,
  };
}

/**
 * The single owner of which surface shows. The browser needs a live session
 * and an active tab that holds its identity; otherwise the connect screen shows,
 * even while a session is live in another tab.
 */
export function setConnectionUI(connected: boolean): void {
  const mainLayout = document.getElementById("main-layout");
  const connScreen = document.getElementById("connection-screen");
  const showBrowser =
    connected && tabIsLive(getActiveTab(), liveConnectionIdentity());
  state.browserVisible = showBrowser;
  // The browser owns the surface: no tab's connect-form secret may wait behind
  // it for a later disconnect to expose.
  if (showBrowser) clearConnectionFormSecrets();

  // The Connect button belongs to the connect screen, so it follows what shows.
  dom.connectBtn.style.display = showBrowser ? "none" : "";
  if (showBrowser) {
    if (mainLayout) mainLayout.style.display = "flex";
    if (connScreen) connScreen.style.display = "none";
  } else {
    if (mainLayout) mainLayout.style.display = "none";
    if (connScreen) connScreen.style.display = "flex";
  }
  if (connected) setConnectionFormError(null);
  refreshBookmarkBar();
  document.dispatchEvent(new Event(TABS_SURFACE_EVENT));
}

/** Re-pick the visible surface from the current session and active tab. */
export function refreshConnectionSurface(): void {
  setConnectionUI(state.connected);
}

function isGenerationCurrent(
  generation: number,
  connectionId: string,
): boolean {
  return (
    currentConnectionGeneration() === generation &&
    state.connectionId === connectionId
  );
}

/**
 * Close only the session this workflow published. A newer session that already
 * owns state is never touched, so a cancelled or superseded connect cannot tear
 * down the user's replacement connection.
 */
const releasingSessions = new Set<string>();
async function releaseEstablishedSession(connectionId: string): Promise<void> {
  if (!connectionId || state.connectionId !== connectionId) return;
  if (releasingSessions.has(connectionId)) return;
  releasingSessions.add(connectionId);
  try {
    await disconnect(connectionId);
  } catch (cleanupErr) {
    logActivity(
      `Cleanup after an abandoned connect failed: ${friendlyError(cleanupErr)}`,
      "warning",
    );
  } finally {
    releasingSessions.delete(connectionId);
  }
}

/**
 * Snapshot the live location under the active saved connection's name+endpoint
 * key (never under credentials). No-op when the session is not a saved one.
 * Exported for lock paths that must capture it before clearing state.
 */
export function rememberActiveConnectionLocation(
  options: { duringTabRestore?: boolean } = {},
): void {
  // A restore clears the visible listing before it knows the destination. The
  // navigation flush that runs during that window must not write the empty or
  // previous tab's location over the saved connection memory.
  if (isTabTransitionActive() && options.duringTabRestore !== true) return;
  const active = activeSavedConnection();
  if (!active) return;
  rememberConnectionLocation(
    active.name,
    active.endpoint,
    state.currentBucket,
    state.currentPrefix,
  );
}

/**
 * Mark the active saved connection as just used without touching its
 * remembered bucket and prefix: those are still needed by the restore that
 * follows the connect, and the fresh session has not selected anything yet.
 */
function touchActiveConnectionUse(): void {
  const active = activeSavedConnection();
  if (!active) return;
  const memory = readConnectionLocation(active.name, active.endpoint);
  rememberConnectionLocation(
    active.name,
    active.endpoint,
    memory?.bucket ?? "",
    memory?.prefix ?? "",
  );
}

/**
 * Open the SFTP location after connect: the remembered folder for this saved
 * connection when there is one, otherwise the server's home directory. The
 * single virtual bucket is the server host. A remembered folder that cannot be
 * opened (missing, or refused) falls back to home with a notice. Only a lost
 * connection, a stale generation, or a failing home ends in the retry banner.
 */
async function restoreSftpLocation(
  generation: number,
  connectionId: string,
): Promise<boolean> {
  if (!isGenerationCurrent(generation, connectionId)) return false;
  const bucket = sftpVirtualBucket(state.endpoint);
  // A tab's own view wins over connection memory; its empty bucket means home.
  const view = getActiveTab().view;
  const tabId = getActiveTab().id;
  const active = activeSavedConnection();
  const memory = view
    ? { bucket: view.bucket, prefix: view.prefix }
    : active
      ? readConnectionLocation(active.name, active.endpoint)
      : null;
  const remembered = memory?.bucket === bucket ? memory : null;
  // A tab switch while this restore awaits stops it: no navigation, no memory
  // write, and no banner for a tab the user has left.
  const tabChanged = (): boolean => getActiveTab().id !== tabId;
  const openFolder = async (prefix: string): Promise<boolean> => {
    // selectBucket would list the root first. SFTP has one virtual bucket, and
    // listing ignores it, so name the bucket and list the target folder directly:
    // the server is never asked for "/" on the way.
    if (!isGenerationCurrent(generation, connectionId) || tabChanged()) {
      return false;
    }
    state.currentBucket = bucket;
    const expectedNavigationGeneration = currentNavigationGeneration();
    const committed = await navigateToFolder(prefix, {
      expectedNavigationGeneration,
      internalRestore: true,
    });
    if (
      !committed ||
      !isGenerationCurrent(generation, connectionId) ||
      tabChanged()
    ) {
      return false;
    }
    renderBucketList();
    rememberActiveConnectionLocation({ duringTabRestore: true });
    return true;
  };
  const reportRestoreFailure = (error: unknown): void => {
    // The folder step may have set the virtual bucket before failing. Clear it
    // so a snapshot cannot upload to the SFTP root the restore never reached.
    clearStaleTabListing();
    // Drop the skeleton and its busy state; reportNavFailure then prepends the
    // Retry row and removes the empty placeholder.
    renderObjectTable();
    const failedAtNavigation = currentNavigationGeneration();
    const message = `Connected, but failed to open the folder: ${friendlyError(error)}`;
    // A retry restores again, so it follows the same remembered-then-home order.
    const retry = (): void => {
      if (tabChanged() || !isGenerationCurrent(generation, connectionId))
        return;
      if (currentNavigationGeneration() !== failedAtNavigation) return;
      void restoreLastBucket(generation, connectionId);
    };
    reportNavFailure(message, retry);
    logActivity(message, "warning");
    renderBucketList();
  };
  let home: string | null = null;
  try {
    home = sftpKeyFromPath(state.sftpHomePath, true);
    const committed = await openFolder(remembered ? remembered.prefix : home);
    if (!committed) return false;
    if (view) {
      applyRestoredTabListing(view, DEFAULT_LISTING_SORT);
    } else {
      clearNavHistory();
    }
    return true;
  } catch (restoreError) {
    if (!isGenerationCurrent(generation, connectionId)) return false;
    if (await handleSftpConnectionLost(restoreError)) return false;
    if (tabChanged()) return false;
    if (!remembered || home === null || remembered.prefix === home) {
      reportRestoreFailure(restoreError);
      return false;
    }
    try {
      const committed = await openFolder(home);
      if (!committed) return false;
    } catch (homeError) {
      if (!isGenerationCurrent(generation, connectionId)) return false;
      if (await handleSftpConnectionLost(homeError)) return false;
      if (tabChanged()) return false;
      reportRestoreFailure(homeError);
      return false;
    }
    if (!isGenerationCurrent(generation, connectionId)) return false;
    if (tabChanged()) return false;
    const notice = sftpHomeFallbackMessage(remembered.prefix);
    setStatus(notice, 8000);
    logActivity(notice, "warning");
    if (view) {
      applyRestoredTabListing(view, DEFAULT_LISTING_SORT);
    } else {
      clearNavHistory();
    }
    return true;
  }
}

/** Restore the remembered bucket and prefix after the layout is visible. */
async function restoreLastBucket(
  generation: number,
  connectionId: string,
): Promise<boolean> {
  const tabId = getActiveTab().id;
  const token = beginTabTransition();
  try {
    const restored = await restoreLastBucketCore(generation, connectionId);
    // A user commit or newer restore may have replaced this token while the
    // listing ran. Only its owner may settle or block the tab.
    if (
      !ownsTabTransition(token) ||
      getActiveTab().id !== tabId ||
      !isGenerationCurrent(generation, connectionId)
    ) {
      return restored;
    }
    if (restored) {
      markActiveTabRestored();
    } else {
      setTabLocationBlocked(true);
    }
    return restored;
  } finally {
    endTabTransition(token);
  }
}

async function restoreLastBucketCore(
  generation: number,
  connectionId: string,
): Promise<boolean> {
  // A reconnect may follow another server. Its rows, selection, and history
  // must not stay visible while the new session restores its own location.
  clearStaleTabListing();
  // An initial connect with no view shows the persisted sort preference, else
  // name ascending. The sort is shown before the location commits, so the first
  // render uses it. A saved view's own sort wins, and no later step in this
  // restore applies the no-view sort: every restore call below is guarded by a view.
  applyViewSort(
    getActiveTab().view,
    readSavedSortPreference() ?? DEFAULT_LISTING_SORT,
  );
  if (state.protocol === "sftp") {
    return restoreSftpLocation(generation, connectionId);
  }
  // A tab's own view wins; an empty view bucket is the top level. Otherwise
  // per-connection memory wins, and the global last bucket is the fallback for
  // connections that were never saved.
  const view = getActiveTab().view;
  const tabId = getActiveTab().id;
  const active = activeSavedConnection();
  const memory = active
    ? readConnectionLocation(active.name, active.endpoint)
    : null;
  const rememberedBucket = memory?.bucket;
  const lastBucket = view
    ? view.bucket
    : rememberedBucket && rememberedBucket.length > 0
      ? rememberedBucket
      : readLastBucket();
  const restorePrefix = view ? view.prefix : (memory?.prefix ?? "");
  // Restore the last bucket if still present; otherwise stay unselected
  // rather than auto-selecting buckets[0].
  const restoreTarget = lastBucket
    ? state.buckets.find((b) => b.name === lastBucket)?.name
    : undefined;
  if (!restoreTarget) {
    showEmptyState();
    // showEmptyState also clears the bucket list; the connection is still
    // usable and must leave the fetched buckets available for selection.
    renderBucketList();
    if (view) {
      applyRestoredTabListing(view, DEFAULT_LISTING_SORT);
    } else {
      clearNavHistory();
    }
    return true;
  }
  // A tab switch or a newer navigation while this restore awaits stops it: no
  // follow-up navigation, no memory write, and no banner for a tab the user has
  // left. The committed flag is authoritative; currentBucket alone is not,
  // because another restore can open the same bucket at a different prefix.
  const tabChanged = (): boolean => getActiveTab().id !== tabId;
  const stillCurrent = (): boolean =>
    isGenerationCurrent(generation, connectionId) && !tabChanged();
  const restoreLocation = async (): Promise<boolean> => {
    const bucketCommitted = await selectBucket(restoreTarget, {
      internalRestore: true,
    });
    if (!bucketCommitted || !stillCurrent()) return false;
    const expectedNavigationGeneration = currentNavigationGeneration();
    if (restorePrefix && state.currentBucket === restoreTarget) {
      const prefixCommitted = await navigateToFolder(restorePrefix, {
        expectedNavigationGeneration,
        internalRestore: true,
      });
      if (!prefixCommitted || !stillCurrent()) return false;
    }
    if (!stillCurrent()) return false;
    if (view) {
      applyRestoredTabListing(view, DEFAULT_LISTING_SORT);
    } else {
      clearNavHistory();
    }
    rememberActiveConnectionLocation({ duringTabRestore: true });
    return true;
  };
  try {
    return await restoreLocation();
  } catch (restoreError) {
    if (!stillCurrent()) return false;
    // The bucket may have committed before its folder failed. Drop it so a
    // snapshot cannot upload to a destination this tab never reached.
    clearStaleTabListing();
    // Drop the skeleton and its busy state; reportNavFailure then prepends the
    // Retry row and removes the empty placeholder.
    renderObjectTable();
    const failedAtNavigation = currentNavigationGeneration();
    // A listing failure is not a connection failure: keep the session and
    // the bucket list so the user can retry or choose another bucket.
    const message = `Connected, but failed to list "${restoreTarget}": ${friendlyError(restoreError)}`;
    // Same surface as every other bucket or folder failure: toast, status line
    // and an inline Retry row. Retry reports its own failure the same way.
    const retry = (): void => {
      if (!stillCurrent()) return;
      if (currentNavigationGeneration() !== failedAtNavigation) return;
      void restoreLastBucket(generation, connectionId).catch((err: unknown) => {
        if (!stillCurrent()) return;
        reportNavFailure(
          `Failed to open bucket "${restoreTarget}": ${friendlyError(err)}`,
          retry,
        );
      });
    };
    reportNavFailure(message, retry);
    logActivity(message, "warning");
    renderBucketList();
    return false;
  }
}

/**
 * Store the active tab's location, sort, filters and history, so the tab can
 * show the same place again. Only a live, visible, settled tab is captured: a
 * tab still restoring must not be stored with another tab's location.
 */
export function captureActiveTabView(): void {
  const tab = getActiveTab();
  if (isTabTransitionActive()) return;
  if (!state.connected || !state.browserVisible || !tab.settled) return;
  if (!tabIsLive(tab, liveConnectionIdentity())) return;
  const history = captureNavHistory();
  setTabView(tab.id, {
    bucket: state.currentBucket,
    prefix: state.currentPrefix,
    history: history.entries,
    historyIndex: history.index,
    sortColumn: state.sortColumn,
    sortAsc: state.sortAsc,
    filterText: state.filterText,
    bucketFilterText: state.bucketFilterText,
  });
}

/** Bumped by each tab restore; a restore that is no longer the latest stops quietly. */
let tabRestoreGeneration = 0;

/** The top level of an S3 session: the bucket list with no bucket open. */
function showTopLevel(): void {
  // A listing still in flight must not commit its location or objects here.
  cancelObjectListing();
  state.currentBucket = "";
  state.currentPrefix = "";
  state.objects = [];
  state.prefixes = [];
  state.continuationToken = "";
  state.hasMore = false;
  showEmptyState();
  renderBucketList();
}

/**
 * Open the bucket and folder a tab's view names. A null view or an empty bucket
 * is the top level: the bucket list for S3, the home folder for SFTP.
 */
async function openTabLocation(view: TabView | null): Promise<boolean> {
  if (state.protocol === "sftp") {
    const bucket = sftpVirtualBucket(state.endpoint);
    const prefix =
      view?.bucket === bucket
        ? view.prefix
        : sftpKeyFromPath(state.sftpHomePath, true);
    // navigateToFolder lists under the current bucket, so name it first.
    state.currentBucket = bucket;
    const committed = await navigateToFolder(prefix, {
      expectedNavigationGeneration: currentNavigationGeneration(),
      internalRestore: true,
    });
    if (!committed) return false;
    renderBucketList();
    return true;
  }
  if (
    view === null ||
    view.bucket === "" ||
    !state.buckets.some((b) => b.name === view.bucket)
  ) {
    showTopLevel();
    return true;
  }
  const bucketCommitted = await selectBucket(view.bucket, {
    internalRestore: true,
  });
  if (!bucketCommitted) return false;
  if (view.prefix) {
    // A newer restore can have committed the same bucket at another prefix;
    // never navigate this tab's folder against that request.
    const prefixCommitted = await navigateToFolder(view.prefix, {
      expectedNavigationGeneration: currentNavigationGeneration(),
      internalRestore: true,
    });
    if (!prefixCommitted) return false;
  }
  return true;
}

/**
 * Apply a tab's sort and filters to state and to the controls that show them.
 * Navigation clears the object filter itself, so this runs after it. A saved
 * view's sort wins; with no view, noViewSort applies.
 */
function applyTabListing(
  view: TabView | null,
  noViewSort: SortPreference,
): void {
  clearFilterInputDebounce();
  state.filterText = view?.filterText ?? "";
  state.bucketFilterText = view?.bucketFilterText ?? "";
  const filterInput = document.getElementById(
    "filter-input",
  ) as HTMLInputElement | null;
  if (filterInput) filterInput.value = state.filterText;
  const bucketFilterInput = document.getElementById(
    "bucket-filter-input",
  ) as HTMLInputElement | null;
  if (bucketFilterInput) bucketFilterInput.value = state.bucketFilterText;
  applyViewSort(view, noViewSort);
  updateFilterClearButton();
  renderBucketList();
  if (state.currentBucket !== "") renderObjectTable();
}

/** The sort for a tab with no saved view: name ascending. */
const DEFAULT_LISTING_SORT: SortPreference = { column: "name", asc: true };

/**
 * The sort a tab shows: its saved view's sort, else noViewSort. setListingSort
 * does not write the preference back.
 */
function applyViewSort(view: TabView | null, noViewSort: SortPreference): void {
  setListingSort(
    view?.sortColumn ?? noViewSort.column,
    view?.sortAsc ?? noViewSort.asc,
  );
}

/** Re-apply the tab's filters, sort, and history after its location is committed. */
function applyRestoredTabListing(
  view: TabView | null,
  noViewSort: SortPreference,
): void {
  applyTabListing(view, noViewSort);
  if (view) {
    restoreNavHistory({ entries: view.history, index: view.historyIndex });
  } else {
    clearNavHistory();
  }
}

/** The active tab now owns a committed location; unblock mutations and settle it. */
function markActiveTabRestored(): void {
  if (!state.connected || !state.browserVisible) return;
  const tab = getActiveTab();
  if (!tabIsLive(tab, liveConnectionIdentity())) return;
  setTabLocationBlocked(false);
  setTabSettled(tab.id, true);
  document.dispatchEvent(new Event(TABS_SURFACE_EVENT));
}

/**
 * A user navigation committed its listing. Internal restores mark their
 * navigation as internal, so an event that reaches here is the user's choice:
 * it supersedes any stale restore guard and owns the tab's settled view.
 */
export function settleActiveTabAfterCommittedNavigation(): void {
  if (!state.connected || !state.browserVisible) return;
  invalidateTabTransition();
  markActiveTabRestored();
  captureActiveTabView();
}

/** Drop the old tab's rows, breadcrumbs, selection, and history before a restore. */
function clearStaleTabListing(): void {
  prepareTabListingRestore();
  renderBucketList();
}

/**
 * Show the active tab's own location after switching to a tab that shares the
 * live session. No connect or disconnect runs. The tab is settled only once its
 * location, sort, filters and history are all applied; a restore that a newer
 * restore, another active tab, or a new session supersedes applies nothing.
 */
export async function restoreActiveTabLocation(): Promise<void> {
  const tab = getActiveTab();
  const view = tab.view;
  if (!state.connected || !tabIsLive(tab, liveConnectionIdentity())) return;
  const generation = ++tabRestoreGeneration;
  const connectionId = state.connectionId;
  const isCurrent = (): boolean =>
    generation === tabRestoreGeneration &&
    state.connectionId === connectionId &&
    getActiveTab().id === tab.id;
  setTabSettled(tab.id, false);
  const token = beginTabTransition();
  try {
    setConnectionUI(state.connected);
    clearStaleTabListing();
    const committed = await openTabLocation(view);
    if (!committed || !isCurrent() || !ownsTabTransition(token)) {
      // A newer navigation (the user's, or another restore) owns the listing.
      // This restore must not settle the tab at someone else's destination.
      return;
    }
    // A tab joining the live session with no view shows name ascending, not the
    // saved preference.
    applyRestoredTabListing(view, DEFAULT_LISTING_SORT);
    markActiveTabRestored();
    setConnectionUI(state.connected);
  } catch (err) {
    if (!isCurrent()) return;
    if (await handleSftpConnectionLost(err)) return;
    // A user commit or newer restore superseded this token while the error
    // surfaced; it owns the tab and must not be cleared or blocked.
    if (!ownsTabTransition(token)) return;
    // Remove any intermediate destination (bucket root or SFTP virtual root)
    // this restore reached before the failure. Keep the tab unsettled so the
    // saved view survives, and block mutations until Retry or a user navigation
    // commits a real location.
    clearStaleTabListing();
    // End the skeleton spinner/busy state before the error row is added. The
    // empty placeholder is removed by reportNavFailure, leaving Retry visible.
    renderObjectTable();
    setTabLocationBlocked(true);
    const failedAtNavigation = currentNavigationGeneration();
    const message = `Failed to open this tab's location: ${friendlyError(err)}`;
    reportNavFailure(message, () => {
      if (getActiveTab().id !== tab.id || !isCurrent()) return;
      // A newer user navigation owns the listing now; the old retry row is stale.
      if (currentNavigationGeneration() !== failedAtNavigation) return;
      void restoreActiveTabLocation();
    });
    logActivity(message, "warning");
    renderBucketList();
  } finally {
    endTabTransition(token);
  }
}

/**
 * Plain HTTP to a non-local host sends credentials unencrypted, so it asks
 * first. Resolves true when the endpoint is not cleartext to a remote host.
 */
async function confirmCleartextEndpoint(endpoint: string): Promise<boolean> {
  if (!/^http:\/\//i.test(endpoint) || isLocalEndpoint(endpoint)) return true;
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    // URL parse failure is reported by the endpoint format check instead.
    return true;
  }
  logActivity(
    `Warning: connecting over plain HTTP to ${host}. Credentials will be sent in cleartext.`,
    "warning",
  );
  return showConfirm(
    "Insecure connection",
    `Credentials and object traffic will be sent without TLS to ${host}. Connect anyway?`,
    {
      okLabel: "Connect anyway",
      cancelLabel: "Cancel",
      okDanger: true,
    },
  );
}

/** Options for one connect. Only the SFTP passphrase retry reads them. */
export interface ConnectOptions {
  /** Ask for the passphrase when the server refuses an encrypted key with none. */
  promptForPassphrase?: boolean;
  /** Receives a passphrase the user typed for that prompt, so it can be offered for storage. */
  passphraseSink?: { value: string | null };
  /**
   * The secret in the form was typed at a prompt for this connect, not read from
   * the saved connection. It is left out of the last-connection record, so a
   * declined store leaves nothing behind and the next connect asks again.
   */
  secretIsOneTime?: boolean;
}

/** True when the connect ended because the user cancelled a dialog, not because of a failure. */
function isUserCancelledConnect(err: unknown): boolean {
  return errorText(err).replace(/\.$/, "") === USER_CANCELLED_CONNECT;
}

/** Secret stored with an SFTP record: the password, or the passphrase of a key. */
function sftpSaveInput(
  form: SftpFormValues,
  endpoint: string,
  hostKey: string,
  passphrase: string,
): SftpSavedConnectionInput {
  const input: SftpSavedConnectionInput = {
    endpoint,
    username: form.username,
    secret:
      form.auth === "password"
        ? form.password
        : form.auth === "key"
          ? passphrase
          : "",
    auth: form.auth,
    hostKey,
  };
  if (form.auth === "key" && form.key) input.privateKey = form.key.keyText;
  return input;
}

/**
 * Open the SFTP session for the form. The trust and sign-in dialogs answer the
 * server's steps. `trackGeneration` receives each connection generation this
 * attempt takes, so the caller's guards follow a passphrase retry. Resolves the
 * outcome, or rejects with the reason the connect ended. `purpose` only names
 * the trust button.
 */
async function connectSftpForForm(
  form: SftpFormValues,
  endpoint: string,
  options: ConnectOptions,
  isCancelled: () => boolean,
  trackGeneration: (generation: number) => void,
  purpose: SftpConnectPurpose = "connect",
): Promise<SftpConnectOutcome> {
  const callbacks: SftpConnectCallbacks = {
    onHostKeyUnknown: (info) => promptSftpHostKeyTrust(endpoint, info, purpose),
    onPrompt: (info) => promptSftpKeyboardInteractive(info, endpoint),
    isCancelled,
  };
  let passphrase = form.passphrase;
  for (;;) {
    const params: SftpConnectParams = {
      host: form.host,
      port: Number(form.port),
      username: form.username,
      authMethod: form.auth,
      pinnedHostKey: sftpPinFor(endpoint, form.username),
    };
    if (form.auth === "password") params.password = form.password;
    if (form.auth === "key") {
      params.privateKey = form.key?.keyText ?? "";
      if (passphrase !== "") params.passphrase = passphrase;
    }
    const pending = connectSftp(params, callbacks);
    trackGeneration(currentConnectionGeneration());
    try {
      return await pending;
    } catch (err) {
      const retryable =
        options.promptForPassphrase === true &&
        passphrase === "" &&
        form.auth === "key" &&
        isEncryptedKeyError(errorText(err)) &&
        !isCancelled();
      if (!retryable) throw err;
      const entered = await promptForMissingSecret(
        sftpRowLabel(endpoint, form.username),
        "passphrase",
      );
      if (entered === null) throw new Error(USER_CANCELLED_CONNECT);
      // Cancel can land while the prompt is open: never reconnect after it.
      if (isCancelled()) throw new Error(USER_CANCELLED_CONNECT);
      passphrase = entered;
      if (options.passphraseSink) options.passphraseSink.value = entered;
    }
  }
}

export async function handleConnect(
  options: ConnectOptions = {},
): Promise<void> {
  // Reserve the active tab before the cleartext prompt, the teardown prompt,
  // and the secret proof. Everything after the first await belongs to the tab
  // that started this connect.
  const endConnectionWork = beginConnectionWork();
  try {
    await handleConnectCore(options, endConnectionWork);
  } finally {
    endConnectionWork();
  }
}

async function handleConnectCore(
  options: ConnectOptions = {},
  releaseConnectionWork: () => void = () => undefined,
): Promise<void> {
  // Read the owner before any prompt, teardown, or proof can yield to a tab
  // change. The later bind targets this tab, never whichever is selected then.
  const connectingTabId = getActiveTab().id;
  const connectingTabName =
    (
      document.getElementById("conn-name") as HTMLInputElement | null
    )?.value.trim() ?? "";
  if (testConnectionInFlight) {
    setStatus(
      "Wait for the connection test to finish before connecting.",
      5000,
    );
    return;
  }
  // Allow superseding connects: rapid bookmark switches start a newer
  // generation in connect() that wins; stale flows exit via generation checks.
  const sftpForm = currentFormProtocol() === "sftp" ? readSftpForm() : null;
  let endpoint: string;
  let region = "";
  let accessKey: string;
  let secretKey = "";
  let sessionToken = "";
  let formIdentity: TabIdentity | null = null;
  if (sftpForm) {
    formIdentity = sftpFormIdentity(sftpForm);
    // Only a reusable live identity waits for the secret check; other connects
    // keep their synchronous path.
    if (
      formIdentity !== null &&
      reusableLiveIdentity(formIdentity) !== null &&
      (await reuseLiveSessionFromForm(
        formIdentity,
        sftpFormSecret(sftpForm, sftpForm.passphrase),
        sftpFormSecretField(sftpForm),
      ))
    ) {
      return;
    }
    const invalid = validateSftpDraft(sftpDraftFromForm(sftpForm));
    if (invalid) {
      setConnectionFormError(invalid.message, invalid.fieldId);
      setStatus(invalid.message);
      return;
    }
    endpoint = formatSftpEndpoint(sftpForm.host, Number(sftpForm.port));
    accessKey = sftpForm.username;
  } else {
    const inputs = getConnectionInputs();
    endpoint = inputs.endpoint;
    region = inputs.region;
    accessKey = inputs.accessKey;
    secretKey = inputs.secretKey;
    sessionToken = inputs.sessionToken;
    formIdentity = { protocol: "s3", endpoint, accessKey };
    // The live session already holds this identity: no secret is needed.
    if (
      reusableLiveIdentity(formIdentity) !== null &&
      (await reuseLiveSessionFromForm(
        formIdentity,
        secretKey,
        "conn-secret-key",
      ))
    ) {
      return;
    }
    if (!endpoint || !accessKey || !secretKey) {
      const message = "Endpoint, access key, and secret key are required.";
      const invalidField = !endpoint
        ? "conn-endpoint"
        : !accessKey
          ? "conn-access-key"
          : "conn-secret-key";
      setConnectionFormError(message, invalidField);
      setStatus(message);
      return;
    }
    if (!/^https?:\/\/.+/i.test(endpoint)) {
      const message = "Endpoint must start with http:// or https://.";
      setConnectionFormError(message, "conn-endpoint");
      setStatus(message);
      return;
    }
  }

  setConnectionFormError(null);
  // Confirm cleartext before this connect takes the pending slot or the busy
  // state. A declined dialog then cannot reset a connect that is still running,
  // and a dialog left open cannot be cancelled as if it were the connect.
  if (!(await confirmCleartextEndpoint(endpoint))) {
    setStatus("Connection cancelled.", 5000);
    return;
  }
  if (isSavedConnectionsLocked() || isConnectionAccessLocked()) return;
  // From a tab that is not showing the live session (the connect screen of a new
  // or offline tab), a different identity closes the live session first, with the
  // same prompt and order a saved-connection switch uses. While the browser is
  // visible, connect() supersedes the session as before. The same identity
  // reconnects in place, and a session whose identity is not known yet is left
  // to connect() as well.
  const liveNow = liveConnectionIdentity();
  if (
    liveNow !== null &&
    !state.browserVisible &&
    !sameIdentity(liveNow, formIdentity)
  ) {
    if (!(await confirmSessionTeardown("Switching connections"))) return;
    if (!(await handleDisconnect())) return;
    // A lock can land while the disconnect drains. Do not publish a session
    // into a locked app.
    if (isSavedConnectionsLocked() || isConnectionAccessLocked()) return;
  }
  state.connecting = true;
  const attempt: ConnectAttempt = {
    cancelled: false,
    sessionId: "",
    releaseWork: releaseConnectionWork,
  };
  pendingConnectAttempt = attempt;
  setConnectButtonBusy(true);
  const wasConnected = state.connected;
  let establishedConnectionId = "";
  let workflowGeneration = 0;
  let saveWarning: string | null = null;
  let focusAfterFailure: string | null = null;

  try {
    setStatus("Connecting…");
    const connectionAttempt: Promise<{
      region: string;
      sftp: SftpConnectOutcome | null;
    }> = sftpForm
      ? connectSftpForForm(
          sftpForm,
          endpoint,
          options,
          () => attempt.cancelled,
          (generation) => {
            workflowGeneration = generation;
          },
        ).then((sftp) => ({ region: "", sftp }))
      : connect(endpoint, region, accessKey, secretKey, sessionToken).then(
          (resolved) => ({ region: resolved, sftp: null }),
        );
    if (!sftpForm) workflowGeneration = currentConnectionGeneration();
    let generation = workflowGeneration;
    const resolved = await connectionAttempt;
    // A passphrase retry takes a newer generation; follow the latest one.
    generation = workflowGeneration;
    establishedConnectionId = state.connectionId;
    attempt.sessionId = establishedConnectionId;
    if (attempt.cancelled) {
      // Cancel already restored the form; release the session this connect
      // published so a cancelled attempt does not stay connected.
      await releaseEstablishedSession(establishedConnectionId);
      return;
    }
    if (!sftpForm) {
      (document.getElementById("conn-region") as HTMLInputElement).value =
        resolved.region;
    }
    try {
      if (sftpForm && resolved.sftp) {
        const record = sftpSaveInput(
          sftpForm,
          endpoint,
          resolved.sftp.hostKey,
          options.passphraseSink?.value ?? sftpForm.passphrase,
        );
        const secretIsOneTime =
          options.secretIsOneTime === true ||
          typeof options.passphraseSink?.value === "string";
        if (secretIsOneTime) record.secret = "";
        await saveSftpConnection(establishedConnectionId, record);
      } else {
        await saveConnection(
          establishedConnectionId,
          endpoint,
          resolved.region,
          accessKey,
          options.secretIsOneTime === true ? "" : secretKey,
          sessionToken,
        );
      }
    } catch (saveErr) {
      if (attempt.cancelled) {
        await releaseEstablishedSession(establishedConnectionId);
        return;
      }
      if (!isGenerationCurrent(generation, establishedConnectionId)) {
        return;
      }
      saveWarning = `Connected (credentials not saved: ${saveErr}).`;
      logActivity(
        `Connected, but failed to save credentials: ${saveErr}`,
        "warning",
      );
    }
    // Cancel may arrive while credentials are saving: never publish a session
    // the user already gave up on.
    if (attempt.cancelled) {
      await releaseEstablishedSession(establishedConnectionId);
      return;
    }
    if (!isGenerationCurrent(generation, establishedConnectionId)) {
      return;
    }
    if (sftpForm && resolved.sftp) {
      // The host key was trusted for this connect: pin it for the identity.
      lastSftpPin = {
        endpoint,
        username: accessKey,
        hostKey: resolved.sftp.hostKey,
      };
      await pinSftpBookmarkHostKey(endpoint, accessKey, resolved.sftp.hostKey);
    }
    renderBucketListSkeleton();
    await refreshBuckets();
    if (attempt.cancelled) {
      await releaseEstablishedSession(establishedConnectionId);
      return;
    }
    if (!isGenerationCurrent(generation, establishedConnectionId)) {
      return;
    }
    state.bucketFilterText = "";
    const bucketFilterInput = document.getElementById(
      "bucket-filter-input",
    ) as HTMLInputElement | null;
    if (bucketFilterInput) bucketFilterInput.value = "";
    renderBucketList();
    connectedAccessKey = accessKey;
    // The proof covers the secret this connect used, so a later form connect can be checked.
    liveSecretProof = proveLiveSecret(
      sftpForm
        ? sftpFormSecret(
            sftpForm,
            options.passphraseSink?.value ?? sftpForm.passphrase,
          )
        : secretKey,
    );
    // The tab that started the connect becomes the live one and holds this
    // identity, even if an obsolete tab change slipped past the reservation.
    const live = liveConnectionIdentity();
    if (live !== null) bindTab(connectingTabId, live);
    connectedTabName = { tabId: connectingTabId, name: connectingTabName };
    // Mark the saved connection (if any) as just used for the reconnect card
    // and the last-used markers; the bucket/prefix memory updates on restore
    // and on disconnect.
    touchActiveConnectionUse();
    // The session belongs to the tab that started it; never leave a different
    // tab selected while that tab shows the connect screen.
    if (getActiveTab().id !== connectingTabId) setActiveTab(connectingTabId);
    // Show the connected layout before the last bucket's listing starts, so a
    // slow or stalled listing never looks like a hung reconnect.
    setConnectionUI(true);
    setStatus(saveWarning ?? "Connected.", 5000);
    logActivity(`Connected to ${endpoint}.`, "success");
    finishConnectAttempt(attempt, generation);
    // Publish and ownership are settled; only the listing restore remains. Let
    // the user switch tabs while a slow listing runs; the restore guards stop
    // its follow-up work if the tab changes.
    releaseConnectionWork();

    // The connecting tab is unsettled while its location restores, so its view
    // is not captured mid-restore. The restore settles it when it returns.
    setTabSettled(connectingTabId, false);
    const restored = await restoreLastBucket(
      generation,
      establishedConnectionId,
    );
    if (!isGenerationCurrent(generation, establishedConnectionId)) {
      return;
    }
    // A failed restore stays unsettled, so leaving the tab cannot overwrite
    // its saved view with the cleared listing.
    if (restored && getActiveTab().id === connectingTabId) {
      setTabSettled(connectingTabId, true);
    }
    try {
      await recoverPendingTransfers();
      await resumeRecoveredTransfersAfterConnect();
    } catch (recoveryError) {
      const message = `Connected, but transfer recovery is still pending: ${friendlyError(recoveryError)}`;
      setStatus(message, 8000);
      logActivity(message, "warning");
    }
  } catch (e) {
    if (attempt.cancelled) {
      // A cancelled workflow may have published a session just before the
      // failure surfaced. Release only that exact session.
      await releaseEstablishedSession(establishedConnectionId);
      return;
    }
    const stillOwnSession =
      Boolean(establishedConnectionId) &&
      state.connectionId === establishedConnectionId;
    /** Cleanup closed this workflow's own session, so its generation bump is ours. */
    let cleanedUpOwnSession = false;
    if (stillOwnSession) {
      try {
        const disconnected = await disconnect(establishedConnectionId);
        if (!disconnected) return;
        cleanedUpOwnSession = true;
      } catch (disconnectErr) {
        const message = `Connection setup failed, and cleanup failed: ${friendlyError(disconnectErr)}`;
        setConnectionFormError(message);
        setStatus(message);
        setConnectionUI(state.connected);
        logActivity(message, "error");
        return;
      }
    } else if (establishedConnectionId) {
      return;
    }
    // Guard stale error renders: a superseded connect must not repaint. The
    // generation bump from this workflow's own cleanup is not supersession, so
    // the failure still has to reach the form and restore its busy state.
    if (
      !cleanedUpOwnSession &&
      workflowGeneration &&
      currentConnectionGeneration() !== workflowGeneration
    ) {
      return;
    }
    renderBucketList();
    if (sftpForm && isUserCancelledConnect(e)) {
      // The user declined the host key or a prompt: that is not a failure.
      setConnectionUI(wasConnected && state.connected);
      setStatus("Connection cancelled.", 5000);
      return;
    }
    const message = `Connection failed: ${friendlyError(e)}`;
    setConnectionFormError(message);
    setStatus(message);
    setConnectionUI(wasConnected && state.connected);
    logActivity(message, "error");
    // Move focus off the (re-enabled) Connect button to the form so the
    // error is announced where the user is working.
    focusAfterFailure = sftpForm
      ? sftpFailureFocusTarget(
          errorText(e),
          sftpForm.auth,
          formElement("conn-sftp-reset-hostkey")?.hidden === false,
        )
      : "conn-endpoint";
  } finally {
    // Shared busy state belongs to the attempt that holds the pending slot. A
    // superseded attempt must not reset what a newer connect now owns.
    const ownsAttempt = pendingConnectAttempt === attempt;
    if (ownsAttempt) pendingConnectAttempt = null;
    if (ownsAttempt) {
      // This attempt owns the shared busy state. Its own cleanup may have
      // bumped the generation, which must not leave "Cancel" and a disabled
      // form behind. A newer attempt replaces the pending slot first and is
      // therefore never reset here.
      state.connecting = false;
      setConnectButtonBusy(false);
    }
    if (focusAfterFailure) focusConnectionField(focusAfterFailure);
    refreshSftpResetButton();
  }
}

/** Connect has produced a live session; release the busy form before listing buckets. */
function finishConnectAttempt(
  attempt: ConnectAttempt,
  generation: number,
): void {
  if (pendingConnectAttempt === attempt) pendingConnectAttempt = null;
  finishConnecting(generation);
  setConnectButtonBusy(false);
}

export async function handleDisconnect(
  options: { skipInspectorPrompt?: boolean } = {},
): Promise<boolean> {
  // Unsaved Properties edits belong to the session being torn down. Ask before
  // the inspector is closed; Cancel keeps both the session and the edits.
  // Auto-lock skips this: the vault is already locked, so prompting would stall
  // the teardown behind a dialog whose edits can no longer be saved.
  if (!options.skipInspectorPrompt) {
    if (!(await requestCloseInspector())) return false;
  } else {
    setInspectorOpen(false);
  }
  // Keep the tab's own view before the teardown clears state.
  captureActiveTabView();
  // Snapshot the location under the saved connection's name+endpoint before
  // the teardown clears state, so switching back restores it.
  rememberActiveConnectionLocation();
  // Decide before the teardown whether the active tab owns the live session.
  // A background tab's connect form is the user's work and stays untouched.
  // Ownership, not browse readiness: a live tab that is transitioning or blocked
  // still gets its own identity back.
  const teardownShowsBrowser = tabIsLive(
    getActiveTab(),
    liveConnectionIdentity(),
  );
  let disconnected: boolean;
  try {
    disconnected = await disconnect();
  } catch (err) {
    logActivity(`Disconnect error: ${err}`, "error");
    setConnectionUI(state.connected);
    setStatus(`Disconnect failed: ${friendlyError(err)}`, 5000);
    setConnectButtonBusy(false);
    return false;
  }
  // A resolved old disconnect may have been superseded by a newer session.
  // Only the call that actually cleared connection state owns the UI teardown.
  if (!disconnected || state.connected) {
    setConnectButtonBusy(false);
    return false;
  }

  const disconnectedTab = getActiveTab();
  const restoredName =
    connectedTabName?.tabId === disconnectedTab.id ? connectedTabName.name : "";
  connectedTabName = null;
  invalidateTabTransition();
  connectedAccessKey = "";
  liveSecretProof = null;
  clearFilterInputDebounce();
  state.filterText = "";
  const filterInput = document.getElementById(
    "filter-input",
  ) as HTMLInputElement | null;
  if (filterInput) filterInput.value = "";
  state.bucketFilterText = "";
  const bucketFilterInput = document.getElementById(
    "bucket-filter-input",
  ) as HTMLInputElement | null;
  if (bucketFilterInput) bucketFilterInput.value = "";

  clearNavHistory();
  clearSelection();
  setInspectorOpen(false);
  // Release mobile sidebar-owned inert state before swapping to the reconnect UI.
  setSidebarOpen(false);
  setConnectionUI(false);
  setConnectButtonBusy(false);
  if (teardownShowsBrowser) dom.connectBtn.focus();
  showEmptyState();
  // The shared form must not keep another tab's secret material behind the
  // connect screen. Show the identity of the tab that just went offline; its
  // secret is never retained.
  if (
    teardownShowsBrowser &&
    !isSavedConnectionsLocked() &&
    !isConnectionAccessLocked()
  ) {
    const active = getActiveTab();
    if (active.identity !== null) {
      prefillConnectionForm(active.identity);
    } else {
      clearConnectionFormSecrets();
    }
    const nameInput = document.getElementById(
      "conn-name",
    ) as HTMLInputElement | null;
    if (nameInput) nameInput.value = restoredName;
  }
  setStatus("Disconnected.", 5000);
  logActivity("Disconnected from endpoint.", "info");
  return true;
}

/** Disconnect action: confirms first when transfers would be paused. */
export async function handleDisconnectRequest(): Promise<void> {
  if (state.connected) {
    if (!(await confirmSessionTeardown("Disconnecting"))) return;
  }
  await handleDisconnect();
}

/* ==========================================================================
 * Test connection: verify credentials without keeping a session.
 * ========================================================================== */

let testConnectionInFlight = false;
/** One test workflow; cancel flips `cancelled` so the flow discards its result. */
interface TestConnectionAttempt {
  cancelled: boolean;
  sessionId: string | null;
  generation: number;
}
let pendingTestAttempt: TestConnectionAttempt | null = null;

function setTestButtonBusy(busy: boolean): void {
  const btn = document.getElementById(
    "conn-test-btn",
  ) as HTMLButtonElement | null;
  if (!btn) return;
  btn.disabled = busy || state.connected || state.connecting;
  if (busy) {
    btn.dataset.busy = "true";
    btn.innerHTML = `<span class="spinner spinner--btn" aria-hidden="true"></span> Testing…`;
  } else {
    delete btn.dataset.busy;
    btn.textContent = "Test connection";
  }
}

/**
 * Close the throwaway session minted for a connection test. Only the exact
 * session and generation connect() published are torn down: a session that a
 * newer real connect published is left to its own owner.
 */
async function endTestSession(
  testSessionId: string | null,
  testGeneration: number,
): Promise<void> {
  if (!testSessionId || testGeneration === 0) return;
  if (state.connectionId !== testSessionId) return;
  if (currentConnectionGeneration() !== testGeneration) return;
  await disconnect(testSessionId);
}

/** A test's throwaway session would not close, so it may still be open: say so. */
function reportTestSessionCleanupFailure(err: unknown): void {
  const message = `Connection test cleanup failed, and the test session may still be open: ${friendlyError(err)}`;
  setStatus(message, 8000);
  logActivity(message, "error");
  showToast(message, { type: "error", duration: 8000 });
}

/**
 * Abandon an in-flight connection test (lock paths). The throwaway session it
 * may already have published is released; the workflow's own generation guard
 * stops it from writing a result afterwards.
 */
export function cancelPendingTestConnection(): void {
  const attempt = pendingTestAttempt;
  if (!attempt && !testConnectionInFlight) return;
  if (attempt) attempt.cancelled = true;
  cancelSftpConnectInFlight();
  closeSftpConnectDialogs();
  pendingTestAttempt = null;
  testConnectionInFlight = false;
  dom.connectBtn.disabled = false;
  setTestButtonBusy(false);
  if (!state.connecting && !inlineEditSaving) setConnectionFormDisabled(false);
  if (attempt?.sessionId) {
    void endTestSession(attempt.sessionId, attempt.generation).catch(
      reportTestSessionCleanupFailure,
    );
  }
}

/**
 * Test connection: connect → list_buckets → disconnect. No session is kept:
 * fail closed, the throwaway session is torn down even when the listing
 * fails, and a missing session id never becomes a retained one.
 */
export async function handleTestConnection(): Promise<void> {
  if (state.connected || state.connecting || testConnectionInFlight) return;
  if (currentFormProtocol() === "sftp") {
    await handleSftpTestConnection();
    return;
  }
  const { endpoint, region, accessKey, secretKey, sessionToken } =
    getConnectionInputs();
  const missingField = !endpoint
    ? "conn-endpoint"
    : !accessKey
      ? "conn-access-key"
      : !secretKey
        ? "conn-secret-key"
        : null;
  if (missingField) {
    const message = "Endpoint, access key, and secret key are required.";
    setConnectionFormError(message, missingField);
    setStatus(message);
    return;
  }
  if (!/^https?:\/\/.+/i.test(endpoint)) {
    const message = "Endpoint must start with http:// or https://.";
    setConnectionFormError(message, "conn-endpoint");
    setStatus(message);
    return;
  }

  setConnectionFormError(null);
  testConnectionInFlight = true;
  dom.connectBtn.disabled = true;
  setTestButtonBusy(true);
  setConnectionFormDisabled(true);
  const attempt: TestConnectionAttempt = {
    cancelled: false,
    sessionId: null,
    generation: 0,
  };
  pendingTestAttempt = attempt;
  try {
    if (!(await confirmCleartextEndpoint(endpoint))) {
      setStatus("Connection test cancelled.", 5000);
      return;
    }
    if (attempt.cancelled) return;
    setStatus("Testing connection…");
    const resolvedRegion = await connect(
      endpoint,
      region,
      accessKey,
      secretKey,
      sessionToken,
    );
    attempt.sessionId = state.connectionId;
    attempt.generation = currentConnectionGeneration();
    if (attempt.cancelled) return;
    await refreshBuckets();
    if (
      attempt.cancelled ||
      !attempt.sessionId ||
      !isGenerationCurrent(attempt.generation, attempt.sessionId)
    ) {
      return;
    }
    // The form may have been switched to another saved connection while the
    // test ran. Never write this test's resolved region into that form.
    const current = getConnectionInputs();
    const formStillMatches =
      current.endpoint === endpoint && current.accessKey === accessKey;
    if (!formStillMatches) return;
    const regionInput = document.getElementById(
      "conn-region",
    ) as HTMLInputElement | null;
    if (regionInput && resolvedRegion) regionInput.value = resolvedRegion;
    setStatus("Connection test succeeded.", 5000);
    logActivity(`Connection test to ${endpoint} succeeded.`, "success");
  } catch (err) {
    if (attempt.cancelled) return;
    const message = `Connection test failed: ${friendlyError(err)}`;
    setConnectionFormError(message);
    setStatus(message, 8000);
    logActivity(message, "error");
  } finally {
    // Belt and braces: a test never leaves a live session behind, and it
    // never closes a newer real session that replaced its throwaway one.
    const ownsAttempt = pendingTestAttempt === attempt;
    try {
      await endTestSession(attempt.sessionId, attempt.generation);
    } catch (cleanupErr) {
      reportTestSessionCleanupFailure(cleanupErr);
    }
    if (ownsAttempt) {
      pendingTestAttempt = null;
      testConnectionInFlight = false;
      dom.connectBtn.disabled = false;
      if (!state.connecting && !inlineEditSaving)
        setConnectionFormDisabled(false);
      setTestButtonBusy(false);
    }
    refreshConnectionSwitcher();
  }
}

/**
 * Test an SFTP connection: the same connect and dialogs as Connect, then the
 * session it created is disconnected. Nothing is saved or pinned by a test.
 */
async function handleSftpTestConnection(): Promise<void> {
  const form = readSftpForm();
  const invalid = validateSftpDraft(sftpDraftFromForm(form));
  if (invalid) {
    setConnectionFormError(invalid.message, invalid.fieldId);
    setStatus(invalid.message);
    return;
  }
  const endpoint = formatSftpEndpoint(form.host, Number(form.port));
  setConnectionFormError(null);
  testConnectionInFlight = true;
  dom.connectBtn.disabled = true;
  setTestButtonBusy(true);
  setConnectionFormDisabled(true);
  const attempt: TestConnectionAttempt = {
    cancelled: false,
    sessionId: null,
    generation: 0,
  };
  pendingTestAttempt = attempt;
  try {
    setStatus("Testing connection…");
    await connectSftpForForm(
      form,
      endpoint,
      {},
      () => attempt.cancelled,
      (generation) => {
        attempt.generation = generation;
      },
      "test",
    );
    attempt.sessionId = state.connectionId;
    attempt.generation = currentConnectionGeneration();
    if (attempt.cancelled) return;
    setStatus("Connection test succeeded.", 5000);
    logActivity(`Connection test to ${endpoint} succeeded.`, "success");
  } catch (err) {
    if (attempt.cancelled) return;
    if (isUserCancelledConnect(err)) {
      setStatus("Connection test cancelled.", 5000);
      return;
    }
    const message = `Connection test failed: ${friendlyError(err)}`;
    setStatus(message, 8000);
    logActivity(message, "error");
  } finally {
    const ownsAttempt = pendingTestAttempt === attempt;
    try {
      await endTestSession(attempt.sessionId, attempt.generation);
    } catch (cleanupErr) {
      reportTestSessionCleanupFailure(cleanupErr);
    }
    if (ownsAttempt) {
      pendingTestAttempt = null;
      testConnectionInFlight = false;
      dom.connectBtn.disabled = false;
      if (!state.connecting && !inlineEditSaving)
        setConnectionFormDisabled(false);
      setTestButtonBusy(false);
    }
    refreshConnectionSwitcher();
  }
}

/* ==========================================================================
 * Provider presets, per-field blur validation, and form wiring.
 * ========================================================================== */

/** Prefill the endpoint/region for a provider preset selection. */
export function applyProviderPreset(preset: string): void {
  const endpointInput = document.getElementById(
    "conn-endpoint",
  ) as HTMLInputElement | null;
  const regionInput = document.getElementById(
    "conn-region",
  ) as HTMLInputElement | null;
  const r2Row = document.getElementById("conn-r2-account-row");
  const r2Account = document.getElementById(
    "conn-r2-account",
  ) as HTMLInputElement | null;
  if (r2Row) r2Row.hidden = preset !== "cloudflare";
  if (preset !== "cloudflare" && r2Account) r2Account.value = "";

  if (preset === "aws") {
    // Selecting AWS prefills the default region; editing the region then
    // rewrites the endpoint from it.
    if (endpointInput) endpointInput.value = awsRegionalEndpoint("us-east-1");
    if (regionInput) regionInput.value = "us-east-1";
  } else if (preset === "do") {
    if (endpointInput)
      endpointInput.value = "https://nyc3.digitaloceanspaces.com";
    if (regionInput) regionInput.value = "nyc3";
  } else if (preset === "backblaze") {
    if (endpointInput)
      endpointInput.value = "https://s3.us-west-004.backblazeb2.com";
    if (regionInput) regionInput.value = "us-west-004";
  } else if (preset === "cloudflare") {
    // The endpoint is built from the Account ID as it is typed.
    if (endpointInput) endpointInput.value = "";
    if (regionInput) regionInput.value = "auto";
    r2Account?.focus();
  } else if (preset === "minio") {
    if (endpointInput) endpointInput.value = "http://localhost:9000";
    if (regionInput) regionInput.value = "us-east-1";
  } else if (preset === "wasabi") {
    if (endpointInput) endpointInput.value = "https://s3.wasabisys.com";
    if (regionInput) regionInput.value = "us-east-1";
  }
  // "custom" and the empty choice prefill nothing.
  updateBookmarkBtn();
}

/** Reset preset-derived fields (New connection, after saving an edit). */
function resetProviderPresetFields(): void {
  const preset = document.getElementById(
    "conn-provider-preset",
  ) as HTMLSelectElement | null;
  if (preset) preset.value = "";
  const r2Row = document.getElementById("conn-r2-account-row");
  if (r2Row) r2Row.hidden = true;
  const r2Account = document.getElementById(
    "conn-r2-account",
  ) as HTMLInputElement | null;
  if (r2Account) r2Account.value = "";
}

/** Per-field validation for blur; null when the field is acceptable. */
function validateConnectionField(fieldId: string): string | null {
  const input = document.getElementById(fieldId) as HTMLInputElement | null;
  const value = input?.value.trim() ?? "";
  switch (fieldId) {
    case "conn-sftp-host":
    case "conn-sftp-port": {
      const error = validateSftpDraft(
        fieldId === "conn-sftp-host"
          ? { ...readSftpDraftForBlur(), host: value }
          : { ...readSftpDraftForBlur(), port: value },
        { requireSecret: false },
      );
      return error?.fieldId === fieldId ? error.message : null;
    }
    case "conn-sftp-username":
      return value ? null : "Username is required.";
    case "conn-endpoint":
      if (!value) return "Endpoint is required.";
      if (!/^https?:\/\/.+/i.test(value)) {
        return "Endpoint must start with http:// or https://.";
      }
      return null;
    case "conn-access-key":
      return value ? null : "Access key is required.";
    case "conn-secret-key":
      return value ? null : "Secret key is required.";
    case "conn-r2-account":
      return value ? null : "Account ID is required for Cloudflare R2.";
    default:
      return null;
  }
}

/** The SFTP draft as the form holds it now, for one field's blur check. */
function readSftpDraftForBlur(): SftpDraft {
  return sftpDraftFromForm(readSftpForm());
}

let connectionScreenExtrasWired = false;

/**
 * Wire everything this screen owns that is not in app-events: the header
 * switcher, the test-connection button, the saved-list filter, the reconnect
 * card, preset-derived fields, and per-field blur validation. Idempotent.
 */
export function wireConnectionScreenExtras(): void {
  if (connectionScreenExtrasWired) return;
  connectionScreenExtrasWired = true;
  wireConnectionSwitcher();

  document.getElementById("conn-test-btn")?.addEventListener("click", () => {
    void handleTestConnection().catch((err) =>
      reportAsyncActionFailure("Test connection", err),
    );
  });

  // SFTP form: the protocol switch, the auth method, the key picker, the
  // password reveal, Enter to connect, and the host key reset.
  for (const radio of document.querySelectorAll<HTMLInputElement>(
    'input[name="conn-protocol"]',
  )) {
    radio.addEventListener("change", handleProtocolChange);
  }
  formElement<HTMLSelectElement>("conn-sftp-auth")?.addEventListener(
    "change",
    () => {
      setConnectionFormError(null);
      applyProtocolLayout(currentFormProtocol());
    },
  );
  formElement<HTMLButtonElement>("conn-sftp-key-choose")?.addEventListener(
    "click",
    () => {
      void chooseSftpKey().catch((err) =>
        reportAsyncActionFailure("Choose SSH key", err),
      );
    },
  );
  formElement<HTMLButtonElement>("conn-sftp-reset-hostkey")?.addEventListener(
    "click",
    () => {
      void resetSftpHostKey().catch((err) =>
        reportAsyncActionFailure("Reset host key", err),
      );
    },
  );
  for (const [toggleId, inputId] of [
    ["sftp-password-toggle", "conn-sftp-password"],
    ["sftp-passphrase-toggle", "conn-sftp-passphrase"],
  ] as const) {
    const toggle = formElement<HTMLButtonElement>(toggleId);
    const input = formInput(inputId);
    toggle?.addEventListener("click", () => {
      if (!input) return;
      const revealed = input.type === "text";
      input.type = revealed ? "password" : "text";
      if (toggle) {
        toggle.textContent = revealed ? "Show" : "Hide";
        toggle.setAttribute("aria-pressed", String(!revealed));
      }
    });
  }
  for (const id of [
    "conn-sftp-host",
    "conn-sftp-port",
    "conn-sftp-username",
    "conn-sftp-password",
    "conn-sftp-passphrase",
  ]) {
    formElement(id)?.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key !== "Enter") return;
      event.preventDefault();
      void handleConnect();
    });
  }
  for (const id of ["conn-sftp-host", "conn-sftp-port", "conn-sftp-username"]) {
    formElement(id)?.addEventListener("input", updateBookmarkBtn);
  }

  const filterInput = document.getElementById("conn-saved-filter");
  filterInput?.addEventListener("input", () => {
    refreshSavedConnectionsList();
  });

  document
    .getElementById("reconnect-card-btn")
    ?.addEventListener("click", () => {
      if (isSavedConnectionsLocked()) {
        void unlockHandler?.();
        return;
      }
      const recent = mostRecentRememberedConnection(getBookmarks());
      const bookmark = recent
        ? getBookmarks().find(
            (b) => b.name === recent.name && b.endpoint === recent.endpoint,
          )
        : undefined;
      if (!bookmark) return;
      void switchToBookmark(
        bookmark.name,
        bookmark.endpoint,
        bookmark.region,
        bookmark.access_key,
        bookmark.secret_key,
        bookmark.session_token ?? "",
      );
    });

  const presetSelect = document.getElementById(
    "conn-provider-preset",
  ) as HTMLSelectElement | null;
  const endpointInput = document.getElementById(
    "conn-endpoint",
  ) as HTMLInputElement | null;
  const regionInput = document.getElementById(
    "conn-region",
  ) as HTMLInputElement | null;
  const r2Account = document.getElementById(
    "conn-r2-account",
  ) as HTMLInputElement | null;

  // Hand-editing the endpoint drops the preset to Custom.
  endpointInput?.addEventListener("input", () => {
    if (presetSelect && presetSelect.value !== "custom") {
      presetSelect.value = "custom";
    }
    const r2Row = document.getElementById("conn-r2-account-row");
    if (r2Row) r2Row.hidden = true;
    updateBookmarkBtn();
  });

  // Changing the AWS region rewrites the AWS endpoint from it.
  regionInput?.addEventListener("input", () => {
    if (presetSelect?.value !== "aws" || !endpointInput) return;
    const region = regionInput.value.trim() || "us-east-1";
    endpointInput.value = awsRegionalEndpoint(region);
  });

  // The R2 preset builds the endpoint from the Account ID.
  r2Account?.addEventListener("input", () => {
    if (presetSelect?.value !== "cloudflare" || !endpointInput) return;
    const account = r2Account.value.trim();
    endpointInput.value = account
      ? `https://${account}.r2.cloudflarestorage.com`
      : "";
    updateBookmarkBtn();
  });

  // Validate on blur with a per-field error through setConnectionFormError.
  let blurErrorOwner: string | null = null;
  const reportBlurError = (fieldId: string): void => {
    const error = validateConnectionField(fieldId);
    if (error) {
      blurErrorOwner = fieldId;
      setConnectionFormError(error, fieldId, { focus: false });
    } else if (blurErrorOwner === fieldId) {
      blurErrorOwner = null;
      setConnectionFormError(null);
    }
  };
  for (const fieldId of [
    "conn-endpoint",
    "conn-region",
    "conn-r2-account",
    "conn-access-key",
    "conn-secret-key",
    "conn-name",
    "conn-sftp-host",
    "conn-sftp-port",
    "conn-sftp-username",
  ]) {
    const input = document.getElementById(fieldId);
    input?.addEventListener("blur", () => reportBlurError(fieldId));
    input?.addEventListener("input", () => {
      if (blurErrorOwner === fieldId && !validateConnectionField(fieldId)) {
        blurErrorOwner = null;
        setConnectionFormError(null);
      }
    });
  }
}

/** Apply an inline edit to the saved connection it was opened from. */
async function saveInlineBookmarkEdit(
  target: Bookmark,
  revision: number,
  values: {
    endpoint: string;
    region: string;
    accessKey: string;
    secretKey: string;
    sessionToken: string;
    providedName: string;
  },
): Promise<void> {
  if (inlineEditSaving) return;
  const name = values.providedName || target.name;
  if (!values.endpoint || !values.accessKey) {
    const invalidField = values.endpoint ? "conn-access-key" : "conn-endpoint";
    const message = "Fill in endpoint and access key to save a connection.";
    setConnectionFormError(message, invalidField);
    setStatus(message);
    return;
  }
  const accessKeyChanged = values.accessKey !== target.access_key;
  // Same rule as the Settings editor: a changed access key cannot reuse the
  // old secret, so it must come with a new one.
  if (accessKeyChanged && !values.secretKey) {
    const message = "Enter the secret key for the new access key.";
    setConnectionFormError(message, "conn-secret-key");
    setStatus(message);
    return;
  }

  // A blank secret or session token keeps the stored one. A changed access key
  // drops the old session token, because it belongs to the old key; a typed
  // token rotates it for the same key.
  const patch: BookmarkPatch = {
    name,
    endpoint: values.endpoint,
    region: values.region,
    access_key: values.accessKey,
  };
  if (values.secretKey) patch.secret_key = values.secretKey;
  if (values.sessionToken) patch.session_token = values.sessionToken;
  else if (accessKeyChanged) patch.session_token = undefined;

  inlineEditSaving = true;
  setConnectionFormDisabled(true);
  try {
    const stillSaved = getBookmarks().some(
      (b) =>
        b.endpoint === target.endpoint && b.access_key === target.access_key,
    );
    if (!stillSaved) {
      setStatus("That saved connection is no longer saved.", 5000);
      setInlineEditBookmark(null);
      updateBookmarkBtn();
      return;
    }
    const updated = await updateBookmark(
      { endpoint: target.endpoint, access_key: target.access_key },
      patch,
    );
    const stillEditing =
      inlineEditRevision === revision && inlineEditingBookmark === target;
    if (!stillEditing) return;
    if (!updated) {
      setStatus("That saved connection is no longer saved.", 5000);
    } else {
      if (name !== target.name || values.endpoint !== target.endpoint) {
        forgetConnectionLocation(target.name, target.endpoint);
      }
      showToast(`Updated "${name}".`, { type: "success" });
      setConnectionInputs(
        values.endpoint,
        values.region,
        values.accessKey,
        values.secretKey,
        values.sessionToken,
      );
    }
    setInlineEditBookmark(null);
    updateBookmarkBtn();
  } catch (err) {
    if (inlineEditRevision === revision && inlineEditingBookmark === target) {
      setConnectionFormError(
        `Could not update "${name}": ${friendlyError(err)}`,
      );
    }
  } finally {
    inlineEditSaving = false;
    // Leave the form disabled only while a connect/test owns it.
    if (!state.connecting && !testConnectionInFlight) {
      setConnectionFormDisabled(false);
    }
    refreshBookmarkBar();
  }
}

/** Save an SFTP connection from the form, pinning the host key this view knows. */
async function saveSftpBookmarkFromForm(providedName: string): Promise<void> {
  const form = readSftpForm();
  const invalid = validateSftpDraft(sftpDraftFromForm(form), {
    requireSecret: false,
  });
  if (invalid) {
    setConnectionFormError(invalid.message, invalid.fieldId);
    setStatus(invalid.message);
    return;
  }
  const endpoint = formatSftpEndpoint(form.host, Number(form.port));
  const sftp: SftpSettings = { auth: form.auth };
  if (form.auth === "key" && form.key) sftp.private_key = form.key.keyText;
  const hostKey = sftpPinFor(endpoint, form.username);
  if (hostKey) sftp.host_key = hostKey;
  const secretKey =
    form.auth === "password"
      ? form.password
      : form.auth === "key"
        ? form.passphrase
        : "";
  await saveDraftAsBookmark({
    endpoint,
    region: "",
    accessKey: form.username,
    secretKey,
    sessionToken: "",
    providedName,
    sftp,
  });
}

/**
 * Save a new saved connection from a draft. An identical endpoint and access
 * key is treated as the same connection; a duplicate draft is refused. The S3
 * and SFTP drafts share the name prompt and the duplicate rules.
 */
async function saveDraftAsBookmark(draft: {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  sessionToken: string;
  providedName: string;
  sftp?: SftpSettings;
}): Promise<void> {
  const { endpoint, region, accessKey, secretKey, sessionToken, providedName } =
    draft;
  const existing = getBookmarks().find(
    (b) => b.endpoint === endpoint && b.access_key === accessKey,
  );
  // SFTP forms have no access key field: their collision names the username.
  const sftpDraft = draft.sftp;
  const identity = sftpDraft
    ? {
        fieldId: "conn-sftp-username",
        pair: "host and username",
        change: "Change the username or host",
      }
    : {
        fieldId: "conn-access-key",
        pair: "endpoint and access key",
        change: "Change the access key or endpoint",
      };
  const secretNoun = sftpDraft
    ? sftpDraft.auth === "key"
      ? "passphrase"
      : "password"
    : "secret key";
  if (existing && duplicateDraft) {
    const message = `A saved connection already uses this ${identity.pair}. ${identity.change} to save a copy.`;
    setConnectionFormError(message, identity.fieldId);
    setStatus(message);
    return;
  }
  if (existing) {
    // An SFTP save can change the auth method and the key. Those change with
    // the secret, as one block, after the same confirmation S3 uses.
    const settingsChanged =
      sftpDraft !== undefined &&
      existing.sftp !== undefined &&
      (sftpDraft.auth !== existing.sftp.auth ||
        sftpDraft.private_key !== existing.sftp.private_key);
    const secretChanged = secretKey !== "" && secretKey !== existing.secret_key;
    if (settingsChanged || secretChanged) {
      const replace = await showConfirm(
        "Update saved connection",
        settingsChanged
          ? `"${existing.name}" already uses this ${identity.pair}. Replace its sign-in settings and stored ${secretNoun} with the ones you entered?`
          : `"${existing.name}" already uses this ${identity.pair}. Replace its stored ${secretNoun} with the one you entered?`,
        { okLabel: "Replace" },
      );
      if (replace) {
        try {
          if (sftpDraft && settingsChanged) {
            const sftpPatch: SftpBookmarkPatch = {
              auth: sftpDraft.auth,
              private_key: sftpDraft.private_key ?? null,
            };
            const hostKey = sftpPinFor(endpoint, accessKey);
            if (hostKey) sftpPatch.host_key = hostKey;
            await updateBookmark(existing, {
              secret_key: secretKey,
              sftp: sftpPatch,
            });
            showToast(`Updated "${existing.name}".`, { type: "success" });
          } else {
            await updateBookmark(existing, { secret_key: secretKey });
            showToast(`Updated the ${secretNoun} for "${existing.name}".`, {
              type: "success",
            });
          }
        } catch (err) {
          setConnectionFormError(
            `Could not update "${existing.name}": ${friendlyError(err)}`,
          );
        }
      }
    } else {
      showToast(`"${existing.name}" is already saved.`);
    }
    updateBookmarkBtn();
    return;
  }

  let name: string;
  if (providedName) {
    name = providedName;
  } else {
    const entered = await showPrompt(
      "Save connection",
      "Name this saved connection:",
      {
        inputDefault: suggestBookmarkName(endpoint, region, accessKey),
        okLabel: "Save",
        validate: async (value: string) =>
          value.trim().length > 0 || "Enter a name for this connection.",
      },
    );
    if (entered === null) return;
    name = entered.trim();
  }

  try {
    const added = await addBookmark({
      name,
      endpoint,
      region,
      access_key: accessKey,
      secret_key: secretKey,
      ...(sessionToken ? { session_token: sessionToken } : {}),
      ...(draft.sftp ? { protocol: "sftp" as const, sftp: draft.sftp } : {}),
    });
    if (added) {
      showToast(`Saved connection "${name}".`, { type: "success" });
    } else {
      showToast(`"${name}" is already saved.`);
    }
  } catch (err) {
    setConnectionFormError(
      `Could not save the connection: ${friendlyError(err)}`,
    );
  }
  updateBookmarkBtn();
}

/**
 * Apply an inline edit of an SFTP saved connection. The protocol, the
 * authentication method, and the key cannot change in place; those need a new
 * saved connection. A changed host clears its pin, because the pin belonged to
 * the old server.
 */
async function saveInlineSftpEdit(
  target: Bookmark,
  revision: number,
  providedName: string,
): Promise<void> {
  if (inlineEditSaving || !target.sftp) return;
  const form = readSftpForm();
  const invalid = validateSftpDraft(sftpDraftFromForm(form), {
    requireSecret: false,
  });
  if (invalid) {
    setConnectionFormError(invalid.message, invalid.fieldId);
    setStatus(invalid.message);
    return;
  }
  const refuse = (message: string, fieldId?: string): void => {
    setConnectionFormError(message, fieldId);
    setStatus(message);
  };
  if (form.auth !== target.sftp.auth) {
    refuse(
      "Changing the authentication method needs a new saved connection. Delete this one and save it again.",
    );
    return;
  }
  if (form.auth === "key" && form.key?.keyText !== target.sftp.private_key) {
    refuse(
      "Choosing a different key needs a new saved connection. Delete this one and save it again.",
      "conn-sftp-key-choose",
    );
    return;
  }
  const endpoint = formatSftpEndpoint(form.host, Number(form.port));
  const secret =
    form.auth === "password"
      ? form.password
      : form.auth === "key"
        ? form.passphrase
        : "";
  // The old password belongs to the old username, as with an S3 access key.
  if (
    form.username !== target.access_key &&
    form.auth === "password" &&
    secret === ""
  ) {
    refuse("Enter the password for the new username.", "conn-sftp-password");
    return;
  }
  const name = providedName || target.name;
  const patch: BookmarkPatch = {
    name,
    endpoint,
    region: "",
    access_key: form.username,
  };
  if (secret !== "") patch.secret_key = secret;
  if (endpoint !== target.endpoint) patch.sftp = { host_key: null };

  inlineEditSaving = true;
  setConnectionFormDisabled(true);
  try {
    const stillSaved = getBookmarks().some(
      (b) =>
        b.protocol === "sftp" &&
        b.endpoint === target.endpoint &&
        b.access_key === target.access_key,
    );
    if (!stillSaved) {
      setStatus("That saved connection is no longer saved.", 5000);
      setInlineEditBookmark(null);
      updateBookmarkBtn();
      return;
    }
    const updated = await updateBookmark(
      { endpoint: target.endpoint, access_key: target.access_key },
      patch,
    );
    const stillEditing =
      inlineEditRevision === revision && inlineEditingBookmark === target;
    if (!stillEditing) return;
    if (!updated) {
      setStatus("That saved connection is no longer saved.", 5000);
    } else {
      if (name !== target.name || endpoint !== target.endpoint) {
        forgetConnectionLocation(target.name, target.endpoint);
      }
      showToast(`Updated "${name}".`, { type: "success" });
      setSftpConnectionInputs(form);
    }
    setInlineEditBookmark(null);
    updateBookmarkBtn();
  } catch (err) {
    if (inlineEditRevision === revision && inlineEditingBookmark === target) {
      setConnectionFormError(
        `Could not update "${name}": ${friendlyError(err)}`,
      );
    }
  } finally {
    inlineEditSaving = false;
    // Leave the form disabled only while a connect/test owns it.
    if (!state.connecting && !testConnectionInFlight) {
      setConnectionFormDisabled(false);
    }
    refreshBookmarkBar();
  }
}

export async function handleBookmarkSave(): Promise<void> {
  if (inlineEditSaving) return;
  const nameInput = document.getElementById(
    "conn-name",
  ) as HTMLInputElement | null;
  const providedName = nameInput?.value.trim() ?? "";

  if (inlineEditingBookmark) {
    if (inlineEditingBookmark.protocol === "sftp") {
      await saveInlineSftpEdit(
        inlineEditingBookmark,
        inlineEditRevision,
        providedName,
      );
      return;
    }
    const { endpoint, region, accessKey, secretKey, sessionToken } =
      getConnectionInputs();
    await saveInlineBookmarkEdit(inlineEditingBookmark, inlineEditRevision, {
      endpoint,
      region,
      accessKey,
      secretKey,
      sessionToken,
      providedName,
    });
    return;
  }

  if (currentFormProtocol() === "sftp") {
    await saveSftpBookmarkFromForm(providedName);
    return;
  }

  const { endpoint, region, accessKey, secretKey, sessionToken } =
    getConnectionInputs();
  if (!endpoint || !accessKey) {
    const invalidField = endpoint ? "conn-access-key" : "conn-endpoint";
    const message = "Fill in endpoint and access key to save a connection.";
    setConnectionFormError(message, invalidField);
    setStatus(message);
    return;
  }

  await saveDraftAsBookmark({
    endpoint,
    region,
    accessKey,
    secretKey,
    sessionToken,
    providedName,
  });
}
