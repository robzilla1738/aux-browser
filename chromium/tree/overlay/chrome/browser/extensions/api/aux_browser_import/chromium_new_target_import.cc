// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/chromium_new_target_import.h"

#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/barrier_closure.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/task_traits.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/extensions/api/aux_browser_import/chromium_clone_photo.h"
#include "chrome/browser/extensions/api/aux_browser_import/chromium_import_destination.h"
#include "chrome/browser/extensions/api/aux_browser_import/extension_import.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_init_params.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/ui/webui/aux_importer/import_profile_metadata.h"
#include "content/public/browser/storage_partition.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_access_result.h"
#include "net/cookies/cookie_options.h"
#include "services/network/public/mojom/cookie_manager.mojom.h"
#include "url/gurl.h"

namespace aux_import {
namespace {

constexpr char kDefaultImportError[] = "Chromium browser import failed";

std::string_view DisplayNameForSource(ChromiumCloneSource source) {
  switch (source) {
    case ChromiumCloneSource::kArc:
      return "Arc";
    case ChromiumCloneSource::kBrave:
      return "Brave";
    case ChromiumCloneSource::kAtlas:
      return "ChatGPT Atlas";
    case ChromiumCloneSource::kChrome:
      return "Chrome";
    case ChromiumCloneSource::kComet:
      return "Comet";
    case ChromiumCloneSource::kDia:
      return "Dia";
    case ChromiumCloneSource::kEdge:
      return "Microsoft Edge";
    case ChromiumCloneSource::kHelium:
      return "Helium";
  }
}

// Every captured row carries these fields as source bytes; a row without one
// means the capture is not one this destination can trust.
bool HasEncryptedCookieFields(const base::ListValue& cookies) {
  static constexpr std::string_view kFields[] = {"host", "name", "secret",
                                                 "path", "partition"};
  for (const auto& entry : cookies) {
    const base::DictValue& row = entry.GetDict();
    for (std::string_view field : kFields) {
      if (!row.FindString(field) && !row.FindBlob(field)) {
        return false;
      }
    }
  }
  return true;
}

}  // namespace

ChromiumNewTargetImport::ChromiumNewTargetImport(ProfileManager& manager)
    : manager_(&manager) {}

ChromiumNewTargetImport::~ChromiumNewTargetImport() = default;

bool ChromiumNewTargetImport::Start(ChromiumNewTargetSelection selection,
                                    Completion completed) {
  if (running_) {
    return false;
  }
  running_ = true;
  completed_ = std::move(completed);
  target_profile_.clear();
  profile_name_.clear();
  receipt_.reset();
  profile_.reset();
  keep_alive_.reset();

  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&CaptureChromiumNewTargetSource, std::move(selection)),
      base::BindOnce(&ChromiumNewTargetImport::Captured, weak_.GetWeakPtr()));
  return true;
}

void ChromiumNewTargetImport::Captured(
    ChromiumCapturedNewTargetSource captured) {
  if (!running_) {
    return;
  }
  profile_name_ =
      base::UTF8ToUTF16(std::string(DisplayNameForSource(captured.selection.source)) +
                        " - ") +
      captured.selection.selected_profile_name;
  target_profile_ = manager_->GenerateNextProfileDirectoryPath();

  ProfileAttributesInitParams params;
  params.profile_path = target_profile_;
  params.profile_name = profile_name_;
  params.icon_index =
      manager_->GetProfileAttributesStorage().ChooseAvatarIconIndexForNewProfile();

  ChromiumCloneRequest request;
  request.source = captured.selection.source;
  request.source_profile = std::move(captured.selection.source_profile);
  request.target_profile = target_profile_;
  request.profile_name = profile_name_;
  request.captured_source_password = std::move(captured.password);

  auto weak = weak_.GetWeakPtr();
  manager_->GetProfileAttributesStorage().AddProfile(std::move(params));
  // Adding the profile can retire this owner; send no work after that.
  if (!weak) {
    return;
  }
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&PrepareChromiumNewTarget, std::move(request)),
      base::BindOnce(&ChromiumNewTargetImport::Prepared, weak_.GetWeakPtr()));
}

void ChromiumNewTargetImport::Prepared(ChromiumCloneWorkerResult result) {
  if (!running_) {
    return;
  }
  if (!result.success) {
    Fail(std::move(result.error));
    return;
  }

  receipt_ = std::move(result);
  manager_->CreateProfileAsync(
      target_profile_,
      base::BindOnce(&ChromiumNewTargetImport::Initialized,
                     weak_.GetWeakPtr()));
}

