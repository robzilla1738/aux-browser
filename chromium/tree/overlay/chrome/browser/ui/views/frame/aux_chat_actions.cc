// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_chat_actions.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/time_formatting.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/aux_chat_tab_association.h"
#include "chrome/browser/ui/toasts/api/toast_id.h"
#include "chrome/browser/ui/toasts/toast_controller.h"
#include "chrome/browser/ui/toasts/toast_service.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_confirmation.h"
#include "chrome/grit/aux_library_strings.h"
#include "chrome/grit/generated_resources.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/constrained_window/constrained_window_views.h"
#include "ui/base/base_window.h"
#include "ui/base/clipboard/clipboard_buffer.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "ui/base/interaction/element_identifier.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/models/dialog_model.h"
#include "ui/base/models/dialog_model_field.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/view.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"

namespace aux {
namespace {

enum Command {
  kPin = 1998,
  kUnpin = 1999,
  kRename = 2000,
  kArchive = 2001,
  kBookmark = 2002,
  kMarkRead = 2003,
  kOpenFolder = 2004,
  kCopySessionId = 2005,
  kOpenInNewTab = 2006,
  kDelete = 2007,
  kMoveToProject = 2008,
  kSettle = 2009,
  kResume = 2010,
  kWake = 2011,
  kSnooze = 2012,
  kSnoozeHour = 2013,
  kSnoozeThreeHours = 2014,
  kSnoozeEvening = 2015,
  kSnoozeTomorrow = 2016,
  kSnoozeNextWeek = 2017,
  kSnoozeCustom = 2018,
  kMoveToNoProject = 2100,
  kMoveToProjectFirst = 2101,
  kMoveToProjectLast = 2399,
};

// The Projects the menu can name, one command each.
constexpr size_t kMaxMoveTargets = kMoveToProjectLast - kMoveToProjectFirst + 1;

bool IsMoveTarget(int command) {
  return command >= kMoveToProjectFirst && command <= kMoveToProjectLast;
}

constexpr base::TimeDelta kUndoOfferDuration = base::Seconds(5);

DEFINE_LOCAL_ELEMENT_IDENTIFIER_VALUE(kChatRenameFieldId);

using l10n_util::GetStringUTF16;

// Marks the bookmark folder chats are saved to, wherever it was moved or
// whatever it was renamed to.
constexpr char kTaskFolderKey[] = "aux_task_folder";

// `hour`:00 local time `add_days` calendar days after `now`'s day, stepping
// by calendar day so a daylight saving change does not shift the hour.
base::Time LocalTimeAt(base::Time now, int add_days, int hour) {
  base::Time::Exploded exploded;
  now.LocalExplode(&exploded);
  exploded.hour = hour;
  exploded.minute = 0;
  exploded.second = 0;
  exploded.millisecond = 0;
  base::Time calendar;
  if (!base::Time::FromUTCExploded(exploded, &calendar)) {
    return base::Time();
  }
  (calendar + base::Days(add_days)).UTCExplode(&exploded);
  base::Time result;
  return base::Time::FromLocalExploded(exploded, &result) ? result
                                                          : base::Time();
}

struct SnoozePreset {
  int command;
  int label_id;
  base::Time when;
};

// The quick snooze times from `now`, soonest first. Past times are left out,
// and a minute an earlier preset already offers is not offered twice.
std::vector<SnoozePreset> BuildSnoozePresets(base::Time now) {
  base::Time::Exploded today;
  now.LocalExplode(&today);
  // Days until next Monday (Sunday=0, Monday=1, ..., Saturday=6).
  const int days_to_monday = (8 - today.day_of_week) % 7;
  std::vector<SnoozePreset> all = {
      {kSnoozeHour, IDS_AUX_LIBRARY_SNOOZE_HOUR, now + base::Hours(1)},
      {kSnoozeThreeHours, IDS_AUX_LIBRARY_SNOOZE_THREE_HOURS,
       now + base::Hours(3)},
      {kSnoozeEvening, IDS_AUX_LIBRARY_SNOOZE_EVENING, LocalTimeAt(now, 0, 18)},
      {kSnoozeTomorrow, IDS_AUX_LIBRARY_SNOOZE_TOMORROW,
       LocalTimeAt(now, 1, 9)},
      {kSnoozeNextWeek, IDS_AUX_LIBRARY_SNOOZE_NEXT_WEEK,
       LocalTimeAt(now, days_to_monday ? days_to_monday : 7, 9)}};
  const auto minute = [](const SnoozePreset& preset) {
    return preset.when.InMillisecondsSinceUnixEpoch() / 60000;
  };
  std::ranges::stable_sort(all, {}, minute);
  std::vector<SnoozePreset> presets;
  for (const auto& preset : all) {
    if (preset.when <= now ||
        (!presets.empty() && minute(presets.back()) == minute(preset))) {
      continue;
    }
    presets.push_back(preset);
  }
  return presets;
}

}  // namespace

AuxChatActions::AuxChatActions(BrowserWindowInterface& browser,
                               AuxChatsTransport& transport,
                               CurrentAccount account,
                               OpenNewTab open_new_tab)
    : browser_(browser.GetWeakPtr()),
      profile_(browser.GetProfile()->GetWeakPtr()),
      transport_(&transport),
      account_(std::move(account)),
      open_new_tab_(std::move(open_new_tab)) {
  CHECK(account_ && open_new_tab_);
}

AuxChatActions::~AuxChatActions() {
  Retire();
}

void AuxChatActions::Retire() {
  retired_ = true;
  ResetSpace();
}

// Drops the chats, any open menu, pending pins and the offered undo, and
// every reply still on its way.
void AuxChatActions::ResetSpace() {
  chats_.clear();
  ++menu_generation_;
  weak_.InvalidateWeakPtrs();
  runner_.reset();
  model_.reset();
  move_model_.reset();
  menu_chat_.reset();
  menu_projects_.clear();
  snooze_model_.reset();
  library_menu_ = {};
  pin_requests_.clear();
  undo_expiry_.Stop();
  undo_.reset();
  if (!retired_) {
    undo_changed_.Notify();
  }
}

bool AuxChatActions::ScopeCurrent() const {
  return !retired_ && browser_ && profile_ &&
         browser_->GetProfile() == profile_.get();
}

void AuxChatActions::SetChats(const std::vector<Chat>& chats) {
  chats_ = chats;
}

const Chat* AuxChatActions::Find(const std::string& id) const {
  for (const auto& chat : chats_) {
    if (chat.id == id) {
      return &chat;
    }
  }
  return nullptr;
}

bool AuxChatActions::IsBookmarked(const std::string& id) const {
  if (!ScopeCurrent()) {
    return false;
  }
  const auto account = account_.Run();
  auto* model = BookmarkModelFactory::GetForBrowserContext(profile_.get());
  return account && model && model->loaded() &&
         model->IsBookmarked(ChatURL(*account, id));
}

void AuxChatActions::Bookmark(const std::string& id) {
  if (!ScopeCurrent()) {
    return;
  }
  auto weak = weak_.GetWeakPtr();
  const auto account = account_.Run();
  // Reading the account can retire this window.
  if (!weak || !ScopeCurrent()) {
    return;
  }
  const Chat* chat = Find(id);
  auto* model = BookmarkModelFactory::GetForBrowserContext(profile_.get());
  if (!account || !chat || !model || !model->loaded()) {
    return;
  }
  const GURL url = ChatURL(*account, id);
  if (!url.is_valid() || model->IsBookmarked(url)) {
    return;
  }
  const std::u16string title = chat->title;
  // The folder is known by its mark, whatever it is called now or in the
  // person's language; one made before the mark is known by its first name.
  // Depth first in the bar, then in Other Bookmarks.
  const auto find = [](auto& self, const bookmarks::BookmarkNode* parent,
                       bool legacy) -> const bookmarks::BookmarkNode* {
    if (!parent || !parent->is_folder()) {
      return nullptr;
    }
    for (const auto& child : parent->children()) {
      if (!child->is_folder()) {
        continue;
      }
      std::string mark;
      if (legacy ? child->GetTitle() == u"Aux Tasks"
                 : child->GetMetaInfo(kTaskFolderKey, &mark)) {
        return child.get();
      }
      if (const auto* found = self(self, child.get(), legacy)) {
        return found;
      }
    }
    return nullptr;
  };
  const bookmarks::BookmarkNode* folder = nullptr;
  for (const bool legacy : {false, true}) {
    folder = find(find, model->bookmark_bar_node(), legacy);
    if (!folder) {
      folder = find(find, model->other_node(), legacy);
    }
    if (folder) {
      if (legacy) {
        model->SetNodeMetaInfo(folder, kTaskFolderKey, "1");
      }
      break;
    }
  }
  if (!folder) {
    const bookmarks::BookmarkNode* bar = model->bookmark_bar_node();
    if (!bar) {
      return;
    }
    const bookmarks::BookmarkNode::MetaInfoMap mark{{kTaskFolderKey, "1"}};
    folder = model->AddFolder(bar, bar->children().size(),
                              GetStringUTF16(IDS_AUX_TASKS_FOLDER), &mark);
    // Bookmark observers can retire this window as the folder is added.
    if (!weak || !ScopeCurrent()) {
      return;
    }
  }
  if (folder) {
    model->AddURL(folder, folder->children().size(), title, url);
  }
}

void AuxChatActions::AddLibraryActions() {
  snooze_times_.clear();
  if (!library_menu_.apply) {
    return;
  }
  if (library_menu_.settled) {
    model_->AddItemWithStringId(kResume, IDS_AUX_LIBRARY_MOVE_TO_RECENT);
  } else if (library_menu_.can_settle) {
    model_->AddItemWithStringId(kSettle, IDS_AUX_LIBRARY_SETTLE);
  }
  if (library_menu_.snoozed) {
    model_->AddItemWithStringId(kWake, IDS_AUX_LIBRARY_WAKE_NOW);
  }
  if (library_menu_.can_snooze) {
    snooze_model_ = std::make_unique<ui::SimpleMenuModel>(this);
    const auto presets = BuildSnoozePresets(base::Time::Now());
    for (const auto& preset : presets) {
      snooze_times_.emplace(preset.command, preset.when);
      const std::u16string label = GetStringUTF16(preset.label_id) + u"   " +
                                   base::TimeFormatTimeOfDay(preset.when);
      snooze_model_->AddItem(preset.command, label);
    }
    snooze_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    snooze_model_->AddItemWithStringId(kSnoozeCustom, IDS_AUX_LIBRARY_SNOOZE_CUSTOM);
    model_->AddSubMenu(
        kSnooze,
        GetStringUTF16(library_menu_.snoozed ? IDS_AUX_LIBRARY_CHANGE_REMINDER
                                             : IDS_AUX_LIBRARY_SNOOZE),
        snooze_model_.get());
  }
}

void AuxChatActions::ShowContext(views::View* anchor,
                                 Chat chat,
                                 const gfx::Point& screen,
                                 ui::mojom::MenuSourceType source,
                                 Projects projects,
                                 std::string current_project,
                                 LibraryMenuActions library) {
  if (!ScopeCurrent() || !anchor || !anchor->GetWidget() || chat.id.empty()) {
    return;
  }
  ++menu_generation_;
  menu_command_ = 0;
  runner_.reset();
  model_.reset();
  move_model_.reset();
  snooze_model_.reset();
  menu_chat_ = std::move(chat);
  menu_projects_ = std::move(projects);
  if (menu_projects_.size() > kMaxMoveTargets) {
    menu_projects_.resize(kMaxMoveTargets);
  }
  menu_current_project_ = std::move(current_project);
  library_menu_ = std::move(library);

  model_ = std::make_unique<ui::SimpleMenuModel>(this);
  if (menu_chat_->pinned) {
    model_->AddItemWithStringId(kUnpin, IDS_AUX_CHAT_UNPIN);
  } else {
    model_->AddItemWithStringId(kPin, IDS_AUX_CHAT_PIN);
  }
  AddLibraryActions();
  model_->AddSeparator(ui::NORMAL_SEPARATOR);
  model_->AddItemWithStringId(kRename, IDS_AUX_CHAT_RENAME);
  model_->AddItemWithStringId(kArchive, IDS_AUX_CHAT_ARCHIVE);
  model_->AddItemWithStringId(kDelete, IDS_AUX_CHAT_DELETE);
  model_->AddItemWithStringId(kBookmark, IDS_AUX_CHAT_BOOKMARK);
  model_->AddItemWithStringId(kMarkRead, IDS_AUX_MARK_AS_READ);
  // Shown in a Project too, so the chat can leave it.
  if (!menu_projects_.empty() || !menu_current_project_.empty()) {
    move_model_ = std::make_unique<ui::SimpleMenuModel>(this);
    move_model_->AddCheckItem(kMoveToNoProject,
                              GetStringUTF16(IDS_AUX_LIBRARY_NO_PROJECT));
    move_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    for (size_t i = 0; i < menu_projects_.size(); ++i) {
      move_model_->AddCheckItem(kMoveToProjectFirst + static_cast<int>(i),
                                menu_projects_[i].name);
    }
    model_->AddSubMenuWithStringId(kMoveToProject, IDS_AUX_CHAT_MOVE_TO_PROJECT,
                                   move_model_.get());
  }
  model_->AddSeparator(ui::NORMAL_SEPARATOR);
  model_->AddItemWithStringId(kOpenFolder, IDS_AUX_CHAT_OPEN_FOLDER_IN_FINDER);
  model_->AddItemWithStringId(kCopySessionId, IDS_AUX_CHAT_COPY_SESSION_ID);
  model_->AddSeparator(ui::NORMAL_SEPARATOR);
  model_->AddItemWithStringId(kOpenInNewTab, IDS_AUX_CHAT_OPEN_IN_NEW_TAB);

  runner_ = std::make_unique<ActionMenu>(
      model_.get(),
      base::BindRepeating(&AuxChatActions::OnMenuClosedForGeneration,
                          weak_.GetWeakPtr(), menu_generation_));
  const gfx::Rect trigger = views::IsViewClass<views::ImageButton>(anchor)
                                ? anchor->GetBoundsInScreen()
                                : gfx::Rect(screen, gfx::Size());
  runner_->Run(anchor->GetWidget(), trigger, source);
}

bool AuxChatActions::IsCommandIdEnabled(int command) const {
  if (!ScopeCurrent() || !menu_chat_ || menu_chat_->id.empty()) {
    return false;
  }
  const std::string& id = menu_chat_->id;
  switch (command) {
    case kPin:
    case kUnpin: {
      // The chat as the list knows it now, not as the menu was opened on.
      const Chat* chat = Find(id);
      if (!chat || pin_requests_.contains(id)) {
        return false;
      }
      return command == kPin ? !chat->pinned && chat->can_pin : chat->pinned;
    }
    case kRename:
    case kArchive:
    case kDelete:
    case kMarkRead:
    case kOpenFolder:
    case kCopySessionId:
    case kOpenInNewTab:
    case kMoveToProject:
      return true;
    case kBookmark:
      return !IsBookmarked(id);
    case kSettle:
      return library_menu_.can_settle;
    case kResume:
      return library_menu_.settled;
    case kWake:
      return library_menu_.snoozed;
    case kSnooze:
    case kSnoozeHour:
    case kSnoozeThreeHours:
    case kSnoozeCustom:
      return library_menu_.can_snooze;
    case kSnoozeEvening:
    case kSnoozeTomorrow:
    case kSnoozeNextWeek: {
      // A clock time offered while the menu was open may have passed.
      const auto wake = snooze_times_.find(command);
      return library_menu_.can_snooze && wake != snooze_times_.end() &&
             wake->second > base::Time::Now();
    }
    case kMoveToNoProject:
      return !menu_current_project_.empty();
    default:
      if (IsMoveTarget(command)) {
        const size_t idx = static_cast<size_t>(command - kMoveToProjectFirst);
        return idx < menu_projects_.size() &&
               menu_projects_[idx].id != menu_current_project_;
      }
      return false;
  }
}

bool AuxChatActions::IsCommandIdChecked(int command) const {
  if (command == kMoveToNoProject) {
    return menu_current_project_.empty();
  }
  if (IsMoveTarget(command)) {
    const size_t idx = static_cast<size_t>(command - kMoveToProjectFirst);
    return idx < menu_projects_.size() &&
           menu_projects_[idx].id == menu_current_project_;
  }
  return false;
}

void AuxChatActions::ExecuteCommand(int command, int event_flags) {
  if (IsCommandIdEnabled(command)) {
    menu_command_ = command;
  }
}

void AuxChatActions::OnMenuClosedForGeneration(uint64_t generation) {
  if (generation != menu_generation_ || !menu_chat_) {
    return;
  }
  // The menu is still unwinding: take what it chose now, and let go of the
  // menu and act on the choice once it has returned.
  std::string id = std::exchange(menu_chat_, std::nullopt)->id;
  const int command = std::exchange(menu_command_, 0);
  const auto projects = std::exchange(menu_projects_, {});
  std::string project;
  if (IsMoveTarget(command)) {
    const size_t index = static_cast<size_t>(command - kMoveToProjectFirst);
    if (index < projects.size()) {
      project = projects[index].id;
    }
  }
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](base::WeakPtr<AuxChatActions> owner, uint64_t generation,
             std::string id, int command, std::string project,
             std::string from_project) {
            if (!owner || generation != owner->menu_generation_ ||
                !owner->ScopeCurrent()) {
              return;
            }
            owner->runner_.reset();
            owner->model_.reset();
            owner->move_model_.reset();
            if (command == kMoveToNoProject || !project.empty()) {
              owner->MoveToProject(std::move(id), std::move(project),
                                   std::move(from_project));
            } else if (command) {
              owner->RunCommand(std::move(id), command);
            }
          },
          weak_.GetWeakPtr(), generation, std::move(id), command,
          std::move(project), menu_current_project_));
}

