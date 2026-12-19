// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_menu_bar.h"

#import <AppKit/AppKit.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <map>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/i18n/number_formatting.h"
#include "base/location.h"
#include "base/no_destructor.h"
#include "base/strings/string_util.h"
#include "base/notreached.h"
#include "base/strings/sys_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/ui/views/frame/aux_chat_row.h"
#include "components/prefs/pref_service.h"
#include "chrome/grit/aux_library_strings.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util_mac.h"

namespace {
#include "chrome/browser/ui/views/frame/aux_menu_bar_icons.inc"

constexpr CGFloat kMenuWidth = 320;
// Where a standard menu item's title starts, so rows line up with the headers.
constexpr CGFloat kTextInset = 22;
constexpr CGFloat kDot = 6;
constexpr CGFloat kButtonGap = 6;
// The most lines of an approval's command shown at once; a longer one scrolls.
constexpr CGFloat kCommandLines = 12;

// The arch mark as a template image, so the menu bar tints it.
NSImage* ArchMarkImage() {
  NSImage* image = [NSImage imageWithSize:NSMakeSize(18, 18)
                                  flipped:YES
                           drawingHandler:^BOOL(NSRect) {
    const CGFloat scale = 16 / std::max(kArchMarkWidth, kArchMarkHeight);
    const CGFloat dx = (18 - kArchMarkWidth * scale) / 2 - kArchMarkLeft * scale;
    const CGFloat dy = (18 - kArchMarkHeight * scale) / 2 - kArchMarkTop * scale;
    auto at = [&](float x, float y) { return NSMakePoint(dx + x * scale, dy + y * scale); };
    NSBezierPath* path = [NSBezierPath bezierPath];
    for (const auto& element : kArchMark) {
      const auto& p = element.points;
      switch (element.segment) {
        case ArchSegment::kMoveTo: [path moveToPoint:at(p[0], p[1])]; break;
        case ArchSegment::kLineTo: [path lineToPoint:at(p[0], p[1])]; break;
        case ArchSegment::kCurveTo:
          [path curveToPoint:at(p[4], p[5])
               controlPoint1:at(p[0], p[1])
               controlPoint2:at(p[2], p[3])];
          break;
        case ArchSegment::kClose: [path closePath]; break;
      }
    }
    [NSColor.blackColor setFill];
    [path fill];
    return YES;
  }];
  [image setTemplate:YES];
  image.accessibilityDescription = l10n_util::GetNSString(IDS_AUX_MENU_BAR_ITEM_NAME);
  return image;
}

// Red only for Failed; Approval and Question in the attention green; the rest ink.
NSColor* DotColor(const aux::ChatInbox& inbox) {
  switch (inbox.status) {
    case aux::InboxStatus::kApproval:
    case aux::InboxStatus::kQuestion: return NSColor.systemGreenColor;
    case aux::InboxStatus::kFailed: return NSColor.systemRedColor;
    case aux::InboxStatus::kWorking:
    case aux::InboxStatus::kPlan:
    case aux::InboxStatus::kDone: return NSColor.secondaryLabelColor;
  }
  return NSColor.secondaryLabelColor;
}

// A section's heading, the system's own. Aux runs on macOS 15 or later
// (LSMinimumSystemVersion); the check is only for the compiler, whose
// deployment target is still Chromium's 13.0.
NSMenuItem* SectionHeader(int title) {
  if (@available(macOS 14, *))
    return [NSMenuItem sectionHeaderWithTitle:l10n_util::GetNSString(title)];
  NOTREACHED();
}

NSTextField* RowLabel(CGFloat size, NSFontWeight weight) {
  NSTextField* label = [NSTextField labelWithString:@""];
  label.font = [NSFont systemFontOfSize:size weight:weight];
  label.lineBreakMode = NSLineBreakByTruncatingTail;
  label.maximumNumberOfLines = 1;
  return label;
}
}  // namespace

