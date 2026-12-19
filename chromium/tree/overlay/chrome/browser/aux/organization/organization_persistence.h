// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_PERSISTENCE_H_
#define CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_PERSISTENCE_H_

#include <optional>

#include "base/files/file_path.h"
#include "base/time/time.h"

namespace aux::organization {

// Writes storage may refuse in a row before the file is read again (NCR-8).
inline constexpr int kRefusedWritesBeforeReload = 2;

// Blocking. Renames an organization file that cannot be decoded to
// "<name>.corrupt-<unix ms>.json" beside it, bytes untouched, so the profile
// can start again as if it had none (NCR-9). Empty when the rename failed.
base::FilePath SetAsideUndecodableOrganizationFile(const base::FilePath& path,
                                                   base::Time now);
// Blocking. Whether a file set aside that way lies beside `path`.
bool OrganizationFileWasSetAside(const base::FilePath& path);

// One profile's organization persistence (SM-38). The file is the truth: a
// write whose outcome is unknown blocks the model until a Reconcile reads the
// file again, and a load refused for admission is retried, never failed.
class PersistenceMachine final {
 public:
  enum class Phase {
    kLoading,            // Reading the file, or migrating legacy pins.
    kReady,              // The model accepts writes.
    kBlocked,            // A write's outcome is unknown; writes wait for Reconcile.
    kAwaitingAdmission,  // The profile's owner binding isn't settled yet.
    kFailed,             // The file is unreadable or invalid; it stays as it was.
    kShutdown,           // Terminal.
  };
  enum class Event {
    kLoaded,
    kAdmissionRefused,
    kLoadFailed,
    kWriteUncertain,
    // Read the file again: blocked with nothing pending, the binding moved,
    // or admission may have settled.
    kReconcile,
    kShutdown,
  };
  // The one transition table. nullopt is an illegal move.
  static std::optional<Phase> Next(Phase phase, Event event);

  Phase phase() const { return phase_; }
  // An illegal move holds the phase, DCHECKs, and is logged once in release.
  bool Transition(Event event);

 private:
  Phase phase_ = Phase::kLoading;
  bool logged_illegal_ = false;
};

}  // namespace aux::organization

#endif  // CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_PERSISTENCE_H_
