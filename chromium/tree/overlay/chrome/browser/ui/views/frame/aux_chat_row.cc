// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_chat_row.h"
#include "chrome/browser/ui/views/frame/aux_display_clock.h"

#include <algorithm>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/i18n/time_formatting.h"
#include "base/memory/raw_ref.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "cc/paint/paint_flags.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_library_folder_row.h"
#include "chrome/browser/ui/views/frame/aux_window_seen.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/grit/aux_library_strings.h"
#include "chrome/grit/generated_resources.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/color/color_provider_key.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/throb_animation.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/paint_throbber.h"
#include "ui/gfx/text_utils.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/button_controller.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/vector_icons.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

#include "chrome/browser/ui/views/frame/aux_chat_icons.inc"

// The row's frame: content inset from its edges, and the room a row keeps
// above and below its contents.
constexpr int kInset = 8;
constexpr int kVerticalInset = 6;
constexpr int kIconSize = 16;
constexpr int kPinGap = 4;
// A Library row leaves this between its title and its pill or controls.
constexpr int kStatusGap = 4;
constexpr int kControlSize = 24;
constexpr int kControlGap = 4;
// Two-line rows: a sidebar row with its detail line, a Library row with its
// subtitle, which sits a little high so the pair reads centred.
constexpr int kDetailRowHeight = 46;
constexpr int kSubtitleRowHeight = 44;
constexpr int kSubtitleLift = 2;
// The focus highlight sits a point inside the row.
constexpr int kHighlightInset = 1;
constexpr int kLibraryRadius = 7;
// A sidebar row's fill keeps this radius whatever the window style.
constexpr int kSidebarFillRadius = 10;

constexpr int kTitleSize = 14;
constexpr int kDetailSize = 12;
constexpr int kDetailLineHeight = 15;
constexpr int kSubtitleSize = 11;
constexpr int kSubtitleLineHeight = 14;
constexpr int kBadgeSize = 12;
constexpr int kBadgeLineHeight = 14;
constexpr int kPillSize = 11;

// Ink alphas over the sidebar.
constexpr SkAlpha kTitleAlpha = 0xb8;
constexpr SkAlpha kTitleAlphaDark = 0xa6;
constexpr SkAlpha kStrongAlpha = 0xd9;
constexpr SkAlpha kSecondaryAlpha = 0x8c;
constexpr SkAlpha kArchiveAlpha = 0x73;
constexpr SkAlpha kHoverAlpha = 0x14;
constexpr SkAlpha kLibraryTitleAlpha = 0xcf;
constexpr SkAlpha kLibraryActiveAlpha = 0xf2;
constexpr SkAlpha kLibrarySubtitleAlpha = 0x9e;
constexpr SkAlpha kLibraryHoverAlpha = 0x0e;
constexpr SkAlpha kLibrarySelectedAlpha = 0x17;
constexpr SkAlpha kLibraryControlAlpha = 0xa8;
constexpr SkAlpha kLibraryControlHotAlpha = 0xef;
constexpr SkAlpha kPillFillAlpha = 0x0f;
constexpr SkAlpha kPillInkAlpha = 0x8c;

// The status colours: attention (it waits on the person), failure, unread.
constexpr SkColor kAttention = SkColorSetRGB(0x16, 0xa3, 0x4a);
constexpr SkColor kAttentionDark = SkColorSetRGB(0x22, 0xc5, 0x5e);
constexpr SkColor kFailed = SkColorSetRGB(0xfb, 0x71, 0x71);
constexpr SkColor kUnread = SkColorSetRGB(0x02, 0x84, 0xc7);
constexpr SkColor kUnreadDark = SkColorSetRGB(0x38, 0xb6, 0xf6);
constexpr SkAlpha kAttentionFillAlpha = 0x1a;
constexpr SkAlpha kFailedFillAlpha = 0x1f;

// The badge and the Library pill.
constexpr auto kBadgeInsets = gfx::Insets::VH(2, 8);
constexpr int kBadgeRadius = 999;
constexpr int kPillHeight = 18;
constexpr int kPillPadding = 7;
constexpr int kPillDot = 6;
constexpr int kPillDotGap = 5;
// The Working dot breathes between this share of its ink and all of it.
constexpr double kPillDotDim = 0.4;
constexpr base::TimeDelta kPillBreath = base::Milliseconds(1100);
constexpr float kUnreadRadius = 4;
constexpr int kThrobberSize = 16;
constexpr float kThrobberStroke = 1.5f;
constexpr base::TimeDelta kThrobberFrame = base::Microseconds(33000);
// A resting spinner draws this far into its turn.
constexpr base::TimeDelta kThrobberRest = base::Microseconds(550000);

constexpr base::TimeDelta kWarmDelay = base::Milliseconds(150);
constexpr base::TimeDelta kCoolRelease = base::Seconds(1);

bool Dark(const views::View& view) {
  const auto* widget = view.GetWidget();
  return widget &&
         widget->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark;
}

// The sidebar's neutral ink.
SkColor Color(const views::View& view, int alpha) {
  return SkColorSetA(Dark(view) ? SkColorSetRGB(0xfa, 0xfa, 0xfa)
                                : SkColorSetRGB(0x0a, 0x0a, 0x0a),
                     static_cast<SkAlpha>(alpha));
}

SkColor AttentionColor(const views::View& view) {
  return Dark(view) ? kAttentionDark : kAttention;
}

