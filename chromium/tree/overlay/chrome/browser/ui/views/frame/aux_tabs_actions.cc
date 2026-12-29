// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_tabs_actions.h"

#include <algorithm>
#include <iterator>
#include <limits>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/case_conversion.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/unguessable_token.h"
#include "base/uuid.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_tidy_scope.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_confirmation.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/common/child_process_id.h"
#include "extensions/browser/api/messaging/channel_endpoint.h"
#include "extensions/browser/api/messaging/message_port.h"
#include "extensions/browser/api/messaging/message_service.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/common/api/messaging/message.h"
#include "extensions/common/api/messaging/messaging_endpoint.h"
#include "extensions/common/api/messaging/port_context.h"
#include "extensions/common/api/messaging/port_id.h"
#include "extensions/common/mojom/message_port.mojom.h"
#include "ui/base/base_window.h"
#include "ui/base/l10n/l10n_util.h"
#include "url/gurl.h"

namespace aux {
namespace {
namespace org = organization;
constexpr char kTidyMessage[] = "aux.verticalTabsTidy";
constexpr uint64_t kEnd = std::numeric_limits<uint64_t>::max();
// The worker cuts folder names to 64 characters; this bounds them in bytes.
constexpr size_t kFolderTitleBytes = 256;

using Planned = base::OnceCallback<void(std::u16string, base::ListValue)>;

// The worker says why there's no plan as a code (worker/tidy.ts); the words
// are the browser's, in its own language.
std::u16string TidyFailure(const std::string* code) {
  const std::string_view failure = code ? std::string_view(*code) : std::string_view();
  if (failure == "busy") return l10n_util::GetStringUTF16(IDS_AUX_TIDY_BUSY);
  if (failure == "tooFew") return l10n_util::GetStringUTF16(IDS_AUX_TIDY_TOO_FEW);
  if (failure == "noChanges") return l10n_util::GetStringUTF16(IDS_AUX_TIDY_NOTHING_TO_MOVE);
  if (failure == "changed") return l10n_util::GetStringUTF16(IDS_AUX_TIDY_SPACE_CHANGED);
  if (failure == "noProvider") return l10n_util::GetStringUTF16(IDS_AUX_TIDY_NO_PROVIDER);
  return l10n_util::GetStringUTF16(IDS_AUX_TIDY_UNAVAILABLE);
}

// The extension's one reply to a Tidy request: its plan, or why there is none.
class BrowserGeneratedExtensionMessagePort final : public extensions::MessagePort {
 public:
  BrowserGeneratedExtensionMessagePort(
      base::WeakPtr<ChannelDelegate> delegate, const extensions::PortId& id, Planned finished)
      : MessagePort(std::move(delegate), id), finished_(std::move(finished)) {
    // The daemon gives model inference 60 seconds, before worker startup and delivery.
    timer_.Start(FROM_HERE, base::Seconds(75),
        base::BindOnce(&BrowserGeneratedExtensionMessagePort::Unavailable,
                       base::Unretained(this)));
  }
  ~BrowserGeneratedExtensionMessagePort() override {
    timer_.Stop();
    if (finished_) std::move(finished_).Run(l10n_util::GetStringUTF16(IDS_AUX_TIDY_UNAVAILABLE), {});
  }
  bool IsValidPort() override { return true; }
  void DispatchOnMessage(extensions::Message message) override {
    if (message.format() == extensions::mojom::SerializationFormat::kJson) {
      if (auto response = base::JSONReader::ReadDict(message.data(), base::JSON_PARSE_RFC)) {
        if (!response->FindBool("success").value_or(false)) {
          Finish(TidyFailure(response->FindString("code")), {});
          return;
        }
        if (auto* folders = response->FindList("folders")) {
          Finish({}, std::move(*folders));
          return;
        }
      }
    }
    Unavailable();
  }

