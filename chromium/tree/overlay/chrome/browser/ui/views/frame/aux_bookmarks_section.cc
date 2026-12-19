// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_bookmarks_section.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/functional/bind.h"
#include "base/time/time.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_organization_ui_commands.h"
#include "chrome/browser/ui/views/frame/aux_section_clip_view.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmarks_view.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/view_class_properties.h"

namespace aux {
namespace {

// Opening and closing slide the rows in and out over the same time as the
// other sidebar sections; without rich animation the change is immediate.
constexpr base::TimeDelta kSlideDuration = base::Milliseconds(180);

// The header sits 4px below the section above and its rows end 4px above the
// next; the rows start 1px under the header.
constexpr int kSectionInset = 4;
constexpr int kContentTopMargin = 1;

organization::OrganizationService* OrganizationFor(
    BrowserWindowInterface* browser) {
  if (!browser) {
    return nullptr;
  }
  auto* owner = organization::OrganizationProfileServiceFactory::
      GetForProfileIfExists(browser->GetProfile());
  return owner ? owner->model() : nullptr;
}

}  // namespace

AuxBookmarksSection::AuxBookmarksSection(
    PrefService& prefs,
    std::unique_ptr<VerticalTabBookmarksView> bookmarks,
    Actions actions)
    : AuxSectionView(l10n_util::GetStringUTF16(IDS_AUX_BOOKMARKS),
                     /*disclosure=*/true,
                     base::BindRepeating(&AuxBookmarksSection::Toggle,
                                         base::Unretained(this)),
                     gfx::Insets::TLBR(kSectionInset, 0, kSectionInset, 0),
                     /*secondary=*/{}, /*accessory=*/{}, kContentTopMargin),
      actions_(std::move(actions)),
      prefs_(&prefs) {
  CHECK(bookmarks && actions_.enabled_changed && actions_.layout_changed);
  CHECK(prefs.FindPreference(kBookmarksSectionEnabledPref));
  CHECK(prefs.FindPreference(kBookmarksSectionExpandedPref));
  bookmarks_ = bookmarks.get();
  clip_ = contents()->AddChildView(
      std::make_unique<AuxSectionClipView>(std::move(bookmarks)));
  clip_->SetProperty(views::kMarginsKey, gfx::Insets());
  animation_.SetSlideDuration(gfx::Animation::ShouldRenderRichAnimation()
                                  ? kSlideDuration
                                  : base::TimeDelta());
  ApplyExpanded(prefs.GetBoolean(kBookmarksSectionExpandedPref));
  SetVisible(prefs.GetBoolean(kBookmarksSectionEnabledPref));
  pref_observer_.Init(prefs_);
  pref_observer_.Add(
      kBookmarksSectionEnabledPref,
      base::BindRepeating(&AuxBookmarksSection::EnabledPreferenceChanged,
                          base::Unretained(this)));
  pref_observer_.Add(
      kBookmarksSectionExpandedPref,
      base::BindRepeating(&AuxBookmarksSection::ExpandedPreferenceChanged,
                          base::Unretained(this)));
}

AuxBookmarksSection::~AuxBookmarksSection() {
  RetireForProfileChange();
}

void AuxBookmarksSection::RetireForProfileChange() {
  if (retired_) {
    return;
  }
  retired_ = true;
  weak_.InvalidateWeakPtrs();
  organization_ready_ = {};
  organization_changes_ = {};
  browser_.reset();
  pref_observer_.RemoveAll();
  prefs_ = nullptr;
  animation_.Stop();
  bookmarks_->RetireForProfileChange();
  SetVisible(false);
}

void AuxBookmarksSection::BindOrganization(BrowserWindowInterface& browser) {
  if (retired_ || organization_bound_) {
    return;
  }
  organization_bound_ = true;
  browser_ = browser.GetWeakPtr();
  auto* owner = organization::OrganizationProfileServiceFactory::GetForProfile(
      browser.GetProfile());
  // A model that is installed later, or replaces this one, is followed too.
  if (owner) {
    organization_ready_ = owner->ObserveReady(base::BindRepeating(
        &AuxBookmarksSection::OrganizationReady, weak_.GetWeakPtr()));
  }
  OrganizationReady();
}

void AuxBookmarksSection::Toggle() {
  if (retired_ || !prefs_) {
    return;
  }
  if (!organization_bound_) {
    // The owner may take this section down while it lays out again.
    const auto alive = weak_.GetWeakPtr();
    AnimateExpanded(!expanded_);
    if (alive) {
      prefs_->SetBoolean(kBookmarksSectionExpandedPref, expanded_);
    }
    return;
  }
  // The section follows the saved organization: it moves once the change
  // lands, and the header's tooltip says why a change was refused (or is
  // cleared when it lands). Without its window there is nothing to change.
  if (!browser_) {
    return;
  }
  organization::Command command;
  command.action = organization::Action::kSetBookmarksCollapsed;
  command.value = expanded_;
  std::vector<organization::Command> commands;
  commands.push_back(std::move(command));
  RunOrganizationCommands(
      browser_, std::move(commands),
      base::BindOnce(
          [](base::WeakPtr<AuxBookmarksSection> section,
             organization::CommitResult result) {
            if (section) {
              section->header_button()->SetTooltipText(
                  OrganizationErrorMessage(result.error));
            }
          },
          weak_.GetWeakPtr()));
}

void AuxBookmarksSection::OrganizationReady() {
  organization_changes_ = {};
  auto* model = OrganizationFor(browser_.get());
  if (retired_ || !model) {
    return;
  }
  organization_changes_ = model->Observe(base::BindRepeating(
      [](base::WeakPtr<AuxBookmarksSection> section,
         const organization::Delta& delta) {
        if (section && delta.sections_changed) {
          section->OrganizationChanged();
        }
      },
      weak_.GetWeakPtr()));
  ApplyExpanded(!model->snapshot().bookmarks_collapsed);
}

void AuxBookmarksSection::OrganizationChanged() {
  auto* model = OrganizationFor(browser_.get());
  if (retired_ || !model) {
    return;
  }
  AnimateExpanded(!model->snapshot().bookmarks_collapsed);
}

void AuxBookmarksSection::AnimateExpanded(bool expanded) {
  if (retired_ || expanded_ == expanded) {
    return;
  }
  expanded_ = expanded;
  SetDisclosureOpen(expanded_);
  // The rows keep the height they had when the slide began, so they move as
  // one piece rather than reflowing on every frame.
  frozen_natural_height_ = bookmarks_->GetPreferredSize().height();
  clip_->SetHeights(preferred_height_, frozen_natural_height_);
  clip_->SetVisible(true);
  if (expanded_) {
    animation_.Show();
  } else {
    animation_.Hide();
  }
  const auto alive = weak_.GetWeakPtr();
  ApplyHeight();
  if (alive) {
    actions_.layout_changed.Run();
  }
}

void AuxBookmarksSection::EnabledPreferenceChanged() {
  if (retired_ || !prefs_) {
    return;
  }
  const bool enabled = prefs_->GetBoolean(kBookmarksSectionEnabledPref);
  SetVisible(enabled);
  // The owner may take this section down when it is turned off, so the
  // callbacks run from copies and layout runs only while it is alive.
  const auto alive = weak_.GetWeakPtr();
  auto changed = actions_.enabled_changed;
  changed.Run(enabled);
  if (!alive) {
    return;
  }
  auto layout = actions_.layout_changed;
  layout.Run();
}

void AuxBookmarksSection::ExpandedPreferenceChanged() {
  // Once bound, the organization decides; the preference only seeds it.
  if (retired_ || !prefs_ || organization_bound_) {
    return;
  }
  // Our own write after a toggle must not cut its slide short.
  const bool expanded = prefs_->GetBoolean(kBookmarksSectionExpandedPref);
  if (expanded == expanded_) {
    return;
  }
  ApplyExpanded(expanded);
  auto layout = actions_.layout_changed;
  layout.Run();
}

void AuxBookmarksSection::ApplyExpanded(bool expanded) {
  // A state applied at once, without the slide.
  animation_.Stop();
  frozen_natural_height_.reset();
  preferred_height_.reset();
  clip_->SetHeights(std::nullopt, std::nullopt);
  expanded_ = expanded;
  SetDisclosureOpen(expanded_, /*animate=*/false);
  animation_.Reset(expanded_ ? 1.0 : 0.0);
  ApplyHeight();
}

void AuxBookmarksSection::ApplyHeight() {
  if (retired_) {
    return;
  }
  // Fully open, the rows decide their own height again.
  if (expanded_ && !animation_.is_animating() &&
      animation_.GetCurrentValue() == 1.0) {
    preferred_height_.reset();
    clip_->SetHeights(preferred_height_, frozen_natural_height_);
    clip_->SetVisible(true);
    return;
  }
  const int natural = frozen_natural_height_
                          ? *frozen_natural_height_
                          : bookmarks_->GetPreferredSize().height();
  const double rounded =
      std::round(double(natural) * animation_.GetCurrentValue());
  const int height = static_cast<int>(
      std::clamp(rounded, 0.0, double(std::numeric_limits<int>::max())));
  preferred_height_ = height;
  clip_->SetHeights(preferred_height_, frozen_natural_height_);
  clip_->SetVisible(height > 0 || animation_.is_animating());
}

void AuxBookmarksSection::AnimationProgressed(const gfx::Animation*) {
  ApplyHeight();
}

void AuxBookmarksSection::AnimationEnded(const gfx::Animation*) {
  ApplyHeight();
  // The slide is over: the rows measure themselves again.
  frozen_natural_height_.reset();
  clip_->SetHeights(preferred_height_, std::nullopt);
}

void AuxBookmarksSection::AnimationCanceled(const gfx::Animation* animation) {
  AnimationEnded(animation);
}

BEGIN_METADATA(AuxBookmarksSection)
END_METADATA

}  // namespace aux
