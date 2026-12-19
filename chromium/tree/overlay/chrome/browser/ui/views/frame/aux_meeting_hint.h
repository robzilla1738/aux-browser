// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MEETING_HINT_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MEETING_HINT_H_

#include <optional>
#include <string>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_app_preview_model.h"
#include "components/prefs/pref_change_registrar.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/controls/button/button.h"
#include "url/gurl.h"

class BrowserWindowInterface;
class Profile;

namespace aux {

// The next meeting on a pinned calendar's tile or pinned folder row
// including "5m", or "Now" while it is under way, in
// the accent, from app_preview::kHintLead before it starts. A click joins it.
// Hidden for other pages, with no meeting that close, and while web app
// previews are off. It never changes its owner's size: the tile places it on
// its corner, the row beside its trailing controls.
class AuxMeetingHint final : public views::Button {
  METADATA_HEADER(AuxMeetingHint, views::Button)

 public:
  // `changed` tells the owner it showed, hid or changed its words.
  AuxMeetingHint(BrowserWindowInterface& browser, base::RepeatingClosure changed);
  AuxMeetingHint(const AuxMeetingHint&) = delete;
  AuxMeetingHint& operator=(const AuxMeetingHint&) = delete;
  ~AuxMeetingHint() override;

  // The pin's page: only a calendar's shows a hint.
  void SetPage(const GURL& url);
  // The meeting and when, for the owner's accessible name; empty when hidden.
  std::u16string Description() const;

 private:
  void Refresh();
  void Join();
  void Bind(Profile* profile);

  // views::Button:
  gfx::Size CalculatePreferredSize(const views::SizeBounds& available) const override;
  void OnPaintBackground(gfx::Canvas* canvas) override;
  void PaintButtonContents(gfx::Canvas* canvas) override;
  void StateChanged(ButtonState old_state) override;
  void OnThemeChanged() override;

  const raw_ref<BrowserWindowInterface> browser_;
  const base::RepeatingClosure changed_;
  bool calendar_ = false;
  // The profile the subscriptions follow: a window can change profile.
  raw_ptr<Profile> profile_ = nullptr;
  PrefChangeRegistrar prefs_;
  base::CallbackListSubscription source_changed_;
  // The countdown moves on while a calendar pin is shown.
  base::RepeatingTimer tick_;
  std::optional<app_preview::CalendarEvent> meeting_;
  std::u16string text_;
  // When it is, in words: "In 5 min" or "Now".
  std::u16string when_;
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MEETING_HINT_H_
