// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_theme_picker.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdlib>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/i18n/rtl.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/test/icu_test_util.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/themes/aux_theme_presets.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/frame/contents_container_view.h"
#include "chrome/browser/ui/views/frame/themed_background.h"
#include "chrome/grit/generated_resources.h"
#include "chrome/test/base/testing_profile.h"
#include "chrome/test/views/chrome_views_test_base.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/canvas_painter.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_test_api.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/toggle_button.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/paint_info.h"
#include "ui/views/test/views_test_utils.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

class AuxThemedPickerWidget final : public views::Widget {
 public:
  void ApplyProvider(std::unique_ptr<ui::ColorProvider> provider,
                     ui::ColorProviderKey::ColorMode mode) {
    provider_ = std::move(provider);
    SetColorModeOverride(mode);
    ThemeChanged();
  }

  const ui::ColorProvider* GetColorProvider() const override {
    return provider_ ? provider_.get() : views::Widget::GetColorProvider();
  }

 private:
  std::unique_ptr<ui::ColorProvider> provider_;
};

std::unique_ptr<ui::ColorProvider> BuildAuxProvider(Profile* profile,
                                                    std::string_view space_id,
                                                    bool dark) {
  auto provider = std::make_unique<ui::ColorProvider>();
  ui::ColorProviderKey key;
  key.color_mode = dark ? ui::ColorProviderKey::ColorMode::kDark
                        : ui::ColorProviderKey::ColorMode::kLight;
  if (profile && !space_id.empty()) {
    key = aux_theme::DecorateColorProviderKey(profile, std::move(key), space_id);
  }
  aux_theme::AddDefaultColorMixers(provider.get(), key);
  if (key.custom_theme) {
    key.custom_theme->AddColorMixers(provider.get(), key);
  }
  provider->GenerateColorMapForTesting();

  // Ensure standard Views UI tokens resolve cleanly in unit tests without
  // full native/UI mixer registration (never falling back to placeholder red).
  const SkColor bubble_bg = provider->GetColor(ui::kColorBubbleBackground);
  const SkColor ink = color_utils::GetColorWithMaxContrast(bubble_bg);
  provider->SetColorForTesting(ui::kColorLabelForeground, ink);
  provider->SetColorForTesting(ui::kColorLabelForegroundSecondary,
                               SkColorSetA(ink, 0xa8));
  provider->SetColorForTesting(ui::kColorLabelForegroundDisabled,
                               SkColorSetA(ink, 0x66));
  provider->SetColorForTesting(
      ui::kColorTextfieldBackground,
      color_utils::AlphaBlend(ink, bubble_bg, static_cast<SkAlpha>(0x14)));
  provider->SetColorForTesting(ui::kColorTextfieldForeground, ink);
  provider->SetColorForTesting(ui::kColorTextfieldForegroundPlaceholder,
                               SkColorSetA(ink, 0x80));
  provider->SetColorForTesting(ui::kColorTextfieldOutline,
                               SkColorSetA(ink, 0x26));
  provider->SetColorForTesting(ui::kColorTextfieldOutlineDisabled,
                               SkColorSetA(ink, 0x14));
  provider->SetColorForTesting(ui::kColorFocusableBorderFocused,
                               SkColorSetRGB(0x4C, 0x86, 0xFF));
  provider->SetColorForTesting(ui::kColorFocusableBorderUnfocused,
                               SkColorSetA(ink, 0x26));
  provider->SetColorForTesting(ui::kColorToggleButtonShadow,
                               SkColorSetA(ink, 0x33));
  return provider;
}

SkBitmap RenderView2x(views::View* view) {
  // Temporarily detach layers on ScrollView viewports/contents so a single
  // root Paint pass paints the entire View tree (including clipped ScrollView
  // contents and ToggleButton thumbs) with exact clipping and RTL mirroring.
  std::vector<views::View*> stripped;
  auto strip_layers = [&](auto& self, views::View* v) -> void {
    if (v != view && v->layer()) {
      v->DestroyLayer();
      stripped.push_back(v);
    }
    for (views::View* child : v->children()) {
      self(self, child);
    }
  };
  strip_layers(strip_layers, view);

  SkBitmap bitmap;
  ui::CanvasPainter painter(&bitmap, view->size(), /*raster_scale=*/2.0f,
                            SK_ColorTRANSPARENT, /*is_pixel_canvas=*/true);
  view->Paint(views::PaintInfo::CreateRootPaintInfo(painter.context(),
                                                    view->size()));
  for (views::View* v : stripped) {
    v->SetPaintToLayer();
  }
  return bitmap;
}

