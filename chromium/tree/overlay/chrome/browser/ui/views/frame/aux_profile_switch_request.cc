// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_profile_switch_request.h"

#include <utility>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/location.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "chrome/browser/aux/cli/AuxCliOpenCommand.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/profiles/profile_window.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_init_state.h"
#include "chrome/browser/ui/browser_window.h"
#include "chrome/browser/ui/browser_window/public/browser_window_features.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/simple_message_box.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/unload_controller.h"
#include "chrome/browser/ui/views/frame/aux_profile_switch_owner.h"
#include "chrome/browser/ui/views/frame/aux_profile_switch_workspaces.h"
#include "chrome/browser/ui/views/frame/aux_window_swap.h"
#include "chrome/grit/generated_resources.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "ui/base/l10n/l10n_util.h"

namespace aux {
namespace {

// How long the preview must stay still before its target is committed.
constexpr base::TimeDelta kPreviewSettleDelay = base::Milliseconds(50);

// The window is closing, or has no unload controller to ask.
bool IsClosing(const UnloadController* unload) {
  return !unload || unload->is_attempting_to_close_browser() ||
         unload->is_delete_scheduled();
}

// The window, while it still shows `profile` and may change profile.
BrowserWindowInterface* CurrentSwitchWindow(
    base::WeakPtr<BrowserWindowInterface> window,
    base::WeakPtr<Profile> profile) {
  if (!window) {
    return nullptr;
  }
  UnloadController* const unload = UnloadController::From(window.get());
  if (!profile || window->GetProfile() != profile.get() ||
      !window->GetWindow() || IsClosing(unload) ||
      browser_shutdown::HasShutdownStarted() ||
      browser_shutdown::IsTryingToQuit() ||
      cli::IsNativeCliOpenPendingForProfile(profile.get())) {
    return nullptr;
  }
  return window.get();
}

// The source window is current and its profile's cookies are still the ones
// the request started with.
bool SourceCurrent(base::WeakPtr<BrowserWindowInterface> window,
                   base::WeakPtr<Profile> profile,
                   std::string epoch) {
  return !epoch.empty() && CurrentSwitchWindow(window, profile) &&
         GetProfileCookieBindingEpoch(profile.get()) == epoch;
}

// The switched window, while it shows `profile` for request `generation`.
Browser* CurrentSwitchResult(base::WeakPtr<BrowserWindowInterface> window,
                             base::WeakPtr<Profile> profile,
                             uint64_t generation) {
  BrowserWindowInterface* const current = CurrentSwitchWindow(window, profile);
  if (!current) {
    return nullptr;
  }
  BrowserInitState* const init_state = BrowserInitState::From(current);
  if (!init_state || !init_state->IsCurrentAuxProfileSwitchRequest(generation)) {
    return nullptr;
  }
  return static_cast<Browser*>(current);
}

// A regular window of the profile at `path`, while it can still be shown.
BrowserWindowInterface* SelectedGroupWindow(BrowserWindowInterface* window,
                                            const base::FilePath& path) {
  if (!window) {
    return nullptr;
  }
  BrowserInitState* const init_state = BrowserInitState::From(window);
  if (!init_state || init_state->is_aux_profile_switch_cache() ||
      window->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
      !window->GetProfile() || !window->GetProfile()->IsRegularProfile() ||
      window->GetProfile()->IsOffTheRecord() ||
      window->GetProfile()->GetPath() != path) {
    return nullptr;
  }
  return CurrentSwitchWindow(window->GetWeakPtr(),
                             window->GetProfile()->GetWeakPtr());
}

// Finds or opens the window of the profile at `target` for a window swap.
void ResolveGroupWindow(base::FilePath target,
                        BrowserWindowInterface& window,
                        base::OnceCallback<void(BrowserWindowInterface*)> done) {
  base::WeakPtr<BrowserWindowInterface> weak_window = window.GetWeakPtr();
  base::WeakPtr<Profile> source =
      window.GetProfile() ? window.GetProfile()->GetWeakPtr() : nullptr;
  std::string epoch =
      source ? GetProfileCookieBindingEpoch(source.get()) : std::string();
  if (!SourceCurrent(weak_window, source, epoch)) {
    std::move(done).Run(nullptr);
    return;
  }
  if (Profile* loaded =
          g_browser_process->profile_manager()->GetProfileByPath(target)) {
    if (BrowserWindowInterface* group = FindAuxGroupWindow(window, *loaded)) {
      std::move(done).Run(SelectedGroupWindow(group, target));
      return;
    }
  }
  profiles::LoadProfileAsync(
      target,
      base::BindOnce(
          [](base::WeakPtr<BrowserWindowInterface> window,
             base::WeakPtr<Profile> source, std::string epoch,
             base::FilePath target,
             base::OnceCallback<void(BrowserWindowInterface*)> done,
             Profile* profile) {
            if (!profile || !window || !SourceCurrent(window, source, epoch)) {
              std::move(done).Run(nullptr);
              return;
            }
            if (BrowserWindowInterface* group =
                    FindAuxGroupWindow(*window, *profile)) {
              std::move(done).Run(SelectedGroupWindow(group, target));
              return;
            }
            MatchAuxWindowLayoutPrefs(*window, *profile);
            base::ScopedClosureRunner prepared =
                PrepareAuxGroupWindow(*window, *profile);
            profiles::SwitchToProfile(
                target, true,
                mojo::WrapCallbackWithDefaultInvokeIfNotRun(
                    base::BindOnce(
                        [](base::FilePath target,
                           base::ScopedClosureRunner prepared,
                           base::OnceCallback<void(BrowserWindowInterface*)> done,
                           BrowserWindowInterface* opened) {
                          std::move(done).Run(
                              SelectedGroupWindow(opened, target));
                        },
                        target, std::move(prepared), std::move(done)),
                    static_cast<BrowserWindowInterface*>(nullptr)),
                false);
          },
          std::move(weak_window), std::move(source), std::move(epoch), target,
          std::move(done)));
}

// Tells the user why the switch they asked for did not happen, while the
// window still shows the profile it was asked from.
void ReportCurrentSwitchFailure(base::WeakPtr<BrowserWindowInterface> window,
                                base::WeakPtr<Profile> source,
                                uint64_t generation,
                                std::u16string message) {
  if (!window) {
    return;
  }
  BrowserInitState* const init_state = BrowserInitState::From(window.get());
  UnloadController* const unload = UnloadController::From(window.get());
  if (!source || !init_state || !unload || !window->GetWindow() ||
      window->GetProfile() != source.get() ||
      !init_state->IsCurrentAuxProfileSwitchRequest(generation) ||
      IsClosing(unload) ||
      browser_shutdown::HasShutdownStarted() ||
      browser_shutdown::IsTryingToQuit()) {
    return;
  }
  chrome::ShowWarningMessageBoxAsync(
      window->GetWindow()->GetNativeWindow(),
      l10n_util::GetStringUTF16(IDS_AUX_PROFILE_SWITCH_FAILED_TITLE), message,
      base::DoNothing());
}

}  // namespace

ProfileSwitchRequest::ProfileSwitchRequest(BrowserWindowInterface& sender,
                                           ProfilePreviewViews& preview)
    : sender_(sender.GetWeakPtr()), preview_(preview) {}

ProfileSwitchRequest::~ProfileSwitchRequest() = default;

// static
void ProfileSwitchRequest::Dispatch(base::WeakPtr<BrowserWindowInterface> sender,
                                    base::FilePath target,
                                    Completion completion) {
  auto reject = [&completion] {
    if (completion) {
      std::move(completion).Run(nullptr);
    }
  };
  if (!sender) {
    return reject();
  }
  Profile* const source = sender->GetProfile();
  if (!source || target.empty() || !source->IsRegularProfile() ||
      sender->GetType() != BrowserWindowInterface::TYPE_NORMAL) {
    return reject();
  }
  BrowserInitState* const init_state = BrowserInitState::From(sender.get());
  if (!init_state || init_state->is_aux_profile_switch_cache()) {
    return reject();
  }
  base::WeakPtr<Profile> weak_source = source->GetWeakPtr();
  if (GetProfileCookieBindingEpoch(source).empty() ||
      IsProfileCookieRestorePending(source) ||
      !CurrentSwitchWindow(sender, weak_source)) {
    return reject();
  }
  RequestAuxWindowSwap(
      *sender, target.value(), base::BindOnce(&ResolveGroupWindow, target),
      base::BindOnce(
          [](Completion completion, BrowserWindowInterface* window) {
            if (completion) {
              std::move(completion).Run(static_cast<Browser*>(window));
            }
          },
          std::move(completion)));
}

void ProfileSwitchRequest::Start(const base::FilePath& target,
                                 Completion completion) {
  CHECK(completion);
  if (loading_ || pending_) {
    return;
  }
  base::WeakPtr<Profile> source = sender_ && sender_->GetProfile()
                                      ? sender_->GetProfile()->GetWeakPtr()
                                      : nullptr;
  const std::string epoch =
      source ? GetProfileCookieBindingEpoch(source.get()) : std::string();
  if (!CurrentSwitchWindow(sender_, source) || epoch.empty() ||
      IsProfileCookieRestorePending(source.get())) {
    return Complete(std::move(completion), nullptr);
  }
  // Mark the request busy before restoring the preview: Restore can reenter
  // Start, and can destroy this request.
  loading_ = true;
  completion = base::BindOnce(&ProfileSwitchRequest::Complete,
                              weak_factory_.GetWeakPtr(), std::move(completion));
  base::WeakPtr<ProfileSwitchRequest> alive = weak_factory_.GetWeakPtr();
  preview_->Restore(false);
  if (!alive) {
    return;
  }
  // Restoring the preview can switch this window to another profile; never
  // dispatch the request against that one.
  if (!SourceCurrent(sender_, source, epoch) ||
      IsProfileCookieRestorePending(source.get())) {
    return std::move(completion).Run(nullptr);
  }
  Dispatch(sender_, target, std::move(completion));
}

void ProfileSwitchRequest::QueuePreviewCommit(base::FilePath target,
                                              Completion completion) {
  CHECK(completion);
  if (loading_ || pending_) {
    return;
  }
  CHECK(!preview_->empty());
  base::WeakPtr<Profile> source = sender_ && sender_->GetProfile()
                                      ? sender_->GetProfile()->GetWeakPtr()
                                      : nullptr;
  std::string epoch =
      source ? GetProfileCookieBindingEpoch(source.get()) : std::string();
  if (!CurrentSwitchWindow(sender_, source) || epoch.empty() ||
      IsProfileCookieRestorePending(source.get())) {
    return Complete(std::move(completion), nullptr);
  }
  ++generation_;
  pending_.emplace(Pending{std::move(target), std::move(completion),
                           std::move(source), std::move(epoch)});
}

void ProfileSwitchRequest::OnPreviewFrame() {
  if (!pending_) {
    return;
  }
  settle_timer_.Start(
      FROM_HERE, kPreviewSettleDelay,
      base::BindOnce(&ProfileSwitchRequest::CommitSettledPreview,
                     weak_factory_.GetWeakPtr(), generation_));
}

void ProfileSwitchRequest::CancelPendingPreviewCommit() {
  ++generation_;
  settle_timer_.Stop();
  pending_.reset();
}

void ProfileSwitchRequest::CommitSettledPreview(uint64_t generation) {
  if (generation != generation_ || !pending_) {
    return;
  }
  Pending pending = std::move(*pending_);
  pending_.reset();
  if (!SourceCurrent(sender_, pending.source, pending.source_epoch) ||
      IsProfileCookieRestorePending(pending.source.get())) {
    return Complete(std::move(pending.completion), nullptr);
  }
  Start(pending.target, std::move(pending.completion));
}

void ProfileSwitchRequest::Complete(Completion completion, Browser* result) {
  loading_ = false;
  if (completion) {
    std::move(completion).Run(result);
  }
}

// static
void ProfileSwitchRequest::OnProfileLoaded(
    base::WeakPtr<BrowserWindowInterface> sender,
    base::WeakPtr<Profile> source,
    uint64_t generation,
    bool allow_cache_continuation,
    Completion completion,
    Profile* target) {
  BrowserInitState* const init_state =
      sender ? BrowserInitState::From(sender.get()) : nullptr;
  if (!target) {
    ReportCurrentSwitchFailure(
        sender, source, generation,
        l10n_util::GetStringUTF16(IDS_AUX_PROFILE_SWITCH_LOAD_FAILED));
    return std::move(completion).Run(nullptr);
  }
  if (!sender || !init_state || !source ||
      sender->GetProfile() != source.get() ||
      !init_state->IsCurrentAuxProfileSwitchRequest(generation)) {
    return std::move(completion).Run(nullptr);
  }
  PrepareProfileSwitchWorkspace(
      sender.get(), target, generation,
      base::BindOnce(&ProfileSwitchRequest::OnWorkspaceReady, sender, source,
                     target->GetWeakPtr(), generation,
                     allow_cache_continuation, std::move(completion)));
}

// static
void ProfileSwitchRequest::OnWorkspaceReady(
    base::WeakPtr<BrowserWindowInterface> sender,
    base::WeakPtr<Profile> source,
    base::WeakPtr<Profile> target,
    uint64_t generation,
    bool allow_cache_continuation,
    Completion completion,
    bool ready) {
  BrowserWindowInterface* const window = sender.get();
  BrowserInitState* const init_state =
      window ? BrowserInitState::From(window) : nullptr;
  UnloadController* const unload =
      window ? UnloadController::From(window) : nullptr;

  if (!ready) {
    const bool current =
        window && target && !IsClosing(unload) && source && init_state &&
        window->GetProfile() == source.get() &&
        init_state->IsCurrentAuxProfileSwitchRequest(generation) &&
        !browser_shutdown::HasShutdownStarted() &&
        !browser_shutdown::IsTryingToQuit();
    auto cache_state = [&]() -> BrowserInitState* {
      BrowserWindowInterface* const cache =
          FindProfileSwitchWorkspace(window, target->GetPath());
      return cache ? BrowserInitState::From(cache) : nullptr;
    };
    auto cache_restore_state_is =
        [&](BrowserInitState::AuxWorkspaceRestoreState state) {
          BrowserInitState* const cache = cache_state();
          return cache && cache->aux_workspace_restore_state() == state;
        };
    if (current &&
        cache_restore_state_is(
            BrowserInitState::AuxWorkspaceRestoreState::kRestoredSeparately)) {
      // The target profile's session came back in windows of its own: show
      // the most recently active one instead of a workspace.
      BrowserWindowInterface* restored = nullptr;
      ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
          [&target, &restored](BrowserWindowInterface* candidate) {
            BrowserInitState* const state = BrowserInitState::From(candidate);
            UnloadController* const candidate_unload =
                UnloadController::From(candidate);
            Profile* const profile = candidate->GetProfile();
            if (!state || state->is_aux_profile_switch_cache() ||
                IsClosing(candidate_unload) || profile != target.get()) {
              return true;
            }
            if (candidate->GetType() != BrowserWindowInterface::TYPE_NORMAL &&
                candidate->GetType() != BrowserWindowInterface::TYPE_POPUP &&
                candidate->GetType() != BrowserWindowInterface::TYPE_APP &&
                candidate->GetType() != BrowserWindowInterface::TYPE_APP_POPUP) {
              return true;
            }
            if (candidate->GetTabStripModel()->empty()) {
              return true;
            }
            restored = candidate;
            return false;
          });
      if (restored && restored->GetWindow()) {
        base::WeakPtr<BrowserWindowInterface> weak_restored =
            restored->GetWeakPtr();
        const bool notify = cache_state()->TakeAuxWorkspaceSetupPending();
        restored->GetWindow()->Activate();
        // Activation can close or rebind either window: look both up again.
        auto current_restored = [&]() -> Browser* {
          return CurrentSwitchResult(sender, source, generation)
                     ? static_cast<Browser*>(
                           CurrentSwitchWindow(weak_restored, target))
                     : nullptr;
        };
        if (notify && current_restored()) {
          chrome::ShowWarningMessageBoxAsync(
              weak_restored->GetWindow()->GetNativeWindow(),
              l10n_util::GetStringUTF16(IDS_AUX_PROFILE_WINDOWS_RESTORED_TITLE),
              l10n_util::GetStringUTF16(IDS_AUX_PROFILE_WINDOWS_RESTORED_BODY));
        }
        return std::move(completion).Run(current_restored());
      }
    }
    const bool unsupported =
        window && target &&
        cache_restore_state_is(
            BrowserInitState::AuxWorkspaceRestoreState::kAmbiguous);
    ReportCurrentSwitchFailure(
        sender, source, generation,
        l10n_util::GetStringUTF16(
            unsupported ? IDS_AUX_PROFILE_SWITCH_UNSUPPORTED_SESSION
                        : IDS_AUX_PROFILE_SWITCH_PREPARE_FAILED));
    return std::move(completion).Run(nullptr);
  }

