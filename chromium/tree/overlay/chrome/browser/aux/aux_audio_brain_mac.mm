// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/aux/aux_audio_brain.h"

#import <AVFAudio/AVFAudio.h>
#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>

#include <algorithm>
#include <atomic>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#include "base/base64.h"
#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/sequence_checker.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/unguessable_token.h"
#include "chrome/browser/speech/aux_apple_speech_stream.h"
#include "content/public/browser/audio_service.h"
#include "content/public/browser/web_contents.h"
#include "media/audio/audio_input_device.h"
#include "media/audio/audio_input_ipc.h"
#include "media/base/audio_bus.h"
#include "media/base/audio_capturer_source.h"
#include "media/base/audio_parameters.h"
#include "media/mojo/mojom/audio_data_pipe.mojom.h"
#include "media/mojo/mojom/audio_input_stream.mojom.h"
#include "media/mojo/mojom/audio_stream_factory.mojom.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "ui/gfx/geometry/size.h"

namespace aux::audio_brain {
namespace {

constexpr int kLoopbackSampleRate = 16000;
// 20ms at 16kHz = 320 frames per buffer.
constexpr int kLoopbackFramesPerBuffer = 320;

media::AudioCapturerSource::ErrorCode ConvertErrorCode(
    media::mojom::InputStreamErrorCode code) {
  switch (code) {
    case media::mojom::InputStreamErrorCode::kSystemPermissions:
      return media::AudioCapturerSource::ErrorCode::kSystemPermissions;
    case media::mojom::InputStreamErrorCode::kDeviceInUse:
      return media::AudioCapturerSource::ErrorCode::kDeviceInUse;
    case media::mojom::InputStreamErrorCode::kSocketError:
      return media::AudioCapturerSource::ErrorCode::kSocketError;
    case media::mojom::InputStreamErrorCode::kDeviceRemoved:
      return media::AudioCapturerSource::ErrorCode::kDeviceRemoved;
    case media::mojom::InputStreamErrorCode::kUnknown:
      return media::AudioCapturerSource::ErrorCode::kUnknown;
  }
  return media::AudioCapturerSource::ErrorCode::kUnknown;
}

// Connects media::AudioInputDevice directly to Chromium's Audio Service
// CreateLoopbackStream for a single WebContents group_id, WITHOUT binding a
// LocalMuter so local tab playout is never muted.
class LoopbackAudioInputIPC final
    : public media::AudioInputIPC,
      public media::mojom::AudioInputStreamClient,
      public media::mojom::AudioInputStreamObserver {
 public:
  explicit LoopbackAudioInputIPC(base::UnguessableToken group_id)
      : group_id_(group_id) {
    DETACH_FROM_SEQUENCE(sequence_checker_);
  }
  ~LoopbackAudioInputIPC() override { CloseStream(); }

  void CreateStream(media::AudioInputIPCDelegate* delegate,
                    const media::AudioParameters& params,
                    bool /*automatic_gain_control*/,
                    uint32_t total_segments) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    delegate_ = delegate;
    content::GetAudioService().BindStreamFactory(
        stream_factory_.BindNewPipeAndPassReceiver());
    auto client = client_receiver_.BindNewPipeAndPassRemote();
    client_receiver_.set_disconnect_handler(
        base::BindOnce(&LoopbackAudioInputIPC::OnError, base::Unretained(this),
                       media::mojom::InputStreamErrorCode::kUnknown));
    auto observer = observer_receiver_.BindNewPipeAndPassRemote();
    stream_factory_->CreateLoopbackStream(
        stream_.BindNewPipeAndPassReceiver(), std::move(client),
        std::move(observer), params, total_segments, group_id_,
        base::BindOnce(&LoopbackAudioInputIPC::StreamCreated,
                       weak_factory_.GetWeakPtr()));
  }