// One chat in the menu: its dot, title, a line with its Project and status
// (the status's time in tabular digits, ticking while the menu is open), what
// it waits for, and the popover's actions. A click elsewhere in it opens the chat.
// An approval answered here shows the whole command it would run, wrapped, above
// its Approve and Deny, so nothing runs that wasn't on screen first.
@interface AuxMenuBarRowView : NSView
- (instancetype)initWithRow:(const aux::MenuBarRow&)row
                    account:(int)account
                      width:(CGFloat)width;
// Recounts the status's time.
- (void)tick;
// The same ask, newer: its title and status change in place.
- (void)updateRow:(const aux::MenuBarRow&)row;
// The chat no longer asks this here: the row stays where it is, dimmed, and
// answers nothing, so no other chat's row takes its place under the pointer.
- (void)withdraw;
- (const aux::MenuBarRow&)row;
- (int)account;
@end

@implementation AuxMenuBarRowView {
  aux::MenuBarRow _row;
  int _account;
  BOOL _withdrawn;
  NSTextField* _title;
  NSTextField* _context;
  NSTextField* _detail;
  // An inline approval's command, whole: wrapped, scrolling past kCommandLines.
  NSScrollView* _command;
  NSTextView* _commandText;
  NSArray<NSButton*>* _buttons;
}

- (instancetype)initWithRow:(const aux::MenuBarRow&)row
                    account:(int)account
                      width:(CGFloat)width {
  self = [super initWithFrame:NSMakeRect(0, 0, width, 40)];
  if (!self) return nil;
  _row = row;
  _account = account;
  NSMutableArray<NSButton*>* buttons = [NSMutableArray array];
  bool approves = false;
  if (row.chat.popover) {
    const auto& popover = *row.chat.popover;
    // Approve and Deny answer in the row; Answer and Review need the chat.
    for (const auto& action : popover.actions) {
      const bool inline_action = popover.kind == "permission-approval" &&
                                 (action.id == "approve" || action.id == "deny");
      const bool opens = action.id == "answer" || action.id == "review";
      if (!inline_action && !opens) continue;
      approves |= inline_action;
      NSButton* button = [NSButton buttonWithTitle:base::SysUTF16ToNSString(action.label)
                                            target:self
                                            action:@selector(actionPressed:)];
      button.controlSize = NSControlSizeSmall;
      button.bezelStyle = NSBezelStylePush;
      button.font = [NSFont systemFontOfSize:NSFont.smallSystemFontSize];
      button.identifier = base::SysUTF8ToNSString(action.id);
      [button sizeToFit];
      [buttons addObject:button];
    }
  }
  _buttons = buttons;
  const CGFloat full_width = width - kTextInset - 12;
  // An approval's buttons go under its command; others sit beside the text.
  CGFloat right = width - 12;
  if (!approves) {
    for (NSButton* button in _buttons) right -= button.frame.size.width + kButtonGap;
  }
  const CGFloat text_width = approves ? full_width : right - kTextInset - 4;
  _title = RowLabel(13, NSFontWeightMedium);
  _title.stringValue = base::SysUTF16ToNSString(row.chat.title);
  _title.frame = NSMakeRect(kTextInset, 4, text_width, 17);
  [self addSubview:_title];
  // The status's digits keep their width as it counts.
  _context = RowLabel(11, NSFontWeightRegular);
  _context.font = [NSFont monospacedDigitSystemFontOfSize:11 weight:NSFontWeightRegular];
  _context.frame = NSMakeRect(kTextInset, 21, text_width, 14);
  [self addSubview:_context];
  NSString* detail = base::SysUTF16ToNSString(row.chat.detail);
  CGFloat bottom = 36;
  if (approves && detail.length) {
    [self addCommand:detail frame:NSMakeRect(kTextInset, 38, full_width, 0)];
    bottom = NSMaxY(_command.frame) + 6;
  } else if (detail.length) {
    _detail = RowLabel(11, NSFontWeightRegular);
    _detail.stringValue = detail;
    _detail.toolTip = detail;
    _detail.frame = NSMakeRect(kTextInset, 36, text_width, 14);
    [self addSubview:_detail];
    bottom = 50;
  }
  CGFloat height = std::max<CGFloat>(40, bottom + 4);
  if (approves) {
    CGFloat button_height = 0;
    for (NSButton* button in _buttons) button_height = std::max(button_height, button.frame.size.height);
    height = bottom + button_height + 8;
  }
  [self setFrameSize:NSMakeSize(width, height)];
  // Right to left from the row's edge: beside the text, or under the command.
  right = width - 12;
  for (NSButton* button in _buttons.reverseObjectEnumerator) {
    const NSSize size = button.frame.size;
    right -= size.width;
    button.frame = NSMakeRect(right, approves ? bottom : 9, size.width, size.height);
    [self addSubview:button];
    right -= kButtonGap;
  }
  [self tick];
  return self;
}

