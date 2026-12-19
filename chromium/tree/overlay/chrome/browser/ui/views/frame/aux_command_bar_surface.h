// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_COMMAND_BAR_SURFACE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_COMMAND_BAR_SURFACE_H_

#include <memory>

#include "base/functional/callback.h"

#include "ui/gfx/geometry/rect_f.h"

namespace views {
class View;
class Widget;
}

namespace aux {

// What the command bar stands on, as Spotlight's two shapes: a capsule for the
// field and a separate panel for the results. Each shape is the popup surface
// every Aux menu has (the system's blurred material, the theme's veil over it,
// one hairline edge), drawn by the window under its page, which paints only
// the field and the rows. The page is clipped to the two shapes, so while the
// panel grows or shrinks nothing of it shows outside the panel. Each shape
// casts its own soft shadow along its curve into the clear margin the window
// keeps round the bar; the window has no shadow of its own.
class AuxCommandBarSurface {
 public:
  // Each shape casts its shadow into a clear margin this wide that its window
  // keeps round it, and the window casts none.
  static constexpr int kShadowMargin = 40;

  // In the window's coordinates, top-left origin, DIPs. An empty panel is none.
  struct Shapes {
    gfx::RectF capsule;
    float capsule_radius = 0;
    gfx::RectF panel;
    float panel_radius = 0;
  };

  // `widget` must be initialized, clear (WindowOpacity::kTranslucent), and
  // outlive the surface.
  enum class EditCommand {
    kSelectAll,
    kCut,
    kCopy,
    kPaste,
    kPasteAndMatchStyle,
    kDelete,
    kUndo,
    kRedo,
  };
  using Edit = base::RepeatingCallback<bool(EditCommand)>;
  static std::unique_ptr<AuxCommandBarSurface> Create(views::Widget& widget,
                                                      Edit edit);
  // The tab switcher's: one capsule, set by SetShapes, inside its window's
  // shadow margin. The widget keeps its own keyboard handling.
  static std::unique_ptr<AuxCommandBarSurface> CreateForTabSwitcher(
      views::Widget& widget);
  virtual ~AuxCommandBarSurface() = default;

  virtual void RefreshColors(const views::View& theme_source) = 0;
  virtual void SetShapes(const Shapes& shapes) = 0;
  // The whole bar, shapes and page, scaled about the window's center.
  virtual void SetScale(float scale) = 0;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_COMMAND_BAR_SURFACE_H_
