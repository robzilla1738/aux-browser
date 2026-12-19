// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_since_visit_pill.h"

#include <algorithm>
#include <memory>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/strings/string_number_conversions.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/aux/aux_since_visit.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_ink.h"
#include "chrome/grit/generated_resources.h"
#include "components/vector_icons/vector_icons.h"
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
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/text_utils.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/animation/ink_drop.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/button/image_button.h"
#include "ui/views/controls/button/image_button_factory.h"
#include "ui/views/controls/focus_ring.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/label.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view_class_properties.h"

namespace aux {
namespace {

#include "chrome/browser/ui/views/frame/aux_since_visit_icons.inc"

// A full capsule as tall as the field's other controls (Site, Copy link).
constexpr int kHeight = 24;
constexpr int kStep = 20;
constexpr int kDot = 6;
constexpr int kInset = 8;
constexpr int kGap = 6;
constexpr int kHoverMs = 150;
// The rest fill and its hover, as alphas of the field's ink (resting) or the Space accent (showing).
constexpr SkAlpha kRest = 0x14;
constexpr SkAlpha kRestHover = 0x24;
constexpr SkAlpha kShowing = 0x29;
constexpr SkAlpha kShowingHover = 0x3d;

// The Space accent, the pill's one colour.
class Dot final : public views::View {
  METADATA_HEADER(Dot, views::View)

 public:
  Dot() {
    SetPreferredSize(gfx::Size(kDot, kDot));
    SetCanProcessEventsWithinSubtree(false);
  }
  void OnPaint(gfx::Canvas* canvas) override {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(GetColorProvider()->GetColor(ui::kColorSysPrimary));
    canvas->DrawCircle(gfx::RectF(GetLocalBounds()).CenterPoint(), kDot / 2.f, flags);
  }
};
BEGIN_METADATA(Dot)
END_METADATA

// The pill's main part: the dot and "Updated", or "2 of 5" while the changes show.
class Toggle final : public views::Button {
  METADATA_HEADER(Toggle, views::Button)

 public:
  explicit Toggle(PressedCallback pressed) : views::Button(std::move(pressed)) {}
};
BEGIN_METADATA(Toggle)
END_METADATA

std::unique_ptr<views::ImageButton> StepButton(views::Button::PressedCallback pressed, int name) {
  auto button = views::CreateVectorImageButton(std::move(pressed));
  button->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(name));
  ShortcutTip::Install(*button, l10n_util::GetStringUTF16(name));
  button->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
  button->SetPreferredSize(gfx::Size(kStep, kStep));
  views::InstallCircleHighlightPathGenerator(button.get());
  views::FocusRing::Install(button.get());
  views::InkDrop::Get(button.get())->SetBaseColor(kColorToolbarInkDrop);
  return button;
}

}  // namespace

