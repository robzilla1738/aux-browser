// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_AUX_DARK_PAGE_ROW_H_
#define CHROME_BROWSER_UI_VIEWS_AUX_DARK_PAGE_ROW_H_

#include <memory>

namespace content {
class WebContents;
}
namespace views {
class View;
}

namespace aux {

// "Dark page" with On, Off and Use default for this site, for the site panel. Null for pages
// Dark pages never applies to (Aux's own pages, chrome://, extensions).
std::unique_ptr<views::View> CreateAuxDarkPageRow(content::WebContents& contents);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_AUX_DARK_PAGE_ROW_H_
