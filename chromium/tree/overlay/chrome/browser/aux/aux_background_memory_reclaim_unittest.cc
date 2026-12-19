// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_background_memory_reclaim.h"

#include <memory>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory_coordinator/memory_limit.h"
#include "base/memory_coordinator/traits.h"
#include "base/test/task_environment.h"
#include "base/time/time.h"
#include "components/performance_manager/graph/frame_node_impl.h"
#include "components/performance_manager/graph/page_node_impl.h"
#include "components/performance_manager/graph/process_node_impl.h"
#include "components/performance_manager/public/decorators/page_live_state_decorator.h"
#include "components/performance_manager/test_support/graph_test_harness.h"
#include "content/public/browser/browser_memory_coordinator.h"
#include "content/public/common/child_process_id.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"

namespace aux {

namespace {

constexpr base::MemoryConsumerTraits kLosslessRendererTraits{
    base::MemoryConsumerTraits::EstimatedMemoryUsage::kMedium,
    base::MemoryConsumerTraits::ReleaseMemoryDataAccess::kReads,
    base::MemoryConsumerTraits::InformationRetention::kLossless,
    base::MemoryConsumerTraits::ExecutionType::kAsynchronous,
    base::MemoryConsumerTraits::SupportsMemoryLimit::kYes,
    base::MemoryConsumerTraits::IsStateful::kYes};

constexpr base::MemoryConsumerTraits kLossyTraits{
    base::MemoryConsumerTraits::EstimatedMemoryUsage::kMedium,
    base::MemoryConsumerTraits::ReleaseMemoryDataAccess::kNone,
    base::MemoryConsumerTraits::InformationRetention::kLossy,
    base::MemoryConsumerTraits::ExecutionType::kSynchronous};

constexpr base::MemoryConsumerTraits kDiskWriteTraits{
    base::MemoryConsumerTraits::EstimatedMemoryUsage::kMedium,
    base::MemoryConsumerTraits::ReleaseMemoryDataAccess::kReadsAndWritesToDisk,
    base::MemoryConsumerTraits::InformationRetention::kLossless,
    base::MemoryConsumerTraits::ExecutionType::kAsynchronous};

constexpr base::MemoryConsumerTraits kPassiveTraits(
    base::MemoryConsumerTraits::ConsumerType::kPassive);

class AuxBackgroundMemoryReclaimTest
    : public performance_manager::GraphTestHarness {
 public:
  AuxBackgroundMemoryReclaimTest()
      : performance_manager::GraphTestHarness(
            base::test::TaskEnvironment::TimeSource::MOCK_TIME) {}

  void SetUp() override {
    memory_coordinator_ = content::BrowserMemoryCoordinator::CreateForTesting();
    performance_manager::GraphTestHarness::SetUp();
    auto decorator =
        std::make_unique<performance_manager::PageLiveStateDecorator>();
    live_state_decorator_ = decorator.get();
    graph()->PassToGraph(std::move(decorator));

    auto policy = std::make_unique<AuxBackgroundMemoryReclaimPolicy>(
        &memory_coordinator_->policy_manager(),
        base::BindRepeating(&AuxBackgroundMemoryReclaimTest::HasSpares,
                            base::Unretained(this)),
        base::BindRepeating(&AuxBackgroundMemoryReclaimTest::OnRestoreSpare,
                            base::Unretained(this)));
    policy_ = policy.get();
    graph()->PassToGraph(std::move(policy));
  }

  void TearDown() override {
    if (policy_) {
      graph()->TakeFromGraph(policy_);
      policy_ = nullptr;
    }
    live_state_decorator_ = nullptr;
    performance_manager::GraphTestHarness::TearDown();
    memory_coordinator_.reset();
  }

  bool HasSpares() const { return has_spares_; }
  void OnRestoreSpare() { restore_spare_calls_++; }

 protected:
  std::unique_ptr<content::BrowserMemoryCoordinator> memory_coordinator_;
  raw_ptr<performance_manager::PageLiveStateDecorator> live_state_decorator_ =
      nullptr;
  raw_ptr<AuxBackgroundMemoryReclaimPolicy> policy_ = nullptr;
  bool has_spares_ = false;
  int restore_spare_calls_ = 0;
};

TEST_F(AuxBackgroundMemoryReclaimTest, OnlyLosslessNonDiskActiveConsumersQualify) {
  EXPECT_TRUE(AuxBackgroundMemoryReclaimPolicy::IsLosslessReclaimableConsumer(
      kLosslessRendererTraits));
  EXPECT_FALSE(AuxBackgroundMemoryReclaimPolicy::IsLosslessReclaimableConsumer(
      kLossyTraits));
  EXPECT_FALSE(AuxBackgroundMemoryReclaimPolicy::IsLosslessReclaimableConsumer(
      kDiskWriteTraits));
  EXPECT_FALSE(AuxBackgroundMemoryReclaimPolicy::IsLosslessReclaimableConsumer(
      kPassiveTraits));
}

TEST_F(AuxBackgroundMemoryReclaimTest, ReclaimsQuietHiddenTabAndRestoresOnShow) {
  auto process = CreateNode<performance_manager::ProcessNodeImpl>(
      performance_manager::RenderProcessHostProxy::CreateForTesting(
          performance_manager::RenderProcessHostId(
              content::ChildProcessId(42))));
  auto page = CreateNode<performance_manager::PageNodeImpl>();
  page->SetType(performance_manager::PageType::kTab);
  page->SetIsVisible(true);
  auto frame = CreateFrameNodeAutoId(process.get(), page.get());
  frame->OnNavigationCommitted(GURL("https://example.com/"),
                               url::Origin::Create(GURL("https://example.com/")),
                               /*same_document=*/false,
                               /*is_served_from_back_forward_cache=*/false);

  const content::ChildProcessId child_id(42);

  // Visible tab is never reclaimed.
  task_env().FastForwardBy(base::Minutes(10));
  EXPECT_EQ(policy_->GetAppliedRendererLimitForTesting(child_id), std::nullopt);

  // Hide the tab: must wait for the full quiet window (5 minutes).
  page->SetIsVisible(false);
  task_env().FastForwardBy(base::Minutes(4));
  EXPECT_EQ(policy_->GetAppliedRendererLimitForTesting(child_id), std::nullopt);

  // Past 5 minutes: lossless reclaim activates for this renderer.
  task_env().FastForwardBy(base::Minutes(2));
  EXPECT_EQ(policy_->GetAppliedRendererLimitForTesting(child_id),
            base::MemoryLimit::CriticalPressureThreshold());

  // Returning to the tab clears the reclaim policy and restores 100% limit.
  page->SetIsVisible(true);
  EXPECT_EQ(policy_->GetAppliedRendererLimitForTesting(child_id), std::nullopt);
}

TEST_F(AuxBackgroundMemoryReclaimTest,
       AudibleAndSharedForegroundProcessesAreNeverReclaimed) {
  auto process = CreateNode<performance_manager::ProcessNodeImpl>(
      performance_manager::RenderProcessHostProxy::CreateForTesting(
          performance_manager::RenderProcessHostId(
              content::ChildProcessId(77))));
  auto hidden_page = CreateNode<performance_manager::PageNodeImpl>();
  hidden_page->SetType(performance_manager::PageType::kTab);
  hidden_page->SetIsVisible(false);
  auto hidden_frame = CreateFrameNodeAutoId(process.get(), hidden_page.get());
  hidden_frame->OnNavigationCommitted(
      GURL("https://music.example/"),
      url::Origin::Create(GURL("https://music.example/")), false, false);

  // Audible hidden tab must stay untouched.
  hidden_page->SetIsAudible(true);
  task_env().FastForwardBy(base::Minutes(10));
  EXPECT_EQ(policy_->GetAppliedRendererLimitForTesting(
                content::ChildProcessId(77)),
            std::nullopt);

  // Extension URLs must never be reclaimed either.
  hidden_page->SetIsAudible(false);
  hidden_frame->OnNavigationCommitted(
      GURL("chrome-extension://abcdefghijklmnopabcdefghijklmnop/panel.html"),
      url::Origin::Create(
          GURL("chrome-extension://abcdefghijklmnopabcdefghijklmnop/")),
      false, false);
  task_env().FastForwardBy(base::Minutes(10));
  EXPECT_EQ(policy_->GetAppliedRendererLimitForTesting(
                content::ChildProcessId(77)),
            std::nullopt);
}

TEST_F(AuxBackgroundMemoryReclaimTest,
       SystemPressureTrimsGpuAndRestoresSparesOnNone) {
  has_spares_ = true;

  policy_->OnMemoryPressure(base::MEMORY_PRESSURE_LEVEL_MODERATE);
  task_env().RunUntilIdle();
  EXPECT_EQ(policy_->GetAppliedGpuLimitForTesting(),
            base::MemoryLimit::ModeratePressureThreshold());
  EXPECT_EQ(restore_spare_calls_, 0);

  policy_->OnMemoryPressure(base::MEMORY_PRESSURE_LEVEL_CRITICAL);
  task_env().RunUntilIdle();
  EXPECT_EQ(policy_->GetAppliedGpuLimitForTesting(),
            base::MemoryLimit::CriticalPressureThreshold());
  EXPECT_EQ(restore_spare_calls_, 0);

  policy_->OnMemoryPressure(base::MEMORY_PRESSURE_LEVEL_NONE);
  task_env().RunUntilIdle();
  EXPECT_EQ(policy_->GetAppliedGpuLimitForTesting(),
            base::MemoryLimit::Default());
  EXPECT_EQ(restore_spare_calls_, 1);
}

TEST_F(AuxBackgroundMemoryReclaimTest,
       SurvivesTeardownAfterPageLiveStateDecoratorRemoved) {
  auto process = CreateNode<performance_manager::ProcessNodeImpl>(
      performance_manager::RenderProcessHostProxy::CreateForTesting(
          performance_manager::RenderProcessHostId(
              content::ChildProcessId(88))));
  auto page = CreateNode<performance_manager::PageNodeImpl>();
  page->SetType(performance_manager::PageType::kTab);
  page->SetIsVisible(false);
  auto frame = CreateFrameNodeAutoId(process.get(), page.get());
  frame->OnNavigationCommitted(
      GURL("https://example.org/"),
      url::Origin::Create(GURL("https://example.org/")), false, false);

  auto* live = performance_manager::PageLiveStateDecorator::Data::
      GetOrCreateForPageNode(page.get());
  live->SetIsDevToolsOpenForTesting(true);
  task_env().FastForwardBy(base::Minutes(10));
  EXPECT_EQ(
      policy_->GetAppliedRendererLimitForTesting(content::ChildProcessId(88)),
      std::nullopt);

  live->SetIsDevToolsOpenForTesting(false);
  task_env().FastForwardBy(base::Minutes(10));
  EXPECT_EQ(
      policy_->GetAppliedRendererLimitForTesting(content::ChildProcessId(88)),
      base::MemoryLimit::CriticalPressureThreshold());

  // Simulate GraphImpl::TearDown() removing PageLiveStateDecorator BEFORE
  // AuxBackgroundMemoryReclaimPolicy while a PageNode still exists.
  ASSERT_NE(live_state_decorator_, nullptr);
  auto removed_decorator = graph()->TakeFromGraph(live_state_decorator_);
  live_state_decorator_ = nullptr;
  removed_decorator.reset();

  auto removed_policy = graph()->TakeFromGraph(policy_);
  policy_ = nullptr;
  removed_policy.reset();

  // Mutating live state on the surviving PageNode after policy teardown must
  // not notify a dangling observer.
  live->SetIsDevToolsOpenForTesting(true);
}

}  // namespace

}  // namespace aux
