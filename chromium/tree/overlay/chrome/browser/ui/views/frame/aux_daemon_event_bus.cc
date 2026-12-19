// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_daemon_event_bus.h"

#include <cstdint>
#include <limits>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/timer/timer.h"
#include "chrome/browser/aux/browser_platform.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/storage_partition.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "mojo/public/cpp/system/data_pipe.h"
#include "mojo/public/cpp/system/simple_watcher.h"
#include "net/base/isolation_info.h"
#include "net/storage_access_api/status.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/constants.h"
#include "services/network/public/cpp/originating_process_id.h"
#include "services/network/public/mojom/client_security_state.mojom.h"
#include "services/network/public/mojom/ip_address_space.mojom.h"
#include "services/network/public/mojom/network_context.mojom.h"
#include "services/network/public/mojom/websocket.mojom.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace aux {
namespace {

const char kDaemonEventBusUserDataKey[] = "aux.daemon.event_bus";

constexpr auto kTrafficAnnotation =
    net::DefineNetworkTrafficAnnotation("aux_native_daemon_event_bus", R"(
  semantics {
    sender: "Aux native daemon event bus"
    description: "Maintains one authenticated loopback WebSocket subscription per profile and account to receive live chat, library, and agent-tab change events from the local Aux daemon without periodic HTTP polling."
    trigger: "Native sidebar, task feed, or agent-tabs surfaces are active."
    data: "Local daemon session authorization token and bound account ID."
    destination: LOCAL
  }
  policy {
    cookies_allowed: NO
    setting: "Follows the active browser profile and bound daemon account."
    policy_exception_justification: "Authenticated loopback daemon only."
  })");

}  // namespace

