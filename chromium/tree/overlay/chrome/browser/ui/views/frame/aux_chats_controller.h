// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHATS_CONTROLLER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHATS_CONTROLLER_H_
#include <map>
#include <memory>
#include <set>
#include <utility>
#include "base/check.h"
#include <optional>
#include <string>
#include <vector>
#include "base/callback_list.h"
#include "components/prefs/pref_change_registrar.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/memory/raw_ptr.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "base/scoped_observation.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_registry_observer.h"
#include "chrome/browser/ui/views/frame/aux_chats_model.h"
#include "chrome/browser/ui/views/frame/aux_library_model.h"
#include "ui/base/mojom/menu_source_type.mojom-forward.h"
#include "ui/views/view_tracker.h"
class BrowserWindowInterface;
class Profile;
class TabStripModel;
class PrefRegistrySimple;
class PrefService;
namespace gfx { class Point; }
namespace ui { class MouseEvent; }
namespace aux {
enum class LibraryAction;
class AuxChatActions;
class AuxChatRow;
class AuxChatTabOwner;
class AuxChatsHeaderActions;
class AuxChatsSection;
class AuxChatsTransport;
class BookmarkTabAssociations;
struct MenuBarFeed;
// Use the native New Chat shortcut in the tooltip. Leave the
// shortcut out when the platform has no mapping.
std::u16string GetNewChatShortcutHelp();
// One controller per window manages chat requests, menus and the rows
// for existing and new chats. The section is a direct child of the
// sidebar body and owns its views.
class AuxChatsController final : public extensions::ExtensionRegistryObserver,
                                 public TabStripModelObserver {
 public:
  using Changed = base::RepeatingClosure;
  AuxChatsController(BrowserWindowInterface&, BookmarkTabAssociations&,
                     std::u16string shortcut_help, Changed projection_changed);
  ~AuxChatsController() override;
  AuxChatsController(const AuxChatsController&) = delete;
  AuxChatsController& operator=(const AuxChatsController&) = delete;
  std::unique_ptr<AuxChatsSection> TakeSection();
  AuxChatsSection* section();
  AuxChatTabOwner& tabs();
  const std::vector<Chat>& chats() const { return chats_; }
  // The Library's rows: the Chats section's own row, with its actions.
  std::unique_ptr<AuxChatRow> MakeRow(const Chat& chat);
  // Called whenever the chats feed changes.
  base::CallbackListSubscription ObserveChats(base::RepeatingClosure changed);
  base::WeakPtr<AuxChatsController> GetWeakPtr() { return weak_.GetWeakPtr(); }
  // The Library's feed, read only while someone observes it; null until the
  // first read. The last one read stays for the next time the Library opens.
  std::string ActivityAccount() const;
  const Library* library() const { return library_ && library_account_ == ActivityAccount() ? &*library_ : nullptr; }
  base::CallbackListSubscription ObserveLibrary(base::RepeatingClosure changed);
  // The chat the window shows, which the Library highlights; observers of the
  // Library hear when it changes.
  const std::optional<std::string>& selected_chat() const { return selected_chat_; }
  // A Library row: the Chats row, whose menu can also move it to a Project.
  static void RegisterLocalStatePrefs(PrefRegistrySimple* registry);
  PrefService* LibraryPreferences() const;
  std::map<std::string, LibraryDisposition> Dispositions() const;
  std::vector<std::string> OpenedChats() const;
  std::unique_ptr<AuxChatRow> MakeLibraryRow(const Chat& chat, std::u16string_view query);
  // Whether the Library's chat `id` can be settled now: it isn't settled or
  // snoozed, and isn't running or asking.
  bool CanSettle(const std::string& id) const;
  // Settles those of `ids` that can be, in one request, and offers it back.
  void SettleChats(const std::vector<std::string>& ids);
  // Readies chat `id` for opening, as the pointer rests on its row: its tab,
  // if it has one waiting to load, starts loading; with no tab, its page
  // loads hidden for the tab opening it to take (AuxChatTabOwner::Warm).
  void WarmChat(const std::string& id);
  // The pointer left chat `id`'s row: its hidden page goes a second later.
  void CoolChat(const std::string& id);
  // The Project's page, whose composer starts a chat in it.
  void OpenProject(const std::string& project_id);
  void OpenNewProject();
  // The Chats page with Continue in Aux over it, to pick sessions other coding
  // tools hold (aux_chat_navigation.h).
  void OpenContinueInAux();
  // A new chat that opens asking for its project (the page's `pick=project`),
  // and one that opens already in a project (its `projectId`).
  void OpenNewChatPickingProject();
  void OpenNewChatInProject(const std::string& project_id);
  void AddProjectFolderToTabs(const LibraryProject& project);
  void ShowAll();
  // The Library's search through the chats' messages: matching chats with
  // their snippets, or nullopt when the search couldn't be read.
  using SearchDone = base::OnceCallback<void(std::optional<std::vector<Chat>>)>;
  void SearchChats(const std::u16string& query, SearchDone done);
  // The last archive, unpin, move to a Project or settle, which the Library offers to
  // take back for a few seconds; null otherwise.
  const ChatUndo* undo() const;
  base::CallbackListSubscription ObserveUndo(base::RepeatingClosure changed);
  void Undo();
  bool agent_installed() const { return agent_installed_; }
  // Mount first; start only once the real section is in the actual region.
  void Start();
  void Refresh();
  void SetProjectionChangedCallback(Changed changed) {
    CHECK(changed);
    changed_ = std::move(changed);
  }
  // Call before profile identity changes or body removal. Recreate against the
  // actual current profile for commit/abort; old request/menu callbacks retire.
  void Retire();
 private:
  bool ScopeCurrent() const;
  std::optional<int> CurrentAccount() const;
  void ChatsUpdated(const std::vector<Chat>&);
  void LibraryUpdated(const Library&);
  // The actions act on any chat either feed shows.
  void UpdateKnownChats();
  // The chat on screen in the active tab is read: its done or failed mark
  // clears everywhere it shows (Library, chat rows, the bell, the Dock).
  void MarkShownChatRead();
  void ReconcileDispositions();
  // Reads the menu bar item's feed while the item is on and this window has
  // an agent; reports it to the item.
  void UpdateMenuBarWatch();
  void MenuBarUpdated(int account, const MenuBarFeed* feed);
  void ApplyLibraryAction(const std::string& account, const std::string& id,
                          LibraryAction action, base::Time wake);
  void ShowLibraryContext(views::View*, Chat, const gfx::Point& screen,
                          ui::mojom::MenuSourceType);
  void ProjectionChanged();
  void ExpandChats();
  void Select(const std::string&);
  void SelectNewChat();
  void Rename(const std::string&);
  void Archive(const std::string&);
  void OpenInNewTab(const std::string&);
  void ShowContext(views::View*, Chat, const gfx::Point& screen, ui::mojom::MenuSourceType);
  void ShowHeaderContext(views::View*, const ui::MouseEvent&);
  void UpdateAgentState();
  void OnTabStripModelDestroyed(TabStripModel*) override;
  void OnExtensionLoaded(content::BrowserContext*, const extensions::Extension*) override;
  void OnExtensionUnloaded(content::BrowserContext*, const extensions::Extension*,
                           extensions::UnloadedExtensionReason) override;
  void OnShutdown(extensions::ExtensionRegistry*) override;
  base::ScopedObservation<extensions::ExtensionRegistry,
                          extensions::ExtensionRegistryObserver> registry_{this};
  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  raw_ptr<TabStripModel> model_;
  Changed changed_;
  std::vector<Chat> chats_;
  base::RepeatingClosureList chats_changed_;
  void OnSpaceChanged();
  base::CallbackListSubscription space_changed_;
  std::string space_id_;
  std::optional<Library> library_;
  std::string library_account_;
  PrefChangeRegistrar activity_prefs_;
  base::CallbackListSubscription binding_changed_;
  std::optional<std::string> selected_chat_;
  // Chats with a mark-read on its way, so each is asked once.
  std::set<std::string> marking_read_;
  base::RepeatingClosureList library_changed_;
  std::unique_ptr<AuxChatsSection> unmounted_section_;
  views::ViewTracker section_tracker_;
  std::unique_ptr<AuxChatsTransport> transport_;
  std::unique_ptr<AuxChatTabOwner> tabs_;
  std::unique_ptr<AuxChatActions> actions_;
  std::unique_ptr<AuxChatsHeaderActions> header_actions_;
  bool retired_ = false;
  bool started_ = false;
  bool agent_installed_ = false;
  bool applying_snapshot_ = false;
  bool has_snapshot_ = false;
  bool watching_menu_bar_ = false;
  base::WeakPtrFactory<AuxChatsController> weak_{this};
};
}  // namespace aux
#endif
