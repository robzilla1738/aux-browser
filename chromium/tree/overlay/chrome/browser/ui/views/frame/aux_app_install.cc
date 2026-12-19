// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_install.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/break_iterator.h"
#include "base/i18n/rtl.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/metrics/user_metrics.h"
#include "base/scoped_observation.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "cc/paint/paint_flags.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/bubble_anchor_util_views.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/select_file_policy/chrome_select_file_policy.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_app_name.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_sheet_button.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/toolbar/toolbar_view.h"
#include "chrome/browser/ui/web_applications/app_browser_controller.h"
#include "chrome/browser/ui/web_applications/web_app_dialog_utils.h"
#include "chrome/browser/ui/web_applications/web_app_launch_utils.h"
#include "chrome/browser/ui/web_applications/web_app_ui_manager_impl.h"
#include "chrome/browser/web_applications/icons/icon_masker.h"
#include "chrome/browser/web_applications/mojom/user_display_mode.mojom.h"
#include "chrome/browser/web_applications/model/dialog_image_info.h"
#include "chrome/browser/web_applications/os_integration/mac/web_app_shortcut_creator.h"
#include "chrome/browser/web_applications/proto/web_app_install_state.pb.h"
#include "chrome/browser/web_applications/web_app_command_manager.h"
#include "chrome/browser/web_applications/web_app_command_scheduler.h"
#include "chrome/browser/web_applications/web_app_filter.h"
#include "chrome/browser/web_applications/web_app_icon_generator.h"
#include "chrome/browser/web_applications/web_app_icon_manager.h"
#include "chrome/browser/web_applications/web_app_install_manager.h"
#include "chrome/browser/web_applications/web_app_install_manager_observer.h"
#include "chrome/browser/web_applications/web_app_install_info.h"
#include "chrome/browser/web_applications/web_app_install_params.h"
#include "chrome/browser/web_applications/web_app_provider.h"
#include "chrome/browser/web_applications/web_app_registrar.h"
#include "chrome/browser/web_applications/web_app_screenshot_fetcher.h"
#include "chrome/browser/web_applications/web_app_tab_helper.h"
#include "chrome/browser/web_applications/web_app_ui_manager.h"
#include "chrome/browser/web_applications/web_app_utils.h"
#include "chrome/grit/generated_resources.h"
#include "components/favicon/content/content_favicon_driver.h"
#include "components/strings/grit/components_strings.h"
#include "components/vector_icons/vector_icons.h"
#include "components/webapps/browser/banners/app_banner_manager.h"
#include "components/webapps/browser/banners/install_banner_config.h"
#include "components/webapps/browser/install_result_code.h"
#include "components/webapps/browser/installable/installable_metrics.h"
#include "components/webapps/browser/installable/ml_install_operation_tracker.h"
#include "components/webapps/browser/installable/ml_installability_promoter.h"
#include "components/webapps/browser/uninstall_result_code.h"
#include "components/webapps/browser/web_app_url_config.h"
#include "components/webapps/common/web_app_id.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/visibility.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "services/data_decoder/public/cpp/decode_image.h"
#include "skia/ext/image_operations.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkCanvas.h"
#include "third_party/skia/include/core/SkColor.h"
#include "third_party/skia/include/core/SkPaint.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "third_party/skia/include/core/SkSamplingOptions.h"
#include "third_party/skia/include/effects/SkGradient.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/accelerators/menu_label_accelerator_util.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/compositor/compositor.h"
#include "ui/compositor/compositor_animation_observer.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/image/image.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/image/image_skia_operations.h"
#include "ui/gfx/paint_throbber.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/text_elider.h"
#include "ui/gfx/text_utils.h"
#include "ui/shell_dialogs/select_file_dialog.h"
#include "ui/shell_dialogs/selected_file_info.h"
#include "ui/strings/grit/ui_strings.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/checkbox.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/controls/textfield/textfield_controller.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_observer.h"
#include "ui/views/view_tracker.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

constexpr int kWidth = 288;
constexpr int kInset = 20;
// The app's icon, as large as the Dock shows it at rest.
constexpr int kIcon = 72;
constexpr int kFieldHeight = 40;
// Long enough for any real name; the Dock and menus truncate the rest.
constexpr size_t kMaxNameLength = 64;
constexpr size_t kMaxMenuNameLength = 32;
// An app icon's corner radius, as a share of its side: macOS's rounded square.
constexpr float kIconRadius = 0.225f;
// A new icon fades over the old one; the check pops in; the sheet holds it
// that long before the page moves into its window.
constexpr base::TimeDelta kIconFade = base::Milliseconds(200);
constexpr base::TimeDelta kCheckIn = base::Milliseconds(260);
constexpr base::TimeDelta kDoneHold = base::Milliseconds(520);
constexpr base::TimeDelta kSpinFallback = base::Milliseconds(30);

gfx::FontList Font(int size, gfx::Font::Weight weight) {
  const gfx::FontList font;
  return font.Derive(size - font.GetFontSize(), gfx::Font::NORMAL, weight);
}
int Radius() {
  return std::min(frame_metrics::ControlRadius(), kFieldHeight / 2);
}
// Reduce Motion: the icon cross-fades and the check shows, nothing scales.
bool Moves() {
  return gfx::Animation::ShouldRenderRichAnimation() &&
         !gfx::Animation::PrefersReducedMotion();
}
// The address field's ink, as the Space sheet's; fills are it at low alpha.
SkColor Ink(const views::View& view) {
  if (const auto* provider = view.GetColorProvider())
    return SkColorSetA(provider->GetColor(kColorOmniboxText), 0xff);
  return GetPopupSurface(view).text;
}
std::unique_ptr<views::Label> MakeLabel(std::u16string text, int size,
                                        gfx::Font::Weight weight) {
  auto label = std::make_unique<views::Label>(std::move(text));
  label->SetAutoColorReadabilityEnabled(false);
  label->SetSubpixelRenderingEnabled(false);
  label->SetFontList(Font(size, weight));
  label->SetHorizontalAlignment(gfx::ALIGN_CENTER);
  return label;
}

// `name` as long as an app's name may be, cut between graphemes so no
// character or emoji is split.
std::u16string CapName(std::u16string_view name) {
  if (name.size() <= kMaxNameLength) return std::u16string(name);
  size_t end = 0;
  base::i18n::BreakIterator graphemes(name, base::i18n::BreakIterator::BREAK_CHARACTER);
  if (graphemes.Init()) {
    while (graphemes.Advance() && graphemes.pos() <= kMaxNameLength) end = graphemes.pos();
  } else {
    end = gfx::FindValidBoundaryBefore(name, kMaxNameLength);
  }
  return std::u16string(name.substr(0, end));
}

std::u16string MenuName(std::u16string_view name) {
  return ui::EscapeMenuLabelAmpersands(
      gfx::TruncateString(std::u16string(name), kMaxMenuNameLength,
                          gfx::CHARACTER_BREAK));
}
// A menu label as the Mac menu bar and Aux's own menus show it: no mnemonic,
// and a true ellipsis.
std::u16string Clean(std::u16string label) {
  label = gfx::RemoveAccelerator(label);
  base::ReplaceSubstringsAfterOffset(&label, 0, u"...", u"…");
  return label;
}

std::u16string HostOf(const GURL& url) {
  std::string_view host = url.host();
  if (host.starts_with("www.")) host.remove_prefix(4);
  return base::UTF8ToUTF16(host);
}

// The app that already opens `url` (or the page in `contents`) in a window of
// its own, installed on this Mac.
std::optional<webapps::AppId> StandaloneAppFor(Profile* profile, const GURL& url,
                                               content::WebContents* contents) {
  auto* provider = web_app::WebAppProvider::GetForLocalAppsUnchecked(profile);
  if (!provider) return std::nullopt;
  const web_app::WebAppRegistrar& registrar = provider->registrar_unsafe();
  std::optional<webapps::AppId> app_id;
  if (const auto* helper =
          contents ? web_app::WebAppTabHelper::FromWebContents(contents) : nullptr) {
    app_id = helper->app_id();
  } else {
    app_id = registrar.FindBestAppWithUrlInScope(
        url, web_app::WebAppFilter::OpensInDedicatedWindow());
  }
  if (!app_id ||
      registrar.GetInstallState(*app_id) !=
          web_app::proto::INSTALLED_WITH_OS_INTEGRATION ||
      registrar.GetAppUserDisplayMode(*app_id) ==
          web_app::mojom::UserDisplayMode::kBrowser) {
    return std::nullopt;
  }
  return app_id;
}

