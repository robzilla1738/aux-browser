// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_neural_filter.h"

#include <algorithm>
#include <cstdlib>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/views/aux_neural_filter_row.h"
#include "chrome/browser/ui/views/aux_site_row.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/test/base/testing_profile.h"
#include "chrome/test/views/chrome_views_test_base.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/compositor/canvas_painter.h"
#include "ui/events/event.h"
#include "ui/events/event_constants.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/events/types/event_type.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_test_api.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/checkbox.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/paint_info.h"
#include "ui/views/test/button_test_api.h"
#include "ui/views/view.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"

namespace aux::neural_filter {
namespace {

Rule MakeRule(std::string id,
              std::string text,
              std::string label,
              std::string scope,
              std::string space_id,
              bool enabled) {
  Rule rule;
  rule.id = std::move(id);
  rule.text = std::move(text);
  rule.label = std::move(label);
  rule.scope = std::move(scope);
  rule.space_id = std::move(space_id);
  rule.enabled = enabled;
  return rule;
}

struct PopupThemeSpec {
  const char* caption;
  SkColor fill;
  SkColor ink;
  SkColor row;
  SkColor hairline;
  SkColor accent;
  bool capsule;
};

class ThemedPopoverWidget final : public views::Widget {
 public:
  void ApplyTheme(const PopupThemeSpec& spec) {
    SetColorModeOverride(color_utils::IsDark(spec.fill)
                             ? ui::ColorProviderKey::ColorMode::kDark
                             : ui::ColorProviderKey::ColorMode::kLight);
    provider_ = std::make_unique<ui::ColorProvider>();
    provider_->SetColorForTesting(ui::kColorFrameActive, spec.fill);
    provider_->SetColorForTesting(ui::kColorDialogBackground, spec.fill);
    provider_->SetColorForTesting(ui::kColorLabelForeground, spec.ink);
    provider_->SetColorForTesting(ui::kColorLabelForegroundDisabled,
                                  SkColorSetA(spec.ink, 0x66));
    provider_->SetColorForTesting(ui::kColorButtonForeground, spec.ink);
    provider_->SetColorForTesting(ui::kColorButtonForegroundDisabled,
                                  SkColorSetA(spec.ink, 0x66));
    provider_->SetColorForTesting(ui::kColorMenuBackground, spec.fill);
    provider_->SetColorForTesting(ui::kColorBubbleBorder, spec.hairline);
    provider_->SetColorForTesting(ui::kColorMenuSeparator,
                                  SkColorSetA(spec.ink, 0x24));
    provider_->SetColorForTesting(ui::kColorMenuItemBackgroundHighlighted,
                                  spec.row);
    provider_->SetColorForTesting(ui::kColorMenuItemForeground, spec.ink);
    provider_->SetColorForTesting(ui::kColorMenuItemForegroundSecondary,
                                  SkColorSetA(spec.ink, 0xb8));
    provider_->SetColorForTesting(ui::kColorSysPrimary, spec.accent);
    provider_->SetColorForTesting(ui::kColorFocusableBorderFocused, spec.accent);
    provider_->SetColorForTesting(ui::kColorTextfieldForeground, spec.ink);
    provider_->SetColorForTesting(ui::kColorTextfieldBackground,
                                  SK_ColorTRANSPARENT);
    provider_->SetColorForTesting(ui::kColorTextfieldSelectionForeground,
                                  spec.fill);
    provider_->SetColorForTesting(ui::kColorTextfieldSelectionBackground,
                                  spec.accent);
    ThemeChanged();
  }

  const ui::ColorProvider* GetColorProvider() const override {
    return provider_ ? provider_.get() : views::Widget::GetColorProvider();
  }

 private:
  std::unique_ptr<ui::ColorProvider> provider_;
};

// Popover container matching aux_site_panel.cc's 268px settings group + 12px pad.
class PopoverCardView final : public views::View {
 public:
  explicit PopoverCardView(std::unique_ptr<views::View> content) {
    content_ = AddChildView(std::move(content));
  }

