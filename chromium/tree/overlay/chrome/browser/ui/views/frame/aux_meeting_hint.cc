// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_meeting_hint.h"

#include <algorithm>
#include <utility>

#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "base/strings/utf_string_conversions.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_app_preview.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_source.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/window_open_disposition.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/text_utils.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/animation_builder.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"

namespace aux {
namespace {

using app_preview::CalendarEvent;
using app_preview::When;

constexpr int kHeight = 14;
constexpr int kPadding = 4;
constexpr int kTextSize = 10;
// Read again while shown, as the card does.
constexpr base::TimeDelta kFresh = base::Minutes(5);
// The countdown is in whole minutes.
constexpr base::TimeDelta kTick = base::Seconds(15);
constexpr base::TimeDelta kFadeIn = base::Milliseconds(150);

const gfx::FontList& Font() {
  static const base::NoDestructor<gfx::FontList> font(
      gfx::FontList().Derive(kTextSize - gfx::FontList().GetFontSize(), gfx::Font::NORMAL,
                             gfx::Font::Weight::SEMIBOLD));
  return *font;
}

std::u16string Title(const CalendarEvent& meeting) {
  return meeting.title.empty() ? l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_BUSY)
                               : base::UTF8ToUTF16(meeting.title);
}

}  // namespace

AuxMeetingHint::AuxMeetingHint(BrowserWindowInterface& browser, base::RepeatingClosure changed)
    : views::Button(base::BindRepeating(&AuxMeetingHint::Join, base::Unretained(this))),
      browser_(browser),
      changed_(std::move(changed)) {
  SetVisible(false);
  // The tile or row keeps the keyboard; VoiceOver reaches Join here.
  SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  views::InstallPillHighlightPathGenerator(this);
  views::FocusRing::Install(this);
}

AuxMeetingHint::~AuxMeetingHint() = default;

void AuxMeetingHint::SetPage(const GURL& url) {
  const bool calendar =
      app_preview::IdentifyWebApp(url).kind == app_preview::AppKind::kCalendar;
  if (calendar == calendar_)
    return;
  calendar_ = calendar;
  Refresh();
}

std::u16string AuxMeetingHint::Description() const {
  if (!GetVisible() || !meeting_)
    return std::u16string();
  return Title(*meeting_) + u"\n" + when_;
}

void AuxMeetingHint::Bind(Profile* profile) {
  profile_ = profile;
  prefs_.RemoveAll();
  source_changed_ = {};
  if (!profile_)
    return;
  prefs_.Init(profile_->GetPrefs());
  prefs_.Add(AuxAppPreviewSource::kEnabledPref,
             base::BindRepeating(&AuxMeetingHint::Refresh, base::Unretained(this)));
  source_changed_ = AuxAppPreviewSource::For(*profile_).AddChangedCallback(
      base::BindRepeating(&AuxMeetingHint::Refresh, base::Unretained(this)));
}

