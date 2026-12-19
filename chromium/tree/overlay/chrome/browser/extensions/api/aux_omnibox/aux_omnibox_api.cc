// Copyright 2026 Aux Authors
// SPDX-License-Identifier: Apache-2.0

#include "chrome/browser/extensions/api/aux_omnibox/aux_omnibox_api.h"

#include <map>
#include <memory>
#include <optional>
#include <string_view>
#include <utility>

#include "base/base64.h"
#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/memory/ref_counted.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/bind_post_task.h"
#include "base/unguessable_token.h"
#include "base/uuid.h"
#include "chrome/browser/extensions/api/aux_omnibox/owned_contextual_session.h"
#include "chrome/browser/extensions/api/aux_omnibox/provided_searchbox_page.h"
#include "chrome/browser/extensions/extension_tab_util.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/search_engines/template_url_service_factory.h"
#include "chrome/browser/tab_list/tab_list_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "components/omnibox/common/input_state.h"
#include "components/search_engines/template_url.h"
#include "components/search_engines/template_url_service.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"
#include "extensions/browser/event_router.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "third_party/omnibox_proto/model_mode.pb.h"
#include "third_party/omnibox_proto/tool_mode.pb.h"
#include "ui/base/window_open_disposition.h"

namespace extensions {
namespace {

namespace search = searchbox::mojom;

constexpr std::string_view kApi = "auxOmnibox.";
constexpr char kUnknownSession[] =
    "auxOmnibox session not found or not owned by this extension";
constexpr size_t kSessionLimit = 16;
constexpr size_t kMaxInputLength = 8192;
constexpr size_t kMaxModeLength = 128;
constexpr size_t kMaxFileBytes = 32 * 1024 * 1024;
constexpr size_t kMaxEncodedBytes = 45 * 1024 * 1024;
constexpr int kMaxLine = 255;

// Absent means the current tab.
WindowOpenDisposition Disposition(const base::DictValue& request) {
  const auto* name = request.FindString("disposition");
  if (!name || *name == "currentTab") {
    return WindowOpenDisposition::kCurrentTab;
  }
  constexpr std::pair<std::string_view, WindowOpenDisposition> kDispositions[] =
      {
          {"newForegroundTab", WindowOpenDisposition::kNewForegroundTab},
          {"newBackgroundTab", WindowOpenDisposition::kNewBackgroundTab},
          {"newWindow", WindowOpenDisposition::kNewWindow},
          {"switchToTab", WindowOpenDisposition::kSwitchToTab},
          {"saveToDisk", WindowOpenDisposition::kSaveToDisk},
      };
  for (const auto& [key, disposition] : kDispositions) {
    if (key == *name) {
      return disposition;
    }
  }
  return WindowOpenDisposition::kUnknown;
}

// Only the states the extension API names.
std::optional<search::SelectionLineState> SelectionState(
    std::string_view name) {
  using State = search::SelectionLineState;
  constexpr std::pair<std::string_view, State> kStates[] = {
      {"normal", State::kNormal},
      {"keywordMode", State::kKeywordMode},
      {"focusedButtonAction", State::kFocusedButtonAction},
      {"focusedButtonRemoveSuggestion", State::kFocusedButtonRemoveSuggestion},
      {"focusedButtonAim", State::kFocusedButtonAim},
      {"ctrlEnter", State::kCtrlEnter},
  };
  for (const auto& [key, state] : kStates) {
    if (key == name) {
      return state;
    }
  }
  return std::nullopt;
}

search::ActionModifiersPtr Modifiers(const base::DictValue& request) {
  const auto* modifiers = request.FindDict("modifiers");
  auto bit = [&](std::string_view key) {
    return (modifiers ? *modifiers : request).FindBool(key).value_or(false);
  };
  return search::ActionModifiers::New(bit("altKey"), bit("ctrlKey"),
                                      bit("metaKey"), bit("shiftKey"));
}

// Ghost tabs are never offered for preview or context.
std::optional<int32_t> NativeTabHandle(Profile* profile, int extension_tab_id) {
  for (auto* window : GetAllBrowserWindowInterfaces()) {
    if (window->GetProfile() != profile) {
      continue;
    }
    auto* list = TabListInterface::From(window);
    if (!list) {
      continue;
    }
    for (auto* tab : list->GetAllTabs()) {
      auto* contents = tab->GetContents();
      if (contents && contents->GetBrowserContext() == profile &&
          !aux::ghost::IsGhost(contents) &&
          ExtensionTabUtil::GetTabId(contents) == extension_tab_id) {
        return tab->GetHandle().raw_value();
      }
    }
  }
  return std::nullopt;
}

class SearchSession {
 public:
  SearchSession(content::WebContents* owner, std::string extension)
      : id_(base::Uuid::GenerateRandomV4().AsLowercaseString()),
        owner_(owner->GetWeakPtr()),
        extension_(std::move(extension)),
        frame_(owner->GetPrimaryMainFrame()->GetGlobalId()),
        page_(Profile::FromBrowserContext(owner->GetBrowserContext()),
              base::BindRepeating(&SearchSession::Dispatch,
                                  base::Unretained(this))) {
    native_ = OwnedContextualSession::Create(
        owner, commands_.BindNewPipeAndPassReceiver(), page_.Bind(),
        base::BindOnce(&SearchSession::Invalidate, base::Unretained(this)),
        base::BindRepeating(&SearchSession::UpdateKeyword,
                            base::Unretained(this)));
  }

