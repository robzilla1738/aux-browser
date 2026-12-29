// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/aux/ntp_prerender_service.h"

#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/callback_list.h"
#include "base/feature_list.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/supports_user_data.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/aux/ntp_prerender_idle_policy.h"
#include "chrome/browser/extensions/extension_url_overrides.h"
#include "chrome/browser/preloading/preloading_prefs.h"
#include "chrome/browser/preloading/prerender/prerender_web_contents_delegate.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "chrome/browser/ui/browser_init_state.h"
#include "chrome/browser/ui/browser_window/public/browser_collection.h"
#include "chrome/browser/ui/browser_window/public/browser_collection_observer.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/unload_controller.h"
#include "chrome/browser/ui/views/frame/aux_window_swap.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/multi_contents_view.h"
#include "chrome/common/pref_names.h"
#include "chrome/common/webui_url_constants.h"
#include "components/prefs/pref_change_registrar.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_ui_data.h"
#include "content/public/browser/preload_pipeline_info.h"
#include "content/public/browser/preloading.h"
#include "content/public/browser/prerender_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_registry_observer.h"
#include "extensions/common/constants.h"
#include "extensions/common/extension.h"
#include "extensions/common/manifest_handlers/chrome_url_overrides_handler.h"
#include "net/http/http_request_headers.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/base_window.h"
#include "ui/base/page_transition_types.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"
#include "url/gurl.h"

