// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_bookmark_bubble.h"
#include "chrome/browser/ui/views/frame/aux_display_clock.h"

#include <algorithm>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/check_deref.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/metrics/user_metrics.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/actions/chrome_action_id.h"
#include "chrome/browser/ui/bookmarks/bookmark_editor.h"
#include "chrome/browser/ui/bookmarks/recently_used_folders_combo_model.h"
#include "chrome/browser/ui/browser_actions.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/user_education/browser_user_education_interface.h"
#include "chrome/browser/ui/views/bookmarks/bookmark_bubble_view.h"
#include "chrome/browser/ui/views/frame/aux_capsule.h"
#include "chrome/browser/ui/views/frame/aux_favicon_contrast.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/grit/generated_resources.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/common/bookmark_metrics.h"
#include "components/favicon/content/content_favicon_util.h"
#include "components/feature_engagement/public/feature_constants.h"
#include "components/strings/grit/components_strings.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/web_contents.h"
#include "skia/ext/image_operations.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/actions/actions.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/events/event_constants.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/aux_continuous_corners.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/scoped_canvas.h"
#include "ui/gfx/color_utils.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/image/image.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/image/image_skia_operations.h"
#include "ui/gfx/image/image_skia_rep.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/combobox/combobox.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/layout_provider.h"
#include "ui/views/style/typography.h"
#include "ui/views/style/typography_provider.h"
#include "ui/views/view.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

#include "chrome/browser/ui/views/frame/aux_bookmark_bubble_icons.inc"
#include "chrome/browser/ui/views/frame/aux_vertical_bookmark_row_icons.inc"

// The pane: as wide as Chromium's bubble, so the price tracking row (sized to
// that width) fits, with the site panel's inset.
constexpr int kWidth = 320;
constexpr int kInset = 12;
constexpr int kGap = 8;
constexpr int kGroupGap = 12;
// Fields and buttons share one height, a sidebar row's.
constexpr int kControlHeight = kPopupControlHeight;
// The page's picture spans both fields and the gap between them.
constexpr int kPicture = 2 * kControlHeight + kGap;
constexpr int kFavicon = 32;
constexpr int kGlyph = 24;
constexpr int kChevron = 16;
constexpr int kChevronInset = 8;
constexpr base::TimeDelta kPictureFade = base::Milliseconds(180);

// One corner for every control and the picture: the control radius (a pill in
// Capsule), inside the popover's own.
int Corner() {
  return PopupControlRadius();
}

int TextPadding() {
  return views::LayoutProvider::Get()->GetDistanceMetric(
      views::DISTANCE_TEXTFIELD_HORIZONTAL_TEXT_PADDING);
}

void PaintField(gfx::Canvas* canvas, const views::View& view, bool focused) {
  PaintPopupField(canvas, view, Corner(), focused);
}

// The bookmark's name.
class NameField final : public views::Textfield {
  METADATA_HEADER(NameField, views::Textfield)

 public:
  explicit NameField(const std::u16string& name) {
    // An empty border drops the stock outline and ring; the ring comes back
    // thin, in the accent.
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, TextPadding())));
    StyleAuxFocusRing(this, /*inside=*/true, &Corner);
    SetBackgroundEnabled(false);
    SetFontList(views::TypographyProvider::Get().GetFont(
        views::style::CONTEXT_TEXTFIELD, views::style::STYLE_BODY_3));
    SetTextColorId(ui::kColorMenuItemForeground);
    SetPreferredSize(gfx::Size(0, kControlHeight));
    SetText(name);
    GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_BOOKMARK_AX_BUBBLE_NAME_LABEL));
    SetProperty(views::kElementIdentifierKey, kBookmarkNameFieldId);
  }

 private:
  void OnPaintBackground(gfx::Canvas* canvas) override {
    PaintField(canvas, *this, HasFocus());
  }
  void OnFocus() override {
    views::Textfield::OnFocus();
    SchedulePaint();
  }
  void OnBlur() override {
    views::Textfield::OnBlur();
    SchedulePaint();
  }
};
BEGIN_METADATA(NameField)
END_METADATA

// The folder: a field like the name, with a chevron in place of the stock
// arrow, opening the same menu from the mouse or the keyboard.
class FolderSelect final : public views::Combobox {
  METADATA_HEADER(FolderSelect, views::Combobox)

