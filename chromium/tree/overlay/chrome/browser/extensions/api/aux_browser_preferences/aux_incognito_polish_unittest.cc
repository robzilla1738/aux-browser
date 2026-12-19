// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include <memory>

#include "build/build_config.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/buildflags.h"
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "chrome/browser/content_settings/page_specific_content_settings_delegate.h"
#include "chrome/browser/ui/content_settings/content_setting_image_model.h"
#include "chrome/browser/ui/content_settings/content_setting_image_view_delegate.h"
#include "chrome/browser/ui/layout_constants.h"
#include "chrome/browser/ui/page_action/page_action_icon_type.h"
#include "chrome/browser/ui/views/frame/aux_tab_search_bubble.h"
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_button.h"
#include "chrome/browser/ui/views/location_bar/content_setting_image_view.h"
#include "chrome/browser/ui/views/location_bar/icon_label_bubble_view.h"
#include "chrome/browser/ui/views/page_action/page_action_view.h"
#include "chrome/browser/ui/views/page_action/page_action_view_params.h"
#include "chrome/grit/generated_resources.h"
#include "chrome/test/base/chrome_render_view_host_test_harness.h"
#include "chrome/test/base/testing_profile.h"
#include "chrome/test/views/chrome_views_test_base.h"
#include "components/content_settings/browser/page_specific_content_settings.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/content_settings/core/common/content_settings.h"
#include "components/content_settings/core/common/content_settings_types.h"
#include "components/omnibox/browser/vector_icons.h"
#include "content/public/test/browser_task_environment.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/common/extension_builder.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/actions/actions.h"
#include "ui/base/interaction/element_identifier.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/vector_icons.h"
#include "url/gurl.h"

