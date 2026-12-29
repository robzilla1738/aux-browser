// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/confirmations.h"

#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/test/task_environment.h"
#include "base/test/test_future.h"
#include "base/time/time.h"
#include "chrome/common/actor_webui.mojom.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace aux::actor {
namespace {

namespace webui = ::actor::webui::mojom;

struct Answered {
  std::string dialog_id;
  std::string origin;
  bool granted;
  std::string by;
};

class ConfirmationDelegateTest : public testing::Test {
 protected:
  std::unique_ptr<ConfirmationDelegate> Make(
      ConfirmationDelegate::Mode mode,
      ConfirmationDelegate::NavigationAllowed navigation_allowed = {}) {
    return std::make_unique<ConfirmationDelegate>(
        mode,
        base::BindRepeating(
            [](std::vector<std::string>* requested, const std::string& id,
               const url::Origin&) { requested->push_back(id); },
            &requested_),
        base::BindRepeating(
            [](std::vector<Answered>* answered, const std::string& id,
               const url::Origin& origin, bool granted, std::string_view by) {
              answered->push_back(
                  {id, origin.Serialize(), granted, std::string(by)});
            },
            &answered_),
        std::move(navigation_allowed));
  }

  // Asks `delegate` for `origin` as the actor's origin gating does before a
  // page action on a sensitive origin (ExecutionEngine::OnNoVerdict); the
  // answer lands in `*granted`.
  void Ask(ConfirmationDelegate& delegate,
           const url::Origin& origin,
           std::optional<bool>* granted) {
    delegate.RequestToShowUserConfirmationDialog(
        ::actor::TaskId(1), origin, /*for_blocklisted_origin=*/true,
        base::BindOnce(
            [](std::optional<bool>* granted,
               webui::UserConfirmationDialogResponsePtr response) {
              *granted = response->result->get_permission_granted();
            },
            granted));
  }

