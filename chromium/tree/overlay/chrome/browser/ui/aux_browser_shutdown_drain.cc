// Copyright 2026 The Aux Authors
#include "chrome/browser/ui/aux_browser_shutdown_drain.h"
#include "chrome/browser/aux/ordinary_startup_build.h"
#include "base/process/mac/aux_browser_descendant_client.h"
#include <CommonCrypto/CommonDigest.h>
#include <algorithm>
#include <array>
#include <cstdlib>
#include <mutex>
#include <optional>
#include <unistd.h>
#include "base/functional/bind.h"
#include "base/logging.h"
#include "base/no_destructor.h"
#include "base/run_loop.h"
#include "base/threading/platform_thread.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/aux/AuxNativePeerTransport.h"
#include "chrome/browser/aux/AuxSelectedStateHome.h"
#include "chrome/browser/aux/installation_auth.h"
#include "chrome/browser/aux/cli/AuxCliOpenCommand.h"
#include "chrome/browser/extensions/api/messaging/aux_native_messaging_lifetime.h"
#include "chrome/browser/ui/aux_owned_browser_quiesce.h"
#include "components/crash/core/app/crashpad.h"
namespace aux {
namespace {
struct ShutdownDrainState {
  ShutdownDrainState();
  ~ShutdownDrainState();
  const pid_t process = getpid();
  std::mutex mutex;
  bool started = false;
  bool provider_failed = false;
  bool frozen = false;
  bool main_loop_destroyed = false;
  int crash_registration = 0;  // Actual lifecycle close/join, not an exit guess.
  bool acknowledged = false;
  bool final_wait_exhausted = false;
  std::array<uint8_t, 32> session{};
  std::optional<OwnedBrowserQuiesceObservation> observation;
  std::optional<peer::BrowserDrainReport> last_report;
};
ShutdownDrainState::ShutdownDrainState() { arc4random_buf(session.data(), session.size()); }
ShutdownDrainState::~ShutdownDrainState() = default;
ShutdownDrainState& State() { static base::NoDestructor<ShutdownDrainState> state; return *state; }
void Put(peer::BrowserDrainReport& report, size_t offset, uint64_t value, size_t bytes) {
  for (size_t i = 0; i < bytes; ++i) {
    report[offset + bytes - i - 1] = static_cast<uint8_t>(value & 255);
    value >>= 8;
  }
}
[[maybe_unused]] peer::BrowserDrainReport Report(uint64_t expected_generation,
                               const peer::BrowserDrainChallenge& challenge) {
  auto& state = State();
  peer::BrowserDrainReport report{};
  const auto native = peer::InspectNativeBrowserShutdown();
  const auto native_cli = aux::cli::InspectNativeOpenService();
  std::lock_guard<std::mutex> lock(state.mutex);
  Put(report, 0, 1, 4);
  Put(report, 8, expected_generation, 8);
  Put(report, 24, native.phase, 4);
  std::copy(challenge.begin(), challenge.end(), report.begin() + 32);
  std::copy(state.session.begin(), state.session.end(), report.begin() + 96);
  uint32_t status = 1;
  if (getpid() != state.process || native.wrong_process || native.sequence_uncertain ||
      !expected_generation || native.admitted_generation != expected_generation ||
      state.provider_failed || state.final_wait_exhausted ||
      state.crash_registration == 2 || native_cli.wrong_process) status = 2;
  else if (state.frozen && state.observation) {
    auto observed = *state.observation;
    // These process-lifetime registries remain valid after Profile/UI teardown.
    // Their actual original worker/reaper completions are never replaced by the
    // earlier UI snapshot or the destruction of a host/callback receiver.
    observed.feature_writes = features::InspectNativeFeatureWrites();
    observed.content_children = content::aux_migration::InspectContentChildDrain();
    const auto messaging = extensions::AuxNativeMessagingLifetime::Inspect();
    observed.native_messaging = {messaging.admission_closed, messaging.wrong_process,
        messaging.accounting_unknown, messaging.unresolved, messaging.unbound,
        messaging.uncertain, messaging.settled, messaging.unobserved_descendant_cohorts};
    // Direct reaps cannot erase unobserved descendant cohorts. Evaluation
    // retains their unknown status and cannot issue an authenticated CLEAN.
    const auto readiness = EvaluateOwnedBrowserParticipantDrain(observed);
    const auto descendants = aux::browser_custody::InspectBrowserScope(expected_generation);
    if (readiness.unknown ||
        descendants == aux::browser_custody::Result::kUnknown ||
        descendants == aux::browser_custody::Result::kRefused) status = 2;
    else if (readiness.close_requested && readiness.process_shutdown &&
             !readiness.pending && native.admission_closed && native.phase == 6 &&
             !native.active_authority_reads &&
             native_cli.admission_closed && !native_cli.receiver_running &&
             !native_cli.queued_ui_invocations && !native_cli.pending_profile_operations &&
             state.main_loop_destroyed && state.crash_registration == 1 && descendants == aux::browser_custody::Result::kSettled) status = 0;
    // Canonical digest binds the exact closed process cohort counters. It is
    // descriptive integrity inside authenticated IPC, not a signature/grant.
    peer::BrowserDrainReport cohort{};
    Put(cohort, 0, expected_generation, 8);
    Put(cohort, 8, native.phase, 8);
    Put(cohort, 16, observed.content_children.settled, 8);
    Put(cohort, 24, observed.native_messaging.settled, 8);
    Put(cohort, 32, observed.feature_writes.settled, 8);
    Put(cohort, 40, observed.feature_writes.refused, 8);
    Put(cohort, 48, observed.sessions ? observed.sessions->loaded_profile_count : 0, 8);
    Put(cohort, 56, observed.service_workers.observed_context_stop_callbacks, 8);
    std::copy(state.session.begin(), state.session.end(), cohort.begin() + 64);
    Put(cohort, 96, native_cli.started, 8);
    Put(cohort, 104, native_cli.queued_ui_invocations, 8);
    Put(cohort, 112, native_cli.pending_profile_operations, 8);
    Put(cohort, 120, (native_cli.admission_closed ? 1 : 0) |
        (native_cli.receiver_running ? 2 : 0) | (native_cli.wrong_process ? 4 : 0), 8);
    std::array<uint8_t, 32> digest{};
    CC_SHA256(cohort.data(), cohort.size(), digest.data());
    std::copy(digest.begin(), digest.end(), report.begin() + 64);
  }
  Put(report, 4, status, 4);
  if (status == 0) {
    Put(report, 16, 1, 8);  // One irreversible process-shutdown receipt.
    state.last_report = report;
  }
  return report;
}
[[maybe_unused]] void Acknowledged(const peer::BrowserDrainReport& report) {
  auto& state = State();
  std::lock_guard<std::mutex> lock(state.mutex);
  if (getpid() == state.process && state.last_report && *state.last_report == report)
    state.acknowledged = true;
}
// Between two closes of the daemon's home. Its exit, its reap and its
// monitor's exit wake the wait. Once they hold, the next change to the
// home (a read or an initialization ending) wakes it too; what offers no
// wakeup (a join, the custody stream) gets the next close 25 ms on.
void WaitBeforeNextClose(base::TimeDelta left, bool& reaped) {
  if (reaped) {
    peer::WaitForNativeHomeChange(std::min(left, base::Milliseconds(25)));
    return;
  }
  reaped = peer::WaitForNativeChildReaped(left);
}
}  // namespace
void PrepareNativeBrowserShutdownDrain() {
  aux::cli::CloseNativeOpenServiceAdmission();
  auto& state = State();
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (getpid() != state.process || state.started) return;
    state.started = true;
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP)
    // Keep the real content teardown callback, without privileged ES reporting.
    state.provider_failed = !content::aux_migration::RegisterBrowserShutdownCompletion(&FinishNativeBrowserShutdownDrain);
#else
    state.provider_failed = !peer::RegisterBrowserDrainReportProvider(&Report, &Acknowledged) ||
        !content::aux_migration::RegisterBrowserShutdownCompletion(&FinishNativeBrowserShutdownDrain);
#endif
  }
  aux::browser_custody::CloseAdmission();
  CloseOwnedBrowserParticipantsForShutdown(base::BindOnce(
      [](OwnedBrowserQuiesceObservation) {}));
  // Keep UI/session/worker callbacks running before ProfileManager destruction.
  // Content/native-host exits are allowed to settle later on their sole reapers.
  // A bounded wait is never converted into success.
  base::RunLoop loop;
  base::RepeatingTimer poll;
  const auto deadline = base::TimeTicks::Now() + base::Seconds(5);
  poll.Start(FROM_HERE, base::Milliseconds(25), base::BindRepeating(
      [](ShutdownDrainState* state, base::RunLoop* loop, base::TimeTicks deadline) {
    auto observed = InspectOwnedBrowserParticipantQuiesce();
    auto before_children = observed;
    before_children.content_children.pending = 0;
    before_children.content_children.unbound = 0;
    // Sticky for the process once a renderer launched: no wait here can clear
    // them, so they only ran this loop to its deadline. `observed` keeps both.
    before_children.content_children.accounting_unknown = false;
    before_children.content_children.unobserved_descendant_cohorts = 0;
    // A count of workers that ever detached (a Space's window put away takes
    // its renderer): it only grows, so it can't settle here either.
    before_children.service_workers.detached_worker_observations = 0;
    before_children.native_messaging.pending = 0;
    before_children.native_messaging.unbound = 0;
    const auto ready = EvaluateOwnedBrowserParticipantDrain(before_children);
    const bool drained = !ready.pending && !ready.unknown;
    if (drained || base::TimeTicks::Now() >= deadline) {
      if (!drained)
        LOG(WARNING) << "Aux shutdown drain hit its deadline: pending="
                     << ready.pending << " unknown=" << ready.unknown << " open="
                     << DescribeOpenOwnedBrowserParticipants(before_children);
      std::lock_guard<std::mutex> lock(state->mutex);
      state->observation = std::move(observed);
      state->frozen = true;
      loop->Quit();
    }
  }, base::Unretained(&state), base::Unretained(&loop), deadline));
  loop.Run();
}
void FinishNativeBrowserShutdownDrain() {
  auto& state = State();
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (getpid() != state.process || !state.started || state.main_loop_destroyed) return;
    state.main_loop_destroyed = true;
  }
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP)
  // Called only after actual normal Profile/content/thread/session teardown.
  // Peer close ends this owned ordinary daemon session; it is not ES-CLEAN.
  const auto ordinary_deadline = base::TimeTicks::Now() + base::Seconds(5);
  bool reaped = false;
  for (;;) {
    const auto closed = peer::CloseNativeSelectedStateHome();
    if (closed.child_close && closed.child_close->exit_observed_and_reaped &&
        !closed.child_close->exit_ownership_unknown && !closed.monitor_running &&
        !closed.monitor_join_pending && !closed.initialization_pending && !closed.active_reads) return;
    const auto now = base::TimeTicks::Now();
    if (now >= ordinary_deadline) {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.final_wait_exhausted = true;
      return;  // Exact pending child custody remains unknown, never CLEAN.
    }
    WaitBeforeNextClose(ordinary_deadline - now, reaped);
  }
