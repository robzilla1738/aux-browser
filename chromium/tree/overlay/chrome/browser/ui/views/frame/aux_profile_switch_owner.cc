// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_profile_switch_owner.h"

#include <algorithm>
#include <cstddef>
#include <map>
#include <optional>
#include <string>
#include <utility>

#include "base/values.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/view.h"
#include "ui/views/view_tracker.h"
#include "ui/views/view_utils.h"

namespace aux {

void RegisterProfileSwitchLocalStatePrefs(PrefRegistrySimple* registry) {
  registry->RegisterListPref(kHorizontalProfileOrder);
}

std::vector<base::FilePath> HorizontalProfileOrder(
    const ProfileAttributesStorage& profiles,
    const PrefService& preferences) {
  // Each slot can be consumed once. Leftovers keep Chromium's display order.
  std::map<std::string, size_t> slots;
  std::vector<const ProfileAttributesEntry*> remaining;
  for (const auto* profile : profiles.GetAllProfilesAttributesSortedForDisplay()) {
    if (!profile) {
      continue;
    }
    const auto key = profile->GetPath().BaseName().AsUTF8Unsafe();
    if (slots.try_emplace(key, remaining.size()).second) {
      remaining.push_back(profile);
    }
  }

  std::vector<base::FilePath> paths;
  paths.reserve(remaining.size());
  const auto* pref = preferences.FindPreference(kHorizontalProfileOrder);
  const auto* order = pref ? pref->GetValue()->GetIfList() : nullptr;
  if (order) {
    for (const auto& value : *order) {
      const auto* key = value.GetIfString();
      const auto found = key ? slots.find(*key) : slots.end();
      if (found == slots.end()) {
        continue;
      }
      auto& entry = remaining[found->second];
      if (entry) {
        paths.push_back(entry->GetPath());
        entry = nullptr;
      }
    }
  }
  for (const auto* entry : remaining) {
    if (entry) {
      paths.push_back(entry->GetPath());
    }
  }
  return paths;
}

struct ProfilePreviewViews::Placement {
  enum class Location { kPreview, kParent };

  explicit Placement(views::View* control)
      : child(control),
        container(control->parent()),
        position(control->parent()->GetIndexOf(control).value()),
        area(control->bounds()),
        shown(control->GetVisible()) {
    auto* scroller = views::AsViewClass<views::ScrollView>(control);
    if (scroller && scroller->contents()) {
      offset = scroller->CurrentOffset();
    }
  }

  void Apply(views::View& view,
             const gfx::Rect& bounds,
             Location location) const {
    view.SetVisible(shown);
    view.SetBoundsRect(bounds);
    if (offset) {
      auto* scroller = views::AsViewClass<views::ScrollView>(&view);
      if (scroller) {
        // Start the preview at the top without losing horizontal scroll.
        scroller->ScrollToOffset(location == Location::kPreview
                                     ? gfx::PointF(offset->x(), 0)
                                     : *offset);
      }
    }
  }

  void ReturnToParent(bool invalidate) {
    auto* view = child.view();
    auto* parent = container.view();
    if (!parent || !view) {
      return;
    }
    if (invalidate) {
      view->InvalidateLayout();
      view->SchedulePaint();
    }
    parent->AddChildViewAt(view, std::min(parent->children().size(), position));
    Apply(*view, area, Location::kParent);
  }

  views::ViewTracker child;
  views::ViewTracker container;
  const size_t position;
  const gfx::Rect area;
  const bool shown;
  std::optional<gfx::PointF> offset;
};

ProfilePreviewViews::ProfilePreviewViews() = default;

ProfilePreviewViews::~ProfilePreviewViews() {
  Restore(false);
}

bool ProfilePreviewViews::Borrow(views::View* control,
                                 views::View* preview,
                                 const gfx::Rect& area) {
  if (!control || !preview || !control->parent() || preview == control ||
      control->Contains(preview)) {
    return false;
  }
  if (std::ranges::any_of(placements_, [control](const auto& saved) {
        return saved->child.view() == control;
      })) {
    return false;
  }

  auto saved = std::make_unique<Placement>(control);
  preview->AddChildView(control);
  saved->Apply(*control, area, Placement::Location::kPreview);
  placements_.push_back(std::move(saved));
  return true;
}

void ProfilePreviewViews::Restore(bool invalidate_before_restore) {
  for (const auto& saved : placements_) {
    saved->ReturnToParent(invalidate_before_restore);
  }
  placements_.clear();
}

}  // namespace aux
