// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_profile_preview_admission.h"

#include <algorithm>
#include <cmath>
#include <utility>

#include "base/check_op.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "ui/events/event.h"
#include "ui/events/types/event_type.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"

namespace aux {
namespace {

constexpr base::TimeDelta kCollapseDuration = base::Milliseconds(240);
constexpr base::TimeDelta kReleaseDelay = base::Milliseconds(500);
// The narrowest sidebar that still shows the profile preview.
constexpr int kMinAdmittedWidth = 151;

}  // namespace

ProfilePreviewAdmission::ProfilePreviewAdmission(Delegate& delegate,
                                                 bool collapsed,
                                                 int uncollapsed_width)
    : delegate_(delegate),
      collapsed_(collapsed),
      uncollapsed_width_(uncollapsed_width) {
  // The hidden sidebar answers the edge with a quick slide that decelerates
  // into place.
  collapse_.SetSlideDuration(
      gfx::Animation::RichAnimationDuration(kCollapseDuration));
  collapse_.SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
  collapse_.Reset(collapsed ? 0.0 : 1.0);
}

ProfilePreviewAdmission::~ProfilePreviewAdmission() = default;

void ProfilePreviewAdmission::SetBrowserRetention(bool requested) {
  // An expanded sidebar never holds the collapsed preview.
  requested = requested && collapsed_;
  if (browser_retention_ == requested) {
    return;
  }
  browser_retention_ = requested;
  if (requested) {
    if (!retained_) {
      AcquireRetention();
    }
  } else {
    ScheduleRelease();
  }
}

void ProfilePreviewAdmission::SetEdgeRetention(bool requested) {
  // The edge monitor decides eligibility; this only tracks its request.
  if (edge_retention_ == requested) {
    // A force collapse can drop the preview while the edge still asks for
    // it; the next eligible event takes it again.
    if (requested && !retained_) {
      AcquireRetention();
    }
    return;
  }
  edge_retention_ = requested;
  if (requested) {
    AcquireRetention();
  } else if (retained_) {
    ScheduleRelease();
  }
}

void ProfilePreviewAdmission::SetNavigationRetention(bool requested) {
  requested = requested && collapsed_;
  if (navigation_retention_ == requested) {
    if (requested && !retained_) {
      AcquireRetention();
    }
    return;
  }
  navigation_retention_ = requested;
  if (requested) {
    if (!retained_) {
      AcquireRetention();
    }
  } else if (retained_ && !browser_retention_ && !edge_retention_) {
    ScheduleRelease();
  }
}

void ProfilePreviewAdmission::AcquireRetention() {
  auto weak = weak_factory_.GetWeakPtr();
  delegate_->StopSharedHoverTimer();
  if (!weak) {
    return;
  }
  retained_ = true;
  ScheduleRetentionCheck();
  delegate_->RetentionAcquired();
  if (weak) {
    delegate_->UpdateExpandOnHover(std::nullopt);
  }
}

void ProfilePreviewAdmission::ScheduleRelease() {
  // Hover expansion shares this timer; never start a second wait while it
  // runs. The release checks the pointer again when it fires.
  if (delegate_->SharedHoverTimerIsRunning()) {
    return;
  }
  delegate_->StartSharedHoverTimer(
      kReleaseDelay,
      base::BindOnce(&ProfilePreviewAdmission::ReleaseIfPointerOutside,
                     weak_factory_.GetWeakPtr()));
}

void ProfilePreviewAdmission::ReleaseIfPointerOutside() {
  // Another request may have taken the preview while the timer ran.
  if (browser_retention_ || edge_retention_ || navigation_retention_) {
    ScheduleRetentionCheck();
    return;
  }
  auto weak = weak_factory_.GetWeakPtr();
  const bool inside = delegate_->RetainedPointerInside();
  if (!weak) {
    return;
  }
  if (!inside) {
    ClearRetention();
    return;
  }
  ScheduleRetentionCheck();
  delegate_->UpdateExpandOnHover(true);
}

void ProfilePreviewAdmission::ScheduleRetentionCheck() {
  if (!retained_ || pointer_monitor_) {
    return;
  }
  // Pointer movement and leaving the window are what can end retention.
  pointer_monitor_ = views::EventMonitor::CreateWindowMonitor(
      this, delegate_->RetentionWindow(),
      {ui::EventType::kMouseMoved, ui::EventType::kMouseExited,
       ui::EventType::kMouseDragged});
}

void ProfilePreviewAdmission::OnEvent(const ui::Event& event) {
  // Never check inside the monitor's own dispatch: the check can drop the
  // monitor.
  if (std::exchange(check_queued_, true)) {
    return;
  }
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](base::WeakPtr<ProfilePreviewAdmission> admission) {
            if (!admission) {
              return;
            }
            admission->check_queued_ = false;
            admission->CheckRetention();
          },
          weak_factory_.GetWeakPtr()));
}

