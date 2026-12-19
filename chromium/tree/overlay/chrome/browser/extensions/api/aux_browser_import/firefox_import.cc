// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/firefox_import.h"

#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/check.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/task_traits.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/extensions/api/aux_browser_import/firefox_cookie_import.h"
#include "chrome/browser/importer/external_process_importer_host.h"
#include "chrome/browser/importer/importer_list.h"
#include "chrome/browser/importer/importer_progress_observer.h"
#include "chrome/browser/importer/profile_writer.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_init_params.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/ui/webui/aux_importer/import_completion_choice.h"
#include "chrome/common/pref_names.h"
#include "components/prefs/pref_service.h"
#include "components/user_data_importer/common/importer_data_types.h"
#include "components/user_data_importer/common/importer_type.h"

namespace aux_import {
namespace {

constexpr char kFirefoxImportFailed[] = "Firefox import failed";
constexpr char16_t kFirefoxName[] = u"Firefox";
constexpr char16_t kFirefoxProfilePrefix[] = u"Firefox - ";

}  // namespace

class FirefoxImport::Impl final : public importer::ImporterProgressObserver {
 public:
  Impl(Profile* profile,
       std::optional<base::FilePath> selected_source_path,
       uint16_t items,
       Update update)
      : profile_(profile->GetWeakPtr()),
        selected_source_path_(std::move(selected_source_path)),
        items_(items),
        update_(std::move(update)) {}

  ~Impl() override {
    running_ = false;
    if (host_) {
      host_->set_observer(nullptr);
      host_->Cancel();
      host_ = nullptr;
    }
    CleanupNewTarget();
  }

  void Start(TargetMode mode, bool show_completion, WebUILifecycle lifecycle) {
    if (started_) {
      return;
    }
    CHECK(!show_completion ||
          (lifecycle.set_controls_enabled && lifecycle.retire_owner));
    CHECK(!show_completion || mode != TargetMode::kNewProfile ||
          lifecycle.open_profile);
    started_ = true;
    running_ = true;
    mode_ = mode;
    show_completion_ = show_completion;
    lifecycle_ = std::move(lifecycle);

    auto weak = weak_.GetWeakPtr();
    Publish("running", "", 0.1);
    if (!weak || !running_) {
      return;
    }
    // The profile this was opened from is gone: there is nothing to import
    // into or from.
    if (!profile_) {
      Finish(false);
      return;
    }

    importer_list_ = std::make_unique<ImporterList>();
    importer_list_->DetectSourceProfiles(
        g_browser_process->GetApplicationLocale(),
        /*include_interactive_profiles=*/false,
        base::BindOnce(&Impl::SourcesReady, weak_.GetWeakPtr()));
    if (lifecycle_.set_controls_enabled) {
      lifecycle_.set_controls_enabled.Run(false);
    }
  }

  void Cancel() {
    // Cancelling before the import starts still ends it: a later Start() is a
    // no-op and the page hears the cancellation once.
    if (started_ && !running_) {
      return;
    }
    started_ = true;
    running_ = false;
    importer_list_.reset();
    if (host_) {
      host_->set_observer(nullptr);
      host_->Cancel();
      host_ = nullptr;
    }
    CleanupNewTarget();
    // Like any other outcome, the cancellation is reported even when getting
    // the controls back ends the owner.
    Update update = update_;
    if (lifecycle_.set_controls_enabled) {
      lifecycle_.set_controls_enabled.Run(true);
    }
    update.Run("cancelled", "", 0.1, std::string());
  }

  // importer::ImporterProgressObserver:
  void ImportStarted() override {}
  void ImportItemStarted(user_data_importer::ImportItem item) override {}
  void ImportItemEnded(user_data_importer::ImportItem item) override {
    if (running_) {
      imported_any_ = true;
    }
  }
  void ImportEnded() override {
    if (!running_) {
      return;
    }
    // The host deletes itself after this returns.
    if (host_) {
      host_->set_observer(nullptr);
    }
    host_ = nullptr;
    host_done_ = true;
    // The host ended before asking for cookies: nothing will settle them, and
    // the cookies were not imported.
    if (cookies_pending_ && !cookies_started_) {
      cookies_pending_ = false;
      cookies_ok_ = false;
    }
    if (!running_ || cookies_pending_) {
      return;
    }
    Finish(imported_any_ && cookies_ok_);
  }