// The command in a monospaced, selectable block as tall as it is, up to
// kCommandLines; a longer one scrolls in place, every line of it reachable.
- (void)addCommand:(NSString*)command frame:(NSRect)frame {
  NSFont* font = [NSFont monospacedSystemFontOfSize:11 weight:NSFontWeightRegular];
  _commandText = [[NSTextView alloc] initWithFrame:NSMakeRect(0, 0, frame.size.width, 0)];
  _commandText.editable = NO;
  _commandText.selectable = YES;
  _commandText.drawsBackground = NO;
  _commandText.font = font;
  _commandText.textColor = NSColor.labelColor;
  _commandText.textContainerInset = NSMakeSize(4, 4);
  _commandText.verticallyResizable = YES;
  _commandText.horizontallyResizable = NO;
  _commandText.autoresizingMask = NSViewWidthSizable;
  _commandText.textContainer.widthTracksTextView = YES;
  _commandText.string = command;
  NSLayoutManager* layout = _commandText.layoutManager;
  [layout ensureLayoutForTextContainer:_commandText.textContainer];
  const CGFloat insets = 2 * _commandText.textContainerInset.height;
  const CGFloat full = std::ceil([layout usedRectForTextContainer:_commandText.textContainer].size.height) + insets;
  const CGFloat most = std::ceil([layout defaultLineHeightForFont:font] * kCommandLines) + insets;
  [_commandText setFrameSize:NSMakeSize(frame.size.width, full)];
  _command = [[NSScrollView alloc] initWithFrame:NSMakeRect(frame.origin.x, frame.origin.y,
                                                            frame.size.width, std::min(full, most))];
  _command.drawsBackground = NO;
  _command.borderType = NSNoBorder;
  _command.scrollerStyle = NSScrollerStyleOverlay;
  _command.hasVerticalScroller = full > most;
  _command.autohidesScrollers = NO;
  _command.documentView = _commandText;
  [self addSubview:_command];
}

- (BOOL)isFlipped {
  return YES;
}

- (const aux::MenuBarRow&)row {
  return _row;
}

- (int)account {
  return _account;
}

- (void)tick {
  std::vector<std::u16string> parts;
  if (!_row.project.empty()) parts.push_back(_row.project);
  std::u16string status = aux::InboxStatusLabel(_row.inbox);
  if (const auto elapsed = aux::InboxElapsedLabel(_row.inbox); !elapsed.empty())
    status += u" " + elapsed;
  parts.push_back(std::move(status));
  _context.stringValue = base::SysUTF16ToNSString(base::JoinString(parts, u" · "));
  // What it waits for in full, the command an approval would run included.
  self.accessibilityLabel =
      _row.chat.detail.empty()
          ? [NSString stringWithFormat:@"%@, %@", _title.stringValue, _context.stringValue]
          : [NSString stringWithFormat:@"%@, %@, %@", _title.stringValue, _context.stringValue,
                                       base::SysUTF16ToNSString(_row.chat.detail)];
}

