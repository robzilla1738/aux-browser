// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// The shipped adopted-daemon supervisor, driven against a fake native
// peer and a fake loopback daemon. No process, socket, Keychain or state home.
#include "chrome/browser/aux/daemon_supervisor.h"

#include <algorithm>
#include <chrono>
#include <deque>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/functional/bind.h"
#include "base/memory/ptr_util.h"
#include "base/strings/string_number_conversions.h"
#include "base/synchronization/lock.h"
#include "base/test/bind.h"
#include "base/test/power_monitor_test.h"
#include "base/test/simple_test_clock.h"
#include "base/test/task_environment.h"
#include "base/test/test_future.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/weak_wrapper_shared_url_loader_factory.h"
#include "services/network/test/test_url_loader_factory.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

// The daemon's address for this build (aux_development_build.h).
std::string DaemonUrl(std::string_view path) {
  return "http://127.0.0.1:" + base::NumberToString(kDaemonPort) + std::string(path);
}
using Route = peer::SelectedStateHomeRoute;
using Status = peer::DaemonAuthorityStatus;

class FakePeer final : public DaemonPeer {
 public:
  uint64_t Epoch() override {
    base::AutoLock hold(lock_);
    return live_ ? epoch_ : 0;
  }
  peer::SelectedStateHomeResolution Read() override {
    base::AutoLock hold(lock_);
    ++reads_;
    // A read whose signature or directory checks fail is unavailable, even
    // while the cheap epoch still names this daemon.
    if (!live_ || !revalidates_ || PulseStaleLocked()) return {Route::unavailable};
    return {Route::current, base::FilePath("/nonexistent/aux-test-home"), 1, pid_, epoch_};
  }
  bool ChildLost() override {
    base::AutoLock hold(lock_);
    return !live_ && !refused_;
  }
  int LiveChildWithoutPeer() override {
    base::AutoLock hold(lock_);
    return live_ && !stopped_ && PulseStaleLocked() ? pid_ : 0;
  }
  void RefuseRelaunch() override {
    base::AutoLock hold(lock_);
    refused_ = true;
  }
  bool TerminateChildForShutdown() override {
    base::AutoLock hold(lock_);
    ++terminated_;
    return true;
  }
  bool EndUnresponsiveChild(bool force) override {
    base::AutoLock hold(lock_);
    ended_.push_back(force);
    // A blocked daemon cannot run its SIGTERM handler; only a kill ends it.
    if (force || !ignores_terminate_) live_ = false;
    return true;
  }
  void ReapRetainedChildren() override {
    base::AutoLock hold(lock_);
    ++reaps_;
  }
  peer::SelectedStateHomeObservation InspectChildForShutdown() override {
    base::AutoLock hold(lock_);
    peer::NativeChildObservation child;
    child.exit_observed_and_reaped = true;
    child.child_pid = pid_;
    return {Route::closed, false, 0, false, false, child};
  }
  peer::BrowserShutdownObservation InspectBrowserShutdown() override { return {}; }
  peer::SelectedStateHomeObservation Close() override {
    return InspectChildForShutdown();
  }
  peer::SelectedStateHomeResolution Relaunch() override {
    base::AutoLock hold(lock_);
    ++relaunches_;
    if (refused_) return {Route::unavailable};
    live_ = true;
    pulse_stopped_ = base::TimeTicks();
    ++epoch_;
    ++pid_;
    return {Route::current, base::FilePath("/nonexistent/aux-test-home"), 1, pid_, epoch_};
  }
  peer::NativeDaemonSignatureReply ObserveSignature(
      const std::string& challenge) override {
    base::AutoLock hold(lock_);
    observed_.push_back(challenge);
    if (!scripted_.empty()) {
      auto reply = std::move(scripted_.front());
      scripted_.pop_front();
      return reply;
    }
    return {Status::ready, "signed-" + challenge};
  }
  void WaitForExit(int, base::TimeDelta) override {}