void CollectToggles(views::View* root,
                    std::vector<views::ToggleButton*>& out) {
  if (auto* toggle = views::AsViewClass<views::ToggleButton>(root)) {
    out.push_back(toggle);
  }
  for (views::View* child : root->children()) {
    CollectToggles(child, out);
  }
}

void ClickButtonNamed(views::View* root, const std::u16string& needle) {
  for (views::View* child : root->children()) {
    if (auto* btn = views::AsViewClass<views::Button>(child)) {
      if (btn->GetTooltipText().find(needle) != std::u16string::npos) {
        ui::MouseEvent press(ui::EventType::kMousePressed, gfx::Point(4, 4),
                             gfx::Point(4, 4), base::TimeTicks::Now(),
                             ui::EF_LEFT_MOUSE_BUTTON,
                             ui::EF_LEFT_MOUSE_BUTTON);
        ui::MouseEvent release(ui::EventType::kMouseReleased, gfx::Point(4, 4),
                               gfx::Point(4, 4), base::TimeTicks::Now(),
                               ui::EF_LEFT_MOUSE_BUTTON,
                               ui::EF_LEFT_MOUSE_BUTTON);
        btn->OnMousePressed(press);
        btn->OnMouseReleased(release);
        return;
      }
    }
    ClickButtonNamed(child, needle);
  }
}

base::DictValue HarbourTokens() {
  base::ListValue colors;
  colors.Append("#0A1B26");
  colors.Append("#245F82");
  colors.Append("#4BA6DE");
  return base::DictValue()
      .Set("version", 1)
      .Set("tint", "#0A1B26")
      .Set("tintStrength", 0.8)
      .Set("colors", std::move(colors))
      .Set("grain", 0.14)
      .Set("scheme", "dark");
}

base::DictValue MidnightTokens() {
  base::ListValue colors;
  colors.Append("#090D22");
  colors.Append("#1C3A8A");
  colors.Append("#5B2DFF");
  return base::DictValue()
      .Set("version", 1)
      .Set("tint", "#090D22")
      .Set("tintStrength", 0.85)
      .Set("colors", std::move(colors))
      .Set("scheme", "dark");
}

gfx::FontList UiFont(int size, gfx::Font::Weight weight) {
  const gfx::FontList base;
  return base.Derive(size - base.GetFontSize(), gfx::Font::NORMAL, weight);
}

void SaveCanvasPng(const base::FilePath& path, gfx::Canvas& canvas) {
  if (auto png = gfx::PNGCodec::EncodeBGRASkBitmap(canvas.GetBitmap(), false)) {
    base::WriteFile(path, *png);
  }
}

class AuxThemePickerViewsTest : public ChromeViewsTestBase {
 protected:
  void SetUp() override {
    ChromeViewsTestBase::SetUp();
    profile_ = std::make_unique<TestingProfile>();
  }

  void TearDown() override {
    profile_.reset();
    ChromeViewsTestBase::TearDown();
  }

  std::unique_ptr<AuxThemedPickerWidget> MakeWidget(
      std::unique_ptr<views::View> picker,
      bool dark,
      std::string_view space_id = {}) {
    auto widget = std::make_unique<AuxThemedPickerWidget>();
    views::Widget::InitParams params(
        views::Widget::InitParams::CLIENT_OWNS_WIDGET,
        views::Widget::InitParams::TYPE_POPUP);
    params.bounds = gfx::Rect(0, 0, 320, 760);
    widget->Init(std::move(params));

    auto provider = BuildAuxProvider(profile_.get(), space_id, dark);
    const SkColor bg = provider->GetColor(ui::kColorBubbleBackground);
    widget->ApplyProvider(
        std::move(provider),
        dark ? ui::ColorProviderKey::ColorMode::kDark
             : ui::ColorProviderKey::ColorMode::kLight);

    auto frame = std::make_unique<views::View>();
    frame->SetBackground(views::CreateRoundedRectBackground(bg, 14.f));
    frame->SetBorder(views::CreateEmptyBorder(gfx::Insets(14)));
    auto* raw_picker = frame->AddChildView(std::move(picker));
    const int pref_h = raw_picker->GetHeightForWidth(292) + 28;
    frame->SetBounds(0, 0, 320, pref_h);
    raw_picker->SetBounds(14, 14, 292, pref_h - 28);
    widget->SetContentsView(std::move(frame));
    widget->SetBounds(gfx::Rect(0, 0, 320, pref_h));
    views::test::RunScheduledLayout(widget->GetContentsView());
    return widget;
  }

