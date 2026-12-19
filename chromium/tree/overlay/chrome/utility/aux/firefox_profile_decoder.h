// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_UTILITY_AUX_FIREFOX_PROFILE_DECODER_H_
#define CHROME_UTILITY_AUX_FIREFOX_PROFILE_DECODER_H_
#include <optional>
#include "base/files/file.h"
#include "mojo/public/cpp/base/big_buffer.h"
#include "chrome/common/importer/aux_firefox_profile.mojom.h"
#include "mojo/public/cpp/bindings/receiver.h"
namespace aux {
class FirefoxProfileDecoder final : public chrome::mojom::AuxFirefoxProfileDecoder {
 public:
  explicit FirefoxProfileDecoder(mojo::PendingReceiver<chrome::mojom::AuxFirefoxProfileDecoder> receiver);
  ~FirefoxProfileDecoder() override;
  void Decode(base::File database, base::File wal,
      base::File journal, std::optional<mojo_base::BigBuffer> session,
      bool history, bool bookmarks, bool tabs, DecodeCallback callback) override;
 private:
  mojo::Receiver<chrome::mojom::AuxFirefoxProfileDecoder> receiver_;
};
}  // namespace aux
#endif
