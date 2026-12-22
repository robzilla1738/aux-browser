// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_PREVIEW_INPUT_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_PREVIEW_INPUT_H_

#include <memory>
#include <optional>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "build/build_config.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/ui/views/frame/aux_library_swipe.h"
#include "chrome/browser/ui/views/frame/aux_profile_preview_region_owner.h"
#include "ui/events/event_handler.h"
#include "ui/views/view_tracker.h"

class Browser;
class BrowserWindowInterface;
class VerticalTabStripScrollView;
namespace ui { class LocatedEvent; }
namespace aux {
class AuxLibraryPager;
class AuxSpacePill;
class SidebarScrollMonitor;
// The sidebar region's own input, ahead of its children: a horizontal
// two-finger swipe over it moves the Library (AuxLibraryPager), and the
// mouse's back and forward buttons over it step through the Spaces in their
// footer order. Region mounting is separate: admission is its genuine
// feature/mode and collapsed/hover/retained/expansion geometry.
class ProfilePreviewInput : public ui::EventHandler {
 public:
  ProfilePreviewInput(BrowserWindowInterface& browser, views::View& region,
      VerticalTabStripScrollView& scroll, ProfilePreviewRegionOwner& preview,
      base::RepeatingCallback<bool()> layout_admitted);
  ~ProfilePreviewInput() override;
  // Actual region AddedToWidget/RemovedFromWidget call these. Only its own
  // Widget's root EventTarget is observed, at original default priority.
  bool AttachToWidget();
  void DetachFromWidget();
  void OnScrollEvent(ui::ScrollEvent* event) override;
  void OnMouseEvent(ui::MouseEvent* event) override;

  // The Show Library command: the swipe's own spring, then its search.
  bool ShowLibrary();
  // Its button in the top row: in, or back out, from wherever it is. The
  // search isn't focused, as the button only turns the sidebar over.
  bool ToggleLibrary();
  bool library_shown() const;
  // Springs the Library back over the Space, from wherever it is; nothing
  // when it isn't out.
  void HideLibrary();
  bool Select(const base::FilePath& target);
  bool idle() const;
  void SetSpaceSwitcher(AuxSpacePill* switcher);

 private:
  AuxSpacePill* Switcher();
  bool InSwitcher(const ui::LocatedEvent& event);
  void Interrupt();
  bool ValidSource() const;
  bool Admitted() const;
  bool Contains(const ui::LocatedEvent& event) const;
  std::optional<organization::DirectorySpace> Adjacent(int direction) const;
  // True when this swipe took the event.
  void OfferScroll(ui::ScrollEvent* event);
  bool HandleScroll(const ui::ScrollEvent& event);
  void Release();
  bool Commit(const base::FilePath& target);
  void OnCommitted(Browser* result);

  base::WeakPtr<BrowserWindowInterface> browser_;
  views::ViewTracker region_;
  views::ViewTracker scroll_;
  views::ViewTracker event_root_;
  views::ViewTracker switcher_;
  bool space_swipe_ = false;
  float space_step_ = 1;
  base::WeakPtr<ProfilePreviewRegionOwner> preview_;
  base::RepeatingCallback<bool()> layout_admitted_;
  // The fingers' travel since the swipe began, and their speed (points/ms).
  float dx_ = 0;
  float dy_ = 0;
  float velocity_ = 0;
  base::TimeTicks last_event_time_;
  // Who owns the trackpad stream: the swipe, or what's under the pointer.
  TrackpadStream stream_;
#if BUILDFLAG(IS_MAC)
  std::unique_ptr<SidebarScrollMonitor> scroll_monitor_;
#endif
  bool committing_ = false;
  std::unique_ptr<AuxLibraryPager> pager_;
  base::WeakPtrFactory<ProfilePreviewInput> weak_factory_{this};
};
}  // namespace aux
#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_PROFILE_PREVIEW_INPUT_H_