  std::unique_ptr<TestingProfile> profile_;
};

TEST_F(AuxThemePickerViewsTest, HeightStaysCompactAt32SavedThemes) {
  for (size_t i = 0; i < aux_theme::kMaxSavedPresets; ++i) {
    base::DictValue tokens = HarbourTokens();
    tokens.Set("tintStrength", 0.2 + 0.02 * static_cast<double>(i));
    ASSERT_TRUE(aux_theme::SaveNativePreset(
                    profile_.get(), "Theme " + std::to_string(i + 1), tokens)
                    .has_value());
  }
  ASSERT_EQ(aux_theme::GetSavedPresets(profile_.get()).size(),
            aux_theme::kMaxSavedPresets);

  auto picker = CreateAuxThemePickerViewForTesting(
      profile_.get(), "space-work", u"Space: Work", HarbourTokens(),
      /*start_custom=*/false, /*window_keeps_own_theme=*/false,
      /*available_height=*/1080);
  auto widget = MakeWidget(std::move(picker), /*dark=*/true);
  // Even with all 32 saved themes, the popover stops at Customize's height and
  // scrolls rather than expanding to fill the 1080px display.
  EXPECT_LE(widget->GetContentsView()->height(), 660);
  EXPECT_GE(widget->GetContentsView()->height(), 560);
}

// Each tab is as tall as what it shows, with no empty space under it.
TEST_F(AuxThemePickerViewsTest, HeightFollowsWhatShows) {
  const auto height = [&](bool custom) {
    auto picker = CreateAuxThemePickerViewForTesting(
        profile_.get(), "space-work", u"Space: Work", HarbourTokens(), custom,
        /*window_keeps_own_theme=*/false, /*available_height=*/1080);
    return picker->GetHeightForWidth(292);
  };
  const int customize = height(/*custom=*/true);
  // Not one of the built-in themes and none is saved, so it opens Customize.
  EXPECT_EQ(height(/*custom=*/false), customize);

  ASSERT_TRUE(
      aux_theme::SaveNativePreset(profile_.get(), "Harbour", HarbourTokens())
          .has_value());
  const int themes = height(/*custom=*/false);
  EXPECT_LT(themes, customize - 60);

  // The window's rows open in place and add their own height, no more.
  const auto animations = gfx::AnimationTestApi::SetRichAnimationRenderMode(
      gfx::Animation::RichAnimationRenderMode::FORCE_DISABLED);
  auto picker = CreateAuxThemePickerViewForTesting(
      profile_.get(), "space-work", u"Space: Work", HarbourTokens(),
      /*start_custom=*/false, /*window_keeps_own_theme=*/false,
      /*available_height=*/1080);
  auto* view = picker.get();
  auto widget = MakeWidget(std::move(picker), /*dark=*/true);
  ClickButtonNamed(widget->GetContentsView(),
                   l10n_util::GetStringUTF16(IDS_AUX_THEME_SECTION_WINDOW));
  EXPECT_GT(view->GetHeightForWidth(292), themes);
  EXPECT_LE(view->GetHeightForWidth(292), customize);
  ClickButtonNamed(widget->GetContentsView(),
                   l10n_util::GetStringUTF16(IDS_AUX_THEME_SECTION_WINDOW));
  EXPECT_EQ(view->GetHeightForWidth(292), themes);
}

