// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Lifecycle of the adopted native daemon.
// The class comment describes the attempt and renewal rules.
// See chromium/NOTICES.md for component credits.
#include "chrome/browser/aux/daemon_supervisor.h"

#include <algorithm>

#include "build/build_config.h"
#if BUILDFLAG(IS_POSIX)
#include <cerrno>
#include <fcntl.h>
#include <sys/event.h>
#include <sys/stat.h>
#include <unistd.h>
#include <sys/wait.h>
#endif

#include "base/check.h"
#include "base/files/file_util.h"
#include "base/files/scoped_file.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/memory/ptr_util.h"
#include "base/path_service.h"
#include "base/base_paths.h"
#include "base/power_monitor/power_monitor.h"
#include "base/posix/eintr_wrapper.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/threading/platform_thread.h"
#include "chrome/browser/aux/AuxNativeParentColdLaunch.h"
#include "chrome/browser/aux/aux_startup_marks.h"
#include "chrome/browser/aux/AuxOwnedNativePeerChild.h"
#include "chrome/browser/aux/installation_auth.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
namespace aux {
struct DirectDaemonDrainResult {
  bool exited = false;
  std::optional<int> exit_code;
};
namespace {
using Phase = DaemonSupervisor::Phase;
using Event = DaemonSupervisor::Event;
using State = DaemonSupervisor::State;
// A ready daemon is checked this often; a starting one polls rapidly at
// launch and steps back to kWaitingPoll so steady-state polling is unchanged.
constexpr base::TimeDelta kReadyPollInterval = base::Seconds(5);
constexpr base::TimeDelta kWaitingFastPoll = base::Milliseconds(25);
constexpr base::TimeDelta kWaitingWarmPoll = base::Milliseconds(50);
constexpr base::TimeDelta kWaitingPoll = base::Milliseconds(250);
// How long a daemon may take to become ready before it counts as failed.
constexpr base::TimeDelta kActivationAllowance = base::Seconds(90);
// A failed daemon is retried after kFirstRetryDelay, doubling to at most a minute.
constexpr base::TimeDelta kMaxRetryDelay = base::Minutes(1);
// The native peer must answer one signature challenge within this time.
constexpr base::TimeDelta kNativeSignatureDeadline = base::Seconds(30);
constexpr base::TimeDelta kSignatureFastPoll = base::Milliseconds(25);
constexpr base::TimeDelta kSignatureWarmPoll = base::Milliseconds(50);
constexpr base::TimeDelta kSignatureObservePoll = base::Milliseconds(250);
// Consecutive failed health checks before a Ready daemon counts as gone.
constexpr int kReadyHealthMisses = 3;
// Lost exchange replies retried before the attempt fails.
constexpr int kExchangeTransportRetries = 3;
// A token this close to expiry is renewed while it is still in use.
constexpr base::TimeDelta kRenewalLead = base::Minutes(5);
// How long Quit lets an exchange already under way finish for /shutdown.
constexpr base::TimeDelta kShutdownAuthenticationDeadline = base::Seconds(2);
// At most this many replacements in kRelaunchWindow; then the failure backoff.
constexpr size_t kRelaunchLimit = 3;
constexpr base::TimeDelta kRelaunchWindow = base::Minutes(5);
// Activation allowances the same live process may use up without once
// becoming ready before it is ended, so the lost-child path replaces it.
constexpr int kUnansweredActivationLimit = 2;
// A daemon whose JS side ended while its process stays alive waits for a
// browser teardown that never comes. It is seen once its ready pulse is 10 s
// old (or its peer is gone); after kPeerLostGrace more it is sent SIGTERM, and
// after a further kPeerLostTermAllowance SIGKILL, so its monitor reaps it and
// the lost-child relaunch replaces it. The grace outlasts a pulse that resumes:
// after the browser itself was stopped and continued, the pulses queued on its
// port are received at once, and a new one comes every 3 s.
constexpr base::TimeDelta kPeerLostGrace = base::Seconds(5);
constexpr base::TimeDelta kPeerLostTermAllowance = base::Seconds(5);
// Polls come at most kReadyPollInterval apart (a backoff or a relaunch adds a
// little). A longer gap means the browser itself did not run: stopped and
// continued, or its UI thread held. The pulse then reads as old as that
// gap until the monitor has taken the pulses queued meanwhile, so such a poll
// starts nothing. The next pulse can still confirm a healthy daemon
// after the browser resumes.
constexpr base::TimeDelta kSupervisorStall = base::Seconds(8);
// After such a gap, nothing is named for a pulse interval (3 s) and a margin:
// the polls the timer runs to catch up come right behind the stalled one, before
// the monitor has taken the queued pulses. A healthy daemon may
// need several seconds to report readiness again.
constexpr base::TimeDelta kStallSettle = base::Seconds(4);
// A wait for an exit that came back sooner than this did not wait.
constexpr base::TimeDelta kExitWaitFloor = base::Milliseconds(50);

// Keep the reason outside the supervised process. An unresponsive main
// thread cannot write its own shutdown log. Only fixed events and numbers
// go here, never the health body, selection detail or request parameters.
void RecordSupervision(const char* reason, int pid, base::TimeTicks healthy,
                       int count = 0, bool sent = false) {
  const auto age = healthy.is_null() ? -1 :
      (base::TimeTicks::Now() - healthy).InMilliseconds();
  std::string line = std::to_string(base::Time::Now().InMillisecondsSinceUnixEpoch()) +
      " browser=" + std::to_string(getpid()) + " pid=" + std::to_string(pid) +
      " event=" + reason + " healthy_ago_ms=" + std::to_string(age) +
      " count=" + std::to_string(count) + " sent=" + std::to_string(sent) + "\n";
  base::ThreadPool::PostTask(FROM_HERE, {base::MayBlock(), base::TaskPriority::BEST_EFFORT},
      base::BindOnce([](std::string text) {
        base::FilePath home;
        if (!base::PathService::Get(base::DIR_HOME, &home)) return;
        const auto file = home.AppendASCII("Library/Logs/Aux/daemon-supervisor.log");
        base::ScopedFD fd(open(file.value().c_str(),
            O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0600));
        struct stat st{};
        if (!fd.is_valid() || fstat(fd.get(), &st) || !S_ISREG(st.st_mode) ||
            st.st_uid != geteuid() || st.st_nlink != 1) return;
        if (st.st_size > 262144 && ftruncate(fd.get(), 0)) return;
        (void)HANDLE_EINTR(write(fd.get(), text.data(), text.size()));
      }, std::move(line)));
}

// Blocks until `pid` exits or `timeout` passes, from the kernel's exit
// event rather than a poll. Watching never signals the process.
void WaitForProcessExit(pid_t pid, base::TimeDelta timeout) {
  base::ScopedFD queue(kqueue());
  if (!queue.is_valid()) {
    base::PlatformThread::Sleep(std::min(timeout, base::Milliseconds(250)));
    return;
  }
  struct kevent change;
  EV_SET(&change, pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, nullptr);
  struct kevent event;
  const timespec wait = timeout.ToTimeSpec();
  const int events = HANDLE_EINTR(kevent(queue.get(), &change, 1, &event, 1, &wait));
  // A process that already exited but is not reaped yet fails the registration
  // at once (ESRCH). Its owner still has to reap it: pause, so the caller's
  // next look is not a spin between this pool and its own sequence.
  if (events < 0 || (events == 1 && (event.flags & EV_ERROR)))
    base::PlatformThread::Sleep(std::clamp(timeout, base::TimeDelta(), kExitWaitFloor));
}
class NativeDaemonPeer final : public DaemonPeer {
 public:
  uint64_t Epoch() override { return peer::NativeSelectedStateHomeEpoch(); }
  peer::SelectedStateHomeResolution Read() override {
    return peer::ReadNativeSelectedStateHome();
  }
  bool ChildLost() override { return peer::NativeSelectedChildLost(); }
  int LiveChildWithoutPeer() override {
    return peer::NativeSelectedLiveChildWithoutPeer();
  }
  void RefuseRelaunch() override { peer::RefuseNativeDaemonRelaunch(); }
  bool TerminateChildForShutdown() override {
    return peer::TerminateNativeSelectedOwnedChildForShutdown();
  }
  bool EndUnresponsiveChild(bool force) override {
    return peer::EndUnresponsiveNativeSelectedOwnedChild(force);
  }
  void ReapRetainedChildren() override {
    peer::OwnedNativePeerChild::PollRetainedOwnedChildren();
  }
  peer::SelectedStateHomeObservation InspectChildForShutdown() override {
    return peer::InspectNativeSelectedOwnedChildForShutdown();
  }
  peer::BrowserShutdownObservation InspectBrowserShutdown() override {
    return peer::InspectNativeBrowserShutdown();
  }
  peer::SelectedStateHomeObservation Close() override {
    return peer::CloseNativeSelectedStateHome();
  }
  peer::SelectedStateHomeResolution Relaunch() override {
    return peer::RelaunchSealedNativeDaemon();
  }
  peer::NativeDaemonSignatureReply ObserveSignature(
      const std::string& challenge) override {
    return ObserveNativeDaemonChallenge(challenge, false);
  }
  void WaitForExit(int pid, base::TimeDelta timeout) override {
    WaitForProcessExit(static_cast<pid_t>(pid), timeout);
  }
  void SetHttpReadyCallback(base::RepeatingClosure callback) override {
    peer::SetNativeDaemonHttpReadyObserver(std::move(callback));
  }
};
constexpr auto kAnnotation = net::DefineNetworkTrafficAnnotation(
    "aux_owned_daemon",
    R"(semantics {sender:"Aux native browser" description:"Readiness, installation authentication and shutdown of the bundled local Aux daemon." trigger:"Browser startup, local service recovery or browser exit." data:"Local health metadata, installation challenge signature and short-lived authorization token." destination:LOCAL} policy {cookies_allowed:NO setting:"Required local Aux browser infrastructure." policy_exception_justification:"No remote service is contacted."})");
}  // namespace

std::optional<BundlePaths> BundlePaths::FromBrowserExecutable() {
  base::FilePath executable;
  if (!base::PathService::Get(base::FILE_EXE, &executable)) {
    return std::nullopt;
  }
  const auto contents = executable.DirName().DirName();
  if (contents.BaseName().value() != "Contents") {
    return std::nullopt;
  }
  BundlePaths paths;
  paths.root = contents.AppendASCII("Resources/aux");
  paths.daemon_executable = paths.root.AppendASCII(
      "apps/daemon/Aux Daemon.app/Contents/MacOS/aux-daemon");
  paths.node = paths.root.AppendASCII("agent-runtime/node/bin/node");
  paths.daemon_script = paths.root.AppendASCII(
      "apps/daemon/Aux Daemon.app/Contents/Resources/node-development/index.mjs");
  paths.agent_extension = paths.root.AppendASCII("apps/extension/dist");
  paths.vault_extension = paths.root.AppendASCII("apps/vault/dist");
  std::string marker;
  if (!base::ReadFileToString(paths.root.AppendASCII("bundle.json"), &marker)) {
    return std::nullopt;
  }
  auto bundle = base::JSONReader::ReadDict(marker, base::JSON_PARSE_RFC);
  if (!bundle || bundle->FindInt("version") != 1 ||
      !bundle->FindString("implementation") ||
      // "aux" is the current value; assemblies through build 577 wrote
      // "supplied" (chrome/app/aux_packaged_state_identity.h).
      (*bundle->FindString("implementation") != "aux" &&
       *bundle->FindString("implementation") != "supplied")) {
    return std::nullopt;
  }
  if (const auto* runtime = bundle->FindString("daemonRuntime")) {
    if (*runtime == "provided-node-development") {
      paths.daemon_executable = paths.node;
    } else if (*runtime != "provided-sea") {
      return std::nullopt;
    }
  }
  return paths;
}

DaemonSupervisor::DaemonSupervisor(
    std::shared_ptr<DaemonPeer> peer,
    scoped_refptr<network::SharedURLLoaderFactory> factory,
    StateCallback changed)
    : peer_(std::move(peer)),
      factory_(std::move(factory)),
      changed_(std::move(changed)) {
  base::PowerMonitor::GetInstance()->AddPowerSuspendObserver(this);
  peer_->SetHttpReadyCallback(base::BindRepeating(
      &DaemonSupervisor::OnDaemonHttpReadyHint, weak_.GetWeakPtr()));
}
DaemonSupervisor::~DaemonSupervisor() {
  peer_->SetHttpReadyCallback(base::RepeatingClosure());
  base::PowerMonitor::GetInstance()->RemovePowerSuspendObserver(this);
}

void DaemonSupervisor::OnResume() {
  // Nothing ran while the Mac slept, and the token aged by the wall clock
  // meanwhile: check it now rather than at the next poll, so a renewal it
  // became due for runs before a request is refused with it.
  if (phase_ == Phase::kReady)
    timer_.Start(FROM_HERE, base::TimeDelta(),
                 base::BindOnce(&DaemonSupervisor::Poll, weak_.GetWeakPtr()));
}

std::unique_ptr<DaemonSupervisor> DaemonSupervisor::AdoptInstalledNativeChild(
    scoped_refptr<network::SharedURLLoaderFactory> factory,
    StateCallback changed) {
  auto peer = std::make_shared<NativeDaemonPeer>();
  auto selected = peer->Read();
  if (selected.route != peer::SelectedStateHomeRoute::current ||
      selected.child_pid <= 1)
    return {};
  auto supervisor = base::WrapUnique(
      new DaemonSupervisor(std::move(peer), std::move(factory), std::move(changed)));
  supervisor->selected_ = selected;
  return supervisor;
}

// static
std::optional<Phase> DaemonSupervisor::Next(Phase phase, Event event) {
  switch (phase) {
    case Phase::kIdle:
      if (event == Event::kStart) return Phase::kWaiting;
      if (event == Event::kQuiesce) return Phase::kStopping;
      return std::nullopt;
    case Phase::kWaiting:
      switch (event) {
        case Event::kStart:
        case Event::kUnavailable:
        case Event::kUnhealthy: return Phase::kWaiting;
        case Event::kChildLost: return Phase::kRelaunching;
        case Event::kRelaunchCapped:
        case Event::kActivationExpired: return Phase::kBackoff;
        case Event::kSelectionClosed: return Phase::kClosed;
        case Event::kHealthy: return Phase::kReady;
        case Event::kNeedsToken: return Phase::kAuthenticating;
        case Event::kQuiesce: return Phase::kStopping;
        default: return std::nullopt;
      }
    case Phase::kRelaunching:
      switch (event) {
        case Event::kStart: return Phase::kRelaunching;
        case Event::kRelaunched: return Phase::kWaiting;
        case Event::kRelaunchFailed: return Phase::kBackoff;
        case Event::kQuiesce: return Phase::kStopping;
        default: return std::nullopt;
      }
    case Phase::kAuthenticating:
      switch (event) {
        // Callers that arrive mid-attempt join it.
        case Event::kStart:
        case Event::kAuthRequested: return Phase::kAuthenticating;
        case Event::kSessionIssued: return Phase::kReady;
        case Event::kAuthFailed: return Phase::kBackoff;
        case Event::kUnavailable:
        case Event::kUnhealthy: return Phase::kWaiting;
        case Event::kSelectionClosed: return Phase::kClosed;
        // No token yet: the exchange may finish so /shutdown can be sent.
        case Event::kQuiesce: return Phase::kQuiescing;
        default: return std::nullopt;
      }
    case Phase::kReady:
      switch (event) {
        case Event::kStart:
        case Event::kHealthy: return Phase::kReady;
        case Event::kNeedsToken: return Phase::kRenewing;
        case Event::kAuthRequested: return Phase::kAuthenticating;
        case Event::kUnavailable:
        case Event::kUnhealthy: return Phase::kWaiting;
        case Event::kChildLost: return Phase::kRelaunching;
        case Event::kRelaunchCapped: return Phase::kBackoff;
        case Event::kSelectionClosed: return Phase::kClosed;
        case Event::kQuiesce: return Phase::kStopping;
        default: return std::nullopt;
      }
    case Phase::kRenewing:
      switch (event) {
        case Event::kStart: return Phase::kRenewing;
        case Event::kSessionIssued: return Phase::kReady;
        // The last good token stays in use: the failure is not replayed.
        case Event::kRenewalFailed: return Phase::kReady;
        case Event::kAuthFailed: return Phase::kBackoff;
        case Event::kAuthRequested: return Phase::kAuthenticating;
        case Event::kUnavailable:
        case Event::kUnhealthy: return Phase::kWaiting;
        case Event::kSelectionClosed: return Phase::kClosed;
        case Event::kQuiesce: return Phase::kStopping;
        default: return std::nullopt;
      }
    case Phase::kBackoff:
      switch (event) {
        case Event::kStart:
        case Event::kRetryFired: return Phase::kWaiting;
        // The next caller starts a fresh attempt instead of receiving the failure.
        case Event::kAuthRequested: return Phase::kAuthenticating;
        case Event::kQuiesce: return Phase::kStopping;
        default: return std::nullopt;
      }
    case Phase::kClosed:
      if (event == Event::kQuiesce) return Phase::kStopping;
      return std::nullopt;
    case Phase::kQuiescing:
      switch (event) {
        case Event::kQuiesce: return Phase::kQuiescing;
        case Event::kSessionIssued:
        case Event::kAuthFailed:
        case Event::kQuiesceDeadline:
        case Event::kUnavailable:
        case Event::kUnhealthy:
        case Event::kSelectionClosed: return Phase::kStopping;
        default: return std::nullopt;
      }
    case Phase::kStopping:
      switch (event) {
        case Event::kQuiesce: return Phase::kStopping;
        case Event::kDrained: return Phase::kStopped;
        case Event::kDrainFailed: return Phase::kDrainFailed;
        default: return std::nullopt;
      }
    case Phase::kStopped:
    case Phase::kDrainFailed:
      if (event == Event::kQuiesce) return phase;
      return std::nullopt;
  }
  return std::nullopt;
}

// static
State DaemonSupervisor::StateOf(Phase phase) {
  switch (phase) {
    case Phase::kIdle:
    case Phase::kStopped: return State::kStopped;
    case Phase::kWaiting:
    case Phase::kRelaunching: return State::kStarting;
    case Phase::kAuthenticating: return State::kAuthenticating;
    case Phase::kReady:
    case Phase::kRenewing: return State::kReady;
    case Phase::kBackoff:
    case Phase::kClosed:
    case Phase::kDrainFailed: return State::kFailed;
    case Phase::kQuiescing:
    case Phase::kStopping: return State::kStopping;
  }
  return State::kFailed;
}

bool DaemonSupervisor::Dispatch(Event event, std::string detail) {
  const auto next = Next(phase_, event);
  if (!next) {
    // The phase holds. Logged once per move in release builds.
    if (logged_illegal_.insert({static_cast<int>(phase_), static_cast<int>(event)}).second) {
      LOG(ERROR) << "Aux daemon supervisor: illegal move from phase "
                 << static_cast<int>(phase_) << " on event "
                 << static_cast<int>(event);
    }
    DCHECK(false) << "Illegal daemon supervisor move";
    return false;
  }
  const Phase previous = phase_;
  phase_ = *next;
  Enter(previous, event, std::move(detail));
  return true;
}

void DaemonSupervisor::Enter(Phase previous, Event event, std::string detail) {
  const auto now = base::TimeTicks::Now();
  switch (phase_) {
    case Phase::kIdle:
      return;
    case Phase::kWaiting:
      if (previous != Phase::kWaiting) {
        waiting_started_ = now;
        healthy_ = false;
        authorization_.clear();
        token_expires_ = base::Time();
        step_ = Step::kNone;
        challenge_id_.reset();
        challenge_.reset();
        loader_.reset();
        CompleteAuthorizationRequests(std::nullopt);
        activation_timer_.Start(FROM_HERE, kActivationAllowance,
            base::BindOnce(base::IgnoreResult(&DaemonSupervisor::Dispatch),
                           weak_.GetWeakPtr(), Event::kActivationExpired,
                           std::string("Bundled daemon did not become ready")));
      }
      {
        const bool immediate = previous != Phase::kWaiting || http_ready_hint_pending_;
        http_ready_hint_pending_ = false;
        timer_.Start(FROM_HERE,
                     immediate ? base::TimeDelta() : WaitingPollDelay(now),
                     base::BindOnce(&DaemonSupervisor::Poll, weak_.GetWeakPtr()));
      }
      Notify(detail.empty() ? "Waiting for current native provider readiness" : detail);
      return;
    case Phase::kRelaunching: {
      if (previous == Phase::kRelaunching) return;
      activation_timer_.Stop();
      timer_.Stop();
      loader_.reset();
      healthy_ = false;
      authorization_.clear();
      token_expires_ = base::Time();
      CompleteAuthorizationRequests(std::nullopt);
      relaunches_.push_back(now);
      const uint64_t attempt = ++attempt_;
      // CONTINUE_ON_SHUTDOWN: Quit never waits on a relaunch, which also
      // stops itself once Quit refuses it.
      base::ThreadPool::PostTaskAndReplyWithResult(
          FROM_HERE,
          {base::MayBlock(), base::WithBaseSyncPrimitives(),
           base::TaskShutdownBehavior::CONTINUE_ON_SHUTDOWN},
          base::BindOnce([](std::shared_ptr<DaemonPeer> peer) { return peer->Relaunch(); },
                         peer_),
          base::BindOnce(&DaemonSupervisor::DidRelaunch, weak_.GetWeakPtr(), attempt));
      Notify("Bundled daemon exited; starting a replacement");
      return;
    }
    case Phase::kAuthenticating:
      activation_timer_.Stop();
      // A request that joins, or a renewal the caller forced, keeps the
      // exchange already in flight.
      if (previous != Phase::kAuthenticating && previous != Phase::kRenewing)
        BeginExchange();
      Notify(detail);
      return;
    case Phase::kRenewing:
      if (previous != Phase::kRenewing) BeginExchange();
      Notify(detail);
      return;
    case Phase::kReady:
      activation_timer_.Stop();
      step_ = Step::kNone;
      challenge_id_.reset();
      challenge_.reset();
      ready_health_misses_ = 0;
      http_ready_hint_pending_ = false;
      unanswered_pid_ = 0;
      unanswered_activations_ = 0;
      retry_delay_ = kFirstRetryDelay;
      CompleteAuthorizationRequests(TokenValid() ? std::make_optional(authorization_)
                                                 : std::nullopt);
      timer_.Start(FROM_HERE, kReadyPollInterval,
                   base::BindOnce(&DaemonSupervisor::Poll, weak_.GetWeakPtr()));
      Notify({});
      return;
    case Phase::kBackoff:
      if (event == Event::kActivationExpired) EndChildThatNeverAnswers();
      activation_timer_.Stop();
      loader_.reset();
      step_ = Step::kNone;
      challenge_id_.reset();
      challenge_.reset();
      authorization_.clear();
      token_expires_ = base::Time();
      CompleteAuthorizationRequests(std::nullopt);
      // Recover on our own instead of staying failed until the browser restarts.
      timer_.Start(FROM_HERE, retry_delay_,
                   base::BindOnce(base::IgnoreResult(&DaemonSupervisor::Dispatch),
                                  weak_.GetWeakPtr(), Event::kRetryFired, std::string()));
      retry_delay_ = std::min(retry_delay_ * 2, kMaxRetryDelay);
      Notify(detail);
      return;
    case Phase::kClosed:
      admission_closed_ = true;
      activation_timer_.Stop();
      timer_.Stop();
      loader_.reset();
      healthy_ = false;
      authorization_.clear();
      CompleteAuthorizationRequests(std::nullopt);
      Notify(detail);
      return;
    case Phase::kQuiescing:
      if (previous != Phase::kQuiescing) {
        quiesce_timer_.Start(FROM_HERE, kShutdownAuthenticationDeadline,
            base::BindOnce(base::IgnoreResult(&DaemonSupervisor::Dispatch),
                           weak_.GetWeakPtr(), Event::kQuiesceDeadline, std::string()));
      }
      Notify({});
      return;
    case Phase::kStopping:
      if (previous != Phase::kStopping) BeginStopping();
      return;
    case Phase::kStopped:
    case Phase::kDrainFailed:
      if (previous != phase_) Notify(detail);
      return;
  }
}

void DaemonSupervisor::Notify(std::string detail) {
  const auto state = StateOf(phase_);
  if (notified_ && notified_->first == state && notified_->second == detail) return;
  if (!notified_ || notified_->first != state) {
    LOG(INFO) << "Aux daemon state " << static_cast<int>(state)
              << " epoch=" << selected_.epoch << " pid=" << selected_.child_pid
              << " " << detail;
  }
  notified_ = std::make_pair(state, detail);
  changed_.Run(state, std::move(detail));
}

bool DaemonSupervisor::Current() const {
  // Revalidate on every check. The selected home's own
  // cache bounds how old its signature and directory checks may be.
  selected_ = peer_->Read();
  return Owned(selected_);
}
bool DaemonSupervisor::Owned(const peer::SelectedStateHomeResolution& selected) const {
  return selected.route == peer::SelectedStateHomeRoute::current &&
         selected.epoch != 0 && selected.child_pid > 1 &&
         peer_->Epoch() == selected.epoch;
}
bool DaemonSupervisor::TokenValid() const {
  return !authorization_.empty() && token_expires_ > clock_->Now() &&
         token_epoch_ == selected_.epoch;
}
bool DaemonSupervisor::Exchanging() const {
  return phase_ == Phase::kAuthenticating || phase_ == Phase::kRenewing ||
         phase_ == Phase::kQuiescing;
}
uint64_t DaemonSupervisor::daemon_epoch() const {
  return Current() ? selected_.epoch : 0;
}
bool DaemonSupervisor::Reauthenticating() const {
  return phase_ == Phase::kAuthenticating && healthy_ && token_epoch_ != 0 &&
         token_epoch_ == selected_.epoch;
}
bool DaemonSupervisor::healthy() const {
  return healthy_ && Current();
}
const std::string& DaemonSupervisor::authorization() const {
  static const auto* empty = new std::string;
  return Current() && token_epoch_ == selected_.epoch ? authorization_ : *empty;
}

void DaemonSupervisor::Start() {
  if (admission_closed_) return;
  if (phase_ == Phase::kIdle || phase_ == Phase::kBackoff) Dispatch(Event::kStart);
}

void DaemonSupervisor::EndChildThatNeverAnswers() {
  // A daemon that exits is replaced through ChildLost. One that stays alive
  // without ever becoming ready (a blocked event loop) would otherwise be
  // waited on forever: end it, and the same path replaces it, cap included.
  const int pid = selected_.route == peer::SelectedStateHomeRoute::current
                      ? selected_.child_pid : 0;
  if (pid <= 1) {
    unanswered_pid_ = 0;
    unanswered_activations_ = 0;
    return;
  }
  if (pid != unanswered_pid_) {
    unanswered_pid_ = pid;
    unanswered_activations_ = 0;
  }
  if (++unanswered_activations_ < kUnansweredActivationLimit) {
    RecordSupervision("activation-expired", pid, last_healthy_, unanswered_activations_);
    return;
  }
  // SIGTERM first: a daemon that can still drain does. One that ignored it
  // through a further allowance cannot run its handler, and is killed.
  const bool force = unanswered_activations_ > kUnansweredActivationLimit;
  const bool sent = peer_->EndUnresponsiveChild(force);
  RecordSupervision(force ? "health-kill" : "health-terminate", pid,
                    last_healthy_, unanswered_activations_, sent);
  LOG(WARNING) << "Aux daemon pid=" << pid << " alive but not ready after "
               << unanswered_activations_ << " activation allowances; "
               << (force ? "kill" : "terminate") << (sent ? " sent" : " not sent");
}

void DaemonSupervisor::EndChildWhosePeerIsLost() {
  // Its selection reads unavailable with no pid, so EndChildThatNeverAnswers
  // never names it, and it never exits, so ChildLost never says so.
  const int pid = peer_->LiveChildWithoutPeer();
  if (pid != peer_lost_pid_) {
    peer_lost_pid_ = pid;
    peer_lost_since_ = pid > 1 ? base::TimeTicks::Now() : base::TimeTicks();
    peer_lost_ends_ = 0;
    if (pid > 1)
      LOG(WARNING) << "Aux daemon pid=" << pid
                   << " runs without its peer (EndChildWhosePeerIsLost)";
  }
  if (pid <= 1) return;
  const auto now = base::TimeTicks::Now();
  const auto lost_for = now - peer_lost_since_;
  const int due = lost_for >= kPeerLostGrace + kPeerLostTermAllowance ? 2
                  : lost_for >= kPeerLostGrace                       ? 1
                                                                     : 0;
  while (peer_lost_ends_ < due) {
    const bool force = peer_lost_ends_++ > 0;
    const bool sent = peer_->EndUnresponsiveChild(force);
    RecordSupervision(force ? "peer-kill" : "peer-terminate", pid,
                      last_healthy_, peer_lost_ends_, sent);
    LOG(WARNING) << "Aux daemon pid=" << pid << " without its peer (EndChildWhosePeerIsLost): "
                 << (force ? "kill" : "terminate") << (sent ? " sent" : " not sent");
  }
}

void DaemonSupervisor::OnDaemonHttpReadyHint() {
  if (admission_closed_ || phase_ != Phase::kWaiting) return;
  if (loader_) {
    // A health probe is already in flight; if it raced ahead of listen() and
    // comes back unhealthy, retry immediately rather than waiting a poll bucket.
    http_ready_hint_pending_ = true;
    return;
  }
  http_ready_hint_pending_ = false;
  timer_.Stop();
  Poll();
}

void DaemonSupervisor::Poll() {
  if (admission_closed_ || (phase_ != Phase::kWaiting && phase_ != Phase::kReady)) return;
  // A replacement that was launched but never admitted has no other reaper.
  peer_->ReapRetainedChildren();
  const uint64_t attempt = ++attempt_;
  const auto now = base::TimeTicks::Now();
  if (!last_poll_.is_null() && now - last_poll_ > kSupervisorStall)
    stall_settled_ = now + kStallSettle;
  const bool stalled = now < stall_settled_;
  last_poll_ = now;
  // This poll's one read. healthy(), authorization() and every later step
  // read again for themselves.
  selected_ = peer_->Read();
  switch (selected_.route) {
    case peer::SelectedStateHomeRoute::current:
      break;
    case peer::SelectedStateHomeRoute::closed:
    case peer::SelectedStateHomeRoute::wrongProcess:
      Dispatch(Event::kSelectionClosed, "Selected native daemon closed");
      return;
    case peer::SelectedStateHomeRoute::unselected:
    case peer::SelectedStateHomeRoute::unavailable:
      if (peer_->ChildLost()) {
        RecordSupervision("child-lost", last_health_pid_, last_healthy_);
        RelaunchOrCap();
        return;
      }
      if (stalled) {
        peer_lost_pid_ = 0;
        peer_lost_since_ = base::TimeTicks();
        peer_lost_ends_ = 0;
      } else {
        EndChildWhosePeerIsLost();
      }
      Dispatch(Event::kUnavailable);
      return;
  }
  peer_lost_pid_ = 0;
  peer_lost_since_ = base::TimeTicks();
  peer_lost_ends_ = 0;
  if (!Owned(selected_)) {
    Dispatch(Event::kUnavailable);
    return;
  }
  // The read above is this poll's ownership check.
  Send("/health", std::nullopt,
       base::BindOnce(&DaemonSupervisor::DidReadHealth, weak_.GetWeakPtr(), attempt));
}

void DaemonSupervisor::DidReadHealth(uint64_t attempt, std::optional<std::string> body) {
  if (attempt != attempt_ || admission_closed_ ||
      (phase_ != Phase::kWaiting && phase_ != Phase::kReady))
    return;
  auto health = body ? base::JSONReader::ReadDict(*body, base::JSON_PARSE_RFC)
                     : std::nullopt;
  const bool current = Current();
  const int pid = selected_.child_pid;
  const bool healthy = current && health && health->FindString("service") &&
                       *health->FindString("service") == "aux-daemon" &&
                       health->FindString("version") &&
                       !health->FindString("version")->empty() &&
                       health->FindBool("ready").value_or(false) &&
                       health->FindInt("pid") == pid;
  // One slow or missed reply is not a stopped daemon: a Ready daemon keeps
  // its token until the same process misses several in a row. Another process
  // answering, or none owned, drops it at once.
  if (pid > 1 && pid != last_health_pid_) {
    last_health_pid_ = pid;
    last_healthy_ = base::TimeTicks();
  }
  if (healthy) {
    if (last_healthy_.is_null() || ready_health_misses_ > 0 || phase_ == Phase::kWaiting)
      RecordSupervision("healthy", pid, last_healthy_, ready_health_misses_);
    last_healthy_ = base::TimeTicks::Now();
  } else if (phase_ == Phase::kReady) {
    RecordSupervision(!body ? "no-health-response" : !current ? "selection-changed" :
                      "invalid-health", pid, last_healthy_, ready_health_misses_ + 1);
  }
  const bool same_process = current && (!health || !health->FindInt("pid") ||
                                        health->FindInt("pid") == pid);
  if (!healthy && phase_ == Phase::kReady && same_process &&
      ++ready_health_misses_ < kReadyHealthMisses) {
    timer_.Start(FROM_HERE, base::Seconds(1),
                 base::BindOnce(&DaemonSupervisor::Poll, weak_.GetWeakPtr()));
    return;
  }
  ready_health_misses_ = 0;
  healthy_ = healthy;
  if (!healthy) {
    Dispatch(Event::kUnhealthy);
    return;
  }
  aux::RecordStartupMark(aux::StartupStage::kDaemonHealthy);
  if (TokenValid() && token_expires_ > clock_->Now() + kRenewalLead) {
    Dispatch(Event::kHealthy);
  } else if (TokenValid()) {
    Dispatch(Event::kNeedsToken);
  } else {
    authorization_.clear();
    Dispatch(phase_ == Phase::kReady ? Event::kAuthRequested : Event::kNeedsToken);
  }
}

void DaemonSupervisor::RelaunchOrCap() {
  const auto now = base::TimeTicks::Now();
  while (!relaunches_.empty() && now - relaunches_.front() >= kRelaunchWindow)
    relaunches_.pop_front();
  if (relaunches_.size() >= kRelaunchLimit) {
    LOG(WARNING) << "Aux daemon relaunch held: " << kRelaunchLimit
                 << " replacements in " << kRelaunchWindow.InMinutes() << " minutes";
    Dispatch(Event::kRelaunchCapped,
             "Bundled daemon keeps exiting; waiting before another replacement");
    return;
  }
  Dispatch(Event::kChildLost);
}

void DaemonSupervisor::DidRelaunch(uint64_t attempt,
                                   peer::SelectedStateHomeResolution selected) {
  if (attempt != attempt_ || admission_closed_ || phase_ != Phase::kRelaunching) return;
  if (selected.route != peer::SelectedStateHomeRoute::current) {
    Dispatch(Event::kRelaunchFailed, "Bundled daemon could not be replaced");
    return;
  }
  selected_ = selected;
  Dispatch(Event::kRelaunched);
}

void DaemonSupervisor::CompleteAuthorizationRequests(
    std::optional<std::string> result) {
  auto waiters = std::move(authorization_waiters_);
  authorization_waiters_.clear();
  for (auto& waiter : waiters) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(waiter), result));
  }
}

