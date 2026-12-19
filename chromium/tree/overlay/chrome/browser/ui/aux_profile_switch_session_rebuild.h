// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_UI_AUX_PROFILE_SWITCH_SESSION_REBUILD_H_
#define CHROME_BROWSER_UI_AUX_PROFILE_SWITCH_SESSION_REBUILD_H_

#include <cstdint>
#include <set>

#include "base/files/file_path.h"
#include "base/memory/weak_ptr.h"
#include "base/sequence_checker.h"
#include "chrome/browser/ui/aux_workspace_snapshot_dispatch.h"

class Profile;

namespace aux {

// Both profiles need a fresh session after a window changes Spaces.
class ProfileSwitchSessionRebuild {
 public:
  ProfileSwitchSessionRebuild();
  ProfileSwitchSessionRebuild(const ProfileSwitchSessionRebuild&) = delete;
  ProfileSwitchSessionRebuild& operator=(const ProfileSwitchSessionRebuild&) =
      delete;
  ~ProfileSwitchSessionRebuild();

  void Schedule(Profile& outgoing, Profile& incoming);

  static WorkspaceSnapshotDispatchObservation InspectSnapshotDispatch();
  static WorkspaceSnapshotDispatchObservation
  CloseAdmissionAndDispatchPendingSnapshots(bool shutting_down = false);
  static void FlushPendingBeforeClose();

 private:
  void Rebuild(uint64_t scheduled_generation, bool shutting_down = false);

  SEQUENCE_CHECKER(sequence_checker_);
  std::set<base::FilePath> pending_paths_;
  uint64_t generation_ = 0;
  base::WeakPtrFactory<ProfileSwitchSessionRebuild> weak_ptr_factory_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_AUX_PROFILE_SWITCH_SESSION_REBUILD_H_
