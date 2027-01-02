// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_organization_sync_api.h"
#include <algorithm>
#include <deque>
#include <limits>
#include "chrome/browser/aux/organization/organization_sync_inbox.h"
#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/logging.h"
#include "base/time/time.h"
#include "base/json/json_reader.h"
#include "base/task/thread_pool.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include <map>
#include <set>
#include <utility>
#include <vector>
#include "base/json/json_writer.h"
#include "base/auto_reset.h"
#include "base/hash/sha1.h"
#include "base/memory/ref_counted.h"
#include "base/strings/string_number_conversions.h"
#include "components/bookmarks/common/bookmark_metrics.h"
#include "url/gurl.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/scoped_observation.h"
#include "base/timer/timer.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "components/bookmarks/browser/bookmark_model_observer.h"
#include "components/prefs/pref_change_registrar.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"
#include "base/no_destructor.h"
#include "base/strings/utf_string_conversions.h"
#include "base/uuid.h"
#include "chrome/browser/aux/AuxBrowserPrivateRoots.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/aux/organization/organization_codec.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_avatar_icon_util.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "chrome/browser/ui/aux_keyboard_shortcuts.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/prefs/pref_service.h"
namespace {
namespace org = aux::organization;
constexpr char kGroups[] = "aux.organization_sync.groups";
constexpr char kOverrides[] = "aux.browser.keyboard_shortcuts";
constexpr char kAlways[] = "aux.browser.keyboard_shortcuts_always_for_aux";

bool Admitted(Profile* profile) {
  if (!profile || !profile->IsRegularProfile() || profile->IsOffTheRecord() ||
      aux::IsProfileCookieRestorePending(profile)) return false;
  const auto state = aux::peer::InspectNativeBrowserShutdown();
  auto roots = aux::peer::CaptureActualChromiumBrowserRoots();
  return !state.wrong_process && !state.admission_closed && !state.sequence_uncertain &&
      state.admitted_generation != 0 && roots && roots->Revalidate();
}

// Browser-wide sync has one installation owner. Legacy profiles bound to another cloud
// user must be reconciled explicitly before any of their browser data can be exported.
bool InstallationAuthority(Profile* caller) {
  if (!Admitted(caller)) return false;
  auto* manager = g_browser_process->profile_manager();
  auto* primary = manager->GetProfileByPath(org::GroupPath(org::kDefaultGroup));
  if (!Admitted(primary)) return false;
  const auto& user = primary->GetPrefs()->GetString("aux.account_user_id");
  if (caller->GetPrefs()->GetString("aux.account_user_id") != user) return false;
  if (caller->GetPrefs()->GetInteger("aux.account_id") != primary->GetPrefs()->GetInteger("aux.account_id")) return false;
  for (auto* profile : manager->GetLoadedProfiles()) {
    if (!profile->IsRegularProfile() || profile->IsOffTheRecord()) continue;
    const auto& bound_user = profile->GetPrefs()->GetString("aux.account_user_id");
    if (!bound_user.empty() && bound_user != user) return false;
  }
  return true;
}

void NoteChange(org::Origin origin);
std::string AccountBinding(Profile* profile);
void PruneObjectEdits(const base::DictValue& inbox);
struct InboxState {
  std::optional<base::DictValue> value;
  bool started = false;
  bool loaded = false;
  bool writing = false;
  bool busy = false;
  bool drain_requested = false;
  std::deque<base::OnceClosure> waiters;
  scoped_refptr<base::SequencedTaskRunner> runner = base::ThreadPool::CreateSequencedTaskRunner(
      {base::MayBlock(), base::TaskPriority::USER_VISIBLE, base::TaskShutdownBehavior::BLOCK_SHUTDOWN});
};
InboxState& Inbox() { static base::NoDestructor<InboxState> state; return *state; }
// One operation owns the read, model callbacks and durable replacement.
// A sequenced disk runner alone cannot keep two writers from cloning the
// same inbox. Never resume a second caller inside the first one's callback.
void NotifyInboxWaiters() {
  auto& state = Inbox();
  if (!state.loaded || state.busy || state.writing || state.waiters.empty()) return;
  state.busy = true;
  auto next = std::move(state.waiters.front());
  state.waiters.pop_front();
  std::move(next).Run();
}
void FinishInboxWork() {
  auto& state = Inbox();
  state.busy = false;
  if (!state.waiters.empty())
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&NotifyInboxWaiters));
}
base::FilePath InboxPath() {
  return g_browser_process->profile_manager()->user_data_dir().AppendASCII("Aux Organization Sync Inbox.json");
}
// The loaded inbox, in place: null while it loads or a write is under way.
// Never held across a task; ReadInbox() is the copy to edit and write back.
const base::DictValue* PeekInbox() {
  auto& state = Inbox();
  if (!state.started) {
    state.started = true;
    state.runner->PostTaskAndReplyWithResult(FROM_HERE, base::BindOnce([](base::FilePath path) -> std::optional<base::DictValue> {
      if (auto inbox = org::ReadOrganizationSyncInbox(path)) return inbox;
      // An unreadable inbox would hold every group's sync for the session.
      // Keep its bytes aside, say so, and start empty: remote operations come
      // again from the account, and a staged move stays where it was (NC-21).
      const auto aside = path.InsertBeforeExtensionASCII(
          ".corrupt-" + base::NumberToString(base::Time::Now().InMillisecondsSinceUnixEpoch()));
      if (!base::Move(path, aside)) {
        LOG(ERROR) << "Aux organization sync inbox is unreadable and could not be set aside";
        return std::nullopt;
      }
      LOG(ERROR) << "Aux organization sync inbox was unreadable; kept as "
                 << aside.BaseName() << " and started empty";
      return base::DictValue().Set("version", 1).Set("groups", base::DictValue());
    }, InboxPath()), base::BindOnce([](std::optional<base::DictValue> loaded) {
      Inbox().value = std::move(loaded);
      Inbox().loaded = true;
      if (Inbox().value) {
        for (const auto [group, value] : *Inbox().value->FindDict("groups")) {
          const auto* row = value.GetIfDict();
          auto* primary = g_browser_process->profile_manager()->GetProfileByPath(org::GroupPath(org::kDefaultGroup));
          if (!primary || !row || !row->FindString("binding") || *row->FindString("binding") != AccountBinding(primary)) continue;
          const auto* ops = row ? row->FindList("ops") : nullptr;
          if (!ops) continue;
          for (const auto& pending : *ops) {
            const auto* op = pending.GetDict().FindDict("op");
            if (!op || !op->FindString("op") || *op->FindString("op") != "upsertSpace") continue;
            const auto* id = op->FindString("spaceId"), *name = op->FindString("name"), *icon = op->FindString("icon");
            if (id && name && icon) org::UpsertRemoteDirectorySpace({group, *id, *name, *icon}, op->FindString("afterSpaceId"));
          }
        }
      }
      NoteChange(org::Origin::kRemote);
      NotifyInboxWaiters();
    }));
  }
  if (!state.value || state.writing) return nullptr;
  return &*state.value;
}
void EnqueueInboxWork(base::OnceClosure work) {
  PeekInbox();
  Inbox().waiters.push_back(std::move(work));
  NotifyInboxWaiters();
}
std::optional<base::DictValue> ReadInbox() {
  const auto* inbox = PeekInbox();
  return inbox ? std::make_optional(inbox->Clone()) : std::nullopt;
}
void WriteInbox(base::DictValue inbox, base::OnceCallback<void(bool)> done) {
  auto& state = Inbox();
  if (state.writing) { std::move(done).Run(false); return; }
  state.writing = true;
  state.runner->PostTaskAndReplyWithResult(FROM_HERE, base::BindOnce(
      &org::WriteOrganizationSyncInbox, InboxPath(), inbox.Clone()),
      base::BindOnce([](base::DictValue inbox, base::OnceCallback<void(bool)> done, bool saved) {
    Inbox().writing = false;
    if (saved) {
      PruneObjectEdits(inbox);
      Inbox().value = std::move(inbox);
    }
    std::move(done).Run(saved);
    NotifyInboxWaiters();
  }, std::move(inbox), std::move(done)));
}
std::string AccountBinding(Profile* profile) {
  return profile->GetPrefs()->GetString("aux.account_user_id") + ":" +
      base::NumberToString(profile->GetPrefs()->GetInteger("aux.account_id"));
}
bool InboxPending(std::string_view group) {
  // Asked several times per group on every export: no copy of the inbox.
  const auto* inbox = PeekInbox();
  if (!inbox) return true;
  const auto* row = inbox->FindDict("groups")->FindDict(group);
  const auto* ops = row ? row->FindList("ops") : nullptr;
  return ops && !ops->empty();
}
// A profile provisioned for a Space may still contain its blank seed.
// That affects export and first-Space setup, not transfer source discovery.
bool FreshGroup(std::string_view group) {
  const auto* inbox = PeekInbox();
  const auto* row = inbox ? inbox->FindDict("groups")->FindDict(group) : nullptr;
  return row && row->FindBool("fresh") == true;
}
std::map<std::string, uint64_t>& LocalEdits() { static base::NoDestructor<std::map<std::string, uint64_t>> value; return *value; }
std::map<std::string, uint64_t>& ObjectEdits() { static base::NoDestructor<std::map<std::string, uint64_t>> value; return *value; }
const std::string& InboxSession() { static base::NoDestructor<std::string> value(base::Uuid::GenerateRandomV4().AsLowercaseString()); return *value; }
// Reads never add an entry.
uint64_t ObjectEdit(const std::string& key) {
  const auto found = ObjectEdits().find(key);
  return found == ObjectEdits().end() ? 0 : found->second;
}
// A local edit matters only to a queued remote op older than it. Ops another
// session queued compare against 0, so their group keeps every entry; in any
// other group, entries no newer than its oldest op go (NC-22).
void PruneObjectEdits(const base::DictValue& inbox) {
  std::map<std::string, double> floor;
  if (const auto* groups = inbox.FindDict("groups")) {
    for (const auto [group, value] : *groups) {
      const auto* ops = value.is_dict() ? value.GetDict().FindList("ops") : nullptr;
      if (!ops) continue;
      for (const auto& pending : *ops) {
        const auto& op = pending.GetDict();
        const double baseline = op.FindString("session") && *op.FindString("session") == InboxSession()
            ? op.FindDouble("localGeneration").value_or(0) : 0;
        auto [entry, added] = floor.emplace(group, baseline);
        if (!added) entry->second = std::min(entry->second, baseline);
      }
    }
  }
  std::erase_if(ObjectEdits(), [&](const auto& item) {
    const auto group = floor.find(item.first.substr(0, item.first.find(':')));
    return group == floor.end() || static_cast<double>(item.second) <= group->second;
  });
}
void DrainInboxes();