TEST_F(AuxThemePickerViewsTest, MonochromeTogglesRenderWithoutAccentBlue) {
  auto picker = CreateAuxThemePickerViewForTesting(
      profile_.get(), "space-work", u"Space: Work", HarbourTokens(),
      /*start_custom=*/true, /*window_keeps_own_theme=*/false,
      /*available_height=*/900);
  auto widget = MakeWidget(std::move(picker), /*dark=*/true);

  std::vector<views::ToggleButton*> toggles;
  CollectToggles(widget->GetContentsView(), toggles);
  ASSERT_GE(toggles.size(), 2u);
  for (views::ToggleButton* toggle : toggles) {
    EXPECT_FALSE(toggle->GetInnerBorderEnabled());
    for (bool on : {false, true}) {
      toggle->SetIsOn(on);
      views::test::RunScheduledLayout(widget->GetContentsView());
      if (toggle->size().IsEmpty())
        continue;
      SkBitmap bmp = RenderView2x(toggle);
      // Monochrome toggle must have zero high-saturation blue or placeholder red.
      int saturated_chroma = 0;
      for (int y = 0; y < bmp.height(); ++y) {
        for (int x = 0; x < bmp.width(); ++x) {
          SkColor c = bmp.getColor(x, y);
          if (SkColorGetA(c) > 128 &&
              std::abs(static_cast<int>(SkColorGetB(c)) -
                       static_cast<int>(SkColorGetR(c))) > 45) {
            ++saturated_chroma;
          }
        }
      }
      EXPECT_EQ(saturated_chroma, 0);
    }
  }
}

TEST_F(AuxThemePickerViewsTest, DockedDevToolsClipHandlesAllSidesAndEmulation) {
  const gfx::Rect full(0, 0, 1200, 800);
  // Docked right: contents left [0..780), devtools strip right [780..1200).
  auto right = ContentsContainerView::ComputeAuxDockedDevToolsVisibleRectForTesting(
      full, gfx::Rect(0, 0, 780, 800));
  ASSERT_TRUE(right.has_value());
  EXPECT_EQ(*right, gfx::Rect(780, 0, 420, 800));

  // Docked left: contents right [420..1200), devtools strip left [0..420).
  auto left = ContentsContainerView::ComputeAuxDockedDevToolsVisibleRectForTesting(
      full, gfx::Rect(420, 0, 780, 800));
  ASSERT_TRUE(left.has_value());
  EXPECT_EQ(*left, gfx::Rect(0, 0, 420, 800));

  // Docked bottom: contents top [0..520), devtools strip bottom [520..800).
  auto bottom =
      ContentsContainerView::ComputeAuxDockedDevToolsVisibleRectForTesting(
          full, gfx::Rect(0, 0, 1200, 520));
  ASSERT_TRUE(bottom.has_value());
  EXPECT_EQ(*bottom, gfx::Rect(0, 520, 1200, 280));

  // Device Emulation surrounds contents on multiple sides -> nullopt (no clip).
  EXPECT_FALSE(
      ContentsContainerView::ComputeAuxDockedDevToolsVisibleRectForTesting(
          full, gfx::Rect(120, 80, 390, 640))
          .has_value());
  // Full coverage (undocked / closed) -> nullopt.
  EXPECT_FALSE(
      ContentsContainerView::ComputeAuxDockedDevToolsVisibleRectForTesting(
          full, full)
          .has_value());
}

