// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_PROFILE_SERVICE_H_
#define CHROME_BROWSER_AUX_ORGANIZATION_ORGANIZATION_PROFILE_SERVICE_H_

#include <atomic>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/callback_list.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/aux/organization/first_frame_snapshot.h"
#include "chrome/browser/aux/organization/organization_persistence.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/profiles/profile_keyed_service_factory.h"

class Profile;
namespace aux::organization {
class BookmarkFolderMoves;
class OrganizationFileStorage;
// The coordinator is the only model owner for a regular loaded profile. There
// is no incognito-to-original redirection and no renderer-selected storage path.
class OrganizationProfileService final : public KeyedService {
 public:
  explicit OrganizationProfileService(Profile* profile);
  ~OrganizationProfileService() override;
  OrganizationService* model() const;
  // Saved binary snapshot rendered read-only on first frame while the
  // authoritative OrganizationService JSON load is still in flight; null once
  // ready/failed/reloaded.
  const Snapshot* preview_snapshot() const;
  const FirstFrameGeometry* preview_geometry() const;
  void RecordFirstFrameGeometry(const FirstFrameGeometry& geometry);
  // Waiting for admission still counts as loading: it is retried, not failed.
  bool loading() const {
    return persistence_.phase() == PersistenceMachine::Phase::kLoading ||
           persistence_.phase() == PersistenceMachine::Phase::kAwaitingAdmission;
  }
  PersistenceMachine::Phase phase() const { return persistence_.phase(); }
  const std::string& error() const { return error_; }
  const std::string& owner_generation() const { return generation_; }
  base::CallbackListSubscription ObserveReady(base::RepeatingClosure callback);
  bool HasPendingWrite() const;
  bool EnsureCurrentBinding();
  void MoveTabFolderToBookmarks(Context context, std::string source_folder_id,
                                std::string destination_folder_id,
                                size_t destination_index,
                                OrganizationService::Reply reply);
  void MoveBookmarkFolderToTabs(Context context,
                                std::string source_bookmark_uuid,
                                std::string destination_space_id,
                                std::string destination_parent_id,
                                size_t destination_index,
                                OrganizationService::Reply reply,
                                std::string preferred_root_id = std::string());
  base::CallbackListSubscription ObserveSettled(base::RepeatingClosure callback);
  // Clear browsing data with history: closed tabs archived between begin and
  // end go, now or once the model is ready and no write is in progress.
  void ClearArchived(base::Time begin, base::Time end);
  void Shutdown() override;
  void InstallModelForTesting(std::unique_ptr<OrganizationService> service);
 private:
  void RunPendingClear();
  void RestorePendingClear();
  void SavePendingClear();
  void StartLoad();
  void Loaded(std::optional<base::DictValue> value, bool missing,
              std::string read_error, bool admission, bool undecodable,
              bool started_again);
  // Moves a file that cannot be decoded aside, then loads as if it were
  // missing. A failed move fails the load as before.
  void SetAsideUndecodable(std::string reason);
  // Storage keeps refusing this model's writes: read the file again.
  bool RefusedByTheFile() const;
  void Migrated(WriteReceipt receipt);
  void Ready(Snapshot snapshot);
  void Fail(std::string error);
  void AwaitAdmission();
  // Drops the model and reads the file again under `generation` (Reconcile).
  void Reload(std::string generation);
  void ModelSettled();
  void AttachBookmarkFolderMoves();
  void ScheduleFirstFrameSave();
  void FlushFirstFrameSave();
  void ClearPersistedFirstFrameSnapshot();
  raw_ptr<Profile> profile_;
  const std::string profile_id_;
  std::string generation_;
  std::unique_ptr<OrganizationService> model_;
  std::unique_ptr<BookmarkFolderMoves> bookmark_folder_moves_;
  raw_ptr<OrganizationFileStorage> active_storage_ = nullptr;
  std::unique_ptr<OrganizationFileStorage> initial_storage_;
  std::optional<uint64_t> initial_revision_;
  base::RepeatingClosureList ready_;
  base::RepeatingClosureList settled_;
  base::CallbackListSubscription model_settled_subscription_;
  base::CallbackListSubscription model_changes_;
  PersistenceMachine persistence_;
  bool shutdown_ = false;
  std::string error_;
  base::OneShotTimer admission_retry_;
  base::TimeDelta admission_retry_delay_;
  // A clear waiting for the model; overlapping requests merge. It is also kept
  // in a profile pref until it lands, so Quit doesn't lose it (NC-24).
  std::optional<std::pair<base::Time, base::Time>> pending_clear_;
  scoped_refptr<base::SequencedTaskRunner> first_frame_runner_;
  std::shared_ptr<std::atomic<bool>> first_frame_revoked_;
  std::optional<FirstFrameSnapshot> preview_snapshot_;
  FirstFrameGeometry first_frame_geometry_;
  bool first_frame_dirty_ = false;
  uint64_t last_saved_first_frame_revision_ = 0;
  base::OneShotTimer first_frame_save_timer_;
  base::WeakPtrFactory<OrganizationProfileService> weak_{this};
};
class OrganizationProfileServiceFactory final : public ProfileKeyedServiceFactory {
 public:
  static OrganizationProfileServiceFactory* GetInstance();
  static OrganizationProfileService* GetForProfile(Profile* profile);
  static OrganizationProfileService* GetForProfileIfExists(Profile* profile);
 private:
  friend base::NoDestructor<OrganizationProfileServiceFactory>;
  OrganizationProfileServiceFactory();
  ~OrganizationProfileServiceFactory() override;
  std::unique_ptr<KeyedService> BuildServiceInstanceForBrowserContext(
      content::BrowserContext* context) const override;
};
// A real pending operation is an exclusion for profile switch/account rebinding.
// False is not a whole-browser drain certificate.
bool IsProfileOrganizationWritePending(Profile* profile);
}  // namespace aux::organization
#endif
