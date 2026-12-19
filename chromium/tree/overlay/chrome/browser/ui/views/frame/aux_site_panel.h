// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SITE_PANEL_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SITE_PANEL_H_

#include <memory>
#include <string>

#include "base/functional/callback_forward.h"
#include "base/memory/weak_ptr.h"
#include "build/build_config.h"
#include "ui/base/mojom/menu_source_type.mojom-forward.h"
#if BUILDFLAG(IS_MAC)
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#endif

class BrowserWindowInterface;
class GURL;
class ToolbarActionViewModel;

namespace content {
class WebContents;
}
namespace gfx {
class Point;
}
namespace views {
class MenuRunner;
class View;
class Widget;
}

namespace aux {
// Owns the active context-menu MenuRunner for an extension action strip/grid.
// Builds the ExtensionContextMenuModel lazily on right-click (never during tile
// rebuilds / OnPinnedActionsChanged) and releases any previous MenuRunner
// before calling GetContextMenu(), preventing use-after-free when toggling pin
// state from inside the context menu.
class ExtensionActionContextMenuRunner final {
 public:
  ExtensionActionContextMenuRunner();
  ExtensionActionContextMenuRunner(const ExtensionActionContextMenuRunner&) = delete;
  ExtensionActionContextMenuRunner& operator=(
      const ExtensionActionContextMenuRunner&) = delete;
  ~ExtensionActionContextMenuRunner();

  // Lazily requests `action->GetContextMenu(...)` and runs it anchored at
  // `point` in `widget`. Returns false if no menu could be opened.
  bool Show(views::Widget* widget,
            ToolbarActionViewModel* action,
            const gfx::Point& point,
            ui::mojom::MenuSourceType source,
            int32_t run_types = 0);
  void OnActionRemoved(const std::string& action_id);
  void Close();

  bool IsRunning() const;
  const std::string& active_action_id() const { return action_id_; }

 private:
  void OnClosed();

  std::string action_id_;
  std::unique_ptr<views::MenuRunner> runner_;
  base::WeakPtrFactory<ExtensionActionContextMenuRunner> weak_factory_{this};
};

// The address field opens site actions, extensions and connection details for this page.
views::Widget* ShowAuxSitePanel(BrowserWindowInterface& browser,
                                content::WebContents& contents,
                                views::View& anchor,
                                base::RepeatingClosure show_page_info,
                                bool sidebar = false);

#if BUILDFLAG(IS_MAC)
struct SharePickerPlacement {
  gfx::RectF rect;
  // True for flipped NSViews (NSRectEdgeMaxY = bottom edge), false for
  // standard unflipped NSViews (NSRectEdgeMinY = bottom edge).
  bool prefer_max_y = false;
};

SharePickerPlacement ComputeSharePickerPlacement(
    const gfx::Rect& anchor_in_widget,
    float view_height,
    bool is_flipped);

// The macOS share sheet for `url`, under `anchor`.
void ShowAuxSharePicker(views::View& anchor, const GURL& url);
#endif
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SITE_PANEL_H_
