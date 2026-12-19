// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmarks_view.h"

#include <algorithm>
#include <array>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/rtl.h"
#include "base/location.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/uuid.h"
#include "chrome/browser/aux/aux_speculation_service.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/prefs/incognito_mode_prefs.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/bookmarks/bookmark_utils_desktop.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/tabs/tab_menu_model.h"
#include "chrome/browser/ui/tabs/tab_menu_model_delegate.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/tabs/tab_strip_user_gesture_details.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_confirmation.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_exclusion.h"
#include "chrome/browser/ui/views/frame/aux_emoji_picker.h"
#include "chrome/browser/ui/views/frame/aux_favicon_fetch.h"
#include "chrome/browser/ui/views/frame/aux_folder_box.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_haptics.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_pointer_window.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_contents_view.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_drag_math.h"
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "chrome/browser/ui/views/frame/aux_vertical_bookmark_row_view.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmark_expansion.h"
#include "chrome/browser/ui/views/tabs/dragging/drag_session_data.h"
#include "chrome/browser/ui/views/tabs/tab/tab_context_menu_controller.h"
#include "chrome/browser/ui/views/tabs/hovercard/tab_hover_card_controller.h"
#include "chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_scroll_bar.h"
#include "chrome/grit/generated_resources.h"
#include "components/bookmarks/browser/bookmark_client.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_model_observer.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/common/bookmark_metrics.h"
#include "components/bookmarks/common/bookmark_pref_names.h"
#include "components/policy/core/common/policy_pref_names.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "components/url_formatter/url_fixer.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/dialog_model.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
#include "ui/base/window_open_disposition_utils.h"
#include "ui/color/color_provider.h"
#include "ui/compositor/layer.h"
#include "ui/display/screen.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/animation/bounds_animator.h"
#include "ui/views/animation/bounds_animator_observer.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/fill_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"
#include "ui/views/window/dialog_delegate.h"
#include "components/constrained_window/constrained_window_views.h"

namespace aux {

namespace {

using bookmarks::BookmarkModel;
using bookmarks::BookmarkNode;
using Row = VerticalBookmarkRowView;

// Rows sit inside the list with these edges; a top-level open folder keeps a
// tab-shaped inset below its last row.
constexpr int kTopInset = 1;
constexpr int kEmptyHeight = 58;
// Hovering a closed folder this long during a drag opens it.
constexpr base::TimeDelta kSpringOpenDelay = base::Milliseconds(700);

// Folder menu.
enum FolderCommand {
  kFolderRename = 1,
  kFolderDelete = 2,
  kFolderManage = 3,
  kFolderNew = 4,
  kFolderIcon = 5,
};
// Bookmark menu.
enum UrlCommand {
  kUrlEdit = 100,
  kUrlDelete = 101,
  kUrlIncognito = 102,
  kUrlTabGroup = 103,
  kUrlNewTab = 104,
  kUrlNewWindow = 105,
  kUrlSplit = 106,
  kUrlNewFolder = 107,
};

DEFINE_LOCAL_ELEMENT_IDENTIFIER_VALUE(kBookmarkNameProvider);
DEFINE_LOCAL_ELEMENT_IDENTIFIER_VALUE(kBookmarkUrlProvider);

int RowStep() {
  return frame_metrics::RowHeight() + kSidebarRowGap;
}

std::u16string Title(const BookmarkNode& node) {
  if (!node.GetTitle().empty() || node.is_folder())
    return node.GetTitle();
  return base::UTF8ToUTF16(node.url().has_host() ? node.url().host() : node.url().spec());
}

// `node` is `ancestor` or inside it.
bool IsDescendant(const BookmarkNode* node, const BookmarkNode* ancestor) {
  for (; node; node = node->parent()) {
    if (node == ancestor)
      return true;
  }
  return false;
}

const BookmarkNode* FindIn(const BookmarkNode* node, int64_t id) {
  if (!node)
    return nullptr;
  if (node->id() == id)
    return node;
  for (const auto& child : node->children()) {
    if (const BookmarkNode* found = FindIn(child.get(), id))
      return found;
  }
  return nullptr;
}

class EmptyBookmarkLabel final : public views::Label {
  METADATA_HEADER(EmptyBookmarkLabel, views::Label)

 public:
  explicit EmptyBookmarkLabel(const std::u16string& text) : views::Label(text) {
    SetMultiLine(true);
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetAutoColorReadabilityEnabled(false);
    SetSubpixelRenderingEnabled(false);
    SetBackgroundColor(SK_ColorTRANSPARENT);
  }

  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    if (!GetWidget())
      return;
    const bool dark = GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
    SetEnabledColor(dark ? SkColorSetARGB(0x8c, 0xfa, 0xfa, 0xfa)
                         : SkColorSetARGB(0x8c, 0x0a, 0x0a, 0x0a));
  }
};

BEGIN_METADATA(EmptyBookmarkLabel)
END_METADATA

class BookmarkEditDelegate final : public ui::DialogModelDelegate {
 public:
  explicit BookmarkEditDelegate(base::OnceCallback<void(ui::DialogModel*)> accept)
      : accept_(std::move(accept)) {}

  void Accept() {
    if (accept_)
      std::move(accept_).Run(dialog_model());
  }

 private:
  base::OnceCallback<void(ui::DialogModel*)> accept_;
};

// The rows shown in a list, in order.
class Rows {
 public:
  class Iterator {
   public:
    explicit Iterator(std::vector<views::View*>::const_iterator it) : it_(it) {}
    Row* operator*() const { return static_cast<Row*>(*it_); }
    Iterator& operator++() {
      ++it_;
      return *this;
    }
    bool operator!=(const Iterator& other) const { return it_ != other.it_; }

   private:
    std::vector<views::View*>::const_iterator it_;
  };

  void Add(Row* row) { views_.push_back(row); }
  size_t size() const { return views_.size(); }
  bool empty() const { return views_.empty(); }
  Row* operator[](size_t i) const { return static_cast<Row*>(views_[i]); }
  Row* front() const { return (*this)[0]; }
  Row* back() const { return (*this)[size() - 1]; }
  Iterator begin() const { return Iterator(views_.begin()); }
  Iterator end() const { return Iterator(views_.end()); }

 private:
  std::vector<views::View*> views_;
};

// Where the list's own layout puts each child at its full height, whatever
// motion has them showing now.
std::map<const views::View*, gfx::Rect> NaturalLayout(const views::View& contents) {
  std::map<const views::View*, gfx::Rect> bounds;
  const auto* layout = static_cast<const views::BoxLayout*>(contents.GetLayoutManager());
  const gfx::Size size(contents.width(), layout->GetPreferredSize(&contents).height());
  for (const auto& child : layout->GetProposedLayout(size).child_layouts) {
    if (child.visible)
      bounds[child.child_view] = child.bounds;
  }
  return bounds;
}

// Rows in `contents` that are not folding away.
template <typename ClosingRows>
Rows LiveRowsOf(const views::View* contents, const ClosingRows& closing) {
  Rows rows;
  if (!contents)
    return rows;
  for (views::View* child : contents->children()) {
    auto* row = views::AsViewClass<Row>(child);
    if (!row)
      continue;
    bool leaving = false;
    for (const auto& entry : closing)
      leaving |= entry.row == row;
    if (!leaving)
      rows.Add(row);
  }
  return rows;
}

template <typename ClosingRows>
Row* RowOf(const views::View* contents,
           const ClosingRows& closing,
           const BookmarkNode* node) {
  if (!node)
    return nullptr;
  for (Row* row : LiveRowsOf(contents, closing))
    if (&row->node() == node)
      return row;
  return nullptr;
}

template <typename ClosingRows>
Row* RowOf(const views::View* contents, const ClosingRows& closing, int64_t id) {
  for (Row* row : LiveRowsOf(contents, closing))
    if (row->node().id() == id)
      return row;
  return nullptr;
}

}  // namespace

class VerticalTabBookmarksView::Impl final
    : public VerticalBookmarkRowOwner,
      public bookmarks::BookmarkModelObserver,
      public TabStripModelObserver,
      public views::AnimationDelegateViews,
      public views::BoundsAnimatorObserver,
      public ui::SimpleMenuModel::Delegate,
      public TabContextMenuController::Delegate {
 public:
  // Where a row drag would land: among the rows, on Pins, on Tabs or on the
  // page.
  enum class DragZone { kList, kPins, kTabs, kPage };

  struct ClosingRow {
    raw_ptr<Row> row;
    int64_t header;
  };
  struct FoldRow {
    raw_ptr<views::View> row;
    int from;
    int to;
  };
  struct FoldEdge {
    int from;
    int to;
    bool outgoing;
    int shown = 0;
  };
  struct PendingNavigation {
    GURL url;
    BookmarkTabRepresentation tab;
  };

  Impl(VerticalTabBookmarksView& view,
       BrowserWindowInterface& browser,
       TabStripModel& tabs,
       TabHoverCardController* hover_cards,
       tabs::VerticalTabStripStateController* strip);
  ~Impl() override;

  const BookmarkNode* Find(int64_t id) const;
  void NewFolder(const GURL& url, const std::u16string& title);
  void ClearExternalInsertion(bool animate);
  const BookmarkNode* CommitExternalBookmark(const GURL& url, std::u16string title);
  void ContinueDrag();

  // VerticalBookmarkRowOwner:
  void BookmarkRowPressed(Row& row, const ui::MouseEvent& event) override;
  bool BookmarkRowDragged(Row& row, const ui::MouseEvent& event) override;
  bool BookmarkRowReleased(Row& row, const ui::MouseEvent& event) override;
  bool BookmarkRowContext(Row& row,
                          const gfx::Point& screen,
                          ui::mojom::MenuSourceType source) override;
  bool BookmarkRowKey(Row& row, const ui::KeyEvent& event) override;
  void BookmarkRowFocused(Row& row) override;
  void ActivateBookmark(const BookmarkNode& node, const ui::Event& event) override;
  void CloseBookmarkTab(const BookmarkNode& node, const ui::Event& event) override;
  void BookmarkRowCaptureLost(Row& row) override;
  void BookmarkRowHoverChanged(Row& row, bool hovered) override;
  void HideBookmarkHoverCard() override;
  void ShowBookmarkHoverCard(HoverCardAnchorTarget* target) override;
  bool BookmarkHasLiveTab(const BookmarkNode& node) const override;
  bool BookmarkIsDragging(const BookmarkNode& node) const override;
  std::optional<tabs::TabData> BookmarkHoverCardData(
      const BookmarkNode& node) const override;

  // bookmarks::BookmarkModelObserver:
  void BookmarkModelLoaded(bool ids_reassigned) override;
  void BookmarkModelBeingDeleted() override;
  void BookmarkNodeMoved(const BookmarkNode* old_parent,
                         size_t old_index,
                         const BookmarkNode* new_parent,
                         size_t new_index) override;
  void BookmarkNodeAdded(const BookmarkNode* parent,
                         size_t index,
                         bool added_by_user) override;
  void BookmarkNodeRemoved(const BookmarkNode* parent,
                           size_t old_index,
                           const BookmarkNode* node,
                           const std::set<GURL>& removed_urls,
                           const base::Location& location) override;
  void BookmarkNodeChanged(const BookmarkNode* node) override;
  void BookmarkMetaInfoChanged(const BookmarkNode* node) override;
  void BookmarkNodeFaviconChanged(const BookmarkNode* node) override;
  void BookmarkNodeChildrenReordered(const BookmarkNode* node) override;
  void BookmarkPermanentNodeVisibilityChanged(
      const bookmarks::BookmarkPermanentNode* node) override;
  void ExtensiveBookmarkChangesBeginning() override;
  void ExtensiveBookmarkChangesEnded() override;
  void BookmarkAllUserNodesRemoved(const std::set<GURL>& removed_urls,
                                   const base::Location& location) override;

  // TabStripModelObserver:
  void OnTabStripModelChanged(TabStripModel* model,
                              const TabStripModelChange& change,
                              const TabStripSelectionChange& selection) override;
  void OnTabStripModelDestroyed(TabStripModel* model) override;

  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;
  void AnimationCanceled(const gfx::Animation* animation) override;

  // views::BoundsAnimatorObserver:
  void OnBoundsAnimatorProgressed(views::BoundsAnimator* animator) override;
  void OnBoundsAnimatorDone(views::BoundsAnimator* animator) override;

  // ui::SimpleMenuModel::Delegate:
  bool IsCommandIdChecked(int command_id) const override;
  bool IsCommandIdEnabled(int command_id) const override;
  void ExecuteCommand(int command_id, int event_flags) override;

  // TabContextMenuController::Delegate:
  bool IsContextMenuCommandChecked(TabStripModel::ContextMenuCommand command) override;
  bool IsContextMenuCommandEnabled(tabs::TabInterface* tab,
                                   TabStripModel::ContextMenuCommand command) override;
  bool IsContextMenuCommandAlerted(TabStripModel::ContextMenuCommand command) override;
  void ExecuteContextMenuCommand(tabs::TabInterface* tab,
                                 TabStripModel::ContextMenuCommand command,
                                 int event_flags) override;
  bool GetContextMenuAccelerator(int command_id,
                                 ui::Accelerator* accelerator) override;

  // Model and rows.
  std::vector<const BookmarkNode*> SpaceRoots() const;
  bool ScopeCurrent() const;
  bool InShownSpace(const BookmarkNode* node) const;
  bool ValidNode(const BookmarkNode* node, bool folder) const;
  const BookmarkNode* DefaultExternalParent() const;
  std::set<int64_t> LiveNodeIds() const;
  std::optional<int> LiveIndex(const BookmarkNode& node) const;
  bool Editable(const BookmarkNode* node, bool folder) const;
  // How many shown folders hold `node`.
  int Depth(const BookmarkNode* node) const;
  bool MotionAllowed() const;
  bool OpenEnabled(const BookmarkNode* node, int command) const;
  void RequestRebuild(bool animate);
  void Rebuild(bool animate);
  void BuildChildren(const BookmarkNode* parent,
                     int depth,
                     std::set<const BookmarkNode*>& shown,
                     std::map<const BookmarkNode*, std::unique_ptr<Row>>& old);
  void UpdateRow(Row& row, const BookmarkNode& node, int depth);
  void UpdateFavicon(Row& row, const BookmarkNode& node);
  void UpdateRowMargins();
  void UpdateRowHover();
  void UpdateHeight();
  void MaybeClearPreferredHeight();
  void UpdateFolderBox(std::optional<base::TimeDelta> duration);
  void FocusBookmarkRow(const BookmarkNode* node, bool request);
  void ForgetRemoved(const BookmarkNode* node);
  void RefreshTabState();
  void WindowStateChanged();
  void ShowRow(int64_t id);

  // Fold.
  void PresentFold(double value);
  void FinishFold();
  void UnfoldNow(bool layout);
  void FoldDragDescendants();
  void SpringOpen(int64_t id);

  // Drag.
  void SetDragging(bool dragging);
  void SetDragZone(DragZone zone);
  void SetProjection(bool active, gfx::Point point, std::u16string title, bool detached);
  void UpdateDrop(const gfx::Point& point);
  // `insertion` is where the rows open a place; none leaves them be (a closed
  // folder takes the row).
  void SetDrop(const BookmarkNode* parent, size_t index, std::optional<size_t> insertion);
  void ClearDrop();
  void ClearIndicators();
  void SetDropSlot(std::optional<gfx::Rect> slot);
  // Where rows show during a drag; with an `insertion` they move to open the
  // place the dragged row would take, which `slot` returns.
  std::map<const views::View*, gfx::Rect> DragLayout(std::optional<size_t> insertion,
                                                     gfx::Rect* slot = nullptr) const;
  gfx::Rect PlaceDragRows(std::optional<size_t> insertion, bool animate);
  void ResetNonDraggedBounds();
  void RestoreDragRows(bool animate, const BookmarkNode* except);
  // Ends the drag gesture; the rows stay where they show.
  void StopDrag();
  // The card flies back to the row's place, and the row shows once it lands.
  void PutBack(int64_t id, const gfx::Rect& origin);
  void ClearDrag(bool land, bool notify);

  // External insertion and tab drops.
  void UpdateExternalInsertion(const gfx::Point& screen);
  void ShowExternalInsertion(const BookmarkNode* parent,
                             size_t index,
                             bool into,
                             const gfx::Rect& slot);
  void ReserveExternalGap(bool animate);
  // A place past the last row needs a row's room, or it falls on what's below.
  void ReserveExternalRoom(bool reserve);
  TabDragContext* UpdateNativeTabDrop(TabDragTarget::DragController& controller,
                                      const gfx::Point& screen);
  void ClearNativeTabDrop();
  void CommitNativeTabDrop();
  void MoveTabFolder(const std::string& folder,
                     const std::string& space,
                     int64_t destination,
                     size_t index,
                     organization::OrganizationService& service,
                     organization::Context context,
                     organization::OrganizationService::Reply reply);

  // Menus, editing and opening.
  void CloseMenu(bool run, uint64_t token);
  void RunMenuAction(bool run, uint64_t token);
  void RenameInPlace(int64_t id);
  void StartPendingRename();
  void ChooseFolderIcon(int64_t id);
  void Delete(int64_t id, bool folder);
  void AcceptDelete(int64_t id, bool folder, bool accepted);
  void Edit(int64_t id, bool folder);
  void AcceptEdit(int64_t id, bool folder, ui::DialogModel* model);
  void QueueNavigation(const BookmarkNode& node);

  const raw_ref<VerticalTabBookmarksView> view_;
  const raw_ref<BrowserWindowInterface> browser_;
  raw_ptr<TabStripModel> tabs_;
  const raw_ptr<TabHoverCardController> hover_cards_;
  const raw_ptr<tabs::VerticalTabStripStateController> strip_;
  raw_ptr<Profile> profile_;
  raw_ptr<BookmarkModel> model_ = nullptr;
  std::unique_ptr<VerticalTabBookmarkExpansion> expansion_;
  raw_ptr<AuxFolderBox> contents_ = nullptr;
  raw_ptr<views::View> empty_ = nullptr;
  std::unique_ptr<views::View> empty_holder_;
  std::unique_ptr<views::BoundsAnimator> animator_;
  base::CallbackListSubscription window_state_;
  std::string shown_space_;

  bool retired_ = false;
  bool compact_ = false;
  bool folders_only_ = false;
  bool extensive_ = false;
  bool rebuild_pending_ = false;
  std::vector<GURL> excluded_urls_;
  std::optional<int64_t> active_id_;
  bool show_selection_ = false;
  base::RepeatingClosure activated_;
  base::RepeatingCallback<void(bool)> contents_changed_;
  std::optional<bool> contents_shown_;
  std::map<tabs::TabHandle, BookmarkTabRepresentation> associations_;
  std::vector<PendingNavigation> pending_;
  // The bookmark under the pointer. Rows come and go with rebuilds and folds,
  // so it is held by id and read through its live row.
  std::optional<int64_t> hovered_id_;
  // The row Tab focus enters the list at, once a row has had focus.
  std::optional<int64_t> focus_anchor_;
  std::optional<int64_t> pending_rename_;

  // Fold state.
  gfx::LinearAnimation fold_;
  std::vector<ClosingRow> closing_;
  std::vector<FoldRow> fold_rows_;
  std::map<int64_t, FoldEdge> fold_edges_;
  std::set<int64_t> opening_;
  std::vector<int64_t> fold_headers_;

  // Drag state.
  std::optional<int64_t> press_id_;
  gfx::Point press_point_;
  bool dragging_ = false;
  BookmarkDragRoute route_ = BookmarkDragRoute::kList;
  DragZone zone_ = DragZone::kList;
  gfx::Point drag_point_;
  std::optional<int64_t> drag_id_;
  raw_ptr<const BookmarkNode> drop_parent_ = nullptr;
  size_t drop_index_ = 0;
  std::optional<gfx::Rect> drop_slot_;
  // The last place felt on the trackpad.
  raw_ptr<const BookmarkNode> feedback_parent_ = nullptr;
  std::optional<size_t> feedback_index_;
  std::optional<int64_t> detached_id_;
  bool settling_ = false;
  BookmarkDragBeginCallback drag_begin_;
  BookmarkDragDetachedCallback drag_detached_;
  BookmarkDragFinishedCallback drag_finished_;
  BookmarkDragLandCallback drag_land_;
  TabsDropCallback tabs_drop_;
  BookmarkDragProjectionChangedCallback projection_changed_;
  bool projection_active_ = false;
  bool projection_detached_ = false;
  gfx::Point projection_point_;
  std::u16string projection_title_;
  base::OneShotTimer spring_;
  std::optional<int64_t> spring_id_;
  bool frozen_height_ = false;
  // A lifted folder's list closes up over what it held.
  gfx::SlideAnimation lift_{this};
  int lift_from_ = 0;
  int lift_to_ = 0;
  bool tab_state_refresh_queued_ = false;

  // External insertion state.
  std::optional<gfx::Rect> external_slot_;
  bool external_into_ = false;
  // Rows at or below this natural top step down to leave the insertion gap.
  std::optional<int> external_gap_top_;
  // Rows are closing a gap: folder groups follow them every frame.
  bool gap_closing_ = false;
  // Rows a lifted folder folded under itself; they unfold when it lands.
  std::set<int64_t> drag_folded_;
  int drag_fold_shift_ = 0;
  // While a row is dragged, the place among the rows it would take.
  std::optional<size_t> drag_insertion_;
  raw_ptr<const BookmarkNode> external_parent_ = nullptr;
  size_t external_index_ = 0;
  bool external_room_ = false;
  // A tab dragged over the list: the page it would save and the folder row
  // that would take it.
  bool native_drop_active_ = false;
  GURL native_drop_url_;
  std::u16string native_drop_title_;
  std::optional<int64_t> native_drop_folder_;
  base::Uuid native_drop_folder_uuid_;
  size_t native_drop_index_ = 0;
  base::OnceClosureList will_destroy_;

  // Menus.
  ui::SimpleMenuModel menu_model_{this};
  std::unique_ptr<ActionMenu> menu_;
  std::unique_ptr<TabContextMenuController> tab_menu_;
  uint64_t menu_token_ = 0;
  std::optional<int64_t> menu_node_;
  std::optional<int> menu_command_;
  int menu_flags_ = 0;

  base::WeakPtrFactory<Impl> weak_factory_{this};
};

