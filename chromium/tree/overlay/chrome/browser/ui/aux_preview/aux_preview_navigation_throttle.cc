// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_preview/aux_preview_navigation_throttle.h"
#include <memory>
#include "chrome/browser/aux/site_engine.h"  // nogncheck

#include "chrome/browser/ui/aux_preview/aux_workspace_browser.h"
#include "chrome/browser/ui/aux_preview/aux_preview_ingress.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_throttle_registry.h"
#include "content/public/browser/web_contents.h"
namespace aux::preview {
void NavigationThrottle::MaybeCreateAndAdd(content::NavigationThrottleRegistry& registry) {
  registry.AddThrottle(std::make_unique<NavigationThrottle>(registry));
}
NavigationThrottle::NavigationThrottle(content::NavigationThrottleRegistry& registry)
    : content::NavigationThrottle(registry) {}
NavigationThrottle::ThrottleCheckResult NavigationThrottle::Check() {
  auto* handle = navigation_handle();
  if (IsWorkspaceBrowserGuest(handle->GetWebContents()) &&
      handle->IsInPrimaryMainFrame() &&
      !IsWorkspaceBrowserNavigationAllowed(handle->GetURL(),
                                           handle->IsRendererInitiated())) {
    return CANCEL_AND_IGNORE;
  }
  if (!IsPreviewContents(handle->GetWebContents())) return PROCEED;
  if (!CurrentOwner(handle->GetWebContents())) return CANCEL_AND_IGNORE;
  // Everything else is a tab's: forms post, other apps open and downloads
  // land through Chromium's own paths, as from any tab.
  return PROCEED;
}
NavigationThrottle::ThrottleCheckResult NavigationThrottle::WillStartRequest() {
  if (!IsWorkspaceBrowserGuest(navigation_handle()->GetWebContents()) &&
      !IsPreviewContents(navigation_handle()->GetWebContents()) &&
      MaybePeekNavigation(navigation_handle())) return CANCEL_AND_IGNORE;
  if (auto check = Check(); check.action() != PROCEED)
    return check;
  if (aux::site_engine::Route(navigation_handle()))
    return CANCEL_AND_IGNORE;
  return PROCEED;
}
NavigationThrottle::ThrottleCheckResult NavigationThrottle::WillRedirectRequest() { return Check(); }
NavigationThrottle::ThrottleCheckResult NavigationThrottle::WillProcessResponse() {
  if (!IsPreviewContents(navigation_handle()->GetWebContents())) {
    aux::site_engine::ObserveStreamingResponse(navigation_handle());
    return PROCEED;
  }
  if (!CurrentOwner(navigation_handle()->GetWebContents())) return CANCEL_AND_IGNORE;
  return PROCEED;
}
NavigationThrottle::ThrottleCheckResult NavigationThrottle::WillCommitWithoutUrlLoader() {
  if (auto check = Check(); check.action() != PROCEED)
    return check;
  aux::site_engine::Route(navigation_handle());
  return PROCEED;
}
const char* NavigationThrottle::GetNameForLogging() { return "AuxPeekNavigationThrottle"; }
}  // namespace aux::preview
