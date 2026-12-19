// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#import <AppKit/AppKit.h>

#include <algorithm>
#include <set>

#include "base/apple/scoped_cftyperef.h"
#include "base/functional/bind.h"
#include "base/strings/escape.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/sys_string_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/uuid.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/aux/site_engine.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "url/origin.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"
#include "chrome/browser/ui/aux_preview/aux_workspace_browser.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_site_engine_service.h"
#include "chrome/browser/ui/views/frame/aux_webkit_offer.h"
#include "components/keep_alive_registry/keep_alive_registry.h"
#include "components/keep_alive_registry/keep_alive_types.h"
#include "components/keep_alive_registry/scoped_keep_alive.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "components/security_state/core/security_state.h"
#include "components/tabs/public/tab_interface.h"
#include "components/zoom/zoom_observer.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/media_session.h"
#include "content/public/browser/media_session_player_observer.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/page_navigator.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"
#include "content/public/common/page_type.h"
#include "extensions/browser/extension_prefs.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_registry_observer.h"
#include "extensions/browser/extension_util.h"
#include "extensions/browser/install_prefs_helper.h"
#include "extensions/browser/permissions_manager.h"
#include "extensions/common/extension.h"
#include "extensions/common/extension_urls.h"
#include "extensions/common/manifest.h"
#include "extensions/common/permissions/api_permission.h"
#include "extensions/common/permissions/permission_set.h"
#include "extensions/common/permissions/permissions_data.h"
#include "extensions/common/url_pattern_set.h"
#include "net/cert/x509_util_apple.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
#include "ui/gfx/native_ui_types.h"