// --- Construction ------------------------------------------------------------

VerticalTabBookmarksView::Impl::Impl(
    VerticalTabBookmarksView& view,
    BrowserWindowInterface& browser,
    TabStripModel& tabs,
    TabHoverCardController* hover_cards,
    tabs::VerticalTabStripStateController* strip)
    : views::AnimationDelegateViews(&view),
      view_(view),
      browser_(browser),
      tabs_(&tabs),
      hover_cards_(hover_cards),
      strip_(strip),
      profile_(browser.GetProfile()),
      fold_(this, gfx::LinearAnimation::kDefaultFrameRate) {
  fold_.SetDuration(AuxFolderBox::kFoldDuration);
  expansion_ = std::make_unique<VerticalTabBookmarkExpansion>(
      *profile_->GetPrefs(),
      base::BindRepeating(&Impl::RequestRebuild, base::Unretained(this)));
  tabs_->AddObserver(this);
  if (auto* window = AuxOrganizationWindowController::FromBrowser(&browser)) {
    window_state_ = window->ObserveWindowState(base::BindRepeating(
        &Impl::WindowStateChanged, base::Unretained(this)));
    shown_space_ = window->ActiveSpaceId();
  }

  auto box = std::make_unique<AuxFolderBox>(false);
  auto* layout = box->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::LayoutOrientation::kVertical,
      gfx::Insets::TLBR(kTopInset, frame_metrics::Gutter(), 0, frame_metrics::Gutter()), 0,
      true));
  layout->set_cross_axis_alignment(views::LayoutAlignment::kStretch);
  box->SetLaidOutCallback(base::BindRepeating(
      [](Impl* impl) {
        if (impl->drag_id_ && (!impl->drag_folded_.empty() || impl->drag_insertion_)) {
          for (const auto& [child, bounds] : impl->DragLayout(impl->drag_insertion_)) {
            auto* view = const_cast<views::View*>(child);
            if (!impl->animator_->IsAnimating(view))
              view->SetBoundsRect(bounds);
          }
          return;
        }
        // Rows below a dragged tab's or page's place keep the gap open.
        if (impl->external_gap_top_) {
          const int step = RowStep();
          for (const auto& [child, bounds] : NaturalLayout(*impl->contents_)) {
            auto* view = const_cast<views::View*>(child);
            if (impl->animator_->IsAnimating(view) || !views::AsViewClass<Row>(view))
              continue;
            gfx::Rect home = bounds;
            if (home.y() >= *impl->external_gap_top_)
              home.Offset(0, step);
            view->SetBoundsRect(home);
          }
          return;
        }
        if (!impl->fold_.is_animating())
          return;
        // The list may be shorter than its rows while it grows with the
        // fold; rows keep their full size and the fold places them.
        for (const auto& [child, bounds] : NaturalLayout(*impl->contents_))
          const_cast<views::View*>(child)->SetBoundsRect(bounds);
        impl->PresentFold(gfx::Tween::CalculateValue(
            AuxFolderBox::kFoldCurve, impl->fold_.GetCurrentValue()));
      },
      base::Unretained(this)));
  contents_ = box.get();
  animator_ = std::make_unique<views::BoundsAnimator>(contents_, false);
  animator_->set_tween_type(gfx::Tween::EASE_IN_OUT);
  animator_->AddObserver(this);
  // The list's height, and so everything below it, moves with the rows.
  lift_.SetSlideDuration(animator_->GetAnimationDuration());
  lift_.SetTweenType(gfx::Tween::EASE_IN_OUT);

  model_ = BookmarkModelFactory::GetForBrowserContext(profile_);
  if (model_)
    model_->AddObserver(this);
  view_->SetContents(std::move(box));
  view_->SetVisible(model_ && model_->loaded());
}

VerticalTabBookmarksView::Impl::~Impl() {
  will_destroy_.Notify();
  HideBookmarkHoverCard();
  spring_.Stop();
  lift_.Stop();
  if (animator_) {
    animator_->RemoveObserver(this);
    animator_->Cancel();
  }
  fold_.Stop();
  if (model_)
    model_->RemoveObserver(this);
  if (tabs_)
    tabs_->RemoveObserver(this);
}

// --- Roots -------------------------------------------------------------------

std::vector<const BookmarkNode*> VerticalTabBookmarksView::Impl::SpaceRoots() const {
  if (!model_)
    return {};
  if (shown_space_.empty() || shown_space_ == SpaceBookmarksHome(*profile_)) {
    return {model_->bookmark_bar_node(),         model_->other_node(),
            model_->mobile_node(),               model_->account_bookmark_bar_node(),
            model_->account_other_node(),        model_->account_mobile_node()};
  }
  return {FindSpaceBookmarkFolder(*model_, shown_space_)};
}

bool VerticalTabBookmarksView::Impl::ScopeCurrent() const {
  return !retired_ && browser_->GetProfile() == profile_;
}

bool VerticalTabBookmarksView::Impl::InShownSpace(const BookmarkNode* node) const {
  if (!node)
    return false;
  const auto roots = SpaceRoots();
  for (const BookmarkNode* n = node; n; n = n->parent()) {
    if (std::find(roots.begin(), roots.end(), n) != roots.end())
      return n != node;
    if (n != node && IsSpaceBookmarkFolder(*n) && roots.size() > 1)
      return false;
  }
  return false;
}

bool VerticalTabBookmarksView::Impl::ValidNode(const BookmarkNode* node,
                                               bool folder) const {
  return ScopeCurrent() && model_ && model_->loaded() && node && node->parent() &&
         node->is_folder() == folder && !node->is_permanent_node();
}

// Any bookmark of the profile, whichever Space lists it.
const BookmarkNode* VerticalTabBookmarksView::Impl::Find(int64_t id) const {
  if (!ScopeCurrent() || !model_ || !model_->loaded())
    return nullptr;
  const BookmarkNode* roots[] = {model_->bookmark_bar_node(),
                                 model_->other_node(),
                                 model_->mobile_node(),
                                 model_->account_bookmark_bar_node(),
                                 model_->account_other_node(),
                                 model_->account_mobile_node()};
  std::set<const BookmarkNode*> visited;
  for (const BookmarkNode* root : roots) {
    if (root && visited.insert(root).second) {
      if (const BookmarkNode* found = FindIn(root, id))
        return found;
    }
  }
  return nullptr;
}

const BookmarkNode* VerticalTabBookmarksView::Impl::DefaultExternalParent() const {
  if (!ScopeCurrent() || !model_ || !model_->loaded())
    return nullptr;
  if (!shown_space_.empty() && shown_space_ != SpaceBookmarksHome(*profile_)) {
    auto* owner =
        organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_);
    if (!owner || !owner->model())
      return nullptr;
    const auto& spaces = owner->model()->snapshot().spaces;
    const auto found = spaces.find(shown_space_);
    return found == spaces.end()
               ? nullptr
               : EnsureSpaceBookmarkFolder(*model_, shown_space_,
                                           base::UTF8ToUTF16(found->second.name));
  }
  const auto roots = SpaceRoots();
  for (const BookmarkNode* root : roots)
    if (root && root->IsVisible())
      return root;
  for (const BookmarkNode* root : roots)
    if (root)
      return root;
  return nullptr;
}

// The bookmarks with a live tab in this window.
std::set<int64_t> VerticalTabBookmarksView::Impl::LiveNodeIds() const {
  std::set<int64_t> ids;
  if (!tabs_ || !ScopeCurrent())
    return ids;
  for (int i = 0; i < tabs_->count(); ++i) {
    tabs::TabInterface* tab = tabs_->GetTabAtIndex(i);
    const auto found = associations_.find(tab->GetHandle());
    if (found != associations_.end() && !IsBookmarkTabExcluded(tab, tabs_))
      ids.insert(found->second.node_id);
  }
  return ids;
}

// The bookmark's tab in this window: the active one if it is one of them.
std::optional<int> VerticalTabBookmarksView::Impl::LiveIndex(
    const BookmarkNode& node) const {
  if (!tabs_ || !ScopeCurrent())
    return std::nullopt;
  std::optional<int> result;
  for (int i = 0; i < tabs_->count(); ++i) {
    tabs::TabInterface* tab = tabs_->GetTabAtIndex(i);
    const auto found = associations_.find(tab->GetHandle());
    if (found == associations_.end() || found->second.node_id != node.id() ||
        IsBookmarkTabExcluded(tab, tabs_))
      continue;
    if (i == tabs_->active_index())
      return i;
    if (!result)
      result = i;
  }
  return result;
}

bool VerticalTabBookmarksView::Impl::Editable(const BookmarkNode* node,
                                              bool folder) const {
  return ValidNode(node, folder) &&
         profile_->GetPrefs()->GetBoolean(bookmarks::prefs::kEditBookmarksEnabled) &&
         !model_->client()->IsNodeManaged(node);
}

int VerticalTabBookmarksView::Impl::Depth(const BookmarkNode* node) const {
  int depth = 0;
  for (const BookmarkNode* p = node ? node->parent() : nullptr; p && InShownSpace(p);
       p = p->parent())
    ++depth;
  return depth;
}

bool VerticalTabBookmarksView::Impl::MotionAllowed() const {
  return gfx::Animation::ShouldRenderRichAnimation() &&
         !gfx::Animation::PrefersReducedMotion();
}

bool VerticalTabBookmarksView::Impl::OpenEnabled(const BookmarkNode* node,
                                                 int command) const {
  if (!ScopeCurrent() || !model_ || !model_->loaded() || !node || !node->is_url())
    return false;
  std::vector<raw_ptr<const BookmarkNode, VectorExperimental>> nodes = {node};
  if (command == kUrlIncognito)
    return bookmarks::IsOpenInIncognitoAllowed(nodes, profile_);
  if (command == kUrlNewWindow &&
      IncognitoModePrefs::GetAvailability(profile_) ==
          policy::IncognitoModeAvailability::kForced)
    return false;
  // A tab already in a split can't take another.
  if (command == kUrlSplit && tabs_ && tabs_->GetActiveTab() &&
      tabs_->GetActiveTab()->GetSplit())
    return false;
  return bookmarks::HasBookmarkURLs(nodes);
}

// --- Rebuild -----------------------------------------------------------------

void VerticalTabBookmarksView::Impl::RequestRebuild(bool animate) {
  if (retired_)
    return;
  if (extensive_) {
    rebuild_pending_ = true;
    return;
  }
  Rebuild(animate);
}

void VerticalTabBookmarksView::Impl::BuildChildren(
    const BookmarkNode* parent,
    int depth,
    std::set<const BookmarkNode*>& shown,
    std::map<const BookmarkNode*, std::unique_ptr<Row>>& old) {
  for (const auto& child : parent->children()) {
    const BookmarkNode* node = child.get();
    if (!node->is_folder() && !node->is_url())
      continue;
    if (node->is_folder() && IsSpaceBookmarkFolder(*node))
      continue;
    if (folders_only_ && (depth > 0 || !node->is_folder()))
      continue;
    std::unique_ptr<Row> row;
    if (auto it = old.find(node); it != old.end()) {
      row = std::move(it->second);
      old.erase(it);
    } else {
      row = std::make_unique<Row>(*this, *node, depth,
                                  expansion_ && expansion_->IsExpanded(node->id()));
    }
    Row* raw = contents_->AddChildView(std::move(row));
    shown.insert(node);
    UpdateRow(*raw, *node, depth);
    if (node->is_folder() && !folders_only_ && expansion_ &&
        expansion_->IsExpanded(node->id())) {
      BuildChildren(node, depth + 1, shown, old);
    }
  }
}

