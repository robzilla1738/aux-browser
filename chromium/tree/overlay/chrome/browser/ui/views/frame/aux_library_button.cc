// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_library_button.h"

#include "base/functional/bind.h"
#include "chrome/app/chrome_command_ids.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state_controller.h"
#include "chrome/browser/ui/views/frame/aux_library_pager.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "chrome/grit/generated_resources.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"

namespace aux {

AuxLibraryButton::AuxLibraryButton(BrowserWindowInterface& browser)
    : ProfileSearchButton(base::BindRepeating(&AuxLibraryButton::Pressed,
                                              base::Unretained(this)),
                          kAuxSidebarToggleIcon,
                          l10n_util::GetStringUTF16(IDS_AUX_LIBRARY)),
      browser_(browser) {
  SetFocusBehavior(FocusBehavior::ALWAYS);
  ShortcutTip::Install(*this, l10n_util::GetStringUTF16(IDS_AUX_LIBRARY),
                       IDC_TOGGLE_VERTICAL_TABS_COLLAPSE);
  if (auto* state = tabs::VerticalTabStripStateController::From(&browser)) {
    changed_ = state->RegisterOnAuxLibraryChanged(base::BindRepeating(
        &AuxLibraryButton::Update, base::Unretained(this)));
  }
  SetSelected(false);
}

AuxLibraryButton::~AuxLibraryButton() = default;

void AuxLibraryButton::Update() {
  // What the window remembers, not the panel, which opens a moment later.
  const auto* const state =
      tabs::VerticalTabStripStateController::From(&*browser_);
  SetSelected(state && state->GetState().aux_library_open);
}

void AuxLibraryButton::AddedToWidget() {
  ProfileSearchButton::AddedToWidget();
  Update();
}

bool AuxLibraryButton::OnMousePressed(const ui::MouseEvent& event) {
  // A press beside the window buttons is the button's, never the start of a
  // window drag.
  ProfileSearchButton::OnMousePressed(event);
  return true;
}

void AuxLibraryButton::Pressed() {
  ToggleAuxLibrary(*browser_);
}

BEGIN_METADATA(AuxLibraryButton)
END_METADATA

}  // namespace aux
