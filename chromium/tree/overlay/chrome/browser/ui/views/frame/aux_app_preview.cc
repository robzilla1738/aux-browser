// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_app_preview.h"

#include <algorithm>
#include <optional>
#include <tuple>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/i18n/unicodestring.h"
#include "base/i18n/time_formatting.h"
#include "base/strings/utf_string_conversions.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/thumbnails/thumbnail_tab_helper.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_model.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_pictures.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_source.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_mac_calendar.h"
#include "chrome/browser/ui/views/frame/aux_mouse_down_monitor.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_admission.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/tab_strip_region_view.h"
#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
#include "chrome/browser/ui/tabs/aux_pinned_tab_entry_identity.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "content/public/browser/web_contents.h"
#include "third_party/icu/source/i18n/unicode/datefmt.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/accelerators/accelerator_manager.h"
#include "ui/base/cursor/cursor.h"
#include "ui/base/cursor/mojom/cursor_type.mojom-shared.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/l10n/time_format.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/base/window_open_disposition.h"
#include "ui/color/color_id.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/bubble/bubble_frame_view.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

using app_preview::AppKind;
using app_preview::CalendarEvent;
using app_preview::MeetingService;
using app_preview::Provider;
using app_preview::When;

// The card: the hover card's picture, a little wider for meeting titles.
constexpr int kWidth = 296;
// From the card's edge to its picture and rows, as the hover card insets its
// picture.
constexpr int kInset = 6;
constexpr int kTextInset = 10;
constexpr int kFavicon = 16;
// Waits this long after the pointer leaves the row or the card: enough to
// cross the gap between them.
constexpr base::TimeDelta kHideGrace = base::Milliseconds(220);
// An ordinary hover card for the row the pointer crosses waits the hover pause
// (TabHoverCardController's show delay), so this grace ends first and the two
// cards never show together; the row doesn't put the preview away itself.
static_assert(kHideGrace < base::Milliseconds(frame_metrics::kHoverIntentMs));
constexpr base::TimeDelta kTick = base::Seconds(20);
// How old a read can be before it is read again while the card is up, and
// before the card says how old it is.
constexpr base::TimeDelta kMailFresh = base::Minutes(2);
constexpr base::TimeDelta kMeetingsFresh = base::Minutes(5);
constexpr base::TimeDelta kStale = base::Minutes(15);
constexpr size_t kMeetings = 3;

// The key a pin's picture is kept under, as Target::key names it: the pin's
// organization id (tiles and pinned folder rows alike), or for a pin saved
// before pins had ids, its pinned address.
std::optional<std::string> PictureKey(content::WebContents& contents) {
  if (auto id = GetRememberedPinnedTabEntryId(contents))
    return id;
  if (auto url = GetRememberedPinnedTabEntryUrl(contents); url && url->is_valid())
    return url->spec();
  return std::nullopt;
}

// A mail or calendar app's card shows what the app says in place of the
// page's picture; any other page's card shows its picture. Decided from the
// address alone, as the card's preview is, so a card never shows a picture
// first and then drops it when the app's data comes.
bool ShowsPicture(const GURL& url) {
  return app_preview::IdentifyWebApp(url).kind == AppKind::kOther;
}

// Holds the sidebar `pin` is in as it is while its card is up; null for a pin
// outside it. Auto-hide's sidebar over the page is the browser window's own
// sidebar region expanded on hover, not another window: the pointer leaving
// it for the card would slide it away (with the pin the card points at), as
// for a menu opened from it. Kept out the way the pins' menus keep it; a
// sidebar that isn't over the page is held as it is, never brought out.
std::unique_ptr<ExpandOnHoverLock> HoldSidebar(BrowserWindowInterface& browser,
                                               const views::View& pin) {
  auto* browser_view = BrowserView::GetBrowserViewForBrowser(&browser);
  auto* region = browser_view ? browser_view->vertical_tab_strip_region_view() : nullptr;
  if (!region || !region->Contains(&pin))
    return nullptr;
  const auto* admission = region->GetAuxProfilePreviewAdmission();
  const bool over_page = admission ? admission->hover_expanded() || admission->retained()
                                   : region->is_expanded_on_hover();
  return region->GetExpandOnHoverLock(over_page ? ExpandOnHoverLockType::kKeepExpanded
                                                : ExpandOnHoverLockType::kKeepCurrentState);
}

std::u16string ServiceName(MeetingService service) {
  return base::UTF8ToUTF16(app_preview::MeetingServiceName(service));
}

std::u16string WeekdayAndTime(base::Time time) {
  UErrorCode status = U_ZERO_ERROR;
  std::unique_ptr<icu::DateFormat> format(icu::DateFormat::createInstanceForSkeleton(
      icu::UnicodeString("EEEjmm"), status));
  if (U_FAILURE(status) || !format)
    return base::TimeFormatShortDateAndTime(time);
  icu::UnicodeString text;
  format->format(time.InMillisecondsFSinceUnixEpoch(), text);
  return base::i18n::UnicodeStringToString16(text);
}