content::WebContents* ActiveContents(BrowserWindowInterface& browser) {
  auto* tabs = browser.GetTabStripModel();
  return tabs ? tabs->GetActiveWebContents() : nullptr;
}

// ---- The icon: the app's own, as the Dock will show it. Pressed, it picks
// another; it spins while installing and shows a check once installed.

class AppIconButton final : public views::Button,
                            private ui::CompositorAnimationObserver {
  METADATA_HEADER(AppIconButton, views::Button)

 public:
  // Pressed, it picks another picture.
  explicit AppIconButton(PressedCallback pressed)
      : Button(std::move(pressed)), editable_(true) {
    SetAnimateOnStateChange(false);
    const std::u16string name = l10n_util::GetStringUTF16(IDS_AUX_CHOOSE_ICON);
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), kIcon * kIconRadius);
  }
  // Only the icon of the app named `name`: it can't be pressed.
  explicit AppIconButton(const std::u16string& name) : editable_(false) {
    SetAnimateOnStateChange(false);
    SetFocusBehavior(FocusBehavior::NEVER);
    SetCanProcessEventsWithinSubtree(false);
    GetViewAccessibility().SetRole(ax::mojom::Role::kImage);
    GetViewAccessibility().SetName(name);
  }

  // The page's favicon on a quiet plate, until the app's icon arrives.
  void SetPlaceholder(gfx::ImageSkia favicon) {
    // Reuse the resized representations across spinner and fade paints.
    favicon_ = favicon.isNull()
                   ? gfx::ImageSkia()
                   : gfx::ImageSkiaOperations::CreateResizedImage(
                         favicon, skia::ImageOperations::RESIZE_BEST,
                         gfx::Size(kFaviconPlate, kFaviconPlate));
    SchedulePaint();
  }
  // The app's icon, faded in over what showed before.
  void SetIcon(const gfx::ImageSkia& icon) {
    previous_ = icon_;
    previous_favicon_ = icon_.isNull();
    icon_ = icon;
    fade_.SetDuration(kIconFade);
    fade_.Start();
  }
  void SetBusy(bool busy) {
    if (busy_ == busy) return;
    busy_ = busy;
    if (busy_) {
      spin_start_ = base::TimeTicks::Now();
    }
    UpdateSpinFrames();
    SchedulePaint();
  }
  void SetDone() {
    SetBusy(false);
    done_ = true;
    check_.SetDuration(kCheckIn);
    check_.Start();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    // Room round the icon for the spinner's ring and the badge.
    return gfx::Size(kIcon + 16, kIcon + 16);
  }

 private:
  void AddedToWidget() override {
    views::Button::AddedToWidget();
    UpdateSpinFrames();
  }

  void RemovedFromWidget() override {
    StopSpinFrames();
    views::Button::RemovedFromWidget();
  }

  void NativeViewHierarchyChanged() override {
    views::Button::NativeViewHierarchyChanged();
    UpdateSpinFrames();
  }

  void VisibilityChanged(views::View* starting_from, bool visible) override {
    views::Button::VisibilityChanged(starting_from, visible);
    if (visible) {
      UpdateSpinFrames();
    } else {
      StopSpinFrames();
    }
  }

  void UpdateSpinFrames() {
    auto* widget = GetWidget();
    if (!busy_ || !widget || !widget->IsVisible() || !IsDrawn()) {
      StopSpinFrames();
      return;
    }
    auto* compositor = widget->GetCompositor();
    if (compositor && spin_compositor_.IsObservingSource(compositor)) return;
    spin_compositor_.Reset();
    if (compositor) {
      spin_fallback_.Stop();
      // Install and uninstall can legitimately take as long as they need.
      set_check_active_duration(false);
      spin_compositor_.Observe(compositor);
    } else if (!spin_fallback_.IsRunning()) {
      spin_fallback_.Start(FROM_HERE, kSpinFallback, this,
                           &AppIconButton::SpinWithoutCompositor);
    }
  }

  void StopSpinFrames() {
    spin_fallback_.Stop();
    spin_compositor_.Reset();
  }

  void SpinWithoutCompositor() {
    UpdateSpinFrames();
    if (spin_fallback_.IsRunning()) SchedulePaint();
  }

  void OnAnimationStep(base::TimeTicks) override { SchedulePaint(); }

  void OnCompositingShuttingDown(ui::Compositor*) override {
    StopSpinFrames();
  }

  // views::AnimationDelegateViews, which the button is: its own hover
  // animation runs through these too.
  void AnimationProgressed(const gfx::Animation* animation) override {
    views::Button::AnimationProgressed(animation);
    SchedulePaint();
  }
  void AnimationEnded(const gfx::Animation* animation) override {
    views::Button::AnimationEnded(animation);
    if (animation == &fade_) previous_ = gfx::ImageSkia();
    SchedulePaint();
  }

  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    SchedulePaint();
  }
  gfx::Rect IconBounds() const {
    gfx::Rect bounds = GetLocalBounds();
    bounds.ClampToCenteredSize(gfx::Size(kIcon, kIcon));
    return bounds;
  }
  void PaintPlate(gfx::Canvas* canvas, uint8_t alpha) {
    // The favicon at a size it reads at, on the pane's quiet fill: what a
    // page without an icon of its own will look like until it gets one.
    const SkColor ink = Ink(*this);
    const gfx::Rect bounds = IconBounds();
    cc::PaintFlags plate;
    plate.setAntiAlias(true);
    plate.setColor(SkColorSetA(ink, alpha * 0x14 / 0xff));
    canvas->DrawRoundRect(gfx::RectF(bounds), kIcon * kIconRadius, plate);
    if (favicon_.isNull()) return;
    canvas->DrawImageInt(
        favicon_, bounds.x() + (kIcon - kFaviconPlate) / 2,
        bounds.y() + (kIcon - kFaviconPlate) / 2, alpha);
  }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const gfx::Rect bounds = IconBounds();
    const double t = fade_.is_animating()
        ? gfx::Tween::CalculateValue(gfx::Tween::EASE_OUT, fade_.GetCurrentValue())
        : 1.0;
    const auto alpha = [](double value) { return static_cast<uint8_t>(value * 0xff); };
    // What showed before, fading out under the new icon.
    if (fade_.is_animating()) {
      if (previous_favicon_) PaintPlate(canvas, alpha(1 - t));
      else if (!previous_.isNull())
        canvas->DrawImageInt(previous_, bounds.x(), bounds.y(), alpha(1 - t));
    }
    if (icon_.isNull()) {
      PaintPlate(canvas, 0xff);
    } else {
      // A small settle as it arrives: from 96% to full size.
      gfx::ScopedCanvas scoped(canvas);
      const float scale = Moves() ? 0.96f + 0.04f * static_cast<float>(t) : 1.f;
      const gfx::PointF center = gfx::RectF(bounds).CenterPoint();
      canvas->sk_canvas()->translate(center.x(), center.y());
      canvas->sk_canvas()->scale(scale, scale);
      canvas->DrawImageInt(icon_, -kIcon / 2, -kIcon / 2, alpha(t));
    }
    const SkColor ink = Ink(*this);
    if (busy_) {
      gfx::Rect ring = bounds;
      ring.Inset(-6);
      gfx::PaintThrobberSpinning(canvas, ring, SkColorSetA(ink, 0xb3),
                                 base::TimeTicks::Now() - spin_start_, 2.f);
    }
    // A badge on the icon's corner: a pencil while it can be changed, a check
    // once the app is installed.
    const bool hot = editable_ && GetEnabled() &&
                     (GetState() == STATE_HOVERED || GetState() == STATE_PRESSED || HasFocus());
    if (!done_ && !hot) return;
    double badge = 1;
    if (done_ && check_.is_animating() && Moves())
      badge = gfx::Tween::CalculateValue(gfx::Tween::EASE_OUT_2, check_.GetCurrentValue());
    constexpr float kBadge = 24;
    const gfx::PointF center(
        base::i18n::IsRTL() ? bounds.x() + 4 : bounds.right() - 4,
        bounds.bottom() - 4);
    const float radius = kBadge / 2 * static_cast<float>(badge);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    // A ring of the pane's own shade lifts the badge off any icon.
    flags.setColor(GetPopupSurface(*this).fill | SkColorSetARGB(0xff, 0, 0, 0));
    canvas->DrawCircle(center, radius + 2, flags);
    flags.setColor(ink);
    canvas->DrawCircle(center, radius, flags);
    if (badge < 0.5) return;
    constexpr int kGlyph = 14;
    const gfx::ImageSkia glyph = gfx::CreateVectorIcon(
        done_ ? kCheckIcon : vector_icons::kEditIcon, kGlyph,
        color_utils::GetColorWithMaxContrast(ink));
    canvas->DrawImageInt(glyph, static_cast<int>(center.x()) - kGlyph / 2,
                         static_cast<int>(center.y()) - kGlyph / 2,
                         alpha(std::min(1.0, (badge - 0.5) * 2)));
  }

  static constexpr int kFaviconPlate = 32;
  const bool editable_;
  gfx::ImageSkia favicon_;
  gfx::ImageSkia icon_;
  gfx::ImageSkia previous_;
  bool previous_favicon_ = false;
  bool busy_ = false;
  bool done_ = false;
  gfx::LinearAnimation fade_{this};
  gfx::LinearAnimation check_{this};
  base::RepeatingTimer spin_fallback_;
  base::ScopedObservation<ui::Compositor, ui::CompositorAnimationObserver>
      spin_compositor_{this};
  base::TimeTicks spin_start_;
};
BEGIN_METADATA(AppIconButton)
END_METADATA

