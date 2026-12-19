// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_DAEMON_SUPERVISOR_H_
#define CHROME_BROWSER_AUX_DAEMON_SUPERVISOR_H_
#include <array>
#include <cstdint>
#include <deque>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "AuxSelectedStateHome.h"
#include "chrome/browser/aux/aux_development_build.h"
#include "chrome/browser/aux/direct_daemon_quiesce_result.h"
#include "base/functional/callback.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/power_monitor/power_observer.h"
#include "base/time/clock.h"
#include "base/time/default_clock.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
namespace aux {
struct DirectDaemonDrainResult;

// The sealed native daemon always serves here: the cold launch fixes it in the
// daemon's environment. AUX_PORT is not honored anywhere. A development build
// has a port of its own (aux_development_build.h).
inline constexpr uint16_t kDaemonPort = development::kDaemonPort;

struct BundlePaths {
  base::FilePath root, daemon_executable, node, daemon_script, agent_extension,
      vault_extension;
  static std::optional<BundlePaths> FromBrowserExecutable();
};

// The selected native daemon as the supervisor sees it. Production forwards to
// AuxSelectedStateHome; tests drive a fake. Blocking calls run on a worker.
class DaemonPeer {
 public:
  virtual ~DaemonPeer() = default;
  // UI sequence, cheap. The epoch of the live selected daemon, else 0.
  virtual uint64_t Epoch() = 0;
  // UI sequence. Resolves the selection, with its signature checks.
  virtual peer::SelectedStateHomeResolution Read() = 0;
  virtual bool ChildLost() = 0;
  // UI sequence, cheap. Outside shutdown, the pid of the selected daemon's
  // process while it runs unreaped with its peer gone or its ready pulse
  // stopped (its JS side ended), else 0.
  virtual int LiveChildWithoutPeer() = 0;
  virtual void RefuseRelaunch() = 0;
  virtual bool TerminateChildForShutdown() = 0;
  // Ends the live selected child outside shutdown: SIGTERM, or SIGKILL when
  // `force`. Only the original, unreaped child is ever signalled.
  virtual bool EndUnresponsiveChild(bool force) = 0;
  // UI sequence, non-blocking. Reaps exited children nothing else owns.
  virtual void ReapRetainedChildren() = 0;
  virtual peer::SelectedStateHomeObservation InspectChildForShutdown() = 0;
  virtual peer::BrowserShutdownObservation InspectBrowserShutdown() = 0;
  virtual peer::SelectedStateHomeObservation Close() = 0;
  // Worker only, blocking.
  virtual peer::SelectedStateHomeResolution Relaunch() = 0;
  virtual peer::NativeDaemonSignatureReply ObserveSignature(
      const std::string& challenge) = 0;
  virtual void WaitForExit(int pid, base::TimeDelta timeout) = 0;
  // UI sequence. Registers an optional wakeup hint fired when the authenticated
  // native daemon reports its HTTP server is listening and ready.
  virtual void SetHttpReadyCallback(base::RepeatingClosure callback) {}
};

// UI-sequence owner of the adopted native daemon. Must call Shutdown
// and retain until its completion before destruction.
//
// Supervision uses the OpenCode background service state machine.
// Copyright (c) 2025 opencode. See chromium/licenses/opencode.txt (MIT).
// Callers arriving mid-attempt join it. A valid token is
// kept while a renewal runs; a failure is not replayed to the next caller,
// who starts a fresh attempt; the selected daemon is adopted, then verified by
// its health pid; restarts are capped. Results of an older attempt are ignored.
class DaemonSupervisor : public base::PowerSuspendObserver {
 public:
  enum class State {
    kStopped,
    kStarting,
    kAuthenticating,
    kReady,
    kFailed,
    kStopping
  };
  // The explicit machine. State is what observers see.
  enum class Phase {
    kIdle,            // Not started.
    kWaiting,         // The adopted daemon is starting or not yet verified.
    kRelaunching,     // Its native owner is launching a replacement.
    kAuthenticating,  // Challenge, native signature, session; no valid token.
    kReady,
    kRenewing,        // Ready; a renewal exchange runs and the token stays valid.
    kBackoff,         // Failed; the retry timer is armed.
    kClosed,          // The native route closed. Terminal until restart.
    kQuiescing,       // Quit during an exchange: it may finish for /shutdown.
    kStopping,
    kStopped,         // Terminal.
    kDrainFailed,     // Terminal: the daemon's exit could not be verified.
  };
  enum class Event {
    kStart,
    kUnavailable,        // The selection is not current yet.
    kChildLost,          // The daemon exited; a replacement may run.
    kRelaunchCapped,     // Three replacements in five minutes.
    kRelaunched,
    kRelaunchFailed,
    kSelectionClosed,
    kHealthy,            // Health verified and the token is valid.
    kNeedsToken,         // Health verified; no token or it is near expiry.
    kUnhealthy,
    kActivationExpired,  // Timer.
    kAuthRequested,      // A caller needs a fresh token.
    kSessionIssued,
    kAuthFailed,
    kRenewalFailed,      // A renewal failed while the old token is still valid.
    kRetryFired,         // Timer.
    kQuiesce,
    kQuiesceDeadline,    // Timer.
    kDrained,
    kDrainFailed,
  };
  using StateCallback = base::RepeatingCallback<void(State, std::string)>;
  using AuthorizationCallback =
      base::OnceCallback<void(std::optional<std::string>)>;
  ~DaemonSupervisor() override;
  // Sources the home/process only from the actual installed native owner.
  static std::unique_ptr<DaemonSupervisor> AdoptInstalledNativeChild(
      scoped_refptr<network::SharedURLLoaderFactory> factory,
      StateCallback changed);
  void Start();
  void SetStateCallback(StateCallback callback) {
    changed_ = std::move(callback);
  }
  using DirectDaemonQuiesceCallback =
      base::OnceCallback<void(DirectDaemonQuiesceResult)>;
  // Terminal until browser restart. Admission closes before returning; the
  // asynchronous result reports only the owned daemon, never all writers.
  void QuiesceDirectDaemonForMigration(DirectDaemonQuiesceCallback done);
  void Shutdown(base::OnceClosure done);
  State state() const { return StateOf(phase_); }
  std::string detail() const {
    return notified_ ? notified_->second : std::string();
  }
  const char* authentication_step() const {
    constexpr std::array<const char*, 4> steps = {"idle", "challenge", "signature", "session"};
    return steps[static_cast<unsigned>(step_)];
  }
  uint64_t request_generation() const { return attempt_; }
  // The epoch of the selected daemon while it is owned, else 0. A token
  // renewed by the same daemon keeps it; a replacement daemon has another.
  uint64_t daemon_epoch() const;
  // Authenticating again with the daemon that issued the last token, which
  // stayed healthy: a renewal that needs a fresh exchange (an expired or
  // refused token), not a daemon that is starting.
  bool Reauthenticating() const;
  bool healthy() const;
  const std::string& authorization() const;
  // UI sequence; completion is always posted. Force invalidates the cached
  // token and joins or starts the same real installation challenge/session.
  void RequestAuthorization(bool force, AuthorizationCallback callback);

