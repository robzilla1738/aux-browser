// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#import "chrome/browser/ui/aux_window_keyboard_shortcuts.h"

#import <AppKit/AppKit.h>
#include <Carbon/Carbon.h>

#include <optional>
#include <vector>

#include "base/notreached.h"
#include "chrome/app/chrome_command_ids.h"
#include "components/remote_cocoa/common/native_widget_ns_window_host.mojom-test-utils.h"
#include "components/remote_cocoa/common/native_widget_ns_window_host.mojom.h"
#import "ui/base/cocoa/command_dispatcher.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "testing/gtest_mac.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/window_open_disposition.h"
#include "ui/events/event_constants.h"
#include "ui/events/keycodes/keyboard_codes.h"

@interface FakeUserShortcutMenuItem : NSMenuItem
@property(nonatomic, copy) NSString* fakeUserKeyEquivalent;
@property(nonatomic, assign) int keyEquivalentSetCount;
@property(nonatomic, assign) int modifierMaskSetCount;
@end

@implementation FakeUserShortcutMenuItem
@synthesize fakeUserKeyEquivalent = _fakeUserKeyEquivalent;
@synthesize keyEquivalentSetCount = _keyEquivalentSetCount;
@synthesize modifierMaskSetCount = _modifierMaskSetCount;
- (NSString*)userKeyEquivalent {
  return _fakeUserKeyEquivalent ?: @"";
}
- (void)setKeyEquivalent:(NSString*)keyEquivalent {
  ++_keyEquivalentSetCount;
  [super setKeyEquivalent:keyEquivalent];
}
- (void)setKeyEquivalentModifierMask:(NSEventModifierFlags)mask {
  ++_modifierMaskSetCount;
  [super setKeyEquivalentModifierMask:mask];
}
@end

