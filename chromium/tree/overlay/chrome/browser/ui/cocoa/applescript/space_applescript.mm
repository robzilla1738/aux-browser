// Copyright 2026 The Aux Authors
#import "chrome/browser/ui/cocoa/applescript/space_applescript.h"

#include <optional>
#include <string>

#include "base/memory/weak_ptr.h"
#include "base/strings/sys_string_conversions.h"
#include "chrome/browser/buildflags.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#if BUILDFLAG(ENABLE_AUX_BROWSER)
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/ui/views/frame/aux_open_space.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_controller.h"
#endif

#if BUILDFLAG(ENABLE_AUX_BROWSER)
namespace {

std::optional<aux::organization::DirectorySpace> FindSpace(
    const std::string& group,
    const std::string& id) {
  for (const auto& space : aux::organization::ReadSpaceDirectory()) {
    if (space.group == group && space.id == id) {
      return space;
    }
  }
  return std::nullopt;
}

std::string GroupOfBrowser(BrowserWindowInterface* browser) {
  if (!browser || browser->GetProfile()->IsOffTheRecord()) {
    return std::string();
  }
  return aux::organization::GroupOf(
      browser->GetProfile()->GetOriginalProfile()->GetPath());
}

}  // namespace
#endif

@implementation SpaceAppleScript {
  base::WeakPtr<BrowserWindowInterface> _browser;
  std::string _group;
}

- (instancetype)initWithBrowser:(BrowserWindowInterface*)browser
                        spaceId:(NSString*)spaceId
                          group:(NSString*)group {
  if (!browser || browser->GetProfile()->IsOffTheRecord()) {
    return nil;
  }
  if ((self = [super init])) {
    _browser = browser->GetWeakPtr();
    self.uniqueID = spaceId;
    _group = base::SysNSStringToUTF8(group);
  }
  return self;
}

+ (NSArray<SpaceAppleScript*>*)spacesForBrowser:
    (BrowserWindowInterface*)browser {
#if BUILDFLAG(ENABLE_AUX_BROWSER)
  if (!browser || browser->GetProfile()->IsOffTheRecord()) {
    return @[];
  }
  const auto directory = aux::organization::ReadSpaceDirectory();
  NSMutableArray<SpaceAppleScript*>* result =
      [NSMutableArray arrayWithCapacity:directory.size()];
  for (const auto& space : directory) {
    [result
        addObject:[[SpaceAppleScript alloc]
                      initWithBrowser:browser
                              spaceId:base::SysUTF8ToNSString(space.id)
                                group:base::SysUTF8ToNSString(space.group)]];
  }
  return result;
#else
  return @[];
#endif
}

+ (SpaceAppleScript*)activeSpaceForBrowser:(BrowserWindowInterface*)browser {
#if BUILDFLAG(ENABLE_AUX_BROWSER)
  const auto* window =
      aux::AuxOrganizationWindowController::FromBrowser(browser);
  const std::string id = window ? window->ActiveSpaceId() : std::string();
  const std::string group = GroupOfBrowser(browser);
  if (!id.empty() && FindSpace(group, id)) {
    return [[SpaceAppleScript alloc]
        initWithBrowser:browser
                spaceId:base::SysUTF8ToNSString(id)
                  group:base::SysUTF8ToNSString(group)];
  }
#endif
  return nil;
}

- (BOOL)belongsToBrowser:(BrowserWindowInterface*)browser {
  return _browser && _browser.get() == browser;
}

- (NSString*)profile {
  return base::SysUTF8ToNSString(_group == "Default" ? "default" : _group);
}

- (NSString*)title {
#if BUILDFLAG(ENABLE_AUX_BROWSER)
  const auto space = FindSpace(_group, base::SysNSStringToUTF8(self.uniqueID));
  if (space) {
    return base::SysUTF8ToNSString(space->name);
  }
#endif
  return nil;
}

- (BOOL)focus {
#if BUILDFLAG(ENABLE_AUX_BROWSER)
  if (!_browser) {
    return NO;
  }
  const std::string id = base::SysNSStringToUTF8(self.uniqueID);
  if (!FindSpace(_group, id)) {
    return NO;
  }
  return aux::OpenSpace(*_browser.get(), _group, id);
#endif
  return NO;
}

- (void)handlesFocusScriptCommand:(NSScriptCommand*)command {
  if ([self focus]) {
    return;
  }
  command.scriptErrorNumber = -10000;
  command.scriptErrorString = @"This Space is no longer available";
}
@end