  if (!window || !init_state || !source || !target ||
      window->GetProfile() != source.get() ||
      !init_state->IsCurrentAuxProfileSwitchRequest(generation)) {
    return std::move(completion).Run(nullptr);
  }
  bool awaiting_cache_setup = false;
  const bool switched = window->GetFeatures().RunAuxProfileSwitch(
      target.get(), &awaiting_cache_setup);
  if (sender && target && awaiting_cache_setup && allow_cache_continuation) {
    // The incoming workspace finishes its setup on the next turn, which posts
    // its own completion; retry once on the turn after that.
    base::OnceClosure resume =
        base::BindOnce(&ProfileSwitchRequest::ContinueAfterCacheSetup, sender,
                       source, target, generation, std::move(completion));
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](base::OnceClosure resume) {
                         base::SequencedTaskRunner::GetCurrentDefault()
                             ->PostTask(FROM_HERE, std::move(resume));
                       },
                       std::move(resume)));
    return;
  }
  if (!sender || !switched) {
    ReportCurrentSwitchFailure(
        sender, source, generation,
        l10n_util::GetStringUTF16(IDS_AUX_PROFILE_SWITCH_BUSY));
    return std::move(completion).Run(nullptr);
  }
  if (BrowserWindow* browser_window = BrowserWindow::FromBrowser(window)) {
    browser_window->Activate();
  }
  std::move(completion).Run(CurrentSwitchResult(sender, target, generation));
}

// static
void ProfileSwitchRequest::ContinueAfterCacheSetup(
    base::WeakPtr<BrowserWindowInterface> sender,
    base::WeakPtr<Profile> source,
    base::WeakPtr<Profile> target,
    uint64_t generation,
    Completion completion) {
  if (!sender) {
    return std::move(completion).Run(nullptr);
  }
  BrowserInitState* const init_state = BrowserInitState::From(sender.get());
  if (!init_state || !source || !target ||
      sender->GetProfile() != source.get() ||
      !init_state->IsCurrentAuxProfileSwitchRequest(generation)) {
    return std::move(completion).Run(nullptr);
  }
  OnProfileLoaded(sender, source, generation, false, std::move(completion),
                  target.get());
}

}  // namespace aux