void AuxChatActions::RunCommand(std::string id, int command) {
  if (!ScopeCurrent()) {
    return;
  }
  switch (command) {
    case kSettle:
      library_menu_.apply.Run(LibraryAction::kSettle, base::Time());
      break;
    case kResume:
      library_menu_.apply.Run(LibraryAction::kResume, base::Time());
      break;
    case kWake:
      library_menu_.apply.Run(LibraryAction::kWake, base::Time());
      break;
    case kSnoozeHour:
    case kSnoozeThreeHours:
      // From when it was chosen, not when the menu opened.
      library_menu_.apply.Run(
          LibraryAction::kSnooze,
          base::Time::Now() + base::Hours(command == kSnoozeHour ? 1 : 3));
      break;
    case kSnoozeEvening:
    case kSnoozeTomorrow:
    case kSnoozeNextWeek:
      library_menu_.apply.Run(LibraryAction::kSnooze,
                              snooze_times_.at(command));
      break;
    case kSnoozeCustom:
      ChooseSnoozeTime();
      break;
    case kPin:
      SetPinned(std::move(id), true);
      break;
    case kUnpin:
      SetPinned(std::move(id), false);
      break;
    case kRename:
      Rename(id);
      break;
    case kArchive:
      Archive(id);
      break;
    case kDelete:
      ConfirmDelete(std::move(id));
      break;
    case kBookmark:
      Bookmark(id);
      break;
    case kMarkRead:
      transport_->PerformAction(std::move(id), "mark-read", {},
                                base::DoNothing());
      break;
    case kOpenFolder:
      transport_->PerformAction(std::move(id), "open-folder", {},
                                base::DoNothing());
      break;
    case kCopySessionId: {
      // Writing the clipboard can retire this window's owner: hold the
      // window and profile, and don't touch `this` after the write.
      const auto browser = browser_;
      const auto profile = profile_;
      {
        ui::ScopedClipboardWriter writer(ui::ClipboardBuffer::kCopyPaste);
        writer.WriteText(base::UTF8ToUTF16(id));
      }
      if (!browser || !profile || browser->GetProfile() != profile.get()) {
        break;
      }
      if (auto* service = ToastService::From(browser.get())) {
        if (auto* toasts = service->toast_controller()) {
          ToastParams params(ToastId::kCopiedToClipboard);
          params.body_string_override =
              GetStringUTF16(IDS_AUX_CHAT_SESSION_ID_COPIED);
          toasts->MaybeShowToast(std::move(params));
        }
      }
      break;
    }
    case kOpenInNewTab: {
      // Opening the tab can retire this owner; run a copy.
      auto open = open_new_tab_;
      open.Run(id);
      break;
    }
    default:
      break;
  }
}

