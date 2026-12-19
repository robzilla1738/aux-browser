// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_closed_new_tab_archive.h"

namespace aux {

std::optional<std::string> ClosedNewTabToArchive(
    const std::vector<std::string>& rows,
    const base::flat_set<std::string>& open,
    bool quitting) {
  if (quitting) return std::nullopt;
  for (const auto& id : rows)
    if (!open.contains(id)) return id;
  return std::nullopt;
}

}  // namespace aux
