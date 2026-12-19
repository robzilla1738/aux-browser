// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_chat_actions.h"

#import <AppKit/AppKit.h>
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/grit/aux_library_strings.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/base_window.h"
#include "ui/base/l10n/l10n_util_mac.h"

namespace aux {
namespace {
void PickWakeTime(NSWindow* parent, const LibraryMenuActions& actions, bool expired) {
  if (!parent || parent.attachedSheet) return;
  NSAlert* sheet = [[NSAlert alloc] init];
  sheet.messageText = l10n_util::GetNSString(IDS_AUX_LIBRARY_SNOOZE_DATE);
  if (expired) sheet.informativeText = l10n_util::GetNSString(IDS_AUX_LIBRARY_SNOOZE_FUTURE);
  [sheet addButtonWithTitle:l10n_util::GetNSString(IDS_AUX_LIBRARY_SNOOZE)];
  [sheet addButtonWithTitle:l10n_util::GetNSString(IDS_AUX_CANCEL)].keyEquivalent = @"\e";
  NSDatePicker* picker = [[NSDatePicker alloc] init];
  picker.datePickerStyle = NSDatePickerStyleTextFieldAndStepper;
  picker.datePickerElements = NSDatePickerElementFlagYearMonthDay | NSDatePickerElementFlagHourMinute;
  picker.minDate = NSDate.date;
  picker.dateValue = [NSDate dateWithTimeIntervalSinceNow:3600];
  picker.accessibilityLabel = sheet.messageText;
  [picker sizeToFit];
  sheet.accessoryView = picker;
  sheet.window.initialFirstResponder = picker;
  // The callback carries the account/chat from when the menu was opened and rechecks both.
  const LibraryMenuActions chosen = actions;
  __weak NSWindow* window = parent;
  [sheet beginSheetModalForWindow:parent completionHandler:^(NSModalResponse response) {
    if (response != NSAlertFirstButtonReturn) return;
    const base::Time wake = base::Time::FromNSDate(picker.dateValue);
    if (wake <= base::Time::Now()) {
      PickWakeTime(window, chosen, true);
      return;
    }
    chosen.apply.Run(LibraryAction::kSnooze, wake);
  }];
}
}  // namespace

void AuxChatActions::ChooseSnoozeTime() {
  if (ScopeCurrent() && browser_->GetWindow())
    PickWakeTime(browser_->GetWindow()->GetNativeWindow().GetNativeNSWindow(), library_menu_, false);
}
}  // namespace aux
