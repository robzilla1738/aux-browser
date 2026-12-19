// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_bookmark_confirmation.h"

#import <AppKit/AppKit.h>

#include <utility>

#include "base/functional/callback.h"
#include "base/strings/sys_string_conversions.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"

namespace aux {

void ShowAuxNativeConfirmation(gfx::NativeWindow parent,
                               const std::u16string& title,
                               const std::u16string& body,
                               const std::u16string& accept_label,
                               const std::u16string& cancel_label,
                               base::OnceCallback<void(bool)> completion) {
  NSWindow* window = parent.GetNativeNSWindow();
  NSWindow* host = window.sheetParent ?: window;

  __block NSAlert* alert = [[NSAlert alloc] init];
  alert.alertStyle = NSAlertStyleWarning;
  // Without a title the body becomes the alert's bold line.
  alert.messageText = base::SysUTF16ToNSString(title.empty() ? body : title);
  alert.informativeText =
      base::SysUTF16ToNSString(title.empty() ? std::u16string() : body);
  [alert addButtonWithTitle:base::SysUTF16ToNSString(accept_label)];
  NSButton* cancel =
      [alert addButtonWithTitle:base::SysUTF16ToNSString(cancel_label)];
  cancel.keyEquivalent = @"\e";

  // A callback may immediately present another confirmation on the same host.
  __block auto reply = std::move(completion);
  auto finish = ^(NSModalResponse result) {
    alert = nil;
    if (reply) {
      std::move(reply).Run(result == NSAlertFirstButtonReturn);
    }
  };
  if (host && !host.attachedSheet) {
    [alert beginSheetModalForWindow:host completionHandler:finish];
  } else {
    finish([alert runModal]);
  }
}

void ShowBookmarkDeleteConfirmation(gfx::NativeWindow parent,
                                    const std::u16string& title,
                                    const std::u16string& body,
                                    base::OnceCallback<void(bool)> completion) {
  ShowAuxNativeConfirmation(parent, title, body,
                            l10n_util::GetStringUTF16(IDS_AUX_DELETE),
                            l10n_util::GetStringUTF16(IDS_AUX_CANCEL),
                            std::move(completion));
}

}  // namespace aux
