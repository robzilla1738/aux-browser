// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/surface_clipboard.h"

#include <string>
#include <utility>
#include <vector>

#include "base/containers/flat_map.h"
#include "base/functional/bind.h"
#include "base/memory/self_deleting.h"
#include "base/no_destructor.h"
#include "build/build_config.h"
#include "chrome/browser/aux/actor/agent_surface.h"
#include "content/public/browser/aux_clipboard_binder.h"
#include "content/public/browser/document_service.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "mojo/public/cpp/base/big_buffer.h"
#include "third_party/abseil-cpp/absl/numeric/int128.h"
#include "third_party/blink/public/mojom/clipboard/clipboard.mojom.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/base/clipboard/clipboard_constants.h"
#include "url/gurl.h"

namespace aux::actor {
namespace {

// One frame's clipboard host while its page is an agent surface. Writes are
// staged and land in the surface's store on CommitWrite, as a system
// clipboard write would.
class SurfaceClipboardHost
    : public content::DocumentService<blink::mojom::ClipboardHost> {
 public:
  SurfaceClipboardHost(
      content::RenderFrameHost& frame,
      mojo::PendingReceiver<blink::mojom::ClipboardHost> receiver,
      base::SelfDeletingPassKey key)
      : DocumentService(frame, std::move(receiver), key) {}

  // blink::mojom::ClipboardHost:
  void RegisterClipboardListener(
      mojo::PendingRemote<blink::mojom::ClipboardListener> listener) override {}
  void GetSequenceNumber(ui::ClipboardBuffer,
                         GetSequenceNumberCallback callback) override {
    std::move(callback).Run(absl::uint128(Store().sequence));
  }
  void IsFormatAvailable(blink::mojom::ClipboardFormat format,
                         ui::ClipboardBuffer,
                         IsFormatAvailableCallback callback) override {
    const AgentSurface::Clipboard& store = Store();
    bool available = false;
    if (format == blink::mojom::ClipboardFormat::kPlaintext) {
      available = !store.text.empty();
    } else if (format == blink::mojom::ClipboardFormat::kHtml) {
      available = !store.html.empty();
    }
    std::move(callback).Run(available);
  }
  void ReadAvailableTypes(ui::ClipboardBuffer,
                          ReadAvailableTypesCallback callback) override {
    std::move(callback).Run(Types());
  }
  void ReadText(ui::ClipboardBuffer, ReadTextCallback callback) override {
    std::move(callback).Run(Store().text);
  }
  void ReadHtml(ui::ClipboardBuffer, ReadHtmlCallback callback) override {
    const AgentSurface::Clipboard& store = Store();
    std::move(callback).Run(store.html, store.url, 0,
                            static_cast<uint32_t>(store.html.size()));
  }
  void ReadSvg(ui::ClipboardBuffer, ReadSvgCallback callback) override {
    std::move(callback).Run(std::u16string());
  }
  void ReadRtf(ui::ClipboardBuffer, ReadRtfCallback callback) override {
    std::move(callback).Run(std::string());
  }
  void ReadPng(ui::ClipboardBuffer, ReadPngCallback callback) override {
    std::move(callback).Run(mojo_base::BigBuffer());
  }
  void ReadFiles(ui::ClipboardBuffer, ReadFilesCallback callback) override {
    std::move(callback).Run(blink::mojom::ClipboardFiles::New());
  }
  void ReadDataTransferCustomData(
      ui::ClipboardBuffer,
      const std::u16string&,
      ReadDataTransferCustomDataCallback callback) override {
    std::move(callback).Run(std::u16string());
  }
  void ReadAvailableCustomAndStandardFormats(
      ReadAvailableCustomAndStandardFormatsCallback callback) override {
    std::move(callback).Run(Types());
  }
  void ReadUnsanitizedCustomFormat(
      const std::u16string&,
      ReadUnsanitizedCustomFormatCallback callback) override {
    std::move(callback).Run(mojo_base::BigBuffer());
  }
  void WriteUnsanitizedCustomFormat(const std::u16string&,
                                    mojo_base::BigBuffer) override {}
  void WriteText(const std::u16string& text) override {
    staged_text_ = text;
    staged_ = true;
  }
  void WriteHtml(const std::u16string& markup, const GURL& url) override {
    staged_html_ = markup;
    staged_url_ = url;
    staged_ = true;
  }
  void WriteSvg(const std::u16string&) override {}
  void WriteSmartPasteMarker() override {}
  void WriteDataTransferCustomData(
      const base::flat_map<std::u16string, std::u16string>&) override {}
  void WriteBookmark(const std::string& url,
                     const std::u16string& title) override {
    staged_text_ = std::u16string(url.begin(), url.end());
    staged_ = true;
  }
  void WriteImage(const SkBitmap&) override {}
  void CommitWrite() override {
    if (!staged_) {
      return;
    }
    if (AgentSurface* surface = AgentSurface::From(
            content::WebContents::FromRenderFrameHost(&render_frame_host()))) {
      surface->SetClipboard(std::move(staged_text_), std::move(staged_html_),
                            std::move(staged_url_));
    }
    staged_text_.clear();
    staged_html_.clear();
    staged_url_ = GURL();
    staged_ = false;
  }
#if BUILDFLAG(IS_MAC)
  void WriteStringToFindPboard(const std::u16string&) override {}
  void GetPlatformPermissionState(
      GetPlatformPermissionStateCallback callback) override {
    std::move(callback).Run(
        blink::mojom::PlatformClipboardPermissionState::kAllow);
  }
#endif

 private:
  ~SurfaceClipboardHost() override = default;

  const AgentSurface::Clipboard& Store() {
    static const base::NoDestructor<AgentSurface::Clipboard> kEmpty;
    AgentSurface* surface = AgentSurface::From(
        content::WebContents::FromRenderFrameHost(&render_frame_host()));
    return surface ? surface->clipboard() : *kEmpty;
  }
  std::vector<std::u16string> Types() {
    std::vector<std::u16string> types;
    if (!Store().text.empty()) {
      types.push_back(ui::kMimeTypePlainText16);
    }
    if (!Store().html.empty()) {
      types.push_back(ui::kMimeTypeHtml16);
    }
    return types;
  }

  bool staged_ = false;
  std::u16string staged_text_;
  std::u16string staged_html_;
  GURL staged_url_;
};

bool Bind(content::RenderFrameHost* frame,
          mojo::PendingReceiver<blink::mojom::ClipboardHost>& receiver) {
  if (!frame || !IsAgentSurface(content::WebContents::FromRenderFrameHost(frame))) {
    return false;
  }
  base::MakeSelfDeleting<SurfaceClipboardHost>(*frame, std::move(receiver));
  return true;
}

}  // namespace

void InstallSurfaceClipboard() {
  static bool installed = false;
  if (!installed) {
    installed = true;
    content::SetAuxClipboardBinder(base::BindRepeating(&Bind));
  }
}

}  // namespace aux::actor
