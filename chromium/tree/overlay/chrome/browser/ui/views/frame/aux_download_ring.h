// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_RING_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_RING_H_

#include <string>

#include "base/memory/raw_ptr.h"
#include "base/time/time.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/views/animation/animation_delegate_views.h"

namespace gfx {
class Canvas;
class PointF;
}  // namespace gfx
namespace views {
class View;
}

namespace aux {

// A finished download's check stays this long before the arrow is back.
inline constexpr base::TimeDelta kDownloadDoneShown = base::Milliseconds(1600);

// What a Downloads button draws over its glyph, wherever the button is (the
// sidebar's footer, Little Aux's bar): a ring while downloads run, filled to
// their progress or a quarter turning when no size is known, and a dot for a
// finished one not looked at yet. One drawing, so the two never drift apart.
class DownloadRing final : public views::AnimationDelegateViews {
 public:
  // `host` is the button, which owns this and is repainted as the ring changes.
  explicit DownloadRing(views::View* host);
  DownloadRing(const DownloadRing&) = delete;
  DownloadRing& operator=(const DownloadRing&) = delete;
  ~DownloadRing() override;

  // `count` downloads run, `percentage` done when `certain`; with none, a
  // finished one is still `unseen`.
  void Set(int count, int percentage, bool certain, bool unseen);
  // Whether there is anything to draw.
  bool shown() const { return count_ || unseen_; }
  // What the button says under the pointer in this state.
  std::u16string Tooltip() const;
  // Around `center`, in the button's coordinates: the ring in `ink`, the dot
  // in `accent`.
  void Paint(gfx::Canvas* canvas, const gfx::PointF& center, SkColor ink, SkColor accent) const;

 private:
  float Percentage() const;
  void UpdateMotion();
  void AnimationProgressed(const gfx::Animation*) override;
  void AnimationEnded(const gfx::Animation*) override;
  void OnViewVisibilityChanged(views::View*, views::View*, bool visible) override;

  const raw_ptr<views::View> host_;
  gfx::LinearAnimation motion_{this};
  int count_ = 0;
  int percentage_ = 0;
  bool certain_ = true;
  bool unseen_ = false;
  float from_percentage_ = 0;
};

// The button takes a download's chip as it lands, with a small bounce.
void BounceDownloadsButton(views::View& button);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_RING_H_
