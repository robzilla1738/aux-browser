// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#import "chrome/browser/aux_sparkle_updater.h"

#import <Sparkle/SPUStandardUserDriver.h>
#import <Sparkle/SPUStandardUserDriverDelegate.h>
#import <Sparkle/SPUUserDriver.h>
#import <Sparkle/SPUUserUpdateState.h>
#import <Sparkle/SUVersionDisplayProtocol.h>
#import <Sparkle/SPUUpdater.h>
#import <Sparkle/SPUUpdaterDelegate.h>
#import <Sparkle/SUAppcastItem.h>

#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/environment.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/json/json_reader.h"
#include "base/logging.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/sys_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "base/values.h"
#include "chrome/browser/aux/browser_platform.h"
#include "chrome/browser/aux/aux_post_update_warmup.h"
#include "chrome/browser/browser_process.h"
#include "chrome/common/pref_names.h"
#include "chrome/grit/generated_resources.h"
#include "components/prefs/pref_service.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/shared_url_loader_factory.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "ui/base/l10n/l10n_util_mac.h"
#include "ui/strings/grit/ui_strings.h"
#include "url/gurl.h"

namespace {
NSString* const kAuxUpdateChannelKey = @"AuxUpdateChannel";
constexpr base::TimeDelta kTaskRecheck = base::Seconds(15);
// How long a task check may keep failing before the update goes ahead anyway.
constexpr base::TimeDelta kUnknownTaskLimit = base::Minutes(2);
constexpr size_t kMaximumHealthBytes = 64 * 1024;
// How long Settings' check waits for an answer before it shows "checking".
constexpr base::TimeDelta kSettingsReplyLimit = base::Seconds(30);
// A recent "up to date" answers again, so reopening About doesn't refetch.
constexpr base::TimeDelta kFreshAnswer = base::Seconds(30);
// Sparkle's error codes. Its constants live in the framework, which loads at
// run time, so only literal values can be compared here.
constexpr NSInteger kNoUpdateError = 1001;
constexpr NSInteger kInstallationCanceledError = 4007;
// A loopback feed for testing one signed build updating to the next.
constexpr char kTestFeedVariable[] = "AUX_UPDATE_FEED_URL";

constexpr net::NetworkTrafficAnnotationTag kTrafficAnnotation =
    net::DefineNetworkTrafficAnnotation("aux_update_task_check", R"(
      semantics {
        sender: "Aux updates"
        description: "Asks the local Aux daemon whether an agent task is running before Aux restarts to install an update."
        trigger: "The person chose to install an update."
        data: "None."
        destination: LOCAL
      }
      policy {
        cookies_allowed: NO
        setting: "Local to this browser."
        policy_exception_justification: "Authenticated loopback transport only."
      })");

enum class TaskCheck { kIdle, kRunning, kUnknown };

enum class UpdateState {
  kIdle,
  kChecking,
  kUpToDate,
  kAvailable,
  kDownloading,
  kReadyToRestart,
  kWaitingForTask,
  kRestarting,
  kFailed,
};

AuxSparkleUpdater* __weak g_shared_updater;

// The stages the window's update toast shows (frame/aux_update_toast.mm).
NSString* const kToastAvailable = @"available";
NSString* const kToastDownloading = @"downloading";
NSString* const kToastReady = @"ready";

uint16_t DaemonPort() {
  return aux::kDaemonPort;
}

// The daemon's own count covers every account. Only a stopped daemon is known
// to run nothing, and an answer without the count is unknown, never idle.
void CheckRunningTask(base::OnceCallback<void(TaskCheck)> done) {
  const auto state = aux::BrowserPlatform::Get().daemon_state();
  if (state != aux::DaemonSupervisor::State::kReady) {
    std::move(done).Run(state == aux::DaemonSupervisor::State::kStopped
                            ? TaskCheck::kIdle
                            : TaskCheck::kUnknown);
    return;
  }
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = GURL("http://127.0.0.1:" + base::NumberToString(DaemonPort()) +
                      "/health");
  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
  request->redirect_mode = network::mojom::RedirectMode::kError;
  request->headers.SetHeader("Cache-Control", "no-store");
  auto loader =
      network::SimpleURLLoader::Create(std::move(request), kTrafficAnnotation);
  loader->SetTimeoutDuration(base::Seconds(10));
  auto* current = loader.get();
  current->DownloadToString(
      g_browser_process->shared_url_loader_factory().get(),
      base::BindOnce(
          [](std::unique_ptr<network::SimpleURLLoader> loader,
             base::OnceCallback<void(TaskCheck)> done,
             std::optional<std::string> body) {
            const auto reply =
                body ? base::JSONReader::ReadDict(*body, base::JSON_PARSE_RFC)
                     : std::nullopt;
            const auto count =
                reply ? reply->FindInt("runningSessionCount") : std::nullopt;
            if (!count) {
              LOG(ERROR) << "Aux update: the task check got no count, net error "
                         << loader->NetError();
              std::move(done).Run(TaskCheck::kUnknown);
              return;
            }
            std::move(done).Run(*count > 0 ? TaskCheck::kRunning
                                           : TaskCheck::kIdle);
          },
          std::move(loader), std::move(done)),
      kMaximumHealthBytes);
}
}  // namespace