std::set<std::string> LiveIds(Profile* profile, const org::Snapshot& snapshot) {
  std::set<std::string> ids;
  for (auto* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetProfile() != profile) continue;
    const auto* window = aux::AuxOrganizationWindowController::FromBrowser(browser);
    if (!window) continue;
    for (const auto& [id, entry] : snapshot.entries)
      if (entry.kind == org::EntryKind::kTab && window->LiveTabForLogicalId(id)) ids.insert(id);
  }
  return ids;
}

void ExportBookmarkChildren(const bookmarks::BookmarkNode* parent, const std::string& root,
                            const std::string& parent_id, base::ListValue& rows) {
  std::string after;
  for (const auto& child : parent->children()) {
    if (aux::IsSpaceBookmarkFolder(*child)) continue;
    const auto id = child->uuid().AsLowercaseString();
    base::DictValue row;
    row.Set("uuid", id);
    row.Set("kind", child->is_folder() ? "folder" : "url");
    row.Set("root", root);
    row.Set("parentId", parent_id.empty() ? base::Value() : base::Value(parent_id));
    row.Set("afterId", after.empty() ? base::Value() : base::Value(after));
    row.Set("title", base::UTF16ToUTF8(child->GetTitle()));
    if (child->is_url()) row.Set("url", child->url().spec());
    rows.Append(std::move(row));
    if (child->is_folder()) ExportBookmarkChildren(child.get(), root, id, rows);
    after = id;
  }
}

bool OrganizationReadyForSync(const org::OrganizationProfileService* owner) {
  return owner && owner->model() && !owner->loading() &&
         !owner->model()->snapshot().bookmark_folder_move;
}

base::DictValue ExportOrganization() {
  auto* manager = g_browser_process->profile_manager();
  auto* local = g_browser_process->local_state();
  auto mappings = local->GetDict(kGroups).Clone();
  const auto directory = org::ReadSpaceDirectory();
  std::map<std::string, std::string> keys;
  keys[org::kDefaultGroup] = "default";
  for (const auto& space : directory) {
    if (keys.contains(space.group)) continue;
    std::string key;
    for (const auto [candidate, value] : mappings)
      if (value.is_string() && value.GetString() == space.group && org::IsCanonicalId(candidate)) key = candidate;
    if (key.empty()) {
      key = base::Uuid::GenerateRandomV4().AsLowercaseString();
      mappings.Set(key, space.group);
    }
    keys[space.group] = key;
  }
  if (mappings != local->GetDict(kGroups)) local->SetDict(kGroups, std::move(mappings));
  for (const auto [key, value] : local->GetDict(kGroups))
    if (value.is_string() && org::IsCanonicalId(key)) keys[value.GetString()] = key;
  base::ListValue groups, spaces;
  std::map<std::string, Profile*> profiles;
  for (auto* profile : manager->GetLoadedProfiles())
    if (Admitted(profile)) profiles[org::GroupOf(profile->GetPath())] = profile;
  for (const auto& [group, key] : keys) {
    auto* profile = profiles.contains(group) ? profiles.at(group) : nullptr;
    auto* owner = profile ? org::OrganizationProfileServiceFactory::GetForProfile(profile) : nullptr;
    auto* bookmarks = profile ? BookmarkModelFactory::GetForBrowserContext(profile) : nullptr;
    const bool loaded = !InboxPending(group) && !FreshGroup(group) && OrganizationReadyForSync(owner) && bookmarks && bookmarks->loaded();
    auto row = base::DictValue().Set("groupKey", key).Set("isolated", key != "default").Set("contentLoaded", loaded);
    // This group's records were started again after its file was set aside:
    // sync restores into it instead of reading its emptiness as deletions.
    if (loaded && !owner->model()->snapshot().reset_id.empty())
      row.Set("resetId", owner->model()->snapshot().reset_id);
    groups.Append(std::move(row));
  }
  std::map<Profile*, std::set<std::string>> live;
  for (const auto& [group, profile] : profiles) {
    auto* owner = org::OrganizationProfileServiceFactory::GetForProfileIfExists(profile);
    if (owner && owner->model()) live[profile] = LiveIds(profile, owner->model()->snapshot());
  }
  std::string after;
  for (const auto& space : directory) {
    base::DictValue row;
    row.Set("spaceId", space.id); row.Set("groupKey", keys.at(space.group));
    row.Set("name", space.name); row.Set("icon", space.icon);
    row.Set("afterSpaceId", after.empty() ? base::Value() : base::Value(after));
    after = space.id;
    auto* profile = profiles.contains(space.group) ? profiles.at(space.group) : nullptr;
    auto* owner = profile ? org::OrganizationProfileServiceFactory::GetForProfile(profile) : nullptr;
    auto* bookmarks = profile ? BookmarkModelFactory::GetForBrowserContext(profile) : nullptr;
    if (!InboxPending(space.group) && !FreshGroup(space.group) && OrganizationReadyForSync(owner) && bookmarks && bookmarks->loaded()) {
      const auto& snapshot = owner->model()->snapshot();
      row.Set("entries", org::ExportSyncedEntries(snapshot, space.id, live[profile]));
      // Archived folders never sync, but Undo can bring them back: a live
      // folder in one waits for that instead of ending (live-folders.md 3.2).
      base::ListValue archived_folders;
      const std::string pins = org::PinScope(space.id);
      for (const auto& [id, entry] : snapshot.entries) {
        if (entry.archived && entry.kind == org::EntryKind::kFolder &&
            (entry.space_id == space.id || entry.space_id == pins))
          archived_folders.Append(id);
      }
      row.Set("archivedFolders", std::move(archived_folders));
      auto tokens = aux_theme::GetTokens(profile, space.id);
      const auto* mode = tokens.FindString("scheme");
      row.Set("mode", mode ? *mode : "system"); tokens.Remove("scheme");
      row.Set("theme", aux_theme::HasSpaceTheme(profile, space.id) ? base::Value(std::move(tokens)) : base::Value());
      const bool home = aux::SpaceBookmarksHome(*profile) == space.id;
      row.Set("bookmarkHome", home);
      base::ListValue nodes;
      if (home) {
        ExportBookmarkChildren(bookmarks->bookmark_bar_node(), "bar", "", nodes);
        ExportBookmarkChildren(bookmarks->other_node(), "other", "", nodes);
        ExportBookmarkChildren(bookmarks->mobile_node(), "mobile", "", nodes);
      } else if (const auto* folder = aux::FindSpaceBookmarkFolder(*bookmarks, space.id)) {
        ExportBookmarkChildren(folder, "space", "", nodes);
      }
      row.Set("bookmarks", std::move(nodes));
    }
    spaces.Append(std::move(row));
  }
  auto* default_profile = profiles.contains(org::kDefaultGroup) ? profiles.at(org::kDefaultGroup) : nullptr;
  base::DictValue shortcuts;
  shortcuts.Set("overrides", base::DictValue());
  shortcuts.Set("alwaysForAux", base::ListValue());
  base::ListValue theme_presets;
  if (default_profile) {
    shortcuts.Set("overrides", default_profile->GetPrefs()->GetDict(kOverrides).Clone());
    base::ListValue always;
    for (const auto& value : default_profile->GetPrefs()->GetList(kAlways))
      if (value.is_int()) always.Append(base::NumberToString(value.GetInt()));
    shortcuts.Set("alwaysForAux", std::move(always));
    for (auto& preset : aux_theme::GetSavedPresets(default_profile)) {
      theme_presets.Append(base::DictValue()
                               .Set("id", std::move(preset.id))
                               .Set("name", std::move(preset.name))
                               .Set("tokens", std::move(preset.tokens)));
    }
  }
  int pending_operations = 0;
  if (auto inbox = ReadInbox()) {
    const auto binding = default_profile ? AccountBinding(default_profile) : std::string();
    for (const auto [group, value] : *inbox->FindDict("groups")) {
      const auto& row = value.GetDict();
      if (row.FindString("binding") && *row.FindString("binding") == binding)
        pending_operations += static_cast<int>(row.FindList("ops")->size());
    }
  } else {
    pending_operations = 1;
  }
  return base::DictValue().Set("groups", std::move(groups)).Set("spaces", std::move(spaces))
      .Set("pendingOperations", pending_operations)
      .Set("windowStyle", aux_theme::WindowStyleName(aux_theme::GetWindowStyle()))
      .Set("popupShortcut", local->GetString("aux.popup.shortcut")).Set("shortcuts", std::move(shortcuts))
      .Set("themePresets", std::move(theme_presets));
}

struct ExportState {
  double revision = 0;
  uint64_t local_generation = 0;
  std::string fingerprint;
  base::ListValue previous_spaces;
  base::DictValue deleted;
};
ExportState& State() { static base::NoDestructor<ExportState> state; return *state; }
void EnsureWatchers();

// The authoritative export revision. Building and fingerprinting this is correct
// here because the caller actually needs the export (or is applying remote ops
// against it); the frequent watcher notification must not do this merely to
// learn whether something changed.
base::DictValue CurrentExport() {
  EnsureWatchers();
  DrainInboxes();
  auto result = ExportOrganization();
  auto& state = State();
  const auto fingerprint = base::WriteJson(result).value_or("");
  if (fingerprint != state.fingerprint) {
    ++state.revision;
    state.fingerprint = fingerprint;
    std::set<std::string> ids;
    const auto& spaces = *result.FindList("spaces");
    for (const auto& space : spaces) ids.insert(*space.GetDict().FindString("spaceId"));
    for (size_t i = 0; i < state.previous_spaces.size(); ++i) {
      const auto id = *state.previous_spaces[i].GetDict().FindString("spaceId");
      if (ids.contains(id)) { state.deleted.Remove(id); continue; }
      base::Value successor;
      for (size_t j = i + 1; j < state.previous_spaces.size(); ++j) {
        const auto* next = state.previous_spaces[j].GetDict().FindString("spaceId");
        if (ids.contains(*next)) { successor = base::Value(*next); break; }
      }
      if (successor.is_none() && !spaces.empty()) successor = base::Value(*spaces.back().GetDict().FindString("spaceId"));
      state.deleted.Set(id, std::move(successor));
    }
    state.previous_spaces = spaces.Clone();
  }
  base::ListValue deleted;
  for (const auto [id, successor] : state.deleted)
    deleted.Append(base::DictValue().Set("spaceId", id).Set("successorSpaceId", successor.Clone()));
  result.Set("deletedSpaces", std::move(deleted));
  result.Set("exportRevision", state.revision);
  return result;
}

bool remote_pref_write = false;
void NoteChange(org::Origin origin);

