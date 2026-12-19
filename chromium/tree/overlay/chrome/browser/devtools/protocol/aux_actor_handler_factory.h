// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_DEVTOOLS_PROTOCOL_AUX_ACTOR_HANDLER_FACTORY_H_
#define CHROME_BROWSER_DEVTOOLS_PROTOCOL_AUX_ACTOR_HANDLER_FACTORY_H_

#include <memory>

// protocol::UberDispatcher is an alias of this.
namespace crdtp {
class UberDispatcher;
}  // namespace crdtp

namespace aux::actor {

// One AuxActor domain handler per authenticated browser session. The domain is
// implemented in //chrome/browser/aux/actor, which needs the actor framework
// and so can't be a dependency of this library; it installs its factory at
// browser startup (aux::actor::InstallBridge()).
class DomainHandler {
 public:
  virtual ~DomainHandler() = default;
};

using DomainHandlerFactory =
    std::unique_ptr<DomainHandler> (*)(crdtp::UberDispatcher*);

void SetDomainHandlerFactory(DomainHandlerFactory factory);

// Null until a factory is installed.
std::unique_ptr<DomainHandler> CreateDomainHandler(
    crdtp::UberDispatcher* dispatcher);

}  // namespace aux::actor

#endif  // CHROME_BROWSER_DEVTOOLS_PROTOCOL_AUX_ACTOR_HANDLER_FACTORY_H_
