// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_developer_bar.h"

#include <algorithm>
#include <memory>
#include <string>
#include <vector>

#include "base/test/bind.h"
#include "chrome/browser/ui/views/aux_site_row.h"
#include "chrome/browser/ui/views/frame/aux_devtools_layout.h"
#include "chrome/test/base/testing_profile.h"
#include "chrome/test/views/chrome_views_test_base.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/web_contents.h"
#include "content/public/test/test_renderer_host.h"
#include "content/public/test/web_contents_tester.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/test/button_test_api.h"
#include "ui/views/view_utils.h"
#include "url/gurl.h"

namespace aux {
namespace {

class DeveloperBarTest : public ChromeViewsTestBase {
 protected:
  std::unique_ptr<content::WebContents> Page(const char* address) {
    auto page =
        content::WebContentsTester::CreateTestWebContents(&profile_, nullptr);
    content::WebContentsTester::For(page.get())
        ->NavigateAndCommit(GURL(address));
    return page;
  }

  TestingProfile profile_;
  content::RenderViewHostTestEnabler render_hosts_;
};

TEST_F(DeveloperBarTest, LoopbackShowsFullRouteWithoutExposingCredentials) {
  DeveloperBar bar;
  auto page = Page("http://localhost:3000/orders/842?view=compact#total");
  ASSERT_TRUE(bar.UpdateOmnibox(page.get(), 450));
  EXPECT_EQ(u"http://localhost:3000/orders/842?view=compact#total",
            bar.FullAddress());
  content::WebContentsTester::For(page.get())
      ->NavigateAndCommit(
          GURL("http://localhost:3000/orders/842?view=compact#footer"));
  EXPECT_EQ(u"http://localhost:3000/orders/842?view=compact#footer",
            bar.FullAddress());
  page = Page("http://user:pass@[::1]:5173/design");
  ASSERT_TRUE(bar.UpdateOmnibox(page.get(), 450));
  EXPECT_EQ(u"http://[::1]:5173/design", bar.FullAddress());
  page = Page("https://localhost.example.test/localhost");
  EXPECT_FALSE(bar.UpdateOmnibox(page.get(), 450));
  EXPECT_FALSE(bar.GetVisible());
  EXPECT_FALSE(CreateDeveloperSiteRow(*Page("about:blank")));
}

TEST_F(DeveloperBarTest, OverrideFollowsOriginAndRestoresAutomatic) {
  DeveloperBar bar;
  auto first = Page("http://localhost:3000/a");
  auto second = Page("http://localhost:4000/b");
  auto row = CreateDeveloperSiteRow(*first);
  ASSERT_TRUE(row);
  auto* choice = views::AsViewClass<SiteChoiceRow>(row.get());
  ASSERT_TRUE(choice);
  EXPECT_EQ(0u, choice->current());
  EXPECT_EQ(kSiteRowHeight, row->GetPreferredSize({}).height());
  EXPECT_TRUE(bar.UpdateOmnibox(first.get(), 400));
  choice->Choose(2);
  EXPECT_EQ(2u, choice->current());
  EXPECT_FALSE(bar.UpdateOmnibox(first.get(), 400));
  EXPECT_TRUE(bar.UpdateOmnibox(second.get(), 400));
  content::WebContentsTester::For(first.get())
      ->NavigateAndCommit(GURL("http://localhost:3000/another?route"));
  EXPECT_FALSE(bar.UpdateOmnibox(first.get(), 400));
  choice->Choose(0);
  EXPECT_TRUE(bar.UpdateOmnibox(first.get(), 400));
  auto staging = Page("https://staging.example.test/");
  EXPECT_FALSE(bar.UpdateOmnibox(staging.get(), 400));
  auto staging_row = CreateDeveloperSiteRow(*staging);
  ASSERT_TRUE(staging_row);
  auto* staging_choice = views::AsViewClass<SiteChoiceRow>(staging_row.get());
  ASSERT_TRUE(staging_choice);
  staging_choice->Choose(1);
  EXPECT_TRUE(bar.UpdateOmnibox(staging.get(), 400));
  staging.reset();
  EXPECT_FALSE(bar.ShowInPane());
}

// The site panel's rows stay one line tall whatever their words, name
// themselves in full to screen readers, and report what they turn to.
TEST_F(DeveloperBarTest, SiteRowsKeepOneHeight) {
  SiteRow row(views::Button::PressedCallback(), &gfx::VectorIcon::EmptyIcon(),
              std::u16string(200, u'x'), SiteRow::Trailing::kMore);
  row.SetValue(std::u16string(200, u'y'));
  EXPECT_EQ(kSiteRowHeight, row.GetHeightForWidth(200));
  row.SetTitle(u"Camera");
  row.SetValue(u"Allowed");
  EXPECT_EQ(u"Camera, Allowed", row.GetViewAccessibility().GetCachedName());

  std::vector<bool> turned;
  SiteSwitchRow toggle(gfx::VectorIcon::EmptyIcon(), u"Changes", false,
                       base::BindLambdaForTesting(
                           [&](bool on) { turned.push_back(on); }));
  EXPECT_EQ(kSiteRowHeight, toggle.GetHeightForWidth(200));
  views::test::ButtonTestApi(&toggle).NotifyDefaultMouseClick();
  EXPECT_TRUE(toggle.GetIsOn());
  views::test::ButtonTestApi(&toggle).NotifyDefaultMouseClick();
  EXPECT_EQ(std::vector<bool>({true, false}), turned);
}

TEST_F(DeveloperBarTest, NarrowDockUsesTheAreaBelowThePage) {
  using devtools::DockSide;
  const gfx::Rect narrow(0, 40, 134, 600);
  const gfx::Rect stacked_page(0, 0, 134, 300);
  gfx::Rect tools;
  gfx::Rect page;
  for (auto side : {DockSide::kLeft, DockSide::kRight, DockSide::kBottom}) {
    DevToolsContentsResizingStrategy strategy(side, stacked_page);
    LayoutDockedDevTools(strategy, narrow, &tools, &page);
    EXPECT_EQ(narrow, tools);
    EXPECT_EQ(gfx::Rect(0, 40, 134, 300), page);
    EXPECT_EQ(side, strategy.dock_side());
  }
  // Once there is room, keep Chromium's normal side-dock minimum.
  DevToolsContentsResizingStrategy right(DockSide::kRight,
                                        gfx::Rect(0, 0, 300, 600));
  LayoutDockedDevTools(right, gfx::Rect(0, 40, 400, 600), &tools, &page);
  EXPECT_EQ(gfx::Rect(0, 40, 150, 600), page);
}

TEST_F(DeveloperBarTest, NarrowFieldRetainsMoreAndRespectsPinOrder) {
  DeveloperBar bar;
  auto page = Page("http://127.0.0.1:3000/");
  ASSERT_TRUE(bar.UpdateOmnibox(page.get(), 500));
  const int defaults = bar.GetPreferredSize().width();
  auto* network = bar.children()[2].get();
  auto* console = bar.children()[1].get();
  profile_.GetPrefs()->SetList("aux.developer_tools.actions",
                               base::ListValue()
                                   .Append("network")
                                   .Append("console")
                                   .Append("console")
                                   .Append("unknown"));
  ASSERT_TRUE(bar.UpdateOmnibox(page.get(), 500));
  EXPECT_EQ(network, bar.children().front());
  EXPECT_EQ(console, bar.children()[1]);
  const int two_pinned = bar.GetPreferredSize().width();
  EXPECT_LT(two_pinned, defaults);
  ASSERT_TRUE(bar.UpdateOmnibox(page.get(), two_pinned / 3));
  EXPECT_TRUE(bar.GetVisible());
  EXPECT_EQ(two_pinned / 3, bar.GetPreferredSize().width());
  bar.SetSize(bar.GetPreferredSize());
  bar.DeprecatedLayoutImmediately();
  EXPECT_EQ(1, std::ranges::count_if(bar.children(), [](const auto& child) {
              return child->GetVisible();
            }));
  profile_.GetPrefs()->ClearPref("aux.developer_tools.actions");
  ASSERT_TRUE(bar.UpdateOmnibox(page.get(), 500));
  EXPECT_EQ(defaults, bar.GetPreferredSize().width());
}

}  // namespace
}  // namespace aux
