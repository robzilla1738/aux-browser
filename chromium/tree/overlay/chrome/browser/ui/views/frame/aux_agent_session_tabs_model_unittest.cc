// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_agent_session_tabs_model.h"

#include <array>
#include <string>
#include <utility>

#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {
using Model = AgentSessionTabsModel;

class AuxAgentSessionTabsModelTest : public testing::Test {
 protected:
  void SetUp() override {
    auto lineage = Model::ParseLineage(R"({"result":{"data":{
    "targets":{
      "t1":{"sessionId":"child","sessionTabId":"a"},
      "t2":{"sessionId":"client"},
      "t3":{"sessionId":"wrong-type"},
      "t4":{"sessionId":"cycle-a"},
      "t6":{"sessionId":"chat-child","source":"computer-use"},
      "t7":{"sessionId":"chat"},
      "t8":{"sessionId":"missing","source":"computer-use"},
      "t9":{"sessionId":"cycle-a","source":"computer-use"},
      "t10":{"sessionId":"grok-child","owned":true},
      "t11":{}
      },
    "sessions":[
      {"id":"root","parentId":null,"trigger":{"type":"user","source":"cli"}},
      {"id":"grok","trigger":{"type":"user","source":"remote","client":"cli","controller":"Grok"}},
      {"id":"grok-child","parentId":"grok","trigger":null},
      {"id":"child","parentId":"root"},
      {"id":"client","trigger":{"type":"user","client":"cli"}},
      {"id":"wrong-type","trigger":{"type":"routine","source":"cli"}},
      {"id":"chat"},
      {"id":"chat-child","parentId":"chat"},
      {"id":"cycle-a","parentId":"cycle-b"},
      {"id":"cycle-b","parentId":"cycle-a"},
      {"id":"root","trigger":{"type":"routine"}}
    ]
  }}})");
    ASSERT_TRUE(lineage);
    EXPECT_FALSE(lineage->targets.contains("t11"));
    model.Replace(std::move(lineage->sessions), std::move(lineage->targets));
  }

  Model model;
};

TEST_F(AuxAgentSessionTabsModelTest, GroupsEachTabUnderItsRootChat) {
  EXPECT_EQ(model.RootForTarget("t1"), "root");
  EXPECT_EQ(model.RootForTarget("t2"), "client");
  EXPECT_EQ(model.RootForTarget("t6"), "chat");
  // A chat of the person's own keeps an attached tab; a cycle, a missing chat
  // or a routine's CLI-looking trigger is no group.
  for (const char* target : {"t3", "t4", "t5", "t7", "t8", "t9"})
    EXPECT_FALSE(model.RootForTarget(target)) << target;
}

TEST_F(AuxAgentSessionTabsModelTest, PairedControllerNamesItsGroup) {
  EXPECT_EQ(model.RootForTarget("t10"), "grok");
  EXPECT_EQ(model.ControllerForTarget("t10"), "Grok");
  EXPECT_EQ(model.ControllerForTarget("t1"), "");
  EXPECT_EQ(model.ControllerForTarget("t6"), "");
  EXPECT_FALSE(model.ControllerForTarget("t3"));
}

TEST_F(AuxAgentSessionTabsModelTest, MalformedAnswersFail) {
  EXPECT_FALSE(Model::ParseLineage("{}"));
  EXPECT_FALSE(Model::ParseLineage(R"({"result":{"data":null}})"));
  EXPECT_FALSE(Model::ParseLineage(R"({"error":{}})"));
}

TEST_F(AuxAgentSessionTabsModelTest, InputNamesTheTargets) {
  const std::array<std::string, 2> targets = {"t1", "t2"};
  const auto input = Model::LineageInput(3, targets);
  EXPECT_EQ(input.FindInt("accountId"), 3);
  ASSERT_TRUE(input.FindList("targetIds"));
  EXPECT_EQ(input.FindList("targetIds")->size(), 2u);
}

TEST_F(AuxAgentSessionTabsModelTest, ClearForgetsEverything) {
  EXPECT_FALSE(model.empty());
  model.Clear();
  EXPECT_TRUE(model.empty());
  EXPECT_FALSE(model.RootForTarget("t1"));
  EXPECT_FALSE(model.ControllerForTarget("t10"));
}

TEST(AuxAgentSessionTabsModelEmptyTest, StartsEmptyUntilPopulated) {
  Model fresh;
  EXPECT_TRUE(fresh.empty());
  EXPECT_FALSE(fresh.ControllerForTarget("t1"));
  fresh.Replace({{"root", {.user_cli = true}}}, {{"t1", {.session_id = "root"}}});
  EXPECT_FALSE(fresh.empty());
  EXPECT_EQ(fresh.ControllerForTarget("t1"), "");
  fresh.Clear();
  EXPECT_TRUE(fresh.empty());
}

TEST(AuxAgentSessionTabsModelGroupTitleTest, StripsTabsSuffixForToolFolders) {
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"Grok Build tabs"), "Grok Build");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"Claude Code Tabs"), "Claude Code");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"Codex tabs"), "Codex");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"  Cursor tabs  "), "Cursor");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"Tabs Manager tabs"), "Tabs Manager");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"Grok"), "Grok");

  // Default Agent Tabs (and blank/bare "tabs") collapse to Aux's own "" folder.
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"Agent Tabs"), "");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"Agent tabs"), "");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"agent tabs"), "");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u""), "");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"   "), "");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"tabs"), "");
  EXPECT_EQ(Model::ControllerFromGroupTitle(u"Tabs"), "");
}

TEST(AuxAgentSessionTabsModelLocalCliTest, LocalCliControllerNamesFolder) {
  auto lineage = Model::ParseLineage(R"({"result":{"data":{
    "targets":{
      "t-local":{"sessionId":"cli-holder","owned":true}
    },
    "sessions":[
      {"id":"cli-holder","trigger":{"type":"user","source":"cli","controller":"Grok Build"}}
    ]
  }}})");
  ASSERT_TRUE(lineage);
  Model local;
  local.Replace(std::move(lineage->sessions), std::move(lineage->targets));
  EXPECT_EQ(local.RootForTarget("t-local"), "cli-holder");
  EXPECT_EQ(local.ControllerForTarget("t-local"), "Grok Build");
}
}  // namespace
}  // namespace aux
