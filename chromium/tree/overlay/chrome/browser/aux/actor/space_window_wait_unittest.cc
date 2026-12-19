// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/space_window_wait.h"

#include <optional>

#include "base/functional/bind.h"
#include "base/test/bind.h"
#include "base/test/task_environment.h"
#include "base/test/test_future.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux::actor {
namespace {

// Stand-ins for windows. Only compared, never used.
int g_ready_window, g_busy_window;
BrowserWindowInterface* const kReady = reinterpret_cast<BrowserWindowInterface*>(&g_ready_window);
BrowserWindowInterface* const kBusy = reinterpret_cast<BrowserWindowInterface*>(&g_busy_window);

class SpaceWindowWaitTest : public testing::Test {
 protected:
  // Answers like FindSpaceWindow: catching up for the first `busy` looks,
  // then ready (or, with `never`, catching up for good).
  base::RepeatingCallback<std::optional<SpaceWindow>()> Find(int busy, bool never = false) {
    return base::BindLambdaForTesting([this, busy, never]() -> std::optional<SpaceWindow> {
      const bool catching_up = never || looks_++ < busy;
      return SpaceWindow{"space", catching_up ? nullptr : kReady, catching_up ? kBusy : nullptr};
    });
  }
  std::optional<SpaceWindow> Run(base::RepeatingCallback<std::optional<SpaceWindow>()> find) {
    base::test::TestFuture<std::optional<SpaceWindow>> done;
    WaitForSpaceWindow(std::move(find), kSpaceWindowPoll, kSpaceWindowWait, done.GetCallback());
    return done.Take();
  }

  base::test::TaskEnvironment env_{base::test::TaskEnvironment::TimeSource::MOCK_TIME};
  int looks_ = 0;
};

TEST_F(SpaceWindowWaitTest, AReadyWindowAnswersAtOnce) {
  const base::TimeTicks start = base::TimeTicks::Now();
  const std::optional<SpaceWindow> found = Run(Find(/*busy=*/0));
  ASSERT_TRUE(found);
  EXPECT_EQ(found->window, kReady);
  EXPECT_EQ(looks_, 1);
  EXPECT_EQ(base::TimeTicks::Now(), start);
}

TEST_F(SpaceWindowWaitTest, AWindowCatchingUpIsWaitedFor) {
  const base::TimeTicks start = base::TimeTicks::Now();
  const std::optional<SpaceWindow> found = Run(Find(/*busy=*/3));
  ASSERT_TRUE(found);
  EXPECT_EQ(found->window, kReady) << "a window that shows the Space is not reported missing";
  EXPECT_EQ(looks_, 4);
  EXPECT_EQ(base::TimeTicks::Now() - start, 3 * kSpaceWindowPoll);
}

TEST_F(SpaceWindowWaitTest, TheWaitIsBounded) {
  const base::TimeTicks start = base::TimeTicks::Now();
  const std::optional<SpaceWindow> found = Run(Find(/*busy=*/0, /*never=*/true));
  ASSERT_TRUE(found);
  EXPECT_EQ(found->window, nullptr) << "still not ready after the wait: needsWindow";
  EXPECT_GE(base::TimeTicks::Now() - start, kSpaceWindowWait);
  EXPECT_LT(base::TimeTicks::Now() - start, kSpaceWindowWait + kSpaceWindowPoll);
}

TEST_F(SpaceWindowWaitTest, NoWindowAndAnUnknownSpaceAnswerAtOnce) {
  EXPECT_EQ(Run(base::BindRepeating([] { return std::optional<SpaceWindow>(SpaceWindow{"space"}); }))->window, nullptr);
  EXPECT_FALSE(Run(base::BindRepeating([] { return std::optional<SpaceWindow>(); })));
}

}  // namespace
}  // namespace aux::actor