- (void)updateRow:(const aux::MenuBarRow&)row {
  _row = row;
  _title.stringValue = base::SysUTF16ToNSString(row.chat.title);
  [self tick];
}

- (void)withdraw {
  if (_withdrawn) return;
  _withdrawn = YES;
  for (NSButton* button in _buttons) button.enabled = NO;
  self.alphaValue = 0.45;
  self.enclosingMenuItem.enabled = NO;
  [self setNeedsDisplay:YES];
}

- (BOOL)isAccessibilityElement {
  return YES;
}

- (NSAccessibilityRole)accessibilityRole {
  return NSAccessibilityMenuItemRole;
}

- (BOOL)isAccessibilityEnabled {
  return !_withdrawn;
}

- (void)drawRect:(NSRect)dirtyRect {
  const bool highlighted = self.enclosingMenuItem.highlighted && !_withdrawn;
  if (highlighted) {
    [NSColor.selectedContentBackgroundColor setFill];
    [[NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, 5, 0)
                                     xRadius:4
                                     yRadius:4] fill];
  }
  NSColor* on_selection = NSColor.alternateSelectedControlTextColor;
  _title.textColor = highlighted ? on_selection : NSColor.labelColor;
  _context.textColor = highlighted ? on_selection : NSColor.secondaryLabelColor;
  _detail.textColor = highlighted ? on_selection : NSColor.tertiaryLabelColor;
  if (_command) {
    _commandText.textColor = highlighted ? on_selection : NSColor.labelColor;
    [(highlighted ? [on_selection colorWithAlphaComponent:0.16]
                  : [NSColor.labelColor colorWithAlphaComponent:0.06]) setFill];
    [[NSBezierPath bezierPathWithRoundedRect:_command.frame xRadius:5 yRadius:5] fill];
  }
  [(highlighted ? on_selection : DotColor(_row.inbox)) setFill];
  [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect((kTextInset - kDot) / 2, 4 + (17 - kDot) / 2,
                                                     kDot, kDot)] fill];
}

- (void)mouseUp:(NSEvent*)event {
  if (!_withdrawn) [self openChat];
}

- (void)openChat {
  [self.enclosingMenuItem.menu cancelTracking];
  aux::AuxMenuBarItem::Get().Open(_account, _row.chat.id);
}

- (void)actionPressed:(NSButton*)sender {
  if (_withdrawn) return;
  const std::string action = base::SysNSStringToUTF8(sender.identifier);
  if (action == "answer" || action == "review") {
    [self openChat];
    return;
  }
  // The menu stays open; the row is withdrawn once the chat goes on.
  for (NSButton* button in _buttons) button.enabled = NO;
  aux::AuxMenuBarItem::Get().Resolve(_account, _row.chat.id, _row.chat.popover->id, action);
}
@end

// The menu's delegate: it fills the menu as it opens and says when it closes.
@interface AuxMenuBarMenuDelegate : NSObject <NSMenuDelegate>
@end

@implementation AuxMenuBarMenuDelegate
- (void)menuWillOpen:(NSMenu*)menu {
  aux::AuxMenuBarItem::Get().MenuOpened();
}

- (void)menuDidClose:(NSMenu*)menu {
  aux::AuxMenuBarItem::Get().MenuClosed();
}

// Return on a highlighted row opens its chat.
- (void)openRow:(NSMenuItem*)item {
  [(AuxMenuBarRowView*)item.view openChat];
}

- (void)openRecent:(NSMenuItem*)item {
  aux::AuxMenuBarItem::Get().Open(static_cast<int>(item.tag),
                                 base::SysNSStringToUTF8(item.representedObject));
}

- (void)contextCommand:(NSMenuItem*)item {
  aux::AuxMenuBarItem::Get().ContextCommand(
      static_cast<int>(item.tag), base::SysNSStringToUTF8(item.representedObject));
}

