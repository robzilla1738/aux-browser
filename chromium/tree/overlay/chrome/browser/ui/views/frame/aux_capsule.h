// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPSULE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPSULE_H_
#include <memory>
#include "third_party/skia/include/core/SkColor.h"
namespace gfx { class Canvas; class RectF; }
namespace views { class Background; class View; }
namespace aux {
// Capsule's raised control: a fill in the surface's own hue with a bright
// specular edge, lit from above, drawn on `surface`.
void PaintAuxCapsule(gfx::Canvas* canvas, const gfx::RectF& bounds, float radius, SkColor surface,
                     bool pressed);
// The same, as a view's own full-pill background.
std::unique_ptr<views::Background> CreateAuxCapsuleBackground(SkColor surface, bool pressed,
                                                              float radius);
// Draw the capsule rim consistently across appearance modes.
void PaintAuxLensEdge(gfx::Canvas* canvas, const gfx::RectF& bounds, float radius,
                      SkColor surface);
// The sheen, over a floating control's own fill: its top edge catching the
// light. The address field.
void PaintAuxSheen(gfx::Canvas* canvas, const gfx::RectF& bounds, float radius, SkColor surface);
// Reduce rim intensity near black and preserve the requested alpha on light surfaces.
SkAlpha AuxRimAlpha(SkColor surface, SkAlpha alpha);
// A field's rounded fill with the sheen, as a view's background.
std::unique_ptr<views::Background> CreateAuxFieldBackground(SkColor fill, SkColor surface,
                                                            float radius);
// The sidebar address field and search fields share the same material.
std::unique_ptr<views::Background> CreateSidebarFieldBackground(
    SkColor fill, SkColor surface, float radius, bool focused);
// A focus ring and highlight that keep to `radius()` when the style changes.
void InstallAuxHighlightPath(views::View* view, int (*radius)());
// Aux's focus ring on a control it draws itself: thin, in the Space's accent,
// just inside a field's edge or a little outside a button's, on `radius()`
// corners when given (InstallAuxHighlightPath), else on the view's own
// highlight path.
void StyleAuxFocusRing(views::View* view, bool inside, int (*radius)() = nullptr);
}  // namespace aux
#endif
