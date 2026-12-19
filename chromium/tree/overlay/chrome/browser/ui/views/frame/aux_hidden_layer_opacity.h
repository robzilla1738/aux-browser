// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_HIDDEN_LAYER_OPACITY_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_HIDDEN_LAYER_OPACITY_H_

#include <optional>

#include "base/scoped_observation.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/layer_observer.h"
#include "ui/compositor/scoped_layer_request.h"

namespace aux {

// Hides a `ui::Layer` at opacity 0.0f while holding a scoped cache render
// surface request on it.
//
// In Chromium's compositor (`cc::EffectTree::UpdateIsDrawn`), an opacity-0
// layer without `cache_render_surface` marks `is_drawn = false` and culls its
// child `cc::SurfaceLayer` completely — preventing Viz from ever presenting
// the child renderer's first frame and deadlocking any readiness check gated
// on `WebContents::CompletedFirstVisuallyNonEmptyPaint()`. Holding
// `ui::ScopedCacheRenderSurfaceLock` strictly while hidden keeps `is_drawn`
// true so the child surface aggregates and presents in one frame, while
// `ca_layer_overlay` skips the opacity-0 root quad so nothing paints on screen.
class AuxHiddenLayerOpacityGuard final : public ui::LayerObserver {
 public:
  AuxHiddenLayerOpacityGuard();
  AuxHiddenLayerOpacityGuard(const AuxHiddenLayerOpacityGuard&) = delete;
  AuxHiddenLayerOpacityGuard& operator=(const AuxHiddenLayerOpacityGuard&) =
      delete;
  ~AuxHiddenLayerOpacityGuard() override;

  bool is_hidden() const { return hidden_; }
  float saved_opacity() const { return saved_opacity_; }

  void Hide(ui::Layer* layer);
  void Restore(ui::Layer* preferred_layer = nullptr);
  void SetTargetOpacity(ui::Layer* layer, float opacity);

 private:
  // ui::LayerObserver:
  void LayerDestroyed(ui::Layer* layer) override;
  void OnLayerRecreated(ui::Layer* old_layer, ui::Layer* new_layer) override;

  std::optional<ui::ScopedCacheRenderSurfaceLock> surface_lock_;
  base::ScopedObservation<ui::Layer, ui::LayerObserver> observation_{this};
  bool hidden_ = false;
  float saved_opacity_ = 1.0f;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_HIDDEN_LAYER_OPACITY_H_