class ProfileWatch final : public ProfileObserver, public bookmarks::BookmarkModelObserver {
 public:
  explicit ProfileWatch(Profile* profile) : profile_(profile->GetWeakPtr()) {
    profile_observation_.Observe(profile);
    prefs_.Init(profile->GetPrefs());
    for (const auto* pref : {aux_theme::kSpaceThemesPref, aux_theme::kThemePresetsPref, kOverrides, kAlways, "aux.bookmarks_home_space"})
      if (profile->GetPrefs()->FindPreference(pref)) prefs_.Add(pref, base::BindRepeating(&ProfileWatch::PrefChanged, base::Unretained(this)));
    if (auto* model = BookmarkModelFactory::GetForBrowserContext(profile)) bookmarks_.Observe(model);
    if (auto* owner = org::OrganizationProfileServiceFactory::GetForProfile(profile)) {
      ready_ = owner->ObserveReady(base::BindRepeating(&ProfileWatch::Ready, base::Unretained(this)));
      Ready();
    }
  }
  bool alive() const { return !!profile_; }
  void OnProfileWillBeDestroyed(Profile*) override {
    prefs_.RemoveAll(); model_ = {}; ready_ = {}; bookmarks_.Reset(); profile_observation_.Reset(); profile_.reset();
  }
  void BookmarkModelLoaded(bool) override { DrainInboxes(); NoteChange(org::Origin::kRemote); }
  void BookmarkModelBeingDeleted() override { bookmarks_.Reset(); }
  void BookmarkNodeMoved(const bookmarks::BookmarkNode*, size_t, const bookmarks::BookmarkNode* parent, size_t index) override { BookmarkChanged(parent->children()[index].get()); }
  void BookmarkNodeAdded(const bookmarks::BookmarkNode* parent, size_t index, bool) override { BookmarkChanged(parent->children()[index].get()); }
  void BookmarkNodeRemoved(const bookmarks::BookmarkNode*, size_t, const bookmarks::BookmarkNode* node, const std::set<GURL>&, const base::Location&) override { BookmarkChanged(node); }
  void BookmarkNodeChanged(const bookmarks::BookmarkNode* node) override { BookmarkChanged(node); }
  void BookmarkMetaInfoChanged(const bookmarks::BookmarkNode*) override { PrefChanged(); }
  void BookmarkNodeFaviconChanged(const bookmarks::BookmarkNode*) override {}
  void BookmarkNodeChildrenReordered(const bookmarks::BookmarkNode*) override { PrefChanged(); }
  void BookmarkAllUserNodesRemoved(const std::set<GURL>&, const base::Location&) override { PrefChanged(); }
 private:
  void BookmarkChanged(const bookmarks::BookmarkNode* node) {
    if (!remote_pref_write && profile_) {
      const auto group = org::GroupOf(profile_->GetPath());
      ObjectEdits()[group + ":uuid:" + node->uuid().AsLowercaseString()] = ++LocalEdits()[group];
      for (const auto& child : node->children()) BookmarkChanged(child.get());
    }
    PrefChanged();
  }
  void PrefChanged() {
    if (!remote_pref_write && profile_) {
      const auto group = org::GroupOf(profile_->GetPath());
      const auto generation = ++LocalEdits()[group];
      ObjectEdits()[group + ":setShortcuts"] = generation;
      auto* owner = org::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_.get());
      if (owner && owner->model()) for (const auto& [id, space] : owner->model()->snapshot().spaces)
        ObjectEdits()[group + ":spaceId:" + id] = generation;
    }
    NoteChange(remote_pref_write ? org::Origin::kRemote : org::Origin::kLocal);
  }
  void Ready() {
    if (!profile_) return;
    auto* owner = org::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_.get());
    if (!owner || !owner->model()) return;
    model_ = owner->model()->Observe(base::BindRepeating([](std::string group, const org::Delta& delta) {
      if (delta.activity_only) return;
      if (delta.origin == org::Origin::kLocal) {
        const auto generation = ++LocalEdits()[group];
        for (const auto& id : delta.changed_entries) ObjectEdits()[group + ":entryId:" + id] = generation;
        for (const auto& id : delta.changed_spaces) ObjectEdits()[group + ":spaceId:" + id] = generation;
      }
      NoteChange(delta.origin);
    }, org::GroupOf(profile_->GetPath())));
    DrainInboxes();
    NoteChange(org::Origin::kRemote);
  }
  base::WeakPtr<Profile> profile_;
  PrefChangeRegistrar prefs_;
  base::CallbackListSubscription ready_, model_;
  base::ScopedObservation<Profile, ProfileObserver> profile_observation_{this};
  base::ScopedObservation<bookmarks::BookmarkModel, bookmarks::BookmarkModelObserver> bookmarks_{this};
};

struct Watchers {
  std::map<Profile*, std::unique_ptr<ProfileWatch>> profiles;
  PrefChangeRegistrar local;
  base::CallbackListSubscription directory;
  base::OneShotTimer event_timer;
  bool pending_local = false;
};
Watchers& Watches() { static base::NoDestructor<Watchers> watchers; return *watchers; }
void EnsureWatchers() {
  auto& watches = Watches();
  if (!watches.directory) {
    watches.local.Init(g_browser_process->local_state());
    for (const auto* pref : {aux_theme::kWindowStylePref, "aux.popup.shortcut"})
      watches.local.Add(pref, base::BindRepeating([] { NoteChange(remote_pref_write ? org::Origin::kRemote : org::Origin::kLocal); }));
    watches.directory = org::ObserveSpaceDirectoryChanges(base::BindRepeating(&NoteChange));
  }
  std::erase_if(watches.profiles, [](const auto& entry) { return !entry.second->alive(); });
  for (auto* profile : g_browser_process->profile_manager()->GetLoadedProfiles()) {
    if (Admitted(profile) && !watches.profiles.contains(profile))
      watches.profiles.emplace(profile, std::make_unique<ProfileWatch>(profile));
  }
}
void NoteChange(org::Origin origin) {
  auto& watches = Watches();
  if (origin == org::Origin::kLocal) { ++State().local_generation; watches.pending_local = true; }
  if (watches.event_timer.IsRunning()) return;
  watches.event_timer.Start(FROM_HERE, base::Milliseconds(500), base::BindOnce([] {
    if (!g_browser_process || !g_browser_process->profile_manager() || !g_browser_process->local_state()) return;
    const auto shutdown = aux::peer::InspectNativeBrowserShutdown();
    if (shutdown.admission_closed || shutdown.sequence_uncertain) return;
    auto& watches = Watches();
    const bool local = std::exchange(watches.pending_local, false);
    DrainInboxes();
    base::DictValue payload;
    // The event is a trigger, not an export. Its revision is the last authoritative
    // one; the sync engine reads the authoritative export after being triggered.
    payload.Set("exportRevision", State().revision);
    payload.Set("spaceIds", base::ListValue()); payload.Set("accountWide", true);
    payload.Set("origin", local ? "local" : "remote");
    for (auto* profile : g_browser_process->profile_manager()->GetLoadedProfiles()) {
      if (!Admitted(profile)) continue;
      auto* router = extensions::EventRouter::Get(profile);
      if (!router) continue;
      base::ListValue args; args.Append(payload.Clone());
      router->DispatchEventToExtension(aux::kAgentExtensionId, std::make_unique<extensions::Event>(
          extensions::events::AUXBROWSERPREFERENCES_ONORGANIZATIONSYNCCHANGED,
          "auxBrowserPreferences.onOrganizationSyncChanged",
          base::MakeRefCounted<extensions::EventArgs>(std::move(args)), profile));
    }
  }));
}

Profile* ProfileForGroup(std::string_view key) {
  std::string group = org::kDefaultGroup;
  if (key != "default") {
    const auto* mapped = g_browser_process->local_state()->GetDict(kGroups).FindString(key);
    if (!mapped) return nullptr;
    group = *mapped;
  }
  auto* profile = g_browser_process->profile_manager()->GetProfileByPath(org::GroupPath(group));
  return Admitted(profile) ? profile : nullptr;
}
Profile* ProfileForSpace(std::string_view id) {
  for (const auto& space : org::ReadSpaceDirectory()) {
    if (space.id != id) continue;
    auto* profile = g_browser_process->profile_manager()->GetProfileByPath(org::GroupPath(space.group));
    return Admitted(profile) ? profile : nullptr;
  }
  return nullptr;
}
std::string OperationUuid(const std::string& request, size_t index) {
  auto hex = base::HexEncodeLower(base::SHA1HashString(request + ":" + std::to_string(index)).substr(0, 16));
  hex[12] = '4'; hex[16] = '8';
  return hex.substr(0, 8) + "-" + hex.substr(8, 4) + "-" + hex.substr(12, 4) + "-" + hex.substr(16, 4) + "-" + hex.substr(20);
}


