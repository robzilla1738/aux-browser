// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_ELEMENT_PICKER_EVENT_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_ELEMENT_PICKER_EVENT_H_

#include <string>

class Profile;

namespace aux {
enum class ElementPickerOp {
  kStart,
  kStop,
  kEvidence,
  kPreview,
  kServer,
  kTerminal,
  kProject,
  kSiteStudio,
  kZap,
};
// UI thread. Tells the Agent extension to run a page action on
// the page in `tab_id` for the chat in `chat_tab_id` (OC-07), as
// auxBrowserPreferences.onElementPickerRequested({op, tabId, chatTabId}).
// Zap also requires the extension document id of the clicked frame.
// Both ids are extension tab ids. False when the profile has no event router
// or an id is negative; nothing is sent then.
bool DispatchElementPickerRequest(Profile* profile,
                                  ElementPickerOp op,
                                  int tab_id,
                                  int chat_tab_id,
                                  const std::string& evidence = {},
                                  const std::string& document_id = {});
}  // namespace aux

#endif  // CHROME_BROWSER_EXTENSIONS_API_AUX_BROWSER_PREFERENCES_AUX_ELEMENT_PICKER_EVENT_H_
