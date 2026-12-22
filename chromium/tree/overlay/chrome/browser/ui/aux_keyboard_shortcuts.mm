// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/aux_keyboard_shortcuts.h"

#import <AppKit/AppKit.h>
#include <algorithm>
#include <iterator>
#include <set>
#include <string_view>
#include <vector>
#include "base/i18n/number_formatting.h"
#include "base/no_destructor.h"
#include "base/apple/scoped_cftyperef.h"
#include "base/json/json_writer.h"
#include "chrome/browser/aux/AuxBrowserPrivateRoots.h"
#include "chrome/browser/aux/AuxSelectedStateHome.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "content/public/browser/browser_thread.h"
#include "crypto/hash.h"

#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/aux_feature_commands.h"
#include "chrome/browser/ui/views/frame/aux_smart_paste.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/sys_string_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/supports_user_data.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/extensions/api/aux_mini_popup/aux_mini_popup_api.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/ui/aux_keyboard_shortcut_parser.h"
#import "chrome/browser/ui/aux_window_keyboard_shortcuts.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/grit/generated_resources.h"
#include "components/pref_registry/pref_registry_syncable.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "components/remote_cocoa/common/native_widget_ns_window_host.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/accelerators/global_accelerator_listener/global_accelerator_listener.h"
#include "ui/base/accelerators/platform_accelerator_cocoa.h"
#include "ui/events/event_constants.h"
#include "ui/events/keycodes/keyboard_code_conversion_mac.h"
#include "ui/gfx/native_ui_types.h"