std::u16string WhenText(const CalendarEvent& event, base::Time now) {
  const auto countdown = app_preview::CountdownTo(event, now);
  switch (countdown.when) {
    case When::kNow:
      return l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_NOW);
    case When::kMinutes:
      return l10n_util::GetPluralStringFUTF16(IDS_AUX_APP_PREVIEW_IN_MINUTES,
                                              countdown.minutes);
    case When::kToday:
      return base::TimeFormatTimeOfDay(event.start);
    case When::kTomorrow:
      return l10n_util::GetStringFUTF16(IDS_AUX_APP_PREVIEW_TOMORROW_AT,
                                        base::TimeFormatTimeOfDay(event.start));
    case When::kLater:
      return WeekdayAndTime(event.start);
  }
}

std::u16string UpdatedText(base::Time read, base::Time now) {
  return l10n_util::GetStringFUTF16(
      IDS_AUX_APP_PREVIEW_UPDATED,
      ui::TimeFormat::Simple(ui::TimeFormat::FORMAT_ELAPSED, ui::TimeFormat::LENGTH_SHORT,
                             std::max(base::TimeDelta(), now - read)));
}

// What the card says beyond the picture, from what the source holds.
struct Meeting {
  std::u16string when;
  std::u16string title;
  std::optional<app_preview::MeetingLink> join;
  // Under way or about to start: its Join is the card's one accent.
  bool soon = false;
  bool operator==(const Meeting&) const = default;
};
struct Message {
  std::u16string sender;
  std::u16string subject;
  bool operator==(const Message&) const = default;
};
// What a calendar card offers while it has no calendar to show.
enum class Offer {
  kNone,
  // macOS Calendar hasn't been asked: its prompt.
  kShowMeetings,
  // Calendar access was refused: System Settings' Calendars list.
  kPrivacySettings,
  // Every calendar is off and none is added by address: Settings.
  kSettings,
};
struct Smart {
  std::u16string heading;
  std::vector<Meeting> meetings;
  std::vector<Message> mail;
  std::u16string note;
  Offer offer = Offer::kNone;
  bool operator==(const Smart&) const = default;
  bool empty() const {
    return heading.empty() && meetings.empty() && mail.empty() && note.empty() &&
           offer == Offer::kNone;
  }
};

Smart MailSmart(const app_preview::WebApp& app, const std::u16string& title,
                AuxAppPreviewSource& source, base::Time now) {
  Smart smart;
  if (app.provider != Provider::kGmail) {
    // Other mail apps say their count in the tab's title, as "Inbox (3)".
    if (const auto unread = app_preview::UnreadFromTitle(title)) {
      smart.heading = l10n_util::GetPluralStringFUTF16(IDS_AUX_APP_PREVIEW_UNREAD, *unread);
    }
    return smart;
  }
  source.Want(app, kMailFresh);
  const auto* mail = source.MailFor(app.account);
  if (!mail)
    return smart;
  if (!mail->summary) {
    if (mail->failed)
      smart.note = l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_MAIL_UNAVAILABLE);
    return smart;
  }
  smart.heading =
      l10n_util::GetPluralStringFUTF16(IDS_AUX_APP_PREVIEW_UNREAD, mail->summary->unread);
  for (const auto& message : mail->summary->latest) {
    smart.mail.push_back({base::UTF8ToUTF16(message.sender),
                          base::UTF8ToUTF16(message.subject)});
  }
  if (mail->failed || now - mail->read > kStale)
    smart.note = UpdatedText(mail->read, now);
  return smart;
}

Smart CalendarSmart(AuxAppPreviewSource& source, base::Time now) {
  Smart smart;
  source.WantMeetings(kMeetingsFresh);
  const auto& meetings = source.meetings();
  if (!meetings.configured) {
    using Access = AuxMacCalendar::Access;
    switch (meetings.mac_access) {
      case Access::kNotDetermined:
        smart.offer = Offer::kShowMeetings;
        break;
      case Access::kDenied:
      case Access::kRestricted:
        smart.note = l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_CALENDAR_DENIED);
        smart.offer = Offer::kPrivacySettings;
        break;
      case Access::kGranted:
        smart.offer = Offer::kSettings;
        break;
    }
    return smart;
  }
  if (meetings.read.is_null()) {
    if (meetings.failed)
      smart.note = l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_CALENDAR_UNAVAILABLE);
    return smart;
  }
  for (const auto& event : app_preview::UpcomingMeetings(meetings.events, now, kMeetings)) {
    smart.meetings.push_back(
        {WhenText(event, now),
         event.title.empty() ? l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_BUSY)
                             : base::UTF8ToUTF16(event.title),
         event.join, event.start - now <= app_preview::kHintLead});
  }
  if (smart.meetings.empty())
    smart.note = l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_NO_MEETINGS);
  else if (meetings.failed || now - meetings.read > kStale)
    smart.note = UpdatedText(meetings.read, now);
  return smart;
}

// A line of the card in the pane's ink.
class CardLabel final : public views::Label {
  METADATA_HEADER(CardLabel, views::Label)