void VerticalTabBookmarksView::Impl::Rebuild(bool animate) {
  if (!contents_)
    return;
  if (retired_) {
    UpdateFolderBox(std::nullopt);
    return;
  }
  // A rebuild never keeps node identities through a change: what a dragged
  // tab or page would land in is shown again by its next move.
  ClearExternalInsertion(false);
  ClearNativeTabDrop();
  HideBookmarkHoverCard();

  // Where rows show now, so a change mid-motion goes on from there.
  std::map<const BookmarkNode*, int> shown_y;
  const BookmarkNode* focused = nullptr;
  const int shown_height = contents_->GetPreferredSize().height();
  for (Row* row : LiveRowsOf(contents_.get(), closing_)) {
    if (!drag_folded_.contains(row->node().id()))
      shown_y[&row->node()] = row->y();
    if (row->HasFocus())
      focused = &row->node();
  }
  // A folder still riding its card keeps what it holds folded under it.
  if (!dragging_)
    drag_folded_.clear();
  std::map<int64_t, int> shown_edges;
  if (fold_.is_animating()) {
    for (const auto& [header, edge] : fold_edges_)
      shown_edges[header] = edge.shown;
  }
  const std::set<int64_t> previous_opening = std::move(opening_);
  std::vector<ClosingRow> previous_closing = std::move(closing_);
  std::set<const BookmarkNode*> was_closing;
  for (const ClosingRow& closing : previous_closing)
    was_closing.insert(&closing.row->node());
  closing_.clear();
  opening_.clear();
  fold_rows_.clear();
  fold_edges_.clear();
  fold_headers_.clear();
  fold_.Stop();
  animator_->Cancel();

  std::map<const BookmarkNode*, std::unique_ptr<Row>> old;
  while (!contents_->children().empty()) {
    views::View* child = contents_->children().back();
    if (child == empty_) {
      empty_holder_ = contents_->RemoveChildViewT(child);
      empty_ = nullptr;
      continue;
    }
    auto* row = views::AsViewClass<Row>(child);
    auto owned = contents_->RemoveChildViewT(row);
    if (was_closing.contains(&owned->node()) && !animate)
      continue;
    owned->SetProperty(views::kViewIgnoredByLayoutKey, false);
    old[&owned->node()] = std::move(owned);
  }
  shown_space_ = [&] {
    const auto* window = AuxOrganizationWindowController::FromBrowser(&*browser_);
    return window ? window->ActiveSpaceId() : std::string();
  }();

  std::set<const BookmarkNode*> shown;
  if (model_ && model_->loaded()) {
    for (const BookmarkNode* root : SpaceRoots())
      if (root)
        BuildChildren(root, 0, shown, old);
  }

  const bool motion = animate && !external_slot_ && !gfx::Animation::PrefersReducedMotion() &&
                      gfx::Animation::ShouldRenderRichAnimation();
  if (motion) {
    // Rows that leave fold away under the nearest row still shown above them.
    for (auto& [node, row] : old) {
      if (!row || (!shown_y.contains(node) && !was_closing.contains(node)))
        continue;
      const BookmarkNode* header = node->parent();
      while (header && !shown.contains(header))
        header = header->parent();
      if (!header || !RowOf(contents_.get(), closing_, header))
        continue;
      Row* raw = contents_->AddChildView(std::move(row));
      raw->SetProperty(views::kViewIgnoredByLayoutKey, true);
      raw->SetCanProcessEventsWithinSubtree(false);
      raw->GetViewAccessibility().SetIsIgnored(true);
      raw->SetFocusBehavior(views::View::FocusBehavior::NEVER);
      closing_.push_back({raw, header->id()});
    }
  }
  old.clear();
  if (hovered_id_ && !RowOf(contents_.get(), closing_, *hovered_id_))
    hovered_id_.reset();

  const auto live = LiveRowsOf(contents_.get(), closing_);
  if (live.empty() && !folders_only_ && model_ && model_->loaded()) {
    if (!empty_holder_) {
      auto holder = std::make_unique<views::View>();
      holder->SetLayoutManager(std::make_unique<views::FillLayout>());
      holder->SetPreferredSize(gfx::Size(1, kEmptyHeight));
      holder->AddChildView(std::make_unique<EmptyBookmarkLabel>(
          l10n_util::GetStringUTF16(IDS_AUX_BOOKMARKS_EMPTY)));
      empty_holder_ = std::move(holder);
    }
    empty_ = contents_->AddChildView(std::move(empty_holder_));
  }

  // Tab focus enters the list at the row it last left, else at the top.
  Row* entry = focus_anchor_ ? RowOf(contents_.get(), closing_, *focus_anchor_) : nullptr;
  if (!entry && !live.empty())
    entry = live.front();
  for (Row* row : live) {
    row->SetFocusBehavior(row == entry ? views::View::FocusBehavior::ALWAYS
                                       : views::View::FocusBehavior::ACCESSIBLE_ONLY);
  }

  UpdateRowMargins();
  RefreshTabState();

  if (motion) {
    // Rows take their new places; the fold carries them there from where
    // they show now. They are placed where the list's full height puts
    // them while the list itself keeps the height it shows.
    if (contents_->height() != shown_height)
      contents_->SetSize(gfx::Size(contents_->width(), shown_height));
    for (const auto& [child, bounds] : NaturalLayout(*contents_))
      const_cast<views::View*>(child)->SetBoundsRect(bounds);
    const auto settled = [&](const BookmarkNode* node) {
      return shown_y.contains(node) && !previous_opening.contains(node->id());
    };
    for (const ClosingRow& closing : closing_) {
      if (fold_edges_.contains(closing.header))
        continue;
      Row* header = RowOf(contents_.get(), closing_, closing.header);
      int from = header ? header->bounds().bottom() : 0;
      if (auto it = shown_edges.find(closing.header); it != shown_edges.end()) {
        from = it->second;
      } else {
        for (const ClosingRow& other : closing_)
          if (other.header == closing.header)
            from = std::max(from, other.row->bounds().bottom());
      }
      fold_edges_[closing.header] = {from, from, true, from};
      fold_headers_.push_back(closing.header);
    }
    for (Row* row : LiveRowsOf(contents_.get(), closing_)) {
      const BookmarkNode* node = &row->node();
      if (settled(node)) {
        if (const int y = shown_y[node]; y != row->y())
          fold_rows_.push_back({row, y, row->y()});
        continue;
      }
      if (!node->parent() || !RowOf(contents_.get(), closing_, node->parent()))
        continue;
      const BookmarkNode* header = node->parent();
      while (header->parent() && !settled(header))
        header = header->parent();
      Row* header_row = RowOf(contents_.get(), closing_, header);
      if (!header_row)
        continue;
      const auto it = shown_edges.find(header->id());
      const int from = it != shown_edges.end() ? it->second : header_row->bounds().bottom();
      // A row the edge had already passed stays in full view.
      if ((previous_opening.contains(node->id()) || was_closing.contains(node)) &&
          row->bounds().bottom() <= from)
        continue;
      opening_.insert(node->id());
      if (!fold_edges_.contains(header->id())) {
        fold_edges_[header->id()] = {from, from, false, from};
        fold_headers_.push_back(header->id());
      }
      row->SetCanProcessEventsWithinSubtree(false);
    }
    if (!fold_rows_.empty() || !closing_.empty() || !opening_.empty()) {
      // The list keeps the height it showed until the fold's frames move it.
      frozen_height_ = true;
      fold_.Start();
      PresentFold(0);
    } else {
      fold_edges_.clear();
      fold_headers_.clear();
    }
  }
  if (!fold_.is_animating()) {
    for (auto& closing : closing_)
      contents_->RemoveChildViewT(closing.row.get());
    closing_.clear();
    MaybeClearPreferredHeight();
    UpdateHeight();
    UpdateFolderBox(std::nullopt);
  }

  if (focused) {
    if (Row* row = RowOf(contents_.get(), closing_, focused))
      row->RequestFocus();
  }

  if (!fold_.is_animating())
    UpdateRowHover();
  const bool has_contents = model_ && model_->loaded() &&
                            (!LiveRowsOf(contents_.get(), closing_).empty() || !folders_only_);
  view_->SetVisible(has_contents);
  if (contents_shown_ != has_contents) {
    contents_shown_ = has_contents;
    const auto weak = weak_factory_.GetWeakPtr();
    if (contents_changed_)
      contents_changed_.Run(has_contents);
    if (!weak)
      return;
  }
  if (pending_rename_)
    StartPendingRename();
}

void VerticalTabBookmarksView::Impl::UpdateRow(Row& row,
                                               const BookmarkNode& node,
                                               int depth) {
  row.SetNode(node);
  row.SetDepth(depth);
  row.SetExpanded(node.is_folder() && expansion_ && expansion_->IsExpanded(node.id()));
  row.SetCompact(compact_);
  row.SetActive(show_selection_ && active_id_ == node.id());
  row.SetHasAssociatedTab(BookmarkHasLiveTab(node));
  row.SetCanProcessEventsWithinSubtree(true);
  row.GetViewAccessibility().SetIsIgnored(false);
  if (node.is_folder()) {
    std::string icon;
    node.GetMetaInfo(kBookmarkFolderIconKey, &icon);
    row.SetFolderIcon(icon);
  } else {
    UpdateFavicon(row, node);
  }
}

void VerticalTabBookmarksView::Impl::UpdateFavicon(Row& row,
                                                   const BookmarkNode& node) {
  if (!model_ || !node.is_url())
    return;
  const gfx::Image& image = model_->GetFavicon(&node);
  const bool has = !image.IsEmpty();
  row.SetFavicon(has ? ui::ImageModel::FromImage(image) : ui::ImageModel(), has);
  if (!has && node.is_favicon_loaded())
    FetchMissingFavicon(*profile_, node.url());
}

void VerticalTabBookmarksView::Impl::UpdateRowMargins() {
  // Rows are a gap apart; the row after an open top-level folder's last child
  // also clears the folder's inset, and an open folder that ends the list
  // keeps its inset below it.
  const auto top_of = [this](const BookmarkNode* node) {
    while (node->parent() && InShownSpace(node->parent()))
      node = node->parent();
    return node;
  };
  const auto in_group = [&](const Row* row) {
    return !compact_ && top_of(&row->node()) != &row->node();
  };
  const auto rows = LiveRowsOf(contents_.get(), closing_);
  for (size_t i = 0; i < rows.size(); ++i) {
    Row* row = rows[i];
    const int bottom = i + 1 == rows.size() && in_group(row) ? kFolderTabInset : 0;
    if (i == 0) {
      row->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, bottom, 0));
      continue;
    }
    const BookmarkNode* previous = &rows[i - 1]->node();
    const bool after_group =
        in_group(rows[i - 1]) && top_of(previous) != top_of(&row->node());
    row->SetProperty(views::kMarginsKey,
                     gfx::Insets::TLBR(kSidebarRowGap + (after_group ? kFolderTabInset : 0),
                                       0, bottom, 0));
  }
}

void VerticalTabBookmarksView::Impl::UpdateHeight() {
  if (!contents_)
    return;
  const gfx::Size pref = contents_->GetPreferredSize();
  const int width = contents_->width() ? contents_->width() : pref.width();
  if (frozen_height_) {
    contents_->SetPreferredSize(gfx::Size(width, contents_->height()));
  }
  contents_->SetSize(gfx::Size(width, contents_->GetPreferredSize().height()));
  contents_->DeprecatedLayoutImmediately();
  view_->PreferredSizeChanged();
}

void VerticalTabBookmarksView::Impl::MaybeClearPreferredHeight() {
  // A folder whose card is still flying back keeps what it held folded.
  if (fold_.is_animating() || dragging_ || external_slot_ || !drag_folded_.empty() ||
      lift_.is_animating() || animator_->IsAnimating())
    return;
  frozen_height_ = false;
  if (contents_) {
    contents_->SetPreferredSize(std::nullopt);
    view_->PreferredSizeChanged();
  }
}

void VerticalTabBookmarksView::Impl::UpdateFolderBox(
    std::optional<base::TimeDelta> duration) {
  if (!contents_)
    return;
  if (drop_slot_ && !compact_)
    return;
  std::vector<gfx::Rect> groups;
  const auto rows = LiveRowsOf(contents_.get(), closing_);
  for (size_t i = 0; i < rows.size(); ++i) {
    Row* row = rows[i];
    if (!row->node().is_folder() || compact_ ||
        !(expansion_ && expansion_->IsExpanded(row->node().id())))
      continue;
    if (row->node().parent() && InShownSpace(row->node().parent()))
      continue;
    int bottom = row->bounds().bottom();
    size_t j = i + 1;
    for (; j < rows.size(); ++j) {
      const BookmarkNode* n = &rows[j]->node();
      bool inside = false;
      for (const BookmarkNode* p = n->parent(); p; p = p->parent())
        if (p == &row->node())
          inside = true;
      if (!inside)
        break;
      bottom = rows[j]->bounds().bottom();
    }
    if (j > i + 1)
      bottom += kFolderTabInset;
    groups.push_back(gfx::Rect(row->x(), row->y(), row->width(), bottom - row->y()));
  }
  std::optional<gfx::Rect> hover;
  const Row* hovered = hovered_id_ ? RowOf(contents_.get(), closing_, *hovered_id_) : nullptr;
  if (hovered && hovered->node().is_folder() && !compact_ &&
      !(expansion_ && expansion_->IsExpanded(hovered->node().id())) &&
      !(hovered->node().parent() && InShownSpace(hovered->node().parent()))) {
    hover = hovered->bounds();
  }
  contents_->SetExpandedGroups(std::move(groups), hover);
  if (external_slot_)
    return;
  if (duration)
    contents_->SetBox(hover, *duration);
  else
    contents_->SetBox(hover);
}

// Rows that move under a still pointer get no enter or exit, and a row a
// rebuild takes out and puts back never hears that the pointer left it. So
// after rows move, each takes its hover from where it comes to rest, by the
// same bounds and row gap the pointer's own events use.
void VerticalTabBookmarksView::Impl::UpdateRowHover() {
  views::Widget* widget = view_->GetWidget();
  if (dragging_ || !widget || !contents_)
    return;
  const bool here = PointerOverWindow(*widget);
  const bool over = here && view_->IsMouseHovered();
  gfx::Point pointer = display::Screen::Get()->GetCursorScreenPoint();
  views::View::ConvertPointFromScreen(contents_, &pointer);
  for (Row* row : LiveRowsOf(contents_.get(), closing_)) {
    gfx::Rect rest = animator_->IsAnimating(row) ? animator_->GetTargetBounds(row) : row->bounds();
    rest.Inset(gfx::Insets::TLBR(-kSidebarGapAbove, 0, -kSidebarGapBelow, 0));
    row->SetHovered(over && rest.Contains(pointer));
  }
  // Views still remembers the row the pointer was last over, so the row set
  // hovered here would never hear the pointer leave. Once the rows are at
  // rest, a synthesized move brings Views' own hover to the same row.
  if (here && !animator_->IsAnimating() && !fold_.is_animating())
    widget->SynthesizeMouseMoveEvent();
}

void VerticalTabBookmarksView::Impl::FocusBookmarkRow(const BookmarkNode* node,
                                                      bool request) {
  Row* row = RowOf(contents_.get(), closing_, node);
  if (!row)
    return;
  focus_anchor_ = node->id();
  for (Row* other : LiveRowsOf(contents_.get(), closing_))
    other->SetFocusBehavior(other == row ? views::View::FocusBehavior::ALWAYS
                                         : views::View::FocusBehavior::ACCESSIBLE_ONLY);
  if (request) {
    row->RequestFocus();
    row->ScrollViewToVisible();
  }
}

// A bookmark removed elsewhere (another window, sync) while it is pressed or
// dragged ends the drag, as Escape does; nothing keeps a pointer into what
// went. `removed` is null when every bookmark went.
void VerticalTabBookmarksView::Impl::ForgetRemoved(const BookmarkNode* removed) {
  const auto gone = [removed](const BookmarkNode* node) {
    return node && (removed ? node == removed || node->HasAncestor(removed)
                            : !node->is_permanent_node());
  };
  if (active_id_ && !Find(*active_id_))
    active_id_.reset();
  if (press_id_ && !Find(*press_id_))
    press_id_.reset();
  if (spring_id_ && !Find(*spring_id_)) {
    spring_.Stop();
    spring_id_.reset();
  }
  if (drag_id_ && !Find(*drag_id_)) {
    if (dragging_) {
      ClearDrag(false, true);
    } else {
      drag_id_.reset();
      drag_insertion_.reset();
      detached_id_.reset();
    }
  }
  if (gone(drop_parent_)) {
    drop_parent_ = nullptr;
    drop_index_ = 0;
  }
  if (gone(feedback_parent_)) {
    feedback_parent_ = nullptr;
    feedback_index_.reset();
  }
  if (gone(external_parent_))
    ClearExternalInsertion(false);
}

void VerticalTabBookmarksView::Impl::RefreshTabState() {
  tab_state_refresh_queued_ = false;
  // One pass over the tabs, not one per bookmark.
  const auto live = LiveNodeIds();
  for (Row* row : LiveRowsOf(contents_.get(), closing_)) {
    row->SetHasAssociatedTab(row->node().is_url() && live.contains(row->node().id()));
    row->SetActive(show_selection_ && active_id_ == row->node().id());
  }
}

void VerticalTabBookmarksView::Impl::WindowStateChanged() {
  const auto* window = AuxOrganizationWindowController::FromBrowser(&*browser_);
  const std::string space = window ? window->ActiveSpaceId() : std::string();
  if (!ScopeCurrent() || space == shown_space_)
    return;
  shown_space_ = space;
  ClearDrag(true, true);
  RequestRebuild(false);
}

void VerticalTabBookmarksView::Impl::ShowRow(int64_t id) {
  // Only a row the fold still hides needs the fold finished to be shown.
  if ((fold_.is_animating() || !closing_.empty()) &&
      (!RowOf(contents_.get(), closing_, id) || opening_.contains(id)))
    UnfoldNow(true);
  if (Row* row = RowOf(contents_.get(), closing_, id)) {
    row->SetDragHidden(false);
    row->SetDragSelected(false);
  }
}

// --- Fold --------------------------------------------------------------------

