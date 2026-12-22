// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SINCE_VISIT_PILL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SINCE_VISIT_PILL_H_

#include "chrome/browser/ui/views/frame/aux_display_clock.h"
#include "base/callback_list.h"
#include "base/memory/raw_ptr.h"
#include "components/prefs/pref_change_registrar.h"
#include "content/public/browser/web_contents_observer.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/views/view.h"

class Profile;

namespace views {
class BoxLayout;
class Button;
class ImageButton;
class Label;
}  // namespace views

namespace aux {

// The address field shows the "Updated" pill when a tracked page
// changed since the last visit. Pressed, the page dims what is unchanged and marks what is new, and
// the pill reads "2 of 5" with buttons to step through the changes; pressed again, it clears.
// The location bar places it with the other trailing controls and shows it while ShouldShow().
class AuxSinceVisitPill final : public views::View,
                                public content::WebContentsObserver,
                                public gfx::AnimationDelegate {
  METADATA_HEADER(AuxSinceVisitPill, views::View)

 public:
  AuxSinceVisitPill();
  AuxSinceVisitPill(const AuxSinceVisitPill&) = delete;
  AuxSinceVisitPill& operator=(const AuxSinceVisitPill&) = delete;
  ~AuxSinceVisitPill() override;

  // The tab the field shows. Follows its state from then on.
  void SetWebContents(content::WebContents* contents);
  bool ShouldShow() const;

  // views::View:
  void OnThemeChanged() override;
  void OnPaintBackground(gfx::Canvas* canvas) override;

 private:
  void Update();
  void Press(int command);
  SkColor Ink() const;
  SkColor Accent() const;

  // content::WebContentsObserver:
  void WebContentsDestroyed() override;
  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override;

  raw_ptr<views::Button> toggle_ = nullptr;
  raw_ptr<views::BoxLayout> toggle_layout_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::ImageButton> previous_ = nullptr;
  raw_ptr<views::ImageButton> next_ = nullptr;
  gfx::SlideAnimation hover_{this};
  aux::DisplayClock clock_{*this, {raw_ref<gfx::Animation>(hover_)}};
  base::CallbackListSubscription state_;
  base::CallbackListSubscription hovered_;
  // Since last visit's switch (aux_experiments.h), for the tab's profile.
  raw_ptr<Profile> switch_profile_ = nullptr;
  PrefChangeRegistrar switch_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SINCE_VISIT_PILL_H_
