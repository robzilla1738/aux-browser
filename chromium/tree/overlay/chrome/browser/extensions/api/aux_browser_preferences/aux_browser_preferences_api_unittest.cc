// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_browser_preferences_api.h"

#include <string>
#include <utility>

#include "base/memory/scoped_refptr.h"
#include "base/values.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/test/base/testing_profile.h"
#include "components/prefs/pref_service.h"
#include "content/public/test/browser_task_environment.h"
#include "extensions/browser/api_test_utils.h"
#include "extensions/common/extension.h"
#include "extensions/common/extension_builder.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace extensions {
namespace {

class AuxBrowserPreferencesMoveSpaceSignInsTest : public testing::Test {
 protected:
  AuxBrowserPreferencesMoveSpaceSignInsTest()
      : agent_extension_(ExtensionBuilder("Aux Agent")
                             .SetID(aux::kAgentExtensionId)
                             .SetLocation(mojom::ManifestLocation::kComponent)
                             .Build()) {}

  void TearDown() override {
    if (auto* local_state = g_browser_process ? g_browser_process->local_state() : nullptr) {
      local_state->ClearPref(aux::organization::kSpaceDirectoryPref);
      local_state->ClearPref("aux.organization_sync.groups");
    }
  }

  std::string RunMoveError(std::string args_json) {
    auto function = base::MakeRefCounted<AuxBrowserPreferencesMoveSpaceSignInsFunction>();
    function->SetName(
        AuxBrowserPreferencesMoveSpaceSignInsFunction::static_function_name());
    function->set_extension(agent_extension_.get());
    return api_test_utils::RunFunctionAndReturnError(
        function, std::move(args_json), &profile_);
  }

  void SeedSpaceDirectory() {
    auto* local_state = g_browser_process->local_state();
    ASSERT_TRUE(local_state);
    base::ListValue directory;
    directory.Append(base::DictValue()
                         .Set("group", aux::organization::kDefaultGroup)
                         .Set("id", "11111111-1111-4111-8111-111111111111")
                         .Set("name", "Main")
                         .Set("icon", ""));
    directory.Append(base::DictValue()
                         .Set("group", "Profile 1")
                         .Set("id", "22222222-2222-4222-8222-222222222222")
                         .Set("name", "work")
                         .Set("icon", ""));
    local_state->SetList(aux::organization::kSpaceDirectoryPref,
                         std::move(directory));

    base::DictValue sync_groups;
    sync_groups.Set("33333333-3333-4333-8333-333333333333", "Profile 1");
    local_state->SetDict("aux.organization_sync.groups",
                         std::move(sync_groups));
  }

  content::BrowserTaskEnvironment task_environment_;
  TestingProfile profile_;
  scoped_refptr<const Extension> agent_extension_;
};

// Regression: moveSpaceSignIns must dispatch before RunAux()'s generic zero-arg
// guard for non-"set*" methods; otherwise every call failed with
// "This method takes no arguments".
TEST_F(AuxBrowserPreferencesMoveSpaceSignInsTest,
       DispatchesWithRequestArgumentInsteadOfZeroArgError) {
  const std::string separate_err =
      RunMoveError(R"([{"spaceId":"11111111-1111-4111-8111-111111111111"}])");
  EXPECT_NE(separate_err, "This method takes no arguments");
  EXPECT_EQ(separate_err, "Space not found");

  const std::string share_err = RunMoveError(
      R"([{"spaceId":"11111111-1111-4111-8111-111111111111","targetGroupKey":"default"}])");
  EXPECT_NE(share_err, "This method takes no arguments");
  EXPECT_EQ(share_err, "Space not found");
}

TEST_F(AuxBrowserPreferencesMoveSpaceSignInsTest, ValidatesRequestArguments) {
  EXPECT_EQ(RunMoveError("[]"), "A Space sign-in move request is required");
  EXPECT_EQ(RunMoveError("[{}]"), "spaceId is required");
  EXPECT_EQ(RunMoveError(R"([{"spaceId":""}])"), "spaceId is required");
}

TEST_F(AuxBrowserPreferencesMoveSpaceSignInsTest,
       ValidatesDirectoryPeersAndTargetGroupKeyResolution) {
  SeedSpaceDirectory();

  // Sole Space in its group cannot move to separate sign-ins again.
  EXPECT_EQ(
      RunMoveError(R"([{"spaceId":"22222222-2222-4222-8222-222222222222"}])"),
      "This Space already has separate sign-ins");

  EXPECT_EQ(
      RunMoveError(
          R"([{"spaceId":"22222222-2222-4222-8222-222222222222","targetGroupKey":""}])"),
      "targetGroupKey must be a non-empty string");

  EXPECT_EQ(
      RunMoveError(
          R"([{"spaceId":"11111111-1111-4111-8111-111111111111","targetGroupKey":"default"}])"),
      "Space is already in that sign-in group");

  EXPECT_EQ(
      RunMoveError(
          R"([{"spaceId":"22222222-2222-4222-8222-222222222222","targetGroupKey":"33333333-3333-4333-8333-333333333333"}])"),
      "Space is already in that sign-in group");

  EXPECT_EQ(
      RunMoveError(
          R"([{"spaceId":"22222222-2222-4222-8222-222222222222","targetGroupKey":"missing-group"}])"),
      "Target Space group not found");

  // Valid cross-group requests ("default" and synced UUID) pass all validation
  // and reach browser-window resolution.
  EXPECT_EQ(
      RunMoveError(
          R"([{"spaceId":"22222222-2222-4222-8222-222222222222","targetGroupKey":"default"}])"),
      "Open Aux in a browser window to change Space sign-ins");
  EXPECT_EQ(
      RunMoveError(
          R"([{"spaceId":"11111111-1111-4111-8111-111111111111","targetGroupKey":"33333333-3333-4333-8333-333333333333"}])"),
      "Open Aux in a browser window to change Space sign-ins");
}

TEST_F(AuxBrowserPreferencesMoveSpaceSignInsTest,
       RejectsNonComponentExtensionSpoofingAgentId) {
  scoped_refptr<const Extension> spoof =
      ExtensionBuilder("Spoof Agent")
          .SetID(aux::kAgentExtensionId)
          .SetLocation(mojom::ManifestLocation::kUnpacked)
          .Build();
  auto function =
      base::MakeRefCounted<AuxBrowserPreferencesMoveSpaceSignInsFunction>();
  function->SetName(
      AuxBrowserPreferencesMoveSpaceSignInsFunction::static_function_name());
  function->set_extension(spoof.get());
  EXPECT_EQ(api_test_utils::RunFunctionAndReturnError(
                function, R"([{"spaceId":"s1","targetGroupKey":"default"}])",
                &profile_),
            "Aux private capability is unavailable");
}

}  // namespace
}  // namespace extensions
