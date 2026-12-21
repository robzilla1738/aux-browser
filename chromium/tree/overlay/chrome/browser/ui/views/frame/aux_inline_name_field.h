// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_INLINE_NAME_FIELD_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_INLINE_NAME_FIELD_H_

#include <memory>
#include <optional>
#include <string>

#include "base/functional/callback.h"
#include "ui/events/event_observer.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/controls/textfield/textfield_controller.h"

namespace views { class EventMonitor; }

namespace aux {

// A sidebar row's name, edited where it shows. Return or leaving the field
// keeps the text; Escape gives nullopt, and so does the field going away
// before either. `done` runs once, after the event.
class InlineNameField final : public views::Textfield,
                              public views::TextfieldController,
                              public ui::EventObserver {
  METADATA_HEADER(InlineNameField, views::Textfield)

 public:
  explicit InlineNameField(base::OnceCallback<void(std::optional<std::u16string>)> done);
  ~InlineNameField() override;

  // views::TextfieldController:
  bool HandleKeyEvent(views::Textfield*, const ui::KeyEvent& event) override;
  // views::Textfield:
  void OnBlur() override;

 private:
  void AddedToWidget() override;
  void RemovedFromWidget() override;
  using views::Textfield::OnEvent;
  void OnEvent(const ui::Event& event) override;
  void Finish(bool keep);
  std::unique_ptr<views::EventMonitor> presses_;
  base::OnceCallback<void(std::optional<std::u16string>)> done_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_INLINE_NAME_FIELD_H_
