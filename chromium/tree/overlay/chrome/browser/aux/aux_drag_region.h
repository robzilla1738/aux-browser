// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_AUX_DRAG_REGION_H_
#define CHROME_BROWSER_AUX_AUX_DRAG_REGION_H_

#include <memory>
#include <utility>
#include <vector>

#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/browser/web_contents.h"
#include "third_party/blink/public/mojom/page/draggable_region.mojom.h"
#include "third_party/skia/include/core/SkRegion.h"

namespace aux {
// The part of an Aux page in the window's chrome (the Agent panel's header)
// that moves the window, as the page's `app-region: drag` CSS declares it, in
// the page's own coordinates.
inline constexpr char kDragRegionKey[] = "aux.drag_region";

struct DragRegion : public base::SupportsUserData::Data {
  content::WeakDocumentPtr document;
  SkRegion region;
};

inline void SetDragRegion(content::WebContents& contents,
                          const std::vector<blink::mojom::DraggableRegionPtr>& regions) {
  auto data = std::make_unique<DragRegion>();
  data->document = contents.GetPrimaryMainFrame()->GetWeakDocumentPtr();
  for (const auto& region : regions) {
    data->region.op(SkIRect::MakeLTRB(region->bounds.x(), region->bounds.y(), region->bounds.right(),
                                      region->bounds.bottom()),
                    region->draggable ? SkRegion::kUnion_Op : SkRegion::kDifference_Op);
  }
  contents.SetUserData(kDragRegionKey, std::move(data));
}

inline bool InDragRegion(content::WebContents& contents, int x, int y) {
  const auto* data = static_cast<DragRegion*>(contents.GetUserData(kDragRegionKey));
  return data && data->document.AsRenderFrameHostIfValid() == contents.GetPrimaryMainFrame() &&
         data->region.contains(x, y);
}
}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AUX_DRAG_REGION_H_
