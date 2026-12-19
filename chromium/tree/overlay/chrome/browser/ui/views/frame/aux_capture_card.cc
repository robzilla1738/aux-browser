// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_capture_card.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/hash/hash.h"
#include "base/i18n/number_formatting.h"
#include "base/i18n/rtl.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/ref_counted.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/numerics/byte_conversions.h"
#include "base/numerics/safe_conversions.h"
#include "base/path_service.h"
#include "base/scoped_observation.h"
#include "base/strings/stringprintf.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/download/download_prefs.h"
#include "chrome/browser/platform_util.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/select_file_policy/chrome_select_file_policy.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/views/frame/aux_capture_style.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_element_popout.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_mouse_down_monitor.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_smart_copy.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/themed_background.h"
#include "chrome/common/chrome_paths.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "skia/ext/image_operations.h"
#include "third_party/skia/include/codec/SkCodec.h"
#include "third_party/skia/include/codec/SkPngRustDecoder.h"
#include "third_party/skia/include/core/SkCanvas.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkStream.h"
#include "third_party/zlib/zlib.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/accelerators/accelerator_manager.h"
#include "ui/base/cursor/cursor.h"
#include "ui/base/cursor/mojom/cursor_type.mojom-shared.h"
#include "ui/base/dragdrop/drag_drop_types.h"
#include "ui/base/dragdrop/os_exchange_data.h"
#include "ui/base/dragdrop/os_exchange_data_provider.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/layer.h"
#include "ui/events/event.h"
#include "ui/events/event_handler.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size_f.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/image/image_skia_rep.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/native_theme/native_theme.h"
#include "ui/shell_dialogs/select_file_dialog.h"
#include "ui/shell_dialogs/selected_file_info.h"
#include "ui/strings/grit/ui_strings.h"
#include "ui/views/animation/animation_builder.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/controls/label.h"
#include "ui/views/drag_controller.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"

namespace aux {
namespace {

#include "chrome/browser/ui/views/frame/aux_capture_card_icons.inc"

using capture_style::Backdrop;
using capture_style::Background;
using capture_style::Style;

// The browser window's one card, by this name on its widget.
constexpr char kCardKey[] = "AuxCaptureCard";

// The card's width in a window with room for it; in a narrower one it
// narrows with the page, to no less than kMinWidth.
constexpr int kWidth = 288;
constexpr int kMinWidth = 216;
// The pane's own inset round the picture (matching PopupRowRadius for
// concentric top corners), and the looser gap separating the preview, styles
// and footer so each section reads as its own group.
constexpr int kInset = kPopupInset;
constexpr int kSectionGap = 8;
// The picture, at most this many points: the whole width of the widest card,
// and the top of a tall page.
constexpr int kPictureWidth = kWidth - 2 * kInset;
constexpr int kPictureHeight = 176;
constexpr float kThumbnailScale = 2.f;
// The preview in pixels: as wide as the widest card's picture, and as tall.
constexpr int kPreviewPixels =
    static_cast<int>(kPictureWidth * kThumbnailScale);
constexpr int kPreviewRows = static_cast<int>(kPictureHeight * kThumbnailScale);
// Every control on the card: the footer's buttons and the styles' swatches.
constexpr int kButton = 28;
constexpr int kGap = 2;
constexpr int kGlyph = 16;
// Rings, all one weight in the Space's accent: the keyboard's round a control,
// on its edge; and the chosen style's round its swatch. On a swatch the two
// are concentric, kRingGap apart and from the swatch, so either reads alone
// and both together, and neither leaves the control.
constexpr float kRing = 1.5f;
constexpr float kRingGap = 1.f;
constexpr int kSwatch = static_cast<int>(kButton - 4 * kRing - 4 * kRingGap);
// The footer's words from the card's leading edge, in line with the swatches
// above them; and the room they keep beside the buttons. With less, they go
// above the buttons.
constexpr int kTextLead = (kButton - kSwatch) / 2;
constexpr int kFooterText = 120;
// From the page's edges.
constexpr int kPageEdge = 12;
// The Space's light for a Space background is drawn this many pixels on its
// long side, then scaled to the room: it is soft light, with nothing finer.
// The preview's, a few hundred pixels across, needs less.
constexpr int kSpaceTile = 1024;
constexpr int kPreviewSpaceTile = 512;
// Motion: hover wells, the chosen ring, the preview's crossfade, action
// confirmations, and the styles' reveal, as Aux's other popups ease theirs.
constexpr base::TimeDelta kHover = base::Milliseconds(150);
constexpr base::TimeDelta kChoose = base::Milliseconds(180);
constexpr base::TimeDelta kCrossfade = base::Milliseconds(160);
constexpr base::TimeDelta kConfirmIn = base::Milliseconds(200);
constexpr base::TimeDelta kConfirmOut = base::Milliseconds(180);
constexpr base::TimeDelta kCopyConfirmHold = base::Milliseconds(1500);
constexpr base::TimeDelta kSaveConfirmHold = base::Milliseconds(950);
// The swatches are one radio group: one Tab stop, arrows between them.
constexpr int kSwatchGroup = 1;

// Motion, unless the system asks for less.
bool Animates() {
  return gfx::Animation::ShouldRenderRichAnimation() &&
         !gfx::Animation::PrefersReducedMotion();
}

// Eases `animation` in or out; with reduced motion it is simply there or not.
void Ease(gfx::SlideAnimation& animation, bool shown) {
  if (!Animates())
    animation.Reset(shown ? 1 : 0);
  else if (shown)
    animation.Show();
  else
    animation.Hide();
}

// `color`, `amount` of the way in.
SkColor Faded(SkColor color, double amount) {
  return SkColorSetA(color,
                     base::ClampRound<U8CPU>(SkColorGetA(color) * amount));
}

// The PNG with the pHYs chunk macOS screenshots carry: `scale` pixels to the
// point, at 72 points to the inch. With it, Preview, Pages and Keynote place
// a Retina picture at the size it had on screen. One copy, made at its size.
std::vector<uint8_t> WithDensity(base::span<const uint8_t> png, float scale) {
  constexpr size_t kSignature = 8;
  constexpr size_t kHeader = kSignature + 4 + 4 + 13 + 4;  // IHDR, whole.
  if (scale <= 1.f || png.size() < kHeader)
    return std::vector<uint8_t>(png.begin(), png.end());
  const uint32_t per_meter =
      base::saturated_cast<uint32_t>(scale * 72.f / 0.0254f + 0.5f);
  std::array<uint8_t, 4 + 4 + 9 + 4> chunk = {};
  base::span<uint8_t> out(chunk);
  out.subspan<0, 4>().copy_from(base::U32ToBigEndian(9));
  out.subspan<4, 4>().copy_from(base::as_byte_span(std::string_view("pHYs")));
  out.subspan<8, 4>().copy_from(base::U32ToBigEndian(per_meter));
  out.subspan<12, 4>().copy_from(base::U32ToBigEndian(per_meter));
  out[16] = 1;  // The unit is the meter.
  const uint32_t crc = static_cast<uint32_t>(
      crc32(0, out.subspan<4, 4 + 9>().data(), 4 + 9));
  out.subspan<17, 4>().copy_from(base::U32ToBigEndian(crc));
  std::vector<uint8_t> dense;
  dense.reserve(png.size() + chunk.size());
  dense.insert(dense.end(), png.begin(), png.begin() + kHeader);
  dense.insert(dense.end(), chunk.begin(), chunk.end());
  dense.insert(dense.end(), png.begin() + kHeader, png.end());
  return dense;
}

// How much the card's copy shrinks a picture `width` pixels wide: to the
// card's width, never larger than the picture itself.
double Shrink(int width) {
  return std::min(1.0, double(kPreviewPixels) / std::max(1, width));
}

// The rows of a picture `pixels` big the card's copy keeps: as many as the
// preview shows in any style, whose room makes the picture smaller in it, up
// to the most room a style has (capture_style::kMostPadding).
int ThumbnailRows(const gfx::Size& pixels, float scale) {
  const int widest =
      pixels.width() +
      2 * base::ClampRound(capture_style::kMostPadding * scale);
  return std::min(pixels.height(),
                  base::ClampCeil(kPreviewRows / Shrink(widest)) + 1);
}

// The card's copy: the picture's top across the card's width, its first
// `rows` rows. `picture` may be only those rows of a tall page.
SkBitmap Thumbnail(const SkBitmap& picture, int rows) {
  if (picture.drawsNothing()) return SkBitmap();
  const double shrink = Shrink(picture.width());
  const int width = std::max(1, int(picture.width() * shrink + 0.5));
  const int height = std::max(1, int(picture.height() * shrink + 0.5));
  return skia::ImageOperations::Resize(
      picture, skia::ImageOperations::RESIZE_GOOD, width, height,
      SkIRect::MakeWH(width,
                      std::clamp(base::ClampCeil(rows * shrink), 1, height)));
}

// The card's copy straight from the PNG, decoding only the rows it keeps: a
// tall page's top, not the whole page.
SkBitmap ThumbnailFromPng(base::span<const uint8_t> png,
                          const gfx::Size& pixels,
                          float scale) {
  SkCodec::Result result;
  std::unique_ptr<SkCodec> codec = SkPngRustDecoder::Decode(
      std::make_unique<SkMemoryStream>(png.data(), png.size(),
                                       /*copyData=*/false),
      &result);
  if (!codec || result != SkCodec::kSuccess ||
      codec->dimensions() != SkISize::Make(pixels.width(), pixels.height())) {
    return SkBitmap();
  }
  const int rows = ThumbnailRows(pixels, scale);
  SkImageInfo info = codec->getInfo().makeColorType(kN32_SkColorType);
  if (info.alphaType() == kUnpremul_SkAlphaType)
    info = info.makeAlphaType(kPremul_SkAlphaType);
  SkBitmap top;
  if (!top.tryAllocPixels(info.makeWH(pixels.width(), rows))) return SkBitmap();
  const SkIRect subset = SkIRect::MakeWH(pixels.width(), rows);
  SkCodec::Options options;
  options.fSubset = &subset;
  if (codec->startIncrementalDecode(info, top.getPixels(), top.rowBytes(),
                                    &options) != SkCodec::kSuccess ||
      codec->incrementalDecode() != SkCodec::kSuccess) {
    return SkBitmap();
  }
  return Thumbnail(top, rows);
}

gfx::Size PngSize(base::span<const uint8_t> png) {
  // The width and height lead IHDR, right after the signature.
  if (png.size() < 24) return gfx::Size();
  return gfx::Size(
      base::saturated_cast<int>(base::U32FromBigEndian(png.subspan<16, 4>())),
      base::saturated_cast<int>(base::U32FromBigEndian(png.subspan<20, 4>())));
}

bool IsDark(const views::View& view) {
  return view.GetWidget() && view.GetWidget()->GetColorMode() ==
                                 ui::ColorProviderKey::ColorMode::kDark;
}

// The Space's theme as its window shows it, read on the UI thread where the
// theme is, and drawn on any thread: the shade, and its Aura's light when it
// has one.
struct SpaceLook {
  SkColor shade = SK_ColorWHITE;
  std::optional<aux_theme::Backdrop> backdrop;
  bool dark = false;
  bool mirrored = false;
};

SpaceLook LookOf(BrowserView& view) {
  SpaceLook look;
  if (const ui::ColorProvider* colors = view.GetColorProvider())
    look.shade = SkColorSetA(colors->GetColor(kColorToolbar), SK_AlphaOPAQUE);
  look.dark = IsDark(view);
  look.mirrored = base::i18n::IsRTL();
  // As the window: Increase Contrast keeps the flat shade.
  if (view.GetNativeTheme()->preferred_contrast() !=
      ui::NativeTheme::PreferredContrast::kMore) {
    look.backdrop = aux_theme::GetBackdrop(
        view.GetProfile(),
        AuxOrganizationWindowController::ThemeSpaceIdFor(view.browser()),
        look.dark);
    if (look.backdrop && look.backdrop->colors.size() < 2)
      look.backdrop.reset();
  }
  return look;
}

// The Space's light, `longest` pixels on the long side of `shape`; none for a
// flat shade, which the room's fill paints itself.
SkBitmap SpaceLight(const SpaceLook& look, const gfx::Size& shape, int longest) {
  if (!look.backdrop || shape.IsEmpty()) return SkBitmap();
  const float fit = float(longest) / std::max(shape.width(), shape.height());
  const gfx::Size size(std::max(1, base::ClampRound(shape.width() * fit)),
                       std::max(1, base::ClampRound(shape.height() * fit)));
  gfx::Canvas canvas(size, /*image_scale=*/1.f, /*is_opaque=*/true);
  canvas.DrawColor(look.shade);
  ThemedBackground::PaintAura(&canvas, gfx::RectF(gfx::SizeF(size)),
                              look.backdrop->colors, look.backdrop->aura,
                              look.dark, look.mirrored,
                              ThemedBackground::AuraLayout::kTile);
  return canvas.GetBitmap();
}

// What fills the room of a picture `framed` pixels big in `style`.
capture_style::Fill FillFor(const SpaceLook& look,
                            const Style& style,
                            const gfx::Size& framed,
                            int longest) {
  return capture_style::FillOf(style, look.shade,
                               style.background == Background::kSpace
                                   ? SpaceLight(look, framed, longest)
                                   : SkBitmap());
}

// Set once a style the card started making is no longer wanted: a later one
// was chosen, or the card went.
using CancelFlag = base::RefCountedData<std::atomic<bool>>;

// The capture's pixels, for framing in the card's styles. Used on the card's
// render sequence alone, which decodes them from the PNG the first time a
// style needs them and keeps them for the next.
class Source final : public base::RefCountedThreadSafe<Source> {
 public:
  Source(SkBitmap bitmap, scoped_refptr<base::RefCountedBytes> png)
      : bitmap_(std::move(bitmap)), png_(std::move(png)) {}

