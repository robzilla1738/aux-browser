// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_RESIZE_EDGE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_RESIZE_EDGE_H_

#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"

namespace aux {

// Accent line at a sidebar divider, with a glow that falls inward.
class ResizeEdge final : public views::View {
  METADATA_HEADER(ResizeEdge, views::View)

 public:
  static constexpr int kWidth = 8;

  ResizeEdge();

  void SetEdgeOnLeft(bool on_left);
  void UpdateInteraction(bool hovered, bool dragging);

 private:
  void OnThemeChanged() override;
  void OnPaint(gfx::Canvas* canvas) override;

  bool edge_on_left_ = false;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_RESIZE_EDGE_H_