 public:
  explicit FolderSelect(std::unique_ptr<RecentlyUsedFoldersComboModel> model)
      : views::Combobox(std::move(model)) {
    SetShouldShowArrow(false);
    SetEventHighlighting(false);
    SetBackground(nullptr);
    SetBorder(views::CreateEmptyBorder(gfx::Insets::TLBR(
        0, 0, 0, kChevronInset + kChevron + kGap - TextPadding())));
    StyleAuxFocusRing(this, /*inside=*/true, &Corner);
    SetForegroundColorId(ui::kColorMenuItemForeground);
    SetForegroundTextStyle(views::style::STYLE_BODY_3);
    SetPreferredSize(gfx::Size(0, kControlHeight));
    GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_BOOKMARK_BUBBLE_FOLDER_LABEL));
    SetProperty(views::kElementIdentifierKey, kBookmarkFolderFieldId);
  }

  RecentlyUsedFoldersComboModel& folders() {
    return *static_cast<RecentlyUsedFoldersComboModel*>(GetModel());
  }

 private:
  void OnPaintBackground(gfx::Canvas* canvas) override {
    PaintField(canvas, *this, HasFocus() || IsMenuRunning());
  }
  void OnPaint(gfx::Canvas* canvas) override {
    views::Combobox::OnPaint(canvas);
    gfx::Rect chevron(width() - kChevronInset - kChevron,
                      (height() - kChevron) / 2, kChevron, kChevron);
    chevron.set_x(GetMirroredXForRect(chevron));
    canvas->DrawImageInt(
        gfx::CreateVectorIcon(kSelectChevronIcon, kChevron,
                              GetPopupSurface(*this).secondary),
        chevron.x(), chevron.y());
  }
  void OnFocus() override {
    views::Combobox::OnFocus();
    SchedulePaint();
  }
  void OnBlur() override {
    views::Combobox::OnBlur();
    SchedulePaint();
  }
};
BEGIN_METADATA(FolderSelect)
END_METADATA

// The page: its favicon large on a soft plate until its own picture arrives,
// then that picture, faded in. Rounded inside the pane, with the pane's
// hairline.
class PagePicture final : public views::View, public gfx::AnimationDelegate {
  METADATA_HEADER(PagePicture, views::View)

 public:
  explicit PagePicture(content::WebContents& web_contents)
      : favicon_(favicon::GetTabFaviconMaybeDesaturatedOnError(&web_contents)) {
    SetPreferredSize(gfx::Size(kPicture, kPicture));
    // The page's name is beside it; this adds nothing to read.
    GetViewAccessibility().SetIsIgnored(true);
    fade_.SetSlideDuration(kPictureFade);
    fade_.SetTweenType(gfx::Tween::EASE_OUT);
  }

  void SetPicture(const gfx::Image& image) {
    const gfx::ImageSkia source = image.AsImageSkia();
    const int side = std::min(source.width(), source.height());
    if (side <= 0) return;
    // The middle square, filling the picture.
    picture_ = gfx::ImageSkiaOperations::CreateResizedImage(
        gfx::ImageSkiaOperations::ExtractSubset(
            source, gfx::Rect((source.width() - side) / 2,
                              (source.height() - side) / 2, side, side)),
        skia::ImageOperations::RESIZE_BEST, gfx::Size(kPicture, kPicture));
    if (gfx::Animation::PrefersReducedMotion()) {
      fade_.Reset(1);
      SchedulePaint();
    } else {
      fade_.Reset();
      fade_.Show();
    }
  }

