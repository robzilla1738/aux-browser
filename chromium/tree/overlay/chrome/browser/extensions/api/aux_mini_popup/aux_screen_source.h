// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_MINI_POPUP_AUX_SCREEN_SOURCE_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_MINI_POPUP_AUX_SCREEN_SOURCE_H_

#import <AppKit/AppKit.h>

#include <string>

#include "base/values.h"

class Profile;

// Describes the visible source at release. Deliberately separate from the
// screen-capture grant. A visible Aux page can supply its own pixels and an
// application can expose text through existing Accessibility access.
@interface AuxScreenSource : NSObject
@property(nonatomic, readonly) BOOL hasPage;
@property(nonatomic, readonly) NSString* appName;
- (void)copyPageImage:(void (^)(CGImageRef image))reply;
- (NSArray<NSDictionary*>*)accessibilityItems:(NSProgress*)progress;
- (void)describe:(base::DictValue&)region items:(NSArray<NSDictionary*>*)items;
@end

NSArray<AuxScreenSource*>* AuxVisibleScreenSources(Profile* profile,
                                                   const std::string& space,
                                                   NSArray<NSValue*>* regions,
                                                   NSSet<NSNumber*>* omitted);

#endif
