// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_VIEW_H_

#include <map>
#include <memory>
#include <set>
#include <optional>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/timer/wall_clock_timer.h"
#include "components/prefs/pref_change_registrar.h"
#include "chrome/browser/ui/views/frame/aux_chat_row.h"
#include "chrome/browser/ui/views/frame/aux_library_model.h"
#include "ui/base/mojom/menu_source_type.mojom-forward.h"
#include "ui/gfx/geometry/point.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/controls/textfield/textfield_controller.h"
#include "ui/views/view.h"

class PrefRegistrySimple;
namespace views { class ImageButton; class Label; class ScrollView; class LabelButton; class ImageView; class MenuButton; class Textfield; class Widget; }

namespace aux {
class ActionMenu;
class AuxChatsController;
class AuxSidebarToast;
enum class ProjectDragPhase;

// The Library, one sidebar swipe from any Space: the account's chats in the
// sidebar's own rows and ink, searchable, either in a folder per Project or by
// their latest activity. Chats outside the
// folders are dated, Today, Yesterday and on, each date a group of its own. It
// takes the Space's place in the sidebar (pins to the tab list); the top row
// and footer stay. Home leads with what is Working, then what Needs you, in the
// daemon's inbox order; a row's Settle control drags across rows to settle them.
class AuxLibraryView final : public views::View,
                             public views::TextfieldController,
                             public ui::SimpleMenuModel::Delegate,
                             public AuxChatRow::SettleDrag {
  METADATA_HEADER(AuxLibraryView, views::View)

 public:
  // Projects or Activity, the closed groups and the folders' icons, for every window.
  static void RegisterLocalStatePrefs(PrefRegistrySimple* registry);
  static void RegisterProfilePrefs(PrefRegistrySimple* registry);

  // `chats` finds the window's current Chats feed, which a Space switch replaces;
  // `toast` the sidebar's toast, where an archive, unpin or move is offered back.
  using NotesPage = base::RepeatingCallback<std::unique_ptr<views::View>(base::RepeatingClosure)>;
  AuxLibraryView(base::RepeatingCallback<AuxChatsController*()> chats,
                 base::RepeatingCallback<AuxSidebarToast*()> toast,
                 base::RepeatingClosure new_chat, base::RepeatingClosure back,
                 NotesPage notes_page, base::RepeatingClosure new_note);
  ~AuxLibraryView() override;

  // Shows the Library as it is now; the search starts empty.
  void Reset();
  void FocusSearch();

  // views::View:
  void OnThemeChanged() override;
  void VisibilityChanged(views::View* starting_from, bool is_visible) override;

  // ui::SimpleMenuModel::Delegate:
  bool IsCommandIdChecked(int command) const override;
  void ExecuteCommand(int command, int event_flags) override;

  // AuxChatRow::SettleDrag:
  void SettleDragStarted(AuxChatRow& row) override;
  void SettleDragMoved(const gfx::Point& screen) override;
  void SettleDragEnded() override;
  void SettleDragCancelled() override;

 private:
  // One row in a group; an unchanged row keeps its view across updates.
  struct Item {
    enum class Kind { kChat, kShowMore, kAllNeedsYou, kAllPinned, kProject, kOpenProject, kShelfHeading, kEmpty };
    Kind kind;
    std::string key;
    std::u16string text;  // A row's label, or the project above a chat title.
    std::optional<Chat> chat;
    bool indented = false;  // Inside a folder, under its name.
    int64_t wake_at = 0;
    bool operator==(const Item&) const = default;
  };
  // A section (Pinned, Chats…) or a Project's folder: a header that rolls its
  // rows up and down.
  struct Group {
    enum class Kind { kSection, kFolder };
    Kind kind;
    std::string key;  // Also its key among the closed groups.
    std::u16string title;
    std::optional<LibraryProject> project;
    std::string icon;  // A folder's chosen icon; empty draws the folder.
    bool collapsed = false;
    std::vector<Item> rows;
    bool operator==(const Group&) const = default;
  };
  class GroupView;
  // ⌘Z anywhere in the Library takes back the change its bar offers.
  class UndoKey;

  // Observes the window's current feed while the Library shows.
  void Watch();
  enum class Page { kHome, kChats, kProjects, kNeedsYou, kPinned, kNotes };
  void NavigateTo(Page page);
  void GoBack();
  enum class HeaderMenu { kNavigation, kSort, kCreate };
  void ShowHeaderMenu(HeaderMenu which, const ui::Event& event);
  std::vector<Group> HomeGroups(const Library& library, const Activity& activity) const;
  std::vector<Group> SearchGroups(const Library& library, std::u16string_view query) const;
  bool ActivityStyle() const;
  void SelectSort(bool activity);
  bool ProjectsView() const;
  bool Collapsed(const std::string& key) const;
  bool Searching() const;
  // Whether a group shows closed: its saved state, or while searching, the search's own.
  bool GroupCollapsed(const std::string& key, bool searching) const;
  void SetCollapsed(const std::vector<std::string>& keys, bool collapsed);
  void Toggle(const std::string& key);
  void ShowMore(const std::string& list);
  void NewChatIn(const std::string& project_id);
  void MoveProjectRelative(const std::string& source, const std::string& target, bool after);
  bool TrackProjectDrag(ProjectDragPhase phase, const std::string& source, const gfx::Point& screen);
  void CancelProjectDrag();
  void ShowFolderContext(views::View* anchor, const std::string& project_id,
                         const gfx::Point& screen, ui::mojom::MenuSourceType source);
  // The icon picker bookmark and tab folders use, for a Project's folder.
  void ChooseProjectIcon(const std::string& project_id);
  std::string ProjectIcon(const std::string& project_id) const;

  Group Section(const std::string& name, int title, std::vector<Item> rows, bool searching) const;
  Group Section(const std::string& name, std::u16string title, std::vector<Item> rows,
                bool searching) const;
  std::vector<Group> StandardChatGroups(const Library& found, const Library& library,
                                        bool searching) const;
  std::vector<Group> ProjectGroups(const Library& found, const Library& library,
                                   bool searching, const Activity* activity) const;
  std::vector<Group> ActivityGroups(const Activity& activity,
                                    const Library& library, bool searching) const;
  // A list's chats, as many as it shows, then Show more or Open project.
  std::vector<Item> Chats(const std::string& list, const std::vector<LibraryChat>& chats,
                          bool more, bool indented, bool searching) const;
  std::unique_ptr<views::View> MakeView(const Item& item);
  // A group's rows, keeping the views of rows that didn't change.
  void ReconcileRows(GroupView& group, const std::vector<Item>& items);
  void Rebuild();
  // Highlights the chat the window shows, as the Space's Chats section does.
  void UpdateSelection();
  void ClearRows();
  void UpdateColors();
  // The search through the chats' messages, a moment after typing stops.
  void ScheduleMessageSearch();
  void SearchMessages();
  void ClearMessageSearch();
  void ClearSearch();
  // Every change to the search text goes through ContentsChanged or SetSearchText, which keep the clear button's visibility.
  void SetSearchText(const std::u16string& text);
  void UpdateClearButton();
  // Shows or hides the bar that offers the last change back.
  void UpdateUndo();
  // Whether the bar offers a change back.
  bool UndoOffered() const;
  // Takes back the change the bar offers; false when it offers none.
  bool TakeBack();
  // The chat rows a reader sees, top to bottom: none in a closed group.
  std::vector<AuxChatRow*> ShownChatRows() const;
  // Highlights the rows between the drag's first and current row that can settle.
  void UpdateSettleRange();
  // Ends a Settle drag without settling; false when none was under way.
  bool CancelSettleDrag();

  // views::TextfieldController:
  void ContentsChanged(views::Textfield* sender, const std::u16string& contents) override;
  bool HandleKeyEvent(views::Textfield* sender, const ui::KeyEvent& event) override;

  base::RepeatingCallback<AuxChatsController*()> chats_;
  base::RepeatingCallback<AuxSidebarToast*()> toast_;
  base::RepeatingClosure new_chat_;
  base::RepeatingClosure back_;
  NotesPage notes_page_;
  base::RepeatingClosure new_note_;
  raw_ptr<views::View> notes_link_ = nullptr;
  raw_ptr<views::View> notes_ = nullptr;
  base::CallbackListSubscription library_changed_;
  base::CallbackListSubscription undo_changed_;
  // The groups the list shows, once built; unset forces fresh views.
  std::optional<std::vector<Group>> shown_;
  // Chats a list shows past its first few, by list: a Project's id, or "" for
  // the chats in no Project.
  std::map<std::string, size_t> extra_;
  std::string fold_account_;
  // Chats whose messages match the search, with their snippets. The last
  // answer stays while the next is read, so the list doesn't blink as one types.
  std::vector<Chat> message_hits_;
  bool message_search_pending_ = false;
  base::OneShotTimer message_search_;
  // Rebuild when a snooze, automatic settlement, return grace or local day changes.
  base::Time now_;
  base::WallClockTimer next_change_;
  LibraryReturnTracker returns_;
  PrefChangeRegistrar local_state_;
  PrefChangeRegistrar profile_state_;
  raw_ptr<views::MenuButton> sort_button_ = nullptr;
  raw_ptr<views::MenuButton> create_button_ = nullptr;
  base::WeakPtr<views::Widget> header_menu_;
  HeaderMenu open_menu_ = HeaderMenu::kNavigation;
  Page page_ = Page::kHome;
  int home_scroll_ = 0;
  std::optional<int> before_search_scroll_;
  raw_ptr<views::ScrollView> scroll_ = nullptr;
  raw_ptr<views::MenuButton> page_button_ = nullptr;
  raw_ptr<views::View> search_ = nullptr;
  raw_ptr<views::ImageView> search_icon_ = nullptr;
  raw_ptr<views::Textfield> field_ = nullptr;
  raw_ptr<views::ImageButton> clear_button_ = nullptr;
  raw_ptr<views::View> rows_ = nullptr;
  raw_ptr<views::Label> empty_ = nullptr;
  std::unique_ptr<UndoKey> undo_key_;
  // A Settle drag under way: the chat it started on, the one under the
  // pointer, and the account they are in.
  std::string settle_anchor_;
  std::string settle_end_;
  std::string settle_account_;
  // The folder menu's Project.
  std::string menu_project_;
  std::string menu_project_account_;
  std::string drag_project_;
  std::string drag_account_;
  base::WeakPtr<AuxChatsController> drag_controller_;
  // The gap between Projects a dragged one would drop into, as last felt.
  std::optional<size_t> drag_project_slot_;
  std::unique_ptr<ui::SimpleMenuModel> menu_model_;
  std::unique_ptr<ActionMenu> menu_runner_;
  base::WeakPtrFactory<AuxLibraryView> weak_factory_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_VIEW_H_
