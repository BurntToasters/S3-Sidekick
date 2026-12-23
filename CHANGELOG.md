> [!NOTE]
> 🅱️ This is a beta build.

# ⬇️ Downloads

| <img height="20" src="https://github.com/user-attachments/assets/340d360e-79b1-4c70-bfab-d944085f75df" /> Windows                                                                                                                  | <img height="20" src="https://github.com/user-attachments/assets/42d7e887-4616-4e8c-b1d3-e44e01340f8c" /> macOS   | <img height="20" src="https://github.com/user-attachments/assets/e0cc4f33-4516-408b-9c5c-be71a3ac316b" /> Linux                                                                                                                                        |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **EXE:** [x64](https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.13.1-beta.2/S3-Sidekick-Windows-x64.exe) / [arm64](https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.13.1-beta.2/S3-Sidekick-Windows-arm64.exe) | **[Universal DMG](https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.13.1-beta.2/S3-Sidekick-macOS.dmg)** | **AppImage:** [x64](https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.13.1-beta.2/S3-Sidekick-Linux-x64.AppImage) <!-- / [arm64](https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.13.1-beta.2/S3-Sidekick-Linux-arm64.AppImage) --> |
| <!-- <div align="center"><a href="https://apps.microsoft.com/detail/9pkgd6lkcl5j?referrer=appbadge&mode=full"><img src="https://get.microsoft.com/images/en-us%20light.svg" width="150"/></a></div> -->                            | **[Universal ZIP](https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.13.1-beta.2/S3-Sidekick-macOS.zip)** | **Flatpak:** [x64](https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.13.1-beta.2/S3-Sidekick-Linux-x64.flatpak) <!-- / [arm64](https://github.com/BurntToasters/S3-Sidekick/releases/download/v0.13.1-beta.2/S3-Sidekick-Linux-arm64.flatpak) -->    |

> [!IMPORTANT]
> The `.sig` files in this repo are NOT normal gpg signatures — they are for Tauri V2's updater to verify the integrity of updates before downloading and installing.
>
> The `.asc` files are my normal GPG signatures which you can verify using my GPG Public Key: https://tuxedo.rosie.run/GPG/BurntToasters_0xF2FBC20F_public.asc.
>
> ⚠️ Arm64 Linux Binaries are _NOT_ available at the moment. It's something I may get around to in the future but it's not a priority. I do have the logic set up in the repo in case people would like to build their own :)

### ℹ️ Enjoying S3 Sidekick? Consider [❤️ Supporting Me! ❤️](https://rosie.run/support)

## Changes in `v0.13.1-beta.2:`

- **Fixed, + button:** The **+** button now sits right after the last tab instead of at the far right edge of the window, and stays visible when the tabs overflow.

## Changes in `v0.13.1-beta.1:`

- **Fixed, + button:** The **+** button no longer disconnects the live connection and returns to the connection screen. It now sits at the end of the new tab strip and opens a new tab on the connection screen, the same as **New…** in the switcher menu.
- **Added, workspace tabs:** A tab strip under the top bar holds one tab per workspace, up to 12. Each tab keeps its own bucket and folder, back and forward history, sort, and filters. **+**, **New…** in the switcher, Ctrl/⌘+T, and the command palette open a new tab without disconnecting. Picking the connection that is already live in a new tab binds to it without reconnecting, but only if the secret field is empty or matches that connection's secret; a different secret shows an error instead of connecting. Closing the last tab on the live connection disconnects, and the usual transfer prompt applies. A tab on the connection screen keeps what you typed when you switch away and back, except the secret key, password, passphrase, session token, and private key, which you enter again.
- **Added, tab shortcuts:** Ctrl/⌘+W closes the current tab, and Ctrl+Tab and Ctrl+Shift+Tab move between tabs. On macOS, a File menu holds New Tab (⌘T), Close Tab (⌘W), and Close Window (⇧⌘W), so ⌘W closes a tab instead of the window. Tabs stay put across lock and unlock, are hidden while the app is locked, and are not restored after a restart.
- **Known limitation:** Only one connection is live at a time. Activating a tab on another server reconnects to that server (the transfer prompt applies), and the other server's tabs show as offline until you activate them.

## Changes in `v0.13.0:`

