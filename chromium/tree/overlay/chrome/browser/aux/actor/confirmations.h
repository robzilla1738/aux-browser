// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_CONFIRMATIONS_H_
#define CHROME_BROWSER_AUX_ACTOR_CONFIRMATIONS_H_

#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/actor/actor_task_delegate.h"
#include "url/origin.h"

namespace aux::actor {

// The task delegate of one agent surface (decision 18). Before a page action
// on a sensitive origin (localhost among them), or before committing an actor
// navigation to one, the actor's origin gating asks the delegate for the
// user's confirmation: RequestToShowUserConfirmationDialog with
// `for_blocklisted_origin` true (ExecutionEngine::OnNoVerdict). A yes is
// cached for that origin for the rest of the task
// (kCacheWithUserConfirmation).
//
// - In kRefuse mode (the default), every such request is refused at once, as
//   when a task has no delegate.
// - In kAsk mode, it raises confirmationRequested for the owning session and
//   grants only when that session answers yes for that request's exact
//   origin. It waits for that answer with no time limit, until Stop or the
//   surface closes: no answer is never taken as a no. A wrong origin refuses
//   the request. An unknown or already-ended request id answers nothing.
//
// Each sensitive-origin outcome is reported with its origin
// (confirmationAnswered). Non-sensitive new-origin navigation uses the owning
// surface's live task/scope policy, through either delegate entry point. Without
// that policy it is refused, as is every other delegate request.
class ConfirmationDelegate : public ::actor::ActorTaskDelegate {
 public:
  enum class Mode { kRefuse, kAsk };

  // `requested(dialog_id, origin)` raises confirmationRequested.
  // `answered(dialog_id, origin, granted, by)` raises confirmationAnswered;
  // `by` is "respond", "origin-mismatch", "stopped" or "closed".
  using Requested =
      base::RepeatingCallback<void(const std::string&, const url::Origin&)>;
  using Answered = base::RepeatingCallback<
      void(const std::string&, const url::Origin&, bool, std::string_view)>;
  using NavigationAllowed =
      base::RepeatingCallback<bool(::actor::TaskId, const url::Origin&)>;

  ConfirmationDelegate(Mode mode,
                       Requested requested,
                       Answered answered,
                       NavigationAllowed navigation_allowed = {});
  ConfirmationDelegate(const ConfirmationDelegate&) = delete;
  ConfirmationDelegate& operator=(const ConfirmationDelegate&) = delete;
  // Refuses whatever still waits ("closed").
  ~ConfirmationDelegate() override;

  Mode mode() const { return mode_; }

  // The owning session's respond. True when it ended a waiting request: a yes
  // grants it only if `origin` is the request's own; a wrong origin refuses it.
  // False, and nothing changes, for an id that names nothing waiting.
  bool Answer(const std::string& dialog_id,
              bool accept,
              const std::optional<url::Origin>& origin);

  // Stop: refuses every waiting request ("stopped").
  void RefuseAll(std::string_view by);

  // The request ids still waiting, oldest first.
  std::vector<std::string> Waiting() const;

  base::WeakPtr<ConfirmationDelegate> GetWeakPtr() {
    return weak_factory_.GetWeakPtr();
  }

  // ::actor::ActorTaskDelegate:
  void OnTabAddedToTask(::actor::TaskId task_id,
                        const tabs::TabInterface::Handle& tab_handle) override;
  void OnTaskTabsVisibilityChanged(::actor::TaskId task_id,
                                   bool has_visible_tab) override;
  void RequestToShowCredentialSelectionDialog(
      ::actor::TaskId task_id,
      const base::flat_map<std::string, gfx::Image>& icons,
      const std::vector<actor_login::Credential>& credentials,
      CredentialSelectedCallback callback) override;
  void RequestToShowUserConfirmationDialog(
      ::actor::TaskId task_id,
      const url::Origin& navigation_origin,
      bool for_blocklisted_origin,
      UserConfirmationDialogCallback callback) override;
  void RequestToConfirmNavigation(
      ::actor::TaskId task_id,
      const url::Origin& navigation_origin,
      NavigationConfirmationCallback callback) override;
  void RequestToShowAutofillSuggestionsDialog(
      ::actor::TaskId task_id,
      std::vector<autofill::ActorFormFillingRequest> requests,
      base::WeakPtr<::actor::AutofillSelectionDialogEventHandler> event_handler,
      AutofillSuggestionSelectedCallback callback) override;
  void RequestToShowGmailOtpOptInDialog(
      ::actor::TaskId task_id,
      GmailOtpOptInCallback callback) override;
  void RequestToShowGmailOtpConfirmationDialog(
      ::actor::TaskId task_id,
      const std::string& verification_code,
      const std::string& sender_address,
      GmailOtpConfirmationCallback callback) override;
  void DidToolValidation(::actor::TaskId task_id,
                         const ::actor::ToolRequest& request,
                         ToolValidationCallback callback) override;

 private:
  bool AllowsNavigation(::actor::TaskId task_id, const url::Origin& origin);

  struct Pending {
    uint64_t serial = 0;
    url::Origin origin;
    base::OnceCallback<void(bool granted)> callback;
  };

  // kAsk: holds `reply` until the session answers for `origin`.
  void Ask(const url::Origin& origin,
           base::OnceCallback<void(bool granted)> reply);

  // Answers and forgets `dialog_id`, reporting how it ended.
  void Finish(const std::string& dialog_id, bool granted, std::string_view by);

  const Mode mode_;
  Requested requested_;
  Answered answered_;
  NavigationAllowed navigation_allowed_;
  uint64_t next_serial_ = 0;
  std::map<std::string, Pending> pending_;
  base::WeakPtrFactory<ConfirmationDelegate> weak_factory_{this};
};

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_CONFIRMATIONS_H_
