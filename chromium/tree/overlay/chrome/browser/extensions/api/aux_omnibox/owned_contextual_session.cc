// Copyright 2026 Aux Authors
// SPDX-License-Identifier: Apache-2.0

#include "chrome/browser/extensions/api/aux_omnibox/owned_contextual_session.h"

#include <algorithm>
#include <limits>
#include <tuple>
#include <utility>

#include "base/functional/bind.h"
#include "base/memory/ptr_util.h"
#include "base/numerics/safe_conversions.h"
#include "base/scoped_observation.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/bind_post_task.h"
#include "chrome/browser/autocomplete/chrome_autocomplete_provider_client.h"
#include "chrome/browser/contextual_search/contextual_search_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/contextual_search/tab_contextualization_controller.h"
#include "chrome/browser/ui/omnibox/omnibox_controller.h"
#include "chrome/browser/ui/omnibox/omnibox_edit_model.h"
#include "chrome/browser/ui/omnibox/omnibox_view.h"
#include "chrome/browser/ui/webui/cr_components/searchbox/contextual_searchbox_handler.h"
#include "chrome/browser/ui/webui/new_tab_page/composebox/variations/composebox_fieldtrial.h"
#include "components/contextual_search/contextual_search_metrics_recorder.h"
#include "components/contextual_search/contextual_search_service.h"
#include "components/contextual_search/contextual_search_session_handle.h"
#include "components/lens/lens_overlay_invocation_source.h"
#include "components/omnibox/browser/autocomplete_controller.h"
#include "components/omnibox/browser/autocomplete_match.h"
#include "components/omnibox/browser/contextual_search_provider.h"
#include "components/omnibox/common/omnibox_features.h"
#include "components/tabs/public/tab_interface.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "third_party/omnibox_proto/suggest_inventory.pb.h"
#include "ui/gfx/range/range.h"

namespace extensions {
namespace {

namespace search = searchbox::mojom;
using contextual_search::ContextualSearchSessionHandle;
using contextual_search::ContextUploadErrorType;

constexpr size_t kMaxInputLength = 8192;
constexpr size_t kMaxFileBytes = 32 * 1024 * 1024;

class ExtensionSearchClient final : public ContextualOmniboxClient {
 public:
  using ContextualOmniboxClient::ContextualOmniboxClient;

  // Lens entry points need the owning tab, not the active tab of some window.
  std::unique_ptr<AutocompleteProviderClient> CreateAutocompleteProviderClient()
      override {
    return std::make_unique<ChromeAutocompleteProviderClient>(
        profile_, base::BindRepeating(
                      [](base::WeakPtr<content::WebContents> owner) {
                        return owner.get();
                      },
                      web_contents()->GetWeakPtr()));
  }

  metrics::OmniboxEventProto::PageClassification GetPageClassification(
      bool) const override {
    return metrics::OmniboxEventProto::NTP_REALBOX;
  }
};

// The browser owns the edit state while the extension renders the text field.
// Text the model changes (inline completion, arrowing through matches) goes
// back to the page through `changed`.
class ExtensionSearchView final : public OmniboxView {
 public:
  using TextChangedCallback =
      base::RepeatingCallback<void(const std::u16string&)>;

  ExtensionSearchView(OmniboxController* controller,
                      content::WebContents* owner,
                      TextChangedCallback changed)
      : OmniboxView(controller),
        owner_(owner->GetWeakPtr()),
        changed_(std::move(changed)) {
    before_change_ = GetState();
  }

  // Takes the page's own text and caret without echoing them back.
  void SyncInput(const std::u16string& text, size_t cursor) {
    text_ = text;
    inline_.clear();
    selection_ = gfx::Range(std::min(cursor, text_.size()));
    before_change_ = GetState();
  }

