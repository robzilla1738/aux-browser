// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MOUSE_DOWN_MONITOR_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MOUSE_DOWN_MONITOR_H_

#include <memory>

#include "base/functional/callback.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/native_ui_types.h"

namespace ui { class ScrollEvent; }

namespace aux {

// Trackpad events over an embedded WebView go straight to its Cocoa view,
// bypassing the Views pre-target handler. Offer each event once, before
// either route, and let AppKit deliver all unclaimed scrolling as usual.
class SidebarScrollMonitor {
 public:
  SidebarScrollMonitor(gfx::NativeWindow window,
                       base::RepeatingCallback<void(ui::ScrollEvent*)> offer);
  ~SidebarScrollMonitor();
  bool Offered(const ui::ScrollEvent& event) const;

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};


// Mouse presses the app receives, with their window and screen point,
// including presses macOS keeps for itself, such as on the empty sidebar that
// drags the window. Views never sees those.
class MouseDownMonitor {
 public:
  enum class Buttons { kLeft, kAll };
  using Pressed = base::RepeatingCallback<void(gfx::NativeWindow, const gfx::Point& screen)>;
  explicit MouseDownMonitor(Pressed pressed, Buttons buttons = Buttons::kLeft);
  MouseDownMonitor(const MouseDownMonitor&) = delete;
  MouseDownMonitor& operator=(const MouseDownMonitor&) = delete;
  ~MouseDownMonitor();

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MOUSE_DOWN_MONITOR_H_
