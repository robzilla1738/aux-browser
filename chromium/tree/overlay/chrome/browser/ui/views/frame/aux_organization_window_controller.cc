// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/common/pref_names.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/aux_preview/aux_ghost.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"
#include "chrome/grit/generated_resources.h"
#include "base/strings/string_number_conversions.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "extensions/common/constants.h"
#include "ui/base/l10n/l10n_util.h"
#include <algorithm>
#include <iterator>
#include <limits>
#include <tuple>
#include <utility>
#include "base/functional/bind.h"
#include "base/scoped_observation.h"
#include "base/logging.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/ref_counted.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "chrome/browser/ui/browser_init_state.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/browser_widget.h"
#include "base/uuid.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/ntp_prerender_service.h"
#include "chrome/browser/aux/profile_identity.h"
#include "components/prefs/pref_service.h"
#include "chrome/common/url_constants.h"
#include "chrome/common/webui_url_constants.h"
#include "content/public/common/url_constants.h"
#include "chrome/browser/ui/views/frame/aux_split_commands.h"
#include "chrome/browser/ui/views/frame/aux_tab_pictures.h"
#include "components/tabs/public/split_tab_data.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_tab_exclusion.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/ui/tabs/aux_bookmark_tab_representation.h"
#include "chrome/browser/ui/views/frame/aux_bookmarks_section.h"
#include "chrome/browser/ui/views/frame/aux_space_bookmarks.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_utils.h"
#include "chrome/browser/ui/views/frame/aux_closed_new_tab_archive.h"
#include "chrome/browser/ui/views/frame/aux_live_folders.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "base/containers/flat_set.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/media/webrtc/media_capture_devices_dispatcher.h"
#include "chrome/browser/media/webrtc/media_stream_capture_indicator.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/resource_coordinator/tab_lifecycle_unit_external.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/sessions/session_restore.h"
#include "chrome/browser/sessions/session_service_factory.h"
#include "chrome/browser/ui/aux/page_identity.h"
#include "chrome/browser/ui/browser_window/public/browser_window_features.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/tabs/aux_chat_tab_association.h"
#include "chrome/browser/ui/tabs/aux_organization_pin_adapter.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/browser/ui/tabs/aux_reopened_tab.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_delegate.h"
#include "ui/base/models/list_selection_model.h"
#include "chrome/browser/ui/tabs/tab_strip_user_gesture_details.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state_controller.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "components/sessions/content/session_tab_helper.h"
#include "content/public/browser/download_manager.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents_observer.h"
#include "components/favicon/content/content_favicon_driver.h"
#include "components/favicon/core/favicon_driver_observer.h"
namespace aux {
namespace {
organization::OrganizationService* Organization(BrowserWindowInterface* browser) {
  if (!browser) return nullptr;
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(browser->GetProfile());
  return owner ? owner->model() : nullptr;
}
// Native NTP authority is the actual enabled manifest/transferred prerender,
// not a hostname/title guess. Persist its stable browser URL so a later view
// resolves through that profile's current override/account. Other pages remain
// distinct logical tabs even when their URLs are equal.
GURL LogicalTabUrl(content::WebContents& contents, bool allow_visible = false) {
  const GURL committed = contents.GetLastCommittedURL();
  auto* profile = Profile::FromBrowserContext(contents.GetBrowserContext());
  if (IsNtpPrerenderContents(&contents) &&
      (committed.is_empty() || committed == GURL(chrome::kChromeUINewTabURL) ||
       IsEligibleNtpPrerenderUrl(profile, committed)))
    return GURL(chrome::kChromeUINewTabURL);
  const GURL& url = committed.is_valid() || !allow_visible
                       ? committed
                       : contents.GetVisibleURL();
  return IsAuxLibraryPage(url) && IsPlacedAuxLibraryTab(contents)
             ? AuxLibraryTabURL(url)
             : url;
}

// A launch URL with placement also keeps a reopened tab in Tabs after it has
// navigated away and back. Older records in user folders show the same intent.
bool IsPlacedLibraryEntry(const organization::Entry& entry) {
  return HasAuxLibraryTabPlacement(GURL(entry.launch_url)) ||
         HasAuxLibraryTabPlacement(GURL(entry.current_url)) ||
         !entry.parent_id.empty() || entry.keep_in_space ||
         organization::IsPin(entry);
}

bool IsNewTabPage(content::WebContents& contents) {
  return LogicalTabUrl(contents, /*allow_visible=*/true) ==
         GURL(chrome::kChromeUINewTabURL);
}
std::vector<organization::Command> NavigationCommands(const organization::Entry& entry,
                                                     content::WebContents& contents) {
  std::vector<organization::Command> commands;
  const GURL url = LogicalTabUrl(contents);
  if (url.is_valid() && url.spec() != entry.current_url) {
    organization::Command command; command.action = organization::Action::kUpdateTabUrl;
    command.id = entry.id; command.url = url.spec(); commands.push_back(std::move(command));
  }
  // User-renamed titles are retained; URL commits do not silently rename them.
  return commands;
}
}  // namespace
class AuxOrganizationWindowController::PageObserver final
    : public content::WebContentsObserver,
      public favicon::FaviconDriverObserver {
 public:
  PageObserver(content::WebContents* contents, base::WeakPtr<AuxOrganizationWindowController> owner,
               tabs::TabHandle handle, bool ghost = false)
      : content::WebContentsObserver(contents), owner_(owner), handle_(handle), ghost_(ghost) {
    if (auto* driver = favicon::ContentFaviconDriver::FromWebContents(contents))
      favicon_.Observe(driver);
  }
  // The favicon driver goes with its page; the observation must not outlive it.
  void WebContentsDestroyed() override { favicon_.Reset(); }
  // Live row state: loading, sound, crashes and icons repaint only this row
  // when tracked, avoiding a full-window sidebar rebuild per page event.
  void PageChanged() {
    if (!owner_) return;
    if (ghost_) owner_->Notify();
    else owner_->PageStateChanged(handle_);
  }
  void DidStartLoading() override { PageChanged(); }
  void OnAudioStateChanged(bool) override { PageChanged(); }
  void DidUpdateAudioMutingState(bool) override { PageChanged(); }
  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus) override {
    PageChanged();
  }
  void OnFaviconUpdated(favicon::FaviconDriver*, NotificationIconType, const GURL&,
                        bool, const gfx::Image&) override {
    PageChanged();
  }
  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    if (!owner_ || !navigation->HasCommitted() || !navigation->IsInPrimaryMainFrame()) return;
    if (ghost_) owner_->Notify();
    else owner_->NavigationCommitted(handle_);
  }
  void PrimaryPageChanged(content::Page&) override {
    if (!owner_) return;
    if (ghost_) owner_->Notify();
    else owner_->DocumentChanged(handle_);
  }
  void DidStopLoading() override {
    if (!owner_) return;
    if (ghost_) owner_->Notify();
    else owner_->TitleChanged(handle_);
  }
  void TitleWasSet(content::NavigationEntry*) override {
    if (!owner_) return;
    if (ghost_) owner_->Notify();
    else owner_->TitleChanged(handle_);
  }
  void AboutToBeDiscarded(content::WebContents* replacement) override {
    if (ghost_ || !owner_ || !owner_->Current() || !web_contents() || !replacement ||
        web_contents()->GetBrowserContext() != owner_->profile_ ||
        replacement->GetBrowserContext() != owner_->profile_) return;
    // This is Chromium's actual replacement for this exact native tab, before
    // publication. Retain its draft identity and logical membership, not a
    // different window's view or a URL-matched record.
    PageIdentity::Transfer(web_contents(), replacement);
    if (IsPlacedAuxLibraryTab(*web_contents()))
      MarkAuxLibraryTab(*replacement);
    if (auto id = GetRememberedPinnedTabEntryId(*web_contents()))
      RememberPinnedTabEntryId(*replacement, *id);
    if (auto url = GetRememberedPinnedTabEntryUrl(*web_contents()))
      RememberPinnedTabEntryUrl(*replacement, *url);
  }
 private:
  base::WeakPtr<AuxOrganizationWindowController> owner_;
  tabs::TabHandle handle_;
  bool ghost_ = false;
  base::ScopedObservation<favicon::FaviconDriver, favicon::FaviconDriverObserver> favicon_{this};
};
struct AuxOrganizationWindowController::AutomaticArchive {
  using Target = std::tuple<base::WeakPtr<AuxOrganizationWindowController>,
                            tabs::TabHandle, std::string, std::string, std::string>;
  AutomaticArchive();
  ~AutomaticArchive();
  organization::Entry original;
  std::string operation_id, generation;
  base::WeakPtr<Profile> profile;
  std::unique_ptr<ScopedProfileKeepAlive> profile_lifetime;
  std::vector<Target> targets;
  uint64_t cutoff = 0, activated_at = 0;
  bool committed = false, cancelling = false, restoring = false;
  base::OnceCallback<void(bool)> reply;
};
AuxOrganizationWindowController::AutomaticArchive::AutomaticArchive() = default;
AuxOrganizationWindowController::AutomaticArchive::~AutomaticArchive() {
  // Owner destruction or lost callbacks cannot turn an unknown write into
  // success. The archived identity/native session remains recoverable.
  if (reply) std::move(reply).Run(false);
}
AuxOrganizationWindowController::AuxOrganizationWindowController(BrowserWindowInterface& browser)
    : browser_(browser.GetWeakPtr()),
      theme_preview_scope_("window-preview-" + base::Uuid::GenerateRandomV4().AsLowercaseString()) {
  RebindForProfileSwitch();
}
AuxOrganizationWindowController::~AuxOrganizationWindowController() { Shutdown(); }
void AuxOrganizationWindowController::Shutdown() {
  if (shutdown_) return;
  if (Current() && !active_space_.empty()) {
    if (auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_)) {
      organization::FirstFrameGeometry geom;
      geom.active_space_id = active_space_;
      if (auto* window = browser_->GetWindow()) {
        const gfx::Rect bounds = window->GetRestoredBounds();
        geom.bounds_x = bounds.x();
        geom.bounds_y = bounds.y();
        geom.bounds_width = bounds.width();
        geom.bounds_height = bounds.height();
      }
      if (auto* prefs = profile_->GetPrefs()) {
        geom.color_scheme = prefs->GetInteger(prefs::kBrowserColorScheme);
      }
      owner->RecordFirstFrameGeometry(geom);
    }
  }
  // Use the same commit for both kinds of metadata before this window lets go.
  if (!dirty_activation_.empty() || !dirty_titles_.empty())
    PublishTabMetadata(MetadataFlush::kClosingWindow);
  activity_flush_.Stop();
  title_flush_.Stop();
  shutdown_ = true;
  fresh_identity_.Reset();
  cleanup_timer_.Stop();
  weak_.InvalidateWeakPtrs();
  TabStripModelObserver::StopObservingAll(this);
  ready_subscription_ = {}; model_changes_ = {}; settled_ = {}; session_restored_ = {}; activation_ = {};
  ordinary_eligible_.Reset(); views_.clear(); local_views_.clear(); views_dirty_ = false; pending_shared_ids_.clear(); pending_shared_dirty_ = false; cached_ready_.reset(); reconciled_ = {}; candidate_observers_.clear(); ghost_observers_.clear(); explicit_unloads_.clear(); adopting_.clear(); dirty_navigation_.clear(); dirty_activation_.clear(); dirty_titles_.clear();
  space_chat_selections_.clear();
  deferred_manual_closes_.clear();
  deferred_archives_.clear();
  manual_unloads_.clear();
  automatic_archive_.reset();
  cleanup_ids_.clear(); cleanup_running_ = false; cleanup_waiting_ = false;
  profile_ = nullptr; model_ = nullptr; active_space_.clear(); restored_space_.clear();
  Notify();
}
AuxOrganizationWindowController* AuxOrganizationWindowController::FromBrowser(BrowserWindowInterface* browser) {
  return browser ? browser->GetFeatures().aux_organization_window_controller() : nullptr;
}
AuxOrganizationWindowController* AuxOrganizationWindowController::GetForTabStripModel(
    const TabStripModel* model) {
  AuxOrganizationWindowController* result = nullptr;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
    if (browser->GetTabStripModel() != model) return true;
    result = FromBrowser(browser); return false;
  });
  return result;
}
bool AuxOrganizationWindowController::Current() const {
  return !shutdown_ && browser_ && profile_ && model_ && !profile_->IsOffTheRecord() &&
      browser_->GetProfile() == profile_ && browser_->GetTabStripModel() == model_;
}
bool AuxOrganizationWindowController::ready(bool* cacheable) const {
  if (cacheable) *cacheable = true;
  auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked() || !HasOrdinaryEligibility() || !organization->snapshot().spaces.contains(active_space_)) return false;
  const uint64_t revision = organization->snapshot().revision;
  const bool horizontal = HorizontalLayout();
  // Horizontal strip eligibility (StripEligible) also depends on bookmark-tab
  // marks and kBookmarksSectionEnabledPref without an AuxOrdinaryTabProjection
  // hot loop, so only cache in vertical sidebar layout.
  if (!horizontal && cached_ready_ && cached_ready_revision_ == revision &&
      cached_ready_space_ == active_space_) {
    return *cached_ready_;
  }
  bool result = true;
  bool scan_cacheable = true;
  for (auto* tab : *model_) {
    auto* contents = tab->GetContents();
    if (!contents || tab->IsPinned() || aux::ghost::IsGhost(contents)) continue;
    // The Agent Tabs predicate can create a DevTools target for an excluded
    // row. Keep its original position and do not reuse a scan that may notify
    // an observer before the rest of the scan has finished.
    const bool check_first =
        HasCurrentOrRetainedGroup(*tab) && IsBookmarkTabExcluded(tab, model_);
    if (check_first) {
      if (!content::DevToolsAgentHost::HasFor(contents)) scan_cacheable = false;
      if (!OrdinaryEligible(*tab)) continue;
    }
    const auto id = GetRememberedPinnedTabEntryId(*contents);
    const auto& entries = organization->snapshot().entries;
    const auto entry = entries.find(id.value_or(""));
    if (entry != entries.end() && entry->second.kind == organization::EntryKind::kTab) continue;
    if (IsBookmarkTabExcluded(tab, model_)) continue;
    const auto* identity = PageIdentity::FromWebContents(contents);
    if (identity && identity->runtime_owned()) continue;
    if (check_first || OrdinaryEligible(*tab)) {
      result = false;
      break;
    }
  }
  if (cacheable) *cacheable = scan_cacheable;
  if (!horizontal && scan_cacheable) {
    cached_ready_ = result;
    cached_ready_revision_ = revision;
    cached_ready_space_ = active_space_;
  }
  return result;
}
bool AuxOrganizationWindowController::IsProjectionReady() const { return ready(); }
bool AuxOrganizationWindowController::IsProjectionReadyForUpdate(bool* cacheable) const {
  return ready(cacheable);
}
bool AuxOrganizationWindowController::ShouldDisplayLogicalEntry(const std::string& id) const {
  if (!Current() || !HasOrdinaryEligibility()) return false;
  if (const auto* organization = Organization(browser_.get())) {
    const auto& entries = organization->snapshot().entries;
    const auto entry = entries.find(id);
    if (entry != entries.end()) {
      const GURL url(entry->second.current_url);
      // A new chat's row is hidden only for the placeholder tab Aux opened
      // for it; a row a person's own tab made stays.
      if (!organization::IsPin(entry->second) &&
          IsNewChatURL(url, ChatAccountForProfile(*profile_))) {
        auto* tab = LiveTabForLogicalId(id);
        if (tab && tab->GetContents() && IsAuxNewChatPlaceholder(*tab->GetContents()))
          return false;
      }
      // A tab showing a chat is a row of Tabs ("Keep the row"); the
      // Library's other pages are the Library's unless placed as tabs.
      if (IsAuxLibraryPage(url) && !IsPlacedLibraryEntry(entry->second) &&
          !ChatIdFromURL(url, ChatAccountForProfile(*profile_)) &&
          !IsNewChatURL(url, ChatAccountForProfile(*profile_))) {
        auto* tab = LiveTabForLogicalId(id);
        return tab && IsPlacedAuxLibraryTab(*tab->GetContents());
      }
    }
  }
  auto* tab = LiveTabForLogicalId(id);
  return !tab || tab->IsPinned() || OrdinaryEligible(*tab);
}
bool AuxOrganizationWindowController::ShouldDisplayPreviewEntry(
    const organization::Entry& entry) const {
  if (!profile_ || profile_->IsOffTheRecord()) return false;
  const GURL url(entry.current_url);
  if (IsAuxLibraryPage(url) && !IsPlacedLibraryEntry(entry) &&
      !ChatIdFromURL(url, ChatAccountForProfile(*profile_)) &&
      !IsNewChatURL(url, ChatAccountForProfile(*profile_))) {
    return false;
  }
  return true;
}
void AuxOrganizationWindowController::RebindForProfileSwitch() {
  if (shutdown_) return;
  fresh_identity_.Reset();
  cleanup_timer_.Stop();
  activity_flush_.Stop(); activity_due_ = false;
  title_flush_.Stop(); titles_due_ = false;
  TabStripModelObserver::StopObservingAll(this);
  weak_.InvalidateWeakPtrs(); ready_subscription_ = {}; model_changes_ = {}; settled_ = {}; session_restored_ = {}; activation_ = {};
  views_.clear(); local_views_.clear(); views_dirty_ = false; pending_shared_ids_.clear(); pending_shared_dirty_ = false; cached_ready_.reset(); reconciled_ = {}; candidate_observers_.clear(); explicit_unloads_.clear(); adopting_.clear(); dirty_navigation_.clear(); dirty_activation_.clear(); dirty_titles_.clear();
  space_chat_selections_.clear();
  deferred_manual_closes_.clear();
  deferred_archives_.clear();
  manual_unloads_.clear();
  automatic_archive_.reset();
  cleanup_ids_.clear(); cleanup_running_ = false; cleanup_waiting_ = false; cleanup_cursor_ = 0;
  reconcile_queued_ = false; registering_ = false; opening_ = false;
  profile_ = browser_ ? browser_->GetProfile() : nullptr;
  model_ = browser_ ? browser_->GetTabStripModel() : nullptr; tab_indices_.clear();
  active_space_.clear(); restored_space_.clear(); ordinary_eligible_.Reset();
  if (!Current() || browser_->GetType() != BrowserWindowInterface::TYPE_NORMAL) return;
  // A new window opens in the last active Space. Session
  // restore replaces this with the window's own saved Space.
  if (auto* last = GlobalBrowserCollection::GetInstance()->GetActiveBrowser();
      last && last != browser_.get() && last->GetProfile() == profile_) {
    if (auto* other = FromBrowser(last); other && !other->ActiveSpaceId().empty())
      restored_space_ = other->ActiveSpaceId();
  }
  model_->AddObserver(this);
  activation_ = browser_->RegisterDidBecomeActive(base::BindRepeating(
      [](base::WeakPtr<AuxOrganizationWindowController> owner, BrowserWindowInterface*) {
        if (owner && owner->Current() && owner->model_->GetActiveTab())
          owner->RecordActivation(owner->model_->GetActiveTab()->GetHandle());
      }, weak_.GetWeakPtr()));
  session_restored_ = SessionRestore::RegisterOnSessionRestoredCallback(base::BindRepeating(
      [](base::WeakPtr<AuxOrganizationWindowController> owner, Profile* profile, int) {
        if (owner && owner->profile_ == profile) owner->QueueReconcile();
      }, weak_.GetWeakPtr()));
  // New-profile setup can finish after this window was constructed. Wait
  // only for a genuinely missing identity; existing nonempty owners never
  // mutate/rebind IDs or cancel their pending work through this observer.
  if (GetProfileId(profile_).empty() && profile_->GetPrefs()->FindPreference("aux.profile_id")) {
    fresh_identity_.Init(profile_->GetPrefs());
    fresh_identity_.Add("aux.profile_id", base::BindRepeating(
        [](base::WeakPtr<AuxOrganizationWindowController> self) {
          if (!self || !self->Current() || GetProfileId(self->profile_).empty()) return;
          // Let the actual PrefService change finish before rebinding views.
          base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
              base::BindOnce(&AuxOrganizationWindowController::BindFreshIdentity, self));
        }, weak_.GetWeakPtr()));
  }
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfile(profile_);
  if (owner) ready_subscription_ = owner->ObserveReady(base::BindRepeating(&AuxOrganizationWindowController::Bind, weak_.GetWeakPtr()));
  Bind();
}
void AuxOrganizationWindowController::SetOrdinaryEligibility(
    base::RepeatingCallback<bool(const tabs::TabInterface&)> eligible) {
  if (shutdown_) return;
  ordinary_eligible_ = std::move(eligible);
  cached_ready_.reset();
  strip_changed_ = true;
  QueueReconcile();
}
void AuxOrganizationWindowController::RefreshOrdinaryEligibility() {
  if (shutdown_) return;
  cached_ready_.reset();
  strip_changed_ = true;
  QueueReconcile();
}
bool AuxOrganizationWindowController::HorizontalLayout() const {
  const auto* layout = browser_ ? tabs::VerticalTabStripStateController::From(browser_.get()) : nullptr;
  return layout && !layout->ShouldDisplayVerticalTabs();
}
bool AuxOrganizationWindowController::HasOrdinaryEligibility() const {
  return ordinary_eligible_ || HorizontalLayout();
}
bool AuxOrganizationWindowController::OrdinaryEligible(const tabs::TabInterface& tab) const {
  // The sidebar's own rule while it is there (it knows its lists); with tabs
  // across the top the window answers itself. Until this, a window without a
  // sidebar had no rule at all: it was never ready, registered no new tab in
  // its Space, opened a New Tab each time a tab closed or the Space changed,
  // and every Space command (New Folder, New Space, Edit Theme) was disabled.
  if (ordinary_eligible_) return ordinary_eligible_.Run(tab);
  return HorizontalLayout() && StripEligible(tab);
}
std::optional<int64_t> AuxOrganizationWindowController::OpenBookmarkNodeId(
    tabs::TabInterface& tab) const {
  if (tab.IsPinned() || tab.IsSplit() || !tab.GetContents() ||
      IsBookmarkTabExcluded(&tab, model_)) {
    return std::nullopt;
  }
  const auto bookmark = GetBookmarkTabRepresentation(tab.GetContents());
  if (!bookmark || !bookmark->node_id) return std::nullopt;
  return bookmark->node_id;
}
bool AuxOrganizationWindowController::StripEligible(const tabs::TabInterface& tab) const {
  // The sidebar's rule (AuxOrdinaryTabProjection::BaselineEligible) without its
  // lists: chats and Library pages are the chat list's, the agent's group is
  // the agent's, a tab open from a bookmark is that bookmark's (a folder's tab
  // in the strip), and everything else in the strip is a tab of its Space.
  auto* contents = tab.GetContents();
  if (!contents || !profile_ || !model_ || aux::ghost::IsGhost(contents)) return false;
  if (!tab.IsPinned() && !tab.GetSplit()) {
    if (IsAuxNewChatPlaceholder(*contents) && IsNewChatDocument(*contents, *profile_))
      return false;
    // A tab open from one of the Space's bookmarks is that bookmark's, as the
    // sidebar shows it as the bookmark's row (AuxSidebarProjection's
    // BookmarkRepresents), not a tab of its list.
    if (const auto shown = GetBookmarkTabRepresentation(contents);
        shown && shown->node_id &&
        profile_->GetPrefs()->GetBoolean(kBookmarksSectionEnabledPref))
      return false;
    const GURL& visible = contents->GetVisibleURL();
    const GURL& url = visible.is_valid() ? visible : contents->GetLastCommittedURL();
    // A chat open in a tab stays a tab of the strip, as it stays a row of the
    // sidebar's Tabs (AuxOrdinaryTabProjection::BaselineEligible).
    if (!IsPlacedAuxLibraryTab(*contents) && IsAuxLibraryPage(url) &&
        !ChatIdFromWebContents(*contents, ChatAccountForProfile(*profile_)) &&
        !IsNewChatDocument(*contents, *profile_))
      return false;
  }
  return !IsAgentGroupTab(&tab, model_);
}
std::string AuxOrganizationWindowController::SitePreferenceSpace(
    const tabs::TabInterface& tab) const {
  auto* contents = tab.GetContents();
  const auto* org = Current() ? Organization(browser_.get()) : nullptr;
  if (contents && org && !org->blocked()) {
    const auto& snapshot = org->snapshot();
    if (const auto id = GetRememberedPinnedTabEntryId(*contents)) {
      if (auto entry = snapshot.entries.find(*id); entry != snapshot.entries.end())
        return std::string(organization::ScopeSpace(entry->second.space_id));
    }
    if (auto bookmark = GetBookmarkTabRepresentation(contents);
        bookmark && bookmark->node_id) {
      auto* store = BookmarkModelFactory::GetForBrowserContext(profile_);
      if (store && store->loaded()) {
        if (auto* node = bookmarks::GetBookmarkNodeByID(store, bookmark->node_id))
          return SpaceOfBookmark(*profile_, *node);
      }
    }
    auto it = inserted_space_.find(tab.GetHandle());
    if (it != inserted_space_.end() && snapshot.spaces.contains(it->second))
      return it->second;
  }
  return ActiveSpaceId();
}