 public:
  CardLabel(const std::u16string& text, int size, gfx::Font::Weight weight, bool secondary)
      : views::Label(text), secondary_(secondary) {
    SetHorizontalAlignment(gfx::ALIGN_LEFT);
    SetAutoColorReadabilityEnabled(false);
    SetElideBehavior(gfx::ELIDE_TAIL);
    SetFontList(font_list().Derive(size - font_list().GetFontSize(), gfx::Font::NORMAL,
                                   weight));
    SetCanProcessEventsWithinSubtree(false);
  }

 private:
  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    const PopupSurface surface = GetPopupSurface(*this);
    SetEnabledColor(secondary_ ? surface.secondary : surface.text);
  }

  const bool secondary_;
};
BEGIN_METADATA(CardLabel)
END_METADATA

// Join, or the offer to show meetings: a pill in the pane's row fill, or in
// the accent when the meeting is under way or about to start.
class CardButton final : public views::LabelButton {
  METADATA_HEADER(CardButton, views::LabelButton)

 public:
  CardButton(PressedCallback pressed, const std::u16string& text, bool accent)
      : views::LabelButton(std::move(pressed), text), accent_(accent) {
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(3, 10)));
    label()->SetFontList(label()->font_list().Derive(
        12 - label()->font_list().GetFontSize(), gfx::Font::NORMAL, gfx::Font::Weight::MEDIUM));
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
    views::InstallPillHighlightPathGenerator(this);
    views::FocusRing::Install(this);
  }

 private:
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    if (!GetColorProvider())
      return;
    const PopupSurface surface = GetPopupSurface(*this);
    const SkColor ink =
        accent_ ? GetColorProvider()->GetColor(ui::kColorButtonForegroundProminent) : surface.text;
    for (auto state : {STATE_NORMAL, STATE_HOVERED, STATE_PRESSED})
      SetTextColor(state, ink);
  }
  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    if (accent_) {
      SkColor fill = GetColorProvider()->GetColor(ui::kColorButtonBackgroundProminent);
      if (GetState() == STATE_PRESSED)
        fill = SkColorSetA(fill, 0xd9);
      flags.setColor(fill);
    } else {
      flags.setColor(GetState() == STATE_PRESSED ? surface.row_pressed : surface.row);
    }
    const gfx::RectF bounds(GetLocalBounds());
    canvas->DrawRoundRect(bounds, bounds.height() / 2, flags);
  }

  const bool accent_;
};
BEGIN_METADATA(CardButton)
END_METADATA

// The page's picture, filling its frame from the top as the hover card's
// does, in the corner concentric with the pane's.
class CardPicture final : public views::View {
  METADATA_HEADER(CardPicture, views::View)

 public:
  CardPicture() {
    SetCanProcessEventsWithinSubtree(false);
    GetViewAccessibility().SetIsIgnored(true);
  }
  void SetPicture(const gfx::ImageSkia& picture) {
    picture_ = picture;
    SetVisible(!picture_.isNull());
    PreferredSizeChanged();
    SchedulePaint();
  }

 private:
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    const int width = kWidth - 2 * kInset;
    if (picture_.isNull())
      return gfx::Size(width, 0);
    // The page's own shape, within a band that keeps the card calm.
    const float aspect = std::clamp(
        static_cast<float>(picture_.height()) / std::max(1, picture_.width()), 0.5f, 0.66f);
    return gfx::Size(width, std::round(width * aspect));
  }
  void OnPaint(gfx::Canvas* canvas) override {
    if (picture_.isNull())
      return;
    const gfx::RectF bounds(GetLocalBounds());
    const float radius = PopupRadiusAt(kInset);
    gfx::ScopedCanvas scoped(canvas);
    canvas->ClipPath(SkPath::RRect(SkRRect::MakeRectXY(gfx::RectFToSkRect(bounds), radius,
                                                       radius)),
                     /*do_anti_alias=*/true);
    // Cover the frame, keeping the page's top in view.
    const float scale = std::max(bounds.width() / picture_.width(),
                                 bounds.height() / picture_.height());
    const int source_width = std::round(bounds.width() / scale);
    const int source_height = std::round(bounds.height() / scale);
    canvas->DrawImageInt(picture_, (picture_.width() - source_width) / 2, 0, source_width,
                         source_height, 0, 0, width(), height(), /*filter=*/true);
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1);
    edge.setColor(GetPopupSurface(*this).hairline);
    gfx::RectF line = bounds;
    line.Inset(0.5f);
    canvas->DrawRoundRect(line, radius - 0.5f, edge);
  }

  gfx::ImageSkia picture_;
};
BEGIN_METADATA(CardPicture)
END_METADATA

class CardSeparator final : public views::View {
  METADATA_HEADER(CardSeparator, views::View)

 public:
  CardSeparator() { SetPreferredSize(gfx::Size(kWidth, 1)); }

 private:
  void OnPaint(gfx::Canvas* canvas) override {
    canvas->FillRect(gfx::Rect(kTextInset, 0, width() - 2 * kTextInset, 1),
                     GetPopupSurface(*this).separator);
  }
};
BEGIN_METADATA(CardSeparator)
END_METADATA