void AuxMeetingHint::Refresh() {
  if (Profile* profile = browser_->GetProfile(); profile != profile_)
    Bind(profile);
  const bool on = calendar_ && profile_ &&
                  profile_->GetPrefs()->GetBoolean(AuxAppPreviewSource::kEnabledPref);
  std::optional<CalendarEvent> meeting;
  const base::Time now = base::Time::Now();
  if (on) {
    auto& source = AuxAppPreviewSource::For(*profile_);
    source.WantMeetings(kFresh);
    meeting = app_preview::HintMeeting(source.meetings().events, now);
    if (!tick_.IsRunning())
      tick_.Start(FROM_HERE, kTick, this, &AuxMeetingHint::Refresh);
  } else {
    tick_.Stop();
  }

  std::u16string text;
  std::u16string when;
  if (meeting) {
    const auto countdown = app_preview::CountdownTo(*meeting, now);
    if (countdown.when == When::kNow) {
      text = when = l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_NOW);
    } else {
      text = l10n_util::GetPluralStringFUTF16(IDS_AUX_APP_PREVIEW_HINT_MINUTES,
                                              countdown.minutes);
      when = l10n_util::GetPluralStringFUTF16(IDS_AUX_APP_PREVIEW_IN_MINUTES,
                                              countdown.minutes);
    }
  }
  const bool shown = meeting.has_value();
  if (shown == GetVisible() && text == text_ && meeting == meeting_)
    return;
  const bool appearing = shown && !GetVisible();
  meeting_ = std::move(meeting);
  text_ = std::move(text);
  when_ = std::move(when);

  // A meeting with no address to join is only named: a press goes to the pin.
  const bool joinable = meeting_ && meeting_->join;
  SetCanProcessEventsWithinSubtree(joinable);
  if (meeting_) {
    const std::u16string title = Title(*meeting_);
    GetViewAccessibility().SetName(
        joinable ? l10n_util::GetStringFUTF16(
                       IDS_AUX_APP_PREVIEW_JOIN_NAME, title,
                       base::UTF8ToUTF16(app_preview::MeetingServiceName(meeting_->join->service)))
                 : title);
    GetViewAccessibility().SetDescription(when_);
    SetTooltipText(title + u"\n" + when_);
  }
  SetVisible(shown);
  PreferredSizeChanged();
  SchedulePaint();
  if (appearing && gfx::Animation::ShouldRenderRichAnimation()) {
    // Under Reduce Motion it simply appears.
    layer()->SetOpacity(0.f);
    views::AnimationBuilder()
        .SetPreemptionStrategy(ui::LayerAnimator::IMMEDIATELY_SET_NEW_TARGET)
        .Once()
        .SetDuration(kFadeIn)
        .SetOpacity(this, 1.f, gfx::Tween::EASE_OUT);
  } else if (!appearing) {
    layer()->SetOpacity(1.f);
  }
  changed_.Run();
}

void AuxMeetingHint::Join() {
  if (!meeting_ || !meeting_->join)
    return;
  const GURL meeting = meeting_->join->url;
  if (auto* previews = AuxAppPreviewController::Get(*browser_))
    previews->Dismiss();
  // The meeting's own page, which hands over to its app when there is one.
  browser_->OpenGURL(meeting, WindowOpenDisposition::kNewForegroundTab);
}

gfx::Size AuxMeetingHint::CalculatePreferredSize(const views::SizeBounds&) const {
  if (text_.empty())
    return gfx::Size();
  return gfx::Size(std::max(kHeight, gfx::GetStringWidth(text_, Font()) + 2 * kPadding),
                   kHeight);
}

void AuxMeetingHint::OnPaintBackground(gfx::Canvas* canvas) {
  if (!GetColorProvider())
    return;
  SkColor fill = GetColorProvider()->GetColor(ui::kColorButtonBackgroundProminent);
  if (GetState() == STATE_PRESSED)
    fill = SkColorSetA(fill, 0xd9);
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(fill);
  const gfx::RectF bounds(GetLocalBounds());
  canvas->DrawRoundRect(bounds, bounds.height() / 2, flags);
}

void AuxMeetingHint::PaintButtonContents(gfx::Canvas* canvas) {
  if (!GetColorProvider() || text_.empty())
    return;
  canvas->DrawStringRectWithFlags(
      text_, Font(), GetColorProvider()->GetColor(ui::kColorButtonForegroundProminent),
      GetLocalBounds(), gfx::Canvas::TEXT_ALIGN_CENTER);
}

void AuxMeetingHint::StateChanged(ButtonState old_state) {
  views::Button::StateChanged(old_state);
  SchedulePaint();
}

void AuxMeetingHint::OnThemeChanged() {
  views::Button::OnThemeChanged();
  SchedulePaint();
}

BEGIN_METADATA(AuxMeetingHint)
END_METADATA

}  // namespace aux
