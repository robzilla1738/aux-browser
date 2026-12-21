// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ORGANIZATION_TREE_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ORGANIZATION_TREE_VIEW_H_
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>
#include "base/callback_list.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/scoped_observation.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/ui/views/frame/aux_virtual_list_math.h"
#include "components/prefs/pref_change_registrar.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/menu_source_type.mojom-shared.h"
#include "ui/events/event_observer.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/menus/simple_menu_model.h"
#include "url/gurl.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/controls/textfield/textfield_controller.h"
#include "ui/views/view.h"
#include "ui/views/view_observer.h"
class BrowserWindowInterface;
class Profile;
class TabHoverCardController;
namespace views { class EventMonitor; class Label; class ScrollView; class Textfield; }
namespace aux::organization { struct CommitResult; }
namespace aux {
class ActionMenu;
class AuxLiveFolders;
class AuxOrganizationWindowController;
class AuxSharedCollections;
class OrganizationWindowDelegate;
class OrganizationTreeRow;
class AuxFolderBox;
class AuxSidebarToast;
// Logical records use existing bookmark row metrics/glyphs; no BookmarkModel
// nodes are invented and no inactive window's WebContents is borrowed.
// Rows persist across changes and are updated in place, so hover, focus and a
// drag in progress survive a tab retitling or finishing its load.
class AuxOrganizationTreeView final : public views::View,
                                      public views::AnimationDelegateViews,
                                      public ui::EventObserver,
                                      public ui::SimpleMenuModel::Delegate {
  METADATA_HEADER(AuxOrganizationTreeView, views::View)
 public:
  enum class Scope { kActiveSpace, kPinnedFolders };
  // A tab row carried out of the list.
  struct OutsideDrag {
    std::string id;
    GURL url;
    std::u16string title;
    ui::ImageModel image;
    gfx::Rect source;  // The row's screen bounds when it left the list.
    // The tab that was open before the press opened this one: the page to
    // split with when the row is carried onto it.
    std::string previous;
    bool folder = false;
  };
  // Where a tab row can land outside the list: Bookmarks, Pins or the page.
  // It also owns the card a dragged row rides on, which follows the pointer
  // over the whole sidebar, in the list and out of it.
  class OutsideDropTarget {
   public:
    virtual ~OutsideDropTarget() = default;
    // Shows where the row would land, and carries its card there; false when
    // the pointer is over none of them.
    virtual bool UpdateOutsideDrop(const OutsideDrag&, const gfx::Point& screen_point) = 0;
    // Carries the card over the list itself. Over a folder the row would go
    // into, the card lets the lit folder show through.
    virtual void CarryRow(const OutsideDrag&, const gfx::Point& screen_point, bool into_folder) = 0;
    // `failed` hears about a drop that couldn't be carried out. True when the
    // row leaves the list for where it was dropped.
    virtual bool FinishOutsideDrop(const OutsideDrag&,
                                   base::OnceCallback<void(std::u16string)> failed) = 0;
    // The pointer is back over the list, or the drag was called off.
    virtual void CancelOutsideDrop() = 0;
    // The drag ended in the list: the card settles into `slot`, the row's
    // place on screen, or, with nothing `dropped`, flies back to it; with no
    // slot it is just put away. `landed` runs once it is there.
    virtual void LandRow(const gfx::Rect& slot, bool dropped, base::OnceClosure landed) = 0;
    // Previews `dragged` joining `target`: the page shows the half `target`
    // will take. `dragged_leading` is the side the dragged tab lands on.
    virtual void ShowTabSplit(const OutsideDrag& target, bool dragged_leading) = 0;
    virtual void HideTabSplit() = 0;
    // The row's "Add to bookmarks", as if it were dropped at the end of Bookmarks.
    virtual void BookmarkRow(const OutsideDrag&) = 0;
  };
  AuxOrganizationTreeView(BrowserWindowInterface&, OrganizationWindowDelegate&, Scope);
  ~AuxOrganizationTreeView() override;
  void Refresh();
  void RevealSelectionAfterLayout();
  bool ready() const { return ready_; }
  void SetReadyChangedCallback(base::RepeatingCallback<void(bool)>);
  // Creates a folder at the top level of this list and names it in place.
  void NewFolder();
  void SetOutsideDropTarget(OutsideDropTarget* target) { outside_ = target; }
  // Lights the folder row under `screen_point` for a drop from another list,
  // and returns it. Called with nullopt, puts the light out.
  std::optional<std::string> MarkFolderAt(std::optional<gfx::Point> screen_point);
  // Target computed for an external drag (Bookmark folder, Bookmark URL, or
  // Saved Pin) carried over the Tabs list.
  struct ExternalDropTarget {
    std::string space_id;
    std::string parent_id;
    uint64_t index = 0;
    gfx::Rect slot_screen;
    bool into_folder = false;
  };
  // Shows where an external drag would land in Tabs (sliding rows down to open
  // a soft slot, growing by one stride for append, or lighting a folder).
  // Returns nullopt when Tabs has no rows or isn't ready so the caller falls
  // back to the empty-section highlight.
  std::optional<ExternalDropTarget> UpdateExternalDrop(
      const gfx::Point& screen_point);
  // Holds the opened external drop gap (reusing holding_drop_ / held_gap_ /
  // 600ms drop_hold_) until the async commit lands and refreshes the list.
  void HoldExternalDrop();
  void ClearExternalDrop(bool animate);
  void ReleaseDrop();
  bool external_slot_animating_for_testing() const {
    return external_slot_anim_.is_animating();
  }
  void StepExternalSlotAnimForTesting(double value);
  views::View* rows_view_for_testing() const;
  // Rows show the tab's hover card through this; null before teardown.
  void SetHoverCardController(TabHoverCardController* hover) { hover_ = hover; }
  // A short note in the sidebar's toast; it clears itself. `undo_token` offers
  // Undo beside it.
  void Status(std::u16string, std::string undo_token = {});
  // The sidebar's toast, which shows the notes; null as the sidebar goes away.
  void SetToast(AuxSidebarToast* toast);
  // Keeps the note out of sight while the Space's content is replaced (Create
  // a Space); a note still current when that ends shows then.
  void SetStatusMuted(bool muted);
  // A row's menu; pins use it too, with no row of their own.
  // `back_to_pinned` adds "Back to pinned page"; `closed` runs when the menu is
  // gone, or at once if it couldn't open.
  // `source` says how it was asked for, so VoiceOver and the keyboard place it.
  void ContextMenu(const std::string& id, const gfx::Point& point,
                   base::RepeatingClosure back_to_pinned = {},
                   base::ScopedClosureRunner closed = {},
                   ui::mojom::MenuSourceType source = ui::mojom::MenuSourceType::kMouse);
  void ExecuteCommand(int command_id, int event_flags) override;
  void MenuClosed(ui::SimpleMenuModel*) override;
  bool IsCommandIdEnabled(int command_id) const override;
  bool IsCommandIdChecked(int command_id) const override;
  bool AcceleratorPressed(const ui::Accelerator&) override;
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override;
  void AddedToWidget() override;
  void RemovedFromWidget() override;
  void ViewHierarchyChanged(const views::ViewHierarchyChangedDetails&) override;
  void OnBoundsChanged(const gfx::Rect&) override;
  void PaintChildren(const views::PaintInfo& paint_info) override;
  void AnimationProgressed(const gfx::Animation*) override;
  void AnimationEnded(const gfx::Animation*) override;
 private:
  friend class OrganizationTreeRow;
  using views::View::OnEvent;
  void OnEvent(const ui::Event& event) override;
  class VirtualRowsLayout;
  class ViewportObserver final : public views::ViewObserver {
   public:
    explicit ViewportObserver(AuxOrganizationTreeView& owner) : owner_(owner) {}
    void OnViewBoundsChanged(views::View* observed_view) override;
    void OnViewIsDeleting(views::View* observed_view) override;
   private:
    const raw_ref<AuxOrganizationTreeView> owner_;
  };
  struct RowItem {
    RowItem();
    ~RowItem();
    RowItem(RowItem&&);
    RowItem& operator=(RowItem&&);
    std::string id;
    bool folder = false;
    bool collapsed = false;
    bool recovery = false;
    bool ghost = false;
    bool active = false;
    bool selected = false;
    int depth = 0;
    std::string partner_id;
    std::vector<std::string> more_ids;
    std::optional<organization::Entry> synthetic_entry;
  };
  enum class DropEdge { kNone, kLeft, kRight, kTop, kBottom };
  struct Drag {
    std::string id, target;
    gfx::Point origin;
    bool moved = false;
    bool after = false;
    // Dropping on the middle of a folder files the entry inside it.
    bool into = false;
    DropEdge edge = DropEdge::kNone;
    // Over Bookmarks, Pins or the page rather than the list.
    bool outside = false;
    // The row it would be dropped before, as the list shows now.
    virtual_list_math::RowLayout::Placement placement;
    // The tab row the pointer has rested on, waiting to arm a split.
    std::string split_candidate;
    base::TimeTicks split_since;
    // The tab open before the press; see OutsideDrag::previous.
    std::string previous;
    // The page is previewing this split.
    bool split_shown = false;
    bool alt = false;
    // What a drop would do, as last felt on the trackpad (SetDetent): leave
    // the list, go into a folder or split with a tab (`into`, with the split's
    // side as `slot`), or land in the list's `slot`.
    struct Detent {
      bool outside = false;
      std::string into;
      int slot = -1;
      bool operator==(const Detent&) const = default;
    };
    Detent detent;
  };
  void Bind();
  void QueueRefresh();
  // Live folders switched off or on in Settings › Experiments: the marks and
  // dots go, or come back.
  void LiveFoldersSwitched();
  void OnSelectionChanged(bool active_changed, bool selection_changed);
  // The live page of logical tab `id` has a new title or stopped loading:
  // the rows showing it take that up, the rest of the list stays as it is.
  void OnPageChanged(const std::string& id);
  void UndoLast();
  // The status note's Undo: only the change the note announced.
  void UndoNote();
  // The current note to the toast, or the toast put away: none, or muted.
  void ShowStatus();
  void Undo(std::string token);
  // Closes the row, or the whole selection when it's part of one.
  void CloseSelection(const std::string& id);
  void Activate(const std::string&);
  // Opens or closes a folder at once, saving behind it.
  void ToggleFolder(const std::string&);
  // A folder's state as shown: a toggle shows before its save lands.
  bool Collapsed(const organization::Entry&) const;
  bool Key(const std::string&, const ui::KeyEvent&);
  // Moves keyboard focus to a row; the list is a single Tab stop.
  void FocusRow(const std::string&);
  void UpdateTabStop();
  void BeginDrag(const std::string&, const gfx::Point&, std::string previous);
  void ShowHoverCard(OrganizationTreeRow&);
  void HideHoverCard();
  void ContinueDrag(const gfx::Point&, bool alt);
  // Plays a haptic when a drop's outcome changes from the last one felt.
  void SetDetent(Drag::Detent detent);
  void FinishDrag();
  void CancelDrag();
  void Autoscroll();
  // Edits a row's name in place; Return keeps it, Escape or clicking away drops it.
  void BeginInlineRename(const std::string&);
  void StartInlineRename(const std::string&);
  // True for the second press of a double-click on the row `id`.
  bool SecondPress(const std::string& id, const ui::MouseEvent&);
  void CommitRename(const std::string& id, std::u16string original, std::u16string name);
  void Move(const std::string&, const std::string& space, const std::string& parent, uint64_t index);
  // Moves entries together, in order, starting at `index`.
  void MoveAll(const std::vector<std::string>&, const std::string& space, const std::string& parent,
               uint64_t index);
  // `id` alone, or every selected tab when `id` is one of them.
  std::vector<std::string> SelectionFor(const std::string& id) const;
  std::vector<std::string> FolderSelection(const std::string& id) const;
  std::vector<std::string> FolderTabs(const std::string& folder) const;
  void OpenFolderSplit(std::string folder, std::vector<std::string> ids,
                       size_t next, bool opened);
  void Apply(organization::Command);
  void ApplyAll(std::vector<organization::Command>,
                base::OnceCallback<void(bool)> done = {});
  void CreateFolder(const std::string& space, const std::string& parent, uint64_t index,
                    std::vector<std::string> contents);
  void CloseEntry(const std::string& id);
  // Sends rows from where they showed (`shown`, by id) to their places, and
  // from their indents then (`insets`) to their depths' own.
  // `created` rows fade in; `motion` is the folder opening or closing, if any.
  void SettleRows(const std::map<std::string, int>& shown,
                  const std::map<std::string, int>& insets,
                  bool count_changed,
                  const std::vector<OrganizationTreeRow*>& created = {},
                  const std::string& motion = {});
  // How long rows take to their new places: a folder opening or closing
  // (`motion`) moves on its own, longer curve.
  base::TimeDelta GlideDuration(const std::string& motion) const;
  // How far into the list's motion (`motion_`) it is.
  base::TimeDelta MotionElapsed() const;
  // The list's height partway along its motion from `height_from_` to `rest`,
  // so what lies below it in the sidebar glides along with the rows.
  int ListHeight(int rest) const;
  // Shows the rows, the list's height and the folder box where the motion
  // has them now.
  void MotionTick();
  // Stops the motion with every row at its place.
  void EndMotion();
  void UpdateRowHover();
  void RowHoverChanged(const std::string& id, bool hovered);
  // `duration` is how long the box takes to get where the rows show; none
  // places it there now, or sends a move under way there instead.
  void UpdateFolderBox(base::TimeDelta duration = base::Milliseconds(150));
  // The tab to split with when the row being dragged is the one showing.
  std::string LastUsedTabBesides(const std::string& id) const;
  // Tabs at the same level as `id`: the ones after it, or every other one.
  std::vector<std::string> SiblingTabs(const std::string& id, bool after_only) const;
  // Authoritative model snapshot only (never preview), so mutating and
  // interactive handlers stay safely disabled during first-frame preview.
  const organization::Snapshot* Snapshot() const;
  // Read-only display snapshot: authoritative model when ready, else preview.
  const organization::Snapshot* DisplaySnapshot() const;
  // Children of the current snapshot, rebuilt only when its revision changes.
  const organization::ChildIndex& Children(const organization::Snapshot& snapshot, bool archived);
  std::optional<size_t> IndexOf(const std::string& id) const;
  OrganizationTreeRow* RowFor(const std::string&) const;
  // Returns the materialized row for `id`, creating and placing it on demand
  // when `id` is a valid offscreen logical item.
  OrganizationTreeRow* EnsureRow(const std::string& id);
  OrganizationTreeRow* MaterializeRow(
      size_t index,
      const organization::Snapshot* snapshot,
      AuxOrganizationWindowController* controller,
      const AuxSharedCollections* collections,
      const AuxLiveFolders* live);
  void ConfigureRow(OrganizationTreeRow& row,
                    const RowItem& item,
                    size_t index,
                    size_t total,
                    const organization::Snapshot* snapshot,
                    AuxOrganizationWindowController* controller,
                    const AuxSharedCollections* collections,
                    const AuxLiveFolders* live);
  void BindScrollObserver();
  void SetActiveRow(std::string id);
  void OnViewportChanged();
  void SyncViewport(bool force = false);
  std::pair<int, int> ViewportInRows() const;
  virtual_list_math::Range ComputeTargetRange(
      const virtual_list_math::RowLayout& layout, bool force) const;
  std::vector<size_t> CollectPinnedIndices(
      const std::unordered_map<std::string, size_t>& index_by_id) const;
  size_t ChildInsertIndex(size_t logical_index) const;
  std::u16string TitleForItem(const RowItem& item,
                              const organization::Snapshot* snapshot,
                              AuxOrganizationWindowController* controller) const;
  std::optional<ui::ImageModel> CachedFavicon(const GURL& url) const;
  void CacheFavicon(const GURL& url, const ui::ImageModel& image);
  // Lifts the dragged row and slides its neighbours to open a gap where it
  // will land; `gap` is the visual index it would be inserted before.
  int ExternalSlotExtraHeight(int stride) const;
  void CollapseExternalSlot(bool animate);
  void ShowDragGap(int gap, int lift);
  OutsideDrag OutsideDragFor(OrganizationTreeRow&) const;
  // `awaiting` is the row whose card is still on its way back to it.
  void ResetDragVisuals(const std::string& awaiting = {});
  // Sends the dragged row's card to the row at `slot` (the row's own place
  // when there is none), settling if it was `dropped`.
  void LandCard(const std::string& id, int top, bool dropped);
  // The working mark follows the agent's status and its hold on each page.
  void UpdateWorkingMarks();
  base::WeakPtr<BrowserWindowInterface> browser_;
  raw_ref<OrganizationWindowDelegate> window_;
  const Scope scope_;
  base::RepeatingClosure menu_back_;
  base::ScopedClosureRunner menu_closed_;
  raw_ptr<AuxFolderBox> rows_ = nullptr;
  std::string hovered_row_;
  raw_ptr<AuxSidebarToast> toast_ = nullptr;
  std::u16string status_message_;
  bool status_muted_ = false;
  base::OneShotTimer status_timer_;
  // The change the note's Undo takes back: the one it announced, never a later one.
  std::string status_undo_token_;
  // Folders toggled here whose saves haven't landed yet, by id.
  // Each toggle is numbered; the newest one's answer ends its override.
  struct CollapseOverride {
    bool collapsed;
    uint64_t toggle;
  };
  std::map<std::string, CollapseOverride> collapse_override_;
  uint64_t last_toggle_ = 0;
  // The folder the next refresh opens or closes, animating its contents.
  std::string folder_motion_;
  std::map<std::string, raw_ptr<OrganizationTreeRow>> row_by_id_;
  std::vector<RowItem> items_;
  virtual_list_math::RowLayout layout_;
  std::unordered_map<std::string, size_t> index_by_id_;
  std::vector<std::string> visible_;
  virtual_list_math::Range materialized_range_;
  raw_ptr<views::ScrollView> scroll_view_ = nullptr;
  base::CallbackListSubscription scroll_subscription_;
  ViewportObserver viewport_observer_{*this};
  base::ScopedObservation<views::View, views::ViewObserver> scroll_observation_{&viewport_observer_};
  base::ScopedObservation<views::View, views::ViewObserver> scroll_section_observation_{&viewport_observer_};
  bool syncing_viewport_ = false;
  std::map<std::string, ui::ImageModel> favicon_cache_;
  // One clock for a change's whole motion: rows on their way to their places
  // or fading in, the list's height and the folder box all read it on every
  // frame (MotionTick), so none of them is ahead of or behind the others.
  gfx::LinearAnimation motion_{this};
  // Keep the retiring surface even for a keyboard toggle with no hover.
  std::string folding_folder_;
  base::TimeDelta motion_span_;
  // The list's height on its way from `height_from_` to its rows' own over
  // the first `height_span_` of the motion.
  std::optional<int> height_from_;
  base::TimeDelta height_span_;
  uint64_t rendered_revision_ = 0;
  std::string rendered_space_;
  std::string active_logical_id_;
  std::string active_row_id_;
  bool reveal_active_row_ = false;
  std::set<std::string> selected_row_ids_;
  bool has_recovery_rows_ = false;
  base::CallbackListSubscription ready_subscription_, changes_, window_changes_, selection_changes_, window_status_, identity_changed_;
  base::CallbackListSubscription page_changes_;
  // Shared Collections and live folders: the marks of shared, followed and
  // live folders, for the profile they were read for; and this window coming
  // forward.
  base::CallbackListSubscription collection_marks_, live_marks_, window_activated_;
  base::WeakPtr<Profile> collection_marks_profile_;
  PrefChangeRegistrar live_switch_;
  base::RepeatingCallback<void(bool)> ready_changed_;
  bool ready_ = false;
  bool rendering_preview_ = false;
  std::string pending_preview_open_id_;
  bool refresh_queued_ = false;
  std::optional<Drag> drag_;
  struct ExternalDrop {
    int gap = -1;
    virtual_list_math::RowLayout::Placement placement;
    std::string into;
    ExternalDropTarget target;
  };
  std::optional<ExternalDrop> external_drop_;
  // Animates the +1 external-slot height smoothly down over 160ms in lockstep
  // with SetDragShift(0, true) so leaving Tabs or fallback never snaps scroll
  // or jumps sections below the tree.
  gfx::SlideAnimation external_slot_anim_{this};
  size_t held_entry_count_ = 0;
  gfx::Point last_drag_point_;
  base::RepeatingTimer autoscroll_;
  base::OneShotTimer split_arm_;
  raw_ptr<OutsideDropTarget> outside_ = nullptr;
  raw_ptr<TabHoverCardController> hover_ = nullptr;
  base::OneShotTimer rename_delay_;
  std::unique_ptr<views::EventMonitor> rename_monitor_;
  std::string renaming_;
  // A folder just created here, named in place once its row exists.
  std::string pending_rename_;
  std::string last_press_id_;
  base::TimeTicks last_press_;
  // A refresh waiting for a rename or drag to finish.
  bool refresh_pending_ = false;
  struct IndexedChildren {
    std::string generation;
    uint64_t revision;
    bool archived;
    organization::ChildIndex index;
  };
  std::optional<IndexedChildren> children_;
  // Rows hold where a drag dropped them until its save lands, so the list never
  // shows the old order in between.
  bool holding_drop_ = false;
  // The dropped row and the gap the rows held open for it, so a row scrolled
  // in while they hold takes the same place (SyncViewport).
  std::optional<virtual_list_math::RowLayout::Placement> held_gap_;
  base::OneShotTimer drop_hold_;
  // Tabs whose rows left the list ahead of the tab itself; see CloseEntry.
  std::set<std::string> closing_;
  base::OneShotTimer closing_expiry_;
  // The row that takes keyboard focus once this refresh lands.
  std::string pending_focus_;
  // The row that takes Tab focus.
  std::string tab_stop_;
  std::u16string type_ahead_;
  base::TimeTicks type_ahead_at_;
  std::string menu_entry_;
  // Move to Space: every other Space, in any data group, as the menu lists them.
  std::vector<organization::DirectorySpace> space_targets_;
  // Add to folder: (Space, folder) in menu order.
  std::vector<std::pair<std::string, std::string>> move_targets_;
  std::unique_ptr<ui::SimpleMenuModel> menu_, move_menu_, folder_menu_;
  std::unique_ptr<ActionMenu> runner_;
  base::WeakPtrFactory<AuxOrganizationTreeView> weak_{this};
};
}  // namespace aux
#endif