@interface AuxSparkleUpdater () <SPUUpdaterDelegate,
                                 SPUStandardUserDriverDelegate,
                                 SUVersionDisplay>
- (void)userDriverDidChange;
@end

// Sparkle's standard user driver, with everything passed on to it, plus what
// the window's update toast needs: how far a download has come, and the
// answers to an update Sparkle's own windows aren't showing. A download or a
// relaunch the toast starts is the toast's to show, so Sparkle's status window
// stays away for it; every other session is Sparkle's own, as before.
@interface AuxUpdateUserDriver : NSObject <SPUUserDriver>
- (instancetype)initWithStandardDriver:(id<SPUUserDriver>)standard
                                 owner:(AuxSparkleUpdater*)owner;
// Sparkle's own windows show this session (a check the person started, or
// an update Sparkle chose to show itself).
@property(nonatomic) BOOL sparkleShows;
// From 0 to 1 once the download's size is known; negative before.
@property(nonatomic, readonly) double progress;
@property(nonatomic, readonly) BOOL canInstallFromToast;
@property(nonatomic, readonly) BOOL canRelaunchFromToast;
- (void)installFromToast;
- (void)relaunchFromToast;
@end

@implementation AuxUpdateUserDriver {
  id<SPUUserDriver> __strong _standard;
  AuxSparkleUpdater* __weak _owner;
  void (^__strong _updateReply)(SPUUserUpdateChoice);
  void (^__strong _readyReply)(SPUUserUpdateChoice);
  // The toast answered this session's update, so its download and relaunch
  // are the toast's to show.
  BOOL _ownsSession;
  uint64_t _expected;
  uint64_t _received;
  int _shownPercent;
}

@synthesize sparkleShows = _sparkleShows;
@synthesize progress = _progress;

- (instancetype)initWithStandardDriver:(id<SPUUserDriver>)standard
                                 owner:(AuxSparkleUpdater*)owner {
  self = [super init];
  if (self) {
    _standard = standard;
    _owner = owner;
    _progress = -1;
    _shownPercent = -1;
  }
  return self;
}

- (BOOL)canInstallFromToast {
  return _updateReply != nil && !_sparkleShows;
}

- (BOOL)canRelaunchFromToast {
  return _readyReply != nil;
}

- (void)installFromToast {
  if (!self.canInstallFromToast) {
    return;
  }
  _ownsSession = YES;
  auto reply = _updateReply;
  reply(SPUUserUpdateChoiceInstall);
  [_owner userDriverDidChange];
}

- (void)relaunchFromToast {
  if (!_readyReply) {
    return;
  }
  auto reply = _readyReply;
  _readyReply = nil;
  reply(SPUUserUpdateChoiceInstall);
}

// Each reply answers once, whichever surface answers first.
- (void (^)(SPUUserUpdateChoice))onceReply:(void (^)(SPUUserUpdateChoice))reply
                                     ready:(BOOL)ready {
  __block BOOL answered = NO;
  AuxUpdateUserDriver* __weak weakSelf = self;
  return ^(SPUUserUpdateChoice choice) {
    if (answered) {
      return;
    }
    answered = YES;
    if (AuxUpdateUserDriver* driver = weakSelf) {
      if (ready) {
        driver->_readyReply = nil;
      } else {
        driver->_updateReply = nil;
      }
    }
    reply(choice);
  };
}

- (void)showUpdatePermissionRequest:(SPUUpdatePermissionRequest*)request
                              reply:(void (^)(SUUpdatePermissionResponse*))reply {
  [_standard showUpdatePermissionRequest:request reply:reply];
}