  void Script(Status status) {
    base::AutoLock hold(lock_);
    scripted_.push_back({status, std::nullopt});
  }
  void LoseChild() {
    base::AutoLock hold(lock_);
    live_ = false;
  }
  // The JS side ended as the real executable's does: its ready pulse stops,
  // its peer port stays open (so the peer is never seen lost), and its process
  // stays alive in its drain loop, so ChildLost stays false.
  void EndJs(base::TimeDelta ago = base::TimeDelta()) {
    base::AutoLock hold(lock_);
    pulse_stopped_ = base::TimeTicks::Now() - ago;
  }
  // The daemon process is stopped by a signal, or continued: while stopped its
  // pulse stops too, and the real home never names it.
  void SetStopped(bool value) {
    base::AutoLock hold(lock_);
    stopped_ = value;
    if (value) pulse_stopped_ = base::TimeTicks::Now();
    else pulse_stopped_ = base::TimeTicks();
  }
  // The pulse arrives again, as after the browser was stopped and continued.
  void ResumePulse() {
    base::AutoLock hold(lock_);
    pulse_stopped_ = base::TimeTicks();
  }
  void SetRevalidates(bool value) {
    base::AutoLock hold(lock_);
    revalidates_ = value;
  }
  void SetIgnoresTerminate(bool value) {
    base::AutoLock hold(lock_);
    ignores_terminate_ = value;
  }
  std::vector<bool> ended() {
    base::AutoLock hold(lock_);
    return ended_;
  }
  int reaps() {
    base::AutoLock hold(lock_);
    return reaps_;
  }
  int reads() {
    base::AutoLock hold(lock_);
    return reads_;
  }
  int pid() {
    base::AutoLock hold(lock_);
    return pid_;
  }
  int relaunches() {
    base::AutoLock hold(lock_);
    return relaunches_;
  }
  std::vector<std::string> observed() {
    base::AutoLock hold(lock_);
    return observed_;
  }

 private:
  // The real home's read turns unavailable, with no pid, once the last pulse
  // is older than 10 s.
  bool PulseStaleLocked() const {
    return !pulse_stopped_.is_null() &&
           base::TimeTicks::Now() - pulse_stopped_ > base::Seconds(10);
  }
  base::Lock lock_;
  bool live_ = true;
  base::TimeTicks pulse_stopped_;
  bool stopped_ = false;
  bool revalidates_ = true;
  bool refused_ = false;
  int reads_ = 0;
  uint64_t epoch_ = 1;
  int pid_ = 4242;
  int relaunches_ = 0;
  int terminated_ = 0;
  bool ignores_terminate_ = false;
  std::vector<bool> ended_;
  int reaps_ = 0;
  std::deque<peer::NativeDaemonSignatureReply> scripted_;
  std::vector<std::string> observed_;
};
}  // namespace

class DaemonSupervisorTest : public testing::Test {
 protected:
  using Phase = DaemonSupervisor::Phase;
  using Event = DaemonSupervisor::Event;
  using State = DaemonSupervisor::State;

