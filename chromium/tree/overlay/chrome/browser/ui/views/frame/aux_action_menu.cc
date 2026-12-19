// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_action_menu.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_id.h"
#include "ui/display/screen.h"
#include "ui/views/border.h"
#include "ui/views/controls/menu/menu_item_view.h"
#include "ui/views/controls/menu/menu_model_adapter.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/controls/menu/submenu_view.h"
#include "ui/views/style/typography.h"
#include "ui/views/vector_icons.h"
#include "ui/views/view_tracker.h"
#include "ui/views/widget/widget.h"

namespace aux {
ActionMenu::ActionMenu(ui::MenuModel* model, base::RepeatingClosure closed)
    : adapter_(std::make_unique<views::MenuModelAdapter>(model, std::move(closed))) {}

ActionMenu::~ActionMenu() = default;

void ActionMenu::Run(views::Widget* owner, const gfx::Rect& trigger,
                     ui::mojom::MenuSourceType source) {
  auto menu = adapter_->CreateMenu();
  auto* list = menu->GetSubmenu();
  if (!list) return;
  views::ViewTracker origin(list);
  auto position = views::MenuAnchorPosition::kTopLeft;
  gfx::Rect bounds = trigger;
  int flags = views::MenuRunner::HAS_MNEMONICS;
  if (trigger.IsEmpty()) {
    flags |= views::MenuRunner::CONTEXT_MENU;
  } else {
    // Put a real button in the menu rather than a fake command in the
    // model. Neither selecting the title nor releasing over it can dispatch
    // the first action. The toggle belongs to the edge nearest the control.
    constexpr int icon_size = 16;
    constexpr int edge = kPopupControlHeight / 2 - icon_size / 2;
    constexpr int inset = kPopupInset + kPopupControlHeight / 2;
    if (owner) SuppressPopupTrigger(*owner, trigger);
    const gfx::Point pivot = trigger.CenterPoint();
    const auto screen = display::Screen::Get()->GetDisplayNearestPoint(pivot).work_area();
    list->set_minimum_preferred_width(240);
    const auto size = list->GetPreferredSize({});
    const bool above = pivot.y() + size.height() + inset > screen.bottom() &&
                       pivot.y() > screen.CenterPoint().y();
    const bool right = pivot.x() + size.width() + inset > screen.right();
    auto toggle = std::make_unique<views::LabelButton>(
        base::BindRepeating(&views::MenuItemView::Cancel, base::Unretained(menu.get())),
        l10n_util::GetStringUTF16(IDS_DOWNLOAD_MORE_ACTIONS));
    toggle->SetImageModel(views::Button::STATE_NORMAL, ui::ImageModel::FromVectorIcon(
        views::kMoreHorizIcon, ui::kColorMenuItemForeground, icon_size));
    toggle->SetImageLabelSpacing(8);
    toggle->SetLabelStyle(views::style::STYLE_BODY_3_EMPHASIS);
    toggle->SetHorizontalAlignment(right ? gfx::ALIGN_RIGHT : gfx::ALIGN_LEFT);
    toggle->SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, edge)));
    toggle->SetEnabledTextColors(ui::kColorMenuItemForeground);
    toggle->SetPreferredSize(gfx::Size(180, kPopupControlHeight));
    origin.SetView(list->AddChildViewAt(std::move(toggle),
                                       above ? list->children().size() : 0));
    bounds = gfx::Rect(pivot.x() - inset, pivot.y() + (above ? inset : -inset),
                       inset * 2, 0);
    if (right) position = views::MenuAnchorPosition::kTopRight;
  }
  runner_ = std::make_unique<views::MenuRunner>(std::move(menu), flags);
  runner_->RunMenuAt(owner, nullptr, bounds, position, source);
  // Showing a menu can synchronously release its owner. The tracker is local
  // and its view belongs to the menu, never the row under the pointer.
  auto* view = origin.view();
  if (view && view->GetWidget() && view->GetWidget()->IsVisible())
    RevealFromAnchor(*view, *view->GetWidget(), trigger);
}

void ActionMenu::Cancel() {
  if (runner_) runner_->Cancel();
}

bool ActionMenu::IsRunning() const {
  return runner_ && runner_->IsRunning();
}
}  // namespace aux
