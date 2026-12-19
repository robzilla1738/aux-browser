// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_RENDERER_AUX_COPY_READER_H_
#define CHROME_RENDERER_AUX_COPY_READER_H_

#include <string>

#include "chrome/common/chrome_render_frame.mojom.h"

namespace blink {
class WebLocalFrame;
}

namespace aux {

// Reads what Smart Copy copies from `frame`
// (chrome/browser/ui/views/frame/aux_smart_copy.h): the selection as text or,
// inside a code block, as code; or the table or code block the context menu
// was last opened on. Returns the JSON aux_smart_copy_format.h's ParsePageCopy
// reads, or {"kind":"none"} when there is nothing to copy. The page's own
// scripts never see the read: it runs in Chrome's internal isolated world.
std::string ReadForCopy(blink::WebLocalFrame* frame,
                        chrome::mojom::AuxCopySource source);

}  // namespace aux

#endif  // CHROME_RENDERER_AUX_COPY_READER_H_
