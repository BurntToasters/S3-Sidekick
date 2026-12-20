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
//! - A standard item (Edit undo/copy/paste, App quit/hide, Window minimize,
//!   View fullscreen) is dropped, so a system command vanishes from the menu.
//!   Unit test on the declarative spec that `build` walks.
//! - A predefined item that binds Cmd+W is added, such as
//!   `PredefinedMenuItem::close_window`, which takes Cmd+W back from Close Tab.
//!   Unit test: the predefined set is exact, and only Close Tab binds Cmd+W.
//! - A tab item is missing from the File menu, so its key does nothing. Unit test.
//! - Help loses its submenu id, so macOS shows no Help search field. Unit test.
//! - About loses its name, version, copyright, or authors. Unit test on the
//!   metadata function that `build` uses.
//! - The `main` window is missing when a tab command fires. The emit error is
//!   dropped, as elsewhere in the crate.

// Only the macOS menu wiring consumes these items. Elsewhere they exist so the
// pure mapping and table compile and are tested on every platform.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use tauri::menu::{AboutMetadata, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};
#[cfg(target_os = "macos")]
use tauri::menu::{
    IsMenuItem, Menu, MenuBuilder, MenuEvent, MenuItem, MenuItemBuilder, Submenu, SubmenuBuilder,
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

const NEW_TAB_ITEM: TabMenuItem = TabMenuItem {
    id: ID_NEW_TAB,
    label: "New Tab",
    accelerator: "CmdOrCtrl+T",
};
const CLOSE_TAB_ITEM: TabMenuItem = TabMenuItem {
    id: ID_CLOSE_TAB,
    label: "Close Tab",
    accelerator: "CmdOrCtrl+W",
};
const CLOSE_WINDOW_ITEM: TabMenuItem = TabMenuItem {
    id: ID_CLOSE_WINDOW,
    label: "Close Window",
    accelerator: "CmdOrCtrl+Shift+W",
};

/// A native item that Tauri builds from the platform's own menu code.
/// Close Window is deliberately not a variant: it binds Cmd+W.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Predefined {
    About,
    Services,
    Hide,
    HideOthers,
    ShowAll,
    Quit,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Minimize,
    Maximize,
    Fullscreen,
}

/// One entry in a submenu, in display order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MenuEntry {
    Separator,
    Predefined(Predefined),
    Tab(TabMenuItem),
}

/// One top-level submenu. `id` is the Tauri id when macOS needs one (Window
/// and Help). A `title` of `None` means the product name (the app menu).
pub(crate) struct SubmenuSpec {
    pub(crate) id: Option<&'static str>,
    pub(crate) title: Option<&'static str>,
    pub(crate) entries: &'static [MenuEntry],
}

const APP_ENTRIES: &[MenuEntry] = &[
    MenuEntry::Predefined(Predefined::About),
    MenuEntry::Separator,
    MenuEntry::Predefined(Predefined::Services),
    MenuEntry::Separator,
    MenuEntry::Predefined(Predefined::Hide),
    MenuEntry::Predefined(Predefined::HideOthers),
    MenuEntry::Predefined(Predefined::ShowAll),
    MenuEntry::Separator,
    MenuEntry::Predefined(Predefined::Quit),
];
const FILE_ENTRIES: &[MenuEntry] = &[
    MenuEntry::Tab(NEW_TAB_ITEM),
    MenuEntry::Tab(CLOSE_TAB_ITEM),
    MenuEntry::Separator,
    MenuEntry::Tab(CLOSE_WINDOW_ITEM),
];
const EDIT_ENTRIES: &[MenuEntry] = &[
    MenuEntry::Predefined(Predefined::Undo),
    MenuEntry::Predefined(Predefined::Redo),
    MenuEntry::Separator,
    MenuEntry::Predefined(Predefined::Cut),
    MenuEntry::Predefined(Predefined::Copy),
    MenuEntry::Predefined(Predefined::Paste),
    MenuEntry::Predefined(Predefined::SelectAll),
];
const VIEW_ENTRIES: &[MenuEntry] = &[MenuEntry::Predefined(Predefined::Fullscreen)];
const WINDOW_ENTRIES: &[MenuEntry] = &[
    MenuEntry::Predefined(Predefined::Minimize),
    MenuEntry::Predefined(Predefined::Maximize),
];
const HELP_ENTRIES: &[MenuEntry] = &[];

/// The macOS menu, left to right. Mirrors Tauri's default macOS menu except
/// that the File menu carries the tab items and Window has no Close Window item.
pub(crate) const MENU_SPEC: &[SubmenuSpec] = &[
    SubmenuSpec {
        id: None,
        title: None,
        entries: APP_ENTRIES,
    },
    SubmenuSpec {
        id: None,
        title: Some("File"),
        entries: FILE_ENTRIES,
    },
    SubmenuSpec {
        id: None,
        title: Some("Edit"),
        entries: EDIT_ENTRIES,
    },
    SubmenuSpec {
        id: None,
        title: Some("View"),
        entries: VIEW_ENTRIES,
    },
    SubmenuSpec {
        id: Some(WINDOW_SUBMENU_ID),
        title: Some("Window"),
        entries: WINDOW_ENTRIES,
    },
    SubmenuSpec {
        id: Some(HELP_SUBMENU_ID),
        title: Some("Help"),
        entries: HELP_ENTRIES,
    },
];

