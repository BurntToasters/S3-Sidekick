use std::path::PathBuf;
use std::process::Command;

use crate::path_authority::GrantedPath;

/// Resolve a Windows system executable from the OS directory, never from the
/// current directory or PATH. A malicious `rundll32.exe` beside the app must
/// not be able to intercept URL/path opening.
fn windows_system_exe(subdir: &str, name: &str) -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    if subdir.is_empty() {
        root.join(name)
    } else {
        root.join(subdir).join(name)
    }
}

/// Resolve a Unix launcher to an absolute OS path.
///
/// `Command::new("open")` / `Command::new("xdg-open")` search `PATH`, so a
/// compromised environment can place a same-named binary earlier and intercept
/// every URL or folder open. Only the standard OS locations are accepted; a
/// missing launcher is an error rather than a silent PATH fallback.
fn unix_launcher(name: &str) -> Result<PathBuf, String> {
    let candidates: &[&str] = match name {
        "open" => &["/usr/bin/open", "/bin/open"],
        "xdg-open" => &[
            "/usr/bin/xdg-open",
            "/bin/xdg-open",
            "/usr/local/bin/xdg-open",
        ],
        _ => return Err(format!("Unknown system launcher '{}'", name)),
    };
    for candidate in candidates {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Ok(path);
        }
    }
    Err(format!(
        "Unable to find the system launcher '{}' in the standard OS locations",
        name
    ))
}

/// Build a launcher command from an absolute OS path. Windows launchers come
/// from `%SystemRoot%`; Unix launchers are resolved by `unix_launcher`.
fn launcher_command(program: &str) -> Result<Command, String> {
    if cfg!(target_os = "windows") {
        let exe = if program == "explorer" {
            windows_system_exe("", "explorer.exe")
        } else {
            windows_system_exe("System32", "rundll32.exe")
        };
        Ok(Command::new(exe))
    } else {
        Ok(Command::new(unix_launcher(program)?))
    }
}

/// How long a Unix launcher may take to report an immediate failure (no
/// handler, bad target) before it is treated as having handed off.
#[cfg(unix)]
const LAUNCHER_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// Spawn a Unix launcher and return once it has exited or `grace` has passed.
///
/// `xdg-open` in generic mode (no desktop environment detected) runs the
/// handler in the foreground and exits only when the browser or file manager
/// exits, so waiting on it would hold the command, and the window, for as
/// long as that app stays open. A failure inside the grace period is still
/// reported. A launcher that is still running afterwards is reaped on a
/// helper thread so it never becomes a zombie.
#[cfg(unix)]
fn launch_and_reap(
    mut command: Command,
    grace: std::time::Duration,
    action: &str,
) -> Result<(), String> {
    // A launcher inherits nothing from the app: its output must not reach the
    // app's stdio, and it must not wait on a terminal for input.
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to {action}: {e}"))?;
    let deadline = std::time::Instant::now() + grace;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                return Err(format!(
                    "Launcher used to {action} exited with status {status}"
                ))
            }
            Ok(None) if std::time::Instant::now() >= deadline => {
                // Builder, not thread::spawn: a failed spawn under
                // `panic = "abort"` must become an error, not an abort.
                std::thread::Builder::new()
                    .name("launcher-reaper".to_string())
                    .spawn(move || {
                        let _ = child.wait();
                    })
                    .map_err(|e| format!("Failed to {action}: {e}"))?;
                return Ok(());
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(25)),
            Err(e) => return Err(format!("Failed to {action}: {e}")),
        }
    }
}

#[derive(serde::Serialize)]
pub(crate) struct UpdaterSupportInfo {
    mode: String,
    release_url: String,
}

#[tauri::command]
pub(crate) fn get_platform_info() -> String {
    if cfg!(target_os = "windows") {
        "windows".to_string()
    } else if cfg!(target_os = "macos") {
        "macos".to_string()
    } else {
        "linux".to_string()
    }
}

#[tauri::command]
pub(crate) fn updater_supported() -> bool {
    let mode = detect_update_mode();
    mode == "native"
}

pub(crate) fn detect_update_mode() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        if std::env::var("FLATPAK_ID").is_ok() || std::path::Path::new("/.flatpak-info").exists() {
            "flatpak"
        } else if linux_native_updater_supported() {
            "native"
        } else {
            "manual"
        }
    }

    #[cfg(not(target_os = "linux"))]
    {
        "native"
    }
}

#[cfg(target_os = "linux")]
fn linux_native_updater_supported() -> bool {
    std::env::var_os("APPIMAGE").is_some()
}

#[tauri::command]
pub(crate) fn updater_support_info() -> UpdaterSupportInfo {
    UpdaterSupportInfo {
        mode: detect_update_mode().to_string(),
        release_url: "https://github.com/BurntToasters/S3-Sidekick/releases/latest".to_string(),
    }
}

/// True when macOS is running a translocated copy (launched from a mounted
/// DMG). The mounted copy is read-only, so the updater's rename-replace fails
/// with EROFS; the UI tells the user to move the app to /Applications.
#[tauri::command]
pub(crate) fn is_app_translocated() -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        use core_foundation::base::{CFTypeRef, TCFType};
        use core_foundation::url::CFURL;

        type Boolean = u8;
        #[link(name = "Security", kind = "framework")]
        extern "C" {
            fn SecTranslocateIsTranslocatedURL(
                url: CFTypeRef,
                is_translocated: *mut Boolean,
                error: *mut CFTypeRef,
            ) -> Boolean;
        }

        let executable = std::env::current_exe().map_err(|err| err.to_string())?;
        let url = CFURL::from_path(&executable, false)
            .ok_or_else(|| "Failed to build a URL for the app executable.".to_string())?;
        let mut translocated: Boolean = 0;
        let result = unsafe {
            SecTranslocateIsTranslocatedURL(
                url.as_CFTypeRef(),
                &mut translocated,
                std::ptr::null_mut(),
            )
        };
        Ok(result != 0 && translocated != 0)
    }

    #[cfg(not(target_os = "macos"))]
    {
        Ok(false)
    }
}

