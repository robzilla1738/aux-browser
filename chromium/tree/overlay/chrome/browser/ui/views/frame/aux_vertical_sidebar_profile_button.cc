// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_button.h"
#include "chrome/browser/themes/aux_theme_editor.h"

#include <algorithm>
#include <memory>
#include <utility>

#include "cc/paint/paint_flags.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "third_party/skia/include/core/SkPathTypes.h"
#include "third_party/skia/include/core/SkRect.h"
#include "chrome/browser/ui/views/profiles/profile_monogram_avatar_view.h"
#include "chrome/grit/generated_resources.h"
#include "components/strings/grit/components_strings.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider_key.h"
#include "ui/events/event_constants.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/fill_layout.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {
#include "chrome/browser/ui/views/frame/aux_vertical_sidebar_profile_icons.inc"

// The mark a paused account puts on the avatar: a dot at its bottom-right
// corner, where a round picture's edge passes, with a ring of the sidebar
// left clear around it.
constexpr float kMarkRadius = 3;
constexpr float kMarkRing = 1.5f;

}  // namespace

const gfx::VectorIcon& SidebarProfileVectorIcon(SidebarProfileGlyph glyph) {
  switch (glyph) {
    case SidebarProfileGlyph::kAccount:
      return kAccountIcon;
    case SidebarProfileGlyph::kGuest:
      return kGuestIcon;
    case SidebarProfileGlyph::kIncognito:
      return kIncognitoIcon;
  }
}

VerticalTabSidebarProfileButton::VerticalTabSidebarProfileButton(
    PressedCallback callback) : views::Button(std::move(callback)) {
  SetAnimateOnStateChange(false);
  SetTriggerableEventFlags(ui::EF_LEFT_MOUSE_BUTTON);
  SetNotifyEnterExitOnChild(true);
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 0));
  layout->set_main_axis_alignment(views::BoxLayout::MainAxisAlignment::kCenter);
  layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
  avatar_ = AddChildView(std::make_unique<views::View>());
  avatar_->SetCanProcessEventsWithinSubtree(false);
  avatar_->SetLayoutManager(std::make_unique<views::FillLayout>());
  avatar_->SetPreferredSize(gfx::Size(20, 20));
  image_ = avatar_->AddChildView(std::make_unique<views::ImageView>());
  image_->SetCanProcessEventsWithinSubtree(false);
  image_->SetImageSize(gfx::Size(20, 20));
  monogram_ = avatar_->AddChildView(
      std::make_unique<ProfileMonogramAvatarView>(std::u16string_view()));
  monogram_->SetCanProcessEventsWithinSubtree(false);
  monogram_->SetDiameter(20);
  monogram_->SetFontSize(12);
  monogram_->SetVisible(false);
  views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), 8);
  UpdateInsets();
}
VerticalTabSidebarProfileButton::~VerticalTabSidebarProfileButton() = default;

void VerticalTabSidebarProfileButton::SetDisplayName(
    std::u16string_view name, bool auth_paused) {
  display_name_ = name;
  auth_paused_ = auth_paused;
  monogram_->SetName(display_name_);
  std::u16string accessible = u"Aux";
  if (auth_paused_ && !accessible.empty())
    accessible = l10n_util::GetStringFUTF16(IDS_AUX_PROFILE_PAUSED_ACCESSIBLE,
                                            accessible);
  GetViewAccessibility().SetName(accessible);
  SetTooltipText(auth_paused_ ? l10n_util::GetStringUTF16(
                                    IDS_AUX_PROFILE_PAUSED_TOOLTIP)
                              : accessible);
  UpdateMark();
  UpdateInsets();
}
VerticalTabSidebarProfileButton::MenuAvatarPresentation
VerticalTabSidebarProfileButton::CaptureMenuAvatarPresentation() const {
  MenuAvatarPresentation result;
  result.show_monogram = monogram_->GetVisible();
  if (!result.show_monogram && image_->GetVisible()) {
    result.image = image_->GetImageModel();
  }
  return result;
}

std::unique_ptr<VerticalTabSidebarProfileButton>
VerticalTabSidebarProfileButton::MenuToggle(PressedCallback close) const {
  auto button = std::make_unique<VerticalTabSidebarProfileButton>(std::move(close));
  button->SetDisplayName(display_name_, auth_paused_);
  button->SetAvatarImage(image_->GetImageModel(), avatar_diameter_,
                         monogram_->GetVisible(), profile_image_);
  button->SetCompact(compact_);
  button->SetSquareSize(square_size_);
  button->SetTooltipText(std::u16string());
  button->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_CLOSE));
  return button;
}

