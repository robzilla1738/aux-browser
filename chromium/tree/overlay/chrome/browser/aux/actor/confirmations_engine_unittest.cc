// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
//
// Decision 18 on the actor's real path: a page action on localhost goes
// through ExecutionEngine's origin gating to the surface's
// ConfirmationDelegate, and runs only on the session's yes for that origin.
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/test/bind.h"
#include "base/test/run_until.h"
#include "base/test/scoped_feature_list.h"
#include "base/test/test_future.h"
#include "chrome/browser/actor/actor_keyed_service.h"
#include "chrome/browser/actor/actor_task.h"
#include "chrome/browser/actor/actor_task_options.h"
#include "chrome/browser/actor/actor_test_util.h"
#include "chrome/browser/actor/enterprise_policy_checker.h"
#include "chrome/browser/actor/site_policy.h"
#include "chrome/browser/actor/tools/tool_request.h"
#include "chrome/browser/actor/tools/tool_result.h"
#include "chrome/browser/actor/tools/wait_tool.h"
#include "chrome/browser/actor/ui/test_support/mock_event_dispatcher.h"
#include "chrome/browser/aux/actor/confirmations.h"
#include "chrome/common/actor.mojom.h"
#include "chrome/common/actor/action_result.h"
#include "chrome/common/chrome_features.h"
#include "chrome/test/base/chrome_render_view_host_test_harness.h"
#include "components/actor/core/actor_features.h"
#include "components/actor/core/task_source_info.h"
#include "content/public/test/mock_navigation_handle.h"
#include "content/public/test/navigation_simulator.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace aux::actor {
namespace {

using ::actor::mojom::ActionResultCode;

class ConfirmationEngineTest : public ChromeRenderViewHostTestHarness {
 protected:
  void SetUp() override {
    feature_list_.InitWithFeatures(
        {features::kGlicActor, ::actor::kGlicActorLocalhostIsSensitive}, {});
    ChromeRenderViewHostTestHarness::SetUp();
    ::actor::WaitTool::SetNoDelayForTesting();
  }

  void TearDown() override {
    if (task_ && !task_->IsCompleted()) {
      task_->Stop(::actor::ActorTask::StoppedReason::kTabDetached);
    }
    task_.reset();
    delegate_.reset();
    ChromeRenderViewHostTestHarness::TearDown();
  }

  // A task whose delegate is a surface's ConfirmationDelegate in `mode`.
  void MakeTask(
      ConfirmationDelegate::Mode mode,
      ConfirmationDelegate::NavigationAllowed navigation_allowed = {},
      ::actor::TaskSourceInfo source = ::actor::TestTaskSourceInfo()) {
    delegate_ = std::make_unique<ConfirmationDelegate>(
        mode,
        base::BindRepeating(
            [](std::vector<std::string>* requested, const std::string& id,
               const url::Origin&) { requested->push_back(id); },
            &requested_),
        base::BindRepeating(
            [](std::vector<std::string>* by, const std::string&,
               const url::Origin&, bool,
               std::string_view how) { by->emplace_back(how); },
            &answered_by_),
        std::move(navigation_allowed));
    std::unique_ptr<::actor::ui::UiEventDispatcher> dispatcher =
        ::actor::ui::NewMockUiEventDispatcher();
    auto* mock = static_cast<::actor::ui::MockUiEventDispatcher*>(
        dispatcher.get());
    auto ok = base::BindRepeating(::actor::MakeOkResult,
                                  /*requires_page_stabilization=*/true);
    ON_CALL(*mock, OnPreTool)
        .WillByDefault(
            ::actor::UiEventDispatcherCallback<::actor::ToolRequest>(ok));
    ON_CALL(*mock, OnPostTool)
        .WillByDefault(
            ::actor::UiEventDispatcherCallback<::actor::ToolRequest>(ok));
    ON_CALL(*mock, OnActorTaskAsyncChange)
        .WillByDefault(::actor::UiEventDispatcherCallback<
                       ::actor::ui::UiEventDispatcher::ActorTaskAsyncChange>(
            ok));
    ::actor::ActorTaskOptions options;
    options.delegate = delegate_->GetWeakPtr();
    task_ = ::actor::ActorTask::CreateForTesting(
        *::actor::ActorKeyedService::Get(profile()), ::actor::TaskId(1),
        std::move(dispatcher), source, &policy_checker_, options);
  }