void VerticalTabBookmarksView::Impl::PresentFold(double value) {
  for (auto& fold : fold_rows_)
    fold.row->SetY(gfx::Tween::LinearIntValueBetween(value, fold.from, fold.to));
  // Rows that arrive or leave are revealed up to the moving group's edge.
  std::vector<gfx::Rect> groups;
  std::optional<gfx::Rect> hover;
  const auto rows = LiveRowsOf(contents_.get(), closing_);
  // Folders that stay open keep their groups too, following the rows.
  std::vector<int64_t> group_headers = fold_headers_;
  for (Row* row : rows) {
    const BookmarkNode& node = row->node();
    if (node.is_folder() && !compact_ && expansion_ && expansion_->IsExpanded(node.id()) &&
        !(node.parent() && InShownSpace(node.parent())) &&
        std::ranges::find(group_headers, node.id()) == group_headers.end())
      group_headers.push_back(node.id());
  }
  for (int64_t header_id : group_headers) {
    Row* header = RowOf(contents_.get(), closing_, header_id);
    if (!header)
      continue;
    // The group ends above the next row that isn't inside it.
    const BookmarkNode* head = &header->node();
    int last_bottom = header->bounds().bottom();
    int next_top = -1;
    bool after = false;
    bool any_child = false;
    for (Row* row : rows) {
      if (row == header) {
        after = true;
        continue;
      }
      if (!after)
        continue;
      bool inside = false;
      for (const BookmarkNode* p = row->node().parent(); p; p = p->parent())
        if (p == head)
          inside = true;
      if (!inside) {
        next_top = row->y();
        break;
      }
      any_child = true;
      last_bottom = std::max(last_bottom, row->bounds().bottom());
    }
    const int closed_extent = header->bounds().bottom();
    int extent_end = next_top >= 0 ? next_top - kSidebarRowGap
                                   : last_bottom + (any_child ? kFolderTabInset : 0);
    const bool closing = std::any_of(closing_.begin(), closing_.end(),
                                     [&](const ClosingRow& c) { return c.header == header_id; });
    if (closing && extent_end <= closed_extent) {
      hover = header->bounds();
      continue;
    }
    if (!head->parent() || !InShownSpace(head->parent()))
      groups.push_back(gfx::Rect(header->x(), header->y(), header->width(),
                                 extent_end - header->y()));
  }
  // Each folding group has one edge, carried from where it showed to where
  // its rows end; rows past it are cut there.
  const auto under = [](const BookmarkNode& node, int64_t header) {
    for (const BookmarkNode* p = node.parent(); p; p = p->parent())
      if (p->id() == header)
        return true;
    return false;
  };
  for (auto& [header_id, edge] : fold_edges_) {
    Row* header = RowOf(contents_.get(), closing_, header_id);
    if (!header)
      continue;
    edge.to = header->bounds().bottom();
    if (!edge.outgoing) {
      for (int64_t id : opening_)
        if (Row* row = RowOf(contents_.get(), closing_, id); row && under(row->node(), header_id))
          edge.to = std::max(edge.to, row->bounds().bottom());
    }
    edge.shown = gfx::Tween::LinearIntValueBetween(value, edge.from, edge.to);
  }
  for (auto& closing : closing_) {
    if (auto it = fold_edges_.find(closing.header); it != fold_edges_.end())
      closing.row->SetFoldEdge(it->second.shown, true);
  }
  for (int64_t id : opening_) {
    Row* row = RowOf(contents_.get(), closing_, id);
    if (!row)
      continue;
    for (const auto& [header_id, edge] : fold_edges_) {
      if (edge.outgoing || !under(row->node(), header_id))
        continue;
      row->SetFoldEdge(edge.shown, false);
      row->SetCanProcessEventsWithinSubtree(edge.shown >= row->bounds().bottom());
      break;
    }
  }
  contents_->SetExpandedGroups(std::move(groups), hover);
  if (hover)
    contents_->PlaceBox(hover);
  int bottom = 0;
  for (Row* row : rows)
    bottom = std::max(bottom, opening_.contains(row->node().id())
                                  ? row->y() + row->ShownBounds().height()
                                  : row->bounds().bottom());
  contents_->SetPreferredSize(gfx::Size(contents_->width(), bottom));
  view_->PreferredSizeChanged();
}

void VerticalTabBookmarksView::Impl::FinishFold() {
  if (retired_)
    return;
  for (auto& closing : closing_)
    contents_->RemoveChildViewT(closing.row.get());
  closing_.clear();
  for (int64_t id : opening_)
    if (Row* row = RowOf(contents_.get(), closing_, id)) {
      row->SetFoldEdge(row->bounds().bottom(), false);
      row->SetCanProcessEventsWithinSubtree(true);
    }
  opening_.clear();
  fold_rows_.clear();
  fold_edges_.clear();
  fold_headers_.clear();
  frozen_height_ = false;
  MaybeClearPreferredHeight();
  contents_->InvalidateLayout();
  UpdateFolderBox(std::nullopt);
}

void VerticalTabBookmarksView::Impl::UnfoldNow(bool layout) {
  if (fold_.is_animating())
    fold_.End();
  else
    FinishFold();
  if (layout && contents_)
    contents_->DeprecatedLayoutImmediately();
}

void VerticalTabBookmarksView::Impl::FoldDragDescendants() {
  if (!drag_id_)
    return;
  Row* header = RowOf(contents_.get(), closing_, *drag_id_);
  if (!header || !header->node().is_folder())
    return;
  const auto natural = NaturalLayout(*contents_);
  const auto header_bounds = natural.find(header);
  if (header_bounds == natural.end())
    return;
  int folded_bottom = header_bounds->second.bottom();
  for (Row* row : LiveRowsOf(contents_.get(), closing_)) {
    bool inside = false;
    for (const BookmarkNode* p = row->node().parent(); p; p = p->parent())
      inside |= p == &header->node();
    const auto it = natural.find(row);
    if (!inside || it == natural.end())
      continue;
    drag_folded_.insert(row->node().id());
    row->SetDragHidden(true);
    folded_bottom = std::max(folded_bottom, it->second.bottom());
  }
  // The rows below close up to sit one gap under the header, the group's
  // extra inset going with what it held.
  std::optional<int> next;
  for (const auto& [child, bounds] : natural) {
    const auto* row = views::AsViewClass<Row>(child);
    if (row && !drag_folded_.contains(row->node().id()) && bounds.y() >= folded_bottom)
      next = std::min(next.value_or(bounds.y()), bounds.y());
  }
  drag_fold_shift_ = next ? *next - header_bounds->second.bottom() - kSidebarRowGap
                          : folded_bottom - header_bounds->second.bottom();
  // The rows below glide up into the folded place, and the list's height
  // with them.
  const bool motion = MotionAllowed();
  for (const auto& [child, bounds] : DragLayout(std::nullopt)) {
    auto* view = const_cast<views::View*>(child);
    const auto* row = views::AsViewClass<Row>(view);
    if (motion && row && row != header && !drag_folded_.contains(row->node().id()) &&
        view->bounds() != bounds) {
      animator_->AnimateViewTo(view, bounds);
    } else {
      animator_->StopAnimatingView(view);
      view->SetBoundsRect(bounds);
    }
  }
  const auto* layout = static_cast<const views::BoxLayout*>(contents_->GetLayoutManager());
  lift_from_ = contents_->height();
  lift_to_ = std::max(0, layout->GetPreferredSize(contents_.get()).height() - drag_fold_shift_);
  if (motion && lift_from_ != lift_to_) {
    lift_.Reset(0);
    lift_.Show();
    AnimationProgressed(&lift_);
    return;
  }
  lift_.Stop();
  contents_->SetPreferredSize(gfx::Size(contents_->width(), lift_to_));
  view_->PreferredSizeChanged();
}

// Resting a dragged tab or page on a closed folder opens it, so it can go
// among what the folder holds.
void VerticalTabBookmarksView::Impl::SpringOpen(int64_t id) {
  spring_id_.reset();
  const BookmarkNode* node = Find(id);
  if (!external_slot_ || !external_into_ || !node || external_parent_ != node ||
      !expansion_ || expansion_->IsExpanded(id))
    return;
  const gfx::Point point = drag_point_;
  const auto weak = weak_factory_.GetWeakPtr();
  // Rebuilds the list, which drops what was shown; show it again in the open
  // folder, under the same pointer.
  expansion_->ToggleFolder(node);
  if (weak && ScopeCurrent())
    UpdateExternalInsertion(point);
}

// --- Drag --------------------------------------------------------------------

void VerticalTabBookmarksView::Impl::SetDragging(bool dragging) {
  if (dragging_ == dragging)
    return;
  dragging_ = dragging;
  const ui::Accelerator escape(ui::VKEY_ESCAPE, ui::EF_NONE);
  if (dragging)
    view_->AddAccelerator(escape);
  else
    view_->RemoveAccelerator(escape);
}

void VerticalTabBookmarksView::Impl::SetDragZone(DragZone zone) {
  if (std::exchange(zone_, zone) == zone)
    return;
  // Another place altogether is a level change on the trackpad. Back among
  // the rows, the place it comes to is part of that change, not an alignment
  // of its own.
  feedback_parent_ = nullptr;
  feedback_index_.reset();
  PerformHaptic(Haptic::kLevelChange);
}

void VerticalTabBookmarksView::Impl::SetProjection(bool active,
                                                   gfx::Point point,
                                                   std::u16string title,
                                                   bool detached) {
  if (projection_active_ == active && projection_point_ == point &&
      projection_title_ == title && projection_detached_ == detached)
    return;
  projection_active_ = active;
  projection_point_ = point;
  projection_title_ = std::move(title);
  projection_detached_ = detached;
  if (projection_changed_)
    projection_changed_.Run();
}

void VerticalTabBookmarksView::Impl::BookmarkRowPressed(Row& row,
                                                        const ui::MouseEvent& event) {
  if (!ScopeCurrent() || (event.flags() & ui::EF_MOUSE_BUTTON) != ui::EF_LEFT_MOUSE_BUTTON)
    return;
  if (row.node().is_url() && !BookmarkHasLiveTab(row.node()) && !event.IsCommandDown() &&
      !event.IsShiftDown() && !event.IsAltDown() && !event.IsControlDown()) {
    AuxSpeculationService::OnBookmarkPointerDown(&*browser_, row.node().url());
  }
  // A press while a card flies back puts the rows in place at once, without
  // taking this row out, so its press and drag go on.
  if (!dragging_ && !detached_id_ && (settling_ || drag_id_)) {
    drag_id_.reset();
    RestoreDragRows(false, nullptr);
  }
  ClearIndicators();
  press_id_ = row.node().id();
  press_point_ = event.location();
  views::View::ConvertPointToTarget(&row, contents_, &press_point_);
  ClearDrop();
  feedback_parent_ = nullptr;
  feedback_index_.reset();
  zone_ = DragZone::kList;
  SetProjection(false, {}, {}, false);
  HideBookmarkHoverCard();
}

bool VerticalTabBookmarksView::Impl::BookmarkRowDragged(Row& row,
                                                        const ui::MouseEvent& event) {
  if (!ScopeCurrent() || !press_id_ || *press_id_ != row.node().id() || !model_ ||
      (event.flags() & ui::EF_MOUSE_BUTTON) != ui::EF_LEFT_MOUSE_BUTTON)
    return false;
  if (!dragging_) {
    // A click that wobbles a little is still a click.
    gfx::Point point = event.location();
    views::View::ConvertPointToTarget(&row, contents_, &point);
    if (!views::View::ExceededDragThreshold(point - press_point_))
      return false;
    if (row.node().is_permanent_node())
      return false;
    if (fold_.is_animating())
      fold_.End();
    drag_id_ = row.node().id();
    detached_id_.reset();
    SetDragging(true);
    if (row.node().is_folder()) {
      frozen_height_ = true;
      FoldDragDescendants();
    }
    // Over the other rows without moving it in the list: only its layer goes
    // on top, so layout never sends the row to the list's end mid-drag.
    if (auto* layer = row.layer(); layer && layer->parent())
      layer->parent()->StackAtTop(layer);
  }
  drag_point_ = event.location();
  views::View::ConvertPointToScreen(&row, &drag_point_);
  ContinueDrag();
  return true;
}

void VerticalTabBookmarksView::Impl::ContinueDrag() {
  if (!ScopeCurrent() || !dragging_ || !drag_id_)
    return;
  const int64_t id = *drag_id_;
  const BookmarkNode* node = Find(id);
  Row* row = RowOf(contents_.get(), closing_, node);
  if (!node || !row)
    return;
  const gfx::Point screen = drag_point_;
  gfx::Point point = screen;
  views::View::ConvertPointFromScreen(contents_, &point);
  const gfx::Vector2d delta = point - press_point_;
  if (!drag_begin_) {
    // It follows the pointer within the list, never past its edges, where the
    // section would cut it off.
    const auto home = DragLayout(std::nullopt);
    const auto own = home.find(row);
    gfx::Vector2d carry(std::clamp(delta.x(), -10, 18), delta.y());
    if (own != home.end()) {
      carry.set_y(std::clamp(delta.y(), -own->second.y(),
                             std::max(0, contents_->height() - own->second.bottom())));
    }
    row->SetDragPresentation(true, carry, true);
  }
  ClearDrop();
  route_ = BookmarkDragRoute::kList;
  if (drag_begin_) {
    const auto weak = weak_factory_.GetWeakPtr();
    route_ = drag_begin_.Run(node, row->GetDragImageModel(), row->GetBoundsInScreen(), screen);
    if (!weak || !dragging_ || drag_id_ != id)
      return;
    node = Find(id);
    row = RowOf(contents_.get(), closing_, node);
    if (!node || !row)
      return;
    // Unseen, but still the row being dragged: a lost capture ends the drag.
    row->SetDragSelected(true);
    row->SetDragHidden(true);
  }
  if (route_ != BookmarkDragRoute::kList) {
    SetDragZone(route_ == BookmarkDragRoute::kPins ? DragZone::kPins : DragZone::kTabs);
    // It has left Bookmarks for Pins or Tabs: the rows under its place close up.
    PlaceDragRows(LiveRowsOf(contents_.get(), closing_).size(), true);
    SetDropSlot(std::nullopt);
    SetProjection(false, {}, {}, false);
    return;
  }
  gfx::Point in_view = screen;
  views::View::ConvertPointFromScreen(&*view_, &in_view);
  if (delta.x() > 18 && node->is_url() && in_view.x() >= view_->width()) {
    // Over the page a page opens in split view: the list keeps no place for it.
    SetDragZone(DragZone::kPage);
    PlaceDragRows(std::nullopt, true);
    SetDropSlot(std::nullopt);
    SetProjection(true, screen, Title(*node), true);
    return;
  }
  SetProjection(false, {}, {}, false);
  SetDragZone(DragZone::kList);
  UpdateDrop(point);
  if (!drop_parent_) {
    PlaceDragRows(std::nullopt, true);
    SetDropSlot(std::nullopt);
  }
}

void VerticalTabBookmarksView::Impl::UpdateDrop(const gfx::Point& point) {
  const BookmarkNode* node = drag_id_ ? Find(*drag_id_) : nullptr;
  if (!node)
    return;
  // Rows are found at the places they held when the drag began, each with the
  // gap under it, so the ones sliding aside never change the answer under a
  // still pointer.
  const auto home = DragLayout(std::nullopt);
  const auto visible = LiveRowsOf(contents_.get(), closing_);
  const int pitch = RowStep();
  Row* hit = nullptr;
  gfx::Rect bounds;
  for (Row* row : visible) {
    if (IsDescendant(&row->node(), node))
      continue;
    const auto start = home.find(row);
    if (start == home.end())
      continue;
    hit = row;
    bounds = start->second;
    if (point.y() < bounds.y() + pitch)
      break;
  }
  if (!hit)
    return;
  const auto position_of = [&visible](const BookmarkNode* target) {
    size_t i = 0;
    while (i < visible.size() && &visible[i]->node() != target)
      ++i;
    return i;
  };
  const BookmarkNode* target = &hit->node();
  // Rows step in 16px a level (VerticalBookmarkRowView), so the pointer picks
  // a level by the same steps however deep the folders go.
  const int desired_depth = std::max(0, (point.x() - 16) / 16);
  const int depth = Depth(target);
  const bool after = point.y() >= bounds.CenterPoint().y();
  if (target->is_folder()) {
    const bool open = expansion_ && expansion_->IsExpanded(target->id());
    // The middle of a closed folder's row files it inside, wherever along the
    // row the pointer is, as in the tab list.
    if (!open && drag_math::FolderZoneAt(bounds.y(), bounds.height(), point.y(), false) ==
                     drag_math::FolderZone::kInto) {
      SetDrop(target, target->children().size(), std::nullopt);
      hit->SetDropIndicator(1);
      return;
    }
    // Under an open folder's row, indented past it: at the end of what it holds.
    if (open && after && desired_depth > depth) {
      size_t end = position_of(target) + 1;
      while (end < visible.size() && IsDescendant(&visible[end]->node(), target))
        ++end;
      SetDrop(target, target->children().size(), end);
      hit->SetDropIndicator(1);
      return;
    }
  }
  const BookmarkNode* edge = target;
  const int wanted = std::min(depth, desired_depth);
  while (edge->parent() && Depth(edge) > wanted)
    edge = edge->parent();
  const BookmarkNode* parent = edge->parent();
  if (!parent)
    return;
  const auto index = parent->GetIndexOf(edge);
  if (!index)
    return;
  size_t insertion = position_of(edge);
  if (insertion == visible.size())
    return;
  if (after) {
    ++insertion;
    while (insertion < visible.size() && IsDescendant(&visible[insertion]->node(), edge))
      ++insertion;
  }
  SetDrop(parent, *index + (after ? 1 : 0), insertion);
}

void VerticalTabBookmarksView::Impl::SetDrop(const BookmarkNode* parent,
                                             size_t index,
                                             std::optional<size_t> insertion) {
  const BookmarkNode* node = drag_id_ ? Find(*drag_id_) : nullptr;
  if (!parent || !parent->is_folder() || IsDescendant(parent, node))
    return;
  drop_parent_ = parent;
  drop_index_ = index;
  // The place counted as if the row had already left its own, solely to tell
  // one place from the next.
  size_t normalized = index;
  if (node && node->parent() == parent) {
    const auto old = parent->GetIndexOf(node);
    if (old && normalized > *old)
      --normalized;
  }
  // Once a first place is set, each new one is felt on the trackpad: into or
  // out of a folder as a level change, the next place among the same rows as
  // an alignment.
  if (feedback_index_ && (feedback_parent_ != parent || *feedback_index_ != normalized))
    PerformHaptic(feedback_parent_ != parent ? Haptic::kLevelChange : Haptic::kAlignment);
  feedback_parent_ = parent;
  feedback_index_ = normalized;
  if (insertion) {
    SetDropSlot(PlaceDragRows(*insertion, true));
  } else {
    // Into a closed folder: the rows stay as they were, and the folder is lit.
    PlaceDragRows(std::nullopt, true);
    SetDropSlot(std::nullopt);
  }
}

void VerticalTabBookmarksView::Impl::ClearDrop() {
  drop_parent_ = nullptr;
  drop_index_ = 0;
  ClearIndicators();
}

void VerticalTabBookmarksView::Impl::ClearIndicators() {
  for (Row* row : LiveRowsOf(contents_.get(), closing_))
    row->SetDropIndicator(0);
}

// The place a dragged row would take shows as a soft slot behind the rows
// (the folder box's surface); none puts the box back under the pointer.
void VerticalTabBookmarksView::Impl::SetDropSlot(std::optional<gfx::Rect> slot) {
  if (drop_slot_ == slot)
    return;
  const bool first = !drop_slot_;
  drop_slot_ = slot;
  if (!slot || compact_) {
    UpdateFolderBox(base::Milliseconds(150));
    return;
  }
  if (first || !animator_->IsAnimating())
    contents_->PlaceBox(slot, AuxFolderBox::Use::kSlot);
  else
    contents_->SetBox(slot, base::Milliseconds(150), AuxFolderBox::Use::kSlot);
}