using BookmarkNode = bookmarks::BookmarkNode;
using BookmarkModel = bookmarks::BookmarkModel;
constexpr auto kBookmarkSyncSource = bookmarks::metrics::BookmarkEditSource::kOther;
const BookmarkNode* LocalBookmark(BookmarkModel* model, const std::string& id) {
  const auto uuid = base::Uuid::ParseLowercase(id);
  return uuid.is_valid() ? model->GetNodeByUuid(uuid, BookmarkModel::NodeTypeForUuidLookup::kLocalOrSyncableNodes) : nullptr;
}
std::string ApplyBookmarkOp(Profile* profile, const base::DictValue& op) {
  auto* model = BookmarkModelFactory::GetForBrowserContext(profile);
  if (!model || !model->loaded()) return "BOOKMARKS_NOT_LOADED";
  const auto weak = profile->GetWeakPtr();
  const auto epoch = aux::GetProfileCookieBindingEpoch(profile);
  const auto valid = [&] { return weak && Admitted(weak.get()) && aux::GetProfileCookieBindingEpoch(weak.get()) == epoch &&
      BookmarkModelFactory::GetForBrowserContext(weak.get()) == model; };
  const auto type = *op.FindString("op");
  const auto* id = op.FindString("uuid");
  const auto* node = id ? LocalBookmark(model, *id) : nullptr;
  if (node && !node->HasAncestor(model->bookmark_bar_node()) && !node->HasAncestor(model->other_node()) && !node->HasAncestor(model->mobile_node()))
    return "BOOKMARK_NOT_LOCAL";
  if (type == "removeBookmark") {
    if (!node) return "";
    if (node->is_permanent_node() || aux::IsSpaceBookmarkFolder(*node) || !node->children().empty()) return "BOOKMARK_NOT_EMPTY";
    model->Remove(node, kBookmarkSyncSource, FROM_HERE);
    return valid() ? "" : "ACCOUNT_CHANGED";
  }
  const auto* space = op.FindString("spaceId");
  if (!space || !org::IsCanonicalId(*space)) return "INVALID_SPACE";
  if (type == "setBookmarkHome") {
    const auto old = aux::SpaceBookmarksHome(*profile);
    if (old == *space) return "";
    if (profile->GetPrefs()->IsManagedPreference("aux.bookmarks_home_space")) return "BOOKMARKS_MANAGED";
    const auto* old_folder = aux::EnsureSpaceBookmarkFolder(*model, old, u"Bookmarks");
    if (!valid() || !old_folder) return "ACCOUNT_CHANGED";
    for (const auto* root : {model->bookmark_bar_node(), model->other_node(), model->mobile_node()}) {
      std::vector<const BookmarkNode*> move;
      for (const auto& child : root->children()) if (!aux::IsSpaceBookmarkFolder(*child)) move.push_back(child.get());
      for (const auto* child : move) {
        model->Move(child, old_folder, old_folder->children().size());
        if (!valid()) return "ACCOUNT_CHANGED";
      }
    }
    if (const auto* folder = aux::FindSpaceBookmarkFolder(*model, *space)) {
      while (!folder->children().empty()) {
        model->Move(folder->children().front().get(), model->bookmark_bar_node(), model->bookmark_bar_node()->children().size());
        if (!valid()) return "ACCOUNT_CHANGED";
      }
      model->Remove(folder, kBookmarkSyncSource, FROM_HERE);
      if (!valid()) return "ACCOUNT_CHANGED";
    }
    profile->GetPrefs()->SetString("aux.bookmarks_home_space", *space);
    return valid() ? "" : "ACCOUNT_CHANGED";
  }
  const auto* root_name = op.FindString("root"), *kind = op.FindString("kind"), *title = op.FindString("title");
  if (!id || !org::IsCanonicalId(*id) || !root_name || !kind || !title || title->size() > 4096 || (*kind != "url" && *kind != "folder")) return "INVALID_BOOKMARK";
  const auto* url_text = op.FindString("url");
  const GURL url(url_text ? *url_text : "");
  if (*kind == "url" && (!url_text || url_text->size() > 32768 || !url.is_valid())) return "INVALID_BOOKMARK_URL";
  if (node && (node->is_permanent_node() || aux::IsSpaceBookmarkFolder(*node) || node->is_folder() != (*kind == "folder"))) return "BOOKMARK_ID_CONFLICT";
  const BookmarkNode* root = nullptr;
  if (*root_name == "space") {
    root = aux::EnsureSpaceBookmarkFolder(*model, *space, u"Bookmarks");
    if (!valid()) return "ACCOUNT_CHANGED";
  } else {
    if (aux::SpaceBookmarksHome(*profile) != *space) return "BOOKMARK_HOME_MISMATCH";
    if (*root_name == "bar") root = model->bookmark_bar_node();
    else if (*root_name == "other") root = model->other_node();
    else if (*root_name == "mobile") root = model->mobile_node();
  }
  if (!root) return "INVALID_BOOKMARK_ROOT";
  const auto* parent_id = op.FindString("parentId");
  const auto* parent = parent_id ? LocalBookmark(model, *parent_id) : root;
  if (!parent || !parent->is_folder() || (parent != root && !parent->HasAncestor(root)) || parent == node || (node && parent->HasAncestor(node))) return "INVALID_BOOKMARK_PARENT";
  size_t at = 0;
  if (const auto* after = op.FindString("afterId")) {
    const auto* sibling = LocalBookmark(model, *after);
    if (!sibling || sibling == node || sibling->parent() != parent) return "MISSING_PREDECESSOR";
    auto prior = std::ranges::find(parent->children(), sibling, [](const auto& child) { return child.get(); });
    at = std::distance(parent->children().begin(), prior) + 1;
  }
  if (!node) {
    const auto uuid = base::Uuid::ParseLowercase(*id);
    node = *kind == "folder" ? model->AddFolder(parent, at, base::UTF8ToUTF16(*title), nullptr, std::nullopt, uuid)
      : model->AddURL(parent, at, base::UTF8ToUTF16(*title), url, nullptr, std::nullopt, uuid);
    return valid() && node ? "" : "BOOKMARK_WRITE_FAILED";
  }
  model->Move(node, parent, at);
  if (!valid()) return "ACCOUNT_CHANGED";
  model->SetTitle(node, base::UTF8ToUTF16(*title), kBookmarkSyncSource);
  if (!valid()) return "ACCOUNT_CHANGED";
  if (node->is_url()) model->SetURL(node, url, kBookmarkSyncSource);
  return valid() ? "" : "ACCOUNT_CHANGED";
}