namespace aux {
namespace {
constexpr char kOverrides[] = "aux.browser.keyboard_shortcuts";
// Commands the user keeps for Aux: they run before the page even when page-first.
constexpr char kAlwaysForAux[] = "aux.browser.keyboard_shortcuts_always_for_aux";
constexpr char kPopupShortcut[] = "aux.popup.shortcut";
constexpr int kPopup = 34069;
struct Binding {
  int command;
  std::string_view shortcut;
};
constexpr Binding kBindings[] = {
    {IDC_TOGGLE_VERTICAL_TABS_COLLAPSE, "Command+S"},       {IDC_TAB_SEARCH, "Command+Shift+A"},
    {IDC_AUX_ASK, "Ctrl+Command+E"},  {IDC_AUX_OPEN_NEW_CHAT, "Command+Shift+E"},
    {IDC_AUX_SMART_COPY, "Command+Shift+C"}, {IDC_AUX_SMART_PASTE, "Command+Shift+V"}, {IDC_COPY_URL, ""},
    {IDC_NEW_SPLIT_TAB, "Command+Shift+\\"},
    {IDC_AUX_SPLIT_STACKED, "Command+Shift+-"}, {kPopup, "Alt+Space"},
    {IDC_NEW_TAB, "Command+T"}, {IDC_FOCUS_LOCATION, "Command+L"},
    {IDC_FOCUS_SEARCH, "Command+K"}, {IDC_CLOSE_TAB, "Command+W"},
    {IDC_RESTORE_TAB, "Command+Shift+T"}, {IDC_RELOAD, "Command+R"},
    {IDC_RELOAD_BYPASSING_CACHE, "Command+Shift+R"},
    {IDC_BACK, "Command+Left"}, {IDC_FORWARD, "Command+Right"},
    {IDC_SHOW_DOWNLOADS, "Command+Shift+J"},
    {IDC_DEV_TOOLS, "Command+Alt+I"}, {IDC_VIEW_SOURCE, "Command+Alt+U"},
    {kAuxToggleMinimalUi, "Ctrl+Command+S"},
    {kAuxToggleSidebarNavigation, "Ctrl+Command+L"},
    {kAuxNewSpace, "Ctrl+Command+N"},
    {kAuxNextSpace, "Ctrl+Command+Right"},
    {kAuxPreviousSpace, "Ctrl+Command+Left"},
    {kAuxNewFolder, "Ctrl+Command+G"},
    {kAuxPinCurrentTab, "Ctrl+Command+P"},
    {kAuxKeepTabInSpace, "Ctrl+Command+K"},
    {kAuxCloseTabEverywhere, "Ctrl+Command+W"},
    {kAuxUnloadTab, "Ctrl+Command+U"},
    {kAuxNextPane, "Ctrl+Command+Period"},
    {kAuxPreviousPane, "Ctrl+Command+Comma"},
    {kAuxSplitPaneSideBySide, "Ctrl+Command+\\"},
    {kAuxSplitPaneStacked, "Ctrl+Command+-"},
    {kAuxSplitWithGhost, "Ctrl+Shift+\\"},
    {kAuxToggleAudioBrain, "Ctrl+Shift+L"},
    {kAuxAskAudioBrain, "Ctrl+Shift+A"},
    {kAuxMarkAudioBrainMoment, "Ctrl+Shift+M"},
    {kAuxRemoveSplit, "Ctrl+Command+X"},
    {kAuxQuickWindow, "Alt+Command+N"},
    {kAuxTakeScreenshot, "Command+Shift+2"},
    {kAuxPopOutElement, "Ctrl+Command+O"},
    {kAuxPictureInPicture, "Ctrl+Command+V"},
    {kAuxToggleDeveloperMode, "Ctrl+Command+I"},
    {kAuxEditSpaceTheme, "Ctrl+Command+T"},
    // Switch to Space 1–9.
    {kAuxSwitchToSpaceFirst, "Ctrl+1"}, {kAuxSwitchToSpaceFirst + 1, "Ctrl+2"}, {kAuxSwitchToSpaceFirst + 2, "Ctrl+3"},
    {kAuxSwitchToSpaceFirst + 3, "Ctrl+4"}, {kAuxSwitchToSpaceFirst + 4, "Ctrl+5"}, {kAuxSwitchToSpaceFirst + 5, "Ctrl+6"},
    {kAuxSwitchToSpaceFirst + 6, "Ctrl+7"}, {kAuxSwitchToSpaceFirst + 7, "Ctrl+8"}, {kAuxSwitchToSpaceLast, "Ctrl+9"},
    {kAuxShowKeyboardShortcuts, ""},
    {kAuxNewLiveFolder, ""},
    {IDC_AUX_SHOW_CHATS, "Ctrl+Command+A"},
    {IDC_AUX_SHOW_LIBRARY, ""},
    // Every other browser command with a shortcut on macOS, at Chrome's keys,
    // so each one can be changed or cleared in Settings › Shortcuts.
    {IDC_NEW_WINDOW, "Command+N"}, {IDC_NEW_INCOGNITO_WINDOW, "Command+Shift+N"},
    {IDC_SELECT_TAB_0, "Command+1"}, {IDC_SELECT_TAB_1, "Command+2"},
    {IDC_SELECT_TAB_2, "Command+3"}, {IDC_SELECT_TAB_3, "Command+4"},
    {IDC_SELECT_TAB_4, "Command+5"}, {IDC_SELECT_TAB_5, "Command+6"},
    {IDC_SELECT_TAB_6, "Command+7"}, {IDC_SELECT_TAB_7, "Command+8"},
    {IDC_SELECT_LAST_TAB, "Command+9"},
    {IDC_DUPLICATE_TAB, ""}, {IDC_MOVE_TAB_TO_NEW_WINDOW, ""},
    {IDC_WINDOW_MUTE_SITE, ""}, {IDC_STOP, "Command+Period"},
    {IDC_FIND, "Command+F"}, {IDC_FIND_NEXT, "Command+G"},
    {IDC_FIND_PREVIOUS, "Command+Shift+G"}, {IDC_PRINT, "Command+P"},
    // ⌘S is the sidebar's, so Save Page As sits one key over.
    {IDC_SAVE_PAGE, "Command+Shift+S"},
    {IDC_ZOOM_PLUS, "Command+Equal"}, {IDC_ZOOM_MINUS, "Command+-"},
    {IDC_ZOOM_NORMAL, "Command+0"}, {IDC_FULLSCREEN, "Ctrl+Command+F"},
    {IDC_BOOKMARK_THIS_TAB, "Command+D"},
    {IDC_SHOW_BOOKMARK_MANAGER, "Command+Alt+B"},
    {IDC_SHOW_HISTORY, "Command+Y"},
    {IDC_DEV_TOOLS_CONSOLE, "Command+Alt+J"},
    {IDC_DEV_TOOLS_INSPECT, "Command+Alt+C"},
    {IDC_IMPORT_SETTINGS, ""},
    {kAuxNetworkPanel, ""},
    {kAuxPickForChat, ""},
    {kAuxDevPreview, ""},
    {kAuxDevServer, ""},
    {kAuxDevTerminal, ""},
    {kAuxDevProject, ""},
    {kAuxDevFramed, ""},
    {kAuxDevRecord, ""},
    {kAuxDevVisible, ""},
    {kAuxDevFull, ""},
    {kAuxDevOrigin, ""},
    {kAuxDevPath, ""},
    {aux::kAuxToggleSiteDarkPage, ""}};
// `title` names the command; with `number`, it's a $1 for that number.
struct NavigationCommand { int command; const char* id; int title; int number = 0; };
constexpr NavigationCommand kNavigationCommands[] = {
    {IDC_NEW_TAB, "new-tab", IDS_NEW_TAB_MAC},
    {IDC_NEW_WINDOW, "new-window", IDS_NEW_WINDOW_MAC},
    {IDC_FIND, "find", IDS_AUX_SHORTCUT_FIND_IN_PAGE},
    {IDC_PRINT, "print", IDS_PRINT_PREVIEW_PRINT_BUTTON},
    {IDC_ZOOM_PLUS, "zoom-in", IDS_TEXT_BIGGER_MAC},
    {IDC_ZOOM_MINUS, "zoom-out", IDS_TEXT_SMALLER_MAC},
    {IDC_ZOOM_NORMAL, "zoom-reset", IDS_TEXT_DEFAULT_MAC},
    {IDC_BOOKMARK_THIS_TAB, "bookmark", IDS_AUX_SHORTCUT_BOOKMARK_TAB},
    {IDC_DUPLICATE_TAB, "duplicate-tab", IDS_DUPLICATE_TAB_MAC},
    {IDC_MOVE_TAB_TO_NEW_WINDOW, "move-to-new-window", IDS_MOVE_TAB_TO_NEW_WINDOW},
    {IDC_WINDOW_MUTE_SITE, "mute-site", IDS_MUTE_SITE_MAC},
    {IDC_FULLSCREEN, "fullscreen", IDS_ENTER_FULLSCREEN_MAC},
    {IDC_FOCUS_LOCATION, "navigate", IDS_AUX_SHORTCUT_OPEN_LOCATION},
    {IDC_FOCUS_SEARCH, "command-bar", IDS_AUX_SHORTCUT_COMMANDS},
    {IDC_BACK, "back", IDS_HISTORY_BACK_MAC}, {IDC_FORWARD, "forward", IDS_HISTORY_FORWARD_MAC},
    {IDC_RELOAD, "reload", IDS_RELOAD_MENU_MAC},
    {IDC_RELOAD_BYPASSING_CACHE, "reload-without-cache", IDS_RELOAD_BYPASSING_CACHE_MENU_MAC},
    {IDC_STOP, "stop", IDS_STOP_MENU_MAC}, {IDC_CLOSE_TAB, "close-tab", IDS_CLOSE_TAB_MAC},
    {IDC_RESTORE_TAB, "restore-tab", IDS_REOPEN_CLOSED_TABS_MAC},
    {IDC_SHOW_DOWNLOADS, "downloads", IDS_SHOW_DOWNLOADS_MAC},
    {IDC_SHOW_HISTORY, "history", IDS_HISTORY_MENU_MAC},
    {IDC_DEV_TOOLS, "developer-tools", IDS_DEV_TOOLS_MAC},
    {IDC_DEV_TOOLS_INSPECT, "inspect", IDS_DEV_TOOLS_ELEMENTS_MAC},
    {IDC_DEV_TOOLS_CONSOLE, "console", IDS_DEV_TOOLS_CONSOLE_MAC},
    {kAuxNetworkPanel, "devtools-network", IDS_AUX_DEV_NETWORK},
    {kAuxPickForChat, "pick-for-chat", IDS_AUX_DEV_PICK},
    {kAuxDevPreview, "devtools-preview", IDS_AUX_DEV_PREVIEW},
    {kAuxDevServer, "devtools-server", IDS_AUX_DEV_SERVER},
    {kAuxDevTerminal, "devtools-terminal", IDS_AUX_DEV_TERMINAL},
    {kAuxDevProject, "devtools-project", IDS_AUX_DEV_PROJECT},
    {kAuxDevFramed, "devtools-framed", IDS_AUX_DEV_FRAMED},
    {kAuxDevRecord, "devtools-record-reload", IDS_AUX_DEV_RECORD},
    {kAuxDevVisible, "devtools-visible", IDS_AUX_CAPTURE_VISIBLE},
    {kAuxDevFull, "devtools-full-page", IDS_AUX_CAPTURE_FULL_PAGE},
    {kAuxDevOrigin, "devtools-origin", IDS_AUX_DEV_ORIGIN},
    {kAuxDevPath, "devtools-path", IDS_AUX_DEV_PATH},
    {IDC_VIEW_SOURCE, "view-source", IDS_VIEW_SOURCE_MAC},
    {IDC_TOGGLE_VERTICAL_TABS_COLLAPSE, "sidebar", IDS_AUX_MENU_TOGGLE_SIDEBAR},
    {IDC_AUX_ASK, "ask-aux", IDS_AUX_MENU_ASK}, {IDC_COPY_URL, "copy-url", IDS_AUX_MENU_COPY_URL},
    {IDC_AUX_OPEN_NEW_CHAT, "new-chat", IDS_AUX_NEW_CHAT_MAC},
    {IDC_AUX_SHOW_CHATS, "chats", IDS_AUX_LIBRARY_CHATS},
    {IDC_AUX_SHOW_LIBRARY, "library", IDS_AUX_SHOW_LIBRARY},
    {kAuxToggleMinimalUi, "minimal", IDS_AUX_MENU_MINIMAL_UI},
    {kAuxToggleSidebarNavigation, "sidebar-navigation", IDS_AUX_MENU_SIDEBAR_NAVIGATION},
    {kAuxNewSpace, "new-space", IDS_AUX_NEW_SPACE},
    {kAuxNextSpace, "next-space", IDS_AUX_MENU_NEXT_SPACE},
    {kAuxPreviousSpace, "previous-space", IDS_AUX_MENU_PREVIOUS_SPACE},
    {kAuxNewFolder, "new-folder", IDS_AUX_NEW_MENU_FOLDER},
    {kAuxNewLiveFolder, "new-live-folder", IDS_AUX_NEW_MENU_LIVE_FOLDER},
    {kAuxPinCurrentTab, "pin-current", IDS_AUX_MENU_PIN_TAB},
    {kAuxKeepTabInSpace, "keep-in-space", IDS_AUX_MENU_KEEP_IN_SPACE},
    {kAuxCloseTabEverywhere, "archive-current", IDS_AUX_MENU_CLOSE_TAB_EVERYWHERE},
    {kAuxUnloadTab, "unload-current-view", IDS_AUX_MENU_UNLOAD_TAB},
    {kAuxNextPane, "next-pane", IDS_AUX_SHORTCUT_NEXT_PANE},
    {kAuxPreviousPane, "previous-pane", IDS_AUX_SHORTCUT_PREVIOUS_PANE},
    {kAuxSplitPaneSideBySide, "split-horizontal", IDS_AUX_MENU_SPLIT_SIDE_BY_SIDE},
    {kAuxSplitPaneStacked, "split-vertical", IDS_AUX_MENU_SPLIT_STACKED},
    {kAuxSplitWithGhost, "split-with-ghost", IDS_AUX_MENU_SPLIT_WITH_GHOST},
    {kAuxRemoveSplit, "unsplit", IDS_AUX_MENU_REMOVE_SPLIT},
    {kAuxQuickWindow, "quick-window", IDS_AUX_MENU_LITTLE_AUX},
    {kAuxTakeScreenshot, "screenshot", IDS_AUX_SHORTCUT_SCREENSHOT},
    {kAuxPopOutElement, "pop-out-element", IDS_AUX_SHORTCUT_POP_OUT},
    {kAuxPictureInPicture, "pip", IDS_CONTENT_CONTEXT_PICTUREINPICTURE},
    {kAuxToggleDeveloperMode, "developer-mode", IDS_AUX_SHORTCUT_DEVELOPER_MODE},
    {kAuxEditSpaceTheme, "theme-editor", IDS_AUX_SHORTCUT_EDIT_THEME},
    {kAuxSwitchToSpaceFirst, "space-1", IDS_AUX_SHORTCUT_SWITCH_TO_SPACE, 1},
    {kAuxSwitchToSpaceFirst + 1, "space-2", IDS_AUX_SHORTCUT_SWITCH_TO_SPACE, 2},
    {kAuxSwitchToSpaceFirst + 2, "space-3", IDS_AUX_SHORTCUT_SWITCH_TO_SPACE, 3},
    {kAuxSwitchToSpaceFirst + 3, "space-4", IDS_AUX_SHORTCUT_SWITCH_TO_SPACE, 4},
    {kAuxSwitchToSpaceFirst + 4, "space-5", IDS_AUX_SHORTCUT_SWITCH_TO_SPACE, 5},
    {kAuxSwitchToSpaceFirst + 5, "space-6", IDS_AUX_SHORTCUT_SWITCH_TO_SPACE, 6},
    {kAuxSwitchToSpaceFirst + 6, "space-7", IDS_AUX_SHORTCUT_SWITCH_TO_SPACE, 7},
    {kAuxSwitchToSpaceFirst + 7, "space-8", IDS_AUX_SHORTCUT_SWITCH_TO_SPACE, 8},
    {kAuxSwitchToSpaceLast, "space-9", IDS_AUX_SHORTCUT_SWITCH_TO_SPACE, 9},
    {kAuxShowKeyboardShortcuts, "keyboard-shortcuts", IDS_AUX_MENU_KEYBOARD_SHORTCUTS},
    {IDC_IMPORT_SETTINGS, "import", IDS_AUX_SHORTCUT_IMPORT},
    {aux::kAuxToggleSiteAdblock, "pause-adblock-site", IDS_AUX_SITE_PAUSE_BLOCKING},
    {aux::kAuxToggleSiteDarkPage, "toggle-dark-page", IDS_AUX_SHORTCUT_DARK_PAGE},
    {aux::kAuxToggleAudioBrain, "audio-brain-toggle", IDS_AUX_SHORTCUT_AUDIO_BRAIN_TOGGLE},
    {aux::kAuxAskAudioBrain, "audio-brain-ask", IDS_AUX_SHORTCUT_AUDIO_BRAIN_ASK},
    {aux::kAuxMarkAudioBrainMoment, "audio-brain-mark-moment", IDS_AUX_SHORTCUT_AUDIO_BRAIN_MARK_MOMENT}};

// Names for shortcut-only commands the command bar doesn't list.
constexpr NavigationCommand kShortcutOnlyCommands[] = {
    {IDC_NEW_INCOGNITO_WINDOW, "incognito-window", IDS_NEW_INCOGNITO_WINDOW_MAC},
    {IDC_SELECT_TAB_0, "tab-1", IDS_AUX_SHORTCUT_GO_TO_TAB, 1},
    {IDC_SELECT_TAB_1, "tab-2", IDS_AUX_SHORTCUT_GO_TO_TAB, 2},
    {IDC_SELECT_TAB_2, "tab-3", IDS_AUX_SHORTCUT_GO_TO_TAB, 3},
    {IDC_SELECT_TAB_3, "tab-4", IDS_AUX_SHORTCUT_GO_TO_TAB, 4},
    {IDC_SELECT_TAB_4, "tab-5", IDS_AUX_SHORTCUT_GO_TO_TAB, 5},
    {IDC_SELECT_TAB_5, "tab-6", IDS_AUX_SHORTCUT_GO_TO_TAB, 6},
    {IDC_SELECT_TAB_6, "tab-7", IDS_AUX_SHORTCUT_GO_TO_TAB, 7},
    {IDC_SELECT_TAB_7, "tab-8", IDS_AUX_SHORTCUT_GO_TO_TAB, 8},
    {IDC_SELECT_LAST_TAB, "last-tab", IDS_AUX_SHORTCUT_GO_TO_LAST_TAB},
    {IDC_SAVE_PAGE, "save-page", IDS_SAVE_PAGE_MAC},
    {IDC_FIND_NEXT, "find-next", IDS_EDIT_FIND_NEXT_MAC},
    {IDC_FIND_PREVIOUS, "find-previous", IDS_EDIT_FIND_PREVIOUS_MAC},
    {IDC_SHOW_BOOKMARK_MANAGER, "bookmark-manager", IDS_AUX_SHORTCUT_BOOKMARK_MANAGER},
    {IDC_TAB_SEARCH, "search-tabs", IDS_TAB_SEARCH_SEARCH_TABS},
    {IDC_NEW_SPLIT_TAB, "split-side-by-side", IDS_AUX_SPLIT_SIDE_BY_SIDE_MAC},
    {IDC_AUX_SPLIT_STACKED, "split-stacked", IDS_AUX_SPLIT_STACKED_MAC},
    {IDC_AUX_SMART_COPY, "smart-copy", IDS_AUX_SHORTCUT_SMART_COPY},
    {IDC_AUX_SMART_PASTE, "smart-paste", IDS_AUX_SHORTCUT_SMART_PASTE},
    {kPopup, "mini-popup", IDS_AUX_SHORTCUT_LITTLE_AUX}};

// A command's name in the user's language.
std::string Title(const NavigationCommand& command) {
  return base::UTF16ToUTF8(command.number
      ? l10n_util::GetStringFUTF16(command.title, base::FormatNumber(command.number))
      : l10n_util::GetStringUTF16(command.title));
}

const NavigationCommand* FindCommand(int command) {
  if (const auto found = std::ranges::find(kNavigationCommands, command, &NavigationCommand::command);
      found != std::end(kNavigationCommands))
    return found;
  const auto found = std::ranges::find(kShortcutOnlyCommands, command, &NavigationCommand::command);
  return found == std::end(kShortcutOnlyCommands) ? nullptr : found;
}

// A person's name for a command, for shortcut errors and Settings.
std::string CommandName(int command) {
  const auto* found = FindCommand(command);
  return found ? Title(*found) : "Another command";
}

// Where a command sits on Settings › Shortcuts.
const char* CommandGroup(int command) {
  switch (command) {
    case IDC_NEW_TAB: case IDC_CLOSE_TAB: case IDC_RESTORE_TAB: case IDC_NEW_WINDOW:
    case IDC_NEW_INCOGNITO_WINDOW: case IDC_DUPLICATE_TAB: case IDC_MOVE_TAB_TO_NEW_WINDOW:
    case IDC_WINDOW_MUTE_SITE: case IDC_SELECT_TAB_0: case IDC_SELECT_TAB_1: case IDC_SELECT_TAB_2:
    case IDC_SELECT_TAB_3: case IDC_SELECT_TAB_4: case IDC_SELECT_TAB_5: case IDC_SELECT_TAB_6:
    case IDC_SELECT_TAB_7: case IDC_SELECT_LAST_TAB: case IDC_TAB_SEARCH: case IDC_COPY_URL: case kAuxPinCurrentTab: case kAuxKeepTabInSpace:
    case kAuxCloseTabEverywhere: case kAuxUnloadTab: case kAuxNewFolder: case kAuxNewLiveFolder: case kAuxQuickWindow:
      return "Tabs and windows";
    case IDC_FOCUS_LOCATION: case IDC_FOCUS_SEARCH: case IDC_BACK: case IDC_FORWARD: case IDC_RELOAD:
    case IDC_RELOAD_BYPASSING_CACHE: case IDC_STOP: case IDC_SHOW_HISTORY: case IDC_SHOW_DOWNLOADS:
    case IDC_BOOKMARK_THIS_TAB: case IDC_SHOW_BOOKMARK_MANAGER: case IDC_IMPORT_SETTINGS:
      return "Browsing";
    case IDC_FIND: case IDC_FIND_NEXT: case IDC_FIND_PREVIOUS: case IDC_PRINT: case IDC_SAVE_PAGE: case IDC_ZOOM_PLUS:
    case IDC_ZOOM_MINUS: case IDC_ZOOM_NORMAL: case IDC_FULLSCREEN: case kAuxTakeScreenshot: case kAuxPopOutElement: case kAuxPictureInPicture:
    case IDC_AUX_SMART_COPY:
    case IDC_AUX_SMART_PASTE:
    case aux::kAuxToggleSiteDarkPage:
      return "Page";
    case IDC_NEW_SPLIT_TAB: case IDC_AUX_SPLIT_STACKED: case kAuxNextPane: case kAuxPreviousPane: case kAuxSplitPaneSideBySide: case kAuxSplitPaneStacked: case kAuxSplitWithGhost: case kAuxRemoveSplit:
      return "Split view";
    case kAuxNewSpace: case kAuxNextSpace: case kAuxPreviousSpace: case kAuxSwitchToSpaceFirst: case kAuxSwitchToSpaceFirst + 1: case kAuxSwitchToSpaceFirst + 2: case kAuxSwitchToSpaceFirst + 3: case kAuxSwitchToSpaceFirst + 4:
    case kAuxSwitchToSpaceFirst + 5: case kAuxSwitchToSpaceFirst + 6: case kAuxSwitchToSpaceFirst + 7: case kAuxSwitchToSpaceLast:
      return "Spaces";
    case IDC_TOGGLE_VERTICAL_TABS_COLLAPSE: case kAuxToggleMinimalUi: case kAuxToggleSidebarNavigation: case kAuxEditSpaceTheme: case kAuxShowKeyboardShortcuts:
      return "Sidebar and window";
    case IDC_AUX_ASK: case IDC_AUX_OPEN_NEW_CHAT: case IDC_AUX_SHOW_CHATS: case IDC_AUX_SHOW_LIBRARY:
    case kPopup: case kAuxToggleAudioBrain: case kAuxAskAudioBrain: case kAuxMarkAudioBrainMoment:
      return "Agent";
    default:
      return "Developer";
  }
}

const Binding* FindBinding(int command) {
  const auto it = std::ranges::find(kBindings, command, &Binding::command);
  return it == std::end(kBindings) ? nullptr : it;
}

std::string Default(const Binding& binding) {
  if (binding.command != kPopup)
    return std::string(binding.shortcut);
  // Preserve the real registered global owner's default, not the UI fallback.
  return g_browser_process->local_state()
      ->GetDefaultPrefValue(kPopupShortcut)
      ->GetString();
}
// Chords commands had by default before and gave up to a newer default. A
// profile that cleared one keeps the keys free: Smart Copy doesn't take ⇧⌘C
// from someone who had turned Copy URL's ⇧⌘C off.
constexpr RetiredDefault kRetiredDefaults[] = {
    {IDC_COPY_URL, "Command+Shift+C"}};
// `binding`'s default, unless the user already gave that chord to another
// command, or cleared it from the command that had it before: in `saved` (the
// profile's shortcuts, or a table being checked), or as the Mini popup's own
// chord. Then the command has no shortcut until the user gives it one
// (aux_keyboard_shortcut_parser.h).
std::string DefaultFor(const base::DictValue& saved, const Binding& binding) {
  const auto initial = Default(binding);
  if (binding.command == kPopup) return initial;
  const auto chord = ParseKeyboardShortcut(initial);
  const auto* popup = g_browser_process->local_state()->FindPreference(kPopupShortcut);
  if (chord && popup && !popup->IsDefaultValue() && popup->GetValue()->is_string() &&
      ParseKeyboardShortcut(popup->GetValue()->GetString()) == chord)
    return {};
  return std::string(DefaultUnlessSaved(
      initial, binding.command, saved,
      [](int command) { return command != kPopup && FindBinding(command); },
      kRetiredDefaults));
}
std::string Effective(Profile* profile, const Binding& binding) {
  if (binding.command == kPopup)
    return g_browser_process->local_state()->GetString(kPopupShortcut);
  if (!profile->GetPrefs()->FindPreference(kOverrides)) return Default(binding);
  const auto& overrides = profile->GetPrefs()->GetDict(kOverrides);
  const auto* saved = overrides.FindString(base::NumberToString(binding.command));
  return saved && (saved->empty() || ParseKeyboardShortcut(*saved)) ? *saved
                                                                    : DefaultFor(overrides, binding);
}
class Capture;
std::set<Capture*>& Captures() {
  static base::NoDestructor<std::set<Capture*>> captures;
  return *captures;
}
bool& PreviouslySuspended() {
  static bool value = false;
  return value;
}
const char kCaptureKey[] = "aux.kCaptureKey";
class Capture : public base::SupportsUserData::Data,
                public content::WebContentsObserver {
 public:
  explicit Capture(content::WebContents* contents)
      : WebContentsObserver(contents) {}
  ~Capture() override { Set(false); }
  void Set(bool suspended) {
    auto& captures = Captures();
    if (suspended == captures.contains(this))
      return;
    auto* listener = ui::GlobalAcceleratorListener::GetInstance();
    if (suspended) {
      if (captures.empty()) {
        PreviouslySuspended() =
            listener && listener->IsShortcutHandlingSuspended();
        if (listener)
          listener->SetShortcutHandlingSuspended(true);
      }
      captures.insert(this);
    } else {
      captures.erase(this);
      if (captures.empty() && listener && !PreviouslySuspended())
        listener->SetShortcutHandlingSuspended(false);
    }
  }
  void PrimaryPageChanged(content::Page&) override { Set(false); }
  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus) override {
    Set(false);
  }
  void WebContentsDestroyed() override { Set(false); }
};
bool SameEquivalent(NSString* key, NSUInteger modifiers,
                    KeyEquivalentAndModifierMask* other) {
  return [key isEqualToString:other.keyEquivalent] && modifiers == other.modifierMask;
}
void UpdateMenuItem(Profile* profile, NSMenuItem* item) {
  if (!IsCommandMenuItem(item) || HasUserKeyEquivalent(item))
    return;
  auto key_equivalent = BuiltInMenuKeyEquivalent(item);
  GetMenuKeyEquivalent(profile, item.tag, &key_equivalent->key,
                       &key_equivalent->modifier_mask);
  SetMenuKeyEquivalent(item, *key_equivalent);
}
void UpdateMenu(Profile* profile, NSMenu* menu) {
  for (NSMenuItem* item in menu.itemArray) {
    UpdateMenuItem(profile, item);
    if (item.submenu) UpdateMenu(profile, item.submenu);
  }
}
void RefreshActiveMenu() {
  auto* browser = GlobalBrowserCollection::GetInstance()->GetActiveBrowser();
  if (browser) RefreshKeyboardShortcutMenu(browser->GetProfile());
}
bool MenuConflict(Profile* profile, NSMenu* menu,
                  KeyEquivalentAndModifierMask* key, int command,
                  const base::DictValue* prospective = nullptr) {
  for (NSMenuItem* item in menu.itemArray) {
    if (item.submenu && MenuConflict(profile, item.submenu, key, command, prospective))
      return true;
    if (item.tag == command) continue;
    if (HasUserKeyEquivalent(item)) {
      if (SameEquivalent(item.keyEquivalent, item.keyEquivalentModifierMask, key))
        return true;
      continue;
    }
    const auto* binding = FindBinding(item.tag);
    if (binding && binding->command != kPopup) {
      const auto* proposed = prospective
          ? prospective->FindString(base::NumberToString(binding->command)) : nullptr;
      const auto effective = ParseKeyboardShortcut(prospective
          ? (proposed ? *proposed : DefaultFor(*prospective, *binding)) : Effective(profile, *binding));
      if (effective) {
        auto* equivalent = ui::GetKeyEquivalentAndModifierMaskFromAccelerator(*effective);
        if (SameEquivalent(equivalent.keyEquivalent, equivalent.modifierMask, key))
          return true;
      }
    } else {
      const auto built_in = BuiltInMenuKeyEquivalent(item);
      if (SameEquivalent(base::SysUTF16ToNSString(built_in->key),
                         built_in->modifier_mask, key))
        return true;
    }
  }
  return false;
}
base::DictValue ShortcutFailure(std::string error) {
  return base::DictValue().Set("success", false).Set("error", std::move(error));
}
std::string Digest(std::string_view text) {
  return base::HexEncode(crypto::hash::Sha256(text));
}
std::string ShortcutOwner(Profile* profile) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (!g_browser_process || !g_browser_process->local_state() ||
      !profile || !profile->IsRegularProfile() || profile->IsOffTheRecord() ||
      profile != profile->GetOriginalProfile() || IsProfileCookieRestorePending(profile))
    return {};
  const auto roots = peer::CaptureActualChromiumBrowserRoots();
  const auto admission = peer::InspectNativeBrowserShutdown();
  if (!roots || !roots->Revalidate() || !admission.admitted_generation ||
      admission.wrong_process || admission.admission_closed || admission.sequence_uncertain)
    return {};
  const auto id = GetProfileId(profile);
  const auto epoch = GetProfileCookieBindingEpoch(profile);
  if (id.empty() || epoch.empty()) return {};
  return Digest(id + ":" + epoch + ":" + base::NumberToString(admission.admitted_generation));
}
std::string ShortcutRevision(Profile* profile, const std::string& owner) {
  // Dict iteration is key ordered. JSON includes raw stored values, so even an
  // invalid/unknown existing entry changes CAS rather than disappearing in a UI
  // normalized view. The global chord is read for collisions, never mutated.
  base::ListValue canonical;
  canonical.Append(owner);
  canonical.Append(profile->GetPrefs()->GetDict(kOverrides).Clone());
  canonical.Append(g_browser_process->local_state()->GetString(kPopupShortcut));
  auto json = base::WriteJson(canonical);
  return json ? Digest(*json) : std::string();
}
std::optional<std::string> ValidateMappings(const base::DictValue& mappings) {
  if (mappings.size() >= std::size(kBindings)) return "Too many shortcut mappings";
  for (const auto [key, value] : mappings) {
    int command = 0;
    if (!base::StringToInt(key, &command) || base::NumberToString(command) != key ||
        command == kPopup || !FindBinding(command) || !value.is_string() ||
        value.GetString().size() > 96 ||
        (!value.GetString().empty() && !ParseKeyboardShortcut(value.GetString())))
      return "Unknown or invalid shortcut mapping; Mini popup is configured separately";
  }
  return std::nullopt;
}
std::optional<std::string> ValidateProspective(Profile* profile,
                                              const base::DictValue& mappings) {
  if (auto error = ValidateMappings(mappings)) return error;
  if (!NSApp.mainMenu) return "Browser menu reservations are unavailable";
  // The OS returns enabled symbolic hotkeys without acquiring any new grants.
  base::apple::ScopedCFTypeRef<CFArrayRef> hotkeys;
  if (CopySymbolicHotKeys(hotkeys.InitializeInto()) != noErr || !hotkeys)
    return "macOS shortcut reservations are unavailable; no shortcuts changed";
  std::vector<ui::Accelerator> reserved;
  for (CFIndex i = 0; i < CFArrayGetCount(hotkeys.get()); ++i) {
    auto item = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(hotkeys.get(), i));
    if (!item || CFGetTypeID(item) != CFDictionaryGetTypeID()) continue;
    const auto* enabled = CFDictionaryGetValue(item, kHISymbolicHotKeyEnabled);
    if (!enabled || CFGetTypeID(enabled) != CFBooleanGetTypeID() ||
        !CFBooleanGetValue(static_cast<CFBooleanRef>(enabled))) continue;
    const auto* code = CFDictionaryGetValue(item, kHISymbolicHotKeyCode);
    const auto* modifiers = CFDictionaryGetValue(item, kHISymbolicHotKeyModifiers);
    int code_value = 0, modifiers_value = 0;
    if (!code || !modifiers || CFGetTypeID(code) != CFNumberGetTypeID() ||
        CFGetTypeID(modifiers) != CFNumberGetTypeID() ||
        !CFNumberGetValue(static_cast<CFNumberRef>(code), kCFNumberIntType, &code_value) ||
        !CFNumberGetValue(static_cast<CFNumberRef>(modifiers), kCFNumberIntType, &modifiers_value))
      return "macOS shortcut reservations could not be read";
    int flags = 0;
    if (modifiers_value & cmdKey) flags |= ui::EF_COMMAND_DOWN;
    if (modifiers_value & controlKey) flags |= ui::EF_CONTROL_DOWN;
    if (modifiers_value & optionKey) flags |= ui::EF_ALT_DOWN;
    if (modifiers_value & shiftKey) flags |= ui::EF_SHIFT_DOWN;
    reserved.emplace_back(ui::KeyboardCodeFromKeyCode(code_value), flags);
  }
  reserved.emplace_back(ui::VKEY_TAB, ui::EF_COMMAND_DOWN);
  reserved.emplace_back(ui::VKEY_TAB, ui::EF_COMMAND_DOWN | ui::EF_SHIFT_DOWN);
  std::vector<std::pair<int, ui::Accelerator>> table;
  for (const auto& binding : kBindings) {
    const auto* mapping = mappings.FindString(base::NumberToString(binding.command));
    const auto value = binding.command == kPopup ? Effective(profile, binding)
                                                : mapping ? *mapping : DefaultFor(mappings, binding);
    if (value.empty() && binding.command != kPopup) continue;
    auto parsed = ParseKeyboardShortcut(value);
    if (!parsed) return "Existing global shortcut is unavailable";
    for (const auto& [other, accelerator] : table)
      if (*parsed == accelerator)
        return "“" + CommandName(other) + "” and “" + CommandName(binding.command) +
               "” can't share a shortcut.";
    table.emplace_back(binding.command, *parsed);
    if (binding.command == kPopup) continue;
    // An inherited/current chord may already collide with the user's OS
    // settings. Do not let that unrelated unchanged row veto this edit.
    // Every newly assigned chord, including imports and resets, is checked.
    if (parsed != ParseKeyboardShortcut(Effective(profile, binding)) &&
        std::ranges::find(reserved, *parsed) != reserved.end())
      return "macOS uses this shortcut, so “" + CommandName(binding.command) + "” can't have it.";
    // Preserve the command's intentional default displacement,
    // while comparing all other menu commands against the prospective table.
    if (parsed != ParseKeyboardShortcut(Default(binding)) &&
        MenuConflict(profile, NSApp.mainMenu,
          ui::GetKeyEquivalentAndModifierMaskFromAccelerator(*parsed), binding.command, &mappings))
      return "A browser menu uses this shortcut, so “" + CommandName(binding.command) +
             "” can't have it.";
  }
  return std::nullopt;
}

