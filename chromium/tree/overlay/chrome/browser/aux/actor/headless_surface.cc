// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/headless_surface.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/actor/actor_keyed_service.h"
#include "chrome/browser/actor/actor_surface.h"
#include "chrome/browser/actor/actor_surface_handle.h"
#include "chrome/browser/actor/actor_surface_registry.h"
#include "chrome/browser/aux/actor/agent_surface.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/file_select_listener.h"
#include "content/public/browser/navigation_controller.h"
#include "third_party/blink/public/mojom/choosers/file_chooser.mojom.h"
#include "third_party/blink/public/mojom/frame/fullscreen.mojom.h"
#include "third_party/blink/public/mojom/input/pointer_lock_result.mojom.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/window_open_disposition.h"
#include "ui/gfx/geometry/rect.h"

namespace aux::actor {

HeadlessSurfaceDelegate::HeadlessSurfaceDelegate(PageClosed page_closed)
    : page_closed_(std::move(page_closed)) {}

HeadlessSurfaceDelegate::~HeadlessSurfaceDelegate() = default;

content::WebContents* HeadlessSurfaceDelegate::OpenURLFromTab(
    content::WebContents* source,
    const content::OpenURLParams& params,
    base::OnceCallback<void(content::NavigationHandle&)>
        navigation_handle_callback) {
  // A navigation in place stays a navigation of this page (and passes its
  // scope throttle). Anything that would need a new tab or window doesn't
  // happen.
  if (params.disposition != WindowOpenDisposition::kCurrentTab) {
    RefuseNewContents(source);
    return nullptr;
  }
  base::WeakPtr<content::NavigationHandle> navigation =
      source->GetController().LoadURLWithParams(
          content::NavigationController::LoadURLParams(params));
  if (navigation && navigation_handle_callback) {
    std::move(navigation_handle_callback).Run(*navigation);
  }
  return source;
}

bool HeadlessSurfaceDelegate::IsWebContentsCreationOverridden(
    content::RenderFrameHost* opener,
    content::SiteInstance* source_site_instance,
    content::mojom::WindowContainerType window_container_type,
    const GURL& opener_url,
    const std::string& frame_name,
    const GURL& target_url) {
  // window.open with an opener: content creates the popup, and its owner
  // adopts it as another headless page of the chat (AddNewContents). Without
  // an owner, no new contents at all.
  if (!OverridesPopupCreation(opener)) {
    return false;
  }
  RefuseNewContents(content::WebContents::FromRenderFrameHost(opener));
  return true;
}

void HeadlessSurfaceDelegate::WebContentsCreated(
    content::WebContents* source_contents,
    const content::GlobalRenderFrameHostId& opener_id,
    const std::string& frame_name,
    const GURL& target_url,
    content::WebContents* new_contents) {
  PopupCreated(source_contents, new_contents);
}

content::WebContents* HeadlessSurfaceDelegate::AddNewContents(
    content::WebContents* source,
    std::unique_ptr<content::WebContents> new_contents,
    const GURL& target_url,
    WindowOpenDisposition disposition,
    const blink::mojom::WindowFeatures& window_features,
    bool user_gesture,
    bool* was_blocked) {
  std::optional<content::WebContents*> taken =
      TakeNewContents(source, new_contents, target_url);
  if (taken && *taken) {
    return *taken;
  }
  if (was_blocked) {
    *was_blocked = true;
  }
  return nullptr;
}

void HeadlessSurfaceDelegate::ActivateContents(content::WebContents* contents) {
  RefuseActivation(contents);
}

void HeadlessSurfaceDelegate::CloseContents(content::WebContents* source) {
  // Not now: the page is still running the call that asked to close it.
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(page_closed_, source->GetWeakPtr()));
}

content::JavaScriptDialogManager*
HeadlessSurfaceDelegate::GetJavaScriptDialogManager(
    content::WebContents* source) {
  return GetDialogManager(source);
}

bool HeadlessSurfaceDelegate::CanEnterFullscreenModeForTab(
    content::RenderFrameHost* requesting_frame) {
  // Fullscreen inside the page: the element fills the headless viewport.
  return CanEnterFullscreen(
             content::WebContents::FromRenderFrameHost(requesting_frame))
      .value_or(false);
}

void HeadlessSurfaceDelegate::EnterFullscreenModeForTab(
    content::RenderFrameHost* requesting_frame,
    const blink::mojom::FullscreenOptions& options) {
  EnterFullscreen(content::WebContents::FromRenderFrameHost(requesting_frame));
}

