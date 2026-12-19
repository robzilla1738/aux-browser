// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_cross_section_drag_preview.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <utility>
#include "base/auto_reset.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "third_party/skia/include/core/SkClipOp.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rrect_f.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/gfx/geometry/transform_util.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/shadow_value.h"
#include "ui/gfx/skia_paint_util.h"
#include "ui/gfx/text_constants.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/style/typography.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {
// How far the card's shadow reaches past it; the view is this much larger all
// round, so the shadow is never cut off.
constexpr int kShadowReach = 16;
// How far past the sidebar's side edges the card may hang as it follows.
constexpr int kOverhang = 16;
// The lifted card is this much larger than the row it came from.
constexpr double kLiftScale = 0.02;
// A lifted row blurs the rows it passes over, as the tab list's own does.
constexpr float kBlur = 24.f;
constexpr int kIcon = 16;
constexpr base::TimeDelta kShapeTime = base::Milliseconds(170);
constexpr base::TimeDelta kLiftTime = base::Milliseconds(120);
constexpr base::TimeDelta kSettleTime = base::Milliseconds(240);
constexpr base::TimeDelta kReturnTime = base::Milliseconds(200);

bool Dark(const views::View& view) {
  return view.GetWidget() && view.GetWidget()->GetColorMode() ==
      ui::ColorProviderKey::ColorMode::kDark;
}
// Reduce Motion: every change is placed, none is animated.
bool Moves() {
  return gfx::Animation::ShouldRenderRichAnimation() &&
         !gfx::Animation::PrefersReducedMotion();
}
double MorphOf(CrossSectionDragPreview::Shape shape) {
  return shape == CrossSectionDragPreview::Shape::kRow ? 1 : 0;
}
int Between(double value, int from, int to) {
  return from + static_cast<int>(std::lround(value * (to - from)));
}
}  // namespace

CrossSectionDragPreview::CrossSectionDragPreview() {
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  layer()->SetBackgroundBlur(kBlur);
  SetCanProcessEventsWithinSubtree(false);
  image_ = AddChildView(std::make_unique<views::ImageView>());
  image_->SetImageSize(gfx::Size(kIcon, kIcon));
  // The row's own title: the list rows' font, a size up from the context's.
  label_ = AddChildView(std::make_unique<views::Label>(
      u"", views::style::CONTEXT_LABEL, views::style::STYLE_PRIMARY));
  label_->SetFontList(label_->font_list().DeriveWithSizeDelta(2));
  label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label_->SetElideBehavior(gfx::FADE_TAIL);
  label_->SetAutoColorReadabilityEnabled(false);
  label_->SetSubpixelRenderingEnabled(false);
  label_->SetPaintToLayer();
  label_->layer()->SetFillsBoundsOpaquely(false);
  shape_.SetSlideDuration(kShapeTime);
  shape_.SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
  lift_.SetSlideDuration(kLiftTime);
  lift_.SetTweenType(gfx::Tween::EASE_OUT);
  SetVisible(false);
}
CrossSectionDragPreview::~CrossSectionDragPreview() = default;

void CrossSectionDragPreview::SetContent(const std::u16string& title,
                                         const ui::ImageModel& image) {
  if (label_->GetText() != title) label_->SetText(title);
  if (image_->GetImageModel() != image) image_->SetImage(image);
}

void CrossSectionDragPreview::Begin(Mode mode, const gfx::Rect& card,
                                    double morph, bool lifted) {
  // A card still landing from the drag before has landed.
  if (auto landed = std::move(landed_)) std::move(landed).Run();
  base::AutoReset<bool> retargeting(&retargeting_, true);
  flight_.Stop();
  shape_.Reset(1);
  lift_.Reset(lifted ? 1 : 0);
  mode_ = mode;
  card_ = from_card_ = to_card_ = card;
  morph_ = from_morph_ = to_morph_ = morph;
  layer()->GetAnimator()->StopAnimating();
  layer()->SetOpacity(1.f);
  SetVisible(true);
}

void CrossSectionDragPreview::Update(
    const std::u16string& title, const ui::ImageModel& image,
    const gfx::Rect& source_bounds, const gfx::Rect& target_bounds,
    bool target_is_pinned_tile) {
  SetContent(title, image);
  const double target = target_is_pinned_tile ? 0 : 1;
  if (mode_ != Mode::kSlide) {
    Begin(Mode::kSlide, source_bounds, 1 - target, true);
  } else if (to_morph_ == target) {
    if (to_card_ == target_bounds) return;
    to_card_ = target_bounds;
    // Moving the same destination while animating does not restart the clock.
    if (shape_.is_animating()) return;
    card_ = to_card_;
    Place();
    return;
  }
  from_card_ = card_;
  to_card_ = target_bounds;
  from_morph_ = morph_;
  to_morph_ = target;
  {
    base::AutoReset<bool> retargeting(&retargeting_, true);
    shape_.Reset(Moves() ? 0 : 1);
  }
  if (Moves()) shape_.Show();
  Apply();
}

