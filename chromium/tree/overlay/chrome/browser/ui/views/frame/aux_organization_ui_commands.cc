// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include <algorithm>
#include <limits>
#include <memory>
#include <set>
#include <utility>
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/message_formatter.h"
#include "base/location.h"
#include "base/memory/ptr_util.h"
#include "base/task/single_thread_task_runner.h"
#include "base/timer/timer.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/uuid.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/aux_feature_commands.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "chrome/grit/generated_resources.h"
#include "components/constrained_window/constrained_window_views.h"
#include "ui/base/interaction/element_identifier.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/models/dialog_model.h"
#include "ui/base/models/dialog_model_field.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"
namespace aux {
namespace {
DEFINE_LOCAL_ELEMENT_IDENTIFIER_VALUE(kOrganizationName);
DEFINE_LOCAL_ELEMENT_IDENTIFIER_VALUE(kOrganizationIcon);
class NameDelegate final : public ui::DialogModelDelegate {
 public:
  NameDelegate(bool icon, base::OnceCallback<void(std::u16string, std::u16string)> done)
      : icon_(icon), done_(std::move(done)) {}
  void Accept() {
    std::u16string name;
    base::TrimWhitespace(dialog_model()->GetTextfieldByUniqueId(kOrganizationName)->text(),
                          base::TRIM_ALL, &name);
    std::u16string icon;
    if (icon_) base::TrimWhitespace(dialog_model()->GetTextfieldByUniqueId(kOrganizationIcon)->text(),
                                    base::TRIM_ALL, &icon);
    std::move(done_).Run(std::move(name), std::move(icon));
  }
 private:
  bool icon_;
  base::OnceCallback<void(std::u16string, std::u16string)> done_;
};
// The organization a runner writes to, looked up afresh on every try.
using OwnerGetter = base::RepeatingCallback<organization::OrganizationProfileService*()>;
OwnerGetter OwnerOf(base::WeakPtr<BrowserWindowInterface> browser) {
  return base::BindRepeating([](base::WeakPtr<BrowserWindowInterface> browser) {
    return browser ? organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
        browser->GetProfile()) : nullptr;
  }, std::move(browser));
}
// Owns itself until it has run its operation or given up.
class SettledRunner {
 public:
  SettledRunner(OwnerGetter owner, SettledOrganizationOperation operation,
                organization::OrganizationService::Reply reply)
      : owner_(std::move(owner)), operation_(std::move(operation)),
        reply_(std::move(reply)) {}
  void Try() {
    auto* owner = owner_.Run();
    auto* model = owner ? owner->model() : nullptr;
    // A group whose profile has just loaded reads its file first.
    if (!model && owner && owner->loading()) {
      if (!ready_) {
        ready_ = owner->ObserveReady(base::BindRepeating(&SettledRunner::Retry, weak_.GetWeakPtr()));
        timeout_.Start(FROM_HERE, base::Seconds(15),
            base::BindOnce(&SettledRunner::Finish, weak_.GetWeakPtr(),
                           organization::Error::kBusy));
      }
      return;
    }
    if (!model || model->blocked()) return Finish(organization::Error::kOwnerLost);
    if (model->pending()) {
      if (!settled_) {
        settled_ = model->ObserveSettled(base::BindRepeating(
            &SettledRunner::Retry, weak_.GetWeakPtr()));
        timeout_.Stop();
        timeout_.Start(FROM_HERE, base::Seconds(5),
            base::BindOnce(&SettledRunner::Finish, weak_.GetWeakPtr(),
                           organization::Error::kBusy));
      }
      return;
    }
    organization::Context context{model->snapshot().profile_id,
        owner->owner_generation(), model->snapshot().revision,
        base::Uuid::GenerateRandomV4().AsLowercaseString()};
    auto reply = std::move(reply_);
    auto operation = std::move(operation_);
    delete this;
    std::move(operation).Run(*model, std::move(context), std::move(reply));
  }
 private:
  // Settlement is announced mid-commit; start over once it has unwound.
  void Retry() {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
        base::BindOnce(&SettledRunner::Try, weak_.GetWeakPtr()));
  }
  void Finish(organization::Error error) {
    auto reply = std::move(reply_);
    delete this;
    std::move(reply).Run({error, 0, {}});
  }
  OwnerGetter owner_;
  SettledOrganizationOperation operation_;
  organization::OrganizationService::Reply reply_;
  base::CallbackListSubscription ready_;
  base::CallbackListSubscription settled_;
  base::OneShotTimer timeout_;
  base::WeakPtrFactory<SettledRunner> weak_{this};
};
}  // namespace
void RunWhenOrganizationSettles(base::WeakPtr<BrowserWindowInterface> browser,
                               SettledOrganizationOperation operation,
                               organization::OrganizationService::Reply reply) {
  (new SettledRunner(OwnerOf(std::move(browser)), std::move(operation), std::move(reply)))->Try();
}
void RunOrganizationCommands(base::WeakPtr<BrowserWindowInterface> browser,
    std::vector<organization::Command> commands,
    organization::OrganizationService::Reply reply) {
  CHECK(!commands.empty());
  (new SettledRunner(OwnerOf(std::move(browser)), base::BindOnce(
      [](std::vector<organization::Command> commands, organization::OrganizationService& model,
         organization::Context context, organization::OrganizationService::Reply reply) {
        if (commands.size() == 1)
          model.Execute(std::move(context), std::move(commands.front()), std::move(reply));
        else
          model.ExecuteBatch(std::move(context), std::move(commands), std::move(reply));
      }, std::move(commands)), std::move(reply)))->Try();
}
void RunOrganizationUndo(base::WeakPtr<BrowserWindowInterface> browser, std::string token,
                         organization::OrganizationService::Reply reply) {
  (new SettledRunner(OwnerOf(std::move(browser)), base::BindOnce(
      [](std::string token, organization::OrganizationService& model,
         organization::Context context, organization::OrganizationService::Reply reply) {
        model.Undo(std::move(context), std::move(token), std::move(reply));
      }, std::move(token)), std::move(reply)))->Try();
}
namespace {
using organization::Command;
using organization::CommitResult;
using organization::Entry;
std::string GroupOfWindow(BrowserWindowInterface& browser) {
  return organization::GroupOf(browser.GetProfile()->GetOriginalProfile()->GetPath());
}
void Announce(base::WeakPtr<BrowserWindowInterface> browser, const std::u16string& message,
              const std::string& undo_token = {}) {
  if (auto* window = browser ? AuxOrganizationWindowController::FromBrowser(browser.get()) : nullptr)
    window->AnnounceStatus(message, undo_token);
}
// Whether `entry` has an ancestor among `chosen`: it goes along with that one.
bool ChosenAbove(const organization::Snapshot& snapshot, const std::set<std::string>& chosen,
                 const Entry& entry) {
  for (auto parent = entry.parent_id; !parent.empty();) {
    if (chosen.contains(parent)) return true;
    const auto found = snapshot.entries.find(parent);
    if (found == snapshot.entries.end()) break;
    parent = found->second.parent_id;
  }
  return false;
}
// The chosen entries that move themselves: a tab chosen with its folder goes
// along inside it, in any Space and any data group.
std::vector<std::string> MovingRoots(const organization::Snapshot& snapshot,
                                     const std::vector<std::string>& ids) {
  const std::set<std::string> chosen(ids.begin(), ids.end());
  std::vector<std::string> roots;
  for (const auto& id : ids) {
    const auto found = snapshot.entries.find(id);
    if (found != snapshot.entries.end() && !found->second.archived &&
        !ChosenAbove(snapshot, chosen, found->second) && std::ranges::find(roots, id) == roots.end())
      roots.push_back(id);
  }
  return roots;
}
// Whether a tab can be made again in another data group: the address its
// record holds, under the limits that group's model and sync keep, and the
// page it shows here now when that is longer than any record can hold (a
// large data: URL, whose record kept the address before it).
bool CanCarry(AuxOrganizationWindowController& window, const Entry& tab) {
  constexpr size_t kMaxUrlBytes = 32768;
  if (tab.current_url.empty() || tab.current_url.size() > kMaxUrlBytes ||
      !GURL(tab.current_url).is_valid()) return false;
  auto* live = window.LiveTabForLogicalId(tab.id);
  auto* contents = live ? live->GetContents() : nullptr;
  return !contents || contents->GetLastCommittedURL().spec().size() <= kMaxUrlBytes;
}
// Moves entries into a Space of another data group, which keeps its own
// sign-ins: they are made there, then leave here, their pages closing as Close
// does. A tab that can't be made there (and the rest of its split) stays here,
// out of any folder that leaves, and the status says how many. A step that
// fails takes back the steps before it, newest first, so a failed move leaves
// neither a copy there nor a gap here.
class GroupMove {
 public:
  using Self = std::unique_ptr<GroupMove>;
  static void Start(base::WeakPtr<BrowserWindowInterface> browser, std::vector<std::string> ids,
                    organization::DirectorySpace target) {
    auto self = base::WrapUnique(new GroupMove(browser, base::UTF8ToUTF16(target.name)));
    auto* window = browser ? AuxOrganizationWindowController::FromBrowser(browser.get()) : nullptr;
    auto* owner = browser ? organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
        browser->GetProfile()) : nullptr;
    auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
    if (!window || !owner || !owner->model() || !manager) return Fail(std::move(self));
    const auto& snapshot = owner->model()->snapshot();
    const auto roots = MovingRoots(snapshot, ids);
    // What stays: every tab under the roots that can't be carried, with its split.
    std::set<std::string> stays;
    const auto find_stays = [&](const auto& find, const std::string& id) -> void {
      const auto& entry = snapshot.entries.at(id);
      if (entry.kind == organization::EntryKind::kTab) {
        if (!CanCarry(*window, entry)) {
          stays.insert(id);
          for (auto& member : window->SplitMembers(id)) stays.insert(std::move(member));
        }
        return;
      }
      for (const auto& child : organization::OrderedChildren(snapshot, entry.space_id, id))
        if (!snapshot.entries.at(child).archived) find(find, child);
    };
    for (const auto& id : roots) find_stays(find_stays, id);
    // Creation commands, parents first: folders get new ids there, keeping
    // their name, icon and open state; tabs keep their address and name and
    // load with that group's sign-ins when opened. Pins stay pins of the
    // target Space.
    const auto copy = [&](const auto& copy, const Entry& entry, const std::string& parent) -> void {
      const bool folder = entry.kind == organization::EntryKind::kFolder;
      if (!folder && stays.contains(entry.id)) {
        ++self->stayed_;
        return;
      }
      Command create;
      create.action = folder ? organization::Action::kCreateFolder : organization::Action::kCreateTab;
      create.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
      create.space_id = organization::IsPinScope(entry.space_id) ? organization::PinScope(target.id)
                                                                  : target.id;
      create.parent_id = parent;
      create.title = entry.title;
      create.index = std::numeric_limits<uint64_t>::max();
      if (!folder) {
        create.url = entry.current_url;
        create.title_mode = entry.title_mode;
      }
      const std::string id = create.id;
      self->commands_.push_back(std::move(create));
      if (!folder) return;
      if (!entry.icon.empty()) {
        Command icon;
        icon.action = organization::Action::kSetFolderIcon;
        icon.id = id;
        icon.icon = entry.icon;
        self->commands_.push_back(std::move(icon));
      }
      if (entry.collapsed) {
        Command collapsed;
        collapsed.action = organization::Action::kSetFolderCollapsed;
        collapsed.id = id;
        collapsed.value = true;
        self->commands_.push_back(std::move(collapsed));
      }
      for (const auto& child : organization::OrderedChildren(snapshot, entry.space_id, entry.id))
        if (const auto& found = snapshot.entries.at(child); !found.archived) copy(copy, found, id);
    };
    for (const auto& id : roots) {
      copy(copy, snapshot.entries.at(id), std::string());
      if (!stays.contains(id)) self->leaving_.push_back(id);
    }
    // Tabs that stay but sit in a folder that leaves come out of it first.
    std::set<std::string> leaving(self->leaving_.begin(), self->leaving_.end());
    for (const auto& id : stays) {
      const auto found = snapshot.entries.find(id);
      if (found != snapshot.entries.end() && !found->second.archived &&
          ChosenAbove(snapshot, leaving, found->second))
        self->unfiled_.push_back(id);
    }
    if (self->commands_.empty()) return Fail(std::move(self));
    const base::FilePath path = organization::GroupPath(target.group);
    manager->LoadProfileByPath(path, false, base::BindOnce(&GroupMove::Loaded, std::move(self)));
  }

