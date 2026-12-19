// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/space_directory.h"

#include <array>
#include <atomic>
#include <fcntl.h>
#include <limits.h>
#include <sys/stat.h>
#include <unistd.h>
#include <limits>
#include <optional>
#include <utility>

#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/files/important_file_writer.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/thread_pool.h"
#include "base/uuid.h"
#include "chrome/browser/aux/AuxBrowserPrivateRoots.h"
#include "chrome/browser/aux/AuxSelectedStateHome.h"
#include "chrome/browser/aux/organization/organization_bookmark_folder_moves.h"
#include "chrome/browser/aux/organization/organization_codec.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/aux/feature_store/feature_write_participant.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_selections.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entries.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/browser_thread.h"

namespace aux::organization {
namespace {
constexpr size_t kMaximumSnapshotBytes = 64 * 1024 * 1024;
// What this storage last wrote, read and written only on its own sequence.
struct FileStamp {
  dev_t device = 0;
  ino_t inode = 0;
  off_t size = 0;
  timespec modified{};
  uint64_t revision = 0;
};
std::optional<FileStamp> Stamp(const base::FilePath& path, uint64_t revision) {
  struct stat info;
  if (lstat(path.value().c_str(), &info) != 0 || !S_ISREG(info.st_mode)) return std::nullopt;
  return FileStamp{info.st_dev, info.st_ino, info.st_size, info.st_mtimespec, revision};
}
bool SameFile(const FileStamp& a, const FileStamp& b) {
  return a.device == b.device && a.inode == b.inode && a.size == b.size &&
         a.modified.tv_sec == b.modified.tv_sec && a.modified.tv_nsec == b.modified.tv_nsec;
}
struct NativeWriteLifetime {
  std::atomic_bool revoked{false};
  std::atomic_uint32_t pending{0};
  std::shared_ptr<const aux::peer::BrowserPrivateRoots> roots;
  // Sequence-bound: only the storage runner touches it.
  std::optional<FileStamp> written;
};
struct ReadResult {
  std::optional<base::DictValue> value;
  bool missing = false;
  std::string error;
  // The read was refused before touching the file: retry once admitted.
  bool admission = false;
  // The file was read whole and is not a JSON object.
  bool undecodable = false;
  // There is no file, and one set aside earlier lies beside where it was:
  // this profile had records and is starting again. Read from disk, so it
  // holds across a quit or a refused first write after the set-aside.
  bool started_again = false;
};
constexpr char kPendingArchiveClearPref[] = "aux.organization.pending_archive_clear";
constexpr base::TimeDelta kFirstAdmissionRetry = base::Seconds(1);
constexpr base::TimeDelta kMaxAdmissionRetry = base::Seconds(30);
std::optional<base::Time> TimeFromPref(const base::DictValue& dict, const char* key) {
  const auto* text = dict.FindString(key);
  int64_t value = 0;
  if (!text || !base::StringToInt64(*text, &value)) return std::nullopt;
  return base::Time::FromDeltaSinceWindowsEpoch(base::Microseconds(value));
}
std::string TimeForPref(base::Time time) {
  return base::NumberToString(time.ToDeltaSinceWindowsEpoch().InMicroseconds());
}
bool PathUnderActualRoots(const base::FilePath& path,
                          const NativeWriteLifetime& lifetime) {
  if (!lifetime.roots || lifetime.revoked.load()) return false;
  const int root = lifetime.roots->DuplicateRevalidatedRoot(1);
  if (root < 0) return false;
  std::array<char, PATH_MAX> name{};
  const bool named = fcntl(root, F_GETPATH, name.data()) == 0;
  close(root);
  if (!named || name.back() != 0 || name.front() != '/') return false;
  const base::FilePath actual_root(name.data());
  return actual_root.IsParent(path.DirName()) &&
         base::MakeAbsoluteFilePath(path.DirName()) == path.DirName() &&
         lifetime.roots->Revalidate();
}
// The path is obtained from the native Profile. A caller cannot choose it.
// Namespace custody beyond these admitted roots remains part of the existing
// protected-startup implementation; these checks do not certify whole custody.
ReadResult ReadSnapshot(const base::FilePath& path,
                        const std::shared_ptr<NativeWriteLifetime>& lifetime,
                        const std::shared_ptr<aux::features::NativeFeatureIoTicket>& ticket) {
  if (ticket->IsCancelled() || lifetime->revoked.load() || !lifetime->roots ||
      !lifetime->roots->Revalidate() || !PathUnderActualRoots(path, *lifetime))
    return {.error = "Organization storage authority unavailable", .admission = true};
  if (base::IsLink(path))
    return {.error = "Organization storage must not be a symbolic link"};
  base::File readable(path, base::File::FLAG_OPEN | base::File::FLAG_READ);
  if (!readable.IsValid()) {
    if (readable.error_details() != base::File::FILE_ERROR_NOT_FOUND ||
        !base::DirectoryExists(path.DirName()))
      return {.error = "Organization snapshot unavailable; original retained"};
    return {.missing = true, .started_again = OrganizationFileWasSetAside(path)};
  }
  std::string json;
  if (!base::ReadFileToStringWithMaxSize(path, &json, kMaximumSnapshotBytes))
    return {.error = "Organization snapshot could not be read"};
  auto value = base::JSONReader::ReadDict(json, base::JSON_PARSE_RFC);
  if (!value)
    return {.error = "Organization snapshot is not valid JSON", .undecodable = true};
  return {.value = std::move(value)};
}
WriteOutcome WriteSnapshot(const base::FilePath& path,
                           const std::shared_ptr<NativeWriteLifetime>& lifetime,
                           const std::string& profile_id,
                           uint64_t expected_revision,
                           const Snapshot& snapshot,
                           const std::shared_ptr<aux::features::NativeFeatureIoTicket>& ticket) {
  // The caller retains lifetime and the real root descriptors through this
  // actual blocking write, including after the UI receiver is destroyed.
  if (ticket->IsCancelled() || lifetime->revoked.load() || !lifetime->roots ||
      !lifetime->roots->Revalidate()) {
    LOG(WARNING) << "Aux organization write refused: pre-write authority unavailable"
                 << " (cancelled=" << ticket->IsCancelled()
                 << ", revoked=" << lifetime->revoked.load()
                 << ", has_roots=" << static_cast<bool>(lifetime->roots) << ")";
    return WriteOutcome::kRefused;
  }
  std::string serialized;
  if (!base::JSONWriter::Write(EncodeSnapshot(snapshot), &serialized) ||
      serialized.size() > kMaximumSnapshotBytes) {
    LOG(WARNING) << "Aux organization write refused: serialization failed or exceeded limit"
                 << " (bytes=" << serialized.size() << ")";
    return WriteOutcome::kRefused;
  }
  // The file this storage wrote, unchanged since, holds the expected revision
  // without reading it back. Any other file is read and checked as before.
  const auto current = lifetime->written ? Stamp(path, lifetime->written->revision) : std::nullopt;
  const bool known = current && SameFile(*current, *lifetime->written) &&
                     lifetime->written->revision == expected_revision &&
                     PathUnderActualRoots(path, *lifetime);
  if (!known) {
    auto previous = ReadSnapshot(path, lifetime, ticket);
    if (!previous.error.empty()) {
      LOG(WARNING) << "Aux organization write refused: read verification failed: "
                   << previous.error;
      return WriteOutcome::kRefused;
    }
    if (previous.value) {
      auto decoded = DecodeSnapshot(*previous.value, profile_id);
      if (!decoded.snapshot || decoded.snapshot->revision != expected_revision) {
        LOG(WARNING) << "Aux organization write refused: on-disk revision mismatch"
                     << " (expected=" << expected_revision
                     << ", decoded=" << static_cast<bool>(decoded.snapshot)
                     << ", disk=" << (decoded.snapshot ? decoded.snapshot->revision : 0)
                     << ")";
        return WriteOutcome::kRefused;
      }
    } else if (expected_revision != 0) {
      LOG(WARNING) << "Aux organization write refused: snapshot file missing"
                   << " (expected_revision=" << expected_revision << ")";
      return WriteOutcome::kRefused;
    }
  }
  lifetime->written.reset();
  if (ticket->IsCancelled() || lifetime->revoked.load() || !lifetime->roots->Revalidate()) {
    LOG(WARNING) << "Aux organization write refused: authority changed before write";
    return WriteOutcome::kRefused;
  }
  // This bool is the actual completed atomic write result, not a queued-pref
  // callback. A failure is uncertain because effects may have reached storage.
  const bool written = base::ImportantFileWriter::WriteFileAtomically(
      path, serialized);
  if (!written || lifetime->revoked.load() || !lifetime->roots->Revalidate())
    return WriteOutcome::kUncertain;
  lifetime->written = Stamp(path, snapshot.revision);
  return WriteOutcome::kCommitted;
}
}  // namespace

class OrganizationFileStorage final : public OrganizationStorage {
 public:
  using Loaded = base::OnceCallback<void(std::optional<base::DictValue>, bool,
                                         std::string, bool, bool, bool)>;
  // (moved aside, refused for admission)
  using SetAside = base::OnceCallback<void(bool, bool)>;
  OrganizationFileStorage(Profile* profile, std::string profile_id,
                          std::string generation)
      : profile_(profile), profile_id_(std::move(profile_id)),
        generation_(std::move(generation)),
        path_(profile->GetPath().AppendASCII("Aux Organization.json")),
        lifetime_(std::make_shared<NativeWriteLifetime>()),
        runner_(base::ThreadPool::CreateSequencedTaskRunner(
            {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
             base::TaskShutdownBehavior::BLOCK_SHUTDOWN})) {
    lifetime_->roots = aux::peer::CaptureActualChromiumBrowserRoots();
  }
  ~OrganizationFileStorage() override { Revoke(); }
  bool IsCurrentOwner(std::string_view profile_id,
                      std::string_view generation) const override {
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    if (aux::features::IsNativeFeatureIoAdmissionClosed() || !profile_ || profile_id_.empty() || lifetime_->revoked.load() || profile_id != profile_id_ ||
        generation != generation_ || !profile_->IsRegularProfile() ||
        profile_->IsOffTheRecord() || generation_.empty() ||
        aux::GetProfileId(profile_) != profile_id_ ||
        aux::GetProfileCookieBindingEpoch(profile_) != generation_ ||
        aux::IsProfileCookieRestorePending(profile_) ||
        !lifetime_->roots || !lifetime_->roots->Revalidate())
      return false;
    const auto observation = aux::peer::InspectNativeBrowserShutdown();
    if (observation.wrong_process || observation.admission_closed ||
        observation.sequence_uncertain || !observation.admitted_generation)
      return false;
    // Bound to the first admission it sees, read when first asked rather than
    // at construction: storage made before admission waits for it (NC-05).
    if (!browser_generation_) browser_generation_ = observation.admitted_generation;
    return observation.admitted_generation == browser_generation_;
  }
  bool pending() const { return lifetime_->pending.load() != 0; }
  const std::shared_ptr<NativeWriteLifetime>& lifetime() const {
    return lifetime_;
  }
  void Revoke() {
    lifetime_->revoked.store(true);
    profile_ = nullptr;
  }
  void Load(Loaded callback) {
    if (!IsCurrentOwner(profile_id_, generation_)) {
      std::move(callback).Run(std::nullopt, false,
                             "Organization storage admission unavailable", true, false, false);
      return;
    }
    auto ticket = aux::features::BeginNativeFeatureIo(path_.DirName(), aux::features::NativeFeatureIoKind::kOrganization);
    if (!ticket) { std::move(callback).Run(std::nullopt, false, "Organization I/O admission closed", true, false, false); return; }
    lifetime_->pending.fetch_add(1);
    auto completion = std::make_shared<Loaded>(std::move(callback));
    const bool posted = runner_->PostTaskAndReplyWithResult(
        FROM_HERE,
        base::BindOnce(
            [](base::FilePath path, std::shared_ptr<NativeWriteLifetime> lifetime,
               std::shared_ptr<aux::features::NativeFeatureIoTicket> ticket) {
              auto result = ReadSnapshot(path, lifetime, ticket);
              ticket->Settle(result.error.empty() ? aux::features::NativeFeatureIoOutcome::kCompleted
                                                 : aux::features::NativeFeatureIoOutcome::kRefused);
              lifetime->pending.fetch_sub(1);
              return result;
            }, path_, lifetime_, ticket),
        base::BindOnce(
            [](std::shared_ptr<Loaded> done, ReadResult result) {
              std::move(*done).Run(std::move(result.value), result.missing,
                                   std::move(result.error), result.admission,
                                   result.undecodable, result.started_again);
            }, completion));
    if (!posted) {
      ticket->Settle(aux::features::NativeFeatureIoOutcome::kRefused);
      lifetime_->pending.fetch_sub(1);
      std::move(*completion).Run(std::nullopt, false,
                                 "Organization read could not be queued", true, false, false);
    }
  }
  // Renames the file aside under the same custody a read or write has. The
  // bytes are kept; nothing is deleted.
  void MoveAside(SetAside callback) {
    if (!IsCurrentOwner(profile_id_, generation_)) { std::move(callback).Run(false, true); return; }
    auto ticket = aux::features::BeginNativeFeatureIo(path_.DirName(), aux::features::NativeFeatureIoKind::kOrganization);
    if (!ticket) { std::move(callback).Run(false, true); return; }
    lifetime_->pending.fetch_add(1);
    auto completion = std::make_shared<SetAside>(std::move(callback));
    const bool posted = runner_->PostTaskAndReplyWithResult(
        FROM_HERE,
        base::BindOnce(
            [](base::FilePath path, std::shared_ptr<NativeWriteLifetime> lifetime,
               std::shared_ptr<aux::features::NativeFeatureIoTicket> ticket) -> std::pair<bool, bool> {
              std::pair<bool, bool> result{false, false};
              if (ticket->IsCancelled() || lifetime->revoked.load() || !lifetime->roots ||
                  !lifetime->roots->Revalidate() || !PathUnderActualRoots(path, *lifetime)) {
                result.second = true;
              } else if (!base::IsLink(path)) {
                lifetime->written.reset();
                const auto aside = SetAsideUndecodableOrganizationFile(path, base::Time::Now());
                result.first = !aside.empty();
                if (result.first)
                  LOG(ERROR) << "Aux organization file could not be decoded; kept as " << aside.BaseName();
              }
              ticket->Settle(result.first ? aux::features::NativeFeatureIoOutcome::kCompleted
                                          : aux::features::NativeFeatureIoOutcome::kRefused);
              lifetime->pending.fetch_sub(1);
              return result;
            }, path_, lifetime_, ticket),
        base::BindOnce(
            [](std::shared_ptr<SetAside> done, std::pair<bool, bool> result) {
              std::move(*done).Run(result.first, result.second);
            }, completion));
    if (!posted) {
      ticket->Settle(aux::features::NativeFeatureIoOutcome::kRefused);
      lifetime_->pending.fetch_sub(1);
      std::move(*completion).Run(false, true);
    }
  }
  void Commit(std::unique_ptr<Snapshot> snapshot, std::string profile_id,
              std::string owner_generation, uint64_t expected_revision,
              uint64_t new_revision,
              base::OnceCallback<void(WriteReceipt)> done) override {
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    WriteReceipt receipt{WriteOutcome::kRefused, profile_id, owner_generation,
                         new_revision};
    // The snapshot comes from the model, which validated it; it is encoded
    // and serialized on the storage sequence, not here.
    if (pending() || !IsCurrentOwner(profile_id, owner_generation) ||
        !snapshot || snapshot->profile_id != profile_id ||
        snapshot->revision != new_revision) {
      LOG(WARNING) << "Aux organization commit refused before I/O"
                   << " (pending=" << pending()
                   << ", current_owner=" << IsCurrentOwner(profile_id, owner_generation)
                   << ", has_snapshot=" << static_cast<bool>(snapshot) << ")";
      std::move(done).Run(std::move(receipt));
      return;
    }
    auto ticket = aux::features::BeginNativeFeatureIo(path_.DirName(), aux::features::NativeFeatureIoKind::kOrganization);
    if (!ticket) {
      LOG(WARNING) << "Aux organization commit refused: kOrganization I/O ticket unavailable"
                   << " (admission_closed=" << aux::features::IsNativeFeatureIoAdmissionClosed() << ")";
      std::move(done).Run(std::move(receipt));
      return;
    }
    lifetime_->pending.fetch_add(1);
    auto completion = std::make_shared<base::OnceCallback<void(WriteReceipt)>>(std::move(done));
    const bool posted = runner_->PostTaskAndReplyWithResult(
        FROM_HERE,
        base::BindOnce(
            [](base::FilePath path, std::shared_ptr<NativeWriteLifetime> lifetime,
               WriteReceipt receipt, uint64_t expected_revision,
               std::unique_ptr<Snapshot> snapshot,
               std::shared_ptr<aux::features::NativeFeatureIoTicket> ticket) {
              const auto outcome = WriteSnapshot(
                  path, lifetime, receipt.profile_id, expected_revision,
                  *snapshot, ticket);
              ticket->Settle(outcome == WriteOutcome::kCommitted ? aux::features::NativeFeatureIoOutcome::kCompleted
                  : outcome == WriteOutcome::kRefused ? aux::features::NativeFeatureIoOutcome::kRefused
                                                     : aux::features::NativeFeatureIoOutcome::kUncertain);
              lifetime->pending.fetch_sub(1);
              receipt.outcome = outcome;
              if (outcome == WriteOutcome::kCommitted) {
                receipt.committed = std::move(snapshot);
              }
              return receipt;
            }, path_, lifetime_,
            WriteReceipt{WriteOutcome::kRefused, std::move(profile_id),
                         std::move(owner_generation), new_revision},
            expected_revision, std::move(snapshot), ticket),
        base::BindOnce(
            [](std::shared_ptr<base::OnceCallback<void(WriteReceipt)>> reply,
               WriteReceipt receipt) {
              std::move(*reply).Run(std::move(receipt));
            }, completion));
    if (!posted) {
      ticket->Settle(aux::features::NativeFeatureIoOutcome::kRefused);
      lifetime_->pending.fetch_sub(1);
      std::move(*completion).Run(std::move(receipt));
    }
  }
 private:
  raw_ptr<Profile> profile_;
  const std::string profile_id_;
  const std::string generation_;
  const base::FilePath path_;
  const std::shared_ptr<NativeWriteLifetime> lifetime_;
  const scoped_refptr<base::SequencedTaskRunner> runner_;
  mutable uint64_t browser_generation_ = 0;
};

namespace {

// Read-only startup root containment check that avoids base::ScopedBlockingCall
// assertions on the UI thread while enforcing the same admitted-root invariant
// as PathUnderActualRoots().
bool PathUnderAdmittedRootsNonBlocking(const base::FilePath& path) {
  auto roots = aux::peer::CaptureActualChromiumBrowserRoots();
  if (!roots || !roots->Revalidate()) {
    return false;
  }
  const int root = roots->DuplicateRevalidatedRoot(1);
  if (root < 0) {
    return false;
  }
  std::array<char, PATH_MAX> root_name{};
  const bool named = fcntl(root, F_GETPATH, root_name.data()) == 0;
  close(root);
  if (!named || root_name.back() != 0 || root_name.front() != '/') {
    return false;
  }
  std::array<char, PATH_MAX> resolved_dir{};
  if (!realpath(path.DirName().value().c_str(), resolved_dir.data()) ||
      resolved_dir.back() != 0 || resolved_dir.front() != '/') {
    return false;
  }
  const base::FilePath actual_root(root_name.data());
  const base::FilePath canonical_dir(resolved_dir.data());
  return actual_root.IsParent(canonical_dir) &&
         canonical_dir == path.DirName() && roots->Revalidate();
}

}  // namespace

OrganizationProfileService::OrganizationProfileService(Profile* profile)
    : profile_(profile), profile_id_(aux::GetProfileId(profile)),
      generation_(aux::GetProfileCookieBindingEpoch(profile)),
      first_frame_runner_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::BEST_EFFORT,
           base::TaskShutdownBehavior::BLOCK_SHUTDOWN})),
      first_frame_revoked_(std::make_shared<std::atomic<bool>>(false)) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (profile_ && profile_->IsRegularProfile() && !profile_->IsOffTheRecord() &&
      !profile_id_.empty() && !generation_.empty() &&
      !aux::IsProfileCookieRestorePending(profile_)) {
    const base::FilePath path = FirstFrameSnapshotPath(profile_->GetPath());
    if (PathUnderAdmittedRootsNonBlocking(path)) {
      preview_snapshot_ =
          LoadFirstFrameSnapshot(path, profile_id_, generation_);
      if (preview_snapshot_) {
        first_frame_geometry_ = preview_snapshot_->geometry;
        last_saved_first_frame_revision_ = preview_snapshot_->snapshot.revision;
      }
    }
  }
  RestorePendingClear();
  StartLoad();
}
OrganizationProfileService::~OrganizationProfileService() = default;
OrganizationService* OrganizationProfileService::model() const {
  return shutdown_ ? nullptr : model_.get();
}
const Snapshot* OrganizationProfileService::preview_snapshot() const {
  return (!shutdown_ && !model_ && preview_snapshot_)
             ? &preview_snapshot_->snapshot
             : nullptr;
}
const FirstFrameGeometry* OrganizationProfileService::preview_geometry() const {
  return (!shutdown_ && !model_ && preview_snapshot_)
             ? &preview_snapshot_->geometry
             : nullptr;
}
void OrganizationProfileService::RecordFirstFrameGeometry(
    const FirstFrameGeometry& geometry) {
  if (shutdown_ || !profile_ || !profile_->IsRegularProfile() ||
      profile_->IsOffTheRecord()) {
    return;
  }
  if (first_frame_geometry_ == geometry) {
    return;
  }
  first_frame_geometry_ = geometry;
  first_frame_dirty_ = true;
  if (model_) {
    ScheduleFirstFrameSave();
  }
}
void OrganizationProfileService::ScheduleFirstFrameSave() {
  if (shutdown_ || !profile_ || !profile_->IsRegularProfile() ||
      profile_->IsOffTheRecord() || !model_) {
    return;
  }
  first_frame_dirty_ = true;
  first_frame_save_timer_.Start(
      FROM_HERE, base::Seconds(2),
      base::BindOnce(&OrganizationProfileService::FlushFirstFrameSave,
                     weak_.GetWeakPtr()));
}
void OrganizationProfileService::FlushFirstFrameSave() {
  first_frame_save_timer_.Stop();
  if (!first_frame_dirty_ || !profile_ || !profile_->IsRegularProfile() ||
      profile_->IsOffTheRecord() || !model_ || !active_storage_ ||
      !active_storage_->IsCurrentOwner(profile_id_, generation_)) {
    return;
  }
  const base::FilePath path = FirstFrameSnapshotPath(profile_->GetPath());
  auto ticket = aux::features::BeginNativeFeatureIo(
      path.DirName(), aux::features::NativeFeatureIoKind::kFirstFrameSnapshot);
  if (!ticket) {
    // Another first-frame snapshot write is still running on this profile; keep
    // the dirty flag and retry once it settles unless shutting down or closed.
    if (!shutdown_ && !aux::features::IsNativeFeatureIoAdmissionClosed()) {
      ScheduleFirstFrameSave();
    }
    return;
  }
  first_frame_dirty_ = false;
  last_saved_first_frame_revision_ = model_->snapshot().revision;
  Snapshot copy = model_->snapshot();
  std::string gen = generation_;
  FirstFrameGeometry geom = first_frame_geometry_;
  auto revoked = first_frame_revoked_;
  auto admitted_roots = active_storage_->lifetime()->roots;
  if (!revoked || !admitted_roots) {
    ticket->Settle(aux::features::NativeFeatureIoOutcome::kRefused);
    return;
  }
  const bool posted = first_frame_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](base::FilePath target, Snapshot snap, std::string generation,
             FirstFrameGeometry g,
             std::shared_ptr<std::atomic<bool>> first_frame_revoked,
             std::shared_ptr<const aux::peer::BrowserPrivateRoots> roots,
             std::shared_ptr<aux::features::NativeFeatureIoTicket> io_ticket) {
            bool saved = false;
            NativeWriteLifetime check;
            check.roots = std::move(roots);
            if (!io_ticket->IsCancelled() && !first_frame_revoked->load() &&
                check.roots && check.roots->Revalidate() &&
                PathUnderActualRoots(target, check)) {
              saved = SaveFirstFrameSnapshot(target, snap, generation, g);
            }
            io_ticket->Settle(
                saved ? aux::features::NativeFeatureIoOutcome::kCompleted
                      : aux::features::NativeFeatureIoOutcome::kRefused);
          },
          path, std::move(copy), std::move(gen), std::move(geom),
          std::move(revoked), std::move(admitted_roots), ticket));
  if (!posted) {
    ticket->Settle(aux::features::NativeFeatureIoOutcome::kRefused);
  }
}
void OrganizationProfileService::ClearPersistedFirstFrameSnapshot() {
  if (first_frame_revoked_) {
    first_frame_revoked_->store(true);
  }
  first_frame_revoked_ = std::make_shared<std::atomic<bool>>(false);
  preview_snapshot_.reset();
  first_frame_save_timer_.Stop();
  first_frame_dirty_ = false;
  last_saved_first_frame_revision_ = 0;
  if (!profile_ || !profile_->IsRegularProfile() || profile_->IsOffTheRecord() ||
      !first_frame_runner_ || aux::features::IsNativeFeatureIoAdmissionClosed()) {
    return;
  }
  const base::FilePath path = FirstFrameSnapshotPath(profile_->GetPath());
  auto roots = aux::peer::CaptureActualChromiumBrowserRoots();
  if (!roots) {
    return;
  }
  // Track the removal under kFirstFrameSnapshot when idle. If a prior snapshot
  // save is already queued on `first_frame_runner_`, `first_frame_revoked_`
  // cancels its write and this removal still runs right after it on the same
  // sequence so a stale preview file is never left behind.
  auto ticket = aux::features::BeginNativeFeatureIo(
      path.DirName(), aux::features::NativeFeatureIoKind::kFirstFrameSnapshot);
  const bool posted = first_frame_runner_->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](base::FilePath target,
             std::shared_ptr<const aux::peer::BrowserPrivateRoots> admitted,
             std::shared_ptr<aux::features::NativeFeatureIoTicket> io_ticket) {
            bool removed = false;
            NativeWriteLifetime check;
            check.roots = std::move(admitted);
            const bool cancelled =
                io_ticket ? io_ticket->IsCancelled()
                          : aux::features::IsNativeFeatureIoAdmissionClosed();
            if (!cancelled && check.roots && check.roots->Revalidate() &&
                PathUnderActualRoots(target, check)) {
              RemoveFirstFrameSnapshot(target);
              removed = true;
            }
            if (io_ticket) {
              io_ticket->Settle(
                  removed ? aux::features::NativeFeatureIoOutcome::kCompleted
                          : aux::features::NativeFeatureIoOutcome::kRefused);
            }
          },
          path, std::move(roots), ticket));
  if (!posted && ticket) {
    ticket->Settle(aux::features::NativeFeatureIoOutcome::kRefused);
  }
}
base::CallbackListSubscription OrganizationProfileService::ObserveReady(
    base::RepeatingClosure callback) {
  return ready_.Add(std::move(callback));
}
bool OrganizationProfileService::HasPendingWrite() const {
  return (loading() && initial_storage_) ||
         (initial_storage_ && initial_storage_->pending()) ||
         (model_ && model_->pending()) ||
         (bookmark_folder_moves_ && bookmark_folder_moves_->flushing());
}
void OrganizationProfileService::StartLoad() {
  initial_storage_ = std::make_unique<OrganizationFileStorage>(
      profile_, profile_id_, generation_);
  initial_storage_->Load(base::BindOnce(&OrganizationProfileService::Loaded,
                                       weak_.GetWeakPtr()));
}
void OrganizationProfileService::Loaded(std::optional<base::DictValue> value,
                                       bool missing, std::string read_error,
                                       bool admission, bool undecodable,
                                       bool started_again) {
  if (shutdown_)
    return;
  if (admission || !initial_storage_->IsCurrentOwner(profile_id_, generation_)) {
    AwaitAdmission();
    return;
  }
  if (!read_error.empty()) {
    if (undecodable) SetAsideUndecodable(std::move(read_error));
    else Fail(std::move(read_error));
    return;
  }
  if (value) {
    auto decoded = DecodeSnapshot(*value, profile_id_);
    if (!decoded.snapshot) {
      // A newer build's file, or another profile's, is sound and stays where
      // it is: pins and Spaces wait for the build or binding it belongs to. A
      // damaged one would wait for ever; it is set aside, bytes kept, and
      // this profile starts as if it had none.
      if (decoded.not_damaged) Fail(std::move(decoded.error));
      else SetAsideUndecodable(std::move(decoded.error));
      return;
    }
    // Closed tabs past the Undo window go now; the next write persists it.
    const int64_t now = base::Time::Now().InMillisecondsSinceUnixEpoch();
    if (now > 0) PruneArchived(*decoded.snapshot, static_cast<uint64_t>(now));
    Ready(std::move(*decoded.snapshot));
    return;
  }
  if (!missing) {
    Fail("Organization storage outcome unavailable");
    return;
  }
  // A profile whose file was just set aside had records of its own, so the
  // pins from before there was a file are long superseded: it starts empty,
  // marked, and sync gives back what the account holds.
  const base::ListValue no_legacy_pins;
  auto migrated = ImportLegacyPins(
      profile_id_,
      started_again ? no_legacy_pins : profile_->GetPrefs()->GetList(aux::kPinnedTabEntriesPref),
      base::BindRepeating([] { return base::Uuid::GenerateRandomV4().AsLowercaseString(); }));
  if (!migrated.snapshot) {
    Fail(std::move(migrated.error));
    return;
  }
  auto snapshot = std::make_unique<Snapshot>(std::move(*migrated.snapshot));
  if (started_again)
    snapshot->reset_id = base::Uuid::GenerateRandomV4().AsLowercaseString();
  // Read the existing presentation bit once; never write a second copy.
  constexpr char kLegacyBookmarksExpanded[] = "aux.vertical_tabs.bookmarks_section_expanded";
  if (profile_->GetPrefs()->FindPreference(kLegacyBookmarksExpanded))
    snapshot->bookmarks_collapsed =
        !profile_->GetPrefs()->GetBoolean(kLegacyBookmarksExpanded);
  initial_revision_ = snapshot->revision;
  initial_storage_->Commit(std::move(snapshot), profile_id_, generation_, 0,
                           *initial_revision_,
                           base::BindOnce(&OrganizationProfileService::Migrated,
                                          weak_.GetWeakPtr()));
}
void OrganizationProfileService::SetAsideUndecodable(std::string reason) {
  LOG(ERROR) << "Aux organization file refused: " << reason;
  initial_storage_->MoveAside(base::BindOnce(
      [](base::WeakPtr<OrganizationProfileService> self, std::string reason,
         bool moved, bool admission) {
        if (!self || self->shutdown_ || !self->initial_storage_) return;
        if (admission) return self->AwaitAdmission();
        if (!moved) return self->Fail(std::move(reason));
        self->Loaded(std::nullopt, /*missing=*/true, std::string(), false, false,
                     /*started_again=*/true);
      }, weak_.GetWeakPtr(), std::move(reason)));
}
void OrganizationProfileService::Migrated(WriteReceipt receipt) {
  if (shutdown_)
    return;
  const bool owner = initial_storage_->IsCurrentOwner(profile_id_, generation_);
  const auto expected = std::exchange(initial_revision_, std::nullopt);
  if (!expected || receipt.outcome != WriteOutcome::kCommitted ||
      receipt.profile_id != profile_id_ ||
      receipt.owner_generation != generation_ || receipt.revision != *expected ||
      !receipt.committed || receipt.committed->profile_id != profile_id_ ||
      receipt.committed->revision != *expected || !owner) {
    // Refused before writing because admission moved: nothing landed, retry.
    if (receipt.outcome == WriteOutcome::kRefused && !owner) {
      AwaitAdmission();
      return;
    }
    Fail("Organization migration was not committed; original pins retained");
    return;
  }
  Ready(std::move(*receipt.committed));
}
void OrganizationProfileService::Ready(Snapshot snapshot) {
  const bool cache_outdated =
      !preview_snapshot_ ||
      last_saved_first_frame_revision_ != snapshot.revision;
  preview_snapshot_.reset();
  active_storage_ = initial_storage_.get();
  model_ = std::make_unique<OrganizationService>(
      std::move(snapshot), generation_, std::move(initial_storage_));
  model_settled_subscription_ = model_->ObserveSettled(base::BindRepeating(
      &OrganizationProfileService::ModelSettled, weak_.GetWeakPtr()));
  // This group's Spaces in the browser-wide list, kept current.
  if (!profile_->IsOffTheRecord()) {
    SyncSpaceDirectory(profile_->GetPath(), model_->snapshot(), Origin::kRemote);
    model_changes_ = model_->Observe(base::BindRepeating(
        [](base::WeakPtr<OrganizationProfileService> self, const Delta& delta) {
          if (self && self->model_) SyncSpaceDirectory(self->profile_->GetPath(), self->model_->snapshot(), delta.origin);
        }, weak_.GetWeakPtr()));
  }
  persistence_.Transition(PersistenceMachine::Event::kLoaded);
  if (model_->snapshot().bookmark_folder_move)
    AttachBookmarkFolderMoves();
  admission_retry_delay_ = base::TimeDelta();
  auto self = weak_.GetWeakPtr();
  ready_.Notify();
  if (self) self->settled_.Notify();
  if (self) self->RunPendingClear();
  if (self && (cache_outdated || self->first_frame_dirty_)) {
    self->ScheduleFirstFrameSave();
  }
}
void OrganizationProfileService::AttachBookmarkFolderMoves() {
  if (bookmark_folder_moves_ || !model_ || !profile_)
    return;
  auto* bookmarks = BookmarkModelFactory::GetForBrowserContext(profile_);
  if (bookmarks) {
    bookmark_folder_moves_ = std::make_unique<BookmarkFolderMoves>(
        *profile_, *model_, *bookmarks, generation_);
  }
}

