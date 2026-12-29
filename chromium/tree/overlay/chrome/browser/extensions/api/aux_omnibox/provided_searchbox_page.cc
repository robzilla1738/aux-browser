// Copyright 2026 Aux Authors
// SPDX-License-Identifier: Apache-2.0

#include "chrome/browser/extensions/api/aux_omnibox/provided_searchbox_page.h"

#include <string_view>
#include <utility>

#include "base/functional/bind.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/aux/aux_speculation_service.h"
#include "chrome/browser/extensions/extension_tab_util.h"
#include "chrome/browser/profiles/profile.h"
#include "components/omnibox/browser/autocomplete_match.h"
#include "components/omnibox/browser/omnibox_pref_names.h"
#include "components/omnibox/common/input_state.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"

namespace searchbox::mojom {
namespace {

using contextual_search::ContextUploadErrorType;
using contextual_search::ContextUploadStatus;

std::string_view DispositionName(::WindowOpenDisposition disposition) {
  using Type = ::WindowOpenDisposition;
  switch (disposition) {
    case Type::kUnknown:
      return "unknown";
    case Type::kCurrentTab:
      return "currentTab";
    case Type::kSingletonTab:
      return "unknown";
    case Type::kNewForegroundTab:
      return "newForegroundTab";
    case Type::kNewBackgroundTab:
      return "newBackgroundTab";
    case Type::kNewPopup:
      return "unknown";
    case Type::kNewWindow:
      return "newWindow";
    case Type::kSaveToDisk:
      return "saveToDisk";
    case Type::kOffTheRecord:
      return "unknown";
    case Type::kIgnoreAction:
      return "unknown";
    case Type::kSwitchToTab:
      return "switchToTab";
    case Type::kNewPictureInPicture:
      return "unknown";
    case Type::kNewSplitView:
      return "unknown";
  }
  return "unknown";
}

std::string_view SelectionName(SelectionLineState state) {
  switch (state) {
    case SelectionLineState::kNormal:
      return "normal";
    case SelectionLineState::kKeywordMode:
      return "keywordMode";
    case SelectionLineState::kFocusedButtonAction:
      return "focusedButtonAction";
    case SelectionLineState::kFocusedButtonRemoveSuggestion:
      return "focusedButtonRemoveSuggestion";
    case SelectionLineState::kFocusedButtonAim:
      return "focusedButtonAim";
    case SelectionLineState::kFocusedButtonContextEntrypoint:
      return "focusedButtonContextEntrypoint";
    case SelectionLineState::kCtrlEnter:
      return "ctrlEnter";
    case SelectionLineState::kFocusedButtonVoiceSearch:
      return "focusedButtonVoiceSearch";
    case SelectionLineState::kFocusedButtonLensSearch:
      return "focusedButtonLensSearch";
    case SelectionLineState::kFocusedButtonContextualChip:
      return "focusedButtonContextualChip";
    case SelectionLineState::kFocusedButtonProfile:
      return "focusedButtonProfile";
  }
  return "normal";
}

base::DictValue SelectionValue(const OmniboxPopupSelection& selection) {
  return base::DictValue()
      .Set("line", selection.line)
      .Set("state", SelectionName(selection.state))
      .Set("actionIndex", selection.action_index);
}

std::string_view UploadStatusName(ContextUploadStatus status) {
  switch (status) {
    case ContextUploadStatus::kNotUploaded:
      return "notUploaded";
    case ContextUploadStatus::kProcessing:
      return "processing";
    case ContextUploadStatus::kValidationFailed:
      return "validationFailed";
    case ContextUploadStatus::kUploadStarted:
      return "uploadStarted";
    case ContextUploadStatus::kUploadSuccessful:
      return "uploadSuccessful";
    case ContextUploadStatus::kUploadFailed:
      return "uploadFailed";
    case ContextUploadStatus::kUploadExpired:
      return "uploadExpired";
    case ContextUploadStatus::kProcessingSuggestSignalsReady:
      return "processingSuggestSignalsReady";
    case ContextUploadStatus::kUploadReplaced:
      return "uploadReplaced";
  }
  return "unknown";
}

std::string_view ModeName(omnibox::ToolMode mode) {
  switch (mode) {
    case omnibox::TOOL_MODE_UNSPECIFIED:
      return "unspecified";
    case omnibox::TOOL_MODE_DEEP_SEARCH:
      return "deepSearch";
    case omnibox::TOOL_MODE_CANVAS:
      return "canvas";
    case omnibox::TOOL_MODE_GEMINI_PRO:
      return "geminiPro";
    case omnibox::TOOL_MODE_IMAGE_GEN:
      return "imageGen";
    case omnibox::TOOL_MODE_DEEP_BROWSE:
      return "deepBrowse";
    case omnibox::TOOL_MODE_IMAGE_GEN_SELFIE:
      return "imageGenSelfie";
    case omnibox::TOOL_MODE_IMAGE_GEN_UPLOAD:
      return "imageGenUpload";
    case omnibox::TOOL_MODE_DISABLE_SUGGEST:
      return "disableSuggest";
    case omnibox::TOOL_MODE_AIM:
      return "aim";
    case omnibox::TOOL_MODE_AIM_GEN_PROMPT:
      return "aimGenPrompt";
    default:
      return "unknown";
  }
}

std::string_view ModeName(omnibox::ModelMode mode) {
  switch (mode) {
    case omnibox::MODEL_MODE_UNSPECIFIED:
      return "unspecified";
    case omnibox::MODEL_MODE_GEMINI_REGULAR:
      return "geminiRegular";
    case omnibox::MODEL_MODE_GEMINI_PRO:
      return "geminiPro";
    case omnibox::MODEL_MODE_GEMINI_PRO_AUTOROUTE:
      return "geminiProAutoroute";
    case omnibox::MODEL_MODE_GEMINI_PRO_NO_GEN_UI:
      return "geminiProNoGenUi";
    default:
      return "unknown";
  }
}

std::string_view ModeName(omnibox::InputType type) {
  switch (type) {
    case omnibox::INPUT_TYPE_UNSPECIFIED:
      return "unspecified";
    case omnibox::INPUT_TYPE_LENS_IMAGE:
      return "lensImage";
    case omnibox::INPUT_TYPE_LENS_FILE:
      return "lensFile";
    case omnibox::INPUT_TYPE_BROWSER_TAB:
      return "browserTab";
    default:
      return "unknown";
  }
}

template <typename Values>
base::ListValue Modes(const Values& values) {
  base::ListValue list;
  for (const auto& value : values) {
    list.Append(ModeName(value));
  }
  return list;
}

base::ListValue UrlParams(
    const google::protobuf::RepeatedPtrField<omnibox::UrlParam>& params) {
  base::ListValue list;
  for (const auto& param : params) {
    list.Append(base::DictValue()
                    .Set("key", param.param_key())
                    .Set("value", param.param_value()));
  }
  return list;
}

namespace suggestion = suggest_template_info::mojom;
using Classification = ::AutocompleteMatch::ACMatchClassification;

base::ListValue TextStyles(const suggestion::FormattedString* text) {
  base::ListValue styles;
  if (text) {
    for (const auto& part : text->fragments) {
      int style =
          part->is_bolded ? Classification::MATCH : Classification::NONE;
      if (part->color == suggestion::ColorType::kOnSurfaceLinkVisited) {
        style |= Classification::URL;
      } else if (part->color == suggestion::ColorType::kOnSurfaceDeemphasis) {
        style |= Classification::DIM;
      }
      styles.Append(base::DictValue()
                        .Set("offset", static_cast<int>(part->start_index))
                        .Set("style", style));
    }
  }
  return styles;
}

base::DictValue MatchValue(const AutocompleteMatch& match) {
  base::ListValue actions;
  for (const auto& action : match.actions) {
    actions.Append(base::DictValue()
                       .Set("hint", action->hint)
                       .Set("suggestionContents", action->suggestion_contents)
                       .Set("iconPath", action->icon_path)
                       .Set("a11yLabel", action->a11y_label));
  }
  const auto* shape = match.suggest_template.get();
  const auto* primary = shape ? shape->primary_text.get() : nullptr;
  const auto* secondary = shape ? shape->secondary_text.get() : nullptr;
  const auto* image = shape ? shape->image.get() : nullptr;
  base::DictValue row =
      base::DictValue()
          .Set("a11yLabel", base::UTF16ToUTF8(match.a11y_label))
          .Set("actions", std::move(actions))
          .Set("allowedToBeDefaultMatch", match.allowed_to_be_default_match)
          .Set("contents", primary ? base::UTF16ToUTF8(primary->text) : "")
          .Set("contentsClass", TextStyles(primary))
          .Set("description",
               secondary ? base::UTF16ToUTF8(secondary->text) : "")
          .Set("descriptionClass", TextStyles(secondary))
          .Set("destinationUrl", match.destination_url.spec())
          .Set("fillIntoEdit", base::UTF16ToUTF8(match.fill_into_edit))
          .Set("iconPath", match.icon_path)
          .Set("iconUrl", match.icon_url.spec())
          .Set("imageDominantColor", image ? image->dominant_color : "")
          .Set("imageUrl", image ? image->url.spec() : "")
          .Set("inlineAutocompletion",
               base::UTF16ToUTF8(match.inline_autocompletion))
          .Set("isEnterpriseSearchAggregatorPeopleType",
               match.is_enterprise_search_aggregator_people_type)
          .Set("isHidden", match.is_hidden)
          .Set("isNoncannedAimSuggestion", false)
          // Rich rows put their description on a second line.
          .Set("isRichSuggestion",
               shape &&
                   shape->secondary_text_placement ==
                       suggestion::SecondaryTextPlacement::kBelowPrimaryText)
          .Set("isSearchType", match.is_search_type)
          .Set("removeButtonA11yLabel",
               base::UTF16ToUTF8(match.remove_button_a11y_label))
          .Set("suggestionGroupId", match.suggestion_group_id)
          .Set("supportsDeletion", match.supports_deletion)
          .Set(
              "swapContentsAndDescription",
              shape &&
                  shape->secondary_text_placement ==
                      suggestion::SecondaryTextPlacement::kInFrontOfPrimaryText)
          .Set("type", match.type);
  if (match.keyword_model) {
    row.Set("hasInstantKeyword",
            match.keyword_model->type == KeywordType::kInstant);
    row.Set("keywordChipA11y", match.keyword_model->chip_a11y);
    row.Set("keywordChipHint", match.keyword_model->chip_hint);
  }
  if (match.tail_suggest_common_prefix) {
    row.Set("tailSuggestCommonPrefix",
            base::UTF16ToUTF8(*match.tail_suggest_common_prefix));
  }
  return row;
}

}  // namespace

std::string ProvidedUploadError(ContextUploadErrorType error) {
  switch (error) {
    case ContextUploadErrorType::kUnknown:
      return "unknown";
    case ContextUploadErrorType::kBrowserProcessingError:
      return "browserProcessingError";
    case ContextUploadErrorType::kNetworkError:
      return "networkError";
    case ContextUploadErrorType::kServerError:
      return "serverError";
    case ContextUploadErrorType::kServerSizeLimitExceeded:
      return "serverSizeLimitExceeded";
    case ContextUploadErrorType::kAborted:
      return "aborted";
    case ContextUploadErrorType::kImageProcessingError:
      return "imageProcessingError";
    case ContextUploadErrorType::kBrowserProcessingFileTooLargeError:
      return "browserProcessingFileTooLargeError";
    case ContextUploadErrorType::kBrowserProcessingFileEmptyError:
      return "browserProcessingFileEmptyError";
    case ContextUploadErrorType::kBrowserProcessingMaxFilesExceededError:
      return "browserProcessingMaxFilesExceededError";
    case ContextUploadErrorType::kBrowserProcessingUnsupportedFileTypeError:
      return "browserProcessingUnsupportedFileTypeError";
    case ContextUploadErrorType::kBrowserProcessingFileUploadNotAllowedError:
      return "browserProcessingFileUploadNotAllowedError";
    case ContextUploadErrorType::kBrowserProcessingMaxImagesExceededError:
      return "browserProcessingMaxImagesExceededError";
    case ContextUploadErrorType::kBrowserProcessingMaxPdfsExceededError:
      return "browserProcessingMaxPdfsExceededError";
  }
  return "unknown";
}

base::DictValue ProvidedTab(Profile* profile, const TabInfo& tab) {
  base::DictValue result =
      base::DictValue()
          .Set("internalTabId", tab.tab_id)
          .Set("title", tab.title)
          .Set("url", tab.url.spec())
          .Set("showInCurrentTabChip", tab.show_in_current_tab_chip)
          .Set("showInPreviousTabChip", tab.show_in_previous_tab_chip)
          .Set("lastActiveMs",
               tab.last_active.since_origin().InMillisecondsF());
  if (auto* item = tabs::TabHandle(tab.tab_id).Get();
      profile && item && item->GetProfile() == profile &&
      item->GetContents() &&
      item->GetContents()->GetBrowserContext() == profile) {
    result.Set("tabId",
               extensions::ExtensionTabUtil::GetTabId(item->GetContents()));
  }
  return result;
}

base::DictValue ProvidedInputState(const omnibox::InputState& state) {
  base::DictValue maximums;
  for (const auto& [type, maximum] : state.max_inputs_by_type) {
    maximums.Set(ModeName(type), maximum);
  }

  base::ListValue tools;
  for (const auto& config : state.tool_configs) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    // The extension protocol predates the numeric mode keys.
    const std::string_view mode = ModeName(config.tool());
#pragma clang diagnostic pop
    tools.Append(base::DictValue()
                     .Set("toolMode", mode)
                     .Set("menuLabel", config.menu_label())
                     .Set("chipLabel", config.chip_label())
                     .Set("hintText", config.hint_text())
                     .Set("menuTooltip", config.menu_tooltip())
                     .Set("disableActiveModelSelection",
                          config.disable_active_model_selection())
                     .Set("aimUrlParams", UrlParams(config.aim_url_params())));
  }