void AuxChatActions::Rename(const std::string& id) {
  if (!ScopeCurrent() || id.empty() || !browser_->GetWindow()) {
    return;
  }
  const Chat* chat = Find(id);
  const std::u16string initial = chat ? chat->title : std::u16string();
  ui::DialogModel::Builder builder;
  ui::DialogModel* dialog_model = builder.model();
  auto dialog =
      builder.SetInternalName("AuxRenameChat")
          .SetTitle(GetStringUTF16(IDS_AUX_CHAT_RENAME))
          .SetSubtitle(GetStringUTF16(IDS_AUX_RENAME_DIALOG_SUBTITLE))
          .AddTextfield(
              kChatRenameFieldId, std::u16string(), initial,
              ui::DialogModelTextfield::Params().SetAccessibleName(
                  GetStringUTF16(IDS_AUX_CHAT_NEW_NAME_ACCESSIBLE)))
          .SetInitiallyFocusedField(kChatRenameFieldId)
          .AddOkButton(
              base::BindOnce(
                  [](base::WeakPtr<AuxChatActions> owner,
                     ui::DialogModel* model, std::string chat_id) {
                    if (!owner || !owner->ScopeCurrent() || !model) {
                      return;
                    }
                    std::u16string trimmed;
                    base::TrimWhitespace(
                        model->GetTextfieldByUniqueId(kChatRenameFieldId)
                            ->text(),
                        base::TRIM_ALL, &trimmed);
                    if (trimmed.empty()) {
                      return;
                    }
                    base::DictValue input;
                    input.Set("title", base::UTF16ToUTF8(trimmed));
                    owner->transport_->PerformAction(
                        std::move(chat_id), "rename", std::move(input),
                        base::DoNothing());
                  },
                  weak_.GetWeakPtr(), dialog_model, id),
              ui::DialogModel::Button::Params().SetLabel(
                  GetStringUTF16(IDS_AUX_SAVE)))
          .AddCancelButton(
              base::DoNothing(),
              ui::DialogModel::Button::Params().SetLabel(
                  GetStringUTF16(IDS_AUX_CANCEL)))
          .Build();
  constrained_window::ShowBrowserModal(
      std::move(dialog), browser_->GetWindow()->GetNativeWindow());
}