void CrossSectionDragPreview::Carry(
    const std::u16string& title, const ui::ImageModel& image,
    const gfx::Rect& source_bounds, Shape source_shape,
    const gfx::Point& pointer, Shape shape, const gfx::Size& size) {
  if (!parent()) return;
  SetContent(title, image);
  gfx::Point local = pointer;
  views::View::ConvertPointFromScreen(parent(), &local);
  if (mode_ != Mode::kCarry) {
    const gfx::Rect source = views::View::ConvertRectFromScreen(parent(), source_bounds);
    Begin(Mode::kCarry, source, MorphOf(source_shape), false);
    grab_ = drag_math::GrabAt(source, local);
    if (Moves()) lift_.Show();
    else lift_.Reset(1);
  }
  pointer_ = local;
  if (to_morph_ != MorphOf(shape) || to_card_.size() != size) {
    from_card_ = card_;
    from_morph_ = morph_;
    to_card_.set_size(size);
    to_morph_ = MorphOf(shape);
    {
      base::AutoReset<bool> retargeting(&retargeting_, true);
      shape_.Reset(Moves() ? 0 : 1);
    }
    if (Moves()) shape_.Show();
  }
  Apply();
}

void CrossSectionDragPreview::Settle(const gfx::Rect& slot, Shape shape,
                                     base::OnceClosure landed) {
  Land(slot, shape, true, std::move(landed));
}
void CrossSectionDragPreview::Return(const gfx::Rect& origin, Shape shape,
                                     base::OnceClosure landed) {
  Land(origin, shape, false, std::move(landed));
}

void CrossSectionDragPreview::Land(const gfx::Rect& target, Shape shape,
                                   bool spring, base::OnceClosure landed) {
  if (mode_ == Mode::kHidden || !parent() || !Moves()) {
    Hide();
    if (landed) std::move(landed).Run();
    return;
  }
  if (auto previous = std::move(landed_)) std::move(previous).Run();
  {
    base::AutoReset<bool> retargeting(&retargeting_, true);
    flight_.Stop();
    // The shape holds where it stands; the landing turns it the rest of the way.
    shape_.Stop();
  }
  mode_ = Mode::kLand;
  from_card_ = card_;
  to_card_ = views::View::ConvertRectFromScreen(parent(), target);
  from_morph_ = morph_;
  to_morph_ = MorphOf(shape);
  spring_ = spring;
  landed_ = std::move(landed);
  // It comes down as it lands: the shadow and the little it grew ease away.
  lift_.Hide();
  flight_.SetDuration(spring ? kSettleTime : kReturnTime);
  flight_.Start();
  Apply();
}

void CrossSectionDragPreview::SetShown(float opacity) {
  if (mode_ != Mode::kCarry || layer()->GetTargetOpacity() == opacity) return;
  if (!Moves()) {
    layer()->GetAnimator()->StopAnimating();
    layer()->SetOpacity(opacity);
    return;
  }
  ui::ScopedLayerAnimationSettings settings(layer()->GetAnimator());
  settings.SetTransitionDuration(kLiftTime);
  settings.SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET);
  layer()->SetOpacity(opacity);
}

void CrossSectionDragPreview::Hide() {
  mode_ = Mode::kHidden;
  {
    base::AutoReset<bool> retargeting(&retargeting_, true);
    flight_.Stop();
    shape_.Stop();
    lift_.Stop();
  }
  SetVisible(false);
  if (auto landed = std::move(landed_)) std::move(landed).Run();
}

gfx::Rect CrossSectionDragPreview::CardRect() const {
  return gfx::Rect(kShadowReach, kShadowReach, card_.width(), card_.height());
}

float CrossSectionDragPreview::Radius() const {
  const double radius = frame_metrics::TileRadius() +
      morph_ * (frame_metrics::RowRadius() - frame_metrics::TileRadius());
  return std::min<float>(radius, card_.height() / 2.f);
}

void CrossSectionDragPreview::Apply() {
  if (!parent()) return;
  switch (mode_) {
    case Mode::kHidden:
      return;
    case Mode::kSlide: {
      const double value = shape_.GetCurrentValue();
      card_ = gfx::Tween::RectValueBetween(value, from_card_, to_card_);
      morph_ = gfx::Tween::DoubleValueBetween(value, from_morph_, to_morph_);
      break;
    }
    case Mode::kCarry: {
      const double value = shape_.GetCurrentValue();
      morph_ = gfx::Tween::DoubleValueBetween(value, from_morph_, to_morph_);
      const gfx::Size size(Between(value, from_card_.width(), to_card_.width()),
                           Between(value, from_card_.height(), to_card_.height()));
      gfx::Rect limits = parent()->GetLocalBounds();
      limits.Outset(gfx::Outsets::VH(0, kOverhang));
      card_ = drag_math::CarriedBounds(pointer_, grab_, size, limits);
      break;
    }
    case Mode::kLand: {
      const double time = flight_.GetCurrentValue();
      // The spring passes its slot a little and comes back; a return eases in.
      const double way = spring_ ? drag_math::SettleSpring(time)
          : gfx::Tween::CalculateValue(gfx::Tween::FAST_OUT_SLOW_IN, time);
      const double shape = std::clamp(way, 0., 1.);
      morph_ = gfx::Tween::DoubleValueBetween(shape, from_morph_, to_morph_);
      card_ = gfx::Rect(Between(way, from_card_.x(), to_card_.x()),
                        Between(way, from_card_.y(), to_card_.y()),
                        Between(shape, from_card_.width(), to_card_.width()),
                        Between(shape, from_card_.height(), to_card_.height()));
      break;
    }
  }
  Place();
}

