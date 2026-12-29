// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/aux_actor_handler.h"

#include <algorithm>
#include <cmath>
#include <deque>
#include <limits>
#include <optional>
#include <set>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/json/string_escape.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/ref_counted.h"
#include "base/numerics/safe_conversions.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversion_utils.h"
#include "base/strings/utf_string_conversions.h"
#include "base/third_party/icu/icu_utf.h"
#include "build/build_config.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/timer/timer.h"
#include "base/unguessable_token.h"
#include "chrome/browser/actor/actor_keyed_service.h"
#include "chrome/browser/actor/actor_surface_handle.h"
#include "chrome/browser/actor/actor_task.h"
#include "chrome/browser/actor/actor_task_metadata.h"
#include "chrome/browser/actor/enterprise_policy_checker.h"
#include "chrome/browser/actor/tools/click_tool_request.h"
#include "chrome/browser/actor/tools/drag_and_release_tool_request.h"
#include "chrome/browser/actor/tools/history_tool_request.h"
#include "chrome/browser/actor/tools/move_mouse_tool_request.h"
#include "chrome/browser/actor/tools/navigate_tool_request.h"
#include "chrome/browser/actor/tools/scroll_tool_request.h"
#include "chrome/browser/actor/tools/select_tool_request.h"
#include "chrome/browser/actor/tools/tool_request.h"
#include "chrome/browser/actor/tools/tool_result.h"
#include "chrome/browser/actor/tools/type_tool_request.h"
#include "chrome/browser/actor/tools/wait_tool_request.h"
#include "chrome/browser/aux/actor/apc_redaction.h"
#include "chrome/browser/aux/actor/aux_actor_window.h"
#include "chrome/browser/aux/actor/headless_surface.h"
#include "chrome/browser/aux/actor/result_codes.h"
#include "chrome/browser/aux/actor/surface_clipboard.h"
#include "chrome/browser/page_content_annotations/multi_source_page_context_fetcher.h"
#include "chrome/browser/profiles/profile.h"
#include "printing/buildflags/buildflags.h"
#if BUILDFLAG(ENABLE_PRINT_PREVIEW)
#include "chrome/browser/printing/print_view_manager.h"
#endif
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/common/actor/action_result.h"
#include "chrome/common/actor/actor_constants.h"
#include "chrome/common/chrome_isolated_world_ids.h"
#include "components/download/public/common/download_item.h"
#include "components/input/native_web_keyboard_event.h"
#include "components/actor/core/shared_types.h"
#include "components/actor/core/task_source_info.h"
#include "components/optimization_guide/content/browser/page_content_proto_provider.h"
#include "components/optimization_guide/proto/features/common_quality_data.pb.h"
#include "components/page_content_annotations/content/page_context_fetcher.h"
#include "components/split_tabs/split_tab_id.h"
#include "components/tabs/public/split_tab_data.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/download_item_utils.h"
#include "content/public/browser/download_manager.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/render_widget_host.h"
#include "content/public/browser/render_widget_host_observer.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "skia/ext/image_operations.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/blink/public/mojom/devtools/console_message.mojom.h"
#include "third_party/blink/public/mojom/input/input_event_result.mojom-shared.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkCanvas.h"
#include "third_party/skia/include/core/SkPaint.h"
#include "third_party/skia/include/core/SkRect.h"
#include "ui/base/page_transition_types.h"
#include "ui/events/event_constants.h"
#include "ui/events/keycodes/dom/dom_code.h"
#include "ui/events/keycodes/dom/dom_key.h"
#include "ui/events/keycodes/dom/keycode_converter.h"
#include "ui/events/keycodes/keyboard_code_conversion.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/codec/jpeg_codec.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/geometry/vector2d.h"
#include "url/gurl.h"
#include "url/url_constants.h"

namespace aux::actor {

namespace {

using protocol::Response;
using protocol::String;
namespace AuxActor = protocol::AuxActor;

constexpr char kContract[] = "aux.actor.v1";
constexpr size_t kChatMax = 128;
constexpr size_t kActionIdMax = 64;
// A crash guard on one IPC, not a cap on what the agent may type.
constexpr size_t kTypeTextMax = 1000000;
constexpr double kScrollDistanceMax = 1000000;
// A page dialog's text, the same crash guard.
constexpr size_t kDialogMessageMax = 1000000;
// The settle after an act: its default cap, and adaptive default quiet times
// (20 ms for local non-navigating actions, 50 ms for navigating/submit
// actions). act's settleMs and settleQuietMs override both.
constexpr base::TimeDelta kSettleCap = base::Seconds(5);
constexpr base::TimeDelta kSettleQuietLocal = base::Milliseconds(20);
constexpr base::TimeDelta kSettleQuietNav = base::Milliseconds(50);
constexpr base::TimeDelta kConditionPoll = base::Milliseconds(20);
constexpr base::TimeDelta kNetworkIdle = base::Milliseconds(500);
constexpr size_t kConsoleBufferLimit = 1000;
// A key press the renderer never acknowledges (a page frozen by a held dialog).
constexpr base::TimeDelta kKeyAckGuard = base::Seconds(10);

Response Error(std::string_view code, std::string_view detail = {}) {
  const std::string message =
      detail.empty() ? std::string(code) : base::StrCat({code, ": ", detail});
  return code == "invalid-params" ? Response::InvalidParams(message)
                                  : Response::ServerError(message);
}

bool IsValidChat(const std::string& chat) {
  return !chat.empty() && chat.size() <= kChatMax &&
         std::ranges::all_of(chat, [](char c) {
           return base::IsAsciiAlphaNumeric(c) || c == '.' || c == '_' ||
                  c == ':' || c == '-';
         });
}

std::string OriginString(const url::Origin& origin) {
  return origin.opaque() ? std::string() : origin.Serialize();
}

std::string MainFrameOrigin(content::WebContents& contents) {
  return OriginString(contents.GetPrimaryMainFrame()->GetLastCommittedOrigin());
}

std::unique_ptr<protocol::Array<String>> Strings(
    std::initializer_list<const char*> values) {
  auto out = std::make_unique<protocol::Array<String>>();
  for (const char* value : values) {
    out->push_back(value);
  }
  return out;
}

bool IsDeadTask(const ::actor::ActorTask* task) {
  if (!task) {
    return true;
  }
  switch (task->GetState()) {
    case ::actor::ActorTask::State::kCancelled:
    case ::actor::ActorTask::State::kFinished:
    case ::actor::ActorTask::State::kFailed:
      return true;
    default:
      return false;
  }
}

enum class ActionType {
  kClick,
  kHover,
  kType,
  kSelect,
  kScroll,
  kNavigate,
  kBack,
  kForward,
  kDrag,
  kKey,
  kUpload,
  kWaitTime,
  kWaitSettled,
  kWaitCondition,
};

bool IsInput(ActionType type) {
  switch (type) {
    case ActionType::kClick:
    case ActionType::kHover:
    case ActionType::kType:
    case ActionType::kSelect:
    case ActionType::kScroll:
    case ActionType::kDrag:
    case ActionType::kKey:
    case ActionType::kUpload:
      return true;
    default:
      return false;
  }
}

// One key press: its key, code and the text it types, with modifiers held.
struct KeyStroke {
  int modifiers = 0;
  ui::DomCode code = ui::DomCode::NONE;
  ui::DomKey key = ui::DomKey::NONE;
  ui::KeyboardCode key_code = ui::VKEY_UNKNOWN;
  std::u16string text;
};

// What a wait or an expectation waits for. Every check set must hold.
struct Condition {
  bool navigation = false;
  bool network_idle = false;
  std::optional<std::string> url_includes;
  std::optional<GURL> url_changed_from;
  bool url_changed = true;
  std::optional<std::string> title_includes;
  std::optional<std::string> text_includes;
  std::optional<std::string> text_gone;
  // present/gone: a selector, or role and name, optionally scoped.
  std::optional<bool> present;
  std::string selector;
  std::string role;
  std::string name;
  std::string scope_role;
  std::string scope_text;
};

using MakeRequest = base::RepeatingCallback<std::unique_ptr<::actor::ToolRequest>(
    const ::actor::PageTarget&)>;

struct PlannedTarget {
  ::actor::PageTarget point;
  std::optional<Ref> ref;
  std::string role;
  std::string name;
  std::string scope_role;
  std::string scope_text;

  std::vector<std::string> record_path;
  bool exact_ref = false;

  bool MatchesRecord(const TargetInfo& info) const {
    if (record_path.empty()) {
      return true;
    }
    if (record_path.size() != 3 * info.scopes.size()) {
      return false;
    }
    size_t i = 0;
    for (const auto& scope : info.scopes) {
      const auto& value = record_path[i + 1] == "anchor" ? scope.anchor
                                                         : scope.text;
      if (scope.role != record_path[i] || value != record_path[i + 2]) {
        return false;
      }
      i += 3;
    }
    return true;
  }