namespace aux::site_engine {
namespace {
using content::NavigationHandle;
using content::WebContents;
using Controller = content::NavigationController;
constexpr char kStreaming[] = "aux.webkit.streaming_by_space";
constexpr char kChoices[] = "aux.webkit.choices";
constexpr char kDismissed[] = "aux.webkit.dismissed";
constexpr char kStore[] = "aux.webkit.store_uuid";

// Chromium owns the navigation entries, including the entries on either
// side of a native visit. The backing document has an opaque origin, no
// scripts, no network access and no site-supplied markup.
constexpr char kDocument[] =
    "data:text/"
    "html;charset=utf-8,%3Cmeta%20http-equiv%3DContent-Security-Policy"
    "%20content%3D%22default-src%20%27none%27%22%3E";
bool IsDocument(const GURL& url) {
  if (!url.SchemeIs(url::kDataScheme)) {
    return false;
  }
  std::string_view spec = url.spec();
  if (!spec.starts_with(kDocument)) {
    return false;
  }
  spec.remove_prefix(sizeof(kDocument) - 1);
  return spec.starts_with("%3C!--") && spec.ends_with("--%3E") &&
         spec.size() == 47 &&
         base::Uuid::ParseLowercase(spec.substr(6, 36)).is_valid();
}
bool Eligible(const GURL& url) {
  return url.SchemeIsHTTPOrHTTPS() && !url.has_username() &&
         !url.has_password();
}
Profile* Owner(WebContents* page) {
  return Profile::FromBrowserContext(page->GetBrowserContext());
}

std::string Space(WebContents* page) {
  auto* tab = tabs::TabInterface::MaybeGetFromContents(page);
  auto* window = tab ? AuxOrganizationWindowController::FromBrowser(
                           tab->GetBrowserWindowInterface())
                     : nullptr;
  return window ? window->SitePreferenceSpace(*tab) : std::string();
}

struct PrivateStore : public base::SupportsUserData::Data {
  std::string name =
      "private:" + base::Uuid::GenerateRandomV4().AsLowercaseString();
};

std::string Storage(WebContents* page) {
  auto* profile = Owner(page);
  auto* prefs = profile->GetPrefs();
  if (ghost::IsGhost(page) || profile->IsOffTheRecord()) {
    static const char key = 0;
    base::SupportsUserData* owner = profile;
    if (ghost::IsGhost(page)) {
      owner = page;
    }
    if (!owner->GetUserData(&key)) {
      owner->SetUserData(&key, std::make_unique<PrivateStore>());
    }
    return static_cast<PrivateStore*>(owner->GetUserData(&key))->name;
  }
  auto id = prefs->GetString(kStore);
  if (id.empty()) {
    id = base::Uuid::GenerateRandomV4().AsLowercaseString();
    prefs->SetString(kStore, id);
  }
  return id;
}

bool Preferred(WebContents* page, const GURL& url) {
  if (!Enabled() || !Eligible(url)) {
    return false;
  }
  auto* prefs = Owner(page)->GetPrefs();
  const std::string space = Space(page);
  const auto* rules = prefs->GetDict(kChoices).FindDict(space);
  return PrefersWebKit(
      url, rules ? rules->FindBool(SiteKey(url)) : std::nullopt,
      prefs->GetDict(kStreaming).FindBool(space).value_or(false));
}

void Save(WebContents* page,
          const std::string& space,
          const GURL& url,
          bool webkit) {
  if (space.empty() || ghost::IsGhost(page)) {
    return;
  }
  ScopedDictPrefUpdate update(Owner(page)->GetPrefs(), kChoices);
  update->EnsureDict(space)->Set(SiteKey(url), webkit);
}

void Later(base::OnceClosure task) {
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
                                                           std::move(task));
}

using Trust = base::apple::ScopedCFTypeRef<SecTrustRef>;
using Certificate = scoped_refptr<net::X509Certificate>;

// WebKit owns the TLS session. Recheck the supplied chain for the exact
// committed host on a worker without fetching missing intermediates.
Certificate VerifyConnection(Trust peer, const GURL& url) {
  base::apple::ScopedCFTypeRef<CFArrayRef> chain(
      SecTrustCopyCertificateChain(peer.get()));
  if (!chain || !CFArrayGetCount(chain.get())) {
    return nullptr;
  }
  auto host = base::SysUTF8ToNSString(url.HostNoBrackets());
  base::apple::ScopedCFTypeRef<SecPolicyRef> policy(
      SecPolicyCreateSSL(true, (__bridge CFStringRef)host));
  Trust check;
  if (!policy ||
      SecTrustCreateWithCertificates(chain.get(), policy.get(),
                                     check.InitializeInto()) != errSecSuccess ||
      SecTrustSetNetworkFetchAllowed(check.get(), false) != errSecSuccess ||
      !SecTrustEvaluateWithError(check.get(), nullptr)) {
    return nullptr;
  }
  using CertRef = base::apple::ScopedCFTypeRef<SecCertificateRef>;
  std::vector<CertRef> certs;
  for (id item in (__bridge NSArray*)chain.get()) {
    certs.emplace_back((__bridge SecCertificateRef)item,
                       base::scoped_policy::RETAIN);
  }
  auto leaf = std::move(certs.front());
  certs.erase(certs.begin());
  return net::x509_util::CreateX509CertificateFromSecCertificate(
      std::move(leaf), certs);
}

// Never turn <all_urls> into file or privileged scheme access. WebKit
// match patterns cannot express a port restriction. Omit such grants and
// broaden denials to all ports on the same host.
void AddPatterns(NSMutableOrderedSet<NSString*>* result,
                 const extensions::URLPatternSet& patterns,
                 bool deny) {
  for (const auto& pattern : patterns) {
    if (!deny && !pattern.port().empty() && pattern.port() != "*") {
      continue;
    }
    std::string host = pattern.host();
    if (pattern.match_all_urls() || (host.empty() && pattern.match_subdomains())) {
      host = "*";
    } else if (pattern.match_subdomains()) {
      host = "*." + host;
    }
    if (host.empty()) {
      continue;
    }
    for (const char* scheme : {"http", "https"}) {
      if (pattern.MatchesScheme(scheme)) {
        [result addObject:base::SysUTF8ToNSString(base::StrCat(
            {scheme, "://", host, deny ? "/*" : pattern.path()}))];
      }
    }
  }
}

// The extension registry owns installation, verification, enablement and
// updates. Do not re-discover packages in profile directories or infer
// permission grants from a manifest on disk.
NSDictionary* ExtensionCatalog(Profile* profile,
                               extensions::ExtensionRegistry* registry) {
  NSMutableDictionary* catalog = [NSMutableDictionary dictionary];
  auto* prefs = extensions::ExtensionPrefs::Get(profile);
  for (const auto& extension : registry->enabled_extensions()) {
    if (!extension->is_extension() ||
        extensions::Manifest::IsComponentLocation(extension->location()) ||
        extensions::util::IsTrustedAuxAgentExtension(extension.get()) ||
        (profile->IsOffTheRecord() &&
         !extensions::util::IsIncognitoEnabled(extension.get(), profile))) {
      continue;
    }

    const auto* data = extension->permissions_data();
    const auto& active = data->active_permissions();
    NSMutableArray* permissions = [NSMutableArray array];
    for (auto it = active.apis().begin(); it != active.apis().end(); ++it) {
      [permissions addObject:base::SysUTF8ToNSString(it->name())];
    }
    NSMutableOrderedSet* allowed = [NSMutableOrderedSet orderedSet];
    NSMutableOrderedSet* denied = [NSMutableOrderedSet orderedSet];
    AddPatterns(allowed, active.effective_hosts(), false);
    AddPatterns(denied, data->GetUserBlockedHosts(), true);
    AddPatterns(denied, data->policy_blocked_hosts(), true);
    for (const auto& store : {extension_urls::GetWebstoreLaunchURL(),
                              extension_urls::GetNewWebstoreLaunchURL()}) {
      [denied addObject:base::SysUTF8ToNSString(
                            base::StrCat({"*://*.", store.host(), "/*"}))];
    }
    const auto installed = extensions::GetFirstInstallTime(prefs, extension->id());
    catalog[base::SysUTF8ToNSString(extension->id())] = @{
      @"path" : base::SysUTF8ToNSString(extension->path().value()),
      @"version" : base::SysUTF8ToNSString(extension->version().GetString()),
      @"installation" : base::SysUTF8ToNSString(base::NumberToString(
          installed.ToDeltaSinceWindowsEpoch().InMicroseconds())),
      @"permissions" : [permissions copy],
      @"allowed" : allowed.array,
      @"denied" : denied.array
    };
  }
  return [catalog copy];
}

class Pane;
std::set<Pane*>& Live() {
  static base::NoDestructor<std::set<Pane*>> panes;
  return *panes;
}

class Pane final : public content::WebContentsObserver,
                   public content::MediaSessionPlayerObserver,
                   public content::WebContentsUserData<Pane>,
                   public extensions::ExtensionRegistryObserver,
                   public extensions::PermissionsManager::Observer,
                   public zoom::ZoomObserver {
 public:
  explicit Pane(WebContents* page)
      : WebContentsObserver(page), WebContentsUserData(*page) {
    Live().insert(this);
  }
  ~Pane() override {
    Close();
    Live().erase(this);
  }

  bool active() const { return pane_ && visible_; }

  // An engine choice can outlive the component download. A new choice or
  // navigation invalidates that request, even on the same document.
  int BeginChoice() { return ++generation_; }
  bool IsCurrentChoice(int generation) const { return generation == generation_; }

  void KeepChromium() {
    if (active()) return;
    const bool committing = !marker_.is_empty();
    Close();
    if (committing && web_contents()) web_contents()->Stop();
  }

  bool PerformExtensionAction(const std::string& id) {
    return active() && api_->extension_action(pane_, id.c_str());
  }

  AuxWKMediaState MediaState() const {
    return active() ? api_->media_state(pane_) : AuxWKMediaState{};
  }

  void MediaCommand(AuxWKMediaCommand command) {
    if (pane_) {
      api_->media_command(pane_, command);
    }
  }

  void DidUpdateAudioMutingState(bool muted) override {
    MediaCommand(muted ? AUX_WK_MUTE : AUX_WK_UNMUTE);
  }

  // The Chromium document only owns the history entry. Represent the native
  // pane as one player in its tab's real session so existing audio focus,
  // background controls and tab indicators all follow the same owner.
  bool HasAudio(int) const override { return true; }
  bool IsPaused(int) const override { return !MediaState().playing; }
  void OnSuspend(int, bool) override { MediaCommand(AUX_WK_PAUSE); }
  void OnResume(int, bool) override { MediaCommand(AUX_WK_PLAY); }

  void ReadConnection(security_state::VisibleSecurityState& state) {
    if (!active() || !certificate_ || !web_contents()) {
      return;
    }
    auto* entry = web_contents()->GetController().GetLastCommittedEntry();
    if (!entry || !IsDocument(entry->GetURL()) ||
        entry->GetURL() != state.url ||
        entry->GetVirtualURL() != verified_url_) {
      return;
    }
    state.url = verified_url_;
    state.certificate = certificate_;
    state.connection_info_initialized = true;
    state.displayed_mixed_content |= mixed_;
  }

  void Load(const GURL& url, bool save, bool replace, bool restore = false) {
    if (!Enabled() || !Eligible(url) || !web_contents()) {
      return;
    }
    pending_ = url;
    save_space_ = save ? Space(web_contents()) : std::string();
    replace_ = replace;
    restoring_ = restore;
    LoadComponent(
        base::BindOnce(&Pane::Attach, weak_.GetWeakPtr(), ++generation_));
  }

  void Chromium(const GURL& url, bool replace, bool save) {
    if (!Eligible(url)) {
      return;
    }
    ++generation_;
    if (save) {
      Save(web_contents(), Space(web_contents()), url, false);
    }
    bypass_ = url;
    Controller::LoadURLParams params(url);
    params.should_replace_current_entry = replace;
    params.transition_type = ui::PAGE_TRANSITION_TYPED;
    web_contents()->GetController().LoadURLWithParams(params);
  }

  bool Bypass(const GURL& url) { return std::exchange(bypass_, GURL()) == url; }

  void Disable() {
    auto* page = web_contents();
    if (!page || (!pane_ && pending_.is_empty())) {
      return;
    }
    // A redirected GET was already cancelled in Chromium. Preserve its
    // destination even if the user disables WebKit during the first load.
    const bool resume = Eligible(pending_) && !replace_ && !restoring_ &&
                        !page->GetController().GetPendingEntry();
    auto current = resume ? pending_ : page->GetLastCommittedURL();
    bool was_visible = active() || resume || restoring_;
    Close();
    if (was_visible) {
      // Turning off WebKit must not immediately offer it again.
      suggested_ = true;
      returning_ = current;
      Chromium(current, !resume, false);
    }
  }

  void QueueNavigation(const GURL& url) {
    // Cancellation keeps the pending entry alive until Chromium finishes
    // cleanup. Invalidate by navigation generation, not its transient presence.
    Later(base::BindOnce(&Pane::RunNavigation, weak_.GetWeakPtr(), url,
                         ++generation_));
  }

  void RunNavigation(const GURL& url, int generation) {
    if (generation != generation_ || !web_contents()) {
      return;
    }
    if (Enabled()) {
      Load(url, false, false);
    } else {
      Chromium(url, false, false);
    }
  }

  void DidStartNavigation(NavigationHandle* handle) override {
    if (handle->IsInPrimaryMainFrame() && !handle->IsSameDocument()) {
      ++generation_;
    }
  }

  void ScheduleOffer() {
    Later(base::BindOnce(&Pane::Suggest, weak_.GetWeakPtr()));
  }

  void DidStopLoading() override {
    if (visible_ && web_contents()) {
      UpdateTitle();
    } else if (!suggested_ && ShouldOffer()) {
      ScheduleOffer();
    }
  }

  void OnVisibilityChanged(content::Visibility visibility) override {
    if (visibility == content::Visibility::VISIBLE) {
      ScheduleOffer();
    }
  }

  void DidFinishNavigation(NavigationHandle* handle) override {
    if (!handle->IsInPrimaryMainFrame() || !handle->HasCommitted()) {
      return;
    }
    auto* page = web_contents();
    auto* entry = page->GetController().GetLastCommittedEntry();
    VLOG(1) << "WebKit history, marker="
            << (entry && IsDocument(entry->GetURL()))
            << " offset=" << handle->GetNavigationEntryOffset()
            << " history=" << handle->IsHistory();
    if (!entry || !IsDocument(entry->GetURL()) ||
        !Eligible(entry->GetVirtualURL())) {
      Close();
      if (!handle->IsErrorPage() && !handle->IsSameDocument()) {
        suggested_ =
            std::exchange(returning_, GURL()) == page->GetLastCommittedURL();
        ScheduleOffer();
      }
      return;
    }
    const auto url = entry->GetVirtualURL();
    if (!Enabled()) {
      Later(base::BindOnce(&Pane::Chromium, weak_.GetWeakPtr(), url, true,
                           false));
      return;
    }
    if (pane_ && marker_ == url) {
      marker_ = GURL();
      Reveal();
      return;
    }
    if (pane_ && handle->GetReloadType() != content::ReloadType::NONE) {
      api_->reload(pane_);
      return;
    }
    const int offset = handle->GetNavigationEntryOffset();
    if (pane_ && handle->IsHistory() && (offset == -1 || offset == 1) &&
        api_->can_go(pane_, offset)) {
      restoring_ = true;
      api_->go(pane_, offset);
      return;
    }
    Later(base::BindOnce(&Pane::Load, weak_.GetWeakPtr(), url, false, true,
                         true));
  }

  void OnZoomChanged(
      const zoom::ZoomController::ZoomChangedEventData&) override {
    if (pane_ && visible_ && zoom_) {
      api_->zoom(pane_, zoom_->GetZoomPercent() / 100.0);
    }
  }
  void OnZoomControllerDestroyed(zoom::ZoomController*) override {
    zoom_ = nullptr;
  }

  void WebContentsDestroyed() override {
    Close();
    Live().erase(this);
  }

 private:
  void Suggest() {
    auto* page = web_contents();
    if (suggested_ || !ShouldOffer() || !page ||
        page->GetVisibility() != content::Visibility::VISIBLE ||
        page->GetController().GetPendingEntry()) {
      return;
    }
    const auto* entry = page->GetController().GetLastCommittedEntry();
    if (!entry || entry->GetPageType() != content::PAGE_TYPE_NORMAL ||
        entry->GetHasPostData() || !Eligible(page->GetLastCommittedURL()) ||
        preview::IsPreviewContents(page) || IsWorkspaceBrowserGuest(page)) {
      return;
    }
    auto service = Service(page->GetLastCommittedURL());
    if (service.empty()) {
      return;
    }
    const auto* rules = Owner(page)->GetPrefs()->GetDict(kChoices).FindDict(Space(page));
    if (rules && rules->FindBool(SiteKey(page->GetLastCommittedURL())) == false) {
      return;
    }
    const auto* dismissed =
        Owner(page)->GetPrefs()->GetDict(kDismissed).FindDict(Space(page));
    if (dismissed &&
        (dismissed->contains("*") || dismissed->contains(service))) {
      return;
    }
    // A just-attached tab can become visible before its view is drawn.
    // Only consume the opportunity once a bubble was actually shown.
    suggested_ = ShowOffer(page, base::UTF8ToUTF16(service), false);
  }

  void SyncMedia() {
    auto* page = web_contents();
    const auto media = MediaState();
    if (media.active) {
      auto* session = content::MediaSession::Get(page);
      if (!registered_ || (media.playing && !audible_)) {
        registered_ = session->AddPlayer(this, 0);
      }
      if (!media.playing && audible_) {
        session->OnPlayerPaused(this, 0);
      }
    } else if (registered_) {
      registered_ = false;
      if (auto* session = content::MediaSession::GetIfExists(page)) {
        session->RemovePlayer(this, 0);
      }
    }
    if (media.playing && !audible_) {
      audible_ = page->MarkAudible();
    } else if (!media.playing) {
      audible_.RunAndReset();
    }
    if (!page->IsBeingDestroyed()) {
      page->NotifyNavigationStateChanged(content::INVALIDATE_TYPE_AUDIO);
    }
  }

  void ObserveExtensions(WebContents* page) {
    if (ghost::IsGhost(page)) {
      return;
    }
    auto* profile = Owner(page);
    auto* registry = extensions::ExtensionRegistry::Get(profile);
    auto* permissions = extensions::PermissionsManager::Get(profile);
    if (registry && permissions) {
      registry_.Observe(registry);
      permissions_.Observe(permissions);
      RefreshExtensions();
    }
  }

  void RefreshExtensions() {
    if (pane_ && registry_.IsObserving() && web_contents()) {
      NSDictionary* catalog =
          ExtensionCatalog(Owner(web_contents()), registry_.GetSource());
      api_->set_extensions(pane_, (__bridge const void*)catalog);
    }
  }

  void OnExtensionLoaded(content::BrowserContext*,
                         const extensions::Extension*) override {
    RefreshExtensions();
  }

  void OnExtensionUnloaded(content::BrowserContext*,
                           const extensions::Extension*,
                           extensions::UnloadedExtensionReason) override {
    RefreshExtensions();
  }

  void OnUserPermissionsSettingsChanged(
      const extensions::PermissionsManager::UserPermissionsSettings&) override {
    RefreshExtensions();
  }

  void OnExtensionPermissionsUpdated(
      const extensions::Extension&,
      const extensions::PermissionSet&,
      extensions::PermissionsManager::UpdateReason) override {
    RefreshExtensions();
  }

  void OnShutdown(extensions::ExtensionRegistry*) override {
    OnPermissionsManagerShutdown();
  }

  void OnPermissionsManagerShutdown() override {
    registry_.Reset();
    permissions_.Reset();
    if (pane_) {
      api_->set_extensions(pane_, (__bridge const void*)@{});
    }
  }

  void Close() {
    registry_.Reset();
    permissions_.Reset();
    weak_.InvalidateWeakPtrs();
    ++generation_;
    ResetConnection();
    visible_ = false;
    if ((registered_ || audible_) && web_contents()) {
      SyncMedia();
    }
    if (zoom_) {
      zoom_->RemoveObserver(this);
      zoom_ = nullptr;
    }
    pending_ = GURL();
    restoring_ = false;
    marker_ = GURL();
    save_space_.clear();
    if (pane_) {
      api_->destroy(std::exchange(pane_, nullptr));
      if (std::ranges::any_of(Live(),
                              [](auto* item) { return !!item->pane_; })) {
        keep_alive_.reset();
      } else {
        api_->prepare_shutdown(keep_alive_.release(), [](void* keep_alive) {
          delete static_cast<ScopedKeepAlive*>(keep_alive);
        });
      }
    }
  }

  void Attach(int generation, const AuxWKAPI* module) {
    if (generation != generation_ || !web_contents()) {
      return;
    }
    auto* page = web_contents();
    if (module && !pane_ &&
        !KeepAliveRegistry::GetInstance()->IsShuttingDown()) {
      api_ = module;
      auto* parent = page->GetNativeView().GetNativeNSView();
      pane_ = api_->create((__bridge void*)parent, Storage(page).c_str(), this,
                           &Notify);
      if (pane_) {
        ObserveExtensions(page);
        if (page->IsAudioMuted()) {
          MediaCommand(AUX_WK_MUTE);
        }
        // A storage flush can outlive the final window. Counting it as a
        // browser would prevent the last window from initiating shutdown.
        keep_alive_ = std::make_unique<ScopedKeepAlive>(
            KeepAliveOrigin::AUX_WEBKIT_STORAGE,
            KeepAliveRestartOption::DISABLED);
      }
    }
    if (!pane_) {
      Chromium(pending_, replace_ || restoring_, false);
      return;
    }
    api_->load(pane_, pending_.spec().c_str());
  }

  static int Notify(void* context, AuxWKEvent type, const char* value) {
    auto* self = static_cast<Pane*>(context);
    auto* page = self->web_contents();
    if (!page) {
      return 0;
    }
    const std::string text(value ? value : "");
    if (type == AUX_WK_LINK) {
      const GURL url(text);
      if (!Eligible(url) ||
          SiteKey(page->GetLastCommittedURL()) == SiteKey(url) ||
          Preferred(page, url)) {
        return 0;
      }
      Later(base::BindOnce(&Pane::Chromium, self->weak_.GetWeakPtr(), url,
                           false, false));
      return 1;
    }
    Later(base::BindOnce(&Pane::Event, self->weak_.GetWeakPtr(), type, text));
    return 0;
  }

  void Event(AuxWKEvent type, const std::string& value) {
    if (!pane_ || !web_contents()) {
      return;
    }
    auto* page = web_contents();
    if (type == AUX_WK_AUDIO) {
      if (active()) {
        SyncMedia();
      }
    } else if (type == AUX_WK_SECURITY || type == AUX_WK_READY) {
      if (active() && GURL(value) == page->GetLastCommittedURL()) {
        RefreshConnection();
      }
    } else if (type == AUX_WK_TITLE) {
      title_ = base::UTF8ToUTF16(value);
      if (visible_ && marker_.is_empty()) {
        UpdateTitle();
      }
    } else if (type == AUX_WK_NEW_TAB) {
      const GURL url(value);
      if (Eligible(url)) {
        page->OpenURL(content::OpenURLParams::CreateBrowserInitiated(
                          url, WindowOpenDisposition::kNewForegroundTab,
                          ui::PAGE_TRANSITION_LINK),
                      {});
      }
    } else if (type == AUX_WK_FAILURE || type == AUX_WK_CRASH) {
      // Preserve the existing document on a failed explicit engine change.
      const bool fallback = restoring_ || type == AUX_WK_CRASH ||
                            (!visible_ && !replace_ && Eligible(pending_));
      auto destination =
          pending_.is_empty() ? page->GetLastCommittedURL() : pending_;
      if (fallback) {
        Chromium(destination, restoring_ || visible_, false);
      } else if (!visible_) {
        Close();
        ShowOffer(page, std::u16string(), true);
      }
      pending_ = GURL();
      save_space_.clear();
    } else if (type == AUX_WK_COMMIT) {
      const GURL url(value);
      if (!Eligible(url)) {
        return;
      }
      ResetConnection();
      if (!save_space_.empty() && Eligible(pending_)) {
        Save(page, save_space_, pending_, true);
      }
      save_space_.clear();
      pending_ = GURL();
      if (std::exchange(restoring_, false) ||
          (visible_ && page->GetLastCommittedURL() == url)) {
        auto* entry = page->GetController().GetLastCommittedEntry();
        if (entry && IsDocument(entry->GetURL())) {
          entry->SetVirtualURL(url);
          Reveal();
        }
        return;
      }
      marker_ = url;
      // A different inert document for each native commit prevents Chromium
      // coalescing consecutive visits as reloads of a single data URL.
      const auto token = base::Uuid::GenerateRandomV4().AsLowercaseString();
      Controller::LoadURLParams params{
          GURL(base::StrCat({kDocument, "%3C!--", token, "--%3E"}))};
      params.load_type = Controller::LOAD_TYPE_DATA;
      params.virtual_url_for_special_cases = url;
      params.should_replace_current_entry = replace_;
      replace_ = false;
      params.transition_type = ui::PAGE_TRANSITION_LINK;
      page->GetController().LoadURLWithParams(params);
    }
  }

  void ResetConnection() {
    ++trust_generation_;
    certificate_.reset();
    verified_url_ = GURL();
  }

  void RefreshConnection() {
    auto* page = web_contents();
    const GURL url = page->GetLastCommittedURL();
    ResetConnection();
    page->DidChangeVisibleSecurityState();
    if (!url.SchemeIs("https")) {
      return;
    }
    int secure = 0;
    Trust peer(static_cast<SecTrustRef>(const_cast<void*>(
        api_->copy_server_trust(pane_, url.spec().c_str(), &secure))));
    if (!peer) {
      return;
    }
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock()},
        base::BindOnce(&VerifyConnection, std::move(peer), url),
        base::BindOnce(&Pane::VerifiedConnection, weak_.GetWeakPtr(),
                       trust_generation_, url, !secure));
  }

  void VerifiedConnection(int generation,
                          GURL url,
                          bool mixed,
                          Certificate cert) {
    if (!cert || generation != trust_generation_ || !active() ||
        !web_contents() || web_contents()->GetLastCommittedURL() != url) {
      return;
    }
    verified_url_ = url;
    certificate_ = std::move(cert);
    mixed_ = mixed;
    web_contents()->DidChangeVisibleSecurityState();
    web_contents()->NotifyNavigationStateChanged(content::INVALIDATE_TYPE_URL);
  }

  void Reveal() {
    auto* page = web_contents();
    api_->reparent(pane_,
                   (__bridge void*)page->GetNativeView().GetNativeNSView());
    visible_ = true;
    if (!zoom_) {
      zoom_ = zoom::ZoomController::FromWebContents(page);
      if (zoom_) {
        zoom_->AddObserver(this);
      }
    }
    if (zoom_) {
      api_->zoom(pane_, zoom_->GetZoomPercent() / 100.0);
    }
    api_->show(pane_, true);
    if (MediaState().active || registered_) {
      // A history marker can replace the primary frame during playback.
      audible_.RunAndReset();
      SyncMedia();
    }
    RefreshConnection();
    if (page->GetVisibility() == content::Visibility::VISIBLE) {
      api_->focus(pane_);
    }
    UpdateTitle();
    page->NotifyNavigationStateChanged(content::INVALIDATE_TYPE_ALL);
  }

  void UpdateTitle() {
    auto* entry = web_contents()->GetController().GetLastCommittedEntry();
    if (entry && IsDocument(entry->GetURL()) && !title_.empty()) {
      web_contents()->UpdateTitleForEntry(entry, title_);
    }
  }

  raw_ptr<zoom::ZoomController> zoom_ = nullptr;
  raw_ptr<const AuxWKAPI> api_ = nullptr;
  raw_ptr<void> pane_ = nullptr;
  bool visible_ = false;
  bool registered_ = false;
  base::ScopedClosureRunner audible_;
  bool suggested_ = false;
  bool replace_ = false;
  bool restoring_ = false;
  base::ScopedObservation<extensions::ExtensionRegistry,
                          extensions::ExtensionRegistryObserver>
      registry_{this};
  base::ScopedObservation<extensions::PermissionsManager,
                          extensions::PermissionsManager::Observer>
      permissions_{this};
  int generation_ = 0;
  std::unique_ptr<ScopedKeepAlive> keep_alive_;
  GURL returning_;
  GURL verified_url_;
  Certificate certificate_;
  int trust_generation_ = 0;
  bool mixed_ = false;
  GURL bypass_;
  GURL pending_;
  GURL marker_;
  std::u16string title_;
  std::string save_space_;
  friend class content::WebContentsUserData<Pane>;
  WEB_CONTENTS_USER_DATA_KEY_DECL();
  base::WeakPtrFactory<Pane> weak_{this};
};
WEB_CONTENTS_USER_DATA_KEY_IMPL(Pane);
}  // namespace

