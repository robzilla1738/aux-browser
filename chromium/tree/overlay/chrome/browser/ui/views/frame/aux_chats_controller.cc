// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_chats_controller.h"
#include "chrome/browser/ui/views/frame/aux_chat_row.h"
#include <algorithm>
#include <limits>
#include <set>
#include <utility>
#include "base/check.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/strings/escape.h"
#include "base/strings/string_number_conversions.h"
#include "base/uuid.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/browser_process.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/ui/accelerator_table.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/gfx/geometry/point.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/base_window.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/aux/profile_identity.h"
#include "extensions/common/extension.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/aux_chat_tab_owner.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_chat_actions.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_chats_header_actions.h"
#include "chrome/browser/ui/views/frame/aux_chats_section.h"
#include "chrome/browser/ui/views/frame/aux_chats_transport.h"
#include "chrome/browser/ui/views/frame/aux_menu_bar.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
namespace aux {
namespace {
constexpr char kOpenedChatsPref[] = "aux.library.opened_chats";
constexpr char kActivityPref[] = "aux.library.activity";

LibraryDisposition ReadDisposition(const base::DictValue& record) {
  auto time = [&](const char* key) { return static_cast<int64_t>(record.FindDouble(key).value_or(0)); };
  LibraryDisposition state;
  state.settled_at = time("settledAt");
  state.activity_at_settle = time("activityAtSettle");
  state.resumed_at = time("resumedAt");
  state.snoozed_at = time("snoozedAt");
  state.snoozed_until = time("snoozedUntil");
  if (const auto* value = record.FindString("requestId")) state.snoozed_request_id = *value;
  return state;
}
const LibraryChat* FindLibraryChat(const Library& library, const std::string& id) {
  for (const auto* row : LibraryChats(library))
    if (row->chat.id == id) return row;
  return nullptr;
}
bool HasAgent(Profile* profile) {
  auto* registry = extensions::ExtensionRegistry::Get(profile);
  return registry && registry->GetExtensionById(kAgentExtensionId,
      extensions::ExtensionRegistry::EVERYTHING);
}
}  // namespace
// Device-local choices follow the resolved account and Space across windows.
void AuxChatsController::RegisterLocalStatePrefs(PrefRegistrySimple* registry) {
  registry->RegisterDictionaryPref(kActivityPref);
  registry->RegisterDictionaryPref(kOpenedChatsPref);
  registry->RegisterDictionaryPref(kLegacyChatSpacesPref);
  registry->RegisterBooleanPref(kMenuBarItemPref, true);
}

PrefService* AuxChatsController::LibraryPreferences() const {
  return ScopeCurrent() ? profile_->GetPrefs() : nullptr;
}

std::string AuxChatsController::ActivityAccount() const {
  if (!ScopeCurrent() || profile_->IsOffTheRecord() || !transport_->account_id()) return {};
  return base::NumberToString(*transport_->account_id()) + ":" +
         profile_->GetPrefs()->GetString("aux.account_user_id") + ":" + space_id_;
}
std::map<std::string, LibraryDisposition> AuxChatsController::Dispositions() const {
  std::map<std::string, LibraryDisposition> result;
  if (!library_ || library_account_.empty() || library_account_ != ActivityAccount()) return result;
  const auto* records = g_browser_process->local_state()->GetDict(kActivityPref).FindDict(library_account_);
  if (records) {
    for (const auto [id, value] : *records)
      if (const auto* record = value.GetIfDict()) result.emplace(id, ReadDisposition(*record));
  }
  return result;
}
std::u16string GetNewChatShortcutHelp() {
  ui::Accelerator accelerator;
  if (!GetAcceleratorForCommandId(IDC_AUX_OPEN_NEW_CHAT, &accelerator)) {
    return {};
  }
  return accelerator.GetShortcutText();
}
AuxChatsController::AuxChatsController(BrowserWindowInterface& browser,
    BookmarkTabAssociations& bookmarks, std::u16string shortcut_help,
    Changed changed)
    : browser_(browser.GetWeakPtr()), profile_(browser.GetProfile()->GetWeakPtr()),
      model_(browser.GetTabStripModel()), changed_(std::move(changed)) {
  CHECK(model_ && changed_ && profile_->GetPrefs());
  auto weak = weak_.GetWeakPtr();
  transport_ = std::make_unique<AuxChatsTransport>(browser,
      base::BindRepeating(&AuxChatsController::ChatsUpdated, weak));
  // Both action owners use the same actual transport and current account
  // selector as the region feed, including the source display-index fallback.
  auto account = base::BindRepeating([](base::WeakPtr<AuxChatsController> owner)
      -> std::optional<int> {
    return owner ? owner->CurrentAccount() : std::nullopt;
  }, weak);
  auto classify = base::BindRepeating([](base::WeakPtr<AuxChatsController> owner)
      -> std::optional<AuxChatTabOwner::Classification> {
    if (!owner || !owner->ScopeCurrent()) return std::nullopt;
    return AuxChatTabOwner::Classification{
        .agent_installed = owner->agent_installed_,
        .suppress_auto_expansion = owner->applying_snapshot_};
  }, weak);
  tabs_ = std::make_unique<AuxChatTabOwner>(browser, *model_, bookmarks,
      account, std::move(classify), AuxChatTabOwner::SourceEffects{
          .expand_chats = base::BindRepeating(&AuxChatsController::ExpandChats, weak)},
      base::BindRepeating(&AuxChatsController::ProjectionChanged, weak));
  actions_ = std::make_unique<AuxChatActions>(browser, *transport_, account,
      base::BindRepeating(&AuxChatsController::OpenInNewTab, weak));
  header_actions_ = std::make_unique<AuxChatsHeaderActions>(browser, *transport_);
  activity_prefs_.Init(g_browser_process->local_state());
  for (const char* pref : {kActivityPref, kOpenedChatsPref})
    activity_prefs_.Add(pref, base::BindRepeating(
      [](AuxChatsController* owner) { owner->library_changed_.Notify(); }, base::Unretained(this)));
  activity_prefs_.Add(kMenuBarItemPref, base::BindRepeating(
      &AuxChatsController::UpdateMenuBarWatch, base::Unretained(this)));
  binding_changed_ = ObserveProfileCookieBindingChanged(profile_.get(), base::BindRepeating(
      [](base::WeakPtr<AuxChatsController> owner) {
        if (!owner || !owner->ScopeCurrent()) return;
        owner->library_.reset();
        owner->library_account_.clear();
        if (!owner->library_changed_.empty()) {
          owner->transport_->WatchLibrary(base::BindRepeating(&AuxChatsController::LibraryUpdated, owner));
          owner->library_changed_.Notify();
        }
      }, weak));
  // The Library's feed is read only while the Library shows it.
  library_changed_.set_removal_callback(base::BindRepeating(
      [](base::WeakPtr<AuxChatsController> owner) {
        if (owner && owner->library_changed_.empty())
          owner->transport_->WatchLibrary({});
      }, weak));
  AuxChatsSection::Actions section_actions;
  section_actions.new_chat = base::BindRepeating(&AuxChatsController::SelectNewChat, weak);
  section_actions.selected = base::BindRepeating(&AuxChatsController::Select, weak);
  section_actions.rename = base::BindRepeating(&AuxChatsController::Rename, weak);
  section_actions.archive = base::BindRepeating(&AuxChatsController::Archive, weak);
  section_actions.context = base::BindRepeating(&AuxChatsController::ShowContext, weak);
  section_actions.all_chats = base::BindRepeating(&AuxChatsController::ShowAll, weak);
  section_actions.section_context = base::BindRepeating(
      &AuxChatsController::ShowHeaderContext, weak);
  unmounted_section_ = std::make_unique<AuxChatsSection>(*profile_->GetPrefs(),
      std::move(section_actions), std::move(shortcut_help));
  section_tracker_.SetTrackEntireViewHierarchy(true);
  section_tracker_.SetView(unmounted_section_.get());
  // A genuine region teardown can destroy the view before its controller.
  section_tracker_.SetIsDeletingCallback(
      base::BindOnce(&AuxChatsController::Retire, weak));
  if (auto* registry = extensions::ExtensionRegistry::Get(profile_.get()))
    registry_.Observe(registry);
  agent_installed_ = HasAgent(profile_.get());
  model_->AddObserver(this);
}
AuxChatsController::~AuxChatsController() { Retire(); }
bool AuxChatsController::ScopeCurrent() const {
  return !retired_ && browser_ && profile_ && model_ &&
      browser_->GetProfile() == profile_.get() &&
      browser_->GetTabStripModel() == model_;
}
std::optional<int> AuxChatsController::CurrentAccount() const {
  return ScopeCurrent() ? std::optional<int>(ChatAccountForProfile(*profile_))
                        : std::nullopt;
}
std::unique_ptr<AuxChatsSection> AuxChatsController::TakeSection() {
  CHECK(!started_ && unmounted_section_);
  return std::move(unmounted_section_);
}
AuxChatsSection* AuxChatsController::section() {
  return static_cast<AuxChatsSection*>(section_tracker_.view());
}
AuxChatTabOwner& AuxChatsController::tabs() { return *tabs_; }
void AuxChatsController::Start() {
  if (!ScopeCurrent() || started_) return;
  CHECK(!unmounted_section_ && section() && section()->parent());
  started_ = true;
  auto weak = weak_.GetWeakPtr();
  if (auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get())) {
    space_id_ = window->ActiveSpaceId();
    space_changed_ = window->ObserveWindowState(
        base::BindRepeating(&AuxChatsController::OnSpaceChanged, weak));
  }
  tabs_->Reconcile();
  if (!weak || !ScopeCurrent()) return;
  if (agent_installed_) transport_->Start();
  UpdateMenuBarWatch();
}
void AuxChatsController::OnSpaceChanged() {
  if (!ScopeCurrent() || !started_) return;
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  if (!window || space_id_ == window->ActiveSpaceId()) return;
  // Cancel pending actions, pages of results and callbacks before notifying
  // any observers. This also fences replies after an A -> B -> A switch.
  transport_->Stop();
  space_id_ = window->ActiveSpaceId();
  AuxMenuBarItem::Get().Withdraw(this);
  library_.reset();
  library_account_.clear();
  marking_read_.clear();
  actions_->ResetSpace();
  has_snapshot_ = false;
  auto weak = weak_.GetWeakPtr();
  ChatsUpdated({});
  if (!weak || !ScopeCurrent()) return;
  library_changed_.Notify();
  if (weak && ScopeCurrent() && agent_installed_) transport_->Start();
}
void AuxChatsController::Refresh() {
  if (ScopeCurrent() && started_) transport_->Refresh();
}
void AuxChatsController::Retire() {
  if (retired_) return;
  retired_ = true;
  weak_.InvalidateWeakPtrs();
  AuxMenuBarItem::Get().Withdraw(this);
  space_changed_ = {};
  binding_changed_ = {};
  activity_prefs_.RemoveAll();
  registry_.Reset();
  StopObservingAll(this);
  transport_->Stop();
  header_actions_->Retire();
  actions_->Retire();
  tabs_->Retire();
  if (auto* view = section()) view->PauseProfileObservation();
  model_ = nullptr;
}
void AuxChatsController::ChatsUpdated(const std::vector<Chat>& chats) {
  if (!ScopeCurrent() || !section()) return;
  // The feed repeats itself every second; an unchanged list must not re-lay
  // out the window.
  if (std::exchange(has_snapshot_, true) && chats == chats_) {
    // A window shown again over a chat that finished meanwhile still reads it.
    MarkShownChatRead();
    return;
  }
  chats_ = chats;
  auto weak = weak_.GetWeakPtr();
  const bool previous = std::exchange(applying_snapshot_, true);
  UpdateKnownChats();
  section()->SetChats(chats_);
  if (!weak || !ScopeCurrent() || !section()) return;
  std::vector<std::string> ids;
  ids.reserve(chats_.size());
  for (const auto& chat : chats_) ids.push_back(chat.id);
  // SetChats owns the original nested snapshot-suppression scope and calls
  // ProjectionChanged after reconciling actual task associations.
  tabs_->SetChats(ids);
  if (!weak) return;
  applying_snapshot_ = previous;
  chats_changed_.Notify();
  if (weak) MarkShownChatRead();
}
void AuxChatsController::LibraryUpdated(const Library& library) {
  const std::string account = ActivityAccount();
  if (!ScopeCurrent() || (library_account_ == account && library_ == library)) return;
  library_ = library;
  library_account_ = account;
  UpdateKnownChats();
  auto weak = weak_.GetWeakPtr();
  ReconcileDispositions();
  if (!weak || !ScopeCurrent()) return;
  library_changed_.Notify();
  if (weak) MarkShownChatRead();
}
void AuxChatsController::MarkShownChatRead() {
  if (!ScopeCurrent() || !selected_chat_ || !AuxWindowShown(browser_.get())) return;
  const std::string& id = *selected_chat_;
  std::optional<ChatStatus> status;
  const auto find = [&](const Chat& chat) {
    if (chat.id == id) status = chat.status;
  };
  for (const auto& chat : chats_) find(chat);
  if (!status && library_) {
    if (const auto* row = FindLibraryChat(*library_, id)) find(row->chat);
  }
  // The daemon keeps done and failed until they are seen.
  if (status != ChatStatus::kFinishedUnread && status != ChatStatus::kError) {
    marking_read_.erase(id);
    return;
  }
  if (!marking_read_.insert(id).second) return;
  transport_->PerformAction(id, "mark-read", {}, base::BindOnce(
      [](base::WeakPtr<AuxChatsController> owner, std::string id,
         AuxChatsTransport::ActionResult) {
        if (!owner || !owner->ScopeCurrent()) return;
        owner->marking_read_.erase(id);
        // Read it back now rather than at the next poll, so the dot goes at once.
        owner->transport_->Refresh();
      }, weak_.GetWeakPtr(), id));
}
void AuxChatsController::UpdateKnownChats() {
  std::vector<Chat> known = chats_;
  if (library_) {
    std::set<std::string> ids;
    for (const auto& chat : known) ids.insert(chat.id);
    for (const auto* row : LibraryChats(*library_))
      if (ids.insert(row->chat.id).second) known.push_back(row->chat);
  }
  actions_->SetChats(known);
}
base::CallbackListSubscription AuxChatsController::ObserveLibrary(
    base::RepeatingClosure changed) {
  auto subscription = library_changed_.Add(std::move(changed));
  if (ScopeCurrent())
    transport_->WatchLibrary(base::BindRepeating(&AuxChatsController::LibraryUpdated,
                                                 weak_.GetWeakPtr()));
  return subscription;
}
std::vector<std::string> AuxChatsController::OpenedChats() const {
  std::vector<std::string> result;
  const auto account = ActivityAccount();
  if (account.empty()) return result;
  const auto* list = g_browser_process->local_state()->GetDict(kOpenedChatsPref).FindList(account);
  if (list) {
    for (const auto& item : *list)
      if (item.is_string()) result.push_back(item.GetString());
  }
  return result;
}