// ---- The app's icon as the Dock shows it, at the sheets' size.

// The smallest at least twice the icon's size, for a sharp Retina icon; else
// the largest there is.
template <typename SizeToBitmap>
SkBitmap Sharpest(const SizeToBitmap& bitmaps) {
  SkBitmap best;
  for (const auto& [size, bitmap] : bitmaps) {
    if (best.isNull() || (best.width() < 2 * kIcon ? size > best.width()
                                                   : size >= 2 * kIcon && size < best.width())) {
      best = bitmap;
    }
  }
  return best;
}
// macOS 26 and later shape every app icon themselves (Aux writes the icon
// unmasked for them): one that fills its square is cut to the rounded square,
// and one with see-through corners sits on a light plate of that shape.
SkBitmap SystemShaped(const SkBitmap& icon) {
  const int size = std::max(icon.width(), icon.height());
  if (size == 0) return icon;
  const auto opaque = [&icon](int x, int y) {
    return SkColorGetA(icon.getColor(x, y)) > 0xf0;
  };
  const int right = icon.width() - 1, bottom = icon.height() - 1;
  const bool fills =
      opaque(0, 0) && opaque(right, 0) && opaque(0, bottom) && opaque(right, bottom);
  SkBitmap shaped;
  shaped.allocN32Pixels(size, size);
  shaped.eraseColor(SK_ColorTRANSPARENT);
  SkCanvas canvas(shaped);
  const SkRect bounds = SkRect::MakeIWH(size, size);
  const SkScalar radius = size * kIconRadius;
  canvas.clipRRect(SkRRect::MakeRectXY(bounds, radius, radius), true);
  if (!fills) {
    const SkPoint ends[] = {{0, 0}, {0, static_cast<SkScalar>(size)}};
    const SkColor4f plate[] = {SkColor4f::FromColor(SkColorSetRGB(0xf5, 0xf5, 0xf4)),
                               SkColor4f::FromColor(SkColorSetRGB(0xd4, 0xd4, 0xd3))};
    SkPaint paint;
    paint.setShader(SkShaders::LinearGradient(ends, {{plate, {}, SkTileMode::kClamp}, {}}));
    canvas.drawRect(bounds, paint);
  }
  canvas.drawImageRect(icon.asImage(), bounds, SkSamplingOptions(SkCubicResampler::Mitchell()));
  return shaped;
}
gfx::ImageSkia Fit(const SkBitmap& bitmap) {
  return gfx::ImageSkiaOperations::CreateResizedImage(
      gfx::ImageSkia::CreateFrom1xBitmap(bitmap), skia::ImageOperations::RESIZE_BEST,
      gfx::Size(kIcon, kIcon));
}
// `bitmap` shaped as the Dock shows it, for `shown`; a maskable icon is
// masked as macOS masks it.
void ShapeAsDockIcon(const SkBitmap& bitmap, bool maskable,
                     base::OnceCallback<void(const gfx::ImageSkia&)> shown) {
  if (web_app::ShouldUseSystemAppIconMasking()) {
    std::move(shown).Run(Fit(SystemShaped(bitmap)));
    return;
  }
  if (!maskable) {
    std::move(shown).Run(Fit(bitmap));
    return;
  }
  web_app::MaskIconOnOs(bitmap, base::BindOnce(
                                    [](base::OnceCallback<void(const gfx::ImageSkia&)> shown,
                                       SkBitmap masked) { std::move(shown).Run(Fit(masked)); },
                                    std::move(shown)));
}

// Just inside the top edge of `page`, in its middle: where a sheet hangs when
// nothing on screen asked for it.
gfx::Rect TopOfPage(const views::View& page) {
  const gfx::Rect bounds = page.GetBoundsInScreen();
  return gfx::Rect(bounds.CenterPoint().x(), bounds.y() + 8, 0, 0);
}

// What a retry keeps from the sheet before it.
struct Draft {
  std::u16string name;
  web_app::OrderedSizeToBitmap icon;
};

// ---- The sheet's face: the icon, the name, where it comes from, and Install.

