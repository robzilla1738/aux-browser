// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_SESSION_TABS_SOURCE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_SESSION_TABS_SOURCE_H_
#include <memory>
#include <optional>
#include <string>
#include <vector>
#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/memory/raw_ptr.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/views/frame/aux_agent_session_tabs_model.h"
#include "chrome/browser/ui/views/frame/aux_daemon_event_bus.h"
#include "components/tabs/public/tab_interface.h"
class BrowserWindowInterface;
class Profile;
class TabStripModel;
namespace network { class SimpleURLLoader; }
namespace aux {
class AuxWindowSeen;
// Track live tab handles, targets and authenticated
// session ancestry. The visual owner must preserve its separate ancestor check.
class AgentSessionTabsSource final : public TabStripModelObserver {
 public:
  AgentSessionTabsSource(BrowserWindowInterface&, TabStripModel&,
                        base::RepeatingClosure changed);
  ~AgentSessionTabsSource() override;
  void Start();
  void Retire();
  bool RepresentsTab(const tabs::TabInterface&) const;
  struct Entry {
    tabs::TabHandle handle;
    // The paired device whose chat opened the tab; empty for Aux's own agent.
    std::string controller;
    bool operator==(const Entry&) const = default;
  };
  const std::vector<Entry>& order() const { return order_; }
 private:
  // The tab's controller when this owner represents it.
  std::optional<std::string> ControllerFor(const tabs::TabInterface&) const;
  bool HasAnyAgentGroupTab() const;
  bool ScopeCurrent() const;
  bool PollAllowed() const;
  void Poll();
  void Authorized(std::optional<std::string> authorization);
  // Asks for the next chunk of `targets_`, or replaces the graph once all answered.
  void ResolveNext();
  void Resolved(std::optional<std::string> body);
  void Finished(bool succeeded);
  bool IsEventBusConnected() const;
  void EnsureEventBusSubscription();
  void OnEventBusUpdate(AuxDaemonEventBus::Update update);
  void OnWindowVisibilityChanged();
  void OnProfileBindingChanged();
  void OnDaemonStateChanged();
  void RequestDebouncedPoll();
  void ScheduleFallback();
  void ScheduleReconcile(bool force = false);
  void Reconcile(bool force = false);
  void OnTabStripModelChanged(TabStripModel*, const TabStripModelChange&,
                             const TabStripSelectionChange&) override;
  void OnTabChangedAt(tabs::TabInterface*, TabChangeType) override;
  void TabGroupedStateChanged(TabStripModel*,
      std::optional<tab_groups::TabGroupId>,
      std::optional<tab_groups::TabGroupId>, tabs::TabInterface*, int) override;
  void OnTabGroupChanged(const TabGroupChange&) override;
  void OnTabStripModelDestroyed(TabStripModel*) override;
  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  raw_ptr<TabStripModel> tabs_;
  base::FilePath original_profile_path_;
  int account_ = -1;
  base::RepeatingClosure changed_;
  AgentSessionTabsModel graph_;
  AgentSessionTabsModel::Lineage pending_;
  std::vector<std::string> targets_;
  std::vector<Entry> order_;
  size_t cursor_ = 0;
  bool running_ = false;
  bool polling_ = false;
  bool poll_again_ = false;
  bool dirty_while_hidden_ = false;
  bool window_was_shown_ = false;
  bool force_authorization_ = false;
  bool reconcile_queued_ = false;
  bool reconcile_force_ = false;
  int fallback_failures_ = 0;
  std::optional<int> subscribed_account_;
  base::WeakPtr<Profile> subscribed_profile_;
  base::CallbackListSubscription event_bus_sub_;
  base::CallbackListSubscription binding_changed_;
  base::CallbackListSubscription daemon_state_sub_;
  std::unique_ptr<AuxWindowSeen> window_seen_;
  std::string authorization_;
  base::OneShotTimer timer_;
  base::OneShotTimer debounce_timer_;
  base::TimeTicks last_poll_;
  std::unique_ptr<network::SimpleURLLoader> loader_;
  base::WeakPtrFactory<AgentSessionTabsSource> weak_{this};
};
}  // namespace aux
#endif
