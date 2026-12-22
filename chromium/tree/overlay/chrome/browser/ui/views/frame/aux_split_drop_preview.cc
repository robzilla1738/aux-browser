// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_split_drop_preview.h"

#include <algorithm>
#include <array>
#include <cmath>

#include "base/i18n/rtl.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "cc/paint/path_effect.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_split_commands.h"
#include "chrome/browser/ui/views/frame/multi_contents_view.h"
#include "chrome/grit/aux_library_strings.h"
#include "chrome/grit/generated_resources.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/text_utils.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

// How long the zones take to appear.
constexpr base::TimeDelta kSplitPreviewFade = base::Milliseconds(140);
// A zone's spring as it opens out to the pane it will make, or folds back.
constexpr base::TimeDelta kSplitZoneSpring = base::Milliseconds(460);

// Allow a small overshoot as the split target settles.
double Spring(double t) {
  if (t >= 1) return 1;
  return 1 - std::exp(-6.2 * t) * std::cos(9.4 * t);
}

// An edge the spring carries out past its `rest` toward `limit` gives way
// smoothly and never passes `limit`, so a zone that opens to the page's edge
// still bounces without being cut off there. Moving back in, it is untouched.
float Bounded(float edge, float rest, float limit) {
  if (edge <= rest)
    return edge;
  const float room = limit - rest;
  return room > 0 ? rest + room * std::tanh((edge - rest) / room) : rest;
}

