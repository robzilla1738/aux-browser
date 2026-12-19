// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_PROFILE_PREVIEW_DATA_H_
#define CHROME_BROWSER_UI_AUX_PROFILE_PREVIEW_DATA_H_

#include <string>
#include <vector>

#include "base/files/file_path.h"

class BrowserWindowInterface;
class TabStripModel;
namespace aux {
struct ProfilePreviewTabInfo {
  std::u16string title;
  bool active = false;
  bool pinned = false;
  bool operator==(const ProfilePreviewTabInfo&) const = default;
};
struct ProfilePreviewData {
  std::vector<ProfilePreviewTabInfo> tabs;
  int selected_index = 0;
};

// Read the live title, active state and pin state.
ProfilePreviewData CaptureProfilePreviewData(const TabStripModel& model);
// Look in the current window, another normal window, the hidden cache,
// then the source window's saved per-path metadata. Does not load a profile.
ProfilePreviewData GetProfilePreviewData(BrowserWindowInterface& source,
                                        const base::FilePath& target_path);
}  // namespace aux
#endif  // CHROME_BROWSER_UI_AUX_PROFILE_PREVIEW_DATA_H_
