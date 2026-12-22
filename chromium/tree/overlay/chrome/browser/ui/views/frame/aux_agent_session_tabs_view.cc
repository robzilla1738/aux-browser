// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_agent_session_tabs_view.h"
#include "chrome/browser/ui/views/frame/aux_display_clock.h"

#include <algorithm>
#include <cmath>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/check.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/notreached.h"
#include "base/scoped_observation.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/ui/tabs/tab_data.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_group_data.h"
#include "chrome/browser/ui/views/frame/aux_agent_session_tabs_source.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_drag_math.h"
#include "chrome/browser/ui/views/tabs/common/tab_collection_node.h"
#include "chrome/browser/ui/views/tabs/common/tab_group_header_view.h"
#include "chrome/browser/ui/views/tabs/common/tab_strip_collection_controller.h"
#include "chrome/browser/ui/views/tabs/common/tab_strip_utils.h"
#include "chrome/browser/ui/views/tabs/common/tab_strip_view.h"
#include "chrome/browser/ui/views/tabs/common/tab_view.h"
#include "chrome/browser/ui/views/tabs/hovercard/tab_hover_card_controller.h"
#include "chrome/grit/generated_resources.h"
#include "components/tab_groups/tab_group_color.h"
#include "components/tab_groups/tab_group_visual_data.h"
#include "components/tabs/public/tab_interface.h"
#include "components/vector_icons/vector_icons.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/image_button_factory.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/view_observer.h"
#include "ui/views/view_utils.h"

namespace aux {

// One controller's tabs: an Agent group header over a column of rows that
// opens and closes with a slide. An aggregate of real tabs, never a physical
// TabGroup.
class AgentSessionGroupView final : public views::View,
                                    public gfx::AnimationDelegate,
                                    public TabGroupHeaderView::Delegate,
                                    public views::ViewObserver {
  METADATA_HEADER(AgentSessionGroupView, views::View)

 public:
  AgentSessionGroupView(TabStripView& strip,
                        TabHoverCardController& hover,
                        std::u16string title,
                        base::RepeatingClosure toggle,
                        base::RepeatingClosure changed,
                        bool collapsed);
  AgentSessionGroupView(const AgentSessionGroupView&) = delete;
  AgentSessionGroupView& operator=(const AgentSessionGroupView&) = delete;
  ~AgentSessionGroupView() override;

  void Update(const std::vector<TabCollectionNode*>& nodes, bool collapsed);
  void SetCollapsed(bool collapsed);

  // views::View:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;
  void Layout(PassKey) override;
  void OnMouseEntered(const ui::MouseEvent& event) override;
  void OnMouseExited(const ui::MouseEvent& event) override;

  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

  // TabGroupHeaderView::Delegate:
  void ToggleCollapsedState(ToggleTabGroupCollapsedStateOrigin origin) override;
  std::unique_ptr<views::Widget> ShowGroupEditorBubble(
      bool stop_context_menu_propagation) override;
  bool IsValid() const override;
  void InitHeaderDrag(const ui::LocatedEvent& event) override;
  bool ContinueHeaderDrag(const ui::LocatedEvent& event) override;
  void CancelHeaderDrag() override;
  const TabGroup& GetTabGroup() const override;
  const tabs::TabGroupData& GetTabGroupData() const override;
  void UpdateHoverCard(HoverCardUpdateType update_type) const override;
  void HideHoverCard(HoverCardUpdateType update_type) const override;
  bool IsFocusInTabStrip() override;
  std::unique_ptr<ExpandOnHoverLock> AcquireExpandOnHoverLock() override;
  std::unique_ptr<TabHoverCardController::ScopedHideHoverCardLock>
  AcquireHoverCardHideLock() override;
  void ShiftGroupPrevious() override;
  void ShiftGroupNext() override;
  bool IsGroupFocused() const override;
  bool ShouldUseFocusedHeaderStyle() const override;
  bool IsUnfocusButtonFocused() const override;
  bool CanShowEditorBubbleButton() const override;
  HorizontalTabClosingHelper* GetTabClosingHelper() const override;

  // views::ViewObserver:
  void OnViewFocused(views::View* observed_view) override;
  void OnViewBlurred(views::View* observed_view) override;

 private:
  // A row's tab node can go before the next Update: a closing tab, or the
  // strip taken down at quit. The row leaves with its node, so nothing here
  // reaches a row whose node is gone.
  struct Row {
    raw_ptr<TabView> view;
    base::CallbackListSubscription node_destroyed;
  };

  void DropRow(tabs::TabHandle handle);
  void SyncRowVisibility();
  // Closes every agent tab at once; each row has its own close on hover.
  void CloseAll();
  // Drawn while the pointer is in the group or the button has focus. It stays
  // in the tree either way, so the keyboard and VoiceOver reach it without a
  // pointer.
  void ShowCloseAll(bool show);
  // The header's data for this group, open or shut.
  void ResetVisualData(bool collapsed);
  // Slides the rows open or shut.
  void Animate(bool collapsed);

  const raw_ref<TabStripView> strip_;
  const raw_ref<TabHoverCardController> hover_;
  const std::u16string title_;
  base::RepeatingClosure toggle_;
  base::RepeatingClosure changed_;
  tabs::TabGroupData data_;
  raw_ptr<TabGroupHeaderView> header_ = nullptr;
  raw_ptr<views::ImageButton> close_all_ = nullptr;
  std::vector<tabs::TabHandle> order_;
  std::map<tabs::TabHandle, Row> rows_;
  bool collapsed_;
  gfx::SlideAnimation expand_{this};
  aux::DisplayClock clock_{*this, {raw_ref<gfx::Animation>(expand_)}};
  base::ScopedObservation<views::View, views::ViewObserver>
      close_all_observation_{this};
  base::WeakPtrFactory<AgentSessionGroupView> weak_{this};
};

namespace {

// How long a group takes to open or close; none when the system asks for
// reduced motion.
constexpr base::TimeDelta kExpandDuration = base::Milliseconds(180);
// The header and Close all come before the rows.
constexpr size_t kFixedChildren = 2;
// Space between one controller's group and the next, and between rows.
constexpr int kGroupGap = 4;
// Close all is a small square that sits just before the tab count.
constexpr int kCloseAllSize = 20;
constexpr int kCloseAllGap = 2;
constexpr int kCloseAllIconSize = 14;
// Rows sit indented under the header.
constexpr int kRowIndent = 16;
constexpr int kRowTrailing = 6;

std::u16string GroupTitle(const std::string& controller) {
  return controller.empty()
             ? l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS)
             : l10n_util::GetStringFUTF16(IDS_AUX_CONTROLLER_TABS,
                                          base::UTF8ToUTF16(controller));
}

views::ScrollView* FindEnclosingScrollView(views::View* view) {
  for (views::View* v = view->parent(); v; v = v->parent()) {
    if (auto* scroll = views::AsViewClass<views::ScrollView>(v)) return scroll;
  }
  return nullptr;
}

}  // namespace