std::unique_ptr<AuxChatRow> AuxChatsController::MakeLibraryRow(const Chat& chat,
                                                               std::u16string_view query) {
  auto weak = weak_.GetWeakPtr();
  auto select = base::BindRepeating(&AuxChatsController::Select, weak);
  if (!chat.match_turn.empty() && !query.empty()) {
    const std::string location = "?turnId=" + base::EscapeQueryParamValue(chat.match_turn, false) +
        "&role=" + chat.match_role + "&q=" + base::EscapeQueryParamValue(base::UTF16ToUTF8(query), false);
    select = base::BindRepeating([](base::WeakPtr<AuxChatsController> self,
                                    const std::string& account, const std::string& location,
                                    const std::string& id) {
      if (self && !account.empty() && self->ActivityAccount() == account)
        self->tabs_->Select(id, location);
    }, weak, ActivityAccount(), location);
  }
  auto row = std::make_unique<AuxChatRow>(
      chat, std::move(select),
      base::BindRepeating(&AuxChatsController::Rename, weak),
      base::BindRepeating(&AuxChatsController::Archive, weak),
      base::BindRepeating(&AuxChatsController::ShowLibraryContext, weak));
  row->SetIntent(base::BindRepeating(&AuxChatsController::WarmChat, weak),
                 base::BindRepeating(&AuxChatsController::CoolChat, weak));
  return row;
}
bool AuxChatsController::CanSettle(const std::string& id) const {
  if (!ScopeCurrent() || !library_ || library_account_.empty() ||
      library_account_ != ActivityAccount()) return false;
  const auto* row = FindLibraryChat(*library_, id);
  if (!row || !CanSettleLibraryChat(*row)) return false;
  const auto dispositions = Dispositions();
  const auto disposition = dispositions.find(id);
  const auto shelf = ClassifyLibraryChat(*row,
      disposition == dispositions.end() ? LibraryDisposition() : disposition->second,
      base::Time::Now().InMillisecondsSinceUnixEpoch()).shelf;
  return shelf != LibraryShelf::kSettled && shelf != LibraryShelf::kSnoozed;
}
void AuxChatsController::SettleChats(const std::vector<std::string>& ids) {
  std::vector<std::string> settle;
  for (const auto& id : ids)
    if (CanSettle(id) && !std::ranges::contains(settle, id)) settle.push_back(id);
  if (!settle.empty()) actions_->Settle(std::move(settle));
}
void AuxChatsController::WarmChat(const std::string& id) {
  if (ScopeCurrent() && started_) tabs_->Warm(id);
}
void AuxChatsController::CoolChat(const std::string& id) {
  if (ScopeCurrent() && started_) tabs_->Cool(id);
}
void AuxChatsController::OpenProject(const std::string& project_id) {
  if (ScopeCurrent() && !project_id.empty())
    OpenAccountRoute(*browser_, "/projects/" + base::EscapeAllExceptUnreserved(project_id));
}
void AuxChatsController::OpenNewProject() {
  if (ScopeCurrent()) OpenAccountRoute(*browser_, "/projects?mode=create");
}
void AuxChatsController::OpenContinueInAux() {
  if (ScopeCurrent()) aux::OpenContinueInAux(*browser_);
}
void AuxChatsController::OpenNewChatPickingProject() {
  if (ScopeCurrent()) OpenAccountRoute(*browser_, "/tasks/new?pick=project");
}
void AuxChatsController::OpenNewChatInProject(const std::string& project_id) {
  if (ScopeCurrent() && !project_id.empty())
    OpenAccountRoute(*browser_, "/tasks/new?projectId=" +
                                    base::EscapeQueryParamValue(project_id, /*use_plus=*/false));
}
void AuxChatsController::AddProjectFolderToTabs(const LibraryProject& project) {
  if (!ScopeCurrent() || !transport_->account_id() || project.id.empty()) return;
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  if (!window || window->ActiveSpaceId().empty()) return;

  organization::Command folder;
  folder.action = organization::Action::kCreateFolder;
  folder.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  folder.space_id = window->ActiveSpaceId();
  folder.title = base::UTF16ToUTF8(project.name);
  folder.index = std::numeric_limits<uint64_t>::max();

  organization::Command tab;
  tab.action = organization::Action::kCreateTab;
  tab.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  tab.space_id = folder.space_id;
  tab.parent_id = folder.id;
  tab.title = folder.title;
  const GURL dashboard(std::string("chrome-extension://") + kAgentExtensionId +
      "/main.html#/u/" + base::NumberToString(*transport_->account_id()) +
      "/projects/" + base::EscapeAllExceptUnreserved(project.id));
  tab.url = AuxLibraryTabURL(dashboard).spec();
  RunOrganizationCommands(browser_, {std::move(folder), std::move(tab)}, base::BindOnce(
      [](base::WeakPtr<AuxChatsController> self, organization::CommitResult result) {
        if (!self || !self->ScopeCurrent() || result.error == organization::Error::kNone)
          return;
        if (auto* window = AuxOrganizationWindowController::FromBrowser(self->browser_.get()))
          window->AnnounceStatus(OrganizationErrorMessage(result.error));
      }, weak_.GetWeakPtr()));
}
std::unique_ptr<AuxChatRow> AuxChatsController::MakeRow(const Chat& chat) {
  auto weak = weak_.GetWeakPtr();
  return std::make_unique<AuxChatRow>(
      chat, base::BindRepeating(&AuxChatsController::Select, weak),
      base::BindRepeating(&AuxChatsController::Rename, weak),
      base::BindRepeating(&AuxChatsController::Archive, weak),
      base::BindRepeating(&AuxChatsController::ShowContext, weak));
}
base::CallbackListSubscription AuxChatsController::ObserveChats(
    base::RepeatingClosure changed) {
  return chats_changed_.Add(std::move(changed));
}
void AuxChatsController::ProjectionChanged() {
  if (!ScopeCurrent() || !section()) return;
  auto weak = weak_.GetWeakPtr();
  const auto selected = tabs_->SelectedChat();
  if (!weak || !ScopeCurrent() || !section()) return;
  section()->SetSelectedChat(selected);
  if (!weak || !ScopeCurrent() || !section()) return;
  if (selected_chat_ != selected) {
    selected_chat_ = selected;
    const auto account = ActivityAccount();
    if (selected && !account.empty() && !applying_snapshot_ && AuxWindowShown(browser_.get())) {
      ScopedDictPrefUpdate update(g_browser_process->local_state(), kOpenedChatsPref);
      auto* list = update->EnsureList(account);
      list->EraseValue(base::Value(*selected));
      list->Insert(list->begin(), base::Value(*selected));
      if (list->size() > 64) list->erase(list->begin() + 64, list->end());
    }
    if (!weak || !ScopeCurrent()) return;
    library_changed_.Notify();
    if (!weak || !ScopeCurrent() || !section()) return;
    MarkShownChatRead();
    if (!weak || !ScopeCurrent() || !section()) return;
  }
  section()->SetNewChatRepresentedTab(tabs_->represented_new_chat(),
                                     tabs_->represented_new_chat_active());
  if (weak && ScopeCurrent()) changed_.Run();
}
void AuxChatsController::ExpandChats() {
  if (ScopeCurrent() && section()) section()->ExpandFromTaskAssociation();
}
void AuxChatsController::Select(const std::string& id) {
  if (ScopeCurrent()) tabs_->Select(id);
}
void AuxChatsController::SelectNewChat() {
  if (ScopeCurrent()) tabs_->SelectNewChat();
}
void AuxChatsController::OpenInNewTab(const std::string& id) {
  if (ScopeCurrent()) tabs_->OpenInNewTab(id);
}
void AuxChatsController::Rename(const std::string& id) {
  if (!ScopeCurrent()) return;
  auto weak = weak_.GetWeakPtr();
  tabs_->SettleForRename(id);
  if (weak && ScopeCurrent()) actions_->Rename(id);
}
void AuxChatsController::Archive(const std::string& id) {
  if (ScopeCurrent()) actions_->Archive(id);
}
void AuxChatsController::ShowContext(views::View* anchor, Chat chat, const gfx::Point& screen,
                                    ui::mojom::MenuSourceType source) {
  if (ScopeCurrent()) actions_->ShowContext(anchor, std::move(chat), screen, source);
}
void AuxChatsController::ShowLibraryContext(views::View* anchor, Chat chat,
                                            const gfx::Point& screen,
                                            ui::mojom::MenuSourceType source) {
  if (!ScopeCurrent()) return;
  AuxChatActions::Projects projects;
  std::string current;
  LibraryMenuActions menu;
  if (library_ && library_account_ == ActivityAccount()) {
    for (const auto& project : library_->projects) projects.push_back({project.id, project.name});
    if (const auto* row = FindLibraryChat(*library_, chat.id)) {
      current = row->project_id;
      if (!library_account_.empty()) {
        const auto placement = ClassifyLibraryChat(*row, Dispositions()[chat.id],
            base::Time::Now().InMillisecondsSinceUnixEpoch());
        menu.settled = placement.shelf == LibraryShelf::kSettled;
        menu.snoozed = placement.shelf == LibraryShelf::kSnoozed;
        menu.can_settle = !menu.settled && !menu.snoozed && CanSettleLibraryChat(*row);
        menu.can_snooze = CanSnoozeLibraryChat(*row);
        menu.apply = base::BindRepeating(&AuxChatsController::ApplyLibraryAction,
            weak_.GetWeakPtr(), library_account_, chat.id);
      }
    }
  }
  actions_->ShowContext(anchor, std::move(chat), screen, source, std::move(projects),
                        std::move(current), std::move(menu));
}
void AuxChatsController::ApplyLibraryAction(const std::string& account, const std::string& id,
                                            LibraryAction action, base::Time wake) {
  if (!library_ || account != library_account_ || account != ActivityAccount()) return;
  const auto* row = FindLibraryChat(*library_, id);
  if (!row) return;
  const auto now = base::Time::Now();
  const auto at = now.InMillisecondsSinceUnixEpoch();
  const auto previous = Dispositions()[id];
  const auto shelf = ClassifyLibraryChat(*row, previous, at).shelf;
  base::DictValue record;
  switch (action) {
    case LibraryAction::kSettle:
      // The daemon keeps a settle, for every window and the menu bar, and
      // unsettles the chat when it runs, asks or fails again.
      if (shelf == LibraryShelf::kSettled || shelf == LibraryShelf::kSnoozed ||
          !CanSettleLibraryChat(*row)) return;
      actions_->Settle({id});
      return;
    case LibraryAction::kResume:
      if (shelf != LibraryShelf::kSettled) return;
      // The daemon's settle, and the one this device makes on its own after a
      // quiet week, both give way.
      if (row->settled) transport_->SettleChats({id}, false, base::DoNothing());
      record.Set("resumedAt", static_cast<double>(at));
      break;
    case LibraryAction::kSnooze:
      if (!CanSnoozeLibraryChat(*row) || wake <= now) return;
      record.Set("snoozedAt", static_cast<double>(at));
      record.Set("snoozedUntil", static_cast<double>(wake.InMillisecondsSinceUnixEpoch()));
      if (!row->pending_request_id.empty()) record.Set("requestId", row->pending_request_id);
      break;
    case LibraryAction::kWake:
      if (shelf != LibraryShelf::kSnoozed) return;
      record.Set("snoozedAt", static_cast<double>(previous.snoozed_at));
      record.Set("snoozedUntil", static_cast<double>(at));
      break;
  }
  ScopedDictPrefUpdate update(g_browser_process->local_state(), kActivityPref);
  update->EnsureDict(account)->Set(id, std::move(record));
}

