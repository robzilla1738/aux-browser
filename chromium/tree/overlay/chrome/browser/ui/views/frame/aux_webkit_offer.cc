// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_webkit_offer.h"

#include <algorithm>
#include <memory>
#include <utility>

#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/ui/views/frame/aux_site_engine_service.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/frame/contents_container_view.h"
#include "chrome/browser/ui/views/frame/contents_web_view.h"
#include "chrome/grit/generated_resources.h"
#include "components/tabs/public/tab_interface.h"
#include "components/vector_icons/vector_icons.h"
#include "content/public/browser/page_user_data.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "net/base/url_util.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/color/color_id.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/image_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/link.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/style/typography.h"
#include "ui/views/widget/widget.h"
#include "url/origin.h"

namespace aux::site_engine {
namespace {

constexpr int kEdge = 12;
constexpr int kPadding = 16;
constexpr int kActionGap = 8;
constexpr int kGlyph = 18;

using l10n_util::GetStringFUTF16;
using l10n_util::GetStringUTF16;
using views::BoxLayout;

class OfferContents final : public views::View {
  METADATA_HEADER(OfferContents, views::View)

 public:
  OfferContents(int width,
                const std::u16string& title,
                const std::u16string& explanation,
                base::RepeatingClosure settings,
                base::RepeatingClosure dismiss,
                base::RepeatingClosure never) {
    const int inner = width - 2 * kPadding;
    SetLayoutManager(std::make_unique<BoxLayout>(
        BoxLayout::Orientation::kVertical, gfx::Insets(kPadding), 10));

    auto* heading = AddChildView(std::make_unique<views::View>());
    auto* line = heading->SetLayoutManager(std::make_unique<BoxLayout>(
        BoxLayout::Orientation::kHorizontal, gfx::Insets(), kActionGap));
    line->set_cross_axis_alignment(BoxLayout::CrossAxisAlignment::kCenter);
    icon_ = heading->AddChildView(std::make_unique<views::ImageView>());
    title_ = heading->AddChildView(std::make_unique<views::Label>(
        title, views::style::CONTEXT_LABEL, views::style::STYLE_BODY_3_BOLD));
    line->SetFlexForView(title_, 1);
    Wrap(*title_, inner - kGlyph - kActionGap);
    body_ = AddChildView(std::make_unique<views::Label>(explanation));
    Wrap(*body_, inner);
    if (never) {
      never_ = AddChildView(std::make_unique<views::Link>(
          GetStringUTF16(IDS_AUX_WEBKIT_NEVER)));
      never_->SetCallback(std::move(never));
      never_->SetForceUnderline(false);
      never_->SetSubpixelRenderingEnabled(false);
      never_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    }
    auto* actions = AddChildView(std::make_unique<views::View>());
    auto* row = actions->SetLayoutManager(std::make_unique<BoxLayout>(
        BoxLayout::Orientation::kHorizontal, gfx::Insets(), kActionGap));
    row->set_cross_axis_alignment(BoxLayout::CrossAxisAlignment::kCenter);
    row->set_main_axis_alignment(BoxLayout::MainAxisAlignment::kEnd);
    close_ = actions->AddChildView(std::make_unique<PaneButton>(
        std::move(dismiss), GetStringUTF16(IDS_AUX_WEBKIT_DISMISS), false));
    settings_ = actions->AddChildView(std::make_unique<PaneButton>(
        std::move(settings), GetStringUTF16(IDS_AUX_WEBKIT_ENABLE),
        true));
    // These controls paint over a translucent popover layer.
    close_->SetTextSubpixelRenderingEnabled(false);
    settings_->SetTextSubpixelRenderingEnabled(false);
    if (actions->GetPreferredSize().width() > inner) {
      row->SetOrientation(BoxLayout::Orientation::kVertical);
      row->set_cross_axis_alignment(BoxLayout::CrossAxisAlignment::kStretch);
      actions->ReorderChildView(close_, 1);
    }
  }

  views::View* settings_button() const { return settings_; }

