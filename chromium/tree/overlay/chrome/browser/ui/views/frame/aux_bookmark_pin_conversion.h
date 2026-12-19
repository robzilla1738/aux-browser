// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_PIN_CONVERSION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_BOOKMARK_PIN_CONVERSION_H_

#include <optional>
#include "base/functional/callback.h"
#include "components/tabs/public/tab_interface.h"

class BrowserWindowInterface;
class VerticalPinnedTabEntriesView;
namespace bookmarks { class BookmarkNode; }
namespace aux {

// Convert the dragged URL bookmark into an entry in the saved
// pins. The optional handle comes from the actual bookmark association owner.
// Conversion success precedes removal from the real loaded BookmarkModel.
void ConvertBookmarkToPinnedEntry(
    BrowserWindowInterface& browser,
    VerticalPinnedTabEntriesView& pinned_entries,
    const bookmarks::BookmarkNode& node,
    std::optional<tabs::TabHandle> associated_tab,
    base::OnceCallback<void(bool)> done);

}  // namespace aux
#endif