  ~SearchSession() {
    // Nothing may reach the extension while the page is torn down.
    destroying_ = true;
    page_.Close();
    native_.reset();
    commands_.reset();
  }

  const std::string& id() const { return id_; }
  bool started() const { return !!native_; }

  bool IsOwner(content::WebContents* owner, std::string_view extension) const {
    return owner_ && owner_.get() == owner && extension_ == extension &&
           owner->GetPrimaryMainFrame() &&
           owner->GetPrimaryMainFrame()->GetGlobalId() == frame_ && native_ &&
           native_->IsCurrentDocument();
  }

  OwnedContextualSession& native() { return *native_; }
  // Calls the native handler directly, in order with the other native calls.
  search::PageHandler& commands() { return *native_->commands(); }
  uint32_t sequence() const { return page_.sequence_id(); }

  // The selection a request names, checked against the current result.
  search::OmniboxPopupSelectionPtr Selection(
      const base::DictValue& request) const {
    const auto* nested = request.FindDict("selection");
    const auto& source = nested ? *nested : request;
    const auto line = source.FindInt("line");
    const auto index = source.FindInt("index");
    if ((line && index && *line != *index) || (source.Find("line") && !line) ||
        (source.Find("index") && !index)) {
      return nullptr;
    }
    const int row = line.value_or(index.value_or(-1));
    const auto* matches = page_.result().FindList("matches");
    if (!matches || row < 0 || row > kMaxLine ||
        static_cast<size_t>(row) >= matches->size()) {
      return nullptr;
    }
    const auto& match = (*matches)[row].GetDict();
    if (request.Find("url") && !request.FindString("url")) {
      return nullptr;
    }
    if (const auto* url = request.FindString("url");
        url && GURL(*url) != GURL(*match.FindString("destinationUrl"))) {
      return nullptr;
    }
    const auto* state_name = source.FindString("state");
    const auto action = source.FindInt("actionIndex");
    if ((source.Find("state") && !state_name) ||
        (source.Find("actionIndex") && !action)) {
      return nullptr;
    }
    const auto state = state_name ? SelectionState(*state_name)
                                  : search::SelectionLineState::kNormal;
    const int action_index = action.value_or(0);
    if (!state || action_index < 0 || action_index > kMaxLine) {
      return nullptr;
    }
    if (*state == search::SelectionLineState::kFocusedButtonAction) {
      const auto* actions = match.FindList("actions");
      if (!actions || static_cast<size_t>(action_index) >= actions->size()) {
        return nullptr;
      }
    }
    return search::OmniboxPopupSelection::New(row, *state, action_index);
  }

  GURL Url(uint8_t line) const {
    const auto* matches = page_.result().FindList("matches");
    return matches && line < matches->size()
               ? GURL(*(*matches)[line].GetDict().FindString("destinationUrl"))
               : GURL();
  }

