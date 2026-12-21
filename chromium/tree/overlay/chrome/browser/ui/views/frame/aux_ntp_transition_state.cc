// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_ntp_transition_state.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <optional>
#include <utility>

#include "base/functional/bind.h"
#include "base/task/bind_post_task.h"
#include "base/time/time.h"
#include "base/values.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/aux/ntp_prerender_service.h"
#include "chrome/browser/extensions/extension_url_overrides.h"
#include "chrome/browser/extensions/side_panel_helper.h"
#include "chrome/browser/search/search.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/views/frame/aux_page_tint.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/common/chrome_isolated_world_ids.h"
#include "components/viz/common/surfaces/surface_id.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "extensions/common/extension.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/models/image_model.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/layer_surface.h"
#include "ui/compositor/layer_tree_owner.h"
#include "ui/gfx/geometry/point_conversions.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/native/native_view_host.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"

namespace {

constexpr base::TimeDelta kTransitionTimeout = base::Seconds(2);
constexpr base::TimeDelta kProbeRetryInterval = base::Milliseconds(50);
constexpr base::TimeDelta kProfileCaptureTimeout = base::Milliseconds(50);

// Checks whether the Agent page has painted its body background or entered
// a transparent window-surface mode (glass, Aura or New Tab grain).
constexpr char16_t kBackgroundReadyScript[] =
    u"(() => {"
    u"  const body = document.body;"
    u"  if (!body) return false;"
    u"  const root = document.documentElement;"
    u"  if (root && (root.hasAttribute('data-aux-glass') ||"
    u"               root.hasAttribute('data-aux-aura') ||"
    u"               root.hasAttribute('data-aux-ntp-grain'))) {"
    u"    return true;"
    u"  }"
    u"  const bg = getComputedStyle(body).backgroundColor;"
    u"  if (typeof bg !== 'string') return false;"
    u"  const s = bg.trim().toLowerCase();"
    u"  if (!s || s === 'transparent' || s === 'rgba(0, 0, 0, 0)') return false;"
    u"  const parseAlpha = (raw) => {"
    u"    if (!raw) return 1;"
    u"    const t = raw.trim();"
    u"    const n = Number.parseFloat(t);"
    u"    if (!Number.isFinite(n)) return 1;"
    u"    return t.endsWith('%') ? n / 100 : n;"
    u"  };"
    u"  const m1 = s.match(/^rgba\\([^,]+,[^,]+,[^,]+,\\s*([^)]+)\\)$/);"
    u"  const m2 = s.match(/^(?:rgb|rgba|color)\\([^/]+\\/\\s*([^)]+)\\)$/);"
    u"  return parseAlpha((m1 && m1[1]) || (m2 && m2[1])) >= 0.5;"
    u"})()";

// The addresses a New Tab is known by before the Agent override resolves.
bool IsNewTabAlias(const GURL& url) {
  return (url.SchemeIs("chrome") &&
          (url.host() == "newtab" || url.host() == "new-tab-page")) ||
         (url.SchemeIs("chrome-search") &&
          (url.host() == "local-ntp" || url.host() == "remote-ntp")) ||
         search::IsNTPURL(url);
}

// A New Tab alias that this profile currently points at the Agent's page.
bool IsAgentOverride(const GURL& url, content::WebContents* contents) {
  if (!IsNewTabAlias(url)) {
    return false;
  }
  const extensions::Extension* extension =
      ExtensionUrlOverrides::GetExtensionControllingURL(
          url, contents->GetBrowserContext());
  return extension && extension->id() == aux::kAgentExtensionId;
}

bool IsSidePanel(content::WebContents* contents) {
  return contents && extensions::SidePanelHelper::FromWebContents(contents);
}

// Warmed New Tabs can be adopted at newtab.html instead of the alias.
bool IsNewTabDocument(const GURL& url) {
  return aux::IsAgentExtensionUrl(url) && url.path() == "/newtab.html";
}

bool IsAgentAppPage(const GURL& url) {
  return aux::IsAgentExtensionUrl(url) &&
         (url.path() == "/aux-app.html" || url.path() == "/aux-settings.html");
}

// The tab shows the Agent's New Tab: its visible address when that is a New
// Tab alias, else the committed one, resolved through the override.
bool CurrentEntryIsAgentNewTab(content::WebContents* contents) {
  if (!contents || IsSidePanel(contents)) {
    return false;
  }
  const GURL& visible = contents->GetVisibleURL();
  const GURL& url =
      IsNewTabAlias(visible) ? visible : contents->GetLastCommittedURL();
  return IsAgentOverride(url, contents);
}

// Clones `source` and its children, noting whether any embeds a live page
// surface.
std::unique_ptr<ui::Layer> CloneWithSurface(ui::Layer* source,
                                            bool& has_surface) {
  if (!source) {
    return nullptr;
  }
  std::unique_ptr<ui::Layer> clone = source->Clone();
  if (const auto* surface = source->AsSurface()) {
    const viz::SurfaceId* primary = surface->GetSurfaceId();
    const viz::SurfaceId* fallback = surface->GetOldestAcceptableFallback();
    has_surface |=
        (primary && primary->is_valid()) || (fallback && fallback->is_valid());
  }
  for (ui::Layer* child : source->children()) {
    if (std::unique_ptr<ui::Layer> child_clone =
            CloneWithSurface(child, has_surface)) {
      clone->Add(child_clone.release());
    }
  }
  return clone;
}

}  // namespace

