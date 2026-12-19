// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include <AppKit/AppKit.h>

#include "base/apple/foundation_util.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controls.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#import "components/remote_cocoa/app_shim/browser_native_widget_window_mac.h"
#include "ui/views/widget/widget.h"

namespace aux::preview {

void PreparePeekWindow(views::Widget& widget) {
  NSWindow* window = widget.GetNativeWindow().GetNativeNSWindow();
  if (!window) return;
  // Keep the preview anchored to the page while its host window owns movement and resizing.
  window.styleMask &= ~(NSWindowStyleMaskResizable | NSWindowStyleMaskMiniaturizable);
  window.movable = NO;
  window.movableByWindowBackground = NO;
  // Peek's own flight shows it; AppKit's would run on top of it.
  window.animationBehavior = NSWindowAnimationBehaviorNone;
  [base::apple::ObjCCast<BrowserNativeWidgetWindow>(window) setTrafficLightsHidden:YES];
  // A style change can put the system corner back.
  frame_metrics::ApplyWindowCorner(widget);
}

}  // namespace aux::preview