#else
  const auto deadline = base::TimeTicks::Now() + base::Seconds(10);
  bool reaped = false;
  for (;;) {
    // Original children/reapers finish before dropping the browser's crash
    // registration. Do not use an early UI snapshot or close another client.
    const auto children = content::aux_migration::InspectContentChildDrain();
    const auto hosts = extensions::AuxNativeMessagingLifetime::Inspect();
    if (children.admission_closed && !children.wrong_process &&
        !children.accounting_unknown && !children.pending && !children.unbound &&
        !children.uncertain && !children.unobserved_descendant_cohorts &&
        hosts.admission_closed && !hosts.wrong_process &&
        !hosts.accounting_unknown && !hosts.unresolved && !hosts.unbound &&
        !hosts.uncertain && !hosts.unobserved_descendant_cohorts) {
      const int closed = crash_reporter::CloseAuxBrowserCrashpadRegistration();
      std::lock_guard<std::mutex> lock(state.mutex);
      state.crash_registration = closed;
    }
    bool acknowledged;
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      if (getpid() != state.process || !state.started) return;
      acknowledged = state.acknowledged;
    }
    // Do not close the peer before CLEAN ACK. Then retain the existing child
    // monitor/reaper until its actual exit result, never merely peer loss.
    if (acknowledged) {
      const auto closed = peer::CloseNativeSelectedStateHome();
      if (closed.child_close && closed.child_close->exit_observed_and_reaped &&
          !closed.child_close->exit_ownership_unknown && !closed.monitor_running &&
          !closed.monitor_join_pending && !closed.initialization_pending &&
          !closed.active_reads && !closed.child_close->wrong_process &&
          !closed.child_close->peer.wrong_process &&
          !closed.child_close->peer.active_exchanges &&
          !closed.child_close->peer.active_receives &&
          !closed.child_close->peer.active_code_validations &&
          !closed.child_close->peer.active_selected_home_validations &&
          !closed.child_close->peer.unresolved_reply_cleanup &&
          !closed.child_close->peer.unresolved_receive_cleanup &&
          !closed.child_close->peer.selected_home_cleanup_unresolved &&
          aux::browser_custody::InspectStream() == aux::browser_custody::Result::kSettled) return;
    }
    const auto now = base::TimeTicks::Now();
    if (now >= deadline) {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.final_wait_exhausted = true;
      return;  // Retained ownership/pending evidence is not erased.
    }
    if (acknowledged) {
      WaitBeforeNextClose(deadline - now, reaped);
    } else {
      // Content children and native hosts draining offer no wakeup.
      base::PlatformThread::Sleep(base::Milliseconds(25));
    }
  }
#endif
}
}  // namespace aux
