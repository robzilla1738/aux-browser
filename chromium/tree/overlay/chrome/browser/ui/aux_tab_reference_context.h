#ifndef CHROME_BROWSER_UI_AUX_TAB_REFERENCE_CONTEXT_H_
#define CHROME_BROWSER_UI_AUX_TAB_REFERENCE_CONTEXT_H_

#include "base/values.h"
#include "base/functional/callback.h"
#include <optional>
#include <string>
#include <string_view>

class Profile;
namespace content { class WebContents; class DevToolsAgentHost; class NavigationHandle; }

// Caller must restrict access to the installed Aux extension. Neither a profile
// identifier nor a target ID supplied by a renderer establishes authority.
base::DictValue CaptureAuxTabReferences(content::WebContents* sender,
                                        const base::ListValue& references);
base::DictValue ValidateAuxTabReferences(content::WebContents* sender,
                                         const base::ListValue& references);

// Used only by the authenticated installed-Agent bridge. The capability still
// belongs to the original live composer document, not to this service worker.
base::DictValue ValidateAuxTabReferencesForProfile(Profile* profile,
                                                   const base::ListValue& references);
// Used only by the installed Agent's worker after a tab a chat attached moved
// on (the agent's own click, or the owner's click, a redirect, a reload): the
// owner attached the tab, not one document of it. Returns a fresh capability
// for the tab's new document, or refuses unless the capability is live and
// names that same tab.
base::DictValue RebindAuxTabReferenceForProfile(Profile* profile,
                                                const base::DictValue& reference);
// Used only by the installed Agent's worker for attachActiveBrowserTab(): a
// capability for the tab in front of the chat's window (`window_id`, a
// chrome.windows id), else of the owner's most recently used window. The tab
// is the owner's by the owner's focus; no page can name it.
base::DictValue CaptureActiveAuxTabReferenceForProfile(Profile* profile,
                                                       std::optional<int> window_id);
// Used only by the installed Agent's worker when the agent attaches one of the
// owner's open tabs by its target id (attachBrowserTab of a listed tab), once
// the daemon allowed it by the chat's access mode (Full access and Read only
// attach; Auto asks the owner first). Only this profile's own web tab in a
// normal window: never an off-the-record or another profile's tab, a page
// that isn't http(s), or an error page. Kept as the active tab's reference is.
// Once taken, a reference follows its tab onto an error page as well.
base::DictValue CaptureNamedAuxTabReferenceForProfile(Profile* profile,
                                                      const std::string& target_id);
// Called on the UI sequence by the authenticated CDP session before a command
// is dispatched or sent again to a new document: true only while the tab still
// shows the document `capability` names, so a command never acts on another
// document than the one its sender meant. No renderer-controlled profile ID.
base::RepeatingCallback<bool()> GetAuxTabDocumentGuard(
    content::DevToolsAgentHost* actual_target, std::string_view capability);
// The same session's guard for what it passes back between commands (events,
// and the answer of a command that moved the tab, such as Page.navigate):
// true while the holder still holds the tab, wherever it navigated, until the
// reference is dropped, the tab leaves the profile's web tabs, or it shows a
// security interstitial. Rebinding keeps it; it follows the tab, not one
// capability.
base::RepeatingCallback<bool()> GetAuxTabSessionGuard(
    content::DevToolsAgentHost* actual_target, std::string_view capability);
// Whether a session holding a tab reference may follow its tab into the
// document `navigation` is about to commit: not into a security interstitial,
// which is the person's to decide on. Asked before the document commits, while
// the interstitial is still pending for the navigation.
bool AuxSessionMayFollowNavigation(content::NavigationHandle* navigation);

#endif
