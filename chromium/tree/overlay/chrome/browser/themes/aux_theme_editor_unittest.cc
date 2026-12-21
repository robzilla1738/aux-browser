// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/themes/aux_theme_editor.h"

#include <string>
#include <string_view>

#include "base/values.h"
#include "chrome/browser/themes/aux_space_theme_scheme.h"
#include "chrome/browser/themes/aux_theme_presets.h"
#include "chrome/browser/themes/theme_properties.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/test/base/testing_profile.h"
#include "components/prefs/pref_service.h"
#include "components/prefs/scoped_user_pref_update.h"
#include "content/public/test/browser_task_environment.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/gfx/color_palette.h"
#include "ui/gfx/color_utils.h"

namespace aux_theme {
namespace {

constexpr char kSpace[] = "space-a";
constexpr char kOther[] = "space-b";
// A Space with no theme of its own: it shows the profile theme.
constexpr char kPlain[] = "space-c";
// Where a window's picker or new-Space sheet previews: that window alone.
constexpr char kWindowScope[] = "window-preview-1";
constexpr char kSettings[] = "settings-document";

base::DictValue Theme(std::string_view tint) {
  return base::DictValue()
      .Set("version", 1)
      .Set("tint", tint)
      .Set("tintStrength", 0.4)
      .Set("scheme", "dark");
}

// A profile theme: no mode of its own, so it leaves Light/Dark as it is.
base::DictValue ProfileTheme(std::string_view tint) {
  return base::DictValue().Set("version", 1).Set("tint", tint).Set("tintStrength", 0.4);
}

std::string Tint(const base::DictValue& tokens) {
  const auto* tint = tokens.FindString("tint");
  return tint ? *tint : std::string();
}

// The native picker's sequence against the editor: it reads the saved theme
// of its scope when it opens, previews every change, and on Save compares
// that scope's saved theme with what it opened on before writing.
class AuxThemeEditorTest : public testing::Test {
 protected:
  void SetUp() override {
    ASSERT_TRUE(IsAvailable(profile()));
    ASSERT_TRUE(SaveTokens(profile(), kSpace, Theme("#204060")));
  }
  Profile* profile() { return &profile_; }
  std::string Revision() { return *GetState(profile()).FindString("revision"); }
  bool Previewing() { return *GetState(profile()).FindBool("previewing"); }

