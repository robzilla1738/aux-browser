// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_preview/aux_preview_controls.h"
#include "chrome/browser/ui/aux_preview/aux_peek_motion.h"
#include "chrome/browser/ui/aux_preview/aux_preview_controller.h"
#include <algorithm>
#include <map>
#include <memory>
#include <string>
#include <vector>
#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_multi_source_observation.h"
#include "base/scoped_observation.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/layout_constants.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_clean_link.h"
#include "chrome/browser/ui/views/frame/aux_download_ring.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/browser/ui/views/frame/aux_space_switcher.h"
#include "components/prefs/pref_change_registrar.h"
#include "chrome/browser/ui/views/frame/aux_theme_picker.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/toolbar/pinned_toolbar_actions_container.h"
#include "chrome/browser/ui/views/toolbar/toolbar_view.h"
#include "chrome/browser/ui/views/omnibox/omnibox_view_views.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "third_party/skia/include/core/SkColor.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "ui/base/hit_test.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/compositor.h"
#include "ui/compositor/compositor_animation_observer.h"
#include "ui/compositor/layer.h"
#include "ui/display/screen.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/rrect_f.h"
#include "ui/gfx/geometry/transform_util.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/shadow_value.h"
#include "ui/gfx/skia_paint_util.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/view.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_tracker.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"
namespace aux::preview {
namespace {
// Reserve room for the macOS window controls.
constexpr int kTrafficLightsWidth = 84;
// A preview's field and buttons sit inside the bar, clear of the window's top.
constexpr int kBarPadding = 5;
// From the bar's last control to the window's edge: with it the control's
// corner sits inside the window's own.
constexpr int kBarEnd = 8;
// Every glyph in the bar is this size, the address field's own.
constexpr int kBarIcon = 16;
// Glyphs and hints that sit back take the field's search glyph's share of the
// ink (location_bar_view.cc); a disabled glyph takes a disabled toolbar icon's.
constexpr SkAlpha kQuietInk = 0xa6;
constexpr SkAlpha kDisabledInk = 0x61;
// A press on a control whose menu or list is open puts it away: the press
// deactivates it just before the control hears of the press, so one that
// closed this recently stays closed, as the sidebar's + menu does.
constexpr base::TimeDelta kClosedByThisPress = base::Milliseconds(100);
#include "chrome/browser/ui/aux_preview/aux_preview_icons.inc"
// The sidebar footer's download arrow and check: one Downloads button, two places.
#include "chrome/browser/ui/views/frame/aux_footer_icons.inc"
#include "chrome/browser/ui/views/frame/aux_ghost_icons.inc"
// The bar's controls are as tall as the address field and stand apart by the
// window's gutter, so the row reads as one set.
int BarControlHeight() {
  return GetLayoutConstant(LayoutConstant::kLocationBarHeight);
}
int BarGap() {
  return frame_metrics::Gutter();
}
bool Dark(const views::View& view) {
  return view.GetWidget() &&
      view.GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}
// The bar's ink is the address field's own, through the Space's theme.
SkColor BarInk(const views::View& view) {
  return SidebarInk(view, view.GetColorProvider()->GetColor(kColorOmniboxText));
}
// A control's shape in the bar: the field's corner in the current window
// style, on every side or on the outer side of half a split control.
enum class Side { kBoth, kLeading, kTrailing };
gfx::RRectF BarShape(const gfx::RectF& bounds, Side side) {
  const float radius = std::min<float>(frame_metrics::ControlRadius(), bounds.height() / 2);
  if (side == Side::kBoth) return gfx::RRectF(bounds, radius);
  const bool left = (side == Side::kLeading) != base::i18n::IsRTL();
  return gfx::RRectF(bounds, gfx::RoundedCornersF(left ? radius : 0, left ? 0 : radius,
                                                  left ? 0 : radius, left ? radius : 0));
}
class BarShapePath final : public views::HighlightPathGenerator {
 public:
  explicit BarShapePath(Side side) : side_(side) {}
  std::optional<gfx::RRectF> GetRoundRect(const gfx::RectF& rect) override {
    return BarShape(rect, side_);
  }
 private:
  const Side side_;
};
// Under the pointer and pressed, a control takes the fill the sidebar's icon
// buttons take (aux_profile_search_button.cc) and nothing at rest. `held`
// keeps the pressed fill while what the control opened is open.
void PaintBarFill(gfx::Canvas* canvas, const views::Button& button, Side side, bool held = false) {
  const bool pressed = held || button.GetState() == views::Button::STATE_PRESSED;
  if (!pressed && button.GetState() != views::Button::STATE_HOVERED) return;
  const bool dark = Dark(button);
  cc::PaintFlags fill;
  fill.setAntiAlias(true);
  fill.setColor(SidebarInk(button, pressed ? (dark ? 0x26fafafa : 0x1a0a0a0a)
                                           : (dark ? 0x14fafafa : 0x140a0a0a)));
  canvas->DrawPath(gfx::ContinuousRoundRectPath(BarShape(gfx::RectF(button.GetLocalBounds()), side)), fill);
}
// One icon button in a preview's bar: the field's height and corner, the bar's
// one glyph size in the field's ink, and that fill under the pointer.
class BarButton : public views::Button {
  METADATA_HEADER(BarButton, views::Button)
 public:
  BarButton(PressedCallback pressed, const gfx::VectorIcon& icon, const std::u16string& name)
      : views::Button(std::move(pressed)), icon_(icon) {
    SetAnimateOnStateChange(false);
    GetViewAccessibility().SetName(name);
    ShortcutTip::Install(*this, name);
    // A control, where the bar around it drags the window.
    SetProperty(views::kHitTestComponentKey, static_cast<int>(HTCLIENT));
    InstallAuxHighlightPath(this, &frame_metrics::ControlRadius);
  }
  void SetIcon(const gfx::VectorIcon& icon) {
    icon_ = raw_ref<const gfx::VectorIcon>(icon);
    SchedulePaint();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(BarControlHeight(), BarControlHeight());
  }
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    SchedulePaint();
  }
 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    PaintBarFill(canvas, *this, Side::kBoth);
    gfx::ScopedCanvas scoped(canvas);
    canvas->Translate(gfx::Vector2d((width() - kBarIcon) / 2, (height() - kBarIcon) / 2));
    gfx::PaintVectorIcon(canvas, *icon_, kBarIcon,
                         SkColorSetA(BarInk(*this), GetEnabled() ? SK_AlphaOPAQUE : kDisabledInk));
  }
 private:
  raw_ref<const gfx::VectorIcon> icon_;
};
BEGIN_METADATA(BarButton)
END_METADATA
// The page card of a window, in screen coordinates.
gfx::Rect CardBounds(BrowserView* view) {
  auto* card = view->contents_container();
  return card && card->GetVisible() && !card->bounds().IsEmpty()
      ? card->GetBoundsInScreen() : view->GetWidget()->GetClientAreaBoundsInScreen();
}
gfx::Rect PeekViewport(const views::Widget& source) {
  gfx::Rect bounds = source.GetClientAreaBoundsInScreen();
  if (auto* screen = display::Screen::Get()) {
    const auto display = screen->GetDisplayMatching(bounds);
    bounds.Intersect(source.IsFullscreen() ? display.bounds() : display.work_area());
  }
  return bounds;
}

