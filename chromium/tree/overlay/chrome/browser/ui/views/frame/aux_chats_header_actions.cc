// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/frame/aux_chats_header_actions.h"

#include <memory>
#include <utility>

#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "chrome/browser/aux/agent_extension_pages.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_action_menu.h"
#include "chrome/browser/ui/views/frame/aux_bookmark_confirmation.h"
#include "chrome/browser/ui/views/frame/aux_chat_navigation.h"
#include "chrome/browser/ui/views/frame/aux_chats_transport.h"
#include "chrome/grit/generated_resources.h"
#include "extensions/browser/extension_registry.h"
#include "ui/base/base_window.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/base/window_open_disposition.h"
#include "ui/events/event.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"

namespace aux {
namespace {

enum Command {
  kMarkRead = 2100,
  kArchive = 2101,
  kShowChats = 2102,
};

using l10n_util::GetStringUTF16;

}  // namespace

AuxChatsHeaderActions::AuxChatsHeaderActions(BrowserWindowInterface& browser,
                                             AuxChatsTransport& transport)
    : browser_(browser.GetWeakPtr()),
      profile_(browser.GetProfile()->GetWeakPtr()),
      transport_(&transport) {}

AuxChatsHeaderActions::~AuxChatsHeaderActions() {
  Retire();
}

void AuxChatsHeaderActions::Retire() {
  retired_ = true;
  weak_.InvalidateWeakPtrs();
  runner_.reset();
  model_.reset();
  transport_ = nullptr;
}

bool AuxChatsHeaderActions::ScopeCurrent() const {
  return !retired_ && profile_ && browser_ &&
         profile_.get() == browser_->GetProfile();
}

void AuxChatsHeaderActions::ShowContext(views::View* anchor,
                                        const ui::MouseEvent& event) {
  if (!ScopeCurrent() || !anchor || !anchor->GetWidget()) {
    return;
  }
  ++generation_;
  command_ = 0;
  runner_.reset();
  model_ = std::make_unique<ui::SimpleMenuModel>(this);
  model_->AddItem(kMarkRead, GetStringUTF16(IDS_AUX_CHATS_MARK_ALL_READ));
  model_->AddItem(kArchive, GetStringUTF16(IDS_AUX_CHATS_ARCHIVE_ALL));
  model_->AddSeparator(ui::NORMAL_SEPARATOR);
  model_->AddItem(kShowChats, GetStringUTF16(IDS_AUX_CHATS_SHOW_ALL));

  // A native menu can call back while unwinding. Destroy the runner only
  // after the menu has closed, and only if this is still the same menu.
  runner_ = std::make_unique<ActionMenu>(
      model_.get(),
      base::BindRepeating(
          [](base::WeakPtr<AuxChatsHeaderActions> owner, uint64_t generation) {
            base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
                FROM_HERE, base::BindOnce(
                               &AuxChatsHeaderActions::OnMenuClosedForGeneration,
                               owner, generation));
          },
          weak_.GetWeakPtr(), generation_));
  const auto point = views::View::ConvertPointToScreen(anchor, event.location());
  runner_->Run(anchor->GetWidget(), gfx::Rect(point, gfx::Size()),
               ui::mojom::MenuSourceType::kMouse);
}

bool AuxChatsHeaderActions::IsCommandIdEnabled(int command) const {
  return ScopeCurrent() &&
         (command == kMarkRead || command == kArchive || command == kShowChats);
}

void AuxChatsHeaderActions::ExecuteCommand(int command, int event_flags) {
  if (IsCommandIdEnabled(command)) {
    command_ = command;
  }
}

void AuxChatsHeaderActions::OnMenuClosedForGeneration(uint64_t generation) {
  if (generation != generation_) {
    return;
  }
  runner_.reset();
  model_.reset();
  const int selected = std::exchange(command_, 0);
  if (IsCommandIdEnabled(selected)) {
    RunCommand(selected);
  }
}

void AuxChatsHeaderActions::RunCommand(int command) {
  using Action = AuxChatsTransport::BulkAction;
  switch (command) {
    case kMarkRead:
      transport_->PerformBulkAction(Action::kMarkAllRead, base::DoNothing());
      break;
    case kArchive:
      ShowAuxNativeConfirmation(
          browser_->GetWindow()->GetNativeWindow(),
          GetStringUTF16(IDS_AUX_CHATS_ARCHIVE_ALL_TITLE),
          GetStringUTF16(IDS_AUX_CHATS_ARCHIVE_ALL_BODY),
          GetStringUTF16(IDS_AUX_ARCHIVE), GetStringUTF16(IDS_AUX_CANCEL),
          base::BindOnce(
              [](base::WeakPtr<AuxChatsHeaderActions> owner, bool accepted) {
                if (accepted && owner && owner->ScopeCurrent()) {
                  owner->transport_->PerformBulkAction(Action::kArchiveAllChats,
                                                       base::DoNothing());
                }
              },
              weak_.GetWeakPtr()));
      break;
    case kShowChats: {
      using Registry = extensions::ExtensionRegistry;
      Registry* registry = Registry::Get(profile_.get());
      if (!registry ||
          !registry->GetExtensionById(kAgentExtensionId, Registry::EVERYTHING)) {
        return;
      }
      const int account = ChatAccountForProfile(*profile_);
      const GURL chats(base::StrCat({"chrome-extension://", kAgentExtensionId,
                                     "/main.html#/u/", base::NumberToString(account),
                                     "/tasks"}));
      browser_->OpenGURL(chats, WindowOpenDisposition::kNewForegroundTab);
      break;
    }
  }
}

}  // namespace aux