std::unique_ptr<views::View> Column(int spacing) {
  auto column = std::make_unique<views::View>();
  column->SetLayoutManager(std::make_unique<views::BoxLayout>(
                               views::BoxLayout::Orientation::kVertical, gfx::Insets(), spacing))
      ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
  return column;
}

}  // namespace

// The card's whole face: a click on it (outside its buttons) opens the pin,
// and the pointer over it keeps it up.
class AuxAppPreviewCard final : public views::BubbleDialogDelegate {
 public:
  AuxAppPreviewCard(AuxAppPreviewController& controller, views::View& anchor)
      : views::BubbleDialogDelegate(&anchor, views::BubbleBorder::LEFT_TOP,
                                    views::BubbleBorder::DIALOG_SHADOW),
        controller_(controller) {
    SetBackgroundColor(ui::kColorMenuBackground);
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets());
    set_fixed_width(kWidth);
    set_corner_radius(frame_metrics::PopoverRadius());
    // It never takes focus from the window: the pointer only rests here.
    SetCanActivate(false);
    set_close_on_deactivate(false);
    set_focus_traversable_from_anchor_view(false);
    set_adjust_if_offscreen(true);
    face_ = SetContentsView(std::make_unique<Face>(*this));
  }

  // `picture` is null for a card without one: a mail or calendar app's,
  // which is its header and what the app says.
  void Update(const gfx::ImageSkia* picture,
              const AuxAppPreviewController::Target& target,
              const Smart& smart) {
    // The same words: the views stay, so a hovered button keeps its state.
    const bool asleep = !target.tab.Get();
    auto shown = std::make_tuple(!!picture, target.title, std::string(target.url.host()),
                                 target.favicon, asleep, smart);
    if (shown_ == shown) {
      if (picture)
        SetPicture(*picture);
      return;
    }
    shown_ = std::move(shown);
    face_->RemoveAllChildViews();
    picture_ = nullptr;
    views::View* column = face_.get();
    if (picture) {
      auto* picture_view = column->AddChildView(std::make_unique<CardPicture>());
      picture_view->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(kInset, kInset, 0, kInset));
      picture_view->SetPicture(*picture);
      picture_ = picture_view;
    }

    // The pin: its icon, title and site.
    auto header = std::make_unique<views::View>();
    auto* row = header->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(10, kTextInset), 8));
    row->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    auto* icon = header->AddChildView(std::make_unique<views::ImageView>(target.favicon));
    icon->SetImageSize(gfx::Size(kFavicon, kFavicon));
    icon->SetCanProcessEventsWithinSubtree(false);
    auto* names = header->AddChildView(Column(1));
    row->SetFlexForView(names, 1);
    names->AddChildView(std::make_unique<CardLabel>(target.title, 13,
                                                    gfx::Font::Weight::SEMIBOLD, false));
    std::u16string site = base::UTF8ToUTF16(target.url.host());
    if (asleep) {
      site = l10n_util::GetStringFUTF16(IDS_AUX_APP_PREVIEW_SITE_ASLEEP, site);
    }
    names->AddChildView(std::make_unique<CardLabel>(site, 11, gfx::Font::Weight::NORMAL, true));
    column->AddChildView(std::move(header));

    if (!smart.empty())
      AddSmart(*column, smart);
    face_->GetViewAccessibility().SetName(
        l10n_util::GetStringFUTF16(IDS_AUX_APP_PREVIEW_CARD_NAME, target.title));
    SetAccessibleTitle(l10n_util::GetStringFUTF16(IDS_AUX_APP_PREVIEW_CARD_NAME, target.title));
    if (GetWidget()) {
      SizeToContents();
      HoverAgain();
    }
  }

  void SetPicture(const gfx::ImageSkia& picture) {
    if (!picture_)
      return;
    const bool resized = picture_->GetVisible() == picture.isNull();
    picture_->SetPicture(picture);
    if (resized && GetWidget())
      SizeToContents();
  }

 private:
  // The card's views were just replaced, the one under the pointer with
  // them, and the root view forgets which one that was: until the pointer
  // moves again, its leaving the card would go unheard and the card would
  // stay. So the card asks where the pointer is now: still on the card, the
  // root view takes up the new view under it; already gone, the card was
  // left.
  void HoverAgain() {
    views::Widget* widget = GetWidget();
    if (!widget->IsVisible())
      return;
    widget->LayoutRootViewIfNecessary();
    const bool hovered = face_->IsMouseHovered();
    if (hovered)
      widget->SynthesizeMouseMoveEvent();
    controller_->CardHovered(hovered);
  }

  class Face final : public views::View {
    METADATA_HEADER(Face, views::View)

   public:
    explicit Face(AuxAppPreviewCard& card) : card_(card) {
      SetLayoutManager(std::make_unique<views::BoxLayout>(
                           views::BoxLayout::Orientation::kVertical))
          ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
      SetNotifyEnterExitOnChild(true);
      GetViewAccessibility().SetRole(ax::mojom::Role::kButton);
    }

   private:
    void OnMouseEntered(const ui::MouseEvent&) override { card_->controller_->CardHovered(true); }
    void OnMouseExited(const ui::MouseEvent&) override { card_->controller_->CardHovered(false); }
    bool OnMousePressed(const ui::MouseEvent& event) override {
      return event.IsOnlyLeftMouseButton();
    }
    void OnMouseReleased(const ui::MouseEvent& event) override {
      if (event.IsOnlyLeftMouseButton() && HitTestPoint(event.location()))
        card_->controller_->OpenTarget();
    }
    ui::Cursor GetCursor(const ui::MouseEvent&) override {
      return ui::mojom::CursorType::kHand;
    }

    const raw_ref<AuxAppPreviewCard> card_;
  };

  void AddSmart(views::View& column, const Smart& smart) {
    column.AddChildView(std::make_unique<CardSeparator>());
    auto* body = column.AddChildView(Column(8));
    body->SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(10, kTextInset)));
    if (!smart.heading.empty()) {
      body->AddChildView(std::make_unique<CardLabel>(smart.heading, 12,
                                                     gfx::Font::Weight::SEMIBOLD, false));
    }
    for (const auto& message : smart.mail) {
      auto* lines = body->AddChildView(Column(0));
      lines->AddChildView(std::make_unique<CardLabel>(message.sender, 12,
                                                      gfx::Font::Weight::MEDIUM, false));
      lines->AddChildView(std::make_unique<CardLabel>(message.subject, 12,
                                                      gfx::Font::Weight::NORMAL, true));
    }
    for (const auto& meeting : smart.meetings) {
      auto* line = body->AddChildView(std::make_unique<views::View>());
      auto* layout = line->SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 8));
      layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
      auto* lines = line->AddChildView(Column(0));
      layout->SetFlexForView(lines, 1);
      lines->AddChildView(std::make_unique<CardLabel>(meeting.when, 11,
                                                      gfx::Font::Weight::MEDIUM, true));
      lines->AddChildView(std::make_unique<CardLabel>(meeting.title, 12,
                                                      gfx::Font::Weight::NORMAL, false));
      if (meeting.join) {
        auto* join = line->AddChildView(std::make_unique<CardButton>(
            base::BindRepeating(&AuxAppPreviewController::Join,
                                base::Unretained(&controller_.get()), meeting.join->url),
            l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_JOIN), meeting.soon));
        const std::u16string name = l10n_util::GetStringFUTF16(
            IDS_AUX_APP_PREVIEW_JOIN_NAME, meeting.title, ServiceName(meeting.join->service));
        join->SetTooltipText(name);
        join->GetViewAccessibility().SetName(name);
      }
    }
    // A note says how fresh what is shown is, or why an offer is made: it
    // comes before the offer.
    if (!smart.note.empty()) {
      auto* note = body->AddChildView(std::make_unique<CardLabel>(
          smart.note, 11, gfx::Font::Weight::NORMAL, true));
      note->SetMultiLine(true);
    }
    if (smart.offer != Offer::kNone) {
      auto* offer = body->AddChildView(std::make_unique<views::View>());
      offer->SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kHorizontal));
      auto* controller = &controller_.get();
      switch (smart.offer) {
        case Offer::kShowMeetings:
          offer->AddChildView(std::make_unique<CardButton>(
              base::BindRepeating(&AuxAppPreviewController::ShowMeetings,
                                  base::Unretained(controller)),
              l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_SHOW_MEETINGS), false));
          break;
        case Offer::kPrivacySettings:
          offer->AddChildView(std::make_unique<CardButton>(
              base::BindRepeating(&AuxAppPreviewController::OpenCalendarPrivacy,
                                  base::Unretained(controller)),
              l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_OPEN_PRIVACY), false));
          break;
        case Offer::kSettings:
          offer->AddChildView(std::make_unique<CardButton>(
              base::BindRepeating(&AuxAppPreviewController::ShowSettings,
                                  base::Unretained(controller)),
              l10n_util::GetStringUTF16(IDS_AUX_APP_PREVIEW_CHOOSE_CALENDARS), false));
          break;
        case Offer::kNone:
          break;
      }
    }
  }

  const raw_ref<AuxAppPreviewController> controller_;
  raw_ptr<views::View> face_ = nullptr;
  raw_ptr<CardPicture> picture_ = nullptr;
  std::optional<std::tuple<bool, std::u16string, std::string, ui::ImageModel, bool, Smart>>
      shown_;
};