  bool HasIdentity() const {
    return ref && (!role.empty() || !name.empty() || !scope_role.empty() ||
                   !scope_text.empty());
  }
};

// One validated action, ready to run.
struct PlannedAction {
  std::string id;
  ActionType type;
  std::unique_ptr<::actor::ToolRequest> request;
  // Build the request at dispatch, because a live check may rebind either end.
  std::optional<PlannedTarget> target;
  std::optional<PlannedTarget> drag_destination;
  MakeRequest make;
  std::string remapped;
  GURL url;
  base::TimeDelta wait;
  std::vector<KeyStroke> keys;
  int count = 1;
  std::vector<base::FilePath> files;
  std::optional<Condition> condition;
  std::optional<Condition> expect;
  base::TimeDelta expect_wait;
  GURL url_before;
  std::optional<std::string> insertion;
  bool prepend = false;
  bool submit = false;
  std::string select_value;
  bool retried_select_by_text = false;
  std::optional<std::string> expected_value;
};

// Parses a target into an actor PageTarget and keeps the identity for dispatch.
std::optional<PlannedTarget> ParseTarget(AuxActor::Target* target,
                                         const std::string& field,
                                         std::string* error) {
  if (!target) {
    *error = field;
    return std::nullopt;
  }
  const bool has_point = target->HasX() || target->HasY();
  if (target->HasRef() == has_point ||
      (has_point && !(target->HasX() && target->HasY()))) {
    *error = field;
    return std::nullopt;
  }
  if (!target->HasRef()) {
    return PlannedTarget{.point = ::actor::PageTarget(
        gfx::Point(static_cast<int>(target->GetX(0)),
                   static_cast<int>(target->GetY(0))))};
  }
  std::optional<Ref> ref = ParseRef(target->GetRef(String()));
  if (!ref) {
    *error = base::StrCat({field, ".ref"});
    return std::nullopt;
  }
  auto* path = target->GetRecordPath(nullptr);
  return PlannedTarget{
      .point = ::actor::PageTarget(::actor::DomNode{
          .node_id = ref->dom_node_id,
          .document_identifier = ref->document_identifier}),
      .ref = std::move(ref),
      .role = target->GetRole(String()),
      .name = target->GetName(String()),
      .scope_role = target->GetScopeRole(String()),
      .scope_text = target->GetScopeText(String()),
      .record_path = path ? *path : std::vector<std::string>(),
      .exact_ref = target->GetExactRef(false)};
}

// The page's root scroller.
::actor::PageTarget RootTarget(content::WebContents& contents) {
  return ::actor::PageTarget(::actor::DomNode{
      .node_id = ::actor::kRootElementDomNodeId,
      .document_identifier =
          optimization_guide::DocumentIdentifierUserData::
              GetOrCreateForCurrentDocument(contents.GetPrimaryMainFrame())
                  ->serialized_token()});
}

// Whether the user can still scroll `scroller` toward `direction`. More than
// a pixel of room: observed offsets are rounded.
bool HasRoom(const optimization_guide::proto::ScrollerInfo& scroller,
             ::actor::ScrollToolRequest::Direction direction) {
  using enum ::actor::ScrollToolRequest::Direction;
  const auto& area = scroller.visible_area();
  const auto& bounds = scroller.scrolling_bounds();
  switch (direction) {
    case kUp:
      return scroller.user_scrollable_vertical() && area.y() > 1;
    case kDown:
      return scroller.user_scrollable_vertical() &&
             bounds.height() - (area.y() + area.height()) > 1;
    case kLeft:
      return scroller.user_scrollable_horizontal() && area.x() > 1;
    case kRight:
      return scroller.user_scrollable_horizontal() &&
             bounds.width() - (area.x() + area.width()) > 1;
  }
}

// The main document's largest visible container below `node` that can still
// scroll toward `direction`. Frames are left to the viewport-centre fallback.
void FindLargestScroller(const optimization_guide::proto::ContentNode& node,
                         ::actor::ScrollToolRequest::Direction direction,
                         int64_t& best_area,
                         std::optional<int>& best_id) {
  for (const auto& child : node.children_nodes()) {
    const auto& attributes = child.content_attributes();
    if (attributes.has_iframe_data()) {
      continue;
    }
    if (attributes.interaction_info().has_scroller_info() &&
        HasRoom(attributes.interaction_info().scroller_info(), direction)) {
      const auto& box = attributes.geometry().visible_bounding_box();
      const int64_t area = int64_t{box.width()} * box.height();
      if (area > best_area) {
        best_area = area;
        best_id = attributes.common_ancestor_dom_node_id();
      }
    }
    FindLargestScroller(child, direction, best_area, best_id);
  }
}

// A scroll with no target moves what a wheel over the page would: the root
// scroller when it can still go that way, else the largest visible container
// in the observed document that can (a page may scroll only an inner list),
// else whatever the renderer finds climbing from the viewport's centre.
// `apc` is the observation of the current document, or null.
::actor::PageTarget UntargetedScrollTarget(
    content::WebContents& contents,
    const optimization_guide::proto::AnnotatedPageContent* apc,
    ::actor::ScrollToolRequest::Direction direction) {
  if (apc) {
    const auto& root = apc->root_node().content_attributes().interaction_info();
    if (root.has_scroller_info() && HasRoom(root.scroller_info(), direction)) {
      return RootTarget(contents);
    }
    int64_t area = 0;
    std::optional<int> id;
    FindLargestScroller(apc->root_node(), direction, area, id);
    if (id) {
      return ::actor::PageTarget(::actor::DomNode{
          .node_id = *id,
          .document_identifier =
              apc->main_frame_data().document_identifier().serialized_token()});
    }
  }
  auto* view = contents.GetRenderWidgetHostView();
  if (!view) {
    return RootTarget(contents);
  }
  const gfx::Size viewport = view->GetVisibleViewportSize();
  return ::actor::PageTarget(
      gfx::Point(viewport.width() / 2, viewport.height() / 2));
}

// The key a chord's last part names: one character, or a key name as KeyboardEvent.key
// gives it (case aside), with a few common aliases.
std::optional<KeyStroke> ParseKeyName(std::string_view name, int modifiers) {
  KeyStroke stroke;
  stroke.modifiers = modifiers;
  const std::u16string chars = base::UTF8ToUTF16(name);
  const bool one_char = chars.size() == 1 ||
                        (chars.size() == 2 && CBU16_IS_LEAD(chars[0]) &&
                         CBU16_IS_TRAIL(chars[1]));
  std::string lower = base::ToLowerASCII(name);
  static constexpr std::pair<std::string_view, std::string_view> kAliases[] = {
      {"space", " "},          {"esc", "Escape"},        {"escape", "Escape"},
      {"return", "Enter"},     {"enter", "Enter"},       {"tab", "Tab"},
      {"backspace", "Backspace"}, {"delete", "Delete"}, {"del", "Delete"},
      {"insert", "Insert"},    {"ins", "Insert"},        {"home", "Home"},
      {"end", "End"},          {"pageup", "PageUp"},     {"pgup", "PageUp"},
      {"pagedown", "PageDown"}, {"pgdn", "PageDown"},   {"up", "ArrowUp"},
      {"arrowup", "ArrowUp"},  {"down", "ArrowDown"},    {"arrowdown", "ArrowDown"},
      {"left", "ArrowLeft"},   {"arrowleft", "ArrowLeft"}, {"right", "ArrowRight"},
      {"arrowright", "ArrowRight"}, {"plus", "+"},
  };
  std::string canonical(name);
  if (!one_char) {
    for (const auto& [alias, key] : kAliases) {
      if (lower == alias) {
        canonical = std::string(key);
      }
    }
    int number = 0;
    if (lower.size() > 1 && lower[0] == 'f' &&
        base::StringToInt(std::string_view(lower).substr(1), &number) &&
        number >= 1 && number <= 24) {
      canonical = base::StrCat({"F", base::NumberToString(number)});
    }
  }
  const std::u16string text16 = base::UTF8ToUTF16(canonical);
  const bool character = text16.size() == 1 ||
                         (text16.size() == 2 && CBU16_IS_LEAD(text16[0]) &&
                          CBU16_IS_TRAIL(text16[1]));
  if (character) {
    const uint32_t c =
        text16.size() == 1
            ? text16[0]
            : CBU16_GET_SUPPLEMENTARY(text16[0], text16[1]);
    stroke.key = ui::DomKey::FromCharacter(c);
    stroke.code = ui::UsLayoutDomKeyToDomCode(stroke.key);
    stroke.key_code = stroke.code != ui::DomCode::NONE
                          ? ui::DomCodeToUsLayoutKeyboardCode(stroke.code)
                          : ui::VKEY_UNKNOWN;
    if ((modifiers & blink::WebInputEvent::kShiftKey) &&
        stroke.code != ui::DomCode::NONE) {
      ui::DomKey shifted;
      ui::KeyboardCode code;
      if (ui::DomCodeToUsLayoutDomKey(stroke.code, ui::EF_SHIFT_DOWN, &shifted,
                                      &code) &&
          shifted.IsCharacter()) {
        stroke.key = shifted;
      }
    }
    if (stroke.key.IsCharacter()) {
      std::u16string typed;
      base::WriteUnicodeCharacter(stroke.key.ToCharacter(), &typed);
      stroke.text = typed;
    } else {
      stroke.text = text16;
    }
    return stroke;
  }
  stroke.key = ui::KeycodeConverter::KeyStringToDomKey(canonical);
  if (stroke.key == ui::DomKey::NONE ||
      !ui::KeycodeConverter::IsDomKeyNamed(stroke.key)) {
    return std::nullopt;
  }
  stroke.code = ui::KeycodeConverter::CodeStringToDomCode(canonical);
  stroke.key_code = ui::NonPrintableDomKeyToKeyboardCode(stroke.key);
  if (stroke.code == ui::DomCode::NONE) {
    stroke.code = ui::UsLayoutKeyboardCodeToDomCode(stroke.key_code);
  }
  if (stroke.key == ui::DomKey::ENTER) {
    stroke.text = u"\r";
  }
  return stroke;
}

// A chord: modifiers joined by "+" before the key ("Meta+Shift+z", "Control++").
std::optional<KeyStroke> ParseKey(std::string_view chord, bool shift) {
  int modifiers = shift ? blink::WebInputEvent::kShiftKey : 0;
  std::string_view key = chord;
  std::string_view held;
  if (chord == "+") {
    key = chord;
  } else if (base::EndsWith(chord, "++")) {
    key = "+";
    held = chord.substr(0, chord.size() - 2);
  } else if (const size_t plus = chord.rfind('+'); plus != std::string_view::npos) {
    key = chord.substr(plus + 1);
    held = chord.substr(0, plus);
  }
  if (key.empty()) {
    return std::nullopt;
  }
  if (!held.empty()) {
    for (std::string_view part : base::SplitStringPiece(
             held, "+", base::KEEP_WHITESPACE, base::SPLIT_WANT_ALL)) {
      const std::string name = base::ToLowerASCII(part);
      if (name == "shift") {
        modifiers |= blink::WebInputEvent::kShiftKey;
      } else if (name == "control" || name == "ctrl") {
        modifiers |= blink::WebInputEvent::kControlKey;
      } else if (name == "alt" || name == "option" || name == "opt") {
        modifiers |= blink::WebInputEvent::kAltKey;
      } else if (name == "meta" || name == "cmd" || name == "command" ||
                 name == "super" || name == "win") {
        modifiers |= blink::WebInputEvent::kMetaKey;
      } else if (name == "controlormeta" || name == "cmdorctrl") {
#if BUILDFLAG(IS_MAC)
        modifiers |= blink::WebInputEvent::kMetaKey;
#else
        modifiers |= blink::WebInputEvent::kControlKey;
#endif
      } else {
        return std::nullopt;
      }
    }
  }
  return ParseKeyName(key, modifiers);
}

// Validates one action. On a contract violation returns the call error. `apc`
// is the current document's latest observation, or null.
std::optional<Response> Plan(
    AuxActor::Action& action,
    size_t index,
    ::actor::ActorSurfaceHandle handle,
    content::WebContents& contents,
    const optimization_guide::proto::AnnotatedPageContent* apc,
    PlannedAction& out) {
  const std::string at = base::StrCat({"actions[", base::NumberToString(index), "]"});
  auto invalid = [&](std::string_view field) {
    return Error("invalid-params", base::StrCat({at, ".", field}));
  };
  out.id = action.GetId();
  if (out.id.empty() || out.id.size() > kActionIdMax) {
    return invalid("id");
  }
  if (AuxActor::Expect* expect = action.GetExpect(nullptr)) {
    Condition condition;
    if (expect->HasUrlIncludes()) {
      condition.url_includes = expect->GetUrlIncludes(String());
    }
    if (expect->HasUrlChanged()) {
      condition.url_changed = expect->GetUrlChanged(false);
      condition.url_changed_from = contents.GetLastCommittedURL();
    }
    if (expect->HasTitleIncludes()) {
      condition.title_includes = expect->GetTitleIncludes(String());
    }
    if (expect->HasTextIncludes()) {
      condition.text_includes = expect->GetTextIncludes(String());
    }
    if (expect->HasTextGone()) {
      condition.text_gone = expect->GetTextGone(String());
    }
    if (expect->GetMs(0) < 0) {
      return invalid("expect.ms");
    }
    out.expect = std::move(condition);
    out.expect_wait = base::Milliseconds(expect->GetMs(0));
  }
  const std::string type = action.GetType();
  std::string error;
  if (type == "click") {
    const std::string button = action.GetButton("left");
    const int count = action.GetCount(1);
    if (button != "left" && button != "right" && button != "middle") {
      return invalid("button");
    }
    if (count < 1 || count > 3) {
      return invalid("count");
    }
    out.target = ParseTarget(action.GetTarget(nullptr), at + ".target", &error);
    if (!out.target) {
      return Error("invalid-params", error);
    }
    out.type = ActionType::kClick;
    out.make = base::BindRepeating(
        [](::actor::ActorSurfaceHandle handle, ::actor::mojom::ClickType type,
           ::actor::mojom::ClickCount count, const ::actor::PageTarget& target)
            -> std::unique_ptr<::actor::ToolRequest> {
          return std::make_unique<::actor::ClickToolRequest>(handle, target,
                                                             type, count);
        },
        handle,
        button == "left"  ? ::actor::mojom::ClickType::kLeft
        : button == "right" ? ::actor::mojom::ClickType::kRight
                            : ::actor::mojom::ClickType::kMiddle,
        static_cast<::actor::mojom::ClickCount>(count));
    return std::nullopt;
  }
  if (type == "hover") {
    out.target = ParseTarget(action.GetTarget(nullptr), at + ".target", &error);
    if (!out.target) {
      return Error("invalid-params", error);
    }
    out.type = ActionType::kHover;
    out.make = base::BindRepeating(
        [](::actor::ActorSurfaceHandle handle, const ::actor::PageTarget& target)
            -> std::unique_ptr<::actor::ToolRequest> {
          return std::make_unique<::actor::MoveMouseToolRequest>(handle, target);
        },
        handle);
    return std::nullopt;
  }
  if (type == "type") {
    const std::string mode = action.GetMode("replace");
    if (!action.HasText() || action.GetText(String()).size() > kTypeTextMax) {
      return invalid("text");
    }
    if (mode != "replace" && mode != "append" && mode != "prepend") {
      return invalid("mode");
    }
    out.target = ParseTarget(action.GetTarget(nullptr), at + ".target", &error);
    if (!out.target) {
      return Error("invalid-params", error);
    }
    out.type = ActionType::kType;
    out.submit = action.GetSubmit(false);
    if (mode != "replace") {
      out.insertion = action.GetText(String());
      out.prepend = mode == "prepend";
    }
    out.make = base::BindRepeating(
        [](::actor::ActorSurfaceHandle handle, std::string text, bool submit,
           ::actor::TypeToolRequest::Mode mode,
           const ::actor::PageTarget& target)
            -> std::unique_ptr<::actor::ToolRequest> {
          return std::make_unique<::actor::TypeToolRequest>(handle, target, text,
                                                            submit, mode);
        },
        handle, std::string(action.GetText(String())), out.submit,
        mode == "replace"  ? ::actor::TypeToolRequest::Mode::kReplace
        : mode == "append" ? ::actor::TypeToolRequest::Mode::kAppend
                           : ::actor::TypeToolRequest::Mode::kPrepend);
    return std::nullopt;
  }
  if (type == "select") {
    if (!action.HasValue()) {
      return invalid("value");
    }
    out.target = ParseTarget(action.GetTarget(nullptr), at + ".target", &error);
    if (!out.target) {
      return Error("invalid-params", error);
    }
    out.type = ActionType::kSelect;
    out.select_value = std::string(action.GetValue(String()));
    out.make = base::BindRepeating(
        [](::actor::ActorSurfaceHandle handle, std::string value,
           const ::actor::PageTarget& target)
            -> std::unique_ptr<::actor::ToolRequest> {
          return std::make_unique<::actor::SelectToolRequest>(handle, target,
                                                              value);
        },
        handle, out.select_value);
    return std::nullopt;
  }
  if (type == "scroll") {
    const std::string direction = action.GetDirection(String());
    const double distance = action.GetDistance(0);
    std::optional<::actor::ScrollToolRequest::Direction> parsed;
    if (direction == "up") {
      parsed = ::actor::ScrollToolRequest::Direction::kUp;
    } else if (direction == "down") {
      parsed = ::actor::ScrollToolRequest::Direction::kDown;
    } else if (direction == "left") {
      parsed = ::actor::ScrollToolRequest::Direction::kLeft;
    } else if (direction == "right") {
      parsed = ::actor::ScrollToolRequest::Direction::kRight;
    }
    if (!parsed) {
      return invalid("direction");
    }
    if (!(distance >= 1 && distance <= kScrollDistanceMax)) {
      return invalid("distance");
    }
    if (action.HasTarget()) {
      out.target = ParseTarget(action.GetTarget(nullptr), at + ".target", &error);
      if (!out.target) {
        return Error("invalid-params", error);
      }
    } else {
      out.target = PlannedTarget{
          .point = UntargetedScrollTarget(contents, apc, *parsed)};
    }
    out.type = ActionType::kScroll;
    out.make = base::BindRepeating(
        [](::actor::ActorSurfaceHandle handle,
           ::actor::ScrollToolRequest::Direction direction, float distance,
           const ::actor::PageTarget& target)
            -> std::unique_ptr<::actor::ToolRequest> {
          return std::make_unique<::actor::ScrollToolRequest>(
              handle, target, direction, distance);
        },
        handle, *parsed, static_cast<float>(distance));
    return std::nullopt;
  }
  if (type == "navigate") {
    out.url = GURL(action.GetUrl(String()));
    if (!out.url.is_valid() || !(out.url.SchemeIs(url::kHttpsScheme) ||
                                 out.url.SchemeIs(url::kHttpScheme))) {
      return invalid("url");
    }
    out.type = ActionType::kNavigate;
    out.request = std::make_unique<::actor::NavigateToolRequest>(handle, out.url);
    return std::nullopt;
  }
  if (type == "back" || type == "forward") {
    out.type = type == "back" ? ActionType::kBack : ActionType::kForward;
    if (type == "back") {
      out.request = std::make_unique<::actor::HistoryBackToolRequest>(handle);
    } else {
      out.request = std::make_unique<::actor::HistoryForwardToolRequest>(handle);
    }
    return std::nullopt;
  }
  if (type == "drag") {
    out.target = ParseTarget(action.GetFrom(nullptr), at + ".from", &error);
    if (!out.target) {
      return Error("invalid-params", error);
    }
    out.drag_destination =
        ParseTarget(action.GetTo(nullptr), at + ".to", &error);
    if (!out.drag_destination) {
      return Error("invalid-params", error);
    }
    out.type = ActionType::kDrag;
    return std::nullopt;
  }
  if (type == "wait") {
    const std::string until = action.GetUntil(String());
    const int ms = action.GetMs(-1);
    if (ms < 0) {
      return invalid("ms");
    }
    out.wait = base::Milliseconds(ms);
    if (until == "time") {
      out.type = ActionType::kWaitTime;
      out.request = std::make_unique<::actor::WaitToolRequest>(out.wait);
      return std::nullopt;
    }
    if (until == "settled") {
      out.type = ActionType::kWaitSettled;
      return std::nullopt;
    }
    Condition condition;
    const std::string value = action.GetValue(String());
    if (until == "navigation") {
      condition.navigation = true;
    } else if (until == "networkIdle") {
      condition.network_idle = true;
    } else if (until == "urlIncludes" || until == "titleIncludes" ||
               until == "text") {
      if (!action.HasValue()) {
        return invalid("value");
      }
      (until == "urlIncludes"     ? condition.url_includes
       : until == "titleIncludes" ? condition.title_includes
                                  : condition.text_includes) = value;
    } else if (until == "present" || until == "gone") {
      condition.present = until == "present";
      condition.selector = action.GetSelector(String());
      if (AuxActor::Target* target = action.GetTarget(nullptr)) {
        condition.role = target->GetRole(String());
        condition.name = target->GetName(String());
        condition.scope_role = target->GetScopeRole(String());
        condition.scope_text = target->GetScopeText(String());
      }
      if (condition.selector.empty() && condition.role.empty() &&
          condition.name.empty()) {
        return invalid("selector");
      }
    } else {
      return invalid("until");
    }
    out.type = ActionType::kWaitCondition;
    out.condition = std::move(condition);
    return std::nullopt;
  }
  if (type == "key") {
    const int count = action.GetCount(1);
    if (count < 1) {
      return invalid("count");
    }
    std::optional<KeyStroke> stroke =
        ParseKey(action.GetKey(String()), action.GetShift(false));
    if (!stroke) {
      return invalid("key");
    }
    out.type = ActionType::kKey;
    out.keys.push_back(std::move(*stroke));
    out.count = count;
    return std::nullopt;
  }
  if (type == "upload") {
    protocol::Array<String>* files = action.GetFiles(nullptr);
    if (!files || files->empty()) {
      return invalid("files");
    }
    for (const String& file : *files) {
      base::FilePath path(file);
      if (!path.IsAbsolute() || path.ReferencesParent()) {
        return invalid("files");
      }
      out.files.push_back(std::move(path));
    }
    out.type = ActionType::kUpload;
    if (action.HasTarget()) {
      out.target = ParseTarget(action.GetTarget(nullptr), at + ".target", &error);
      if (!out.target) {
        return Error("invalid-params", error);
      }
    }
    return std::nullopt;
  }
  return invalid("type");
}

}  // namespace

namespace {

// Installs, in a document's Aux world, a watch on DOM and open Shadow DOM
// mutations (including visibility/state attributes), returning {ms, seq} where
// ms is milliseconds since the last mutation (-1 on initial install) and seq
// increments monotonically on every mutation.
constexpr char16_t kQuietScript[] =
    u"(() => { const g = globalThis; if (!g.__auxQuiet) {"
    u" const opts = {subtree: true, childList: true, characterData: true, attributes: true};"
    u" const seen = new WeakSet();"
    u" const state = {t: performance.now(), seq: 1};"
    u" const watch = root => { if (!root || seen.has(root)) return; seen.add(root);"
    u"  try { obs.observe(root, opts); } catch {} };"
    u" const scan = root => { if (!root || !root.querySelectorAll) return;"
    u"  for (const el of root.querySelectorAll('*')) {"
    u"   if (el.shadowRoot && !seen.has(el.shadowRoot)) { watch(el.shadowRoot); scan(el.shadowRoot); } } };"
    u" const obs = new MutationObserver(recs => {"
    u"  state.t = performance.now(); state.seq += 1;"
    u"  for (const r of recs) { if (r.addedNodes) for (const n of r.addedNodes) {"
    u"   if (n && n.nodeType === 1) {"
    u"    if (n.shadowRoot && !seen.has(n.shadowRoot)) { watch(n.shadowRoot); scan(n.shadowRoot); }"
    u"    if (n.firstElementChild) scan(n); } } } });"
    u" watch(document); scan(document);"
    u" g.__auxQuiet = state; return {ms: -1, seq: state.seq}; }"
    u" return {ms: performance.now() - g.__auxQuiet.t, seq: g.__auxQuiet.seq}; })()";

// Split/Ghost pane metadata for a live WebContents (Split with Ghost).
struct PaneMeta {
  bool ghost = false;
  std::string split_id;
  std::string pane;
};

PaneMeta ReadPaneMeta(content::WebContents& contents) {
  PaneMeta meta;
  meta.ghost = aux::ghost::IsGhost(&contents);
  auto* tab = tabs::TabInterface::MaybeGetFromContents(&contents);
  if (!tab || !tab->IsSplit()) {
    return meta;
  }
  const auto split_id = *tab->GetSplit();
  meta.split_id = split_id.ToString();
  if (auto* browser = tab->GetBrowserWindowInterface()) {
    if (auto* model = browser->GetTabStripModel()) {
      if (const auto* split = model->GetSplitData(split_id)) {
        const auto members = split->ListTabs();
        if (members.size() >= 2) {
          meta.pane = members.front() == tab ? "left" : "right";
        }
      }
    }
  }
  return meta;
}

// Builds a wire AuxActor.Observation from an already-redacted APC.
std::unique_ptr<AuxActor::Observation> BuildObservation(
    content::WebContents& contents,
    const optimization_guide::proto::AnnotatedPageContent& apc,
    int observation_id,
    std::vector<Redaction> redactions,
    std::string bytes,
    std::string content_hash,
    bool viewport,
    bool unchanged) {
  const auto& geometry = apc.viewport_geometry();
  content::RenderWidgetHostView* view = contents.GetRenderWidgetHostView();
  auto redaction_list =
      std::make_unique<protocol::Array<AuxActor::Redaction>>();
  for (Redaction& redaction : redactions) {
    redaction_list->push_back(AuxActor::Redaction::Create()
                                  .SetRef(std::move(redaction.ref))
                                  .SetReason(std::move(redaction.reason))
                                  .Build());
  }
  auto observation =
      AuxActor::Observation::Create()
          .SetObservationId(observation_id)
          .SetUrl(contents.GetLastCommittedURL().spec())
          .SetTitle(base::UTF16ToUTF8(contents.GetTitle()))
          .SetOrigin(MainFrameOrigin(contents))
          .SetSettled(!contents.IsLoading())
          .SetViewport(AuxActor::Viewport::Create()
                           .SetWidth(geometry.width())
                           .SetHeight(geometry.height())
                           .SetScrollX(geometry.x())
                           .SetScrollY(geometry.y())
                           .SetDeviceScaleFactor(
                               view ? view->GetDeviceScaleFactor() : 1.0)
                           .Build())
          .SetRedactions(std::move(redaction_list))
          .Build();
  if (!content_hash.empty()) {
    observation->SetContentHash(std::move(content_hash));
  }
  const PaneMeta pane_meta = ReadPaneMeta(contents);
  if (pane_meta.ghost) {
    observation->SetGhost(true);
  }
  if (!pane_meta.split_id.empty()) {
    observation->SetSplitId(pane_meta.split_id);
  }
  if (!pane_meta.pane.empty()) {
    observation->SetPane(pane_meta.pane);
  }
  if (viewport) {
    observation->SetScope("viewport");
  }
  if (unchanged) {
    observation->SetUnchanged(true);
    return observation;
  }
  observation->SetApc(protocol::Binary::fromString(std::move(bytes)));
  return observation;
}

void RunInAuxWorld(content::RenderFrameHost* frame,
                   const std::u16string& script,
                   content::RenderFrameHost::JavaScriptResultCallback done) {
  frame->ExecuteJavaScriptInIsolatedWorld(script, std::move(done),
                                          ISOLATED_WORLD_ID_CHROME_INTERNAL);
}

// Count visible matches in one frame, stopping once a name is ambiguous.
// An invalid selector or failed script cannot prove that a target is gone.
std::u16string PresenceScript(const Condition& condition) {
  std::string selector, role, name, scope_role, scope_text;
  base::EscapeJSONString(condition.selector, true, &selector);
  base::EscapeJSONString(condition.role, true, &role);
  base::EscapeJSONString(condition.name, true, &name);
  base::EscapeJSONString(condition.scope_role, true, &scope_role);
  base::EscapeJSONString(condition.scope_text, true, &scope_text);
  return base::UTF8ToUTF16(base::StrCat(
      {"(() => { const sel = ", selector, ", role = ", role, ", name = ", name,
       ", scopeRole = ", scope_role, ", scopeText = ", scope_text,
       R"(;
  const fold = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const stripBadge = s => s
    .replace(/^[\u25b2\u25bc\u2022\u00b7\u203a\u00bb\s]+/, '')
    .replace(/(?:\(\d+\+?\)|\[\d+\+?\]| \d+\+?|[\u25b2\u25bc\u2022\u00b7\u203a\u00bb ])+$/, '')
    .trim();
  const implicit = el => {
    const t = el.tagName.toLowerCase();
    const ty = (el.getAttribute('type') || '').toLowerCase();
    if (t === 'a' && el.hasAttribute('href')) return 'link';
    if (t === 'button') return 'button';
    if (t === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (t === 'textarea') return 'textbox';
    if (t === 'input') return ({checkbox: 'checkbox', radio: 'radio',
      range: 'slider', number: 'spinbutton', search: 'searchbox',
      password: 'password', file: 'file', button: 'button',
      submit: 'button', reset: 'button', image: 'button'})[ty] || 'textbox';
    if (/^h[1-6]$/.test(t)) return 'heading';
    if (el.isContentEditable) return 'textbox';
    return '';
  };
  const roleOf = el => fold(el.getAttribute('role')).split(' ')[0] || implicit(el);
  const labelledBy = el => {
    const ids = (el.getAttribute('aria-labelledby') || '').trim();
    if (!ids) return '';
    const root = el.getRootNode ? el.getRootNode() : document;
    return ids.split(/\s+/).map(id => {
      const ref = (root && root.getElementById && root.getElementById(id)) || document.getElementById(id);
      return ref ? (ref.innerText || ref.textContent || '') : '';
    }).filter(Boolean).join(' ');
  };
  const nameOf = el => fold(labelledBy(el) || el.getAttribute('aria-label') ||
      (el.labels && el.labels[0] && (el.labels[0].innerText || el.labels[0].textContent)) ||
      el.getAttribute('alt') || el.getAttribute('title') || el.innerText || el.textContent ||
      (['button','submit','reset'].includes(el.type) && el.value) || el.getAttribute('placeholder'));
  const parentOf = el => el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
  const visCache = new WeakMap();
  const ancestorShown = el => {
    if (!el) return true;
    const cached = visCache.get(el);
    if (cached !== undefined) return cached;
    if (el.hidden || (el.getAttribute && el.getAttribute('aria-hidden') === 'true')) {
      visCache.set(el, false);
      return false;
    }
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) {
      visCache.set(el, false);
      return false;
    }
    const ok = ancestorShown(parentOf(el));
    visCache.set(el, ok);
    return ok;
  };
  const shown = el => {
    if (el.hidden || (el.getAttribute && el.getAttribute('aria-hidden') === 'true')) return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    return ancestorShown(el);
  };
  const scopeKind = el => {
    const r = fold(el.getAttribute && el.getAttribute('role')).split(' ')[0];
    const t = el.tagName ? el.tagName.toLowerCase() : '';
    if (r === 'row' || t === 'tr') return 'row';
    if (r === 'form' || t === 'form') return 'form';
    if (r === 'dialog' || r === 'alertdialog' || t === 'dialog') return 'dialog';
    return r;
  };
  const inScope = (el, wantRole, wantText) => {
    if (!wantRole && !wantText) return true;
    for (let cur = parentOf(el); cur; cur = parentOf(cur)) {
      if (wantRole && scopeKind(cur) !== wantRole) continue;
      if (!wantText || nameOf(cur).includes(wantText) ||
          fold(cur.innerText || cur.textContent).includes(wantText)) return true;
    }
    return false;
  };
  const collect = (root, out) => {
    const nodes = root.querySelectorAll('*');
    if (sel) {
      try { for (const el of root.querySelectorAll(sel)) out.push(el); }
      catch (e) { return false; }
    }
    for (const host of nodes) {
      if (!sel) out.push(host);
      if (host.shadowRoot && !collect(host.shadowRoot, out)) return false;
    }
    return true;
  };
  const all = [];
  if (!collect(document, all)) return null;
  let exact = 0, decorated = 0;
  const want = fold(name), wantRole = fold(role);
  const wantScopeRole = fold(scopeRole), wantScopeText = fold(scopeText);
  for (const el of all) {
    if (wantRole && roleOf(el) !== wantRole) continue;
    if (!shown(el)) continue;
    if (!inScope(el, wantScopeRole, wantScopeText)) continue;
    const n = want ? nameOf(el) : '';
    if (!want || n === want) {
      if (++exact === 2 || !want) break;
    } else if (stripBadge(n) === want) {
      decorated++;
    }
  }
  return {exact, decorated}; })())"}));
}

// Each live frame reports two bits, never page text. No body or a frame that
// vanished mid-read gives no evidence of absence.
std::u16string TextScript(const Condition& condition) {
  std::string wanted;
  std::string gone;
  base::EscapeJSONString(condition.text_includes.value_or(""), true, &wanted);
  base::EscapeJSONString(condition.text_gone.value_or(""), true, &gone);
  return base::UTF8ToUTF16(base::StrCat({
      "(() => {const wanted=", wanted, ", gone=", gone, R"JS(;
        if (!document.body) return null;
        const parts = [document.body.innerText];
        const roots = [document.body];
        for (const root of roots) {
          for (const el of root.querySelectorAll('*')) {
            if (!el.shadowRoot || !el.getClientRects().length) continue;
            roots.push(el.shadowRoot);
            for (const child of el.shadowRoot.children) {
              if (child.getClientRects().length && typeof child.innerText === 'string')
                parts.push(child.innerText);
            }
          }
        }
        return (parts.some(t => t.includes(wanted)) ? 1 : 0) |
               (parts.some(t => t.includes(gone)) ? 2 : 0);
      })())JS"}));
}

// True when the person's window shows `tab`: the tab in front, either pane of
// the split in front (each is on screen, only one is activated), or a tab
// shown anywhere else, such as one being shared or captured.
bool ShownToPerson(tabs::TabInterface& tab) {
  if (tab.IsActivated() || tab.IsVisible()) {
    return true;
  }
  const std::optional<split_tabs::SplitTabId> split = tab.GetSplit();
  BrowserWindowInterface* window = tab.GetBrowserWindowInterface();
  tabs::TabInterface* active =
      split && window ? window->GetTabStripModel()->GetActiveTab() : nullptr;
  return active && active->GetSplit() == split;
}

}  // namespace

// Waits for the page to settle: its document done loading, then (unless
// `quiet` is zero) `quiet` with no DOM/Shadow-DOM change across live frames,
// no resource load and no action, up to `cap`. Uses adaptive exact-remaining
// timers instead of fixed 50 ms polling or premature IPCs.
class SettleWaiter : public content::WebContentsObserver {
 public:
  using Done = base::OnceCallback<void(bool stable)>;
  SettleWaiter(content::WebContents* contents,
               base::TimeDelta cap,
               Done done,
               base::TimeDelta quiet = base::TimeDelta(),
               base::TimeTicks active = base::TimeTicks::Now())
      : content::WebContentsObserver(contents),
        done_(std::move(done)),
        quiet_(quiet),
        active_(active) {
    timer_.Start(FROM_HERE, cap,
                 base::BindOnce(&SettleWaiter::Finish, base::Unretained(this),
                                false));
    ScheduleCheck();
  }
  void DidStartLoading() override {
    active_ = base::TimeTicks::Now();
    check_timer_.Stop();
  }
  void DidStopLoading() override {
    active_ = base::TimeTicks::Now();
    InstallObserversOnNewFrames();
    ScheduleCheck();
  }
  void DidFinishNavigation(content::NavigationHandle* handle) override {
    if (handle->HasCommitted() && !handle->IsSameDocument()) {
      active_ = base::TimeTicks::Now();
      InstallObserversOnNewFrames();
      ScheduleCheck();
    }
  }
  void ResourceLoadComplete(
      content::RenderFrameHost*,
      const content::GlobalRequestID&,
      const GURL&,
      const blink::mojom::ResourceLoadInfo&) override {
    active_ = base::TimeTicks::Now();
    if (!asking_) {
      ScheduleCheck();
    }
  }
  void WebContentsDestroyed() override { Finish(false); }
  // Ends the wait early (stop()).
  void Cancel() { Finish(false); }

 private:
  void InstallObserversOnNewFrames() {
    if (!web_contents() || quiet_.is_zero()) {
      return;
    }
    web_contents()->GetPrimaryMainFrame()->ForEachRenderFrameHost(
        [](content::RenderFrameHost* frame) {
          if (frame->IsRenderFrameLive()) {
            RunInAuxWorld(
                frame, kQuietScript,
                content::RenderFrameHost::JavaScriptResultCallback());
          }
        });
  }

  void ScheduleCheck() {
    if (!done_ || !web_contents() || web_contents()->IsLoading()) {
      return;
    }
    if (quiet_.is_zero()) {
      Finish(true);
      return;
    }
    if (asking_) {
      return;
    }
    const base::TimeTicks now = base::TimeTicks::Now();
    const base::TimeDelta since_active = now - active_;
    if (since_active < quiet_) {
      check_timer_.Start(
          FROM_HERE, (quiet_ - since_active) + base::Milliseconds(1),
          base::BindOnce(&SettleWaiter::QueryFrames, base::Unretained(this)));
      return;
    }
    QueryFrames();
  }

  void QueryFrames() {
    if (!done_ || !web_contents() || web_contents()->IsLoading() || asking_) {
      return;
    }
    const base::TimeTicks now = base::TimeTicks::Now();
    if (now - active_ < quiet_) {
      ScheduleCheck();
      return;
    }
    std::vector<content::RenderFrameHost*> frames;
    web_contents()->GetPrimaryMainFrame()->ForEachRenderFrameHost(
        [&](content::RenderFrameHost* frame) {
          if (frame->IsRenderFrameLive()) {
            frames.push_back(frame);
          }
        });
    if (frames.empty()) {
      Finish(true);
      return;
    }
    asking_ = true;
    pending_frames_ = frames.size();
    min_dom_ms_ = std::numeric_limits<double>::infinity();
    for (content::RenderFrameHost* frame : frames) {
      RunInAuxWorld(frame, kQuietScript,
                    base::BindOnce(&SettleWaiter::OnQuiet,
                                   weak_factory_.GetWeakPtr()));
    }
  }

  void OnQuiet(base::Value result) {
    if (!done_) {
      return;
    }
    double ms = -1.0;
    if (const auto* dict = result.GetIfDict()) {
      if (auto dv = dict->FindDouble("ms")) {
        ms = *dv;
      }
    } else if (auto dv = result.GetIfDouble()) {
      ms = *dv;
    } else if (auto iv = result.GetIfInt()) {
      ms = static_cast<double>(*iv);
    }
    min_dom_ms_ = std::min(min_dom_ms_, ms < 0.0 ? 0.0 : ms);
    if (--pending_frames_ > 0) {
      return;
    }
    asking_ = false;
    if (!web_contents() || web_contents()->IsLoading()) {
      return;
    }
    const base::TimeTicks now = base::TimeTicks::Now();
    const double quiet_dom_ms =
        std::isfinite(min_dom_ms_) ? min_dom_ms_ : quiet_.InMillisecondsF();
    const base::TimeTicks dom = now - base::Milliseconds(quiet_dom_ms);
    const base::TimeDelta elapsed = now - std::max(active_, dom);
    if (elapsed >= quiet_) {
      Finish(true);
      return;
    }
    const base::TimeDelta remaining =
        std::max(quiet_ - elapsed, base::Milliseconds(1)) +
        base::Milliseconds(1);
    check_timer_.Start(
        FROM_HERE, remaining,
        base::BindOnce(&SettleWaiter::QueryFrames, base::Unretained(this)));
  }

  void Finish(bool stable) {
    if (!done_) {
      return;
    }
    timer_.Stop();
    check_timer_.Stop();
    Observe(nullptr);
    // `done_` may delete this.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(done_), stable));
  }

  Done done_;
  const base::TimeDelta quiet_;
  base::TimeTicks active_;
  bool asking_ = false;
  size_t pending_frames_ = 0;
  double min_dom_ms_ = 0.0;
  base::OneShotTimer timer_;
  base::OneShotTimer check_timer_;
  base::WeakPtrFactory<SettleWaiter> weak_factory_{this};
};

// Waits until every check of a Condition holds, up to `cap` (zero: checks
// once, when the page answers).
class ConditionWaiter : public content::WebContentsObserver {
 public:
  using Done = base::OnceCallback<void(bool met)>;
  ConditionWaiter(content::WebContents* contents,
                  Condition condition,
                  base::TimeDelta cap,
                  Done done)
      : content::WebContentsObserver(contents),
        condition_(std::move(condition)),
        done_(std::move(done)),
        last_activity_(base::TimeTicks::Now()),
        once_(cap.is_zero()) {
    if (!once_) {
      timer_.Start(FROM_HERE, cap,
                   base::BindOnce(&ConditionWaiter::Finish,
                                  base::Unretained(this), false));
      poll_.Start(FROM_HERE, kConditionPoll,
                  base::BindRepeating(&ConditionWaiter::Check,
                                      base::Unretained(this)));
    }
    Check();
  }
  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    if (navigation->HasCommitted()) {
      navigated_ |= navigation->IsInPrimaryMainFrame();
      if (pending_ > 0) {
        navigation_pending_ = true;
      }
      Check();
    }
  }
  void DidStartLoading() override { last_activity_ = base::TimeTicks::Now(); }
  void DidStopLoading() override { last_activity_ = base::TimeTicks::Now(); }
  void ResourceLoadComplete(
      content::RenderFrameHost*,
      const content::GlobalRequestID&,
      const GURL&,
      const blink::mojom::ResourceLoadInfo&) override {
    last_activity_ = base::TimeTicks::Now();
  }
  void TitleWasSet(content::NavigationEntry*) override { Check(); }
  void WebContentsDestroyed() override { Finish(false); }
  void Cancel() { Finish(false); }

