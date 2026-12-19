// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_downloads_shelf.h"

#include <algorithm>
#include <optional>
#include <string_view>
#include <utility>
#include <vector>

#include "base/auto_reset.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/rtl.h"
#include "base/numerics/safe_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "cc/paint/paint_flags.h"
#include "cc/paint/paint_shader.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/browser/download/download_core_service.h"
#include "chrome/browser/download/download_core_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/toasts/api/toast_id.h"
#include "chrome/browser/ui/toasts/toast_controller.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_download_drag_image.h"
#include "chrome/browser/ui/views/frame/aux_download_picture.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_media_player.h"
#include "chrome/browser/ui/views/frame/aux_mouse_down_monitor.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/grit/generated_resources.h"
#include "components/download/public/common/download_item.h"
#include "components/url_formatter/url_formatter.h"
#include "content/public/browser/download_manager.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/clipboard/file_info.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "ui/base/dragdrop/drag_drop_types.h"
#include "ui/base/dragdrop/mojom/drag_drop_types.mojom.h"
#include "ui/base/dragdrop/os_exchange_data.h"
#include "ui/base/dragdrop/os_exchange_data_provider.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/l10n/time_format.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/base/text/bytes_formatting.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/events/event.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/animation_builder.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/label.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/fill_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_targeter.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {
constexpr int kThumb = 36;
// A kind's glyph in its tile, and the just-finished check over the tile's corner.
constexpr int kGlyph = 18;
constexpr int kBadge = 16;
constexpr int kBadgeOverhang = 4;
// From the card's edge to its rows on every side: the pane's hairline, then 6.
constexpr int kCardInset = 7;
// A row's corner, nested in the card's at that inset; its tile and the
// heading's button take the same.
int CardRowRadius() {
  return PopupRadiusAt(kCardInset);
}
constexpr size_t kPeekCount = 4;
constexpr size_t kExpandedCount = 12;
constexpr base::TimeDelta kSlide = base::Milliseconds(180);
constexpr base::TimeDelta kOpen = base::Milliseconds(200);
constexpr base::TimeDelta kClose = base::Milliseconds(130);
constexpr base::TimeDelta kFadeOnly = base::Milliseconds(100);

// A row's well and buttons easing in and out under the pointer.
constexpr base::TimeDelta kHover = base::Milliseconds(150);
// The just-finished check: held, then faded out.
constexpr base::TimeDelta kBadgeHold = base::Milliseconds(2400);
constexpr base::TimeDelta kBadgeFade = base::Milliseconds(600);
// Room around the card for its shadow; the sides match the sidebar gutter so
// the card lines up with the rows.
gfx::Insets ShadowMargin() { return gfx::Insets::TLBR(4, frame_metrics::Gutter(), 8, frame_metrics::Gutter()); }
// Between the card and the footer row under it.
constexpr int kFooterGap = 4;
// The card is the one popup surface (aux_popup_surface.h), drawn inside the
// window: the shelf's layer blurs the sidebar under the card, and the card's
// rows, ink and edge are that surface's.
gfx::RectF ShelfPane(const views::View& shelf) {
  auto pane = shelf.GetLocalBounds();
  pane.Inset(ShadowMargin());
  return gfx::RectF(pane);
}
void BlurBehindCard(views::View& shelf) {
  BlurBehindPopupSurface(*shelf.layer(), ShelfPane(shelf), GetPopupSurface(shelf));
}

bool Animates();
gfx::Transform ShelfTransform(views::View& shelf, views::View* anchor, float scale) {
  gfx::Transform transform;
  if (anchor && Animates()) {
    const gfx::Point pivot = views::View::ConvertPointToTarget(
        anchor, &shelf, anchor->GetLocalBounds().CenterPoint());
    transform.Translate(pivot.x(), pivot.y());
    transform.Scale(scale, scale);
    transform.Translate(-pivot.x(), -pivot.y());
  }
  return transform;
}
// While the list shows, how often it asks which files are still on disk.
constexpr base::TimeDelta kDiskCheck = base::Seconds(5);
std::u16string DefaultDownloadName() {
  return l10n_util::GetStringUTF16(IDS_DEFAULT_DOWNLOAD_FILENAME);
}
gfx::FontList Font(int size, gfx::Font::Weight weight) {
  const gfx::FontList base;
  return base.Derive(size - base.GetFontSize(), gfx::Font::NORMAL, weight);
}
bool Animates() {
  return !gfx::Animation::PrefersReducedMotion();
}
SkColor Accent(const views::View& view) {
  return view.GetColorProvider()->GetColor(ui::kColorSysPrimary);
}
// Eases a hover well in or out; with reduced motion it is simply there or not.
// The caller paints from the well's value afterwards either way.
void Ease(gfx::SlideAnimation& well, bool shown) {
  if (!Animates()) well.Reset(shown ? 1 : 0);
  else if (shown) well.Show();
  else well.Hide();
}
// A row fill, `amount` of the way in.
SkColor Faded(SkColor fill, double amount) {
  return SkColorSetA(fill, base::ClampRound<U8CPU>(SkColorGetA(fill) * amount));
}

// Second-line ink on the card: the heading and the empty list's line.
class QuietLabel final : public views::Label {
  METADATA_HEADER(QuietLabel, views::Label)

 public:
  QuietLabel(std::u16string text, int size, gfx::Font::Weight weight) : views::Label(std::move(text)) {
    SetFontList(Font(size, weight));
    SetHorizontalAlignment(gfx::ALIGN_LEFT);
    SetAutoColorReadabilityEnabled(false);
    SetSubpixelRenderingEnabled(false);
  }

 private:
  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    SetEnabledColor(GetPopupSurface(*this).secondary);
  }
};
BEGIN_METADATA(QuietLabel)
END_METADATA

#include "chrome/browser/ui/views/frame/aux_download_row_icons.inc"

// What a file is, by its extension, for the glyph on its tile.
enum class FileKind {
  kGeneric, kImage, kVideo, kAudio, kDocument, kText, kCode, kSheet, kArchive, kDiskImage, kPackage, kKey
};
FileKind KindOf(const base::FilePath& path) {
  // Each list starts and ends with a space, so a lookup is " ext ".
  static constexpr std::pair<FileKind, std::string_view> kExtensions[] = {
      {FileKind::kImage, " png jpg jpeg gif webp heic heif avif bmp tif tiff svg ico icns psd dng cr2 cr3 nef arw raf "},
      {FileKind::kVideo, " mp4 mov m4v webm mkv avi wmv flv mpg mpeg 3gp "},
      {FileKind::kAudio, " mp3 m4a aac wav flac aif aiff ogg oga opus wma mid midi caf "},
      {FileKind::kDocument, " pdf doc docx pages odt rtf epub ppt pptx odp "},
      {FileKind::kText, " txt md markdown log "},
      {FileKind::kCode, " js mjs cjs ts tsx jsx json jsonc html htm css scss sass less py rb go rs swift c h cc cpp hpp "
                        "m mm java kt kts sh bash zsh fish yaml yml toml xml sql php lua dart ipynb wasm plist ini conf "},
      {FileKind::kSheet, " csv tsv xls xlsx xlsm numbers ods "},
      {FileKind::kArchive, " zip rar 7z tar gz tgz bz2 tbz xz txz zst lz lzma cab sit sitx jar "},
      {FileKind::kDiskImage, " dmg iso img sparseimage toast vhd vhdx vmdk qcow2 "},
      {FileKind::kPackage, " pkg mpkg exe msi deb rpm apk aab ipa appx msix xip crx vsix whl "},
      {FileKind::kKey, " p8 pem key p12 pfx cer crt der csr pub gpg asc sig mobileprovision provisionprofile keychain "},
  };
  const std::string extension = base::ToLowerASCII(path.FinalExtension());
  if (extension.size() < 2) return FileKind::kGeneric;
  const std::string needle = " " + extension.substr(1) + " ";
  for (const auto& [kind, list] : kExtensions) {
    if (list.find(needle) != std::string_view::npos) return kind;
  }
  return FileKind::kGeneric;
}
const gfx::VectorIcon& KindIcon(FileKind kind) {
  switch (kind) {
    case FileKind::kGeneric: return kDownloadFileIcon;
    case FileKind::kImage: return kDownloadImageIcon;
    case FileKind::kVideo: return kDownloadVideoIcon;
    case FileKind::kAudio: return kDownloadAudioIcon;
    case FileKind::kDocument:
    case FileKind::kText: return kDownloadTextIcon;
    case FileKind::kCode: return kDownloadCodeIcon;
    case FileKind::kSheet: return kDownloadSheetIcon;
    case FileKind::kArchive: return kDownloadArchiveIcon;
    case FileKind::kDiskImage: return kDownloadDiskIcon;
    case FileKind::kPackage: return kDownloadPackageIcon;
    case FileKind::kKey: return kDownloadKeyIcon;
  }
}
// Whether Quick Look's picture says more than the kind's glyph: what a file
// looks like, not a page of small text or a box of other files.
bool ShowsPicture(FileKind kind) {
  switch (kind) {
    case FileKind::kGeneric:
    case FileKind::kImage:
    case FileKind::kVideo:
    case FileKind::kAudio:
    case FileKind::kDocument:
      return true;
    case FileKind::kText:
    case FileKind::kCode:
    case FileKind::kSheet:
    case FileKind::kArchive:
    case FileKind::kDiskImage:
    case FileKind::kPackage:
    case FileKind::kKey:
      return false;
  }
}