gfx::FontList RowFont(int size,
                      gfx::Font::Weight weight = gfx::Font::Weight::NORMAL) {
  const gfx::FontList base;
  return base.Derive(size - base.GetFontSize(), gfx::Font::NORMAL, weight);
}

std::unique_ptr<views::Label> RowLabel(const std::u16string& text, int size) {
  auto label = std::make_unique<views::Label>(text);
  label->SetCanProcessEventsWithinSubtree(false);
  label->SetAutoColorReadabilityEnabled(false);
  label->SetSubpixelRenderingEnabled(false);
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label->SetElideBehavior(gfx::FADE_TAIL);
  label->SetFontList(RowFont(size));
  return label;
}

bool SameDay(base::Time a, base::Time b) {
  base::Time::Exploded first, second;
  a.LocalExplode(&first);
  b.LocalExplode(&second);
  return first.year == second.year && first.month == second.month &&
         first.day_of_month == second.day_of_month;
}

// The line under a chat's title: a search hit's matching text, or when a
// limited chat's allowance resets and its branch.
std::u16string SecondLine(const Chat& chat) {
  if (!chat.match_snippet.empty()) return chat.match_snippet;
  std::vector<std::u16string> parts;
  if (chat.reset_at) {
    parts.push_back(l10n_util::GetStringFUTF16(
        IDS_AUX_CHAT_RESETS_AT,
        SameDay(*chat.reset_at, base::Time::Now())
            ? base::TimeFormatTimeOfDay(*chat.reset_at)
            : base::TimeFormatShortDateAndTime(*chat.reset_at)));
  }
  if (!chat.detail.empty()) parts.push_back(chat.detail);
  return base::JoinString(parts, u" \u00b7 ");
}

// The words for a chat's state mark, or 0 for none.
int StateMessage(ChatStatus status) {
  switch (status) {
    case ChatStatus::kRunning:
      return IDS_AUX_CHAT_STATE_WORKING;
    case ChatStatus::kFinishedUnread:
      return IDS_AUX_CHAT_STATE_DONE;
    case ChatStatus::kAwaitingApproval:
      return IDS_AUX_CHAT_AWAITING_APPROVAL;
    case ChatStatus::kAwaitingAnswer:
      return IDS_AUX_CHAT_AWAITING_ANSWER;
    case ChatStatus::kError:
      return IDS_AUX_CHAT_STATE_FAILED;
    case ChatStatus::kLimited:
      return IDS_AUX_CHAT_LIMITED;
    case ChatStatus::kAwaitingInboxEvents:
      return IDS_AUX_CHAT_STATE_WAITING;
    case ChatStatus::kIdle:
      return 0;
  }
  return 0;
}

// Watches whether anyone can see the browser window the row is in, or that
// its bubble opened from, for the animations that rest while nobody can.
// Outside a browser window they always run.
class Seen {
 public:
  void Watch(views::View& view, base::RepeatingClosure changed) {
    seen_.reset();
    for (auto* widget = view.GetWidget(); widget && !seen_;
         widget = widget->parent()) {
      if (auto* browser_view = BrowserView::GetBrowserViewForNativeWindow(
              widget->GetNativeWindow())) {
        seen_ = std::make_unique<AuxWindowSeen>(*browser_view->browser(),
                                                changed);
      }
    }
  }
  void Stop() { seen_.reset(); }
  bool seen() const { return !seen_ || seen_->seen(); }

 private:
  std::unique_ptr<AuxWindowSeen> seen_;
};

// "Awaiting approval", "Limited": a status word on a soft green capsule.
class ChatBadge : public views::Label {
  METADATA_HEADER(ChatBadge, views::Label)

 public:
  explicit ChatBadge(const std::u16string& text) : views::Label(text) {
    SetCanProcessEventsWithinSubtree(false);
    SetAutoColorReadabilityEnabled(false);
    SetSubpixelRenderingEnabled(false);
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetFontList(RowFont(kBadgeSize, gfx::Font::Weight::MEDIUM));
    SetLineHeight(kBadgeLineHeight);
    SetBorder(views::CreateEmptyBorder(kBadgeInsets));
  }

 protected:
  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    SetEnabledColor(AttentionColor(*this));
    SetBackground(views::CreateRoundedRectBackground(
        SkColorSetA(kAttention, kAttentionFillAlpha), kBadgeRadius));
  }
};
BEGIN_METADATA(ChatBadge)
END_METADATA

// A running chat's spinner, turning while its window can be seen.
class ChatThrobber : public views::View {
  METADATA_HEADER(ChatThrobber, views::View)

 public:
  ChatThrobber() {
    SetCanProcessEventsWithinSubtree(false);
    SetPreferredSize(gfx::Size(kControlSize, kControlSize));
  }

 protected:
  void AddedToWidget() override {
    views::View::AddedToWidget();
    seen_.Watch(*this, base::BindRepeating(&ChatThrobber::Update,
                                           base::Unretained(this)));
    Update();
  }
  void RemovedFromWidget() override {
    timer_.Stop();
    seen_.Stop();
    views::View::RemovedFromWidget();
  }
  void VisibilityChanged(views::View* starting_from, bool visible) override {
    views::View::VisibilityChanged(starting_from, visible);
    Update();
  }
  void OnPaint(gfx::Canvas* canvas) override {
    gfx::Rect bounds = GetLocalBounds();
    bounds.ClampToCenteredSize(gfx::Size(kThrobberSize, kThrobberSize));
    gfx::PaintThrobberSpinning(
        canvas, bounds, Color(*this, kStrongAlpha),
        timer_.IsRunning() ? base::TimeTicks::Now() - start_ : kThrobberRest,
        kThrobberStroke);
  }