namespace aux {
namespace {

BASE_FEATURE(kAuxNtpPrerender,
             "AuxNtpPrerender",
             base::FEATURE_ENABLED_BY_DEFAULT);

constexpr base::TimeDelta kWarmupDelay = base::Milliseconds(500);
constexpr char kServiceKey[] = "aux.ntp_prerender_service";
constexpr char kTransferredKey[] = "aux.ntp_prerender_transferred";
constexpr char kPasswordExtensionAvailablePref[] =
    "aux.account_password_extension_available";
constexpr char kExtensionUrlOverridesPref[] = "extensions.chrome_url_overrides";

bool EligibleProfile(Profile* profile) {
  return profile && !profile->IsOffTheRecord() && !profile->IsSystemProfile() &&
         !profile->IsGuestSession();
}

bool EligibleWindow(BrowserWindowInterface* window) {
  if (!window || window->GetType() != BrowserWindowInterface::TYPE_NORMAL ||
      window->IsDeleteScheduled()) {
    return false;
  }
  if (auto* init = BrowserInitState::From(window);
      init && init->is_aux_profile_switch_cache()) {
    return false;
  }
  if (auto* unload = UnloadController::From(window);
      unload && unload->is_attempting_to_close_browser()) {
    return false;
  }
  return EligibleProfile(window->GetProfile());
}

GURL ResolveNewTabOverrideUrl(Profile* profile) {
  if (!IsNtpPrerenderFeatureEnabled() || !EligibleProfile(profile)) {
    return GURL();
  }
  auto* registry = extensions::ExtensionRegistry::Get(profile);
  const extensions::Extension* extension =
      registry ? registry->enabled_extensions().GetByID(kAgentExtensionId)
               : nullptr;
  if (!extension) {
    return GURL();
  }
  GURL url(chrome::kChromeUINewTabURL);
  if (!ExtensionUrlOverrides::HandleChromeURLOverride(&url, profile)) {
    return GURL();
  }
  const auto& overrides =
      extensions::URLOverrides::GetChromeURLOverrides(extension);
  auto it = overrides.find("newtab");
  if (it == overrides.end() || !it->second.is_valid() || url != it->second) {
    return GURL();
  }
  if (!url.is_valid() || !url.SchemeIs(extensions::kExtensionScheme) ||
      url.host() != kAgentExtensionId) {
    return GURL();
  }
  return url;
}

void CopyFallbackSurface(content::RenderFrameHost* dst,
                         content::RenderFrameHost* src) {
  if (!dst || !src || dst == src || !dst->GetView() || !src->GetView()) {
    return;
  }
  dst->GetView()->TakeFallbackContentFrom(src->GetView());
}

content::RenderFrameHost* FindReadyPrerenderFrame(content::WebContents* wc,
                                                  const GURL& expected_url) {
  content::RenderFrameHost* found = nullptr;
  wc->ForEachRenderFrameHost([&](content::RenderFrameHost* rfh) {
    if (found) {
      return;
    }
    if (!rfh || rfh->GetParentOrOuterDocumentOrEmbedder() != nullptr) {
      return;
    }
    if (!rfh->IsInLifecycleState(
            content::RenderFrameHost::LifecycleState::kPrerendering)) {
      return;
    }
    if (rfh->GetLastCommittedURL() != expected_url) {
      return;
    }
    if (!rfh->IsRenderFrameLive()) {
      return;
    }
    found = rfh;
  });
  return found;
}

gfx::Size TargetPageSizeForTake(BrowserWindowInterface& window) {
  content::WebContents* active =
      window.GetTabStripModel() ? window.GetTabStripModel()->GetActiveWebContents()
                                : nullptr;
  gfx::Size size = active ? active->GetContainerBounds().size() : gfx::Size();
  if (BrowserView* view = BrowserView::GetBrowserViewForBrowser(&window)) {
    if (MultiContentsView* multi = view->multi_contents_view();
        multi && multi->IsInSplitView()) {
      const gfx::Size single = multi->GetAuxSinglePageSize();
      if (!single.IsEmpty()) {
        size = single;
      }
    }
  }
  return size;
}

class NtpPrerenderDelegate final : public PrerenderWebContentsDelegateImpl {
 public:
  content::PreloadingEligibility IsPrerender2Supported(
      content::WebContents& web_contents,
      content::PreloadingTriggerType) override {
    Profile* profile =
        Profile::FromBrowserContext(web_contents.GetBrowserContext());
    PrefService* prefs = profile ? profile->GetPrefs() : nullptr;
    if (!prefs) {
      return content::PreloadingEligibility::kPreloadingDisabled;
    }
    return prefetch::IsSomePreloadingEnabled(*prefs);
  }
};

// Owns the prerender handle of a warm New Tab once it has been moved into a
// tab, until the prerendered page is activated or the tab commits something
// else.
class TransferredPrerender final : public base::SupportsUserData::Data,
                                   public content::WebContentsObserver {
 public:
  TransferredPrerender(content::WebContents* contents,
                       std::unique_ptr<content::PrerenderHandle> handle,
                       content::RenderFrameHost* prerender_rfh,
                       content::RenderFrameHost* fallback_source_rfh)
      : content::WebContentsObserver(contents),
        handle_(std::move(handle)),
        prerender_doc_(prerender_rfh ? prerender_rfh->GetWeakDocumentPtr()
                                     : content::WeakDocumentPtr()),
        fallback_source_doc_(fallback_source_rfh
                                 ? fallback_source_rfh->GetWeakDocumentPtr()
                                 : content::WeakDocumentPtr()) {}

  ~TransferredPrerender() override = default;

  static TransferredPrerender* FromWebContents(content::WebContents* contents) {
    return contents ? static_cast<TransferredPrerender*>(
                          contents->GetUserData(kTransferredKey))
                    : nullptr;
  }

  content::PrerenderHandle* handle() const { return handle_.get(); }

  // Ready once the warm page is the tab's primary document, or while its
  // prerender still runs under a tab that has committed nothing.
  bool IsBackgroundReady(content::WebContents* contents) const {
    content::RenderFrameHost* prerender =
        prerender_doc_.AsRenderFrameHostIfValid();
    if (!prerender || !contents || !handle_) {
      return false;
    }
    return prerender == contents->GetPrimaryMainFrame() ||
           (handle_->IsValid() && contents->GetLastCommittedURL().is_empty());
  }

  // content::WebContentsObserver:
  void RenderFrameHostChanged(content::RenderFrameHost* old_host,
                              content::RenderFrameHost* new_host) override {
    if (!new_host || new_host != prerender_doc_.AsRenderFrameHostIfValid()) {
      return;
    }
    if (content::RenderFrameHost* source =
            fallback_source_doc_.AsRenderFrameHostIfValid()) {
      CopyFallbackSurface(new_host, source);
      fallback_source_doc_ = content::WeakDocumentPtr();
    }
  }

  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    if (!handle_ || !handle_->IsValid()) {
      return;
    }
    if (!navigation->HasCommitted() || !navigation->IsInPrimaryMainFrame() ||
        navigation->IsSameDocument() ||
        navigation->IsPrerenderedPageActivation()) {
      return;
    }
    // The tab committed something other than the warm page: let the
    // prerender go once this navigation has finished notifying observers.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&TransferredPrerender::Abandon,
                                  weak_factory_.GetWeakPtr()));
  }

 private:
  void Abandon() {
    handle_.reset();
    prerender_doc_ = content::WeakDocumentPtr();
    fallback_source_doc_ = content::WeakDocumentPtr();
  }

  std::unique_ptr<content::PrerenderHandle> handle_;
  content::WeakDocumentPtr prerender_doc_;
  content::WeakDocumentPtr fallback_source_doc_;
  base::WeakPtrFactory<TransferredPrerender> weak_factory_{this};
};

