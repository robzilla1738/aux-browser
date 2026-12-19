// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_AUX_SINCE_VISIT_ROW_H_
#define CHROME_BROWSER_UI_VIEWS_AUX_SINCE_VISIT_ROW_H_

#include <memory>

namespace content {
class WebContents;
}
namespace views {
class View;
}

namespace aux {

// "Show changes since last visit" with a switch, for the site panel: Aux keeps a reading of the
// site's pages and shows the Updated pill when one changed. Null
// for pages it never applies to (Aux's own pages, chrome://, off the record), and with Since last
// visit switched off in Settings › Experiments.
std::unique_ptr<views::View> CreateAuxSinceVisitRow(content::WebContents& contents);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_AUX_SINCE_VISIT_ROW_H_
