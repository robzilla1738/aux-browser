// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/result_codes.h"

namespace aux::actor {

ActionOutcome MapActionResultCode(::actor::mojom::ActionResultCode code,
                                  bool stopping) {
  using Code = ::actor::mojom::ActionResultCode;
  switch (code) {
    case Code::kInvalidDomNodeId:
    case Code::kObservedTargetElementDestroyed:
    case Code::kFrameWentAway:
    case Code::kClickMissingTarget:
      return {"stale-ref", false};
    case Code::kObservedTargetElementChanged:
    case Code::kFrameLocationChangedSinceObservation:
      return {"target-moved", false};
    case Code::kTargetNodeInteractionPointObscured:
      return {"covered", false};
    case Code::kElementOffscreen:
    case Code::kCoordinatesOutOfBounds:
    case Code::kDragAndReleaseFromOffscreen:
    case Code::kDragAndReleaseToOffscreen:
      return {"offscreen", false};
    case Code::kElementDisabled:
    case Code::kTypeTargetNotElement:
    case Code::kTypeTargetNotFocusable:
    case Code::kSelectInvalidElement:
    case Code::kSelectOptionDisabled:
    case Code::kScrollNoScrollingElement:
    case Code::kScrollTargetNotUserScrollable:
      return {"not-interactable", false};
    case Code::kClickSuppressed:
    case Code::kTypeKeyDownSuppressed:
    case Code::kMouseMoveEventSuppressed:
    case Code::kDragAndReleaseFromMoveSuppressed:
    case Code::kDragAndReleaseDownSuppressed:
    case Code::kDragAndReleaseToMoveSuppressed:
    case Code::kDragAndReleaseUpSuppressed:
      return {"suppressed", true};
    case Code::kScrollOffsetDidNotChange:
      return {"no-effect", true};
    case Code::kArgumentsInvalid:
    case Code::kToolUnknown:
    case Code::kEmptyActionSequence:
    case Code::kNotImplemented:
    case Code::kClickMissingType:
    case Code::kClickInvalidCount:
    case Code::kScrollMissingDirection:
    case Code::kScrollMissingDistance:
    case Code::kSelectNoSuchOption:
    case Code::kTypeUnsupportedCharacters:
    case Code::kTypeFailedMappingCharToKey:
    case Code::kTypeInvalidTextEncoding:
    case Code::kNavigateInvalidUrl:
    case Code::kHistoryNoBackEntries:
    case Code::kHistoryNoForwardEntries:
      return {"invalid-action", false};
    case Code::kCrossOriginNavigation:
      // The page went to another site before the action could go: it did not
      // run, so the agent reads the page and chooses again.
      return {"navigation", false};
    case Code::kUserNavigatedAway:
    case Code::kNavigateFailedToStart:
    case Code::kHistoryNoNavigationsCreated:
    case Code::kHistoryCancelledBeforeStart:
    case Code::kHistoryFailedBeforeCommit:
    case Code::kHistoryNavigationEntryChanged:
      return {"navigation", true};
    case Code::kNavigateCommittedErrorPage:
    case Code::kHistoryErrorPage:
      return {"network", true};
    case Code::kUrlBlocked:
    case Code::kTriggeredNavigationBlocked:
      return {"blocked-origin", false};
    case Code::kActionsBlockedForSiteRisk:
    case Code::kActionsBlockedSafeBrowsingDisabled:
    case Code::kActionsBlockedByEnterprisePolicy:
    case Code::kActionsBlockedForScheme:
    case Code::kActionsBlockedOnErrorPage:
    case Code::kActionBlockedByEnterpriseContentScan:
    case Code::kExternalProtocolNavigationBlocked:
      return {"blocked-policy", false};
    case Code::kExecutorBusy:
    case Code::kExecutionEngineExistingAction:
      return {"surface-busy", false};
    case Code::kActionsCancelled:
    case Code::kInvokeCanceled:
      return {"cancelled", true};
    case Code::kTaskWentAway:
    case Code::kTaskPaused:
    case Code::kInvalidTaskStateForAct:
      // Aux pauses nothing in slice 1, so these come from stop() or from
      // upstream ending the task; only the former is a cancellation.
      return stopping ? ActionOutcome{"cancelled", true}
                      : ActionOutcome{"internal", true};
    case Code::kTabWentAway:
    case Code::kWindowWentAway:
    case Code::kActionTargetCrossProfile:
      return {"surface-unknown", true};
    case Code::kRendererCrashed:
    case Code::kExecutorDestroyed:
      return {"crashed", true};
    case Code::kToolTimeout:
      return {"timeout", true};
    default:
      return {"internal", true};
  }
}

}  // namespace aux::actor
