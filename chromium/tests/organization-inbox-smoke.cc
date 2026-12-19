// Used by organization-inbox-smoke.py. Stand in for the UI task runner and
// Chromium's data containers, keeping the real decision and sequencing code.
#include <cassert>
#include <deque>
#include <functional>
#include <iostream>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace base {
struct DictValue;
using Value = DictValue;
struct ListValue : std::vector<Value> {
  void Append(Value item);
};
struct DictValue {
  std::map<std::string, DictValue, std::less<>> objects;
  std::map<std::string, std::string> strings;
  std::map<std::string, bool> flags;
  ListValue ops;

  bool is_dict() const { return true; }
  auto begin() const { return objects.begin(); }
  auto end() const { return objects.end(); }
  void Set(std::string key, bool flag) { flags[key] = flag; }
  DictValue& GetDict() { return *this; }
  const DictValue& GetDict() const { return *this; }
  const DictValue* GetIfDict() const { return this; }
  const DictValue* FindDict(std::string_view key) const {
    auto it = objects.find(key);
    return it == objects.end() ? nullptr : &it->second;
  }
  const ListValue* FindList(std::string_view key) const { return key == "ops" ? &ops : nullptr; }
  const std::string* FindString(const std::string& key) const {
    auto it = strings.find(key);
    return it == strings.end() ? nullptr : &it->second;
  }
  std::optional<bool> FindBool(const std::string& key) const {
    auto it = flags.find(key);
    if (it == flags.end()) return {};
    return it->second;
  }
  bool operator==(const DictValue&) const = default;
};
void ListValue::Append(Value item) { push_back(std::move(item)); }
struct OnceClosure {
  std::function<void()> callback;
  template <typename F> OnceClosure(F f) : callback(std::move(f)) {}
  OnceClosure(OnceClosure&&) = default;
  void Run() && { std::exchange(callback, {})(); }
};
struct ScopedClosureRunner {
  OnceClosure callback;
  explicit ScopedClosureRunner(OnceClosure f) : callback(std::move(f)) {}
  ~ScopedClosureRunner() { std::move(callback).Run(); }
};
template <typename F, typename... Args>
auto BindOnce(F f, Args... args) { return std::bind_front(f, std::move(args)...); }

std::deque<OnceClosure> posted;
struct SequencedTaskRunner {
  static SequencedTaskRunner* GetCurrentDefault() {
    static SequencedTaskRunner runner;
    return &runner;
  }
  void PostTask(int, OnceClosure closure) { posted.push_back(std::move(closure)); }
};
void Pump() {
  while (!posted.empty()) {
    auto work = std::move(posted.front());
    posted.pop_front();
    std::move(work).Run();
  }
}
}  // namespace base

#define FROM_HERE 0
struct InboxState {
  bool loaded = true, writing = false, busy = false, drain_requested = false;
  std::deque<base::OnceClosure> waiters;
} state;
base::DictValue data;
auto& Inbox() { return state; }
const base::DictValue* PeekInbox() { return state.loaded && !state.writing ? &data : nullptr; }

struct Profile {} primary;
Profile* ProfileForGroup(std::string_view name) { return name == "default" ? &primary : nullptr; }
bool InstallationAuthority(Profile* caller) { return caller == &primary; }
std::string AccountBinding(Profile*) { return "fixture"; }
std::set<std::string>& Draining() {
  static std::set<std::string> draining;
  return draining;
}
void DrainGroup(std::string group);

#include "inbox-under-test.h"

std::vector<std::string> drained;
void DrainGroup(std::string group) {
  assert(state.busy && !state.writing);
  assert(Draining().erase(group));
  drained.push_back(group);
  FinishInboxWork();
}

void CheckFreshGroupsAndRetries() {
  auto& groups = data.objects["groups"].objects;
  groups["Default"];
  groups["Profile 1"];
  for (auto name : {"Profile 2", "Profile 3", "Profile 4"}) {
    groups[name].flags["fresh"] = true;
    assert(FreshGroup(name));
  }
  for (auto& [name, row] : groups) {
    row.strings["binding"] = "fixture";
    assert(!InboxPending(name));
  }
  assert(!FreshGroup("Default"));
  auto& ops = groups["Profile 3"].ops;
  base::DictValue pending;
  pending.strings = {{"object", "uuid:first"}, {"receipt", "original"}};
  pending.strings["session"] = "first session";
  pending.objects["op"].strings = {{"op", "upsertBookmark"}, {"uuid", "first"}};
  CoalesceOrganizationSyncOperation(ops, pending);
  auto retry = pending;
  retry.strings["receipt"] = "second";
  retry.strings["session"] = "next session";
  retry.flags["transferPrepared"] = true;
  CoalesceOrganizationSyncOperation(ops, retry);
  pending.flags["transferPrepared"] = true;
  assert(ops.size() == 1 && ops.front() == pending);
  retry.flags.clear();
  CoalesceOrganizationSyncOperation(ops, retry);
  assert(ops.size() == 1 && ops.front() == pending);
  retry.objects["op"].strings["title"] = "Updated";
  CoalesceOrganizationSyncOperation(ops, retry);
  assert(ops.size() == 1 && ops.front() == retry);
  assert(InboxPending("Profile 3"));
  assert(!InboxPending("Profile 2"));
}