void RegisterProfile(PrefRegistrySimple* registry) {
  registry->RegisterDictionaryPref(kChoices);
  registry->RegisterDictionaryPref(kStreaming);
  registry->RegisterDictionaryPref(kDismissed);
  registry->RegisterStringPref(kStore, "");
}

void ReadConnection(WebContents* page,
                    security_state::VisibleSecurityState& state) {
  if (auto* pane = Pane::FromWebContents(page)) {
    pane->ReadConnection(state);
  }
}

bool PerformExtensionAction(WebContents* page, const std::string& extension_id) {
  auto* pane = page ? Pane::FromWebContents(page) : nullptr;
  return pane && pane->PerformExtensionAction(extension_id);
}

bool IsWebKit(WebContents* page) {
  auto* pane = page ? Pane::FromWebContents(page) : nullptr;
  return pane && pane->active();
}

AuxWKMediaState MediaState(WebContents* page) {
  auto* pane = page ? Pane::FromWebContents(page) : nullptr;
  return pane ? pane->MediaState() : AuxWKMediaState{};
}

void MediaCommand(WebContents* page, AuxWKMediaCommand command) {
  if (auto* pane = page ? Pane::FromWebContents(page) : nullptr) {
    pane->MediaCommand(command);
  }
}

GURL PageURL(WebContents* page) {
  return page ? page->GetLastCommittedURL() : GURL();
}