// Held for the person to keep or delete on the downloads page.
bool IsDangerous(const download::DownloadItem& item) {
  return item.GetState() != download::DownloadItem::COMPLETE && (item.IsDangerous() || item.IsInsecure());
}
// The site a download came from: the page it was started on, else where it was
// fetched from; nothing for a data or blob address.
std::u16string Source(const download::DownloadItem& item) {
  for (const GURL* url : {&item.GetTabUrl(), &item.GetReferrerUrl(), &item.GetURL()}) {
    if (url->SchemeIsHTTPOrHTTPS() && url->has_host())
      return base::UTF8ToUTF16(url_formatter::StripWWW(std::string(url->host())));
  }
  return {};
}
base::ByteSize Bytes(int64_t bytes) {
  return base::ByteSize(base::checked_cast<uint64_t>(std::max<int64_t>(0, bytes)));
}

// A row's leading square: Quick Look's picture, cropped to fill it, or a tile
// in the row's fill carrying the glyph of the file's kind or state.
class FileTile final : public views::View {
  METADATA_HEADER(FileTile, views::View)

 public:
  explicit FileTile(const gfx::VectorIcon* glyph) : glyph_(glyph) {
    SetPreferredSize(gfx::Size(kThumb, kThumb));
    SetCanProcessEventsWithinSubtree(false);
  }
  // A strong glyph, for a download that failed or is held, shows in text ink
  // and over any picture.
  void SetGlyph(const gfx::VectorIcon& glyph, bool strong) {
    if (glyph_ == &glyph && strong_ == strong) return;
    glyph_ = &glyph;
    strong_ = strong;
    SchedulePaint();
  }
  void SetPicture(const gfx::ImageSkia& picture) {
    picture_ = picture;
    SchedulePaint();
  }
  // How far its row's hover well is in: the tile steps darker with it so it
  // never melts into the well.
  void SetWell(double well) {
    well_ = well;
    SchedulePaint();
  }

 private:
  void OnPaint(gfx::Canvas* canvas) override {
    const PopupSurface surface = GetPopupSurface(*this);
    const gfx::RectF bounds(GetLocalBounds());
    const float radius = CardRowRadius();
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    if (!picture_.isNull() && !strong_) {
      // The middle of the picture, as large as the square allows, under a
      // hairline that keeps a light picture's edge on a light card.
      const gfx::Size size = picture_.size();
      const int side = std::min(size.width(), size.height());
      gfx::ScopedCanvas scoped(canvas);
      canvas->ClipPath(SkPathBuilder().addRRect(SkRRect::MakeRectXY(gfx::RectFToSkRect(bounds), radius, radius))
                           .detach(),
                       true);
      canvas->DrawImageInt(picture_, (size.width() - side) / 2, (size.height() - side) / 2, side, side, 0, 0,
                           width(), height(), true);
      gfx::RectF edge = bounds;
      edge.Inset(0.5f);
      flags.setStyle(cc::PaintFlags::kStroke_Style);
      flags.setStrokeWidth(1);
      flags.setColor(surface.separator);
      canvas->DrawRoundRect(edge, radius - 0.5f, flags);
      return;
    }
    flags.setColor(color_utils::AlphaBlend(surface.row_pressed, surface.row, static_cast<float>(well_)));
    canvas->DrawRoundRect(bounds, radius, flags);
    if (!glyph_) {
      return;
    }
    canvas->Translate(gfx::Vector2d((width() - kGlyph) / 2, (height() - kGlyph) / 2));
    gfx::PaintVectorIcon(canvas, *glyph_, kGlyph, strong_ ? surface.text : surface.secondary);
  }

  raw_ptr<const gfx::VectorIcon> glyph_ = nullptr;
  bool strong_ = false;
  gfx::ImageSkia picture_;
  double well_ = 0;
};
BEGIN_METADATA(FileTile)
END_METADATA

// The accent check over a tile's corner for a download that just finished.
class DoneBadge final : public views::View {
  METADATA_HEADER(DoneBadge, views::View)

 public:
  DoneBadge() {
    SetCanProcessEventsWithinSubtree(false);
    GetViewAccessibility().SetIsIgnored(true);
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
  }

 private:
  void OnPaint(gfx::Canvas* canvas) override {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(Accent(*this));
    canvas->DrawCircle(gfx::PointF(kBadge / 2.f, kBadge / 2.f), kBadge / 2.f, flags);
    constexpr int kCheck = 12;
    canvas->Translate(gfx::Vector2d((kBadge - kCheck) / 2, (kBadge - kCheck) / 2));
    gfx::PaintVectorIcon(canvas, kDownloadDoneIcon, kCheck, GetColorProvider()->GetColor(ui::kColorSysOnPrimary));
  }
};
BEGIN_METADATA(DoneBadge)
END_METADATA

// How far a download is: a slim accent line on a quiet track, easing to each
// new value; while the size is unknown a short piece sweeps along it (holds
// at its start under Reduce Motion), and a paused download's line turns to
// ink.
class ProgressLine final : public views::View, public views::AnimationDelegateViews {
  METADATA_HEADER(ProgressLine, views::View)

 public:
  static constexpr int kHeight = 3;
  ProgressLine() : views::AnimationDelegateViews(this) {
    SetCanProcessEventsWithinSubtree(false);
    ease_.SetSlideDuration(base::Milliseconds(240));
    ease_.SetTweenType(gfx::Tween::EASE_OUT);
    sweep_.SetDuration(base::Milliseconds(1400));
    SetFlipCanvasOnPaintForRTLUI(true);
  }
  void Set(std::optional<double> value, bool paused) {
    paused_ = paused;
    if (!value) {
      target_.reset();
      Resweep();
      SchedulePaint();
      return;
    }
    sweep_.Stop();
    const double to = std::clamp(*value, 0.0, 1.0);
    if (target_ != to) {
      // The first value is where it starts; later ones ease from where it is.
      from_ = target_ ? Shown() : to;
      target_ = to;
      if (Animates()) {
        ease_.Reset(0);
        ease_.Show();
      } else {
        ease_.Reset(1);
      }
    }
    SchedulePaint();
  }

 private:
  // The sweep runs only while the size is unknown and the line is on screen.
  bool Sweeps() const { return !target_ && !paused_ && Animates() && IsDrawn(); }
  void Resweep() {
    if (!Sweeps()) sweep_.Stop();
    else if (!sweep_.is_animating()) sweep_.Start();
  }
  void VisibilityChanged(views::View*, bool) override { Resweep(); }
  void AddedToWidget() override { Resweep(); }
  void RemovedFromWidget() override { sweep_.Stop(); }
  double Shown() const {
    return target_ ? gfx::Tween::DoubleValueBetween(ease_.GetCurrentValue(), from_, *target_) : 0;
  }
  void OnPaint(gfx::Canvas* canvas) override {
    const PopupSurface surface = GetPopupSurface(*this);
    const gfx::RectF track(GetLocalBounds());
    const float radius = track.height() / 2;
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(surface.separator);
    canvas->DrawRoundRect(track, radius, flags);
    flags.setColor(paused_ ? surface.secondary : Accent(*this));
    if (target_) {
      const float filled = track.width() * Shown();
      if (filled > 0)
        canvas->DrawRoundRect(gfx::RectF(track.x(), track.y(), std::max(filled, track.height()), track.height()),
                              radius, flags);
      return;
    }
    // A third of the track, entering at the start and leaving at the end;
    // held at the start under Reduce Motion or while paused.
    const float piece = track.width() / 3;
    const float x = sweep_.is_animating()
                        ? gfx::Tween::FloatValueBetween(sweep_.GetCurrentValue(), -piece, track.width())
                        : track.x();
    gfx::ScopedCanvas scoped(canvas);
    canvas->ClipPath(
        SkPathBuilder().addRRect(SkRRect::MakeRectXY(gfx::RectFToSkRect(track), radius, radius)).detach(), true);
    canvas->DrawRoundRect(gfx::RectF(x, track.y(), piece, track.height()), radius, flags);
  }
  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation*) override { SchedulePaint(); }
  void AnimationEnded(const gfx::Animation* animation) override {
    if (animation == &sweep_) Resweep();
    SchedulePaint();
  }

  std::optional<double> target_;
  double from_ = 0;
  bool paused_ = false;
  gfx::SlideAnimation ease_{this};
  gfx::LinearAnimation sweep_{this};
};
BEGIN_METADATA(ProgressLine)
END_METADATA

enum class RowAction { kOpen, kReveal, kMenu, kDrag };
using RowPressed = base::RepeatingCallback<void(std::string, RowAction, gfx::Rect)>;

// A download row's trailing button: an icon that shows while its row is hovered
// or has keyboard focus, fading in and out with the row's well.
class RowButton final : public views::ImageButton {
  METADATA_HEADER(RowButton, views::ImageButton)

 public:
  RowButton(const gfx::VectorIcon& icon, std::u16string name, PressedCallback pressed)
      : views::ImageButton(std::move(pressed)), icon_(icon) {
    ShortcutTip::Install(*this, name);
    GetViewAccessibility().SetName(name);
    SetPreferredSize(gfx::Size(24, 24));
    SetImageHorizontalAlignment(ALIGN_CENTER);
    SetImageVerticalAlignment(ALIGN_MIDDLE);
    views::InstallCircleHighlightPathGenerator(this);
    StyleAuxFocusRing(this, /*inside=*/false);
  }
  void SetFocusChanged(base::RepeatingClosure focus_changed) {
    focus_changed_ = std::move(focus_changed);
  }
  void SetShown(bool shown) {
    shown_ = shown;
    // A menu or a fast exit can swallow this button's exit event; its state
    // follows where the pointer is now.
    SetState(shown && IsMouseHovered() ? STATE_HOVERED : STATE_NORMAL);
    Refresh();
  }

