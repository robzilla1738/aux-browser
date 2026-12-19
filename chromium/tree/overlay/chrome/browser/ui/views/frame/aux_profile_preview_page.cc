// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_profile_preview_page.h"

#include <algorithm>
#include <memory>
#include <utility>

#include "base/functional/callback_helpers.h"
#include "base/notreached.h"
#include "chrome/browser/ui/views/frame/aux_profile_search_button.h"
#include "chrome/browser/ui/views/profiles/profile_monogram_avatar_view.h"
#include "chrome/grit/generated_resources.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/color/color_provider_key.h"
#include "ui/color/color_variant.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/text_constants.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/fill_layout.h"
#include "ui/views/layout/layout_types.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

// Section glyphs: kPinIcon, kBookmarkIcon, kGlobeIcon, kDisclosureIcon.
#include "chrome/browser/ui/views/frame/aux_profile_preview_icons.inc"

// Ink is near-black on light surfaces and near-white on dark ones; every
// colour on the page is that ink at one of these alphas.
constexpr SkColor kLightInk = SkColorSetRGB(0x0a, 0x0a, 0x0a);
constexpr SkColor kDarkInk = SkColorSetRGB(0xfa, 0xfa, 0xfa);
constexpr int kPrimaryAlpha = 0xd9;
constexpr int kSecondaryAlpha = 0xb8;
constexpr int kSecondaryAlphaDark = 0xa6;
constexpr int kSectionAlpha = 0x73;
constexpr int kIconAlpha = 0x8c;
constexpr int kHoverAlpha = 0x14;
constexpr SkColor kActiveFillLight = SkColorSetARGB(0x8c, 0xff, 0xff, 0xff);
constexpr SkColor kActiveFillDark = SkColorSetA(kDarkInk, 0x0a);

// Header: the profile button's avatar, name and disclosure.
constexpr auto kHeaderInsets = gfx::Insets::TLBR(6, 8, 6, 7);
constexpr int kHeaderInset = 8;
constexpr int kHeaderHeight = 32;
constexpr int kAvatarSize = 20;
constexpr int kAvatarGap = 4;
constexpr int kDisclosureSize = 12;
constexpr int kNameFontSize = 14;
constexpr int kSearchEndInset = 8;

// Rows: section titles and the tabs, pins and bookmarks under them.
constexpr int kRowFontSize = 13;
constexpr int kItemRowHeight = 34;
constexpr int kSectionRowHeight = 28;
constexpr int kRowSideMargin = 8;
constexpr int kRowIconSize = 16;
constexpr int kRowIconGap = 8;
constexpr int kItemRowLeading = 7;
constexpr int kRowInset = 8;
constexpr float kRowRadius = 8.f;
constexpr size_t kMaxPinnedRows = 10;
constexpr size_t kMaxBookmarkRows = 4;
constexpr size_t kMaxTabRows = 10;

// The page's ink at `alpha`. Secondary text is a little lighter on dark
// surfaces, where the same alpha reads brighter.
SkColor Foreground(const views::View& view, int alpha) {
  const views::Widget* widget = view.GetWidget();
  if (!widget) {
    return SkColorSetA(kLightInk, alpha);
  }
  switch (widget->GetColorMode()) {
    case ui::ColorProviderKey::ColorMode::kLight:
      return SkColorSetA(kLightInk, alpha);
    case ui::ColorProviderKey::ColorMode::kDark:
      return SkColorSetA(kDarkInk, alpha == kSecondaryAlpha
                                       ? kSecondaryAlphaDark
                                       : alpha);
  }
  NOTREACHED();
}