class SheetView final : public views::View,
                        public views::TextfieldController,
                        public views::ViewObserver {
  METADATA_HEADER(SheetView, views::View)

 public:
  struct Callbacks {
    base::RepeatingClosure install;
    base::RepeatingClosure cancel;
    base::RepeatingClosure choose_icon;
    base::RepeatingClosure name_edited;
  };
  SheetView(const std::u16string& name, const std::u16string& origin, Callbacks callbacks)
      : callbacks_(std::move(callbacks)) {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);

    auto* icon_row = AddChildView(std::make_unique<views::View>());
    icon_row->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal))
        ->set_main_axis_alignment(views::BoxLayout::MainAxisAlignment::kCenter);
    icon_ = icon_row->AddChildView(std::make_unique<AppIconButton>(callbacks_.choose_icon));
    icon_row->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 10, 0));

    field_ = AddChildView(std::make_unique<views::View>());
    field_->SetPreferredSize(gfx::Size(0, kFieldHeight));
    field_->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 10)))
        ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    name_ = field_->AddChildView(std::make_unique<views::Textfield>());
    name_->SetController(this);
    // An empty border also drops the default focus ring; the fill shows focus.
    name_->SetBorder(views::CreateEmptyBorder(gfx::Insets()));
    name_->SetBackgroundEnabled(false);
    name_->SetBackgroundColor(SK_ColorTRANSPARENT);
    name_->SetTextColorId(kColorOmniboxText);
    name_->SetPlaceholderTextColorId(kColorOmniboxTextDimmed);
    name_->SetFontList(Font(15, gfx::Font::Weight::SEMIBOLD));
    name_->SetHorizontalAlignment(gfx::ALIGN_CENTER);
    name_->SetText(CapName(name));
    name_->GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_DIY_APP_AX_BUBBLE_NAME_LABEL));
    static_cast<views::BoxLayout*>(field_->GetLayoutManager())->SetFlexForView(name_, 1);
    name_focus_.Observe(name_.get());

    origin_ = AddChildView(MakeLabel(origin, 12, gfx::Font::Weight::NORMAL));
    origin_->SetDirectionalityMode(gfx::DIRECTIONALITY_AS_URL);
    origin_->SetElideBehavior(gfx::ELIDE_HEAD);
    origin_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(8, 0, 0, 0));
    detail_ = AddChildView(MakeLabel(
        l10n_util::GetStringUTF16(IDS_AUX_APP_INSTALL_DETAIL), 12,
        gfx::Font::Weight::NORMAL));
    detail_->SetMultiLine(true);
    detail_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(10, 4, 16, 4));

    install_ = AddChildView(std::make_unique<SheetButton>(
        callbacks_.install, l10n_util::GetStringUTF16(IDS_INSTALL),
        /*primary=*/true));
    cancel_ = AddChildView(std::make_unique<SheetButton>(
        callbacks_.cancel, l10n_util::GetStringUTF16(IDS_APP_CANCEL), /*primary=*/false));
    cancel_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(6, 0, 0, 0));
    UpdateInstallEnabled();
  }

  AppIconButton& icon() { return *icon_; }
  views::Textfield& name_field() { return *name_; }
  std::u16string Name() const {
    return std::u16string(base::TrimWhitespace(name_->GetText(), base::TRIM_ALL));
  }
  void SetName(std::u16string_view name) {
    name_->SetText(CapName(name));
    if (name_->HasFocus()) name_->SelectAll(false);
    UpdateInstallEnabled();
  }

  void ShowInstalling() {
    error_ = false;
    installing_ = true;
    name_->SetReadOnly(true);
    icon_->SetEnabled(false);
    icon_->SetBusy(true);
    // Install keeps its word and width; the ring round the icon shows the
    // work, and a screen reader hears it.
    install_->SetEnabled(false);
    install_->GetViewAccessibility().AnnouncePolitely(
        l10n_util::GetStringUTF16(IDS_INSTALL_PWA_DIALOG_INSTALLING));
    // An install can't be called back; Cancel rests in place, so the sheet
    // keeps its size.
    cancel_->SetEnabled(false);
    detail_->SetText(l10n_util::GetStringUTF16(IDS_AUX_APP_INSTALL_DETAIL));
    UpdateColors();
  }
  void ShowDone() { icon_->SetDone(); }
  void ShowFailed() {
    installing_ = false;
    error_ = true;
    name_->SetReadOnly(false);
    icon_->SetEnabled(true);
    icon_->SetBusy(false);
    cancel_->SetEnabled(true);
    detail_->SetText(l10n_util::GetStringUTF16(IDS_AUX_APP_INSTALL_FAILED));
    detail_->GetViewAccessibility().AnnounceText(detail_->GetText());
    UpdateInstallEnabled();
    UpdateColors();
  }

  // views::View:
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    UpdateColors();
  }

 private:
  void UpdateInstallEnabled() {
    if (!installing_) install_->SetEnabled(!Name().empty());
  }
  void UpdateColors() {
    if (!GetWidget()) return;
    const SkColor ink = Ink(*this);
    origin_->SetEnabledColor(SkColorSetA(ink, 0x8c));
    // The failure reads in the ink; the rest of the copy is quieter.
    detail_->SetEnabledColor(SkColorSetA(ink, error_ ? 0xff : 0xb3));
    // The address field's fills: soft at rest, brighter focused; read-only
    // while installing, it settles back.
    field_->SetBackground(views::CreateRoundedRectBackground(
        SkColorSetA(ink, name_->HasFocus() && !installing_ ? 0x29 : 0x14),
        static_cast<float>(Radius())));
  }

  // views::TextfieldController:
  void ContentsChanged(views::Textfield*, const std::u16string& text) override {
    // Setting the text here doesn't call back: only typing does.
    if (text.size() > kMaxNameLength) name_->SetText(CapName(text));
    callbacks_.name_edited.Run();
    UpdateInstallEnabled();
  }
  bool HandleKeyEvent(views::Textfield* sender, const ui::KeyEvent& event) override {
    if (event.type() != ui::EventType::kKeyPressed || sender->IsIMEComposing() ||
        event.key_code() != ui::VKEY_RETURN) {
      return false;
    }
    if (install_->GetEnabled()) callbacks_.install.Run();
    return true;
  }

  // views::ViewObserver:
  void OnViewFocused(views::View*) override { UpdateColors(); }
  void OnViewBlurred(views::View*) override { UpdateColors(); }

  Callbacks callbacks_;
  raw_ptr<AppIconButton> icon_ = nullptr;
  raw_ptr<views::View> field_ = nullptr;
  raw_ptr<views::Textfield> name_ = nullptr;
  raw_ptr<views::Label> origin_ = nullptr;
  raw_ptr<views::Label> detail_ = nullptr;
  raw_ptr<SheetButton> install_ = nullptr;
  raw_ptr<SheetButton> cancel_ = nullptr;
  bool installing_ = false;
  bool error_ = false;
  base::ScopedObservation<views::View, views::ViewObserver> name_focus_{this};
};
BEGIN_METADATA(SheetView)
END_METADATA

// ---- The sheet: Chromium's install command, with Aux's face on its dialog.

