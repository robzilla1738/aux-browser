// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_audio_brain_pill.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/strings/utf_string_conversions.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_source.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/text_utils.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/image_button_factory.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"

namespace aux {
namespace {

#include "chrome/browser/ui/views/frame/aux_audio_brain_icons.inc"

constexpr int kHeight = 24;
constexpr int kDismissSize = 20;
constexpr int kGlyphBox = 8;
constexpr int kDotRadius = 3;
constexpr int kWaveformSize = 13;
constexpr int kMicSize = 12;
constexpr int kDismissIconSize = 11;
constexpr int kInset = 8;
constexpr int kGap = 5;
constexpr int kDismissSeparation = 4;
constexpr int kHoverMs = 150;
constexpr int kStartCueMs = 280;
constexpr SkAlpha kRestAlpha = 0x14;
constexpr SkAlpha kRestHoverAlpha = 0x24;
constexpr SkAlpha kLiveAlpha = 0x1e;
constexpr SkAlpha kLiveHoverAlpha = 0x2e;
constexpr int kCommandDontSuggestSite = 1;

class ToggleButton final : public views::Button {
  METADATA_HEADER(ToggleButton, views::Button)

 public:
  explicit ToggleButton(PressedCallback pressed)
      : views::Button(std::move(pressed)) {}
};
BEGIN_METADATA(ToggleButton)
END_METADATA

}  // namespace

// Shape-distinct semantic indicator: solid circle when recording, hollow ring
// when paused. Never loops/pulses during a call; supports a single subtle start
// cue gated by reduced motion.
class AuxAudioBrainPill::StatusGlyph final : public views::View {
  METADATA_HEADER(StatusGlyph, views::View)

 public:
  StatusGlyph() {
    SetPreferredSize(gfx::Size(kGlyphBox, kGlyphBox));
    SetCanProcessEventsWithinSubtree(false);
  }

  void Configure(bool recording,
                 SkColor color,
                 double start_cue_progress,
                 bool translucent_surface,
                 bool dark_surface) {
    recording_ = recording;
    color_ = color;
    cue_ = start_cue_progress;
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
      // Single subtle 1-shot cue: brief 1.0 -> 1.18 -> 1.0 breath on start only.
      const float pulse =
          cue_ > 0.0 && cue_ < 1.0
              ? 1.0f + 0.18f * static_cast<float>(std::sin(cue_ * 3.14159265))
              : 1.0f;
      const float r = kDotRadius * pulse;
      flags.setStyle(cc::PaintFlags::kFill_Style);
      canvas->DrawCircle(center, r, flags);
      if (translucent_surface_) {
        // Subtle crisp rim on translucent glass so the dot stays legible over
        // arbitrary behind-window wallpaper tones.
        cc::PaintFlags rim;
        rim.setAntiAlias(true);
        rim.setStyle(cc::PaintFlags::kStroke_Style);
        rim.setStrokeWidth(0.75f);
        rim.setColor(SkColorSetA(dark_surface_ ? SK_ColorBLACK : SK_ColorWHITE,
                                 0x66));
        canvas->DrawCircle(center, r, rim);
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
  double cue_ = 0.0;
  bool translucent_surface_ = false;
  bool dark_surface_ = false;
};
BEGIN_METADATA(AuxAudioBrainPill, StatusGlyph)
END_METADATA

AuxAudioBrainPill::AuxAudioBrainPill() {
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal));
  layout->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kCenter);