/// About metadata filled the way Tauri's default menu fills it: name and
/// version from the package, copyright and authors from the bundle config.
pub(crate) fn about_metadata(
    name: &str,
    version: &str,
    copyright: Option<&str>,
    publisher: Option<&str>,
) -> AboutMetadata<'static> {
    AboutMetadata {
        name: Some(name.to_owned()),
        version: Some(version.to_owned()),
        copyright: copyright.map(str::to_owned),
        authors: publisher.map(|publisher| vec![publisher.to_owned()]),
        ..Default::default()
    }
}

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

/// Adds one native item to a submenu builder.
#[cfg(target_os = "macos")]
fn add_predefined<'m, R: Runtime, M: Manager<R>>(
    builder: SubmenuBuilder<'m, R, M>,
    item: Predefined,
    about: &AboutMetadata<'static>,
) -> SubmenuBuilder<'m, R, M> {
    match item {
        Predefined::About => builder.about(Some(about.clone())),
        Predefined::Services => builder.services(),
        Predefined::Hide => builder.hide(),
        Predefined::HideOthers => builder.hide_others(),
        Predefined::ShowAll => builder.show_all(),
        Predefined::Quit => builder.quit(),
        Predefined::Undo => builder.undo(),
        Predefined::Redo => builder.redo(),
        Predefined::Cut => builder.cut(),
        Predefined::Copy => builder.copy(),
        Predefined::Paste => builder.paste(),
        Predefined::SelectAll => builder.select_all(),
        Predefined::Minimize => builder.minimize(),
        Predefined::Maximize => builder.maximize(),
        Predefined::Fullscreen => builder.fullscreen(),
    }
}

#[cfg(target_os = "macos")]
fn build_submenu<R: Runtime>(
    app: &AppHandle<R>,
    spec: &SubmenuSpec,
    product_name: &str,
    about: &AboutMetadata<'static>,
) -> tauri::Result<Submenu<R>> {
    let title = spec.title.unwrap_or(product_name);
    let mut builder = match spec.id {
        Some(id) => SubmenuBuilder::with_id(app, id, title),
        None => SubmenuBuilder::new(app, title),
    };
    for entry in spec.entries {
        builder = match entry {
            MenuEntry::Separator => builder.separator(),
            MenuEntry::Tab(item) => builder.item(&tab_item(app, item)?),
            MenuEntry::Predefined(item) => add_predefined(builder, *item, about),
        };
    }
    builder.build()
}