- (void)showUserInitiatedUpdateCheckWithCancellation:(void (^)(void))cancellation {
  _sparkleShows = YES;
  [_standard showUserInitiatedUpdateCheckWithCancellation:cancellation];
  [_owner userDriverDidChange];
}

- (void)showUpdateFoundWithAppcastItem:(SUAppcastItem*)appcastItem
                                 state:(SPUUserUpdateState*)state
                                 reply:(void (^)(SPUUserUpdateChoice))reply {
  _ownsSession = NO;
  _updateReply = [self onceReply:reply ready:NO];
  // The standard driver says through its delegate whether it shows this one
  // (standardUserDriverWillHandleShowingUpdate:), before this returns.
  [_standard showUpdateFoundWithAppcastItem:appcastItem state:state reply:_updateReply];
  [_owner userDriverDidChange];
}

- (void)showUpdateReleaseNotesWithDownloadData:(SPUDownloadData*)downloadData {
  [_standard showUpdateReleaseNotesWithDownloadData:downloadData];
}

- (void)showUpdateReleaseNotesFailedToDownloadWithError:(NSError*)error {
  [_standard showUpdateReleaseNotesFailedToDownloadWithError:error];
}

- (void)showUpdateNotFoundWithError:(NSError*)error
                    acknowledgement:(void (^)(void))acknowledgement {
  [_standard showUpdateNotFoundWithError:error acknowledgement:acknowledgement];
}

- (void)showUpdaterError:(NSError*)error acknowledgement:(void (^)(void))acknowledgement {
  [_standard showUpdaterError:error acknowledgement:acknowledgement];
}

- (void)showDownloadInitiatedWithCancellation:(void (^)(void))cancellation {
  _expected = 0;
  _received = 0;
  _progress = -1;
  _shownPercent = -1;
  if (!_ownsSession) {
    [_standard showDownloadInitiatedWithCancellation:cancellation];
  }
  [_owner userDriverDidChange];
}

- (void)showDownloadDidReceiveExpectedContentLength:(uint64_t)expectedContentLength {
  _expected = expectedContentLength;
  if (!_ownsSession) {
    [_standard showDownloadDidReceiveExpectedContentLength:expectedContentLength];
  }
  [self updateProgress];
}

- (void)showDownloadDidReceiveDataOfLength:(uint64_t)length {
  _received += length;
  if (!_ownsSession) {
    [_standard showDownloadDidReceiveDataOfLength:length];
  }
  [self updateProgress];
}

- (void)updateProgress {
  if (_expected == 0) {
    return;
  }
  _progress = std::min(1.0, static_cast<double>(_received) / static_cast<double>(_expected));
  // Whole percents only: the toast shows no finer step.
  const int percent = static_cast<int>(_progress * 100);
  if (percent == _shownPercent) {
    return;
  }
  _shownPercent = percent;
  [_owner userDriverDidChange];
}

- (void)showDownloadDidStartExtractingUpdate {
  _progress = 1;
  if (!_ownsSession) {
    [_standard showDownloadDidStartExtractingUpdate];
  }
  [_owner userDriverDidChange];
}

- (void)showExtractionReceivedProgress:(double)progress {
  if (!_ownsSession) {
    [_standard showExtractionReceivedProgress:progress];
  }
}

- (void)showReadyToInstallAndRelaunch:(void (^)(SPUUserUpdateChoice))reply {
  if (!_ownsSession) {
    [_standard showReadyToInstallAndRelaunch:reply];
    return;
  }
  _readyReply = [self onceReply:reply ready:YES];
  [_owner userDriverDidChange];
}

- (void)showInstallingUpdateWithApplicationTerminated:(BOOL)applicationTerminated
                          retryTerminatingApplication:(void (^)(void))retryTerminatingApplication {
  [_standard showInstallingUpdateWithApplicationTerminated:applicationTerminated
                               retryTerminatingApplication:retryTerminatingApplication];
}

- (void)showUpdateInstalledAndRelaunched:(BOOL)relaunched
                         acknowledgement:(void (^)(void))acknowledgement {
  [_standard showUpdateInstalledAndRelaunched:relaunched acknowledgement:acknowledgement];
}

- (void)showUpdateInFocus {
  // Brought forward from the menu or About: the toast's own session shows in
  // the toast again; any other is Sparkle's window.
  if (_ownsSession) {
    [_owner userDriverDidChange];
    return;
  }
  if ([_standard respondsToSelector:@selector(showUpdateInFocus)]) {
    _sparkleShows = YES;
    [_standard showUpdateInFocus];
  }
  [_owner userDriverDidChange];
}