bool AuxOrganizationWindowController::ShowsInStrip(const tabs::TabInterface& tab) const {
  const auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  auto* contents = tab.GetContents();
  if (!organization || organization->blocked() || active_space_.empty() || !contents ||
      model_->GetActiveTab() == &tab)
    return true;
  const auto& snapshot = organization->snapshot();
  if (const auto id = GetRememberedPinnedTabEntryId(*contents)) {
    // Its record says which Space it is in; a pin's scope names its Space too.
    if (const auto entry = snapshot.entries.find(*id); entry != snapshot.entries.end())
      return organization::ScopeSpace(entry->second.space_id) == active_space_;
  }
  // A tab open from a bookmark is in the Space whose bookmark it is.
  if (const auto shown = GetBookmarkTabRepresentation(contents); shown && shown->node_id) {
    auto* store = BookmarkModelFactory::GetForBrowserContext(profile_);
    if (const auto* node = store && store->loaded()
                               ? bookmarks::GetBookmarkNodeByID(store, shown->node_id)
                               : nullptr)
      return SpaceOfBookmark(*profile_, *node) == active_space_;
  }
  // No record (yet, or ever: a chat, the agent's tabs): the Space it was opened
  // in, and every Space when that isn't known.
  const auto inserted = inserted_space_.find(tab.GetHandle());
  return inserted == inserted_space_.end() || !snapshot.spaces.contains(inserted->second) ||
         inserted->second == active_space_;
}
void AuxOrganizationWindowController::TabLayoutChanged() {
  if (!Current()) return;
  // Which rule applies changed with the layout, and so did what shows the
  // Space's tabs: reconcile under the new rule and tell whoever draws them.
  cached_ready_.reset();
  strip_changed_ = true;
  QueueReconcile();
  Notify();
}
void AuxOrganizationWindowController::BindFreshIdentity() {
  if (!Current() || GetProfileId(profile_).empty()) return;
  fresh_identity_.Reset();
  // Retain the native tabs, row eligibility and any restored
  // Space selection; only attach the owner that was unavailable during setup.
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfile(profile_);
  if (owner) ready_subscription_ = owner->ObserveReady(base::BindRepeating(
      &AuxOrganizationWindowController::Bind, weak_.GetWeakPtr()));
  Bind();
}
void AuxOrganizationWindowController::Bind() {
  model_changes_ = {}; settled_ = {};
  cached_ready_.reset();
  if (!Current()) return;
  auto* organization = Organization(browser_.get()); if (!organization) return;
  model_changes_ = organization->Observe(base::BindRepeating(
      [](base::WeakPtr<AuxOrganizationWindowController> owner, const organization::Delta& delta) {
        if (!owner) return;
        // Empty and activity-only commits never affect sidebar structure,
        // readiness, or display; advance tracked revisions so periodic
        // activity flushes do not trigger full-window Notify() rebuilds.
        if (delta.empty() || delta.activity_only) {
          if (owner->reconciled_.first == delta.from_revision)
            owner->reconciled_.first = delta.to_revision;
          if (owner->cached_ready_ && owner->cached_ready_revision_ == delta.from_revision)
            owner->cached_ready_revision_ = delta.to_revision;
          return;
        }
        owner->cached_ready_.reset();
        owner->QueueReconcile();
      }, weak_.GetWeakPtr()));
  settled_ = organization->ObserveSettled(base::BindRepeating(&AuxOrganizationWindowController::QueueReconcile, weak_.GetWeakPtr()));
  if (!cleanup_timer_.IsRunning())
    cleanup_timer_.Start(FROM_HERE, base::Hours(1), base::BindRepeating(
        &AuxOrganizationWindowController::QueueReconcile, weak_.GetWeakPtr()));
  QueueReconcile();
}
void AuxOrganizationWindowController::RestoreActiveSpace(const std::string& id) {
  if (!organization::IsCanonicalId(id)) return;
  restored_space_ = id; QueueReconcile();
}
std::string AuxOrganizationWindowController::ActiveSpaceId() const { return Current() ? active_space_ : ""; }
std::string AuxOrganizationWindowController::ThemeSpaceId() const {
  return profile_ && aux_theme::IsPreviewing(profile_, theme_preview_scope_)
      ? theme_preview_scope_ : ActiveSpaceId();
}
// static
std::string AuxOrganizationWindowController::ThemeSpaceIdFor(BrowserWindowInterface* browser) {
  if (!browser) return std::string();
  if (auto* window = FromBrowser(browser)) return window->ThemeSpaceId();
  if (!preview::GetKind(browser)) return std::string();
  BrowserWindowInterface* source = preview::GetSource(browser);
  if (!source) {
    ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* candidate) {
      if (candidate->GetProfile() != browser->GetProfile() || !FromBrowser(candidate)) return true;
      source = candidate;
      return false;
    });
  }
  auto* window = source ? FromBrowser(source) : nullptr;
  return window ? window->ThemeSpaceId() : std::string();
}
std::string AuxOrganizationWindowController::SelectedLogicalTabId() const {
  if (!Current()) return {};
  auto* contents = model_->GetActiveWebContents();
  return contents ? GetRememberedPinnedTabEntryId(*contents).value_or("") : "";
}
void AuxOrganizationWindowController::PersistSpace() {
  if (!Current() || active_space_.empty() || !browser_->GetSessionID().is_valid()) return;
  // Invalidate panels in this window. Background tabs resolve their own Space.
  if (auto* router = extensions::EventRouter::Get(profile_)) {
    base::ListValue args;
    args.Append(base::DictValue().Set("kind", "chatSpace")
        .Set("windowId", browser_->GetSessionID().id()).Set("spaceId", active_space_));
    router->DispatchEventToExtension(kAgentExtensionId, std::make_unique<extensions::Event>(
        extensions::events::AUXBROWSERPREFERENCES_ONORGANIZATIONSYNCCHANGED,
        "auxBrowserPreferences.onOrganizationSyncChanged",
        base::MakeRefCounted<extensions::EventArgs>(std::move(args)), profile_));
  }
  if (auto* service = SessionServiceFactory::GetForProfile(profile_))
    service->AddWindowExtraData(browser_->GetSessionID(), "aux_organization_space_id", active_space_);
  if (auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_)) {
    organization::FirstFrameGeometry geom;
    geom.active_space_id = active_space_;
    if (auto* window = browser_->GetWindow()) {
      const gfx::Rect bounds = window->GetRestoredBounds();
      geom.bounds_x = bounds.x();
      geom.bounds_y = bounds.y();
      geom.bounds_width = bounds.width();
      geom.bounds_height = bounds.height();
    }
    if (auto* prefs = profile_->GetPrefs()) {
      geom.color_scheme = prefs->GetInteger(prefs::kBrowserColorScheme);
    }
    owner->RecordFirstFrameGeometry(geom);
  }
}
bool AuxOrganizationWindowController::SelectSpace(const std::string& id) {
  auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked() ||
      !organization->snapshot().spaces.contains(id)) {
    return false;
  }
  SwitchSpace(id, organization->snapshot());
  return true;
}

void AuxOrganizationWindowController::SwitchSpace(
    const std::string& id,
    const organization::Snapshot& snapshot) {
  if (active_space_ == id) return;
  RememberSpaceChat();
  std::erase_if(space_chat_selections_, [&](const auto& selection) {
    return !snapshot.spaces.contains(selection.first);
  });
  active_space_ = id;
  cached_ready_.reset();
  PersistSpace();
  if (!RestoreSpaceChat()) ShowSpacePage(snapshot);
  Notify();
}

std::optional<std::string> AuxOrganizationWindowController::TransientChatId(
    const tabs::TabInterface& tab) const {
  auto* contents = tab.GetContents();
  if (!contents || contents->GetBrowserContext() != profile_ || tab.IsPinned() ||
      tab.IsSplit() || IsPlacedAuxLibraryTab(*contents)) {
    return std::nullopt;
  }
  return ChatIdFromURL(contents->GetLastCommittedURL(),
                       ChatAccountForProfile(*profile_));
}

void AuxOrganizationWindowController::RememberSpaceChat() {
  if (active_space_.empty()) return;
  space_chat_selections_.erase(active_space_);
  auto* tab = model_->GetActiveTab();
  if (!tab || SitePreferenceSpace(*tab) != active_space_) return;
  auto chat_id = TransientChatId(*tab);
  if (!chat_id) return;
  // Chats live in the Library, outside the persisted tab list. Keep the exact
  // document this window showed so its live Workspace Browser stays with it.
  auto* frame = tab->GetContents()->GetPrimaryMainFrame();
  space_chat_selections_.emplace(
      active_space_, SpaceChatSelection{tab->GetHandle(),
                                       frame->GetWeakDocumentPtr(),
                                       std::move(*chat_id)});
}