std::map<const views::View*, gfx::Rect> VerticalTabBookmarksView::Impl::DragLayout(
    std::optional<size_t> insertion,
    gfx::Rect* slot) const {
  auto layout = NaturalLayout(*contents_);
  const Row* dragged = drag_id_ ? RowOf(contents_.get(), closing_, *drag_id_) : nullptr;
  const auto own = dragged ? layout.find(dragged) : layout.end();
  if (own == layout.end())
    return layout;
  // A lifted folder shows closed: the rows it holds tuck under it with no
  // height and the rows below close up.
  const int edge = own->second.bottom();
  for (auto& [child, bounds] : layout) {
    const auto* row = views::AsViewClass<Row>(child);
    if (!row || row == dragged)
      continue;
    if (drag_folded_.contains(row->node().id()))
      bounds = gfx::Rect(bounds.x(), edge, bounds.width(), 0);
    else if (bounds.y() >= edge)
      bounds.Offset(0, -drag_fold_shift_);
  }
  if (!insertion)
    return layout;
  // The rows in the order they would take with the dragged row at
  // `insertion`, by the same group insets as UpdateRowMargins: a row can
  // change depth without changing its place.
  const auto rows = LiveRowsOf(contents_.get(), closing_);
  std::vector<const Row*> remaining;
  const Row* first = nullptr;
  size_t before = 0;
  for (size_t i = 0; i < rows.size(); ++i) {
    const Row* row = rows[i];
    if (drag_folded_.contains(row->node().id()) || !layout.contains(row))
      continue;
    if (!first)
      first = row;
    if (row == dragged)
      continue;
    if (i < *insertion)
      ++before;
    remaining.push_back(row);
  }
  if (!first)
    return layout;
  before = std::min(before, remaining.size());
  const bool held_child =
      !compact_ && drop_parent_ && RowOf(contents_.get(), closing_, drop_parent_.get());
  int y = layout.at(first).y();
  bool nested = false;
  size_t next = 0;
  for (size_t at = 0; at <= remaining.size(); ++at) {
    const bool held = at == before;
    const Row* row = held ? dragged : remaining[next++];
    const bool child = held ? held_child : !compact_ && Depth(&row->node()) > 0;
    if (nested && !child)
      y += kFolderTabInset;
    nested = child;
    gfx::Rect target = layout.at(row);
    target.set_y(y);
    y = target.bottom() + kSidebarRowGap;
    if (!held)
      layout[row] = target;
    else if (slot)
      *slot = target;
  }
  return layout;
}

gfx::Rect VerticalTabBookmarksView::Impl::PlaceDragRows(std::optional<size_t> insertion,
                                                        bool animate) {
  const bool motion = animate && MotionAllowed();
  drag_insertion_ = insertion;
  gfx::Rect slot;
  for (const auto& [child, bounds] : DragLayout(insertion, &slot)) {
    auto* view = const_cast<views::View*>(child);
    const auto* row = views::AsViewClass<Row>(view);
    if (!row || (drag_id_ && row->node().id() == *drag_id_) ||
        drag_folded_.contains(row->node().id()))
      continue;
    const gfx::Rect target =
        animator_->IsAnimating(view) ? animator_->GetTargetBounds(view) : view->bounds();
    if (bounds == target)
      continue;
    if (motion) {
      animator_->AnimateViewTo(view, bounds);
    } else {
      animator_->StopAnimatingView(view);
      view->SetBoundsRect(bounds);
    }
  }
  contents_->SchedulePaint();
  return slot;
}

void VerticalTabBookmarksView::Impl::ResetNonDraggedBounds() {
  animator_->Cancel();
  if (contents_)
    contents_->InvalidateLayout();
}

void VerticalTabBookmarksView::Impl::RestoreDragRows(bool animate,
                                                     const BookmarkNode* except) {
  for (Row* row : LiveRowsOf(contents_.get(), closing_)) {
    row->SetDragPresentation(false, {}, true);
    row->SetDropIndicator(0);
    if (except && &row->node() == except)
      continue;
    row->SetDragHidden(false);
    row->SetDragSelected(false);
  }
  settling_ = false;
  drag_insertion_.reset();
  SetDropSlot(std::nullopt);
  if (!contents_)
    return;
  if (!drag_folded_.empty()) {
    // A folder that folded what it held as it lifted unfolds it now.
    if (animate) {
      Rebuild(true);
      return;
    }
    drag_folded_.clear();
  }
  if (animate && MotionAllowed()) {
    // The rows glide back to their own places.
    for (const auto& [child, bounds] : NaturalLayout(*contents_)) {
      auto* view = const_cast<views::View*>(child);
      const gfx::Rect target =
          animator_->IsAnimating(view) ? animator_->GetTargetBounds(view) : view->bounds();
      if (views::AsViewClass<Row>(view) && target != bounds)
        animator_->AnimateViewTo(view, bounds);
    }
    MaybeClearPreferredHeight();
    return;
  }
  ResetNonDraggedBounds();
  MaybeClearPreferredHeight();
  contents_->DeprecatedLayoutImmediately();
}

void VerticalTabBookmarksView::Impl::StopDrag() {
  lift_.Stop();
  spring_.Stop();
  spring_id_.reset();
  SetDragging(false);
  press_id_.reset();
  ClearDrop();
  feedback_parent_ = nullptr;
  feedback_index_.reset();
  zone_ = DragZone::kList;
  SetProjection(false, {}, {}, false);
  frozen_height_ = false;
}

void VerticalTabBookmarksView::Impl::PutBack(int64_t id, const gfx::Rect& origin) {
  const bool flies = drag_land_ && RowOf(contents_.get(), closing_, id);
  // The rows go back to their places; the row's own stays open for the card.
  PlaceDragRows(std::nullopt, flies);
  SetDropSlot(std::nullopt);
  if (!flies) {
    drag_id_.reset();
    RestoreDragRows(false, nullptr);
    return;
  }
  settling_ = true;
  drag_land_.Run(origin, false,
                 base::BindOnce(
                     [](base::WeakPtr<Impl> impl, int64_t id) {
                       if (!impl)
                         return;
                       if (impl->drag_id_ == id && !impl->dragging_) {
                         impl->drag_id_.reset();
                         impl->RestoreDragRows(true, nullptr);
                       }
                       impl->ShowRow(id);
                     },
                     weak_factory_.GetWeakPtr(), id));
}

void VerticalTabBookmarksView::Impl::ClearDrag(bool land, bool notify) {
  const bool was_dragging = dragging_;
  const std::optional<int64_t> id = drag_id_;
  StopDrag();
  const Row* row = id ? RowOf(contents_.get(), closing_, *id) : nullptr;
  const auto weak = weak_factory_.GetWeakPtr();
  if (land && was_dragging && row) {
    PutBack(*id, row->GetBoundsInScreen());
  } else {
    drag_id_.reset();
    detached_id_.reset();
    RestoreDragRows(false, nullptr);
  }
  if (weak && notify && drag_finished_)
    drag_finished_.Run();
}

bool VerticalTabBookmarksView::Impl::BookmarkRowReleased(Row& row,
                                                         const ui::MouseEvent& event) {
  if (!ScopeCurrent() || !press_id_ || *press_id_ != row.node().id())
    return false;
  const int64_t id = *press_id_;
  const BookmarkNode* node = Find(id);
  if (!dragging_ || !model_ || !node || !node->parent()) {
    if (dragging_) {
      ClearDrag(false, true);
      return false;
    }
    StopDrag();
    if (drag_finished_)
      drag_finished_.Run();
    return false;
  }
  gfx::Point screen = event.location();
  views::View::ConvertPointToScreen(&row, &screen);
  drag_point_ = screen;
  const bool projection_detached = projection_active_ && projection_detached_;
  const DragZone zone = zone_;
  const std::optional<int64_t> drop_id =
      drop_parent_ ? std::make_optional(drop_parent_->id()) : std::nullopt;
  const size_t index = drop_index_;
  const std::optional<gfx::Rect> slot = drop_slot_;
  const gfx::Rect origin = row.GetBoundsInScreen();
  StopDrag();
  const auto weak = weak_factory_.GetWeakPtr();
  route_ = BookmarkDragRoute::kList;
  if (drag_begin_) {
    route_ = drag_begin_.Run(node, row.GetDragImageModel(), origin, screen);
    if (!weak)
      return true;
  }
  node = Find(id);
  if (!node)
    return true;
  if ((zone == DragZone::kPins || route_ == BookmarkDragRoute::kPins) && drag_detached_) {
    // It stays out of the list while it becomes a pin; SettleDetachedDrag
    // brings the rows to rest once that has ended, either way.
    detached_id_ = id;
    drag_detached_.Run(node);
    if (weak && drag_finished_)
      drag_finished_.Run();
    return true;
  }
  if (route_ == BookmarkDragRoute::kTabs && tabs_drop_ && tabs_drop_.Run(*node, screen)) {
    // The rows stay closed over its place while the move to Tabs commits,
    // which removes the bookmark and calls SettleDetachedDrag.
    if (!weak)
      return true;
    detached_id_ = id;
    if (drag_finished_)
      drag_finished_.Run();
    return true;
  }
  if (!weak)
    return true;
  node = Find(id);
  if (!node)
    return true;
  gfx::Point point = screen;
  views::View::ConvertPointFromScreen(contents_, &point);
  gfx::Point in_view = screen;
  views::View::ConvertPointFromScreen(&*view_, &in_view);
  if ((projection_detached ||
       (point.x() > press_point_.x() + 18 && in_view.x() > view_->width() + 18)) &&
      node->is_url()) {
    // Dropped on the page: it opens in a split beside the current page. The
    // bookmark stays; Delete is in its menu.
    PutBack(id, origin);
    if (weak && drag_finished_)
      drag_finished_.Run();
    if (!weak)
      return true;
    node = Find(id);
    if (!node)
      return true;
    if (OpenEnabled(node, kUrlSplit)) {
      std::vector<raw_ptr<const BookmarkNode, VectorExperimental>> nodes = {node};
      bookmarks::OpenAllIfAllowed(&*browser_, nodes, WindowOpenDisposition::kNewBackgroundTab,
                                  bookmarks::OpenAllBookmarksContext::kInSplit);
    } else {
      ActivateBookmark(*node, ui::MouseEvent(ui::EventType::kMousePressed, gfx::Point(),
                                             gfx::Point(), base::TimeTicks::Now(),
                                             ui::EF_LEFT_MOUSE_BUTTON,
                                             ui::EF_LEFT_MOUSE_BUTTON));
    }
    return true;
  }
  const BookmarkNode* drop = drop_id ? Find(*drop_id) : nullptr;
  if (drop && drop != node && !IsDescendant(drop, node)) {
    const auto old = node->parent()->GetIndexOf(node);
    const size_t target = std::min(index, drop->children().size());
    if (old && (node->parent() != drop || (target != *old && target != *old + 1))) {
      // The card settles into the place the rows opened (or onto the closed
      // folder that takes it), where the row now is.
      const Row* folder = RowOf(contents_.get(), closing_, drop);
      gfx::Rect land_at = origin;
      if (slot) {
        land_at = *slot;
        views::View::ConvertRectToScreen(contents_, &land_at);
      } else if (folder) {
        land_at = folder->GetBoundsInScreen();
      }
      drag_id_.reset();
      RestoreDragRows(false, nullptr);
      if (drag_land_)
        drag_land_.Run(land_at, true, base::OnceClosure());
      if (weak && drag_finished_)
        drag_finished_.Run();
      if (!weak || !model_)
        return true;
      node = Find(id);
      drop = Find(*drop_id);
      if (node && drop && !IsDescendant(drop, node))
        model_->Move(node, drop, std::min(target, drop->children().size()));
      return true;
    }
  }
  // Nowhere new to land, including its own place: it flies back.
  PutBack(id, origin);
  if (weak && drag_finished_)
    drag_finished_.Run();
  return true;
}

void VerticalTabBookmarksView::Impl::BookmarkRowCaptureLost(Row& row) {
  if (!press_id_ || *press_id_ != row.node().id())
    return;
  const int64_t id = *press_id_;
  const bool detached = dragging_ && row.node().is_url() && zone_ == DragZone::kPins &&
                        drag_detached_;
  const auto weak = weak_factory_.GetWeakPtr();
  ClearDrag(true, false);
  if (!weak)
    return;
  if (detached) {
    if (const BookmarkNode* node = Find(id))
      drag_detached_.Run(node);
  }
  if (weak && drag_finished_)
    drag_finished_.Run();
}

bool VerticalTabBookmarksView::Impl::BookmarkIsDragging(
    const BookmarkNode& node) const {
  return dragging_ && drag_id_ == node.id();
}

// --- External insertion ------------------------------------------------------

void VerticalTabBookmarksView::Impl::UpdateExternalInsertion(const gfx::Point& screen) {
  if (!ScopeCurrent() || !model_ || !model_->loaded() || !contents_ || !view_->GetVisible() ||
      !view_->GetBoundsInScreen().Contains(screen)) {
    ClearExternalInsertion(true);
    return;
  }
  // Coming in from elsewhere is the caller's to feel; see below.
  const bool admitted = external_slot_.has_value();
  if (!admitted && fold_.is_animating())
    fold_.End();
  drag_point_ = screen;
  gfx::Point p = screen;
  views::View::ConvertPointFromScreen(contents_, &p);
  // Rows are hit where they belong, not where the gap shows them.
  const auto natural = NaturalLayout(*contents_);
  const auto at = [&](const Row* row) {
    const auto it = natural.find(row);
    return it != natural.end() ? it->second : row->bounds();
  };
  const auto rows = LiveRowsOf(contents_.get(), closing_);
  const auto below = [](const gfx::Rect& row) {
    return gfx::Rect(row.x(), row.bottom() + kSidebarRowGap, row.width(), row.height());
  };
  // Each row answers for the gap under it too. The middle of a folder's row
  // files it inside and its edges place it before or after the folder (an
  // open folder has no after: the place under its row is its first); any
  // other row takes it before itself above its middle.
  const int pitch = RowStep();
  size_t insertion = rows.size();
  const BookmarkNode* folder = nullptr;
  for (size_t i = 0; i < rows.size(); ++i) {
    const gfx::Rect rect = at(rows[i]);
    const BookmarkNode& node = rows[i]->node();
    if (node.is_folder() && p.y() >= rect.y() && p.y() < rect.y() + pitch) {
      const bool expanded = expansion_ && expansion_->IsExpanded(node.id());
      const auto zone = drag_math::FolderZoneAt(rect.y(), rect.height(), p.y(), expanded);
      insertion = zone == drag_math::FolderZone::kBefore ? i : i + 1;
      if (zone == drag_math::FolderZone::kInto)
        folder = &node;
      break;
    }
    if (p.y() < rect.CenterPoint().y()) {
      insertion = i;
      break;
    }
  }
  const bool into_closed =
      folder && !(expansion_ && expansion_->IsExpanded(folder->id()));
  const BookmarkNode* parent = nullptr;
  size_t index = 0;
  gfx::Rect slot;
  if (folder) {
    // An open folder takes it at its top, where its rows open a place; a
    // closed one at its end.
    parent = folder;
    index = into_closed ? folder->children().size() : 0;
    const gfx::Rect row = at(rows[insertion - 1]);
    slot = into_closed ? row : below(row);
  } else if (insertion < rows.size()) {
    const BookmarkNode& next = rows[insertion]->node();
    parent = next.parent();
    if (parent)
      index = parent->GetIndexOf(&next).value_or(parent->children().size());
    slot = at(rows[insertion]);
  } else if (!rows.empty()) {
    // Under the last row: after it, inside its group if it has one.
    const BookmarkNode& last = rows.back()->node();
    parent = last.parent();
    if (parent)
      index = parent->GetIndexOf(&last).value_or(parent->children().size()) + 1;
    slot = below(at(rows.back()));
  } else {
    parent = DefaultExternalParent();
    index = parent ? parent->children().size() : 0;
    slot = gfx::Rect(frame_metrics::Gutter(), kTopInset,
                     std::max(0, contents_->width() - 2 * frame_metrics::Gutter()),
                     frame_metrics::RowHeight());
  }
  if (!parent || !parent->is_folder()) {
    ClearExternalInsertion(true);
    return;
  }
  index = std::min(index, parent->children().size());
  // Each new place a tab or pin carried here would land is felt on the
  // trackpad: into or out of a folder as a level change, the next place among
  // the same rows as an alignment.
  if (admitted && (external_parent_ != parent || external_index_ != index))
    PerformHaptic(external_parent_ != parent ? Haptic::kLevelChange : Haptic::kAlignment);
  // Resting on a closed folder opens it, so the row can go among what it holds.
  if (!into_closed) {
    spring_.Stop();
    spring_id_.reset();
  } else if (spring_id_ != folder->id()) {
    spring_id_ = folder->id();
    spring_.Start(FROM_HERE, kSpringOpenDelay,
                  base::BindOnce(&Impl::SpringOpen, weak_factory_.GetWeakPtr(), folder->id()));
  }
  // A place past the last row needs room, or it falls on what's below. An
  // empty list has the room its hint held.
  ReserveExternalRoom(!into_closed && !rows.empty() && insertion >= rows.size());
  ShowExternalInsertion(parent, index, folder != nullptr, slot);
}

void VerticalTabBookmarksView::Impl::ShowExternalInsertion(const BookmarkNode* parent,
                                                           size_t index,
                                                           bool into,
                                                           const gfx::Rect& slot) {
  external_parent_ = parent;
  external_index_ = index;
  external_into_ = into;
  // The empty list's hint is put away while a dragged tab shows where it lands.
  if (empty_ && !empty_->children().empty())
    empty_->children().front()->SetVisible(false);
  for (Row* row : LiveRowsOf(contents_.get(), closing_))
    row->SetDropIndicator(into && &row->node() == parent ? 1 : 0);
  gfx::Rect screen_slot = slot;
  views::View::ConvertRectToScreen(contents_, &screen_slot);
  external_slot_ = screen_slot;
  // A closed folder takes the bookmark into itself: no gap opens for it.
  const bool gap = !into || (expansion_ && expansion_->IsExpanded(parent->id()));
  if (gap) {
    external_gap_top_ = slot.y();
    if (compact_)
      contents_->SetBox(std::nullopt);
    else
      contents_->SetBox(slot, base::Milliseconds(150), AuxFolderBox::Use::kSlot);
  } else {
    external_gap_top_.reset();
    contents_->SetBox(std::nullopt);
  }
  ReserveExternalGap(true);
}

