// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHAT_NAVIGATION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_CHAT_NAVIGATION_H_
#include <string>
#include "base/values.h"
class BrowserWindowInterface;
class GURL;
class Profile;
namespace content { class WebContents; }
namespace aux {
inline constexpr char kLegacyChatSpacesPref[] = "aux.library.legacy_spaces";
// A window's active Space, or the given tab's own Space even in the
// background. An empty result means the browser cannot yet establish scope.
base::DictValue ChatSpace(BrowserWindowInterface& browser,
                          content::WebContents* tab_contents = nullptr);
// The Space of a page in no browser window (setup): the profile's last main
// window's Space, else its first Space. Empty when none is known yet.
base::DictValue ProfileChatSpace(Profile& profile);
// Profile-owned presentation cache populated only from a real resolved account
// or validated registry binding. Does not change cloud binding preferences or
// grant authorization; account/profile changes invalidate the cached selection.
void RememberResolvedChatAccount(Profile& profile, int account_id);
// Prefer the resolved account before checking the saved preference and index.
int ChatAccountForProfile(Profile& profile);
bool IsNewChatURL(const GURL&, int account_id);
bool IsNewChatDocument(content::WebContents&, Profile&);
bool CanOpenNewChat(BrowserWindowInterface& browser);
// Resolve the profile account through the authenticated daemon.
void OpenAccountRoute(BrowserWindowInterface& browser, std::string suffix);
// An Aux page route outside any account (onboarding, import): main.html#<route>.
void OpenAgentRoute(BrowserWindowInterface& browser, const std::string& route);
// The feedback form (Report Bug), the same page /feedback opens.
void OpenFeedbackForm(BrowserWindowInterface& browser);
void OpenNewChat(BrowserWindowInterface& browser);
// Continue in Aux: the Chats page with the sheet over it, as
// the extension's continueAddress() forms it (`/tasks/?continue=1`).
void OpenContinueInAux(BrowserWindowInterface& browser);
// The Chats page with `token` (`/tasks/?drop=<token>`): it takes a web page's
// dropped session files from the browser by the token, once, and continues
// them (aux_dropped_session_store.h). The address names no file.
void OpenDroppedSessions(BrowserWindowInterface& browser,
                         const std::string& token);
void ShowAllChats(BrowserWindowInterface& browser);
}  // namespace aux
#endif
