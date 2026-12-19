// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/themes/aux_space_theme_scheme.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux_theme {
namespace {

// Auto in Edit Space Theme, or a Space theme saved without a scheme by an
// earlier build, follows the system appearance.
TEST(AuxSpaceThemeScheme, MissingSchemeIsSystem) {
  auto tokens = WithExplicitSpaceScheme(
      base::DictValue().Set("version", 1).Set("tint", "#336699"));
  ASSERT_TRUE(tokens.FindString("scheme"));
  EXPECT_EQ(*tokens.FindString("scheme"), "system");
  EXPECT_EQ(*tokens.FindString("tint"), "#336699");
}

TEST(AuxSpaceThemeScheme, ChosenSchemeIsKept) {
  for (const char* scheme : {"system", "light", "dark"}) {
    auto tokens = WithExplicitSpaceScheme(
        base::DictValue().Set("version", 1).Set("scheme", scheme));
    EXPECT_EQ(*tokens.FindString("scheme"), scheme);
  }
}

}  // namespace
}  // namespace aux_theme
