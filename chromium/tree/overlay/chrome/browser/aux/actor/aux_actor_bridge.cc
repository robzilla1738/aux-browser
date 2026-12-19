// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/aux_actor_bridge.h"

#include <memory>

#include "chrome/browser/aux/actor/aux_actor_handler.h"
#include "chrome/browser/devtools/protocol/aux_actor_handler_factory.h"

namespace aux::actor {

void InstallBridge() {
  SetDomainHandlerFactory([](crdtp::UberDispatcher* dispatcher)
                              -> std::unique_ptr<DomainHandler> {
    return std::make_unique<Handler>(dispatcher);
  });
}

}  // namespace aux::actor