 private:
  static void Wrap(views::Label& label, int width) {
    label.SetHorizontalAlignment(gfx::ALIGN_LEFT);
    label.SetMultiLine(true);
    label.SetAllowCharacterBreak(true);
    label.SetMaximumWidth(width);
    label.SetSubpixelRenderingEnabled(false);
  }

  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    const auto surface = GetPopupSurface(*this);
    icon_->SetImage(ui::ImageModel::FromVectorIcon(never_ ? vector_icons::kPlayArrowFilledFlippableIcon
                                                          : vector_icons::kGlobeIcon,
                                                   surface.secondary, kGlyph));
    title_->SetEnabledColor(surface.text);
    body_->SetEnabledColor(surface.secondary);
    if (never_) {
      never_->SetEnabledColor(surface.secondary);
    }
  }

  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> title_ = nullptr;
  raw_ptr<views::Label> body_ = nullptr;
  raw_ptr<PaneButton> close_ = nullptr;
  raw_ptr<views::Link> never_ = nullptr;
  raw_ptr<PaneButton> settings_ = nullptr;
};

BEGIN_METADATA(OfferContents)
END_METADATA

class Offer final : public views::BubbleDialogDelegate,
                    public content::WebContentsObserver {
 public:
  Offer(content::WebContents& page,
        views::View& anchor,
        const std::u16string& title,
        const std::u16string& explanation,
        bool explicit_choice)
      : views::BubbleDialogDelegate(&anchor, views::BubbleBorder::TOP_RIGHT),
        content::WebContentsObserver(&page),
        explicit_choice_(explicit_choice),
        site_(url::Origin::Create(PageURL(&page))) {
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    SetBackgroundColor(ui::kColorToastBackgroundProminent);
    set_margins(gfx::Insets());
    set_corner_radius(frame_metrics::PopoverRadius());
    set_close_on_deactivate(true);
    // The native "Focus inactive pop-up" command discovers this pane's
    // toast anchor. ShowInactive leaves the current page editor focused.
    set_focus_traversable_from_anchor_view(true);
    SetAccessibleWindowRole(ax::mojom::Role::kAlert);
    SetAccessibleTitle(title);
    const int width = std::clamp(anchor.width() - 2 * kEdge, 230, 364);
    set_fixed_width(width);
    auto contents = std::make_unique<OfferContents>(
        width, title, explanation,
        base::BindRepeating(&Offer::Settings, weak_.GetWeakPtr()),
        base::BindRepeating(&Offer::Dismiss, weak_.GetWeakPtr(), false),
        explicit_choice
            ? base::RepeatingClosure()
            : base::BindRepeating(&Offer::Dismiss, weak_.GetWeakPtr(), true));
    SetInitiallyFocusedView(contents->settings_button());
    SetContentsView(std::move(contents));
  }

  base::WeakPtr<Offer> AsWeakPtr() { return weak_.GetWeakPtr(); }

  bool ShouldReplace(bool explicit_choice) const {
    return explicit_choice && !explicit_choice_;
  }

  gfx::Rect GetAnchorRect() const override {
    auto* anchor = GetAnchorView();
    if (!anchor) {
      return {};
    }
    auto bounds = anchor->GetBoundsInScreen();
    bounds.Offset(0, kEdge);
    bounds.Inset(gfx::Insets::VH(0, kEdge));
    return gfx::Rect(base::i18n::IsRTL() ? bounds.x() : bounds.right(),
                     bounds.y(), 0, 0);
  }

  void CloseOffer() {
    weak_.InvalidateWeakPtrs();
    Observe(nullptr);
    if (auto* widget = GetWidget(); widget && !widget->IsClosed()) {
      widget->Close();
    }
  }

 private:
  bool Current() const {
    return web_contents() && GetWidget() && !GetWidget()->IsClosed() &&
           web_contents()->GetVisibility() == content::Visibility::VISIBLE &&
           site_.IsSameOriginWith(PageURL(web_contents()));
  }

  void Settings() {
    if (!Current()) return CloseOffer();
    auto target = web_contents()->GetWeakPtr();
    CloseOffer();
    if (target) OpenSettings(target.get());
  }

  void Dismiss(bool all) {
    if (Current() && !explicit_choice_) {
      DismissOffer(web_contents(), all);
    }
    CloseOffer();
  }

  void WebContentsDestroyed() override { CloseOffer(); }
  void PrimaryPageChanged(content::Page&) override { CloseOffer(); }
  void OnVisibilityChanged(content::Visibility visibility) override {
    if (visibility == content::Visibility::HIDDEN) {
      CloseOffer();
    }
  }

  const bool explicit_choice_;
  const url::Origin site_;
  base::WeakPtrFactory<Offer> weak_{this};
};

// No window-level registry or idle observer. Only a document that has been
// offered WebKit holds a reference to its still-open panel.
struct DocumentOffer final : content::PageUserData<DocumentOffer> {
  explicit DocumentOffer(content::Page& page) : PageUserData(page) {}
  base::WeakPtr<Offer> current;
  PAGE_USER_DATA_KEY_DECL();
};
PAGE_USER_DATA_KEY_IMPL(DocumentOffer);

}  // namespace

bool ShowOffer(content::WebContents* page,
               std::u16string service,
               bool explicit_choice) {
  if (!page || page->GetVisibility() != content::Visibility::VISIBLE ||
      (Enabled() && !explicit_choice)) {
    return false;
  }
  const auto url = PageURL(page);
  if (!url.SchemeIsHTTPOrHTTPS()) {
    return false;
  }
  auto* tab = tabs::TabInterface::MaybeGetFromContents(page);
  auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
  auto* view =
      browser ? BrowserView::GetBrowserViewForBrowser(browser) : nullptr;
  auto* container = view ? view->GetContentsContainerViewFor(page) : nullptr;
  auto* contents = container ? container->contents_view() : nullptr;
  if (!contents || !contents->IsDrawn() || contents->web_contents() != page) {
    return false;
  }
  auto* anchor = container->GetToastAnchorView();

  auto* state = DocumentOffer::GetOrCreateForPage(page->GetPrimaryPage());
  if (!state) {
    return false;
  }
  if (auto existing = state->current;
      existing && existing->GetWidget() && !existing->GetWidget()->IsClosed()) {
    if (!existing->ShouldReplace(explicit_choice)) {
      return false;
    }
    existing->CloseOffer();
  }

  const auto site = base::UTF8ToUTF16(net::IsLocalhost(url)
                                          ? url::Origin::Create(url).Serialize()
                                          : url.GetHost());
  const auto title =
      explicit_choice ? site : GetStringFUTF16(IDS_AUX_WEBKIT_TITLE, service.empty() ? site : service);
  const auto explanation =
      explicit_choice ? GetStringUTF16(IDS_AUX_WEBKIT_FAILED)
                      : GetStringUTF16(IDS_AUX_WEBKIT_STREAMING);
  auto offer = std::make_unique<Offer>(*page, *anchor, title, explanation,
                                       explicit_choice);
  state->current = offer->AsWeakPtr();
  auto* widget = CreateAuxBubble(std::move(offer));
  AnimateAsPopover(*widget);
  widget->ShowInactive();
  widget->GetContentsView()->GetViewAccessibility().AnnouncePolitely(
      title + u" " + explanation);
  return true;
}
}  // namespace aux::site_engine