  void LayoutToPreferred(int content_width) {
    constexpr int kPad = 12;
    const int content_h = content_->GetHeightForWidth(content_width);
    SetBounds(0, 0, content_width + kPad * 2, content_h + kPad * 2);
    content_->SetBounds(kPad, kPad, content_width, content_h);
    DeprecatedLayoutImmediately();
  }

  views::View* content() const { return content_; }

 private:
  void OnPaintBackground(gfx::Canvas* canvas) override {
    PaintPopupSurface(canvas, gfx::RectF(GetLocalBounds()),
                      GetPopupSurface(*this));
  }

  raw_ptr<views::View> content_ = nullptr;
};

template <typename T>
void CollectViews(views::View* root, std::vector<T*>& out) {
  if (auto* typed = views::AsViewClass<T>(root)) {
    out.push_back(typed);
  }
  for (views::View* child : root->children()) {
    CollectViews<T>(child, out);
  }
}

SkBitmap RenderView2x(views::View* view) {
  SkBitmap bitmap;
  ui::CanvasPainter painter(&bitmap, view->size(), /*raster_scale=*/2.0f,
                            SK_ColorTRANSPARENT, /*is_pixel_canvas=*/true);
  view->Paint(views::PaintInfo::CreateRootPaintInfo(painter.context(),
                                                    view->size()));
  return bitmap;
}

ui::MouseEvent MakeMouseClick(ui::EventType type) {
  return ui::MouseEvent(type, gfx::Point(4, 4), gfx::Point(4, 4),
                        base::TimeTicks::Now(), ui::EF_LEFT_MOUSE_BUTTON,
                        ui::EF_LEFT_MOUSE_BUTTON);
}

}  // namespace

class AuxNeuralFilterViewsTest : public ChromeViewsTestBase {
 protected:
  void SetUp() override {
    ChromeViewsTestBase::SetUp();
    profile_ = std::make_unique<TestingProfile>();
  }

  void TearDown() override {
    profile_.reset();
    ChromeViewsTestBase::TearDown();
  }

  std::unique_ptr<ThemedPopoverWidget> CreateThemedWidget(
      const PopupThemeSpec& spec) {
    auto widget = std::make_unique<ThemedPopoverWidget>();
    views::Widget::InitParams params(
        views::Widget::InitParams::CLIENT_OWNS_WIDGET,
        views::Widget::InitParams::TYPE_WINDOW_FRAMELESS);
    params.bounds = gfx::Rect(0, 0, 320, 420);
    widget->Init(std::move(params));
    widget->ApplyTheme(spec);
    return widget;
  }