// A helper owns these commands, including the history confirmation and
// permission sheet. An item's title (possibly an app name) is never an action.
- (NSMenu*)contextMenu:(NSArray*)rows account:(int)account {
  NSMenu* menu = [[NSMenu alloc] init];
  menu.autoenablesItems = NO;
  for (NSDictionary* row in rows) {
    if (![row isKindOfClass:NSDictionary.class]) continue;
    if ([row[@"separator"] isEqual:@YES]) {
      [menu addItem:NSMenuItem.separatorItem];
      continue;
    }
    NSString* title = row[@"title"];
    if (![title isKindOfClass:NSString.class]) continue;
    NSMenuItem* item = [[NSMenuItem alloc] initWithTitle:title
                                                   action:nil keyEquivalent:@""];
    item.state = [row[@"checked"] isEqual:@YES] ? NSControlStateValueOn
                                               : NSControlStateValueOff;
    if ([row[@"children"] isKindOfClass:NSArray.class]) {
      item.submenu = [self contextMenu:row[@"children"] account:account];
    } else if ([row[@"command"] isKindOfClass:NSString.class]) {
      item.tag = account;
      item.representedObject = row[@"command"];
      item.target = self;
      item.action = @selector(contextCommand:);
    } else {
      item.enabled = NO;
    }
    [menu addItem:item];
  }
  return menu;
}

- (void)hide:(NSMenuItem*)item {
  aux::AuxMenuBarItem::Get().Hide();
}
@end

namespace aux {
struct AuxMenuBarItem::Mac {
  NSStatusItem* __strong item = nil;
  NSMenu* __strong menu = nil;
  AuxMenuBarMenuDelegate* __strong delegate = nil;
  NSMutableArray<AuxMenuBarRowView*>* __strong rows = nil;
  NSTimer* __strong tick = nil;
};

AuxMenuBarItem::AuxMenuBarItem() : mac_(std::make_unique<Mac>()) {}
AuxMenuBarItem::~AuxMenuBarItem() = default;

AuxMenuBarItem& AuxMenuBarItem::Get() {
  static base::NoDestructor<AuxMenuBarItem> item;
  return *item;
}

void AuxMenuBarItem::Report(const void* reporter, int account, MenuBarFeed feed, Actions actions) {
  entries_[reporter] = {account, std::move(feed), std::move(actions)};
  Publish();
}

void AuxMenuBarItem::Withdraw(const void* reporter) {
  if (entries_.erase(reporter)) Publish();
}

const AuxMenuBarItem::Entry* AuxMenuBarItem::EntryFor(int account) const {
  const Entry* any = nullptr;
  for (const auto& [reporter, entry] : entries_) {
    if (entry.account != account) continue;
    if (entry.actions.frontmost.Run()) return &entry;
    if (!any) any = &entry;
  }
  return any;
}

void AuxMenuBarItem::RefreshAll() {
  // A refresh may report back at once; run them from a copy.
  std::vector<base::RepeatingClosure> refreshes;
  for (const auto& [reporter, entry] : entries_) refreshes.push_back(entry.actions.refresh);
  for (auto& refresh : refreshes) refresh.Run();
}

void AuxMenuBarItem::MenuOpened() {
  menu_open_ = true;
  ticks_ = 0;
  RefreshAll();
  [mac_->tick invalidate];
  // An open menu runs the run loop in NSEventTrackingRunLoopMode, one of the
  // common modes; a timer in the default mode alone would wait for it to close.
  mac_->tick = [NSTimer timerWithTimeInterval:1
                                      repeats:YES
                                        block:^(NSTimer*) {
                                          AuxMenuBarItem::Get().Tick();
                                        }];
  mac_->tick.tolerance = 0.1;
  [NSRunLoop.currentRunLoop addTimer:mac_->tick forMode:NSRunLoopCommonModes];
}

void AuxMenuBarItem::MenuClosed() {
  menu_open_ = false;
  StopTicking();
  // What changed while it was open takes its place now, after AppKit has
  // finished with the closing menu and the item chosen in it.
  if (std::exchange(rebuild_on_close_, false)) {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&AuxMenuBarItem::Publish, base::Unretained(this)));
  }
}

