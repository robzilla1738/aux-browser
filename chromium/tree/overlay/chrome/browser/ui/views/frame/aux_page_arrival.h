// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PAGE_ARRIVAL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PAGE_ARRIVAL_H_

#include <memory>

#include "base/functional/callback.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_hidden_layer_opacity.h"
#include "content/public/browser/web_contents_observer.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/views/animation/animation_delegate_views.h"

namespace ui {
class LayerTreeOwner;
}
namespace views {
class NativeViewHost;
class View;
}  // namespace views

namespace aux {

// Brings a website into a pane that has none of it to show yet: a new tab, or
// New Tab going to an address. Until the site has painted something the pane
// keeps what it showed (for a moment, if that was another tab's page) or its
// own ground, instead of the renderer's blank first frames; then the site
// fades in. Nothing waits on the fade: it starts with the first paint, or soon
// after the page commits without one.
class PageArrival final : public content::WebContentsObserver,
                          public views::AnimationDelegateViews {
 public:
  using IsAgentPage =
      base::RepeatingCallback<bool(content::WebContents* contents)>;

  // `ground_changed` runs when keeps_ground() has changed.
  PageArrival(views::View& page,
              views::NativeViewHost& holder,
              IsAgentPage is_agent_page,
              base::RepeatingClosure ground_changed);
  PageArrival(const PageArrival&) = delete;
  PageArrival& operator=(const PageArrival&) = delete;
  ~PageArrival() override;

  // `next` is about to take the pane from the page it shows.
  void Prepare(content::WebContents* next);
  // `contents` is the pane's page now, or null.
  void Adopt(content::WebContents* contents);
  // Shows the page as it is.
  void Finish();
  // New Tab let the window's surface show through, and does until the site
  // that replaces it is there.
  bool keeps_ground() const { return keeps_ground_; }

 private:
  enum class Stage { kNone, kWaiting, kShowing };

  std::unique_ptr<ui::LayerTreeOwner> TakePicture();
  void Wait();
  void Show();
  // What was here before has been held long enough.
  void LetGo();

  // content::WebContentsObserver:
  void DidStartNavigation(content::NavigationHandle* navigation) override;
  void ReadyToCommitNavigation(content::NavigationHandle* navigation) override;
  void DidFinishNavigation(content::NavigationHandle* navigation) override;
  void DidFirstVisuallyNonEmptyPaint() override;
  void DidStopLoading() override;
  void PrimaryMainFrameRenderProcessGone(
      base::TerminationStatus status) override;
  void WebContentsDestroyed() override;

  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

  const raw_ref<views::View> page_;
  const raw_ref<views::NativeViewHost> holder_;
  const IsAgentPage is_agent_page_;
  const base::RepeatingClosure ground_changed_;

  Stage stage_ = Stage::kNone;
  bool keeps_ground_ = false;
  // The page before, as it was, for the tab about to take its place.
  std::unique_ptr<ui::LayerTreeOwner> prepared_;
  base::WeakPtr<content::WebContents> prepared_for_;
  bool prepared_on_ground_ = false;
  // The page before, as it was, over the site that replaces it.
  std::unique_ptr<ui::LayerTreeOwner> departing_;
  AuxHiddenLayerOpacityGuard hidden_;
  base::OneShotTimer hold_;
  base::OneShotTimer patience_;
  gfx::LinearAnimation fade_{this};
  // `departing_` alone going, over the ground or a site already in place.
  gfx::LinearAnimation leave_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PAGE_ARRIVAL_H_