  content::BrowserTaskEnvironment task_environment_;
  TestingProfile profile_;
};

// The theme picker must keep displaying changes across successive edits.
// Organization Sync re-applies every Space each minute; each write, even of
// the same theme, ended the preview and refused every later one.
TEST_F(AuxThemeEditorTest, APreviewOutlivesWritesThatLeaveItsSpaceAsItWas) {
  const auto opened = GetTokens(profile(), kSpace);
  const auto revision = Revision();
  ASSERT_TRUE(PreviewTokens(profile(), kSpace, Theme("#AA0000")));

  // Another Space changes, and Sync upserts this one with what it has.
  ASSERT_TRUE(SaveTokens(profile(), kOther, Theme("#00AA00")));
  ASSERT_TRUE(SaveTokens(profile(), kSpace, Theme("#204060")));
  ASSERT_TRUE(SaveTokens(profile(), kOther, Theme("#00AA00")));

  EXPECT_TRUE(IsPreviewing(profile(), kSpace));
  EXPECT_EQ(SpaceColor(profile(), kSpace), SkColorSetRGB(0xAA, 0, 0));
  // Neither is a conflict for the picker, nor for Settings' editor.
  EXPECT_EQ(GetTokens(profile(), kSpace), opened);
  EXPECT_EQ(Revision(), revision);

  // The next change shows, and Save stores it.
  ASSERT_TRUE(PreviewTokens(profile(), kSpace, Theme("#0000AA")));
  EXPECT_TRUE(IsPreviewing(profile(), kSpace));
  EXPECT_EQ(SpaceColor(profile(), kSpace), SkColorSetRGB(0, 0, 0xAA));
  EXPECT_EQ(GetTokens(profile(), kSpace), opened);
  ASSERT_TRUE(SaveTokens(profile(), kSpace, Theme("#0000AA")));
  // Saving over the previewed Space ends its preview: the saved theme shows.
  EXPECT_FALSE(IsPreviewing(profile(), kSpace));
  EXPECT_EQ(Tint(GetTokens(profile(), kSpace)), "#0000AA");
  EXPECT_EQ(SpaceColor(profile(), kSpace), SkColorSetRGB(0, 0, 0xAA));
}

// The picker previews in its window's scope while it edits kSpace. Sync
// re-saving kSpace as it is, and changing or removing other Spaces, leaves
// that preview and what the picker's Save compares with as they were.
TEST_F(AuxThemeEditorTest, SyncWritesLeaveAWindowsPickerPreview) {
  ASSERT_TRUE(SaveTokens(profile(), kOther, Theme("#00AA00")));
  const auto opened = GetTokens(profile(), kSpace);
  ASSERT_TRUE(PreviewTokens(profile(), kWindowScope, Theme("#AA0000")));
  ASSERT_TRUE(SaveTokens(profile(), kSpace, Theme("#204060")));
  ASSERT_TRUE(SaveTokens(profile(), kOther, Theme("#606060")));
  ASSERT_TRUE(SaveTokens(profile(), kOther, std::nullopt));
  EXPECT_TRUE(IsPreviewing(profile(), kWindowScope));
  EXPECT_EQ(SpaceColor(profile(), kWindowScope), SkColorSetRGB(0xAA, 0, 0));
  EXPECT_EQ(GetTokens(profile(), kSpace), opened);
  // Saving its Space doesn't end the window's preview: the picker ends its own.
  ASSERT_TRUE(SaveTokens(profile(), kSpace, Theme("#AA0000")));
  EXPECT_TRUE(IsPreviewing(profile(), kWindowScope));
  EndPreview(profile(), kWindowScope);
  EXPECT_FALSE(IsPreviewing(profile(), kWindowScope));
}

// The new-Space sheet previews its draft in the window's scope, saves it as
// the new Space's theme, and ends its own preview (AuxSpaceCreateView::
// Created): the window is left showing the new Space, not the draft.
TEST_F(AuxThemeEditorTest, CreatingASpaceLeavesNoPreview) {
  constexpr char kCreated[] = "space-new";
  const auto draft = Theme("#AA0000");
  ASSERT_TRUE(PreviewTokens(profile(), kWindowScope, draft));
  ASSERT_TRUE(SaveTokens(profile(), kCreated, draft.Clone()));
  EndPreview(profile(), kWindowScope);
  EXPECT_FALSE(IsPreviewing(profile(), kWindowScope));
  EXPECT_FALSE(Previewing());
  EXPECT_TRUE(HasSpaceTheme(profile(), kCreated));
  EXPECT_EQ(Tint(GetTokens(profile(), kCreated)), "#AA0000");
  EXPECT_EQ(SpaceColor(profile(), kCreated), SkColorSetRGB(0xAA, 0, 0));
}

// Ending a preview by its scope leaves one another window or Settings shows.
TEST_F(AuxThemeEditorTest, EndingAScopesPreviewLeavesAnothers) {
  ASSERT_TRUE(PreviewTokens(profile(), kSpace, Theme("#AA0000")));
  EndPreview(profile(), kWindowScope);
  EXPECT_TRUE(IsPreviewing(profile(), kSpace));
  EndPreview(profile(), kSpace);
  EXPECT_FALSE(IsPreviewing(profile(), kSpace));
}

TEST_F(AuxThemeEditorTest, ARealChangeToTheSpaceIsStillAConflict) {
  const auto opened = GetTokens(profile(), kSpace);
  ASSERT_TRUE(PreviewTokens(profile(), kSpace, Theme("#AA0000")));
  // Another Mac changed this Space's theme.
  ASSERT_TRUE(SaveTokens(profile(), kSpace, Theme("#606060")));
  // What was previewed over is gone, and the picker's Save shows "changed
  // elsewhere" instead of writing over it.
  EXPECT_FALSE(IsPreviewing(profile(), kSpace));
  EXPECT_NE(GetTokens(profile(), kSpace), opened);
  EXPECT_EQ(Tint(GetTokens(profile(), kSpace)), "#606060");
  // Previewing is never refused: the picker's next change shows again.
  ASSERT_TRUE(PreviewTokens(profile(), kSpace, Theme("#0000AA")));
  EXPECT_TRUE(IsPreviewing(profile(), kSpace));
  EndPreview(profile());
}

// Writes from outside the editor (preference sync) follow the same rule.
TEST_F(AuxThemeEditorTest, AnOutsideWriteEndsOnlyAPreviewOfWhatItChanged) {
  ASSERT_TRUE(PreviewTokens(profile(), kSpace, Theme("#AA0000")));
  const auto revision = Revision();
  {
    ScopedDictPrefUpdate update(profile()->GetPrefs(), kSpaceThemesPref);
    update->Set(kOther, WithExplicitSpaceScheme(Theme("#00AA00")));
  }
  EXPECT_TRUE(IsPreviewing(profile(), kSpace));
  // A preset is part of the editor's state, but nothing a window shows.
  {
    ScopedListPrefUpdate update(profile()->GetPrefs(), kThemePresetsPref);
    update->Append(base::DictValue()
                       .Set("id", "4b0f6a1e-5c55-4a1f-9a55-0d7b2b8a6c11")
                       .Set("name", "Mine")
                       .Set("tokens", Theme("#123456")));
  }
  EXPECT_TRUE(IsPreviewing(profile(), kSpace));
  EXPECT_NE(Revision(), revision);
  // Rewriting the whole pref as it was changes nothing.
  profile()->GetPrefs()->SetDict(
      kSpaceThemesPref, profile()->GetPrefs()->GetDict(kSpaceThemesPref).Clone());
  EXPECT_TRUE(IsPreviewing(profile(), kSpace));
  // Changing this Space ends its preview.
  {
    ScopedDictPrefUpdate update(profile()->GetPrefs(), kSpaceThemesPref);
    update->Set(kSpace, WithExplicitSpaceScheme(Theme("#606060")));
  }
  EXPECT_FALSE(IsPreviewing(profile(), kSpace));
  EXPECT_EQ(Tint(GetTokens(profile(), kSpace)), "#606060");
}

// Settings' editor saving or resetting the theme it previews ends that
// preview, also when what it saves is already the saved theme. Before, a
// save that changed nothing left the preview showing until it expired.
TEST_F(AuxThemeEditorTest, SettingsSaveEndsItsPreviewEvenWhenNothingChanges) {
  const auto saved = ProfileTheme("#204060");
  ASSERT_TRUE(Apply(profile(), kSettings, Revision(), saved)
                  .FindBool("success").value_or(false));
  ASSERT_TRUE(Preview(profile(), kSettings, Revision(), ProfileTheme("#AA0000"))
                  .FindBool("success").value_or(false));
  ASSERT_TRUE(Previewing());
  ASSERT_TRUE(Apply(profile(), kSettings, Revision(), saved)
                  .FindBool("success").value_or(false));
  EXPECT_FALSE(Previewing());
  EXPECT_EQ(Tint(GetTokens(profile(), {})), "#204060");

  ASSERT_TRUE(Reset(profile(), kSettings, Revision()).FindBool("success").value_or(false));
  ASSERT_TRUE(Preview(profile(), kSettings, Revision(), ProfileTheme("#AA0000"))
                  .FindBool("success").value_or(false));
  ASSERT_TRUE(Previewing());
  ASSERT_TRUE(Reset(profile(), kSettings, Revision()).FindBool("success").value_or(false));
  EXPECT_FALSE(Previewing());
}

// A preview is not a Space's theme: Organization Sync exports a Space's theme
// only when it has one saved, and a previewed Space without one exported the
// profile theme as its own.
TEST_F(AuxThemeEditorTest, APreviewIsNotASpacesTheme) {
  ASSERT_FALSE(HasSpaceTheme(profile(), kPlain));
  ASSERT_TRUE(PreviewTokens(profile(), kPlain, Theme("#AA0000")));
  EXPECT_FALSE(HasSpaceTheme(profile(), kPlain));
  EXPECT_EQ(SpaceColor(profile(), kPlain), SkColorSetRGB(0xAA, 0, 0));
  EndPreview(profile());
  ASSERT_TRUE(PreviewTokens(profile(), kSpace, Theme("#AA0000")));
  EXPECT_TRUE(HasSpaceTheme(profile(), kSpace));
  EXPECT_EQ(Tint(GetTokens(profile(), kSpace)), "#204060");
  EndPreview(profile());
}

// The picker opened on a Space without a theme of its own saves over nothing:
// a new profile theme moves what that Space shows, but it still has no saved
// theme, so Save is no conflict.
TEST_F(AuxThemeEditorTest, AProfileThemeChangeIsNoWriteOverAPlainSpace) {
  ASSERT_TRUE(SaveTokens(profile(), {}, ProfileTheme("#204060")));
  const auto shown = GetTokens(profile(), kPlain);
  ASSERT_TRUE(PreviewTokens(profile(), kWindowScope, Theme("#AA0000")));
  ASSERT_TRUE(SaveTokens(profile(), {}, ProfileTheme("#606060")));
  EXPECT_NE(GetTokens(profile(), kPlain), shown);
  EXPECT_FALSE(HasSpaceTheme(profile(), kPlain));
  EXPECT_TRUE(IsPreviewing(profile(), kWindowScope));
  EndPreview(profile(), kWindowScope);
}

// Settings' Space editor owns its Space preview: its cancel, save or reset,
// or the document closing (ThemePreviewOwner::Cancel), ends exactly that
// preview by owner, even after the window moved to another Space. A picker
// ending its own native preview leaves it.
TEST_F(AuxThemeEditorTest, SettingsEndsTheSpacePreviewItOwns) {
  ASSERT_TRUE(PreviewSpaceTokens(profile(), kSettings, kSpace, Theme("#AA0000")));
  EXPECT_TRUE(IsPreviewing(profile(), kSpace));
  EXPECT_EQ(SpaceColor(profile(), kSpace), SkColorSetRGB(0xAA, 0, 0));
  EndPreview(profile());
  EndPreview(profile(), kSpace);
  Cancel(profile(), "another-document");
  EXPECT_TRUE(IsPreviewing(profile(), kSpace));
  Cancel(profile(), kSettings);
  EXPECT_FALSE(IsPreviewing(profile(), kSpace));
  EXPECT_EQ(SpaceColor(profile(), kSpace), SkColorSetRGB(0x20, 0x40, 0x60));
  // A preview the editor would take for the picker's is refused.
  EXPECT_FALSE(PreviewSpaceTokens(profile(), "", kSpace, Theme("#AA0000")));
  EXPECT_FALSE(PreviewSpaceTokens(profile(), kSettings, "", Theme("#AA0000")));
}

// Removing a Space's theme ends a preview in its scope, also when it had
// none stored.
TEST_F(AuxThemeEditorTest, RemovingASpacesThemeEndsItsPreview) {
  ASSERT_TRUE(PreviewTokens(profile(), kPlain, Theme("#AA0000")));
  ASSERT_TRUE(SaveTokens(profile(), kPlain, std::nullopt));
  EXPECT_FALSE(IsPreviewing(profile(), kPlain));
  ASSERT_TRUE(PreviewTokens(profile(), kSpace, Theme("#AA0000")));
  ASSERT_TRUE(SaveTokens(profile(), kSpace, std::nullopt));
  EXPECT_FALSE(IsPreviewing(profile(), kSpace));
  EXPECT_FALSE(HasSpaceTheme(profile(), kSpace));
}

TEST_F(AuxThemeEditorTest, FlatPreviewShowsGrainWithoutAura) {
  auto tokens = Theme("#007BA7")
                    .Set("tintStrength", 1.0)
                    .Set("effect", "flat")
                    .Set("grain", 0.0);
  ASSERT_TRUE(SaveTokens(profile(), kSpace, tokens.Clone()));
  EXPECT_FALSE(GetBackdrop(profile(), kSpace, /*dark=*/true));

  tokens.Set("grain", 0.96);
  ASSERT_TRUE(PreviewTokens(profile(), kSpace, tokens));
  const auto backdrop = GetBackdrop(profile(), kSpace, /*dark=*/true);
  ASSERT_TRUE(backdrop);
  EXPECT_TRUE(backdrop->colors.empty());
  EXPECT_FLOAT_EQ(backdrop->grain, 0.96f);

  EndPreview(profile(), kSpace);
  EXPECT_FALSE(GetBackdrop(profile(), kSpace, /*dark=*/true));
  ASSERT_TRUE(SaveTokens(profile(), kSpace, std::move(tokens)));
  EXPECT_TRUE(GetBackdrop(profile(), kSpace, /*dark=*/true));
}

// Incognito gets Aux's dedicated obsidian palette and Aura backdrop without
// ever exposing theme editing or leaking a regular Space's colors.
TEST_F(AuxThemeEditorTest, IncognitoUsesAuxObsidianThemeNotSpaceTheme) {
  ASSERT_TRUE(SaveTokens(profile(), {}, ProfileTheme("#AA0000")));
  ASSERT_TRUE(SaveTokens(profile(), kSpace, Theme("#00AA44")));

  Profile* incognito =
      profile()->GetPrimaryOTRProfile(/*create_if_needed=*/true);
  ASSERT_TRUE(incognito);
  ASSERT_TRUE(incognito->IsIncognitoProfile());

  EXPECT_FALSE(IsAvailable(incognito));
  EXPECT_TRUE(HasBackgroundOverride(incognito));
  EXPECT_EQ(GetThemeColor(incognito, kSpace, /*dark=*/false), IncognitoShade());
  EXPECT_EQ(GetThemeColor(incognito, kSpace, /*dark=*/true), IncognitoShade());
  EXPECT_EQ(FrameShade(incognito, kSpace, /*dark=*/false),
            FrameShade(incognito, {}, /*dark=*/true));

  const auto backdrop = GetBackdrop(incognito, kSpace, /*dark=*/false);
  ASSERT_TRUE(backdrop.has_value());
  ASSERT_GE(backdrop->colors.size(), 2u);
  EXPECT_EQ(backdrop->colors[0], IncognitoShade());
  EXPECT_GT(backdrop->grain, 0.0f);
  EXPECT_GT(backdrop->aura.glow, 0.0);

  ui::ColorProviderKey key;
  key.color_mode = ui::ColorProviderKey::ColorMode::kLight;
  key = DecorateColorProviderKey(incognito, std::move(key), kSpace);
  EXPECT_EQ(key.color_mode, ui::ColorProviderKey::ColorMode::kDark);
  EXPECT_TRUE(key.user_color.has_value());
  EXPECT_EQ(key.user_color_source,
            ui::ColorProviderKey::UserColorSource::kGrayscale);
  ASSERT_TRUE(key.custom_theme);

  // Contrast and forced-colors accessibility modes must not be overridden.
  ui::ColorProviderKey high_contrast_key;
  high_contrast_key.contrast_mode = ui::ColorProviderKey::ContrastMode::kHigh;
  high_contrast_key =
      DecorateColorProviderKey(incognito, std::move(high_contrast_key), kSpace);
  EXPECT_FALSE(high_contrast_key.custom_theme);

  ui::ColorProviderKey forced_colors_key;
  forced_colors_key.forced_colors = ui::ColorProviderKey::ForcedColors::kDusk;
  forced_colors_key =
      DecorateColorProviderKey(incognito, std::move(forced_colors_key), kSpace);
  EXPECT_FALSE(forced_colors_key.custom_theme);
}

// Aux's shared window-shade mixer populates Incognito & shared chrome surfaces
// (avatar pill, profile menu, find bar, status bubble, infobar, bookmarks bar,
// tooltip, NTP ground) so nothing falls back to stock Chromium grays/blues.
TEST_F(AuxThemeEditorTest, IncognitoAndDefaultMixersPopulateAuxSurfaceTokens) {
  Profile* incognito =
      profile()->GetPrimaryOTRProfile(/*create_if_needed=*/true);
  ui::ColorProviderKey key;
  key = DecorateColorProviderKey(incognito, std::move(key));
  ASSERT_TRUE(key.custom_theme);

  ui::ColorProvider provider;
  key.custom_theme->AddColorMixers(&provider, key);
  provider.GenerateColorMapForTesting();

  const SkColor expected_shade = FrameShade(incognito, {}, /*dark=*/true);
  EXPECT_EQ(provider.GetColor(kColorNewTabPageBackground), expected_shade);
  EXPECT_EQ(provider.GetColor(kColorBookmarkBarBackground), expected_shade);
  const SkColor pill_bg =
      provider.GetColor(kColorAvatarButtonHighlightIncognito);
  EXPECT_NE(pill_bg, gfx::kPlaceholderColor);
  EXPECT_EQ(SkColorGetA(pill_bg), 0xFFu);
  EXPECT_NE(provider.GetColor(kColorAvatarButtonHighlightIncognitoForeground),
            gfx::kPlaceholderColor);
  EXPECT_NE(provider.GetColor(kColorToolbarButtonBorder),
            gfx::kPlaceholderColor);
  EXPECT_NE(provider.GetColor(kColorProfileMenuBackground),
            gfx::kPlaceholderColor);
  EXPECT_NE(provider.GetColor(kColorProfileMenuIdentityInfoBackground),
            gfx::kPlaceholderColor);
  EXPECT_NE(provider.GetColor(kColorFindBarForeground), gfx::kPlaceholderColor);
  EXPECT_NE(provider.GetColor(kColorFindBarMatchCount), gfx::kPlaceholderColor);
  EXPECT_NE(provider.GetColor(kColorStatusBubbleBackgroundFrameActive),
            gfx::kPlaceholderColor);
  EXPECT_NE(provider.GetColor(kColorInfoBarBackground), gfx::kPlaceholderColor);
  EXPECT_NE(provider.GetColor(ui::kColorSysTonalContainer),
            gfx::kPlaceholderColor);
  EXPECT_NE(provider.GetColor(ui::kColorTooltipBackground),
            gfx::kPlaceholderColor);

  // Default Light & Dark mixers populate the same shared surface tokens.
  for (auto mode : {ui::ColorProviderKey::ColorMode::kLight,
                    ui::ColorProviderKey::ColorMode::kDark}) {
    ui::ColorProvider default_provider;
    ui::ColorProviderKey default_key;
    default_key.color_mode = mode;
    AddDefaultColorMixers(&default_provider, default_key);
    default_provider.GenerateColorMapForTesting();

    EXPECT_NE(default_provider.GetColor(kColorProfileMenuBackground),
              gfx::kPlaceholderColor);
    EXPECT_NE(default_provider.GetColor(kColorStatusBubbleBackgroundFrameActive),
              gfx::kPlaceholderColor);
    EXPECT_NE(default_provider.GetColor(kColorInfoBarBackground),
              gfx::kPlaceholderColor);
    EXPECT_NE(default_provider.GetColor(kColorFindBarForeground),
              gfx::kPlaceholderColor);
    EXPECT_EQ(SkColorGetA(default_provider.GetColor(
                  kColorAvatarButtonHighlightGuest)),
              0xFFu);
    EXPECT_NE(default_provider.GetColor(ui::kColorSysTonalContainer),
              gfx::kPlaceholderColor);
  }
}

// Omnibox and textfield selection highlights must stay opaque, preserve the
// field's text color at >= 7:1 contrast, and clearly separate from resting,
// hovered, and active field backgrounds across every preset, Default,
// Incognito, and extreme custom colors in both Light and Dark modes.
TEST_F(AuxThemeEditorTest, SelectionContrastAcrossAllPresetsAndCustomThemes) {
  auto check_provider = [](const ui::ColorProvider& provider,
                           const std::string& label) {
    const SkColor shade = provider.GetColor(ui::kColorFrameActive);
    const SkColor expected_fg =
        color_utils::IsDark(shade) ? SK_ColorWHITE : SK_ColorBLACK;
    const SkColor sel_bg = provider.GetColor(kColorOmniboxSelectionBackground);
    const SkColor sel_fg = provider.GetColor(kColorOmniboxSelectionForeground);
    const SkColor loc_bg = provider.GetColor(kColorLocationBarBackground);
    const SkColor loc_hover =
        provider.GetColor(kColorLocationBarBackgroundHovered);
    const SkColor active_field = color_utils::GetResultingPaintColor(
        ChromeControlFill(TintedInk(shade), ChromeControlState::kActive), shade);

    SCOPED_TRACE(label);
    EXPECT_EQ(SkColorGetA(sel_bg), 0xFFu);
    EXPECT_EQ(sel_fg, expected_fg);
    EXPECT_GE(color_utils::GetContrastRatio(sel_fg, sel_bg), 7.0f);
    EXPECT_GE(color_utils::GetContrastRatio(sel_bg, shade), 1.45f);
    EXPECT_GE(color_utils::GetContrastRatio(sel_bg, loc_bg), 1.45f);
    EXPECT_GE(color_utils::GetContrastRatio(sel_bg, loc_hover), 1.45f);
    EXPECT_GE(color_utils::GetContrastRatio(sel_bg, active_field), 1.45f);

    // Every selection color ID shares the same verified pair.
    for (ui::ColorId bg_id : {ui::kColorTextSelectionBackground,
                              ui::kColorTextfieldSelectionBackground,
                              ui::kColorLabelSelectionBackground,
                              ui::kColorSysStateTextHighlight}) {
      EXPECT_EQ(provider.GetColor(bg_id), sel_bg);
    }
    for (ui::ColorId fg_id : {ui::kColorTextSelectionForeground,
                              ui::kColorTextfieldSelectionForeground,
                              ui::kColorLabelSelectionForeground,
                              ui::kColorSysStateOnTextHighlight}) {
      EXPECT_EQ(provider.GetColor(fg_id), sel_fg);
    }
  };

  // Default Light & Dark.
  for (auto mode : {ui::ColorProviderKey::ColorMode::kLight,
                    ui::ColorProviderKey::ColorMode::kDark}) {
    ui::ColorProvider provider;
    ui::ColorProviderKey key;
    key.color_mode = mode;
    AddDefaultColorMixers(&provider, key);
    provider.GenerateColorMapForTesting();
    check_provider(provider,
                   mode == ui::ColorProviderKey::ColorMode::kDark ? "Default-D"
                                                                  : "Default-L");
  }

  // Incognito.
  {
    Profile* incognito =
        profile()->GetPrimaryOTRProfile(/*create_if_needed=*/true);
    ui::ColorProviderKey key;
    key = DecorateColorProviderKey(incognito, std::move(key));
    ASSERT_TRUE(key.custom_theme);
    ui::ColorProvider provider;
    key.custom_theme->AddColorMixers(&provider, key);
    provider.GenerateColorMapForTesting();
    check_provider(provider, "Incognito");
  }

  // Every built-in Space preset in both Light & Dark.
  for (size_t i = 0; i < Presets().size(); ++i) {
    for (const char* scheme : {"light", "dark"}) {
      base::DictValue tokens = PresetTokens(Presets()[i]);
      tokens.Set("scheme", scheme);
      ASSERT_TRUE(SaveTokens(profile(), kSpace, std::move(tokens)));
      ui::ColorProviderKey key;
      key = DecorateColorProviderKey(profile(), std::move(key), kSpace);
      ASSERT_TRUE(key.custom_theme);
      ui::ColorProvider provider;
      key.custom_theme->AddColorMixers(&provider, key);
      provider.GenerateColorMapForTesting();
      check_provider(provider,
                     "Preset-" + std::to_string(i) + "-" + scheme);
    }
  }

  // Extreme custom colors (black, white, neon yellow, cyan, red, low-intensity).
  const std::pair<const char*, double> customs[] = {
      {"#000000", 1.0}, {"#FFFFFF", 1.0}, {"#FFFF00", 1.0},
      {"#00FFFF", 1.0}, {"#FF0000", 1.0}, {"#1F62FF", 0.05},
  };
  for (const auto& [hex, strength] : customs) {
    for (const char* scheme : {"light", "dark"}) {
      base::DictValue tokens;
      tokens.Set("version", 1);
      tokens.Set("tint", hex);
      tokens.Set("tintStrength", strength);
      tokens.Set("scheme", scheme);
      ASSERT_TRUE(SaveTokens(profile(), kSpace, std::move(tokens)));
      ui::ColorProviderKey key;
      key = DecorateColorProviderKey(profile(), std::move(key), kSpace);
      ASSERT_TRUE(key.custom_theme);
      ui::ColorProvider provider;
      key.custom_theme->AddColorMixers(&provider, key);
      provider.GenerateColorMapForTesting();
      check_provider(provider, std::string("Custom-") + hex + "-" + scheme);
    }
  }

  // Under macOS Increase Contrast, Aux stays out of the way.
  ui::ColorProviderKey hc_key;
  hc_key.contrast_mode = ui::ColorProviderKey::ContrastMode::kHigh;
  hc_key = DecorateColorProviderKey(profile(), std::move(hc_key), kSpace);
  EXPECT_FALSE(hc_key.custom_theme);
}

TEST_F(AuxThemeEditorTest, SavedCustomThemesCrudUpdateRenameDeleteAndSync) {
  EXPECT_TRUE(GetSavedPresets(profile()).empty());

  base::DictValue first_tokens = Theme("#1F62FF");
  first_tokens.Set("grain", 0.25);
  auto first_id = SaveNativePreset(profile(), "  Ocean Sunset  ", first_tokens);
  ASSERT_TRUE(first_id.has_value());
  auto saved = GetSavedPresets(profile());
  ASSERT_EQ(saved.size(), 1u);
  EXPECT_EQ(saved[0].id, *first_id);
  EXPECT_EQ(saved[0].name, "Ocean Sunset");
  EXPECT_EQ(Tint(saved[0].tokens), "#1F62FF");
  EXPECT_DOUBLE_EQ(saved[0].tokens.FindDouble("grain").value_or(0), 0.25);

  // Stored pref must never persist computed `shades`.
  const auto& raw = profile()->GetPrefs()->GetList(kThemePresetsPref);
  ASSERT_EQ(raw.size(), 1u);
  EXPECT_FALSE(raw[0].GetDict().contains("shades"));

  // Rename in place preserves ID and tokens.
  EXPECT_TRUE(RenameNativePreset(profile(), *first_id, "Deep Ocean"));
  EXPECT_FALSE(RenameNativePreset(profile(), *first_id, "   "));
  EXPECT_FALSE(RenameNativePreset(profile(), *first_id, "bad\nname"));
  saved = GetSavedPresets(profile());
  ASSERT_EQ(saved.size(), 1u);
  EXPECT_EQ(saved[0].name, "Deep Ocean");
  EXPECT_EQ(Tint(saved[0].tokens), "#1F62FF");

  // Update tokens in place via native and extension entry points.
  base::DictValue updated_tokens = Theme("#5B2DFF");
  updated_tokens.Set("effect", "flat");
  auto updated_id = SaveNativePreset(profile(), "Deep Ocean", updated_tokens,
                                     *first_id);
  ASSERT_TRUE(updated_id.has_value());
  EXPECT_EQ(*updated_id, *first_id);
  saved = GetSavedPresets(profile());
  ASSERT_EQ(saved.size(), 1u);
  EXPECT_EQ(Tint(saved[0].tokens), "#5B2DFF");
  EXPECT_EQ(*saved[0].tokens.FindString("effect"), "flat");

  auto ext_res = SavePreset(profile(), kSettings, Revision(), "Renamed Via Ext",
                            Theme("#16C23C"), *first_id);
  EXPECT_TRUE(ext_res.FindBool("success").value_or(false));
  saved = GetSavedPresets(profile());
  ASSERT_EQ(saved.size(), 1u);
  EXPECT_EQ(saved[0].name, "Renamed Via Ext");
  EXPECT_EQ(Tint(saved[0].tokens), "#16C23C");

  // Sync replacement validates and replaces atomically.
  base::ListValue synced;
  synced.Append(base::DictValue()
                    .Set("id", "4b0f6a1e-5c55-4a1f-9a55-0d7b2b8a6c11")
                    .Set("name", "Synced Theme")
                    .Set("tokens", Theme("#FF9200")));
  EXPECT_TRUE(ReplaceSyncedPresets(profile(), synced));
  saved = GetSavedPresets(profile());
  ASSERT_EQ(saved.size(), 1u);
  EXPECT_EQ(saved[0].id, "4b0f6a1e-5c55-4a1f-9a55-0d7b2b8a6c11");
  EXPECT_EQ(saved[0].name, "Synced Theme");

  // Delete removes it cleanly; Undo restore re-inserts at exact ID and index.
  ASSERT_TRUE(SaveNativePreset(profile(), "Second", Theme("#1F62FF")).has_value());
  EXPECT_TRUE(DeleteNativePreset(profile(), "4b0f6a1e-5c55-4a1f-9a55-0d7b2b8a6c11"));
  EXPECT_FALSE(DeleteNativePreset(profile(), "4b0f6a1e-5c55-4a1f-9a55-0d7b2b8a6c11"));
  EXPECT_EQ(GetSavedPresets(profile()).size(), 1u);

  auto undo_res = SavePreset(profile(), kSettings, Revision(), "Synced Theme",
                             Theme("#FF9200"),
                             "4b0f6a1e-5c55-4a1f-9a55-0d7b2b8a6c11",
                             /*insert_index=*/0u);
  EXPECT_TRUE(undo_res.FindBool("success").value_or(false));
  saved = GetSavedPresets(profile());
  ASSERT_EQ(saved.size(), 2u);
  EXPECT_EQ(saved[0].id, "4b0f6a1e-5c55-4a1f-9a55-0d7b2b8a6c11");
  EXPECT_EQ(saved[0].name, "Synced Theme");
  EXPECT_EQ(saved[1].name, "Second");
}

}  // namespace
}  // namespace aux_theme