 private:
  // The checks the browser answers itself.
  bool BrowserChecksHold() {
    content::WebContents& contents = *web_contents();
    const std::string url = contents.GetLastCommittedURL().spec();
    if (condition_.navigation && !navigated_) {
      return false;
    }
    if (condition_.url_includes &&
        url.find(*condition_.url_includes) == std::string::npos) {
      return false;
    }
    if (condition_.url_changed_from &&
        (contents.GetLastCommittedURL() != *condition_.url_changed_from) !=
            condition_.url_changed) {
      return false;
    }
    if (condition_.title_includes &&
        base::UTF16ToUTF8(contents.GetTitle()).find(
            *condition_.title_includes) == std::string::npos) {
      return false;
    }
    if (condition_.network_idle &&
        (contents.IsLoading() ||
         base::TimeTicks::Now() - last_activity_ < kNetworkIdle)) {
      return false;
    }
    return true;
  }

  void Check() {
    if (!done_ || !web_contents() || pending_ > 0) {
      return;
    }
    const bool browser = BrowserChecksHold();
    if (!browser) {
      if (once_) {
        Finish(false);
      }
      return;
    }
    const bool text = condition_.text_includes || condition_.text_gone;
    const bool presence = condition_.present.has_value();
    if (!text && !presence) {
      Finish(true);
      return;
    }
    text_found_ = false;
    gone_found_ = false;
    matches_ = 0;
    decorated_ = 0;
    presence_complete_ = true;
    std::vector<content::RenderFrameHost*> frames;
    web_contents()->GetPrimaryMainFrame()->ForEachRenderFrameHost(
        [&](content::RenderFrameHost* frame) {
          if (frame->IsRenderFrameLive()) {
            frames.push_back(frame);
          } else {
            presence_complete_ = false;
          }
        });
    presence_complete_ = presence_complete_ && !frames.empty();
    pending_ = frames.size() * (static_cast<size_t>(text) +
                                static_cast<size_t>(presence));
    if (text) {
      const auto script = TextScript(condition_);
      for (auto* frame : frames) {
        RunInAuxWorld(frame, script,
                      base::BindOnce(&ConditionWaiter::OnText,
                                     weak_factory_.GetWeakPtr()));
      }
    }
    if (presence) {
      const std::u16string script = PresenceScript(condition_);
      for (auto* frame : frames) {
        RunInAuxWorld(frame, script,
                      base::BindOnce(&ConditionWaiter::OnPresence,
                                     weak_factory_.GetWeakPtr()));
      }
    }
    if (pending_ == 0) {
      Settle();
    }
  }
  void OnText(base::Value value) {
    if (auto bits = value.GetIfInt()) {
      text_found_ |= (*bits & 1) != 0;
      gone_found_ |= (*bits & 2) != 0;
    } else {
      presence_complete_ = false;
    }
    Answered();
  }
  void OnPresence(base::Value value) {
    const auto* counts = value.GetIfDict();
    if (counts && counts->FindInt("exact") && counts->FindInt("decorated")) {
      matches_ += *counts->FindInt("exact");
      decorated_ += *counts->FindInt("decorated");
    } else {
      presence_complete_ = false;
    }
    Answered();
  }
  void Answered() {
    if (--pending_ == 0) {
      Settle();
    }
  }
  void Settle() {
    // Never satisfy a presence or text wait with the previous document's
    // answers. A committed navigation is itself the wakeup for a fresh read.
    if (navigation_pending_) {
      navigation_pending_ = false;
      Check();
      return;
    }
    bool met = BrowserChecksHold() &&
               (!condition_.text_includes || text_found_) &&
               (!condition_.text_gone || (presence_complete_ && !gone_found_));
    if (condition_.present) {
      if (!*condition_.present) {
        met = met && presence_complete_ && matches_ == 0 &&
              decorated_ == 0;
      } else if (!condition_.name.empty()) {
        // An exact name in any frame takes priority over badge noise.
        met = met && presence_complete_ &&
              (matches_ == 1 || (matches_ == 0 && decorated_ == 1));
      } else {
        met = met && matches_ > 0;
      }
    }
    if (met) {
      Finish(true);
    } else if (once_) {
      Finish(false);
    }
  }
  void Finish(bool met) {
    if (!done_) {
      return;
    }
    timer_.Stop();
    poll_.Stop();
    Observe(nullptr);
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(done_), met));
  }

  const Condition condition_;
  Done done_;
  base::TimeTicks last_activity_;
  const bool once_;
  bool navigated_ = false;
  size_t pending_ = 0;
  bool text_found_ = false;
  bool gone_found_ = false;
  int matches_ = 0;
  int decorated_ = 0;
  bool presence_complete_ = false;
  bool navigation_pending_ = false;
  base::OneShotTimer timer_;
  base::RepeatingTimer poll_;
  base::WeakPtrFactory<ConditionWaiter> weak_factory_{this};
};

// Presses keys in the surface's focused frame, as the keyboard would, and
// finishes when the renderer has acknowledged every event (or when the widget
// swaps/destroys due to a key-triggered navigation, preventing 10 s hangs).
class KeyPresser : public content::RenderWidgetHost::InputEventObserver,
                   public content::RenderWidgetHostObserver,
                   public content::WebContentsObserver {
 public:
  using Done = base::OnceCallback<void(bool ok)>;
  KeyPresser(content::WebContents& contents,
             const std::vector<KeyStroke>& strokes,
             int count,
             Done done)
      : content::WebContentsObserver(&contents),
        contents_(contents.GetWeakPtr()),
        done_(std::move(done)) {
    content::RenderFrameHost* frame = contents.GetFocusedFrame();
    if (!frame) {
      frame = contents.GetPrimaryMainFrame();
    }
    content::RenderWidgetHost* host = frame ? frame->GetRenderWidgetHost() : nullptr;
    if (!host) {
      Finish(false);
      return;
    }
    process_id_ = host->GetProcess()->GetDeprecatedID();
    routing_id_ = host->GetRoutingID();
    host->AddInputEventObserver(this);
    host->AddObserver(this);
    std::vector<input::NativeWebKeyboardEvent> events;
    for (int i = 0; i < count; ++i) {
      for (const KeyStroke& stroke : strokes) {
        Append(stroke, events);
      }
    }
    expected_ = events.size();
    guard_.Start(FROM_HERE, kKeyAckGuard,
                 base::BindOnce(&KeyPresser::Finish, base::Unretained(this),
                                false));
    for (const input::NativeWebKeyboardEvent& event : events) {
      host->ForwardKeyboardEvent(event);
    }
  }
  ~KeyPresser() override { Detach(); }

  // content::RenderWidgetHost::InputEventObserver:
  void OnInputEventAck(const content::RenderWidgetHost&,
                       blink::mojom::InputEventResultSource,
                       blink::mojom::InputEventResultState state,
                       const blink::WebInputEvent& event) override {
    if (!blink::WebInputEvent::IsKeyboardEventType(event.GetType()) || !done_) {
      return;
    }
    if (event.GetType() == blink::WebInputEvent::Type::kRawKeyDown &&
        !raw_downs_.empty()) {
      std::optional<Command> command = raw_downs_.front();
      raw_downs_.pop_front();
      if (command && state != blink::mojom::InputEventResultState::kConsumed) {
        Run(*command);
      }
    }
    if (++acked_ >= expected_) {
      Finish(true);
    }
  }

  // content::RenderWidgetHostObserver:
  void RenderWidgetHostDestroyed(content::RenderWidgetHost* widget_host) override {
    if (widget_host &&
        widget_host->GetProcess()->GetDeprecatedID() == process_id_ &&
        widget_host->GetRoutingID() == routing_id_) {
      // Clear IDs first so Detach() does not touch the dying host.
      process_id_ = -1;
      routing_id_ = -1;
      Finish(expected_ > 0);
    }
  }

  // content::WebContentsObserver:
  void RenderFrameHostChanged(content::RenderFrameHost* old_host,
                              content::RenderFrameHost* /*new_host*/) override {
    if (!old_host || !done_) {
      return;
    }
    content::RenderWidgetHost* old_rwh = old_host->GetRenderWidgetHost();
    if (old_rwh && old_rwh->GetProcess()->GetDeprecatedID() == process_id_ &&
        old_rwh->GetRoutingID() == routing_id_) {
      Finish(expected_ > 0);
    }
  }
  void DidFinishNavigation(content::NavigationHandle* handle) override {
    if (done_ && handle->IsInPrimaryMainFrame() && handle->HasCommitted() &&
        !handle->IsSameDocument()) {
      Finish(expected_ > 0);
    }
  }
  void WebContentsDestroyed() override { Finish(false); }

 private:
  enum class Command { kSelectAll, kCopy, kCut, kPaste, kPasteAndMatchStyle, kUndo, kRedo };

  static std::optional<Command> EditCommand(const KeyStroke& stroke) {
#if BUILDFLAG(IS_MAC)
    const int held = stroke.modifiers & (blink::WebInputEvent::kMetaKey |
                                         blink::WebInputEvent::kControlKey |
                                         blink::WebInputEvent::kAltKey);
    if (held != blink::WebInputEvent::kMetaKey) {
      return std::nullopt;
    }
    const bool shift = stroke.modifiers & blink::WebInputEvent::kShiftKey;
    switch (stroke.code) {
      case ui::DomCode::US_A:
        return shift ? std::nullopt : std::optional(Command::kSelectAll);
      case ui::DomCode::US_C:
        return shift ? std::nullopt : std::optional(Command::kCopy);
      case ui::DomCode::US_X:
        return shift ? std::nullopt : std::optional(Command::kCut);
      case ui::DomCode::US_V:
        return shift ? Command::kPasteAndMatchStyle : Command::kPaste;
      case ui::DomCode::US_Z:
        return shift ? Command::kRedo : Command::kUndo;
      default:
        return std::nullopt;
    }
#else
    return std::nullopt;
#endif
  }

  void Run(Command command) {
    if (!contents_) {
      return;
    }
    switch (command) {
      case Command::kSelectAll:
        contents_->SelectAll();
        break;
      case Command::kCopy:
        contents_->Copy();
        break;
      case Command::kCut:
        contents_->Cut();
        break;
      case Command::kPaste:
        contents_->Paste();
        break;
      case Command::kPasteAndMatchStyle:
        contents_->PasteAndMatchStyle();
        break;
      case Command::kUndo:
        contents_->Undo();
        break;
      case Command::kRedo:
        contents_->Redo();
        break;
    }
  }

  static input::NativeWebKeyboardEvent Event(blink::WebInputEvent::Type type,
                                             int modifiers,
                                             ui::DomCode code,
                                             ui::DomKey key,
                                             ui::KeyboardCode key_code,
                                             const std::u16string& text) {
    input::NativeWebKeyboardEvent event(type, modifiers, base::TimeTicks::Now());
    event.dom_code = static_cast<int>(code);
    event.dom_key = static_cast<int>(key);
    event.windows_key_code = key_code;
    event.native_key_code = ui::KeycodeConverter::DomCodeToNativeKeycode(code);
    for (size_t i = 0;
         i < text.size() && i + 1 < blink::WebKeyboardEvent::kTextLengthCap;
         ++i) {
      event.text[i] = text[i];
      event.unmodified_text[i] = text[i];
    }
    // Never a browser shortcut: an agent's Cmd+W must not close the tab.
    event.skip_if_unhandled = true;
    return event;
  }

  void Append(const KeyStroke& stroke,
              std::vector<input::NativeWebKeyboardEvent>& events) {
    struct Held {
      int flag;
      ui::DomCode code;
      ui::DomKey key;
      ui::KeyboardCode key_code;
    };
    const Held kHeld[] = {
        {blink::WebInputEvent::kControlKey, ui::DomCode::CONTROL_LEFT,
         ui::DomKey(ui::DomKey::CONTROL), ui::VKEY_CONTROL},
        {blink::WebInputEvent::kAltKey, ui::DomCode::ALT_LEFT,
         ui::DomKey(ui::DomKey::ALT), ui::VKEY_MENU},
        {blink::WebInputEvent::kShiftKey, ui::DomCode::SHIFT_LEFT,
         ui::DomKey(ui::DomKey::SHIFT), ui::VKEY_SHIFT},
        {blink::WebInputEvent::kMetaKey, ui::DomCode::META_LEFT,
         ui::DomKey(ui::DomKey::META), ui::VKEY_LWIN},
    };
    int down = 0;
    for (const Held& held : kHeld) {
      if (stroke.modifiers & held.flag) {
        down |= held.flag;
        events.push_back(Event(blink::WebInputEvent::Type::kRawKeyDown,
                               down | blink::WebInputEvent::kIsLeft, held.code,
                               held.key, held.key_code, std::u16string()));
        raw_downs_.push_back(std::nullopt);
      }
    }
    events.push_back(Event(blink::WebInputEvent::Type::kRawKeyDown, down,
                           stroke.code, stroke.key, stroke.key_code,
                           stroke.text));
    raw_downs_.push_back(EditCommand(stroke));
    const bool typing = !(down & (blink::WebInputEvent::kControlKey |
                                  blink::WebInputEvent::kMetaKey));
    if (!stroke.text.empty() && typing) {
      events.push_back(Event(blink::WebInputEvent::Type::kChar, down,
                             stroke.code, stroke.key, stroke.key_code,
                             stroke.text));
    }
    events.push_back(Event(blink::WebInputEvent::Type::kKeyUp, down,
                           stroke.code, stroke.key, stroke.key_code,
                           std::u16string()));
    for (auto it = std::rbegin(kHeld); it != std::rend(kHeld); ++it) {
      if (stroke.modifiers & it->flag) {
        down &= ~it->flag;
        events.push_back(Event(blink::WebInputEvent::Type::kKeyUp,
                               down | blink::WebInputEvent::kIsLeft, it->code,
                               it->key, it->key_code, std::u16string()));
      }
    }
  }

  void Detach() {
    Observe(nullptr);
    if (process_id_ != -1) {
      if (content::RenderWidgetHost* host =
              content::RenderWidgetHost::FromID(process_id_, routing_id_)) {
        host->RemoveInputEventObserver(this);
        host->RemoveObserver(this);
      }
      process_id_ = -1;
      routing_id_ = -1;
    }
  }

  void Finish(bool ok) {
    if (!done_) {
      return;
    }
    guard_.Stop();
    Detach();
    // `done_` may delete this.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(done_), ok));
  }

  base::WeakPtr<content::WebContents> contents_;
  Done done_;
  int process_id_ = -1;
  int routing_id_ = -1;
  size_t expected_ = 0;
  size_t acked_ = 0;
  std::deque<std::optional<Command>> raw_downs_;
  base::OneShotTimer guard_;
};

// One agent surface this session owns. It also reports the downloads its pages
// start (downloadStarted, downloadDone).
class Handler::Surface : public content::WebContentsObserver,
                         public content::DownloadManager::Observer,
                         public download::DownloadItem::Observer {
 public:
  // Out of line, after Batch is complete.
  Surface(Handler* handler,
          content::WebContents* contents,
          std::string chat,
          std::string space_id,
          uint64_t serial,
          ConfirmationDelegate::Mode confirmations);

  ~Surface() override;

  // Stops watching the contents, which is going away or being released.
  void Detach() { Observe(nullptr); }

  const std::string& id() const { return id_; }
  uint64_t serial() const { return serial_; }
  const std::string& chat() const { return chat_; }
  const std::string& space_id() const { return space_id_; }
  content::WebContents* contents() { return web_contents(); }

  // A headless surface: its page is in no window, and this surface owns the
  // page's delegate until the page is destroyed.
  bool headless() const { return !!headless_delegate_; }
  void set_headless(std::unique_ptr<HeadlessSurfaceDelegate> delegate) {
    headless_delegate_ = std::move(delegate);
  }
  const gfx::Size& headless_size() const { return headless_size_; }
  void set_headless_size(const gfx::Size& size) { headless_size_ = size; }
  base::TimeTicks last_page_activity() const { return last_page_activity_; }
  base::TimeTicks latest_observation_time() const {
    return latest_observation_time_;
  }
  int64_t latest_dom_seq() const { return latest_dom_seq_; }
  void set_latest_dom_seq(int64_t seq) { latest_dom_seq_ = seq; }
  ::actor::ActorSurfaceHandle handle() {
    return ::actor::ActorSurfaceHandle::From(web_contents());
  }
  ::actor::ActorKeyedService* service() {
    return ::actor::ActorKeyedService::Get(web_contents()->GetBrowserContext());
  }

  ConfirmationDelegate& confirmations() { return *confirmations_; }

  uint64_t capture_generation() const { return capture_generation_; }
  bool MatchesDocument() const {
    return latest_apc_ && web_contents()->GetPrimaryMainFrame() &&
           latest_apc_->main_frame_data()
                   .document_identifier()
                   .serialized_token() ==
               optimization_guide::DocumentIdentifierUserData::
                   GetOrCreateForCurrentDocument(
                       web_contents()->GetPrimaryMainFrame())
                       ->serialized_token();
  }
  // Whether this session may picture the surface now: its own surface, in the
  // Space it observed, the document it observed, not paused or stopping. A
  // headless page is pictured like a tab. Ongoing subresource loading
  // (`IsLoading()`) does not block capture; FetchPageContext verifies the
  // document token atomically after capture.
  std::optional<Response> CheckCapture(const std::string& space,
                                       int observation) {
    if (!paused_.empty()) {
      return Error("surface-busy", "surface paused");
    }
    if (stopping_) {
      return Error("blocked-policy", "surface stopping");
    }
    auto* contents = web_contents();
    if (!contents || !contents->GetPrimaryMainFrame()) {
      return Error("surface-unknown");
    }
    if (!contents->GetRenderWidgetHostView()) {
      return Error("needs-user", "render widget view unavailable");
    }
    auto* marker = AgentSurface::From(contents);
    auto* actor = service();
    auto* task = actor && task_id_ ? actor->GetTask(*task_id_) : nullptr;
    const auto profile = FindSpaceProfile(space, std::nullopt);
    if (!task || !task->IsActingOnActorSurface(handle()) ||
        space.empty() || space != space_id_ || !profile ||
        profile->profile != contents->GetBrowserContext() || !marker) {
      return Error("blocked-policy",
                   "read the owned tab again; use handoff on protected pages");
    }
    if (marker->scope().navigation() == OriginScope::Navigation::kScoped &&
        !marker->scope().Allows(
            contents->GetPrimaryMainFrame()->GetLastCommittedOrigin())) {
      return Error("blocked-origin", "origin outside surface scope");
    }
    if (!MatchesDocument() || observation != latest_observation_) {
      return Error("stale-ref", "the document changed; observe again");
    }
    return std::nullopt;
  }
  bool CanCapture(const std::string& space, int observation) {
    return !CheckCapture(space, observation).has_value();
  }
  bool busy() const { return busy_; }
  void set_busy(bool busy) { busy_ = busy; }
  // The page asked to close its own window (window.close()).
  void set_closed_by_page() { closed_by_page_ = true; }
  bool stopping() const { return stopping_; }
  void set_stopping(bool stopping) {
    if (stopping) {
      ++capture_generation_;
    }
    stopping_ = stopping;
  }
  // "paused-user" or "paused-approval" while paused, else empty. Actions wait
  // at the dispatch boundary until resume().
  const std::string& paused() const { return paused_; }
  // Sends taskStateChanged when the state changes. Out of line, after Batch
  // is complete.
  void SetPaused(std::string state, std::string_view reason);
  std::string State() const {
    return !paused_.empty() ? paused_ : busy_ ? "acting" : "idle";
  }
  Batch* batch() { return batch_.get(); }
  void set_batch(std::unique_ptr<Batch> batch);
  std::unique_ptr<Batch> TakeBatch() { return std::move(batch_); }

  int latest_observation() const { return latest_observation_; }
  bool ClaimApprovedObservation(int observation_id) {
    if (last_approved_observation_ == observation_id) {
      return false;
    }
    last_approved_observation_ = observation_id;
    return true;
  }
  const optimization_guide::proto::AnnotatedPageContent* latest_apc() const {
    return latest_apc_.get();
  }

  // A live task holding this surface, or a new one.
  void EnsureTask(base::OnceCallback<void(bool ok)> done) {
    ::actor::ActorKeyedService* actor = service();
    if (!actor) {
      std::move(done).Run(false);
      return;
    }
    if (task_id_ && !IsDeadTask(actor->GetTask(*task_id_))) {
      std::move(done).Run(true);
      return;
    }
    // The delegate answers the actor's confirmations (decision 18): refused
    // at once unless this surface asks its session.
    task_id_ = actor->CreateTaskWithDelegate(
        ::actor::TaskSourceInfo(
            ::actor::TaskSourceInfo::Client::kExperimentalActor,
            ::actor::ActorKeyedService::kAuxAgentTaskSource),
        ::actor::GetNullEnterprisePolicyChecker(), confirmations_->GetWeakPtr());
    ::actor::ActorTask* task = actor->GetTask(*task_id_);
    if (!task) {
      task_id_.reset();
      std::move(done).Run(false);
      return;
    }
    task->AddActorSurface(
        handle(), /*stop_task_on_detach=*/true,
        base::BindOnce(
            [](base::WeakPtr<Surface> surface,
               base::OnceCallback<void(bool)> done,
               ::actor::mojom::ActionResultPtr result) {
              const bool ok = surface && result && ::actor::IsOk(*result);
              if (!ok && surface) {
                surface->StopTask();
              }
              std::move(done).Run(ok);
            },
            weak_factory_.GetWeakPtr(), std::move(done)));
  }

  std::optional<::actor::TaskId> task_id() const { return task_id_; }

  void StopTask() {
    if (task_id_) {
      if (::actor::ActorKeyedService* actor = service()) {
        actor->StopTask(*task_id_,
                        ::actor::ActorTask::StoppedReason::kStoppedByUser);
      }
      task_id_.reset();
    }
  }

  // Redacts and stores an observation; returns it for the wire. With `since`
  // naming the latest observation (with matching scope) and identical page
  // content, or with `since_hash` matching the scoped APC's SHA-256 digest,
  // the answer says unchanged without carrying `apc`. `viewport` sends only
  // what is on screen; the stored copy stays whole. Avoids double-serializing
  // the full-page proto when `viewport` is true and `since` is absent.
  std::unique_ptr<AuxActor::Observation> Record(
      optimization_guide::proto::AnnotatedPageContent apc,
      std::optional<int> since = std::nullopt,
      bool viewport = false,
      std::optional<std::string_view> since_hash = std::nullopt) {
    std::vector<Redaction> redactions = Redact(apc);
    const bool need_full_hash = !viewport || since.has_value();

    std::string full_bytes;
    std::string full_hash;
    if (need_full_hash) {
      apc.SerializeToString(&full_bytes);
      full_hash = ContentHashHex(full_bytes);
    }

    std::string wire_bytes;
    std::string scope_hash;
    if (viewport) {
      optimization_guide::proto::AnnotatedPageContent shown = apc;
      KeepViewport(shown);
      shown.SerializeToString(&wire_bytes);
      scope_hash = ContentHashHex(wire_bytes);
    } else {
      wire_bytes = std::move(full_bytes);
      scope_hash = full_hash;
    }

    if (since && latest_full_hash_.empty() && latest_apc_) {
      std::string prior_full;
      latest_apc_->SerializeToString(&prior_full);
      latest_full_hash_ = ContentHashHex(prior_full);
    }

    const bool since_id_matches =
        since && *since == latest_observation_ && latest_observation_ != 0 &&
        viewport == latest_scope_viewport_ && !full_hash.empty() &&
        full_hash == latest_full_hash_;
    const bool since_hash_matches =
        since_hash && !since_hash->empty() && *since_hash == scope_hash;
    const bool unchanged = since_id_matches || since_hash_matches;

    const bool same_full =
        !full_hash.empty() && !latest_full_hash_.empty() &&
        full_hash == latest_full_hash_;
    const bool same_viewport_unchanged =
        unchanged && viewport && latest_observation_ != 0 && MatchesDocument();
    const bool update_latest =
        latest_observation_ == 0 ||
        (!same_viewport_unchanged && (!unchanged || !same_full));
    if (update_latest) {
      latest_observation_ += 1;
      latest_full_hash_ = std::move(full_hash);
    }
    latest_scope_viewport_ = viewport;
    latest_observation_time_ = base::TimeTicks::Now();
    latest_dom_seq_ = -1;

    auto observation = BuildObservation(
        *web_contents(), apc, latest_observation_, std::move(redactions),
        unchanged ? std::string() : std::move(wire_bytes),
        std::move(scope_hash), viewport, unchanged);
    if (update_latest) {
      latest_apc_ =
          std::make_unique<optimization_guide::proto::AnnotatedPageContent>(
              std::move(apc));
    }
    if (web_contents() && web_contents()->GetPrimaryMainFrame() &&
        web_contents()->GetPrimaryMainFrame()->IsRenderFrameLive()) {
      const int stamped_obs = latest_observation_;
      RunInAuxWorld(
          web_contents()->GetPrimaryMainFrame(), kQuietScript,
          base::BindOnce(&Surface::OnDomEpochStamped,
                         weak_factory_.GetWeakPtr(), stamped_obs));
    }
    return observation;
  }

  void OnDomEpochStamped(int observation_id, base::Value value) {
    if (observation_id != latest_observation_) {
      return;
    }
    if (const auto* dict = value.GetIfDict()) {
      if (auto seq = dict->FindDouble("seq")) {
        latest_dom_seq_ = static_cast<int64_t>(*seq);
      } else if (auto iseq = dict->FindInt("seq")) {
        latest_dom_seq_ = *iseq;
      }
    }
  }

  std::unique_ptr<AuxActor::Surface> ToProtocol() {
    auto surface = AuxActor::Surface::Create()
                       .SetSurfaceId(id_)
                       .SetKind(headless() ? "headless" : "background-tab")
                       .SetSpaceId(space_id_)
                       .SetUrl(web_contents()->GetLastCommittedURL().spec())
                       .SetOrigin(MainFrameOrigin(*web_contents()))
                       .SetState(State())
                       .Build();
    // The page's DevTools target, so the daemon can list it as the chat's
    // tab. It grants nothing: the session already sees every target.
    surface->SetTargetId(
        content::DevToolsAgentHost::GetOrCreateFor(web_contents())->GetId());
    const PaneMeta pane_meta = ReadPaneMeta(*web_contents());
    if (pane_meta.ghost) {
      surface->SetGhost(true);
    }
    if (!pane_meta.split_id.empty()) {
      surface->SetSplitId(pane_meta.split_id);
    }
    if (!pane_meta.pane.empty()) {
      surface->SetPane(pane_meta.pane);
    }
    return surface;
  }

  // content::WebContentsObserver:
  void RenderFrameCreated(content::RenderFrameHost*) override {
    ++capture_generation_;
    last_page_activity_ = base::TimeTicks::Now();
  }
  void RenderFrameDeleted(content::RenderFrameHost*) override {
    ++capture_generation_;
    last_page_activity_ = base::TimeTicks::Now();
  }
  void DidStartLoading() override {
    last_page_activity_ = base::TimeTicks::Now();
  }
  void DidStopLoading() override {
    last_page_activity_ = base::TimeTicks::Now();
  }
  void ResourceLoadComplete(
      content::RenderFrameHost*,
      const content::GlobalRequestID&,
      const GURL&,
      const blink::mojom::ResourceLoadInfo&) override {
    last_page_activity_ = base::TimeTicks::Now();
  }
  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    if (!navigation->HasCommitted()) {
      return;
    }
    ++capture_generation_;
    last_page_activity_ = base::TimeTicks::Now();
    latest_dom_seq_ = -1;
    if (navigation->IsInPrimaryMainFrame()) {
      if (headless() && !navigation->IsSameDocument()) {
        ApplyHeadlessGeometry(web_contents(), headless_size_);
      }
      handler_->frontend_->Navigated(
          id_, navigation->GetURL().spec(),
          OriginString(url::Origin::Create(navigation->GetURL())),
          navigation->IsSameDocument());
    }
  }
  void PrimaryMainFrameRenderProcessGone(
      base::TerminationStatus status) override {
    ++capture_generation_;
    handler_->frontend_->Crashed(id_);
  }
  // content::DownloadManager::Observer:
  void OnDownloadCreated(content::DownloadManager*,
                         download::DownloadItem* item) override {
    if (content::DownloadItemUtils::GetWebContents(item) != web_contents() ||
        !web_contents()) {
      return;
    }
    item->AddObserver(this);
    downloads_.insert(item);
    OnDownloadUpdated(item);
  }
  void ManagerGoingDown(content::DownloadManager* manager) override {
    StopDownloads();
  }
  // download::DownloadItem::Observer:
  void OnDownloadUpdated(download::DownloadItem* item) override {
    const std::string& guid = item->GetGuid();
    if (!announced_.contains(guid) &&
        (!item->GetTargetFilePath().empty() || item->IsDone())) {
      announced_.insert(guid);
      handler_->frontend_->DownloadStarted(
          id_, guid, item->GetURL().spec(),
          item->GetFileNameToReportUser().AsUTF8Unsafe(),
          item->GetTargetFilePath().AsUTF8Unsafe(), item->GetMimeType(),
          static_cast<double>(item->GetTotalBytes()));
    }
    if (item->IsDone()) {
      std::string_view state = "complete";
      if (item->GetState() == download::DownloadItem::CANCELLED) {
        state = "cancelled";
      } else if (item->GetState() == download::DownloadItem::INTERRUPTED) {
        state = "interrupted";
      }
      handler_->frontend_->DownloadDone(
          id_, guid, std::string(state),
          item->GetTargetFilePath().AsUTF8Unsafe(),
          static_cast<double>(item->GetReceivedBytes()));
      item->RemoveObserver(this);
      downloads_.erase(item);
    }
  }
  void OnDownloadDestroyed(download::DownloadItem* item) override {
    item->RemoveObserver(this);
    downloads_.erase(item);
  }
  void StopDownloads() {
    for (download::DownloadItem* item : downloads_) {
      item->RemoveObserver(this);
    }
    downloads_.clear();
    if (download_manager_) {
      download_manager_->RemoveObserver(this);
      download_manager_ = nullptr;
    }
  }

  void WebContentsDestroyed() override {
    // Only the profile going away destroys a headless page from outside.
    handler_->OnSurfaceGone(this, headless()         ? "profile-shutdown"
                                  : closed_by_page_  ? "page-closed"
                                  : window_closing_  ? "window-closed"
                                                     : "user-closed");
  }

 private:
  // Selecting the agent's tab no longer pauses it (D-4): the user watches the
  // agent work. A take-over is explicit (pause with reason "user").
  void WillDetach(tabs::TabInterface* tab,
                  tabs::TabInterface::DetachReason reason) {
    BrowserWindowInterface* window = tab->GetBrowserWindowInterface();
    window_closing_ = reason == tabs::TabInterface::DetachReason::kDelete &&
                      window && window->GetTabStripModel()->closing_all();
  }

  const raw_ptr<Handler> handler_;
  const uint64_t serial_;
  const std::string id_;
  const std::string chat_;
  const std::string space_id_;
  std::optional<::actor::TaskId> task_id_;
  int latest_observation_ = 0;
  int last_approved_observation_ = 0;
  std::unique_ptr<optimization_guide::proto::AnnotatedPageContent> latest_apc_;
  // Lowercase SHA-256 hex of the latest full observation's serialized APC and
  // whether the latest observation was viewport-scoped, for `since`.
  std::string latest_full_hash_;
  bool latest_scope_viewport_ = false;
  base::TimeTicks last_page_activity_;
  base::TimeTicks latest_observation_time_;
  int64_t latest_dom_seq_ = -1;
  gfx::Size headless_size_ = kHeadlessSize;
  raw_ptr<content::DownloadManager> download_manager_ = nullptr;
  std::set<raw_ptr<download::DownloadItem>> downloads_;
  std::set<std::string> announced_;
  uint64_t capture_generation_ = 0;
  bool busy_ = false;
  bool stopping_ = false;
  bool window_closing_ = false;
  bool closed_by_page_ = false;
  std::string paused_;
  std::unique_ptr<Batch> batch_;
  std::unique_ptr<HeadlessSurfaceDelegate> headless_delegate_;
  // Destroyed with the surface, refusing what still waits.
  std::unique_ptr<ConfirmationDelegate> confirmations_;
  base::CallbackListSubscription detach_subscription_;
  base::WeakPtrFactory<Surface> weak_factory_{this};
};