class RemoteApply final : public base::RefCounted<RemoteApply> {
 public:
  using Done = base::OnceCallback<void(base::DictValue, std::string)>;
  RemoteApply(Profile* profile, base::ListValue ops, std::string operation, Done done,
              base::ScopedClosureRunner work, Profile* replay = nullptr, bool transfer_prepared = false)
      : caller_(profile->GetWeakPtr()), epoch_(aux::GetProfileCookieBindingEpoch(profile)),
        operation_(std::move(operation)), ops_(std::move(ops)), done_(std::move(done)),
        generation_(State().local_generation), work_(std::move(work)),
        is_replay_(replay != nullptr), replay_(replay ? replay->GetWeakPtr() : base::WeakPtr<Profile>()), transfer_prepared_(transfer_prepared) {}
  void Next() {
    if (is_replay_ && !replay_) return Finish("ACCOUNT_CHANGED");
    if (!caller_ || !InstallationAuthority(caller_.get()) || aux::GetProfileCookieBindingEpoch(caller_.get()) != epoch_)
      return Finish("ACCOUNT_CHANGED");
    if (generation_ != State().local_generation) return Finish("STALE_BASE");
    if (cursor_ == ops_.size()) return Finish("");
    const auto* op = ops_[cursor_].GetIfDict();
    const auto* type = op ? op->FindString("op") : nullptr;
    if (!type) return Result("rejected", "INVALID_OPERATION");
    if (*type == "ensureGroup") {
      const auto* key = op->FindString("groupKey");
      if (!key || !org::IsCanonicalId(*key) || op->FindBool("isolated") != true)
        return Result("rejected", "INVALID_GROUP");
      if (const auto* group = g_browser_process->local_state()->GetDict(kGroups).FindString(*key)) {
        auto* attributes = g_browser_process->profile_manager()->GetProfileAttributesStorage().GetProfileAttributesWithPath(org::GroupPath(*group));
        return Result(attributes && !attributes->IsEphemeral() ? "unchanged" : "rejected", attributes && !attributes->IsEphemeral() ? "" : "GROUP_PROFILE_MISSING");
      }
      auto inbox = ReadInbox();
      if (!inbox) return Result("rejected", "INBOX_NOT_READY");
      for (const auto [group, value] : *inbox->FindDict("groups")) {
        const auto* row = value.GetIfDict();
        if (!row || !row->FindString("groupKey") || *row->FindString("groupKey") != *key) continue;
        if (!row->FindString("binding") || *row->FindString("binding") != AccountBinding(caller_.get())) return Result("rejected", "INBOX_ACCOUNT_MISMATCH");
        return ProvisioningReceiptSaved(*key, group, true);
      }
      // Two calls in flight with the same new key would each make a profile,
      // and the one whose mapping lost would stay hidden for good. The later
      // call waits, then finds the mapping or the inbox row the first one left.
      if (auto waiting = Provisioning().find(*key); waiting != Provisioning().end()) {
        waiting->second.push_back(base::BindOnce(&RemoteApply::Next, base::RetainedRef(this)));
        return;
      }
      Provisioning()[*key];
      provisioning_key_ = *key;
      ProfileManager::CreateMultiProfileAsync(
          u"Aux", profiles::GetPlaceholderAvatarIndex(), false,
          base::BindOnce(&RemoteApply::Provisioned, base::RetainedRef(this), *key));
      return;
    }
    if (*type == "setWindowStyle" || *type == "setPopupShortcut" || *type == "setShortcuts" || *type == "setThemePresets") {
      base::AutoReset<bool> remote(&remote_pref_write, true);
      if (*type == "setWindowStyle") {
        if (g_browser_process->local_state()->IsManagedPreference(aux_theme::kWindowStylePref)) return Result("rejected", "STYLE_MANAGED");
        const auto* value = op->FindString("style");
        const auto style = value ? aux_theme::ParseWindowStyle(*value) : std::nullopt;
        if (!style) return Result("rejected", "INVALID_STYLE");
        if (*value != "capsule" || !aux_theme::CapsuleStyle())
          aux_theme::SetWindowStyle(*style);
      } else if (*type == "setThemePresets") {
        const auto* presets = op->FindList("presets");
        auto* default_profile = ProfileForGroup("default");
        if (!presets || !default_profile) return Result("rejected", "INVALID_THEME_PRESETS");
        if (default_profile->GetPrefs()->IsManagedPreference(aux_theme::kThemePresetsPref))
          return Result("rejected", "THEME_PRESETS_MANAGED");
        if (!aux_theme::ReplaceSyncedPresets(default_profile, *presets))
          return Result("rejected", "INVALID_THEME_PRESETS");
      } else if (*type == "setPopupShortcut") {
        const auto* value = op->FindString("shortcut");
        auto* profile = ProfileForGroup("default");
        if (!profile) return Result("rejected", "DEFAULT_GROUP_NOT_LOADED");
        if (!value && (!op->Find("shortcut") || !op->Find("shortcut")->is_none())) return Result("rejected", "INVALID_SHORTCUT");
        if (value && value->size() > 256) return Result("rejected", "INVALID_SHORTCUT");
        if (value ? aux::SetKeyboardShortcut(profile, 34069, *value) : aux::ResetKeyboardShortcut(profile, 34069)) return Result("rejected", "INVALID_SHORTCUT");
      } else {
        const auto* overrides = op->FindDict("overrides");
        const auto* always = op->FindList("alwaysForAux");
        auto* default_profile = ProfileForGroup("default");
        if (!overrides || !always || overrides->size() > 128 || always->size() > 128 || !default_profile)
          return Result("rejected", "INVALID_SHORTCUTS");
        std::set<int> commands;
        for (const auto& row : aux::GetKeyboardShortcuts(default_profile))
          if (auto id = row.GetDict().FindInt("commandId"); id && *id != 34069) commands.insert(*id);
        base::DictValue mappings;
        for (const auto [key, value] : *overrides) {
          int command = 0;
          if (!base::StringToInt(key, &command) || !commands.contains(command) || (!value.is_string() && !value.is_none()))
            return Result("rejected", "INVALID_SHORTCUTS");
          if (value.is_string()) mappings.Set(key, value.Clone());
        }
        std::set<int> requested;
        for (const auto& value : *always) {
          int command = 0;
          if (!value.is_string() || !base::StringToInt(value.GetString(), &command) || !commands.contains(command))
            return Result("rejected", "INVALID_SHORTCUTS");
          requested.insert(command);
        }
        for (auto* profile : g_browser_process->profile_manager()->GetLoadedProfiles()) {
          if (!Admitted(profile) || (replay_ && profile != replay_.get())) continue;
          auto table = aux::GetShortcutProfile(profile);
          const auto* owner = table.FindString("ownerGeneration");
          const auto* revision = table.FindString("revision");
          if (!owner || !revision || profile->GetPrefs()->IsManagedPreference(kAlways)) return Result("rejected", "SHORTCUT_AUTHORITY_UNAVAILABLE");
          auto imported = aux::ImportShortcutProfile(profile, *owner, *revision, mappings);
          if (imported.FindBool("success") != true) return Result("rejected", "INVALID_SHORTCUTS");
          for (int command : commands)
            if (aux::SetShortcutAlwaysForAux(profile, command, requested.contains(command))) return Result("rejected", "INVALID_SHORTCUTS");
        }
      }
      if (*type == "setShortcuts" && !replay_) {
        for (const auto [key, value] : g_browser_process->local_state()->GetDict(kGroups))
          if (value.is_string()) {
          auto* profile = ProfileForGroup(key);
          auto* owner = profile ? org::OrganizationProfileServiceFactory::GetForProfileIfExists(profile) : nullptr;
          auto* bookmarks = profile ? BookmarkModelFactory::GetForBrowserContext(profile) : nullptr;
          if (!OrganizationReadyForSync(owner) || !bookmarks || !bookmarks->loaded() || InboxPending(value.GetString())) queue_groups_.push_back(value.GetString());
        }
        if (!queue_groups_.empty()) {
          auto group = queue_groups_.back(); queue_groups_.pop_back();
          return Queue(group, *op);
        }
      }
      return Result("applied", "");
    }
    if (!replay_ && deferred_cursor_ != cursor_ && (*type == "removeEntry" || *type == "removeBookmark")) {
      for (const auto [key, value] : g_browser_process->local_state()->GetDict(kGroups))
        if (value.is_string()) {
          auto* profile = ProfileForGroup(key);
          auto* owner = profile ? org::OrganizationProfileServiceFactory::GetForProfileIfExists(profile) : nullptr;
          auto* bookmarks = profile ? BookmarkModelFactory::GetForBrowserContext(profile) : nullptr;
          if (!OrganizationReadyForSync(owner) || !bookmarks || !bookmarks->loaded() || InboxPending(value.GetString())) queue_groups_.push_back(value.GetString());
        }
      deferred_cursor_ = cursor_;
      if (!queue_groups_.empty()) {
        queue_then_continue_ = true;
        auto group = queue_groups_.back(); queue_groups_.pop_back();
        return Queue(group, *op);
      }
    }
    const auto* space = op->FindString("spaceId");
    Profile* target = nullptr;
    if (*type == "upsertSpace") {
      const auto* group = op->FindString("groupKey");
      target = group ? ProfileForGroup(*group) : nullptr;
      if (space && ProfileForSpace(*space) && ProfileForSpace(*space) != target) return Result("rejected", "ISOLATION_CHANGE");
    } else if (space) target = ProfileForSpace(*space);
    else if (const auto* entry = op->FindString("entryId")) {
      for (auto* profile : g_browser_process->profile_manager()->GetLoadedProfiles()) {
        if (!Admitted(profile)) continue;
        auto* owner = org::OrganizationProfileServiceFactory::GetForProfileIfExists(profile);
        if (owner && owner->model()) {
          const auto& snapshot = owner->model()->snapshot();
          auto found = snapshot.entries.find(*entry);
          if (found == snapshot.entries.end() || !org::IsSyncedEntry(snapshot, found->second)) continue;
          if (target) return Result("rejected", "AMBIGUOUS_ENTRY");
          target = profile;
        }
      }
      if (!target && !replay_ && *type == "removeEntry") return Result("unchanged", "");
    }
    if (!target && !replay_ && *type == "removeBookmark") {
      const auto* uuid = op->FindString("uuid");
      if (!uuid || !org::IsCanonicalId(*uuid)) return Result("rejected", "INVALID_BOOKMARK");
      for (auto* profile : g_browser_process->profile_manager()->GetLoadedProfiles()) {
        if (!Admitted(profile)) continue;
        auto* model = BookmarkModelFactory::GetForBrowserContext(profile);
        if (model && model->loaded() && LocalBookmark(model, *uuid)) {
          if (target) return Result("rejected", "AMBIGUOUS_BOOKMARK");
          target = profile;
        }
      }
      if (!target && !replay_) return Result("unchanged", "");
    }
    if (replay_) target = replay_.get();
    auto* target_owner = target
        ? org::OrganizationProfileServiceFactory::GetForProfile(target)
        : nullptr;
    if (replay_ && !OrganizationReadyForSync(target_owner))
      return Result("rejected", "GROUP_NOT_LOADED");
    if (!target || (!replay_ && (InboxPending(org::GroupOf(target->GetPath())) ||
        FreshGroup(org::GroupOf(target->GetPath())) ||
        !OrganizationReadyForSync(target_owner)))) {
      std::string group = target ? org::GroupOf(target->GetPath()) : std::string();
      if (const auto* key = op->FindString("groupKey")) {
        if (const auto* mapped = g_browser_process->local_state()->GetDict(kGroups).FindString(*key)) group = *mapped;
      }
      if (group.empty() && space) for (const auto& row : org::ReadSpaceDirectory()) if (row.id == *space) group = row.group;
      // The directory is filtered by ProfileAttributesStorage and may
      // temporarily omit a Space already saved to the account's inbox.
      // Follow only a unique queued creation in its original mapped group.
      if (group.empty() && space && (*type == "upsertBookmark" || *type == "upsertEntry")) {
        auto inbox = ReadInbox();
        if (!inbox) return Result("rejected", "INBOX_READ_FAILED");
        const auto binding = AccountBinding(caller_.get());
        const auto& mappings = g_browser_process->local_state()->GetDict(kGroups);
        for (const auto [candidate, value] : *inbox->FindDict("groups")) {
          const auto* row = value.GetIfDict();
          if (!row || !row->FindString("binding") || *row->FindString("binding") != binding) continue;
          const auto* pending = row->FindList("ops");
          if (!pending) continue;
          for (const auto& packet : *pending) {
            const auto* creation = packet.is_dict() ? packet.GetDict().FindDict("op") : nullptr;
            if (!creation || !creation->FindString("op") || *creation->FindString("op") != "upsertSpace" ||
                !creation->FindString("spaceId") || *creation->FindString("spaceId") != *space) continue;
            const auto* key = creation->FindString("groupKey");
            if (!key) continue;
            const auto* mapped = mappings.FindString(*key);
            if (*key == "default" ? candidate != org::kDefaultGroup : !mapped || candidate != *mapped) continue;
            if (!group.empty() && group != candidate) return Result("rejected", "STALE_BASE");
            group = candidate;
          }
        }
      }
      if (group.empty()) return Result("rejected", "GROUP_NOT_LOADED");
      return Queue(group, *op);
    }
    if (*type == "upsertBookmark" && !transfer_prepared_) {
      const auto* id = op->FindString("uuid");
      if (!id || !org::IsCanonicalId(*id)) return Result("rejected", "INVALID_BOOKMARK");
      const auto target_group = org::GroupOf(target->GetPath());
      std::set<std::string> sources, known_groups;
      for (const auto& row : org::ReadSpaceDirectory()) known_groups.insert(row.group);
      for (const auto [key, value] : g_browser_process->local_state()->GetDict(kGroups))
        if (value.is_string()) known_groups.insert(value.GetString());
      for (const auto& group : known_groups) {
        if (group == target_group) continue;
        auto* other = g_browser_process->profile_manager()->GetProfileByPath(org::GroupPath(group));
        auto* bookmarks = other ? BookmarkModelFactory::GetForBrowserContext(other) : nullptr;
        auto* owner = other
            ? org::OrganizationProfileServiceFactory::GetForProfileIfExists(other)
            : nullptr;
        if (!bookmarks || !bookmarks->loaded() || InboxPending(group) ||
            (owner && owner->model() &&
             owner->model()->snapshot().bookmark_folder_move)) {
          sources.insert(group);
          continue;
        }
        if (!Admitted(other)) return Finish("ACCOUNT_CHANGED");
        if (const auto* node = LocalBookmark(bookmarks, *id)) {
          if (node->is_permanent_node() || aux::IsSpaceBookmarkFolder(*node))
            return Result("rejected", "BOOKMARK_ID_CONFLICT");
          sources.insert(group);
        }
      }
      if (!sources.empty()) return QueueObjectTransfer(target_group, *op, sources);
    }
    if (*type == "upsertBookmark" || *type == "removeBookmark" || *type == "setBookmarkHome") {
      if (*type == "setBookmarkHome" && (!op->FindString("groupKey") || ProfileForGroup(*op->FindString("groupKey")) != target))
        return Result("rejected", "BOOKMARK_GROUP_MISMATCH");
      base::AutoReset<bool> remote(&remote_pref_write, true);
      if (*type == "upsertBookmark" && space && op->FindString("root") && *op->FindString("root") != "space" && aux::SpaceBookmarksHome(*target) != *space) {
        for (size_t i = cursor_ + 1; i < ops_.size(); ++i) {
          const auto* later = ops_[i].GetIfDict();
          if (later && later->FindString("op") && *later->FindString("op") == "setBookmarkHome" && later->FindString("spaceId") && *later->FindString("spaceId") == *space) {
            if (auto error = ApplyBookmarkOp(target, *later); !error.empty()) return Result("rejected", error);
            break;
          }
        }
      }
      const auto error = ApplyBookmarkOp(target, *op);
      if (!error.empty()) return Result("rejected", error);
      const auto epoch = aux::GetProfileCookieBindingEpoch(target);
      BookmarkModelFactory::GetForBrowserContext(target)->FlushLocalWrites(base::BindOnce(
          &RemoteApply::BookmarkFlushed, base::RetainedRef(this), target->GetWeakPtr(), epoch));
      return;
    }
    auto* owner = org::OrganizationProfileServiceFactory::GetForProfileIfExists(target);
    if (!owner || !owner->model() || owner->loading() || owner->HasPendingWrite()) return Finish("STALE_BASE");
    auto* model = owner->model();
    const auto& snapshot = model->snapshot();
    const bool already_committed = replay_ && std::ranges::any_of(snapshot.replay,
        [&](const org::ReplayRecord& record) { return record.operation_id == operation_; });
    const auto directory = org::ReadSpaceDirectory();
    const bool allow_dormant = *type == "removeSpace" && space &&
        std::ranges::any_of(directory, [&](const org::DirectorySpace& row) { return row.id != *space; });
    auto translated = org::TranslateOrganizationSyncOp(snapshot, *op, LiveIds(target, snapshot), allow_dormant);
    if (!already_committed && !translated.error.empty()) return Result("rejected", translated.error);
    if (*type == "upsertEntry" && !transfer_prepared_) {
      const auto* id = op->FindString("entryId");
      if (!id || !org::IsCanonicalId(*id)) return Result("rejected", "INVALID_ENTRY");
      std::set<std::string> source_groups;
      const auto target_group = org::GroupOf(target->GetPath());
      std::set<std::string> known_groups;
      for (const auto& row : org::ReadSpaceDirectory()) known_groups.insert(row.group);
      for (const auto [key, value] : g_browser_process->local_state()->GetDict(kGroups))
        if (value.is_string()) known_groups.insert(value.GetString());
      for (const auto& group : known_groups) {
        if (group == target_group) continue;
        auto* other = g_browser_process->profile_manager()->GetProfileByPath(org::GroupPath(group));
        auto* source = other ? org::OrganizationProfileServiceFactory::GetForProfileIfExists(other) : nullptr;
        if (!source || !source->model() || source->loading() || InboxPending(group)) {
          source_groups.insert(group);
          continue;
        }
        if (!Admitted(other)) return Finish("ACCOUNT_CHANGED");
        const auto& source_snapshot = source->model()->snapshot();
        auto found = source_snapshot.entries.find(*id);
        if (found != source_snapshot.entries.end() && org::IsSyncedEntry(source_snapshot, found->second))
          source_groups.insert(group);
      }
      if (!source_groups.empty()) {
        org::Context preview{snapshot.profile_id, owner->owner_generation(), snapshot.revision,
            replay_ ? operation_ : OperationUuid(operation_, cursor_), org::Origin::kRemote};
        if (!already_committed) {
          auto checked = org::ApplyBatch(snapshot, preview, translated.commands);
          if (checked.error != org::Error::kNone && checked.error != org::Error::kReplay)
            return Result("rejected", "INVALID_TRANSFER_TARGET");
        }
        return QueueObjectTransfer(target_group, *op, source_groups);
      }
    }
    if (already_committed) {
      target_ = target->GetWeakPtr();
      target_epoch_ = aux::GetProfileCookieBindingEpoch(target);
      return Committed({org::Error::kReplay, snapshot.revision, {}});
    }
    removed_seed_.clear();
    if (*type == "upsertSpace" && space && snapshot.spaces.size() == 1 && !snapshot.spaces.contains(*space) && snapshot.entries.empty()) {
      auto inbox = ReadInbox();
      const auto* row = inbox ? inbox->FindDict("groups")->FindDict(org::GroupOf(target->GetPath())) : nullptr;
      auto* bookmarks = BookmarkModelFactory::GetForBrowserContext(target);
      const auto& seed = snapshot.spaces.begin()->first;
      if (row && row->FindBool("fresh") == true && bookmarks && bookmarks->loaded() &&
          bookmarks->bookmark_bar_node()->children().empty() && bookmarks->other_node()->children().empty() &&
          bookmarks->mobile_node()->children().empty() && !aux_theme::HasSpaceTheme(target, seed)) {
        org::Command remove; remove.action = org::Action::kDeleteSpace; remove.id = seed;
        translated.commands.push_back(std::move(remove));
        removed_seed_ = seed;
      }
    }
    if (translated.commands.empty()) return Result("unchanged", "");
    target_ = target->GetWeakPtr();
    target_epoch_ = aux::GetProfileCookieBindingEpoch(target);
    removed_successor_.clear();
    if (*type == "removeSpace") {
      for (const auto& command : translated.commands)
        if (command.action == org::Action::kMoveSpaceEntries) { removed_successor_ = command.space_id; break; }
      if (removed_successor_.empty()) {
        for (const auto& [id, value] : snapshot.spaces) if (id != *space) { removed_successor_ = id; break; }
      }
    }
    org::Context context{snapshot.profile_id, owner->owner_generation(), snapshot.revision, replay_ ? operation_ : OperationUuid(operation_, cursor_)};
    model->ExecuteRemoteBatch(std::move(context), std::move(translated.commands),
        base::BindOnce(&RemoteApply::Committed, base::RetainedRef(this)));
  }
 private:
  friend class base::RefCounted<RemoteApply>;
  ~RemoteApply() { EndProvisioning(); }
  // Group keys whose profile is being made, with the calls waiting on each.
  static std::map<std::string, std::vector<base::OnceClosure>>& Provisioning() {
    static base::NoDestructor<std::map<std::string, std::vector<base::OnceClosure>>> value;
    return *value;
  }
  // Every way an ensureGroup step ends passes through Result() or Finish().
  void EndProvisioning() {
    if (provisioning_key_.empty()) return;
    auto waiting = Provisioning().extract(provisioning_key_);
    provisioning_key_.clear();
    if (waiting.empty()) return;
    for (auto& waiter : waiting.mapped())
      base::SequencedTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, std::move(waiter));
  }
  void Provisioned(std::string key, Profile* profile) {
    if (!profile || !caller_ || !InstallationAuthority(caller_.get()) ||
        aux::GetProfileCookieBindingEpoch(caller_.get()) != epoch_) return Finish("ACCOUNT_CHANGED");
    auto* attributes = g_browser_process->profile_manager()->GetProfileAttributesStorage().GetProfileAttributesWithPath(profile->GetPath());
    if (!attributes || attributes->IsEphemeral()) return Result("rejected", "PROFILE_NOT_PERSISTENT");
    attributes->SetIsOmitted(true);
    const auto group = org::GroupOf(profile->GetPath());
    auto inbox = ReadInbox();
    if (!inbox) return Result("rejected", "INBOX_READ_FAILED");
    inbox->FindDict("groups")->Set(group, base::DictValue().Set("binding", AccountBinding(caller_.get()))
        .Set("groupKey", key).Set("fresh", true).Set("ops", base::ListValue()));
    WriteInbox(std::move(*inbox), base::BindOnce(&RemoteApply::ProvisioningReceiptSaved, base::RetainedRef(this), key, group));
  }
  void ProvisioningReceiptSaved(std::string key, std::string group, bool saved) {
    if (!saved) return Result("rejected", "INBOX_WRITE_FAILED");
    if (!caller_ || !InstallationAuthority(caller_.get()) || aux::GetProfileCookieBindingEpoch(caller_.get()) != epoch_) return Finish("ACCOUNT_CHANGED");
    auto mappings = g_browser_process->local_state()->GetDict(kGroups).Clone();
    mappings.Set(key, group);
    g_browser_process->local_state()->SetDict(kGroups, std::move(mappings));
    g_browser_process->local_state()->CommitPendingWrite(base::BindOnce(
        &RemoteApply::ProvisioningSaved, base::RetainedRef(this)));
  }
  void ProvisioningSaved() {
    if (!caller_ || !InstallationAuthority(caller_.get()) || aux::GetProfileCookieBindingEpoch(caller_.get()) != epoch_)
      return Finish("ACCOUNT_CHANGED");
    NoteChange(org::Origin::kRemote);
    Result("applied", "");
  }
  // Both halves are durable before either model changes. A source keeps live
  // tabs in its own sign-in context; unloaded sources replay when admitted.
  void QueueObjectTransfer(const std::string& target, const base::DictValue& op,
                          const std::set<std::string>& sources) {
    auto inbox = ReadInbox();
    if (!inbox) return Result("rejected", "INBOX_READ_FAILED");
    const bool entry = *op.FindString("op") == "upsertEntry";
    const auto* field = entry ? "entryId" : "uuid";
    const auto& id = *op.FindString(field);
    const auto object = std::string(field) + ":" + id;
    const auto binding = AccountBinding(caller_.get());
    const auto receipt = replay_ ? operation_ : OperationUuid(operation_, cursor_);
    base::ListValue packets;
    for (const auto& group : sources) {
      auto removal = base::DictValue().Set("op", entry ? "removeEntry" : "removeBookmark").Set(field, id);
      if (entry) removal.Set("action", "archive");
      packets.Append(base::DictValue().Set("group", group).Set("object", object)
          .Set("receipt", OperationUuid(receipt + ":source:" + group, 0)).Set("op", std::move(removal))
          .Set("session", InboxSession()).Set("localGeneration", static_cast<double>(LocalEdits()[group])));
    }
    packets.Append(base::DictValue().Set("group", target).Set("object", object)
        .Set("receipt", receipt).Set("op", op.Clone()).Set("session", InboxSession())
        .Set("localGeneration", static_cast<double>(LocalEdits()[target])).Set("transferPrepared", true));
    if (!org::StageOrganizationSyncEntryTransfer(*inbox, binding, std::move(packets), base::Time::Now().InMillisecondsFSinceUnixEpoch()))
      return Result("rejected", "INBOX_ACCOUNT_MISMATCH");
    WriteInbox(std::move(*inbox), base::BindOnce(&RemoteApply::Queued, base::RetainedRef(this), target, op.Clone()));
  }
  void Queue(const std::string& group, const base::DictValue& op) {
    if (*op.FindString("op") == "upsertSpace" &&
        (!op.FindString("spaceId") || !org::IsCanonicalId(*op.FindString("spaceId")) || !op.FindString("name") || !op.FindString("icon")))
      return Result("rejected", "INVALID_SPACE");
    auto inbox = ReadInbox();
    if (!inbox) return Result("rejected", "INBOX_READ_FAILED");
    auto* groups = inbox->FindDict("groups");
    auto* row = groups->FindDict(group);
    if (!row) row = &groups->Set(group, base::DictValue().Set("binding", AccountBinding(caller_.get())).Set("ops", base::ListValue()))->GetDict();
    if (!row->FindString("binding") || *row->FindString("binding") != AccountBinding(caller_.get())) return Result("rejected", "INBOX_ACCOUNT_MISMATCH");
    auto* pending = row->FindList("ops");
    if (!pending) return Result("rejected", "INBOX_INVALID");
    std::string object;
    for (const auto* field : {"entryId", "uuid", "spaceId"}) if (const auto* id = op.FindString(field)) { object = std::string(field) + ":" + *id; break; }
    if (*op.FindString("op") == "setBookmarkHome") object = "bookmarkHome";
    if (object.empty()) object = *op.FindString("op");
    auto replacement = base::DictValue().Set("object", object).Set("receipt", OperationUuid(operation_, cursor_)).Set("op", op.Clone()).Set("session", InboxSession()).Set("localGeneration", static_cast<double>(LocalEdits()[group]));
    org::CoalesceOrganizationSyncOperation(*pending, std::move(replacement));
    row->Set("queuedAtMs", base::Time::Now().InMillisecondsFSinceUnixEpoch());
    WriteInbox(std::move(*inbox), base::BindOnce(&RemoteApply::Queued, base::RetainedRef(this), group, op.Clone()));
  }
  void Queued(std::string group, base::DictValue op, bool saved) {
    if (!saved) return Result("rejected", "INBOX_WRITE_FAILED");
    if (!caller_ || !InstallationAuthority(caller_.get()) || aux::GetProfileCookieBindingEpoch(caller_.get()) != epoch_) return Finish("ACCOUNT_CHANGED");
    if (*op.FindString("op") == "upsertSpace") {
      const auto* id = op.FindString("spaceId"), *name = op.FindString("name"), *icon = op.FindString("icon");
      if (!id || !org::IsCanonicalId(*id) || !name || !icon) return Result("rejected", "INVALID_SPACE");
      org::UpsertRemoteDirectorySpace({group, *id, *name, *icon}, op.FindString("afterSpaceId"));
    }
    deferred_current_ = true;
    if (!queue_groups_.empty()) {
      auto next = queue_groups_.back(); queue_groups_.pop_back();
      return Queue(next, op);
    }
    if (queue_then_continue_) {
      queue_then_continue_ = false;
      return Next();
    }
    Result("deferred", "");
  }
  void Committed(org::CommitResult result) {
    if (!target_ || !Admitted(target_.get()) || aux::GetProfileCookieBindingEpoch(target_.get()) != target_epoch_)
      return Finish("ACCOUNT_CHANGED");
    if (result.error == org::Error::kStaleRevision || result.error == org::Error::kBusy) return Finish("STALE_BASE");
    if (result.error != org::Error::kNone && result.error != org::Error::kReplay)
      return Result("rejected", "MODEL_COMMIT_FAILED", org::ErrorName(result.error));
    if (generation_ != State().local_generation) return Finish("STALE_BASE");
    const auto& op = ops_[cursor_].GetDict();
    const auto& type = *op.FindString("op");
    base::AutoReset<bool> remote(&remote_pref_write, true);
    if (type == "upsertSpace") {
      const auto& id = *op.FindString("spaceId");
      if (!removed_seed_.empty()) aux::HandOverSpaceBookmarks(*target_, removed_seed_, id);
      if (const auto* theme = op.FindDict("theme")) {
        auto tokens = theme->Clone();
        if (const auto* mode = op.FindString("mode")) tokens.Set("scheme", *mode);
        if (!aux_theme::SaveTokens(target_.get(), id, std::move(tokens))) return Result("rejected", "INVALID_THEME");
      } else if (const auto* theme_value = op.Find("theme"); theme_value && theme_value->is_none()) {
        aux_theme::SaveTokens(target_.get(), id, std::nullopt);
      }
      auto directory = org::ReadSpaceDirectory();
      const auto current = std::ranges::find(directory, id, &org::DirectorySpace::id);
      const size_t was = static_cast<size_t>(std::distance(directory.begin(), current));
      std::erase_if(directory, [&](const org::DirectorySpace& space) { return space.id == id; });
      size_t at = 0;
      if (const auto* after = op.FindString("afterSpaceId")) {
        auto prior = std::ranges::find(directory, *after, &org::DirectorySpace::id);
        // The Space itself is already committed. A predecessor that has since
        // gone costs it only its place: it stays where it was (a new one goes
        // last), and the next export carries the order back. Rejecting here
        // reported a committed change as refused, and held the group's inbox.
        at = prior == directory.end() ? std::min(was, directory.size())
                                      : static_cast<size_t>(std::distance(directory.begin(), prior)) + 1;
      }
      org::MoveDirectorySpace(org::GroupOf(target_->GetPath()), id, at, org::Origin::kRemote);
    } else if (type == "removeSpace") {
      const auto& id = *op.FindString("spaceId");
      aux_theme::SaveTokens(target_.get(), id, std::nullopt);
      if (!removed_successor_.empty()) aux::HandOverSpaceBookmarks(*target_, id, removed_successor_);
    }
    Result("applied", "");
  }
  void BookmarkFlushed(base::WeakPtr<Profile> target, std::string epoch, bool saved) {
    if (!caller_ || !target || !InstallationAuthority(caller_.get()) || !Admitted(target.get()) ||
        aux::GetProfileCookieBindingEpoch(caller_.get()) != epoch_ ||
        aux::GetProfileCookieBindingEpoch(target.get()) != epoch) return Finish("ACCOUNT_CHANGED");
    if (generation_ != State().local_generation) return Finish("STALE_BASE");
    Result(saved ? "applied" : "rejected", saved ? "" : "BOOKMARK_WRITE_FAILED");
  }
  // `model_error` names the org::Error behind a MODEL_COMMIT_FAILED rejection.
  void Result(std::string status, std::string code, std::string model_error = "") {
    EndProvisioning();
    if (deferred_current_ && status != "rejected") status = "deferred";
    deferred_current_ = false;
    base::DictValue result;
    result.Set("index", static_cast<int>(cursor_)); result.Set("status", std::move(status));
    if (!code.empty()) result.Set("code", std::move(code));
    if (!model_error.empty()) result.Set("modelError", std::move(model_error));
    results_.Append(std::move(result));
    ++cursor_;
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, base::BindOnce(&RemoteApply::Next, base::RetainedRef(this)));
  }
  void Finish(std::string error) {
    EndProvisioning();
    if (!done_) return;
    base::DictValue result;
    if (error.empty()) {
      // Replay acknowledges its receipt below. Exporting here would start
      // another drain before the acknowledgement has reached disk.
      if (!is_replay_) {
        auto current = CurrentExport();
        result.Set("exportRevision", current.FindDouble("exportRevision").value());
      }
      result.Set("results", std::move(results_));
    }
    std::move(done_).Run(std::move(result), std::move(error));
  }
  base::WeakPtr<Profile> caller_, target_;
  std::string epoch_, target_epoch_, operation_, removed_successor_, removed_seed_, provisioning_key_;
  base::ListValue ops_, results_;
  Done done_;
  const uint64_t generation_;
  size_t deferred_cursor_ = std::numeric_limits<size_t>::max();
  std::vector<std::string> queue_groups_;
  bool queue_then_continue_ = false, deferred_current_ = false;
  base::ScopedClosureRunner work_;
  const bool is_replay_;
  base::WeakPtr<Profile> replay_;
  const bool transfer_prepared_;
  size_t cursor_ = 0;
};
std::set<std::string>& Draining() { static base::NoDestructor<std::set<std::string>> value; return *value; }
std::set<std::string>& LoadingInboxProfiles() { static base::NoDestructor<std::set<std::string>> value; return *value; }
// A queued operation's rejection that depends on something still loading or
// on a write that may yet succeed. Every other rejection is the same on every
// later drain: the operation's own content, or what this build and this
// model can hold.
bool RejectionMayPassLater(std::string_view code, std::string_view model_error) {
  static constexpr std::string_view kWaiting[] = {
      "INBOX_NOT_READY", "INBOX_READ_FAILED", "INBOX_WRITE_FAILED", "INBOX_ACCOUNT_MISMATCH",
      "DEFAULT_GROUP_NOT_LOADED", "GROUP_NOT_LOADED", "BOOKMARKS_NOT_LOADED",
      "BOOKMARK_WRITE_FAILED", "SHORTCUT_AUTHORITY_UNAVAILABLE"};
  if (std::ranges::find(kWaiting, code) != std::end(kWaiting)) return true;
  static constexpr std::string_view kStorage[] = {
      "STORAGE_REFUSED", "STORAGE_FAILED", "STORAGE_UNCERTAIN", "OWNER_LOST", "BUSY", "STALE_REVISION"};
  return code == "MODEL_COMMIT_FAILED" && std::ranges::find(kStorage, model_error) != std::end(kStorage);
}
// When each still-waiting operation (by receipt) was first refused in this
// session. One refused for this long is dropped like any other.
constexpr base::TimeDelta kStalledOperationLimit = base::Minutes(10);
std::map<std::string, base::TimeTicks>& StalledOperations() {
  static base::NoDestructor<std::map<std::string, base::TimeTicks>> value;
  return *value;
}
void DrainGroup(std::string group) {
  base::ScopedClosureRunner work(base::BindOnce(&FinishInboxWork));
  Draining().erase(group);
  auto* caller = ProfileForGroup("default");
  if (!caller || !InstallationAuthority(caller)) return;
  // Only the group name crossed the task boundary. Read the latest row,
  // including any transfer staged while this group waited its turn.
  const auto* inbox = PeekInbox();
  const auto* row = inbox ? inbox->FindDict("groups")->FindDict(group) : nullptr;
  if (!row || !row->FindString("binding") || *row->FindString("binding") != AccountBinding(caller)) return;
  const auto* ops = row->FindList("ops");
  if (!ops || ops->empty()) return;
  auto* profile = g_browser_process->profile_manager()->GetProfileByPath(org::GroupPath(group));
  if (!profile) {
    // Deferred removals also belong to isolated Spaces that have no window.
    // Load only the existing profile of this account's queued operation.
    if (LoadingInboxProfiles().insert(group).second &&
        !g_browser_process->profile_manager()->LoadProfileByPath(
            org::GroupPath(group), false, base::BindOnce([](std::string group, Profile* loaded) {
              LoadingInboxProfiles().erase(group);
              if (!loaded || !InstallationAuthority(ProfileForGroup("default"))) return;
              EnsureWatchers();
              DrainInboxes();
              NoteChange(org::Origin::kRemote);
            }, group))) {
      LoadingInboxProfiles().erase(group);
    }
    return;
  }
  if (!Admitted(profile)) return;
  auto* owner = org::OrganizationProfileServiceFactory::GetForProfileIfExists(profile);
  auto* bookmarks = BookmarkModelFactory::GetForBrowserContext(profile);
  if (!OrganizationReadyForSync(owner) || owner->HasPendingWrite() ||
      !bookmarks || !bookmarks->loaded()) return;
  // A transferred folder's cleanup waits for its children's post-order removals.
  // Target copies and source removals are already in the same durable inbox.
  const auto ready = std::ranges::find_if(*ops, [&](const base::Value& value) {
    const auto& pending = value.GetDict();
    const auto* op = pending.FindDict("op");
    if (!op || op->FindString("op") == nullptr || *op->FindString("op") != "removeBookmark") return true;
    const auto* id = op->FindString("uuid");
    if (!id) return true;
    const double baseline = pending.FindString("session") && *pending.FindString("session") == InboxSession()
        ? pending.FindDouble("localGeneration").value_or(0) : 0;
    if (static_cast<double>(ObjectEdit(group + ":uuid:" + *id)) > baseline) return true;
    const auto* node = LocalBookmark(bookmarks, *id);
    return !node || node->children().empty();
  });
  if (ready == ops->end()) return;
  const auto& first = ready->GetDict();
  const auto* op = first.FindDict("op");
  const auto* receipt = first.FindString("receipt");
  if (!op || !receipt) return;
  base::ListValue batch;
  const auto baseline = first.FindString("session") && *first.FindString("session") == InboxSession() ? first.FindDouble("localGeneration").value_or(0) : 0;
  std::string object;
  for (const auto* field : {"entryId", "uuid", "spaceId"}) if (const auto* id = op->FindString(field)) { object = std::string(field) + ":" + *id; break; }
  if (object.empty()) object = *op->FindString("op");
  bool local_newer = static_cast<double>(ObjectEdit(group + ":" + object)) > baseline;
  if (const auto* type = op->FindString("op"); type && *type == "upsertSpace") {
    const auto* id = op->FindString("spaceId");
    if (id && !owner->model()->snapshot().spaces.contains(*id)) local_newer = false;
  }
  if (!local_newer) batch.Append(op->Clone());
  auto apply = base::MakeRefCounted<RemoteApply>(caller, std::move(batch), *receipt,
      base::BindOnce([](std::string group, std::string receipt, bool local_newer, base::DictValue result, std::string error) {
        const auto* results = result.FindList("results");
        if (!error.empty() || !results) return;
        bool reposition = false;
        if (!results->empty()) {
          const auto& front = results->front().GetDict();
          const auto* status = front.FindString("status");
          const auto* code = front.FindString("code");
          const auto* model_error = front.FindString("modelError");
          if (!status) return;
          if (*status == "rejected") {
            // Kept first in line, a rejected operation was tried again on
            // every drain and nothing behind it in its group was ever
            // applied. Only a rejection that can pass later waits, and not
            // for ever; every other one leaves the inbox.
            const std::string why = code ? *code : std::string();
            if (why == "MISSING_PREDECESSOR") reposition = true;
            else if (!RejectionMayPassLater(why, model_error ? *model_error : std::string())) {
              LOG(WARNING) << "Aux organization sync dropped an operation it cannot apply: " << why
                           << (model_error ? " " + *model_error : std::string());
            } else {
              const auto now = base::TimeTicks::Now();
              const auto since = StalledOperations().emplace(receipt, now).first->second;
              if (now - since < kStalledOperationLimit) return;
              LOG(WARNING) << "Aux organization sync dropped an operation refused for "
                           << (now - since).InMinutes() << " minutes: " << why;
            }
          } else if (*status == "deferred") {
            // Transfer preparation atomically replaced this packet. Replay
            // the prepared copy before retiring the original receipt.
            DrainInboxes();
            return;
          } else if (*status != "applied" && *status != "unchanged") {
            return;
          }
        }
        auto inbox = ReadInbox();
        if (!inbox) return;
        auto* row = inbox->FindDict("groups")->FindDict(group);
        auto* ops = row ? row->FindList("ops") : nullptr;
        if (!ops) return;
        if (reposition) {
          // The object it was to follow is gone here. Apply it without a
          // place (first among its siblings) instead of losing the object;
          // an operation that names no predecessor has nothing to retry.
          bool placed = false;
          for (auto& value : *ops) {
            auto& pending = value.GetDict();
            auto* op = pending.FindString("receipt") && *pending.FindString("receipt") == receipt
                ? pending.FindDict("op") : nullptr;
            if (!op) continue;
            for (const auto* after : {"afterId", "afterSpaceId"}) placed |= op->Remove(after);
          }
          if (placed) {
            WriteInbox(std::move(*inbox), base::BindOnce([](bool saved) { if (saved) DrainInboxes(); }));
            return;
          }
          LOG(WARNING) << "Aux organization sync dropped an operation it cannot apply: MISSING_PREDECESSOR";
        }
        StalledOperations().erase(receipt);
        std::string space;
        for (const auto& value : *ops) {
          const auto& pending = value.GetDict();
          if (pending.FindString("receipt") && *pending.FindString("receipt") == receipt) {
            const auto* op = pending.FindDict("op");
            if (op && op->FindString("op") && *op->FindString("op") == "upsertSpace") {
              row->Set("fresh", false);
              if (op->FindString("spaceId")) space = *op->FindString("spaceId");
            }
          }
        }
        ops->EraseIf([&](const base::Value& value) { return value.GetDict().FindString("receipt") && *value.GetDict().FindString("receipt") == receipt; });
        WriteInbox(std::move(*inbox), base::BindOnce([](std::string group, std::string space, bool local_newer, bool saved) {
          if (!saved) return;
          if (!space.empty()) org::AcknowledgeRemoteDirectorySpace(space);
          if (local_newer) {
            auto* profile = g_browser_process->profile_manager()->GetProfileByPath(org::GroupPath(group));
            auto* owner = profile ? org::OrganizationProfileServiceFactory::GetForProfileIfExists(profile) : nullptr;
            if (owner && owner->model()) org::SyncSpaceDirectory(profile->GetPath(), owner->model()->snapshot(), org::Origin::kRemote);
          }
          NoteChange(local_newer ? org::Origin::kLocal : org::Origin::kRemote);
          DrainInboxes();
        }, group, space, local_newer));
      }, group, *receipt, local_newer), std::move(work), profile, first.FindBool("transferPrepared").value_or(false));
  apply->Next();
}
void ScheduleInboxDrains() {
  base::ScopedClosureRunner work(base::BindOnce(&FinishInboxWork));
  Inbox().drain_requested = false;
  auto* caller = ProfileForGroup("default");
  if (!caller || !InstallationAuthority(caller)) return;
  const auto* inbox = PeekInbox();
  if (!inbox) return;
  const auto binding = AccountBinding(caller);
  // One turn per group. A closed profile or blocked folder must not stall
  // work in other Spaces or starve incoming exports and applies.
  for (const auto [group, value] : *inbox->FindDict("groups")) {
    const auto* row = value.GetIfDict();
    if (!row || !row->FindString("binding") || *row->FindString("binding") != binding) continue;
    const auto* ops = row->FindList("ops");
    if (ops && !ops->empty() && Draining().insert(group).second)
      EnqueueInboxWork(base::BindOnce(&DrainGroup, std::string(group)));
  }
}
void DrainInboxes() {
  if (std::exchange(Inbox().drain_requested, true)) return;
  EnqueueInboxWork(base::BindOnce(&ScheduleInboxDrains));
}
base::DictValue BuildOrganizationExport(const base::ListValue& args) {
  auto result = CurrentExport();
  if (!args.empty()) {
    if (const auto* ids = args[0].GetDict().FindList("spaceIds")) {
      std::set<std::string> requested;
      for (const auto& id : *ids) requested.insert(id.GetString());
      auto* spaces = result.FindList("spaces");
      spaces->EraseIf([&](const base::Value& value) {
        return !requested.contains(*value.GetDict().FindString("spaceId"));
      });
    }
  }
  return result;
}
}  // namespace
namespace extensions {
ExtensionFunction::ResponseAction AuxBrowserPreferencesGetOrganizationSyncStateFunction::RunAux() {
  if (!InstallationAuthority(profile())) return RespondNow(Error("INSTALLATION_ACCOUNT_REQUIRED"));
  if (args().size() > 1 || (!args().empty() && !args()[0].is_dict()))
    return RespondNow(Error("Invalid organization export options"));
  if (!args().empty()) {
    const auto& options = args()[0].GetDict();
    if (options.size() > 1 || (options.size() == 1 && !options.contains("spaceIds")))
      return RespondNow(Error("Unknown organization export option"));
    if (const auto* ids = options.FindList("spaceIds")) {
      for (const auto& id : *ids) {
        if (!id.is_string() || !org::IsCanonicalId(id.GetString())) return RespondNow(Error("Invalid Space id"));
      }
    } else if (options.contains("spaceIds")) {
      return RespondNow(Error("Invalid Space ids"));
    }
  }
  if (!ProfileForGroup("default")) return RespondNow(Error("DEFAULT_GROUP_NOT_LOADED"));
  EnqueueInboxWork(base::BindOnce(
      &AuxBrowserPreferencesGetOrganizationSyncStateFunction::RespondWithExport, this,
      aux::GetProfileCookieBindingEpoch(profile())));
  return did_respond() ? AlreadyResponded() : RespondLater();
}
void AuxBrowserPreferencesGetOrganizationSyncStateFunction::RespondWithExport(std::string epoch) {
  base::ScopedClosureRunner work(base::BindOnce(&FinishInboxWork));
  if (!browser_context() || !InstallationAuthority(profile()) ||
      aux::GetProfileCookieBindingEpoch(profile()) != epoch) {
    Respond(Error("ACCOUNT_CHANGED"));
    return;
  }
  if (!ProfileForGroup("default")) {
    Respond(Error("DEFAULT_GROUP_NOT_LOADED"));
    return;
  }
  Respond(WithArguments(BuildOrganizationExport(args())));
}
ExtensionFunction::ResponseAction AuxBrowserPreferencesApplyRemoteOrganizationFunction::RunAux() {
  if (!InstallationAuthority(profile())) return RespondNow(Error("INSTALLATION_ACCOUNT_REQUIRED"));
  if (args().size() != 1 || !args()[0].is_dict()) return RespondNow(Error("Invalid organization apply request"));
  const auto& request = args()[0].GetDict();
  const auto revision = request.FindDouble("baseExportRevision");
  const auto* operation = request.FindString("operationId");
  const auto* ops = request.FindList("ops");
  if (request.size() != 3 || !revision || !operation || operation->empty() || operation->size() > 160 || !ops || ops->size() > 512)
    return RespondNow(Error("Invalid organization apply request"));
  EnqueueInboxWork(base::BindOnce(
      &AuxBrowserPreferencesApplyRemoteOrganizationFunction::ApplyWhenReady, this,
      aux::GetProfileCookieBindingEpoch(profile())));
  return did_respond() ? AlreadyResponded() : RespondLater();
}
void AuxBrowserPreferencesApplyRemoteOrganizationFunction::ApplyWhenReady(std::string epoch) {
  base::ScopedClosureRunner work(base::BindOnce(&FinishInboxWork));
  if (!browser_context() || !InstallationAuthority(profile()) ||
      aux::GetProfileCookieBindingEpoch(profile()) != epoch) {
    Respond(Error("ACCOUNT_CHANGED"));
    return;
  }
  const auto& request = args()[0].GetDict();
  if (CurrentExport().FindDouble("exportRevision") != request.FindDouble("baseExportRevision")) {
    Respond(Error("STALE_BASE"));
    return;
  }
  auto apply = base::MakeRefCounted<RemoteApply>(
      profile(), request.FindList("ops")->Clone(), *request.FindString("operationId"),
      base::BindOnce(&AuxBrowserPreferencesApplyRemoteOrganizationFunction::Applied, this),
      std::move(work));
  apply->Next();
}
void AuxBrowserPreferencesApplyRemoteOrganizationFunction::Applied(base::DictValue result, std::string error) {
  if (!error.empty()) Respond(Error(std::move(error)));
  else Respond(WithArguments(std::move(result)));
}
}  // namespace extensions
