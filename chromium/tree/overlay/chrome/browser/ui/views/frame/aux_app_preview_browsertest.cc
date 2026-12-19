// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
// The pinned web app preview card (aux_app_preview.h), on a real pinned tile
// in the sidebar. It goes once the pointer has left its pin, even when the
// pin's page changes during the grace, as X's notification count changes its
// title; the pointer crossing a Tabs row on its way to the card doesn't put it
// away; the sidebar the pin is in holds while the card is up; and a mail or
// calendar app's card is its header and what the app says, with no picture,
// from the start. A sidebar Tabs row's ordinary hover card goes when its window
// goes to the back or hides.
// Aux's sealed startup refuses this binary outside the packaged app ("packaged
// identity"), by design, so the release guest check asserts these cases on the
// packaged candidate (scripts/release/guest_check_ui.py).
#include "chrome/browser/ui/views/frame/aux_app_preview.h"

#include <algorithm>
#include <memory>
#include <string>
#include <string_view>
#include <utility>

#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/test/bind.h"
#include "base/test/run_until.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_prefs.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/grit/generated_resources.h"
#include "chrome/test/base/in_process_browser_test.h"
#include "chrome/test/base/ui_test_utils.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/web_contents.h"
#include "content/public/test/browser_test.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/window_open_disposition.h"
#include "ui/events/event.h"
#include "ui/events/event_utils.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/view.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/any_widget_observer.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "url/gurl.h"

namespace aux {
namespace {

// Whether `view` or a view in it is the card's picture.
bool HasPicture(const views::View& view) {
  return view.GetClassName() == std::string_view("CardPicture") ||
         std::ranges::any_of(view.children(),
                             [](const views::View* child) { return HasPicture(*child); });
}

// Whether `view` or a view in it is a label reading `text`.
bool Says(const views::View& view, const std::u16string& text) {
  if (const auto* label = views::AsViewClass<views::Label>(&view); label && label->GetText() == text)
    return true;
  return std::ranges::any_of(view.children(),
                             [&text](const views::View* child) { return Says(*child, text); });
}

bool Closed(const base::WeakPtr<views::Widget>& card) {
  return !card || card->IsClosed();
}

// The first drawn view in `root` of the class `name` that `match` takes.
template <typename Match>
views::View* Find(views::View& root, std::string_view name, const Match& match) {
  if (root.GetClassName() == name && root.IsDrawn() && match(root))
    return &root;
  for (views::View* child : root.children()) {
    if (auto* found = Find(*child, name, match))
      return found;
  }
  return nullptr;
}

// The pointer coming onto and leaving a view, as the root view tells it.
void Enter(views::View& view) {
  view.OnMouseEntered(ui::MouseEvent(ui::EventType::kMouseEntered, gfx::PointF(), gfx::PointF(),
                                     ui::EventTimeForNow(), ui::EF_NONE, ui::EF_NONE));
}
void Leave(views::View& view) {
  view.OnMouseExited(ui::MouseEvent(ui::EventType::kMouseExited, gfx::PointF(), gfx::PointF(),
                                    ui::EventTimeForNow(), ui::EF_NONE, ui::EF_NONE));
}

GURL Page(std::string_view title) {
  return GURL(std::string("data:text/html,<title>") + std::string(title) + "</title>");
}

class AuxAppPreviewBrowserTest : public InProcessBrowserTest {
 protected:
  void SetUpOnMainThread() override {
    InProcessBrowserTest::SetUpOnMainThread();
    browser()->GetProfile()->GetPrefs()->SetBoolean(app_preview::kEnabledPref, true);
    previews_ = AuxAppPreviewController::For(*browser());
    ASSERT_TRUE(previews_);
    // A pin, as a tile in the sidebar is: a view in the browser window.
    pin_ = BrowserView::GetBrowserViewForBrowser(browser())->AddChildView(
        std::make_unique<views::View>());
    pin_->SetBounds(0, 0, 32, 32);
    ASSERT_TRUE(pin_->IsDrawn());
  }

  void TearDownOnMainThread() override {
    previews_->Dismiss();
    pin_ = nullptr;
    previews_ = nullptr;
    InProcessBrowserTest::TearDownOnMainThread();
  }

  static AuxAppPreviewController::Target Pin(std::u16string title, std::string_view url) {
    AuxAppPreviewController::Target target;
    target.key = std::string(url);
    target.title = std::move(title);
    target.url = GURL(url);
    return target;
  }

