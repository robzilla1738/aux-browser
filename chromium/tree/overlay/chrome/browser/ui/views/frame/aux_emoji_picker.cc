// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_emoji_picker.h"
#include <array>
#include <memory>
#include <string_view>
#include <utility>
#include <vector>
#include "base/functional/bind.h"
#include "base/location.h"
#include "base/scoped_observation.h"
#include "base/task/single_thread_task_runner.h"
#include "base/i18n/break_iterator.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/emoji/emoji_panel_helper.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/events/event.h"
#include "ui/gfx/font_list.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_space_glyph.h"
#include "chrome/browser/ui/views/frame/aux_theme_picker.h"
#include "ui/views/bubble/bubble_dialog_delegate_view.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/controls/textfield/textfield_controller.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/layout/table_layout.h"
#include "ui/views/view_class_properties.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"
namespace aux {
namespace {
constexpr int kColumns = 8;
constexpr int kCell = 34;
constexpr int kMenuCell = 30;
struct Emoji { const char16_t* glyph; const char* words; };
// Common Space subjects first: home, work, making, learning, play, travel.
// `words` are what a search for one matches.
constexpr Emoji kEmoji[] = {
    {u"🏠", "home house"},
    {u"💼", "work briefcase job office"},
    {u"🎨", "art design paint"},
    {u"🚀", "rocket launch startup ship"},
    {u"📚", "books reading library study"},
    {u"🎓", "school education graduate learn"},
    {u"🧪", "science lab test experiment"},
    {u"💡", "idea light bulb"},
    {u"🖥️", "computer desktop code dev"},
    {u"📝", "notes writing memo"},
    {u"📅", "calendar schedule date"},
    {u"✉️", "mail email letter"},
    {u"💬", "chat messages talk"},
    {u"📈", "chart growth stocks finance"},
    {u"💰", "money finance budget"},
    {u"🛒", "shopping cart store"},
    {u"🎮", "games gaming play"},
    {u"🎵", "music song"},
    {u"🎬", "movies film video"},
    {u"📷", "photos camera"},
    {u"🎧", "audio podcast headphones"},
    {u"🧩", "puzzle hobby"},
    {u"🎯", "goals target focus"},
    {u"🎁", "gift present"},
    {u"✈️", "travel plane flight trip"},
    {u"🏖️", "vacation beach holiday"},
    {u"🌍", "world earth news"},
    {u"🍳", "cooking food recipes"},
    {u"☕", "coffee cafe break"},
    {u"🍕", "pizza food"},
    {u"💪", "fitness gym health"},
    {u"🧘", "yoga calm wellness"},
    {u"🌱", "plant garden growth"},
    {u"🌊", "ocean water wave"},
    {u"🔥", "fire hot trending"},
    {u"⭐", "star favorite"},
    {u"🌙", "moon night"},
    {u"☀️", "sun day weather"},
    {u"❤️", "heart love personal"},
    {u"✨", "sparkles magic new"},
    {u"🐶", "dog pet"},
    {u"🐱", "cat pet"},
    {u"🦊", "fox animal"},
    {u"🐼", "panda animal"},
    {u"👾", "alien gaming retro"},
    {u"🔧", "tools wrench settings fix"},
    {u"🔒", "lock private security"},
    {u"🏀", "basketball sports"},
};

SkColor Ink(const views::View& view) {
  return view.GetColorProvider()
             ? view.GetColorProvider()->GetColor(ui::kColorLabelForeground)
             : SK_ColorBLACK;
}

// Highlight only the hovered glyph cell.
class Cell final : public views::LabelButton {
  METADATA_HEADER(Cell, views::LabelButton)
 public:
  Cell(PressedCallback callback, std::u16string text, int size, int font)
      : LabelButton(std::move(callback), std::move(text)) {
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    // Grid cells are exactly one glyph wide; text buttons get side padding.
    SetBorder(views::CreateEmptyBorder(size ? gfx::Insets() : gfx::Insets::VH(0, 8)));
    SetMinSize(gfx::Size(size, size ? size : kCell));
    label()->SetElideBehavior(gfx::NO_ELIDE);
    SetAnimateOnStateChange(false);
    label()->SetAutoColorReadabilityEnabled(false);
    const gfx::FontList base;
    label()->SetFontList(base.DeriveWithSizeDelta(font - base.GetFontSize()));
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(), 8);
  }
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    Update();
  }
  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    Update();
  }
  // A segment of a two-way choice: the chosen one keeps a quiet fill.
  void SetSelected(bool selected) {
    selected_ = selected;
    GetViewAccessibility().SetIsSelected(selected);
    Update();
  }
 private:
  void Update() {
    if (!GetWidget()) return;
    const SkColor ink = Ink(*this);
    const bool hot = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    SetEnabledTextColors(SkColorSetA(ink, selected_ ? 0xf2 : 0xbf));
    SetBackground(views::CreateRoundedRectBackground(
        hot ? SkColorSetA(ink, 0x17) : selected_ ? SkColorSetA(ink, 0x1f) : SK_ColorTRANSPARENT, 8.f));
  }
  bool selected_ = false;
};
BEGIN_METADATA(Cell)
END_METADATA

