// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_site_panel.h"

#import <AppKit/AppKit.h>

#include "base/strings/sys_string_conversions.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/native_ui_types.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"

namespace aux {
SharePickerPlacement ComputeSharePickerPlacement(
    const gfx::Rect& anchor_in_widget,
    float view_height,
    bool is_flipped) {
  // Views widget coordinates have a top-left origin; standard AppKit NSViews
  // (including BridgedContentView) are unflipped with a bottom-left origin.
  const float y =
      is_flipped ? static_cast<float>(anchor_in_widget.y())
                 : view_height - static_cast<float>(anchor_in_widget.bottom());
  return {
      gfx::RectF(static_cast<float>(anchor_in_widget.x()), y,
                 static_cast<float>(anchor_in_widget.width()),
                 static_cast<float>(anchor_in_widget.height())),
      /*prefer_max_y=*/is_flipped,
  };
}

void ShowAuxSharePicker(views::View& anchor, const GURL& url) {
  views::Widget* widget = anchor.GetWidget();
  if (!widget)
    return;
  NSView* view = widget->GetNativeView().GetNativeNSView();
  NSURL* target = [NSURL URLWithString:base::SysUTF8ToNSString(url.spec())];
  if (!view || !target)
    return;
  const gfx::Rect bounds = anchor.ConvertRectToWidget(anchor.GetLocalBounds());
  const SharePickerPlacement placement = ComputeSharePickerPlacement(
      bounds, static_cast<float>(NSHeight(view.bounds)), [view isFlipped]);
  NSSharingServicePicker* picker =
      [[NSSharingServicePicker alloc] initWithItems:@[ target ]];
  [picker showRelativeToRect:NSMakeRect(placement.rect.x(), placement.rect.y(),
                                        placement.rect.width(),
                                        placement.rect.height())
                      ofView:view
               preferredEdge:placement.prefer_max_y ? NSRectEdgeMaxY
                                                    : NSRectEdgeMinY];
}
}  // namespace aux