void ProfilePreviewAdmission::CheckRetention() {
  if (!retained_) {
    pointer_monitor_.reset();
    return;
  }
  if (browser_retention_ || edge_retention_ || navigation_retention_) {
    ScheduleRetentionCheck();
    return;
  }
  auto weak = weak_factory_.GetWeakPtr();
  const bool inside = delegate_->RetainedPointerInside();
  if (!weak) {
    return;
  }
  if (!inside) {
    ClearRetention();
  }
}

void ProfilePreviewAdmission::ClearRetention() {
  auto weak = weak_factory_.GetWeakPtr();
  delegate_->StopSharedHoverTimer();
  if (!weak) {
    return;
  }
  if (navigation_retention_ || delegate_->KeepExpandedLocked()) {
    delegate_->UpdateExpandOnHover(std::nullopt);
    return;
  }
  pointer_monitor_.reset();
  browser_retention_ = false;
  edge_retention_ = false;
  if (hover_expanded_) {
    SetHoverExpanded(false);
  } else if (retained_) {
    retained_ = false;
    delegate_->ApplyRetainedLayout();
  }
}

void ProfilePreviewAdmission::ForceCollapseRetention() {
  // The edge keeps its own request; it is cleared only with its monitor.
  auto weak = weak_factory_.GetWeakPtr();
  delegate_->StopSharedHoverTimer();
  if (!weak) {
    return;
  }
  pointer_monitor_.reset();
  browser_retention_ = false;
  navigation_retention_ = false;
  retained_ = false;
  delegate_->ResetExpandOnHoverTimers();
  if (!weak) {
    return;
  }
  if (hover_expanded_) {
    SetHoverExpanded(false);
  } else {
    delegate_->ApplyRetainedLayout();
  }
}

void ProfilePreviewAdmission::ReleaseIdleRetention(bool pointer_inside) {
  if (!retained_ || browser_retention_ || edge_retention_ ||
      navigation_retention_ || pointer_inside || hover_expanded_) {
    return;
  }
  retained_ = false;
  pointer_monitor_.reset();
  delegate_->ApplyRetainedLayout();
}

void ProfilePreviewAdmission::SetHoverExpanded(bool expanded) {
  hover_expanded_ = expanded;
  auto weak = weak_factory_.GetWeakPtr();
  delegate_->HoverExpandedChanged(expanded);
  if (!weak) {
    return;
  }
  if (retained_) {
    if (expanded) {
      ScheduleRetentionCheck();
    } else {
      pointer_monitor_.reset();
    }
  }
}

void ProfilePreviewAdmission::HoverCollapseSettled() {
  if (!retained_ || hover_expanded_ || browser_retention_ || edge_retention_ ||
      navigation_retention_) {
    return;
  }
  auto weak = weak_factory_.GetWeakPtr();
  const bool locked = delegate_->KeepExpandedLocked();
  if (!weak || locked) {
    return;
  }
  // The preview keeps its full layout through the slide out; only now does
  // it give it up.
  retained_ = false;
  pointer_monitor_.reset();
  delegate_->ApplyRetainedLayout();
}

