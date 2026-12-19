// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// The authority request slot: one outstanding native authority request
// per selected installation. The transport owns the wire and its checks; this
// owns the attempt: its phase, sequence, nonce, body and completed payload.
#ifndef CHROME_BROWSER_AUX_AUX_AUTHORITY_SLOT_H_
#define CHROME_BROWSER_AUX_AUX_AUTHORITY_SLOT_H_

#include <array>
#include <chrono>
#include <cstdint>
#include <functional>
#include <optional>
#include <span>
#include <variant>
#include <vector>

#include "chrome/browser/aux/AuxNativePeerTransport.h"

namespace aux::peer {

class AuthoritySlot final {
 public:
  enum class Phase {
    kIdle,       // No attempt.
    kPending,    // Sent at least once; the daemon has not completed it.
    kCompleted,  // The daemon completed it; the payload waits for the holder fence.
    kFailing,    // The daemon completed it with an error; it is being acknowledged.
    kAccepted,   // The holder accepted the completion. The same request may only observe it.
    kClosed,     // The daemon closed the slot. Terminal.
  };
  enum class Event {
    kBegin,            // A new attempt: new sequence, nonce and body.
    kDaemonPending,    // Status 1.
    kDaemonBusy,       // Status 2.
    kDaemonCompleted,  // Status 0 with a payload.
    kDaemonFailed,     // Status 4.
    kAcknowledged,     // The daemon took the acknowledgement.
    kRetired,          // An abandoned attempt was observed, acknowledged and wiped.
    kDaemonClosed,     // Status 3.
  };
  // The one transition table. nullopt is an illegal move.
  static std::optional<Phase> Next(Phase phase, Event event);

  using Clock = std::chrono::steady_clock;
  // A daemon reply the transport verified for the slot's sequence and nonce.
  struct Wire {
    int32_t status = 0;
    std::vector<uint8_t> payload;
  };
  // Either the verified reply or the status this call fails with.
  using ExchangeResult = std::variant<Wire, DaemonAuthorityStatus>;
  using Exchange = std::function<ExchangeResult(uint32_t wire_operation,
                                                std::span<const uint8_t> body)>;
  struct Result {
    DaemonAuthorityStatus status = DaemonAuthorityStatus::refused;
    std::vector<uint8_t> payload;
    // A completion the holder must accept before it counts (AcceptAuthorityReply).
    bool publish = false;
  };

  explicit AuthoritySlot(std::function<Clock::time_point()> clock = &Clock::now);
  ~AuthoritySlot();
  AuthoritySlot(const AuthoritySlot&) = delete;
  AuthoritySlot& operator=(const AuthoritySlot&) = delete;

  // One caller's request. Each `exchange` sends for the current sequence and
  // nonce. Once a send is attempted the nonce is kept through every timeout and
  // error: a later call with the same body only observes it, never signs again.
  Result Request(uint32_t operation, std::span<const uint8_t> body,
                 bool observe_only, const Exchange& exchange);
  // The holder fence: whether this completion is still the slot's own.
  bool HoldsCompletion(uint64_t sequence, uint32_t operation,
                       const std::array<uint8_t, 16>& nonce,
                       std::span<const uint8_t> message,
                       std::span<const uint8_t> payload) const;
  // The daemon answered the holder's acknowledgement with `status`.
  DaemonAuthorityStatus Acknowledged(int32_t status);
  void Close();
  void WipeCompleted();

  Phase phase() const { return phase_; }
  bool closed() const { return phase_ == Phase::kClosed; }
  uint64_t sequence() const { return sequence_; }
  uint32_t operation() const { return operation_; }
  const std::array<uint8_t, 16>& nonce() const { return nonce_; }
  const std::vector<uint8_t>& message() const { return message_; }

 private:
  bool InFlight() const;
  void Transition(Event event);
  void Clear();

  const std::function<Clock::time_point()> clock_;
  Phase phase_ = Phase::kIdle;
  uint32_t operation_ = 0;
  uint64_t sequence_ = 0;
  std::array<uint8_t, 16> nonce_{};
  std::vector<uint8_t> message_;
  std::vector<uint8_t> completed_;
  // When the caller that owns the current attempt last asked for it.
  Clock::time_point touched_;
  bool logged_illegal_ = false;
};

}  // namespace aux::peer

#endif  // CHROME_BROWSER_AUX_AUX_AUTHORITY_SLOT_H_
