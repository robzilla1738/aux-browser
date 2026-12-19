// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_RESULT_CODES_H_
#define CHROME_BROWSER_AUX_ACTOR_RESULT_CODES_H_

#include <string_view>

#include "components/actor/public/mojom/actor_types.mojom-shared.h"

namespace aux::actor {

// A failed upstream action as the contract reports it.
struct ActionOutcome {
  // An action error code from aux-actor-v1-contract.md.
  std::string_view code;
  // Whether input or a navigation reached the page. True whenever upstream
  // can't rule it out, so the operator never repeats a consequential action.
  bool dispatched;
};

// `code` is not kOk. `stopping` is true once stop() ran for the surface.
ActionOutcome MapActionResultCode(::actor::mojom::ActionResultCode code,
                                  bool stopping);

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_RESULT_CODES_H_