class NtpPrerenderService final : public base::SupportsUserData::Data,
                                  public ProfileObserver,
                                  public extensions::ExtensionRegistryObserver,
                                  public BrowserCollectionObserver,
                                  public content::PrerenderHandle::Observer {
 public:
  explicit NtpPrerenderService(Profile& profile)
      : profile_(profile.GetWeakPtr()),
        idle_(base::BindRepeating(&NtpPrerenderService::OnIdleEvict,
                                  base::Unretained(this))) {
    profile_observation_.Observe(&profile);
    if (auto* registry = extensions::ExtensionRegistry::Get(&profile)) {
      extension_observation_.Observe(registry);
      SyncPasswordExtensionAvailablePref(
          registry->enabled_extensions().Contains(kAgentExtensionId));
    }
    if (auto* collection = ProfileBrowserCollection::GetForProfile(&profile)) {
      browser_observation_.Observe(collection);
    }
    if (PrefService* prefs = profile.GetPrefs()) {
      pref_registrar_.Init(prefs);
      // Any of these can change which page New Tab shows, whether it may be
      // preloaded, or how it is themed.
      for (const char* pref : {kExtensionUrlOverridesPref,
                               prefs::kNetworkPredictionOptions,
                               prefs::kBrowserColorScheme}) {
        if (prefs->FindPreference(pref)) {
          pref_registrar_.Add(
              pref, base::BindRepeating(&NtpPrerenderService::OnPrefChanged,
                                        weak_factory_.GetWeakPtr()));
        }
      }
    }
  }

  ~NtpPrerenderService() override { Reset(); }

  void SetEnabled(bool enabled) {
    if (!enabled) {
      enabled_ = false;
      Reset();
      return;
    }
    if (!destroyed_) {
      enabled_ = true;
    }
  }

  // Arms (or re-arms) the warm-up timer for `window`. `window_is_active` is
  // set when the caller already knows an eligible window is active.
  void Schedule(BrowserWindowInterface& window,
                base::TimeDelta delay,
                bool window_is_active) {
    if (!enabled_ || !Eligible(&window)) {
      return;
    }
    TrackTargetWindow(window);
    const bool has_active = window_is_active || HasActiveWindow();
    if (warm_ && handle_) {
      idle_.OnPrerenderScheduled(has_active);
      return;
    }
    if (!ResolveNewTabOverrideUrl(profile_.get()).is_valid()) {
      return;
    }
    warmup_timer_.Start(FROM_HERE, delay,
                        base::BindOnce(&NtpPrerenderService::Warm,
                                       weak_factory_.GetWeakPtr()));
    idle_.OnPrerenderScheduled(has_active);
  }

  std::unique_ptr<content::WebContents> Take(BrowserWindowInterface& window,
                                             const GURL& destination) {
    if (!enabled_ || !Eligible(&window) ||
        destination != GURL(chrome::kChromeUINewTabURL)) {
      return nullptr;
    }
    const GURL expected = ResolveNewTabOverrideUrl(profile_.get());
    if (!expected.is_valid() || !warm_ || !handle_ || !handle_->IsValid() ||
        warm_url_ != expected) {
      Reset();
      Schedule(window, kWarmupDelay, false);
      return nullptr;
    }

    content::RenderFrameHost* prerender_rfh =
        FindReadyPrerenderFrame(warm_.get(), expected);
    if (!prerender_rfh) {
      Reset();
      Schedule(window, kWarmupDelay, false);
      return nullptr;
    }

    const gfx::Size target_size = TargetPageSizeForTake(window);
    if (!target_size.IsEmpty() && target_size != warm_size_) {
      warm_->Resize(gfx::Rect(target_size));
      warm_size_ = target_size;
    }

    content::WebContents* active_tab =
        window.GetTabStripModel()
            ? window.GetTabStripModel()->GetActiveWebContents()
            : nullptr;
    content::RenderFrameHost* active_rfh =
        active_tab ? active_tab->GetPrimaryMainFrame() : nullptr;
    if (active_rfh) {
      CopyFallbackSurface(warm_->GetPrimaryMainFrame(), active_rfh);
      CopyFallbackSurface(prerender_rfh, active_rfh);
    }

    handle_->RemoveObserver(this);
    warm_->SetUserData(kTransferredKey,
                       std::make_unique<TransferredPrerender>(
                           warm_.get(), std::move(handle_), prerender_rfh,
                           active_rfh));
    delegate_.PrerenderWebContentsReleased(warm_.get());
    warm_->SetDelegate(nullptr);
    warm_->WasShown();

    std::unique_ptr<content::WebContents> result = std::move(warm_);
    warm_url_ = GURL();
    warm_size_ = gfx::Size();
    Schedule(window, base::TimeDelta(), false);
    return result;
  }

  void Reset() {
    warmup_timer_.Stop();
    ClearWarm();
  }

 private:
  // Drops the warm contents and its prerender, leaving any pending warm-up in
  // place.
  void ClearWarm() {
    ++generation_;
    idle_.OnResetOrDisabled();
    if (handle_) {
      handle_->RemoveObserver(this);
      handle_.reset();
    }
    if (warm_) {
      warm_->SetDelegate(nullptr);
      warm_.reset();
    }
    warm_url_ = GURL();
    warm_size_ = gfx::Size();
  }

  // A window this service may warm for or hand a warm New Tab to.
  bool Eligible(BrowserWindowInterface* window) const {
    return profile_ && window && window->GetProfile() == profile_.get() &&
           EligibleWindow(window);
  }

  void SyncPasswordExtensionAvailablePref(bool available) {
    if (PrefService* prefs = profile_->GetPrefs()) {
      prefs->SetBoolean(kPasswordExtensionAvailablePref, available);
    }
  }

  void TrackTargetWindow(BrowserWindowInterface& window) {
    if (target_window_.get() == &window) {
      return;
    }
    target_window_ = window.GetWeakPtr();
    target_close_subscription_ = window.RegisterBrowserDidClose(
        base::BindRepeating(&NtpPrerenderService::OnTargetBrowserClosed,
                            weak_factory_.GetWeakPtr()));
  }

  bool HasActiveWindow(BrowserWindowInterface* except = nullptr) const {
    auto* collection = ProfileBrowserCollection::GetForProfile(profile_.get());
    if (!collection) {
      return false;
    }
    bool active = false;
    collection->ForEach(
        [&](BrowserWindowInterface* window) {
          if (window != except && Eligible(window) && window->IsActive()) {
            active = true;
            return false;
          }
          return true;
        },
        BrowserCollection::Order::kActivation);
    return active;
  }

  // True when some eligible window of this profile is on screen and not put
  // away, so warming has a visible place to land.
  bool HasVisibleWindow() const {
    auto* collection = ProfileBrowserCollection::GetForProfile(profile_.get());
    if (!collection) {
      return false;
    }
    bool visible = false;
    collection->ForEach(
        [&](BrowserWindowInterface* window) {
          if (!Eligible(window)) {
            return true;
          }
          ui::BaseWindow* base_window = window->GetWindow();
          if (base_window && base_window->IsVisible() &&
              !IsAuxWindowPutAway(*window)) {
            visible = true;
            return false;
          }
          return true;
        },
        BrowserCollection::Order::kActivation);
    return visible;
  }

  void ScheduleOnTargetWindow(base::TimeDelta delay) {
    if (BrowserWindowInterface* window = target_window_.get()) {
      Schedule(*window, delay, false);
    }
  }

  void Warm() {
    BrowserWindowInterface* window = target_window_.get();
    if (!enabled_ || !profile_ || !window || window->IsDeleteScheduled() ||
        warm_) {
      return;
    }
    if (!HasVisibleWindow()) {
      idle_.OnResetOrDisabled();
      return;
    }
    // The window may have started closing since the warm-up was scheduled.
    const auto* unload = UnloadController::From(window);
    if (!unload || unload->is_attempting_to_close_browser()) {
      return;
    }
    const GURL url = ResolveNewTabOverrideUrl(profile_.get());
    if (!url.is_valid()) {
      return;
    }
    if (PrefService* prefs = profile_->GetPrefs()) {
      if (prefetch::GetPreloadPagesState(*prefs) ==
          prefetch::PreloadPagesState::kNoPreloading) {
        return;
      }
    }
    warm_url_ = url;

    content::WebContents* active =
        window->GetTabStripModel()
            ? window->GetTabStripModel()->GetActiveWebContents()
            : nullptr;
    content::WebContents::CreateParams params(profile_.get());
    params.initially_hidden = true;
    if (active) {
      params.context = active->GetNativeView();
    }

    warm_ = content::WebContents::Create(params);
    warm_->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
    delegate_.PrerenderWebContentsCreated(warm_.get());
    warm_->SetDelegate(&delegate_);
    warm_size_ = active ? active->GetContainerBounds().size() : gfx::Size();
    if (active) {
      warm_->Resize(gfx::Rect(warm_size_));
    }

    handle_ = warm_->StartPrerendering(
        warm_url_, content::PreloadingTriggerType::kEmbedder, "AuxNewTabPage",
        net::HttpRequestHeaders(), std::nullopt, ui::PAGE_TRANSITION_TYPED,
        /*should_warm_up_compositor=*/true,
        /*should_prepare_paint_tree=*/true,
        content::PreloadingHoldbackStatus::kUnspecified,
        content::PreloadPipelineInfo::Create(
            content::PreloadingType::kPrerender),
        /*preloading_attempt=*/nullptr,
        /*url_match_predicate=*/{},
        /*prerender_navigation_handle_callback=*/{},
        /*allow_reuse=*/false,
        /*navigation_ui_data=*/nullptr);
    if (!handle_) {
      Reset();
      return;
    }
    handle_->AddObserver(this);
  }

  // Runs after a prerender lifecycle change; ignored when the warm prerender
  // it was posted for has already been replaced or dropped.
  void ClearWarmIfCurrent(uint64_t generation) {
    if (generation == generation_) {
      ClearWarm();
    }
  }

  void OnIdleEvict() {
    if (!enabled_ || !profile_ || HasActiveWindow()) {
      return;
    }
    Reset();
  }

  void OnPrefChanged() {
    Reset();
    ScheduleOnTargetWindow(kWarmupDelay);
  }

  void OnTargetBrowserClosed(BrowserWindowInterface* window) {
    if (target_window_.get() == window) {
      target_window_ = nullptr;
      target_close_subscription_ = {};
    }
    BrowserWindowInterface* replacement = nullptr;
    if (auto* collection =
            ProfileBrowserCollection::GetForProfile(profile_.get())) {
      collection->ForEach(
          [&](BrowserWindowInterface* candidate) {
            if (candidate != window && Eligible(candidate)) {
              replacement = candidate;
              return false;
            }
            return true;
          },
          BrowserCollection::Order::kActivation);
    }
    if (replacement) {
      Schedule(*replacement, kWarmupDelay, false);
      return;
    }
    Reset();
  }

  // ProfileObserver:
  void OnProfileWillBeDestroyed(Profile*) override {
    destroyed_ = true;
    enabled_ = false;
    Reset();
    pref_registrar_.RemoveAll();
    target_close_subscription_ = {};
    target_window_ = nullptr;
    browser_observation_.Reset();
    profile_observation_.Reset();
    extension_observation_.Reset();
  }

  // extensions::ExtensionRegistryObserver:
  void OnExtensionLoaded(content::BrowserContext*,
                         const extensions::Extension* extension) override {
    if (!extension || extension->id() != kAgentExtensionId) {
      return;
    }
    SyncPasswordExtensionAvailablePref(true);
    Reset();
    ScheduleOnTargetWindow(kWarmupDelay);
  }

  void OnExtensionUnloaded(content::BrowserContext*,
                           const extensions::Extension* extension,
                           extensions::UnloadedExtensionReason) override {
    if (!extension || extension->id() != kAgentExtensionId) {
      return;
    }
    SyncPasswordExtensionAvailablePref(false);
    Reset();
    ScheduleOnTargetWindow(kWarmupDelay);
  }

  // BrowserCollectionObserver:
  void OnBrowserActivated(BrowserWindowInterface* window) override {
    if (!enabled_ || !Eligible(window)) {
      return;
    }
    idle_.OnBrowserActivated();
    Schedule(*window, kWarmupDelay, true);
  }

  void OnBrowserDeactivated(BrowserWindowInterface* window) override {
    if (!enabled_ || !profile_ || !window ||
        window->GetProfile() != profile_.get()) {
      return;
    }
    idle_.OnBrowserDeactivated(HasActiveWindow(window),
                               warm_ != nullptr || warmup_timer_.IsRunning());
  }

  // content::PrerenderHandle::Observer:
  void OnLifecycleStateChanged(
      content::PrerenderLifecycleStatus status) override {
    if (status == content::PrerenderLifecycleStatus::kHTTPSuccessResponse) {
      return;
    }
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&NtpPrerenderService::ClearWarmIfCurrent,
                                  weak_factory_.GetWeakPtr(), generation_));
  }

  base::WeakPtr<Profile> profile_;
  NtpPrerenderIdlePolicy idle_;
  NtpPrerenderDelegate delegate_;
  bool enabled_ = true;
  bool destroyed_ = false;
  base::ScopedObservation<Profile, ProfileObserver> profile_observation_{this};
  base::ScopedObservation<extensions::ExtensionRegistry,
                          extensions::ExtensionRegistryObserver>
      extension_observation_{this};
  base::ScopedObservation<ProfileBrowserCollection, BrowserCollectionObserver>
      browser_observation_{this};
  PrefChangeRegistrar pref_registrar_;
  base::WeakPtr<BrowserWindowInterface> target_window_;
  base::CallbackListSubscription target_close_subscription_;
  base::OneShotTimer warmup_timer_;
  std::unique_ptr<content::WebContents> warm_;
  std::unique_ptr<content::PrerenderHandle> handle_;
  GURL warm_url_;
  gfx::Size warm_size_;
  uint64_t generation_ = 0;
  base::WeakPtrFactory<NtpPrerenderService> weak_factory_{this};
};