  const SkBitmap& Pixels() {
    if (bitmap_.drawsNothing() && png_) {
      bitmap_ = gfx::PNGCodec::Decode(png_->as_vector());
      if (!bitmap_.drawsNothing()) {
        bitmap_.setImmutable();
        png_ = nullptr;
      }
    }
    return bitmap_;
  }

 private:
  friend class base::RefCountedThreadSafe<Source>;
  ~Source() = default;

  SkBitmap bitmap_;
  scoped_refptr<base::RefCountedBytes> png_;
};

// A style made at full size: what Copy, Save and a drag give. No `png` when
// it was no longer wanted, or couldn't be made (too big for memory).
struct Framed {
  scoped_refptr<base::RefCountedBytes> png;
  gfx::Size pixels;
};

// On the card's render sequence: the capture framed in `style` and encoded.
// Framing a full page and encoding it takes a good part of a second, so it
// never runs on the UI thread, and a style chosen since stops it between
// steps.
Framed MakeFramed(scoped_refptr<Source> source,
                  const Style& style,
                  const SpaceLook& look,
                  float scale,
                  scoped_refptr<CancelFlag> cancel) {
  const auto wanted = [&cancel] { return !cancel->data.load(); };
  if (!wanted()) return Framed();
  const SkBitmap& pixels = source->Pixels();
  if (pixels.drawsNothing() || !wanted()) return Framed();
  const gfx::Size size = capture_style::FramedSize(
      gfx::Size(pixels.width(), pixels.height()), style, scale);
  const SkBitmap framed = capture_style::Frame(
      pixels, style, FillFor(look, style, size, kSpaceTile), scale);
  if (framed.drawsNothing() || !wanted()) return Framed();
  auto encoded = gfx::PNGCodec::EncodeBGRASkBitmap(
      framed, /*discard_transparency=*/style.IsOpaque());
  if (!encoded) return Framed();
  return Framed{
      base::MakeRefCounted<base::RefCountedBytes>(WithDensity(*encoded, scale)),
      gfx::Size(framed.width(), framed.height())};
}

// `aux-capture-20261202-180602.png`, the name the Agent's capture gives too.
base::FilePath FileName() {
  base::Time::Exploded now;
  base::Time::Now().LocalExplode(&now);
  return base::FilePath::FromASCII(base::StringPrintf(
      "aux-capture-%04d%02d%02d-%02d%02d%02d.png", now.year, now.month,
      now.day_of_month, now.hour, now.minute, now.second));
}

// Off the UI thread: the picture in `folder` under `name`, not replacing a
// file already there. Empty if it couldn't be written.
base::FilePath WritePicture(base::FilePath folder,
                            base::FilePath name,
                            scoped_refptr<base::RefCountedBytes> png) {
  if (!base::CreateDirectory(folder)) return base::FilePath();
  const base::FilePath path = base::GetUniquePath(folder.Append(name));
  return !path.empty() && base::WriteFile(path, png->as_vector())
             ? path
             : base::FilePath();
}

// Off the UI thread: the picture at `path`, the file the person chose in the
// Save panel, which already asked before replacing one there. Empty if it
// couldn't be written.
base::FilePath WritePictureAt(base::FilePath path,
                              scoped_refptr<base::RefCountedBytes> png) {
  return base::CreateDirectory(path.DirName()) &&
                 base::WriteFile(path, png->as_vector())
             ? path
             : base::FilePath();
}

// The drag-out copies' folder in the temporary folder: one per user data
// folder, so one Aux never sweeps another's.
base::FilePath DragFolder() {
  base::FilePath temp, user_data;
  if (!base::GetTempDir(&temp) ||
      !base::PathService::Get(chrome::DIR_USER_DATA, &user_data)) {
    return base::FilePath();
  }
  return temp.AppendASCII(base::StringPrintf(
      "aux-capture-%08x", base::PersistentHash(user_data.value())));
}

// The drag-out copies' writes and the sweeps at startup and quit, in order on
// one sequence, each finished before quitting.
scoped_refptr<base::SequencedTaskRunner> DragFiles() {
  static base::NoDestructor<scoped_refptr<base::SequencedTaskRunner>> files(
      base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
           base::TaskShutdownBehavior::BLOCK_SHUTDOWN}));
  return *files;
}

// On DragFiles(): a copy to drag out, in a folder of its own. It stays for
// the rest of the run, as a page it was dropped on may read it at any time.
base::FilePath WriteDragFile(scoped_refptr<base::RefCountedBytes> png,
                             base::FilePath name) {
  const base::FilePath folder = DragFolder();
  base::FilePath own;
  if (folder.empty() || !base::CreateDirectory(folder) ||
      !base::CreateTemporaryDirInDir(folder, "drag", &own)) {
    return base::FilePath();
  }
  base::FilePath path = WritePicture(own, std::move(name), std::move(png));
  if (path.empty()) base::DeletePathRecursively(own);
  return path;
}

BrowserView* ViewOf(content::WebContents& page) {
  return BrowserView::GetBrowserViewForNativeWindow(
      page.GetTopLevelNativeWindow());
}

// A swatch's face: `fill` across it, at 2x.
gfx::ImageSkia SwatchFace(const capture_style::Fill& fill) {
  constexpr int kPixels = kSwatch * 2;
  SkBitmap face;
  if (!face.tryAllocN32Pixels(kPixels, kPixels)) return gfx::ImageSkia();
  face.eraseColor(SK_ColorTRANSPARENT);
  SkCanvas canvas(face);
  capture_style::PaintFill(canvas, SkRect::MakeIWH(kPixels, kPixels), fill);
  return gfx::ImageSkia::CreateFromBitmap(face, 2.f);
}

std::u16string SizeText(const gfx::Size& pixels) {
  return l10n_util::GetStringFUTF16(IDS_AUX_CAPTURE_SIZE,
                                    base::FormatNumber(pixels.width()),
                                    base::FormatNumber(pixels.height()));
}

// The styles the card offers, in order: the picture as captured, then each
// background in the room the defaults give it (capture_style::WithBackground).
struct Choice {
  int name;
  bool plain;
  Background background;
  Backdrop backdrop;
};
constexpr auto kChoices = std::to_array<Choice>({
    {IDS_AUX_CAPTURE_STYLE_PLAIN, true, Background::kNone, Backdrop::kMist},
    {IDS_AUX_CAPTURE_STYLE_TRANSPARENT, false, Background::kNone,
     Backdrop::kMist},
    {IDS_AUX_CAPTURE_STYLE_SPACE, false, Background::kSpace, Backdrop::kMist},
    {IDS_AUX_CAPTURE_STYLE_COLOR, false, Background::kColor, Backdrop::kMist},
    {IDS_AUX_CAPTURE_STYLE_MIST, false, Background::kBackdrop,
     Backdrop::kMist},
    {IDS_AUX_CAPTURE_STYLE_DUSK, false, Background::kBackdrop,
     Backdrop::kDusk},
    {IDS_AUX_CAPTURE_STYLE_SEA, false, Background::kBackdrop, Backdrop::kSea},
    {IDS_AUX_CAPTURE_STYLE_SAND, false, Background::kBackdrop,
     Backdrop::kSand},
});

// Show a focus ring when navigating by keyboard. Pointer interactions use the hovered state.
class CardContents final : public views::View {
  METADATA_HEADER(CardContents, views::View)

 public:
  CardContents() : watch_(*this) { AddPreTargetHandler(&watch_); }
  ~CardContents() override { RemovePreTargetHandler(&watch_); }

  // Whether `view` shows the keyboard's ring now. Tab and the arrows move
  // focus before any view sees their key, so a move they make counts too.
  bool ShowsRing(const views::View& view) const {
    if (!view.HasFocus()) return false;
    const views::FocusManager* focus = view.GetFocusManager();
    return keyboard_ ||
           (focus && focus->focus_change_reason() ==
                         views::FocusManager::FocusChangeReason::kFocusTraversal);
  }

