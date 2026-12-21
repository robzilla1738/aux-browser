// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_preferences/aux_element_picker_event.h"

#include <memory>
#include <utility>

#include "base/values.h"
#include "chrome/browser/aux/component_bootstrap.h"
#include "chrome/browser/profiles/profile.h"
#include "extensions/browser/event_router.h"
#include "extensions/browser/extension_event_histogram_value.h"

namespace aux {
bool DispatchElementPickerRequest(Profile* profile,
                                  ElementPickerOp op,
                                  int tab_id,
                                  int chat_tab_id,
                                  const std::string& evidence,
                                  const std::string& document_id) {
  auto* router = profile ? extensions::EventRouter::Get(profile) : nullptr;
  if (!router || tab_id < 0 || chat_tab_id < 0) {
    return false;
  }
  base::ListValue args;
  base::DictValue request;
  request.Set("tabId", tab_id);
  request.Set("chatTabId", chat_tab_id);
  switch (op) {
    case ElementPickerOp::kStart:
      request.Set("op", "start");
      break;
    case ElementPickerOp::kStop:
      request.Set("op", "stop");
      break;
    case ElementPickerOp::kEvidence:
      request.Set("op", "evidence");
      request.Set("evidence", evidence);
      break;
    case ElementPickerOp::kPreview:
      request.Set("op", "preview");
      break;
    case ElementPickerOp::kServer:
      request.Set("op", "server");
      break;
    case ElementPickerOp::kTerminal:
      request.Set("op", "terminal");
      break;
    case ElementPickerOp::kSiteStudio:
      request.Set("op", "siteStudio");
      break;
    case ElementPickerOp::kZap:
      if (document_id.empty()) {
        return false;
      }
      request.Set("op", "zap");
      request.Set("documentId", document_id);
      break;
    case ElementPickerOp::kProject:
      request.Set("op", "project");
      break;
  }
  args.Append(std::move(request));
  // Only the Agent extension hears it; it decides whether the page may be
  // picked.
  router->DispatchEventToExtension(
      kAgentExtensionId,
      std::make_unique<extensions::Event>(
          extensions::events::AUXBROWSERPREFERENCES_ONELEMENTPICKERREQUESTED,
          "auxBrowserPreferences.onElementPickerRequested",
          base::MakeRefCounted<extensions::EventArgs>(std::move(args)),
          profile));
  return true;
}
}  // namespace aux
