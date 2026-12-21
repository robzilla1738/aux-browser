// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_inline_name_field.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/task/single_thread_task_runner.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/views/event_monitor.h"
#include "ui/views/widget/widget.h"

namespace aux {

InlineNameField::InlineNameField(base::OnceCallback<void(std::optional<std::u16string>)> done)
    : done_(std::move(done)) {
  set_controller(this);
}

InlineNameField::~InlineNameField() {
  // Gone without ever having had focus to lose (so no blur): the edit still
  // ends, as a cancel, or its owner would wait on it for good.
  if (done_ && base::SingleThreadTaskRunner::HasCurrentDefault()) {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(done_), std::nullopt));
  }
}

void InlineNameField::AddedToWidget() {
  views::Textfield::AddedToWidget();
  presses_ = views::EventMonitor::CreateWindowMonitor(
      this, GetWidget()->GetNativeWindow(), {ui::EventType::kMousePressed});
}

void InlineNameField::RemovedFromWidget() {
  presses_.reset();
  views::Textfield::RemovedFromWidget();
}

void InlineNameField::OnEvent(const ui::Event& event) {
  // Empty sidebar space and some rows leave focus in the field. Observe the
  // press without taking it from its destination, as we do for a normal blur.
  auto point = event.AsLocatedEvent()->root_location();
  ConvertPointFromWidget(this, &point);
  if (!GetVisibleBounds().Contains(point))
    Finish(true);
}

bool InlineNameField::HandleKeyEvent(views::Textfield*, const ui::KeyEvent& event) {
  if (event.type() != ui::EventType::kKeyPressed) return false;
  // A Return that ends an IME composition belongs to the composition.
  if (event.key_code() == ui::VKEY_RETURN && !IsIMEComposing()) { Finish(true); return true; }
  if (event.key_code() == ui::VKEY_ESCAPE) { Finish(false); return true; }
  return false;
}

void InlineNameField::OnBlur() {
  views::Textfield::OnBlur();
  Finish(true);
}

void InlineNameField::Finish(bool keep) {
  if (!done_) return;
  // The row updates after a rename, so never inside this field's own event.
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE, base::BindOnce(
      std::move(done_), keep ? std::make_optional(std::u16string(GetText())) : std::nullopt));
}

BEGIN_METADATA(InlineNameField)
END_METADATA

}  // namespace aux