// Parses "[aux_hit_node_id=<id>,tag=<tag>]" attached by ToolBase on
// kTargetNodeInteractionPointObscured.
bool ParseCoveredHit(std::string_view message,
                     int* out_node_id,
                     std::string* out_tag) {
  constexpr std::string_view kPrefix = "[aux_hit_node_id=";
  const size_t start = message.find(kPrefix);
  if (start == std::string_view::npos) {
    return false;
  }
  const size_t id_start = start + kPrefix.size();
  const size_t comma = message.find(",tag=", id_start);
  if (comma == std::string_view::npos) {
    return false;
  }
  const size_t end = message.find(']', comma + 5);
  if (end == std::string_view::npos) {
    return false;
  }
  int node_id = 0;
  if (!base::StringToInt(message.substr(id_start, comma - id_start),
                         &node_id)) {
    return false;
  }
  *out_node_id = node_id;
  *out_tag = std::string(message.substr(comma + 5, end - (comma + 5)));
  return true;
}

// Walks `node` to locate `target_id` inside `doc_id` and records its ancestor
// chain of DOM node IDs (from outermost to `target_id`).
bool FindDomAncestorIds(
    const optimization_guide::proto::ContentNode& node,
    const std::string& current_doc,
    const std::string& target_doc,
    int target_id,
    std::vector<int>* path) {
  const auto& attrs = node.content_attributes();
  const int node_id = attrs.common_ancestor_dom_node_id();
  const bool pushed = current_doc == target_doc && node_id > 0;
  if (pushed) {
    path->push_back(node_id);
    if (node_id == target_id) {
      return true;
    }
  }
  std::string child_doc = current_doc;
  if (attrs.has_iframe_data() && attrs.iframe_data().has_frame_data()) {
    const std::string& sub =
        attrs.iframe_data().frame_data().document_identifier().serialized_token();
    if (!sub.empty()) {
      child_doc = sub;
    }
  }
  for (const auto& child : node.children_nodes()) {
    if (FindDomAncestorIds(child, child_doc, target_doc, target_id, path)) {
      return true;
    }
  }
  if (pushed) {
    path->pop_back();
  }
  return false;
}

std::unique_ptr<AuxActor::CoveringTarget> BuildCoveringTarget(
    const optimization_guide::proto::AnnotatedPageContent* apc,
    const std::string& doc_id,
    int hit_node_id,
    std::string_view tag,
    std::string* out_detail) {
  auto covering = AuxActor::CoveringTarget::Create().Build();
  if (!tag.empty()) {
    covering->SetTag(std::string(tag));
  }
  std::string matched_ref;
  std::string matched_role;
  std::string matched_name;
  if (apc && !doc_id.empty() && hit_node_id > 0) {
    const auto targets = DescribeTargets(*apc);
    const std::string direct_ref = MakeRef(doc_id, hit_node_id);
    if (auto it = targets.find(direct_ref); it != targets.end()) {
      matched_ref = direct_ref;
      matched_role = it->second.role;
      matched_name = it->second.name;
    } else {
      std::vector<int> ancestors;
      const std::string& main_doc =
          apc->main_frame_data().document_identifier().serialized_token();
      if (FindDomAncestorIds(apc->root_node(), main_doc, doc_id, hit_node_id,
                             &ancestors)) {
        for (auto rit = ancestors.rbegin(); rit != ancestors.rend(); ++rit) {
          const std::string cand = MakeRef(doc_id, *rit);
          if (auto anc_it = targets.find(cand); anc_it != targets.end()) {
            matched_ref = cand;
            matched_role = anc_it->second.role;
            matched_name = anc_it->second.name;
            break;
          }
        }
      }
      if (matched_ref.empty()) {
        matched_ref = direct_ref;
      }
    }
  }
  if (!matched_ref.empty()) {
    covering->SetRef(matched_ref);
  }
  if (!matched_role.empty()) {
    covering->SetRole(matched_role);
  }
  if (!matched_name.empty()) {
    covering->SetName(matched_name);
  }
  if (out_detail) {
    if (!matched_role.empty() && !matched_name.empty()) {
      *out_detail =
          base::StrCat({"covered by ", matched_role, " \"", matched_name, "\""});
    } else if (!matched_role.empty()) {
      *out_detail = base::StrCat({"covered by ", matched_role});
    } else if (!tag.empty()) {
      *out_detail = base::StrCat({"covered by <", tag, ">"});
    }
  }
  return covering;
}

// One act(): runs its actions one at a time, so each is checked against scope
// and stop at its own dispatch boundary, then settles and observes once.
class Handler::Batch {
 public:
  struct Options {
    bool stop_on_failure = true;
    base::TimeDelta settle_cap = kSettleCap;
    base::TimeDelta settle_quiet = kSettleQuietLocal;
    // "page", "viewport" or "none".
    std::string observe = "page";
    bool since = false;
  };

  Batch(Handler* handler,
        Surface* surface,
        std::vector<PlannedAction> actions,
        Options options,
        int observation_id,
        std::optional<url::Origin> approved_origin,
        std::unique_ptr<ActCallback> callback)
      : handler_(handler),
        surface_(surface),
        actions_(std::move(actions)),
        options_(std::move(options)),
        observation_id_(observation_id),
        planned_observation_(observation_id),
        approved_origin_(std::move(approved_origin)),
        paused_at_start_(!surface->paused().empty()),
        callback_(std::move(callback)),
        results_(std::make_unique<protocol::Array<AuxActor::ActionResult>>()) {}

  void Start() {
    surface_->EnsureTask(
        base::BindOnce(&Batch::OnTask, weak_factory_.GetWeakPtr()));
  }

  // The surface closed mid-batch: answer now. The action in flight may have
  // reached the page; the rest didn't run.
  void Abort() {
    ClearApproval();
    settle_waiter_.reset();
    condition_waiter_.reset();
    presser_.reset();
    weak_factory_.InvalidateWeakPtrs();
    if (next_ > results_->size()) {
      Fail(actions_[next_ - 1], base::TimeDelta(), "surface-unknown", true);
    }
    while (next_ < actions_.size()) {
      Fail(actions_[next_++], base::TimeDelta(), "surface-unknown", false);
    }
    callback_->sendSuccess(kContract, std::move(results_), MakeTiming(),
                           nullptr);
  }

  // stop(): ends a settle or wait early. Upstream ends an action in flight.
  void Cancel() {
    ClearApproval();
    if (settle_waiter_) {
      settle_waiter_->Cancel();
    }
    if (condition_waiter_) {
      condition_waiter_->Cancel();
    }
  }

  bool AllowsApprovedOrigin(const url::Origin& origin) const {
    return approved_in_flight_ && approved_origin_->IsSameOriginWith(origin);
  }

 private:
  bool HasCurrentObservation() const {
    return observation_id_ != 0 &&
           observation_id_ == surface_->latest_observation() &&
           surface_->MatchesDocument();
  }

  // An older observation can still act if every referenced target identifies
  // its control by role or name on the live page.
  bool AllRefsDescribed() const {
    bool any = false;
    for (const PlannedAction& action : actions_) {
      for (const auto* target : {&action.target, &action.drag_destination}) {
        if (!*target || !(*target)->ref) {
          continue;
        }
        if (!(*target)->HasIdentity()) {
          return false;
        }
        any = true;
      }
    }
    return any;
  }

  void ClearApproval() {
    approved_in_flight_ = false;
    navigation_approval_.RunAndReset();
  }

  content::WebContents& contents() { return *surface_->contents(); }

  void OnTask(bool ok) {
    if (!ok) {
      for (PlannedAction& action : actions_) {
        if (surface_->stopping()) {
          Add(action, "cancelled", false, base::TimeDelta(), "cancelled");
        } else {
          Fail(action, base::TimeDelta(), "internal", false);
        }
      }
      next_ = actions_.size();
      Finish(nullptr);
      return;
    }
    const bool rescue = !approved_origin_ && AllRefsDescribed();
    if (!HasCurrentObservation() && !paused_at_start_ && !rescue) {
      // Planned from an older observation: nothing runs.
      RunInAuxWorld(contents().GetPrimaryMainFrame(), kQuietScript,
                    content::RenderFrameHost::JavaScriptResultCallback());
      for (PlannedAction& action : actions_) {
        Fail(action, base::TimeDelta(), "stale-ref", false);
      }
      next_ = actions_.size();
      Settle();
      return;
    }
    // If the first action needs identity and our cached observation has a
    // stamped DOM epoch with no browser-observed activity since, query the
    // lightweight DOM epoch (~0.5 ms) so we can skip a full pre-action
    // GetAIPageContent when the DOM hasn't mutated.
    const bool can_reuse_observation =
        HasCurrentObservation() && surface_->latest_apc() &&
        surface_->latest_dom_seq() > 0 && !actions_.empty() &&
        NeedsIdentity(actions_.front()) && !actions_.front().insertion &&
        surface_->last_page_activity() <= surface_->latest_observation_time() &&
        !contents().IsLoading() &&
        contents().GetPrimaryMainFrame()->IsRenderFrameLive();
    if (can_reuse_observation) {
      RunInAuxWorld(contents().GetPrimaryMainFrame(), kQuietScript,
                    base::BindOnce(&Batch::OnBatchEpoch,
                                   weak_factory_.GetWeakPtr()));
      return;
    }
    // The settle measures DOM changes from here on.
    RunInAuxWorld(contents().GetPrimaryMainFrame(), kQuietScript,
                  content::RenderFrameHost::JavaScriptResultCallback());
    Next();
  }

  void OnBatchEpoch(base::Value value) {
    int64_t seq = -1;
    if (const auto* dict = value.GetIfDict()) {
      if (auto v = dict->FindDouble("seq")) {
        seq = static_cast<int64_t>(*v);
      } else if (auto iv = dict->FindInt("seq")) {
        seq = *iv;
      }
    }
    pre_action_cache_valid_ =
        seq > 0 && seq == surface_->latest_dom_seq() &&
        HasCurrentObservation() && surface_->latest_apc() &&
        surface_->last_page_activity() <= surface_->latest_observation_time() &&
        !contents().IsLoading();
    Next();
  }

  bool CheckTarget(std::optional<PlannedTarget>& target,
                   const std::map<std::string, TargetInfo>& targets,
                   std::string* remapped) {
    if (!target || !target->HasIdentity()) {
      return true;
    }
    const std::string ref =
        MakeRef(target->ref->document_identifier, target->ref->dom_node_id);
    const auto found = targets.find(ref);
    if (found != targets.end() && target->MatchesRecord(found->second) &&
        Matches(found->second, target->role, target->name, target->scope_role,
                target->scope_text)) {
      return true;
    }
    if (approved_origin_ || target->exact_ref) {
      return false;
    }
    std::optional<std::string> replacement;
    for (const auto& [candidate, info] : targets) {
      if (std::string_view(candidate).substr(0, candidate.rfind(':')) ==
              target->ref->document_identifier &&
          target->MatchesRecord(info) &&
          Matches(info, target->role, target->name, target->scope_role,
                  target->scope_text)) {
        if (replacement) {
          return false;
        }
        replacement = candidate;
      }
    }
    auto parsed = replacement ? ParseRef(*replacement) : std::nullopt;
    if (!parsed) {
      return false;
    }
    target->point = ::actor::PageTarget(::actor::DomNode{
        .node_id = parsed->dom_node_id,
        .document_identifier = parsed->document_identifier});
    target->ref = std::move(parsed);
    if (remapped) {
      *remapped = *replacement;
    }
    return true;
  }

  void OnChecked(PlannedAction* action,
                 optimization_guide::AIPageContentResultOrError result) {
    if (Skip(*action)) {
      Next();
      return;
    }
    if (!result.has_value()) {
      Fail(*action, base::TimeDelta(), "target-moved", false);
      Next();
      return;
    }
    // This private observation checks live identity without consuming a wire
    // observation ID or taking away the caller's unchanged reply.
    auto& apc = result->proto;
    const auto* document = optimization_guide::DocumentIdentifierUserData::
        GetOrCreateForCurrentDocument(contents().GetPrimaryMainFrame());
    if (apc.main_frame_data().document_identifier().serialized_token() !=
        document->serialized_token()) {
      Fail(*action, base::TimeDelta(), "target-moved", false);
      Next();
      return;
    }
    auto targets = DescribeTargets(apc);
    if (action->insertion) {
      Redact(apc);
    }
    CheckAndDispatch(action, targets, apc);
  }

  void CheckAndDispatch(
      PlannedAction* action,
      const std::map<std::string, TargetInfo>& targets,
      const optimization_guide::proto::AnnotatedPageContent& apc) {
    if (!CheckTarget(action->target, targets, &action->remapped) ||
        !CheckTarget(action->drag_destination, targets, nullptr)) {
      Fail(*action, base::TimeDelta(), "target-moved", false);
      Next();
      return;
    }
    if (action->insertion && action->target && action->target->ref) {
      const auto state = ReadControl(apc, *action->target->ref);
      if (state && !state->redacted) {
        action->expected_value = action->prepend
                                     ? *action->insertion + state->value
                                     : state->value + *action->insertion;
      }
    }
    Dispatch(*action);
  }

  bool Skip(PlannedAction& action) {
    if (surface_->stopping()) {
      Add(action, "cancelled", false, base::TimeDelta(), "cancelled");
      return true;
    }
    if (!surface_->paused().empty()) {
      if (paused_at_start_) {
        Fail(action, base::TimeDelta(), "paused", false);
      } else {
        Add(action, "cancelled", false, base::TimeDelta(), "paused");
      }
      return true;
    }
    if (failed_ && options_.stop_on_failure) {
      Add(action, "skipped", false, base::TimeDelta(), {});
      return true;
    }
    return false;
  }

  static bool NeedsIdentity(const PlannedAction& action) {
    return (action.target && action.target->HasIdentity()) ||
           (action.drag_destination && action.drag_destination->HasIdentity());
  }

  void Next() {
    while (next_ < actions_.size()) {
      PlannedAction& action = actions_[next_++];
      if (Skip(action)) {
        continue;
      }
      if (NeedsIdentity(action)) {
        if (next_ == 1 && pre_action_cache_valid_ && !action.insertion &&
            surface_->latest_apc() && surface_->MatchesDocument()) {
          pre_action_cache_valid_ = false;
          const auto& cached = *surface_->latest_apc();
          auto targets = DescribeTargets(cached);
          CheckAndDispatch(&action, targets, cached);
          return;
        }
        pre_action_cache_valid_ = false;
        auto options = optimization_guide::ActionableAIPageContentOptions(
            /*on_critical_path=*/true);
        if (action.insertion) {
          options->include_passwords_for_redaction = true;
          options->include_otps_for_redaction = true;
        }
        optimization_guide::GetAIPageContent(
            &contents(), std::move(options),
            base::BindOnce(&Batch::OnChecked, weak_factory_.GetWeakPtr(),
                           &action));
        return;
      }
      pre_action_cache_valid_ = false;
      Dispatch(action);
      return;
    }
    Settle();
  }

  void Dispatch(PlannedAction& action) {
    settled_after_last_action_ = false;
    AgentSurface* marked = AgentSurface::From(&contents());
    const bool navigate = action.type == ActionType::kNavigate;
    const url::Origin& current_origin =
        contents().GetPrimaryMainFrame()->GetLastCommittedOrigin();
    if (approved_origin_ && !HasCurrentObservation()) {
      Fail(action, base::TimeDelta(), "stale-ref", false);
      Next();
      return;
    }
    if (approved_origin_) {
      const url::Origin origin =
          navigate ? url::Origin::Create(action.url) : current_origin;
      if (!marked || !approved_origin_->IsSameOriginWith(origin) ||
          !surface_->ClaimApprovedObservation(observation_id_)) {
        Fail(action, base::TimeDelta(), "blocked-origin", false);
        Next();
        return;
      }
      approved_in_flight_ = true;
      if (navigate && !marked->scope().AllowsNavigationTo(action.url)) {
        navigation_approval_ = marked->ApproveNavigation(action.url);
      }
    } else if ((IsInput(action.type) &&
                (!marked || !marked->scope().Allows(current_origin))) ||
               (navigate &&
                (!marked || !marked->scope().AllowsNavigationTo(action.url)))) {
      Fail(action, base::TimeDelta(), "blocked-origin", false);
      Next();
      return;
    }
    action.url_before = contents().GetLastCommittedURL();
    const base::TimeTicks start = base::TimeTicks::Now();
    switch (action.type) {
      case ActionType::kWaitSettled:
        settle_waiter_ = std::make_unique<SettleWaiter>(
            &contents(), action.wait,
            base::BindOnce(&Batch::OnWaited, weak_factory_.GetWeakPtr(),
                           &action, start),
            options_.settle_quiet, start);
        return;
      case ActionType::kWaitCondition:
        condition_waiter_ = std::make_unique<ConditionWaiter>(
            &contents(), *action.condition, action.wait,
            base::BindOnce(&Batch::OnWaited, weak_factory_.GetWeakPtr(),
                           &action, start));
        return;
      case ActionType::kKey:
        presser_ = std::make_unique<KeyPresser>(
            contents(), action.keys, action.count,
            base::BindOnce(&Batch::OnKeyed, weak_factory_.GetWeakPtr(),
                           &action, start));
        return;
      case ActionType::kUpload: {
        if (!action.target) {
          // The chooser the page already opened takes the files.
          const bool answered =
              marked && marked->AnswerFileChooser(std::string(), &action.files);
          if (answered) {
            Add(action, "ok", true, base::TimeTicks::Now() - start, {});
            AttachFiles(*results_->back(), action.files);
            last_action_end_ = base::TimeTicks::Now();
            Expect(action);
            return;
          } else {
            Fail(action, base::TimeDelta(), "no-effect", false);
          }
          Next();
          return;
        }
        auto request = std::make_unique<::actor::ClickToolRequest>(
            surface_->handle(), action.target->point,
            ::actor::mojom::ClickType::kLeft,
            ::actor::mojom::ClickCount::kSingle);
        request->SetTargetFrameResolvedCallback(base::BindRepeating(
            &Batch::ArmUpload, weak_factory_.GetWeakPtr(), &action));
        action.request = std::move(request);
        break;
      }
      default:
        break;
    }
    if (action.type == ActionType::kDrag) {
      action.request = std::make_unique<::actor::DragAndReleaseToolRequest>(
          surface_->handle(), action.target->point,
          action.drag_destination->point);
    } else if (action.make) {
      action.request = action.make.Run(action.target->point);
    }
    if (ShouldSkipUpstreamObservationDelay(action)) {
      action.request->SetSkipObservationDelay(true);
    }
    std::vector<std::unique_ptr<::actor::ToolRequest>> requests;
    requests.push_back(std::move(action.request));
    surface_->service()->PerformActions(
        *surface_->task_id(), std::move(requests), ::actor::ActorTaskMetadata(),
        base::BindOnce(&Batch::OnPerformed, weak_factory_.GetWeakPtr(),
                       &action));
  }