void StyleLabel(views::Label* label, int font_size, gfx::Font::Weight weight) {
  label->SetCanProcessEventsWithinSubtree(false);
  label->SetHorizontalAlignment(gfx::ALIGN_LEFT);
  label->SetElideBehavior(gfx::FADE_TAIL);
  label->SetSubpixelRenderingEnabled(false);
  label->SetAutoColorReadabilityEnabled(false);
  label->SetBackgroundColor(SK_ColorTRANSPARENT);
  const gfx::FontList base;
  label->SetFontList(base.Derive(font_size - base.GetFontSize(),
                                 gfx::Font::NORMAL, weight));
}

// One row of the page: a section title, or a tab, pin or bookmark with its
// glyph. Rows draw what the profile holds; they take no input.
class PreviewSectionRow : public views::Button {
  METADATA_HEADER(PreviewSectionRow, views::Button)

 public:
  PreviewSectionRow(const gfx::VectorIcon* icon,
                    const std::u16string& title,
                    int height,
                    bool active,
                    bool section)
      : views::Button(base::RepeatingClosure(base::DoNothing())),
        icon_(icon),
        height_(height),
        active_(active),
        section_(section) {
    SetFocusBehavior(FocusBehavior::NEVER);
    SetCanProcessEventsWithinSubtree(false);
    SetAnimateOnStateChange(false);
    SetNotifyEnterExitOnChild(true);
    GetViewAccessibility().SetName(title);
    SetTooltipText(title);
    SetProperty(views::kMarginsKey, gfx::Insets::VH(0, kRowSideMargin));
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal,
        gfx::Insets::TLBR(0, icon ? kItemRowLeading : kRowInset, 0, kRowInset)));
    layout->set_cross_axis_alignment(views::LayoutAlignment::kCenter);
    layout->SetCollapseMarginsSpacing(true);
    if (icon) {
      icon_view_ = AddChildView(std::make_unique<views::ImageView>());
      icon_view_->SetImageSize(gfx::Size(kRowIconSize, kRowIconSize));
      icon_view_->SetProperty(views::kMarginsKey,
                              gfx::Insets::TLBR(0, 0, 0, kRowIconGap));
    }
    label_ = AddChildView(std::make_unique<views::Label>(title));
    StyleLabel(label_, kRowFontSize, gfx::Font::Weight::MEDIUM);
    layout->SetFlexForView(label_, 1);
  }
  PreviewSectionRow(const PreviewSectionRow&) = delete;
  PreviewSectionRow& operator=(const PreviewSectionRow&) = delete;
  ~PreviewSectionRow() override = default;

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return gfx::Size(views::Button::CalculatePreferredSize(available_size).width(),
                     height_);
  }

  void AddedToWidget() override {
    views::Button::AddedToWidget();
    UpdateColors();
  }
  void OnThemeChanged() override {
    views::Button::OnThemeChanged();
    UpdateColors();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    // Hover tints the row; the active row, and a row held in any other
    // non-normal state, takes the raised fill.
    SkColor fill;
    const ButtonState state = GetState();
    if (state == STATE_HOVERED) {
      fill = Foreground(*this, kHoverAlpha);
    } else if (active_ || state != STATE_NORMAL) {
      const views::Widget* widget = GetWidget();
      fill = widget && widget->GetColorMode() ==
                           ui::ColorProviderKey::ColorMode::kDark
                 ? kActiveFillDark
                 : kActiveFillLight;
    } else {
      return;
    }
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(fill);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), kRowRadius, flags);
  }

 private:
  void UpdateColors() {
    label_->SetEnabledColor(Foreground(
        *this,
        section_ ? kSectionAlpha : active_ ? kPrimaryAlpha : kSecondaryAlpha));
    if (icon_view_) {
      icon_view_->SetImage(ui::ImageModel::FromVectorIcon(
          *icon_, Foreground(*this, kIconAlpha), kRowIconSize));
    }
    SchedulePaint();
  }

  const raw_ptr<const gfx::VectorIcon> icon_;
  const int height_;
  const bool active_;
  const bool section_;
  raw_ptr<views::ImageView> icon_view_ = nullptr;
  raw_ptr<views::Label> label_ = nullptr;
};

