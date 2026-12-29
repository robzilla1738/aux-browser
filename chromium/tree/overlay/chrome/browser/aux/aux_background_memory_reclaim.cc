// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/aux/aux_background_memory_reclaim.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/memory_coordinator/memory_pressure_source.h"
#include "base/task/sequenced_task_runner.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "components/performance_manager/public/graph/graph_operations.h"
#include "content/public/browser/browser_memory_coordinator.h"
#include "content/public/browser/spare_render_process_host_manager.h"
#include "content/public/common/memory_coordinator/memory_coordinator_policy.h"
#include "content/public/common/memory_coordinator/predicate_memory_coordinator_policy.h"
#include "url/gurl.h"

namespace aux {

BASE_FEATURE(kAuxBackgroundMemoryReclaim, base::FEATURE_ENABLED_BY_DEFAULT);

BASE_FEATURE_PARAM(base::TimeDelta,
                   kAuxBackgroundReclaimQuietDelay,
                   &kAuxBackgroundMemoryReclaim,
                   "quiet_delay",
                   base::Minutes(5));

namespace {

bool IsProtectedInternalUrl(const GURL& url) {
  return url.SchemeIs("chrome-extension") || url.SchemeIs("chrome") ||
         url.SchemeIs("devtools");
}

bool HasActiveLiveState(const performance_manager::PageNode* page_node) {
  const auto* live =
      performance_manager::PageLiveStateDecorator::Data::FromPageNode(
          page_node);
  if (!live) {
    return false;
  }
  return live->IsCapturingVideo() || live->IsCapturingAudio() ||
         live->IsBeingMirrored() || live->IsCapturingWindow() ||
         live->IsCapturingDisplay() || live->IsConnectedToUSBDevice() ||
         live->IsConnectedToBluetoothDevice() ||
         live->IsConnectedToHidDevice() || live->IsConnectedToSerialPort() ||
         live->IsDevToolsOpen();
}

bool DefaultHasSpareRenderers() {
  return !content::SpareRenderProcessHostManager::Get().GetSpares().empty();
}

void DefaultRestoreSpareRenderer() {
  if (!g_browser_process || g_browser_process->IsShuttingDown()) {
    return;
  }
  auto& spare_manager = content::SpareRenderProcessHostManager::Get();
  if (!spare_manager.GetSpares().empty()) {
    return;
  }
  ProfileManager* profile_manager = g_browser_process->profile_manager();
  if (!profile_manager) {
    return;
  }
  Profile* profile = profile_manager->GetLastUsedProfileIfLoaded();
  if (!profile || profile->IsOffTheRecord() || profile->ShutdownStarted()) {
    return;
  }
  spare_manager.WarmupSpare(profile);
}

}  // namespace

// Uses only public content::PredicateMemoryCoordinatorPolicy so this policy
// never reaches into content/common internals and automatically restores
// consumer limits to 100% on destruction via MemoryCoordinatorPolicyRegistration.
class AuxBackgroundMemoryReclaimPolicy::ScopedPredicatePolicy {
 public:
  ScopedPredicatePolicy(
      content::MemoryCoordinatorPolicyManager& manager,
      content::PredicateMemoryCoordinatorPolicy::ConsumerPredicate predicate)
      : policy_(manager, std::move(predicate)),
        registration_(manager, policy_) {}

  ScopedPredicatePolicy(const ScopedPredicatePolicy&) = delete;
  ScopedPredicatePolicy& operator=(const ScopedPredicatePolicy&) = delete;
  ~ScopedPredicatePolicy() = default;

  void SetLimit(base::MemoryLimit limit, bool release_memory) {
    policy_.SetLimit(limit, release_memory);
  }

