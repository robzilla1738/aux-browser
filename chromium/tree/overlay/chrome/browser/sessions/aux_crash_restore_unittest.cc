// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include <memory>
#include <utility>

#include "base/test/bind.h"
#include "chrome/browser/prefs/browser_prefs.h"
#include "chrome/browser/sessions/exit_type_service.h"
#include "chrome/common/pref_names.h"
#include "chrome/test/base/testing_profile.h"
#include "components/prefs/pref_service.h"
#include "components/sync_preferences/testing_pref_service_syncable.h"
#include "content/public/test/browser_task_environment.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace {

constexpr char kRestorePending[] = "aux.crash_restore_pending";

// A profile whose last session crashed, as Aux's startup leaves it once it has
// restored that session without asking (startup_browser_creator_impl.cc).
std::unique_ptr<TestingProfile> ProfileRestoredAfterCrash() {
  auto prefs = std::make_unique<sync_preferences::TestingPrefServiceSyncable>();
  RegisterUserProfilePrefs(prefs->registry());
  prefs->SetString(prefs::kSessionExitType, "Crashed");
  prefs->SetBoolean(kRestorePending, true);
  TestingProfile::Builder builder;
  builder.SetPrefService(std::move(prefs));
  return builder.Build();
}

class AuxCrashRestoreTest : public testing::Test {
 private:
  content::BrowserTaskEnvironment task_environment_;
};

TEST_F(AuxCrashRestoreTest, QuitAfterTheRestoreIsNotACrash) {
  std::unique_ptr<TestingProfile> profile = ProfileRestoredAfterCrash();
  ExitTypeService* service =
      ExitTypeService::GetInstanceForProfile(profile.get());
  ASSERT_TRUE(service->waiting_for_user_to_ack_crash());
  // SessionService turns saving back on from this callback.
  bool saving_enabled = false;
  service->AddCrashAckCallback(
      base::BindLambdaForTesting([&] { saving_enabled = true; }));

  service->AcknowledgeAuxCrashRestore();
  EXPECT_FALSE(service->waiting_for_user_to_ack_crash());
  EXPECT_TRUE(saving_enabled);

  // What EndSession() writes on SIGTERM; a menu Quit writes kClean the same way.
  service->SetCurrentSessionExitType(ExitType::kForcedShutdown);
  EXPECT_EQ(profile->GetPrefs()->GetString(prefs::kSessionExitType),
            "SessionEnded");
  EXPECT_FALSE(profile->GetPrefs()->GetBoolean(kRestorePending));
}

TEST_F(AuxCrashRestoreTest, CrashSoonAfterTheRestoreAsksNextTime) {
  std::unique_ptr<TestingProfile> profile = ProfileRestoredAfterCrash();
  ExitTypeService::GetInstanceForProfile(profile.get())
      ->AcknowledgeAuxCrashRestore();

  // A crash writes nothing more, so the next launch finds both marks.
  EXPECT_EQ(profile->GetPrefs()->GetString(prefs::kSessionExitType), "Crashed");
  EXPECT_TRUE(profile->GetPrefs()->GetBoolean(kRestorePending));
}

TEST_F(AuxCrashRestoreTest, QuitBeforeTheAcknowledgementStaysACrash) {
  std::unique_ptr<TestingProfile> profile = ProfileRestoredAfterCrash();

  // The defect: a minute-late acknowledgement left every quick quit here.
  ExitTypeService::GetInstanceForProfile(profile.get())
      ->SetCurrentSessionExitType(ExitType::kForcedShutdown);
  EXPECT_EQ(profile->GetPrefs()->GetString(prefs::kSessionExitType), "Crashed");
  EXPECT_TRUE(profile->GetPrefs()->GetBoolean(kRestorePending));
}

}  // namespace