 private:
  void OnThemeChanged() override {
    views::ImageButton::OnThemeChanged();
    Refresh();
  }
  void StateChanged(ButtonState) override { Refresh(); }
  void OnFocus() override {
    views::ImageButton::OnFocus();
    focus_changed_.Run();
  }
  void OnBlur() override {
    views::ImageButton::OnBlur();
    focus_changed_.Run();
  }
  void Refresh() {
    if (!GetWidget()) return;
    const bool hot = shown_ && (GetState() == STATE_HOVERED || GetState() == STATE_PRESSED);
    const PopupSurface surface = GetPopupSurface(*this);
    SetImageModel(STATE_NORMAL, ui::ImageModel::FromVectorIcon(*icon_, hot ? surface.text : surface.secondary, 14));
    // A step past the hovered row's own fill, which it sits on.
    SetBackground(hot ? views::CreateRoundedRectBackground(surface.row_pressed, 12) : nullptr);
  }
  raw_ref<const gfx::VectorIcon> icon_;
  base::RepeatingClosure focus_changed_ = base::DoNothing();
  bool shown_ = false;
};
BEGIN_METADATA(RowButton)
END_METADATA

// A row's buttons, floating over its end while it's hovered. On a solid card
// they sit on the row's own hover fill with a short fade, so the name runs
// under them instead of being cut short. On a see-through card no fill can
// cover the name without showing as a patch, so the row ends its text before
// them instead (DownloadRow::Layout). Their layer fades with the row's well.
class RowActions final : public views::View {
  METADATA_HEADER(RowActions, views::View)

 public:
  static constexpr int kFade = 16;
  explicit RowActions(SkColor card) : card_(card) {
    SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets::TLBR(0, kFade, 0, 0), 2))
        ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    SetProperty(views::kViewIgnoredByLayoutKey, true);
    SetPaintToLayer();
    layer()->SetFillsBoundsOpaquely(false);
    layer()->SetOpacity(0);
  }
  void SetShown(bool shown) {
    shown_ = shown;
    for (views::View* child : children()) static_cast<RowButton*>(child)->SetShown(shown);
    SchedulePaint();
  }
  bool shown() const { return shown_; }
  // Whether the card is solid, so the fade can cover the name.
  bool fades() const { return SkColorGetA(card_) == SK_AlphaOPAQUE; }

 private:
  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (!fades()) return;
    const SkColor fill = color_utils::GetResultingPaintColor(GetPopupSurface(*this).row, card_);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    const bool rtl = base::i18n::IsRTL();
    const SkPoint ends[] = {SkPoint::Make(rtl ? width() : 0, 0),
                            SkPoint::Make(rtl ? width() - kFade : kFade, 0)};
    const SkColor4f colors[] = {SkColor4f::FromColor(SkColorSetA(fill, 0)), SkColor4f::FromColor(fill)};
    flags.setShader(cc::PaintShader::MakeLinearGradient(ends, colors, nullptr, 2, SkTileMode::kClamp));
    canvas->DrawRect(gfx::RectF(GetLocalBounds()), flags);
  }
  const SkColor card_;
  bool shown_ = false;
};
BEGIN_METADATA(RowActions)
END_METADATA

// One download: its picture or kind, its name, and when, how big and from
// where, or how far along with a line that fills.
class DownloadRow final : public views::Button {
  METADATA_HEADER(DownloadRow, views::Button)

