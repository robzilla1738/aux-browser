// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/aux_profile_switch_session_rebuild.h"

#include <set>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/check.h"
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/ref_counted.h"
#include "base/no_destructor.h"
#include "base/task/bind_post_task.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/sessions/app_session_service.h"
#include "chrome/browser/sessions/app_session_service_factory.h"
#include "chrome/browser/sessions/exit_type_service.h"
#include "chrome/browser/sessions/session_service.h"
#include "chrome/browser/sessions/session_service_factory.h"
#include "chrome/browser/ui/aux_session_writer_participant.h"
#include "chrome/browser/ui/browser_init_state.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "content/public/browser/browser_thread.h"

namespace aux {
namespace {

constexpr base::TimeDelta kRebuildDelay = base::Milliseconds(500);

struct Scheduler {
  WorkspaceSnapshotDispatchState accounting;
  std::set<raw_ptr<ProfileSwitchSessionRebuild>> owners;
  base::RepeatingClosureList observers;
};

Scheduler& GetScheduler() {
  static base::NoDestructor<Scheduler> scheduler;
  return *scheduler;
}

void NotifySnapshotDispatchChanged() {
  GetScheduler().observers.Notify();
}

void RecordSnapshotWrite(sessions::SessionWriteCompletion result) {
  GetScheduler().accounting.DidObserveWrite(result);
  NotifySnapshotDispatchChanged();
}

void LogPersistenceState(const Profile* profile,
                         const SessionService* service) {
  if (!profile) {
    LOG(WARNING) << "Aux workspace persistence: loaded=0";
    return;
  }
  size_t windows = 0;
  size_t caches = 0;
  size_t tabs = 0;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
      [&](BrowserWindowInterface* window) {
        if (window->GetProfile() != profile) {
          return true;
        }
        ++windows;
        if (const auto* state = BrowserInitState::From(window);
            state && state->is_aux_profile_switch_cache()) {
          ++caches;
        }
        if (const auto* strip = window->GetTabStripModel()) {
          tabs += static_cast<size_t>(strip->count());
        }
        return true;
      });
  const auto* exit_type =
      ExitTypeService::GetInstanceForProfile(const_cast<Profile*>(profile));
  LOG(WARNING) << "Aux workspace persistence: loaded=1"
               << " service=" << (service != nullptr)
               << " saving=" << (service && service->is_saving_enabled())
               << " crash_ack_pending="
               << (exit_type && exit_type->waiting_for_user_to_ack_crash())
               << " windows=" << windows << " caches=" << caches
               << " tabs=" << tabs;
}

// Looks up an already loaded profile only; never creates a profile or service.
void DispatchSnapshot(ProfileManager& manager,
                      const base::FilePath& path,
                      bool shutting_down) {
  auto& accounting = GetScheduler().accounting;
  Profile* loaded = manager.GetProfileByPath(path);
  Profile* profile = loaded ? loaded->GetOriginalProfile() : nullptr;
  SessionService* service =
      profile ? SessionServiceFactory::GetForProfileIfExisting(profile)
              : nullptr;
  LogPersistenceState(profile, service);
  if (!service || !service->is_saving_enabled()) {
    accounting.DidNotDispatchPath();
    return;
  }
  if (accounting.Inspect().admission_closed) {
    accounting.BeginWriteObservation();
    auto done = base::BindOnce(&RecordSnapshotWrite);
    // At shutdown the windows may already be detached: flush what is queued,
    // since rebuilding from no windows would erase the recovery state.
    if (shutting_down) {
      service->FlushPendingCommandsWithWriteCompletion(std::move(done));
    } else {
      service->ResetFromCurrentBrowsersWithWriteCompletion(std::move(done));
    }
  } else {
    service->ResetFromCurrentBrowsers(
        SessionServiceBase::ResetReason::kAuxSessionSnapshot);
  }
  accounting.DidDispatchPath();
}

using ParticipantDone =
    base::OnceCallback<void(SessionWriterParticipantObservation)>;

struct Writer {
  base::WeakPtr<SessionServiceBase> service;
  ProfileAppSessionWriterObservation receipt;
};

struct LoadedProfile {
  base::WeakPtr<Profile> profile;
  Writer browser;
  Writer app;
};

// Waits for pending snapshots, writes every loaded profile's browser and app
// sessions, then closes their writers. A dropped callback leaves it pending;
// it never reports success on a timeout.
class SessionWriterClose : public base::RefCounted<SessionWriterClose> {
 public:
  SessionWriterClose(ProfileManager& manager,
                     bool shutting_down,
                     ParticipantDone done)
      : shutting_down_(shutting_down),
        done_(base::BindPostTaskToCurrentDefault(std::move(done))),
        runner_(base::SequencedTaskRunner::GetCurrentDefault()) {
    for (Profile* profile : manager.GetLoadedProfiles()) {
      profiles_.push_back({profile->GetWeakPtr(), {}, {}});
    }
  }

