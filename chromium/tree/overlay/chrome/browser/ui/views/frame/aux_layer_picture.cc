// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_layer_picture.h"

#include <utility>

#include "components/viz/common/surfaces/surface_id.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/layer_surface.h"
#include "ui/compositor/layer_tree_owner.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/transform.h"

namespace aux {
namespace {

std::unique_ptr<ui::Layer> Clone(const ui::Layer& source, bool& has_surface) {
  std::unique_ptr<ui::Layer> clone = source.Clone();
  if (const auto* surface = source.AsSurface()) {
    const viz::SurfaceId* const primary = surface->GetSurfaceId();
    const viz::SurfaceId* const fallback =
        surface->GetOldestAcceptableFallback();
    has_surface |=
        (primary && primary->is_valid()) || (fallback && fallback->is_valid());
  }
  for (const ui::Layer* child : source.children()) {
    clone->Add(Clone(*child, has_surface).release());
  }
  return clone;
}

}  // namespace

std::unique_ptr<ui::LayerTreeOwner> HoldLayerPicture(ui::Layer& source) {
  bool has_surface = false;
  auto picture =
      std::make_unique<ui::LayerTreeOwner>(Clone(source, has_surface));
  if (!has_surface) {
    return nullptr;
  }
  picture->root()->SetOpacity(1.f);
  picture->root()->SetTransform(gfx::Transform());
  picture->root()->SetClipRect(gfx::Rect());
  picture->root()->SetName("AuxLayerPicture");
  return picture;
}

}  // namespace aux
