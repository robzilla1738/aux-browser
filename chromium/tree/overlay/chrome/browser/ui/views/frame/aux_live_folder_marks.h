// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIVE_FOLDER_MARKS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIVE_FOLDER_MARKS_H_

#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include "base/functional/function_ref.h"
#include "base/time/time.h"

// Live folders' marks in the sidebar as the
// daemon gives them, and what this Mac did that the daemon hasn't confirmed
// yet, which no answer may undo.
namespace aux::live_folders {
// The organization's deepest nesting (organization::kMaxDepth).
inline constexpr size_t kMaxDepth = 128;

enum class Kind { kFeed, kGitHub };
// `kReady`: filled from its source; `kChecking`: a fill is under way;
// `kError`: the last check failed (`message` says why); `kWaiting`: not
// filled on this Mac yet.
enum class State { kReady, kChecking, kError, kWaiting };
struct Mark {
  std::string id, entry_id;
  Kind kind = Kind::kFeed;
  State state = State::kWaiting;
  std::string message;
  std::optional<base::Time> checked_at;
  int unread = 0;
  bool operator==(const Mark&) const = default;
};
// Each unread link, with when it was last active as the marks came: a later
// activation is the person opening it.
using Unread = std::map<std::string, uint64_t, std::less<>>;
using Ids = std::multiset<std::string, std::less<>>;
// What this Mac did that the daemon hasn't confirmed yet: links opened, and
// live folders (by id) being marked read, stopped or updated.
struct Pending {
  std::set<std::string, std::less<>> opened;
  Ids cleared, stopped, updating;
};

// Lays `pending` over `marks` and `unread`: opened links and the links of
// folders being marked read or stopped lose their dots, a stopped folder its
// mark, a folder being updated reads "Updating…". Laying it again changes
// nothing more. `parent` gives an entry's folder entry, empty for none.
void ApplyPending(const Pending& pending,
                  std::vector<Mark>& marks,
                  Unread& unread,
                  base::FunctionRef<std::string_view(std::string_view)> parent);

// Reads of the marks and the actions that can make them stale, in the order
// they began. An answer holds every action only when its read was asked after
// the latest action began and after the daemon answered the latest one.
class ReadOrder {
 public:
  // A read begins: its place, for `Holds`.
  uint64_t Asked() { return ++sequence_; }
  // An action began, or the daemon answered one.
  void Acted() { acted_ = ++sequence_; }
  bool Holds(uint64_t asked) const { return asked > acted_; }

 private:
  uint64_t sequence_ = 0, acted_ = 0;
};
}  // namespace aux::live_folders

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIVE_FOLDER_MARKS_H_