- **SFTP:** Connect to an SFTP server with a password, a private key, or keyboard-interactive sign-in. Browse, upload, download with resume, rename and move, delete, and preview files. The first connection asks you to trust the server's host key, which is saved with the connection; a changed key is refused until you choose **Reset host key** for that connection. The trust dialog shows the SHA-256 fingerprint on one line and has a **Copy fingerprint** button.
- **SFTP connect:** The key picker opens in your `~/.ssh` folder when it exists, and the passphrase field has a **Show** toggle. Resolved addresses are tried in order within one 10 second TCP budget, and a refused address moves on at once, so a dual-stack host whose first address does not answer still connects. When the server does not accept the sign-in method you chose, the error names the methods it does accept, and focus moves to the field that fixes the error.
- **SFTP browsing:** The path bar accepts absolute remote paths such as `/var/log`, `sftp://host/path`, and `host/path` for the connected host; `.` and `..` are refused. The sidebar, menus, and messages use server and folder wording. The command palette has **Go to path** and **Go to home folder**. Rows show **Link** and **Non-UTF-8** badges. If the remembered folder is missing or cannot be opened on reconnect, the app opens your home folder and says so.
- **SFTP downloads:** Folders can be downloaded from the selection bar and the row menu. Each folder queues the files directly inside it, one level deep; subfolders, links, and names that are not valid UTF-8 are listed as skipped.
- **SFTP folder delete:** Deleting folders shows a **Deleting N folders…** notice with a **Cancel** button. A cancelled folder keeps whatever was not yet removed and stays selected.
- **SFTP overwrites:** A replaced file keeps the old file's permissions. If the server refuses to copy them, the existing file is kept and the app asks whether to replace it anyway; the new file is then readable and writable only by your login. The choice covers the other replaces queued on that connection at the same time.
- **SFTP previews:** A remote file's type comes from its extension. Common text, config, log, and source extensions (such as `.md`, `.yml`, `.toml`, `.sh`, `.rs`, and `.sql`) preview as text. Common image extensions (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.bmp`, `.svg`, and `.ico`) preview as images up to 16 MiB. A file with no extension or an unknown one, such as `README` or `.bashrc`, previews as text only when its first 1 MiB is valid UTF-8 without NUL bytes.
- **SFTP limits:** RSA host and user keys, SSH agent, and PuTTY `.ppk` keys are not supported. Transfers have no end-to-end checksum, replacing a file is not atomic (a replaced file keeps its permissions but not its owner), and symbolic links are shown but not followed or replaced by an upload. File names that are not valid UTF-8 are listed but cannot be opened, downloaded, or changed. Imported private keys are saved inside the connection and follow vault encryption, so they are stored in plain text when encryption is off. Settings > Security lists the full set.
- **New connection button:** The top bar has a **+** button beside the connection switcher again (it was lost in 0.12.0). It starts a new connection the same way as **New…** in the switcher menu: it asks first when transfers are running, disconnects, and opens a blank connection form. **+** and **New…** are disabled while a connection or a connection test is in progress.
- **Lock now from the switcher:** **Lock now** in the connection switcher now runs the same steps as **Lock now** in Settings, so it also closes dialogs, the preview, and the inspector, cancels an open saved-connection edit, and hides revealed secrets. App shortcuts no longer run behind the lock view.
- **Error reporting:** An action that fails in the background now shows the error in the status bar and the activity log instead of failing silently. Switcher actions name the action that failed.
- **Activity drawer:** The Activity panel opens at its newest entry and keeps following new entries while you are at the bottom, including entries written while it was hidden. Opening the drawer no longer makes the layout bounce.
- **Notifications:** A repeated notification no longer replays its entrance animation or takes focus from a button you are using in it.
- **Move on AWS-hosted endpoints:** Only Amazon S3 hostnames get AWS move and create-only behavior. An endpoint on another `amazonaws.com` host (an EC2 instance, a load balancer, API Gateway, S3 on Outposts, Object Lambda, access points or Express One Zone) is treated as a generic S3-compatible server, so Move is off and overwrite protection asks first.
- **Opening links and folders:** Opening a link, a folder, or a finished download's folder no longer freezes the window on Linux while the browser or file manager stays open.
- **Settings > Security:** A new note says what encryption does not cover: connection names, endpoints, last locations and recent folders stay in unencrypted web storage, survive a lock, and are deleted by a factory reset. The transfer queue is no longer copied into web storage.
- **Dependencies:** `tokio` is updated to 1.53.3 for RUSTSEC-2026-0386, `curve25519-dalek` to 5.1.0 for RUSTSEC-2026-0620, `url` to 2.5.9 for RUSTSEC-2026-0592, `cookie` to 0.18.3 for RUSTSEC-2026-0594, and `serde_json` to 1.0.157 for RUSTSEC-2026-0649/0650/0659 (`serde` updated to 1.0.230 and `pin-project-lite` to 0.2.19 to clear yanked releases).
- **Auto-lock:** Auto-lock is no longer skipped when the computer sleeps or the vault expires within seconds of unlocking. Every lock, automatic or manual, now clears the session and closes open dialogs and the connection switcher.
- **Lock screen:** The lock screen no longer covers the Windows title bar buttons, and Tab stays inside the biometric prompt while it is open.
- **Transfers:** **Resume all** and reconnecting keep paused transfers paused. Reconnecting after a normal disconnect no longer shows a stale "live session was replaced" message on queued transfers.
- **SFTP copy and move:** The dialog uses server and folder wording for SFTP, keeps S3 and SFTP entries out of each other's Recent destinations, stops repeating **Load more folders** on very large folders, and shows an error when the destination is empty.
- **Secret prompts:** Prompts for a missing secret name the password or passphrase they ask for, and SFTP passwords and passphrases with leading or trailing spaces are kept as typed.
- **Settings export:** The export warning now covers SFTP passwords, key passphrases, and SSH private keys, which are written as plain text when the box is ticked.
- **S3 endpoints:** Endpoint hostnames are checked again on every DNS lookup, not only when a connection starts, so a host that changes its address cannot reach a blocked one.
- **Downloads:** A download pins the object version it saw at the start, so an object replaced mid-download makes the download fail instead of mixing in the new bytes. This also applies to buckets with versioning suspended.
- **SFTP keys:** Private keys saved with a byte order mark now load, and key files that are symbolic links or named pipes are refused.