  base::ListValue models;
  for (const auto& config : state.model_configs) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    const std::string_view mode = ModeName(config.model());
#pragma clang diagnostic pop
    models.Append(base::DictValue()
                      .Set("modelMode", mode)
                      .Set("menuLabel", config.menu_label())
                      .Set("hintText", config.hint_text())
                      .Set("menuTooltip", config.menu_tooltip())
                      .Set("aimUrlParams", UrlParams(config.aim_url_params())));
  }

  base::ListValue input_types;
  for (const auto& config : state.input_type_configs) {
    input_types.Append(base::DictValue()
                           .Set("inputType", ModeName(config.input_type()))
                           .Set("menuLabel", config.menu_label()));
  }

  base::DictValue value =
      base::DictValue()
          .Set("activeModel", ModeName(state.active_model))
          .Set("activeTool", ModeName(state.active_tool))
          .Set("allowedInputTypes", Modes(state.allowed_input_types))
          .Set("allowedModels", Modes(state.allowed_models))
          .Set("allowedTools", Modes(state.allowed_tools))
          .Set("disabledInputTypes", Modes(state.disabled_input_types))
          .Set("disabledModels", Modes(state.disabled_models))
          .Set("disabledTools", Modes(state.disabled_tools))
          .Set("hintText", state.hint_text)
          .Set("imageGenUploadActive", state.image_gen_upload_active)
          .Set("inputTypeConfigs", std::move(input_types))
          .Set("maxInstances", std::move(maximums))
          .Set("maxTotalInputs", state.max_total_inputs)
          .Set("modelConfigs", std::move(models))
          .Set("toolConfigs", std::move(tools));
  if (state.model_section_config) {
    value.Set(
        "modelSectionConfig",
        base::DictValue().Set("header", state.model_section_config->header()));
  }
  if (state.tools_section_config) {
    value.Set(
        "toolsSectionConfig",
        base::DictValue().Set("header", state.tools_section_config->header()));
  }
  return value;
}

