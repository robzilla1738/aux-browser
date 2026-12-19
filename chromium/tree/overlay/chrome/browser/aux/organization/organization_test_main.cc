// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "base/check.h"
#include "base/base_paths.h"
#include "base/files/file_path.h"
#include "base/path_service.h"
#include "base/test/test_suite.h"
#include "ui/base/resource/resource_bundle.h"

namespace {
class OrganizationTestSuite : public base::TestSuite {
 public:
  OrganizationTestSuite(int argc, char** argv) : base::TestSuite(argc, argv) {}
 protected:
  void Initialize() override {
    base::TestSuite::Initialize();
    base::FilePath directory;
    CHECK(base::PathService::Get(base::DIR_EXE, &directory));
    ui::ResourceBundle::InitSharedInstanceWithPakPath(
        directory.AppendASCII("gen/components/strings/components_strings_en-US.pak"));
  }
  void Shutdown() override {
    ui::ResourceBundle::CleanupSharedInstance();
    base::TestSuite::Shutdown();
  }
};
}
int main(int argc, char** argv) { return OrganizationTestSuite(argc, argv).Run(); }