 private:
  void Update() {
    // Nobody sees it spin in a minimised, put-away or covered window.
    if (!GetWidget() || !IsDrawn() || !seen_.seen()) {
      timer_.Stop();
      return;
    }
    if (timer_.IsRunning()) return;
    start_ = base::TimeTicks::Now();
    timer_.Start(FROM_HERE, kThrobberFrame,
                 static_cast<views::View*>(this), &views::View::SchedulePaint);
    SchedulePaint();
  }

  base::TimeTicks start_;
  base::RepeatingTimer timer_;
  Seen seen_;
};
BEGIN_METADATA(ChatThrobber)
END_METADATA

// Finished, not yet read.
class ChatUnreadDot : public views::View {
  METADATA_HEADER(ChatUnreadDot, views::View)

 public:
  ChatUnreadDot() {
    SetCanProcessEventsWithinSubtree(false);
    SetPreferredSize(gfx::Size(kControlSize, kControlSize));
  }

 protected:
  void OnPaint(gfx::Canvas* canvas) override {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(Dark(*this) ? kUnreadDark : kUnread);
    canvas->DrawCircle(gfx::PointF(width() * .5f, height() * .5f),
                       kUnreadRadius, flags);
  }
};
BEGIN_METADATA(ChatUnreadDot)
END_METADATA

// The Library's state pill: a dot and the inbox's word, and while the chat
// works or waits on the person, for how long ("Working 2m 14s"), its digits
// each in a cell as wide as the widest so the count doesn't shimmer.
class ChatPill : public views::View, public gfx::AnimationDelegate {
  METADATA_HEADER(ChatPill, views::View)

 public:
  // `resized` runs when the clock's text changes the pill's width.
  ChatPill(const ChatInbox& inbox, base::RepeatingClosure resized)
      : inbox_(inbox),
        resized_(std::move(resized)),
        label_(InboxStatusLabel(inbox)),
        font_(RowFont(kPillSize, gfx::Font::Weight::MEDIUM)) {
    SetCanProcessEventsWithinSubtree(false);
    for (char16_t digit = u'0'; digit <= u'9'; ++digit) {
      digit_width_ = std::max(
          digit_width_, gfx::GetStringWidth(std::u16string(1, digit), font_));
    }
    pulse_.SetThrobDuration(kPillBreath);
    width_ = TextWidth();
  }
  ~ChatPill() override = default;

  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    return gfx::Size(kPillPadding + kPillDot + kPillDotGap + width_ + kPillPadding,
                     kPillHeight);
  }

 protected:
  void AddedToWidget() override {
    views::View::AddedToWidget();
    seen_.Watch(*this,
                base::BindRepeating(&ChatPill::Update, base::Unretained(this)));
    Update();
  }
  void RemovedFromWidget() override {
    tick_.Stop();
    pulse_.Reset();
    seen_.Stop();
    views::View::RemovedFromWidget();
  }
  void VisibilityChanged(views::View* starting_from, bool visible) override {
    views::View::VisibilityChanged(starting_from, visible);
    Update();
  }
  void OnPaint(gfx::Canvas* canvas) override {
    // Red is only for Failed; Approval and Question wear the attention
    // green; the rest are ink.
    SkColor ink = LibraryInk(*this, kPillInkAlpha);
    SkColor fill = LibraryInk(*this, kPillFillAlpha);
    if (inbox_.status == InboxStatus::kApproval ||
        inbox_.status == InboxStatus::kQuestion) {
      ink = AttentionColor(*this);
      fill = SkColorSetA(kAttention, kAttentionFillAlpha);
    } else if (inbox_.status == InboxStatus::kFailed) {
      ink = kFailed;
      fill = SkColorSetA(kFailed, kFailedFillAlpha);
    }
    const gfx::Rect pill(0, (height() - kPillHeight) / 2, width(), kPillHeight);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(fill);
    canvas->DrawRoundRect(gfx::RectF(pill), kPillHeight / 2.f, flags);
    // A working chat's dot breathes, unless the person asked for less motion.
    const double breath = pulse_.is_animating() ? pulse_.GetCurrentValue() : 1.0;
    flags.setColor(SkColorSetA(
        ink, static_cast<SkAlpha>(SkColorGetA(ink) *
                                  (kPillDotDim + (1 - kPillDotDim) * breath))));
    canvas->DrawCircle(
        gfx::PointF(kPillPadding + kPillDot / 2.f, pill.CenterPoint().y()),
        kPillDot / 2.f, flags);
    int x = kPillPadding + kPillDot + kPillDotGap;
    const int label_width = gfx::GetStringWidth(label_, font_);
    canvas->DrawStringRect(label_, font_, ink,
                           gfx::Rect(x, pill.y(), label_width, kPillHeight));
    x += label_width;
    if (!Timed()) return;
    // Each character sits centred in its cell.
    for (const char16_t c : u" " + InboxElapsedLabel(inbox_)) {
      const std::u16string glyph(1, c);
      const int glyph_width = gfx::GetStringWidth(glyph, font_);
      const int cell = CellWidth(c);
      canvas->DrawStringRect(
          glyph, font_, ink,
          gfx::Rect(x + (cell - glyph_width) / 2, pill.y(), glyph_width,
                    kPillHeight));
      x += cell;
    }
  }
  void AnimationProgressed(const gfx::Animation*) override { SchedulePaint(); }

 private:
  bool Timed() const { return InboxTimed(inbox_) && inbox_.since > 0; }
  int CellWidth(char16_t c) const {
    return base::IsAsciiDigit(c) ? digit_width_
                                 : gfx::GetStringWidth(std::u16string(1, c), font_);
  }
  int TextWidth() const {
    int width = gfx::GetStringWidth(label_, font_);
    if (!Timed()) return width;
    for (const char16_t c : u" " + InboxElapsedLabel(inbox_))
      width += CellWidth(c);
    return width;
  }

  // Counts only while someone can see it: drawn, in a window on screen.
  void Update() {
    const bool live = GetWidget() && IsDrawn() && seen_.seen();
    if (live && Timed()) {
      if (!tick_.IsRunning()) Tick();
    } else {
      tick_.Stop();
    }
    const bool breathe = live && inbox_.status == InboxStatus::kWorking &&
                         !inbox_.waiting &&
                         gfx::Animation::ShouldRenderRichAnimation() &&
                         !gfx::Animation::PrefersReducedMotion();
    if (breathe && !pulse_.is_animating()) {
      pulse_.StartThrobbing(-1);
    } else if (!breathe && pulse_.is_animating()) {
      pulse_.Reset();
      SchedulePaint();
    }
  }

  // Repaints as each whole second of the count passes.
  void Tick() {
    const int width = TextWidth();
    if (width != width_) {
      width_ = width;
      PreferredSizeChanged();
      resized_.Run();
    }
    SchedulePaint();
    const int64_t elapsed = std::max<int64_t>(
        0, base::Time::Now().InMillisecondsSinceUnixEpoch() - inbox_.since);
    tick_.Start(FROM_HERE, base::Milliseconds(1000 - elapsed % 1000),
                base::BindOnce(&ChatPill::Tick, base::Unretained(this)));
  }

  const ChatInbox inbox_;
  const base::RepeatingClosure resized_;
  const std::u16string label_;
  const gfx::FontList font_;
  int digit_width_ = 0;
  int width_ = 0;
  base::OneShotTimer tick_;
  gfx::ThrobAnimation pulse_{this};
  aux::DisplayClock clock_{*this, {raw_ref<gfx::Animation>(pulse_)}};
  Seen seen_;
};
BEGIN_METADATA(ChatPill)
END_METADATA