/// Whether a byte may appear in a URL: RFC 3986 unreserved, reserved, or `%`.
/// Everything else (quotes, angle brackets, `|`, backslash, backtick, space,
/// controls, non-ASCII) is refused before any OS opener sees the URL.
fn is_rfc_3986_url_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            // unreserved
            b'-' | b'.' | b'_' | b'~'
            // gen-delims
            | b':' | b'/' | b'?' | b'#' | b'[' | b']' | b'@'
            // sub-delims
            | b'!' | b'$' | b'&' | b'\'' | b'(' | b')' | b'*' | b'+' | b',' | b';' | b'='
            // percent-encoding introducer
            | b'%'
        )
}

/// The checks every external URL must pass before it reaches the OS opener.
/// Split out so the allowlist is testable without launching anything.
fn validate_external_url(url: &str) -> Result<(), String> {
    if !url.starts_with("https://") {
        return Err("Only https:// URLs are allowed".to_string());
    }
    // Reject anything a shell handler could interpret as more than one argument
    // or as an embedded newline. The scheme check alone does not cover these.
    if url.len() > 2048 {
        return Err("URL is too long".to_string());
    }
    if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("URL must not contain whitespace or control characters".to_string());
    }
    if !url.bytes().all(is_rfc_3986_url_byte) {
        return Err("URL contains characters outside RFC 3986".to_string());
    }
    Ok(())
}

/// Runs on the blocking pool so a launcher wait or URL validation never blocks
/// an async worker thread.
#[tauri::command]
pub(crate) async fn open_external_url(url: String) -> Result<(), String> {
    crate::security::run_blocking(move || {
        validate_external_url(&url)?;

        #[cfg(windows)]
        {
            let status = launcher_command("rundll32")?
                .args(["url.dll,FileProtocolHandler", &url])
                .status()
                .map_err(|e| format!("Failed to launch external URL: {}", e))?;
            if status.success() {
                Ok(())
            } else {
                Err(format!(
                    "External URL launcher exited with status {}",
                    status
                ))
            }
        }

        #[cfg(unix)]
        {
            let program = if cfg!(target_os = "macos") {
                "open"
            } else {
                "xdg-open"
            };
            let mut command = launcher_command(program)?;
            command.arg(&url);
            launch_and_reap(command, LAUNCHER_GRACE, "launch external URL")
        }
    })
    .await
}

/// Whether a directory is a macOS bundle that `open` would launch or install
/// rather than display.
fn is_macos_bundle(path: &std::path::Path) -> bool {
    const BUNDLE_EXTENSIONS: &[&str] = &[
        "app",
        "appex",
        "bundle",
        "framework",
        "plugin",
        "kext",
        "prefpane",
        "xpc",
        "qlgenerator",
        "mdimporter",
        "saver",
        "workflow",
        "action",
        "pkg",
        "mpkg",
    ];
    let extension_is_bundle = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| BUNDLE_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false);
    // Any directory with a bundle Info.plist is treated as one, whatever its
    // name, since Launch Services decides by the bundle structure.
    extension_is_bundle || path.join("Contents").join("Info.plist").is_file()
}

/// Reveal a folder in the system file manager.
///
/// Restricted to directories on purpose. Handing an arbitrary existing file to
/// `explorer` / `open` / `xdg-open` means the shell's default handler runs it,
/// which turned this command into a local code-execution primitive reachable
/// from the webview. The only caller ever needed to open a folder.
/// Resolve the path handed to the OS launcher.
///
/// The grant already checked its canonical identity at use time, but an
/// ancestor swapped for a symlink between that check and the spawn can still
/// redirect the launcher. Re-resolve immediately before building argv and
/// launch the canonical path, which has no symlink components at this point
/// (M9). A final-component symlink is refused rather than resolved.
fn expected_launch_identity(granted: &GrantedPath) -> Result<std::path::PathBuf, String> {
    let identity = std::fs::canonicalize(&granted.identity_path).map_err(|err| {
        format!(
            "Failed to resolve granted location '{}': {}",
            granted.identity_path.display(),
            err
        )
    })?;
    if granted.path == granted.identity_path {
        return Ok(identity);
    }
    // A child grant joins exactly one name under its verified folder.
    if granted.path.parent() != Some(granted.identity_path.as_path()) {
        return Err(format!(
            "Granted path is not a child of its verified folder: {}",
            granted.path.display()
        ));
    }
    let name = granted
        .path
        .file_name()
        .ok_or_else(|| format!("Granted path has no file name: {}", granted.path.display()))?;
    Ok(identity.join(name))
}

/// Resolve the granted path to the location the OS launcher is given.
///
/// The grant was verified when it was spent, but an ancestor swapped for a
/// symlink between that check and the spawn can still redirect the launcher.
/// Re-verify the grant, refuse a link on the final component, then require the
/// canonical path to equal the canonical granted location. A child grant is
/// compared against its canonical parent plus the child name. Any mismatch,
/// and any failure to inspect, refuses (M-02).
fn resolve_launch_target(
    granted: &crate::path_authority::GrantedPath,
) -> Result<std::path::PathBuf, String> {
    granted.verify_identity()?;
    granted.reject_symlink()?;
    let expected = expected_launch_identity(granted)?;
    let canonical = std::fs::canonicalize(&granted.path).map_err(|err| {
        format!(
            "Failed to resolve local path '{}': {}",
            granted.path.display(),
            err
        )
    })?;
    if canonical != expected {
        return Err(format!(
            "Refusing to launch '{}': it resolves to '{}', not the granted location '{}'",
            granted.path.display(),
            canonical.display(),
            expected.display()
        ));
    }
    if crate::path_is_link_or_reparse(&granted.path)? {
        return Err(format!(
            "Refusing to launch a symbolic link or reparse point: {}",
            granted.path.display()
        ));
    }
    #[cfg(windows)]
    let canonical = std::path::PathBuf::from(crate::strip_extended_windows_prefix(
        &canonical.to_string_lossy(),
    ));
    Ok(canonical)
}