AgentSessionGroupView::AgentSessionGroupView(TabStripView& strip,
                                             TabHoverCardController& hover,
                                             std::u16string title,
                                             base::RepeatingClosure toggle,
                                             base::RepeatingClosure changed,
                                             bool collapsed)
    : strip_(strip),
      hover_(hover),
      title_(std::move(title)),
      toggle_(std::move(toggle)),
      changed_(std::move(changed)),
      collapsed_(collapsed) {
  CHECK(toggle_);
  CHECK(changed_);
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  layer()->SetMasksToBounds(true);
  ResetVisualData(collapsed);

  TabStripCollectionController* controller =
      strip_->collection_node()->GetController();
  header_ = AddChildView(std::make_unique<TabGroupHeaderView>(
      *this, TabStripOrientation::kVertical,
      controller ? controller->GetStateController() : nullptr,
      &data_.visual_data));

  // Shown while the pointer is anywhere in the group, beside the count.
  close_all_ = AddChildView(views::CreateVectorImageButtonWithNativeTheme(
      base::BindRepeating(&AgentSessionGroupView::CloseAll,
                          base::Unretained(this)),
      vector_icons::kCloseIcon, kCloseAllIconSize));
  const std::u16string close_all =
      l10n_util::GetStringUTF16(IDS_AUX_AGENT_TABS_CLOSE_ALL);
  close_all_->SetTooltipText(close_all);
  close_all_->GetViewAccessibility().SetName(close_all);
  close_all_->SetPaintToLayer();
  close_all_->layer()->SetFillsBoundsOpaquely(false);
  close_all_observation_.Observe(close_all_);
  ShowCloseAll(false);

  SetNotifyEnterExitOnChild(true);
  expand_.SetSlideDuration(gfx::Animation::RichAnimationDuration(kExpandDuration));
  expand_.Reset(collapsed ? 0.0 : 1.0);
}

