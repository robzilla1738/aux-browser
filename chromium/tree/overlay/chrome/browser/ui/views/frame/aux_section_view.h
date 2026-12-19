// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SECTION_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_SECTION_VIEW_H_

#include <memory>
#include <string>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/views/view.h"

namespace views { class Button; }
namespace ui { class MouseEvent; }
namespace aux {
class AuxSectionHeaderButton;

// The Bookmarks and Chats
// owners control expansion, rows and persistence; this base owns their views.
class AuxSectionView : public views::View {
  METADATA_HEADER(AuxSectionView, views::View)
 public:
  AuxSectionView(std::u16string title, bool disclosure,
                 base::RepeatingClosure primary, gfx::Insets section_insets,
                 base::RepeatingClosure secondary = {},
                 std::unique_ptr<views::View> accessory = {},
                 int content_top_margin = 4);
  ~AuxSectionView() override;
  using Context = base::RepeatingCallback<void(views::View*, const ui::MouseEvent&)>;
  // Preserve the real right-click anchor/event rather than querying cursor.
  void SetSectionContext(Context callback);
  views::Button* header_button() const;
  views::View* contents() const { return contents_; }
  // `animate` false applies a state (first shown, a Space switched to) rather
  // than a toggle: the chevron is there at once, as the owner's rows are.
  void SetDisclosureOpen(bool open, bool animate = true);
  void SetAlwaysShowDisclosure(bool always_show);
  // A header's actions (its accessory) show while the pointer is on the
  // header, an action has keyboard focus, or the owner holds them (`held`);
  // otherwise they fade out but keep their place and stay reachable by Tab
  // and VoiceOver.
  void SetHeaderAccessoryHeld(bool held);
  void SetTitle(std::u16string title);
  // A larger, bolder caption for lists that need their groups to stand out
  // from the rows (the Library's Pinned, Needs you, Today…).
  void SetEmphasized(bool emphasized);

 private:
  raw_ptr<AuxSectionHeaderButton> header_ = nullptr;
  raw_ptr<views::View> contents_ = nullptr;
};
}  // namespace aux
#endif