AuxNtpTransitionState::AuxNtpTransitionState(
    views::View* container,
    views::NativeViewHost* host,
    base::RepeatingClosure on_background_change)
    : owner_(container),
      holder_(host),
      update_background_(std::move(on_background_change)) {}

AuxNtpTransitionState::~AuxNtpTransitionState() {
  ClearProfileSwitchOverlay();
  RestoreOpacity();
}

void AuxNtpTransitionState::Prepare(content::WebContents* next) {
  if (!aux::IsNtpPrerenderFeatureEnabled() || !web_contents() || !next ||
      next == web_contents() ||
      next->GetBrowserContext() != web_contents()->GetBrowserContext() ||
      next->CompletedFirstVisuallyNonEmptyPaint() || profile_overlay_ ||
      !CurrentEntryIsAgentNewTab(web_contents()) ||
      !CurrentEntryIsAgentNewTab(next) || !owner_->GetWidget() ||
      !owner_->layer() || !holder_->layer()) {
    ClearTransition();
    return;
  }
  // A New Tab replaced again before adoption keeps the picture it held.
  if (transition_ && transition_target_.get() == web_contents()) {
    transition_target_ = next->GetWeakPtr();
    return;
  }
  ClearTransition();
  content::RenderWidgetHostView* old_view =
      web_contents()->GetRenderWidgetHostView();
  if (!old_view || !old_view->IsSurfaceAvailableForCopy()) {
    return;
  }
  bool has_surface = false;
  std::unique_ptr<ui::Layer> root =
      CloneWithSurface(holder_->layer(), has_surface);
  if (!root || !has_surface) {
    return;
  }
  gfx::PointF origin;
  ui::Layer::ConvertPointToLayer(holder_->layer(), owner_->layer(),
                                 /*use_target_transform=*/true, &origin);
  root->SetBounds(
      gfx::Rect(gfx::ToFlooredPoint(origin), root->bounds().size()));
  if (!root->AsSolidColor()) {
    root->SetFillsBoundsOpaquely(true);
  }
  root->SetOpacity(1.0f);
  root->SetName("AuxNtpTransition");
  transition_ = std::make_unique<ui::LayerTreeOwner>(std::move(root));
  owner_->layer()->Add(transition_->root());
  transition_target_ = next->GetWeakPtr();
  transition_timeout_.Start(
      FROM_HERE, kTransitionTimeout,
      base::BindOnce(&AuxNtpTransitionState::TransitionExpired,
                     weak_.GetWeakPtr()));
}

