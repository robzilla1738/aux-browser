// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_VIEWS_TABS_VERTICAL_VERTICAL_PINNED_TAB_ENTRIES_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_TABS_VERTICAL_VERTICAL_PINNED_TAB_ENTRIES_VIEW_H_

#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "base/task/cancelable_task_tracker.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entries.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "components/prefs/pref_change_registrar.h"
#include "components/tabs/public/tab_interface.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/view.h"

class BrowserWindowInterface;
class TabStripModel;
class TabHoverCardController;
class TabContextMenuController;
class ExpandOnHoverLock;
namespace views {
class MenuRunner;
class Widget;
}

// Pinned tiles represent saved entries, including pages with no live tab.
class VerticalPinnedTabEntriesView : public views::View,
                                     public TabStripModelObserver,
                                     public ui::SimpleMenuModel::Delegate {
  METADATA_HEADER(VerticalPinnedTabEntriesView, views::View)
 public:
  VerticalPinnedTabEntriesView(BrowserWindowInterface* browser,
                               TabHoverCardController* hover_card_controller);
  ~VerticalPinnedTabEntriesView() override;

  // The minimum width determines how many tiles fit in a row.
  // The viewport shows up to two rows, with one gap between them.
  // The same dimensions apply while dragging.
  static constexpr int kEntryHeight = 43;
  static constexpr int kMinEntryWidth = 40;
  static constexpr int kGap = 6;
  static constexpr int kViewportHeight = 2 * kEntryHeight + kGap;

  struct EntryDragData {
    aux::PinnedTabEntry saved;
    std::u16string title;
    ui::ImageModel image;
    std::optional<tabs::TabHandle> live_tab;
    std::optional<SkColor> accent;
  };
  using EntryDragUpdate = base::RepeatingCallback<std::optional<gfx::Rect>(
      const EntryDragData&, const gfx::Rect&, const gfx::Point&)>;
  using EntryDragFinish = base::RepeatingCallback<void(
      const EntryDragData&, base::OnceCallback<void(bool)>)>;
  // Bounds and pointer positions use screen coordinates. An empty
  // rectangle is a valid result when the region handles the drag.
  void SetEntryDragCallbacks(EntryDragUpdate update, EntryDragFinish finish,
                             base::RepeatingClosure cleanup);
  void CancelEntryDrag();
  bool AcceleratorPressed(const ui::Accelerator& accelerator) override;
  bool IsEntryDragInProgress() const {
    return dragging_view_ != nullptr || rebuild_drag_cleanup_pending_;
  }

  // The tab strip owns the payload and removes a dropped bookmark
  // only after the corresponding insertion succeeds.
  std::optional<gfx::Rect> UpdateDropInsertion(const gfx::Point& screen_point);
  void SetDropInsertion(std::optional<size_t> index);
  std::optional<size_t> drop_insertion() const { return drop_insertion_; }
  void CommitDroppedEntryAsync(const GURL& url, const std::u16string& title,
      std::string existing_id, base::OnceCallback<void(bool, std::string)> done);
  void UnpinEntryAsync(const aux::PinnedTabEntry&, base::OnceCallback<void(bool)>);

  // Refresh the visible entries after a change to stored pins.
  void RefreshAfterSavedEntryChange();

  // Check what a tile displays independently of tab ownership.
  bool RepresentsTab(const tabs::TabInterface& tab) const;
  bool HasSavedEntries() const { return !entries_.empty(); }
  // Keep the current insertion point when one is already set.
  void PreserveDropInsertionAtEnd() {
    if (!drop_insertion_) SetDropInsertion(entries_.size());
  }

  void SetCompactPresentation(bool compact);
  void SetLayoutWidthOverride(std::optional<int> width);
  // Disconnect the old profile before rebinding this view.
  void PauseForProfileSwitch();
  void RebindAfterProfileSwitch();

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available) const override;
  void Layout(PassKey) override;
  void OnPaint(gfx::Canvas* canvas) override;

  void OnTabStripModelChanged(TabStripModel*,
                              const TabStripModelChange&,
                              const TabStripSelectionChange&) override;
  void OnTabChangedAt(tabs::TabInterface*, TabChangeType) override;
  void OnTabPinnedStateChanged(tabs::TabInterface*, int) override;
  void OnTabStripModelDestroyed(TabStripModel*) override;

 private:
  class EntryView;
  void ReleaseMenuHoverLock();
  struct Entry {
    aux::PinnedTabEntry saved;
    GURL display_url;  // Actual local page; never rewrites saved action state.
    std::optional<int> live_index;
    std::u16string title;
    ui::ImageModel image;
    bool active = false;
    bool shared_update = false;
    // The live tab has been navigated off the page that was pinned.
    bool away = false;
  };
  void BindProfile();
  void BindOrganization();
  void EnsureDragGhost(size_t index);
  void DragEntry(EntryView* view, const gfx::Point& pointer,
                 const gfx::Point& grab_offset);
  void UpdateDragGhost(EntryView* view, const gfx::Rect& local_bounds);
  void ReleaseEntryDrag();
  void ResetEntryDrag();
  void SetDragTakesEscape(bool takes);
  void ReorderEntry(EntryView* view, size_t destination);
  void ScheduleRefresh();
  void Refresh();
  void RequestIcon(const GURL& url);
  void Activate(size_t index);
  void Close(size_t index);
  // Loads the pinned address again in the live tab.
  void BackToPinnedPage(const std::string& logical_id);
  void ShowEntryContextMenu(size_t index, const gfx::Point& point);
  void CancelContextMenu();
  bool IsCommandIdEnabled(int command_id) const override;
  void ExecuteCommand(int command_id, int event_flags) override;
  void MenuClosed(ui::SimpleMenuModel* source) override;
  int Columns(const views::SizeBound& width, size_t slot_count) const;
  gfx::Rect SlotBounds(size_t index, size_t slot_count) const;
  size_t SlotCount() const;

  const raw_ptr<BrowserWindowInterface> browser_;
  const raw_ptr<TabHoverCardController> hover_card_controller_;
  raw_ptr<TabStripModel> model_ = nullptr;
  PrefChangeRegistrar pref_changes_;
  base::CallbackListSubscription organization_ready_;
  base::CallbackListSubscription organization_changes_;
  base::CallbackListSubscription organization_window_;
  std::vector<base::CallbackListSubscription> ui_changes_;
  std::vector<Entry> entries_;
  std::map<std::string, ui::ImageModel> icon_cache_;
  std::set<std::string> pending_icons_;
  // Pages history had no icon for, and when it said so.
  std::map<std::string, base::TimeTicks> missing_icons_;
  base::CancelableTaskTracker icon_tasks_;
  std::unique_ptr<TabContextMenuController> live_menu_;
  std::unique_ptr<ExpandOnHoverLock> menu_hover_lock_;
  GURL menu_url_;
  aux::PinnedTabEntry menu_entry_;
  std::unique_ptr<ui::SimpleMenuModel> menu_model_;
  std::unique_ptr<views::MenuRunner> menu_runner_;
  EntryDragUpdate drag_update_;
  EntryDragFinish drag_finish_;
  base::RepeatingClosure drag_cleanup_;
  raw_ptr<EntryView> dragging_view_ = nullptr;
  std::optional<EntryDragData> drag_data_;
  std::optional<gfx::Rect> drag_region_bounds_;
  std::unique_ptr<views::Widget> drag_ghost_;
  raw_ptr<EntryView> drag_ghost_entry_ = nullptr;
  bool reorder_dirty_ = false;
  bool drag_takes_escape_ = false;
  std::optional<size_t> drop_insertion_;
  bool compact_ = false;
  std::optional<int> width_override_;
  bool paused_ = false;
  bool refresh_pending_ = false;
  bool rebuild_drag_cleanup_pending_ = false;
  base::WeakPtrFactory<VerticalPinnedTabEntriesView> weak_factory_{this};
};

#endif  // CHROME_BROWSER_UI_VIEWS_TABS_VERTICAL_VERTICAL_PINNED_TAB_ENTRIES_VIEW_H_