// This executable has no browser process, like a web app's shim. The NSWindow
// side must get everything from its host: the 761 shim crashed validating its
// menu because this code looked the window's Browser up through
// g_browser_process, which the shim doesn't have.
namespace aux {
namespace {

using remote_cocoa::mojom::AuxKeyboardShortcutResolution;
using remote_cocoa::mojom::AuxKeyboardShortcutResolutionPtr;
using remote_cocoa::mojom::AuxMenuKeyEquivalent;
using remote_cocoa::mojom::AuxMenuKeyEquivalentPtr;

// Answers the two shortcut queries and runs commands; any other host call
// fails the test.
class FakeHost
    : public remote_cocoa::mojom::NativeWidgetNSWindowHostInterceptorForTesting {
 public:
  // The async overloads stay the interceptor's; only the sync calls are used.
  using remote_cocoa::mojom::NativeWidgetNSWindowHost::GetAuxMenuKeyEquivalent;
  using remote_cocoa::mojom::NativeWidgetNSWindowHost::
      ResolveAuxKeyboardShortcut;
  using remote_cocoa::mojom::NativeWidgetNSWindowHost::ExecuteCommand;

  bool GetAuxMenuKeyEquivalent(int32_t command,
                               AuxMenuKeyEquivalentPtr built_in,
                               AuxMenuKeyEquivalentPtr* out) override {
    ++menu_queries;
    asked_command = command;
    asked_built_in = std::move(built_in);
    *out = menu_answer.Clone();
    return true;
  }
  bool ResolveAuxKeyboardShortcut(
      const ui::Accelerator& accelerator,
      int32_t built_in_command,
      AuxKeyboardShortcutResolutionPtr* out) override {
    ++key_queries;
    asked_accelerator = accelerator;
    asked_command = built_in_command;
    *out = key_answer.Clone();
    return true;
  }
  bool ExecuteCommand(int32_t command,
                      WindowOpenDisposition disposition,
                      bool is_before_first_responder,
                      bool* was_executed) override {
    executed_commands.push_back(command);
    *was_executed = command_runs;
    return true;
  }

  AuxMenuKeyEquivalentPtr menu_answer;
  AuxKeyboardShortcutResolutionPtr key_answer =
      AuxKeyboardShortcutResolution::New();
  int menu_queries = 0;
  int key_queries = 0;
  int asked_command = -1;
  AuxMenuKeyEquivalentPtr asked_built_in;
  std::optional<ui::Accelerator> asked_accelerator;
  bool command_runs = true;
  std::vector<int> executed_commands;

 private:
  remote_cocoa::mojom::NativeWidgetNSWindowHost* GetForwardingInterface()
      override {
    NOTREACHED();
  }
};

NSMenuItem* CommandItem(int command, NSString* key, NSUInteger modifiers) {
  NSMenuItem* item = [[NSMenuItem alloc] initWithTitle:@"Item"
                                                action:@selector(commandDispatch:)
                                         keyEquivalent:key];
  item.keyEquivalentModifierMask = modifiers;
  item.tag = command;
  return item;
}

TEST(AuxWindowKeyboardShortcutsTest, MenuItemShowsTheHostsKeyEquivalent) {
  FakeHost host;
  NSMenuItem* item = CommandItem(33000, @"s", NSEventModifierFlagCommand);
  host.menu_answer = AuxMenuKeyEquivalent::New(
      u"r", NSEventModifierFlagCommand | NSEventModifierFlagShift);

  UpdateMenuItemKeyEquivalent(item, &host);

  EXPECT_EQ(1, host.menu_queries);
  EXPECT_EQ(33000, host.asked_command);
  EXPECT_EQ(u"s", host.asked_built_in->key);
  EXPECT_EQ(NSEventModifierFlagCommand, host.asked_built_in->modifier_mask);
  EXPECT_NSEQ(@"r", item.keyEquivalent);
  EXPECT_EQ(NSEventModifierFlagCommand | NSEventModifierFlagShift,
            item.keyEquivalentModifierMask);

  // The next validation still offers the equivalent the item was built with,
  // so a reset setting restores it.
  host.menu_answer = AuxMenuKeyEquivalent::New(u"s", NSEventModifierFlagCommand);
  UpdateMenuItemKeyEquivalent(item, &host);
  EXPECT_EQ(u"s", host.asked_built_in->key);
  EXPECT_NSEQ(@"s", item.keyEquivalent);
  EXPECT_EQ(NSEventModifierFlagCommand, item.keyEquivalentModifierMask);
}

TEST(AuxWindowKeyboardShortcutsTest, MenuItemKeptWhenTheWindowHasNoSettings) {
  FakeHost host;
  NSMenuItem* item = CommandItem(33000, @"s", NSEventModifierFlagCommand);

  UpdateMenuItemKeyEquivalent(item, &host);

  EXPECT_EQ(1, host.menu_queries);
  EXPECT_NSEQ(@"s", item.keyEquivalent);
  EXPECT_EQ(NSEventModifierFlagCommand, item.keyEquivalentModifierMask);
}

TEST(AuxWindowKeyboardShortcutsTest, NonCommandMenuItemIsNotAsked) {
  FakeHost host;
  NSMenuItem* item = [[NSMenuItem alloc] initWithTitle:@"Close"
                                                action:@selector(performClose:)
                                         keyEquivalent:@"w"];
  UpdateMenuItemKeyEquivalent(item, &host);
  EXPECT_EQ(0, host.menu_queries);
  EXPECT_NSEQ(@"w", item.keyEquivalent);
}

NSEvent* KeyEvent(NSEventType type, NSEventModifierFlags modifiers) {
  return [NSEvent keyEventWithType:type
                          location:NSZeroPoint
                     modifierFlags:modifiers
                         timestamp:0
                      windowNumber:0
                           context:nil
                        characters:@"k"
       charactersIgnoringModifiers:@"k"
                         isARepeat:NO
                           keyCode:kVK_ANSI_K];
}

TEST(AuxWindowKeyboardShortcutsTest, KeyDownIsResolvedByTheHost) {
  FakeHost host;
  host.key_answer->before_page = 0;
  host.key_answer->after_page = 33001;
  host.key_answer->owns_built_in_command = true;

  const auto resolution = ResolveShortcutForKeyEvent(
      KeyEvent(NSEventTypeKeyDown,
               NSEventModifierFlagCommand | NSEventModifierFlagShift),
      33002, &host);

  ASSERT_TRUE(resolution);
  EXPECT_EQ(1, host.key_queries);
  EXPECT_EQ(33002, host.asked_command);
  EXPECT_EQ(ui::Accelerator(ui::VKEY_K, ui::EF_COMMAND_DOWN | ui::EF_SHIFT_DOWN),
            *host.asked_accelerator);
  EXPECT_EQ(0, resolution->before_page);
  EXPECT_EQ(33001, resolution->after_page);
  EXPECT_TRUE(resolution->owns_built_in_command);
}

TEST(AuxWindowKeyboardShortcutsTest, OtherKeyEventsAreNotResolved) {
  FakeHost host;
  EXPECT_FALSE(ResolveShortcutForKeyEvent(
      KeyEvent(NSEventTypeKeyUp, NSEventModifierFlagCommand), 33002, &host));
  EXPECT_EQ(0, host.key_queries);
}

// A command bound to run before the page answers as upstream's dispatch does:
// the key is handled only when the command ran. Before the fix a binding whose
// command couldn't run (Print with no page, a disabled tool) still swallowed
// the key, so a web app never saw it.
TEST(AuxWindowKeyboardShortcutsTest, BeforePageKeyIsHandledOnlyWhenItRan) {
  FakeHost host;
  host.key_answer->before_page = 33001;
  NSEvent* key = KeyEvent(NSEventTypeKeyDown, NSEventModifierFlagCommand);

  EXPECT_EQ(ui::PerformKeyEquivalentResult::kHandled,
            PrePerformShortcutKeyEquivalent(key, nil, 33002, &host));
  host.command_runs = false;
  EXPECT_EQ(ui::PerformKeyEquivalentResult::kUnhandled,
            PrePerformShortcutKeyEquivalent(key, nil, 33002, &host));
  EXPECT_EQ((std::vector<int>{33001, 33001}), host.executed_commands);
}

// A before-page binding that couldn't run keeps its chord from the built-in
// command upstream maps to it once the page declines the key, even when that
// built-in isn't one the settings own.
TEST(AuxWindowKeyboardShortcutsTest, UnrunBeforePageKeyDoesNotFallToBuiltIn) {
  FakeHost host;
  host.key_answer->before_page = 33001;
  host.key_answer->owns_built_in_command = false;
  host.command_runs = false;
  NSEvent* key = KeyEvent(NSEventTypeKeyDown, NSEventModifierFlagCommand);

  EXPECT_EQ(ui::PerformKeyEquivalentResult::kUnhandled,
            PrePerformShortcutKeyEquivalent(key, nil, 33002, &host));
  EXPECT_EQ(ui::PerformKeyEquivalentResult::kUnhandled,
            PostPerformShortcutKeyEquivalent(key, /*is_redispatch=*/false,
                                             33002, &host));
  EXPECT_EQ((std::vector<int>{33001}), host.executed_commands);
}

TEST(AuxWindowKeyboardShortcutsTest, AfterPageKeyIsHandledOnlyWhenItRan) {
  FakeHost host;
  // Any command but Back and Forward, which wait for a page to decline first.
  host.key_answer->after_page = IDC_NEW_TAB;
  NSEvent* key = KeyEvent(NSEventTypeKeyDown, NSEventModifierFlagCommand);

  // A page-first binding leaves the key to the page before it.
  EXPECT_FALSE(PrePerformShortcutKeyEquivalent(key, nil, 33002, &host));
  EXPECT_EQ(ui::PerformKeyEquivalentResult::kHandled,
            PostPerformShortcutKeyEquivalent(key, /*is_redispatch=*/false,
                                             33002, &host));
  host.command_runs = false;
  EXPECT_EQ(ui::PerformKeyEquivalentResult::kUnhandled,
            PostPerformShortcutKeyEquivalent(key, /*is_redispatch=*/false,
                                             33002, &host));
  EXPECT_EQ((std::vector<int>{IDC_NEW_TAB, IDC_NEW_TAB}),
            host.executed_commands);
}

TEST(AuxWindowKeyboardShortcutsTest, BackRunsOnlyWhenAPageDeclinedTheKey) {
  FakeHost host;
  host.key_answer->after_page = IDC_BACK;
  NSEvent* key = KeyEvent(NSEventTypeKeyDown, NSEventModifierFlagCommand);

  EXPECT_EQ(ui::PerformKeyEquivalentResult::kUnhandled,
            PostPerformShortcutKeyEquivalent(key, /*is_redispatch=*/false,
                                             IDC_BACK, &host));
  EXPECT_TRUE(host.executed_commands.empty());
  EXPECT_EQ(ui::PerformKeyEquivalentResult::kHandled,
            PostPerformShortcutKeyEquivalent(key, /*is_redispatch=*/true,
                                             IDC_BACK, &host));
  EXPECT_EQ((std::vector<int>{IDC_BACK}), host.executed_commands);
}

TEST(AuxWindowKeyboardShortcutsTest, KeysTheSettingsDontDecideGoUpstream) {
  FakeHost host;
  NSEvent* key = KeyEvent(NSEventTypeKeyDown, NSEventModifierFlagCommand);
  EXPECT_FALSE(PrePerformShortcutKeyEquivalent(key, nil, 33002, &host));
  EXPECT_FALSE(PostPerformShortcutKeyEquivalent(key, /*is_redispatch=*/false,
                                                33002, &host));
  EXPECT_TRUE(host.executed_commands.empty());
}

TEST(AuxWindowKeyboardShortcutsTest,
     SmartCopyMenuItemStillRunsPageFirstAndFallsBackWhenDeclined) {
  FakeHost host;
  host.key_answer->after_page = IDC_AUX_SMART_COPY;
  host.key_answer->owns_built_in_command = true;
  NSEvent* key = [NSEvent
                 keyEventWithType:NSEventTypeKeyDown
                         location:NSZeroPoint
                    modifierFlags:NSEventModifierFlagCommand |
                                  NSEventModifierFlagShift
                        timestamp:0
                     windowNumber:0
                          context:nil
                       characters:@"C"
      charactersIgnoringModifiers:@"C"
                        isARepeat:NO
                          keyCode:kVK_ANSI_C];

  EXPECT_FALSE(
      PrePerformShortcutKeyEquivalent(key, nil, IDC_AUX_SMART_COPY, &host));
  EXPECT_EQ(
      ui::Accelerator(ui::VKEY_C, ui::EF_COMMAND_DOWN | ui::EF_SHIFT_DOWN),
      *host.asked_accelerator);
  EXPECT_EQ(ui::PerformKeyEquivalentResult::kHandled,
            PostPerformShortcutKeyEquivalent(key, /*is_redispatch=*/true,
                                             IDC_AUX_SMART_COPY, &host));
  EXPECT_EQ(ui::PerformKeyEquivalentResult::kHandled,
            PostPerformShortcutKeyEquivalent(key, /*is_redispatch=*/false,
                                             IDC_AUX_SMART_COPY, &host));
  EXPECT_EQ((std::vector<int>{IDC_AUX_SMART_COPY, IDC_AUX_SMART_COPY}),
            host.executed_commands);
}

TEST(AuxWindowKeyboardShortcutsTest,
     SmartPasteYieldsBuiltInPasteAndMatchStylePrePageAndRunsPostPage) {
  FakeHost host;
  host.key_answer->after_page = IDC_AUX_SMART_PASTE;
  NSEvent* key = [NSEvent
                 keyEventWithType:NSEventTypeKeyDown
                         location:NSZeroPoint
                    modifierFlags:NSEventModifierFlagCommand |
                                  NSEventModifierFlagShift
                        timestamp:0
                     windowNumber:0
                          context:nil
                       characters:@"V"
      charactersIgnoringModifiers:@"V"
                        isARepeat:NO
                          keyCode:kVK_ANSI_V];

  // Pre-page must return kUnhandled (not nullopt) so Paste and Match Style
  // does not preempt Smart Paste before the web page sees the key.
  EXPECT_EQ(ui::PerformKeyEquivalentResult::kUnhandled,
            PrePerformShortcutKeyEquivalent(
                key, nil, IDC_CONTENT_CONTEXT_PASTE_AND_MATCH_STYLE, &host));
  // Post-page executes Smart Paste once the web page declines the key.
  EXPECT_EQ(ui::PerformKeyEquivalentResult::kHandled,
            PostPerformShortcutKeyEquivalent(
                key, /*is_redispatch=*/true,
                IDC_CONTENT_CONTEXT_PASTE_AND_MATCH_STYLE, &host));
  EXPECT_EQ((std::vector<int>{IDC_AUX_SMART_PASTE}), host.executed_commands);

  // When not on a web form (e.g. extension composer / omnibox), the host
  // returns no Smart Paste binding and built-in dispatch proceeds untouched.
  host.executed_commands.clear();
  host.key_answer->after_page.reset();
  EXPECT_FALSE(PrePerformShortcutKeyEquivalent(
      key, nil, IDC_CONTENT_CONTEXT_PASTE_AND_MATCH_STYLE, &host));
  EXPECT_FALSE(PostPerformShortcutKeyEquivalent(
      key, /*is_redispatch=*/true,
      IDC_CONTENT_CONTEXT_PASTE_AND_MATCH_STYLE, &host));
  EXPECT_TRUE(host.executed_commands.empty());
}

TEST(AuxWindowKeyboardShortcutsTest,
     UserKeyEquivalentIsDetectedAndPreserved) {
  FakeHost host;
  host.menu_answer = AuxMenuKeyEquivalent::New(u"r", NSEventModifierFlagCommand);

  FakeUserShortcutMenuItem* item =
      [[FakeUserShortcutMenuItem alloc] initWithTitle:@"Reload This Page"
                                               action:@selector(commandDispatch:)
                                        keyEquivalent:@"r"];
  item.keyEquivalentModifierMask =
      NSEventModifierFlagCommand | NSEventModifierFlagOption;
  item.tag = IDC_RELOAD;
  item.fakeUserKeyEquivalent = @"r";
  item.keyEquivalentSetCount = 0;
  item.modifierMaskSetCount = 0;

  EXPECT_TRUE(HasUserKeyEquivalent(item));
  UpdateMenuItemKeyEquivalent(item, &host);

  EXPECT_EQ(0, host.menu_queries);
  EXPECT_EQ(0, item.keyEquivalentSetCount);
  EXPECT_EQ(0, item.modifierMaskSetCount);

  // Without a userKeyEquivalent, Aux updates the menu item as usual.
  item.fakeUserKeyEquivalent = @"";
  EXPECT_FALSE(HasUserKeyEquivalent(item));
  UpdateMenuItemKeyEquivalent(item, &host);
  EXPECT_EQ(1, host.menu_queries);
  EXPECT_EQ(1, item.keyEquivalentSetCount);
  EXPECT_EQ(1, item.modifierMaskSetCount);
  EXPECT_NSEQ(@"r", item.keyEquivalent);
  EXPECT_EQ(NSEventModifierFlagCommand, item.keyEquivalentModifierMask);
}

TEST(AuxWindowKeyboardShortcutsTest,
     UserKeyEquivalentBypassesAuxShortcutDispatch) {
  FakeHost host;
  host.key_answer->before_page = IDC_TOGGLE_VERTICAL_TABS_COLLAPSE;
  host.key_answer->after_page = IDC_RELOAD;
  host.key_answer->owns_built_in_command = true;
  NSEvent* key = KeyEvent(NSEventTypeKeyDown,
                          NSEventModifierFlagCommand | NSEventModifierFlagOption);

  EXPECT_FALSE(PrePerformShortcutKeyEquivalent(
      key, nil, IDC_RELOAD, &host, /*from_user_key_equivalent=*/true));
  EXPECT_FALSE(PostPerformShortcutKeyEquivalent(
      key, /*is_redispatch=*/false, IDC_RELOAD, &host,
      /*from_user_key_equivalent=*/true));
  EXPECT_EQ(0, host.key_queries);
  EXPECT_TRUE(host.executed_commands.empty());
}

}  // namespace
}  // namespace aux
