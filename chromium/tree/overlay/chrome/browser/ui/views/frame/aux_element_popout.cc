// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_element_popout.h"
#include "chrome/browser/ui/views/frame/aux_display_clock.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "cc/paint/paint_image.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_capture.h"
#include "chrome/browser/ui/views/frame/aux_element_popout_feed.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/grit/generated_resources.h"
#include "components/policy/core/common/policy_pref_names.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/browser/web_contents_observer.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkBlendMode.h"
#include "third_party/skia/include/core/SkCanvas.h"
#include "third_party/skia/include/core/SkImage.h"
#include "third_party/skia/include/core/SkPaint.h"
#include "third_party/skia/include/core/SkRect.h"
#include "third_party/skia/include/core/SkSamplingOptions.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/ui_base_types.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/display/display.h"
#include "ui/display/screen.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/geometry/size_conversions.h"
#include "ui/gfx/geometry/size_f.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/geometry/vector2d.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/strings/grit/ui_strings.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/label.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/style/typography.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/widget/widget_observer.h"

namespace aux {
namespace {
#include "chrome/browser/ui/views/frame/aux_element_popout_icons.inc"

using State = PopOutFeed::State;

// A control's row, as on Capture's bar, and its glyph.
constexpr int kRow = 28;
constexpr int kGlyph = 16;
// The controls' pane from the window's corner.
constexpr int kControlsInset = 2 * kPopupInset;
// From the screen's edges, and between pop-outs stacked up the side.
constexpr int kScreenEdge = 16;
constexpr int kStackGap = 12;
// A new pop-out: its shorter side at least this, and at most a share of the
// screen.
constexpr float kSmallestSide = 160;
constexpr float kMostOfWidth = 0.4f;
constexpr float kMostOfHeight = 0.5f;
// Generous initial shape bounds (only for initial/reshaped framing, never
// locking manual resize): wide deploy progress bars (e.g. 800x80) and tall CI
// logs open at their natural shape without forced letterbox bars.
constexpr float kTallest = 1.f / 12.f;
constexpr float kWidest = 12.f;
// The least a pop-out can be resized to: room for its controls.
constexpr int kNarrowest = 2 * kControlsInset + 2 * kPopupInset + 2 * kRow + 2;
constexpr int kLowest = 2 * kControlsInset + 2 * kPopupInset + kRow;
// The gone pane stacked: its note over Pick again.
constexpr gfx::Insets kGoneStackInsets =
    gfx::Insets::TLBR(10, 2 * kPopupInset, 2 * kPopupInset, 2 * kPopupInset);
constexpr int kGoneStackGap = 8;
// Its controls fade in under the pointer, and it lifts from the page into
// its corner; then the first picture has this long to come.
constexpr base::TimeDelta kControlsFade = base::Milliseconds(150);
constexpr base::TimeDelta kLift = base::Milliseconds(260);
constexpr base::TimeDelta kClose = base::Milliseconds(140);
// A part gone from the page stays in its window under this much of the
// window's shade.
constexpr SkAlpha kGoneVeil = 0xB8;

bool Moves() {
  return gfx::Animation::ShouldRenderRichAnimation() &&
         !gfx::Animation::PrefersReducedMotion();
}

BrowserView* BrowserViewOf(content::WebContents& page) {
  return BrowserView::GetBrowserViewForNativeWindow(
      page.GetTopLevelNativeWindow());
}

// The screen's pixels to a point where `widget` is.
float ScaleOf(const views::Widget& widget) {
  return display::Screen::Get()
      ->GetDisplayNearestView(widget.GetNativeView())
      .device_scale_factor();
}

// The pop-out's window, in its page's browser window's colours (its light or
// dark, its Space's theme) as a window on it would be, following them as
// they change, and the next window's when its tab moves.
class PopOutWidget final : public views::Widget, public views::WidgetObserver {
 public:
  explicit PopOutWidget(views::Widget& browser) { Follow(&browser); }

  // Takes `browser`'s colours from now on; its own system's, with none.
  void Follow(views::Widget* browser) {
    if (browser == browser_) return;
    Stop();
    browser_ = browser;
    if (browser_) observation_.Observe(browser_);
    if (GetRootView() && !IsClosed()) ThemeChanged();
  }

  // Follows nothing more: the window is going.
  void Stop() {
    observation_.Reset();
    browser_ = nullptr;
  }

  // views::Widget:
  const ui::ThemeProvider* GetThemeProvider() const override {
    return browser_ ? browser_->GetThemeProvider()
                    : views::Widget::GetThemeProvider();
  }
  ui::ColorProviderKey::ThemeInitializerSupplier* GetCustomTheme()
      const override {
    return browser_ ? browser_->GetCustomTheme()
                    : views::Widget::GetCustomTheme();
  }
  const ui::NativeTheme* GetNativeTheme() const override {
    return browser_ ? browser_->GetNativeTheme()
                    : views::Widget::GetNativeTheme();
  }

 private:
  // views::Widget: the browser window's whole key, as a child window takes
  // its parent's.
  ui::ColorProviderKey GetColorProviderKey() const override {
    return browser_ ? browser_->GetCurrentColorProviderKey()
                    : views::Widget::GetColorProviderKey();
  }

  // views::WidgetObserver:
  void OnWidgetThemeChanged(views::Widget*) override {
    if (!IsClosed()) ThemeChanged();
  }
  void OnWidgetDestroying(views::Widget*) override { Follow(nullptr); }