class InstallSheet final : public views::BubbleDialogDelegate,
                           public content::WebContentsObserver,
                           public ui::SelectFileDialog::Listener {
 public:
  // `top_of_page`: `anchor` is the page, and the sheet hangs from the middle
  // of its top edge.
  static void Show(content::WebContents& contents, views::View* anchor,
                   views::BubbleBorder::Arrow arrow, bool top_of_page, Draft draft);

  InstallSheet(content::WebContents& contents, views::View* anchor,
               views::BubbleBorder::Arrow arrow, bool top_of_page,
               std::unique_ptr<webapps::MlInstallOperationTracker> tracker, Draft draft)
      : views::BubbleDialogDelegate(anchor, arrow),
        content::WebContentsObserver(&contents),
        top_of_page_(top_of_page),
        tracker_(std::move(tracker)),
        url_(contents.GetLastCommittedURL()),
        custom_icon_(std::move(draft.icon)),
        name_edited_(!draft.name.empty()) {
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets::TLBR(kInset - 4, kInset, kInset - 4, kInset));
    set_fixed_width(kWidth);
    // A plain bubble: its widget is the popup surface (aux_popup_surface.h),
    // with the popover's corner in the current style.
    set_corner_radius(frame_metrics::PopoverRadius());
    SetCancelCallbackWithClose(
        base::BindRepeating(&InstallSheet::OnCancel, base::Unretained(this)));

    std::u16string name = draft.name;
    if (name.empty()) name = SuggestAppName(contents.GetTitle(), url_.host());
    SetAccessibleTitle(name);
    auto view = std::make_unique<SheetView>(
        name, HostOf(url_),
        SheetView::Callbacks{
            base::BindRepeating(&InstallSheet::Install, base::Unretained(this)),
            base::BindRepeating(&InstallSheet::CancelDialog, base::Unretained(this)),
            base::BindRepeating(&InstallSheet::ChooseIcon, base::Unretained(this)),
            base::BindRepeating(&InstallSheet::NameEdited, base::Unretained(this))});
    view_ = view.get();
    if (auto* driver = favicon::ContentFaviconDriver::FromWebContents(&contents))
      view_->icon().SetPlaceholder(driver->GetFavicon().AsImageSkia());
    if (!custom_icon_.empty()) ShowIcon(custom_icon_.rbegin()->second, /*maskable=*/true);
    SetInitiallyFocusedView(&view_->name_field());
    SetContentsView(std::move(view));
  }

  ~InstallSheet() override {
    if (dialog_) dialog_->ListenerDestroyed();
    Respond(webapps::MlInstallUserResponse::kIgnored);
    if (acceptance_) {
      std::move(acceptance_).Run(/*user_accepted=*/false, nullptr, base::DoNothing());
    }
  }

  base::WeakPtr<InstallSheet> AsWeakPtr() { return weak_.GetWeakPtr(); }

  // From the install command: what the page is as an app.
  void OnInfo(std::unique_ptr<web_app::WebAppInstallInfo> info,
              web_app::WebAppInstallationAcceptanceCallback acceptance) {
    info->user_display_mode = web_app::mojom::UserDisplayMode::kStandalone;
    if (!name_edited_) {
      // A page that isn't an app of its own is named for its site, not for
      // whatever its title says now.
      std::u16string name = info->is_diy_app
          ? SuggestAppName(info->title.value(), url_.host())
          : info->title.value();
      if (!name.empty()) {
        view_->SetName(name);
        suggested_name_ = view_->Name();
        name_edited_ = false;
        SetAccessibleTitle(name);
      }
    }
    if (custom_icon_.empty()) {
      web_app::DialogImageInfo image = info->GetIconBitmapsForSecureSurfaces();
      if (const SkBitmap best = Sharpest(image.bitmaps); !best.isNull())
        ShowIcon(best, image.is_maskable);
    }
    info_ = std::move(info);
    acceptance_ = std::move(acceptance);
    if (install_queued_) Install();
  }

  // From the install command, once it is done: installed, failed or aborted.
  void OnInstalled(webapps::InstallResultCode code) {
    if (webapps::IsSuccess(code)) return;
    if (install_queued_) {
      // Install was pressed, but the page couldn't be read as an app.
      install_queued_ = false;
      Failed();
      return;
    }
    if (!responded_) {
      // The command gave up before the user decided (the page went away or
      // navigated): there is nothing left to install.
      GetWidget()->Close();
      return;
    }
    if (state_ == State::kInstalling) Failed();
  }

  // From the install command, after Install: the app is installed, and the
  // tab can move into its window.
  void OnResult(bool success, base::OnceClosure reparent) {
    if (!success) {
      Failed();
      return;
    }
    state_ = State::kDone;
    reparent_ = std::move(reparent);
    view_->ShowDone();
    done_.Start(FROM_HERE, kDoneHold,
                base::BindOnce(&InstallSheet::Finish, base::Unretained(this)));
  }

 private:
  enum class State { kEditing, kInstalling, kDone, kFailed };

  // views::BubbleDialogDelegate:
  gfx::Rect GetAnchorRect() const override {
    if (!top_of_page_ || !GetAnchorView())
      return views::BubbleDialogDelegate::GetAnchorRect();
    return TopOfPage(*GetAnchorView());
  }

  void Respond(webapps::MlInstallUserResponse response) {
    if (std::exchange(responded_, true) || !tracker_) return;
    tracker_->ReportResult(response);
  }

  void NameEdited() { name_edited_ = true; }

  void ShowIcon(const SkBitmap& bitmap, bool maskable) {
    ShapeAsDockIcon(bitmap, maskable,
                    base::BindOnce(
                        [](base::WeakPtr<InstallSheet> sheet, const gfx::ImageSkia& icon) {
                          if (sheet) sheet->view_->icon().SetIcon(icon);
                        },
                        weak_.GetWeakPtr()));
  }

  void Install() {
    if (state_ == State::kDone) return;
    if (state_ == State::kFailed) {
      Retry();
      return;
    }
    // Pressed twice, or still waiting for the page from a press before.
    if (state_ == State::kInstalling && !(install_queued_ && acceptance_)) return;
    const std::u16string name = view_->Name();
    if (name.empty()) return;
    if (!acceptance_) {
      // The command is still reading the page: install as soon as it has.
      install_queued_ = true;
      StartInstalling();
      return;
    }
    install_queued_ = false;
    if (state_ != State::kInstalling) StartInstalling();
    // A name or icon the person changed from the one the sheet offered is
    // theirs: the app's manifest updates keep it (WebApp::user_chosen_name()).
    // A site's own name, even one cut to fit, stays the site's.
    info_->user_chosen_name = name_edited_ && name != suggested_name_;
    info_->user_chosen_icon = !custom_icon_.empty();
    if (info_->user_chosen_name) {
      // The site's translations of its own name don't name this app.
      for (auto& [locale, translation] : info_->translations) {
        translation.name.reset();
        translation.short_name.reset();
      }
    }
    info_->title = name;
    if (!custom_icon_.empty()) {
      // The chosen picture fills the icon's whole shape, as macOS masks it.
      for (web_app::IconBitmaps* icons : {&info_->icon_bitmaps, &info_->trusted_icon_bitmaps}) {
        icons->any = custom_icon_;
        icons->maskable = custom_icon_;
        icons->monochrome.clear();
      }
      info_->is_generated_icon = false;
    }
    base::RecordAction(base::UserMetricsAction("InstallWebAppFromMenu"));
    Respond(webapps::MlInstallUserResponse::kAccepted);
    std::move(acceptance_)
        .Run(/*user_accepted=*/true, std::move(info_),
             base::BindOnce(
                 [](base::WeakPtr<InstallSheet> sheet, bool success,
                    base::OnceClosure reparent) {
                   if (sheet) {
                     sheet->OnResult(success, std::move(reparent));
                   } else if (success && reparent) {
                     // The sheet went with its window; the app is installed
                     // all the same, so the page still moves into it.
                     std::move(reparent).Run();
                   }
                 },
                 weak_.GetWeakPtr()));
  }
  void StartInstalling() {
    state_ = State::kInstalling;
    // Installing outlives a click elsewhere; only the result closes it.
    set_close_on_deactivate(false);
    view_->ShowInstalling();
  }
  void Failed() {
    state_ = State::kFailed;
    set_close_on_deactivate(true);
    view_->ShowFailed();
  }
  // A fresh install of the same page, keeping the name and icon chosen here.
  void Retry() {
    content::WebContents* contents = web_contents();
    views::View* anchor = GetAnchorView();
    if (!contents || !anchor) return;
    // This sheet's install is over: free the page for the next one, which
    // fades in as this one fades out.
    tracker_.reset();
    Draft draft{name_edited_ ? view_->Name() : std::u16string(), custom_icon_};
    GetWidget()->Close();
    Show(*contents, anchor, arrow(), top_of_page_, std::move(draft));
  }
  void Finish() {
    GetWidget()->Close();
    if (reparent_) std::move(reparent_).Run();
  }
  bool OnCancel() {
    if (state_ == State::kInstalling || state_ == State::kDone) return false;
    Respond(webapps::MlInstallUserResponse::kCancelled);
    return true;
  }

  // ---- A picture of one's own for the icon.

  void ChooseIcon() {
    auto* contents = web_contents();
    if (!contents || dialog_) return;
    // The picker takes focus from the sheet; it stays open behind it.
    set_close_on_deactivate(false);
    dialog_ = ui::SelectFileDialog::Create(
        this, std::make_unique<ChromeSelectFilePolicy>(contents));
    ui::SelectFileDialog::FileTypeInfo types(
        std::vector<ui::SelectFileDialog::FileTypeInfo::FileExtensionList>{
            {FILE_PATH_LITERAL("png"), FILE_PATH_LITERAL("jpg"),
             FILE_PATH_LITERAL("jpeg"), FILE_PATH_LITERAL("gif"),
             FILE_PATH_LITERAL("webp"), FILE_PATH_LITERAL("heic"),
             FILE_PATH_LITERAL("icns"), FILE_PATH_LITERAL("tiff")}});
    dialog_->SelectFile(ui::SelectFileDialog::SELECT_OPEN_FILE,
                        l10n_util::GetStringUTF16(IDS_AUX_CHOOSE_ICON), base::FilePath(),
                        &types, 1, base::FilePath::StringType(),
                        contents->GetTopLevelNativeWindow());
  }
  // ui::SelectFileDialog::Listener:
  void FileSelected(const ui::SelectedFileInfo& file, int) override {
    PickerClosed();
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(
            [](base::FilePath path) {
              return base::ReadFileToBytes(path).value_or(std::vector<uint8_t>());
            },
            file.path()),
        base::BindOnce(
            [](base::WeakPtr<InstallSheet> sheet, std::vector<uint8_t> bytes) {
              if (!sheet || bytes.empty()) return;
              data_decoder::DecodeImageIsolated(
                  bytes, data_decoder::mojom::ImageCodec::kDefault,
                  /*shrink_to_fit=*/true, 64 * 1024 * 1024, gfx::Size(),
                  base::BindOnce(&InstallSheet::SetCustomIcon, sheet));
            },
            weak_.GetWeakPtr()));
  }
  void FileSelectionCanceled() override { PickerClosed(); }
  void PickerClosed() {
    if (dialog_) dialog_->ListenerDestroyed();
    dialog_ = nullptr;
    if (state_ == State::kEditing || state_ == State::kFailed) set_close_on_deactivate(true);
    if (GetWidget()) GetWidget()->Activate();
  }
  void SetCustomIcon(const SkBitmap& bitmap) {
    if (bitmap.drawsNothing() || state_ == State::kInstalling || state_ == State::kDone)
      return;
    // The middle square of the picture, at every size the app needs.
    const int side = std::min(bitmap.width(), bitmap.height());
    SkBitmap square;
    if (!bitmap.extractSubset(&square,
                              SkIRect::MakeXYWH((bitmap.width() - side) / 2,
                                                (bitmap.height() - side) / 2, side, side))) {
      return;
    }
    bool generated = false;
    custom_icon_ = web_app::ResizeIconsAndGenerateMissing(
        {square}, web_app::SizesToGenerate(), view_->Name(), &generated);
    if (custom_icon_.empty()) return;
    ShowIcon(custom_icon_.rbegin()->second, /*maskable=*/true);
  }

  // content::WebContentsObserver:
  void OnVisibilityChanged(content::Visibility visibility) override {
    // Another tab came forward: this sheet was for the page that left.
    if (visibility == content::Visibility::HIDDEN && state_ != State::kInstalling &&
        state_ != State::kDone && !dialog_ && GetWidget()) {
      GetWidget()->Close();
    }
  }

  const bool top_of_page_;
  std::unique_ptr<webapps::MlInstallOperationTracker> tracker_;
  const GURL url_;
  raw_ptr<SheetView> view_ = nullptr;
  std::unique_ptr<web_app::WebAppInstallInfo> info_;
  web_app::WebAppInstallationAcceptanceCallback acceptance_;
  base::OnceClosure reparent_;
  web_app::OrderedSizeToBitmap custom_icon_;
  scoped_refptr<ui::SelectFileDialog> dialog_;
  base::OneShotTimer done_;
  State state_ = State::kEditing;
  bool name_edited_ = false;
  // The name the sheet put in the field from the page, as shown.
  std::u16string suggested_name_;
  bool install_queued_ = false;
  bool responded_ = false;
  base::WeakPtrFactory<InstallSheet> weak_{this};
};

