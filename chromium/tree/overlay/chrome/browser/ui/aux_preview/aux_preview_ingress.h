// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_PREVIEW_AUX_PREVIEW_INGRESS_H_
#define CHROME_BROWSER_UI_AUX_PREVIEW_AUX_PREVIEW_INGRESS_H_
#include "ui/base/window_open_disposition.h"
namespace content { class WebContents; class NavigationHandle; class RenderFrameHost; struct OpenURLParams; }
class GURL;
namespace aux::preview {
inline constexpr int kPeekLinkCommand = 34140;
// "Open Link in Ghost": the link in a clean room (aux_ghost.h).
inline constexpr int kGhostLinkCommand = 34150;
// "Open Link in Split with Ghost": the link beside this tab in a Ghost pane.
inline constexpr int kGhostSplitLinkCommand = 34175;
void AttachIngress(content::WebContents*);
void TrustedMouseDownLink(content::RenderFrameHost*, const GURL&);
// True consumes a genuine native click and schedules its native preview. Caller
// cancels the old navigation; no fallback navigation after a refused preview.
bool MaybePeekNavigation(content::NavigationHandle*);
bool MaybePeekOpenURL(content::WebContents*, const content::OpenURLParams&);
// A tab or window the pressed link opens (target=_blank and window.open from
// that press). True consumes it: the caller refuses the window, and Peek opens.
bool MaybePeekPopup(content::RenderFrameHost* opener, const GURL& url,
                    WindowOpenDisposition disposition, bool user_gesture, bool opener_suppressed);
// A Shift-pressed link that the page answers with a download opens in Peek.
bool MaybePeekDownload(content::WebContents*, const GURL&);
bool AllowCloseContents(content::WebContents*);
}
#endif