 private:
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    const SkColor ink = GetPopupSurface(*this).text;
    glyph_ = favicon_.IsEmpty()
                 ? gfx::CreateVectorIcon(kPageIcon, kGlyph,
                                         GetPopupSurface(*this).secondary)
                 : ReadableFavicon(ui::ImageModel::FromImage(favicon_), ink)
                       .Rasterize(GetColorProvider());
  }

  void OnPaint(gfx::Canvas* canvas) override {
    const gfx::RectF bounds(GetLocalBounds());
    const PopupSurface surface = GetPopupSurface(*this);
    {
      gfx::ScopedCanvas clip(canvas);
      canvas->ClipPath(gfx::ContinuousRoundRectPath(bounds, Corner()),
                       /*do_anti_alias=*/true);
      const double shown = picture_.isNull() ? 0 : fade_.GetCurrentValue();
      if (shown < 1) {
        cc::PaintFlags plate;
        plate.setColor(SkColorSetA(surface.text, kPopupFieldFill));
        canvas->DrawRect(bounds, plate);
        PaintGlyph(canvas);
      }
      if (shown > 0) {
        cc::PaintFlags flags;
        flags.setAlphaf(static_cast<float>(shown));
        canvas->DrawImageInt(picture_, 0, 0, flags);
      }
    }
    gfx::RectF edge = bounds;
    edge.Inset(0.5f);
    cc::PaintFlags line;
    line.setAntiAlias(true);
    line.setStyle(cc::PaintFlags::kStroke_Style);
    line.setStrokeWidth(1);
    line.setColor(surface.hairline);
    canvas->DrawRoundRect(edge, Corner() - 0.5f, line);
  }

  // The favicon at twice its usual size. Its pixels are doubled rather than
  // blurred whenever they divide evenly, so it stays sharp.
  void PaintGlyph(gfx::Canvas* canvas) {
    if (glyph_.isNull()) return;
    const int size = favicon_.IsEmpty() ? kGlyph : kFavicon;
    const int x = (width() - size) / 2;
    const int y = (height() - size) / 2;
    const int pixels = static_cast<int>(size * canvas->image_scale());
    const int source = glyph_.GetRepresentation(canvas->image_scale())
                           .pixel_width();
    const bool filter = source <= 0 || pixels % source != 0;
    canvas->DrawImageInt(glyph_, 0, 0, glyph_.width(), glyph_.height(), x, y,
                         size, size, filter);
  }

  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation*) override { SchedulePaint(); }

  const gfx::Image favicon_;
  gfx::ImageSkia glyph_;
  gfx::ImageSkia picture_;
  gfx::SlideAnimation fade_{this};
  aux::DisplayClock clock_{*this, {raw_ref<gfx::Animation>(fade_)}};
};
BEGIN_METADATA(PagePicture)
END_METADATA

class BookmarkBubble final : public views::BubbleDialogDelegate {
 public:
  BookmarkBubble(views::BubbleAnchor anchor,
                 content::WebContents& web_contents,
                 tabs::TabInterface& tab,
                 BrowserWindowInterface& browser,
                 const GURL& url,
                 bool already_bookmarked,
                 std::unique_ptr<views::View> price_tracking,
                 base::OnceClosure done,
                 base::OnceClosure closed)
      : views::BubbleDialogDelegate(anchor, views::BubbleBorder::TOP_RIGHT),
        browser_(browser),
        url_(url),
        done_(std::move(done)),
        closed_(std::move(closed)),
        action_item_(CHECK_DEREF(actions::ActionManager::Get().FindAction(
            kActionBookmarkThisTab,
            BrowserActions::From(&browser)->root_action_item()))) {
    // The popup surface with the popover's corner; no title bar and no close
    // button: a click elsewhere or Escape closes it, keeping the edits.
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets(kInset));
    set_fixed_width(kWidth);
    set_corner_radius(frame_metrics::PopoverRadius());
    const std::u16string title = l10n_util::GetStringUTF16(
        already_bookmarked ? IDS_BOOKMARK_BUBBLE_PAGE_BOOKMARK
                           : IDS_BOOKMARK_BUBBLE_PAGE_BOOKMARKED);
    SetAccessibleTitle(title);
    SetAcceptCallback(
        base::BindOnce(&BookmarkBubble::Done, base::Unretained(this)));
    RegisterWindowClosingCallback(
        base::BindOnce(&BookmarkBubble::Closing, base::Unretained(this)));
    SetContentsView(MakeContents(title, web_contents, std::move(price_tracking)));
    SetInitiallyFocusedView(name_);

