// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ROUTING_ROUTING_SERVICE_H_
#define CHROME_BROWSER_AUX_ROUTING_ROUTING_SERVICE_H_
#include <string>
#include <vector>
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "chrome/browser/aux/routing/routing_model.h"
#include "base/values.h"
#include "url/gurl.h"
class Profile;
namespace aux::routing {
inline constexpr char kRulesPref[] = "aux.routing.rules";
inline constexpr char kProfileIndexPref[] = "aux.routing.profile_index";
// Local State dictionaries, never syncable. Native startup calls RememberProfile
// only after ordinary profile admission. No renderer can provide a filesystem path.
void RememberProfile(Profile*);
base::DictValue GetState(Profile*);
// Every data group, with its Spaces: GetState's "profiles", what `aux list` prints.
std::vector<ProfileRow> ListProfiles();
// The data group a CLI command acts for (ChooseProfile), with `front` the
// front window's Profile, if any, and the main group the Default one.
std::string ChooseCliProfile(const std::string& selector, Profile* front);
// The directory of the data group with this id; empty when it is unavailable.
base::FilePath ProfilePath(const std::string& id);
base::DictValue ReplaceRules(Profile*, const std::string& expected_revision,
                            const base::DictValue& configuration);
// CLI calls use kCurrentProfile: the authenticated bridge has authority only for
// its bound profile. The external receipt and the preview Space picker
// carry native authority. They are never supplied by JavaScript.
enum class Authority { kCurrentProfile, kExternal, kNativePreview };
struct Intent {
  GURL url;
  std::string profile;  // Exact UUID or unambiguous native display name.
  std::string space;    // Exact UUID or unambiguous name in the selected profile.
  Authority authority = Authority::kCurrentProfile;
};
base::DictValue Resolve(Profile*, const Intent&);
// No match => handled:false, original native opener continues. Any matched but
// refused target => handled:true, ok:false: caller displays error and MUST NOT
// fall through to opening the URL in another profile. Open never retries an
// issued navigation. Profiles/windows are created only through native APIs.
void Open(Profile*, Intent, base::OnceCallback<void(base::DictValue)>);
// Retargets link-routing rules pointing at `(old_profile_id, old_space_id)` to
// `(new_profile_id, new_space_id)` in Local State without losing rule metadata.
void RemapSpaceRoutingRules(const std::string& old_profile_id,
                            const std::string& old_space_id,
                            const std::string& new_profile_id,
                            const std::string& new_space_id);
}  // namespace aux::routing
#endif
