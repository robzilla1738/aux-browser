// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_FIRST_RESTORE_STATUS_H_
#define CHROME_BROWSER_AUX_FIRST_RESTORE_STATUS_H_
#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/values.h"
class Profile;
namespace aux {
// Presentation only. Authenticated daemon state remains the authority for restore.
base::DictValue FirstRestoreStatus(Profile* profile);
void SetFirstRestoreStatus(Profile* profile, base::DictValue status);
base::CallbackListSubscription ObserveFirstRestoreStatus(
    Profile* profile, base::RepeatingClosure changed);
}
#endif
