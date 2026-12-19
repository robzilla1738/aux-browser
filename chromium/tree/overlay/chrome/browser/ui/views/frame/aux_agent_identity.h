// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_IDENTITY_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_IDENTITY_H_

#include <memory>
#include <optional>
#include <string>

#include "base/callback_list.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/views/frame/aux_chats_model.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_id.h"
#include "ui/gfx/image/image_skia.h"

class BrowserWindowInterface;
class Profile;
class SkBitmap;
namespace content { class WebContents; }
namespace gfx { class Canvas; class Point; }
namespace views { class View; }

namespace aux {
class AuxChatsTransport;

// One window's view of the account's Agent: name, home-thread state and the
// decoded avatar. The window's Chats transport feeds it from the poll it
// already makes; while no feed arrives (no sidebar body, as with horizontal
// tabs) it runs a transport of its own, so the toolbar always shows the Agent.
class AuxAgentIdentity {
 public:
  explicit AuxAgentIdentity(BrowserWindowInterface& browser);
  ~AuxAgentIdentity();
  AuxAgentIdentity(const AuxAgentIdentity&) = delete;
  AuxAgentIdentity& operator=(const AuxAgentIdentity&) = delete;

  static AuxAgentIdentity* FromBrowser(BrowserWindowInterface* browser);
  // The identity of the window toolbar that hosts `view`.
  static AuxAgentIdentity* FromView(const views::View* view);

  const AgentIdentity& identity() const { return identity_; }
  // Empty until a custom avatar is decoded; the Aux mark stands in.
  const gfx::ImageSkia& avatar() const { return avatar_; }

  // Safe to outlive this object: the toolbar's child views subscribe, and
  // they are destroyed after the toolbar's members.
  base::CallbackListSubscription RegisterChanged(base::RepeatingClosure changed) {
    return changed_.Add(std::move(changed));
  }

  // A Chats poll answered, with nothing new since the revision it asked about
  // or with the whole feed: either way the feed is alive.
  void Answered(AuxChatsTransport& source, int account);
  // A Chats poll for `account` reported `next`.
  void Update(AuxChatsTransport& source, int account, AgentIdentity next);
  // A Chats transport's event-bus connection or running state changed.
  void OnTransportStateChanged(AuxChatsTransport& source);
  // Whether the agent's service answers; polls that keep failing say it doesn't.
  bool reachable() const { return reachable_; }
  // Whether a chat running now holds `page`: the agent is at work in it.
  bool WorkingIn(content::WebContents& page) const;
  void SetReachable(bool reachable);
  // Whether the agent's service is still coming up, or failed to, this run.
  bool starting() const;
  bool failed() const;
  // Starts a failed service again; browsing never depended on it.
  void TryAgain();
  // Interrupts everything the agent is working on, through the latest feed.
  void Stop();

 private:
  // `source` answered: it is alive, and a window's feed retires our own.
  void Heard(AuxChatsTransport& source);
  void SyncFeedCheckTimer();
  void CheckFeed();
  void Reset();
  void FetchAvatar(AuxChatsTransport& source);
  void AvatarLoaded(uint64_t generation, std::optional<std::string> png);
  void AvatarDecoded(uint64_t generation, const SkBitmap& bitmap);
  void Notify();

  base::WeakPtr<BrowserWindowInterface> browser_;
  base::WeakPtr<Profile> profile_;
  std::optional<int> account_;
  AgentIdentity identity_;
  gfx::ImageSkia avatar_;
  // Bumped whenever the wanted avatar changes; stale fetches and decodes drop.
  uint64_t avatar_generation_ = 0;
  bool avatar_wanted_ = false;
  // Tries at the wanted avatar so far; each failure waits twice as long.
  int avatar_attempts_ = 0;
  base::TimeTicks next_avatar_attempt_;
  // Whether a feed answered since the last check: the window's, or our own.
  bool fed_ = false;
  bool own_fed_ = false;
  bool reachable_ = true;
  bool destroying_ = false;
  base::WeakPtr<AuxChatsTransport> source_;
  std::unique_ptr<AuxChatsTransport> own_feed_;
  base::RepeatingTimer feed_check_;
  base::CallbackListSubscription active_tab_changed_;
  base::CallbackListSubscription daemon_state_;
  base::RepeatingClosureList changed_;
  base::WeakPtrFactory<AuxAgentIdentity> weak_{this};
};

// The Agent's default face: the Aux mark in the theme's text color, filling a
// `size` square at `origin`.
void PaintAgentMark(gfx::Canvas* canvas, const gfx::Point& origin, int size, SkColor color);
// The Agent's picture as a circle of `size`, or the Aux mark while there is none.
ui::ImageModel AgentIcon(const AuxAgentIdentity* identity, int size);
// Opens the Agent's side panel in `browser`, as its toolbar action does.
void OpenAgent(BrowserWindowInterface* browser);
// "Ask <name>".
std::u16string AskAgentText(const AuxAgentIdentity* identity);
// What a screen reader hears when the Agent moves from `previous` into its
// current state; empty when nothing changed worth saying.
std::u16string AgentStatusAnnouncement(ChatStatus previous, const AgentIdentity& identity);
}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_AGENT_IDENTITY_H_