void AuxNtpTransitionState::Adopt(content::WebContents* active) {
  // Keep every document that is still alive: switching back to a New Tab that
  // already painted shows it at once, since it will not paint again.
  std::erase_if(ready_, [](const auto& entry) {
    return !entry.second.AsRenderFrameHostIfValid();
  });
  weak_.InvalidateWeakPtrs();
  CancelRetry();
  pending_.clear();
  RestoreOpacity();
  Observe(active);
  // The old page is detached before the new one arrives; keep the held
  // picture across that gap only for the page it was prepared for.
  if (active && transition_ && transition_target_.get() != active) {
    ClearTransition();
  }
  // Rebind the held picture's timeout to this page, keeping its deadline.
  if (transition_) {
    const base::TimeDelta remaining =
        transition_timeout_.desired_run_time() - base::TimeTicks::Now();
    transition_timeout_.Start(
        FROM_HERE, remaining.is_negative() ? base::TimeDelta() : remaining,
        base::BindOnce(&AuxNtpTransitionState::TransitionExpired,
                       weak_.GetWeakPtr()));
  }
  ScheduleProbe();
}

void AuxNtpTransitionState::BoundsChanged(const gfx::Rect& old_bounds) {
  if (old_bounds.size() != owner_->size()) {
    ClearTransition();
    RefreshBackground();
  }
  if (profile_overlay_) {
    profile_overlay_->SetBoundsRect(gfx::Rect(owner_->size()));
    profile_overlay_->SetImageSize(owner_->size());
  }
}

bool AuxNtpTransitionState::LeavesGroundClear() const {
  views::Widget* widget = owner_->GetWidget();
  BrowserView* browser_view =
      widget ? BrowserView::GetBrowserViewForNativeWindow(
                   widget->GetNativeWindow())
             : nullptr;
  content::WebContents* contents = web_contents();
  if (!browser_view || !contents || IsSidePanel(contents)) {
    return false;
  }
  const auto& visible = contents->GetVisibleURL();
  const auto& committed = contents->GetLastCommittedURL();
  const bool new_tab = CurrentEntryIsAgentNewTab(contents) ||
                       IsNewTabDocument(visible) || IsNewTabDocument(committed);
  if (!new_tab && !IsAgentAppPage(visible) && !IsAgentAppPage(committed)) {
    return false;
  }
  const auto backdrop = aux::GetWindowBackdrop(*browser_view);
  return backdrop == aux::WindowBackdrop::kAura ||
         (new_tab && backdrop == aux::WindowBackdrop::kGrain);
}

bool AuxNtpTransitionState::UpdateAndShouldUseTransparentBackground() {
  content::WebContents* active = web_contents();
  if (!active) {
    RestoreOpacity();
    return false;
  }
  const bool is_target = IsTarget(active);
  const bool use_window_ground =
      is_target &&
      (aux_theme::GlassWindow(owner_->GetWidget()) || LeavesGroundClear());
  // The renderer's opaque backing can outlive the old document; keep the
  // window surface visible while a new document paints its clear base.
  if (content::RenderWidgetHostView* view =
          active->GetRenderWidgetHostView()) {
    view->SetBackgroundColorOverride(
        use_window_ground ? std::make_optional(SK_ColorTRANSPARENT)
                          : std::nullopt);
  }
  if (!is_target) {
    active->SetPageBaseBackgroundColor(std::nullopt);
    ClearTransition();
    RestoreOpacity();
    return false;
  }
  active->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
  const bool ready = IsReady();
  if (transition_ && ready) {
    ClearTransition();
  }
  if (transition_ || !ready) {
    hidden_opacity_.Hide(holder_->layer());
  } else {
    RestoreOpacity();
  }
  ScheduleProbe();
  return use_window_ground || (ready && !transition_);
}

