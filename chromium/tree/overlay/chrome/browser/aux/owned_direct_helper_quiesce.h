// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_OWNED_DIRECT_HELPER_QUIESCE_H_
#define CHROME_BROWSER_AUX_OWNED_DIRECT_HELPER_QUIESCE_H_
#include <optional>
#include "chrome/browser/aux/direct_daemon_quiesce_result.h"
namespace aux {
// UI-sequence snapshot, not a global/cross-process writer barrier or grant.
struct OwnedDirectHelperQuiesceObservation {
  enum class Scope { kThisBrowserDirectDaemonOnly };
  enum class Readiness {
    kCloseNotRequested, kDirectDaemonPending, kDirectDaemonFailed,
    kConflictingDirectObservation, kUnexpectedDirectObservation, kDrained
  };
  Scope scope = Scope::kThisBrowserDirectDaemonOnly;
  bool close_requested;
  std::optional<DirectDaemonQuiesceResult> direct_daemon;
  bool conflicting_direct_observation;
  Readiness readiness() const {
    if (!close_requested) return Readiness::kCloseNotRequested;
    if (conflicting_direct_observation)
      return Readiness::kConflictingDirectObservation;
    if (!direct_daemon) return Readiness::kDirectDaemonPending;
    if (direct_daemon->scope !=
        DirectDaemonQuiesceResult::Scope::kOwnedDirectDaemonOnly)
      return Readiness::kUnexpectedDirectObservation;
    switch (direct_daemon->outcome) {
      case DirectDaemonQuiesceResult::Outcome::kDrainFailed:
        return Readiness::kDirectDaemonFailed;
      case DirectDaemonQuiesceResult::Outcome::kNoOwnedProcess:
      case DirectDaemonQuiesceResult::Outcome::kExited:
        break;
      default:return Readiness::kUnexpectedDirectObservation;
    }
    return Readiness::kDrained;
  }
  bool owned_helpers_drained() const {return readiness()==Readiness::kDrained;}
};
// No reopen/reset/timeout rule. Missing callbacks and child exits stay pending.
class OwnedDirectHelperQuiesceState {
 public:
  void CloseRequested() {close_requested_=true;}
  void ObserveDirectResult(const DirectDaemonQuiesceResult& result) {
    if (direct_) {
      if (direct_->scope!=result.scope || direct_->outcome!=result.outcome ||
          direct_->exit_code!=result.exit_code) conflict_=true;
      return;  // Never overwrite an earlier failure/unknown observation.
    }
    direct_=result;
  }
  OwnedDirectHelperQuiesceObservation Inspect() const {
    return {OwnedDirectHelperQuiesceObservation::Scope::kThisBrowserDirectDaemonOnly,
            close_requested_,direct_,conflict_};
  }
 private:
  bool close_requested_=false;
  bool conflict_=false;
  std::optional<DirectDaemonQuiesceResult> direct_;
};
}  // namespace aux
#endif
