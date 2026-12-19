// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ELEMENT_PICK_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ELEMENT_PICK_H_

namespace content {
class WebContents;
}

namespace aux {
enum class ElementPickerOp;
void RunPageAction(content::WebContents& page, ElementPickerOp action);
// The split's existing Pick control appears beside an adjacent chat.
// The Agent handles attachment to the live page, including while debugging.
bool CanPickElementIn(content::WebContents& page);
// The developer bar also supports standalone pages. A chat ID of zero asks
// the Agent to attach the selection to a draft without a neighboring chat.
void PickElementIn(content::WebContents& page);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ELEMENT_PICK_H_