  // The keyboard took focus to the card (⌘⌥⇧A), or the pointer pressed it.
  void SetKeyboard(bool keyboard) {
    if (keyboard_ == keyboard) return;
    keyboard_ = keyboard;
    views::FocusManager* focus = GetFocusManager();
    if (views::View* focused = focus ? focus->GetFocusedView() : nullptr)
      focused->SchedulePaint();
  }

 private:
  // Ahead of every view on the card: a key is the keyboard's, a press the
  // pointer's.
  class Watch final : public ui::EventHandler {
   public:
    explicit Watch(CardContents& card) : card_(card) {}

   private:
    void OnKeyEvent(ui::KeyEvent* event) override {
      if (event->type() == ui::EventType::kKeyPressed)
        card_->SetKeyboard(true);
    }
    void OnMouseEvent(ui::MouseEvent* event) override {
      if (event->type() == ui::EventType::kMousePressed)
        card_->SetKeyboard(false);
    }

    const raw_ref<CardContents> card_;
  };

  Watch watch_;
  bool keyboard_ = false;
};
BEGIN_METADATA(CardContents)
END_METADATA

// The keyboard's ring along the inside of `bounds`, a rounded rect with
// `radius` corners: on the control's own edge, so it is never clipped and
// never meets a neighbour.
void PaintKeyboardRing(gfx::Canvas* canvas,
                       const views::View& view,
                       gfx::RectF bounds,
                       float radius) {
  cc::PaintFlags ring;
  ring.setAntiAlias(true);
  ring.setStyle(cc::PaintFlags::kStroke_Style);
  ring.setStrokeWidth(kRing);
  ring.setColor(view.GetColorProvider()->GetColor(ui::kColorSysPrimary));
  bounds.Inset(kRing / 2);
  canvas->DrawRoundRect(bounds, radius - kRing / 2, ring);
}

// A glyph button of the pane: a row's quiet fill eases in under the pointer;
// a press, and what it opens while open, show the pressed fill at once, on
// the same corners. The keyboard's ring follows the fill's edge.
class IconButton final : public views::Button {
  METADATA_HEADER(IconButton, views::Button)

 public:
  IconButton(const CardContents& card,
             PressedCallback pressed,
             const gfx::VectorIcon& icon)
      : views::Button(std::move(pressed)),
        card_(card),
        icon_(&icon),
        confirm_(base::BindRepeating(&IconButton::SchedulePaint,
                                     base::Unretained(this)),
                 base::BindRepeating(&IconButton::ConfirmStateChanged,
                                     base::Unretained(this))) {
    SetPreferredSize(gfx::Size(kButton, kButton));
    SetFocusBehavior(FocusBehavior::ALWAYS);
    // The card draws its own ring, for the keyboard alone.
    SetInstallFocusRingOnFocus(false);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  PopupRowRadius());
    well_.SetSlideDuration(kHover);
    well_.SetTweenType(gfx::Tween::EASE_OUT);
  }

  void SetIcon(const gfx::VectorIcon& icon) {
    icon_ = &icon;
    SchedulePaint();
  }
  // Its name, in Aux's tip with `keys` when it answers to a key.
  void SetName(const std::u16string& name,
               std::optional<ui::Accelerator> keys = std::nullopt) {
    base_name_ = name;
    if (!confirm_.confirmed() || confirmed_name_.empty())
      GetViewAccessibility().SetName(name);
    if (ShortcutTip* tip = ShortcutTip::Get(*this))
      tip->SetLabel(name);
    else
      ShortcutTip::Install(*this, name);
    ShortcutTip::Get(*this)->SetKeys(keys);
  }
  // Shows a brief animated confirmation (e.g. checkmark) before settling back.
  void ShowConfirmed(const gfx::VectorIcon& icon,
                     base::TimeDelta hold,
                     std::u16string confirmed_name = {}) {
    confirmed_icon_ = &icon;
    confirmed_name_ = std::move(confirmed_name);
    confirm_.Trigger(hold, Animates());
  }
  void ClearConfirmed() { confirm_.Clear(); }
  // For a button that opens part of the card.
  void SetOpen(bool open) {
    open_ = open;
    if (open)
      GetViewAccessibility().SetIsExpanded();
    else
      GetViewAccessibility().SetIsCollapsed();
    SchedulePaint();
  }

 private:
  bool Held() const { return open_ || GetState() == STATE_PRESSED; }
  double Lit() const { return Held() ? 1 : well_.GetCurrentValue(); }
  void ConfirmStateChanged() {
    if (confirm_.confirmed() && !confirmed_name_.empty()) {
      GetViewAccessibility().SetName(confirmed_name_);
    } else if (!base_name_.empty()) {
      GetViewAccessibility().SetName(base_name_);
    }
  }
  void PaintGlyphScaled(gfx::Canvas* canvas,
                        const gfx::VectorIcon& icon,
                        SkColor ink,
                        double opacity,
                        float scale) {
    if (opacity <= 0.005 || scale <= 0.01f) return;
    gfx::ScopedCanvas scoped(canvas);
    if (opacity < 0.995) {
      canvas->SaveLayerAlpha(base::ClampRound<uint8_t>(opacity * 255.0));
    }
    if (std::abs(scale - 1.f) > 0.001f) {
      const gfx::PointF center = gfx::RectF(GetLocalBounds()).CenterPoint();
      canvas->sk_canvas()->translate(center.x(), center.y());
      canvas->sk_canvas()->scale(scale, scale);
      canvas->sk_canvas()->translate(-center.x(), -center.y());
    }
    canvas->DrawImageInt(gfx::CreateVectorIcon(icon, kGlyph, ink),
                         (width() - kGlyph) / 2, (height() - kGlyph) / 2);
  }

  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    Ease(well_, GetState() == STATE_HOVERED || GetState() == STATE_PRESSED);
    SchedulePaint();
  }
  void AnimationProgressed(const gfx::Animation* animation) override {
    if (animation != &well_)
      return views::Button::AnimationProgressed(animation);
    SchedulePaint();
  }
  void OnFocus() override {
    views::Button::OnFocus();
    SchedulePaint();
  }
  void OnBlur() override {
    views::Button::OnBlur();
    SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    const double lit = Lit();
    const CaptureConfirmState::Blend blend = confirm_.CurrentBlend();
    if (lit <= 0 && blend.well_alpha <= 0) return;
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    if (lit > 0) {
      flags.setColor(Held() ? surface.row_pressed : Faded(surface.row, lit));
      canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), PopupRowRadius(),
                            flags);
    }
    if (blend.well_alpha > 0 && GetColorProvider()) {
      const SkColor accent =
          GetColorProvider()->GetColor(ui::kColorSysPrimary);
      flags.setColor(Faded(SkColorSetA(accent, IsDark(*this) ? 0x26 : 0x1a),
                           blend.well_alpha));
      canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), PopupRowRadius(),
                            flags);
    }
  }
  // The glyph in the pane's second ink, brightening with the well; briefly
  // crossfades/scales to a Space-accented checkmark on action confirmation.
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const PopupSurface surface = GetPopupSurface(*this);
    const SkColor ink = color_utils::AlphaBlend(
        surface.text, surface.secondary, static_cast<float>(Lit()));
    const CaptureConfirmState::Blend blend = confirm_.CurrentBlend();
    if (!confirmed_icon_ || blend.confirmed_alpha <= 0.005) {
      PaintGlyphScaled(canvas, *icon_, ink, blend.base_alpha, blend.base_scale);
    } else {
      PaintGlyphScaled(canvas, *icon_, ink, blend.base_alpha, blend.base_scale);
      const SkColor accent = GetColorProvider()
                                 ? GetColorProvider()->GetColor(ui::kColorSysPrimary)
                                 : surface.text;
      const SkColor check_ink = color_utils::AlphaBlend(
          accent, surface.text, static_cast<float>(blend.confirmed_alpha));
      PaintGlyphScaled(canvas, *confirmed_icon_, check_ink,
                       blend.confirmed_alpha, blend.confirmed_scale);
    }
    if (card_->ShowsRing(*this)) {
      PaintKeyboardRing(canvas, *this, gfx::RectF(GetLocalBounds()),
                        PopupRowRadius());
    }
  }

  const raw_ref<const CardContents> card_;
  raw_ptr<const gfx::VectorIcon> icon_;
  raw_ptr<const gfx::VectorIcon> confirmed_icon_ = nullptr;
  std::u16string base_name_;
  std::u16string confirmed_name_;
  bool open_ = false;
  gfx::SlideAnimation well_{this};
  CaptureConfirmState confirm_;
};
BEGIN_METADATA(IconButton)
END_METADATA

// One of the card's styles: a circular swatch of what fills the picture's room,
// all one size and shape: a quiet slashed circle for the picture as captured,
// see-through checks for Transparent, and the fill for each backdrop. A subtle
// hairline separates dark fills from a dark card and yields to the Space accent
// ring when chosen, avoiding a double-ring bullseye.
class Swatch final : public views::Button {
  METADATA_HEADER(Swatch, views::Button)

 public:
  enum class Face { kPlain, kChecks, kFill };

  Swatch(const CardContents& card,
         PressedCallback pressed,
         const std::u16string& name,
         Face face,
         gfx::ImageSkia fill)
      : views::Button(std::move(pressed)),
        card_(card),
        face_(face),
        fill_(std::move(fill)) {
    SetPreferredSize(gfx::Size(kButton, kButton));
    SetFocusBehavior(FocusBehavior::ALWAYS);
    SetInstallFocusRingOnFocus(false);
    SetGroup(kSwatchGroup);
    views::InstallCircleHighlightPathGenerator(this);
    GetViewAccessibility().SetRole(ax::mojom::Role::kRadioButton);
    GetViewAccessibility().SetName(name);
    GetViewAccessibility().SetCheckedState(ax::mojom::CheckedState::kFalse);
    ShortcutTip::Install(*this, name);
    hover_.SetSlideDuration(kHover);
    hover_.SetTweenType(gfx::Tween::EASE_OUT);
    ring_.SetSlideDuration(kChoose);
    ring_.SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
  }

  bool chosen() const { return chosen_; }
  void SetChosen(bool chosen) {
    if (chosen_ == chosen) return;
    chosen_ = chosen;
    GetViewAccessibility().SetCheckedState(
        chosen ? ax::mojom::CheckedState::kTrue
               : ax::mojom::CheckedState::kFalse);
    Ease(ring_, chosen);
    SchedulePaint();
  }

 private:
  // views::View: Tab comes to the chosen swatch, the arrows go to the others.
  views::View* GetSelectedViewForGroup(int group) override {
    Views swatches;
    parent()->GetViewsInGroup(group, &swatches);
    const auto chosen = std::ranges::find_if(swatches, [](views::View* view) {
      return static_cast<Swatch*>(view)->chosen();
    });
    if (chosen != swatches.end()) return *chosen;
    return swatches.empty() ? nullptr : swatches.front().get();
  }
  bool IsGroupFocusTraversable() const override { return false; }
  // Return picks the focused style too, as Space does.
  KeyClickAction GetKeyClickActionForEvent(const ui::KeyEvent& event) override {
    return event.key_code() == ui::VKEY_RETURN
               ? KeyClickAction::kOnKeyPress
               : views::Button::GetKeyClickActionForEvent(event);
  }

