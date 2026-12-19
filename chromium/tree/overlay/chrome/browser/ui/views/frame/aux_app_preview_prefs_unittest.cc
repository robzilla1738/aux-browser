// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_preview_prefs.h"

#include <memory>
#include <optional>
#include <set>
#include <string>

#include "base/values.h"
#include "components/prefs/testing_pref_service.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux::app_preview {
namespace {

base::DictValue Calendar(std::string id, std::string url) {
  return base::DictValue().Set("id", std::move(id)).Set("url", std::move(url)).Set("name", "");
}

std::unique_ptr<TestingPrefServiceSimple> NewProfile() {
  auto prefs = std::make_unique<TestingPrefServiceSimple>();
  RegisterProfilePrefs(prefs->registry());
  return prefs;
}

class AuxAppPreviewPrefsTest : public testing::Test {
 protected:
  AuxAppPreviewPrefsTest() { RegisterLocalStatePrefs(local_state_.registry()); }

  // What 757 left: previews off, one calendar by address, "work" turned off.
  void LeaveEarlierSettings() {
    local_state_.SetList(kCalendarsPref,
                         base::ListValue().Append(Calendar("a", "https://example.com/a.ics")));
    local_state_.SetList(kMacCalendarsOffPref, base::ListValue().Append("work"));
  }

  // One group's load under this build, its write landing on disk.
  bool Load(PrefService& profile, const std::string& group, std::optional<bool> legacy = {}) {
    UpdateSeed(local_state_, legacy, groups_);
    if (!TakeSeed(local_state_, group, group == "Default", profile))
      return false;
    SeedTaken(local_state_, group, group == "Default");
    return true;
  }

  bool SeedUnderWay() const { return local_state_.HasPrefPath(kSeedPref); }