  void SetUp() override {
    // The fake daemon answers as the real one does, for whichever pid the
    // fake peer currently owns; every challenge is new.
    factory_.SetInterceptor(base::BindLambdaForTesting(
        [this](const network::ResourceRequest& request) {
          const auto path = request.url.path();
          if (path == held_path_) return;
          std::string body;
          if (path == "/health" && peer_->pid() == hung_pid_) {
            // Alive, connected, and saying nothing useful.
          } else if (path == "/health") {
            body = R"({"service":"aux-daemon","version":"1","ready":true,"pid":)" +
                   base::NumberToString(peer_->pid()) + "}";
          } else if (path == "/auth/daemon/challenge") {
            const auto n = base::NumberToString(++challenges_);
            body = R"({"challengeId":"id-)" + n + R"(","challenge":"c)" + n + R"("})";
          } else if (path == "/auth/daemon/session") {
            body = R"({"token_type":"AuxDaemonSessionToken","access_token":"tok-)" +
                   base::NumberToString(++sessions_) + R"(","expiresInSeconds":3600})";
          } else if (path == "/shutdown") {
            ++shutdowns_;
            body = "{}";
          }
          factory_.AddResponse(request.url.spec(), body);
        }));
    supervisor_ = base::WrapUnique(new DaemonSupervisor(
        peer_, factory_.GetSafeWeakWrapper(),
        base::BindLambdaForTesting([this](State state, std::string) {
          ++notifications_;
          states_.push_back(state);
        })));
    supervisor_->selected_ = peer_->Read();
  }
  void TearDown() override {
    if (supervisor_->phase_ != Phase::kStopped && supervisor_->phase_ != Phase::kDrainFailed) {
      base::test::TestFuture<void> done;
      supervisor_->Shutdown(done.GetCallback());
      ASSERT_TRUE(done.Wait());
    }
    supervisor_.reset();
  }
  static std::optional<Phase> Next(Phase phase, Event event) {
    return DaemonSupervisor::Next(phase, event);
  }
  Phase phase() const { return supervisor_->phase_; }
  // A poll after the browser itself did not run for `gap` (stopped and continued).
  void PollAfterBrowserGap(base::TimeDelta gap) {
    supervisor_->last_poll_ = base::TimeTicks::Now() - gap;
    supervisor_->Poll();
  }
  // The token's expiry reads `wall_clock_`, which a test can move on alone.
  void UseWallClock() {
    wall_clock_.SetNow(base::Time::Now());
    supervisor_->clock_ = &wall_clock_;
  }
  // The daemon process the supervisor is tracking as running without its peer.
  int tracked() const { return supervisor_->peer_lost_pid_; }
  std::optional<std::string> Authorize(bool force) {
    base::test::TestFuture<std::optional<std::string>> result;
    supervisor_->RequestAuthorization(force, result.GetCallback());
    return result.Take();
  }
  void BecomeReady() {
    supervisor_->Start();
    task_environment_.RunUntilIdle();
    ASSERT_EQ(phase(), Phase::kReady);
  }

  base::test::TaskEnvironment task_environment_{
      base::test::TaskEnvironment::TimeSource::MOCK_TIME};
  base::test::ScopedPowerMonitorTestSource power_monitor_;
  // A wall clock that runs on while the mock ticks stand still: a sleeping Mac.
  base::SimpleTestClock wall_clock_;
  network::TestURLLoaderFactory factory_;
  std::shared_ptr<FakePeer> peer_ = std::make_shared<FakePeer>();
  std::unique_ptr<DaemonSupervisor> supervisor_;
  int challenges_ = 0, sessions_ = 0, shutdowns_ = 0, notifications_ = 0;
  // Every state observers were told of, in order.
  std::vector<State> states_;
  // The daemon pid whose /health no longer answers.
  int hung_pid_ = 0;
  std::string held_path_;
};

TEST_F(DaemonSupervisorTest, TransitionTable) {
  EXPECT_EQ(Next(Phase::kIdle, Event::kStart), Phase::kWaiting);
  EXPECT_EQ(Next(Phase::kWaiting, Event::kNeedsToken), Phase::kAuthenticating);
  EXPECT_EQ(Next(Phase::kWaiting, Event::kChildLost), Phase::kRelaunching);
  EXPECT_EQ(Next(Phase::kWaiting, Event::kRelaunchCapped), Phase::kBackoff);
  EXPECT_EQ(Next(Phase::kAuthenticating, Event::kAuthRequested), Phase::kAuthenticating);
  EXPECT_EQ(Next(Phase::kAuthenticating, Event::kQuiesce), Phase::kQuiescing);
  EXPECT_EQ(Next(Phase::kReady, Event::kNeedsToken), Phase::kRenewing);
  EXPECT_EQ(Next(Phase::kRenewing, Event::kRenewalFailed), Phase::kReady);
  EXPECT_EQ(Next(Phase::kRenewing, Event::kQuiesce), Phase::kStopping);
  EXPECT_EQ(Next(Phase::kBackoff, Event::kAuthRequested), Phase::kAuthenticating);
  EXPECT_EQ(Next(Phase::kQuiescing, Event::kQuiesceDeadline), Phase::kStopping);
  EXPECT_EQ(Next(Phase::kStopping, Event::kDrained), Phase::kStopped);
  EXPECT_EQ(Next(Phase::kStopping, Event::kDrainFailed), Phase::kDrainFailed);
  // Refused moves hold the phase.
  EXPECT_FALSE(Next(Phase::kIdle, Event::kHealthy));
  EXPECT_FALSE(Next(Phase::kRelaunching, Event::kHealthy));
  EXPECT_FALSE(Next(Phase::kClosed, Event::kStart));
  EXPECT_FALSE(Next(Phase::kStopping, Event::kAuthRequested));
  EXPECT_FALSE(Next(Phase::kStopped, Event::kStart));
}

TEST_F(DaemonSupervisorTest, AdoptedDaemonBecomesReady) {
  BecomeReady();
  EXPECT_EQ(supervisor_->state(), State::kReady);
  EXPECT_EQ(supervisor_->authorization(), "AuxDaemonSessionToken tok-1");
  EXPECT_EQ(Authorize(false), "AuxDaemonSessionToken tok-1");
  EXPECT_EQ(peer_->observed(), std::vector<std::string>{"c1"});
}