 private:
  void Unavailable() { Finish(l10n_util::GetStringUTF16(IDS_AUX_TIDY_UNAVAILABLE), {}); }
  void Finish(std::u16string error, base::ListValue folders) {
    auto finished = std::move(finished_);
    // Closing can destroy this port. Move completion before the call and do
    // not read any member afterward.
    if (weak_channel_delegate_)
      weak_channel_delegate_->ClosePort(
          port_id_, content::ChildProcessId(),
          extensions::PortContext::ForNativeHost(), true, std::string());
    if (finished) std::move(finished).Run(std::move(error), std::move(folders));
  }
  Planned finished_;
  base::OneShotTimer timer_;
};

std::u16string FolderKey(std::string_view title) {
  return base::i18n::FoldCase(base::UTF8ToUTF16(title));
}

// The plan as one change to the Space as it is now. Only tabs still loose in
// the Space move (org::IsTidyFileable, and among `selection` when
// there is one), each once; whatever else changed while the plan was made (a
// page loaded, a tab closed or was filed by hand) stays as it is. A split
// moves whole, into the first folder that names any of its tabs, or not at
// all. A group named like a folder already at the top of the Space files into
// that folder; the others become new folders at the top, in the plan's order.
std::vector<org::Command> TidyCommands(const org::Snapshot& snapshot, const std::string& space,
                                       const base::ListValue& folders,
                                       const std::set<std::string>& selection,
                                       const AuxOrganizationWindowController& window) {
  // Filing moves records, never pages: what a live page is doing (loading,
  // sound, a download, a debugger, a split) is no reason to leave it loose.
  const auto loose = [&](const std::string& id) {
    return (selection.empty() || selection.contains(id)) &&
           org::IsTidyFileable(snapshot, id, space, window.HasPendingSharedUpdate(id));
  };
  std::map<std::u16string, std::string> existing;
  for (const auto& id : org::OrderedChildren(snapshot, space, "")) {
    const auto& entry = snapshot.entries.at(id);
    if (entry.kind == org::EntryKind::kFolder && !entry.archived)
      existing.try_emplace(FolderKey(entry.title), id);
  }
  std::vector<org::Command> creates, moves;
  std::set<std::string> moved;
  uint64_t next_folder = 0;
  for (const auto& value : folders) {
    if (!value.is_dict()) continue;
    const auto* raw_title = value.GetDict().FindString("title");
    const auto* tab_ids = value.GetDict().FindList("tabIds");
    if (!raw_title || !tab_ids) continue;
    std::string title;
    base::TrimWhitespaceASCII(*raw_title, base::TRIM_ALL, &title);
    base::TruncateUTF8ToByteSize(title, kFolderTitleBytes, &title);
    if (title.empty()) continue;
    std::vector<std::string> tabs;
    for (const auto& tab : *tab_ids) {
      if (!tab.is_string() || moved.contains(tab.GetString())) continue;
      std::vector<std::string> unit{tab.GetString()};
      std::ranges::move(window.SplitMembers(tab.GetString()), std::back_inserter(unit));
      if (!std::ranges::all_of(unit, loose)) continue;
      for (auto& id : unit) {
        moved.insert(id);
        tabs.push_back(std::move(id));
      }
    }
    if (tabs.empty()) continue;
    std::string folder;
    bool created = false;
    if (const auto found = existing.find(FolderKey(title)); found != existing.end()) {
      folder = found->second;
    } else {
      org::Command create;
      create.action = org::Action::kCreateFolder;
      create.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
      create.space_id = space;
      create.title = title;
      create.index = next_folder++;
      folder = create.id;
      created = true;
      existing.emplace(FolderKey(title), folder);
      creates.push_back(std::move(create));
    }
    for (size_t i = 0; i < tabs.size(); ++i) {
      org::Command move;
      move.action = org::Action::kMoveEntry;
      move.id = tabs[i];
      move.space_id = space;
      move.parent_id = folder;
      move.index = created ? i : kEnd;
      moves.push_back(std::move(move));
    }
  }
  if (moves.empty()) return {};
  creates.insert(creates.end(), std::make_move_iterator(moves.begin()),
                 std::make_move_iterator(moves.end()));
  return creates;
}
}  // namespace

AuxTabsActions::AuxTabsActions(BrowserWindowInterface& browser,
    base::RepeatingCallback<bool()> tidy_enabled,
    base::RepeatingCallback<void(bool)> tidy_busy)
    : browser_(browser.GetWeakPtr()), profile_(browser.GetProfile()->GetWeakPtr()),
      tidy_enabled_(std::move(tidy_enabled)), tidy_busy_(std::move(tidy_busy)) {
  CHECK(tidy_enabled_ && tidy_busy_);
}
AuxTabsActions::~AuxTabsActions() { Retire(); }
void AuxTabsActions::Retire() {
  retired_ = true;
  weak_.InvalidateWeakPtrs();
  tidy_enabled_.Reset();
  tidy_busy_.Reset();
}
bool AuxTabsActions::ScopeCurrent() const {
  return !retired_ && browser_ && profile_ &&
      browser_->GetProfile() == profile_.get();
}
void AuxTabsActions::SetTidyBusy(bool busy) {
  if (ScopeCurrent()) tidy_busy_.Run(busy);
}
void AuxTabsActions::Announce(std::u16string message, std::string undo_token) {
  if (!ScopeCurrent() || message.empty()) return;
  if (auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get()))
    window->AnnounceStatus(message, undo_token);
}
void AuxTabsActions::Tidy() {
  if (!ScopeCurrent() || !browser_->GetWindow() || !tidy_enabled_.Run()) return;
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  if (!window || !CanCreateAuxTidyScope(browser_.get())) {
    Announce(l10n_util::GetStringUTF16(IDS_AUX_FEATURE_ORGANIZATION_RESTORING));
    return;
  }
  // Two or more selected tabs are what's tidied; otherwise the whole Space.
  auto selection = GetAuxTidySelection(browser_.get());
  auto token = CreateAuxTidyScope(browser_.get(), selection);
  if (token.empty()) {
    Announce(l10n_util::GetStringUTF16(IDS_AUX_TIDY_SPACE_CHANGED));
    return;
  }
  RunTidyScope(std::move(token), window->ActiveSpaceId(), std::move(selection));
}
void AuxTabsActions::RunTidyScope(std::string token, std::string space,
                                  std::set<std::string> selection) {
  auto self = weak_.GetWeakPtr();
  base::DictValue payload;
  payload.Set("type", kTidyMessage);
  payload.Set("source", "vertical_tabs_sidebar");
  payload.Set("action", "tidy");
  payload.Set("scopeToken", token);
  SetTidyBusy(true);
  if (!self || !self->ScopeCurrent()) return;
  // Any way out below before the port owns the reply says the agent is unavailable.
  base::ScopedClosureRunner unavailable(base::BindOnce(&AuxTabsActions::TidyPlanned, self, space,
      selection, l10n_util::GetStringUTF16(IDS_AUX_TIDY_UNAVAILABLE), base::ListValue()));
  auto* registry = extensions::ExtensionRegistry::Get(profile_.get());
  if (!registry || !registry->enabled_extensions().GetByID(kAgentExtensionId)) return;
  auto* service = extensions::MessageService::Get(profile_.get());
  if (!service) return;
  std::string serialized;
  if (!base::JSONWriter::Write(payload, &serialized)) return;
  const extensions::PortId id(base::UnguessableToken::Create(), 1, true,
      extensions::mojom::SerializationFormat::kJson);
  auto delegate = service->GetChannelDelegate();
  auto port = std::make_unique<BrowserGeneratedExtensionMessagePort>(
      delegate, id, base::BindOnce(&AuxTabsActions::TidyPlanned, self, space, std::move(selection)));
  (void)unavailable.Release();
  service->OpenChannelToExtension(extensions::ChannelEndpoint(profile_.get()),
      id, extensions::MessagingEndpoint::ForNativeApp(kTidyMessage),
      std::move(port), kAgentExtensionId, GURL(),
      extensions::mojom::ChannelType::kSendMessage, std::string());
  // OpenChannel can synchronously retire the browser/profile or the port.
  // The delegate WeakPtr preserves the queued-or-open send semantics.
  if (delegate)
    delegate->PostMessage(id, extensions::Message(std::move(serialized), false, false));
}
void AuxTabsActions::TidyPlanned(std::string space, std::set<std::string> selection,
                                 std::u16string error, base::ListValue folders) {
  if (!ScopeCurrent()) return;
  if (!error.empty()) {
    SetTidyBusy(false);
    Announce(std::move(error));
    return;
  }
  // Built from the model once any save in flight has landed, so the plan
  // meets the Space as it is at that moment, not as it was when asked.
  RunWhenOrganizationSettles(browser_, base::BindOnce(
      [](base::WeakPtr<BrowserWindowInterface> browser, std::string space,
         std::set<std::string> selection, base::ListValue folders, base::OnceClosure nothing,
         org::OrganizationService& model, org::Context context,
         org::OrganizationService::Reply reply) {
        auto* window = browser ? AuxOrganizationWindowController::FromBrowser(browser.get()) : nullptr;
        if (!window) return std::move(reply).Run({org::Error::kOwnerLost, 0, {}});
        auto commands = model.snapshot().spaces.contains(space)
            ? TidyCommands(model.snapshot(), space, folders, selection, *window)
            : std::vector<org::Command>();
        if (commands.empty()) return std::move(nothing).Run();
        model.ExecuteBatch(std::move(context), std::move(commands), std::move(reply));
      }, browser_, std::move(space), std::move(selection), std::move(folders),
      base::BindOnce(&AuxTabsActions::TidyFinished, weak_.GetWeakPtr(),
                     l10n_util::GetStringUTF16(IDS_AUX_TIDY_NOTHING_TO_MOVE), std::string())),
      base::BindOnce(&AuxTabsActions::TidyApplied, weak_.GetWeakPtr()));
}
void AuxTabsActions::TidyApplied(org::CommitResult result) {
  if (result.error == org::Error::kNone || result.error == org::Error::kReplay)
    TidyFinished(l10n_util::GetStringUTF16(IDS_AUX_TIDY_DONE), std::move(result.undo_token));
  else
    TidyFinished(OrganizationErrorMessage(result.error));
}
void AuxTabsActions::TidyFinished(std::u16string message, std::string undo_token) {
  SetTidyBusy(false);
  Announce(std::move(message), std::move(undo_token));
}
void AuxTabsActions::Clear() {
  if (!ScopeCurrent() || !browser_->GetWindow()) return;
  ShowAuxNativeConfirmation(browser_->GetWindow()->GetNativeWindow(),
      l10n_util::GetStringUTF16(IDS_AUX_CLEAR_TABS_TITLE), l10n_util::GetStringUTF16(IDS_AUX_CLEAR_TABS_BODY),
      l10n_util::GetStringUTF16(IDS_AUX_CLEAR), l10n_util::GetStringUTF16(IDS_AUX_CANCEL), base::BindOnce(&AuxTabsActions::ClearAccepted,
                                         weak_.GetWeakPtr()));
}
void AuxTabsActions::ClearAccepted(bool accepted) {
  if (!accepted || !ScopeCurrent()) return;
  auto* window = AuxOrganizationWindowController::FromBrowser(browser_.get());
  auto* owner = org::OrganizationProfileServiceFactory::GetForProfileIfExists(browser_->GetProfile());
  if (!window || !owner || !owner->model()) return;
  // Clear archives this Space's loose tabs but the one you're on, as its
  // confirmation says: pages an agent opened too, never pins, folders, tabs
  // kept in the Space or other Spaces. Each closes as Cmd+W does, whatever it
  // is doing, and stays in Archived tabs.
  const auto& snapshot = owner->model()->snapshot();
  const auto space = window->ActiveSpaceId();
  const auto current = window->SelectedLogicalTabId();
  std::vector<std::string> targets;
  for (const auto& id : org::OrderedChildren(snapshot, space, "")) {
    const auto& entry = snapshot.entries.at(id);
    if (entry.kind == org::EntryKind::kTab && !entry.archived &&
        !entry.keep_in_space && id != current)
      targets.push_back(id);
  }
  if (targets.empty()) return;
  window->ArchiveLogicalEntries(std::move(targets), base::BindOnce(
      [](base::WeakPtr<AuxTabsActions> actions, bool success) {
        auto* window = actions && actions->ScopeCurrent()
            ? AuxOrganizationWindowController::FromBrowser(actions->browser_.get()) : nullptr;
        if (window)
          window->AnnounceStatus(l10n_util::GetStringUTF16(
              success ? IDS_AUX_ORG_TABS_CLEARED : IDS_AUX_ORG_SHARED_CLOSE_FAILED),
              success ? window->TakeArchiveUndoToken() : std::string());
      }, weak_.GetWeakPtr()));
}
}  // namespace aux
