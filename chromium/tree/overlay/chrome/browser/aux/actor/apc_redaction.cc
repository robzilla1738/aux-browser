// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/apc_redaction.h"

#include <algorithm>

#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "components/optimization_guide/proto/features/common_quality_data.pb.h"
#include "crypto/hash.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/gfx/geometry/size_conversions.h"

namespace aux::actor {
namespace {

namespace proto = optimization_guide::proto;

bool IsRedacted(proto::RedactionDecision decision) {
  switch (decision) {
    case proto::REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD:
    case proto::REDACTION_DECISION_REDACTED_CUSTOM_PASSWORD_CSS:
    case proto::REDACTION_DECISION_REDACTED_CUSTOM_PASSWORD_JS:
    case proto::REDACTION_DECISION_REDACTED_IS_OTP:
      return true;
    default:
      return false;
  }
}

std::optional<std::string_view> ReasonFor(const proto::FormControlData& data) {
  switch (data.redaction_decision()) {
    case proto::REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD:
    case proto::REDACTION_DECISION_REDACTED_CUSTOM_PASSWORD_CSS:
    case proto::REDACTION_DECISION_REDACTED_CUSTOM_PASSWORD_JS:
      return "password";
    case proto::REDACTION_DECISION_REDACTED_IS_OTP:
      return "otp";
    default:
      break;
  }
  // Card numbers are read as the page shows them: the agent
  // acts for the owner, whose card it is. Before, a card field, a card
  // number in any field or option, and one in the page's text were blanked
  // or read as "[card]".
  // A password field APC didn't mark still holds a password.
  if (data.form_control_type() == proto::FORM_CONTROL_TYPE_INPUT_PASSWORD &&
      !data.field_value().empty()) {
    return "password";
  }
  return std::nullopt;
}

// Controls whose child nodes only repeat their value.
bool HoldsValue(proto::FormControlType type) {
  switch (type) {
    case proto::FORM_CONTROL_TYPE_INPUT_EMAIL:
    case proto::FORM_CONTROL_TYPE_INPUT_MONTH:
    case proto::FORM_CONTROL_TYPE_INPUT_NUMBER:
    case proto::FORM_CONTROL_TYPE_INPUT_PASSWORD:
    case proto::FORM_CONTROL_TYPE_INPUT_SEARCH:
    case proto::FORM_CONTROL_TYPE_INPUT_TELEPHONE:
    case proto::FORM_CONTROL_TYPE_INPUT_TEXT:
    case proto::FORM_CONTROL_TYPE_INPUT_URL:
    case proto::FORM_CONTROL_TYPE_SELECT_ONE:
    case proto::FORM_CONTROL_TYPE_SELECT_MULTIPLE:
    case proto::FORM_CONTROL_TYPE_TEXT_AREA:
      return true;
    default:
      return false;
  }
}

void ClearSelection(proto::FrameData& frame) {
  if (frame.has_frame_interaction_info() &&
      frame.frame_interaction_info().has_selection()) {
    frame.mutable_frame_interaction_info()
        ->mutable_selection()
        ->clear_selected_text();
  }
}

// Redacts `node` and its subtree in document `document`. Sets `redacted` when
// a control there was blanked.
void Visit(proto::ContentNode& node,
           const std::string& document,
           bool& redacted,
           std::vector<Redaction>& out) {
  proto::ContentAttributes& attributes = *node.mutable_content_attributes();
  if (attributes.has_form_control_data()) {
    proto::FormControlData& data = *attributes.mutable_form_control_data();
    const std::optional<std::string_view> reason = ReasonFor(data);
    if (reason) {
      data.set_field_value(std::string());
      for (proto::SelectOption& option : *data.mutable_select_options()) {
        option.set_is_selected(false);
        option.clear_value();
        option.clear_text();
      }
      if (!IsRedacted(data.redaction_decision())) {
        data.set_redaction_decision(
            proto::REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD);
      }
      out.push_back(
          {MakeRef(document, attributes.common_ancestor_dom_node_id()),
           std::string(*reason)});
      redacted = true;
    }
    if (HoldsValue(data.form_control_type()) ||
        (reason &&
         data.form_control_type() == proto::FORM_CONTROL_TYPE_CONTENT_EDITABLE)) {
      node.clear_children_nodes();
      return;
    }
  }
  if (attributes.has_iframe_data() &&
      attributes.iframe_data().has_frame_data()) {
    proto::FrameData& frame =
        *attributes.mutable_iframe_data()->mutable_frame_data();
    const std::string child_document =
        frame.document_identifier().serialized_token();
    bool child_redacted = false;
    for (proto::ContentNode& child : *node.mutable_children_nodes()) {
      Visit(child, child_document, child_redacted, out);
    }
    if (child_redacted) {
      ClearSelection(frame);
    }
    return;
  }
  for (proto::ContentNode& child : *node.mutable_children_nodes()) {
    Visit(child, document, redacted, out);
  }
}

const proto::ContentNode* Find(const proto::ContentNode& node,
                               const std::string& document,
                               const Ref& ref) {
  const proto::ContentAttributes& attributes = node.content_attributes();
  if (document == ref.document_identifier &&
      attributes.common_ancestor_dom_node_id() == ref.dom_node_id) {
    return &node;
  }
  const std::string* child_document = &document;
  if (attributes.has_iframe_data() &&
      attributes.iframe_data().has_frame_data()) {
    child_document = &attributes.iframe_data()
                          .frame_data()
                          .document_identifier()
                          .serialized_token();
  }
  for (const proto::ContentNode& child : node.children_nodes()) {
    if (const proto::ContentNode* found = Find(child, *child_document, ref)) {
      return found;
    }
  }
  return nullptr;
}

// The node's text, as render.mjs textOf: its own and its descendants' text,
// not inside another control or a frame, white space folded, cut at `limit`.
void CollectText(const proto::ContentNode& node,
                 const proto::ContentNode& top,
                 size_t limit,
                 std::string& text) {
  if (text.size() > limit) {
    return;
  }
  const proto::ContentAttributes& a = node.content_attributes();
  if (&node != &top && (a.has_form_control_data() || a.has_iframe_data())) {
    return;
  }
  if (a.has_text_data() && !a.text_data().text_content().empty()) {
    text += a.text_data().text_content();
    text += ' ';
  }
  for (const proto::ContentNode& child : node.children_nodes()) {
    CollectText(child, top, limit, text);
  }
}

std::string Fold(std::string_view text) {
  std::string out;
  bool space = false;
  for (char c : text) {
    if (base::IsAsciiWhitespace(c)) {
      space = !out.empty();
      continue;
    }
    if (space) {
      out += ' ';
      space = false;
    }
    out += base::ToLowerASCII(c);
  }
  return out;
}

std::string TextOf(const proto::ContentNode& node, size_t limit) {
  std::string text;
  CollectText(node, node, limit, text);
  std::string folded;
  bool space = false;
  for (char c : text) {
    if (base::IsAsciiWhitespace(c)) {
      space = !folded.empty();
      continue;
    }
    if (space) {
      folded += ' ';
      space = false;
    }
    folded += c;
  }
  if (folded.size() > limit) {
    folded.resize(limit);
    // Not mid-character.
    while (!folded.empty() && (folded.back() & 0xC0) == 0x80) {
      folded.pop_back();
    }
    if (!folded.empty() && (folded.back() & 0x80)) {
      folded.pop_back();
    }
  }
  return folded;
}

// An editor's text as its text nodes hold it, joined as they are.
void CollectRawText(const proto::ContentNode& node, std::string& text) {
  const proto::ContentAttributes& a = node.content_attributes();
  if (a.has_text_data()) {
    text += a.text_data().text_content();
  }
  for (const proto::ContentNode& child : node.children_nodes()) {
    CollectRawText(child, text);
  }
}

std::string RawText(const proto::ContentNode& node) {
  std::string text;
  CollectRawText(node, text);
  return std::string(base::TrimWhitespaceASCII(text, base::TRIM_ALL));
}

std::string_view Strip(std::string_view name, std::string_view prefix) {
  return base::StartsWith(name, prefix) ? name.substr(prefix.size()) : name;
}

// The control roles render.mjs gives form controls.
std::string_view ControlRole(std::string_view type) {
  static constexpr std::pair<std::string_view, std::string_view> kRoles[] = {
      {"INPUT_TEXT", "textbox"},       {"INPUT_EMAIL", "textbox"},
      {"INPUT_TELEPHONE", "textbox"},  {"INPUT_URL", "textbox"},
      {"INPUT_SEARCH", "searchbox"},   {"INPUT_PASSWORD", "password"},
      {"INPUT_NUMBER", "spinbutton"},  {"TEXT_AREA", "textbox"},
      {"CONTENT_EDITABLE", "textbox"}, {"SELECT_ONE", "combobox"},
      {"SELECT_MULTIPLE", "listbox"},  {"INPUT_CHECKBOX", "checkbox"},
      {"INPUT_RADIO", "radio"},        {"INPUT_RANGE", "slider"},
      {"INPUT_FILE", "file"},          {"BUTTON_BUTTON", "button"},
      {"BUTTON_SUBMIT", "button"},     {"BUTTON_RESET", "button"},
      {"BUTTON_POPOVER", "button"},    {"INPUT_BUTTON", "button"},
      {"INPUT_SUBMIT", "button"},      {"INPUT_RESET", "button"},
      {"INPUT_IMAGE", "button"},
  };
  for (const auto& [from, to] : kRoles) {
    if (from == type) {
      return to;
    }
  }
  return {};
}

bool IsPressed(std::string_view type) {
  return base::StartsWith(type, "BUTTON_") || type == "INPUT_BUTTON" ||
         type == "INPUT_SUBMIT" || type == "INPUT_RESET" ||
         type == "INPUT_IMAGE";
}

std::string_view ChoiceRole(std::string_view aria) {
  static constexpr std::pair<std::string_view, std::string_view> kChoices[] = {
      {"switch", "switch"},
      {"checkbox", "checkbox"},
      {"radiobutton", "radio"},
      {"tab", "tab"},
      {"menuitemcheckbox", "menuitemcheckbox"},
      {"menuitemradio", "menuitemradio"},
  };
  for (const auto& [from, to] : kChoices) {
    if (from == aria) {
      return to;
    }
  }
  return {};
}

bool IsEditable(const proto::ContentAttributes& a) {
  return a.interaction_info().is_editable() ||
         std::ranges::contains(a.interaction_info().clickability_reasons(),
                        proto::CLICKABILITY_REASON_EDITABLE);
}

// Labels by the ref of the control they name, within their document.
void CollectLabels(const proto::ContentNode& node,
                   const std::string& document,
                   std::map<std::string, std::string>& labels) {
  const proto::ContentAttributes& a = node.content_attributes();
  if (a.has_label_for_dom_node_id()) {
    labels.emplace(MakeRef(document, a.label_for_dom_node_id()),
                   TextOf(node, 60));
  }
  const std::string* inner = &document;
  if (a.has_iframe_data() && a.iframe_data().has_frame_data()) {
    inner = &a.iframe_data().frame_data().document_identifier().serialized_token();
  }
  for (const proto::ContentNode& child : node.children_nodes()) {
    CollectLabels(child, *inner, labels);
  }
}

std::string_view ScopeRole(proto::ContentAttributeType type) {
  switch (type) {
    case proto::CONTENT_ATTRIBUTE_TABLE_ROW:
      return "row";
    case proto::CONTENT_ATTRIBUTE_FORM:
      return "form";
    case proto::CONTENT_ATTRIBUTE_DIALOG_MODAL:
    case proto::CONTENT_ATTRIBUTE_DIALOG_MODELESS:
      return "dialog";
    default:
      return {};
  }
}

void CollectTargets(const proto::ContentNode& node,
                    const std::string& document,
                    const std::map<std::string, std::string>& labels,
                    const std::vector<TargetScope>& scopes,
                    std::map<std::string, TargetInfo>& out) {
  const proto::ContentAttributes& a = node.content_attributes();
  std::vector<TargetScope> current_scopes = scopes;
  const std::string_view scope_role = ScopeRole(a.attribute_type());
  if (!scope_role.empty()) {
    const std::string body = TextOf(node, 1000);
    std::string scope_text;
    if (a.has_label() && !a.label().empty() && !body.empty()) {
      scope_text = base::StrCat({a.label(), " ", body});
    } else if (a.has_label() && !a.label().empty()) {
      scope_text = a.label();
    } else {
      scope_text = body;
    }
    std::string anchor = a.label();
    if (anchor.empty() && scope_role == "row") {
      for (const auto& child : node.children_nodes()) {
        if (child.content_attributes().attribute_type() ==
            proto::CONTENT_ATTRIBUTE_TABLE_CELL) {
          anchor = TextOf(child, 1000);
          if (!anchor.empty()) {
            break;
          }
        }
      }
    }
    current_scopes.push_back(TargetScope{
        std::string(scope_role), std::move(scope_text), std::move(anchor)});
  }
  const bool actionable = a.has_form_control_data() || a.has_anchor_data() ||
                          a.interaction_info().clickability_reasons_size() > 0;
  if (actionable) {
    const std::string ref = MakeRef(document, a.common_ancestor_dom_node_id());
    const std::string control_type =
        a.has_form_control_data()
            ? std::string(Strip(proto::FormControlType_Name(
                                    a.form_control_data().form_control_type()),
                                "FORM_CONTROL_TYPE_"))
            : std::string();
    const std::string aria = base::ToLowerASCII(
        Strip(proto::AXRole_Name(a.aria_role()), "AX_ROLE_"));
    const bool pressed = IsPressed(control_type);
    std::string_view role = pressed ? ChoiceRole(aria) : std::string_view();
    if (role.empty()) {
      role = ControlRole(control_type);
    }
    std::string fallback;
    if (role.empty()) {
      if (a.has_anchor_data()) {
        fallback = "link";
      } else if (!aria.empty() && aria != "unknown" && aria != "none" &&
                 aria != "generic") {
        fallback = aria;
      } else if (std::ranges::contains(a.interaction_info().clickability_reasons(),
                                proto::CLICKABILITY_REASON_EDITABLE)) {
        fallback = "textbox";
      } else {
        fallback = "clickable";
      }
      role = fallback;
    }
    TargetInfo info;
    info.role = std::string(role);
    const bool from_text = !a.has_form_control_data() || pressed;
    auto label = labels.find(ref);
    if (label != labels.end() && !label->second.empty()) {
      info.name = label->second;
    } else if (a.has_label() && !a.label().empty()) {
      info.name = a.label();
    } else if (from_text) {
      info.name = TextOf(node, 80);
    } else if (!a.form_control_data().placeholder().empty()) {
      info.name = a.form_control_data().placeholder();
    } else {
      info.name = a.form_control_data().field_name();
    }
    info.scopes = current_scopes;
    out.emplace(ref, std::move(info));
  }
  const std::string* inner = &document;
  const bool enters_iframe =
      a.has_iframe_data() && a.iframe_data().has_frame_data();
  if (enters_iframe) {
    inner = &a.iframe_data().frame_data().document_identifier().serialized_token();
  }
  const std::vector<TargetScope> empty_scopes;
  const std::vector<TargetScope>& child_scopes =
      a.has_iframe_data() ? empty_scopes : current_scopes;
  for (const proto::ContentNode& child : node.children_nodes()) {
    CollectTargets(child, *inner, labels, child_scopes, out);
  }
}

bool HasVisibleBox(const proto::ContentNode& node) {
  const proto::ContentAttributes& a = node.content_attributes();
  if (!a.has_geometry()) {
    return false;
  }
  const auto& box = a.geometry().visible_bounding_box();
  return a.geometry().has_visible_bounding_box() && box.width() > 0 &&
         box.height() > 0;
}

// Prunes `node`'s children that show nothing. True when `node` shows
// something: its own visible box or a child's. A node without geometry (text)
// is kept when its parent is visible.
bool Prune(proto::ContentNode& node, bool parent_visible) {
  const bool self = HasVisibleBox(node) ||
                    (parent_visible && !node.content_attributes().has_geometry());
  auto* children = node.mutable_children_nodes();
  bool any = false;
  int kept = 0;
  for (int i = 0; i < children->size(); ++i) {
    if (Prune(*children->Mutable(i), self)) {
      if (kept != i) {
        children->SwapElements(kept, i);
      }
      ++kept;
      any = true;
    }
  }
  while (children->size() > kept) {
    children->RemoveLast();
  }
  return self || any;
}

}  // namespace

TargetInfo::TargetInfo() = default;
TargetInfo::TargetInfo(std::string role,
                       std::string name,
                       std::vector<TargetScope> scopes)
    : role(std::move(role)), name(std::move(name)), scopes(std::move(scopes)) {}
TargetInfo::TargetInfo(const TargetInfo&) = default;
TargetInfo::TargetInfo(TargetInfo&&) = default;
TargetInfo& TargetInfo::operator=(const TargetInfo&) = default;
TargetInfo& TargetInfo::operator=(TargetInfo&&) = default;
TargetInfo::~TargetInfo() = default;

std::map<std::string, TargetInfo> DescribeTargets(
    const proto::AnnotatedPageContent& apc) {
  std::map<std::string, std::string> labels;
  std::map<std::string, TargetInfo> out;
  const std::vector<TargetScope> empty_scopes;
  const std::string& main_document =
      apc.main_frame_data().document_identifier().serialized_token();
  CollectLabels(apc.root_node(), main_document, labels);
  CollectTargets(apc.root_node(), main_document, labels, empty_scopes, out);
  if (apc.has_popup_window()) {
    const std::string& popup =
        apc.popup_window().opener_document_id().serialized_token();
    CollectLabels(apc.popup_window().root_node(), popup, labels);
    CollectTargets(apc.popup_window().root_node(), popup, labels, empty_scopes,
                   out);
  }
  return out;
}

bool Matches(const TargetInfo& info,
             std::string_view role,
             std::string_view name,
             std::string_view scope_role,
             std::string_view scope_text) {
  if ((!role.empty() && Fold(info.role) != Fold(role)) ||
      (!name.empty() && Fold(info.name) != Fold(name))) {
    return false;
  }
  if (scope_role.empty() && scope_text.empty()) {
    return true;
  }
  const std::string want_role = Fold(scope_role);
  const std::string want_text = Fold(scope_text);
  return std::ranges::any_of(info.scopes, [&](const TargetScope& scope) {
    return (want_role.empty() || Fold(scope.role) == want_role) &&
           (want_text.empty() ||
            Fold(scope.text).find(want_text) != std::string::npos);
  });
}

std::optional<std::string> FindUnique(
    const std::map<std::string, TargetInfo>& targets,
    std::string_view document,
    std::string_view role,
    std::string_view name,
    std::string_view scope_role,
    std::string_view scope_text) {
  std::optional<std::string> found;
  for (const auto& [ref, info] : targets) {
    if (std::string_view(ref).substr(0, ref.rfind(':')) == document &&
        Matches(info, role, name, scope_role, scope_text)) {
      if (found) {
        return std::nullopt;
      }
      found = ref;
    }
  }
  return found;
}

void KeepViewport(proto::AnnotatedPageContent& apc) {
  if (apc.has_root_node()) {
    // The root stays, so the tree keeps its document.
    Prune(*apc.mutable_root_node(), true);
  }
  if (apc.has_popup_window() && apc.popup_window().has_root_node()) {
    Prune(*apc.mutable_popup_window()->mutable_root_node(), true);
  }
}

std::string MakeRef(std::string_view document_identifier, int dom_node_id) {
  return base::StrCat(
      {document_identifier, ":", base::NumberToString(dom_node_id)});
}

std::optional<Ref> ParseRef(std::string_view ref) {
  const size_t colon = ref.rfind(':');
  int dom_node_id = 0;
  if (colon == std::string_view::npos || colon == 0 ||
      !base::StringToInt(ref.substr(colon + 1), &dom_node_id) ||
      dom_node_id < 0) {
    return std::nullopt;
  }
  return Ref{std::string(ref.substr(0, colon)), dom_node_id};
}

std::vector<Redaction> Redact(proto::AnnotatedPageContent& apc) {
  std::vector<Redaction> out;
  const std::string main_document =
      apc.main_frame_data().document_identifier().serialized_token();
  bool redacted = false;
  if (apc.has_root_node()) {
    Visit(*apc.mutable_root_node(), main_document, redacted, out);
  }
  if (apc.has_popup_window() && apc.popup_window().has_root_node()) {
    Visit(*apc.mutable_popup_window()->mutable_root_node(),
          apc.popup_window().opener_document_id().serialized_token(), redacted,
          out);
  }
  if (redacted) {
    ClearSelection(*apc.mutable_main_frame_data());
  }
  return out;
}

const proto::ContentNode* FindNode(const proto::AnnotatedPageContent& apc,
                                   const Ref& ref) {
  const std::string main_document =
      apc.main_frame_data().document_identifier().serialized_token();
  if (const proto::ContentNode* found = Find(apc.root_node(), main_document, ref)) {
    return found;
  }
  if (apc.has_popup_window()) {
    return Find(apc.popup_window().root_node(),
                apc.popup_window().opener_document_id().serialized_token(),
                ref);
  }
  return nullptr;
}

std::optional<ControlState> ReadControl(const proto::AnnotatedPageContent& apc,
                                        const Ref& ref) {
  const proto::ContentNode* node = FindNode(apc, ref);
  if (!node) {
    return std::nullopt;
  }
  if (!node->content_attributes().has_form_control_data()) {
    if (!IsEditable(node->content_attributes())) {
      return std::nullopt;
    }
    // A contenteditable that isn't a form control: its text is its value.
    return ControlState{.value = RawText(*node)};
  }
  const proto::FormControlData& data =
      node->content_attributes().form_control_data();
  ControlState state;
  state.redacted = IsRedacted(data.redaction_decision());
  if (!state.redacted &&
      data.form_control_type() == proto::FORM_CONTROL_TYPE_CONTENT_EDITABLE &&
      data.field_value().empty()) {
    // Blink keeps a rich editor's text as its children, not as a value.
    state.value = RawText(*node);
    return state;
  }
  if (!state.redacted &&
      (data.form_control_type() == proto::FORM_CONTROL_TYPE_SELECT_ONE ||
       data.form_control_type() == proto::FORM_CONTROL_TYPE_SELECT_MULTIPLE)) {
    // Blink records each option's selected state. A singular value is
    // verifiable only when exactly one option is selected, including "".
    const proto::SelectOption* selected = nullptr;
    for (const auto& option : data.select_options()) {
      if (option.is_selected()) {
        if (selected) {
          return std::nullopt;
        }
        selected = &option;
      }
    }
    if (!selected) {
      return std::nullopt;
    }
    state.value = selected->value();
  } else if (!state.redacted) {
    state.value = data.field_value();
  }
  if (data.form_control_type() == proto::FORM_CONTROL_TYPE_INPUT_CHECKBOX ||
      data.form_control_type() == proto::FORM_CONTROL_TYPE_INPUT_RADIO) {
    state.checked = data.is_checked();
  }
  return state;
}

AriaStates ReadAria(const proto::AnnotatedPageContent& apc, const Ref& ref) {
  AriaStates states;
  const proto::ContentNode* node = FindNode(apc, ref);
  if (!node) {
    return states;
  }
  const proto::InteractionInfo& info =
      node->content_attributes().interaction_info();
  auto read = [&states](bool has, proto::AriaState value,
                        std::optional<bool>& out) {
    if (!has) {
      return;
    }
    if (value == proto::ARIA_STATE_MIXED) {
      states.mixed = true;
      return;
    }
    out = value == proto::ARIA_STATE_TRUE;
  };
  read(info.has_aria_checked(), info.aria_checked(), states.checked);
  read(info.has_aria_pressed(), info.aria_pressed(), states.pressed);
  read(info.has_aria_selected(), info.aria_selected(), states.selected);
  for (int reason : info.clickability_reasons()) {
    if (reason == proto::CLICKABILITY_REASON_ARIA_EXPANDED_TRUE) {
      states.expanded = true;
    } else if (reason == proto::CLICKABILITY_REASON_ARIA_EXPANDED_FALSE) {
      states.expanded = false;
    }
  }
  return states;
}

gfx::Rect BoxOnPicture(const gfx::Rect& box,
                       const gfx::Size& viewport,
                       float device_scale,
                       const gfx::Size& picture) {
  const gfx::Size pixels = gfx::ScaleToRoundedSize(viewport, device_scale);
  if (pixels.IsEmpty()) {
    return gfx::Rect();
  }
  return gfx::ScaleToEnclosingRect(
      box, static_cast<float>(picture.width()) / pixels.width(),
      static_cast<float>(picture.height()) / pixels.height());
}

std::string ContentHashHex(std::string_view serialized_apc) {
  return base::HexEncodeLower(crypto::hash::Sha256(serialized_apc));
}

}  // namespace aux::actor
