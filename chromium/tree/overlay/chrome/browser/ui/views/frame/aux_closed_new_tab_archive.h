// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CLOSED_NEW_TAB_ARCHIVE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CLOSED_NEW_TAB_ARCHIVE_H_

#include <optional>
#include <string>
#include <vector>

#include "base/containers/flat_set.h"

namespace aux {

// The first New Tab row (from `rows`, in list order) whose page is open in no
// window (`open` holds every open tab's row id, across all of the profile's
// windows), or nullopt. A New Tab row open nowhere holds nothing, so it leaves
// the list instead of piling up as windows close. Nothing leaves while the app
// is quitting: its windows close then, but session restore brings their tabs
// back with these ids.
std::optional<std::string> ClosedNewTabToArchive(
    const std::vector<std::string>& rows,
    const base::flat_set<std::string>& open,
    bool quitting);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CLOSED_NEW_TAB_ARCHIVE_H_