bool AlwaysForAux(Profile* profile, int command) {
  return profile->GetPrefs()->FindPreference(kAlwaysForAux) &&
         profile->GetPrefs()->GetList(kAlwaysForAux).contains(command);
}
// Chords the browser keeps before the page: the commands Chromium reserves,
// anything with Control+Command or Option+Command, which web apps don't use,
// and the ones the user marked. Everything else (Command+K, Command+E,
// Command+Left…) reaches the page or text field first and runs only if it
// goes unhandled.
bool IsBrowserFirst(Profile* profile, int command, const ui::Accelerator& chord) {
  switch (command) {
    case IDC_NEW_TAB:
    case IDC_CLOSE_TAB:
    case IDC_RESTORE_TAB:
    case IDC_FOCUS_LOCATION:
    case IDC_NEW_WINDOW:
    case IDC_NEW_INCOGNITO_WINDOW:
      return true;
  }
  const int modifiers = chord.modifiers();
  return ((modifiers & ui::EF_COMMAND_DOWN) &&
          (modifiers & (ui::EF_CONTROL_DOWN | ui::EF_ALT_DOWN))) ||
         AlwaysForAux(profile, command);
}

}  // namespace

bool IsNavigationCommand(int command) {
  return std::ranges::find(kNavigationCommands, command,
                          &NavigationCommand::command) != std::end(kNavigationCommands);
}
base::ListValue GetNavigationCommandCatalog(BrowserWindowInterface* browser) {
  base::ListValue result;
  if (!browser) return result;
  for (const auto& command : kNavigationCommands) {
    base::DictValue row;
    row.Set("id", command.id);
    row.Set("commandId", command.command);
    row.Set("title", command.command == aux::kAuxToggleSiteAdblock &&
                             aux::IsAuxSiteAdblockPaused(browser)
                         ? l10n_util::GetStringUTF8(IDS_AUX_SITE_RESUME_BLOCKING)
                         : Title(command));
    row.Set("enabled", IsAuxFeatureCommand(command.command)
        ? IsAuxFeatureCommandEnabled(browser, command.command)
        : chrome::IsCommandEnabled(browser, command.command));
    if (const auto* binding = FindBinding(command.command))
      row.Set("shortcut", Effective(browser->GetProfile()->GetOriginalProfile(), *binding));
    result.Append(std::move(row));
  }
  return result;
}
void RegisterKeyboardShortcutPrefs(user_prefs::PrefRegistrySyncable* registry) {
  registry->RegisterDictionaryPref(kOverrides);
  registry->RegisterListPref(kAlwaysForAux);
}
std::optional<SpaceShortcutTarget> GetSpaceShortcutTarget(Profile* profile,
                                                          int command) {
  if (command < kAuxSwitchToSpaceFirst || command > kAuxSwitchToSpaceLast)
    return std::nullopt;
  const auto& saved = profile->GetOriginalProfile()->GetPrefs()->GetDict(kOverrides);
  const auto* target = saved.FindDict(
      "space-target-" + base::NumberToString(command));
  const auto* group = target ? target->FindString("group") : nullptr;
  const auto* id = target ? target->FindString("id") : nullptr;
  return group && id ? std::make_optional(SpaceShortcutTarget{*group, *id})
                     : std::nullopt;
}
void RemapSpaceShortcutTarget(const std::string& old_group,
                              const std::string& old_id,
                              const std::string& new_group,
                              const std::string& new_id) {
  auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (!manager || old_group.empty() || old_id.empty() ||
      new_group.empty() || new_id.empty()) {
    return;
  }
  for (Profile* profile : manager->GetLoadedProfiles()) {
    if (!profile || !profile->IsRegularProfile() || profile->IsOffTheRecord())
      continue;
    auto* prefs = profile->GetOriginalProfile()->GetPrefs();
    if (!prefs || !prefs->FindPreference(kOverrides)) continue;
    base::DictValue updated = prefs->GetDict(kOverrides).Clone();
    if (!RemapSpaceShortcutOverrides(updated, old_group, old_id, new_group, new_id))
      continue;
    prefs->SetDict(kOverrides, std::move(updated));
    RefreshKeyboardShortcutMenu(profile->GetOriginalProfile());
  }
}
base::ListValue GetKeyboardShortcuts(Profile* profile) {
  base::ListValue result;
  const auto spaces = organization::ReadSpaceDirectory();
  for (const auto& binding : kBindings) {
    const auto effective = Effective(profile, binding);
    const auto initial = Default(binding);
    base::DictValue row;
    row.Set("commandId", binding.command);
    row.Set("title", CommandName(binding.command));
    if (binding.command >= kAuxSwitchToSpaceFirst &&
        binding.command <= kAuxSwitchToSpaceLast) {
      const auto target = GetSpaceShortcutTarget(profile, binding.command);
      const auto space = target
          ? std::ranges::find_if(spaces, [&](const auto& entry) {
              return entry.group == target->group && entry.id == target->id;
            })
          : spaces.begin() + std::min(
              spaces.size(), static_cast<size_t>(binding.command -
                                                    kAuxSwitchToSpaceFirst));
      if (space != spaces.end())
        row.Set("title", base::UTF16ToUTF8(l10n_util::GetStringFUTF16(
            IDS_AUX_SHORTCUT_SWITCH_TO_SPACE,
            base::UTF8ToUTF16(space->name))));
    }
    row.Set("group", CommandGroup(binding.command));
    row.Set("serializedShortcut", effective);
    row.Set("defaultSerializedShortcut", initial);
    const auto effective_key = ParseKeyboardShortcut(effective);
    row.Set("shortcut",
            effective_key ? base::UTF16ToUTF8(effective_key->GetShortcutText())
                          : effective);
    const auto default_key = ParseKeyboardShortcut(initial);
    row.Set("defaultShortcut", default_key
        ? base::UTF16ToUTF8(default_key->GetShortcutText()) : std::string());
    row.Set("isCustomized", effective != initial);
    row.Set("alwaysForAux", AlwaysForAux(profile, binding.command));
    result.Append(std::move(row));
  }
  return result;
}
base::DictValue GetShortcutProfile(Profile* profile) {
  const auto owner = ShortcutOwner(profile);
  if (owner.empty() || !profile->GetPrefs()->FindPreference(kOverrides))
    return ShortcutFailure("Shortcut profile authority unavailable");
  const auto revision = ShortcutRevision(profile, owner);
  if (revision.empty()) return ShortcutFailure("Shortcut revision unavailable");
  base::ListValue bindings;
  for (auto& row : GetKeyboardShortcuts(profile))
    if (row.GetDict().FindInt("commandId") != kPopup) bindings.Append(std::move(row));
  return base::DictValue().Set("success", true).Set("format", "aux-shortcuts")
      .Set("version", 1).Set("platform", "mac").Set("ownerGeneration", owner)
      .Set("revision", revision).Set("bindings", std::move(bindings));
}
base::DictValue ExportShortcutProfile(Profile* profile) {
  auto current = GetShortcutProfile(profile);
  if (!current.FindBool("success").value_or(false)) return current;
  base::DictValue mappings;
  for (const auto& binding : kBindings) {
    if (binding.command == kPopup) continue;
    mappings.Set(base::NumberToString(binding.command), Effective(profile, binding));
  }
  return base::DictValue().Set("success", true)
      .Set("ownerGeneration", *current.FindString("ownerGeneration"))
      .Set("revision", *current.FindString("revision")).Set("configuration",
      base::DictValue().Set("format", "aux-shortcuts").Set("version", 1)
        .Set("platform", "mac").Set("mappings", std::move(mappings)));
}
base::DictValue ImportShortcutProfile(Profile* profile,
    const std::string& owner_generation, const std::string& revision,
    const base::DictValue& mappings) {
  const auto owner = ShortcutOwner(profile);
  if (owner.empty() || owner != owner_generation ||
      !profile->GetPrefs()->FindPreference(kOverrides))
    return ShortcutFailure("Shortcut profile changed; reopen settings");
  if (revision != ShortcutRevision(profile, owner))
    return ShortcutFailure("Shortcuts changed; review the current table before retrying");
  if (profile->GetPrefs()->IsManagedPreference(kOverrides))
    return ShortcutFailure("Shortcuts are managed");
  if (auto error = ValidateProspective(profile, mappings)) return ShortcutFailure(*error);
  base::DictValue normalized;
  for (const auto [key, value] : mappings) {
    int command = 0;
    base::StringToInt(key, &command);
    if (ParseKeyboardShortcut(value.GetString()) != ParseKeyboardShortcut(Default(*FindBinding(command))))
      normalized.Set(key, value.Clone());
  }
  // A cleared retired default this table drops moves to the command that has
  // those keys by default now, so they stay free as the user left them.
  std::vector<int> commands;
  for (const auto& binding : kBindings) {
    if (binding.command != kPopup) commands.push_back(binding.command);
  }
  for (const int command : CommandsKeepingRetiredChordsFree(
           profile->GetPrefs()->GetDict(kOverrides), mappings, normalized,
           commands, [](int other) { return Default(*FindBinding(other)); },
           kRetiredDefaults)) {
    normalized.Set(base::NumberToString(command), "");
  }
  const auto spaces = organization::ReadSpaceDirectory();
  for (int command = kAuxSwitchToSpaceFirst; command <= kAuxSwitchToSpaceLast;
       ++command) {
    const auto key = base::NumberToString(command);
    const auto target_key = "space-target-" + key;
    const auto* shortcut = normalized.FindString(key);
    if (!shortcut || shortcut->empty()) {
      continue;
    }
    if (const auto* target =
            profile->GetPrefs()->GetDict(kOverrides).FindDict(target_key)) {
      normalized.Set(target_key, target->Clone());
      continue;
    }
    const size_t index = command - kAuxSwitchToSpaceFirst;
    if (index >= spaces.size())
      return ShortcutFailure("Space no longer exists");
    normalized.Set(target_key, base::DictValue()
        .Set("group", spaces[index].group).Set("id", spaces[index].id));
  }
  // All checks precede exactly one profile-local write. No global registration,
  // second counter-pref, sequential per-command mutation or partial import.
  if (ShortcutOwner(profile) != owner || ShortcutRevision(profile, owner) != revision)
    return ShortcutFailure("Shortcut authority changed during validation");
  const auto live_profile = profile->GetWeakPtr();
  profile->GetPrefs()->SetDict(kOverrides, normalized.Clone());
  // Preference/menu observers may synchronously retire or rebind the owner.
  if (!live_profile || ShortcutOwner(live_profile.get()) != owner ||
      live_profile->GetPrefs()->GetDict(kOverrides) != normalized)
    return ShortcutFailure("Shortcut state changed during publication; reload settings");
  RefreshActiveMenu();
  if (!live_profile || ShortcutOwner(live_profile.get()) != owner)
    return ShortcutFailure("Shortcut profile changed during menu refresh");
  // Existing browser shortcuts take precedence over the optional new
  // global screen shortcut. Never rewrite an imported binding on collision.
  extensions::RefreshAuxScreenShortcut();
  auto result = GetShortcutProfile(live_profile.get());
  result.Set("persistence", "native-pref-queued");
  return result;
}
base::DictValue ResetShortcutProfile(Profile* profile,
    const std::string& owner_generation, const std::string& revision) {
  return ImportShortcutProfile(profile, owner_generation, revision, base::DictValue());
}