void ChromiumNewTargetImport::Initialized(Profile* profile) {
  if (!running_) {
    return;
  }
  if (!profile || !receipt_) {
    Fail(kDefaultImportError);
    return;
  }

  profile_ = profile->GetWeakPtr();
  keep_alive_ = ScopedProfileKeepAlive::TryAcquire(
      profile, ProfileKeepAliveOrigin::kAuxBrowserImport);
  if (!keep_alive_) {
    Fail(kDefaultImportError);
    return;
  }

  // Each step below can end this owner or the new profile; stop if either
  // goes.
  auto weak = weak_.GetWeakPtr();
  base::WeakPtr<Profile> target = profile_;
  auto photo = std::move(receipt_->photo);
  auto extensions = std::move(receipt_->extensions);
  aux_importer::SetInitializedImportProfileName(*profile, *manager_,
                                                profile_name_);
  if (!weak || !target) {
    return;
  }
  aux_importer::RemoveImportedExtensionResetRecords(*profile);
  if (!weak || !target) {
    return;
  }
  if (photo) {
    if (auto* entry =
            manager_->GetProfileAttributesStorage().GetProfileAttributesWithPath(
                profile->GetPath())) {
      ApplyChromiumClonePhoto(*profile, *entry, *photo);
    }
  }
  if (!weak || !target) {
    return;
  }
  aux_importer::ResetInitializedImportProfileTheme(profile);
  if (!weak || !target) {
    return;
  }
  // Extensions install on their own; the import does not wait for them.
  InstallChromiumExtensions(profile, extensions);
  if (weak && target) {
    RestoreSecrets();
  }
}

void ChromiumNewTargetImport::RestoreSecrets() {
  if (!profile_ || !receipt_) {
    return;
  }
  const base::ListValue* cookies = receipt_->cookies.FindList("cookies");
  if (!cookies || !HasEncryptedCookieFields(*cookies)) {
    Fail(kDefaultImportError);
    return;
  }

  std::vector<std::pair<std::unique_ptr<net::CanonicalCookie>, GURL>> to_write;
  for (const auto& entry : *cookies) {
    GURL source_url;
    // A row the destination cannot rebuild is skipped, as the extension path
    // skips it, rather than failing the whole profile.
    if (auto cookie = BuildChromiumImportedCookie(entry.GetDict(), source_url)) {
      to_write.emplace_back(std::move(cookie), std::move(source_url));
    }
  }
  // The captured snapshot is not needed once the cookies are rebuilt.
  receipt_.reset();

  network::mojom::CookieManager* cookie_manager =
      to_write.empty() ? nullptr
                       : profile_->GetDefaultStoragePartition()
                             ->GetCookieManagerForBrowserProcess();
  if (!cookie_manager) {
    Finish(true, std::string());
    return;
  }

  auto weak = weak_.GetWeakPtr();
  const net::CookieOptions options = net::CookieOptions::MakeAllInclusive();
  base::RepeatingClosure barrier = base::BarrierClosure(
      to_write.size(),
      base::BindOnce(&ChromiumNewTargetImport::CookiesCompleted,
                     weak_.GetWeakPtr()));
  for (auto& [cookie, source_url] : to_write) {
    // Every write counts, whether or not the cookie was accepted.
    cookie_manager->SetCanonicalCookie(
        *cookie, source_url, options,
        base::BindOnce(
            [](base::RepeatingClosure done, net::CookieAccessResult) {
              done.Run();
            },
            barrier));
    if (!weak || !running_) {
      return;
    }
  }
}

void ChromiumNewTargetImport::CookiesCompleted() {
  if (running_) {
    Finish(true, std::string());
  }
}

void ChromiumNewTargetImport::Fail(std::string error) {
  // A failed import leaves no half-made profile behind.
  base::FilePath target = target_profile_;
  auto weak = weak_.GetWeakPtr();
  manager_->GetProfileAttributesStorage().RemoveProfile(target);
  base::ThreadPool::PostTask(
      FROM_HERE, {base::MayBlock()},
      base::BindOnce(base::IgnoreResult(&base::DeletePathRecursively),
                     target));
  if (weak) {
    Finish(false, std::move(error));
  }
}

void ChromiumNewTargetImport::Finish(bool success, std::string error) {
  if (!running_) {
    return;
  }
  running_ = false;
  receipt_.reset();
  profile_.reset();
  // The new profile stays alive until whoever opens it has taken over.
  std::unique_ptr<ScopedProfileKeepAlive> keep_alive = std::move(keep_alive_);
  Completion completed = std::move(completed_);
  ChromiumNewTargetCompletion completion{success, target_profile_,
                                         profile_name_, std::move(error)};
  if (completed) {
    std::move(completed).Run(std::move(completion));
  }
}

}  // namespace aux_import
