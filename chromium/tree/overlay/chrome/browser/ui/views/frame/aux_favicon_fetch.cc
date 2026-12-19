// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_favicon_fetch.h"

#include <map>
#include <memory>
#include <set>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/supports_user_data.h"
#include "chrome/browser/favicon/favicon_service_factory.h"
#include "chrome/browser/image_fetcher/image_fetcher_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_key.h"
#include "components/favicon/core/favicon_service.h"
#include "components/favicon_base/favicon_types.h"
#include "components/image_fetcher/core/image_fetcher.h"
#include "components/image_fetcher/core/image_fetcher_service.h"
#include "components/keyed_service/core/service_access_type.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/image/image.h"
#include "url/gurl.h"

namespace aux {
namespace {

// A distinct string: zero-valued keys are merged into one address.
const char kFetchesKey[] = "aux.FaviconFetches";
// Two device pixels to the sidebar's 16 DIP icon.
constexpr int kIconPixels = 32;

constexpr auto kTraffic = net::DefineNetworkTrafficAnnotation("aux_missing_favicon", R"(
  semantics {
    sender: "Aux sidebar"
    description:
      "Asks a site for its icon (/favicon.ico) when a bookmark, pin or tab "
      "from that site came by Sync or an import and this Mac has no icon for "
      "it, so its row shows the site's icon rather than a placeholder."
    trigger: "A sidebar row shows a page with no stored icon."
    data: "None: a plain request for the site's icon."
    destination: WEBSITE
  }
  policy {
    cookies_allowed: NO
    setting: "None."
    policy_exception_justification: "Part of showing the person's own bookmarks and tabs."
  })");

class Fetches final : public base::SupportsUserData::Data {
 public:
  explicit Fetches(Profile& profile) : profile_(profile) {}

  static Fetches& For(Profile& profile) {
    auto* fetches = static_cast<Fetches*>(profile.GetUserData(kFetchesKey));
    if (!fetches) {
      auto owned = std::make_unique<Fetches>(profile);
      fetches = owned.get();
      profile.SetUserData(kFetchesKey, std::move(owned));
    }
    return *fetches;
  }

  void Fetch(const GURL& page, base::OnceClosure stored) {
    if (!page.is_valid() || !page.SchemeIsHTTPOrHTTPS() || !page.has_host())
      return;
    if (auto waiting = waiting_.find(page); waiting != waiting_.end()) {
      if (stored)
        waiting->second.push_back(std::move(stored));
      return;
    }
    // Asked once a session: a site without an icon isn't asked again.
    if (!asked_.insert(page).second)
      return;
    auto* service = Favicons();
    if (!service)
      return;
    auto& waiting = waiting_[page];
    if (stored)
      waiting.push_back(std::move(stored));
    service->CanSetOnDemandFavicons(
        page, favicon_base::IconType::kFavicon,
        base::BindOnce(&Fetches::Checked, weak_.GetWeakPtr(), page));
  }

 private:
  favicon::FaviconService* Favicons() {
    return FaviconServiceFactory::GetForProfile(&profile_.get(),
                                                ServiceAccessType::EXPLICIT_ACCESS);
  }
  // `free`: nothing is stored for the page yet.
  void Checked(const GURL& page, bool free) {
    if (!free) {
      // An icon came for it meanwhile (a visit, another row's fetch).
      Finish(page, true);
      return;
    }
    const GURL icon = page.GetWithEmptyPath().Resolve("/favicon.ico");
    if (const auto known = site_icons_.find(icon); known != site_icons_.end()) {
      known->second.IsEmpty() ? Finish(page, false) : Store(page, icon, known->second);
      return;
    }
    auto& pages = fetching_[icon];
    pages.push_back(page);
    if (pages.size() > 1)
      return;
    auto* service = ImageFetcherServiceFactory::GetForKey(profile_->GetProfileKey());
    if (!service) {
      fetching_.erase(icon);
      Finish(page, false);
      return;
    }
    image_fetcher::ImageFetcherParams params(kTraffic, "AuxFavicon");
    params.set_frame_size(gfx::Size(kIconPixels, kIconPixels));
    service->GetImageFetcher(image_fetcher::ImageFetcherConfig::kNetworkOnly)
        ->FetchImage(icon, base::BindOnce(&Fetches::Fetched, weak_.GetWeakPtr(), icon),
                     std::move(params));
  }
  void Fetched(const GURL& icon, const gfx::Image& image,
               const image_fetcher::RequestMetadata&) {
    site_icons_.insert_or_assign(icon, image);
    auto pages = std::move(fetching_[icon]);
    fetching_.erase(icon);
    for (const GURL& page : pages)
      image.IsEmpty() ? Finish(page, false) : Store(page, icon, image);
  }
  void Store(const GURL& page, const GURL& icon, const gfx::Image& image) {
    auto* service = Favicons();
    if (!service) {
      Finish(page, false);
      return;
    }
    // The bookmark model hears of it from history and shows it.
    service->SetOnDemandFavicons(
        page, icon, favicon_base::IconType::kFavicon, image,
        base::BindOnce([](base::WeakPtr<Fetches> fetches, GURL page,
                          bool) { if (fetches) fetches->Finish(page, true); },
                       weak_.GetWeakPtr(), page));
  }
  void Finish(const GURL& page, bool stored) {
    auto waiting = waiting_.extract(page);
    if (!stored || waiting.empty())
      return;
    for (auto& callback : waiting.mapped())
      std::move(callback).Run();
  }

  const raw_ref<Profile> profile_;
  std::set<GURL> asked_;
  // Pages waiting for their icon, with whoever asked to hear of it.
  std::map<GURL, std::vector<base::OnceClosure>> waiting_;
  // One request a site: the pages waiting for its icon.
  std::map<GURL, std::vector<GURL>> fetching_;
  // Each site's icon as fetched this session; empty when it had none.
  std::map<GURL, gfx::Image> site_icons_;
  base::WeakPtrFactory<Fetches> weak_{this};
};

}  // namespace

void FetchMissingFavicon(Profile& profile, const GURL& page_url,
                         base::OnceClosure stored) {
  Fetches::For(profile).Fetch(page_url, std::move(stored));
}

}  // namespace aux
