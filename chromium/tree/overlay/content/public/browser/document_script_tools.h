// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CONTENT_PUBLIC_BROWSER_DOCUMENT_SCRIPT_TOOLS_H_
#define CONTENT_PUBLIC_BROWSER_DOCUMENT_SCRIPT_TOOLS_H_

#include <optional>
#include <string>
#include <vector>

#include "base/functional/callback.h"
#include "content/common/content_export.h"

namespace content {

class WebContents;

// A script tool registered on a document via WebMCP. Missing annotations mean
// the tool is not read-only.
struct CONTENT_EXPORT DocumentScriptTool {
  DocumentScriptTool();
  DocumentScriptTool(DocumentScriptTool&&);
  DocumentScriptTool& operator=(DocumentScriptTool&&);
  ~DocumentScriptTool();

  std::string name;
  std::string description;
  std::optional<std::string> title;
  bool read_only = false;
  bool consequential = false;
};

CONTENT_EXPORT std::vector<DocumentScriptTool> ListDocumentScriptTools(
    WebContents* web_contents);

CONTENT_EXPORT void ExecuteDocumentScriptTool(
    WebContents* web_contents,
    const std::string& name,
    const std::string& input_arguments,
    base::OnceCallback<void(std::optional<std::string> result, bool success)>
        callback);

}  // namespace content

#endif  // CONTENT_PUBLIC_BROWSER_DOCUMENT_SCRIPT_TOOLS_H_
