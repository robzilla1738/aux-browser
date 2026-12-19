// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/extensions/api/developer_private/aux_web_extension_manifest.h"

#include <string>
#include <string_view>
#include <utility>

#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/strings/strcat.h"
#include "base/strings/utf_string_conversions.h"
#include "base/values.h"
#include "extensions/common/extension.h"
#include "extensions/common/file_util.h"
#include "extensions/common/mojom/manifest.mojom-shared.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace extensions {
namespace {

class AuxWebExtensionManifestTest : public testing::Test {
 protected:
  void SetUp() override { ASSERT_TRUE(temp_.CreateUniqueTempDir()); }

  const base::FilePath& root() const { return temp_.GetPath(); }

  void Write(std::string_view path, std::string_view contents) {
    auto file = root().AppendASCII(path);
    ASSERT_TRUE(base::CreateDirectory(file.DirName()));
    ASSERT_TRUE(base::WriteFile(file, contents));
  }

  std::string Read(std::string_view path) const {
    std::string contents;
    EXPECT_TRUE(base::ReadFileToString(root().AppendASCII(path), &contents));
    return contents;
  }

  // Exercise real extension loading, including URL resolution, permissions,
  // worker validation, localization and Chrome-specific manifest handlers.
  void Load() {
    auto prepared = PrepareAuxWebExtension(root());
    ASSERT_TRUE(prepared.has_value()) << prepared.error();
    std::string error;
    auto manifest = file_util::LoadManifest(root(), &error);
    ASSERT_TRUE(manifest) << error;
    manifest_ = std::move(*manifest);
    std::u16string validation_error;
    auto extension =
        file_util::LoadExtension(root(), mojom::ManifestLocation::kInternal,
                                 Extension::NO_FLAGS, &validation_error);
    ASSERT_TRUE(extension) << base::UTF16ToUTF8(validation_error);
    EXPECT_EQ(extension->manifest_version(), 3);
  }

  base::ScopedTempDir temp_;
  base::DictValue manifest_;
};

TEST_F(AuxWebExtensionManifestTest, LegacyFirefoxManifest) {
  Write("manifest.json", R"({
    "manifest_version":2, "name":"Legacy", "version":"1.0",
    "key":"untrusted", "update_url":"https://example.org/update",
    "applications":{"gecko":{"id":"foreign@example.org"}},
    "browser_specific_settings":{"gecko":{"strict_min_version":"110.0"}},
    "browser_action":{"default_popup":"popup.html","browser_style":true},
    "commands":{"_execute_browser_action":{"suggested_key":{"default":"Alt+Shift+P"}}},
    "options_page":"popup.html",
    "sandbox":{"pages":["preview.html"],"content_security_policy":"sandbox allow-scripts; script-src 'self'"},
    "permissions":["menus","storage","https://one.example/*"],
    "optional_permissions":["https://two.example/*","bookmarks","notAnAPI"],
    "web_accessible_resources":["images/*"],
    "content_security_policy":"script-src 'self'; object-src 'self'",
    "background":{"scripts":["/one.js","lib/two.js"],"persistent":false}
  })");
  Write("popup.html", "<!doctype html>");
  Write("preview.html", "<!doctype html>");
  Write("one.js", "globalThis.value = 1;");
  Write("lib/two.js", "browser.storage.local.set({value});");
  Write("aux-background-worker.js", "existing source");
  ASSERT_NO_FATAL_FAILURE(Load());
  EXPECT_FALSE(manifest_.contains("browser_specific_settings"));
  EXPECT_FALSE(manifest_.contains("applications"));
  EXPECT_FALSE(manifest_.contains("key"));
  EXPECT_FALSE(manifest_.contains("update_url"));
  EXPECT_FALSE(manifest_.contains("browser_action"));
  EXPECT_EQ(
      *manifest_.FindStringByDottedPath("content_security_policy.sandbox"),
      "sandbox allow-scripts; script-src 'self'");
  EXPECT_FALSE(manifest_.FindByDottedPath("sandbox.content_security_policy"));
  EXPECT_TRUE(manifest_.FindStringByDottedPath("action.default_popup"));
  EXPECT_TRUE(manifest_.FindDictByDottedPath("commands._execute_action"));
  EXPECT_EQ(manifest_.FindBoolByDottedPath("options_ui.open_in_tab"), true);
  EXPECT_TRUE(manifest_.FindStringByDottedPath(
      "content_security_policy.extension_pages"));
  EXPECT_EQ(*manifest_.FindList("permissions"),
            base::ListValue().Append("contextMenus").Append("storage"));
  EXPECT_EQ(*manifest_.FindList("host_permissions"),
            base::ListValue().Append("https://one.example/*"));
  EXPECT_EQ(*manifest_.FindList("optional_host_permissions"),
            base::ListValue().Append("https://two.example/*"));
  EXPECT_EQ(*manifest_.FindList("optional_permissions"),
            base::ListValue().Append("bookmarks"));
  const auto& entry =
      manifest_.FindList("web_accessible_resources")->front().GetDict();
  EXPECT_EQ(*entry.FindList("resources"), base::ListValue().Append("images/*"));
  EXPECT_EQ(*entry.FindList("matches"), base::ListValue().Append("<all_urls>"));
  EXPECT_EQ(Read("aux-background-worker.js"), "existing source");
  EXPECT_EQ(Read("lib/two.js"), "browser.storage.local.set({value});");
  EXPECT_EQ(
      Read(*manifest_.FindStringByDottedPath("background.service_worker")),
      "importScripts(\"/one.js\", \"/lib/two.js\");\n");
}