  TestingPrefServiceSimple local_state_;
  std::set<std::string> groups_ = {"Default", "Profile 1"};
  std::unique_ptr<TestingPrefServiceSimple> main_ = NewProfile();
  std::unique_ptr<TestingPrefServiceSimple> isolated_ = NewProfile();
};

TEST_F(AuxAppPreviewPrefsTest, AGroupNotLoadedAtTheUpdateTakesTheSeedLater) {
  LeaveEarlierSettings();
  ASSERT_TRUE(Load(*main_, "Default", /*legacy=*/false));
  EXPECT_FALSE(main_->GetBoolean(kEnabledPref));
  EXPECT_EQ(main_->GetList(kCalendarsPref).size(), 1u);
  EXPECT_EQ(main_->GetList(kMacCalendarsOffPref), base::ListValue().Append("work"));
  // The addresses leave Local State once the main group has them; the seed
  // waits for the isolated Space.
  EXPECT_FALSE(local_state_.HasPrefPath(kCalendarsPref));
  EXPECT_TRUE(SeedUnderWay());

  // A later start: the isolated Space opens for the first time since.
  ASSERT_TRUE(Load(*isolated_, "Profile 1"));
  EXPECT_FALSE(isolated_->GetBoolean(kEnabledPref));
  EXPECT_EQ(isolated_->GetList(kMacCalendarsOffPref), base::ListValue().Append("work"));
  EXPECT_TRUE(isolated_->GetList(kCalendarsPref).empty());
  // Everyone has it: Local State keeps nothing.
  EXPECT_FALSE(SeedUnderWay());
  EXPECT_FALSE(local_state_.HasPrefPath(kMacCalendarsOffPref));

  // Taken once: the person's later choice stays.
  isolated_->SetBoolean(kEnabledPref, true);
  EXPECT_FALSE(Load(*isolated_, "Profile 1"));
  EXPECT_TRUE(isolated_->GetBoolean(kEnabledPref));
}

TEST_F(AuxAppPreviewPrefsTest, ASpaceMadeAfterTheUpdateStartsWithTheDefaults) {
  LeaveEarlierSettings();
  ASSERT_TRUE(Load(*main_, "Default", /*legacy=*/false));
  groups_.insert("Profile 2");
  auto added = NewProfile();
  EXPECT_FALSE(Load(*added, "Profile 2"));
  EXPECT_TRUE(added->GetBoolean(kEnabledPref));
  EXPECT_TRUE(added->GetList(kMacCalendarsOffPref).empty());
  EXPECT_TRUE(added->GetList(kCalendarsPref).empty());
}

TEST_F(AuxAppPreviewPrefsTest, AMoveCutBeforeTheProfileWriteLosesNothing) {
  LeaveEarlierSettings();
  UpdateSeed(local_state_, false, groups_);
  ASSERT_TRUE(TakeSeed(local_state_, "Default", true, *main_));
  // Quit before the profile's write landed: the next start reads a profile
  // that never had the seed, and Local State still holds all of it.
  auto reread = NewProfile();
  ASSERT_TRUE(local_state_.HasPrefPath(kCalendarsPref));
  ASSERT_TRUE(Load(*reread, "Default"));
  EXPECT_FALSE(reread->GetBoolean(kEnabledPref));
  EXPECT_EQ(reread->GetList(kCalendarsPref).size(), 1u);
  EXPECT_EQ(reread->GetList(kMacCalendarsOffPref), base::ListValue().Append("work"));
  EXPECT_FALSE(local_state_.HasPrefPath(kCalendarsPref));
}

TEST_F(AuxAppPreviewPrefsTest, AMoveCutAfterTheProfileWriteOnlyConfirms) {
  LeaveEarlierSettings();
  UpdateSeed(local_state_, false, groups_);
  ASSERT_TRUE(TakeSeed(local_state_, "Default", true, *main_));
  // Quit after the profile's write but before Local State's: the next start
  // finds the seed taken, writes nothing new and lets go.
  main_->SetBoolean(kEnabledPref, true);
  ASSERT_TRUE(Load(*main_, "Default"));
  EXPECT_TRUE(main_->GetBoolean(kEnabledPref));
  EXPECT_EQ(main_->GetList(kCalendarsPref).size(), 1u);
  EXPECT_EQ(main_->GetList(kMacCalendarsOffPref).size(), 1u);
  EXPECT_FALSE(local_state_.HasPrefPath(kCalendarsPref));
  EXPECT_TRUE(SeedUnderWay());  // Still waiting on the isolated Space.
}

TEST_F(AuxAppPreviewPrefsTest, JoinsWithTheProfilesOwnByAddress) {
  main_->SetList(kCalendarsPref, base::ListValue().Append(Calendar("own", "https://example.com/a.ics")));
  main_->SetList(kMacCalendarsOffPref, base::ListValue().Append("home"));
  LeaveEarlierSettings();
  local_state_.SetList(kCalendarsPref, base::ListValue()
                                           .Append(Calendar("a", "https://example.com/a.ics"))
                                           .Append(Calendar("b", "https://example.com/b.ics")));
  ASSERT_TRUE(Load(*main_, "Default", /*legacy=*/false));
  const auto& calendars = main_->GetList(kCalendarsPref);
  ASSERT_EQ(calendars.size(), 2u);
  EXPECT_EQ(*calendars[0].GetDict().FindString("id"), "own");
  EXPECT_EQ(*calendars[1].GetDict().FindString("id"), "b");
  EXPECT_EQ(main_->GetList(kMacCalendarsOffPref), base::ListValue().Append("home").Append("work"));
}

TEST_F(AuxAppPreviewPrefsTest, AnEarlierBuildRunAgainKeepsEachGroupsSwitch) {
  LeaveEarlierSettings();
  ASSERT_TRUE(Load(*main_, "Default", /*legacy=*/true));
  ASSERT_TRUE(Load(*isolated_, "Profile 1"));
  ASSERT_FALSE(SeedUnderWay());
  // Under the newer build, Work (the isolated Space) turns previews off.
  isolated_->SetBoolean(kEnabledPref, false);
  // 757 again: it records its switch, adds a calendar and turns one off.
  local_state_.SetList(kCalendarsPref,
                       base::ListValue().Append(Calendar("c", "https://example.com/c.ics")));
  local_state_.SetList(kMacCalendarsOffPref, base::ListValue().Append("home"));
  ASSERT_TRUE(Load(*main_, "Default", /*legacy=*/true));
  EXPECT_TRUE(main_->GetBoolean(kEnabledPref));
  EXPECT_EQ(main_->GetList(kCalendarsPref).size(), 2u);
  ASSERT_TRUE(Load(*isolated_, "Profile 1"));
  EXPECT_FALSE(isolated_->GetBoolean(kEnabledPref));
  EXPECT_EQ(isolated_->GetList(kMacCalendarsOffPref), base::ListValue().Append("work").Append("home"));
  EXPECT_FALSE(SeedUnderWay());
}

TEST_F(AuxAppPreviewPrefsTest, AGroupGoneFromTheMacEndsTheSeed) {
  LeaveEarlierSettings();
  ASSERT_TRUE(Load(*main_, "Default", /*legacy=*/false));
  ASSERT_TRUE(SeedUnderWay());
  groups_.erase("Profile 1");
  UpdateSeed(local_state_, std::nullopt, groups_);
  EXPECT_FALSE(SeedUnderWay());
  EXPECT_FALSE(local_state_.HasPrefPath(kMacCalendarsOffPref));
}

TEST_F(AuxAppPreviewPrefsTest, AFreshHomeHasNoSeed) {
  UpdateSeed(local_state_, std::nullopt, groups_);
  EXPECT_FALSE(SeedUnderWay());
  EXPECT_FALSE(TakeSeed(local_state_, "Default", true, *main_));
  EXPECT_TRUE(main_->GetBoolean(kEnabledPref));
  EXPECT_FALSE(main_->HasPrefPath(kEnabledPref));
}

}  // namespace
}  // namespace aux::app_preview
