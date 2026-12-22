// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/aux_dark_page_row.h"

#include <algorithm>
#include <array>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/aux/aux_dark_pages.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/views/aux_site_row.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/view.h"
#include "url/gurl.h"

namespace aux {
namespace {

namespace dark = dark_pages;

// In the menu's order.
constexpr std::array kChoices = {dark::SiteChoice::kOn, dark::SiteChoice::kOff,
                                  dark::SiteChoice::kDefault};

#include "chrome/browser/ui/views/frame/aux_site_row_icons.inc"

}  // namespace

std::unique_ptr<views::View> CreateAuxDarkPageRow(content::WebContents& contents) {
  if (!dark::CanToggle(&contents)) return nullptr;
  auto* profile = Profile::FromBrowserContext(contents.GetBrowserContext());
  const GURL url = dark::PageUrl(contents);
  std::vector<std::u16string> names;
  for (int message : {IDS_AUX_SITE_DARK_PAGE_ON, IDS_AUX_SITE_DARK_PAGE_OFF,
                      IDS_AUX_SITE_DARK_PAGE_DEFAULT})
    names.push_back(l10n_util::GetStringUTF16(message));
  const auto current = std::ranges::find(kChoices, dark::GetSiteChoice(profile, url));
  // The panel closes when the page changes, so the profile and site outlive the row.
  auto row = std::make_unique<SiteChoiceRow>(
      kSiteDarkPageIcon, l10n_util::GetStringUTF16(IDS_AUX_SITE_DARK_PAGE_SHORT),
      std::move(names), current - kChoices.begin(),
      base::BindRepeating(
          [](Profile* profile, const GURL& url, size_t choice) {
            dark::SetSiteChoice(profile, url, kChoices[choice]);
          },
          base::Unretained(profile), url));
  // The panel is about this site already; the tip and screen readers name it.
  row->SetFullName(
      l10n_util::GetStringFUTF16(IDS_AUX_SITE_DARK_PAGE, base::UTF8ToUTF16(url.host())));
  return row;
}

}  // namespace aux