  // Non-final non-navigating batch steps and pure local actions (hover, scroll,
  // select, type without submit) skip upstream ObservationDelayController;
  // AuxActor's adaptive SettleWaiter settles after the batch completes.
  bool ShouldSkipUpstreamObservationDelay(const PlannedAction& action) const {
    const bool always_navigates = action.type == ActionType::kNavigate ||
                                  action.type == ActionType::kBack ||
                                  action.type == ActionType::kForward;
    const bool may_navigate = always_navigates ||
                              action.type == ActionType::kClick ||
                              action.type == ActionType::kDrag ||
                              action.type == ActionType::kUpload ||
                              (action.type == ActionType::kType &&
                               action.submit);
    const bool is_final = next_ >= actions_.size();
    return (!is_final && !always_navigates) || !may_navigate;
  }

  void ArmUpload(PlannedAction* action, content::RenderFrameHost& frame) {
    if (AgentSurface* marked = AgentSurface::From(surface_->contents())) {
      marked->ArmFiles(frame, action->files);
    }
  }

  static void AttachFiles(AuxActor::ActionResult& result,
                          const std::vector<base::FilePath>& files) {
    auto names = std::make_unique<protocol::Array<String>>();
    for (const base::FilePath& file : files) {
      names->push_back(file.BaseName().AsUTF8Unsafe());
    }
    auto read_back = AuxActor::ReadBack::Create().Build();
    read_back->SetFiles(std::move(names));
    result.SetReadBack(std::move(read_back));
  }

  void OnWaited(PlannedAction* action, base::TimeTicks start, bool met) {
    settle_waiter_.reset();
    condition_waiter_.reset();
    const base::TimeDelta elapsed = base::TimeTicks::Now() - start;
    last_action_end_ = base::TimeTicks::Now();
    if (surface_->stopping()) {
      Add(*action, "cancelled", false, elapsed, "cancelled");
    } else if (!surface_->paused().empty()) {
      Add(*action, "cancelled", false, elapsed, "paused");
    } else if (met) {
      Add(*action, "ok", false, elapsed, {});
      Expect(*action);
      return;
    } else {
      Fail(*action, elapsed, "timeout", false);
    }
    Next();
  }

  void OnKeyed(PlannedAction* action, base::TimeTicks start, bool ok) {
    presser_.reset();
    const base::TimeDelta elapsed = base::TimeTicks::Now() - start;
    last_action_end_ = base::TimeTicks::Now();
    if (ok) {
      Add(*action, "ok", true, elapsed, {});
      Expect(*action);
      return;
    }
    Fail(*action, elapsed, "timeout", true);
    Next();
  }

  void OnPerformed(PlannedAction* action,
                   std::vector<::actor::ToolResultWithLatencyInfo> results,
                   ::actor::TabObservationStrategy) {
    ClearApproval();
    last_action_end_ = base::TimeTicks::Now();
    const bool ok = !results.empty() && results.front().tool_result.Ok();
    const bool targeted_upload = action->type == ActionType::kUpload;
    AgentSurface* upload_surface =
        targeted_upload ? AgentSurface::From(surface_->contents()) : nullptr;
    if (!ok && upload_surface) {
      upload_surface->TakeChosenFiles();
    }
    if (results.empty()) {
      Fail(*action, base::TimeDelta(), "internal", true);
      Next();
      return;
    }
    const auto& result = results.front();
    const base::TimeDelta elapsed = result.end_time - result.start_time;
    if (ok && targeted_upload) {
      if (upload_surface && !upload_surface->HasChosenFiles() &&
          !surface_->stopping()) {
        // The renderer sends the chooser and actor result on different
        // channels. Give a chooser still in transit the action's settle window.
        settle_waiter_ = std::make_unique<SettleWaiter>(
            &contents(), options_.settle_cap,
            base::BindOnce(&Batch::OnUploadSettled, weak_factory_.GetWeakPtr(),
                           action, elapsed),
            options_.settle_quiet, last_action_end_);
      } else {
        OnUploadSettled(action, elapsed, true);
      }
      return;
    }
    if (ok) {
      Add(*action, "ok", true, elapsed, {});
      Expect(*action);
      return;
    }
    const auto& error = result.tool_result.error().value();
    // Automatic OptionMatchMode::kText fallback when <select> value lookup
    // misses (lets callers select options by visible label seamlessly).
    if (action->type == ActionType::kSelect &&
        error.code == ::actor::mojom::ActionResultCode::kSelectNoSuchOption &&
        !action->retried_select_by_text && !action->select_value.empty() &&
        action->target && !surface_->stopping() && surface_->service() &&
        surface_->task_id()) {
      action->retried_select_by_text = true;
      auto retry = std::make_unique<::actor::SelectToolRequest>(
          surface_->handle(), action->target->point, action->select_value,
          ::actor::mojom::SelectAction::OptionMatchMode::kText);
      if (ShouldSkipUpstreamObservationDelay(*action)) {
        retry->SetSkipObservationDelay(true);
      }
      std::vector<std::unique_ptr<::actor::ToolRequest>> retry_requests;
      retry_requests.push_back(std::move(retry));
      surface_->service()->PerformActions(
          *surface_->task_id(), std::move(retry_requests),
          ::actor::ActorTaskMetadata(),
          base::BindOnce(&Batch::OnPerformed, weak_factory_.GetWeakPtr(),
                         action));
      return;
    }
    const ActionOutcome outcome =
        MapActionResultCode(error.code, surface_->stopping());
    if (outcome.code == "cancelled") {
      Add(*action, "cancelled", outcome.dispatched, elapsed, "cancelled",
          static_cast<int>(error.code));
    } else {
      Fail(*action, elapsed, outcome.code, outcome.dispatched,
           static_cast<int>(error.code));
      if (outcome.code == "covered" && !results_->empty()) {
        int hit_node_id = 0;
        std::string hit_tag;
        if (error.message &&
            ParseCoveredHit(*error.message, &hit_node_id, &hit_tag)) {
          std::string doc_id;
          if (action->target && action->target->ref) {
            doc_id = action->target->ref->document_identifier;
          } else if (surface_->latest_apc()) {
            doc_id = surface_->latest_apc()
                         ->main_frame_data()
                         .document_identifier()
                         .serialized_token();
          }
          std::string detail;
          auto covering = BuildCoveringTarget(
              surface_->MatchesDocument() ? surface_->latest_apc() : nullptr,
              doc_id, hit_node_id, hit_tag, &detail);
          if (auto* err = results_->back()->GetError(nullptr)) {
            err->SetCovering(std::move(covering));
            if (!detail.empty()) {
              err->SetDetail(std::move(detail));
            }
          }
        }
      }
    }
    Next();
  }

  void OnUploadSettled(PlannedAction* action,
                       base::TimeDelta elapsed,
                       bool) {
    settle_waiter_.reset();
    AgentSurface* marked = AgentSurface::From(surface_->contents());
    std::optional<std::vector<std::string>> chosen =
        marked ? marked->TakeChosenFiles() : std::nullopt;
    if (chosen) {
      Add(*action, "ok", true, elapsed, {});
      auto read_back = AuxActor::ReadBack::Create().Build();
      read_back->SetFiles(
          std::make_unique<protocol::Array<String>>(std::move(*chosen)));
      results_->back()->SetReadBack(std::move(read_back));
      Expect(*action);
      return;
    }
    if (surface_->stopping()) {
      Add(*action, "cancelled", true, elapsed, "cancelled");
    } else {
      Fail(*action, elapsed, "no-effect", true);
      results_->back()->GetError(nullptr)->SetDetail("no file chooser opened");
    }
    Next();
  }

  // An action that went through with `expect`: once the page settles, its
  // expectation is checked (for up to expect.ms).
  void Expect(PlannedAction& action) {
    const size_t index = results_->size() - 1;
    if (!action.expect) {
      CaptureStepReadBack(index);
      return;
    }
    if (action.expect->url_changed_from) {
      action.expect->url_changed_from = action.url_before;
    }
    settle_waiter_ = std::make_unique<SettleWaiter>(
        &contents(), options_.settle_cap,
        base::BindOnce(&Batch::OnActionSettled, weak_factory_.GetWeakPtr(),
                       &action, index),
        options_.settle_quiet, last_action_end_);
  }

  void OnActionSettled(PlannedAction* action, size_t index, bool stable) {
    settle_waiter_.reset();
    if (stable && next_ >= actions_.size()) {
      settled_after_last_action_ = true;
    }
    condition_waiter_ = std::make_unique<ConditionWaiter>(
        &contents(), *action->expect, action->expect_wait,
        base::BindOnce(&Batch::OnExpected, weak_factory_.GetWeakPtr(), index));
  }

  void OnExpected(size_t index, bool met) {
    condition_waiter_.reset();
    AuxActor::ActionResult& result = *(*results_)[index];
    result.SetExpectation(met ? "met" : "unmet");
    result.SetUrl(contents().GetLastCommittedURL().spec());
    if (!met) {
      failed_ = true;
      result.SetStatus("failed");
      result.SetError(
          AuxActor::ActionError::Create().SetCode("expectation-unmet").Build());
      Next();
      return;
    }
    CaptureStepReadBack(index);
  }

  // Captures per-action read-back before a subsequent action in the same batch
  // can navigate, mutate, or unmount this control. The final action uses the
  // batch's closing observation so single-action batches pay zero extra cost.
  void CaptureStepReadBack(size_t index) {
    if (next_ >= actions_.size() || surface_->stopping() ||
        !surface_->paused().empty() || !surface_->contents()) {
      Next();
      return;
    }
    const PlannedAction& action = *planned_[index];
    const bool needs_readback = (action.type == ActionType::kType ||
                                 action.type == ActionType::kSelect ||
                                 action.type == ActionType::kClick) &&
                                action.target && action.target->ref;
    if (!needs_readback) {
      Next();
      return;
    }
    auto options = optimization_guide::ActionableAIPageContentOptions(
        /*on_critical_path=*/true);
    options->include_passwords_for_redaction = true;
    options->include_otps_for_redaction = true;
    optimization_guide::GetAIPageContent(
        &contents(), std::move(options),
        base::BindOnce(&Batch::OnStepReadBack, weak_factory_.GetWeakPtr(),
                       index));
  }

  void OnStepReadBack(size_t index,
                      optimization_guide::AIPageContentResultOrError result) {
    if (result.has_value() && surface_->contents() &&
        surface_->contents()->GetPrimaryMainFrame()) {
      auto& apc = result->proto;
      const auto* document = optimization_guide::DocumentIdentifierUserData::
          GetOrCreateForCurrentDocument(
              surface_->contents()->GetPrimaryMainFrame());
      const bool matches_document =
          apc.main_frame_data().document_identifier().serialized_token() ==
          document->serialized_token();
      // The next identity check needs this very snapshot. Describe the
      // targets as OnChecked does, before redaction clears private values.
      // No unredacted APC or target map leaves this synchronous callback.
      std::optional<std::map<std::string, TargetInfo>> targets;
      if (matches_document && next_ < actions_.size() &&
          NeedsIdentity(actions_[next_])) {
        targets = DescribeTargets(apc);
      }
      Redact(apc);
      PopulateReadBack(*(*results_)[index], *planned_[index], &apc,
                       matches_document);
      if (auto* read_back = (*results_)[index]->GetReadBack(nullptr)) {
        read_back->SetPerStep(true);
      }
      if (targets) {
        PlannedAction& next = actions_[next_++];
        if (!Skip(next)) {
          CheckAndDispatch(&next, *targets, apc);
          return;
        }
      }
    }
    Next();
  }

  void Fail(PlannedAction& action,
            base::TimeDelta elapsed,
            std::string_view code,
            bool dispatched,
            std::optional<int> actor_code = std::nullopt) {
    failed_ = true;
    Add(action, "failed", dispatched, elapsed, code, actor_code);
  }

  void Add(PlannedAction& action,
           std::string_view status,
           bool dispatched,
           base::TimeDelta elapsed,
           std::string_view code,
           std::optional<int> actor_code = std::nullopt) {
    act_time_ += elapsed;
    auto result = AuxActor::ActionResult::Create()
                      .SetId(action.id)
                      .SetStatus(std::string(status))
                      .SetDispatched(dispatched)
                      .SetMs(elapsed.InMillisecondsF())
                      .Build();
    if (!code.empty()) {
      auto error = AuxActor::ActionError::Create().SetCode(std::string(code)).Build();
      if (actor_code) {
        error->SetActorCode(*actor_code);
      }
      result->SetError(std::move(error));
    }
    if (surface_->contents()) {
      result->SetUrl(surface_->contents()->GetLastCommittedURL().spec());
    }
    if (!action.remapped.empty()) {
      result->SetRef(action.remapped);
    }
    planned_.push_back(&action);
    results_->push_back(std::move(result));
  }

  // The bridge's own settle after the last action, then the closing
  // observation. Skips a redundant second settle if the final action's
  // `expect` already settled with no subsequent activity.
  void Settle() {
    settle_start_ = base::TimeTicks::Now();
    if (settled_after_last_action_ && !surface_->stopping() &&
        surface_->contents() && !surface_->contents()->IsLoading() &&
        surface_->last_page_activity() <= last_action_end_) {
      OnSettled(true);
      return;
    }
    settle_waiter_ = std::make_unique<SettleWaiter>(
        surface_->contents(),
        surface_->stopping() ? base::TimeDelta() : options_.settle_cap,
        base::BindOnce(&Batch::OnSettled, weak_factory_.GetWeakPtr()),
        surface_->stopping() ? base::TimeDelta() : options_.settle_quiet,
        last_action_end_);
  }

  void OnSettled(bool stable) {
    settle_waiter_.reset();
    settle_time_ = base::TimeTicks::Now() - settle_start_;
    settle_reason_ = stable ? "stable" : "timeout";
    observe_start_ = base::TimeTicks::Now();
    ::actor::ActorKeyedService* actor = surface_->service();
    if (!actor || !surface_->task_id() || options_.observe == "none") {
      ReadBack(/*observed=*/false);
      Finish(nullptr);
      return;
    }
    actor->RequestActorSurfaceObservation(
        surface_->handle(), *surface_->task_id(), std::nullopt,
        base::BindOnce(&Batch::OnObserved, weak_factory_.GetWeakPtr()));
  }

  void OnObserved(::actor::ActorKeyedService::TabObservationResult result) {
    std::unique_ptr<AuxActor::Observation> observation;
    if (!::actor::ActorKeyedService::ExtractErrorMessageIfFailed(result) &&
        result.has_value() && (*result)->annotated_page_content_result) {
      observation = surface_->Record(
          std::move((*result)->annotated_page_content_result->proto),
          options_.since ? std::optional<int>(planned_observation_)
                         : std::nullopt,
          options_.observe == "viewport");
    }
    ReadBack(observation != nullptr);
    Finish(std::move(observation));
  }

  static void PopulateReadBack(
      AuxActor::ActionResult& result,
      const PlannedAction& action,
      const optimization_guide::proto::AnnotatedPageContent* apc,
      bool matches_document) {
    if (result.HasReadBack()) {
      return;
    }
    const auto* ref = action.target && action.target->ref && apc &&
                              matches_document
                          ? &*action.target->ref
                          : nullptr;
    std::optional<ControlState> state =
        ref ? ReadControl(*apc, *ref) : std::nullopt;
    if (action.type == ActionType::kClick) {
      // Upstream reports success only after hit-testing the target. A
      // checkbox or radio reads back its state, and any element its ARIA
      // states (a switch, toggle button, tab, option, disclosure).
      auto read_back = AuxActor::ReadBack::Create().Build();
      read_back->SetReachedTarget(true);
      const AriaStates aria = ref ? ReadAria(*apc, *ref) : AriaStates();
      if (state && state->checked) {
        read_back->SetChecked(*state->checked);
      } else if (aria.checked) {
        read_back->SetChecked(*aria.checked);
      }
      if (aria.pressed) {
        read_back->SetPressed(*aria.pressed);
      }
      if (aria.selected) {
        read_back->SetSelected(*aria.selected);
      }
      if (aria.expanded) {
        read_back->SetExpanded(*aria.expanded);
      }
      if (aria.mixed) {
        read_back->SetMixed(true);
      }
      result.SetReadBack(std::move(read_back));
      return;
    }
    if ((action.type != ActionType::kType &&
         action.type != ActionType::kSelect) ||
        !state) {
      return;
    }
    auto read_back = AuxActor::ReadBack::Create().Build();
    read_back->SetValue(state->value);
    if (action.expected_value && !state->redacted) {
      read_back->SetInsertionMatched(state->value == *action.expected_value);
    }
    if (state->redacted) {
      read_back->SetRedacted(true);
    }
    if (state->checked) {
      read_back->SetChecked(*state->checked);
    }
    result.SetReadBack(std::move(read_back));
  }

  // CU-D3's rule: an acknowledgement alone isn't a pass. Values come from the
  // step's own read-back (if captured before a later action in the batch) or
  // from the closing observation, already redacted.
  void ReadBack(bool observed) {
    // A missing observation leaves the surface's previous APC in place.
    const auto* apc = observed ? surface_->latest_apc() : nullptr;
    const bool matches_document = apc && surface_->MatchesDocument();
    for (size_t i = 0; i < results_->size(); ++i) {
      AuxActor::ActionResult& result = *(*results_)[i];
      const PlannedAction& action = *planned_[i];
      if (result.GetStatus() != "ok" || result.HasReadBack()) {
        continue;
      }
      // A later action can change this field again. Never substitute its
      // state for a failed intermediate read.
      const bool closing = i + 1 == results_->size();
      PopulateReadBack(result, action, closing ? apc : nullptr,
                       closing && matches_document);
    }
  }

  std::unique_ptr<AuxActor::Timing> MakeTiming() {
    return AuxActor::Timing::Create()
        .SetActMs(act_time_.InMillisecondsF())
        .SetSettleMs(settle_time_.InMillisecondsF())
        .SetSettleReason(settle_reason_)
        .SetObserveMs(observe_time_.InMillisecondsF())
        .Build();
  }

  void Finish(std::unique_ptr<AuxActor::Observation> observation) {
    if (observation) {
      observe_time_ = base::TimeTicks::Now() - observe_start_;
    }
    // Files armed for a chooser that never opened don't wait for the next.
    if (AgentSurface* marked = AgentSurface::From(surface_->contents())) {
      marked->TakeChosenFiles();
    }
    callback_->sendSuccess(kContract, std::move(results_), MakeTiming(),
                           std::move(observation));
    // Deletes this soon.
    handler_->FinishBatch(surface_);
  }

  const raw_ptr<Handler> handler_;
  const raw_ptr<Surface> surface_;
  std::vector<PlannedAction> actions_;
  std::vector<raw_ptr<const PlannedAction>> planned_;
  const Options options_;
  int observation_id_;
  // The observation the daemon planned from, for `since`.
  const int planned_observation_;
  const std::optional<url::Origin> approved_origin_;
  const bool paused_at_start_;
  bool approved_in_flight_ = false;
  base::ScopedClosureRunner navigation_approval_;
  std::unique_ptr<ActCallback> callback_;
  std::unique_ptr<protocol::Array<AuxActor::ActionResult>> results_;
  size_t next_ = 0;
  bool failed_ = false;
  bool pre_action_cache_valid_ = false;
  bool settled_after_last_action_ = false;
  std::unique_ptr<SettleWaiter> settle_waiter_;
  std::unique_ptr<ConditionWaiter> condition_waiter_;
  std::unique_ptr<KeyPresser> presser_;
  base::TimeTicks last_action_end_ = base::TimeTicks::Now();
  base::TimeDelta act_time_;
  base::TimeTicks settle_start_;
  base::TimeDelta settle_time_;
  std::string settle_reason_ = "stable";
  base::TimeTicks observe_start_;
  base::TimeDelta observe_time_;
  base::WeakPtrFactory<Batch> weak_factory_{this};
};

Handler::Surface::Surface(Handler* handler,
                          content::WebContents* contents,
                          std::string chat,
                          std::string space_id,
                          uint64_t serial,
                          ConfirmationDelegate::Mode confirmations)
    : content::WebContentsObserver(contents),
      handler_(handler),
      serial_(serial),
      id_(base::UnguessableToken::Create().ToString()),
      chat_(std::move(chat)),
      space_id_(std::move(space_id)) {
  if (tabs::TabInterface* tab =
          tabs::TabInterface::MaybeGetFromContents(contents)) {
    detach_subscription_ = tab->RegisterWillDetach(
        base::BindRepeating(&Surface::WillDetach, base::Unretained(this)));
  }
  download_manager_ = contents->GetBrowserContext()->GetDownloadManager();
  if (download_manager_) {
    download_manager_->AddObserver(this);
  }
  confirmations_ = std::make_unique<ConfirmationDelegate>(
      confirmations,
      base::BindRepeating(
          [](Surface* surface, const std::string& dialog_id,
             const url::Origin& origin) {
            surface->handler_->frontend_->ConfirmationRequested(
                surface->id_, dialog_id, OriginString(origin),
                "sensitive-origin");
          },
          base::Unretained(this)),
      base::BindRepeating(
          [](Surface* surface, const std::string& dialog_id,
             const url::Origin& origin, bool granted, std::string_view by) {
            if (!surface->handler_->closing_) {
              surface->handler_->frontend_->ConfirmationAnswered(
                  surface->id_, dialog_id, OriginString(origin), granted,
                  std::string(by));
            }
          },
          base::Unretained(this)),
      base::BindRepeating(
          [](base::WeakPtr<Surface> surface, ::actor::TaskId task_id,
             const url::Origin& origin) {
            if (!surface || !surface->contents() ||
                surface->handler_->closing_ || surface->stopping_ ||
                surface->task_id_ != task_id) {
              return false;
            }
            AgentSurface* agent = AgentSurface::From(surface->contents());
            ::actor::ActorKeyedService* service = surface->service();
            ::actor::ActorTask* task =
                service ? service->GetTask(task_id) : nullptr;
            return agent && task && task->IsUnderActorControl() &&
                   task->HasActorSurface(surface->handle()) &&
                   (agent->scope().AllowsNavigationTo(origin.GetURL()) ||
                    (surface->batch() &&
                     surface->batch()->AllowsApprovedOrigin(origin)));
          },
          weak_factory_.GetWeakPtr()));
}

Handler::Surface::~Surface() {
  StopDownloads();
}

void Handler::Surface::set_batch(std::unique_ptr<Batch> batch) {
  batch_ = std::move(batch);
}

void Handler::Surface::SetPaused(std::string state, std::string_view reason) {
  if (paused_ == state) {
    return;
  }
  ++capture_generation_;
  paused_ = std::move(state);
  // A wait in flight ends now; the action the page already has finishes.
  if (!paused_.empty() && batch_) {
    batch_->Cancel();
  }
  handler_->frontend_->TaskStateChanged(id_, State(), std::string(reason));
}

Handler::Handler(protocol::UberDispatcher* dispatcher)
    : frontend_(
          std::make_unique<AuxActor::Frontend>(dispatcher->channel())) {
  AuxActor::Dispatcher::wire(dispatcher, this);
  InstallSurfaceClipboard();
}

Handler::~Handler() {
  // The session closed: release every tab to the user, and destroy every
  // headless page (there's no tab to give back). Nothing is sent.
  closing_ = true;
  console_watchers_.clear();
  for (auto& [id, surface] : surfaces_) {
    surface->StopTask();
    content::WebContents* contents = surface->contents();
    if (!contents) {
      continue;
    }
    surface->Detach();
    AgentSurface::Release(contents);
    if (surface->headless()) {
      DestroyHeadlessPage(contents);
    }
  }
}

Response Handler::GetVersion(
    String* out_contract,
    std::unique_ptr<protocol::Array<String>>* out_methods,
    std::unique_ptr<protocol::Array<String>>* out_kinds,
    std::unique_ptr<protocol::Array<String>>* out_actions,
    std::unique_ptr<protocol::Array<String>>* out_wait_until,
    std::unique_ptr<protocol::Array<String>>* out_events,
    std::unique_ptr<protocol::Array<String>>* out_features) {
  *out_contract = kContract;
  *out_features = Strings({"refIdentity", "scopedRefIdentity", "scopedPresence",
                           "observeTarget",
                           "nativeExpect", "frameExpect", "recordIdentity",
                           "nativeInsertion", "since", "viewportScope",
                           "contentHash", "observeTargetUnchanged",
                           "perActionTargetChecks", "middleClick",
                           "tripleClick", "captureFullPage", "fastSettle",
                           "coveredTarget", "selectTextFallback",
                           "browserConsole"});
  *out_methods = Strings({"getVersion", "createSurface", "destroySurface",
                          "listSurfaces", "observe", "observeTarget", "act",
                          "actWithApprovedOrigin", "stop", "respond",
                          "setOriginScope", "pause", "resume", "capture",
                          "captureFullPage", "setViewport", "clipboard",
                          "watchConsole", "getConsoleMessages"});
  *out_kinds = Strings({"background-tab", "headless"});
  *out_actions = Strings({"click", "hover", "type", "select", "scroll",
                          "navigate", "back", "forward", "drag", "wait", "key",
                          "upload"});
  *out_wait_until = Strings({"time", "settled", "navigation", "urlIncludes",
                             "titleIncludes", "text", "present", "gone",
                             "networkIdle"});
  *out_events = Strings({"surfaceClosed", "navigated", "navigationBlocked",
                         "crashed", "interference", "confirmationRequested",
                         "confirmationAnswered", "dialogOpened",
                         "popupOpened", "taskStateChanged", "downloadStarted",
                         "downloadDone", "fileChooserOpened", "authRequired",
                         "consoleMessage"});
  return Response::Success();
}

