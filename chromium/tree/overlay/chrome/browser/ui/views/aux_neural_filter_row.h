// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_AUX_NEURAL_FILTER_ROW_H_
#define CHROME_BROWSER_UI_VIEWS_AUX_NEURAL_FILTER_ROW_H_

#include <memory>
#include <optional>
#include <string>

#include "base/functional/callback_forward.h"

class BrowserWindowInterface;
class Profile;
namespace content {
class WebContents;
}
namespace views {
class View;
}

namespace aux {

// Collapsible "Content filters" row for the Site Panel: stays as a single
// quiet 34px row when collapsed (showing muted count only when > 0), and
// expands inline to add, toggle, or remove natural-language Space or global
// mute rules. Null on non-http(s), off-the-record, and Ghost pages.
std::unique_ptr<views::View> CreateAuxNeuralFilterRow(
    BrowserWindowInterface& browser,
    content::WebContents& contents,
    base::RepeatingClosure on_resize,
    base::RepeatingClosure on_close);

// Direct factory for Views unit tests that do not construct a BrowserWindow.
std::unique_ptr<views::View> CreateAuxNeuralFilterRowForTesting(
    Profile* profile,
    std::optional<int> tab_id,
    std::string space_id,
    base::RepeatingClosure on_resize,
    base::RepeatingClosure on_close);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_AUX_NEURAL_FILTER_ROW_H_
