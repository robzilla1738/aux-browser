// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_COCOA_APPLESCRIPT_BOOKMARK_MODEL_APPLESCRIPT_H_
#define CHROME_BROWSER_UI_COCOA_APPLESCRIPT_BOOKMARK_MODEL_APPLESCRIPT_H_

namespace bookmarks {
class BookmarkModel;
}

// The loaded bookmark model AppleScript may use. On Aux this is the default
// data group's model only; an isolated Space's hidden backing profile is never
// resolved or synchronously loaded for scripting.
bookmarks::BookmarkModel* GetLoadedBookmarkModelForAppleScript();

#endif  // CHROME_BROWSER_UI_COCOA_APPLESCRIPT_BOOKMARK_MODEL_APPLESCRIPT_H_