std::unique_ptr<views::Widget> FramelessChild(views::Widget* parent, const gfx::Rect& bounds,
                                              const char* name, bool accept_events) {
  auto widget = std::make_unique<views::Widget>();
  views::Widget::InitParams params(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                                   views::Widget::InitParams::TYPE_WINDOW_FRAMELESS);
  params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
  params.activatable = views::Widget::InitParams::Activatable::kNo;
  params.accept_events = accept_events;
  params.shadow_type = views::Widget::InitParams::ShadowType::kNone;
  params.parent = parent->GetNativeView();
  params.bounds = bounds;
  params.name = name;
  widget->Init(std::move(params));
  return widget;
}
// One status at a time per window, closed by its timer or with the window.
class StatusToast final : public views::WidgetObserver {
 public:
  static void Show(views::Widget* parent, const gfx::Rect& card, const std::u16string& text) {
    Toasts().erase(parent);
    Toasts()[parent] = std::make_unique<StatusToast>(parent, card, text);
  }
  StatusToast(views::Widget* parent, const gfx::Rect& card, const std::u16string& text)
      : parent_(parent) {
    auto label = std::make_unique<views::Label>(text);
    label->SetMultiLine(true);
    label->SetMaximumWidth(std::clamp(card.width() - 48, 160, 420));
    label->SetHorizontalAlignment(gfx::ALIGN_CENTER);
    label->SetEnabledColor(ui::kColorSysInverseOnSurface);
    label->SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(8, 14)));
    label->SetBackground(views::CreateRoundedRectBackground(ui::kColorSysInverseSurface,
                                                            frame_metrics::kPopoverRadius));
    const auto size = label->GetPreferredSize();
    const gfx::Rect bounds(card.CenterPoint().x() - size.width() / 2,
                           card.bottom() - size.height() - 20, size.width(), size.height());
    widget_ = FramelessChild(parent, bounds, "AuxPreviewStatus", false);
    widget_->SetContentsView(std::move(label));
    widget_->ShowInactive();
    widget_->GetRootView()->GetViewAccessibility().AnnouncePolitely(text);
    parent_observation_.Observe(parent);
    timer_.Start(FROM_HERE, base::Seconds(4),
                 base::BindOnce([](views::Widget* parent) { Toasts().erase(parent); }, parent));
  }
  void OnWidgetDestroying(views::Widget*) override {
    parent_observation_.Reset();
    Toasts().erase(parent_);
  }
 private:
  static std::map<views::Widget*, std::unique_ptr<StatusToast>>& Toasts() {
    static base::NoDestructor<std::map<views::Widget*, std::unique_ptr<StatusToast>>> toasts;
    return *toasts;
  }
  raw_ptr<views::Widget> parent_;
  std::unique_ptr<views::Widget> widget_;
  base::OneShotTimer timer_;
  base::ScopedObservation<views::Widget, views::WidgetObserver> parent_observation_{this};
};
// The panel Peek flies on: the sheet's shape and shade with a soft shadow,
// painted once at the sheet's size and carried by its layer's transform, so a
// flight repaints nothing and runs at the display's own rate.
class FlightPanel final : public views::View {
  METADATA_HEADER(FlightPanel, views::View)
 public:
  FlightPanel() {
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    SetCanProcessEventsWithinSubtree(false);
  }
  // How far the shadow reaches past the panel, as negative insets.
  static gfx::Insets Margin() { return gfx::ShadowValue::GetMargin(Shadows()); }
  void SetColor(SkColor color) {
    if (color_ == color) return;
    color_ = color;
    SchedulePaint();
  }
  void OnPaint(gfx::Canvas* canvas) override {
    gfx::Rect panel = GetLocalBounds();
    panel.Inset(-Margin());
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(color_);
    flags.setLooper(gfx::CreateShadowDrawLooper(Shadows()));
    // The sheet's own corner: the window's, continuous as AppKit draws it.
    canvas->DrawPath(gfx::ContinuousRoundRectPath(gfx::RectF(panel), frame_metrics::WindowCornerRadius()),
                     flags);
  }
 private:
  // A window's lift over the dimmed card: a wide soft fall and a close edge.
  static gfx::ShadowValues Shadows() {
    return {gfx::ShadowValue(gfx::Vector2d(0, 14), 44, SkColorSetA(SK_ColorBLACK, 0x38)),
            gfx::ShadowValue(gfx::Vector2d(0, 1), 4, SkColorSetA(SK_ColorBLACK, 0x24))};
  }
  SkColor color_ = SK_ColorTRANSPARENT;
};
BEGIN_METADATA(FlightPanel)
END_METADATA
// The stage's surface over the card: a press anywhere on it is a press
// beside Peek.
class StageView final : public views::View {
  METADATA_HEADER(StageView, views::View)
 public:
  explicit StageView(base::RepeatingClosure pressed) : pressed_(std::move(pressed)) {}
  bool OnMousePressed(const ui::MouseEvent&) override { return true; }
  void OnMouseReleased(const ui::MouseEvent& event) override {
    if (HitTestPoint(event.location())) pressed_.Run();
  }
 private:
  base::RepeatingClosure pressed_;
};
BEGIN_METADATA(StageView)
END_METADATA
// Keep the dimming layer and transition alive until dismissal or expansion finishes.
class Stage final : public views::WidgetObserver, public ui::CompositorAnimationObserver {
 public:
  explicit Stage(views::Widget* source) : source_(source) {
    widgets_.AddObservation(source);
    auto view = std::make_unique<StageView>(
        base::BindRepeating(&Stage::Pressed, base::Unretained(this)));
    scrim_ = view->AddChildView(std::make_unique<views::View>());
    scrim_->SetBackground(views::CreateRoundedRectBackground(ui::kColorSysStateScrim,
                                                             frame_metrics::CardRadius()));
    scrim_->SetPaintToLayer();
    scrim_->layer()->SetFillsBoundsOpaquely(false);
    scrim_->layer()->SetOpacity(0);
    scrim_->SetCanProcessEventsWithinSubtree(false);
    panel_ = view->AddChildView(std::make_unique<FlightPanel>());
    panel_->layer()->SetOpacity(0);
    backdrop_ = FramelessChild(source, gfx::Rect(), "AuxPeekBackdrop", true);
    backdrop_->SetContentsView(std::move(view));
  }
  ~Stage() override { StopFrames(); }

  static Stage* Find(views::Widget* source) {
    const auto found = source ? Stages().find(source) : Stages().end();
    return found == Stages().end() ? nullptr : found->second.get();
  }
  // Peek's open over `source`: `sheet` is the Peek window, hidden until it
  // lands, and the panel flies from `press`, where the link was, in screen
  // coordinates. A stage still closing from the last Peek takes the new one.
  static Stage* Present(views::Widget* source, views::Widget* sheet, const gfx::Point& press,
                        SkColor color, base::RepeatingClosure dismiss) {
    auto& stage = Stages()[source];
    if (!stage) stage = std::make_unique<Stage>(source);
    if (!stage->Begin(sheet, press, color, std::move(dismiss))) {
      Stages().erase(source);
      return nullptr;
    }
    return stage.get();
  }
  base::WeakPtr<Stage> GetWeakPtr() { return weak_.GetWeakPtr(); }

  // Closing by Peek's own hand (its close button, Escape, a press beside
  // it): the page dissolves into the panel, then `faded` closes the window,
  // and the panel returns to the link as the dim lifts.
  void Dissolve(base::OnceClosure faded) {
    faded_ = std::move(faded);
    Fly(PeekFlight::Kind::kClose);
  }
  // A close that was refused after the page faded: the page stays, at rest.
  void Restore() {
    faded_.Reset();
    StopFrames();
    flight_.reset();
    panel_->layer()->SetOpacity(0);
    scrim_->layer()->SetOpacity(1);
    if (sheet_) sheet_->SetOpacity(1);
  }
  // When the sheet next goes, Peek has become a tab (or half a split): the
  // panel opens onto the card instead of returning to the link.
  void ExpandOnClose(bool split) { landing_ = split ? Landing::kSplit : Landing::kTab; }
  void CancelExpand() { landing_ = Landing::kLink; }

 private:
  enum class Landing { kLink, kTab, kSplit };
  using StageMap = std::map<views::Widget*, std::unique_ptr<Stage>>;
  static StageMap& Stages() {
    static base::NoDestructor<StageMap> stages;
    return *stages;
  }

