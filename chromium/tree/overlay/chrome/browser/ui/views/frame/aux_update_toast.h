// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_UPDATE_TOAST_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_UPDATE_TOAST_H_

#include <memory>
#include <optional>
#include <string>

#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/timer/timer.h"
#include "ui/views/view.h"
#include "ui/views/view_observer.h"
#include "ui/views/view_targeter_delegate.h"

namespace views {
class Label;
class LabelButton;
}  // namespace views

namespace aux {
class UpdateToastGlyph;

// Show the update action at the bottom right of the current window.
class AuxUpdateToast final : public views::View,
                             public views::ViewObserver,
                             public views::ViewTargeterDelegate {
  METADATA_HEADER(AuxUpdateToast, views::View)

 public:
  // Floats over `area`'s bottom-right corner; `area` is a sibling.
  explicit AuxUpdateToast(views::View* area);
  ~AuxUpdateToast() override;

  // views::View:
  void AddedToWidget() override;
  void OnThemeChanged() override;
  void OnPaintBackground(gfx::Canvas* canvas) override;
  // views::ViewObserver:
  void OnViewBoundsChanged(views::View* observed) override;
  void OnViewVisibilityChanged(views::View* observed,
                               views::View* starting,
                               bool visible) override;
  void OnViewIsDeleting(views::View* observed) override;
  // views::ViewTargeterDelegate:
  bool DoesIntersectRect(const views::View* target, const gfx::Rect& rect) const override;

  // From the updater's state notification (aux_update_toast.mm).
  void Update(std::optional<std::string> stage, std::optional<double> progress);

 private:
  void Act(const char* action);
  void Dismiss();
  void Present(bool shown);
  void Place();
  gfx::Rect Pane() const;
  SkColor Blue() const;

  raw_ptr<views::View> area_;
  base::ScopedObservation<views::View, views::ViewObserver> area_observation_{this};
  raw_ptr<UpdateToastGlyph> glyph_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<views::Label> percent_ = nullptr;
  raw_ptr<views::LabelButton> action_ = nullptr;
  raw_ptr<views::LabelButton> close_ = nullptr;
  std::optional<std::string> stage_;
  // The step whose toast the person put away.
  std::optional<std::string> dismissed_;
  bool shown_ = false;
  struct Observer;
  std::unique_ptr<Observer> observer_;
  base::WeakPtrFactory<AuxUpdateToast> weak_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_UPDATE_TOAST_H_