void AuxChatActions::Archive(const std::string& id) {
  if (!ScopeCurrent() || id.empty()) {
    return;
  }
  const Chat* chat = Find(id);
  const bool was_pinned = chat && chat->pinned;
  ChatUndo undo{id, IDS_AUX_CHAT_ARCHIVED,
                PlanChatUndo(ChatChange::kArchive, was_pinned, {})};
  transport_->PerformAction(id, "archive", {}, Undoable(std::move(undo)));
}

void AuxChatActions::Settle(std::vector<std::string> ids) {
  if (!ScopeCurrent() || ids.empty()) {
    return;
  }
  transport_->SettleChats(
      std::move(ids), /*settled=*/true,
      base::BindOnce(
          [](base::WeakPtr<AuxChatActions> owner,
             AuxChatsTransport::ActionResult result) {
            if (!owner || !owner->ScopeCurrent() || !result.ok() ||
                !result.body || !result.body->is_dict()) {
              return;
            }
            const auto* list = result.body->GetDict().FindList("changed");
            if (!list) {
              return;
            }
            std::vector<std::string> changed;
            for (const auto& item : *list) {
              if (item.is_string()) {
                changed.push_back(item.GetString());
              }
            }
            if (changed.empty()) {
              return;
            }
            auto steps = PlanChatUndo(ChatChange::kSettle, false, {}, changed);
            ChatUndo undo;
            undo.chat_id = changed.front();
            undo.message = changed.size() == 1 ? IDS_AUX_LIBRARY_SETTLED_ONE
                                               : IDS_AUX_LIBRARY_SETTLED_SEVERAL;
            undo.steps = std::move(steps);
            owner->SetUndo(std::move(undo));
          },
          weak_.GetWeakPtr()));
}