void OpenSettings(WebContents* page) {
  auto* tab = tabs::TabInterface::MaybeGetFromContents(page);
  auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
  const auto url = PageURL(page);
  if (!browser || !Eligible(url)) return;
  OpenAccountRoute(*browser, "/settings/experiments/webkit?site=" +
      base::EscapeQueryParamValue(url::Origin::Create(url).Serialize(), false));
}

base::DictValue Settings(WebContents* page, bool success) {
  base::DictValue result;
  result.Set("success", success);
  result.Set("enabled", Enabled());
  result.Set("enabling", Enabling());
  const std::string space =
      page && !ghost::IsGhost(page) ? Space(page) : std::string();
  result.Set("spaceId", space);
  std::string name;
  base::ListValue sites;
  bool streaming = false;
  if (!space.empty()) {
    const auto group = organization::GroupOf(Owner(page)->GetOriginalProfile()->GetPath());
    for (const auto& entry : organization::ReadSpaceDirectory()) {
      if (entry.group == group && entry.id == space) {
        name = entry.name;
        break;
      }
    }
    auto* prefs = Owner(page)->GetPrefs();
    streaming = prefs->GetDict(kStreaming).FindBool(space).value_or(false);
    if (const auto* rules = prefs->GetDict(kChoices).FindDict(space)) {
      for (auto [key, value] : *rules) {
        if (!value.is_bool()) continue;
        base::DictValue rule;
        rule.Set("site", key);
        rule.Set("engine", value.GetBool() ? "webkit" : "chromium");
        sites.Append(std::move(rule));
      }
    }
  }
  result.Set("rules", std::move(sites));
  result.Set("spaceName", name);
  result.Set("streaming", streaming);
  return result;
}