 public:
  DownloadRow(download::DownloadItem& item, SkColor card, RowPressed pressed)
      : views::Button(base::BindRepeating(
            [](DownloadRow* row, const ui::Event& event) {
              const bool right = event.IsMouseEvent() &&
                  static_cast<const ui::MouseEvent&>(event).IsRightMouseButton();
              gfx::Point at = event.IsLocatedEvent()
                  ? static_cast<const ui::LocatedEvent&>(event).location() : gfx::Point();
              views::View::ConvertPointToScreen(row, &at);
              row->pressed_.Run(row->guid_, right ? RowAction::kMenu : RowAction::kOpen,
                                gfx::Rect(at, gfx::Size()));
            },
            base::Unretained(this))),
        guid_(item.GetGuid()),
        kind_(KindOf(DownloadKindPath(item))),
        name_text_(DownloadDisplayName(item, DefaultDownloadName())),
        pressed_(std::move(pressed)) {
    SetTriggerableEventFlags(ui::EF_LEFT_MOUSE_BUTTON | ui::EF_RIGHT_MOUSE_BUTTON);
    StyleAuxFocusRing(this, /*inside=*/false, &CardRowRadius);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(5, 8)));
    GetViewAccessibility().SetName(name_text_);
    tile_ = AddChildView(std::make_unique<FileTile>(&KindIcon(kind_)));
    if (const gfx::ImageSkia* picture = AuxDownloadPicture::Get(item)) tile_->SetPicture(*picture);
    name_ = AddChildView(std::make_unique<views::Label>(name_text_));
    name_->SetFontList(Font(13, gfx::Font::Weight::MEDIUM));
    name_->SetElideBehavior(gfx::ELIDE_MIDDLE);
    bar_ = AddChildView(std::make_unique<ProgressLine>());
    detail_ = AddChildView(std::make_unique<views::Label>());
    detail_->SetFontList(Font(12, gfx::Font::Weight::NORMAL));
    detail_->SetElideBehavior(gfx::ELIDE_TAIL);
    for (views::Label* label : {name_.get(), detail_.get()}) {
      label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
      label->SetAutoColorReadabilityEnabled(false);
      label->SetSubpixelRenderingEnabled(false);
      label->SetCanProcessEventsWithinSubtree(false);
    }
    // Show in Finder and the menu, at the row's end while it's hovered or focused.
    actions_ = AddChildView(std::make_unique<RowActions>(card));
    reveal_ = actions_->AddChildView(std::make_unique<RowButton>(
        kDownloadRevealIcon, l10n_util::GetStringUTF16(IDS_DOWNLOAD_MENU_SHOW),
        base::BindRepeating([](DownloadRow* row) { row->pressed_.Run(row->guid_, RowAction::kReveal, {}); },
                            base::Unretained(this))));
    reveal_->SetFocusChanged(base::BindRepeating(&DownloadRow::ShowButtons, base::Unretained(this)));
    reveal_->SetVisible(item.GetState() == download::DownloadItem::COMPLETE);
    more_ = actions_->AddChildView(std::make_unique<RowButton>(
        kDownloadMoreIcon, l10n_util::GetStringUTF16(IDS_DOWNLOAD_MORE_ACTIONS),
        base::BindRepeating(
            [](DownloadRow* row) {
              row->pressed_.Run(row->guid_, RowAction::kMenu,
                                row->more_->GetBoundsInScreen());
            },
            base::Unretained(this))));
    more_->SetFocusChanged(base::BindRepeating(&DownloadRow::ShowButtons, base::Unretained(this)));
    well_.SetSlideDuration(kHover);
    well_.SetTweenType(gfx::Tween::EASE_OUT);
    SetNotifyEnterExitOnChild(true);
    Update(item);
  }

  // The tile, then the name over the line (while downloading) over the
  // detail, the three centered on the row; the buttons over the row's end.
  // Every row is as tall as one with a line, so none jumps when it finishes.
  gfx::Size CalculatePreferredSize(const views::SizeBounds& available) const override {
    const int text = name_->GetPreferredSize().height() + 2 * kBarGap + ProgressLine::kHeight +
                     detail_->GetPreferredSize().height();
    return gfx::Size(available.width().is_bounded() ? available.width().value() : 0,
                     std::max(kThumb, text) + GetInsets().height());
  }
  void Layout(PassKey) override {
    const gfx::Rect inner = GetContentsBounds();
    tile_->SetBounds(inner.x(), inner.y() + (inner.height() - kThumb) / 2, kThumb, kThumb);
    if (badge_) {
      badge_->SetBounds(tile_->bounds().right() - kBadge + kBadgeOverhang,
                        tile_->bounds().bottom() - kBadge + kBadgeOverhang, kBadge, kBadge);
    }
    const int x = tile_->bounds().right() + kPictureGap;
    const gfx::Size size = actions_->GetPreferredSize();
    const int actions_x = inner.right() - size.width();
    // The buttons begin a fade's width into their view; on a see-through card
    // the text stops just short of them while they show.
    const int text_right = actions_->shown() && !actions_->fades()
                               ? actions_x + RowActions::kFade - 4
                               : inner.right();
    const int text_width = std::max(0, text_right - x);
    const int name_height = name_->GetPreferredSize().height();
    const int detail_height = detail_->GetPreferredSize().height();
    const int gap = bar_->GetVisible() ? 2 * kBarGap + ProgressLine::kHeight : kLineGap;
    int y = inner.y() + (inner.height() - name_height - gap - detail_height) / 2;
    name_->SetBounds(x, y, text_width, name_height);
    y += name_height;
    bar_->SetBounds(x, y + kBarGap, text_width, ProgressLine::kHeight);
    detail_->SetBounds(x, y + gap, text_width, detail_height);
    actions_->SetBounds(actions_x, inner.y() + (inner.height() - size.height()) / 2,
                        size.width(), size.height());
    // The whole name on hover when it doesn't fit.
    SetTooltipText(name_->IsDisplayTextTruncated() ? name_text_ : std::u16string());
  }

  const std::string& guid() const { return guid_; }
  bool shows_picture() const { return ShowsPicture(kind_); }
  // What it says under the name, how far its line is and its tile's glyph, as
  // of now.
  void Update(download::DownloadItem& item) {
    bool layout_changed = false;
    const FileKind next_kind = KindOf(DownloadKindPath(item));
    if (next_kind != kind_) {
      kind_ = next_kind;
      layout_changed = true;
    }
    const std::u16string next_name =
        DownloadDisplayName(item, DefaultDownloadName());
    if (next_name != name_text_) {
      name_text_ = next_name;
      name_->SetText(name_text_);
      GetViewAccessibility().SetName(name_text_);
      layout_changed = true;
    }
    const bool complete = item.GetState() == download::DownloadItem::COMPLETE;
    if (reveal_ && reveal_->GetVisible() != complete) {
      reveal_->SetVisible(complete);
      layout_changed = true;
    }
    draggable_ = complete && !item.GetFileExternallyRemoved() && !IsDangerous(item);
    const std::u16string detail = Detail(item);
    detail_->SetText(detail);
    GetViewAccessibility().SetDescription(detail);
    const bool dangerous = IsDangerous(item);
    const bool failed = item.GetState() == download::DownloadItem::INTERRUPTED;
    tile_->SetGlyph(failed ? kDownloadFailedIcon : dangerous ? kDownloadDangerIcon : KindIcon(kind_),
                    failed || dangerous);
    const bool running = item.GetState() == download::DownloadItem::IN_PROGRESS && !dangerous;
    if (running) {
      const int64_t total = item.GetTotalBytes();
      bar_->Set(total > 0 ? std::optional<double>(static_cast<double>(item.GetReceivedBytes()) / total)
                          : std::nullopt,
                item.IsPaused());
    }
    if (running != bar_->GetVisible()) {
      bar_->SetVisible(running);
      layout_changed = true;
    }
    if (layout_changed) {
      InvalidateLayout();
    }
  }
  void ShowThumbnail(const gfx::ImageSkia& image) { tile_->SetPicture(image); }
  // Marks a download that just finished with the accent check, which fades.
  void Celebrate() {
    if (badge_) return;
    badge_ = AddChildViewAt(std::make_unique<DoneBadge>(), GetIndexOf(actions_).value());
    InvalidateLayout();
    badge_hold_.Start(FROM_HERE, kBadgeHold, base::BindOnce(
                                                 [](DownloadRow* row) {
                                                   ui::ScopedLayerAnimationSettings fade(
                                                       row->badge_->layer()->GetAnimator());
                                                   fade.SetTransitionDuration(Animates() ? kBadgeFade
                                                                                         : base::TimeDelta());
                                                   fade.SetTweenType(gfx::Tween::EASE_IN_OUT);
                                                   row->badge_->layer()->SetOpacity(0);
                                                 },
                                                 base::Unretained(this)));
  }

  static std::u16string Detail(download::DownloadItem& item) {
    std::vector<std::u16string> parts;
    const std::u16string source = Source(item);
    if (IsDangerous(item)) {
      parts.push_back(l10n_util::GetStringUTF16(item.IsInsecure() ? IDS_DOWNLOAD_BUBBLE_STATUS_WARNING_INSECURE
                                                                  : IDS_DOWNLOAD_BUBBLE_STATUS_WARNING_DANGEROUS));
      parts.push_back(source);
    } else if (item.GetState() == download::DownloadItem::IN_PROGRESS) {
      const base::ByteSize received = Bytes(item.GetReceivedBytes());
      const base::ByteSize total = Bytes(item.GetTotalBytes());
      if (item.IsPaused()) parts.push_back(l10n_util::GetStringUTF16(IDS_DOWNLOAD_PROGRESS_PAUSED));
      if (received.is_zero() && !item.IsPaused()) {
        parts.push_back(l10n_util::GetStringUTF16(IDS_AUX_DOWNLOADS_STARTING));
      } else if (total.is_positive()) {
        // "12.3 of 84.2 MB", the total kept left to right in a right-to-left
        // language as the downloads page does.
        const ui::DataUnits units = ui::GetByteDisplayUnits(total);
        parts.push_back(l10n_util::GetStringFUTF16(
            IDS_AUX_DOWNLOADS_PROGRESS_SIZES, ui::FormatBytesWithUnits(received, units, false),
            base::i18n::GetDisplayStringInLTRDirectionality(ui::FormatBytesWithUnits(total, units, true))));
      } else {
        parts.push_back(ui::FormatBytes(received));
      }
      if (base::TimeDelta remaining; !item.IsPaused() && item.TimeRemaining(&remaining)) {
        parts.push_back(ui::TimeFormat::Simple(ui::TimeFormat::FORMAT_REMAINING, ui::TimeFormat::LENGTH_SHORT,
                                               remaining));
      }
    } else if (item.GetState() != download::DownloadItem::COMPLETE) {
      parts.push_back(l10n_util::GetStringUTF16(IDS_AUX_DOWNLOADS_FAILED));
      parts.push_back(source);
    } else {
      const base::TimeDelta ago = std::max(base::TimeDelta(), base::Time::Now() - item.GetEndTime());
      parts.push_back(ago < base::Minutes(1) ? l10n_util::GetStringUTF16(IDS_AUX_DOWNLOADS_JUST_NOW)
                                             : ui::TimeFormat::Simple(ui::TimeFormat::FORMAT_ELAPSED,
                                                                      ui::TimeFormat::LENGTH_LONG, ago));
      if (const base::ByteSize size = Bytes(item.GetReceivedBytes()); size.is_positive())
        parts.push_back(ui::FormatBytes(size));
      parts.push_back(source);
    }
    std::erase_if(parts, [](const std::u16string& part) { return part.empty(); });
    return base::JoinString(parts, u" · ");
  }

 private:
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    const PopupSurface surface = GetPopupSurface(*this);
    name_->SetEnabledColor(surface.text);
    detail_->SetEnabledColor(surface.secondary);
  }
  void StateChanged(ButtonState) override { ShowButtons(); SchedulePaint(); }
  void OnFocus() override {
    views::Button::OnFocus();
    ShowButtons();
  }
  void OnBlur() override {
    views::Button::OnBlur();
    ShowButtons();
  }
  void OnMouseEntered(const ui::MouseEvent& event) override {
    views::Button::OnMouseEntered(event);
    ShowButtons();
  }
  // A finished file drags out of its row to Finder, the Desktop or any app,
  // as from Chrome's downloads; a press that moves no further still opens it.
  bool OnMousePressed(const ui::MouseEvent& event) override {
    drag_start_ = event.IsOnlyLeftMouseButton() ? std::optional(event.location()) : std::nullopt;
    return views::Button::OnMousePressed(event);
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    if (!draggable_ || !drag_start_ ||
        !ExceededDragThreshold(event.location() - *drag_start_)) {
      return views::Button::OnMouseDragged(event);
    }
    drag_start_.reset();
    SetState(STATE_NORMAL);
    gfx::Point at = event.location();
    views::View::ConvertPointToScreen(this, &at);
    // The drag runs until the drop; the shelf may rebuild its rows after it,
    // so nothing of this row is used once it starts.
    pressed_.Run(guid_, RowAction::kDrag, gfx::Rect(at, gfx::Size()));
    return true;
  }
  void OnMouseReleased(const ui::MouseEvent& event) override {
    drag_start_.reset();
    views::Button::OnMouseReleased(event);
  }
  void OnMouseCaptureLost() override {
    drag_start_.reset();
    views::Button::OnMouseCaptureLost();
  }
  void OnMouseExited(const ui::MouseEvent& event) override {
    views::Button::OnMouseExited(event);
    ShowButtons();
  }
  // Hover follows the pointer's real position: a menu that opened from this row
  // took the exit events, so this runs again when it closes.
 public:
  void ShowButtons() {
    if (GetState() == STATE_HOVERED && !IsMouseHovered()) SetState(STATE_NORMAL);
    const views::FocusManager* focus = GetFocusManager();
    const bool focused = HasFocus() || (focus && Contains(focus->GetFocusedView()));
    const bool shown = IsMouseHovered() || GetState() == STATE_PRESSED || focused;
    const bool changed = shown != actions_->shown();
    actions_->SetShown(shown);
    // On a see-through card the text makes room for the buttons.
    if (changed && !actions_->fades()) InvalidateLayout();
    Ease(well_, shown);
    ApplyWell();
  }

 private:
  // views::Button: the well's own animation; the button's hover one is its.
  void AnimationProgressed(const gfx::Animation* animation) override {
    if (animation != &well_) return views::Button::AnimationProgressed(animation);
    ApplyWell();
  }
  void ApplyWell() {
    const double well = well_.GetCurrentValue();
    actions_->layer()->SetOpacity(static_cast<float>(well));
    tile_->SetWell(well);
    SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    const double well = well_.GetCurrentValue();
    if (well <= 0) return;
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(Faded(GetState() == STATE_PRESSED ? surface.row_pressed : surface.row, well));
    canvas->DrawRoundRect(GetLocalBounds(), CardRowRadius(), flags);
  }

  const std::string guid_;
  // Where a left press began, until it opens the row or becomes a drag.
  std::optional<gfx::Point> drag_start_;
  bool draggable_ = false;
  FileKind kind_;
  std::u16string name_text_;
  RowPressed pressed_;
  static constexpr int kPictureGap = 10;
  // Between the name and the detail; around the line while it shows.
  static constexpr int kLineGap = 2;
  static constexpr int kBarGap = 4;
  gfx::SlideAnimation well_{this};
  base::OneShotTimer badge_hold_;
  raw_ptr<FileTile> tile_ = nullptr;
  raw_ptr<DoneBadge> badge_ = nullptr;
  raw_ptr<views::Label> name_ = nullptr;
  raw_ptr<ProgressLine> bar_ = nullptr;
  raw_ptr<views::Label> detail_ = nullptr;
  raw_ptr<RowActions> actions_ = nullptr;
  raw_ptr<RowButton> reveal_ = nullptr;
  raw_ptr<RowButton> more_ = nullptr;
};
BEGIN_METADATA(DownloadRow)
END_METADATA

// The heading's Show all: quiet text that lights, over a soft well that eases
// in, under the pointer or keyboard focus.
class ShowAllButton final : public views::Button {
  METADATA_HEADER(ShowAllButton, views::Button)