ProvidedSearchboxPage::ProvidedSearchboxPage(Profile* profile, Emit emit)
    : profile_(profile), emit_(std::move(emit)) {}

ProvidedSearchboxPage::~ProvidedSearchboxPage() {
  Close();
}

mojo::PendingRemote<Page> ProvidedSearchboxPage::Bind() {
  // The AI Mode button pref is not registered in every build.
  if (profile_ && profile_->GetPrefs() &&
      profile_->GetPrefs()->FindPreference(
          omnibox::kShowAiModeOmniboxButton)) {
    pref_changes_.Init(profile_->GetPrefs());
    pref_changes_.Add(
        omnibox::kShowAiModeOmniboxButton,
        base::BindRepeating(&ProvidedSearchboxPage::SendShowAiModePref,
                            weak_factory_.GetWeakPtr()));
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&ProvidedSearchboxPage::SendShowAiModePref,
                                  weak_factory_.GetWeakPtr()));
  }
  return receiver_.BindNewPipeAndPassRemote();
}

void ProvidedSearchboxPage::Close() {
  if (profile_) {
    aux::AuxSpeculationService::CancelOmniboxSpeculation(profile_);
  }
  weak_factory_.InvalidateWeakPtrs();
  pref_changes_.RemoveAll();
  receiver_.reset();
  emit_.Reset();
}

