// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/speech/aux_apple_live_caption_recognizer.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/numerics/checked_math.h"
#include "media/base/limits.h"
#include "media/mojo/mojom/speech_recognition_result.h"
#include "mojo/public/cpp/bindings/message.h"

namespace speech {

AuxAppleLiveCaptionRecognizer::AuxAppleLiveCaptionRecognizer(
    mojo::PendingRemote<media::mojom::SpeechRecognitionRecognizerClient> client,
    media::mojom::SpeechRecognitionOptionsPtr options)
    : client_(std::move(client)) {
  std::string language = options && options->language.has_value()
                             ? *options->language
                             : "en-US";
  stream_ = std::make_unique<AuxAppleSpeechStream>(
      std::move(language),
      base::BindRepeating(&AuxAppleLiveCaptionRecognizer::Report,
                          weak_factory_.GetWeakPtr()),
      base::BindOnce(&AuxAppleLiveCaptionRecognizer::OnStreamError,
                     weak_factory_.GetWeakPtr()),
      base::BindOnce(&AuxAppleLiveCaptionRecognizer::OnStreamStopped,
                     weak_factory_.GetWeakPtr()));
  client_.set_disconnect_handler(base::BindOnce(&AuxAppleSpeechStream::Stop,
                                                base::Unretained(stream_.get())));
  stream_->Start();
}

AuxAppleLiveCaptionRecognizer::~AuxAppleLiveCaptionRecognizer() {
  stream_.reset();
}

void AuxAppleLiveCaptionRecognizer::SendAudioToSpeechRecognitionService(
    media::mojom::AudioDataS16Ptr buffer,
    std::optional<base::TimeDelta> /*media_start_pts*/) {
  size_t samples = 0;
  if (!buffer || buffer->channel_count <= 0 ||
      buffer->channel_count > media::limits::kMaxChannels ||
      buffer->sample_rate < media::limits::kMinSampleRate ||
      buffer->sample_rate > media::limits::kMaxSampleRate ||
      buffer->frame_count <= 0 ||
      buffer->frame_count > media::limits::kMaxSamplesPerPacket ||
      !base::CheckMul(buffer->frame_count, buffer->channel_count)
           .AssignIfValid(&samples) ||
      samples != buffer->data.size()) {
    mojo::ReportBadMessage("Invalid audio data received.");
    return;
  }
  stream_->AppendInt16Interleaved(buffer->data, buffer->frame_count,
                                  buffer->channel_count, buffer->sample_rate);
}

void AuxAppleLiveCaptionRecognizer::Report(const std::string& transcript,
                                           bool is_final) {
  if (!client_.is_bound()) {
    return;
  }
  client_->OnSpeechRecognitionRecognitionEvent(
      media::SpeechRecognitionResult(transcript, is_final),
      base::BindOnce(&AuxAppleLiveCaptionRecognizer::OnRecognitionEventHandled,
                     weak_factory_.GetWeakPtr()));
}

void AuxAppleLiveCaptionRecognizer::OnRecognitionEventHandled(
    bool continue_recognition) {
  if (stream_) {
    stream_->SetAcceptingAudio(continue_recognition);
  }
}

void AuxAppleLiveCaptionRecognizer::OnLanguageChanged(
    const std::string& language) {
  if (stream_) {
    stream_->SetLanguage(language);
  }
}

void AuxAppleLiveCaptionRecognizer::OnMaskOffensiveWordsChanged(
    bool /*mask_offensive_words*/) {
  // Speech has no masking option; its transcripts are what it heard.
}

void AuxAppleLiveCaptionRecognizer::MarkDone() {
  if (stream_) {
    stream_->MarkDone();
  }
}

void AuxAppleLiveCaptionRecognizer::UpdateRecognitionContext(
    const media::SpeechRecognitionRecognitionContext& /*recognition_context*/) {
}

void AuxAppleLiveCaptionRecognizer::OnStreamError() {
  if (client_.is_bound()) {
    client_->OnSpeechRecognitionError();
  }
}

void AuxAppleLiveCaptionRecognizer::OnStreamStopped() {
  if (client_.is_bound() && client_.is_connected()) {
    client_->OnSpeechRecognitionStopped();
  }
}

}  // namespace speech