- (void)dismissUpdateInstallation {
  _ownsSession = NO;
  _sparkleShows = NO;
  _updateReply = nil;
  _readyReply = nil;
  _progress = -1;
  _shownPercent = -1;
  [_standard dismissUpdateInstallation];
  [_owner userDriverDidChange];
}

@end

@implementation AuxSparkleUpdater {
  SPUUpdater* __strong _updater;
  AuxUpdateUserDriver* __strong _driver;
  BOOL _configured;
  BOOL _startAttempted;
  BOOL _startFailed;
  // Installs a quietly downloaded update and relaunches, from the toast.
  void (^__strong _immediateInstall)(void);
  // Set while a relaunch waits for the running task to end.
  void (^__strong _pendingRelaunch)(void);
  BOOL _toldAboutWait;
  // When task checks started failing in a row; null while they answer.
  base::TimeTicks _unknownSince;
  UpdateState _state;
  // The offered update's build number, and why the last attempt failed.
  NSString* __strong _offeredBuild;
  NSString* __strong _failure;
  base::TimeTicks _settledAt;
  // Settings replies waiting for the current check to settle.
  NSMutableArray<void (^)(NSString*, NSString*)>* __strong _replies;
}

+ (AuxSparkleUpdater*)sharedUpdater {
  return g_shared_updater;
}

- (instancetype)init {
  self = [super init];
  if (!self) {
    return nil;
  }
  _replies = [NSMutableArray array];
  g_shared_updater = self;
  NSDictionary* info = NSBundle.mainBundle.infoDictionary;
  NSString* feed = info[@"SUFeedURL"];
  NSString* key = info[@"SUPublicEDKey"];
  if (![feed isKindOfClass:NSString.class] || feed.length == 0 ||
      ![key isKindOfClass:NSString.class] || key.length == 0) {
    return self;
  }
  NSString* frameworkPath =
      [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:
                                                   @"Sparkle.framework"];
  if (![[NSFileManager defaultManager] fileExistsAtPath:frameworkPath]) {
    return self;
  }
  _configured = YES;
  // Load Sparkle.framework and start its update scheduler off the startup
  // critical path so window open is never stalled on framework dlopen/XPC.
  // Any explicit user check or setting toggle starts it immediately on demand.
  if (base::Environment::Create()->HasVar(kTestFeedVariable)) {
    [self ensureStarted];
  } else {
    // Stay well clear of both warm (~0.5 s) and cold (~3 s) launch paths;
    // any user-initiated check or Settings action still starts immediately.
    __weak AuxSparkleUpdater* weakSelf = self;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce(^{
          [weakSelf ensureStarted];
        }),
        base::Seconds(8));
  }
  return self;
}

- (BOOL)ensureStarted {
  if (_updater) {
    return YES;
  }
  if (!_configured || _startAttempted) {
    return NO;
  }
  _startAttempted = YES;
  NSString* frameworkPath =
      [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:
                                                   @"Sparkle.framework"];
  NSBundle* framework = [NSBundle bundleWithPath:frameworkPath];
  NSError* error = nil;
  // With library validation on, a wrongly signed framework fails only here.
  if (![framework loadAndReturnError:&error]) {
    LOG(ERROR) << "Aux update: Sparkle did not load: "
               << base::SysNSStringToUTF8(error.description);
    _startFailed = YES;
    [self postState];
    return NO;
  }
  // What SPUStandardUpdaterController makes, with the standard driver inside
  // Aux's own, which the toast reads.
  Class updaterClass = NSClassFromString(@"SPUUpdater");
  Class driverClass = NSClassFromString(@"SPUStandardUserDriver");
  if (!updaterClass || !driverClass) {
    _startFailed = YES;
    [self postState];
    return NO;
  }
  NSBundle* host = NSBundle.mainBundle;
  SPUStandardUserDriver* standard = [[driverClass alloc] initWithHostBundle:host delegate:self];
  _driver = [[AuxUpdateUserDriver alloc] initWithStandardDriver:standard owner:self];
  _updater = [[updaterClass alloc] initWithHostBundle:host
                                    applicationBundle:host
                                           userDriver:_driver
                                             delegate:self];
  NSError* startError = nil;
  if (![_updater startUpdater:&startError]) {
    LOG(ERROR) << "Aux update: Sparkle did not start: "
               << base::SysNSStringToUTF8(startError.description);
    [_driver showUpdaterError:startError acknowledgement:^{
    }];
  }
  return _updater != nil;
}

