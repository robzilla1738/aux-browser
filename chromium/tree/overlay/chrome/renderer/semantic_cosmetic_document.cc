// Copyright 2026 The Aux Authors. BSD-3-Clause.
#include "chrome/renderer/semantic_cosmetic_document.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "chrome/common/aux_semantic_filter_resources.h"
#include "chrome/common/chrome_isolated_world_ids.h"
#include "gin/converter.h"
#include "gin/function_template.h"
#include "third_party/blink/public/platform/scheduler/web_agent_group_scheduler.h"
#include "third_party/blink/public/web/web_css_origin.h"
#include "third_party/blink/public/web/web_document.h"
#include "third_party/blink/public/web/web_local_frame.h"
#include "third_party/blink/public/web/web_script_source.h"
#include "v8/include/v8-context.h"
#include "v8/include/v8-function.h"
#include "v8/include/v8-microtask-queue.h"
#include "v8/include/v8-object.h"
namespace chrome {
SemanticCosmeticDocument::SemanticCosmeticDocument(blink::WebLocalFrame* frame,
                                                   Current original_current)
    : frame_(frame), original_current_(std::move(original_current)) {}
SemanticCosmeticDocument::~SemanticCosmeticDocument() {
  ClearStyles();
}
bool SemanticCosmeticDocument::IsCurrent() const {
  return frame_ && original_current_ && original_current_.Run();
}
bool SemanticCosmeticDocument::AddStyle(const std::string& css) {
  if (IsCurrent() && style_keys_.contains(css)) {
    return true;
  }
  if (!IsCurrent() || css.empty() || css.find('\0') != std::string::npos ||
      css.size() > 4 * 1024 * 1024 - style_bytes_ ||
      style_keys_.size() >= 4096) {
    return false;
  }
  const auto key = frame_->GetDocument().InsertStyleSheet(
      blink::WebString::FromUtf8(css), nullptr, blink::WebCssOrigin::kUser,
      blink::BackForwardCacheAware::kAllow);
  if (!IsCurrent()) {
    return false;
  }
  style_keys_.emplace(css, key);
  style_bytes_ += css.size();
  return true;
}
bool SemanticCosmeticDocument::AddGenericCSS(const std::string& css) {
  return css.empty() ? IsCurrent() : AddStyle(css);
}
void SemanticCosmeticDocument::ClearStyles() {
  if (IsCurrent()) {
    for (const auto& entry : style_keys_) {
      frame_->GetDocument().RemoveInsertedStyleSheet(
          entry.second, blink::WebCssOrigin::kUser);
    }
  }
  style_keys_.clear();
  style_bytes_ = 0;
}
bool SemanticCosmeticDocument::Install(const std::string& original_receipt) {
  if (!IsCurrent() || original_receipt.size() > 4 * 1024 * 1024) {
    return false;
  }
  const auto parsed =
      base::JSONReader::ReadDict(original_receipt, base::JSON_PARSE_RFC);
  const auto canonical = parsed ? base::WriteJson(*parsed) : std::nullopt;
  if (!canonical) {
    return false;
  }
  const auto weak = weak_factory_.GetWeakPtr();
  auto* isolate = frame_->GetAgentGroupScheduler()->Isolate();
  v8::HandleScope handles(isolate);
  auto global = frame_->ExecuteScriptInIsolatedWorldAndReturnValue(
      ISOLATED_WORLD_ID_AUX_CONTENT_FILTER,
      blink::WebScriptSource(blink::WebString::FromUtf8("globalThis")),
      blink::BackForwardCacheAware::kAllow);
  if (!weak || !IsCurrent() || global.IsEmpty() || !global->IsObject()) {
    return false;
  }
  const auto context = global.As<v8::Object>()->GetCreationContextChecked();
  v8::MicrotasksScope microtasks(isolate, context->GetMicrotaskQueue(),
                                 v8::MicrotasksScope::kDoNotRunMicrotasks);
  v8::Context::Scope scope(context);
  const auto object = v8::Object::New(isolate);
  const auto bind = [&](const char* name, auto callback) {
    v8::Local<v8::Function> function;
    return gin::CreateFunctionTemplate(isolate, std::move(callback))
               ->GetFunction(context)
               .ToLocal(&function) &&
           object->Set(context, gin::StringToSymbol(isolate, name), function)
               .FromMaybe(false);
  };
  if (!bind("current", base::BindRepeating(
                           [](base::WeakPtr<SemanticCosmeticDocument> owner) {
                             return owner && owner->IsCurrent();
                           },
                           weak)) ||
      !bind("addStyle", base::BindRepeating(
                            [](base::WeakPtr<SemanticCosmeticDocument> owner,
                               const std::string& css) {
                              return owner && owner->AddStyle(css);
                            },
                            weak)) ||
      !bind("clearStyles",
            base::BindRepeating(
                [](base::WeakPtr<SemanticCosmeticDocument> owner) {
                  if (owner) {
                    owner->ClearStyles();
                  }
                },
                weak)) ||
      !object->SetIntegrityLevel(context, v8::IntegrityLevel::kFrozen)
           .FromMaybe(false) ||
      !context->Global()
           ->Set(context,
                 gin::StringToSymbol(isolate, "__auxNativeSemanticDocument"),
                 object)
           .FromMaybe(false)) {
    return false;
  }
  if (!weak || !IsCurrent()) {
    return false;
  }
  const std::string source =
      std::string(aux::kSemanticProceduralInterpreter) +
      "\n(()=>{globalThis.__auxNativeSemanticCosmetics.install(" + *canonical +
      ");return true})();";
  const auto result = frame_->ExecuteScriptInIsolatedWorldAndReturnValue(
      ISOLATED_WORLD_ID_AUX_CONTENT_FILTER,
      blink::WebScriptSource(blink::WebString::FromUtf8(source)),
      blink::BackForwardCacheAware::kAllow);
  return weak && IsCurrent() && !result.IsEmpty() && result->IsTrue();
}
}  // namespace chrome