void AuxMenuBarItem::StopTicking() {
  [mac_->tick invalidate];
  mac_->tick = nil;
}

void AuxMenuBarItem::Tick() {
  for (AuxMenuBarRowView* row in mac_->rows) [row tick];
  if (++ticks_ % 2 == 0) RefreshAll();
}

void AuxMenuBarItem::Hide() {
  if (auto* local_state = g_browser_process->local_state())
    local_state->SetBoolean(kMenuBarItemPref, false);
}

void AuxMenuBarItem::ContextCommand(int account, const std::string& command) {
  const Entry* entry = EntryFor(account);
  if (!entry) return;
  auto run = entry->actions.context_command;
  run.Run(command);
}

void AuxMenuBarItem::Open(int account, const std::string& id) {
  const Entry* entry = EntryFor(account);
  if (!entry) return;
  auto open = entry->actions.open;
  // macOS 14's cooperative activation; Aux runs on 15 or later.
  if (@available(macOS 14, *)) [NSApp activate];
  open.Run(id);
}

void AuxMenuBarItem::Resolve(int account, const std::string& id, const std::string& popover,
                             const std::string& action) {
  const Entry* entry = EntryFor(account);
  if (!entry) return;
  auto resolve = entry->actions.resolve;
  resolve.Run(id, popover, action);
}