  void Start() {
    retained_until_observed_ = base::WrapRefCounted(this);
    snapshot_subscription_ = GetScheduler().observers.Add(base::BindRepeating(
        &SessionWriterClose::ScheduleAdvance, base::WrapRefCounted(this)));
    initial_ =
        ProfileSwitchSessionRebuild::CloseAdmissionAndDispatchPendingSnapshots(
            shutting_down_);
    ScheduleAdvance();
  }

 private:
  friend class base::RefCounted<SessionWriterClose>;
  ~SessionWriterClose() = default;

  enum class Phase { kWaitingForSnapshots, kWriting, kClosing, kFinished };

  void ScheduleAdvance() {
    if (phase_ == Phase::kFinished || advance_posted_) {
      return;
    }
    advance_posted_ = true;
    runner_->PostTask(FROM_HERE, base::BindOnce(&SessionWriterClose::Advance,
                                                base::WrapRefCounted(this)));
  }

  void Advance() {
    advance_posted_ = false;
    switch (phase_) {
      case Phase::kWaitingForSnapshots: {
        auto& accounting = GetScheduler().accounting;
        const auto snapshot = accounting.Inspect();
        if (snapshot.in_flight_paths || snapshot.pending_write_observations) {
          return;
        }
        if (!accounting.SealDispatchAfterObservedCallbacks()) {
          outcome_ = SessionWriterParticipantOutcome::kSnapshotAccountingUnknown;
          Finish();
          return;
        }
        // Paths that could not be written stay counted in the observation.
        snapshot_subscription_ = {};
        SubmitWrites();
        return;
      }
      case Phase::kWriting:
        if (submission_.CanAdvance(pending_)) {
          SubmitCloses();
        }
        return;
      case Phase::kClosing:
        if (submission_.CanAdvance(pending_)) {
          Finish();
        }
        return;
      case Phase::kFinished:
        return;
    }
  }

  void SubmitWrites() {
    phase_ = Phase::kWriting;
    submission_.Begin();
    for (auto& profile : profiles_) {
      SubmitWriterFlushOrReset(profile, /*app=*/false);
    }
    // A browser write can destroy a profile, so each app lookup rechecks it.
    for (auto& profile : profiles_) {
      SubmitWriterFlushOrReset(profile, /*app=*/true);
    }
    submission_.Finish();
    ScheduleAdvance();
  }

  void SubmitWriterFlushOrReset(LoadedProfile& entry, bool app) {
    auto& writer = app ? entry.app : entry.browser;
    if (!entry.profile) {
      writer.receipt.outcome = ProfileSessionWriterOutcome::kProfileOwnerLost;
      return;
    }
    SessionServiceBase* service =
        app ? static_cast<SessionServiceBase*>(
                  AppSessionServiceFactory::GetForProfileIfExisting(
                      entry.profile.get()))
            : static_cast<SessionServiceBase*>(
                  SessionServiceFactory::GetForProfileIfExisting(
                      entry.profile.get()));
    if (!service) {
      writer.receipt.outcome = ProfileSessionWriterOutcome::kNoExistingService;
      return;
    }
    writer.service = service->GetWeakPtrForNativeSessionWriterParticipant();
    writer.receipt.outcome = ProfileSessionWriterOutcome::kServiceObserved;
    ++pending_;
    auto callback = base::BindOnce(&SessionWriterClose::OnWriteObserved,
                                   base::WrapRefCounted(this), &writer);
    if (shutting_down_) {
      service->FlushPendingCommandsWithWriteCompletion(std::move(callback));
    } else {
      service->ResetFromCurrentBrowsersWithWriteCompletion(std::move(callback));
    }
    // The call above can reenter; no raw profile or service use after it.
  }