void VerticalTabSidebarProfileButton::SetAvatarImage(
    ui::ImageModel image, int diameter, bool show_monogram, bool profile_image) {
  avatar_diameter_ = std::max(0, diameter);
  profile_image_ = profile_image;
  avatar_->SetPreferredSize(gfx::Size(avatar_diameter_, avatar_diameter_));
  image_->SetImage(std::move(image));
  image_->SetImageSize(gfx::Size(avatar_diameter_, avatar_diameter_));
  image_->SetVisible(!show_monogram);
  monogram_->SetVisible(show_monogram);
  UpdateMark();
  UpdateInsets();
}
void VerticalTabSidebarProfileButton::SetCompact(bool compact) {
  if (compact_ != compact) {
    compact_ = compact;
    UpdateInsets();
  }
}
void VerticalTabSidebarProfileButton::SetWidthLimit(std::optional<int> width) {
  if (width_limit_ != width) {
    width_limit_ = width;
    PreferredSizeChanged();
  }
}
void VerticalTabSidebarProfileButton::SetSquareSize(std::optional<int> size) {
  if (square_size_ == size)
    return;
  square_size_ = size;
  views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                HoverRadius());
  UpdateInsets();
}
int VerticalTabSidebarProfileButton::HoverRadius() const {
  // The Space mark's corner beside it in the strip; the footer row's own.
  return square_size_ ? 10 : 8;
}
void VerticalTabSidebarProfileButton::UpdateMark() {
  // The avatar is not drawn in a ring around the mark, so the sidebar itself
  // shows between the two whatever its material: nothing is painted to part them.
  SkPath clip;
  if (auth_paused_) {
    const float center = avatar_diameter_ - kMarkRadius;
    clip = SkPathBuilder(SkPathFillType::kEvenOdd)
               .addRect(SkRect::MakeWH(avatar_diameter_, avatar_diameter_))
               .addCircle(center, center, kMarkRadius + kMarkRing)
               .detach();
  }
  avatar_->SetClipPath(clip);
  SchedulePaint();
}
void VerticalTabSidebarProfileButton::UpdateInsets() {
  if (square_size_) {
    SetBorder(views::CreateEmptyBorder(
        std::max(0, (*square_size_ - avatar_diameter_) / 2)));
  } else {
    SetBorder(views::CreateEmptyBorder(std::max(0, (32 - avatar_diameter_) / 2)));
  }
  PreferredSizeChanged();
}
gfx::Size VerticalTabSidebarProfileButton::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  if (square_size_)
    return gfx::Size(*square_size_, *square_size_);
  auto size = views::Button::CalculatePreferredSize(available_size);
  if (width_limit_)
    size.set_width(std::max(0, std::min(size.width(), *width_limit_)));
  size.set_height(32);
  return size;
}
void VerticalTabSidebarProfileButton::StateChanged(ButtonState old_state) {
  views::Button::StateChanged(old_state);
  SchedulePaint();
}
void VerticalTabSidebarProfileButton::PaintButtonContents(gfx::Canvas* canvas) {
  if (GetWidget() && (GetState() == STATE_HOVERED || GetState() == STATE_PRESSED)) {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(aux_theme::SidebarForeground(
        GetWidget()->GetCurrentColorProviderKey(), GetColorProvider(),
        GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark
            ? 0x14fafafa : 0x140a0a0a));
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), HoverRadius(), flags);
  }
  if (GetWidget() && auth_paused_) {
    // The paused mark, in the ink the sidebar's text has: one quiet dot, no
    // color of its own. The avatar, painted after this, leaves it clear.
    cc::PaintFlags mark;
    mark.setAntiAlias(true);
    mark.setColor(aux_theme::SidebarForeground(
        GetWidget()->GetCurrentColorProviderKey(), GetColorProvider(),
        GetWidget()->GetColorMode() == ui::ColorProviderKey::ColorMode::kDark
            ? 0xd9fafafa : 0xd90a0a0a));
    const gfx::RectF avatar(avatar_->GetMirroredBounds());
    canvas->DrawCircle(
        gfx::PointF(avatar.right() - kMarkRadius, avatar.bottom() - kMarkRadius),
        kMarkRadius, mark);
  }
}
BEGIN_METADATA(VerticalTabSidebarProfileButton)
END_METADATA
}  // namespace aux