#[tauri::command]
pub(crate) async fn open_local_path(token: String) -> Result<(), String> {
    crate::security::run_blocking(move || {
        // Only a path the user chose in a native picker (or a completed download's
        // destination grant) may be opened. A raw renderer path has no grant and
        // fails closed.
        let granted =
            crate::path_authority::authorize(&token, crate::path_authority::GrantUse::Reveal)?;
        let parsed = granted.path.clone();
        if !parsed.is_absolute() {
            return Err(format!("Path must be absolute: {}", parsed.display()));
        }
        if !parsed.exists() {
            return Err(format!("Path does not exist: {}", parsed.display()));
        }
        if !parsed.is_dir() {
            return Err(format!(
                "Only folders can be opened, not individual files: {}",
                parsed.display()
            ));
        }
        // Resolve ancestors at the last moment and launch the canonical path. A
        // symlink or reparse point at the granted path is refused inside.
        let parsed = resolve_launch_target(&granted)?;
        if !parsed.is_dir() {
            return Err(format!(
                "Only folders can be opened, not individual files: {}",
                parsed.display()
            ));
        }

        #[cfg(windows)]
        {
            // `explorer.exe` is widely observed to return a non-zero exit code even
            // when it opened the window successfully, so its status is not a usable
            // signal. Only a spawn failure is treated as an error here.
            launcher_command("explorer")?
                .arg(&parsed)
                .status()
                .map_err(|e| format!("Failed to open local path: {}", e))?;
            Ok(())
        }

        #[cfg(unix)]
        {
            // On macOS a bundle (e.g. `Foo.app`) is a directory, and `open`
            // launches it instead of showing it. Refuse bundles so this cannot run
            // code.
            if cfg!(target_os = "macos") && is_macos_bundle(&parsed) {
                return Err(format!(
                    "Refusing to open an application or bundle: {}",
                    parsed.display()
                ));
            }
            let program = if cfg!(target_os = "macos") {
                "open"
            } else {
                "xdg-open"
            };
            let mut command = launcher_command(program)?;
            command.arg(&parsed);
            launch_and_reap(command, LAUNCHER_GRACE, "open local path")
        }
    })
    .await
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RevealPlatform {
    MacOs,
    Windows,
    Linux,
}

#[derive(Debug, PartialEq)]
enum RevealArgs {
    Standard(Vec<std::ffi::OsString>),
    WindowsRaw(String),
}

#[derive(Debug, PartialEq)]
struct RevealPlan {
    program: &'static str,
    args: RevealArgs,
}

fn host_reveal_platform() -> RevealPlatform {
    if cfg!(target_os = "windows") {
        RevealPlatform::Windows
    } else if cfg!(target_os = "macos") {
        RevealPlatform::MacOs
    } else {
        RevealPlatform::Linux
    }
}

fn windows_reveal_arg(target: &std::path::Path) -> Result<String, String> {
    let target_text = target
        .to_str()
        .ok_or_else(|| "Path cannot be represented as UTF-8 for Windows Explorer.".to_string())?;
    if target_text.contains('"') || target_text.contains('\0') {
        return Err("Refusing to reveal a path containing quotes or NUL bytes.".to_string());
    }
    if target.parent().is_none() || target_text.ends_with('\\') || target_text.ends_with('/') {
        return Err(format!(
            "Refusing to reveal a root or trailing-separator path in Windows Explorer: {}",
            target.display()
        ));
    }
    // Quote only the target path so `explorer.exe` parses paths with
    // spaces cleanly without wrapping the `/select,` switch itself.
    Ok(format!("/select,\"{}\"", target_text))
}

/// Build the opener command that shows the granted path in the file manager,
/// without running it. Kept apart from the spawn so tests can check the argv
/// on any host. Every platform refuses relative, missing, and link targets
/// first, through the same verified-grant checks the launch uses.
fn reveal_plan(platform: RevealPlatform, granted: &GrantedPath) -> Result<RevealPlan, String> {
    if !granted.path.is_absolute() {
        return Err(format!("Path must be absolute: {}", granted.path.display()));
    }
    if !granted.path.exists() {
        return Err(format!("Path does not exist: {}", granted.path.display()));
    }
    let target = resolve_launch_target(granted)?;

    match platform {
        RevealPlatform::MacOs => {
            // `open -R` selects the item without launching it. A bundle
            // directory is still refused, so no bundle is ever handed to `open`.
            if target.is_dir() && is_macos_bundle(&target) {
                return Err(format!(
                    "Refusing to reveal an application or bundle: {}",
                    target.display()
                ));
            }
            Ok(RevealPlan {
                program: "open",
                args: RevealArgs::Standard(vec![
                    std::ffi::OsString::from("-R"),
                    target.into_os_string(),
                ]),
            })
        }
        RevealPlatform::Windows => Ok(RevealPlan {
            program: "explorer",
            args: RevealArgs::WindowsRaw(windows_reveal_arg(&target)?),
        }),
        RevealPlatform::Linux => {
            // Linux file managers can only open folders, so pass the parent
            // folder. The file itself never reaches xdg-open.
            let parent = target
                .parent()
                .ok_or_else(|| format!("Path has no parent folder: {}", target.display()))?;
            if !parent.is_dir() {
                return Err(format!("Parent is not a folder: {}", parent.display()));
            }
            // The target is already canonical, so its parent is too. Checked
            // anyway: an unreadable or link parent refuses (fail closed).
            if crate::path_is_link_or_reparse(parent)? {
                return Err(format!(
                    "Refusing to open a symbolic link or reparse point: {}",
                    parent.display()
                ));
            }
            Ok(RevealPlan {
                program: "xdg-open",
                args: RevealArgs::Standard(vec![parent.as_os_str().to_os_string()]),
            })
        }
    }
}

/// Show a completed download in the system file manager, selecting the file
/// where the platform supports it. The file is never run.
#[tauri::command]
pub(crate) async fn reveal_local_path(token: String, name: Option<String>) -> Result<(), String> {
    crate::security::run_blocking(move || {
        let granted = crate::path_authority::resolve(
            &token,
            crate::path_authority::GrantUse::Reveal,
            name.as_deref(),
        )?;
        let platform = host_reveal_platform();
        let plan = reveal_plan(platform, &granted)?;
        let mut command = launcher_command(plan.program)?;
        match plan.args {
            RevealArgs::Standard(ref args) => {
                command.args(args);
            }
            RevealArgs::WindowsRaw(ref raw) => {
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    command.raw_arg(raw);
                }
                #[cfg(not(windows))]
                {
                    command.arg(raw);
                }
            }
        }

        #[cfg(windows)]
        {
            // Same as open_local_path: explorer.exe can exit non-zero after it
            // has opened the window, so only a spawn failure is an error.
            command
                .status()
                .map_err(|e| format!("Failed to reveal local path: {}", e))?;
            Ok(())
        }

        #[cfg(unix)]
        {
            launch_and_reap(command, LAUNCHER_GRACE, "reveal local path")
        }
    })
    .await
}