  base::test::TaskEnvironment task_environment_{
      base::test::TaskEnvironment::TimeSource::MOCK_TIME};
  const url::Origin fixture_ = url::Origin::Create(GURL("http://localhost:8601"));
  const url::Origin other_ = url::Origin::Create(GURL("http://localhost:8602"));
  std::vector<std::string> requested_;
  std::vector<Answered> answered_;
};

TEST_F(ConfirmationDelegateTest, RefuseModeRefusesAtOnceAndAsksNobody) {
  auto delegate = Make(ConfirmationDelegate::Mode::kRefuse);
  std::optional<bool> granted;
  Ask(*delegate, fixture_, &granted);
  EXPECT_EQ(granted, false);
  EXPECT_TRUE(requested_.empty());
  EXPECT_TRUE(delegate->Waiting().empty());
}

TEST_F(ConfirmationDelegateTest, AYesForTheRequestsOwnOriginGrantsItOnce) {
  auto delegate = Make(ConfirmationDelegate::Mode::kAsk);
  std::optional<bool> granted;
  Ask(*delegate, fixture_, &granted);
  ASSERT_EQ(requested_.size(), 1u);
  EXPECT_FALSE(granted.has_value()) << "nothing is granted before the answer";

  EXPECT_TRUE(delegate->Answer(requested_[0], true, fixture_));
  EXPECT_EQ(granted, true);
  ASSERT_EQ(answered_.size(), 1u);
  EXPECT_EQ(answered_[0].origin, "http://localhost:8601");
  EXPECT_TRUE(answered_[0].granted);
  EXPECT_EQ(answered_[0].by, "respond");
  // Bound to its request: a second answer finds nothing waiting.
  EXPECT_FALSE(delegate->Answer(requested_[0], true, fixture_));
  EXPECT_EQ(answered_.size(), 1u);
}

TEST_F(ConfirmationDelegateTest, AnUnknownRequestIdAnswersNothing) {
  auto delegate = Make(ConfirmationDelegate::Mode::kAsk);
  std::optional<bool> granted;
  Ask(*delegate, fixture_, &granted);
  EXPECT_FALSE(delegate->Answer("not-a-request", true, fixture_));
  EXPECT_FALSE(granted.has_value());
  EXPECT_EQ(delegate->Waiting(), requested_);
}

TEST_F(ConfirmationDelegateTest, AYesForAnotherOriginRefusesTheRequest) {
  auto delegate = Make(ConfirmationDelegate::Mode::kAsk);
  std::optional<bool> granted;
  Ask(*delegate, fixture_, &granted);
  EXPECT_FALSE(delegate->Answer(requested_[0], true, other_));
  EXPECT_EQ(granted, false);
  EXPECT_EQ(answered_.at(0).by, "origin-mismatch");
  // A yes with no origin at all is the same.
  std::optional<bool> second;
  Ask(*delegate, fixture_, &second);
  EXPECT_FALSE(delegate->Answer(requested_[1], true, std::nullopt));
  EXPECT_EQ(second, false);
}

TEST_F(ConfirmationDelegateTest, ANoRefuses) {
  auto delegate = Make(ConfirmationDelegate::Mode::kAsk);
  std::optional<bool> granted;
  Ask(*delegate, fixture_, &granted);
  EXPECT_TRUE(delegate->Answer(requested_[0], false, std::nullopt));
  EXPECT_EQ(granted, false);
  EXPECT_EQ(answered_.at(0).by, "respond");
  EXPECT_FALSE(answered_.at(0).granted);
}

TEST_F(ConfirmationDelegateTest, ARequestWaitsForTheOwnersAnswer) {
  auto delegate = Make(ConfirmationDelegate::Mode::kAsk);
  std::optional<bool> granted;
  Ask(*delegate, fixture_, &granted);
  // No answer is never taken as a no, however long the owner takes.
  task_environment_.FastForwardBy(base::Days(1));
  EXPECT_FALSE(granted.has_value());
  EXPECT_TRUE(answered_.empty());
  EXPECT_TRUE(delegate->Answer(requested_[0], true, fixture_));
  EXPECT_EQ(granted, true);
  EXPECT_EQ(answered_.at(0).by, "respond");
}

TEST_F(ConfirmationDelegateTest, StopRefusesEverythingWaiting) {
  auto delegate = Make(ConfirmationDelegate::Mode::kAsk);
  std::optional<bool> first, second;
  Ask(*delegate, fixture_, &first);
  Ask(*delegate, other_, &second);
  EXPECT_EQ(delegate->Waiting(), requested_) << "oldest first";
  delegate->RefuseAll("stopped");
  EXPECT_EQ(first, false);
  EXPECT_EQ(second, false);
  ASSERT_EQ(answered_.size(), 2u);
  EXPECT_EQ(answered_[0].by, "stopped");
  EXPECT_EQ(answered_[0].dialog_id, requested_[0]);
  EXPECT_FALSE(delegate->Answer(requested_[0], true, fixture_));
}

TEST_F(ConfirmationDelegateTest, ClosingRefusesWhatStillWaits) {
  auto delegate = Make(ConfirmationDelegate::Mode::kAsk);
  std::optional<bool> granted;
  Ask(*delegate, fixture_, &granted);
  delegate.reset();
  EXPECT_EQ(granted, false);
  EXPECT_EQ(answered_.at(0).by, "closed");
}

TEST_F(ConfirmationDelegateTest, OtherDialogsAreRefusedAsWithNoDelegate) {
  auto delegate = Make(ConfirmationDelegate::Mode::kAsk);
  // The new-origin prompt, not the sensitive-origin one.
  std::optional<bool> confirmed;
  delegate->RequestToShowUserConfirmationDialog(
      ::actor::TaskId(1), fixture_, /*for_blocklisted_origin=*/false,
      base::BindOnce(
          [](std::optional<bool>* confirmed,
             webui::UserConfirmationDialogResponsePtr response) {
            *confirmed = response->result->get_permission_granted();
          },
          &confirmed));
  EXPECT_EQ(confirmed, false);
  // The actor's check before navigating to a new, non-sensitive origin.
  std::optional<bool> navigation;
  delegate->RequestToConfirmNavigation(
      ::actor::TaskId(1), fixture_,
      base::BindOnce(
          [](std::optional<bool>* navigation,
             webui::NavigationConfirmationResponsePtr response) {
            *navigation = response->result->get_permission_granted();
          },
          &navigation));
  EXPECT_EQ(navigation, false);
  bool otp_refused = false;
  delegate->RequestToShowGmailOtpOptInDialog(
      ::actor::TaskId(1),
      base::BindOnce(
          [](bool* refused, webui::GmailOtpOptInResultPtr result) {
            *refused = result->is_error_reason();
          },
          &otp_refused));
  EXPECT_TRUE(otp_refused);
  base::test::TestFuture<webui::GmailOtpConfirmationResultPtr> otp;
  delegate->RequestToShowGmailOtpConfirmationDialog(
      ::actor::TaskId(1), "123456", "sender@example.com", otp.GetCallback());
  ASSERT_TRUE(otp.Get()->is_error_reason());
  EXPECT_EQ(otp.Get()->get_error_reason(),
            webui::GmailOtpErrorReason::kRequestPromiseNoSubscriber);
  EXPECT_TRUE(requested_.empty()) << "only sensitive-origin requests are asked";
}

TEST_F(ConfirmationDelegateTest, BothNavigationEntryPointsUseTheLivePolicy) {
  const url::Origin named = url::Origin::Create(GURL("https://www.iana.org/"));
  for (auto mode : {ConfirmationDelegate::Mode::kRefuse,
                    ConfirmationDelegate::Mode::kAsk}) {
    bool live = true;
    auto delegate = Make(
        mode, base::BindRepeating(
                  [](bool* live, const url::Origin& named, ::actor::TaskId task,
                     const url::Origin& origin) {
                    return *live && task == ::actor::TaskId(1) &&
                           origin.IsSameOriginWith(named);
                  },
                  &live, named));
    for (bool prompt : {false, true}) {
      auto confirm = [&](::actor::TaskId task, const url::Origin& origin) {
        if (prompt) {
          base::test::TestFuture<webui::UserConfirmationDialogResponsePtr> result;
          delegate->RequestToShowUserConfirmationDialog(
              task, origin, /*for_blocklisted_origin=*/false,
              result.GetCallback());
          return result.Take()->result->get_permission_granted();
        }
        base::test::TestFuture<webui::NavigationConfirmationResponsePtr> result;
        delegate->RequestToConfirmNavigation(task, origin, result.GetCallback());
        return result.Take()->result->get_permission_granted();
      };
      EXPECT_TRUE(confirm(::actor::TaskId(1), named));
      EXPECT_FALSE(confirm(::actor::TaskId(2), named));
      EXPECT_FALSE(confirm(::actor::TaskId(1), other_));
      live = false;
      EXPECT_FALSE(confirm(::actor::TaskId(1), named));
      live = true;
    }
    EXPECT_TRUE(requested_.empty());
    EXPECT_TRUE(delegate->Waiting().empty());
  }
}

TEST_F(ConfirmationDelegateTest,
       NavigationPolicyCannotGrantOpaqueOrPrivilegedOrigins) {
  auto delegate = Make(
      ConfirmationDelegate::Mode::kAsk,
      base::BindRepeating([](::actor::TaskId, const url::Origin&) { return true; }));
  for (const auto& origin :
       {url::Origin(), url::Origin::Create(GURL("chrome://settings/")),
        url::Origin::Create(GURL("file:///tmp/test.html"))}) {
    base::test::TestFuture<webui::NavigationConfirmationResponsePtr> navigation;
    delegate->RequestToConfirmNavigation(::actor::TaskId(1), origin,
                                         navigation.GetCallback());
    EXPECT_FALSE(navigation.Take()->result->get_permission_granted());
    base::test::TestFuture<webui::UserConfirmationDialogResponsePtr> prompt;
    delegate->RequestToShowUserConfirmationDialog(
        ::actor::TaskId(1), origin, /*for_blocklisted_origin=*/false,
        prompt.GetCallback());
    EXPECT_FALSE(prompt.Take()->result->get_permission_granted());
  }
  EXPECT_TRUE(requested_.empty());
}

}  // namespace
}  // namespace aux::actor
