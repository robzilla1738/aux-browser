// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// The authority request slot against a scripted fake daemon peer.
#include "chrome/browser/aux/aux_authority_slot.h"

#include <deque>
#include <vector>

#include "chrome/browser/aux/AuxNativePeerWire.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux::peer {
namespace {
using Phase = AuthoritySlot::Phase;
using Event = AuthoritySlot::Event;
using Status = DaemonAuthorityStatus;
using detail::kAcknowledge;
using detail::kObserve;
using detail::kSign;

// Answers each exchange from a script and records what was sent.
class FakeDaemon {
 public:
  struct Sent {
    uint32_t operation;
    uint64_t sequence;
    bool with_body;
  };
  void Reply(int32_t status, std::vector<uint8_t> payload = {}) {
    replies_.push_back(AuthoritySlot::Wire{status, std::move(payload)});
  }
  void Fail(Status status) { replies_.push_back(status); }
  AuthoritySlot::Exchange For(const AuthoritySlot& slot) {
    return [this, &slot](uint32_t operation, std::span<const uint8_t> body) {
      sent.push_back({operation, slot.sequence(), !body.empty()});
      auto reply = std::move(replies_.front());
      replies_.pop_front();
      return reply;
    };
  }
  std::vector<Sent> sent;

 private:
  std::deque<AuthoritySlot::ExchangeResult> replies_;
};

class AuthoritySlotTest : public testing::Test {
 protected:
  AuthoritySlot::Result Ask(std::vector<uint8_t> body, bool observe_only = false) {
    return slot_.Request(kSign, body, observe_only, daemon_.For(slot_));
  }
  std::chrono::steady_clock::time_point now_ = std::chrono::steady_clock::time_point() +
                                               std::chrono::hours(1);
  AuthoritySlot slot_{[this] { return now_; }};
  FakeDaemon daemon_;
  const std::vector<uint8_t> challenge_{1, 2, 3}, other_{4, 5, 6}, signature_{9, 9};
};

TEST_F(AuthoritySlotTest, TransitionTable) {
  EXPECT_EQ(AuthoritySlot::Next(Phase::kIdle, Event::kBegin), Phase::kPending);
  EXPECT_EQ(AuthoritySlot::Next(Phase::kPending, Event::kDaemonCompleted), Phase::kCompleted);
  EXPECT_EQ(AuthoritySlot::Next(Phase::kPending, Event::kDaemonFailed), Phase::kFailing);
  EXPECT_EQ(AuthoritySlot::Next(Phase::kFailing, Event::kAcknowledged), Phase::kIdle);
  EXPECT_EQ(AuthoritySlot::Next(Phase::kCompleted, Event::kAcknowledged), Phase::kAccepted);
  EXPECT_EQ(AuthoritySlot::Next(Phase::kCompleted, Event::kRetired), Phase::kIdle);
  EXPECT_EQ(AuthoritySlot::Next(Phase::kAccepted, Event::kBegin), Phase::kPending);
  EXPECT_FALSE(AuthoritySlot::Next(Phase::kPending, Event::kBegin));
  EXPECT_FALSE(AuthoritySlot::Next(Phase::kIdle, Event::kDaemonCompleted));
  EXPECT_FALSE(AuthoritySlot::Next(Phase::kClosed, Event::kBegin));
}

TEST_F(AuthoritySlotTest, CompletionWaitsForTheHolderFence) {
  daemon_.Reply(1);
  EXPECT_EQ(Ask(challenge_).status, Status::pending);
  // The same request after a send only observes, never sends its body again.
  daemon_.Reply(0, signature_);
  const auto ready = Ask(challenge_);
  EXPECT_EQ(ready.status, Status::ready);
  EXPECT_TRUE(ready.publish);
  EXPECT_EQ(ready.payload, signature_);
  ASSERT_EQ(daemon_.sent.size(), 2u);
  EXPECT_EQ(daemon_.sent[0].operation, kSign);
  EXPECT_TRUE(daemon_.sent[0].with_body);
  EXPECT_EQ(daemon_.sent[1].operation, kObserve);
  EXPECT_FALSE(daemon_.sent[1].with_body);
  EXPECT_TRUE(slot_.HoldsCompletion(slot_.sequence(), kSign, slot_.nonce(), challenge_,
                                    signature_));
  EXPECT_EQ(slot_.Acknowledged(0), Status::ready);
  EXPECT_EQ(slot_.phase(), Phase::kAccepted);
}

// A completed error is acknowledged and the slot returns to idle, so a
// retry begins a new attempt instead of being observed and refused forever.
TEST_F(AuthoritySlotTest, CompletedErrorRetiresTheAttempt) {
  daemon_.Reply(4);
  daemon_.Reply(0);  // The acknowledgement.
  EXPECT_EQ(Ask(challenge_).status, Status::refused);
  EXPECT_EQ(slot_.phase(), Phase::kIdle);
  const auto failed_sequence = slot_.sequence();
  daemon_.Reply(0, signature_);
  EXPECT_EQ(Ask(challenge_).status, Status::ready);
  EXPECT_GT(slot_.sequence(), failed_sequence);
  EXPECT_EQ(daemon_.sent.back().operation, kSign);
  EXPECT_TRUE(daemon_.sent.back().with_body);
}

TEST_F(AuthoritySlotTest, AbandonedAttemptIsRetiredAfterTwoSeconds) {
  daemon_.Reply(1);
  EXPECT_EQ(Ask(challenge_).status, Status::pending);
  // Another request within the window waits: the owner may still ask.
  EXPECT_EQ(Ask(other_).status, Status::busy);
  now_ += std::chrono::seconds(3);
  daemon_.Reply(0, signature_);  // Observe the abandoned attempt.
  daemon_.Reply(0);              // Acknowledge it.
  daemon_.Reply(1);              // The new request.
  EXPECT_EQ(Ask(other_).status, Status::pending);
  ASSERT_EQ(daemon_.sent.size(), 4u);
  EXPECT_EQ(daemon_.sent[1].operation, kObserve);
  EXPECT_EQ(daemon_.sent[2].operation, kAcknowledge);
  EXPECT_EQ(daemon_.sent[3].operation, kSign);
}

TEST_F(AuthoritySlotTest, ObserveOnlyNeverBeginsARequest) {
  EXPECT_EQ(Ask(challenge_, /*observe_only=*/true).status, Status::refused);
  EXPECT_TRUE(daemon_.sent.empty());
}

TEST_F(AuthoritySlotTest, ChangedCompletionIsRefused) {
  daemon_.Reply(0, signature_);
  EXPECT_EQ(Ask(challenge_).status, Status::ready);
  daemon_.Reply(0, other_);
  EXPECT_EQ(Ask(challenge_).status, Status::refused);
}

TEST_F(AuthoritySlotTest, ClosedIsTerminal) {
  daemon_.Reply(3);
  EXPECT_EQ(Ask(challenge_).status, Status::closed);
  EXPECT_TRUE(slot_.closed());
  EXPECT_EQ(Ask(other_).status, Status::closed);
  EXPECT_EQ(daemon_.sent.size(), 1u);
}

TEST_F(AuthoritySlotTest, TransportFailureKeepsTheNonce) {
  daemon_.Fail(Status::timedOut);
  EXPECT_EQ(Ask(challenge_).status, Status::timedOut);
  const auto nonce = slot_.nonce();
  daemon_.Reply(0, signature_);
  EXPECT_EQ(Ask(challenge_).status, Status::ready);
  EXPECT_EQ(slot_.nonce(), nonce);
  EXPECT_EQ(daemon_.sent.back().operation, kObserve);
}

}  // namespace
}  // namespace aux::peer
