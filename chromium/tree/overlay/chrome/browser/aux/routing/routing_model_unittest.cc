// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/routing/routing_model.h"
#include "testing/gtest/include/gtest/gtest.h"
namespace aux::routing {
namespace {
Configuration Fixture() {
  Configuration c{.revision = "19b6f236-3f92-4358-8bd9-ddaa77b566f3"};
  c.rules.push_back({.id = "6bd41982-1ba0-45aa-b6da-1f070c16784b", .host = "example.org",
      .path = "/work", .subdomains = true,
      .destination = {"23919be8-58d6-4598-8865-c3e30b518e8b", ""}});
  return c;
}
TEST(AuxRoutingModel, NormalizedBoundedRoundTripRejectsUnknownOrUnsafeInput) {
  auto c = Fixture();
  EXPECT_TRUE(DecodeConfiguration(EncodeConfiguration(c)).config);
  auto unknown = EncodeConfiguration(c); unknown.Set("script", "bad");
  EXPECT_FALSE(DecodeConfiguration(unknown).config);
  for (const auto* host : {"example.org.evil/path", "user@example.org", "EXAMPLE.org", "example.org:443"}) {
    c.rules[0].host = host;
    EXPECT_FALSE(DecodeConfiguration(EncodeConfiguration(c)).config);
  }
  c = Fixture(); c.rules[0].path = "/work/../personal";
  EXPECT_FALSE(DecodeConfiguration(EncodeConfiguration(c)).config);
  c = Fixture(); c.rules.push_back(c.rules.front());
  EXPECT_FALSE(DecodeConfiguration(EncodeConfiguration(c)).config);
}
TEST(AuxRoutingModel, HostAndPathBoundariesCannotMatchLookalikesOrCredentials) {
  const auto c = Fixture();
  EXPECT_NE(Match(c, GURL("https://a.example.org/work/report")), nullptr);
  for (const auto* url : {"https://example.org.evil/work", "https://notexample.org/work",
      "https://example.org/workshop", "https://u:p@example.org/work", "file:///work"})
    EXPECT_EQ(Match(c, GURL(url)), nullptr);
}
TEST(AuxRoutingModel, DeterministicPrioritySpecificityThenUserOrder) {
  auto c = Fixture(); auto exact = c.rules.front();
  exact.id = "cd852c30-9f38-4aa6-bbfd-4d98f85cec72"; exact.subdomains = false;
  c.rules.push_back(exact);
  EXPECT_EQ(Match(c, GURL("https://example.org/work"))->id, exact.id);
  c.rules[0].priority = 1;
  EXPECT_EQ(Match(c, GURL("https://example.org/work"))->id, c.rules[0].id);
  c.rules[0].enabled = false;
  EXPECT_EQ(Match(c, GURL("https://example.org/work"))->id, exact.id);
}
TEST(AuxRoutingModel, RemapSpaceRoutingConfigurationPreservesRuleMetadata) {
  const std::string old_profile = "23919be8-58d6-4598-8865-c3e30b518e8b";
  const std::string new_profile = "8b4c9d11-1111-4444-8888-222222222222";
  const std::string old_space = "11111111-1111-4111-8111-111111111111";
  const std::string new_space = "22222222-2222-4222-8222-222222222222";
  const std::string other_space = "33333333-3333-4333-8333-333333333333";

  Configuration c{.revision = "19b6f236-3f92-4358-8bd9-ddaa77b566f3"};
  c.rules.push_back({.id = "6bd41982-1ba0-45aa-b6da-1f070c16784b",
                     .host = "work.example.org",
                     .path = "/tickets",
                     .enabled = true,
                     .subdomains = true,
                     .priority = 7,
                     .destination = {old_profile, old_space}});
  c.rules.push_back({.id = "cd852c30-9f38-4aa6-bbfd-4d98f85cec72",
                     .host = "personal.example.org",
                     .path = "",
                     .enabled = true,
                     .subdomains = false,
                     .priority = 2,
                     .destination = {old_profile, other_space}});
  c.rules.push_back({.id = "99999999-1111-4222-8333-444444444444",
                     .host = "profileonly.example.org",
                     .path = "",
                     .enabled = true,
                     .subdomains = false,
                     .priority = 1,
                     .destination = {old_profile, ""}});

  EXPECT_TRUE(RemapSpaceRoutingConfiguration(c, old_profile, old_space,
                                             new_profile, new_space));
  EXPECT_EQ(c.rules[0].id, "6bd41982-1ba0-45aa-b6da-1f070c16784b");
  EXPECT_EQ(c.rules[0].host, "work.example.org");
  EXPECT_EQ(c.rules[0].path, "/tickets");
  EXPECT_EQ(c.rules[0].priority, 7);
  EXPECT_TRUE(c.rules[0].subdomains);
  EXPECT_EQ(c.rules[0].destination.profile_id, new_profile);
  EXPECT_EQ(c.rules[0].destination.space_id, new_space);
  EXPECT_EQ(c.rules[1].destination.profile_id, old_profile);
  EXPECT_EQ(c.rules[1].destination.space_id, other_space);
  EXPECT_EQ(c.rules[2].destination.profile_id, old_profile);
  EXPECT_EQ(c.rules[2].destination.space_id, "");
  EXPECT_TRUE(DecodeConfiguration(EncodeConfiguration(c)).config.has_value());
  EXPECT_FALSE(RemapSpaceRoutingConfiguration(c, old_profile, old_space,
                                              new_profile, new_space));
}
// The two groups of a fresh install with a second Space made with separate
// sign-ins, as `aux list` printed them in the 790 guest.
std::vector<ProfileRow> TwoGroups() {
  return {{"b6613746-2321-4dd0-8966-1c498931e5e8", "Your Aux",
           {{"1c322708-27d9-424f-9cbe-6a1103b67a5d", "Main"}}},
          {"fc789e17-6349-402f-9f93-481a5e4d06be", "Work",
           {{"0156136b-3ed0-4d62-bd0e-cf6908d3c696", "Work"}}}};
}
constexpr char kMain[] = "b6613746-2321-4dd0-8966-1c498931e5e8";
constexpr char kWork[] = "fc789e17-6349-402f-9f93-481a5e4d06be";
TEST(AuxCliProfileChoice, NoGroupsPicksNone) {
  EXPECT_EQ(ChooseProfile({}, "", "", ""), "");
  EXPECT_EQ(ChooseProfile({}, "", kMain, kMain), "");
  EXPECT_EQ(ChooseProfile({}, "Work", "", ""), "");
}
TEST(AuxCliProfileChoice, OneGroupIsTheOneWithNothingNamed) {
  const std::vector<ProfileRow> one{TwoGroups().front()};
  EXPECT_EQ(ChooseProfile(one, "", "", ""), kMain);
  EXPECT_EQ(ChooseProfile(one, "", kMain, kMain), kMain);
  EXPECT_EQ(ChooseProfile(one, "Work", "", kMain), "");
}
TEST(AuxCliProfileChoice, SeveralGroupsNeverRefuseWithNothingNamed) {
  // The front window's group, else the main one: several open is no reason to refuse.
  EXPECT_EQ(ChooseProfile(TwoGroups(), "", kWork, kMain), kWork);
  EXPECT_EQ(ChooseProfile(TwoGroups(), "", "", kMain), kMain);
  EXPECT_EQ(ChooseProfile(TwoGroups(), "", "gone", kMain), kMain);
  EXPECT_EQ(ChooseProfile(TwoGroups(), "", "", ""), "");
}
TEST(AuxCliProfileChoice, AGroupOrSpaceIdNamesItsGroup) {
  EXPECT_EQ(ChooseProfile(TwoGroups(), kMain, kWork, kMain), kMain);
  EXPECT_EQ(ChooseProfile(TwoGroups(), kWork, "", kMain), kWork);
  EXPECT_EQ(ChooseProfile(TwoGroups(), "1c322708-27d9-424f-9cbe-6a1103b67a5d", kWork, kMain), kMain);
  EXPECT_EQ(ChooseProfile(TwoGroups(), "0156136b-3ed0-4d62-bd0e-cf6908d3c696", "", kMain), kWork);
  EXPECT_EQ(ChooseProfile(TwoGroups(), "b6613746", "", kMain), "");
}
TEST(AuxCliProfileChoice, AGroupOrSpaceNameNamesItsGroupOnlyWhenOneAnswers) {
  EXPECT_EQ(ChooseProfile(TwoGroups(), "Your Aux", kWork, kMain), kMain);
  EXPECT_EQ(ChooseProfile(TwoGroups(), "Main", kWork, kMain), kMain);
  // The group and its Space share the name "Work": still one group.
  EXPECT_EQ(ChooseProfile(TwoGroups(), "Work", "", kMain), kWork);
  EXPECT_EQ(ChooseProfile(TwoGroups(), "Profile 0", "", kMain), "");
  auto rows = TwoGroups();
  rows[1].spaces.push_back({"5b0b4b0e-3a0e-4a52-9a7e-0d2f1f0c3c11", "Main"});
  EXPECT_EQ(ChooseProfile(rows, "Main", kWork, kMain), "");
  // An id still names one group when names collide.
  EXPECT_EQ(ChooseProfile(rows, "1c322708-27d9-424f-9cbe-6a1103b67a5d", "", kMain), kMain);
}
}  // namespace
}  // namespace aux::routing
