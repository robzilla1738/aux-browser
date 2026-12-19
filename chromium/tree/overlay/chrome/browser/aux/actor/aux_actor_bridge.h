// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_AUX_ACTOR_BRIDGE_H_
#define CHROME_BROWSER_AUX_ACTOR_AUX_ACTOR_BRIDGE_H_

namespace aux::actor {

// Gives every authenticated browser session the AuxActor domain from now on.
// Called once at browser startup, before the CDP port accepts sessions.
void InstallBridge();

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_AUX_ACTOR_BRIDGE_H_
