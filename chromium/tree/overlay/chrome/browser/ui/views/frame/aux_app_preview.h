// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_H_

#include <memory>
#include <optional>
#include <string>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_multi_source_observation.h"
#include "base/scoped_observation.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/thumbnails/thumbnail_image.h"
#include "components/tabs/public/tab_interface.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/models/image_model.h"
#include "ui/base/unowned_user_data/scoped_unowned_user_data.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/view.h"
#include "ui/views/view_observer.h"
#include "ui/views/widget/widget_observer.h"
#include "url/gurl.h"

class BrowserWindowInterface;
class ExpandOnHoverLock;
class Profile;

namespace aux {

class AuxAppPreviewCard;
class MouseDownMonitor;

// Previews of pinned web apps. The pointer
// resting on a pinned tile or a pinned folder's row raises a card beside it:
// the page's picture (live while the tab is open, the last one taken while it
// sleeps), its title and site; a mail or calendar app's card has, in place
// of the picture, the unread mail or the next meetings with Join. The card
// never takes focus; the pointer can move into it, a click on it opens the
// tab, and moving away, Escape, the window going to the back or hiding, or
// its pin going puts it away. One per window.
class AuxAppPreviewController final : public views::ViewObserver,
                                      public views::WidgetObserver,
                                      public ui::AcceleratorTarget,
                                      public TabStripModelObserver {
 public:
  DECLARE_USER_DATA(AuxAppPreviewController);

  // What a hovered pin shows.
  struct Target {
    Target();
    Target(Target&&);
    Target& operator=(Target&&);
    ~Target();
    // The pin's logical id: its last picture is kept under it.
    std::string key;
    std::u16string title;
    GURL url;
    ui::ImageModel favicon;
    // The pin's tab while it is open in this window.
    tabs::TabHandle tab;
    // Opens the pin as a click on its row would.
    base::RepeatingClosure open;
  };

  // Makes the window's previews as it starts, on or off, so each pin's last
  // picture is kept from then on; while they are off they take nothing.
  // Null while the window is closing.
  static AuxAppPreviewController* Start(BrowserWindowInterface& browser);
  // The window's previews, or null while they are off (Settings ›
  // Appearance) or the window is closing. Previews being on is asked at each
  // hover, so the switch takes effect with the next one.
  static AuxAppPreviewController* For(BrowserWindowInterface& browser);
  // The window's previews when it has them, without making them.
  static AuxAppPreviewController* Get(BrowserWindowInterface& browser);

  AuxAppPreviewController(const AuxAppPreviewController&) = delete;
  AuxAppPreviewController& operator=(const AuxAppPreviewController&) = delete;

  // The pointer came to rest on `anchor`. The card waits for the hover
  // pause, or moves at once when a card is up.
  void Hover(views::View& anchor, Target target);
  // What `anchor` shows changed (its title, icon or page): the card for it,
  // up or on its way, shows `target` from now on. This is not a hover: the
  // pointer may have left, and the card still goes as it would have.
  void UpdateTarget(const views::View& anchor, Target target);
  // The pointer left `anchor`: the card goes after a moment unless the
  // pointer reaches it.
  void Unhover(views::View& anchor);
  // The same, for whichever of `container`'s rows the card is for.
  void UnhoverWithin(const views::View& container);
  // Puts the card away at once: a press, a drag, a scroll.
  void Dismiss();
  bool IsShowingFor(const views::View& anchor) const;
  // Whether the card holds the sidebar its pin is in as it is.
  bool HoldsSidebarForTesting() const { return !!sidebar_hold_; }

  // For the card.
  void CardHovered(bool hovered);
  void OpenTarget();
  void Join(const GURL& meeting);
  void ShowSettings();
  // Asks for macOS Calendar access; the card fills in once it is given.
  void ShowMeetings();
  void OpenCalendarPrivacy();

 private:
  explicit AuxAppPreviewController(BrowserWindowInterface& browser);
  ~AuxAppPreviewController() override;

  static bool Enabled(Profile& profile);

  // The pin the card is for, watched for leaving its window, and its window
  // for going to the back or hiding; null for none.
  void SetAnchor(views::View* anchor);
  void Show();
  void Refresh();
  void WatchPicture();
  void PictureChanged(gfx::ImageSkia picture);
  void Close();

  // views::ViewObserver:
  void OnViewIsDeleting(views::View* view) override;
  void OnViewRemovedFromWidget(views::View* view) override;
  void OnViewVisibilityChanged(views::View* view,
                               views::View* starting,
                               bool visible) override;
  // views::WidgetObserver (the pin's window, and its browser window when that
  // is another):
  void OnWidgetVisibilityChanged(views::Widget* widget, bool visible) override;
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override;
  void OnWidgetDestroying(views::Widget* widget) override;
  // ui::AcceleratorTarget:
  bool AcceleratorPressed(const ui::Accelerator& accelerator) override;
  bool CanHandleAccelerators() const override;
  // TabStripModelObserver:
  void OnTabStripModelChanged(TabStripModel* model,
                              const TabStripModelChange& change,
                              const TabStripSelectionChange& selection) override;

  const raw_ref<BrowserWindowInterface> browser_;
  ui::ScopedUnownedUserData<AuxAppPreviewController> user_data_;
  base::CallbackListSubscription closed_;

  raw_ptr<views::View> anchor_ = nullptr;
  Target target_;
  base::ScopedObservation<views::View, views::ViewObserver> anchor_observation_{this};
  base::ScopedMultiSourceObservation<views::Widget, views::WidgetObserver> window_observation_{
      this};
  base::OneShotTimer show_timer_;
  base::OneShotTimer hide_timer_;
  // The countdowns move on while the card is up.
  base::RepeatingTimer tick_;
  base::WeakPtr<views::Widget> widget_;
  raw_ptr<AuxAppPreviewCard> card_ = nullptr;
  bool card_hovered_ = false;
  // While the card is up, the sidebar its pin is in stays as it is: a sidebar
  // shown over the page (auto-hide) doesn't slide away under the card as the
  // pointer leaves it for the card, taking the card's anchor with it.
  std::unique_ptr<ExpandOnHoverLock> sidebar_hold_;
  std::unique_ptr<MouseDownMonitor> outside_press_;
  base::CallbackListSubscription source_changed_;
  // The live tab's picture, while the card shows it.
  scoped_refptr<ThumbnailImage> thumbnail_;
  std::unique_ptr<ThumbnailImage::Subscription> thumbnail_subscription_;
  // The picture the card shows, and whether it is the live tab's.
  gfx::ImageSkia picture_;
  bool live_picture_ = false;
  // Whether the card shows the page's picture: only for a page that isn't a
  // mail or calendar app, whose card shows what the app says instead. Null
  // until the card's first refresh decides.
  std::optional<bool> with_picture_;
  base::WeakPtrFactory<AuxAppPreviewController> weak_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_APP_PREVIEW_H_
