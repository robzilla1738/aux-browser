// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_extension_added_bubble.h"
#include "chrome/browser/ui/views/frame/aux_display_clock.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/notreached.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/chrome_pages.h"
#include "chrome/browser/ui/extensions/extension_post_install_dialog_model.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_frame_presentation_state.h"
#include "chrome/browser/ui/views/frame/aux_media_player.h"
#include "chrome/browser/ui/views/frame/aux_mouse_down_monitor.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_header.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/views/toolbar/toolbar_view.h"
#include "chrome/grit/branded_strings.h"
#include "chrome/grit/generated_resources.h"
#include "components/vector_icons/vector_icons.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/ui_util.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/accelerators/accelerator_manager.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/color/color_id.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/style/typography.h"
#include "ui/views/view.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

// The browser window's one confirmation, by this name on its widget.
constexpr char kBubbleKey[] = "AuxExtensionAddedBubble";

constexpr int kIcon = 28;
constexpr int kInset = 12;
constexpr int kIconGap = 10;
// Hung from the address field or in the page's corner. Above the sidebar's
// foot it is as wide as the foot, within these; a sidebar too narrow to hold
// it readably doesn't get it.
constexpr int kWidth = 300;
constexpr int kNarrowest = 220;
constexpr int kWidest = 340;
// The gap every popup keeps from what it opens from, and from the page's edge
// when it has only the page.
constexpr int kAnchorGap = 4;
constexpr int kPageEdge = 8;
// Long enough to read a name and reach Manage; then, while the pointer or
// focus is on it, it looks again this often.
constexpr base::TimeDelta kStay = base::Seconds(6);
constexpr base::TimeDelta kLinger = base::Seconds(2);
constexpr base::TimeDelta kFade = base::Milliseconds(150);

// What the confirmation hangs from.
enum class Hang { kSidebarFoot, kAddressField, kPage };

// The band at the docked sidebar's foot, on screen: from the top of what sits
// there (the media card when it shows, else the footer) down, inset as the
// sidebar's rows are. None while the sidebar is hidden, slid out over the page
// or narrower than `narrowest`.
std::optional<gfx::Rect> SidebarFoot(BrowserView& view, int narrowest) {
  VerticalTabStripRegionView* region = view.vertical_tab_strip_region_view();
  if (!region || !region->IsDrawn() ||
      region->GetAuxFramePresentationInputs().sidebar_collapsed) {
    return std::nullopt;
  }
  views::View* foot = region->aux_profile_header();
  if (!foot || !foot->IsDrawn()) return std::nullopt;
  while (foot->parent() && foot->parent() != region) foot = foot->parent();
  if (foot->parent() != region) return std::nullopt;
  int top = foot->y();
  for (views::View* child : region->children()) {
    if (auto* player = views::AsViewClass<AuxMediaPlayer>(child);
        player && player->GetVisible()) {
      top = std::min(top, player->y());
    }
  }
  const int left = std::max(foot->x(), frame_metrics::Gutter());
  const int right = std::min(foot->bounds().right(),
                             region->width() - frame_metrics::Gutter());
  if (right - left < narrowest) return std::nullopt;
  gfx::Rect band(left, top, right - left, std::max(0, region->height() - top));
  views::View::ConvertRectToScreen(region, &band);
  return band;
}

