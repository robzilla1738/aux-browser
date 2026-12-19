// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/extensions/api/developer_private/aux_web_extension_manifest.h"

#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/i18n/tag_converters.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/strings/strcat.h"
#include "base/strings/string_util.h"
#include "base/types/expected_macros.h"
#include "base/values.h"
#include "extensions/common/constants.h"
#include "extensions/common/extension.h"
#include "extensions/common/features/feature.h"
#include "extensions/common/features/feature_provider.h"
#include "extensions/common/file_util.h"
#include "extensions/common/permissions/api_permission.h"
#include "extensions/common/permissions/permissions_info.h"
#include "extensions/common/url_pattern.h"
#include "url/gurl.h"

namespace extensions {
namespace {

using Result = base::expected<void, std::string>;

// Firefox puts host patterns in permissions in MV2, and also accepts them
// in optional_permissions in MV3. Never promote an optional grant or infer
// host access from content scripts, which have their own match lists.
Result PreparePermissions(base::DictValue& manifest, bool optional) {
  const char* api_key = optional ? "optional_permissions" : "permissions";
  const char* host_key =
      optional ? "optional_host_permissions" : "host_permissions";
  base::ListValue permissions;
  base::ListValue hosts;
  for (const char* key : {api_key, host_key}) {
    auto values = manifest.Extract(key);
    if (!values) {
      continue;
    }
    if (!values->is_list()) {
      return base::unexpected(base::StrCat({key, " must be an array."}));
    }
    for (const auto& value : values->GetList()) {
      if (!value.is_string() || value.GetString().empty()) {
        return base::unexpected(base::StrCat({"Invalid entry in ", key, "."}));
      }
      std::string_view name = value.GetString();
      URLPattern pattern(Extension::kValidHostPermissionSchemes &
                         ~URLPattern::SCHEME_CHROMEUI);
      if (pattern.Parse(name) == URLPattern::ParseResult::kSuccess) {
        if (!hosts.contains(name)) {
          hosts.Append(name);
        }
        continue;
      }
      if (key == host_key) {
        return base::unexpected(
            base::StrCat({"Unsupported host pattern in ", key, ": ", name}));
      }
      if (name == "menus") {
        name = "contextMenus";
      }
      const auto* permission = PermissionsInfo::GetInstance()->GetByName(name);
      // Registration alone includes policy-only and platform-specific APIs.
      // Match the internal installer's feature checks so an unavailable
      // required capability cannot silently become a warning and a broken
      // extension.
      const auto* feature =
          permission && !permission->is_internal()
              ? FeatureProvider::GetPermissionFeature(permission->name())
              : nullptr;
      const bool supported =
          feature &&
          feature
              ->IsAvailableToManifest(
                  HashedExtensionId(), Manifest::Type::kExtension,
                  mojom::ManifestLocation::kInternal, 3, kUnspecifiedContextId)
              .is_available();
      if (optional && (!supported || !permission->supports_optional())) {
        continue;
      }
      if (name == "webRequestBlocking") {
        return base::unexpected(
            "This extension requires webRequestBlocking. Use a Manifest V3 "
            "edition with declarativeNetRequest for request blocking.");
      }
      if (!supported) {
        return base::unexpected(base::StrCat(
            {"Aux does not support the required permission: ", name}));
      }
      if (!permissions.contains(name)) {
        permissions.Append(name);
      }
    }
  }
  if (!permissions.empty()) {
    manifest.Set(api_key, std::move(permissions));
  }
  if (!hosts.empty()) {
    manifest.Set(host_key, std::move(hosts));
  }
  return base::ok();
}

// Use the browser's extension URL resolver, including its escaping and
// filesystem checks. Only a rooted path from this package goes into the
// generated JavaScript, never an unchecked manifest string.
base::expected<std::string, std::string> ScriptURL(const base::FilePath& root,
                                                   const base::Value& script) {
  if (!script.is_string() || script.GetString().empty()) {
    return base::unexpected("Expected a local background script path.");
  }
  const std::string& name = script.GetString();
  if (name.starts_with("//") || GURL(name).has_scheme() ||
      name.find('\0') != std::string::npos ||
      base::FilePath::FromUTF8Unsafe(name).ReferencesParent()) {
    return base::unexpected(
        base::StrCat({"Background script must be inside the package: ", name}));
  }
  const GURL url = Extension::GetResourceURL(
      GURL("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"), name);
  const auto path = file_util::ExtensionURLToRelativeFilePath(url);
  if (!url.is_valid() || url.path().starts_with("//") || path.empty() ||
      path.ReferencesParent() || !base::PathExists(root.Append(path)) ||
      base::DirectoryExists(root.Append(path)) ||
      base::IsLink(root.Append(path))) {
    return base::unexpected(
        base::StrCat({"Missing or invalid background script: ", name}));
  }
  return base::ok(url.PathForRequest());
}

Result PrepareBackground(base::DictValue& manifest,
                         const base::FilePath& root) {
  auto* background = manifest.FindDict("background");
  if (!background) {
    if (manifest.contains("background")) {
      return base::unexpected("Expected a background object in manifest.json.");
    }
    return base::ok();
  }
  background->Remove("preferred_environment");
  // Cross-browser packages frequently ship both implementations. Honor the
  // publisher's worker and do not run the Firefox scripts a second time.
  if (const auto* worker = background->Find("service_worker")) {
    RETURN_IF_ERROR(ScriptURL(root, *worker));
    background->Remove("scripts");
    background->Remove("page");
    background->Remove("persistent");
    return base::ok();
  }
  if (background->contains("page") ||
      background->FindBool("persistent").value_or(false)) {
    return base::unexpected(
        "This extension requires a background page or a persistent document. "
        "Use an edition with a Manifest V3 service worker.");
  }
  const auto* scripts = background->FindList("scripts");
  if (!scripts || scripts->empty()) {
    return base::unexpected(
        "The extension must supply background.scripts or a service worker.");
  }
  const auto* type = background->FindString("type");
  if (background->contains("type") &&
      (!type || (*type != "module" && *type != "classic"))) {
    return base::unexpected("Unsupported background script type.");
  }
  const bool module = type && *type == "module";
  std::vector<std::string> imports;
  for (const auto& script : *scripts) {
    ASSIGN_OR_RETURN(auto path, ScriptURL(root, script));
    auto literal = base::WriteJson(path);
    if (!literal) {
      return base::unexpected("Could not encode the background script path.");
    }
    imports.push_back(module ? base::StrCat({"import ", *literal, ";"})
                             : std::move(*literal));
  }
  // Classic scripts share a global scope. Module workers forbid importScripts
  // and require static imports so listeners register before worker dispatch.
  const auto source =
      module ? base::JoinString(imports, "\n") + "\n"
             : base::StrCat(
                   {"importScripts(", base::JoinString(imports, ", "), ");\n"});
  const auto path =
      base::GetUniquePath(root.AppendASCII("aux-background-worker.js"));
  if (path.empty()) {
    return base::unexpected("Could not reserve an extension worker path.");
  }
  base::File output(path, base::File::FLAG_CREATE | base::File::FLAG_WRITE);
  if (!output.IsValid() ||
      !output.WriteAtCurrentPosAndCheck(base::as_byte_span(source))) {
    return base::unexpected("Could not save the extension background worker.");
  }
  background->Remove("scripts");
  background->Remove("persistent");
  background->Set("service_worker", path.BaseName().AsUTF8Unsafe());
  return base::ok();
}

Result PrepareActions(base::DictValue& manifest) {
  for (const auto* key : {"browser_action", "page_action"}) {
    auto action = manifest.Extract(key);
    if (!action) {
      continue;
    }
    if (manifest.contains("action") || !action->is_dict()) {
      return base::unexpected(
          "This extension must provide one toolbar action for Aux.");
    }
    manifest.Set("action", std::move(*action));
  }
  if (auto* action = manifest.FindDict("action")) {
    const auto* show = action->FindList("show_matches");
    const auto* hide = action->FindList("hide_matches");
    if ((action->contains("show_matches") &&
         (!show || !show->contains("<all_urls>"))) ||
        (action->contains("hide_matches") && (!hide || !hide->empty()))) {
      return base::unexpected(
          "Aux cannot preserve site-specific page action visibility. "
          "Use a version that controls visibility with the action API.");
    }
    for (const auto* key : {"browser_style", "default_area", "theme_icons",
                            "show_matches", "hide_matches", "pinned"}) {
      action->Remove(key);
    }
  }
  if (auto* commands = manifest.FindDict("commands")) {
    for (const auto* key :
         {"_execute_browser_action", "_execute_page_action"}) {
      if (auto command = commands->Extract(key)) {
        if (commands->contains("_execute_action")) {
          return base::unexpected(
              "This extension specifies conflicting toolbar shortcuts.");
        }
        commands->Set("_execute_action", std::move(*command));
      }
    }
    if (commands->contains("_execute_sidebar_action")) {
      return base::unexpected(
          "The Firefox sidebar shortcut requires a Chromium side panel "
          "command.");
    }
  }
  if (auto page = manifest.Extract("options_page");
      page && !manifest.contains("options_ui")) {
    manifest.Set("options_ui", base::DictValue()
                                   .Set("page", std::move(*page))
                                   .Set("open_in_tab", true));
  }
  if (auto* options = manifest.FindDict("options_ui")) {
    options->Remove("browser_style");
  }
  if (auto sidebar = manifest.Extract("sidebar_action");
      sidebar && !manifest.contains("side_panel")) {
    const auto* panel = sidebar->is_dict()
                            ? sidebar->GetDict().FindString("default_panel")
                            : nullptr;
    if (!panel || panel->empty()) {
      return base::unexpected("The sidebar is missing its default_panel page.");
    }
    // Firefox's sidebar_action includes panel registration. Chromium also
    // requires the matching sidePanel API permission to register the page.
    const auto* optional = manifest.FindList("optional_permissions");
    if (optional && optional->contains("sidePanel")) {
      return base::unexpected(
          "The sidebar cannot be registered without making the optional "
          "sidePanel permission mandatory.");
    }
    manifest.Set("side_panel", base::DictValue().Set("default_path", *panel));
    auto* permissions = manifest.EnsureList("permissions");
    if (!permissions->contains("sidePanel")) {
      permissions->Append("sidePanel");
    }
  }
  return base::ok();
}

Result PrepareResources(base::DictValue& manifest, bool legacy) {
  auto* resources = manifest.FindList("web_accessible_resources");
  if (!resources || resources->empty()) {
    return base::ok();
  }
  if (legacy && resources->front().is_string()) {
    // A flat MV2 list already exposes these exact paths to every website.
    // Never apply that default to a malformed or restricted MV3 entry.
    for (const auto& path : *resources) {
      if (!path.is_string() || path.GetString().empty()) {
        return base::unexpected("Invalid Manifest V2 web-accessible resource.");
      }
    }
    auto entry = base::DictValue()
                     .Set("resources", std::move(*resources))
                     .Set("matches", base::ListValue().Append("<all_urls>"));
    manifest.Set("web_accessible_resources",
                 base::ListValue().Append(std::move(entry)));
    return base::ok();
  }
  for (const auto& entry : *resources) {
    if (!entry.is_dict() || !entry.GetDict().FindList("resources")) {
      return base::unexpected(
          "Manifest V3 web-accessible resources require explicit access "
          "rules.");
    }
    const auto* matches = entry.GetDict().FindList("matches");
    if (!matches) {
      continue;
    }
    for (const auto& match : *matches) {
      URLPattern pattern(URLPattern::SCHEME_ALL);
      if (!match.is_string() ||
          pattern.Parse(match.GetString()) !=
              URLPattern::ParseResult::kSuccess ||
          pattern.path() != "/*") {
        return base::unexpected(
            "Aux requires an origin-wide match for web-accessible resources. "
            "A narrower website path cannot be widened automatically.");
      }
    }
  }
  return base::ok();
}

// Chromium's message loader uses ICU folder names even for BCP 47 tags. Use
// the same converter for the manifest and every catalog, including fallbacks.
Result PrepareLocales(base::DictValue& manifest, const base::FilePath& root) {
  auto* locale = manifest.FindString("default_locale");
  if (!locale) {
    return base::ok();
  }
  const auto tag = base::i18n::GetLanguageTagFromString(*locale);
  if (!tag) {
    return base::unexpected(
        base::StrCat({"Invalid default locale: ", *locale}));
  }
  *locale = tag->ToLegacyICUFormat();
  const auto folder = root.Append(kLocaleFolder);
  if (base::IsLink(folder)) {
    return base::unexpected(
        "The extension locales must be inside the package.");
  }
  base::FileEnumerator dirs(folder, false, base::FileEnumerator::DIRECTORIES);
  std::set<std::string> seen;
  std::vector<std::pair<base::FilePath, base::FilePath>> changes;
  for (auto path = dirs.Next(); !path.empty(); path = dirs.Next()) {
    const auto name = path.BaseName().MaybeAsASCII();
    const auto language = base::i18n::GetLanguageTagFromString(name);
    if (!language) {
      continue;
    }
    const std::string normalized = language->ToLegacyICUFormat();
    if (!seen.insert(normalized).second) {
      return base::unexpected(
          base::StrCat({"Duplicate locale catalogs for ", normalized, "."}));
    }
    if (name != normalized) {
      changes.emplace_back(path, folder.AppendASCII(normalized));
    }
  }
  for (const auto& [from, to] : changes) {
    // On case-insensitive volumes a difference only in case already resolves.
    if (base::PathExists(to) &&
        base::EqualsCaseInsensitiveASCII(from.BaseName().MaybeAsASCII(),
                                         to.BaseName().MaybeAsASCII())) {
      continue;
    }
    if (base::PathExists(to) || !base::Move(from, to)) {
      return base::unexpected(
          "Could not normalize the extension locale folders.");
    }
  }
  if (!base::PathExists(
          folder.AppendASCII(*locale).Append(kMessagesFilename))) {
    return base::unexpected(base::StrCat(
        {"Missing messages.json for default locale ", *locale, "."}));
  }
  return base::ok();
}

}  // namespace

base::expected<void, std::string> PrepareAuxWebExtension(
    const base::FilePath& root) {
  const auto path = root.Append(kManifestFilename);
  std::string source;
  if (base::IsLink(path) || !base::ReadFileToString(path, &source)) {
    return base::unexpected("Could not read the extension's manifest.json.");
  }
  auto parsed = base::JSONReader::ReadAndReturnValueWithError(
      source, base::JSON_PARSE_CHROMIUM_EXTENSIONS);
  if (!parsed.has_value()) {
    return base::unexpected(
        base::StrCat({"Invalid manifest.json: ", parsed.error().message}));
  }
  if (!parsed->is_dict()) {
    return base::unexpected("Expected an object in manifest.json.");
  }
  auto& manifest = parsed->GetDict();
  const auto version = manifest.FindInt("manifest_version");
  if (version != 2 && version != 3) {
    return base::unexpected("Choose a Manifest V2 or V3 WebExtension.");
  }
  for (const auto* key : {"app", "theme", "theme_experiment", "experiment_apis",
                          "protocol_handlers", "user_scripts", "plugins"}) {
    if (manifest.contains(key)) {
      return base::unexpected(base::StrCat(
          {"This package requires an unsupported manifest feature: ", key}));
    }
  }
  // A local import gets a fresh local public key. It must not claim a
  // Web Store extension's key, inherit a foreign update feed, or register as
  // an externally launched native host.
  for (const auto* key :
       {"key", "update_url", "differential_fingerprint",
        "browser_specific_settings", "applications", "natively_connectable",
        "converted_from_user_script", "current_locale", "developer"}) {
    manifest.Remove(key);
  }
  if (version == 2) {
    base::DictValue policies;
    if (auto policy = manifest.Extract("content_security_policy")) {
      if (!policy->is_string()) {
        return base::unexpected(
            "Expected a Manifest V2 content security policy string.");
      }
      policies.Set("extension_pages", std::move(*policy));
    }
    if (auto sandbox =
            manifest.ExtractByDottedPath("sandbox.content_security_policy")) {
      policies.Set("sandbox", std::move(*sandbox));
    }
    if (!policies.empty()) {
      manifest.Set("content_security_policy", std::move(policies));
    }
  }
  RETURN_IF_ERROR(PreparePermissions(manifest, false));
  RETURN_IF_ERROR(PreparePermissions(manifest, true));
  RETURN_IF_ERROR(PrepareActions(manifest));
  RETURN_IF_ERROR(PrepareResources(manifest, version == 2));
  RETURN_IF_ERROR(PrepareBackground(manifest, root));
  RETURN_IF_ERROR(PrepareLocales(manifest, root));
  manifest.Set("manifest_version", 3);
  const auto json =
      base::WriteJsonWithOptions(manifest, base::OPTIONS_PRETTY_PRINT);
  if (!json || !base::WriteFile(path, *json)) {
    return base::unexpected("Could not save the adapted manifest.json.");
  }
  return base::ok();
}

}  // namespace extensions
