// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/aux_since_visit_row.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/aux/aux_since_visit.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/toggle_button.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/layout/flex_layout_types.h"
#include "ui/views/view.h"
#include "ui/views/view_class_properties.h"
#include "url/gurl.h"

namespace aux {

std::unique_ptr<views::View> CreateAuxSinceVisitRow(content::WebContents& contents) {
  auto* profile = Profile::FromBrowserContext(contents.GetBrowserContext());
  const GURL url = contents.GetLastCommittedURL();
  if (!profile || profile->IsOffTheRecord() || aux::ghost::IsGhost(&contents) ||
      !url.SchemeIsHTTPOrHTTPS() ||
      !experiments::IsOn(profile, experiments::Experiment::kSinceLastVisit))
    return nullptr;
  auto row = std::make_unique<views::View>();
  row->SetLayoutManager(std::make_unique<views::FlexLayout>())
      ->SetOrientation(views::LayoutOrientation::kHorizontal)
      .SetCrossAxisAlignment(views::LayoutAlignment::kCenter)
      .SetInteriorMargin(gfx::Insets::VH(3, 0));

  const std::u16string title =
      l10n_util::GetStringFUTF16(IDS_AUX_SITE_SINCE_VISIT, base::UTF8ToUTF16(url.host()));
  auto* label = row->AddChildView(std::make_unique<views::Label>(title));
  label->SetSubpixelRenderingEnabled(false);
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label->SetMultiLine(true);
  label->SetAllowCharacterBreak(true);
  label->SetProperty(views::kFlexBehaviorKey,
                     views::FlexSpecification(views::LayoutOrientation::kHorizontal,
                                              views::MinimumFlexSizeRule::kScaleToMinimum,
                                              views::MaximumFlexSizeRule::kUnbounded,
                                              /*adjust_height_for_width=*/true));
  label->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, 8));

  auto* toggle = row->AddChildView(std::make_unique<views::ToggleButton>());
  toggle->GetViewAccessibility().SetName(title);
  toggle->SetIsOn(since_visit::IsSiteOn(profile, url));
  // The panel closes when the page changes, so the profile and site outlive the row.
  toggle->SetCallback(base::BindRepeating(
      [](Profile* profile, GURL url, views::ToggleButton* toggle) {
        since_visit::SetSiteOn(profile, url, toggle->GetIsOn());
      },
      base::Unretained(profile), url, base::Unretained(toggle)));
  return row;
}

}  // namespace aux
