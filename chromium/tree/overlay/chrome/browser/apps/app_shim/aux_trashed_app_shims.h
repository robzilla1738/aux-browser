// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_APPS_APP_SHIM_AUX_TRASHED_APP_SHIMS_H_
#define CHROME_BROWSER_APPS_APP_SHIM_AUX_TRASHED_APP_SHIMS_H_

#include <map>
#include <set>
#include <string>

#include "base/callback_list.h"
#include "base/files/file_path_watcher.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/threading/sequence_bound.h"
#include "base/timer/timer.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/profiles/profile_manager_observer.h"

class Profile;

namespace apps {

// An installed app's shim in ~/Applications/Aux Apps is the app as the
// person sees it: in the Dock, Launchpad, Spotlight and Raycast. Moving it to
// the Trash uninstalls the app, as it would any Mac app, so Aux never makes
// the shim again the next time the app opens.
//
// Each shim is followed by a macOS bookmark (kept in AppShimRegistry), which
// finds it wherever it is moved, so only a shim seen in the Trash counts.
// One missing for any other reason (deleted outright, the Trash emptied
// while Aux was closed, a home restored without ~/Applications) is made
// again when the app next opens, as Chromium does.
class TrashedAppShims : public ProfileManagerObserver {
 public:
  explicit TrashedAppShims(ProfileManager& profile_manager);
  TrashedAppShims(const TrashedAppShims&) = delete;
  TrashedAppShims& operator=(const TrashedAppShims&) = delete;
  ~TrashedAppShims() override;

  // Whether `app_id`'s shim was trashed and the person can uninstall the app
  // in `profile`: then the shim is not made again there. An app the person
  // can't uninstall there (one installed by policy) keeps its shim.
  static bool IsTrashedFor(Profile& profile, const std::string& app_id);

  // What a look through the shims found, by app: where each shim is now, and
  // which are in the Trash.
  struct Scan {
    Scan();
    Scan(Scan&&);
    Scan& operator=(Scan&&);
    ~Scan();
    std::map<std::string, std::string> bookmarks;
    std::set<std::string> trashed;
  };

 private:
  // Looks again once the folder has settled.
  void Schedule();
  void Check();
  void Apply(Scan scan);
  void UninstallTrashed(Profile& profile);
  // Clears the trashed mark of each app no profile it's installed in can
  // act on any more, so its shim is made again as upstream would.
  void ForgetSettled();

  // ProfileManagerObserver:
  void OnProfileAdded(Profile* profile) override;
  void OnProfileManagerDestroying() override;

  // On the shortcuts' own sequence, so a look never lands in the middle of
  // Aux writing a shim.
  base::SequenceBound<base::FilePathWatcher> watcher_;
  base::OneShotTimer settle_;
  base::CallbackListSubscription registry_changes_;
  base::ScopedObservation<ProfileManager, ProfileManagerObserver>
      profile_manager_observation_{this};
  base::WeakPtrFactory<TrashedAppShims> weak_{this};
};

}  // namespace apps

#endif  // CHROME_BROWSER_APPS_APP_SHIM_AUX_TRASHED_APP_SHIMS_H_