## Changes in `v0.12.0:`

- **Linux packages:** DEB and RPM packages are retired. Linux builds now ship as the AppImage, which updates itself, and the side-loaded Flatpak. If you installed the DEB or RPM, remove it (`sudo apt remove s3-sidekick` or `sudo dnf remove s3-sidekick`) and install the AppImage or Flatpak instead; the DEB and RPM will not receive further releases.
- **Connect & browse craft:** Calmer section labels and table headers, a clearer connection title, and tabular dates in the object list.
- **Object list:** File rows show extension-aware Lucide icons (images, text, code, archives, media) with accent folders and muted files.
- **Toolbar:** A labeled **Upload** menu (Files…, Folder…), New folder, Refresh, an overflow menu, and the inspector toggle. The toolbar never wraps: labels collapse to icons first, then buttons move into the overflow menu. The search icon is gone; the command palette stays on ⌘/Ctrl+K. Shortcut chips moved into tooltips, and navigation controls are separated from the location field.
- **Selection bar:** A neutral info row when nothing is selected, accented only while selecting. Actions run Download, Copy / Move…, Rename (one item), Copy URL, Delete, **More**, and close. **More** holds Copy keys, Copy ARNs, Share link…, Copy S3 URI, and Properties. Below a 700px listing width the bar keeps Download, More, and close; the other actions stay in the row context menu.
- **One action list:** The context menu, the **More** menu, and the command palette read from one registry, so labels match everywhere. Menus show icons, and destructive items use danger styling. **Share link…** picks an expiry (defaulting to your setting) and copies a pre-signed URL.
- **Keyboard:** PageUp/PageDown, type-ahead on names, Shift+F10 and the ContextMenu key for the row menu, and Escape to clear the selection. The object table is one Tab stop. Shift+Arrow extends from the selection anchor.
- **Browse fixes:** Folders stay A to Z when sorting by size or date. Clear Filter in the palette restores all rows. Selection changes and navigation failures are announced once.
- **Connection switcher:** One header control replaces the bookmark chip strip, the status badge, and the header Disconnect button. It shows connection status, name, and host, and its menu lists saved connections plus New, Manage, Disconnect, and Lock now. Each saved connection remembers its last bucket and folder (keyed by name and endpoint, never by credentials) and restores them when you switch.
- **Saved connections:** Each row is a Connect button plus a menu with Edit, Rename, Duplicate, and Delete, with a last-used marker and a filter above eight connections. Edit opens inline on the connect screen. Sidebar rows show a derived provider label (AWS, R2, Spaces, and so on) and a clearer empty state.
- **Connection form:** A Name field; the R2 preset asks for the Account ID and builds the endpoint; changing the AWS region rewrites the endpoint; editing the endpoint by hand switches the preset to Custom. Fields validate when you leave them. **Test connection** checks credentials without keeping a session. The connect screen has a shorter subtitle and a **Reconnect** card for the last connection.
- **Empty states:** Shared title + message pattern for no bucket, empty folder, filter miss (with Clear filter), and empty bucket sidebar; narrow layouts get a **Show buckets** action.
- **Inspector:** One tab row: Preview, Details, Permissions, and Metadata. General and S3 merge into Details without duplicate rows, and the file name appears once in the header with a type icon. The inspector opens by default only when the listing is at least 1280px wide and you have not chosen otherwise. With nothing selected it summarizes the current folder with a **Copy path** action. Save and Cancel appear only on Metadata or Permissions when there are unsaved changes. Load errors offer **Retry**, and system and user metadata are listed separately.
- **Preview:** JSON is pretty-printed with token colors; CSV and TSV show as a table of the first 200 rows; text previews have line numbers, a wrap toggle, and **Copy**. Markdown stays plain text. Images up to 16 MB, including AVIF, show on a checkerboard with a fit/100% toggle.
- **Settings:** Appearance adds Density (comfortable or compact), Size units, and Date format. Transfers settings are grouped under Performance, Behavior, Network, and Advanced, and the preset shows **Custom** when Advanced values no longer match it. Visible descriptions replace hover help buttons. Save follows unsaved changes, the discard prompt offers Save, and Reset has its own tab.
- **Lock and setup:** A full-window lock view with a password field, a Touch ID or Windows Hello retry, and **Forgot password?**, which explains that the encrypted vault will be erased before doing so. The Security tab shows a status card with explicit Set up, Unlock, Lock now, Change password, and Disable actions. Setup is three steps (Welcome and Theme, Security, Updates) with a step counter and **Skip setup**, and no longer re-initializes a vault after Skip and Back.
- **Visual refresh:** New design tokens for spacing, type, motion, elevation, overlay scrim, success colors, and row density, one focus ring across controls, shared badge and switch styles, and a connected-status dot that pulses three times instead of forever.
- **Security:** S3 diagnostics redact authorization headers, presigned-query credentials, and secret fields before logging. Upload sources and overwrite destinations that are symbolic links are refused.
- **Release:** `release:prepare` now runs the local `test:all` evidence gate, Cargo audit, and license checks. The local gate still runs icon validation and release-asset script tests, but not Playwright, MinIO, or full-stack tests; those remain CI jobs. The ignored `--skip-e2e` flag was removed.
- **Updater security:** Updater manifests now require signatures bound to the announced app version. The isolated signing step passes `--app-version` from `package.json` and refuses to sign when the version is missing.
- **Project metadata:** The package declares the MPL-2.0 license, and Prettier now checks `scripts/*.mjs`.
- **Maintainability:** Transfer row and queue-chrome rendering moved out of the queue/recovery module, and the browser, inspector, preview, and properties import cycles were replaced with explicit dependency boundaries. Stylesheets take every color from design tokens and use the spacing, type, and radius tokens wherever a value is on the scale, with no visual change.
- **CI:** Unsigned Windows arm64, macOS universal, and Flatpak builds now run in CI so platform toolchain breaks surface before a release host spends a session.
- **Consistency pass:** On/off settings in Settings and setup are now switches, aligned with the menus beside them. Keyboard shortcuts open in a grouped dialog with key chips. Labels, menus, and the command palette use sentence case, and placeholders and progress messages use a single “…” character. Setup and lock-screen titles now match the size of the other dialog titles. Unused styles were removed.
- **macOS Dock:** Restarting to apply an update (or after a settings reset) no longer adds a second S3 Sidekick icon to the Dock when the app is pinned; the new copy opens only after the old one has quit.

