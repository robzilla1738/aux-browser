// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/ui/webui/extensions/aux_extension_import.h"

#import <Foundation/Foundation.h>
#include <fcntl.h>
#include <sys/stat.h>

#include <algorithm>
#include <utility>

#include "base/base64.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/functional/bind.h"
#include "base/memory/ref_counted_delete_on_sequence.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/extensions/api/developer_private/aux_web_extension_manifest.h"
#include "chrome/browser/extensions/extension_install_prompt.h"
#include "chrome/browser/extensions/extension_management.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/select_file_policy/chrome_select_file_policy.h"
#include "components/crx_file/id_util.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_ui.h"
#include "crypto/keypair.h"
#include "extensions/browser/crx_installer.h"
#include "extensions/browser/extension_file_task_runner.h"
#include "extensions/browser/install/crx_install_error.h"
#include "extensions/browser/zipfile_installer.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "ui/shell_dialogs/select_file_dialog.h"
#include "ui/shell_dialogs/selected_file_info.h"

namespace extensions {
namespace {

using Path = base::FilePath;

// Only the open panel supplies a path. The renderer can select among the
// returned bundle entries by ordinal, but cannot nominate another file.
std::vector<Path> FindSafariExtensions(const Path& path) {
  std::vector<Path> candidates;
  if (path.MatchesExtension(".appex")) {
    candidates.push_back(path);
  } else {
    const Path plugins = path.AppendASCII("Contents/PlugIns");
    if (base::IsLink(path.AppendASCII("Contents")) || base::IsLink(plugins)) {
      return {};
    }
    base::FileEnumerator iter(plugins, false,
                              base::FileEnumerator::DIRECTORIES |
                                  base::FileEnumerator::SHOW_SYM_LINKS,
                              "*.appex");
    for (auto next = iter.Next(); !next.empty(); next = iter.Next()) {
      candidates.push_back(next);
    }
  }
  std::vector<Path> results;
  for (const auto& candidate : candidates) {
    const Path contents = candidate.AppendASCII("Contents");
    const Path plist = contents.AppendASCII("Info.plist");
    if (base::IsLink(candidate) || base::IsLink(contents) ||
        base::IsLink(plist)) {
      continue;
    }
    NSURL* url =
        [NSURL fileURLWithFileSystemRepresentation:plist.value().c_str()
                                       isDirectory:NO
                                     relativeToURL:nil];
    NSDictionary* info = [NSDictionary dictionaryWithContentsOfURL:url
                                                             error:nil];
    id extension = info[@"NSExtension"];
    if (![extension isKindOfClass:[NSDictionary class]] ||
        ![extension[@"NSExtensionPointIdentifier"]
            isEqual:@"com.apple.Safari.web-extension"]) {
      continue;
    }
    const Path resources = contents.AppendASCII("Resources");
    if (!base::IsLink(resources) &&
        base::PathExists(resources.AppendASCII("manifest.json"))) {
      results.push_back(resources);
    }
  }
  std::ranges::sort(results);
  return results;
}

// Do not follow aliases into the containing app, load its bundle, or import
// executable code from Contents/MacOS. Copy the web resources as data only.
bool CopyResources(const Path& source, const Path& destination) {
  base::FileEnumerator iter(
      source, true,
      base::FileEnumerator::FILES | base::FileEnumerator::DIRECTORIES |
          base::FileEnumerator::SHOW_SYM_LINKS,
      {}, base::FileEnumerator::FolderSearchPolicy::MATCH_ONLY,
      base::FileEnumerator::ErrorPolicy::STOP_ENUMERATION);
  for (auto next = iter.Next(); !next.empty(); next = iter.Next()) {
    Path target(destination);
    if (!source.AppendRelativePath(next, &target) || base::IsLink(next)) {
      return false;
    }
    if (iter.GetInfo().IsDirectory()) {
      if (!base::CreateDirectory(target)) {
        return false;
      }
      continue;
    }
    base::File input(open(next.value().c_str(),
                          O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK | O_CLOEXEC));
    struct stat st;
    if (!input.IsValid() || fstat(input.GetPlatformFile(), &st) ||
        !S_ISREG(st.st_mode)) {
      return false;
    }
    base::File output(target, base::File::FLAG_CREATE | base::File::FLAG_WRITE);
    if (!output.IsValid() || !base::CopyFileContents(input, output)) {
      return false;
    }
  }
  return iter.GetError() == base::File::FILE_OK;
}

// File work and cleanup survive cancellation, including tab destruction while
// the sandboxed unzip service is still writing out an XPI.
class Package : public base::RefCountedDeleteOnSequence<Package> {
 public:
  explicit Package(scoped_refptr<base::SequencedTaskRunner> runner)
      : base::RefCountedDeleteOnSequence<Package>(std::move(runner)) {}
  bool Create() { return directory_.CreateUniqueTempDir(); }
  const Path& root() const { return directory_.GetPath(); }
  std::string Prepare(Path safari_resources) {
    if (!safari_resources.empty() && !CopyResources(safari_resources, root())) {
      return "Couldn’t copy Safari web resources. Check that the bundle is "
             "readable and contains no symbolic links.";
    }
    auto parsed = PrepareAuxWebExtension(root());
    if (!parsed.has_value()) {
      return parsed.error();
    }
    // An imported manifest cannot choose an existing store/companion ID.
    // A private copy gets a fresh local identity. No private key is retained.
    auto key =
        crypto::keypair::PrivateKey::GenerateEcP256().ToSubjectPublicKeyInfo();
    id = crx_file::id_util::GenerateId(key);
    public_key = base::Base64Encode(key);
    return {};
  }
  std::string id;
  std::string public_key;

