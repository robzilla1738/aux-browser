// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_primary_password_sheet.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_setup_window.h"
#include "chrome/browser/ui/views/frame/aux_sheet_button.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/grit/generated_resources.h"
#include "third_party/boringssl/src/include/openssl/mem.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/ime/text_input_type.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/color/color_provider.h"
#include "ui/display/screen.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/font.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/controls/textfield/textfield_controller.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/view.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/view_observer.h"
#include "ui/views/widget/widget.h"

namespace aux {
namespace {

// The install and uninstall sheets' measures (aux_app_install.cc).
constexpr int kWidth = 288;
constexpr int kInset = 20;

gfx::FontList Font(int size, gfx::Font::Weight weight) {
  const gfx::FontList font;
  return font.Derive(size - font.GetFontSize(), gfx::Font::NORMAL, weight);
}
// The address field's ink, as the other sheets'; fills are it at low alpha.
SkColor Ink(const views::View& view) {
  if (const auto* provider = view.GetColorProvider())
    return SkColorSetA(provider->GetColor(kColorOmniboxText), SK_AlphaOPAQUE);
  return GetPopupSurface(view).text;
}
std::unique_ptr<views::Label> MakeLabel(std::u16string text, int size,
                                        gfx::Font::Weight weight) {
  auto label = std::make_unique<views::Label>(std::move(text));
  label->SetAutoColorReadabilityEnabled(false);
  label->SetSubpixelRenderingEnabled(false);
  label->SetFontList(Font(size, weight));
  label->SetHorizontalAlignment(gfx::ALIGN_CENTER);
  label->SetMultiLine(true);
  return label;
}

// ---- The sheet's face: what it asks, the field, Import and Skip.

class PasswordView final : public views::View,
                           public views::TextfieldController,
                           public views::ViewObserver {
  METADATA_HEADER(PasswordView, views::View)

 public:
  PasswordView(const std::u16string& browser_name,
               base::RepeatingClosure go_on,
               base::RepeatingClosure skip)
      : go_on_(std::move(go_on)) {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);

    title_ = AddChildView(MakeLabel(
        l10n_util::GetStringFUTF16(IDS_AUX_IMPORT_PRIMARY_PASSWORD_TITLE, browser_name), 15,
        gfx::Font::Weight::SEMIBOLD));
    title_->GetViewAccessibility().SetRole(ax::mojom::Role::kHeading);
    detail_ = AddChildView(MakeLabel(
        l10n_util::GetStringFUTF16(IDS_AUX_IMPORT_PRIMARY_PASSWORD_BODY, browser_name), 12,
        gfx::Font::Weight::NORMAL));
    detail_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(8, 4, 16, 4));

