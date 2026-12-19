// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ELEMENT_POPOUT_FEED_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ELEMENT_POPOUT_FEED_H_

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

#include "base/functional/callback.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "chrome/browser/ui/views/frame/aux_element_popout.h"
#include "components/viz/host/client_frame_sink_video_capturer.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/web_contents_observer.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/geometry/size_f.h"
#include "url/gurl.h"

namespace content {
class DevToolsAgentHost;
class WebContents;
}  // namespace content

namespace aux {

// Where a popped-out part of a page is, as the page's own script last saw it,
// in CSS pixels; `dpr` is the page's devicePixelRatio (the screen's scale
// times the page's zoom). A part that scrolls with the page is placed from
// `document` and each frame's own scroll offset, so it holds still in its
// window while the page scrolls under it; a fixed or sticky one from `client`
// and the visual viewport.
struct PopOutGeometry {
  gfx::RectF document;
  gfx::RectF client;
  gfx::PointF viewport_offset;
  double viewport_scale = 1;
  double dpr = 1;
  bool fixed = false;

  // The part's box in the page's view, in its DIPs, for a frame scrolled to
  // `root_scroll` (physical pixels, both viewports) at `page_scale` and
  // `dsf`. A frame that doesn't say how far it is scrolled places it as the
  // script last saw it.
  gfx::RectF InView(const std::optional<gfx::PointF>& root_scroll,
                    double page_scale,
                    double dsf) const;
  // Its size at the page's zoom, unpinched, in the view's DIPs.
  gfx::SizeF Size(double dsf) const;
};

// One page's feed for the pop-outs that show parts of it
// (aux_element_popout.h). While it lives the page keeps rendering and is told
// it is seen, even in a background tab or a hidden window, as a tab being
// mirrored is. One capture of the page's view at the screen's pixels (less,
// when every pop-out is drawn smaller) gives every part its pixels from the
// same frames, each cut out where that frame drew it; and a script in a world
// of Aux's own, out of the page's sight, follows where each part is as the
// page scrolls, reflows and re-renders it (an element replaced by an equal
// one is found again by its place in the document, after a reload too).
class PopOutFeed final : public content::WebContentsObserver,
                         public content::DevToolsAgentHostClient,
                         public viz::mojom::FrameSinkVideoConsumer {
 public:
  enum class State {
    // Still looking for the part.
    kFinding,
    // On the page; its pixels come as the page paints.
    kLive,
    // Not on the page now (removed, hidden, or never found); it comes back
    // by itself if the page shows it again.
    kGone,
    // The page's process stopped; a reload brings the part back.
    kStopped,
    // The tab closed or loaded another page: the pop-out goes too. A route
    // within the page is not leaving it.
    kLeft,
  };

  class Client {
   public:
    // The part's latest pixels: in `frame`, the page's view, the part's whole
    // box is `whole` and the piece of it in view is `shown`, empty when none
    // of it is. `frame` is lent for the call: draw from it, don't keep it (its
    // memory goes back to the capturer).
    virtual void OnPopOutPicture(const SkBitmap& frame,
                                 const gfx::Rect& shown,
                                 const gfx::Rect& whole) = 0;
    // The part's size at the page's zoom, in the view's DIPs.
    virtual void OnPopOutSized(const gfx::SizeF& size) = 0;
    virtual void OnPopOutState(State state) = 0;
    // How many pixels wide the pop-out draws its part now, so the page is
    // captured no larger than the largest pop-out needs.
    virtual int PopOutDrawnWidth() const = 0;

   protected:
    virtual ~Client() = default;
  };

  // The page's feed, made the first time it is asked for.
  static PopOutFeed& For(content::WebContents& page);

  PopOutFeed(const PopOutFeed&) = delete;
  PopOutFeed& operator=(const PopOutFeed&) = delete;
  ~PopOutFeed() override;

  // Follows `target` for `client` until Remove, in place of what it followed
  // before. The client hears where the part is and sees it from the next
  // frame on.
  void Add(Client& client, const PopOutTarget& target);
  // The last client out ends the feed, on a fresh task.
  void Remove(Client& client);
  // `client`'s window changed size: the capture fits the largest pop-out,
  // and `client` draws the last frame again at its new size.
  void Resized(Client& client);
  // Where `client`'s part is in the page's view now, in its DIPs.
  std::optional<gfx::RectF> InView(const Client& client) const;

  base::WeakPtr<PopOutFeed> GetWeakPtr() { return weak_factory_.GetWeakPtr(); }

 private:
  struct Followed;
  using Reply = base::OnceCallback<void(std::optional<base::DictValue>)>;

  explicit PopOutFeed(content::WebContents& page);

  // DevTools: the page's frame, a world of Aux's own in it with the report
  // binding, and the follower script in that world. Each document gets its
  // own; replies for an earlier one are dropped.
  void Install();
  void FrameFound(int generation, std::optional<base::DictValue> result);
  void WorldMade(int generation, std::optional<base::DictValue> result);
  void BindingAdded(int generation,
                    int context,
                    std::optional<base::DictValue> result);
  void ScriptReady(int generation,
                   int context,
                   std::optional<base::DictValue> result);
  void InstallFailed(int generation);
  // Asks the script to follow `followed`: its element again by its place
  // after a reload, else the element chosen (resolved into Aux's world by its
  // DevTools node, Resolved); or its area.
  void Follow(Followed& followed);
  void Resolved(int generation, int id, std::optional<base::DictValue> result);
  void Following(int generation, int id, std::optional<base::DictValue> result);
  void Drop(int id);
  void Reported(const std::string& payload);
  void Send(std::string_view method, base::DictValue params, Reply reply);
  void Received(std::optional<base::DictValue> message);
  void SetState(int id, State state);
  void SetEveryState(State state);
  // Parts still looked for a moment from now are gone.
  void StartFinding();
  void GiveUpFinding();
  static void EndIfUnused(base::WeakPtr<PopOutFeed> feed);

  // The capture of the page's view, made for the view the page has now.
  void Capture();
  void SetResolution();
  // Hands each live client its part of the last frame; `fresh` is false
  // when it is the same frame again for parts that moved.
  void Deliver(bool fresh);
  Followed* Find(int id);
  const Followed* Find(const Client& client) const;
  float Dsf() const;

  // content::DevToolsAgentHostClient:
  void DispatchProtocolMessage(content::DevToolsAgentHost* host,
                               base::span<const uint8_t> message) override;
  void AgentHostClosed(content::DevToolsAgentHost* host) override;

  // content::WebContentsObserver:
  void PrimaryPageChanged(content::Page& page) override;
  void RenderFrameHostChanged(content::RenderFrameHost* old_host,
                              content::RenderFrameHost* new_host) override;
  void RenderViewReady() override;
  void PrimaryMainFrameRenderProcessGone(
      base::TerminationStatus status) override;
  void WebContentsDestroyed() override;

  // viz::mojom::FrameSinkVideoConsumer:
  void OnFrameCaptured(
      ::media::mojom::VideoBufferHandlePtr data,
      ::media::mojom::VideoFrameInfoPtr info,
      const gfx::Rect& content_rect,
      mojo::PendingRemote<::viz::mojom::FrameSinkVideoConsumerFrameCallbacks>
          callbacks) override;
  void OnNewCaptureVersion(
      const media::CaptureVersion& capture_version) override {}
  void OnFrameWithEmptyRegionCapture() override {}
  void OnStopped() override {}
  void OnLog(const std::string& message) override {}

  // The page stays rendered, and told it is seen, while the feed lives.
  base::ScopedClosureRunner seen_;

  scoped_refptr<content::DevToolsAgentHost> host_;
  int last_id_ = 0;
  std::map<int, Reply> replies_;
  int generation_ = 0;
  std::optional<int> context_;
  const std::string binding_;
  base::OneShotTimer finding_;

  std::unique_ptr<viz::ClientFrameSinkVideoCapturer> capturer_;
  gfx::Size max_size_;

  // The last frame, kept for parts that move before the next one.
  SkBitmap frame_;
  gfx::Rect frame_content_;
  std::optional<gfx::Rect> frame_update_;
  std::optional<int> frame_counter_;
  float frame_dsf_ = 1;
  double frame_page_scale_ = 1;
  std::optional<gfx::PointF> frame_scroll_;
  gfx::Size frame_source_;

  int last_followed_ = 0;
  std::map<const Client*, std::unique_ptr<Followed>> followed_;

  base::WeakPtrFactory<PopOutFeed> weak_factory_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_ELEMENT_POPOUT_FEED_H_
