// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <utility>

#include "base/location.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/task/single_thread_task_runner.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "third_party/skia/include/core/SkClipOp.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/base/class_property.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/compositor/layer.h"
#include "ui/display/screen.h"
#include "ui/events/event.h"
#include "ui/events/event_handler.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/geometry/vector2d.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/skia_paint_util.h"
#include "ui/gfx/text_constants.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/event_monitor.h"
#include "ui/views/style/typography.h"
#include "ui/views/view.h"
#include "ui/views/view_observer.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"

namespace aux {
namespace {
// How far a pane inside the window blurs what it covers: enough that a row of
// text under it is a soft shape, never letters.
constexpr float kBlurSigma = 24.f;

// The pane's edge, as faint on a near-black pane as its sheen (AuxRimAlpha).
SkColor Hairline(SkColor hairline, SkColor fill) {
  return SkColorSetA(hairline, AuxRimAlpha(fill, SkColorGetA(hairline)));
}

// A bubble's widget and delegate, held from the bubble's making until its
// window is gone, then destroyed there and then, the widget before its
// delegate: its views and its delegate end in the same moment its window
// does, before anything the window was part of (its browser, its profile)
// can go. It owns itself: nothing else keeps a bubble.
class OwnedBubble final : public views::WidgetObserver {
 public:
  explicit OwnedBubble(std::unique_ptr<views::BubbleDialogDelegate> delegate)
      : delegate_(std::move(delegate)),
        widget_(views::BubbleDialogDelegate::CreateBubble(delegate_.get())) {
    // Suppress ShortcutTips on the bubble's anchor view (if any) for the
    // bubble's lifetime so a shortcut tooltip never paints over the popup.
    // ShortcutTip's own TipBubble passes a null anchor view.
    if (views::View* anchor = delegate_->GetAnchorView()) {
      tip_suppression_.emplace(*anchor);
    }
    observation_.Observe(widget_.get());
    Arm();
  }

  views::Widget* widget() { return widget_.get(); }

 private:
  // The widget gives a client-owned widget's close to this callback, both a
  // request to close and, last of all, its window being gone; there the
  // widget is to be destroyed (Widget::OnNativeWidgetDestroyed).
  void Arm() {
    widget_->MakeCloseSynchronous(
        base::BindOnce(&OwnedBubble::OnClose, base::Unretained(this)));
  }
  void OnClose(views::Widget::ClosedReason reason) {
    if (window_gone_) {
      delete this;
      return;
    }
    // Asked to close: the bubble closes as any bubble does, through its
    // delegate's say and its popover's fade.
    widget_->CloseWithReason(reason);
    if (!window_gone_) {
      Arm();
      return;
    }
    // Its window went at once, while the widget was still on the stack.
    base::SingleThreadTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, this);
  }
  // views::WidgetObserver: just before the widget hands over its close.
  void OnWidgetDestroyed(views::Widget*) override {
    tip_suppression_.reset();
    observation_.Reset();
    window_gone_ = true;
  }

  std::unique_ptr<views::BubbleDialogDelegate> delegate_;
  std::unique_ptr<views::Widget> widget_;
  std::optional<ShortcutTip::ScopedSuppression> tip_suppression_;
  base::ScopedObservation<views::Widget, views::WidgetObserver> observation_{this};
  bool window_gone_ = false;
};

// Keep the guard on the button itself. Its popup may be gone by the time
// AppKit sends the enter underneath it. No timer or focus change re-arms it.
class HoverGuard final : public views::ViewObserver, public ui::EventObserver {
 public:
  explicit HoverGuard(views::Button& button) : button_(button) {}
  void Arm(gfx::Rect bounds);
  void OnEvent(const ui::Event&) override {
    if (!bounds_.Contains(motion_->GetLastMouseLocation())) Disarm();
  }
  void OnViewIsDeleting(views::View*) override { Disarm(); }

