// Copyright 2026 The Aux Authors. BSD-3-Clause.
#ifndef THIRD_PARTY_BLINK_PUBLIC_COMMON_INPUT_NATIVE_MOUSE_LINK_CAPTURE_H_
#define THIRD_PARTY_BLINK_PUBLIC_COMMON_INPUT_NATIVE_MOUSE_LINK_CAPTURE_H_
#include <optional>
#include <string>

#include "base/memory/raw_ptr.h"
#include "base/unguessable_token.h"
#include "third_party/blink/public/common/common_export.h"
#include "third_party/blink/public/common/tokens/tokens.h"
namespace blink {
struct BLINK_COMMON_EXPORT NativeMouseLinkObservation {
  NativeMouseLinkObservation(base::UnguessableToken nonce,
                             DocumentToken document,
                             std::string href);
  NativeMouseLinkObservation(const NativeMouseLinkObservation&);
  NativeMouseLinkObservation(NativeMouseLinkObservation&&);
  NativeMouseLinkObservation& operator=(const NativeMouseLinkObservation&);
  NativeMouseLinkObservation& operator=(NativeMouseLinkObservation&&);
  ~NativeMouseLinkObservation();
  base::UnguessableToken nonce;
  DocumentToken document;
  std::string href;
};
// Main-thread input-dispatch stack only. No JS endpoint can create a capture or
// nonce; nested input restores its original enclosing capture on retirement.
class BLINK_COMMON_EXPORT NativeMouseLinkCapture final {
 public:
  explicit NativeMouseLinkCapture(base::UnguessableToken browser_nonce);
  ~NativeMouseLinkCapture();
  NativeMouseLinkCapture(const NativeMouseLinkCapture&) = delete;
  NativeMouseLinkCapture& operator=(const NativeMouseLinkCapture&) = delete;
  static std::optional<NativeMouseLinkObservation> CurrentObservation();
  static void Record(DocumentToken original_document, std::string actual_href);
  std::optional<NativeMouseLinkObservation> Take();

 private:
  static thread_local NativeMouseLinkCapture* current_;
  raw_ptr<NativeMouseLinkCapture> previous_;
  const base::UnguessableToken nonce_;
  std::optional<NativeMouseLinkObservation> observed_;
};
}  // namespace blink
#endif
