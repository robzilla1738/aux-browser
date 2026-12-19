// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
// Aux migrates no UI storage: legacy migration is out of scope, the
// request that would start one is refused in aux_browser_preferences_api.cc,
// and nothing in the shipped components sends it. So nothing is ever pending
// and no worker reply is ever awaited (NC-18).
#include "chrome/browser/aux/ui_storage_migration_controller.h"
#include "chrome/browser/aux/ui_storage_migration_worker.h"

namespace aux {
bool IsUiStorageMigrationPending(Profile*) {
  return false;
}

base::CallbackListSubscription ObserveUiStorageMigrationSettled(Profile*,
                                                                base::RepeatingClosure) {
  return {};
}

bool AcceptUiStorageMigrationWorkerReply(ExtensionFunction&,
                                         const std::string&,
                                         const std::string&,
                                         const std::string&) {
  return false;
}
}  // namespace aux