class AuxDaemonEventBus::AccountStream final
    : public network::mojom::WebSocketHandshakeClient,
      public network::mojom::WebSocketClient {
 public:
  AccountStream(Profile& profile,
                int account_id,
                base::RepeatingClosure on_empty)
      : profile_(&profile),
        account_id_(account_id),
        readable_watcher_(FROM_HERE, mojo::SimpleWatcher::ArmingPolicy::MANUAL) {
    subscribers_.set_removal_callback(std::move(on_empty));
    auto& platform = BrowserPlatform::Get();
    daemon_state_sub_ = platform.ObserveDaemonState(base::BindRepeating(
        &AccountStream::OnDaemonStateChanged, base::Unretained(this)));
    daemon_auth_sub_ = platform.ObserveDaemonAuthorization(base::BindRepeating(
        &AccountStream::OnDaemonStateChanged, base::Unretained(this)));
    Connect();
  }

  ~AccountStream() override {
    if (websocket_.is_bound() &&
        (state_ == State::kOpen || state_ == State::kReady)) {
      websocket_->StartClosingHandshake(/*code=*/1000, "");
    }
    ClosePipe(/*notify_disconnected=*/false);
  }

  base::CallbackListSubscription AddSubscriber(Callback callback) {
    return subscribers_.Add(std::move(callback));
  }

  bool empty() const { return subscribers_.empty(); }
  bool IsReady() const { return state_ == State::kReady; }

 private:
  enum class State {
    kDisconnected,
    kAuthorizing,
    kConnecting,
    kOpen,
    kReady,
  };

  void OnDaemonStateChanged() {
    auto& platform = BrowserPlatform::Get();
    const auto daemon_state = platform.daemon_state();
    if (daemon_state == DaemonSupervisor::State::kStopped ||
        daemon_state == DaemonSupervisor::State::kFailed) {
      reconnect_timer_.Stop();
      ClosePipe(/*notify_disconnected=*/true);
      return;
    }
    if (state_ == State::kDisconnected &&
        (daemon_state == DaemonSupervisor::State::kReady ||
         !platform.authorization().empty())) {
      reconnect_attempts_ = 0;
      reconnect_timer_.Stop();
      Connect();
    }
  }

  void Connect() {
    if (state_ != State::kDisconnected || !profile_) {
      return;
    }
    state_ = State::kAuthorizing;
    BrowserPlatform::Get().RequestDaemonAuthorization(
        std::exchange(force_next_auth_, false),
        base::BindOnce(&AccountStream::OnAuthorized, weak_.GetWeakPtr()));
  }

  void OnAuthorized(std::optional<std::string> authorization) {
    if (state_ != State::kAuthorizing) {
      return;
    }
    if (!profile_ || !authorization || authorization->empty()) {
      state_ = State::kDisconnected;
      ScheduleReconnect();
      return;
    }
    auto* partition = profile_->GetDefaultStoragePartition();
    auto* network_context = partition ? partition->GetNetworkContext() : nullptr;
    if (!network_context) {
      state_ = State::kDisconnected;
      ScheduleReconnect();
      return;
    }

    const std::string port = base::NumberToString(kDaemonPort);
    const GURL ws_url(
        BuildDaemonEventBusUrl("ws://127.0.0.1:" + port, account_id_));
    const url::Origin origin =
        url::Origin::Create(GURL("http://127.0.0.1:" + port));
    if (!ws_url.is_valid()) {
      state_ = State::kDisconnected;
      ScheduleReconnect();
      return;
    }

    state_ = State::kConnecting;
    auto handshake_remote = handshake_receiver_.BindNewPipeAndPassRemote();
    handshake_receiver_.set_disconnect_handler(base::BindOnce(
        &AccountStream::OnMojoDisconnect, base::Unretained(this)));

    std::vector<network::mojom::HttpHeaderPtr> headers;
    headers.push_back(
        network::mojom::HttpHeader::New("Authorization", *authorization));

    network_context->CreateWebSocket(
        ws_url, /*requested_protocols=*/{}, net::StorageAccessApiStatus::kNone,
        net::IsolationInfo::CreateForInternalRequest(origin),
        std::move(headers), network::OriginatingProcessId::browser(), origin,
        network::mojom::ClientSecurityState::New(),
        network::mojom::kWebSocketOptionBlockAllCookies,
        net::MutableNetworkTrafficAnnotationTag(kTrafficAnnotation),
        std::move(handshake_remote),
        /*url_loader_network_observer=*/mojo::NullRemote(),
        /*auth_handler=*/mojo::NullRemote(),
        /*header_client=*/mojo::NullRemote(),
        /*throttling_profile_id=*/std::nullopt,
        network::GetNoOpNetworkRestrictionsId(),
        network::mojom::IPAddressSpace::kUnknown,
        /*target_network=*/std::nullopt);
  }

  // network::mojom::WebSocketHandshakeClient:
  void OnOpeningHandshakeStarted(
      network::mojom::WebSocketHandshakeRequestPtr request) override {}

  void OnFailure(const std::string& message,
                 int32_t net_error,
                 int32_t response_code) override {
    if (response_code == 401) {
      force_next_auth_ = true;
    }
    ClosePipe(/*notify_disconnected=*/true);
    ScheduleReconnect();
  }

  void OnConnectionEstablished(
      mojo::PendingRemote<network::mojom::WebSocket> socket,
      mojo::PendingReceiver<network::mojom::WebSocketClient> client_receiver,
      network::mojom::WebSocketHandshakeResponsePtr response,
      mojo::ScopedDataPipeConsumerHandle readable,
      mojo::ScopedDataPipeProducerHandle writable) override {
    if (state_ != State::kConnecting) {
      return;
    }
    websocket_.Bind(std::move(socket));
    readable_ = std::move(readable);
    writable_ = std::move(writable);
    if (readable_watcher_.Watch(
            readable_.get(), MOJO_HANDLE_SIGNAL_READABLE,
            MOJO_TRIGGER_CONDITION_SIGNALS_SATISFIED,
            base::BindRepeating(&AccountStream::ReadFromDataPipe,
                                base::Unretained(this))) != MOJO_RESULT_OK) {
      ClosePipe(/*notify_disconnected=*/true);
      ScheduleReconnect();
      return;
    }
    client_receiver_.Bind(std::move(client_receiver));
    handshake_receiver_.set_disconnect_handler(base::DoNothing());
    client_receiver_.set_disconnect_handler(base::BindOnce(
        &AccountStream::OnMojoDisconnect, base::Unretained(this)));
    state_ = State::kOpen;
    ResetPingWatchdog();
    websocket_->StartReceiving();
  }

  // network::mojom::WebSocketClient:
  void OnDataFrame(bool fin,
                   network::mojom::WebSocketMessageType type,
                   uint64_t data_length) override {
    if (state_ != State::kOpen && state_ != State::kReady) {
      return;
    }
    ResetPingWatchdog();

    if (type == network::mojom::WebSocketMessageType::TEXT) {
      pending_read_data_.clear();
      pending_read_offset_ = 0;
      pending_message_is_text_ = true;
    } else if (type == network::mojom::WebSocketMessageType::BINARY) {
      pending_read_data_.clear();
      pending_read_offset_ = 0;
      pending_message_is_text_ = false;
    } else if (type != network::mojom::WebSocketMessageType::CONTINUATION) {
      ClosePipe(/*notify_disconnected=*/true);
      ScheduleReconnect();
      return;
    }

    if (data_length == 0) {
      if (fin) {
        ProcessCompletedMessage();
      }
      return;
    }

    const size_t old_size = pending_read_offset_;
    const bool overflow =
        data_length > std::numeric_limits<size_t>::max() - old_size;
    const size_t new_size = overflow ? 0 : old_size + static_cast<size_t>(data_length);
    if (overflow || new_size > kMaxEventBusFrameBytes) {
      // Never drop updates silently on an oversize event: recycle the socket
      // and emit a catch-all refresh.
      auto alive = weak_.GetWeakPtr();
      ClosePipe(/*notify_disconnected=*/true);
      if (!alive) {
        return;
      }
      NotifyEvents(kFeedChannelAll, /*immediate=*/true);
      if (alive) {
        ScheduleReconnect();
      }
      return;
    }

    pending_read_data_.resize(new_size);
    pending_message_fin_ = fin;
    client_receiver_.Pause();
    ReadFromDataPipe(MOJO_RESULT_OK, mojo::HandleSignalsState());
  }

  void OnDropChannel(bool was_clean,
                     uint16_t code,
                     const std::string& reason) override {
    ClosePipe(/*notify_disconnected=*/true);
    ScheduleReconnect();
  }

  void OnClosingHandshake() override {}

  void ReadFromDataPipe(MojoResult, const mojo::HandleSignalsState&) {
    if (pending_read_offset_ >= pending_read_data_.size()) {
      return;
    }
    size_t bytes_read = 0;
    const MojoResult result = readable_->ReadData(
        MOJO_READ_DATA_FLAG_NONE,
        base::span(pending_read_data_).subspan(pending_read_offset_),
        bytes_read);
    if (result == MOJO_RESULT_OK) {
      pending_read_offset_ += bytes_read;
      if (pending_read_offset_ < pending_read_data_.size()) {
        readable_watcher_.ArmOrNotify();
      } else {
        client_receiver_.Resume();
        if (pending_message_fin_) {
          ProcessCompletedMessage();
        }
      }
    } else if (result == MOJO_RESULT_SHOULD_WAIT) {
      readable_watcher_.ArmOrNotify();
    } else {
      ClosePipe(/*notify_disconnected=*/true);
      ScheduleReconnect();
    }
  }

  void ProcessCompletedMessage() {
    std::vector<uint8_t> payload;
    payload.swap(pending_read_data_);
    pending_read_offset_ = 0;
    pending_message_fin_ = false;
    if (!pending_message_is_text_) {
      return;
    }

    const std::string_view text(reinterpret_cast<const char*>(payload.data()),
                                payload.size());
    const EventBusFrame frame = ParseEventBusFrame(text);
    switch (frame.kind) {
      case EventBusFrame::Kind::kReady:
        reconnect_attempts_ = 0;
        if (state_ != State::kReady) {
          state_ = State::kReady;
          subscribers_.Notify(Update{.kind = Update::Kind::kConnected});
        }
        break;
      case EventBusFrame::Kind::kPing:
      case EventBusFrame::Kind::kUnknown:
        break;
      case EventBusFrame::Kind::kEvent:
      case EventBusFrame::Kind::kOversize:
        if (frame.signal.channels != kFeedChannelNone) {
          NotifyEvents(frame.signal.channels, frame.signal.immediate);
        }
        break;
    }
  }

  void NotifyEvents(uint32_t channels, bool immediate) {
    if (immediate) {
      const uint32_t combined =
          std::exchange(coalesced_channels_, kFeedChannelNone) | channels;
      coalesce_timer_.Stop();
      subscribers_.Notify(
          Update{.kind = Update::Kind::kEvents, .channels = combined});
      return;
    }
    coalesced_channels_ |= channels;
    if (!coalesce_timer_.IsRunning()) {
      coalesce_timer_.Start(FROM_HERE, kEventBusCoalesceDelay, this,
                            &AccountStream::FlushCoalescedEvents);
    }
  }

  void FlushCoalescedEvents() {
    const uint32_t channels =
        std::exchange(coalesced_channels_, kFeedChannelNone);
    if (channels != kFeedChannelNone) {
      subscribers_.Notify(
          Update{.kind = Update::Kind::kEvents, .channels = channels});
    }
  }

  void ResetPingWatchdog() {
    ping_watchdog_.Start(FROM_HERE, kEventBusPingTimeout, this,
                         &AccountStream::OnPingTimeout);
  }

  void OnPingTimeout() {
    ClosePipe(/*notify_disconnected=*/true);
    ScheduleReconnect();
  }

  void OnMojoDisconnect() {
    ClosePipe(/*notify_disconnected=*/true);
    ScheduleReconnect();
  }

  void ClosePipe(bool notify_disconnected) {
    const bool was_ready = (state_ == State::kReady);
    state_ = State::kDisconnected;
    ping_watchdog_.Stop();
    coalesce_timer_.Stop();
    coalesced_channels_ = kFeedChannelNone;
    websocket_.reset();
    readable_watcher_.Cancel();
    readable_.reset();
    writable_.reset();
    handshake_receiver_.reset();
    client_receiver_.reset();
    pending_read_data_.clear();
    pending_read_offset_ = 0;
    pending_message_fin_ = false;
    pending_message_is_text_ = false;
    if (notify_disconnected && was_ready) {
      subscribers_.Notify(Update{.kind = Update::Kind::kDisconnected});
    }
  }

  void ScheduleReconnect() {
    if (subscribers_.empty() || reconnect_timer_.IsRunning()) {
      return;
    }
    const auto daemon_state = BrowserPlatform::Get().daemon_state();
    if (daemon_state == DaemonSupervisor::State::kStopped ||
        daemon_state == DaemonSupervisor::State::kFailed) {
      return;
    }
    const base::TimeDelta delay = EventBusReconnectDelay(reconnect_attempts_++);
    reconnect_timer_.Start(FROM_HERE, delay, this, &AccountStream::Connect);
  }

  raw_ptr<Profile> profile_;
  const int account_id_;
  State state_ = State::kDisconnected;
  int reconnect_attempts_ = 0;
  bool force_next_auth_ = false;

  mojo::Receiver<network::mojom::WebSocketHandshakeClient> handshake_receiver_{
      this};
  mojo::Receiver<network::mojom::WebSocketClient> client_receiver_{this};
  mojo::Remote<network::mojom::WebSocket> websocket_;
  mojo::ScopedDataPipeConsumerHandle readable_;
  mojo::ScopedDataPipeProducerHandle writable_;
  mojo::SimpleWatcher readable_watcher_;

  std::vector<uint8_t> pending_read_data_;
  size_t pending_read_offset_ = 0;
  bool pending_message_fin_ = false;
  bool pending_message_is_text_ = false;

  uint32_t coalesced_channels_ = kFeedChannelNone;
  base::OneShotTimer coalesce_timer_;
  base::OneShotTimer ping_watchdog_;
  base::OneShotTimer reconnect_timer_;

  base::CallbackListSubscription daemon_state_sub_;
  base::CallbackListSubscription daemon_auth_sub_;
  base::RepeatingCallbackList<void(Update)> subscribers_;
  base::WeakPtrFactory<AccountStream> weak_{this};
};