- (id<SUVersionDisplay>)standardUserDriverRequestsVersionDisplayer {
  return self;
}

- (NSString*)formatBundleDisplayVersion:(NSString*)displayVersion
                      withBundleVersion:(NSString*)build
                         matchingUpdate:(SUAppcastItem*)update {
  if (build.length == 0 || [displayVersion isEqualToString:build]) {
    return displayVersion;
  }
  return [NSString stringWithFormat:@"%@ (%@)", displayVersion, build];
}

- (NSString*)formatUpdateDisplayVersionFromUpdate:(SUAppcastItem*)update
                           andBundleDisplayVersion:(NSString* __autoreleasing*)displayVersion
                                 withBundleVersion:(NSString*)build {
  *displayVersion = [self formatBundleDisplayVersion:*displayVersion
                                   withBundleVersion:build
                                      matchingUpdate:nil];
  return [self formatBundleDisplayVersion:update.displayVersionString
                        withBundleVersion:update.versionString
                           matchingUpdate:update];
}

- (BOOL)available {
  return _updater != nil || (_configured && !_startFailed);
}

- (BOOL)sparkleBoolDefaultForKey:(NSString*)key fallback:(BOOL)fallback {
  id stored = [[NSUserDefaults standardUserDefaults] objectForKey:key];
  if ([stored respondsToSelector:@selector(boolValue)]) {
    return [stored boolValue];
  }
  id bundled = NSBundle.mainBundle.infoDictionary[key];
  if ([bundled respondsToSelector:@selector(boolValue)]) {
    return [bundled boolValue];
  }
  return fallback;
}

- (BOOL)automaticallyChecksForUpdates {
  if (_updater) {
    return _updater.automaticallyChecksForUpdates;
  }
  return _configured &&
         [self sparkleBoolDefaultForKey:@"SUEnableAutomaticChecks" fallback:YES];
}

- (BOOL)automaticallyDownloadsUpdates {
  if (_updater) {
    return _updater.automaticallyDownloadsUpdates;
  }
  return _configured &&
         [self sparkleBoolDefaultForKey:@"SUAutomaticallyUpdate" fallback:NO];
}

- (void)setAutomaticallyDownloadsUpdates:(BOOL)enabled {
  if (![self ensureStarted]) {
    return;
  }
  _updater.automaticallyDownloadsUpdates = enabled;
}

- (BOOL)betaChannelEnabled {
  NSString* channel =
      [[NSUserDefaults standardUserDefaults] stringForKey:kAuxUpdateChannelKey];
  return [channel isEqualToString:@"beta"];
}

- (NSSet<NSString*>*)allowedChannelsForUpdater:(SPUUpdater*)updater {
  return self.betaChannelEnabled ? [NSSet setWithObject:@"beta"] : [NSSet set];
}

// Quitting stops the daemon and waits for it, and Sparkle replaces the app only
// after this process exits. So the one thing to hold back is the restart itself,
// while a task would be lost. Sparkle takes the update on any other quit too.
- (BOOL)updater:(SPUUpdater*)updater
    shouldPostponeRelaunchForUpdate:(SUAppcastItem*)item
                 untilInvokingBlock:(void (^)(void))installHandler {
  _pendingRelaunch = installHandler;
  _toldAboutWait = NO;
  _unknownSince = base::TimeTicks();
  [self relaunchWhenNoTaskRuns];
  return YES;
}

- (void)relaunchWhenNoTaskRuns {
  CheckRunningTask(base::BindOnce(^(TaskCheck result) {
    [self didCheckForRunningTask:result];
  }));
}