BEGIN_METADATA(AuxAppPreviewCard, Face)
END_METADATA

DEFINE_USER_DATA(AuxAppPreviewController);

AuxAppPreviewController::Target::Target() = default;
AuxAppPreviewController::Target::Target(Target&&) = default;
AuxAppPreviewController::Target& AuxAppPreviewController::Target::operator=(Target&&) =
    default;
AuxAppPreviewController::Target::~Target() = default;

// static
AuxAppPreviewController* AuxAppPreviewController::Get(BrowserWindowInterface& browser) {
  return Get(browser.GetUnownedUserDataHost());
}

// static
AuxAppPreviewController* AuxAppPreviewController::Start(BrowserWindowInterface& browser) {
  if (browser.IsDeleteScheduled() || !browser.GetProfile())
    return nullptr;
  // The profile's pictures watch the switch even while it is off: turning
  // previews off deletes them.
  AuxAppPreviewPictures::For(*browser.GetProfile());
  if (auto* controller = Get(browser))
    return controller;
  // It goes with its window (BrowserDidClose).
  return new AuxAppPreviewController(browser);
}

// static
AuxAppPreviewController* AuxAppPreviewController::For(BrowserWindowInterface& browser) {
  return browser.GetProfile() && Enabled(*browser.GetProfile()) ? Start(browser) : nullptr;
}