AuxSinceVisitPill::AuxSinceVisitPill() {
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal));
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);

  auto toggle = std::make_unique<Toggle>(base::BindRepeating(
      &AuxSinceVisitPill::Press, base::Unretained(this), static_cast<int>(since_visit::Command::kToggle)));
  toggle_layout_ = toggle->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, kInset), kGap));
  toggle_layout_->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  toggle_layout_->set_minimum_cross_axis_size(kHeight);
  toggle->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
  toggle->GetViewAccessibility().SetRole(ax::mojom::Role::kToggleButton);
  views::FocusRing::Install(toggle.get());
  toggle->AddChildView(std::make_unique<Dot>());
  label_ = toggle->AddChildView(std::make_unique<views::Label>());
  label_->SetFontList(gfx::FontList().DeriveWithSizeDelta(12 - gfx::FontList().GetFontSize())
                          .DeriveWithWeight(gfx::Font::Weight::MEDIUM));
  label_->SetCanProcessEventsWithinSubtree(false);
  label_->SetAutoColorReadabilityEnabled(false);
  label_->SetSubpixelRenderingEnabled(false);
  toggle_ = AddChildView(std::move(toggle));
  ShortcutTip::Install(*toggle_, l10n_util::GetStringUTF16(IDS_AUX_SINCE_VISIT_SHOW));
  // Hovering the pill deepens its fill, easing as the field's other controls do, at once with
  // Reduce Motion as it is now.
  hovered_ = toggle_->AddStateChangedCallback(base::BindRepeating(
      [](AuxSinceVisitPill* pill) {
        pill->hover_.SetSlideDuration(gfx::Animation::ShouldRenderRichAnimation() &&
                                              !gfx::Animation::PrefersReducedMotion()
                                          ? base::Milliseconds(kHoverMs)
                                          : base::TimeDelta());
        if (pill->toggle_->GetState() == views::Button::STATE_HOVERED ||
            pill->toggle_->GetState() == views::Button::STATE_PRESSED)
          pill->hover_.Show();
        else
          pill->hover_.Hide();
      },
      base::Unretained(this)));

  previous_ = AddChildView(StepButton(
      base::BindRepeating(&AuxSinceVisitPill::Press, base::Unretained(this),
                          static_cast<int>(since_visit::Command::kPrevious)),
      IDS_AUX_SINCE_VISIT_PREVIOUS));
  next_ = AddChildView(StepButton(
      base::BindRepeating(&AuxSinceVisitPill::Press, base::Unretained(this),
                          static_cast<int>(since_visit::Command::kNext)),
      IDS_AUX_SINCE_VISIT_NEXT));
  next_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, (kHeight - kStep) / 2));
  SetVisible(false);
  Update();
}

AuxSinceVisitPill::~AuxSinceVisitPill() = default;

void AuxSinceVisitPill::SetWebContents(content::WebContents* contents) {
  if (contents == web_contents()) return;
  Observe(contents);
  state_ = since_visit::AddStateCallback(
      contents, base::BindRepeating(&AuxSinceVisitPill::Update, base::Unretained(this)));
  // The tab's Space has the switch; a tab of another Space may come in.
  Profile* profile = contents ? Profile::FromBrowserContext(contents->GetBrowserContext()) : nullptr;
  if (profile != switch_profile_) {
    switch_profile_ = profile;
    switch_.Reset();
    if (profile) {
      switch_.Init(profile->GetPrefs());
      switch_.Add(experiments::kSinceLastVisitPref,
                  base::BindRepeating(&AuxSinceVisitPill::Update, base::Unretained(this)));
    }
  }
  Update();
}

bool AuxSinceVisitPill::ShouldShow() const {
  // Switched off in Settings › Experiments, the pill goes at once and comes
  // back with the page's changes when switched on.
  return since_visit::GetState(web_contents()).changes > 0 &&
         experiments::IsOn(switch_profile_, experiments::Experiment::kSinceLastVisit);
}

SkColor AuxSinceVisitPill::Ink() const {
  return SidebarInk(*this, GetColorProvider()->GetColor(kColorOmniboxText));
}

SkColor AuxSinceVisitPill::Accent() const {
  return GetColorProvider()->GetColor(ui::kColorSysPrimary);
}

