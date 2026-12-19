// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_capture_style.h"

#include "base/values.h"
#include "components/prefs/testing_pref_service.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/gfx/geometry/size.h"

namespace aux::capture_style {
namespace {

SkBitmap Solid(int width, int height, SkColor color) {
  SkBitmap bitmap;
  bitmap.allocN32Pixels(width, height);
  bitmap.eraseColor(color);
  return bitmap;
}

TEST(AuxCaptureStyleTest, DefaultsArePlain) {
  const Style style;
  EXPECT_TRUE(style.IsPlain());
  EXPECT_TRUE(style.IsOpaque());
  EXPECT_EQ(FromDict(base::DictValue()), style);
}

TEST(AuxCaptureStyleTest, DictRoundTrips) {
  Style style;
  style.padding = 48;
  style.radius = 12;
  style.background = Background::kBackdrop;
  style.backdrop = Backdrop::kDusk;
  style.color = SkColorSetRGB(0x12, 0xAB, 0xEF);
  style.shadow = false;
  const base::DictValue dict = ToDict(style);
  EXPECT_EQ(*dict.FindString("background"), "backdrop");
  EXPECT_EQ(*dict.FindString("backdrop"), "dusk");
  EXPECT_EQ(*dict.FindString("color"), "#12ABEF");
  EXPECT_EQ(FromDict(dict), style);
}

TEST(AuxCaptureStyleTest, StoredValuesAreHeldToTheirRanges) {
  const Style style = FromDict(base::DictValue()
                                   .Set("padding", 999)
                                   .Set("radius", -4)
                                   .Set("background", "plaid")
                                   .Set("color", "red")
                                   .Set("backdrop", "storm")
                                   .Set("shadow", "yes"));
  EXPECT_EQ(style.padding, kMostPadding);
  EXPECT_EQ(style.radius, 0);
  EXPECT_EQ(style.background, Style().background);
  EXPECT_EQ(style.color, Style().color);
  EXPECT_EQ(style.backdrop, Style().backdrop);
  EXPECT_TRUE(style.shadow);
}

TEST(AuxCaptureStyleTest, ApplyMergesAChange) {
  const auto style = Apply(Style(), base::DictValue()
                                        .Set("padding", 32)
                                        .Set("background", "color")
                                        .Set("color", "#000000"));
  ASSERT_TRUE(style.has_value());
  EXPECT_EQ(style->padding, 32);
  EXPECT_EQ(style->radius, 0);
  EXPECT_EQ(style->background, Background::kColor);
  EXPECT_EQ(style->color, SK_ColorBLACK);
}

TEST(AuxCaptureStyleTest, ApplyRefusesWhatItCannotStore) {
  const base::ListValue changes =
      base::ListValue()
          .Append(base::DictValue().Set("padding", 2.5))
          .Append(base::DictValue().Set("padding", -1))
      .Append(base::DictValue().Set("radius", kMostRadius + 1))
      .Append(base::DictValue().Set("background", "plaid"))
      .Append(base::DictValue().Set("color", "#12345"))
      .Append(base::DictValue().Set("backdrop", 3))
      .Append(base::DictValue().Set("shadow", "yes"))
      .Append(base::DictValue().Set("format", "jpeg"));
  for (const base::Value& change : changes) {
    EXPECT_FALSE(Apply(Style(), change.GetDict()).has_value())
        << change.DebugString();
  }
}

TEST(AuxCaptureStyleTest, ReadsWhatItWrote) {
  TestingPrefServiceSimple local_state;
  RegisterLocalStatePrefs(local_state.registry());
  EXPECT_EQ(Read(local_state), Style());
  Style style;
  style.padding = 64;
  style.background = Background::kSpace;
  Write(style, local_state);
  EXPECT_EQ(Read(local_state), style);
}

TEST(AuxCaptureStyleTest, ABackgroundChosenOnTheCardGetsRoomToShow) {
  // Plain defaults: Aux's room and corners, for every background, see-through
  // too.
  for (Background background : {Background::kNone, Background::kSpace}) {
    const Style style = WithBackground(Style(), background, Backdrop::kSea);
    EXPECT_FALSE(style.IsPlain());
    EXPECT_GT(style.padding, 0);
    EXPECT_GT(style.radius, 0);
    EXPECT_EQ(style.background, background);
  }
  // Rounded corners alone, see-through: that style again, not a frame.
  Style rounded;
  rounded.radius = 12;
  EXPECT_EQ(WithBackground(rounded, Background::kNone, Backdrop::kMist),
            rounded);
  // The defaults' own room and shadow stay.
  Style roomy;
  roomy.padding = 24;
  roomy.shadow = false;
  const Style chosen = WithBackground(roomy, Background::kColor, Backdrop::kMist);
  EXPECT_EQ(chosen.padding, 24);
  EXPECT_EQ(chosen.radius, 0);
  EXPECT_FALSE(chosen.shadow);
}

TEST(AuxCaptureStyleTest, TheDefaultsOwnBackgroundIsTheDefaults) {
  // Whatever the defaults' backdrop, choosing their own background on the
  // card gives the defaults, so the card marks that swatch as chosen.
  Style defaults;
  defaults.padding = 32;
  defaults.radius = 8;
  defaults.backdrop = Backdrop::kSea;
  for (Background background :
       {Background::kNone, Background::kSpace, Background::kColor}) {
    defaults.background = background;
    EXPECT_EQ(WithBackground(defaults, background, Backdrop::kMist), defaults);
  }
  defaults.background = Background::kBackdrop;
  EXPECT_EQ(WithBackground(defaults, Background::kBackdrop, Backdrop::kSea),
            defaults);
  EXPECT_EQ(
      WithBackground(defaults, Background::kBackdrop, Backdrop::kDusk).backdrop,
      Backdrop::kDusk);
}

TEST(AuxCaptureStyleTest, FramedSizeCountsPixels) {
  Style style;
  style.padding = 10;
  EXPECT_EQ(FramedSize(gfx::Size(100, 50), style, 2.f), gfx::Size(140, 90));
  EXPECT_EQ(FramedSize(gfx::Size(100, 50), Style(), 2.f), gfx::Size(100, 50));
}

TEST(AuxCaptureStyleTest, FramePaintsTheRoomAndKeepsThePicture) {
  Style style;
  style.padding = 4;
  style.background = Background::kColor;
  style.color = SK_ColorBLUE;
  style.shadow = false;
  const SkBitmap framed = Frame(Solid(10, 10, SK_ColorRED), style,
                                FillOf(style, SK_ColorTRANSPARENT, SkBitmap()), 1.f);
  ASSERT_EQ(framed.width(), 18);
  ASSERT_EQ(framed.height(), 18);
  EXPECT_EQ(framed.getColor(0, 0), SK_ColorBLUE);
  EXPECT_EQ(framed.getColor(9, 9), SK_ColorRED);
}

TEST(AuxCaptureStyleTest, NoBackgroundLeavesTheRoomSeeThrough) {
  Style style;
  style.padding = 4;
  style.radius = 4;
  const SkBitmap framed = Frame(Solid(10, 10, SK_ColorRED), style,
                                FillOf(style, SK_ColorTRANSPARENT, SkBitmap()), 1.f);
  EXPECT_FALSE(style.IsOpaque());
  EXPECT_EQ(SkColorGetA(framed.getColor(0, framed.height() - 1)), 0u);
  EXPECT_EQ(framed.getColor(9, 9), SK_ColorRED);
}

TEST(AuxCaptureStyleTest, CornersAreCutFromThePicture) {
  Style style;
  style.radius = 5;
  const SkBitmap framed = Frame(Solid(20, 20, SK_ColorRED), style,
                                FillOf(style, SK_ColorTRANSPARENT, SkBitmap()), 1.f);
  ASSERT_EQ(framed.width(), 20);
  EXPECT_EQ(SkColorGetA(framed.getColor(0, 0)), 0u);
  EXPECT_EQ(framed.getColor(10, 10), SK_ColorRED);
}

TEST(AuxCaptureStyleTest, TheSpaceThemeWithoutLightIsTheWindowsShade) {
  // An opaque style: the room is the Space's shade, never left empty (an
  // empty room in an opaque PNG comes out black).
  Style style;
  style.padding = 4;
  style.background = Background::kSpace;
  style.shadow = false;
  const SkColor shade = SkColorSetRGB(0x2A, 0x24, 0x4F);
  const SkBitmap framed = Frame(Solid(10, 10, SK_ColorRED), style,
                                FillOf(style, shade, SkBitmap()), 1.f);
  EXPECT_TRUE(style.IsOpaque());
  EXPECT_EQ(framed.getColor(0, 0), shade);
  EXPECT_EQ(framed.getColor(9, 9), SK_ColorRED);
}

TEST(AuxCaptureStyleTest, ThePreviewIsTheFramedPictureSmaller) {
  Style style;
  style.padding = 10;
  style.background = Background::kColor;
  style.color = SK_ColorBLUE;
  style.shadow = false;
  const Fill fill = FillOf(style, SK_ColorTRANSPARENT, SkBitmap());
  // A 100 x 100 picture framed at 2 pixels a point is 140 across; drawn 70
  // across from a copy half its size, the room is 10 and the picture 50.
  const SkBitmap preview =
      FramePreview(Solid(50, 50, SK_ColorRED), gfx::Size(100, 100), style,
                   fill, 2.f, /*width=*/70, /*height=*/200);
  ASSERT_EQ(preview.width(), 70);
  ASSERT_EQ(preview.height(), 70);
  EXPECT_EQ(preview.getColor(4, 4), SK_ColorBLUE);
  EXPECT_EQ(preview.getColor(35, 35), SK_ColorRED);
  EXPECT_EQ(preview.getColor(65, 65), SK_ColorBLUE);

  // Cut to its top, from the top rows alone; never wider than the framed
  // picture.
  const SkBitmap top =
      FramePreview(Solid(100, 30, SK_ColorRED), gfx::Size(100, 400), style,
                   fill, 2.f, /*width=*/500, /*height=*/50);
  ASSERT_EQ(top.width(), 140);
  ASSERT_EQ(top.height(), 50);
  EXPECT_EQ(top.getColor(5, 5), SK_ColorBLUE);
  EXPECT_EQ(top.getColor(70, 30), SK_ColorRED);
}

TEST(AuxCaptureStyleTest, APlainPreviewIsThePictureSmaller) {
  const SkBitmap preview =
      FramePreview(Solid(40, 40, SK_ColorRED), gfx::Size(80, 80), Style(),
                   Fill(), 2.f, /*width=*/40, /*height=*/100);
  ASSERT_EQ(preview.width(), 40);
  ASSERT_EQ(preview.height(), 40);
  EXPECT_EQ(preview.getColor(0, 0), SK_ColorRED);
}

TEST(AuxCaptureStyleTest, APlainStyleGivesThePictureBack) {
  const SkBitmap picture = Solid(3, 3, SK_ColorRED);
  const SkBitmap framed = Frame(picture, Style(), Fill(), 2.f);
  EXPECT_EQ(framed.getPixels(), picture.getPixels());
}

}  // namespace
}  // namespace aux::capture_style
