// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/aux_keyboard_shortcut_parser.h"

#include <string>
#include <string_view>
#include <vector>

#include "base/values.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

constexpr int kSmartCopy = 34166;
constexpr int kCopyUrl = 34071;
constexpr int kNewTab = 34014;
constexpr int kRemoved = 99999;

bool Known(int command) {
  return command != kRemoved;
}

// Copy URL had ⇧⌘C by default before Smart Copy took it.
constexpr RetiredDefault kRetired[] = {{kCopyUrl, "Command+Shift+C"}};

std::string_view SmartCopyDefault(const base::DictValue& saved) {
  return DefaultUnlessSaved("Command+Shift+C", kSmartCopy, saved, Known,
                            kRetired);
}

std::string DefaultOf(int command) {
  return command == kSmartCopy ? "Command+Shift+C"
         : command == kNewTab  ? "Command+T"
                               : "";
}

TEST(AuxKeyboardShortcutParserTest, DefaultKeepsItsChordWhenNothingSavedUsesIt) {
  base::DictValue saved;
  saved.Set("34014", "Command+Shift+N");
  EXPECT_EQ(SmartCopyDefault(saved),
            "Command+Shift+C");
}

// Someone cleared Copy URL and gave ⇧⌘C to New Tab before Smart Copy came with
// ⇧⌘C: New Tab keeps it and Smart Copy starts without a shortcut.
TEST(AuxKeyboardShortcutParserTest, DefaultGivesWayToAChordSavedForAnother) {
  base::DictValue saved;
  saved.Set("34071", "");
  saved.Set("34014", "Command+Shift+C");
  EXPECT_EQ(SmartCopyDefault(saved),
            "");
  // Written another way, the same chord is still the same keys.
  saved.Set("34014", "Shift+Command+C");
  EXPECT_EQ(SmartCopyDefault(saved),
            "");
}

TEST(AuxKeyboardShortcutParserTest, OnlyAnotherKnownCommandsChordCounts) {
  base::DictValue saved;
  // The command's own saved chord is its override, not a rival.
  saved.Set("34166", "Command+Shift+C");
  // A command this build no longer has, and entries that aren't shortcuts.
  saved.Set("99999", "Command+Shift+C");
  saved.Set("space-target-34140", base::DictValue().Set("group", "g"));
  EXPECT_EQ(SmartCopyDefault(saved),
            "Command+Shift+C");
}

// Someone turned off Copy URL's ⇧⌘C before Smart Copy came with it: the keys
// stay free, and Smart Copy starts without a shortcut.
TEST(AuxKeyboardShortcutParserTest, ARetiredDefaultTheUserClearedStaysFree) {
  base::DictValue saved;
  saved.Set("34071", "");
  EXPECT_EQ(SmartCopyDefault(saved), "");
  // Copy URL moved to other keys, or never changed: Smart Copy has ⇧⌘C.
  saved.Set("34071", "Command+Alt+C");
  EXPECT_EQ(SmartCopyDefault(saved), "Command+Shift+C");
  EXPECT_EQ(SmartCopyDefault(base::DictValue()), "Command+Shift+C");
  // Another command's default isn't the retired chord, so it's unaffected.
  saved.Set("34071", "");
  EXPECT_EQ(DefaultUnlessSaved("Command+T", kNewTab, saved, Known, kRetired),
            "Command+T");
}

// Saving any other shortcut drops Copy URL's empty entry, which matches its
// default today, so Smart Copy saves its own empty entry to keep ⇧⌘C free.
TEST(AuxKeyboardShortcutParserTest, AnImportKeepsARetiredChordFree) {
  const int commands[] = {kCopyUrl, kSmartCopy, kNewTab};
  base::DictValue saved;
  saved.Set("34071", "");
  base::DictValue mappings = saved.Clone();
  mappings.Set("34014", "Command+Shift+T");
  base::DictValue normalized;
  normalized.Set("34014", "Command+Shift+T");
  EXPECT_EQ(CommandsKeepingRetiredChordsFree(saved, mappings, normalized,
                                             commands, DefaultOf, kRetired),
            std::vector<int>{kSmartCopy});

  // The import gives Smart Copy its own chord: that's the user's choice.
  mappings.Set("34166", "Command+Shift+C");
  EXPECT_TRUE(CommandsKeepingRetiredChordsFree(saved, mappings, normalized,
                                               commands, DefaultOf, kRetired)
                  .empty());
}