/// Builds the macOS menu from `MENU_SPEC`. The spec is what the tests check.
#[cfg(target_os = "macos")]
pub(crate) fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let package = app.package_info();
    let config = app.config();
    let about = about_metadata(
        &package.name,
        &package.version.to_string(),
        config.bundle.copyright.as_deref(),
        config.bundle.publisher.as_deref(),
    );
    let submenus = MENU_SPEC
        .iter()
        .map(|spec| build_submenu(app, spec, &package.name, &about))
        .collect::<tauri::Result<Vec<_>>>()?;
    let items: Vec<&dyn IsMenuItem<R>> = submenus
        .iter()
        .map(|submenu| submenu as &dyn IsMenuItem<R>)
        .collect();
    MenuBuilder::new(app).items(&items).build()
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

    /// The File-menu tab items, in the order the accelerator tests read them.
    const TAB_MENU_ITEMS: [TabMenuItem; 3] = [NEW_TAB_ITEM, CLOSE_TAB_ITEM, CLOSE_WINDOW_ITEM];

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

    fn entries_in(spec: Option<&'static SubmenuSpec>) -> &'static [MenuEntry] {
        spec.map_or(&[], |spec| spec.entries)
    }

    fn submenu_titled(title: &str) -> Option<&'static SubmenuSpec> {
        MENU_SPEC.iter().find(|spec| spec.title == Some(title))
    }

    fn app_submenu() -> Option<&'static SubmenuSpec> {
        MENU_SPEC.iter().find(|spec| spec.title.is_none())
    }

    fn submenu_with_id(id: &str) -> Option<&'static SubmenuSpec> {
        MENU_SPEC.iter().find(|spec| spec.id == Some(id))
    }

    fn all_entries() -> impl Iterator<Item = &'static MenuEntry> {
        MENU_SPEC.iter().flat_map(|spec| spec.entries.iter())
    }

    fn has_predefined(entries: &[MenuEntry], item: Predefined) -> bool {
        entries.contains(&MenuEntry::Predefined(item))
    }

    fn has_tab(entries: &[MenuEntry], id: &str) -> bool {
        entries
            .iter()
            .any(|entry| matches!(entry, MenuEntry::Tab(item) if item.id == id))
    }

    /// The predefined items the menu must hold, checked exactly. Close Window
    /// (`PredefinedMenuItem::close_window`) is absent on purpose: it binds
    /// Cmd+W, which belongs to Close Tab. Adding it fails this list.
    const EXPECTED_PREDEFINED: [Predefined; 15] = [
        Predefined::About,
        Predefined::Services,
        Predefined::Hide,
        Predefined::HideOthers,
        Predefined::ShowAll,
        Predefined::Quit,
        Predefined::Undo,
        Predefined::Redo,
        Predefined::Cut,
        Predefined::Copy,
        Predefined::Paste,
        Predefined::SelectAll,
        Predefined::Minimize,
        Predefined::Maximize,
        Predefined::Fullscreen,
    ];

    #[test]
    fn edit_menu_has_undo_redo_cut_copy_paste_and_select_all() {
        let entries = entries_in(submenu_titled("Edit"));
        for item in [
            Predefined::Undo,
            Predefined::Redo,
            Predefined::Cut,
            Predefined::Copy,
            Predefined::Paste,
            Predefined::SelectAll,
        ] {
            assert!(has_predefined(entries, item), "Edit is missing {item:?}");
        }
    }

    #[test]
    fn app_menu_has_about_hide_and_quit() {
        let entries = entries_in(app_submenu());
        for item in [Predefined::About, Predefined::Hide, Predefined::Quit] {
            assert!(has_predefined(entries, item), "App is missing {item:?}");
        }
    }

    #[test]
    fn window_menu_has_minimize_and_is_the_window_list() {
        let spec = submenu_with_id(WINDOW_SUBMENU_ID);
        assert_eq!(spec.and_then(|spec| spec.title), Some("Window"));
        assert!(has_predefined(entries_in(spec), Predefined::Minimize));
    }

    #[test]
    fn view_menu_has_fullscreen() {
        let entries = entries_in(submenu_titled("View"));
        assert!(has_predefined(entries, Predefined::Fullscreen));
    }

    #[test]
    fn file_menu_has_new_tab_close_tab_and_close_window() {
        let entries = entries_in(submenu_titled("File"));
        for id in [ID_NEW_TAB, ID_CLOSE_TAB, ID_CLOSE_WINDOW] {
            assert!(has_tab(entries, id), "File is missing {id}");
        }
    }

    #[test]
    fn help_menu_uses_tauri_help_id_so_macos_adds_search() {
        let spec = submenu_with_id(HELP_SUBMENU_ID);
        assert_eq!(spec.and_then(|spec| spec.title), Some("Help"));
    }

    #[test]
    fn predefined_items_are_exactly_the_reviewed_set() {
        let found: Vec<Predefined> = all_entries()
            .filter_map(|entry| match entry {
                MenuEntry::Predefined(item) => Some(*item),
                _ => None,
            })
            .collect();
        for item in EXPECTED_PREDEFINED {
            assert!(found.contains(&item), "menu is missing {item:?}");
        }
        assert_eq!(
            found.len(),
            EXPECTED_PREDEFINED.len(),
            "unreviewed predefined item in the menu: {found:?}"
        );
    }

    #[test]
    fn only_close_tab_binds_cmd_or_ctrl_w() {
        for entry in all_entries() {
            if let MenuEntry::Tab(item) = entry {
                if item.accelerator == "CmdOrCtrl+W" {
                    assert_eq!(item.id, ID_CLOSE_TAB, "{} binds Cmd+W", item.id);
                }
            }
        }
        assert_eq!(accelerator_for(ID_CLOSE_TAB), Some("CmdOrCtrl+W"));
    }

    #[test]
    fn every_tab_item_appears_once_in_the_menu() {
        for item in TAB_MENU_ITEMS {
            let count = all_entries()
                .filter(|entry| **entry == MenuEntry::Tab(item))
                .count();
            assert_eq!(count, 1, "{} appears {count} times", item.id);
        }
    }

    #[test]
    fn about_metadata_fills_name_version_copyright_and_authors() {
        let about = about_metadata(
            "S3 Sidekick",
            "0.13.1",
            Some("Example copyright"),
            Some("Example Publisher"),
        );
        assert_eq!(about.name.as_deref(), Some("S3 Sidekick"));
        assert_eq!(about.version.as_deref(), Some("0.13.1"));
        assert_eq!(about.copyright.as_deref(), Some("Example copyright"));
        assert_eq!(about.authors, Some(vec!["Example Publisher".to_string()]));

        let bare = about_metadata("S3 Sidekick", "0.13.1", None, None);
        assert_eq!(bare.copyright, None);
        assert_eq!(bare.authors, None);
    }
}