void DaemonSupervisor::RequestAuthorization(bool force,
                                            AuthorizationCallback callback) {
  if (force) {
    authorization_.clear();
    token_expires_ = base::Time();
  }
  const bool open = phase_ == Phase::kReady || phase_ == Phase::kRenewing ||
                    phase_ == Phase::kAuthenticating || phase_ == Phase::kBackoff;
  if (admission_closed_ || !open || !healthy()) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(callback), std::nullopt));
    return;
  }
  // The last good token stays in use while it is renewed.
  if (TokenValid() && (phase_ == Phase::kReady || phase_ == Phase::kRenewing)) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(callback),
                                 std::make_optional(authorization_)));
    return;
  }
  authorization_waiters_.push_back(std::move(callback));
  if (phase_ == Phase::kAuthenticating) return;  // Joins the attempt in flight.
  Dispatch(Event::kAuthRequested);
}

void DaemonSupervisor::BeginExchange() {
  exchange_transport_retries_ = 0;
  RunExchange();
}

void DaemonSupervisor::RunExchange() {
  if (!Exchanging()) return;
  // The supervisor has one loader: a pending health poll ends here.
  timer_.Stop();
  loader_.reset();
  // Every attempt fetches its own challenge. A failed one is never observed
  // again, so a retired native reply cannot wedge the next attempt.
  challenge_id_.reset();
  challenge_.reset();
  step_ = Step::kChallenge;
  signature_deadline_ = base::TimeTicks::Now() + kNativeSignatureDeadline;
  const uint64_t attempt = ++attempt_;
  Request("/auth/daemon/challenge?clientKind=chromium", std::nullopt,
          base::BindOnce(&DaemonSupervisor::DidReadChallenge, weak_.GetWeakPtr(), attempt));
}

