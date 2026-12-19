// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_AUX_SPARKLE_UPDATER_H_
#define CHROME_BROWSER_AUX_SPARKLE_UPDATER_H_

#import <AppKit/AppKit.h>

NS_ASSUME_NONNULL_BEGIN

// Main-thread owner for Sparkle's standard updater and Aux's channel choice.
@interface AuxSparkleUpdater : NSObject

// The updater the app controller made, or nil before it exists. Settings finds
// this class by name, so it needs no link dependency on this target.
@property(class, nonatomic, readonly, nullable) AuxSparkleUpdater* sharedUpdater;

@property(nonatomic, readonly) BOOL available;
@property(nonatomic, readonly) BOOL automaticallyChecksForUpdates;
@property(nonatomic, readonly) BOOL betaChannelEnabled;
// Sparkle's own setting (SUAutomaticallyUpdate, on by default): an update found
// by a scheduled check downloads quietly and installs when Aux next quits.
// Nothing restarts Aux for it.
@property(nonatomic, readonly) BOOL automaticallyDownloadsUpdates;

- (void)checkForUpdates:(nullable id)sender;
- (void)toggleAutomaticChecks;
- (void)setBetaChannelEnabled:(BOOL)enabled;
- (void)setAutomaticallyDownloadsUpdates:(BOOL)enabled;

// Settings' check, whose reply waits, up to a limit, for the check to settle.
// Opening About runs a background check, which honors the phased rollout; a
// click is Sparkle's manual check, as from the menu. `status` is one Settings
// knows ("updated", "checking", "nearly_updated", "failed", ...) and `detail`
// the sentence after the version. State transitions also post
// @"AuxSparkleUpdaterStateDidChangeNotification" on
// NSNotificationCenter.defaultCenter with userInfo keys @"status" and
// optional @"detail".
- (void)checkForUpdatesFromSettings:(BOOL)userInitiated
                              reply:(void (^)(NSString* status,
                                              NSString* _Nullable detail))reply;

// Routes an in-progress or ready-to-restart Sparkle update relaunch through
// Sparkle instead of Chromium's generic restart. Returns YES when Sparkle owns
// the relaunch, NO when no Sparkle update is pending restart.
- (BOOL)relaunchToInstallUpdate;

// What the window's update toast shows (frame/aux_update_toast.mm), which
// finds this class by name as Settings does. @"toastStage" is @"available"
// (a scheduled check's update, which Sparkle's own window isn't showing),
// @"downloading" or @"ready" (downloaded, waiting for a relaunch), absent when
// the toast shows nothing; @"progress" is the download's share, 0 to 1, once
// its size is known. The state notification carries the same keys.
- (NSDictionary*)toastInfo;
// @"download" installs the update the toast offers; @"relaunch" installs the
// downloaded one now, waiting for a running agent task as any update relaunch.
- (void)performToastAction:(NSString*)action;

@end

NS_ASSUME_NONNULL_END

#endif  // CHROME_BROWSER_AUX_SPARKLE_UPDATER_H_