AgentSessionGroupView::~AgentSessionGroupView() = default;

void AgentSessionGroupView::ResetVisualData(bool collapsed) {
  data_.visual_data = tab_groups::TabGroupVisualData(
      title_, tab_groups::TabGroupColorId::kGrey, collapsed);
  data_.visual_data.SetIsAgentGroup(true);
}

void AgentSessionGroupView::Animate(bool collapsed) {
  expand_.SetSlideDuration(gfx::Animation::RichAnimationDuration(kExpandDuration));
  if (collapsed) {
    expand_.Hide();
  } else {
    expand_.Show();
  }
}

void AgentSessionGroupView::Update(const std::vector<TabCollectionNode*>& nodes,
                                   bool collapsed) {
  std::set<tabs::TabHandle> keep;
  std::vector<tabs::TabHandle> order;
  order.reserve(nodes.size());
  for (TabCollectionNode* node : nodes) {
    CHECK(node);
    CHECK(node->type() == TabCollectionNode::Type::TAB);
    const tabs::TabInterface* tab =
        std::get<tabs::ConstDanglingUntriagedTabInterface>(node->GetNodeData());
    const tabs::TabHandle handle = tab->GetHandle();
    keep.insert(handle);
    order.push_back(handle);
    auto found = rows_.find(handle);
    // A tab whose node was replaced gets a fresh row on its new node.
    if (found != rows_.end() &&
        found->second.view->collection_node() != node) {
      RemoveChildViewT(found->second.view.get());
      rows_.erase(found);
      found = rows_.end();
    }
    if (found == rows_.end()) {
      // The TabView's own will-destroy callback, registered in its
      // constructor, runs before DropRow.
      auto* row = AddChildView(std::make_unique<TabView>(
          node, /*is_agent_session_tab=*/true, title_));
      rows_.emplace(handle,
                    Row{row, node->RegisterWillDestroyCallback(base::BindOnce(
                                 &AgentSessionGroupView::DropRow,
                                 base::Unretained(this), handle))});
    }
  }
  for (auto it = rows_.begin(); it != rows_.end();) {
    if (keep.contains(it->first)) {
      ++it;
      continue;
    }
    RemoveChildViewT(it->second.view.get());
    it = rows_.erase(it);
  }
  order_ = std::move(order);

  data_.tab_data.clear();
  for (size_t i = 0; i < order_.size(); ++i) {
    TabView* row = rows_.at(order_[i]).view;
    ReorderChildView(row, kFixedChildren + i);
    const tabs::TabData tab = tabs::TabData::FromTabInterface(
        const_cast<tabs::TabInterface*>(row->GetTabInterface()));
    tabs::TabGroupTabData& entry = data_.tab_data.emplace_back();
    entry.title = tab.title;
    entry.last_committed_url = tab.last_committed_url;
    entry.visible_url = tab.visible_url;
    entry.should_display_url = tab.should_display_url;
    entry.is_crashed = tab.is_crashed;
  }
  data_.num_tabs_in_group = static_cast<int>(order_.size());
  ResetVisualData(collapsed);
  auto alive = weak_.GetWeakPtr();
  header_->OnDataChanged(data_);
  if (!alive) return;
  if (collapsed_ != collapsed) {
    collapsed_ = collapsed;
    Animate(collapsed);
    if (!alive) return;
  }
  SyncRowVisibility();
  InvalidateLayout();
  PreferredSizeChanged();
}

void AgentSessionGroupView::SetCollapsed(bool collapsed) {
  if (collapsed_ == collapsed) return;
  collapsed_ = collapsed;
  ResetVisualData(collapsed);
  auto alive = weak_.GetWeakPtr();
  header_->OnDataChanged(data_);
  if (!alive) return;
  Animate(collapsed);
  if (!alive) return;
  SyncRowVisibility();
  InvalidateLayout();
  PreferredSizeChanged();
  changed_.Run();
}