void OrganizationProfileService::MoveTabFolderToBookmarks(
    Context context,
    std::string source_folder_id,
    std::string destination_folder_id,
    size_t destination_index,
    OrganizationService::Reply reply) {
  AttachBookmarkFolderMoves();
  if (!bookmark_folder_moves_) {
    std::move(reply).Run({Error::kOwnerLost});
    return;
  }
  bookmark_folder_moves_->Move(
      std::move(context), std::move(source_folder_id),
      std::move(destination_folder_id), destination_index, std::move(reply));
}

void OrganizationProfileService::MoveBookmarkFolderToTabs(
    Context context,
    std::string source_bookmark_uuid,
    std::string destination_space_id,
    std::string destination_parent_id,
    size_t destination_index,
    OrganizationService::Reply reply,
    std::string preferred_root_id) {
  AttachBookmarkFolderMoves();
  if (!bookmark_folder_moves_) {
    std::move(reply).Run({Error::kOwnerLost});
    return;
  }
  bookmark_folder_moves_->MoveFromBookmarks(
      std::move(context), std::move(source_bookmark_uuid),
      std::move(destination_space_id), std::move(destination_parent_id),
      destination_index, std::move(reply), std::move(preferred_root_id));
}

void OrganizationProfileService::RestorePendingClear() {
  const auto& stored = profile_->GetPrefs()->GetDict(kPendingArchiveClearPref);
  const auto begin = TimeFromPref(stored, "begin");
  const auto end = TimeFromPref(stored, "end");
  if (begin && end && *begin <= *end) pending_clear_ = std::make_pair(*begin, *end);
}
void OrganizationProfileService::SavePendingClear() {
  if (!profile_) return;
  if (!pending_clear_) {
    profile_->GetPrefs()->ClearPref(kPendingArchiveClearPref);
    return;
  }
  profile_->GetPrefs()->SetDict(kPendingArchiveClearPref,
      base::DictValue()
          .Set("begin", TimeForPref(pending_clear_->first))
          .Set("end", TimeForPref(pending_clear_->second)));
}
void OrganizationProfileService::ClearArchived(base::Time begin, base::Time end) {
  if (shutdown_) return;
  pending_clear_ = pending_clear_
      ? std::make_pair(std::min(pending_clear_->first, begin), std::max(pending_clear_->second, end))
      : std::make_pair(begin, end);
  SavePendingClear();
  RunPendingClear();
}
void OrganizationProfileService::RunPendingClear() {
  if (!pending_clear_ || shutdown_ || !model_ || model_->blocked() ||
      model_->pending() || model_->snapshot().bookmark_folder_move) {
    return;
  }
  const auto [begin, end] = *std::exchange(pending_clear_, std::nullopt);
  Context context{profile_id_, generation_, model_->snapshot().revision,
                  base::Uuid::GenerateRandomV4().AsLowercaseString()};
  model_->ClearArchived(std::move(context), begin, end, base::BindOnce(
      [](base::WeakPtr<OrganizationProfileService> self, base::Time begin, base::Time end,
         CommitResult result) {
        if (!self) return;
        // Another write got in first, or the write's outcome is unknown: the
        // clear runs again once the model settles or is reconciled.
        const bool again = result.error == Error::kBusy ||
            result.error == Error::kStaleRevision || result.error == Error::kOwnerLost ||
            result.error == Error::kStorageFailed || result.error == Error::kStorageRefused ||
            result.error == Error::kStorageUncertain;
        if (again) {
          self->pending_clear_ = self->pending_clear_
              ? std::make_pair(std::min(self->pending_clear_->first, begin),
                               std::max(self->pending_clear_->second, end))
              : std::make_pair(begin, end);
        }
        self->SavePendingClear();
      }, weak_.GetWeakPtr(), begin, end));
}
base::CallbackListSubscription OrganizationProfileService::ObserveSettled(
    base::RepeatingClosure callback) {
  return settled_.Add(std::move(callback));
}
void OrganizationProfileService::ModelSettled() {
  auto self = weak_.GetWeakPtr();
  settled_.Notify();
  if (!self) return;
  // A write whose outcome is unknown blocks the model until the file is read
  // again; nothing else would ever lift it (NC-04).
  if (!shutdown_ && model_ && model_->blocked() &&
      persistence_.phase() == PersistenceMachine::Phase::kReady)
    persistence_.Transition(PersistenceMachine::Event::kWriteUncertain);
  RunPendingClear();
  if (!shutdown_ && model_ &&
      model_->snapshot().revision != last_saved_first_frame_revision_) {
    ScheduleFirstFrameSave();
  }
  // Account metadata may rotate the native epoch while a disk reply is queued.
  // Wait for actual settlement before reloading the same profile's records.
  // Posted: this runs inside the model's own commit callback.
  if (!shutdown_ && !HasPendingWrite() &&
      (persistence_.phase() == PersistenceMachine::Phase::kBlocked || RefusedByTheFile() ||
       aux::GetProfileCookieBindingEpoch(profile_) != generation_))
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
            [](base::WeakPtr<OrganizationProfileService> self) {
              if (self) self->EnsureCurrentBinding();
            }, weak_.GetWeakPtr()));
}
bool OrganizationProfileService::RefusedByTheFile() const {
  // Storage refuses before writing when the file on disk is not the revision
  // this model holds: deleted, replaced or rewritten under a running Aux.
  // Nothing marks that model blocked, so every later write was refused too.
  return persistence_.phase() == PersistenceMachine::Phase::kReady && model_ &&
         model_->consecutive_storage_refusals() >= kRefusedWritesBeforeReload;
}
bool OrganizationProfileService::EnsureCurrentBinding() {
  if (shutdown_ || !profile_) return false;
  const auto current = aux::GetProfileCookieBindingEpoch(profile_);
  if (current.empty() || aux::GetProfileId(profile_) != profile_id_) return false;
  const bool blocked = persistence_.phase() == PersistenceMachine::Phase::kBlocked ||
                       RefusedByTheFile();
  if (current == generation_ && !blocked) return true;
  if (HasPendingWrite()) return false;
  Reload(current);
  return true;
}
void OrganizationProfileService::Reload(std::string generation) {
  ClearPersistedFirstFrameSnapshot();
  model_settled_subscription_ = {};
  model_changes_ = {};
  bookmark_folder_moves_.reset();
  if (active_storage_) active_storage_->Revoke();
  active_storage_ = nullptr;
  if (model_) model_->Shutdown();
  model_.reset();
  initial_storage_.reset();
  initial_revision_.reset();
  admission_retry_.Stop();
  generation_ = std::move(generation);
  error_.clear();
  persistence_.Transition(PersistenceMachine::Event::kReconcile);
  StartLoad();
}
void OrganizationProfileService::AwaitAdmission() {
  initial_storage_.reset();
  initial_revision_.reset();
  persistence_.Transition(PersistenceMachine::Event::kAdmissionRefused);
  // Cookie restore or the first native admission is still settling. Try again
  // shortly, backing off; a moved binding reloads at once instead (NC-05).
  admission_retry_delay_ = admission_retry_delay_.is_zero()
      ? kFirstAdmissionRetry : std::min(admission_retry_delay_ * 2, kMaxAdmissionRetry);
  admission_retry_.Start(FROM_HERE, admission_retry_delay_, base::BindOnce(
      [](base::WeakPtr<OrganizationProfileService> self) {
        if (!self || self->shutdown_ || !self->profile_ ||
            self->persistence_.phase() != PersistenceMachine::Phase::kAwaitingAdmission)
          return;
        const auto current = aux::GetProfileCookieBindingEpoch(self->profile_);
        self->Reload(current.empty() ? self->generation_ : current);
      }, weak_.GetWeakPtr()));
}
void OrganizationProfileService::Fail(std::string error) {
  ClearPersistedFirstFrameSnapshot();
  error_ = std::move(error);
  initial_storage_.reset();
  persistence_.Transition(PersistenceMachine::Event::kLoadFailed);
  ready_.Notify();
}
void OrganizationProfileService::Shutdown() {
  if (!shutdown_) {
    FlushFirstFrameSave();
    persistence_.Transition(PersistenceMachine::Event::kShutdown);
  }
  preview_snapshot_.reset();
  first_frame_save_timer_.Stop();
  shutdown_ = true;
  admission_retry_.Stop();
  weak_.InvalidateWeakPtrs();
  model_settled_subscription_ = {};
  bookmark_folder_moves_.reset();
  if (initial_storage_)
    initial_storage_->Revoke();
  if (active_storage_)
    active_storage_->Revoke();
  if (model_)
    model_->Shutdown();
  profile_ = nullptr;
}
void OrganizationProfileService::InstallModelForTesting(
    std::unique_ptr<OrganizationService> service) {
  admission_retry_.Stop();
  preview_snapshot_.reset();
  active_storage_ = nullptr;
  model_ = std::move(service);
  persistence_.Transition(PersistenceMachine::Event::kLoaded);
  ready_.Notify();
}
OrganizationProfileServiceFactory* OrganizationProfileServiceFactory::GetInstance() {
  static base::NoDestructor<OrganizationProfileServiceFactory> instance;
  return instance.get();
}
OrganizationProfileService* OrganizationProfileServiceFactory::GetForProfile(Profile* profile) {
  // Creation may precede the admitted fresh-identity hook. Do not cache an
  // owner for an empty ID; a later real lookup can create it after setup.
  if (!profile || !profile->IsRegularProfile() || profile->IsOffTheRecord() ||
      aux::GetProfileId(profile).empty())
    return nullptr;
  auto* service = static_cast<OrganizationProfileService*>(
      GetInstance()->GetServiceForBrowserContext(profile, true));
  if (service) service->EnsureCurrentBinding();
  return service;
}
OrganizationProfileService* OrganizationProfileServiceFactory::GetForProfileIfExists(Profile* profile) {
  if (!profile || !profile->IsRegularProfile() || profile->IsOffTheRecord())
    return nullptr;
  return static_cast<OrganizationProfileService*>(
      GetInstance()->GetServiceForBrowserContext(profile, false));
}
OrganizationProfileServiceFactory::OrganizationProfileServiceFactory()
    : ProfileKeyedServiceFactory("AuxOrganization",
          ProfileSelections::Builder().WithRegular(ProfileSelection::kOriginalOnly).Build()) {
  DependsOn(BookmarkModelFactory::GetInstance());
}
OrganizationProfileServiceFactory::~OrganizationProfileServiceFactory() = default;
std::unique_ptr<KeyedService>
OrganizationProfileServiceFactory::BuildServiceInstanceForBrowserContext(
    content::BrowserContext* context) const {
  return std::make_unique<OrganizationProfileService>(Profile::FromBrowserContext(context));
}
bool IsProfileOrganizationWritePending(Profile* profile) {
  auto* service = OrganizationProfileServiceFactory::GetForProfileIfExists(profile);
  return (profile && aux::features::IsNativeFeatureIoPendingForProfilePath(profile->GetPath())) ||
         (service && service->HasPendingWrite());
}
}  // namespace aux::organization