void ProvidedSearchboxPage::Send(std::string event,
                                 base::DictValue payload,
                                 bool has_payload) {
  if (emit_) {
    emit_.Run(std::move(event), std::move(payload), has_payload);
  }
}

void ProvidedSearchboxPage::SendShowAiModePref() {
  Send(
      "onShowAiModePrefChanged",
      base::DictValue().Set("canShow", profile_->GetPrefs()->GetBoolean(
                                           omnibox::kShowAiModeOmniboxButton)));
}

void ProvidedSearchboxPage::SetFreState(FreStatePtr state) {
  newer_native_state_.Set("freStage", static_cast<int>(state->stage));
}

void ProvidedSearchboxPage::AutocompleteResultChanged(
    AutocompleteResultPtr result) {
  sequence_id_ = result->sequence_id;
  base::ListValue rows;
  for (const auto& match : result->matches) {
    rows.Append(MatchValue(*match));
  }
  base::DictValue groups;
  for (const auto& [id, group] : result->suggestion_groups_map) {
    groups.Set(base::NumberToString(id),
               base::DictValue()
                   .Set("header", base::UTF16ToUTF8(group->header))
                   .Set("renderType", static_cast<int>(group->render_type))
                   .Set("sideType", static_cast<int>(group->side_type)));
  }
  result_ = base::DictValue()
                .Set("queryId", result->query_id)
                .Set("input", base::UTF16ToUTF8(result->input))
                .Set("matches", std::move(rows))
                .Set("suggestionGroups", std::move(groups));
  if (result->smart_compose_inline_hint) {
    result_.Set("smartComposeInlineHint",
                base::UTF16ToUTF8(*result->smart_compose_inline_hint));
  }
  if (profile_) {
    const auto* top =
        result->matches.empty() ? nullptr : result->matches.front().get();
    if (top && !result->input.empty() && !top->is_search_type &&
        top->allowed_to_be_default_match && !top->is_hidden &&
        top->destination_url.SchemeIsHTTPOrHTTPS()) {
      aux::AuxSpeculationService::OnOmniboxTopHit(profile_,
                                                  top->destination_url);
    } else {
      aux::AuxSpeculationService::CancelOmniboxSpeculation(profile_);
    }
  }
  Send("onAutocompleteResultChanged", result_.Clone());
}