 private:
  friend class base::RefCountedDeleteOnSequence<Package>;
  friend class base::DeleteHelper<Package>;
  ~Package() = default;
  base::ScopedTempDir directory_;
};

class ImportHandler final : public mojom::LocalExtensionImporter,
                            public ui::SelectFileDialog::Listener {
 public:
  ImportHandler(content::WebUI* web_ui,
                mojo::PendingReceiver<mojom::LocalExtensionImporter> receiver)
      : ui_(web_ui), receiver_(this, std::move(receiver)) {}
  ~ImportHandler() override {
    if (dialog_) {
      dialog_->ListenerDestroyed();
    }
  }

 private:
  void Pick(int32_t selection, PickCallback callback) override {
    if (request_) {
      std::move(callback).Run(false, {}, "An import is already in progress.");
      return;
    }
    request_ = std::move(callback);
    auto* contents = ui_->GetWebContents();
    auto* profile = Profile::FromWebUI(ui_);
    if (!contents->HasRecentInteraction() ||
        ExtensionManagementFactory::GetForBrowserContext(profile)
            ->BlocklistedByDefault()) {
      Finish("Extension installation is unavailable here.");
      return;
    }
    if (selection >= 0) {
      if (static_cast<size_t>(selection) >= choices_.size()) {
        Finish("Choose the Safari app again.");
        return;
      }
      Path selected = choices_[selection];
      choices_.clear();
      Begin(std::move(selected));
      return;
    }
    choices_.clear();
    dialog_ = ui::SelectFileDialog::Create(
        this, std::make_unique<ChromeSelectFilePolicy>(contents));
    ui::SelectFileDialog::FileTypeInfo types;
    types.extensions = {{"xpi", "app", "appex", "zip", "crx"}};
    types.extension_description_overrides = {u"Web extensions"};
    types.include_all_files = false;
    dialog_->SelectFile(ui::SelectFileDialog::SELECT_OPEN_FILE,
                        u"Import a Chrome, Firefox or Safari web extension", {},
                        &types, 1, {}, contents->GetTopLevelNativeWindow());
  }
  void FileSelectionCanceled() override {
    dialog_.reset();
    Finish({}, false);
  }
  void FileSelected(const ui::SelectedFileInfo& file, int index) override {
    dialog_.reset();
    const Path path = file.path();
    if (path.MatchesExtension(".crx")) {
      Installer()->InstallCrx(path);
    } else if (path.MatchesExtension(".xpi") || path.MatchesExtension(".zip")) {
      Begin({}, path);
    } else if (path.MatchesExtension(".app") ||
               path.MatchesExtension(".appex")) {
      runner_->PostTaskAndReplyWithResult(
          FROM_HERE, base::BindOnce(&FindSafariExtensions, path),
          base::BindOnce(&ImportHandler::Choose, weak_.GetWeakPtr()));
    } else {
      Finish("Choose a Firefox XPI, Safari app or web extension, Chrome CRX or "
             "ZIP.");
    }
  }

  void Choose(std::vector<Path> options) {
    if (options.empty()) {
      Finish("No Safari Web Extension found. Native Safari app extensions and "
             "content blockers use a different format.");
    } else if (options.size() == 1) {
      Begin(options.front());
    } else {
      choices_ = std::move(options);
      std::vector<std::string> labels;
      for (const Path& resources : choices_) {
        labels.push_back(resources.DirName()
                             .DirName()
                             .BaseName()
                             .RemoveExtension()
                             .AsUTF8Unsafe());
      }
      std::move(request_).Run(false, labels, {});
    }
  }
  void Begin(Path resources, Path archive = {}) {
    auto package = base::MakeRefCounted<Package>(runner_);
    runner_->PostTaskAndReplyWithResult(
        FROM_HERE, base::BindOnce(&Package::Create, package),
        base::BindOnce(&ImportHandler::Created, weak_.GetWeakPtr(), package,
                       std::move(resources), std::move(archive)));
  }
  void Created(scoped_refptr<Package> package,
               Path resources,
               Path archive,
               bool ok) {
    if (!ok) {
      Finish("Aux couldn’t create a temporary extension folder.");
    } else if (archive.empty()) {
      Prepare(package, resources);
    } else {
      ZipFileInstaller::Create(
          runner_, base::BindOnce(&ImportHandler::Extracted, weak_.GetWeakPtr(),
                                  package))
          ->LoadFromZipFileInDir(archive, package->root());
    }
  }
  void Extracted(scoped_refptr<Package> package,
                 const Path&,
                 const Path& dir,
                 const std::string& error) {
    if (!error.empty() || dir != package->root()) {
      Finish(error.empty() ? "This archive needs a manifest.json at its root."
                           : error);
      return;
    }
    Prepare(package, {});
  }
  void Prepare(scoped_refptr<Package> package, Path resources) {
    runner_->PostTaskAndReplyWithResult(
        FROM_HERE, base::BindOnce(&Package::Prepare, package, resources),
        base::BindOnce(&ImportHandler::Prepared, weak_.GetWeakPtr(), package));
  }
  void Prepared(scoped_refptr<Package> package, std::string error) {
    if (!error.empty()) {
      Finish(error);
      return;
    }
    Installer(package)->InstallUnpackedCrx(package->id, package->public_key,
                                           package->root());
  }
  scoped_refptr<CrxInstaller> Installer(
      scoped_refptr<Package> package = nullptr) {
    auto* contents = ui_->GetWebContents();
    auto prompt = std::make_unique<ExtensionInstallPrompt>(
        contents, std::make_unique<InstallPromptData>(
                      InstallPromptData::UNSET_PROMPT_TYPE));
    auto installer =
        CrxInstaller::Create(contents->GetBrowserContext(), std::move(prompt));
    installer->set_error_on_unsupported_requirements(true);
    installer->set_off_store_install_allow_reason(
        CrxInstaller::OffStoreInstallAllowedFromSettingsPage);
    installer->set_install_immediately(true);
    installer->set_delete_source(false);
    installer->AddInstallerCallback(base::BindOnce(
        &ImportHandler::Installed, weak_.GetWeakPtr(), std::move(package)));
    return installer;
  }
  void Installed(scoped_refptr<Package>,
                 const std::optional<CrxInstallError>& error) {
    if (!error) {
      Finish({});
    } else if (error->type() !=
                   CrxInstallErrorType::SANDBOXED_UNPACKER_FAILURE &&
               (error->detail() == CrxInstallErrorDetail::USER_CANCELED ||
                error->detail() == CrxInstallErrorDetail::USER_ABORTED)) {
      Finish({}, false);
    } else {
      Finish(error->message().empty() ? "This extension couldn’t be installed."
                                      : base::UTF16ToUTF8(error->message()));
    }
  }
  void Finish(std::string error, bool installed = true) {
    std::move(request_).Run(error.empty() && installed, {}, error);
  }
  const raw_ptr<content::WebUI> ui_;
  mojo::Receiver<mojom::LocalExtensionImporter> receiver_;
  scoped_refptr<base::SequencedTaskRunner> runner_ =
      GetExtensionFileTaskRunner();
  scoped_refptr<ui::SelectFileDialog> dialog_;
  PickCallback request_;
  std::vector<Path> choices_;
  base::WeakPtrFactory<ImportHandler> weak_{this};
};
}  // namespace

std::unique_ptr<mojom::LocalExtensionImporter> CreateAuxExtensionImportHandler(
    content::WebUI* web_ui,
    mojo::PendingReceiver<mojom::LocalExtensionImporter> receiver) {
  return std::make_unique<ImportHandler>(web_ui, std::move(receiver));
}
}  // namespace extensions