 private:
  void Disarm();
  void ClearHover() {
    // Keep pressed, keyboard focus and disabled states intact.
    if (button_->GetState() == views::Button::STATE_HOVERED)
      button_->SetState(views::Button::STATE_NORMAL);
  }
  const raw_ref<views::Button> button_;
  gfx::Rect bounds_;
  std::unique_ptr<views::EventMonitor> motion_;
  base::CallbackListSubscription state_;
  std::optional<ShortcutTip::ScopedSuppression> quiet_tip_;
  base::ScopedObservation<views::View, views::ViewObserver> observation_{this};
};

// An anchor's toggle, attached once and kept as long as the anchor is: it
// watches the presses on it (its children's too) for the popup it last opened.
class PopupToggle final : public ui::EventHandler,
                          public views::ViewObserver,
                          public views::WidgetObserver {
 public:
  static PopupToggle& For(views::View& anchor);
  void Opened(views::Widget& popup) {
    SuppressPopupHover(*anchor_);
    ReleasePopup();
    popup_ = popup.GetWeakPtr();
    popup_observation_.Observe(&popup);
    tip_suppression_.emplace(*anchor_);
    if (popup.IsVisible()) Reveal(popup);
  }

 private:
  void Reveal(views::Widget& popup) {
    if (revealed_ || popup.IsClosed() || !anchor_->GetWidget()) return;
    revealed_ = true;
    RevealFromAnchor(*anchor_, popup);
  }

  void OnWidgetVisibilityChanged(views::Widget* popup, bool visible) override {
    if (visible) Reveal(*popup);
  }

  explicit PopupToggle(views::View& anchor);
  ~PopupToggle() override = default;

  // ui::EventHandler, ahead of the anchor:
  void OnMouseEvent(ui::MouseEvent* event) override {
    switch (event->type()) {
      case ui::EventType::kMousePressed:
        // Deactivation can precede this press within the same event. Keep
        // that press paired, but allow a fresh press during the exit fade.
        closing_press_ = popup_ && (!popup_->IsClosed() || closing_event_);
        if (closing_press_ && !popup_->IsClosed()) popup_->Close();
        break;
      case ui::EventType::kMouseDragged:
        break;
      case ui::EventType::kMouseReleased:
        if (!std::exchange(closing_press_, false)) return;
        event->SetHandled();
        return;
      default:
        return;
    }
    if (closing_press_) event->SetHandled();
  }
  // views::ViewObserver:
  void OnViewIsDeleting(views::View* anchor) override;
  // views::WidgetObserver:
  void OnWidgetClosing(views::Widget*) override {
    SuppressPopupHover(*anchor_);
    ReleasePopup();
    closing_event_ = true;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce([](base::WeakPtr<PopupToggle> toggle) {
          if (toggle) toggle->closing_event_ = false;
        }, weak_factory_.GetWeakPtr()));
  }
  void OnWidgetDestroyed(views::Widget*) override { ReleasePopup(); }

  void ReleasePopup() {
    revealed_ = false;
    popup_observation_.Reset();
    tip_suppression_.reset();
  }

  const raw_ref<views::View> anchor_;
  base::WeakPtr<views::Widget> popup_;
  bool closing_press_ = false;
  bool closing_event_ = false;
  bool revealed_ = false;
  std::optional<ShortcutTip::ScopedSuppression> tip_suppression_;
  base::ScopedObservation<views::View, views::ViewObserver> observation_{this};
  base::ScopedObservation<views::Widget, views::WidgetObserver>
      popup_observation_{this};
  base::WeakPtrFactory<PopupToggle> weak_factory_{this};
};
}  // namespace
}  // namespace aux

DEFINE_UI_CLASS_PROPERTY_TYPE(aux::HoverGuard*)
DEFINE_UI_CLASS_PROPERTY_TYPE(aux::PopupToggle*)