void DaemonSupervisor::DidReadChallenge(uint64_t attempt, std::optional<std::string> body) {
  if (attempt != attempt_ || step_ != Step::kChallenge || !Exchanging()) return;
  if (!Current()) {
    Dispatch(Event::kUnavailable);
    return;
  }
  auto value = body ? base::JSONReader::ReadDict(*body, base::JSON_PARSE_RFC)
                    : std::nullopt;
  const auto* id = value ? value->FindString("challengeId") : nullptr;
  const auto* challenge = value ? value->FindString("challenge") : nullptr;
  if (!id || id->empty() || !challenge || challenge->empty()) {
    if (!body && RetryExchangeAfterTransportFailure()) return;
    FailExchange("Daemon authentication challenge unavailable");
    return;
  }
  challenge_id_ = *id;
  challenge_ = *challenge;
  step_ = Step::kSignature;
  signature_started_ = base::TimeTicks::Now();
  ObserveSignature();
}

base::TimeDelta DaemonSupervisor::WaitingPollDelay(base::TimeTicks now) const {
  if (waiting_started_.is_null()) return kWaitingPoll;
  const base::TimeDelta elapsed = now - waiting_started_;
  if (elapsed < base::Seconds(2)) return kWaitingFastPoll;
  if (elapsed < base::Seconds(5)) return kWaitingWarmPoll;
  return kWaitingPoll;
}

