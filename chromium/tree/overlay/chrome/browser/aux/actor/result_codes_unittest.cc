// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/result_codes.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux::actor {
namespace {

using Code = ::actor::mojom::ActionResultCode;

void Expect(Code code, std::string_view mapped, bool dispatched) {
  const ActionOutcome outcome = MapActionResultCode(code, /*stopping=*/false);
  EXPECT_EQ(outcome.code, mapped) << static_cast<int>(code);
  EXPECT_EQ(outcome.dispatched, dispatched) << static_cast<int>(code);
}

TEST(AuxActorResultCodesTest, ValidationFailuresWereNotDispatched) {
  Expect(Code::kInvalidDomNodeId, "stale-ref", false);
  Expect(Code::kObservedTargetElementChanged, "target-moved", false);
  Expect(Code::kTargetNodeInteractionPointObscured, "covered", false);
  Expect(Code::kCoordinatesOutOfBounds, "offscreen", false);
  Expect(Code::kElementDisabled, "not-interactable", false);
  Expect(Code::kSelectNoSuchOption, "invalid-action", false);
  Expect(Code::kUrlBlocked, "blocked-origin", false);
  Expect(Code::kActionsBlockedSafeBrowsingDisabled, "blocked-policy", false);
  Expect(Code::kExecutionEngineExistingAction, "surface-busy", false);
  Expect(Code::kCrossOriginNavigation, "navigation", false);
}

TEST(AuxActorResultCodesTest, AnythingThatMayHaveReachedThePageSaysSo) {
  Expect(Code::kClickSuppressed, "suppressed", true);
  Expect(Code::kScrollOffsetDidNotChange, "no-effect", true);
  Expect(Code::kUserNavigatedAway, "navigation", true);
  Expect(Code::kNavigateCommittedErrorPage, "network", true);
  Expect(Code::kRendererCrashed, "crashed", true);
  Expect(Code::kToolTimeout, "timeout", true);
  Expect(Code::kTabWentAway, "surface-unknown", true);
  // Unmapped codes are internal and assumed dispatched.
  Expect(Code::kLoginNotLoginPage, "internal", true);
}

TEST(AuxActorResultCodesTest, TaskEndingIsACancellationOnlyAfterStop) {
  EXPECT_EQ(MapActionResultCode(Code::kTaskWentAway, /*stopping=*/true).code,
            "cancelled");
  EXPECT_EQ(MapActionResultCode(Code::kTaskWentAway, /*stopping=*/false).code,
            "internal");
  EXPECT_EQ(MapActionResultCode(Code::kActionsCancelled, false).code,
            "cancelled");
}

}  // namespace
}  // namespace aux::actor