## Changes in `v0.11.3:`

- **Security:** Updated PKGs to address: https://arstechnica.com/security/2026/10/the-internet-goes-on-high-alert-after-discovery-of-8-compromised-tls-certs/

## Changes in `v0.11.0:`

It's finally here! v0.11.0 is a major reliability and UX release: a docked **Inspector** pane, custom desktop chrome, stronger data safety across uploads/downloads/moves, encrypted-vault hardening, and a long polish pass over browsing, transfers, and keyboard flow.

### Desktop chrome & window

- **Custom titlebar (macOS & Windows):** macOS uses Tauri overlay title bar with traffic-light spacing; Windows uses frameless chrome with in-app minimize/maximize/close. Linux keeps native window decorations.
- **Draggable regions:** Top drag strip, `data-tauri-drag-region`, selective `-webkit-app-region`, and a `startDragging` fallback so the header moves the window without blocking bookmark chips and buttons.
- **Window size:** First launch opens at the default medium size (`1100×720`, centered). Relaunch restores the last saved window size, and user resizes persist correctly without saving a maximized frame or overwriting settings during startup restore.

### Connection & browsing

- **Saved connections & bookmarks:** Saved connections and header bookmark chips share the same data; one-click connect from chips and the saved list. Inline connect errors, connecting spinner, Enter-to-connect in credential fields, bookmark tooltips, and a saved-list empty state.
- **Connection UI:** Successful connections keep the fetched bucket sidebar visible when no saved bucket can be restored; failed last-bucket restores also leave the sidebar available for retry or another selection.
- **Location omnibar:** Replaces separate breadcrumb + path field (browse vs edit path).
- **Object browsing:** The selection toolbar keeps a permanent 36px action row, table columns and row dividers stay aligned across the native table geometry, and compact selection actions fit beside a docked inspector. Checkbox double-clicks no longer navigate into folders accidentally.
- **Selection & filtering:** Shift-click ranges follow sorted filtered listings, including virtualized rows. Selections hidden by a filter remain selected and are disclosed in the count; object filters are clearable in one click, and sidebar filtering keeps keyboard focus on a visible bucket. Checkbox/Space updates the shift-click anchor; selection is stored structurally so a key named `prefix:…` can no longer be treated as a folder.
- **Toolbar:** Up navigation, download action, batch bar at one or more selected items with action tooltips (e.g. download files-only). **Download** disables when only folders are selected.

