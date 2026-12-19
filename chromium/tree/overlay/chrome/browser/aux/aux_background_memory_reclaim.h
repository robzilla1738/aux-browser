// Copyright 2026 Aux
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_AUX_AUX_BACKGROUND_MEMORY_RECLAIM_H_
#define CHROME_BROWSER_AUX_AUX_BACKGROUND_MEMORY_RECLAIM_H_

#include <memory>
#include <optional>
#include <string_view>

#include "base/feature_list.h"
#include "base/functional/callback.h"
#include "base/memory/memory_pressure_listener.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/memory_coordinator/memory_limit.h"
#include "base/memory_coordinator/traits.h"
#include "base/metrics/field_trial_params.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "components/performance_manager/public/decorators/page_live_state_decorator.h"
#include "components/performance_manager/public/graph/frame_node.h"
#include "components/performance_manager/public/graph/graph.h"
#include "components/performance_manager/public/graph/page_node.h"
#include "components/performance_manager/public/graph/process_node.h"
#include "content/public/common/child_process_id.h"
#include "content/public/common/process_type.h"
#include "third_party/abseil-cpp/absl/container/flat_hash_map.h"

namespace content {
class MemoryCoordinatorPolicyManager;
}  // namespace content

namespace aux {

// Non-destructive background memory reclaim policy (M2).
//
// Targets only rebuildable, lossless caches and allocator/GC/graphics memory
// in renderer processes whose tabs have all been continuously hidden and quiet,
// plus GPU/background caches under real macOS memory pressure. Never freezes,
// discards, or throttles any tab (D1); audio, timers, WebSockets, WebRTC, and
// downloads continue untouched.
BASE_DECLARE_FEATURE(kAuxBackgroundMemoryReclaim);
BASE_DECLARE_FEATURE_PARAM(base::TimeDelta, kAuxBackgroundReclaimQuietDelay);

class AuxBackgroundMemoryReclaimPolicy
    : public performance_manager::GraphOwned,
      public performance_manager::ProcessNodeObserver,
      public performance_manager::PageNodeObserver,
      public performance_manager::FrameNodeObserver,
      public performance_manager::PageLiveStateObserver,
      public base::MemoryPressureListener {
 public:
  // `policy_manager` defaults to content::BrowserMemoryCoordinator::Get().
  // `has_spares_callback` and `restore_spare_callback` default to checking and
  // warming a spare renderer on the last active non-OTR profile when real
  // system memory pressure clears.
  explicit AuxBackgroundMemoryReclaimPolicy(
      content::MemoryCoordinatorPolicyManager* policy_manager = nullptr,
      base::RepeatingCallback<bool()> has_spares_callback = {},
      base::RepeatingClosure restore_spare_callback = {});

  AuxBackgroundMemoryReclaimPolicy(const AuxBackgroundMemoryReclaimPolicy&) =
      delete;
  AuxBackgroundMemoryReclaimPolicy& operator=(
      const AuxBackgroundMemoryReclaimPolicy&) = delete;

  ~AuxBackgroundMemoryReclaimPolicy() override;

  // Returns true iff a MemoryConsumer can be reclaimed without losing user
  // state or forcing disk swap writes.
  static bool IsLosslessReclaimableConsumer(
      const base::MemoryConsumerTraits& traits);

  // performance_manager::GraphOwned:
  void OnPassedToGraph(performance_manager::Graph* graph) override;
  void OnTakenFromGraph(performance_manager::Graph* graph) override;

  // performance_manager::ProcessNodeObserver:
  void OnProcessNodeAdded(
      const performance_manager::ProcessNode* process_node) override;
  void OnBeforeProcessNodeRemoved(
      const performance_manager::ProcessNode* process_node) override;

  // performance_manager::PageNodeObserver:
  void OnPageNodeAdded(const performance_manager::PageNode* page_node) override;
  void OnBeforePageNodeRemoved(
      const performance_manager::PageNode* page_node) override;
  void OnTypeChanged(const performance_manager::PageNode* page_node,
                     performance_manager::PageType previous_type) override;
  void OnIsVisibleChanged(
      const performance_manager::PageNode* page_node) override;
  void OnIsAudibleChanged(
      const performance_manager::PageNode* page_node) override;
  void OnHasPictureInPictureChanged(
      const performance_manager::PageNode* page_node) override;
  void OnPageUsesWebRTCChanged(
      const performance_manager::PageNode* page_node) override;

  // performance_manager::FrameNodeObserver:
  void OnFrameNodeAdded(
      const performance_manager::FrameNode* frame_node) override;
  void OnFrameNodeRemoved(
      const performance_manager::FrameNode* frame_node,
      const performance_manager::FrameNode* previous_parent_frame_node,
      const performance_manager::PageNode* previous_page_node,
      const performance_manager::ProcessNode* previous_process_node,
      const performance_manager::FrameNode*
          previous_parent_or_outer_document_or_embedder) override;
  void OnURLChanged(const performance_manager::FrameNode* frame_node,
                    const GURL& previous_value) override;
  void OnIsAudibleChanged(
      const performance_manager::FrameNode* frame_node) override;

  // performance_manager::PageLiveStateObserver:
  void OnIsConnectedToUSBDeviceChanged(
      const performance_manager::PageNode* page_node) override;
  void OnIsConnectedToBluetoothDeviceChanged(
      const performance_manager::PageNode* page_node) override;
  void OnIsConnectedToHidDeviceChanged(
      const performance_manager::PageNode* page_node) override;
  void OnIsConnectedToSerialPortChanged(
      const performance_manager::PageNode* page_node) override;
  void OnIsCapturingVideoChanged(
      const performance_manager::PageNode* page_node) override;
  void OnIsCapturingAudioChanged(
      const performance_manager::PageNode* page_node) override;
  void OnIsBeingMirroredChanged(
      const performance_manager::PageNode* page_node) override;
  void OnIsCapturingWindowChanged(
      const performance_manager::PageNode* page_node) override;
  void OnIsCapturingDisplayChanged(
      const performance_manager::PageNode* page_node) override;
  void OnIsDevToolsOpenChanged(
      const performance_manager::PageNode* page_node) override;

  // base::MemoryPressureListener:
  void OnMemoryPressure(base::MemoryPressureLevel level) override;

  // Test inspection helpers.
  std::optional<base::MemoryLimit> GetAppliedRendererLimitForTesting(
      content::ChildProcessId child_process_id) const;
  base::MemoryLimit GetAppliedGpuLimitForTesting() const { return gpu_limit_; }

 private:
  class ScopedPredicatePolicy;

  struct ProcessEligibility {
    bool eligible_for_quiet_reclaim = false;
    bool hidden_and_inactive = false;
    std::optional<base::TimeTicks> quiet_at;
  };

  ProcessEligibility EvaluateProcess(
      const performance_manager::ProcessNode* process_node,
      base::TimeTicks now) const;
  void ReevaluatePageProcesses(const performance_manager::PageNode* page_node);
  void ReevaluateProcess(const performance_manager::ProcessNode* process_node);
  void ApplyRendererLimit(content::ChildProcessId child_process_id,
                          base::MemoryLimit target_limit);
  void ClearRendererLimit(content::ChildProcessId child_process_id);
  void ApplyGpuLimit(base::MemoryLimit target_limit);
  void ApplySystemPressure();

  raw_ptr<content::MemoryCoordinatorPolicyManager> injected_policy_manager_ =
      nullptr;
  raw_ptr<content::MemoryCoordinatorPolicyManager> policy_manager_ = nullptr;
  base::RepeatingCallback<bool()> has_spares_callback_;
  base::RepeatingClosure restore_spare_callback_;

  std::optional<base::MemoryPressureListenerRegistration>
      pressure_registration_;

  base::MemoryPressureLevel system_pressure_level_ =
      base::MEMORY_PRESSURE_LEVEL_NONE;
  bool pressure_update_scheduled_ = false;
  bool spares_present_before_pressure_ = false;
  base::MemoryLimit gpu_limit_ = base::MemoryLimit::Default();
  std::unique_ptr<ScopedPredicatePolicy> gpu_pressure_policy_;

  absl::flat_hash_map<const performance_manager::PageNode*, base::TimeTicks>
      hidden_since_;
  absl::flat_hash_map<const performance_manager::ProcessNode*,
                      std::unique_ptr<base::OneShotTimer>>
      pending_timers_;
  absl::flat_hash_map<content::ChildProcessId, base::MemoryLimit>
      renderer_limits_;
  absl::flat_hash_map<content::ChildProcessId,
                      std::unique_ptr<ScopedPredicatePolicy>>
      renderer_policies_;

  base::WeakPtrFactory<AuxBackgroundMemoryReclaimPolicy> weak_factory_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_AUX_AUX_BACKGROUND_MEMORY_RECLAIM_H_