// The row's archive (sidebar) or More actions (Library) control. It shows
// while it has focus itself, so the row hears when focus moves on from it.
class ChatActionButton : public views::ImageButton {
  METADATA_HEADER(ChatActionButton, views::ImageButton)

 public:
  ChatActionButton(PressedCallback callback, base::RepeatingClosure blurred)
      : views::ImageButton(std::move(callback)), blurred_(std::move(blurred)) {}

 protected:
  void OnBlur() override {
    views::ImageButton::OnBlur();
    blurred_.Run();
  }

 private:
  base::RepeatingClosure blurred_;
};
BEGIN_METADATA(ChatActionButton)
END_METADATA

// A Library row's Settle control. A press starts a drag the Library follows
// across rows; the release settles them. Pressed from the keyboard it settles
// its row.
class ChatSettleButton : public views::ImageButton {
  METADATA_HEADER(ChatSettleButton, views::ImageButton)

 public:
  ChatSettleButton(AuxChatRow& row,
                   AuxChatRow::SettleDrag& drag,
                   base::RepeatingClosure blurred)
      : views::ImageButton(base::BindRepeating(&ChatSettleButton::Activated,
                                               base::Unretained(this))),
        row_(row),
        drag_(drag),
        blurred_(std::move(blurred)) {}

  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (!event.IsOnlyLeftMouseButton()) return false;
    dragging_ = true;
    drag_->SettleDragStarted(*row_);
    // Returning true keeps the mouse here, so the drag's moves and its
    // release arrive even over other rows.
    return true;
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    if (!dragging_) return false;
    gfx::Point screen = event.location();
    views::View::ConvertPointToScreen(this, &screen);
    drag_->SettleDragMoved(screen);
    return true;
  }
  void OnMouseReleased(const ui::MouseEvent& event) override {
    // The settle may rebuild the Library and with it this button.
    if (std::exchange(dragging_, false)) drag_->SettleDragEnded();
  }
  void OnMouseCaptureLost() override {
    if (std::exchange(dragging_, false)) drag_->SettleDragCancelled();
  }

 protected:
  void OnBlur() override {
    views::ImageButton::OnBlur();
    blurred_.Run();
  }

 private:
  // The keyboard, a tap or an accessibility press; mouse presses are the drag's.
  void Activated(const ui::Event& event) {
    if (event.IsMouseEvent()) return;
    drag_->SettleDragStarted(*row_);
    drag_->SettleDragEnded();
  }

  const raw_ref<AuxChatRow> row_;
  const raw_ref<AuxChatRow::SettleDrag> drag_;
  base::RepeatingClosure blurred_;
  bool dragging_ = false;
};
BEGIN_METADATA(ChatSettleButton)
END_METADATA

