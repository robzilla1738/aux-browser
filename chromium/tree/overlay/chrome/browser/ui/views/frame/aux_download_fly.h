// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_FLY_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_FLY_H_

#include <optional>

#include "base/functional/callback_forward.h"
#include "base/time/time.h"
#include "ui/gfx/geometry/point.h"

namespace content {
class WebContents;
}
namespace views {
class View;
}

namespace aux {

// How long a new download's chip takes to reach the Downloads button.
inline constexpr base::TimeDelta kDownloadFly = base::Milliseconds(560);

// Where the chip's center is at `progress` (0 to 1) of its way from `start`
// to `end`: an arc that leaves quickly, rises a little over the straight line
// and settles into the button, as Safari's does.
gfx::Point DownloadFlyPoint(const gfx::Point& start, const gfx::Point& end, double progress);

// A new download's chip flies from where it began in `contents` (the pointer,
// when it is over the page, else the page's center) to `target`, the Downloads
// button in the sidebar's footer or beside More in the toolbar, in a window of
// its own over the page. It lands on the target's center, or on `landing` for
// a target still moving into place. It cleans itself up when it lands. Returns
// false if no flight can be shown.
bool ShowAuxDownloadFly(content::WebContents* contents,
                        const views::View& target,
                        base::OnceClosure landed,
                        std::optional<gfx::Point> landing = std::nullopt);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOAD_FLY_H_
