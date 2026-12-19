// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHAT_ACTIONS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHAT_ACTIONS_H_
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>
#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_chats_model.h"
#include "chrome/browser/ui/views/frame/aux_chats_transport.h"
#include "ui/base/mojom/menu_source_type.mojom-forward.h"
#include "ui/menus/simple_menu_model.h"
class BrowserWindowInterface;
class Profile;
namespace views { class View; }
namespace gfx { class Point; }
namespace aux {
class ActionMenu;
class AuxChatsTransport;
enum class LibraryAction { kSettle, kResume, kSnooze, kWake };
struct LibraryMenuActions {
  bool settled = false;
  bool snoozed = false;
  bool can_settle = false;
  bool can_snooze = false;
  base::RepeatingCallback<void(LibraryAction, base::Time)> apply;
};
class AuxChatActions : public ui::SimpleMenuModel::Delegate {
 public:
  using CurrentAccount = base::RepeatingCallback<std::optional<int>()>;
  using OpenNewTab = base::RepeatingCallback<void(const std::string&)>;
  struct Project {
    std::string id;
    std::u16string name;
  };
  using Projects = std::vector<Project>;
  AuxChatActions(BrowserWindowInterface&, AuxChatsTransport&,
                 CurrentAccount, OpenNewTab);
  ~AuxChatActions() override;
  void SetChats(const std::vector<Chat>&);
  // With `projects`, the menu can also move the chat out of `current_project`
  // (empty: none) into another Project or out of any.
  // At `screen`, a point on screen; `source` is what asked (a right press, the
  // keyboard, an accessibility action).
  void ShowContext(views::View*, Chat, const gfx::Point& screen,
                   ui::mojom::MenuSourceType source, Projects projects = {},
                   std::string current_project = {}, LibraryMenuActions library = {});
  void Rename(const std::string&);
  void Archive(const std::string&);
  // Settles `ids` in one request and offers back the ones it changed.
  void Settle(std::vector<std::string> ids);
  // The last archive, unpin, move to a Project or settle, offered back for a few
  // seconds after it lands; null otherwise.
  const ChatUndo* undo() const { return undo_ ? &*undo_ : nullptr; }
  base::CallbackListSubscription ObserveUndo(base::RepeatingClosure changed);
  void RunUndo();
  void ResetSpace();
  void Retire();
  bool IsCommandIdEnabled(int command) const override;
  bool IsCommandIdChecked(int command) const override;
  void ExecuteCommand(int command, int event_flags) override;
 private:
  bool ScopeCurrent() const;
  const Chat* Find(const std::string&) const;
  bool IsBookmarked(const std::string&) const;
  void Bookmark(const std::string&);
  void ConfirmDelete(std::string);
  void OnMenuClosedForGeneration(uint64_t);
  void RunCommand(std::string, int);
  void SetPinned(std::string, bool);
  void AddLibraryActions();
  void ChooseSnoozeTime();
  LibraryMenuActions library_menu_;
  std::map<int, base::Time> snooze_times_;
  std::unique_ptr<ui::SimpleMenuModel> snooze_model_;
  // From `from_project` (empty: none) into `project_id` (empty: out of any).
  void MoveToProject(std::string, std::string project_id, std::string from_project);
  // Offers `undo` once its change lands.
  AuxChatsTransport::ActionDone Undoable(ChatUndo undo);
  void SetUndo(std::optional<ChatUndo> undo);
  void RunUndoSteps(std::string id, std::vector<ChatUndoStep> steps);
  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  raw_ptr<AuxChatsTransport> transport_;
  CurrentAccount account_;
  OpenNewTab open_new_tab_;
  std::vector<Chat> chats_;
  std::set<std::string> pin_requests_;
  std::optional<Chat> menu_chat_;
  Projects menu_projects_;
  std::string menu_current_project_;
  int menu_command_ = 0;
  uint64_t menu_generation_ = 0;
  bool retired_ = false;
  std::optional<ChatUndo> undo_;
  base::OneShotTimer undo_expiry_;
  base::RepeatingClosureList undo_changed_;
  std::unique_ptr<ui::SimpleMenuModel> model_;
  std::unique_ptr<ui::SimpleMenuModel> move_model_;
  std::unique_ptr<ActionMenu> runner_;
  base::WeakPtrFactory<AuxChatActions> weak_{this};
};
}  // namespace aux
#endif
