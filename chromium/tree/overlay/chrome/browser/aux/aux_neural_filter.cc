// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_neural_filter.h"

#include <algorithm>
#include <cstdint>
#include <map>
#include <memory>
#include <utility>

#include "base/strings/string_util.h"
#include "base/supports_user_data.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/profiles/profile.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"

namespace aux::neural_filter {

Rule::Rule() = default;
Rule::Rule(const Rule&) = default;
Rule& Rule::operator=(const Rule&) = default;
Rule::Rule(Rule&&) noexcept = default;
Rule& Rule::operator=(Rule&&) noexcept = default;
Rule::~Rule() = default;

namespace {

// Distinct string so -fmerge-all-constants never collides with another key.
const char kProfileStateKey[] = "aux.neural_filter.profile_state";
constexpr size_t kMaxTrackedTabs = 256;

class ProfileState final : public base::SupportsUserData::Data {
 public:
  ProfileState() = default;
  ~ProfileState() override = default;

  static ProfileState* Find(Profile* profile) {
    if (!profile || profile->IsOffTheRecord()) {
      return nullptr;
    }
    return static_cast<ProfileState*>(profile->GetUserData(kProfileStateKey));
  }

  static ProfileState* GetOrCreate(Profile* profile) {
    if (!profile || profile->IsOffTheRecord()) {
      return nullptr;
    }
    if (auto* existing = Find(profile)) {
      return existing;
    }
    auto owned = std::make_unique<ProfileState>();
    auto* ptr = owned.get();
    profile->SetUserData(kProfileStateKey, std::move(owned));
    return ptr;
  }

  void Set(bool enabled,
           bool engine_available,
           std::vector<Rule> rules,
           std::optional<int> tab_id,
           std::optional<int> muted_count,
           bool add_error) {
    enabled_ = enabled;
    engine_available_ = engine_available;
    rules_ = std::move(rules);
    if (add_error) {
      ++add_error_seq_;
    }
    if (tab_id && *tab_id >= 0 && muted_count) {
      const int clamped = std::max(0, *muted_count);
      if (clamped == 0) {
        tab_muted_counts_.erase(*tab_id);
      } else {
        if (tab_muted_counts_.size() >= kMaxTrackedTabs &&
            !tab_muted_counts_.contains(*tab_id)) {
          tab_muted_counts_.erase(tab_muted_counts_.begin());
        }
        tab_muted_counts_[*tab_id] = clamped;
      }
    }
    callbacks_.Notify();
  }

  void OptimisticToggle(const std::string& rule_id, bool enabled) {
    for (auto& rule : rules_) {
      if (rule.id == rule_id) {
        if (rule.enabled != enabled) {
          rule.enabled = enabled;
          callbacks_.Notify();
        }
        return;
      }
    }
  }

  void OptimisticRemove(const std::string& rule_id) {
    const size_t before = rules_.size();
    std::erase_if(rules_,
                  [&](const Rule& rule) { return rule.id == rule_id; });
    if (rules_.size() != before) {
      callbacks_.Notify();
    }
  }

  bool enabled() const { return enabled_; }
  bool engine_available() const { return engine_available_; }
  uint64_t add_error_seq() const { return add_error_seq_; }
  const std::vector<Rule>& rules() const { return rules_; }

  int muted_count(int tab_id) const {
    auto it = tab_muted_counts_.find(tab_id);
    return it == tab_muted_counts_.end() ? 0 : it->second;
  }

  base::CallbackListSubscription AddCallback(base::RepeatingClosure callback) {
    return callbacks_.Add(std::move(callback));
  }