### Inspector (Preview | Properties)

- **Docked pane:** Preview and Properties render in a resizable panel beside the object list, off-canvas below 900px; open state is persisted and wide first visit defaults to open. Modal **File Info** tabs remain the fallback when the inspector is closed.
- **Reliable chrome:** Toggle, close (X), backdrop, and **Escape** show/hide the panel; selection sync uses a generation counter so updates are not dropped while preview/properties load.
- **Preview:** Previewable files render in the docked pane; non-previewable selections show a dedicated “not available” message and the Preview tab is dimmed when preview cannot apply. A native stack overflow while previewing JSON and other objects is fixed.
- **Properties:** Non-previewable files, folders, and multi-select route to Properties instead of an empty placeholder. Choosing **Properties** from the context menu or batch toolbar opens the Properties pane instead of auto-switching to Preview. Folder-only selections show a clear message instead of a failed `head_object` call. Unsaved edits prompt **Discard / Keep editing** when closing the inspector or dismissing File Info.
- **Layout:** Properties pane scrolls reliably, drops the redundant “File Info” header, tightens docked padding, hides Save/Cancel for folder-only views, and allows a wider panel (default ~360px, up to 560px). Batch toolbar wraps and collapses to icons when the docked panel steals width.
- **Keyboard & commands:** Inspector resize gutter supports keyboard adjustment (arrow keys). Command palette: **Toggle Inspector**, **Preview Selected File**, **Open Properties for Selection**; **⌘/Ctrl+Shift+I** toggles the inspector when connected. **Escape** dismisses one transient layer at a time (settings and modal overlays before drawer/sidebar/inspector). Disconnect closes the inspector panel.

### Transfers & activity

