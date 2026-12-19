// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_pointer_window.h"

#import <AppKit/AppKit.h>

#include "ui/views/widget/widget.h"

namespace aux {
bool PointerOverWindow(const views::Widget& widget) {
  NSWindow* window = widget.GetNativeWindow().GetNativeNSWindow();
  return window && [NSWindow windowNumberAtPoint:NSEvent.mouseLocation
                       belowWindowWithWindowNumber:0] == window.windowNumber;
}
}  // namespace aux
