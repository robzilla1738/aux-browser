// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_split_commands.h"
#include "base/i18n/rtl.h"
#include "ui/gfx/geometry/rect.h"
#include "chrome/browser/ui/views/frame/aux_agent_identity.h"
#include <algorithm>
#include <cmath>
#include <optional>
#include <string_view>
#include <vector>
#include "base/functional/bind.h"
#include "base/strings/string_number_conversions.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/tabs/split_tab_metrics.h"
#include "components/split_tabs/split_tab_visual_data.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "ui/gfx/color_utils.h"
#include "chrome/browser/sessions/session_service.h"
#include "chrome/browser/sessions/session_service_factory.h"
#include "chrome/browser/ui/aux/page_identity.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_exclusion.h"
#include "components/tabs/public/split_tab_data.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"

namespace aux {
namespace {
bool Eligible(BrowserWindowInterface& browser, tabs::TabInterface* tab) {
  auto* model = browser.GetTabStripModel();
  if (!tab || !model || model->closing_all() || model->GetIndexOfTab(tab) < 0 ||
      browser.GetType() != BrowserWindowInterface::TYPE_NORMAL ||
      IsBookmarkTabExcluded(tab, model)) return false;
  auto* page = tab->GetContents();
  // A page being captured (a hover preview, a shared tab) keeps its capture
  // in a pane: only the agent's own pages and the one it drives stay out.
  if (!page || page->GetBrowserContext() != browser.GetProfile()) return false;
  const auto* identity = PageIdentity::FromWebContents(page);
  if (identity && identity->runtime_owned()) return false;
  // Only a tab the agent is driving right now stays out of a split; one it
  // has finished with splits like any other.
  const auto* agent = AuxAgentIdentity::FromBrowser(&browser);
  return !agent || !agent->WorkingIn(*page);
}
// The tab after `id` in the window's sidebar order that a split with it can
// take: pins pair with pins and tabs with tabs, a tab already in a split or
// one the agent is driving is passed over, and the walk wraps round. Empty
// when there is none.
std::string NextSplitPartner(BrowserWindowInterface& browser,
                             const AuxOrganizationWindowController& window,
                             const std::string& id) {
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
      browser.GetProfile());
  const auto* service = owner ? owner->model() : nullptr;
  if (!service || service->blocked()) return {};
  const auto& entries = service->snapshot().entries;
  const auto self = entries.find(id);
  const auto order = window.SidebarOrder();
  const auto at = std::ranges::find(order, id);
  if (self == entries.end() || at == order.end()) return {};
  const size_t start = static_cast<size_t>(std::distance(order.begin(), at));
  for (size_t step = 1; step < order.size(); ++step) {
    const auto& candidate = order[(start + step) % order.size()];
    const auto entry = entries.find(candidate);
    if (entry == entries.end() ||
        organization::IsPin(entry->second) != organization::IsPin(self->second)) continue;
    auto* live = window.LiveTabForLogicalId(candidate);
    if (live && (live->IsSplit() || !Eligible(browser, live))) continue;
    return candidate;
  }
  return {};
}
void Persist(BrowserWindowInterface& browser, tabs::TabInterface* tab) {
  if (!tab || !tab->GetSplit()) return;
  const auto split = *tab->GetSplit();
  const auto* data = browser.GetTabStripModel()->GetSplitData(split);
  if (!data) return;
  // Never persist a Split View containing a Ghost pane to SessionService.
  for (auto* member : data->ListTabs()) {
    if (member && aux::ghost::IsGhost(member->GetContents())) return;
  }
  if (auto* service = SessionServiceFactory::GetForProfile(browser.GetProfile())) {
    service->SetSplitTabData(browser.GetSessionID(), split, data->visual_data());
  }
}
}  // namespace

SplitDrop SplitDropAt(const gfx::Rect& bounds, const gfx::Point& point, bool moving_pane) {
  // Compare fractions, so even a tall narrow pane has a usable top and bottom.
  const double x = (point.x() - bounds.x()) / static_cast<double>(std::max(1, bounds.width())) - 0.5;
  const double y = (point.y() - bounds.y()) / static_cast<double>(std::max(1, bounds.height())) - 0.5;
  const bool stacked = std::abs(y) > std::max(0.22, std::abs(x));
  return {stacked, stacked ? y < 0 : (x < 0) != base::i18n::IsRTL(),
          moving_pane && std::max(std::abs(x), std::abs(y)) < 0.22};
}

