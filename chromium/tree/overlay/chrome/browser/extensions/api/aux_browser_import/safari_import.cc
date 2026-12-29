// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/safari_import.h"

#include <array>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/apple/foundation_util.h"
#include "base/files/file.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/task_traits.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/autofill/personal_data_manager_factory.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/global_features.h"
#include "chrome/browser/history/history_service_factory.h"
#include "chrome/browser/importer/external_process_importer_host.h"
#include "chrome/browser/importer/importer_progress_observer.h"
#include "chrome/browser/importer/profile_writer.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/reading_list/reading_list_model_factory.h"
#include "chrome/browser/sync/sync_service_factory.h"
#include "components/application_locale_storage/application_locale_storage.h"
#include "components/autofill/core/browser/data_manager/personal_data_manager.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/history/core/browser/history_service.h"
#include "components/keyed_service/core/service_access_type.h"
#include "components/prefs/pref_service.h"
#include "components/reading_list/core/reading_list_model.h"
#include "components/sync/service/sync_service.h"
#include "components/user_data_importer/common/importer_data_types.h"
#include "components/user_data_importer/common/importer_type.h"
#include "components/user_data_importer/content/content_bookmark_parser_utils.h"
#include "components/user_data_importer/utility/safari_data_import_client.h"
#include "components/user_data_importer/utility/safari_data_importer.h"