// A stale cached selection is revalidated before authorization() returns a
// token: past the selected home's revalidation age, and before the next poll,
// each check reads again, and a read that fails its checks withholds the token
// and the owned daemon.
TEST_F(DaemonSupervisorTest, AuthorizationRevalidatesTheSelection) {
  BecomeReady();
  task_environment_.FastForwardBy(base::Seconds(3));
  const int reads = peer_->reads();
  peer_->SetRevalidates(false);
  EXPECT_EQ(supervisor_->authorization(), "");
  EXPECT_FALSE(supervisor_->healthy());
  EXPECT_EQ(Authorize(false), std::nullopt);
  EXPECT_GE(peer_->reads(), reads + 3);
  peer_->SetRevalidates(true);
  EXPECT_EQ(supervisor_->authorization(), "AuxDaemonSessionToken tok-1");
}

TEST_F(DaemonSupervisorTest, AuthenticationDiagnosticsFollowTheExchange) {
  EXPECT_STREQ(supervisor_->authentication_step(), "idle");
  held_path_ = "/auth/daemon/challenge";
  supervisor_->Start();
  task_environment_.RunUntilIdle();
  EXPECT_EQ(supervisor_->state(), State::kAuthenticating);
  EXPECT_STREQ(supervisor_->authentication_step(), "challenge");
  const auto generation = supervisor_->request_generation();
  EXPECT_GT(generation, 0u);
  peer_->Script(Status::pending);
  held_path_ = "/auth/daemon/session";
  ASSERT_TRUE(factory_.SimulateResponseForPendingRequest(
      DaemonUrl("/auth/daemon/challenge?clientKind=chromium"),
      R"({"challengeId":"held-id","challenge":"held-challenge"})"));
  task_environment_.RunUntilIdle();
  EXPECT_STREQ(supervisor_->authentication_step(), "signature");
  task_environment_.FastForwardBy(base::Milliseconds(250));
  EXPECT_STREQ(supervisor_->authentication_step(), "session");
  EXPECT_EQ(supervisor_->request_generation(), generation);
  ASSERT_TRUE(factory_.SimulateResponseForPendingRequest(
      DaemonUrl("/auth/daemon/session"),
      R"({"token_type":"AuxDaemonSessionToken","access_token":"synthetic","expiresInSeconds":3600})"));
  task_environment_.RunUntilIdle();
  EXPECT_EQ(supervisor_->state(), State::kReady);
  EXPECT_STREQ(supervisor_->authentication_step(), "idle");
}

// A terminal native reply is not observed again. The next caller starts
// a fresh attempt with a fresh challenge and gets a token.
TEST_F(DaemonSupervisorTest, RefusedSignatureStartsAFreshAttempt) {
  EXPECT_EQ(supervisor_->detail(), "");
  peer_->Script(Status::refused);
  supervisor_->Start();
  task_environment_.RunUntilIdle();
  EXPECT_EQ(phase(), Phase::kBackoff);
  EXPECT_EQ(supervisor_->authorization(), "");
  EXPECT_EQ(supervisor_->detail(),
            "Native daemon authority refused the pending challenge");
  EXPECT_EQ(Authorize(false), "AuxDaemonSessionToken tok-1");
  EXPECT_EQ(phase(), Phase::kReady);
  EXPECT_EQ(supervisor_->detail(), "");
  EXPECT_EQ(peer_->observed(), (std::vector<std::string>{"c1", "c2"}));
}

// A signature that never arrives fails the attempt at its deadline and
// the retry fetches a new challenge rather than re-observing the old one.
TEST_F(DaemonSupervisorTest, SignatureDeadlineRetiresTheChallenge) {
  for (int i = 0; i < 200; ++i) peer_->Script(Status::pending);
  supervisor_->Start();
  task_environment_.FastForwardBy(base::Seconds(31));
  EXPECT_EQ(phase(), Phase::kBackoff);
  const auto first = peer_->observed();
  ASSERT_FALSE(first.empty());
  for (const auto& challenge : first) EXPECT_EQ(challenge, "c1");
  task_environment_.FastForwardBy(base::Seconds(5));
  EXPECT_EQ(peer_->observed().back(), "c2");
}