void AuxChatsController::ReconcileDispositions() {
  // Commit the edge once. Answering a new question cannot put an already woken chat back to sleep.
  const auto states = Dispositions();
  if (states.empty()) return;
  const int64_t now = base::Time::Now().InMillisecondsSinceUnixEpoch();
  ScopedDictPrefUpdate update(g_browser_process->local_state(), kActivityPref);
  for (const auto* row : LibraryChats(*library_)) {
    const auto it = states.find(row->chat.id);
    if (it == states.end()) continue;
    const auto& state = it->second;
    const auto shelf = ClassifyLibraryChat(*row, state, now).shelf;
    if (state.snoozed_until > now && shelf != LibraryShelf::kSnoozed) {
      auto* record = update->FindDict(library_account_)->FindDict(row->chat.id);
      record->Set("snoozedUntil", static_cast<double>(now));
      record->Remove("requestId");
    } else if (state.settled_at && shelf != LibraryShelf::kSettled) {
      update->FindDict(library_account_)->Remove(row->chat.id);
    }
  }
}

void AuxChatsController::UpdateMenuBarWatch() {
  if (!ScopeCurrent()) return;
  // A private window's account is the main profile's, which reports it.
  const bool watch = started_ && agent_installed_ && transport_->running() &&
                     !profile_->IsOffTheRecord() &&
                     g_browser_process->local_state()->GetBoolean(kMenuBarItemPref);
  if (watch == watching_menu_bar_) return;
  watching_menu_bar_ = watch;
  if (!watch) {
    transport_->WatchMenuBar({});
    AuxMenuBarItem::Get().Withdraw(this);
    return;
  }
  transport_->WatchMenuBar(base::BindRepeating(&AuxChatsController::MenuBarUpdated,
                                               weak_.GetWeakPtr()));
}