void InstallSheet::Show(content::WebContents& contents, views::View* anchor,
                        views::BubbleBorder::Arrow arrow, bool top_of_page,
                        Draft draft) {
  auto* provider = web_app::WebAppProvider::GetForWebContents(&contents);
  auto* promoter = webapps::MLInstallabilityPromoter::FromWebContents(&contents);
  // One install at a time per page, as Chromium's own flow allows.
  if (!provider || !promoter || promoter->HasCurrentInstall() ||
      provider->command_manager().IsInstallingForWebContents(&contents) ||
      !webapps::AppBannerManager::FromWebContents(&contents)) {
    return;
  }
  const webapps::WebappInstallSource source =
      webapps::InstallableMetrics::GetInstallSource(&contents,
                                                    webapps::InstallTrigger::MENU);
  auto sheet = std::make_unique<InstallSheet>(
      contents, anchor, arrow, top_of_page,
      promoter->RegisterCurrentInstallForWebContents(source), std::move(draft));
  base::WeakPtr<InstallSheet> weak = sheet->AsWeakPtr();
  views::Widget* widget = CreateAuxBubble(std::move(sheet));
  AnimateAsPopover(*widget);
  widget->Show();

  provider->scheduler().FetchManifestAndInstall(
      source, contents.GetWeakPtr(),
      base::BindOnce(
          [](base::WeakPtr<InstallSheet> sheet,
             base::WeakPtr<web_app::WebAppScreenshotFetcher>, content::WebContents*,
             std::unique_ptr<web_app::WebAppInstallInfo> info,
             web_app::WebAppInstallationAcceptanceCallback acceptance) {
            if (!sheet) {
              std::move(acceptance).Run(/*user_accepted=*/false, nullptr, base::DoNothing());
              return;
            }
            sheet->OnInfo(std::move(info), std::move(acceptance));
          },
          weak),
      base::BindOnce(
          [](base::WeakPtr<InstallSheet> sheet, const webapps::AppId&,
             webapps::InstallResultCode code) {
            if (sheet) sheet->OnInstalled(code);
          },
          weak),
      web_app::FallbackBehavior::kUseFallbackInfoWhenNotInstallable);
}

// Where the sheet hangs when nothing was given: the address field's site
// button when it shows, as the site panel does; else the top of the page.
views::View* DefaultAnchor(BrowserWindowInterface& browser,
                           views::BubbleBorder::Arrow& arrow, bool& top_of_page) {
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  if (!view) return nullptr;
  if (views::View* button = view->toolbar() ? view->toolbar()->GetAuxExtensionAnchor() : nullptr;
      button && button->IsDrawn()) {
    arrow = views::BubbleBorder::TOP_LEFT;
    return button;
  }
  arrow = views::BubbleBorder::TOP_CENTER;
  top_of_page = true;
  return view->contents_container();
}

// Waits until the tab's page can be read as an app, then runs `ready`: its
// primary page has committed and parsed (DOMContentLoaded), so the install
// command sees its manifest link and metadata. A tab opened a moment ago is
// waited for; a discarded tab, or one restored without loading, is loaded
// first. If loading stops short of a readable page, it gives up.
class PageWaiter final : public content::WebContentsObserver {
 public:
  static void Run(content::WebContents& contents, base::OnceClosure ready) {
    // A crashed tab can't be an app (GetPageApp); let `ready` say so.
    if (contents.IsCrashed() || IsReady(contents)) {
      std::move(ready).Run();
      return;
    }
    contents.GetController().LoadIfNecessary();
    // With nothing loading, the page won't become readable.
    if (contents.IsLoading()) new PageWaiter(contents, std::move(ready));
  }

 private:
  PageWaiter(content::WebContents& contents, base::OnceClosure ready)
      : content::WebContentsObserver(&contents), ready_(std::move(ready)) {}

  static bool IsReady(content::WebContents& contents) {
    const content::NavigationEntry* entry =
        contents.GetController().GetLastCommittedEntry();
    return entry && !entry->IsInitialEntry() && !contents.GetController().NeedsReload() &&
           contents.GetPrimaryMainFrame()->IsDOMContentLoaded();
  }

  void Finish(bool ready) {
    base::OnceClosure callback = std::move(ready_);
    delete this;
    if (ready) std::move(callback).Run();
  }

  // content::WebContentsObserver:
  void DOMContentLoaded(content::RenderFrameHost* frame) override {
    if (frame->IsInPrimaryMainFrame() && IsReady(*web_contents())) Finish(true);
  }
  void DidStopLoading() override { Finish(IsReady(*web_contents())); }
  void WebContentsDestroyed() override { Finish(false); }

  base::OnceClosure ready_;
};

// ---- Uninstalling: the install sheet's surface, icon and buttons, asking
// before Chromium's own uninstall.

class UninstallView final : public views::View {
  METADATA_HEADER(UninstallView, views::View)

 public:
  // `offers_data`: the box that also clears the site's data shows.
  UninstallView(const std::u16string& name, bool offers_data,
                base::RepeatingClosure uninstall, base::RepeatingClosure cancel)
      : uninstall_pressed_(uninstall) {
    // Return uninstalls, as a sheet's default button does.
    AddAccelerator(ui::Accelerator(ui::VKEY_RETURN, ui::EF_NONE));
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);