  void Update() override {
    auto* model = controller()->edit_model();
    const auto text = model->user_input_in_progress()
                          ? model->user_text()
                          : controller()->client()->GetURLForDisplay();
    SetWindowTextAndCaretPos(text, text.size(), false, false);
  }
  std::u16string GetText() const override { return text_; }
  void SetWindowTextAndCaretPos(const std::u16string& text,
                                size_t caret,
                                bool update_popup,
                                bool notify) override {
    const bool changed = text_ != text;
    text_ = text;
    inline_.clear();
    SetCaretPos(caret);
    if (changed) {
      changed_.Run(text_);
    }
    if (notify) {
      TextChanged();
    }
    if (update_popup) {
      UpdatePopup();
    }
  }
  void SetCaretPos(size_t caret) override {
    selection_ = gfx::Range(std::min(caret, text_.size()));
  }
  void SetAdditionalText(const std::u16string&) override {}
  void EnterKeywordModeForDefaultSearchProvider() override {
    controller()->edit_model()->EnterKeywordModeForDefaultSearchProvider(
        metrics::OmniboxEventProto::KEYBOARD_SHORTCUT);
  }
  bool IsSelectAll() const override {
    return !text_.empty() && selection_.GetMin() == 0 &&
           selection_.GetMax() == text_.size();
  }
  gfx::Range GetSelectionBounds() const override { return selection_; }
  void SetSelectionBounds(gfx::Range selection) override {
    if (!selection.IsValid()) {
      return;
    }
    selection_ = gfx::Range(std::min<size_t>(selection.start(), text_.size()),
                            std::min<size_t>(selection.end(), text_.size()));
  }
  bool HasSelection() const override { return !selection_.is_empty(); }
  void SelectAll(bool reversed) override {
    const auto length = text_.size();
    selection_ = reversed ? gfx::Range(length, 0) : gfx::Range(0, length);
  }
  void UpdatePopup() override {
    // Inline completion only when the caret is at the end.
    controller()->edit_model()->UpdateInput(selection_.GetMax() !=
                                            text_.size());
  }
  void SetFocus(bool) override {
    if (owner_) {
      owner_->Focus();
    }
    if (!controller()->edit_model()->has_focus()) {
      controller()->edit_model()->OnSetFocus(false);
    }
  }
  bool AimButtonVisible() const override { return aim_visible_; }
  void SetAimVisible(bool visible) { aim_visible_ = visible; }
  // The page draws its own caret.
  void ApplyCaretVisibility() override {}
  void OnTemporaryTextMaybeChanged(const std::u16string& text,
                                   const AutocompleteMatch&,
                                   bool save_selection,
                                   bool notify) override {
    if (save_selection) {
      saved_selection_ = selection_;
    }
    SetWindowTextAndCaretPos(text, text.size(), false, notify);
  }
  void OnInlineAutocompleteTextMaybeChanged(
      const std::u16string& user_text,
      const std::u16string& completion) override {
    const auto text = user_text + completion;
    const bool changed = text_ != text;
    text_ = text;
    inline_ = completion;
    selection_ = gfx::Range(user_text.size(), text_.size());
    if (changed) {
      changed_.Run(text_);
    }
  }
  void OnInlineAutocompleteTextCleared() override {
    if (inline_.empty()) {
      return;
    }
    if (text_.ends_with(inline_)) {
      text_.resize(text_.size() - inline_.size());
      SetCaretPos(text_.size());
      changed_.Run(text_);
    }
    inline_.clear();
  }
  void OnRevertTemporaryText(const std::u16string& text,
                             const AutocompleteMatch&) override {
    SetWindowTextAndCaretPos(text, text.size(), false, false);
    SetSelectionBounds(saved_selection_);
  }
  void OnBeforePossibleChange() override { before_change_ = GetState(); }
  bool OnAfterPossibleChange(bool allow_keyword_ui_change) override {
    const StateChanges changes = GetStateChanges(before_change_, GetState());
    const bool changed = controller()->edit_model()->OnAfterPossibleChange(
        changes, allow_keyword_ui_change);
    if (changed && (changes.text_differs || changes.keyword_differs)) {
      TextChanged();
    } else if (changes.selection_differs) {
      EmphasizeURLComponents();
    }
    return changed;
  }