void Handler::CreateSurface(
    const String& chat,
    std::optional<String> space_id,
    const String& kind,
    std::optional<String> url,
    std::unique_ptr<protocol::Array<String>> allowed_origins,
    std::optional<String> navigation,
    std::optional<String> confirmations,
    std::optional<String> dialogs,
    std::unique_ptr<CreateSurfaceCallback> callback) {
  if (!IsValidChat(chat)) {
    callback->sendFailure(Error("invalid-params", "chat"));
    return;
  }
  const bool headless = kind == "headless";
  if (!headless && kind != "background-tab") {
    callback->sendFailure(Error("invalid-params", "kind"));
    return;
  }
  const std::string mode = navigation.value_or("scoped");
  if (mode != "scoped" && mode != "any") {
    callback->sendFailure(Error("invalid-params", "navigation"));
    return;
  }
  const std::string asking = confirmations.value_or("refuse");
  if (asking != "refuse" && asking != "ask") {
    callback->sendFailure(Error("invalid-params", "confirmations"));
    return;
  }
  const std::string dialog_mode = dialogs.value_or("dismiss");
  if (dialog_mode != "dismiss" && dialog_mode != "hold") {
    callback->sendFailure(Error("invalid-params", "dialogs"));
    return;
  }
  const bool hold_dialogs = dialog_mode == "hold";
  const ConfirmationDelegate::Mode confirmation_mode =
      asking == "ask" ? ConfirmationDelegate::Mode::kAsk
                      : ConfirmationDelegate::Mode::kRefuse;
  const OriginScope::Navigation scoping = mode == "scoped"
                                              ? OriginScope::Navigation::kScoped
                                              : OriginScope::Navigation::kAny;
  const GURL start(url.value_or(url::kAboutBlankURL));
  const bool web = start.SchemeIs(url::kHttpsScheme) || start.SchemeIs(url::kHttpScheme);
  if (!start.is_valid() || !(web || start.IsAboutBlank())) {
    callback->sendFailure(Error("invalid-params", "url"));
    return;
  }
  OriginScope scope = OriginScope::ForUrl(start, scoping);
  if (allowed_origins) {
    std::string bad;
    std::optional<OriginScope> parsed =
        OriginScope::Parse(*allowed_origins, scoping, &bad);
    if (!parsed) {
      callback->sendFailure(
          Error("invalid-params", base::StrCat({"allowedOrigins ", bad})));
      return;
    }
    scope = std::move(*parsed);
  }
  if (web && !scope.Allows(url::Origin::Create(start))) {
    callback->sendFailure(Error("blocked-origin", start.spec()));
    return;
  }
  // Without a named Space: the Space of the chat's newest surface.
  const Surface* newest = nullptr;
  for (const auto& [id, surface] : surfaces_) {
    if (surface->chat() == chat &&
        (!newest || surface->serial() > newest->serial())) {
      newest = surface.get();
    }
  }
  const std::optional<std::string> chat_space =
      newest ? std::optional<std::string>(newest->space_id()) : std::nullopt;
  if (headless) {
    CreateHeadless(std::string(chat), space_id, chat_space, start,
                   std::move(scope), confirmation_mode, hold_dialogs,
                   std::move(callback));
    return;
  }
  // A window that shows the Space while its tab list catches up is waited
  // for, within kSpaceWindowWait, not reported as missing.
  WaitForSpaceWindow(
      base::BindRepeating(&FindSpaceWindow, space_id, chat_space),
      kSpaceWindowPoll, kSpaceWindowWait,
      base::BindOnce(&Handler::CreateSurfaceIn, weak_factory_.GetWeakPtr(),
                     std::string(chat), space_id, start, std::move(scope),
                     confirmation_mode, hold_dialogs, std::move(callback)));
}

void Handler::CreateSurfaceIn(std::string chat,
                              std::optional<std::string> requested,
                              GURL start,
                              OriginScope scope,
                              ConfirmationDelegate::Mode confirmations,
                              bool hold_dialogs,
                              std::unique_ptr<CreateSurfaceCallback> callback,
                              std::optional<SpaceWindow> target) {
  if (!target) {
    callback->sendFailure(Error("space-unknown", requested.value_or("")));
    return;
  }
  if (!target->window) {
    auto needs = AuxActor::NeedsWindow::Create().Build();
    if (!target->space_id.empty()) {
      needs->SetSpaceId(target->space_id);
    }
    callback->sendSuccess(kContract, nullptr, std::move(needs));
    return;
  }
  if (!::actor::ActorKeyedService::Get(target->window->GetProfile())) {
    callback->sendFailure(Error("actor-unavailable"));
    return;
  }
  content::WebContents* contents = CreateAgentTab(
      target->window, GURL(url::kAboutBlankURL),
      base::BindOnce(
          [](base::WeakPtr<Handler> handler, OriginScope scope,
             bool hold_dialogs, content::WebContents* contents) {
            AgentSurface::Attach(contents, handler, std::move(scope));
            AgentSurface::From(contents)->set_holds_dialogs(hold_dialogs);
          },
          weak_factory_.GetWeakPtr(), std::move(scope), hold_dialogs));
  if (!contents) {
    callback->sendFailure(Error("internal", "tab"));
    return;
  }
  auto owned = std::make_unique<Surface>(this, contents, chat,
                                         target->space_id, ++next_serial_,
                                         confirmations);
  Surface* surface = owned.get();
  surfaces_.emplace(surface->id(), std::move(owned));
  surface->EnsureTask(base::BindOnce(&Handler::FinishCreate,
                                     weak_factory_.GetWeakPtr(), surface->id(),
                                     std::move(start), std::move(callback)));
}

void Handler::CreateHeadless(std::string chat,
                             std::optional<std::string> requested,
                             std::optional<std::string> chat_space,
                             GURL start,
                             OriginScope scope,
                             ConfirmationDelegate::Mode confirmations,
                             bool hold_dialogs,
                             std::unique_ptr<CreateSurfaceCallback> callback) {
  std::optional<SpaceProfile> target = FindSpaceProfile(requested, chat_space);
  if (!target) {
    callback->sendFailure(Error("space-unknown", requested.value_or("")));
    return;
  }
  if (!target->profile) {
    auto needs = AuxActor::NeedsWindow::Create().Build();
    if (!target->space_id.empty()) {
      needs->SetSpaceId(target->space_id);
    }
    callback->sendSuccess(kContract, nullptr, std::move(needs));
    return;
  }
  auto delegate = std::make_unique<HeadlessSurfaceDelegate>(base::BindRepeating(
      &Handler::OnHeadlessPageClosed, weak_factory_.GetWeakPtr()));
  content::WebContents* contents =
      CreateHeadlessPage(target->profile, delegate.get());
  if (!contents) {
    callback->sendFailure(Error("actor-unavailable"));
    return;
  }
  // Marked before its first real navigation, as an agent tab is.
  AgentSurface::Attach(contents, weak_factory_.GetWeakPtr(), std::move(scope));
  AgentSurface::From(contents)->set_holds_dialogs(hold_dialogs);
  auto owned = std::make_unique<Surface>(this, contents, chat,
                                         target->space_id, ++next_serial_,
                                         confirmations);
  owned->set_headless(std::move(delegate));
  Surface* surface = owned.get();
  surfaces_.emplace(surface->id(), std::move(owned));
  surface->EnsureTask(base::BindOnce(&Handler::FinishCreate,
                                     weak_factory_.GetWeakPtr(), surface->id(),
                                     std::move(start), std::move(callback)));
}

void Handler::FinishCreate(std::string id,
                           GURL start,
                           std::unique_ptr<CreateSurfaceCallback> callback,
                           bool ok) {
  auto it = surfaces_.find(id);
  if (it == surfaces_.end()) {
    callback->sendFailure(Error("internal", "surface closed"));
    return;
  }
  if (!ok) {
    Close(it->second.get(), /*notify=*/false);
    callback->sendFailure(Error("actor-unavailable"));
    return;
  }
  if (!start.IsAboutBlank() && it->second->contents()) {
    content::NavigationController::LoadURLParams load(start);
    load.transition_type = ui::PAGE_TRANSITION_AUTO_TOPLEVEL;
    it->second->contents()->GetController().LoadURLWithParams(load);
  }
  callback->sendSuccess(kContract, it->second->ToProtocol(), nullptr);
}

void Handler::OnHeadlessPageClosed(
    base::WeakPtr<content::WebContents> contents) {
  if (!contents) {
    return;
  }
  if (Surface* surface = FindByContents(*contents)) {
    Close(surface, /*notify=*/true, "page-closed");
  }
}

Response Handler::DestroySurface(const String& chat,
                                 const String& surface_id,
                                 String* out_contract,
                                 bool* out_destroyed) {
  *out_contract = kContract;
  Surface* surface = Find(chat, surface_id);
  *out_destroyed = !!surface;
  if (surface) {
    Close(surface, /*notify=*/true);
  }
  return Response::Success();
}

void Handler::Close(Surface* surface, bool notify, std::string_view reason) {
  const std::string id = surface->id();
  surface->set_stopping(true);
  surface->StopTask();
  auto it = surfaces_.find(id);
  std::unique_ptr<Surface> owned = std::move(it->second);
  surfaces_.erase(it);
  if (std::unique_ptr<Batch> batch = owned->TakeBatch()) {
    batch->Abort();
  }
  content::WebContents* contents = owned->contents();
  owned->Detach();
  if (notify) {
    frontend_->SurfaceClosed(id, std::string(reason));
  }
  if (!contents) {
    return;
  }
  // Released first, so closing it reports nothing.
  AgentSurface::Release(contents);
  if (owned->headless()) {
    // Before the surface (and the page's delegate) goes.
    DestroyHeadlessPage(contents);
    return;
  }
  owned.reset();
  if (tabs::TabInterface* tab = tabs::TabInterface::MaybeGetFromContents(contents)) {
    if (BrowserWindowInterface* window = tab->GetBrowserWindowInterface()) {
      TabStripModel* strip = window->GetTabStripModel();
      const int index = strip->GetIndexOfWebContents(contents);
      if (index != TabStripModel::kNoTab) {
        strip->CloseWebContentsAt(index, TabCloseTypes::CLOSE_NONE);
      }
    }
  }
}

Response Handler::ListSurfaces(
    const String& chat,
    String* out_contract,
    std::unique_ptr<protocol::Array<AuxActor::Surface>>* out_surfaces) {
  if (!IsValidChat(chat)) {
    return Error("invalid-params", "chat");
  }
  *out_contract = kContract;
  *out_surfaces = std::make_unique<protocol::Array<AuxActor::Surface>>();
  for (auto& [id, surface] : surfaces_) {
    if (surface->chat() == chat) {
      (*out_surfaces)->push_back(surface->ToProtocol());
    }
  }
  return Response::Success();
}

void Handler::Observe(const String& chat,
                      const String& surface_id,
                      std::optional<int> since,
                      std::optional<String> scope,
                      std::optional<String> since_hash,
                      std::unique_ptr<ObserveCallback> callback) {
  Surface* surface = Find(chat, surface_id);
  if (!surface) {
    callback->sendFailure(Error("surface-unknown"));
    return;
  }
  const std::string shown = scope.value_or("page");
  if (shown != "page" && shown != "viewport") {
    callback->sendFailure(Error("invalid-params", "scope"));
    return;
  }
  const bool viewport = shown == "viewport";
  if (surface->busy()) {
    callback->sendFailure(Error("surface-busy"));
    return;
  }
  surface->set_busy(true);
  surface->EnsureTask(base::BindOnce(
      [](base::WeakPtr<Handler> handler, std::string id,
         std::optional<int> since, bool viewport,
         std::optional<std::string> since_hash,
         std::unique_ptr<ObserveCallback> callback, bool ok) {
        Surface* surface = nullptr;
        if (handler) {
          auto it = handler->surfaces_.find(id);
          surface = it == handler->surfaces_.end() ? nullptr : it->second.get();
        }
        if (!surface) {
          callback->sendFailure(Error("surface-unknown"));
          return;
        }
        if (!ok) {
          surface->set_busy(false);
          callback->sendFailure(Error("actor-unavailable"));
          return;
        }
        surface->service()->RequestActorSurfaceObservation(
            surface->handle(), *surface->task_id(), std::nullopt,
            base::BindOnce(
                [](base::WeakPtr<Handler> handler, std::string id,
                   std::optional<int> since, bool viewport,
                   std::optional<std::string> since_hash,
                   std::unique_ptr<ObserveCallback> callback,
                   ::actor::ActorKeyedService::TabObservationResult result) {
                  Surface* surface = nullptr;
                  if (handler) {
                    auto it = handler->surfaces_.find(id);
                    surface = it == handler->surfaces_.end() ? nullptr
                                                             : it->second.get();
                  }
                  if (!surface) {
                    callback->sendFailure(Error("surface-unknown"));
                    return;
                  }
                  surface->set_busy(false);
                  if (std::optional<std::string> failure =
                          ::actor::ActorKeyedService::ExtractErrorMessageIfFailed(
                              result)) {
                    const bool navigated =
                        !result.has_value() &&
                        result.error().error_code ==
                            page_content_annotations::FetchPageContextError::
                                kWebContentsChanged;
                    callback->sendFailure(Error(
                        "internal",
                        navigated ? "observation-navigation" : *failure));
                    return;
                  }
                  if (!result.has_value() ||
                      !(*result)->annotated_page_content_result) {
                    callback->sendFailure(Error("internal", "no page content"));
                    return;
                  }
                  std::optional<std::string_view> hash_view =
                      since_hash ? std::optional<std::string_view>(*since_hash)
                                 : std::nullopt;
                  callback->sendSuccess(
                      kContract,
                      surface->Record(
                          std::move(
                              (*result)->annotated_page_content_result->proto),
                          since, viewport, hash_view));
                },
                handler, std::move(id), since, viewport, std::move(since_hash),
                std::move(callback)));
      },
      weak_factory_.GetWeakPtr(), surface->id(), since, viewport,
      std::move(since_hash), std::move(callback)));
}

void Handler::ObserveTarget(const String& target_id,
                            std::optional<String> scope,
                            std::optional<String> since_hash,
                            std::unique_ptr<ObserveTargetCallback> callback) {
  if (target_id.empty()) {
    callback->sendFailure(Error("invalid-params", "targetId"));
    return;
  }
  const std::string shown = scope.value_or("page");
  if (shown != "page" && shown != "viewport") {
    callback->sendFailure(Error("invalid-params", "scope"));
    return;
  }
  const bool viewport = shown == "viewport";
  scoped_refptr<content::DevToolsAgentHost> host =
      content::DevToolsAgentHost::GetForId(target_id);
  content::WebContents* contents =
      host && host->GetType() == content::DevToolsAgentHost::kTypePage
          ? host->GetWebContents()
          : nullptr;
  if (!contents || contents->IsBeingDestroyed() || contents->IsCrashed() ||
      !contents->GetPrimaryMainFrame() ||
      (aux::ghost::IsGhost(contents) &&
       !aux::ghost::IsGhostSplitPane(contents))) {
    callback->sendFailure(Error("surface-unknown"));
    return;
  }
  auto options = optimization_guide::ActionableAIPageContentOptions(
      /*on_critical_path=*/true);
  options->include_passwords_for_redaction = true;
  options->include_otps_for_redaction = true;
  optimization_guide::GetAIPageContent(
      contents, std::move(options),
      base::BindOnce(
          [](base::WeakPtr<Handler> handler,
             base::WeakPtr<content::WebContents> weak_contents, bool viewport,
             std::optional<std::string> since_hash,
             std::unique_ptr<ObserveTargetCallback> callback,
             optimization_guide::AIPageContentResultOrError result) {
            if (!handler) {
              return;
            }
            if (!weak_contents || weak_contents->IsBeingDestroyed() ||
                weak_contents->IsCrashed() ||
                !weak_contents->GetPrimaryMainFrame()) {
              callback->sendFailure(Error("surface-unknown"));
              return;
            }
            if (!result.has_value()) {
              callback->sendFailure(Error("internal", "no page content"));
              return;
            }
            optimization_guide::proto::AnnotatedPageContent apc =
                std::move(result->proto);
            std::vector<Redaction> redactions = Redact(apc);
            if (viewport) {
              KeepViewport(apc);
            }
            std::string bytes;
            apc.SerializeToString(&bytes);
            std::string content_hash = ContentHashHex(bytes);
            const bool unchanged = since_hash && !since_hash->empty() &&
                                   *since_hash == content_hash;
            callback->sendSuccess(
                kContract,
                BuildObservation(*weak_contents, apc, /*observation_id=*/0,
                                 std::move(redactions),
                                 unchanged ? std::string() : std::move(bytes),
                                 std::move(content_hash), viewport, unchanged));
          },
          weak_factory_.GetWeakPtr(), contents->GetWeakPtr(), viewport,
          std::move(since_hash), std::move(callback)));
}

void Handler::Act(const String& chat,
                  const String& surface_id,
                  int observation_id,
                  std::unique_ptr<protocol::Array<AuxActor::Action>> actions,
                  std::optional<bool> stop_on_failure,
                  std::optional<String> approved_origin,
                  std::optional<String> observe,
                  std::optional<bool> since,
                  std::optional<int> settle_ms,
                  std::optional<int> settle_quiet_ms,
                  std::unique_ptr<ActCallback> callback) {
  Surface* surface = Find(chat, surface_id);
  if (!surface) {
    callback->sendFailure(Error("surface-unknown"));
    return;
  }
  if (!actions || actions->empty()) {
    callback->sendFailure(Error("invalid-params", "actions"));
    return;
  }
  Batch::Options options;
  options.stop_on_failure = stop_on_failure.value_or(true);
  options.observe = observe.value_or("page");
  options.since = since.value_or(false);
  if (options.observe != "page" && options.observe != "viewport" &&
      options.observe != "none") {
    callback->sendFailure(Error("invalid-params", "observe"));
    return;
  }
  if (settle_ms) {
    if (*settle_ms < 0) {
      callback->sendFailure(Error("invalid-params", "settleMs"));
      return;
    }
    options.settle_cap = base::Milliseconds(*settle_ms);
  }
  bool has_explicit_settle_quiet = false;
  if (settle_quiet_ms) {
    if (*settle_quiet_ms < 0) {
      callback->sendFailure(Error("invalid-params", "settleQuietMs"));
      return;
    }
    options.settle_quiet = base::Milliseconds(*settle_quiet_ms);
    has_explicit_settle_quiet = true;
  }
  std::vector<PlannedAction> planned(actions->size());
  std::set<std::string> ids;
  bool batch_has_nav_or_submit = false;
  for (size_t i = 0; i < actions->size(); ++i) {
    if (std::optional<Response> error =
            Plan(*(*actions)[i], i, surface->handle(), *surface->contents(),
                 surface->MatchesDocument() ? surface->latest_apc() : nullptr,
                 planned[i])) {
      callback->sendFailure(*error);
      return;
    }
    if (!ids.insert(planned[i].id).second) {
      callback->sendFailure(Error(
          "invalid-params",
          base::StrCat({"actions[", base::NumberToString(i), "].id"})));
      return;
    }
    if (planned[i].type == ActionType::kNavigate ||
        planned[i].type == ActionType::kBack ||
        planned[i].type == ActionType::kForward ||
        (planned[i].type == ActionType::kType && planned[i].submit)) {
      batch_has_nav_or_submit = true;
    }
  }
  if (!has_explicit_settle_quiet) {
    options.settle_quiet =
        batch_has_nav_or_submit ? kSettleQuietNav : kSettleQuietLocal;
  }
  std::optional<url::Origin> approval;
  if (approved_origin) {
    const GURL url(*approved_origin);
    const url::Origin origin = url::Origin::Create(url);
    if (planned.size() != 1 || !url.is_valid() || !url.SchemeIsHTTPOrHTTPS() ||
        origin.Serialize() != *approved_origin ||
        (!IsInput(planned.front().type) &&
         planned.front().type != ActionType::kNavigate)) {
      callback->sendFailure(Error("invalid-params", "approvedOrigin"));
      return;
    }
    approval = origin;
  }
  if (surface->busy()) {
    auto results = std::make_unique<protocol::Array<AuxActor::ActionResult>>();
    for (const PlannedAction& action : planned) {
      results->push_back(
          AuxActor::ActionResult::Create()
              .SetId(action.id)
              .SetStatus("failed")
              .SetDispatched(false)
              .SetMs(0)
              .Build());
      results->back()->SetError(
          AuxActor::ActionError::Create().SetCode("surface-busy").Build());
    }
    callback->sendSuccess(kContract, std::move(results),
                          AuxActor::Timing::Create()
                              .SetActMs(0)
                              .SetSettleMs(0)
                              .SetSettleReason("stable")
                              .SetObserveMs(0)
                              .Build(),
                          nullptr);
    return;
  }
  surface->set_busy(true);
  surface->set_stopping(false);
  surface->set_batch(std::make_unique<Batch>(
      this, surface, std::move(planned), std::move(options), observation_id,
      std::move(approval), std::move(callback)));
  surface->batch()->Start();
}

void Handler::FinishBatch(Surface* surface) {
  surface->set_busy(false);
  // Destroying the batch from inside its own callback: hand it to a task.
  base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(
      FROM_HERE, surface->TakeBatch());
}

Response Handler::Stop(const String& chat,
                       std::optional<String> surface_id,
                       String* out_contract,
                       std::unique_ptr<protocol::Array<String>>* out_surface_ids) {
  if (!IsValidChat(chat)) {
    return Error("invalid-params", "chat");
  }
  *out_contract = kContract;
  *out_surface_ids = std::make_unique<protocol::Array<String>>();
  for (auto& [id, surface] : surfaces_) {
    if (surface->chat() != chat || (surface_id && *surface_id != id)) {
      continue;
    }
    surface->set_stopping(true);
    // A confirmation still waiting is refused: no answer after Stop counts.
    surface->confirmations().RefuseAll("stopped");
    // So is a held page dialog, which nobody would answer now.
    if (AgentSurface* agent = AgentSurface::From(surface->contents())) {
      agent->DismissDialogs();
    }
    surface->StopTask();
    if (Batch* batch = surface->batch()) {
      batch->Cancel();
    }
    (*out_surface_ids)->push_back(id);
  }
  return Response::Success();
}

Response Handler::Describe(
    const String&,
    const String&,
    int,
    std::unique_ptr<protocol::Array<AuxActor::Target>>,
    String*,
    std::unique_ptr<protocol::Array<AuxActor::DescribedTarget>>*) {
  return Error("unsupported", "describe");
}

// Blink may trim a viewport recording to the document's content edge when
// a classic scrollbar occupies the rest. Only the root scroller knows that
// edge; nested scrollers and the bitmap itself cannot establish it.
static gfx::Rect RootScrollArea(
    const optimization_guide::proto::AnnotatedPageContent& apc) {
  const auto& area = apc.root_node()
                         .content_attributes()
                         .interaction_info()
                         .scroller_info()
                         .visible_area();
  return gfx::Rect(area.x(), area.y(), area.width(), area.height());
}

// Where a full-page picture's document origin is from the viewport's: the root
// scroller's offset, in the APC's device pixels.
static gfx::Vector2d PageOffset(
    const optimization_guide::proto::AnnotatedPageContent& apc) {
  return RootScrollArea(apc).OffsetFromOrigin();
}

// All in the picture's pixels: the viewport at its device scale (`pixels`),
// the picture, the clip and the root scroller's visible area, which the APC
// gives in device pixels too.
static bool CapturedRegionFits(gfx::Size pixels,
                               gfx::Size captured,
                               gfx::Rect clip,
                               gfx::Rect before,
                               gfx::Rect after) {
  if (!gfx::Rect(pixels).Contains(gfx::Rect(captured)) ||
      !gfx::Rect(captured).Contains(clip)) {
    return false;
  }
  if (captured == pixels) {
    return true;
  }
  if (before.IsEmpty() || before != after) {
    return false;
  }
  return (captured.width() == pixels.width() ||
          captured.width() == after.width()) &&
         (captured.height() == pixels.height() ||
          captured.height() == after.height());
}

// How a captured picture is returned.
struct PictureOptions {
  bool jpeg = false;
  int quality = 80;
  // Multiplies the device scale, (0, 1].
  double scale = 1;
};

// Operates directly on a raw SkBitmap (zero intermediate PNG encode/decode).
// `masks` (the picture's own pixels, see RedactionMasks) are painted over
// first, so what the observation blanked never reaches the picture either.
// `outlines` (marks) are drawn after them. Then the crop is scaled and encoded.
static std::optional<std::vector<uint8_t>> CropViewportBitmap(
    SkBitmap image,
    gfx::Size captured,
    gfx::Rect clip,
    std::vector<gfx::Rect> masks,
    int mask_outset,
    std::vector<gfx::Rect> outlines,
    int outline_width,
    PictureOptions picture) {
  SkBitmap region;
  if (image.drawsNothing() || image.width() != captured.width() ||
      image.height() != captured.height()) {
    return std::nullopt;
  }
  if (!masks.empty() || !outlines.empty()) {
    if (image.isImmutable()) {
      SkBitmap mutable_copy;
      if (!mutable_copy.tryAllocPixels(image.info()) ||
          !image.readPixels(mutable_copy.pixmap(), 0, 0)) {
        return std::nullopt;
      }
      image = std::move(mutable_copy);
    }
    SkCanvas canvas(image);
    SkPaint paint;
    paint.setColor(SK_ColorBLACK);
    for (gfx::Rect mask : masks) {
      // A little past the box: a focus ring or caret can carry its glyphs.
      mask.Outset(mask_outset);
      mask.Intersect(gfx::Rect(captured));
      if (!mask.IsEmpty()) {
        canvas.drawRect(SkRect::Make(SkIRect::MakeXYWH(
                            mask.x(), mask.y(), mask.width(), mask.height())),
                        paint);
      }
    }
    SkPaint outline;
    outline.setColor(SkColorSetARGB(0xE6, 0xFF, 0x2D, 0x8A));
    outline.setStyle(SkPaint::kStroke_Style);
    outline.setStrokeWidth(outline_width);
    for (const gfx::Rect& box : outlines) {
      canvas.drawRect(SkRect::MakeXYWH(box.x(), box.y(), box.width(),
                                       box.height()),
                      outline);
    }
  }
  if (!image.extractSubset(
          &region,
          SkIRect::MakeXYWH(clip.x(), clip.y(), clip.width(), clip.height()))) {
    return std::nullopt;
  }
  if (picture.scale < 1) {
    const int width = std::max(1, base::ClampRound(region.width() * picture.scale));
    const int height =
        std::max(1, base::ClampRound(region.height() * picture.scale));
    region = skia::ImageOperations::Resize(
        region, skia::ImageOperations::RESIZE_GOOD, width, height);
  }
  if (picture.jpeg) {
    return gfx::JPEGCodec::Encode(region, picture.quality);
  }
  return gfx::PNGCodec::FastEncodeBGRASkBitmap(region, true);
}