BEGIN_METADATA(PreviewSectionRow)
END_METADATA

}  // namespace

ProfilePagePreviewPageView::ProfilePagePreviewPageView() {
  SetCanProcessEventsWithinSubtree(false);
  SetProperty(views::kViewIgnoredByLayoutKey, true);
  SetBackground(views::CreateSolidBackground(SK_ColorTRANSPARENT));

  live_host_ = AddChildView(std::make_unique<views::View>());
  live_host_->SetProperty(views::kViewIgnoredByLayoutKey, true);
  live_host_->SetVisible(false);
  fallback_ = AddChildView(std::make_unique<views::View>());
  fallback_->SetVisible(false);

  header_ = fallback_->AddChildView(std::make_unique<views::View>());
  auto* header_layout =
      header_->SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kHorizontal, kHeaderInsets));
  header_layout->set_cross_axis_alignment(views::LayoutAlignment::kCenter);

  auto* avatar = header_->AddChildView(std::make_unique<views::View>());
  avatar->SetPreferredSize(gfx::Size(kAvatarSize, kAvatarSize));
  avatar->SetLayoutManager(std::make_unique<views::FillLayout>());
  avatar->SetProperty(views::kMarginsKey,
                      gfx::Insets::TLBR(0, 0, 0, kAvatarGap));
  avatar_image_ = avatar->AddChildView(std::make_unique<views::ImageView>());
  avatar_image_->SetImageSize(gfx::Size(kAvatarSize, kAvatarSize));
  monogram_ = avatar->AddChildView(
      std::make_unique<ProfileMonogramAvatarView>(std::u16string()));
  monogram_->SetVisible(false);

  name_ = header_->AddChildView(std::make_unique<views::Label>(u""));
  StyleLabel(name_, kNameFontSize, gfx::Font::Weight::MEDIUM);
  header_layout->SetFlexForView(name_, 1);

  disclosure_ = header_->AddChildView(std::make_unique<views::ImageView>());
  disclosure_->SetImageSize(gfx::Size(kDisclosureSize, kDisclosureSize));

  search_ = fallback_->AddChildView(
      std::make_unique<ProfileSearchButton>(base::RepeatingClosure(base::DoNothing())));

  scroll_ = fallback_->AddChildView(std::make_unique<views::ScrollView>());
  scroll_->SetHorizontalScrollBarMode(
      views::ScrollView::ScrollBarMode::kDisabled);
  scroll_->SetOverflowGradientMask(
      views::ScrollView::GradientDirection::kVerticalLeading);
  auto rows = std::make_unique<views::View>();
  auto* rows_layout = rows->SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical));
  rows_layout->set_cross_axis_alignment(views::LayoutAlignment::kStretch);
  rows_layout->SetCollapseMarginsSpacing(true);
  rows_ = scroll_->SetContents(std::move(rows));

  // Nothing shows until the owner sets a profile and picks live or fallback.
  SetVisible(false);
}

ProfilePagePreviewPageView::~ProfilePagePreviewPageView() = default;

void ProfilePagePreviewPageView::SetProfile(const std::u16string& name,
                                            const gfx::ImageSkia& avatar) {
  name_->SetText(name);
  monogram_->SetName(name);
  avatar_image_->SetImage(ui::ImageModel::FromImageSkia(avatar));
  avatar_image_->SetVisible(!avatar.isNull());
  monogram_->SetVisible(avatar.isNull());
}

void ProfilePagePreviewPageView::SetFallbackData(
    std::vector<ProfilePreviewTab> tabs,
    std::vector<std::u16string> bookmarks) {
  if (tabs == tabs_ && bookmarks == bookmarks_) {
    return;
  }
  tabs_ = std::move(tabs);
  bookmarks_ = std::move(bookmarks);
  RebuildRows();
}

