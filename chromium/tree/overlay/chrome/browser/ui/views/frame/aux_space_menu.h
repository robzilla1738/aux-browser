// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_MENU_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_MENU_H_
#include <memory>
#include <string>
#include <vector>
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/base/mojom/menu_source_type.mojom-forward.h"
#include "ui/gfx/geometry/point.h"
#include "ui/views/view_tracker.h"
class BrowserWindowInterface;
namespace ui { class Accelerator; }
namespace views { class View; class Widget; }
namespace aux {
class ActionMenu;
// Look up the Space again when a menu action commits. The picker may have outlived it.
void EditAuxSpaceTheme(BrowserWindowInterface&, views::View& anchor, const std::string& id);
base::WeakPtr<views::Widget> ChangeAuxSpaceIcon(
    BrowserWindowInterface&, views::View& anchor, const std::string& id,
    base::OnceClosure closed = {}, base::OnceClosure picked = {});
void RenameAuxSpace(BrowserWindowInterface&, views::View& anchor, const std::string& id);
void DeleteAuxSpace(BrowserWindowInterface&, const std::string& id);
bool OpenSpace(BrowserWindowInterface&, const std::string& group, const std::string& id);
// Deletes a Space from any data group, after the same confirmation. A Space in
// this window's group goes through DeleteAuxSpace; an isolated group's only
// Space deletes its group's profile; any other opens there first.
void DeleteAuxSpaceInGroup(BrowserWindowInterface&, const std::string& group, const std::string& id);
// Copies the Space, its theme and open entries into data group `group`.
void DuplicateAuxSpace(BrowserWindowInterface&, const std::string& id, const std::string& group);
struct MoveSpaceSignInsResult {
  bool moved = false;
  std::string new_space_id;
  std::string error;
};
using MoveSpaceSignInsCallback = base::OnceCallback<void(MoveSpaceSignInsResult)>;
// Moves Space `(group, id)` to another data group's sign-ins after user
// confirmation: empty `target_group` creates a new isolated data group
// ("Use separate sign-ins…"); a non-empty `target_group` moves it into that
// existing group ("Share sign-ins with…"). `done` always runs once.
void MoveAuxSpaceSignIns(BrowserWindowInterface&,
                         const std::string& group,
                         const std::string& id,
                         const std::string& target_group,
                         MoveSpaceSignInsCallback done = {});
// The sidebar's Create a Space panel.
void ShowAuxSpaceCreation(BrowserWindowInterface&);
// A Space's menu: on a right-click of its icon, and with tabs across the top
// inside the window's own menu, which has no Space icon to press.
class AuxSpaceMenu final : public ui::SimpleMenuModel::Delegate {
 public:
  // What the commands open is anchored to `anchor`.
  AuxSpaceMenu(BrowserWindowInterface&, views::View& anchor, std::string id);
  ~AuxSpaceMenu() override;
  void RunAt(const gfx::Point& point, ui::mojom::MenuSourceType source);
  // Adds the menu's items to `model`, once. Its delegate passes the commands
  // Owns() names back here; this has to outlive it.
  void AppendTo(ui::SimpleMenuModel& model);
  static bool Owns(int command);
  // ui::SimpleMenuModel::Delegate:
  bool GetAcceleratorForCommandId(int command, ui::Accelerator* accelerator) const override;
  void ExecuteCommand(int command, int event_flags) override;
 private:
  base::WeakPtr<BrowserWindowInterface> browser_;
  views::ViewTracker anchor_;
  const std::string id_;
  ui::SimpleMenuModel model_{this};
  ui::SimpleMenuModel share_sign_ins_model_{this};
  std::vector<std::string> share_sign_ins_groups_;
  ui::SimpleMenuModel duplicate_model_{this};
  std::vector<std::string> duplicate_groups_;
  std::unique_ptr<ActionMenu> runner_;
};
}  // namespace aux
#endif