 private:
  friend class DaemonSupervisorTest;
  // One step of the challenge/signature/session exchange.
  enum class Step { kNone, kChallenge, kSignature, kSession };
  DaemonSupervisor(std::shared_ptr<DaemonPeer> peer,
                   scoped_refptr<network::SharedURLLoaderFactory> factory,
                   StateCallback changed);
  // The one transition table. nullopt is an illegal move.
  static std::optional<Phase> Next(Phase phase, Event event);
  static State StateOf(Phase phase);
  bool Dispatch(Event event, std::string detail = {});
  void Enter(Phase previous, Event event, std::string detail);
  // Reads the selection again, with its own signature and directory checks:
  // nothing reports the daemon as owned, or hands out its token, on an older
  // read. Owned() checks a read just made.
  bool Current() const;
  bool Owned(const peer::SelectedStateHomeResolution& selected) const;
  bool TokenValid() const;
  base::TimeDelta WaitingPollDelay(base::TimeTicks now) const;
  base::TimeDelta SignatureObservePollDelay(base::TimeTicks now) const;
  void OnDaemonHttpReadyHint();
  void Poll();
  void EndChildThatNeverAnswers();
  void EndChildWhosePeerIsLost();
  void DidReadHealth(uint64_t attempt, std::optional<std::string> body);
  void RelaunchOrCap();
  void DidRelaunch(uint64_t attempt, peer::SelectedStateHomeResolution selected);
  bool Exchanging() const;
  void BeginExchange();
  void RunExchange();
  void DidReadChallenge(uint64_t attempt, std::optional<std::string> body);
  void ObserveSignature();
  void DidObserveSignature(uint64_t attempt, peer::NativeDaemonSignatureReply reply);
  void DidReadSession(uint64_t attempt, std::optional<std::string> body);
  bool RetryExchangeAfterTransportFailure();
  void FailExchange(std::string reason);
  void CompleteAuthorizationRequests(std::optional<std::string> result);
  void Request(std::string path,
               std::optional<std::string> body,
               base::OnceCallback<void(std::optional<std::string>)> done,
               std::optional<std::string> authorization_override = std::nullopt);
  // The same request after the caller's own read has just shown the daemon owned.
  void Send(std::string path,
            std::optional<std::string> body,
            base::OnceCallback<void(std::optional<std::string>)> done,
            std::optional<std::string> authorization_override = std::nullopt);
  void BeginStopping();
  void TerminateForShutdown();
  void FinishNativeShutdown();
  void AwaitChildExit(int pid);
  void DidFinishShutdown(DirectDaemonDrainResult result);
  void Notify(std::string detail);
  // base::PowerSuspendObserver:
  void OnResume() override;