  raw_ptr<views::Widget> browser_ = nullptr;
  base::ScopedObservation<views::Widget, views::WidgetObserver> observation_{
      this};
};

// A pane of the popup surface in the window, blurring the picture under it:
// the controls, a notice, the gone panel.
class GlassPane final : public views::View {
  METADATA_HEADER(GlassPane, views::View)

 public:
  GlassPane() {
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
  }

 private:
  void OnPaint(gfx::Canvas* canvas) override {
    PaintPopupSurface(canvas, gfx::RectF(GetLocalBounds()),
                      GetPopupSurface(*this));
  }
  void OnBoundsChanged(const gfx::Rect&) override { Blur(); }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    Blur();
  }
  void Blur() {
    BlurBehindPopupSurface(*layer(), gfx::RectF(GetLocalBounds()),
                           GetPopupSurface(*this));
  }
};
BEGIN_METADATA(GlassPane)
END_METADATA

// A glyph on the glass: quiet at rest, a row's fill under the pointer.
class GlassButton final : public views::ImageButton {
  METADATA_HEADER(GlassButton, views::ImageButton)

 public:
  GlassButton(PressedCallback pressed,
              const gfx::VectorIcon& icon,
              const std::u16string& name)
      : views::ImageButton(std::move(pressed)), icon_(icon) {
    SetPreferredSize(gfx::Size(kRow, kRow));
    SetImageHorizontalAlignment(ALIGN_CENTER);
    SetImageVerticalAlignment(ALIGN_MIDDLE);
    GetViewAccessibility().SetName(name);
    StyleAuxFocusRing(this, /*inside=*/false, &PopupRowRadius);
    ShortcutTip::Install(*this, name);
  }

 private:
  void OnThemeChanged() override {
    views::ImageButton::OnThemeChanged();
    const PopupSurface surface = GetPopupSurface(*this);
    SetImageModel(STATE_NORMAL, ui::ImageModel::FromVectorIcon(
                                    *icon_, surface.secondary, kGlyph));
    for (auto state : {STATE_HOVERED, STATE_PRESSED}) {
      SetImageModel(state,
                    ui::ImageModel::FromVectorIcon(*icon_, surface.text, kGlyph));
    }
  }
  void StateChanged(ButtonState old_state) override {
    views::ImageButton::StateChanged(old_state);
    SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (GetState() != STATE_HOVERED && GetState() != STATE_PRESSED) return;
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(GetState() == STATE_PRESSED ? surface.row_pressed
                                               : surface.row);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), PopupRowRadius(),
                          flags);
  }

  const raw_ref<const gfx::VectorIcon> icon_;
};
BEGIN_METADATA(GlassButton)
END_METADATA

// A word on the glass, with its glyph: Pick again.
class GlassWordButton final : public views::LabelButton {
  METADATA_HEADER(GlassWordButton, views::LabelButton)

 public:
  GlassWordButton(PressedCallback pressed,
                  const std::u16string& text,
                  const gfx::VectorIcon& icon)
      : views::LabelButton(std::move(pressed), text), icon_(icon) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 10)));
    SetLabelStyle(views::style::STYLE_BODY_4_MEDIUM);
    label()->SetSubpixelRenderingEnabled(false);
    SetImageLabelSpacing(6);
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetMinSize(gfx::Size(kRow, kRow));
    SetMaxSize(gfx::Size(0, kRow));
    StyleAuxFocusRing(this, /*inside=*/false, &PopupRowRadius);
  }

 private:
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    const PopupSurface surface = GetPopupSurface(*this);
    SetEnabledTextColors(surface.text);
    SetImageModel(STATE_NORMAL,
                  ui::ImageModel::FromVectorIcon(*icon_, surface.text, kGlyph));
  }
  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    // A quiet fill at rest too: the panel's one action.
    flags.setColor(GetState() == STATE_NORMAL ? surface.row
                                              : surface.row_pressed);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), PopupRowRadius(),
                          flags);
  }

  const raw_ref<const gfx::VectorIcon> icon_;
};
BEGIN_METADATA(GlassWordButton)
END_METADATA

// A line on the glass, in the pane's ink.
class GlassLabel final : public views::Label {
  METADATA_HEADER(GlassLabel, views::Label)

 public:
  explicit GlassLabel(const std::u16string& text)
      : views::Label(text,
                     views::style::CONTEXT_LABEL,
                     views::style::STYLE_BODY_4_MEDIUM) {
    SetAutoColorReadabilityEnabled(false);
    SetSubpixelRenderingEnabled(false);
    SetElideBehavior(gfx::ELIDE_TAIL);
  }

 private:
  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    SetEnabledColor(GetPopupSurface(*this).text);
  }
};
BEGIN_METADATA(GlassLabel)
END_METADATA

// What the window asks of its pop-out.
class Owner {
 public:
  virtual void BackToTab() = 0;
  virtual void PickAgain() = 0;
  virtual void Close() = 0;
  virtual void Resized() = 0;

 protected:
  virtual ~Owner() = default;
};

