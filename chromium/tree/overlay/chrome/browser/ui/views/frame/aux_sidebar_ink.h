// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_INK_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_INK_H_

#include "chrome/browser/themes/aux_theme_editor.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"

namespace aux {
// Every sidebar ink (text, glyphs, fills) through the Space theme, which turns
// the neutral default into a readable tint of the theme on colored sidebars.
inline SkColor SidebarInk(const views::View& view, SkColor fallback) {
  const auto* widget = view.GetWidget();
  return widget ? aux_theme::SidebarForeground(widget->GetCurrentColorProviderKey(),
                                               view.GetColorProvider(), fallback)
                : fallback;
}
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_INK_H_