// static
bool AuxAppPreviewController::Enabled(Profile& profile) {
  return profile.GetPrefs()->GetBoolean(AuxAppPreviewSource::kEnabledPref);
}

AuxAppPreviewController::AuxAppPreviewController(BrowserWindowInterface& browser)
    : browser_(browser), user_data_(browser.GetUnownedUserDataHost(), *this) {
  closed_ = browser.RegisterBrowserDidClose(base::BindRepeating(
      [](AuxAppPreviewController* controller, BrowserWindowInterface*) { delete controller; },
      base::Unretained(this)));
  browser.GetTabStripModel()->AddObserver(this);
}

AuxAppPreviewController::~AuxAppPreviewController() {
  TabStripModelObserver::StopObservingAll(this);
  Close();
}

void AuxAppPreviewController::Hover(views::View& anchor, Target target) {
  hide_timer_.Stop();
  const bool same = anchor_ == &anchor;
  SetAnchor(&anchor);
  target_ = std::move(target);
  if (widget_) {
    if (same) {
      Refresh();
      return;
    }
    // A card is up: it moves to the new pin at once, as hover cards do. The
    // old pin's hold on the sidebar lasts until the new one has its own, so
    // the sidebar never sees a moment without one and slides away between.
    auto held = std::move(sidebar_hold_);
    Close();
    Show();
    return;
  }
  // As hover cards: none opens over a window in the back.
  if (!frame_metrics::WindowInFront(anchor.GetWidget())) {
    show_timer_.Stop();
    return;
  }
  if (!show_timer_.IsRunning() || !same) {
    show_timer_.Start(FROM_HERE, base::Milliseconds(frame_metrics::kHoverIntentMs), this,
                      &AuxAppPreviewController::Show);
  }
}

void AuxAppPreviewController::UpdateTarget(const views::View& anchor, Target target) {
  if (anchor_ != &anchor)
    return;
  target_ = std::move(target);
  Refresh();
}

void AuxAppPreviewController::Unhover(views::View& anchor) {
  if (anchor_ != &anchor)
    return;
  if (!widget_) {
    show_timer_.Stop();
    SetAnchor(nullptr);
    return;
  }
  if (!card_hovered_)
    hide_timer_.Start(FROM_HERE, kHideGrace, this, &AuxAppPreviewController::Dismiss);
}

void AuxAppPreviewController::UnhoverWithin(const views::View& container) {
  if (anchor_ && container.Contains(anchor_))
    Unhover(*anchor_);
}

void AuxAppPreviewController::Dismiss() {
  show_timer_.Stop();
  hide_timer_.Stop();
  Close();
  SetAnchor(nullptr);
  target_ = Target();
}

bool AuxAppPreviewController::IsShowingFor(const views::View& anchor) const {
  return widget_ && anchor_ == &anchor;
}

void AuxAppPreviewController::CardHovered(bool hovered) {
  if (std::exchange(card_hovered_, hovered) == hovered)
    return;
  if (hovered) {
    hide_timer_.Stop();
    return;
  }
  // Back on the pin, which holds the card until the pointer leaves it too
  // (the two windows' enter and leave can come in either order).
  if (anchor_ && anchor_->IsMouseHovered())
    return;
  hide_timer_.Start(FROM_HERE, kHideGrace, this, &AuxAppPreviewController::Dismiss);
}

void AuxAppPreviewController::OpenTarget() {
  auto open = target_.open;
  Dismiss();
  if (open)
    open.Run();
}

void AuxAppPreviewController::Join(const GURL& meeting) {
  Dismiss();
  // The meeting's own page, which hands over to its app when there is one.
  browser_->OpenGURL(meeting, WindowOpenDisposition::kNewForegroundTab);
}

void AuxAppPreviewController::ShowSettings() {
  Dismiss();
  OpenAccountRoute(*browser_, "/settings/appearance");
}

void AuxAppPreviewController::ShowMeetings() {
  // The card stays: the meetings come into it once the prompt is answered.
  AuxAppPreviewSource::For(*browser_->GetProfile()).RequestMacCalendar();
}

void AuxAppPreviewController::OpenCalendarPrivacy() {
  Dismiss();
  AuxMacCalendar::OpenPrivacySettings();
}

void AuxAppPreviewController::SetAnchor(views::View* anchor) {
  if (anchor_ == anchor)
    return;
  anchor_observation_.Reset();
  window_observation_.RemoveAllObservations();
  anchor_ = anchor;
  if (!anchor_)
    return;
  anchor_observation_.Observe(anchor_);
  // The pin's window, and the browser window when the pin's is a child of it.
  // Auto-hide's sidebar over the page isn't another window: it is the browser
  // window's own sidebar region, held out while the card is up (HoldSidebar).
  if (views::Widget* window = anchor_->GetWidget()) {
    window_observation_.AddObservation(window);
    if (views::Widget* top = window->GetTopLevelWidget(); top && top != window)
      window_observation_.AddObservation(top);
  }
}