void ProvidedSearchboxPage::UpdateSelection(
    OmniboxPopupSelectionPtr old_selection,
    OmniboxPopupSelectionPtr selection) {
  Send("onSelectionUpdated",
       base::DictValue()
           .Set("oldSelection", SelectionValue(*old_selection))
           .Set("selection", SelectionValue(*selection)));
}

void ProvidedSearchboxPage::StepSelection(SelectionDirection direction,
                                          SelectionStep step) {
  std::string_view name = "wholeLine";
  switch (step) {
    case SelectionStep::kWholeLine:
      break;
    case SelectionStep::kStateOrLine:
      name = "stateOrLine";
      break;
    case SelectionStep::kAllLines:
      name = "allLines";
      break;
  }
  Send("onStepSelection",
       base::DictValue()
           .Set("direction", direction == SelectionDirection::kForward
                                 ? "forward"
                                 : "backward")
           .Set("step", name));
}

void ProvidedSearchboxPage::OpenCurrentSelection(
    ::WindowOpenDisposition disposition) {
  Send("onOpenCurrentSelection",
       base::DictValue().Set("disposition", DispositionName(disposition)));
}

void ProvidedSearchboxPage::SetAimButtonVisible(bool visible) {
  Send("onAimButtonVisibilityChanged",
       base::DictValue().Set("visible", visible));
}

