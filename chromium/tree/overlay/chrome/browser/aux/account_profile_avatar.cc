// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/aux/account_profile_avatar.h"

#include <optional>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/aux/account_profile_prefs.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/image_fetcher/image_fetcher_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_key.h"
#include "components/image_fetcher/core/image_fetcher.h"
#include "components/image_fetcher/core/image_fetcher_service.h"
#include "components/image_fetcher/core/request_metadata.h"
#include "components/prefs/pref_service.h"
#include "google_apis/gaia/gaia_id.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "ui/gfx/image/image.h"
#include "url/gurl.h"

namespace aux {
namespace {

constexpr char kAccountEmailPref[] = "aux.account_email";

constexpr net::NetworkTrafficAnnotationTag kAvatarTrafficAnnotation =
    net::DefineNetworkTrafficAnnotation("aux_account_profile_avatar", R"(
        semantics {
          sender: "Aux Account Profile Avatar"
          description:
            "Fetches the avatar image for the signed-in Aux account so the "
            "profile switcher and browser chrome can display it."
          trigger:
            "Triggered when an Aux account profile binding loads or updates "
            "with a profile picture URL."
          data: "The avatar image URL from the Aux account metadata."
          destination: OTHER
          destination_other:
            "The HTTPS image host referenced by the account profile picture URL."
        }
        policy {
          cookies_allowed: NO
          setting:
            "Signing out of the Aux account disables avatar fetching."
          policy_exception_justification: "Not implemented."
        })");

}  // namespace

AccountProfileAvatar::AccountProfileAvatar(Profile* profile,
                                           ProfileAttributesStorage* storage)
    : profile_(profile), storage_(storage) {}

AccountProfileAvatar::~AccountProfileAvatar() {
  Shutdown();
}

void AccountProfileAvatar::Shutdown() {
  ++request_generation_;
  weak_.InvalidateWeakPtrs();
  requested_url_.clear();
  profile_ = nullptr;
  storage_ = nullptr;
}

void AccountProfileAvatar::Refresh(const std::string& picture_url) {
  if (!profile_ || !storage_) {
    return;
  }
  requested_url_ = picture_url;
  const uint64_t generation = ++request_generation_;

  ProfileAttributesEntry* entry = Entry();
  if (!entry) {
    return;
  }
  const GURL url(picture_url);
  if (picture_url.empty() || !url.is_valid()) {
    ClearOwnedPicture();
    return;
  }

  auto weak = weak_.GetWeakPtr();
  entry->SetIsUsingGAIAPicture(true);
  if (!weak || requested_url_ != picture_url ||
      request_generation_ != generation) {
    return;
  }
  entry = Entry();
  if (!entry) {
    return;
  }

  if (entry->GetLastDownloadedGAIAPictureUrlWithSize() == picture_url &&
      (entry->GetGAIAPicture() != nullptr ||
       storage_->IsGAIAPictureLoaded(
           storage_->StorageKeyFromProfilePath(profile_->GetPath())))) {
    return;
  }

  ProfileKey* key = profile_->GetProfileKey();
  if (!key || !key->HasPrefs()) {
    return;
  }
  image_fetcher::ImageFetcherService* service =
      ImageFetcherServiceFactory::GetForKey(key);
  if (!service) {
    return;
  }
  image_fetcher::ImageFetcher* fetcher =
      service->GetImageFetcher(image_fetcher::ImageFetcherConfig::kNetworkOnly);
  if (!fetcher) {
    return;
  }
  const std::string epoch = GetProfileCookieBindingEpoch(profile_);
  if (epoch.empty() || IsProfileCookieRestorePending(profile_)) {
    return;
  }

  image_fetcher::ImageFetcherParams params(kAvatarTrafficAnnotation,
                                           "AuxProfileAvatar");
  fetcher->FetchImage(
      url,
      base::BindOnce(&AccountProfileAvatar::DidFetch, weak_.GetWeakPtr(),
                     picture_url, generation, epoch),
      std::move(params));
}

void AccountProfileAvatar::RetryPending() {
  if (!profile_ || !storage_ || requested_url_.empty()) {
    return;
  }
  const std::string pending = requested_url_;
  Refresh(pending);
}

void AccountProfileAvatar::ClearOwnedPicture() {
  const std::string previous_request = requested_url_;
  requested_url_.clear();
  ++request_generation_;

  ProfileAttributesEntry* entry = Entry();
  if (!entry) {
    return;
  }
  const std::string last_url = entry->GetLastDownloadedGAIAPictureUrlWithSize();
  const std::optional<std::string> pref_url =
      GetAccountProfilePictureUrl(profile_->GetPrefs());
  const bool owned =
      (pref_url && !pref_url->empty() && last_url == *pref_url) ||
      (!previous_request.empty() &&
       (last_url.empty() || last_url == previous_request));
  if (!owned) {
    return;
  }

  auto weak = weak_.GetWeakPtr();
  entry->SetIsUsingGAIAPicture(false);
  if (!weak || !requested_url_.empty()) {
    return;
  }
  if (ProfileAttributesEntry* refreshed = Entry()) {
    refreshed->SetGAIAPicture(std::string(), gfx::Image());
  }
}

void AccountProfileAvatar::SetAccountAttributes(const std::string& name,
                                                const std::string& email) {
  auto weak = weak_.GetWeakPtr();
  if (ProfileAttributesEntry* entry = Entry()) {
    entry->SetLocalProfileName(entry->GetLocalProfileName(),
                               /*is_default_name=*/true);
    if (!weak) {
      return;
    }
  }
  if (ProfileAttributesEntry* entry = Entry()) {
    entry->SetGAIAName(base::UTF8ToUTF16(name));
    if (!weak) {
      return;
    }
  }
  if (ProfileAttributesEntry* entry = Entry()) {
    entry->SetGAIAGivenName(std::u16string());
    if (!weak) {
      return;
    }
  }
  if (ProfileAttributesEntry* entry = Entry()) {
    entry->SetAuthInfo(GaiaId(), base::UTF8ToUTF16(email),
                       /*is_consented_primary_account=*/false);
  }
}

void AccountProfileAvatar::ClearAccountAttributes() {
  auto weak = weak_.GetWeakPtr();
  if (ProfileAttributesEntry* entry = Entry()) {
    entry->SetGAIAName(std::u16string());
    if (!weak) {
      return;
    }
  }
  if (ProfileAttributesEntry* entry = Entry()) {
    entry->SetGAIAGivenName(std::u16string());
    if (!weak) {
      return;
    }
  }
  if (ProfileAttributesEntry* entry = Entry()) {
    entry->SetAuthInfo(GaiaId(), std::u16string(),
                       /*is_consented_primary_account=*/false);
  }
}

void AccountProfileAvatar::RestoreFromPrefs() {
  if (!profile_ || !storage_) {
    return;
  }
  auto weak = weak_.GetWeakPtr();
  PrefService* prefs = profile_->GetPrefs();
  const std::string email = prefs && prefs->FindPreference(kAccountEmailPref)
                                ? prefs->GetString(kAccountEmailPref)
                                : std::string();
  if (!prefs || !HasAccountProfileSession(prefs) || email.empty()) {
    ClearOwnedPicture();
    if (!weak) {
      return;
    }
    ClearAccountAttributes();
    return;
  }

  const std::optional<std::string> display_name =
      GetAccountProfileDisplayName(prefs);
  SetAccountAttributes(display_name.value_or(email), email);
  if (!weak || !profile_) {
    return;
  }
  PrefService* refreshed_prefs = profile_->GetPrefs();
  const std::optional<std::string> picture_url =
      refreshed_prefs ? GetAccountProfilePictureUrl(refreshed_prefs)
                      : std::nullopt;
  Refresh(picture_url.value_or(std::string()));
}

ProfileAttributesEntry* AccountProfileAvatar::Entry() const {
  if (!profile_ || !storage_) {
    return nullptr;
  }
  return storage_->GetProfileAttributesWithPath(profile_->GetPath());
}

void AccountProfileAvatar::DidFetch(
    std::string url,
    uint64_t generation,
    std::string epoch,
    const gfx::Image& image,
    const image_fetcher::RequestMetadata& metadata) {
  if (!profile_ || !storage_ || epoch.empty() ||
      generation != request_generation_ || url != requested_url_) {
    return;
  }
  if (GetProfileCookieBindingEpoch(profile_) != epoch ||
      IsProfileCookieRestorePending(profile_)) {
    return;
  }
  ProfileAttributesEntry* entry = Entry();
  if (!entry) {
    return;
  }

  auto weak = weak_.GetWeakPtr();
  const bool has_image = !image.IsEmpty();
  if (has_image) {
    entry->SetGAIAPicture(url, image);
  } else {
    entry->SetGAIAPicture(std::string(), gfx::Image());
  }

  if (!weak || !profile_ || !storage_ || generation != request_generation_ ||
      url != requested_url_ ||
      GetProfileCookieBindingEpoch(profile_) != epoch ||
      IsProfileCookieRestorePending(profile_)) {
    return;
  }
  if (ProfileAttributesEntry* refreshed = Entry()) {
    refreshed->SetIsUsingGAIAPicture(has_image);
  }
}

}  // namespace aux
