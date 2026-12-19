// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_profile_switch_transaction.h"

#include <array>
#include <memory>
#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/location.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/aux/cli/AuxCliOpenCommand.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/sessions/exit_type_service.h"
#include "chrome/browser/sessions/session_service_factory.h"
#include "chrome/browser/ui/aux_profile_preview_data.h"
#include "chrome/browser/ui/bookmarks/bookmark_bar_controller.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_command_controller.h"
#include "chrome/browser/ui/browser_init_state.h"
#include "chrome/browser/ui/browser_manager_service.h"
#include "chrome/browser/ui/browser_tabstrip.h"
#include "chrome/browser/ui/browser_window.h"
#include "chrome/browser/ui/browser_window_theme_observer/browser_window_theme_observer.h"
#include "chrome/browser/ui/sessions/session_service_browser_helper.h"
#include "chrome/browser/ui/tabs/pinned_tab_service.h"
#include "chrome/browser/ui/tabs/pinned_tab_service_factory.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state_controller.h"
#include "chrome/browser/ui/unload_controller.h"
#include "chrome/browser/ui/views/bookmarks/bookmark_bar_view.h"
#include "chrome/browser/ui/views/frame/aux_profile_switch_tabs.h"
#include "chrome/browser/ui/views/frame/aux_profile_switch_workspaces.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "ui/views/view_tracker.h"
#include "url/gurl.h"

namespace aux {

// Everything paused for the switch, in the order it is resumed. The three
// browsers are the visible window, the outgoing workspace and the incoming one.
struct ProfileSwitchTransaction::Scope {
  Scope() = default;
  Scope(const Scope&) = delete;
  Scope& operator=(const Scope&) = delete;

  std::array<raw_ptr<Browser>, 3> browsers;
  std::array<raw_ptr<SessionServiceBrowserHelper>, 3> helpers;
  std::array<uint32_t, 3> empty_suppressions = {};
  std::array<uint64_t, 3> helper_generations = {};
  raw_ptr<tabs::VerticalTabStripStateController> vertical = nullptr;
  uint64_t vertical_generation = 0;
  // Each distinct pinned tab service among the browsers, paused once.
  std::array<base::WeakPtr<PinnedTabService>, 3> pinned;
  std::array<uint64_t, 3> pinned_generations = {};
  size_t pinned_count = 0;
  views::ViewTracker bookmark_bar{nullptr};
};

ProfileSwitchTransaction::PreparedBindings::PreparedBindings(
    Revalidate revalidate,
    Phase begin,
    Phase commit,
    Phase finish,
    Phase abort)
    : revalidate_(std::move(revalidate)),
      begin_(std::move(begin)),
      commit_(std::move(commit)),
      finish_(std::move(finish)),
      abort_(std::move(abort)) {
  CHECK(revalidate_);
  CHECK(begin_);
  CHECK(commit_);
  CHECK(finish_);
  CHECK(abort_);
}

ProfileSwitchTransaction::PreparedBindings::PreparedBindings(
    PreparedBindings&&) = default;
ProfileSwitchTransaction::PreparedBindings&
ProfileSwitchTransaction::PreparedBindings::operator=(PreparedBindings&&) =
    default;
ProfileSwitchTransaction::PreparedBindings::~PreparedBindings() = default;

ProfileSwitchTransaction::ProfileSwitchTransaction(Browser& owner)
    : owner_(owner) {}

ProfileSwitchTransaction::~ProfileSwitchTransaction() = default;

// static
void ProfileSwitchTransaction::ReleaseMutation(
    base::WeakPtr<BrowserWindowInterface> window) {
  if (!window) {
    return;
  }
  Browser* browser = static_cast<Browser*>(window.get());
  browser->aux_profile_switch_in_progress_ = false;
  if (!std::exchange(browser->aux_profile_switch_deferred_close_, false)) {
    return;
  }
  // A close requested mid-switch runs once the switch has fully unwound.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<BrowserWindowInterface> window) {
                       if (!window) {
                         return;
                       }
                       if (BrowserWindow* browser_window =
                               BrowserWindow::FromBrowser(window.get())) {
                         browser_window->Close();
                       }
                     },
                     window));
}

