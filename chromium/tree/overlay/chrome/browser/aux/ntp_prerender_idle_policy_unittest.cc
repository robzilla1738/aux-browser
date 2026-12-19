// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/ntp_prerender_idle_policy.h"

#include "base/functional/bind.h"
#include "base/test/task_environment.h"
#include "base/time/time.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux {
namespace {

class NtpPrerenderIdlePolicyTest : public testing::Test {
 protected:
  base::test::SingleThreadTaskEnvironment task_environment_{
      base::test::TaskEnvironment::TimeSource::MOCK_TIME};
};

TEST_F(NtpPrerenderIdlePolicyTest, ActiveProfileNeverEvicts) {
  int evictions = 0;
  NtpPrerenderIdlePolicy policy(
      base::BindRepeating([](int* count) { ++(*count); }, &evictions));

  policy.OnBrowserActivated();
  policy.OnPrerenderScheduled(/*has_active_window=*/true);
  EXPECT_FALSE(policy.IsEvictScheduled());

  task_environment_.FastForwardBy(base::Minutes(10));
  EXPECT_EQ(evictions, 0);
}

TEST_F(NtpPrerenderIdlePolicyTest, DeactivatedLastWindowEvictsAfterSixtySeconds) {
  int evictions = 0;
  NtpPrerenderIdlePolicy policy(
      base::BindRepeating([](int* count) { ++(*count); }, &evictions));

  policy.OnBrowserDeactivated(/*has_other_active_window=*/false,
                              /*has_prerender_or_pending=*/true);
  EXPECT_TRUE(policy.IsEvictScheduled());

  task_environment_.FastForwardBy(kNtpPrerenderIdleEvictDelay -
                                  base::Seconds(1));
  EXPECT_EQ(evictions, 0);
  EXPECT_TRUE(policy.IsEvictScheduled());

  task_environment_.FastForwardBy(base::Seconds(1));
  EXPECT_EQ(evictions, 1);
  EXPECT_FALSE(policy.IsEvictScheduled());
}

TEST_F(NtpPrerenderIdlePolicyTest, ReactivationCancelsPendingEviction) {
  int evictions = 0;
  NtpPrerenderIdlePolicy policy(
      base::BindRepeating([](int* count) { ++(*count); }, &evictions));

  policy.OnBrowserDeactivated(/*has_other_active_window=*/false,
                              /*has_prerender_or_pending=*/true);
  task_environment_.FastForwardBy(base::Seconds(30));
  EXPECT_EQ(evictions, 0);

  policy.OnBrowserActivated();
  EXPECT_FALSE(policy.IsEvictScheduled());

  task_environment_.FastForwardBy(base::Minutes(5));
  EXPECT_EQ(evictions, 0);
}

TEST_F(NtpPrerenderIdlePolicyTest, OtherActiveWindowSameProfileDoesNotEvict) {
  int evictions = 0;
  NtpPrerenderIdlePolicy policy(
      base::BindRepeating([](int* count) { ++(*count); }, &evictions));

  policy.OnBrowserDeactivated(/*has_other_active_window=*/true,
                              /*has_prerender_or_pending=*/true);
  EXPECT_FALSE(policy.IsEvictScheduled());

  task_environment_.FastForwardBy(base::Minutes(5));
  EXPECT_EQ(evictions, 0);
}

TEST_F(NtpPrerenderIdlePolicyTest, DeactivatedWithoutPrerenderDoesNotArm) {
  int evictions = 0;
  NtpPrerenderIdlePolicy policy(
      base::BindRepeating([](int* count) { ++(*count); }, &evictions));

  policy.OnBrowserDeactivated(/*has_other_active_window=*/false,
                              /*has_prerender_or_pending=*/false);
  EXPECT_FALSE(policy.IsEvictScheduled());

  task_environment_.FastForwardBy(base::Minutes(5));
  EXPECT_EQ(evictions, 0);
}

TEST_F(NtpPrerenderIdlePolicyTest,
       BackgroundScheduledPrerenderEvictsUnlessActivated) {
  int evictions = 0;
  NtpPrerenderIdlePolicy policy(
      base::BindRepeating([](int* count) { ++(*count); }, &evictions));

  // Mirrors BrowserView::ShowInactive() scheduling a prerender without activation.
  policy.OnPrerenderScheduled(/*has_active_window=*/false);
  EXPECT_TRUE(policy.IsEvictScheduled());
  task_environment_.FastForwardBy(kNtpPrerenderIdleEvictDelay);
  EXPECT_EQ(evictions, 1);

  // Mirrors BrowserView::Show() scheduling just before DidBecomeActive().
  policy.OnPrerenderScheduled(/*has_active_window=*/false);
  EXPECT_TRUE(policy.IsEvictScheduled());
  policy.OnBrowserActivated();
  EXPECT_FALSE(policy.IsEvictScheduled());
  task_environment_.FastForwardBy(base::Minutes(5));
  EXPECT_EQ(evictions, 1);
}

TEST_F(NtpPrerenderIdlePolicyTest, RepeatedDeactivationDoesNotPostponeEviction) {
  int evictions = 0;
  NtpPrerenderIdlePolicy policy(
      base::BindRepeating([](int* count) { ++(*count); }, &evictions));

  policy.OnBrowserDeactivated(/*has_other_active_window=*/false,
                              /*has_prerender_or_pending=*/true);
  task_environment_.FastForwardBy(base::Seconds(40));
  EXPECT_EQ(evictions, 0);

  policy.OnBrowserDeactivated(/*has_other_active_window=*/false,
                              /*has_prerender_or_pending=*/true);
  task_environment_.FastForwardBy(base::Seconds(20));
  EXPECT_EQ(evictions, 1);
}

TEST_F(NtpPrerenderIdlePolicyTest, ResetOrDisabledCancelsTimer) {
  int evictions = 0;
  NtpPrerenderIdlePolicy policy(
      base::BindRepeating([](int* count) { ++(*count); }, &evictions));

  policy.OnBrowserDeactivated(/*has_other_active_window=*/false,
                              /*has_prerender_or_pending=*/true);
  EXPECT_TRUE(policy.IsEvictScheduled());

  policy.OnResetOrDisabled();
  EXPECT_FALSE(policy.IsEvictScheduled());
  task_environment_.FastForwardBy(base::Minutes(5));
  EXPECT_EQ(evictions, 0);
}

}  // namespace
}  // namespace aux