int PillMessage(const ChatInbox& inbox) {
  switch (inbox.status) {
    case InboxStatus::kApproval:
      return IDS_AUX_CHAT_PILL_APPROVAL;
    case InboxStatus::kQuestion:
      return IDS_AUX_CHAT_PILL_QUESTION;
    case InboxStatus::kWorking:
      return inbox.waiting ? IDS_AUX_CHAT_PILL_WAITING
                           : IDS_AUX_CHAT_PILL_WORKING;
    case InboxStatus::kFailed:
      return IDS_AUX_CHAT_PILL_FAILED;
    case InboxStatus::kPlan:
      return IDS_AUX_CHAT_PILL_PLAN;
    case InboxStatus::kDone:
      return IDS_AUX_CHAT_PILL_DONE;
  }
  return IDS_AUX_CHAT_PILL_DONE;
}

}  // namespace

std::u16string InboxStatusLabel(const ChatInbox& inbox) {
  return l10n_util::GetStringUTF16(PillMessage(inbox));
}

std::u16string InboxElapsedLabel(const ChatInbox& inbox) {
  if (!InboxTimed(inbox) || inbox.since <= 0) return {};
  const InboxClock clock = SplitInboxElapsed(
      base::Time::Now().InMillisecondsSinceUnixEpoch() - inbox.since);
  if (clock.hours)
    return l10n_util::GetStringFUTF16(IDS_AUX_CHAT_PILL_HOURS,
                                      base::NumberToString16(clock.hours),
                                      base::NumberToString16(clock.minutes));
  if (clock.minutes)
    return l10n_util::GetStringFUTF16(IDS_AUX_CHAT_PILL_MINUTES,
                                      base::NumberToString16(clock.minutes),
                                      base::NumberToString16(clock.seconds));
  return l10n_util::GetStringFUTF16(IDS_AUX_CHAT_PILL_SECONDS,
                                    base::NumberToString16(clock.seconds));
}

AuxChatRow::AuxChatRow(Chat chat,
                       Action selected,
                       Action rename,
                       Action archive,
                       Context context,
                       bool show_all)
    : views::Button(base::BindRepeating(&AuxChatRow::Pressed,
                                        base::Unretained(this))),
      chat_(std::move(chat)),
      selected_(std::move(selected)),
      rename_(std::move(rename)),
      archive_(std::move(archive)),
      context_(std::move(context)),
      show_all_(show_all) {
  button_controller()->set_notify_action(
      views::ButtonController::NotifyAction::kOnRelease);
  SetFocusBehavior(FocusBehavior::ALWAYS);
  SetNotifyEnterExitOnChild(true);
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal,
      gfx::Insets::VH(kVerticalInset, kInset)));
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);

  pin_ = AddChildView(std::make_unique<views::ImageView>());
  pin_->SetCanProcessEventsWithinSubtree(false);
  pin_->SetPreferredSize(gfx::Size(kIconSize, kIconSize));
  pin_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, kPinGap));

  // A coding chat's branch, a limit's reset or a search hit sits under the
  // title, smaller and muted.
  const std::u16string second_line =
      show_all_ ? std::u16string() : SecondLine(chat_);
  auto* text = AddChildView(std::make_unique<views::View>());
  text->SetCanProcessEventsWithinSubtree(false);
  text->SetLayoutManager(std::make_unique<views::BoxLayout>(
                             views::BoxLayout::Orientation::kVertical))
      ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
  layout->SetFlexForView(text, 1);
  label_ = text->AddChildView(RowLabel(chat_.title, kTitleSize));
  if (!second_line.empty()) {
    detail_ = text->AddChildView(RowLabel(second_line, kDetailSize));
    detail_->SetLineHeight(kDetailLineHeight);
  }

  // The state mark and the trailing action share this box.
  auto* controls = AddChildView(std::make_unique<views::View>());
  controls->SetLayoutManager(std::make_unique<views::BoxLayout>(
                                 views::BoxLayout::Orientation::kHorizontal))
      ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  if (!show_all_) {
    switch (chat_.status) {
      case ChatStatus::kRunning:
        status_ = controls->AddChildView(std::make_unique<ChatThrobber>());
        break;
      case ChatStatus::kFinishedUnread:
        status_ = controls->AddChildView(std::make_unique<ChatUnreadDot>());
        break;
      case ChatStatus::kAwaitingApproval:
      case ChatStatus::kAwaitingAnswer:
      case ChatStatus::kLimited:
        status_ = controls->AddChildView(std::make_unique<ChatBadge>(
            l10n_util::GetStringUTF16(StateMessage(chat_.status))));
        break;
      case ChatStatus::kError: {
        auto error = std::make_unique<views::ImageView>();
        error->SetCanProcessEventsWithinSubtree(false);
        error->SetPreferredSize(gfx::Size(kControlSize, kControlSize));
        status_ = controls->AddChildView(std::move(error));
        break;
      }
      case ChatStatus::kIdle:
      case ChatStatus::kAwaitingInboxEvents:
        break;
    }
    const std::u16string archive_name =
        l10n_util::GetStringUTF16(IDS_AUX_CHAT_ARCHIVE);
    action_button_ = controls->AddChildView(std::make_unique<ChatActionButton>(
        base::BindRepeating(&AuxChatRow::Archive, base::Unretained(this)),
        base::BindRepeating(&AuxChatRow::Refresh, base::Unretained(this))));
    action_button_->SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
    action_button_->SetPreferredSize(gfx::Size(kControlSize, kControlSize));
    action_button_->SetTooltipText(archive_name);
    action_button_->GetViewAccessibility().SetName(archive_name);
    if (context_) set_context_menu_controller(this);
  }

  GetViewAccessibility().SetName(chat_.title);
  // What the row shows besides its title, its state marks and its second line,
  // read after the title.
  std::vector<std::u16string> description;
  if (const int state = StateMessage(chat_.status))
    description.push_back(l10n_util::GetStringUTF16(state));
  if (chat_.pinned)
    description.push_back(l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_PINNED));
  if (!second_line.empty()) description.push_back(second_line);
  if (!description.empty())
    GetViewAccessibility().SetDescription(base::JoinString(description, u", "));
  Refresh();
}