    field_ = AddChildView(std::make_unique<views::View>());
    field_->SetPreferredSize(gfx::Size(0, SheetButton::kHeight));
    field_->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 12)))
        ->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    field_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 12, 0));
    password_ = field_->AddChildView(std::make_unique<views::Textfield>());
    // A password field: views turns on macOS Secure Event Input while it has
    // focus, as NSSecureTextField does.
    password_->SetTextInputType(ui::TEXT_INPUT_TYPE_PASSWORD);
    password_->SetController(this);
    // An empty border also drops the default focus ring; the fill shows focus.
    password_->SetBorder(views::CreateEmptyBorder(gfx::Insets()));
    password_->SetBackgroundEnabled(false);
    password_->SetBackgroundColor(SK_ColorTRANSPARENT);
    password_->SetTextColorId(kColorOmniboxText);
    password_->SetPlaceholderTextColorId(kColorOmniboxTextDimmed);
    password_->SetFontList(Font(13, gfx::Font::Weight::NORMAL));
    password_->SetPlaceholderText(
        l10n_util::GetStringUTF16(IDS_AUX_IMPORT_PRIMARY_PASSWORD_FIELD));
    password_->GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_IMPORT_PRIMARY_PASSWORD_FIELD));
    static_cast<views::BoxLayout*>(field_->GetLayoutManager())
        ->SetFlexForView(password_, 1);
    password_focus_.Observe(password_.get());

    import_ = AddChildView(std::make_unique<SheetButton>(
        go_on_, l10n_util::GetStringUTF16(IDS_AUX_IMPORT_PRIMARY_PASSWORD_CONTINUE),
        /*primary=*/true));
    skip_ = AddChildView(std::make_unique<SheetButton>(
        std::move(skip), l10n_util::GetStringUTF16(IDS_AUX_IMPORT_PRIMARY_PASSWORD_SKIP),
        /*primary=*/false));
    skip_->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(6, 0, 0, 0));
    UpdateImportEnabled();
  }
  ~PasswordView() override { Clear(); }

  views::Textfield& field() { return *password_; }

  // The typed password as UTF-8, taken out of the field, which is left empty.
  aux_import::CapturedSourcePassword TakePassword() {
    std::string utf8 = base::UTF16ToUTF8(password_->GetText());
    std::vector<uint8_t> bytes(utf8.begin(), utf8.end());
    OPENSSL_cleanse(utf8.data(), utf8.size());
    Clear();
    return aux_import::CapturedSourcePassword(std::move(bytes));
  }

  // Checking: the field and Import rest in place; Skip still skips.
  void ShowChecking() {
    checking_ = true;
    password_->SetReadOnly(true);
    import_->SetEnabled(false);
    UpdateColors();
  }
  // Wrong: said in place of the explanation, the field empty and focused.
  void ShowWrong() {
    checking_ = false;
    wrong_ = true;
    password_->SetReadOnly(false);
    detail_->SetText(l10n_util::GetStringUTF16(IDS_AUX_IMPORT_PRIMARY_PASSWORD_WRONG));
    detail_->GetViewAccessibility().AnnounceAlert(detail_->GetText());
    password_->RequestFocus();
    UpdateImportEnabled();
    UpdateColors();
    // The new words may take another line.
    if (auto* widget = GetWidget()) {
      if (auto* delegate = widget->widget_delegate()->AsBubbleDialogDelegate())
        delegate->SizeToContents();
    }
  }

  // views::View:
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    UpdateColors();
  }

 private:
  // Empties the field and drops its undo history, so the field holds no copy
  // of the password. What views made of it is freed but not wiped, and Aux
  // can't reach it: the undo records of the typing and of this clearing (each
  // keeps the text it replaced) and the render text's buffers. Clearing the
  // history first frees the typing's records before this records one more.
  void Clear() {
    if (!password_) return;
    password_->ClearEditHistory();
    password_->SetText(std::u16string());
    password_->ClearEditHistory();
  }
  void UpdateImportEnabled() {
    if (!checking_) import_->SetEnabled(!password_->GetText().empty());
  }
  void UpdateColors() {
    if (!GetWidget()) return;
    const SkColor ink = Ink(*this);
    title_->SetEnabledColor(ink);
    // A wrong password reads in the ink; the explanation is quieter.
    detail_->SetEnabledColor(SkColorSetA(ink, wrong_ ? 0xff : 0xb3));
    // The address field's fills: soft at rest, brighter focused.
    field_->SetBackground(views::CreateRoundedRectBackground(
        SkColorSetA(ink, password_->HasFocus() && !checking_ ? 0x29 : 0x14),
        static_cast<float>(
            std::min(frame_metrics::ControlRadius(), SheetButton::kHeight / 2))));
  }

  // views::TextfieldController:
  void ContentsChanged(views::Textfield*, const std::u16string&) override {
    UpdateImportEnabled();
  }
  bool HandleKeyEvent(views::Textfield* sender, const ui::KeyEvent& event) override {
    if (event.type() != ui::EventType::kKeyPressed || sender->IsIMEComposing() ||
        event.key_code() != ui::VKEY_RETURN) {
      return false;
    }
    if (import_->GetEnabled()) go_on_.Run();
    return true;
  }

  // views::ViewObserver:
  void OnViewFocused(views::View*) override { UpdateColors(); }
  void OnViewBlurred(views::View*) override { UpdateColors(); }

  const base::RepeatingClosure go_on_;
  raw_ptr<views::Label> title_ = nullptr;
  raw_ptr<views::Label> detail_ = nullptr;
  raw_ptr<views::View> field_ = nullptr;
  raw_ptr<views::Textfield> password_ = nullptr;
  raw_ptr<SheetButton> import_ = nullptr;
  raw_ptr<SheetButton> skip_ = nullptr;
  bool checking_ = false;
  bool wrong_ = false;
  base::ScopedObservation<views::View, views::ViewObserver> password_focus_{this};
};
BEGIN_METADATA(PasswordView)
END_METADATA

// ---- The sheet: asks until a password opens the passwords or the person
// skips them. However it closes, the import learns which.