void HeadlessSurfaceDelegate::ExitFullscreenModeForTab(
    content::WebContents* contents) {
  ExitFullscreen(contents);
}

bool HeadlessSurfaceDelegate::IsFullscreenForTabOrPending(
    const content::WebContents* contents) {
  return IsFullscreen(contents).value_or(false);
}

void HeadlessSurfaceDelegate::RunFileChooser(
    content::RenderFrameHost* render_frame_host,
    scoped_refptr<content::FileSelectListener> listener,
    const blink::mojom::FileChooserParams& params) {
  // The surface answers it (armed files) or holds it for its owner; a page
  // that is no longer a surface gets no chooser at all.
  if (!aux::actor::RunFileChooser(render_frame_host, listener, params)) {
    listener->FileSelectionCanceled();
  }
}

void HeadlessSurfaceDelegate::RequestPointerLock(
    content::WebContents* web_contents,
    bool user_gesture,
    bool last_unlocked_by_target) {
  // No window shows the page and no cursor is its to capture: the lock is
  // the page's own (IsPointerLockVirtual), and the agent's moves arrive as
  // its movement.
  web_contents->GotResponseToPointerLockRequest(
      blink::mojom::PointerLockResult::kSuccess);
}

bool HeadlessSurfaceDelegate::IsPointerLockVirtual(
    content::WebContents* web_contents) {
  return true;
}

void ApplyHeadlessGeometry(content::WebContents* contents,
                           const gfx::Size& viewport_size) {
  if (!contents || viewport_size.IsEmpty()) {
    return;
  }
  contents->Resize(gfx::Rect(viewport_size));
  if (content::RenderWidgetHostView* view =
          contents->GetRenderWidgetHostView()) {
    // Non-zero screen origin below the macOS menu bar and realistic browser
    // chrome height (+88 DIPs) while keeping viewport bounds exact.
    constexpr int kHeadlessWindowOriginX = 80;
    constexpr int kHeadlessWindowOriginY = 56;
    constexpr int kHeadlessChromeHeight = 88;
    view->SetWindowFrameInScreen(
        gfx::Rect(kHeadlessWindowOriginX, kHeadlessWindowOriginY,
                  viewport_size.width(),
                  viewport_size.height() + kHeadlessChromeHeight));
  }
}

content::WebContents* CreateHeadlessPage(
    Profile* profile,
    content::WebContentsDelegate* delegate) {
  ::actor::ActorKeyedService* actor = ::actor::ActorKeyedService::Get(profile);
  if (!actor) {
    return nullptr;
  }
  ::actor::ActorSurface* surface =
      actor->GetSurfaceRegistry().CreateAuxHeadlessWebContents();
  if (!surface) {
    return nullptr;
  }
  content::WebContents* contents = surface->GetWebContents();
  contents->SetDelegate(delegate);
  contents->SetAudioMuted(true);
  ApplyHeadlessGeometry(contents, kHeadlessSize);
  return contents;
}

content::WebContents* AdoptHeadlessPage(
    Profile* profile,
    std::unique_ptr<content::WebContents>& contents,
    content::WebContentsDelegate* delegate) {
  ::actor::ActorKeyedService* actor = ::actor::ActorKeyedService::Get(profile);
  if (!actor || !contents ||
      contents->GetBrowserContext() != static_cast<content::BrowserContext*>(profile)) {
    return nullptr;
  }
  ::actor::ActorSurface* surface =
      actor->GetSurfaceRegistry().AdoptHeadlessWebContents(std::move(contents));
  content::WebContents* page = surface->GetWebContents();
  page->SetDelegate(delegate);
  page->SetAudioMuted(true);
  ApplyHeadlessGeometry(page, kHeadlessSize);
  return page;
}

void DestroyHeadlessPage(content::WebContents* contents) {
  ::actor::ActorKeyedService* actor =
      ::actor::ActorKeyedService::Get(contents->GetBrowserContext());
  const ::actor::ActorSurfaceHandle handle =
      ::actor::ActorSurfaceHandle::From(contents);
  if (!actor) {
    return;
  }
  const ::actor::ActorSurface* surface =
      actor->GetSurfaceRegistry().Get(handle);
  if (!surface || surface->IsTab()) {
    return;
  }
  // Nothing in the teardown calls back into a delegate that's going away.
  contents->SetDelegate(nullptr);
  actor->DestroyHeadlessActorSurface(handle);
}

}  // namespace aux::actor