 private:
  void SourcesReady() {
    if (!running_ || !importer_list_) {
      return;
    }
    // The profile went away while sources were being detected.
    if (!profile_) {
      Finish(false);
      return;
    }

    bool found = false;
    if (selected_source_path_.has_value()) {
      for (size_t i = 0; i < importer_list_->count(); ++i) {
        const auto& candidate = importer_list_->GetSourceProfileAt(i);
        if (candidate.importer_type == user_data_importer::TYPE_FIREFOX &&
            candidate.source_path == *selected_source_path_) {
          source_ = candidate;
          found = true;
          break;
        }
      }
      // A profile folder the user picked by hand is imported even when
      // detection did not list it.
      if (!found && !selected_source_path_->empty()) {
        source_ = user_data_importer::SourceProfile();
        source_.importer_name = kFirefoxName;
        source_.importer_type = user_data_importer::TYPE_FIREFOX;
        source_.source_path = *selected_source_path_;
        source_.services_supported = user_data_importer::HISTORY |
                                     user_data_importer::FAVORITES |
                                     user_data_importer::AUTOFILL_FORM_DATA;
        source_.locale = g_browser_process->GetApplicationLocale();
        found = true;
      }
    } else {
      for (size_t i = 0; i < importer_list_->count(); ++i) {
        const auto& candidate = importer_list_->GetSourceProfileAt(i);
        if (candidate.importer_type == user_data_importer::TYPE_FIREFOX) {
          source_ = candidate;
          found = true;
          break;
        }
      }
    }
    importer_list_.reset();

    // Cookies come from Aux's own reader, so they do not depend on what the
    // profile reports; passwords are imported elsewhere.
    const uint16_t effective_items =
        (items_ & source_.services_supported &
         static_cast<uint16_t>(~user_data_importer::PASSWORDS)) |
        (items_ & user_data_importer::COOKIES);
    if (!found || effective_items == 0) {
      Finish(false);
      return;
    }

    if (mode_ == TargetMode::kNewProfile &&
        (effective_items & ~user_data_importer::COOKIES) != 0) {
      CreateNewTarget(effective_items);
    } else {
      target_ = profile_;
      LaunchHost(effective_items);
    }
  }

  void CreateNewTarget(uint16_t effective_items) {
    ProfileManager* pm = g_browser_process->profile_manager();
    if (!pm) {
      Finish(false);
      return;
    }
    new_target_name_ = source_.profile.empty()
                           ? std::u16string(kFirefoxName)
                           : kFirefoxProfilePrefix + source_.profile;
    new_target_path_ = pm->GenerateNextProfileDirectoryPath();
    ProfileAttributesInitParams params;
    params.profile_path = new_target_path_;
    params.profile_name = new_target_name_;
    params.icon_index =
        pm->GetProfileAttributesStorage().ChooseAvatarIconIndexForNewProfile();
    auto weak = weak_.GetWeakPtr();
    pm->GetProfileAttributesStorage().AddProfile(std::move(params));
    if (!weak || !running_) {
      return;
    }
    pm->CreateProfileAsync(
        new_target_path_,
        base::BindOnce(&Impl::TargetInitialized, weak_.GetWeakPtr(),
                       effective_items));
  }

  void TargetInitialized(uint16_t effective_items, Profile* profile) {
    if (!running_) {
      return;
    }
    if (!profile) {
      Finish(false);
      return;
    }
    auto weak = weak_.GetWeakPtr();
    profile->GetPrefs()->SetString(prefs::kProfileName,
                                   base::UTF16ToUTF8(new_target_name_));
    if (!weak || !running_) {
      return;
    }
    if (ProfileManager* pm = g_browser_process->profile_manager()) {
      if (auto* entry = pm->GetProfileAttributesStorage()
                            .GetProfileAttributesWithPath(profile->GetPath())) {
        entry->SetLocalProfileName(new_target_name_, false);
      }
    }
    if (!weak || !running_) {
      return;
    }
    target_ = profile->GetWeakPtr();
    LaunchHost(effective_items);
  }

  void LaunchHost(uint16_t effective_items) {
    if (!target_) {
      Finish(false);
      return;
    }
    const bool want_cookies =
        (effective_items & user_data_importer::COOKIES) != 0;
    const uint16_t host_items =
        effective_items & static_cast<uint16_t>(~user_data_importer::COOKIES);

    if (host_items == 0) {
      cookies_pending_ = true;
      host_done_ = true;
      imported_any_ = true;
      PrepareCookies(base::DoNothing());
      return;
    }

    host_done_ = false;
    imported_any_ = false;
    host_ = new ExternalProcessImporterHost();
    host_->set_observer(this);
    if (want_cookies) {
      cookies_pending_ = true;
      host_->SetAuxPreparationCallback(
          base::BindOnce(&Impl::PrepareCookies, weak_.GetWeakPtr()));
    }
    host_->StartImportSettings(
        source_, target_.get(), host_items,
        base::MakeRefCounted<ProfileWriter>(target_.get()).get());
  }