- (void)didCheckForRunningTask:(TaskCheck)result {
  if (!_pendingRelaunch) {
    return;
  }
  if (result != TaskCheck::kUnknown) {
    _unknownSince = base::TimeTicks();
  } else if (_unknownSince.is_null()) {
    _unknownSince = base::TimeTicks::Now();
  }
  BOOL wait = result == TaskCheck::kRunning;
  if (result == TaskCheck::kUnknown) {
    wait = base::TimeTicks::Now() - _unknownSince < kUnknownTaskLimit;
    if (!wait) {
      LOG(ERROR) << "Aux update: going ahead after task checks kept failing";
    }
  }
  if (wait && !_toldAboutWait) {
    _toldAboutWait = YES;
    NSAlert* alert = [[NSAlert alloc] init];
    alert.messageText = l10n_util::GetNSString(IDS_AUX_UPDATE_WAIT_TITLE);
    alert.informativeText = l10n_util::GetNSString(
        result == TaskCheck::kRunning ? IDS_AUX_UPDATE_WAIT_RUNNING
                                      : IDS_AUX_UPDATE_WAIT_UNKNOWN);
    [alert addButtonWithTitle:l10n_util::GetNSString(IDS_APP_OK)];
    [alert addButtonWithTitle:l10n_util::GetNSString(IDS_AUX_UPDATE_RESTART_NOW)];
    wait = [alert runModal] == NSAlertFirstButtonReturn;
  }
  if (wait) {
    [self setState:UpdateState::kWaitingForTask];
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce(^{
          [self relaunchWhenNoTaskRuns];
        }),
        kTaskRecheck);
    return;
  }
  auto relaunch = _pendingRelaunch;
  _pendingRelaunch = nil;
  [self setState:UpdateState::kRestarting];
  relaunch();
}

// The update restart brings the windows back, as a browser restart does. Chrome
// clears this if the quit is cancelled.
- (void)updaterWillRelaunchApplication:(SPUUpdater*)updater {
  PrefService* local_state = g_browser_process->local_state();
  local_state->SetBoolean(prefs::kWasRestarted, true);
  aux::MarkPostUpdateWarmupPending(local_state);
}

- (void)checkForUpdates:(id)sender {
  if (![self ensureStarted]) {
    return;
  }
  if (_updater.canCheckForUpdates) {
    [self setState:UpdateState::kChecking];
  }
  [_updater checkForUpdates];
}

- (void)checkForUpdatesFromSettings:(BOOL)userInitiated
                              reply:(void (^)(NSString* status,
                                              NSString* detail))reply {
  if (![self ensureStarted]) {
    reply(@"disabled", nil);
    return;
  }
  SPUUpdater* updater = _updater;
  const bool fresh = !userInitiated && _state == UpdateState::kUpToDate &&
                     base::TimeTicks::Now() - _settledAt < kFreshAnswer;
  const bool installing = _state == UpdateState::kWaitingForTask ||
                          _state == UpdateState::kRestarting;
  // An offered or downloaded update is further along than a new check could
  // get. A click brings Sparkle's window for it forward.
  const bool offered =
      _state == UpdateState::kReadyToRestart ||
      ((_state == UpdateState::kAvailable ||
        _state == UpdateState::kDownloading) &&
       updater.sessionInProgress);
  if (fresh || installing || offered) {
    if (userInitiated && offered) {
      [_updater checkForUpdates];
    }
    reply([self settingsStatus], [self settingsDetail]);
    return;
  }
  [_replies addObject:reply];
  if (userInitiated) {
    // The manual check offers the newest build whatever the rollout, and
    // brings forward a scheduled check already running.
    [self setState:UpdateState::kChecking];
    [_updater checkForUpdates];
  } else if (_state != UpdateState::kChecking) {
    [self setState:UpdateState::kChecking];
    // Without a free session a scheduled check is already running; its
    // answer settles this one.
    if (updater.canCheckForUpdates) {
      [updater checkForUpdatesInBackground];
    }
  }
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE, base::BindOnce(^{
        [self flushReplies];
      }),
      kSettingsReplyLimit);
}

- (BOOL)relaunchToInstallUpdate {
  if (!_updater) {
    return NO;
  }
  if (_state == UpdateState::kRestarting) {
    return YES;
  }
  if (_state == UpdateState::kWaitingForTask) {
    if (_pendingRelaunch) {
      _toldAboutWait = NO;
      [self relaunchWhenNoTaskRuns];
    }
    return YES;
  }
  if (_state == UpdateState::kReadyToRestart) {
    // A relaunch the toast holds, or the quietly downloaded update's own
    // install-now; else Sparkle's window for it.
    if (_driver.canRelaunchFromToast) {
      [_driver relaunchFromToast];
    } else if (_immediateInstall) {
      _immediateInstall();
    } else {
      [_updater checkForUpdates];
    }
    return YES;
  }
  return NO;
}

- (NSString*)toastStage {
  switch (_state) {
    case UpdateState::kAvailable:
      return _driver.canInstallFromToast ? kToastAvailable : nil;
    case UpdateState::kDownloading:
      return _driver.sparkleShows ? nil : kToastDownloading;
    case UpdateState::kReadyToRestart:
      return _driver.canRelaunchFromToast || _immediateInstall ? kToastReady : nil;
    default:
      return nil;
  }
}