// Show left and right split targets while dragging a tab over a page. Expand the active target to preview the new pane.
class SplitDropZones final : public views::View, public views::AnimationDelegateViews {
  METADATA_HEADER(SplitDropZones, views::View)
 public:
  SplitDropZones(SkColor accent, bool dark)
      : views::AnimationDelegateViews(this), accent_(accent), dark_(dark) {
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    spring_.SetDuration(kSplitZoneSpring);
  }
  // `pane` is the tab's pane on the `leading` side, in this view's
  // coordinates. `both`: the page shows both sides' zones.
  void Set(const std::u16string& title, const ui::ImageModel& image, bool leading,
           const gfx::Rect& pane, bool both, bool stacked) {
    const std::array<double, 2> target = {leading ? 1.0 : 0.0, leading ? 0.0 : 1.0};
    if (shown_ && target == target_ && title == title_ && image == image_ &&
        pane == pane_ && both == both_ && stacked_ == stacked)
      return;
    const bool rich = gfx::Animation::ShouldRenderRichAnimation() &&
                      !gfx::Animation::PrefersReducedMotion();
    const bool side_changed = !shown_ || target[0] != target_[0] || stacked_ != stacked;
    // Onto a row only the one pane shows. Moving to the other side, it glides
    // there from wherever it is now, one surface the whole way: folding it to
    // a card and springing the other side open from its card showed two
    // shapes crossing, the folding one flickering out as a dark card.
    std::optional<gfx::RectF> glide_from;
    if (shown_ && side_changed && rich && !both && !both_)
      glide_from = SingleZone();
    title_ = title;
    image_ = image;
    stacked_ = stacked;
    pane_ = pane;
    both_ = both;
    if (side_changed) {
      for (int side = 0; side < 2; ++side) {
        from_[side] = glide_from ? target[side]
                      : shown_ && rich ? Engaged(side)
                      : shown_         ? target[side]
                                       : 0.0;
        target_[side] = target[side];
      }
      glide_from_ = glide_from;
      // The first time, the engaged side springs open from its card.
      if (rich) {
        spring_.Start();
      } else {
        spring_.Stop();
        glide_from_.reset();
        for (int side = 0; side < 2; ++side) from_[side] = target_[side];
      }
      shown_ = true;
    } else if (both_) {
      // Over the page both sides show and fold; only the one zone glides.
      glide_from_.reset();
    }
    SchedulePaint();
  }
  // Appears rather than pops in, the first time it shows.
  void FadeIn() {
    if (!gfx::Animation::ShouldRenderRichAnimation() || gfx::Animation::PrefersReducedMotion())
      return;
    layer()->SetOpacity(0.f);
    ui::ScopedLayerAnimationSettings settings(layer()->GetAnimator());
    settings.SetTransitionDuration(kSplitPreviewFade);
    settings.SetTweenType(gfx::Tween::EASE_OUT);
    layer()->SetOpacity(1.f);
  }
  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation*) override { SchedulePaint(); }
  void AnimationEnded(const gfx::Animation*) override { SchedulePaint(); }
  // views::View:
  void OnPaint(gfx::Canvas* canvas) override {
    if (!both_) {
      const int side = OpenSide();
      PaintZone(canvas, side, SingleZone(),
                glide_from_ ? 1.f : static_cast<float>(std::clamp(Engaged(side), 0.0, 1.0)));
      return;
    }
    for (int side = 0; side < 2; ++side) {
      PaintZone(canvas, side, Zone(side),
                static_cast<float>(std::clamp(Engaged(side), 0.0, 1.0)));
    }
  }

 private:
  // 0 folded to a card, 1 open to the pane. Opening springs a little past
  // the pane and settles; folding eases back without overshoot, so a card
  // never shrinks past its rest and flickers out on the rebound.
  double Engaged(int side) const {
    const double t = spring_.is_animating() ? spring_.GetCurrentValue() : 1.0;
    const double progress =
        target_[side] >= from_[side]
            ? Spring(t)
            : gfx::Tween::CalculateValue(gfx::Tween::EASE_OUT, t);
    return from_[side] + (target_[side] - from_[side]) * progress;
  }
  // The side whose pane is open (the only one onto a row).
  int OpenSide() const { return target_[0] > target_[1] ? 0 : 1; }
  // Side 0 is the left of the page, 1 the right.
  gfx::RectF Card(int side) const {
    const gfx::RectF page(GetLocalBounds());
    if (stacked_) {
      const float w = std::min(page.width() * 0.7f, 248.f);
      const float h = std::min(page.height() * 0.21f, 108.f);
      const float inset = std::min(page.height() * 0.04f, 24.f);
      return gfx::RectF(page.CenterPoint().x() - w / 2, side == 0 ? inset : page.bottom() - inset - h, w, h);
    }
    const float width = std::clamp(page.width() * 0.16f, 96.f, 164.f);
    const float height = std::clamp(page.height() * 0.34f, 128.f, 248.f);
    const float inset = std::clamp(page.width() * 0.03f, 12.f, 28.f);
    return gfx::RectF(side == 0 ? page.x() + inset : page.right() - inset - width,
                      page.CenterPoint().y() - height / 2, width, height);
  }
  gfx::RectF Open(int side) const {
    // The pane the tab will have, a little in from its edges; a card on the
    // other side opens to that side's half.
    gfx::RectF pane(pane_);
    if (side != OpenSide()) {
      // Mirror the other half without including the resize handle.
      if (stacked_) pane.set_y(height() - pane.bottom());
      else pane.set_x(width() - pane.right());
    }
    pane.Inset(8);
    return pane;
  }
  // A side's zone between its card and its open pane, as engaged now.
  gfx::RectF Zone(int side) const {
    const double e = Engaged(side);
    const gfx::RectF card = Card(side), open = Open(side);
    const auto mix = [e](float a, float b) { return static_cast<float>(a + (b - a) * e); };
    return InsidePage(gfx::RectF(mix(card.x(), open.x()), mix(card.y(), open.y()),
                                 std::max(1.f, mix(card.width(), open.width())),
                                 std::max(1.f, mix(card.height(), open.height()))),
                      gfx::UnionRects(card, open));
  }
  // The one zone onto a row: opening from its card the first time, then
  // gliding from side to side as a whole.
  gfx::RectF SingleZone() const {
    const int side = OpenSide();
    if (!glide_from_)
      return Zone(side);
    const double t = gfx::Tween::CalculateValue(
        gfx::Tween::ACCEL_LIN_DECEL_100,
        spring_.is_animating() ? spring_.GetCurrentValue() : 1.0);
    const gfx::RectF open = Open(side);
    return gfx::Tween::RectFValueBetween(t, *glide_from_, open);
  }
  // The bounce stays inside the page, with room for the dashed edge.
  gfx::RectF InsidePage(const gfx::RectF& zone, const gfx::RectF& rest) const {
    gfx::RectF page(GetLocalBounds());
    page.Inset(2);
    const float left = -Bounded(-zone.x(), -rest.x(), -page.x());
    const float top = -Bounded(-zone.y(), -rest.y(), -page.y());
    const float right = Bounded(zone.right(), rest.right(), page.right());
    const float bottom = Bounded(zone.bottom(), rest.bottom(), page.bottom());
    return gfx::RectF(left, top, std::max(1.f, right - left), std::max(1.f, bottom - top));
  }
  void PaintZone(gfx::Canvas* canvas, int side, const gfx::RectF& zone, float lit) {
    const float radius = std::min(frame_metrics::CardRadius() + 4.f, zone.height() / 2);
    const SkColor ink = dark_ ? SK_ColorWHITE : SK_ColorBLACK;
    const SkColor ground = dark_ ? SkColorSetRGB(0x1C, 0x1C, 0x1E) : SkColorSetRGB(0xF5, 0xF5, 0xF7);
    // A quiet glass card at rest, the theme's light through it when open.
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SkColorSetA(
        color_utils::AlphaBlend(accent_, ground, static_cast<SkAlpha>(lit * (dark_ ? 0x47 : 0x33))),
        dark_ ? 0xD9 : 0xE6));
    canvas->DrawRoundRect(zone, radius, fill);
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1.5f);
    const float dash[] = {6, 5};
    edge.setPathEffect(cc::PathEffect::MakeDash(dash, 2, 0));
    edge.setColor(color_utils::AlphaBlend(accent_, SkColorSetA(ink, 0x59),
                                          static_cast<SkAlpha>(lit * 255)));
    gfx::RectF line = zone;
    line.Inset(0.75f);
    canvas->DrawRoundRect(line, radius - 0.75f, edge);

    // The split mark, or the tab's own icon once the side is open; then the
    // side's name, and the tab's under it when open.
    const SkColor text = color_utils::AlphaBlend(
        dark_ ? color_utils::AlphaBlend(SK_ColorWHITE, accent_, SkAlpha{0x66})
              : color_utils::AlphaBlend(SK_ColorBLACK, accent_, SkAlpha{0x40}),
        SkColorSetA(ink, 0xB3), static_cast<SkAlpha>(lit * 255));
    const gfx::FontList label_font = gfx::FontList().DeriveWithSizeDelta(0).DeriveWithWeight(
        gfx::Font::Weight::MEDIUM);
    const gfx::FontList title_font = gfx::FontList().DeriveWithSizeDelta(-1);
    const std::u16string label = l10n_util::GetStringUTF16(
        stacked_ ? (side == 0 ? IDS_AUX_SPLIT_ABOVE : IDS_AUX_SPLIT_BELOW)
                 : (side == 0 ? IDS_AUX_SPLIT_ADD_LEFT : IDS_AUX_SPLIT_ADD_RIGHT));
    constexpr int kMark = 24, kGap = 8;
    const int text_width = std::max(0, static_cast<int>(zone.width()) - 24);
    const int label_height = label_font.GetHeight() *
        (gfx::GetStringWidth(label, label_font) <= text_width ? 1 : 2);
    const bool show_title = lit > 0.5f && !title_.empty() &&
        zone.height() >= kMark + kGap + label_height + title_font.GetHeight() + 20;
    const int content = kMark + kGap + label_height + (show_title ? title_font.GetHeight() + 4 : 0);
    if (zone.height() < content + 16) {
      if (zone.height() >= label_height)
        canvas->DrawStringRectWithFlags(
            label, label_font, text,
            gfx::Rect(zone.x() + 12, zone.CenterPoint().y() - label_height / 2,
                      text_width, label_height),
            gfx::Canvas::TEXT_ALIGN_CENTER | gfx::Canvas::MULTI_LINE);
      return;
    }
    const gfx::PointF center = zone.CenterPoint();
    int y = static_cast<int>(center.y() - content / 2.f);
    const gfx::Rect mark(static_cast<int>(center.x()) - kMark / 2, y, kMark, kMark);
    if (lit > 0.5f && !image_.IsEmpty()) {
      canvas->DrawImageInt(image_.Rasterize(GetColorProvider()), 0, 0, image_.Size().width(),
                           image_.Size().height(), mark.x(), mark.y(), kMark, kMark, true);
    } else {
      // Fill the pane this zone adds.
      cc::PaintFlags glyph;
      glyph.setAntiAlias(true);
      const gfx::RectF frame(mark.x() + 1, mark.y() + 4, kMark - 2, kMark - 8);
      gfx::RectF half = frame;
      if (stacked_) {
        half.set_height(frame.height() / 2 - 1.5f);
        if (side == 1) half.set_y(frame.bottom() - half.height());
      } else {
        half.set_width(frame.width() / 2 - 1.5f);
        if (side == 1) half.set_x(frame.right() - half.width());
      }
      glyph.setColor(text);
      canvas->DrawRoundRect(half, 2.5f, glyph);
      glyph.setStyle(cc::PaintFlags::kStroke_Style);
      glyph.setStrokeWidth(1.5f);
      gfx::RectF outline = frame;
      outline.Inset(0.75f);
      canvas->DrawRoundRect(outline, 3.5f, glyph);
    }
    y += kMark + kGap;
    const int x = static_cast<int>(center.x()) - text_width / 2;
    canvas->DrawStringRectWithFlags(
        label, label_font, text, gfx::Rect(x, y, text_width, label_height),
        gfx::Canvas::TEXT_ALIGN_CENTER | gfx::Canvas::MULTI_LINE);
    if (show_title) {
      y += label_height + 4;
      canvas->DrawStringRectWithFlags(
          title_, title_font, SkColorSetA(ink, 0x99),
          gfx::Rect(x, y, text_width, title_font.GetHeight()), gfx::Canvas::TEXT_ALIGN_CENTER);
    }
  }

  const SkColor accent_;
  const bool dark_;
  std::u16string title_;
  ui::ImageModel image_;
  gfx::Rect pane_;
  bool both_ = true;
  bool stacked_ = false;
  bool shown_ = false;
  // Where the one zone onto a row set off from when it changed sides.
  std::optional<gfx::RectF> glide_from_;
  std::array<double, 2> from_ = {0, 0};
  std::array<double, 2> target_ = {0, 0};
  gfx::LinearAnimation spring_{this};
};

