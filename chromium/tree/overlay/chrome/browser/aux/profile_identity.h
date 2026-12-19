// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_PROFILE_IDENTITY_H_
#define CHROME_BROWSER_AUX_PROFILE_IDENTITY_H_
#include <optional>
#include <string>
#include "base/files/file_path.h"
#include "base/callback_list.h"
#include "base/functional/callback.h"
class Profile;
namespace aux {
// Read the persisted profile identity on the UI sequence.
// Read-only: returns unavailable for an absent/unregistered ID; never invents one.
std::string GetProfileId(Profile* profile);
enum class FreshProfileIdentityInitialization {
  kExisting,
  kCreatedPending,
  kUnavailable,
};
// Creation lifecycle only. Requires the actual admitted, newly created native
// preference store and no existing user ID. kCreatedPending means SetString
// accepted into that store, not durable commit or a browser-drain certificate.
FreshProfileIdentityInitialization InitializeFreshProfileIdentity(Profile* profile);
// UI sequence, never loads a profile or reads its Preferences from disk.
std::string GetLoadedProfileIdForPath(const base::FilePath& path);
// Opaque in-memory epoch; changes on native account/session binding changes.
// Regular profiles only; never reads another profile or grants cookie access.
std::string GetProfileCookieBindingEpoch(Profile* profile);
// Changes whenever a native cookie restore begins, even if it finishes between
// two context reads. Used to reject capture interleaved with restoration.
std::string GetProfileCookieRestoreEpoch(Profile* profile);
// Fires synchronously on UI for binding rotation, restore start and destruction.
base::CallbackListSubscription ObserveProfileCookieBindingChanged(
    Profile* profile, base::RepeatingClosure callback);
// Serializes native cloud-cookie writes with account-profile projection.
// A failed operation with unacknowledged writes deliberately remains pending
// until shutdown, rather than allowing profile rebinding against queued writes.
bool BeginProfileCookieRestore(Profile* profile, const std::string& epoch);
void FinishProfileCookieRestore(Profile* profile);
bool IsProfileCookieRestorePending(Profile* profile);
base::CallbackListSubscription ObserveProfileCookieRestoreFinished(
    Profile* profile, base::RepeatingClosure callback);
std::optional<int> GetProfileIndex(Profile* profile);
}  // namespace aux
#endif