void ProfilePagePreviewPageView::SetFallbackGeometry(const gfx::Rect& header,
                                                     const gfx::Rect& search,
                                                     const gfx::Rect& scroll) {
  header_bounds_ = header;
  search_bounds_ = search;
  scroll_bounds_ = scroll;
  InvalidateLayout();
}

void ProfilePagePreviewPageView::ShowLiveContent(bool live) {
  live_host_->SetVisible(live);
  fallback_->SetVisible(!live);
  InvalidateLayout();
}

void ProfilePagePreviewPageView::Layout(PassKey) {
  LayoutSuperclass<views::View>(this);
  live_host_->SetBoundsRect(GetLocalBounds());
  fallback_->SetBoundsRect(GetLocalBounds());
  const gfx::Rect header =
      header_bounds_.IsEmpty()
          ? gfx::Rect(kHeaderInset, 0, width() - 2 * kHeaderInset, kHeaderHeight)
          : header_bounds_;
  header_->SetBoundsRect(header);
  if (search_bounds_.IsEmpty()) {
    const gfx::Size search = search_->GetPreferredSize(views::SizeBounds());
    search_->SetBoundsRect(gfx::Rect(
        width() - kSearchEndInset - search.width(),
        header.y() + (header.height() - search.height()) / 2, search.width(),
        search.height()));
  } else {
    search_->SetBoundsRect(search_bounds_);
  }
  scroll_->SetBoundsRect(
      scroll_bounds_.IsEmpty()
          ? gfx::Rect(0, header.bottom(), width(), height() - header.bottom())
          : scroll_bounds_);
}

void ProfilePagePreviewPageView::OnThemeChanged() {
  views::View::OnThemeChanged();
  UpdateColors();
}

void ProfilePagePreviewPageView::RebuildRows() {
  rows_->RemoveAllChildViews();
  auto add_row = [this](const gfx::VectorIcon* icon,
                        const std::u16string& title, bool active) {
    rows_->AddChildView(std::make_unique<PreviewSectionRow>(
        icon, title, kItemRowHeight, active, /*section=*/false));
  };
  auto add_section = [this](int message_id) {
    rows_->AddChildView(std::make_unique<PreviewSectionRow>(
        nullptr, l10n_util::GetStringUTF16(message_id), kSectionRowHeight,
        /*active=*/false, /*section=*/true));
  };

  size_t pinned = 0;
  for (const ProfilePreviewTab& tab : tabs_) {
    if (tab.pinned && pinned < kMaxPinnedRows) {
      add_row(&kPinIcon, tab.title, tab.active);
      ++pinned;
    }
  }
  if (!bookmarks_.empty()) {
    add_section(IDS_AUX_BOOKMARKS);
    for (size_t i = 0; i < std::min(bookmarks_.size(), kMaxBookmarkRows); ++i) {
      add_row(&kBookmarkIcon, bookmarks_[i], /*active=*/false);
    }
  }
  add_section(IDS_AUX_TABS);
  size_t unpinned = 0;
  for (const ProfilePreviewTab& tab : tabs_) {
    if (!tab.pinned && unpinned < kMaxTabRows) {
      add_row(&kGlobeIcon, tab.title, tab.active);
      ++unpinned;
    }
  }
  if (unpinned == 0) {
    add_row(&kGlobeIcon, l10n_util::GetStringUTF16(IDS_AUX_NEW_TAB),
            /*active=*/true);
  }
  rows_->InvalidateLayout();
  // Invalidating the scroll view also invalidates this page.
  scroll_->InvalidateLayout();
}

void ProfilePagePreviewPageView::UpdateColors() {
  name_->SetEnabledColor(Foreground(*this, kPrimaryAlpha));
  disclosure_->SetImage(ui::ImageModel::FromVectorIcon(
      kDisclosureIcon, Foreground(*this, kIconAlpha), kDisclosureSize));
}

BEGIN_METADATA(ProfilePagePreviewPageView)
END_METADATA

}  // namespace aux
