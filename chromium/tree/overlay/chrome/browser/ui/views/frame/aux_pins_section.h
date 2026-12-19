// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PINS_SECTION_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PINS_SECTION_H_
#include <memory>
#include "base/memory/raw_ptr.h"
#include "chrome/browser/ui/views/frame/aux_section_view.h"
class BrowserWindowInterface;
namespace aux {
// Group pinned tiles and global pinned folders in a single section without a header.
class AuxPinsSection final : public AuxSectionView {
  METADATA_HEADER(AuxPinsSection, AuxSectionView)
 public:
  AuxPinsSection(BrowserWindowInterface&, std::unique_ptr<views::View> contents);
  ~AuxPinsSection() override;
  void ChildPreferredSizeChanged(views::View* child) override;
  // Keeps the section out of the sidebar, whatever is pinned, while something
  // stands in for the Space's content (Create a Space). The section alone
  // sets its visibility: a caller hiding it directly was undone by the next
  // tile that changed size.
  void SetSuppressed(bool suppressed);
 private:
  void UpdateVisibility();
  raw_ptr<views::View> inner_ = nullptr;
  bool suppressed_ = false;
};
}  // namespace aux
#endif
