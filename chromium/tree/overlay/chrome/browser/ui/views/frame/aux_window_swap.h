// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WINDOW_SWAP_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WINDOW_SWAP_H_

#include <string>
#include <string_view>
#include <vector>

#include "base/functional/callback_forward.h"
#include "base/functional/callback_helpers.h"

class BrowserWindowInterface;
class PrefRegistrySimple;
class PrefService;
class Profile;

namespace aux {
// Finds the window a swap brings in, given the frame's shown window as it is
// when the swap starts: the target's existing window, or one opened for it
// (see PrepareAuxGroupWindow). `found` runs with null on failure.
using AuxSwapResolver = base::OnceCallback<void(
    BrowserWindowInterface& shown, base::OnceCallback<void(BrowserWindowInterface*)> found)>;

// An isolated Space is its own profile, and Chromium keeps a window per
// profile. To the person it is still one window: the target's window takes the
// shown one's frame, layout and place in the stack, and the shown one is put
// away (hidden, not closed), out of the Window and Dock menus and Mission
// Control. It is ordered in behind first and takes over once it has drawn, so
// a swap never shows a blank or stale frame. Full screen carries over.
//
// Each frame runs one swap at a time (WindowSwapMachine): a request for the
// target in flight joins it, a newer target replaces one that doesn't show
// yet, and the latest waits for one that does. `done` gets the window shown
// after this request's swap, or null when it failed or was replaced.
// `target` names the swap's destination (its profile path) for joining.
//
// Closing the shown window closes the ones put away behind it through the
// browser's own close, so their pages' leave prompts still run; a window with
// one comes back in place to show it.
void RequestAuxWindowSwap(BrowserWindowInterface& from, const std::string& target,
                          AuxSwapResolver resolve,
                          base::OnceCallback<void(BrowserWindowInterface*)> done);

// The window layout a person sets (sidebar or tabs across the top, collapsed
// or open, its width, minimal UI, navigation in the sidebar) belongs to the
// one window, not to a profile: `to` takes `from`'s, with no animation.
void MatchAuxWindowLayout(BrowserWindowInterface& from, BrowserWindowInterface& to);

// The same for a profile whose window hasn't opened yet: the prefs its first
// window starts from.
void MatchAuxWindowLayoutPrefs(BrowserWindowInterface& from, Profile& to);

// The window `to`'s next swap opens starts invisible at `from`'s frame,
// without an opening animation, and shows only when it takes over. Dropping the
// result stops waiting for that window.
[[nodiscard]] base::ScopedClosureRunner PrepareAuxGroupWindow(BrowserWindowInterface& from,
                                                              Profile& to);

// Only reuse a window that belongs to this frame. A separate window may
// already be showing the same profile in another tile or on another screen.
BrowserWindowInterface* FindAuxGroupWindow(BrowserWindowInterface& shown, Profile& profile);

// Each frame's shown Space and the Spaces put away behind it are kept in Local
// State as they change (never while quitting, so the record is the one at Quit).
void RegisterWindowSwapLocalStatePrefs(PrefRegistrySimple* registry);

// Session restore brings back every Space window as an ordinary one, at the
// same frame. Called once at process startup, before the last session's
// profiles open: each restored window that was put away goes back behind its
// frame's shown window, unseen. A frame whose shown Space doesn't come back
// shows the first of its windows that does.
void PutAwayRestoredWindows();

// Orders startup profiles so the last-used Space (and any other frame's shown
// Space) restores first synchronously before put-away Spaces restore behind it.
std::vector<Profile*> OrderStartupProfilesForAux(
    const std::vector<Profile*>& profiles,
    Profile* last_used_profile);

// Filters `last_active_profiles` at startup so idle put-away isolated Spaces
// stay unloaded until revealed, while keeping `last_used_profile`, "Default",
// every frame's shown Space, and any Space with active background work eager.
std::vector<std::string> SelectStartupProfilesForAux(
    const PrefService& local_state,
    const std::vector<std::string>& last_active_profiles,
    std::string_view last_used_profile);

// Whether startup deferred at least one put-away Space that has not yet been
// attached to a restored window frame.
bool HasPendingStartupDeferredSpaces();

// Profile folder names of put-away isolated Spaces still deferred (not yet
// opened in a browser window in this session), so ProfileManager preserves
// them in `prefs::kProfilesLastActive` across Quit.
std::vector<std::string> GetDeferredPutAwayProfilesForAux();

// Snapshots window-swap frames, Space theme colors, and background-work flags
// for loaded profiles right before Quit closes windows.
void RecordWindowSwapStateBeforeQuit();

// Whether `browser`'s window is put away behind another Space's window (or
// held hidden during startup restore).
bool IsAuxWindowPutAway(BrowserWindowInterface& browser);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_WINDOW_SWAP_H_
