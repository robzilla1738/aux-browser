// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_KEYBOARD_SHORTCUTS_H_
#define CHROME_BROWSER_UI_AUX_KEYBOARD_SHORTCUTS_H_

#include <cstdint>
#include <optional>
#include <string>
#include "base/values.h"
#include "ui/gfx/native_ui_types.h"
class Profile;
class BrowserWindowInterface;
namespace ui { class Accelerator; }
namespace content {
class WebContents;
}
namespace user_prefs {
class PrefRegistrySyncable;
}
namespace aux {
struct SpaceShortcutTarget {
  std::string group;
  std::string id;
};
std::optional<SpaceShortcutTarget> GetSpaceShortcutTarget(Profile* profile,
                                                          int command);
// Updates saved Switch-to-Space shortcut targets across all loaded profiles
// when a Space moves to a new data group and id.
void RemapSpaceShortcutTarget(const std::string& old_group,
                              const std::string& old_id,
                              const std::string& new_group,
                              const std::string& new_id);
void RegisterKeyboardShortcutPrefs(user_prefs::PrefRegistrySyncable* registry);
base::ListValue GetKeyboardShortcuts(Profile* profile);
// Atomic profile-local table operations. Global Mini popup (34069) is excluded.
// Revisions cover native owner epoch and the actual stored override table.
base::DictValue GetShortcutProfile(Profile* profile);
base::DictValue ExportShortcutProfile(Profile* profile);
base::DictValue ImportShortcutProfile(Profile* profile,
    const std::string& owner_generation, const std::string& revision,
    const base::DictValue& mappings);
base::DictValue ResetShortcutProfile(Profile* profile,
    const std::string& owner_generation, const std::string& revision);

base::ListValue GetNavigationCommandCatalog(BrowserWindowInterface* browser);
bool IsNavigationCommand(int command);
// `replace` takes the shortcut from the command that holds it.
std::optional<std::string> SetKeyboardShortcut(Profile* profile,
                                               int command,
                                               const std::string& shortcut,
                                               bool replace = false);
std::optional<std::string> ResetKeyboardShortcut(Profile* profile, int command);
// Runs `command` before the page instead of only when the page leaves it unhandled.
std::optional<std::string> SetShortcutAlwaysForAux(Profile* profile, int command, bool enabled);
void SetShortcutCapture(content::WebContents* sender, bool suspended);
// Pure query: no registration, preference writes or capture state.
bool GetKeyboardShortcut(Profile* profile, int command, ui::Accelerator* accelerator);
// Browser side of the browser window bridge's shortcut queries
// (remote_cocoa::mojom::NativeWidgetNSWindowHost, answered by
// BrowserNativeWidgetMac). Their NSWindow side, aux_window_keyboard_shortcuts.h,
// may run in a web app's shim, which has none of this state.
//
// nullopt: normal Chromium dispatch; 0: deliver directly to the responder for
// capture/displaced defaults; positive: real browser command, enabled as usual.
// `before_page` asks for browser-first chords (before the focused page or
// field); otherwise for the page-first chords left unhandled by it. `window` is
// `browser`'s, for the shortcut capture of a page in it.
std::optional<int> ResolveKeyboardShortcut(BrowserWindowInterface* browser,
                                           gfx::NativeWindow window,
                                           const ui::Accelerator& pressed,
                                           bool before_page);
// Whether the settings own `command`, so its default chord mustn't run it.
bool IsKeyboardShortcutCommand(int command);
// Replaces `key` and `modifiers`, the key equivalent the menu item for
// `command` was built with, by the one the settings give it.
void GetMenuKeyEquivalent(Profile* profile, int command, std::u16string* key,
                          uint64_t* modifiers);
void RefreshKeyboardShortcutMenu(Profile* profile);
}  // namespace aux
#endif