  auto toggle = std::make_unique<ToggleButton>(base::BindRepeating(
      &AuxAudioBrainPill::OnTogglePressed, base::Unretained(this)));
  toggle_layout_ = toggle->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, kInset),
      kGap));
  toggle_layout_->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kCenter);
  toggle_layout_->set_minimum_cross_axis_size(kHeight);
  toggle->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
  toggle->GetViewAccessibility().SetRole(ax::mojom::Role::kButton);
  toggle->set_context_menu_controller(this);
  views::FocusRing::Install(toggle.get());

  waveform_icon_ = toggle->AddChildView(std::make_unique<views::ImageView>());
  waveform_icon_->SetCanProcessEventsWithinSubtree(false);

  status_glyph_ = toggle->AddChildView(std::make_unique<StatusGlyph>());
  status_glyph_->SetVisible(false);

  mic_icon_ = toggle->AddChildView(std::make_unique<views::ImageView>());
  mic_icon_->SetCanProcessEventsWithinSubtree(false);
  mic_icon_->SetVisible(false);

  label_ = toggle->AddChildView(std::make_unique<views::Label>());
  label_->SetFontList(
      gfx::FontList()
          .DeriveWithSizeDelta(12 - gfx::FontList().GetFontSize())
          .DeriveWithWeight(gfx::Font::Weight::MEDIUM));
  label_->SetCanProcessEventsWithinSubtree(false);
  label_->SetAutoColorReadabilityEnabled(false);
  label_->SetSubpixelRenderingEnabled(false);

  toggle_ = AddChildView(std::move(toggle));
  ShortcutTip::Install(
      *toggle_, l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_PILL_NUDGE_TIP));

  hovered_sub_ = toggle_->AddStateChangedCallback(base::BindRepeating(
      [](AuxAudioBrainPill* pill) {
        pill->hover_.SetSlideDuration(
            gfx::Animation::ShouldRenderRichAnimation() &&
                    !gfx::Animation::PrefersReducedMotion()
                ? base::Milliseconds(kHoverMs)
                : base::TimeDelta());
        if (pill->toggle_->GetState() == views::Button::STATE_HOVERED ||
            pill->toggle_->GetState() == views::Button::STATE_PRESSED) {
          pill->hover_.Show();
        } else {
          pill->hover_.Hide();
        }
      },
      base::Unretained(this)));

  auto dismiss = views::CreateVectorImageButton(base::BindRepeating(
      &AuxAudioBrainPill::OnDismissPressed, base::Unretained(this)));
  const std::u16string dismiss_name =
      l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_DISMISS_NUDGE);
  dismiss->GetViewAccessibility().SetName(dismiss_name);
  ShortcutTip::Install(*dismiss, dismiss_name);
  dismiss->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
  dismiss->SetPreferredSize(gfx::Size(kDismissSize, kDismissSize));
  dismiss->SetProperty(
      views::kMarginsKey,
      gfx::Insets::TLBR(0, kDismissSeparation, 0, (kHeight - kDismissSize) / 2));
  views::InstallCircleHighlightPathGenerator(dismiss.get());
  views::FocusRing::Install(dismiss.get());
  views::InkDrop::Get(dismiss.get())->SetBaseColor(kColorToolbarInkDrop);
  dismiss->set_context_menu_controller(this);
  dismiss_ = AddChildView(std::move(dismiss));

  set_context_menu_controller(this);
  RecomputeClockWidth();
  SetVisible(false);
  Update();
}

AuxAudioBrainPill::~AuxAudioBrainPill() {
  set_context_menu_controller(nullptr);
  if (toggle_) {
    toggle_->set_context_menu_controller(nullptr);
  }
  if (dismiss_) {
    dismiss_->set_context_menu_controller(nullptr);
  }
}

void AuxAudioBrainPill::SetWebContents(content::WebContents* contents) {
  if (contents == web_contents()) {
    return;
  }
  Observe(contents);
  Profile* next_profile =
      contents ? Profile::FromBrowserContext(contents->GetBrowserContext())
               : nullptr;
  if (next_profile != profile_) {
    profile_ = next_profile;
    state_sub_ = {};
    preview_sub_ = {};
    prefs_.Reset();
    if (profile_ && !profile_->IsOffTheRecord()) {
      state_sub_ = audio_brain::AddStateCallback(
          profile_,
          base::BindRepeating(&AuxAudioBrainPill::Update,
                              base::Unretained(this)));
      preview_sub_ = AuxAppPreviewSource::For(*profile_).AddChangedCallback(
          base::BindRepeating(&AuxAudioBrainPill::Update,
                              base::Unretained(this)));
      if (profile_->GetPrefs()->FindPreference(
              audio_brain::kNudgeSuppressedHostsPref)) {
        prefs_.Init(profile_->GetPrefs());
        prefs_.Add(audio_brain::kNudgeSuppressedHostsPref,
                   base::BindRepeating(&AuxAudioBrainPill::Update,
                                       base::Unretained(this)));
      }
    }
  }
  Update();
}