// Where the confirmation's corner meets what it hangs from, on screen; none
// when the window isn't showing that.
std::optional<gfx::Rect> AnchorFor(BrowserView& view, Hang hang, int width) {
  switch (hang) {
    case Hang::kSidebarFoot: {
      std::optional<gfx::Rect> band = SidebarFoot(view, width);
      if (band) band->Inset(gfx::Insets::TLBR(-kAnchorGap, 0, 0, 0));
      return band;
    }
    case Hang::kAddressField: {
      // The field's site button lists the extensions; in the sidebar the same
      // button opens over the page, which this must not.
      if (view.IsAuxSidebarNavigationHosted() || !view.toolbar() ||
          !view.GetLocationBarView()) {
        return std::nullopt;
      }
      views::View* button = view.toolbar()->GetAuxExtensionAnchor();
      if (!button || !button->IsDrawn()) return std::nullopt;
      gfx::Rect bounds = button->GetBoundsInScreen();
      if (bounds.IsEmpty()) return std::nullopt;
      bounds.Inset(gfx::Insets::TLBR(0, 0, -kAnchorGap, 0));
      return bounds;
    }
    case Hang::kPage: {
      // Just inside the page's top trailing corner: away from the middle of
      // the page and from the edge a hidden sidebar slides out of.
      gfx::Rect page = view.contents_container()->GetBoundsInScreen();
      page.Inset(kPageEdge);
      return gfx::Rect(base::i18n::IsRTL() ? page.x() : page.right(), page.y(),
                       0, 0);
    }
  }
  NOTREACHED();
}

// Manage, as a button of the pane, like the sidebar toast's Undo: a row's
// quiet fill at rest, a step stronger under the pointer.
class PaneButton final : public views::LabelButton {
  METADATA_HEADER(PaneButton, views::LabelButton)

 public:
  PaneButton(PressedCallback pressed, const std::u16string& text)
      : views::LabelButton(std::move(pressed), text) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 10)));
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetLabelStyle(views::style::STYLE_BODY_4_MEDIUM);
    SetMinSize(gfx::Size(0, frame_metrics::RowHeight() - 2 * kPopupInset));
    // Reached from the keyboard once focus is brought to the confirmation.
    SetFocusBehavior(FocusBehavior::ALWAYS);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  PopupRowRadius());
  }

 private:
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    SetEnabledTextColors(GetPopupSurface(*this).text);
  }
  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(GetState() == STATE_NORMAL ? surface.row
                                              : surface.row_pressed);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), PopupRowRadius(),
                          flags);
  }
};
BEGIN_METADATA(PaneButton)
END_METADATA

// The icon beside the sentence, the shortcut under it as a menu writes one,
// and Manage at the end.
class Contents final : public views::View {
  METADATA_HEADER(Contents, views::View)