  void OnWriteObserved(Writer* writer,
                       sessions::SessionWriteCompletion result) {
    CHECK(phase_ == Phase::kWriting);
    CHECK(pending_ && !writer->receipt.write.has_value());
    writer->receipt.write = std::move(result);
    --pending_;
    ScheduleAdvance();
  }

  void SubmitCloses() {
    phase_ = Phase::kClosing;
    submission_.Begin();
    for (auto& profile : profiles_) {
      SubmitWriterClose(profile, profile.browser);
    }
    for (auto& profile : profiles_) {
      SubmitWriterClose(profile, profile.app);
    }
    submission_.Finish();
    ScheduleAdvance();
  }

  void SubmitWriterClose(LoadedProfile& entry, Writer& writer) {
    if (!writer.receipt.write) {
      return;
    }
    if (!entry.profile) {
      writer.receipt.outcome = ProfileSessionWriterOutcome::kProfileOwnerLost;
      return;
    }
    if (!writer.service) {
      writer.receipt.outcome = ProfileSessionWriterOutcome::kServiceOwnerLost;
      return;
    }
    ++pending_;
    writer.service->CloseCommandWriterAdmissionAndObserve(
        base::BindOnce(&SessionWriterClose::OnCloseObserved,
                       base::WrapRefCounted(this), &entry, &writer));
  }

  void OnCloseObserved(LoadedProfile* entry,
                       Writer* writer,
                       sessions::SessionManagerCloseObservation observation) {
    CHECK(phase_ == Phase::kClosing);
    CHECK(pending_ && !writer->receipt.close.has_value());
    writer->receipt.close = std::move(observation);
    // The close can outlive the profile or service it was sent to.
    if (!entry->profile) {
      writer->receipt.outcome = ProfileSessionWriterOutcome::kProfileOwnerLost;
    } else if (!writer->service) {
      writer->receipt.outcome = ProfileSessionWriterOutcome::kServiceOwnerLost;
    }
    --pending_;
    ScheduleAdvance();
  }

  void Finish() {
    auto keep_alive = base::WrapRefCounted(this);
    phase_ = Phase::kFinished;
    snapshot_subscription_ = {};
    SessionWriterParticipantObservation observation;
    observation.outcome = outcome_;
    observation.initial_snapshot_dispatch = initial_;
    observation.final_snapshot_dispatch = GetScheduler().accounting.Inspect();
    observation.loaded_profile_count = profiles_.size();
    for (auto& row : profiles_) {
      auto& browser = row.browser.receipt;
      observation.profiles.push_back(
          {observation.profiles.size(), browser.outcome,
           std::move(browser.write), std::move(browser.close),
           std::move(row.app.receipt)});
    }
    retained_until_observed_.reset();
    std::move(done_).Run(std::move(observation));
  }

  const bool shutting_down_;
  ParticipantDone done_;
  scoped_refptr<base::SequencedTaskRunner> runner_;
  // Kept alive until observed, even if a queued result callback is dropped.
  scoped_refptr<SessionWriterClose> retained_until_observed_;
  base::CallbackListSubscription snapshot_subscription_;
  Phase phase_ = Phase::kWaitingForSnapshots;
  SessionWriterParticipantOutcome outcome_ =
      SessionWriterParticipantOutcome::kObserved;
  WorkspaceSnapshotDispatchObservation initial_;
  SessionWriterSubmissionWindow submission_;
  std::vector<LoadedProfile> profiles_;
  size_t pending_ = 0;
  bool advance_posted_ = false;
};

}  // namespace

ProfileSwitchSessionRebuild::ProfileSwitchSessionRebuild() {
  GetScheduler().owners.insert(this);
}

ProfileSwitchSessionRebuild::~ProfileSwitchSessionRebuild() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  auto& scheduler = GetScheduler();
  // Destruction cancels the delayed task; its paths count as unresolved.
  scheduler.accounting.AbandonPending(pending_paths_.size());
  scheduler.owners.erase(this);
  NotifySnapshotDispatchChanged();
}