bool AuxAudioBrainPill::ShouldShow(bool since_visit_showing) const {
  auto* contents = web_contents();
  if (!contents || !profile_ || profile_->IsOffTheRecord()) {
    return false;
  }
  const GURL url = contents->GetLastCommittedURL();
  if (!url.SchemeIsHTTPOrHTTPS()) {
    return false;
  }
  const auto ui = audio_brain::GetUiState(contents);
  const auto classified = audio_brain::ClassifyUrl(url);
  const auto match = audio_brain::FindActiveMeetingForTab(profile_, url);
  const auto decision = audio_brain::EvaluatePillVisibility(
      ui.status, contents->IsCurrentlyAudible(), classified.is_meeting_url,
      match && match->url_matched, ui.nudge_dismissed,
      audio_brain::IsSiteNudgeSuppressed(profile_, url), since_visit_showing);
  return decision.visible;
}

void AuxAudioBrainPill::RecomputeClockWidth() {
  if (!label_) {
    return;
  }
  // Cache widest-digit widths per clock format (mm:ss under 1h, h:mm:ss at
  // >=1h) once per font/theme change: zero tick-to-tick jitter with no slack
  // under 1h, growing once at the 59:59 -> 1:00:00 hour boundary.
  const gfx::FontList& font = label_->font_list();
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

SkColor AuxAudioBrainPill::Ink() const {
  return SidebarInk(*this, GetColorProvider()->GetColor(kColorOmniboxText));
}

SkColor AuxAudioBrainPill::SemanticRecordingColor(
    bool* translucent_out) const {
  if (!GetColorProvider()) {
    if (translucent_out) {
      *translucent_out = false;
    }
    return audio_brain::kRecordingDotLight;
  }
  const SkColor ink = Ink();
  const SkColor omnibox_bg =
      GetColorProvider()->GetColor(kColorLocationBarBackground);
  const SkColor toolbar_bg = GetColorProvider()->GetColor(kColorToolbar);
  const bool translucent =
      SkColorGetA(omnibox_bg) < 250 && SkColorGetA(toolbar_bg) < 250;
  if (translucent_out) {
    *translucent_out = translucent;
  }
  return audio_brain::PickRecordingDotColor(
      SkColorSetA(ink, kLiveAlpha), omnibox_bg,
      translucent ? SK_ColorTRANSPARENT : toolbar_bg, ink);
}

void AuxAudioBrainPill::Update() {
  auto* contents = web_contents();
  const audio_brain::UiState ui = audio_brain::GetUiState(contents);
  const bool recording = ui.status == audio_brain::SessionStatus::kRecording;
  const bool paused = ui.status == audio_brain::SessionStatus::kPaused;
  const bool live = recording || paused;
  is_nudge_ = !live;
  mic_active_ = recording && ui.mic_enabled;

  // Trigger a single subtle 1-shot cue when transitioning into live listening.
  if (recording && last_status_ != audio_brain::SessionStatus::kRecording) {
    if (gfx::Animation::ShouldRenderRichAnimation() &&
        !gfx::Animation::PrefersReducedMotion()) {
      start_cue_.Reset(0.0);
      start_cue_.SetSlideDuration(base::Milliseconds(kStartCueMs));
      start_cue_.Show();
    } else {
      start_cue_.Reset(1.0);
    }
  } else if (!recording) {
    start_cue_.Reset(0.0);
  }
  last_status_ = ui.status;

  waveform_icon_->SetVisible(!live);
  status_glyph_->SetVisible(live);
  mic_icon_->SetVisible(mic_active_);
  dismiss_->SetVisible(!live);

  label_->SetPreferredSize(std::nullopt);
  if (recording) {
    const std::u16string clock = audio_brain::FormatElapsedClock(ui.elapsed_ms);
    label_->SetText(clock);
    label_->SetHorizontalAlignment(gfx::ALIGN_CENTER);
    const gfx::Size size = label_->GetPreferredSize();
    const int reserved =
        ui.elapsed_ms >= 3600000 ? cached_hmmss_width_ : cached_mmss_width_;
    label_->SetPreferredSize(
        gfx::Size(std::max(size.width(), reserved), size.height()));
  } else if (paused) {
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetText(l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_PAUSED));
  } else {
    label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label_->SetText(l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_TITLE));
  }

  toggle_layout_->set_inside_border_insets(
      gfx::Insets::TLBR(0, kInset, 0, live ? kInset : 4));

  // Split focus ring when x dismiss button is shown (mirrored cleanly for RTL).
  const float round = kHeight / 2.0f;
  const bool rtl = base::i18n::IsRTL();
  views::InstallRoundRectHighlightPathGenerator(
      toggle_, gfx::Insets(),
      !live ? gfx::RoundedCornersF(rtl ? 0 : round, rtl ? round : 0,
                                   rtl ? round : 0, rtl ? 0 : round)
            : gfx::RoundedCornersF(round));
  if (auto* ring = views::FocusRing::Get(toggle_)) {
    ring->SchedulePaint();
  }

  // Accessible names & ShortcutTip tooltip.
  if (recording) {
    toggle_->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(
        mic_active_ ? IDS_AUX_AUDIO_BRAIN_PILL_LISTENING_MIC_ACCESSIBLE
                    : IDS_AUX_AUDIO_BRAIN_PILL_LISTENING_TAB_ACCESSIBLE));
    if (auto* tip = ShortcutTip::Get(*toggle_)) {
      tip->SetLabel(
          l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_PILL_OPEN_TIP));
    }
  } else if (paused) {
    toggle_->GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_PILL_PAUSED_ACCESSIBLE));
    if (auto* tip = ShortcutTip::Get(*toggle_)) {
      tip->SetLabel(
          l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_PILL_OPEN_TIP));
    }
  } else {
    toggle_->GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_PILL_NUDGE_ACCESSIBLE));
    std::u16string tip_text =
        l10n_util::GetStringUTF16(IDS_AUX_AUDIO_BRAIN_PILL_NUDGE_TIP);
    if (contents && profile_) {
      if (auto match = audio_brain::FindActiveMeetingForTab(
              profile_, contents->GetLastCommittedURL());
          match && !match->event.title.empty()) {
        tip_text = l10n_util::GetStringFUTF16(
            IDS_AUX_AUDIO_BRAIN_PILL_NUDGE_MEETING_TIP,
            base::UTF8ToUTF16(match->event.title));
      }
    }
    if (auto* tip = ShortcutTip::Get(*toggle_)) {
      tip->SetLabel(tip_text);
    }
  }

  if (GetColorProvider()) {
    const SkColor ink = Ink();
    bool translucent = false;
    const SkColor dot_color = recording ? SemanticRecordingColor(&translucent)
                                        : SkColorSetA(ink, SK_AlphaOPAQUE);
    status_glyph_->Configure(
        recording, dot_color, start_cue_.GetCurrentValue(), translucent,
        !color_utils::IsDark(SkColorSetA(ink, SK_AlphaOPAQUE)));
  }

  PreferredSizeChanged();
  SchedulePaint();
}