void AuxAppPreviewController::Show() {
  if (!anchor_ || !frame_metrics::WindowInFront(anchor_->GetWidget()) ||
      !anchor_->IsDrawn() || widget_ || !Enabled(*browser_->GetProfile())) {
    return;
  }
  if (views::Widget* window = anchor_->GetWidget()) {
    ShortcutTip::DismissInSubtree(window->GetRootView());
  }
  auto card = std::make_unique<AuxAppPreviewCard>(*this, *anchor_);
  card_ = card.get();
  views::Widget* widget = CreateAuxBubble(std::move(card));
  widget_ = widget->GetWeakPtr();
  card_->RegisterWindowClosingCallback(base::BindOnce(
      [](base::WeakPtr<AuxAppPreviewController> controller,
         base::WeakPtr<views::Widget> closing) {
        // Close() clears card_ before it closes the window itself. And only
        // the card that is up now: a card Close() put away finishes closing
        // after its fade, by when the next pin's card can be up, and that one
        // must stay this controller's to put away.
        if (!controller || !controller->card_ ||
            controller->widget_.get() != closing.get()) {
          return;
        }
        // The window closed on its own: let go of everything the card held,
        // the sidebar included, as Close() does.
        controller->card_ = nullptr;
        controller->widget_ = nullptr;
        controller->Close();
      },
      weak_.GetWeakPtr(), widget->GetWeakPtr()));
  card_hovered_ = false;
  live_picture_ = false;
  with_picture_.reset();
  // Decides whether the card has a picture, and watches it if so, before
  // the card shows: it never shows one only to drop it.
  Refresh();
  // Escape puts it away even while the page has the keyboard.
  if (auto* focus = anchor_->GetFocusManager()) {
    focus->RegisterAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE),
                               ui::AcceleratorManager::kHighPriority, this);
  }
  outside_press_ = std::make_unique<MouseDownMonitor>(base::BindRepeating(
      [](AuxAppPreviewController* controller, gfx::NativeWindow window, const gfx::Point&) {
        if (!controller->widget_ || window != controller->widget_->GetNativeWindow())
          controller->Dismiss();
      },
      base::Unretained(this)));
  source_changed_ = AuxAppPreviewSource::For(*browser_->GetProfile())
                        .AddChangedCallback(base::BindRepeating(
                            &AuxAppPreviewController::Refresh, base::Unretained(this)));
  tick_.Start(FROM_HERE, kTick, this, &AuxAppPreviewController::Refresh);
  sidebar_hold_ = HoldSidebar(*browser_, *anchor_);
  AnimateAsPopover(*widget);
  widget->ShowInactive();
}

void AuxAppPreviewController::Refresh() {
  if (!card_)
    return;
  // Turned off while the card is up: the source says so at once.
  if (!Enabled(*browser_->GetProfile())) {
    Dismiss();
    return;
  }
  const base::Time now = base::Time::Now();
  auto* tab = target_.tab.Get();
  // The live tab's page; the pin's own address until it has committed one.
  const GURL live =
      tab && tab->GetContents() ? tab->GetContents()->GetLastCommittedURL() : GURL();
  const GURL& url = live.is_valid() ? live : target_.url;
  const auto app = app_preview::IdentifyWebApp(url);
  if (tab && tab->GetContents())
    target_.title = tab->GetContents()->GetTitle();
  auto& source = AuxAppPreviewSource::For(*browser_->GetProfile());
  Smart smart;
  if (app.kind == AppKind::kMail)
    smart = MailSmart(app, target_.title, source, now);
  else if (app.kind == AppKind::kCalendar)
    smart = CalendarSmart(source, now);
  // The page changed between an app and another page: the picture follows.
  const bool with_picture = ShowsPicture(url);
  if (std::exchange(with_picture_, with_picture) != with_picture)
    WatchPicture();
  card_->Update(with_picture ? &picture_ : nullptr, target_, smart);
}

