// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_resize_edge.h"

#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/geometry/linear_gradient.h"
#include "ui/gfx/skia_paint_util.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/view_class_properties.h"

namespace aux {

ResizeEdge::ResizeEdge() {
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  layer()->SetOpacity(0);
  SetCanProcessEventsWithinSubtree(false);
  GetViewAccessibility().SetIsIgnored(true);
  SetProperty(views::kViewIgnoredByLayoutKey, true);
  gfx::LinearGradient ends(270);
  ends.AddStep(0, 0);
  ends.AddStep(0.09f, 28);
  ends.AddStep(0.24f, 166);
  ends.AddStep(0.41f, 255);
  ends.AddStep(0.59f, 255);
  ends.AddStep(0.76f, 166);
  ends.AddStep(0.91f, 28);
  ends.AddStep(1, 0);
  layer()->SetGradientMask(ends);
}

void ResizeEdge::SetEdgeOnLeft(bool on_left) {
  if (edge_on_left_ == on_left) {
    return;
  }
  edge_on_left_ = on_left;
  SchedulePaint();
}

void ResizeEdge::UpdateInteraction(bool hovered, bool dragging) {
  constexpr float kHoverOpacity = 0.7f;
  const float opacity = dragging ? 1.f : hovered ? kHoverOpacity : 0.f;
  if (layer()->GetTargetOpacity() == opacity) {
    return;
  }
  ui::ScopedLayerAnimationSettings fade(layer()->GetAnimator());
  fade.SetTransitionDuration(base::Milliseconds(150));
  fade.SetTweenType(gfx::Tween::EASE_OUT);
  layer()->SetOpacity(opacity);
}

void ResizeEdge::OnThemeChanged() {
  views::View::OnThemeChanged();
  SchedulePaint();
}

void ResizeEdge::OnPaint(gfx::Canvas* canvas) {
  const SkColor surface = GetColorProvider()->GetColor(ui::kColorFrameActive);
  SkColor accent = GetColorProvider()->GetColor(ui::kColorAccent);
  if (color_utils::GetContrastRatio(accent, surface) < 3.f) {
    accent = aux_theme::TintedInk(surface);
  }
  const gfx::Point left;
  const gfx::Point right(width(), 0);
  cc::PaintFlags glow;
  glow.setShader(gfx::CreateGradientShader(
      edge_on_left_ ? left : right, edge_on_left_ ? right : left,
      SkColorSetA(accent, 0x25), SK_ColorTRANSPARENT));
  canvas->DrawRect(GetLocalBounds(), glow);
  const int edge_x = edge_on_left_ ? 0 : width() - 1;
  canvas->FillRect(gfx::Rect(edge_x, 0, 1, height()),
                   SkColorSetA(accent, 0x95));
}

BEGIN_METADATA(ResizeEdge)
END_METADATA

}  // namespace aux
