// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"

#include <algorithm>
#include <memory>
#include <utility>

#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/no_destructor.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux_keyboard_shortcuts.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/class_property.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/color/color_id.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/outsets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/text_utils.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/bubble/bubble_border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/menu/menu_controller.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"

DEFINE_UI_CLASS_PROPERTY_TYPE(aux::ShortcutTip*)

namespace aux {
namespace {
DEFINE_UI_CLASS_PROPERTY_KEY(ShortcutTip*, kShortcutTipKey, nullptr)
// Nesting depth of active ScopedSuppression tokens on a view subtree.
DEFINE_UI_CLASS_PROPERTY_KEY(int, kShortcutTipSuppressionCountKey, 0)

std::vector<ShortcutTip*>& LiveTips() {
  static base::NoDestructor<std::vector<ShortcutTip*>> tips;
  return *tips;
}

// The profile of the browser window `anchor` is in now, through the popups
// it may sit in, such as the Site panel. Asked each time, never kept: a
// window can switch profile in place, and the old one may be gone.
Profile* WindowProfile(const views::View& anchor) {
  for (const views::Widget* widget = anchor.GetWidget(); widget;
       widget = widget->parent()) {
    if (BrowserView* browser_view =
            BrowserView::GetBrowserViewForNativeWindow(
                widget->GetNativeWindow())) {
      return browser_view->browser()->GetProfile();
    }
  }
  return nullptr;
}

// A keycap: a rounded key a little taller than its glyph, a little wider for
// one character, wider for a word such as Space; a few points apart. The
// extension kit's keycap (.kit-keycap, .kit-keys) to the point.
constexpr int kKeycapHeight = 18;
constexpr int kKeycapMinWidth = 20;
constexpr int kKeycapPadding = 6;
constexpr int kKeycapGap = 4;
constexpr float kKeycapRadius = 6;
constexpr int kKeycapGlyphSize = 11;

// The tip: its words a pill's inset from its start and the keys a keycap's
// inset from its end, so the last key's corner sits inside the pane's.
constexpr int kTipInset = 4;
constexpr int kTipTextInset = 10;
constexpr int kTipHeight = kKeycapHeight + 2 * kTipInset;
constexpr int kTipLabelGap = 8;
constexpr int kTipTextSize = 12;
constexpr int kTipMostLabel = 280;
// Its distance from the control.
constexpr int kTipGap = 4;
constexpr base::TimeDelta kFade = base::Milliseconds(120);
// A tip put away this recently counts as still showing: the pointer moving
// from one control to the next shows the next one at once.
constexpr base::TimeDelta kStillShowing = base::Milliseconds(300);

// The tip on screen or fading out, of every window's; and when the last one
// was put away.
ShortcutTip* g_current = nullptr;
base::TimeTicks g_hidden_at;

const gfx::FontList& KeycapFont() {
  static const base::NoDestructor<gfx::FontList> font([] {
    const gfx::FontList base;
    return base.Derive(kKeycapGlyphSize - base.GetFontSize(), gfx::Font::NORMAL,
                       gfx::Font::Weight::MEDIUM);
  }());
  return *font;
}

int KeycapWidth(const std::u16string& glyph) {
  return std::max(kKeycapMinWidth,
                  gfx::GetStringWidth(glyph, KeycapFont()) + 2 * kKeycapPadding);
}

bool ReduceMotion() {
  return !gfx::Animation::ShouldRenderRichAnimation() ||
         gfx::Animation::PrefersReducedMotion();
}

// The tip's face: its words, then the keys.
class TipView final : public views::View {
  METADATA_HEADER(TipView, views::View)

