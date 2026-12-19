// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/aux_audio_brain_row.h"

#include <algorithm>
#include <memory>
#include <utility>

#include "base/callback_list.h"
#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/aux/aux_audio_brain.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/grit/generated_resources.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/text_utils.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/style/typography.h"
#include "url/gurl.h"

namespace aux {
namespace {

#include "chrome/browser/ui/views/frame/aux_audio_brain_icons.inc"

constexpr int kRowHeight = 34;
constexpr int kVerticalInset = 3;
constexpr int kIconSize = 16;
constexpr int kMicIconSize = 12;
constexpr int kDotBox = 8;
constexpr int kDotRadius = 3;
constexpr int kStatusGap = 4;

int RowCorner() {
  return std::min(frame_metrics::ControlRadius(), kRowHeight / 2);
}

SkColor RowInk(const views::View& view) {
  return SidebarInk(
      view, view.GetColorProvider()->GetColor(ui::kColorLabelForeground));
}

SkColor RowRecordingColor(const views::View& view,
                          SkColor ink,
                          bool* translucent_out = nullptr) {
  const PopupSurface surface = GetPopupSurface(view);
  const bool translucent = surface.glass || SkColorGetA(surface.fill) < 250;
  if (translucent_out) {
    *translucent_out = translucent;
  }
  return audio_brain::PickRecordingDotColor(
      SkColorSetA(surface.row, 0x14), surface.fill,
      translucent ? SK_ColorTRANSPARENT : surface.fill, ink);
}

class RowStatusDot final : public views::View {
  METADATA_HEADER(RowStatusDot, views::View)

 public:
  RowStatusDot() {
    SetPreferredSize(gfx::Size(kDotBox, kDotBox));
    SetCanProcessEventsWithinSubtree(false);
  }

  void Configure(bool recording,
                 SkColor color,
                 bool translucent_surface,
                 bool dark_surface) {
    recording_ = recording;
    color_ = color;
    translucent_surface_ = translucent_surface;
    dark_surface_ = dark_surface;
    SchedulePaint();
  }

  void OnPaint(gfx::Canvas* canvas) override {
    const gfx::PointF center = gfx::RectF(GetLocalBounds()).CenterPoint();
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(color_);
    if (recording_) {
      flags.setStyle(cc::PaintFlags::kFill_Style);
      canvas->DrawCircle(center, kDotRadius, flags);
      if (translucent_surface_) {
        cc::PaintFlags rim;
        rim.setAntiAlias(true);
        rim.setStyle(cc::PaintFlags::kStroke_Style);
        rim.setStrokeWidth(0.75f);
        rim.setColor(SkColorSetA(dark_surface_ ? SK_ColorBLACK : SK_ColorWHITE,
                                 0x66));
        canvas->DrawCircle(center, kDotRadius, rim);
      }
    } else {
      flags.setStyle(cc::PaintFlags::kStroke_Style);
      flags.setStrokeWidth(1.5f);
      canvas->DrawCircle(center, kDotRadius - 0.5f, flags);
    }
  }

