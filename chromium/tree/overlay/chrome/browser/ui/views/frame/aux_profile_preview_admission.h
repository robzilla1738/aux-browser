// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_PREVIEW_ADMISSION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_PREVIEW_ADMISSION_H_

#include <optional>

#include "base/functional/callback.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "ui/events/event_observer.h"
#include "ui/gfx/native_ui_types.h"
#include "ui/views/event_monitor.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"

namespace aux {
// Track each reason the preview is visible, including retention during
// navigation and animation. The tab strip region implements Delegate.
class ProfilePreviewAdmission : public gfx::AnimationDelegate,
                                public ui::EventObserver {
 public:
  class Delegate {
   public:
    virtual ~Delegate() = default;
    // All hover requests use the same timer on the region.
    virtual void StopSharedHoverTimer() = 0;
    virtual void ResetExpandOnHoverTimers() = 0;
    virtual bool SharedHoverTimerIsRunning() const = 0;
    virtual void StartSharedHoverTimer(base::TimeDelta delay,
                                      base::OnceClosure callback) = 0;
    // Check the current pointer against the preview bounds.
    virtual bool RetainedPointerInside() const = 0;
    // The window whose pointer events can end retention.
    virtual gfx::NativeWindow RetentionWindow() const = 0;
    virtual bool KeepExpandedLocked() const = 0;
    virtual void UpdateExpandOnHover(std::optional<bool> hovered) = 0;
    // The region updates the top container, layout and pinned tabs.
    virtual void RetentionAcquired() = 0;
    virtual void HoverExpandedChanged(bool expanded) = 0;
    virtual void StartCollapseMotion(bool collapsed) = 0;
    virtual void ClearFrameAnimation() = 0;
    virtual void CollapseTransitionStarted() = 0;
    virtual void CollapseTransitionProgressed() = 0;
    virtual void CollapseTransitionSettled(bool completed) = 0;
    virtual void CollapseStateChanged(bool collapsed) = 0;
    virtual void ApplyRetainedLayout() = 0;
  };

  ProfilePreviewAdmission(Delegate& delegate, bool collapsed,
                          int uncollapsed_width);
  ~ProfilePreviewAdmission() override;

  // The browser and edge monitor check eligibility separately and
  // release their requests independently.
  void SetBrowserRetention(bool requested);
  void SetEdgeRetention(bool requested);
  // Native sidebar URL placement owns this request, independently of mouse
  // producers and the region's menu/drag locks.
  void SetNavigationRetention(bool requested);
  void ClearNavigationRetentionWithoutLayout() { navigation_retention_ = false; }
  void ClearEdgeRetentionWithoutLayout() { edge_retention_ = false; }
  base::WeakPtr<ProfilePreviewAdmission> GetWeakPtr() {
    return weak_factory_.GetWeakPtr();
  }
  void SetHoverExpanded(bool expanded);
  // Called only by the real frame controller after its hide motion ends.
  void HoverCollapseSettled();
  // Reset hover directly when the sidebar is expanded or tabs are horizontal.
  void ResetHoverWithoutLayout() { hover_expanded_ = false; }
  void ForceCollapseRetention();
  void ClearRetention();
  void ReleaseIdleRetention(bool pointer_inside);
  void SetCollapseState(bool collapsed, int uncollapsed_width);

  bool retained() const { return retained_; }
  bool browser_retention() const { return browser_retention_; }
  bool edge_retention() const { return edge_retention_; }
  bool hover_expanded() const { return hover_expanded_; }
  bool expanding_from_collapsed() const { return expanding_from_collapsed_; }
  bool collapse_animating() const { return collapse_.is_animating(); }
  double collapse_value() const { return collapse_.GetCurrentValue(); }
  bool VisuallyCollapsed() const;
  bool AdmitsProfilePreview(int actual_region_width) const;

  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;
  void OnEvent(const ui::Event& event) override;
  void AnimationCanceled(const gfx::Animation* animation) override;

 private:
  void AcquireRetention();
  void ScheduleRetentionCheck();
  void ScheduleRelease();
  void CheckRetention();
  void ReleaseIfPointerOutside();

  const raw_ref<Delegate> delegate_;
  bool collapsed_;
  int uncollapsed_width_;
  bool hover_expanded_ = false;
  bool browser_retention_ = false;
  bool edge_retention_ = false;
  bool navigation_retention_ = false;
  bool retained_ = false;
  bool expanding_from_collapsed_ = false;
  gfx::SlideAnimation collapse_{this};
  std::unique_ptr<views::EventMonitor> pointer_monitor_;
  bool check_queued_ = false;
  base::WeakPtrFactory<ProfilePreviewAdmission> weak_factory_{this};
};
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_PREVIEW_ADMISSION_H_