/// Polls of `kill -0` on the old PID before the helper gives up (600 x 0.1 s).
#[cfg(target_os = "macos")]
const RELAUNCH_MAX_POLLS: &str = "600";

/// Positional args: `$1` old PID, `$2` bundle, `$3` launcher, `$4` poll limit.
/// Nothing is interpolated into this text.
#[cfg(any(target_os = "macos", test))]
const RELAUNCH_HELPER_SCRIPT: &str = r#"
i=0
while kill -0 "$1" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -gt "$4" ]; then
    exit 1
  fi
  /bin/sleep 0.1
done
exec "$3" "$2"
"#;

/// Returns `<X>.app` for an executable at `<X>.app/Contents/MacOS/<bin>`.
/// Dev builds and other layouts return `None`, so they use the plain restart.
#[cfg(any(target_os = "macos", test))]
fn bundle_root_for_exe(exe: &std::path::Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    if macos.file_name()? != "MacOS" || contents.file_name()? != "Contents" {
        return None;
    }
    if bundle.extension()? != "app" {
        return None;
    }
    Some(bundle.to_path_buf())
}

/// Starts the detached helper. It waits for `pid` to exit, then opens the
/// bundle without `-n`, so the Dock tile binds to the new instance.
#[cfg(target_os = "macos")]
fn spawn_relaunch_helper(
    pid: u32,
    bundle: &std::path::Path,
    launcher: &std::path::Path,
) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;

    // Own process group, so the helper is not killed with the old process.
    Command::new("/bin/sh")
        .arg("-c")
        .arg(RELAUNCH_HELPER_SCRIPT)
        .arg("sh")
        .arg(pid.to_string())
        .arg(bundle)
        .arg(launcher)
        .arg(RELAUNCH_MAX_POLLS)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map(drop)
}