void AuxNtpTransitionState::CaptureProfileSwitchOverlay() {
  ClearTransition();
  RefreshBackground();
  ClearProfileSwitchOverlay();
  content::WebContents* active = web_contents();
  if (!owner_->GetVisible() || owner_->size().IsEmpty() || !active) {
    return;
  }
  content::RenderWidgetHostView* view = active->GetRenderWidgetHostView();
  if (!view || !view->IsSurfaceAvailableForCopy()) {
    return;
  }
  const gfx::Size size = owner_->size();
  const uint64_t generation = ++profile_capture_generation_;
  view->CopyFromSurface(
      gfx::Rect(), size, kProfileCaptureTimeout,
      base::BindPostTaskToCurrentDefault(base::BindOnce(
          [](base::WeakPtr<AuxNtpTransitionState> self, uint64_t generation,
             base::WeakPtr<content::WebContents> source, gfx::Size capture_size,
             const content::CopyFromSurfaceResult& result) {
            if (!self || !result.has_value() || result->bitmap.drawsNothing() ||
                !result->bitmap.getPixels() ||
                result->bitmap.width() != capture_size.width() ||
                result->bitmap.height() != capture_size.height()) {
              return;
            }
            self->ApplyProfileSwitchSnapshot(
                generation, std::move(source), capture_size,
                gfx::ImageSkia::CreateFrom1xBitmap(result->bitmap));
          },
          capture_weak_.GetWeakPtr(), generation, active->GetWeakPtr(),
          size)));
}

bool AuxNtpTransitionState::BeginProfileSwitchCrossfade() {
  if (!profile_overlay_ || !profile_overlay_->layer() ||
      profile_overlay_->size() != owner_->size()) {
    ClearProfileSwitchOverlay();
    return false;
  }
  profile_crossfade_ = true;
  profile_overlay_->layer()->SetOpacity(1.f);
  return true;
}

void AuxNtpTransitionState::SetProfileSwitchOpacity(float alpha) {
  const float clamped = std::fmin(std::fmax(alpha, 0.f), 1.f);
  hidden_opacity_.SetTargetOpacity(holder_->layer(), clamped);
  if (profile_crossfade_ && profile_overlay_ && profile_overlay_->layer()) {
    profile_overlay_->layer()->SetOpacity(1.f - clamped);
  }
}

void AuxNtpTransitionState::ClearProfileSwitchOverlay() {
  ++profile_capture_generation_;
  profile_crossfade_ = false;
  SetProfileSwitchOpacity(1.f);
  if (views::ImageView* overlay = std::exchange(profile_overlay_, nullptr)) {
    owner_->RemoveChildViewT(overlay);
  }
}

void AuxNtpTransitionState::DOMContentLoaded(content::RenderFrameHost* host) {
  ScheduleProbe();
}

void AuxNtpTransitionState::DidFirstVisuallyNonEmptyPaint() {
  CancelRetry();
  ScheduleProbe();
}

void AuxNtpTransitionState::RenderFrameHostChanged(
    content::RenderFrameHost* previous,
    content::RenderFrameHost* current) {
  RefreshBackground();
}

void AuxNtpTransitionState::RenderFrameDeleted(content::RenderFrameHost* host) {
  const auto id = host->GetGlobalId();
  if (retry_frame_id_ == id) {
    CancelRetry();
  }
  ready_.erase(id);
  pending_.erase(id);
}

void AuxNtpTransitionState::DidFinishNavigation(
    content::NavigationHandle* handle) {
  if (IsSidePanel(web_contents())) {
    return;
  }
  if (!handle->HasCommitted() || !handle->IsInPrimaryMainFrame()) {
    return;
  }
  // Readiness belongs to a document, so a painted page restored from
  // history shows at once; a new document probes again.
  if (!handle->IsSameDocument()) {
    CancelRetry();
    pending_.clear();
  }
  RefreshBackground();
}