  void RecordStream() override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stream_.is_bound()) {
      stream_->Record();
    }
  }

  void SetVolume(double volume) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stream_.is_bound()) {
      stream_->SetVolume(volume);
    }
  }

  void SetOutputDeviceForAec(const std::string& /*output_device_id*/) override {
    // Loopback streams have no stream_id and do not use AEC.
  }

  void CloseStream() override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    delegate_ = nullptr;
    client_receiver_.reset();
    observer_receiver_.reset();
    stream_.reset();
    stream_factory_.reset();
    weak_factory_.InvalidateWeakPtrs();
  }

 private:
  // media::mojom::AudioInputStreamClient:
  void OnError(media::mojom::InputStreamErrorCode code) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (delegate_) {
      delegate_->OnError(ConvertErrorCode(code));
    }
  }

  void OnMutedStateChanged(bool is_muted) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (delegate_) {
      delegate_->OnMuted(is_muted);
    }
  }

  // media::mojom::AudioInputStreamObserver:
  void DidStartRecording() override {}

  void StreamCreated(media::mojom::ReadWriteAudioDataPipePtr data_pipe) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (!delegate_) {
      return;
    }
    if (!data_pipe || !data_pipe->socket.is_valid_platform_file() ||
        !data_pipe->shared_memory.IsValid()) {
      OnError(media::mojom::InputStreamErrorCode::kUnknown);
      return;
    }
    base::ScopedPlatformFile socket = data_pipe->socket.TakePlatformFile();
    delegate_->OnStreamCreated(std::move(data_pipe->shared_memory),
                               std::move(socket), /*initially_muted=*/false);
  }

  SEQUENCE_CHECKER(sequence_checker_);
  const base::UnguessableToken group_id_;
  raw_ptr<media::AudioInputIPCDelegate> delegate_ = nullptr;
  mojo::Remote<media::mojom::AudioStreamFactory> stream_factory_;
  mojo::Remote<media::mojom::AudioInputStream> stream_;
  mojo::Receiver<media::mojom::AudioInputStreamClient> client_receiver_{this};
  mojo::Receiver<media::mojom::AudioInputStreamObserver> observer_receiver_{
      this};
  base::WeakPtrFactory<LoopbackAudioInputIPC> weak_factory_{this};
};

// Real-time-safe recycled PCM buffer pool: audio threads try_lock() to grab a
// pre-reserved vector (zero malloc in steady state) and the audio worker
// returns it after feeding Apple Speech and PcmVadChunker.
class AudioBufferPool final {
 public:
  explicit AudioBufferPool(size_t slots = 8, size_t initial_capacity = 1024) {
    pool_.reserve(slots);
    for (size_t i = 0; i < slots; ++i) {
      std::vector<float> buf;
      buf.reserve(initial_capacity);
      pool_.push_back(std::move(buf));
    }
  }

  std::vector<float> Acquire(size_t size) {
    std::vector<float> out;
    if (mutex_.try_lock()) {
      if (!pool_.empty()) {
        out = std::move(pool_.back());
        pool_.pop_back();
      }
      mutex_.unlock();
    }
    out.resize(size);
    return out;
  }

  void Release(std::vector<float> buf) {
    buf.clear();
    if (buf.capacity() > 16384) {
      return;
    }
    std::lock_guard<std::mutex> lock(mutex_);
    if (pool_.size() < 12) {
      pool_.push_back(std::move(buf));
    }
  }

 private:
  std::mutex mutex_;
  std::vector<std::vector<float>> pool_;
};