// The window's contents: the part, drawn to fill the window as it keeps
// its shape (centred on the window's shade should the window be another
// shape for a moment), the controls in the top trailing corner under the
// pointer, and what is wrong when the part isn't showing.
class PopOutView final : public views::View,
                         public views::FocusChangeListener,
                         public gfx::AnimationDelegate {
  METADATA_HEADER(PopOutView, views::View)

 public:
  explicit PopOutView(Owner& owner) : owner_(owner) {
    SetNotifyEnterExitOnChild(true);
    GetViewAccessibility().SetRole(ax::mojom::Role::kImage);
    AddAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));

    controls_ = AddChildView(std::make_unique<GlassPane>());
    auto* row = controls_->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(kPopupInset),
        2));
    row->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    controls_->AddChildView(std::make_unique<GlassButton>(
        base::BindRepeating(&Owner::BackToTab, base::Unretained(&owner)),
        kPopOutBackIcon,
        l10n_util::GetStringUTF16(IDS_AUX_POPOUT_BACK_TO_TAB)));
    controls_->AddChildView(std::make_unique<GlassButton>(
        base::BindRepeating(&Owner::Close, base::Unretained(&owner)),
        kPopOutCloseIcon, l10n_util::GetStringUTF16(IDS_APP_CLOSE)));
    controls_->GetViewAccessibility().SetRole(ax::mojom::Role::kToolbar);
    controls_->layer()->SetOpacity(0);

    notice_ = AddChildView(std::make_unique<GlassPane>());
    notice_->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal,
        gfx::Insets::VH(kPopupInset, 12)));
    notice_->AddChildView(std::make_unique<GlassLabel>(
        l10n_util::GetStringUTF16(IDS_AUX_POPOUT_OUT_OF_VIEW)));
    notice_->SetVisible(false);

    gone_ = AddChildView(std::make_unique<GlassPane>());
    gone_layout_ = gone_->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical, kGoneStackInsets,
        kGoneStackGap));
    gone_layout_->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    gone_label_ = gone_->AddChildView(std::make_unique<GlassLabel>(
        l10n_util::GetStringUTF16(IDS_AUX_POPOUT_GONE)));
    pick_ = gone_->AddChildView(std::make_unique<GlassWordButton>(
        base::BindRepeating(&Owner::PickAgain, base::Unretained(&owner)),
        l10n_util::GetStringUTF16(IDS_AUX_POPOUT_PICK_AGAIN),
        kPopOutPickIcon));
    gone_->SetVisible(false);

    fade_.SetSlideDuration(kControlsFade);
    fade_.SetTweenType(gfx::Tween::EASE_OUT);
  }

  ~PopOutView() override {
    if (focus_manager_) focus_manager_->RemoveFocusChangeListener(this);
  }

  // Draws the piece `shown` of `frame`, where the part's whole box is
  // `whole`, into the window's one picture of the part, at the window's own
  // pixels. The rest of the part, out of the page's view, keeps what the
  // picture last showed there.
  void Draw(const SkBitmap& frame,
            const gfx::Rect& shown,
            const gfx::Rect& whole) {
    part_ = gfx::SizeF(whole.size());
    const gfx::Size pixels = gfx::ToRoundedSize(
        gfx::ScaleSize(Fitted().size(), ScaleOf(*GetWidget())));
    SkBitmap piece;
    if (pixels.IsEmpty() ||
        !frame.extractSubset(&piece, gfx::RectToSkIRect(shown))) {
      return;
    }
    if (picture_.width() != pixels.width() ||
        picture_.height() != pixels.height()) {
      // A new size: a new picture, from the last until the piece covers it.
      SkBitmap resized;
      if (!resized.tryAllocN32Pixels(pixels.width(), pixels.height())) return;
      resized.eraseColor(SK_ColorTRANSPARENT);
      if (!picture_.drawsNothing()) {
        SkCanvas(resized).drawImageRect(
            picture_.asImage(),
            SkRect::MakeIWH(pixels.width(), pixels.height()),
            SkSamplingOptions(SkFilterMode::kLinear));
      }
      picture_ = std::move(resized);
    }
    const float x = pixels.width() / static_cast<float>(whole.width());
    const float y = pixels.height() / static_cast<float>(whole.height());
    SkPaint replace;
    replace.setBlendMode(SkBlendMode::kSrc);
    // The capture is about the window's size; a pop-out drawn much smaller
    // than its page's largest is drawn from the piece's smaller copies, made
    // only then.
    SkCanvas(picture_).drawImageRect(
        piece.asImage(), SkRect::MakeIWH(shown.width(), shown.height()),
        SkRect::MakeXYWH((shown.x() - whole.x()) * x,
                         (shown.y() - whole.y()) * y, shown.width() * x,
                         shown.height() * y),
        SkSamplingOptions(SkFilterMode::kLinear, SkMipmapMode::kNearest),
        &replace, SkCanvas::kStrict_SrcRectConstraint);
    // What this paint shows: the display list keeps its own copy.
    image_ = cc::PaintImage::CreateFromBitmap(picture_);
    SchedulePaint();
  }

  // Says the part is out of the page's view, or nothing.
  void SetOutOfView(bool out) {
    if (notice_->GetVisible() == out) return;
    notice_->SetVisible(out);
    InvalidateLayout();
  }

  // What is wrong, and whether picking again could mend it; or nothing.
  void SetTrouble(std::optional<int> message, bool pick) {
    trouble_ = message.has_value();
    if (message) {
      gone_label_->SetText(l10n_util::GetStringUTF16(*message));
      pick_->SetVisible(pick);
      GetViewAccessibility().AnnouncePolitely(gone_label_->GetText());
    }
    gone_->SetVisible(trouble_);
    UpdateControls();
    InvalidateLayout();
    SchedulePaint();
  }

  void SetName(const std::u16string& name) {
    GetViewAccessibility().SetName(name);
  }

 private:
  // views::View:
  gfx::Size GetMinimumSize() const override {
    return gfx::Size(kNarrowest, kLowest);
  }

  void AddedToWidget() override {
    views::View::AddedToWidget();
    if (views::FocusManager* fm = GetFocusManager(); fm && fm != focus_manager_) {
      if (focus_manager_) focus_manager_->RemoveFocusChangeListener(this);
      focus_manager_ = fm;
      focus_manager_->AddFocusChangeListener(this);
    }
  }

  void RemovedFromWidget() override {
    if (focus_manager_) {
      focus_manager_->RemoveFocusChangeListener(this);
      focus_manager_ = nullptr;
    }
    views::View::RemovedFromWidget();
  }

  // views::FocusChangeListener:
  void OnDidChangeFocus(views::View*, views::View* focused_now) override {
    const bool focused = focused_now && controls_->Contains(focused_now);
    if (controls_focused_ == focused) return;
    controls_focused_ = focused;
    UpdateControls();
  }
  void OnFocusManagerDestroying(views::FocusManager* focus_manager) override {
    if (focus_manager_ == focus_manager) {
      focus_manager_->RemoveFocusChangeListener(this);
      focus_manager_ = nullptr;
    }
  }

  void Layout(PassKey) override {
    const gfx::Rect bounds = GetLocalBounds();
    const gfx::Size controls = controls_->GetPreferredSize();
    controls_->SetBounds(bounds.right() - kControlsInset - controls.width(),
                         kControlsInset, controls.width(), controls.height());
    if (notice_->GetVisible()) {
      gfx::Size notice = notice_->GetPreferredSize();
      notice.SetToMin(gfx::Size(bounds.width() - 2 * kControlsInset,
                                notice.height()));
      notice_->SetBounds(bounds.x() + (bounds.width() - notice.width()) / 2,
                         bounds.bottom() - kControlsInset - notice.height(),
                         notice.width(), notice.height());
    }
    if (gone_->GetVisible()) {
      // The gone pane stacks under the controls while it fits below them,
      // else it becomes a row beside them, so "Pick again" is never clipped
      // or covered on a short window.
      const int free_top = 2 * kControlsInset + controls.height();
      const int free_bottom = bounds.bottom() - kControlsInset;
      const bool compact = GoneStackedHeight() > free_bottom - free_top;
      UpdateGoneLayout(compact);
      gfx::Size gone = gone_->GetPreferredSize();
      const int max_height = std::max(0, bounds.height() - 2 * kControlsInset);
      if (compact) {
        // Keep the compact horizontal row vertically centred and clear of the
        // floating controls pane so "Pick again" is never clipped or covered.
        const int controls_span = controls.width() + kControlsInset;
        const int free_left = kControlsInset;
        const int free_right = bounds.right() - kControlsInset - controls_span;
        const int free_width = std::max(0, free_right - free_left);
        gone.SetToMin(gfx::Size(free_width, max_height));
        const int centered_x = bounds.x() + (bounds.width() - gone.width()) / 2;
        const int x = std::clamp(
            centered_x, free_left,
            std::max(free_left, free_right - gone.width()));
        gone_->SetBounds(x, bounds.y() + (bounds.height() - gone.height()) / 2,
                         gone.width(), gone.height());
      } else {
        // Centred in the window, kept below the controls.
        gone.SetToMin(
            gfx::Size(std::max(0, bounds.width() - 2 * kControlsInset),
                      free_bottom - free_top));
        const int centered_y = bounds.y() + (bounds.height() - gone.height()) / 2;
        const int y = std::clamp(centered_y, free_top, free_bottom - gone.height());
        gone_->SetBounds(bounds.x() + (bounds.width() - gone.width()) / 2, y,
                         gone.width(), gone.height());
      }
    }
    LayoutSuperclass<views::View>(this);
  }

  int GoneStackedHeight() const {
    int height =
        kGoneStackInsets.height() + gone_label_->GetPreferredSize().height();
    if (pick_->GetVisible())
      height += kGoneStackGap + pick_->GetPreferredSize().height();
    return height;
  }

  void UpdateGoneLayout(bool compact) {
    const bool pick_visible = pick_->GetVisible();
    if (gone_compact_ == compact && gone_pick_visible_ == pick_visible) {
      return;
    }
    gone_compact_ = compact;
    gone_pick_visible_ = pick_visible;
    gone_layout_->SetOrientation(
        compact ? views::BoxLayout::Orientation::kHorizontal
                : views::BoxLayout::Orientation::kVertical);
    gone_layout_->set_inside_border_insets(
        compact ? (pick_visible
                       ? gfx::Insets::TLBR(kPopupInset, 12, kPopupInset,
                                           kPopupInset)
                       : gfx::Insets::VH(kPopupInset, 12))
                : kGoneStackInsets);
    gone_layout_->set_between_child_spacing(compact ? 10 : kGoneStackGap);
    gone_layout_->SetFlexForView(gone_label_, compact ? 1 : 0);
    gone_->InvalidateLayout();
  }

  void OnBoundsChanged(const gfx::Rect&) override { owner_->Resized(); }
  void OnDeviceScaleFactorChanged(float old_scale, float new_scale) override {
    views::View::OnDeviceScaleFactorChanged(old_scale, new_scale);
    owner_->Resized();
  }

  // Where the whole part is drawn: as large as the window takes it, centred
  // on the window's shade should the window be another shape for a moment.
  gfx::RectF Fitted() const {
    const gfx::RectF bounds(GetLocalBounds());
    if (part_.IsEmpty() || bounds.IsEmpty()) return gfx::RectF();
    const float scale = std::min(bounds.width() / part_.width(),
                                 bounds.height() / part_.height());
    gfx::RectF drawn(gfx::ScaleSize(part_, scale));
    drawn.Offset((bounds.width() - drawn.width()) / 2,
                 (bounds.height() - drawn.height()) / 2);
    return drawn;
  }

  void OnPaint(gfx::Canvas* canvas) override {
    const PopupSurface surface = GetPopupSurface(*this);
    const gfx::RectF bounds(GetLocalBounds());
    cc::PaintFlags veil;
    veil.setColor(surface.fill);
    canvas->DrawRect(bounds, veil);
    if (image_) {
      // The picture is at the window's pixels; until the next is drawn for
      // a window just resized, it stretches to fit.
      cc::PaintFlags flags;
      canvas->sk_canvas()->drawImageRect(
          image_, SkRect::MakeIWH(image_.width(), image_.height()),
          gfx::RectFToSkRect(Fitted()),
          SkSamplingOptions(SkFilterMode::kLinear), &flags,
          SkCanvas::kStrict_SrcRectConstraint);
    }
    if (trouble_) {
      cc::PaintFlags dim;
      dim.setColor(SkColorSetA(surface.fill, kGoneVeil));
      canvas->DrawRect(bounds, dim);
    }
  }

  // A click on the part goes back to its tab; a drag moves the window.
  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (!event.IsOnlyLeftMouseButton()) return false;
    press_ = ScreenPoint(event);
    origin_ = GetWidget()->GetWindowBoundsInScreen().origin();
    dragged_ = false;
    return true;
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    if (!press_) return false;
    const gfx::Vector2d travel = ScreenPoint(event) - *press_;
    if (!dragged_ && std::max(std::abs(travel.x()), std::abs(travel.y())) <
                         frame_metrics::kDragThreshold) {
      return true;
    }
    dragged_ = true;
    views::Widget* widget = GetWidget();
    widget->SetBounds(gfx::Rect(origin_ + travel,
                                widget->GetWindowBoundsInScreen().size()));
    return true;
  }
  void OnMouseReleased(const ui::MouseEvent& event) override {
    const bool clicked = press_ && !dragged_;
    press_.reset();
    if (clicked) owner_->BackToTab();
  }
  void OnMouseCaptureLost() override { press_.reset(); }
  void OnMouseEntered(const ui::MouseEvent&) override {
    hovered_ = true;
    UpdateControls();
  }
  void OnMouseExited(const ui::MouseEvent&) override {
    hovered_ = false;
    UpdateControls();
  }
  bool AcceleratorPressed(const ui::Accelerator&) override {
    owner_->Close();
    return true;
  }

  gfx::Point ScreenPoint(const ui::MouseEvent& event) const {
    gfx::Point point = event.location();
    views::View::ConvertPointToScreen(this, &point);
    return point;
  }

  // The controls show under the pointer, while keyboard focus is on a control,
  // and while something is wrong.
  void UpdateControls() {
    const bool show = hovered_ || trouble_ || controls_focused_;
    if (!Moves()) {
      fade_.Reset(show ? 1 : 0);
      AnimationProgressed(&fade_);
      return;
    }
    if (show) {
      fade_.Show();
    } else {
      fade_.Hide();
    }
  }

  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation*) override {
    controls_->layer()->SetOpacity(
        static_cast<float>(fade_.GetCurrentValue()));
  }

  const raw_ref<Owner> owner_;
  raw_ptr<views::FocusManager> focus_manager_ = nullptr;
  raw_ptr<views::View> controls_ = nullptr;
  raw_ptr<views::View> notice_ = nullptr;
  raw_ptr<views::View> gone_ = nullptr;
  raw_ptr<views::BoxLayout> gone_layout_ = nullptr;
  raw_ptr<views::Label> gone_label_ = nullptr;
  raw_ptr<views::View> pick_ = nullptr;
  bool gone_compact_ = false;
  bool gone_pick_visible_ = true;
  // The part's size in the capture, and the window's picture of it.
  gfx::SizeF part_;
  SkBitmap picture_;
  cc::PaintImage image_;
  bool trouble_ = false;
  bool hovered_ = false;
  bool controls_focused_ = false;
  std::optional<gfx::Point> press_;
  gfx::Point origin_;
  bool dragged_ = false;
  gfx::SlideAnimation fade_{this};
  aux::DisplayClock clock_{*this, {raw_ref<gfx::Animation>(fade_)}};
};
BEGIN_METADATA(PopOutView)
END_METADATA

