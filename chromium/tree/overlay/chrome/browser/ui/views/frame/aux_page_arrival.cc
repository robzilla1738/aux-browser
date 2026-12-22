// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_page_arrival.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/time/time.h"
#include "chrome/browser/ui/views/frame/aux_layer_picture.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/layer_tree_owner.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/geometry/point_conversions.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/controls/native/native_view_host.h"
#include "ui/views/view.h"
#include "url/gurl.h"

namespace aux {
namespace {

constexpr base::TimeDelta kFade = base::Milliseconds(120);
// A committed page that paints nothing (an empty document, a page drawn by a
// plugin) is shown after this all the same.
constexpr base::TimeDelta kPatience = base::Milliseconds(400);
// Another tab's page stays this long under a new tab whose site isn't there
// yet. Most are by then; a slower one arrives on the pane's own ground, so the
// old page never passes for it.
constexpr base::TimeDelta kHold = base::Milliseconds(300);

// A site is on its way here, or will be once the tab shows, and nothing of it
// has been painted.
bool IsAwaitingSite(content::WebContents& contents) {
  content::NavigationController& controller = contents.GetController();
  content::NavigationEntry* const entry = controller.NeedsReload()
                                              ? controller.GetVisibleEntry()
                                              : controller.GetPendingEntry();
  return entry && entry->GetURL().SchemeIsHTTPOrHTTPS() &&
         !contents.CompletedFirstVisuallyNonEmptyPaint();
}

}  // namespace

PageArrival::PageArrival(views::View& page,
                         views::NativeViewHost& holder,
                         IsAgentPage is_agent_page,
                         base::RepeatingClosure ground_changed)
    : views::AnimationDelegateViews(&page),
      page_(page),
      holder_(holder),
      is_agent_page_(std::move(is_agent_page)),
      ground_changed_(std::move(ground_changed)) {
  fade_.SetDuration(kFade);
  leave_.SetDuration(kFade);
}

PageArrival::~PageArrival() {
  // The page view is going; it has no ground left to change.
  Observe(nullptr);
  fade_.Stop();
  leave_.Stop();
}

void PageArrival::Prepare(content::WebContents* next) {
  if (!next || !web_contents() || next == web_contents() ||
      next->GetBrowserContext() != web_contents()->GetBrowserContext() ||
      is_agent_page_.Run(next) || !IsAwaitingSite(*next) ||
      !gfx::Animation::ShouldRenderRichAnimation()) {
    return;
  }
  // A page that never got to show leaves what it was held under.
  if (stage_ == Stage::kWaiting) {
    prepared_ = std::move(departing_);
    prepared_on_ground_ = keeps_ground_;
  } else {
    prepared_ = TakePicture();
    prepared_on_ground_ = is_agent_page_.Run(web_contents());
  }
  if (prepared_) {
    prepared_for_ = next->GetWeakPtr();
    hold_.Start(FROM_HERE, kHold, this, &PageArrival::LetGo);
  }
}

void PageArrival::Adopt(content::WebContents* contents) {
  if (contents == web_contents()) {
    return;
  }
  Finish();
  Observe(contents);
  // The old page is taken out before the new one goes in.
  if (!contents) {
    return;
  }
  std::unique_ptr<ui::LayerTreeOwner> before = std::move(prepared_);
  if (is_agent_page_.Run(contents) || !IsAwaitingSite(*contents)) {
    return;
  }
  Wait();
  if (before && prepared_for_.get() == contents &&
      stage_ == Stage::kWaiting && page_->layer()) {
    departing_ = std::move(before);
    page_->layer()->Add(departing_->root());
    if (prepared_on_ground_) {
      keeps_ground_ = true;
      ground_changed_.Run();
    }
  }
}

void PageArrival::Finish() {
  if (stage_ == Stage::kNone && !departing_ && !keeps_ground_) {
    return;
  }
  stage_ = Stage::kNone;
  patience_.Stop();
  fade_.Stop();
  leave_.Stop();
  departing_.reset();
  hidden_.SetTargetOpacity(holder_->layer(), 1.f);
  hidden_.Restore(holder_->layer());
  if (std::exchange(keeps_ground_, false)) {
    ground_changed_.Run();
  }
}

std::unique_ptr<ui::LayerTreeOwner> PageArrival::TakePicture() {
  if (!page_->layer() || !holder_->layer()) {
    return nullptr;
  }
  std::unique_ptr<ui::LayerTreeOwner> picture =
      HoldLayerPicture(*holder_->layer());
  if (picture) {
    gfx::PointF origin;
    ui::Layer::ConvertPointToLayer(holder_->layer(), page_->layer(),
                                   /*use_target_transform=*/true, &origin);
    ui::Layer* const root = picture->root();
    root->SetBounds(
        gfx::Rect(gfx::ToFlooredPoint(origin), root->bounds().size()));
  }
  return picture;
}

void PageArrival::Wait() {
  if (!holder_->layer() || !gfx::Animation::ShouldRenderRichAnimation()) {
    return;
  }
  stage_ = Stage::kWaiting;
  hidden_.SetTargetOpacity(holder_->layer(), 1.f);
  hidden_.Hide(holder_->layer());
}

void PageArrival::Show() {
  if (stage_ != Stage::kWaiting) {
    return;
  }
  stage_ = Stage::kShowing;
  patience_.Stop();
  if (departing_ && !keeps_ground_ && !leave_.is_animating()) {
    // An opaque page over an opaque page: only the upper one fades, so the
    // ground never shows between them.
    hidden_.Restore(holder_->layer());
    leave_.Start();
    return;
  }
  // From here the fade owns the opacity. It never starts at zero, which would
  // stop the page's surface being drawn.
  hidden_.SetTargetOpacity(holder_->layer(), 0.01f);
  hidden_.Restore(holder_->layer());
  fade_.Start();
}

void PageArrival::LetGo() {
  prepared_.reset();
  if (stage_ == Stage::kWaiting && departing_) {
    leave_.Start();
  }
}

void PageArrival::DidStartNavigation(content::NavigationHandle* navigation) {
  // A restored tab starts loading only once it is on show.
  if (stage_ == Stage::kNone && navigation->IsInPrimaryMainFrame() &&
      !navigation->IsSameDocument() &&
      navigation->GetURL().SchemeIsHTTPOrHTTPS() &&
      web_contents()->GetController().GetLastCommittedEntry() &&
      web_contents()
          ->GetController()
          .GetLastCommittedEntry()
          ->IsInitialEntry() &&
      !is_agent_page_.Run(web_contents()) &&
      !web_contents()->CompletedFirstVisuallyNonEmptyPaint()) {
    Wait();
  }
}

void PageArrival::ReadyToCommitNavigation(
    content::NavigationHandle* navigation) {
  if (stage_ != Stage::kNone || !navigation->IsInPrimaryMainFrame() ||
      navigation->IsSameDocument() ||
      navigation->IsServedFromBackForwardCache() ||
      !navigation->GetURL().SchemeIsHTTPOrHTTPS() ||
      !is_agent_page_.Run(web_contents()) ||
      !gfx::Animation::ShouldRenderRichAnimation()) {
    return;
  }
  departing_ = TakePicture();
  if (!departing_) {
    return;
  }
  page_->layer()->Add(departing_->root());
  keeps_ground_ = true;
  Wait();
}

void PageArrival::DidFinishNavigation(content::NavigationHandle* navigation) {
  if (stage_ != Stage::kWaiting || !navigation->IsInPrimaryMainFrame() ||
      navigation->IsSameDocument()) {
    return;
  }
  if (!navigation->HasCommitted()) {
    // A download, an empty response, or a newer address overtaking this one.
    if (!web_contents()->GetController().GetPendingEntry()) {
      Finish();
    }
    return;
  }
  patience_.Start(FROM_HERE, kPatience,
                  base::BindOnce(&PageArrival::Show, base::Unretained(this)));
}

void PageArrival::DidFirstVisuallyNonEmptyPaint() {
  Show();
}

void PageArrival::DidStopLoading() {
  Show();
}

void PageArrival::PrimaryMainFrameRenderProcessGone(base::TerminationStatus) {
  Finish();
}

void PageArrival::WebContentsDestroyed() {
  Finish();
  Observe(nullptr);
}

void PageArrival::AnimationProgressed(const gfx::Animation* animation) {
  const float shown = static_cast<float>(gfx::Tween::CalculateValue(
      gfx::Tween::EASE_OUT, animation->GetCurrentValue()));
  if (animation == &fade_) {
    hidden_.SetTargetOpacity(holder_->layer(), std::max(0.01f, shown));
  }
  if (departing_ && (animation == &leave_ || !leave_.is_animating())) {
    departing_->root()->SetOpacity(1.f - shown);
  }
}

void PageArrival::AnimationEnded(const gfx::Animation* animation) {
  if (animation == &leave_) {
    departing_.reset();
  }
  if (stage_ == Stage::kShowing && !fade_.is_animating()) {
    Finish();
  }
}

}  // namespace aux
