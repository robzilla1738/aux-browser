// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_TOAST_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_TOAST_H_

#include <string>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "ui/views/view.h"
#include "ui/views/view_targeter_delegate.h"

namespace views {
class Label;
class LabelButton;
}  // namespace views

namespace aux {
// The sidebar's one toast: a slim pane (the popup surface, aux_popup_surface.h)
// floating a little above the sidebar's foot, over the list rather than in it,
// so nothing moves when it comes and goes. It says what just happened ("Chat
// archived", "Tab closed") and, when that can be taken back, offers Undo as a
// small button of the pane's own. It slides up into place and back down.
// Whoever shows a note decides how long it stays and puts it away: the Tabs
// list's notes and the Library's undo both speak through it.
class AuxSidebarToast final : public views::View,
                              public views::ViewTargeterDelegate {
  METADATA_HEADER(AuxSidebarToast, views::View)

 public:
  AuxSidebarToast();
  ~AuxSidebarToast() override;

  // Shows `message` for `owner`, replacing any note showing; `undo`, when set,
  // is what the button runs. The button says Undo unless `action` names it
  // ("Manage", "Sign In").
  void Show(const void* owner, const std::u16string& message,
            base::RepeatingClosure undo, const std::u16string& action = {});
  // Puts `owner`'s note away; another owner's stays.
  void Hide(const void* owner);
  // Whether a note would be seen: the sidebar is drawn and wide enough for
  // one, not the collapsed strip or a hidden sidebar.
  bool CanShow() const;
  // Shows `message`, which nothing takes back, and puts it away after a few
  // seconds: what a command just did ("Blocking paused on example.com").
  void ShowPassing(const std::u16string& message);
  // The top of what sits at the sidebar's foot (the media card, the footer):
  // the toast floats just above it. The sidebar's every layout sets it, so a
  // showing note follows the sidebar's width too.
  void SetFloor(int floor);

  // views::View:
  void OnThemeChanged() override;
  void OnPaintBackground(gfx::Canvas* canvas) override;
  // views::ViewTargeterDelegate:
  bool DoesIntersectRect(const views::View* target,
                         const gfx::Rect& rect) const override;

 private:
  // Sizes the pane to the sidebar, hiding it while the sidebar is too narrow
  // and bringing it in when it fits again.
  void Place();
  // Slides the pane up into place and in.
  void Appear();
  gfx::Rect Pane() const;

  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::LabelButton> undo_ = nullptr;
  base::RepeatingClosure on_undo_;
  raw_ptr<const void> owner_ = nullptr;
  // Puts a passing note away; its address is that note's owner.
  base::OneShotTimer passing_;
  int floor_ = 0;
  bool shown_ = false;
  base::WeakPtrFactory<AuxSidebarToast> weak_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SIDEBAR_TOAST_H_
