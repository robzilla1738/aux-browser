// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_TABS_AUX_REOPENED_TAB_H_
#define CHROME_BROWSER_UI_TABS_AUX_REOPENED_TAB_H_
#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <string_view>

namespace aux {
// What a closed tab carries into Recently Closed so Cmd+Shift+T puts it back
// in its own list: its sidebar entry and the place it had there. Session
// restore writes the same id key.
inline constexpr char kReopenedTabIdKey[] = "aux_organization_tab_id";
inline constexpr char kReopenedTabOrderKey[] = "aux_organization_tab_order";

void WriteReopenedTabExtraData(const std::string& id, std::optional<uint64_t> order,
                               std::map<std::string, std::string>& extra_data);
// The recorded place, if it was recorded and reads back exactly.
std::optional<uint64_t> ReadReopenedTabOrder(const std::map<std::string, std::string>& extra_data);

struct ReopenedTabPlacement {
  // Where the entry goes back in its list; past the end means last.
  uint64_t index = 0;
  // The entry belongs to another Space than the one shown: the window
  // switches there, so the tab reopens where it was closed.
  bool switch_space = false;
  bool operator==(const ReopenedTabPlacement&) const = default;
};
ReopenedTabPlacement PlaceReopenedTab(std::optional<uint64_t> order, std::string_view entry_space,
                                      std::string_view active_space);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_TABS_AUX_REOPENED_TAB_H_
