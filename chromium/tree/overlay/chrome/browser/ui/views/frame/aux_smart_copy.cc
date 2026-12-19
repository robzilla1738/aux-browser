// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_smart_copy.h"

#include <memory>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/browser_commands.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/toasts/api/toast_id.h"
#include "chrome/browser/ui/toasts/toast_controller.h"
#include "chrome/browser/ui/views/frame/aux_clean_link.h"
#include "chrome/common/chrome_render_frame.mojom.h"
#include "chrome/grit/generated_resources.h"
#include "components/shared_highlighting/core/common/disabled_sites.h"
#include "components/shared_highlighting/core/common/fragment_directives_utils.h"
#include "components/shared_highlighting/core/common/shared_highlighting_features.h"
#include "content/public/browser/global_routing_id.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "mojo/public/cpp/bindings/associated_remote.h"
#include "mojo/public/cpp/bindings/callback_helpers.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "services/service_manager/public/cpp/interface_provider.h"
#include "third_party/blink/public/common/associated_interfaces/associated_interface_provider.h"
#include "third_party/blink/public/mojom/link_to_text/link_to_text.mojom.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "ui/base/l10n/l10n_util.h"
#include "url/gurl.h"

namespace aux {
namespace {

using smart_copy::PageCopy;
using smart_copy::TableFormat;

void ShowCopied(BrowserWindowInterface* browser, std::u16string body) {
  ToastController* toasts = browser ? ToastController::From(browser) : nullptr;
  if (!toasts) {
    return;
  }
  ToastParams params(ToastId::kAuxCopied);
  params.body_string_override = std::move(body);
  toasts->MaybeShowToast(std::move(params));
}

void WriteText(const std::string& text) {
  ui::ScopedClipboardWriter writer(ui::ClipboardBuffer::kCopyPaste);
  writer.WriteText(base::UTF8ToUTF16(text));
}

// Asks `frame` for what it shows (chrome/renderer/aux_copy_reader.cc). The
// remote rides along with its own reply; a frame that goes away answers
// nothing, which reads as nothing to copy.
void ReadPage(content::RenderFrameHost* frame,
              chrome::mojom::AuxCopySource source,
              base::OnceCallback<void(PageCopy)> done) {
  auto renderer = std::make_unique<
      mojo::AssociatedRemote<chrome::mojom::ChromeRenderFrame>>();
  frame->GetRemoteAssociatedInterfaces()->GetInterface(renderer.get());
  chrome::mojom::ChromeRenderFrame* raw = renderer->get();
  raw->AuxReadForCopy(
      source,
      mojo::WrapCallbackWithDefaultInvokeIfNotRun(
          base::BindOnce(
              [](std::unique_ptr<mojo::AssociatedRemote<
                     chrome::mojom::ChromeRenderFrame>>,
                 base::OnceCallback<void(PageCopy)> done,
                 const std::string& json) {
                std::move(done).Run(smart_copy::ParsePageCopy(json));
              },
              std::move(renderer), std::move(done)),
          std::string()));
}

// The quote as Markdown for plain text and HTML for rich-text apps.
void WriteQuote(BrowserWindowInterface* browser,
                const std::string& text,
                const std::string& title,
                const GURL& link) {
  const smart_copy::Quote quote = smart_copy::QuoteWithLink(text, title, link);
  {
    ui::ScopedClipboardWriter writer(ui::ClipboardBuffer::kCopyPaste);
    writer.WriteText(base::UTF8ToUTF16(quote.markdown));
    writer.WriteHTML(base::UTF8ToUTF16(quote.html), link.spec());
  }
  ShowCopied(browser, l10n_util::GetStringUTF16(IDS_AUX_COPIED_QUOTE));
}

// A quote waits for its link to the text, at most as long as Chromium's own
// Copy Link to Highlight waits; past that it carries the page's clean link.
class QuoteCopy {
 public:
  QuoteCopy(base::WeakPtr<BrowserWindowInterface> browser,
            std::string text,
            std::string title,
            GURL page)
      : browser_(std::move(browser)),
        text_(std::move(text)),
        title_(std::move(title)),
        page_(std::move(page)) {}
  QuoteCopy(const QuoteCopy&) = delete;
  QuoteCopy& operator=(const QuoteCopy&) = delete;
  ~QuoteCopy() = default;

  void Start(content::RenderFrameHost* frame) {
    frame->GetRemoteInterfaces()->GetInterface(
        fragments_.BindNewPipeAndPassReceiver());
    fragments_.set_disconnect_handler(base::BindOnce(
        &QuoteCopy::Finish, base::Unretained(this), std::string()));
    fragments_->RequestSelectorForSelection(
        base::BindOnce(&QuoteCopy::OnSelector, base::Unretained(this)));
    timeout_.Start(
        FROM_HERE,
        base::Milliseconds(
            shared_highlighting::GetPreemptiveLinkGenTimeoutLengthMs()),
        base::BindOnce(&QuoteCopy::Finish, base::Unretained(this),
                       std::string()));
  }

 private:
  void OnSelector(const std::string& selector,
                  shared_highlighting::LinkGenerationError error,
                  shared_highlighting::LinkGenerationReadyStatus) {
    Finish(error == shared_highlighting::LinkGenerationError::kNone
               ? selector
               : std::string());
  }