AuxChatRow::~AuxChatRow() {
  if (warmed_ && cool_) cool_.Run(chat_.id);
}

void AuxChatRow::SetLibraryPresentation(const std::u16string& project_name,
                                        int64_t wake_at) {
  DCHECK(!library_row_);
  library_row_ = true;
  auto* controls = action_button_->parent();
  // The inbox's pill stands in for the Chats section's marks.
  if (status_) controls->RemoveChildViewT(status_.ExtractAsDangling());
  const auto inbox = InboxOf(chat_);
  if (inbox) {
    status_ = controls->AddChildViewAt(
        std::make_unique<ChatPill>(
            *inbox, base::BindRepeating(&AuxChatRow::UpdateControlsWidth,
                                        base::Unretained(this))),
        0);
  }
  const std::u16string actions =
      l10n_util::GetStringUTF16(IDS_DOWNLOAD_MORE_ACTIONS);
  action_button_->SetCallback(
      base::BindRepeating(&AuxChatRow::ShowActions, base::Unretained(this)));
  action_button_->SetImageHorizontalAlignment(views::ImageButton::ALIGN_CENTER);
  action_button_->SetImageVerticalAlignment(views::ImageButton::ALIGN_MIDDLE);
  action_button_->SetFocusBehavior(FocusBehavior::ALWAYS);
  action_button_->SetTooltipText(actions);
  action_button_->GetViewAccessibility().SetName(actions);
  action_button_->GetViewAccessibility().SetHasPopup(ax::mojom::HasPopup::kMenu);
  UpdateControlsWidth();
  controls->SetProperty(views::kMarginsKey,
                        gfx::Insets::TLBR(0, kStatusGap, 0, 0));
  static_cast<views::BoxLayout*>(controls->GetLayoutManager())
      ->set_main_axis_alignment(views::BoxLayout::MainAxisAlignment::kEnd);
  views::InstallRoundRectHighlightPathGenerator(
      this, gfx::Insets(kHighlightInset), kLibraryRadius);
  views::FocusRing::Get(this)->SetOutsetFocusRingDisabled(true);
  GetViewAccessibility().SetIsSelected(is_selected_);

  // The subtitle: when a sleeping chat wakes, its Project, its second line.
  std::vector<std::u16string> subtitle;
  std::vector<std::u16string> description;
  if (wake_at) {
    const base::Time wake = base::Time::FromMillisecondsSinceUnixEpoch(wake_at);
    std::u16string when = base::TimeFormatTimeOfDay(wake);
    if (wake.LocalMidnight() != base::Time::Now().LocalMidnight())
      when = base::TimeFormatShortDate(wake) + u" · " + when;
    subtitle.push_back(
        l10n_util::GetStringFUTF16(IDS_AUX_LIBRARY_WAKE_TIME, when));
    description.push_back(subtitle.back());
  }
  if (!project_name.empty()) {
    subtitle.push_back(project_name);
    description.push_back(project_name);
  }
  if (detail_) subtitle.emplace_back(detail_->GetText());
  if (!subtitle.empty()) {
    const std::u16string context = base::JoinString(subtitle, u" · ");
    if (!detail_)
      detail_ = label_->parent()->AddChildView(RowLabel(context, kSubtitleSize));
    detail_->SetFontList(RowFont(kSubtitleSize));
    detail_->SetLineHeight(kSubtitleLineHeight);
    detail_->SetText(context);
    SetTooltipText(chat_.title + u"\n" + context);
  } else {
    SetTooltipText(chat_.title);
  }
  if (inbox && !StateMessage(chat_.status))
    description.push_back(InboxStatusLabel(*inbox));
  const std::u16string previous = GetViewAccessibility().GetCachedDescription();
  if (!previous.empty()) description.push_back(previous);
  if (!description.empty())
    GetViewAccessibility().SetDescription(base::JoinString(description, u", "));
  Refresh();
}

void AuxChatRow::UpdateControlsWidth() {
  if (!library_row_) return;
  // Keep the title in place when the controls replace the pill under the
  // pointer.
  const int controls =
      settle_button_ ? kControlSize + kControlGap + kControlSize : kControlSize;
  const int pill = status_ ? status_->GetPreferredSize({}).width() : 0;
  action_button_->parent()->SetPreferredSize(
      gfx::Size(std::max(controls, pill), kControlSize));
}

