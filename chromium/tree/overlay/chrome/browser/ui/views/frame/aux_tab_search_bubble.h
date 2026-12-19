// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_SEARCH_BUBBLE_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_SEARCH_BUBBLE_H_

#include "base/functional/callback.h"
#include "base/values.h"
class BrowserWindowInterface;
class Profile;
namespace content {
class BrowserContext;
class WebContents;
}
namespace views {
class View;
class Widget;
}

// When the Agent is installed, select its
// persistent native search owner; absent Agent uses the stock search host.
// The search window stays centered on the browser regardless of the anchor.
void ToggleAuxProfileSearch(BrowserWindowInterface* browser, views::View* anchor);
void CloseAuxProfileSearch(BrowserWindowInterface* browser);
// The existing search surface owns all modes. Merely showing it creates no tab.
enum class AuxCommandBarMode { kSearchTabs, kNewTab, kNavigate, kCommands };
bool ShowAuxCommandBar(BrowserWindowInterface* browser, AuxCommandBarMode mode);
// Bind the native Mini window to the originating browser for this opening.
void BindAuxMiniCommandContext(content::WebContents* popup,
                               BrowserWindowInterface* browser);
void ClearAuxMiniCommandContext(content::WebContents* popup);
// Only the actual current search WebContents may use these methods. Context
// tokens expire on hide, navigation, active-view/profile change or replacement.
base::DictValue GetAuxCommandContext(content::WebContents* sender,
                                     const base::DictValue* input_ack = nullptr);
void CommitAuxCommandAsync(content::WebContents* sender, const base::DictValue& request,
                           base::OnceCallback<void(base::DictValue)> reply);
base::DictValue CommitAuxCommand(content::WebContents* sender,
                                const base::DictValue& request);
// Search WebContents user data retains a weak window reference. It does
// not infer another window by profile or fabricate a tab association.
BrowserWindowInterface* GetAuxProfileSearchBrowser(content::WebContents* contents);

// Historical caller API, now opens the SAME real owner without a replacement
// Checking/Unlock page. on_closed runs on actual hide, not synthetic success.
views::Widget* ShowAuxTabSearchBubble(BrowserWindowInterface* browser,
                                     views::View* anchor,
                                     base::OnceClosure on_closed);

namespace aux {
Profile* GetAuxCommandBarWebContentsProfileForTesting(Profile* browser_profile);
bool AuxCommandBarProfileMatchesWebContentsForTesting(
    Profile* browser_profile,
    content::BrowserContext* web_context);
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_SEARCH_BUBBLE_H_
