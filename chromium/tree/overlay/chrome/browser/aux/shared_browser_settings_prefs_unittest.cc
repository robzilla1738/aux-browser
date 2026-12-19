// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/shared_browser_settings_prefs.h"

#include <memory>

#include "base/functional/bind.h"
#include "base/values.h"
#include "components/prefs/pref_change_registrar.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/testing_pref_service.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux::shared_browser_settings {
namespace {

constexpr char kVerticalTabsPref[] = "vertical_tabs.enabled";

std::unique_ptr<TestingPrefServiceSimple> NewProfilePrefs() {
  auto prefs = std::make_unique<TestingPrefServiceSimple>();
  prefs->registry()->RegisterBooleanPref(kVerticalTabsPref, true);
  return prefs;
}

class SharedVerticalTabsPrefsTest : public testing::Test {
 protected:
  SharedVerticalTabsPrefsTest() {
    local_state_.registry()->RegisterDictionaryPref(kSharedBrowserSettingsPref);
  }

  void ApplyCanonical(PrefService& profile_prefs) {
    ApplySharedVerticalTabs(local_state_.GetDict(kSharedBrowserSettingsPref),
                            profile_prefs, kVerticalTabsPref);
  }

  TestingPrefServiceSimple local_state_;
};

TEST_F(SharedVerticalTabsPrefsTest,
       ToggleViaProfilePrefPersistsAcrossFullQuit) {
  // Prior session left horizontal tabs in Local State.
  local_state_.SetDict(kSharedBrowserSettingsPref,
                       base::DictValue()
                           .Set(kSharedVersionKey, 1)
                           .Set(kSharedVerticalTabsKey, false));

  auto profile_a = NewProfilePrefs();
  ApplyCanonical(*profile_a);
  EXPECT_FALSE(profile_a->GetBoolean(kVerticalTabsPref));

  // Mirror SharedBrowserSettingsService::WatchSimplePrefs observing direct
  // writes (View menu, tab strip context menu, shortcut).
  PrefChangeRegistrar registrar;
  registrar.Init(profile_a.get());
  registrar.Add(kVerticalTabsPref, base::BindRepeating([](PrefService* profile,
                                                          PrefService* local) {
                  RecordSharedVerticalTabs(*profile, kVerticalTabsPref, *local);
                },
                profile_a.get(), &local_state_));

  // User switches to vertical tabs via View menu / tab strip context menu.
  profile_a->SetBoolean(kVerticalTabsPref, true);
  EXPECT_EQ(local_state_.GetDict(kSharedBrowserSettingsPref)
                .FindBool(kSharedVerticalTabsKey),
            true);

  // Full quit & reopen: a newly loaded profile applies canonical Local State
  // and stays vertical instead of reverting to horizontal.
  auto reopened_vertical = NewProfilePrefs();
  ApplyCanonical(*reopened_vertical);
  EXPECT_TRUE(reopened_vertical->GetBoolean(kVerticalTabsPref));

  // User switches back to horizontal via View menu: full quit & reopen stays
  // horizontal too.
  PrefChangeRegistrar reopened_registrar;
  reopened_registrar.Init(reopened_vertical.get());
  reopened_registrar.Add(
      kVerticalTabsPref,
      base::BindRepeating([](PrefService* profile, PrefService* local) {
        RecordSharedVerticalTabs(*profile, kVerticalTabsPref, *local);
      },
      reopened_vertical.get(), &local_state_));

  reopened_vertical->SetBoolean(kVerticalTabsPref, false);
  EXPECT_EQ(local_state_.GetDict(kSharedBrowserSettingsPref)
                .FindBool(kSharedVerticalTabsKey),
            false);

  auto reopened_horizontal = NewProfilePrefs();
  ApplyCanonical(*reopened_horizontal);
  EXPECT_FALSE(reopened_horizontal->GetBoolean(kVerticalTabsPref));
}

TEST_F(SharedVerticalTabsPrefsTest, MirrorsToOtherSpacesWithoutFeedbackLoop) {
  auto space_a = NewProfilePrefs();
  auto space_b = NewProfilePrefs();

  int local_state_writes = 0;
  PrefChangeRegistrar local_watcher;
  local_watcher.Init(&local_state_);
  local_watcher.Add(kSharedBrowserSettingsPref,
                    base::BindRepeating(
                        [](int* count) { ++(*count); }, &local_state_writes));

  PrefChangeRegistrar watch_a;
  PrefChangeRegistrar watch_b;
  auto on_change = [&](PrefService* source, PrefService* other) {
    if (RecordSharedVerticalTabs(*source, kVerticalTabsPref, local_state_)) {
      ApplyCanonical(*other);
    }
  };
  watch_a.Init(space_a.get());
  watch_a.Add(kVerticalTabsPref,
              base::BindRepeating(
                  [](decltype(on_change)* fn, PrefService* a, PrefService* b) {
                    (*fn)(a, b);
                  },
                  &on_change, space_a.get(), space_b.get()));
  watch_b.Init(space_b.get());
  watch_b.Add(kVerticalTabsPref,
              base::BindRepeating(
                  [](decltype(on_change)* fn, PrefService* a, PrefService* b) {
                    (*fn)(a, b);
                  },
                  &on_change, space_b.get(), space_a.get()));

  space_a->SetBoolean(kVerticalTabsPref, false);
  EXPECT_FALSE(space_b->GetBoolean(kVerticalTabsPref));
  EXPECT_EQ(local_state_writes, 1);

  space_b->SetBoolean(kVerticalTabsPref, true);
  EXPECT_TRUE(space_a->GetBoolean(kVerticalTabsPref));
  EXPECT_EQ(local_state_writes, 2);
}

TEST_F(SharedVerticalTabsPrefsTest, ManagedPrefDoesNotOverwriteCanonical) {
  local_state_.SetDict(kSharedBrowserSettingsPref,
                       base::DictValue()
                           .Set(kSharedVersionKey, 1)
                           .Set(kSharedVerticalTabsKey, true));

  auto managed_profile = NewProfilePrefs();
  managed_profile->SetManagedPref(kVerticalTabsPref, base::Value(false));

  EXPECT_FALSE(RecordSharedVerticalTabs(*managed_profile, kVerticalTabsPref,
                                        local_state_));
  EXPECT_EQ(local_state_.GetDict(kSharedBrowserSettingsPref)
                .FindBool(kSharedVerticalTabsKey),
            true);

  ApplyCanonical(*managed_profile);
  EXPECT_FALSE(managed_profile->GetBoolean(kVerticalTabsPref));
}

TEST_F(SharedVerticalTabsPrefsTest, CaptureFromDefaultSeedsOnceOnly) {
  auto default_profile = NewProfilePrefs();
  default_profile->SetBoolean(kVerticalTabsPref, false);

  base::DictValue shared;
  CaptureSharedVerticalTabs(*default_profile, kVerticalTabsPref, shared);
  EXPECT_EQ(shared.FindBool(kSharedVerticalTabsKey), false);
  local_state_.SetDict(kSharedBrowserSettingsPref, std::move(shared));

  // User later switches to vertical; a subsequent Default capture must not
  // clobber that explicit canonical choice.
  auto active_profile = NewProfilePrefs();
  active_profile->SetBoolean(kVerticalTabsPref, true);
  EXPECT_TRUE(RecordSharedVerticalTabs(*active_profile, kVerticalTabsPref,
                                       local_state_));

  base::DictValue existing =
      local_state_.GetDict(kSharedBrowserSettingsPref).Clone();
  CaptureSharedVerticalTabs(*default_profile, kVerticalTabsPref, existing);
  EXPECT_EQ(existing.FindBool(kSharedVerticalTabsKey), true);
}

}  // namespace
}  // namespace aux::shared_browser_settings