// A global shortcut must not shadow a shortcut in any open Space. Check
// effective bindings (including overrides) and user-defined menu equivalents.
bool IsAuxScreenShortcutReserved(const ui::Accelerator& key) {
  auto* manager = g_browser_process->profile_manager();
  if (!manager) return false;
  if (NSWorkspace.sharedWorkspace.voiceOverEnabled &&
      key.IsCtrlDown() && key.IsAltDown()) return true;
  auto* equivalent = ui::GetKeyEquivalentAndModifierMaskFromAccelerator(key);
  for (Profile* profile : manager->GetLoadedProfiles()) {
    if (!profile->IsRegularProfile() || profile->IsOffTheRecord()) continue;
    for (const auto& binding : kBindings) {
      if (binding.command != kPopup &&
          ParseKeyboardShortcut(Effective(profile, binding)) == key)
        return true;
    }
    if (MenuConflict(profile, NSApp.mainMenu, equivalent, kPopup)) return true;
  }
  return false;
}

std::optional<std::string> SetKeyboardShortcut(Profile* profile,
                                               int command,
                                               const std::string& value,
                                               bool replace) {
  const auto* binding = FindBinding(command);
  const auto parsed = ParseKeyboardShortcut(value);
  if (!binding || (!parsed && (!value.empty() || command == kPopup)))
    return "Shortcut is not valid";
  std::vector<int> displaced;
  for (const auto& other : kBindings) {
    if (parsed && other.command != command &&
        ParseKeyboardShortcut(Effective(profile, other)) == parsed) {
      if (!replace || other.command == kPopup)
        return "“" + CommandName(other.command) + "” already uses this shortcut.";
      displaced.push_back(other.command);
    }
  }
  // Allow a command's default even when it replaces a Chromium
  // menu default (notably Toggle Sidebar / Save Page). Reject other menu
  // clashes.
  if (parsed && parsed != ParseKeyboardShortcut(Default(*binding)) &&
      MenuConflict(profile, NSApp.mainMenu,
                   ui::GetKeyEquivalentAndModifierMaskFromAccelerator(*parsed),
                   command))
    return "This shortcut is already used by a browser menu command.";
  if (command == kPopup) {
    auto error = extensions::SetAuxMiniPopupShortcut(profile, value);
    if (!error) RefreshActiveMenu();
    return error;
  }
  // Single-row edits use the SAME prospective-table/OS reservation and
  // profile-CAS boundary as import. Never publish a chord the bulk editor would
  // reject, nor silently repair unknown persisted entries during one-row edit.
  const auto owner = ShortcutOwner(profile);
  if (owner.empty() || !profile->GetPrefs()->FindPreference(kOverrides))
    return "Shortcut profile authority unavailable";
  const auto revision = ShortcutRevision(profile, owner);
  if (revision.empty())
    return "Shortcut revision unavailable";
  base::DictValue mappings;
  for (const auto& other_binding : kBindings) {
    const auto key = base::NumberToString(other_binding.command);
    if (const auto* chord = profile->GetPrefs()->GetDict(kOverrides).FindString(key))
      mappings.Set(key, *chord);
  }
  mappings.Set(base::NumberToString(command), value);
  for (const int other : displaced)
    mappings.Set(base::NumberToString(other), "");
  auto result = ImportShortcutProfile(profile, owner, revision, mappings);
  if (!result.FindBool("success").value_or(false)) {
    const auto* error = result.FindString("error");
    return error ? *error : "Shortcuts were not changed";
  }
  return std::nullopt;
}
std::optional<std::string> ResetKeyboardShortcut(Profile* profile,
                                                 int command) {
  const auto* binding = FindBinding(command);
  if (!binding)
    return "Unknown shortcut command";
  // Import's normalization removes a default override in its one write.
  return SetKeyboardShortcut(profile, command, Default(*binding));
}
std::optional<std::string> SetShortcutAlwaysForAux(Profile* profile, int command, bool enabled) {
  if (command == kPopup || !FindBinding(command)) return "Unknown shortcut command";
  ScopedListPrefUpdate update(profile->GetPrefs(), kAlwaysForAux);
  update->EraseValue(base::Value(command));
  if (enabled) update->Append(command);
  return std::nullopt;
}
void SetShortcutCapture(content::WebContents* sender, bool suspended) {
  auto* capture = static_cast<Capture*>(sender->GetUserData(&kCaptureKey));
  if (!capture) {
    auto owned = std::make_unique<Capture>(sender);
    capture = owned.get();
    sender->SetUserData(&kCaptureKey, std::move(owned));
  }
  capture->Set(suspended);
}
std::optional<int> ResolveKeyboardShortcut(BrowserWindowInterface* browser,
                                           gfx::NativeWindow window,
                                           const ui::Accelerator& pressed,
                                           bool before_page) {
  if (before_page) {
    for (auto* capture : Captures()) {
      if (capture->web_contents() &&
          capture->web_contents()->GetTopLevelNativeWindow() == window)
        return 0;
    }
  }
  auto* profile = browser->GetProfile()->GetOriginalProfile();
  for (const auto& binding : kBindings) {
    if (binding.command != kPopup &&
        ParseKeyboardShortcut(Effective(profile, binding)) == pressed) {
      // Smart Paste (⌘⇧V) only claims the chord on focused editable fields of
      // http(s) web pages, leaving Aux's extension composer and native text
      // fields untouched for normal Paste and Match Style.
      if (binding.command == IDC_AUX_SMART_PASTE &&
          !CanSmartPasteShortcut(browser)) {
        continue;
      }
      if (IsBrowserFirst(profile, binding.command, pressed) == before_page)
        return binding.command;
      return std::nullopt;
    }
  }
  // Once customized, the old chord must not leak through to Chromium's
  // static accelerator table. Effective bindings above win any reassignment.
  if (before_page) {
    for (const auto& binding : kBindings) {
      if (binding.command != kPopup &&
          ParseKeyboardShortcut(Default(binding)) == pressed &&
          Effective(profile, binding) != Default(binding))
        return 0;
    }
  }
  return std::nullopt;
}
bool IsKeyboardShortcutCommand(int command) {
  return command != kPopup && FindBinding(command);
}
void GetMenuKeyEquivalent(Profile* profile, int command, std::u16string* key,
                          uint64_t* modifiers) {
  profile = profile->GetOriginalProfile();
  const auto* binding = FindBinding(command);
  if (binding && binding->command != kPopup) {
    const auto parsed = ParseKeyboardShortcut(Effective(profile, *binding));
    if (!parsed) {
      key->clear();
      *modifiers = 0;
      return;
    }
    auto* equivalent = ui::GetKeyEquivalentAndModifierMaskFromAccelerator(*parsed);
    *key = base::SysNSStringToUTF16(equivalent.keyEquivalent);
    *modifiers = equivalent.modifierMask;
    return;
  }
  // A profile shortcut may displace an unrelated upstream default
  // (e.g. Toggle Sidebar / Save Page). Remove only its misleading key hint,
  // retaining the actual menu item and all native click/enabled validation.
  if (key->empty())
    return;
  NSString* built_in = base::SysUTF16ToNSString(*key);
  for (const auto& candidate : kBindings) {
    if (candidate.command == kPopup) continue;
    const auto parsed = ParseKeyboardShortcut(Effective(profile, candidate));
    if (parsed && SameEquivalent(built_in, *modifiers,
        ui::GetKeyEquivalentAndModifierMaskFromAccelerator(*parsed))) {
      key->clear();
      *modifiers = 0;
      return;
    }
  }
}
bool GetKeyboardShortcut(Profile* profile, int command, ui::Accelerator* accelerator) {
  const auto* binding = FindBinding(command);
  if (!binding) return false;
  const auto parsed = ParseKeyboardShortcut(Effective(profile->GetOriginalProfile(), *binding));
  if (!parsed) return false;
  *accelerator = *parsed;
  return true;
}
void RefreshKeyboardShortcutMenu(Profile* profile) {
  UpdateMenu(profile->GetOriginalProfile(), NSApp.mainMenu);
}
}  // namespace aux
