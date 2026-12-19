// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_capsule.h"

#include "chrome/browser/themes/aux_theme_editor.h"

#include <algorithm>

#include "cc/paint/paint_flags.h"
#include "cc/paint/paint_shader.h"
#include "ui/color/color_id.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rrect_f.h"
#include "ui/views/background.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/view.h"

namespace aux {
namespace {
class CapsuleBackground final : public views::Background {
 public:
  CapsuleBackground(SkColor surface, bool pressed, float radius)
      : surface_(surface), pressed_(pressed), radius_(radius) {}
  void Paint(gfx::Canvas* canvas, views::View* view) const override {
    const gfx::RectF bounds(view->GetLocalBounds());
    PaintAuxCapsule(canvas, bounds, radius_, surface_, pressed_);
  }

 private:
  const SkColor surface_;
  const bool pressed_;
  const float radius_;
};

class FieldBackground final : public views::Background {
 public:
  FieldBackground(SkColor fill, SkColor surface, float radius)
      : fill_(fill), surface_(surface), radius_(radius) {}
  void Paint(gfx::Canvas* canvas, views::View* view) const override {
    const gfx::RectF bounds(view->GetLocalBounds());
    const float corner = std::min(radius_, std::min(bounds.width(), bounds.height()) / 2);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(fill_);
    canvas->DrawRoundRect(bounds, corner, flags);
    PaintAuxSheen(canvas, bounds, corner, surface_);
  }

 private:
  const SkColor fill_;
  const SkColor surface_;
  const float radius_;
};

// A 1 px stroke just inside `bounds`, shaded top to foot through `stops`.
void PaintLitRim(gfx::Canvas* canvas, const gfx::RectF& bounds, float radius,
                 const SkColor4f* stops, const float* positions, int count) {
  gfx::RectF edge = bounds;
  edge.Inset(0.5f);
  const float corner = std::max(0.f, std::min(radius, std::min(bounds.width(), bounds.height()) / 2) - 0.5f);
  const SkPoint points[2] = {SkPoint::Make(edge.x(), edge.y()),
                             SkPoint::Make(edge.x(), edge.bottom())};
  cc::PaintFlags line;
  line.setAntiAlias(true);
  line.setStyle(cc::PaintFlags::kStroke_Style);
  line.setStrokeWidth(1);
  line.setShader(cc::PaintShader::MakeLinearGradient(points, stops, positions, count,
                                                     SkTileMode::kClamp));
  canvas->DrawRoundRect(edge, corner, line);
}

class StyledHighlightPath final : public views::HighlightPathGenerator {
 public:
  explicit StyledHighlightPath(int (*radius)()) : radius_(radius) {}
  std::optional<gfx::RRectF> GetRoundRect(const gfx::RectF& rect) override {
    return gfx::RRectF(rect, std::min<float>(radius_(), std::min(rect.width(), rect.height()) / 2));
  }

