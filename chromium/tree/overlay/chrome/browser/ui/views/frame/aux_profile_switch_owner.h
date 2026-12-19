// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_SWITCH_OWNER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_SWITCH_OWNER_H_

#include <memory>
#include <vector>

#include "base/files/file_path.h"
#include "ui/gfx/geometry/rect.h"

class PrefRegistrySimple;
class PrefService;
class ProfileAttributesStorage;

namespace views {
class View;
}

namespace aux {

inline constexpr char kHorizontalProfileOrder[] =
    "aux.vertical_tabs.profile_order";

void RegisterProfileSwitchLocalStatePrefs(PrefRegistrySimple* registry);

// The saved order names entries in Chromium's registry. It never supplies
// the full paths returned here.
std::vector<base::FilePath> HorizontalProfileOrder(
    const ProfileAttributesStorage& profiles,
    const PrefService& preferences);

// A preview temporarily hosts live controls. Return them before dismantling
// the preview, skipping controls or parents that have since closed.
class ProfilePreviewViews {
 public:
  ProfilePreviewViews();
  ProfilePreviewViews(const ProfilePreviewViews&) = delete;
  ProfilePreviewViews& operator=(const ProfilePreviewViews&) = delete;
  ~ProfilePreviewViews();

  bool empty() const { return placements_.empty(); }
  bool Borrow(views::View* control, views::View* preview, const gfx::Rect& area);
  void Restore(bool invalidate_before_restore);

 private:
  struct Placement;
  std::vector<std::unique_ptr<Placement>> placements_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_SWITCH_OWNER_H_