 public:
  TipView() {
    layout_ = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), kTipLabelGap));
    layout_->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    layout_->set_minimum_cross_axis_size(kKeycapHeight);
    label_ = AddChildView(std::make_unique<views::Label>());
    label_->SetAutoColorReadabilityEnabled(false);
    // On the see-through veil there is no opaque ground to blend against.
    label_->SetSubpixelRenderingEnabled(false);
    label_->SetElideBehavior(gfx::ELIDE_TAIL);
    label_->SetMaximumWidthSingleLine(kTipMostLabel);
    keys_ = AddChildView(std::make_unique<KeycapsView>());
  }
  void Set(const std::u16string& label, const std::optional<ui::Accelerator>& keys) {
    label_->SetText(label);
    label_->SetVisible(!label.empty());
    keys_->SetVisible(keys.has_value());
    if (keys) keys_->SetKeys(*keys);
    layout_->set_inside_border_insets(gfx::Insets::TLBR(
        kTipInset, label.empty() ? kTipInset : kTipTextInset, kTipInset,
        keys ? kTipInset : kTipTextInset));
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    const PopupSurface surface = GetPopupSurface(*this);
    label_->SetEnabledColor(surface.text);
    // Light words on a dark pane read heavier, so they are a step lighter.
    const bool dark = color_utils::IsDark(SkColorSetA(surface.fill, SK_AlphaOPAQUE));
    const gfx::FontList base;
    label_->SetFontList(base.Derive(
        kTipTextSize - base.GetFontSize(), gfx::Font::NORMAL,
        dark ? gfx::Font::Weight::NORMAL : gfx::Font::Weight::MEDIUM));
    keys_->SetInk(surface.text);
  }

 private:
  raw_ptr<views::BoxLayout> layout_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
  raw_ptr<KeycapsView> keys_ = nullptr;
};
BEGIN_METADATA(TipView)
END_METADATA

// The tip's window: a pane of the popup surface below `anchor` (a control's
// bounds on screen, the gap already around them), above it where the screen
// has no room below, never active and never under the pointer.
class TipBubble final : public views::BubbleDialogDelegate {
 public:
  TipBubble(const gfx::Rect& anchor, gfx::NativeView parent)
      : views::BubbleDialogDelegate(nullptr, views::BubbleBorder::TOP_CENTER,
                                    views::BubbleBorder::DIALOG_SHADOW) {
    SetBackgroundColor(ui::kColorMenuBackground);
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets());
    set_corner_radius(std::min(frame_metrics::PopoverRadius(), kTipHeight / 2));
    SetCanActivate(false);
    set_close_on_deactivate(false);
    set_accept_events(false);
    set_accept_drag_drop(false);
    set_focus_traversable_from_anchor_view(false);
    set_adjust_if_offscreen(true);
    set_parent_window(parent);
    // The control it belongs to carries its words (its description).
    SetAccessibleWindowRole(ax::mojom::Role::kNone);
    SetAnchorRect(anchor);
    face_ = SetContentsView(std::make_unique<TipView>());
  }
  TipView& face() { return *face_; }

 private:
  raw_ptr<TipView> face_ = nullptr;
};

}  // namespace

std::vector<std::u16string> KeycapGlyphs(const ui::Accelerator& keys) {
  std::vector<std::u16string> glyphs = keys.GetShortcutVectorRepresentation();
  // Return as macOS's menus draw it, not Chromium's ⌤.
  if (!glyphs.empty() && keys.key_code() == ui::VKEY_RETURN) glyphs.back() = u"↩";
  return glyphs;
}

gfx::Size KeycapsSize(const std::vector<std::u16string>& glyphs) {
  if (glyphs.empty()) return gfx::Size();
  int width = (static_cast<int>(glyphs.size()) - 1) * kKeycapGap;
  for (const auto& glyph : glyphs) width += KeycapWidth(glyph);
  return gfx::Size(width, kKeycapHeight);
}