void CheckScheduler() {
  auto& groups = data.objects["groups"].objects;
  groups["Profile 1"].ops.emplace_back();
  groups["Profile 2"].ops.emplace_back();
  groups["Profile 2"].strings["binding"] = "foreign";

  // A write can outlive its caller. The next reader must wait for both.
  std::vector<int> calls;
  state.loaded = false;
  EnqueueInboxWork([&] { calls.push_back(1); });
  EnqueueInboxWork([&] { calls.push_back(2); });
  DrainInboxes();
  DrainInboxes();
  assert(calls.empty());
  state.loaded = true;
  NotifyInboxWaiters();
  NotifyInboxWaiters();
  assert(calls == std::vector<int>{1});
  state.writing = true;
  FinishInboxWork();
  base::Pump();
  assert(calls == std::vector<int>{1});
  state.writing = false;
  NotifyInboxWaiters();
  assert((calls == std::vector<int>{1, 2}));
  assert(drained.empty());
  FinishInboxWork();
  base::Pump();
  assert((drained == std::vector<std::string>{"Profile 1", "Profile 3"}));
  assert(!state.busy && !state.drain_requested && state.waiters.empty());
}

// Compile the fallback as written in the native apply path. Its inputs
// model a temporarily absent Space directory and a durable inbox.
namespace org { constexpr auto kDefaultGroup = "Default"; }
struct Mappings {
  base::DictValue keys;
  Mappings* local_state() { return this; }
  const base::DictValue& GetDict(int) const { return keys; }
};
struct Routing {
  Mappings mappings;
  Mappings* g_browser_process = &mappings;
  int kGroups = 0;
  struct { Profile* get() { return &primary; } } caller_;
  std::optional<base::DictValue> inbox = base::DictValue();
  const auto& ReadInbox() { return inbox; }
  std::string Result(const char*, std::string reason) { return reason; }
  std::string Destination(std::string action, std::string id, std::string group = {}) {
    const auto* type = &action;
    const auto* space = &id;
#include "route-under-test.h"
    return group;
  }
};

void CheckQueuedSpaceRouting() {
  Routing route;
  auto& groups = route.inbox->objects["groups"].objects;
  auto add = [&](std::string group, std::string key, std::string id) {
    auto& row = groups[group];
    row.strings["binding"] = "fixture";
    row.ops.emplace_back().objects["op"].strings = {
        {"op", "upsertSpace"}, {"spaceId", id}, {"groupKey", key}};
  };
  add("Profile 1", "g", "alpha");
  assert(route.Destination("upsertBookmark", "alpha") == "GROUP_NOT_LOADED");
  route.mappings.keys.strings["g"] = "Profile 1";
  assert(route.Destination("upsertBookmark", "alpha") == "Profile 1");
  assert(route.Destination("upsertEntry", "alpha") == "Profile 1");
  assert(route.Destination("upsertBookmark", "beta") == "GROUP_NOT_LOADED");
  assert(route.Destination("upsertBookmark", "alpha", "Profile 3") == "Profile 3");
  groups["Profile 1"].strings["binding"] = "other";
  assert(route.Destination("upsertBookmark", "alpha") == "GROUP_NOT_LOADED");
  groups["Profile 1"].strings["binding"] = "fixture";
  add("Default", "default", "beta");
  assert(route.Destination("upsertBookmark", "beta") == "Default");
  add("Profile 2", "h", "alpha");
  route.mappings.keys.strings["h"] = "Profile 2";
  assert(route.Destination("upsertBookmark", "alpha") == "STALE_BASE");
  route.inbox.reset();
  assert(route.Destination("upsertBookmark", "alpha") == "INBOX_READ_FAILED");
}

int main() {
  CheckQueuedSpaceRouting();
  CheckFreshGroupsAndRetries();
  CheckScheduler();
  std::cout << "Native organization inbox smoke passed.\n";
}