class PasswordSheet final : public views::BubbleDialogDelegate {
 public:
  PasswordSheet(views::View* anchor, std::optional<gfx::Rect> anchor_rect,
                const std::u16string& browser_name, PrimaryPasswordCheck check,
                base::OnceClosure skipped)
      : views::BubbleDialogDelegate(anchor, views::BubbleBorder::TOP_CENTER),
        anchor_rect_(anchor_rect),
        check_(std::move(check)),
        skipped_(std::move(skipped)) {
    SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
    SetShowCloseButton(false);
    set_margins(gfx::Insets::TLBR(kInset, kInset, kInset - 4, kInset));
    set_fixed_width(kWidth);
    // A plain bubble: its widget is the popup surface (aux_popup_surface.h),
    // with the popover's corner in the current style.
    set_corner_radius(frame_metrics::PopoverRadius());
    // Looking the password up in another app mustn't skip the passwords.
    set_close_on_deactivate(false);
    // Escape skips, as Skip does.
    SetCancelCallbackWithClose(base::BindRepeating(
        [](PasswordSheet* sheet) {
          sheet->Skip();
          return true;
        },
        base::Unretained(this)));
    SetAccessibleTitle(
        l10n_util::GetStringFUTF16(IDS_AUX_IMPORT_PRIMARY_PASSWORD_TITLE, browser_name));
    auto view = std::make_unique<PasswordView>(
        browser_name, base::BindRepeating(&PasswordSheet::GoOn, base::Unretained(this)),
        base::BindRepeating(&PasswordSheet::CancelDialog, base::Unretained(this)));
    view_ = view.get();
    SetInitiallyFocusedView(&view_->field());
    SetContentsView(std::move(view));
    if (anchor_rect_) SetAnchorRect(*anchor_rect_);
  }
  // The window or profile going away closes the sheet: that skips too. The
  // sheet lives exactly as long as its window (CreateAuxBubble), so GetWidget()
  // holds until here; from here nothing reaches it, not even what Skip runs.
  ~PasswordSheet() override {
    weak_.InvalidateWeakPtrs();
    Skip();
  }

  base::WeakPtr<PasswordSheet> AsWeakPtr() { return weak_.GetWeakPtr(); }
  // The import was cancelled: the sheet goes and tells it nothing.
  void Withdraw() {
    skipped_.Reset();
    GetWidget()->Close();
  }

 private:
  // views::BubbleDialogDelegate: hung just inside the top of the page.
  gfx::Rect GetAnchorRect() const override {
    if (anchor_rect_ || !GetAnchorView()) return views::BubbleDialogDelegate::GetAnchorRect();
    const gfx::Rect page = GetAnchorView()->GetBoundsInScreen();
    return gfx::Rect(page.CenterPoint().x(), page.y() + 8, 0, 0);
  }

  void GoOn() {
    if (checking_ || !skipped_) return;
    checking_ = true;
    view_->ShowChecking();
    check_.Run(view_->TakePassword(),
               base::BindOnce(&PasswordSheet::Answered, weak_.GetWeakPtr()));
  }
  void Answered(bool opened) {
    checking_ = false;
    if (!opened) {
      view_->ShowWrong();
      return;
    }
    skipped_.Reset();
    GetWidget()->Close();
  }
  void Skip() {
    if (skipped_) std::move(skipped_).Run();
  }

  const std::optional<gfx::Rect> anchor_rect_;
  const PrimaryPasswordCheck check_;
  base::OnceClosure skipped_;
  raw_ptr<PasswordView> view_ = nullptr;
  bool checking_ = false;
  base::WeakPtrFactory<PasswordSheet> weak_{this};
};

}  // namespace

base::OnceClosure AskPrimaryPassword(Profile& profile,
                                     const std::u16string& browser_name,
                                     PrimaryPasswordCheck check,
                                     base::OnceClosure skipped) {
  // Setup's own window while it is open; else the window importing.
  views::View* anchor = SetupWindowPage(profile);
  if (!anchor) {
    auto* browsers = ProfileBrowserCollection::GetForProfile(&profile);
    BrowserWindowInterface* browser = browsers ? browsers->FindTabbedBrowser() : nullptr;
    if (auto* view = browser ? BrowserView::GetBrowserViewForBrowser(browser) : nullptr)
      anchor = view->contents_container();
  }
  // No window at all: at the top of the screen, on its own.
  std::optional<gfx::Rect> anchor_rect;
  if (!anchor) {
    const gfx::Rect area = display::Screen::Get()->GetPrimaryDisplay().work_area();
    anchor_rect = gfx::Rect(area.CenterPoint().x(), area.y() + area.height() / 5, 0, 0);
  }
  auto sheet = std::make_unique<PasswordSheet>(anchor, anchor_rect, browser_name,
                                               std::move(check), std::move(skipped));
  base::WeakPtr<PasswordSheet> weak = sheet->AsWeakPtr();
  views::Widget* widget = CreateAuxBubble(std::move(sheet));
  AnimateAsPopover(*widget);
  widget->Show();
  widget->Activate();
  return base::BindOnce(&PasswordSheet::Withdraw, std::move(weak));
}

}  // namespace aux