void ChangeRule(WebContents* page, const base::DictValue& request,
                base::OnceCallback<void(bool)> done) {
  const auto* scope = request.FindString("spaceId");
  const auto* op = request.FindString("operation");
  if (!page || !scope || scope->empty() || *scope != Space(page) ||
      ghost::IsGhost(page) || !op) {
    std::move(done).Run(false);
    return;
  }
  const bool automatic = *op == "set-streaming";
  const bool remove = *op == "remove-rule";
  const auto* address = request.FindString("url");
  const GURL url = address ? GURL(*address) : GURL();
  const auto* engine = request.FindString("engine");
  const auto enabled = request.FindBool("enabled");
  if (automatic ? (request.size() != 4 || !enabled.has_value())
                : (!url.is_valid() || !Eligible(url) || url.host().empty() ||
                   (remove ? request.size() != 4
                           : (*op != "set-rule" || request.size() != 5 || !engine ||
                              (*engine != "webkit" && *engine != "chromium"))))) {
    std::move(done).Run(false);
    return;
  }

  // Resolve the component before saving. An activation completing after a
  // Space change must never write into the newly selected Space.
  const bool webkit = automatic ? *enabled : (!remove && *engine == "webkit");
  auto commit = base::BindOnce(
      [](base::WeakPtr<WebContents> target, std::string space, GURL site,
         bool streaming, bool erase, bool use_webkit,
         base::OnceCallback<void(bool)> reply, bool success) {
        if (!success || !target || ghost::IsGhost(target.get()) ||
            Space(target.get()) != space) {
          std::move(reply).Run(false);
          return;
        }
        auto* prefs = Owner(target.get())->GetPrefs();
        if (streaming) {
          ScopedDictPrefUpdate update(prefs, kStreaming);
          update->Set(space, use_webkit);
        } else if (erase) {
          ScopedDictPrefUpdate update(prefs, kChoices);
          if (auto* rules = update->FindDict(space)) {
            rules->Remove(SiteKey(site));
            if (rules->empty()) update->Remove(space);
          }
        } else {
          Save(target.get(), space, site, use_webkit);
        }
        std::move(reply).Run(true);
      }, page->GetWeakPtr(), *scope, url, automatic, remove, webkit, std::move(done));
  if (webkit && !Enabled()) {
    Enable(std::move(commit));
  } else {
    std::move(commit).Run(true);
  }
}