  // Runs one page action (a wait, which checks the tab's URL) on `url`. When
  // `answer` is given, the action must wait for a request, and `answer` gets
  // its id once nothing has been dispatched.
  ActionResultCode Act(
      const GURL& url,
      base::OnceCallback<void(const std::string&)> answer = {}) {
    content::NavigationSimulator::NavigateAndCommitFromBrowser(web_contents(),
                                                               url);
    ::actor::TestTabState tab_state(web_contents());
    std::unique_ptr<::actor::ToolRequest> request =
        ::actor::MakeWaitRequest(&tab_state.tab);
    CHECK(request->RequiresUrlCheckInCurrentTab());
    const size_t asked = requested_.size();
    ::actor::ActResultFuture result;
    task_->Act(::actor::ToRequestList(request), result.GetCallback());
    if (answer) {
      EXPECT_TRUE(base::test::RunUntil(
          [&] { return requested_.size() > asked || result.IsReady(); }));
      EXPECT_EQ(requested_.size(), asked + 1) << "the action asks first";
      EXPECT_FALSE(result.IsReady()) << "nothing runs before the answer";
      if (requested_.size() > asked) {
        std::move(answer).Run(requested_.back());
      }
    }
    CHECK_EQ(result.Get().size(), 1u);
    const auto& error = result.Get().front().tool_result.error();
    return error ? error->code : ActionResultCode::kOk;
  }

  ::actor::MayActOnUrlBlockReason Navigate(const GURL& destination) {
    content::NavigationSimulator::NavigateAndCommitFromBrowser(
        web_contents(), GURL("https://example.com/"));
    content::MockNavigationHandle navigation(destination, main_rfh());
    base::test::TestFuture<::actor::MayActOnUrlBlockReason> result;
    task_->GetExecutionEngine().ShouldNavigationCommit(navigation,
                                                      result.GetCallback());
    return result.Get();
  }

  const GURL fixture_url_{"http://localhost:8601/order"};
  const url::Origin fixture_ = url::Origin::Create(fixture_url_);
  const GURL other_url_{"http://localhost:8602/"};
  std::unique_ptr<ConfirmationDelegate> delegate_;
  std::vector<std::string> requested_;
  std::vector<std::string> answered_by_;

