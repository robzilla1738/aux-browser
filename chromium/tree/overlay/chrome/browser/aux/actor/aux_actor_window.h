// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_AUX_ACTOR_WINDOW_H_
#define CHROME_BROWSER_AUX_ACTOR_AUX_ACTOR_WINDOW_H_

#include <memory>
#include <optional>
#include <string>

#include "base/functional/callback_forward.h"
#include "base/memory/raw_ptr.h"
#include "chrome/browser/aux/actor/space_window_wait.h"

class BrowserWindowInterface;
class GURL;
class Profile;

namespace content {
class WebContents;
}  // namespace content

namespace aux::actor {

// Whether this specific tab window still projects the named Space.
bool WindowShowsSpace(BrowserWindowInterface* window, const std::string& space);

// The window an agent tab for a Space goes in: the most recently active normal
// window whose tab list is ready and shows that Space. A window that shows it
// while its tab list catches up comes back as `catching_up`, for the caller to
// wait for (WaitForSpaceWindow). `requested` is the
// Space createSurface named; without one, `chat_space` (the Space of the
// chat's newest surface), else the active Space of the most recently active
// normal window. Returns nullopt when `requested` isn't in the Space
// directory. Never opens, shows or activates a window and never loads a
// profile.
std::optional<SpaceWindow> FindSpaceWindow(
    const std::optional<std::string>& requested,
    const std::optional<std::string>& chat_space);

// Where a headless surface for a Space goes: the Space's loaded profile.
struct SpaceProfile {
  // Empty when no Space was named and no normal window shows one.
  std::string space_id;
  // Null when the Space's profile isn't loaded: the caller answers
  // needsWindow, and nothing loads it.
  raw_ptr<Profile> profile = nullptr;
};

// The Space and profile for a headless surface, chosen as FindSpaceWindow
// chooses the Space. It needs no window of the Space, only its profile,
// already loaded. Returns nullopt when `requested` isn't in the Space
// directory. Never opens a window and never loads a profile.
std::optional<SpaceProfile> FindSpaceProfile(
    const std::optional<std::string>& requested,
    const std::optional<std::string>& chat_space);

// Adds a background tab to the end of `window`'s Agent Tabs group (creating
// the group collapsed if it's missing; its tabs are muted) without selecting
// it. The tab is runtime-owned (PageIdentity::MarkRuntimeOwned), so the
// Space's tab tree never adopts it as the user's tab and its projection stays
// ready; that lasts when the session releases it, and through restart. `attach` runs on the new contents before it leaves about:blank, so the
// agent marker is in place for its first real navigation. Null on failure.
// Inserts `page` as a background tab in `window`'s Agent Tabs group, made
// first when there's none. Null when the strip didn't take it.
content::WebContents* InsertAgentTab(BrowserWindowInterface* window,
                                     std::unique_ptr<content::WebContents> page);

content::WebContents* CreateAgentTab(
    BrowserWindowInterface* window,
    const GURL& url,
    base::OnceCallback<void(content::WebContents*)> attach);

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_AUX_ACTOR_WINDOW_H_
