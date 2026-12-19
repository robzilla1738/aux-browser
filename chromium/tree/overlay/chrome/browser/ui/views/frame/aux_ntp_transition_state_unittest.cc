// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_hidden_layer_opacity.h"

#include <memory>

#include "cc/layers/layer.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/layer_test_api.h"

namespace aux {
namespace {

TEST(AuxHiddenLayerOpacityGuardTest, HoldsCacheRenderSurfaceOnlyWhileHidden) {
  auto layer = ui::Layer::Create(ui::LAYER_NOT_DRAWN);
  layer->SetOpacity(0.85f);
  ui::LayerTestApi api(layer.get());
  EXPECT_FALSE(api.cc_layer()->cache_render_surface());

  AuxHiddenLayerOpacityGuard guard;
  guard.Hide(layer.get());
  EXPECT_TRUE(guard.is_hidden());
  EXPECT_FLOAT_EQ(layer->opacity(), 0.0f);
  EXPECT_TRUE(api.cc_layer()->cache_render_surface());

  // Repeated Hide() on the same layer must not double-acquire the request.
  guard.Hide(layer.get());
  EXPECT_FLOAT_EQ(layer->opacity(), 0.0f);
  EXPECT_TRUE(api.cc_layer()->cache_render_surface());

  guard.Restore(layer.get());
  EXPECT_FALSE(guard.is_hidden());
  EXPECT_FLOAT_EQ(layer->opacity(), 0.85f);
  EXPECT_FALSE(api.cc_layer()->cache_render_surface());
}

TEST(AuxHiddenLayerOpacityGuardTest, RestoresOnDestruction) {
  auto layer = ui::Layer::Create(ui::LAYER_NOT_DRAWN);
  layer->SetOpacity(0.75f);
  ui::LayerTestApi api(layer.get());

  {
    AuxHiddenLayerOpacityGuard guard;
    guard.Hide(layer.get());
    EXPECT_FLOAT_EQ(layer->opacity(), 0.0f);
    EXPECT_TRUE(api.cc_layer()->cache_render_surface());
  }

  EXPECT_FLOAT_EQ(layer->opacity(), 0.75f);
  EXPECT_FALSE(api.cc_layer()->cache_render_surface());
}

TEST(AuxHiddenLayerOpacityGuardTest, HandlesLayerDestructionWhileHidden) {
  auto layer = ui::Layer::Create(ui::LAYER_NOT_DRAWN);
  AuxHiddenLayerOpacityGuard guard;
  guard.Hide(layer.get());
  EXPECT_TRUE(guard.is_hidden());

  layer.reset();
  EXPECT_FALSE(guard.is_hidden());
  guard.Restore();
}

TEST(AuxHiddenLayerOpacityGuardTest, TransfersLockAcrossLayerReplacement) {
  auto first = ui::Layer::Create(ui::LAYER_NOT_DRAWN);
  auto second = ui::Layer::Create(ui::LAYER_NOT_DRAWN);
  first->SetOpacity(0.9f);
  second->SetOpacity(0.6f);
  ui::LayerTestApi first_api(first.get());
  ui::LayerTestApi second_api(second.get());

  AuxHiddenLayerOpacityGuard guard;
  guard.Hide(first.get());
  EXPECT_TRUE(first_api.cc_layer()->cache_render_surface());

  guard.Hide(second.get());
  EXPECT_FALSE(first_api.cc_layer()->cache_render_surface());
  EXPECT_FLOAT_EQ(first->opacity(), 0.9f);
  EXPECT_TRUE(second_api.cc_layer()->cache_render_surface());
  EXPECT_FLOAT_EQ(second->opacity(), 0.0f);

  guard.Restore();
  EXPECT_FALSE(second_api.cc_layer()->cache_render_surface());
  EXPECT_FLOAT_EQ(second->opacity(), 0.6f);
}

TEST(AuxHiddenLayerOpacityGuardTest,
     SetTargetOpacityDefersWhileHiddenAndAppliesWhenVisible) {
  auto layer = ui::Layer::Create(ui::LAYER_NOT_DRAWN);
  layer->SetOpacity(1.0f);

  AuxHiddenLayerOpacityGuard guard;
  guard.SetTargetOpacity(layer.get(), 0.65f);
  EXPECT_FLOAT_EQ(layer->opacity(), 0.65f);
  EXPECT_FLOAT_EQ(guard.saved_opacity(), 0.65f);

  guard.Hide(layer.get());
  EXPECT_FLOAT_EQ(layer->opacity(), 0.0f);

  guard.SetTargetOpacity(layer.get(), 0.4f);
  EXPECT_FLOAT_EQ(layer->opacity(), 0.0f);
  EXPECT_FLOAT_EQ(guard.saved_opacity(), 0.4f);

  guard.Restore(layer.get());
  EXPECT_FLOAT_EQ(layer->opacity(), 0.4f);
}

}  // namespace
}  // namespace aux
