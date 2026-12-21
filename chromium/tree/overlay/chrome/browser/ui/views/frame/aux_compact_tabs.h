// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_COMPACT_TABS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_COMPACT_TABS_H_

#include <memory>

#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/top_container_view.h"
#include "ui/base/class_property.h"

namespace views {
class Button;
}  // namespace views

namespace aux {

// The scrolled tab contents paint in a separate compositor layer. Suppress
// the selected slot there as well as cutting its hit area out of the tray.
inline constexpr ui::ClassProperty<bool> kEditingTabAddress{
    false, "EditingTabAddress", false, nullptr};

// Immersive windows can put the strip and toolbar in separate widgets.
inline bool UsesCompactTabs(BrowserView* window) {
  // ShouldDrawTabStrip() assumes BrowserView has installed its strip.
  // During construction and teardown the region can still be detached.
  auto* region = window ? window->tab_strip_view() : nullptr;
  return region && region->parent() == window && window->top_container() &&
         window->top_container()->parent() == window &&
         window->ShouldDrawTabStrip() && !window->ShouldDrawVerticalTabStrip() &&
         window->IsToolbarVisible() && !window->IsAuxSidebarNavigationHosted();
}

// The sidebar's New menu, presented from the trailing toolbar.
std::unique_ptr<views::Button> CreateCompactNewMenuButton(BrowserView& window);

// Hosts the Space and account controls inside the shared panel.
void AddCompactTabControls(views::View& panel, BrowserView& window);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_COMPACT_TABS_H_
