// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Native state cache and Site Panel bridge for the on-device neural web filter.
// The bundled Aux agent extension owns rule persistence and page filtering,
// pushing current rules and per-tab mute counts through
// auxBrowserPreferences.setNeuralFilterState and handling Site Panel actions
// via auxBrowserPreferences.onNeuralFilterRequested.
#ifndef CHROME_BROWSER_AUX_AUX_NEURAL_FILTER_H_
#define CHROME_BROWSER_AUX_AUX_NEURAL_FILTER_H_

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/callback_forward.h"
#include "base/values.h"

class Profile;

namespace aux::neural_filter {

struct Rule {
  Rule();
  Rule(const Rule&);
  Rule& operator=(const Rule&);
  Rule(Rule&&) noexcept;
  Rule& operator=(Rule&&) noexcept;
  ~Rule();

  std::string id;
  std::string text;
  // Normalized topic label shown across the Site Panel, in-page bar, and Settings.
  std::string label;
  std::string scope;     // "space" or "global"
  std::string space_id;  // optional; set when scope == "space"
  bool enabled = true;

  const std::string& display_label() const {
    return label.empty() ? text : label;
  }
};

// Replaces the cached rule list, enabled flag, and engine availability for
// `profile`, optionally updates the muted item count for `tab_id`, and records
// an add failure when `add_error` is true.
void SetState(Profile* profile,
              bool enabled,
              bool engine_available,
              std::vector<Rule> rules,
              std::optional<int> tab_id,
              std::optional<int> muted_count,
              bool add_error = false);

bool IsEnabled(Profile* profile);
bool IsEngineAvailable(Profile* profile);
uint64_t GetAddErrorSeq(Profile* profile);
std::vector<Rule> GetRules(Profile* profile);
int GetMutedCount(Profile* profile, int tab_id);
base::DictValue GetStateDict(Profile* profile, std::optional<int> tab_id);

// Runs `callback` whenever the profile's cached filter state changes.
base::CallbackListSubscription AddStateCallback(
    Profile* profile,
    base::RepeatingClosure callback);

// Dispatches a Site Panel action to the bundled Aux agent extension.
void RequestAddRule(Profile* profile,
                    std::optional<int> tab_id,
                    const std::string& space_id,
                    const std::string& text,
                    const std::string& scope);
void RequestToggleRule(Profile* profile,
                       std::optional<int> tab_id,
                       const std::string& space_id,
                       const std::string& rule_id,
                       bool enabled);
void RequestRemoveRule(Profile* profile,
                       std::optional<int> tab_id,
                       const std::string& space_id,
                       const std::string& rule_id);
void RequestOpenSettings(Profile* profile,
                         std::optional<int> tab_id,
                         const std::string& space_id);

}  // namespace aux::neural_filter

#endif  // CHROME_BROWSER_AUX_AUX_NEURAL_FILTER_H_
