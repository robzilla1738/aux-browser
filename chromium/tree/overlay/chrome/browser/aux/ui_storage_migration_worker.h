// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_UI_STORAGE_MIGRATION_WORKER_H_
#define CHROME_BROWSER_AUX_UI_STORAGE_MIGRATION_WORKER_H_

#include <string>

class ExtensionFunction;
namespace aux {
// The extension worker still answers a migration's control events.
// No migration runs, so no reply is ever awaited: each is refused (false).
bool AcceptUiStorageMigrationWorkerReply(ExtensionFunction& sender,
                                         const std::string& request_id,
                                         const std::string& operation,
                                         const std::string& result_json);
}  // namespace aux
#endif  // CHROME_BROWSER_AUX_UI_STORAGE_MIGRATION_WORKER_H_