// Real macOS per-tab loopback + Apple Speech + optional AVAudioEngine mic tap.
// All ~97 Hz PCM processing (Apple Speech append, resampling/VAD, WAV encode,
// and Base64 encode) runs on |audio_worker_|; only transcript updates, completed
// Base64 chunks, and errors hop back to |ui_runner_|.
class MacCaptureBackend final
    : public CaptureBackend,
      public media::AudioCapturerSource::CaptureCallback {
 public:
  explicit MacCaptureBackend(CaptureCallbacks callbacks)
      : callbacks_(std::move(callbacks)),
        ui_runner_(base::SequencedTaskRunner::GetCurrentDefault()),
        audio_worker_(base::ThreadPool::CreateSequencedTaskRunner(
            {base::TaskPriority::USER_VISIBLE,
             base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN})),
        buffer_pool_(std::make_shared<AudioBufferPool>()) {}

  ~MacCaptureBackend() override { Stop(); }

  bool Start(content::WebContents* contents,
             bool include_mic,
             const std::string& language,
             SttMode stt_mode,
             std::string* error_out) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (!contents) {
      if (error_out) {
        *error_out = "Tab is unavailable.";
      }
      return false;
    }
    language_ = language;
    stt_mode_ = stt_mode;
    mic_wanted_ = include_mic;
    paused_.store(false, std::memory_order_relaxed);
    stopped_ = false;

    const bool use_apple_stt = stt_mode_ != SttMode::kPcmBridge;
    if (use_apple_stt) {
      const auto auth = speech::GetAppleSpeechAuthStatus();
      if (auth == speech::AppleSpeechAuthStatus::kDenied ||
          auth == speech::AppleSpeechAuthStatus::kRestricted) {
        if (error_out) {
          *error_out =
              "Turn on Speech Recognition for Aux in System Settings > "
              "Privacy & Security > Speech Recognition.";
        }
        return false;
      }
      if (auth == speech::AppleSpeechAuthStatus::kNotDetermined &&
          !speech::LauncherCanAskForSpeech()) {
        if (error_out) {
          *error_out =
              "Open Aux from Finder or the Dock to grant macOS Speech "
              "Recognition access.";
        }
        return false;
      }
      if (auth == speech::AppleSpeechAuthStatus::kAuthorized &&
          !speech::SupportsOnDeviceAppleSpeech(language_)) {
        if (error_out) {
          *error_out =
              "On-device Apple Speech recognition is not available for the "
              "selected language on this Mac.";
        }
        return false;
      }
    }

    weak_self_ = weak_factory_.GetWeakPtr();
    worker_ = std::make_shared<AudioWorkerState>(ui_runner_, weak_self_,
                                                 buffer_pool_, language_,
                                                 stt_mode_);
    if (use_apple_stt) {
      audio_worker_->PostTask(
          FROM_HERE, base::BindOnce(&AudioWorkerState::StartTabSpeech, worker_));
    }

    // Prevent background tab throttling while capturing without forging page
    // visibility.
    capturer_keepalive_ = contents->IncrementCapturerCount(
        gfx::Size(), /*stay_hidden=*/true, /*stay_awake=*/false,
        /*is_activity=*/false);

    loopback_group_id_ = contents->GetAudioGroupId();
    loopback_retried_ = false;
    loopback_received_audio_.store(false, std::memory_order_relaxed);
    StartLoopbackDevice();

    if (mic_wanted_) {
      RequestAndStartMic();
    }
    return true;
  }

  void SetPaused(bool paused) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_) {
      return;
    }
    paused_.store(paused, std::memory_order_release);
    if (paused) {
      tab_level_.store(0.0f, std::memory_order_relaxed);
      // Immediately tear down the mic tap so macOS's orange mic indicator
      // clears cleanly while paused.
      StopMicTapOnly();
      if (worker_) {
        audio_worker_->PostTask(
            FROM_HERE,
            base::BindOnce(&AudioWorkerState::SetPaused, worker_, true));
      }
    } else {
      if (worker_) {
        audio_worker_->PostTask(
            FROM_HERE,
            base::BindOnce(&AudioWorkerState::SetPaused, worker_, false));
      }
      if (mic_wanted_) {
        RequestAndStartMic();
      }
    }
  }

  void SetMicEnabled(bool enabled) override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_) {
      return;
    }
    mic_wanted_ = enabled;
    if (!enabled) {
      StopMicCompletely();
      if (callbacks_.on_mic_changed) {
        callbacks_.on_mic_changed.Run(/*mic_enabled=*/false, IsMicAuthorized(),
                                      std::string());
      }
      return;
    }
    if (paused_.load(std::memory_order_acquire)) {
      if (callbacks_.on_mic_changed) {
        callbacks_.on_mic_changed.Run(/*mic_enabled=*/true, IsMicAuthorized(),
                                      std::string());
      }
      return;
    }
    RequestAndStartMic();
  }

  void Stop() override {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_) {
      return;
    }
    stopped_ = true;
    paused_.store(true, std::memory_order_release);
    tab_level_.store(0.0f, std::memory_order_relaxed);

    StopMicTapOnly();
    if (loopback_device_) {
      loopback_device_->Stop();
      loopback_device_.reset();
    }
    weak_factory_.InvalidateWeakPtrs();
    if (worker_) {
      audio_worker_->PostTask(
          FROM_HERE, base::BindOnce(&AudioWorkerState::StopOnWorker,
                                    std::move(worker_)));
    }
    capturer_keepalive_.RunAndReset();
  }

  float tab_level() const override {
    return tab_level_.load(std::memory_order_relaxed);
  }

  float mic_level() const override {
    return mic_tap_state_ ? mic_tap_state_->level.load(std::memory_order_relaxed)
                          : 0.0f;
  }

 private:
  // Worker-sequence owner for Apple Speech streams, resampling/VAD chunkers,
  // WAV encoding, and Base64 encoding. Never accessed on the UI thread after
  // construction; destroyed on |audio_worker_| via StopAndDestroy().
  class AudioWorkerState final {
   public:
    AudioWorkerState(scoped_refptr<base::SequencedTaskRunner> ui_runner,
                     base::WeakPtr<MacCaptureBackend> backend,
                     std::shared_ptr<AudioBufferPool> pool,
                     std::string language,
                     SttMode stt_mode)
        : ui_runner_(std::move(ui_runner)),
          backend_(std::move(backend)),
          pool_(std::move(pool)),
          language_(std::move(language)),
          stt_mode_(stt_mode) {
      DETACH_FROM_SEQUENCE(worker_sequence_);
    }

    ~AudioWorkerState() = default;

    void StopOnWorker() {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      StopInternal();
    }

    void StartTabSpeech() {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      if (stopped_ || tab_speech_) {
        return;
      }
      tab_speech_ = std::make_unique<speech::AuxAppleSpeechStream>(
          language_,
          base::BindRepeating(&AudioWorkerState::OnSpeechResult,
                              weak_factory_.GetWeakPtr(), std::string("tab")),
          base::BindOnce(&AudioWorkerState::OnTabSpeechError,
                         weak_factory_.GetWeakPtr()),
          base::DoNothing());
      tab_speech_->Start();
    }

    void StartMicSpeech() {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      if (stopped_ || stt_mode_ == SttMode::kPcmBridge) {
        return;
      }
      mic_active_ = true;
      if (!mic_speech_) {
        mic_speech_ = std::make_unique<speech::AuxAppleSpeechStream>(
            language_,
            base::BindRepeating(&AudioWorkerState::OnSpeechResult,
                                weak_factory_.GetWeakPtr(), std::string("mic")),
            base::BindOnce(&AudioWorkerState::OnMicSpeechError,
                           weak_factory_.GetWeakPtr()),
            base::DoNothing());
        mic_speech_->Start();
      } else {
        mic_speech_->SetAcceptingAudio(!paused_);
      }
    }

    void SetMicActive(bool active) {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      mic_active_ = active;
    }

    void AppendTabAudio(std::vector<float> samples) {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      if (!stopped_ && !paused_) {
        if (tab_speech_) {
          tab_speech_->AppendFloatMono(samples, kLoopbackSampleRate);
        }
        if (stt_mode_ != SttMode::kAppleOnDevice) {
          if (auto chunk = tab_chunker_.Push(samples, kLoopbackSampleRate)) {
            EmitChunk("tab", std::move(*chunk));
          }
        }
      }
      pool_->Release(std::move(samples));
    }

    void AppendMicAudio(std::vector<float> samples, int sample_rate) {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      if (!stopped_ && !paused_ && mic_active_) {
        if (mic_speech_) {
          mic_speech_->AppendFloatMono(samples, sample_rate);
        }
        if (stt_mode_ != SttMode::kAppleOnDevice) {
          if (auto chunk = mic_chunker_.Push(samples, sample_rate)) {
            EmitChunk("mic", std::move(*chunk));
          }
        }
      }
      pool_->Release(std::move(samples));
    }

    void SetPaused(bool paused) {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      if (stopped_) {
        return;
      }
      paused_ = paused;
      if (paused) {
        if (tab_speech_) {
          tab_speech_->SetAcceptingAudio(false);
          tab_speech_->RetireTask();
        }
        if (mic_speech_) {
          mic_speech_->SetAcceptingAudio(false);
          mic_speech_->RetireTask();
        }
        FlushChunkers();
      } else {
        if (tab_speech_) {
          tab_speech_->SetAcceptingAudio(true);
        }
        if (mic_speech_) {
          mic_speech_->SetAcceptingAudio(true);
        }
      }
    }

    void StopMic() {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      mic_active_ = false;
      if (mic_speech_) {
        mic_speech_->RetireTask();
        mic_speech_->Stop();
        mic_speech_.reset();
      }
      if (stt_mode_ != SttMode::kAppleOnDevice) {
        if (auto chunk = mic_chunker_.Flush()) {
          EmitChunk("mic", std::move(*chunk));
        }
      }
    }

   private:
    void StopInternal() {
      if (stopped_) {
        return;
      }
      stopped_ = true;
      paused_ = true;
      mic_active_ = false;
      if (mic_speech_) {
        mic_speech_->RetireTask();
        mic_speech_->Stop();
        mic_speech_.reset();
      }
      if (tab_speech_) {
        tab_speech_->RetireTask();
        tab_speech_->Stop();
        tab_speech_.reset();
      }
      tab_chunker_.Reset();
      mic_chunker_.Reset();
      weak_factory_.InvalidateWeakPtrs();
    }

    void FlushChunkers() {
      if (stt_mode_ == SttMode::kAppleOnDevice) {
        return;
      }
      if (auto chunk = tab_chunker_.Flush()) {
        EmitChunk("tab", std::move(*chunk));
      }
      if (auto chunk = mic_chunker_.Flush()) {
        EmitChunk("mic", std::move(*chunk));
      }
    }

    void EmitChunk(const std::string& source, PcmVadChunker::Chunk chunk) {
      if (chunk.wav_bytes.empty()) {
        return;
      }
      std::string encoded = base::Base64Encode(chunk.wav_bytes);
      ui_runner_->PostTask(
          FROM_HERE, base::BindOnce(&MacCaptureBackend::OnEncodedChunkOnUi,
                                    backend_, source, std::move(encoded),
                                    chunk.duration_ms));
    }

    void OnSpeechResult(const std::string& source,
                        const std::string& text,
                        bool is_final) {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      if (stopped_) {
        return;
      }
      ui_runner_->PostTask(
          FROM_HERE, base::BindOnce(&MacCaptureBackend::OnSpeechResult,
                                    backend_, source, text, is_final));
    }

    void OnTabSpeechError() {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      if (stopped_) {
        return;
      }
      if (tab_speech_) {
        base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(
            FROM_HERE, std::move(tab_speech_));
      }
      ui_runner_->PostTask(
          FROM_HERE,
          base::BindOnce(&MacCaptureBackend::OnTabSpeechError, backend_));
    }

    void OnMicSpeechError() {
      DCHECK_CALLED_ON_VALID_SEQUENCE(worker_sequence_);
      if (stopped_) {
        return;
      }
      if (mic_speech_) {
        base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(
            FROM_HERE, std::move(mic_speech_));
      }
      ui_runner_->PostTask(
          FROM_HERE,
          base::BindOnce(&MacCaptureBackend::OnMicSpeechError, backend_));
    }

    SEQUENCE_CHECKER(worker_sequence_);
    scoped_refptr<base::SequencedTaskRunner> ui_runner_;
    base::WeakPtr<MacCaptureBackend> backend_;
    std::shared_ptr<AudioBufferPool> pool_;
    std::string language_;
    SttMode stt_mode_ = SttMode::kAppleOnDevice;
    bool paused_ = false;
    bool stopped_ = false;
    bool mic_active_ = false;
    std::unique_ptr<speech::AuxAppleSpeechStream> tab_speech_;
    std::unique_ptr<speech::AuxAppleSpeechStream> mic_speech_;
    PcmVadChunker tab_chunker_;
    PcmVadChunker mic_chunker_;
    base::WeakPtrFactory<AudioWorkerState> weak_factory_{this};
  };

  // media::AudioCapturerSource::CaptureCallback (Capture runs on audio thread):
  void Capture(const media::AudioBus* audio_source,
               base::TimeTicks /*audio_capture_time*/,
               const media::AudioGlitchInfo& /*glitch_info*/,
               double /*volume*/) override {
    if (!audio_source || audio_source->channels() <= 0 ||
        audio_source->frames() <= 0) {
      return;
    }
    loopback_received_audio_.store(true, std::memory_order_relaxed);
    if (paused_.load(std::memory_order_acquire)) {
      tab_level_.store(0.0f, std::memory_order_relaxed);
      return;
    }
    const size_t frames = static_cast<size_t>(audio_source->frames());
    const int channels = audio_source->channels();
    std::vector<float> samples = buffer_pool_->Acquire(frames);
    if (channels == 1) {
      std::ranges::copy(audio_source->channel(0), samples.begin());
    } else {
      std::ranges::fill(samples, 0.0f);
      const float scale = 1.0f / static_cast<float>(channels);
      for (int c = 0; c < channels; ++c) {
        const base::span<const float> ch = audio_source->channel(c);
        for (size_t f = 0; f < frames; ++f) {
          samples[f] += ch[f] * scale;
        }
      }
    }
    tab_level_.store(ComputePerceptualLevel(samples),
                     std::memory_order_relaxed);
    if (auto worker = worker_) {
      audio_worker_->PostTask(
          FROM_HERE, base::BindOnce(&AudioWorkerState::AppendTabAudio,
                                    std::move(worker), std::move(samples)));
    } else {
      buffer_pool_->Release(std::move(samples));
    }
  }

  void OnCaptureError(media::AudioCapturerSource::ErrorCode /*code*/,
                      const std::string& message) override {
    ui_runner_->PostTask(
        FROM_HERE, base::BindOnce(&MacCaptureBackend::OnLoopbackErrorOnUi,
                                  weak_self_, message));
  }

  void OnCaptureMuted(bool /*is_muted*/) override {}

  void OnEncodedChunkOnUi(const std::string& source,
                          std::string wav_base64,
                          int duration_ms) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_ || wav_base64.empty()) {
      return;
    }
    if (callbacks_.on_pcm_chunk_base64) {
      callbacks_.on_pcm_chunk_base64.Run(source, std::move(wav_base64),
                                         duration_ms);
    }
  }

  void RequestAndStartMic() {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_ || !mic_wanted_ || paused_.load(std::memory_order_relaxed)) {
      return;
    }
    if (mic_engine_ != nil) {
      if (callbacks_.on_mic_changed) {
        callbacks_.on_mic_changed.Run(/*mic_enabled=*/true,
                                      /*mic_authorized=*/true, std::string());
      }
      return;
    }
    const AVAuthorizationStatus status =
        [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    if (status == AVAuthorizationStatusAuthorized) {
      StartMicEngine();
      return;
    }
    if (status != AVAuthorizationStatusNotDetermined) {
      mic_wanted_ = false;
      if (callbacks_.on_mic_changed) {
        callbacks_.on_mic_changed.Run(
            /*mic_enabled=*/false, /*mic_authorized=*/false,
            "Turn on the microphone for Aux in System Settings > Privacy & "
            "Security > Microphone.");
      }
      return;
    }
    if (!speech::LauncherCanAskForMicrophone()) {
      mic_wanted_ = false;
      if (callbacks_.on_mic_changed) {
        callbacks_.on_mic_changed.Run(
            /*mic_enabled=*/false, /*mic_authorized=*/false,
            "Open Aux from Finder or the Dock to grant macOS Microphone "
            "access.");
      }
      return;
    }
    auto runner = ui_runner_;
    auto weak = weak_factory_.GetWeakPtr();
    [AVCaptureDevice
        requestAccessForMediaType:AVMediaTypeAudio
                completionHandler:^(BOOL granted) {
                  runner->PostTask(
                      FROM_HERE,
                      base::BindOnce(&MacCaptureBackend::OnMicPermissionResult,
                                     weak, granted == YES));
                }];
  }

  void OnMicPermissionResult(bool granted) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_ || !mic_wanted_) {
      return;
    }
    if (!granted) {
      mic_wanted_ = false;
      if (callbacks_.on_mic_changed) {
        callbacks_.on_mic_changed.Run(
            /*mic_enabled=*/false, /*mic_authorized=*/false,
            "Microphone access was denied. Recording continues with tab audio.");
      }
      return;
    }
    if (!paused_.load(std::memory_order_relaxed)) {
      StartMicEngine();
    }
  }

  void StartMicEngine(bool from_recovery = false) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_ || !mic_wanted_ || paused_.load(std::memory_order_relaxed)) {
      return;
    }
    StopMicTapOnly();

    AVAudioEngine* engine = [[AVAudioEngine alloc] init];
    AVAudioInputNode* input = engine.inputNode;
    AVAudioFormat* format = [input outputFormatForBus:0];
    if (!format || format.sampleRate <= 0 || format.channelCount == 0) {
      if (from_recovery && ++mic_recovery_retries_ <= 2) {
        mic_config_restart_timer_.Start(
            FROM_HERE, base::Milliseconds(350),
            base::BindOnce(&MacCaptureBackend::RestartMicAfterConfigChange,
                           weak_factory_.GetWeakPtr()));
        return;
      }
      mic_wanted_ = false;
      if (callbacks_.on_mic_changed) {
        callbacks_.on_mic_changed.Run(/*mic_enabled=*/false,
                                      /*mic_authorized=*/true,
                                      "No microphone is available.");
      }
      return;
    }

    if (worker_) {
      if (stt_mode_ != SttMode::kPcmBridge) {
        audio_worker_->PostTask(
            FROM_HERE,
            base::BindOnce(&AudioWorkerState::StartMicSpeech, worker_));
      } else {
        audio_worker_->PostTask(
            FROM_HERE,
            base::BindOnce(&AudioWorkerState::SetMicActive, worker_, true));
      }
    }

    const int sample_rate = static_cast<int>(format.sampleRate);
    auto worker_runner = audio_worker_;
    std::shared_ptr<AudioWorkerState> worker_ref = worker_;
    auto pool = buffer_pool_;
    auto tap_state = std::make_shared<MicTapState>();
    mic_tap_state_ = tap_state;

    [input installTapOnBus:0
                bufferSize:1024
                    format:format
                     block:^(AVAudioPCMBuffer* buffer, AVAudioTime* /*when*/) {
                       if (!tap_state->active.load(std::memory_order_acquire) ||
                           !buffer || !buffer.floatChannelData ||
                           buffer.frameLength == 0) {
                         tap_state->level.store(0.0f,
                                                std::memory_order_relaxed);
                         return;
                       }
                       const size_t frames = buffer.frameLength;
                       const size_t channels = buffer.format.channelCount;
                       std::vector<float> mono = pool->Acquire(frames);
                       if (channels == 1) {
                         // SAFETY: AVAudioPCMBuffer guarantees frameLength
                         // samples in channel 0.
                         const base::span<const float> ch0 = UNSAFE_BUFFERS(
                             base::span(buffer.floatChannelData[0], frames));
                         std::ranges::copy(ch0, mono.begin());
                       } else {
                         std::ranges::fill(mono, 0.0f);
                         const float scale = 1.0f / static_cast<float>(channels);
                         for (size_t c = 0; c < channels; ++c) {
                           // SAFETY: floatChannelData has channelCount arrays
                           // of frameLength floats.
                           const base::span<const float> ch = UNSAFE_BUFFERS(
                               base::span(buffer.floatChannelData[c], frames));
                           for (size_t f = 0; f < frames; ++f) {
                             mono[f] += ch[f] * scale;
                           }
                         }
                       }
                       tap_state->level.store(ComputePerceptualLevel(mono),
                                              std::memory_order_relaxed);
                       if (!tap_state->active.load(std::memory_order_acquire) ||
                           !worker_ref) {
                         pool->Release(std::move(mono));
                         return;
                       }
                       worker_runner->PostTask(
                           FROM_HERE,
                           base::BindOnce(&AudioWorkerState::AppendMicAudio,
                                          worker_ref, std::move(mono),
                                          sample_rate));
                     }];
    [engine prepare];
    NSError* error = nil;
    if (![engine startAndReturnError:&error]) {
      tap_state->active.store(false, std::memory_order_release);
      mic_tap_state_.reset();
      [input removeTapOnBus:0];
      if (from_recovery && ++mic_recovery_retries_ <= 2) {
        mic_config_restart_timer_.Start(
            FROM_HERE, base::Milliseconds(350),
            base::BindOnce(&MacCaptureBackend::RestartMicAfterConfigChange,
                           weak_factory_.GetWeakPtr()));
        return;
      }
      if (worker_) {
        audio_worker_->PostTask(
            FROM_HERE, base::BindOnce(&AudioWorkerState::StopMic, worker_));
      }
      mic_wanted_ = false;
      if (callbacks_.on_mic_changed) {
        callbacks_.on_mic_changed.Run(/*mic_enabled=*/false,
                                      /*mic_authorized=*/true,
                                      "The microphone couldn't start.");
      }
      return;
    }
    mic_engine_ = engine;
    mic_recovery_retries_ = 0;
    auto runner = ui_runner_;
    auto weak = weak_factory_.GetWeakPtr();
    mic_config_observer_ = [[NSNotificationCenter defaultCenter]
        addObserverForName:AVAudioEngineConfigurationChangeNotification
                    object:engine
                     queue:nil
                usingBlock:^(NSNotification* /*note*/) {
                  runner->PostTask(
                      FROM_HERE,
                      base::BindOnce(
                          &MacCaptureBackend::OnMicEngineConfigChanged, weak));
                }];
    if (!from_recovery && callbacks_.on_mic_changed) {
      callbacks_.on_mic_changed.Run(/*mic_enabled=*/true,
                                    /*mic_authorized=*/true, std::string());
    }
  }

  void OnMicEngineConfigChanged() {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_ || !mic_wanted_ || paused_.load(std::memory_order_relaxed)) {
      return;
    }
    mic_config_restart_timer_.Start(
        FROM_HERE, base::Milliseconds(150),
        base::BindOnce(&MacCaptureBackend::RestartMicAfterConfigChange,
                       weak_factory_.GetWeakPtr()));
  }

  void RestartMicAfterConfigChange() {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_ || !mic_wanted_ || paused_.load(std::memory_order_relaxed)) {
      return;
    }
    StartMicEngine(/*from_recovery=*/true);
  }

  void StopMicTapOnly() {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    mic_config_restart_timer_.Stop();
    if (mic_config_observer_) {
      [[NSNotificationCenter defaultCenter] removeObserver:mic_config_observer_];
      mic_config_observer_ = nil;
    }
    if (mic_tap_state_) {
      mic_tap_state_->active.store(false, std::memory_order_release);
      mic_tap_state_->level.store(0.0f, std::memory_order_relaxed);
      mic_tap_state_.reset();
    }
    if (mic_engine_) {
      [mic_engine_.inputNode removeTapOnBus:0];
      [mic_engine_ stop];
      mic_engine_ = nil;
    }
  }

  void StopMicCompletely() {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    StopMicTapOnly();
    if (worker_) {
      audio_worker_->PostTask(
          FROM_HERE, base::BindOnce(&AudioWorkerState::StopMic, worker_));
    }
  }

  void OnSpeechResult(const std::string& source,
                      const std::string& text,
                      bool is_final) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (!stopped_ && callbacks_.on_segment) {
      callbacks_.on_segment.Run(source, text, is_final);
    }
  }

  void OnTabSpeechError() {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_) {
      return;
    }
    if (stt_mode_ == SttMode::kBoth) {
      // pcm-bridge can continue even if Apple Speech failed.
      return;
    }
    if (callbacks_.on_fatal_error) {
      callbacks_.on_fatal_error.Run(
          "On-device Speech Recognition is unavailable. Check System Settings "
          "> Privacy & Security > Speech Recognition.");
    }
  }

  void OnMicSpeechError() {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_) {
      return;
    }
    if (stt_mode_ != SttMode::kBoth) {
      StopMicTapOnly();
      mic_wanted_ = false;
      if (callbacks_.on_mic_changed) {
        callbacks_.on_mic_changed.Run(
            /*mic_enabled=*/false, IsMicAuthorized(),
            "Microphone speech recognition stopped; continuing tab-only.");
      }
    }
  }

  void StartLoopbackDevice() {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_ || loopback_group_id_.is_empty()) {
      return;
    }
    if (loopback_device_) {
      loopback_device_->Stop();
      loopback_device_.reset();
    }
    auto ipc = std::make_unique<LoopbackAudioInputIPC>(loopback_group_id_);
    loopback_device_ = base::MakeRefCounted<media::AudioInputDevice>(
        std::move(ipc), media::AudioInputDevice::Purpose::kLoopback,
        media::AudioInputDevice::DeadStreamDetection::kDisabled);
    const media::AudioParameters params(
        media::AudioParameters::AUDIO_PCM_LOW_LATENCY,
        media::ChannelLayoutConfig::Mono(), kLoopbackSampleRate,
        kLoopbackFramesPerBuffer);
    loopback_device_->Initialize(params, this);
    loopback_device_->Start();
  }

  void OnLoopbackErrorOnUi(const std::string& message) {
    DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
    if (stopped_) {
      return;
    }
    // Retry once on cold Audio Service startup before surfacing a fatal error.
    if (!loopback_retried_ &&
        !loopback_received_audio_.load(std::memory_order_relaxed)) {
      loopback_retried_ = true;
      if (loopback_device_) {
        loopback_device_->Stop();
        loopback_device_.reset();
      }
      ui_runner_->PostDelayedTask(
          FROM_HERE,
          base::BindOnce(&MacCaptureBackend::StartLoopbackDevice,
                         weak_factory_.GetWeakPtr()),
          base::Milliseconds(250));
      return;
    }
    if (callbacks_.on_fatal_error) {
      callbacks_.on_fatal_error.Run(
          message.empty() ? "Tab audio capture stream disconnected." : message);
    }
  }

  struct MicTapState {
    std::atomic<bool> active{true};
    std::atomic<float> level{0.0f};
  };

  SEQUENCE_CHECKER(sequence_checker_);
  CaptureCallbacks callbacks_;
  scoped_refptr<base::SequencedTaskRunner> ui_runner_;
  scoped_refptr<base::SequencedTaskRunner> audio_worker_;
  std::shared_ptr<AudioBufferPool> buffer_pool_;
  std::string language_;
  SttMode stt_mode_ = SttMode::kAppleOnDevice;
  bool mic_wanted_ = false;
  bool stopped_ = false;
  bool loopback_retried_ = false;
  std::atomic<bool> loopback_received_audio_{false};
  base::UnguessableToken loopback_group_id_;
  std::atomic<bool> paused_{false};
  std::atomic<float> tab_level_{0.0f};
  std::shared_ptr<MicTapState> mic_tap_state_;

  base::ScopedClosureRunner capturer_keepalive_;
  scoped_refptr<media::AudioInputDevice> loopback_device_;
  std::shared_ptr<AudioWorkerState> worker_;
  AVAudioEngine* __strong mic_engine_ = nil;
  id __strong mic_config_observer_ = nil;
  base::OneShotTimer mic_config_restart_timer_;
  int mic_recovery_retries_ = 0;

  base::WeakPtr<MacCaptureBackend> weak_self_;
  base::WeakPtrFactory<MacCaptureBackend> weak_factory_{this};
};

}  // namespace

