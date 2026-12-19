// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_SURFACE_CLIPBOARD_H_
#define CHROME_BROWSER_AUX_ACTOR_SURFACE_CLIPBOARD_H_

namespace aux::actor {

// Serves the clipboard of every frame in an agent surface from the surface's
// own store (AgentSurface::clipboard()): the page copies, cuts and pastes as
// on any page, the agent reads and sets it (AuxActor.clipboard), and the
// user's clipboard is never read or written. Other frames keep the system
// clipboard. Idempotent.
void InstallSurfaceClipboard();

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_SURFACE_CLIPBOARD_H_