 private:
  // Events go only to the owning document's process and profile.
  void Dispatch(std::string event, base::DictValue payload, bool has_payload) {
    if (!owner_ || !owner_->GetPrimaryMainFrame() ||
        owner_->GetPrimaryMainFrame()->GetGlobalId() != frame_) {
      return;
    }
    auto* profile = Profile::FromBrowserContext(owner_->GetBrowserContext());
    base::ListValue arguments;
    arguments.Append(id_);
    if (has_payload) {
      arguments.Append(std::move(payload));
    }
    auto dispatched = std::make_unique<Event>(
        events::AUXOMNIBOX_EVENT, std::string(kApi) + event,
        base::MakeRefCounted<EventArgs>(std::move(arguments)), profile);
    dispatched->restrict_to_dispatch_target = Event::DispatchTarget{
        owner_->GetPrimaryMainFrame()->GetProcess()->GetID()};
    dispatched->will_dispatch_callback = base::BindRepeating(
        [](content::BrowserContext* expected, content::BrowserContext* actual,
           mojom::ContextType, const Extension*, const base::DictValue*,
           std::optional<base::ListValue>&, mojom::EventFilteringInfoPtr&,
           bool*) { return expected == actual; },
        base::Unretained(owner_->GetBrowserContext()));
    EventRouter::Get(profile)->DispatchEventToExtension(extension_,
                                                        std::move(dispatched));
  }

  void UpdateKeyword(bool selected,
                     const std::u16string& keyword,
                     const std::u16string& placeholder) {
    if (destroying_ || !native_ || !native_->IsCurrentDocument()) {
      return;
    }
    Dispatch("onKeywordSelectedChanged",
             base::DictValue()
                 .Set("isKeywordSelected", selected)
                 .Set("keyword", base::UTF16ToUTF8(keyword))
                 .Set("keywordPlaceholder", base::UTF16ToUTF8(placeholder)),
             true);
  }

  // The session stays listed, unowned, until its page goes.
  void Invalidate() {
    if (!destroying_) {
      Dispatch("onSessionInvalidated",
               base::DictValue().Set("reason", "tabDestroyed"), true);
    }
    page_.Close();
    commands_.reset();
  }

  const std::string id_;
  base::WeakPtr<content::WebContents> owner_;
  const std::string extension_;
  const content::GlobalRenderFrameHostId frame_;
  search::ProvidedSearchboxPage page_;
  mojo::Remote<search::PageHandler> commands_;
  std::unique_ptr<OwnedContextualSession> native_;
  bool destroying_ = false;
};

// A page's sessions, which end when it commits another document.
class PageSessions : public content::WebContentsUserData<PageSessions>,
                     public content::WebContentsObserver {
 public:
  ~PageSessions() override = default;

  std::map<std::string, std::unique_ptr<SearchSession>, std::less<>> sessions;

  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    if (navigation->HasCommitted() && navigation->IsInPrimaryMainFrame() &&
        !navigation->IsSameDocument()) {
      sessions.clear();
    }
  }

 private:
  friend class content::WebContentsUserData<PageSessions>;
  explicit PageSessions(content::WebContents* owner)
      : content::WebContentsUserData<PageSessions>(*owner),
        content::WebContentsObserver(owner) {}
  WEB_CONTENTS_USER_DATA_KEY_DECL();
};

WEB_CONTENTS_USER_DATA_KEY_IMPL(PageSessions);

bool StillOwned(base::WeakPtr<content::WebContents> owner,
                std::string_view id,
                std::string_view extension) {
  if (!owner) {
    return false;
  }
  auto* pages = PageSessions::FromWebContents(owner.get());
  if (!pages) {
    return false;
  }
  auto found = pages->sessions.find(id);
  return found != pages->sessions.end() &&
         found->second->IsOwner(owner.get(), extension);
}

base::DictValue SearchEngines(Profile* profile) {
  auto* service = TemplateURLServiceFactory::GetForProfile(profile);
  service->Load();
  const auto* default_engine = service->GetDefaultSearchProvider();
  base::ListValue engines;
  for (const auto& engine : service->GetTemplateURLs()) {
    if (!engine->SupportsReplacement(service->search_terms_data())) {
      continue;
    }
    engines.Append(base::DictValue()
                       .Set("id", base::NumberToString(engine->id().value()))
                       .Set("name", base::UTF16ToUTF8(engine->short_name()))
                       .Set("keyword", base::UTF16ToUTF8(engine->keyword()))
                       .Set("isDefault", engine == default_engine));
  }
  base::DictValue result;
  result.Set("engines", std::move(engines));
  if (default_engine) {
    result.Set("defaultEngineId",
               base::NumberToString(default_engine->id().value()));
  }
  return result;
}

}  // namespace