void PaintKeycaps(gfx::Canvas& canvas,
                  const gfx::Point& origin,
                  const std::vector<std::u16string>& glyphs,
                  SkColor ink) {
  // Dark ink is a light ground: a key there is a little darker than it, and
  // on a dark ground a little lighter, as a muted fill is either way.
  const bool light = color_utils::IsDark(ink);
  cc::PaintFlags fill;
  fill.setAntiAlias(true);
  fill.setColor(SkColorSetA(ink, light ? 0x12 : 0x1f));
  cc::PaintFlags edge;
  edge.setAntiAlias(true);
  edge.setStyle(cc::PaintFlags::kStroke_Style);
  edge.setStrokeWidth(1);
  edge.setColor(SkColorSetA(ink, light ? 0x14 : 0x1a));
  int x = origin.x();
  for (const auto& glyph : glyphs) {
    const gfx::Rect key(x, origin.y(), KeycapWidth(glyph), kKeycapHeight);
    gfx::RectF bounds(key);
    canvas.DrawRoundRect(bounds, kKeycapRadius, fill);
    bounds.Inset(0.5f);
    canvas.DrawRoundRect(bounds, kKeycapRadius - 0.5f, edge);
    canvas.DrawStringRectWithFlags(glyph, KeycapFont(), ink, key,
                                   gfx::Canvas::TEXT_ALIGN_CENTER |
                                       gfx::Canvas::NO_SUBPIXEL_RENDERING);
    x = key.right() + kKeycapGap;
  }
}

KeycapsView::KeycapsView() {
  SetCanProcessEventsWithinSubtree(false);
  // The control it sits in names its keys.
  GetViewAccessibility().SetIsIgnored(true);
}
KeycapsView::~KeycapsView() = default;

void KeycapsView::SetKeys(const ui::Accelerator& keys) {
  auto glyphs = KeycapGlyphs(keys);
  if (glyphs_ == glyphs) return;
  glyphs_ = std::move(glyphs);
  PreferredSizeChanged();
  SchedulePaint();
}

void KeycapsView::SetInk(SkColor ink) {
  if (ink_ == ink) return;
  ink_ = ink;
  SchedulePaint();
}

gfx::Size KeycapsView::CalculatePreferredSize(const views::SizeBounds&) const {
  return KeycapsSize(glyphs_);
}

void KeycapsView::OnPaint(gfx::Canvas* canvas) {
  views::View::OnPaint(canvas);
  const gfx::Size size = KeycapsSize(glyphs_);
  PaintKeycaps(*canvas,
               gfx::Point(GetMirroredXWithWidthInView((width() - size.width()) / 2,
                                                      size.width()),
                          (height() - size.height()) / 2),
               glyphs_, ink_);
}

BEGIN_METADATA(KeycapsView)
END_METADATA

ShortcutTip::ScopedSuppression::ScopedSuppression(views::View& scope)
    : scope_(&scope) {
  observation_.Observe(&scope);
  scope.SetProperty(
      kShortcutTipSuppressionCountKey,
      scope.GetProperty(kShortcutTipSuppressionCountKey) + 1);
  ShortcutTip::DismissInSubtree(&scope);
}

ShortcutTip::ScopedSuppression::~ScopedSuppression() {
  Release();
}

void ShortcutTip::ScopedSuppression::Release() {
  if (!scope_) return;
  views::View* scope = std::exchange(scope_, nullptr);
  observation_.Reset();
  const int next = std::max(0, scope->GetProperty(kShortcutTipSuppressionCountKey) - 1);
  if (next == 0)
    scope->ClearProperty(kShortcutTipSuppressionCountKey);
  else
    scope->SetProperty(kShortcutTipSuppressionCountKey, next);
}

void ShortcutTip::ScopedSuppression::OnViewIsDeleting(views::View*) {
  observation_.Reset();
  scope_ = nullptr;
}

// static
ShortcutTip& ShortcutTip::Install(views::View& anchor,
                                  std::u16string label,
                                  std::optional<int> command) {
  ShortcutTip* tip = Get(anchor);
  if (!tip) tip = new ShortcutTip(anchor);
  tip->command_ = command;
  tip->SetLabel(std::move(label));
  return *tip;
}

// static
ShortcutTip* ShortcutTip::Get(const views::View& anchor) {
  return anchor.GetProperty(kShortcutTipKey);
}

// static
void ShortcutTip::DismissInSubtree(const views::View* scope) {
  // Copy pointers because Hide/CloseNow can mutate UI state cleanly.
  const std::vector<ShortcutTip*> snapshot = LiveTips();
  for (ShortcutTip* tip : snapshot) {
    if (!scope || scope->Contains(&tip->anchor_.get())) {
      tip->Hide(/*fade=*/false);
    }
  }
}