void Choose(WebContents* page, Choice choice) {
  auto url = PageURL(page);
  if (!Eligible(url) || preview::IsPreviewContents(page) ||
      IsWorkspaceBrowserGuest(page)) {
    return;
  }
  if (choice != Choice::kChromium && !Enabled()) {
    AcceptOffer(page, choice == Choice::kAlways, base::BindOnce(
        [](base::WeakPtr<WebContents> target, GURL expected, bool success) {
          if (!success && target && PageURL(target.get()) == expected)
            ShowOffer(target.get(), base::UTF8ToUTF16(Service(expected)), true);
        }, page->GetWeakPtr(), url));
    return;
  }
  if (choice == Choice::kChromium && !IsWebKit(page)) {
    if (auto* pane = Pane::FromWebContents(page)) pane->KeepChromium();
    Save(page, Space(page), url, false);
    return;
  }
  if (choice != Choice::kChromium && IsWebKit(page)) {
    // Changing persistence on an already active engine is not a reload.
    if (choice == Choice::kAlways) Save(page, Space(page), url, true);
    return;
  }
  auto* pane = Pane::GetOrCreateForWebContents(page);
  if (choice == Choice::kChromium) {
    pane->Chromium(url, true, true);
  } else {
    pane->Load(url, choice == Choice::kAlways, true);
  }
}

