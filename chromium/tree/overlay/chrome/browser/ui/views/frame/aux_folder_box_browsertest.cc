// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_folder_box.h"

#include <memory>
#include <optional>
#include <utility>

#include "base/memory/raw_ptr.h"
#include "base/run_loop.h"
#include "base/task/single_thread_task_runner.h"
#include "base/test/run_until.h"
#include "base/test/test_future.h"
#include "base/time/time.h"
#include "chrome/browser/ui/views/frame/aux_inline_name_field.h"
#include "chrome/test/base/in_process_browser_test.h"
#include "content/public/test/browser_test.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "ui/events/event.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_test_api.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/vector2d_f.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

// Where a group rests, where a hover sends it, and where the rows carry it.
constexpr gfx::Rect kRest(0, 0, 200, 40);
constexpr gfx::Rect kHovered(0, 100, 200, 80);
constexpr gfx::Rect kRows(0, 160, 200, 40);

class AuxFolderBoxBrowserTest : public InProcessBrowserTest {
 protected:
  void SetUpOnMainThread() override {
    InProcessBrowserTest::SetUpOnMainThread();
    widget_ = std::make_unique<views::Widget>();
    views::Widget::InitParams params(
        views::Widget::InitParams::CLIENT_OWNS_WIDGET,
        views::Widget::InitParams::TYPE_WINDOW_FRAMELESS);
    params.bounds = gfx::Rect(0, 0, 200, 400);
    widget_->Init(std::move(params));
    box_ = widget_->SetContentsView(std::make_unique<AuxFolderBox>());
    row_ = box_->AddChildView(std::make_unique<views::View>());
    row_->SetBounds(0, 0, 200, 400);
    widget_->Show();
    // In sight at its first place, so later changes move it.
    box_->SetBox(kRest, base::TimeDelta());
    ASSERT_TRUE(base::test::RunUntil([&] { return Shown().has_value(); }));
    ASSERT_EQ(gfx::RectF(kRest), Shown());
  }

  void TearDownOnMainThread() override {
    row_ = nullptr;
    box_ = nullptr;
    widget_.reset();
    InProcessBrowserTest::TearDownOnMainThread();
  }

  // Where the box shows this frame, as the rows' fills read it.
  std::optional<gfx::RectF> Shown() const {
    const auto surface = box_->SurfaceUnder(*row_, gfx::Vector2dF());
    return surface ? std::make_optional(surface->rect) : std::nullopt;
  }

  void Wait(base::TimeDelta delay) {
    base::RunLoop run_loop;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, run_loop.QuitClosure(), delay);
    run_loop.Run();
  }

  raw_ptr<AuxFolderBox> box_ = nullptr;
  raw_ptr<views::View> row_ = nullptr;

 private:
  gfx::AnimationTestApi::RenderModeResetter rich_ =
      gfx::AnimationTestApi::SetRichAnimationRenderMode(
          gfx::Animation::RichAnimationRenderMode::FORCE_ENABLED);
  gfx::AnimationTestApi::PrefersReducedMotionResetter full_motion_ =
      gfx::AnimationTestApi::SetPrefersReducedMotionForTesting(false);
  std::unique_ptr<views::Widget> widget_;
};

IN_PROC_BROWSER_TEST_F(AuxFolderBoxBrowserTest, InlineRenameEndsOnOutsidePress) {
  base::test::TestFuture<std::optional<std::u16string>> committed;
  auto* field = row_->AddChildView(
      std::make_unique<InlineNameField>(committed.GetCallback()));
  field->SetBounds(32, 64, 140, 32);
  field->SetText(u"Edited");
  field->RequestFocus();
  auto press = [field](gfx::Point point) {
    views::View::ConvertPointToWidget(field, &point);
    ui::MouseEvent mouse(ui::EventType::kMousePressed, point, point,
                         base::TimeTicks::Now(), ui::EF_LEFT_MOUSE_BUTTON,
                         ui::EF_LEFT_MOUSE_BUTTON);
    static_cast<ui::EventObserver*>(field)->OnEvent(mouse);
    EXPECT_FALSE(mouse.handled());
  };
  press({10, 10});
  base::RunLoop().RunUntilIdle();
  EXPECT_FALSE(committed.IsReady());
  press({10, 60});
  EXPECT_FALSE(committed.IsReady());
  field->SetText(u"Later");
  press({10, 60});
  base::RunLoop().RunUntilIdle();
  ASSERT_TRUE(committed.IsReady());
  EXPECT_EQ(committed.Get(), u"Edited");
}

// The Bookmarks list moves its rows on its own clock and places the box each
// frame: a glide a hover started ends, and the box is with the rows at once.
IN_PROC_BROWSER_TEST_F(AuxFolderBoxBrowserTest, PlaceBoxEndsAGlideUnderWay) {
  box_->SetBox(kHovered);
  box_->PlaceBox(kRows);
  EXPECT_EQ(gfx::RectF(kRows), Shown());
  Wait(base::Milliseconds(300));
  EXPECT_EQ(gfx::RectF(kRows), Shown());
}

// The Tabs list sets the box with no duration on each frame of its motion: a
// hover's glide under way goes on, from where it shows, to the rows' place.
IN_PROC_BROWSER_TEST_F(AuxFolderBoxBrowserTest, NoDurationKeepsAGlideGoing) {
  box_->SetBox(kHovered);
  box_->SetBox(kRows, base::TimeDelta());
  EXPECT_EQ(gfx::RectF(kRest), Shown());
  EXPECT_TRUE(base::test::RunUntil([&] { return Shown() == gfx::RectF(kRows); }));
}

// Out of motion, no duration places the box at once.
IN_PROC_BROWSER_TEST_F(AuxFolderBoxBrowserTest, NoDurationAtRestPlacesAtOnce) {
  box_->SetBox(kRows, base::TimeDelta());
  EXPECT_EQ(gfx::RectF(kRows), Shown());
}

}  // namespace
}  // namespace aux
