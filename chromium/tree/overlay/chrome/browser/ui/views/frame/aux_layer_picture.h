// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LAYER_PICTURE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LAYER_PICTURE_H_

#include <memory>

namespace ui {
class Layer;
class LayerTreeOwner;
}  // namespace ui

namespace aux {

// What `source` and its children show now, held while the page behind it is
// laid out afresh, navigated or closed. Page surfaces and solid colors are
// kept; painted content is not (ui::Layer::Clone). The picture is in no layer
// tree yet and has `source`'s bounds, at full opacity, untransformed and
// unclipped. Null when no page surface is there to show.
std::unique_ptr<ui::LayerTreeOwner> HoldLayerPicture(ui::Layer& source);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LAYER_PICTURE_H_