bool AuxOrganizationWindowController::RestoreSpaceChat() {
  auto remembered = space_chat_selections_.find(active_space_);
  if (remembered == space_chat_selections_.end()) return false;
  const auto& selection = remembered->second;
  auto* tab = selection.tab.Get();
  if (!tab || TabIndex(tab) == TabStripModel::kNoTab ||
      SitePreferenceSpace(*tab) != active_space_ ||
      TransientChatId(*tab) != selection.chat_id ||
      selection.document.AsRenderFrameHostIfValid() !=
          tab->GetContents()->GetPrimaryMainFrame()) {
    space_chat_selections_.erase(remembered);
    return false;
  }
  model_->ActivateTab(tab);
  return true;
}
void AuxOrganizationWindowController::ShowSpacePage(
    const organization::Snapshot& snapshot,
    const std::vector<const tabs::TabInterface*>& leaving) {
  // A Space opens where it was left. The page already showing
  // stays if it belongs here. `leaving` is on its way out and doesn't count.
  const auto entry_for = [&](tabs::TabInterface* tab) -> const organization::Entry* {
    const auto view = tab && !std::ranges::contains(leaving, tab) ? views_.find(tab->GetHandle())
                                                           : views_.end();
    if (view == views_.end() || !ShouldDisplayLogicalEntry(view->second.logical_id))
      return nullptr;
    const auto entry = snapshot.entries.find(view->second.logical_id);
    return entry == snapshot.entries.end() ? nullptr : &entry->second;
  };
  if (const auto* shown = entry_for(model_->GetActiveTab());
      shown && organization::ScopeSpace(shown->space_id) == active_space_)
    return;
  if (auto* active = model_->GetActiveTab();
      active && !std::ranges::contains(leaving, active) &&
      aux::ghost::IsGhost(active->GetContents())) {
    const auto inserted = inserted_space_.find(active->GetHandle());
    if (inserted == inserted_space_.end() ||
        !snapshot.spaces.contains(inserted->second) ||
        inserted->second == active_space_) {
      return;
    }
  }
  // Otherwise its most recently used page that is open in this window...
  tabs::TabInterface* best = nullptr;
  uint64_t best_time = 0;
  for (auto* tab : *model_) {
    const auto* entry = entry_for(tab);
    if (!entry || entry->archived || organization::ScopeSpace(entry->space_id) != active_space_) continue;
    if (!best || entry->last_active_unix_ms >= best_time) {
      best = tab;
      best_time = entry->last_active_unix_ms;
    }
  }
  if (best) { model_->ActivateTab(best); return; }
  // ...then its most recent saved tab, reopened...
  const organization::Entry* recent = nullptr;
  std::set<std::string> leaving_ids;
  for (const auto* tab : leaving)
    if (const auto view = views_.find(tab->GetHandle()); view != views_.end())
      leaving_ids.insert(view->second.logical_id);
  for (const auto& [id, entry] : snapshot.entries) {
    if (organization::ScopeSpace(entry.space_id) != active_space_ || entry.archived ||
        entry.kind != organization::EntryKind::kTab || leaving_ids.contains(id) ||
        !ShouldDisplayLogicalEntry(id)) continue;
    if (!recent || entry.last_active_unix_ms > recent->last_active_unix_ms) recent = &entry;
  }
  static constexpr auto new_tab = [](AuxOrganizationWindowController& self) {
    NavigateParams params(self.browser_.get(), GURL(chrome::kChromeUINewTabURL), ui::PAGE_TRANSITION_TYPED);
    params.disposition = WindowOpenDisposition::kNewForegroundTab;
    Navigate(&params);
  };
  if (recent) {
    // A reopen that is refused (a save in flight, an address that no longer
    // parses) must not leave the Space it came from showing under this one's
    // sidebar: the Space starts on a new tab instead. It is decided now, not
    // after a save: the window may have moved on to another Space by then.
    OpenLogicalTabNow(recent->id, base::BindOnce(
        [](base::WeakPtr<AuxOrganizationWindowController> self, std::string space, bool opened) {
          if (opened || !self || !self->Current() || self->active_space_ != space) return;
          new_tab(*self);
        }, weak_.GetWeakPtr(), active_space_), /*wait_for_save=*/false);
    return;
  }
  // ...and an empty Space starts on a new tab of its own.
  new_tab(*this);
}
void AuxOrganizationWindowController::QueueReconcile() {
  if (!Current() || reconcile_queued_) return;
  reconcile_queued_ = true;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
      base::BindOnce(&AuxOrganizationWindowController::Reconcile, weak_.GetWeakPtr()));
}
void AuxOrganizationWindowController::PopulateReopenExtraData(
    content::WebContents& contents, std::map<std::string, std::string>& extra_data) const {
  const auto id = GetRememberedPinnedTabEntryId(contents);
  if (!id) return;
  const auto closed = std::ranges::find_if(closed_orders_,
      [&](const auto& entry) { return entry.first == *id; });
  WriteReopenedTabExtraData(*id, closed == closed_orders_.end() ? std::nullopt
                                                                : std::make_optional(closed->second),
                            extra_data);
}
void AuxOrganizationWindowController::PersistIdentity(tabs::TabHandle handle, const std::string& id) {
  auto* tab = handle.Get();
  if (!Current() || !tab || TabIndex(tab) < 0 || !tab->GetContents() ||
      tab->GetContents()->GetBrowserContext() != profile_) return;
  RememberPinnedTabEntryId(*tab->GetContents(), id);
  cached_ready_.reset();
  const auto tab_id = sessions::SessionTabHelper::IdForTab(tab->GetContents());
  if (tab_id.is_valid() && browser_->GetSessionID().is_valid()) {
    if (auto* service = SessionServiceFactory::GetForProfile(profile_))
      service->AddTabExtraData(browser_->GetSessionID(), tab_id, kReopenedTabIdKey, id);
  }
}
void AuxOrganizationWindowController::Reconcile() {
  reconcile_queued_ = false;
  if (!Current()) return;
  cached_ready_.reset();
  // Compensation takes priority over draining queued activation/navigation.
  // Other windows may have started a real write before our archive callback;
  // ObserveSettled schedules this same path once that write actually settles.
  if (automatic_archive_ && automatic_archive_->committed) {
    ContinueAutomaticArchive();
    return;
  }
  auto* organization = Organization(browser_.get());
  if (!organization || organization->blocked()) { Notify(); return; }
  if (!deferred_manual_closes_.empty()) {
    // The existing ObserveSettled callback wakes this path. Never poll or
    // treat pending storage as success; prioritize the retained manual action.
    if (organization->pending()) return;
    auto first = deferred_manual_closes_.begin();
    auto request = std::move(first->second);
    deferred_manual_closes_.erase(first);
    const auto alive = weak_.GetWeakPtr();
    ContinueManualClose(std::move(request));
    if (alive) alive->QueueReconcile();
    return;
  }
  if (!deferred_archives_.empty()) {
    if (organization->pending()) return;
    auto next = std::move(deferred_archives_.front());
    deferred_archives_.erase(deferred_archives_.begin());
    const auto alive = weak_.GetWeakPtr();
    ArchiveEntries(std::move(next.ids), next.allow_pinned_folder, std::move(next.reply));
    if (alive) alive->QueueReconcile();
    return;
  }
  const auto alive = weak_.GetWeakPtr();
  const auto& snapshot = organization->snapshot();
  const auto revision = snapshot.revision;
  if (!restored_space_.empty() && snapshot.spaces.contains(restored_space_)) {
    active_space_ = std::exchange(restored_space_, {}); PersistSpace();
  }
  if (!snapshot.spaces.contains(active_space_)) {
    // The Space this window showed was deleted (here or in another window):
    // move to the neighbour that took its place, which received its tabs, and
    // show its page rather than a stale one.
    const bool deleted = !active_space_.empty();
    const organization::Space* next = nullptr;
    for (const auto& [id, space] : snapshot.spaces) {
      const auto distance = [&](const organization::Space& candidate) {
        return candidate.order > active_space_order_ ? candidate.order - active_space_order_
                                                     : active_space_order_ - candidate.order;
      };
      if (!next || (deleted ? distance(space) < distance(*next) : space.order < next->order))
        next = &space;
    }
    if (!next) return;
    active_space_ = next->id; PersistSpace();
    if (deleted) ShowSpacePage(snapshot);
  }
  active_space_order_ = snapshot.spaces.at(active_space_).order;
  std::vector<organization::Command> commands;
  std::vector<std::pair<tabs::TabHandle, std::string>> assigned;
  // A reopened tab from another Space takes the window there once it's back.
  std::string reopened_space;
  for (auto* tab : *model_) {
    auto* contents = tab->GetContents();
    if (!contents || contents->GetBrowserContext() != profile_) continue;
    if (aux::ghost::IsGhost(contents)) {
      candidate_observers_.erase(tab->GetHandle());
      auto& observer = ghost_observers_[tab->GetHandle()];
      if (!observer || observer->web_contents() != contents) {
        observer = std::make_unique<PageObserver>(contents, weak_.GetWeakPtr(),
                                                  tab->GetHandle(), /*ghost=*/true);
      }
      continue;
    }
    auto existing = views_.find(tab->GetHandle());
    auto logical = GetRememberedPinnedTabEntryId(*contents).value_or("");
    if (logical.empty() && existing != views_.end()) { logical = existing->second.logical_id; PersistIdentity(tab->GetHandle(), logical); }
    const auto entry_it = !logical.empty() ? snapshot.entries.find(logical) : snapshot.entries.end();
    if (entry_it != snapshot.entries.end() && entry_it->second.kind == organization::EntryKind::kTab) {
      candidate_observers_.erase(tab->GetHandle());
      const auto& entry = entry_it->second;
      if (!IsPlacedAuxLibraryTab(*contents) &&
          ((entry.current_url.starts_with("chrome-extension://") && IsAuxLibraryPage(GURL(entry.current_url))) ||
           (entry.launch_url.starts_with("chrome-extension://") && IsAuxLibraryPage(GURL(entry.launch_url)))) &&
          IsPlacedLibraryEntry(entry))
        MarkAuxLibraryTab(*contents);
      // A tab the agent took into its group is that group's row from then on.
      // The script tool's tab is registered here in the moment before the
      // extension groups it, and showed in both lists. Its row here is
      // archived, and the tab is let go of once that has landed, so a failed
      // commit never leaves a row with no page.
      if (IsAgentGroupTab(tab, model_) && !organization::IsPin(entry)) {
        if (entry.archived) {
          if (views_.erase(tab->GetHandle())) {
            views_dirty_ = true;
            pending_shared_dirty_ = true;
          }
          ClearRememberedPinnedTabEntryId(*contents);
          cached_ready_.reset();
          strip_changed_ = true;
        } else if (!registering_ && !organization->pending() && commands.size() < 512) {
          organization::Command archive;
          archive.action = organization::Action::kArchive; archive.id = logical;
          commands.push_back(std::move(archive));
        }
        continue;
      }
      auto [view_it, inserted] = views_.try_emplace(tab->GetHandle());
      auto& view = view_it->second;
      const bool logical_changed = inserted || view.logical_id != logical;
      strip_changed_ |= logical_changed;
      if (logical_changed) {
        view.logical_id = logical;
        views_dirty_ = true;
        pending_shared_dirty_ = true;
      }
      if (view.view_id.empty() || !view.observer || view.observer->web_contents() != contents) {
        const std::string next_view_id = PageIdentity::GetOrCreate(profile_, contents);
        if (view.view_id != next_view_id) {
          view.view_id = next_view_id;
          views_dirty_ = true;
        }
      }
      if (!view.observer || view.observer->web_contents() != contents) {
        view.observer = std::make_unique<PageObserver>(contents, weak_.GetWeakPtr(), tab->GetHandle());
        view.loaded_url = LogicalTabUrl(*contents).spec();
        view.document_id = base::Uuid::GenerateRandomV4().AsLowercaseString();
      }
      if (entry.archived) {
        if (!view.pending_shared_url.empty()) {
          view.pending_shared_url.clear();
          pending_shared_dirty_ = true;
        }
        // Cmd+Shift+T brought a closed tab back: it returns to its list (its
        // folder, if that's still open) rather than becoming a recovery row.
        const bool parent_open = entry.parent_id.empty() ||
            (snapshot.entries.contains(entry.parent_id) && !snapshot.entries.at(entry.parent_id).archived);
        if (base::TimeTicks::Now() < reopen_expected_until_ && parent_open && !organization->pending() &&
            !registering_ && !organization::IsPin(entry)) {
          reopen_expected_until_ = base::TimeTicks();
          // Back in its own list, where it was, in its own Space.
          const auto place = PlaceReopenedTab(TakeReopenedEntryOrder(*contents),
                                              entry.space_id, active_space_);
          organization::Command restore;
          restore.action = organization::Action::kRestore;
          restore.id = entry.id; restore.index = place.index;
          commands.push_back(std::move(restore));
          if (place.switch_space) reopened_space = entry.space_id;
          continue;
        }
        // Session restore already retains this exact logical ID. An archived
        // record plus a live native view is a local recovery, never a new tab.
        continue;
      }
      // Only a newly observed automatic title (including Undo of a manual
      // rename) schedules a native read. Unrelated model refreshes do not let
      // independent same-URL windows continually overwrite one another.
      if (view.title_mode != entry.title_mode) {
        view.title_mode = entry.title_mode;
        if (entry.title_mode == organization::TitleMode::kAutomatic)
          dirty_titles_.insert(tab->GetHandle());
      }
      if (view.loaded_url == entry.current_url && !view.pending_shared_url.empty()) {
        view.pending_shared_url.clear();
        pending_shared_dirty_ = true;
      }
      if (view.shared_url != entry.current_url) {
        view.shared_url = entry.current_url;
        std::string next_pending = view.loaded_url == entry.current_url ? "" : entry.current_url;
        if (view.pending_shared_url != next_pending) {
          view.pending_shared_url = std::move(next_pending);
          pending_shared_dirty_ = true;
        }
      }
      continue;
    }
    // Restore retains an unknown ID until the authoritative snapshot is known;
    // never assign an existing record based on URL. Each ordinary tab gets its
    // own logical ID, even when several URLs are identical.
    // A pane opened straight into a split (New Split, a link or a tab dropped
    // beside a page) is a tab of its Space like any other: unregistered, it
    // would hold the whole window's projection out of ready.
    if (tab->IsPinned() || IsBookmarkTabExcluded(tab, model_) ||
        !OrdinaryEligible(*tab)) {
      candidate_observers_.erase(tab->GetHandle());
      continue;
    }
    const auto* identity = PageIdentity::FromWebContents(contents);
    if (identity && identity->runtime_owned()) {
      candidate_observers_.erase(tab->GetHandle());
      continue;
    }
    // An inserted ordinary tab may have no committed or visible URL yet.
    // Observe it before waiting for URL/registration readiness; otherwise its
    // first commit is missed and it needs an unrelated tab event to register.
    auto& candidate = candidate_observers_[tab->GetHandle()];
    if (!candidate || candidate->web_contents() != contents)
      candidate = std::make_unique<PageObserver>(contents, weak_.GetWeakPtr(), tab->GetHandle());
    if (registering_ || organization->pending() || opening_ ||
        SessionRestore::IsRestoring(profile_) || commands.size() == 512) continue;
    const GURL url = LogicalTabUrl(*contents, true);
    if (!url.is_valid()) continue;
    organization::Command command; command.action = organization::Action::kCreateTab;
    command.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
    // The Space the tab was opened in, even if the window switched since.
    const auto inserted = inserted_space_.find(tab->GetHandle());
    command.space_id = inserted != inserted_space_.end() && snapshot.spaces.contains(inserted->second)
        ? inserted->second : active_space_;
    command.title = base::UTF16ToUTF8(contents->GetTitle());
    command.title_mode = organization::TitleMode::kAutomatic;
    command.url = url.spec(); command.index = std::numeric_limits<uint64_t>::max();
    assigned.push_back({tab->GetHandle(), command.id}); commands.push_back(std::move(command));
  }
  if (views_dirty_) {
    local_views_.clear();
    for (const auto& [handle, view] : views_) {
      local_views_.emplace(view.logical_id, handle);
      local_views_.emplace("recovery:" + view.view_id, handle);
    }
    views_dirty_ = false;
  }
  if (!dirty_titles_.empty()) ScheduleTitles();
  if (!commands.empty()) {
    auto context = CaptureOrganizationContext(*browser_);
    if (context) {
      registering_ = true;
      organization->ExecuteBatch(std::move(*context), std::move(commands), base::BindOnce(
          [](base::WeakPtr<AuxOrganizationWindowController> owner,
             std::vector<std::pair<tabs::TabHandle, std::string>> assigned, std::string reopened_space,
             organization::CommitResult result) {
            if (!owner) return; owner->registering_ = false;
            if (result.error == organization::Error::kNone) {
              for (const auto& [handle, id] : assigned) {
                owner->inserted_space_.erase(handle);
                owner->PersistIdentity(handle, id); owner->dirty_navigation_.insert(handle);
              }
              if (!reopened_space.empty()) owner->SelectSpace(reopened_space);
              if (!owner) return;
              owner->QueueReconcile();
            }
            owner->Notify();
          }, weak_.GetWeakPtr(), std::move(assigned), std::move(reopened_space)));
    }
  } else if (!organization->pending() && !dirty_navigation_.empty()) {
    PublishNavigations();
  } else if (!organization->pending() &&
             ((activity_due_ && !dirty_activation_.empty()) ||
              (titles_due_ && !dirty_titles_.empty()))) {
    PublishTabMetadata(MetadataFlush::kDue);
  } else if (!organization->pending() && AdoptOneRecovery()) {
  } else if (!organization->pending() && !ArchiveOneClosedNewTab()) {
    MaybeRunCleanup();
  }
  if (!alive) return;
  // Observers rebuild on this, so a pass that moved nothing stays quiet.
  auto state = std::make_pair(revision, active_space_);
  if (std::exchange(strip_changed_, false) || state != reconciled_ ||
      ready() != notified_ready_) {
    Notify();
  }
  reconciled_ = std::move(state);
}
void AuxOrganizationWindowController::DocumentChanged(tabs::TabHandle handle) {
  FinishManualUnload(handle, false);
  auto it = views_.find(handle);
  if (it != views_.end()) it->second.document_id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  NavigationCommitted(handle);
}
void AuxOrganizationWindowController::CommitLibraryTabPlacement(tabs::TabHandle handle) {
  NavigationCommitted(handle);
}