void VerticalTabBookmarksView::Impl::ReserveExternalRoom(bool reserve) {
  if (external_room_ == reserve || !contents_)
    return;
  external_room_ = reserve;
  gfx::Size size = contents_->GetPreferredSize();
  size.Enlarge(0, reserve ? RowStep() : -RowStep());
  contents_->SetPreferredSize(size);
  view_->PreferredSizeChanged();
}

void VerticalTabBookmarksView::Impl::ReserveExternalGap(bool animate) {
  const bool motion = animate && MotionAllowed();
  const auto natural = NaturalLayout(*contents_);
  // A gap that closes hands each frame's rows to the folder groups.
  gap_closing_ = motion && !external_gap_top_;
  if (!external_gap_top_)
    UpdateFolderBox(std::nullopt);
  const int step = RowStep();
  for (Row* row : LiveRowsOf(contents_.get(), closing_)) {
    const auto it = natural.find(row);
    if (it == natural.end())
      continue;
    gfx::Rect home = it->second;
    if (external_gap_top_ && home.y() >= *external_gap_top_)
      home.Offset(0, step);
    const gfx::Rect target =
        animator_->IsAnimating(row) ? animator_->GetTargetBounds(row) : row->bounds();
    if (home == target)
      continue;
    if (motion) {
      animator_->AnimateViewTo(row, home);
    } else {
      animator_->StopAnimatingView(row);
      row->SetBoundsRect(home);
    }
  }
}

void VerticalTabBookmarksView::Impl::ClearExternalInsertion(bool animate) {
  spring_.Stop();
  spring_id_.reset();
  if (!external_slot_)
    return;
  external_slot_.reset();
  external_into_ = false;
  external_parent_ = nullptr;
  external_index_ = 0;
  external_gap_top_.reset();
  if (empty_ && !empty_->children().empty())
    empty_->children().front()->SetVisible(true);
  ReserveExternalRoom(false);
  for (Row* row : LiveRowsOf(contents_.get(), closing_))
    row->SetDropIndicator(0);
  if (animate) {
    ReserveExternalGap(true);
    return;
  }
  animator_->Cancel();
  gap_closing_ = false;
  UpdateFolderBox(std::nullopt);
  MaybeClearPreferredHeight();
  contents_->InvalidateLayout();
  contents_->DeprecatedLayoutImmediately();
}

const BookmarkNode* VerticalTabBookmarksView::Impl::CommitExternalBookmark(
    const GURL& url,
    std::u16string title) {
  // A missing or stale destination appends to the Space's own bookmarks.
  const BookmarkNode* parent = external_slot_ ? external_parent_.get() : nullptr;
  const bool explicit_destination = parent && parent->is_folder();
  size_t index = external_index_;
  ClearExternalInsertion(false);
  if (!ScopeCurrent() || !model_ || !model_->loaded() || !url.is_valid())
    return nullptr;
  if (!explicit_destination)
    parent = DefaultExternalParent();
  if (!parent || !parent->is_folder())
    return nullptr;
  index = explicit_destination ? std::min(index, parent->children().size())
                               : parent->children().size();
  if (title.empty())
    title = base::UTF8ToUTF16(url.has_host() ? url.host() : url.spec());
  const auto alive = weak_factory_.GetWeakPtr();
  // The page may already be a bookmark of this Space with no tab open. That
  // bookmark goes where this one was dropped and takes the tab, so the page is
  // never in Bookmarks twice.
  const BookmarkNode* node = nullptr;
  for (const BookmarkNode* known : model_->GetNodesByURL(url)) {
    if (Editable(known, false) && InShownSpace(known) && !LiveIndex(*known)) {
      node = known;
      break;
    }
  }
  if (node)
    model_->Move(node, parent, index);
  else
    node = model_->AddURL(parent, index, title, url);
  if (!alive || !node)
    return nullptr;
  // Observers may run anything; the node is found again afterwards.
  const int64_t id = node->id();
  const base::Uuid uuid = node->uuid();
  QueueNavigation(*node);
  if (activated_)
    activated_.Run();
  if (!alive || !ScopeCurrent())
    return nullptr;
  const BookmarkNode* current = Find(id);
  return current && current->uuid() == uuid ? current : nullptr;
}

void VerticalTabBookmarksView::Impl::MoveTabFolder(
    const std::string& folder,
    const std::string& space,
    int64_t destination,
    size_t index,
    organization::OrganizationService& service,
    organization::Context context,
    organization::OrganizationService::Reply reply) {
  // It goes only where it was dropped: the same folder, still shown, in the
  // Space the window still shows.
  const BookmarkNode* parent = Find(destination);
  const auto* window = AuxOrganizationWindowController::FromBrowser(&*browser_);
  const std::string active = window ? window->ActiveSpaceId() : std::string();
  const auto roots = SpaceRoots();
  if (!parent || !parent->is_folder() || active != space ||
      !(InShownSpace(parent) || std::ranges::contains(roots, parent))) {
    std::move(reply).Run({organization::Error::kOwnerLost});
    return;
  }
  const auto source = service.snapshot().entries.find(folder);
  if (source == service.snapshot().entries.end() || source->second.space_id != space) {
    std::move(reply).Run({organization::Error::kInvalid});
    return;
  }
  // The profile's owner carries the move across both stores.
  auto* owner =
      organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_);
  if (!owner || owner->model() != &service) {
    std::move(reply).Run({organization::Error::kOwnerLost});
    return;
  }
  owner->MoveTabFolderToBookmarks(std::move(context), folder,
                                  parent->uuid().AsLowercaseString(), index, std::move(reply));
}

// A single tab dragged over the list is carried by its own card; a folder row
// under it is lit and takes it at its end, anywhere else it goes at the end of
// the Space's bookmarks. The tab itself never leaves its strip.
TabDragContext* VerticalTabBookmarksView::Impl::UpdateNativeTabDrop(
    TabDragTarget::DragController& controller,
    const gfx::Point& screen) {
  if (!ScopeCurrent())
    return nullptr;
  native_drop_active_ = false;
  native_drop_url_ = GURL();
  native_drop_title_.clear();
  native_drop_folder_.reset();
  native_drop_folder_uuid_ = base::Uuid();
  native_drop_index_ = 0;
  ClearIndicators();
  const auto& data = controller.GetSessionData();
  const auto count = std::ranges::count_if(
      data.tab_drag_data_, [](const auto& entry) { return !entry.is_group_header; });
  content::WebContents* contents = nullptr;
  if (count == 1 && data.source_view_index_ < data.tab_drag_data_.size())
    contents = data.tab_drag_data_[data.source_view_index_].contents.get();
  if (contents) {
    native_drop_title_ = contents->GetTitle();
    GURL url = contents->GetVisibleURL();
    if (!url.is_valid())
      url = contents->GetLastCommittedURL();
    if (native_drop_title_.empty() && url.is_valid())
      native_drop_title_ = base::UTF8ToUTF16(url.has_host() ? url.host() : url.spec());
    if (view_->GetVisible() && view_->GetBoundsInScreen().Contains(screen) && model_ &&
        model_->loaded() && url.is_valid()) {
      native_drop_active_ = true;
      native_drop_url_ = std::move(url);
    }
  }
  const auto alive = weak_factory_.GetWeakPtr();
  SetProjection(native_drop_active_ && !native_drop_title_.empty(),
                native_drop_active_ ? screen : gfx::Point(),
                native_drop_active_ ? native_drop_title_ : std::u16string(), false);
  if (!alive || !ScopeCurrent())
    return nullptr;
  if (native_drop_active_) {
    gfx::Point local = screen;
    views::View::ConvertPointFromScreen(contents_, &local);
    for (Row* row : LiveRowsOf(contents_.get(), closing_)) {
      const BookmarkNode& node = row->node();
      if (!node.is_folder() || !row->bounds().Contains(local))
        continue;
      native_drop_folder_ = node.id();
      native_drop_folder_uuid_ = node.uuid();
      native_drop_index_ = node.children().size();
      row->SetDropIndicator(1);
      break;
    }
  }
  return const_cast<TabDragContext*>(controller.GetAttachedContext());
}

void VerticalTabBookmarksView::Impl::ClearNativeTabDrop() {
  if (retired_)
    return;
  native_drop_active_ = false;
  native_drop_url_ = GURL();
  native_drop_title_.clear();
  native_drop_folder_.reset();
  native_drop_folder_uuid_ = base::Uuid();
  native_drop_index_ = 0;
  ClearIndicators();
  SetProjection(false, {}, {}, false);
}

void VerticalTabBookmarksView::Impl::CommitNativeTabDrop() {
  if (!ScopeCurrent())
    return;
  const bool active = native_drop_active_;
  const GURL url = native_drop_url_;
  std::u16string title = native_drop_title_;
  const auto folder_id = native_drop_folder_;
  const auto folder_uuid = native_drop_folder_uuid_;
  const size_t folder_index = native_drop_index_;
  const auto alive = weak_factory_.GetWeakPtr();
  ClearNativeTabDrop();
  if (!alive || !ScopeCurrent() || !active || !url.is_valid() || !model_ || !model_->loaded())
    return;
  const BookmarkNode* parent = folder_id ? Find(*folder_id) : nullptr;
  const bool explicit_parent = parent && parent->uuid() == folder_uuid && parent->is_folder();
  if (!explicit_parent)
    parent = DefaultExternalParent();
  if (!parent || !parent->is_folder())
    return;
  const size_t index = explicit_parent ? std::min(folder_index, parent->children().size())
                                       : parent->children().size();
  if (title.empty())
    title = base::UTF8ToUTF16(url.has_host() ? url.host() : url.spec());
  const BookmarkNode* node = model_->AddURL(parent, index, title, url);
  if (!alive || !ScopeCurrent() || !node)
    return;
  QueueNavigation(*node);
  if (activated_)
    activated_.Run();
}

// --- Rows --------------------------------------------------------------------

bool VerticalTabBookmarksView::Impl::BookmarkRowContext(
    Row& row,
    const gfx::Point& screen,
    ui::mojom::MenuSourceType source) {
  if (!view_->GetWidget() || !ScopeCurrent())
    return false;
  HideBookmarkHoverCard();
  const BookmarkNode& node = row.node();
  if (node.is_permanent_node())
    return true;
  // A bookmark with a tab open here shows the tab's own menu.
  if (node.is_url()) {
    if (const auto index = LiveIndex(node)) {
      tab_menu_ = std::make_unique<TabContextMenuController>(
          tabs_->GetTabAtIndex(*index)->GetHandle(), this);
      auto model = std::make_unique<TabMenuModel>(
          tab_menu_.get(), TabMenuModelDelegate::From(&*browser_), tabs_, *index);
      TabMenuModel* raw = model.get();
      tab_menu_->LoadModel(std::move(model), raw);
      tab_menu_->RunMenuAt(screen, source, view_->GetWidget());
      return true;
    }
  }
  if (menu_ && menu_->IsRunning())
    menu_->Cancel();
  menu_model_.Clear();
  menu_node_ = node.id();
  menu_command_.reset();
  if (node.is_folder()) {
    menu_model_.AddItem(kFolderNew, l10n_util::GetStringUTF16(IDS_AUX_NEW_MENU_FOLDER));
    menu_model_.AddItem(kFolderRename, l10n_util::GetStringUTF16(IDS_AUX_RENAME));
    menu_model_.AddItem(kFolderIcon, l10n_util::GetStringUTF16(IDS_AUX_SPACE_CHANGE_ICON));
    menu_model_.AddItem(kFolderDelete, l10n_util::GetStringUTF16(IDS_AUX_DELETE));
    menu_model_.AddSeparator(ui::NORMAL_SEPARATOR);
    menu_model_.AddItem(kFolderManage, l10n_util::GetStringUTF16(IDS_AUX_MANAGE_BOOKMARKS));
  } else {
    menu_model_.AddItem(kUrlNewFolder, l10n_util::GetStringUTF16(IDS_AUX_NEW_MENU_FOLDER));
    menu_model_.AddItem(kUrlEdit, l10n_util::GetStringUTF16(IDS_AUX_EDIT));
    menu_model_.AddItem(kUrlDelete, l10n_util::GetStringUTF16(IDS_AUX_DELETE));
    menu_model_.AddSeparator(ui::NORMAL_SEPARATOR);
    menu_model_.AddItem(kUrlIncognito, l10n_util::GetStringUTF16(IDS_AUX_OPEN_IN_INCOGNITO));
    menu_model_.AddItem(kUrlTabGroup,
                        l10n_util::GetStringUTF16(IDS_AUX_OPEN_IN_NEW_TAB_GROUP));
    menu_model_.AddItem(kUrlNewTab, l10n_util::GetStringUTF16(IDS_AUX_OPEN_IN_NEW_TAB));
    menu_model_.AddItem(kUrlNewWindow,
                        l10n_util::GetStringUTF16(IDS_AUX_OPEN_IN_NEW_WINDOW));
    menu_model_.AddItem(kUrlSplit, l10n_util::GetStringUTF16(IDS_AUX_OPEN_IN_SPLIT_VIEW));
  }
  const uint64_t token = ++menu_token_;
  menu_ = std::make_unique<ActionMenu>(
      &menu_model_,
      base::BindRepeating(&Impl::CloseMenu, weak_factory_.GetWeakPtr(), true, token));
  menu_->Run(view_->GetWidget(), gfx::Rect(screen, gfx::Size()), source);
  return true;
}

void VerticalTabBookmarksView::Impl::CloseMenu(bool run, uint64_t token) {
  // The menu is still unwinding: act once it has gone, never from inside it.
  if (token != menu_token_)
    return;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&Impl::RunMenuAction, weak_factory_.GetWeakPtr(), run, token));
}

void VerticalTabBookmarksView::Impl::RunMenuAction(bool run, uint64_t token) {
  static constexpr auto contexts = std::to_array<bookmarks::OpenAllBookmarksContext>({
      bookmarks::OpenAllBookmarksContext::kNone,
      bookmarks::OpenAllBookmarksContext::kInGroup,
      bookmarks::OpenAllBookmarksContext::kNone,
      bookmarks::OpenAllBookmarksContext::kNone,
      bookmarks::OpenAllBookmarksContext::kInSplit,
  });
  // A split pairs the new tab with the active one, so the split entry must open
  // it in the background: a foreground tab would become the active tab and be
  // paired with itself.
  static constexpr auto dispositions = std::to_array<WindowOpenDisposition>({
      WindowOpenDisposition::kOffTheRecord,
      WindowOpenDisposition::kNewBackgroundTab,
      WindowOpenDisposition::kNewBackgroundTab,
      WindowOpenDisposition::kNewWindow,
      WindowOpenDisposition::kNewBackgroundTab,
  });
  if (token != menu_token_)
    return;
  menu_.reset();
  const std::optional<int> command = menu_command_;
  const std::optional<int64_t> id = menu_node_;
  menu_command_.reset();
  menu_node_.reset();
  ++menu_token_;
  if (!run || !command || !id || !ScopeCurrent())
    return;
  if (*command == kFolderManage) {
    // The bookmark manager opens in the current tab, whether or not the
    // folder is still there.
    NavigateParams params(&*browser_, GURL("chrome://bookmarks/"), ui::PAGE_TRANSITION_LINK);
    params.disposition = WindowOpenDisposition::kCurrentTab;
    Navigate(&params);
    return;
  }
  if (!model_ || !model_->loaded())
    return;
  const BookmarkNode* node = Find(*id);
  if (!node)
    return;
  switch (*command) {
    case kFolderNew:
    case kUrlNewFolder: {
      // A new folder inside the folder, or beside the bookmark, named at once.
      const bool in_folder = *command == kFolderNew;
      const BookmarkNode* parent = in_folder ? node : node->parent();
      if (!parent)
        return;
      const size_t index =
          in_folder ? parent->children().size()
                    : parent->GetIndexOf(node).value_or(parent->children().size()) + 1;
      const BookmarkNode* folder =
          model_->AddFolder(parent, index, l10n_util::GetStringUTF16(IDS_AUX_NEW_FOLDER));
      if (!folder)
        return;
      if (in_folder && expansion_ && !expansion_->IsExpanded(parent->id()))
        expansion_->ToggleFolder(parent);
      RenameInPlace(folder->id());
      return;
    }
    case kFolderRename:
      if (ValidNode(node, true))
        RenameInPlace(*id);
      return;
    case kFolderIcon:
      if (ValidNode(node, true))
        ChooseFolderIcon(*id);
      return;
    case kFolderDelete:
      if (ValidNode(node, true))
        Delete(*id, true);
      return;
    case kUrlEdit:
      if (ValidNode(node, false))
        Edit(*id, false);
      return;
    case kUrlDelete:
      if (ValidNode(node, false))
        Delete(*id, false);
      return;
    default:
      break;
  }
  if (*command < kUrlIncognito || *command > kUrlSplit || !OpenEnabled(node, *command))
    return;
  const size_t which = *command - kUrlIncognito;
  std::vector<raw_ptr<const BookmarkNode, VectorExperimental>> nodes = {node};
  bookmarks::OpenAllIfAllowed(&*browser_, nodes, dispositions[which], contexts[which]);
}

bool VerticalTabBookmarksView::Impl::IsCommandIdChecked(int command_id) const {
  return false;
}