namespace aux {
namespace {

void ExpectAuxGhostVectorIcon(const gfx::VectorIcon& icon) {
  ASSERT_FALSE(icon.is_empty()) << (icon.name ? icon.name : "<unnamed>");
  const auto& path = icon.reps[0].path;
  ASSERT_GE(path.size(), 14u) << (icon.name ? icon.name : "<unnamed>");
  // Canonical Lucide Ghost (matching aux_ghost_icons.inc): 24-unit grid,
  // 1.75 stroke, right eye (15,10..11), ghost body starting at (7.528,20.472),
  // and left eye (9,10..11) at the end.
  EXPECT_EQ(path[0].command, gfx::CANVAS_DIMENSIONS);
  EXPECT_FLOAT_EQ(path[1].arg, 24.0f);
  EXPECT_EQ(path[2].command, gfx::STROKE);
  EXPECT_FLOAT_EQ(path[3].arg, 1.75f);
  EXPECT_EQ(path[4].command, gfx::MOVE_TO);
  EXPECT_FLOAT_EQ(path[5].arg, 15.0f);
  EXPECT_FLOAT_EQ(path[6].arg, 10.0f);
  EXPECT_EQ(path[7].command, gfx::V_LINE_TO);
  EXPECT_FLOAT_EQ(path[8].arg, 11.0f);
  EXPECT_EQ(path[9].command, gfx::MOVE_TO);
  EXPECT_FLOAT_EQ(path[10].arg, 7.528f);
  EXPECT_FLOAT_EQ(path[11].arg, 20.472f);
  const size_t n = path.size();
  EXPECT_EQ(path[n - 6].command, gfx::CLOSE);
  EXPECT_EQ(path[n - 5].command, gfx::MOVE_TO);
  EXPECT_FLOAT_EQ(path[n - 4].arg, 9.0f);
  EXPECT_FLOAT_EQ(path[n - 3].arg, 10.0f);
  EXPECT_EQ(path[n - 2].command, gfx::V_LINE_TO);
  EXPECT_FLOAT_EQ(path[n - 1].arg, 11.0f);
}

#if BUILDFLAG(ENABLE_AUX_BROWSER) && BUILDFLAG(IS_MAC)
TEST(AuxIncognitoPolishTest, LocationBarTrailingIconMatchesSiblingActionSize) {
  EXPECT_EQ(GetLayoutConstant(LayoutConstant::kLocationBarTrailingIconSize),
            GetLayoutConstant(LayoutConstant::kLocationBarIconSize));
  EXPECT_EQ(GetLayoutConstant(LayoutConstant::kLocationBarTrailingIconSize), 16);
  EXPECT_EQ(GetLayoutInsets(LOCATION_BAR_PAGE_ACTION_ICON_PADDING),
            gfx::Insets::VH(4, 4));
}

TEST(AuxIncognitoPolishTest, IncognitoVectorIconsUseAuxGhostGlyph) {
  ExpectAuxGhostVectorIcon(
      SidebarProfileVectorIcon(SidebarProfileGlyph::kIncognito));
  ExpectAuxGhostVectorIcon(::kIncognitoIcon);
  ExpectAuxGhostVectorIcon(::kIncognitoCircleFilledIcon);
  ExpectAuxGhostVectorIcon(::kIncognitoOldIcon);
  ExpectAuxGhostVectorIcon(::kIncognitoRefreshMenuOldIcon);
  ExpectAuxGhostVectorIcon(omnibox::kIncognitoIcon);
  ExpectAuxGhostVectorIcon(omnibox::kIncognitoCr2023OldIcon);
  ExpectAuxGhostVectorIcon(views::kIncognitoIcon);

  // Guest keeps its own distinct glyph and is not conflated with Incognito.
  EXPECT_NE(&SidebarProfileVectorIcon(SidebarProfileGlyph::kGuest),
            &SidebarProfileVectorIcon(SidebarProfileGlyph::kIncognito));
}

TEST(AuxIncognitoPolishTest,
     SpanningModeIncognitoCommandBarUsesOriginalWebContentsProfile) {
  content::BrowserTaskEnvironment task_environment;
  TestingProfile regular_profile;
  TestingProfile unrelated_profile;
  Profile* otr_profile =
      regular_profile.GetPrimaryOTRProfile(/*create_if_needed=*/true);
  ASSERT_TRUE(otr_profile);

  auto spanning_agent =
      extensions::ExtensionBuilder("Aux Agent")
          .SetID(kAgentExtensionId)
          .SetLocation(extensions::mojom::ManifestLocation::kComponent)
          .SetManifestKey("incognito", "spanning")
          .Build();
  auto* registry = extensions::ExtensionRegistry::Get(otr_profile);
  ASSERT_TRUE(registry);
  registry->AddEnabled(spanning_agent);

  EXPECT_EQ(GetAuxCommandBarWebContentsProfileForTesting(&regular_profile),
            &regular_profile);
  EXPECT_EQ(GetAuxCommandBarWebContentsProfileForTesting(otr_profile),
            &regular_profile);
  EXPECT_TRUE(AuxCommandBarProfileMatchesWebContentsForTesting(
      otr_profile, &regular_profile));
  EXPECT_TRUE(AuxCommandBarProfileMatchesWebContentsForTesting(
      &regular_profile, &regular_profile));
  EXPECT_FALSE(AuxCommandBarProfileMatchesWebContentsForTesting(
      &regular_profile, otr_profile));
  EXPECT_FALSE(AuxCommandBarProfileMatchesWebContentsForTesting(
      otr_profile, &unrelated_profile));

  // A split-mode extension keeps its own OTR WebContents context.
  registry->RemoveEnabled(kAgentExtensionId);
  auto split_agent =
      extensions::ExtensionBuilder("Aux Agent Split")
          .SetID(kAgentExtensionId)
          .SetLocation(extensions::mojom::ManifestLocation::kComponent)
          .SetManifestKey("incognito", "split")
          .Build();
  registry->AddEnabled(split_agent);
  EXPECT_EQ(GetAuxCommandBarWebContentsProfileForTesting(otr_profile),
            otr_profile);
  EXPECT_FALSE(AuxCommandBarProfileMatchesWebContentsForTesting(
      otr_profile, &regular_profile));
}

class AuxAddressBarClipboardTest : public ChromeRenderViewHostTestHarness {
 public:
  void SetUp() override {
    ChromeRenderViewHostTestHarness::SetUp();
    NavigateAndCommit(GURL("https://example.com/"));
    content_settings::PageSpecificContentSettings::CreateForWebContents(
        web_contents(),
        std::make_unique<PageSpecificContentSettingsDelegate>(web_contents()));
  }
};

TEST_F(AuxAddressBarClipboardTest,
       ClipboardIconHidesWhenAllowedAndShowsOnlyWhenBlocked) {
  auto* pscs = content_settings::PageSpecificContentSettings::GetForFrame(
      web_contents()->GetPrimaryMainFrame());
  ASSERT_TRUE(pscs);
  auto model = ContentSettingImageModel::CreateForContentType(
      ContentSettingImageModel::ImageType::kClipboardReadWrite);
  ASSERT_TRUE(model);

  // Hidden by default.
  model->Update(web_contents());
  EXPECT_FALSE(model->is_visible());

  // Allowing clipboard access must NOT leave the clipboard icon in the bar.
  pscs->OnContentAllowed(ContentSettingsType::CLIPBOARD_READ_WRITE);
  model->Update(web_contents());
  EXPECT_FALSE(model->is_visible());

  // Blocking clipboard access surfaces the blocked icon at sibling 16×16 DIP.
  pscs->OnContentBlocked(ContentSettingsType::CLIPBOARD_READ_WRITE);
  model->Update(web_contents());
  EXPECT_TRUE(model->is_visible());
  EXPECT_EQ(model->get_tooltip(),
            l10n_util::GetStringUTF16(IDS_BLOCKED_CLIPBOARD_MESSAGE));
  EXPECT_EQ(model->GetIcon(SK_ColorWHITE).Size(), gfx::Size(16, 16));

  // Allowing clipboard for this origin (e.g. clicking Allow in the bubble or
  // Site Controls) hides the clipboard icon immediately.
  auto* map = HostContentSettingsMapFactory::GetForProfile(profile());
  ASSERT_TRUE(map);
  const GURL url("https://example.com/");
  map->SetContentSettingDefaultScope(
      url, url, ContentSettingsType::CLIPBOARD_READ_WRITE,
      CONTENT_SETTING_ALLOW);
  model->Update(web_contents());
  EXPECT_FALSE(model->is_visible());
}

class StubIconLabelDelegate : public IconLabelBubbleView::Delegate,
                              public ContentSettingImageViewDelegate {
 public:
  SkColor GetIconLabelBubbleSurroundingForegroundColor() const override {
    return SK_ColorWHITE;
  }
  SkColor GetIconLabelBubbleBackgroundColor() const override {
    return SK_ColorBLACK;
  }
  bool ShouldHideContentSettingImage() override { return false; }
  content::WebContents* GetContentSettingWebContents() override {
    return nullptr;
  }
  ContentSettingBubbleModelDelegate* GetContentSettingBubbleModelDelegate()
      override {
    return nullptr;
  }
};

using AuxAddressBarIconParityTest = ChromeViewsTestBase;

TEST_F(AuxAddressBarIconParityTest,
       ContentSettingAndPageActionViewsMatchSiblingChrome) {
  StubIconLabelDelegate delegate;

  // Every ContentSettingImageView uses sibling 4 DIP insets (24×24 with 16 DIP
  // icon) and 6 DIP rounded corners when collapsed.
  auto content_view = std::make_unique<ContentSettingImageView>(
      ContentSettingImageModel::CreateForContentType(
          ContentSettingImageModel::ImageType::kClipboardReadWrite),
      &delegate, &delegate, /*browser=*/nullptr, gfx::FontList());
  EXPECT_EQ(content_view->GetInsets(), gfx::Insets::VH(4, 4));
  EXPECT_EQ(content_view->GetCornerRadii(), gfx::RoundedCornersF(6));

  // PageActionView constructed with LocationBarView's layout constants matches
  // the exact same 16 DIP icon, 4 DIP insets (24×24 box), and 6 DIP corners.
  auto action_item = actions::ActionItem::Builder().SetActionId(1).Build();
  page_actions::PageActionViewParams params{
      .icon_size =
          GetLayoutConstant(LayoutConstant::kLocationBarTrailingIconSize),
      .icon_insets = GetLayoutInsets(LOCATION_BAR_PAGE_ACTION_ICON_PADDING),
      .icon_label_bubble_delegate = &delegate,
  };
  auto page_action_view = std::make_unique<page_actions::PageActionView>(
      action_item.get(), params, PageActionIconType::kCookieControls,
      ui::ElementIdentifier());
  EXPECT_EQ(params.icon_size, 16);
  EXPECT_EQ(page_action_view->GetInsets(), gfx::Insets::VH(4, 4));
  EXPECT_EQ(page_action_view->GetCornerRadii(), gfx::RoundedCornersF(6));
}
#endif

}  // namespace
}  // namespace aux
