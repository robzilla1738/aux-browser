// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_HEADLESS_SURFACE_H_
#define CHROME_BROWSER_AUX_ACTOR_HEADLESS_SURFACE_H_

#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "content/public/browser/web_contents_delegate.h"
#include "ui/gfx/geometry/size.h"

class Profile;

namespace aux::actor {

// The size of a headless page, in DIPs: a common laptop viewport, so layouts
// and coordinate targets match what a user would see in a tab.
inline constexpr gfx::Size kHeadlessSize(1280, 800);

// The delegate of a headless agent page: one in no window and no tab strip,
// never shown and never focused. It replaces the actor's headless manager as
// the page's delegate, so nothing the page asks for can reach the user's
// windows, and a page that closes itself goes through the handler (which
// destroys it through the actor's surface registry).
class HeadlessSurfaceDelegate : public content::WebContentsDelegate {
 public:
  // Runs later, on the same sequence, when a page asks to close.
  using PageClosed =
      base::RepeatingCallback<void(base::WeakPtr<content::WebContents>)>;
  explicit HeadlessSurfaceDelegate(PageClosed page_closed);
  HeadlessSurfaceDelegate(const HeadlessSurfaceDelegate&) = delete;
  HeadlessSurfaceDelegate& operator=(const HeadlessSurfaceDelegate&) = delete;
  ~HeadlessSurfaceDelegate() override;

  // content::WebContentsDelegate:
  content::WebContents* OpenURLFromTab(
      content::WebContents* source,
      const content::OpenURLParams& params,
      base::OnceCallback<void(content::NavigationHandle&)>
          navigation_handle_callback) override;
  bool IsWebContentsCreationOverridden(
      content::RenderFrameHost* opener,
      content::SiteInstance* source_site_instance,
      content::mojom::WindowContainerType window_container_type,
      const GURL& opener_url,
      const std::string& frame_name,
      const GURL& target_url) override;
  void WebContentsCreated(content::WebContents* source_contents,
                          const content::GlobalRenderFrameHostId& opener_id,
                          const std::string& frame_name,
                          const GURL& target_url,
                          content::WebContents* new_contents) override;
  content::WebContents* AddNewContents(
      content::WebContents* source,
      std::unique_ptr<content::WebContents> new_contents,
      const GURL& target_url,
      WindowOpenDisposition disposition,
      const blink::mojom::WindowFeatures& window_features,
      bool user_gesture,
      bool* was_blocked) override;
  void ActivateContents(content::WebContents* contents) override;
  void CloseContents(content::WebContents* source) override;
  content::JavaScriptDialogManager* GetJavaScriptDialogManager(
      content::WebContents* source) override;
  bool CanEnterFullscreenModeForTab(
      content::RenderFrameHost* requesting_frame) override;
  void EnterFullscreenModeForTab(
      content::RenderFrameHost* requesting_frame,
      const blink::mojom::FullscreenOptions& options) override;
  void ExitFullscreenModeForTab(content::WebContents* contents) override;
  bool IsFullscreenForTabOrPending(
      const content::WebContents* contents) override;
  void RunFileChooser(content::RenderFrameHost* render_frame_host,
                      scoped_refptr<content::FileSelectListener> listener,
                      const blink::mojom::FileChooserParams& params) override;
  void RequestPointerLock(content::WebContents* web_contents,
                          bool user_gesture,
                          bool last_unlocked_by_target) override;
  bool IsPointerLockVirtual(content::WebContents* web_contents) override;

 private:
  PageClosed page_closed_;
};

// A new headless page in `profile`, created through the profile's actor
// surface registry: sized to kHeadlessSize, muted, with `delegate`. Null when
// the profile has no actor. The registry owns it until DestroyHeadlessPage.
content::WebContents* CreateHeadlessPage(Profile* profile,
                                         content::WebContentsDelegate* delegate);

// Makes `contents` (a popup a headless agent page opened) a headless page of
// `profile` like CreateHeadlessPage's, with `delegate`. Null, with `contents`
// left in place, when the profile has no actor.
content::WebContents* AdoptHeadlessPage(
    Profile* profile,
    std::unique_ptr<content::WebContents>& contents,
    content::WebContentsDelegate* delegate);

// Destroys a page CreateHeadlessPage made, through the same registry.
void DestroyHeadlessPage(content::WebContents* contents);

// Resizes a headless page to `viewport_size` and gives its window frame
// coherent non-zero screen coordinates and macOS chrome height so
// window.outerWidth/outerHeight/screenX/screenY match a normal window.
void ApplyHeadlessGeometry(content::WebContents* contents,
                           const gfx::Size& viewport_size);

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_HEADLESS_SURFACE_H_