void AuxOrganizationWindowController::NavigationCommitted(tabs::TabHandle handle) {
  if (!Current()) return;
  cached_ready_.reset();
  InvalidateAutomaticArchive(handle);
  auto it = views_.find(handle);
  if (it != views_.end() && handle.Get() && handle.Get()->GetContents())
    it->second.loaded_url = LogicalTabUrl(*handle.Get()->GetContents()).spec();
  dirty_navigation_.insert(handle); dirty_titles_.insert(handle); QueueReconcile();
}
void AuxOrganizationWindowController::PublishNavigations() {
  auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization) return;
  // Every tab's committed URL goes in one write.
  std::vector<tabs::TabHandle> handles;
  std::vector<organization::Command> commands;
  for (auto it = dirty_navigation_.begin(); it != dirty_navigation_.end() && commands.size() < 512;) {
    const auto handle = *it; it = dirty_navigation_.erase(it);
    auto* tab = handle.Get();
    if (!tab || !tab->GetContents() || TabIndex(tab) < 0 ||
        tab->GetContents()->GetBrowserContext() != profile_) continue;
    // A user tab can later become an Agent/runtime-owned surface. Preserve its
    // prior canonical user record, but never publish the host's navigation.
    const auto* identity = PageIdentity::FromWebContents(tab->GetContents());
    if (IsBookmarkTabExcluded(tab, model_) || (identity && identity->runtime_owned()) ||
        (!tab->IsPinned() && !OrdinaryEligible(*tab))) continue;
    const auto id = GetRememberedPinnedTabEntryId(*tab->GetContents()).value_or("");
    const auto found = organization->snapshot().entries.find(id);
    if (found == organization->snapshot().entries.end() || found->second.archived) continue;
    auto entry_commands = NavigationCommands(found->second, *tab->GetContents());
    if (entry_commands.empty()) continue;
    if (commands.size() + entry_commands.size() > 512) { dirty_navigation_.insert(handle); break; }
    std::ranges::move(entry_commands, std::back_inserter(commands));
    handles.push_back(handle);
  }
  if (commands.empty()) { QueueReconcile(); return; }
  auto context = CaptureOrganizationContext(*browser_);
  if (!context) { dirty_navigation_.insert(handles.begin(), handles.end()); return; }
  organization->ExecuteBatch(std::move(*context), std::move(commands), base::BindOnce(
      [](base::WeakPtr<AuxOrganizationWindowController> owner, std::vector<tabs::TabHandle> handles,
         organization::CommitResult result) {
        if (!owner) return;
        if (result.error == organization::Error::kBusy || result.error == organization::Error::kStaleRevision)
          owner->dirty_navigation_.insert(handles.begin(), handles.end());
        owner->QueueReconcile();
      }, weak_.GetWeakPtr(), std::move(handles)));
}
void AuxOrganizationWindowController::RecordActivation(tabs::TabHandle handle) {
  auto* tab = handle.Get();
  if (!Current() || !tab || TabIndex(tab) < 0 || !tab->GetContents()) return;
  const auto* identity = PageIdentity::FromWebContents(tab->GetContents());
  if (IsBookmarkTabExcluded(tab, model_) || (identity && identity->runtime_owned())) return;
  // An unread live-folder link loses its dot as it comes forward, not when
  // the gathered time below is written.
  if (const auto entry = GetRememberedPinnedTabEntryId(*tab->GetContents()))
    AuxLiveFolders::Opened(profile_, *entry);
  const int64_t now = base::Time::Now().InMillisecondsSinceUnixEpoch();
  if (now <= 0) return;
  dirty_activation_[handle] = static_cast<uint64_t>(now);
  InvalidateAutomaticArchive(handle, static_cast<uint64_t>(now));
  // Switching tabs writes nothing at once: times gather and go in one write.
  if (!activity_flush_.IsRunning() && !activity_due_)
    activity_flush_.Start(FROM_HERE, base::Seconds(10), base::BindOnce(
        [](AuxOrganizationWindowController* owner) {
          owner->activity_due_ = true;
          owner->QueueReconcile();
        }, base::Unretained(this)));
}
void AuxOrganizationWindowController::ScheduleTitles() {
  if (title_flush_.IsRunning() || titles_due_) return;
  title_flush_.Start(FROM_HERE, base::Seconds(2), base::BindOnce(
      [](AuxOrganizationWindowController* owner) {
        owner->titles_due_ = true;
        owner->QueueReconcile();
      }, base::Unretained(this)));
}
void AuxOrganizationWindowController::PageStateChanged(tabs::TabHandle handle) {
  if (!Current()) return;
  if (const auto view = views_.find(handle);
      view != views_.end() && !view->second.logical_id.empty()) {
    const std::string id = view->second.logical_id;
    page_observers_.Notify(id);
    return;
  }
  Notify();
}
void AuxOrganizationWindowController::TitleChanged(tabs::TabHandle handle) {
  if (!Current()) return;
  InvalidateAutomaticArchive(handle);
  // A row shows its page's live title (EntryForDisplay) and whether it is
  // loading, so the rows showing this tab repaint now, and only they: a page
  // whose title ticks must not rebuild the window's lists each time. Only the
  // stored title waits for the gathered write below.
  if (const auto view = views_.find(handle);
      view != views_.end() && !view->second.logical_id.empty()) {
    const std::string id = view->second.logical_id;
    page_observers_.Notify(id);
  }
  dirty_titles_.insert(handle);
  if (titles_due_) {
    QueueReconcile();
  } else {
    ScheduleTitles();
  }
}
std::optional<std::u16string> AuxOrganizationWindowController::ReadAutomaticTitle(
    tabs::TabInterface* tab) const {
  if (!Current() || !tab || TabIndex(tab) < 0) return std::nullopt;
  auto* contents = tab->GetContents();
  if (!contents || contents->GetBrowserContext() != profile_) return std::nullopt;
  const auto* committed = contents->GetController().GetLastCommittedEntry();
  if (!committed) return std::nullopt;
  // GetTitle() falls back to the address: an extension page's isn't a name.
  if (committed->GetTitle().empty() &&
      (contents->GetController().NeedsReload() || contents->IsLoading() ||
       !contents->GetPrimaryMainFrame()->IsRenderFrameLive() ||
       committed->GetURL().SchemeIs(extensions::kExtensionScheme))) return std::nullopt;
  return contents->GetTitle();
}
struct AuxOrganizationWindowController::TitleWrite {
  organization::Command command;
  tabs::TabHandle handle;
  std::string document;
};
std::optional<AuxOrganizationWindowController::TitleWrite>
AuxOrganizationWindowController::PrepareTitle(tabs::TabHandle handle) {
  auto* service = Organization(browser_.get());
  auto* tab = handle.Get();
  if (!tab || TabIndex(tab) < 0 || !tab->GetContents() ||
      tab->GetContents()->GetBrowserContext() != profile_) return std::nullopt;
  const auto* identity = PageIdentity::FromWebContents(tab->GetContents());
  if (IsBookmarkTabExcluded(tab, model_) || (identity && identity->runtime_owned()) ||
      (!tab->IsPinned() && !OrdinaryEligible(*tab))) return std::nullopt;
  const auto view = views_.find(handle);
  if (view == views_.end() || view->second.document_id.empty() ||
      !view->second.pending_shared_url.empty() || dirty_navigation_.contains(handle)) return std::nullopt;
  const auto found = service->snapshot().entries.find(view->second.logical_id);
  if (found == service->snapshot().entries.end() || found->second.archived ||
      found->second.title_mode != organization::TitleMode::kAutomatic ||
      GetRememberedPinnedTabEntryId(*tab->GetContents()) != found->first) return std::nullopt;
  const auto url = LogicalTabUrl(*tab->GetContents());
  const auto observed_title = ReadAutomaticTitle(tab);
  if (!observed_title) return std::nullopt;
  const auto title = base::UTF16ToUTF8(*observed_title);
  if (!url.is_valid() || url.spec() != found->second.current_url ||
      url.spec() != view->second.loaded_url || url.spec().size() > 32768 ||
      title.empty() || title.size() > 4096 ||
      title.find('\0') != std::string::npos ||
      title == found->second.title) return std::nullopt;
  organization::Command command; command.action = organization::Action::kUpdateAutomaticTitle;
  command.id = found->first; command.url = url.spec(); command.title = title;
  return TitleWrite{std::move(command), handle, view->second.document_id};
}
void AuxOrganizationWindowController::PublishTabMetadata(MetadataFlush flush) {
  auto* service = Current() ? Organization(browser_.get()) : nullptr;
  if (!service || service->pending() || service->blocked() ||
      service->snapshot().bookmark_folder_move) return;
  auto context = CaptureOrganizationContext(*browser_);
  if (!context) return;

  // The storage batch is bounded by both its command count and its replay
  // record. Include enough overhead per command for its IDs and field lengths.
  constexpr size_t kMaxCommands = 512;
  constexpr size_t kCommandOverhead = 96;
  constexpr size_t kMaxBatchBytes = 100 * 1024;

  const bool activity_ready = activity_due_ || flush != MetadataFlush::kDue;
  const bool titles_ready =
      titles_due_ || flush == MetadataFlush::kClosingWindow;
  size_t bytes = 0;
  std::map<tabs::TabHandle, uint64_t> activity;
  std::vector<TitleWrite> titles;
  std::vector<organization::Command> commands;

  const auto take_activity = [&] {
    for (auto it = dirty_activation_.begin();
         it != dirty_activation_.end() && commands.size() < kMaxCommands &&
         bytes + kCommandOverhead <= kMaxBatchBytes;) {
      const auto [handle, time] = *it;
      it = dirty_activation_.erase(it);
      auto* tab = handle.Get();
      if (!tab || !tab->GetContents() || TabIndex(tab) < 0) continue;
      const auto id =
          GetRememberedPinnedTabEntryId(*tab->GetContents()).value_or("");
      const auto found = service->snapshot().entries.find(id);
      if (found == service->snapshot().entries.end() || found->second.archived ||
          found->second.kind != organization::EntryKind::kTab ||
          time <= found->second.last_active_unix_ms) continue;
      organization::Command command;
      command.action = organization::Action::kMarkTabActive;
      command.id = id;
      command.index = time;
      commands.push_back(std::move(command));
      activity.emplace(handle, time);
      bytes += kCommandOverhead;
    }
    if (activity_ready || dirty_activation_.empty()) {
      activity_flush_.Stop();
      activity_due_ = !dirty_activation_.empty();
    }
  };

  const auto take_titles = [&] {
    for (auto it = dirty_titles_.begin();
         it != dirty_titles_.end() && commands.size() < kMaxCommands;) {
      auto title = PrepareTitle(*it);
      if (title) {
        const size_t cost = kCommandOverhead + title->command.title.size() +
                            title->command.url.size();
        if (bytes + cost > kMaxBatchBytes) break;
        bytes += cost;
        commands.push_back(title->command);
        titles.push_back(std::move(*title));
      }
      it = dirty_titles_.erase(it);
    }
    if (titles_ready || dirty_titles_.empty()) {
      title_flush_.Stop();
      titles_due_ = !dirty_titles_.empty();
    }
  };

  // Bring the other kind forward only when there is already work to save.
  // No-op title notifications must not speed up periodic activity writes.
  if (activity_ready) take_activity();
  if (flush != MetadataFlush::kBeforeArchive &&
      (titles_ready || !commands.empty())) {
    take_titles();
  }
  if (!activity_ready && !commands.empty()) take_activity();

  if (commands.empty()) {
    QueueReconcile();
    return;
  }
  // Title commands still use live-document checks plus the model's URL and
  // automatic-mode checks. The common commit preserves the same Undo token.
  const auto generation = context->owner_generation;
  service->RecordTabMetadata(
      std::move(*context), std::move(commands),
      base::BindOnce(
          [](base::WeakPtr<AuxOrganizationWindowController> owner,
             std::map<tabs::TabHandle, uint64_t> activity,
             std::vector<TitleWrite> titles, std::string expected_generation,
             organization::CommitResult result) {
            if (!owner || !owner->Current()) return;
            auto* coordinator =
                organization::OrganizationProfileServiceFactory::GetForProfileIfExists(
                    owner->profile_);
            if (!coordinator ||
                coordinator->owner_generation() != expected_generation ||
                !coordinator->model() || coordinator->model()->blocked()) return;

            const bool retry = result.error == organization::Error::kBusy ||
                               result.error == organization::Error::kStaleRevision;
            if (retry && !activity.empty()) {
              for (const auto& [handle, time] : activity) {
                auto& dirty = owner->dirty_activation_[handle];
                dirty = std::max(dirty, time);
              }
              owner->activity_due_ = true;
            }
            for (const auto& write : titles) {
              auto* tab = write.handle.Get();
              const auto live = owner->views_.find(write.handle);
              if (!tab || owner->TabIndex(tab) < 0 || !tab->GetContents() ||
                  live == owner->views_.end() ||
                  live->second.logical_id != write.command.id ||
                  GetRememberedPinnedTabEntryId(*tab->GetContents()) !=
                      write.command.id) continue;
              const auto current_title = owner->ReadAutomaticTitle(tab);
              // A newer document/title can arrive during storage. Queue a
              // fresh native read in this profile instead of replaying it.
              if (retry ||
                  (result.error == organization::Error::kNone &&
                   (live->second.document_id != write.document ||
                    LogicalTabUrl(*tab->GetContents()).spec() != write.command.url ||
                    !current_title ||
                    base::UTF16ToUTF8(*current_title) != write.command.title))) {
                owner->dirty_titles_.insert(write.handle);
              }
            }
            owner->QueueReconcile();
          },
          weak_.GetWeakPtr(), std::move(activity), std::move(titles), generation));
}
bool AuxOrganizationWindowController::CanCleanup(const std::string& id) const {
  const auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked() || organization->pending() ||
      !organization->snapshot().cleanup_enabled || SessionRestore::IsRestoring(profile_)) return false;
  const auto& snapshot = organization->snapshot();
  const auto found = snapshot.entries.find(id);
  if (found == snapshot.entries.end() || found->second.archived ||
      found->second.kind != organization::EntryKind::kTab ||
      organization::HasRetention(snapshot, id) || !found->second.last_active_unix_ms ||
      !organization::CleanupIncludesSpace(snapshot, found->second.space_id)) return false;
  const int64_t now = base::Time::Now().InMillisecondsSinceUnixEpoch();
  if (now <= 0 || static_cast<uint64_t>(now) <= found->second.last_active_unix_ms ||
      static_cast<uint64_t>(now) - found->second.last_active_unix_ms <
          snapshot.cleanup_inactivity_hours * 3600000ULL) return false;
  bool safe = true;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
    if (browser->GetProfile() != profile_) return true;
    auto* controller = FromBrowser(browser);
    auto* tabs = browser->GetTabStripModel();
    if (!tabs) { safe = false; return false; }
    for (auto* tab : *tabs) {
      auto* contents = tab->GetContents();
      if (!contents || GetRememberedPinnedTabEntryId(*contents) != id) continue;
      if (!controller || !controller->Current() || !controller->OrdinaryEligible(*tab) || tab == tabs->GetActiveTab() || tab->IsPinned() ||
          controller->Protected(tab) || controller->HasPendingSharedUpdate(id) ||
          controller->dirty_navigation_.contains(tab->GetHandle()) ||
          controller->dirty_activation_.contains(tab->GetHandle()) ||
          LogicalTabUrl(*contents).spec() != found->second.current_url) {
        safe = false; return false;
      }
    }
    return true;
  });
  return safe;
}
bool AuxOrganizationWindowController::AdoptOneRecovery() {
  // Tabs just close; a page still open is a tab, never a row that can only be
  // kept or closed. Its closed record stays as it was (Undo, other devices).
  if (!Current() || automatic_archive_ || SessionRestore::IsRestoring(profile_)) return false;
  const auto* bookmarks = BookmarkModelFactory::GetForBrowserContext(profile_);
  for (const auto& row : RecoveryEntries()) {
    const auto handle = FindLocalView(row.id);
    if (!handle || organization::IsPin(row) || adopting_.contains(*handle) ||
        explicit_unloads_.contains(*handle) || handle->Get()->GetContents()->IsBeingDestroyed())
      continue;
    // A moved tab already has a home. The bookmark projection may take another
    // update to import the association, but Undo still needs its original ID.
    const auto bookmark = GetBookmarkTabRepresentation(handle->Get()->GetContents());
    if (bookmark && bookmarks && bookmarks->loaded() &&
        bookmarks::GetBookmarkNodeByID(bookmarks, bookmark->node_id)) {
      continue;
    }
    adopting_.insert(*handle);
    KeepIndependentCopy(row.id, base::BindOnce(
        [](base::WeakPtr<AuxOrganizationWindowController> owner, tabs::TabHandle handle,
           bool adopted) {
          // One that couldn't be adopted stays as it is rather than retrying every pass.
          if (!owner || !adopted) return;
          owner->adopting_.erase(handle);
          owner->QueueReconcile();
        }, weak_.GetWeakPtr(), *handle));
    return true;
  }
  return false;
}
bool AuxOrganizationWindowController::ArchiveOneClosedNewTab() {
  if (!Current() || !ready() || SessionRestore::IsRestoring(profile_)) return false;
  const auto* init = BrowserInitState::From(browser_.get());
  if (!init || init->is_aux_profile_switch_cache()) return false;
  auto* organization = Organization(browser_.get());
  if (!organization || organization->pending() || organization->blocked()) return false;
  const auto& snapshot = organization->snapshot();
  std::vector<std::string> rows;
  for (const auto& [id, entry] : snapshot.entries) {
    if (entry.archived || entry.kind != organization::EntryKind::kTab || organization::IsPin(entry) ||
        entry.keep_in_space || organization::HasRetention(snapshot, id)) continue;
    const GURL url(entry.current_url);
    if (!url.SchemeIs(content::kChromeUIScheme) ||
        (url.host() != chrome::kChromeUINewTabHost && url.host() != chrome::kChromeUINewTabPageHost)) continue;
    rows.push_back(id);
  }
  if (rows.empty()) return false;
  // Any tab in any window of this profile still showing a row's page keeps it.
  base::flat_set<std::string> open;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
    if (browser->GetProfile() != profile_) return true;
    for (auto* tab : *browser->GetTabStripModel())
      if (tab->GetContents())
        if (auto id = GetRememberedPinnedTabEntryId(*tab->GetContents())) open.insert(*std::move(id));
    return true;
  });
  const auto id = ClosedNewTabToArchive(rows, open, browser_shutdown::IsTryingToQuit());
  if (!id) return false;
  ArchiveEntry(*id, false, base::DoNothing());
  return true;
}
void AuxOrganizationWindowController::MaybeRunCleanup() {
  if (!Current() || !ready() || SessionRestore::IsRestoring(profile_)) return;
  const auto* init = BrowserInitState::From(browser_.get());
  if (!init || init->is_aux_profile_switch_cache()) return;
  auto* organization = Organization(browser_.get());
  if (!organization || organization->pending() || organization->blocked() ||
      !dirty_navigation_.empty() || !dirty_activation_.empty()) return;
  if (!cleanup_running_) {
    if (!organization->TryClaimCleanupPass()) return;
    cleanup_ids_.clear(); cleanup_cursor_ = 0;
    for (const auto& [id, entry] : organization->snapshot().entries)
      if (!entry.archived && entry.kind == organization::EntryKind::kTab &&
          entry.last_active_unix_ms && !organization::HasRetention(organization->snapshot(), id)) cleanup_ids_.push_back(id);
    cleanup_running_ = true;
  }
  if (!cleanup_waiting_) CleanupNext();
}
void AuxOrganizationWindowController::CleanupNext() {
  if (!Current() || !cleanup_running_ || cleanup_waiting_) return;
  auto* organization = Organization(browser_.get());
  if (!organization || organization->blocked()) { cleanup_running_ = false; return; }
  if (organization->pending()) return;  // Actual settlement schedules reconciliation.
  size_t examined = 0;
  while (cleanup_cursor_ < cleanup_ids_.size()) {
    if (++examined > 64) {
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
          base::BindOnce(&AuxOrganizationWindowController::CleanupNext, weak_.GetWeakPtr()));
      return;
    }
    const auto id = cleanup_ids_[cleanup_cursor_++];
    if (!CanCleanup(id)) continue;
    cleanup_waiting_ = true;
    ArchiveEntry(id, false, base::BindOnce(
        [](base::WeakPtr<AuxOrganizationWindowController> owner, bool completed) {
          if (!owner) return;
          owner->cleanup_waiting_ = false;
          if (!completed) {
            owner->cleanup_running_ = false; owner->cleanup_ids_.clear();
            return;  // Cancelled/uncertain cleanup never retries another close.
          }
          base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
              base::BindOnce(&AuxOrganizationWindowController::CleanupNext, owner));
        }, weak_.GetWeakPtr()), true);
    return;
  }
  cleanup_running_ = false; cleanup_ids_.clear();
}
void AuxOrganizationWindowController::InvalidateAutomaticArchive(
    tabs::TabHandle handle, uint64_t activated_at) {
  auto* tab = handle.Get();
  if (!Current() || !tab || TabIndex(tab) < 0 || !tab->GetContents()) return;
  const auto id = GetRememberedPinnedTabEntryId(*tab->GetContents());
  if (!id) return;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
    if (browser->GetProfile() != profile_) return true;
    auto* owner = FromBrowser(browser);
    auto* pending = owner ? owner->automatic_archive_.get() : nullptr;
    if (pending && pending->profile.get() == profile_ && pending->original.id == *id) {
      // Sticky cancellation: selecting then leaving a tab during the write is
      // still activity even if another window drains its queued timestamps.
      pending->cancelling = true;
      pending->activated_at = std::max(pending->activated_at, activated_at);
      owner->QueueReconcile();
    }
    return true;
  });
}
bool AuxOrganizationWindowController::AutomaticArchiveStillEligible() const {
  const auto* pending = automatic_archive_.get();
  if (!pending || !Current() || pending->cancelling ||
      pending->profile.get() != profile_ || SessionRestore::IsRestoring(profile_)) return false;
  auto* coordinator = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_);
  const auto* service = coordinator ? coordinator->model() : nullptr;
  if (!service || service->blocked() || service->pending() ||
      coordinator->owner_generation() != pending->generation) return false;
  const auto& snapshot = service->snapshot();
  const auto found = snapshot.entries.find(pending->original.id);
  if (found == snapshot.entries.end()) return false;
  const auto& entry = found->second;
  const auto& before = pending->original;
  const auto now = base::Time::Now().InMillisecondsSinceUnixEpoch();
  if (!entry.archived || entry.archive_operation_id != pending->operation_id ||
      entry.kind != organization::EntryKind::kTab || entry.current_url != before.current_url ||
      entry.launch_url != before.launch_url || entry.title != before.title ||
      entry.parent_id != before.parent_id || entry.space_id != before.space_id ||
      // Archiving stamps its own time on the row, and an archived row takes
      // no activity, so the age that made the tab eligible is the original's.
      entry.last_active_unix_ms < before.last_active_unix_ms ||
      !before.last_active_unix_ms || before.last_active_unix_ms > pending->cutoff ||
      !snapshot.cleanup_enabled || organization::HasRetention(snapshot, entry.id) ||
      !organization::CleanupIncludesSpace(snapshot, entry.space_id) || now <= 0 ||
      static_cast<uint64_t>(now) <= before.last_active_unix_ms ||
      static_cast<uint64_t>(now) - before.last_active_unix_ms <
          snapshot.cleanup_inactivity_hours * 3600000ULL) return false;
  // Every original view must still be this exact document. Successfully
  // unloaded targets are removed by our own close loop, never by URL matching.
  for (const auto& [owner, handle, logical, url, document] : pending->targets) {
    auto* tab = handle.Get();
    if (!owner || !owner->Current() || owner->profile_ != profile_ || !tab ||
        owner->TabIndex(tab) < 0 || !tab->GetContents()) return false;
    const auto view = owner->views_.find(handle);
    if (view == owner->views_.end() || view->second.logical_id != logical ||
        view->second.document_id != document || view->second.loaded_url != url ||
        GetRememberedPinnedTabEntryId(*tab->GetContents()) != logical ||
        LogicalTabUrl(*tab->GetContents()).spec() != url) return false;
  }
  bool safe = true;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
    if (browser->GetProfile() != profile_) return true;
    auto* owner = FromBrowser(browser);
    auto* tabs = browser->GetTabStripModel();
    if (!tabs) { safe = false; return false; }
    for (auto* tab : *tabs) {
      auto* contents = tab->GetContents();
      if (!contents || GetRememberedPinnedTabEntryId(*contents) != entry.id) continue;
      const bool captured = std::ranges::any_of(pending->targets, [&](const auto& target) {
        return std::get<0>(target).get() == owner && std::get<1>(target) == tab->GetHandle();
      });
      if (!captured || !owner || !owner->Current() || !owner->OrdinaryEligible(*tab) || tab == tabs->GetActiveTab() ||
          tab->IsPinned() || owner->Protected(tab) || owner->HasPendingSharedUpdate(entry.id) ||
          owner->dirty_activation_.contains(tab->GetHandle()) ||
          owner->dirty_navigation_.contains(tab->GetHandle())) {
        safe = false; return false;
      }
    }
    return true;
  });
  return safe;
}
void AuxOrganizationWindowController::FinishAutomaticArchive(
    const std::string& operation_id, bool success) {
  if (!automatic_archive_ || automatic_archive_->operation_id != operation_id) return;
  auto pending = std::move(automatic_archive_);
  const auto alive = weak_.GetWeakPtr();
  if (pending->reply) std::move(pending->reply).Run(success);
  if (alive) { QueueReconcile(); Notify(); }
}
void AuxOrganizationWindowController::AutomaticArchiveCommitted(
    const std::string& operation_id, bool committed) {
  if (!automatic_archive_ || automatic_archive_->operation_id != operation_id) return;
  if (!committed) { FinishAutomaticArchive(operation_id, false); return; }
  automatic_archive_->committed = true;
  while (true) {
    if (!AutomaticArchiveStillEligible()) {
      automatic_archive_->cancelling = true;
      ContinueAutomaticArchive();
      return;
    }
    if (automatic_archive_->targets.empty()) {
      FinishAutomaticArchive(operation_id, true);
      return;
    }
    const auto target = automatic_archive_->targets.back();
    const auto alive = weak_.GetWeakPtr();
    const bool closed = std::get<0>(target)->CloseViewNow(std::get<1>(target));
    if (!alive || !automatic_archive_ || automatic_archive_->operation_id != operation_id) return;
    if (!closed) {
      automatic_archive_->cancelling = true;
      ContinueAutomaticArchive();
      return;
    }
    automatic_archive_->targets.pop_back();
    // Recheck every remaining same-profile view after each synchronous close.
    // Close observers may activate a sibling or begin a real profile write.
  }
}
void AuxOrganizationWindowController::ContinueAutomaticArchive() {
  auto* pending = automatic_archive_.get();
  if (!pending || !pending->committed || pending->restoring) return;
  const auto operation_id = pending->operation_id;
  auto* coordinator = pending->profile ?
      organization::OrganizationProfileServiceFactory::GetForProfileIfExists(pending->profile.get()) : nullptr;
  auto* service = coordinator ? coordinator->model() : nullptr;
  if (!Current() || pending->profile.get() != profile_ || !service || service->blocked() ||
      coordinator->owner_generation() != pending->generation) {
    FinishAutomaticArchive(operation_id, false); return;
  }
  const auto& snapshot = service->snapshot();
  const auto found = snapshot.entries.find(pending->original.id);
  if (found == snapshot.entries.end() || !found->second.archived ||
      found->second.archive_operation_id != operation_id) {
    FinishAutomaticArchive(operation_id, false); return;
  }
  // Never retry a close after a cancellation, and never overwrite a newer
  // archive operation. Busy is temporary: the existing settlement observer
  // queues this compensation again using the then-current revision.
  pending->cancelling = true;
  if (service->pending()) return;
  organization::Context context{snapshot.profile_id, pending->generation,
      snapshot.revision, base::Uuid::GenerateRandomV4().AsLowercaseString()};
  organization::Command restore; restore.action = organization::Action::kRestore;
  restore.id = pending->original.id; restore.index = pending->original.order;
  std::vector<organization::Command> commands; commands.push_back(std::move(restore));
  if (pending->activated_at) {
    organization::Command activity; activity.action = organization::Action::kMarkTabActive;
    activity.id = pending->original.id; activity.index = pending->activated_at;
    commands.push_back(std::move(activity));
  }
  pending->restoring = true;
  service->ExecuteBatch(std::move(context), std::move(commands), base::BindOnce(
      [](base::WeakPtr<AuxOrganizationWindowController> owner, std::string operation,
         base::ScopedClosureRunner dropped, organization::CommitResult result) {
        dropped.ReplaceClosure({});
        if (!owner || !owner->automatic_archive_ ||
            owner->automatic_archive_->operation_id != operation) return;
        auto* state = owner->automatic_archive_.get();
        auto* current = state->profile ? organization::OrganizationProfileServiceFactory::GetForProfileIfExists(state->profile.get()) : nullptr;
        const auto* model = current ? current->model() : nullptr;
        if (result.error == organization::Error::kNone && owner->Current() &&
            owner->profile_ == state->profile.get() && model && !model->blocked() &&
            current->owner_generation() == state->generation) {
          const auto id = state->original.id;
          // Another window may have consumed a queued navigation while this
          // identity was briefly archived. Requeue genuine divergent commits
          // against the now-restored ID; never navigate/replace a native view.
          ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
            if (browser->GetProfile() != state->profile.get()) return true;
            auto* controller = FromBrowser(browser);
            if (!controller || !controller->Current()) return true;
            for (auto* tab : *controller->model_) {
              auto* contents = tab->GetContents();
              if (!contents || GetRememberedPinnedTabEntryId(*contents) != id) continue;
              if (LogicalTabUrl(*contents).spec() != state->original.current_url)
                controller->dirty_navigation_.insert(tab->GetHandle());
            }
            controller->QueueReconcile();
            return true;
          });
        }
        // Even successful durable compensation means cleanup was cancelled.
        // Refusal/uncertainty/owner loss leaves the native recovery untouched.
        owner->FinishAutomaticArchive(operation, false);
      }, weak_.GetWeakPtr(), operation_id,
      base::ScopedClosureRunner(base::BindOnce(
          &AuxOrganizationWindowController::FinishAutomaticArchive,
          weak_.GetWeakPtr(), operation_id, false))));
}
bool AuxOrganizationWindowController::Protected(tabs::TabInterface* tab, bool include_unload_events) const {
  if (!Current() || !tab || TabIndex(tab) < 0 || tab->IsSplit()) return true;
  auto* contents = tab->GetContents();
  if (!contents || contents->GetBrowserContext() != profile_ || contents->IsLoading() ||
      contents->IsCurrentlyAudible() || contents->IsBeingCaptured() ||
      (include_unload_events && contents->NeedToFireBeforeUnloadOrUnloadEvents()) ||
      IsBookmarkTabExcluded(tab, model_)) return true;
  // Use actual selected-product activity owners. The older independent
  // EgressController/creator service is not in this build and is not authority.
  const auto* identity = PageIdentity::FromWebContents(contents);
  if (identity && identity->runtime_owned()) return true;
  if (content::DevToolsAgentHost::HasFor(contents) &&
      content::DevToolsAgentHost::GetOrCreateFor(contents)->IsAttached()) return true;
  const auto capture = MediaCaptureDevicesDispatcher::GetInstance()->GetMediaStreamCaptureIndicator();
  if (capture->IsCapturingUserMedia(contents) || capture->IsBeingMirrored(contents) ||
      capture->IsCapturingTab(contents) || capture->IsCapturingWindow(contents) || capture->IsCapturingDisplay(contents)) return true;
  // Conservative profile-wide protection until a download can be attributed
  // exactly to a view; unknown ownership never authorizes an unload.
  return profile_->GetDownloadManager()->InProgressCount() != 0;
}
void AuxOrganizationWindowController::SplitLogicalTabs(
    const std::string& source, const std::string& target, bool stacked, bool leading,
    base::OnceCallback<void(bool)> reply) {
  // The two tabs are found by their own IDs: a tab elsewhere in the window
  // still registering has nothing to do with them.
  if (!Current() || source.empty() || target.empty() || source == target) {
    std::move(reply).Run(false); return;
  }
  OpenLogicalTab(target, base::BindOnce(
      [](base::WeakPtr<AuxOrganizationWindowController> owner, std::string source_id,
         std::string target_id, bool vertical, bool before, base::OnceCallback<void(bool)> done, bool opened) {
        if (!owner || !opened) { std::move(done).Run(false); return; }
        owner->OpenLogicalTab(source_id, base::BindOnce(
            [](base::WeakPtr<AuxOrganizationWindowController> current, std::string source_key,
               std::string target_key, bool is_vertical, bool insert_before, base::OnceCallback<void(bool)> completed, bool source_opened) {
              if (!current || !current->Current() || !source_opened) {
                std::move(completed).Run(false); return;
              }
              tabs::TabInterface* source_tab = nullptr;
              tabs::TabInterface* target_tab = nullptr;
              for (int i = 0; i < current->model_->count(); ++i) {
                auto* tab = current->model_->GetTabAtIndex(i);
                if (!tab->GetContents()) continue;
                auto logical_id = GetRememberedPinnedTabEntryId(*tab->GetContents());
                if (logical_id == source_key) source_tab = tab;
                if (logical_id == target_key) target_tab = tab;
              }
              const bool joined = JoinNativeSplit(*current->browser_, target_tab, source_tab,
                  is_vertical ? split_tabs::SplitPaneTree::Axis::kVertical
                              : split_tabs::SplitPaneTree::Axis::kHorizontal, insert_before);
              current->QueueReconcile();
              std::move(completed).Run(joined);
            }, owner, source_id, target_id, vertical, before, std::move(done)));
      }, weak_.GetWeakPtr(), source, target, stacked, leading, std::move(reply)));
}