ShortcutTip::ShortcutTip(views::View& anchor) : anchor_(anchor) {
  LiveTips().push_back(this);
  anchor.SetProperty(kShortcutTipKey, this);
  anchor.AddPreTargetHandler(this);
  view_observation_.Observe(&anchor);
  if (views::Widget* window = anchor.GetWidget()) window_observation_.Observe(window);
  // One tip: the system's own tooltip goes.
  anchor.SetTooltipText(std::u16string());
}

ShortcutTip::~ShortcutTip() {
  std::erase(LiveTips(), this);
  CloseNow();
  anchor_->RemovePreTargetHandler(this);
  anchor_->ClearProperty(kShortcutTipKey);
}

void ShortcutTip::SetLabel(std::u16string label) {
  label_ = std::move(label);
  UpdateDescription();
  if (widget_) {
    static_cast<TipBubble*>(widget_->widget_delegate()->AsBubbleDialogDelegate())
        ->face()
        .Set(label_, Keys());
    widget_->widget_delegate()->AsBubbleDialogDelegate()->SizeToContents();
  }
}

void ShortcutTip::SetKeys(std::optional<ui::Accelerator> keys) {
  keys_ = std::move(keys);
}

void ShortcutTip::Dismiss() {
  dismissed_ = true;
  Hide(/*fade=*/false);
}

void ShortcutTip::ShowOnFocusOnly() {
  focus_only_ = true;
}

bool ShortcutTip::IsSuppressed() const {
  if (views::MenuController::GetActiveInstance()) return true;
  for (const views::View* view = &anchor_.get(); view; view = view->parent()) {
    if (view->GetProperty(kShortcutTipSuppressionCountKey) > 0) return true;
  }
  return false;
}

std::optional<ui::Accelerator> ShortcutTip::Keys() const {
  if (!command_) return keys_;
  Profile* profile = WindowProfile(*anchor_);
  ui::Accelerator keys;
  if (profile && GetKeyboardShortcut(profile, *command_, &keys)) return keys;
  return std::nullopt;
}

// The words are said after the control's name, unless they are its name.
void ShortcutTip::UpdateDescription() {
  auto& accessibility = anchor_->GetViewAccessibility();
  if (!label_.empty() && label_ != accessibility.GetCachedName()) {
    accessibility.SetDescription(label_);
    described_ = true;
  } else if (std::exchange(described_, false)) {
    accessibility.RemoveDescription();
  }
}

void ShortcutTip::Schedule() {
  if (IsSuppressed()) {
    Hide(/*fade=*/false);
    return;
  }
  if (shown_ && widget_) return;
  const bool switching = (g_current && g_current != this && g_current->shown_ &&
                          g_current->widget_) ||
                         base::TimeTicks::Now() - g_hidden_at < kStillShowing;
  if (switching) {
    Show(/*at_once=*/true);
    return;
  }
  show_timer_.Start(FROM_HERE, base::Milliseconds(frame_metrics::kHoverIntentMs),
                    base::BindOnce(&ShortcutTip::Show, base::Unretained(this), false));
}

void ShortcutTip::Show(bool at_once) {
  show_timer_.Stop();
  views::Widget* window = anchor_->GetWidget();
  const std::optional<ui::Accelerator> keys = Keys();
  if (!window || !anchor_->IsDrawn() || IsSuppressed() ||
      (label_.empty() && !keys)) {
    return;
  }
  if (g_current && g_current != this) g_current->CloseNow();
  CloseNow();
  gfx::Rect bounds = anchor_->GetBoundsInScreen();
  bounds.Outset(gfx::Outsets::VH(kTipGap, 0));
  auto bubble = std::make_unique<TipBubble>(bounds, window->GetNativeView());
  bubble->face().Set(label_, keys);
  views::Widget* widget = CreateAuxBubble(std::move(bubble));
  widget_ = widget->GetWeakPtr();
  widget->SetVisibilityChangedAnimationsEnabled(false);
  g_current = this;
  shown_ = true;
  const bool fade = !at_once && !ReduceMotion();
  fade_.SetSlideDuration(kFade);
  clock_.emplace(*widget->GetRootView(),
                 std::initializer_list<raw_ref<gfx::Animation>>{
                     raw_ref<gfx::Animation>(fade_)});
  fade_.Reset(fade ? 0 : 1);
  widget->SetOpacity(fade_.GetCurrentValue());
  widget->ShowInactive();
  if (fade) fade_.Show();
}