void AgentSessionGroupView::CloseAll() {
  TabCollectionNode* node = strip_->collection_node();
  TabStripCollectionController* controller =
      node ? node->GetController() : nullptr;
  if (!controller) return;
  // Closing a tab reorders this view's rows, or takes it down; work from a
  // copy of the handles and look each tab up again as its turn comes.
  const std::vector<tabs::TabHandle> handles = order_;
  auto alive = weak_.GetWeakPtr();
  for (const tabs::TabHandle handle : handles) {
    if (!alive) return;
    if (tabs::TabInterface* tab = handle.Get())
      controller->CloseTab(tab, CloseTabSource::kFromMouse);
  }
}

gfx::Size AgentSessionGroupView::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  const int row_height = frame_metrics::RowHeight();
  int width = header_->GetPreferredSize(available_size).width();
  const double open = expand_.GetCurrentValue();
  if (order_.empty() || open <= 0.0) return gfx::Size(width, row_height);
  int body = kGroupGap;
  for (const tabs::TabHandle handle : order_) {
    const gfx::Size size = rows_.at(handle).view->GetPreferredSize(available_size);
    width = std::max(width, kRowIndent + size.width() + kRowTrailing);
    body += std::max(size.height(), row_height) + kGroupGap;
  }
  return gfx::Size(width, row_height + std::lround(body * open));
}

void AgentSessionGroupView::Layout(PassKey) {
  const int row_height = frame_metrics::RowHeight();
  header_->SetBounds(0, 0, std::max(width(), 0), row_height);
  header_->DeprecatedLayoutImmediately();
  // Right before the header's count (the header sits at the origin, so its
  // coordinates are this view's), the × glyph a few points from the digits.
  const int count_x = header_->agent_count_badge()->x();
  close_all_->SetBounds(std::max(count_x - kCloseAllGap - kCloseAllSize, 0),
                        (header_->height() - kCloseAllSize) / 2, kCloseAllSize,
                        kCloseAllSize);
  if (order_.empty() || (collapsed_ && expand_.GetCurrentValue() <= 0.0))
    return;
  int y = header_->height() + kGroupGap;
  const int row_width = std::max(width() - kRowIndent - kRowTrailing, 0);
  for (const tabs::TabHandle handle : order_) {
    TabView* row = rows_.at(handle).view;
    const int height = std::max(
        row->GetPreferredSize(views::SizeBounds(row_width, {})).height(),
        row_height);
    row->SetBounds(kRowIndent, y, row_width, height);
    y += height + kGroupGap;
  }
}

void AgentSessionGroupView::OnMouseEntered(const ui::MouseEvent& event) {
  ShowCloseAll(true);
}

void AgentSessionGroupView::OnMouseExited(const ui::MouseEvent& event) {
  ShowCloseAll(close_all_->HasFocus());
}

void AgentSessionGroupView::AnimationProgressed(
    const gfx::Animation* animation) {
  InvalidateLayout();
  PreferredSizeChanged();
  changed_.Run();
}

void AgentSessionGroupView::AnimationEnded(const gfx::Animation* animation) {
  SyncRowVisibility();
  AnimationProgressed(animation);
}

void AgentSessionGroupView::ToggleCollapsedState(
    ToggleTabGroupCollapsedStateOrigin origin) {
  toggle_.Run();
}

std::unique_ptr<views::Widget> AgentSessionGroupView::ShowGroupEditorBubble(
    bool stop_context_menu_propagation) {
  return nullptr;
}

bool AgentSessionGroupView::IsValid() const {
  return true;
}

void AgentSessionGroupView::InitHeaderDrag(const ui::LocatedEvent& event) {}

bool AgentSessionGroupView::ContinueHeaderDrag(const ui::LocatedEvent& event) {
  return false;
}

void AgentSessionGroupView::CancelHeaderDrag() {}

const TabGroup& AgentSessionGroupView::GetTabGroup() const {
  NOTREACHED() << "An Agent aggregate has no physical TabGroup";
}

const tabs::TabGroupData& AgentSessionGroupView::GetTabGroupData() const {
  return data_;
}

void AgentSessionGroupView::UpdateHoverCard(
    HoverCardUpdateType update_type) const {
  hover_->UpdateHoverCard(header_, update_type);
}

void AgentSessionGroupView::HideHoverCard(
    HoverCardUpdateType update_type) const {
  hover_->UpdateHoverCard(nullptr, update_type);
}

bool AgentSessionGroupView::IsFocusInTabStrip() {
  return strip_->IsFocusInTabStrip();
}

std::unique_ptr<ExpandOnHoverLock>
AgentSessionGroupView::AcquireExpandOnHoverLock() {
  return nullptr;
}

