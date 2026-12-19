// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/ui/tabs/aux_reopened_tab.h"

#include <limits>

#include "base/strings/string_number_conversions.h"

namespace aux {
void WriteReopenedTabExtraData(const std::string& id, std::optional<uint64_t> order,
                               std::map<std::string, std::string>& extra_data) {
  extra_data[kReopenedTabIdKey] = id;
  if (order) extra_data[kReopenedTabOrderKey] = base::NumberToString(*order);
}

std::optional<uint64_t> ReadReopenedTabOrder(const std::map<std::string, std::string>& extra_data) {
  const auto found = extra_data.find(kReopenedTabOrderKey);
  uint64_t order = 0;
  // Only the exact text this wrote: no sign, spaces or leading zeros.
  if (found == extra_data.end() || !base::StringToUint64(found->second, &order) ||
      base::NumberToString(order) != found->second)
    return std::nullopt;
  return order;
}

ReopenedTabPlacement PlaceReopenedTab(std::optional<uint64_t> order, std::string_view entry_space,
                                      std::string_view active_space) {
  return {order.value_or(std::numeric_limits<uint64_t>::max()), entry_space != active_space};
}
}  // namespace aux
