// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/confirmations.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "base/task/sequenced_task_runner.h"
#include "base/unguessable_token.h"
#include "chrome/common/actor/action_result.h"
#include "chrome/common/actor_webui.mojom.h"
#include "url/gurl.h"

namespace aux::actor {
namespace {

namespace webui = ::actor::webui::mojom;

webui::NavigationConfirmationResponsePtr Navigation(bool granted) {
  auto response = webui::NavigationConfirmationResponse::New();
  response->result =
      webui::ConfirmationRequestResult::NewPermissionGranted(granted);
  return response;
}

webui::UserConfirmationDialogResponsePtr UserConfirmation(bool granted) {
  auto response = webui::UserConfirmationDialogResponse::New();
  response->result =
      webui::ConfirmationRequestResult::NewPermissionGranted(granted);
  return response;
}

}  // namespace

ConfirmationDelegate::ConfirmationDelegate(Mode mode,
                                           Requested requested,
                                           Answered answered,
                                           NavigationAllowed navigation_allowed)
    : mode_(mode),
      requested_(std::move(requested)),
      answered_(std::move(answered)),
      navigation_allowed_(std::move(navigation_allowed)) {}

ConfirmationDelegate::~ConfirmationDelegate() {
  // Refused, never left hanging: the actor's step ends as blocked.
  RefuseAll("closed");
}

bool ConfirmationDelegate::Answer(const std::string& dialog_id,
                                  bool accept,
                                  const std::optional<url::Origin>& origin) {
  auto it = pending_.find(dialog_id);
  if (it == pending_.end()) {
    return false;
  }
  if (accept && (!origin || !origin->IsSameOriginWith(it->second.origin))) {
    // A yes meant for another origin grants nothing, here or there.
    Finish(dialog_id, /*granted=*/false, "origin-mismatch");
    return false;
  }
  Finish(dialog_id, accept, "respond");
  return true;
}

void ConfirmationDelegate::RefuseAll(std::string_view by) {
  for (const std::string& dialog_id : Waiting()) {
    Finish(dialog_id, /*granted=*/false, by);
  }
}

std::vector<std::string> ConfirmationDelegate::Waiting() const {
  std::vector<std::pair<uint64_t, std::string>> order;
  for (const auto& [dialog_id, pending] : pending_) {
    order.emplace_back(pending.serial, dialog_id);
  }
  std::ranges::sort(order);
  std::vector<std::string> ids;
  for (auto& [serial, dialog_id] : order) {
    ids.push_back(std::move(dialog_id));
  }
  return ids;
}

void ConfirmationDelegate::Finish(const std::string& dialog_id,
                                  bool granted,
                                  std::string_view by) {
  auto it = pending_.find(dialog_id);
  if (it == pending_.end()) {
    return;
  }
  Pending pending = std::move(it->second);
  pending_.erase(it);
  answered_.Run(dialog_id, pending.origin, granted, by);
  std::move(pending.callback).Run(granted);
}

void ConfirmationDelegate::OnTabAddedToTask(
    ::actor::TaskId task_id,
    const tabs::TabInterface::Handle& tab_handle) {}

void ConfirmationDelegate::OnTaskTabsVisibilityChanged(::actor::TaskId task_id,
                                                       bool has_visible_tab) {}

void ConfirmationDelegate::RequestToShowUserConfirmationDialog(
    ::actor::TaskId task_id,
    const url::Origin& navigation_origin,
    bool for_blocklisted_origin,
    UserConfirmationDialogCallback callback) {
  if (!for_blocklisted_origin) {
    std::move(callback).Run(
        UserConfirmation(AllowsNavigation(task_id, navigation_origin)));
    return;
  }
  if (mode_ == Mode::kRefuse) {
    std::move(callback).Run(UserConfirmation(false));
    return;
  }
  Ask(navigation_origin,
      base::BindOnce(&UserConfirmation).Then(std::move(callback)));
}

void ConfirmationDelegate::Ask(const url::Origin& origin,
                               base::OnceCallback<void(bool granted)> reply) {
  const std::string dialog_id = base::UnguessableToken::Create().ToString();
  Pending& pending = pending_[dialog_id];
  pending.serial = ++next_serial_;
  pending.origin = origin;
  pending.callback = std::move(reply);
  requested_.Run(dialog_id, origin);
}

bool ConfirmationDelegate::AllowsNavigation(::actor::TaskId task_id,
                                            const url::Origin& origin) {
  return !origin.opaque() && origin.GetURL().SchemeIsHTTPOrHTTPS() &&
         navigation_allowed_ && navigation_allowed_.Run(task_id, origin);
}

void ConfirmationDelegate::RequestToConfirmNavigation(
    ::actor::TaskId task_id,
    const url::Origin& navigation_origin,
    NavigationConfirmationCallback callback) {
  std::move(callback).Run(
      Navigation(AllowsNavigation(task_id, navigation_origin)));
}

// The rest answer as the actor does for a task with no delegate.

void ConfirmationDelegate::RequestToShowCredentialSelectionDialog(
    ::actor::TaskId task_id,
    const base::flat_map<std::string, gfx::Image>& icons,
    const std::vector<actor_login::Credential>& credentials,
    CredentialSelectedCallback callback) {
  std::move(callback).Run(webui::SelectCredentialDialogResponse::New());
}

void ConfirmationDelegate::RequestToShowAutofillSuggestionsDialog(
    ::actor::TaskId task_id,
    std::vector<autofill::ActorFormFillingRequest> requests,
    base::WeakPtr<::actor::AutofillSelectionDialogEventHandler> event_handler,
    AutofillSuggestionSelectedCallback callback) {
  std::move(callback).Run(webui::SelectAutofillSuggestionsDialogResponse::New(
      task_id.value(),
      webui::SelectAutofillSuggestionsDialogResult::NewErrorReason(
          webui::SelectAutofillSuggestionsDialogErrorReason::
              kNoActorTaskDelegate)));
}

void ConfirmationDelegate::RequestToShowGmailOtpOptInDialog(
    ::actor::TaskId task_id,
    GmailOtpOptInCallback callback) {
  std::move(callback).Run(webui::GmailOtpOptInResult::NewErrorReason(
      webui::GmailOtpErrorReason::kRequestPromiseNoSubscriber));
}

void ConfirmationDelegate::RequestToShowGmailOtpConfirmationDialog(
    ::actor::TaskId task_id,
    const std::string& verification_code,
    const std::string& sender_address,
    GmailOtpConfirmationCallback callback) {
  std::move(callback).Run(webui::GmailOtpConfirmationResult::NewErrorReason(
      webui::GmailOtpErrorReason::kRequestPromiseNoSubscriber));
}

void ConfirmationDelegate::DidToolValidation(
    ::actor::TaskId task_id,
    const ::actor::ToolRequest& request,
    ToolValidationCallback callback) {
  // Origin checks and user confirmations already run before this hook.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(std::move(callback), ::actor::MakeOkResult()));
}

}  // namespace aux::actor