  void PrepareCookies(base::OnceCallback<void(bool)> done) {
    // The host waits on this answer, so it is given even after the import
    // has ended.
    if (!running_) {
      std::move(done).Run(false);
      return;
    }
    // With the target profile gone there is nowhere to put cookies.
    if (!target_) {
      std::move(done).Run(false);
      CookiesSettled(false);
      return;
    }
    cookies_started_ = true;
    aux::PrepareFirefoxCookies(
        target_, source_.source_path,
        base::BindRepeating(
            [](base::WeakPtr<Impl> self) { return self && self->running_; },
            weak_.GetWeakPtr()),
        std::move(done),
        base::BindOnce(&Impl::CookiesSettled, weak_.GetWeakPtr()));
  }

  void CookiesSettled(bool ok) {
    if (!running_) {
      return;
    }
    cookies_pending_ = false;
    cookies_ok_ = ok;
    // The host may still be writing; its end decides together with this.
    if (host_done_) {
      Finish(imported_any_ && cookies_ok_);
    }
  }

  void Publish(std::string state, std::string kind, double progress) {
    update_.Run(std::move(state), std::move(kind), progress, std::string());
  }

  void Finish(bool ok) {
    if (!running_) {
      return;
    }
    running_ = false;
    if (host_) {
      host_->set_observer(nullptr);
      host_->Cancel();
      host_ = nullptr;
    }
    // The outcome is always reported, even when getting the controls back or
    // the report itself ends the owner.
    Update update = update_;
    if (!ok) {
      CleanupNewTarget();
      if (lifecycle_.set_controls_enabled) {
        lifecycle_.set_controls_enabled.Run(true);
      }
      update.Run("failed", "", 0.1, kFirefoxImportFailed);
      return;
    }

    if (show_completion_) {
      ScheduleCompletionChoice();
    }
    update.Run("succeeded", "", 1.0, std::string());
  }

  void CleanupNewTarget() {
    if (mode_ != TargetMode::kNewProfile || new_target_path_.empty()) {
      return;
    }
    base::FilePath path = std::move(new_target_path_);
    new_target_path_.clear();
    if (ProfileManager* pm = g_browser_process
                                 ? g_browser_process->profile_manager()
                                 : nullptr) {
      pm->GetProfileAttributesStorage().RemoveProfile(path);
    }
    base::ThreadPool::PostTask(
        FROM_HERE, {base::MayBlock()},
        base::BindOnce(
            [](base::FilePath dir) { base::DeletePathRecursively(dir); },
            std::move(path)));
  }

  void ScheduleCompletionChoice() {
    const TargetMode mode = mode_;
    base::FilePath target_path = new_target_path_;
    new_target_path_.clear();
    OpenProfile open_profile = std::move(lifecycle_.open_profile);
    base::OnceClosure retire_owner = std::move(lifecycle_.retire_owner);

    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(
            [](TargetMode completed_mode, base::FilePath path,
               OpenProfile open_cb, base::OnceClosure retire_cb) {
              if (retire_cb) {
                std::move(retire_cb).Run();
              }
              if (completed_mode == TargetMode::kNewProfile) {
                aux_importer::ShowNewProfileImportCompleted(
                    kFirefoxName,
                    base::BindOnce(std::move(open_cb), std::move(path)));
              } else {
                aux_importer::ShowCurrentProfileImportCompleted(kFirefoxName);
              }
            },
            mode, std::move(target_path), std::move(open_profile),
            std::move(retire_owner)));
  }

  base::WeakPtr<Profile> profile_;
  base::WeakPtr<Profile> target_;
  std::optional<base::FilePath> selected_source_path_;
  uint16_t items_ = 0;
  Update update_;

  bool started_ = false;
  bool running_ = false;
  TargetMode mode_ = TargetMode::kCurrentProfile;
  bool show_completion_ = false;
  WebUILifecycle lifecycle_;

  std::unique_ptr<ImporterList> importer_list_;
  user_data_importer::SourceProfile source_;
  base::FilePath new_target_path_;
  std::u16string new_target_name_;
  raw_ptr<ExternalProcessImporterHost> host_ = nullptr;
  bool cookies_pending_ = false;
  bool cookies_started_ = false;
  bool host_done_ = true;
  bool imported_any_ = false;
  bool cookies_ok_ = true;

  base::WeakPtrFactory<Impl> weak_{this};
};

FirefoxImport::FirefoxImport(Profile* profile,
                             std::optional<base::FilePath> selected_source_path,
                             uint16_t items,
                             Update update)
    : impl_(std::make_unique<Impl>(profile,
                                   std::move(selected_source_path),
                                   items,
                                   std::move(update))) {}

FirefoxImport::~FirefoxImport() = default;

void FirefoxImport::Start() {
  impl_->Start(TargetMode::kCurrentProfile, /*show_completion=*/false, {});
}

void FirefoxImport::Start(TargetMode mode, WebUILifecycle lifecycle) {
  impl_->Start(mode, /*show_completion=*/true, std::move(lifecycle));
}

void FirefoxImport::Cancel() {
  impl_->Cancel();
}

}  // namespace aux_import