BEGIN_METADATA(SplitDropZones)
END_METADATA

}  // namespace

SplitDropPreview::SplitDropPreview() = default;
SplitDropPreview::~SplitDropPreview() = default;

void SplitDropPreview::Show(BrowserWindowInterface& browser,
                            MultiContentsView& panes,
                            const std::u16string& title,
                            const ui::ImageModel& image,
                            bool leading,
                            std::optional<gfx::Point> point,
                            bool stacked) {
  // It covers the page that divides and draws the tab's pane in it, both
  // taken from the layout the split itself will use.
  gfx::Rect bounds = panes.GetAuxSplitDropTarget(point);
  gfx::Rect pane = panes.GetAuxSplitDropBounds(leading, point, stacked);
  views::View::ConvertRectToScreen(&panes, &bounds);
  views::View::ConvertRectToScreen(&panes, &pane);
  pane.Offset(-bounds.OffsetFromOrigin());
  if (!widget_) {
    views::Widget* const parent = panes.GetWidget();
    if (!parent) {
      return;
    }
    const bool dark =
        parent->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    widget_ = std::make_unique<views::Widget>();
    views::Widget::InitParams params(
        views::Widget::InitParams::CLIENT_OWNS_WIDGET,
        views::Widget::InitParams::TYPE_POPUP);
    params.parent = parent->GetNativeView();
    params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
    params.activatable = views::Widget::InitParams::Activatable::kNo;
    params.accept_events = false;
    params.shadow_type = views::Widget::InitParams::ShadowType::kNone;
    params.bounds = bounds;
    params.name = "AuxSplitDropPreview";
    widget_->Init(std::move(params));
    widget_
        ->SetContentsView(std::make_unique<SplitDropZones>(
            SplitDropAccent(browser, dark), dark))
        ->FadeIn();
    widget_->ShowInactive();
  }
  if (widget_->GetWindowBoundsInScreen() != bounds) {
    widget_->SetBounds(bounds);
  }
  static_cast<SplitDropZones*>(widget_->GetContentsView())
      ->Set(title, image, stacked ? leading : leading != base::i18n::IsRTL(),
            pane, /*both=*/point.has_value(), stacked);
}

void SplitDropPreview::Hide() {
  widget_.reset();
}

}  // namespace aux