  void StateChanged(ButtonState old_state) override {
    views::Button::StateChanged(old_state);
    Ease(hover_, GetState() == STATE_HOVERED || GetState() == STATE_PRESSED);
    SchedulePaint();
  }
  void AnimationProgressed(const gfx::Animation* animation) override {
    if (animation != &hover_ && animation != &ring_)
      return views::Button::AnimationProgressed(animation);
    SchedulePaint();
  }
  void OnFocus() override {
    views::Button::OnFocus();
    SchedulePaint();
  }
  void OnBlur() override {
    views::Button::OnBlur();
    SchedulePaint();
  }

  // The face's shape grown by `outset`, round the control's centre.
  SkPath Shape(float outset) const {
    const gfx::PointF center = gfx::RectF(GetLocalBounds()).CenterPoint();
    return SkPath::Circle(center.x(), center.y(), kSwatch / 2.f + outset);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    const PopupSurface surface = GetPopupSurface(*this);
    const SkColor card = SkColorSetA(
        GetColorProvider()->GetColor(ui::kColorBubbleBackground),
        SK_AlphaOPAQUE);
    const bool dark = color_utils::IsDark(card);
    const gfx::RectF face(gfx::RectF(GetLocalBounds()).CenterPoint() -
                              gfx::Vector2dF(kSwatch / 2.f, kSwatch / 2.f),
                          gfx::SizeF(kSwatch, kSwatch));
    {
      gfx::ScopedCanvas clip(canvas);
      canvas->ClipPath(Shape(0), /*do_anti_alias=*/true);
      switch (face_) {
        case Face::kPlain: {
          canvas->DrawColor(card);
          cc::PaintFlags slash;
          slash.setAntiAlias(true);
          slash.setStyle(cc::PaintFlags::kStroke_Style);
          slash.setStrokeWidth(1.25f);
          slash.setColor(SkColorSetA(surface.text, dark ? 0x80 : 0x73));
          const gfx::PointF center = face.CenterPoint();
          const float span = (kSwatch / 2.f - 0.5f) * 0.70710678f;
          canvas->DrawLine(gfx::PointF(center.x() - span, center.y() + span),
                           gfx::PointF(center.x() + span, center.y() - span),
                           slash);
          break;
        }
        case Face::kChecks:
          PaintChecks(canvas, face, card, surface.text, dark);
          break;
        case Face::kFill:
          canvas->DrawImageInt(fill_, 0, 0, fill_.width(), fill_.height(),
                               face.x(), face.y(), kSwatch, kSwatch,
                               /*filter=*/true);
          break;
      }
    }
    const double ring = ring_.GetCurrentValue();
    cc::PaintFlags line;
    line.setAntiAlias(true);
    line.setStyle(cc::PaintFlags::kStroke_Style);
    // Quiet hairline matching Settings' control line; fades out as the chosen
    // accent ring comes in so dark swatches never show a double-ring bullseye.
    // As captured keeps a subtle boundary since its fill matches the card.
    const SkAlpha edge_alpha = face_ == Face::kPlain ? (dark ? 0x47 : 0x38)
                                                     : (dark ? 0x2E : 0x24);
    const double edge_visibility =
        face_ == Face::kPlain ? (1.0 - 0.25 * ring) : (1.0 - ring);
    if (edge_visibility > 0) {
      line.setStrokeWidth(1);
      line.setColor(
          Faded(SkColorSetA(surface.text, edge_alpha), edge_visibility));
      canvas->DrawPath(Shape(-0.5f), line);
    }

    // A press shows at once; the pointer's ring gives way to the chosen one.
    const float ring_middle = kRingGap + kRing / 2;
    const double hover =
        (GetState() == STATE_PRESSED ? 1 : hover_.GetCurrentValue()) *
        (1 - ring);
    line.setStrokeWidth(kRing);
    if (hover > 0) {
      line.setColor(Faded(SkColorSetA(surface.text, 0x52), hover));
      canvas->DrawPath(Shape(ring_middle), line);
    }
    if (ring > 0) {
      // Settling outward into its place as it fades in.
      line.setColor(
          Faded(GetColorProvider()->GetColor(ui::kColorSysPrimary), ring));
      canvas->DrawPath(Shape(ring_middle - kRingGap * float(1 - ring)), line);
    }
    if (card_->ShowsRing(*this)) {
      line.setColor(GetColorProvider()->GetColor(ui::kColorSysPrimary));
      canvas->DrawPath(Shape(ring_middle + kRing + kRingGap), line);
    }
  }

  // Symmetrical 4x4 transparency grid aligned to the swatch face, quiet in
  // dark mode yet immediately readable against the card surface.
  static void PaintChecks(gfx::Canvas* canvas,
                          const gfx::RectF& face,
                          SkColor card,
                          SkColor ink,
                          bool dark) {
    constexpr int kCells = 4;
    const float cell = face.width() / kCells;
    const SkColor check = SkColorSetA(ink, dark ? 0x38 : 0x26);
    cc::PaintFlags paint;
    paint.setColor(card);
    canvas->DrawRect(face, paint);
    paint.setColor(check);
    for (int y = 0; y < kCells; ++y) {
      for (int x = y % 2; x < kCells; x += 2) {
        canvas->DrawRect(
            gfx::RectF(face.x() + x * cell, face.y() + y * cell, cell, cell),
            paint);
      }
    }
  }

  const raw_ref<const CardContents> card_;
  const Face face_;
  const gfx::ImageSkia fill_;
  bool chosen_ = false;
  gfx::SlideAnimation hover_{this};
  gfx::SlideAnimation ring_{this};
};
BEGIN_METADATA(Swatch)
END_METADATA

// The styles' row: the swatches from the leading edge, the gear at the
// trailing end. In a narrow card the swatches take two rows, split evenly,
// so nothing is cut off or crowded.
class StyleStrip final : public views::View {
  METADATA_HEADER(StyleStrip, views::View)

 public:
  void SetGear(views::View* gear) {
    gear_ = gear;
    PreferredSizeChanged();
  }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available) const override {
    const int width = available.width().is_bounded()
                          ? available.width().value()
                          : kPictureWidth;
    const int rows = Rows(width);
    return gfx::Size(width, rows * kButton + (rows - 1) * kGap);
  }

 private:
  int Swatches() const {
    return static_cast<int>(children().size()) - (gear_ ? 1 : 0);
  }
  // The rows the swatches need beside the gear in `width`.
  int Rows(int width) const {
    const int fit = std::max(1, (width - kButton) / (kButton + kGap));
    return std::max(1, (Swatches() + fit - 1) / fit);
  }

  void Layout(PassKey) override {
    const int rows = Rows(width());
    const int per_row = std::max(1, (Swatches() + rows - 1) / rows);
    int i = 0;
    for (views::View* child : children()) {
      if (child == gear_) continue;
      child->SetBounds((i % per_row) * (kButton + kGap),
                       (i / per_row) * (kButton + kGap), kButton, kButton);
      ++i;
    }
    if (gear_) gear_->SetBounds(width() - kButton, 0, kButton, kButton);
  }

  raw_ptr<views::View> gear_ = nullptr;
};
BEGIN_METADATA(StyleStrip)
END_METADATA

// The footer: what happened to the picture and its size, then the buttons at
// the trailing end. In a narrow card the words go above the buttons, so
// neither is cut short.
class Footer final : public views::View {
  METADATA_HEADER(Footer, views::View)

 public:
  Footer() {
    text_ = AddChildView(std::make_unique<views::View>());
    text_->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));
  }
  views::View* text() { return text_; }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available) const override {
    const int width = available.width().is_bounded()
                          ? available.width().value()
                          : kPictureWidth;
    const int text = text_->GetPreferredSize({}).height();
    return gfx::Size(width, Stacked(width) ? text + kSectionGap + kButton
                                           : std::max(kButton + 4, text));
  }

 private:
  int Buttons() const { return static_cast<int>(children().size()) - 1; }
  int ButtonsWidth() const {
    return Buttons() * kButton + std::max(0, Buttons() - 1) * kGap;
  }
  bool Stacked(int width) const {
    return width - kTextLead - ButtonsWidth() - kGap < kFooterText;
  }

  void Layout(PassKey) override {
    const bool stacked = Stacked(width());
    const int text = text_->GetPreferredSize({}).height();
    int x = width() - ButtonsWidth();
    const int y = stacked ? text + kSectionGap : (height() - kButton) / 2;
    for (views::View* child : children()) {
      if (child == text_) continue;
      child->SetBounds(x, y, kButton, kButton);
      x += kButton + kGap;
    }
    text_->SetBounds(kTextLead, stacked ? 0 : (height() - text) / 2,
                     stacked ? width() - kTextLead
                             : width() - ButtonsWidth() - kGap - kTextLead,
                     text);
  }

  raw_ptr<views::View> text_ = nullptr;
};
BEGIN_METADATA(Footer)
END_METADATA

// A line of the card in the pane's ink: its labels' or the quieter second
// lines'. Cut short, it shows the whole line as its tooltip.
class SurfaceLabel final : public views::Label {
  METADATA_HEADER(SurfaceLabel, views::Label)

 public:
  SurfaceLabel(const std::u16string& text, bool secondary)
      : views::Label(text,
                     views::style::CONTEXT_LABEL,
                     secondary ? views::style::STYLE_SECONDARY
                               : views::style::STYLE_PRIMARY),
        secondary_(secondary) {
    SetHorizontalAlignment(gfx::ALIGN_TO_HEAD);
    SetAutoColorReadabilityEnabled(false);
    SetSubpixelRenderingEnabled(false);
    SetElideBehavior(gfx::ELIDE_TAIL);
  }

 private:
  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    const PopupSurface surface = GetPopupSurface(*this);
    SetEnabledColor(secondary_ ? surface.secondary : surface.text);
  }

  const bool secondary_;
};
BEGIN_METADATA(SurfaceLabel)
END_METADATA

// The picture on the card, in rounded corners that nest in the pane's
// (PopupRowRadius). It has no edge of its own: the pane's is the card's one
// edge, and a hairline round the picture read as a second border. It is the
// drag handle: dragged out, it is the PNG file. Another
// style's picture crossfades in; the room it takes is the largest of the
// styles on show, so choosing one keeps the card still. In a narrow card it
// is drawn smaller.
class Picture final : public views::View, public views::AnimationDelegateViews {
  METADATA_HEADER(Picture, views::View)

