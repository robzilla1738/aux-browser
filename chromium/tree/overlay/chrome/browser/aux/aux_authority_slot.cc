// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_authority_slot.h"

#include <stdlib.h>

#include <algorithm>
#include <limits>

#include "base/check.h"
#include "base/logging.h"
#include "chrome/browser/aux/AuxNativePeerWire.h"
#include "third_party/abseil-cpp/absl/cleanup/cleanup.h"

namespace aux::peer {
namespace {
using detail::kAcknowledge;
using detail::kBrowserStartup;
using detail::kInboxKey;
using detail::kObserve;
// A live caller asks for its attempt again well within this time; one that
// hasn't gave up, and its unacknowledged attempt would hold every later
// request at busy until restart.
constexpr auto kAbandonedAttempt = std::chrono::seconds(2);

void Wipe(std::vector<uint8_t>& bytes) {
  for (auto& byte : bytes) {
    volatile uint8_t& owned = byte;
    owned = 0;
  }
  bytes.clear();
}
bool Equal(const std::vector<uint8_t>& a, std::span<const uint8_t> b) {
  return a.size() == b.size() && std::equal(a.begin(), a.end(), b.begin());
}
}  // namespace

// static
std::optional<AuthoritySlot::Phase> AuthoritySlot::Next(Phase phase,
                                                        Event event) {
  switch (phase) {
    case Phase::kIdle:
      if (event == Event::kBegin) return Phase::kPending;
      return std::nullopt;
    case Phase::kPending:
      switch (event) {
        case Event::kDaemonPending:
        case Event::kDaemonBusy: return Phase::kPending;
        case Event::kDaemonCompleted: return Phase::kCompleted;
        case Event::kDaemonFailed: return Phase::kFailing;
        case Event::kRetired: return Phase::kIdle;
        case Event::kDaemonClosed: return Phase::kClosed;
        case Event::kBegin:
        case Event::kAcknowledged: return std::nullopt;
      }
      return std::nullopt;
    case Phase::kCompleted:
      switch (event) {
        case Event::kDaemonPending:
        case Event::kDaemonBusy:
        case Event::kDaemonCompleted: return Phase::kCompleted;
        case Event::kAcknowledged: return Phase::kAccepted;
        case Event::kDaemonFailed: return Phase::kFailing;
        case Event::kRetired: return Phase::kIdle;
        case Event::kDaemonClosed: return Phase::kClosed;
        case Event::kBegin: return std::nullopt;
      }
      return std::nullopt;
    case Phase::kFailing:
      switch (event) {
        case Event::kDaemonPending:
        case Event::kDaemonBusy:
        case Event::kDaemonFailed: return Phase::kFailing;
        // The failed attempt is retired: the next request starts a fresh one
        // instead of observing a reply the daemon no longer holds.
        case Event::kAcknowledged:
        case Event::kRetired: return Phase::kIdle;
        case Event::kDaemonClosed: return Phase::kClosed;
        case Event::kBegin:
        case Event::kDaemonCompleted: return std::nullopt;
      }
      return std::nullopt;
    case Phase::kAccepted:
      switch (event) {
        case Event::kBegin:
        case Event::kDaemonPending:
        case Event::kDaemonBusy: return Phase::kPending;
        case Event::kDaemonCompleted: return Phase::kCompleted;
        case Event::kDaemonFailed: return Phase::kFailing;
        case Event::kDaemonClosed: return Phase::kClosed;
        case Event::kAcknowledged:
        case Event::kRetired: return std::nullopt;
      }
      return std::nullopt;
    case Phase::kClosed:
      return std::nullopt;
  }
  return std::nullopt;
}

AuthoritySlot::AuthoritySlot(std::function<Clock::time_point()> clock)
    : clock_(std::move(clock)) {}
AuthoritySlot::~AuthoritySlot() {
  Wipe(completed_);
  Wipe(message_);
}

bool AuthoritySlot::InFlight() const {
  return phase_ == Phase::kPending || phase_ == Phase::kCompleted ||
         phase_ == Phase::kFailing;
}

void AuthoritySlot::Transition(Event event) {
  const auto next = Next(phase_, event);
  if (!next) {
    // Holds the phase. Logged once: a repeat would only repeat the same fault.
    if (!logged_illegal_) {
      logged_illegal_ = true;
      LOG(ERROR) << "Aux authority slot: illegal move from phase "
                 << static_cast<int>(phase_) << " on event "
                 << static_cast<int>(event);
    }
    DCHECK(false) << "Illegal authority slot move";
    return;
  }
  phase_ = *next;
  if (phase_ == Phase::kIdle || phase_ == Phase::kClosed) Clear();
}

void AuthoritySlot::Clear() {
  Wipe(completed_);
  Wipe(message_);
  operation_ = 0;
}

void AuthoritySlot::WipeCompleted() {
  Wipe(completed_);
}

void AuthoritySlot::Close() {
  if (phase_ != Phase::kClosed) Transition(Event::kDaemonClosed);
}

AuthoritySlot::Result AuthoritySlot::Request(uint32_t operation,
                                             std::span<const uint8_t> body,
                                             bool observe_only,
                                             const Exchange& exchange) {
  if (closed()) return {DaemonAuthorityStatus::closed};
  const bool same = phase_ != Phase::kIdle && operation_ == operation &&
                    Equal(message_, body);
  // Expired API requests may drain their own actual attempt, never begin a
  // different challenge or turn a never-sent request into a late command.
  if (observe_only && !same) return {DaemonAuthorityStatus::refused};
  if (InFlight() && !same) {
    if (clock_() - touched_ < kAbandonedAttempt)
      return {DaemonAuthorityStatus::busy};
    // Retire the abandoned attempt the protocol's own way: observe its
    // terminal result, acknowledge it, wipe it, never publish it.
    auto observed = exchange(kObserve, {});
    if (auto* failed = std::get_if<DaemonAuthorityStatus>(&observed))
      return {*failed};
    auto& seen = std::get<Wire>(observed);
    Wipe(seen.payload);
    if (seen.status == 1 || seen.status == 2)
      return {DaemonAuthorityStatus::busy};
    if (seen.status == 3) {
      Transition(Event::kDaemonClosed);
      return {DaemonAuthorityStatus::closed};
    }
    if (seen.status != 0 && seen.status != 4) return {};
    auto acknowledged = exchange(kAcknowledge, {});
    if (auto* failed = std::get_if<DaemonAuthorityStatus>(&acknowledged))
      return {*failed};
    if (std::get<Wire>(acknowledged).status != 0)
      return {DaemonAuthorityStatus::busy};
    Transition(Event::kRetired);
  }
  if (!same) {
    if (sequence_ == std::numeric_limits<uint64_t>::max()) return {};
    ++sequence_;
    Wipe(completed_);
    Wipe(message_);
    operation_ = operation;
    message_.assign(body.begin(), body.end());
    arc4random_buf(nonce_.data(), nonce_.size());
    Transition(Event::kBegin);
  }
  // This caller owns the attempt: it counts as asked-for until the call returns.
  absl::Cleanup touch = [this] { touched_ = clock_(); };
  touched_ = clock_();
  // A new attempt sends its body; the same request after a send only observes.
  const bool observe = same;
  bool acknowledging = false;
  for (unsigned step = 0; step < 2; ++step) {
    const bool with_body = !observe && !acknowledging;
    auto exchanged = exchange(acknowledging ? kAcknowledge
                              : observe     ? kObserve
                                            : operation,
                              with_body ? std::span<const uint8_t>(message_)
                                        : std::span<const uint8_t>());
    if (auto* failed = std::get_if<DaemonAuthorityStatus>(&exchanged)) {
      if (*failed == DaemonAuthorityStatus::cleanupUnresolved ||
          *failed == DaemonAuthorityStatus::closed)
        Wipe(completed_);
      return {*failed};
    }
    auto& wire = std::get<Wire>(exchanged);
    absl::Cleanup wiper = [&wire] { Wipe(wire.payload); };
    switch (wire.status) {
      case 0:
        if (acknowledging) {
          if (!wire.payload.empty()) return {};
          // The failed attempt is gone on both sides; a retry begins afresh.
          Transition(Event::kAcknowledged);
          return {};
        }
        if (wire.payload.empty() ||
            (operation == kInboxKey && wire.payload.size() != 32) ||
            (operation == kBrowserStartup && wire.payload.size() != 72))
          return {};
        if (!completed_.empty() && !Equal(completed_, wire.payload)) {
          Wipe(completed_);
          return {};
        }
        if (completed_.empty()) completed_ = wire.payload;
        // Keep the completion until the holder's publication fence accepts it.
        Transition(Event::kDaemonCompleted);
        return {DaemonAuthorityStatus::ready, completed_, true};
      case 1:
        Transition(Event::kDaemonPending);
        return {DaemonAuthorityStatus::pending};
      case 2:
        Transition(Event::kDaemonBusy);
        return {DaemonAuthorityStatus::busy};
      case 3:
        Transition(Event::kDaemonClosed);
        return {DaemonAuthorityStatus::closed};
      case 4:
        if (acknowledging) return {};
        Transition(Event::kDaemonFailed);
        acknowledging = true;
        continue;
      default:
        return {};
    }
  }
  return {DaemonAuthorityStatus::pending};
}

bool AuthoritySlot::HoldsCompletion(uint64_t sequence, uint32_t operation,
                                    const std::array<uint8_t, 16>& nonce,
                                    std::span<const uint8_t> message,
                                    std::span<const uint8_t> payload) const {
  return (phase_ == Phase::kCompleted || phase_ == Phase::kAccepted) &&
         sequence_ == sequence && operation_ == operation && nonce_ == nonce &&
         Equal(message_, message) && !completed_.empty() &&
         Equal(completed_, payload);
}

DaemonAuthorityStatus AuthoritySlot::Acknowledged(int32_t status) {
  if (status == 1) return DaemonAuthorityStatus::pending;
  if (status == 3) {
    Transition(Event::kDaemonClosed);
    return DaemonAuthorityStatus::closed;
  }
  if (status != 0) return DaemonAuthorityStatus::refused;
  if (phase_ == Phase::kCompleted) Transition(Event::kAcknowledged);
  return DaemonAuthorityStatus::ready;
}

}  // namespace aux::peer
