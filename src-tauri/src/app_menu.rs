//! macOS application menu that gives Cmd+T and Cmd+W to workspace tabs.
//!
//! Cmd+W belongs to the webview's tabs. Tauri's default macOS menu binds Cmd+W
//! to Window → Close Window (`PredefinedMenuItem::close_window`), so the key
//! closes the whole window before the webview ever sees it. On macOS this
//! module installs an explicit menu instead: the standard items stay, Cmd+T
//! and Cmd+W go to "New Tab" and "Close Tab" items that emit
//! `menu-tab-command` to the `main` webview, and Close Window moves to
//! Cmd+Shift+W. Other platforms still set no menu.
//!
//! Failure modes covered here:
//! - Two items share an accelerator, so one never fires. Unit test.
//! - A tab id is changed in the menu but not in the mapping, so the key does
//!   nothing. Unit test on the mapping and the accelerator table.
//! - `PredefinedMenuItem::close_window` is reintroduced, which takes Cmd+W back.
//!   Review rule: never use it in this menu.
//! - The `main` window is missing when a tab command fires. The emit error is
//!   dropped, as elsewhere in the crate.

// Only the macOS menu wiring consumes these items. Elsewhere they exist so the
// pure mapping and table compile and are tested on every platform.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

#[cfg(target_os = "macos")]
use tauri::menu::{
    Menu, MenuBuilder, MenuEvent, MenuItem, MenuItemBuilder, SubmenuBuilder, WINDOW_SUBMENU_ID,
};
#[cfg(target_os = "macos")]
use tauri::{AppHandle, Emitter, EventTarget, Manager, Runtime};

/// Event the webview listens for. Payload is a string tab command.
pub(crate) const TAB_COMMAND_EVENT: &str = "menu-tab-command";
const NEW_TAB_COMMAND: &str = "newTab";
const CLOSE_TAB_COMMAND: &str = "closeTab";
const MAIN_WINDOW_LABEL: &str = "main";

const ID_NEW_TAB: &str = "tab-new";
const ID_CLOSE_TAB: &str = "tab-close";
const ID_CLOSE_WINDOW: &str = "window-close";

/// One File-menu item that is not a predefined Tauri item.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct TabMenuItem {
    pub(crate) id: &'static str,
    pub(crate) label: &'static str,
    pub(crate) accelerator: &'static str,
}

/// File-menu items in display order (the separator sits before the last one).
const TAB_MENU_ITEMS: [TabMenuItem; 3] = [
    TabMenuItem {
        id: ID_NEW_TAB,
        label: "New Tab",
        accelerator: "CmdOrCtrl+T",
    },
    TabMenuItem {
        id: ID_CLOSE_TAB,
        label: "Close Tab",
        accelerator: "CmdOrCtrl+W",
    },
    TabMenuItem {
        id: ID_CLOSE_WINDOW,
        label: "Close Window",
        accelerator: "CmdOrCtrl+Shift+W",
    },
];

/// Maps a tab menu id to the command the webview receives. Window close is
/// handled natively, so it is not a tab command.
pub(crate) fn tab_command_for_menu_id(id: &str) -> Option<&'static str> {
    match id {
        ID_NEW_TAB => Some(NEW_TAB_COMMAND),
        ID_CLOSE_TAB => Some(CLOSE_TAB_COMMAND),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn tab_item<R: Runtime>(app: &AppHandle<R>, spec: &TabMenuItem) -> tauri::Result<MenuItem<R>> {
    MenuItemBuilder::with_id(spec.id, spec.label)
        .accelerator(spec.accelerator)
        .build(app)
}

/// Builds the macOS menu. Mirrors Tauri's default macOS menu except that the
/// File menu carries the tab items and Window has no Close Window item.
#[cfg(target_os = "macos")]
pub(crate) fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let product_name = app.package_info().name.clone();

    let app_submenu = SubmenuBuilder::new(app, &product_name)
        .about(None)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    let [new_tab, close_tab, close_window] = TAB_MENU_ITEMS;
    let file_submenu = SubmenuBuilder::new(app, "File")
        .item(&tab_item(app, &new_tab)?)
        .item(&tab_item(app, &close_tab)?)
        .separator()
        .item(&tab_item(app, &close_window)?)
        .build()?;

    let edit_submenu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let view_submenu = SubmenuBuilder::new(app, "View").fullscreen().build()?;

    // Same id as Tauri's default Window menu so macOS treats it as the
    // window list menu.
    let window_submenu = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "Window")
        .minimize()
        .maximize()
        .build()?;

    MenuBuilder::new(app)
        .items(&[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
        ])
        .build()
}

/// Routes menu clicks: tab items notify the `main` webview; Close Window
/// closes the focused window, falling back to `main`.
#[cfg(target_os = "macos")]
pub(crate) fn handle_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    let id = event.id.0.as_str();
    if let Some(command) = tab_command_for_menu_id(id) {
        let _ = app.emit_to(
            EventTarget::webview_window(MAIN_WINDOW_LABEL),
            TAB_COMMAND_EVENT,
            command,
        );
    } else if id == ID_CLOSE_WINDOW {
        let focused = app
            .webview_windows()
            .into_values()
            .find(|window| window.is_focused().unwrap_or(false));
        if let Some(window) = focused.or_else(|| app.get_webview_window(MAIN_WINDOW_LABEL)) {
            let _ = window.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn accelerator_for(id: &str) -> Option<&'static str> {
        TAB_MENU_ITEMS
            .iter()
            .find(|item| item.id == id)
            .map(|item| item.accelerator)
    }

    #[test]
    fn tab_ids_map_to_webview_commands() {
        assert_eq!(tab_command_for_menu_id("tab-new"), Some("newTab"));
        assert_eq!(tab_command_for_menu_id("tab-close"), Some("closeTab"));
    }

    #[test]
    fn non_tab_ids_map_to_no_tab_command() {
        assert_eq!(tab_command_for_menu_id("window-close"), None);
        assert_eq!(tab_command_for_menu_id("quit"), None);
        assert_eq!(tab_command_for_menu_id(""), None);
        assert_eq!(tab_command_for_menu_id("tab-new "), None);
    }

    #[test]
    fn close_tab_uses_cmd_or_ctrl_w() {
        assert_eq!(accelerator_for("tab-close"), Some("CmdOrCtrl+W"));
    }

    #[test]
    fn window_close_uses_cmd_or_ctrl_shift_w() {
        assert_eq!(accelerator_for("window-close"), Some("CmdOrCtrl+Shift+W"));
    }

    #[test]
    fn new_tab_uses_cmd_or_ctrl_t() {
        assert_eq!(accelerator_for("tab-new"), Some("CmdOrCtrl+T"));
    }

    #[test]
    fn no_two_tab_items_share_an_accelerator() {
        for (index, item) in TAB_MENU_ITEMS.iter().enumerate() {
            for other in TAB_MENU_ITEMS.iter().skip(index + 1) {
                assert_ne!(
                    item.accelerator, other.accelerator,
                    "{} and {} share an accelerator",
                    item.id, other.id
                );
            }
        }
    }

    #[test]
    fn every_tab_item_has_a_unique_id_and_label() {
        for (index, item) in TAB_MENU_ITEMS.iter().enumerate() {
            for other in TAB_MENU_ITEMS.iter().skip(index + 1) {
                assert_ne!(item.id, other.id);
                assert_ne!(item.label, other.label);
            }
        }
    }
}
