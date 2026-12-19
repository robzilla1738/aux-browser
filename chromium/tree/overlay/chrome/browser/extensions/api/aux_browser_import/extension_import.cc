// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_browser_import/extension_import.h"

#include <set>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/memory/raw_ptr.h"
#include "base/scoped_observation.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/profiles/profile.h"
#include "extensions/browser/disable_reason.h"
#include "extensions/browser/extension_prefs.h"
#include "extensions/browser/extension_registrar.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/extension_registry_observer.h"
#include "extensions/browser/extensions_browser_client.h"
#include "extensions/browser/pending_extension_manager.h"
#include "extensions/common/extension.h"
#include "url/gurl.h"

namespace aux_import {
namespace {

bool AllowImportedExtension(const extensions::Extension*,
                            content::BrowserContext*) {
  return true;
}

class ImportedExtensionObserver final
    : public extensions::ExtensionRegistryObserver {
 public:
  ImportedExtensionObserver(Profile* profile,
                            extensions::ExtensionRegistry* registry,
                            std::set<std::string> pending_ids)
      : profile_(profile), pending_ids_(std::move(pending_ids)) {
    observation_.Observe(registry);
  }

  void OnExtensionInstalled(content::BrowserContext* browser_context,
                            const extensions::Extension* extension,
                            bool is_update) override {
    if (browser_context != profile_ || !extension ||
        !pending_ids_.contains(extension->id())) {
      return;
    }
    auto* prefs = extensions::ExtensionPrefs::Get(browser_context);
    auto* registrar = extensions::ExtensionRegistrar::Get(browser_context);
    if (prefs && registrar &&
        prefs->HasDisableReason(
            extension->id(),
            extensions::disable_reason::DISABLE_PERMISSIONS_INCREASE)) {
      registrar->GrantPermissionsAndEnableExtension(*extension);
    }
  }

  void OnExtensionReady(content::BrowserContext* browser_context,
                        const extensions::Extension* extension) override {
    if (browser_context != profile_ || !extension ||
        pending_ids_.erase(extension->id()) == 0) {
      return;
    }
    if (auto* registrar = extensions::ExtensionRegistrar::Get(browser_context)) {
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE,
          base::BindOnce(&extensions::ExtensionRegistrar::ReloadExtension,
                         registrar->GetWeakPtr(), extension->id()));
    }
    if (pending_ids_.empty()) {
      delete this;
    }
  }

  void OnShutdown(extensions::ExtensionRegistry* registry) override {
    delete this;
  }

 private:
  raw_ptr<Profile> profile_;
  std::set<std::string> pending_ids_;
  base::ScopedObservation<extensions::ExtensionRegistry,
                          extensions::ExtensionRegistryObserver>
      observation_{this};
};

}  // namespace

void InstallChromiumExtensions(Profile* profile,
                               const base::ListValue& imports) {
  if (!profile) {
    return;
  }
  auto* pending = extensions::PendingExtensionManager::Get(profile);
  auto* registry = extensions::ExtensionRegistry::Get(profile);
  if (!pending || !registry) {
    return;
  }
  std::set<std::string> queued;
  for (const auto& entry : imports) {
    const auto* dict = entry.GetIfDict();
    if (!dict) {
      continue;
    }
    const auto* id = dict->FindString("id");
    const auto* update_url = dict->FindString("updateUrl");
    if (!id || !update_url) {
      continue;
    }
    if (pending->AddFromExtensionImport(*id, GURL(*update_url),
                                        &AllowImportedExtension)) {
      queued.insert(*id);
    }
  }
  if (queued.empty()) {
    return;
  }
  new ImportedExtensionObserver(profile, registry, std::move(queued));
  if (auto* client = extensions::ExtensionsBrowserClient::Get()) {
    client->UpdateCheckIfEnabled(profile);
  }
}

}  // namespace aux_import