 public:
  Contents(const ExtensionPostInstallDialogModel& model,
           const std::u16string& title,
           int width,
           views::Button::PressedCallback manage) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets(kInset)));
    auto* row = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), kIconGap));
    row->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kStart);

    const gfx::ImageSkia icon = model.MakeIconOfSize(gfx::Size(kIcon, kIcon));
    has_icon_ = !icon.isNull();
    icon_ = AddChildView(std::make_unique<views::ImageView>());
    icon_->SetImageSize(gfx::Size(kIcon, kIcon));
    icon_->SetPreferredSize(gfx::Size(kIcon, kIcon));
    if (has_icon_) icon_->SetImage(ui::ImageModel::FromImageSkia(icon));

    auto* text = AddChildView(std::make_unique<views::View>());
    row->SetFlexForView(text, 1);
    auto* column = text->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical, gfx::Insets(), 2));
    column->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kStretch);

    title_ = text->AddChildView(std::make_unique<views::Label>(
        title, views::style::CONTEXT_LABEL, views::style::STYLE_PRIMARY));
    title_->SetMultiLine(true);
    title_->SetMaxLines(3);
    title_->SetAllowCharacterBreak(true);
    title_->SetMaximumWidth(width - 2 * kInset - kIcon - kIconGap);
    Quiet(title_);

    if (!model.shortcut_text().empty()) {
      // One quiet line, as a menu row: what the shortcut does, then the keys.
      auto* hint = text->AddChildView(std::make_unique<views::View>());
      auto* hint_row = hint->SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 8));
      auto* what = hint->AddChildView(std::make_unique<views::Label>(
          l10n_util::GetStringUTF16(IDS_EXTENSION_COMMANDS_GENERIC_ACTIVATE),
          views::style::CONTEXT_LABEL, views::style::STYLE_SECONDARY));
      what->SetElideBehavior(gfx::ELIDE_TAIL);
      hint_row->SetFlexForView(what, 1);
      auto* keys = hint->AddChildView(std::make_unique<views::Label>(
          model.shortcut_text(), views::style::CONTEXT_LABEL,
          views::style::STYLE_SECONDARY));
      for (views::Label* label : {what, keys}) {
        Quiet(label);
        secondary_.push_back(label);
      }
    }

    auto* actions = text->AddChildView(std::make_unique<views::View>());
    actions->SetBorder(views::CreateEmptyBorder(gfx::Insets::TLBR(6, 0, 0, 0)));
    actions
        ->SetLayoutManager(std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kHorizontal))
        ->set_main_axis_alignment(views::BoxLayout::MainAxisAlignment::kEnd);
    manage_ = actions->AddChildView(std::make_unique<PaneButton>(
        std::move(manage), l10n_util::GetStringUTF16(IDS_MANAGE)));
  }

  views::View* manage() { return manage_; }

 private:
  // The pane's ink, set as the theme arrives, not a label's own guess at it.
  static void Quiet(views::Label* label) {
    label->SetHorizontalAlignment(gfx::ALIGN_TO_HEAD);
    label->SetAutoColorReadabilityEnabled(false);
  }

  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    const PopupSurface surface = GetPopupSurface(*this);
    title_->SetEnabledColor(surface.text);
    for (views::Label* label : secondary_) {
      label->SetEnabledColor(surface.secondary);
    }
    // An extension that ships no icon gets the extensions glyph, in the
    // pane's quiet ink.
    if (!has_icon_) {
      icon_->SetImage(ui::ImageModel::FromVectorIcon(
          vector_icons::kChromeExtensionIcon, surface.secondary, kIcon));
    }
  }

  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> title_ = nullptr;
  std::vector<raw_ptr<views::Label>> secondary_;
  raw_ptr<views::View> manage_ = nullptr;
  bool has_icon_ = false;
};
BEGIN_METADATA(Contents)
END_METADATA