/// Starts the helper and exits. Returns false when the caller must fall back.
#[cfg(target_os = "macos")]
fn relaunch_through_helper(app: &tauri::AppHandle) -> bool {
    let Some(bundle) = std::env::current_exe()
        .ok()
        .and_then(|exe| bundle_root_for_exe(&exe))
    else {
        return false;
    };
    let launcher = match unix_launcher("open") {
        Ok(path) => path,
        Err(error) => {
            eprintln!("Relaunch helper unavailable: {error}");
            return false;
        }
    };
    match spawn_relaunch_helper(std::process::id(), &bundle, &launcher) {
        Ok(()) => {
            // Exit now; the helper opens the bundle once this PID is gone.
            app.exit(0);
            true
        }
        Err(error) => {
            eprintln!("Failed to start relaunch helper: {error}");
            false
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn relaunch_through_helper(_app: &tauri::AppHandle) -> bool {
    false
}

/// Restart the app. On macOS the old process exits before the new copy is
/// opened, so a pinned Dock tile does not keep pointing at the old instance.
#[tauri::command]
pub(crate) fn relaunch_app(app: tauri::AppHandle) {
    if !relaunch_through_helper(&app) {
        app.request_restart();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_info_is_known_value() {
        let info = get_platform_info();
        assert!(
            info == "windows" || info == "macos" || info == "linux",
            "unexpected platform: {}",
            info
        );
    }

    #[test]
    fn detect_update_mode_returns_valid_mode() {
        let mode = detect_update_mode();
        assert!(
            mode == "native" || mode == "flatpak" || mode == "manual",
            "unexpected update mode: {}",
            mode
        );
    }

    #[tokio::test]
    async fn open_external_url_rejects_non_https() {
        let result = open_external_url("http://example.com".to_string()).await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("https://"));
    }

    #[tokio::test]
    async fn open_local_path_rejects_a_raw_path_without_a_grant() {
        // The pre-authority signature was `open_local_path(path)`. That form
        // must now fail even when the path exists and is a folder.
        let result = open_local_path("relative/path".to_string()).await;
        let err = result.expect_err("a bare path must not authorize an open");
        assert!(err.contains("grant"), "unexpected error: {}", err);
    }

    #[tokio::test]
    async fn open_external_url_rejects_whitespace_and_control_chars() {
        for candidate in [
            "https://example.com/a b",
            "https://example.com/\nrundll32",
            "https://example.com/\ttab",
        ] {
            let result = open_external_url(candidate.to_string()).await;
            assert!(result.is_err(), "should reject {:?}", candidate);
        }
    }

    #[tokio::test]
    async fn open_local_path_rejects_files() {
        // Only folders may be revealed; handing a file to the OS handler would
        // execute it.
        let mut file = std::env::temp_dir();
        file.push(format!("s3-sidekick-open-guard-{}.txt", std::process::id()));
        std::fs::write(&file, b"x").unwrap();

        let token = crate::path_authority::mint(
            crate::path_authority::GrantPurpose::UploadFile,
            &file,
            false,
            Some(1),
        );
        let result = open_local_path(token).await;
        let _ = std::fs::remove_file(&file);

        let err = result.expect_err("a file must be rejected");
        assert!(err.contains("Only folders"), "unexpected error: {}", err);
    }

    #[tokio::test]
    async fn open_local_path_rejects_nonexistent() {
        let mut missing = std::env::temp_dir();
        missing.push(format!("s3-sidekick-absent-{}", std::process::id()));
        let token = crate::path_authority::mint(
            crate::path_authority::GrantPurpose::Reveal,
            &missing,
            true,
            None,
        );
        let result = open_local_path(token).await;
        assert!(result.is_err());
    }

    /// Fresh scratch directory for one reveal test. Tests run in parallel, so
    /// the name carries the test name and the process ID.
    fn reveal_scratch(name: &str) -> PathBuf {
        let mut dir = std::env::temp_dir();
        dir.push(format!(
            "s3-sidekick-reveal-{}-{}",
            name,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    fn reveal_file(dir: &std::path::Path, name: &str) -> PathBuf {
        let file = dir.join(name);
        std::fs::write(&file, b"x").expect("write scratch file");
        file
    }

    #[tokio::test]
    async fn reveal_local_path_rejects_a_raw_path_without_a_grant() {
        let err = reveal_local_path("downloads/report.csv".to_string(), None)
            .await
            .expect_err("a raw path must be rejected");
        assert!(err.contains("grant"), "unexpected error: {}", err);
    }

    #[tokio::test]
    async fn reveal_local_path_rejects_missing_file() {
        let dir = reveal_scratch("missing");
        let missing = dir.join("never-written.csv");
        let token = crate::path_authority::mint(
            crate::path_authority::GrantPurpose::Reveal,
            &missing,
            false,
            None,
        );
        let result = reveal_local_path(token, None).await;
        let _ = std::fs::remove_dir_all(&dir);
        let err = result.expect_err("a missing file must be rejected");
        assert!(err.contains("does not exist"), "unexpected error: {}", err);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reveal_local_path_rejects_symlink() {
        // A link would reveal (or, on Linux, open the folder of) a target the
        // user never saw recorded, so the link itself is refused.
        let dir = reveal_scratch("symlink");
        let target = reveal_file(&dir, "real.csv");
        let link = dir.join("link.csv");
        std::os::unix::fs::symlink(&target, &link).expect("create symlink");
        let token = crate::path_authority::mint(
            crate::path_authority::GrantPurpose::Reveal,
            &link,
            false,
            None,
        );
        let result = reveal_local_path(token, None).await;
        let _ = std::fs::remove_dir_all(&dir);
        let err = result.expect_err("a symlink must be rejected");
        assert!(err.contains("symbolic link"), "unexpected error: {}", err);
    }

    /// A Reveal grant minted the way the native picker mints one, then spent.
    fn reveal_grant(path: &std::path::Path, is_dir: bool) -> crate::path_authority::GrantedPath {
        let token = crate::path_authority::mint(
            crate::path_authority::GrantPurpose::Reveal,
            path,
            is_dir,
            None,
        );
        crate::path_authority::authorize(&token, crate::path_authority::GrantUse::Reveal)
            .expect("a fresh reveal grant must authorize")
    }

    #[test]
    fn reveal_local_plan_rejects_relative_on_every_platform() {
        let granted = crate::path_authority::GrantedPath {
            path: PathBuf::from("downloads/report.csv"),
            is_dir: false,
            expected_len: None,
            canonical_identity: None,
            identity_path: PathBuf::from("downloads/report.csv"),
        };
        for platform in [
            RevealPlatform::MacOs,
            RevealPlatform::Windows,
            RevealPlatform::Linux,
        ] {
            let result = reveal_plan(platform, &granted);
            assert!(result.is_err(), "{:?} accepted a relative path", platform);
        }
    }

    #[test]
    fn reveal_local_plan_macos_selects_the_file_with_open_r() {
        let dir = reveal_scratch("macos-file");
        let file = reveal_file(&dir, "report.csv");
        let expected = resolve_launch_target(&reveal_grant(&file, false)).unwrap();
        let result = reveal_plan(RevealPlatform::MacOs, &reveal_grant(&file, false));
        let _ = std::fs::remove_dir_all(&dir);
        let plan = result.expect("a file is revealable on macOS");
        assert_eq!(plan.program, "open");
        assert_eq!(
            plan.args,
            RevealArgs::Standard(vec![
                std::ffi::OsString::from("-R"),
                expected.into_os_string()
            ])
        );
    }

    #[test]
    fn reveal_local_plan_macos_refuses_bundle_directories() {
        let dir = reveal_scratch("macos-bundle");
        let bundle = dir.join("Demo.app");
        std::fs::create_dir_all(bundle.join("Contents")).expect("create bundle");
        let result = reveal_plan(RevealPlatform::MacOs, &reveal_grant(&bundle, true));
        let _ = std::fs::remove_dir_all(&dir);
        let err = result.expect_err("a bundle directory must be refused");
        assert!(err.contains("Refusing"), "unexpected error: {}", err);
    }

    #[test]
    fn reveal_local_plan_windows_uses_explorer_select() {
        let dir = reveal_scratch("windows-file");
        let file = reveal_file(&dir, "my report.csv");
        let expected = resolve_launch_target(&reveal_grant(&file, false)).unwrap();
        let result = reveal_plan(RevealPlatform::Windows, &reveal_grant(&file, false));
        let _ = std::fs::remove_dir_all(&dir);
        let plan = result.expect("a file is revealable on Windows");
        assert_eq!(plan.program, "explorer");
        assert_eq!(
            plan.args,
            RevealArgs::WindowsRaw(format!("/select,\"{}\"", expected.display()))
        );
    }

    #[test]
    fn reveal_local_plan_windows_rejects_embedded_quotes() {
        let dir = reveal_scratch("windows-quote");
        let file = reveal_file(&dir, "bad\"quote.csv");
        let result = reveal_plan(RevealPlatform::Windows, &reveal_grant(&file, false));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(result.is_err());
    }

    #[test]
    fn reveal_local_plan_linux_opens_the_parent_folder_never_the_file() {
        let dir = reveal_scratch("linux-parent");
        let file = reveal_file(&dir, "report.csv");
        let expected = resolve_launch_target(&reveal_grant(&dir, true)).unwrap();
        let result = reveal_plan(RevealPlatform::Linux, &reveal_grant(&file, false));
        let _ = std::fs::remove_dir_all(&dir);
        let plan = result.expect("a file's parent folder is revealable on Linux");
        assert_eq!(plan.program, "xdg-open");
        assert_eq!(
            plan.args,
            RevealArgs::Standard(vec![expected.into_os_string()])
        );
    }

    #[cfg(unix)]
    #[test]
    fn reveal_local_plan_linux_opens_the_resolved_parent_for_a_symlinked_ancestor() {
        // A symlinked ancestor is resolved to the canonical folder the grant
        // already pinned. Launching the canonical path cannot be redirected by
        // swapping the link name afterwards (M9).
        let dir = reveal_scratch("linux-symlink-parent");
        let real = dir.join("real");
        std::fs::create_dir_all(&real).expect("create real folder");
        reveal_file(&real, "report.csv");
        let link = dir.join("link");
        std::os::unix::fs::symlink(&real, &link).expect("create folder symlink");
        let expected = resolve_launch_target(&reveal_grant(&real, true)).unwrap();
        let plan = reveal_plan(
            RevealPlatform::Linux,
            &reveal_grant(&link.join("report.csv"), false),
        )
        .expect("a symlinked ancestor resolves to the real folder");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(plan.program, "xdg-open");
        assert_eq!(
            plan.args,
            RevealArgs::Standard(vec![expected.into_os_string()])
        );
    }

    // ---- Launch target must be the granted location (M-02) ----

    fn expected_canonical(path: &std::path::Path) -> PathBuf {
        let canonical = std::fs::canonicalize(path).expect("canonicalize fixture");
        #[cfg(windows)]
        {
            PathBuf::from(crate::strip_extended_windows_prefix(
                &canonical.to_string_lossy(),
            ))
        }
        #[cfg(not(windows))]
        {
            canonical
        }
    }

    #[test]
    fn resolve_launch_target_returns_the_canonical_form_of_a_granted_file() {
        let dir = reveal_scratch("resolve-canonical");
        let file = reveal_file(&dir, "report.csv");
        let expected = expected_canonical(&file);
        let resolved = resolve_launch_target(&reveal_grant(&file, false));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(resolved.expect("a granted file resolves"), expected);
    }

    #[test]
    fn resolve_launch_target_refuses_a_child_under_a_different_verified_folder() {
        let base = reveal_scratch("resolve-parent-mismatch");
        let dir = base.join("picked");
        let other = base.join("other");
        std::fs::create_dir_all(&dir).expect("create picked folder");
        std::fs::create_dir_all(&other).expect("create other folder");
        reveal_file(&dir, "report.csv");
        let granted = crate::path_authority::GrantedPath {
            path: dir.join("report.csv"),
            is_dir: false,
            expected_len: None,
            canonical_identity: None,
            identity_path: other,
        };
        let result = resolve_launch_target(&granted);
        let _ = std::fs::remove_dir_all(&base);
        let err = result.expect_err("a child must launch only under its verified folder");
        assert!(err.contains("granted") || err.contains("verified"), "{err}");
    }

    #[test]
    fn resolve_launch_target_refuses_a_folder_grant_whose_identity_moved() {
        let base = reveal_scratch("resolve-identity-moved");
        let dir_a = base.join("a");
        let dir_b = base.join("b");
        std::fs::create_dir_all(&dir_a).expect("create a");
        std::fs::create_dir_all(&dir_b).expect("create b");
        let granted = crate::path_authority::GrantedPath {
            path: dir_a.clone(),
            is_dir: true,
            expected_len: None,
            canonical_identity: std::fs::canonicalize(&dir_b).ok(),
            identity_path: dir_a.clone(),
        };
        let result = resolve_launch_target(&granted);
        let _ = std::fs::remove_dir_all(&base);
        let err = result.expect_err("a folder that no longer matches its grant must not launch");
        assert!(err.contains("resolves elsewhere"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn resolve_launch_target_refuses_a_final_symlink_grant() {
        let dir = reveal_scratch("resolve-symlink");
        let file = reveal_file(&dir, "real.csv");
        let link = dir.join("link.csv");
        std::os::unix::fs::symlink(&file, &link).expect("create symlink");
        let granted = crate::path_authority::GrantedPath {
            path: link.clone(),
            is_dir: false,
            expected_len: None,
            canonical_identity: None,
            identity_path: link.clone(),
        };
        let result = resolve_launch_target(&granted);
        let _ = std::fs::remove_dir_all(&dir);
        let err = result.expect_err("a final symlink must never be launched");
        assert!(err.contains("symbolic link"), "{err}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn open_local_path_refuses_a_symlinked_folder() {
        let dir = reveal_scratch("open-symlink-folder");
        let real = dir.join("real");
        std::fs::create_dir_all(&real).expect("create real folder");
        let link = dir.join("link");
        std::os::unix::fs::symlink(&real, &link).expect("create folder symlink");
        let token = crate::path_authority::mint(
            crate::path_authority::GrantPurpose::Reveal,
            &link,
            true,
            None,
        );
        let result = open_local_path(token).await;
        let _ = std::fs::remove_dir_all(&dir);
        let err = result.expect_err("a symlinked folder must not be opened");
        assert!(err.contains("symbolic link"), "{err}");
    }

    // ---- External URLs: strict RFC 3986 allowlist (L-03) ----

    #[test]
    fn open_external_url_rejects_characters_outside_rfc_3986() {
        for candidate in [
            "https://example.com/a\"b",
            "https://example.com/<tag>",
            "https://example.com/a|b",
            "https://example.com/a\\b",
            "https://example.com/a`b",
            "https://example.com/{x}",
            "https://example.com/a^b",
            "https://example.com/caf\u{e9}",
        ] {
            let err = match validate_external_url(candidate) {
                Ok(()) => panic!("should reject {candidate:?}"),
                Err(err) => err,
            };
            assert!(err.contains("RFC 3986"), "{err}");
        }
    }

    #[test]
    fn external_url_allowlist_accepts_rfc_3986_urls() {
        for candidate in [
            "https://example.com/",
            "https://example.com/a-b_c.d~e/f?q=1&r=%20x#frag",
            "https://user@example.com:8443/path;p=1,2?x=(y)*+!$'@:/[v6]",
        ] {
            assert!(
                validate_external_url(candidate).is_ok(),
                "should accept {candidate:?}"
            );
        }
    }

    // ---- Launcher stdio and reaping (L-01) ----

    #[cfg(unix)]
    #[test]
    fn launcher_runs_with_stdin_stdout_and_stderr_on_null() {
        let dir = reveal_scratch("launcher-null-stdio");
        let marker = dir.join("stdio-null.marker");
        let body = format!(
            "[ /dev/null -ef /dev/fd/0 ] && [ /dev/null -ef /dev/fd/1 ] && [ /dev/null -ef /dev/fd/2 ] && : > '{}'",
            marker.display()
        );
        let result = launch_and_reap(
            stub_launcher(&body),
            std::time::Duration::from_secs(5),
            "open",
        );
        let marked = marker.exists();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(result.is_ok(), "{result:?}");
        assert!(marked, "the launcher inherited a non-null stdio stream");
    }

    // ---- Relaunch helper: restart without a second Dock tile (macOS) ----

    #[test]
    fn relaunch_bundle_root_found_for_installed_executable() {
        assert_eq!(
            bundle_root_for_exe(std::path::Path::new(
                "/Applications/S3 Sidekick.app/Contents/MacOS/s3-sidekick"
            )),
            Some(PathBuf::from("/Applications/S3 Sidekick.app"))
        );
    }

    #[test]
    fn relaunch_bundle_root_keeps_spaces_quotes_and_dollars_in_path() {
        let exe = std::path::Path::new(
            "/Users/me/My \"Apps\" $HOME/S3 Sidekick.app/Contents/MacOS/s3-sidekick",
        );
        assert_eq!(
            bundle_root_for_exe(exe),
            Some(PathBuf::from("/Users/me/My \"Apps\" $HOME/S3 Sidekick.app"))
        );
    }

    #[test]
    fn relaunch_bundle_root_rejects_dev_build_paths() {
        assert_eq!(
            bundle_root_for_exe(std::path::Path::new(
                "/repo/src-tauri/target/debug/s3-sidekick"
            )),
            None
        );
    }

    #[test]
    fn relaunch_bundle_root_rejects_wrong_layouts() {
        for exe in [
            "/Applications/S3 Sidekick.app/Contents/Resources/s3-sidekick",
            "/Applications/S3 Sidekick.app/MacOS/s3-sidekick",
            "/Applications/S3 Sidekick/Contents/MacOS/s3-sidekick",
            "/Applications/.app/Contents/MacOS/s3-sidekick",
            "/Contents/MacOS/s3-sidekick",
            "s3-sidekick",
        ] {
            assert_eq!(
                bundle_root_for_exe(std::path::Path::new(exe)),
                None,
                "{exe}"
            );
        }
    }

    // ---- Launchers must not hold the command until the opened app exits ----

    /// Launcher stub run through `/bin/sh -c` rather than written to disk and
    /// executed: on Linux, exec'ing a freshly written file races with other
    /// test threads forking while its write fd is open (`ETXTBSY`).
    #[cfg(unix)]
    fn stub_launcher(body: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.arg("-c").arg(body);
        command
    }

    #[cfg(unix)]
    #[test]
    fn launcher_that_stays_in_the_foreground_does_not_block_the_command() {
        // `xdg-open` in generic mode runs the handler in the foreground and
        // exits only when the browser or file manager exits.
        let started = std::time::Instant::now();
        let result = launch_and_reap(
            stub_launcher("exec /bin/sleep 10"),
            std::time::Duration::from_millis(300),
            "open",
        );
        assert!(result.is_ok(), "{result:?}");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(3),
            "launcher blocked for {:?}",
            started.elapsed()
        );
    }

    #[cfg(unix)]
    #[test]
    fn launcher_that_fails_at_once_still_reports_its_status() {
        let err = launch_and_reap(
            stub_launcher("exit 3"),
            std::time::Duration::from_secs(5),
            "open",
        )
        .expect_err("an immediate failure must be reported");
        assert!(err.contains("exited with status"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn launcher_that_succeeds_at_once_is_ok() {
        assert!(launch_and_reap(
            stub_launcher("exit 0"),
            std::time::Duration::from_secs(5),
            "open",
        )
        .is_ok());
    }

    #[test]
    fn relaunch_script_takes_pid_bundle_launcher_and_limit_positionally() {
        assert!(RELAUNCH_HELPER_SCRIPT.contains("kill -0 \"$1\""));
        assert!(RELAUNCH_HELPER_SCRIPT.contains("-gt \"$4\""));
        assert!(RELAUNCH_HELPER_SCRIPT.contains("exec \"$3\" \"$2\""));
        assert!(!RELAUNCH_HELPER_SCRIPT.contains("/usr/bin/open"));
    }

    #[test]
    fn windows_reveal_arg_rejects_trailing_separators_quotes_and_nul() {
        assert_eq!(
            windows_reveal_arg(std::path::Path::new(
                r"C:\Users\demo\My Folder\report 1.txt"
            )),
            Ok(r#"/select,"C:\Users\demo\My Folder\report 1.txt""#.to_string())
        );
        for bad in [
            r"C:\",
            r"C:\Users\demo\",
            "C:/Users/demo/",
            r#"C:\bad"name.txt"#,
            "C:\\bad\0name.txt",
        ] {
            assert!(
                windows_reveal_arg(std::path::Path::new(bad)).is_err(),
                "{bad} must be rejected"
            );
        }
    }

    #[test]
    fn relaunch_script_never_passes_dash_n_to_the_launcher() {
        assert!(!RELAUNCH_HELPER_SCRIPT
            .split_whitespace()
            .any(|token| token == "-n"));
    }

    #[test]
    fn relaunch_script_timeout_exit_comes_before_exec() {
        let exit_at = RELAUNCH_HELPER_SCRIPT.find("exit 1").expect("timeout exit");
        let exec_at = RELAUNCH_HELPER_SCRIPT.find("exec ").expect("exec line");
        assert!(exit_at < exec_at);
    }

    /// Scratch directory removed on drop, so a failing assert leaves nothing.
    #[cfg(unix)]
    struct RelaunchScratch(PathBuf);

    #[cfg(unix)]
    impl RelaunchScratch {
        fn new(name: &str) -> Self {
            let mut dir = std::env::temp_dir();
            dir.push(format!(
                "s3-sidekick-relaunch-{}-{}",
                name,
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create relaunch scratch dir");
            Self(dir)
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    #[cfg(unix)]
    impl Drop for RelaunchScratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Stub launcher that writes its argv, one argument per line, to `marker`.
    #[cfg(unix)]
    fn write_stub_launcher(dir: &std::path::Path, marker: &std::path::Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let stub = dir.join("stub-open");
        let body = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\n",
            marker.display()
        );
        std::fs::write(&stub, body).expect("write stub launcher");
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755))
            .expect("chmod stub launcher");
        stub
    }

    #[cfg(unix)]
    fn spawn_helper(
        pid: u32,
        bundle: &std::path::Path,
        stub: &std::path::Path,
        limit: &str,
    ) -> std::process::Child {
        use std::process::Stdio;
        Command::new("/bin/sh")
            .arg("-c")
            .arg(RELAUNCH_HELPER_SCRIPT)
            .arg("sh")
            .arg(pid.to_string())
            .arg(bundle)
            .arg(stub)
            .arg(limit)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn relaunch helper")
    }

    #[cfg(unix)]
    #[test]
    fn relaunch_helper_opens_bundle_only_after_old_pid_has_exited() {
        let scratch = RelaunchScratch::new("waits");
        let marker = scratch.path("opened.txt");
        let stub = write_stub_launcher(&scratch.0, &marker);
        let bundle = std::path::Path::new("/Applications/S3 Sidekick.app");

        let mut old = Command::new("/bin/sleep")
            .arg("1")
            .spawn()
            .expect("spawn old process");
        let started = std::time::Instant::now();
        let mut helper = spawn_helper(old.id(), bundle, &stub, "600");
        // A zombie still answers `kill -0`, so the helper cannot pass this
        // point until the old process has exited and been reaped here.
        old.wait().expect("reap old process");
        let status = helper.wait().expect("wait for helper");

        assert!(status.success(), "helper failed: {status}");
        assert!(started.elapsed() >= std::time::Duration::from_millis(900));
        let opened = std::fs::read_to_string(&marker).expect("stub launcher ran");
        assert_eq!(
            opened.lines().collect::<Vec<_>>(),
            vec![bundle.to_str().unwrap()]
        );
    }

    #[cfg(unix)]
    #[test]
    fn relaunch_helper_gives_up_on_a_live_pid_without_opening() {
        let scratch = RelaunchScratch::new("timeout");
        let marker = scratch.path("opened.txt");
        let stub = write_stub_launcher(&scratch.0, &marker);
        let bundle = std::path::Path::new("/Applications/S3 Sidekick.app");

        let mut live = Command::new("/bin/sleep")
            .arg("5")
            .spawn()
            .expect("spawn live process");
        let started = std::time::Instant::now();
        let status = spawn_helper(live.id(), bundle, &stub, "3")
            .wait()
            .expect("wait for helper");
        let elapsed = started.elapsed();
        let _ = live.kill();
        let _ = live.wait();

        assert!(!status.success(), "helper must fail on timeout");
        assert!(elapsed < std::time::Duration::from_secs(2), "{elapsed:?}");
        assert!(!marker.exists(), "launcher must not run on timeout");
    }

    #[cfg(unix)]
    #[test]
    fn relaunch_helper_passes_awkward_bundle_path_verbatim() {
        let scratch = RelaunchScratch::new("verbatim");
        let marker = scratch.path("opened.txt");
        let stub = write_stub_launcher(&scratch.0, &marker);
        let bundle_text = "/Users/me/My \"Apps\" $HOME/S3 Sidekick.app";

        // An exited and reaped child gives a PID that `kill -0` rejects.
        let mut gone = Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .expect("spawn short-lived process");
        let pid = gone.id();
        gone.wait().expect("reap short-lived process");

        let status = spawn_helper(pid, std::path::Path::new(bundle_text), &stub, "600")
            .wait()
            .expect("wait for helper");

        assert!(status.success(), "helper failed: {status}");
        let opened = std::fs::read_to_string(&marker).expect("stub launcher ran");
        assert_eq!(opened.lines().collect::<Vec<_>>(), vec![bundle_text]);
    }
}
