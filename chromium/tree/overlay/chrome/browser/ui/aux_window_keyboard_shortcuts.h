// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_WINDOW_KEYBOARD_SHORTCUTS_H_
#define CHROME_BROWSER_UI_AUX_WINDOW_KEYBOARD_SHORTCUTS_H_

#import <AppKit/AppKit.h>

#include <optional>

#include "components/remote_cocoa/common/native_widget_ns_window_host.mojom-forward.h"

namespace ui {
enum class PerformKeyEquivalentResult;
}

// The NSWindow side of the keyboard shortcut settings (aux_keyboard_shortcuts.h).
// Browser windows' command handler and dispatcher delegate run it in the
// browser and, for a web app, in the app's shim, which has no browser state:
// no g_browser_process, profiles or Browsers. So it reads the settings only
// through the window's host (remote_cocoa::mojom::NativeWidgetNSWindowHost),
// whose browser side is BrowserNativeWidgetMac.
namespace aux {

// Whether |item| dispatches a chrome command, so the settings apply to it.
bool IsCommandMenuItem(NSMenuItem* item);

// Whether |item| carries a macOS System Settings App Shortcut
// (`NSUserKeyEquivalents`). Aux preserves user-configured App Shortcuts rather
// than overwriting or shadowing them with its own shortcut table.
bool HasUserKeyEquivalent(NSMenuItem* item);

// The key equivalent |item| was built with, before any shortcut settings.
remote_cocoa::mojom::AuxMenuKeyEquivalentPtr BuiltInMenuKeyEquivalent(
    NSMenuItem* item);
void SetMenuKeyEquivalent(
    NSMenuItem* item,
    const remote_cocoa::mojom::AuxMenuKeyEquivalent& key_equivalent);

// Shows on the command item |item| the key equivalent |host|'s settings give
// it. Leaves other items, and items of windows without settings, as they are.
void UpdateMenuItemKeyEquivalent(
    NSMenuItem* item,
    remote_cocoa::mojom::NativeWidgetNSWindowHost* host);

// |host|'s resolution of the key-down |event|, whose default chord runs the
// chrome command |built_in_command|. Null for any other event.
remote_cocoa::mojom::AuxKeyboardShortcutResolutionPtr ResolveShortcutForKeyEvent(
    NSEvent* event,
    int built_in_command,
    remote_cocoa::mojom::NativeWidgetNSWindowHost* host);

// What the shortcut settings of |window|'s |host| do with the key-down |event|
// before the page sees it (CommandDispatcherDelegate's prePerformKeyEquivalent)
// and after the page or field declined it (postPerformKeyEquivalent). Like
// upstream's own dispatch, a key is handled only when its command ran: a
// command that can't run now (no page to print, an unavailable tool) leaves the
// key to the page, the field and the menu. Nothing when the settings don't
// decide the key, and upstream's dispatch goes on.
std::optional<ui::PerformKeyEquivalentResult> PrePerformShortcutKeyEquivalent(
    NSEvent* event,
    NSWindow* window,
    int built_in_command,
    remote_cocoa::mojom::NativeWidgetNSWindowHost* host,
    bool from_user_key_equivalent = false);
std::optional<ui::PerformKeyEquivalentResult> PostPerformShortcutKeyEquivalent(
    NSEvent* event,
    bool is_redispatch,
    int built_in_command,
    remote_cocoa::mojom::NativeWidgetNSWindowHost* host,
    bool from_user_key_equivalent = false);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_AUX_WINDOW_KEYBOARD_SHORTCUTS_H_