void AuxAudioBrainPill::OnTogglePressed() {
  auto* contents = web_contents();
  if (!contents) {
    return;
  }
  if (is_nudge_) {
    // First click on the nudge pill starts tab-only capture (no surprise mic
    // TCC prompt).
    audio_brain::DispatchUiAction(contents, "start", /*include_mic=*/false);
    return;
  }
  audio_brain::DispatchUiAction(contents, "open-panel");
}

void AuxAudioBrainPill::OnDismissPressed() {
  if (auto* contents = web_contents()) {
    audio_brain::DismissNudge(contents, /*suppress_site=*/false);
  }
}

void AuxAudioBrainPill::OnThemeChanged() {
  views::View::OnThemeChanged();
  RecomputeClockWidth();
  const SkColor ink = Ink();
  label_->SetEnabledColor(ink);
  waveform_icon_->SetImage(ui::ImageModel::FromVectorIcon(
      kAuxAudioBrainWaveformIcon, ink, kWaveformSize));
  mic_icon_->SetImage(
      ui::ImageModel::FromVectorIcon(kAuxAudioBrainMicIcon, ink, kMicSize));
  dismiss_->SetImageModel(
      views::Button::STATE_NORMAL,
      ui::ImageModel::FromVectorIcon(kAuxAudioBrainDismissIcon,
                                     SkColorSetA(ink, 0xb8), kDismissIconSize));
  dismiss_->SetImageModel(
      views::Button::STATE_HOVERED,
      ui::ImageModel::FromVectorIcon(kAuxAudioBrainDismissIcon, ink,
                                     kDismissIconSize));
  const bool recording = last_status_ == audio_brain::SessionStatus::kRecording;
  bool translucent = false;
  const SkColor dot_color = recording ? SemanticRecordingColor(&translucent)
                                      : SkColorSetA(ink, SK_AlphaOPAQUE);
  status_glyph_->Configure(recording, dot_color, start_cue_.GetCurrentValue(),
                           translucent,
                           !color_utils::IsDark(SkColorSetA(ink, SK_AlphaOPAQUE)));
  if (recording) {
    Update();
  } else {
    SchedulePaint();
  }
}