void AuxChatRow::SetSettleDrag(SettleDrag* drag) {
  DCHECK(library_row_);
  if (!drag == !settle_drag_) return;
  settle_drag_ = drag;
  if (drag) {
    auto* controls = action_button_->parent();
    settle_button_ = controls->AddChildViewAt(
        std::make_unique<ChatSettleButton>(
            *this, *drag,
            base::BindRepeating(&AuxChatRow::Refresh, base::Unretained(this))),
        controls->GetIndexOf(action_button_).value());
    settle_button_->SetFocusBehavior(FocusBehavior::ALWAYS);
    settle_button_->SetPreferredSize(gfx::Size(kControlSize, kControlSize));
    settle_button_->SetProperty(views::kMarginsKey,
                                gfx::Insets::TLBR(0, 0, 0, kControlGap));
    settle_button_->SetImageHorizontalAlignment(views::ImageButton::ALIGN_CENTER);
    settle_button_->SetImageVerticalAlignment(views::ImageButton::ALIGN_MIDDLE);
    settle_button_->SetTooltipText(
        l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_SETTLE_DRAG_TOOLTIP));
    settle_button_->GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_LIBRARY_SETTLE));
  } else {
    views::View* button = settle_button_.ExtractAsDangling();
    button->parent()->RemoveChildViewT(button);
    // Without a drag there is nothing to settle, so no row stays lit for one.
    settle_highlighted_ = false;
  }
  UpdateControlsWidth();
  Refresh();
}

void AuxChatRow::SetSettleHighlighted(bool highlighted) {
  if (settle_highlighted_ == highlighted || (highlighted && !settle_button_))
    return;
  settle_highlighted_ = highlighted;
  Refresh();
}

void AuxChatRow::SetIntent(Action warm, Action cool) {
  warm_ = std::move(warm);
  cool_ = std::move(cool);
  warmed_ = false;
  intent_.Stop();
  intent_release_.Stop();
}

void AuxChatRow::SetSelected(bool selected) {
  if (is_selected_ == selected) return;
  is_selected_ = selected;
  GetViewAccessibility().SetIsSelected(selected);
  // The open chat's title reads a step heavier in the Library.
  if (library_row_) {
    label_->SetFontList(label_->font_list().DeriveWithWeight(
        selected ? gfx::Font::Weight::MEDIUM : gfx::Font::Weight::NORMAL));
  }
  Refresh();
}

void AuxChatRow::SetLeadingIndent(int indent) {
  if (indent_ == indent) return;
  indent_ = indent;
  static_cast<views::BoxLayout*>(GetLayoutManager())
      ->set_inside_border_insets(gfx::Insets::TLBR(
          kVerticalInset, kInset + indent, kVerticalInset, kInset));
  InvalidateLayout();
}

gfx::Size AuxChatRow::CalculatePreferredSize(
    const views::SizeBounds& available) const {
  gfx::Size size = views::Button::CalculatePreferredSize(available);
  size.set_height(!detail_       ? frame_metrics::RowHeight()
                  : library_row_ ? kSubtitleRowHeight
                                 : kDetailRowHeight);
  return size;
}

bool AuxChatRow::OnKeyPressed(const ui::KeyEvent& event) {
  // Caps Lock and the like don't count as modifiers here.
  const bool plain = (event.flags() & (ui::EF_COMMAND_DOWN | ui::EF_CONTROL_DOWN |
                                       ui::EF_ALT_DOWN | ui::EF_SHIFT_DOWN)) == 0;
  if (!show_all_ && plain) {
    // Either callback may retire this row.
    if (event.key_code() == ui::VKEY_BACK ||
        event.key_code() == ui::VKEY_DELETE) {
      Archive();
      return true;
    }
    if (event.key_code() == ui::VKEY_F2 && rename_) {
      const std::string id = chat_.id;
      auto rename = rename_;
      rename.Run(id);
      return true;
    }
  }
  return views::Button::OnKeyPressed(event);
}

bool AuxChatRow::OnMousePressed(const ui::MouseEvent& event) {
  if (event.IsOnlyLeftMouseButton()) Warm();
  return views::Button::OnMousePressed(event);
}

void AuxChatRow::OnMouseEntered(const ui::MouseEvent& event) {
  views::Button::OnMouseEntered(event);
  if (!warm_) return;
  intent_release_.Stop();
  if (!warmed_ && !intent_.IsRunning()) {
    intent_.Start(FROM_HERE, kWarmDelay,
                  base::BindOnce(&AuxChatRow::Warm, base::Unretained(this)));
  }
}

void AuxChatRow::OnMouseExited(const ui::MouseEvent& event) {
  views::Button::OnMouseExited(event);
  intent_.Stop();
  if (!warmed_) return;
  if (cool_) {
    auto cool = cool_;
    cool.Run(chat_.id);
  }
  intent_release_.Start(
      FROM_HERE, kCoolRelease,
      base::BindOnce([](AuxChatRow* row) { row->warmed_ = false; },
                     base::Unretained(this)));
}

void AuxChatRow::Layout(PassKey) {
  LayoutSuperclass<views::Button>(this);
  if (library_row_ && detail_) {
    // The two lines have more visual space above their glyphs than below.
    views::View* text = label_->parent();
    text->SetY((height() - text->height()) / 2 - kSubtitleLift);
  }
}

void AuxChatRow::OnThemeChanged() {
  views::Button::OnThemeChanged();
  Refresh();
}

void AuxChatRow::OnFocus() {
  views::Button::OnFocus();
  Refresh();
}

void AuxChatRow::OnBlur() {
  views::Button::OnBlur();
  Refresh();
}