  // Runs `hover` and waits for the card it raises for `anchor`; the card's
  // window.
  base::WeakPtr<views::Widget> ShownFor(views::View& anchor, base::OnceClosure hover) {
    base::WeakPtr<views::Widget> card;
    views::AnyWidgetObserver observer(views::test::AnyWidgetTestPasskey{});
    observer.set_shown_callback(base::BindLambdaForTesting([&](views::Widget* widget) {
      auto* delegate = widget->widget_delegate();
      auto* bubble = delegate ? delegate->AsBubbleDialogDelegate() : nullptr;
      if (bubble && bubble->GetAnchorView() == &anchor)
        card = widget->GetWeakPtr();
    }));
    std::move(hover).Run();
    EXPECT_TRUE(base::test::RunUntil([&] { return card && previews_->IsShowingFor(anchor); }));
    return card;
  }

  // Rests the pointer on the stand-in pin until its card shows.
  base::WeakPtr<views::Widget> HoverUntilShown(AuxAppPreviewController::Target target) {
    return ShownFor(*pin_, base::BindLambdaForTesting(
                               [&] { previews_->Hover(*pin_, std::move(target)); }));
  }

  VerticalTabStripRegionView* Sidebar() {
    return BrowserView::GetBrowserViewForBrowser(browser())->vertical_tab_strip_region_view();
  }

  // Pins the current tab, showing `title`'s page, and waits for its tile in
  // the sidebar's pins.
  views::View* PinTile(std::string_view title) {
    EXPECT_TRUE(ui_test_utils::NavigateToURL(browser(), Page(title)));
    browser()->tab_strip_model()->SetTabPinned(0, true);
    views::View* tile = nullptr;
    EXPECT_TRUE(base::test::RunUntil([&] {
      tile = Sidebar() ? Find(*Sidebar(), "EntryView", [](views::View&) { return true; })
                       : nullptr;
      return !!tile;
    }));
    return tile;
  }

  // Rests the pointer on a real tile until its card shows.
  base::WeakPtr<views::Widget> HoverTileUntilShown(views::View& tile) {
    return ShownFor(tile, base::BindLambdaForTesting([&] { Enter(tile); }));
  }

  // Opens `title`'s page in a background tab and waits for its row in the
  // Space's Tabs.
  views::View* BackgroundTabRow(std::string_view title) {
    EXPECT_TRUE(ui_test_utils::NavigateToURLWithDisposition(
        browser(), Page(title), WindowOpenDisposition::kNewBackgroundTab,
        ui_test_utils::BROWSER_TEST_WAIT_FOR_LOAD_STOP));
    const std::u16string label(title.begin(), title.end());
    views::View* row = nullptr;
    EXPECT_TRUE(base::test::RunUntil([&] {
      row = Sidebar() ? Find(*Sidebar(), "OrganizationTreeRow",
                             [&label](views::View& view) { return Says(view, label); })
                      : nullptr;
      return !!row;
    }));
    return row;
  }

  // Rests the pointer on a Tabs row until its ordinary hover card
  // (TabHoverCardBubbleView) shows.
  base::WeakPtr<views::Widget> HoverRowUntilCardShown(views::View& row) {
    base::WeakPtr<views::Widget> card;
    views::AnyWidgetObserver observer(views::test::AnyWidgetTestPasskey{});
    observer.set_shown_callback(base::BindLambdaForTesting([&](views::Widget* widget) {
      auto* delegate = widget->widget_delegate();
      auto* bubble = delegate ? delegate->AsBubbleDialogDelegate() : nullptr;
      if (bubble && bubble->GetAnchorView() == &row)
        card = widget->GetWeakPtr();
    }));
    Enter(row);
    EXPECT_TRUE(base::test::RunUntil([&] { return card && card->IsVisible(); }));
    return card;
  }

  static bool Away(const base::WeakPtr<views::Widget>& card) {
    return Closed(card) || !card->IsVisible();
  }