    auto* icon_row = AddChildView(std::make_unique<views::View>());
    icon_row->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal))
        ->set_main_axis_alignment(views::BoxLayout::MainAxisAlignment::kCenter);
    icon_ = icon_row->AddChildView(std::make_unique<AppIconButton>(name));
    icon_row->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 10, 0));

    // The name as the install sheet's field showed it.
    name_ = AddChildView(MakeLabel(name, 15, gfx::Font::Weight::SEMIBOLD));
    name_->SetElideBehavior(gfx::ELIDE_TAIL);
    detail_ = AddChildView(MakeLabel(
        l10n_util::GetStringUTF16(IDS_AUX_APP_UNINSTALL_DETAIL), 12, gfx::Font::Weight::NORMAL));
    detail_->SetMultiLine(true);
    detail_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(8, 4, 16, 4));

    if (offers_data) {
      auto* data_row = AddChildView(std::make_unique<views::View>());
      data_row->SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kHorizontal))
          ->set_main_axis_alignment(views::BoxLayout::MainAxisAlignment::kCenter);
      data_row->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 16, 0));
      data_ = data_row->AddChildView(std::make_unique<views::Checkbox>(
          l10n_util::GetStringUTF16(IDS_AUX_APP_UNINSTALL_DELETE_DATA)));
    }

    uninstall_ = AddChildView(std::make_unique<SheetButton>(
        std::move(uninstall), l10n_util::GetStringUTF16(IDS_EXTENSION_PROMPT_UNINSTALL_APP_BUTTON),
        /*primary=*/true));
    cancel_ = AddChildView(std::make_unique<SheetButton>(
        std::move(cancel), l10n_util::GetStringUTF16(IDS_APP_CANCEL), /*primary=*/false));
    cancel_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(6, 0, 0, 0));
  }

  AppIconButton& icon() { return *icon_; }
  views::View& uninstall_button() { return *uninstall_; }
  bool ClearsSiteData() const { return data_ && data_->GetChecked(); }

  // As the install sheet installing: the ring round the icon shows the work,
  // and every control rests in place, so the sheet keeps its size.
  void ShowUninstalling() {
    error_ = false;
    icon_->SetBusy(true);
    uninstall_->SetEnabled(false);
    uninstall_->GetViewAccessibility().AnnouncePolitely(
        l10n_util::GetStringUTF16(IDS_AUX_APP_UNINSTALLING));
    cancel_->SetEnabled(false);
    if (data_) data_->SetEnabled(false);
    detail_->SetText(l10n_util::GetStringUTF16(IDS_AUX_APP_UNINSTALL_DETAIL));
    UpdateColors();
  }
  // Uninstall tries again.
  void ShowFailed() {
    error_ = true;
    icon_->SetBusy(false);
    uninstall_->SetEnabled(true);
    cancel_->SetEnabled(true);
    if (data_) data_->SetEnabled(true);
    detail_->SetText(l10n_util::GetStringUTF16(IDS_AUX_APP_UNINSTALL_FAILED));
    detail_->GetViewAccessibility().AnnounceText(detail_->GetText());
    UpdateColors();
  }

  // views::View:
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    UpdateColors();
  }
  bool AcceleratorPressed(const ui::Accelerator&) override {
    if (!uninstall_->GetEnabled()) return false;
    uninstall_pressed_.Run();
    return true;
  }

 private:
  void UpdateColors() {
    if (!GetWidget()) return;
    const SkColor ink = Ink(*this);
    name_->SetEnabledColor(ink);
    // The failure reads in the ink; the rest of the copy is quieter.
    detail_->SetEnabledColor(SkColorSetA(ink, error_ ? 0xff : 0xb3));
    if (data_) {
      data_->SetEnabledTextColors(SkColorSetA(ink, 0xd9));
      data_->SetTextColor(views::Button::STATE_DISABLED, SkColorSetA(ink, 0x66));
      // Ticked in the pane's ink, as its other controls.
      data_->SetCheckedIconImageColor(ink);
    }
  }

  raw_ptr<AppIconButton> icon_ = nullptr;
  raw_ptr<views::Label> name_ = nullptr;
  raw_ptr<views::Label> detail_ = nullptr;
  raw_ptr<views::Checkbox> data_ = nullptr;
  raw_ptr<SheetButton> uninstall_ = nullptr;
  raw_ptr<SheetButton> cancel_ = nullptr;
  const base::RepeatingClosure uninstall_pressed_;
  bool error_ = false;
};
BEGIN_METADATA(UninstallView)
END_METADATA

class UninstallSheet final : public views::BubbleDialogDelegate,
                             public web_app::WebAppInstallManagerObserver {
 public:
  // `top_of_page`: `anchor` is the page, and the sheet hangs from the middle
  // of its top edge.
  static void Show(Profile& profile, const webapps::AppId& app_id,
                   webapps::WebappUninstallSource source, views::View* anchor,
                   views::BubbleBorder::Arrow arrow, bool top_of_page,
                   base::OnceCallback<void(bool)> done) {
    views::Widget* widget = CreateAuxBubble(std::make_unique<UninstallSheet>(
        profile, app_id, source, anchor, arrow, top_of_page, std::move(done)));
    AnimateAsPopover(*widget);
    widget->Show();
  }

  UninstallSheet(Profile& profile, const webapps::AppId& app_id,
                 webapps::WebappUninstallSource source, views::View* anchor,
                 views::BubbleBorder::Arrow arrow, bool top_of_page,
                 base::OnceCallback<void(bool)> done)
      : views::BubbleDialogDelegate(anchor, arrow),
        profile_(profile),
        app_id_(app_id),
        source_(source),
        top_of_page_(top_of_page),
        done_(std::move(done)) {
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets::TLBR(kInset - 4, kInset, kInset - 4, kInset));
    set_fixed_width(kWidth);
    set_corner_radius(frame_metrics::PopoverRadius());
    SetCancelCallbackWithClose(
        base::BindRepeating(&UninstallSheet::OnCancel, base::Unretained(this)));
    SetAccessibleTitle(l10n_util::GetStringUTF16(IDS_APP_UNINSTALL_PROMPT_TITLE));

    web_app::WebAppProvider& provider = *web_app::WebAppProvider::GetForWebApps(&profile);
    const web_app::WebAppRegistrar& registrar = provider.registrar_unsafe();
    name_ = base::UTF8ToUTF16(registrar.GetAppShortName(app_id));
    // As Chromium's dialog: an isolated app's data always goes with it, and a
    // sub-app shares its data with the app it belongs to.
    const bool offers_data = !registrar.AppMatches(
        app_id, web_app::WebAppFilter::IsIsolatedApp() | web_app::WebAppFilter::IsIsolatedSubApp());
    auto view = std::make_unique<UninstallView>(
        name_, offers_data,
        base::BindRepeating(&UninstallSheet::Uninstall, base::Unretained(this)),
        base::BindRepeating(&UninstallSheet::CancelDialog, base::Unretained(this)));
    view_ = view.get();
    SetInitiallyFocusedView(&view_->uninstall_button());
    SetContentsView(std::move(view));
    install_observation_.Observe(&provider.install_manager());

    // The icon Chromium's dialog reads, as the Dock shows it.
    provider.icon_manager().ReadTrustedIconsWithFallbackToManifestIcons(
        app_id, registrar.GetAppTrustedIconSizesFallbackToUntrusted(app_id),
        web_app::IconPurpose::ANY,
        base::BindOnce(&UninstallSheet::OnIconRead, weak_.GetWeakPtr()));
  }

  ~UninstallSheet() override {
    if (done_) std::move(done_).Run(false);
  }

 private:
  // views::BubbleDialogDelegate:
  gfx::Rect GetAnchorRect() const override {
    if (!top_of_page_ || !GetAnchorView())
      return views::BubbleDialogDelegate::GetAnchorRect();
    return TopOfPage(*GetAnchorView());
  }

  void OnIconRead(web_app::IconMetadataFromDisk icons) {
    SkBitmap best = Sharpest(icons.icons_map);
    // No icon on disk: the letter Chromium makes for the app.
    if (best.isNull()) best = Sharpest(web_app::GenerateIcons(name_));
    if (best.isNull()) return;
    ShapeAsDockIcon(best, icons.purpose == web_app::IconPurpose::MASKABLE,
                    base::BindOnce(
                        [](base::WeakPtr<UninstallSheet> sheet, const gfx::ImageSkia& icon) {
                          if (sheet) sheet->view_->icon().SetIcon(icon);
                        },
                        weak_.GetWeakPtr()));
  }

  void Uninstall() {
    if (uninstalling_) return;
    auto* provider = web_app::WebAppProvider::GetForWebApps(&profile_.get());
    if (!provider) return;
    uninstalling_ = true;
    // Uninstalling outlives a click elsewhere; only the result closes it.
    set_close_on_deactivate(false);
    view_->ShowUninstalling();
    // Chromium's uninstall, as its dialog's Uninstall runs it. From the app's
    // own window, the sheet goes with the window; `done` still learns.
    provider->ui_manager().AsImpl()->UninstallAsUserConfirmed(
        app_id_, source_, view_->ClearsSiteData(),
        base::BindOnce(
            [](base::WeakPtr<UninstallSheet> sheet, base::OnceCallback<void(bool)> done,
               webapps::UninstallResultCode code) {
              const bool uninstalled = webapps::UninstallSucceeded(code);
              if (sheet) {
                sheet->Finished(uninstalled, std::move(done));
              } else if (done) {
                std::move(done).Run(uninstalled);
              }
            },
            weak_.GetWeakPtr(), std::move(done_)));
  }
  void Finished(bool uninstalled, base::OnceCallback<void(bool)> done) {
    uninstalling_ = false;
    if (uninstalled) {
      if (done) std::move(done).Run(true);
      GetWidget()->Close();
      return;
    }
    done_ = std::move(done);
    set_close_on_deactivate(true);
    view_->ShowFailed();
  }
  bool OnCancel() { return !uninstalling_; }

  // web_app::WebAppInstallManagerObserver: uninstalled from somewhere else,
  // there is nothing left to ask.
  void OnWebAppWillBeUninstalled(const webapps::AppId& app_id) override {
    if (app_id == app_id_ && !uninstalling_) GetWidget()->Close();
  }
  void OnWebAppInstallManagerDestroyed() override {
    install_observation_.Reset();
    GetWidget()->Close();
  }

  const raw_ref<Profile> profile_;
  const webapps::AppId app_id_;
  const webapps::WebappUninstallSource source_;
  const bool top_of_page_;
  std::u16string name_;
  base::OnceCallback<void(bool)> done_;
  raw_ptr<UninstallView> view_ = nullptr;
  bool uninstalling_ = false;
  base::ScopedObservation<web_app::WebAppInstallManager, web_app::WebAppInstallManagerObserver>
      install_observation_{this};
  base::WeakPtrFactory<UninstallSheet> weak_{this};
};