- (NSDictionary*)toastInfo {
  NSMutableDictionary* info = [NSMutableDictionary dictionary];
  if (NSString* stage = [self toastStage]) {
    info[@"toastStage"] = stage;
  }
  if (_state == UpdateState::kDownloading && _driver.progress >= 0) {
    info[@"progress"] = @(_driver.progress);
  }
  return info;
}

- (void)performToastAction:(NSString*)action {
  if (![self ensureStarted]) {
    return;
  }
  if ([action isEqualToString:@"download"]) {
    [_driver installFromToast];
  } else if ([action isEqualToString:@"relaunch"]) {
    [self relaunchToInstallUpdate];
  }
}

- (void)userDriverDidChange {
  [self postState];
}

- (BOOL)supportsGentleScheduledUpdateReminders {
  return YES;
}

// A scheduled check's update shows in the window's toast, which downloads it
// in place; a check the person starts is always Sparkle's own window.
- (BOOL)standardUserDriverShouldHandleShowingScheduledUpdate:(SUAppcastItem*)update
                                         andInImmediateFocus:(BOOL)immediateFocus {
  return NO;
}

- (void)standardUserDriverWillHandleShowingUpdate:(BOOL)handleShowingUpdate
                                        forUpdate:(SUAppcastItem*)update
                                            state:(SPUUserUpdateState*)state {
  _driver.sparkleShows = handleShowingUpdate;
}

- (void)setState:(UpdateState)state {
  _state = state;
  if (state != UpdateState::kChecking) {
    _settledAt = base::TimeTicks::Now();
    [self flushReplies];
  }
  [self postState];
}

- (void)postState {
  NSString* status = [self settingsStatus];
  NSString* detail = [self settingsDetail];
  NSMutableDictionary* info = [[self toastInfo] mutableCopy];
  info[@"status"] = status;
  if (detail) {
    info[@"detail"] = detail;
  }
  [NSNotificationCenter.defaultCenter
      postNotificationName:@"AuxSparkleUpdaterStateDidChangeNotification"
                    object:self
                  userInfo:info];
}

- (void)flushReplies {
  if (_replies.count == 0) {
    return;
  }
  NSArray<void (^)(NSString*, NSString*)>* replies = _replies;
  _replies = [NSMutableArray array];
  NSString* status = [self settingsStatus];
  NSString* detail = [self settingsDetail];
  for (void (^reply)(NSString*, NSString*) in replies) {
    reply(status, detail);
  }
}

- (NSString*)settingsStatus {
  switch (_state) {
    case UpdateState::kIdle:
      return @"idle";
    case UpdateState::kChecking:
      return @"checking";
    case UpdateState::kUpToDate:
      return @"updated";
    case UpdateState::kAvailable:
      return @"update_available";
    case UpdateState::kDownloading:
      return @"updating";
    case UpdateState::kReadyToRestart:
    case UpdateState::kRestarting:
      return @"nearly_updated";
    case UpdateState::kWaitingForTask:
      return @"deferred";
    case UpdateState::kFailed:
      return @"failed";
  }
}

- (NSString*)settingsDetail {
  switch (_state) {
    case UpdateState::kIdle:
      return nil;
    case UpdateState::kChecking:
      return l10n_util::GetNSString(IDS_AUX_UPDATE_CHECKING);
    case UpdateState::kUpToDate:
      return l10n_util::GetNSString(IDS_AUX_UPDATE_UP_TO_DATE);
    case UpdateState::kAvailable:
      return _offeredBuild.length
                 ? l10n_util::GetNSStringF(IDS_AUX_UPDATE_BUILD_AVAILABLE,
                                           base::SysNSStringToUTF16(_offeredBuild))
                 : l10n_util::GetNSString(IDS_AUX_UPDATE_AVAILABLE);
    case UpdateState::kDownloading:
      return l10n_util::GetNSString(IDS_AUX_UPDATE_DOWNLOADING);
    case UpdateState::kReadyToRestart:
      return l10n_util::GetNSString(IDS_AUX_UPDATE_READY);
    case UpdateState::kWaitingForTask:
      return l10n_util::GetNSString(IDS_AUX_UPDATE_WAITING);
    case UpdateState::kRestarting:
      return l10n_util::GetNSString(IDS_AUX_UPDATE_RESTARTING);
    case UpdateState::kFailed:
      return _failure ?: l10n_util::GetNSString(IDS_AUX_UPDATE_CHECK_FAILED);
  }
}