// Three replacements in five minutes, then the failure backoff until
// the window moves on.
TEST_F(DaemonSupervisorTest, RelaunchIsCapped) {
  BecomeReady();
  for (int i = 1; i <= 3; ++i) {
    peer_->LoseChild();
    task_environment_.FastForwardBy(base::Seconds(6));
    EXPECT_EQ(peer_->relaunches(), i);
    EXPECT_EQ(phase(), Phase::kReady);
  }
  peer_->LoseChild();
  task_environment_.FastForwardBy(base::Seconds(6));
  EXPECT_EQ(peer_->relaunches(), 3);
  EXPECT_EQ(supervisor_->state(), State::kFailed);
  // The held replacement runs once the oldest of the three is five minutes old.
  task_environment_.FastForwardBy(base::Minutes(6));
  EXPECT_EQ(peer_->relaunches(), 4);
  EXPECT_EQ(phase(), Phase::kReady);
}

// NCR-7: a daemon that stays alive without answering uses up two activation
// allowances, is asked to stop, and is replaced through the lost-child path.
TEST_F(DaemonSupervisorTest, HungDaemonIsEndedAndReplaced) {
  BecomeReady();
  hung_pid_ = peer_->pid();
  // One allowance alone ends nothing.
  task_environment_.FastForwardBy(base::Seconds(100));
  EXPECT_EQ(supervisor_->state(), State::kFailed);
  EXPECT_TRUE(peer_->ended().empty());
  task_environment_.FastForwardBy(base::Seconds(110));
  EXPECT_EQ(peer_->ended(), std::vector<bool>{false});
  EXPECT_EQ(peer_->relaunches(), 1);
  EXPECT_NE(peer_->pid(), hung_pid_);
  EXPECT_EQ(phase(), Phase::kReady);
}

// A blocked daemon cannot run its SIGTERM handler: one more allowance, then
// it is killed.
TEST_F(DaemonSupervisorTest, HungDaemonThatIgnoresTerminateIsKilled) {
  BecomeReady();
  peer_->SetIgnoresTerminate(true);
  hung_pid_ = peer_->pid();
  task_environment_.FastForwardBy(base::Seconds(210));
  EXPECT_EQ(peer_->ended(), std::vector<bool>{false});
  EXPECT_EQ(peer_->relaunches(), 0);
  task_environment_.FastForwardBy(base::Seconds(120));
  EXPECT_EQ(peer_->ended(), (std::vector<bool>{false, true}));
  EXPECT_EQ(peer_->relaunches(), 1);
  EXPECT_EQ(phase(), Phase::kReady);
}

// Simulate loss of the daemon while the browser runs. The daemon's JS
// side ends with the browser up: its pulse stops, its HTTP server is gone, and
// its process stays alive. 10 s later its selection reads unavailable with no
// pid while ChildLost stays false. It is ended after the grace and replaced
// through the lost-child path.
TEST_F(DaemonSupervisorTest, DaemonWhoseJsEndedIsEndedAndReplaced) {
  BecomeReady();
  const int lost_pid = peer_->pid();
  hung_pid_ = lost_pid;
  peer_->EndJs();
  // Seen no sooner than 10 s on; the grace runs 5 s from there.
  task_environment_.FastForwardBy(base::Seconds(14));
  EXPECT_TRUE(peer_->ended().empty());
  EXPECT_EQ(peer_->relaunches(), 0);
  EXPECT_EQ(supervisor_->state(), State::kStarting);
  // Ended and replaced within 20 s of the JS exit.
  task_environment_.FastForwardBy(base::Seconds(6));
  EXPECT_EQ(peer_->ended(), std::vector<bool>{false});
  EXPECT_EQ(peer_->relaunches(), 1);
  EXPECT_NE(peer_->pid(), lost_pid);
  EXPECT_EQ(phase(), Phase::kReady);
}

// The executable in its drain loop may not act on SIGTERM: it is killed after
// a further allowance.
TEST_F(DaemonSupervisorTest, DaemonWhoseJsEndedThatIgnoresTerminateIsKilled) {
  BecomeReady();
  hung_pid_ = peer_->pid();
  peer_->SetIgnoresTerminate(true);
  peer_->EndJs();
  task_environment_.FastForwardBy(base::Seconds(18));
  EXPECT_EQ(peer_->ended(), std::vector<bool>{false});
  EXPECT_EQ(peer_->relaunches(), 0);
  task_environment_.FastForwardBy(base::Seconds(3));
  EXPECT_EQ(peer_->ended(), (std::vector<bool>{false, true}));
  EXPECT_EQ(peer_->relaunches(), 1);
  EXPECT_EQ(phase(), Phase::kReady);
}

