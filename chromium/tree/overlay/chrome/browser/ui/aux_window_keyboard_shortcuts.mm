// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#import "chrome/browser/ui/aux_window_keyboard_shortcuts.h"

#import <objc/runtime.h>

#include "base/strings/sys_string_conversions.h"
#include "chrome/app/chrome_command_ids.h"
#include "components/remote_cocoa/common/native_widget_ns_window_host.mojom.h"
#import "ui/base/cocoa/command_dispatcher.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/window_open_disposition.h"
#include "ui/events/event_constants.h"
#include "ui/events/keycodes/keyboard_code_conversion_mac.h"

namespace aux {
namespace {

const char kOriginalMenuEquivalent[] = "aux.kOriginalMenuEquivalent";

NSDictionary* OriginalMenuEquivalent(NSMenuItem* item) {
  NSDictionary* original =
      objc_getAssociatedObject(item, &kOriginalMenuEquivalent);
  // Respect a real native owner changing a menu item after our last update;
  // only our own last-written equivalent may be restored from the snapshot.
  if (!original ||
      ![original[@"lastKey"] isEqualToString:item.keyEquivalent] ||
      [original[@"lastModifiers"] unsignedIntegerValue] !=
          item.keyEquivalentModifierMask) {
    original = @{
      @"key" : item.keyEquivalent ?: @"",
      @"modifiers" : @(item.keyEquivalentModifierMask),
      @"lastKey" : item.keyEquivalent ?: @"",
      @"lastModifiers" : @(item.keyEquivalentModifierMask)
    };
    objc_setAssociatedObject(item, &kOriginalMenuEquivalent, original,
                             OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
  return original;
}

}  // namespace

bool IsCommandMenuItem(NSMenuItem* item) {
  return item.action == @selector(commandDispatch:) ||
         item.action == @selector(commandDispatchUsingKeyModifiers:);
}

bool HasUserKeyEquivalent(NSMenuItem* item) {
  return item && item.userKeyEquivalent.length > 0;
}

remote_cocoa::mojom::AuxMenuKeyEquivalentPtr BuiltInMenuKeyEquivalent(
    NSMenuItem* item) {
  NSDictionary* original = OriginalMenuEquivalent(item);
  return remote_cocoa::mojom::AuxMenuKeyEquivalent::New(
      base::SysNSStringToUTF16(original[@"key"]),
      [original[@"modifiers"] unsignedIntegerValue]);
}

void SetMenuKeyEquivalent(
    NSMenuItem* item,
    const remote_cocoa::mojom::AuxMenuKeyEquivalent& key_equivalent) {
  NSDictionary* original = OriginalMenuEquivalent(item);
  NSString* key = base::SysUTF16ToNSString(key_equivalent.key);
  const NSUInteger modifiers = key_equivalent.modifier_mask;
  item.keyEquivalent = key;
  item.keyEquivalentModifierMask = modifiers;
  objc_setAssociatedObject(item, &kOriginalMenuEquivalent,
                           @{
                             @"key" : original[@"key"],
                             @"modifiers" : original[@"modifiers"],
                             @"lastKey" : key,
                             @"lastModifiers" : @(modifiers)
                           },
                           OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

void UpdateMenuItemKeyEquivalent(
    NSMenuItem* item,
    remote_cocoa::mojom::NativeWidgetNSWindowHost* host) {
  if (!IsCommandMenuItem(item) || HasUserKeyEquivalent(item)) {
    return;
  }
  remote_cocoa::mojom::AuxMenuKeyEquivalentPtr key_equivalent;
  if (host->GetAuxMenuKeyEquivalent(item.tag, BuiltInMenuKeyEquivalent(item),
                                    &key_equivalent) &&
      key_equivalent) {
    SetMenuKeyEquivalent(item, *key_equivalent);
  }
}

remote_cocoa::mojom::AuxKeyboardShortcutResolutionPtr ResolveShortcutForKeyEvent(
    NSEvent* event,
    int built_in_command,
    remote_cocoa::mojom::NativeWidgetNSWindowHost* host) {
  if (event.type != NSEventTypeKeyDown) {
    return nullptr;
  }
  int flags = 0;
  if (event.modifierFlags & NSEventModifierFlagCommand) {
    flags |= ui::EF_COMMAND_DOWN;
  }
  if (event.modifierFlags & NSEventModifierFlagControl) {
    flags |= ui::EF_CONTROL_DOWN;
  }
  if (event.modifierFlags & NSEventModifierFlagOption) {
    flags |= ui::EF_ALT_DOWN;
  }
  if (event.modifierFlags & NSEventModifierFlagShift) {
    flags |= ui::EF_SHIFT_DOWN;
  }
  remote_cocoa::mojom::AuxKeyboardShortcutResolutionPtr resolution;
  if (!host->ResolveAuxKeyboardShortcut(
          ui::Accelerator(ui::KeyboardCodeFromKeyCode(event.keyCode), flags),
          built_in_command, &resolution)) {
    return nullptr;
  }
  return resolution;
}

namespace {

// Runs |command| the way upstream's dispatch does and answers as it does:
// handled only when the command ran.
ui::PerformKeyEquivalentResult RunShortcutCommand(
    int command,
    remote_cocoa::mojom::NativeWidgetNSWindowHost* host) {
  bool executed = false;
  host->ExecuteCommand(command, WindowOpenDisposition::kCurrentTab,
                       /*is_before_first_responder=*/false, &executed);
  return executed ? ui::PerformKeyEquivalentResult::kHandled
                  : ui::PerformKeyEquivalentResult::kUnhandled;
}

}  // namespace

std::optional<ui::PerformKeyEquivalentResult> PrePerformShortcutKeyEquivalent(
    NSEvent* event,
    NSWindow* window,
    int built_in_command,
    remote_cocoa::mojom::NativeWidgetNSWindowHost* host,
    bool from_user_key_equivalent) {
  if (from_user_key_equivalent) {
    return std::nullopt;
  }
  const auto shortcut =
      ResolveShortcutForKeyEvent(event, built_in_command, host);
  if (!shortcut) {
    return std::nullopt;
  }
  if (shortcut->before_page) {
    if (*shortcut->before_page != 0) {
      // A command that can't run leaves the key to the page or field. Not to
      // upstream's built-in dispatch: this chord now belongs to the setting,
      // and PostPerformShortcutKeyEquivalent keeps it from there too.
      return RunShortcutCommand(*shortcut->before_page, host);
    }
    // Give the capture input the real keyDown, bypassing AppKit
    // menu equivalents and the browser's own accelerator registrations.
    [[window firstResponder] keyDown:event];
    return ui::PerformKeyEquivalentResult::kHandled;
  }
  // When Smart Paste is active on a focused editable web form, keep Chromium's
  // built-in Paste and Match Style accelerator from firing before the page so
  // the web page gets first refusal and PostPerformShortcutKeyEquivalent runs
  // Smart Paste when the page declines it.
  if (shortcut->after_page && *shortcut->after_page == IDC_AUX_SMART_PASTE &&
      built_in_command == IDC_CONTENT_CONTEXT_PASTE_AND_MATCH_STYLE) {
    return ui::PerformKeyEquivalentResult::kUnhandled;
  }
  // A customized command must not also fire through its old main-menu or
  // hidden accelerator. Let the focused view consume that displaced key. A
  // chord that is the command's own page-first shortcut (Command+K) isn't
  // displaced: it goes to the page or field and runs in
  // PostPerformShortcutKeyEquivalent if they leave it. Handing it to keyDown
  // would let a native text field type it, with no way back to the command.
  if (shortcut->owns_built_in_command && !shortcut->after_page) {
    [[window firstResponder] keyDown:event];
    return ui::PerformKeyEquivalentResult::kHandled;
  }
  return std::nullopt;
}

std::optional<ui::PerformKeyEquivalentResult> PostPerformShortcutKeyEquivalent(
    NSEvent* event,
    bool is_redispatch,
    int built_in_command,
    remote_cocoa::mojom::NativeWidgetNSWindowHost* host,
    bool from_user_key_equivalent) {
  if (from_user_key_equivalent) {
    return std::nullopt;
  }
  const auto shortcut =
      ResolveShortcutForKeyEvent(event, built_in_command, host);
  if (!shortcut) {
    return std::nullopt;
  }
  if (shortcut->after_page) {
    // Like upstream's delayed shortcuts, Back/Forward only run when a web
    // page declined the key; a native text field keeps its caret movement.
    if ((*shortcut->after_page == IDC_BACK ||
         *shortcut->after_page == IDC_FORWARD) &&
        !is_redispatch) {
      return ui::PerformKeyEquivalentResult::kUnhandled;
    }
    return RunShortcutCommand(*shortcut->after_page, host);
  }
  // A before-page binding already had its turn and couldn't run, and the page
  // declined the key. The chord belongs to the setting, so the built-in command
  // upstream maps to it doesn't run instead, settings command or not.
  if (shortcut->before_page && *shortcut->before_page != 0) {
    return ui::PerformKeyEquivalentResult::kUnhandled;
  }
  // The settings moved this chord's built-in command elsewhere; its old
  // accelerator must not run it after the page either.
  if (shortcut->owns_built_in_command) {
    return ui::PerformKeyEquivalentResult::kHandled;
  }
  return std::nullopt;
}

}  // namespace aux
