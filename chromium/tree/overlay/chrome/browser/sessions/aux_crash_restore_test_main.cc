// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
//
// aux_crash_restore_unittests' main: run_all_unittests.cc with ChromeUnitTestSuite's
// setup minus GL. ChromeUnitTestSuite::InitializeProviders starts software GL
// (SwANGLE over SwiftShader Vulkan), which can't initialize in this build's output,
// and these tests draw nothing.

#include <memory>
#include <optional>

#include "base/auto_reset.h"
#include "base/functional/bind.h"
#include "base/memory/discardable_memory_allocator.h"
#include "base/power_monitor/power_monitor.h"
#include "base/test/launcher/unit_test_launcher.h"
#include "base/test/test_discardable_memory_allocator.h"
#include "base/test/test_io_thread.h"
#include "base/threading/platform_thread.h"
#include "chrome/browser/apps/app_service/app_service_proxy_factory.h"
#include "chrome/browser/apps/app_service/publishers/publisher_host_factory_impl.h"
#include "chrome/browser/chrome_content_browser_client.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "chrome/common/chrome_content_client.h"
#include "chrome/common/chrome_paths.h"
#include "chrome/test/base/chrome_test_suite.h"
#include "chrome/test/base/chrome_unit_test_suite.h"
#include "chrome/test/base/testing_browser_process.h"
#include "chrome/utility/chrome_content_utility_client.h"
#include "components/component_updater/component_updater_paths.h"
#include "content/public/common/content_paths.h"
#include "content/public/test/unittest_test_suite.h"
#include "extensions/buildflags/buildflags.h"
#include "mojo/core/embedder/scoped_ipc_support.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "ui/base/idle/idle.h"
#include "ui/base/idle/scoped_set_idle_state.h"
#include "ui/base/resource/resource_bundle.h"
#include "ui/base/ui_base_paths.h"

#if BUILDFLAG(ENABLE_EXTENSIONS_CORE)
#include "chrome/common/scoped_chrome_extensions_client.h"
#endif
#if BUILDFLAG(ENABLE_EXTENSIONS)
#include "extensions/common/extension_paths.h"
#endif

namespace {

// Per test, what ChromeUnitTestSuite's listener does for a profile: an active
// user, a TestingBrowserProcess and the App Service publisher factory, then a
// clean teardown.
class BrowserProcessPerTest : public testing::EmptyTestEventListener {
 public:
  void OnTestStart(const testing::TestInfo& test_info) override {
    idle_state_.emplace(ui::IDLE_STATE_ACTIVE);
    TestingBrowserProcess::CreateInstance();
    publisher_host_factory_.emplace(
        apps::AppServiceProxyFactory::GetInstance()->SetPublisherHostFactory(
            std::make_unique<apps::PublisherHostFactoryImpl>()));
  }

  void OnTestEnd(const testing::TestInfo& test_info) override {
    TestingBrowserProcess::TearDownAndDeleteInstance();
    base::PowerMonitor::GetInstance()->ShutdownForTesting();
    browser_shutdown::ResetShutdownGlobalsForTesting();
    publisher_host_factory_.reset();
    idle_state_.reset();
  }

 private:
  std::optional<base::AutoReset<std::unique_ptr<apps::PublisherHostFactory>>>
      publisher_host_factory_;
  std::optional<ui::ScopedSetIdleState> idle_state_;
};

class AuxCrashRestoreTestSuite : public ChromeTestSuite {
 public:
  AuxCrashRestoreTestSuite(int argc, char** argv)
      : ChromeTestSuite(argc, argv) {}

 protected:
  void Initialize() override {
    testing::UnitTest::GetInstance()->listeners().Append(
        new BrowserProcessPerTest);
    {
      ChromeContentClient content_client;
      RegisterContentSchemes(&content_client);
    }
#if BUILDFLAG(ENABLE_EXTENSIONS_CORE)
    extensions_client_ =
        std::make_unique<extensions::ScopedChromeExtensionsClient>();
#endif
    chrome::RegisterPathProvider();
    content::RegisterPathProvider();
    ui::RegisterPathProvider();
    component_updater::RegisterPathProvider(chrome::DIR_COMPONENTS,
                                            chrome::DIR_USER_DATA);
#if BUILDFLAG(ENABLE_EXTENSIONS)
    extensions::RegisterPathProvider();
#endif
    ChromeTestSuite::Initialize();
    ChromeUnitTestSuite::InitializeResourceBundle();
    base::DiscardableMemoryAllocator::SetInstance(
        &discardable_memory_allocator_);
  }

  void Shutdown() override {
#if BUILDFLAG(ENABLE_EXTENSIONS_CORE)
    extensions_client_.reset();
#endif
    ui::ResourceBundle::CleanupSharedInstance();
    ChromeTestSuite::Shutdown();
  }

 private:
  base::TestDiscardableMemoryAllocator discardable_memory_allocator_;
#if BUILDFLAG(ENABLE_EXTENSIONS_CORE)
  std::unique_ptr<extensions::ScopedChromeExtensionsClient> extensions_client_;
#endif
};

// As run_all_unittests.cc: production Network Service code doesn't work in
// unit tests.
class ChromeContentBrowserClientWithoutNetworkServiceInitialization
    : public ChromeContentBrowserClient {
 public:
  void OnNetworkServiceCreated(
      network::mojom::NetworkService* network_service) override {}
};

std::unique_ptr<content::UnitTestTestSuite::ContentClients>
CreateContentClients() {
  auto clients = std::make_unique<content::UnitTestTestSuite::ContentClients>();
  clients->content_client = std::make_unique<ChromeContentClient>();
  clients->content_browser_client = std::make_unique<
      ChromeContentBrowserClientWithoutNetworkServiceInitialization>();
  clients->content_utility_client =
      std::make_unique<ChromeContentUtilityClient>();
  return clients;
}

}  // namespace

int main(int argc, char** argv) {
  base::PlatformThread::SetName("MainThread");
  content::UnitTestTestSuite test_suite(
      new AuxCrashRestoreTestSuite(argc, argv),
      base::BindRepeating(CreateContentClients));
  base::TestIOThread test_io_thread(base::TestIOThread::kAutoStart);
  mojo::core::ScopedIPCSupport ipc_support(
      test_io_thread.task_runner(),
      mojo::core::ScopedIPCSupport::ShutdownPolicy::FAST);
  return base::LaunchUnitTests(argc, argv,
                               base::BindOnce(&content::UnitTestTestSuite::Run,
                                              base::Unretained(&test_suite)));
}