void ProvidedSearchboxPage::SetAimButtonConfig(const std::string& text,
                                               const std::string& tooltip,
                                               const std::string& a11y_label,
                                               const GURL& icon_url) {
  newer_native_state_.Set("aimButton", base::DictValue()
                                           .Set("text", text)
                                           .Set("tooltip", tooltip)
                                           .Set("a11yLabel", a11y_label)
                                           .Set("iconUrl", icon_url.spec()));
}

void ProvidedSearchboxPage::SetInputText(const std::string& input) {
  Send("onInputTextChanged", base::DictValue().Set("inputText", input));
}

void ProvidedSearchboxPage::SetKeywordSpaceTriggeringEnabled(bool enabled) {
  newer_native_state_.Set("keywordSpaceTriggeringEnabled", enabled);
}

void ProvidedSearchboxPage::SetAvailableKeywordModels(
    std::vector<InputKeywordModelPtr> models,
    const std::string& default_search_provider_keyword) {
  base::ListValue list;
  for (const auto& model : models) {
    list.Append(base::DictValue()
                    .Set("type", static_cast<int>(model->type))
                    .Set("keyword", model->keyword)
                    .Set("displayText", model->display_text)
                    .Set("iconPath", model->icon_path)
                    .Set("placeholder", model->placeholder));
  }
  newer_native_state_.Set("availableKeywordModels", std::move(list));
  newer_native_state_.Set("defaultSearchProviderKeyword",
                          default_search_provider_keyword);
}

void ProvidedSearchboxPage::SetThumbnail(const std::string& thumbnail_url,
                                         bool is_deletable) {
  Send("onThumbnailChanged", base::DictValue()
                                 .Set("thumbnailUrl", thumbnail_url)
                                 .Set("isDeletable", is_deletable));
}

void ProvidedSearchboxPage::OnContextualInputStatusChanged(
    const base::UnguessableToken& token,
    ContextUploadStatus status,
    std::optional<ContextUploadErrorType> error_type) {
  base::DictValue value = base::DictValue()
                              .Set("contextToken", token.ToString())
                              .Set("status", UploadStatusName(status));
  if (error_type) {
    value.Set("errorType", ProvidedUploadError(*error_type));
  }
  Send("onContextualInputStatusChanged", std::move(value));
}

void ProvidedSearchboxPage::OnTabStripChanged() {
  Send("onTabStripChanged", {}, false);
}

void ProvidedSearchboxPage::OnInputStateChanged(
    const omnibox::InputState& input_state) {
  input_state_ = ProvidedInputState(input_state);
  Send("onInputStateChanged",
       base::DictValue().Set("state", input_state_.Clone()));
}