void ProfilePreviewAdmission::SetCollapseState(bool collapsed,
                                               int uncollapsed_width) {
  const bool was_collapsed = collapsed_;
  collapsed_ = collapsed;
  if (!collapsed) {
    navigation_retention_ = false;
  }
  uncollapsed_width_ = uncollapsed_width;
  if (was_collapsed == collapsed) {
    expanding_from_collapsed_ = false;
    if (!collapsed && !collapse_.is_animating()) {
      delegate_->ApplyRetainedLayout();
    }
    return;
  }
  auto weak = weak_factory_.GetWeakPtr();
  if (was_collapsed && retained_ && !collapsed) {
    // Expanding while the preview is out: it simply stays, with no slide.
    delegate_->StopSharedHoverTimer();
    if (!weak) {
      return;
    }
    pointer_monitor_.reset();
    browser_retention_ = false;
    retained_ = false;
    hover_expanded_ = false;
    delegate_->ResetExpandOnHoverTimers();
    if (!weak) {
      return;
    }
    // Clear the frame motion rather than settle it at the hover width.
    delegate_->ClearFrameAnimation();
    if (!weak) {
      return;
    }
    collapse_.Reset(1.0);
    if (!weak) {
      return;
    }
    expanding_from_collapsed_ = false;
    delegate_->CollapseTransitionSettled(false);
    if (weak) {
      delegate_->CollapseStateChanged(collapsed);
    }
    if (weak) {
      delegate_->ApplyRetainedLayout();
    }
    return;
  }
  expanding_from_collapsed_ = was_collapsed && !collapsed;
  // Hold the current header layout before the slide starts.
  delegate_->CollapseTransitionStarted();
  if (!weak) {
    return;
  }
  if (collapsed) {
    collapse_.Hide();
  } else {
    collapse_.Show();
  }
  // The window frame follows the sidebar's slide.
  if (weak) {
    delegate_->StartCollapseMotion(collapsed);
  }
  if (weak) {
    delegate_->CollapseStateChanged(collapsed);
  }
}

bool ProfilePreviewAdmission::VisuallyCollapsed() const {
  return collapsed_ && !hover_expanded_ && !retained_ &&
         !expanding_from_collapsed_ && !collapse_.is_animating();
}

bool ProfilePreviewAdmission::AdmitsProfilePreview(
    int actual_region_width) const {
  if (collapsed_ && (hover_expanded_ || retained_)) {
    return true;
  }
  if (!collapse_.is_animating() && !expanding_from_collapsed_) {
    return !collapsed_;
  }
  if (expanding_from_collapsed_) {
    return actual_region_width >= kMinAdmittedWidth;
  }
  // Mid slide, measure the width the sidebar is drawn at, rounded toward
  // the narrower side of the motion.
  const double width = collapse_.GetCurrentValue() * uncollapsed_width_;
  const int rounded = static_cast<int>(collapse_.IsShowing() ? std::floor(width)
                                                             : std::ceil(width));
  return (actual_region_width > 0 ? std::min(rounded, actual_region_width)
                                  : rounded) >= kMinAdmittedWidth;
}

void ProfilePreviewAdmission::AnimationProgressed(
    const gfx::Animation* animation) {
  CHECK_EQ(animation, &collapse_);
  expanding_from_collapsed_ = false;
  delegate_->CollapseTransitionProgressed();
}

void ProfilePreviewAdmission::AnimationEnded(const gfx::Animation* animation) {
  CHECK_EQ(animation, &collapse_);
  expanding_from_collapsed_ = false;
  auto weak = weak_factory_.GetWeakPtr();
  delegate_->CollapseTransitionSettled(true);
  if (weak) {
    delegate_->ApplyRetainedLayout();
  }
}

void ProfilePreviewAdmission::AnimationCanceled(
    const gfx::Animation* animation) {
  CHECK_EQ(animation, &collapse_);
  expanding_from_collapsed_ = false;
  auto weak = weak_factory_.GetWeakPtr();
  delegate_->CollapseTransitionSettled(false);
  if (weak) {
    delegate_->ApplyRetainedLayout();
  }
}

}  // namespace aux
