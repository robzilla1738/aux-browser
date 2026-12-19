// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/aux_dark_page_row.h"

#include <array>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/aux/aux_dark_pages.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/models/simple_combobox_model.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/combobox/combobox.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/layout/flex_layout_types.h"
#include "ui/views/view.h"
#include "ui/views/view_class_properties.h"
#include "url/gurl.h"

namespace aux {
namespace {

namespace dark = dark_pages;

// In the combobox's order.
constexpr std::array kChoices = {dark::SiteChoice::kOn, dark::SiteChoice::kOff,
                                  dark::SiteChoice::kDefault};

void Choose(Profile* profile, GURL url, views::Combobox* box) {
  if (const auto index = box->GetSelectedIndex(); index && *index < kChoices.size())
    dark::SetSiteChoice(profile, url, kChoices[*index]);
}

}  // namespace

std::unique_ptr<views::View> CreateAuxDarkPageRow(content::WebContents& contents) {
  if (!dark::CanToggle(&contents)) return nullptr;
  auto* profile = Profile::FromBrowserContext(contents.GetBrowserContext());
  const GURL url = dark::PageUrl(contents);
  auto row = std::make_unique<views::View>();
  row->SetLayoutManager(std::make_unique<views::FlexLayout>())
      ->SetOrientation(views::LayoutOrientation::kHorizontal)
      .SetCrossAxisAlignment(views::LayoutAlignment::kCenter)
      .SetInteriorMargin(gfx::Insets::VH(3, 0));
  const std::u16string title =
      l10n_util::GetStringFUTF16(IDS_AUX_SITE_DARK_PAGE, base::UTF8ToUTF16(url.host()));
  auto* label = row->AddChildView(std::make_unique<views::Label>(title));
  label->SetSubpixelRenderingEnabled(false);
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label->SetMultiLine(true);
  label->SetAllowCharacterBreak(true);
  // A long site name wraps the label onto a second line, and the row grows to
  // hold it rather than cutting the name off.
  label->SetProperty(views::kFlexBehaviorKey,
                     views::FlexSpecification(views::LayoutOrientation::kHorizontal,
                                              views::MinimumFlexSizeRule::kScaleToMinimum,
                                              views::MaximumFlexSizeRule::kUnbounded,
                                              /*adjust_height_for_width=*/true));
  label->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, 8));
  std::vector<ui::SimpleComboboxModel::Item> items;
  for (int message : {IDS_AUX_SITE_DARK_PAGE_ON, IDS_AUX_SITE_DARK_PAGE_OFF,
                      IDS_AUX_SITE_DARK_PAGE_DEFAULT})
    items.emplace_back(l10n_util::GetStringUTF16(message));
  auto* box = row->AddChildView(std::make_unique<views::Combobox>(
      std::make_unique<ui::SimpleComboboxModel>(std::move(items))));
  box->GetViewAccessibility().SetName(title);
  const auto current = dark::GetSiteChoice(profile, url);
  for (size_t i = 0; i < kChoices.size(); ++i)
    if (kChoices[i] == current) box->SetSelectedIndex(i);
  // The panel closes when the page changes, so the profile and site outlive the row.
  box->SetCallback(base::BindRepeating(&Choose, base::Unretained(profile), url,
                                       base::Unretained(box)));
  return row;
}

}  // namespace aux