TEST(AuxKeyboardShortcutParserTest, OnlyAClearFromBeforeIsKeptFree) {
  const int commands[] = {kCopyUrl, kSmartCopy, kNewTab};
  base::DictValue normalized;
  // Reset all: the table leaves the clear out.
  base::DictValue saved;
  saved.Set("34071", "");
  EXPECT_TRUE(CommandsKeepingRetiredChordsFree(saved, base::DictValue(),
                                               normalized, commands,
                                               DefaultOf, kRetired)
                  .empty());
  // An older exported file with Copy URL cleared, on a profile that never set
  // it: the keys stay free.
  base::DictValue file;
  file.Set("34071", "");
  EXPECT_EQ(CommandsKeepingRetiredChordsFree(base::DictValue(), file,
                                             normalized, commands, DefaultOf,
                                             kRetired),
            std::vector<int>{kSmartCopy});
  // Copy URL cleared today, after it had other keys: ⇧⌘C stays Smart Copy's.
  saved.Set("34071", "Command+Alt+C");
  base::DictValue mappings;
  mappings.Set("34071", "");
  EXPECT_TRUE(CommandsKeepingRetiredChordsFree(saved, mappings, normalized,
                                               commands, DefaultOf, kRetired)
                  .empty());
}

TEST(AuxKeyboardShortcutParserTest, ACommandWithoutADefaultStaysWithout) {
  base::DictValue saved;
  saved.Set("34014", "Command+Shift+C");
  EXPECT_EQ(DefaultUnlessSaved("", kCopyUrl, saved, Known, kRetired), "");
  EXPECT_EQ(DefaultUnlessSaved("Command+T", kNewTab, saved, Known, kRetired),
            "Command+T");
}

TEST(AuxKeyboardShortcutParserTest, RemapSpaceShortcutOverridesRetargetsOnlyMatchingSpace) {
  base::DictValue overrides;
  overrides.Set("34140", "Ctrl+1");
  overrides.Set("space-target-34140",
                base::DictValue().Set("group", "Default").Set("id", "space-old"));
  overrides.Set("34141", "Ctrl+2");
  overrides.Set("space-target-34141",
                base::DictValue().Set("group", "Default").Set("id", "space-other"));
  overrides.Set("space-target-34142",
                base::DictValue().Set("group", "Profile 2").Set("id", "space-old"));

  EXPECT_TRUE(RemapSpaceShortcutOverrides(overrides, "Default", "space-old",
                                          "Profile 3", "space-new"));
  const auto* remapped = overrides.FindDict("space-target-34140");
  ASSERT_NE(remapped, nullptr);
  EXPECT_EQ(*remapped->FindString("group"), "Profile 3");
  EXPECT_EQ(*remapped->FindString("id"), "space-new");
  EXPECT_EQ(*overrides.FindString("34140"), "Ctrl+1");

  const auto* other = overrides.FindDict("space-target-34141");
  ASSERT_NE(other, nullptr);
  EXPECT_EQ(*other->FindString("group"), "Default");
  EXPECT_EQ(*other->FindString("id"), "space-other");

  const auto* other_group = overrides.FindDict("space-target-34142");
  ASSERT_NE(other_group, nullptr);
  EXPECT_EQ(*other_group->FindString("group"), "Profile 2");
  EXPECT_EQ(*other_group->FindString("id"), "space-old");

  // Running again with no remaining match returns false.
  EXPECT_FALSE(RemapSpaceShortcutOverrides(overrides, "Default", "space-old",
                                           "Profile 3", "space-new"));
}

}  // namespace
}  // namespace aux