std::unique_ptr<TabHoverCardController::ScopedHideHoverCardLock>
AgentSessionGroupView::AcquireHoverCardHideLock() {
  return hover_->GetHoverCardHideLock();
}

void AgentSessionGroupView::ShiftGroupPrevious() {}

void AgentSessionGroupView::ShiftGroupNext() {}

bool AgentSessionGroupView::IsGroupFocused() const {
  return false;
}

bool AgentSessionGroupView::ShouldUseFocusedHeaderStyle() const {
  return false;
}

bool AgentSessionGroupView::IsUnfocusButtonFocused() const {
  return false;
}

bool AgentSessionGroupView::CanShowEditorBubbleButton() const {
  return false;
}

HorizontalTabClosingHelper* AgentSessionGroupView::GetTabClosingHelper() const {
  return nullptr;
}

void AgentSessionGroupView::OnViewFocused(views::View* observed_view) {
  ShowCloseAll(true);
}

void AgentSessionGroupView::OnViewBlurred(views::View* observed_view) {
  ShowCloseAll(IsMouseHovered());
}

void AgentSessionGroupView::DropRow(tabs::TabHandle handle) {
  auto found = rows_.find(handle);
  CHECK(found != rows_.end());
  TabView* view = found->second.view;
  // Ends the subscription whose callback this is, which base allows.
  rows_.erase(found);
  std::erase(order_, handle);
  RemoveChildViewT(view);
  InvalidateLayout();
  PreferredSizeChanged();
}

void AgentSessionGroupView::SyncRowVisibility() {
  // Rows stay drawn while they slide shut, but only an open group's rows take
  // clicks.
  const bool shown = !collapsed_ || expand_.GetCurrentValue() > 0.0;
  for (const tabs::TabHandle handle : order_) {
    TabView* row = rows_.at(handle).view;
    if (row->GetVisible() != shown) row->SetVisible(shown);
    row->SetCanProcessEventsWithinSubtree(!collapsed_);
  }
}

void AgentSessionGroupView::ShowCloseAll(bool show) {
  close_all_->layer()->SetOpacity(show ? 1.0f : 0.0f);
}

BEGIN_METADATA(AgentSessionGroupView)
END_METADATA

AgentSessionTabsView::AgentSessionTabsView(BrowserWindowInterface& browser,
                                           TabStripModel& tabs,
                                           TabHoverCardController& hover,
                                           base::RepeatingClosure changed)
    : hover_(hover), changed_(std::move(changed)) {
  CHECK(changed_);
  source_ = std::make_unique<AgentSessionTabsSource>(
      browser, tabs,
      base::BindRepeating(&AgentSessionTabsView::QueueRefresh,
                          weak_.GetWeakPtr()));
  SetVisible(false);
  source_->Start();
}

AgentSessionTabsView::~AgentSessionTabsView() = default;

bool AgentSessionTabsView::RepresentsTab(const tabs::TabInterface& tab) const {
  return !retired_ && source_->RepresentsTab(tab);
}

void AgentSessionTabsView::Retire() {
  retired_ = true;
  source_->Retire();
  weak_.InvalidateWeakPtrs();
  refresh_pending_ = false;
}

