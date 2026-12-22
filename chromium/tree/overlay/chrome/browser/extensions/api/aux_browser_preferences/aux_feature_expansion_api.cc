// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_feature_expansion_api.h"
#include "chrome/browser/aux/shared_browser_settings.h"
#include <algorithm>
#include <set>
#include <utility>
#include <vector>
#include "base/functional/bind.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/strings/string_number_conversions.h"
#include "base/uuid.h"
#include "chrome/browser/aux/AuxBrowserPrivateRoots.h"
#include "chrome/browser/aux/AuxSelectedStateHome.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/aux/organization/organization_codec.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "base/strings/stringprintf.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"  // nogncheck
#include "chrome/browser/ui/aux_tab_reference_context.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/navigation_controller.h"
#include "extensions/browser/extension_api_frame_id_map.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_util.h"
#include "chrome/browser/extensions/extension_tab_util.h"
#include "chrome/browser/ui/aux_tab_mention_spaces.h"
#include "chrome/browser/ui/aux_tidy_scope.h"
#include "chrome/browser/ui/aux_recent_files_service.h"
#include "chrome/browser/ui/aux_media_commands.h"
#include "chrome/browser/ui/aux_keyboard_shortcuts.h"
#include "chrome/browser/ui/aux_feature_lifecycle.h"
#include "chrome/browser/aux/routing/routing_service.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_tab_search_bubble.h"
#include "components/prefs/pref_service.h"
#include "components/sessions/core/session_id.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
namespace {
namespace org = aux::organization;
base::DictValue Failure(std::string error) {
  return base::DictValue().Set("success", false).Set("error", std::move(error));
}
// The caller's window's Space, where it has a saved theme of its own; empty
// when the window's Space follows the default theme. The Space itself, not
// the scope a picker in that window previews in.
std::string OwnThemeSpace(Profile* profile, BrowserWindowInterface* browser) {
  auto* controller = browser ? aux::AuxOrganizationWindowController::FromBrowser(browser) : nullptr;
  std::string space = controller ? controller->ActiveSpaceId() : std::string();
  return !space.empty() && aux_theme::HasSpaceTheme(profile, space) ? space : std::string();
}
// Settings' editor names `scope: 'space'` while its window's Space has a theme
// of its own: the editor then changes the theme the window shows.
bool AsksForSpace(const base::DictValue* request) {
  const auto* scope = request ? request->FindString("scope") : nullptr;
  return scope && *scope == "space";
}
// The editor's state with the Space's own tokens in place of the default's.
base::DictValue SpaceThemeState(Profile* profile, std::string_view space) {
  auto state = aux_theme::GetState(profile);
  if (state.FindBool("success").value_or(true)) {
    state.Set("tokens", aux_theme::GetTokens(profile, space));
    state.Set("scope", "space");
  }
  return state;
}
BrowserWindowInterface* CallerWindow(content::WebContents* sender) {
  if (!sender) return GlobalBrowserCollection::GetInstance()->GetActiveBrowser();
  if (auto* browser = GetAuxProfileSearchBrowser(sender)) return browser;
  for (auto* browser : GetAllBrowserWindowInterfaces()) {
    auto* strip = browser->GetTabStripModel();
    if (strip && strip->GetIndexOfWebContents(sender) != TabStripModel::kNoTab)
      return browser;
  }
  return nullptr;
}
bool SettingsDocument(content::WebContents* sender, Profile* profile, content::RenderFrameHost* caller) {
  if (!sender || sender->GetBrowserContext() != profile || !sender->GetPrimaryMainFrame() ||
      caller != sender->GetPrimaryMainFrame()) return false;
  // The calling frame's own document, not the address bar's: New Tab shows chrome://newtab/ while Aux's page is the
  // document, so the tab's URL refused the composer there.
  const auto& url = caller->GetLastCommittedURL();
  return url.SchemeIs("chrome-extension") && url.host() == aux::kAgentExtensionId;
}
bool Admitted(Profile* profile) {
  if (!profile || !profile->IsRegularProfile() || profile->IsOffTheRecord() ||
      aux::IsProfileCookieRestorePending(profile)) return false;
  const auto state = aux::peer::InspectNativeBrowserShutdown();
  auto roots = aux::peer::CaptureActualChromiumBrowserRoots();
  return !state.wrong_process && !state.admission_closed &&
         !state.sequence_uncertain && state.admitted_generation != 0 &&
         roots && roots->Revalidate();
}
// Preview ownership follows the actual Appearance document, not an ID supplied
// by JavaScript. Profile transaction, navigation, destruction and close cancel it.
class ThemePreviewOwner final : public content::WebContentsObserver,
    public content::WebContentsUserData<ThemePreviewOwner>, public ProfileObserver {
 public:
  static std::set<ThemePreviewOwner*>& Owners() {
    static base::NoDestructor<std::set<ThemePreviewOwner*>> owners;
    return *owners;
  }
  ~ThemePreviewOwner() override { Owners().erase(this); Cancel(); }
  base::WeakPtr<ThemePreviewOwner> GetWeakPtr() { return weak_.GetWeakPtr(); }
  std::optional<std::string> Bind(Profile* profile) {
    auto* frame = web_contents()->GetPrimaryMainFrame();
    auto* window = CallerWindow(web_contents());
    if (!frame || !window || window->GetProfile() != profile) return std::nullopt;
    const auto epoch = aux::GetProfileCookieBindingEpoch(profile);
    if (profile_.get() != profile || epoch != epoch_ ||
        document_.AsRenderFrameHostIfValid() != frame) {
      const auto self = weak_.GetWeakPtr();
      const auto live_profile = profile->GetWeakPtr();
      const auto live_window = window->GetWeakPtr();
      const auto document = frame->GetWeakDocumentPtr();
      Cancel();
      if (!self || !live_profile || !live_window || !document.AsRenderFrameHostIfValid() ||
          !self->owner_.empty() || live_window->GetProfile() != live_profile.get() ||
          aux::GetProfileCookieBindingEpoch(live_profile.get()) != epoch)
        return std::nullopt;
      profile_ = live_profile;
      browser_ = live_window;
      observation_.Observe(live_profile.get());
      epoch_ = epoch;
      document_ = document;
      owner_ = base::Uuid::GenerateRandomV4().AsLowercaseString();
    }
    return owner_;
  }
  void Cancel() {
    const auto profile = profile_;
    auto owner = std::move(owner_);
    observation_.Reset(); profile_ = nullptr; owner_.clear(); epoch_.clear();
    document_ = {}; browser_ = nullptr;
    // Notify theme observers only after revocation; callbacks may destroy us.
    if (profile && !owner.empty()) aux_theme::Cancel(profile.get(), owner);
  }
  Profile* profile() const { return profile_.get(); }
  BrowserWindowInterface* browser() const { return browser_.get(); }
  void PrimaryPageChanged(content::Page&) override { Cancel(); }
  void WebContentsDestroyed() override { Cancel(); }
  // A crashed page sends no cancel: its preview ends with it, not on reload.
  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus) override { Cancel(); }
  void OnProfileWillBeDestroyed(Profile*) override { Cancel(); }
 private:
  friend class content::WebContentsUserData<ThemePreviewOwner>;
  explicit ThemePreviewOwner(content::WebContents* contents)
      : content::WebContentsObserver(contents),
        content::WebContentsUserData<ThemePreviewOwner>(*contents) {
    Owners().insert(this);
  }
  base::WeakPtr<Profile> profile_;
  std::string epoch_, owner_;
  base::WeakPtr<BrowserWindowInterface> browser_;
  content::WeakDocumentPtr document_;
  base::ScopedObservation<Profile, ProfileObserver> observation_{this};
  base::WeakPtrFactory<ThemePreviewOwner> weak_{this};
  WEB_CONTENTS_USER_DATA_KEY_DECL();
};
WEB_CONTENTS_USER_DATA_KEY_IMPL(ThemePreviewOwner);
org::OrganizationService* Model(Profile* profile) {
  auto* owner = org::OrganizationProfileServiceFactory::GetForProfile(profile);
  auto* service = owner ? owner->model() : nullptr;
  return service && !service->blocked() && !service->pending() ? service : nullptr;
}
// The snapshot's `protected`, which only Tidy reads: a tab Tidy must leave
// loose because a shared address change for it, in a window of the profile,
// is not shown yet. Filing moves the record and never closes, unloads or
// navigates the page, so a window's close protections (IsLogicalEntryProtected:
// a load, sound, a download anywhere, a debugger, a split) and another
// window's readiness don't hold it: they emptied Tidy with five loose tabs in
// 761 ("Tidy needs at least two tabs outside folders.").
bool Protected(Profile* profile, const std::string& id) {
  for (auto* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetProfile() != profile ||
        browser->GetType() != BrowserWindowInterface::TYPE_NORMAL) continue;
    auto* controller = aux::AuxOrganizationWindowController::FromBrowser(browser);
    if (controller && controller->HasPendingSharedUpdate(id)) return true;
  }
  return false;
}
base::DictValue Snapshot(Profile* profile, BrowserWindowInterface* browser) {
  auto* service = Model(profile);
  auto* controller = aux::AuxOrganizationWindowController::FromBrowser(browser);
  if (!Admitted(profile) || !service || !browser || browser->GetProfile() != profile ||
      !controller || !controller->ready()) return Failure(l10n_util::GetStringUTF8(IDS_AUX_FEATURE_TABS_RESTORING));
  const auto& snapshot = service->snapshot();
  const auto space = controller->ActiveSpaceId();
  const int account = profile->GetPrefs()->GetInteger("aux.account_id");
  if (account < 0 || space.empty()) return Failure(l10n_util::GetStringUTF8(IDS_AUX_FEATURE_CONNECT_PROVIDER));
  base::ListValue tabs, folders;
  for (const auto& [id, entry] : snapshot.entries) {
    if (entry.archived || org::ScopeSpace(entry.space_id) != space) continue;
    base::DictValue row;
    row.Set("id", id); row.Set("title", entry.title);
    row.Set("parentId", entry.parent_id); row.Set("spaceId", org::IsPin(entry) ? std::string() : entry.space_id);
    if (entry.kind == org::EntryKind::kFolder) { folders.Append(std::move(row)); continue; }
    row.Set("url", entry.current_url); row.Set("pinned", org::IsPin(entry));
    row.Set("protected", Protected(profile, id));
    tabs.Append(std::move(row));
  }
  return base::DictValue().Set("success", true).Set("accountId", account)
      .Set("ownerGeneration", aux::GetProfileCookieBindingEpoch(profile))
      .Set("revision", base::NumberToString(snapshot.revision))
      .Set("windowId", browser->GetSessionID().id()).Set("spaceId", space)
      .Set("tabs", std::move(tabs)).Set("folders", std::move(folders));
}
base::DictValue RemoteTabFolders(Profile* profile) {
  base::ListValue folders, memberships;
  if (!profile || profile->IsOffTheRecord() || !Admitted(profile)) {
    return {};
  }
  const auto* owner =
      org::OrganizationProfileServiceFactory::GetForProfileIfExists(profile);
  const auto* model = owner && owner->phase() == org::PersistenceMachine::Phase::kReady
                          ? owner->model()
                          : nullptr;
  if (!model || model->blocked()) {
    return {};
  }

  const auto& snapshot = model->snapshot();
  std::vector<const org::Space*> spaces;
  for (const auto& [id, space] : snapshot.spaces)
    spaces.push_back(&space);
  std::ranges::sort(spaces, {}, &org::Space::order);
  const org::ChildIndex children(snapshot, /*archived=*/false);
  const auto add_folders = [&](auto&& self, const std::string& space,
                               const std::string& parent) -> void {
    for (const auto& id : children.Of(space, parent)) {
      const auto& entry = snapshot.entries.at(id);
      if (entry.kind != org::EntryKind::kFolder)
        continue;
      base::DictValue row;
      row.Set("id", id);
      row.Set("title", entry.title);
      if (!parent.empty())
        row.Set("parentId", parent);
      folders.Append(std::move(row));
      self(self, space, id);
    }
  };
  for (const auto* space : spaces)
    add_folders(add_folders, space->id, {});

  // Use the same browser tab IDs as chrome.tabs.query, even when two
  // documents have the same URL or live in different windows.
  for (auto* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetProfile() != profile || !browser->GetTabStripModel())
      continue;
    for (auto* tab : *browser->GetTabStripModel()) {
      auto* contents = tab->GetContents();
      if (!contents || contents->GetBrowserContext() != profile ||
          aux::ghost::IsGhost(contents))
        continue;
      const auto logical = aux::GetRememberedPinnedTabEntryId(*contents);
      if (!logical)
        continue;
      const auto entry = snapshot.entries.find(*logical);
      if (entry == snapshot.entries.end() || entry->second.archived ||
          entry->second.kind != org::EntryKind::kTab ||
          org::IsPin(entry->second) || entry->second.parent_id.empty()) {
        continue;
      }
      const int tab_id = extensions::ExtensionTabUtil::GetTabId(contents);
      if (tab_id >= 0) {
        memberships.Append(base::DictValue()
                               .Set("tabId", tab_id)
                               .Set("folderId", entry->second.parent_id));
      }
    }
  }
  return base::DictValue().Set("folders", std::move(folders))
      .Set("memberships", std::move(memberships));
}
}  // namespace
void CancelAuxThemePreviewsForProfile(Profile* profile) {
  // Cancel does not mutate this registry, unlike a WebContents destruction.
  std::vector<base::WeakPtr<ThemePreviewOwner>> owners;
  for (auto* owner : ThemePreviewOwner::Owners()) owners.push_back(owner->GetWeakPtr());
  for (const auto& owner : owners)
    if (owner && owner->profile() == profile) owner->Cancel();
}
void CancelAuxThemePreviewsForWindow(BrowserWindowInterface* browser) {
  std::vector<base::WeakPtr<ThemePreviewOwner>> owners;
  for (auto* owner : ThemePreviewOwner::Owners()) owners.push_back(owner->GetWeakPtr());
  for (const auto& owner : owners)
    if (owner && owner->browser() == browser) owner->Cancel();
}
namespace extensions {
AuxFeatureExpansionFunction::AuxFeatureExpansionFunction() = default;
AuxFeatureExpansionFunction::~AuxFeatureExpansionFunction() = default;
ExtensionFunction::ResponseAction AuxFeatureExpansionFunction::RunAux() {
  if (!util::IsTrustedAuxAgentExtension(extension()) || shutting_down_ || !Admitted(profile()))
    return RespondNow(Error("Aux profile authority unavailable"));
  const std::string_view method = std::string_view(name()).substr(22);
  auto* sender = GetSenderWebContents();
  auto* browser = CallerWindow(sender);
  const base::DictValue* request = args().size() == 1 && args()[0].is_dict() ? &args()[0].GetDict() : nullptr;
  // The bindings pass an omitted optional argument as null, so "no arguments" is an empty list or one null.
  const bool no_arguments = args().empty() || (args().size() == 1 && args()[0].is_none());
  if (method == "getShortcutProfile" || method == "exportShortcutProfile" ||
      method == "importShortcutProfile" || method == "resetShortcutProfile") {
    if (!SettingsDocument(sender, profile(), render_frame_host()))
      return RespondNow(Error("Live shortcut settings document required"));
    if (method == "getShortcutProfile" || method == "exportShortcutProfile") {
      if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
      return RespondNow(WithArguments(method == "getShortcutProfile"
          ? aux::GetShortcutProfile(profile()) : aux::ExportShortcutProfile(profile())));
    }
    if (!request || request->size() > (method == "importShortcutProfile" ? 3u : 2u))
      return RespondNow(Error("Current shortcut revision required"));
    for (const auto [key, value] : *request)
      if (key != "ownerGeneration" && key != "revision" &&
          !(method == "importShortcutProfile" && key == "mappings"))
        return RespondNow(Error("Unknown shortcut request field"));
    const auto* owner = request->FindString("ownerGeneration");
    const auto* revision = request->FindString("revision");
    if (!owner || !revision || owner->size() > 128 || revision->size() > 128)
      return RespondNow(Error("Current shortcut revision required"));
    if (method == "resetShortcutProfile")
      return RespondNow(WithArguments(aux::ResetShortcutProfile(profile(), *owner, *revision)));
    const auto* mappings = request->FindDict("mappings");
    if (!mappings || mappings->size() > 128) return RespondNow(Error("Invalid shortcut mappings"));
    return RespondNow(WithArguments(aux::ImportShortcutProfile(profile(), *owner, *revision, *mappings)));
  }
  if (method == "getRoutingState") {
    if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    return RespondNow(WithArguments(aux::routing::GetState(profile())));
  }
  if (method == "setRoutingRules") {
    if (!SettingsDocument(sender, profile(), render_frame_host())) return RespondNow(Error("Live routing settings document required"));
    const auto* revision = request ? request->FindString("revision") : nullptr;
    const auto* configuration = request ? request->FindDict("configuration") : nullptr;
    if (!revision || !configuration) return RespondNow(Error("Routing revision and configuration required"));
    return RespondNow(WithArguments(aux::routing::ReplaceRules(profile(), *revision, *configuration)));
  }
  if (method == "testRoutingUrl" || method == "routeBrowserLink") {
    if (!request) return RespondNow(Error("Routing request required"));
    aux::routing::Intent intent;
    if (const auto* url = request->FindString("url")) intent.url = GURL(*url);
    if (method == "testRoutingUrl") {
      intent.authority = aux::routing::Authority::kExternal;
      return RespondNow(WithArguments(aux::routing::Resolve(profile(), intent)));
    }
    const auto* bound = request->FindString("boundProfileId");
    const auto* operation = request->FindString("operation");
    if (!bound || *bound != aux::GetProfileId(profile()) || !operation)
      return RespondNow(Error("Current authenticated profile binding required"));
    if (*operation == "list") {
      std::string display_name = *bound;
      if (auto* manager = g_browser_process->profile_manager())
        if (auto* entry = manager->GetProfileAttributesStorage().GetProfileAttributesWithPath(profile()->GetPath()))
          display_name = base::UTF16ToUTF8(entry->GetName());
      base::ListValue spaces;
      auto* model = Model(profile());
      if (model) for (const auto& [id, space] : model->snapshot().spaces)
        spaces.Append(base::DictValue().Set("id", id).Set("name", space.name));
      return RespondNow(WithArguments(base::DictValue().Set("ok", true).Set("profile",
        base::DictValue().Set("id", *bound).Set("name", display_name)
          .Set("spacesReady", !!model).Set("spaces", std::move(spaces)))));
    }
    if (const auto* target = request->FindString("profile")) intent.profile = *target;
    if (const auto* space = request->FindString("space")) intent.space = *space;
    intent.authority = aux::routing::Authority::kCurrentProfile;
    if (*operation == "resolve") return RespondNow(WithArguments(aux::routing::Resolve(profile(), intent)));
    if (*operation != "open") return RespondNow(Error("Unknown routing operation"));
    pending_generation_ = aux::GetProfileCookieBindingEpoch(profile());
    aux::routing::Open(profile(), std::move(intent),
      base::BindOnce(&AuxFeatureExpansionFunction::DidRoute, this));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  if (method == "getOrganizationSettings" || method == "setOrganizationCleanupPolicy") {
    auto* service = Model(profile());
    if (!service) return RespondNow(WithArguments(Failure(l10n_util::GetStringUTF8(IDS_AUX_FEATURE_ORGANIZATION_RESTORING))));
    const auto generation = aux::GetProfileCookieBindingEpoch(profile());
    if (method == "getOrganizationSettings") {
      if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
      const auto& snapshot = service->snapshot();
      base::ListValue spaces;
      for (const auto& [id, space] : snapshot.spaces) {
        auto row = base::DictValue().Set("id", id).Set("name", space.name)
          .Set("icon", space.icon).Set("order", static_cast<int>(space.order));
        if (const auto color = aux_theme::SpaceColor(profile(), id))
          row.Set("color", base::StringPrintf("#%02x%02x%02x", SkColorGetR(*color),
                                              SkColorGetG(*color), SkColorGetB(*color)));
        spaces.Append(std::move(row));
      }
      base::Value scope;
      if (snapshot.cleanup_space_ids) {
        base::ListValue ids;
        for (const auto& id : *snapshot.cleanup_space_ids) ids.Append(id);
        scope = base::Value(std::move(ids));
      }
      return RespondNow(WithArguments(base::DictValue().Set("success", true)
        .Set("ownerGeneration", generation).Set("revision", base::NumberToString(snapshot.revision))
        .Set("spaces", std::move(spaces))
        .Set("cleanup", base::DictValue().Set("enabled", snapshot.cleanup_enabled)
          .Set("inactivityHours", static_cast<int>(snapshot.cleanup_inactivity_hours))
          .Set("spaceIds", std::move(scope)))));
    }
    const auto enabled = request ? request->FindBool("enabled") : std::nullopt;
    const auto hours = request ? request->FindInt("inactivityHours") : std::nullopt;
    const auto* owner = request ? request->FindString("ownerGeneration") : nullptr;
    const auto* expected = request ? request->FindString("expectedRevision") : nullptr;
    const auto revision = expected ? org::ParseCanonicalUint64(*expected) : std::nullopt;
    if (!SettingsDocument(sender, profile(), render_frame_host()) || !browser || browser->GetProfile() != profile() || !enabled || !hours ||
        *hours < 1 || static_cast<uint64_t>(*hours) > org::kMaxCleanupHours || !owner || *owner != generation || !revision)
      return RespondNow(Error("Current cleanup settings required"));
    pending_document_ = sender->GetPrimaryMainFrame()->GetWeakDocumentPtr();
    pending_browser_ = browser->GetWeakPtr(); pending_generation_ = generation;
    org::Command command; command.action = org::Action::kSetCleanupPolicy;
    command.value = *enabled; command.index = *hours;
    // Older settings callers change enabled/days without broadening a saved scope.
    command.space_ids = service->snapshot().cleanup_space_ids;
    if (const auto* scope = request->Find("spaceIds")) {
      if (scope->is_none()) {
        command.space_ids.reset();
      } else {
        if (!scope->is_list() || scope->GetList().size() > org::kMaxSpaces)
          return RespondNow(Error("Valid cleanup Spaces required"));
        command.space_ids.emplace();
        for (const auto& id : scope->GetList()) {
          if (!id.is_string()) return RespondNow(Error("Valid cleanup Space ID required"));
          command.space_ids->push_back(id.GetString());
        }
      }
    }
    org::Context context{service->snapshot().profile_id, generation, *revision,
      base::Uuid::GenerateRandomV4().AsLowercaseString()};
    service->Execute(std::move(context), std::move(command),
      base::BindOnce(&AuxFeatureExpansionFunction::DidCommit, this));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  if (method == "listRecentFiles" || method == "prepareDownloadRename" ||
      method == "applyDownloadRename" || method == "undoDownloadRename" ||
      method == "dragRecentFile" || method == "revealRecentFile" || method == "togglePictureInPicture") {
    const auto* generation = request ? request->FindString("generation") : nullptr;
    const auto context = GetAuxCommandContext(sender);
    const auto* current = context.FindString("generation");
    const bool profile_matches =
        browser &&
        (browser->GetProfile() == profile() ||
         (method == "togglePictureInPicture" &&
          browser->GetProfile()->IsOffTheRecord() &&
          browser->GetProfile()->GetOriginalProfile() == profile()));
    if (!sender || !profile_matches || !generation || !current ||
        *generation != *current || !context.FindBool("success").value_or(false))
      return RespondNow(WithArguments(Failure(l10n_util::GetStringUTF8(IDS_AUX_FEATURE_CONTEXT_EXPIRED))));
    if (method == "listRecentFiles") {
      InitializeAuxLocalFeatureOwners(profile());
      auto result = aux::files::ListRecentFiles(profile());
      return RespondNow(WithArguments(std::move(result)));
    }
    if (method == "togglePictureInPicture") {
      if (!user_gesture()) return RespondNow(Error("A user gesture is required"));
      return RespondNow(WithArguments(ToggleAuxVideoPictureInPicture(browser->GetTabStripModel()->GetActiveWebContents())));
    }
    const auto* download = request->FindString("downloadId");
    if (method == "dragRecentFile" || method == "revealRecentFile") {
      if (!download || !user_gesture()) return RespondNow(Error("File selection and user gesture required"));
      return RespondNow(WithArguments(method == "dragRecentFile"
        ? aux::files::DragRecentDownload(profile(), *download, sender->GetNativeView())
        : aux::files::RevealRecentFile(profile(), *download)));
    }
    pending_document_ = sender->GetPrimaryMainFrame()->GetWeakDocumentPtr();
    pending_browser_ = browser->GetWeakPtr();
    pending_generation_ = aux::GetProfileCookieBindingEpoch(profile());
    if (method == "prepareDownloadRename" && download) {
      aux::files::PrepareDownloadRename(profile(), *download,
        base::BindOnce(&AuxFeatureExpansionFunction::DidFeatureResult, this));
    } else if (method == "applyDownloadRename" && request->FindString("capability") && request->FindString("stem")) {
      aux::files::ApplyDownloadRename(profile(), *request->FindString("capability"), *request->FindString("stem"),
        base::BindOnce(&AuxFeatureExpansionFunction::DidFeatureResult, this));
    } else if (method == "undoDownloadRename" && request->FindString("receiptId")) {
      aux::files::UndoDownloadRename(profile(), *request->FindString("receiptId"),
        base::BindOnce(&AuxFeatureExpansionFunction::DidFeatureResult, this));
    } else return RespondNow(Error("Valid file operation required"));
    return did_respond() ? AlreadyResponded() : RespondLater();
  }
  if (method == "getTabMentionSpaces" || method == "captureTabMentionSpace") {
    if (!SettingsDocument(sender, profile(), render_frame_host()))
      return RespondNow(Error("Live Aux composer document required"));
    if (method == "getTabMentionSpaces") {
      if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
      return RespondNow(WithArguments(GetAuxTabMentionSpaces(sender)));
    }
    if (args().size() != 1 || !request)
      return RespondNow(Error("Explicit Space selection required"));
    return RespondNow(WithArguments(CaptureAuxTabMentionSpace(sender, *request)));
  }
  if (method == "getOrganizationSnapshot") {
    if (request && request->FindBool("remoteTabs").value_or(false)) {
      if (request->size() != 1 || !is_from_service_worker() ||
          !util::IsTrustedAuxAgentExtension(extension())) {
        return RespondNow(Error("The installed Aux worker is required"));
      }
      return RespondNow(WithArguments(RemoteTabFolders(profile())));
    }
    if (no_arguments)
      return RespondNow(WithArguments(Snapshot(profile(), browser)));
    const auto* token = request ? request->FindString("scopeToken") : nullptr;
    if (!token || request->size() != 1 || token->size() > 128)
      return RespondNow(Error("Choose a native Tidy scope first"));
    browser = GetAuxTidyScopeBrowser(profile(), *token);
    if (!browser) return RespondNow(WithArguments(Failure(l10n_util::GetStringUTF8(IDS_AUX_TIDY_SPACE_CHANGED))));
    return RespondNow(WithArguments(ConstrainAuxTidySnapshot(profile(), *token, Snapshot(profile(), browser))));
  }
  if (method == "rebindTabReference") {
    if (!request || !is_from_service_worker() || !util::IsTrustedAuxAgentExtension(extension()))
      return RespondNow(Error("The installed Aux worker is required"));
    // `{active: true, windowId?}`: the owner's active tab, for attachActiveBrowserTab().
    if (request->FindBool("active").value_or(false)) {
      return RespondNow(WithArguments(
          CaptureActiveAuxTabReferenceForProfile(profile(), request->FindInt("windowId"))));
    }
    // `{named: true, targetId}`: one of the owner's open tabs the agent named
    // (attachBrowserTab of a listed tab), which the daemon allowed by the
    // chat's access mode before the worker asks.
    if (request->FindBool("named").value_or(false)) {
      const auto* target_id = request->FindString("targetId");
      if (request->size() != 2 || !target_id)
        return RespondNow(WithArguments(Failure("Invalid tab reference.")));
      return RespondNow(WithArguments(
          CaptureNamedAuxTabReferenceForProfile(profile(), *target_id)));
    }
    return RespondNow(WithArguments(RebindAuxTabReferenceForProfile(profile(), *request)));
  }
  if (method == "captureTabReferences" || method == "validateTabReferences") {
    const auto* references = request ? request->FindList("references") : nullptr;
    if (request && request->contains("origin")) {
      // MessageSender selectors are checked against native state; they never
      // establish a profile or confer authority on another extension/document.
      if (sender || !is_from_service_worker() || !references || references->size() > 64 ||
          !util::IsTrustedAuxAgentExtension(aux::kAgentExtensionId, profile()))
        return RespondNow(Error("The installed Aux worker and original page are required"));
      for (const auto [key, value] : *request)
        if (key != "origin" && key != "references" && key != "ownerGeneration")
          return RespondNow(Error("Unexpected origin reference field"));
      const auto* origin = request->FindDict("origin");
      const auto tab_id = origin ? origin->FindInt("tabId") : std::nullopt;
      const auto window_id = origin ? origin->FindInt("windowId") : std::nullopt;
      const auto* document_id = origin ? origin->FindString("documentId") : nullptr;
      if (!origin || origin->size() != 3 || !tab_id || *tab_id < 0 || !window_id ||
          !document_id || document_id->empty() || document_id->size() > 64)
        return RespondNow(Error("An exact original tab, window and document are required"));
      content::WebContents* page = nullptr;
      for (auto* candidate : GetAllBrowserWindowInterfaces()) {
        if (candidate->GetProfile() != profile() || candidate->GetSessionID().id() != *window_id) continue;
        auto* tabs = candidate->GetTabStripModel();
        if (!tabs) continue;
        for (int i = 0; i < tabs->count(); ++i) {
          auto* current = tabs->GetWebContentsAt(i);
          if (aux::ghost::IsGhost(current)) continue;
          if (ExtensionTabUtil::GetTabId(current) == *tab_id) { page = current; break; }
        }
      }
      auto* frame = page ? page->GetPrimaryMainFrame() : nullptr;
      if (!page || page->IsBeingDestroyed() || !frame || frame->IsErrorDocument() ||
          page->GetController().GetPendingEntry() || !page->GetLastCommittedURL().SchemeIsHTTPOrHTTPS() ||
          ExtensionApiFrameIdMap::GetDocumentId(frame).ToString() != *document_id)
        return RespondNow(WithArguments(Failure(l10n_util::GetStringUTF8(IDS_AUX_FEATURE_REMIX_PAGE_CHANGED))));
      const auto epoch = aux::GetProfileCookieBindingEpoch(profile());
      const auto* expected = request->FindString("ownerGeneration");
      if (request->contains("ownerGeneration") && (!expected || *expected != epoch))
        return RespondNow(WithArguments(Failure(l10n_util::GetStringUTF8(IDS_AUX_FEATURE_REMIX_PROFILE_CHANGED))));
      if (method == "captureTabReferences" &&
          (!user_gesture() || !references->empty() || expected))
        return RespondNow(WithArguments(Failure(l10n_util::GetStringUTF8(IDS_AUX_FEATURE_REMIX_CLICK_AGAIN))));
      auto target = content::DevToolsAgentHost::GetOrCreateFor(page);
      const auto url = page->GetLastCommittedURL().spec();
      base::DictValue result;
      if (method == "captureTabReferences") {
        base::ListValue one;
        one.Append(base::DictValue().Set("targetId", target->GetId()).Set("url", url));
        result = CaptureAuxTabReferences(page, one);
      } else if (!references->empty()) {
        result = ValidateAuxTabReferencesForProfile(profile(), *references);
      } else {
        result.Set("success", true);
      }
      if (!result.FindBool("success").value_or(false)) return RespondNow(WithArguments(std::move(result)));
      result.Set("ownerGeneration", epoch);
      result.Set("targetId", target->GetId());
      result.Set("url", url);
      return RespondNow(WithArguments(std::move(result)));
    }
    if (!references || args().size() != 1 || (method == "captureTabReferences" && !sender))
      return RespondNow(Error("Live composer and tab references required"));
    if (!sender) return RespondNow(WithArguments(ValidateAuxTabReferencesForProfile(profile(), *references)));
    return RespondNow(WithArguments(method == "captureTabReferences"
      ? CaptureAuxTabReferences(sender, *references) : ValidateAuxTabReferences(sender, *references)));
  }
  if (method == "getFramePresentation" || method == "setFramePresentation") {
    auto* prefs = profile()->GetPrefs();
    if (method == "setFramePresentation") {
      if (!SettingsDocument(sender, profile(), render_frame_host())) return RespondNow(Error("Live appearance settings required"));
      if (!request) return RespondNow(Error("Frame settings required"));
      for (const auto [key, pref] : {std::pair{"sidebarNavigation", "aux.sidebar_navigation_enabled"},
                                    std::pair{"minimal", "aux.minimal_ui_enabled"}, std::pair{"peekLinks", "aux.peek_links_enabled"},
                                    std::pair{"peekShiftClick", "aux.peek_shift_click_enabled"},
                                    std::pair{"peekOtherSites", "aux.peek_other_sites_enabled"},
                                    std::pair{"pullToRefresh", "aux.pull_to_refresh_enabled"},
                                    std::pair{"littleAuxLinks", "aux.little_aux_links_enabled"}}) {
        if (auto value = request->FindBool(key)) {
          if (prefs->IsManagedPreference(pref)) return RespondNow(Error("This setting is managed"));
        } else if (request->Find(key)) return RespondNow(Error("Boolean required"));
      }
      // Where the sidebar's address field sits: "top" or "tabs".
      constexpr char kAddressPosition[] = "aux.sidebar_address_position";
      const auto* address = request->FindString("addressPosition");
      if (address) {
        if (*address != "top" && *address != "tabs") return RespondNow(Error("addressPosition must be top or tabs"));
        if (prefs->IsManagedPreference(kAddressPosition)) return RespondNow(Error("This setting is managed"));
      } else if (request->Find("addressPosition")) return RespondNow(Error("addressPosition must be top or tabs"));
      for (const auto [key, pref] : {std::pair{"sidebarNavigation", "aux.sidebar_navigation_enabled"},
                                    std::pair{"minimal", "aux.minimal_ui_enabled"},
                                    std::pair{"littleAuxLinks", "aux.little_aux_links_enabled"}})
        if (auto value = request->FindBool(key)) prefs->SetBoolean(pref, *value);
      // Peek's and the page's settings are the browser's, the same in every Space.
      for (const auto [key, pref] : {std::pair{"peekLinks", "aux.peek_links_enabled"},
                                    std::pair{"peekShiftClick", "aux.peek_shift_click_enabled"},
                                    std::pair{"peekOtherSites", "aux.peek_other_sites_enabled"},
                                    std::pair{"pullToRefresh", "aux.pull_to_refresh_enabled"}})
        if (auto value = request->FindBool(key))
          aux::shared_browser_settings::MirrorPreference(profile(), pref, base::Value(*value));
      if (address) prefs->SetString(kAddressPosition, *address);
    } else if (!args().empty()) return RespondNow(Error("This method takes no arguments"));
    return RespondNow(WithArguments(base::DictValue().Set("success", true)
      .Set("sidebarNavigation", prefs->GetBoolean("aux.sidebar_navigation_enabled"))
      .Set("minimal", prefs->GetBoolean("aux.minimal_ui_enabled"))
      .Set("peekLinks", prefs->GetBoolean("aux.peek_links_enabled"))
      .Set("peekShiftClick", prefs->GetBoolean("aux.peek_shift_click_enabled"))
      .Set("peekOtherSites", prefs->GetBoolean("aux.peek_other_sites_enabled"))
      .Set("pullToRefresh", prefs->GetBoolean("aux.pull_to_refresh_enabled"))
      .Set("littleAuxLinks", prefs->GetBoolean("aux.little_aux_links_enabled"))
      .Set("addressPosition", prefs->GetString("aux.sidebar_address_position") == "tabs" ? "tabs" : "top")));
  }
  if (method == "getThemeState") {
    const bool for_space = AsksForSpace(request);
    if (!no_arguments && !(for_space && request->size() == 1))
      return RespondNow(Error("This method takes no arguments, or {scope: 'space'}"));
    const std::string space = for_space ? OwnThemeSpace(profile(), browser) : std::string();
    return RespondNow(WithArguments(space.empty() ? aux_theme::GetState(profile()) : SpaceThemeState(profile(), space)));
  }
  if (!SettingsDocument(sender, profile(), render_frame_host()) || !browser || browser->GetProfile() != profile())
    return RespondNow(Error("Live Appearance document required"));
  ThemePreviewOwner::CreateForWebContents(sender);
  const auto binding = ThemePreviewOwner::FromWebContents(sender)->Bind(profile());
  if (!binding) return RespondNow(Error("Theme preview context changed"));
  const auto owner = *binding;
  const auto* revision = request ? request->FindString("revision") : nullptr;
  const auto* tokens = request ? request->FindDict("tokens") : nullptr;
  // The theme of the window's own Space: shown while it is dragged, saved as it
  // is let go, given up (the Space follows the default again) on reset. These
  // are the native picker's own Space calls; the Settings document check above
  // still holds.
  if (AsksForSpace(request)) {
    const std::string space = OwnThemeSpace(profile(), browser);
    // This document's preview is its own (owner), so it ends exactly the one
    // it started, whichever Space the window shows by now; leaving or closing
    // the document ends it too (ThemePreviewOwner::Cancel).
    if (space.empty()) {
      aux_theme::Cancel(profile(), owner);
      return RespondNow(WithArguments(Failure("This Space now uses the default theme. Appearance shows it again.")));
    }
    if (method == "cancelTheme") {
      aux_theme::Cancel(profile(), owner);
      return RespondNow(WithArguments(SpaceThemeState(profile(), space)));
    }
    if (method == "previewTheme" && tokens) {
      if (!aux_theme::PreviewSpaceTokens(profile(), owner, space, *tokens))
        return RespondNow(WithArguments(Failure("Those colors can’t be shown.")));
      return RespondNow(WithArguments(SpaceThemeState(profile(), space)));
    }
    if (method == "applyTheme" && tokens) {
      std::optional<base::DictValue> saved = tokens->Clone();
      if (!aux_theme::CanSaveTokens(profile(), saved))
        return RespondNow(WithArguments(Failure("Those colors can’t be saved.")));
      aux_theme::Cancel(profile(), owner);
      if (!aux_theme::SaveTokens(profile(), space, std::move(saved)))
        return RespondNow(WithArguments(Failure("Could not save this Space’s theme.")));
      return RespondNow(WithArguments(SpaceThemeState(profile(), space)));
    }
    if (method == "resetTheme") {
      aux_theme::Cancel(profile(), owner);
      if (!aux_theme::SaveTokens(profile(), space, std::nullopt))
        return RespondNow(WithArguments(Failure("Could not return this Space to the default theme.")));
      return RespondNow(WithArguments(aux_theme::GetState(profile())));
    }
  }
  if (method == "cancelTheme" && no_arguments)
    return RespondNow(WithArguments(aux_theme::Cancel(profile(), owner)));
  if (!request) return RespondNow(Error("Theme request required"));
  if (method == "exportThemePreset" && tokens)
    return RespondNow(WithArguments(aux_theme::ExportPreset(profile(), *tokens)));
  if (!revision) return RespondNow(Error("Current theme revision required"));
  if (method == "previewTheme" && tokens)
    return RespondNow(WithArguments(aux_theme::Preview(profile(), owner, *revision, *tokens)));
  if (method == "applyTheme" && tokens)
    return RespondNow(WithArguments(aux_theme::Apply(profile(), owner, *revision, *tokens)));
  if (method == "resetTheme")
    return RespondNow(WithArguments(aux_theme::Reset(profile(), owner, *revision)));
  if (const auto* preset_name = request->FindString("name"); method == "saveThemePreset" && tokens && preset_name) {
    const auto* replace_id = request->FindString("id");
    std::optional<size_t> insert_index;
    if (auto raw_index = request->FindInt("index"); raw_index && *raw_index >= 0)
      insert_index = static_cast<size_t>(*raw_index);
    return RespondNow(WithArguments(aux_theme::SavePreset(
        profile(), owner, *revision, *preset_name, *tokens,
        replace_id ? std::make_optional<std::string_view>(*replace_id) : std::nullopt,
        insert_index)));
  }
  if (const auto* id = request->FindString("id"); method == "deleteThemePreset" && id)
    return RespondNow(WithArguments(aux_theme::DeletePreset(profile(), owner, *revision, *id)));
  return RespondNow(Error("Invalid feature request"));
}
void AuxFeatureExpansionFunction::DidCommit(org::CommitResult result) {
  auto* sender = GetSenderWebContents();
  auto* frame = pending_document_.AsRenderFrameHostIfValid();
  if (shutting_down_ || !sender || !frame || sender->GetPrimaryMainFrame() != frame ||
      !pending_browser_ || pending_browser_->GetProfile() != profile() ||
      aux::GetProfileCookieBindingEpoch(profile()) != pending_generation_) {
    Respond(WithArguments(Failure(l10n_util::GetStringUTF8(IDS_AUX_FEATURE_REVIEW_SETTLED_CHANGED))));
    return;
  }
  const bool success = result.error == org::Error::kNone || result.error == org::Error::kReplay;
  base::DictValue response;
  response.Set("success", success); response.Set("revision", base::NumberToString(result.revision));
  if (!result.undo_token.empty()) response.Set("undoToken", result.undo_token);
  if (!success) response.Set("error", "The changes could not be saved. Previous organization is retained.");
  Respond(WithArguments(std::move(response)));
}
void AuxFeatureExpansionFunction::DidFeatureResult(base::DictValue result) {
  auto* sender = GetSenderWebContents();
  auto* frame = pending_document_.AsRenderFrameHostIfValid();
  if (shutting_down_ || !sender || !frame || sender->GetPrimaryMainFrame() != frame ||
      !pending_browser_ || pending_browser_->GetProfile() != profile() ||
      aux::GetProfileCookieBindingEpoch(profile()) != pending_generation_) {
    Respond(WithArguments(Failure(l10n_util::GetStringUTF8(IDS_AUX_FEATURE_RECENT_FILES_CHECK))));
    return;
  }
  const int account = profile()->GetPrefs()->GetInteger("aux.account_id");
  if (account >= 0) result.Set("accountId", account);
  Respond(WithArguments(std::move(result)));
}
void AuxFeatureExpansionFunction::DidRoute(base::DictValue result) {
  if (shutting_down_ || !browser_context() ||
      aux::GetProfileCookieBindingEpoch(profile()) != pending_generation_) {
    Respond(WithArguments(Failure(l10n_util::GetStringUTF8(IDS_AUX_FEATURE_ROUTING_BINDING_CHANGED))));
    return;
  }
  Respond(WithArguments(std::move(result)));
}
void AuxFeatureExpansionFunction::OnBrowserContextShutdown() {
  shutting_down_ = true;
  if (browser_context()) CancelAuxThemePreviewsForProfile(profile());
  AuxFunction::OnBrowserContextShutdown();
}
}  // namespace extensions
