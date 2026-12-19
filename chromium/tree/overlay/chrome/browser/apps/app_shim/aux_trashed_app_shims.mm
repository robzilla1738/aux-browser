// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/apps/app_shim/aux_trashed_app_shims.h"

#import <Foundation/Foundation.h>

#include <algorithm>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/apple/foundation_util.h"
#include "base/barrier_closure.h"
#include "base/base64.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/task/bind_post_task.h"
#include "base/threading/scoped_blocking_call.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/web_applications/os_integration/mac/app_shim_registry.h"
#include "chrome/browser/web_applications/os_integration/mac/apps_folder_support.h"
#include "chrome/browser/web_applications/os_integration/mac/bundle_info_plist.h"
#include "chrome/browser/web_applications/os_integration/mac/web_app_shortcut_creator.h"
#include "chrome/browser/web_applications/os_integration/web_app_shortcut.h"
#include "chrome/browser/web_applications/web_app_command_scheduler.h"
#include "chrome/browser/web_applications/web_app_provider.h"
#include "chrome/browser/web_applications/web_app_registrar.h"
#include "components/webapps/browser/installable/installable_metrics.h"

namespace apps {
namespace {

// Finder and Aux's own updates write a shim in several steps: look once the
// folder has been still this long.
constexpr base::TimeDelta kSettle = base::Seconds(1);

std::string Bookmark(const base::FilePath& path) {
  NSData* data =
      [base::apple::FilePathToNSURL(path) bookmarkDataWithOptions:0
                                  includingResourceValuesForKeys:nil
                                                   relativeToURL:nil
                                                           error:nil];
  return data ? base::Base64Encode(base::apple::NSDataToSpan(data))
              : std::string();
}

// Where the shim `bookmark` was made for is now, if it is anywhere.
std::optional<base::FilePath> Resolve(const std::string& bookmark) {
  const std::optional<std::vector<uint8_t>> bytes =
      base::Base64Decode(bookmark);
  if (!bytes || bytes->empty()) {
    return std::nullopt;
  }
  BOOL stale = NO;
  NSURL* url = [NSURL
      URLByResolvingBookmarkData:[NSData dataWithBytes:bytes->data()
                                                 length:bytes->size()]
                         options:NSURLBookmarkResolutionWithoutUI |
                                 NSURLBookmarkResolutionWithoutMounting
                   relativeToURL:nil
             bookmarkDataIsStale:&stale
                           error:nil];
  if (!url) {
    return std::nullopt;
  }
  return base::apple::NSURLToFilePath(url);
}

// On the shortcuts' sequence: every shim of this Aux in the apps folder, and
// for each shim `known` that has left it, whether it went to the Trash.
TrashedAppShims::Scan Look(std::map<std::string, std::string> known) {
  base::ScopedBlockingCall blocking(FROM_HERE, base::BlockingType::MAY_BLOCK);
  TrashedAppShims::Scan scan;
  for (const auto& info : web_app::BundleInfoPlist::GetAllInPath(
           web_app::GetChromeAppsFolder(), /*recursive=*/true)) {
    if (info.IsForCurrentUserDataDir()) {
      scan.bookmarks[info.GetExtensionId()] = Bookmark(info.bundle_path());
    }
  }
  for (const auto& [app_id, bookmark] : known) {
    if (scan.bookmarks.contains(app_id)) {
      continue;
    }
    // Gone without a trace says nothing of what the person meant.
    const std::optional<base::FilePath> path = Resolve(bookmark);
    if (!path) {
      continue;
    }
    if (web_app::IsInTrash(*path)) {
      scan.trashed.insert(app_id);
    } else if (web_app::BundleInfoPlist(*path).GetExtensionId() == app_id) {
      // Moved out of the folder: still the app's, followed where it went.
      scan.bookmarks[app_id] = Bookmark(*path);
    }
  }
  return scan;
}

// Whether the person can uninstall `app_id` in `profile`, once its registry
// has loaded; unknown (nullopt) before.
std::optional<bool> CanUninstall(Profile& profile, const std::string& app_id) {
  auto* provider = web_app::WebAppProvider::GetForWebApps(&profile);
  if (!provider) {
    return false;
  }
  if (!provider->on_registry_ready().is_signaled()) {
    return std::nullopt;
  }
  return provider->registrar_unsafe().CanUserUninstallWebApp(app_id);
}

// Uninstalls, in `profile`, each app installed there whose shim was trashed,
// then runs `settled` once each uninstall has finished.
void UninstallTrashedIn(base::WeakPtr<Profile> profile,
                        base::RepeatingClosure settled) {
  auto* provider =
      profile ? web_app::WebAppProvider::GetForWebApps(profile.get()) : nullptr;
  if (!provider) {
    return;
  }
  AppShimRegistry* registry = AppShimRegistry::Get();
  std::vector<std::string> apps;
  for (const auto& [app_id, record] : registry->GetShimRecords()) {
    if (record.trashed &&
        registry->IsAppInstalledInProfile(app_id, profile->GetPath()) &&
        provider->registrar_unsafe().CanUserUninstallWebApp(app_id)) {
      apps.push_back(app_id);
    }
  }
  const base::RepeatingClosure done =
      base::BarrierClosure(apps.size(), std::move(settled));
  for (const std::string& app_id : apps) {
    // As an uninstall from the system's own settings: the person already
    // decided, in Finder. The site's data stays.
    provider->scheduler().RemoveUserUninstallableManagements(
        app_id, webapps::WebappUninstallSource::kOsSettings,
        base::IgnoreArgs<webapps::UninstallResultCode>(done));
  }
}

}  // namespace

TrashedAppShims::Scan::Scan() = default;
TrashedAppShims::Scan::Scan(Scan&&) = default;
TrashedAppShims::Scan& TrashedAppShims::Scan::operator=(Scan&&) = default;
TrashedAppShims::Scan::~Scan() = default;

TrashedAppShims::TrashedAppShims(ProfileManager& profile_manager) {
  profile_manager_observation_.Observe(&profile_manager);
  // Installing an app is a change to the registry before its shim is made.
  registry_changes_ = AppShimRegistry::Get()->RegisterAppChangedCallback(
      base::IgnoreArgs<const std::string&>(base::BindRepeating(
          &TrashedAppShims::Schedule, weak_.GetWeakPtr())));
  // Anything trashed while Aux was closed, looked for before any app window
  // can open: its shim launches on the same sequence, after this look, and
  // AppShimManager won't make again a shim marked trashed.
  Check();
}

TrashedAppShims::~TrashedAppShims() = default;

// static
bool TrashedAppShims::IsTrashedFor(Profile& profile,
                                   const std::string& app_id) {
  const auto records = AppShimRegistry::Get()->GetShimRecords();
  const auto record = records.find(app_id);
  return record != records.end() && record->second.trashed &&
         CanUninstall(profile, app_id).value_or(false);
}

void TrashedAppShims::Schedule() {
  settle_.Start(FROM_HERE, kSettle,
                base::BindOnce(&TrashedAppShims::Check, weak_.GetWeakPtr()));
}

void TrashedAppShims::Check() {
  std::map<std::string, std::string> known;
  const auto records = AppShimRegistry::Get()->GetShimRecords();
  // No apps, no folder to watch: looking would make it.
  if (records.empty()) {
    return;
  }
  for (const auto& [app_id, record] : records) {
    if (!record.trashed) {
      known[app_id] = record.bookmark;
    }
  }
  if (!watcher_) {
    watcher_ = base::SequenceBound<base::FilePathWatcher>(
        web_app::internals::GetShortcutIOTaskRunner());
    watcher_.PostTaskWithThisObject(base::BindOnce(
        [](base::RepeatingClosure changed, base::FilePathWatcher* watcher) {
          watcher->Watch(
              web_app::GetChromeAppsFolder(),
              base::FilePathWatcher::Type::kRecursive,
              base::IgnoreArgs<const base::FilePath&, bool>(changed));
        },
        base::BindPostTaskToCurrentDefault(base::BindRepeating(
            &TrashedAppShims::Schedule, weak_.GetWeakPtr()))));
  }
  web_app::internals::GetShortcutIOTaskRunner()->PostTaskAndReplyWithResult(
      FROM_HERE, base::BindOnce(&Look, std::move(known)),
      base::BindOnce(&TrashedAppShims::Apply, weak_.GetWeakPtr()));
}

void TrashedAppShims::Apply(Scan scan) {
  AppShimRegistry* registry = AppShimRegistry::Get();
  for (const auto& [app_id, record] : registry->GetShimRecords()) {
    if (scan.trashed.contains(app_id)) {
      registry->SaveShimRecord(app_id, {.trashed = true});
      continue;
    }
    // A shim seen again (installed anew) clears the mark; one gone without a
    // trace is forgotten.
    const auto found = scan.bookmarks.find(app_id);
    registry->SaveShimRecord(
        app_id, found == scan.bookmarks.end()
                    ? AppShimRegistry::ShimRecord{.trashed = record.trashed}
                    : AppShimRegistry::ShimRecord{.bookmark = found->second});
  }
  if (scan.trashed.empty()) {
    return;
  }
  for (Profile* profile :
       profile_manager_observation_.GetSource()->GetLoadedProfiles()) {
    UninstallTrashed(*profile);
  }
}

void TrashedAppShims::UninstallTrashed(Profile& profile) {
  if (auto* provider = web_app::WebAppProvider::GetForWebApps(&profile)) {
    provider->on_registry_ready().Post(
        FROM_HERE,
        base::BindOnce(&UninstallTrashedIn, profile.GetWeakPtr(),
                       base::BindRepeating(&TrashedAppShims::ForgetSettled,
                                           weak_.GetWeakPtr())));
  }
}

void TrashedAppShims::ForgetSettled() {
  ProfileManager* profiles = profile_manager_observation_.GetSource();
  AppShimRegistry* registry = AppShimRegistry::Get();
  for (const auto& [app_id, record] : registry->GetShimRecords()) {
    if (!record.trashed) {
      continue;
    }
    // Kept while any profile it's installed in might still uninstall it: one
    // not loaded, or not read yet, or where the person can.
    const bool pending = std::ranges::any_of(
        registry->GetInstalledProfilesForApp(app_id),
        [&](const base::FilePath& path) {
          Profile* profile = profiles->GetProfileByPath(path);
          return !profile ||
                 CanUninstall(*profile, app_id).value_or(true);
        });
    if (!pending) {
      registry->SaveShimRecord(app_id, {});
    }
  }
}

void TrashedAppShims::OnProfileAdded(Profile* profile) {
  // An app trashed while this profile wasn't loaded goes from it now.
  if (!profile->IsOffTheRecord()) {
    UninstallTrashed(*profile);
  }
}

void TrashedAppShims::OnProfileManagerDestroying() {
  profile_manager_observation_.Reset();
  settle_.Stop();
  watcher_.Reset();
  weak_.InvalidateWeakPtrs();
}

}  // namespace apps
