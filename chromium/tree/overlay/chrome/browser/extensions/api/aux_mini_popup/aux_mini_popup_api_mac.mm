// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#import <AppKit/AppKit.h>

namespace extensions {
namespace {
__weak NSWindow* g_previous_key_window;
NSRunningApplication* g_previous_application;
bool g_activation_captured = false;
}  // namespace
void CaptureAuxPopupActivation() {
  if (g_activation_captured) {
    return;
  }
  g_activation_captured = true;
  g_previous_key_window = NSApp.isActive ? NSApp.keyWindow : nil;
  g_previous_application = NSApp.isActive ? nil : NSWorkspace.sharedWorkspace.frontmostApplication;
}
void ClearAuxPopupActivation() {
  g_activation_captured = false;
  g_previous_key_window = nil;
  g_previous_application = nil;
}
void RestoreAuxPopupActivation() {
  NSWindow* previous = g_previous_key_window;
  NSRunningApplication* application = g_previous_application;
  ClearAuxPopupActivation();
  if (previous.isVisible && previous.canBecomeKeyWindow) {
    [previous makeKeyAndOrderFront:nil];
  } else if (application && NSApp.isActive) {
    [application activateWithOptions:0];
  }
}
}  // namespace extensions