class EmojiPickerView final : public views::View,
                              public views::TextfieldController,
                              public views::WidgetObserver {
  METADATA_HEADER(EmojiPickerView, views::View)
 public:
  EmojiPickerView(base::OnceCallback<void(std::u16string)> done,
                 std::u16string current, bool submenu)
      : done_(std::move(done)),
        current_(std::move(current)),
        cell_size_(submenu ? kMenuCell : kCell),
        glyphs_(submenu) {
    auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kVertical, gfx::Insets(), 8));
    layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kStretch);
    // Emoji or one of the monochrome icons, which take the theme's text color.
    auto* kinds = AddChildView(std::make_unique<views::View>());
    kinds->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 4));
    for (const bool glyphs : {false, true}) {
      auto* kind = kinds->AddChildView(std::make_unique<Cell>(
          base::BindRepeating(&EmojiPickerView::SetGlyphs, base::Unretained(this), glyphs),
          l10n_util::GetStringUTF16(glyphs ? IDS_AUX_SPACE_ICON_GLYPH : IDS_AUX_SPACE_ICON_EMOJI), 0, 12));
      kinds_[glyphs] = kind;
    }
    auto* top = AddChildView(std::make_unique<views::View>());
    auto* top_layout = top->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(), 6));
    top_layout->set_cross_axis_alignment(views::BoxLayout::CrossAxisAlignment::kCenter);
    field_ = top->AddChildView(std::make_unique<views::Textfield>());
    field_->SetController(this);
    field_->SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 10)));
    field_->SetPlaceholderText(l10n_util::GetStringUTF16(IDS_AUX_EMOJI_FIELD));
    field_->GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_EMOJI_FIELD));
    field_->SetPreferredSize(gfx::Size(0, 32));
    top_layout->SetFlexForView(field_, 1);
    all_ = top->AddChildView(std::make_unique<Cell>(
        base::BindRepeating(&EmojiPickerView::ShowSystemPanel, base::Unretained(this)),
        l10n_util::GetStringUTF16(IDS_AUX_EMOJI_ALL), 0, 12));
    views::View* grid_and_footer = this;
    if (submenu) {
      auto* scroll = AddChildView(std::make_unique<views::ScrollView>());
      scroll->SetBackgroundColor(std::nullopt);
      // The eight glyphs fill the width even when macOS always shows scrollbars.
      scroll->SetVerticalScrollBarMode(views::ScrollView::ScrollBarMode::kHiddenButEnabled);
      scroll->SetHorizontalScrollBarMode(views::ScrollView::ScrollBarMode::kDisabled);
      scroll->ClipHeightTo(0, 6 * cell_size_ + cell_size_ / 2);
      grid_and_footer = scroll->SetContents(std::make_unique<views::View>());
      grid_and_footer->SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kVertical));
      kinds->SetVisible(false);
      top->SetVisible(false);
    }
    grid_ = grid_and_footer->AddChildView(std::make_unique<views::View>());
    Fill(std::u16string());
    auto* footer = grid_and_footer->AddChildView(std::make_unique<views::View>());
    auto* footer_layout = footer->SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal));
    auto* none = footer->AddChildView(std::make_unique<Cell>(
        base::BindRepeating(&EmojiPickerView::Choose, base::Unretained(this),
                            std::u16string()),
        l10n_util::GetStringUTF16(IDS_AUX_EMOJI_NONE), 0, 12));
    none->SetHorizontalAlignment(gfx::ALIGN_LEFT);
    footer_layout->SetFlexForView(none, 1);
    if (submenu) {
      auto* emoji = footer->AddChildView(std::make_unique<Cell>(
          views::Button::PressedCallback(), l10n_util::GetStringUTF16(IDS_AUX_SPACE_ICON_EMOJI), 0, 12));
      // The compact picker exposes the same searchable emoji and glyph catalog.
      emoji->SetCallback(base::BindRepeating(
          [](EmojiPickerView* picker, views::View* kinds, views::View* top, Cell* emoji) {
            kinds->SetVisible(true);
            top->SetVisible(true);
            emoji->SetVisible(false);
            picker->SetGlyphs(false);
          }, base::Unretained(this), base::Unretained(kinds), base::Unretained(top),
          base::Unretained(emoji)));
    }
  }
  void OnThemeChanged() override {
    views::View::OnThemeChanged();
    field_->SetBackgroundColor(SK_ColorTRANSPARENT);
    field_->SetBackground(views::CreateRoundedRectBackground(
        SkColorSetA(Ink(*this), 0x14), 8.f));
    UpdateKinds();
    if (glyphs_) Fill(std::u16string(field_->GetText()));
  }
  void ContentsChanged(views::Textfield* sender, const std::u16string& text) override {
    if (sender->IsIMEComposing()) return;
    std::u16string trimmed;
    base::TrimWhitespace(text, base::TRIM_ALL, &trimmed);
    // Letters search the grid by name; anything else is taken as the emoji itself.
    if (glyphs_ || trimmed.empty() || base::IsStringASCII(trimmed)) { Fill(trimmed); return; }
    // Keep the first character as a person sees it (a whole emoji sequence).
    base::i18n::BreakIterator graphemes(trimmed, base::i18n::BreakIterator::BREAK_CHARACTER);
    if (graphemes.Init() && graphemes.Advance())
      Choose(std::u16string(graphemes.GetString()));
  }
  bool HandleKeyEvent(views::Textfield*, const ui::KeyEvent& event) override {
    if (event.type() != ui::EventType::kKeyPressed || event.key_code() != ui::VKEY_RETURN ||
        matches_.empty()) return false;
    Choose(matches_.front());
    return true;
  }
  views::Textfield* field() { return field_; }
 private:
  // The grid shows the emoji whose words start with `query`, or all of them.
  void Fill(const std::u16string& query) {
    const std::string needle = base::ToLowerASCII(base::UTF16ToUTF8(query));
    matches_.clear();
    auto matches = [&](const char* words) {
      return needle.empty() || (std::string(" ") + words).find(" " + needle) != std::string::npos;
    };
    if (glyphs_) {
      for (const auto& glyph : SpaceGlyphs())
        if (matches(glyph.words)) matches_.push_back(base::UTF8ToUTF16(SpaceGlyphIcon(glyph)));
    } else {
      for (const auto& emoji : kEmoji)
        if (matches(emoji.words)) matches_.push_back(emoji.glyph);
    }
    grid_->RemoveAllChildViews();
    auto* table = grid_->SetLayoutManager(std::make_unique<views::TableLayout>());
    for (int i = 0; i < kColumns; ++i)
      table->AddColumn(views::LayoutAlignment::kCenter, views::LayoutAlignment::kCenter,
                       views::TableLayout::kFixedSize,
                       views::TableLayout::ColumnSize::kFixed, cell_size_, cell_size_);
    table->AddRows((matches_.size() + kColumns - 1) / kColumns, views::TableLayout::kFixedSize, cell_size_);
    for (const auto& icon : matches_) {
      const SpaceGlyph* glyph = SpaceGlyphOf(base::UTF16ToUTF8(icon));
      // Drawn as images, centered on their drawn shape: as text in a line box an
      // emoji's top or bottom could be cut off.
      auto* cell = grid_->AddChildView(std::make_unique<Cell>(
          base::BindRepeating(&EmojiPickerView::Choose, base::Unretained(this), icon),
          std::u16string(), cell_size_, 19));
      if (!glyph) {
        cell->SetImageModel(views::Button::STATE_NORMAL, ui::ImageModel::FromImageSkia(
            SpaceEmojiImage(base::UTF16ToUTF8(icon), 22)));
      } else if (GetColorProvider()) {
        cell->SetImageModel(views::Button::STATE_NORMAL, ui::ImageModel::FromImageSkia(
            SpaceGlyphImage(*glyph, cell_size_ == kMenuCell ? 17 : 20, SkColorSetA(Ink(*this), 0xd9))));
      }
      const auto name = glyph ? base::UTF8ToUTF16(glyph->key) : icon;
      cell->GetViewAccessibility().SetName(name);
      cell->SetTooltipText(name);
      cell->SetSelected(icon == current_);
    }
    if (auto* widget = GetWidget(); widget && widget->widget_delegate()->AsBubbleDialogDelegate())
      widget->widget_delegate()->AsBubbleDialogDelegate()->SizeToContents();
  }
  void SetGlyphs(bool glyphs) {
    if (glyphs_ == glyphs) return;
    glyphs_ = glyphs;
    field_->SetText(std::u16string());
    field_->SetPlaceholderText(l10n_util::GetStringUTF16(glyphs ? IDS_AUX_SPACE_ICON_SEARCH : IDS_AUX_EMOJI_FIELD));
    field_->GetViewAccessibility().SetName(std::u16string(field_->GetPlaceholderText()));
    all_->SetVisible(!glyphs);
    UpdateKinds();
    Fill(std::u16string());
    field_->RequestFocus();
  }
  // The chosen kind wears a quiet fill, as a selected segment does.
  void UpdateKinds() {
    for (int i = 0; i < 2; ++i)
      if (kinds_[i]) kinds_[i]->SetSelected(i == static_cast<int>(glyphs_));
  }
  void ShowSystemPanel() {
    // The emoji viewer is a separate panel; keep the picker open behind it. A
    // press back in Aux's window still closes the picker (below).
    if (auto* bubble = GetWidget()->widget_delegate()->AsBubbleDialogDelegate();
        bubble && !system_panel_pin_) {
      system_panel_pin_ = bubble->PreventCloseOnDeactivate();
      widget_observation_.Observe(GetWidget());
    }
    field_->RequestFocus();
    ui::ShowEmojiPanel();
  }
  // views::WidgetObserver:
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override {
    if (active) return;
    // Which window took the focus is known only once it has it.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&EmojiPickerView::CloseIfWindowActive,
                                  weak_factory_.GetWeakPtr()));
  }
  void OnWidgetDestroying(views::Widget* widget) override {
    widget_observation_.Reset();
  }
  // The picker lost the focus with the system panel up: to the panel it stays,
  // to Aux's own window it closes, as it does when the panel was never opened.
  void CloseIfWindowActive() {
    auto* widget = GetWidget();
    auto* window = widget ? widget->GetPrimaryWindowWidget() : nullptr;
    if (window && window != widget && window->IsActive()) widget->Close();
  }
  void Choose(std::u16string icon) {
    if (!done_) return;
    auto done = std::move(done_);
    GetWidget()->Close();
    std::move(done).Run(std::move(icon));
  }
  base::OnceCallback<void(std::u16string)> done_;
  const std::u16string current_;
  const int cell_size_;
  raw_ptr<views::Textfield> field_ = nullptr;
  raw_ptr<views::View> grid_ = nullptr;
  raw_ptr<views::View> all_ = nullptr;
  std::array<raw_ptr<Cell>, 2> kinds_ = {};
  bool glyphs_ = false;
  std::vector<std::u16string> matches_;
  // Held from the first "All…": the system panel taking the focus must not
  // close the picker.
  std::unique_ptr<views::BubbleDialogDelegate::CloseOnDeactivatePin> system_panel_pin_;
  base::ScopedObservation<views::Widget, views::WidgetObserver> widget_observation_{this};
  base::WeakPtrFactory<EmojiPickerView> weak_factory_{this};
};
BEGIN_METADATA(EmojiPickerView)
END_METADATA
}  // namespace

