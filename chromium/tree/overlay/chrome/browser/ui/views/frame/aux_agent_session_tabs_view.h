// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_SESSION_TABS_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_SESSION_TABS_VIEW_H_
#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"
class BrowserWindowInterface;
class TabStripModel;
class TabHoverCardController;
namespace tabs { class TabInterface; }
namespace aux {
class AgentSessionTabsSource;
class AgentSessionGroupView;
// The agent session rows in the Tabs section. Must be parented by the unpinned
// container beneath TabStripView before Refresh can create collection-node rows.
class AgentSessionTabsView final : public views::View {
  METADATA_HEADER(AgentSessionTabsView, views::View)
 public:
  AgentSessionTabsView(BrowserWindowInterface&, TabStripModel&,
                       TabHoverCardController&, base::RepeatingClosure changed);
  ~AgentSessionTabsView() override;
  bool RepresentsTab(const tabs::TabInterface&) const;
  void Retire();
  void Refresh();
  void SetExternalVisibility(bool visible);
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override;
  void Layout(PassKey) override;
  void AddedToWidget() override;
 private:
  void QueueRefresh();
  void ToggleCollapsed(const std::string& controller);
  void GroupHeightChanged();
  void LayoutChanged();
  void PreserveScrollAnchor(int old_height, int new_height);
  const raw_ref<TabHoverCardController> hover_;
  base::RepeatingClosure changed_;
  std::unique_ptr<AgentSessionTabsSource> source_;
  // One group per controller, top to bottom: Aux's own agent's ("Agent Tabs",
  // the empty controller) first, then each paired device's ("Grok Tabs") in
  // the order its first tab came.
  std::vector<std::pair<std::string, raw_ptr<AgentSessionGroupView>>> groups_;
  // Start quiet. Remember explicit expansion across tab churn.
  std::set<std::string> expanded_;
  int last_preferred_height_ = 0;
  bool external_visibility_ = true;
  bool refresh_pending_ = false;
  bool retired_ = false;
  base::WeakPtrFactory<AgentSessionTabsView> weak_{this};
};
}  // namespace aux
#endif