// A pulse that resumes within the grace period should not trigger a restart.
// Simulate a browser suspended for 60 seconds.
TEST_F(DaemonSupervisorTest, PulseThatResumesWithinTheGraceEndsNothing) {
  BecomeReady();
  const int pid = peer_->pid();
  peer_->EndJs();
  task_environment_.FastForwardBy(base::Seconds(16));
  EXPECT_EQ(supervisor_->state(), State::kStarting);
  peer_->ResumePulse();
  task_environment_.FastForwardBy(base::Seconds(30));
  EXPECT_TRUE(peer_->ended().empty());
  EXPECT_EQ(peer_->relaunches(), 0);
  EXPECT_EQ(peer_->pid(), pid);
  EXPECT_EQ(phase(), Phase::kReady);
}

// The browser was suspended for 60 seconds and then resumed. Its
// first poll reads the daemon's last pulse as 60 s old, before the monitor has
// taken the pulses queued meanwhile: that poll starts nothing, and once the
// pulse is read again nothing is ended.
TEST_F(DaemonSupervisorTest, BrowserThatWasStoppedStartsNothing) {
  BecomeReady();
  const int pid = peer_->pid();
  peer_->EndJs(base::Seconds(60));
  PollAfterBrowserGap(base::Seconds(60));
  EXPECT_EQ(tracked(), 0);
  // Ignore the timer's catch-up poll while the pulse is still unread
  // and the subsequent polls within the three-second grace period.
  PollAfterBrowserGap(base::Milliseconds(2));
  EXPECT_EQ(tracked(), 0);
  task_environment_.FastForwardBy(base::Seconds(3));
  EXPECT_EQ(tracked(), 0);
  peer_->ResumePulse();
  task_environment_.FastForwardBy(base::Seconds(30));
  EXPECT_TRUE(peer_->ended().empty());
  EXPECT_EQ(peer_->relaunches(), 0);
  EXPECT_EQ(peer_->pid(), pid);
  EXPECT_EQ(phase(), Phase::kReady);
}

// After such a stop, a daemon whose JS side really ended is still ended: the
// first poll after the 4 s settle starts the tracking.
TEST_F(DaemonSupervisorTest, JsEndedAcrossAStopIsStillEnded) {
  BecomeReady();
  hung_pid_ = peer_->pid();
  peer_->EndJs(base::Seconds(60));
  PollAfterBrowserGap(base::Seconds(60));
  EXPECT_EQ(tracked(), 0);
  // Named once the 4 s settle has passed; ended 5 s after that.
  task_environment_.FastForwardBy(base::Seconds(15));
  EXPECT_EQ(peer_->ended(), std::vector<bool>{false});
  EXPECT_EQ(peer_->relaunches(), 1);
  EXPECT_EQ(phase(), Phase::kReady);
}

// A daemon stopped by a signal for 20 s is slow, not without its peer: its
// pulse stops with it, its read turns unavailable, and nothing ends it. Once
// it continues it is ready again, the same process.
TEST_F(DaemonSupervisorTest, StoppedDaemonIsNeverEnded) {
  BecomeReady();
  const int pid = peer_->pid();
  hung_pid_ = pid;
  peer_->SetStopped(true);
  task_environment_.FastForwardBy(base::Seconds(20));
  EXPECT_EQ(supervisor_->state(), State::kStarting);
  EXPECT_TRUE(peer_->ended().empty());
  hung_pid_ = 0;
  peer_->SetStopped(false);
  task_environment_.FastForwardBy(base::Seconds(30));
  EXPECT_TRUE(peer_->ended().empty());
  EXPECT_EQ(peer_->relaunches(), 0);
  EXPECT_EQ(peer_->pid(), pid);
  EXPECT_EQ(phase(), Phase::kReady);
}

