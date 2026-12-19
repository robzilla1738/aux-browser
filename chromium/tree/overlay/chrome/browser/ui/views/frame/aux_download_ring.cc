// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_download_ring.h"

#include <algorithm>

#include "base/i18n/rtl.h"
#include "cc/paint/paint_flags.h"
#include "chrome/grit/generated_resources.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "third_party/skia/include/core/SkRect.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/views/animation/animation_builder.h"
#include "ui/views/view.h"

namespace aux {
namespace {
// The ring sits inside the footer button's 28: where a download is without
// opening the list.
constexpr float kRingRadius = 11.25f;
constexpr float kRingStroke = 1.5f;
// With no size known the quarter ring turns once every 900 ms.
constexpr float kRingQuarter = 90;
constexpr base::TimeDelta kTurn = base::Milliseconds(900);
constexpr base::TimeDelta kProgressEase = base::Milliseconds(180);
}  // namespace

DownloadRing::DownloadRing(views::View* host)
    : views::AnimationDelegateViews(host), host_(host) {}
DownloadRing::~DownloadRing() = default;

void DownloadRing::Set(int count, int percentage, bool certain, bool unseen) {
  const bool changed = count_ != count || certain_ != certain ||
                       (certain && percentage_ != percentage);
  if (changed) {
    from_percentage_ = count_ && certain_ ? Percentage() : percentage;
    motion_.Stop();
  }
  count_ = count;
  percentage_ = percentage;
  certain_ = certain;
  unseen_ = unseen;
  UpdateMotion();
  host_->SchedulePaint();
}

float DownloadRing::Percentage() const {
  if (!motion_.is_animating()) return percentage_;
  return gfx::Tween::FloatValueBetween(
      gfx::Tween::CalculateValue(gfx::Tween::EASE_OUT, motion_.GetCurrentValue()),
      from_percentage_, percentage_);
}

void DownloadRing::UpdateMotion() {
  if (!count_ || !host_->IsDrawn() || gfx::Animation::PrefersReducedMotion() ||
      !gfx::Animation::ShouldRenderRichAnimation()) {
    motion_.Stop();
    from_percentage_ = percentage_;
    return;
  }
  if (motion_.is_animating() || (certain_ && from_percentage_ == percentage_)) return;
  motion_.SetDuration(certain_ ? kProgressEase : kTurn);
  motion_.Start();
}

void DownloadRing::AnimationProgressed(const gfx::Animation*) {
  host_->SchedulePaint();
}

void DownloadRing::AnimationEnded(const gfx::Animation*) {
  from_percentage_ = percentage_;
  if (!certain_) UpdateMotion();
}

void DownloadRing::OnViewVisibilityChanged(views::View*, views::View*, bool) {
  UpdateMotion();
}

std::u16string DownloadRing::Tooltip() const {
  return count_ ? l10n_util::GetPluralStringFUTF16(IDS_DOWNLOAD_BUBBLE_TOOLTIP_IN_PROGRESS_COUNT, count_)
                : l10n_util::GetStringUTF16(unseen_ ? IDS_TOOLTIP_DOWNLOAD_ICON_NEW_DOWNLOAD
                                                    : IDS_TOOLTIP_DOWNLOAD_ICON);
}

void DownloadRing::Paint(gfx::Canvas* canvas, const gfx::PointF& center, SkColor ink, SkColor accent) const {
  if (!shown()) return;
  if (count_) {
    cc::PaintFlags stroke;
    stroke.setAntiAlias(true);
    stroke.setStyle(cc::PaintFlags::kStroke_Style);
    stroke.setStrokeWidth(kRingStroke);
    stroke.setStrokeCap(cc::PaintFlags::kRound_Cap);
    stroke.setColor(SkColorSetA(ink, 0x33));
    canvas->DrawCircle(center, kRingRadius, stroke);
    const SkRect ring = SkRect::MakeLTRB(center.x() - kRingRadius, center.y() - kRingRadius,
                                         center.x() + kRingRadius, center.y() + kRingRadius);
    stroke.setColor(ink);
    // From the top, clockwise; a download just begun still shows a mark.
    const float angle = !certain_ && motion_.is_animating()
                            ? 360.f * motion_.GetCurrentValue()
                            : 0.f;
    const float sweep = certain_ ? std::clamp(Percentage(), 2.f, 100.f) * 3.6f
                                 : kRingQuarter;
    canvas->DrawPath(SkPathBuilder().addArc(ring, -90 + angle, sweep).detach(), stroke);
  } else {
    // A finished one not looked at yet: the dot the Agent's mark shows for an unread reply.
    cc::PaintFlags dot;
    dot.setAntiAlias(true);
    dot.setColor(accent);
    canvas->DrawCircle(
        gfx::PointF(center.x() + (base::i18n::IsRTL() ? -8 : 8), center.y() - 8),
        3, dot);
  }
}

void BounceDownloadsButton(views::View& button) {
  if (!button.IsDrawn() || gfx::Animation::PrefersReducedMotion()) return;
  if (!button.layer()) {
    button.SetPaintToLayer();
    button.layer()->SetFillsBoundsOpaquely(false);
  }
  gfx::Transform big;
  big.Translate(button.width() / 2.f, button.height() / 2.f);
  big.Scale(1.18f, 1.18f);
  big.Translate(-button.width() / 2.f, -button.height() / 2.f);
  views::AnimationBuilder()
      .SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET)
      .Once()
      .SetDuration(base::Milliseconds(80))
      .SetTransform(button.layer(), big, gfx::Tween::EASE_OUT)
      .Then()
      .SetDuration(base::Milliseconds(190))
      .SetTransform(button.layer(), gfx::Transform(), gfx::Tween::ACCEL_20_DECEL_100);
}

}  // namespace aux
