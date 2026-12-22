// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/aux_since_visit_row.h"

#include "base/functional/bind.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/aux/aux_since_visit.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/views/aux_site_row.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/view.h"
#include "url/gurl.h"

namespace aux {
namespace {
#include "chrome/browser/ui/views/frame/aux_site_row_icons.inc"
}  // namespace

std::unique_ptr<views::View> CreateAuxSinceVisitRow(content::WebContents& contents) {
  auto* profile = Profile::FromBrowserContext(contents.GetBrowserContext());
  const GURL url = contents.GetLastCommittedURL();
  if (!profile || profile->IsOffTheRecord() || aux::ghost::IsGhost(&contents) ||
      !url.SchemeIsHTTPOrHTTPS() ||
      !experiments::IsOn(profile, experiments::Experiment::kSinceLastVisit))
    return nullptr;
  // The panel closes when the page changes, so the profile and site outlive the row.
  auto row = std::make_unique<SiteSwitchRow>(
      kSiteSinceVisitIcon, l10n_util::GetStringUTF16(IDS_AUX_SITE_SINCE_VISIT_SHORT),
      since_visit::IsSiteOn(profile, url),
      base::BindRepeating(
          [](Profile* profile, const GURL& url, bool on) {
            since_visit::SetSiteOn(profile, url, on);
          },
          base::Unretained(profile), url));
  row->SetFullName(
      l10n_util::GetStringFUTF16(IDS_AUX_SITE_SINCE_VISIT, base::UTF8ToUTF16(url.host())));
  return row;
}

}  // namespace aux