bool PlaceSplitPane(BrowserWindowInterface& browser, tabs::TabInterface* source,
                    tabs::TabInterface* target, SplitDrop drop) {
  if (!source || !target || source == target || !source->GetSplit() ||
      source->GetSplit() != target->GetSplit()) return false;
  if (drop.swap) return SwapNativeSplitPanes(browser, source, target);

  const auto split = *source->GetSplit();
  auto* model = browser.GetTabStripModel();
  if (!model || !model->ContainsSplit(split)) return false;
  const auto* data = model->GetSplitData(split);
  const auto members = data->ListTabs();
  const auto from = std::ranges::find(members, source);
  const auto to = std::ranges::find(members, target);
  if (from == members.end() || to == members.end()) return false;
  using Tree = split_tabs::SplitPaneTree;
  const auto axis = drop.stacked ? Tree::Axis::kVertical : Tree::Axis::kHorizontal;
  auto tree = data->visual_data()->pane_tree().value_or(Tree::Pair(axis));
  const auto order = tree.pane_slots();
  if (order.size() != members.size()) return false;
  // Work on a copy. Leave the actual tab sequence and WebContents untouched.
  const auto source_slot = order[from - members.begin()];
  const auto target_slot = order[to - members.begin()];
  if (!tree.RemoveLeaf(source_slot) ||
      !tree.SplitLeaf(target_slot, source_slot, axis, drop.before) ||
      !tree.SetPaneOrder(order) || !model->UpdateSplitPaneTree(split, tree, false))
    return false;
  Persist(browser, source);
  return true;
}

bool SwapNativeSplitPanes(BrowserWindowInterface& browser, tabs::TabInterface* first,
                          tabs::TabInterface* second) {
  if (!first || !second || first == second || !first->GetSplit() ||
      first->GetSplit() != second->GetSplit()) return false;
  auto* model = browser.GetTabStripModel();
  const auto split = *first->GetSplit();
  const auto* data = model->GetSplitData(split);
  if (!data->visual_data()->pane_tree()) {
    model->ReverseTabsInSplit(split);
    return true;
  }
  auto tree = *data->visual_data()->pane_tree();
  const auto members = data->ListTabs();
  const auto slot = [&](tabs::TabInterface* tab) {
    return tree.pane_slots()[std::distance(members.begin(), std::ranges::find(members, tab))];
  };
  if (!tree.SwapLeaves(slot(first), slot(second)) ||
      !model->UpdateSplitPaneTree(split, tree, false)) return false;
  Persist(browser, first);
  return true;
}
bool CanAppendNativePane(BrowserWindowInterface& browser,
                         tabs::TabInterface* target) {
  if (!Eligible(browser, target) || target->IsPinned() || target->GetGroup())
    return false;
  if (!target->IsSplit()) return true;
  const auto members =
      browser.GetTabStripModel()->GetSplitData(*target->GetSplit())->ListTabs();
  return members.size() < split_tabs::SplitPaneTree::kMaxPanes &&
         std::ranges::all_of(members, [&](auto* member) {
           return Eligible(browser, member);
         });
}

bool CanJoinNativeSplit(BrowserWindowInterface& browser,
                        tabs::TabInterface* target, tabs::TabInterface* source) {
  if (target == source || !Eligible(browser, target) || !Eligible(browser, source) ||
      source->IsSplit() || target->IsPinned() != source->IsPinned() ||
      target->GetGroup() != source->GetGroup()) return false;
  if (!target->GetSplit()) return true;
  const auto members = browser.GetTabStripModel()->GetSplitData(*target->GetSplit())->ListTabs();
  return members.size() < split_tabs::SplitPaneTree::kMaxPanes &&
      std::ranges::all_of(members, [&](auto* member) { return Eligible(browser, member); });
}

bool JoinNativeSplit(BrowserWindowInterface& browser,
                     tabs::TabInterface* target, tabs::TabInterface* source,
                     split_tabs::SplitPaneTree::Axis axis, bool before) {
  if (!CanJoinNativeSplit(browser, target, source)) return false;
  auto* model = browser.GetTabStripModel();
  const bool joined = model->JoinTabToSplit(model->GetIndexOfTab(target),
      model->GetIndexOfTab(source), axis, before);
  if (joined) Persist(browser, target);
  return joined;
}

