// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ELEMENT_POPOUT_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ELEMENT_POPOUT_H_

#include <optional>

#include "ui/gfx/geometry/rect_f.h"

namespace content {
class WebContents;
}  // namespace content

namespace gfx {
struct VectorIcon;
}  // namespace gfx

namespace aux {

// Pop Out Element: a part of a page that Capture points at (aux_capture.h),
// lifted into a small window of its own that floats over every app and Space
// and stays live, as Picture-in-Picture does for a video. It follows the part
// as the page scrolls, reflows or re-renders it, and the page keeps rendering
// in a background tab. Its glass controls show under the pointer: back to the
// tab and close; a click on the picture goes back to the tab too, and a drag
// moves the window. It closes when the tab closes or goes to another page; if
// the part leaves the page, the window says so and offers to pick again.

// What a pop-out shows: one element, or an area of the page.
struct PopOutTarget {
  enum class Kind { kElement, kArea };
  Kind kind = Kind::kElement;
  // An element's box in the document as Capture's finder gives it (CSS
  // pixels at the page's zoom, from the document's origin), or an area of the
  // page's view in its DIPs as it is now.
  gfx::RectF box;
  // The element itself, the one clicked in Capture's picker, as DevTools
  // names it across sessions (its backend node id): the pop-out follows that
  // element and no other. None for an area.
  std::optional<int> node;
};

// Whether `page` can show parts of itself in pop-outs: a live page,
// screenshots not turned off by policy, and Pop Out on in Settings ›
// Experiments. Pop-outs already open stay when it is switched off.
bool CanPopOutAux(content::WebContents& page);

// Lifts `target` of `page` into a new pop-out, or into the pop-out whose
// part left `page` and asked to pick again.
void PopOutAux(content::WebContents& page, const PopOutTarget& target);

// The pop-out glyph, for Capture's bar and card.
const gfx::VectorIcon& PopOutIcon();

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ELEMENT_POPOUT_H_