 private:
  bool enabled_ = true;
  bool engine_available_ = true;
  uint64_t add_error_seq_ = 0;
  std::vector<Rule> rules_;
  std::map<int, int> tab_muted_counts_;
  base::RepeatingClosureList callbacks_;
};

void Dispatch(Profile* profile, base::DictValue request) {
  if (!profile || profile->IsOffTheRecord()) {
    return;
  }
  auto* router = extensions::EventRouter::Get(profile);
  if (!router) {
    return;
  }
  base::ListValue args;
  args.Append(std::move(request));
  router->DispatchEventToExtension(
      kAgentExtensionId,
      std::make_unique<extensions::Event>(
          extensions::events::AUXBROWSERPREFERENCES_ONNEURALFILTERREQUESTED,
          "auxBrowserPreferences.onNeuralFilterRequested",
          base::MakeRefCounted<extensions::EventArgs>(std::move(args)),
          profile));
}

}  // namespace

void SetState(Profile* profile,
              bool enabled,
              bool engine_available,
              std::vector<Rule> rules,
              std::optional<int> tab_id,
              std::optional<int> muted_count,
              bool add_error) {
  if (auto* state = ProfileState::GetOrCreate(profile)) {
    state->Set(enabled, engine_available, std::move(rules), tab_id, muted_count,
               add_error);
  }
}

bool IsEnabled(Profile* profile) {
  auto* state = ProfileState::Find(profile);
  return state ? state->enabled() : true;
}

bool IsEngineAvailable(Profile* profile) {
  auto* state = ProfileState::Find(profile);
  return state ? state->engine_available() : true;
}

uint64_t GetAddErrorSeq(Profile* profile) {
  auto* state = ProfileState::Find(profile);
  return state ? state->add_error_seq() : 0;
}

std::vector<Rule> GetRules(Profile* profile) {
  auto* state = ProfileState::Find(profile);
  return state ? state->rules() : std::vector<Rule>();
}

int GetMutedCount(Profile* profile, int tab_id) {
  auto* state = ProfileState::Find(profile);
  return state && tab_id >= 0 ? state->muted_count(tab_id) : 0;
}

base::DictValue GetStateDict(Profile* profile, std::optional<int> tab_id) {
  base::DictValue dict;
  dict.Set("enabled", IsEnabled(profile));
  dict.Set("engineAvailable", IsEngineAvailable(profile));
  base::ListValue rules_list;
  for (const auto& rule : GetRules(profile)) {
    base::DictValue item;
    item.Set("id", rule.id);
    item.Set("text", rule.text);
    item.Set("label", rule.display_label());
    item.Set("scope", rule.scope == "global" ? "global" : "space");
    if (!rule.space_id.empty()) {
      item.Set("spaceId", rule.space_id);
    }
    item.Set("enabled", rule.enabled);
    rules_list.Append(std::move(item));
  }
  dict.Set("rules", std::move(rules_list));
  if (tab_id && *tab_id >= 0) {
    dict.Set("tabId", *tab_id);
    dict.Set("mutedCount", GetMutedCount(profile, *tab_id));
  }
  return dict;
}

base::CallbackListSubscription AddStateCallback(
    Profile* profile,
    base::RepeatingClosure callback) {
  auto* state = ProfileState::GetOrCreate(profile);
  return state ? state->AddCallback(std::move(callback))
               : base::CallbackListSubscription();
}

void RequestAddRule(Profile* profile,
                    std::optional<int> tab_id,
                    const std::string& space_id,
                    const std::string& text,
                    const std::string& scope) {
  const std::string trimmed =
      std::string(base::TrimWhitespaceASCII(text, base::TRIM_ALL));
  if (trimmed.empty()) {
    return;
  }
  base::DictValue req;
  req.Set("kind", "add");
  if (tab_id && *tab_id >= 0) {
    req.Set("tabId", *tab_id);
  }
  if (!space_id.empty()) {
    req.Set("spaceId", space_id);
  }
  req.Set("text", trimmed);
  req.Set("scope", scope == "global" ? "global" : "space");
  Dispatch(profile, std::move(req));
}

void RequestToggleRule(Profile* profile,
                       std::optional<int> tab_id,
                       const std::string& space_id,
                       const std::string& rule_id,
                       bool enabled) {
  if (rule_id.empty()) {
    return;
  }
  if (auto* state = ProfileState::Find(profile)) {
    state->OptimisticToggle(rule_id, enabled);
  }
  base::DictValue req;
  req.Set("kind", "toggle");
  if (tab_id && *tab_id >= 0) {
    req.Set("tabId", *tab_id);
  }
  if (!space_id.empty()) {
    req.Set("spaceId", space_id);
  }
  req.Set("ruleId", rule_id);
  req.Set("enabled", enabled);
  Dispatch(profile, std::move(req));
}

void RequestRemoveRule(Profile* profile,
                       std::optional<int> tab_id,
                       const std::string& space_id,
                       const std::string& rule_id) {
  if (rule_id.empty()) {
    return;
  }
  if (auto* state = ProfileState::Find(profile)) {
    state->OptimisticRemove(rule_id);
  }
  base::DictValue req;
  req.Set("kind", "remove");
  if (tab_id && *tab_id >= 0) {
    req.Set("tabId", *tab_id);
  }
  if (!space_id.empty()) {
    req.Set("spaceId", space_id);
  }
  req.Set("ruleId", rule_id);
  Dispatch(profile, std::move(req));
}

void RequestOpenSettings(Profile* profile,
                         std::optional<int> tab_id,
                         const std::string& space_id) {
  base::DictValue req;
  req.Set("kind", "open-settings");
  if (tab_id && *tab_id >= 0) {
    req.Set("tabId", *tab_id);
  }
  if (!space_id.empty()) {
    req.Set("spaceId", space_id);
  }
  Dispatch(profile, std::move(req));
}

}  // namespace aux::neural_filter
