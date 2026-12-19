// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.

#ifndef CONTENT_PUBLIC_BROWSER_AUX_BACKGROUND_FILE_CHOOSER_H_
#define CONTENT_PUBLIC_BROWSER_AUX_BACKGROUND_FILE_CHOOSER_H_

#include "base/functional/callback.h"
#include "base/memory/scoped_refptr.h"
#include "content/common/content_export.h"
#include "content/public/browser/web_contents_user_data.h"
#include "third_party/blink/public/mojom/choosers/file_chooser.mojom-forward.h"

namespace content {

class FileSelectListener;
class RenderFrameHost;

// The non-UI chooser registered for the lifetime of an Aux actor surface.
// A declining handler leaves the listener untouched so content can cancel it.
class CONTENT_EXPORT AuxBackgroundFileChooser final
    : public WebContentsUserData<AuxBackgroundFileChooser> {
 public:
  using Handler = base::RepeatingCallback<bool(
      RenderFrameHost*,
      scoped_refptr<FileSelectListener>&,
      const blink::mojom::FileChooserParams&,
      base::RepeatingCallback<bool()>)>;

  ~AuxBackgroundFileChooser() override;

  bool Run(RenderFrameHost* frame,
           scoped_refptr<FileSelectListener> listener,
           const blink::mojom::FileChooserParams& params,
           base::RepeatingCallback<bool()> request_is_live) const;

 private:
  friend WebContentsUserData;
  AuxBackgroundFileChooser(WebContents* contents, Handler handler);

  Handler handler_;
  WEB_CONTENTS_USER_DATA_KEY_DECL();
};

}  // namespace content

#endif  // CONTENT_PUBLIC_BROWSER_AUX_BACKGROUND_FILE_CHOOSER_H_
