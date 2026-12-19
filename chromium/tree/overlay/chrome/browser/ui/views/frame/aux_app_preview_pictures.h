// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_PICTURES_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_PICTURES_H_

#include <cstdint>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ref.h"
#include "base/memory/ref_counted.h"
#include "base/scoped_observation.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "components/prefs/pref_change_registrar.h"

namespace base {
class SequencedTaskRunner;
}
namespace gfx {
class ImageSkia;
}

namespace aux {

// The last picture of each pin, so a
// sleeping pin's card still shows its page. One per profile, in memory and,
// off the record never, on disk as JPEGs in the profile's "Aux Previews"
// folder, named by a hash of the pin's id.
//
// Only while the profile's previews are on: nothing is kept while they are
// off, and turning them off deletes the folder. A picture also goes when its
// pin is unpinned, after kKeep without a new one, and with Clear browsing
// data's cached images and files.
class AuxAppPreviewPictures final : public base::SupportsUserData::Data,
                                    public ProfileObserver {
 public:
  // A JPEG, as ThumbnailImage::CompressedThumbnailData.
  using Jpeg = scoped_refptr<base::RefCountedData<std::vector<uint8_t>>>;

  static AuxAppPreviewPictures& For(Profile& profile);
  // Clear browsing data: the pictures taken in [begin, end) go, and `done`
  // runs once they have.
  static void Remove(Profile& profile, base::Time begin, base::Time end, base::OnceClosure done);

  explicit AuxAppPreviewPictures(Profile& profile);
  ~AuxAppPreviewPictures() override;
  AuxAppPreviewPictures(const AuxAppPreviewPictures&) = delete;
  AuxAppPreviewPictures& operator=(const AuxAppPreviewPictures&) = delete;

  // Keeps `jpeg` as the picture of the pin `key`, while previews are on.
  void Store(const std::string& key, Jpeg jpeg);
  // The pin's last picture, or an empty one.
  void Load(const std::string& key, base::OnceCallback<void(gfx::ImageSkia)> loaded);

 private:
  struct Held {
    Jpeg jpeg;
    base::Time taken;
  };

  // ProfileObserver: the profile's prefs and services go before its data.
  void OnProfileWillBeDestroyed(Profile* profile) override;

  bool Enabled() const;
  void EnabledChanged();
  void OrganizationReady();
  // Drops the pictures of pins no longer pinned.
  void PinsChanged();
  base::FilePath PathFor(const std::string& key) const;

  const raw_ref<Profile> profile_;
  const base::FilePath dir_;
  std::map<std::string, Held> memory_;
  // The pins' keys when pictures were last matched to them; null before.
  std::optional<std::set<std::string>> pins_;
  const scoped_refptr<base::SequencedTaskRunner> files_;
  PrefChangeRegistrar prefs_;
  base::CallbackListSubscription organization_ready_;
  base::CallbackListSubscription organization_changes_;
  base::ScopedObservation<Profile, ProfileObserver> profile_observation_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_PICTURES_H_