void ProvidedSearchboxPage::AddFileContext(const base::UnguessableToken& token,
                                           SelectedFileInfoPtr file_info) {
  base::DictValue value =
      base::DictValue()
          .Set("contextToken", token.ToString())
          .Set("fileName", file_info->file_name)
          .Set("mimeType", file_info->mime_type)
          .Set("isDeletable", file_info->is_deletable)
          .Set("selectionTimeMs",
               // The extension represents an omitted selection time as zero.
               file_info->selection_time.InMillisecondsFSinceUnixEpoch());
  if (file_info->image_data_url) {
    value.Set("imageDataUrl", *file_info->image_data_url);
  }
  Send("onFileContextAdded", std::move(value));
}

void ProvidedSearchboxPage::UpdateAutoSuggestedTabContext(
    TabInfoPtr tab,
    const std::optional<std::string>& invocation_source) {
  base::DictValue value =
      base::DictValue().Set("hasTab", static_cast<bool>(tab));
  if (tab) {
    value.Set("tab", ProvidedTab(profile_, *tab));
  }
  if (invocation_source) {
    value.Set("invocationSource", *invocation_source);
  }
  Send("onAutoSuggestedTabContextChanged", std::move(value));
}

void ProvidedSearchboxPage::UpdateLensSearchEligibility(bool eligible) {
  Send("onLensSearchEligibilityChanged",
       base::DictValue().Set("eligible", eligible));
}

void ProvidedSearchboxPage::UpdateContentSharingPolicy(bool enabled) {
  Send("onContentSharingPolicyChanged",
       base::DictValue().Set("enabled", enabled));
}

void ProvidedSearchboxPage::UpdateAimPopupEligibility(bool eligible) {
  Send("onAimEligibilityChanged", base::DictValue().Set("eligible", eligible));
}

void ProvidedSearchboxPage::UpdateSmartTabSharingActive(bool active) {
  Send("onSmartTabSharingActiveChanged",
       base::DictValue().Set("active", active));
}

void ProvidedSearchboxPage::OnPermissionPromptChanged(
    bool is_showing,
    const gfx::Size& prompt_size) {
  newer_native_state_.Set("permissionPrompt",
                          base::DictValue()
                              .Set("showing", is_showing)
                              .Set("width", prompt_size.width())
                              .Set("height", prompt_size.height()));
}

void ProvidedSearchboxPage::OnSpeechAudioLevelChanged(float level) {
  newer_native_state_.Set("speechAudioLevel", static_cast<double>(level));
}

void ProvidedSearchboxPage::SetRestoredTabIds(const std::vector<int32_t>& ids) {
  base::ListValue list;
  for (int32_t id : ids) {
    list.Append(id);
  }
  newer_native_state_.Set("restoredTabIds", std::move(list));
}

void ProvidedSearchboxPage::SetAimThreadRestoredTabs(
    std::vector<TabInfoPtr> tabs) {
  base::ListValue list;
  for (const auto& tab : tabs) {
    list.Append(ProvidedTab(profile_, *tab));
  }
  newer_native_state_.Set("aimThreadRestoredTabs", std::move(list));
}

void ProvidedSearchboxPage::OnScreenshotMenuClosed() {
  newer_native_state_.Set("screenshotMenuOpen", false);
}

void ProvidedSearchboxPage::UpdateProfileInfo(const GURL& avatar_url,
                                              const std::string& name,
                                              const std::string& email) {
  newer_native_state_.Set("profile", base::DictValue()
                                         .Set("avatarUrl", avatar_url.spec())
                                         .Set("name", name)
                                         .Set("email", email));
}

void ProvidedSearchboxPage::SetSearchEngineInfo(SearchEngineInfoPtr info) {
  if (!info) {
    newer_native_state_.Remove("searchEngineInfo");
    return;
  }
  newer_native_state_.Set(
      "searchEngineInfo",
      base::DictValue()
          .Set("placeholderText", info->placeholder_text)
          .Set("iconPath", info->icon_path)
          .Set("darkModeIconPath", info->dark_mode_icon_path));
}

}  // namespace searchbox::mojom
