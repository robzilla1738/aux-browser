// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_mouse_down_monitor.h"

#import <AppKit/AppKit.h>

#include "base/memory/weak_ptr.h"
#include "ui/events/event.h"
#include "ui/gfx/mac/coordinate_conversion.h"

namespace aux {

struct SidebarScrollMonitor::Impl {
  id __strong monitor;
  NSEvent* __weak last = nil;
  base::WeakPtrFactory<Impl> weak{this};
};

SidebarScrollMonitor::SidebarScrollMonitor(
    gfx::NativeWindow window, base::RepeatingCallback<void(ui::ScrollEvent*)> offer)
    : impl_(std::make_unique<Impl>()) {
  const auto alive = impl_->weak.GetWeakPtr();
  impl_->monitor = [NSEvent
      addLocalMonitorForEventsMatchingMask:NSEventMaskScrollWheel
      handler:^NSEvent*(NSEvent* event) {
        if (!alive || !event.window || event.window != window.GetNativeNSWindow() ||
            !(event.phase || event.momentumPhase)) {
          return event;
        }
        alive->last = event;
        ui::ScrollEvent scroll{ui::PlatformEvent(event)};
        offer.Run(&scroll);
        return scroll.handled() ? nil : event;
      }];
}

SidebarScrollMonitor::~SidebarScrollMonitor() {
  [NSEvent removeMonitor:impl_->monitor];
}

bool SidebarScrollMonitor::Offered(const ui::ScrollEvent& event) const {
  return event.HasNativeEvent() && impl_->last == event.native_event().Get();
}

struct MouseDownMonitor::Impl {
  id __strong monitor;
  base::WeakPtrFactory<Impl> weak{this};
};

MouseDownMonitor::MouseDownMonitor(Pressed pressed, Buttons buttons)
    : impl_(std::make_unique<Impl>()) {
  NSEventMask mask = NSEventMaskLeftMouseDown;
  if (buttons == Buttons::kAll) {
    mask |= NSEventMaskRightMouseDown | NSEventMaskOtherMouseDown;
  }
  // A preceding monitor can dismiss the entire submenu chain in this event.
  const auto alive = impl_->weak.GetWeakPtr();
  impl_->monitor = [NSEvent
      addLocalMonitorForEventsMatchingMask:mask
                                   handler:^NSEvent*(NSEvent* event) {
                                     NSWindow* window = event.window;
                                     if (alive && window) {
                                       const NSPoint screen = [window convertPointToScreen:event.locationInWindow];
                                       pressed.Run(gfx::NativeWindow(window), gfx::ScreenPointFromNSPoint(screen));
                                     }
                                     return event;
                                   }];
}

MouseDownMonitor::~MouseDownMonitor() {
  [NSEvent removeMonitor:impl_->monitor];
}

}  // namespace aux