// Simulate a selected home with a live process and no pulse.
// The peer stayed connected after the JavaScript runtime stopped.
TEST(SelectedStateHomeTest, LiveChildWithoutPeerFollowsThePulse) {
  using Clock = std::chrono::steady_clock;
  const auto now = Clock::now();
  peer::NativeChildObservation running;
  running.launch_attempted = true;
  running.child_pid = 47502;
  const auto pulse = [&](std::chrono::seconds age) {
    return std::optional<peer::ReadyHomePulse>({1, 3, now - age});
  };
  // Pulsing: a running daemon, however busy its JS is.
  EXPECT_FALSE(peer::LiveChildWithoutPeer(false, pulse(std::chrono::seconds(2)), running, false, now));
  EXPECT_FALSE(peer::LiveChildWithoutPeer(false, pulse(std::chrono::seconds(10)), running, false, now));
  // The logged state: the pulse is 12 s old and the process still runs.
  EXPECT_TRUE(peer::LiveChildWithoutPeer(false, pulse(std::chrono::seconds(12)), running, false, now));
  // A peer seen gone with the process running.
  EXPECT_TRUE(peer::LiveChildWithoutPeer(true, std::nullopt, running, false, now));
  // Still starting: no pulse yet.
  EXPECT_FALSE(peer::LiveChildWithoutPeer(false, std::nullopt, running, false, now));
  // Exited and reaped: ChildLost's case, never this one.
  auto reaped = running;
  reaped.exit_observed_and_reaped = true;
  EXPECT_FALSE(peer::LiveChildWithoutPeer(false, pulse(std::chrono::seconds(12)), reaped, false, now));
  EXPECT_FALSE(peer::LiveChildWithoutPeer(true, std::nullopt, reaped, false, now));
  auto unknown = running;
  unknown.exit_ownership_unknown = true;
  EXPECT_FALSE(peer::LiveChildWithoutPeer(true, std::nullopt, unknown, false, now));
  auto closed = running;
  closed.closed = true;
  EXPECT_FALSE(peer::LiveChildWithoutPeer(true, std::nullopt, closed, false, now));
  auto none = running;
  none.child_pid = -1;
  EXPECT_FALSE(peer::LiveChildWithoutPeer(true, std::nullopt, none, false, now));
  // Stopped by a signal (SIGSTOP for 20 s): slow, not without its peer, even
  // with its pulse as old as the stop.
  EXPECT_FALSE(peer::LiveChildWithoutPeer(false, pulse(std::chrono::seconds(20)), running, true, now));
  EXPECT_FALSE(peer::LiveChildWithoutPeer(true, std::nullopt, running, true, now));
}

// NCR-15: a replacement that was launched but never admitted is reaped by the
// supervisor's own poll.
TEST_F(DaemonSupervisorTest, PollReapsRetainedChildren) {
  BecomeReady();
  const int before = peer_->reaps();
  task_environment_.FastForwardBy(base::Seconds(11));
  EXPECT_GE(peer_->reaps(), before + 2);
}

// A poll that changes nothing notifies no one.
TEST_F(DaemonSupervisorTest, NotifiesOnlyOnChange) {
  BecomeReady();
  const int seen = notifications_;
  task_environment_.FastForwardBy(base::Seconds(40));
  EXPECT_EQ(notifications_, seen);
}

// The last good token stays in use while its renewal fails.
TEST_F(DaemonSupervisorTest, FailedRenewalKeepsTheValidToken) {
  BecomeReady();
  peer_->Script(Status::refused);
  // The renewal starts at the poll five minutes before expiry, and fails.
  task_environment_.FastForwardBy(base::Seconds(3301));
  EXPECT_EQ(phase(), Phase::kReady);
  EXPECT_EQ(supervisor_->authorization(), "AuxDaemonSessionToken tok-1");
  EXPECT_EQ(Authorize(false), "AuxDaemonSessionToken tok-1");
  // A caller who saw the token refused forces a fresh exchange instead.
  EXPECT_EQ(Authorize(true), "AuxDaemonSessionToken tok-2");
}

// NAT-2: the daemon checks a token's expiry by the wall clock, and nothing
// runs while the Mac sleeps. A wake checks the token at once: one that came
// within the renewal lead meanwhile is renewed while it is still valid, so the
// Agent never reads as starting and no request is refused with it.
TEST_F(DaemonSupervisorTest, WakeRenewsATokenThatAgedInSleep) {
  UseWallClock();
  BecomeReady();
  states_.clear();
  // Asleep for 58 minutes of the token's hour: two minutes are left.
  power_monitor_.GenerateSuspendEvent();
  wall_clock_.Advance(base::Minutes(58));
  power_monitor_.GenerateResumeEvent();
  task_environment_.RunUntilIdle();
  EXPECT_EQ(sessions_, 2);
  EXPECT_EQ(phase(), Phase::kReady);
  EXPECT_EQ(Authorize(false), "AuxDaemonSessionToken tok-2");
  EXPECT_TRUE(std::ranges::all_of(states_, [](State state) { return state == State::kReady; }));
}

