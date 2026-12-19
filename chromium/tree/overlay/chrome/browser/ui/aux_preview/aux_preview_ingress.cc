// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_preview/aux_preview_ingress.h"
#include <optional>
#include <memory>
#include <string>
#include <utility>
#include "base/functional/bind.h"
#include "base/memory/weak_ptr.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "chrome/browser/aux/AuxBrowserPrivateRoots.h"
#include "chrome/browser/aux/AuxSelectedStateHome.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_preview/aux_peek_motion.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controls.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/global_routing_id.h"
#include "content/public/browser/page_navigator.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"
#include "net/base/registry_controlled_domains/registry_controlled_domain.h"
#include "third_party/blink/public/common/input/web_mouse_event.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"
namespace aux::preview {
namespace {
// How a link press may reach Peek: by the same document's navigation, by a new
// tab or window it opens, or by a download it starts.
enum class Route { kSameTab, kNewContents, kDownload };
bool Setting(PrefService* prefs, const char* name) {
  const auto* preference = prefs->FindPreference(name);
  return preference && preference->GetValue()->is_bool() && preference->GetValue()->GetBool();
}
// Another site: another registrable domain (or host), or an Aux page's link
// out to the web.
bool OtherSite(const GURL& from, const GURL& to) {
  return !net::registry_controlled_domains::SameDomainOrHost(
      from, to, net::registry_controlled_domains::INCLUDE_PRIVATE_REGISTRIES);
}
BrowserWindowInterface* WindowFor(content::WebContents* contents) {
  auto* tab = contents ? tabs::TabInterface::MaybeGetFromContents(contents) : nullptr;
  return tab ? tab->GetBrowserWindowInterface() : nullptr;
}
struct Intent {
  content::WeakDocumentPtr document;
  base::WeakPtr<BrowserWindowInterface> browser;
  base::WeakPtr<Profile> profile;
  std::shared_ptr<const peer::BrowserPrivateRoots> roots;
  std::string epoch;
  uint64_t generation;
  Trigger trigger;
  std::optional<GURL> actual_href;
};
bool Valid(const Intent& intent) {
  const auto authority = peer::InspectNativeBrowserShutdown();
  return intent.browser && intent.profile && intent.document.AsRenderFrameHostIfValid() &&
      intent.browser->GetProfile() == intent.profile.get() &&
      GetProfileCookieBindingEpoch(intent.profile.get()) == intent.epoch &&
      !IsProfileCookieRestorePending(intent.profile.get()) && intent.roots && intent.roots->Revalidate() &&
      authority.admitted_generation == intent.generation && intent.generation &&
      !authority.admission_closed && !authority.sequence_uncertain && !authority.wrong_process;
}
void OpenIntent(Intent intent, GURL url) {
  if (!Valid(intent)) return;
  auto* frame = intent.document.AsRenderFrameHostIfValid();
  auto result = OpenPeek(intent.browser.get(), frame, url, intent.trigger);
  // A rejected request never falls back to silently navigating the original
  // tab. Explicit context/menu retry is available after the owner settles.
  if (!result.browser && Valid(intent)) {
    auto* live_frame = intent.document.AsRenderFrameHostIfValid();
    auto* source = live_frame ? content::WebContents::FromRenderFrameHost(live_frame) : nullptr;
    // The click was consumed on an ordinary page. Report refusal only while
    // that exact source document is still the selected view of this owner;
    // never show a late warning over a different tab, document or profile.
    if (!source || source->GetPrimaryMainFrame() != live_frame ||
        intent.browser->GetTabStripModel()->GetActiveWebContents() != source)
      return;
    // A passing status over the page, not a modal alert. The reason itself
    // is an internal check, not something to read.
    ShowPreviewStatus(intent.browser.get(), l10n_util::GetStringUTF16(
        intent.trigger == Trigger::kGhostClick ? IDS_AUX_GHOST_OPEN_FAILED : IDS_AUX_PEEK_OPEN_FAILED));
  }
}
class Ingress final : public content::WebContentsObserver,
                      public content::WebContentsUserData<Ingress> {
 public:
  explicit Ingress(content::WebContents* contents)
      : WebContentsObserver(contents), WebContentsUserData<Ingress>(*contents) {}
  void PrimaryPageChanged(content::Page&) override { intent_.reset(); }
  void DidGetUserInteraction(const blink::WebInputEvent& event) override {
    intent_.reset();
    if (event.GetType() != blink::WebInputEvent::Type::kMouseDown ||
        IsPreviewContents(web_contents())) return;
    const auto& mouse = static_cast<const blink::WebMouseEvent&>(event);
    if (mouse.button != blink::WebPointerProperties::Button::kLeft) return;
    auto* browser = WindowFor(web_contents());
    auto* profile = browser ? browser->GetProfile() : nullptr;
    auto* frame = web_contents()->GetPrimaryMainFrame();
    if (!browser || !frame || !profile->IsRegularProfile() || profile->IsOffTheRecord() ||
        browser->GetTabStripModel()->GetActiveWebContents() != web_contents() ||
        !CanOpenQuick(browser)) return;
    // Shift is Peek and Option-Shift a Ghost; Option alone stays macOS's
    // "download linked file", Command opens tabs, and Control-click is the
    // context menu.
    const int modifiers = event.GetModifiers() & blink::WebInputEvent::kKeyModifiers;
    constexpr int kShift = blink::WebInputEvent::kShiftKey, kOption = blink::WebInputEvent::kAltKey;
    auto* prefs = profile->GetPrefs();
    // Inside a Ghost tab, never open a signed-in Peek; only Option-Shift
    // opens a fresh Ghost tab.
    const bool in_ghost = aux::ghost::IsGhost(web_contents());
    const bool ghost = experiments::IsOn(profile, experiments::Experiment::kGhostTabs);
    const auto peek = ClickPeekFor(
        modifiers & kShift, modifiers & kOption,
        modifiers & ~(kShift | kOption),
        in_ghost
            ? PeekSettings{.ghost = ghost}
            : PeekSettings{
                  .shift_click = Setting(prefs, kPeekShiftClickPref),
                  .other_sites = Setting(prefs, kPeekOtherSitesPref),
                  .every_link = Setting(prefs, kPeekOrdinaryLinksPref),
                  .ghost = ghost});
    if (peek == ClickPeek::kNone) return;
    intent_.emplace(Intent{frame->GetWeakDocumentPtr(), browser->GetWeakPtr(), profile->GetWeakPtr(),
      peer::CaptureActualChromiumBrowserRoots(), GetProfileCookieBindingEpoch(profile),
      peer::InspectNativeBrowserShutdown().admitted_generation,
      peek == ClickPeek::kGhost ? Trigger::kGhostClick
          : peek == ClickPeek::kShiftClick ? Trigger::kModifierClick
          : peek == ClickPeek::kEveryLink ? Trigger::kOptInLinkClick : Trigger::kOtherSiteLink,
      std::nullopt});
    expires_ = base::TimeTicks::Now() + base::Seconds(1);
  }
  void ConfirmLink(content::RenderFrameHost* frame, const GURL& actual_href) {
    // Called only after the existing native input router consumed its one-use
    // nonce and checked the exact document/href receipt against its frame.
    if (intent_ && base::TimeTicks::Now() <= expires_ && Valid(*intent_) &&
        frame == intent_->document.AsRenderFrameHostIfValid())
      intent_->actual_href = actual_href;
  }
  bool Consume(content::RenderFrameHost* frame, const GURL& url, Route route) {
    if (!intent_) return false;
    auto intent = std::move(*intent_); intent_.reset();
    // Only Shift takes a download; a link to another site is Peek's only when
    // it would have opened a new tab or window, never in place.
    if ((route == Route::kDownload && intent.trigger != Trigger::kModifierClick) ||
        (intent.trigger == Trigger::kOtherSiteLink &&
         (route != Route::kNewContents || !OtherSite(web_contents()->GetLastCommittedURL(), url))) ||
        base::TimeTicks::Now() > expires_ || !Valid(intent) ||
        frame != intent.document.AsRenderFrameHostIfValid() ||
        !intent.actual_href || *intent.actual_href != url ||
        !url.SchemeIsHTTPOrHTTPS() || url.has_username() || url.has_password()) return false;
    // Preserve anchors within this document and ordinary explicit modified
    // navigation (Cmd-click/middle-click) which never set an intent above.
    if (url.EqualsIgnoringRef(web_contents()->GetLastCommittedURL())) return false;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
        base::BindOnce(&OpenIntent, std::move(intent), url));
    return true;
  }
  // A new tab or window from the press's own link. One whose page would keep
  // its opener goes to Peek only by Shift or Option-Shift, which asked for it;
  // a Ghost's page never keeps it, being in another clean room.
  bool ConsumePopup(content::RenderFrameHost* frame, const GURL& url, bool opener_suppressed) {
    if (!opener_suppressed && intent_ && intent_->trigger != Trigger::kModifierClick &&
        intent_->trigger != Trigger::kGhostClick) return false;
    return Consume(frame, url, Route::kNewContents);
  }
 private:
  friend class content::WebContentsUserData<Ingress>;
  std::optional<Intent> intent_;
  base::TimeTicks expires_;
  WEB_CONTENTS_USER_DATA_KEY_DECL();
};
WEB_CONTENTS_USER_DATA_KEY_IMPL(Ingress);
}  // namespace
void AttachIngress(content::WebContents* contents) { Ingress::CreateForWebContents(contents); }
void TrustedMouseDownLink(content::RenderFrameHost* frame, const GURL& actual_href) {
  auto* contents = frame ? content::WebContents::FromRenderFrameHost(frame) : nullptr;
  if (auto* ingress = contents ? Ingress::FromWebContents(contents) : nullptr)
    ingress->ConfirmLink(frame, actual_href);
}
bool MaybePeekNavigation(content::NavigationHandle* handle) {
  if (!handle || !handle->IsInPrimaryMainFrame() || !handle->IsRendererInitiated() ||
      !handle->HasUserGesture() || handle->IsPost() ||
      !ui::PageTransitionCoreTypeIs(handle->GetPageTransition(), ui::PAGE_TRANSITION_LINK) ||
      !handle->GetInitiatorFrameToken()) return false;
  auto* source = handle->GetWebContents();
  auto* ingress = Ingress::FromWebContents(source);
  auto* frame = content::RenderFrameHost::FromFrameToken(
      {handle->GetInitiatorProcessId(), *handle->GetInitiatorFrameToken()});
  return ingress && ingress->Consume(frame, handle->GetURL(), Route::kSameTab);
}
bool MaybePeekOpenURL(content::WebContents* source, const content::OpenURLParams& params) {
  if (!source || !params.is_renderer_initiated || !params.user_gesture || params.post_data ||
      params.started_from_context_menu || !params.initiator_frame_token ||
      !ui::PageTransitionCoreTypeIs(params.transition, ui::PAGE_TRANSITION_LINK) ||
      (params.disposition != WindowOpenDisposition::kCurrentTab &&
       params.disposition != WindowOpenDisposition::kNewForegroundTab &&
       params.disposition != WindowOpenDisposition::kNewWindow)) return false;
  auto* ingress = Ingress::FromWebContents(source);
  auto* frame = content::RenderFrameHost::FromFrameToken(
      {params.initiator_process_id, *params.initiator_frame_token});
  return ingress && ingress->Consume(frame, params.url,
      params.disposition == WindowOpenDisposition::kCurrentTab ? Route::kSameTab : Route::kNewContents);
}
bool MaybePeekPopup(content::RenderFrameHost* opener, const GURL& url,
                    WindowOpenDisposition disposition, bool user_gesture, bool opener_suppressed) {
  // A link that opens a tab or window: never a sized popup (a sign-in or
  // payment flow), and never one whose page keeps a hold on it, unless the
  // press itself asked for Peek.
  auto* source = opener ? content::WebContents::FromRenderFrameHost(opener) : nullptr;
  auto* ingress = source && !IsPreviewContents(source) ? Ingress::FromWebContents(source) : nullptr;
  if (!ingress || !user_gesture ||
      (disposition != WindowOpenDisposition::kNewForegroundTab &&
       disposition != WindowOpenDisposition::kNewBackgroundTab &&
       disposition != WindowOpenDisposition::kNewWindow))
    return false;
  return ingress->ConsumePopup(opener, url, opener_suppressed);
}
bool MaybePeekDownload(content::WebContents* source, const GURL& url) {
  auto* ingress = source ? Ingress::FromWebContents(source) : nullptr;
  return ingress && ingress->Consume(source->GetPrimaryMainFrame(), url, Route::kDownload);
}
bool AllowCloseContents(content::WebContents* contents) {
  auto* browser = WindowFor(contents);
  if (!GetKind(browser)) return true;
  std::string reason;
  if (CanClose(browser, &reason)) return true;
  ReportRestriction(contents, reason); return false;
}
}  // namespace aux::preview
