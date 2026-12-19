// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
// Check the first frame, replacement of the content view and dismissal before presentation.
#include "chrome/browser/ui/views/frame/aux_element_popout.h"

#include "base/memory/weak_ptr.h"
#include "base/test/bind.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/test/base/in_process_browser_test.h"
#include "chrome/test/base/ui_test_utils.h"
#include "content/public/browser/web_contents.h"
#include "content/public/test/browser_test.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/views/test/widget_test.h"
#include "ui/views/widget/any_widget_observer.h"
#include "ui/views/widget/widget.h"
#include "ui/views/window/client_view.h"
#include "ui/views/window/non_client_view.h"
#include "url/gurl.h"

namespace aux {
namespace {

constexpr char kWindowName[] = "AuxElementPopOut";

// A page with a block at its top left, and that block as an area of the view.
constexpr char kPage[] =
    "data:text/html,<body style='margin:0'><div style='width:300px;"
    "height:150px;background:rgb(40,120,200)'></div>";
constexpr gfx::RectF kBlock(0, 0, 300, 150);

class AuxElementPopOutTest : public InProcessBrowserTest {
 protected:
  content::WebContents* Page() {
    return browser()->tab_strip_model()->GetActiveWebContents();
  }

  void Open() {
    ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), GURL(kPage)));
    ASSERT_TRUE(CanPopOutAux(*Page()));
  }

  void PopOutBlock() {
    PopOutAux(*Page(), PopOutTarget{PopOutTarget::Kind::kArea, kBlock});
  }

  // Pops the block out and waits for its window to show.
  views::Widget* PopOutBlockShown() {
    views::NamedWidgetShownWaiter shown(views::test::AnyWidgetTestPasskey{},
                                        kWindowName);
    PopOutBlock();
    return shown.WaitIfNeededAndGet();
  }
};

// The first picture shows the window, its shape and least size read through
// a frame that is still there.
IN_PROC_BROWSER_TEST_F(AuxElementPopOutTest, ShowsOnItsFirstPicture) {
  Open();
  views::Widget* widget = PopOutBlockShown();
  ASSERT_TRUE(widget);
  EXPECT_TRUE(widget->IsVisible());
  ASSERT_TRUE(widget->non_client_view());
  ASSERT_TRUE(widget->non_client_view()->client_view());
  // The pop-out's view, in the client.
  EXPECT_EQ(widget->non_client_view()->client_view()->children().size(), 1u);
  EXPECT_FALSE(widget->GetMinimumSize().IsEmpty());

  // Another page in the tab takes the pop-out with it.
  views::test::WidgetDestroyedWaiter gone(widget);
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), GURL("about:blank")));
  gone.Wait();
}

// Closed by the system (its own Close, say) before the page's first picture:
// no picture reaches it after, so it never shows, and the page still serves
// the next one.
IN_PROC_BROWSER_TEST_F(AuxElementPopOutTest, ClosedBeforeItsFirstPicture) {
  Open();
  {
    base::WeakPtr<views::Widget> first;
    bool shown = false;
    views::AnyWidgetObserver observer(views::test::AnyWidgetTestPasskey{});
    observer.set_initialized_callback(
        base::BindLambdaForTesting([&](views::Widget* widget) {
          if (widget->GetName() == kWindowName && !first) {
            first = widget->GetWeakPtr();
          }
        }));
    observer.set_shown_callback(
        base::BindLambdaForTesting([&](views::Widget* widget) {
          if (widget == first.get()) shown = true;
        }));
    PopOutBlock();
    ASSERT_TRUE(first);
    views::test::WidgetDestroyedWaiter gone(first.get());
    first->Close();
    gone.Wait();
    EXPECT_FALSE(shown);
  }

  views::Widget* next = PopOutBlockShown();
  ASSERT_TRUE(next);
  EXPECT_TRUE(next->IsVisible());
}

}  // namespace
}  // namespace aux