  raw_ptr<AuxAppPreviewController> previews_ = nullptr;
  raw_ptr<views::View> pin_ = nullptr;
};

// The stuck x.com card: the pointer left the tile, and during the grace the
// page's count changed its title. The tab reports it, the pins refresh and the
// tile updates (VerticalPinnedTabEntriesView::Refresh, EntryView::Update):
// the card shows the new title and still goes. When the tile's update raised
// the card as a hover, it cancelled the grace and the card stayed.
IN_PROC_BROWSER_TEST_F(AuxAppPreviewBrowserTest, GoesWhenThePinChangesAfterThePointerLeft) {
  views::View* tile = PinTile("(13) Notifications / X");
  ASSERT_TRUE(tile);
  const auto card = HoverTileUntilShown(*tile);
  ASSERT_TRUE(card);
  Leave(*tile);
  content::WebContents* page = browser()->tab_strip_model()->GetWebContentsAt(0);
  page->UpdateTitleForEntry(page->GetController().GetLastCommittedEntry(),
                            u"(14) Notifications / X");
  EXPECT_TRUE(base::test::RunUntil([&] {
    return Closed(card) || Says(*card->GetRootView(), u"(14) Notifications / X");
  }));
  EXPECT_TRUE(base::test::RunUntil([&] { return Closed(card); }));
  EXPECT_FALSE(previews_->IsShowingFor(*tile));
}

// The pointer leaves a tile and crosses a Tabs row on its way into the card.
// The row's own hover card waits the hover pause; the preview keeps its grace
// and is still there to be reached, and goes when the grace ends. Entering the
// row used to put the preview away at once.
IN_PROC_BROWSER_TEST_F(AuxAppPreviewBrowserTest, CrossingATabsRowKeepsTheGrace) {
  views::View* tile = PinTile("X");
  ASSERT_TRUE(tile);
  views::View* row = BackgroundTabRow("Second");
  ASSERT_TRUE(row);
  const auto card = HoverTileUntilShown(*tile);
  ASSERT_TRUE(card);
  Leave(*tile);
  Enter(*row);
  EXPECT_FALSE(Closed(card));
  EXPECT_TRUE(previews_->IsShowingFor(*tile));
  EXPECT_TRUE(base::test::RunUntil([&] { return Closed(card); }));
  Leave(*row);
}

// While the card is up the sidebar its pin is in holds (auto-hide's sidebar
// over the page would otherwise slide away as the pointer leaves it for the
// card), and lets go when the card goes. A pin outside the sidebar holds
// nothing.
IN_PROC_BROWSER_TEST_F(AuxAppPreviewBrowserTest, HoldsTheSidebarWhileTheCardIsUp) {
  views::View* tile = PinTile("X");
  ASSERT_TRUE(tile);
  const auto card = HoverTileUntilShown(*tile);
  ASSERT_TRUE(card);
  EXPECT_TRUE(previews_->HoldsSidebarForTesting());
  previews_->Dismiss();
  EXPECT_FALSE(previews_->HoldsSidebarForTesting());
  ASSERT_TRUE(base::test::RunUntil([&] { return Closed(card); }));

  ASSERT_TRUE(HoverUntilShown(Pin(u"X", "https://x.com/")));
  EXPECT_FALSE(previews_->HoldsSidebarForTesting());
}

// A mail app's card is its header and what the app says (Outlook's unread
// count from its title, at Microsoft 365's newer address); any other page's
// card keeps its picture.
IN_PROC_BROWSER_TEST_F(AuxAppPreviewBrowserTest, AppCardsHaveNoPicture) {
  const auto mail =
      HoverUntilShown(Pin(u"Inbox (3) - Outlook", "https://outlook.cloud.microsoft/mail/"));
  ASSERT_TRUE(mail);
  EXPECT_FALSE(HasPicture(*mail->GetRootView()));
  EXPECT_TRUE(Says(*mail->GetRootView(),
                   l10n_util::GetPluralStringFUTF16(IDS_AUX_APP_PREVIEW_UNREAD, 3)));
  previews_->Dismiss();
  ASSERT_TRUE(base::test::RunUntil([&] { return Closed(mail); }));

  const auto site = HoverUntilShown(Pin(u"X", "https://x.com/"));
  ASSERT_TRUE(site);
  EXPECT_TRUE(HasPicture(*site->GetRootView()));
}

// A Tabs row's hover card goes when its window goes to the back, as it does
// when the Install-as-app dialog, another app or a menu takes the keyboard. The
// pointer's leaving the row never reaches the window then, and the card stayed
// over the dialog (build 762, fixed in 763 by EventSniffer watching the window).
// AppKit's resign-key reaches views as this activation change; the test can't
// take the keyboard from its own window, which a test launcher needn't hold.
IN_PROC_BROWSER_TEST_F(AuxAppPreviewBrowserTest, TabCardGoesWhenTheWindowGoesToTheBack) {
  views::View* row = BackgroundTabRow("Second");
  ASSERT_TRUE(row);
  const auto card = HoverRowUntilCardShown(*row);
  ASSERT_TRUE(card);
  views::Widget* window = BrowserView::GetBrowserViewForBrowser(browser())->GetWidget();
  window->OnNativeWidgetActivationChanged(false);
  EXPECT_TRUE(base::test::RunUntil([&] { return Away(card); }));
  window->OnNativeWidgetActivationChanged(true);
  Leave(*row);
}

// And when its window hides.
IN_PROC_BROWSER_TEST_F(AuxAppPreviewBrowserTest, TabCardGoesWhenTheWindowHides) {
  views::View* row = BackgroundTabRow("Second");
  ASSERT_TRUE(row);
  const auto card = HoverRowUntilCardShown(*row);
  ASSERT_TRUE(card);
  views::Widget* window = BrowserView::GetBrowserViewForBrowser(browser())->GetWidget();
  window->Hide();
  EXPECT_TRUE(base::test::RunUntil([&] { return Away(card); }));
  Leave(*row);
  window->Show();
}

}  // namespace
}  // namespace aux