TEST_F(AuxThemePickerViewsTest, RenderCompiledVisualProofs) {
  const char* dir_env = std::getenv("AUX_THEME_CAPTURE_DIR");
  if (!dir_env || !*dir_env)
    return;
  const base::FilePath out_dir(dir_env);

  // ---- 1. Real compiled 2x ThemePickerView sheet (4 live Views panels) ----
  // Panel A: Dark Themes with saved Harbour + Midnight selected.
  ASSERT_TRUE(aux_theme::SaveNativePreset(profile_.get(), "Harbour",
                                          HarbourTokens())
                  .has_value());
  ASSERT_TRUE(aux_theme::SaveNativePreset(profile_.get(), "Midnight",
                                          MidnightTokens())
                  .has_value());
  auto w_dark = MakeWidget(
      CreateAuxThemePickerViewForTesting(profile_.get(), "space-work",
                                         u"Space: Work", MidnightTokens(),
                                         /*start_custom=*/false),
      /*dark=*/true);
  SkBitmap bmp_dark = RenderView2x(w_dark->GetContentsView());

  // Panel B: Light Default Theme WITH real IDS_AUX_PROFILE_THEME_HINT +
  // empty My Themes + expanded Window drawer (monochrome Capsule + swapped
  // Solid | Transparent | Frosted).
  for (const auto& preset : aux_theme::GetSavedPresets(profile_.get())) {
    aux_theme::DeleteNativePreset(profile_.get(), preset.id);
  }
  base::DictValue light_tide = aux_theme::PresetTokens(aux_theme::Presets()[2]);
  light_tide.Set("scheme", "light");
  auto w_light = MakeWidget(
      CreateAuxThemePickerViewForTesting(
          profile_.get(), /*space_id=*/std::string(),
          l10n_util::GetStringUTF16(IDS_AUX_THEME_DEFAULT), light_tide.Clone(),
          /*start_custom=*/false),
      /*dark=*/false);
  ClickButtonNamed(w_light->GetContentsView(),
                   l10n_util::GetStringUTF16(IDS_AUX_THEME_SECTION_WINDOW));
  views::test::RunScheduledLayout(w_light->GetContentsView());
  SkBitmap bmp_light = RenderView2x(w_light->GetContentsView());

  // Panel C: Dark Customize on dark Harbour Space (real Harbour bubble shade +
  // dark Intensity gradient thumb + monochrome Rim light toggle).
  ASSERT_TRUE(aux_theme::SaveTokens(profile_.get(), "space-harbour",
                                    HarbourTokens()));
  auto w_harbour = MakeWidget(
      CreateAuxThemePickerViewForTesting(profile_.get(), "space-harbour",
                                         u"Space: Harbour", HarbourTokens(),
                                         /*start_custom=*/true),
      /*dark=*/true, "space-harbour");
  SkBitmap bmp_harbour = RenderView2x(w_harbour->GetContentsView());

  // Panel D: Light Customize in Capsule style + Arabic RTL.
  SkBitmap bmp_rtl;
  {
    const uint64_t style_token = aux_theme::PreviewWindowStyle(
        aux_theme::WindowStyleFor(/*glass=*/false, /*capsule=*/true));
    base::test::ScopedRestoreICUDefaultLocale arabic("ar");
    auto w_rtl = MakeWidget(
        CreateAuxThemePickerViewForTesting(
            profile_.get(), "space-rtl", u"مساحة: العمل", light_tide.Clone(),
            /*start_custom=*/true),
        /*dark=*/false);
    bmp_rtl = RenderView2x(w_rtl->GetContentsView());
    aux_theme::ClearWindowStylePreview(style_token);
  }

  const int max_h = std::max({bmp_dark.height(), bmp_light.height(),
                              bmp_harbour.height(), bmp_rtl.height()}) /
                    2;
  const int pad = 20;
  const int gap = 18;
  const int sheet_w = pad * 2 + 4 * 320 + 3 * gap;
  const int sheet_h = pad * 2 + 42 + max_h;
  gfx::Canvas picker_sheet(gfx::Size(sheet_w, sheet_h), 2.0f, true);
  picker_sheet.DrawColor(SkColorSetRGB(0x0E, 0x10, 0x15));
  const std::array<const char*, 4> caps = {
      "1. Compiled Dark · Themes + My Themes",
      "2. Compiled Light · Default + Hint + Window",
      "3. Compiled Dark Harbour · Customize + Intensity",
      "4. Compiled Light · Capsule + Arabic RTL"};
  const std::array<const SkBitmap*, 4> bmps = {&bmp_dark, &bmp_light,
                                               &bmp_harbour, &bmp_rtl};
  picker_sheet.DrawStringRect(
      u"Compiled Chromium Views — Real ThemePickerView 2x Captures (ui::CanvasPainter)",
      UiFont(14, gfx::Font::Weight::SEMIBOLD), SK_ColorWHITE,
      gfx::Rect(pad, 12, sheet_w - 2 * pad, 20));
  for (size_t i = 0; i < caps.size(); ++i) {
    const int x = pad + static_cast<int>(i) * (320 + gap);
    picker_sheet.DrawStringRect(base::UTF8ToUTF16(caps[i]),
                                UiFont(11, gfx::Font::Weight::MEDIUM),
                                SkColorSetRGB(0xA1, 0xA1, 0xAA),
                                gfx::Rect(x, 38, 320, 16));
    picker_sheet.DrawImageInt(
        gfx::ImageSkia::CreateFromBitmap(*bmps[i], 2.0f), x, 58);
  }
  SaveCanvasPng(out_dir.AppendASCII("compiled-theme-picker-native.png"),
                picker_sheet);

  // ---- 2. Real compiled ui::ColorProvider Omnibox Selection Matrix ----
  struct RowSpec {
    std::string name;
    std::unique_ptr<ui::ColorProvider> provider;
  };
  std::vector<RowSpec> dark_rows;
  std::vector<RowSpec> light_rows;
  auto push_default = [&](bool dark) {
    auto p = BuildAuxProvider(nullptr, {}, dark);
    (dark ? dark_rows : light_rows).push_back({"Default", std::move(p)});
  };
  push_default(true);
  push_default(false);
  const auto& presets = aux_theme::Presets();
  for (size_t i = 0; i < presets.size(); ++i) {
    const std::string name = l10n_util::GetStringUTF8(presets[i].name_id);
    for (bool dark : {true, false}) {
      auto tok = aux_theme::PresetTokens(presets[i]);
      tok.Set("scheme", dark ? "dark" : "light");
      aux_theme::SaveTokens(profile_.get(), "space-matrix", std::move(tok));
      auto p = BuildAuxProvider(profile_.get(), "space-matrix", dark);
      (dark ? dark_rows : light_rows).push_back({name, std::move(p)});
    }
  }
  {
    Profile* inc = profile_->GetPrimaryOTRProfile(/*create_if_needed=*/true);
    ui::ColorProviderKey key;
    key = aux_theme::DecorateColorProviderKey(inc, std::move(key));
    auto p = std::make_unique<ui::ColorProvider>();
    key.custom_theme->AddColorMixers(p.get(), key);
    p->GenerateColorMapForTesting();
    dark_rows.push_back({"Incognito", std::move(p)});
  }
  for (const char* hex : {"#000000", "#FFFFFF", "#FF0000"}) {
    for (bool dark : {true, false}) {
      base::DictValue tok;
      tok.Set("version", 1);
      tok.Set("tint", hex);
      tok.Set("tintStrength", 1.0);
      tok.Set("scheme", dark ? "dark" : "light");
      aux_theme::SaveTokens(profile_.get(), "space-matrix", std::move(tok));
      auto p = BuildAuxProvider(profile_.get(), "space-matrix", dark);
      (dark ? dark_rows : light_rows)
          .push_back({std::string("Custom ") + hex, std::move(p)});
    }
  }

  const int row_h = 44;
  const int row_gap = 6;
  const int col_w = 530;
  const int max_rows =
      static_cast<int>(std::max(dark_rows.size(), light_rows.size()));
  const int mat_w = pad * 2 + col_w * 2 + 16;
  const int mat_h = 72 + max_rows * (row_h + row_gap) + pad;
  gfx::Canvas mat(gfx::Size(mat_w, mat_h), 2.0f, true);
  mat.DrawColor(SkColorSetRGB(0x11, 0x12, 0x16));
  mat.DrawStringRect(
      u"Compiled Chromium ColorProvider — Omnibox Selection & Autocomplete (SK_ColorBLACK/WHITE · >=7:1 text · >=1.45 field)",
      UiFont(13, gfx::Font::Weight::SEMIBOLD), SK_ColorWHITE,
      gfx::Rect(pad, 14, mat_w - 2 * pad, 20));

  auto draw_col = [&](int col_x, const std::u16string& title,
                      const std::vector<RowSpec>& rows) {
    mat.DrawStringRect(title, UiFont(11, gfx::Font::Weight::SEMIBOLD),
                       SkColorSetRGB(0xA1, 0xA1, 0xAA),
                       gfx::Rect(col_x, 44, col_w, 16));
    for (size_t i = 0; i < rows.size(); ++i) {
      const int y = 66 + static_cast<int>(i) * (row_h + row_gap);
      const auto& p = *rows[i].provider;
      const SkColor shade = p.GetColor(ui::kColorFrameActive);
      const SkColor fg = p.GetColor(kColorOmniboxText);
      const SkColor dim = p.GetColor(kColorOmniboxTextDimmed);
      const SkColor sel_bg = p.GetColor(kColorOmniboxSelectionBackground);
      const SkColor sel_fg = p.GetColor(kColorOmniboxSelectionForeground);
      const SkColor loc_bg = p.GetColor(kColorLocationBarBackground);
      const SkColor loc_hover = p.GetColor(kColorLocationBarBackgroundHovered);
      const SkColor active = color_utils::GetResultingPaintColor(
          aux_theme::ChromeControlFill(aux_theme::TintedInk(shade),
                                       aux_theme::ChromeControlState::kActive),
          shade);
      const float tc = color_utils::GetContrastRatio(sel_fg, sel_bg);
      const float min_sc =
          std::min({color_utils::GetContrastRatio(sel_bg, shade),
                    color_utils::GetContrastRatio(sel_bg, loc_bg),
                    color_utils::GetContrastRatio(sel_bg, loc_hover),
                    color_utils::GetContrastRatio(sel_bg, active)});

      cc::PaintFlags bg_flags;
      bg_flags.setAntiAlias(true);
      bg_flags.setColor(shade);
      mat.DrawRoundRect(gfx::RectF(col_x, y, col_w, row_h), 10.f, bg_flags);

      mat.DrawStringRect(base::UTF8ToUTF16(rows[i].name),
                         UiFont(12, gfx::Font::Weight::SEMIBOLD), fg,
                         gfx::Rect(col_x + 10, y + 6, 130, 16));
      mat.DrawStringRect(
          base::UTF8ToUTF16(
              base::StringPrintf("t %.2f · min-f %.2f", tc, min_sc)),
          UiFont(10, gfx::Font::Weight::NORMAL), dim,
          gfx::Rect(col_x + 10, y + 23, 130, 14));

      // Pill 1: Full sidebar URL selection
      bg_flags.setColor(active);
      const gfx::Rect p1(col_x + 146, y + 8, 180, 28);
      mat.DrawRoundRect(gfx::RectF(p1), 8.f, bg_flags);
      bg_flags.setColor(sel_bg);
      mat.DrawRoundRect(gfx::RectF(p1.x() + 8, p1.y() + 5, 118, 18), 2.f,
                        bg_flags);
      mat.DrawStringRect(u"x.com/auxbrowser",
                         UiFont(12, gfx::Font::Weight::NORMAL), sel_fg,
                         gfx::Rect(p1.x() + 10, p1.y() + 5, 160, 18));

      // Pill 2: Inline autocomplete gmail.co[m]/mail
      bg_flags.setColor(active);
      const gfx::Rect p2(col_x + 336, y + 8, 184, 28);
      mat.DrawRoundRect(gfx::RectF(p2), 8.f, bg_flags);
      mat.DrawStringRect(u"gmail.co", UiFont(12, gfx::Font::Weight::NORMAL), fg,
                         gfx::Rect(p2.x() + 10, p2.y() + 5, 58, 18));
      bg_flags.setColor(sel_bg);
      mat.DrawRoundRect(gfx::RectF(p2.x() + 62, p2.y() + 5, 13, 18), 2.f,
                        bg_flags);
      mat.DrawStringRect(u"m", UiFont(12, gfx::Font::Weight::NORMAL), sel_fg,
                         gfx::Rect(p2.x() + 63, p2.y() + 5, 14, 18));
      mat.DrawStringRect(u"/mail", UiFont(12, gfx::Font::Weight::NORMAL), dim,
                         gfx::Rect(p2.x() + 76, p2.y() + 5, 60, 18));
    }
  };
  draw_col(pad, u"DARK MODE", dark_rows);
  draw_col(pad + col_w + 16, u"LIGHT MODE", light_rows);
  SaveCanvasPng(out_dir.AppendASCII("compiled-omnibox-selection-matrix.png"),
                mat);

  // ---- 3. Real compiled ThemedBackground::PaintAura + DevTools Clip Proof ----
  const int card_w = 460;
  const int card_h = 280;
  const int dt_w = pad * 2 + card_w * 2 + 20;
  const int dt_h = 72 + card_h * 2 + 52 + pad;
  gfx::Canvas dt(gfx::Size(dt_w, dt_h), 2.0f, true);
  dt.DrawColor(SkColorSetRGB(0x0E, 0x10, 0x15));
  dt.DrawStringRect(
      u"Compiled Chromium Aura + ContentsContainerView::ComputeDockedDevToolsVisibleRect",
      UiFont(13, gfx::Font::Weight::SEMIBOLD), SK_ColorWHITE,
      gfx::Rect(pad, 14, dt_w - 2 * pad, 20));

  auto draw_devtools_case = [&](int ox, int oy, const std::u16string& label,
                                const aux_theme::Preset& preset, bool dark,
                                const gfx::Rect& contents_rect) {
    dt.DrawStringRect(label, UiFont(11, gfx::Font::Weight::MEDIUM),
                      SkColorSetRGB(0xA1, 0xA1, 0xAA),
                      gfx::Rect(ox, oy, card_w, 16));
    const gfx::Rect card(ox, oy + 20, card_w, card_h);
    const auto tokens = aux_theme::PresetTokens(preset);
    {
      gfx::ScopedCanvas clip(&dt);
      dt.ClipPath(gfx::ContinuousRoundRectPath(gfx::RectF(card), 12.f), true);
      // 1) Window Aura surface behind transparent NTP.
      ThemedBackground::PaintAura(&dt, gfx::RectF(card),
                                  aux_theme::ShownShades(tokens, dark),
                                  aux_theme::AuraOf(tokens), dark, false);
      // 2) Clipped DevTools strip using exact ComputeDockedDevToolsVisibleRect.
      const gfx::Rect full_local(0, 0, card_w, card_h);
      auto vis =
          ContentsContainerView::ComputeAuxDockedDevToolsVisibleRectForTesting(
              full_local, contents_rect);
      const gfx::Rect dt_draw = vis.value_or(full_local);
      cc::PaintFlags dev_fill;
      dev_fill.setColor(dark ? SkColorSetRGB(0x28, 0x28, 0x2B)
                             : SkColorSetRGB(0xF1, 0xF3, 0xF4));
      dt.DrawRect(gfx::Rect(card.x() + dt_draw.x(), card.y() + dt_draw.y(),
                            dt_draw.width(), dt_draw.height()),
                  dev_fill);
      // If Device Emulation (unclipped), draw simulated viewport box over stage.
      if (!vis) {
        cc::PaintFlags page;
        page.setColor(dark ? SkColorSetRGB(0x16, 0x1B, 0x28) : SK_ColorWHITE);
        dt.DrawRect(gfx::Rect(card.x() + contents_rect.x(),
                              card.y() + contents_rect.y(),
                              contents_rect.width(), contents_rect.height()),
                    page);
      }
      // Subtle NTP / Device Emulation viewport caption & DevTools label
      const SkColor ntp_ink = dark ? SK_ColorWHITE : SkColorSetRGB(0x20, 0x21, 0x24);
      dt.DrawStringRect(
          vis ? u"New Tab (Aura preserved)" : u"Emulated viewport",
          UiFont(13, gfx::Font::Weight::SEMIBOLD), ntp_ink,
          gfx::Rect(card.x() + contents_rect.x() + 16,
                    card.y() + contents_rect.y() + contents_rect.height() / 2 - 10,
                    std::max(0, contents_rect.width() - 32), 20));
      dt.DrawStringRect(
          vis ? u"DevTools (clipped)" : u"Device Emulation stage",
          UiFont(11, gfx::Font::Weight::MEDIUM),
          dark ? SkColorSetRGB(0xC4, 0xC7, 0xCF)
               : SkColorSetRGB(0x4A, 0x4E, 0x57),
          gfx::Rect(card.x() + dt_draw.x() + 10, card.y() + dt_draw.y() + 10,
                    std::max(0, dt_draw.width() - 20), 18));
    }
  };
  draw_devtools_case(pad, 44, u"1. Tide Dark · DevTools Docked Right",
                     presets[2], /*dark=*/true, gfx::Rect(0, 0, 290, card_h));
  draw_devtools_case(pad + card_w + 20, 44,
                     u"2. Tide Dark · DevTools Docked Bottom", presets[2],
                     /*dark=*/true, gfx::Rect(0, 0, card_w, 175));
  draw_devtools_case(pad, 44 + card_h + 36,
                     u"3. Orchid Light · DevTools Docked Left", presets[1],
                     /*dark=*/false, gfx::Rect(160, 0, card_w - 160, card_h));
  draw_devtools_case(pad + card_w + 20, 44 + card_h + 36,
                     u"4. Device Emulation · Stage Unclipped", presets[5],
                     /*dark=*/true, gfx::Rect(95, 42, 270, 200));
  SaveCanvasPng(out_dir.AppendASCII("compiled-devtools-ntp-clip.png"), dt);
}

}  // namespace
}  // namespace aux
