// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/aux/account_bootstrap_state.h"

#include "base/json/json_reader.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {
std::optional<bool> Evaluate(std::string_view json,
                             std::string_view id = "fixture-profile",
                             std::string_view path = "/fixture/Profile 1",
                             std::string_view user = {}) {
  auto value = base::JSONReader::Read(json, base::JSON_PARSE_RFC);
  EXPECT_TRUE(value.has_value());
  return value ? EvaluateAccountBootstrapState(
                     *value, id, base::FilePath(path), user) : std::nullopt;
}
std::optional<bool> EvaluateUser(std::string_view json, std::string_view user) {
  return Evaluate(json, "fixture-profile", "/fixture/Profile 1", user);
}
TEST(AccountBootstrapStateTest, UnknownObjectIsNotKnownIncomplete) {
  EXPECT_EQ(Evaluate("null"), std::nullopt);
  EXPECT_EQ(Evaluate("{}"), false);
}
TEST(AccountBootstrapStateTest, AnonymousLocalDoesNotFabricateOnboarding) {
  EXPECT_EQ(Evaluate(R"({"currentAccountId":0,"accounts":[
    {"id":0,"mode":"local","provider":"anonymous","onboardingCompletedAt":null}
  ]})"), false);
}
TEST(AccountBootstrapStateTest, ExplicitNullWinsOverLegacyComplete) {
  EXPECT_EQ(Evaluate(R"({"currentAccountId":0,"accounts":[
    {"id":0,"mode":"local","onboardingCompletedAt":null}],
    "localBootstrap":{"isComplete":true}})"), false);
  EXPECT_EQ(Evaluate(R"({"currentAccountId":0,"accounts":[
    {"id":0,"mode":"local"}],"localBootstrap":{"isComplete":true}})"), true);
}
TEST(AccountBootstrapStateTest, ActualBindingWinsOverOtherCurrentAccount) {
  EXPECT_EQ(Evaluate(R"({"currentAccountId":1,"accounts":[
    {"id":0,"onboardingCompletedAt":null},
    {"id":1,"onboardingCompletedAt":"fixture-completed"}],
    "profileAccountBindings":{"fixture-profile":{"accountId":0}}})"), false);
}
TEST(AccountBootstrapStateTest, MatchingNormalizedPathResolvesActualOtherKey) {
  EXPECT_EQ(Evaluate(R"({"accounts":[
    {"id":4,"onboardingCompletedAt":"fixture-completed"}],
    "profileAccountBindings":{"old-profile-id":{
      "accountId":4,"profilePath":"/fixture/Profile 1/"}}})"), true);
}
TEST(AccountBootstrapStateTest, CloudHistoryAndPendingChoiceRemainRealFailures) {
  EXPECT_EQ(Evaluate(R"({"localBootstrap":{
    "isComplete":true,"vaultSyncMode":"pending_choice"}})"), false);
  EXPECT_EQ(Evaluate(R"({"accounts":[{"id":0,"mode":"cloud"}],
    "localBootstrap":{"isComplete":true}})"), false);
}
TEST(AccountBootstrapStateTest, AccountZeroBootstrapIsActualLegacyDefault) {
  EXPECT_EQ(Evaluate(R"({"currentAccountId":0,"accounts":[{"id":0,"mode":"local"}],
    "localBootstrap":{"isComplete":false},
    "localBootstraps":{"0":{"isComplete":true}}})"), true);
}
TEST(AccountBootstrapStateTest, CloudHistoryWithoutBindingIsIncomplete) {
  EXPECT_EQ(Evaluate(R"({"localBootstrap":{
    "isComplete":true,"hasEverBoundCloudUser":true}})"), false);
  EXPECT_EQ(Evaluate(R"({"localBootstrap":{
    "isComplete":true,"boundUserId":"u1"}})"), false);
  EXPECT_EQ(Evaluate(R"({"localBootstrap":{"isComplete":true},
    "localBootstraps":{"1":{"hasEverBoundCloudUser":true}}})"), false);
}
TEST(AccountBootstrapStateTest, SignedInUserNeedsMatchingBoundUser) {
  constexpr std::string_view kOther = R"({"accounts":[
    {"id":0,"mode":"cloud","userId":"u1"}],
    "sessions":{"0":{"custody":"keychain","version":1}},
    "localBootstrap":{"isComplete":true,"boundUserId":"u2"}})";
  EXPECT_EQ(EvaluateUser(kOther, "u1"), false);
  constexpr std::string_view kSame = R"({"accounts":[
    {"id":0,"mode":"cloud","userId":"u1"}],
    "sessions":{"0":{"custody":"keychain","version":1}},
    "localBootstrap":{"isComplete":true,"boundUserId":"u1"}})";
  EXPECT_EQ(EvaluateUser(kSame, "u1"), true);
}
TEST(AccountBootstrapStateTest, PausedUserWithoutBoundUserIsIncomplete) {
  EXPECT_EQ(EvaluateUser(R"({"accounts":[
    {"id":0,"userId":"u1","authStatus":"paused"}],
    "localBootstrap":{"isComplete":true}})", "u1"), false);
}
TEST(AccountBootstrapStateTest, SessionOrPauseWithoutBindingIsIncomplete) {
  EXPECT_EQ(Evaluate(R"({"accounts":[{"id":0,"mode":"local"}],
    "localBootstrap":{"isComplete":true}})"), true);
  EXPECT_EQ(Evaluate(R"({"accounts":[{"id":0,"mode":"local"}],
    "sessions":{"0":{"custody":"keychain","version":1}},
    "localBootstrap":{"isComplete":true}})"), false);
  EXPECT_EQ(Evaluate(R"({"accounts":[
    {"id":0,"mode":"local","authStatus":"paused"}],
    "localBootstrap":{"isComplete":true}})"), false);
}
TEST(AccountBootstrapStateTest, OtherProfileBindingMakesUnboundIncomplete) {
  EXPECT_EQ(Evaluate(R"({"accounts":[{"id":0,"mode":"local"}],
    "profileAccountBindings":{"other-profile":{"accountId":0}},
    "localBootstrap":{"isComplete":true}})"), false);
}
TEST(AccountBootstrapStateTest, MalformedBindingCountsAsNoBinding) {
  EXPECT_EQ(Evaluate(R"({"profileAccountBindings":{
    "fixture-profile":{"accountId":-1}},
    "profileBindings":{"other-profile":{"userId":""}},
    "localBootstrap":{"isComplete":true}})"), true);
}
TEST(AccountBootstrapStateTest, GlobalBootstrapOnlyWhenItIsTheOnlyRecord) {
  EXPECT_EQ(Evaluate(R"({"accounts":[{"id":2,"mode":"local"}],
    "profileAccountBindings":{"fixture-profile":{"accountId":2}},
    "localBootstrap":{"isComplete":true}})"), true);
  EXPECT_EQ(Evaluate(R"({"accounts":[{"id":2,"mode":"local"}],
    "profileAccountBindings":{"fixture-profile":{"accountId":2}},
    "localBootstrap":{"isComplete":true},
    "localBootstraps":{"1":{"isComplete":true}}})"), false);
}
TEST(AccountBootstrapStateTest, LocalBindingToMissingAccountIsIncomplete) {
  EXPECT_EQ(Evaluate(R"({"profileAccountBindings":{
    "fixture-profile":{"accountId":5}},
    "localBootstrap":{"isComplete":true}})"), false);
}
TEST(AccountBootstrapStateTest, CloudBindingToUnknownUserUsesGlobal) {
  EXPECT_EQ(Evaluate(R"({"profileBindings":{"fixture-profile":{"userId":"u9"}},
    "localBootstrap":{"isComplete":true}})"), true);
  EXPECT_EQ(Evaluate(R"({"profileBindings":{"fixture-profile":{"userId":"u9"}},
    "localBootstrap":{"isComplete":true,"hasEverBoundCloudUser":true}})"),
    false);
}
}  // namespace
}  // namespace aux