void AuxChatsController::MenuBarUpdated(int account, const MenuBarFeed* feed) {
  if (!ScopeCurrent() || !watching_menu_bar_ || !feed) {
    AuxMenuBarItem::Get().Withdraw(this);
    return;
  }
  auto weak = weak_.GetWeakPtr();
  AuxMenuBarItem::Actions actions{
      .refresh = base::BindRepeating(
          [](base::WeakPtr<AuxChatsController> owner) {
            if (owner && owner->ScopeCurrent()) owner->transport_->Refresh();
          }, weak),
      // As a Library row opens it: the chat's tab, or a new one, then the window.
      .open = base::BindRepeating(
          [](base::WeakPtr<AuxChatsController> owner, int account, const std::string& id) {
            if (!owner || !owner->ScopeCurrent() || owner->CurrentAccount() != account) return;
            owner->tabs_->Select(id);
            if (owner && owner->ScopeCurrent()) owner->browser_->GetWindow()->Show();
          }, weak, account),
      .resolve = base::BindRepeating(
          [](base::WeakPtr<AuxChatsController> owner, int account, const std::string& id,
             const std::string& popover, const std::string& action) {
            if (!owner || !owner->ScopeCurrent() || owner->CurrentAccount() != account) return;
            base::DictValue input;
            input.Set("popoverId", popover);
            input.Set("actionId", action);
            owner->transport_->PerformAction(id, "resolve-popover-action", std::move(input),
                                             base::DoNothing());
          }, weak, account),
      .context_command = base::BindRepeating(
          [](base::WeakPtr<AuxChatsController> owner, int account,
             const std::string& command) {
            if (!owner || !owner->ScopeCurrent() || owner->CurrentAccount() != account)
              return;
            base::DictValue input;
            input.Set("command", command);
            owner->transport_->PerformAction("", "context-menu", std::move(input),
                                             base::DoNothing());
          }, weak, account),
      .frontmost = base::BindRepeating(
          [](base::WeakPtr<AuxChatsController> owner) {
            return owner && owner->ScopeCurrent() &&
                   GetLastActiveBrowserWindowInterfaceWithAnyProfile() == owner->browser_.get();
          }, weak)};
  AuxMenuBarItem::Get().Report(this, account, *feed, std::move(actions));
}

