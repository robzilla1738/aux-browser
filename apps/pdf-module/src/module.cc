// Copyright Aux Authors. Licensed under the Apache License, Version 2.0.
#include "document.h"

#include <unistd.h>

#include <cstdint>
#include <exception>
#include <mutex>

namespace aux::pdf {
namespace {

// A request waiting for PDFium already owns a place in the queue. Closing
// admission is non-blocking and lets every admitted request finish.
struct Engine {
  const pid_t owner = getpid();
  std::mutex admission;
  std::mutex pdfium;
  bool closed = false;
  bool initialized = false;
  uint64_t pending = 0;

  // With admission locked. The library goes only once closed and drained.
  void shutdown() {
    if (closed && !pending && initialized) {
      FPDF_DestroyLibrary();
      initialized = false;
    }
  }
};

// Never destroyed: native shutdown can outlive static destructors, and a
// retained call may still hold these mutexes.
Engine& engine() {
  static auto* instance = new Engine;
  return *instance;
}
thread_local bool inside = false;

class Admission {
 public:
  Admission() {
    if (inside)
      throw std::runtime_error("PDF operation is already active on this thread");
    if (getpid() != engine().owner)
      throw std::runtime_error("Native PDF admission is closed");
    std::lock_guard guard(engine().admission);
    if (engine().closed)
      throw std::runtime_error("Native PDF admission is closed");
    ++engine().pending;
    inside = true;
  }
  ~Admission() {
    inside = false;
    std::lock_guard guard(engine().admission);
    --engine().pending;
    engine().shutdown();
  }
  Admission(const Admission&) = delete;
  Admission& operator=(const Admission&) = delete;
};

template <Value (*Run)(Value)>
napi_value Invoke(napi_env env, napi_callback_info info) {
  try {
    size_t count = 1;
    napi_value input;
    Check(napi_get_cb_info(env, info, &count, &input, nullptr, nullptr));
    if (!count) {
      napi_throw_type_error(env, nullptr, "PDF operation requires an input object");
      return nullptr;
    }
    Admission admission;
    std::lock_guard lock(engine().pdfium);
    if (!engine().initialized) {
      FPDF_InitLibrary();
      engine().initialized = true;
    }
    return Run(Value(env, input)).raw();
  } catch (const std::exception& error) {
    bool pending = false;
    napi_is_exception_pending(env, &pending);
    if (!pending)
      napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}

}  // namespace

extern "C" NAPI_MODULE_EXPORT uint64_t AuxPdfPendingOperations() {
  if (getpid() != engine().owner)
    return UINT64_MAX;
  std::lock_guard guard(engine().admission);
  return engine().pending;
}

extern "C" NAPI_MODULE_EXPORT int32_t AuxPdfCloseAdmissionAndDrain() {
  if (getpid() != engine().owner)
    return -1;
  std::lock_guard guard(engine().admission);
  engine().closed = true;
  engine().shutdown();
  return engine().pending ? 1 : 0;
}

NAPI_MODULE_INIT() {
  struct Method {
    const char* name;
    napi_callback callback;
  };
  static constexpr Method kMethods[] = {
      {"extractText", Invoke<ExtractText>}, {"merge", Invoke<Merge>},
      {"rotate", Invoke<Rotate>}, {"split", Invoke<Split>},
      {"getFormFields", Invoke<GetFormFields>}, {"renderPages", Invoke<RenderPages>},
      {"fillFormFields", Invoke<FillFormFields>}};
  napi_value pdf;
  if (napi_create_object(env, &pdf) != napi_ok)
    return nullptr;
  for (const auto& method : kMethods) {
    napi_value fn;
    if (napi_create_function(env, method.name, NAPI_AUTO_LENGTH, method.callback,
                             nullptr, &fn) != napi_ok ||
        napi_set_named_property(env, pdf, method.name, fn) != napi_ok)
      return nullptr;
  }
  return napi_set_named_property(env, exports, "pdf", pdf) == napi_ok ? exports : nullptr;
}

}  // namespace aux::pdf