 private:
  GroupMove(base::WeakPtr<BrowserWindowInterface> browser, std::u16string name)
      : browser_(std::move(browser)), name_(std::move(name)) {}
  static void Loaded(Self self, Profile* target) {
    self->keep_alive_ = target ? ScopedProfileKeepAlive::TryAcquire(
        target, ProfileKeepAliveOrigin::kAuxOrganizationMove) : nullptr;
    if (!self->keep_alive_) return Fail(std::move(self));
    self->target_ = target->GetWeakPtr();
    auto commands = std::move(self->commands_);
    auto owner = self->TargetOwner();
    (new SettledRunner(std::move(owner), base::BindOnce(
        [](std::vector<Command> commands, organization::OrganizationService& model,
           organization::Context context, organization::OrganizationService::Reply reply) {
          model.ExecuteBatch(std::move(context), std::move(commands), std::move(reply));
        }, std::move(commands)), base::BindOnce(&GroupMove::Copied, std::move(self))))->Try();
  }
  static void Copied(Self self, CommitResult result) {
    if (result.error != organization::Error::kNone) return Fail(std::move(self));
    self->copy_undo_ = std::move(result.undo_token);
    auto* window = self->browser_ ? AuxOrganizationWindowController::FromBrowser(self->browser_.get()) : nullptr;
    auto* owner = self->browser_ ? organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
        self->browser_->GetProfile()) : nullptr;
    if (!window || !owner || !owner->model()) return Fail(std::move(self));
    // Pins never close: they're unpinned on their way out. Tabs that stay
    // leave the folder that goes, for the top of their own list.
    const auto& snapshot = owner->model()->snapshot();
    std::vector<Command> commands;
    for (const auto& id : self->leaving_) {
      const auto found = snapshot.entries.find(id);
      if (found == snapshot.entries.end() || found->second.archived || !organization::IsPin(found->second))
        continue;
      Command move;
      move.action = organization::Action::kMoveEntry;
      move.id = id;
      move.space_id = window->ActiveSpaceId();
      move.index = std::numeric_limits<uint64_t>::max();
      commands.push_back(std::move(move));
    }
    for (const auto& id : self->unfiled_) {
      const auto found = snapshot.entries.find(id);
      if (found == snapshot.entries.end() || found->second.archived) continue;
      Command move;
      move.action = organization::Action::kMoveEntry;
      move.id = id;
      move.space_id = found->second.space_id;
      move.index = std::numeric_limits<uint64_t>::max();
      commands.push_back(std::move(move));
    }
    if (commands.empty()) return Archive(std::move(self));
    auto browser = self->browser_;
    RunOrganizationCommands(browser, std::move(commands), base::BindOnce(&GroupMove::Prepared, std::move(self)));
  }
  static void Prepared(Self self, CommitResult result) {
    if (result.error != organization::Error::kNone) return Fail(std::move(self));
    self->prepare_undo_ = std::move(result.undo_token);
    Archive(std::move(self));
  }
  static void Archive(Self self) {
    auto* window = self->browser_ ? AuxOrganizationWindowController::FromBrowser(self->browser_.get()) : nullptr;
    if (!window) return Fail(std::move(self));
    auto ids = self->leaving_;
    window->ArchiveLogicalEntries(std::move(ids), base::BindOnce(&GroupMove::Archived, std::move(self)));
  }
  static void Archived(Self self, bool archived) {
    if (!archived) return Fail(std::move(self));
    self->Report(self->stayed_
        ? base::i18n::MessageFormatter::FormatWithNamedArgs(
              l10n_util::GetStringUTF16(IDS_AUX_ORG_MOVED_TO_SPACE_PARTIAL),
              "SPACE", self->name_, "STAYED", self->stayed_)
        : l10n_util::GetStringFUTF16(IDS_AUX_ORG_MOVED_TO_SPACE, self->name_));
  }
  // Takes back what was done here, then there, and says the move failed.
  // An undo that can't run leaves its step in place; the status still says so.
  static void Fail(Self self) {
    auto retry = [](Self self, CommitResult) { Fail(std::move(self)); };
    if (!self->prepare_undo_.empty()) {
      auto browser = self->browser_;
      auto token = std::exchange(self->prepare_undo_, std::string());
      return RunOrganizationUndo(browser, std::move(token), base::BindOnce(retry, std::move(self)));
    }
    if (!self->copy_undo_.empty() && self->target_) {
      auto owner = self->TargetOwner();
      auto token = std::exchange(self->copy_undo_, std::string());
      (new SettledRunner(std::move(owner), base::BindOnce(
          [](std::string token, organization::OrganizationService& model,
             organization::Context context, organization::OrganizationService::Reply reply) {
            model.Undo(std::move(context), std::move(token), std::move(reply));
          }, std::move(token)), base::BindOnce(retry, std::move(self))))->Try();
      return;
    }
    self->Report(l10n_util::GetStringFUTF16(IDS_AUX_ORG_MOVE_TO_SPACE_FAILED, self->name_));
  }
  OwnerGetter TargetOwner() const {
    return base::BindRepeating([](base::WeakPtr<Profile> profile) {
      return profile ? organization::OrganizationProfileServiceFactory::GetForProfile(profile.get())
                     : nullptr;
    }, target_);
  }
  void Report(const std::u16string& message) const { Announce(browser_, message); }

  base::WeakPtr<BrowserWindowInterface> browser_;
  std::u16string name_;
  // The creation commands, until they run in the target group.
  std::vector<Command> commands_;
  // Entries that leave this group, and tabs that stay but come out of them.
  std::vector<std::string> leaving_, unfiled_;
  int stayed_ = 0;
  base::WeakPtr<Profile> target_;
  // The target group's profile stays loaded until its save, or its undo, has settled.
  std::unique_ptr<ScopedProfileKeepAlive> keep_alive_;
  std::string copy_undo_, prepare_undo_;
};
}  // namespace
std::vector<SpaceMoveTarget> GetSpaceMoveTargets(BrowserWindowInterface& browser,
                                                 const std::string& id) {
  std::vector<SpaceMoveTarget> targets;
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(browser.GetProfile());
  if (!owner || !owner->model()) return targets;
  const auto& snapshot = owner->model()->snapshot();
  const auto entry = snapshot.entries.find(id);
  if (entry == snapshot.entries.end() || entry->second.archived) return targets;
  const auto directory = organization::ReadSpaceDirectory();
  const std::string group = GroupOfWindow(browser);
  const std::string_view current = organization::ScopeSpace(entry->second.space_id);
  std::vector<std::string> names;
  names.reserve(directory.size());
  for (const auto& space : directory) names.push_back(space.name);
  auto labels = DisambiguateSpaceMenuNames(names);
  auto* profiles = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  for (size_t i = 0; i < directory.size(); ++i) {
    const auto& space = directory[i];
    if (space.group == group && (space.id == current || !snapshot.spaces.contains(space.id)))
      continue;
    // Use the live theme color when loaded, or the cached directory color while deferred.
    auto* profile = space.group == group ? browser.GetProfile()
        : profiles ? profiles->GetProfileByPath(organization::GroupPath(space.group)) : nullptr;
    targets.push_back({space, std::move(labels[i]),
                       profile ? aux_theme::SpaceColor(profile, space.id) : space.color});
  }
  return targets;
}
void MoveOrganizationEntriesToSpace(base::WeakPtr<BrowserWindowInterface> browser,
    std::vector<std::string> ids, organization::DirectorySpace target) {
  auto* window = browser ? AuxOrganizationWindowController::FromBrowser(browser.get()) : nullptr;
  auto* owner = browser ? organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
      browser->GetProfile()) : nullptr;
  if (!window || !owner || !owner->model()) return;
  // A split is one row: every tab of it goes along.
  for (size_t i = 0, count = ids.size(); i < count; ++i)
    for (auto& member : window->SplitMembers(ids[i]))
      if (std::ranges::find(ids, member) == ids.end()) ids.push_back(std::move(member));
  if (target.group != GroupOfWindow(*browser))
    return GroupMove::Start(browser, std::move(ids), std::move(target));
  std::u16string name = base::UTF8ToUTF16(target.name);
  std::vector<organization::Command> commands;
  const auto& snapshot = owner->model()->snapshot();
  for (const auto& id : MovingRoots(snapshot, ids)) {
    const auto found = snapshot.entries.find(id);
    organization::Command move;
    move.action = organization::Action::kMoveEntry;
    move.id = id;
    move.space_id = organization::IsPin(found->second) ? organization::PinScope(target.id) : target.id;
    move.index = std::numeric_limits<uint64_t>::max();
    commands.push_back(std::move(move));
  }
  if (commands.empty()) return;
  RunOrganizationCommands(browser, std::move(commands), base::BindOnce(
      [](base::WeakPtr<BrowserWindowInterface> browser, std::u16string name,
         organization::CommitResult result) {
        if (result.error == organization::Error::kNone)
          Announce(browser, l10n_util::GetStringFUTF16(IDS_AUX_ORG_MOVED_TO_SPACE, name),
                   result.undo_token);
        else
          Announce(browser, OrganizationErrorMessage(result.error));
      }, browser, std::move(name)));
}
std::optional<organization::Context> CaptureOrganizationContext(BrowserWindowInterface& browser) {
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfile(browser.GetProfile());
  auto* model = owner ? owner->model() : nullptr;
  if (!model || model->blocked() || model->pending()) return std::nullopt;
  return organization::Context{model->snapshot().profile_id, owner->owner_generation(),
      model->snapshot().revision, base::Uuid::GenerateRandomV4().AsLowercaseString()};
}
void ShowOrganizationNameDialog(views::View& anchor, std::u16string title,
    std::u16string name, std::optional<std::u16string> icon,
    base::OnceCallback<void(std::u16string, std::u16string)> accept) {
  if (!anchor.GetWidget()) return;
  auto delegate = std::make_unique<NameDelegate>(icon.has_value(), std::move(accept));
  auto* handler = delegate.get();
  auto builder = ui::DialogModel::Builder(std::move(delegate));
  builder.SetTitle(title)
      .AddOkButton(base::BindOnce(&NameDelegate::Accept, base::Unretained(handler)),
          ui::DialogModel::Button::Params().SetLabel(l10n_util::GetStringUTF16(IDS_AUX_SAVE)))
      .AddCancelButton(base::DoNothing())
      .AddTextfield(kOrganizationName, l10n_util::GetStringUTF16(IDS_AUX_NAME_FIELD), name,
          ui::DialogModelTextfield::Params().SetAccessibleName(l10n_util::GetStringUTF16(IDS_AUX_NAME_FIELD)))
      .SetInitiallyFocusedField(kOrganizationName);
  if (icon) builder.AddTextfield(kOrganizationIcon, l10n_util::GetStringUTF16(IDS_AUX_ORG_ICON_FIELD), *icon,
      ui::DialogModelTextfield::Params().SetAccessibleName(l10n_util::GetStringUTF16(IDS_AUX_ORG_ICON_ACCESSIBLE)));
  constrained_window::ShowBrowserModal(builder.Build(), anchor.GetWidget()->GetNativeWindow());
}
std::u16string OrganizationErrorMessage(organization::Error error) {
  using E = organization::Error;
  switch (error) {
    case E::kNone: case E::kReplay: return {};
    case E::kStaleRevision: return l10n_util::GetStringUTF16(IDS_AUX_ORG_ERROR_STALE);
    case E::kBusy: return l10n_util::GetStringUTF16(IDS_AUX_ORG_ERROR_BUSY);
    case E::kProtectedPin: return l10n_util::GetStringUTF16(IDS_AUX_ORG_ERROR_PROTECTED_PIN);
    case E::kCycle: return l10n_util::GetStringUTF16(IDS_AUX_ORG_ERROR_CYCLE);
    case E::kNotEmpty: return l10n_util::GetStringUTF16(IDS_AUX_ORG_ERROR_NOT_EMPTY);
    case E::kOwnerLost: case E::kForeignProfile: return l10n_util::GetStringUTF16(IDS_AUX_ORG_ERROR_PROFILE_CHANGED);
    case E::kStorageRefused: case E::kStorageFailed: case E::kStorageUncertain:
      return l10n_util::GetStringUTF16(IDS_AUX_ORG_ERROR_SAVE_FAILED);
    default: return l10n_util::GetStringUTF16(IDS_AUX_ORG_ERROR_GENERIC);
  }
}
}  // namespace aux
