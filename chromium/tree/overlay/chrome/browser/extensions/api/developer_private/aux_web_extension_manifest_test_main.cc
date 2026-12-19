// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "base/base_paths.h"
#include "base/path_service.h"
#include "base/test/test_suite.h"
#include "chrome/common/extensions/chrome_extensions_client.h"
#include "extensions/common/constants.h"
#include "extensions/common/extensions_client.h"
#include "ui/base/resource/resource_bundle.h"
#include "url/url_util.h"

namespace {

// Register the same extension scheme and Chrome manifest handlers as the
// browser without spinning up a browser process or reading a profile.
class ManifestTestSuite : public base::TestSuite {
 public:
  using base::TestSuite::TestSuite;

 private:
  void Initialize() override {
    base::TestSuite::Initialize();
    // Content script validation formats a localized diagnostic even when
    // the source is valid. Use this build's resources, never the installed app.
    ui::ResourceBundle::InitSharedInstanceWithPakPath(
        base::PathService::CheckedGet(base::DIR_EXE)
            .AppendASCII(
                "Aux.app/Contents/Frameworks/Aux Framework.framework/Resources/"
                "en.lproj/locale.pak"));
    url::AddStandardScheme(extensions::kExtensionScheme, url::SCHEME_WITH_HOST);
    extensions::ExtensionsClient::Set(&client_);
  }

  void Shutdown() override {
    extensions::ExtensionsClient::Set(nullptr);
    ui::ResourceBundle::CleanupSharedInstance();
    base::TestSuite::Shutdown();
  }

  url::ScopedSchemeRegistryForTests schemes_;
  extensions::ChromeExtensionsClient client_;
};

}  // namespace

int main(int argc, char** argv) {
  return ManifestTestSuite(argc, argv).Run();
}