void AuxChatsController::ShowHeaderContext(views::View* anchor,
                                          const ui::MouseEvent& event) {
  if (ScopeCurrent()) header_actions_->ShowContext(anchor, event);
}
void AuxChatsController::ShowAll() {
  if (ScopeCurrent()) ShowAllChats(*browser_);
}
const ChatUndo* AuxChatsController::undo() const {
  return ScopeCurrent() ? actions_->undo() : nullptr;
}
base::CallbackListSubscription AuxChatsController::ObserveUndo(base::RepeatingClosure changed) {
  return actions_->ObserveUndo(std::move(changed));
}
void AuxChatsController::Undo() {
  if (ScopeCurrent()) actions_->RunUndo();
}
void AuxChatsController::SearchChats(const std::u16string& query, SearchDone done) {
  // The Library lists up to 50 chats per Project; a search shows as many.
  constexpr int kSearchLimit = 50;
  if (!ScopeCurrent() || !started_) { std::move(done).Run(std::nullopt); return; }
  transport_->SearchChats(base::UTF16ToUTF8(query), kSearchLimit, std::move(done));
}
void AuxChatsController::UpdateAgentState() {
  if (!ScopeCurrent()) return;
  const bool installed = HasAgent(profile_.get());
  if (installed == agent_installed_) return;
  agent_installed_ = installed;
  auto weak = weak_.GetWeakPtr();
  if (installed && started_) transport_->Start();
  else transport_->Stop();
  if (!weak || !ScopeCurrent()) return;
  UpdateMenuBarWatch();
  tabs_->Reconcile();
}
void AuxChatsController::OnExtensionLoaded(content::BrowserContext*,
                                          const extensions::Extension* extension) {
  if (extension->id() == kAgentExtensionId) UpdateAgentState();
}
void AuxChatsController::OnExtensionUnloaded(content::BrowserContext*,
    const extensions::Extension* extension, extensions::UnloadedExtensionReason) {
  if (extension->id() == kAgentExtensionId) UpdateAgentState();
}
void AuxChatsController::OnShutdown(extensions::ExtensionRegistry*) { Retire(); }
void AuxChatsController::OnTabStripModelDestroyed(TabStripModel* model) {
  if (model == model_) Retire();
}
}  // namespace aux
