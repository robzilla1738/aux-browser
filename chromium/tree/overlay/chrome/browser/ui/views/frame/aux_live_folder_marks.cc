// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_live_folder_marks.h"

#include <algorithm>

namespace aux::live_folders {
namespace {
// The live folder in `marks` that holds `entry_id`, at any depth, if any.
Mark* Holding(std::vector<Mark>& marks,
              std::string_view entry_id,
              base::FunctionRef<std::string_view(std::string_view)> parent) {
  for (size_t depth = 0; depth <= kMaxDepth; ++depth) {
    entry_id = parent(entry_id);
    if (entry_id.empty()) {
      return nullptr;
    }
    const auto mark = std::ranges::find(marks, entry_id, &Mark::entry_id);
    if (mark != marks.end()) {
      return &*mark;
    }
  }
  return nullptr;
}
}  // namespace

void ApplyPending(const Pending& pending,
                  std::vector<Mark>& marks,
                  Unread& unread,
                  base::FunctionRef<std::string_view(std::string_view)> parent) {
  std::erase_if(unread, [&](const auto& item) {
    Mark* folder = Holding(marks, item.first, parent);
    if (pending.opened.contains(item.first)) {
      if (folder && folder->unread > 0) {
        --folder->unread;
      }
      return true;
    }
    return folder && (pending.cleared.contains(folder->id) ||
                      pending.stopped.contains(folder->id));
  });
  for (auto& mark : marks) {
    if (pending.cleared.contains(mark.id)) {
      mark.unread = 0;
    }
    if (pending.updating.contains(mark.id)) {
      mark.state = State::kChecking;
    }
  }
  // A stopped folder is an ordinary one: no mark.
  std::erase_if(marks, [&](const Mark& mark) {
    return pending.stopped.contains(mark.id);
  });
}
}  // namespace aux::live_folders