void AuxChatActions::ConfirmDelete(std::string id) {
  if (!ScopeCurrent() || !browser_->GetWindow()) {
    return;
  }
  ShowAuxNativeConfirmation(
      browser_->GetWindow()->GetNativeWindow(),
      GetStringUTF16(IDS_AUX_CHAT_DELETE_TITLE),
      GetStringUTF16(IDS_AUX_CHAT_DELETE_BODY),
      GetStringUTF16(IDS_AUX_DELETE), GetStringUTF16(IDS_AUX_CANCEL),
      base::BindOnce(
          [](base::WeakPtr<AuxChatActions> owner, std::string chat_id,
             bool accepted) {
            if (accepted && owner && owner->ScopeCurrent() &&
                !chat_id.empty()) {
              owner->transport_->PerformAction(std::move(chat_id), "delete", {},
                                               base::DoNothing());
            }
          },
          weak_.GetWeakPtr(), std::move(id)));
}

void AuxChatActions::SetPinned(std::string id, bool pinned) {
  if (!ScopeCurrent() || pin_requests_.contains(id)) {
    return;
  }
  const Chat* chat = Find(id);
  if (!chat || (pinned ? !chat->can_pin || chat->pinned : !chat->pinned)) {
    return;
  }
  pin_requests_.insert(id);
  AuxChatsTransport::ActionDone done =
      pinned ? AuxChatsTransport::ActionDone(base::DoNothing())
             : Undoable({id, IDS_AUX_CHAT_UNPINNED,
                         PlanChatUndo(ChatChange::kUnpin, true, {})});
  transport_->PerformAction(
      id, pinned ? "pin" : "unpin", {},
      base::BindOnce(
          [](base::WeakPtr<AuxChatActions> owner, std::string chat_id,
             AuxChatsTransport::ActionDone done,
             AuxChatsTransport::ActionResult result) {
            if (owner) {
              owner->pin_requests_.erase(chat_id);
            }
            std::move(done).Run(std::move(result));
          },
          weak_.GetWeakPtr(), id, std::move(done)));
}