namespace aux {
namespace {
DEFINE_UI_CLASS_PROPERTY_KEY(PopupToggle*, kPopupToggleKey, nullptr)
DEFINE_UI_CLASS_PROPERTY_KEY(HoverGuard*, kHoverGuardKey, nullptr)

void HoverGuard::Arm(gfx::Rect bounds) {
  bounds_ = bounds;
  if (motion_) return;
  button_->SetProperty(kHoverGuardKey, this);
  observation_.Observe(&*button_);
  quiet_tip_.emplace(*button_);
  motion_ = views::EventMonitor::CreateApplicationMonitor(
      this, button_->GetWidget()->GetNativeWindow(),
      {ui::EventType::kMouseMoved, ui::EventType::kMouseDragged,
       ui::EventType::kMousePressed});
  state_ = button_->AddStateChangedCallback(
      base::BindRepeating(&HoverGuard::ClearHover, base::Unretained(this)));
  button_->SchedulePaint();
  ClearHover();
}

void HoverGuard::Disarm() {
  button_->ClearProperty(kHoverGuardKey);
  delete this;
}

void GuardButton(views::Button& button, gfx::Rect bounds) {
  auto* guard = button.GetProperty(kHoverGuardKey);
  if (!guard) guard = new HoverGuard(button);
  guard->Arm(bounds);
}

PopupToggle& PopupToggle::For(views::View& anchor) {
  if (PopupToggle* toggle = anchor.GetProperty(kPopupToggleKey)) return *toggle;
  return *new PopupToggle(anchor);
}
PopupToggle::PopupToggle(views::View& anchor) : anchor_(anchor) {
  anchor.SetProperty(kPopupToggleKey, this);
  anchor.AddPreTargetHandler(this);
  observation_.Observe(&anchor);
}
void PopupToggle::OnViewIsDeleting(views::View*) {
  ReleasePopup();
  observation_.Reset();
  anchor_->RemovePreTargetHandler(this);
  anchor_->ClearProperty(kPopupToggleKey);
  delete this;
}
}  // namespace

bool PopupHoverSuppressed(const views::View& trigger) {
  return trigger.GetProperty(kHoverGuardKey) != nullptr;
}

void SuppressPopupHover(views::View& trigger) {
  auto* button = views::Button::AsButton(&trigger);
  if (!button || !button->GetWidget()) return;
  const auto bounds = button->GetBoundsInScreen();
  if (bounds.Contains(display::Screen::Get()->GetCursorScreenPoint()))
    GuardButton(*button, bounds);
}

// The copy in the popup can be a whole title row. Only suppress the original
// target area, so moving onto a neighbouring action works immediately.
void SuppressPopupTrigger(views::Widget& widget, const gfx::Rect& control) {
  auto point = display::Screen::Get()->GetCursorScreenPoint();
  auto* root = widget.GetRootView();
  if (!root || !control.Contains(point)) return;
  views::View::ConvertPointFromScreen(root, &point);
  for (auto* view = root->GetEventHandlerForPoint(point); view; view = view->parent()) {
    if (auto* button = views::Button::AsButton(view)) {
      GuardButton(*button, control);
      return;
    }
  }
}

gfx::Rect PopupHeaderAnchor(gfx::Rect control) {
  // A 32 point title row sits inside the panel's normal padding.
  // Anchor its centre, preserving the leading or trailing edge on either side.
  const int top = control.CenterPoint().y() - kPopupInset - 16;
  control.Inset(-kPopupInset);
  control.set_y(top - 1);
  control.set_height(1);
  return control;
}

PopupSurface GetPopupSurface(const views::View& view) {
  const ui::ColorProvider* colors = view.GetColorProvider();
  if (!colors) {
    // Not in a window yet: the default's own values, replaced by the theme's
    // when the view is added and its theme arrives.
    const SkColor shade = aux_theme::DefaultShade(false);
    const SkColor ink = color_utils::GetColorWithMaxContrast(shade);
    return {aux_theme::PopupFill(shade),
            Hairline(aux_theme::GlassHairline(shade), shade),
            SkColorSetA(ink, 0x29),
            aux_theme::PopupRowFill(shade),
            aux_theme::PopupRowFill(shade, true),
            ink,
            SkColorSetA(ink, 0xb8),
            aux_theme::GlassPopups()};
  }
  // The theme gives every popup these (aux_theme_editor.cc); a window with no
  // Aux theme on it, such as one in Increase Contrast, keeps Chromium's own.
  const SkColor fill = colors->GetColor(ui::kColorMenuBackground);
  return {fill,
          Hairline(colors->GetColor(ui::kColorBubbleBorder), fill),
          colors->GetColor(ui::kColorMenuSeparator),
          colors->GetColor(ui::kColorMenuItemBackgroundHighlighted),
          aux_theme::PopupRowFill(SkColorSetA(fill, SK_AlphaOPAQUE), true),
          colors->GetColor(ui::kColorMenuItemForeground),
          colors->GetColor(ui::kColorMenuItemForegroundSecondary),
          SkColorGetA(fill) != SK_AlphaOPAQUE};
}

int PopupRadiusAt(int inset) {
  return std::max(0, frame_metrics::PopoverRadius() - inset);
}

int PopupRowRadius() {
  return PopupRadiusAt(kPopupInset);
}

void PaintPopupField(gfx::Canvas* canvas,
                     const views::View& view,
                     float radius,
                     bool focused) {
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(SkColorSetA(GetPopupSurface(view).text,
                             focused ? kPopupFieldFocused : kPopupFieldFill));
  canvas->DrawRoundRect(gfx::RectF(view.GetLocalBounds()), radius, flags);
}

int PopupControlRadius() {
  return std::min(frame_metrics::ControlRadius(), kPopupControlHeight / 2);
}

PaneButton::PaneButton(PressedCallback pressed,
                       const std::u16string& text,
                       bool primary)
    : views::LabelButton(std::move(pressed), text), primary_(primary) {
  constexpr int kButtonPadding = 14;
  constexpr int kButtonMinWidth = 72;
  SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, kButtonPadding)));
  SetHorizontalAlignment(gfx::ALIGN_CENTER);
  SetLabelStyle(views::style::STYLE_BODY_3_MEDIUM);
  SetMinSize(gfx::Size(kButtonMinWidth, kPopupControlHeight));
  SetMaxSize(gfx::Size(0, kPopupControlHeight));
  StyleAuxFocusRing(this, /*inside=*/false, &PopupControlRadius);
}

PaneButton::~PaneButton() = default;

