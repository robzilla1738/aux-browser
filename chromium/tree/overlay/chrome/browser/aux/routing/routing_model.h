// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ROUTING_ROUTING_MODEL_H_
#define CHROME_BROWSER_AUX_ROUTING_ROUTING_MODEL_H_
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
#include "base/values.h"
#include "url/gurl.h"
namespace aux::routing {
struct Destination { std::string profile_id; std::string space_id; };
struct Rule {
  std::string id, host, path;
  bool enabled = true, subdomains = false;
  int priority = 0;
  Destination destination;
};
struct Configuration { std::string revision; std::vector<Rule> rules; };
struct Decoded { std::optional<Configuration> config; std::string error; };
// Versioned, bounded and strict. Unknown fields are refused, not discarded.
Decoded DecodeConfiguration(const base::DictValue&);
base::DictValue EncodeConfiguration(const Configuration&);
bool RoutableUrl(const GURL&);
// A matched destination is returned even when unavailable. Availability belongs
// to the native owner and may never cause selection of another rule/profile.
const Rule* Match(const Configuration&, const GURL&);
// Retargets every rule matching `(old_profile_id, old_space_id)` to
// `(new_profile_id, new_space_id)`, preserving rule IDs, priorities, hosts,
// paths, subdomains, and enabled state. Returns whether any rule changed.
bool RemapSpaceRoutingConfiguration(Configuration& config,
                                    std::string_view old_profile_id,
                                    std::string_view old_space_id,
                                    const std::string& new_profile_id,
                                    const std::string& new_space_id);
// A data group as `aux list` prints it: its id and name, and each of its
// Spaces' id and name.
struct ProfileRow {
  std::string id, name;
  std::vector<std::pair<std::string, std::string>> spaces;
};
// The data group a CLI command acts for. `selector` is what `aux list` prints:
// a group's id or name, or one of its Spaces' id or name. An id wins over a
// name, and a name more than one group answers to picks none. With no
// selector, tasks run where the person is: the front window's group
// (`front`), else the main one (`main`), else the only one. Empty when
// nothing fits.
std::string ChooseProfile(const std::vector<ProfileRow>& rows,
                          std::string_view selector,
                          std::string_view front,
                          std::string_view main);
}  // namespace aux::routing
#endif