  bool Begin(views::Widget* sheet, const gfx::Point& press, SkColor color,
             base::RepeatingClosure dismiss) {
    gfx::Rect card, sheet_bounds;
    if (!Measure(&card, &sheet_bounds)) return false;
    if (sheet_ != sheet) {
      if (sheet_) widgets_.RemoveObservation(sheet_);
      sheet_ = sheet;
      widgets_.AddObservation(sheet);
    }
    dismiss_ = std::move(dismiss);
    faded_.Reset();
    landing_ = Landing::kLink;
    panel_->SetColor(color);
    Place(card, sheet_bounds);
    seed_ = PeekSeedRect(base_, gfx::PointF(press - card.OffsetFromOrigin()),
                         gfx::RectF(card.width(), card.height()));
    backdrop_->ShowInactive();
    sheet->SetOpacity(0);
    // A stage still dimmed from the last Peek starts from where it is.
    flight_.emplace(PeekFlight::Kind::kOpen, 0, scrim_->layer()->opacity());
    Start();
    return true;
  }
  // The source's card and Peek's sheet on it, in screen coordinates.
  bool Measure(gfx::Rect* card, gfx::Rect* sheet) const {
    auto* view = source_ ? BrowserView::GetBrowserViewForNativeWindow(source_->GetNativeWindow()) : nullptr;
    const auto bounds = view ? PeekSheetBounds(view->browser()) : std::nullopt;
    if (!bounds) return false;
    *card = PeekViewport(*source_);
    *sheet = *bounds;
    return !card->IsEmpty();
  }
  // Puts the stage over `card`, and the panel at `sheet`, where it is painted.
  void Place(const gfx::Rect& card, const gfx::Rect& sheet) {
    if (backdrop_->GetWindowBoundsInScreen() != card) backdrop_->SetBounds(card);
    scrim_->SetBoundsRect(gfx::Rect(card.size()));
    const gfx::Rect base = sheet - card.OffsetFromOrigin();
    // A seed keeps its place on the card as the card resizes.
    if (!base_.IsEmpty() && !seed_.IsEmpty()) {
      seed_ = PeekSeedRect(gfx::RectF(base), seed_.CenterPoint(), gfx::RectF(card.width(), card.height()));
    }
    base_ = gfx::RectF(base);
    gfx::Rect painted = base;
    painted.Inset(FlightPanel::Margin());
    painted.set_x(
        panel_->parent()->GetMirroredXWithWidthInView(painted.x(), painted.width()));
    panel_->SetBoundsRect(painted);
  }
  // Where the panel is now, on the card.
  gfx::RectF Current() const {
    if (!flight_) return base_;
    const double p = flight_->progress();
    switch (flight_->kind()) {
      case PeekFlight::Kind::kOpen:
        return PeekBetween(seed_, base_, p);
      case PeekFlight::Kind::kClose:
        return PeekBetween(from_, seed_, p);
      case PeekFlight::Kind::kExpand: {
        const float width = scrim_->width(), height = scrim_->height();
        // A split puts the page in the trailing pane.
        const gfx::RectF to =
            landing_ == Landing::kSplit
                ? gfx::RectF(base::i18n::IsRTL() ? 0 : width / 2, 0, width / 2, height)
                : gfx::RectF(width, height);
        return PeekBetween(from_, to, p);
      }
    }
  }
  // A close or expand from wherever the panel, page and dim stand now.
  void Fly(PeekFlight::Kind kind) {
    const bool resting = !flight_;
    const float sheet = !sheet_ ? 0 : resting ? 1 : flight_->sheet();
    const float scrim = resting ? 1 : flight_->scrim();
    from_ = Current();
    const float panel = kind == PeekFlight::Kind::kExpand
                            ? 0.12f
                            : resting ? 1.f : std::max(sheet, flight_->panel());
    flight_.emplace(kind, sheet, scrim, panel);
    Start();
  }
  void Pressed() {
    // Only an open Peek takes a press beside it; one leaving lets it pass.
    if (sheet_ && (!flight_ || flight_->kind() == PeekFlight::Kind::kOpen) && dismiss_)
      dismiss_.Run();
  }
  void Apply() {
    const gfx::RectF painted(gfx::PointF(-FlightPanel::Margin().left(), -FlightPanel::Margin().top()),
                             base_.size());
    gfx::RectF now = Current();
    now.Offset(-panel_->GetMirroredX(), -panel_->y());
    if (!painted.IsEmpty())
      panel_->layer()->SetTransform(gfx::TransformBetweenRects(painted, now));
    panel_->layer()->SetOpacity(flight_ ? flight_->panel() : 0);
    scrim_->layer()->SetOpacity(flight_ ? flight_->scrim() : 1);
    if (sheet_) sheet_->SetOpacity(flight_ ? flight_->sheet() : 1);
  }
  void Start() {
    if (!gfx::Animation::ShouldRenderRichAnimation()) {
      // Leave close callbacks on the normal frame boundary, outside the
      // widget destruction stack. No intermediate state is painted.
      while (!flight_->landed()) flight_->Step(0.1);
    }
    Apply();
    last_step_ = base::TimeTicks::Now();
    if (!compositor_ && (compositor_ = backdrop_->GetCompositor()))
      compositor_->AddAnimationObserver(this);
    // Frames can stop (an occluded window); a backstop keeps the flight going.
    if (!backstop_.IsRunning())
      backstop_.Start(FROM_HERE, kBackstop, base::BindRepeating(&Stage::Backstop, base::Unretained(this)));
  }
  void StopFrames() {
    backstop_.Stop();
    if (auto* compositor = std::exchange(compositor_, nullptr).get())
      compositor->RemoveAnimationObserver(this);
  }
  void Backstop() {
    const auto now = base::TimeTicks::Now();
    if (now - last_step_ >= kBackstop) Step(now);
  }
  void Step(base::TimeTicks now) {
    if (!flight_) return StopFrames();
    // Frame timestamps are evenly spaced even when the main thread is busy.
    // Never rewind after a timer tick or the flight's first presentation.
    if (now <= last_step_) return;
    flight_->Step((now - last_step_).InSecondsF());
    last_step_ = now;
    Apply();
    if (faded_ && flight_->kind() == PeekFlight::Kind::kClose && flight_->sheet() <= 0) {
      // Closing the window can come back here through the sheet's end.
      const auto alive = weak_.GetWeakPtr();
      std::move(faded_).Run();
      if (!alive || !flight_) return;
    }
    if (flight_->landed()) Land();
  }
  void Land() {
    StopFrames();
    if (flight_->kind() == PeekFlight::Kind::kOpen) {
      flight_.reset();
      Apply();
      return;
    }
    // Closed or expanded: the stage goes, once out of this frame.
    backdrop_->Hide();
    Retire();
  }
  void Retire() {
    auto found = Stages().find(source_);
    if (found == Stages().end() || found->second.get() != this) return;
    auto self = std::move(found->second);
    Stages().erase(found);
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, std::move(self));
  }
  // ui::CompositorAnimationObserver:
  void OnAnimationStep(base::TimeTicks timestamp) override { Step(timestamp); }
  void OnCompositingShuttingDown(ui::Compositor* compositor) override {
    if (compositor != compositor_) return;
    compositor_->RemoveAnimationObserver(this);
    compositor_ = nullptr;
  }
  // views::WidgetObserver:
  void OnWidgetBoundsChanged(views::Widget* widget, const gfx::Rect&) override {
    gfx::Rect card, sheet;
    if (widget != source_ || !Measure(&card, &sheet)) return;
    Place(card, sheet);
    Apply();
  }
  void OnWidgetDestroying(views::Widget* widget) override {
    widgets_.RemoveObservation(widget);
    if (widget == source_) {
      StopFrames();
      flight_.reset();
      sheet_ = nullptr;
      backdrop_.reset();
      Retire();
      source_ = nullptr;
      return;
    }
    if (widget != sheet_) return;
    sheet_ = nullptr;
    faded_.Reset();
    // Peek has gone: into a tab, or away. A close already under way goes on.
    if (flight_ && flight_->kind() == PeekFlight::Kind::kClose) return;
    Fly(landing_ == Landing::kLink ? PeekFlight::Kind::kClose : PeekFlight::Kind::kExpand);
  }

  static constexpr base::TimeDelta kBackstop = base::Milliseconds(32);
  raw_ptr<views::Widget> source_;
  raw_ptr<views::Widget> sheet_ = nullptr;
  std::unique_ptr<views::Widget> backdrop_;
  raw_ptr<views::View> scrim_ = nullptr;
  raw_ptr<FlightPanel> panel_ = nullptr;
  base::RepeatingClosure dismiss_;
  base::OnceClosure faded_;
  std::optional<PeekFlight> flight_;
  // On the card: the sheet the panel is painted at, the seed it flies from,
  // and where a close or expand set out from.
  gfx::RectF base_, seed_, from_;
  Landing landing_ = Landing::kLink;
  raw_ptr<ui::Compositor> compositor_ = nullptr;
  base::RepeatingTimer backstop_;
  base::TimeTicks last_step_;
  base::ScopedMultiSourceObservation<views::Widget, views::WidgetObserver> widgets_{this};
  base::WeakPtrFactory<Stage> weak_{this};
};
// The stage under `peek`, on the window it came from.
Stage* StageOf(BrowserWindowInterface* peek) {
  auto* source = peek ? GetSource(peek) : nullptr;
  auto* view = source ? BrowserView::GetBrowserViewForBrowser(source) : nullptr;
  return view ? Stage::Find(view->GetWidget()) : nullptr;
}
void ReportFailure(base::WeakPtr<BrowserWindowInterface> browser, base::DictValue result) {
  if (result.FindBool("ok").value_or(false) || !browser) return;
  if (const auto* error = result.FindString("error"))
    LOG(WARNING) << "Aux preview: the page was not moved: " << *error;
  if (auto* contents = browser->GetTabStripModel()->GetActiveWebContents())
    ReportRestriction(contents, l10n_util::GetStringUTF8(IDS_AUX_PREVIEW_MOVE_FAILED));
}
// Peek's page into a tab (or beside the current one, as a split): the panel
// opens onto the card as the window goes, unless the move is refused.
void PromotePeek(BrowserWindowInterface* peek, bool split) {
  auto* stage = StageOf(peek);
  if (stage) stage->ExpandOnClose(split);
  auto done = base::BindOnce(
      [](base::WeakPtr<BrowserWindowInterface> browser, base::WeakPtr<Stage> stage,
         base::DictValue result) {
        if (!result.FindBool("ok").value_or(false) && stage) stage->CancelExpand();
        ReportFailure(std::move(browser), std::move(result));
      },
      peek->GetWeakPtr(), stage ? stage->GetWeakPtr() : nullptr);
  if (split)
    PromoteToSplit(peek, std::move(done));
  else
    Promote(peek, nullptr, {}, std::move(done));
}
class Controls final : public views::View, public content::WebContentsObserver,
                       public views::WidgetObserver {
  METADATA_HEADER(Controls, views::View)
 public:
  explicit Controls(BrowserWindowInterface* browser)
      : WebContentsObserver(browser->GetTabStripModel()->GetActiveWebContents()),
        browser_(browser->GetWeakPtr()) {
    SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetOrientation(views::LayoutOrientation::kHorizontal)
        .SetCrossAxisAlignment(views::LayoutAlignment::kCenter);
    // Leave the window controls clear when aligning the compact navigation bar.
    const bool peek = GetKind(browser) == Kind::kPeek;
    auto* lights = AddChildView(std::make_unique<views::View>());
    lights->SetPreferredSize(gfx::Size(peek ? kBarEnd : kTrafficLightsWidth, 1));
    lights->SetProperty(views::kHitTestComponentKey, static_cast<int>(peek ? HTCLIENT : HTCAPTION));
    lights->SetProperty(views::kCrossAxisAlignmentKey, views::LayoutAlignment::kStretch);
    back_ = AddChildView(std::make_unique<BarButton>(
        base::BindRepeating(&Controls::GoBack, weak_.GetWeakPtr()), kQuickBackIcon,
        l10n_util::GetStringUTF16(IDS_AUX_PREVIEW_BACK)));
    back_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, BarGap()));
    // Show Back once history is available and keep page actions at the other end.
    dismiss_ = AddChildView(std::make_unique<BarButton>(
        base::BindRepeating(&Controls::Close, weak_.GetWeakPtr()), kQuickCloseIcon,
        l10n_util::GetStringUTF16(IDS_AUX_PEEK_DISMISS)));
    dismiss_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, BarGap()));
    dismiss_->SetVisible(peek);
    // Escape dismisses Peek too (below).
    ShortcutTip::Get(*dismiss_)->SetKeys(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));
    // Peek's Ghost button: opens the page as a Ghost tab in the source Space.
    if (peek) {
      auto* button = AddChildView(std::make_unique<BarButton>(
          base::BindRepeating(&Controls::SwitchGhost, weak_.GetWeakPtr()),
          kGhostIcon, l10n_util::GetStringUTF16(IDS_AUX_PEEK_OPEN_IN_GHOST)));
      ShortcutTip::Get(*button)->SetLabel(l10n_util::GetStringUTF16(IDS_AUX_PEEK_OPEN_IN_GHOST_TOOLTIP));
      button->SetVisible(CanOpenGhost(GetSource(browser)));
      ghost_ = button;
      ghost_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, BarGap()));
      // Switching Ghost tabs off or on in Settings takes it away or brings it back.
      ghost_switch_.Init(browser->GetProfile()->GetPrefs());
      ghost_switch_.Add(experiments::kGhostTabsPref,
                        base::BindRepeating(&Controls::GhostSwitched, base::Unretained(this)));
    }
    label_ = AddChildView(std::make_unique<views::Label>());
    // One line: SetMaximumWidth is for multi-line labels only.
    label_->SetMaximumWidthSingleLine(160);
    label_->SetEnabledColor(kColorToolbarText);
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    subscription_ = ObservePresentation(browser, base::BindRepeating(&Controls::Refresh, weak_.GetWeakPtr()));
    Refresh();
    if (peek) {
      // Peek behaves like a sheet over its window: Escape (when the page does
      // not use it) or returning to the source window dismisses it.
      AddAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));
      auto* source = GetSource(browser);
      auto* source_view = source ? BrowserView::GetBrowserViewForBrowser(source) : nullptr;
      if (source_view && source_view->GetWidget()) {
        source_widget_ = source_view->GetWidget();
        widgets_.AddObservation(source_view->GetWidget());
      }
    }
  }
  void AddedToWidget() override {
    // Peek watches its own activation; Little Aux remembers where it is left.
    if (!widgets_.IsObservingSource(GetWidget()))
      widgets_.AddObservation(GetWidget());
    // Peek shows by its flight out of the link, never at once (PresentSheet).
    if (GetKind(browser_.get()) == Kind::kPeek && !presented_)
      GetWidget()->SetOpacity(0);
  }
  bool AcceleratorPressed(const ui::Accelerator& accelerator) override {
    Close();
    return true;
  }
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override {
    if (GetKind(browser_.get()) != Kind::kPeek) return;
    // Arm only once Peek itself has been active, so the source regaining focus
    // as the context menu closes does not dismiss a Peek that is opening.
    if (widget == GetWidget())
      armed_ |= active;
    else if (active && armed_)
      Close();
  }
  void OnWidgetBoundsChanged(views::Widget* widget, const gfx::Rect&) override {
    if (widget == source_widget_)
      LayoutSheet();
    else if (widget == GetWidget() && GetKind(browser_.get()) == Kind::kQuick)
      RememberQuickBounds(browser_.get());
  }
  void OnWidgetDestroying(views::Widget* widget) override {
    if (widget == source_widget_) source_widget_ = nullptr;
    widgets_.RemoveObservation(widget);
  }
  void OnWidgetVisibilityChanged(views::Widget* widget, bool visible) override {
    // Peek is presented in the same task that shows it. One that wasn't (its
    // opening was cut short) is shown plainly, never left invisible.
    if (widget != GetWidget() || !visible || presented_ || GetKind(browser_.get()) != Kind::kPeek)
      return;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&Controls::RevealUnpresented, weak_.GetWeakPtr()));
  }
  void DidStopLoading() override { Refresh(); }
  void PrimaryPageChanged(content::Page&) override { Refresh(); }
  void DidStartLoading() override { Refresh(); }
  // Dim the page and animate the preview outward from the pressed link.
  void PresentSheet() {
    if (!GetWidget() || presented_) return;
    presented_ = true;
    auto* source_view = source_widget_
        ? BrowserView::GetBrowserViewForNativeWindow(source_widget_->GetNativeWindow()) : nullptr;
    PreparePeekWindow(*GetWidget());
    if (!source_view) {
      GetWidget()->SetOpacity(1);
      return;
    }
    // The press that opened it: a click, the context menu's item beside it, or
    // Peek's own Ghost button. The command bar's opens from the card's middle.
    auto* screen = display::Screen::Get();
    const bool pressed = Presentation(browser_.get()).FindBool("fromPress").value_or(true);
    const gfx::Point press = screen && pressed ? screen->GetCursorScreenPoint()
                                               : CardBounds(source_view).CenterPoint();
    if (!Stage::Present(source_widget_, GetWidget(), press, GetColorProvider()->GetColor(kColorToolbar),
                        base::BindRepeating(&Controls::Close, weak_.GetWeakPtr()))) {
      GetWidget()->SetOpacity(1);
      return;
    }
    // Added after the stage, so it orders above it.
    views::Widget::ReparentNativeView(GetWidget()->GetNativeView(), source_widget_->GetNativeView());
    LayoutSheet();
  }
  // The field's copy-link glyph is a check for a moment: the copy's own
  // confirmation, where the press was, rather than a status over the page.
  void LinkCopied(views::ImageButton* button) {
    copied_.SetView(button);
    const auto check = ui::ImageModel::FromVectorIcon(kFooterDoneIcon, BarInk(*button), kBarIcon);
    for (auto state : {views::Button::STATE_NORMAL, views::Button::STATE_HOVERED,
                       views::Button::STATE_PRESSED})
      button->SetImageModel(state, check);
    button->GetViewAccessibility().AnnouncePolitely(
        l10n_util::GetStringUTF16(IDS_LINK_COPIED_TOAST_BODY));
    copied_timer_.Start(FROM_HERE, kDownloadDoneShown,
                        base::BindOnce(&Controls::LinkRests, base::Unretained(this)));
  }
 private:
  void LinkRests() {
    if (auto* button = views::AsViewClass<views::ImageButton>(copied_.view()))
      StyleQuickLinkButton(button);
  }
  // The stage follows the card itself (Stage::OnWidgetBoundsChanged).
  void LayoutSheet() {
    auto* source = browser_ ? GetSource(browser_.get()) : nullptr;
    const auto sheet = source ? PeekSheetBounds(source) : std::nullopt;
    if (!sheet || !GetWidget()) return;
    if (GetWidget()->GetWindowBoundsInScreen() != *sheet) GetWidget()->SetBounds(*sheet);
  }
  void RevealUnpresented() {
    if (!presented_ && GetWidget()) GetWidget()->SetOpacity(1);
  }
  void Refresh() {
    if (!browser_) return;
    const auto state = Presentation(browser_.get());
    const bool promoting = state.FindBool("promoting").value_or(false);
    const bool can_back = state.FindBool("canBack").value_or(false);
    back_->SetEnabled(!promoting && can_back);
    back_->SetVisible(can_back || GetKind(browser_.get()) == Kind::kPeek);
    dismiss_->SetEnabled(!promoting);
    if (ghost_) ghost_->SetEnabled(!promoting);
    const auto* restriction = state.FindString("restriction");
    const bool restricted = restriction && !restriction->empty();
    label_->SetText(restricted ? base::UTF8ToUTF16(*restriction) : std::u16string());
    label_->SetTooltipText(std::u16string(label_->GetText()));
    label_->SetVisible(restricted);
    InvalidateLayout();
  }
  void GoBack() {
    if (!browser_) return;
    auto weak = weak_.GetWeakPtr();
    const bool moved = Back(browser_.get());
    if (!weak) return;
    if (!moved && web_contents())
      ReportRestriction(web_contents(), l10n_util::GetStringUTF8(IDS_AUX_PREVIEW_BACK_UNAVAILABLE));
    if (weak)
      Refresh();
  }
  // Peek closes as a tab does: its page dissolves into the panel, which
  // returns to the link, then the window closes. A page with a beforeunload
  // handler is closed in view instead, so if it asks to stay, it asks over
  // itself and stays as it was; once it lets go the panel returns all the same.
  void Close() {
    if (!browser_ || closing_) return;
    std::string reason;
    if (!CanClose(browser_.get(), &reason)) {
      if (web_contents()) ReportRestriction(web_contents(), reason);
      return;
    }
    auto* stage = GetKind(browser_.get()) == Kind::kPeek ? StageOf(browser_.get()) : nullptr;
    if (!stage || MayAskToStay()) return Dismissed();
    closing_ = true;
    stage->Dissolve(base::BindOnce(&Controls::Dismissed, weak_.GetWeakPtr()));
  }
  bool MayAskToStay() { return web_contents() && web_contents()->NeedToFireBeforeUnload(); }
  void SwitchGhost() {
    if (!browser_ || closing_) return;
    auto* stage = StageOf(browser_.get());
    if (stage) stage->ExpandOnClose(/*split=*/false);
    ToggleGhost(browser_.get(), base::BindOnce(
        [](base::WeakPtr<BrowserWindowInterface> browser, base::WeakPtr<Stage> stage,
           base::DictValue result) {
          if (result.FindBool("ok").value_or(false)) return;
          if (stage) stage->CancelExpand();
          if (!browser) return;
          if (const auto* error = result.FindString("error"))
            LOG(WARNING) << "Aux preview: Ghost open refused: " << *error;
          if (auto* contents = browser->GetTabStripModel()->GetActiveWebContents())
            ReportRestriction(contents, l10n_util::GetStringUTF8(IDS_AUX_GHOST_OPEN_FAILED));
        },
        browser_, stage ? stage->GetWeakPtr() : nullptr));
  }
  void Dismissed() {
    if (!browser_) return;
    // A handler added while the page faded: bring the page back to ask.
    auto* stage = StageOf(browser_.get());
    if (closing_ && MayAskToStay() && stage) stage->Restore();
    // Whether a page that may ask stays is its answer; Peek takes closes again.
    if (MayAskToStay()) closing_ = false;
    std::string reason;
    const auto alive = weak_.GetWeakPtr();
    const bool dismissed = Dismiss(browser_.get(), &reason);
    if (!alive || dismissed) return;
    closing_ = false;
    if ((stage = StageOf(browser_.get()))) stage->Restore();
    if (web_contents()) ReportRestriction(web_contents(), reason);
  }
  void GhostSwitched() {
    if (!browser_) return;
    ghost_->SetVisible(CanOpenGhost(GetSource(browser_.get())));
    InvalidateLayout();
  }
  base::WeakPtr<BrowserWindowInterface> browser_;
  raw_ptr<BarButton> back_ = nullptr;
  raw_ptr<BarButton> dismiss_ = nullptr;
  // Peek's Ghost button, or a Ghost's pill.
  raw_ptr<views::Button> ghost_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  // The copy-link button showing its check, and when the link is back.
  views::ViewTracker copied_;
  base::OneShotTimer copied_timer_;
  raw_ptr<views::Widget> source_widget_ = nullptr;
  base::CallbackListSubscription subscription_;
  PrefChangeRegistrar ghost_switch_;
  base::ScopedMultiSourceObservation<views::Widget, views::WidgetObserver> widgets_{this};
  bool armed_ = false;
  // Peek: shown through its stage, and leaving through it.
  bool presented_ = false;
  bool closing_ = false;
  base::WeakPtrFactory<Controls> weak_{this};
};
BEGIN_METADATA(Controls)
END_METADATA
// Peek's trailing page actions, "Open in split" and "Expand to tab": icon
// buttons like back and dismiss, so the bar is one row of equal controls with
// the field the one soft fill on it. Each moves the page into a normal window.
class PromoteButton final : public BarButton {
  METADATA_HEADER(PromoteButton, BarButton)
 public:
  enum class Action { kTab, kSplit };
  PromoteButton(BrowserWindowInterface* browser, Action action)
      : BarButton(base::BindRepeating(&PromoteButton::Run, base::Unretained(this)),
                  action == Action::kSplit ? kPeekSplitIcon : kPeekExpandIcon,
                  l10n_util::GetStringUTF16(Name(action))),
        browser_(browser->GetWeakPtr()), action_(action) {
    auto* tip = ShortcutTip::Get(*this);
    tip->SetLabel(l10n_util::GetStringUTF16(
        action == Action::kSplit ? IDS_AUX_PEEK_OPEN_IN_SPLIT_TOOLTIP
                                 : IDS_AUX_PEEK_EXPAND_TO_TAB_TOOLTIP));
    // Expand to tab is ⌘O, as Little Aux's Open is.
    if (action == Action::kTab) tip->SetKeys(ui::Accelerator(ui::VKEY_O, ui::EF_COMMAND_DOWN));
    subscription_ = ObservePresentation(browser, base::BindRepeating(&PromoteButton::Refresh, weak_.GetWeakPtr()));
    Refresh();
  }
 private:
  void Refresh() {
    if (browser_)
      SetEnabled(!Presentation(browser_.get()).FindBool("promoting").value_or(false));
  }
  static int Name(Action action) {
    return action == Action::kSplit ? IDS_AUX_PEEK_OPEN_IN_SPLIT : IDS_AUX_PEEK_EXPAND_TO_TAB;
  }
  void Run() {
    if (browser_) PromotePeek(browser_.get(), action_ == Action::kSplit);
  }
  base::WeakPtr<BrowserWindowInterface> browser_;
  const Action action_;
  base::CallbackListSubscription subscription_;
  base::WeakPtrFactory<PromoteButton> weak_{this};
};
BEGIN_METADATA(PromoteButton)
END_METADATA
// One side of Little Aux's "Open in <Space>" control: bare at rest, and under
// the pointer the bar's fill, rounded on its outer side only.
class Segment final : public views::Button {
  METADATA_HEADER(Segment, views::Button)
 public:
  Segment(PressedCallback pressed, Side side, base::RepeatingClosure changed)
      : views::Button(std::move(pressed)), side_(side), changed_(std::move(changed)) {
    SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetOrientation(views::LayoutOrientation::kHorizontal)
        .SetCrossAxisAlignment(views::LayoutAlignment::kCenter);
    SetAnimateOnStateChange(false);
    views::HighlightPathGenerator::Install(this, std::make_unique<BarShapePath>(side));
  }
  // Stays lit while what it opened is open.
  void SetHeld(bool held) {
    if (held_ == held) return;
    held_ = held;
    SchedulePaint();
    changed_.Run();
  }
  bool lit() const { return held_ || GetState() == STATE_HOVERED || GetState() == STATE_PRESSED || HasFocus(); }
  // When the pointer last pressed it, once: null for a press by key.
  base::TimeTicks TakePressTime() { return std::exchange(pressed_at_, base::TimeTicks()); }
  bool OnMousePressed(const ui::MouseEvent& event) override {
    pressed_at_ = base::TimeTicks::Now();
    return views::Button::OnMousePressed(event);
  }
  void OnFocus() override {
    views::Button::OnFocus();
    changed_.Run();
  }
  void OnBlur() override {
    views::Button::OnBlur();
    changed_.Run();
  }
 protected:
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
    changed_.Run();
  }
  void PaintButtonContents(gfx::Canvas* canvas) override { PaintBarFill(canvas, *this, side_, held_); }
 private:
  const Side side_;
  const base::RepeatingClosure changed_;
  bool held_ = false;
  base::TimeTicks pressed_at_;
};
BEGIN_METADATA(Segment)
END_METADATA
// A row of Little Aux's menu, as the rows of Aux's other menus are (AuxMenuRow,
// aux_sidebar_view.cc): the popup surface's ink and row fill, a mark and a name.
class MenuRow final : public views::Button {
  METADATA_HEADER(MenuRow, views::Button)
 public:
  MenuRow(PressedCallback pressed, const gfx::ImageSkia& mark, const std::u16string& text)
      : views::Button(std::move(pressed)) {
    SetPreferredSize(gfx::Size(0, 32));
    // To the menu's inset on every side, as AuxMenuRow is, so the hover fill's
    // corner nests in the menu's; the mark and name sit 16 in.
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 12)));
    SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetCrossAxisAlignment(views::LayoutAlignment::kCenter);
    SetAnimateOnStateChange(false);
    if (!mark.isNull()) {
      auto* image = AddChildView(std::make_unique<views::ImageView>(ui::ImageModel::FromImageSkia(mark)));
      image->SetImageSize(gfx::Size(kBarIcon, kBarIcon));
      image->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, 8));
      image->SetCanProcessEventsWithinSubtree(false);
    }
    label_ = AddChildView(std::make_unique<views::Label>(text));
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetElideBehavior(gfx::ELIDE_TAIL);
    label_->SetAutoColorReadabilityEnabled(false);
    label_->SetFontList(label_->font_list().Derive(14 - label_->font_list().GetFontSize(),
                                                   gfx::Font::NORMAL, gfx::Font::Weight::NORMAL));
    label_->SetLineHeight(20);
    label_->SetCanProcessEventsWithinSubtree(false);
    label_->SetProperty(views::kFlexBehaviorKey,
        views::FlexSpecification(views::MinimumFlexSizeRule::kScaleToMinimum,
                                 views::MaximumFlexSizeRule::kUnbounded));
    GetViewAccessibility().SetName(text);
    SetFocusBehavior(FocusBehavior::ALWAYS);
    InstallAuxHighlightPath(this, &PopupRowRadius);
  }
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    UpdateInk();
  }
 protected:
  void OnEnabledChanged() override {
    views::Button::OnEnabledChanged();
    UpdateInk();
  }
  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const bool pressed = GetState() == STATE_PRESSED;
    if (!pressed && GetState() != STATE_HOVERED) return;
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(pressed ? surface.row_pressed : surface.row);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()),
                          std::min<float>(PopupRowRadius(), height() / 2.f), fill);
  }
 private:
  void UpdateInk() {
    if (!GetWidget()) return;
    const PopupSurface surface = GetPopupSurface(*this);
    label_->SetEnabledColor(GetEnabled() ? surface.text : surface.secondary);
  }
  raw_ptr<views::Label> label_ = nullptr;
};
BEGIN_METADATA(MenuRow)
END_METADATA
// Little Aux's "Open in <Space> ⌘O": a quiet split button the height and
// corner of the address field. The name opens the page in the Space the main
// window shows (⌘O, on its keycaps, does the same); the chevron lists every
// Space. At rest it is its words alone; with the pointer on either side the
// whole control takes a faint well, parted by a hairline, and the side under
// the pointer the bar's fill.
class OpenControl final : public views::View, public views::WidgetObserver {
  METADATA_HEADER(OpenControl, views::View)
 public:
  explicit OpenControl(BrowserWindowInterface* browser) : browser_(browser->GetWeakPtr()) {
    SetLayoutManager(std::make_unique<views::FlexLayout>())
        ->SetOrientation(views::LayoutOrientation::kHorizontal)
        .SetCrossAxisAlignment(views::LayoutAlignment::kStretch);
    // A control, where the bar around it drags the window.
    SetProperty(views::kHitTestComponentKey, static_cast<int>(HTCLIENT));
    const auto changed = base::BindRepeating(&OpenControl::SchedulePaint, base::Unretained(this));
    open_ = AddChildView(std::make_unique<Segment>(
        base::BindRepeating(&OpenControl::Open, base::Unretained(this)), Side::kLeading, changed));
    open_->SetBorder(views::CreateEmptyBorder(gfx::Insets::TLBR(0, 10, 0, 8)));
    // Its keys are on it already, so its tip is words alone.
    ShortcutTip::Install(*open_, l10n_util::GetStringUTF16(IDS_AUX_LITTLE_AUX_OPEN_IN_AUX_TOOLTIP));
    name_ = open_->AddChildView(std::make_unique<views::Label>(
        std::u16string(), views::style::CONTEXT_BUTTON_MD, views::style::STYLE_BODY_3));
    name_->SetAutoColorReadabilityEnabled(false);
    name_->SetCanProcessEventsWithinSubtree(false);
    // A long Space name ends in an ellipsis rather than taking the field's room.
    name_->SetElideBehavior(gfx::ELIDE_TAIL);
    name_->SetMaximumWidthSingleLine(kNameMost);
    keys_ = open_->AddChildView(std::make_unique<KeycapsView>());
    keys_->SetKeys(ui::Accelerator(ui::VKEY_O, ui::EF_COMMAND_DOWN));
    keys_->SetCanProcessEventsWithinSubtree(false);
    keys_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 8, 0, 0));
    chooser_ = AddChildView(std::make_unique<Segment>(
        base::BindRepeating(&OpenControl::ShowMenu, base::Unretained(this)), Side::kTrailing, changed));
    // The hairline's own place, between the sides.
    chooser_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, kHairline, 0, 0));
    chooser_->SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 6)));
    ShortcutTip::Install(*chooser_, l10n_util::GetStringUTF16(IDS_AUX_LITTLE_AUX_MOVE_TO_SPACE_TOOLTIP));
    chooser_->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_LITTLE_AUX_MOVE_TO_SPACE));
    chooser_->GetViewAccessibility().SetHasPopup(ax::mojom::HasPopup::kMenu);
    chevron_ = chooser_->AddChildView(std::make_unique<views::ImageView>());
    chevron_->SetImageSize(gfx::Size(kBarIcon, kBarIcon));
    chevron_->SetCanProcessEventsWithinSubtree(false);
    subscription_ = ObservePresentation(browser, base::BindRepeating(&OpenControl::Refresh, weak_.GetWeakPtr()));
    Refresh();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds& available) const override {
    gfx::Size size = views::View::CalculatePreferredSize(available);
    size.set_height(BarControlHeight());
    return size;
  }
  void AddedToWidget() override {
    widget_observation_.Observe(GetWidget());
    Refresh();
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    const SkColor ink = BarInk(*this);
    name_->SetEnabledColor(ink);
    keys_->SetInk(SkColorSetA(ink, kQuietInk));
    chevron_->SetImage(ui::ImageModel::FromVectorIcon(kQuickChevronIcon, SkColorSetA(ink, kQuietInk), kBarIcon));
  }
  void OnPaint(gfx::Canvas* canvas) override {
    views::View::OnPaint(canvas);
    if (!open_->lit() && !chooser_->lit()) return;
    cc::PaintFlags well;
    well.setAntiAlias(true);
    well.setColor(SidebarInk(*this, Dark(*this) ? 0x0afafafa : 0x0a0a0a0a));
    canvas->DrawPath(gfx::ContinuousRoundRectPath(BarShape(gfx::RectF(GetLocalBounds()), Side::kBoth)),
                     well);
    canvas->FillRect(GetMirroredRect(gfx::Rect(chooser_->x() - kHairline, kHairlineInset, kHairline,
                                               height() - 2 * kHairlineInset)),
                     aux_theme::GlassHairline(GetColorProvider()->GetColor(ui::kColorFrameActive)));
  }
  // The main window may have changed Space while Little Aux was in the back.
  void OnWidgetActivationChanged(views::Widget*, bool active) override {
    if (active) Refresh();
  }
  void OnWidgetDestroying(views::Widget*) override { widget_observation_.Reset(); }
 private:
  static constexpr int kHairline = 1;
  static constexpr int kHairlineInset = 8;
  static constexpr int kNameMost = 200;
  void Refresh() {
    if (!browser_) return;
    const bool enabled = !Presentation(browser_.get()).FindBool("promoting").value_or(false);
    open_->SetEnabled(enabled);
    chooser_->SetEnabled(enabled);
    // The Space Open opens into (OpenSpaceId), so the name says where it goes.
    const std::string current = OpenSpaceId(browser_.get());
    std::u16string text = l10n_util::GetStringUTF16(IDS_AUX_LITTLE_AUX_OPEN_IN_AUX);
    for (const auto& space : organization::ReadSpaceDirectory()) {
      if (!current.empty() && space.id == current) {
        text = l10n_util::GetStringFUTF16(IDS_AUX_LITTLE_AUX_OPEN_IN_SPACE, base::UTF8ToUTF16(space.name));
        break;
      }
    }
    if (name_->GetText() == text) return;
    name_->SetText(text);
    open_->GetViewAccessibility().SetName(text);
    // The bar's width follows the name.
    PreferredSizeChanged();
  }
  void Open() { OpenQuickInAux(browser_.get()); }
  void SelectSpace(std::string id) {
    auto browser = browser_;
    if (menu_) menu_->Close();
    if (browser)
      Promote(browser.get(), nullptr, id, base::BindOnce(&ReportFailure, browser));
  }
  void MenuClosed() {
    menu_closed_at_ = base::TimeTicks::Now();
    chooser_->SetHeld(false);
  }
  void ShowMenu() {
    const base::TimeTicks pressed = chooser_->TakePressTime();
    if (!browser_) return;
    // A press on the chevron while its menu is open puts the menu away: it
    // is still closing, or closed under this press.
    if (menu_) {
      if (!menu_->IsClosed()) menu_->Close();
      return;
    }
    if (!pressed.is_null() && menu_closed_at_ > pressed - kClosedByThisPress) return;
    auto bubble = std::make_unique<aux::AuxMenuBubble>(chooser_, views::BubbleBorder::TOP_RIGHT);
    bubble->SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    bubble->SetShowCloseButton(false);
    bubble->set_margins(gfx::Insets(kPopupInset));
    bubble->set_fixed_width(std::max(180, width()));
    bubble->set_corner_radius(frame_metrics::PopoverRadius());
    bubble->SetEnableArrowKeyTraversal(true);
    bubble->RegisterWindowClosingCallback(base::BindOnce(&OpenControl::MenuClosed, weak_.GetWeakPtr()));
    auto contents = std::make_unique<views::View>();
    contents->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));
    // The Space it would open into first, then the rest in order.
    auto spaces = organization::ReadSpaceDirectory();
    const std::string current = OpenSpaceId(browser_.get());
    std::ranges::stable_partition(spaces, [&](const auto& space) { return space.id == current; });
    // Each Space's mark as the Space switcher's list shows it.
    const SkColor ink = SidebarInk(*this, Dark(*this) ? 0xd9fafafa : 0xd90a0a0a);
    auto* profiles = g_browser_process->profile_manager();
    for (const auto& space : spaces) {
      auto* profile = profiles ? profiles->GetProfileByPath(organization::GroupPath(space.group))
                               : nullptr;
      const auto color =
          profile ? aux_theme::SpaceColor(profile, space.id) : space.color;
      const std::u16string name = base::UTF8ToUTF16(space.name);
      auto* row = contents->AddChildView(std::make_unique<MenuRow>(
          base::BindRepeating(&OpenControl::SelectSpace, weak_.GetWeakPtr(), space.id),
          SpaceMarkImage(space.icon, color, ink, kBarIcon), name));
      const auto description = organization::SpaceSignInTooltip(spaces, space);
      if (description != name) {
        row->SetTooltipText(description);
        row->GetViewAccessibility().SetName(description);
      }
    }
    if (spaces.empty()) {
      contents->AddChildView(std::make_unique<MenuRow>(views::Button::PressedCallback(), gfx::ImageSkia(),
          l10n_util::GetStringUTF16(IDS_AUX_LITTLE_AUX_NO_SPACES)))->SetEnabled(false);
    }
    auto scroll = std::make_unique<views::ScrollView>();
    scroll->SetDrawOverflowIndicator(false);
    scroll->SetBackgroundColor(std::nullopt);
    scroll->SetHorizontalScrollBarMode(views::ScrollView::ScrollBarMode::kDisabled);
    const auto area = display::Screen::Get()->GetDisplayMatching(chooser_->GetBoundsInScreen()).work_area();
    scroll->ClipHeightTo(0, area.height() / 2);
    scroll->SetContents(std::move(contents));
    bubble->SetContentsView(std::move(scroll));
    menu_ = aux::CreateAuxBubble(std::move(bubble))->GetWeakPtr();
    if (!menu_) return;
    chooser_->SetHeld(true);
    menu_->Show();
  }
  base::WeakPtr<BrowserWindowInterface> browser_;
  raw_ptr<Segment> open_ = nullptr;
  raw_ptr<Segment> chooser_ = nullptr;
  raw_ptr<views::Label> name_ = nullptr;
  raw_ptr<KeycapsView> keys_ = nullptr;
  raw_ptr<views::ImageView> chevron_ = nullptr;
  base::WeakPtr<views::Widget> menu_;
  base::TimeTicks menu_closed_at_;
  base::CallbackListSubscription subscription_;
  base::ScopedObservation<views::Widget, views::WidgetObserver> widget_observation_{this};
  base::WeakPtrFactory<OpenControl> weak_{this};
};
BEGIN_METADATA(OpenControl)
END_METADATA
// One of a preview's own views in its bar.
template <typename T>
T* FindInBar(BrowserWindowInterface* browser) {
  auto* view = browser ? BrowserView::GetBrowserViewForBrowser(browser) : nullptr;
  auto* toolbar = view ? view->toolbar() : nullptr;
  if (!toolbar) return nullptr;
  for (const auto& child : toolbar->children())
    if (auto* found = views::AsViewClass<T>(child.get())) return found;
  return nullptr;
}
Controls* FindControls(BrowserWindowInterface* browser) {
  return FindInBar<Controls>(browser);
}
bool Decorate(BrowserWindowInterface* browser) {
  if (!browser || !GetKind(browser) || browser->GetType() != BrowserWindowInterface::TYPE_POPUP)
    return false;
  auto* view = BrowserView::GetBrowserViewForBrowser(browser);
  auto* toolbar = view ? view->toolbar() : nullptr;
  auto* location = toolbar ? toolbar->location_bar_view() : nullptr;
  if (!location || !location->omnibox_view()) return false;
  const bool peek = GetKind(browser) == Kind::kPeek;
  if (!peek) {
    toolbar->InitAuxQuickExtensions();
    // Chromium popup location bars are read-only by default. A registered
    // Quick window is a small browser and keeps the actual omnibox editor.
    auto* omnibox = location->omnibox_view();
    omnibox->SetReadOnly(false);
    omnibox->GetViewAccessibility().SetReadOnly(false);
    omnibox->GetViewAccessibility().SetIsEditable(true);
    omnibox->SetPlaceholderText(l10n_util::GetStringUTF16(IDS_AUX_LITTLE_AUX_ADDRESS_PLACEHOLDER));
  }
  // TYPE_POPUP uses the existing location-bar FlexLayout. The real location
  // input/security model remains in place; only native siblings are added.
  const views::FlexSpecification fixed(views::LayoutOrientation::kHorizontal,
      views::MinimumFlexSizeRule::kPreferred, views::MaximumFlexSizeRule::kPreferred);
  toolbar->AddChildViewAt(std::make_unique<Controls>(browser), 0)
      ->SetProperty(views::kFlexBehaviorKey, fixed);
  // The bar is the window's own shade, as the main window's chrome is, with
  // the field the one soft fill on it. Chromium's popup bar is the field's
  // fill from edge to edge, which left the field a second step off the shade.
  toolbar->SetBackground(views::CreateSolidBackground(kColorToolbar));
  location->SetProperty(views::kMarginsKey, gfx::Insets::VH(kBarPadding, 0));
  // Chromium's toolbar Downloads button, and the other buttons its container
  // can grow, stay out of the bar, as they stay out of the main window's.
  // Little Aux's and Peek's downloads go to the main window's footer
  // (DownloadToolbarUIController::AuxFooter).
  for (const auto& child : toolbar->children())
    if (views::IsViewClass<PinnedToolbarActionsContainer>(child.get())) child->SetVisible(false);
  if (peek) {
    // Back, dismiss, the field, then the page actions, a gutter apart, the
    // last one clear of the window's corner.
    for (auto action : {PromoteButton::Action::kSplit, PromoteButton::Action::kTab}) {
      auto* button = toolbar->AddChildView(std::make_unique<PromoteButton>(browser, action));
      button->SetProperty(views::kFlexBehaviorKey, fixed);
      button->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(
          0, BarGap(), 0, action == PromoteButton::Action::kTab ? kBarEnd : 0));
    }
  } else {
    // The bar stands in for the window's title bar: the bar itself drags the
    // window, and the field and the controls in it are controls.
    toolbar->SetProperty(views::kHitTestComponentKey, static_cast<int>(HTCAPTION));
    location->SetProperty(views::kHitTestComponentKey, static_cast<int>(HTCLIENT));
    auto* open = toolbar->AddChildView(std::make_unique<OpenControl>(browser));
    open->SetProperty(views::kMarginsKey,
        gfx::Insets::TLBR(kBarPadding, BarGap(), kBarPadding, kBarEnd));
    open->SetProperty(views::kFlexBehaviorKey, fixed);
  }
  toolbar->InvalidateLayout();
  return true;
}
}  // namespace
bool OpenQuickInAux(BrowserWindowInterface* browser) {
  const auto kind = browser ? GetKind(browser) : std::nullopt;
  if (!kind) return false;
  if (*kind == Kind::kPeek)
    PromotePeek(browser, /*split=*/false);
  else
    // Into the Space its button names, by the same path as the Space menu.
    Promote(browser, nullptr, OpenSpaceId(browser),
            base::BindOnce(&ReportFailure, browser->GetWeakPtr()));
  return true;
}
bool CopyQuickLink(BrowserWindowInterface* browser, views::ImageButton* button) {
  if (!browser || GetKind(browser) != Kind::kQuick) return false;
  auto* contents = browser->GetTabStripModel()->GetActiveWebContents();
  if (!contents) return true;
  {
    ui::ScopedClipboardWriter writer(ui::ClipboardBuffer::kCopyPaste);
    writer.WriteText(base::UTF8ToUTF16(CleanLink(contents->GetVisibleURL()).spec()));
  }
  // The button itself says so; with no button to say it, a passing status does.
  if (auto* controls = button ? FindControls(browser) : nullptr)
    controls->LinkCopied(button);
  else
    ShowPreviewStatus(browser, l10n_util::GetStringUTF16(IDS_LINK_COPIED_TOAST_BODY));
  return true;
}
void StyleQuickLinkButton(views::ImageButton* button) {
  if (!button || !button->GetWidget()) return;
  // Quiet at rest, like the search glyph at the field's other end.
  const SkColor ink = BarInk(*button);
  const auto lit = ui::ImageModel::FromVectorIcon(kQuickLinkIcon, ink, kBarIcon);
  button->SetImageModel(views::Button::STATE_NORMAL,
      ui::ImageModel::FromVectorIcon(kQuickLinkIcon, SkColorSetA(ink, kQuietInk), kBarIcon));
  button->SetImageModel(views::Button::STATE_HOVERED, lit);
  button->SetImageModel(views::Button::STATE_PRESSED, lit);
}
void ClearQuickAddress(BrowserWindowInterface* browser) {
  auto* view = browser ? BrowserView::GetBrowserViewForBrowser(browser) : nullptr;
  auto* location = view && view->toolbar() ? view->toolbar()->location_bar_view() : nullptr;
  if (location && location->omnibox_view())
    location->omnibox_view()->SetUserText(std::u16string(), /*update_popup=*/false);
}
int NativePreviewBarPadding(BrowserWindowInterface* browser) {
  return GetKind(browser) ? kBarPadding : 0;
}
int NativePreviewControlsWidth(BrowserWindowInterface* browser) {
  if (!GetKind(browser)) return 0;
  auto* view = BrowserView::GetBrowserViewForBrowser(browser);
  auto* toolbar = view ? view->toolbar() : nullptr;
  if (!toolbar) return 0;
  int width = 0;
  for (const auto& child : toolbar->children())
    if (views::AsViewClass<Controls>(child.get()) || views::AsViewClass<PromoteButton>(child.get()) ||
        views::AsViewClass<OpenControl>(child.get())) {
      const auto* margins = child->GetProperty(views::kMarginsKey);
      width += child->GetPreferredSize().width() + (margins ? margins->width() : 0);
    }
  return width;
}
std::optional<gfx::Rect> PeekSheetBounds(BrowserWindowInterface* source) {
  auto* view = source ? BrowserView::GetBrowserViewForBrowser(source) : nullptr;
  if (!view || !view->GetWidget()) return std::nullopt;
  gfx::Rect sheet = PeekViewport(*view->GetWidget());
  if (sheet.IsEmpty()) return std::nullopt;
  sheet.ClampToCenteredSize(gfx::Size(sheet.width() * 9 / 10, sheet.height() * 9 / 10));
  return sheet;
}
void PresentPeekSheet(BrowserWindowInterface* peek) {
  if (GetKind(peek) != Kind::kPeek) return;
  if (auto* controls = FindControls(peek)) controls->PresentSheet();
}
void ShowPreviewStatus(BrowserWindowInterface* browser, const std::u16string& text) {
  auto* view = browser ? BrowserView::GetBrowserViewForBrowser(browser) : nullptr;
  if (!view || !view->GetWidget() || text.empty()) return;
  StatusToast::Show(view->GetWidget(), CardBounds(view), text);
}
void EnsureNativePreviewControls() {
  static bool installed = false;
  if (installed) return;
  SetNativeWindowDecorator(base::BindRepeating(&Decorate));
  installed = true;
}
}  // namespace aux::preview