void PaneButton::OnThemeChanged() {
  views::LabelButton::OnThemeChanged();
  const SkColor ink = GetPopupSurface(*this).text;
  const SkColor fg =
      primary_ ? color_utils::GetColorWithMaxContrast(ink) : ink;
  SetEnabledTextColors(fg);
  SetTextColor(STATE_DISABLED, SkColorSetA(fg, 0x61));
}

void PaneButton::StateChanged(ButtonState old_state) {
  views::LabelButton::StateChanged(old_state);
  SchedulePaint();
}

double PaneButton::Heat() const {
  if (GetState() == STATE_PRESSED) {
    return 1;
  }
  if (gfx::Animation::PrefersReducedMotion()) {
    return GetState() == STATE_HOVERED ? 1 : 0;
  }
  return hover_animation().GetCurrentValue();
}

void PaneButton::OnPaintBackground(gfx::Canvas* canvas) {
  constexpr SkAlpha kQuietHot = 0x24;
  constexpr SkAlpha kPrimaryHot = 0xe0;
  const SkColor ink = SkColorSetA(GetPopupSurface(*this).text, SK_AlphaOPAQUE);
  const SkColor rest = primary_ ? ink : SkColorSetA(ink, kPopupFieldFill);
  const SkColor hot = SkColorSetA(ink, primary_ ? kPrimaryHot : kQuietHot);
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(gfx::Tween::ColorValueBetween(Heat(), rest, hot));
  canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), PopupControlRadius(),
                        flags);
}

BEGIN_METADATA(PaneButton)
END_METADATA

void PaintPopupSurface(gfx::Canvas* canvas,
                       const gfx::RectF& bounds,
                       const PopupSurface& surface) {
  const float radius = frame_metrics::PopoverRadius();
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(surface.fill);
  canvas->DrawRoundRect(bounds, radius, flags);
  // The system's material is a step lighter than what it covers, which is how
  // a popup's window stands off the sidebar. A pane inside the window has only
  // the blur, so it takes that step as a faint wash, as the downloads card
  // always has.
  flags.setColor(SkColorSetA(SK_ColorWHITE,
                             color_utils::IsDark(surface.fill) ? 0x12 : 0x99));
  canvas->DrawRoundRect(bounds, radius, flags);
  // The hairline lies just inside the edge, as a bubble's does.
  gfx::RectF edge = bounds;
  edge.Inset(0.5f);
  flags.setStyle(cc::PaintFlags::kStroke_Style);
  flags.setStrokeWidth(1);
  flags.setColor(surface.hairline);
  canvas->DrawRoundRect(edge, radius - 0.5f, flags);
  // Along its top it catches the light (aux_capsule.h, restrained Liquid
  // Glass), as the pages' panes do: on the hairline itself, one line, not a
  // second one inside it.
  PaintAuxSheen(canvas, bounds, radius, surface.fill);
}

void BlurBehindPopupSurface(ui::Layer& layer,
                            const gfx::RectF& bounds,
                            const PopupSurface& surface) {
  layer.SetBackgroundBlur(surface.glass ? kBlurSigma : 0.f);
  if (surface.glass && !bounds.IsEmpty()) {
    // The curve the fill and hairline are drawn with (gfx::Canvas), so no
    // blur shows past them at a corner.
    layer.SetBackdropFilterBounds(gfx::ContinuousRoundRectPath(
        bounds, frame_metrics::PopoverRadius()));
  } else {
    layer.ClearBackdropFilterBounds();
  }
}

gfx::ShadowValues PopupSurfaceShadow(const PopupSurface& surface) {
  return {gfx::ShadowValue(gfx::Vector2d(0, 3), 12,
                           color_utils::IsDark(surface.fill) ? 0x52000000
                                                             : 0x26000000)};
}

void PaintPopupSurfaceShadow(gfx::Canvas* canvas,
                             const gfx::RectF& bounds,
                             const PopupSurface& surface) {
  const float radius = frame_metrics::PopoverRadius();
  gfx::ScopedCanvas scoped(canvas);
  // Only what falls outside the pane: under a see-through veil the shadow's
  // own darkness would show.
  canvas->sk_canvas()->clipPath(gfx::ContinuousRoundRectPath(bounds, radius),
                                SkClipOp::kDifference, /*doAntiAlias=*/true);
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(SkColorSetA(surface.fill, SK_AlphaOPAQUE));
  flags.setLooper(gfx::CreateShadowDrawLooper(PopupSurfaceShadow(surface)));
  canvas->DrawRoundRect(bounds, radius, flags);
}

views::Widget* CreateAuxBubble(std::unique_ptr<views::BubbleDialogDelegate> delegate) {
  return (new OwnedBubble(std::move(delegate)))->widget();
}

void SetPopupToggle(views::View& anchor, views::Widget& popup) {
  PopupToggle::For(anchor).Opened(popup);
}
}  // namespace aux