base::TimeDelta DaemonSupervisor::SignatureObservePollDelay(
    base::TimeTicks now) const {
  if (signature_started_.is_null()) return kSignatureObservePoll;
  const base::TimeDelta elapsed = now - signature_started_;
  if (elapsed < base::Milliseconds(500)) return kSignatureFastPoll;
  if (elapsed < base::Seconds(2)) return kSignatureWarmPoll;
  return kSignatureObservePoll;
}

void DaemonSupervisor::ObserveSignature() {
  if (!Exchanging() || step_ != Step::kSignature || !challenge_) return;
  const uint64_t attempt = attempt_;
  // The native peer retains the exact nonce/body: observing again sees the
  // same attempt and never signs a second time.
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::WithBaseSyncPrimitives()},
      base::BindOnce([](std::shared_ptr<DaemonPeer> peer, std::string challenge) {
        return peer->ObserveSignature(challenge);
      }, peer_, *challenge_),
      base::BindOnce(&DaemonSupervisor::DidObserveSignature, weak_.GetWeakPtr(), attempt));
}

void DaemonSupervisor::DidObserveSignature(uint64_t attempt,
                                           peer::NativeDaemonSignatureReply reply) {
  if (attempt != attempt_ || step_ != Step::kSignature || !Exchanging()) return;
  if (!Current()) {
    Dispatch(Event::kUnavailable);
    return;
  }
  switch (reply.status) {
    case peer::DaemonAuthorityStatus::ready: {
      if (!reply.signature) {
        FailExchange("Native daemon signature response is invalid");
        return;
      }
      step_ = Step::kSession;
      base::DictValue input;
      input.Set("challengeId", *challenge_id_);
      input.Set("signedChallenge", *reply.signature);
      Request("/auth/daemon/session", base::WriteJson(input),
              base::BindOnce(&DaemonSupervisor::DidReadSession, weak_.GetWeakPtr(), attempt));
      return;
    }
    case peer::DaemonAuthorityStatus::pending:
    case peer::DaemonAuthorityStatus::busy:
    case peer::DaemonAuthorityStatus::timedOut: {
      const auto now = base::TimeTicks::Now();
      if (now >= signature_deadline_) {
        FailExchange("Native daemon signature did not arrive in time");
        return;
      }
      timer_.Start(FROM_HERE, SignatureObservePollDelay(now),
                   base::BindOnce(&DaemonSupervisor::ObserveSignature, weak_.GetWeakPtr()));
      return;
    }
    case peer::DaemonAuthorityStatus::refused:
    case peer::DaemonAuthorityStatus::closed:
    case peer::DaemonAuthorityStatus::wrongProcess:
    case peer::DaemonAuthorityStatus::cleanupUnresolved:
      FailExchange("Native daemon authority refused the pending challenge");
      return;
  }
}