 public:
  explicit ShowAllButton(PressedCallback pressed) : views::Button(std::move(pressed)) {
    SetLayoutManager(std::make_unique<views::FillLayout>());
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(5, 8)));
    label_ = AddChildView(std::make_unique<views::Label>(l10n_util::GetStringUTF16(IDS_AUX_DOWNLOADS_SHOW_ALL_SHORT)));
    label_->SetFontList(Font(12, gfx::Font::Weight::MEDIUM));
    label_->SetAutoColorReadabilityEnabled(false);
    label_->SetSubpixelRenderingEnabled(false);
    GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_DOWNLOADS_SHOW_ALL));
    StyleAuxFocusRing(this, /*inside=*/false, &CardRowRadius);
    well_.SetSlideDuration(kHover);
    well_.SetTweenType(gfx::Tween::EASE_OUT);
  }

 private:
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    Refresh();
  }
  void StateChanged(ButtonState) override { Refresh(); }
  void OnFocus() override {
    views::Button::OnFocus();
    Refresh();
  }
  void OnBlur() override {
    views::Button::OnBlur();
    Refresh();
  }
  void Refresh() {
    const bool lit = GetState() != STATE_NORMAL || HasFocus();
    label_->SetEnabledColor(lit ? GetPopupSurface(*this).text : GetPopupSurface(*this).secondary);
    Ease(well_, lit);
    SchedulePaint();
  }
  void AnimationProgressed(const gfx::Animation* animation) override {
    if (animation != &well_) return views::Button::AnimationProgressed(animation);
    SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    const double well = well_.GetCurrentValue();
    if (well <= 0) return;
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(Faded(GetState() == STATE_PRESSED ? surface.row_pressed : surface.row, well));
    canvas->DrawRoundRect(GetLocalBounds(), CardRowRadius(), flags);
  }
  gfx::SlideAnimation well_{this};
  raw_ptr<views::Label> label_ = nullptr;
};
BEGIN_METADATA(ShowAllButton)
END_METADATA

// The card's top line: "Downloads" in the quiet heading voice, Show all at
// its end, each lined up with the rows' tiles and buttons under them.
std::unique_ptr<views::View> Heading(views::Button::PressedCallback show_all) {
  auto heading = std::make_unique<views::View>();
  auto* layout = heading->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::TLBR(0, 8, 0, 0)));
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  auto* title = heading->AddChildView(std::make_unique<QuietLabel>(
      l10n_util::GetStringUTF16(IDS_AUX_DOWNLOADS_HEADING), 12, gfx::Font::Weight::MEDIUM));
  title->GetViewAccessibility().SetRole(ax::mojom::Role::kHeading);
  layout->SetFlexForView(title, 1);
  heading->AddChildView(std::make_unique<ShowAllButton>(std::move(show_all)));
  return heading;
}

// The list with nothing in it yet: a row's tile and a quiet line.
std::unique_ptr<views::View> EmptyRow() {
  auto row = std::make_unique<views::View>();
  auto* layout = row->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(5, 8), 10));
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  row->AddChildView(std::make_unique<FileTile>(&kDownloadEmptyIcon));
  auto* label = row->AddChildView(std::make_unique<QuietLabel>(
      l10n_util::GetStringUTF16(IDS_DOWNLOAD_NO_DOWNLOADS), 13, gfx::Font::Weight::NORMAL));
  label->SetMultiLine(true);
  layout->SetFlexForView(label, 1);
  return row;
}

// Cold-open placeholder while deferred download history loads from SQLite:
// matches EmptyRow's exact geometry with a calm blank FileTile well and no
// premature empty-state claim.
std::unique_ptr<views::View> PlaceholderRow() {
  auto row = std::make_unique<views::View>();
  row->GetViewAccessibility().SetRole(ax::mojom::Role::kProgressIndicator);
  row->GetViewAccessibility().SetName(
      l10n_util::GetStringUTF16(IDS_AUX_DOWNLOADS_STARTING));
  auto* layout = row->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(5, 8), 10));
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  row->AddChildView(std::make_unique<FileTile>(nullptr));
  return row;
}

std::vector<std::string> GuidsOf(const std::vector<download::DownloadItem*>& items) {
  std::vector<std::string> guids;
  guids.reserve(items.size());
  for (download::DownloadItem* item : items) {
    guids.push_back(item->GetGuid());
  }
  return guids;
}

content::DownloadManager* PrimaryManager(Profile* profile) {
  return profile ? profile->GetDownloadManager() : nullptr;
}
content::DownloadManager* OriginalManager(Profile* profile) {
  if (!profile || !profile->IsOffTheRecord()) {
    return nullptr;
  }
  Profile* original = profile->GetOriginalProfile();
  return original && original != profile ? original->GetDownloadManager()
                                         : nullptr;
}
}  // namespace

class AuxDownloadsShelf::Menu final : public ui::SimpleMenuModel::Delegate {
 public:
  enum Command { kOpen = 1, kReveal, kPause, kResume, kCancel, kCopyLink, kRemove };
  Menu(AuxDownloadsShelf& shelf, std::string guid) : shelf_(shelf.weak_factory_.GetWeakPtr()), guid_(std::move(guid)) {}

  // The commands this item allows now, or false when it is gone.
  bool Build() {
    download::DownloadItem* item = Item();
    if (!item) return false;
    const bool complete = item->GetState() == download::DownloadItem::COMPLETE;
    const bool running = item->GetState() == download::DownloadItem::IN_PROGRESS;
    if (complete && item->CanOpenDownload()) model_.AddItemWithStringId(kOpen, IDS_DOWNLOAD_MENU_OPEN);
    if (item->CanShowInFolder()) model_.AddItemWithStringId(kReveal, IDS_DOWNLOAD_MENU_SHOW);
    if (running && !item->IsPaused()) model_.AddItemWithStringId(kPause, IDS_DOWNLOAD_MENU_PAUSE_ITEM);
    if (item->CanResume() && (item->IsPaused() || item->GetState() == download::DownloadItem::INTERRUPTED))
      model_.AddItemWithStringId(kResume, IDS_DOWNLOAD_MENU_RESUME_ITEM);
    if (running) model_.AddItemWithStringId(kCancel, IDS_DOWNLOAD_MENU_CANCEL);
    if (model_.GetItemCount()) model_.AddSeparator(ui::NORMAL_SEPARATOR);
    if (item->GetURL().is_valid()) model_.AddItemWithStringId(kCopyLink, IDS_DOWNLOAD_COPY_DOWNLOAD_LINK);
    if (!running) model_.AddItemWithStringId(kRemove, IDS_DOWNLOAD_DELETE_FROM_HISTORY);
    return true;
  }

  void Run(views::Widget* widget, const gfx::Rect& at) {
    runner_ = std::make_unique<ActionMenu>(&model_,
        base::BindRepeating(&Menu::Closed, base::Unretained(this)));
    runner_->Run(widget, at, ui::mojom::MenuSourceType::kMouse);
  }

  // ui::SimpleMenuModel::Delegate:
  void ExecuteCommand(int command, int) override {
    download::DownloadItem* item = Item();
    if (!item) return;
    switch (command) {
      case kOpen: item->OpenDownload(); break;
      case kReveal: item->ShowDownloadInShell(); break;
      case kPause: item->Pause(); break;
      case kResume: item->Resume(/*user_resume=*/true); break;
      case kCancel: item->Cancel(/*user_cancel=*/true); break;
      case kCopyLink: {
        // The window is held weakly across the write: a clipboard observer can close it.
        const auto view = shelf_ ? shelf_->browser_view_ : nullptr;
        ui::ScopedClipboardWriter(ui::ClipboardBuffer::kCopyPaste)
            .WriteText(base::UTF8ToUTF16(item->GetURL().spec()));
        // The same "Link copied" note as every other Copy Link.
        if (ToastController* toasts = view ? ToastController::From(view->browser()) : nullptr)
          toasts->MaybeShowToast(ToastParams(ToastId::kLinkCopied));
        break;
      }
      case kRemove: item->Remove(); break;
    }
    // Opening or revealing leaves the sidebar; the rest change the list in place.
    if (shelf_ && (command == kOpen || command == kReveal)) shelf_->Hide();
    else if (shelf_ && shelf_->shown_) shelf_->Rebuild();
  }

 private:
  download::DownloadItem* Item() const {
    return shelf_ ? shelf_->FindDownload(guid_) : nullptr;
  }
  void Closed() {
    if (!shelf_) return;
    // Later: the runner that called us is still on the stack.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](base::WeakPtr<AuxDownloadsShelf> shelf) {
                         if (!shelf) return;
                         shelf->menu_.reset();
                         for (views::View* child : shelf->card_->children())
                           if (auto* row = views::AsViewClass<DownloadRow>(child)) row->ShowButtons();
                         if (!shelf->GetWidget() || !shelf->GetWidget()->IsActive()) {
                           shelf->Hide();
                         } else if (!shelf->IsMouseHovered()) {
                           shelf->LeaveSoon();
                         }
                       },
                       shelf_));
  }

  base::WeakPtr<AuxDownloadsShelf> shelf_;
  const std::string guid_;
  ui::SimpleMenuModel model_{this};
  std::unique_ptr<ActionMenu> runner_;
};

AuxDownloadsShelf::AuxDownloadsShelf(BrowserView& browser_view, views::View& anchor)
    : AuxDownloadsShelf(&browser_view, nullptr, anchor) {}

// static
std::unique_ptr<AuxDownloadsShelf> AuxDownloadsShelf::CreateForTesting(
    Profile* profile,
    views::View& anchor) {
  return base::WrapUnique(new AuxDownloadsShelf(nullptr, profile, anchor));
}