  // Writes the quote and ends this copy.
  void Finish(std::string selector) {
    const GURL link =
        selector.empty()
            ? page_
            : shared_highlighting::AppendSelectors(page_, {std::move(selector)});
    WriteQuote(browser_.get(), text_, title_, link);
    delete this;
  }

  const base::WeakPtr<BrowserWindowInterface> browser_;
  const std::string text_;
  const std::string title_;
  const GURL page_;
  mojo::Remote<blink::mojom::TextFragmentReceiver> fragments_;
  base::OneShotTimer timeout_;
};

bool WriteCode(BrowserWindowInterface* browser, const std::string& text) {
  const std::string code = smart_copy::CleanCode(text);
  if (code.empty()) {
    return false;
  }
  WriteText(code);
  ShowCopied(browser, l10n_util::GetStringUTF16(IDS_AUX_COPIED_CODE));
  return true;
}

int FormatName(TableFormat format) {
  switch (format) {
    case TableFormat::kMarkdown:
      return IDS_AUX_COPY_TABLE_MARKDOWN;
    case TableFormat::kCsv:
      return IDS_AUX_COPY_TABLE_CSV;
    case TableFormat::kJson:
      return IDS_AUX_COPY_TABLE_JSON;
  }
  return IDS_AUX_COPY_TABLE_MARKDOWN;
}

bool WriteTable(BrowserWindowInterface* browser,
                const smart_copy::Table& table,
                TableFormat format) {
  const std::string formatted = smart_copy::FormatTable(table, format);
  if (formatted.empty()) {
    return false;
  }
  WriteText(formatted);
  ShowCopied(browser,
             l10n_util::GetStringFUTF16(
                 IDS_AUX_COPIED_TABLE,
                 l10n_util::GetStringUTF16(FormatName(format))));
  return true;
}

void OnSelectionRead(base::WeakPtr<BrowserWindowInterface> browser,
                     base::WeakPtr<content::WebContents> web_contents,
                     content::GlobalRenderFrameHostId frame_id,
                     PageCopy copy) {
  if (!browser || !web_contents) {
    return;
  }
  if (copy.kind == PageCopy::Kind::kCode &&
      WriteCode(browser.get(), copy.text)) {
    return;
  }
  if (copy.kind == PageCopy::Kind::kTable &&
      WriteTable(browser.get(), copy.table, TableFormat::kMarkdown)) {
    return;
  }
  if (copy.kind != PageCopy::Kind::kText) {
    chrome::CopyURL(browser.get(), web_contents.get());
    return;
  }
  const GURL page = CleanLink(shared_highlighting::RemoveFragmentSelectorDirectives(
      web_contents->GetLastCommittedURL()));
  const std::string title = base::UTF16ToUTF8(web_contents->GetTitle());
  content::RenderFrameHost* frame = content::RenderFrameHost::FromID(frame_id);
  // A link to text finds text in the page itself, not in a frame inside it.
  if (!frame || frame != web_contents->GetPrimaryMainFrame() ||
      !shared_highlighting::ShouldOfferLinkToText(page)) {
    WriteQuote(browser.get(), copy.text, title, page);
    return;
  }
  (new QuoteCopy(browser, std::move(copy.text), title, page))->Start(frame);
}

}  // namespace

void SmartCopy(BrowserWindowInterface* browser,
               content::WebContents* web_contents) {
  if (!web_contents) {
    return;
  }
  content::RenderFrameHost* frame = web_contents->GetFocusedFrame();
  content::RenderWidgetHostView* view =
      frame ? frame->GetView() : web_contents->GetRenderWidgetHostView();
  if (!view || !view->HasFocus() || !frame) {
    chrome::CopyURL(browser, web_contents);
    return;
  }
  ReadPage(frame, chrome::mojom::AuxCopySource::kSelection,
           base::BindOnce(&OnSelectionRead, browser->GetWeakPtr(),
                          web_contents->GetWeakPtr(), frame->GetGlobalId()));
}

void CopyTable(BrowserWindowInterface* browser,
               content::RenderFrameHost* frame,
               TableFormat format) {
  ReadPage(frame, chrome::mojom::AuxCopySource::kContextTable,
           base::BindOnce(
               [](base::WeakPtr<BrowserWindowInterface> browser,
                  TableFormat format, PageCopy copy) {
                 if (copy.kind == PageCopy::Kind::kTable) {
                   WriteTable(browser.get(), copy.table, format);
                 }
               },
               browser ? browser->GetWeakPtr()
                       : base::WeakPtr<BrowserWindowInterface>(), format));
}

void CopyParsedTable(BrowserWindowInterface* browser,
                     const smart_copy::Table& table,
                     TableFormat format) {
  WriteTable(browser, table, format);
}

void CopyCode(BrowserWindowInterface* browser,
              content::RenderFrameHost* frame) {
  ReadPage(frame, chrome::mojom::AuxCopySource::kContextCode,
           base::BindOnce(
               [](base::WeakPtr<BrowserWindowInterface> browser,
                  PageCopy copy) {
                 if (copy.kind == PageCopy::Kind::kCode) {
                   WriteCode(browser.get(), copy.text);
                 }
               },
               browser ? browser->GetWeakPtr()
                       : base::WeakPtr<BrowserWindowInterface>()));
}

}  // namespace aux