void AuxChatActions::MoveToProject(std::string id,
                                   std::string project_id,
                                   std::string from_project) {
  if (!ScopeCurrent() || id.empty()) {
    return;
  }
  base::DictValue input;
  if (project_id.empty()) {
    input.Set("projectId", base::Value());
  } else {
    input.Set("projectId", project_id);
  }
  ChatUndo undo{id, IDS_AUX_CHAT_MOVED,
                PlanChatUndo(ChatChange::kMoveToProject, false, from_project)};
  transport_->PerformAction(std::move(id), "move-to-project", std::move(input),
                            Undoable(std::move(undo)));
}

AuxChatsTransport::ActionDone AuxChatActions::Undoable(ChatUndo undo) {
  return base::BindOnce(
      [](base::WeakPtr<AuxChatActions> owner, ChatUndo undo,
         AuxChatsTransport::ActionResult result) {
        if (owner && owner->ScopeCurrent() && result.ok() &&
            !undo.steps.empty()) {
          owner->SetUndo(std::move(undo));
        }
      },
      weak_.GetWeakPtr(), std::move(undo));
}

void AuxChatActions::SetUndo(std::optional<ChatUndo> undo) {
  undo_expiry_.Stop();
  if (undo) {
    undo_ = std::move(undo);
    undo_expiry_.Start(FROM_HERE, kUndoOfferDuration,
                       base::BindOnce(&AuxChatActions::SetUndo,
                                      base::Unretained(this),
                                      std::optional<ChatUndo>()));
  } else {
    undo_.reset();
  }
  undo_changed_.Notify();
}