ExtensionFunction::ResponseAction AuxOmniboxFunction::RunAux() {
  const auto& arguments = args();
  const std::string_view method = std::string_view(name()).substr(kApi.size());
  auto failure = [&](std::string_view message) {
    return RespondNow(Error(std::string(message)));
  };
  auto success = [&] { return RespondNow(NoArguments()); };
  auto arg = [&](size_t number) -> const base::Value* {
    return number < arguments.size() ? &arguments[number] : nullptr;
  };
  // An omitted optional argument arrives as none.
  auto absent = [&](size_t number) {
    return !arg(number) || arg(number)->is_none();
  };
  auto dict = [&](size_t number) -> const base::DictValue* {
    const auto* value = arg(number);
    return value ? value->GetIfDict() : nullptr;
  };
  auto string = [&](size_t number) -> const std::string* {
    const auto* value = arg(number);
    return value ? value->GetIfString() : nullptr;
  };
  // Exactly one argument after the session id.
  auto only_bool = [&]() -> std::optional<bool> {
    return arguments.size() == 2 ? arguments[1].GetIfBool() : std::nullopt;
  };
  auto only_string = [&](size_t limit) -> const std::string* {
    const auto* value = arguments.size() == 2 ? string(1) : nullptr;
    return value && value->size() <= limit ? value : nullptr;
  };

  if (method == "getSearchEngines") {
    return arguments.empty()
               ? RespondNow(WithArguments(SearchEngines(profile())))
               : failure("No arguments expected");
  }

  auto* owner = GetSenderWebContents();
  if (!owner || owner->GetBrowserContext() != profile() ||
      !owner->GetPrimaryMainFrame()) {
    return failure("An active extension page is required");
  }
  PageSessions::CreateForWebContents(owner);
  auto& sessions = PageSessions::FromWebContents(owner)->sessions;

  if (method == "createSession") {
    const auto* options = dict(0);
    if (arguments.size() > 1 || (!absent(0) && !options)) {
      return failure("Invalid session options");
    }
    if (sessions.size() >= kSessionLimit) {
      return failure("Too many active search sessions");
    }
    auto session = std::make_unique<SearchSession>(owner, extension_id());
    if (!session->started()) {
      return failure("Native search handler is unavailable");
    }
    const auto* initial =
        options ? options->FindString("initialText") : nullptr;
    if (initial && initial->size() > kMaxInputLength) {
      return failure("Input is too long");
    }
    std::string id = session->id();
    sessions.emplace(id, std::move(session));
    return RespondNow(WithArguments(base::DictValue().Set("sessionId", id)));
  }

  const auto* id = string(0);
  if (!id) {
    return failure("Session identity is required");
  }
  auto entry = sessions.find(*id);
  if (entry == sessions.end() || !entry->second->IsOwner(owner, extension_id())) {
    return failure(kUnknownSession);
  }
  if (method == "destroySession") {
    sessions.erase(entry);
    return success();
  }

  auto& session = *entry->second;
  auto& native = session.native();
  auto& commands = session.commands();
  const auto* request = dict(1);

  // Replies arrive on a later task, and only while the session is still owned.
  using Reply = base::OnceCallback<void(std::optional<base::DictValue>,
                                        std::optional<std::string>)>;
  auto reply = [&]() -> Reply {
    return mojo::WrapCallbackWithDefaultInvokeIfNotRun(
        base::BindPostTaskToCurrentDefault(base::BindOnce(
            [](scoped_refptr<AuxOmniboxFunction> function,
               base::WeakPtr<content::WebContents> owner, std::string id,
               std::string extension, std::optional<base::DictValue> value,
               std::optional<std::string> error) {
              if (!StillOwned(owner, id, extension)) {
                function->Respond(function->Error(kUnknownSession));
              } else if (error) {
                function->Respond(function->Error(*error));
              } else if (value) {
                function->Respond(function->WithArguments(std::move(*value)));
              } else {
                function->Respond(function->NoArguments());
              }
            },
            base::WrapRefCounted(this), owner->GetWeakPtr(), session.id(),
            extension_id())),
        std::nullopt,
        std::optional<std::string>("Native operation was cancelled"));
  };

  if (method == "getInputState") {
    commands.GetInputState(base::BindOnce(
        [](Reply reply, const std::optional<omnibox::InputState>& state) {
          base::DictValue output;
          output.Set("available", state.has_value());
          if (state) {
            output.Set("state", search::ProvidedInputState(*state));
          }
          std::move(reply).Run(std::move(output), std::nullopt);
        },
        reply()));
    return RespondLater();
  }

  if (method == "onFocusChanged") {
    const auto focused = only_bool();
    if (!focused) {
      return failure("Focus state required");
    }
    commands.OnFocusChanged(*focused);
    return success();
  }

  if (method == "queryAutocomplete") {
    const auto* input = string(1);
    if (arguments.size() < 2 || arguments.size() > 3 || !input ||
        input->size() > kMaxInputLength || (!absent(2) && !dict(2))) {
      return failure("Invalid autocomplete query");
    }
    const auto* options = dict(2);
    const auto text = base::UTF8ToUTF16(*input);
    const std::string* keyword =
        options ? options->FindString("keyword") : nullptr;
    const int cursor =
        options ? options->FindInt("cursorPosition").value_or(text.size())
                : text.size();
    const bool ok =
        cursor >= 0 &&
        native.Query(text,
                     options && options->FindBool("preventInlineAutocomplete")
                                    .value_or(false),
                     cursor, keyword ? *keyword : "",
                     options && options->FindBool("zeroPrefix").value_or(false));
    return ok ? success() : failure("Invalid native autocomplete input");
  }

  if (method == "stopAutocomplete") {
    const auto clear = only_bool();
    if (!clear) {
      return failure("Clear-result flag required");
    }
    native.StopAutocomplete(*clear);
    return success();
  }

  if (method == "openAutocompleteMatch" || method == "setPopupSelection" ||
      method == "openPopupSelection" || method == "executeAction" ||
      method == "deleteAutocompleteMatch" || method == "onNavigationLikely" ||
      method == "activateKeyword") {
    auto selection = request ? session.Selection(*request) : nullptr;
    if (!selection) {
      return failure("Invalid arguments");
    }
    uint32_t sequence = session.sequence();
    if (const auto* supplied = request->Find("resultSequenceId")) {
      if (supplied->is_int() && supplied->GetInt() >= 0) {
        sequence = supplied->GetInt();
      } else if (!supplied->is_string() ||
                 !base::StringToUint(supplied->GetString(), &sequence)) {
        return failure("Invalid arguments");
      }
    }
    // Opening a match and running an action check their own result.
    if (sequence != session.sequence() && method != "openAutocompleteMatch" &&
        method != "executeAction") {
      return failure("Selection is stale or unavailable");
    }
    const GURL url = session.Url(selection->line);
    const auto modifiers = Modifiers(*request);
    const int mouse = request->FindInt("mouseButton").value_or(0);
    if (mouse < 0 || mouse > 2) {
      return failure("Invalid mouse button");
    }
    if (method == "setPopupSelection") {
      commands.SetPopupSelection(std::move(selection));
    } else if (method == "openPopupSelection") {
      const auto disposition = Disposition(*request);
      if (disposition == WindowOpenDisposition::kUnknown) {
        return failure("Unknown navigation disposition");
      }
      // Select the row first, as the native popup does before opening it.
      commands.SetPopupSelection(selection.Clone());
      commands.OpenPopupSelectionWithDisposition(sequence, std::move(selection),
                                                 disposition);
    } else if (method == "openAutocompleteMatch") {
      if (!native.OpenMatch(
              sequence, selection->line, url,
              request->FindBool("areMatchesShowing").value_or(true), mouse,
              modifiers.Clone(),
              request->FindBool("viaKeyboard").value_or(false))) {
        return failure("Selection is stale or unavailable");
      }
    } else if (method == "executeAction") {
      if (!native.ExecuteAction(sequence, selection->line,
                                selection->action_index, url, mouse,
                                *modifiers)) {
        return failure("Native action is stale or unavailable");
      }
    } else if (method == "deleteAutocompleteMatch") {
      commands.DeleteAutocompleteMatch(selection->line, url);
    } else if (method == "onNavigationLikely") {
      commands.OnNavigationLikely(
          selection->line, url,
          omnibox::mojom::NavigationPredictor::kMouseDown);
    } else {
      commands.ActivateKeyword(
          selection->line, url, base::TimeTicks::Now(),
          request->FindBool("isMouseEvent").value_or(true)
              ? search::KeywordActivationMethod::kClick
              : search::KeywordActivationMethod::kTap);
    }
    return success();
  }

  if (method == "getRecentTabs") {
    commands.GetRecentTabs(base::BindOnce(
        [](Reply reply, base::WeakPtr<content::WebContents> owner,
           std::vector<search::TabInfoPtr> tabs) {
          base::ListValue output;
          for (const auto& tab : tabs) {
            if (owner) {
              output.Append(search::ProvidedTab(
                  Profile::FromBrowserContext(owner->GetBrowserContext()),
                  *tab));
            }
          }
          std::move(reply).Run(base::DictValue().Set("tabs", std::move(output)),
                               std::nullopt);
        },
        reply(), owner->GetWeakPtr()));
    return RespondLater();
  }

  if (method == "getTabPreview") {
    if (arguments.size() != 2 || !arguments[1].is_int()) {
      return failure("Native tab identity required");
    }
    const auto tab = NativeTabHandle(profile(), arguments[1].GetInt());
    if (!tab) {
      return failure("Invalid tabId");
    }
    if (!native.CanUseTabContext(*tab)) {
      return failure("Native tab context capture is unavailable for this tab");
    }
    commands.GetTabPreview(
        *tab, base::BindOnce(
                  [](Reply reply, const std::optional<std::string>& preview) {
                    base::DictValue output;
                    output.Set("hasPreview", preview.has_value());
                    if (preview) {
                      output.Set("previewDataUrl", *preview);
                    }
                    std::move(reply).Run(std::move(output), std::nullopt);
                  },
                  reply()));
    return RespondLater();
  }

  if (method == "addFileContext" || method == "addTabContext") {
    auto attached = base::BindOnce(
        [](Reply reply, OwnedContextualSession::ContextResult result) {
          base::DictValue output;
          output.Set("ok", result.has_value());
          if (result.has_value()) {
            output.Set("contextToken", result->ToString());
          } else {
            output.Set("errorType", search::ProvidedUploadError(result.error()));
          }
          std::move(reply).Run(std::move(output), std::nullopt);
        },
        reply());
    if (method == "addTabContext") {
      if (arguments.size() < 2 || arguments.size() > 3 ||
          !arguments[1].is_int() || (!absent(2) && !arguments[2].is_bool())) {
        return failure("Native tab identity required");
      }
      const auto tab = NativeTabHandle(profile(), arguments[1].GetInt());
      if (!tab) {
        return failure("Invalid tabId");
      }
      native.AddTabContext(*tab, !absent(2) && arguments[2].GetBool(),
                           std::move(attached));
    } else {
      if (!request) {
        return failure("File context required");
      }
      const auto* filename = request->FindString("fileName");
      const auto* mime = request->FindString("mimeType");
      const auto* encoded = request->FindString("bytesBase64");
      std::string decoded;
      if (!filename || !mime || !encoded ||
          encoded->size() > kMaxEncodedBytes ||
          !base::Base64Decode(*encoded, &decoded) ||
          decoded.size() > kMaxFileBytes) {
        return failure("Invalid or oversized file context");
      }
      auto info = search::SelectedFileInfo::New();
      info->file_name = *filename;
      info->mime_type = *mime;
      info->is_deletable = request->FindBool("isDeletable").value_or(true);
      // An oversized preview is dropped, not refused.
      if (const auto* image = request->FindString("imageDataUrl");
          image && image->size() <= kMaxEncodedBytes) {
        info->image_data_url = *image;
      }
      const auto timestamp = request->FindDouble("selectionTimeMs");
      info->selection_time =
          timestamp ? base::Time::FromMillisecondsSinceUnixEpoch(*timestamp)
                    : base::Time::Now();
      native.AddFileContext(std::move(info),
                            mojo_base::BigBuffer(base::as_byte_span(decoded)),
                            std::move(attached));
    }
    return RespondLater();
  }

  if (method == "deleteContext") {
    const auto* text = string(1);
    if (arguments.size() < 2 || arguments.size() > 3 || !text ||
        (!absent(2) && !arguments[2].is_bool())) {
      return failure("Context token required");
    }
    auto token = base::UnguessableToken::DeserializeFromString(*text);
    if (!token) {
      return failure("Invalid native context token");
    }
    native.DeleteContext(*token, !absent(2) && arguments[2].GetBool());
    return success();
  }

  if (method == "clearFiles") {
    const auto block = only_bool();
    if (!block) {
      return failure("Automatic-context flag required");
    }
    native.ClearFiles(*block);
    return success();
  }

  // Acknowledged only; the page deletes the context itself.
  if (method == "onThumbnailRemoved") {
    return success();
  }
  if (method == "notifySessionStarted") {
    native.NotifySessionStarted();
    return success();
  }
  if (method == "notifySessionAbandoned") {
    native.NotifySessionAbandoned();
    return success();
  }
  if (method == "openLensSearch") {
    auto error = native.OpenLensSearch();
    return error ? failure(*error) : success();
  }
  if (method == "activateMetricsFunnel") {
    const auto* funnel = only_string(kMaxModeLength);
    if (!funnel) {
      return failure("Metrics funnel required");
    }
    commands.ActivateMetricsFunnel(*funnel);
    return success();
  }
  if (method == "setActiveToolMode" || method == "setActiveModelMode") {
    const auto* mode = only_string(kMaxModeLength);
    if (!mode) {
      return failure("Native mode required");
    }
    // camelCase to the proto's UPPER_SNAKE name.
    std::string suffix;
    for (char character : *mode) {
      if (base::IsAsciiUpper(character)) {
        suffix.push_back('_');
      }
      suffix.push_back(base::ToUpperASCII(character));
    }
    if (method == "setActiveToolMode") {
      omnibox::ToolMode value;
      if (!omnibox::ToolMode_Parse("TOOL_MODE_" + suffix, &value) ||
          static_cast<int>(value) > 10) {
        return failure("Unknown native tool mode");
      }
      commands.SetActiveToolMode(value, false);
    } else {
      omnibox::ModelMode value;
      if (!omnibox::ModelMode_Parse("MODEL_MODE_" + suffix, &value) ||
          static_cast<int>(value) > 4) {
        return failure("Unknown native model mode");
      }
      commands.SetActiveModelMode(value, false);
    }
    return success();
  }

  if (method == "submitQuery") {
    const auto* query = request ? request->FindString("text") : nullptr;
    if (!query || query->empty() || query->size() > kMaxInputLength) {
      return failure("Query text required");
    }
    const int mouse = request->FindInt("mouseButton").value_or(0);
    if (mouse < 0 || mouse > 2) {
      return failure("Invalid mouse button");
    }
    const auto modifiers = Modifiers(*request);
    commands.SubmitQuery(*query, mouse, modifiers->alt_key, modifiers->ctrl_key,
                         modifiers->meta_key, modifiers->shift_key,
                         request->FindBool("isVoiceSearch").value_or(false));
    return success();
  }

  if (method == "getPlaceholderConfig") {
    commands.GetCyclingPlaceholderConfig(base::BindOnce(
        [](Reply reply, search::PlaceholderConfigPtr config) {
          base::ListValue texts;
          for (const auto& text : config->texts) {
            texts.Append(base::UTF16ToUTF8(text));
          }
          std::move(reply).Run(
              base::DictValue()
                  .Set("texts", std::move(texts))
                  .Set("changeTextAnimationIntervalMs",
                       config->change_text_animation_interval.InMillisecondsF())
                  .Set("fadeTextAnimationDurationMs",
                       config->fade_text_animation_duration.InMillisecondsF()),
              std::nullopt);
        },
        reply()));
    return RespondLater();
  }
  return failure("Unsupported Aux omnibox method");
}

}  // namespace extensions
