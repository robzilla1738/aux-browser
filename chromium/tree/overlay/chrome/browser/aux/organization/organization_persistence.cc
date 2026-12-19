// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/organization_persistence.h"

#include "base/check.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/logging.h"
#include "base/strings/string_number_conversions.h"

namespace aux::organization {

base::FilePath SetAsideUndecodableOrganizationFile(const base::FilePath& path,
                                                   base::Time now) {
  const auto aside = path.InsertBeforeExtensionASCII(
      ".corrupt-" + base::NumberToString(now.InMillisecondsSinceUnixEpoch()));
  // Never over an earlier one: each damaged file is kept.
  if (base::PathExists(aside) || !base::Move(path, aside)) return {};
  return aside;
}

bool OrganizationFileWasSetAside(const base::FilePath& path) {
  const auto pattern = path.BaseName().InsertBeforeExtensionASCII(".corrupt-*");
  return !base::FileEnumerator(path.DirName(), false, base::FileEnumerator::FILES,
                               pattern.value()).Next().empty();
}

// static
std::optional<PersistenceMachine::Phase> PersistenceMachine::Next(Phase phase,
                                                                   Event event) {
  if (phase == Phase::kShutdown) return std::nullopt;
  if (event == Event::kShutdown) return Phase::kShutdown;
  switch (phase) {
    case Phase::kLoading:
      switch (event) {
        case Event::kLoaded: return Phase::kReady;
        case Event::kAdmissionRefused: return Phase::kAwaitingAdmission;
        case Event::kLoadFailed: return Phase::kFailed;
        // The binding moved while the read was in flight: read again.
        case Event::kReconcile: return Phase::kLoading;
        default: return std::nullopt;
      }
    case Phase::kReady:
      switch (event) {
        case Event::kWriteUncertain: return Phase::kBlocked;
        case Event::kReconcile: return Phase::kLoading;
        default: return std::nullopt;
      }
    case Phase::kBlocked:
    case Phase::kAwaitingAdmission:
    case Phase::kFailed:
      if (event == Event::kReconcile) return Phase::kLoading;
      return std::nullopt;
    case Phase::kShutdown:
      return std::nullopt;
  }
  return std::nullopt;
}

bool PersistenceMachine::Transition(Event event) {
  const auto next = Next(phase_, event);
  if (!next) {
    if (!logged_illegal_) {
      logged_illegal_ = true;
      LOG(ERROR) << "Aux organization persistence: illegal move from phase "
                 << static_cast<int>(phase_) << " on event "
                 << static_cast<int>(event);
    }
    DCHECK(false) << "Illegal organization persistence move";
    return false;
  }
  phase_ = *next;
  return true;
}

}  // namespace aux::organization