 public:
  Picture(const gfx::ImageSkia& image, base::RepeatingClosure pressed)
      : views::AnimationDelegateViews(this),
        image_(image),
        box_(Shown(image)),
        pressed_(std::move(pressed)) {
    fade_.SetSlideDuration(kCrossfade);
    fade_.SetTweenType(gfx::Tween::EASE_IN_OUT);
    fade_.Reset(1);
    const std::u16string name = l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_DRAG);
    SetTooltipText(name);
    GetViewAccessibility().SetRole(ax::mojom::Role::kImage);
    GetViewAccessibility().SetName(name);
  }

  // The part of `image` the card shows: its top, at most kPictureHeight.
  static gfx::Size Shown(const gfx::ImageSkia& image) {
    return gfx::Size(image.width(), std::min(image.height(), kPictureHeight));
  }

  const gfx::ImageSkia& image() const { return image_; }
  // Where `point` falls on the picture, in the picture's own size: the drag
  // image's hot spot, so the picture leaves under the pointer.
  gfx::Vector2d DragOffset(const gfx::Point& point) const {
    const auto [place, fit] = Placed(image_);
    return gfx::Vector2d(
        std::clamp(base::ClampFloor((point.x() - place.x()) / fit), 0,
                   image_.width()),
        std::clamp(base::ClampFloor((point.y() - place.y()) / fit), 0,
                   image_.height()));
  }
  void SetImage(const gfx::ImageSkia& image) {
    if (image.BackedBySameObjectAs(image_)) return;
    if (Animates() && IsDrawn() && !image_.isNull()) {
      previous_ = image_;
      fade_.Reset(0);
      fade_.Show();
    } else {
      previous_ = gfx::ImageSkia();
      fade_.Reset(1);
    }
    image_ = image;
    SchedulePaint();
  }
  void SetBox(const gfx::Size& box) {
    if (box_ == box) return;
    box_ = box;
    PreferredSizeChanged();
  }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available) const override {
    if (!available.width().is_bounded()) return box_;
    const int width = available.width().value();
    return gfx::Size(width, base::ClampRound(box_.height() * Fit(width)));
  }

 private:
  float Fit(int width) const {
    return box_.width() > 0 ? std::min(1.f, float(width) / box_.width()) : 1.f;
  }
  // Where `image` is drawn, centred in the room, and at what scale.
  std::pair<gfx::Rect, float> Placed(const gfx::ImageSkia& image) const {
    const gfx::Size shown = Shown(image);
    const float fit = Fit(width());
    const gfx::Size size(base::ClampRound(shown.width() * fit),
                         base::ClampRound(shown.height() * fit));
    return {gfx::Rect((width() - size.width()) / 2,
                      (height() - size.height()) / 2, size.width(),
                      size.height()),
            fit};
  }

  ui::Cursor GetCursor(const ui::MouseEvent&) override {
    return ui::mojom::CursorType::kGrab;
  }
  // A press may become a drag: the file it drags out is written now.
  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (event.IsOnlyLeftMouseButton()) pressed_.Run();
    return false;
  }

  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation*) override { SchedulePaint(); }
  void AnimationEnded(const gfx::Animation*) override {
    previous_ = gfx::ImageSkia();
    SchedulePaint();
  }

  void OnPaint(gfx::Canvas* canvas) override {
    const double fade = fade_.GetCurrentValue();
    if (!previous_.isNull() && fade < 1)
      PaintImage(canvas, previous_, 1 - fade);
    PaintImage(canvas, image_, previous_.isNull() ? 1 : fade);
  }

  // `image`, centred in the room, `opacity` of the way in.
  void PaintImage(gfx::Canvas* canvas,
                  const gfx::ImageSkia& image,
                  double opacity) {
    if (image.isNull() || opacity <= 0) return;
    const gfx::Size shown = Shown(image);
    const gfx::Rect place = Placed(image).first;
    if (opacity < 1)
      canvas->SaveLayerAlpha(base::ClampRound<uint8_t>(opacity * 255));
    else
      canvas->Save();
    canvas->ClipPath(
        gfx::ContinuousRoundRectPath(gfx::RectF(place), PopupRowRadius()),
        /*do_anti_alias=*/true);
    canvas->DrawImageInt(image, 0, 0, shown.width(), shown.height(),
                         place.x(), place.y(), place.width(), place.height(),
                         /*filter=*/true);
    canvas->Restore();
  }

  gfx::ImageSkia image_;
  gfx::ImageSkia previous_;
  gfx::Size box_;
  gfx::SlideAnimation fade_{this};
  const base::RepeatingClosure pressed_;
};
BEGIN_METADATA(Picture)
END_METADATA

