// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DAEMON_EVENT_BUS_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DAEMON_EVENT_BUS_H_

#include <cstdint>
#include <map>
#include <memory>

#include "base/callback_list.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "base/supports_user_data.h"
#include "chrome/browser/aux/aux_native_feed_event_router.h"
#include "chrome/browser/profiles/profile_observer.h"

class Profile;

namespace aux {

// One authenticated loopback WebSocket subscriber per (Profile, accountId) to
// the daemon's `/ws/event-bus`, shared by every native feed surface in that
// profile (`AuxChatsTransport`, `AuxNativeTaskFeed`, `AgentSessionTabsSource`).
// Opens a socket only while at least one consumer is subscribed for an account
// and closes it immediately when the last consumer unsubscribes.
class AuxDaemonEventBus final : public base::SupportsUserData::Data,
                                public ProfileObserver {
 public:
  struct Update {
    enum class Kind {
      kConnected,
      kDisconnected,
      kEvents,
    };

    Kind kind = Kind::kEvents;
    // Populated when `kind == Kind::kEvents` (bitmask of `FeedChannel`).
    uint32_t channels = kFeedChannelNone;
  };

  using Callback = base::RepeatingCallback<void(Update)>;

  static AuxDaemonEventBus& For(Profile& profile);

  explicit AuxDaemonEventBus(Profile& profile);
  AuxDaemonEventBus(const AuxDaemonEventBus&) = delete;
  AuxDaemonEventBus& operator=(const AuxDaemonEventBus&) = delete;
  ~AuxDaemonEventBus() override;

  // Subscribes to daemon event-bus updates for `account_id`. Does not fire
  // inline; callers may inspect `IsConnected(account_id)` after subscribing.
  // Returns an empty subscription for off-the-record profiles or negative IDs.
  base::CallbackListSubscription Subscribe(int account_id, Callback callback);

  // True only after the daemon's `/ws/event-bus` handshake completed and
  // delivered `{"op":"ready"}` for `account_id`.
  bool IsConnected(int account_id) const;

 private:
  class AccountStream;

  // ProfileObserver:
  void OnProfileWillBeDestroyed(Profile* profile) override;

  void OnSubscriberRemoved(int account_id);
  void PruneEmptyStream(int account_id);

  raw_ptr<Profile> profile_;
  base::ScopedObservation<Profile, ProfileObserver> profile_observation_{this};
  std::map<int, std::unique_ptr<AccountStream>> streams_;
  base::WeakPtrFactory<AuxDaemonEventBus> weak_{this};
};

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DAEMON_EVENT_BUS_H_