void AuxNtpTransitionState::WebContentsDestroyed() {
  weak_.InvalidateWeakPtrs();
  CancelRetry();
  pending_.clear();
  ClearTransition();
  RestoreOpacity();
  Observe(nullptr);
}

bool AuxNtpTransitionState::IsReady() const {
  content::WebContents* active = web_contents();
  if (!active || !IsTarget(active)) {
    return false;
  }
  content::RenderFrameHost* frame = active->GetPrimaryMainFrame();
  if (!frame) {
    return false;
  }
  // A warmed New Tab has already painted, unless a held picture still waits
  // for its first frame.
  if (!transition_ && aux::IsNtpPrerenderBackgroundReady(active)) {
    return true;
  }
  const auto it = ready_.find(frame->GetGlobalId());
  return it != ready_.end() && it->second.AsRenderFrameHostIfValid() == frame;
}

bool AuxNtpTransitionState::IsCurrent(content::WeakDocumentPtr document) const {
  content::WebContents* active = web_contents();
  content::RenderFrameHost* frame = document.AsRenderFrameHostIfValid();
  return frame && active && IsTarget(active) &&
         content::WebContents::FromRenderFrameHost(frame) == active &&
         active->GetPrimaryMainFrame() == frame;
}

bool AuxNtpTransitionState::IsTarget(content::WebContents* candidate) const {
  if (!candidate || IsSidePanel(candidate)) {
    return false;
  }
  // While a warmed New Tab is adopted its renderer exists but nothing has
  // committed yet; keep its clear base through the handoff.
  if (candidate->GetLastCommittedURL().is_empty() &&
      aux::IsNtpPrerenderBackgroundReady(candidate)) {
    return true;
  }
  content::NavigationController& controller = candidate->GetController();
  content::NavigationEntry* pending = controller.GetPendingEntry();
  content::NavigationEntry* visible = controller.GetVisibleEntry();
  content::NavigationEntry* committed = controller.GetLastCommittedEntry();
  for (content::NavigationEntry* entry : {pending, visible, committed}) {
    if (entry && aux::IsAgentExtensionUrl(entry->GetVirtualURL())) {
      return true;
    }
  }
  content::RenderFrameHost* primary = candidate->GetPrimaryMainFrame();
  if (primary && aux::IsAgentExtensionUrl(primary->GetLastCommittedURL())) {
    return true;
  }
  return (pending && IsAgentOverride(pending->GetVirtualURL(), candidate)) ||
         (visible && IsAgentOverride(visible->GetVirtualURL(), candidate));
}

void AuxNtpTransitionState::ScheduleProbe() {
  content::WebContents* active = web_contents();
  if (!active || !IsTarget(active) || IsReady()) {
    return;
  }
  content::RenderFrameHost* frame = active->GetPrimaryMainFrame();
  if (!frame || !frame->IsRenderFrameLive() || !frame->IsDOMContentLoaded() ||
      !frame->IsInLifecycleState(
          content::RenderFrameHost::LifecycleState::kActive) ||
      !pending_.insert(frame->GetGlobalId()).second) {
    return;
  }
  frame->ExecuteJavaScriptInIsolatedWorld(
      kBackgroundReadyScript,
      base::BindOnce(&AuxNtpTransitionState::ProbeResult, weak_.GetWeakPtr(),
                     frame->GetWeakDocumentPtr()),
      ISOLATED_WORLD_ID_CHROME_INTERNAL);
}

