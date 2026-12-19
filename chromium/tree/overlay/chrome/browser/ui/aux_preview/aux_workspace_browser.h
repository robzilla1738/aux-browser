// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_AUX_PREVIEW_AUX_WORKSPACE_BROWSER_H_
#define CHROME_BROWSER_UI_AUX_PREVIEW_AUX_WORKSPACE_BROWSER_H_

#include "base/values.h"

class GURL;

namespace content {
class RenderFrameHost;
class WebContents;
}  // namespace content

namespace aux {
base::DictValue WorkspaceBrowserCommand(content::RenderFrameHost* frame,
                                        const base::DictValue& request);
bool IsWorkspaceBrowserGuest(content::WebContents* contents);
bool IsWorkspaceBrowserNavigationAllowed(const GURL& url,
                                         bool renderer_initiated);
content::WebContents* FocusedWorkspaceBrowserGuest(content::WebContents* owner);
bool ExecuteWorkspaceBrowserCommand(content::WebContents* owner, int command);
bool OwnsWorkspaceBrowserGuest(content::RenderFrameHost* frame,
                               content::WebContents* contents);
}  // namespace aux
#endif
