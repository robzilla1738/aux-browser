// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_UI_STORAGE_MIGRATION_CONTROLLER_H_
#define CHROME_BROWSER_AUX_UI_STORAGE_MIGRATION_CONTROLLER_H_
#include "base/callback_list.h"
#include "base/functional/callback.h"
class Profile;
namespace aux {
// Aux migrates no UI storage (legacy migration is out of scope, NC-18), so a
// profile's feature owners never wait on one. Kept as the owners' seam.
bool IsUiStorageMigrationPending(Profile* profile);
base::CallbackListSubscription ObserveUiStorageMigrationSettled(
    Profile* profile, base::RepeatingClosure callback);
}  // namespace aux
#endif  // CHROME_BROWSER_AUX_UI_STORAGE_MIGRATION_CONTROLLER_H_