void AcceptOffer(WebContents* page,
                 bool explicit_choice,
                 base::OnceCallback<void(bool)> completed) {
  Enable(base::BindOnce(
      [](base::WeakPtr<WebContents> target, int generation,
         content::WeakDocumentPtr document, GURL url, std::string scope,
         bool save, base::OnceCallback<void(bool)> done, bool success) {
        auto* pane = target ? Pane::FromWebContents(target.get()) : nullptr;
        if (!pane || !pane->IsCurrentChoice(generation)) return;
        if (success &&
            document.AsRenderFrameHostIfValid() ==
                target->GetPrimaryMainFrame() &&
            PageURL(target.get()) == url && Space(target.get()) == scope &&
            !target->GetController().GetPendingEntry()) {
          Pane::GetOrCreateForWebContents(target.get())->Load(url, save, true);
        }
        std::move(done).Run(success);
      },
      page->GetWeakPtr(), Pane::GetOrCreateForWebContents(page)->BeginChoice(),
      page->GetPrimaryMainFrame()->GetWeakDocumentPtr(),
      PageURL(page), Space(page), explicit_choice, std::move(completed)));
}

void DismissOffer(WebContents* page, bool all) {
  auto service = Service(PageURL(page));
  auto space = Space(page);
  if (space.empty() || ghost::IsGhost(page) || (!all && service.empty())) {
    return;
  }
  ScopedDictPrefUpdate update(Owner(page)->GetPrefs(), kDismissed);
  update->EnsureDict(space)->Set(all ? "*" : service, true);
}