class PopOut;

// Every pop-out open now.
std::vector<std::unique_ptr<PopOut>>& PopOuts() {
  static base::NoDestructor<std::vector<std::unique_ptr<PopOut>>> pop_outs;
  return *pop_outs;
}

// The pop-out whose part left its page and that asked to pick again: the
// next pop-out of that page goes into it.
base::WeakPtr<PopOut>& PickingAgain() {
  static base::NoDestructor<base::WeakPtr<PopOut>> picking;
  return *picking;
}

// One pop-out: its window, and the part of its page it follows
// (PopOutFeed).
class PopOut final : public PopOutFeed::Client,
                     public Owner,
                     public content::WebContentsObserver,
                     public views::WidgetObserver,
                     public gfx::AnimationDelegate {
 public:
  PopOut(content::WebContents& page,
         views::Widget& browser_widget,
         const PopOutTarget& target)
      : content::WebContentsObserver(&page), target_(target) {
    delegate_.SetCanResize(true);
    delegate_.SetCanMaximize(false);
    delegate_.SetCanMinimize(false);
    delegate_.SetTitle(Title());
    // The window's client view holds the pop-out's view: a window keeps its
    // non-client view (the frame its shape and least size are read through),
    // so the view goes in the client, never in place of the frame.
    view_ = delegate_.SetContentsView(std::make_unique<PopOutView>(*this));

    views::Widget::InitParams params(
        views::Widget::InitParams::CLIENT_OWNS_WIDGET,
        views::Widget::InitParams::TYPE_WINDOW);
    params.delegate = &delegate_;
    params.bounds = gfx::Rect(kNarrowest, kLowest);
    // A small borderless window over every app and Space, a full-screen
    // one's too, as Picture-in-Picture is.
    params.remove_standard_frame = true;
    params.z_order = ui::ZOrderLevel::kFloatingWindow;
    params.visible_on_all_workspaces = true;
    params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
    params.shadow_type = views::Widget::InitParams::ShadowType::kDrop;
    params.rounded_corners = gfx::RoundedCornersF(frame_metrics::PopoverRadius());
    params.glass_pane = true;
    params.animation_enabled = false;
    params.name = "AuxElementPopOut";
    widget_ = std::make_unique<PopOutWidget>(browser_widget);
    widget_->Init(std::move(params));
    widget_->SetCanAppearInExistingFullscreenSpaces(true);
    view_->SetName(Title());
    widget_observation_.Observe(widget_.get());

    lift_.SetSlideDuration(kLift);
    lift_.SetTweenType(gfx::Tween::EASE_OUT_3);
    closing_.SetSlideDuration(kClose);
    closing_.SetTweenType(gfx::Tween::EASE_IN);
    clock_.emplace(*widget_->GetRootView(), std::initializer_list<raw_ref<gfx::Animation>>{raw_ref<gfx::Animation>(lift_), raw_ref<gfx::Animation>(closing_)});

    // A tab dragged to another window takes the pop-out's colours there.
    if (tabs::TabInterface* tab =
            tabs::TabInterface::MaybeGetFromContents(&page)) {
      inserted_ = tab->RegisterDidInsert(
          base::BindRepeating(&PopOut::TabMoved, base::Unretained(this)));
    }

    feed_ = PopOutFeed::For(page).GetWeakPtr();
    feed_->Add(*this, target_);
  }

  ~PopOut() override {
    widget_observation_.Reset();
    if (feed_) feed_->Remove(*this);
    view_ = nullptr;
    widget_.reset();
  }

  base::WeakPtr<PopOut> GetWeakPtr() { return weak_factory_.GetWeakPtr(); }
  views::Widget* widget() { return widget_.get(); }
  // On screen, where a new pop-out stacks above it.
  bool placed() const { return shown_ && !closing_started_; }
  bool troubled() const {
    return state_ == State::kGone || state_ == State::kStopped;
  }

  // Follows `target` in place of the part that left.
  void Retarget(const PopOutTarget& target) {
    target_ = target;
    part_.reset();
    state_ = State::kFinding;
    if (feed_) feed_->Add(*this, target_);
  }

  // PopOutFeed::Client:
  void OnPopOutPicture(const SkBitmap& frame,
                       const gfx::Rect& shown,
                       const gfx::Rect& whole) override {
    view_->SetOutOfView(shown.IsEmpty());
    if (!shown.IsEmpty()) view_->Draw(frame, shown, whole);
    if (!shown_) Show();
  }

  void OnPopOutSized(const gfx::SizeF& size) override {
    if (size.IsEmpty()) return;
    const bool reshaped =
        !part_ || std::abs(part_->AspectRatio() - size.AspectRatio()) >
                      0.01f * part_->AspectRatio();
    part_ = size;
    if (shown_ && reshaped) Reshape();
  }

  void OnPopOutState(State state) override {
    state_ = state;
    switch (state) {
      case State::kFinding:
        return;
      case State::kLive:
        view_->SetTrouble(std::nullopt, false);
        return;
      case State::kGone:
        view_->SetTrouble(IDS_AUX_POPOUT_GONE,
                          /*pick=*/web_contents() && CanPopOutAux(*web_contents()));
        view_->SetOutOfView(false);
        if (!shown_) Show();
        return;
      case State::kStopped:
        view_->SetTrouble(IDS_AUX_POPOUT_STOPPED, /*pick=*/false);
        view_->SetOutOfView(false);
        if (!shown_) Show();
        return;
      case State::kLeft:
        Close();
        return;
    }
  }

  int PopOutDrawnWidth() const override {
    return std::lround(view_->width() * ScaleOf(*widget_));
  }

  // Owner:
  void BackToTab() override {
    content::WebContents* page = web_contents();
    if (!page) return;
    if (content::WebContentsDelegate* delegate = page->GetDelegate())
      delegate->ActivateContents(page);
  }

  void PickAgain() override {
    content::WebContents* page = web_contents();
    if (!page) return;
    BackToTab();
    PickingAgain() = GetWeakPtr();
    if (!StartAuxPopOut(*page)) PickingAgain().reset();
  }

  // Leaves the page at once (no picture, state or title reaches it again);
  // the window fades if it was shown, else closes.
  void Close() override {
    if (closing_started_) return;
    closing_started_ = true;
    Leave();
    lift_.Stop();
    if (!shown_ || !Moves()) {
      widget_->Close();
      return;
    }
    closing_.Reset(1);
    closing_.Hide();
  }

  void Resized() override {
    if (lifting_ || lift_.is_animating()) {
      resized_during_lift_ = true;
      return;
    }
    resized_during_lift_ = false;
    if (feed_) feed_->Resized(*this);
  }

 private:
  std::u16string Title() const {
    content::WebContents* page = web_contents();
    return l10n_util::GetStringFUTF16(
        IDS_AUX_POPOUT_TITLE, page ? page->GetTitle() : std::u16string());
  }

  // Nothing from the page reaches the pop-out from now on.
  void Leave() {
    if (feed_) feed_->Remove(*this);
    feed_.reset();
    Observe(nullptr);
    inserted_ = {};
    if (PickingAgain().get() == this) PickingAgain().reset();
  }

  // The tab went into a window's strip (a drag to another window).
  void TabMoved(tabs::TabInterface* tab) {
    BrowserView* view =
        BrowserView::GetBrowserViewForBrowser(tab->GetBrowserWindowInterface());
    widget_->Follow(view ? view->GetWidget() : nullptr);
  }

  // The window's shape at the part's size: the part's own, as the page last
  // showed it or as it was picked, made no longer or taller than the limits.
  gfx::SizeF Shape() const {
    gfx::SizeF shape =
        part_ && !part_->IsEmpty() ? *part_ : target_.box.size();
    if (shape.IsEmpty()) shape = gfx::SizeF(kSmallestSide, kSmallestSide);
    const float ratio = shape.AspectRatio();
    if (ratio > kWidest) shape.set_height(shape.width() / kWidest);
    if (ratio < kTallest) shape.set_width(shape.height() * kTallest);
    return shape;
  }

  // A new pop-out's size, in the part's shape: the part's own, grown until
  // its shorter side is a fair size, and no more than a share of the screen.
  gfx::Size FirstSize(const gfx::Rect& work) const {
    const gfx::SizeF part = Shape();
    float scale = std::max(1.f, kSmallestSide / std::min(part.width(),
                                                         part.height()));
    scale = std::min({scale, work.width() * kMostOfWidth / part.width(),
                      work.height() * kMostOfHeight / part.height()});
    gfx::Size size = gfx::ToRoundedSize(gfx::ScaleSize(part, scale));
    size.SetToMax(gfx::Size(kNarrowest, kLowest));
    return size;
  }

  // In the screen's trailing bottom corner, above the pop-outs already there.
  gfx::Rect Placement(const gfx::Size& size, const gfx::Rect& work) const {
    const int x = base::i18n::IsRTL()
                      ? work.x() + kScreenEdge
                      : work.right() - kScreenEdge - size.width();
    gfx::Rect place(gfx::Point(x, work.bottom() - kScreenEdge - size.height()),
                    size);
    for (bool moved = true; moved && place.y() >= work.y();) {
      moved = false;
      for (const auto& other : PopOuts()) {
        if (other.get() == this || !other->placed()) continue;
        gfx::Rect taken = other->widget()->GetWindowBoundsInScreen();
        taken.Outset(kStackGap / 2);
        if (!taken.Intersects(place)) continue;
        place.set_y(taken.y() - kStackGap / 2 - place.height());
        moved = true;
      }
    }
    place.set_y(std::max(place.y(), work.y() + kScreenEdge));
    return place;
  }

  // Shows the window, lifting it from the part on the page into its corner.
  void Show() {
    shown_ = true;
    content::WebContents* page = web_contents();
    const gfx::Rect container = page ? page->GetContainerBounds() : gfx::Rect();
    std::optional<gfx::RectF> in_view =
        feed_ ? feed_->InView(*this) : std::nullopt;
    gfx::Rect from;
    if (in_view) {
      in_view->Offset(container.OffsetFromOrigin());
      from = gfx::IntersectRects(gfx::ToEnclosingRect(*in_view), container);
    }
    const display::Display display =
        display::Screen::Get()->GetDisplayMatching(from.IsEmpty() ? container
                                                                  : from);
    const gfx::Rect work = display.work_area();
    to_ = Placement(FirstSize(work), work);
    if (from.IsEmpty() || !Moves()) {
      widget_->SetBounds(to_);
      widget_->ShowInactive();
      return;
    }
    lifting_ = true;
    from_ = from;
    widget_->SetBounds(from_);
    widget_->SetOpacity(0);
    widget_->ShowInactive();
    lift_.Reset(0);
    lift_.Show();
  }

  // The part changed shape: the window takes the new one, as wide as it was
  // where it can be, its edge nearest the screen's bottom kept in place.
  void Reshape() {
    const gfx::Rect bounds = widget_->GetWindowBoundsInScreen();
    const gfx::Rect work =
        display::Screen::Get()->GetDisplayMatching(bounds).work_area();
    const gfx::SizeF part = Shape();
    gfx::SizeF size(bounds.width(), bounds.width() / part.AspectRatio());
    const float most = work.height() * kMostOfHeight;
    if (size.height() > most) size = gfx::SizeF(most * part.AspectRatio(), most);
    gfx::Size fitted = gfx::ToRoundedSize(size);
    fitted.SetToMax(gfx::Size(kNarrowest, kLowest));
    gfx::Rect next(bounds.origin(), fitted);
    if (bounds.CenterPoint().y() > work.CenterPoint().y())
      next.set_y(bounds.bottom() - fitted.height());
    if (bounds.CenterPoint().x() > work.CenterPoint().x())
      next.set_x(bounds.right() - fitted.width());
    next.AdjustToFit(work);
    if (lift_.is_animating()) {
      to_ = gfx::Rect(to_.origin(), fitted);
      to_.AdjustToFit(work);
      return;
    }
    widget_->SetBounds(next);
  }

  // content::WebContentsObserver:
  void TitleWasSet(content::NavigationEntry*) override {
    delegate_.SetTitle(Title());
    view_->SetName(Title());
  }
  void WebContentsDestroyed() override { Close(); }

  // views::WidgetObserver: the window is closing, by Close or by the system
  // (its own Close menu item, say): it leaves the page at once, so nothing
  // shows or reshapes a window on its way out.
  void OnWidgetClosing(views::Widget*) override {
    closing_started_ = true;
    Leave();
  }
  // Its native window is going (closed, or torn down with no Close at all).
  // From here nothing touches it: the page, the theme and the animations let
  // go of it first.
  void OnWidgetDestroying(views::Widget*) override {
    closing_started_ = true;
    destroyed_ = true;
    lifting_ = false;
    resized_during_lift_ = false;
    Leave();
    lift_.Stop();
    closing_.Stop();
    widget_->Stop();
    view_ = nullptr;
  }
  // ...and once it is gone, so is the pop-out, on a fresh task.
  void OnWidgetDestroyed(views::Widget*) override {
    widget_observation_.Reset();
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](base::WeakPtr<PopOut> pop_out) {
                         if (!pop_out) return;
                         std::erase_if(PopOuts(), [&](const auto& open) {
                           return open.get() == pop_out.get();
                         });
                       },
                       GetWeakPtr()));
  }

  // gfx::AnimationDelegate: the lift into the corner, and the fade as it
  // closes.
  void AnimationProgressed(const gfx::Animation* animation) override {
    if (destroyed_) return;
    if (animation == &closing_) {
      widget_->SetOpacity(static_cast<float>(closing_.GetCurrentValue()));
      return;
    }
    const double value = lift_.GetCurrentValue();
    widget_->SetBounds(gfx::Tween::RectValueBetween(value, from_, to_));
    widget_->SetOpacity(static_cast<float>(std::min(1.0, value * 2)));
  }
  void AnimationEnded(const gfx::Animation* animation) override {
    if (destroyed_) return;
    if (animation == &lift_) lifting_ = false;
    AnimationProgressed(animation);
    if (animation == &closing_) {
      widget_->Close();
      return;
    }
    if (animation == &lift_ && std::exchange(resized_during_lift_, false) &&
        feed_) {
      feed_->Resized(*this);
    }
  }
  void AnimationCanceled(const gfx::Animation* animation) override {
    if (!destroyed_ && animation == &lift_) {
      lifting_ = false;
      widget_->SetBounds(to_);
      widget_->SetOpacity(1);
      if (std::exchange(resized_during_lift_, false) && feed_) {
        feed_->Resized(*this);
      }
    }
  }

  views::WidgetDelegate delegate_;
  PopOutTarget target_;
  State state_ = State::kFinding;
  std::optional<gfx::SizeF> part_;
  base::WeakPtr<PopOutFeed> feed_;
  bool shown_ = false;
  bool closing_started_ = false;
  // The window's native side is going or gone.
  bool destroyed_ = false;
  bool lifting_ = false;
  bool resized_during_lift_ = false;
  gfx::Rect from_;
  gfx::Rect to_;
  gfx::SlideAnimation lift_{this};
  gfx::SlideAnimation closing_{this};
  std::optional<aux::DisplayClock> clock_;
  std::unique_ptr<PopOutWidget> widget_;
  raw_ptr<PopOutView> view_ = nullptr;
  base::CallbackListSubscription inserted_;
  base::ScopedObservation<views::Widget, views::WidgetObserver>
      widget_observation_{this};
  base::WeakPtrFactory<PopOut> weak_factory_{this};
};

}  // namespace

bool CanPopOutAux(content::WebContents& page) {
  if (page.IsCrashed() || !page.GetRenderWidgetHostView()) return false;
  BrowserView* view = BrowserViewOf(page);
  if (!view || !view->GetWidget()) return false;
  // Screenshots turned off by policy are off here too, and so is Pop Out
  // switched off in Settings › Experiments.
  Profile* profile = Profile::FromBrowserContext(page.GetBrowserContext());
  return !profile->GetPrefs()->GetBoolean(policy::policy_prefs::kDisableScreenshots) &&
         experiments::IsOn(profile, experiments::Experiment::kPopOutSmartCopy);
}

void PopOutAux(content::WebContents& page, const PopOutTarget& target) {
  if (target.box.IsEmpty() || !CanPopOutAux(page)) return;
  if (PopOut* picking = PickingAgain().get();
      picking && picking->web_contents() == &page && picking->troubled()) {
    PickingAgain().reset();
    picking->Retarget(target);
    return;
  }
  PopOuts().push_back(std::make_unique<PopOut>(
      page, *BrowserViewOf(page)->GetWidget(), target));
}

const gfx::VectorIcon& PopOutIcon() {
  return kPopOutIcon;
}

}  // namespace aux