- **Drawer UI:** Queue summary, Pause/Resume all, overflow menu for prioritize/retry/clear; row presentation with operation chips, indeterminate progress, and failure badges. Status bar **Transfers** control is always visible (muted when idle).
- **Progress & errors:** Progress indicators distinguish queued, active, paused, completed, and failed transfers; transfer rows expose full source and destination paths and wrap readable error messages. Stalled uploads show a stalled state.
- **Setting:** Open transfer drawer when a transfer starts (default on); one-time toast pointing users to the transfers control.
- **Reliability:** Transfer IDs persist across webview reloads. Queue-manifest writes are serialized and failures surface in the activity log. Pause and cancel are re-checked at each step so a cancelled move cannot fall through to deletion. Download scratch paths are derived in the backend. Part retries honor error classification; failed checkpoints are written off the async coordinator; the recovery sweep reclaims orphaned scratch leases.

### Data safety (uploads, downloads, moves, conflicts)

- **Create-only writes:** Uploads, copies, moves, and renames use provider-supported atomic create-only requests when overwrite is disabled, preventing a concurrent writer from being silently replaced after the initial conflict check. Create-only support is detected per operation for AWS S3, Cloudflare R2, MinIO, Wasabi, Backblaze B2, and DigitalOcean Spaces.
- **Conflict UX:** Providers that cannot guarantee a create-only write require an explicit **Write anyway** confirmation. Apply-to-all consent is serialized, cancellations are distinguished from destination conflicts, and queued copies retain source size so multipart safety is evaluated correctly. A failed “does this already exist?” check now counts as a conflict and prompts for both downloads and object writes.
- **Upload integrity:** Multipart uploads always hash the whole source and every part; single `PUT`s and browser-byte uploads hash when create-only safety needs it. With checksum verification enabled, each request sends a SHA-256 and the response checksum is checked against it.
- **Downloads:** Parallel downloads pin every range to one object generation (version ID where versioned, `If-Match` otherwise). Before publishing a completed parallel download, the pinned generation is re-checked; if the object changed, the destination is left untouched and scratch data is kept for resume. Resume checkpoints record version ID as well as ETag; native S3 checksums are preferred when verifying finished downloads. Checkpoint garbage collection no longer expires resume state for queued transfers.
- **Moves:** A move records a durable copy receipt (key, ETag, version ID for both sides) before anything is deleted; a crash between copy and delete resumes the delete instead of duplicating. Source deletion re-verifies both sides against the receipt. On versioned buckets the source is retired with a conditional delete marker. Prefix copies keep rollback backups and name any backup that could not be cleaned up.
- **Filesystem safety:** S3 keys map to local file names structurally — traversal segments are rejected, Windows-illegal characters are percent-encoded with collision detection, and Unicode is folded to NFC. Create-only downloads fall back to exclusive reservation or atomic no-replace move on filesystems without hard links.
- **Publishing & cleanup:** Removing unusable scratch data flushes the parent directory entry, including a native Windows directory flush, so cleanup survives interruption and power loss.

### S3 & connection

- **Endpoints & listings:** Virtual-hosted AWS endpoints are normalized; listings request `encoding-type=url` so keys with XML-hostile characters no longer break pages.
- **Multipart & timeouts:** `CompleteMultipartUpload` retries 200-with-error-body responses instead of aborting a possibly live upload. Request-body timeouts scale with part size; download bodies have a stall timeout.
- **Session tokens:** Optional STS session tokens are supported in the connection form.
- **Connection safety:** Rename and conflict checks stay bound to the connection that initiated them; late async results cannot act on a newly selected connection or location.

### Security & settings

- **Encrypted vault:** Payloads carry a key-check value so unlocking with the wrong key is detected. Migrations (enabling encryption, password change, rekeying) are staged and journaled; interruption restores originals or completes on next launch. Plaintext adoption from older versions is proven by a key-derived value that cannot be re-armed by editing config. Disabling biometric unlock and factory reset are journaled and replay to completion if interrupted.
- **Windows:** Biometric credential checks handle sessions without an interactive Credential Manager (e.g. RDP).
- **Factory reset:** Requires a second explicit confirmation, states what it destroys (including transfer checkpoints and partial download files), and stops running transfers first.
- **Settings:** Failed saves surface inside the modal. The sidebar includes a **Support Me** button (Lucide heart) that opens `https://rosie.run/support` in the browser.