class CaptureCard final : public views::BubbleDialogDelegate,
                          public views::DragController,
                          public ui::SelectFileDialog::Listener,
                          public ui::AcceleratorTarget,
                          public content::WebContentsObserver,
                          public TabStripModelObserver {
 public:
  // `original`: the picture as captured. It shows at once in `defaults`, the
  // style Settings sets: its preview drawn small at once, the full picture
  // framed off the UI thread and copied once it is made.
  CaptureCard(BrowserView& view,
              content::WebContents& page,
              CapturedPicture original,
              const Style& defaults)
      : views::BubbleDialogDelegate(nullptr,
                                    views::BubbleBorder::BOTTOM_RIGHT,
                                    views::BubbleBorder::DIALOG_SHADOW,
                                    /*autosize=*/true),
        content::WebContentsObserver(&page),
        browser_widget_(view.GetWidget()->GetWeakPtr()),
        page_(page.GetWeakPtr()),
        profile_(Profile::FromBrowserContext(page.GetBrowserContext())
                     ->GetWeakPtr()),
        look_(LookOf(view)),
        captured_png_(original.png),
        captured_pixels_(original.pixels),
        captured_thumbnail_(original.thumbnail),
        captured_preview_(
            original.thumbnail.drawsNothing()
                ? gfx::ImageSkia()
                : gfx::ImageSkia::CreateFromBitmap(original.thumbnail,
                                                   original.thumbnail_scale)),
        scale_(original.scale),
        pop_out_(original.pop_out),
        table_(std::move(original.table)),
        defaults_(defaults),
        style_(original.png ? defaults : Style()),
        png_(style_.IsPlain() ? original.png : nullptr),
        pixels_(capture_style::FramedSize(original.pixels, style_, scale_)),
        name_(FileName()) {
    // Use the Space's opaque shade around the captured image to keep the page underneath hidden.
    set_solid_surface(true);
    SetBackgroundColor(ui::kColorBubbleBackground);
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets());
    set_fixed_width(CardWidth());
    set_corner_radius(frame_metrics::PopoverRadius());
    set_close_on_deactivate(false);
    set_focus_traversable_from_anchor_view(false);
    // It shows without taking focus (Show), and the keyboard reaches it as it
    // reaches Chromium's other inactive bubbles: ⌘⌥⇧A
    // (IDC_FOCUS_INACTIVE_POPUP_FOR_ACCESSIBILITY), with VoiceOver too.
    // The page area is the anchor view: its bounds change with every change
    // around it, which is when the card looks again at where it sits and how
    // wide it can be.
    SetAnchorView(view.contents_container());
    SetAccessibleWindowRole(ax::mojom::Role::kAlert);
    // The card is for the page in front: another tab coming to the front, or
    // this one closing, puts it away.
    view.browser()->GetTabStripModel()->AddObserver(this);

    auto contents = std::make_unique<CardContents>();
    CardContents& card = *contents;
    contents->SetBorder(views::CreateEmptyBorder(
        gfx::Insets::TLBR(kInset, kInset, kInset + 4, kInset)));
    contents->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical, gfx::Insets(), kSectionGap));

    if (captured_png_) {
      source_ = base::MakeRefCounted<Source>(std::move(original.bitmap),
                                             captured_png_);
    }
    if (captured_png_ && !captured_preview_.isNull()) {
      picture_ = contents->AddChildView(std::make_unique<Picture>(
          PreviewOf(style_),
          base::BindRepeating(&CaptureCard::PrepareDragFile,
                              base::Unretained(this))));
      picture_->set_drag_controller(this);
      // The styles, opened from the footer's Style. Kept between the
      // picture and the footer, so the footer stays where the pointer is.
      styles_ = contents->AddChildView(std::make_unique<StyleStrip>());
      styles_->SetVisible(false);
    }

    auto* footer = contents->AddChildView(std::make_unique<Footer>());
    const bool copied = png_ && WriteCapturePngToPasteboard(png_->as_vector());
    status_ = footer->text()->AddChildView(std::make_unique<SurfaceLabel>(
        l10n_util::GetStringUTF16(!captured_png_ ? IDS_AUX_CAPTURE_FAILED
                                  : !png_        ? IDS_AUX_CAPTURE_COPYING
                                  : copied       ? IDS_AUX_CAPTURE_COPIED
                                                 : IDS_AUX_CAPTURE_COPY_FAILED),
        /*secondary=*/false));
    if (captured_png_) {
      size_ = footer->text()->AddChildView(
          std::make_unique<SurfaceLabel>(SizeText(pixels_), /*secondary=*/true));
      if (pop_out_ && CanPopOutAux(page)) {
        auto* pop_out = footer->AddChildView(std::make_unique<IconButton>(
            card,
            base::BindRepeating(&CaptureCard::PopOut, base::Unretained(this)),
            PopOutIcon()));
        pop_out->SetName(l10n_util::GetStringUTF16(IDS_AUX_POPOUT_ACTION));
      }
      if (table_) {
        table_button_ = footer->AddChildView(std::make_unique<IconButton>(
            card,
            base::BindRepeating(&CaptureCard::ShowTableMenu,
                                base::Unretained(this)),
            kCaptureTableIcon));
        table_button_->SetName(
            l10n_util::GetStringUTF16(IDS_AUX_COPY_TABLE_AS));
      }
      if (picture_) {
        style_button_ = footer->AddChildView(std::make_unique<IconButton>(
            card,
            base::BindRepeating(&CaptureCard::ToggleStyles,
                                base::Unretained(this)),
            kCaptureStyleIcon));
        style_button_->SetName(
            l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_STYLE));
        style_button_->SetOpen(false);
      }
      copy_ = footer->AddChildView(std::make_unique<IconButton>(
          card,
          base::BindRepeating(&CaptureCard::Copy, base::Unretained(this)),
          kCaptureCopyIcon));
      copy_->SetName(l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_COPY));
      save_ = footer->AddChildView(std::make_unique<IconButton>(
          card,
          base::BindRepeating(&CaptureCard::SavePressed,
                              base::Unretained(this)),
          kCaptureSaveIcon));
      ShowSave();
    }
    auto* close = footer->AddChildView(std::make_unique<IconButton>(
        card,
        base::BindRepeating(&CaptureCard::Dismiss, base::Unretained(this)),
        kCaptureCloseIcon));
    close->SetName(l10n_util::GetStringUTF16(IDS_APP_CLOSE), Escape());
    SetInitiallyFocusedView(copy_ ? copy_.get() : close);
    SetAccessibleTitle(std::u16string(status_->GetText()));
    contents_ = SetContentsView(std::move(contents));

    RegisterWindowClosingCallback(
        base::BindOnce(&CaptureCard::Detach, base::Unretained(this)));

    // The defaults frame the picture: it goes on the clipboard once made.
    if (captured_png_ && !png_) {
      want_copy_ = true;
      Make();
    }
  }

  ~CaptureCard() override {
    table_menu_.reset();
    if (dialog_) dialog_->ListenerDestroyed();
    // Whatever is still being made for the card is no longer wanted.
    if (cancel_) cancel_->data.store(true);
    if (pending_save_ && pending_save_->cancel)
      pending_save_->cancel->data.store(true);
  }

  void Show(bool framed) {
    if (framed && styles_) ToggleStyles();
    views::Widget* widget = GetWidget();
    browser_widget_->SetNativeWindowProperty(kCardKey, this);
    browser_widget_->GetFocusManager()->RegisterAccelerator(
        Escape(), ui::AcceleratorManager::kNormalPriority, this);
    // A press anywhere else in the app puts it away, and still does what it
    // was for; the save panel's own presses don't, nor one while a save is
    // on its way, so where it went is always told.
    outside_press_ = std::make_unique<MouseDownMonitor>(base::BindRepeating(
        [](CaptureCard* card, gfx::NativeWindow window, const gfx::Point&) {
          views::Widget* own = card->GetWidget();
          if (own && window != own->GetNativeWindow() && !card->dialog_ &&
              !card->saving_ && !card->table_menu_) {
            card->Dismiss();
          }
        },
        base::Unretained(this)));
    AnimateAsPopover(*widget);
    widget->ShowInactive();
    contents_->GetViewAccessibility().AnnouncePolitely(
        std::u16string(status_->GetText()));
  }

  void Dismiss() {
    views::Widget* widget = GetWidget();
    if (leaving_ || !widget || widget->IsClosed()) return;
    leaving_ = true;
    Detach();
    widget->Close();
  }

  void CloseNow() {
    if (views::Widget* widget = GetWidget()) widget->CloseNow();
  }

  // ⌘⌥⇧A is bringing the keyboard to the card: the control it focuses shows
  // the keyboard's ring.
  void TakeKeyboard() { contents_->SetKeyboard(true); }

  // views::BubbleDialogDelegate:
  gfx::Rect GetAnchorRect() const override {
    if (content::WebContents* page = page_.get()) {
      gfx::Rect bounds = page->GetContainerBounds();
      bounds.Inset(kPageEdge);
      if (!bounds.IsEmpty()) {
        anchor_ = gfx::Rect(base::i18n::IsRTL() ? bounds.x() : bounds.right(),
                            bounds.bottom(), 0, 0);
      }
    }
    return anchor_;
  }
  // The page narrowed or widened: the card follows, within its bounds.
  void OnAnchorBoundsChanged() override {
    if (const int width = CardWidth(); width != fixed_width()) {
      set_fixed_width(width);
      if (contents_) contents_->InvalidateLayout();
    }
    views::BubbleDialogDelegate::OnAnchorBoundsChanged();
  }

  // views::DragController: the picture, dragged out, is its PNG file, written
  // when the picture is pressed; the drag starts once it is there.
  void WriteDragDataForView(views::View* sender,
                            const gfx::Point& press_pt,
                            ui::OSExchangeData* data) override {
    data->SetFilename(drag_file_);
    data->provider().SetDragImage(picture_->image(),
                                  picture_->DragOffset(press_pt));
  }
  int GetDragOperationsForView(views::View* sender,
                               const gfx::Point& p) override {
    return ui::DragDropTypes::DRAG_COPY;
  }
  bool CanStartDragForView(views::View* sender,
                           const gfx::Point& press_pt,
                           const gfx::Point& p) override {
    return !drag_file_.empty() &&
           views::View::ExceededDragThreshold(p - press_pt);
  }

  // ui::AcceleratorTarget: Escape in the browser window, wherever focus is.
  bool AcceleratorPressed(const ui::Accelerator&) override {
    Dismiss();
    return true;
  }
  bool CanHandleAccelerators() const override { return !leaving_ && !dialog_; }

  // ui::SelectFileDialog::Listener: the file the person chose, and named,
  // for the style the card shows now.
  void FileSelected(const ui::SelectedFileInfo& file, int index) override {
    dialog_ = nullptr;
    Save(base::BindOnce(&WritePictureAt, file.path()), file.path().DirName());
  }
  void FileSelectionCanceled() override { dialog_ = nullptr; }

  // content::WebContentsObserver: the page's tab closed.
  void WebContentsDestroyed() override { Dismiss(); }

  // TabStripModelObserver: another tab came to the front.
  void OnTabStripModelChanged(
      TabStripModel*,
      const TabStripModelChange&,
      const TabStripSelectionChange& selection) override {
    if (selection.active_tab_changed() &&
        selection.new_contents != web_contents()) {
      Dismiss();
    }
  }

 private:
  // Writes the picture, given its PNG, and says where it went.
  using Writer =
      base::OnceCallback<base::FilePath(scoped_refptr<base::RefCountedBytes>)>;
  // Save, pressed while the style it is for was still being made.
  struct PendingSave {
    int made;
    Style style;
    scoped_refptr<CancelFlag> cancel;
    Writer write;
    base::FilePath folder;
  };

  static ui::Accelerator Escape() {
    return ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE);
  }

  // As wide as the page allows, between kMinWidth and kWidth.
  int CardWidth() const {
    content::WebContents* page = page_.get();
    if (!page) return fixed_width() ? fixed_width() : kWidth;
    return std::clamp(page->GetContainerBounds().width() - 2 * kPageEdge,
                      kMinWidth, kWidth);
  }

  BrowserView* View() const {
    return browser_widget_ ? BrowserView::GetBrowserViewForNativeWindow(
                                 browser_widget_->GetNativeWindow())
                           : nullptr;
  }

  std::u16string DownloadsName() const {
    return DownloadsFolder().BaseName().LossyDisplayName();
  }
  base::FilePath DownloadsFolder() const {
    Profile* profile = profile_.get();
    return profile ? DownloadPrefs::FromBrowserContext(profile)->DownloadPath()
                   : base::FilePath();
  }

  // The element lifts into a pop-out; the card has done its work.
  void PopOut() {
    if (content::WebContents* page = page_.get(); page && pop_out_)
      PopOutAux(*page, *pop_out_);
    Dismiss();
  }

  class TableMenu final : public ui::SimpleMenuModel::Delegate {
   public:
    enum Command { kMarkdown = 1, kCsv, kJson };
    explicit TableMenu(base::WeakPtr<CaptureCard> card)
        : card_(std::move(card)) {
      model_.AddItemWithStringId(kMarkdown, IDS_AUX_COPY_TABLE_MARKDOWN);
      model_.AddItemWithStringId(kCsv, IDS_AUX_COPY_TABLE_CSV);
      model_.AddItemWithStringId(kJson, IDS_AUX_COPY_TABLE_JSON);
    }

    void Run(views::Widget* widget, const gfx::Rect& anchor) {
      runner_ = std::make_unique<views::MenuRunner>(
          &model_, views::MenuRunner::HAS_MNEMONICS,
          base::BindRepeating(&TableMenu::Closed, base::Unretained(this)));
      runner_->RunMenuAt(widget, nullptr, anchor,
                         views::MenuAnchorPosition::kTopRight,
                         ui::mojom::MenuSourceType::kMouse);
    }

    void ExecuteCommand(int command, int) override {
      if (!card_ || !card_->table_) return;
      using Format = smart_copy::TableFormat;
      const Format format = command == kCsv    ? Format::kCsv
                            : command == kJson ? Format::kJson
                                               : Format::kMarkdown;
      const int name_id = command == kCsv    ? IDS_AUX_COPY_TABLE_CSV
                          : command == kJson ? IDS_AUX_COPY_TABLE_JSON
                                             : IDS_AUX_COPY_TABLE_MARKDOWN;
      CopyParsedTable(nullptr, *card_->table_, format);
      const std::u16string copied_text = l10n_util::GetStringFUTF16(
          IDS_AUX_COPIED_TABLE, l10n_util::GetStringUTF16(name_id));
      if (card_->table_button_) {
        card_->table_button_->ShowConfirmed(kCaptureCopiedIcon, kCopyConfirmHold,
                                            copied_text);
      }
      card_->Say(copied_text);
    }

   private:
    void Closed() {
      if (!card_) return;
      base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(
                         [](base::WeakPtr<CaptureCard> card) {
                           if (card) card->table_menu_.reset();
                         },
                         card_));
    }

    base::WeakPtr<CaptureCard> card_;
    ui::SimpleMenuModel model_{this};
    std::unique_ptr<views::MenuRunner> runner_;
  };

  void ShowTableMenu() {
    if (!table_ || !table_button_ || table_menu_ || !GetWidget()) return;
    table_menu_ = std::make_unique<TableMenu>(weak_factory_.GetWeakPtr());
    table_menu_->Run(GetWidget(), table_button_->GetBoundsInScreen());
  }

  // Copies again, for a clipboard something else has taken since; while the
  // style shown is being made, as soon as it is.
  void Copy() {
    confirm_copy_ = true;
    if (png_) return CopyNow();
    want_copy_ = true;
    Say(l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_COPYING));
  }
  void CopyNow() {
    const bool confirm = std::exchange(confirm_copy_, false);
    const bool ok = WriteCapturePngToPasteboard(png_->as_vector());
    const std::u16string status = l10n_util::GetStringUTF16(
        ok ? IDS_AUX_CAPTURE_COPIED : IDS_AUX_CAPTURE_COPY_FAILED);
    if (copy_) {
      if (ok && confirm)
        copy_->ShowConfirmed(kCaptureCopiedIcon, kCopyConfirmHold, status);
      else if (!ok)
        copy_->ClearConfirmed();
    }
    Say(status);
  }

  // Save to the Downloads folder; with Option, or after the last save there
  // failed, the Save panel, to choose the place and the name. A style already
  // saved shows its file in the Finder.
  void SavePressed(const ui::Event& event) {
    // One write at a time; the button stays as it is, and keeps focus.
    if (saving_) return;
    if (const base::FilePath saved = SavedAs(style_); !saved.empty()) {
      if (Profile* profile = profile_.get())
        platform_util::ShowItemInFolder(profile, saved);
      return;
    }
    if (!event.IsAltDown() && !save_failed_) {
      const base::FilePath folder = DownloadsFolder();
      Save(base::BindOnce(&WritePicture, folder, name_), folder);
      return;
    }
    if (dialog_ || !browser_widget_) return;
    // On the browser window, which is there as long as the card is.
    dialog_ = ui::SelectFileDialog::Create(
        this, std::make_unique<ChromeSelectFilePolicy>(page_.get()));
    ui::SelectFileDialog::FileTypeInfo types;
    types.extensions = {{FILE_PATH_LITERAL("png")}};
    dialog_->SelectFile(ui::SelectFileDialog::SELECT_SAVEAS_FILE,
                        std::u16string(), DownloadsFolder().Append(name_),
                        &types, 1, FILE_PATH_LITERAL("png"),
                        browser_widget_->GetNativeWindow());
  }

  // The style shown, written into `folder` off the UI thread: "Saving…"
  // until it is written, waiting first for the style to be made if it is
  // still being made.
  void Save(Writer write, base::FilePath folder) {
    if (folder.empty())
      return Saved(style_, std::move(folder), base::FilePath());
    saving_ = true;
    Say(l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_SAVING));
    if (png_) return Write(style_, std::move(write), png_, std::move(folder));
    pending_save_.emplace(PendingSave{made_, style_, cancel_, std::move(write),
                                      std::move(folder)});
  }

  void Write(const Style& style,
             Writer write,
             scoped_refptr<base::RefCountedBytes> png,
             base::FilePath folder) {
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_BLOCKING},
        base::BindOnce(std::move(write), std::move(png)),
        base::BindOnce(&CaptureCard::Saved, weak_factory_.GetWeakPtr(), style,
                       std::move(folder)));
  }

  // Where the picture in `style` went, and Save then shows it in the Finder
  // while that style shows; or where it couldn't go, and Save then asks
  // where. A style other than the one now shown is named, so what the card
  // says is what was written.
  void Saved(Style style, base::FilePath folder, base::FilePath path) {
    saving_ = false;
    if (path.empty()) {
      save_failed_ = true;
      ShowSave();
      Say(folder.empty()
              ? l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_SAVE_FAILED)
              : l10n_util::GetStringFUTF16(
                    IDS_AUX_CAPTURE_SAVE_FAILED_IN,
                    folder.BaseName().LossyDisplayName()));
      return;
    }
    save_failed_ = false;
    std::erase_if(saved_,
                  [&](const auto& saved) { return saved.first == style; });
    saved_.emplace_back(style, path);
    ShowSave();
    const std::u16string where = path.DirName().BaseName().LossyDisplayName();
    const std::optional<int> name = NameOf(style);
    const std::u16string status =
        style == style_ || !name
            ? l10n_util::GetStringFUTF16(IDS_AUX_CAPTURE_SAVED, where)
            : l10n_util::GetStringFUTF16(IDS_AUX_CAPTURE_SAVED_STYLE, where,
                                         l10n_util::GetStringUTF16(*name));
    if (save_ && style == style_)
      save_->ShowConfirmed(kCaptureCopiedIcon, kSaveConfirmHold, status);
    Say(status);
  }

  base::FilePath SavedAs(const Style& style) const {
    const auto saved = std::ranges::find_if(
        saved_, [&](const auto& saved) { return saved.first == style; });
    return saved == saved_.end() ? base::FilePath() : saved->second;
  }

  // The Save button for what pressing it does now.
  void ShowSave() {
    if (!save_) return;
    if (!SavedAs(style_).empty()) {
      save_->SetIcon(kCaptureRevealIcon);
      save_->SetName(l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_SHOW_SAVED));
      return;
    }
    save_->SetIcon(kCaptureSaveIcon);
    save_->SetName(save_failed_
                       ? l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_SAVE_AS)
                       : l10n_util::GetStringFUTF16(IDS_AUX_CAPTURE_SAVE,
                                                    DownloadsName()));
  }

  // The picture was pressed and may be dragged: its file is written now, or
  // as soon as the style shown is made.
  void PrepareDragFile() {
    if (!png_) {
      want_drag_file_ = true;
      return;
    }
    if (!drag_file_.empty()) return;
    if (writing_drag_file_) {
      want_drag_file_ = true;
      return;
    }
    want_drag_file_ = false;
    writing_drag_file_ = true;
    DragFiles()->PostTaskAndReplyWithResult(
        FROM_HERE, base::BindOnce(&WriteDragFile, png_, name_),
        base::BindOnce(&CaptureCard::DragFileWritten,
                       weak_factory_.GetWeakPtr(), made_));
  }

  void DragFileWritten(int made, base::FilePath path) {
    writing_drag_file_ = false;
    if (made == made_) {
      want_drag_file_ = false;
      drag_file_ = std::move(path);
      return;
    }
    if (std::exchange(want_drag_file_, false)) PrepareDragFile();
  }

  // The styles, opened and closed by the footer's Style. Made the first time
  // they open, in the theme of that moment; they fade in. While they show,
  // the picture keeps the room of the largest style, so choosing one never
  // moves the card.
  void ToggleStyles() {
    if (swatches_.empty()) MakeStyles();
    const bool open = !styles_->GetVisible();
    styles_->SetVisible(open);
    style_button_->SetOpen(open);
    picture_->SetBox(open ? LargestPreview() : PreviewSize(style_));
    if (open && Animates()) {
      styles_->layer()->SetOpacity(0);
      views::AnimationBuilder()
          .Once()
          .SetDuration(kHover)
          .SetOpacity(styles_.get(), 1, gfx::Tween::EASE_OUT);
    }
  }

  void MakeStyles() {
    styles_->SetPaintToLayer();
    styles_->layer()->SetFillsBoundsOpaquely(false);
    styles_->GetViewAccessibility().SetRole(ax::mojom::Role::kRadioGroup);
    styles_->GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_STYLE));
    for (size_t i = 0; i < std::size(kChoices); ++i) {
      const Choice& choice = kChoices[i];
      const Swatch::Face face = choice.plain ? Swatch::Face::kPlain
                                : choice.background == Background::kNone
                                    ? Swatch::Face::kChecks
                                    : Swatch::Face::kFill;
      auto* swatch = styles_->AddChildView(std::make_unique<Swatch>(
          *contents_,
          base::BindRepeating(&CaptureCard::Choose, base::Unretained(this), i),
          l10n_util::GetStringUTF16(choice.name), face,
          face == Swatch::Face::kFill
              ? SwatchFace(FillFor(look_, StyleOf(choice), gfx::Size(1, 1),
                                   kSwatch * 2))
              : gfx::ImageSkia()));
      swatches_.push_back(swatch);
    }
    auto* settings = styles_->AddChildView(std::make_unique<IconButton>(
        *contents_,
        base::BindRepeating(&CaptureCard::OpenSettings, base::Unretained(this)),
        kCaptureSettingsIcon));
    settings->SetName(l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_STYLE_SETTINGS));
    styles_->SetGear(settings);
    MarkChoice();
  }

  Style StyleOf(const Choice& choice) const {
    return choice.plain ? Style()
                        : capture_style::WithBackground(
                              defaults_, choice.background, choice.backdrop);
  }

  // The name of the swatch for `style`, if one is.
  std::optional<int> NameOf(const Style& style) const {
    for (const Choice& choice : kChoices) {
      if (StyleOf(choice) == style) return choice.name;
    }
    return std::nullopt;
  }

  void MarkChoice() {
    for (size_t i = 0; i < swatches_.size(); ++i)
      swatches_[i]->SetChosen(StyleOf(kChoices[i]) == style_);
  }

  // Settings › General › Screenshots, where the style every capture takes is
  // set.
  void OpenSettings() {
    if (BrowserView* view = View()) {
      OpenAccountRoute(*view->browser(),
                       "/settings/general?focusField=Screenshots");
    }
    Dismiss();
  }

  // The preview's size in points at the card's full width: the framed
  // picture across the card, its top kPictureHeight at most.
  gfx::Size PreviewSize(const Style& style) const {
    const gfx::Size framed =
        capture_style::FramedSize(captured_pixels_, style, scale_);
    const double shrink = Shrink(framed.width());
    const auto points = [](double pixels) {
      return base::ClampCeil(pixels / kThumbnailScale);
    };
    return gfx::Size(
        points(std::max(1.0, std::round(framed.width() * shrink))),
        points(std::clamp(std::round(framed.height() * shrink), 1.0,
                          double(kPreviewRows))));
  }
  gfx::Size LargestPreview() const {
    gfx::Size largest = PreviewSize(style_);
    for (const Choice& choice : kChoices)
      largest.SetToMax(PreviewSize(StyleOf(choice)));
    return largest;
  }

  // The picture in `style` as the card shows it: drawn from the card's copy
  // of its top, a few hundred pixels across, well inside a frame; the same
  // framing the full picture gets. Kept for choosing it again.
  gfx::ImageSkia PreviewOf(const Style& style) {
    if (style.IsPlain()) return captured_preview_;
    for (const auto& [shown, image] : previews_) {
      if (shown == style) return image;
    }
    const gfx::Size framed =
        capture_style::FramedSize(captured_pixels_, style, scale_);
    const SkBitmap preview = capture_style::FramePreview(
        captured_thumbnail_, captured_pixels_, style,
        FillFor(look_, style, framed, kPreviewSpaceTile), scale_,
        kPreviewPixels, kPreviewRows);
    if (preview.drawsNothing()) return captured_preview_;
    gfx::ImageSkia image =
        gfx::ImageSkia::CreateFromBitmap(preview, kThumbnailScale);
    previews_.emplace_back(style, image);
    return image;
  }

  // This capture in another style. The ring, the preview and the size
  // change at once; the full picture is made off the UI thread, then copied,
  // and is what Save and a drag give. Choosing again before it is made stops
  // it: only the last style chosen is made, and any a Save waits on.
  void Choose(size_t index) {
    const Style style = StyleOf(kChoices[index]);
    if (style == style_) return;
    if (cancel_ && !(pending_save_ && pending_save_->made == made_))
      cancel_->data.store(true);
    cancel_ = nullptr;
    ++made_;
    style_ = style;
    MarkChoice();
    drag_file_.clear();
    pixels_ = capture_style::FramedSize(captured_pixels_, style_, scale_);
    size_->SetText(SizeText(pixels_));
    picture_->SetImage(PreviewOf(style_));
    confirm_copy_ = false;
    if (copy_) copy_->ClearConfirmed();
    if (save_) save_->ClearConfirmed();
    ShowSave();
    want_copy_ = true;
    if (style_.IsPlain()) {
      png_ = captured_png_;
      return Ready();
    }
    png_ = nullptr;
    Say(l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_COPYING));
    Make();
  }

  // Makes the style shown at full size on the card's own sequence: one at a
  // time, the last chosen next.
  void Make() {
    cancel_ = base::MakeRefCounted<CancelFlag>();
    renders_->PostTaskAndReplyWithResult(
        FROM_HERE,
        base::BindOnce(&MakeFramed, source_, style_, look_, scale_, cancel_),
        base::BindOnce(&CaptureCard::Made, weak_factory_.GetWeakPtr(), made_));
  }

  // A style is made: the one shown, now copied and ready for Save and a
  // drag; or one a Save waited on, now written. One too big to frame leaves
  // the picture as captured, and says so.
  void Made(int made, Framed framed) {
    std::optional<PendingSave> save;
    if (pending_save_ && pending_save_->made == made)
      save = std::exchange(pending_save_, std::nullopt);
    const bool shown = made == made_;
    if (shown) {
      cancel_ = nullptr;
      if (framed.png) {
        png_ = framed.png;
        pixels_ = framed.pixels;
      } else {
        style_ = Style();
        MarkChoice();
        png_ = captured_png_;
        pixels_ = captured_pixels_;
        if (picture_) picture_->SetImage(captured_preview_);
        ShowSave();
      }
      size_->SetText(SizeText(pixels_));
    }
    if (save) {
      if (framed.png) {
        Write(save->style, std::move(save->write), framed.png,
              std::move(save->folder));
      } else if (shown) {
        Write(style_, std::move(save->write), png_, std::move(save->folder));
      } else {
        Saved(save->style, std::move(save->folder), base::FilePath());
      }
    }
    if (!shown) return;
    Ready();
    if (!framed.png)
      Say(l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_STYLE_FAILED));
  }

  // The style shown is made: the copy and the drag file waiting on it.
  void Ready() {
    if (std::exchange(want_copy_, false)) CopyNow();
    if (std::exchange(want_drag_file_, false)) PrepareDragFile();
  }

  // A new status, read out.
  void Say(const std::u16string& status) {
    status_->SetText(status);
    status_->GetViewAccessibility().AnnouncePolitely(status);
  }

  // Lets go of the browser window: its Escape, its presses, its card. Runs as
  // this starts to leave and again as its window closes.
  void Detach() {
    table_menu_.reset();
    outside_press_.reset();
    views::Widget* browser = browser_widget_.get();
    if (!browser) return;
    if (auto* focus = browser->GetFocusManager())
      focus->UnregisterAccelerators(this);
    if (browser->GetNativeWindowProperty(kCardKey) == this)
      browser->SetNativeWindowProperty(kCardKey, nullptr);
  }

  const base::WeakPtr<views::Widget> browser_widget_;
  const base::WeakPtr<content::WebContents> page_;
  const base::WeakPtr<Profile> profile_;
  // The Space's theme, for its background.
  const SpaceLook look_;
  // The picture as captured: its PNG, its pixels, and the card's copy of its
  // top (as pixels to draw the styles' previews from, and as the preview of
  // the picture as captured).
  const scoped_refptr<base::RefCountedBytes> captured_png_;
  const gfx::Size captured_pixels_;
  const SkBitmap captured_thumbnail_;
  const gfx::ImageSkia captured_preview_;
  scoped_refptr<Source> source_;
  const float scale_;
  // The element taken, for the card's Pop out (aux_element_popout.h).
  const std::optional<PopOutTarget> pop_out_;
  // The HTML table containing the captured element, for Copy Table As.
  const std::optional<smart_copy::Table> table_;
  const Style defaults_;
  Style style_;
  // The picture in `style_`: what Copy, Save and a drag give. None while it
  // is being made; `pixels_` is its size even then.
  scoped_refptr<base::RefCountedBytes> png_;
  gfx::Size pixels_;
  const base::FilePath name_;
  // Each style chosen counts one: what is made for an earlier one is for a
  // Save that waited on it, or let go.
  int made_ = 0;
  scoped_refptr<CancelFlag> cancel_;
  const scoped_refptr<base::SequencedTaskRunner> renders_ =
      base::ThreadPool::CreateSequencedTaskRunner(
          {base::TaskPriority::USER_BLOCKING,
           base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN});
  std::vector<std::pair<Style, gfx::ImageSkia>> previews_;
  bool want_copy_ = false;
  bool confirm_copy_ = false;
  bool want_drag_file_ = false;
  std::optional<PendingSave> pending_save_;
  raw_ptr<CardContents> contents_ = nullptr;
  raw_ptr<Picture> picture_ = nullptr;
  raw_ptr<StyleStrip> styles_ = nullptr;
  std::vector<raw_ptr<Swatch>> swatches_;
  raw_ptr<views::Label> status_ = nullptr;
  raw_ptr<views::Label> size_ = nullptr;
  raw_ptr<IconButton> style_button_ = nullptr;
  raw_ptr<IconButton> table_button_ = nullptr;
  raw_ptr<IconButton> copy_ = nullptr;
  raw_ptr<IconButton> save_ = nullptr;
  std::unique_ptr<TableMenu> table_menu_;
  base::FilePath drag_file_;
  bool writing_drag_file_ = false;
  // The file each style was saved to, for Show in Finder.
  std::vector<std::pair<Style, base::FilePath>> saved_;
  bool saving_ = false;
  bool save_failed_ = false;
  scoped_refptr<ui::SelectFileDialog> dialog_;
  mutable gfx::Rect anchor_;
  bool leaving_ = false;
  std::unique_ptr<MouseDownMonitor> outside_press_;
  base::WeakPtrFactory<CaptureCard> weak_factory_{this};
};