namespace aux_import {
namespace {

constexpr char kSafariImporterUnavailable[] = "Safari importer unavailable";
constexpr char kSafariImportFailed[] = "Safari import failed";
constexpr char kSafariStagingFailed[] = "Failed to stage Safari archive";

// The archive the page sent, written to a private folder the importer reads.
struct StagedArchive {
  base::ScopedTempDir dir;
  base::FilePath path;
};

void WriteStagedArchive(StagedArchive* staged, std::string bytes) {
  if (!staged->dir.CreateUniqueTempDir()) {
    return;
  }
  const base::FilePath file =
      staged->dir.GetPath().AppendASCII("safari-export.zip");
  if (base::WriteFile(file, bytes)) {
    staged->path = file;
  }
}

// Runs on a blocking sequence so the folder is removed off the UI thread.
void DeleteStagedArchive(std::unique_ptr<StagedArchive> staged) {}

template <typename Import>
void StagedArchiveWritten(base::WeakPtr<Import> import,
                          std::unique_ptr<StagedArchive> staged) {
  if (!import) {
    base::ThreadPool::PostTask(
        FROM_HERE, {base::MayBlock()},
        base::BindOnce(&DeleteStagedArchive, std::move(staged)));
    return;
  }
  (*import).ArchiveStaged(std::move(staged));
}

}  // namespace

class SafariImport::Impl final
    : public user_data_importer::SafariDataImportClient {
 public:
  static constexpr size_t kKinds = 2;

  Impl(Profile* profile,
       bool import_bookmarks,
       bool import_history,
       Update update)
      : profile_(profile->GetWeakPtr()),
        expected_{import_bookmarks, import_history},
        update_(std::move(update)) {}

  ~Impl() override {
    running_ = false;
    ClearOwners();
  }

  void Start(std::string archive) {
    if (started_) {
      return;
    }
    started_ = true;
    running_ = true;
    progress_ = 0.02;
    auto weak = weak_.GetWeakPtr();
    Publish("running", std::string());
    if (!weak || !running_) {
      return;
    }

    auto staged = std::make_unique<StagedArchive>();
    StagedArchive* raw = staged.get();
    base::ThreadPool::PostTaskAndReply(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(&WriteStagedArchive, base::Unretained(raw),
                       std::move(archive)),
        base::BindOnce(&StagedArchiveWritten<Impl>, weak_.GetWeakPtr(),
                       std::move(staged)));
  }

  void ArchiveStaged(std::unique_ptr<StagedArchive> staged) {
    if (!running_) {
      base::ThreadPool::PostTask(
          FROM_HERE, {base::MayBlock()},
          base::BindOnce(&DeleteStagedArchive, std::move(staged)));
      return;
    }
    staged_ = std::move(staged);
    if (staged_->path.empty()) {
      Finish("failed", kSafariStagingFailed);
      return;
    }
    InitializeImport(staged_->path);
  }

  void StartFilePath(const base::FilePath& archive) {
    if (started_) {
      return;
    }
    started_ = true;
    running_ = true;
    InitializeImport(archive);
  }

  bool commit_started() const { return commit_started_; }

  void Cancel() {
    // Cancelling before the import starts still ends it: a later start is a
    // no-op and the page hears the cancellation once.
    if (!started_) {
      started_ = true;
      running_ = true;
    }
    if (!running_) {
      return;
    }
    if (importer_) {
      importer_->CancelImport();
    }
    Finish("cancelled", std::string());
  }

  // user_data_importer::SafariDataImportClient:
  void OnTotalFailure() override {
    Finish("failed", kSafariImportFailed);
  }

  void OnBookmarksReady(user_data_importer::CountOrError result) override {
    current_data_kind_ = "bookmarks";
    Ready(0);
  }

  void OnHistoryReady(user_data_importer::CountOrError estimated_count) override {
    current_data_kind_ = "history";
    Ready(1);
  }

  void OnPasswordsReady(
      base::expected<password_manager::ImportResults,
                     user_data_importer::ImportPreparationError> results)
      override {}

  void OnPaymentCardsReady(user_data_importer::CountOrError result) override {}

  void OnBookmarksImported(size_t count) override {
    current_data_kind_ = "bookmarks";
    Imported(0);
  }

  void OnHistoryImported(size_t count) override {
    current_data_kind_ = "history";
    Imported(1);
  }

  void OnPasswordsImported(const password_manager::ImportResults&) override {}

  void OnPaymentCardsImported(size_t count) override {}

  base::WeakPtr<user_data_importer::SafariDataImportClient> AsWeakPtr()
      override {
    return weak_.GetWeakPtr();
  }

 private:
  void InitializeImport(const base::FilePath& archive) {
    if (!running_) {
      return;
    }
    // With its profile gone the import waits where it is; the page can still
    // cancel it, which also removes the staged archive.
    Profile* profile = profile_.get();
    if (!profile) {
      return;
    }
    if (!g_browser_process) {
      Finish("failed", kSafariImporterUnavailable);
      return;
    }
    autofill::PersonalDataManager* pdm =
        autofill::PersonalDataManagerFactory::GetForBrowserContext(profile);
    history::HistoryService* history = HistoryServiceFactory::GetForProfile(
        profile, ServiceAccessType::EXPLICIT_ACCESS);
    bookmarks::BookmarkModel* bookmarks =
        BookmarkModelFactory::GetForBrowserContext(profile);
    ReadingListModel* reading_list =
        ReadingListModelFactory::GetForBrowserContext(profile);
    PrefService* prefs = profile->GetPrefs();
    if (!pdm || !history || !bookmarks || !reading_list || !prefs) {
      Finish("failed", kSafariImporterUnavailable);
      return;
    }
    syncer::SyncService* sync_service =
        SyncServiceFactory::GetForProfile(profile);

    importer_ = std::make_unique<user_data_importer::SafariDataImporter>(
        this, /*presenter=*/nullptr, &pdm->payments_data_manager(), history,
        bookmarks, reading_list, sync_service, prefs,
        user_data_importer::MakeBookmarkParser(),
        g_browser_process->GetFeatures()->application_locale_storage()->GetTag(),
        /*include_passwords=*/false, /*include_payment_cards=*/false);

    progress_ = 0.08;
    auto weak = weak_.GetWeakPtr();
    Publish("running", std::string());
    if (!weak || !running_ || !importer_) {
      return;
    }
    importer_->PrepareImport(archive, expected_[0], expected_[1]);
  }

  // Every report reaches the page as progress; only the kinds the user chose
  // decide when the import commits and when it is done.
  void Ready(size_t kind) {
    if (!running_) {
      return;
    }
    ready_[kind] = true;
    auto weak = weak_.GetWeakPtr();
    Publish("running", std::string());
    if (!weak || !running_ || commit_started_) {
      return;
    }
    for (size_t i = 0; i < kKinds; ++i) {
      if (expected_[i] && !ready_[i]) {
        return;
      }
    }
    progress_ = 0.5;
    commit_started_ = true;
    Publish("running", std::string());
    if (!weak || !running_ || !importer_) {
      return;
    }
    importer_->CompleteImport({});
  }

  void Imported(size_t kind) {
    if (!running_) {
      return;
    }
    imported_[kind] = true;
    auto weak = weak_.GetWeakPtr();
    Publish("running", std::string());
    if (!weak || !running_ || !commit_started_) {
      return;
    }
    for (size_t i = 0; i < kKinds; ++i) {
      if (expected_[i] && !imported_[i]) {
        return;
      }
    }
    // Finishing destroys the importer, which is still on the stack here.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&Impl::Finish, weak_.GetWeakPtr(), "succeeded",
                                  std::string()));
  }

  void Publish(std::string state, std::string error) {
    if (update_) {
      update_.Run(std::move(state), current_data_kind_, progress_,
                  std::move(error));
    }
  }

  void ClearOwners() {
    importer_.reset();
    if (staged_) {
      base::ThreadPool::PostTask(
          FROM_HERE, {base::MayBlock()},
          base::BindOnce(&DeleteStagedArchive, std::move(staged_)));
    }
  }

  void Finish(std::string state, std::string error) {
    if (!running_) {
      return;
    }
    running_ = false;
    ClearOwners();
    current_data_kind_.clear();
    if (state == "succeeded") {
      progress_ = 1.0;
    }
    Publish(std::move(state), std::move(error));
  }

  base::WeakPtr<Profile> profile_;
  std::array<bool, kKinds> expected_{false, false};
  std::array<bool, kKinds> ready_{false, false};
  std::array<bool, kKinds> imported_{false, false};
  Update update_;

  bool started_ = false;
  bool running_ = false;
  bool commit_started_ = false;
  double progress_ = 0.0;
  std::string current_data_kind_;
  std::unique_ptr<StagedArchive> staged_;
  std::unique_ptr<user_data_importer::SafariDataImporter> importer_;
  base::WeakPtrFactory<Impl> weak_{this};
};