void AuxSinceVisitPill::Update() {
  const auto state = since_visit::GetState(web_contents());
  const bool showing = state.active && state.changes > 0;
  const std::u16string total = base::NumberToString16(state.changes);
  label_->SetText(showing ? l10n_util::GetStringFUTF16(IDS_AUX_SINCE_VISIT_POSITION,
                                                       base::NumberToString16(state.current + 1), total)
                          : l10n_util::GetStringUTF16(IDS_AUX_SINCE_VISIT_PILL));
  // The digits are proportional, so "9 of 12" is narrower than "10 of 12": while stepping the
  // label is as wide as the widest position this total can read (its widest digit in every
  // place), and the chevrons after it stay put.
  label_->SetPreferredSize(std::nullopt);
  if (showing) {
    char16_t widest = u'0';
    for (char16_t digit = u'1'; digit <= u'9'; ++digit) {
      if (gfx::GetStringWidth(std::u16string(1, digit), label_->font_list()) >
          gfx::GetStringWidth(std::u16string(1, widest), label_->font_list()))
        widest = digit;
    }
    const int most = gfx::GetStringWidth(
        l10n_util::GetStringFUTF16(IDS_AUX_SINCE_VISIT_POSITION,
                                   std::u16string(total.size(), widest), total),
        label_->font_list());
    const gfx::Size size = label_->GetPreferredSize();
    label_->SetPreferredSize(gfx::Size(std::max(size.width(), most), size.height()));
  }
  // Stepping means something only with more than one change.
  const bool stepping = showing && state.changes > 1;
  previous_->SetVisible(stepping);
  next_->SetVisible(stepping);
  toggle_layout_->set_inside_border_insets(gfx::Insets::TLBR(0, kInset, 0, stepping ? 2 : kInset));
  // The focus ring follows the painted capsule: the whole of it alone, its leading end while the
  // chevrons share it.
  const float round = kHeight / 2.f;
  const bool rtl = base::i18n::IsRTL();
  views::InstallRoundRectHighlightPathGenerator(
      toggle_, gfx::Insets(),
      stepping ? gfx::RoundedCornersF(rtl ? 0 : round, rtl ? round : 0, rtl ? round : 0, rtl ? 0 : round)
               : gfx::RoundedCornersF(round));
  views::FocusRing::Get(toggle_)->SchedulePaint();
  toggle_->GetViewAccessibility().SetName(
      l10n_util::GetPluralStringFUTF16(IDS_AUX_SINCE_VISIT_PILL_ACCESSIBLE, state.changes));
  toggle_->GetViewAccessibility().SetCheckedState(showing ? ax::mojom::CheckedState::kTrue
                                                          : ax::mojom::CheckedState::kFalse);
  if (auto* tip = ShortcutTip::Get(*toggle_))
    tip->SetLabel(l10n_util::GetStringUTF16(showing ? IDS_AUX_SINCE_VISIT_HIDE
                                                    : IDS_AUX_SINCE_VISIT_SHOW));
  PreferredSizeChanged();
  SchedulePaint();
}

void AuxSinceVisitPill::Press(int command) {
  if (!GetColorProvider()) return;
  since_visit::Send(web_contents(), static_cast<since_visit::Command>(command), Accent());
}

void AuxSinceVisitPill::OnThemeChanged() {
  views::View::OnThemeChanged();
  const SkColor ink = Ink();
  label_->SetEnabledColor(ink);
  for (auto [button, icon] : {std::pair{previous_.get(), &kSinceVisitPreviousIcon},
                              std::pair{next_.get(), &kSinceVisitNextIcon}})
    button->SetImageModel(views::Button::STATE_NORMAL, ui::ImageModel::FromVectorIcon(*icon, ink, 14));
  SchedulePaint();
}

void AuxSinceVisitPill::OnPaintBackground(gfx::Canvas* canvas) {
  const bool showing = since_visit::GetState(web_contents()).active;
  const SkColor base = showing ? Accent() : Ink();
  const SkAlpha rest = showing ? kShowing : kRest;
  const SkAlpha hover = showing ? kShowingHover : kRestHover;
  cc::PaintFlags flags;
  flags.setAntiAlias(true);
  flags.setColor(SkColorSetA(
      base, static_cast<SkAlpha>(hover_.CurrentValueBetween(static_cast<int>(rest), static_cast<int>(hover)))));
  gfx::RectF capsule(GetLocalBounds());
  capsule.ClampToCenteredSize(gfx::SizeF(capsule.width(), kHeight));
  canvas->DrawRoundRect(capsule, kHeight / 2.f, flags);
}

void AuxSinceVisitPill::WebContentsDestroyed() {
  Observe(nullptr);
  state_ = {};
  switch_.Reset();
  switch_profile_ = nullptr;
  Update();
}

void AuxSinceVisitPill::AnimationProgressed(const gfx::Animation*) {
  SchedulePaint();
}

BEGIN_METADATA(AuxSinceVisitPill)
END_METADATA

}  // namespace aux