bool VerticalTabBookmarksView::Impl::IsCommandIdEnabled(int command_id) const {
  const BookmarkNode* node = menu_node_ ? Find(*menu_node_) : nullptr;
  switch (command_id) {
    case kFolderNew:
      return node && node->is_folder() && model_;
    case kFolderManage:
      return true;
    case kFolderRename:
    case kFolderIcon:
    case kFolderDelete:
      return Editable(node, true);
    case kUrlNewFolder:
      return node && node->parent() && model_;
    case kUrlEdit:
    case kUrlDelete:
      return Editable(node, false);
    default:
      return command_id >= kUrlIncognito && command_id <= kUrlSplit &&
             OpenEnabled(node, command_id);
  }
}

void VerticalTabBookmarksView::Impl::ExecuteCommand(int command_id, int event_flags) {
  menu_command_ = command_id;
  menu_flags_ = event_flags;
}

bool VerticalTabBookmarksView::Impl::IsContextMenuCommandChecked(
    TabStripModel::ContextMenuCommand command) {
  return false;
}

bool VerticalTabBookmarksView::Impl::IsContextMenuCommandEnabled(
    tabs::TabInterface* tab,
    TabStripModel::ContextMenuCommand command) {
  if (!ScopeCurrent() || !tabs_ || !tab)
    return false;
  const int index = tabs_->GetIndexOfTab(tab);
  return index >= 0 && tabs_->IsContextMenuCommandEnabled(index, command);
}

bool VerticalTabBookmarksView::Impl::IsContextMenuCommandAlerted(
    TabStripModel::ContextMenuCommand command) {
  return false;
}

void VerticalTabBookmarksView::Impl::ExecuteContextMenuCommand(
    tabs::TabInterface* tab,
    TabStripModel::ContextMenuCommand command,
    int event_flags) {
  if (!ScopeCurrent() || !tabs_ || !tab)
    return;
  const int index = tabs_->GetIndexOfTab(tab);
  if (index >= 0)
    tabs_->ExecuteContextMenuCommand(index, command);
}

bool VerticalTabBookmarksView::Impl::GetContextMenuAccelerator(
    int command_id,
    ui::Accelerator* accelerator) {
  int browser_command = 0;
  return view_->GetWidget() &&
         TabStripModel::ContextMenuCommandToBrowserCommand(command_id, &browser_command) &&
         view_->GetWidget()->GetAccelerator(browser_command, accelerator);
}

// A folder is named where it shows, once its row is in the list.
void VerticalTabBookmarksView::Impl::RenameInPlace(int64_t id) {
  pending_rename_ = id;
  StartPendingRename();
}

void VerticalTabBookmarksView::Impl::StartPendingRename() {
  if (!pending_rename_)
    return;
  const BookmarkNode* node = Find(*pending_rename_);
  if (!ValidNode(node, true)) {
    pending_rename_.reset();
    return;
  }
  // Not in the list yet: the rebuild that adds it starts the edit.
  Row* row = RowOf(contents_.get(), closing_, node);
  if (!row)
    return;
  pending_rename_.reset();
  row->BeginEditing(base::BindOnce(
      [](base::WeakPtr<Impl> impl, int64_t id, std::optional<std::u16string> name) {
        if (!impl || !name)
          return;
        const BookmarkNode* node = impl->Find(id);
        if (!impl->ValidNode(node, true))
          return;
        std::u16string title;
        base::TrimWhitespace(*name, base::TRIM_ALL, &title);
        // An empty folder name keeps the old one.
        if (!title.empty() && title != node->GetTitle())
          impl->model_->SetTitle(node, title, bookmarks::metrics::BookmarkEditSource::kUser);
      },
      weak_factory_.GetWeakPtr(), node->id()));
}

void VerticalTabBookmarksView::Impl::ChooseFolderIcon(int64_t id) {
  const BookmarkNode* node = Find(id);
  Row* row = RowOf(contents_.get(), closing_, node);
  if (!ValidNode(node, true) || !row)
    return;
  std::string current;
  node->GetMetaInfo(kBookmarkFolderIconKey, &current);
  ShowAuxEmojiPicker(
      row,
      base::BindOnce(
          [](base::WeakPtr<Impl> impl, int64_t id, std::u16string icon) {
            if (!impl)
              return;
            const BookmarkNode* node = impl->Find(id);
            if (!impl->ValidNode(node, true))
              return;
            if (icon.empty())
              impl->model_->DeleteNodeMetaInfo(node, kBookmarkFolderIconKey);
            else
              impl->model_->SetNodeMetaInfo(node, kBookmarkFolderIconKey,
                                            base::UTF16ToUTF8(icon));
          },
          weak_factory_.GetWeakPtr(), id),
      base::UTF8ToUTF16(current));
}

void VerticalTabBookmarksView::Impl::Delete(int64_t id, bool folder) {
  const BookmarkNode* node = Find(id);
  if (!ValidNode(node, folder) || !view_->GetWidget())
    return;
  const std::u16string& name = node->GetTitle();
  const std::u16string title = l10n_util::GetStringUTF16(
      folder ? IDS_AUX_DELETE_FOLDER : IDS_AUX_DELETE_BOOKMARK);
  const std::u16string body =
      name.empty()
          ? l10n_util::GetStringUTF16(folder ? IDS_AUX_DELETE_FOLDER_BODY
                                             : IDS_AUX_DELETE_BOOKMARK_BODY)
          : l10n_util::GetStringFUTF16(folder ? IDS_AUX_DELETE_NAMED_FOLDER_BODY
                                              : IDS_AUX_DELETE_NAMED_BOOKMARK_BODY,
                                       name);
  ShowBookmarkDeleteConfirmation(
      view_->GetWidget()->GetNativeWindow(), title, body,
      base::BindOnce(&Impl::AcceptDelete, weak_factory_.GetWeakPtr(), id, folder));
}

void VerticalTabBookmarksView::Impl::AcceptDelete(int64_t id, bool folder, bool accepted) {
  if (!accepted)
    return;
  const BookmarkNode* node = Find(id);
  if (!ValidNode(node, folder))
    return;
  model_->Remove(node, bookmarks::metrics::BookmarkEditSource::kUser, FROM_HERE);
}

void VerticalTabBookmarksView::Impl::Edit(int64_t id, bool folder) {
  if (folder) {
    RenameInPlace(id);
    return;
  }
  const BookmarkNode* node = Find(id);
  if (!ValidNode(node, false) || !view_->GetWidget())
    return;
  auto delegate = std::make_unique<BookmarkEditDelegate>(
      base::BindOnce(&Impl::AcceptEdit, weak_factory_.GetWeakPtr(), id, false));
  BookmarkEditDelegate* raw = delegate.get();
  ui::DialogModel::Builder builder(std::move(delegate));
  builder.SetTitle(l10n_util::GetStringUTF16(IDS_AUX_EDIT_BOOKMARK))
      .AddOkButton(base::BindOnce(&BookmarkEditDelegate::Accept, base::Unretained(raw)),
                   ui::DialogModel::Button::Params().SetLabel(
                       l10n_util::GetStringUTF16(IDS_AUX_SAVE)))
      .AddCancelButton(base::DoNothing(),
                       ui::DialogModel::Button::Params().SetLabel(
                           l10n_util::GetStringUTF16(IDS_AUX_CANCEL)))
      .AddTextfield(kBookmarkNameProvider, std::u16string(), node->GetTitle(),
                    ui::DialogModelTextfield::Params().SetAccessibleName(
                        l10n_util::GetStringUTF16(IDS_AUX_NAME_FIELD)))
      .AddTextfield(kBookmarkUrlProvider, std::u16string(),
                    base::UTF8ToUTF16(node->url().spec()),
                    ui::DialogModelTextfield::Params().SetAccessibleName(
                        l10n_util::GetStringUTF16(IDS_AUX_URL_FIELD)));
  builder.SetInitiallyFocusedField(kBookmarkNameProvider);
  constrained_window::ShowBrowserModal(builder.Build(),
                                       view_->GetWidget()->GetNativeWindow());
}

void VerticalTabBookmarksView::Impl::AcceptEdit(int64_t id,
                                                bool folder,
                                                ui::DialogModel* dialog) {
  const BookmarkNode* node = Find(id);
  if (!ValidNode(node, folder) || !dialog)
    return;
  std::u16string name;
  base::TrimWhitespace(dialog->GetTextfieldByUniqueId(kBookmarkNameProvider)->text(),
                       base::TRIM_ALL, &name);
  if (folder) {
    if (!name.empty() && name != node->GetTitle())
      model_->SetTitle(node, name, bookmarks::metrics::BookmarkEditSource::kUser);
    return;
  }
  std::u16string text;
  base::TrimWhitespace(dialog->GetTextfieldByUniqueId(kBookmarkUrlProvider)->text(),
                       base::TRIM_ALL, &text);
  // As Chromium's own bookmark editor reads an address: "example.com" gets its
  // scheme. A name change lands even when the address still isn't one, and a
  // bookmark may have an empty name.
  const GURL url = url_formatter::FixupURL(base::UTF16ToUTF8(text), std::string());
  const auto weak = weak_factory_.GetWeakPtr();
  if (name != node->GetTitle())
    model_->SetTitle(node, name, bookmarks::metrics::BookmarkEditSource::kUser);
  if (!weak || !url.is_valid())
    return;
  node = Find(id);
  if (ValidNode(node, false) && node->url() != url)
    model_->SetURL(node, url, bookmarks::metrics::BookmarkEditSource::kUser);
}

bool VerticalTabBookmarksView::Impl::BookmarkRowKey(Row& row, const ui::KeyEvent& event) {
  if (event.flags() &
      (ui::EF_COMMAND_DOWN | ui::EF_CONTROL_DOWN | ui::EF_ALT_DOWN | ui::EF_SHIFT_DOWN))
    return false;
  const auto rows = LiveRowsOf(contents_.get(), closing_);
  size_t index = rows.size();
  for (size_t i = 0; i < rows.size(); ++i)
    if (rows[i] == &row)
      index = i;
  if (index == rows.size())
    return false;
  const BookmarkNode& node = row.node();
  switch (event.key_code()) {
    case ui::VKEY_DOWN:
      if (index + 1 < rows.size())
        FocusBookmarkRow(&rows[index + 1]->node(), true);
      return true;
    case ui::VKEY_UP:
      if (index > 0)
        FocusBookmarkRow(&rows[index - 1]->node(), true);
      return true;
    case ui::VKEY_HOME:
      FocusBookmarkRow(&rows.front()->node(), true);
      return true;
    case ui::VKEY_END:
      FocusBookmarkRow(&rows.back()->node(), true);
      return true;
    case ui::VKEY_RIGHT:
    case ui::VKEY_LEFT: {
      const bool expand = (event.key_code() == ui::VKEY_RIGHT) != base::i18n::IsRTL();
      const bool open = expansion_ && expansion_->IsExpanded(node.id());
      if (expand) {
        // Opens a closed folder, as in the tab tree; Rebuild keeps the focus.
        if (!node.is_folder() || !expansion_ || open || !ScopeCurrent())
          return false;
        expansion_->ToggleFolder(&node);
        return true;
      }
      // Closes an open folder; from anything else, up to the folder it is in.
      if (node.is_folder() && open && ScopeCurrent()) {
        expansion_->ToggleFolder(&node);
        return true;
      }
      if (!node.parent() || !RowOf(contents_.get(), closing_, node.parent()))
        return false;
      FocusBookmarkRow(node.parent(), true);
      return true;
    }
    default:
      return false;
  }
}

void VerticalTabBookmarksView::Impl::BookmarkRowFocused(Row& row) {
  focus_anchor_ = row.node().id();
  for (Row* other : LiveRowsOf(contents_.get(), closing_))
    other->SetFocusBehavior(other == &row ? views::View::FocusBehavior::ALWAYS
                                          : views::View::FocusBehavior::ACCESSIBLE_ONLY);
}

void VerticalTabBookmarksView::Impl::ActivateBookmark(const BookmarkNode& node,
                                                      const ui::Event& event) {
  if (!ScopeCurrent())
    return;
  if (node.is_folder()) {
    if (expansion_)
      expansion_->ToggleFolder(&node);
    return;
  }
  const int flags = event.flags();
  WindowOpenDisposition disposition;
  if ((flags & (ui::EF_COMMAND_DOWN | ui::EF_ALT_DOWN | ui::EF_SHIFT_DOWN)) ==
      (ui::EF_COMMAND_DOWN | ui::EF_ALT_DOWN)) {
    disposition = WindowOpenDisposition::kNewSplitView;
  } else if (flags & (ui::EF_COMMAND_DOWN | ui::EF_MIDDLE_MOUSE_BUTTON)) {
    disposition = (flags & ui::EF_SHIFT_DOWN) ? WindowOpenDisposition::kNewForegroundTab
                                              : WindowOpenDisposition::kNewBackgroundTab;
  } else if (flags & (ui::EF_SHIFT_DOWN | ui::EF_ALT_DOWN)) {
    disposition = (flags & ui::EF_SHIFT_DOWN) ? WindowOpenDisposition::kNewWindow
                                              : WindowOpenDisposition::kSaveToDisk;
  } else {
    // A plain click goes to the bookmark's own tab, else to a tab already
    // showing the page, else opens it.
    if (const auto index = LiveIndex(node)) {
      tabs_->ActivateTabAt(*index, TabStripUserGestureDetails(
                                       TabStripUserGestureDetails::GestureType::kOther));
      return;
    }
    // Matching by address finds a tab; it never makes the tab the bookmark's.
    std::optional<int> matching;
    if (tabs_ && node.url().is_valid()) {
      for (int i = 0; i < tabs_->count(); ++i) {
        tabs::TabInterface* tab = tabs_->GetTabAtIndex(i);
        content::WebContents* contents = tab->GetContents();
        if (!contents || IsBookmarkTabExcluded(tab, tabs_))
          continue;
        const GURL& url = contents->GetVisibleURL();
        if (url != node.url() || std::ranges::contains(excluded_urls_, url))
          continue;
        if (i == tabs_->active_index())
          return;
        if (!matching)
          matching = i;
      }
    }
    if (matching) {
      tabs_->ActivateTabAt(*matching, TabStripUserGestureDetails(
                                          TabStripUserGestureDetails::GestureType::kOther));
      return;
    }
    disposition = WindowOpenDisposition::kNewForegroundTab;
  }
  NavigateParams params(&*browser_, node.url(), ui::PAGE_TRANSITION_AUTO_BOOKMARK);
  params.disposition = disposition;
  params.window_action = NavigateParams::WindowAction::kShowWindow;
  const bool in_tab = disposition == WindowOpenDisposition::kNewForegroundTab ||
                      disposition == WindowOpenDisposition::kNewBackgroundTab;
  if (in_tab)
    QueueNavigation(node);
  const auto weak = weak_factory_.GetWeakPtr();
  Navigate(&params);
  if (weak && in_tab && activated_)
    activated_.Run();
}

void VerticalTabBookmarksView::Impl::QueueNavigation(const BookmarkNode& node) {
  if (!node.is_url() || !node.url().is_valid())
    return;
  pending_.push_back(PendingNavigation{node.url(), {node.id(), std::string(node.url().host())}});
}

void VerticalTabBookmarksView::Impl::CloseBookmarkTab(const BookmarkNode& node,
                                                      const ui::Event& /*event*/) {
  if (!node.is_url())
    return;
  if (const auto index = LiveIndex(node))
    tabs_->CloseWebContentsAt(*index, TabCloseTypes::CLOSE_USER_GESTURE);
}

void VerticalTabBookmarksView::Impl::BookmarkRowHoverChanged(Row& row, bool hovered) {
  if (hovered)
    hovered_id_ = row.node().id();
  else if (hovered_id_ == row.node().id())
    hovered_id_.reset();
  if (row.node().is_url()) {
    if (hovered && !BookmarkHasLiveTab(row.node())) {
      AuxSpeculationService::OnSidebarHoverEnter(&*browser_, row.node().url());
    } else if (!hovered) {
      AuxSpeculationService::OnSidebarHoverExit(&*browser_, row.node().url());
      AuxSpeculationService::ResetBookmarkPrerender(&*browser_);
    }
  }
  UpdateFolderBox(base::Milliseconds(150));
}

void VerticalTabBookmarksView::Impl::HideBookmarkHoverCard() {
  if (hover_cards_)
    hover_cards_->UpdateHoverCard(nullptr, HoverCardUpdateType::kEvent);
}

void VerticalTabBookmarksView::Impl::ShowBookmarkHoverCard(HoverCardAnchorTarget* target) {
  if (hover_cards_)
    hover_cards_->UpdateHoverCard(target, HoverCardUpdateType::kHover);
}

bool VerticalTabBookmarksView::Impl::BookmarkHasLiveTab(const BookmarkNode& node) const {
  return LiveIndex(node).has_value();
}

std::optional<tabs::TabData> VerticalTabBookmarksView::Impl::BookmarkHoverCardData(
    const BookmarkNode& node) const {
  const auto index = LiveIndex(node);
  if (!index)
    return std::nullopt;
  return tabs::TabData::FromTabInterface(tabs_->GetTabAtIndex(*index));
}

// --- View state --------------------------------------------------------------

void VerticalTabBookmarksView::Impl::NewFolder(const GURL& url,
                                               const std::u16string& title) {
  if (!ScopeCurrent() || !model_ || !model_->loaded())
    return;
  const BookmarkNode* parent = DefaultExternalParent();
  if (!parent)
    return;
  const BookmarkNode* folder =
      model_->AddFolder(parent, parent->children().size(),
                        l10n_util::GetStringUTF16(IDS_AUX_NEW_FOLDER));
  if (!folder)
    return;
  if (url.is_valid())
    model_->AddURL(folder, 0, title.empty() ? base::UTF8ToUTF16(url.spec()) : title, url);
  if (expansion_ && !expansion_->IsExpanded(folder->id()))
    expansion_->ToggleFolder(folder);
  RenameInPlace(folder->id());
}

// --- Observers ---------------------------------------------------------------

void VerticalTabBookmarksView::Impl::BookmarkModelLoaded(bool ids_reassigned) {
  RequestRebuild(false);
}

void VerticalTabBookmarksView::Impl::BookmarkModelBeingDeleted() {
  ClearDrag(false, dragging_);
  if (model_)
    model_->RemoveObserver(this);
  model_ = nullptr;
  RequestRebuild(false);
}