 private:
  bool recording_ = false;
  SkColor color_ = SK_ColorRED;
  bool translucent_surface_ = false;
  bool dark_surface_ = false;
};
BEGIN_METADATA(RowStatusDot)
END_METADATA

class AudioBrainRowButton final : public views::Button,
                                  public content::WebContentsObserver {
  METADATA_HEADER(AudioBrainRowButton, views::Button)

 public:
  AudioBrainRowButton(content::WebContents& contents,
                      base::RepeatingClosure on_close)
      : views::Button(base::BindRepeating(&AudioBrainRowButton::OnPressed,
                                          base::Unretained(this))),
        content::WebContentsObserver(&contents),
        profile_(Profile::FromBrowserContext(contents.GetBrowserContext())),
        on_close_(std::move(on_close)) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    // Align icon at x=10 and title at x=34 with sibling Site Panel rows
    // (aux_neural_filter_row.cc) across the 234px Site Panel content width.
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal,
        gfx::Insets::VH(kVerticalInset, 10), 8));
    // Match the other action rows at rest. Give a translated title or a
    // recording timer room to wrap without shrinking the text or the clock.
    layout->set_minimum_cross_axis_size(kRowHeight - 2 * kVerticalInset);
    layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);

    icon_ = AddChildView(std::make_unique<views::ImageView>());
    title_ = AddChildView(std::make_unique<views::Label>(
        l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_TITLE)));
    title_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    title_->SetMultiLine(true);
    title_->SetAllowCharacterBreak(true);
    title_->SetAutoColorReadabilityEnabled(false);
    title_->SetSubpixelRenderingEnabled(false);
    layout->SetFlexForView(title_, 1);

    auto* cluster = AddChildView(std::make_unique<views::View>());
    auto* cluster_layout =
        cluster->SetLayoutManager(std::make_unique<views::BoxLayout>(
            views::BoxLayout::Orientation::kHorizontal, gfx::Insets(),
            kStatusGap));
    cluster_layout->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);

    dot_ = cluster->AddChildView(std::make_unique<RowStatusDot>());
    dot_->SetVisible(false);

    mic_icon_ = cluster->AddChildView(std::make_unique<views::ImageView>());
    mic_icon_->SetVisible(false);

    status_ = cluster->AddChildView(std::make_unique<views::Label>());
    status_->SetHorizontalAlignment(gfx::ALIGN_RIGHT);
    status_->SetAutoColorReadabilityEnabled(false);
    status_->SetSubpixelRenderingEnabled(false);

    for (views::View* child : children()) {
      child->SetCanProcessEventsWithinSubtree(false);
    }
    RecomputeListeningWidth();
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  RowCorner());
    views::FocusRing::Install(this);
    ShortcutTip::Install(
        *this, l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_PILL_NUDGE_TIP));

    state_sub_ = audio_brain::AddStateCallback(
        profile_, base::BindRepeating(&AudioBrainRowButton::Refresh,
                                      base::Unretained(this)));
    Refresh();
  }

  ~AudioBrainRowButton() override = default;

 private:
  void OnPressed() {
    auto* contents = web_contents();
    if (!contents) {
      return;
    }
    const auto ui = audio_brain::GetUiState(contents);
    const bool live = ui.status == audio_brain::SessionStatus::kRecording ||
                      ui.status == audio_brain::SessionStatus::kPaused;
    if (live) {
      audio_brain::DispatchUiAction(contents, "open-panel");
    } else {
      audio_brain::DispatchUiAction(contents, "start", /*include_mic=*/false);
    }
    if (on_close_) {
      on_close_.Run();
    }
  }

  void RecomputeListeningWidth() {
    if (!status_) {
      return;
    }
    const gfx::FontList& font = status_->font_list();
    char16_t widest = u'0';
    int max_w = gfx::GetStringWidth(std::u16string(1, widest), font);
    for (char16_t digit = u'1'; digit <= u'9'; ++digit) {
      const int w = gfx::GetStringWidth(std::u16string(1, digit), font);
      if (w > max_w) {
        max_w = w;
        widest = digit;
      }
    }
    const std::u16string widest_ms = {widest, widest, u':', widest, widest};
    const std::u16string widest_hms = {widest, u':', widest, widest,
                                       u':',   widest, widest};
    cached_mmss_width_ = gfx::GetStringWidth(widest_ms, font);
    cached_hmmss_width_ = gfx::GetStringWidth(widest_hms, font);
  }

  void Refresh() {
    auto* contents = web_contents();
    const auto ui = audio_brain::GetUiState(contents);
    const bool recording = ui.status == audio_brain::SessionStatus::kRecording;
    const bool paused = ui.status == audio_brain::SessionStatus::kPaused;
    const bool live = recording || paused;
    const bool mic_active = recording && ui.mic_enabled;
    recording_ = recording;
    live_ = live;
    mic_active_ = mic_active;

    dot_->SetVisible(live);
    mic_icon_->SetVisible(mic_active);
    status_->SetPreferredSize(std::nullopt);
    std::u16string status_text;
    std::u16string accessible_name;
    if (recording) {
      const std::u16string clock = audio_brain::FormatElapsedClock(ui.elapsed_ms);
      status_text = clock;
      status_->SetText(status_text);
      const gfx::Size size = status_->GetPreferredSize();
      const int reserved =
          ui.elapsed_ms >= 3600000 ? cached_hmmss_width_ : cached_mmss_width_;
      status_->SetPreferredSize(
          gfx::Size(std::max(size.width(), reserved), size.height()));
      accessible_name =
          l10n_util::GetStringUTF16(
              mic_active ? IDS_AUX_AUDIO_BRAIN_PILL_LISTENING_MIC_ACCESSIBLE
                         : IDS_AUX_AUDIO_BRAIN_PILL_LISTENING_TAB_ACCESSIBLE) +
          u", " + clock;
    } else if (paused) {
      status_text = l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_PAUSED);
      status_->SetText(status_text);
      accessible_name =
          l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_PILL_PAUSED_ACCESSIBLE);
    } else {
      status_text = l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_ROW_OFF);
      status_->SetText(status_text);
      accessible_name =
          l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_TITLE) + u", " +
          status_text;
    }
    GetViewAccessibility().SetName(accessible_name);
    if (auto* tip = ShortcutTip::Get(*this)) {
      tip->SetLabel(l10n_util::GetStringUTF16(
          live ? IDS_AUX_AUDIO_BRAIN_PILL_OPEN_TIP
               : IDS_AUX_AUDIO_BRAIN_PILL_NUDGE_TIP));
    }
    UpdateColors();
    SchedulePaint();
  }

  void UpdateColors() {
    if (!GetColorProvider()) {
      return;
    }
    const SkColor ink = RowInk(*this);
    icon_->SetImage(ui::ImageModel::FromVectorIcon(
        kAuxAudioBrainWaveformIcon, SkColorSetA(ink, live_ ? 0xe6 : 0xb8),
        kIconSize));
    mic_icon_->SetImage(ui::ImageModel::FromVectorIcon(
        kAuxAudioBrainMicIcon, SkColorSetA(ink, 0xe6), kMicIconSize));
    title_->SetEnabledColor(ink);
    // 0xb8 secondary alpha matches PopupSurface::secondary (>=5.7:1 AA across
    // Light, Dark, Fern, and Amber).
    status_->SetEnabledColor(SkColorSetA(ink, live_ ? 0xe6 : 0xb8));
    bool translucent = false;
    const SkColor dot_color = recording_
                                  ? RowRecordingColor(*this, ink, &translucent)
                                  : SkColorSetA(ink, SK_AlphaOPAQUE);
    dot_->Configure(recording_, dot_color, translucent,
                    !color_utils::IsDark(SkColorSetA(ink, SK_AlphaOPAQUE)));
  }

  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    RecomputeListeningWidth();
    UpdateColors();
    if (recording_) {
      Refresh();
    }
  }

  void StateChanged(ButtonState) override { SchedulePaint(); }

  void OnPaintBackground(gfx::Canvas* canvas) override {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    const PopupSurface surface = GetPopupSurface(*this);
    flags.setColor(GetState() == views::Button::STATE_NORMAL
                       ? SkColorSetA(surface.row, 0x14)
                       : surface.row_pressed);
    canvas->DrawRoundRect(GetLocalBounds(), RowCorner(), flags);
  }

  void WebContentsDestroyed() override {
    Observe(nullptr);
    state_sub_ = {};
  }

  raw_ptr<Profile> profile_;
  base::RepeatingClosure on_close_;
  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> title_ = nullptr;
  raw_ptr<RowStatusDot> dot_ = nullptr;
  raw_ptr<views::ImageView> mic_icon_ = nullptr;
  raw_ptr<views::Label> status_ = nullptr;
  bool recording_ = false;
  bool live_ = false;
  bool mic_active_ = false;
  int cached_mmss_width_ = 0;
  int cached_hmmss_width_ = 0;
  base::CallbackListSubscription state_sub_;
};
BEGIN_METADATA(AudioBrainRowButton)
END_METADATA

}  // namespace

std::unique_ptr<views::View> CreateAuxAudioBrainRow(
    content::WebContents& contents,
    base::RepeatingClosure on_close) {
  auto* profile = Profile::FromBrowserContext(contents.GetBrowserContext());
  const GURL url = contents.GetLastCommittedURL();
  if (!profile || profile->IsOffTheRecord() || aux::ghost::IsGhost(&contents) ||
      !url.SchemeIsHTTPOrHTTPS()) {
    return nullptr;
  }
  return std::make_unique<AudioBrainRowButton>(contents, std::move(on_close));
}

}  // namespace aux