 protected:
  int GetOmniboxTextLength() const override {
    return base::checked_cast<int>(text_.size());
  }
  void EmphasizeURLComponents() override {
    UpdateTextStyle(text_, controller()->edit_model()->CurrentTextIsURL(),
                    controller()->client()->GetSchemeClassifier());
  }
  void SetEmphasis(bool, const gfx::Range&) override {}
  void UpdateSchemeStyle(const gfx::Range&) override {}

 private:
  base::WeakPtr<content::WebContents> owner_;
  TextChangedCallback changed_;
  std::u16string text_;
  std::u16string inline_;
  gfx::Range selection_{0};
  gfx::Range saved_selection_{0};
  State before_change_{};
  bool aim_visible_ = false;
};

// Null for states the extension API has no name for.
search::OmniboxPopupSelectionPtr EncodeSelection(
    OmniboxPopupSelection selection) {
  using Native = OmniboxPopupSelection::LineState;
  using Wire = search::SelectionLineState;
  std::optional<Wire> state;
  switch (selection.state) {
    case Native::kNormal:
      state = Wire::kNormal;
      break;
    case Native::kKeywordMode:
      state = Wire::kKeywordMode;
      break;
    case Native::kFocusedButtonAim:
      state = Wire::kFocusedButtonAim;
      break;
    case Native::kFocusedButtonAction:
      state = Wire::kFocusedButtonAction;
      break;
    case Native::kFocusedButtonRemoveSuggestion:
      state = Wire::kFocusedButtonRemoveSuggestion;
      break;
    case Native::kCtrlEnter:
      state = Wire::kCtrlEnter;
      break;
    default:
      return nullptr;
  }
  return search::OmniboxPopupSelection::New(selection.line, *state,
                                            selection.action_index);
}

OwnedContextualSession::ContextResult Aborted() {
  return base::unexpected(ContextUploadErrorType::kAborted);
}
}  // namespace

class OwnedContextualHandler final : public ContextualSearchboxHandler,
                                     public OmniboxEditModel::Observer {
 public:
  OwnedContextualHandler(
      mojo::PendingReceiver<search::PageHandler> incoming,
      mojo::PendingRemote<search::Page> outgoing,
      Profile* profile,
      content::WebContents* contents,
      GetSessionHandleCallback context,
      OwnedContextualSession::KeywordCallback keyword_changed,
      base::RepeatingClosure ended)
      : ContextualSearchboxHandler(
            std::move(incoming),
            std::move(outgoing),
            profile,
            contents,
            std::make_unique<ExtensionSearchClient>(profile, contents),
            std::move(context)),
        keyword_changed_(std::move(keyword_changed)) {
    // Keyword mode and inline completion need an edit model, so keep one even
    // when the model-less searchbox experiment is on.
    if (!owned_controller_) {
      autocomplete_controller_.reset();
      owned_controller_ = std::make_unique<OmniboxController>(std::move(client_));
      controller_ = owned_controller_.get();
    }
    static_cast<ContextualOmniboxClient*>(client())->SetSuggestInputsCallback(
        base::BindRepeating(&OwnedContextualHandler::GetSuggestInputs,
                            base::Unretained(this)));
    // The view binds itself to the controller.
    view_ = std::make_unique<ExtensionSearchView>(
        owned_controller_.get(), contents,
        base::BindRepeating(&OwnedContextualHandler::SendInputText,
                            base::Unretained(this)));
    autocomplete_controller_observation_.Observe(autocomplete_controller());
    edit_model_observation_.Observe(edit_model());
    page_handler_.set_disconnect_handler(base::BindOnce(ended));
    page_.set_disconnect_handler(base::BindOnce(ended));
  }

  ~OwnedContextualHandler() override {
    edit_model_observation_.Reset();
    autocomplete_controller_observation_.Reset();
    autocomplete_controller()->RemoveObserver(owned_controller_.get());
    owned_controller_->SetView(nullptr);
    view_.reset();
  }

  void OnFocusChanged(bool focused) override {
    SearchboxHandler::OnFocusChanged(focused);
    PublishKeyword();
  }
  void QueryAutocomplete(int32_t query_id,
                         std::optional<int32_t> tab_id,
                         const std::u16string& input,
                         bool prevent_inline,
                         uint32_t cursor,
                         omnibox::SuggestInventory inventory,
                         bool on_focus,
                         const std::string& keyword,
                         search::InputMethod method) override {
    view_->SyncInput(input, cursor);
    ContextualSearchboxHandler::QueryAutocomplete(
        query_id, tab_id, input, prevent_inline, cursor, inventory, on_focus,
        keyword, method);
    PublishKeyword();
  }
  void OnStart(AutocompleteController* controller,
               const AutocompleteInput& input) override {
    auto* provider = controller->autocomplete_provider_client();
    // Lens is offered only on an empty field, and not when Ask routes to the
    // co-browse panel or the compose box instead.
    const bool routed_elsewhere =
        provider && (((omnibox::kAskGCoBrowse.Get() ||
                       omnibox::kAskGCoBrowseWithVisualSelection.Get()) &&
                      !provider->ShouldOpenCoBrowsePanel()) ||
                     (omnibox::kAskGComposeBox.Get() &&
                      !provider->ShouldOpenComposeboxForAskG()));
    page()->UpdateLensSearchEligibility(
        provider &&
        ContextualSearchProvider::LensEntrypointEligible(input, provider) &&
        !routed_elsewhere && (input.IsZeroSuggest() || input.text().empty()));
  }

  void OnResultChanged(AutocompleteController* controller,
                       bool default_match_changed) override {
    SearchboxHandler::OnResultChanged(controller, default_match_changed);
    PublishKeyword();
  }
  // Removing the thumbnail is acknowledged only; context is deleted apart.
  void OnThumbnailRemoved() override {}
  void OpenLensSearch() override { DispatchLens(); }
  void SetAimButtonVisible(bool visible) override {
    view_->SetAimVisible(visible);
    page()->SetAimButtonVisible(visible);
  }

  void ActivateKeyword(uint8_t line,
                       const GURL& url,
                       base::TimeTicks,
                       search::KeywordActivationMethod method) override {
    if (!GetMatchWithUrl(line, url)) {
      return;
    }
    auto* model = edit_model();
    model->SetPopupSelection(OmniboxPopupSelection(
        line, OmniboxPopupSelection::LineState::kKeywordMode));
    if (model->is_keyword_hint()) {
      using Event = metrics::OmniboxEventProto;
      auto entry = Event::TAB;
      if (method == search::KeywordActivationMethod::kClick) {
        entry = Event::CLICK_HINT_VIEW;
      } else if (method == search::KeywordActivationMethod::kTap) {
        entry = Event::TAP_HINT_VIEW;
      }
      model->AcceptKeyword(entry);
    }
    PublishKeyword();
  }
  void OnSelectionChanged(OmniboxPopupSelection previous,
                          OmniboxPopupSelection current) override {
    auto old_selection = EncodeSelection(previous);
    auto selection = EncodeSelection(current);
    if (old_selection && selection) {
      page()->UpdateSelection(std::move(old_selection), std::move(selection));
    }
  }
  void OnMatchIconUpdated(size_t) override {
    SearchboxHandler::OnResultChanged(autocomplete_controller(), false);
  }
  void OnContentsChanged() override { PublishKeyword(); }
  void OnCharTyped(base::TimeTicks timestamp) override {
    if (metrics_tracker_.time_user_first_modified_omnibox().is_null()) {
      metrics_tracker_.set_time_user_first_modified_omnibox(timestamp);
    }
  }

  bool HasMatch(uint32_t sequence, uint8_t line, const GURL& url) const {
    return GetMatchWithUrl(sequence, line, url) != nullptr;
  }
  // The action must be the same in the page's result and the current one.
  bool HasAction(uint32_t sequence,
                 uint8_t line,
                 uint8_t action,
                 const GURL& url) const {
    const auto* match = GetMatchWithUrl(sequence, line, url);
    const auto* current = GetMatchWithUrl(line, url);
    return match && current && action < match->actions.size() &&
           action < current->actions.size() &&
           match->actions[action] == current->actions[action];
  }
  std::optional<std::string> DispatchLens() {
    auto* provider = autocomplete_controller()->autocomplete_provider_client();
    if (!provider || !provider->IsLensEnabled()) {
      return "Lens search is unavailable for this profile and tab";
    }
    if (!omnibox::kAskGLensChipRoute.Get() &&
        !autocomplete_controller()->contextual_search_provider()) {
      return "The contextual Lens search provider is unavailable";
    }
    edit_model()->OpenLensSearch();
    return std::nullopt;
  }

 protected:
  bool UsesModelController() const override { return true; }
  bool SupportsKeywordMode() const override { return true; }

 private:
  void SendInputText(const std::u16string& text) {
    page()->SetInputText(base::UTF16ToUTF8(text));
  }

  void PublishKeyword() {
    auto* model = edit_model();
    if (!keyword_changed_) {
      return;
    }
    auto state = std::make_tuple(model->is_keyword_selected(), model->keyword(),
                                 model->keyword_placeholder());
    if (last_keyword_ == state) {
      return;
    }
    last_keyword_ = state;
    const auto& [enabled, keyword, placeholder] = state;
    keyword_changed_.Run(enabled, keyword, placeholder);
  }

  std::unique_ptr<ExtensionSearchView> view_;
  OwnedContextualSession::KeywordCallback keyword_changed_;
  std::optional<std::tuple<bool, std::u16string, std::u16string>> last_keyword_;
  base::ScopedObservation<OmniboxEditModel, OmniboxEditModel::Observer>
      edit_model_observation_{this};
};

std::unique_ptr<OwnedContextualSession> OwnedContextualSession::Create(
    content::WebContents* owner,
    mojo::PendingReceiver<search::PageHandler> commands,
    mojo::PendingRemote<search::Page> events,
    base::OnceClosure invalidated,
    KeywordCallback keyword_changed) {
  if (!owner || !owner->GetPrimaryMainFrame() || !commands || !events) {
    return nullptr;
  }
  auto session = base::WrapUnique(new OwnedContextualSession(
      owner, std::move(invalidated), std::move(keyword_changed)));
  session->Initialize(std::move(commands), std::move(events));
  return session;
}

OwnedContextualSession::OwnedContextualSession(content::WebContents* owner,
                                               base::OnceClosure invalidated,
                                               KeywordCallback keyword_changed)
    : content::WebContentsObserver(owner),
      profile_(Profile::FromBrowserContext(owner->GetBrowserContext())),
      frame_id_(owner->GetPrimaryMainFrame()->GetGlobalId()),
      invalidated_(std::move(invalidated)),
      keyword_changed_(std::move(keyword_changed)) {}

OwnedContextualSession::~OwnedContextualSession() {
  Close();
}

void OwnedContextualSession::Initialize(
    mojo::PendingReceiver<search::PageHandler> commands,
    mojo::PendingRemote<search::Page> events) {
  handler_ = std::make_unique<OwnedContextualHandler>(
      std::move(commands), std::move(events), profile_, web_contents(),
      base::BindRepeating(&OwnedContextualSession::GetSessionHandle,
                          base::Unretained(this)),
      std::move(keyword_changed_),
      base::BindRepeating(&OwnedContextualSession::Close,
                          weak_factory_.GetWeakPtr()));
}

ContextualSearchSessionHandle* OwnedContextualSession::GetSessionHandle() {
  if (!IsCurrentDocument()) {
    return nullptr;
  }
  if (!context_) {
    auto* service = ContextualSearchServiceFactory::GetForProfile(profile_);
    if (!service) {
      return nullptr;
    }
    context_ = service->CreateSession(
        ntp_composebox::CreateQueryControllerConfigParams(),
        contextual_search::ContextualSearchSource::kNewTabPage,
        lens::LensOverlayInvocationSource::kNtpContextualQuery);
  }
  // Policy can change at any time, so check it on every use.
  if (!context_ ||
      !context_->CheckSearchContentSharingSettings(profile_->GetPrefs())) {
    return nullptr;
  }
  return context_.get();
}

bool OwnedContextualSession::IsCurrentDocument() const {
  auto* contents = web_contents();
  return !closed_ && contents && contents->GetBrowserContext() == profile_ &&
         contents->GetPrimaryMainFrame() &&
         contents->GetPrimaryMainFrame()->GetGlobalId() == frame_id_;
}

search::PageHandler* OwnedContextualSession::commands() const {
  return IsCurrentDocument() ? handler_.get() : nullptr;
}

std::optional<std::string> OwnedContextualSession::OpenLensSearch() {
  if (!commands()) {
    return "The owning search document is no longer active";
  }
  return handler_->DispatchLens();
}

// Drops a reply that arrives after the page has gone.
OwnedContextualSession::ContextCallback OwnedContextualSession::GuardReply(
    ContextCallback callback) {
  return mojo::WrapCallbackWithDefaultInvokeIfNotRun(
      base::BindPostTaskToCurrentDefault(base::BindOnce(
          [](base::WeakPtr<OwnedContextualSession> session,
             ContextCallback callback, ContextResult result) {
            std::move(callback).Run(session && session->IsCurrentDocument()
                                        ? std::move(result)
                                        : Aborted());
          },
          weak_factory_.GetWeakPtr(), std::move(callback))),
      Aborted());
}

void OwnedContextualSession::AddFileContext(search::SelectedFileInfoPtr info,
                                            mojo_base::BigBuffer bytes,
                                            ContextCallback callback) {
  if (!commands()) {
    std::move(callback).Run(Aborted());
    return;
  }
  if (!info || info->file_name.empty() || info->file_name.size() > 255 ||
      info->file_name.find_first_of("/\\") != std::string::npos ||
      info->mime_type.empty() || info->mime_type.size() > 255 ||
      bytes.size() > kMaxFileBytes) {
    std::move(callback).Run(
        base::unexpected(ContextUploadErrorType::kBrowserProcessingError));
    return;
  }
  handler_->AddFileContext(std::move(info), std::move(bytes),
                           GuardReply(std::move(callback)));
}

bool OwnedContextualSession::CanUseTabContext(int32_t native_tab_handle) const {
  if (!IsCurrentDocument()) {
    return false;
  }
  auto* tab = tabs::TabHandle(native_tab_handle).Get();
  return tab && tab->GetProfile() == profile_ && tab->GetContents() &&
         tab->GetContents()->GetBrowserContext() == profile_ &&
         lens::TabContextualizationController::From(tab);
}

void OwnedContextualSession::AddTabContext(int32_t native_tab_handle,
                                           bool delay_upload,
                                           ContextCallback callback) {
  if (!commands()) {
    std::move(callback).Run(Aborted());
    return;
  }
  if (!CanUseTabContext(native_tab_handle)) {
    std::move(callback).Run(
        base::unexpected(ContextUploadErrorType::kBrowserProcessingError));
    return;
  }
  handler_->AddTabContext(native_tab_handle, delay_upload,
                          search::TabAttachmentSource::kContextMenu,
                          GuardReply(std::move(callback)));
}

bool OwnedContextualSession::DeleteContext(const base::UnguessableToken& token,
                                           bool from_automatic_chip) {
  if (token.is_empty()) {
    return false;
  }
  if (auto* handler = commands()) {
    handler->DeleteContext(token, from_automatic_chip);
    return true;
  }
  return false;
}

bool OwnedContextualSession::ClearFiles(bool block_auto_suggested_tabs) {
  if (auto* handler = commands()) {
    handler->ClearFiles(block_auto_suggested_tabs);
    return true;
  }
  return false;
}

bool OwnedContextualSession::NotifySessionStarted() {
  if (auto* handler = commands()) {
    handler->NotifySessionStarted();
    return true;
  }
  return false;
}

bool OwnedContextualSession::NotifySessionAbandoned() {
  if (auto* handler = commands()) {
    handler->NotifySessionAbandoned();
    return true;
  }
  return false;
}

bool OwnedContextualSession::Query(const std::u16string& input,
                                   bool prevent_inline_autocomplete,
                                   uint32_t cursor_position,
                                   const std::string& keyword,
                                   bool is_on_focus) {
  if (input.size() > kMaxInputLength || cursor_position > input.size() ||
      keyword.size() > 1024 ||
      query_id_ == std::numeric_limits<int32_t>::max()) {
    return false;
  }
  if (auto* handler = commands()) {
    handler->QueryAutocomplete(++query_id_, std::nullopt, input,
                               prevent_inline_autocomplete, cursor_position,
                               omnibox::SUGGEST_INVENTORY_DEFAULT, is_on_focus,
                               keyword, search::InputMethod::kKeyboard);
    return true;
  }
  return false;
}

bool OwnedContextualSession::StopAutocomplete(bool clear_result) {
  if (auto* handler = commands()) {
    handler->StopAutocomplete(clear_result);
    return true;
  }
  return false;
}

bool OwnedContextualSession::OpenMatch(uint32_t sequence_id,
                                       uint8_t line,
                                       const GURL& url,
                                       bool matches_showing,
                                       uint8_t mouse_button,
                                       search::ActionModifiersPtr modifiers,
                                       bool via_keyboard) {
  if (!commands() || !modifiers || mouse_button > 2 ||
      !handler_->HasMatch(sequence_id, line, url)) {
    return false;
  }
  handler_->OpenAutocompleteMatch(sequence_id, line, url, matches_showing,
                                  mouse_button, std::move(modifiers),
                                  via_keyboard);
  return true;
}

bool OwnedContextualSession::ExecuteAction(
    uint32_t sequence_id,
    uint8_t line,
    uint8_t action_index,
    const GURL& url,
    uint8_t mouse_button,
    const search::ActionModifiers& modifiers) {
  if (!commands() || mouse_button > 2 ||
      !handler_->HasAction(sequence_id, line, action_index, url)) {
    return false;
  }
  handler_->ExecuteAction(line, action_index, url, base::TimeTicks::Now(),
                          mouse_button, modifiers.alt_key, modifiers.ctrl_key,
                          modifiers.meta_key, modifiers.shift_key);
  return true;
}

void OwnedContextualSession::Close() {
  if (closed_) {
    return;
  }
  closed_ = true;
  weak_factory_.InvalidateWeakPtrs();
  handler_.reset();
  context_.reset();
  Observe(nullptr);
  if (invalidated_) {
    std::move(invalidated_).Run();
  }
}

void OwnedContextualSession::DidFinishNavigation(
    content::NavigationHandle* navigation) {
  if (navigation->HasCommitted() && navigation->IsInPrimaryMainFrame() &&
      !navigation->IsSameDocument()) {
    Close();
  }
}

void OwnedContextualSession::WebContentsDestroyed() {
  Close();
}

}  // namespace extensions