void CrossSectionDragPreview::Place() {
  gfx::Rect bounds = card_;
  bounds.Outset(kShadowReach);
  bounds.set_x(parent()->GetMirroredXWithWidthInView(bounds.x(), bounds.width()));
  const bool resized = bounds.size() != size();
  SetBoundsRect(bounds);
  const double lift = lift_.GetCurrentValue();
  if (!resized && morph_ == drawn_morph_ && lift == drawn_lift_) return;
  drawn_morph_ = morph_;
  drawn_lift_ = lift;
  layer()->SetBackdropFilterBounds(gfx::RRectF(gfx::RectF(CardRect()), Radius()));
  gfx::Transform grown;
  grown.Scale(1 + kLiftScale * lift, 1 + kLiftScale * lift);
  SetTransform(gfx::TransformAboutPivot(
      gfx::PointF(bounds.width() / 2.f, bounds.height() / 2.f), grown));
  InvalidateLayout();
  SchedulePaint();
}

void CrossSectionDragPreview::Layout(PassKey) {
  // The icon goes from a tile's centre to a row's leading edge; the title
  // fades in beside it.
  const gfx::Rect card = CardRect();
  const int inset = frame_metrics::RowTextInset();
  const int centered = card.x() + (card.width() - kIcon) / 2;
  image_->SetBounds(Between(morph_, centered, card.x() + inset),
                    card.y() + (card.height() - kIcon) / 2, kIcon, kIcon);
  label_->SetBounds(card.x() + inset + kIcon + 8, card.y(),
                    std::max(0, card.width() - 2 * inset - kIcon - 8),
                    std::max(0, card.height()));
  label_->layer()->SetOpacity(static_cast<float>(morph_));
}

void CrossSectionDragPreview::OnPaint(gfx::Canvas* canvas) {
  if (!GetColorProvider() || card_.IsEmpty()) return;
  const bool dark = Dark(*this);
  const gfx::RectF card(CardRect());
  const float radius = Radius();
  if (const double lift = lift_.GetCurrentValue(); lift > 0) {
    // Only what falls outside the card: under its see-through fill the
    // shadow's own darkness would show.
    gfx::ScopedCanvas scoped(canvas);
    canvas->sk_canvas()->clipPath(gfx::ContinuousRoundRectPath(card, radius),
                                  SkClipOp::kDifference, /*doAntiAlias=*/true);
    gfx::ShadowValues shadows;
    for (const auto& shadow : PopupSurfaceShadow(GetPopupSurface(*this)))
      shadows.emplace_back(shadow.offset(), shadow.blur(),
          SkColorSetA(shadow.color(), static_cast<SkAlpha>(
              std::lround(SkColorGetA(shadow.color()) * lift))));
    cc::PaintFlags shade;
    shade.setAntiAlias(true);
    shade.setColor(SK_ColorBLACK);
    shade.setLooper(gfx::CreateShadowDrawLooper(shadows));
    canvas->DrawRoundRect(card, radius, shade);
  }
  // The lifted row's card: a raised fill with a hairline edge.
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(dark ? 0x38fafafa : 0xd9ffffff);
  canvas->DrawRoundRect(card, radius, flags);
  flags.setStyle(cc::PaintFlags::kStroke_Style);
  flags.setStrokeWidth(1);
  flags.setColor(SidebarInk(*this, dark ? 0x33fafafa : 0x290a0a0a));
  gfx::RectF edge = card;
  edge.Inset(0.5f);
  canvas->DrawRoundRect(edge, std::max(0.f, radius - 0.5f), flags);
}

void CrossSectionDragPreview::OnThemeChanged() {
  views::View::OnThemeChanged();
  // The ink of the row in hand: a selected row's.
  label_->SetEnabledColor(SidebarInk(*this, Dark(*this) ? 0xfffafafa : 0xff0a0a0a));
  SchedulePaint();
}

void CrossSectionDragPreview::AnimationProgressed(const gfx::Animation*) {
  if (!retargeting_) Apply();
}
void CrossSectionDragPreview::AnimationEnded(const gfx::Animation* animation) {
  if (retargeting_) return;
  if (animation == &flight_ && mode_ == Mode::kLand) {
    Hide();
    return;
  }
  Apply();
}
void CrossSectionDragPreview::AnimationCanceled(const gfx::Animation* animation) {
  AnimationEnded(animation);
}
BEGIN_METADATA(CrossSectionDragPreview)
END_METADATA
}  // namespace aux
