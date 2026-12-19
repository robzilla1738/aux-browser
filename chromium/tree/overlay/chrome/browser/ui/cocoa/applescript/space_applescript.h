// Copyright 2026 The Aux Authors
#ifndef CHROME_BROWSER_UI_COCOA_APPLESCRIPT_SPACE_APPLESCRIPT_H_
#define CHROME_BROWSER_UI_COCOA_APPLESCRIPT_SPACE_APPLESCRIPT_H_
#import "chrome/browser/ui/cocoa/applescript/element_applescript.h"
class BrowserWindowInterface;
@interface SpaceAppleScript : ElementAppleScript
- (instancetype)initWithBrowser:(BrowserWindowInterface*)browser
                        spaceId:(NSString*)spaceId
                          group:(NSString*)group;
+ (NSArray<SpaceAppleScript*>*)spacesForBrowser:
    (BrowserWindowInterface*)browser;
+ (SpaceAppleScript*)activeSpaceForBrowser:(BrowserWindowInterface*)browser;
- (BOOL)belongsToBrowser:(BrowserWindowInterface*)browser;
- (BOOL)focus;
@property(readonly) NSString* title;
@property(readonly) NSString* profile;
- (void)handlesFocusScriptCommand:(NSScriptCommand*)command;
@end
#endif