TEST_F(AuxWebExtensionManifestTest, ModulesSidebarAndLocales) {
  Write("manifest.json", R"({
    "manifest_version":3, "name":"__MSG_title__", "version":"2",
    "default_locale":"en-US",
    "background":{"type":"module","scripts":["lib/first script.js","two.js"]},
    "sidebar_action":{"default_panel":"sidebar.html"},
    "page_action":{"default_title":"Open"},
    "options_ui":{"page":"sidebar.html","browser_style":false},
    "optional_permissions":["*://example.org/*"],
    "host_permissions":["https://example.net/*"],
    "web_accessible_resources":[{"resources":["images/*"],"matches":["https://example.org/*"]}]
  })");
  Write("_locales/en-US/messages.json", R"({"title":{"message":"Sample"}})");
  Write("_locales/pt-BR/messages.json", R"({"title":{"message":"Exemplo"}})");
  Write("sidebar.html", "<!doctype html>");
  Write("lib/first script.js", "export const first = 1;");
  Write("two.js", "export const second = 2;");
  ASSERT_NO_FATAL_FAILURE(Load());
  EXPECT_EQ(*manifest_.FindString("default_locale"), "en_US");
  EXPECT_TRUE(
      base::PathExists(root().AppendASCII("_locales/pt_BR/messages.json")));
  EXPECT_TRUE(manifest_.FindStringByDottedPath("side_panel.default_path"));
  EXPECT_EQ(*manifest_.FindList("permissions"),
            base::ListValue().Append("sidePanel"));
  EXPECT_TRUE(manifest_.FindDict("action"));
  EXPECT_FALSE(manifest_.FindByDottedPath("options_ui.browser_style"));
  EXPECT_EQ(*manifest_.FindStringByDottedPath("background.type"), "module");
  EXPECT_EQ(
      Read(*manifest_.FindStringByDottedPath("background.service_worker")),
      "import \"/lib/first%20script.js\";\nimport \"/two.js\";\n");
  const auto& entry =
      manifest_.FindList("web_accessible_resources")->front().GetDict();
  EXPECT_EQ(*entry.FindList("matches"),
            base::ListValue().Append("https://example.org/*"));
  EXPECT_EQ(*manifest_.FindList("host_permissions"),
            base::ListValue().Append("https://example.net/*"));
  EXPECT_EQ(*manifest_.FindList("optional_host_permissions"),
            base::ListValue().Append("*://example.org/*"));
}

TEST_F(AuxWebExtensionManifestTest,
       PreferPackagedWorkerAndKeepNativeMessaging) {
  Write("manifest.json", R"({
    "manifest_version":3, "name":"Dual", "version":"1",
    "permissions":["nativeMessaging"],
    "background":{"scripts":["unneeded.js"],"service_worker":"worker.js",
                  "preferred_environment":["document","service_worker"]},
    "content_scripts":[{"matches":["https://example.org/some/*"],"js":["inject.js"]}]
  })");
  Write("worker.js", "browser.runtime.onInstalled.addListener(() => {});");
  Write("inject.js", "void 0;");
  ASSERT_NO_FATAL_FAILURE(Load());
  EXPECT_EQ(*manifest_.FindList("permissions"),
            base::ListValue().Append("nativeMessaging"));
  EXPECT_FALSE(manifest_.contains("host_permissions"));
  EXPECT_EQ(*manifest_.FindDict("background"),
            base::DictValue().Set("service_worker", "worker.js"));
  EXPECT_FALSE(
      base::PathExists(root().AppendASCII("aux-background-worker.js")));
  auto original = Read("manifest.json");
  ASSERT_NO_FATAL_FAILURE(Load());
  EXPECT_EQ(Read("manifest.json"), original);
}

TEST_F(AuxWebExtensionManifestTest,
       RejectIncompatibleRequirementsWithoutWidening) {
  for (
      const auto* field : {
          R"("background":{"scripts":["https://example.org/a.js"]})",
          R"("background":{"scripts":["../outside.js"]})",
          R"("background":{"scripts":["missing.js"]})",
          R"("background":{"page":"background.html"})",
          R"("background":{"persistent":true,"scripts":["a.js"]})",
          R"("permissions":["webRequestBlocking"])",
          R"("permissions":["contextualIdentities"])",
          R"("permissions":["declarativeWebRequest"])",
          R"("host_permissions":["storage"])",
          R"("web_accessible_resources":["asset.png"])",
          R"("web_accessible_resources":[{"resources":["*"],"matches":["https://example.org/private/*"]}])",
          R"("page_action":{"show_matches":["https://example.org/*"]})",
          R"("browser_action":{},"page_action":{})",
          R"("optional_permissions":["sidePanel"],"sidebar_action":{"default_panel":"panel.html"})",
      }) {
    SCOPED_TRACE(field);
    auto original = base::StrCat(
        {R"({"manifest_version":3,"version":"1","name":"Test",)", field, "}"});
    Write("manifest.json", original);
    auto result = PrepareAuxWebExtension(root());
    ASSERT_FALSE(result.has_value());
    EXPECT_FALSE(result.error().empty());
    EXPECT_EQ(Read("manifest.json"), original);
  }
}

TEST_F(AuxWebExtensionManifestTest, RejectConflictingCatalogs) {
  Write("manifest.json", R"({"manifest_version":3,"default_locale":"en-US"})");
  Write("_locales/en-US/messages.json", "{}");
  Write("_locales/en_US/messages.json", "{}");
  auto result = PrepareAuxWebExtension(root());
  ASSERT_FALSE(result.has_value());
  EXPECT_NE(result.error().find("Duplicate locale"), std::string::npos);
}

}  // namespace
}  // namespace extensions
