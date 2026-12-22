// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_download_fly.h"

#include <algorithm>
#include <cmath>
#include <utility>

#include "base/functional/callback.h"

#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/download/download_started_animation_views.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_provider.h"
#include "ui/display/screen.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/image/image_skia_operations.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/view.h"

namespace aux {
namespace {

constexpr int kChipRadius = 15;
constexpr int kGlyphSize = 16;
// The chip fades in over the first part of its way and out over the last.
constexpr double kAppearUntil = 0.14;
constexpr double kLandFrom = 0.82;
// The arc's lift over the straight line, as a share of its length, and the most it is.
constexpr double kLift = 0.18;
constexpr int kMostLift = 120;

class Fly final : public DownloadStartedAnimationViews,
                  public views::AnimationDelegateViews {
  METADATA_HEADER(Fly, DownloadStartedAnimationViews)

 public:
  Fly(content::WebContents* contents,
      const views::View& target,
      base::OnceClosure landed,
      std::optional<gfx::Point> landing)
      : DownloadStartedAnimationViews(contents, kDownloadFly, Chip(target)),
        views::AnimationDelegateViews(this),
        start_(Start(contents)),
        end_(landing.value_or(target.GetBoundsInScreen().CenterPoint())),
        landed_(std::move(landed)) {
    // The base class started the animation as it created the popup. Attach
    // its existing timeline to the compositor and settle on the final frame.
    gfx::Animation::set_delegate(this);
    AnimationContainerWasSet(gfx::Animation::container());
  }

 private:
  // The toolbar's own surface and ink, so the chip reads as part of the window over any page.
  static ui::ImageModel Chip(const views::View& target) {
    const auto* colors = target.GetColorProvider();
    return ui::ImageModel::FromImageSkia(gfx::ImageSkiaOperations::CreateImageWithCircleBackground(
        kChipRadius, colors->GetColor(kColorToolbar),
        gfx::CreateVectorIcon(kDownloadIcon, kGlyphSize, colors->GetColor(kColorToolbarButtonIcon))));
  }
  static gfx::Point Start(content::WebContents* contents) {
    const gfx::Rect page = contents->GetContainerBounds();
    const gfx::Point pointer = display::Screen::Get()->GetCursorScreenPoint();
    return page.Contains(pointer) ? pointer : page.CenterPoint();
  }
  gfx::Point Center() const { return DownloadFlyPoint(start_, end_, GetCurrentValue()); }

  // DownloadStartedAnimationViews:
  int GetX() const override { return Center().x() - kChipRadius; }
  int GetY() const override { return Center().y() - kChipRadius; }
  float GetOpacity() const override {
    const double at = GetCurrentValue();
    if (at >= kAppearUntil && at <= kLandFrom) return 1.f;
    return gfx::Tween::CalculateValue(
        gfx::Tween::SMOOTH_IN_OUT,
        at < kAppearUntil ? at / kAppearUntil : (1 - at) / (1 - kLandFrom));
  }
  void AnimationEnded(const gfx::Animation*) override {
    std::move(landed_).Run();
  }

  const gfx::Point start_;
  const gfx::Point end_;
  base::OnceClosure landed_;
};

BEGIN_METADATA(Fly)
END_METADATA

}  // namespace

gfx::Point DownloadFlyPoint(const gfx::Point& start, const gfx::Point& end, double progress) {
  const double t = gfx::Tween::CalculateValue(gfx::Tween::SMOOTH_IN_OUT, std::clamp(progress, 0.0, 1.0));
  const double dx = end.x() - start.x(), dy = end.y() - start.y();
  // A quadratic curve whose control point sits over the middle of the line.
  const double lift = std::min<double>(kMostLift, kLift * std::hypot(dx, dy));
  const double cx = start.x() + dx / 2, cy = start.y() + dy / 2 - lift;
  const double a = (1 - t) * (1 - t), b = 2 * (1 - t) * t, c = t * t;
  return gfx::Point(static_cast<int>(std::lround(a * start.x() + b * cx + c * end.x())),
                    static_cast<int>(std::lround(a * start.y() + b * cy + c * end.y())));
}

bool ShowAuxDownloadFly(content::WebContents* contents,
                        const views::View& target,
                        base::OnceClosure landed,
                        std::optional<gfx::Point> landing) {
  // A too-small viewport causes the base constructor to return before a
  // widget can own the image. In that case just announce the download.
  if (!contents || !target.IsDrawn() || gfx::Animation::PrefersReducedMotion() ||
      contents->GetContainerBounds().height() < 2 * kChipRadius) {
    return false;
  }
  new Fly(contents, target, std::move(landed), landing);
  return true;
}

}  // namespace aux
