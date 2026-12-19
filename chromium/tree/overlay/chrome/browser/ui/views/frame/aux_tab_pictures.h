// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_PICTURES_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_PICTURES_H_

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>

#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "chrome/browser/ui/thumbnails/thumbnail_image.h"

namespace base {
class SequencedTaskRunner;
}
namespace gfx {
class ImageSkia;
}
namespace tabs {
class TabInterface;
}

namespace aux {
namespace organization {
struct Delta;
}

// The last picture of each Space tab, so the tab switcher shows a sleeping
// tab's page and not only its icon. One per
// profile, in memory and, never off the record, on disk as JPEGs in the
// profile's "Aux Tab Pictures" folder, named by a hash of the tab's sidebar id.
//
// A picture is the page's own tab thumbnail, kept as the tab is left and as it
// sleeps or closes. It goes when its tab leaves the sidebar, after kKeep
// without a new one, and with Clear browsing data's cached images and files.
class AuxTabPictures final : public base::SupportsUserData::Data,
                             public ProfileObserver {
 public:
  using Jpeg = ThumbnailImage::CompressedThumbnailData;

  static AuxTabPictures& For(Profile& profile);
  // Clear browsing data: the pictures taken in [begin, end) go, and `done`
  // runs once they have.
  static void Remove(Profile& profile, base::Time begin, base::Time end, base::OnceClosure done);

  explicit AuxTabPictures(Profile& profile);
  ~AuxTabPictures() override;
  AuxTabPictures(const AuxTabPictures&) = delete;
  AuxTabPictures& operator=(const AuxTabPictures&) = delete;

  // Keeps the picture of `tab`, a Space tab, as it is now and again once the
  // picture taken as the person leaves it has come.
  void Keep(tabs::TabInterface& tab);
  // Keeps `jpeg` as the picture of the Space tab `id`.
  void Store(const std::string& id, Jpeg jpeg);
  // The tab's last picture, or an empty one.
  void Load(const std::string& id, base::OnceCallback<void(gfx::ImageSkia)> loaded);

 private:
  struct Held {
    Jpeg jpeg;
    base::Time taken;
  };

  // ProfileObserver: the profile's services go before its data.
  void OnProfileWillBeDestroyed(Profile* profile) override;

  void OrganizationReady();
  // Drops the pictures of tabs no longer in any Space.
  void EntriesChanged(const organization::Delta* delta);
  base::FilePath PathFor(const std::string& id) const;

  const raw_ref<Profile> profile_;
  const base::FilePath dir_;
  std::map<std::string, Held> memory_;
  // Latest scheduled delayed Keep() generation per tab id, coalescing rapid
  // switches across the same tab so at most one delayed capture runs.
  std::map<std::string, uint64_t> keep_generation_;
  // Worker-owned flag avoiding redundant CreateDirectory stat syscalls on
  // every Store() write once the folder exists.
  std::shared_ptr<bool> dir_ready_ = std::make_shared<bool>(false);
  // The sidebar's tabs when pictures were last matched to them; null before.
  std::optional<std::set<std::string>> ids_;
  uint64_t ids_revision_ = 0;
  const scoped_refptr<base::SequencedTaskRunner> files_;
  base::CallbackListSubscription organization_ready_;
  base::CallbackListSubscription organization_changes_;
  base::ScopedObservation<Profile, ProfileObserver> profile_observation_{this};
  base::WeakPtrFactory<AuxTabPictures> weak_factory_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_TAB_PICTURES_H_