// Add to the reading order, even if the page on the left has focus. For
// a row of equally sized panes, give each new pane a full share rather
// than repeatedly halving the last column. Respect custom and stacked trees.
void BalanceDeskColumns(const split_tabs::SplitPaneTree& before,
                        split_tabs::SplitPaneTree& after) {
  using Tree = split_tabs::SplitPaneTree;
  if (!before.IsValid() || !after.IsValid()) return;
  bool balanced = true;
  const auto weigh = [&](auto&& self, const Tree& tree, uint32_t id,
                         Tree* output) -> int {
    const auto* node = tree.Find(id);
    if (node->slot) return 1;
    const int first = self(self, tree, node->first, output);
    const int total = first + self(self, tree, node->second, output);
    const double ratio = static_cast<double>(first) / total;
    if (output) {
      output->ResizeBranch(id, ratio);
    } else if (node->axis != Tree::Axis::kHorizontal ||
               std::abs(node->ratio - ratio) > 0.001) {
      balanced = false;
    }
    return total;
  };
  weigh(weigh, before, before.root(), nullptr);
  if (balanced) {
    const auto original = after;
    weigh(weigh, original, original.root(), &after);
  }
}

bool AppendDeskPane(BrowserWindowInterface& browser,
                    tabs::TabInterface* anchor, tabs::TabInterface* source) {
  using Tree = split_tabs::SplitPaneTree;
  auto* model = browser.GetTabStripModel();
  std::optional<Tree> previous;
  if (anchor && anchor->GetSplit()) {
    const auto* data = model->GetSplitData(*anchor->GetSplit());
    const auto* visual = data->visual_data();
    const auto members = data->ListTabs();
    const Tree tree = visual->pane_tree().value_or(Tree::Pair(
        visual->split_layout() == split_tabs::SplitTabLayout::kSideBySide
            ? Tree::Axis::kHorizontal : Tree::Axis::kVertical,
        visual->split_ratio()));
    if (tree.IsValid() && tree.pane_slots().size() == members.size()) {
      const auto order = tree.VisualPaneSlots();
      const auto at = std::ranges::find(tree.pane_slots(), order.back());
      if (at != tree.pane_slots().end())
        anchor = members[at - tree.pane_slots().begin()];
      previous = tree;
    }
  }
  if (!JoinNativeSplit(browser, anchor, source, Tree::Axis::kHorizontal, false))
    return false;
  if (!previous || !source->GetSplit()) return true;
  const auto split = *source->GetSplit();
  const auto* visual = model->GetSplitData(split)->visual_data();
  if (!visual->pane_tree()) return true;
  const auto& tree = *visual->pane_tree();
  Tree even = tree;
  BalanceDeskColumns(*previous, even);
  if (model->UpdateSplitPaneTree(split, even, false)) Persist(browser, source);
  return true;
}

bool RestoreNativeSplitPane(BrowserWindowInterface& browser, tabs::TabInterface* tab,
                            split_tabs::SplitTabId id,
                            const split_tabs::SplitPaneTree& previous, uint32_t slot) {
  auto* model = browser.GetTabStripModel();
  if (!Eligible(browser, tab) || !model->ContainsSplit(id)) return false;
  for (auto* member : model->GetSplitData(id)->ListTabs())
    if (!Eligible(browser, member)) return false;
  const bool restored = model->RestorePaneToSplit(id, model->GetIndexOfTab(tab), previous, slot);
  if (restored) Persist(browser, tab);
  return restored;
}

bool CanSplitActiveTab(BrowserWindowInterface& browser) {
  auto* model = browser.GetTabStripModel();
  auto* active = model ? model->GetActiveTab() : nullptr;
  return active && !active->IsSplit() && Eligible(browser, active);
}