void AuxMenuBarItem::Publish() {
  if (entries_.empty()) {
    // The last window gone, the account signed out, or the item turned off.
    if (mac_->item) {
      if (mac_->menu) [mac_->menu cancelTracking];
      [NSStatusBar.systemStatusBar removeStatusItem:mac_->item];
    }
    menu_open_ = rebuild_on_close_ = false;
    StopTicking();
    *mac_ = Mac();
    return;
  }
  if (!mac_->item) {
    mac_->item = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    mac_->item.autosaveName = @"AuxMenuBarItem";
    mac_->item.button.image = ArchMarkImage();
    mac_->item.button.imageHugsTitle = YES;
    mac_->delegate = [[AuxMenuBarMenuDelegate alloc] init];
    mac_->menu = [[NSMenu alloc] init];
    mac_->menu.delegate = mac_->delegate;
    mac_->menu.autoenablesItems = NO;
    mac_->menu.minimumWidth = kMenuWidth;
    mac_->item.menu = mac_->menu;
  }
  // Each account once, from the newest of its windows' feeds.
  std::map<int, const MenuBarFeed*> feeds;
  for (const auto& [reporter, entry] : entries_) {
    const MenuBarFeed*& feed = feeds[entry.account];
    if (!feed || entry.feed.revision > feed->revision) feed = &entry.feed;
  }
  int badge = 0;
  for (const auto& [account, feed] : feeds) badge += feed->badge;
  NSStatusBarButton* button = mac_->item.button;
  button.title = badge ? base::SysUTF16ToNSString(base::FormatNumber(badge)) : @"";
  button.font = [NSFont monospacedDigitSystemFontOfSize:NSFont.systemFontSize
                                                 weight:NSFontWeightMedium];
  button.imagePosition = badge ? NSImageLeading : NSImageOnly;
  button.toolTip = l10n_util::GetNSString(IDS_AUX_MENU_BAR_ITEM_NAME);
  button.accessibilityLabel =
      badge ? l10n_util::GetNSStringF(IDS_AUX_MENU_BAR_ITEM_NEEDS_YOU,
                                      base::FormatNumber(badge))
            : l10n_util::GetNSString(IDS_AUX_MENU_BAR_ITEM_NAME);

  if (menu_open_ && mac_->rows) {
    UpdateOpenMenu(feeds);
    return;
  }
  NSMenu* menu = mac_->menu;
  [menu removeAllItems];
  mac_->rows = [NSMutableArray array];
  auto section = [&](int title, std::vector<MenuBarRow> MenuBarFeed::*list) {
    bool any = false;
    for (const auto& [account, feed] : feeds) {
      for (const auto& row : feed->*list) {
        if (!any) [menu addItem:SectionHeader(title)];
        any = true;
        AuxMenuBarRowView* view =
            [[AuxMenuBarRowView alloc] initWithRow:row
                                           account:account
                                             width:kMenuWidth];
        NSMenuItem* item = [[NSMenuItem alloc] initWithTitle:base::SysUTF16ToNSString(row.chat.title)
                                                      action:@selector(openRow:)
                                               keyEquivalent:@""];
        item.target = mac_->delegate;
        item.view = view;
        [menu addItem:item];
        [mac_->rows addObject:view];
      }
    }
    return any;
  };
  const bool needs_you = section(IDS_AUX_LIBRARY_NEEDS_YOU, &MenuBarFeed::needs_you);
  const bool running = section(IDS_AUX_MENU_BAR_RUNNING, &MenuBarFeed::running);
  NSMenu* recent = [[NSMenu alloc] init];
  for (const auto& [account, feed] : feeds) {
    for (const auto& row : feed->recent) {
      NSString* title = base::SysUTF16ToNSString(row.chat.title);
      NSMenuItem* item = [[NSMenuItem alloc] initWithTitle:title
                                                     action:@selector(openRecent:)
                                              keyEquivalent:@""];
      item.tag = account;
      item.target = mac_->delegate;
      item.representedObject = base::SysUTF8ToNSString(row.chat.id);
      item.toolTip = title;
      [recent addItem:item];
    }
  }
  if (recent.numberOfItems) {
    NSMenuItem* item = [[NSMenuItem alloc] initWithTitle:l10n_util::GetNSString(IDS_AUX_LIBRARY_RECENT)
                                                 action:nil keyEquivalent:@""];
    item.submenu = recent;
    [menu addItem:item];
  } else if (!needs_you && !running) {
    NSMenuItem* empty = [[NSMenuItem alloc] initWithTitle:l10n_util::GetNSString(IDS_AUX_MENU_BAR_EMPTY)
                                                   action:nil
                                            keyEquivalent:@""];
    empty.enabled = NO;
    [menu addItem:empty];
  }
  for (const auto& [account, feed] : feeds) {
    if (feed->context_menu.empty()) continue;
    NSData* data = [base::SysUTF8ToNSString(feed->context_menu) dataUsingEncoding:NSUTF8StringEncoding];
    id rows = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![rows isKindOfClass:NSArray.class]) continue;
    NSMenuItem* item = [[NSMenuItem alloc] initWithTitle:l10n_util::GetNSString(IDS_AUX_MENU_BAR_CONTEXT)
                                                 action:nil keyEquivalent:@""];
    item.submenu = [mac_->delegate contextMenu:rows account:account];
    [menu addItem:item];
  }
  // The item takes itself away here; Settings › General brings it back.
  [menu addItem:NSMenuItem.separatorItem];
  NSMenuItem* hide = [[NSMenuItem alloc] initWithTitle:l10n_util::GetNSString(IDS_AUX_MENU_BAR_HIDE)
                                                action:@selector(hide:)
                                         keyEquivalent:@""];
  hide.target = mac_->delegate;
  [menu addItem:hide];
}

void AuxMenuBarItem::UpdateOpenMenu(const std::map<int, const MenuBarFeed*>& feeds) {
  // Nothing moves under the pointer: a row still asking the same thing changes
  // in place, any other is withdrawn where it is, and new chats and the new
  // order wait for the menu to close.
  for (AuxMenuBarRowView* view in mac_->rows) {
    const auto feed = feeds.find(view.account);
    const MenuBarRow* same = feed == feeds.end() ? nullptr : SameAsk(*feed->second, view.row);
    if (!same)
      [view withdraw];
    else if (!(*same == view.row))
      [view updateRow:*same];
  }
  rebuild_on_close_ = true;
}
}  // namespace aux