void DaemonSupervisor::DidReadSession(uint64_t attempt, std::optional<std::string> body) {
  if (attempt != attempt_ || step_ != Step::kSession || !Exchanging()) return;
  if (!Current()) {
    Dispatch(Event::kUnavailable);
    return;
  }
  auto value = body ? base::JSONReader::ReadDict(*body, base::JSON_PARSE_RFC)
                    : std::nullopt;
  const auto* type = value ? value->FindString("token_type") : nullptr;
  const auto* token = value ? value->FindString("access_token") : nullptr;
  const auto seconds =
      value ? value->FindInt("expiresInSeconds") : std::nullopt;
  if (!type || *type != "AuxDaemonSessionToken" || !token || token->empty() ||
      !seconds || *seconds <= 0) {
    // The server consumes its challenge before issuing a token, so a lost or
    // rejected response cannot replay that proof: a retry starts afresh.
    if (!body && RetryExchangeAfterTransportFailure()) return;
    FailExchange("Daemon installation authorization failed");
    return;
  }
  step_ = Step::kNone;
  challenge_id_.reset();
  challenge_.reset();
  authorization_ = "AuxDaemonSessionToken " + *token;
  // Wall-clock time, as the daemon measures it: monotonic ticks stop while
  // the Mac sleeps, so a token would look younger after a wake than it is.
  token_expires_ = clock_->Now() + base::Seconds(*seconds);
  token_epoch_ = selected_.epoch;
  Dispatch(Event::kSessionIssued);
}

