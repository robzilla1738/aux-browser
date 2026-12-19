// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_UI_WEBUI_EXTENSIONS_AUX_EXTENSION_IMPORT_H_
#define CHROME_BROWSER_UI_WEBUI_EXTENSIONS_AUX_EXTENSION_IMPORT_H_

#include <memory>

#include "chrome/browser/ui/webui/extensions/aux_extension_import.mojom.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"

namespace content {
class WebUI;
}  // namespace content

namespace extensions {
std::unique_ptr<mojom::LocalExtensionImporter> CreateAuxExtensionImportHandler(
    content::WebUI* web_ui,
    mojo::PendingReceiver<mojom::LocalExtensionImporter> receiver);
}  // namespace extensions

#endif  // CHROME_BROWSER_UI_WEBUI_EXTENSIONS_AUX_EXTENSION_IMPORT_H_