class ExtensionAddedBubble final : public views::BubbleDialogDelegate,
                                   public gfx::AnimationDelegate,
                                   public ui::AcceleratorTarget {
 public:
  ExtensionAddedBubble(BrowserView& view,
                       Hang hang,
                       int width,
                       std::unique_ptr<ExtensionPostInstallDialogModel> model)
      : views::BubbleDialogDelegate(nullptr,
                                    hang == Hang::kSidebarFoot
                                        ? views::BubbleBorder::BOTTOM_LEFT
                                        : views::BubbleBorder::TOP_RIGHT),
        browser_view_(view.GetAsWeakPtr()),
        browser_widget_(view.GetWidget()->GetWeakPtr()),
        hang_(hang),
        width_(width),
        extension_id_(model->extension_id()) {
    std::u16string name = extensions::ui_util::GetFixupExtensionNameForUIDisplay(
        model->extension_name());
    base::i18n::AdjustStringForLocaleDirection(&name);
    const std::u16string title =
        l10n_util::GetStringFUTF16(IDS_EXTENSION_INSTALLED_HEADING, name);

    // The same pane as Aux's menus: the menu shade over the blurred material
    // every bubble's window has, with the popover's corner.
    SetBackgroundColor(ui::kColorMenuBackground);
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets());
    set_fixed_width(width);
    set_corner_radius(frame_metrics::PopoverRadius());
    // It shows without focus and outlives the window's focus changes.
    set_close_on_deactivate(false);
    // The page is the anchor view: its bounds change with every change to the
    // chrome around it, which is when this looks again at where it hangs
    // (GetAnchorRect). Tab from the page doesn't lead in here, though.
    set_focus_traversable_from_anchor_view(false);
    SetAnchorView(view.contents_container());
    // Read out as it appears, politely, without moving VoiceOver to it.
    SetAccessibleWindowRole(ax::mojom::Role::kAlert);
    SetAccessibleTitle(title);

    auto contents = std::make_unique<Contents>(
        *model, title, width,
        base::BindRepeating(&ExtensionAddedBubble::Manage,
                            base::Unretained(this)));
    // Where focus lands when the keyboard asks for the confirmation.
    SetInitiallyFocusedView(contents->manage());
    contents_ = SetContentsView(std::move(contents));

    fade_.SetSlideDuration(kFade);
    clock_.emplace(*contents_, std::initializer_list<raw_ref<gfx::Animation>>{raw_ref<gfx::Animation>(fade_)});
    RegisterWindowClosingCallback(base::BindOnce(
        &ExtensionAddedBubble::Detach, base::Unretained(this)));
  }

  ~ExtensionAddedBubble() override = default;

  void Show() {
    views::Widget* widget = GetWidget();
    browser_widget_->SetNativeWindowProperty(kBubbleKey, this);
    browser_widget_->GetFocusManager()->RegisterAccelerator(
        Escape(), ui::AcceleratorManager::kNormalPriority, this);
    // Every press the app gets that isn't on the confirmation puts it away,
    // and still does what it was for.
    outside_press_ = std::make_unique<MouseDownMonitor>(base::BindRepeating(
        [](ExtensionAddedBubble* bubble, gfx::NativeWindow window,
           const gfx::Point&) {
          views::Widget* own = bubble->GetWidget();
          if (own && window != own->GetNativeWindow()) bubble->Dismiss();
        },
        base::Unretained(this)));

    // A short fade of the window where it stands, as Aux's toast; under
    // Reduce Motion it is simply there, then gone.
    widget->SetVisibilityChangedAnimationsEnabled(false);
    fades_ = gfx::Animation::ShouldRenderRichAnimation();
    if (fades_) widget->SetOpacity(0.f);
    widget->ShowInactive();
    if (fades_) {
      fade_.SetTweenType(gfx::Tween::EASE_OUT);
      fade_.Show();
    }
    stay_.Start(FROM_HERE, kStay, this, &ExtensionAddedBubble::StayEnded);
  }

  // Fades out and closes. Closing by any other road (Escape with focus on
  // it, the window going) skips the fade.
  void Dismiss() {
    views::Widget* widget = GetWidget();
    if (leaving_ || !widget || widget->IsClosed()) return;
    leaving_ = true;
    Detach();
    if (!fades_ || !widget->IsVisible()) {
      widget->Close();
      return;
    }
    fade_.SetTweenType(gfx::Tween::EASE_IN);
    fade_.Hide();
  }

  void CloseNow() {
    if (views::Widget* widget = GetWidget()) widget->CloseNow();
  }

  // views::BubbleDialogDelegate:
  gfx::Rect GetAnchorRect() const override {
    BrowserView* view = browser_view_.get();
    if (auto rect = view ? AnchorFor(*view, hang_, width_) : std::nullopt) {
      anchor_ = *rect;
    }
    return anchor_;
  }
  void OnAnchorBoundsChanged() override {
    // The chrome it hung from went (the sidebar collapsed or narrowed, the
    // toolbar left for full screen): it goes too, rather than float over the
    // page where that was.
    BrowserView* view = browser_view_.get();
    if (!view || !AnchorFor(*view, hang_, width_)) {
      Dismiss();
      return;
    }
    views::BubbleDialogDelegate::OnAnchorBoundsChanged();
  }

  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override {
    if (views::Widget* widget = GetWidget()) {
      widget->SetOpacity(static_cast<float>(animation->GetCurrentValue()));
    }
  }
  void AnimationEnded(const gfx::Animation* animation) override {
    AnimationProgressed(animation);
    views::Widget* widget = GetWidget();
    if (leaving_ && widget && !widget->IsClosed()) widget->Close();
  }
  void AnimationCanceled(const gfx::Animation* animation) override {
    AnimationEnded(animation);
  }

  // ui::AcceleratorTarget: Escape in the browser window, wherever focus is.
  bool AcceleratorPressed(const ui::Accelerator&) override {
    Dismiss();
    return true;
  }
  bool CanHandleAccelerators() const override { return !leaving_; }

 private:
  static ui::Accelerator Escape() {
    return ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE);
  }

  // The stay is up. A pointer on it or focus in it holds it a while longer.
  void StayEnded() {
    views::Widget* widget = GetWidget();
    if (widget && !leaving_ &&
        (widget->IsActive() || contents_->IsMouseHovered())) {
      stay_.Start(FROM_HERE, kLinger, this, &ExtensionAddedBubble::StayEnded);
      return;
    }
    Dismiss();
  }

  // Lets go of the browser window: its Escape, its presses, its name for
  // this. Runs as this starts to leave and again as its window closes.
  void Detach() {
    stay_.Stop();
    outside_press_.reset();
    views::Widget* browser = browser_widget_.get();
    if (!browser) return;
    if (auto* focus = browser->GetFocusManager()) {
      focus->UnregisterAccelerators(this);
    }
    if (browser->GetNativeWindowProperty(kBubbleKey) == this) {
      browser->SetNativeWindowProperty(kBubbleKey, nullptr);
    }
  }

  // The extension's own page in Extensions, in a tab of this window.
  void Manage() {
    BrowserView* view = browser_view_.get();
    const std::string id = extension_id_;
    // Closing is posted; `this` outlives the call.
    GetWidget()->Close();
    if (view) chrome::ShowExtensions(view->browser(), id);
  }

  const base::WeakPtr<BrowserView> browser_view_;
  const base::WeakPtr<views::Widget> browser_widget_;
  const Hang hang_;
  const int width_;
  const std::string extension_id_;
  raw_ptr<Contents> contents_ = nullptr;
  // Where it last hung, kept for the moments what it hung from is gone.
  mutable gfx::Rect anchor_;
  bool leaving_ = false;
  // Decided as it shows, so it leaves the way it came.
  bool fades_ = false;
  base::OneShotTimer stay_;
  gfx::SlideAnimation fade_{this};
  std::optional<aux::DisplayClock> clock_;
  std::unique_ptr<MouseDownMonitor> outside_press_;
};

