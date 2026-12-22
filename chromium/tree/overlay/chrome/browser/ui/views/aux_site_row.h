// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_AUX_SITE_ROW_H_
#define CHROME_BROWSER_UI_VIEWS_AUX_SITE_ROW_H_

#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/time/time.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/vector_icon_types.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/view.h"

namespace gfx {
class Canvas;
}
namespace views {
class ImageView;
class Label;
class MenuRunner;
class ToggleButton;
}  // namespace views

namespace aux {

// The site panel's settings are one grouped surface of rows, all this tall:
// an icon, a name on one line and what it is set to on the right. The whole
// row is the button.
inline constexpr int kSiteRowHeight = 28;
// From the group's edge to its rows, all round.
inline constexpr int kSiteGroupInset = 3;
// From a row's edge to its icon, which stands under the first tile's icon.
inline constexpr int kSiteRowInset = 6;
inline constexpr int kSiteRowIcon = 16;
inline constexpr int kSiteRowGap = 8;
// Between a row's trailing glyph, or a value without one, and its edge.
inline constexpr int kSiteRowTrailing = 7;
// How long a part of the panel takes to open or close.
inline constexpr base::TimeDelta kSiteReveal = base::Milliseconds(160);

// A row's corner, concentric with its group's.
int SiteRowRadius();
// A row under the pointer or pressed. At rest its group's surface shows.
void PaintSiteRow(const views::Button& row, gfx::Canvas* canvas);

// The surface the rows share, in the weight of the tiles above it.
class SiteRowGroup final : public views::View {
  METADATA_HEADER(SiteRowGroup, views::View)

 public:
  SiteRowGroup();
  ~SiteRowGroup() override;

 private:
  void OnPaintBackground(gfx::Canvas* canvas) override;
};

class SiteRow : public views::Button {
  METADATA_HEADER(SiteRow, views::Button)

 public:
  // What follows the value: a menu's or a disclosure's chevron, or the ⋯ of a
  // row that opens something fuller.
  enum class Trailing { kNone, kMenu, kDisclosure, kMore };

  // `icon` is null for a row that gets a picture from SetImage.
  SiteRow(PressedCallback pressed,
          const gfx::VectorIcon* icon,
          const std::u16string& title,
          Trailing trailing = Trailing::kNone);
  ~SiteRow() override;

  void SetIcon(const gfx::VectorIcon& icon);
  void SetImage(const ui::ImageModel& image);
  void SetTitle(const std::u16string& title);
  // Shown on the right in the quieter ink, and read after the name.
  void SetValue(const std::u16string& value);
  // The row's full words, where its title is the short form: its accessible
  // name and its tip.
  void SetFullName(const std::u16string& name);
  // For a disclosure.
  void SetExpanded(bool expanded);
  // Quieter, for a feature that is off.
  void SetDimmed(bool dimmed);

  // Runs `model` from the value's end of the row.
  void RunMenu(ui::MenuModel* model, const ui::Event& event);

  std::u16string title() const;
  std::u16string value() const;

 protected:
  void OnThemeChanged() override;

 private:
  void UpdateName();
  void UpdateColors();
  void StateChanged(ButtonState old_state) override;
  void OnPaintBackground(gfx::Canvas* canvas) override;

  raw_ptr<const gfx::VectorIcon> glyph_;
  const Trailing trailing_;
  raw_ptr<views::ImageView> icon_ = nullptr;
  raw_ptr<views::Label> title_ = nullptr;
  raw_ptr<views::Label> value_ = nullptr;
  raw_ptr<views::ImageView> trailing_icon_ = nullptr;
  std::u16string name_;
  bool expanded_ = false;
  bool dimmed_ = false;
  std::unique_ptr<views::MenuRunner> runner_;
};

// A row with a few choices: its value is the current one, and a press lists
// them with that one checked.
class SiteChoiceRow final : public SiteRow, public ui::SimpleMenuModel::Delegate {
  METADATA_HEADER(SiteChoiceRow, SiteRow)

 public:
  using ChosenCallback = base::RepeatingCallback<void(size_t)>;

  SiteChoiceRow(const gfx::VectorIcon& icon,
                const std::u16string& title,
                std::vector<std::u16string> choices,
                size_t current,
                ChosenCallback chosen);
  ~SiteChoiceRow() override;

  // As picking it in the menu does.
  void Choose(size_t choice);
  size_t current() const { return current_; }

 private:
  void ShowMenu(const ui::Event& event);
  // ui::SimpleMenuModel::Delegate:
  bool IsCommandIdChecked(int command) const override;
  void ExecuteCommand(int command, int event_flags) override;

  const std::vector<std::u16string> choices_;
  size_t current_;
  const ChosenCallback chosen_;
  ui::SimpleMenuModel model_{this};
};

// A row with a switch, which a press anywhere on the row turns.
class SiteSwitchRow final : public SiteRow {
  METADATA_HEADER(SiteSwitchRow, SiteRow)

 public:
  using SwitchedCallback = base::RepeatingCallback<void(bool)>;

  SiteSwitchRow(const gfx::VectorIcon& icon,
                const std::u16string& title,
                bool on,
                SwitchedCallback switched);
  ~SiteSwitchRow() override;

  bool GetIsOn() const;

 private:
  void Turn();
  void UpdateChecked();

  const SwitchedCallback switched_;
  raw_ptr<views::ToggleButton> switch_ = nullptr;
};

// Holds a part of the panel that comes and goes: it opens, closes and follows
// its content's height smoothly, at once with less motion or before the panel
// shows. `resized` runs at every step, for the panel to fit its content.
class SiteReveal final : public views::View, public gfx::AnimationDelegate {
  METADATA_HEADER(SiteReveal, views::View)

 public:
  SiteReveal(std::unique_ptr<views::View> content,
             bool shown,
             base::RepeatingClosure resized);
  ~SiteReveal() override;

  void SetShown(bool shown);
  // The content may have changed height.
  void Refresh();
  views::View* content() { return content_; }

 private:
  int TargetHeight(int width) const;
  void Step();
  void Finish();
  // views::View:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;
  void Layout(PassKey) override;
  void ChildPreferredSizeChanged(views::View* child) override;
  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

  raw_ptr<views::View> content_ = nullptr;
  bool shown_;
  base::RepeatingClosure resized_;
  // The heights it moves between while the animation runs.
  int from_ = 0;
  int target_ = 0;
  gfx::LinearAnimation animation_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_AUX_SITE_ROW_H_
