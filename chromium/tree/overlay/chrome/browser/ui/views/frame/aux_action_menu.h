// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ACTION_MENU_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ACTION_MENU_H_

#include <memory>

#include "base/functional/callback.h"
#include "ui/base/mojom/menu_source_type.mojom-forward.h"
#include "ui/gfx/geometry/rect.h"

namespace ui {
class MenuModel;
}
namespace views {
class MenuModelAdapter;
class MenuRunner;
class Widget;
}

namespace aux {
// The model and its submenus belong to the caller, as with MenuRunner. Use
// Views for the same glass, keyboard navigation and submenus on both paths.
// A point keeps the right-click location. A button gets a matching toggle.
class ActionMenu {
 public:
  explicit ActionMenu(ui::MenuModel* model, base::RepeatingClosure closed = {});
  ~ActionMenu();

  void Run(views::Widget* owner, const gfx::Rect& trigger,
           ui::mojom::MenuSourceType source);
  void Cancel();
  bool IsRunning() const;

 private:
  std::unique_ptr<views::MenuModelAdapter> adapter_;
  std::unique_ptr<views::MenuRunner> runner_;
};
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ACTION_MENU_H_