CaptureCard* CardOf(views::Widget* browser_widget) {
  return browser_widget ? static_cast<CaptureCard*>(
                              browser_widget->GetNativeWindowProperty(kCardKey))
                        : nullptr;
}

}  // namespace

CapturedPicture::CapturedPicture() = default;
CapturedPicture::CapturedPicture(CapturedPicture&&) = default;
CapturedPicture& CapturedPicture::operator=(CapturedPicture&&) = default;
CapturedPicture::~CapturedPicture() = default;

CapturedPicture PictureFromBitmap(SkBitmap bitmap, float scale) {
  CapturedPicture picture;
  auto png = gfx::PNGCodec::EncodeBGRASkBitmap(bitmap,
                                               /*discard_transparency=*/true);
  if (!png) return picture;
  picture.png = base::MakeRefCounted<base::RefCountedBytes>(
      WithDensity(*png, scale));
  picture.pixels = gfx::Size(bitmap.width(), bitmap.height());
  picture.thumbnail = Thumbnail(bitmap, ThumbnailRows(picture.pixels, scale));
  picture.thumbnail_scale = kThumbnailScale;
  picture.scale = scale;
  bitmap.setImmutable();
  picture.bitmap = std::move(bitmap);
  return picture;
}

CapturedPicture PictureFromPng(base::span<const uint8_t> png, float scale) {
  CapturedPicture picture;
  const gfx::Size pixels = PngSize(png);
  if (pixels.IsEmpty()) return picture;
  picture.thumbnail = ThumbnailFromPng(png, pixels, scale);
  if (picture.thumbnail.drawsNothing()) return picture;
  picture.thumbnail_scale = kThumbnailScale;
  picture.pixels = pixels;
  picture.scale = scale;
  picture.png =
      base::MakeRefCounted<base::RefCountedBytes>(WithDensity(png, scale));
  return picture;
}