    action_item_->SetIsShowingBubble(true);
    tab_subscriptions_.push_back(tab.RegisterWillDetach(base::BindRepeating(
        [](BookmarkBubble* bubble, tabs::TabInterface*,
           tabs::TabInterface::DetachReason) { bubble->CloseBubble(); },
        base::Unretained(this))));
    tab_subscriptions_.push_back(tab.RegisterWillDeactivate(base::BindRepeating(
        [](BookmarkBubble* bubble, tabs::TabInterface*) {
          bubble->CloseBubble();
        },
        base::Unretained(this))));
  }

  void SetPicture(const gfx::Image& image) { picture_->SetPicture(image); }

 private:
  // The title; the picture beside Name and Folder; price tracking for a
  // product; Remove and Done at the foot, on the right.
  std::unique_ptr<views::View> MakeContents(
      const std::u16string& title,
      content::WebContents& web_contents,
      std::unique_ptr<views::View> price_tracking) {
    auto contents = std::make_unique<views::View>();
    contents->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));

    auto* heading = contents->AddChildView(std::make_unique<views::Label>(title));
    const gfx::FontList font;
    heading->SetFontList(font.Derive(14 - font.GetFontSize(), gfx::Font::NORMAL,
                                     gfx::Font::Weight::MEDIUM));
    heading->SetLineHeight(20);
    heading->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    heading->SetAutoColorReadabilityEnabled(false);
    heading->SetEnabledColor(ui::kColorMenuItemForeground);
    heading->GetViewAccessibility().SetRole(ax::mojom::Role::kHeading);
    heading->SetProperty(views::kMarginsKey,
                         gfx::Insets::TLBR(0, 0, kGroupGap, 0));

    auto* form = contents->AddChildView(std::make_unique<views::View>());
    auto* row = form->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), kGroupGap));
    picture_ = form->AddChildView(std::make_unique<PagePicture>(web_contents));
    auto* fields = form->AddChildView(std::make_unique<views::View>());
    fields->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical, gfx::Insets(), kGap));
    row->SetFlexForView(fields, 1);

    bookmarks::BookmarkModel* model =
        BookmarkModelFactory::GetForBrowserContext(browser_->GetProfile());
    const bookmarks::BookmarkNode* node =
        model->GetMostRecentlyAddedUserNodeForURL(url_);
    name_ = fields->AddChildView(std::make_unique<NameField>(node->GetTitle()));
    name_->SelectAll(/*reversed=*/true);
    folder_ = fields->AddChildView(std::make_unique<FolderSelect>(
        std::make_unique<RecentlyUsedFoldersComboModel>(model, node)));
    folder_->SetCallback(base::BindRepeating(&BookmarkBubble::OnFolderChosen,
                                             base::Unretained(this)));

    if (price_tracking) {
      price_tracking->SetProperty(views::kMarginsKey,
                                  gfx::Insets::TLBR(kGroupGap, 0, 0, 0));
      contents->AddChildView(std::move(price_tracking));
    }

    auto* buttons = contents->AddChildView(std::make_unique<views::View>());
    buttons->SetProperty(views::kMarginsKey,
                         gfx::Insets::TLBR(kGroupGap, 0, 0, 0));
    buttons->SetLayoutManager(std::make_unique<views::BoxLayout>(
                                  views::BoxLayout::Orientation::kHorizontal,
                                  gfx::Insets(), kGap))
        ->set_main_axis_alignment(views::BoxLayout::MainAxisAlignment::kEnd);
    auto* remove = buttons->AddChildView(std::make_unique<PaneButton>(
        base::BindRepeating(&BookmarkBubble::Remove, base::Unretained(this)),
        l10n_util::GetStringUTF16(IDS_BOOKMARK_BUBBLE_REMOVE_BOOKMARK),
        /*primary=*/false));
    remove->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
    remove->AddAccelerator(ui::Accelerator(ui::VKEY_R, ui::EF_ALT_DOWN));
    remove->SetProperty(views::kElementIdentifierKey,
                        kBookmarkSecondaryButtonId);
    auto* done = buttons->AddChildView(std::make_unique<PaneButton>(
        base::BindRepeating(&BookmarkBubble::AcceptDialog,
                            base::Unretained(this)),
        l10n_util::GetStringUTF16(IDS_DONE), /*primary=*/true));
    done->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
    // Return is Done from anywhere in the bubble, as the default button.
    done->AddAccelerator(ui::Accelerator(ui::VKEY_RETURN, ui::EF_NONE));
    done->GetViewAccessibility().SetIsDefault(true);
    done->SetProperty(views::kElementIdentifierKey, kBookmarkBubbleOkButtonId);
    return contents;
  }

  bookmarks::BookmarkModel& Model() {
    return *BookmarkModelFactory::GetForBrowserContext(browser_->GetProfile());
  }

  void Done() {
    ApplyEdits();
    std::move(done_).Run();
  }

  void Closing() {
    if (should_apply_edits_) ApplyEdits();
    action_item_->SetIsShowingBubble(false);
    std::move(closed_).Run();
  }

  void Remove() {
    base::RecordAction(base::UserMetricsAction("BookmarkBubble_Unstar"));
    should_apply_edits_ = false;
    if (const bookmarks::BookmarkNode* node =
            Model().GetMostRecentlyAddedUserNodeForURL(url_)) {
      Model().Remove(node, bookmarks::metrics::BookmarkEditSource::kUser,
                     FROM_HERE);
    }
    CloseBubble();
  }

  // The menu's last item, "Choose another folder…", opens the full editor in
  // place of the bubble.
  void OnFolderChosen() {
    if (*folder_->GetSelectedIndex() + 1 !=
        folder_->folders().GetItemCount()) {
      return;
    }
    base::RecordAction(
        base::UserMetricsAction("BookmarkBubble_EditFromCombobox"));
    Profile* const profile = browser_->GetProfile();
    const bookmarks::BookmarkNode* node =
        Model().GetMostRecentlyAddedUserNodeForURL(url_);
    const gfx::NativeWindow parent =
        anchor_widget() ? anchor_widget()->GetNativeWindow()
                        : gfx::NativeWindow();
    // Closing keeps the name typed so far.
    CloseBubble();
    if (node && parent) {
      BookmarkEditor::Show(parent, profile,
                           BookmarkEditor::EditDetails::EditNode(node),
                           BookmarkEditor::SHOW_TREE);
    }
  }

  void ApplyEdits() {
    should_apply_edits_ = false;
    const bookmarks::BookmarkNode* node =
        Model().GetMostRecentlyAddedUserNodeForURL(url_);
    if (!node) return;
    const std::u16string name(name_->GetText());
    if (name != node->GetTitle()) {
      Model().SetTitle(node, name,
                       bookmarks::metrics::BookmarkEditSource::kUser);
      base::RecordAction(
          base::UserMetricsAction("BookmarkBubble_ChangeTitleInBubble"));
    }
    folder_->folders().MaybeChangeParent(node, *folder_->GetSelectedIndex());
    if (auto* education = BrowserUserEducationInterface::From(&*browser_)) {
      education->MaybeShowFeaturePromo(
          feature_engagement::kIPHPowerBookmarksSidePanelFeature);
    }
  }

  void CloseBubble() {
    if (views::Widget* widget = GetWidget()) widget->Close();
  }

  const raw_ref<BrowserWindowInterface> browser_;
  const GURL url_;
  base::OnceClosure done_;
  base::OnceClosure closed_;
  const raw_ref<actions::ActionItem> action_item_;
  bool should_apply_edits_ = true;
  raw_ptr<PagePicture> picture_ = nullptr;
  raw_ptr<NameField> name_ = nullptr;
  raw_ptr<FolderSelect> folder_ = nullptr;
  // Closes the bubble when its tab leaves or goes to the background.
  std::vector<base::CallbackListSubscription> tab_subscriptions_;
};

}  // namespace

std::unique_ptr<views::BubbleDialogDelegate> MakeBookmarkBubble(
    views::BubbleAnchor anchor,
    content::WebContents& web_contents,
    tabs::TabInterface& tab,
    BrowserWindowInterface& browser,
    const GURL& url,
    bool already_bookmarked,
    std::unique_ptr<views::View> price_tracking,
    base::OnceClosure done,
    base::OnceClosure closed) {
  return std::make_unique<BookmarkBubble>(
      anchor, web_contents, tab, browser, url, already_bookmarked,
      std::move(price_tracking), std::move(done), std::move(closed));
}

void SetBookmarkBubbleImage(views::BubbleDialogDelegate& bubble,
                            const gfx::Image& image) {
  static_cast<BookmarkBubble&>(bubble).SetPicture(image);
}
}  // namespace aux
