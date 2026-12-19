// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_SPACE_WINDOW_WAIT_H_
#define CHROME_BROWSER_AUX_ACTOR_SPACE_WINDOW_WAIT_H_

#include <optional>
#include <string>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/time/time.h"

class BrowserWindowInterface;

namespace aux::actor {

// Where createSurface puts an agent tab for a Space.
struct SpaceWindow {
  // Empty when no Space was named and no normal window exists.
  std::string space_id;
  // The window that shows the Space with its tab list ready. Null when there
  // is none: the caller answers needsWindow and opens nothing.
  raw_ptr<BrowserWindowInterface> window = nullptr;
  // A window that shows the Space while its tab list is still catching up
  // (the projection isn't ready yet). It is waited for, not reported as
  // missing.
  raw_ptr<BrowserWindowInterface> catching_up = nullptr;
};

// How long createSurface waits for a window that shows the Space to catch up,
// and how often it looks again.
inline constexpr base::TimeDelta kSpaceWindowWait = base::Seconds(3);
inline constexpr base::TimeDelta kSpaceWindowPoll = base::Milliseconds(100);

// Calls `find` now, and again every `poll` while it reports only a window that
// is catching up, until `timeout` has passed. Then runs `done` on the current
// sequence with the last answer: nullopt (an unknown Space), a ready window,
// or no ready window (needsWindow). Never opens or shows a window.
void WaitForSpaceWindow(
    base::RepeatingCallback<std::optional<SpaceWindow>()> find,
    base::TimeDelta poll,
    base::TimeDelta timeout,
    base::OnceCallback<void(std::optional<SpaceWindow>)> done);

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_SPACE_WINDOW_WAIT_H_
