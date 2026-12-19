// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"

#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>

#include <algorithm>

#include "components/remote_cocoa/app_shim/native_widget_ns_window_bridge.h"
#include "ui/gfx/geometry/vector2d.h"
#include "ui/views/bubble/bubble_border.h"
#include "ui/views/bubble/bubble_frame_view.h"
#include "ui/views/cocoa/native_widget_mac_ns_window_host.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "ui/views/window/dialog_delegate.h"

namespace aux {
namespace {
// How far a popover travels as it opens: a few points, as macOS's own do.
constexpr int kPopoverTravel = 6;
}  // namespace

void AnimateAsPopover(views::Widget& widget) {
  auto* host =
      views::NativeWidgetMacNSWindowHost::GetFromNativeWindow(widget.GetNativeWindow());
  auto* bridge = host ? host->GetInProcessNSWindowBridge() : nullptr;
  auto* delegate = widget.widget_delegate()->AsDialogDelegate();
  auto* frame = delegate ? delegate->GetBubbleFrameView() : nullptr;
  if (!bridge || !frame) return;
  // Away from the anchor: down from a control above it, right from one on its
  // left, and so on.
  using Border = views::BubbleBorder;
  const Border::Arrow arrow = frame->GetArrow();
  const bool horizontal = Border::is_arrow_on_horizontal(arrow);
  const int sign = (horizontal ? Border::is_arrow_on_top(arrow)
                               : Border::is_arrow_on_left(arrow)) ? 1 : -1;
  bridge->SetPopoverMotion(horizontal
                               ? gfx::Vector2d(0, sign * kPopoverTravel)
                               : gfx::Vector2d(sign * kPopoverTravel, 0));
}

void RevealFromAnchor(views::View& anchor, views::Widget& popup, gfx::Rect control) {
  NSWindow* window = popup.GetNativeWindow().GetNativeNSWindow();
  NSView* content = window.contentView;
  CALayer* layer = content.layer;
  if (!layer || !anchor.GetWidget()) return;
  const bool reduce = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
  const gfx::Rect frame = popup.GetWindowBoundsInScreen();
  if (control.IsEmpty()) control = anchor.GetBoundsInScreen();
  SuppressPopupTrigger(popup, control);
  const bool child = control.right() <= frame.x() + 4 || control.x() >= frame.right() - 4;
  const CFTimeInterval duration = reduce ? 0.08 : child ? 0.12 : 0.16;
  CABasicAnimation* fade = [CABasicAnimation animationWithKeyPath:@"opacity"];
  fade.fromValue = @0;
  fade.toValue = @1;
  fade.duration = duration * 0.75;
  fade.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
  [layer addAnimation:fade forKey:@"aux.menu.fade"];
  const double scale = reduce ? 1 : child ? 0.98 : 0.94;
  if (popup.widget_delegate()->AsDialogDelegate()) {
    auto* host = views::NativeWidgetMacNSWindowHost::GetFromNativeWindow(
        popup.GetNativeWindow());
    if (auto* bridge = host ? host->GetInProcessNSWindowBridge() : nullptr) {
      bridge->RevealPanel(control.CenterPoint(), duration, scale);
      return;
    }
  }
  // Order-out (including a reused address panel) is synchronous in Views.
  window.animationBehavior = reduce ? NSWindowAnimationBehaviorNone
                                    : NSWindowAnimationBehaviorUtilityWindow;
  if (reduce) return;

  // Scale the presentation layer about the actual control, including when
  // AppKit has flipped the panel to keep it on screen. Leave the window and
  // the WebView at their final bounds throughout the interaction.
  const gfx::Point origin = control.CenterPoint();
  if (frame.IsEmpty()) return;
  const double dx = std::clamp(origin.x() - frame.x(), 0, frame.width()) -
                    frame.width() * layer.anchorPoint.x;
  const double y = std::clamp(origin.y() - frame.y(), 0, frame.height());
  const double dy = (content.isFlipped ? y : frame.height() - y) -
                    frame.height() * layer.anchorPoint.y;
  CATransform3D start = CATransform3DMakeScale(scale, scale, 1);
  start.m41 = dx * (1 - scale);
  start.m42 = dy * (1 - scale);
  CABasicAnimation* grow = [CABasicAnimation animationWithKeyPath:@"transform"];
  grow.fromValue = [NSValue valueWithCATransform3D:start];
  grow.toValue = [NSValue valueWithCATransform3D:CATransform3DIdentity];
  grow.duration = duration;
  grow.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.16 :0.84 :0.26 :1];
  [layer addAnimation:grow forKey:@"aux.menu.grow"];
}
}  // namespace aux
