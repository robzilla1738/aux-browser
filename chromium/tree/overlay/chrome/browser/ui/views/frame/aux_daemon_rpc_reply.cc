// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#include "chrome/browser/ui/views/frame/aux_daemon_rpc_reply.h"

#include "base/json/json_reader.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"

namespace aux {

namespace {
// Enough for a daemon error message; a CLI reply stays well under its limit.
constexpr size_t kMessageBytes = 512;
}  // namespace

base::expected<base::Value, std::string> ParseDaemonRpcReply(
    const std::optional<std::string>& body,
    int status) {
  if (!body)
    return base::unexpected(
        base::StrCat({"no response (status ", base::NumberToString(status), ")"}));
  auto reply = base::JSONReader::ReadDict(*body, base::JSON_PARSE_RFC);
  if (status == 200) {
    const auto* result = reply ? reply->FindDict("result") : nullptr;
    if (const auto* data = result ? result->Find("data") : nullptr)
      return data->Clone();
    return base::unexpected("HTTP 200 without result data");
  }
  std::string reason = base::StrCat({"HTTP ", base::NumberToString(status)});
  const auto* error = reply ? reply->FindDict("error") : nullptr;
  const auto* data = error ? error->FindDict("data") : nullptr;
  if (const auto* code = data ? data->FindString("code") : nullptr)
    base::StrAppend(&reason, {" ", *code});
  if (const auto* message = error ? error->FindString("message") : nullptr;
      message && !message->empty()) {
    base::StrAppend(&reason,
                    {": ", base::TruncateUTF8ToByteSize(*message, kMessageBytes)});
  }
  return base::unexpected(std::move(reason));
}

}  // namespace aux
