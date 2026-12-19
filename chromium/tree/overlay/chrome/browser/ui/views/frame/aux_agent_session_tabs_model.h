// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_SESSION_TABS_MODEL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_SESSION_TABS_MODEL_H_

#include <map>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include "base/values.h"

namespace aux {
// The daemon reports the sessions associated with each target.
// Only the owned flag marks tabs created by an agent.
class AgentSessionTabsModel {
 public:
  AgentSessionTabsModel();
  ~AgentSessionTabsModel();
  struct Session {
    std::string parent_id;
    bool user_cli = false;
    // The short name of the paired device whose chat this is (the daemon's
    // `trigger.controller`); empty for Aux's own agent.
    std::string controller;
  };
  using Sessions = std::map<std::string, Session, std::less<>>;
  struct Target {
    std::string session_id;
    bool computer_use = false;
    // The agent opened this tab itself (a surface, or one from its script
    // tool); a tab the person attached is borrowed and never nests.
    bool owned = false;
  };
  using Targets = std::map<std::string, Target, std::less<>>;
  // The daemon's `sessions.tabs.lineage` answer: the chat each target belongs
  // to (a target with none is left out), and those chats with every parent.
  struct Lineage {
    Sessions sessions;
    Targets targets;
  };
  // At most this many targets per request; the caller merges the chunks.
  static constexpr size_t kLineageTargets = 64;
  static base::DictValue LineageInput(int account_id,
                                      std::span<const std::string> target_ids);
  static std::optional<Lineage> ParseLineage(std::string_view response);
  void Replace(Sessions sessions, Targets targets);
  void Clear();
  bool empty() const { return targets_.empty(); }
  std::optional<std::string> RootForTarget(std::string_view target_id) const;
  // The controller of the target's root session: what its tab is grouped
  // under, empty for Aux's own agent. None when the tab isn't represented.
  std::optional<std::string> ControllerForTarget(
      std::string_view target_id) const;
  // Fallback controller label derived from an actual native agent group's
  // title (e.g. "Grok Build tabs" -> "Grok Build", "Agent Tabs" -> "").
  static std::string ControllerFromGroupTitle(std::u16string_view title);
 private:
  Sessions sessions_;
  Targets targets_;
};
}  // namespace aux
#endif
