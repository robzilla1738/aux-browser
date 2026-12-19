// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/space_directory.h"

#include <algorithm>
#include <utility>

#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/values.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "ui/base/l10n/l10n_util.h"

namespace aux::organization {
namespace {

base::RepeatingClosureList& Observers() {
  static base::NoDestructor<base::RepeatingClosureList> observers;
  return *observers;
}

base::RepeatingCallbackList<void(Origin)>& ChangeObservers() {
  static base::NoDestructor<base::RepeatingCallbackList<void(Origin)>> observers;
  return *observers;
}

std::optional<SkColor> ParseHexColor(const std::string* hex) {
  if (!hex || hex->size() != 7 || (*hex)[0] != '#') return std::nullopt;
  const std::string_view digits = std::string_view(*hex).substr(1);
  if (!std::ranges::all_of(digits, [](char c) { return base::IsHexDigit(c); }))
    return std::nullopt;
  uint32_t rgb = 0;
  if (!base::HexStringToUInt(digits, &rgb)) return std::nullopt;
  return SkColorSetRGB((rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff);
}

std::string FormatHexColor(SkColor color) {
  return base::StringPrintf("#%02x%02x%02x", SkColorGetR(color),
                            SkColorGetG(color), SkColorGetB(color));
}

bool SameStructure(const DirectorySpace& a, const DirectorySpace& b) {
  return a.group == b.group && a.id == b.id && a.name == b.name &&
         a.icon == b.icon;
}

std::vector<DirectorySpace> ReadAll() {
  std::vector<DirectorySpace> spaces;
  auto* local_state = g_browser_process ? g_browser_process->local_state() : nullptr;
  if (!local_state) return spaces;
  for (const auto& value : local_state->GetList(kSpaceDirectoryPref)) {
    const auto* dict = value.GetIfDict();
    const auto* group = dict ? dict->FindString("group") : nullptr;
    const auto* id = dict ? dict->FindString("id") : nullptr;
    if (!group || !id || group->empty() || id->empty()) continue;
    const auto* name = dict->FindString("name");
    const auto* icon = dict->FindString("icon");
    spaces.push_back({*group, *id, name ? *name : std::string(),
                      icon ? *icon : std::string(),
                      ParseHexColor(dict->FindString("color"))});
  }
  return spaces;
}

void Write(const std::vector<DirectorySpace>& spaces,
           Origin origin,
           bool notify_sync = true) {
  auto* local_state = g_browser_process ? g_browser_process->local_state() : nullptr;
  if (!local_state) return;
  const auto current = ReadAll();
  if (current == spaces) return;
  const bool structure_changed =
      !std::ranges::equal(current, spaces, SameStructure);
  base::ListValue list;
  for (const auto& space : spaces) {
    base::DictValue row;
    row.Set("group", space.group);
    row.Set("id", space.id);
    row.Set("name", space.name);
    row.Set("icon", space.icon);
    if (space.color) row.Set("color", FormatHexColor(*space.color));
    list.Append(std::move(row));
  }
  local_state->SetList(kSpaceDirectoryPref, std::move(list));
  Observers().Notify();
  if (notify_sync && structure_changed) ChangeObservers().Notify(origin);
}

}  // namespace

void RegisterSpaceDirectoryPrefs(PrefRegistrySimple* registry) {
  registry->RegisterListPref(kSpaceDirectoryPref);
  registry->RegisterListPref("aux.organization_sync.pending_spaces");
  registry->RegisterDictionaryPref("aux.organization_sync.groups");
}

std::vector<DirectorySpace> ReadSpaceDirectory() {
  auto spaces = ReadAll();
  // A group whose profile is gone takes its Spaces with it.
  auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (!manager) return spaces;
  auto& storage = manager->GetProfileAttributesStorage();
  std::erase_if(spaces, [&](const DirectorySpace& space) {
    return !storage.GetProfileAttributesWithPath(GroupPath(space.group));
  });
  return spaces;
}

void SyncSpaceDirectory(const base::FilePath& profile_path, const Snapshot& snapshot, Origin origin) {
  const std::string group = GroupOf(profile_path);
  auto spaces = ReadAll();
  auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  Profile* loaded = manager ? manager->GetProfileByPath(profile_path) : nullptr;
  const auto& pending = g_browser_process->local_state()->GetList("aux.organization_sync.pending_spaces");
  const auto deferred = [&](const std::string& id) { return std::ranges::any_of(pending, [&](const base::Value& value) { return value.is_string() && value.GetString() == id; }); };
  // Renames and removals in place, so the user's order holds.
  std::erase_if(spaces, [&](const DirectorySpace& space) {
    return space.group == group && !snapshot.spaces.contains(space.id) && !deferred(space.id);
  });
  for (auto& space : spaces) {
    if (space.group != group || deferred(space.id)) continue;
    const auto& source = snapshot.spaces.at(space.id);
    space.name = source.name;
    space.icon = source.icon;
    if (loaded) space.color = aux_theme::SpaceColor(loaded, space.id);
  }
  // New Spaces join after the last one of their group, in the group's order.
  // A Space in a brand-new group appends to the end of the directory rather
  // than prepending before existing Spaces.
  std::vector<const Space*> fresh;
  for (const auto& [id, space] : snapshot.spaces) {
    if (std::ranges::none_of(spaces, [&](const DirectorySpace& known) {
          return known.group == group && known.id == id;
        }))
      fresh.push_back(&space);
  }
  std::ranges::sort(fresh, {}, &Space::order);
  const auto last_in_group = std::find_if(
      spaces.rbegin(), spaces.rend(),
      [&](const DirectorySpace& space) { return space.group == group; });
  auto at = last_in_group == spaces.rend() ? spaces.end() : last_in_group.base();
  for (const auto* space : fresh) {
    at = std::next(spaces.insert(
        at, {group, space->id, space->name, space->icon,
             loaded ? aux_theme::SpaceColor(loaded, space->id) : std::nullopt}));
  }
  Write(spaces, origin);
}

void SyncSpaceDirectoryColors(Profile& profile) {
  if (profile.IsOffTheRecord()) return;
  const std::string group = GroupOf(profile.GetPath());
  auto spaces = ReadAll();
  bool touched = false;
  for (auto& space : spaces) {
    if (space.group != group) continue;
    space.color = aux_theme::SpaceColor(&profile, space.id);
    touched = true;
  }
  if (touched) Write(spaces, Origin::kRemote, /*notify_sync=*/false);
}

void AcknowledgeRemoteDirectorySpace(const std::string& id) {
  auto pending = g_browser_process->local_state()->GetList("aux.organization_sync.pending_spaces").Clone();
  pending.EraseIf([&](const base::Value& value) { return value.is_string() && value.GetString() == id; });
  g_browser_process->local_state()->SetList("aux.organization_sync.pending_spaces", std::move(pending));
}
void UpsertRemoteDirectorySpace(DirectorySpace space, const std::string* after) {
  auto pending = g_browser_process->local_state()->GetList("aux.organization_sync.pending_spaces").Clone();
  if (std::ranges::none_of(pending, [&](const base::Value& value) { return value.is_string() && value.GetString() == space.id; })) pending.Append(space.id);
  g_browser_process->local_state()->SetList("aux.organization_sync.pending_spaces", std::move(pending));
  auto spaces = ReadAll();
  if (!space.color) {
    if (const auto existing = std::ranges::find(spaces, space.id, &DirectorySpace::id);
        existing != spaces.end()) {
      space.color = existing->color;
    }
  }
  std::erase_if(spaces, [&](const DirectorySpace& row) { return row.id == space.id; });
  auto at = spaces.begin();
  if (after) {
    at = std::ranges::find(spaces, *after, &DirectorySpace::id);
    if (at != spaces.end()) ++at;
  }
  spaces.insert(at, std::move(space));
  Write(spaces, Origin::kRemote);
}

void MoveDirectorySpace(const std::string& group, const std::string& id, size_t index, Origin origin) {
  auto spaces = ReadAll();
  const auto found = std::ranges::find_if(spaces, [&](const DirectorySpace& space) {
    return space.group == group && space.id == id;
  });
  if (found == spaces.end()) return;
  const DirectorySpace moved = *found;
  spaces.erase(found);
  spaces.insert(spaces.begin() + std::min(index, spaces.size()), moved);
  Write(spaces, origin);
}

base::CallbackListSubscription ObserveSpaceDirectory(base::RepeatingClosure callback) {
  return Observers().Add(std::move(callback));
}

base::CallbackListSubscription ObserveSpaceDirectoryChanges(base::RepeatingCallback<void(Origin)> callback) {
  return ChangeObservers().Add(std::move(callback));
}

std::string GroupOf(const base::FilePath& profile_path) {
  return profile_path.BaseName().AsUTF8Unsafe();
}

bool IsIsolatedGroup(const std::string& group) {
  return group != kDefaultGroup;
}

base::FilePath GroupPath(const std::string& group) {
  auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  return manager ? manager->user_data_dir().AppendASCII(group) : base::FilePath();
}

std::vector<DirectorySpace> GroupPeers(
    const std::vector<DirectorySpace>& directory,
    const DirectorySpace& space) {
  std::vector<DirectorySpace> peers;
  for (const auto& candidate : directory) {
    if (candidate.group == space.group && candidate.id != space.id)
      peers.push_back(candidate);
  }
  return peers;
}

std::u16string SpaceSignInTooltip(const std::vector<DirectorySpace>& directory,
                                  const DirectorySpace& space) {
  const std::u16string name = base::UTF8ToUTF16(space.name);
  if (directory.size() <= 1) return name;
  const auto peers = GroupPeers(directory, space);
  if (peers.empty()) {
    return l10n_util::GetStringFUTF16(IDS_AUX_SPACE_ISOLATED_TOOLTIP, name);
  }
  const std::u16string first_peer = base::UTF8ToUTF16(peers.front().name);
  if (peers.size() == 1) {
    return l10n_util::GetStringFUTF16(IDS_AUX_SPACE_SHARED_TOOLTIP, name,
                                      first_peer);
  }
  return l10n_util::GetStringFUTF16(
      IDS_AUX_SPACE_SHARED_MORE_TOOLTIP, name, first_peer,
      base::NumberToString16(peers.size() - 1));
}

}  // namespace aux::organization