NtpPrerenderService* GetService(Profile* profile) {
  if (!EligibleProfile(profile)) {
    return nullptr;
  }
  return static_cast<NtpPrerenderService*>(profile->GetUserData(kServiceKey));
}

}  // namespace

bool IsNtpPrerenderFeatureEnabled() {
  return base::FeatureList::IsEnabled(kAuxNtpPrerender);
}

void SetNtpPrerenderEnabled(Profile* profile, bool enabled) {
  if (!EligibleProfile(profile)) {
    return;
  }
  auto* service = GetService(profile);
  if (!service) {
    auto created = std::make_unique<NtpPrerenderService>(*profile);
    service = created.get();
    profile->SetUserData(kServiceKey, std::move(created));
  }
  service->SetEnabled(enabled);
}

void ScheduleNtpPrerender(BrowserWindowInterface* window) {
  if (!EligibleWindow(window)) {
    return;
  }
  if (auto* service = GetService(window->GetProfile())) {
    service->Schedule(*window, kWarmupDelay, false);
  }
}

bool IsEligibleNtpPrerenderUrl(Profile* profile, const GURL& destination) {
  const GURL expected = ResolveNewTabOverrideUrl(profile);
  return expected.is_valid() && destination == expected;
}

std::unique_ptr<content::WebContents> TakePrerenderedNewTab(
    BrowserWindowInterface* window,
    const GURL& destination) {
  if (!EligibleWindow(window)) {
    return nullptr;
  }
  if (auto* service = GetService(window->GetProfile())) {
    return service->Take(*window, destination);
  }
  return nullptr;
}

bool IsNtpPrerenderContents(content::WebContents* page) {
  if (!page) {
    return false;
  }
  auto* profile = Profile::FromBrowserContext(page->GetBrowserContext());
  const GURL expected = ResolveNewTabOverrideUrl(profile);
  if (!expected.is_valid()) {
    return false;
  }
  if (page->GetVisibleURL() == GURL(chrome::kChromeUINewTabURL) ||
      page->GetVisibleURL() == expected) {
    return true;
  }
  auto* transferred = TransferredPrerender::FromWebContents(page);
  if (!transferred || !transferred->handle() ||
      transferred->handle()->GetInitialPrerenderingUrl() != expected) {
    return false;
  }
  return page->GetVisibleURL().is_empty() &&
         page->GetLastCommittedURL().is_empty() &&
         transferred->IsBackgroundReady(page);
}

bool IsNtpPrerenderBackgroundReady(content::WebContents* page) {
  if (!IsNtpPrerenderContents(page)) {
    return false;
  }
  auto* transferred = TransferredPrerender::FromWebContents(page);
  return transferred && transferred->IsBackgroundReady(page);
}

}  // namespace aux
