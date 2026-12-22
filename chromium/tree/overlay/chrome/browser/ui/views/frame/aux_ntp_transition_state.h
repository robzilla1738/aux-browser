// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_NTP_TRANSITION_STATE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_NTP_TRANSITION_STATE_H_

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <set>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_hidden_layer_opacity.h"
#include "content/public/browser/global_routing_id.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/browser/web_contents_observer.h"
#include "ui/gfx/geometry/rect.h"

namespace base {
class Value;
}
namespace content {
class NavigationHandle;
class WebContents;
}
namespace gfx {
class ImageSkia;
}
namespace ui {
class LayerTreeOwner;
}
namespace views {
class ImageView;
class NativeViewHost;
class View;
}

class AuxNtpTransitionState final : public content::WebContentsObserver {
 public:
  AuxNtpTransitionState(views::View* container,
                        views::NativeViewHost* host,
                        base::RepeatingClosure on_background_change);
  ~AuxNtpTransitionState() override;

  void Prepare(content::WebContents* next);
  void Adopt(content::WebContents* active);
  void BoundsChanged(const gfx::Rect& old_bounds);
  bool LeavesGroundClear() const;
  // Whether `contents` shows, or is about to show, one of the Agent's pages.
  bool ShowsAgentPage(content::WebContents* contents) const {
    return IsTarget(contents);
  }
  bool UpdateAndShouldUseTransparentBackground();

  void CaptureProfileSwitchOverlay();
  bool BeginProfileSwitchCrossfade();
  void SetProfileSwitchOpacity(float alpha);
  void ClearProfileSwitchOverlay();

 private:
  // WebContentsObserver
  void DOMContentLoaded(content::RenderFrameHost* host) override;
  void DidFirstVisuallyNonEmptyPaint() override;
  void RenderFrameHostChanged(content::RenderFrameHost* previous,
                              content::RenderFrameHost* current) override;
  void RenderFrameDeleted(content::RenderFrameHost* host) override;
  void DidFinishNavigation(content::NavigationHandle* handle) override;
  void WebContentsDestroyed() override;

  bool IsReady() const;
  bool IsCurrent(content::WeakDocumentPtr document) const;
  bool IsTarget(content::WebContents* candidate) const;
  void ScheduleProbe();
  void Retry(content::WeakDocumentPtr document);
  void CancelRetry();
  void ProbeResult(content::WeakDocumentPtr document, base::Value response);
  void VisualResult(content::WeakDocumentPtr document, bool painted);
  void MarkReady(content::WeakDocumentPtr document);

  void RefreshBackground();
  void RestoreOpacity();
  void ClearTransition();
  void TransitionExpired();
  void ApplyProfileSwitchSnapshot(uint64_t generation,
                                  base::WeakPtr<content::WebContents> source,
                                  gfx::Size size,
                                  gfx::ImageSkia snapshot);

  raw_ptr<views::View> owner_;
  raw_ptr<views::NativeViewHost> holder_;
  base::RepeatingClosure update_background_;
  std::unique_ptr<ui::LayerTreeOwner> transition_;
  base::WeakPtr<content::WebContents> transition_target_;

  // Document readiness and retry state belong to an individual frame.
  std::map<content::GlobalRenderFrameHostId, content::WeakDocumentPtr> ready_;
  std::set<content::GlobalRenderFrameHostId> pending_;
  base::OneShotTimer transition_timeout_;
  base::OneShotTimer retry_timer_;
  std::optional<content::GlobalRenderFrameHostId> retry_frame_id_;
  aux::AuxHiddenLayerOpacityGuard hidden_opacity_;

  raw_ptr<views::ImageView> profile_overlay_ = nullptr;
  uint64_t profile_capture_generation_ = 0;
  bool profile_crossfade_ = false;
  base::WeakPtrFactory<AuxNtpTransitionState> capture_weak_{this};
  base::WeakPtrFactory<AuxNtpTransitionState> weak_{this};
};

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_NTP_TRANSITION_STATE_H_