void SweepAuxCaptureDragFiles() {
  DragFiles()->PostTask(FROM_HERE, base::BindOnce([] {
                          if (const base::FilePath folder = DragFolder();
                              !folder.empty()) {
                            base::DeletePathRecursively(folder);
                          }
                        }));
}

views::DialogDelegate* GetAuxCaptureCard(views::Widget* browser_widget) {
  CaptureCard* card = CardOf(browser_widget);
  if (card) card->TakeKeyboard();
  return card;
}

void ShowAuxCaptureCard(content::WebContents& page,
                        CapturedPicture picture,
                        bool framed) {
  BrowserView* view = ViewOf(page);
  if (!view || !view->GetWidget() || !view->contents_container()) return;
  if (CaptureCard* showing = CardOf(view->GetWidget())) showing->CloseNow();
  Style style = g_browser_process && g_browser_process->local_state()
                          ? capture_style::Read(*g_browser_process->local_state())
                          : Style();
  if (framed && style.IsPlain()) {
    style = capture_style::WithBackground(
        style, capture_style::Background::kSpace, style.backdrop);
  }
  auto card =
      std::make_unique<CaptureCard>(*view, page, std::move(picture), style);
  CaptureCard* card_view = card.get();
  CreateAuxBubble(std::move(card));
  card_view->Show(framed);
}

void CloseAuxCaptureCard(content::WebContents& page) {
  BrowserView* view = ViewOf(page);
  if (CaptureCard* showing = view ? CardOf(view->GetWidget()) : nullptr)
    showing->Dismiss();
}

CaptureConfirmState::CaptureConfirmState(
    base::RepeatingClosure on_update,
    base::RepeatingClosure on_confirmed_changed)
    : on_update_(std::move(on_update)),
      on_confirmed_changed_(std::move(on_confirmed_changed)) {}

CaptureConfirmState::~CaptureConfirmState() = default;

void CaptureConfirmState::Trigger(base::TimeDelta hold, bool animate) {
  confirmed_ = true;
  animate_ = animate;
  animation_.SetSlideDuration(kConfirmIn);
  animation_.SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
  if (!animate_) {
    animation_.Reset(1.0);
  } else {
    animation_.Reset(0.0);
    animation_.Show();
  }
  hold_timer_.Start(FROM_HERE, hold,
                    base::BindOnce(&CaptureConfirmState::EndHold,
                                   base::Unretained(this)));
  if (on_confirmed_changed_)
    on_confirmed_changed_.Run();
  if (on_update_)
    on_update_.Run();
}

void CaptureConfirmState::Clear() {
  hold_timer_.Stop();
  const bool was_confirmed = confirmed_;
  const bool had_progress = animation_.GetCurrentValue() > 0.0 ||
                            animation_.is_animating();
  confirmed_ = false;
  animation_.Reset(0.0);
  if (was_confirmed && on_confirmed_changed_)
    on_confirmed_changed_.Run();
  if ((was_confirmed || had_progress) && on_update_)
    on_update_.Run();
}

CaptureConfirmState::Blend CaptureConfirmState::CurrentBlend() const {
  const double t = std::clamp(animation_.GetCurrentValue(), 0.0, 1.0);
  Blend blend;
  blend.well_alpha = t;
  if (t <= 0.0) return blend;
  if (t >= 1.0) {
    blend.base_alpha = 0.0;
    blend.base_scale = 0.75f;
    blend.confirmed_alpha = 1.0;
    blend.confirmed_scale = 1.0f;
    return blend;
  }
  constexpr double kOutEnd = 0.45;
  constexpr double kInStart = 0.30;
  const double out_p = std::min(1.0, t / kOutEnd);
  blend.base_alpha = 1.0 - out_p;
  blend.base_scale = 1.0f - 0.25f * static_cast<float>(out_p);
  const double in_p = std::clamp((t - kInStart) / (1.0 - kInStart), 0.0, 1.0);
  blend.confirmed_alpha = in_p;
  blend.confirmed_scale = 0.72f + 0.28f * static_cast<float>(in_p);
  return blend;
}

void CaptureConfirmState::EndHold() {
  if (!confirmed_) return;
  confirmed_ = false;
  if (on_confirmed_changed_)
    on_confirmed_changed_.Run();
  animation_.SetSlideDuration(kConfirmOut);
  animation_.SetTweenType(gfx::Tween::EASE_IN_OUT);
  if (!animate_) {
    animation_.Reset(0.0);
  } else {
    animation_.Hide();
  }
  if (on_update_)
    on_update_.Run();
}

void CaptureConfirmState::AnimationProgressed(const gfx::Animation*) {
  if (on_update_)
    on_update_.Run();
}

void CaptureConfirmState::AnimationEnded(const gfx::Animation*) {
  if (on_update_)
    on_update_.Run();
}

}  // namespace aux