  const std::shared_ptr<DaemonPeer> peer_;
  const scoped_refptr<network::SharedURLLoaderFactory> factory_;
  StateCallback changed_;
  Phase phase_ = Phase::kIdle;
  Step step_ = Step::kNone;
  // Grows with every poll, relaunch and exchange; a reply of an older one is
  // ignored.
  uint64_t attempt_ = 0;
  bool admission_closed_ = false;
  // The most recent selection read; every ownership check reads it again.
  mutable peer::SelectedStateHomeResolution selected_{peer::SelectedStateHomeRoute::unselected};
  // The daemon a token was issued by: a replacement never receives it.
  uint64_t token_epoch_ = 0;
  bool healthy_ = false;
  bool http_ready_hint_pending_ = false;
  int ready_health_misses_ = 0;
  int last_health_pid_ = 0;
  base::TimeTicks last_healthy_;
  // The child that used up an activation allowance without becoming ready,
  // and how many in a row it has used.
  int unanswered_pid_ = 0;
  int unanswered_activations_ = 0;
  // The selected daemon process first seen running without its peer, when,
  // and how many of its two ends (SIGTERM, then SIGKILL) were sent.
  int peer_lost_pid_ = 0;
  base::TimeTicks peer_lost_since_;
  int peer_lost_ends_ = 0;
  // When Poll last ran: a much longer gap means the browser itself did not run.
  // Until stall_settled_, after such a gap, nothing is named.
  base::TimeTicks last_poll_, stall_settled_;
  int exchange_transport_retries_ = 0;
  std::optional<std::string> challenge_id_, challenge_;
  std::deque<base::TimeTicks> relaunches_;
  std::string authorization_;
  // The daemon checks a token's expiry by the wall clock, so this side does too.
  raw_ptr<const base::Clock> clock_ = base::DefaultClock::GetInstance();
  base::Time token_expires_;
  base::TimeTicks waiting_started_, signature_started_;
  base::TimeTicks signature_deadline_, native_shutdown_deadline_;
  static constexpr base::TimeDelta kFirstRetryDelay = base::Seconds(5);
  base::TimeDelta retry_delay_ = kFirstRetryDelay;
  std::vector<AuthorizationCallback> authorization_waiters_;
  std::vector<DirectDaemonQuiesceCallback> quiesce_waiters_;
  std::optional<DirectDaemonQuiesceResult> quiesce_result_;
  std::unique_ptr<network::SimpleURLLoader> loader_;
  base::OneShotTimer timer_;
  base::OneShotTimer activation_timer_;
  base::OneShotTimer quiesce_timer_;
  // What observers last saw, so a poll that changes nothing notifies no one.
  std::optional<std::pair<State, std::string>> notified_;
  std::set<std::pair<int, int>> logged_illegal_;
  base::WeakPtrFactory<DaemonSupervisor> weak_{this};
};
}  // namespace aux
#endif
