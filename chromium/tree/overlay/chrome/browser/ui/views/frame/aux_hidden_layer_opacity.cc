// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_hidden_layer_opacity.h"

namespace aux {

AuxHiddenLayerOpacityGuard::AuxHiddenLayerOpacityGuard() = default;

AuxHiddenLayerOpacityGuard::~AuxHiddenLayerOpacityGuard() {
  Restore();
}

void AuxHiddenLayerOpacityGuard::Hide(ui::Layer* layer) {
  if (!layer) {
    return;
  }
  if (hidden_ && surface_lock_ && surface_lock_->GetLayer() == layer) {
    layer->SetOpacity(0.0f);
    return;
  }
  if (hidden_) {
    Restore();
  }
  saved_opacity_ = layer->opacity();
  hidden_ = true;
  surface_lock_.emplace(layer);
  observation_.Observe(layer);
  layer->SetOpacity(0.0f);
}

void AuxHiddenLayerOpacityGuard::Restore(ui::Layer* preferred_layer) {
  ui::Layer* locked_layer =
      surface_lock_ ? surface_lock_->GetLayer() : nullptr;
  observation_.Reset();
  surface_lock_.reset();
  if (hidden_) {
    if (preferred_layer) {
      preferred_layer->SetOpacity(saved_opacity_);
    } else if (locked_layer) {
      locked_layer->SetOpacity(saved_opacity_);
    }
  }
  hidden_ = false;
}

void AuxHiddenLayerOpacityGuard::SetTargetOpacity(ui::Layer* layer,
                                                  float opacity) {
  saved_opacity_ = opacity;
  if (!hidden_ && layer) {
    layer->SetOpacity(opacity);
  }
}

void AuxHiddenLayerOpacityGuard::LayerDestroyed(ui::Layer* layer) {
  observation_.Reset();
  surface_lock_.reset();
  hidden_ = false;
}

void AuxHiddenLayerOpacityGuard::OnLayerRecreated(ui::Layer* old_layer,
                                                  ui::Layer* new_layer) {
  if (!hidden_) {
    return;
  }
  observation_.Reset();
  surface_lock_.reset();
  if (new_layer) {
    surface_lock_.emplace(new_layer);
    observation_.Observe(new_layer);
    new_layer->SetOpacity(0.0f);
  } else {
    hidden_ = false;
  }
}

}  // namespace aux