// static
void ProfileSwitchTransaction::Complete(Scope* scope) {
  for (size_t i = 0; i < scope->helpers.size(); ++i) {
    scope->helpers[i]->EndAuxProfileSwitch(scope->helper_generations[i]);
  }
  if (scope->vertical) {
    scope->vertical->EndAuxProfileSwitch(scope->vertical_generation);
  }
  for (size_t i = 0; i < scope->pinned_count; ++i) {
    if (PinnedTabService* service = scope->pinned[i].get()) {
      service->ResumeAfterAuxProfileSwitch(scope->pinned_generations[i]);
    }
  }
  for (size_t i = 0; i < scope->browsers.size(); ++i) {
    scope->browsers[i]->PostClearAuxProfileSwitchEmptySuppression(
        scope->empty_suppressions[i]);
  }
}

ProfileSwitchTransaction::Result ProfileSwitchTransaction::Run(
    Profile* target,
    PrepareBindings prepare,
    base::PassKey<BrowserWindowFeatures>) {
  Browser& browser = *owner_;
  Profile* const source = browser.GetProfile();
  BrowserInitState* const init_state = BrowserInitState::From(&browser);
  UnloadController* const unload = UnloadController::From(&browser);

  if (!target) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.01";
    return Result::kRejected;
  }
  if (prepare.is_null()) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.02";
    return Result::kRejected;
  }
  if (!source->IsRegularProfile()) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.03";
    return Result::kRejected;
  }
  if (!target->IsRegularProfile()) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.04";
    return Result::kRejected;
  }
  if (!browser.is_initialized_) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.05";
    return Result::kRejected;
  }
  if (browser.GetType() != BrowserWindowInterface::TYPE_NORMAL) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.06";
    return Result::kRejected;
  }
  if (!init_state) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.07";
    return Result::kRejected;
  }
  if (init_state->is_aux_profile_switch_cache()) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.08";
    return Result::kRejected;
  }
  if (browser.aux_profile_switch_in_progress_) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.09";
    return Result::kRejected;
  }
  if (!unload) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.10";
    return Result::kRejected;
  }
  if (unload->is_attempting_to_close_browser()) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.11";
    return Result::kRejected;
  }
  if (browser.IsDeleteScheduled()) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.entry-state.12";
    return Result::kRejected;
  }
  if (cli::IsNativeCliOpenPendingForProfile(source) ||
      cli::IsNativeCliOpenPendingForProfile(target)) {
    LOG(WARNING) << "Aux profile transition rejected: native-cli-open-pending";
    return Result::kRejected;
  }
  if (target == source) {
    return Result::kNoChange;
  }

  // From here on the window is mid-switch: closes are deferred until the
  // mutation is released, on every return path.
  browser.aux_profile_switch_in_progress_ = true;
  base::ScopedClosureRunner release_browser(
      base::BindOnce(&ReleaseMutation, browser.GetWeakPtr()));

  std::optional<PreparedBindings> bindings =
      std::move(prepare).Run(browser, *target);
  if (!bindings) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.prepare-bindings";
    return Result::kRejected;
  }
  std::unique_ptr<ScopedProfileKeepAlive> keep_alive =
      ScopedProfileKeepAlive::TryAcquire(target,
                                         ProfileKeepAliveOrigin::kBrowserWindow);
  if (!keep_alive) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.target-keepalive";
    return Result::kRejected;
  }

  const bool workspaces_existed =
      FindProfileSwitchWorkspace(&browser, source->GetPath()) &&
      FindProfileSwitchWorkspace(&browser, target->GetPath());
  BrowserWindowInterface* const previous =
      GetOrCreateProfileSwitchWorkspace(&browser, source, false);
  BrowserWindowInterface* const target_cache =
      GetOrCreateProfileSwitchWorkspace(&browser, target, true);
  if (!previous) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-identity.01";
    return Result::kRejected;
  }
  if (!target_cache) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-identity.02";
    return Result::kRejected;
  }
  if (previous == target_cache) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-identity.03";
    return Result::kRejected;
  }
  if (previous == &browser) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-identity.04";
    return Result::kRejected;
  }
  if (target_cache == &browser) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-identity.05";
    return Result::kRejected;
  }
  if (previous->GetProfile() != source) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-identity.06";
    return Result::kRejected;
  }
  if (target_cache->GetProfile() != target) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-identity.07";
    return Result::kRejected;
  }
  if (!previous->GetTabStripModel()->empty()) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-identity.08";
    return Result::kRejected;
  }

  Browser* const previous_browser = static_cast<Browser*>(previous);
  Browser* const cache_browser = static_cast<Browser*>(target_cache);
  if (!previous_browser->is_initialized_) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-initialization.01";
    return Result::kRejected;
  }
  if (!cache_browser->is_initialized_) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-initialization.02";
    return Result::kRejected;
  }
  if (previous_browser->aux_profile_switch_in_progress_) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-initialization.03";
    return Result::kRejected;
  }
  if (cache_browser->aux_profile_switch_in_progress_) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-initialization.04";
    return Result::kRejected;
  }

  using RestoreState = BrowserInitState::AuxWorkspaceRestoreState;
  switch (BrowserInitState::From(target_cache)->aux_workspace_restore_state()) {
    case RestoreState::kPending:
    case RestoreState::kBlocked:
    case RestoreState::kAmbiguous:
    case RestoreState::kRestoredSeparately:
      LOG(WARNING) << "Aux profile transition rejected: transaction.workspace-session-not-ready";
      return Result::kRejected;
    default:
      break;
  }

  bool tab_added = false;
  if (target_cache->GetTabStripModel()->empty()) {
    chrome::AddAndReturnTabAt(target_cache, GURL(), -1, true, std::nullopt,
                              false, std::nullopt);
    if (target_cache->GetTabStripModel()->empty()) {
      LOG(WARNING) << "Aux profile transition rejected: transaction.target-tab-creation";
      return Result::kRejected;
    }
    tab_added = true;
  }
  const bool setup_pending =
      BrowserInitState::From(target_cache)->TakeAuxWorkspaceSetupPending();
  if (!workspaces_existed || tab_added || setup_pending) {
    // Fresh workspaces finish their own setup before the switch is retried.
    return Result::kAwaitingCacheSetup;
  }

  if (browser.GetProfile() != source) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.revalidate.01";
    return Result::kRejected;
  }
  if (!bindings->revalidate_.Run(browser, *previous_browser, *cache_browser)) {
    LOG(WARNING) << "Aux profile transition rejected: transaction.revalidate.02";
    return Result::kRejected;
  }

  previous_browser->aux_profile_switch_in_progress_ = true;
  base::ScopedClosureRunner release_previous(
      base::BindOnce(&ReleaseMutation, previous->GetWeakPtr()));
  cache_browser->aux_profile_switch_in_progress_ = true;
  base::ScopedClosureRunner release_target(
      base::BindOnce(&ReleaseMutation, target_cache->GetWeakPtr()));

  Scope scope;
  scope.browsers = {&browser, previous_browser, cache_browser};
  base::ScopedClosureRunner complete(base::BindOnce(&Complete, &scope));
  for (size_t i = 0; i < scope.browsers.size(); ++i) {
    Browser* member = scope.browsers[i];
    scope.helpers[i] = SessionServiceBrowserHelper::From(member);
    CHECK(scope.helpers[i]);
    scope.empty_suppressions[i] = member->SuppressEmptyForAuxProfileSwitch();
    scope.helper_generations[i] = scope.helpers[i]->BeginAuxProfileSwitch();
  }
  scope.vertical = tabs::VerticalTabStripStateController::From(&browser);
  if (scope.vertical) {
    scope.vertical_generation = scope.vertical->BeginAuxProfileSwitch();
  }
  BrowserView* const browser_view =
      BrowserView::GetBrowserViewForBrowser(&browser);
  if (browser_view && browser_view->bookmark_bar()) {
    scope.bookmark_bar.SetView(browser_view->bookmark_bar());
    browser_view->bookmark_bar()->PrepareForAuxProfileSwitch();
  }
  for (Browser* member : scope.browsers) {
    PinnedTabService* service =
        PinnedTabServiceFactory::GetForProfileIfExists(member->GetProfile());
    bool already_paused = false;
    for (size_t i = 0; i < scope.pinned_count; ++i) {
      already_paused |= scope.pinned[i].get() == service;
    }
    if (!service || already_paused) {
      continue;
    }
    const size_t slot = scope.pinned_count++;
    scope.pinned[slot] = service->GetWeakPtrForAuxProfileSwitch();
    scope.pinned_generations[slot] = service->PauseForAuxProfileSwitch();
  }
  auto bookmark_bar = [&scope] {
    return static_cast<BookmarkBarView*>(scope.bookmark_bar.view());
  };
  bool bookmark_bar_rebound = false;

  std::move(bindings->begin_).Run(browser, *previous_browser, *cache_browser);

  const bool switched = [&] {
    BrowserInitState* const preview_state = BrowserInitState::From(&browser);
    CHECK(preview_state);
    preview_state->RememberAuxProfilePreviewData(
        source->GetPath(),
        CaptureProfilePreviewData(*browser.GetTabStripModel()));
    BrowserInitState* const target_preview_state =
        BrowserInitState::From(target_cache);
    CHECK(target_preview_state);
    target_preview_state->RememberAuxProfilePreviewData(
        target->GetPath(),
        CaptureProfilePreviewData(*target_cache->GetTabStripModel()));

    std::unique_ptr<ProfileSwitchTabCollection> source_tabs =
        ProfileSwitchTabCollection::Take(
            browser, base::PassKey<ProfileSwitchTransaction>());
    if (!source_tabs) {
      LOG(WARNING) << "Aux profile transition rejected: transaction.take-source-tabs";
      return false;
    }
    std::unique_ptr<ProfileSwitchTabCollection> target_tabs =
        ProfileSwitchTabCollection::Take(
            *cache_browser, base::PassKey<ProfileSwitchTransaction>());
    if (!target_tabs) {
      LOG(WARNING) << "Aux profile transition rejected: transaction.transfer-source-tabs.01";
      return false;
    }
    if (!source_tabs->InsertInto(*previous_browser,
                                 base::PassKey<ProfileSwitchTransaction>())) {
      LOG(WARNING) << "Aux profile transition rejected: transaction.transfer-source-tabs.02";
      return false;
    }
    if (!BrowserManagerService::TransferForAuxProfileSwitch(
            &browser, target,
            base::BindOnce(&Browser::CommitAuxProfileSwitchIdentity,
                           base::Unretained(&browser), target,
                           std::move(keep_alive)))) {
      // The window keeps its identity; its own tabs come straight back.
      std::unique_ptr<ProfileSwitchTabCollection> rollback =
          ProfileSwitchTabCollection::Take(
              *previous_browser, base::PassKey<ProfileSwitchTransaction>());
      CHECK(rollback);
      CHECK(rollback->InsertInto(browser,
                                 base::PassKey<ProfileSwitchTransaction>()));
      LOG(WARNING) << "Aux profile transition rejected: transaction.transfer-browser-identity";
      return false;
    }

    scope.helpers[0]->RebindAuxProfileSwitch(target);
    if (scope.vertical) {
      scope.vertical->RebindAuxProfileSwitch(
          SessionServiceFactory::GetForProfileIfExisting(target));
    }
    if (BookmarkBarView* bar = bookmark_bar()) {
      bar->RebindForAuxProfileSwitch();
      bookmark_bar_rebound = true;
    }
    BookmarkBarController::From(&browser)->RebindForAuxProfileSwitch();
    chrome::BrowserCommandController::From(&browser)->RebindForAuxProfileSwitch(
        source);
    std::move(bindings->commit_)
        .Run(browser, *previous_browser, *cache_browser);
    CHECK(browser.GetTabStripModel()->empty());
    CHECK(target_tabs->InsertInto(browser,
                                  base::PassKey<ProfileSwitchTransaction>()));
    if (ExitTypeService* exit_type =
            ExitTypeService::GetInstanceForProfile(source)) {
      exit_type->RebindAuxProfileSwitchObservation(&browser);
    }
    if (ExitTypeService* exit_type =
            ExitTypeService::GetInstanceForProfile(target)) {
      exit_type->RebindAuxProfileSwitchObservation(&browser);
    }
    rebuild_.Schedule(*source, *target);
    return true;
  }();

  if (switched) {
    std::move(bindings->finish_)
        .Run(browser, *previous_browser, *cache_browser);
    BrowserWindowThemeObserver::From(&browser)->RebindForAuxProfileSwitch(
        &browser);
    return Result::kSwitched;
  }
  std::move(bindings->abort_).Run(browser, *previous_browser, *cache_browser);
  if (BookmarkBarView* bar = bookmark_bar(); bar && !bookmark_bar_rebound) {
    bar->RebindForAuxProfileSwitch();
  }
  return Result::kRejected;
}

}  // namespace aux