static std::optional<std::vector<uint8_t>> CropViewport(
    std::vector<uint8_t> png,
    gfx::Size captured,
    gfx::Rect clip,
    std::vector<gfx::Rect> masks,
    int mask_outset,
    std::vector<gfx::Rect> outlines,
    int outline_width,
    PictureOptions picture) {
  return CropViewportBitmap(gfx::PNGCodec::Decode(png), captured, clip,
                            std::move(masks), mask_outset, std::move(outlines),
                            outline_width, picture);
}

static const optimization_guide::proto::FrameData* FindSubframeData(
    const optimization_guide::proto::ContentNode& node,
    const std::string& doc_id) {
  if (node.content_attributes().has_iframe_data() &&
      node.content_attributes().iframe_data().has_frame_data()) {
    const auto& frame = node.content_attributes().iframe_data().frame_data();
    if (frame.document_identifier().serialized_token() == doc_id) {
      return &frame;
    }
  }
  for (const auto& child : node.children_nodes()) {
    if (const auto* found = FindSubframeData(child, doc_id)) {
      return found;
    }
  }
  return nullptr;
}

static bool IsCrossOriginDocument(
    const optimization_guide::proto::AnnotatedPageContent& apc,
    const std::string& doc_id) {
  const auto* frame = FindSubframeData(apc.root_node(), doc_id);
  if (!frame || frame->url().empty()) {
    return false;
  }
  const url::Origin main_origin =
      url::Origin::Create(GURL(apc.main_frame_data().url()));
  return !url::Origin::Create(GURL(frame->url())).IsSameOriginWith(main_origin);
}

// The main document's iframe that holds `doc_id`, however deep it is nested.
static const optimization_guide::proto::ContentNode* OutermostFrameOf(
    const optimization_guide::proto::ContentNode& node,
    const std::string& doc_id) {
  for (const auto& child : node.children_nodes()) {
    if (child.content_attributes().has_iframe_data()) {
      if (FindSubframeData(child, doc_id)) {
        return &child;
      }
      continue;
    }
    if (const auto* found = OutermostFrameOf(child, doc_id)) {
      return found;
    }
  }
  return nullptr;
}

// The boxes of what Redact() blanked (a password, a one-time code, a card
// number in a field or in text), in the picture's pixels. The APC gives them
// in the viewport's device pixels, and the picture is at the viewport's device
// scale and origin, also when it is trimmed to the content edge beside a
// classic scrollbar (CapturedRegionFits), so each is placed by the viewport's
// pixels (BoxOnPicture) and CropViewport clips it to the picture. A node in a
// frame, whose boxes Paint Preview may place differently, is covered by its
// whole frame in the main document. A node with no box isn't painted.
//
// On a full-page picture (`page_offset`, the document's origin from the
// viewport's) every node is placed by its unclipped box, so what is scrolled
// out of the viewport is painted over where the document shows it.
static std::vector<gfx::Rect> RedactionMasks(
    const optimization_guide::proto::AnnotatedPageContent& apc,
    const std::vector<Redaction>& redactions,
    gfx::Size viewport,
    float device_scale,
    bool blanked_cross_origin,
    std::optional<gfx::Vector2d> page_offset) {
  std::vector<gfx::Rect> masks;
  const std::string& main_document =
      apc.main_frame_data().document_identifier().serialized_token();
  auto add = [&](const optimization_guide::proto::BoundingRect& box) {
    if (box.width() <= 0 || box.height() <= 0) {
      return;
    }
    const gfx::Rect device(box.x(), box.y(), box.width(), box.height());
    masks.push_back(page_offset
                        ? device + *page_offset
                        : BoxOnPicture(device, viewport, device_scale,
                                       gfx::ScaleToRoundedSize(viewport,
                                                               device_scale)));
  };
  auto add_node = [&](const optimization_guide::proto::ContentNode& node) {
    if (!node.content_attributes().has_geometry()) {
      return;
    }
    const auto& geometry = node.content_attributes().geometry();
    if (page_offset && geometry.has_outer_bounding_box()) {
      add(geometry.outer_bounding_box());
    }
    if (geometry.has_visible_bounding_box()) {
      add(geometry.visible_bounding_box());
    }
    for (const auto& fragment : geometry.fragment_visible_bounding_boxes()) {
      add(fragment);
    }
  };
  for (const Redaction& redaction : redactions) {
    const std::optional<Ref> ref = ParseRef(redaction.ref);
    if (!ref) {
      continue;
    }
    if (ref->document_identifier == main_document) {
      if (const auto* node = FindNode(apc, *ref)) {
        add_node(*node);
      }
      continue;
    }
    if (blanked_cross_origin &&
        IsCrossOriginDocument(apc, ref->document_identifier)) {
      // Paint Preview already blanked every cross-origin iframe.
      continue;
    }
    if (const auto* frame =
            OutermostFrameOf(apc.root_node(), ref->document_identifier)) {
      add_node(*frame);
    }
  }
  return masks;
}

// True when any redacted password or OTP node sits inside a subframe. When none
// does, cross-origin embeds (charts, maps, dashboards) can render unblanked in
// `browser_look` without risking credential leakage.
static bool HasSubframeRedaction(
    const optimization_guide::proto::AnnotatedPageContent& apc,
    const std::vector<Redaction>& redactions) {
  const std::string& main_document =
      apc.main_frame_data().document_identifier().serialized_token();
  for (const Redaction& redaction : redactions) {
    const std::optional<Ref> ref = ParseRef(redaction.ref);
    if (!ref || ref->document_identifier != main_document) {
      return true;
    }
  }
  return false;
}

// Every control the daemon lists, with its box on the viewport: in the
// picture's pixels (`outlines`, to draw) and in the viewport's DIPs, the
// coordinates a click takes (`marks`). On a full-page picture (`page_offset`)
// each control is at its unclipped box in the document, in the document's
// DIPs (less the viewport's scroll offset, where a click takes it).
static void MarkControls(
    const optimization_guide::proto::AnnotatedPageContent& apc,
    gfx::Size viewport,
    float device_scale,
    gfx::Rect clip,
    std::optional<gfx::Vector2d> page_offset,
    std::vector<gfx::Rect>* outlines,
    protocol::Array<AuxActor::Mark>* marks) {
  const gfx::Size pixels = gfx::ScaleToRoundedSize(viewport, device_scale);
  for (const auto& [ref_string, info] : DescribeTargets(apc)) {
    const std::optional<Ref> ref = ParseRef(ref_string);
    const auto* node = ref ? FindNode(apc, *ref) : nullptr;
    if (!node || !node->content_attributes().has_geometry()) {
      continue;
    }
    const auto& geometry = node->content_attributes().geometry();
    const bool use_outer = page_offset && geometry.has_outer_bounding_box();
    if (!use_outer && !geometry.has_visible_bounding_box()) {
      continue;
    }
    const auto& box = use_outer ? geometry.outer_bounding_box()
                                : geometry.visible_bounding_box();
    const gfx::Rect device =
        gfx::Rect(box.x(), box.y(), box.width(), box.height()) +
        page_offset.value_or(gfx::Vector2d());
    const gfx::Rect on_picture = gfx::IntersectRects(
        page_offset ? device
                    : BoxOnPicture(device, viewport, device_scale, pixels),
        clip);
    if (on_picture.IsEmpty()) {
      continue;
    }
    outlines->push_back(on_picture);
    const gfx::Rect dips = gfx::ScaleToEnclosingRect(device, 1 / device_scale);
    marks->push_back(AuxActor::Mark::Create()
                         .SetRef(ref_string)
                         .SetX(dips.x())
                         .SetY(dips.y())
                         .SetWidth(dips.width())
                         .SetHeight(dips.height())
                         .Build());
  }
}

void Handler::Capture(const String& chat,
                      const String& surface_id,
                      const String& space_id,
                      int observation_id,
                      std::optional<int> x,
                      std::optional<int> y,
                      std::optional<int> width,
                      std::optional<int> height,
                      std::optional<String> format,
                      std::optional<int> quality,
                      std::optional<double> scale,
                      std::optional<bool> marks,
                      std::optional<bool> full_page,
                      std::unique_ptr<CaptureCallback> callback) {
  namespace pca = page_content_annotations;
  const bool whole_page = full_page.value_or(false);
  Surface* surface = Find(chat, surface_id);
  if (!surface) {
    callback->sendFailure(Error("surface-unknown"));
    return;
  }
  if (surface->busy()) {
    callback->sendFailure(Error("surface-busy"));
    return;
  }
  if (std::optional<Response> refusal =
          surface->CheckCapture(space_id, observation_id)) {
    callback->sendFailure(*refusal);
    return;
  }
  PictureOptions picture;
  const std::string mime_format = format.value_or("png");
  if (mime_format != "png" && mime_format != "jpeg") {
    callback->sendFailure(Error("invalid-params", "format"));
    return;
  }
  picture.jpeg = mime_format == "jpeg";
  picture.quality = quality.value_or(80);
  if (picture.quality < 1 || picture.quality > 100) {
    callback->sendFailure(Error("invalid-params", "quality"));
    return;
  }
  picture.scale = scale.value_or(1);
  if (!(picture.scale > 0 && picture.scale <= 1)) {
    callback->sendFailure(Error("invalid-params", "scale"));
    return;
  }
  const int given = x.has_value() + y.has_value() + width.has_value() +
                    height.has_value();
  if (given != 0 && given != 4) {
    callback->sendFailure(Error("invalid-params", "region"));
    return;
  }
  auto* view = surface->contents()->GetRenderWidgetHostView();
  if (!view) {
    callback->sendFailure(
        Error("needs-user", "render widget view unavailable"));
    return;
  }
  const gfx::Size viewport = view->GetViewBounds().size();
  const float device_scale = view->GetDeviceScaleFactor();
  const auto& observed = surface->latest_apc()->viewport_geometry();
  const gfx::Rect region = given ? gfx::Rect(*x, *y, *width, *height)
                                 : gfx::Rect(viewport);
  // A full page's region is checked against the document once it is drawn.
  if (region.x() < 0 || region.y() < 0 || region.width() <= 0 ||
      region.height() <= 0 ||
      (!whole_page && (region.width() > viewport.width() ||
                       region.x() > viewport.width() - region.width() ||
                       region.height() > viewport.height() ||
                       region.y() > viewport.height() - region.height())) ||
      viewport.width() != observed.width() ||
      viewport.height() != observed.height()) {
    callback->sendFailure(
        Error("invalid-params", "region outside observed viewport"));
    return;
  }
  auto pre_apc = *surface->latest_apc();
  const bool blank_cross_origin = HasSubframeRedaction(pre_apc, Redact(pre_apc));
  // The picture at the display's device scale, as the owner sees the page:
  // the region's points times that scale (a Retina display gives two pixels
  // per point).
  const gfx::Size pixels = gfx::ScaleToRoundedSize(viewport, device_scale);
  // Rounded per edge, so a fractional scale can make an edge a pixel off; the
  // clip never leaves the viewport's pixels. A full page's is the document's
  // region, or empty for all of it.
  const gfx::Rect scaled_region(base::ClampRound(region.x() * device_scale),
                                base::ClampRound(region.y() * device_scale),
                                base::ClampRound(region.width() * device_scale),
                                base::ClampRound(region.height() * device_scale));
  const gfx::Rect pixel_clip =
      whole_page ? (given ? scaled_region : gfx::Rect())
                 : gfx::IntersectRects(scaled_region, gfx::Rect(pixels));

  auto current = base::BindRepeating(
      [](base::WeakPtr<Handler> handler, std::string chat, std::string id,
         std::string space, int observation, uint64_t generation,
         gfx::Size viewport, float device_scale) -> Surface* {
        Surface* s = handler ? handler->Find(chat, id) : nullptr;
        if (!s) {
          return nullptr;
        }
        auto* current_view = s->contents()->GetRenderWidgetHostView();
        if (!s->CanCapture(space, observation) ||
            s->capture_generation() != generation || !current_view ||
            current_view->GetViewBounds().size() != viewport ||
            current_view->GetDeviceScaleFactor() != device_scale) {
          s->set_busy(false);
          return nullptr;
        }
        return s;
      },
      weak_factory_.GetWeakPtr(), chat, surface_id, space_id, observation_id,
      surface->capture_generation(), viewport, device_scale);
  class CaptureReply : public base::RefCounted<CaptureReply> {
   public:
    CaptureReply(base::RepeatingCallback<Surface*()> current,
                 std::unique_ptr<CaptureCallback> callback)
        : current_(std::move(current)), callback_(std::move(callback)) {
      timer_.Start(
          FROM_HERE, base::Seconds(60),
          base::BindOnce(&CaptureReply::OnTimeout, base::Unretained(this)));
    }
    std::unique_ptr<CaptureCallback> Take() {
      timer_.Stop();
      return std::move(callback_);
    }

   private:
    friend class base::RefCounted<CaptureReply>;
    ~CaptureReply() = default;
    void OnTimeout() {
      if (auto callback = Take()) {
        if (Surface* s = current_.Run()) {
          s->set_busy(false);
        }
        callback->sendFailure(
            Error("needs-user", "the page capture timed out"));
      }
    }
    base::RepeatingCallback<Surface*()> current_;
    std::unique_ptr<CaptureCallback> callback_;
    base::OneShotTimer timer_;
  };
  auto reply = base::MakeRefCounted<CaptureReply>(current, std::move(callback));
  surface->set_busy(true);
  auto run_paint_preview = base::BindOnce(
      [](base::RepeatingCallback<Surface*()> current, gfx::Size pixels,
         gfx::Size viewport, float device_scale, gfx::Rect clip,
         bool whole_page, bool blank_cross_origin, PictureOptions picture,
         bool want_marks, scoped_refptr<CaptureReply> reply) {
        Surface* s = current.Run();
        if (!s) {
          if (auto cb = reply->Take()) {
            cb->sendFailure(
                Error("stale-ref", "the captured surface changed"));
          }
          return;
        }
        pca::FetchPageContextOptions options;
        options.annotated_page_content_options =
            optimization_guide::ActionableAIPageContentOptions(true);
        options.annotated_page_content_options->include_passwords_for_redaction =
            true;
        options.annotated_page_content_options->include_otps_for_redaction =
            true;
        pca::PaintPreviewOptions paint;
        paint.iframe_redaction_scope =
            blank_cross_origin
                ? pca::ScreenshotIframeRedactionScope::kCrossOrigin
                : pca::ScreenshotIframeRedactionScope::kNone;
        // A recording embeds glyph data for each text face/weight in the view.
        // Room for font-heavy pages (many macOS variable-font faces).
        paint.max_per_capture_bytes = 256 * 1024 * 1024;
        pca::ScreenshotOptions::ScreenshotCollectionOptions collection;
        collection.max_width = pixels.width();
        collection.max_height = pixels.height();
        collection.screenshot_image_format =
            pca::ScreenshotOptions::ScreenshotImageFormat::kPng;
        options.screenshot_options =
            whole_page ? pca::ScreenshotOptions::FullPage(paint, collection)
                       : pca::ScreenshotOptions::ViewportOnly(paint, collection);
        pca::FetchPageContext(
            *s->contents(), options, nullptr,
            base::BindOnce(
                [](base::RepeatingCallback<Surface*()> current,
                   gfx::Size viewport, float device_scale, gfx::Rect clip,
                   bool whole_page, bool blank_cross_origin,
                   PictureOptions picture, bool want_marks,
                   scoped_refptr<CaptureReply> reply,
                   pca::FetchPageContextResultCallbackArg result) {
                  auto callback = reply->Take();
                  if (!callback) {
                    return;
                  }
                  Surface* s = current.Run();
                  if (!s) {
                    callback->sendFailure(
                        Error("stale-ref", "the captured surface changed"));
                    return;
                  }
                  if (!result.has_value()) {
                    s->set_busy(false);
                    callback->sendFailure(
                        Error("needs-user",
                              base::StrCat(
                                  {"page context unavailable, status ",
                                   base::NumberToString(static_cast<int>(
                                       result.error().error_code))})));
                    return;
                  }
                  const auto& content = (*result)->annotated_page_content_result;
                  const auto& screenshot = (*result)->screenshot_result;
                  if (!content.has_value() || !screenshot.has_value()) {
                    // Only status codes and our own stage labels can leave
                    // Chromium. Renderer and provider errors may contain page
                    // or user text.
                    std::string reason;
                    if (!content.has_value()) {
                      reason = base::StrCat(
                          {"annotated content unavailable, status ",
                           base::NumberToString(
                               static_cast<int>(content.error().status))});
                    }
                    if (!screenshot.has_value()) {
                      const auto& error = screenshot.error();
                      if (!reason.empty()) {
                        reason += "; ";
                      }
                      reason += base::StrCat(
                          {"screenshot unavailable, status ",
                           base::NumberToString(
                               static_cast<int>(error.status))});
                      if (base::StartsWith(error.message, "CaptureStatus::")) {
                        reason += " (recording)";
                      } else if (error.message == "Compositor disconnected") {
                        reason += " (disconnected)";
                      } else if (error.message ==
                                 "Paint Preview composition failed") {
                        reason += " (composition)";
                      } else if (error.message ==
                                 "Paint Preview bitmap failed") {
                        reason += " (rasterization)";
                      }
                    }
                    s->set_busy(false);
                    callback->sendFailure(Error("needs-user", reason));
                    return;
                  }
                  auto apc =
                      std::move((*result)->annotated_page_content_result->proto);
                  auto& shot = *(*result)->screenshot_result;
                  if (apc.main_frame_data()
                              .document_identifier()
                              .serialized_token() !=
                          s->latest_apc()
                              ->main_frame_data()
                              .document_identifier()
                              .serialized_token() ||
                      shot.mime_type != "image/png") {
                    s->set_busy(false);
                    callback->sendFailure(Error(
                        "stale-ref", "the document changed; observe again"));
                    return;
                  }
                  // A full page starts at the document's origin, the root
                  // scroller's offset before the viewport's.
                  const std::optional<gfx::Vector2d> page_offset =
                      whole_page ? std::make_optional(PageOffset(apc))
                                 : std::nullopt;
                  // A password, code or card on the page is painted over, not a
                  // reason to refuse the picture.
                  std::vector<gfx::Rect> masks = RedactionMasks(
                      apc, Redact(apc), viewport, device_scale,
                      blank_cross_origin, page_offset);
                  // Chromium paints its own password, code and payment boxes by
                  // the picture's ratio to the viewport, which a picture
                  // trimmed beside a classic scrollbar skews; they are painted
                  // again where they are.
                  for (const gfx::Rect& box :
                       (*result)
                           ->annotated_page_content_result
                           ->visible_bounding_boxes_for_redaction) {
                    masks.push_back(
                        page_offset
                            ? box + *page_offset
                            : BoxOnPicture(
                                  box, viewport, device_scale,
                                  gfx::ScaleToRoundedSize(viewport,
                                                          device_scale)));
                  }
                  const auto& observed = apc.viewport_geometry();
                  if (whole_page) {
                    if (clip.IsEmpty()) {
                      clip = gfx::Rect(shot.dimensions);
                    }
                    if (!gfx::Rect(shot.dimensions).Contains(clip)) {
                      s->set_busy(false);
                      callback->sendFailure(Error(
                          "invalid-params",
                          base::StrCat({"region outside the page, ",
                                        gfx::ScaleToFlooredSize(
                                            shot.dimensions, 1 / device_scale)
                                            .ToString()})));
                      return;
                    }
                  }
                  const auto before = RootScrollArea(*s->latest_apc());
                  const auto after = RootScrollArea(apc);
                  if (gfx::Size(observed.width(), observed.height()) !=
                          viewport ||
                      (!whole_page &&
                       !CapturedRegionFits(
                           gfx::ScaleToRoundedSize(viewport, device_scale),
                           shot.dimensions, clip, before, after))) {
                    s->set_busy(false);
                    callback->sendFailure(Error(
                        "needs-user",
                        base::StrCat(
                            {"capture ", shot.dimensions.ToString(),
                             ", viewport ", viewport.ToString(), ", observed ",
                             gfx::Size(observed.width(), observed.height())
                                 .ToString(),
                             ", root content ", after.ToString(),
                             ", device scale ",
                             base::NumberToString(device_scale)})));
                    return;
                  }
                  std::vector<gfx::Rect> outlines;
                  std::unique_ptr<protocol::Array<AuxActor::Mark>> mark_list;
                  if (want_marks) {
                    mark_list =
                        std::make_unique<protocol::Array<AuxActor::Mark>>();
                    MarkControls(apc, viewport, device_scale, clip, page_offset,
                                 &outlines, mark_list.get());
                  }
                  const int out_width =
                      picture.scale < 1
                          ? std::max(
                                1, base::ClampRound(clip.width() * picture.scale))
                          : clip.width();
                  const int out_height =
                      picture.scale < 1
                          ? std::max(1, base::ClampRound(clip.height() *
                                                         picture.scale))
                          : clip.height();
                  base::ThreadPool::PostTaskAndReplyWithResult(
                      FROM_HERE, {base::TaskPriority::USER_VISIBLE},
                      base::BindOnce(&CropViewport,
                                     std::move(shot.screenshot_data),
                                     shot.dimensions, clip, std::move(masks),
                                     base::ClampCeil(2 * device_scale),
                                     std::move(outlines),
                                     base::ClampCeil(2 * device_scale), picture),
                      base::BindOnce(
                          [](base::RepeatingCallback<Surface*()> current,
                             gfx::Size size, bool jpeg,
                             optimization_guide::proto::AnnotatedPageContent apc,
                             std::unique_ptr<protocol::Array<AuxActor::Mark>>
                                 marks,
                             std::unique_ptr<CaptureCallback> callback,
                             std::optional<std::vector<uint8_t>> bytes) {
                            Surface* s = current.Run();
                            if (!s) {
                              callback->sendFailure(Error(
                                  "stale-ref", "the captured surface changed"));
                              return;
                            }
                            s->set_busy(false);
                            if (!bytes) {
                              callback->sendFailure(
                                  Error("needs-user",
                                        "the verified viewport picture could "
                                        "not be cropped"));
                              return;
                            }
                            callback->sendSuccess(
                                kContract, jpeg ? "image/jpeg" : "image/png",
                                protocol::Binary::fromSpan(*bytes),
                                size.width(), size.height(),
                                s->Record(std::move(apc)), std::move(marks));
                          },
                          current, gfx::Size(out_width, out_height),
                          picture.jpeg, std::move(apc), std::move(mark_list),
                          std::move(callback)));
                },
                current, viewport, device_scale, clip, whole_page,
                blank_cross_origin, picture, want_marks, std::move(reply)));
      },
      current, pixels, viewport, device_scale, pixel_clip, whole_page,
      blank_cross_origin, picture, marks.value_or(false), reply);

  // GPU fast path for viewport captures when a live compositor surface exists
  // and no cross-origin iframe requires Paint Preview blanking: avoids the
  // utility-process Paint Preview cycle AND eliminates PNG encode -> decode ->
  // re-encode by passing the SkBitmap straight into CropViewportBitmap.
  if (!whole_page && !blank_cross_origin && view->IsSurfaceAvailableForCopy()) {
    struct FastCaptureState : public base::RefCounted<FastCaptureState> {
      base::RepeatingCallback<Surface*()> current;
      gfx::Size viewport;
      float device_scale = 1.0f;
      gfx::Rect clip;
      PictureOptions picture;
      bool want_marks = false;
      scoped_refptr<CaptureReply> reply;
      base::OnceClosure fallback;
      bool apc_done = false;
      bool shot_done = false;
      optimization_guide::AIPageContentResultOrError apc_result;
      SkBitmap bitmap;

      void MaybeComplete() {
        if (!apc_done || !shot_done) {
          return;
        }
        Surface* s = current.Run();
        if (!s) {
          if (auto cb = reply->Take()) {
            cb->sendFailure(
                Error("stale-ref", "the captured surface changed"));
          }
          return;
        }
        const gfx::Size captured_dims(bitmap.width(), bitmap.height());
        const gfx::Size expected_pixels =
            gfx::ScaleToRoundedSize(viewport, device_scale);
        if (bitmap.drawsNothing() || !apc_result.has_value()) {
          if (fallback) {
            std::move(fallback).Run();
          }
          return;
        }
        auto apc = std::move(apc_result->proto);
        const auto& observed_geom = apc.viewport_geometry();
        const auto before = RootScrollArea(*s->latest_apc());
        const auto after = RootScrollArea(apc);
        if (apc.main_frame_data().document_identifier().serialized_token() !=
            s->latest_apc()
                ->main_frame_data()
                .document_identifier()
                .serialized_token()) {
          if (auto cb = reply->Take()) {
            s->set_busy(false);
            cb->sendFailure(
                Error("stale-ref", "the document changed; observe again"));
          }
          return;
        }
        if (gfx::Size(observed_geom.width(), observed_geom.height()) !=
                viewport ||
            !CapturedRegionFits(expected_pixels, captured_dims, clip, before,
                                after)) {
          if (fallback) {
            std::move(fallback).Run();
          }
          return;
        }
        auto cb = reply->Take();
        if (!cb) {
          return;
        }
        // blanked_cross_origin=false guarantees any newly appeared subframe
        // password/OTP gets its entire outermost iframe masked solid black.
        std::vector<gfx::Rect> masks =
            RedactionMasks(apc, Redact(apc), viewport, device_scale,
                           /*blanked_cross_origin=*/false, std::nullopt);
        for (const gfx::Rect& box :
             apc_result->visible_bounding_boxes_for_redaction) {
          masks.push_back(
              BoxOnPicture(box, viewport, device_scale, expected_pixels));
        }
        std::vector<gfx::Rect> outlines;
        std::unique_ptr<protocol::Array<AuxActor::Mark>> mark_list;
        if (want_marks) {
          mark_list = std::make_unique<protocol::Array<AuxActor::Mark>>();
          MarkControls(apc, viewport, device_scale, clip, std::nullopt,
                       &outlines, mark_list.get());
        }
        const int out_width =
            picture.scale < 1
                ? std::max(1, base::ClampRound(clip.width() * picture.scale))
                : clip.width();
        const int out_height =
            picture.scale < 1
                ? std::max(1, base::ClampRound(clip.height() * picture.scale))
                : clip.height();
        base::ThreadPool::PostTaskAndReplyWithResult(
            FROM_HERE, {base::TaskPriority::USER_VISIBLE},
            base::BindOnce(&CropViewportBitmap, std::move(bitmap),
                           captured_dims, clip, std::move(masks),
                           base::ClampCeil(2 * device_scale),
                           std::move(outlines),
                           base::ClampCeil(2 * device_scale), picture),
            base::BindOnce(
                [](base::RepeatingCallback<Surface*()> current, gfx::Size size,
                   bool jpeg,
                   optimization_guide::proto::AnnotatedPageContent apc,
                   std::unique_ptr<protocol::Array<AuxActor::Mark>> marks,
                   std::unique_ptr<CaptureCallback> callback,
                   std::optional<std::vector<uint8_t>> bytes) {
                  Surface* s = current.Run();
                  if (!s) {
                    callback->sendFailure(
                        Error("stale-ref", "the captured surface changed"));
                    return;
                  }
                  s->set_busy(false);
                  if (!bytes) {
                    callback->sendFailure(
                        Error("needs-user",
                              "the verified viewport picture could not be "
                              "cropped"));
                    return;
                  }
                  callback->sendSuccess(
                      kContract, jpeg ? "image/jpeg" : "image/png",
                      protocol::Binary::fromSpan(*bytes), size.width(),
                      size.height(), s->Record(std::move(apc)),
                      std::move(marks));
                },
                current, gfx::Size(out_width, out_height), picture.jpeg,
                std::move(apc), std::move(mark_list), std::move(cb)));
      }

     private:
      friend class base::RefCounted<FastCaptureState>;
      ~FastCaptureState() = default;
    };

    auto fast = base::MakeRefCounted<FastCaptureState>();
    fast->current = current;
    fast->viewport = viewport;
    fast->device_scale = device_scale;
    fast->clip = pixel_clip;
    fast->picture = picture;
    fast->want_marks = marks.value_or(false);
    fast->reply = reply;
    fast->fallback = std::move(run_paint_preview);

    auto apc_options = optimization_guide::ActionableAIPageContentOptions(
        /*on_critical_path=*/true);
    apc_options->include_passwords_for_redaction = true;
    apc_options->include_otps_for_redaction = true;
    optimization_guide::GetAIPageContent(
        surface->contents(), std::move(apc_options),
        base::BindOnce(
            [](scoped_refptr<FastCaptureState> state,
               optimization_guide::AIPageContentResultOrError result) {
              state->apc_result = std::move(result);
              state->apc_done = true;
              state->MaybeComplete();
            },
            fast));
    view->CopyFromSurface(
        gfx::Rect(), pixels, base::Seconds(10),
        base::BindOnce(
            [](scoped_refptr<FastCaptureState> state,
               const content::CopyFromSurfaceResult& result) {
              if (result.has_value()) {
                state->bitmap = result->bitmap;
              }
              state->shot_done = true;
              state->MaybeComplete();
            },
            fast));
    return;
  }
  std::move(run_paint_preview).Run();
}