// static
AuxDaemonEventBus& AuxDaemonEventBus::For(Profile& profile) {
  auto* bus =
      static_cast<AuxDaemonEventBus*>(profile.GetUserData(kDaemonEventBusUserDataKey));
  if (bus) {
    return *bus;
  }
  auto created = std::make_unique<AuxDaemonEventBus>(profile);
  bus = created.get();
  profile.SetUserData(kDaemonEventBusUserDataKey, std::move(created));
  return *bus;
}

AuxDaemonEventBus::AuxDaemonEventBus(Profile& profile) : profile_(&profile) {
  profile_observation_.Observe(&profile);
}

AuxDaemonEventBus::~AuxDaemonEventBus() = default;

void AuxDaemonEventBus::OnProfileWillBeDestroyed(Profile* profile) {
  profile_observation_.Reset();
  weak_.InvalidateWeakPtrs();
  streams_.clear();
  profile_ = nullptr;
}

base::CallbackListSubscription AuxDaemonEventBus::Subscribe(int account_id,
                                                            Callback callback) {
  if (!profile_ || profile_->IsOffTheRecord() || account_id < 0 || !callback) {
    return {};
  }
  auto it = streams_.find(account_id);
  if (it == streams_.end()) {
    auto stream = std::make_unique<AccountStream>(
        *profile_, account_id,
        base::BindRepeating(&AuxDaemonEventBus::OnSubscriberRemoved,
                            base::Unretained(this), account_id));
    it = streams_.emplace(account_id, std::move(stream)).first;
  }
  return it->second->AddSubscriber(std::move(callback));
}

bool AuxDaemonEventBus::IsConnected(int account_id) const {
  const auto it = streams_.find(account_id);
  return it != streams_.end() && it->second->IsReady();
}

void AuxDaemonEventBus::OnSubscriberRemoved(int account_id) {
  const auto it = streams_.find(account_id);
  if (it == streams_.end() || !it->second->empty()) {
    return;
  }
  // Defer stream destruction so re-entrant unsubscribes inside Notify() never
  // destroy the active AccountStream while it is still on the stack.
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&AuxDaemonEventBus::PruneEmptyStream,
                                weak_.GetWeakPtr(), account_id));
}

void AuxDaemonEventBus::PruneEmptyStream(int account_id) {
  const auto it = streams_.find(account_id);
  if (it != streams_.end() && it->second->empty()) {
    streams_.erase(it);
  }
}

}  // namespace aux
