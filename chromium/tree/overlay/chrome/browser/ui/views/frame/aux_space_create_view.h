// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_CREATE_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SPACE_CREATE_VIEW_H_
#include <memory>
#include <optional>
#include <string>
#include <vector>
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/values.h"
#include "extensions/common/extension_id.h"
#include "third_party/skia/include/core/SkColor.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/textfield/textfield_controller.h"
#include "base/files/file_path.h"
#include "ui/views/view.h"
#include "ui/views/view_observer.h"
#include "url/gurl.h"
class BrowserWindowInterface;
class Profile;
namespace ui { class SimpleComboboxModel; }
namespace views { class BoxLayout; class Checkbox; class Combobox; class Label; class LabelButton; class ScrollView; class Textfield; class Throbber; }
namespace aux {
class RadioDot;
class SpaceIconButton;
class SpaceSwatch;
class SwatchRow;

// Height-responsive vertical spacing rhythm for AuxSpaceCreateView.
// Scales smoothly across tight compact viewports (e.g. 1024x768 macOS work
// area with Dock = ~670pt window / ~593pt panel, or horizontal SpaceCreatePane),
// standard compact viewports (~560pt), and tall sidebars (e.g. 977pt) so
// sections breathe naturally on tall windows while keeping both Sign-ins cards
// and Create/Cancel completely visible without clipping on compact ones.
struct SpaceCreateLayoutMetrics {
  int form_top_inset = 8;
  int form_bottom_inset = 8;
  int icon_bottom_gap = 6;
  int title_bottom_gap = 2;
  int description_bottom_gap = 8;
  int section_top_gap = 8;
  int label_bottom_gap = 4;
  int swatch_row_gap = 4;
  int sign_in_card_gap = 6;
  int card_pad_v = 7;
  int footer_top_gap = 10;
  int footer_button_gap = 6;
  int outer_bottom_inset = 8;

  bool operator==(const SpaceCreateLayoutMetrics&) const = default;
};

SpaceCreateLayoutMetrics SpaceCreateLayoutMetricsForHeight(int viewport_height);

// One selectable card in the Sign-ins & cookies radiogroup.
class SpaceSignInCard final : public views::Button {
  METADATA_HEADER(SpaceSignInCard, views::Button)
 public:
  SpaceSignInCard(PressedCallback callback,
                  base::RepeatingClosure on_navigate,
                  std::u16string title,
                  std::u16string description,
                  int pos_in_set);
  ~SpaceSignInCard() override;

  void SetSelected(bool selected);
  void SetVerticalPadding(int pad_v);
  gfx::Size CalculatePreferredSize(const views::SizeBounds& available_size) const override;
  void Layout(PassKey) override;
  bool OnKeyPressed(const ui::KeyEvent& event) override;

  const views::Label* title_label_for_testing() const { return title_label_; }
  const views::Label* desc_label_for_testing() const { return desc_label_; }

 protected:
  void StateChanged(ButtonState old_state) override;
  void OnThemeChanged() override;
  void PaintButtonContents(gfx::Canvas* canvas) override;

 private:
  void UpdateColors();

