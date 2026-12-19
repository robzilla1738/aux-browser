// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_AUX_ACTOR_APC_REDACTION_H_
#define CHROME_BROWSER_AUX_ACTOR_APC_REDACTION_H_

#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"

namespace optimization_guide::proto {
class AnnotatedPageContent;
class ContentNode;
}  // namespace optimization_guide::proto

namespace aux::actor {

// AuxActor refs: "<documentIdentifier>:<domNodeId>", built by the daemon from
// the APC and parsed back here.
struct Ref {
  std::string document_identifier;
  int dom_node_id = 0;
};
std::string MakeRef(std::string_view document_identifier, int dom_node_id);
std::optional<Ref> ParseRef(std::string_view ref);

struct Redaction {
  std::string ref;
  // "password" or "otp".
  std::string reason;
};

// Redacts `apc` in place before it leaves the browser:
// - every text-entry control and <select> loses its child nodes (its internal
//   editor repeats the value);
// - a control APC marked as a password or one-time code, and a password field
//   APC didn't mark, has its value blanked and its option labels, values and
//   selection cleared, and is returned;
// - a frame that had something blanked loses its selected text.
// Card numbers are read as the page shows them.
std::vector<Redaction> Redact(optimization_guide::proto::AnnotatedPageContent& apc);

// The node `ref` names, searching the main frame, iframes and popup.
const optimization_guide::proto::ContentNode* FindNode(
    const optimization_guide::proto::AnnotatedPageContent& apc,
    const Ref& ref);

// A form control's state for readBack, from an already redacted APC. An editable
// node (contenteditable) reads as its text.
struct ControlState {
  std::string value;
  bool redacted = false;
  std::optional<bool> checked;
};
std::optional<ControlState> ReadControl(
    const optimization_guide::proto::AnnotatedPageContent& apc,
    const Ref& ref);

// The ARIA states the node `ref` names sets, for readBack: any element, not
// just a form control. `mixed` is aria-checked or aria-pressed "mixed", which
// leaves that state unset.
struct AriaStates {
  std::optional<bool> checked;
  std::optional<bool> pressed;
  std::optional<bool> selected;
  std::optional<bool> expanded;
  bool mixed = false;
};
AriaStates ReadAria(const optimization_guide::proto::AnnotatedPageContent& apc,
                    const Ref& ref);

// An enclosing row, form or dialog around a control, as render.mjs collects it.
struct TargetScope {
  std::string role;
  std::string text;
  // A stable label or first nonempty row cell, independent of other columns.
  std::string anchor;
};

// A control as the daemon renders it (vendor/aux-daemon/computer/render.mjs):
// its role ("button", "textbox", "checkbox", "link", an ARIA role...), its
// accessible name (a <label>, aria-label, its own text, or its placeholder),
// and its enclosing scopes (row, form, dialog) within the same document.
struct TargetInfo {
  TargetInfo();
  TargetInfo(std::string role,
             std::string name,
             std::vector<TargetScope> scopes = {});
  TargetInfo(const TargetInfo&);
  TargetInfo(TargetInfo&&);
  TargetInfo& operator=(const TargetInfo&);
  TargetInfo& operator=(TargetInfo&&);
  ~TargetInfo();

  std::string role;
  std::string name;
  std::vector<TargetScope> scopes;
};
// Every actionable node of `apc` by ref, main frame, iframes and popup.
std::map<std::string, TargetInfo> DescribeTargets(
    const optimization_guide::proto::AnnotatedPageContent& apc);
// Whether `info` is the control `role`, `name` and optional enclosing
// `scope_role`/`scope_text` describe, compared as the daemon does: case and
// runs of white space folded; an empty `role`, `name` or scope field matches
// any; `scope_text` matches any enclosing scope of `scope_role` whose text
// contains it.
bool Matches(const TargetInfo& info,
             std::string_view role,
             std::string_view name,
             std::string_view scope_role = {},
             std::string_view scope_text = {});
// The ref of the one control in the original document that matches, or
// nullopt when none or several do.
std::optional<std::string> FindUnique(
    const std::map<std::string, TargetInfo>& targets,
    std::string_view document,
    std::string_view role,
    std::string_view name,
    std::string_view scope_role = {},
    std::string_view scope_text = {});

// Keeps only what is on screen: nodes with a visible box, their ancestors and
// what they contain. The main frame, iframes and popup alike.
void KeepViewport(optimization_guide::proto::AnnotatedPageContent& apc);

// Lowercase SHA-256 hex digest of a serialized (optionally viewport-scoped)
// redacted APC payload, used to compare observations without retaining or
// retransmitting full serialized protobufs.
std::string ContentHashHex(std::string_view serialized_apc);

// Where a box of the APC lands on a picture of the viewport. APC geometry is
// in Blink space, the viewport's device pixels (`viewport` DIPs times
// `device_scale`: 2 on a retina screen), while the picture is `picture` pixels
// (the viewport's DIPs when nothing was trimmed). The box is scaled by their
// ratio, outward, as Chromium places its own redaction boxes
// (PageContextFetcher::RedactAndEncodeScreenshotIfNeeded).
gfx::Rect BoxOnPicture(const gfx::Rect& box,
                       const gfx::Size& viewport,
                       float device_scale,
                       const gfx::Size& picture);

}  // namespace aux::actor

#endif  // CHROME_BROWSER_AUX_ACTOR_APC_REDACTION_H_