 private:
  content::PredicateMemoryCoordinatorPolicy policy_;
  content::MemoryCoordinatorPolicyRegistration registration_;
};

AuxBackgroundMemoryReclaimPolicy::AuxBackgroundMemoryReclaimPolicy(
    content::MemoryCoordinatorPolicyManager* policy_manager,
    base::RepeatingCallback<bool()> has_spares_callback,
    base::RepeatingClosure restore_spare_callback)
    : injected_policy_manager_(policy_manager),
      has_spares_callback_(has_spares_callback
                               ? std::move(has_spares_callback)
                               : base::BindRepeating(&DefaultHasSpareRenderers)),
      restore_spare_callback_(restore_spare_callback
                                  ? std::move(restore_spare_callback)
                                  : base::BindRepeating(
                                        &DefaultRestoreSpareRenderer)) {}

AuxBackgroundMemoryReclaimPolicy::~AuxBackgroundMemoryReclaimPolicy() = default;

// static
bool AuxBackgroundMemoryReclaimPolicy::IsLosslessReclaimableConsumer(
    const base::MemoryConsumerTraits& traits) {
  return traits.consumer_type ==
             base::MemoryConsumerTraits::ConsumerType::kActive &&
         traits.information_retention ==
             base::MemoryConsumerTraits::InformationRetention::kLossless &&
         traits.release_memory_data_access !=
             base::MemoryConsumerTraits::ReleaseMemoryDataAccess::
                 kReadsAndWritesToDisk;
}

void AuxBackgroundMemoryReclaimPolicy::OnPassedToGraph(
    performance_manager::Graph* graph) {
  policy_manager_ =
      injected_policy_manager_
          ? injected_policy_manager_.get()
          : &content::BrowserMemoryCoordinator::Get().policy_manager();

  graph->AddProcessNodeObserver(this);
  graph->AddPageNodeObserver(this);
  graph->AddFrameNodeObserver(this);

  if (auto* source = base::MemoryPressureSource::MaybeGet()) {
    pressure_registration_ = source->AddCallback(base::BindRepeating(
        &AuxBackgroundMemoryReclaimPolicy::OnMemoryPressure,
        weak_factory_.GetWeakPtr()));
  }

  for (const performance_manager::PageNode* page_node :
       graph->GetAllPageNodes()) {
    performance_manager::PageLiveStateDecorator::Data::GetOrCreateForPageNode(
        page_node)
        ->AddObserver(this);
    const auto visibility = page_node->GetVisibilityState();
    if (!visibility.is_visible) {
      hidden_since_[page_node] = visibility.last_change_time;
    }
  }
  for (const performance_manager::ProcessNode* process_node :
       graph->GetAllProcessNodes()) {
    ReevaluateProcess(process_node);
  }
}

void AuxBackgroundMemoryReclaimPolicy::OnTakenFromGraph(
    performance_manager::Graph* graph) {
  weak_factory_.InvalidateWeakPtrs();
  pressure_update_scheduled_ = false;
  pending_timers_.clear();
  hidden_since_.clear();
  renderer_policies_.clear();
  renderer_limits_.clear();
  gpu_pressure_policy_.reset();
  gpu_limit_ = base::MemoryLimit::Default();

  pressure_registration_ = {};
  // Detach directly from per-page PageLiveStateDecorator::Data rather than
  // calling PageLiveStateDecorator::RemoveAllPageObserver(), because
  // GraphImpl::TearDown() destroys GraphOwned objects in unordered hash-set
  // order and PageLiveStateDecorator may already be removed from `graph`.
  for (const performance_manager::PageNode* page_node :
       graph->GetAllPageNodes()) {
    performance_manager::PageLiveStateDecorator::Data::GetOrCreateForPageNode(
        page_node)
        ->RemoveObserver(this);
  }
  graph->RemoveFrameNodeObserver(this);
  graph->RemovePageNodeObserver(this);
  graph->RemoveProcessNodeObserver(this);

  policy_manager_ = nullptr;
}

void AuxBackgroundMemoryReclaimPolicy::OnProcessNodeAdded(
    const performance_manager::ProcessNode* process_node) {
  ReevaluateProcess(process_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnBeforeProcessNodeRemoved(
    const performance_manager::ProcessNode* process_node) {
  pending_timers_.erase(process_node);
  if (process_node->GetProcessType() == content::PROCESS_TYPE_RENDERER) {
    const content::ChildProcessId child_id =
        process_node->GetRenderProcessHostId().value();
    if (!child_id.is_null()) {
      renderer_policies_.erase(child_id);
      renderer_limits_.erase(child_id);
    }
  }
}

void AuxBackgroundMemoryReclaimPolicy::OnPageNodeAdded(
    const performance_manager::PageNode* page_node) {
  performance_manager::PageLiveStateDecorator::Data::GetOrCreateForPageNode(
      page_node)
      ->AddObserver(this);
  const auto visibility = page_node->GetVisibilityState();
  if (!visibility.is_visible) {
    hidden_since_[page_node] = visibility.last_change_time;
  }
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnBeforePageNodeRemoved(
    const performance_manager::PageNode* page_node) {
  performance_manager::PageLiveStateDecorator::Data::GetOrCreateForPageNode(
      page_node)
      ->RemoveObserver(this);
  hidden_since_.erase(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnTypeChanged(
    const performance_manager::PageNode* page_node,
    performance_manager::PageType /*previous_type*/) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsVisibleChanged(
    const performance_manager::PageNode* page_node) {
  const auto visibility = page_node->GetVisibilityState();
  if (visibility.is_visible) {
    hidden_since_.erase(page_node);
  } else {
    hidden_since_[page_node] = visibility.last_change_time;
  }
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsAudibleChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnHasPictureInPictureChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnPageUsesWebRTCChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnFrameNodeAdded(
    const performance_manager::FrameNode* frame_node) {
  ReevaluateProcess(frame_node->GetProcessNode());
}

void AuxBackgroundMemoryReclaimPolicy::OnFrameNodeRemoved(
    const performance_manager::FrameNode* /*frame_node*/,
    const performance_manager::FrameNode* /*previous_parent_frame_node*/,
    const performance_manager::PageNode* /*previous_page_node*/,
    const performance_manager::ProcessNode* previous_process_node,
    const performance_manager::FrameNode*
    /*previous_parent_or_outer_document_or_embedder*/) {
  ReevaluateProcess(previous_process_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnURLChanged(
    const performance_manager::FrameNode* frame_node,
    const GURL& /*previous_value*/) {
  ReevaluateProcess(frame_node->GetProcessNode());
}

void AuxBackgroundMemoryReclaimPolicy::OnIsAudibleChanged(
    const performance_manager::FrameNode* frame_node) {
  ReevaluateProcess(frame_node->GetProcessNode());
}

void AuxBackgroundMemoryReclaimPolicy::OnIsConnectedToUSBDeviceChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsConnectedToBluetoothDeviceChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsConnectedToHidDeviceChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsConnectedToSerialPortChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsCapturingVideoChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsCapturingAudioChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsBeingMirroredChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsCapturingWindowChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsCapturingDisplayChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnIsDevToolsOpenChanged(
    const performance_manager::PageNode* page_node) {
  ReevaluatePageProcesses(page_node);
}

void AuxBackgroundMemoryReclaimPolicy::OnMemoryPressure(
    base::MemoryPressureLevel level) {
  if (level != base::MEMORY_PRESSURE_LEVEL_NONE &&
      system_pressure_level_ == base::MEMORY_PRESSURE_LEVEL_NONE) {
    spares_present_before_pressure_ = has_spares_callback_.Run();
  }
  system_pressure_level_ = level;

  // Post a coalesced task so MemoryCoordinatorPolicyManager updates never run
  // re-entrantly inside the pressure callback.
  if (!pressure_update_scheduled_) {
    pressure_update_scheduled_ = true;
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(&AuxBackgroundMemoryReclaimPolicy::ApplySystemPressure,
                       weak_factory_.GetWeakPtr()));
  }
}

std::optional<base::MemoryLimit>
AuxBackgroundMemoryReclaimPolicy::GetAppliedRendererLimitForTesting(
    content::ChildProcessId child_process_id) const {
  auto it = renderer_limits_.find(child_process_id);
  if (it == renderer_limits_.end()) {
    return std::nullopt;
  }
  return it->second;
}

AuxBackgroundMemoryReclaimPolicy::ProcessEligibility
AuxBackgroundMemoryReclaimPolicy::EvaluateProcess(
    const performance_manager::ProcessNode* process_node,
    base::TimeTicks now) const {
  ProcessEligibility result;
  if (!process_node ||
      process_node->GetProcessType() != content::PROCESS_TYPE_RENDERER) {
    return result;
  }
  if (process_node->GetRenderProcessHostId().value().is_null()) {
    return result;
  }

  const auto frames = process_node->GetFrameNodes();
  if (frames.empty()) {
    return result;
  }

  base::TimeTicks latest_hidden_since;
  bool has_page = false;
  for (const performance_manager::FrameNode* frame_node : frames) {
    if (IsProtectedInternalUrl(frame_node->GetURL())) {
      return result;
    }
    const performance_manager::PageNode* page_node = frame_node->GetPageNode();
    if (!page_node ||
        page_node->GetType() != performance_manager::PageType::kTab) {
      return result;
    }
    if (IsProtectedInternalUrl(page_node->GetMainFrameUrl())) {
      return result;
    }
    const auto visibility = page_node->GetVisibilityState();
    if (visibility.is_visible || page_node->IsAudible() ||
        page_node->HasPictureInPicture() || page_node->UsesWebRTC() ||
        HasActiveLiveState(page_node)) {
      return result;
    }

    auto hidden_it = hidden_since_.find(page_node);
    const base::TimeTicks page_hidden_since =
        hidden_it != hidden_since_.end() ? hidden_it->second
                                        : visibility.last_change_time;
    if (!has_page || page_hidden_since > latest_hidden_since) {
      latest_hidden_since = page_hidden_since;
    }
    has_page = true;
  }

  if (!has_page) {
    return result;
  }

  result.hidden_and_inactive = true;
  const base::TimeDelta quiet_delay = kAuxBackgroundReclaimQuietDelay.Get();
  const base::TimeTicks ready_at = latest_hidden_since + quiet_delay;
  if (now >= ready_at) {
    result.eligible_for_quiet_reclaim = true;
  } else {
    result.quiet_at = ready_at;
  }
  return result;
}

void AuxBackgroundMemoryReclaimPolicy::ReevaluatePageProcesses(
    const performance_manager::PageNode* page_node) {
  if (!page_node) {
    return;
  }
  for (const performance_manager::ProcessNode* process_node :
       performance_manager::GraphOperations::GetAssociatedProcessNodes(
           page_node)) {
    ReevaluateProcess(process_node);
  }
}

void AuxBackgroundMemoryReclaimPolicy::ReevaluateProcess(
    const performance_manager::ProcessNode* process_node) {
  if (!policy_manager_ || !process_node ||
      process_node->GetProcessType() != content::PROCESS_TYPE_RENDERER) {
    return;
  }
  const content::ChildProcessId child_id =
      process_node->GetRenderProcessHostId().value();
  if (child_id.is_null()) {
    return;
  }

  const base::TimeTicks now = base::TimeTicks::Now();
  const ProcessEligibility eligibility = EvaluateProcess(process_node, now);

  if (!eligibility.hidden_and_inactive) {
    pending_timers_.erase(process_node);
    ClearRendererLimit(child_id);
    return;
  }

  if (eligibility.eligible_for_quiet_reclaim) {
    pending_timers_.erase(process_node);
    ApplyRendererLimit(child_id, base::MemoryLimit::CriticalPressureThreshold());
    return;
  }

  // Hidden and inactive, but still within the normal quiet window.
  if (system_pressure_level_ == base::MEMORY_PRESSURE_LEVEL_CRITICAL) {
    pending_timers_.erase(process_node);
    ApplyRendererLimit(child_id, base::MemoryLimit::CriticalPressureThreshold());
    return;
  }
  if (system_pressure_level_ == base::MEMORY_PRESSURE_LEVEL_MODERATE) {
    ApplyRendererLimit(child_id, base::MemoryLimit::ModeratePressureThreshold());
  } else {
    ClearRendererLimit(child_id);
  }

  // Schedule a single one-shot timer for the exact moment this renderer
  // completes its quiet window (no periodic polling).
  if (eligibility.quiet_at.has_value()) {
    const base::TimeDelta remaining =
        std::max(base::TimeDelta(), *eligibility.quiet_at - now);
    auto& timer = pending_timers_[process_node];
    if (!timer) {
      timer = std::make_unique<base::OneShotTimer>();
    }
    timer->Start(
        FROM_HERE, remaining,
        base::BindOnce(&AuxBackgroundMemoryReclaimPolicy::ReevaluateProcess,
                       base::Unretained(this), process_node));
  }
}

void AuxBackgroundMemoryReclaimPolicy::ApplyRendererLimit(
    content::ChildProcessId child_process_id,
    base::MemoryLimit target_limit) {
  if (!policy_manager_) {
    return;
  }
  auto it = renderer_limits_.find(child_process_id);
  const base::MemoryLimit previous =
      it != renderer_limits_.end() ? it->second : base::MemoryLimit::Default();
  if (previous == target_limit) {
    return;
  }
  renderer_limits_[child_process_id] = target_limit;
  auto& policy = renderer_policies_[child_process_id];
  if (!policy) {
    policy = std::make_unique<ScopedPredicatePolicy>(
        *policy_manager_,
        base::BindRepeating(
            [](content::ChildProcessId target_id,
               uint32_t /*consumer_id*/,
               std::string_view /*consumer_name*/,
               base::MemoryConsumerTraits traits,
               content::ProcessType process_type,
               content::ChildProcessId id) {
              return process_type == content::PROCESS_TYPE_RENDERER &&
                     id == target_id &&
                     AuxBackgroundMemoryReclaimPolicy::
                         IsLosslessReclaimableConsumer(traits);
            },
            child_process_id));
  }
  const bool release_memory = target_limit < previous;
  policy->SetLimit(target_limit, release_memory);
}

void AuxBackgroundMemoryReclaimPolicy::ClearRendererLimit(
    content::ChildProcessId child_process_id) {
  renderer_policies_.erase(child_process_id);
  renderer_limits_.erase(child_process_id);
}

void AuxBackgroundMemoryReclaimPolicy::ApplyGpuLimit(
    base::MemoryLimit target_limit) {
  if (!policy_manager_ || gpu_limit_ == target_limit) {
    return;
  }
  const bool release_memory = target_limit < gpu_limit_;
  gpu_limit_ = target_limit;
  if (target_limit == base::MemoryLimit::Default()) {
    gpu_pressure_policy_.reset();
    return;
  }
  if (!gpu_pressure_policy_) {
    gpu_pressure_policy_ = std::make_unique<ScopedPredicatePolicy>(
        *policy_manager_,
        base::BindRepeating([](uint32_t /*consumer_id*/,
                               std::string_view /*consumer_name*/,
                               base::MemoryConsumerTraits traits,
                               content::ProcessType process_type,
                               content::ChildProcessId /*child_process_id*/) {
          return process_type == content::PROCESS_TYPE_GPU &&
                 AuxBackgroundMemoryReclaimPolicy::
                     IsLosslessReclaimableConsumer(traits);
        }));
  }
  gpu_pressure_policy_->SetLimit(target_limit, release_memory);
}

void AuxBackgroundMemoryReclaimPolicy::ApplySystemPressure() {
  pressure_update_scheduled_ = false;
  if (!policy_manager_ || !GetOwningGraph()) {
    return;
  }

  switch (system_pressure_level_) {
    case base::MEMORY_PRESSURE_LEVEL_NONE:
      ApplyGpuLimit(base::MemoryLimit::Default());
      for (const performance_manager::ProcessNode* process_node :
           GetOwningGraph()->GetAllProcessNodes()) {
        ReevaluateProcess(process_node);
      }
      if (spares_present_before_pressure_) {
        spares_present_before_pressure_ = false;
        restore_spare_callback_.Run();
      }
      break;
    case base::MEMORY_PRESSURE_LEVEL_MODERATE:
      ApplyGpuLimit(base::MemoryLimit::ModeratePressureThreshold());
      for (const performance_manager::ProcessNode* process_node :
           GetOwningGraph()->GetAllProcessNodes()) {
        ReevaluateProcess(process_node);
      }
      break;
    case base::MEMORY_PRESSURE_LEVEL_CRITICAL:
      ApplyGpuLimit(base::MemoryLimit::CriticalPressureThreshold());
      for (const performance_manager::ProcessNode* process_node :
           GetOwningGraph()->GetAllProcessNodes()) {
        ReevaluateProcess(process_node);
      }
      break;
  }
}

}  // namespace aux
