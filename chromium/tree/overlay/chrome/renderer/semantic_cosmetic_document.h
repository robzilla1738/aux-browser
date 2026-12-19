// Copyright 2026 The Aux Authors. BSD-3-Clause.
#ifndef CHROME_RENDERER_SEMANTIC_COSMETIC_DOCUMENT_H_
#define CHROME_RENDERER_SEMANTIC_COSMETIC_DOCUMENT_H_
#include <map>
#include <string>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "third_party/blink/public/platform/web_string.h"
namespace blink {
class WebLocalFrame;
}
namespace chrome {
// One actual committed document/generation. Weak V8 bindings cannot adopt a
// later document or generation when this capsule is retired or replaced.
class SemanticCosmeticDocument final {
 public:
  using Current = base::RepeatingCallback<bool()>;
  SemanticCosmeticDocument(blink::WebLocalFrame* frame,
                           Current original_current);
  ~SemanticCosmeticDocument();
  SemanticCosmeticDocument(const SemanticCosmeticDocument&) = delete;
  SemanticCosmeticDocument& operator=(const SemanticCosmeticDocument&) = delete;
  bool Install(const std::string& original_receipt);
  bool AddGenericCSS(const std::string& css);

 private:
  bool IsCurrent() const;
  bool AddStyle(const std::string& css);
  void ClearStyles();
  const raw_ptr<blink::WebLocalFrame> frame_;
  Current original_current_;
  std::map<std::string, blink::WebString> style_keys_;
  size_t style_bytes_ = 0;
  base::WeakPtrFactory<SemanticCosmeticDocument> weak_factory_{this};
};
}  // namespace chrome
#endif