 private:
  int (*const radius_)();
};
}  // namespace

SkAlpha AuxRimAlpha(SkColor surface, SkAlpha alpha) {
  if (!color_utils::IsDark(surface))
    return alpha;
  // Full strength from a surface as light as #303030, two fifths of it on
  // black.
  constexpr float kLitLuminance = 0.03f;
  const float luminance = color_utils::GetRelativeLuminance(SkColorSetA(surface, SK_AlphaOPAQUE));
  return static_cast<SkAlpha>(alpha * (0.4f + 0.6f * std::min(1.f, luminance / kLitLuminance)));
}

void PaintAuxCapsule(gfx::Canvas* canvas, const gfx::RectF& bounds, float radius, SkColor surface,
                     bool pressed) {
  const bool on_dark = color_utils::IsDark(surface);
  const SkColor ink = aux_theme::TintedInk(surface);
  const float corner = std::min(radius, std::min(bounds.width(), bounds.height()) / 2);
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  // Lit glass in the theme's hue: a light step of it on dark, near-white tinted
  // by it on light.
  flags.setColor(on_dark ? SkColorSetA(ink, pressed ? 0x3d : 0x2b)
                         : SkColorSetA(color_utils::AlphaBlend(SK_ColorWHITE, surface,
                                                               static_cast<SkAlpha>(0xd9)),
                                       pressed ? 0xb3 : 0xf2));
  canvas->DrawRoundRect(bounds, corner, flags);
  gfx::RectF edge = bounds;
  edge.Inset(0.5f);
  const SkPoint points[2] = {SkPoint::Make(edge.x(), edge.y()),
                             SkPoint::Make(edge.x(), edge.bottom())};
  // A soft light catching the top, settling into the shared hairline below.
  const SkColor hairline = aux_theme::GlassHairline(surface);
  const SkColor4f stops[2] = {
      SkColor4f::FromColor(SkColorSetA(SK_ColorWHITE, AuxRimAlpha(surface, on_dark ? 0x3d : 0xb3))),
      SkColor4f::FromColor(
          SkColorSetA(hairline, AuxRimAlpha(surface, SkColorGetA(hairline))))};
  cc::PaintFlags line;
  line.setAntiAlias(true);
  line.setStyle(cc::PaintFlags::kStroke_Style);
  line.setStrokeWidth(1);
  line.setShader(cc::PaintShader::MakeLinearGradient(points, stops, nullptr, 2, SkTileMode::kClamp));
  canvas->DrawRoundRect(edge, corner - 0.5f, line);
}

void PaintAuxLensEdge(gfx::Canvas* canvas, const gfx::RectF& bounds, float radius,
                      SkColor surface) {
  const bool on_dark = color_utils::IsDark(surface);
  const SkColor4f stops[3] = {
      SkColor4f::FromColor(SkColorSetA(SK_ColorWHITE, AuxRimAlpha(surface, on_dark ? 0x33 : 0xe6))),
      SkColor4f::FromColor(SkColorSetA(SK_ColorWHITE, 0)),
      SkColor4f::FromColor(SkColorSetA(on_dark ? SK_ColorWHITE : SK_ColorBLACK,
                                       AuxRimAlpha(surface, 0x14)))};
  const float positions[3] = {0, 0.55f, 1};
  PaintLitRim(canvas, bounds, radius, stops, positions, 3);
}

void PaintAuxSheen(gfx::Canvas* canvas, const gfx::RectF& bounds, float radius, SkColor surface) {
  const bool on_dark = color_utils::IsDark(surface);
  const SkColor4f stops[2] = {
      SkColor4f::FromColor(SkColorSetA(SK_ColorWHITE, AuxRimAlpha(surface, on_dark ? 0x1a : 0xcc))),
      SkColor4f::FromColor(SkColorSetA(SK_ColorWHITE, 0))};
  const float positions[2] = {0, 0.35f};
  PaintLitRim(canvas, bounds, radius, stops, positions, 2);
}

std::unique_ptr<views::Background> CreateAuxFieldBackground(SkColor fill, SkColor surface,
                                                            float radius) {
  return std::make_unique<FieldBackground>(fill, surface, radius);
}

std::unique_ptr<views::Background> CreateAuxCapsuleBackground(SkColor surface, bool pressed,
                                                              float radius) {
  return std::make_unique<CapsuleBackground>(surface, pressed, radius);
}

std::unique_ptr<views::Background> CreateSidebarFieldBackground(
    SkColor fill, SkColor surface, float radius, bool focused) {
  if (aux_theme::GlassMaterial())
    return CreateAuxCapsuleBackground(surface, focused, radius);
  return CreateAuxFieldBackground(fill, surface, radius);
}

void InstallAuxHighlightPath(views::View* view, int (*radius)()) {
  views::HighlightPathGenerator::Install(view, std::make_unique<StyledHighlightPath>(radius));
  if (auto* ring = views::FocusRing::Get(view))
    ring->SetPathGenerator(std::make_unique<StyledHighlightPath>(radius));
}

void StyleAuxFocusRing(views::View* view, bool inside, int (*radius)()) {
  constexpr float kRing = 1.5f;
  if (!views::FocusRing::Get(view)) views::FocusRing::Install(view);
  views::FocusRing* ring = views::FocusRing::Get(view);
  ring->SetColorId(ui::kColorSysPrimary);
  ring->SetHaloThickness(kRing);
  if (inside) ring->SetHaloInset(0);
  if (radius) InstallAuxHighlightPath(view, radius);
}
}  // namespace aux
