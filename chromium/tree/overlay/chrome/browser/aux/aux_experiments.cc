// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_experiments.h"

#include "chrome/browser/profiles/profile.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"

namespace aux::experiments {

void RegisterProfilePrefs(PrefRegistrySimple* registry) {
  for (auto experiment : {Experiment::kGhostTabs, Experiment::kLiveFolders,
                          Experiment::kSinceLastVisit, Experiment::kPopOutSmartCopy})
    registry->RegisterBooleanPref(PrefName(experiment), true);
}

const char* PrefName(Experiment experiment) {
  switch (experiment) {
    case Experiment::kGhostTabs:
      return kGhostTabsPref;
    case Experiment::kLiveFolders:
      return kLiveFoldersPref;
    case Experiment::kSinceLastVisit:
      return kSinceLastVisitPref;
    case Experiment::kPopOutSmartCopy:
      return kPopOutSmartCopyPref;
  }
}

bool IsOn(Profile* profile, Experiment experiment) {
  return profile && profile->GetPrefs()->GetBoolean(PrefName(experiment));
}

}  // namespace aux::experiments
