// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_BUBBLE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_BUBBLE_H_

#include <memory>

#include "base/functional/callback_forward.h"
#include "ui/views/bubble/bubble_anchor.h"

class BrowserWindowInterface;
class GURL;

namespace content {
class WebContents;
}
namespace gfx {
class Image;
}
namespace tabs {
class TabInterface;
}
namespace views {
class BubbleDialogDelegate;
class View;
}  // namespace views

namespace aux {
// The bubble a bookmarked page gets, in place of Chromium's dialog: the popup
// surface (aux_popup_surface.h) with "Bookmark added" (or "Edit bookmark"),
// the page as a rounded picture beside its Name and Folder, and Remove and
// Done at the foot. It does all the dialog did: Done or Return keeps the
// edits, as closing it any other way does (a click elsewhere, Escape, the tab
// leaving); Remove takes the bookmark away; the folder menu's last item opens
// the full editor.
//
// `price_tracking` sits under the fields when the page is a product. `done`
// runs after Done has kept the edits; `closed` once the bubble is closing and
// its edits are kept. The bubble is made, not shown: the caller adds its
// footnote and shows it with CreateAuxBubble.
std::unique_ptr<views::BubbleDialogDelegate> MakeBookmarkBubble(
    views::BubbleAnchor anchor,
    content::WebContents& web_contents,
    tabs::TabInterface& tab,
    BrowserWindowInterface& browser,
    const GURL& url,
    bool already_bookmarked,
    std::unique_ptr<views::View> price_tracking,
    base::OnceClosure done,
    base::OnceClosure closed);

// The page's own picture, once fetched, in place of its favicon.
void SetBookmarkBubbleImage(views::BubbleDialogDelegate& bubble,
                            const gfx::Image& image);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_BUBBLE_H_