void ProfileSwitchSessionRebuild::Schedule(Profile& outgoing,
                                           Profile& incoming) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  auto& accounting = GetScheduler().accounting;
  if (!accounting.AdmitPending(0)) {
    return;
  }
  // Rapid switches keep every touched path until the latest delayed task.
  auto next_paths = pending_paths_;
  next_paths.insert(outgoing.GetOriginalProfile()->GetPath());
  next_paths.insert(incoming.GetOriginalProfile()->GetPath());
  if (!accounting.AdmitPending(next_paths.size() - pending_paths_.size())) {
    return;
  }
  pending_paths_ = std::move(next_paths);
  const uint64_t generation = ++generation_;
  base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE,
      base::BindOnce(&ProfileSwitchSessionRebuild::Rebuild,
                     weak_ptr_factory_.GetWeakPtr(), generation,
                     /*shutting_down=*/false),
      kRebuildDelay);
}

void ProfileSwitchSessionRebuild::Rebuild(uint64_t scheduled_generation,
                                          bool shutting_down) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  auto& accounting = GetScheduler().accounting;
  // Once sealed nothing more is dispatched; pending paths stay counted.
  if (accounting.Inspect().dispatch_admission_closed ||
      scheduled_generation != generation_ || !g_browser_process ||
      !g_browser_process->profile_manager_if_initialized()) {
    return;
  }
  auto paths = std::exchange(pending_paths_, {});
  if (!accounting.BeginDispatch(paths.size())) {
    pending_paths_ = std::move(paths);
    NotifySnapshotDispatchChanged();
    return;
  }
  // Only locals from here: a reset can reenter and destroy this owner.
  ProfileManager* manager = g_browser_process->profile_manager_if_initialized();
  for (const auto& path : paths) {
    DispatchSnapshot(*manager, path, shutting_down);
    NotifySnapshotDispatchChanged();
  }
}

WorkspaceSnapshotDispatchObservation
ProfileSwitchSessionRebuild::InspectSnapshotDispatch() {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  return GetScheduler().accounting.Inspect();
}

WorkspaceSnapshotDispatchObservation
ProfileSwitchSessionRebuild::CloseAdmissionAndDispatchPendingSnapshots(
    bool shutting_down) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  auto& scheduler = GetScheduler();
  // Close first: a reset can reenter window and profile callbacks.
  scheduler.accounting.CloseAdmission();
  std::vector<base::WeakPtr<ProfileSwitchSessionRebuild>> owners;
  owners.reserve(scheduler.owners.size());
  for (auto owner : scheduler.owners) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(owner->sequence_checker_);
    // No delayed task can later dispatch a second snapshot.
    ++owner->generation_;
    owners.push_back(owner->weak_ptr_factory_.GetWeakPtr());
  }
  for (const auto& owner : owners) {
    if (owner && !owner->pending_paths_.empty()) {
      owner->Rebuild(owner->generation_, shutting_down);
    }
  }
  return scheduler.accounting.Inspect();
}

void ProfileSwitchSessionRebuild::FlushPendingBeforeClose() {
  // Rebuilds live on the UI thread. A startup refused before that thread
  // exists still shuts down through here, with none to flush.
  if (GetScheduler().owners.empty()) {
    return;
  }
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  std::vector<base::WeakPtr<ProfileSwitchSessionRebuild>> owners;
  for (auto owner : GetScheduler().owners) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(owner->sequence_checker_);
    owners.push_back(owner->weak_ptr_factory_.GetWeakPtr());
  }
  for (const auto& owner : owners) {
    if (owner && !owner->pending_paths_.empty()) {
      // Drop any older delayed task, then snapshot before windows detach.
      owner->Rebuild(++owner->generation_);
    }
  }
}

void CloseLoadedSessionWritersForMigration(ProfileManager& manager,
                                           ParticipantDone done) {
  CHECK(content::BrowserThread::CurrentlyOn(content::BrowserThread::UI));
  // The manager is not kept: Start can run reentrant reset callbacks.
  base::MakeRefCounted<SessionWriterClose>(manager, /*shutting_down=*/false,
                                           std::move(done))
      ->Start();
}

void CloseLoadedSessionWritersForShutdown(ProfileManager& manager,
                                          ParticipantDone done) {
  CHECK(content::BrowserThread::CurrentlyOn(content::BrowserThread::UI));
  base::MakeRefCounted<SessionWriterClose>(manager, /*shutting_down=*/true,
                                           std::move(done))
      ->Start();
}

}  // namespace aux
