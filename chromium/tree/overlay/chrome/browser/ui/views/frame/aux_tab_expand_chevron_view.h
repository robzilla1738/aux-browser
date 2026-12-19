// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_EXPAND_CHEVRON_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_EXPAND_CHEVRON_VIEW_H_

#include "base/time/time.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/controls/image_view.h"

namespace aux {
// The caller owns expansion state and updates the chevron when it changes.
// The turn runs on the compositor's frames (AnimationDelegateViews), so it
// keeps pace with a 120 Hz display.
class AuxTabExpandChevronView : public views::ImageView,
                               public views::AnimationDelegateViews {
  METADATA_HEADER(AuxTabExpandChevronView, views::ImageView)
 public:
  enum class Foreground { kSecondary, kMuted, kPrimary };
  explicit AuxTabExpandChevronView(bool expanded = true,
      Foreground foreground = Foreground::kSecondary);
  ~AuxTabExpandChevronView() override;
  // Turns to `expanded`; without `animate` it is there at once, for a state
  // that is being applied (a row or section first shown, a Space switched to)
  // rather than toggled.
  void SetExpanded(bool expanded, bool animate = true);
  void SetForeground(Foreground foreground);
  // How the turn moves, to match what it turns with (a folder's rows).
  void SetMotion(base::TimeDelta duration, gfx::Tween::Type tween);
  void OnPaint(gfx::Canvas* canvas) override;
 protected:
  void OnThemeChanged() override;
 private:
  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation*) override;
  void UpdateImage();
  bool expanded_;
  Foreground foreground_;
  gfx::SlideAnimation animation_{this};
};
}  // namespace aux
#endif