void ReturnToChromium() {
  std::vector<base::WeakPtr<WebContents>> pages;
  for (auto* pane : Live()) {
    if (auto* page = pane->web_contents()) {
      pages.push_back(page->GetWeakPtr());
    }
  }
  for (auto& page : pages) {
    if (auto* pane = page ? Pane::FromWebContents(page.get()) : nullptr) {
      pane->Disable();
    }
  }
}

void OnPreviewPromoted(WebContents* page) {
  if (!page || !ShouldOffer()) {
    return;
  }
  // The destination now owns the tab. Wait for the native view handoff,
  // including a possible split, before resolving its anchor and Space.
  Pane::GetOrCreateForWebContents(page)->ScheduleOffer();
}

void ObserveStreamingResponse(NavigationHandle* handle) {
  if (!ShouldOffer() || !handle->IsInPrimaryMainFrame() ||
      handle->GetRedirectChain().size() < 2 || !Eligible(handle->GetURL()) ||
      Service(handle->GetURL()).empty()) {
    return;
  }
  auto* page = handle->GetWebContents();
  if (tabs::TabInterface::MaybeGetFromContents(page) &&
      !IsWorkspaceBrowserGuest(page) && !preview::IsPreviewContents(page)) {
    Pane::CreateForWebContents(page);
  }
}

bool Route(NavigationHandle* handle) {
  if (!handle->IsInPrimaryMainFrame()) {
    return false;
  }
  const GURL& url = handle->GetURL();
  if (IsDocument(url)) {
    Pane::CreateForWebContents(handle->GetWebContents());
    return false;
  }
  if (!Eligible(url) || (!Enabled() && (!ShouldOffer() || Service(url).empty()))) {
    return false;
  }
  auto* page = handle->GetWebContents();
  if (!tabs::TabInterface::MaybeGetFromContents(page) ||
      IsWorkspaceBrowserGuest(page) || preview::IsPreviewContents(page)) {
    return false;
  }
  if (!Enabled()) {
    Pane::CreateForWebContents(page);
    return false;
  }
  if (handle->IsHistory() || handle->IsFormSubmission() ||
      handle->GetRequestMethod() != "GET" || handle->GetPostData() ||
      (handle->IsRendererInitiated() &&
       (!handle->HasUserGesture() || page->GetOpener()))) {
    return false;
  }
  if (auto* pane = Pane::FromWebContents(page); pane && pane->Bypass(url)) {
    return false;
  }
  if (!Preferred(page, url)) {
    return false;
  }
  Pane::GetOrCreateForWebContents(page)->QueueNavigation(url);
  return true;
}
}  // namespace aux::site_engine