### UI, accessibility & onboarding

- **Panels & keyboard flow:** Sidebar and inspector widths fit available desktop space while preserving preferred sizes. The activity drawer collapses and restores cleanly with focus returned to its opener. Opening the inspector on narrow layouts closes the bottom transfers drawer.
- **Feedback & dialogs:** Disabled controls have consistent states, toast countdowns pause while hovered or focused, sticky messages stay available until dismissed, and long confirmation dialogs fit within the viewport. Destructive confirmations focus the safe choice. Queued confirmation dialogs cannot overlap or reorder.
- **Onboarding:** Setup wizard ends with **Connect to storage** and focuses the connection form; wizard uses the same modal focus trap as settings. Skip link to main content, `<main>` landmark, modal overlays inset below custom titlebar on macOS/Windows.

## Click below for the full `v0.X` Changelog

<details>
<summary>Full v0.X changelog</summary>

## Changes in `v0.10.0:`

v0.10.0 introduces a comprehensive UI/UX modernization, window size memory on relaunch, and stabilization fixes.

- **UI Modernization:**
  - Transitioned the entire color palette to a refined, professional HSL Slate and Indigo theme.
  - Replaced the persistent top connection inputs with a dedicated welcome dashboard/connection screen (`#connection-screen`), organizing saved connection bookmarks in a sidebar and S3 credentials forms in a card layout.
  - Relocated the disconnect button to the main header actions list.
  - Upgraded the bucket list in the sidebar into modern rounded selector pills.
  - Upgraded settings layout, inputs alignment, and increased modal overlays backdrop blur to `8px` for premium visual depth.
- **Vector Iconography:** Replaced all cartoon-style Twemoji image assets across S3 Sidekick with clean, high-definition, vector-based Lucide Icons (MIT licensed). These render completely offline in modern outline vector designs and dynamically adapt to active light/dark themes natively using CSS.
- **Window Size Memory:**
  - Added window dimensions memory to settings. When resized, width and height are saved to `settings.json` (debounced by 500ms to protect disk health).
  - Automatically restores the last window size on relaunch, and resets it to default `1100x720` if settings are reset.
- **Transfers:** In-flight uploads are excluded from the session recovery manifest and restart from scratch on next launch (uploads are not resumable).
- **Transfers:** Pausing the queue no longer cancels in-flight uploads (they'd restart from byte 0 anyway); running uploads now complete before the pause takes effect.
- **Downloads:** Parallel download resume now verifies the object ETag before restoring a checkpoint, preventing stale bytes from being mixed in if the object changed server-side between sessions.
- **Security:** Fixed a potential panic in multipart upload if the source file grew larger between the initial size measurement and the upload completing.
- **UI:** Dialogs now trap focus within the modal (Tab cycles through focusable controls only) and restore focus to the previously focused element on close.
- **Misc:** Cleaned up all Clippy warnings across the Rust codebase; the build now enforces `-D warnings`.
- **PKG:** Updated packages.

## Changes in `v0.9.0:`

- **Large file uploads:** Fixed an issue where larger files experienced slower uploads.
- **Activity:** Activity badges now clear when a user clicks on the activity tab.
- **Transfer Queue:** Successful transfers now move to the activity feed instead of staying in the transfer queue.
- **Misc:** Multiple security fixes.
- **PKG:** Updated packages.

</details>

## ℹ️ Release Info

> [!IMPORTANT]
> **Note:** Beta releases publish the same Windows x64 and arm64 NSIS `.exe` and `.msi` installers as stable releases. The `.exe` is the supported in-app update target. The runtime reports native update mode for both Windows packages, so the `.msi` build also shows the update controls; an MSI install is not a supported updater target and should be updated through managed deployment instead.

- **GPG Signed:** My public key is attached to every release to ensure authenticity.
- **GPG Key:** You can get my public GPG key here: https://tuxedo.rosie.run/GPG/BurntToasters_0xF2FBC20F_public.asc
- **Code Signing:** macOS releases are fully signed. Windows releases are fully signed using Azure Artifact Signing. Linux releases are GPG signed.
- **Windows binaries:** Windows ships separate x64 and arm64 installers; there is no universal Windows package. macOS ships a universal DMG and ZIP.