void VerticalTabBookmarksView::Impl::BookmarkNodeMoved(const BookmarkNode* old_parent,
                                                       size_t old_index,
                                                       const BookmarkNode* new_parent,
                                                       size_t new_index) {
  RequestRebuild(false);
}

void VerticalTabBookmarksView::Impl::BookmarkNodeAdded(const BookmarkNode* parent,
                                                       size_t index,
                                                       bool added_by_user) {
  RequestRebuild(false);
}

void VerticalTabBookmarksView::Impl::BookmarkNodeRemoved(
    const BookmarkNode* parent,
    size_t old_index,
    const BookmarkNode* node,
    const std::set<GURL>& removed_urls,
    const base::Location& location) {
  ForgetRemoved(node);
  RequestRebuild(false);
}

void VerticalTabBookmarksView::Impl::BookmarkNodeChanged(const BookmarkNode* node) {
  if (extensive_)
    return;
  // A new title or address changes only that row, in place.
  if (Row* row = RowOf(contents_.get(), closing_, node); row && !IsSpaceBookmarkFolder(*node)) {
    UpdateRow(*row, *node, Depth(node));
    return;
  }
  RequestRebuild(false);
}

void VerticalTabBookmarksView::Impl::BookmarkMetaInfoChanged(const BookmarkNode* node) {
  if (IsSpaceBookmarkFolder(*node)) {
    RequestRebuild(false);
    return;
  }
  if (Row* row = RowOf(contents_.get(), closing_, node); row && !extensive_)
    UpdateRow(*row, *node, Depth(node));
}

void VerticalTabBookmarksView::Impl::BookmarkNodeFaviconChanged(const BookmarkNode* node) {
  if (Row* row = RowOf(contents_.get(), closing_, node))
    UpdateFavicon(*row, *node);
}

void VerticalTabBookmarksView::Impl::BookmarkNodeChildrenReordered(
    const BookmarkNode* node) {
  RequestRebuild(false);
}

void VerticalTabBookmarksView::Impl::BookmarkPermanentNodeVisibilityChanged(
    const bookmarks::BookmarkPermanentNode* node) {
  RequestRebuild(false);
}

void VerticalTabBookmarksView::Impl::ExtensiveBookmarkChangesBeginning() {
  // What a dragged tab or page would land in may go with the changes.
  ClearExternalInsertion(false);
  extensive_ = true;
}

void VerticalTabBookmarksView::Impl::ExtensiveBookmarkChangesEnded() {
  extensive_ = false;
  rebuild_pending_ = false;
  Rebuild(false);
}

void VerticalTabBookmarksView::Impl::BookmarkAllUserNodesRemoved(
    const std::set<GURL>& removed_urls,
    const base::Location& location) {
  ForgetRemoved(nullptr);
  RequestRebuild(false);
}

void VerticalTabBookmarksView::Impl::OnTabStripModelChanged(
    TabStripModel* model,
    const TabStripModelChange& change,
    const TabStripSelectionChange& selection) {
  if (LiveRowsOf(contents_.get(), closing_).empty())
    return;
  // Many tabs change together (a window closing, a Space opening): one pass
  // once they have.
  if (tabs_ && tabs_->count() > 16 && base::SingleThreadTaskRunner::HasCurrentDefault()) {
    if (!tab_state_refresh_queued_) {
      tab_state_refresh_queued_ = true;
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(&Impl::RefreshTabState, weak_factory_.GetWeakPtr()));
    }
    return;
  }
  RefreshTabState();
}

void VerticalTabBookmarksView::Impl::OnTabStripModelDestroyed(TabStripModel* model) {
  if (tabs_ == model) {
    tabs_->RemoveObserver(this);
    tabs_ = nullptr;
  }
}

void VerticalTabBookmarksView::Impl::AnimationProgressed(const gfx::Animation* animation) {
  if (animation == &lift_) {
    contents_->SetPreferredSize(gfx::Size(
        contents_->width(),
        gfx::Tween::LinearIntValueBetween(lift_.GetCurrentValue(), lift_from_, lift_to_)));
    contents_->InvalidateLayout();
    view_->PreferredSizeChanged();
    // The list moved under the pointer: work the drop out again.
    if (dragging_) {
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(&Impl::ContinueDrag, weak_factory_.GetWeakPtr()));
    }
    return;
  }
  if (animation != &fold_)
    return;
  PresentFold(gfx::Tween::CalculateValue(AuxFolderBox::kFoldCurve,
                                         fold_.GetCurrentValue()));
}

void VerticalTabBookmarksView::Impl::AnimationEnded(const gfx::Animation* animation) {
  if (animation == &lift_) {
    AnimationProgressed(animation);
    MaybeClearPreferredHeight();
    return;
  }
  if (animation == &fold_) {
    FinishFold();
    UpdateRowHover();
  }
}

void VerticalTabBookmarksView::Impl::AnimationCanceled(const gfx::Animation* animation) {
  if (animation == &lift_)
    AnimationEnded(animation);
  else if (animation == &fold_)
    FinishFold();
}

void VerticalTabBookmarksView::Impl::OnBoundsAnimatorProgressed(
    views::BoundsAnimator* animator) {
  if (gap_closing_)
    UpdateFolderBox(std::nullopt);
}

void VerticalTabBookmarksView::Impl::OnBoundsAnimatorDone(views::BoundsAnimator* animator) {
  gap_closing_ = false;
  MaybeClearPreferredHeight();
  UpdateRowHover();
  UpdateFolderBox(std::nullopt);
}

// --- VerticalTabBookmarksView -------------------------------------------------

VerticalTabBookmarksView::VerticalTabBookmarksView(
    BrowserWindowInterface* window,
    TabStripModel* tabs,
    TabHoverCardController* hover_cards,
    tabs::VerticalTabStripStateController* strip)
    : views::ScrollView(views::ScrollView::ScrollWithLayers::kEnabled) {
  SetBackgroundColor(std::nullopt);
  SetHorizontalScrollBarMode(views::ScrollView::ScrollBarMode::kDisabled);
  SetVerticalScrollBar(std::make_unique<VerticalTabStripScrollBar>(strip));
  SetUseContentsPreferredSize(true);
  impl_ = std::make_unique<Impl>(*this, *window, *tabs, hover_cards, strip);
  if (impl_->model_ && impl_->model_->loaded())
    impl_->Rebuild(false);
}

VerticalTabBookmarksView::~VerticalTabBookmarksView() = default;

void VerticalTabBookmarksView::RetireForProfileChange() {
  Impl& impl = *impl_;
  if (impl.retired_)
    return;
  // Retired, the list holds still where it is: nothing settles or lands, and
  // nothing it handed out calls back into it.
  impl.retired_ = true;
  const auto alive = impl.weak_factory_.GetWeakPtr();
  impl.will_destroy_.Notify();
  if (!alive)
    return;
  impl.native_drop_active_ = false;
  impl.native_drop_url_ = GURL();
  impl.native_drop_title_.clear();
  impl.native_drop_folder_.reset();
  impl.weak_factory_.InvalidateWeakPtrs();
  impl.projection_changed_.Reset();
  impl.drag_begin_.Reset();
  impl.drag_detached_.Reset();
  impl.drag_finished_.Reset();
  impl.drag_land_.Reset();
  impl.tabs_drop_.Reset();
  impl.contents_changed_.Reset();
  impl.activated_.Reset();
  impl.ClearDrag(false, false);
  if (impl.contents_)
    impl.contents_->PlaceBox(std::nullopt);
  impl.ClearExternalInsertion(false);
  impl.HideBookmarkHoverCard();
  ++impl.menu_token_;
  if (impl.menu_)
    impl.menu_->Cancel();
  impl.menu_.reset();
  impl.menu_node_.reset();
  impl.menu_command_.reset();
  impl.tab_menu_.reset();
  impl.fold_.Stop();
  impl.lift_.Stop();
  impl.spring_.Stop();
  impl.animator_->Cancel();
  impl.window_state_ = {};
  impl.expansion_.reset();
  if (impl.model_)
    impl.model_->RemoveObserver(&impl);
  impl.model_ = nullptr;
  if (impl.tabs_)
    impl.tabs_->RemoveObserver(&impl);
  impl.tabs_ = nullptr;
  impl.contents_shown_ = false;
  impl.pending_.clear();
  impl.associations_.clear();
  impl.hovered_id_.reset();
  impl.closing_.clear();
  impl.fold_rows_.clear();
  impl.fold_edges_.clear();
  if (impl.contents_) {
    if (impl.empty_)
      impl.empty_holder_ = impl.contents_->RemoveChildViewT(impl.empty_.get());
    impl.empty_ = nullptr;
    impl.contents_->RemoveAllChildViews();
  }
  SetVisible(false);
}

bookmarks::BookmarkModel* VerticalTabBookmarksView::bookmark_model() const {
  return impl_->model_;
}

const bookmarks::BookmarkNode* VerticalTabBookmarksView::FindNode(int64_t node_id) const {
  return impl_->Find(node_id);
}

void VerticalTabBookmarksView::NewFolder(const GURL& url, const std::u16string& title) {
  impl_->NewFolder(url, title);
}

void VerticalTabBookmarksView::SetCompact(bool compact) {
  if (impl_->compact_ == compact)
    return;
  Impl& impl = *impl_;
  impl.compact_ = compact;
  for (Row* row : LiveRowsOf(impl.contents_.get(), impl.closing_))
    row->SetCompact(compact);
  impl.UpdateRowMargins();
  impl.UpdateFolderBox(std::nullopt);
  impl.contents_->InvalidateLayout();
  PreferredSizeChanged();
}

void VerticalTabBookmarksView::SetFoldersOnly(bool folders_only) {
  if (impl_->folders_only_ == folders_only)
    return;
  impl_->folders_only_ = folders_only;
  impl_->RequestRebuild(false);
}

void VerticalTabBookmarksView::SetExcludedUrls(std::vector<GURL> urls) {
  impl_->excluded_urls_ = std::move(urls);
}

void VerticalTabBookmarksView::SetActiveBookmark(std::optional<int64_t> node_id,
                                                 bool show_selection) {
  impl_->active_id_ = node_id;
  impl_->show_selection_ = show_selection;
  impl_->RefreshTabState();
}

void VerticalTabBookmarksView::SetActivatedCallback(base::RepeatingClosure on_activate) {
  impl_->activated_ = std::move(on_activate);
}

void VerticalTabBookmarksView::SetContentsChangedCallback(
    base::RepeatingCallback<void(bool)> notify) {
  impl_->contents_changed_ = std::move(notify);
  if (impl_->contents_changed_)
    impl_->contents_changed_.Run(impl_->contents_shown_.value_or(false));
}

std::optional<tabs::TabHandle> VerticalTabBookmarksView::GetAssociatedTabHandle(
    const bookmarks::BookmarkNode& node) const {
  const auto index = impl_->LiveIndex(node);
  if (!index)
    return std::nullopt;
  return impl_->tabs_->GetTabAtIndex(*index)->GetHandle();
}

void VerticalTabBookmarksView::SetBookmarkTabAssociations(
    std::map<tabs::TabHandle, BookmarkTabRepresentation> tabs_by_handle) {
  impl_->associations_ = std::move(tabs_by_handle);
  impl_->RefreshTabState();
}

bool VerticalTabBookmarksView::HasPendingNavigation() const {
  return !impl_->pending_.empty();
}

bool VerticalTabBookmarksView::TakePendingNavigation(const GURL& url,
                                                     BookmarkTabRepresentation* tab) {
  auto& pending = impl_->pending_;
  if (!url.is_valid())
    return false;
  for (auto it = pending.begin(); it != pending.end(); ++it) {
    if (!it->url.is_valid() || !it->url.EqualsIgnoringRef(url))
      continue;
    if (tab)
      *tab = it->tab;
    pending.erase(it);
    return true;
  }
  return false;
}

std::optional<gfx::Rect> VerticalTabBookmarksView::UpdateExternalFolderInsertion(
    const gfx::Point& screen_point) {
  impl_->UpdateExternalInsertion(screen_point);
  return impl_->external_slot_;
}

std::optional<gfx::Rect> VerticalTabBookmarksView::UpdateExternalBookmarkInsertion(
    const GURL& url,
    const std::u16string& title,
    const gfx::Point& screen_point) {
  if (!url.is_valid()) {
    impl_->ClearExternalInsertion(true);
    return std::nullopt;
  }
  impl_->UpdateExternalInsertion(screen_point);
  return impl_->external_slot_;
}

std::optional<gfx::Rect> VerticalTabBookmarksView::external_insertion_slot() const {
  return impl_->external_slot_;
}

bool VerticalTabBookmarksView::external_insertion_into_folder() const {
  return impl_->external_into_;
}

void VerticalTabBookmarksView::ClearExternalBookmarkInsertion(bool animate) {
  impl_->ClearExternalInsertion(animate);
}

bool VerticalTabBookmarksView::CommitExternalTabFolder(
    const std::string& folder,
    base::OnceCallback<void(std::u16string)> on_failure) {
  Impl& impl = *impl_;
  // Only where it was shown landing.
  if (!impl.external_slot_ || !impl.external_parent_)
    return false;
  const int64_t parent = impl.external_parent_->id();
  const size_t index = impl.external_index_;
  impl.ClearExternalInsertion(false);
  const auto* window = AuxOrganizationWindowController::FromBrowser(&*impl.browser_);
  RunWhenOrganizationSettles(
      impl.browser_->GetWeakPtr(),
      base::BindOnce(
          [](base::WeakPtr<Impl> impl, std::string folder, std::string space, int64_t parent,
             size_t index, organization::OrganizationService& service,
             organization::Context context, organization::OrganizationService::Reply reply) {
            if (!impl) {
              std::move(reply).Run({organization::Error::kOwnerLost});
              return;
            }
            impl->MoveTabFolder(folder, space, parent, index, service, std::move(context),
                                std::move(reply));
          },
          impl.weak_factory_.GetWeakPtr(), folder,
          window ? window->ActiveSpaceId() : std::string(), parent, index),
      base::BindOnce(
          [](base::OnceCallback<void(std::u16string)> failed,
             organization::CommitResult result) {
            if (result.error != organization::Error::kNone && failed)
              std::move(failed).Run(OrganizationErrorMessage(result.error));
          },
          std::move(on_failure)));
  return true;
}

const bookmarks::BookmarkNode* VerticalTabBookmarksView::CommitExternalBookmark(
    const GURL& url,
    std::u16string title) {
  return impl_->CommitExternalBookmark(url, std::move(title));
}

void VerticalTabBookmarksView::SetDragCallbacks(BookmarkDragBeginCallback begin,
                                                BookmarkDragDetachedCallback detach,
                                                BookmarkDragFinishedCallback finish,
                                                BookmarkDragLandCallback land) {
  impl_->drag_begin_ = std::move(begin);
  impl_->drag_detached_ = std::move(detach);
  impl_->drag_finished_ = std::move(finish);
  impl_->drag_land_ = std::move(land);
}

void VerticalTabBookmarksView::SetTabsDropCallback(TabsDropCallback on_drop) {
  impl_->tabs_drop_ = std::move(on_drop);
}

void VerticalTabBookmarksView::SetProjectionChangedCallback(
    BookmarkDragProjectionChangedCallback changed) {
  impl_->projection_changed_ = std::move(changed);
  if (impl_->projection_changed_)
    impl_->projection_changed_.Run();
}

const bookmarks::BookmarkNode* VerticalTabBookmarksView::dragged_node() const {
  if (impl_->dragging_ && impl_->drag_id_)
    return impl_->Find(*impl_->drag_id_);
  return impl_->press_id_ ? impl_->Find(*impl_->press_id_) : nullptr;
}

const gfx::Point& VerticalTabBookmarksView::drag_screen_point() const {
  return impl_->projection_point_;
}

const std::u16string& VerticalTabBookmarksView::drag_title() const {
  return impl_->projection_title_;
}

bool VerticalTabBookmarksView::drag_projection_active() const {
  return impl_->projection_active_;
}

bool VerticalTabBookmarksView::drag_projection_detached() const {
  return impl_->projection_detached_;
}

void VerticalTabBookmarksView::ContinueDragAtLastPoint() {
  impl_->ContinueDrag();
}

void VerticalTabBookmarksView::CancelDrag() {
  impl_->ClearDrag(true, true);
}

void VerticalTabBookmarksView::SettleDetachedDrag() {
  if (impl_->dragging_)
    return;
  impl_->detached_id_.reset();
  impl_->drag_id_.reset();
  impl_->RestoreDragRows(true, nullptr);
}

bool VerticalTabBookmarksView::AcceleratorPressed(const ui::Accelerator& shortcut) {
  if (!impl_->dragging_ || shortcut.key_code() != ui::VKEY_ESCAPE)
    return false;
  impl_->ClearDrag(true, true);
  return true;
}

void VerticalTabBookmarksView::OnTabDragEntered() {
  impl_->ClearNativeTabDrop();
}

TabDragContext* VerticalTabBookmarksView::OnTabDragUpdated(DragController& controller,
                                                          const gfx::Point& point) {
  return impl_->UpdateNativeTabDrop(controller, point);
}

void VerticalTabBookmarksView::OnTabDragExited(const gfx::Point& point) {
  impl_->ClearNativeTabDrop();
}

void VerticalTabBookmarksView::OnTabDragEnded() {
  impl_->ClearNativeTabDrop();
}

bool VerticalTabBookmarksView::CanDropTab() {
  return impl_->ScopeCurrent() && impl_->native_drop_active_;
}

void VerticalTabBookmarksView::HandleTabDrop(DragController& controller) {
  impl_->CommitNativeTabDrop();
}

base::CallbackListSubscription VerticalTabBookmarksView::RegisterWillDestroyCallback(
    base::OnceClosure callback) {
  return impl_->will_destroy_.Add(std::move(callback));
}

BEGIN_METADATA(VerticalTabBookmarksView)
END_METADATA

}  // namespace aux
