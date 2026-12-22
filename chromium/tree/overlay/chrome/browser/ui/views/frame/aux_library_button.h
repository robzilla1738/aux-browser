// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_BUTTON_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_BUTTON_H_

#include "base/callback_list.h"
#include "base/memory/raw_ref.h"
#include "chrome/browser/ui/views/frame/aux_profile_search_button.h"

class BrowserWindowInterface;

namespace aux {

// The sidebar button after the window buttons, while the tabs are across the
// top. It opens and closes the Library beside the page (AuxLibraryPanel), as ⌘S
// does, and looks pressed while the Library shows. With the tabs in the sidebar
// there is no such button: that row is the Space's name's.
class AuxLibraryButton final : public ProfileSearchButton {
  METADATA_HEADER(AuxLibraryButton, ProfileSearchButton)

 public:
  explicit AuxLibraryButton(BrowserWindowInterface& browser);
  ~AuxLibraryButton() override;

  // views::View:
  void AddedToWidget() override;
  bool OnMousePressed(const ui::MouseEvent& event) override;

 private:
  void Pressed();
  // Shows whether the Library is open now.
  void Update();

  const raw_ref<BrowserWindowInterface> browser_;
  base::CallbackListSubscription changed_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_LIBRARY_BUTTON_H_