  base::RepeatingClosure on_navigate_;
  raw_ptr<RadioDot> dot_ = nullptr;
  raw_ptr<views::Label> title_label_ = nullptr;
  raw_ptr<views::Label> desc_label_ = nullptr;
  int pad_v_ = 7;
  bool selected_ = false;
};
// Preview the chosen icon and color while the person names a new Space in the sidebar.
class AuxSpaceCreateView final : public views::View,
                                 public views::TextfieldController,
                                 public views::ViewObserver {
  METADATA_HEADER(AuxSpaceCreateView, views::View)
 public:
  // `done` runs once, posted after create or cancel; its owner removes this.
  AuxSpaceCreateView(BrowserWindowInterface&, base::OnceClosure done);
  ~AuxSpaceCreateView() override;
  void FocusName();
  void Layout(PassKey) override;
  bool AcceleratorPressed(const ui::Accelerator&) override;
  void OnThemeChanged() override;
  void ContentsChanged(views::Textfield*, const std::u16string&) override;
  bool HandleKeyEvent(views::Textfield*, const ui::KeyEvent&) override;
  void OnViewFocused(views::View*) override;
  void OnViewBlurred(views::View*) override;
  // Makes the Space in another data group's profile, switching the window
  // there first. `fresh` is a group just made, whose first Space becomes it.
  // `contents` fills the Space (they get its id); `extensions` are installed
  // directly into the target profile once it's shown.
  static void CreateSpaceInGroup(base::WeakPtr<BrowserWindowInterface>, base::FilePath group,
                                 organization::Command, std::optional<base::DictValue> tokens,
                                 bool fresh, std::vector<organization::Command> contents = {},
                                 base::ListValue extensions = {});

 private:
  void ApplyLayoutMetrics(const SpaceCreateLayoutMetrics& metrics, bool force = false);
  void UpdateFieldFill();
  std::u16string Name() const;
  void UpdateCreateEnabled();
  void ChooseIcon();
  void SetIcon(std::u16string icon);
  // A ready-made color; no colors follows the profile theme.
  // `preset` empty: the profile's own theme.
  void ChooseSolid(size_t swatch, std::optional<size_t> preset);
  // nullopt follows the profile theme.
  void ChooseColor(size_t swatch, std::optional<base::DictValue> tokens);
  void ChooseCustomColor();
  void CustomColorChosen(std::optional<base::DictValue> tokens);
  void Preview();
  void EndPreview();
  void Create();
  void SelectSignInMode(bool separate, bool move_focus);
  void DataChosen();
  // Light, dark or following the system, for this Space alone.
  void ModeChosen();
  // `tokens` with the mode the sheet shows. Light or Dark on the profile's own
  // colors makes those colors the Space's own; Auto on them needs no theme.
  std::optional<base::DictValue> WithMode(std::optional<base::DictValue> tokens) const;
  void Created(std::string id, organization::CommitResult result);
  void ShowError(const std::u16string& message);
  void Finish();
  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  // The Space this window shows, which previews the color being chosen.
  std::string preview_space_;
  base::OnceClosure done_;
  raw_ptr<views::BoxLayout> outer_layout_ = nullptr;
  raw_ptr<views::ScrollView> scroll_ = nullptr;
  raw_ptr<views::View> form_ = nullptr;
  raw_ptr<views::BoxLayout> form_layout_ = nullptr;
  raw_ptr<views::View> icon_row_ = nullptr;
  raw_ptr<SpaceIconButton> icon_button_ = nullptr;
  raw_ptr<views::Label> title_ = nullptr;
  raw_ptr<views::Label> description_ = nullptr;
  raw_ptr<views::View> field_ = nullptr;
  raw_ptr<views::Textfield> name_ = nullptr;
  raw_ptr<views::Label> color_label_ = nullptr;
  raw_ptr<SwatchRow> swatch_row_ = nullptr;
  raw_ptr<views::Label> mode_label_ = nullptr;
  raw_ptr<views::Label> sign_ins_label_ = nullptr;
  raw_ptr<views::View> sign_ins_group_ = nullptr;
  raw_ptr<views::BoxLayout> sign_ins_layout_ = nullptr;
  raw_ptr<SpaceSignInCard> separate_card_ = nullptr;
  raw_ptr<SpaceSignInCard> share_card_ = nullptr;
  std::vector<raw_ptr<SpaceSwatch>> swatches_;
  raw_ptr<views::Label> error_ = nullptr;
  std::unique_ptr<ui::SimpleComboboxModel> mode_model_;
  raw_ptr<views::Combobox> mode_ = nullptr;
  // The window's Web Store extensions, which an isolated Space can install.
  std::vector<std::pair<extensions::ExtensionId, GURL>> installable_extensions_;
  std::vector<raw_ptr<views::Checkbox>> extension_boxes_;
  raw_ptr<views::Label> extensions_label_ = nullptr;
  raw_ptr<views::ScrollView> extensions_ = nullptr;
  raw_ptr<views::Throbber> saving_ = nullptr;
  raw_ptr<views::LabelButton> create_ = nullptr;
  raw_ptr<views::LabelButton> cancel_ = nullptr;
  SpaceCreateLayoutMetrics layout_metrics_;
  base::ScopedObservation<views::View, views::ViewObserver> name_focus_{this};
  std::u16string icon_;
  // The colors the swatches chose; nullopt follows the profile theme.
  std::optional<base::DictValue> color_;
  std::optional<base::DictValue> draft_;
  // Always default to Separate sign-ins so new Spaces stay isolated unless chosen.
  bool separate_sign_ins_ = true;
  bool previewing_ = false;
  bool pending_ = false;
  base::WeakPtrFactory<AuxSpaceCreateView> weak_{this};
};
}  // namespace aux
#endif