void AuxNtpTransitionState::ProbeResult(content::WeakDocumentPtr document,
                                        base::Value response) {
  if (!IsCurrent(document)) {
    return;
  }
  content::RenderFrameHost* frame = document.AsRenderFrameHostIfValid();
  pending_.erase(frame->GetGlobalId());
  // The body must be ready and the page must have painted.
  if (!response.is_bool() || !response.GetBool() ||
      !web_contents()->CompletedFirstVisuallyNonEmptyPaint()) {
    Retry(std::move(document));
    return;
  }
  if (!transition_) {
    MarkReady(std::move(document));
    return;
  }
  // With a held picture showing, wait for the frame to reach the screen.
  pending_.insert(frame->GetGlobalId());
  frame->InsertVisualStateCallback(
      base::BindOnce(&AuxNtpTransitionState::VisualResult, weak_.GetWeakPtr(),
                     std::move(document)));
}

void AuxNtpTransitionState::VisualResult(content::WeakDocumentPtr document,
                                         bool painted) {
  if (!IsCurrent(document)) {
    return;
  }
  pending_.erase(document.AsRenderFrameHostIfValid()->GetGlobalId());
  if (painted) {
    MarkReady(std::move(document));
  } else {
    Retry(std::move(document));
  }
}

void AuxNtpTransitionState::Retry(content::WeakDocumentPtr document) {
  if (!IsCurrent(document)) {
    return;
  }
  const auto id = document.AsRenderFrameHostIfValid()->GetGlobalId();
  // The frame stays pending while it waits, so nothing else probes it.
  if (!pending_.insert(id).second) {
    return;
  }
  retry_frame_id_ = id;
  retry_timer_.Start(
      FROM_HERE, kProbeRetryInterval,
      base::BindOnce(
          [](base::WeakPtr<AuxNtpTransitionState> self,
             content::WeakDocumentPtr document,
             content::GlobalRenderFrameHostId id) {
            if (!self || !self->IsCurrent(document)) {
              return;
            }
            if (self->retry_frame_id_ == id) {
              self->retry_frame_id_.reset();
            }
            if (self->pending_.erase(id)) {
              self->ScheduleProbe();
            }
          },
          weak_.GetWeakPtr(), std::move(document), id));
}

void AuxNtpTransitionState::CancelRetry() {
  retry_timer_.Stop();
  if (retry_frame_id_) {
    pending_.erase(*retry_frame_id_);
    retry_frame_id_.reset();
  }
}

void AuxNtpTransitionState::MarkReady(content::WeakDocumentPtr document) {
  if (!IsCurrent(document)) {
    return;
  }
  const auto id = document.AsRenderFrameHostIfValid()->GetGlobalId();
  ready_.insert_or_assign(id, std::move(document));
  ClearTransition();
  RefreshBackground();
}

void AuxNtpTransitionState::RefreshBackground() {
  if (owner_->GetWidget()) {
    update_background_.Run();
  }
}

void AuxNtpTransitionState::RestoreOpacity() {
  hidden_opacity_.Restore(holder_->layer());
}

void AuxNtpTransitionState::ClearTransition() {
  transition_timeout_.Stop();
  transition_.reset();
  transition_target_.reset();
}

void AuxNtpTransitionState::TransitionExpired() {
  ClearTransition();
  RefreshBackground();
}

void AuxNtpTransitionState::ApplyProfileSwitchSnapshot(
    uint64_t generation,
    base::WeakPtr<content::WebContents> source,
    gfx::Size size,
    gfx::ImageSkia snapshot) {
  if (generation != profile_capture_generation_ || profile_crossfade_ ||
      !source || source.get() != web_contents() || owner_->size() != size ||
      snapshot.size() != size) {
    return;
  }
  auto overlay = std::make_unique<views::ImageView>(
      ui::ImageModel::FromImageSkia(snapshot));
  overlay->SetCanProcessEventsWithinSubtree(false);
  overlay->SetBoundsRect(gfx::Rect(size));
  overlay->SetImageSize(size);
  overlay->SetPaintToLayer(ui::LAYER_TEXTURED);
  overlay->layer()->SetFillsBoundsOpaquely(false);
  overlay->layer()->SetOpacity(0.f);
  profile_overlay_ = owner_->AddChildView(std::move(overlay));
}