void AuxAudioBrainPill::OnPaintBackground(gfx::Canvas* canvas) {
  if (!GetColorProvider()) {
    return;
  }
  const SkColor ink = Ink();
  const bool live = !is_nudge_;
  const SkAlpha rest = live ? kLiveAlpha : kRestAlpha;
  const SkAlpha hover = live ? kLiveHoverAlpha : kRestHoverAlpha;
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(SkColorSetA(
      ink, static_cast<SkAlpha>(hover_.CurrentValueBetween(
               static_cast<int>(rest), static_cast<int>(hover)))));
  gfx::RectF capsule(GetLocalBounds());
  capsule.ClampToCenteredSize(gfx::SizeF(capsule.width(), kHeight));
  canvas->DrawRoundRect(capsule, kHeight / 2.0f, flags);
}

void AuxAudioBrainPill::OnAudioStateChanged(bool audible) {
  if (audible && web_contents()) {
    audio_brain::NotifyMeetingNudgeIfEligible(web_contents());
  }
  Update();
}

void AuxAudioBrainPill::DidFinishNavigation(
    content::NavigationHandle* handle) {
  if (handle->IsInPrimaryMainFrame() && handle->HasCommitted()) {
    Update();
  }
}

void AuxAudioBrainPill::WebContentsDestroyed() {
  Observe(nullptr);
  state_sub_ = {};
  preview_sub_ = {};
  prefs_.Reset();
  profile_ = nullptr;
  Update();
}

void AuxAudioBrainPill::AnimationProgressed(const gfx::Animation* animation) {
  if (animation == &start_cue_ && GetColorProvider()) {
    const bool recording =
        last_status_ == audio_brain::SessionStatus::kRecording;
    const SkColor ink = Ink();
    bool translucent = false;
    const SkColor dot_color = recording ? SemanticRecordingColor(&translucent)
                                        : SkColorSetA(ink, SK_AlphaOPAQUE);
    status_glyph_->Configure(
        recording, dot_color, start_cue_.GetCurrentValue(), translucent,
        !color_utils::IsDark(SkColorSetA(ink, SK_AlphaOPAQUE)));
  }
  SchedulePaint();
}

void AuxAudioBrainPill::ShowContextMenuForViewImpl(
    views::View* /*source*/,
    const gfx::Point& point,
    ui::mojom::MenuSourceType source_type) {
  if (!is_nudge_ || !web_contents()) {
    return;
  }
  context_menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
  context_menu_model_->AddItemWithStringId(
      kCommandDontSuggestSite, IDS_AUX_AUDIO_BRAIN_DONT_SUGGEST_SITE);
  context_menu_runner_ = std::make_unique<ActionMenu>(context_menu_model_.get());
  context_menu_runner_->Run(GetWidget(), gfx::Rect(point, gfx::Size()), source_type);
}

void AuxAudioBrainPill::ExecuteCommand(int command_id, int /*event_flags*/) {
  if (command_id == kCommandDontSuggestSite && web_contents()) {
    audio_brain::DismissNudge(web_contents(), /*suppress_site=*/true);
  }
}

BEGIN_METADATA(AuxAudioBrainPill)
END_METADATA

}  // namespace aux