base::WeakPtr<views::Widget> ShowAuxEmojiPicker(
    views::View* anchor, base::OnceCallback<void(std::u16string)> done,
    std::u16string current, base::OnceClosure closed) {
  if (!anchor || !anchor->GetWidget()) return nullptr;
  const bool submenu = !!closed;
  auto contents = std::make_unique<EmojiPickerView>(std::move(done), std::move(current), submenu);
  auto* field = contents->field();
  std::unique_ptr<views::BubbleDialogDelegate> bubble;
  if (submenu)
    bubble = std::make_unique<AuxMenuBubble>(anchor, views::BubbleBorder::LEFT_TOP);
  else
    bubble = std::make_unique<views::BubbleDialogDelegate>(anchor, views::BubbleBorder::LEFT_TOP);
  bubble->SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
  bubble->SetShowCloseButton(false);
  if (submenu) {
    bubble->SetUseAnchorWindowBounds(false);
    bubble->RegisterWindowClosingCallback(std::move(closed));
    bubble->set_margins(gfx::Insets(8));
    bubble->set_fixed_width(kColumns * kMenuCell + 16);
  } else {
    bubble->set_margins(gfx::Insets(10));
    bubble->set_fixed_width(kColumns * kCell + 20);
    bubble->SetInitiallyFocusedView(field);
  }
  bubble->SetContentsView(std::move(contents));
  auto* widget = CreateAuxBubble(std::move(bubble));
  widget->Show();
  if (submenu) RevealFromAnchor(*anchor, *widget);
  return widget->GetWeakPtr();
}

bool IsAuxPlaceholderSpaceIcon(std::string_view icon) {
  return icon.empty() || icon == "◉";
}
}  // namespace aux