void AuxChatRow::OnPaintBackground(gfx::Canvas* canvas) {
  if (!is_selected_ && !settle_highlighted_ && GetState() == STATE_NORMAL)
    return;
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  if (library_row_) {
    flags.setColor(LibraryInk(*this, is_selected_ || settle_highlighted_
                                         ? kLibrarySelectedAlpha
                                         : kLibraryHoverAlpha));
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), kLibraryRadius, flags);
    return;
  }
  flags.setColor(!is_selected_  ? Color(*this, kHoverAlpha)
                 : Dark(*this)  ? Color(*this, kHoverAlpha)
                                : SK_ColorWHITE);
  canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), kSidebarFillRadius,
                        flags);
}

void AuxChatRow::StateChanged(ButtonState old_state) {
  views::Button::StateChanged(old_state);
  Refresh();
}

void AuxChatRow::Pressed(const ui::Event& event) {
  const std::string id = chat_.id;
  // A repeated click renames; the "Show all" row only opens.
  auto action = !show_all_ && event.IsMouseEvent() &&
                        (event.flags() &
                         (ui::EF_IS_DOUBLE_CLICK | ui::EF_IS_TRIPLE_CLICK))
                    ? rename_
                    : selected_;
  if (action) action.Run(id);
}

void AuxChatRow::ShowActions(const ui::Event& event) {
  if (!context_) return;
  auto context = context_;
  context.Run(action_button_, chat_,
              action_button_->GetBoundsInScreen().CenterPoint(),
              event.IsKeyEvent() ? ui::mojom::MenuSourceType::kKeyboard
                                 : ui::mojom::MenuSourceType::kMouse);
}

void AuxChatRow::Archive() {
  const std::string id = chat_.id;
  auto archive = archive_;
  if (archive) archive.Run(id);
}

void AuxChatRow::Refresh() {
  // The trailing action takes the state mark's place under the pointer, and
  // while the row or the button itself has focus, so it can be reached and
  // read without one.
  const bool hover = GetState() == STATE_HOVERED ||
                     GetState() == STATE_PRESSED || HasFocus() ||
                     (action_button_ && action_button_->HasFocus()) ||
                     (settle_button_ && settle_button_->HasFocus());
  // A row in a Settle drag's range keeps its control showing, so the range
  // reads.
  const bool controls = hover || settle_highlighted_;
  pin_->SetVisible(chat_.pinned && !show_all_);
  pin_->SetImage(ui::ImageModel::FromVectorIcon(
      kPinIcon, Color(*this, kSecondaryAlpha), kIconSize));
  if (library_row_) {
    label_->SetEnabledColor(LibraryInk(
        *this, is_selected_ || controls ? kLibraryActiveAlpha
                                        : kLibraryTitleAlpha));
    if (detail_)
      detail_->SetEnabledColor(LibraryInk(*this, kLibrarySubtitleAlpha));
  } else {
    label_->SetEnabledColor(Color(*this, show_all_      ? kSecondaryAlpha
                                         : is_selected_ ? kStrongAlpha
                                         : Dark(*this)  ? kTitleAlphaDark
                                                        : kTitleAlpha));
    if (detail_) detail_->SetEnabledColor(Color(*this, kSecondaryAlpha));
  }
  if (status_) {
    status_->SetVisible(!controls);
    if (chat_.status == ChatStatus::kError && !library_row_) {
      static_cast<views::ImageView*>(status_.get())
          ->SetImage(ui::ImageModel::FromVectorIcon(kErrorIcon, kFailed,
                                                    kIconSize));
    }
  }
  if (action_button_) {
    action_button_->SetVisible(hover);
    for (auto state : {STATE_NORMAL, STATE_HOVERED, STATE_PRESSED}) {
      const SkColor ink =
          library_row_ ? LibraryInk(*this, state == STATE_NORMAL
                                               ? kLibraryControlAlpha
                                               : kLibraryControlHotAlpha)
                       : Color(*this, kArchiveAlpha);
      action_button_->SetImageModel(
          state, ui::ImageModel::FromVectorIcon(
                     library_row_ ? views::kMoreHorizIcon : kArchiveIcon, ink,
                     kIconSize));
    }
  }
  if (settle_button_) {
    settle_button_->SetVisible(controls);
    // A row the settle drag passes over lights its check fully.
    for (auto state : {STATE_NORMAL, STATE_HOVERED, STATE_PRESSED}) {
      const SkColor ink = LibraryInk(
          *this, settle_highlighted_ || state != STATE_NORMAL
                     ? kLibraryControlHotAlpha
                     : kLibraryControlAlpha);
      settle_button_->SetImageModel(
          state, ui::ImageModel::FromVectorIcon(kCheckIcon, ink, kIconSize));
    }
  }
  SchedulePaint();
}

void AuxChatRow::Warm() {
  intent_.Stop();
  if (warmed_ || !warm_) return;
  warmed_ = true;
  const std::string id = chat_.id;
  auto warm = warm_;
  warm.Run(id);
}

void AuxChatRow::ShowContextMenuForViewImpl(
    views::View* source,
    const gfx::Point& point,
    ui::mojom::MenuSourceType source_type) {
  if (!context_) return;
  auto context = context_;
  Chat chat = chat_;
  context.Run(this, std::move(chat), point, source_type);
}

BEGIN_METADATA(AuxChatRow)
END_METADATA

}  // namespace aux
