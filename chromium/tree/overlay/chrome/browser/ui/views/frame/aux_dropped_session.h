// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DROPPED_SESSION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DROPPED_SESSION_H_

#include "base/functional/callback_forward.h"

class BrowserWindowInterface;
namespace content {
struct DropData;
struct OpenURLParams;
class WebContents;
}  // namespace content

// A session file another coding tool wrote (a Claude Code transcript, a Codex
// rollout, an `opencode export`), dropped on a web page, continues in Aux as
// one dropped on Aux's own pages does. The page
// gets the drop first, so a page that takes files (an upload) still does; only
// when it leaves the drop to the browser, which would open the file as a page
// in a new tab, does the file go to Aux instead. Any other file opens as before.

namespace aux {

// Before the page gets a drop: reads the start of each `.jsonl` and `.json`
// file in it off the UI thread and remembers on `contents` the ones that are
// sessions (aux_session_file.h). `proceed` then runs, at once when there is
// nothing to read. Nothing is read in an off-the-record profile.
void ReadDroppedSessions(content::WebContents& contents,
                         const content::DropData& drop,
                         base::OnceClosure proceed);

// Takes the browser's opening of a dropped file in a new tab when the file is
// one of the sessions of the drop that just reached `source`: the first such
// opening keeps all of that drop's sessions under a one-time token
// (aux_dropped_session_store.h) and opens the Chats page with it in `browser`
// (aux_chat_navigation.h `OpenDroppedSessions`), which continues them; the
// rest are already on their way. False, for the opening to go ahead, for anything else, or when
// `browser` can't show Aux's pages.
bool ContinueDroppedSession(BrowserWindowInterface& browser,
                            content::WebContents* source,
                            const content::OpenURLParams& params);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DROPPED_SESSION_H_