- (NSString*)feedURLStringForUpdater:(SPUUpdater*)updater {
  const auto value = base::Environment::Create()->GetVar(kTestFeedVariable);
  if (!value) {
    return nil;
  }
  const GURL url(*value);
  if (!url.is_valid() || !url.SchemeIsHTTPOrHTTPS() ||
      (url.host() != "127.0.0.1" && url.host() != "localhost")) {
    LOG(ERROR) << "Aux update: ignoring a test feed that isn't on loopback";
    return nil;
  }
  return base::SysUTF8ToNSString(url.spec());
}

- (void)updater:(SPUUpdater*)updater didFindValidUpdate:(SUAppcastItem*)item {
  _offeredBuild = [item.versionString copy];
  _immediateInstall = nil;
  [self setState:UpdateState::kAvailable];
}

- (void)updaterDidNotFindUpdate:(SPUUpdater*)updater error:(NSError*)error {
  [self setState:UpdateState::kUpToDate];
}

- (void)updater:(SPUUpdater*)updater
    willDownloadUpdate:(SUAppcastItem*)item
           withRequest:(NSMutableURLRequest*)request {
  [self setState:UpdateState::kDownloading];
}

- (void)updater:(SPUUpdater*)updater
    failedToDownloadUpdate:(SUAppcastItem*)item
                     error:(NSError*)error {
  _failure = l10n_util::GetNSString(IDS_AUX_UPDATE_DOWNLOAD_FAILED);
  [self setState:UpdateState::kFailed];
}

- (void)userDidCancelDownload:(SPUUpdater*)updater {
  [self setState:UpdateState::kIdle];
}

- (void)updater:(SPUUpdater*)updater didExtractUpdate:(SUAppcastItem*)item {
  [self setState:UpdateState::kReadyToRestart];
}

// A quietly downloaded update: it installs when Aux quits either way, and the
// toast's Relaunch Now installs it at once (through the task wait above).
// Taking it means Sparkle doesn't also present it in a window of its own.
- (BOOL)updater:(SPUUpdater*)updater
           willInstallUpdateOnQuit:(SUAppcastItem*)item
        immediateInstallationBlock:(void (^)(void))immediateInstallHandler {
  _immediateInstall = immediateInstallHandler;
  [self setState:UpdateState::kReadyToRestart];
  return YES;
}

- (void)updater:(SPUUpdater*)updater willInstallUpdate:(SUAppcastItem*)item {
  [self setState:UpdateState::kRestarting];
}

- (void)updater:(SPUUpdater*)updater didAbortWithError:(NSError*)error {
  if (error.code == kNoUpdateError) {
    [self setState:UpdateState::kUpToDate];
    return;
  }
  if (error.code == kInstallationCanceledError) {
    [self setState:UpdateState::kIdle];
    return;
  }
  LOG(ERROR) << "Aux update: stopped with error " << error.code << ": "
             << base::SysNSStringToUTF8(error.localizedDescription);
  if (_state == UpdateState::kFailed) {
    return;
  }
  if (_state == UpdateState::kChecking || _state == UpdateState::kIdle ||
      _state == UpdateState::kUpToDate) {
    _failure = l10n_util::GetNSString(IDS_AUX_UPDATE_CHECK_FAILED);
  } else if (_state == UpdateState::kDownloading) {
    _failure = l10n_util::GetNSString(IDS_AUX_UPDATE_DOWNLOAD_FAILED);
  } else {
    _failure = l10n_util::GetNSString(IDS_AUX_UPDATE_INSTALL_FAILED);
  }
  [self setState:UpdateState::kFailed];
}

- (void)updater:(SPUUpdater*)updater
    didFinishUpdateCycleForUpdateCheck:(SPUUpdateCheck)updateCheck
                                 error:(NSError*)error {
  if (_state == UpdateState::kChecking) {
    [self setState:UpdateState::kIdle];
  }
}

- (void)toggleAutomaticChecks {
  if (![self ensureStarted]) {
    return;
  }
  SPUUpdater* updater = _updater;
  updater.automaticallyChecksForUpdates = !updater.automaticallyChecksForUpdates;
}

- (void)setBetaChannelEnabled:(BOOL)enabled {
  [[NSUserDefaults standardUserDefaults]
      setObject:(enabled ? @"beta" : @"stable")
         forKey:kAuxUpdateChannelKey];
  if (_updater) {
    [_updater resetUpdateCycle];
  }
}

@end
