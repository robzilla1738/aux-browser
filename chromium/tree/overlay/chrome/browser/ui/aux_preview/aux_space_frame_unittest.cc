// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_preview/aux_space_frame.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace aux::preview {
namespace {

TEST(AuxSpaceFrameTest, NoWindowOnScreen) {
  EXPECT_EQ(PickSpaceFrame({}, "Default", "work"), std::nullopt);
}

TEST(AuxSpaceFrameTest, CurrentSpaceStaysInItsWindow) {
  const std::vector<SpaceFrame> frames = {{"Default", "work", true}};
  EXPECT_EQ(PickSpaceFrame(frames, "Default", "work"), 0u);
}

TEST(AuxSpaceFrameTest, AnotherWindowShowingTheSpaceComesForward) {
  const std::vector<SpaceFrame> frames = {
      {"Default", "work", true}, {"Default", "home"}, {"Default", "reading"}};
  EXPECT_EQ(PickSpaceFrame(frames, "Default", "reading"), 2u);
}

TEST(AuxSpaceFrameTest, OtherSpaceOpensInTheWindowLittleAuxCameFrom) {
  const std::vector<SpaceFrame> frames = {{"Default", "home"}, {"Default", "work", true}};
  EXPECT_EQ(PickSpaceFrame(frames, "Default", "reading"), 1u);
}

TEST(AuxSpaceFrameTest, IsolatedSpaceOpensInTheWindowLittleAuxCameFrom) {
  // The isolated Space's own window is put away, so it isn't a frame; the
  // source window swaps it in.
  const std::vector<SpaceFrame> frames = {{"Default", "home"}, {"Default", "work", true}};
  EXPECT_EQ(PickSpaceFrame(frames, "Profile 3", "bank"), 1u);
}

TEST(AuxSpaceFrameTest, IsolatedSpaceShownElsewhereComesForward) {
  const std::vector<SpaceFrame> frames = {{"Default", "work", true}, {"Profile 3", "bank"}};
  EXPECT_EQ(PickSpaceFrame(frames, "Profile 3", "bank"), 1u);
}

TEST(AuxSpaceFrameTest, WithoutASourceTheWindowUsedLast) {
  const std::vector<SpaceFrame> frames = {{"Profile 3", "bank"}, {"Default", "home"}};
  EXPECT_EQ(PickSpaceFrame(frames, "Default", "work"), 0u);
}

TEST(AuxSpaceFrameTest, ASpaceIsKnownByItsGroupToo) {
  const std::vector<SpaceFrame> frames = {{"Default", "home", true}, {"Profile 3", "work"}};
  EXPECT_EQ(PickSpaceFrame(frames, "Default", "work"), 0u);
}

TEST(AuxSpaceFrameTest, TwoWindowsShowingTheSpacePreferTheSource) {
  const std::vector<SpaceFrame> frames = {{"Default", "work"}, {"Default", "work", true}};
  EXPECT_EQ(PickSpaceFrame(frames, "Default", "work"), 1u);
}

// "Open in <Space>" and ⌘O.

TEST(AuxSpaceFrameTest, OpenNamesNoSpaceWithNoWindowOnScreen) {
  EXPECT_EQ(NamedSpaceFrame({}), std::nullopt);
}

TEST(AuxSpaceFrameTest, OpenNamesTheSourceWindowsSpace) {
  const std::vector<SpaceFrame> frames = {{"Default", "home"}, {"Profile 3", "bank", true}};
  EXPECT_EQ(NamedSpaceFrame(frames), 1u);
}

TEST(AuxSpaceFrameTest, OpenWithoutASourceNamesTheWindowUsedLast) {
  // A link from another app: Little Aux has no source window.
  const std::vector<SpaceFrame> frames = {{"Profile 3", "bank"}, {"Default", "home"}};
  EXPECT_EQ(NamedSpaceFrame(frames), 0u);
}

TEST(AuxSpaceFrameTest, OpenWithItsSourcePutAwayNamesTheWindowOnScreen) {
  // The source window was put away behind an isolated Space's window, so it
  // is not a frame; the window that took its place is named.
  const std::vector<SpaceFrame> frames = {{"Profile 3", "bank"}};
  EXPECT_EQ(NamedSpaceFrame(frames), 0u);
}

TEST(AuxSpaceFrameTest, OpenSkipsAWindowShowingNoSpaceYet) {
  const std::vector<SpaceFrame> frames = {{"Default", "", true}, {"Default", "home"}};
  EXPECT_EQ(NamedSpaceFrame(frames), 1u);
}

TEST(AuxSpaceFrameTest, OpenNamesNoSpaceWhenNoWindowShowsOne) {
  const std::vector<SpaceFrame> frames = {{"Default", "", true}};
  EXPECT_EQ(NamedSpaceFrame(frames), std::nullopt);
}

TEST(AuxSpaceFrameTest, OpenGoesBackToTheWindowItNamed) {
  // What the button names, the same choice opens into.
  const std::vector<SpaceFrame> frames = {
      {"Default", "home"}, {"Default", "work", true}, {"Profile 3", "bank"}};
  const auto named = NamedSpaceFrame(frames);
  ASSERT_TRUE(named);
  EXPECT_EQ(PickSpaceFrame(frames, frames[*named].group, frames[*named].space), named);
}

}  // namespace
}  // namespace aux::preview