std::unique_ptr<CaptureBackend> CreatePlatformCaptureBackend(
    CaptureCallbacks callbacks) {
  return std::make_unique<MacCaptureBackend>(std::move(callbacks));
}

bool IsSpeechAuthorized() {
  return speech::GetAppleSpeechAuthStatus() ==
         speech::AppleSpeechAuthStatus::kAuthorized;
}

bool IsMicAuthorized() {
  return [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] ==
         AVAuthorizationStatusAuthorized;
}

std::string_view GetSpeechAuthStatusName() {
  switch (speech::GetAppleSpeechAuthStatus()) {
    case speech::AppleSpeechAuthStatus::kAuthorized:
      return "authorized";
    case speech::AppleSpeechAuthStatus::kDenied:
      return "denied";
    case speech::AppleSpeechAuthStatus::kRestricted:
      return "restricted";
    case speech::AppleSpeechAuthStatus::kNotDetermined:
      return "not-determined";
  }
  return "not-determined";
}

std::string_view GetMicAuthStatusName() {
  switch ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio]) {
    case AVAuthorizationStatusAuthorized:
      return "authorized";
    case AVAuthorizationStatusDenied:
      return "denied";
    case AVAuthorizationStatusRestricted:
      return "restricted";
    case AVAuthorizationStatusNotDetermined:
      return "not-determined";
  }
  return "not-determined";
}

bool IsOnDeviceSpeechSupported(const std::string& language) {
  return speech::SupportsOnDeviceAppleSpeech(language);
}

}  // namespace aux::audio_brain
