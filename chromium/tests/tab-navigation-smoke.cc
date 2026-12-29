// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include <algorithm>
#include <cassert>
#include <iostream>
#include <optional>
#include <string>
#include <vector>

#include "components/split_tabs/split_pane_tree.h"

#define BUILDFLAG(flag) 1
#define CHECK(condition, ...) assert(condition)

namespace split_tabs { using SplitTabId = int; }
using Tree = split_tabs::SplitPaneTree;
struct TabStripModel;
namespace tab_groups { using TabGroupId = int; }
namespace tabs {
struct TabInterface;
struct TabHandle {
  TabInterface* tab;
  TabInterface* Get() const { return tab; }
  bool operator==(const TabHandle&) const = default;
};
struct TabInterface {
  TabStripModel* owner;
  bool current_space = true;
  bool pinned = false;
  bool selected = false;
  bool excluded = false;
  bool ghost = false;
  int64_t node_id = 0;
  std::optional<int> split;

  TabStripModel* owning_model() const { return owner; }
  bool IsPinned() const { return pinned; }
  bool IsSplit() const { return split.has_value(); }
  std::optional<int> GetSplit() const { return split; }
  std::optional<int> GetGroup() const { return std::nullopt; }
  TabHandle GetHandle() { return {this}; }
  TabInterface* GetContents() { return this; }
};
using TabModel = TabInterface;
}  // namespace tabs

using Tab = tabs::TabInterface;
using Handles = std::vector<tabs::TabHandle>;
enum ContextMenuCommand { CommandCloseTabsToRight, CommandCloseOtherTabs };
struct TabStripModel {
  std::vector<Tab*> pages;
  Tab* active = nullptr;
  std::optional<Tree> tree;
  struct Selection {
    bool IsSelected(Tab* tab) const { return tab->selected; }
  } selection_model_;

  auto begin() const { return pages.begin(); }
  auto end() const { return pages.end(); }
  std::optional<int> GetFocusedGroup() const { return std::nullopt; }
  Handles GetTabsClosedByCommand(tabs::TabHandle, ContextMenuCommand) const;
  Tab* GetActiveTab() const { return active; }
  const TabStripModel* GetSplitData(int) const { return this; }
  const TabStripModel* visual_data() const { return this; }
  const std::optional<Tree>& pane_tree() const { return tree; }
  auto ListTabs() const { return pages; }
  size_t GetIndexOfTab(Tab* tab) const {
    return std::ranges::find(pages, tab) - pages.begin();
  }
  void ActivateTabAt(size_t index) { active = pages.at(index); }
};
namespace tabs::TabCollection {
auto TabIterator(Tab* tab) {
  const auto& pages = tab->owner->pages;
  return std::ranges::find(pages, tab);
}
}  // namespace tabs::TabCollection

struct BrowserWindowInterface {
  TabStripModel* strip;
  TabStripModel* GetTabStripModel() const { return strip; }
};
namespace aux {
namespace ghost {
bool IsGhost(Tab* page) { return page->ghost; }
}  // namespace ghost
struct AuxOrganizationWindowController {
  static const AuxOrganizationWindowController* GetForTabStripModel(const TabStripModel*) {
    static const AuxOrganizationWindowController window;
    return &window;
  }
  bool ShowsInStrip(const Tab& tab) const { return tab.current_space; }
  bool HasOrdinaryEligibility() const { return true; }
  bool OrdinaryEligible(const Tab& tab) const { return !tab.node_id && !tab.excluded; }
  std::optional<int64_t> OpenBookmarkNodeId(Tab&) const;
  const TabStripModel* model_ = nullptr;
};
}  // namespace aux
using aux::AuxOrganizationWindowController;
bool IsBookmarkTabExcluded(Tab* tab, const TabStripModel*) { return tab->excluded; }
Tab* GetBookmarkTabRepresentation(Tab* tab) { return tab->node_id ? tab : nullptr; }

enum class EndDragReason { kComplete, kCancel };
struct SplitDrop {
  tabs::TabHandle target_;
#include "target.inc"
};
struct TabDragController {
  SplitDrop* aux_split_drop_;
  bool HasAuxSplitTarget() const;
};
#include "commands.inc"

bool CommitBookmark(TabDragController* drag_controller_, EndDragReason reason) {
  bool released_ = false;
#include "release.inc"
  return released_;
}

// The strip branch for a tab outside all top-level folders.
bool Visible(Tab* tab) {
  auto* active = tab->owner->GetActiveTab();
  auto* window = AuxOrganizationWindowController::GetForTabStripModel(tab->owner);
  const auto bookmark = window->OpenBookmarkNodeId(*tab);
  bool hidden[1];
  constexpr int i = 0;
#include "visibility.inc"
  return !hidden[i];
}

// Only pages missing from SidebarOrder reach this branch of the switcher.
bool Switchable(Tab* page, bool id) {
  auto* strip = page->owner;
  auto* controller = AuxOrganizationWindowController::GetForTabStripModel(strip);
  const bool scoped = true;
  struct { std::string owner = "loaded"; } result;
  for (auto* tab : {page}) {
#include "switcher.inc"
    return true;
  }
  return false;
}

int main() {
  TabStripModel strip;
  Tab left{&strip}, active{&strip}, right{&strip}, other{&strip}, pin{&strip};
  pin.pinned = true;
  other.current_space = false;
  strip.active = &active;
  strip.pages = {&pin, &left, &active, &other, &right};
  auto close = [&](ContextMenuCommand cmd) {
    return strip.GetTabsClosedByCommand(active.GetHandle(), cmd);
  };
  assert(close(CommandCloseOtherTabs) == Handles({{&left}, {&right}}));
  assert(close(CommandCloseTabsToRight) == Handles({{&right}}));
  active.selected = right.selected = true;
  assert(close(CommandCloseTabsToRight).empty());
  assert(close(CommandCloseOtherTabs) == Handles({{&left}}));

  active.selected = right.selected = false;
  active.split = right.split = 7;
  assert(close(CommandCloseTabsToRight).empty());
  active.split.reset();
  right.split.reset();

  SplitDrop preview{{&active}};
  TabDragController drag{&preview};
  assert(!CommitBookmark(&drag, EndDragReason::kComplete));
  preview.target_ = {nullptr};
  assert(CommitBookmark(&drag, EndDragReason::kComplete));
  assert(!CommitBookmark(&drag, EndDragReason::kCancel));

  left.node_id = other.node_id = 42;
  assert(Visible(&left) && Switchable(&left, false) && Switchable(&left, true));
  assert(!Visible(&other) && !Switchable(&other, false));
  left.excluded = true;
  assert(!Visible(&left) && !Switchable(&left, false));
  assert(Visible(&right) && Switchable(&right, false) && !Switchable(&right, true));

  BrowserWindowInterface browser{&strip};
  left.split = active.split = right.split = 1;
  strip.active = &left;
  strip.pages = {&left, &active, &right};
  strip.tree = Tree::Pair(Tree::Axis::kHorizontal);
  auto middle = strip.tree->pane_slots().back();
  assert(strip.tree->SplitLeaf(middle, 17, Tree::Axis::kVertical, false));
  assert(strip.tree->SwapLeaves(middle, 17));
  auto cycle = [&](int direction, Tab* expected) {
    assert(CycleNativeSplitPane(browser, direction));
    assert(strip.active == expected);
  };
  cycle(1, &right);
  cycle(1, &active);
  cycle(1, &left);
  cycle(-1, &active);
  cycle(-1, &right);
  strip.tree.reset();
  strip.pages = {&left, &right};
  cycle(1, &left);
  std::cout << "Tab navigation checks passed\n";
}