void AgentSessionTabsView::Refresh() {
  refresh_pending_ = false;
  if (retired_) return;
  TabStripView* strip = GetTabStripView(this);
  if (!strip || !strip->collection_node()) return;

  // Each controller's tabs in the source's order, Aux's own agent's first. A
  // tab whose node isn't in the strip yet waits for the next refresh.
  std::vector<std::pair<std::string, std::vector<TabCollectionNode*>>> sections;
  for (const AgentSessionTabsSource::Entry& entry : source_->order()) {
    TabCollectionNode* node =
        strip->collection_node()->GetNodeForHandle(entry.handle);
    if (!node) continue;
    auto section = std::ranges::find(sections, entry.controller,
                                     &decltype(sections)::value_type::first);
    if (section == sections.end()) {
      section = sections.emplace(
          entry.controller.empty() ? sections.begin() : sections.end(),
          entry.controller, std::vector<TabCollectionNode*>());
    }
    section->second.push_back(node);
  }

  auto previous = std::exchange(groups_, {});
  for (const auto& [controller, nodes] : sections) {
    auto found = std::ranges::find(previous, controller,
                                   &decltype(previous)::value_type::first);
    groups_.emplace_back(
        controller,
        found != previous.end()
            ? found->second.get()
            : AddChildView(std::make_unique<AgentSessionGroupView>(
                  *strip, *hover_, GroupTitle(controller),
                  base::BindRepeating(&AgentSessionTabsView::ToggleCollapsed,
                                      weak_.GetWeakPtr(), controller),
                  base::BindRepeating(&AgentSessionTabsView::GroupHeightChanged,
                                      weak_.GetWeakPtr()),
                  !expanded_.contains(controller))));
  }
  std::set<AgentSessionGroupView*> kept;
  for (const auto& [controller, group] : groups_) kept.insert(group.get());
  // A group whose controller has no tab left goes, its pointer cleared first,
  // and comes back shut.
  for (auto& [controller, group] : previous) {
    AgentSessionGroupView* view = std::exchange(group, nullptr).get();
    if (!kept.contains(view)) {
      expanded_.erase(controller);
      RemoveChildViewT(view);
    }
  }
  auto alive = weak_.GetWeakPtr();
  for (size_t i = 0; i < groups_.size(); ++i) {
    ReorderChildView(groups_[i].second, i);
    groups_[i].second->Update(sections[i].second,
                              !expanded_.contains(groups_[i].first));
    if (!alive) return;
  }
  SetVisible(external_visibility_ && !groups_.empty());
  LayoutChanged();
}

void AgentSessionTabsView::SetExternalVisibility(bool visible) {
  external_visibility_ = visible;
  SetVisible(visible && !groups_.empty());
}

gfx::Size AgentSessionTabsView::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  int width = 0;
  int height = 0;
  for (const auto& [controller, group] : groups_) {
    const gfx::Size group_size = group->GetPreferredSize(available_size);
    width = std::max(width, group_size.width());
    height += (height ? kGroupGap : 0) + group_size.height();
  }
  return gfx::Size(width, height);
}

void AgentSessionTabsView::Layout(PassKey) {
  int y = 0;
  for (const auto& [controller, group] : groups_) {
    const int height = group->GetPreferredSize(views::SizeBounds(width(), {}))
                           .height();
    group->SetBounds(0, y, width(), height);
    y += height + kGroupGap;
  }
}

void AgentSessionTabsView::AddedToWidget() {
  QueueRefresh();
}

void AgentSessionTabsView::QueueRefresh() {
  if (retired_ || refresh_pending_) return;
  refresh_pending_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&AgentSessionTabsView::Refresh,
                                weak_.GetWeakPtr()));
}

void AgentSessionTabsView::ToggleCollapsed(const std::string& controller) {
  const bool collapse = expanded_.erase(controller) != 0;
  if (!collapse) expanded_.insert(controller);
  for (const auto& [key, group] : groups_) {
    if (key == controller) {
      group->SetCollapsed(collapse);
      return;
    }
  }
  Refresh();
}

void AgentSessionTabsView::GroupHeightChanged() {
  const int old_height = last_preferred_height_;
  const int new_height =
      GetVisible()
          ? GetPreferredSize(views::SizeBounds(std::max(width(), 0), {})).height()
          : 0;
  last_preferred_height_ = new_height;
  InvalidateLayout();
  PreferredSizeChanged();
  PreserveScrollAnchor(old_height, new_height);
}

void AgentSessionTabsView::LayoutChanged() {
  GroupHeightChanged();
  changed_.Run();
}

void AgentSessionTabsView::PreserveScrollAnchor(int old_height,
                                                int new_height) {
  if (old_height == new_height) return;
  views::ScrollView* scroll = FindEnclosingScrollView(this);
  if (!scroll || !scroll->contents()) return;
  const int section_top = views::View::ConvertPointToTarget(
                              this, scroll->contents(), gfx::Point()).y();
  const gfx::PointF offset = scroll->CurrentOffset();
  const int scroll_y = static_cast<int>(std::lround(offset.y()));
  const int target_y = drag_math::PreservedScrollOffsetAfterHeightChange(
      scroll_y, scroll->GetVisibleRect().height(), scroll->contents()->height(),
      section_top, old_height, new_height);
  if (target_y != scroll_y) {
    scroll->ScrollToOffset(
        gfx::PointF(offset.x(), static_cast<float>(target_y)));
  }
}

BEGIN_METADATA(AgentSessionTabsView)
END_METADATA

}  // namespace aux
