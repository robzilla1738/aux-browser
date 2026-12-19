// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_OPEN_SPACE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_OPEN_SPACE_H_

#include <string>

#include "base/functional/callback_forward.h"

class BrowserWindowInterface;

namespace aux {

// Opens a Space in this window, moving it to the Space's data group first if
// it lives in another one. False means the request was not accepted.
bool OpenSpace(BrowserWindowInterface& browser,
               const std::string& group,
               const std::string& id);

// The same, then `opened` runs once with the window now showing the Space:
// this one, or its data group's window that took its place. Null when the
// Space could not be opened.
bool OpenSpace(BrowserWindowInterface& browser,
               const std::string& group,
               const std::string& id,
               base::OnceCallback<void(BrowserWindowInterface*)> opened);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_OPEN_SPACE_H_
