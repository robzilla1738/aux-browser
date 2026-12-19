// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/devtools/protocol/aux_actor_handler_factory.h"

#include "base/check.h"

namespace aux::actor {
namespace {
// UI thread only, like every DevTools session.
DomainHandlerFactory g_factory = nullptr;
}  // namespace

void SetDomainHandlerFactory(DomainHandlerFactory factory) {
  CHECK(!g_factory || !factory || g_factory == factory);
  g_factory = factory;
}

std::unique_ptr<DomainHandler> CreateDomainHandler(
    crdtp::UberDispatcher* dispatcher) {
  return g_factory ? g_factory(dispatcher) : nullptr;
}

}  // namespace aux::actor
