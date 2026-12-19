// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_pins_section.h"
#include <utility>
#include "base/functional/callback_helpers.h"
#include "chrome/grit/generated_resources.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/button.h"
namespace aux {
AuxPinsSection::AuxPinsSection(BrowserWindowInterface&, std::unique_ptr<views::View> content)
    : AuxSectionView(std::u16string(), false, base::DoNothing(), gfx::Insets::TLBR(0, 0, 4, 0), {}, {}, 0) {
  header_button()->SetVisible(false);
  GetViewAccessibility().SetRole(ax::mojom::Role::kGroup);
  GetViewAccessibility().SetName(l10n_util::GetStringUTF16(IDS_AUX_PINS));
  inner_ = contents()->AddChildView(std::move(content));
  UpdateVisibility();
}
AuxPinsSection::~AuxPinsSection() = default;
void AuxPinsSection::ChildPreferredSizeChanged(views::View* child) {
  AuxSectionView::ChildPreferredSizeChanged(child);
  UpdateVisibility();
}
void AuxPinsSection::SetSuppressed(bool suppressed) {
  if (suppressed_ == suppressed) return;
  suppressed_ = suppressed;
  UpdateVisibility();
}
void AuxPinsSection::UpdateVisibility() {
  // Spacing alone does not count: show once a tile or folder row is present,
  // and never while suppressed.
  bool has_content = false;
  for (const auto& child : inner_->children())
    has_content |= child->GetVisible() && child->GetPreferredSize().height() >= 16;
  SetVisible(has_content && !suppressed_);
}
BEGIN_METADATA(AuxPinsSection)
END_METADATA
}  // namespace aux