ExtensionAddedBubble* BubbleOf(views::Widget* browser_widget) {
  return browser_widget
             ? static_cast<ExtensionAddedBubble*>(
                   browser_widget->GetNativeWindowProperty(kBubbleKey))
             : nullptr;
}

}  // namespace

void ShowExtensionAddedBubble(
    content::WebContents* web_contents,
    std::unique_ptr<ExtensionPostInstallDialogModel> model) {
  BrowserView* view = web_contents
      ? BrowserView::GetBrowserViewForNativeWindow(
            web_contents->GetTopLevelNativeWindow())
      : nullptr;
  if (!view || !view->GetWidget() || !view->contents_container()) return;
  // One at a time: a second install replaces the first's confirmation.
  if (ExtensionAddedBubble* showing = BubbleOf(view->GetWidget())) {
    showing->CloseNow();
  }

  Hang hang = Hang::kPage;
  int width = kWidth;
  if (std::optional<gfx::Rect> foot = SidebarFoot(*view, kNarrowest)) {
    hang = Hang::kSidebarFoot;
    width = std::min(foot->width(), kWidest);
  } else if (AnchorFor(*view, Hang::kAddressField, kWidth)) {
    hang = Hang::kAddressField;
  }
  auto bubble = std::make_unique<ExtensionAddedBubble>(*view, hang, width,
                                                       std::move(model));
  ExtensionAddedBubble* shown = bubble.get();
  CreateAuxBubble(std::move(bubble));
  shown->Show();
}

views::DialogDelegate* GetExtensionAddedBubble(views::Widget* browser_widget) {
  return BubbleOf(browser_widget);
}

}  // namespace aux