// Where the uninstall sheet hangs when nothing was given: the app menu button
// of the app's own window; else the top of the page.
views::View* UninstallAnchor(BrowserWindowInterface& window, views::BubbleBorder::Arrow& arrow,
                             bool& top_of_page) {
  auto* view = BrowserView::GetBrowserViewForBrowser(&window);
  if (!view) return nullptr;
  if (web_app::AppBrowserController::IsWebApp(&window)) {
    bubble_anchor_util::AnchorConfiguration menu =
        bubble_anchor_util::GetAppMenuAnchorConfiguration(&window);
    if (views::View* button = menu.anchor.GetIfView()) {
      arrow = menu.bubble_arrow;
      return button;
    }
  }
  arrow = views::BubbleBorder::TOP_CENTER;
  top_of_page = true;
  return view->contents_container();
}

}  // namespace

PageApp GetPageApp(BrowserWindowInterface& browser, const GURL& url,
                   content::WebContents* contents) {
  Profile* profile = browser.GetProfile();
  if (browser.GetType() != BrowserWindowInterface::Type::TYPE_NORMAL ||
      !web_app::WebAppProvider::GetForWebApps(profile) ||
      !web_app::AreWebAppsUserInstallable(profile) ||
      !webapps::IsUrlEligibleForWebApp(url) || url.SchemeIs("chrome-extension")) {
    return PageApp::kNone;
  }
  if (contents) {
    if (contents->IsCrashed()) return PageApp::kNone;
    const content::NavigationEntry* entry =
        contents->GetController().GetLastCommittedEntry();
    if (entry && entry->GetPageType() == content::PAGE_TYPE_ERROR) return PageApp::kNone;
  }
  return StandaloneAppFor(profile, url, contents) ? PageApp::kOpen : PageApp::kInstall;
}

PageApp GetPageApp(BrowserWindowInterface& browser) {
  content::WebContents* contents = ActiveContents(browser);
  return contents ? GetPageApp(browser, contents->GetLastCommittedURL(), contents)
                  : PageApp::kNone;
}

std::optional<webapps::AppId> GetPageAppId(BrowserWindowInterface& browser, const GURL& url,
                                           content::WebContents* contents) {
  if (GetPageApp(browser, url, contents) != PageApp::kOpen) return std::nullopt;
  return StandaloneAppFor(browser.GetProfile(), url, contents);
}

std::u16string PageAppMenuTitle(BrowserWindowInterface& browser, const GURL& url,
                                content::WebContents* contents) {
  switch (GetPageApp(browser, url, contents)) {
    case PageApp::kOpen: {
      auto* provider =
          web_app::WebAppProvider::GetForLocalAppsUnchecked(browser.GetProfile());
      const auto app_id = StandaloneAppFor(browser.GetProfile(), url, contents);
      return Clean(l10n_util::GetStringFUTF16(
          IDS_OPEN_IN_APP_WINDOW,
          MenuName(base::UTF8ToUTF16(
              provider->registrar_unsafe().GetAppShortName(*app_id)))));
    }
    case PageApp::kInstall:
      // The site panel tile's words, whether or not the site is an app of its
      // own: the sheet names the app.
      return l10n_util::GetStringUTF16(IDS_AUX_APP_INSTALL_MENU);
    case PageApp::kNone:
      return std::u16string();
  }
}

std::u16string PageAppMenuTitle(BrowserWindowInterface& browser) {
  content::WebContents* contents = ActiveContents(browser);
  const std::u16string title =
      contents ? PageAppMenuTitle(browser, contents->GetLastCommittedURL(), contents)
               : std::u16string();
  // A page that can't be one still names the command, greyed out.
  return title.empty() ? l10n_util::GetStringUTF16(IDS_AUX_APP_INSTALL_MENU) : title;
}

void InstallOrOpenPageAsApp(BrowserWindowInterface& browser,
                            content::WebContents& contents, views::View* anchor,
                            views::BubbleBorder::Arrow arrow) {
  PageWaiter::Run(
      contents,
      base::BindOnce(
          [](base::WeakPtr<BrowserWindowInterface> browser,
             base::WeakPtr<content::WebContents> contents,
             std::unique_ptr<views::ViewTracker> anchor,
             views::BubbleBorder::Arrow arrow) {
            if (!browser || !contents) return;
            switch (GetPageApp(*browser, contents->GetLastCommittedURL(), contents.get())) {
              case PageApp::kNone:
                return;
              case PageApp::kOpen:
                if (const auto app_id = StandaloneAppFor(
                        browser->GetProfile(), contents->GetLastCommittedURL(),
                        contents.get())) {
                  base::RecordAction(base::UserMetricsAction("OpenActiveTabInPwaWindow"));
                  web_app::ReparentWebContentsIntoAppBrowser(contents.get(), *app_id);
                }
                return;
              case PageApp::kInstall: {
                // The row or tile it was asked from, if it is still there.
                views::View* hang = anchor ? anchor->view() : nullptr;
                bool top_of_page = false;
                if (!hang) hang = DefaultAnchor(*browser, arrow, top_of_page);
                if (hang) InstallSheet::Show(*contents, hang, arrow, top_of_page, Draft());
                return;
              }
            }
          },
          browser.GetWeakPtr(), contents.GetWeakPtr(),
          anchor ? std::make_unique<views::ViewTracker>(anchor) : nullptr, arrow));
}

void InstallOrOpenPageAsApp(BrowserWindowInterface& browser, views::View* anchor,
                            views::BubbleBorder::Arrow arrow) {
  if (content::WebContents* contents = ActiveContents(browser))
    InstallOrOpenPageAsApp(browser, *contents, anchor, arrow);
}

std::u16string UninstallAppMenuTitle(Profile* profile, const webapps::AppId& app_id) {
  auto* provider = web_app::WebAppProvider::GetForLocalAppsUnchecked(profile);
  if (!provider || !provider->registrar_unsafe().CanUserUninstallWebApp(app_id))
    return std::u16string();
  return Clean(l10n_util::GetStringFUTF16(
      IDS_UNINSTALL_FROM_OS_LAUNCH_SURFACE,
      MenuName(base::UTF8ToUTF16(provider->registrar_unsafe().GetAppShortName(app_id)))));
}

void UninstallApp(BrowserWindowInterface& window, const webapps::AppId& app_id,
                  webapps::WebappUninstallSource source, views::View* anchor,
                  views::BubbleBorder::Arrow arrow,
                  base::OnceCallback<void(bool uninstalled)> done) {
  Profile* profile = window.GetProfile();
  auto* provider = web_app::WebAppProvider::GetForWebApps(profile);
  bool top_of_page = false;
  if (!anchor) anchor = UninstallAnchor(window, arrow, top_of_page);
  if (!provider || !anchor || !provider->registrar_unsafe().CanUserUninstallWebApp(app_id)) {
    if (done) std::move(done).Run(false);
    return;
  }
  // Uninstalling is Chromium's from the sheet on: its registrar closes the
  // app's windows (WebAppBrowserController::OnWebAppUninstalled), and
  // unregistering its OS integration deletes the shim and takes it out of the
  // login items.
  UninstallSheet::Show(*profile, app_id, source, anchor, arrow, top_of_page, std::move(done));
}

void UninstallApp(BrowserWindowInterface& window, const webapps::AppId& app_id,
                  webapps::WebappUninstallSource source,
                  base::OnceCallback<void(bool uninstalled)> done) {
  UninstallApp(window, app_id, source, nullptr, views::BubbleBorder::TOP_CENTER, std::move(done));
}

}  // namespace aux