void AuxOrganizationWindowController::OpenLogicalTab(const std::string& id, base::OnceCallback<void(bool)> reply) {
  OpenLogicalTabNow(id, std::move(reply), /*wait_for_save=*/true);
}
void AuxOrganizationWindowController::OpenLogicalTabNow(const std::string& id, base::OnceCallback<void(bool)> reply,
                                                        bool wait_for_save) {
  auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked() || (organization->pending() && !wait_for_save)) {
    std::move(reply).Run(false); return;
  }
  if (organization->pending()) {
    // A save in flight (a title, an activity time) is waited out, not a
    // reason to refuse: the entry is read once it has settled.
    auto waiting = base::MakeRefCounted<base::RefCountedData<base::OnceCallback<void(bool)>>>(std::move(reply));
    RunWhenOrganizationSettles(browser_->GetWeakPtr(), base::BindOnce(
        [](base::WeakPtr<AuxOrganizationWindowController> self, std::string id,
           scoped_refptr<base::RefCountedData<base::OnceCallback<void(bool)>>> waiting,
           organization::OrganizationService&, organization::Context,
           organization::OrganizationService::Reply settled) {
          std::move(settled).Run({organization::Error::kNone});
          if (!waiting->data) return;
          if (!self) { std::move(waiting->data).Run(false); return; }
          self->OpenLogicalTab(id, std::move(waiting->data));
        }, weak_.GetWeakPtr(), id, waiting),
        base::BindOnce([](scoped_refptr<base::RefCountedData<base::OnceCallback<void(bool)>>> waiting,
                          organization::CommitResult result) {
          if (result.error != organization::Error::kNone && waiting->data)
            std::move(waiting->data).Run(false);
        }, waiting));
    return;
  }
  const auto found = organization->snapshot().entries.find(id);
  if (found == organization->snapshot().entries.end() || found->second.archived ||
      found->second.kind != organization::EntryKind::kTab) { std::move(reply).Run(false); return; }
  tabs::TabInterface* existing = LiveTabForLogicalId(id);
  if (existing && (TabIndex(existing) == TabStripModel::kNoTab || !existing->GetContents() ||
                   GetRememberedPinnedTabEntryId(*existing->GetContents()) != id)) {
    existing = nullptr;
  }
  if (!existing) {
    for (auto* tab : *model_) {
      if (tab->GetContents() && GetRememberedPinnedTabEntryId(*tab->GetContents()) == id) {
        existing = tab;
        break;
      }
    }
  }
  if (existing) {
    const auto alive = weak_.GetWeakPtr();
    const auto handle = existing->GetHandle();
    model_->ActivateTabAt(TabIndex(existing), TabStripUserGestureDetails(TabStripUserGestureDetails::GestureType::kNone));
    if (alive && Current()) RecordActivation(handle);
    std::move(reply).Run(true); return;
  }
  const auto entry = found->second; const GURL url(entry.current_url);
  if (!url.is_valid()) { std::move(reply).Run(false); return; }
  // The real navigator remains the owner of navigation policy, schemes and
  // permissions. No other window is focused, navigated, or detached.
  const auto alive = weak_.GetWeakPtr();
  opening_ = true;
  NavigateParams params(browser_.get(), url, ui::PAGE_TRANSITION_AUTO_BOOKMARK);
  params.disposition = WindowOpenDisposition::kNewForegroundTab;
  Navigate(&params);
  if (alive) opening_ = false;
  if (!alive || !Current() || !params.navigated_or_inserted_contents) { std::move(reply).Run(false); return; }
  auto* contents = params.navigated_or_inserted_contents.get();
  const int index = model_->GetIndexOfWebContents(contents);
  if (index < 0 || contents->GetBrowserContext() != profile_) { std::move(reply).Run(false); return; }
  PersistIdentity(model_->GetTabAtIndex(index)->GetHandle(), id);
  RecordActivation(model_->GetTabAtIndex(index)->GetHandle());
  if (organization::IsPin(entry)) model_->SetTabPinned(index, true);
  if (alive) QueueReconcile();
  std::move(reply).Run(static_cast<bool>(alive));
}
bool AuxOrganizationWindowController::IsExplicitUnload(tabs::TabHandle handle) const { return explicit_unloads_.contains(handle); }
bool AuxOrganizationWindowController::CloseViewNow(tabs::TabHandle handle, bool historical) {
  return !Protected(handle.Get()) && CloseRequestedView(handle, historical);
}
bool AuxOrganizationWindowController::CloseRequestedView(tabs::TabHandle handle, bool historical) {
  auto* tab = handle.Get();
  if (!Current() || !tab || TabIndex(tab) < 0) return true;
  const auto alive = weak_.GetWeakPtr();
  // Closing a tab leaves the next page in this Space, or a fresh New Tab
  // when the closed tab was the last one. Window close is handled separately.
  // A pane closed out of a split leaves the rest of that split in front, a
  // neighbour of it selected: the split stays together, one pane fewer.
  tabs::TabInterface* neighbour = nullptr;
  if (model_->GetActiveTab() == tab && tab->GetSplit() && model_->ContainsSplit(*tab->GetSplit())) {
    const auto members = model_->GetSplitData(*tab->GetSplit())->ListTabs();
    const auto at = std::ranges::find(members, tab);
    if (members.size() > 1 && at != members.end())
      neighbour = std::next(at) != members.end() ? *std::next(at) : *std::prev(at);
  }
  if (neighbour) {
    model_->ActivateTabAt(TabIndex(neighbour),
                          TabStripUserGestureDetails(TabStripUserGestureDetails::GestureType::kOther));
    if (!alive || !Current() || !handle.Get()) return true;
  } else if (model_->GetActiveTab() == tab) {
    if (const auto* organization = Organization(browser_.get());
        organization && !organization->blocked()) {
      ShowSpacePage(organization->snapshot(), {tab});
    }
    if (!alive || !Current() || !handle.Get()) return true;
    if (model_->count() == 1) {
      model_->delegate()->AddTabAt(GURL(chrome::kChromeUINewTabURL), -1, true);
      if (!alive || !Current() || !handle.Get()) return true;
      if (model_->count() == 1) return false;
    }
  }
  // A page with an unload handler closes later, when the handler has run; it
  // stays this close until then, so its return isn't taken for a new Cmd+W and
  // the open page isn't adopted back as a tab. Its removal ends it.
  explicit_unloads_.insert(handle);
  model_->CloseWebContentsAt(TabIndex(handle.Get()),
                             CLOSE_USER_GESTURE | (historical ? CLOSE_CREATE_HISTORICAL_TAB : 0));
  if (!alive) return !handle.Get();
  if (!handle.Get() || TabIndex(handle.Get()) < 0) {
    explicit_unloads_.erase(handle);
    return true;
  }
  return handle.Get()->GetContents()->NeedToFireBeforeUnloadOrUnloadEvents();
}
bool AuxOrganizationWindowController::UnloadViewNow(tabs::TabHandle handle) {
  auto* tab = handle.Get();
  if (!tab || TabIndex(tab) < 0 || !tab->GetContents()) return false;
  // A split keeps its layout through a page, not a parked tab.
  if (tab->IsSplit()) return CloseRequestedView(handle);
  const auto live = views_.find(handle);
  if (live == views_.end() || live->second.document_id.empty()) return false;
  const auto logical = live->second.logical_id;
  const auto document = live->second.document_id;
  const auto page = PageIdentity::GetOrCreate(profile_, tab->GetContents());
  const auto alive = weak_.GetWeakPtr();
  if (model_->GetActiveTab() == tab) {
    // A retained page must not immediately reload because it stayed selected.
    // Use this window's existing visible user page, or the real new-tab owner.
    tabs::TabHandle next;
    const auto* organization = Organization(browser_.get());
    if (!organization || organization->blocked() || !HasOrdinaryEligibility()) return false;
    for (auto* candidate : *model_) {
      auto* contents = candidate->GetContents();
      if (candidate == tab || !contents || contents->GetBrowserContext() != profile_ ||
          candidate->IsSplit() || IsBookmarkTabExcluded(candidate, model_) ||
          (!candidate->IsPinned() && !OrdinaryEligible(*candidate))) continue;
      const auto* identity = PageIdentity::FromWebContents(contents);
      if (identity && identity->runtime_owned()) continue;
      const auto id = GetRememberedPinnedTabEntryId(*contents).value_or("");
      const auto entry = organization->snapshot().entries.find(id);
      if (entry != organization->snapshot().entries.end() && !entry->second.archived &&
          organization::ScopeSpace(entry->second.space_id) == active_space_) {
        next = candidate->GetHandle(); break;
      }
    }
    if (next.Get()) {
      model_->ActivateTab(next.Get());
    } else {
      NavigateParams params(browser_.get(), GURL(chrome::kChromeUINewTabURL), ui::PAGE_TRANSITION_TYPED);
      params.disposition = WindowOpenDisposition::kNewForegroundTab;
      Navigate(&params);
    }
  }
  if (!alive || !Current()) return false;
  tab = handle.Get();
  const auto current = views_.find(handle);
  if (!tab || TabIndex(tab) < 0 || model_->GetActiveTab() == tab ||
      !tab->GetContents() || current == views_.end() ||
      current->second.logical_id != logical || current->second.document_id != document ||
      GetRememberedPinnedTabEntryId(*tab->GetContents()) != logical ||
      PageIdentity::GetOrCreate(profile_, tab->GetContents()) != page) return false;
  auto* lifecycle = resource_coordinator::TabLifecycleUnitExternal::FromWebContents(tab->GetContents());
  if (!lifecycle) return false;
  const bool discarded = lifecycle->GetTabState() == mojom::LifecycleUnitState::DISCARDED ||
      lifecycle->DiscardTab(mojom::LifecycleUnitDiscardReason::EXTERNAL);
  // Chromium may replace WebContents or discard it in place. Both retain this
  // native tab, history and exact draft identity; neither closes/shared-archives
  // a logical record. Reacquire after synchronous replacement notifications.
  if (!alive || !Current()) return false;
  tab = handle.Get();
  auto* contents = tab ? tab->GetContents() : nullptr;
  auto* current_lifecycle = contents
      ? resource_coordinator::TabLifecycleUnitExternal::FromWebContents(contents) : nullptr;
  const auto* identity = contents ? PageIdentity::FromWebContents(contents) : nullptr;
  const bool retained = discarded && tab && TabIndex(tab) >= 0 && contents &&
      contents->GetBrowserContext() == profile_ && current_lifecycle &&
      current_lifecycle->GetTabState() == mojom::LifecycleUnitState::DISCARDED &&
      identity && identity->id() == page && GetRememberedPinnedTabEntryId(*contents) == logical;
  if (retained) { QueueReconcile(); Notify(); }
  return retained;
}
void AuxOrganizationWindowController::EnsureSavedThenClose(tabs::TabHandle handle, base::OnceCallback<void(bool)> reply) {
  auto* organization = Organization(browser_.get());
  auto* tab = handle.Get();
  if (!tab || !tab->GetContents()) { std::move(reply).Run(false); return; }
  const auto id = GetRememberedPinnedTabEntryId(*tab->GetContents()).value_or("");
  if (!organization || !organization->snapshot().entries.contains(id)) { std::move(reply).Run(false); return; }
  // Closing this view is not acceptance of a remote URL, nor permission to
  // overwrite its newer shared record with this view's older document.
  if (organization->snapshot().entries.at(id).archived || HasPendingSharedUpdate(id)) {
    std::move(reply).Run(UnloadViewNow(handle)); return;
  }
  auto commands = NavigationCommands(organization->snapshot().entries.at(id), *tab->GetContents());
  if (commands.empty()) { std::move(reply).Run(UnloadViewNow(handle)); return; }
  auto context = CaptureOrganizationContext(*browser_);
  if (!context) { std::move(reply).Run(false); return; }
  const auto view = views_.find(handle);
  if (view == views_.end() || view->second.logical_id != id || view->second.document_id.empty()) {
    std::move(reply).Run(false); return;
  }
  const auto document = view->second.document_id;
  const auto generation = context->owner_generation;
  const std::string url = tab->GetContents()->GetLastCommittedURL().spec();
  organization->ExecuteBatch(std::move(*context), std::move(commands), base::BindOnce(
      [](base::WeakPtr<AuxOrganizationWindowController> owner, tabs::TabHandle handle,
         std::string logical, std::string document, std::string generation, std::string url,
         base::OnceCallback<void(bool)> reply, organization::CommitResult result) {
        bool closed = false;
        if (owner && owner->Current() && result.error == organization::Error::kNone) {
          auto* tab = handle.Get();
          auto* coordinator = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(owner->profile_);
          const auto live = owner->views_.find(handle);
          // The URL alone cannot identify the document: a same-URL reload or
          // replacement can finish while this physical save is in progress.
          // Only the originally requested native view may be closed.
          if (coordinator && coordinator->owner_generation() == generation &&
              coordinator->model() && !coordinator->model()->blocked() && tab &&
              owner->TabIndex(tab) >= 0 && tab->GetContents() &&
              tab->GetContents()->GetBrowserContext() == owner->profile_ &&
              live != owner->views_.end() && live->second.logical_id == logical &&
              live->second.document_id == document &&
              GetRememberedPinnedTabEntryId(*tab->GetContents()) == logical &&
              tab->GetContents()->GetLastCommittedURL().spec() == url)
            closed = owner->UnloadViewNow(handle);
        }
        std::move(reply).Run(closed);
      }, weak_.GetWeakPtr(), handle, id, document, generation, url, std::move(reply)));
}
AuxOrganizationWindowController::ManualUnload::~ManualUnload() {
  if (reply) std::move(reply).Run(false);
}
void AuxOrganizationWindowController::FinishManualUnload(tabs::TabHandle handle, bool unloaded) {
  auto request = manual_unloads_.extract(handle);
  if (request.empty()) return;
  auto reply = std::move(request.mapped().reply);
  if (reply) std::move(reply).Run(unloaded);
}
void AuxOrganizationWindowController::CancelManualUnload(content::WebContents* contents) {
  if (!Current() || !contents || contents->GetBrowserContext() != profile_) return;
  const int index = model_->GetIndexOfWebContents(contents);
  if (index >= 0) FinishManualUnload(model_->GetTabAtIndex(index)->GetHandle(), false);
}
void AuxOrganizationWindowController::UnloadLogicalTab(const std::string& id, base::OnceCallback<void(bool)> reply) {
  if (!Current()) { std::move(reply).Run(false); return; }
  for (auto* tab : *model_) if (tab->GetContents() && GetRememberedPinnedTabEntryId(*tab->GetContents()) == id) {
    if (Protected(tab, false) || manual_unloads_.contains(tab->GetHandle())) {
      std::move(reply).Run(false); return;
    }
    const auto handle = tab->GetHandle();
    auto& request = manual_unloads_[handle];
    request.document = tab->GetContents()->GetPrimaryMainFrame()->GetWeakDocumentPtr();
    request.reply = std::move(reply);
    // The original native close dispatches beforeunload. Its accepted close
    // re-enters HandleClose; that exact document is then saved and discarded.
    model_->CloseWebContentsAt(TabIndex(tab), CLOSE_USER_GESTURE);
    return;
  }
  // Already-unloaded logical entries are successful only if they still exist.
  auto* organization = Organization(browser_.get());
  std::move(reply).Run(organization && organization->snapshot().entries.contains(id) &&
      !organization->snapshot().entries.at(id).archived);
}
void AuxOrganizationWindowController::ArchiveLogicalEntry(const std::string& id, base::OnceCallback<void(bool)> reply) {
  ArchiveEntry(id, false, std::move(reply));
}
void AuxOrganizationWindowController::ArchiveFolderAndContents(const std::string& id, base::OnceCallback<void(bool)> reply) {
  ArchiveEntry(id, true, std::move(reply));
}
void AuxOrganizationWindowController::ArchiveLogicalEntries(std::vector<std::string> ids, base::OnceCallback<void(bool)> reply) {
  ArchiveEntries(std::move(ids), false, std::move(reply));
}
void AuxOrganizationWindowController::AnnounceStatus(const std::u16string& message,
                                                     const std::string& undo_token) {
  status_observers_.Notify(message, undo_token);
}
std::string AuxOrganizationWindowController::TakeArchiveUndoToken() {
  return std::exchange(archive_undo_token_, std::string());
}
base::CallbackListSubscription AuxOrganizationWindowController::ObserveStatus(StatusCallback callback) {
  return status_observers_.Add(std::move(callback));
}
void AuxOrganizationWindowController::ArchiveEntry(const std::string& id, bool allow_pinned_folder,
                                                   base::OnceCallback<void(bool)> reply, bool automated) {
  ArchiveEntries({id}, allow_pinned_folder, std::move(reply), automated);
}
void AuxOrganizationWindowController::ArchiveEntries(std::vector<std::string> ids, bool allow_pinned_folder,
                                                     base::OnceCallback<void(bool)> reply, bool automated) {
  auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked() || (automated && organization->pending())) {
    std::move(reply).Run(false); return;
  }
  // As for a close: gathered activity lands first.
  if (!automated && !dirty_activation_.empty() && !organization->pending())
    PublishTabMetadata(MetadataFlush::kBeforeArchive);
  if (organization->pending()) {
    deferred_archives_.push_back({std::move(ids), allow_pinned_folder, std::move(reply)});
    return;
  }
  const auto& snapshot = organization->snapshot();
  // One save for all of them, so one Undo brings them all back; an entry that
  // changed while this waited just drops out.
  std::erase_if(ids, [&](const std::string& id) {
    const auto found = snapshot.entries.find(id);
    if (found == snapshot.entries.end() || (automated && !CanCleanup(id))) return true;
    const auto& entry = found->second;
    return entry.archived || (organization::IsPin(entry) &&
        (!allow_pinned_folder || entry.kind != organization::EntryKind::kFolder ||
         !snapshot.spaces.contains(active_space_)));
  });
  if (ids.empty()) { std::move(reply).Run(false); return; }
  if (!automated) {
    // Archiving moves an entry among the archived ones; Recently Closed keeps
    // the place it had in its list (PopulateReopenExtraData).
    for (const auto& id : ids) {
      std::erase_if(closed_orders_, [&](const auto& closed) { return closed.first == id; });
      closed_orders_.emplace_back(id, snapshot.entries.at(id).order);
    }
    constexpr size_t kClosedOrders = 32;
    if (closed_orders_.size() > kClosedOrders)
      closed_orders_.erase(closed_orders_.begin(), closed_orders_.end() - kClosedOrders);
  }
  std::set<std::string> subtree(ids.begin(), ids.end());
  for (size_t depth = 0; depth < organization::kMaxDepth; ++depth) {
    bool added = false;
    for (const auto& [entry_id, descendant] : snapshot.entries)
      if (!descendant.archived && subtree.contains(descendant.parent_id) && subtree.insert(entry_id).second) added = true;
    if (!added) break;
  }
  auto context = CaptureOrganizationContext(*browser_);
  if (!context) { std::move(reply).Run(false); return; }
  const std::string generation = context->owner_generation;
  // Automatic cleanup removes only exact, currently unprotected documents after
  // the durable commit; all others remain as local recovery views. A person's
  // archive closes every open view as Cmd+W does (HandleClose): a load, sound,
  // the agent's debugger or a download elsewhere never hold it open.
  using Target = AutomaticArchive::Target;
  std::vector<Target> targets;
  bool owned = true;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
    if (browser->GetProfile() != profile_) return true;
    auto* controller = FromBrowser(browser);
    for (auto* tab : *browser->GetTabStripModel()) {
      auto* contents = tab->GetContents();
      if (!contents || !subtree.contains(GetRememberedPinnedTabEntryId(*contents).value_or(""))) continue;
      if (!controller || !controller->Current()) { owned = false; return false; }
      const auto logical = GetRememberedPinnedTabEntryId(*contents).value();
      const auto view = controller->views_.find(tab->GetHandle());
      if (view == controller->views_.end() ||
          (automated && (controller->Protected(tab) ||
                         LogicalTabUrl(*contents).spec() != snapshot.entries.at(logical).current_url))) {
        if (automated) { owned = false; return false; }
        continue;
      }
      targets.emplace_back(controller->weak_.GetWeakPtr(), tab->GetHandle(), logical,
          LogicalTabUrl(*contents).spec(), view->second.document_id);
    }
    return true;
  });
  if (!owned || (automated && !CanCleanup(ids.front()))) { std::move(reply).Run(false); return; }
  const auto profile = profile_->GetWeakPtr();
  auto profile_lifetime = ScopedProfileKeepAlive::TryAcquire(profile_, ProfileKeepAliveOrigin::kChromeViewsDelegate);
  if (!profile_lifetime) { std::move(reply).Run(false); return; }
  std::vector<organization::Command> commands;
  for (const auto& id : ids) {
    if (organization::IsPin(snapshot.entries.at(id))) {
      organization::Command move; move.action = organization::Action::kMoveEntry;
      move.id = id; move.space_id = active_space_; move.index = std::numeric_limits<uint64_t>::max();
      commands.push_back(std::move(move));
    }
    organization::Command command; command.action = organization::Action::kArchive; command.id = id;
    commands.push_back(std::move(command));
  }
  if (automated) {
    if (automatic_archive_) { std::move(reply).Run(false); return; }
    const auto now = base::Time::Now().InMillisecondsSinceUnixEpoch();
    const auto age = snapshot.cleanup_inactivity_hours * 3600000ULL;
    if (now <= 0 || static_cast<uint64_t>(now) < age) { std::move(reply).Run(false); return; }
    auto pending = std::make_unique<AutomaticArchive>();
    pending->original = snapshot.entries.at(ids.front()); pending->operation_id = context->operation_id;
    pending->generation = generation; pending->profile = profile;
    pending->profile_lifetime = std::move(profile_lifetime);
    pending->targets = std::move(targets); pending->reply = std::move(reply);
    pending->cutoff = static_cast<uint64_t>(now) - age;
    const auto operation_id = pending->operation_id;
    automatic_archive_ = std::move(pending);
    organization->ExecuteBatch(std::move(*context), std::move(commands), base::BindOnce(
        [](base::WeakPtr<AuxOrganizationWindowController> owner, std::string operation,
           base::ScopedClosureRunner dropped, organization::CommitResult result) {
          dropped.ReplaceClosure({});
          if (owner) owner->AutomaticArchiveCommitted(operation, result.error == organization::Error::kNone);
        }, weak_.GetWeakPtr(), operation_id,
        base::ScopedClosureRunner(base::BindOnce(
            &AuxOrganizationWindowController::FinishAutomaticArchive,
            weak_.GetWeakPtr(), operation_id, false))));
    return;
  }
  // Storage refusal/uncertainty leaves every native view untouched. Once the
  // shared archive is durable, late navigation, protection, close refusal, or
  // a newly attached view remains recoverable under that archived identity.
  organization->ExecuteBatch(std::move(*context), std::move(commands), base::BindOnce(
      [](base::WeakPtr<AuxOrganizationWindowController> self,
         std::unique_ptr<ScopedProfileKeepAlive> profile_lifetime,
         base::WeakPtr<Profile> expected_profile, std::string expected_generation,
         std::vector<Target> captured_targets, base::OnceCallback<void(bool)> done,
         organization::CommitResult result) {
        auto* coordinator = expected_profile ? organization::OrganizationProfileServiceFactory::GetForProfileIfExists(expected_profile.get()) : nullptr;
        if (result.error != organization::Error::kNone || !coordinator ||
            coordinator->owner_generation() != expected_generation || !coordinator->model() ||
            coordinator->model()->blocked()) { std::move(done).Run(false); return; }
        // The closes below save too; the archive's own Undo is this one.
        if (self) self->archive_undo_token_ = result.undo_token;
        for (const auto& [owner, handle, logical, url, document] : captured_targets) {
          auto* tab = handle.Get();
          if (!owner || !owner->Current() || owner->profile_ != expected_profile.get() ||
              !tab || owner->TabIndex(tab) < 0 || !tab->GetContents()) continue;
          auto* current_owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(expected_profile.get());
          const auto* current_model = current_owner ? current_owner->model() : nullptr;
          if (!current_model || current_model->blocked() || current_model->pending() ||
              current_owner->owner_generation() != expected_generation ||
              !current_model->snapshot().entries.contains(logical) ||
              !current_model->snapshot().entries.at(logical).archived) continue;
          const auto live = owner->views_.find(handle);
          if (live == owner->views_.end() || live->second.document_id != document ||
              GetRememberedPinnedTabEntryId(*tab->GetContents()) != logical ||
              LogicalTabUrl(*tab->GetContents()).spec() != url) continue;
          // The person closed it, so it goes to Recently Closed and runs its
          // unload as a close does; automatic cleanup closes through
          // AutomaticArchiveCommitted instead and stays out.
          owner->CloseRequestedView(handle, /*historical=*/true);
        }
        // Publication already queues every same-profile controller refresh.
        // Success describes shared membership, not destruction of protected work.
        std::move(done).Run(true);
      }, weak_.GetWeakPtr(), std::move(profile_lifetime), profile, generation, std::move(targets),
      std::move(reply)));
}
bool AuxOrganizationWindowController::HandleClose(tabs::TabHandle handle) {
  if (!Current() || model_->closing_all() || IsExplicitUnload(handle)) return false;
  auto* tab = handle.Get(); if (!tab || !tab->GetContents()) return false;
  if (aux::ghost::IsGhost(tab->GetContents())) {
    if (tab->GetContents()->NeedToFireBeforeUnloadOrUnloadEvents()) {
      return false;
    }
    if (model_->GetActiveTab() != tab && model_->count() > 1) {
      return false;
    }
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
            [](base::WeakPtr<AuxOrganizationWindowController> self, tabs::TabHandle target) {
              if (self && self->Current() && !self->model_->closing_all())
                self->CloseRequestedView(target, /*historical=*/false);
            }, weak_.GetWeakPtr(), handle));
    return true;
  }
  const auto id = GetRememberedPinnedTabEntryId(*tab->GetContents()).value_or("");
  auto* organization = Organization(browser_.get());
  if (id.empty() || !organization || organization->blocked() ||
      !organization->snapshot().entries.contains(id)) {
    if (model_->count() != 1 || !IsNewTabPage(*tab->GetContents()))
      return false;
    // The tab strip owns the current close dispatch. Insert its successor once
    // dispatch returns, then close the same tab through the normal unload path.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
            [](base::WeakPtr<AuxOrganizationWindowController> self, tabs::TabHandle target) {
              if (self && self->Current() && !self->model_->closing_all())
                self->CloseRequestedView(target, /*historical=*/false);
            }, weak_.GetWeakPtr(), handle));
    return true;
  }
  // Closing is the person's call, whatever the page is doing: a load, sound, a
  // hover card's thumbnail capture or a download elsewhere never hold it open.
  // Protected() is for what Aux puts away on its own. Storage that can't record
  // the close doesn't hold it open either.
  if (tab->GetContents()->NeedToFireBeforeUnloadOrUnloadEvents()) {
    // The content script installs a visibilitychange listener on
    // ordinary pages. That listener requires native unload dispatch, but is
    // not evidence that the page must remain as an archived recovery view.
    // Continue the ORIGINAL close through TabStripModel/UnloadController.
    // A real beforeunload cancellation leaves the shared record untouched;
    // accepted native CloseContents re-enters with the unload bit cleared,
    // then the existing exact durable archive/close path runs below.
    return false;
  }
  auto* coordinator = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_);
  const auto view = views_.find(handle);
  if (!coordinator || coordinator->model() != organization || view == views_.end() ||
      view->second.document_id.empty()) {
    // No durable owner to archive through: close it the ordinary way.
    return false;
  }
  // Gathered activity lands before the close archives the tab, so Archived
  // tabs keeps its order; the close waits for that write.
  if (!dirty_activation_.empty() && !organization->pending())
    PublishTabMetadata(MetadataFlush::kBeforeArchive);
  ManualClose request{handle, tab->GetContents()->GetPrimaryMainFrame()->GetWeakDocumentPtr(),
      profile_->GetWeakPtr(), id, view->second.document_id,
      tab->GetContents()->GetLastCommittedURL().spec(), coordinator->owner_generation()};
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, base::BindOnce(
      &AuxOrganizationWindowController::ContinueManualClose, weak_.GetWeakPtr(), std::move(request)));
  return true;
}
void AuxOrganizationWindowController::ContinueManualClose(ManualClose request) {
  base::ScopedClosureRunner failed_unload(base::BindOnce(
      &AuxOrganizationWindowController::FinishManualUnload, weak_.GetWeakPtr(), request.target, false));
  auto* tab = request.target.Get();
  auto* contents = tab ? tab->GetContents() : nullptr;
  if (!Current() || model_->closing_all() || request.profile.get() != profile_ ||
      !tab || TabIndex(tab) < 0 || !contents ||
      contents->GetBrowserContext() != profile_ ||
      request.document.AsRenderFrameHostIfValid() != contents->GetPrimaryMainFrame() ||
      contents->GetLastCommittedURL().spec() != request.url ||
      GetRememberedPinnedTabEntryId(*contents) != request.logical ||
      contents->NeedToFireBeforeUnloadOrUnloadEvents()) {
    // The page moved on (a redirect, or a new unload handler) between the click
    // and now. Ask once more with its current document instead of leaving the
    // tab open; an unload handler goes through the native path first.
    if (Current() && tab && contents && TabIndex(tab) >= 0 &&
        GetRememberedPinnedTabEntryId(*contents) == request.logical &&
        retried_closes_.insert(request.target).second) {
      model_->CloseWebContentsAt(TabIndex(tab),
                                 TabCloseTypes::CLOSE_USER_GESTURE |
                                     TabCloseTypes::CLOSE_CREATE_HISTORICAL_TAB);
    } else if (Current() && tab) {
      AnnounceStatus(l10n_util::GetStringUTF16(IDS_AUX_ORG_SHARED_CLOSE_FAILED));
    }
    return;
  }
  auto* coordinator = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_);
  auto* current = coordinator ? coordinator->model() : nullptr;
  const auto view = views_.find(request.target);
  if (!current || current->blocked() || coordinator->owner_generation() != request.generation ||
      !current->snapshot().entries.contains(request.logical) || view == views_.end() ||
      view->second.logical_id != request.logical || view->second.document_id != request.view_document) {
    LOG(WARNING) << "Aux manual close: continuation_refused=organization";
    AnnounceStatus(l10n_util::GetStringUTF16(IDS_AUX_ORG_SHARED_CLOSE_FAILED));
    return;
  }
  if (current->pending()) {
    const auto target = request.target;
    deferred_manual_closes_.insert_or_assign(target, std::move(request));
    failed_unload.Release().Reset();
    return;
  }
  if (current->snapshot().entries.at(request.logical).archived) {
    if (!CloseRequestedView(request.target, /*historical=*/true))
      AnnounceStatus(l10n_util::GetStringUTF16(IDS_AUX_ORG_SHARED_CLOSE_FAILED));
    return;
  }
  auto done = base::BindOnce([](base::WeakPtr<AuxOrganizationWindowController> owner, bool saved) {
    if (!owner) return;
    if (!saved) owner->AnnounceStatus(l10n_util::GetStringUTF16(IDS_AUX_ORG_SHARED_CLOSE_FAILED));
    owner->Notify();
  }, weak_.GetWeakPtr());
  if (manual_unloads_.contains(request.target)) {
    const auto pending = manual_unloads_.find(request.target);
    if (pending->second.document.AsRenderFrameHostIfValid() != contents->GetPrimaryMainFrame()) {
      FinishManualUnload(request.target, false);
      return;
    }
    auto pending_request = manual_unloads_.extract(request.target);
    failed_unload.Release().Reset();
    EnsureSavedThenClose(request.target, base::BindOnce(
        [](std::map<tabs::TabHandle, ManualUnload>::node_type pending, bool unloaded) {
          auto reply = std::move(pending.mapped().reply);
          if (reply) std::move(reply).Run(unloaded);
        }, std::move(pending_request)));
  } else if (tab->IsPinned() || organization::HasRetention(current->snapshot(), request.logical))
    EnsureSavedThenClose(request.target, std::move(done));
  else
    ArchiveLogicalEntry(request.logical, base::BindOnce(
        [](base::WeakPtr<AuxOrganizationWindowController> owner, tabs::TabHandle target,
           base::OnceCallback<void(bool)> done, bool saved) {
          // The archive leaves views it may not take on its own as recovery
          // rows; the one the person closed goes now.
          std::move(done).Run(saved && (!owner || owner->CloseRequestedView(target, /*historical=*/true)));
        }, weak_.GetWeakPtr(), request.target, std::move(done)));
}
organization::Entry AuxOrganizationWindowController::EntryForDisplay(const organization::Entry& entry) const {
  organization::Entry shown = entry;
  const auto* service = Current() ? Organization(browser_.get()) : nullptr;
  if (!service || service->blocked() || entry.archived || entry.kind != organization::EntryKind::kTab) return shown;
  const auto shared = service->snapshot().entries.find(entry.id);
  if (shared == service->snapshot().entries.end() || shared->second != entry) return shown;
  const auto handle = FindLocalView(entry.id);
  auto* tab = handle ? handle->Get() : nullptr;
  auto* contents = tab ? tab->GetContents() : nullptr;
  if (!contents || IsBookmarkTabExcluded(tab, model_) ||
      (!tab->IsPinned() && !OrdinaryEligible(*tab))) return shown;
  const auto* identity = PageIdentity::FromWebContents(contents);
  if (identity && identity->runtime_owned()) return shown;
  const auto url = LogicalTabUrl(*contents);
  if (url.is_valid()) shown.current_url = url.spec();
  if (entry.title_mode == organization::TitleMode::kAutomatic)
    if (const auto title = ReadAutomaticTitle(tab)) shown.title = base::UTF16ToUTF8(*title);
  return shown;
}
bool AuxOrganizationWindowController::HasPendingSharedUpdate(const std::string& id) const {
  if (pending_shared_dirty_) {
    pending_shared_ids_.clear();
    for (const auto& [handle, view] : views_) {
      if (!view.pending_shared_url.empty())
        pending_shared_ids_.insert(view.logical_id);
    }
    pending_shared_dirty_ = false;
  }
  return pending_shared_ids_.contains(id);
}
bool AuxOrganizationWindowController::IsLogicalTabSelected(const std::string& id) const {
  const auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked()) return false;
  const auto entry = organization->snapshot().entries.find(id);
  if (entry == organization->snapshot().entries.end() || entry->second.archived ||
      entry->second.kind != organization::EntryKind::kTab || entry->second.space_id != active_space_) return false;
  const auto handle = FindLocalView(id);
  return handle && model_->IsTabSelected(TabIndex(handle->Get()));
}
bool AuxOrganizationWindowController::SelectLoadedLogicalTab(const std::string& id,
    bool toggle, bool range, const std::vector<std::string>& visible_ids) {
  auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if ((!toggle && !range) || !organization || organization->blocked() ||
      !HasOrdinaryEligibility() || !model_->delegate()->IsTabStripEditable()) return false;
  const std::set<std::string> visible(visible_ids.begin(), visible_ids.end());
  std::map<int, std::string> eligible;
  std::map<std::string, int> native_indices;
  int target = -1;
  for (int index = 0; index < model_->count(); ++index) {
    auto* tab = model_->GetTabAtIndex(index);
    auto* contents = tab->GetContents();
    if (!contents || contents->GetBrowserContext() != profile_ || tab->IsPinned() || tab->IsSplit() ||
        IsBookmarkTabExcluded(tab, model_) || !OrdinaryEligible(*tab)) continue;
    const auto* identity = PageIdentity::FromWebContents(contents);
    if (identity && identity->runtime_owned()) continue;
    const auto logical = GetRememberedPinnedTabEntryId(*contents).value_or("");
    const auto entry = organization->snapshot().entries.find(logical);
    if (!visible.contains(logical) || entry == organization->snapshot().entries.end() ||
        entry->second.kind != organization::EntryKind::kTab || entry->second.archived ||
        entry->second.space_id != active_space_) continue;
    // Ambiguous duplicated session identities never select a guessed view.
    if (!native_indices.emplace(logical, index).second) return false;
    eligible.emplace(index, logical);
    if (logical == id) target = index;
  }
  if (target < 0) return false;  // Never navigate or instantiate an unloaded row.
  ui::ListSelectionModel selection;
  if (toggle) for (const auto& [index, logical] : eligible)
    if (model_->IsTabSelected(index)) selection.AddIndexToSelection(index);
  int anchor = target;
  if (auto* anchor_tab = model_->selection_model().anchor_tab()) {
    const int native_anchor = TabIndex(anchor_tab);
    if (eligible.contains(native_anchor)) anchor = native_anchor;
  }
  if (range) {
    // Honor the actual native anchor, but range over displayed logical rows:
    // folders/reordering can make sidebar order differ from native strip order.
    const auto first = std::ranges::find(visible_ids, eligible.at(anchor));
    const auto last = std::ranges::find(visible_ids, id);
    if (first == visible_ids.end() || last == visible_ids.end()) return false;
    for (auto it = std::min(first, last); it != std::max(first, last) + 1; ++it)
      if (auto index = native_indices.find(*it); index != native_indices.end())
        selection.AddIndexToSelection(index->second);
    selection.set_anchor(anchor); selection.set_active(target);
  } else {
    if (selection.IsSelected(target)) {
      if (selection.size() == 1) return true;  // Native tabs require one active selection.
      selection.RemoveIndexFromSelection(target);
      const int active = model_->active_index();
      selection.set_active(active >= 0 && selection.IsSelected(active)
          ? static_cast<size_t>(active) : *selection.selected_indices().begin());
      // Native selection state requires the anchor to stay selected.
      selection.set_anchor(selection.active());
    } else {
      selection.AddIndexToSelection(target); selection.set_active(target);
      selection.set_anchor(target);
    }
  }
  // No selected entry is split, so native split expansion cannot add hidden
  // panes. Native selection remains authoritative for all consumers, including
  // Tidy; local logical IDs merely resolve this window's existing indices.
  const auto alive = weak_.GetWeakPtr();
  model_->SetSelectionFromModel(std::move(selection));
  if (alive && Current() && (!ready() || reconcile_queued_)) {
    QueueReconcile();
    Notify();
  }
  return true;
}
bool AuxOrganizationWindowController::IsLogicalEntryProtected(const std::string& id) const {
  const auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked() || organization->pending() || !organization->snapshot().entries.contains(id)) return true;
  if (organization::HasRetention(organization->snapshot(), id)) return true;
  const auto& entries = organization->snapshot().entries;
  for (const auto& [child_id, child] : entries) {
    if (child.archived || !child.keep_in_space) continue;
    std::string ancestor = child_id;
    for (size_t depth = 0; depth <= organization::kMaxDepth && !ancestor.empty(); ++depth) {
      if (ancestor == id) return true;
      const auto found = entries.find(ancestor); if (found == entries.end()) return true;
      ancestor = found->second.parent_id;
    }
  }
  for (const auto& [handle, view] : views_) {
    std::string ancestor = view.logical_id;
    for (size_t depth = 0; depth <= organization::kMaxDepth && !ancestor.empty(); ++depth) {
      if (ancestor == id) {
        if (Protected(handle.Get()) || !view.pending_shared_url.empty()) return true;
        break;
      }
      auto found = entries.find(ancestor); if (found == entries.end()) return true;
      ancestor = found->second.parent_id;
    }
  }
  return false;
}
void AuxOrganizationWindowController::ApplyPendingSharedUpdate(const std::string& id, base::OnceCallback<void(bool)> reply) {
  if (!Current()) { std::move(reply).Run(false); return; }
  for (const auto& [handle, view] : views_) if (view.logical_id == id && !view.pending_shared_url.empty()) {
    if (Protected(handle.Get())) { std::move(reply).Run(false); return; }
    const auto* organization = Organization(browser_.get());
    if (!organization || organization->pending() || !organization->snapshot().entries.contains(id) ||
        organization->snapshot().entries.at(id).current_url != view.pending_shared_url) { std::move(reply).Run(false); return; }
    const GURL url(view.pending_shared_url);
    auto* coordinator = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_);
    if (!coordinator || organization->blocked()) { std::move(reply).Run(false); return; }
    // Explicit person action targets this exact view; it does not focus a
    // different tab or authorize a background/agent navigation.
    const auto alive = weak_.GetWeakPtr();
    auto* contents = handle.Get()->GetContents();
    contents->GetController().LoadURLWithParams(content::NavigationController::LoadURLParams(url));
    std::move(reply).Run(static_cast<bool>(alive));
    return;
  }
  std::move(reply).Run(false);
}
std::vector<std::string> AuxOrganizationWindowController::SidebarOrder() const {
  std::vector<std::string> order;
  const auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked()) return order;
  const auto& snapshot = organization->snapshot();
  const auto walk = [&](const std::string& space, auto& self, const std::string& parent) -> void {
    for (const auto& id : organization::OrderedChildren(snapshot, space, parent)) {
      const auto& entry = snapshot.entries.at(id);
      if (entry.kind == organization::EntryKind::kFolder) { self(space, self, id); continue; }
      if (organization::IsPinScope(space) || ShouldDisplayLogicalEntry(id)) order.push_back(id);
    }
  };
  walk(organization::PinScope(active_space_), walk, std::string());
  walk(active_space_, walk, std::string());
  return order;
}
bool AuxOrganizationWindowController::IsPinOfAnotherSpace(const tabs::TabInterface& tab) const {
  if (!Current() || !tab.GetContents()) return false;
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_);
  const organization::Snapshot* snapshot =
      owner ? (owner->model() ? &owner->model()->snapshot() : owner->preview_snapshot()) : nullptr;
  if (!snapshot) return false;
  const auto id = GetRememberedPinnedTabEntryId(*tab.GetContents());
  if (!id) return false;
  const auto entry = snapshot->entries.find(*id);
  const std::string space = ResolveOrganizationPinSpace(*profile_, active_space_);
  return entry != snapshot->entries.end() && organization::IsPinScope(entry->second.space_id) &&
         entry->second.space_id != organization::PinScope(space);
}
bool AuxOrganizationWindowController::IsPinInFolder(const tabs::TabInterface& tab) const {
  if (!Current() || !tab.GetContents()) return false;
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(profile_);
  const organization::Snapshot* snapshot =
      owner ? (owner->model() ? &owner->model()->snapshot() : owner->preview_snapshot()) : nullptr;
  if (!snapshot) return false;
  const auto id = GetRememberedPinnedTabEntryId(*tab.GetContents());
  if (!id) return false;
  const auto entry = snapshot->entries.find(*id);
  return entry != snapshot->entries.end() && organization::IsPinScope(entry->second.space_id) &&
         !entry->second.parent_id.empty();
}
tabs::TabInterface* AuxOrganizationWindowController::LiveTabForLogicalId(const std::string& id) const {
  const auto handle = FindLocalView(id);
  return handle ? handle->Get() : nullptr;
}
AuxOrganizationWindowController::ListedTab::ListedTab() = default;
AuxOrganizationWindowController::ListedTab::ListedTab(ListedTab&&) = default;
AuxOrganizationWindowController::ListedTab&
AuxOrganizationWindowController::ListedTab::operator=(ListedTab&&) = default;
AuxOrganizationWindowController::ListedTab::~ListedTab() = default;
std::vector<AuxOrganizationWindowController::ListedTab>
AuxOrganizationWindowController::ListedTabs() const {
  std::vector<ListedTab> listed;
  const auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked()) return listed;
  const auto& snapshot = organization->snapshot();
  // SidebarOrder()'s walk, with its folders kept. A split's panes are rows of
  // their own in the list, so each is a bookmark of its own.
  const auto walk = [&](const std::string& space, auto& self, const std::string& parent,
                        std::vector<ListedTab>& into) -> void {
    for (const auto& id : organization::OrderedChildren(snapshot, space, parent)) {
      const auto& entry = snapshot.entries.at(id);
      ListedTab row;
      if (entry.kind == organization::EntryKind::kFolder) {
        self(space, self, id, row.children);
        if (row.children.empty()) continue;
        row.title = base::UTF8ToUTF16(entry.title);
      } else {
        if (!organization::IsPinScope(space) && !ShouldDisplayLogicalEntry(id)) continue;
        // A loaded tab's row shows its page now; an unloaded one its record.
        const auto shown = EntryForDisplay(entry);
        row.url = GURL(shown.current_url);
        if (!row.url.is_valid()) continue;
        row.title = base::UTF8ToUTF16(shown.title.empty() ? row.url.spec() : shown.title);
      }
      into.push_back(std::move(row));
    }
  };
  walk(organization::PinScope(active_space_), walk, std::string(), listed);
  walk(active_space_, walk, std::string(), listed);
  return listed;
}
void AuxOrganizationWindowController::ShowSpacePageWithout(
    const std::vector<tabs::TabInterface*>& leaving) {
  const auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked() ||
      !std::ranges::contains(leaving, model_->GetActiveTab())) return;
  ShowSpacePage(organization->snapshot(), {leaving.begin(), leaving.end()});
}
std::vector<std::string> AuxOrganizationWindowController::SplitMembers(const std::string& id) const {
  std::vector<std::string> members;
  const auto handle = FindLocalView(id);
  auto* tab = handle ? handle->Get() : nullptr;
  if (!tab || !tab->IsSplit() || !model_->ContainsSplit(*tab->GetSplit())) return members;
  // Every pane of the split, not one partner: a split of three or four is one
  // row listing them all.
  for (auto* member : model_->GetSplitData(*tab->GetSplit())->ListTabs()) {
    if (member == tab) continue;
    const auto view = views_.find(member->GetHandle());
    if (view != views_.end() && !view->second.logical_id.empty() && TabIndex(member) >= 0)
      members.push_back(view->second.logical_id);
  }
  return members;
}
// static
bool AuxOrganizationWindowController::SelectNumberedTab(BrowserWindowInterface* browser, int index) {
  auto* controller = FromBrowser(browser);
  // Across the top the numbers count what the strip shows, in its order
  // (AuxStripOrganization::SelectNumbered), whether or not the Space's
  // records are ready: the strip is what the person sees.
  if (controller && controller->HorizontalLayout() && controller->strip_numbering_)
    return controller->strip_numbering_.Run(index);
  if (!controller || !controller->ready()) return false;
  const auto order = controller->SidebarOrder();
  const auto ghosts = controller->GhostTabs();
  const size_t total = order.size() + ghosts.size();
  if (total == 0) return false;
  const size_t position = index < 0 ? total - 1 : static_cast<size_t>(index);
  if (position < order.size()) {
    controller->OpenLogicalTab(order[position], base::DoNothing());
  } else if (position < total) {
    controller->ActivateGhost(GhostRowId(ghosts[position - order.size()]->GetHandle()));
  }
  return true;
}
content::WebContents* AuxOrganizationWindowController::LoadedContents(const std::string& id) const {
  const auto handle = FindLocalView(id);
  return handle && handle->Get() ? handle->Get()->GetContents() : nullptr;
}
std::optional<tabs::TabHandle> AuxOrganizationWindowController::FindLocalView(const std::string& id) const {
  if (!Current()) return std::nullopt;
  const auto found = local_views_.find(id);
  // views_ drops a tab the moment it leaves the strip.
  if (found == local_views_.end() || !views_.contains(found->second)) return std::nullopt;
  auto* tab = found->second.Get();
  if (!tab || !tab->GetContents() || tab->GetContents()->GetBrowserContext() != profile_)
    return std::nullopt;
  return found->second;
}
// A tab that moved into a window with no Spaces (an app's own window, after
// "Install" or "Open in <app>") belongs to that window now. Its row leaves the
// list, as Chrome's tab leaves its strip, unless the row is kept (a pin, or a
// row in a folder kept in the Space): that one stays where it is, asleep, as
// closing it would leave it (GetCloseDisposition). A tab dragged to another
// Aux window keeps its row there.
void AuxOrganizationWindowController::ReleaseIfMovedOut(
    base::WeakPtr<content::WebContents> contents, const std::string& logical_id) {
  if (!contents || !Current() ||
      GetRememberedPinnedTabEntryId(*contents).value_or("") != logical_id) return;
  auto* destination = GlobalBrowserCollection::GetInstance()->FindBrowserWithTab(contents.get());
  if (!destination || destination->GetProfile() != profile_ || FromBrowser(destination)) return;
  auto* organization = Organization(browser_.get());
  if (!organization || organization->blocked()) return;
  const auto& snapshot = organization->snapshot();
  const auto entry = snapshot.entries.find(logical_id);
  if (entry == snapshot.entries.end() || entry->second.archived) return;
  // The page is the app's now, never the row's: brought back to an Aux window,
  // it is a new tab there, and the row no longer waits on a window that never
  // shows it.
  ClearRememberedPinnedTabEntryId(*contents);
  cached_ready_.reset();
  if (organization::HasRetention(snapshot, logical_id)) return;
  ArchiveLogicalEntry(logical_id, base::DoNothing());
}
std::vector<organization::Entry> AuxOrganizationWindowController::RecoveryEntries() const {
  std::vector<organization::Entry> rows;
  const auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked()) return rows;
  const auto& snapshot = organization->snapshot();
  for (const auto& [handle, view] : views_) {
    auto* tab = handle.Get();
    const auto original = snapshot.entries.find(view.logical_id);
    if (!tab || TabIndex(tab) < 0 || !tab->GetContents() ||
        tab->GetContents()->GetBrowserContext() != profile_ ||
        original == snapshot.entries.end() || !original->second.archived ||
        !ShouldDisplayLogicalEntry(view.logical_id)) continue;
    // During a folder move or Undo, the archive flag belongs to the journal.
    // The open page keeps its logical ID while the two stores settle.
    if (snapshot.bookmark_folder_move &&
        original->second.archive_operation_id ==
            snapshot.bookmark_folder_move->operation_id) {
      continue;
    }
    // The agent's group shows this one; the next pass lets go of it here.
    if (IsAgentGroupTab(tab, model_)) continue;
    auto row = original->second;
    row.id = "recovery:" + view.view_id;
    row.parent_id.clear(); row.archived = false; row.archive_operation_id.clear();
    row.current_url = LogicalTabUrl(*tab->GetContents()).spec();
    row.title = base::UTF16ToUTF8(tab->GetContents()->GetTitle());
    if (row.title.empty()) row.title = row.current_url;
    rows.push_back(std::move(row));
  }
  return rows;
}
bool AuxOrganizationWindowController::IsRecoveryActive(const std::string& id) const {
  const auto handle = FindLocalView(id);
  return handle && model_->GetActiveTab() == handle->Get();
}
bool AuxOrganizationWindowController::ActivateRecovery(const std::string& id) {
  const auto rows = RecoveryEntries();
  if (std::ranges::none_of(rows, [&](const auto& row) { return row.id == id; })) return false;
  const auto handle = FindLocalView(id); if (!handle) return false;
  model_->ActivateTabAt(TabIndex(handle->Get()),
      TabStripUserGestureDetails(TabStripUserGestureDetails::GestureType::kNone));
  return true;
}
void AuxOrganizationWindowController::CloseRecovery(const std::string& id, base::OnceCallback<void(bool)> reply) {
  const auto rows = RecoveryEntries();
  const auto handle = FindLocalView(id);
  if (!handle || std::ranges::none_of(rows, [&](const auto& row) { return row.id == id; })) {
    std::move(reply).Run(false); return;
  }
  // The ordinary close: a page's own unload handlers are no reason to keep it.
  model_->CloseWebContentsAt(TabIndex(handle->Get()), CLOSE_USER_GESTURE);
  std::move(reply).Run(true);
}
// static
std::string AuxOrganizationWindowController::GhostRowId(tabs::TabHandle handle) {
  return "ghost:" + base::NumberToString(handle.raw_value());
}
// static
bool AuxOrganizationWindowController::IsGhostRowId(std::string_view id) {
  return id.starts_with("ghost:");
}
std::vector<tabs::TabInterface*> AuxOrganizationWindowController::GhostTabs() const {
  std::vector<tabs::TabInterface*> rows;
  const auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  if (!organization || organization->blocked() || active_space_.empty()) return rows;
  const auto& snapshot = organization->snapshot();
  for (auto* tab : *model_) {
    auto* contents = tab ? tab->GetContents() : nullptr;
    if (!contents || !aux::ghost::IsGhost(contents)) continue;
    const auto inserted = inserted_space_.find(tab->GetHandle());
    if (inserted != inserted_space_.end() &&
        snapshot.spaces.contains(inserted->second) &&
        inserted->second != active_space_) {
      continue;
    }
    rows.push_back(tab);
  }
  return rows;
}
tabs::TabInterface* AuxOrganizationWindowController::GhostTabForRowId(std::string_view id) const {
  if (!Current() || !IsGhostRowId(id)) return nullptr;
  int32_t raw = 0;
  if (!base::StringToInt(id.substr(6), &raw)) return nullptr;
  const tabs::TabHandle handle(raw);
  tabs::TabInterface* tab = handle.Get();
  if (!tab || TabIndex(tab) < 0 || !aux::ghost::IsGhost(tab->GetContents())) return nullptr;
  return tab;
}
bool AuxOrganizationWindowController::IsGhostActive(std::string_view id) const {
  tabs::TabInterface* tab = GhostTabForRowId(id);
  return tab && model_->GetActiveTab() == tab;
}
bool AuxOrganizationWindowController::ActivateGhost(std::string_view id) {
  tabs::TabInterface* tab = GhostTabForRowId(id);
  if (!tab) return false;
  const int index = TabIndex(tab);
  if (index < 0) return false;
  model_->ActivateTabAt(
      index, TabStripUserGestureDetails(TabStripUserGestureDetails::GestureType::kNone));
  return true;
}
void AuxOrganizationWindowController::CloseGhost(std::string_view id) {
  tabs::TabInterface* tab = GhostTabForRowId(id);
  if (!tab) return;
  const int index = TabIndex(tab);
  if (index < 0) return;
  model_->CloseWebContentsAt(index, CLOSE_USER_GESTURE);
}
bool AuxOrganizationWindowController::OpenGhostNormallyById(std::string_view id) {
  tabs::TabInterface* tab = GhostTabForRowId(id);
  return tab && aux::preview::OpenGhostNormally(tab);
}
void AuxOrganizationWindowController::CloseLogicalTab(const std::string& id, base::OnceCallback<void(bool)> reply) {
  if (!Current()) { std::move(reply).Run(false); return; }
  if (const auto handle = FindLocalView(id); handle && handle->Get() && TabIndex(handle->Get()) >= 0) {
    model_->CloseWebContentsAt(TabIndex(handle->Get()), CLOSE_USER_GESTURE);
    std::move(reply).Run(true); return;
  }
  auto* organization = Organization(browser_.get());
  if (!organization || !organization->snapshot().entries.contains(id)) { std::move(reply).Run(false); return; }
  if (organization::IsPin(organization->snapshot().entries.at(id))) { std::move(reply).Run(true); return; }
  ArchiveLogicalEntry(id, std::move(reply));
}
void AuxOrganizationWindowController::KeepIndependentCopy(const std::string& id, base::OnceCallback<void(bool)> reply) {
  auto* organization = Current() ? Organization(browser_.get()) : nullptr;
  const auto handle = FindLocalView(id);
  auto context = Current() ? CaptureOrganizationContext(*browser_) : std::nullopt;
  if (!organization || organization->blocked() || organization->pending() || !context || !handle) {
    std::move(reply).Run(false); return;
  }
  auto* contents = handle->Get()->GetContents();
  const auto& view = views_.at(*handle);
  const auto original = organization->snapshot().entries.find(view.logical_id);
  const GURL url = LogicalTabUrl(*contents);
  if (original == organization->snapshot().entries.end() || !url.is_valid() ||
      !organization->snapshot().spaces.contains(active_space_)) { std::move(reply).Run(false); return; }
  auto profile_lifetime = ScopedProfileKeepAlive::TryAcquire(profile_, ProfileKeepAliveOrigin::kChromeViewsDelegate);
  if (!profile_lifetime) { std::move(reply).Run(false); return; }
  organization::Command command; command.action = organization::Action::kCreateTab;
  command.id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  command.space_id = original->second.archived ? active_space_ : original->second.space_id;
  command.parent_id = original->second.archived ? "" : original->second.parent_id;
  command.title_mode = original->second.title_mode;
  // A restored page that hasn't loaded has no title yet: it keeps the one its record had.
  const std::string page_title = base::UTF16ToUTF8(contents->GetTitle());
  command.title = original->second.title_mode == organization::TitleMode::kAutomatic && !page_title.empty()
      ? page_title : original->second.title;
  command.url = url.spec();
  command.index = std::numeric_limits<uint64_t>::max();
  const std::string new_id = command.id, generation = context->owner_generation;
  const bool new_pin = organization::IsPinScope(command.space_id);
  // No renderer replacement or history clone. Until durable success this exact
  // native view continues owning its original identity and document.
  organization->Execute(std::move(*context), std::move(command), base::BindOnce(
      [](std::unique_ptr<ScopedProfileKeepAlive> profile_lifetime,
         base::WeakPtr<AuxOrganizationWindowController> owner, tabs::TabHandle target,
         std::string previous_id, std::string next_id, std::string document,
         std::string captured_url, std::string expected_generation, bool pinned,
         base::OnceCallback<void(bool)> done,
         organization::CommitResult result) {
        if (!owner || !owner->Current() || result.error != organization::Error::kNone) {
          std::move(done).Run(false); return;
        }
        auto* coordinator = organization::OrganizationProfileServiceFactory::GetForProfileIfExists(owner->profile_);
        auto* tab = target.Get();
        const auto live = owner->views_.find(target);
        if (!coordinator || coordinator->owner_generation() != expected_generation ||
            !coordinator->model() || coordinator->model()->blocked() || !tab || owner->TabIndex(tab) < 0 || !tab->GetContents() ||
            tab->GetContents()->GetBrowserContext() != owner->profile_ ||
            live == owner->views_.end() || live->second.document_id != document ||
            GetRememberedPinnedTabEntryId(*tab->GetContents()) != previous_id ||
            LogicalTabUrl(*tab->GetContents()).spec() != captured_url) {
          // The durable new record remains accessible, but a changed view is
          // never rebound to an older captured document.
          std::move(done).Run(false); return;
        }
        owner->PersistIdentity(target, next_id);
        live->second.logical_id = next_id; live->second.pending_shared_url.clear();
        live->second.shared_url = captured_url;
        if (auto old = owner->local_views_.find(previous_id);
            old != owner->local_views_.end() && old->second == target)
          owner->local_views_.erase(old);
        owner->local_views_.insert_or_assign(next_id, target);
        owner->views_dirty_ = true;
        owner->pending_shared_dirty_ = true;
        owner->dirty_navigation_.erase(target);
        if (tab->IsPinned() != pinned) owner->model_->SetTabPinned(owner->TabIndex(tab), pinned);
        if (owner && owner->Current()) { owner->QueueReconcile(); owner->Notify(); }
        std::move(done).Run(true);
      }, std::move(profile_lifetime), weak_.GetWeakPtr(), *handle, view.logical_id, new_id,
      view.document_id, url.spec(), generation, new_pin, std::move(reply)));
}
base::ListValue AuxOrganizationWindowController::SnapshotViews() const {
  base::ListValue result;
  if (!Current()) return result;
  for (const auto& [handle, view] : views_) {
    if (!handle.Get() || TabIndex(handle.Get()) < 0) continue;
    auto* tab = handle.Get();
    auto* contents = tab->GetContents();
    if (!contents || contents->GetBrowserContext() != profile_) continue;
    const auto* identity = PageIdentity::FromWebContents(contents);
    if (IsBookmarkTabExcluded(tab, model_) || (identity && identity->runtime_owned()) ||
        (!tab->IsPinned() && !OrdinaryEligible(*tab))) continue;
    const auto* organization = Organization(browser_.get()); if (!organization) continue;
    const auto entry = organization->snapshot().entries.find(view.logical_id);
    if (entry == organization->snapshot().entries.end()) continue;
    base::DictValue row; row.Set("id", view.logical_id); row.Set("viewId", view.view_id);
    row.Set("recovery", entry->second.archived);
    row.Set("nativeTabId", sessions::SessionTabHelper::IdForTab(contents).id());
    row.Set("targetId", content::DevToolsAgentHost::GetOrCreateFor(contents)->GetId());
    row.Set("documentId", view.document_id); row.Set("title", base::UTF16ToUTF8(contents->GetTitle()));
    row.Set("url", contents->GetLastCommittedURL().spec()); row.Set("spaceId", std::string(organization::ScopeSpace(entry->second.space_id)));
    row.Set("pinned", organization::IsPin(entry->second));
    row.Set("retained", organization::HasRetention(organization->snapshot(), view.logical_id));
    row.Set("windowId", std::to_string(browser_->GetSessionID().id()));
    row.Set("pendingSharedUrl", view.pending_shared_url);
    row.Set("protected", organization::HasRetention(organization->snapshot(), view.logical_id) || Protected(handle.Get()) || !view.pending_shared_url.empty()); result.Append(std::move(row));
  }
  return result;
}
base::CallbackListSubscription AuxOrganizationWindowController::ObserveWindowState(base::RepeatingClosure callback) {
  return observers_.Add(std::move(callback));
}
base::CallbackListSubscription AuxOrganizationWindowController::ObserveSelectionChanged(SelectionCallback callback) {
  return selection_observers_.Add(std::move(callback));
}
base::CallbackListSubscription AuxOrganizationWindowController::ObservePageChanged(PageCallback callback) {
  return page_observers_.Add(std::move(callback));
}
void AuxOrganizationWindowController::Notify() {
  // Every Space switch recolors the window: a Space can differ in its theme,
  // its light or dark mode, or both, and the frame, its edge and the sidebar
  // all follow.
  // Two Spaces with the same theme in the same mode look the same, so moving
  // between them recolors nothing. A light and a dark Space on one theme do
  // differ: the window's appearance, its glass included, follows the mode.
  if (active_space_ != themed_space_ && profile_ &&
      (themed_space_.empty() || aux_theme::IsPreviewing(profile_, themed_space_) ||
       aux_theme::IsPreviewing(profile_, active_space_) ||
       aux_theme::SpaceDark(profile_, themed_space_) != aux_theme::SpaceDark(profile_, active_space_) ||
       aux_theme::GetTokens(profile_, themed_space_) != aux_theme::GetTokens(profile_, active_space_))) {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
        base::BindOnce([](base::WeakPtr<BrowserWindowInterface> browser) {
          if (!browser) return;
          auto* view = BrowserView::GetBrowserViewForBrowser(browser.get());
          if (view && view->browser_widget())
            view->browser_widget()->UserChangedTheme(BrowserThemeChangeType::kBrowserTheme);
          // Refresh any open Little Aux / Peek preview windows inheriting this
          // window's Space theme so their chrome and New Tab stay in sync.
          ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
              [&](BrowserWindowInterface* candidate) {
                if (candidate->GetProfile() != browser->GetProfile() ||
                    !preview::GetKind(candidate)) {
                  return true;
                }
                BrowserWindowInterface* source = preview::GetSource(candidate);
                if (source && source != browser.get()) return true;
                if (auto* preview_view = BrowserView::GetBrowserViewForBrowser(candidate);
                    preview_view && preview_view->browser_widget()) {
                  preview_view->browser_widget()->UserChangedTheme(
                      BrowserThemeChangeType::kBrowserTheme);
                }
                return true;
              });
        }, browser_));
  }
  themed_space_ = active_space_;
  notified_ready_ = ready();
  observers_.Notify();
}
int AuxOrganizationWindowController::TabIndex(const tabs::TabInterface* tab) const {
  if (!tab) return TabStripModel::kNoTab;
  if (tab_indices_.empty())
    for (int index = 0; index < model_->count(); ++index)
      tab_indices_.emplace(model_->GetTabAtIndex(index)->GetHandle(), index);
  const auto found = tab_indices_.find(tab->GetHandle());
  return found == tab_indices_.end() ? TabStripModel::kNoTab : found->second;
}
void AuxOrganizationWindowController::OnTabStripModelChanged(TabStripModel* model,
    const TabStripModelChange& change, const TabStripSelectionChange& selection) {
  if (change.type() != TabStripModelChange::kSelectionOnly) {
    tab_indices_.clear();
    cached_ready_.reset();
  }
  if (model != model_) return;
  // The tab switcher shows a sleeping tab by the picture it had when it was
  // last left, or as it slept or closed.
  if (selection.active_tab_changed() && selection.old_tab)
    AuxTabPictures::For(*model->profile()).Keep(*selection.old_tab);
  if (change.type() == TabStripModelChange::kRemoved) for (const auto& removed : change.GetRemove()->contents) {
    if (removed.tab) AuxTabPictures::For(*model->profile()).Keep(*removed.tab);
  }
  if (!Current()) return;
  if (selection.active_tab_changed() && selection.new_tab &&
      !aux::ghost::IsGhost(selection.new_tab->GetContents()) &&
      (selection.reason & TabStripModelObserver::CHANGE_REASON_USER_GESTURE))
    RecordActivation(selection.new_tab->GetHandle());
  if (change.type() == TabStripModelChange::kSelectionOnly &&
      !reconcile_queued_ && !strip_changed_ && ready()) {
    if (selection.active_tab_changed() || selection.selection_changed()) {
      selection_observers_.Notify(selection.active_tab_changed(),
                                  selection.selection_changed());
    }
    return;
  }
  strip_changed_ = true;
  if (change.type() == TabStripModelChange::kInserted) for (const auto& inserted : change.GetInsert()->contents) {
    if (inserted.tab) inserted_space_.emplace(inserted.tab->GetHandle(), active_space_);
  }
  if (change.type() == TabStripModelChange::kRemoved) for (const auto& removed : change.GetRemove()->contents) {
    if (removed.contents && removed.remove_reason == TabRemovedReason::kInsertedIntoOtherTabStrip) {
      // Where it went is known once the move is done.
      if (auto id = GetRememberedPinnedTabEntryId(*removed.contents); id && !id->empty()) {
        base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
            FROM_HERE, base::BindOnce(&AuxOrganizationWindowController::ReleaseIfMovedOut,
                                      weak_.GetWeakPtr(), removed.contents->GetWeakPtr(),
                                      std::move(*id)));
      }
    }
    if (removed.tab) {
      const auto handle = removed.tab->GetHandle();
      std::erase_if(space_chat_selections_, [&](const auto& selection) {
        return selection.second.tab == handle;
      });
      inserted_space_.erase(handle); retried_closes_.erase(handle);
      FinishManualUnload(removed.tab->GetHandle(), false); deferred_manual_closes_.erase(removed.tab->GetHandle()); explicit_unloads_.erase(removed.tab->GetHandle());
      if (views_.erase(removed.tab->GetHandle())) { views_dirty_ = true; pending_shared_dirty_ = true; }
      candidate_observers_.erase(removed.tab->GetHandle()); ghost_observers_.erase(handle); dirty_navigation_.erase(removed.tab->GetHandle()); dirty_activation_.erase(removed.tab->GetHandle()); }
  }
  QueueReconcile();
}
void AuxOrganizationWindowController::OnTabPinnedStateChanged(tabs::TabInterface*, int) {
  cached_ready_.reset();
}
// Joining or leaving the agent's group changes which list owns a tab's row.
void AuxOrganizationWindowController::TabGroupedStateChanged(TabStripModel* model,
    std::optional<tab_groups::TabGroupId>, std::optional<tab_groups::TabGroupId>,
    tabs::TabInterface*, int) {
  if (Current() && model == model_) { cached_ready_.reset(); QueueReconcile(); }
}
void AuxOrganizationWindowController::OnTabGroupChanged(const TabGroupChange& change) {
  if (Current() && change.model == model_) { cached_ready_.reset(); QueueReconcile(); }
}
void AuxOrganizationWindowController::OnSplitTabChanged(const SplitTabChange& change) {
  if (!Current() || change.model != model_ ||
      change.type == SplitTabChange::Type::kVisualsChanged) return;
  cached_ready_.reset();
  strip_changed_ = true;
  QueueReconcile();
}
void AuxOrganizationWindowController::OnTabCloseCancelled(const tabs::TabInterface* tab) {
  if (tab) FinishManualUnload(tab->GetHandle(), false);
}
void AuxOrganizationWindowController::OnTabStripModelDestroyed(TabStripModel* model) {
  if (model_ != model) return;
  space_chat_selections_.clear();
  model_ = nullptr; tab_indices_.clear(); views_.clear(); local_views_.clear(); views_dirty_ = false; pending_shared_ids_.clear(); pending_shared_dirty_ = false; cached_ready_.reset(); candidate_observers_.clear(); dirty_navigation_.clear(); dirty_activation_.clear();
  manual_unloads_.clear();
}
}  // namespace aux
