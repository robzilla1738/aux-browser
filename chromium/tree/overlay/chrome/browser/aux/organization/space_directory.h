// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ORGANIZATION_SPACE_DIRECTORY_H_
#define CHROME_BROWSER_AUX_ORGANIZATION_SPACE_DIRECTORY_H_

#include <optional>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "third_party/skia/include/core/SkColor.h"

class PrefRegistrySimple;
class Profile;

namespace aux::organization {
struct Snapshot;

// Spaces replace profiles: each profile is a hidden data group (cookies, site
// data, history, extensions), and every Space belongs to one. The directory is
// the browser-wide list of every Space in every group, in the user's order;
// each group's own model still holds its Spaces' tabs.
struct DirectorySpace {
  // The data group: the profile directory's base name.
  std::string group;
  std::string id;
  std::string name;
  std::string icon;
  // Cached Space theme color for UI surfaces while an isolated group is unloaded.
  std::optional<SkColor> color = std::nullopt;
  bool operator==(const DirectorySpace&) const = default;
};

inline constexpr char kSpaceDirectoryPref[] = "aux.space_directory";
// The group every Space shares unless it was created isolated.
inline constexpr char kDefaultGroup[] = "Default";

void RegisterSpaceDirectoryPrefs(PrefRegistrySimple* registry);

// Every Space whose group still exists, in order.
std::vector<DirectorySpace> ReadSpaceDirectory();
// Brings one group's entries in line with its model: renames and icons
// follow, removed Spaces leave, and new ones join after that group's last.
void SyncSpaceDirectory(const base::FilePath& profile_path, const Snapshot& snapshot, Origin origin = Origin::kLocal);
// Refreshes cached Space theme colors for a loaded group without triggering
// remote Organization Sync.
void SyncSpaceDirectoryColors(Profile& profile);
// Puts a Space at `index` in the browser-wide order.
void AcknowledgeRemoteDirectorySpace(const std::string& id);
void UpsertRemoteDirectorySpace(DirectorySpace space, const std::string* after);
void MoveDirectorySpace(const std::string& group, const std::string& id, size_t index, Origin origin = Origin::kLocal);
base::CallbackListSubscription ObserveSpaceDirectory(base::RepeatingClosure callback);
base::CallbackListSubscription ObserveSpaceDirectoryChanges(base::RepeatingCallback<void(Origin)> callback);

// The group of a profile, and whether it is one an isolated Space created.
std::string GroupOf(const base::FilePath& profile_path);
bool IsIsolatedGroup(const std::string& group);
base::FilePath GroupPath(const std::string& group);

// Other Spaces sharing `space`'s data group, in directory order.
std::vector<DirectorySpace> GroupPeers(
    const std::vector<DirectorySpace>& directory,
    const DirectorySpace& space);
// Accurate hover/accessible description of `space`'s sign-in isolation status
// given the full browser directory (no lock icons).
std::u16string SpaceSignInTooltip(const std::vector<DirectorySpace>& directory,
                                  const DirectorySpace& space);

}  // namespace aux::organization

#endif  // CHROME_BROWSER_AUX_ORGANIZATION_SPACE_DIRECTORY_H_