Response Handler::Respond(const String& chat,
                          const String& surface_id,
                          const String& dialog_id,
                          bool accept,
                          std::optional<String> prompt_text,
                          std::optional<String> origin,
                          std::unique_ptr<protocol::Array<String>> files,
                          std::optional<String> username,
                          std::optional<String> password,
                          String* out_contract,
                          bool* out_handled) {
  // Answers a page dialog the surface holds ("js-" ids, dialogOpened) or one
  // of the actor's confirmations (decision 18). Bound to this session's
  // surface (another session's surface id is unknown here) and to the request
  // id; a confirmation also to the request's origin. "file-" answers a held
  // file chooser, "auth-" a held sign-in prompt.
  if (base::StartsWith(dialog_id, "file-")) {
    Surface* held = Find(chat, surface_id);
    if (!held) {
      return Error("surface-unknown");
    }
    std::vector<base::FilePath> paths;
    if (accept) {
      if (!files || files->empty()) {
        return Error("invalid-params", "files");
      }
      for (const String& file : *files) {
        base::FilePath path(file);
        if (!path.IsAbsolute() || path.ReferencesParent()) {
          return Error("invalid-params", "files");
        }
        paths.push_back(std::move(path));
      }
    }
    AgentSurface* agent = AgentSurface::From(held->contents());
    *out_contract = kContract;
    *out_handled =
        agent && agent->AnswerFileChooser(dialog_id, accept ? &paths : nullptr);
    return Response::Success();
  }
  if (base::StartsWith(dialog_id, "auth-")) {
    Surface* held = Find(chat, surface_id);
    if (!held) {
      return Error("surface-unknown");
    }
    std::optional<std::pair<std::u16string, std::u16string>> credentials;
    if (accept) {
      credentials.emplace(base::UTF8ToUTF16(username.value_or("")),
                          base::UTF8ToUTF16(password.value_or("")));
    }
    AgentSurface* agent = AgentSurface::From(held->contents());
    *out_contract = kContract;
    *out_handled = agent && agent->AnswerLogin(dialog_id, credentials);
    return Response::Success();
  }
  if (files || username || password) {
    return Error("invalid-params",
                 "files, username and password answer a file chooser or "
                 "sign-in prompt");
  }
  if (base::StartsWith(dialog_id, "js-")) {
    Surface* held = Find(chat, surface_id);
    if (!held) {
      return Error("surface-unknown");
    }
    AgentSurface* agent = AgentSurface::From(held->contents());
    *out_contract = kContract;
    *out_handled =
        agent && agent->AnswerDialog(
                     dialog_id, accept,
                     prompt_text ? std::optional<std::u16string>(
                                       base::UTF8ToUTF16(*prompt_text))
                                 : std::nullopt);
    return Response::Success();
  }
  if (prompt_text) {
    return Error("invalid-params", "promptText answers only a page prompt");
  }
  std::optional<url::Origin> answered_for;
  if (origin) {
    const GURL url(*origin);
    if (!url.is_valid() || url::Origin::Create(url).Serialize() != *origin) {
      return Error("invalid-params", "origin");
    }
    answered_for = url::Origin::Create(url);
  }
  Surface* surface = Find(chat, surface_id);
  if (!surface) {
    return Error("surface-unknown");
  }
  *out_contract = kContract;
  *out_handled = surface->confirmations().Answer(dialog_id, accept, answered_for);
  return Response::Success();
}

Response Handler::SetOriginScope(
    const String& chat,
    const String& surface_id,
    std::unique_ptr<protocol::Array<String>> allowed_origins,
    std::optional<String> navigation,
    String* out_contract,
    std::unique_ptr<protocol::Array<String>>* out_allowed_origins,
    String* out_navigation) {
  Surface* surface = Find(chat, surface_id);
  AgentSurface* marked = surface ? AgentSurface::From(surface->contents()) : nullptr;
  if (!marked) {
    return Error("surface-unknown");
  }
  const OriginScope::Navigation current = marked->scope().navigation();
  const std::string mode = navigation.value_or(
      current == OriginScope::Navigation::kAny ? "any" : "scoped");
  if (mode != "scoped" && mode != "any") {
    return Error("invalid-params", "navigation");
  }
  if (!allowed_origins) {
    return Error("invalid-params", "allowedOrigins");
  }
  std::string bad;
  std::optional<OriginScope> parsed = OriginScope::Parse(
      *allowed_origins,
      mode == "any" ? OriginScope::Navigation::kAny
                    : OriginScope::Navigation::kScoped,
      &bad);
  if (!parsed) {
    return Error("invalid-params", base::StrCat({"allowedOrigins ", bad}));
  }
  marked->SetScope(std::move(*parsed));
  *out_contract = kContract;
  auto entries = std::make_unique<protocol::Array<String>>();
  for (std::string& entry : marked->scope().Entries()) {
    entries->push_back(std::move(entry));
  }
  *out_allowed_origins = std::move(entries);
  *out_navigation = mode;
  return Response::Success();
}

Response Handler::Pause(const String& chat,
                        std::optional<String> surface_id,
                        const String& reason,
                        String* out_contract,
                        std::unique_ptr<protocol::Array<String>>* out_surface_ids) {
  if (!IsValidChat(chat)) {
    return Error("invalid-params", "chat");
  }
  if (reason != "approval" && reason != "user") {
    return Error("invalid-params", "reason");
  }
  *out_contract = kContract;
  *out_surface_ids = std::make_unique<protocol::Array<String>>();
  for (auto& [id, surface] : surfaces_) {
    if (surface->chat() != chat || (surface_id && *surface_id != id)) {
      continue;
    }
    // A take-over already in place stays the user's.
    if (surface->paused().empty()) {
      surface->SetPaused(reason == "user" ? "paused-user" : "paused-approval",
                         "paused");
    }
    (*out_surface_ids)->push_back(id);
  }
  return Response::Success();
}

Response Handler::SetViewport(const String& chat,
                              const String& surface_id,
                              int width,
                              int height,
                              String* out_contract) {
  Surface* surface = Find(chat, surface_id);
  if (!surface) {
    return Error("surface-unknown");
  }
  if (!surface->headless()) {
    // A background tab is sized as a headless page is, and takes its
    // window's size again when it is shown. A tab the person's window shows,
    // including the other pane of a split, is sized by that window, and
    // theirs to change.
    tabs::TabInterface* tab =
        tabs::TabInterface::MaybeGetFromContents(surface->contents());
    if (!tab || ShownToPerson(*tab)) {
      return Error("unsupported",
                   "the person's window shows this tab, so its viewport is "
                   "the window's");
    }
  }
  if (width < 1 || height < 1) {
    return Error("invalid-params", "width and height");
  }
  if (surface->headless()) {
    surface->set_headless_size(gfx::Size(width, height));
    ApplyHeadlessGeometry(surface->contents(), gfx::Size(width, height));
  } else {
    surface->contents()->Resize(gfx::Rect(width, height));
  }
  *out_contract = kContract;
  return Response::Success();
}

Response Handler::Clipboard(const String& chat,
                            const String& surface_id,
                            std::optional<String> text,
                            std::optional<String> html,
                            String* out_contract,
                            String* out_text,
                            String* out_html) {
  Surface* surface = Find(chat, surface_id);
  AgentSurface* agent = surface ? AgentSurface::From(surface->contents()) : nullptr;
  if (!agent) {
    return Error("surface-unknown");
  }
  if (text || html) {
    agent->SetClipboard(base::UTF8ToUTF16(text.value_or("")),
                        base::UTF8ToUTF16(html.value_or("")), GURL());
  }
  *out_contract = kContract;
  *out_text = base::UTF16ToUTF8(agent->clipboard().text);
  *out_html = base::UTF16ToUTF8(agent->clipboard().html);
  return Response::Success();
}

Response Handler::Resume(const String& chat,
                         std::optional<String> surface_id,
                         String* out_contract,
                         std::unique_ptr<protocol::Array<String>>* out_surface_ids) {
  if (!IsValidChat(chat)) {
    return Error("invalid-params", "chat");
  }
  *out_contract = kContract;
  *out_surface_ids = std::make_unique<protocol::Array<String>>();
  for (auto& [id, surface] : surfaces_) {
    if (surface->chat() != chat || (surface_id && *surface_id != id)) {
      continue;
    }
    surface->SetPaused(std::string(), "resumed");
    (*out_surface_ids)->push_back(id);
  }
  return Response::Success();
}

// Browser-side console observer for a DevTools page target. Captures console
// messages across main frame and subframes via WebContentsObserver without
// attaching chrome.debugger or enabling V8 Runtime inspection.
class Handler::ConsoleWatcher : public content::WebContentsObserver {
 public:
  struct Entry {
    int id = 0;
    std::string level;
    std::string text;
    double time = 0.0;
    std::string url;
    int line = 0;
    std::string stack;
    std::string frame;
  };

  ConsoleWatcher(Handler* handler,
                 std::string target_id,
                 content::WebContents* contents)
      : content::WebContentsObserver(contents),
        handler_(handler),
        target_id_(std::move(target_id)) {}
  ~ConsoleWatcher() override = default;

  static std::unique_ptr<AuxActor::ConsoleMessage> ToProtocol(
      const Entry& entry) {
    auto msg = AuxActor::ConsoleMessage::Create()
                   .SetId(entry.id)
                   .SetLevel(entry.level)
                   .SetText(entry.text)
                   .SetTime(entry.time)
                   .Build();
    if (!entry.url.empty()) {
      msg->SetUrl(entry.url);
    }
    if (entry.line > 0) {
      msg->SetLine(entry.line);
    }
    if (!entry.stack.empty()) {
      msg->SetStack(entry.stack);
    }
    if (!entry.frame.empty()) {
      msg->SetFrame(entry.frame);
    }
    return msg;
  }

  std::unique_ptr<protocol::Array<AuxActor::ConsoleMessage>> Read(
      std::optional<int> since,
      bool clear) {
    auto out = std::make_unique<protocol::Array<AuxActor::ConsoleMessage>>();
    for (const Entry& entry : entries_) {
      if (since && entry.id <= *since) {
        continue;
      }
      out->push_back(ToProtocol(entry));
    }
    if (clear) {
      entries_.clear();
    }
    return out;
  }

  // content::WebContentsObserver:
  void OnDidAddMessageToConsole(
      content::RenderFrameHost* source_frame,
      blink::mojom::ConsoleMessageLevel log_level,
      const std::u16string& message,
      int32_t line_no,
      const std::u16string& source_id,
      const std::optional<std::u16string>& untrusted_stack_trace) override {
    Entry entry;
    entry.id = ++next_id_;
    switch (log_level) {
      case blink::mojom::ConsoleMessageLevel::kVerbose:
        entry.level = "debug";
        break;
      case blink::mojom::ConsoleMessageLevel::kInfo:
        entry.level = "log";
        break;
      case blink::mojom::ConsoleMessageLevel::kWarning:
        entry.level = "warn";
        break;
      case blink::mojom::ConsoleMessageLevel::kError:
        entry.level = "error";
        break;
    }
    entry.text = base::UTF16ToUTF8(message);
    entry.time =
        base::Time::Now().InMillisecondsFSinceUnixEpochIgnoringNull();
    if (!source_id.empty()) {
      entry.url = base::UTF16ToUTF8(source_id);
    }
    if (line_no > 0) {
      entry.line = line_no;
    }
    if (untrusted_stack_trace && !untrusted_stack_trace->empty()) {
      entry.stack = base::UTF16ToUTF8(*untrusted_stack_trace);
    }
    if (source_frame && web_contents() &&
        source_frame != web_contents()->GetPrimaryMainFrame()) {
      entry.frame = source_frame->GetLastCommittedURL().spec();
    }
    if (entries_.size() >= kConsoleBufferLimit) {
      entries_.pop_front();
    }
    entries_.push_back(entry);
    if (!handler_->closing_) {
      handler_->frontend_->ConsoleMessage(target_id_, ToProtocol(entry));
    }
  }

  void WebContentsDestroyed() override {
    Observe(nullptr);
    handler_->OnConsoleWatcherGone(target_id_);
  }

 private:
  const raw_ptr<Handler> handler_;
  const std::string target_id_;
  int next_id_ = 0;
  std::deque<Entry> entries_;
};

Response Handler::WatchConsole(const String& target_id,
                               std::optional<bool> enabled,
                               String* out_contract,
                               bool* out_enabled) {
  if (target_id.empty()) {
    return Error("invalid-params", "targetId");
  }
  const bool want = enabled.value_or(true);
  *out_contract = kContract;
  if (!want) {
    console_watchers_.erase(target_id);
    *out_enabled = false;
    return Response::Success();
  }
  if (console_watchers_.contains(target_id)) {
    *out_enabled = true;
    return Response::Success();
  }
  scoped_refptr<content::DevToolsAgentHost> host =
      content::DevToolsAgentHost::GetForId(target_id);
  content::WebContents* contents =
      host && host->GetType() == content::DevToolsAgentHost::kTypePage
          ? host->GetWebContents()
          : nullptr;
  if (!contents || contents->IsBeingDestroyed() || contents->IsCrashed() ||
      !contents->GetPrimaryMainFrame() ||
      (aux::ghost::IsGhost(contents) &&
       !aux::ghost::IsGhostSplitPane(contents))) {
    return Error("surface-unknown");
  }
  console_watchers_.emplace(
      target_id, std::make_unique<ConsoleWatcher>(this, target_id, contents));
  *out_enabled = true;
  return Response::Success();
}

Response Handler::GetConsoleMessages(
    const String& target_id,
    std::optional<int> since,
    std::optional<bool> clear,
    String* out_contract,
    std::unique_ptr<protocol::Array<AuxActor::ConsoleMessage>>* out_messages) {
  if (target_id.empty()) {
    return Error("invalid-params", "targetId");
  }
  *out_contract = kContract;
  auto it = console_watchers_.find(target_id);
  if (it == console_watchers_.end()) {
    *out_messages =
        std::make_unique<protocol::Array<AuxActor::ConsoleMessage>>();
    return Response::Success();
  }
  *out_messages = it->second->Read(since, clear.value_or(false));
  return Response::Success();
}

void Handler::OnConsoleWatcherGone(const std::string& target_id) {
  auto it = console_watchers_.find(target_id);
  if (it == console_watchers_.end()) {
    return;
  }
  std::unique_ptr<ConsoleWatcher> owned = std::move(it->second);
  console_watchers_.erase(it);
  base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE,
                                                             std::move(owned));
}

void Handler::OnInterference(content::WebContents& contents,
                             Interference interference) {
  if (Surface* surface = FindByContents(contents)) {
    frontend_->Interference(surface->id(),
                            std::string(InterferenceName(interference)),
                            /*blocked=*/true);
  }
}

bool Handler::OnDialogOpened(content::WebContents& contents,
                             const std::string& dialog_id,
                             std::string_view kind,
                             const std::u16string& message,
                             const std::u16string& default_prompt,
                             const url::Origin& origin) {
  Surface* surface = FindByContents(contents);
  if (!surface) {
    return false;
  }
  // Page text, bounded: the daemon reads it as data.
  const std::string full = base::UTF16ToUTF8(message);
  std::string text(base::TruncateUTF8ToByteSize(full, kDialogMessageMax));
  std::optional<String> prompt;
  if (kind == "prompt") {
    const std::string value = base::UTF16ToUTF8(default_prompt);
    prompt = std::string(base::TruncateUTF8ToByteSize(value, kDialogMessageMax));
  }
  frontend_->DialogOpened(surface->id(), dialog_id, std::string(kind), text,
                          OriginString(origin), std::move(prompt));
  return true;
}

void Handler::OnFileChooserOpened(content::WebContents& contents,
                                  const std::string& dialog_id,
                                  std::string_view mode,
                                  const std::vector<std::string>& accept) {
  if (Surface* surface = FindByContents(contents)) {
    auto types = std::make_unique<protocol::Array<String>>();
    for (const std::string& type : accept) {
      types->push_back(type);
    }
    frontend_->FileChooserOpened(surface->id(), dialog_id, std::string(mode),
                                 std::move(types));
  }
}

void Handler::OnAuthRequired(content::WebContents& contents,
                             const std::string& dialog_id,
                             const GURL& url,
                             const std::string& realm,
                             const std::string& scheme,
                             bool is_proxy) {
  if (Surface* surface = FindByContents(contents)) {
    frontend_->AuthRequired(surface->id(), dialog_id, url.spec(),
                            OriginString(url::Origin::Create(url)), realm,
                            scheme, is_proxy);
  }
}

void Handler::OnNavigationBlocked(content::WebContents& contents,
                                  const GURL& url) {
  if (Surface* surface = FindByContents(contents)) {
    frontend_->NavigationBlocked(surface->id(), url.spec(),
                                 OriginString(url::Origin::Create(url)));
  }
}

bool Handler::OnPopupCreated(content::WebContents& opener,
                             content::WebContents& popup) {
  Surface* surface = FindByContents(opener);
  AgentSurface* marker = AgentSurface::From(&opener);
  if (closing_ || !surface || !marker || surface->stopping()) {
    return false;
  }
  // Marked before it loads anything, so its first navigation is held to the
  // opener's scope and its dialogs follow the opener's mode.
  AgentSurface::Attach(&popup, weak_factory_.GetWeakPtr(), marker->scope());
  AgentSurface* made = AgentSurface::From(&popup);
  made->set_holds_dialogs(marker->holds_dialogs());
  made->set_pending_popup(true);
  return true;
}

content::WebContents* Handler::OnPopupShown(
    content::WebContents& opener,
    std::unique_ptr<content::WebContents>& popup,
    const GURL& target_url) {
  Surface* surface = FindByContents(opener);
  AgentSurface* marker = popup ? AgentSurface::From(popup.get()) : nullptr;
  if (closing_ || !surface || !marker || surface->stopping()) {
    return nullptr;
  }
  marker->set_pending_popup(false);
  content::WebContents* contents = nullptr;
  std::unique_ptr<HeadlessSurfaceDelegate> delegate;
  if (surface->headless()) {
    // A headless opener's popup is a headless page too: still no window.
    delegate = std::make_unique<HeadlessSurfaceDelegate>(base::BindRepeating(
        &Handler::OnHeadlessPageClosed, weak_factory_.GetWeakPtr()));
    contents = AdoptHeadlessPage(
        Profile::FromBrowserContext(opener.GetBrowserContext()), popup,
        delegate.get());
  } else if (tabs::TabInterface* tab =
                 tabs::TabInterface::MaybeGetFromContents(&opener)) {
    if (BrowserWindowInterface* window = tab->GetBrowserWindowInterface()) {
      contents = InsertAgentTab(window, std::move(popup));
    }
  }
  if (!contents) {
    return nullptr;
  }
#if BUILDFLAG(ENABLE_PRINT_PREVIEW)
  if (auto* manager = printing::PrintViewManager::FromWebContents(contents)) {
    manager->AttachAuxPopup(base::BindRepeating(
        [](base::WeakPtr<content::WebContents> page) {
          return AgentSurface::From(page.get()) != nullptr;
        },
        contents->GetWeakPtr()));
  }
#endif
  auto owned = std::make_unique<Surface>(
      this, contents, surface->chat(), surface->space_id(), ++next_serial_,
      surface->confirmations().mode());
  if (delegate) {
    owned->set_headless(std::move(delegate));
  }
  Surface* made = owned.get();
  const std::string opener_id = surface->id();
  surfaces_.emplace(made->id(), std::move(owned));
  // Announced at once, so its navigated events name a surface the daemon knows.
  frontend_->PopupOpened(opener_id, made->ToProtocol(), target_url.spec());
  made->EnsureTask(base::BindOnce(&Handler::FinishPopup,
                                  weak_factory_.GetWeakPtr(), made->id()));
  return contents;
}

void Handler::FinishPopup(std::string id, bool ok) {
  auto it = surfaces_.find(id);
  if (it != surfaces_.end() && !ok) {
    Close(it->second.get(), /*notify=*/true);
  }
}

void Handler::OnCloseRequested(content::WebContents& contents) {
  if (Surface* surface = FindByContents(contents)) {
    surface->set_closed_by_page();
  }
}

Handler::Surface* Handler::Find(const std::string& chat,
                                const std::string& surface_id) {
  auto it = surfaces_.find(surface_id);
  return it != surfaces_.end() && it->second->chat() == chat &&
                 it->second->contents()
             ? it->second.get()
             : nullptr;
}

Handler::Surface* Handler::FindByContents(content::WebContents& contents) {
  for (auto& [id, surface] : surfaces_) {
    if (surface->contents() == &contents) {
      return surface.get();
    }
  }
  return nullptr;
}

void Handler::OnSurfaceGone(Surface* surface, std::string_view reason) {
  const std::string id = surface->id();
  auto it = surfaces_.find(id);
  if (it == surfaces_.end()) {
    return;
  }
  std::unique_ptr<Surface> owned = std::move(it->second);
  surfaces_.erase(it);
  owned->Detach();
  frontend_->SurfaceClosed(id, std::string(reason));
  if (std::unique_ptr<Batch> batch = owned->TakeBatch()) {
    batch->Abort();
  }
  // Called from the surface's own observer method.
  base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE,
                                                             std::move(owned));
}

}  // namespace aux::actor