SafariImport::SafariImport(Profile* profile,
                           bool import_bookmarks,
                           bool import_history,
                           Update update)
    : impl_(std::make_unique<Impl>(profile,
                                   import_bookmarks,
                                   import_history,
                                   std::move(update))) {}

SafariImport::~SafariImport() = default;

void SafariImport::Start(std::string archive) {
  impl_->Start(std::move(archive));
}

void SafariImport::StartFilePath(const base::FilePath& archive) {
  impl_->StartFilePath(archive);
}

bool SafariImport::commit_started() const {
  return impl_->commit_started();
}

void SafariImport::Cancel() {
  impl_->Cancel();
}

namespace {

// Hands the bookmarks the Safari importer reads to the caller instead of
// writing them into the profile.
class BookmarkCaptureWriter final : public ProfileWriter {
 public:
  using GotCallback = base::RepeatingCallback<void(
      const std::vector<user_data_importer::ImportedBookmarkEntry>&)>;

  BookmarkCaptureWriter(Profile* profile, GotCallback got)
      : ProfileWriter(profile), got_(std::move(got)) {}

  void AddBookmarks(
      const std::vector<user_data_importer::ImportedBookmarkEntry>& bookmarks,
      const std::u16string& top_level_folder_name) override {
    got_.Run(bookmarks);
  }

 private:
  ~BookmarkCaptureWriter() override = default;

  GotCallback got_;
};

// Safari keeps its bookmarks behind Full Disk Access. A missing file only
// means Safari has none; any other failure to open it means Aux may not read
// them.
bool CanReadSafariBookmarks() {
  base::File file(base::apple::GetUserLibraryPath()
                      .AppendASCII("Safari")
                      .AppendASCII("Bookmarks.plist"),
                  base::File::FLAG_OPEN | base::File::FLAG_READ);
  return file.IsValid() ||
         file.error_details() == base::File::FILE_ERROR_NOT_FOUND;
}

}  // namespace

class SafariBookmarks::Impl final : public importer::ImporterProgressObserver {
 public:
  Impl(Profile* profile, Read read)
      : profile_(profile->GetWeakPtr()), read_(std::move(read)) {}

  ~Impl() override {
    if (host_) {
      host_->set_observer(nullptr);
      host_->Cancel();
    }
  }

  void Start() {
    bookmarks_.emplace();
    // Without a profile there is no importer to run; answer as if it read
    // nothing.
    if (!profile_) {
      End();
      return;
    }
    user_data_importer::SourceProfile source;
    source.importer_name = u"Safari";
    source.importer_type = user_data_importer::TYPE_SAFARI;
    source.services_supported = user_data_importer::FAVORITES;

    host_ = new ExternalProcessImporterHost();
    host_->set_headless();
    host_->set_observer(this);
    host_->StartImportSettings(
        source, profile_.get(), user_data_importer::FAVORITES,
        base::MakeRefCounted<BookmarkCaptureWriter>(
            profile_.get(), base::BindRepeating(&Impl::Got, weak_.GetWeakPtr()))
            .get());
  }

  // importer::ImporterProgressObserver:
  void ImportStarted() override {}
  void ImportItemStarted(user_data_importer::ImportItem item) override {}
  void ImportItemEnded(user_data_importer::ImportItem item) override {}
  void ImportEnded() override { End(); }

 private:
  // An empty read from a library Aux may not open means "no access", not
  // "no bookmarks".
  void Answer(bool readable) {
    if (!readable && bookmarks_->empty()) {
      bookmarks_.reset();
    }
    if (read_) {
      std::move(read_).Run(std::move(bookmarks_));
    }
  }

  void Got(
      const std::vector<user_data_importer::ImportedBookmarkEntry>& entries) {
    bookmarks_->insert(bookmarks_->end(), entries.begin(), entries.end());
  }

  // The importer is done (or never started): answer once the host has
  // finished unwinding.
  void End() {
    host_ = nullptr;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&Impl::Finish, weak_.GetWeakPtr()));
  }

  void Finish() {
    if (!bookmarks_->empty()) {
      Answer(true);
      return;
    }
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(&CanReadSafariBookmarks),
        base::BindOnce(&Impl::Answer, weak_.GetWeakPtr()));
  }

  base::WeakPtr<Profile> profile_;
  Read read_;
  raw_ptr<ExternalProcessImporterHost> host_ = nullptr;
  std::optional<std::vector<user_data_importer::ImportedBookmarkEntry>>
      bookmarks_;
  base::WeakPtrFactory<Impl> weak_{this};
};

SafariBookmarks::SafariBookmarks(Profile* profile, Read read)
    : impl_(std::make_unique<Impl>(profile, std::move(read))) {}

SafariBookmarks::~SafariBookmarks() = default;

void SafariBookmarks::Start() {
  impl_->Start();
}

}  // namespace aux_import