base::CallbackListSubscription AuxChatActions::ObserveUndo(
    base::RepeatingClosure changed) {
  return undo_changed_.Add(std::move(changed));
}

void AuxChatActions::RunUndo() {
  if (!ScopeCurrent() || !undo_) {
    return;
  }
  ChatUndo undo = std::move(*undo_);
  auto weak = weak_.GetWeakPtr();
  // Observers of the undo can retire this owner.
  SetUndo(std::nullopt);
  if (!weak) {
    return;
  }
  RunUndoSteps(std::move(undo.chat_id), std::move(undo.steps));
}

void AuxChatActions::RunUndoSteps(std::string id,
                                  std::vector<ChatUndoStep> steps) {
  if (!ScopeCurrent() || steps.empty()) {
    return;
  }
  ChatUndoStep step = std::move(steps.front());
  steps.erase(steps.begin());
  auto next = base::BindOnce(
      [](base::WeakPtr<AuxChatActions> owner, std::string chat_id,
         std::vector<ChatUndoStep> rest,
         AuxChatsTransport::ActionResult result) {
        if (owner && owner->ScopeCurrent() && result.ok() && !rest.empty()) {
          owner->RunUndoSteps(std::move(chat_id), std::move(rest));
        }
      },
      weak_.GetWeakPtr(), id, std::move(steps));

  if (step.action == "unsettle") {
    transport_->SettleChats(std::move(step.chat_ids), /*settled=*/false,
                            std::move(next));
    return;
  }
  base::DictValue input;
  if (step.action == "move-to-project") {
    if (step.project_id.empty()) {
      input.Set("projectId", base::Value());
    } else {
      input.Set("projectId", step.project_id);
    }
  }
  transport_->PerformAction(std::move(id), std::move(step.action),
                            std::move(input), std::move(next));
}

}  // namespace aux