bool DaemonSupervisor::RetryExchangeAfterTransportFailure() {
  // Counted per attempt chain: a new authentication starts again at zero.
  if (!Exchanging() || exchange_transport_retries_ >= kExchangeTransportRetries)
    return false;
  ++exchange_transport_retries_;
  LOG(INFO) << "Aux daemon authentication transport retry "
            << exchange_transport_retries_;
  step_ = Step::kNone;
  timer_.Start(FROM_HERE, base::Milliseconds(500),
               base::BindOnce(&DaemonSupervisor::RunExchange, weak_.GetWeakPtr()));
  return true;
}

void DaemonSupervisor::FailExchange(std::string reason) {
  step_ = Step::kNone;
  challenge_id_.reset();
  challenge_.reset();
  timer_.Stop();
  loader_.reset();
  if (phase_ == Phase::kRenewing && TokenValid()) {
    Dispatch(Event::kRenewalFailed);
    return;
  }
  Dispatch(Event::kAuthFailed, std::move(reason));
}

void DaemonSupervisor::Request(
    std::string path,
    std::optional<std::string> body,
    base::OnceCallback<void(std::optional<std::string>)> done,
    std::optional<std::string> authorization_override) {
  if (!Current()) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(done), std::nullopt));
    return;
  }
  Send(std::move(path), std::move(body), std::move(done),
       std::move(authorization_override));
}