// A token whose wall-clock expiry passed in sleep is never handed out again,
// whatever the ticks say.
TEST_F(DaemonSupervisorTest, TokenExpiredInSleepIsNotHandedOut) {
  UseWallClock();
  BecomeReady();
  wall_clock_.Advance(base::Minutes(61));
  EXPECT_EQ(Authorize(false), "AuxDaemonSessionToken tok-2");
}

// Authenticating again with the daemon that issued the last token is not a
// daemon starting; a first exchange, or one with a replacement, is.
TEST_F(DaemonSupervisorTest, ReauthenticatingIsOnlyTheSameDaemon) {
  const std::string kChallenge =
      DaemonUrl("/auth/daemon/challenge?clientKind=chromium");
  held_path_ = "/auth/daemon/challenge";
  supervisor_->Start();
  task_environment_.RunUntilIdle();
  ASSERT_EQ(phase(), Phase::kAuthenticating);
  EXPECT_FALSE(supervisor_->Reauthenticating());
  ASSERT_TRUE(factory_.SimulateResponseForPendingRequest(
      kChallenge, R"({"challengeId":"first","challenge":"first"})"));
  task_environment_.RunUntilIdle();
  ASSERT_EQ(phase(), Phase::kReady);
  const uint64_t epoch = supervisor_->daemon_epoch();
  EXPECT_NE(epoch, 0u);

  // The same daemon refused the token: a fresh exchange with it.
  base::test::TestFuture<std::optional<std::string>> forced;
  supervisor_->RequestAuthorization(true, forced.GetCallback());
  task_environment_.RunUntilIdle();
  ASSERT_EQ(phase(), Phase::kAuthenticating);
  EXPECT_TRUE(supervisor_->Reauthenticating());
  EXPECT_EQ(supervisor_->daemon_epoch(), epoch);
  ASSERT_TRUE(factory_.SimulateResponseForPendingRequest(
      kChallenge, R"({"challengeId":"again","challenge":"again"})"));
  EXPECT_EQ(forced.Take(), "AuxDaemonSessionToken tok-2");
  EXPECT_FALSE(supervisor_->Reauthenticating());

  // A replacement daemon authenticates as a new one.
  peer_->LoseChild();
  task_environment_.FastForwardBy(base::Seconds(6));
  ASSERT_EQ(phase(), Phase::kAuthenticating);
  EXPECT_NE(supervisor_->daemon_epoch(), epoch);
  EXPECT_FALSE(supervisor_->Reauthenticating());
}

TEST_F(DaemonSupervisorTest, QuitWithTokenSendsShutdownAndDrains) {
  BecomeReady();
  base::test::TestFuture<DirectDaemonQuiesceResult> result;
  supervisor_->QuiesceDirectDaemonForMigration(result.GetCallback());
  EXPECT_EQ(result.Get().outcome, DirectDaemonQuiesceResult::Outcome::kExited);
  EXPECT_EQ(shutdowns_, 1);
  EXPECT_EQ(phase(), Phase::kStopped);
  EXPECT_EQ(Authorize(false), std::nullopt);
}

TEST_F(DaemonSupervisorTest, StartupWaitingPollNoticesReadyDaemonWithinFastWindow) {
  // Initial /health fails while daemon finishes booting.
  hung_pid_ = peer_->pid();
  supervisor_->Start();
  task_environment_.RunUntilIdle();
  ASSERT_EQ(phase(), Phase::kWaiting);

  // Daemon becomes healthy immediately after; fast startup poll notices
  // within 25 ms instead of sleeping a full 250 ms kWaitingPoll bucket.
  hung_pid_ = 0;
  task_environment_.FastForwardBy(base::Milliseconds(25));
  EXPECT_EQ(phase(), Phase::kReady);
  EXPECT_EQ(supervisor_->authorization(), "AuxDaemonSessionToken tok-1");
}

}  // namespace aux
