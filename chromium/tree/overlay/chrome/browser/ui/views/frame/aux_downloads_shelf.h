// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOADS_SHELF_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOADS_SHELF_H_

#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_downloads_shelf_model.h"
#include "chrome/browser/ui/views/frame/aux_shortcut_tip.h"
#include "components/download/content/public/all_download_item_notifier.h"
#include "ui/gfx/animation/linear_animation.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/view.h"
#include "ui/views/view_targeter_delegate.h"
#include "ui/views/view_tracker.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"

class BrowserView;
class Profile;
namespace download {
class DownloadItem;
}  // namespace download

namespace aux {
class MouseDownMonitor;

// Quick Look's picture of a file's contents, big enough to cover a `size` DIP
// square once cropped, on the calling sequence; empty when Quick Look has only
// the file's icon.
void LoadAuxDownloadThumbnail(const base::FilePath& path, int size,
                              base::OnceCallback<void(gfx::ImageSkia)> done);

// Hover the Downloads button for recent items. Clicking it opens the shelf.
class AuxDownloadsShelf final : public views::View,
                                public views::ViewTargeterDelegate,
                                public views::WidgetObserver,
                                public views::AnimationDelegateViews,
                                public download::AllDownloadItemNotifier::Observer {
  METADATA_HEADER(AuxDownloadsShelf, views::View)

 public:
  AuxDownloadsShelf(BrowserView& browser_view, views::View& anchor);
  ~AuxDownloadsShelf() override;

  static std::unique_ptr<AuxDownloadsShelf> CreateForTesting(
      Profile* profile,
      views::View& anchor);
  void SetHistoryPendingForTesting(std::optional<bool> pending);
  views::View* card_for_testing() const { return card_; }
  bool showing_placeholder_for_testing() const { return showing_placeholder_; }
  bool height_animating_for_testing() const {
    return height_animation_.is_animating();
  }
  void SetHeightProgressForTesting(double t);
  void FinishHeightAnimationForTesting();
  void HideForTesting() { Hide(); }

  // Begins loading deferred download history on hover before Peek() opens.
  void WarmUp();
  // The latest few, from a hover.
  void Peek();
  // Every recent one and the full page's link, or back to a peek.
  void ToggleExpanded();
  // The pointer left the button or the shelf: slide away unless it comes back.
  void LeaveSoon();
  void StayOpen();
  // A new download: the latest few for a moment, longer if the pointer comes.
  void Announce();
  // Begin watching for dismissal while a new file is flying into the footer.
  void AnnounceAfter(base::TimeDelta delay);
  bool shown() const { return shown_; }
  // The window switched to another Aux profile in place: the shelf follows
  // that profile's downloads from now on. Nothing changes if it hasn't.
  void RebindProfile();

  // views::View:
  void OnMouseEntered(const ui::MouseEvent& event) override;
  void OnMouseExited(const ui::MouseEvent& event) override;
  void OnThemeChanged() override;
  void OnPaintBackground(gfx::Canvas* canvas) override;
  void AddedToWidget() override;
  void RemovedFromWidget() override;

  // views::ViewTargeterDelegate:
  bool DoesIntersectRect(const views::View* target, const gfx::Rect& rect) const override;

  // views::WidgetObserver:
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override;
  void OnWidgetDestroying(views::Widget* widget) override;

  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

  // download::AllDownloadItemNotifier::Observer:
  void OnManagerInitialized(content::DownloadManager* manager) override;
  void OnManagerGoingDown(content::DownloadManager* manager) override;
  void OnDownloadCreated(content::DownloadManager* manager,
                         download::DownloadItem* item) override;
  void OnDownloadUpdated(content::DownloadManager* manager,
                         download::DownloadItem* item) override;
  void OnDownloadRemoved(content::DownloadManager* manager,
                         download::DownloadItem* item) override;
  void OnDownloadDestroyed(content::DownloadManager* manager,
                           download::DownloadItem* item) override;

 private:
  AuxDownloadsShelf(BrowserView* browser_view,
                    Profile* test_profile,
                    views::View& anchor);
  Profile* ActiveProfile() const;
  Profile* RegularProfile() const;
  bool SyncObservedManagers();
  void EnsureHistoryInitialized();
  bool IsHistoryPending() const;
  download::DownloadItem* FindDownload(const std::string& guid) const;
  std::vector<download::DownloadItem*> CollectRecent(size_t count) const;
  void ScheduleRelist();
  void WatchForDismissal();
  void OnPress(gfx::NativeWindow window, const gfx::Point& screen);
  void Show(bool expanded);
  void Hide();
  void Rebuild();
  // Rebuilds and places the rows when the listed GUID set or placeholder state
  // differs from the rows shown, and says whether it did.
  bool Relist();
  void MaybeCelebrateAndLoadPicture(download::DownloadItem& item,
                                    views::View* row_view,
                                    bool is_first);
  // The progress timer: each row's detail line in place, and a rebuild only
  // when the listed downloads or one's state differ from the rows shown, so a
  // press or hover on a row outlives the tick.
  void Tick();
  void Place(std::optional<int> override_card_height = std::nullopt);
  int TargetCardHeight() const;
  // Asks Chrome which listed files have left the disk; OnDownloadUpdated
  // takes those off the list.
  void CheckDisk();
  // A download's picture, landed from Quick Look, on its row if listed.
  void ShowPicture(const std::string& guid, const gfx::ImageSkia& picture);
  // A row's menu at `screen`: Open, Show in Finder, Pause or Resume, Cancel,
  // Copy download link and Delete from history, as the item allows.
  void RunRowMenu(const std::string& guid, const gfx::Rect& screen);
  // Drags a finished download's file out of the shelf from `screen`, its
  // picture or Finder's icon under the pointer, keeping the shelf up and its
  // rows still until the drop or cancel.
  void DragOut(download::DownloadItem& item, const gfx::Point& screen);
  class Menu;

  base::WeakPtr<BrowserView> browser_view_;
  raw_ptr<Profile> test_profile_ = nullptr;
  std::optional<bool> history_pending_for_testing_;
  views::ViewTracker anchor_;
  // The rounded card inside the shadow margin, on its own clipped layer; the
  // rows live here.
  raw_ptr<views::View> card_ = nullptr;
  SkColor card_color_ = SK_ColorTRANSPARENT;
  bool shown_ = false;
  bool showing_placeholder_ = false;
  bool relist_pending_ = false;
  bool syncing_managers_ = false;
  bool dragging_ = false;
  bool expanded_ = false;
  // The ordered download GUIDs currently displayed while the shelf is open;
  // frozen in place until Hide() or profile rebind so finishing downloads
  // never jump under the pointer.
  std::vector<std::string> listed_;
  // The download whose just-finished check has shown, so a rebuild doesn't
  // show it again.
  std::string celebrated_;
  // Bottom-anchored card height glide when deferred history rows arrive.
  gfx::LinearAnimation height_animation_{this};
  int height_from_ = 0;
  int height_to_ = 0;
  std::unique_ptr<MouseDownMonitor> outside_press_;
  base::OneShotTimer arrival_;
  base::OneShotTimer leave_;
  // While something downloads, its progress line follows.
  base::RepeatingTimer progress_;
  // While the list shows, a file deleted or moved away (from Finder, Terminal,
  // another app) leaves it within a few seconds.
  base::RepeatingTimer disk_check_;
  // The row menu, while it shows: the shelf stays up under it.
  std::unique_ptr<Menu> menu_;
  // Suppresses sidebar footer ShortcutTips while the shelf is visible above it.
  std::optional<ShortcutTip::ScopedSuppression> footer_tip_suppression_;
  // The window's profile's downloads, and for Incognito windows the original
  // profile's downloads, so history loads, updates and removals stay live.
  std::unique_ptr<download::AllDownloadItemNotifier> downloads_;
  std::unique_ptr<download::AllDownloadItemNotifier> original_downloads_;
  // The window coming back to the front, with Aux or on its own, asks again
  // which files are still there.
  base::ScopedObservation<views::Widget, views::WidgetObserver> widget_observation_{this};
  base::WeakPtrFactory<AuxDownloadsShelf> weak_factory_{this};
};
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DOWNLOADS_SHELF_H_