void ShortcutTip::Hide(bool fade) {
  show_timer_.Stop();
  if (!shown_) {
    if (!fade) CloseNow();
    return;
  }
  shown_ = false;
  g_hidden_at = fade ? base::TimeTicks::Now() : base::TimeTicks();
  if (fade && !ReduceMotion()) {
    fade_.Hide();
    return;
  }
  CloseNow();
}

void ShortcutTip::CloseNow() {
  shown_ = false;
  fade_.Reset(0);
  if (g_current == this) g_current = nullptr;
  if (base::WeakPtr<views::Widget> widget = std::exchange(widget_, nullptr); widget) {
    widget->Close();
  }
}

void ShortcutTip::OnMouseEvent(ui::MouseEvent* event) {
  switch (event->type()) {
    // Only the anchor's own: a control inside it, such as a tile's ⋯, has a
    // tip of its own.
    case ui::EventType::kMouseEntered:
      if (event->target() != &anchor_.get()) return;
      hovered_ = true;
      if (!dismissed_ && !focus_only_ && !IsSuppressed()) Schedule();
      return;
    case ui::EventType::kMouseExited:
      if (event->target() != &anchor_.get()) return;
      hovered_ = false;
      dismissed_ = false;
      Hide(/*fade=*/true);
      return;
    case ui::EventType::kMousePressed:
      Dismiss();
      return;
    case ui::EventType::kMousewheel:
      Hide(/*fade=*/false);
      return;
    default:
      return;
  }
}

void ShortcutTip::OnScrollEvent(ui::ScrollEvent*) {
  Hide(/*fade=*/false);
}

void ShortcutTip::OnKeyEvent(ui::KeyEvent* event) {
  if (event->type() == ui::EventType::kKeyPressed) Hide(/*fade=*/false);
}

void ShortcutTip::OnGestureEvent(ui::GestureEvent* event) {
  if (event->type() == ui::EventType::kGestureTapDown) Dismiss();
}

void ShortcutTip::OnViewVisibilityChanged(views::View*, views::View*, bool) {
  if (!anchor_->IsDrawn()) Hide(/*fade=*/false);
}

void ShortcutTip::OnViewAddedToWidget(views::View*) {
  window_observation_.Reset();
  window_observation_.Observe(anchor_->GetWidget());
}

void ShortcutTip::OnViewRemovedFromWidget(views::View*) {
  Hide(/*fade=*/false);
  window_observation_.Reset();
}

// Focus from the keyboard shows the tip, as the pointer resting does; focus
// a press gave the control doesn't.
void ShortcutTip::OnViewFocused(views::View*) {
  const views::FocusManager* focus = anchor_->GetFocusManager();
  if (!dismissed_ && !IsSuppressed() && focus &&
      focus->focus_change_reason() ==
          views::FocusManager::FocusChangeReason::kFocusTraversal) {
    Schedule();
  }
}

void ShortcutTip::OnViewBlurred(views::View*) {
  if (!hovered_ || focus_only_) Hide(/*fade=*/true);
}

void ShortcutTip::OnViewIsDeleting(views::View*) {
  view_observation_.Reset();
  delete this;
}

void ShortcutTip::OnWidgetActivationChanged(views::Widget*, bool active) {
  if (!active) Hide(/*fade=*/false);
}

void ShortcutTip::OnWidgetDestroying(views::Widget*) {
  Hide(/*fade=*/false);
  window_observation_.Reset();
}

void ShortcutTip::AnimationProgressed(const gfx::Animation*) {
  if (widget_) widget_->SetOpacity(fade_.GetCurrentValue());
}

void ShortcutTip::AnimationEnded(const gfx::Animation*) {
  if (!shown_) CloseNow();
}

}  // namespace aux