void DaemonSupervisor::Send(
    std::string path,
    std::optional<std::string> body,
    base::OnceCallback<void(std::optional<std::string>)> done,
    std::optional<std::string> authorization_override) {
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = GURL("http://127.0.0.1:" + base::NumberToString(kDaemonPort) + path);
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  request->redirect_mode = network::mojom::RedirectMode::kError;
  const auto& authorization =
      authorization_override ? *authorization_override : authorization_;
  if (!authorization.empty()) {
    request->headers.SetHeader("Authorization", authorization);
  }
  if (body) {
    request->method = "POST";
  }
  loader_ = network::SimpleURLLoader::Create(std::move(request), kAnnotation);
  // The first session exchange can take ~2.5 s while the daemon's event loop
  // finishes bootstrap; health polls stay short.
  loader_->SetTimeoutDuration(path.starts_with("/auth/") ? base::Seconds(10)
                                                         : base::Seconds(2));
  if (body) {
    loader_->AttachStringForUpload(*body, "application/json");
  }
  loader_->DownloadToString(factory_.get(), std::move(done), 65536);
}

void DaemonSupervisor::QuiesceDirectDaemonForMigration(
    DirectDaemonQuiesceCallback done) {
  // Close admission synchronously, before any callback or asynchronous drain.
  admission_closed_ = true;
  peer_->RefuseRelaunch();
  if (quiesce_result_) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(done), *quiesce_result_));
    return;
  }
  quiesce_waiters_.push_back(std::move(done));
  // POST /shutdown needs a session token. An exchange already under way may
  // finish for it (kQuiescing), within a short bound of its own; without one,
  // the daemon is ended by SIGTERM, which it drains on the same way.
  Dispatch(Event::kQuiesce);
}

