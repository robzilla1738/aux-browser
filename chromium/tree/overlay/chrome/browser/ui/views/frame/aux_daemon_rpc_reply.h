// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#ifndef CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DAEMON_RPC_REPLY_H_
#define CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DAEMON_RPC_REPLY_H_

#include <optional>
#include <string>

#include "base/types/expected.h"
#include "base/values.h"

namespace aux {

// A daemon tRPC reply's result.data, or why there is none: the HTTP status
// and, when the daemon sent one, its tRPC error code and message.
base::expected<base::Value, std::string> ParseDaemonRpcReply(
    const std::optional<std::string>& body,
    int status);

}  // namespace aux

#endif  // CHROME_BROWSER_UI_VIEWS_FRAME_AUX_DAEMON_RPC_REPLY_H_