 private:
  base::test::ScopedFeatureList feature_list_;
  ::actor::MockPolicyChecker policy_checker_{
      ::actor::EnterprisePolicyChecker::UrlBlockReason::kNotBlocked};
  std::unique_ptr<::actor::ActorTask> task_;
};

TEST_F(ConfirmationEngineTest, ValidatedToolContinuesAsynchronously) {
  MakeTask(ConfirmationDelegate::Mode::kAsk);
  base::test::TestFuture<::actor::mojom::ActionResultPtr> result;
  delegate_->DidToolValidation(::actor::TaskId(1), *::actor::MakeWaitRequest(),
                               result.GetCallback());
  EXPECT_FALSE(result.IsReady());
  EXPECT_TRUE(::actor::IsOk(*result.Get()));
  EXPECT_TRUE(requested_.empty());
}

TEST_F(ConfirmationEngineTest, ALocalhostPageActionRunsOnTheSessionsYes) {
  MakeTask(ConfirmationDelegate::Mode::kAsk,
           base::BindRepeating(
               [](::actor::TaskId, const url::Origin&) { return true; }));
  EXPECT_EQ(Act(fixture_url_, base::BindLambdaForTesting(
                                  [&](const std::string& id) {
                                    EXPECT_TRUE(
                                        delegate_->Answer(id, true, fixture_));
                                  })),
            ActionResultCode::kOk);
  EXPECT_EQ(answered_by_, std::vector<std::string>{"respond"});
  // The actor keeps that yes for this origin for the rest of the task.
  EXPECT_EQ(Act(fixture_url_), ActionResultCode::kOk);
  EXPECT_EQ(requested_.size(), 1u);
}

TEST_F(ConfirmationEngineTest, ANoBlocksTheAction) {
  MakeTask(ConfirmationDelegate::Mode::kAsk);
  EXPECT_EQ(Act(fixture_url_, base::BindLambdaForTesting(
                                  [&](const std::string& id) {
                                    EXPECT_TRUE(delegate_->Answer(
                                        id, false, std::nullopt));
                                  })),
            ActionResultCode::kUrlBlocked);
}

TEST_F(ConfirmationEngineTest, AYesForAnotherOriginBlocksTheAction) {
  MakeTask(ConfirmationDelegate::Mode::kAsk);
  EXPECT_EQ(Act(other_url_, base::BindLambdaForTesting(
                                [&](const std::string& id) {
                                  EXPECT_FALSE(
                                      delegate_->Answer(id, true, fixture_));
                                })),
            ActionResultCode::kUrlBlocked);
  EXPECT_EQ(answered_by_, std::vector<std::string>{"origin-mismatch"});
}

TEST_F(ConfirmationEngineTest, StopWhileWaitingBlocksTheAction) {
  MakeTask(ConfirmationDelegate::Mode::kAsk);
  EXPECT_EQ(Act(fixture_url_,
                base::BindLambdaForTesting([&](const std::string&) {
                  delegate_->RefuseAll("stopped");
                })),
            ActionResultCode::kUrlBlocked);
  EXPECT_EQ(answered_by_, std::vector<std::string>{"stopped"});
}

TEST_F(ConfirmationEngineTest, RefuseModeBlocksAtOnceAndAsksNobody) {
  MakeTask(ConfirmationDelegate::Mode::kRefuse);
  EXPECT_EQ(Act(fixture_url_), ActionResultCode::kUrlBlocked);
  EXPECT_TRUE(requested_.empty());
}

TEST_F(ConfirmationEngineTest, NamedCrossOriginNavigationUsesTaskScope) {
  const url::Origin named =
      url::Origin::Create(GURL("https://www.iana.org/"));
  MakeTask(ConfirmationDelegate::Mode::kAsk,
           base::BindLambdaForTesting(
               [&](::actor::TaskId task, const url::Origin& origin) {
                 return task == ::actor::TaskId(1) &&
                        origin.IsSameOriginWith(named);
               }));
  EXPECT_EQ(Navigate(GURL("https://www.iana.org/domains/example")),
            ::actor::MayActOnUrlBlockReason::kAllowed);
  EXPECT_TRUE(requested_.empty());
}

TEST_F(ConfirmationEngineTest, UnnamedCrossOriginNavigationStillRefused) {
  MakeTask(ConfirmationDelegate::Mode::kAsk,
           base::BindLambdaForTesting(
               [](::actor::TaskId, const url::Origin& origin) {
                 return origin.IsSameOriginWith(
                     url::Origin::Create(GURL("https://www.iana.org/")));
               }));
  EXPECT_NE(Navigate(GURL("https://outside.example/")),
            ::actor::MayActOnUrlBlockReason::kAllowed);
  EXPECT_TRUE(requested_.empty());
}

TEST_F(ConfirmationEngineTest, NamedReadNavigationNeedsNoSensitiveSiteGrant) {
  MakeTask(ConfirmationDelegate::Mode::kRefuse,
           base::BindLambdaForTesting(
               [](::actor::TaskId, const url::Origin&) { return true; }));
  EXPECT_EQ(Navigate(GURL("https://www.iana.org/")),
            ::actor::MayActOnUrlBlockReason::kAllowed);
  // Being named cannot authorize a sensitive-origin page action.
  EXPECT_EQ(Act(fixture_url_), ActionResultCode::kUrlBlocked);
  EXPECT_NE(Navigate(fixture_url_), ::actor::MayActOnUrlBlockReason::kAllowed);
  EXPECT_TRUE(requested_.empty());
}

// An AuxActor task acts where its owner's devices are: a LAN or Tailscale
// address and a plain-http .local page, with no Chromium site rule in the way.
// Localhost still asks first.
TEST_F(ConfirmationEngineTest, AnAgentTaskActsOnTheOwnersLanAndHttpPages) {
  MakeTask(ConfirmationDelegate::Mode::kRefuse, {},
           ::actor::TaskSourceInfo(
               ::actor::TaskSourceInfo::Client::kExperimentalActor,
               ::actor::ActorKeyedService::kAuxAgentTaskSource));
  EXPECT_EQ(Act(GURL("http://192.168.1.20/")), ActionResultCode::kOk);
  EXPECT_EQ(Act(GURL("http://100.101.102.103:8123/")), ActionResultCode::kOk);
  EXPECT_EQ(Act(GURL("http://nas.local/")), ActionResultCode::kOk);
  EXPECT_EQ(Act(fixture_url_), ActionResultCode::kUrlBlocked);
  EXPECT_TRUE(requested_.empty());
}

TEST_F(ConfirmationEngineTest, OtherTasksKeepChromiumsSiteRules) {
  MakeTask(ConfirmationDelegate::Mode::kRefuse);
  EXPECT_NE(Act(GURL("http://192.168.1.20/")), ActionResultCode::kOk);
  EXPECT_NE(Act(GURL("http://nas.local/")), ActionResultCode::kOk);
}

}  // namespace
}  // namespace aux::actor