void AuxAppPreviewController::WatchPicture() {
  thumbnail_subscription_.reset();
  thumbnail_.reset();
  picture_ = gfx::ImageSkia();
  live_picture_ = false;
  // A mail or calendar app's card has no picture.
  if (!with_picture_.value_or(false))
    return;
  auto* tab = target_.tab.Get();
  // The tab on screen is the page itself: no picture of it.
  if (tab && tab->IsActivated())
    return;
  if (auto* helper = tab ? ThumbnailTabHelper::From(tab) : nullptr) {
    thumbnail_ = helper->thumbnail();
    thumbnail_subscription_ = thumbnail_->Subscribe();
    thumbnail_subscription_->SetSizeHint(gfx::Size(2 * kWidth, 2 * kWidth));
    thumbnail_subscription_->SetUncompressedImageCallback(base::BindRepeating(
        [](AuxAppPreviewController* controller, gfx::ImageSkia image) {
          controller->live_picture_ = true;
          controller->PictureChanged(std::move(image));
        },
        base::Unretained(this)));
    thumbnail_subscription_->SetCompressedImageCallback(base::BindRepeating(
        [](base::WeakPtr<AuxAppPreviewController> controller, std::string key,
           ThumbnailImage::CompressedThumbnailData data) {
          if (controller)
            AuxAppPreviewPictures::For(*controller->browser_->GetProfile()).Store(key, std::move(data));
        },
        weak_.GetWeakPtr(), target_.key));
    thumbnail_->RequestThumbnailImage();
    thumbnail_->RequestCompressedThumbnailData();
  }
  // Until the live picture comes, or while the pin sleeps: the last one.
  AuxAppPreviewPictures::For(*browser_->GetProfile())
      .Load(target_.key, base::BindOnce(
                             [](base::WeakPtr<AuxAppPreviewController> controller,
                                std::string key, gfx::ImageSkia image) {
                               if (controller && !controller->live_picture_ &&
                                   controller->with_picture_.value_or(false) &&
                                   controller->target_.key == key) {
                                 controller->PictureChanged(std::move(image));
                               }
                             },
                             weak_.GetWeakPtr(), target_.key));
}

void AuxAppPreviewController::PictureChanged(gfx::ImageSkia picture) {
  picture_ = std::move(picture);
  if (card_)
    card_->SetPicture(picture_);
}

void AuxAppPreviewController::Close() {
  tick_.Stop();
  source_changed_ = {};
  outside_press_.reset();
  thumbnail_subscription_.reset();
  thumbnail_.reset();
  if (anchor_) {
    if (auto* focus = anchor_->GetFocusManager())
      focus->UnregisterAccelerators(this);
  }
  card_hovered_ = false;
  if (widget_) {
    card_ = nullptr;
    std::exchange(widget_, nullptr)->Close();
  }
  // Last: letting the sidebar go can slide it away and hide the pin, which
  // comes back here through Dismiss.
  std::exchange(sidebar_hold_, nullptr).reset();
}

void AuxAppPreviewController::OnViewIsDeleting(views::View*) {
  Dismiss();
}

void AuxAppPreviewController::OnViewRemovedFromWidget(views::View*) {
  Dismiss();
}

void AuxAppPreviewController::OnViewVisibilityChanged(views::View*,
                                                      views::View*,
                                                      bool visible) {
  if (!visible || (anchor_ && !anchor_->IsDrawn()))
    Dismiss();
}

void AuxAppPreviewController::OnWidgetVisibilityChanged(views::Widget*, bool visible) {
  // The window was minimized or hidden. The card is its child window and hides
  // with it, the pointer on it or not; kept, it would come back with the
  // window under a pointer that has long left it, with no exit to put it away.
  if (!visible)
    Dismiss();
}

void AuxAppPreviewController::OnWidgetActivationChanged(views::Widget*, bool active) {
  // Another app or window came to the front. The pointer on the card keeps
  // it: Show My Meetings raises macOS's own prompt, and the meetings come
  // into the card once it is answered.
  if (!active && !card_hovered_)
    Dismiss();
}

void AuxAppPreviewController::OnWidgetDestroying(views::Widget*) {
  Dismiss();
}

bool AuxAppPreviewController::AcceleratorPressed(const ui::Accelerator&) {
  if (!widget_)
    return false;
  Dismiss();
  return true;
}

bool AuxAppPreviewController::CanHandleAccelerators() const {
  return !!widget_;
}

void AuxAppPreviewController::OnTabStripModelChanged(TabStripModel* model,
                                                     const TabStripModelChange& change,
                                                     const TabStripSelectionChange& selection) {
  // Off, nothing is taken.
  if (!Enabled(*browser_->GetProfile()))
    return;
  // A pin's last picture is kept as it goes to sleep, and as the person leaves
  // it, so its card still shows its page.
  auto keep = [this](tabs::TabInterface* tab) {
    // Pins only: tiles and pinned folders' pages are pinned tabs. A mail or
    // calendar app's card shows no picture, so none is kept of it.
    if (!tab || !tab->IsPinned() || !tab->GetContents() ||
        !ShowsPicture(tab->GetContents()->GetLastCommittedURL())) {
      return;
    }
    const auto key = PictureKey(*tab->GetContents());
    auto* helper = key ? ThumbnailTabHelper::From(tab) : nullptr;
    if (helper && helper->thumbnail())
      AuxAppPreviewPictures::For(*browser_->GetProfile()).Store(*key, helper->thumbnail()->data());
  };
  if (const auto* remove = change.type() == TabStripModelChange::kRemoved
                               ? change.GetRemove()
                               : nullptr) {
    for (const auto& removed : remove->contents)
      keep(removed.tab);
  }
  if (selection.active_tab_changed())
    keep(selection.old_tab);
  if (auto* tab = target_.tab.Get(); tab && widget_ && selection.active_tab_changed() &&
                                     (tab == selection.old_tab || tab == selection.new_tab)) {
    // Shown or hidden now: the picture follows.
    WatchPicture();
  }
}

}  // namespace aux
