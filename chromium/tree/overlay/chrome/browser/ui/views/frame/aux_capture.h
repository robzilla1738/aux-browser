// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPTURE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPTURE_H_

class BrowserWindowInterface;

namespace content {
class WebContents;
}  // namespace content

namespace aux {

// Capture (⌘⇧2, File > Take Screenshot, the site panel's tile, the page's
// right-click Capture, a ⇧⌘ drag on the page): the page dims
// under a crosshair. Drag out an area, or point at an element and click to
// take all of it, beyond the window's edges too; the bar at the top takes the
// visible area or the whole page. The picture goes on the clipboard at the
// screen's own pixels and shows on a card (aux_capture_card.h) to copy again,
// save or drag out. Escape, a press outside the page or the window going to
// the background puts capture away.

// Whether the window's page can be captured now: a live, shown page, and
// screenshots not turned off by policy.
bool CanStartAuxCapture(BrowserWindowInterface* browser);

// Starts capture in the window's page, or puts it away if it is already on.
// False if the page can't be captured.
bool ToggleAuxCapture(BrowserWindowInterface* browser);

// Starts capture over `page`, a page of a window's; one already on stays.
// False if the page can't be captured.
bool StartAuxCapture(content::WebContents& page);

// Direct shortcuts to the same screenshot card and framing controls.
enum class PageCapture { kVisible, kFramed, kFullPage };
void CaptureAuxPage(content::WebContents& page, PageCapture mode);

// Pop Out Element (aux_element_popout.h): capture to pop out, where the
// element clicked or the area dragged lifts into a pop-out instead of being
// taken. In any capture, P pops out what is outlined, and a card for an
// element taken has a Pop out button.
// Starts it in the window's page, or puts capture away if it is on to pop out
// (any other capture turns to it). False if the page can't be captured.
bool ToggleAuxPopOut(BrowserWindowInterface* browser);
// Starts it over `page`, a page of a window's. False if the page can't be
// captured.
bool StartAuxPopOut(content::WebContents& page);

// The ⇧⌘ press `page` holds, which Aux's page script saw, followed from here
// while the primary button stays down. The press is the browser's own record
// of it, never a point the page gives. Once it travels, capture starts with
// the drag taking an area, as a drag on capture's own overlay does; a press
// let go where it began stays the page's (⇧⌘-click opens a link in a new
// tab). False if the page holds no ⇧⌘ press or can't be captured.
bool FollowAuxCapturePress(content::WebContents& page);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CAPTURE_H_