AuxDownloadsShelf::AuxDownloadsShelf(BrowserView* browser_view,
                                     Profile* test_profile,
                                     views::View& anchor)
    : views::AnimationDelegateViews(this),
      browser_view_(browser_view ? browser_view->GetAsWeakPtr() : nullptr),
      test_profile_(test_profile),
      anchor_(&anchor) {
  SetLayoutManager(std::make_unique<views::FillLayout>());
  SetBorder(views::CreateEmptyBorder(ShadowMargin()));
  SetProperty(views::kViewIgnoredByLayoutKey, true);
  SetNotifyEnterExitOnChild(true);
  SetEventTargeter(std::make_unique<views::ViewTargeter>(this));
  // This layer slides and fades, unclipped so the shadow shows; the card's own
  // layer clips the rows to its corners.
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  card_ = AddChildView(std::make_unique<views::View>());
  card_->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, gfx::Insets(kCardInset), 2));
  card_->SetPaintToLayer();
  card_->layer()->SetFillsBoundsOpaquely(false);
  card_->layer()->SetMasksToBounds(true);
  card_->layer()->SetRoundedCornerRadius(gfx::RoundedCornersF(frame_metrics::PopoverRadius()));
  card_->layer()->SetIsFastRoundedCorner(true);
  height_animation_.SetDuration(kSlide);
  SetVisible(false);
  SyncObservedManagers();
}

void AuxDownloadsShelf::SetHistoryPendingForTesting(
    std::optional<bool> pending) {
  history_pending_for_testing_ = pending;
}

void AuxDownloadsShelf::SetHeightProgressForTesting(double t) {
  height_animation_.SetCurrentValue(t);
  AnimationProgressed(&height_animation_);
}

void AuxDownloadsShelf::FinishHeightAnimationForTesting() {
  height_animation_.Stop();
  Place();
}

Profile* AuxDownloadsShelf::ActiveProfile() const {
  return browser_view_ ? browser_view_->GetProfile() : test_profile_.get();
}

Profile* AuxDownloadsShelf::RegularProfile() const {
  Profile* profile = ActiveProfile();
  return profile ? profile->GetOriginalProfile() : nullptr;
}

bool AuxDownloadsShelf::SyncObservedManagers() {
  Profile* active = ActiveProfile();
  content::DownloadManager* primary = PrimaryManager(active);
  content::DownloadManager* original = OriginalManager(active);
  const bool same_primary =
      (downloads_ ? downloads_->GetManager() : nullptr) == primary;
  const bool same_original =
      (original_downloads_ ? original_downloads_->GetManager() : nullptr) ==
      original;
  if (same_primary && same_original) {
    return false;
  }
  menu_.reset();
  downloads_.reset();
  original_downloads_.reset();
  celebrated_.clear();
  listed_.clear();
  showing_placeholder_ = false;
  base::AutoReset<bool> syncing(&syncing_managers_, true);
  downloads_ = primary
                   ? std::make_unique<download::AllDownloadItemNotifier>(
                         primary, this)
                   : nullptr;
  original_downloads_ =
      original ? std::make_unique<download::AllDownloadItemNotifier>(original,
                                                                     this)
               : nullptr;
  return true;
}

void AuxDownloadsShelf::EnsureHistoryInitialized() {
  if (history_pending_for_testing_.has_value()) {
    return;
  }
  Profile* regular = RegularProfile();
  if (!regular) {
    return;
  }
  if (DownloadCoreService* core =
          DownloadCoreServiceFactory::GetForBrowserContext(regular)) {
    core->InitializeHistory(
        DownloadCoreService::DownloadHistoryLoadTrigger::kDownloadBubble);
  }
}

bool AuxDownloadsShelf::IsHistoryPending() const {
  if (history_pending_for_testing_.has_value()) {
    return *history_pending_for_testing_;
  }
  Profile* regular = RegularProfile();
  if (!regular) {
    return false;
  }
  DownloadCoreService* core =
      DownloadCoreServiceFactory::GetForBrowserContext(regular);
  if (!core || !core->GetDownloadHistory()) {
    return false;
  }
  content::DownloadManager* manager = regular->GetDownloadManager();
  return manager && !manager->IsManagerInitialized();
}

download::DownloadItem* AuxDownloadsShelf::FindDownload(
    const std::string& guid) const {
  if (auto* manager = downloads_ ? downloads_->GetManager() : nullptr) {
    if (auto* item = manager->GetDownloadByGuid(guid)) {
      return item;
    }
  }
  if (auto* manager =
          original_downloads_ ? original_downloads_->GetManager() : nullptr) {
    if (auto* item = manager->GetDownloadByGuid(guid)) {
      return item;
    }
  }
  return nullptr;
}

std::vector<download::DownloadItem*> AuxDownloadsShelf::CollectRecent(
    size_t count) const {
  auto collect = [](download::AllDownloadItemNotifier* notifier) {
    std::vector<download::DownloadItem*> out;
    if (auto* manager = notifier ? notifier->GetManager() : nullptr) {
      content::DownloadManager::DownloadVector raw;
      manager->GetAllDownloads(&raw);
      out.reserve(raw.size());
      for (download::DownloadItem* item : raw) {
        out.push_back(item);
      }
    }
    return out;
  };
  const auto primary = collect(downloads_.get());
  const auto fallback = collect(original_downloads_.get());
  // Freeze order while the popover is open; fresh in-progress-first sort runs
  // on each open (when `shown_` is false and `listed_` is empty).
  return SelectRecentDownloads(
      primary, fallback, count,
      shown_ ? base::span<const std::string>(listed_)
             : base::span<const std::string>());
}

void AuxDownloadsShelf::ScheduleRelist() {
  if (!shown_ || relist_pending_) {
    return;
  }
  relist_pending_ = true;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(
                     [](base::WeakPtr<AuxDownloadsShelf> shelf) {
                       if (!shelf) {
                         return;
                       }
                       shelf->relist_pending_ = false;
                       if (shelf->shown_) {
                         shelf->Relist();
                       }
                     },
                     weak_factory_.GetWeakPtr()));
}

void AuxDownloadsShelf::WarmUp() {
  SyncObservedManagers();
  EnsureHistoryInitialized();
}

void AuxDownloadsShelf::Peek() {
  StayOpen();
  if (!shown_) Show(false);
}

void AuxDownloadsShelf::ToggleExpanded() {
  StayOpen();
  Show(!(shown_ && expanded_));
}

void AuxDownloadsShelf::LeaveSoon() {
  // A row's menu sits outside the shelf, and a file being dragged out leaves
  // it; the shelf waits for both.
  if (menu_ || dragging_) return;
  if (shown_) leave_.Start(FROM_HERE, base::Milliseconds(300), this, &AuxDownloadsShelf::Hide);
}

void AuxDownloadsShelf::DragOut(download::DownloadItem& item, const gfx::Point& screen) {
  views::Widget* widget = GetWidget();
  if (dragging_ || !widget || widget->dragged_view()) return;
  StayOpen();
  // The file itself, as Finder and other apps take it, under its picture or
  // Finder's icon for it: macOS shows nothing under the pointer for a file
  // dragged without an image.
  const base::FilePath path = item.GetTargetFilePath();
  auto data = std::make_unique<ui::OSExchangeData>();
  data->SetFilenames({ui::FileInfo(path, item.GetFileNameToReportUser())});
  const gfx::ImageSkia* picture = AuxDownloadPicture::Get(item);
  const gfx::ImageSkia image =
      AuxFileDragImage(path, picture ? *picture : gfx::ImageSkia(), widget->GetNativeView());
  data->provider().SetDragImage(image, gfx::Vector2d(image.width() / 2, image.height() / 2));
  gfx::Point at = screen;
  views::View::ConvertPointFromScreen(widget->GetRootView(), &at);
  dragging_ = true;
  auto self = weak_factory_.GetWeakPtr();
  // Returns when the drag really ends, dropped or cancelled: on the Mac the
  // widget's drag client runs a nested loop until AppKit's dragging session
  // ends. The window, the shelf, `item` or the row that began the drag may be
  // gone by then.
  widget->RunDragDropLoop(this, std::move(data), at,
                          ui::DragDropTypes::DRAG_COPY | ui::DragDropTypes::DRAG_LINK,
                          ui::mojom::DragEventSource::kMouse);
  if (!self) return;
  dragging_ = false;
  Relist();
  if (!GetWidget() || !GetWidget()->IsActive()) Hide();
  else if (!IsMouseHovered()) LeaveSoon();
}

void AuxDownloadsShelf::RunRowMenu(const std::string& guid, const gfx::Rect& screen) {
  if (menu_ || !GetWidget()) return;
  auto menu = std::make_unique<Menu>(*this, guid);
  if (!menu->Build()) return;
  StayOpen();
  menu_ = std::move(menu);
  menu_->Run(GetWidget(), screen);
}

AuxDownloadsShelf::~AuxDownloadsShelf() = default;

void AuxDownloadsShelf::StayOpen() {
  leave_.Stop();
}

void AuxDownloadsShelf::AnnounceAfter(base::TimeDelta delay) {
  if (shown_ || delay.is_zero()) {
    Announce();
    return;
  }
  // A burst of downloads shares the first arrival. Opening the card by hand,
  // a fast completion or a press elsewhere supersedes this pending reveal.
  if (arrival_.IsRunning()) return;
  WarmUp();
  WatchForDismissal();
  arrival_.Start(FROM_HERE, delay, this, &AuxDownloadsShelf::Announce);
}

void AuxDownloadsShelf::Announce() {
  arrival_.Stop();
  if (!shown_) Show(false);
  else Relist();
  // Not from under a file being dragged out or an open row menu.
  if (!IsMouseHovered() && !dragging_ && !menu_)
    leave_.Start(FROM_HERE, base::Seconds(3), this, &AuxDownloadsShelf::Hide);
}

void AuxDownloadsShelf::RebindProfile() {
  if (!SyncObservedManagers()) {
    return;
  }
  if (arrival_.IsRunning()) Hide();
  if (shown_) {
    EnsureHistoryInitialized();
    CheckDisk();
    Relist();
  }
}

void AuxDownloadsShelf::OnMouseEntered(const ui::MouseEvent&) {
  StayOpen();
}

void AuxDownloadsShelf::OnMouseExited(const ui::MouseEvent&) {
  if (!IsMouseHovered()) LeaveSoon();
}