void DaemonSupervisor::Shutdown(base::OnceClosure done) {
  QuiesceDirectDaemonForMigration(base::BindOnce(
      [](base::OnceClosure done, DirectDaemonQuiesceResult) {
        std::move(done).Run();
      }, std::move(done)));
}

void DaemonSupervisor::BeginStopping() {
  quiesce_timer_.Stop();
  activation_timer_.Stop();
  timer_.Stop();
  loader_.reset();
  step_ = Step::kNone;
  challenge_id_.reset();
  challenge_.reset();
  healthy_ = false;
  std::string shutdown_authorization =
      Current() && TokenValid() ? authorization_ : std::string();
  authorization_.clear();
  token_expires_ = base::Time();
  CompleteAuthorizationRequests(std::nullopt);
  Notify({});
  if (shutdown_authorization.empty()) {
    TerminateForShutdown();
    return;
  }
  // A refused or lost /shutdown (a 401, a timeout) falls back to SIGTERM
  // rather than leaving the daemon to notice the browser has gone.
  Request("/shutdown", std::string("{}"),
          base::BindOnce(
              [](base::WeakPtr<DaemonSupervisor> self,
                 std::optional<std::string> body) {
                if (!self) return;
                if (body) self->FinishNativeShutdown();
                else self->TerminateForShutdown();
              }, weak_.GetWeakPtr()), std::move(shutdown_authorization));
}

void DaemonSupervisor::TerminateForShutdown() {
  // The daemon drains on SIGTERM exactly as on /shutdown; this browser's peer
  // stays up for it. Only the original, unreaped native child is signalled.
  if (!peer_->TerminateChildForShutdown())
    LOG(WARNING) << "Aux daemon could not be asked to stop";
  FinishNativeShutdown();
}

void DaemonSupervisor::FinishNativeShutdown() {
  if (phase_ != Phase::kStopping) return;
  loader_.reset();
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
  // POST /shutdown acknowledges starting the existing asynchronous JS drain.
  // SQLite/producer close still needs this exact live browser peer and roots.
  // Keep servicing that authority until the original child actually exits;
  // neither an HTTP acknowledgement nor absent ownership proves settlement.
  if (native_shutdown_deadline_.is_null())
    native_shutdown_deadline_ = base::TimeTicks::Now() + base::Seconds(5);
  const auto observed = peer_->InspectChildForShutdown();
  const auto& child = observed.child_close;
  const bool original_child_exited = child && child->exit_observed_and_reaped &&
      !child->wrong_process && !child->exit_ownership_unknown;
  if (!original_child_exited) {
    if (base::TimeTicks::Now() < native_shutdown_deadline_) {
      AwaitChildExit(child ? child->child_pid : -1);
      return;
    }
    LOG(ERROR) << "Aux owned daemon did not establish original-child exit "
                  "before the native shutdown deadline";
    DidFinishShutdown({false, std::nullopt});
    return;  // Retain the exact native owner; never convert timeout to drain.
  }
#endif
  const auto browser_shutdown = peer_->InspectBrowserShutdown();
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
  if (browser_shutdown.phase < 6) {
    // The original child was actually reaped above. Report only that daemon's
    // exit; the global selected owner/root FDs stay retained for the existing
    // late browser lifecycle cleanup. No browser/parent cohort drain is claimed.
    std::optional<int> code;
#if BUILDFLAG(IS_POSIX)
    if (WIFEXITED(child->wait_status)) code = WEXITSTATUS(child->wait_status);
#endif
    DidFinishShutdown({true, code});
    return;
  }
#endif
  if (browser_shutdown.admission_closed && browser_shutdown.phase < 6) {
    // Ordinary process shutdown must finish Profile/content/thread teardown
    // before the native parent can attest its browser writer cohort. Retain
    // the selected native owner/monitor; its late phase6 handshake owns CLEAN
    // acknowledgement and original-child reap. This is not a stopped result.
    DidFinishShutdown({false, std::nullopt});
    return;
  }
  if (native_shutdown_deadline_.is_null())
    native_shutdown_deadline_ = base::TimeTicks::Now() + base::Seconds(5);
  const auto closed = peer_->Close();
  const bool exited = closed.child_close && closed.child_close->exit_observed_and_reaped &&
      !closed.child_close->exit_ownership_unknown && !closed.monitor_running &&
      !closed.monitor_join_pending && !closed.initialization_pending && !closed.active_reads;
  if (exited) {
    std::optional<int> code;
#if BUILDFLAG(IS_POSIX)
    if (WIFEXITED(closed.child_close->wait_status)) code = WEXITSTATUS(closed.child_close->wait_status);
#endif
    DidFinishShutdown({true, code});
    return;
  }
  if (base::TimeTicks::Now() < native_shutdown_deadline_) {
    AwaitChildExit(closed.child_close && !closed.child_close->exit_observed_and_reaped
                       ? closed.child_close->child_pid : -1);
    return;
  }
  DidFinishShutdown({false, std::nullopt});  // Actual native owner/pending observations stay retained.
}

void DaemonSupervisor::AwaitChildExit(int pid) {
  const base::TimeDelta remaining = native_shutdown_deadline_ - base::TimeTicks::Now();
  if (pid <= 1) {
    // No live child to watch (its peer or monitor is still settling).
    timer_.Start(FROM_HERE, std::min(remaining, base::Milliseconds(50)),
                 base::BindOnce(&DaemonSupervisor::FinishNativeShutdown, weak_.GetWeakPtr()));
    return;
  }
  // The exit wakes this at once; the original owner then reaps and reports it.
  base::ThreadPool::PostTaskAndReply(
      FROM_HERE, {base::MayBlock(), base::WithBaseSyncPrimitives()},
      base::BindOnce([](std::shared_ptr<DaemonPeer> peer, int pid, base::TimeDelta wait) {
        peer->WaitForExit(pid, wait);
      }, peer_, pid, remaining),
      base::BindOnce(&DaemonSupervisor::FinishNativeShutdown, weak_.GetWeakPtr()));
}

void DaemonSupervisor::DidFinishShutdown(DirectDaemonDrainResult drained) {
  if (phase_ != Phase::kStopping) return;
  DirectDaemonQuiesceResult result;
  result.outcome = drained.exited ? DirectDaemonQuiesceResult::Outcome::kExited
                                  : DirectDaemonQuiesceResult::Outcome::kDrainFailed;
  result.exit_code = drained.exit_code;
  authorization_.clear();
  quiesce_result_ = result;
  Dispatch(drained.exited ? Event::kDrained : Event::kDrainFailed,
           drained.exited ? std::string()
                          : "Owned daemon drain could not be verified");
  auto waiters = std::move(quiesce_waiters_);
  for (auto& waiter : waiters) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(waiter), result));
  }
}
}  // namespace aux