bool SplitActiveTab(BrowserWindowInterface& browser,
                    split_tabs::SplitPaneTree::Axis axis) {
  if (!CanSplitActiveTab(browser)) return false;
  auto* active = browser.GetTabStripModel()->GetActiveTab();
  auto* window = AuxOrganizationWindowController::FromBrowser(&browser);
  const std::string id = window ? window->SelectedLogicalTabId() : std::string();
  const std::string partner = id.empty() ? std::string() : NextSplitPartner(browser, *window, id);
  const bool stacked = axis == split_tabs::SplitPaneTree::Axis::kVertical;
  if (partner.empty()) {
    // Alone in its Space (or not a tab of its list): the other pane opens on
    // New Tab, never a second copy of this page or a tab the person can't see.
    chrome::NewSplitTab(&browser,
                        stacked ? split_tabs::SplitTabLayout::kStacked
                                : split_tabs::SplitTabLayout::kSideBySide,
                        split_tabs::SplitTabCreatedSource::kKeyboardShortcut);
    return true;
  }
  // The partner loads first when it is asleep, then joins on the trailing side.
  window->SplitLogicalTabs(partner, id, stacked, /*leading=*/false, base::BindOnce(
      [](base::WeakPtr<BrowserWindowInterface> browser, tabs::TabHandle front, bool joined) {
        if (!browser) return;
        if (!joined) {
          if (auto* window = AuxOrganizationWindowController::FromBrowser(browser.get()))
            window->AnnounceStatus(l10n_util::GetStringUTF16(IDS_AUX_ORG_SPLIT_FAILED));
          return;
        }
        auto* model = browser->GetTabStripModel();
        if (front.Get() && model->GetIndexOfTab(front.Get()) != TabStripModel::kNoTab)
          model->ActivateTab(front.Get());
      }, browser.GetWeakPtr(), active->GetHandle()));
  return true;
}

bool CycleNativeSplitPane(BrowserWindowInterface& browser, int direction) {
  auto* model = browser.GetTabStripModel();
  auto* active = model ? model->GetActiveTab() : nullptr;
  if (!active || !active->GetSplit() || !direction) return false;
  const auto* data = model->GetSplitData(*active->GetSplit());
  auto members = data->ListTabs();
  // Dragging a pane changes the tree, not the order of tabs in the model.
  // Translate visual slots back to their tabs before cycling in either direction.
  if (const auto& tree = data->visual_data()->pane_tree();
      tree && tree->IsValid() && tree->pane_slots().size() == members.size()) {
    const auto collection = members;
    size_t position = 0;
    for (const auto slot : tree->VisualPaneSlots()) {
      const auto at = std::ranges::find(tree->pane_slots(), slot);
      members[position++] = collection[at - tree->pane_slots().begin()];
    }
  }
  const auto current = std::ranges::find(members, active);
  if (current == members.end()) return false;
  const int count = static_cast<int>(members.size());
  const int next = (static_cast<int>(std::distance(members.begin(), current)) +
                    (direction > 0 ? 1 : count - 1)) % count;
  model->ActivateTabAt(model->GetIndexOfTab(members[next]));
  return true;
}

bool SetNativeSplitOrientation(BrowserWindowInterface& browser,
                               split_tabs::SplitPaneTree::Axis axis) {
  auto* model = browser.GetTabStripModel();
  auto* active = model ? model->GetActiveTab() : nullptr;
  if (!active || !active->GetSplit()) return false;
  model->UpdateSplitLayout(*active->GetSplit(),
      axis == split_tabs::SplitPaneTree::Axis::kHorizontal
          ? split_tabs::SplitTabLayout::kSideBySide : split_tabs::SplitTabLayout::kStacked);
  Persist(browser, active);
  return true;
}
SkColor SplitDropAccent(BrowserWindowInterface& browser, bool dark) {
  const SkColor blue = dark ? SkColorSetRGB(0x0A, 0x84, 0xFF) : SkColorSetRGB(0x00, 0x7A, 0xFF);
  const auto tokens = aux_theme::GetTokens(
      browser.GetProfile(), AuxOrganizationWindowController::ThemeSpaceIdFor(&browser));
  std::vector<SkColor> colors;
  const auto parse = [&](const std::string* text) {
    uint32_t rgb = 0;
    if (text && text->size() == 7 && base::HexStringToUInt(std::string_view(*text).substr(1), &rgb))
      colors.push_back(SK_ColorBLACK | rgb);
  };
  if (const auto* list = tokens.FindList("colors")) {
    for (const auto& value : *list) parse(value.GetIfString());
  } else {
    parse(tokens.FindString("tint"));
  }
  SkColor best = blue;
  double saturation = 0.22;
  for (SkColor color : colors) {
    color_utils::HSL hsl;
    color_utils::SkColorToHSL(color, &hsl);
    // Lit enough to read as light over a page, and colorful enough to be one.
    if (hsl.s > saturation && hsl.l > 0.25 && hsl.l < 0.9) {
      saturation = hsl.s;
      best = color;
    }
  }
  return best;
}
}  // namespace aux