void AuxDownloadsShelf::OnThemeChanged() {
  views::View::OnThemeChanged();
  // Use the menu material over the underlying sidebar.
  card_color_ = GetPopupSurface(*this).fill;
  card_->layer()->SetRoundedCornerRadius(gfx::RoundedCornersF(frame_metrics::PopoverRadius()));
  BlurBehindCard(*this);
  SchedulePaint();
}

void AuxDownloadsShelf::AddedToWidget() {
  widget_observation_.Observe(GetWidget());
}

void AuxDownloadsShelf::RemovedFromWidget() {
  outside_press_.reset();
  arrival_.Stop();
  widget_observation_.Reset();
}

void AuxDownloadsShelf::OnWidgetActivationChanged(views::Widget* widget, bool active) {
  if (!active && !dragging_ && !menu_) {
    Hide();
  } else if (active && shown_) {
    CheckDisk();
  }
}

void AuxDownloadsShelf::OnWidgetDestroying(views::Widget* widget) {
  outside_press_.reset();
  arrival_.Stop();
  widget_observation_.Reset();
}

void AuxDownloadsShelf::OnPaintBackground(gfx::Canvas* canvas) {
  // The shadow around the card, then the card itself; its rows are on the
  // card's own layer above.
  const PopupSurface surface = GetPopupSurface(*this);
  const auto pane = ShelfPane(*this);
  PaintPopupSurfaceShadow(canvas, pane, surface);
  PaintPopupSurface(canvas, pane, surface);
}

bool AuxDownloadsShelf::DoesIntersectRect(const views::View* target,
                                          const gfx::Rect& rect) const {
  // The shadow margin overlaps the footer; only the card takes the pointer.
  return card_->bounds().Intersects(rect);
}

void AuxDownloadsShelf::WatchForDismissal() {
  if (outside_press_) return;
  // AppKit sees presses over web contents, the window drag area and other
  // windows before dispatch. The original event always goes to its target.
  outside_press_ = std::make_unique<MouseDownMonitor>(
      base::BindRepeating(&AuxDownloadsShelf::OnPress, weak_factory_.GetWeakPtr()),
      MouseDownMonitor::Buttons::kAll);
}

void AuxDownloadsShelf::OnPress(gfx::NativeWindow window,
                                const gfx::Point& screen) {
  if (dragging_ || menu_) return;
  if (GetWidget() && window == GetWidget()->GetNativeWindow()) {
    auto hit = [&screen](views::View* view) {
      if (!view || !view->IsDrawn()) return false;
      gfx::Point local = screen;
      views::View::ConvertPointFromScreen(view, &local);
      return view->HitTestPoint(local);
    };
    if (hit(anchor_.view()) || (shown_ && hit(card_))) return;
  }
  Hide();
}

void AuxDownloadsShelf::Show(bool expanded) {
  arrival_.Stop();
  SyncObservedManagers();
  EnsureHistoryInitialized();
  expanded_ = expanded;
  if (shown_) {
    // A toggle uses the same bottom-anchored glide as newly arrived history.
    // If all the rows already fit, leave them and their animations in place.
    Relist();
    return;
  }
  listed_.clear();
  CheckDisk();
  disk_check_.Start(FROM_HERE, kDiskCheck, this, &AuxDownloadsShelf::CheckDisk);
  Rebuild();
  const bool was_visible = GetVisible();
  shown_ = true;
  WatchForDismissal();
  if (!footer_tip_suppression_) {
    if (views::View* anchor = anchor_.view()) {
      footer_tip_suppression_.emplace(anchor->parent() ? *anchor->parent()
                                                       : *anchor);
    }
  }
  SetVisible(true);
  Place();
  // When reversing a dismissal, start from the current presentation.
  const bool move = Animates();
  if (!was_visible) {
    layer()->SetTransform(ShelfTransform(*this, anchor_.view(), 0.94f));
    layer()->SetOpacity(0.f);
  }
  views::AnimationBuilder()
      .SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET)
      .Once()
      .SetDuration(move ? kOpen : kFadeOnly)
      .SetTransform(layer(), gfx::Transform(), gfx::Tween::ACCEL_20_DECEL_100)
      .SetOpacity(layer(), 1.f, gfx::Tween::LINEAR_OUT_SLOW_IN);
}

void AuxDownloadsShelf::Hide() {
  outside_press_.reset();
  arrival_.Stop();
  leave_.Stop();
  if (!shown_) return;
  relist_pending_ = false;
  height_animation_.Stop();
  listed_.clear();
  showing_placeholder_ = false;
  shown_ = false;
  expanded_ = false;
  progress_.Stop();
  disk_check_.Stop();
  // Free the click target now. Only the completed exit retires the layer,
  // so reversing mid-animation cannot hide a freshly reopened shelf.
  SetCanProcessEventsWithinSubtree(false);
  const bool move = Animates();
  const auto below = ShelfTransform(*this, anchor_.view(), 0.962f);
  views::AnimationBuilder()
      .SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET)
      .OnEnded(base::BindOnce(
          [](base::WeakPtr<AuxDownloadsShelf> shelf) {
            if (shelf && !shelf->shown_) {
              shelf->SetVisible(false);
              shelf->footer_tip_suppression_.reset();
            }
          },
          weak_factory_.GetWeakPtr()))
      .Once()
      .SetDuration(move ? kClose : kFadeOnly)
      .SetTransform(layer(), below, gfx::Tween::ACCEL_30_DECEL_20_85)
      .SetOpacity(layer(), 0.f, gfx::Tween::EASE_OUT);
}

void AuxDownloadsShelf::Rebuild() {
  SetCanProcessEventsWithinSubtree(true);
  card_->RemoveAllChildViews();
  card_->AddChildView(Heading(base::BindRepeating(
                                         [](base::WeakPtr<AuxDownloadsShelf> shelf) {
                                           if (!shelf || !shelf->browser_view_) return;
                                           chrome::ExecuteCommand(shelf->browser_view_->browser(),
                                                                  IDC_SHOW_DOWNLOADS);
                                           shelf->Hide();
                                         },
                                         weak_factory_.GetWeakPtr())));
  const auto items = CollectRecent(expanded_ ? kExpandedCount : kPeekCount);
  listed_ = GuidsOf(items);
  showing_placeholder_ =
      ShouldShowDownloadHistoryPlaceholder(!items.empty(), IsHistoryPending());
  bool in_progress = false;
  for (download::DownloadItem* item : items) {
    in_progress |= item->GetState() == download::DownloadItem::IN_PROGRESS;
    auto* row = card_->AddChildView(std::make_unique<DownloadRow>(
        *item, card_color_, base::BindRepeating(
                   [](base::WeakPtr<AuxDownloadsShelf> shelf, std::string guid, RowAction action,
                      gfx::Rect at) {
                     auto* item = shelf ? shelf->FindDownload(guid) : nullptr;
                     if (!item || !shelf->browser_view_) return;
                     if (action == RowAction::kMenu) {
                       shelf->RunRowMenu(guid, at);
                       return;
                     }
                     if (action == RowAction::kDrag) {
                       shelf->DragOut(*item, at.origin());
                       return;
                     }
                     // A held download is kept or deleted on the downloads page.
                     if (action == RowAction::kOpen && IsDangerous(*item)) {
                       chrome::ExecuteCommand(shelf->browser_view_->browser(), IDC_SHOW_DOWNLOADS);
                     } else if (action == RowAction::kReveal ||
                                item->GetState() != download::DownloadItem::COMPLETE) {
                       if (item->CanShowInFolder()) {
                         item->ShowDownloadInShell();
                       } else {
                         chrome::ExecuteCommand(shelf->browser_view_->browser(),
                                                IDC_SHOW_DOWNLOADS);
                       }
                     } else {
                       item->OpenDownload();
                     }
                     shelf->Hide();
                   },
                   weak_factory_.GetWeakPtr())));
    MaybeCelebrateAndLoadPicture(*item, row, item == items.front());
  }
  if (items.empty()) {
    card_->AddChildView(showing_placeholder_ ? PlaceholderRow() : EmptyRow());
  }
  if (showing_placeholder_) {
    card_->GetViewAccessibility().SetLiveRegionContainer(
        views::ViewAccessibility::LiveRegionStatus::kPolite);
  } else {
    card_->GetViewAccessibility().RemoveLiveRegionContainer();
  }
  // Progress follows while something is still downloading.
  if (in_progress && !progress_.IsRunning()) {
    progress_.Start(FROM_HERE, base::Seconds(1), this, &AuxDownloadsShelf::Tick);
  } else if (!in_progress) {
    progress_.Stop();
  }
}

void AuxDownloadsShelf::MaybeCelebrateAndLoadPicture(download::DownloadItem& item,
                                                     views::View* row_view,
                                                     bool is_first) {
  auto* row = views::AsViewClass<DownloadRow>(row_view);
  if (!row || item.GetState() != download::DownloadItem::COMPLETE) {
    return;
  }
  if (is_first && base::Time::Now() - item.GetEndTime() < base::Minutes(1) &&
      celebrated_ != item.GetGuid()) {
    celebrated_ = item.GetGuid();
    row->Celebrate();
  }
  // The picture stays on the download even if the card closes while Quick
  // Look works; one that fails is asked for again the next time it opens.
  if (row->shows_picture() && !item.GetTargetFilePath().empty()) {
    AuxDownloadPicture::Load(
        item, base::BindOnce(&LoadAuxDownloadThumbnail, item.GetTargetFilePath(), kThumb),
        base::BindOnce(
            [](base::WeakPtr<AuxDownloadsShelf> shelf, std::string guid, const gfx::ImageSkia& picture) {
              if (shelf) shelf->ShowPicture(guid, picture);
            },
            weak_factory_.GetWeakPtr(), item.GetGuid()));
  }
}

