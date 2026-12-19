// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"

#import <AppKit/AppKit.h>
#import <objc/message.h>

#include <cmath>
#include <string>

#include "base/apple/foundation_util.h"
#include "base/command_line.h"
#include "base/containers/flat_map.h"
#include "base/i18n/rtl.h"
#include "base/logging.h"
#include "base/mac/mac_util.h"
#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/native_ui_types.h"
#include "ui/views/widget/widget.h"
#import "components/remote_cocoa/app_shim/browser_native_widget_window_mac.h"

namespace aux::frame_metrics {
#if !defined(OFFICIAL_BUILD)
int Tweak(std::string_view key, int value) {
  static const base::NoDestructor<base::flat_map<std::string, int>> tweaks([] {
    base::flat_map<std::string, int> parsed;
    const std::string list =
        base::CommandLine::ForCurrentProcess()->GetSwitchValueASCII("aux-ui-tweaks");
    base::StringPairs pairs;
    base::SplitStringIntoKeyValuePairs(list, '=', ',', &pairs);
    for (const auto& [name, number] : pairs) {
      int parsed_value = 0;
      if (base::StringToInt(number, &parsed_value)) {
        parsed[name] = parsed_value;
        LOG(WARNING) << "aux-ui-tweaks: " << name << "=" << parsed_value;
      } else {
        LOG(WARNING) << "aux-ui-tweaks: ignored " << name << "=" << number;
      }
    }
    return parsed;
  }());
  const auto found = tweaks->find(std::string(key));
  return found == tweaks->end() ? value : found->second;
}
#endif

gfx::Rect WindowControlsBounds(views::Widget& widget) {
  NSWindow* window = widget.GetNativeWindow().GetNativeNSWindow();
  NSRect controls = NSZeroRect;
  for (NSWindowButton type : {NSWindowCloseButton, NSWindowMiniaturizeButton, NSWindowZoomButton}) {
    if (NSButton* button = [window standardWindowButton:type])
      controls = NSUnionRect(controls, [button convertRect:button.bounds toView:nil]);
  }
  if (NSIsEmptyRect(controls)) {
    return gfx::Rect();
  }
  const int x = base::i18n::IsRTL()
                    ? std::lround(NSWidth(window.frame) - NSMaxX(controls))
                    : std::lround(NSMinX(controls));
  return gfx::Rect(x, std::lround(NSHeight(window.frame) - NSMaxY(controls)),
                   std::lround(NSWidth(controls)), std::lround(NSHeight(controls)));
}

void RelayoutWindowControls(views::Widget& widget) {
  [base::apple::ObjCCast<BrowserNativeWidgetWindow>(widget.GetNativeWindow().GetNativeNSWindow())
      relayoutTrafficLights];
}

void SetWindowControlsHidden(views::Widget& widget, bool hidden, base::TimeDelta fade) {
  [base::apple::ObjCCast<BrowserNativeWidgetWindow>(widget.GetNativeWindow().GetNativeNSWindow())
      setTrafficLightsHidden:hidden
                fadeDuration:fade.InSecondsF()];
}

namespace {
// What AppKit gives a browser window, read before Capsule first changes it.
int g_system_corner = 0;
// What the window really has after the style's corner is set, read back.
int g_applied_corner = 0;

CGFloat ReadCorner(NSWindow* window) {
  return reinterpret_cast<CGFloat (*)(id, SEL)>(objc_msgSend)(
      window, NSSelectorFromString(@"_cornerRadius"));
}
}  // namespace

void ApplyWindowCorner(views::Widget& widget) {
  NSWindow* window = widget.GetNativeWindow().GetNativeNSWindow();
  if (!g_system_corner && [window respondsToSelector:NSSelectorFromString(@"_cornerRadius")])
    g_system_corner = std::lround(ReadCorner(window));
  const SEL setter = NSSelectorFromString(@"_setCornerRadius:");
  if (base::mac::MacOSMajorVersion() < 26 || !g_system_corner ||
      ![window respondsToSelector:setter]) {
    return;
  }
  reinterpret_cast<void (*)(id, SEL, CGFloat)>(objc_msgSend)(
      window, setter, aux_theme::CapsuleStyle() ? kCapsuleWindowRadius : g_system_corner);
  [window invalidateShadow];
  // Whatever AppKit settled on, so the page card nests inside it by construction.
  g_applied_corner = std::lround(ReadCorner(window));
}

bool WindowInFront(const views::Widget* widget) {
  const views::Widget* top = widget ? widget->GetTopLevelWidget() : nullptr;
  return top && top->IsActive();
}

int WindowCornerRadius() {
  if (g_applied_corner > 0)
    return g_applied_corner;
  if (aux_theme::CapsuleStyle() && base::mac::MacOSMajorVersion() >= 26)
    return kCapsuleWindowRadius;
  return g_system_corner ? g_system_corner : base::mac::MacOSMajorVersion() >= 26 ? 16 : 10;
}
}  // namespace aux::frame_metrics
