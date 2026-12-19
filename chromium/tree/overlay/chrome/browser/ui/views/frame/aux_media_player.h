// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MEDIA_PLAYER_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MEDIA_PLAYER_H_

#include <string>
#include <vector>

#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "content/public/browser/web_contents_observer.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "services/media_session/public/mojom/audio_focus.mojom.h"
#include "services/media_session/public/mojom/media_session.mojom.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/views/animation/animation_delegate_views.h"
#include "ui/views/view.h"

class BrowserWindowInterface;

namespace views {
class Button;
class ImageButton;
class Label;
}  // namespace views

namespace aux {

// Controls for a background tab at the foot of the sidebar show the
// site, previous, play or pause, next and mute, and on hover the title with
// picture-in-picture and close. It follows the latest tab of this window to
// take audio focus, and shows only while that tab isn't the one in front.
//
// Leaving a tab whose video plays with sound floats it in Chromium's automatic
// picture-in-picture (browser-initiated, on in Aux), which enters before the
// tab hides; coming back puts it back.
class AuxMediaPlayer final : public views::View,
                             public views::AnimationDelegateViews,
                             public TabStripModelObserver,
                             public content::WebContentsObserver,
                             public media_session::mojom::AudioFocusObserver,
                             public media_session::mojom::MediaSessionObserver {
  METADATA_HEADER(AuxMediaPlayer, views::View)

 public:
  explicit AuxMediaPlayer(BrowserWindowInterface& browser);
  ~AuxMediaPlayer() override;

  // The collapsed sidebar has no room for it.
  void SetNarrow(bool narrow);

  // views::View:
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override;
  void Layout(PassKey) override;
  void OnMouseEntered(const ui::MouseEvent& event) override;
  void OnMouseExited(const ui::MouseEvent& event) override;
  void OnThemeChanged() override;
  void OnPaintBackground(gfx::Canvas* canvas) override;

  // views::AnimationDelegateViews:
  void AnimationProgressed(const gfx::Animation* animation) override;
  void AnimationEnded(const gfx::Animation* animation) override;

  // TabStripModelObserver:
  void OnTabStripModelChanged(TabStripModel* model, const TabStripModelChange& change,
                              const TabStripSelectionChange& selection) override;

  void OnTabChangedAt(tabs::TabInterface* tab, TabChangeType type) override;

  // content::WebContentsObserver:
  void DidUpdateAudioMutingState(bool muted) override;
  void TitleWasSet(content::NavigationEntry*) override;
  void WebContentsDestroyed() override;

  // media_session::mojom::AudioFocusObserver:
  void OnFocusGained(media_session::mojom::AudioFocusRequestStatePtr state) override;
  void OnFocusLost(media_session::mojom::AudioFocusRequestStatePtr state) override {}
  void OnRequestIdReleased(const base::UnguessableToken&) override {}

  // media_session::mojom::MediaSessionObserver:
  void MediaSessionInfoChanged(media_session::mojom::MediaSessionInfoPtr info) override;
  void MediaSessionMetadataChanged(
      const std::optional<media_session::MediaMetadata>& metadata) override;
  void MediaSessionActionsChanged(
      const std::vector<media_session::mojom::MediaSessionAction>& actions) override;
  void MediaSessionImagesChanged(
      const base::flat_map<media_session::mojom::MediaSessionImageType,
                           std::vector<media_session::MediaImage>>&) override {}
  void MediaSessionPositionChanged(
      const std::optional<media_session::MediaPosition>&) override {}

 private:
  void FocusRequests(std::vector<media_session::mojom::AudioFocusRequestStatePtr> requests);
  // Follows this window's tab with `contents`' session, if it has one.
  void Follow(content::WebContents* contents);
  void Forget();
  bool Has(media_session::mojom::MediaSessionAction action) const;
  void Refresh();
  void UpdateColors();

  void GoToTab();
  void Previous();
  void PlayPause();
  void Next();
  void ToggleMute();
  void TogglePictureInPicture();
  void Close();

  const base::WeakPtr<BrowserWindowInterface> browser_;
  mojo::Remote<media_session::mojom::AudioFocusManager> focus_;
  mojo::Receiver<media_session::mojom::AudioFocusObserver> focus_receiver_{this};
  mojo::Receiver<media_session::mojom::MediaSessionObserver> session_receiver_{this};
  std::vector<media_session::mojom::MediaSessionAction> actions_;
  std::u16string title_;
  bool active_ = false;
  bool playing_ = false;
  bool narrow_ = false;
  // Closed by the person until its media plays again.
  bool dismissed_ = false;
  // The page whose session just ended, passed over when the next one to
  // follow is looked for (its request may still be listed for a moment).
  base::WeakPtr<content::WebContents> ended_;
  gfx::SlideAnimation expand_{this};

  raw_ptr<views::View> title_row_ = nullptr;
  raw_ptr<views::Label> title_label_ = nullptr;
  raw_ptr<views::ImageButton> pip_ = nullptr;
  raw_ptr<views::ImageButton> close_ = nullptr;
  raw_ptr<views::View> controls_ = nullptr;
  raw_ptr<views::ImageButton> site_ = nullptr;
  raw_ptr<views::ImageButton> previous_ = nullptr;
  raw_ptr<views::ImageButton> play_ = nullptr;
  raw_ptr<views::ImageButton> next_ = nullptr;
  raw_ptr<views::ImageButton> mute_ = nullptr;
  base::WeakPtrFactory<AuxMediaPlayer> weak_factory_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_MEDIA_PLAYER_H_