bool AuxDownloadsShelf::Relist() {
  // The rows hold still while one of them is being dragged out.
  if (dragging_) return false;
  SyncObservedManagers();
  const auto items = CollectRecent(expanded_ ? kExpandedCount : kPeekCount);
  const bool want_placeholder =
      ShouldShowDownloadHistoryPlaceholder(!items.empty(), IsHistoryPending());
  if (GuidsOf(items) == listed_ && want_placeholder == showing_placeholder_) {
    return false;
  }
  const bool leaving_placeholder = showing_placeholder_ && !want_placeholder;
  const std::vector<std::string> old_listed = listed_;
  const int old_card_height =
      height_animation_.is_animating()
          ? gfx::Tween::IntValueBetween(
                gfx::Tween::CalculateValue(gfx::Tween::EASE_OUT,
                                           height_animation_.GetCurrentValue()),
                height_from_, height_to_)
          : card_->height();
  height_animation_.Stop();
  // The item set changed (or deferred history finished loading): rebuild rows.
  Rebuild();
  const int target_card_height = TargetCardHeight();
  const bool animate_transition = Animates() && GetVisible();
  if (animate_transition && old_card_height > 0 && target_card_height > 0 &&
      old_card_height != target_card_height) {
    // Pin the bottom edge above the footer and glide only the top edge via
    // height_animation_ so the blur veil never dips into the footer or fights
    // an in-flight open slide.
    height_from_ = old_card_height;
    height_to_ = target_card_height;
    height_animation_.SetDuration(kSlide);
    Place(height_from_);
    height_animation_.Start();
  } else {
    Place();
  }
  if (animate_transition) {
    // Fade only newly arrived content rows (never Heading / Show all at child 0).
    for (size_t i = 1; i < card_->children().size(); ++i) {
      views::View* child = card_->children()[i];
      bool fade_in = leaving_placeholder;
      if (auto* row = views::AsViewClass<DownloadRow>(child)) {
        fade_in = leaving_placeholder ||
                  !std::ranges::contains(old_listed, row->guid());
      }
      if (!fade_in) {
        continue;
      }
      if (!child->layer()) {
        child->SetPaintToLayer();
        child->layer()->SetFillsBoundsOpaquely(false);
      }
      child->layer()->GetAnimator()->StopAnimating();
      child->layer()->SetOpacity(0.f);
      ui::ScopedLayerAnimationSettings fade(child->layer()->GetAnimator());
      fade.SetTransitionDuration(kSlide);
      fade.SetTweenType(gfx::Tween::EASE_OUT);
      fade.SetPreemptionStrategy(
          ui::LayerAnimator::IMMEDIATELY_ANIMATE_TO_NEW_TARGET);
      child->layer()->SetOpacity(1.f);
    }
  }
  return true;
}

void AuxDownloadsShelf::OnManagerInitialized(content::DownloadManager* manager) {
  if (syncing_managers_ || !shown_) {
    return;
  }
  CheckDisk();
  Relist();
}

void AuxDownloadsShelf::OnManagerGoingDown(content::DownloadManager* manager) {
  if (downloads_ && downloads_->GetManager() == manager) {
    downloads_.reset();
  }
  if (original_downloads_ && original_downloads_->GetManager() == manager) {
    original_downloads_.reset();
  }
}

void AuxDownloadsShelf::OnDownloadCreated(content::DownloadManager* manager,
                                          download::DownloadItem* item) {
  if (!shown_) {
    return;
  }
  if (!ShouldRelistOnDownloadCreated(manager && manager->IsManagerInitialized(),
                                     item->GetState())) {
    return;
  }
  ScheduleRelist();
}

void AuxDownloadsShelf::OnDownloadUpdated(content::DownloadManager* manager,
                                          download::DownloadItem* item) {
  if (item->GetFileExternallyRemoved()) AuxDownloadPicture::Drop(*item);
  if (!shown_) return;
  const bool eligible = IsDownloadEligibleForShelf(*item);
  const bool in_list = std::ranges::contains(listed_, item->GetGuid());
  // Rebuild only when membership changes (added/removed); state, filename, and
  // target-path changes update the existing row in place so hover never drops.
  if (eligible != in_list && Relist()) return;
  if (!in_list) return;
  for (views::View* child : card_->children()) {
    if (auto* row = views::AsViewClass<DownloadRow>(child); row && row->guid() == item->GetGuid()) {
      row->Update(*item);
      MaybeCelebrateAndLoadPicture(*item, row,
                                   !listed_.empty() && listed_.front() == item->GetGuid());
      if (item->GetState() == download::DownloadItem::IN_PROGRESS && !progress_.IsRunning()) {
        progress_.Start(FROM_HERE, base::Seconds(1), this, &AuxDownloadsShelf::Tick);
      }
      break;
    }
  }
}

void AuxDownloadsShelf::OnDownloadRemoved(content::DownloadManager* manager,
                                          download::DownloadItem* item) {
  // Removed from history elsewhere (the downloads page, another window): it
  // leaves the manager's list just after this, so the rows follow then.
  if (shown_) {
    ScheduleRelist();
  }
}

void AuxDownloadsShelf::OnDownloadDestroyed(content::DownloadManager* manager,
                                            download::DownloadItem* item) {
  if (shown_) {
    ScheduleRelist();
  }
}

void AuxDownloadsShelf::CheckDisk() {
  if (auto* manager = downloads_ ? downloads_->GetManager() : nullptr) {
    manager->CheckForHistoryFilesRemoval();
  }
  if (auto* manager =
          original_downloads_ ? original_downloads_->GetManager() : nullptr) {
    manager->CheckForHistoryFilesRemoval();
  }
}

void AuxDownloadsShelf::Tick() {
  if (!shown_) return;
  if (Relist()) return;
  // The same rows: only the words under each name and the line move.
  const auto items = CollectRecent(expanded_ ? kExpandedCount : kPeekCount);
  for (views::View* child : card_->children()) {
    auto* row = views::AsViewClass<DownloadRow>(child);
    if (!row) continue;
    const auto item = std::ranges::find(items, row->guid(), &download::DownloadItem::GetGuid);
    if (item != items.end()) row->Update(**item);
  }
}

void AuxDownloadsShelf::AnimationProgressed(const gfx::Animation* animation) {
  if (animation != &height_animation_) return;
  const double eased =
      gfx::Tween::CalculateValue(gfx::Tween::EASE_OUT, animation->GetCurrentValue());
  Place(gfx::Tween::IntValueBetween(eased, height_from_, height_to_));
}

void AuxDownloadsShelf::AnimationEnded(const gfx::Animation* animation) {
  if (animation != &height_animation_) return;
  Place();
}

int AuxDownloadsShelf::TargetCardHeight() const {
  const views::View* anchor = anchor_.view();
  const views::View* region = parent();
  if (!anchor || !region) return 0;
  const views::View* footer = anchor;
  while (footer->parent() && footer->parent() != region) footer = footer->parent();
  const int left = std::max(footer->x(), frame_metrics::Gutter());
  const int right = std::min(footer->bounds().right(), region->width() - frame_metrics::Gutter());
  return card_->GetHeightForWidth(std::max(0, right - left));
}

void AuxDownloadsShelf::Place(std::optional<int> override_card_height) {
  views::View* anchor = anchor_.view();
  views::View* region = parent();
  if (!anchor || !region) return;
  // A card attached to the top edge of its download control (its ancestor
  // that is the sidebar's own child), inset like the sidebar's rows.
  views::View* footer = anchor;
  while (footer->parent() && footer->parent() != region) footer = footer->parent();
  const int left = std::max(footer->x(), frame_metrics::Gutter());
  const int right = std::min(footer->bounds().right(), region->width() - frame_metrics::Gutter());
  const int width = std::max(0, right - left);
  const int height = override_card_height.value_or(card_->GetHeightForWidth(width));
  gfx::Rect card(left, 0, width, height);
  // Over the media player when it shows, rather than over its controls.
  int top = views::View::ConvertPointToTarget(anchor, region, gfx::Point()).y();
  for (views::View* child : region->children()) {
    if (auto* player = views::AsViewClass<AuxMediaPlayer>(child); player && player->GetVisible())
      top = std::min(top, player->y() - kFooterGap);
  }
  card.set_y(std::max(ShadowMargin().top(), top - card.height()));
  // The shelf and its footer share one outline. Keep row layout and hit
  // testing confined to the card. A player between them keeps its own pane.
  const int bottom = views::View::ConvertPointToTarget(
      anchor, region, anchor->GetLocalBounds().bottom_left()).y();
  const int extent = top == card.bottom() && top == bottom - anchor->height()
                         ? std::min(anchor->height() + kPopupInset,
                                    region->height() - top)
                         : 0;
  auto insets = ShadowMargin();
  insets.set_bottom(insets.bottom() + std::max(0, extent));
  if (GetInsets() != insets) SetBorder(views::CreateEmptyBorder(insets));
  gfx::Rect bounds = card;
  bounds.Inset(-insets);
  SetBoundsRect(bounds);
  // The blur keeps to the card as the card changes size.
  BlurBehindCard(*this);
  // Keep the real footer controls above the blur, with their normal targets.
  const auto index = region->GetIndexOf(footer);
  const auto current = region->GetIndexOf(this);
  if (index && current && *current + 1 != *index)
    region->ReorderChildView(this, *index - (*current < *index ? 1 : 0));
}

void AuxDownloadsShelf::ShowPicture(const std::string& guid, const gfx::ImageSkia& picture) {
  if (picture.isNull()) return;
  for (views::View* child : card_->children()) {
    if (auto* row = views::AsViewClass<DownloadRow>(child); row && row->guid() == guid)
      row->ShowThumbnail(picture);
  }
}

BEGIN_METADATA(AuxDownloadsShelf)
END_METADATA
}  // namespace aux