  std::unique_ptr<TestingProfile> profile_;
};

TEST_F(AuxNeuralFilterViewsTest, StateCacheTracksLabelsAvailabilityAndErrors) {
  std::vector<Rule> rules;
  rules.push_back(MakeRule("r1", "Must posts about Aux web browser",
                           "Aux web browser", "global", "", true));
  rules.push_back(MakeRule("r2", "Aux", "", "space", "work", false));

  int callbacks = 0;
  auto sub = AddStateCallback(
      profile_.get(),
      base::BindRepeating([](int* count) { ++(*count); }, &callbacks));

  EXPECT_EQ(GetAddErrorSeq(profile_.get()), 0u);
  SetState(profile_.get(), /*enabled=*/true, /*engine_available=*/true, rules,
           /*tab_id=*/42, /*muted_count=*/3, /*add_error=*/false);

  EXPECT_EQ(callbacks, 1);
  EXPECT_TRUE(IsEnabled(profile_.get()));
  EXPECT_TRUE(IsEngineAvailable(profile_.get()));
  EXPECT_EQ(GetMutedCount(profile_.get(), 42), 3);
  EXPECT_EQ(GetAddErrorSeq(profile_.get()), 0u);

  const auto saved = GetRules(profile_.get());
  ASSERT_EQ(saved.size(), 2u);
  EXPECT_EQ(saved[0].display_label(), "Aux web browser");
  EXPECT_EQ(saved[1].display_label(), "Aux");

  SetState(profile_.get(), /*enabled=*/true, /*engine_available=*/false, rules,
           std::nullopt, std::nullopt, /*add_error=*/true);
  EXPECT_FALSE(IsEngineAvailable(profile_.get()));
  EXPECT_EQ(GetAddErrorSeq(profile_.get()), 1u);

  const base::DictValue dict = GetStateDict(profile_.get(), 42);
  EXPECT_EQ(dict.FindBool("enabled"), true);
  EXPECT_EQ(dict.FindBool("engineAvailable"), false);
  EXPECT_EQ(dict.FindInt("mutedCount"), 3);
  const auto* list = dict.FindList("rules");
  ASSERT_NE(list, nullptr);
  ASSERT_EQ(list->size(), 2u);
  EXPECT_EQ(*(*list)[0].GetDict().FindString("label"), "Aux web browser");
}

TEST_F(AuxNeuralFilterViewsTest, RowGeometryFlexOrderSubmitPreserveAndVisuals) {
  constexpr int kPanelContentWidth = 268;
  // The section is measured open, not on its way there.
  const auto still = gfx::AnimationTestApi::SetRichAnimationRenderMode(
      gfx::Animation::RichAnimationRenderMode::FORCE_DISABLED);
  const PopupThemeSpec dark_std = {
      "Dark · Standard · 2 rules + disabled Add",
      SkColorSetRGB(0x1E, 0x20, 0x25),
      SkColorSetRGB(0xF5, 0xF6, 0xF8),
      SkColorSetARGB(0x1C, 0xFF, 0xFF, 0xFF),
      SkColorSetARGB(0x24, 0xFF, 0xFF, 0xFF),
      SkColorSetRGB(0x38, 0x98, 0xFF),
      false,
  };
  const PopupThemeSpec dark_cap = {
      "Dark · Capsule · Long rule + Focused + Add",
      SkColorSetRGB(0x1E, 0x20, 0x25),
      SkColorSetRGB(0xF5, 0xF6, 0xF8),
      SkColorSetARGB(0x1C, 0xFF, 0xFF, 0xFF),
      SkColorSetARGB(0x24, 0xFF, 0xFF, 0xFF),
      SkColorSetRGB(0x38, 0x98, 0xFF),
      true,
  };
  const PopupThemeSpec light_std = {
      "Light · Standard · 0 rules + Add error",
      SkColorSetRGB(0xF4, 0xF5, 0xF7),
      SkColorSetRGB(0x14, 0x15, 0x18),
      SkColorSetARGB(0x14, 0x00, 0x00, 0x00),
      SkColorSetARGB(0x1E, 0x00, 0x00, 0x00),
      SkColorSetRGB(0x00, 0x71, 0xE8),
      false,
  };
  const PopupThemeSpec light_cap_off = {
      "Light · Capsule · Off state",
      SkColorSetRGB(0xF4, 0xF5, 0xF7),
      SkColorSetRGB(0x14, 0x15, 0x18),
      SkColorSetARGB(0x14, 0x00, 0x00, 0x00),
      SkColorSetARGB(0x1E, 0x00, 0x00, 0x00),
      SkColorSetRGB(0x00, 0x71, 0xE8),
      true,
  };
  const PopupThemeSpec dark_unavail = {
      "Dark · Standard · Engine unavailable",
      SkColorSetRGB(0x1E, 0x20, 0x25),
      SkColorSetRGB(0xF5, 0xF6, 0xF8),
      SkColorSetARGB(0x1C, 0xFF, 0xFF, 0xFF),
      SkColorSetARGB(0x24, 0xFF, 0xFF, 0xFF),
      SkColorSetRGB(0x38, 0x98, 0xFF),
      false,
  };

  struct RenderedCard {
    std::string caption;
    SkBitmap bitmap;
    gfx::Size dip_size;
  };
  std::vector<RenderedCard> cards;

  auto capture_card = [&](const PopupThemeSpec& spec,
                          bool enabled,
                          bool engine_available,
                          int muted_count,
                          const std::vector<Rule>& rules,
                          const std::u16string& draft_text,
                          bool trigger_add_error,
                          bool hover_first_rule,
                          bool hover_second_remove,
                          bool verify_geometry) {
    const uint64_t style_token = aux_theme::PreviewWindowStyle(
        spec.capsule ? aux_theme::WindowStyle::kStandardCapsule
                     : aux_theme::WindowStyle::kStandard);

    SetState(profile_.get(), enabled, engine_available, rules, /*tab_id=*/7,
             muted_count, /*add_error=*/false);

    auto widget = CreateThemedWidget(spec);
    auto active_lock = widget->LockPaintAsActive();
    auto row = CreateAuxNeuralFilterRowForTesting(
        profile_.get(), /*tab_id=*/7, "space-work", base::DoNothing(),
        base::DoNothing());
    auto* card = widget->SetContentsView(
        std::make_unique<PopoverCardView>(std::move(row)));
    card->LayoutToPreferred(kPanelContentWidth);

    // Collapsed, it is one of the panel's rows.
    if (verify_geometry) {
      EXPECT_EQ(card->content()->height(), kSiteRowHeight);
    }

    // Expand by clicking header button (first views::Button child).
    std::vector<views::Button*> buttons;
    CollectViews<views::Button>(card->content(), buttons);
    ASSERT_FALSE(buttons.empty());
    views::test::ButtonTestApi(buttons[0])
        .NotifyClick(MakeMouseClick(ui::EventType::kMousePressed));
    card->LayoutToPreferred(kPanelContentWidth);

    std::vector<views::Textfield*> fields;
    CollectViews<views::Textfield>(card->content(), fields);
    ASSERT_EQ(fields.size(), 1u);
    views::Textfield* input = fields[0];

    std::vector<views::Checkbox*> checkboxes;
    CollectViews<views::Checkbox>(card->content(), checkboxes);

    std::vector<views::ImageButton*> remove_buttons;
    CollectViews<views::ImageButton>(card->content(), remove_buttons);

    std::vector<views::LabelButton*> label_buttons;
    CollectViews<views::LabelButton>(card->content(), label_buttons);

    if (verify_geometry) {
      EXPECT_EQ(input->height(), 28);
      EXPECT_EQ(input->width(), kPanelContentWidth);
      for (views::Checkbox* cb : checkboxes) {
        EXPECT_EQ(cb->height(), 28);
      }
      for (views::ImageButton* rm : remove_buttons) {
        EXPECT_EQ(rm->size(), gfx::Size(24, 24));
      }
      // Verify Add button is disabled when input is empty and has 28px height.
      ASSERT_GE(label_buttons.size(), 2u);
      views::LabelButton* add_btn = nullptr;
      for (views::LabelButton* btn : label_buttons) {
        if (btn->GetText() == u"Add") {
          add_btn = btn;
          break;
        }
      }
      ASSERT_NE(add_btn, nullptr);
      EXPECT_EQ(add_btn->height(), 28);
      EXPECT_FALSE(add_btn->GetEnabled());
    }

    if (!draft_text.empty()) {
      input->RequestFocus();
      input->InsertOrReplaceText(draft_text);
      card->LayoutToPreferred(kPanelContentWidth);
      if (trigger_add_error) {
        // Trigger submit -> keeps text -> add_error reveals error label and
        // preserves user input without dropping it!
        ui::KeyEvent enter(ui::EventType::kKeyPressed, ui::VKEY_RETURN,
                           ui::EF_NONE);
        static_cast<views::View*>(input)->OnKeyPressed(enter);
        EXPECT_EQ(input->GetText(), draft_text);
        EXPECT_TRUE(input->GetReadOnly());
        SetState(profile_.get(), enabled, engine_available, rules, /*tab_id=*/7,
                 muted_count, /*add_error=*/true);
        card->LayoutToPreferred(kPanelContentWidth);
        EXPECT_EQ(input->GetText(), draft_text);
        EXPECT_FALSE(input->GetReadOnly());
      }
    }

    // Verify Flex priority on long global rule: checkbox keeps generous width
    // while "All Spaces" tag shrinks/elides first.
    if (spec.capsule && rules.size() == 1 && !checkboxes.empty()) {
      EXPECT_GT(checkboxes[0]->width(), 140);
    }

    if (hover_first_rule && !checkboxes.empty()) {
      checkboxes[0]->SetState(views::Button::STATE_HOVERED);
    }
    if (hover_second_remove && remove_buttons.size() >= 2) {
      remove_buttons[1]->SetState(views::Button::STATE_HOVERED);
    }

    card->LayoutToPreferred(kPanelContentWidth);
    cards.push_back({spec.caption, RenderView2x(card), card->size()});
    aux_theme::ClearWindowStylePreview(style_token);
  };

  // 1. Dark Standard: 2 rules (1 global hovered, 1 space unchecked with × hovered)
  capture_card(
      dark_std, true, true, 2,
      {MakeRule("r1", "Aux", "Aux", "global", "", true),
       MakeRule("r2", "Mute Dune spoilers", "Dune spoilers", "space",
                "space-work", false)},
      u"", false, /*hover_first_rule=*/true, /*hover_second_remove=*/true,
      /*verify_geometry=*/true);

  // 2. Dark Capsule: long global rule + focused input + enabled solid Add
  capture_card(
      dark_cap, true, true, 1,
      {MakeRule("r1", "Must posts about Aux web browser",
                "Aux web browser news and updates", "global", "", true)},
      u"Aux web browser", false, false, false, false);

  // 3. Light Standard: 0 rules + Add error preserving typed input
  capture_card(light_std, true, true, 0, {}, u"Aux web browser",
               /*trigger_add_error=*/true, false, false, false);

  // 4. Light Capsule: Off state (dimmed rule + Turn on in Settings)
  capture_card(light_cap_off, false, true, 0,
               {MakeRule("r1", "Aux", "Aux", "space", "space-work", true)},
               u"", false, false, false, false);

  // 5. Dark Standard: Engine unavailable (full C++ layout + Filtering unavailable)
  capture_card(
      dark_unavail, true, false, 0,
      {MakeRule("r1", "Aux", "Aux", "global", "", true)}, u"", false, false,
      false, false);

  // Optional 2x contact-sheet export when AUX_NEURAL_FILTER_SNAPSHOT_PATH is set.
  if (const char* out_env = std::getenv("AUX_NEURAL_FILTER_SNAPSHOT_PATH");
      out_env && *out_env) {
    constexpr int kMargin = 20;
    constexpr int kGap = 18;
    constexpr int kCaptionH = 22;
    constexpr int kBannerH = 26;
    int total_w = kMargin * 2 - kGap;
    int max_card_h = 0;
    for (const auto& c : cards) {
      total_w += c.dip_size.width() + kGap;
      max_card_h = std::max(max_card_h, c.dip_size.height());
    }
    const int total_h = kMargin * 2 + kBannerH + kCaptionH + max_card_h;

    gfx::Canvas sheet(gfx::Size(total_w, total_h), /*image_scale=*/2.0f,
                      /*is_opaque=*/true);
    sheet.DrawColor(SkColorSetRGB(0x14, 0x15, 0x18));
    const gfx::FontList banner_font =
        gfx::FontList().DeriveWithSizeDelta(-1);
    sheet.DrawStringRectWithFlags(
        u"Real compiled Chromium Views 2x capture of aux_neural_filter_row.cc "
        u"(PaintPopupSurface + CreateAuxNeuralFilterRowForTesting)",
        banner_font, SkColorSetRGB(0xB5, 0xBA, 0xC1),
        gfx::Rect(kMargin, kMargin, total_w - kMargin * 2, kBannerH),
        gfx::Canvas::TEXT_ALIGN_LEFT);

    int x = kMargin;
    const int cap_y = kMargin + kBannerH;
    const int card_y = cap_y + kCaptionH;
    for (const auto& c : cards) {
      sheet.DrawStringRectWithFlags(
          base::UTF8ToUTF16(c.caption), banner_font,
          SkColorSetRGB(0x9E, 0xA4, 0xAC),
          gfx::Rect(x, cap_y, c.dip_size.width(), kCaptionH),
          gfx::Canvas::TEXT_ALIGN_LEFT);
      sheet.DrawImageInt(gfx::ImageSkia::CreateFromBitmap(c.bitmap, 2.0f), x,
                         card_y);
      x += c.dip_size.width() + kGap;
    }

    auto png = gfx::PNGCodec::EncodeBGRASkBitmap(sheet.GetBitmap(), false);
    ASSERT_TRUE(png.has_value());
    ASSERT_TRUE(base::WriteFile(base::FilePath(out_env), *png));
  }
}

}  // namespace aux::neural_filter
