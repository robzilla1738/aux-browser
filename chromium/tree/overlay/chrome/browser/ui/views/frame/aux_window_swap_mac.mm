// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_window_swap.h"

#import <AppKit/AppKit.h>
#import <objc/runtime.h>

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "base/auto_reset.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/task/single_thread_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/ui/browser_window/public/browser_collection_observer.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/vertical_tab_strip_state_controller.h"
#include "chrome/browser/ui/views/frame/aux_live_folders.h"
#include "chrome/browser/ui/views/frame/aux_window_swap_machine.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/common/pref_names.h"
#include "components/prefs/pref_registry_simple.h"
#include "components/prefs/pref_service.h"
#import "components/remote_cocoa/app_shim/browser_native_widget_window_mac.h"
#include "components/viz/common/frame_timing_details.h"
#include "content/public/browser/web_contents.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/common/extension.h"
#include "extensions/common/manifest.h"
#include "extensions/common/mojom/api_permission_id.mojom.h"
#include "extensions/common/permissions/permissions_data.h"
#include "ui/base/base_window.h"
#include "ui/compositor/compositor.h"
#include "ui/gfx/scoped_animation_duration_scale_mode.h"
#include "ui/views/widget/widget.h"

namespace aux {
class FrameSwaps;
}  // namespace aux

// Keeps a frame's swaps on its shown window; they move with it.
@interface AuxFrameSwapsHolder : NSObject
- (instancetype)initWithSwaps:(std::unique_ptr<aux::FrameSwaps>)swaps;
- (aux::FrameSwaps*)swaps;
@end

namespace aux {
namespace {
// The windows put away behind a shown one, kept on the shown window. Strings,
// so no merged constant can share their addresses.
const char kPutAwayKey[] = "aux.window_swap.put_away";
// Profile folders of put-away isolated Spaces deferred at startup (not yet
// loaded into a window), kept on the frame's shown window.
const char kDeferredPutAwayKey[] = "aux.window_swap.deferred_put_away";
// A restored put-away window held unseen by RestoredFrames before orderOut.
const char kRestoredHeldKey[] = "aux.window_swap.restored_held";
// A window opened for a swap, still settling its own startup frame.
const char kUnsettledKey[] = "aux.window_swap.unsettled";
// A window's own animation behavior, held while a swap brings it in.
const char kBehaviorKey[] = "aux.window_swap.behavior";
// The frame's swaps, on its shown window.
const char kSwapsKey[] = "aux.window_swap.swaps";
// Local State: [{"shown": <profile folder>, "put_away": [<profile folder>, …],
// "frame": [x, y, width, height]}, …]. A profile can have a window in more than
// one frame, so a window is known by its profile and the frame it fills.
const char kFramesPref[] = "aux.window_swap.frames";
// Local State: isolated profile folders observed with active background work
// (pinned tabs, app windows, Web Push, Live Folders, or background extensions)
// that must load eagerly on the next startup under the no-nerf floor.
const char kBackgroundProfilesPref[] = "aux.window_swap.background_profiles";
// Local State: explicit always-eager profile folders (not overwritten by
// Chromium; reserved for external callers such as daemon scheduled routines).
const char kAlwaysEagerProfilesPref[] = "aux.window_swap.always_eager_profiles";
// Safety backstop interval and overall timeout for restored window settling
// (primary wakeups are event-driven via BrowserCollectionObserver and NSWindow
// notifications).
constexpr base::TimeDelta kRestoreFallbackPoll = base::Seconds(1);
constexpr base::TimeDelta kRestoreLimit = base::Seconds(30);
// How long a restored put-away window waits for its frame's shown one before
// it is shown itself (that Space didn't come back: deleted, or not restored).
constexpr base::TimeDelta kShownWait = base::Seconds(10);
// Longest a swap waits for the incoming window's first frame.
constexpr base::TimeDelta kDrawWait = base::Milliseconds(300);
// Longest a swap from full screen waits for the incoming window's own.
constexpr base::TimeDelta kFullScreenWait = base::Seconds(3);
// How a new window's startup frame changes are waited out: if it already sits
// at the shown window's exact frame and receives no move/resize, settle after
// a brief check; otherwise wait the full quiet window (and never past limit).
constexpr base::TimeDelta kSettleMatchedQuiet = base::Milliseconds(25);
constexpr base::TimeDelta kSettleQuiet = base::Milliseconds(150);
constexpr base::TimeDelta kSettleLimit = base::Milliseconds(2500);
// How long a shown window's frame stays still before the windows put away
// behind it take that frame and the record is written again.
constexpr base::TimeDelta kFollowQuiet = base::Milliseconds(200);

// Waits out a new window's startup frame changes from its own move and resize
// notifications, then runs `done`. Owns itself until then.
class FrameSettle {
 public:
  static void Start(NSWindow* window,
                    std::optional<NSRect> expected_frame,
                    base::OnceClosure done) {
    auto* settle = new FrameSettle(window, expected_frame, std::move(done));
    const bool already_matched =
        expected_frame.has_value() &&
        (window.styleMask & NSWindowStyleMaskFullScreen) == 0 &&
        NSEqualRects(window.frame, *expected_frame);
    if (!already_matched) {
      settle->expected_frame_.reset();
    }
    settle->Restart(already_matched ? kSettleMatchedQuiet : kSettleQuiet);
  }
  ~FrameSettle() {
    for (id observer in observers_) [NSNotificationCenter.defaultCenter removeObserver:observer];
  }

 private:
  FrameSettle(NSWindow* window,
              std::optional<NSRect> expected_frame,
              base::OnceClosure done)
      : window_(window),
        expected_frame_(expected_frame),
        done_(std::move(done)) {
    // Delivered on the posting (main) thread, so never after this is gone.
    auto changed = ^(NSNotification*) {
      expected_frame_.reset();
      Restart(kSettleQuiet);
    };
    for (NSNotificationName name : {NSWindowDidMoveNotification, NSWindowDidResizeNotification})
      [observers_ addObject:[NSNotificationCenter.defaultCenter addObserverForName:name
                                                                            object:window
                                                                             queue:nil
                                                                        usingBlock:changed]];
    limit_.Start(FROM_HERE, kSettleLimit,
                 base::BindOnce(&FrameSettle::Finish, base::Unretained(this)));
  }
  void Restart(base::TimeDelta delay) {
    quiet_.Start(FROM_HERE, delay,
                 base::BindOnce(&FrameSettle::OnQuiet, base::Unretained(this)));
  }
  void OnQuiet() {
    if (expected_frame_.has_value()) {
      NSWindow* window = window_;
      if (window && ((window.styleMask & NSWindowStyleMaskFullScreen) != 0 ||
                     !NSEqualRects(window.frame, *expected_frame_))) {
        expected_frame_.reset();
        Restart(kSettleQuiet);
        return;
      }
    }
    Finish();
  }
  void Finish() {
    if (!done_) return;
    quiet_.Stop();
    limit_.Stop();
    for (id observer in observers_) [NSNotificationCenter.defaultCenter removeObserver:observer];
    [observers_ removeAllObjects];
    auto done = std::move(done_);
    // The timers are still running this call; they go on the next task.
    base::SingleThreadTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, this);
    std::move(done).Run();
  }
  NSWindow* __weak window_ = nil;
  std::optional<NSRect> expected_frame_;
  NSMutableArray* __strong observers_ = [NSMutableArray array];
  base::OnceClosure done_;
  base::OneShotTimer quiet_, limit_;
};

// The layout prefs that belong to the window rather than the profile.
constexpr const char* kLayoutPrefs[] = {
    prefs::kVerticalTabsEnabled, prefs::kVerticalTabsCollapsedState,
    prefs::kVerticalTabsUncollapsedWidth, prefs::kVerticalTabsExpandOnHoverEnabled,
    "aux.minimal_ui_enabled", "aux.sidebar_navigation_enabled",
    "aux.sidebar_address_position",
};

views::Widget* WidgetOf(BrowserWindowInterface& browser) {
  auto* view = BrowserView::GetBrowserViewForBrowser(&browser);
  return view ? view->GetWidget() : nullptr;
}

NSWindow* NativeWindow(BrowserWindowInterface& browser) {
  auto* widget = WidgetOf(browser);
  return widget ? widget->GetNativeWindow().GetNativeNSWindow() : nil;
}

BrowserWindowInterface* BrowserFor(NSWindow* window) {
  BrowserWindowInterface* found = nullptr;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation([&](BrowserWindowInterface* browser) {
    if (NativeWindow(*browser) != window) return true;
    found = browser;
    return false;
  });
  return found;
}

NSHashTable<NSWindow*>* PutAway(NSWindow* window) {
  NSHashTable<NSWindow*>* windows = objc_getAssociatedObject(window, kPutAwayKey);
  if (!windows) {
    windows = [NSHashTable weakObjectsHashTable];
    objc_setAssociatedObject(window, kPutAwayKey, windows, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
  return windows;
}

NSMutableOrderedSet<NSString*>* DeferredPutAway(NSWindow* window) {
  NSMutableOrderedSet<NSString*>* deferred =
      objc_getAssociatedObject(window, kDeferredPutAwayKey);
  if (!deferred) {
    deferred = [NSMutableOrderedSet orderedSet];
    objc_setAssociatedObject(window, kDeferredPutAwayKey, deferred,
                             OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
  return deferred;
}

bool RemoveDeferredFromWindow(NSWindow* window, std::string_view space) {
  if (!window || space.empty()) return false;
  NSMutableOrderedSet<NSString*>* deferred =
      objc_getAssociatedObject(window, kDeferredPutAwayKey);
  if (!deferred.count) return false;
  NSString* key = [[NSString alloc] initWithBytes:space.data()
                                           length:space.size()
                                         encoding:NSUTF8StringEncoding];
  if (!key || ![deferred containsObject:key]) return false;
  [deferred removeObject:key];
  return true;
}

// Deferred profile folders chosen at startup that have not yet attached to a
// restored shown window. Kept so SaveActiveProfiles() and early Quits never
// drop deferred Spaces before RestoredFrames settles.
std::vector<std::string>& StartupPendingDeferred() {
  static base::NoDestructor<std::vector<std::string>> pending;
  return *pending;
}

void RemoveStartupPendingDeferred(std::string_view space) {
  if (space.empty()) return;
  std::erase(StartupPendingDeferred(), space);
}

bool IsValidStoredProfile(std::string_view space) {
  if (space.empty()) return false;
  auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (!manager) return false;
  const base::FilePath path =
      manager->user_data_dir().Append(base::FilePath::FromUTF8Unsafe(space));
  const ProfileAttributesEntry* entry =
      manager->GetProfileAttributesStorage().GetProfileAttributesWithPath(path);
  return entry && !entry->IsOmitted() && !entry->IsEphemeral();
}

bool HasNormalBrowserForSpace(std::string_view space) {
  if (space.empty()) return false;
  bool found = false;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
      [&](BrowserWindowInterface* browser) {
        if (browser->GetType() == BrowserWindowInterface::TYPE_NORMAL &&
            browser->GetProfile() &&
            browser->GetProfile()->GetBaseName().AsUTF8Unsafe() == space) {
          found = true;
          return false;
        }
        return true;
      });
  return found;
}

std::string SpaceOf(NSWindow* window);

// The shown window whose frame `window` belongs to: itself, or the one it is
// put away behind.
NSWindow* ShownWindowOf(NSWindow* window) {
  if (window.visible) return window;
  for (NSWindow* shown in NSApp.windows) {
    if (shown.visible && [objc_getAssociatedObject(shown, kPutAwayKey) containsObject:window])
      return shown;
  }
  return window;
}

BrowserNativeWidgetWindow* BrowserFrame(NSWindow* window) {
  return [window isKindOfClass:BrowserNativeWidgetWindow.class]
             ? (BrowserNativeWidgetWindow*)window : nil;
}

void JoinFrame(NSWindow* shown, NSWindow* next) {
  BrowserNativeWidgetWindow* current = BrowserFrame(shown);
  BrowserNativeWidgetWindow* frame = current.auxFrameWindow ?: current;
  BrowserNativeWidgetWindow* incoming = BrowserFrame(next);
  incoming.auxFrameWindow = incoming == frame ? nil : frame;
}

void PresentFrame(NSWindow* next) {
  BrowserNativeWidgetWindow* incoming = BrowserFrame(next);
  BrowserNativeWidgetWindow* frame = incoming.auxFrameWindow ?: incoming;
  frame.auxPresentedWindow = frame == incoming ? nil : incoming;
  // AppKit can announce focus as soon as a Space starts drawing, before
  // its window takes over. Notify observers of the committed focus after
  // ordering finishes. A superseded swap must never reclaim focus.
  __weak BrowserNativeWidgetWindow* presented = incoming;
  dispatch_async(dispatch_get_main_queue(), ^{
    BrowserNativeWidgetWindow* window = presented;
    if (!window || !window.visible)
      return;
    BrowserNativeWidgetWindow* owner = window.auxFrameWindow ?: window;
    if ((owner.auxPresentedWindow ?: owner) != window)
      return;
    NSAccessibilityPostNotification(owner, NSAccessibilityTitleChangedNotification);
    if (window.isKeyWindow && NSApp.active)
      NSAccessibilityPostNotification(NSApp, NSAccessibilityFocusedWindowChangedNotification);
  });
}

void PutBehind(NSWindow* shown, NSWindow* next) {
  // Whatever the old window had put away now sits behind the new one.
  NSHashTable<NSWindow*>* behind = PutAway(next);
  [behind addObject:shown];
  for (NSWindow* window in PutAway(shown).allObjects) {
    if (window != next) [behind addObject:window];
  }
  [PutAway(shown) removeAllObjects];
  [behind removeObject:next];
  if (NSMutableOrderedSet<NSString*>* deferred =
          objc_getAssociatedObject(shown, kDeferredPutAwayKey);
      deferred.count) {
    NSMutableOrderedSet<NSString*>* next_deferred = DeferredPutAway(next);
    for (NSString* name in deferred.array) [next_deferred addObject:name];
    [deferred removeAllObjects];
  }
  if (const std::string next_space = SpaceOf(next); !next_space.empty()) {
    RemoveDeferredFromWindow(next, next_space);
  }
  shown.excludedFromWindowsMenu = YES;
  next.excludedFromWindowsMenu = NO;
}

void HoldBehavior(NSWindow* window) {
  if (window.animationBehavior == NSWindowAnimationBehaviorNone) return;
  objc_setAssociatedObject(window, kBehaviorKey, @(window.animationBehavior),
                           OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  window.animationBehavior = NSWindowAnimationBehaviorNone;
}

// The window's own animation behavior, if a swap held it.
void RestoreBehavior(NSWindow* window) {
  NSNumber* behavior = objc_getAssociatedObject(window, kBehaviorKey);
  if (!behavior) return;
  window.animationBehavior = static_cast<NSWindowAnimationBehavior>(behavior.integerValue);
  objc_setAssociatedObject(window, kBehaviorKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

void TakeOver(NSWindow* shown, NSWindow* next) {
  // A swap, not a window opening and another closing: no zoom either way.
  const NSWindowAnimationBehavior shown_behavior = shown.animationBehavior;
  shown.animationBehavior = NSWindowAnimationBehaviorNone;
  next.animationBehavior = NSWindowAnimationBehaviorNone;
  next.alphaValue = 1;
  [next makeKeyAndOrderFront:nil];
  [shown orderOut:nil];
  shown.animationBehavior = shown_behavior;
  RestoreBehavior(next);
  PutBehind(shown, next);
}

// The profile folder of the Space a window belongs to, or empty.
std::string SpaceOf(NSWindow* window) {
  BrowserWindowInterface* browser = BrowserFor(window);
  return browser && browser->GetProfile() ? browser->GetProfile()->GetBaseName().AsUTF8Unsafe()
                                          : std::string();
}

// A window's frame in whole points, as Local State keeps it and restore gives it back.
NSRect WholeFrame(NSWindow* window) {
  return NSIntegralRect(window.frame);
}

FrameRect FrameRectOf(NSWindow* window) {
  const NSRect frame = WholeFrame(window);
  return {static_cast<int>(NSMinX(frame)), static_cast<int>(NSMinY(frame)),
          static_cast<int>(NSWidth(frame)), static_cast<int>(NSHeight(frame))};
}

std::set<std::string> LoadProfileNameSet(const PrefService& state, const char* pref) {
  std::set<std::string> names;
  if (!state.FindPreference(pref)) return names;
  for (const base::Value& entry : state.GetList(pref)) {
    if (entry.is_string() && !entry.GetString().empty()) {
      names.insert(entry.GetString());
    }
  }
  return names;
}

std::set<std::string> LoadEagerBackgroundProfiles(const PrefService& state) {
  std::set<std::string> eager = LoadProfileNameSet(state, kBackgroundProfilesPref);
  for (const std::string& name : LoadProfileNameSet(state, kAlwaysEagerProfilesPref)) {
    eager.insert(name);
  }
  return eager;
}

// Returns whether `profile` currently has active background work that must load
// eagerly on the next startup under the strict no-nerf floor (pinned tabs, app
// windows, Web Push subscriptions, Live Folders, or background extensions).
// Returns std::nullopt when Live Folders is enabled and organization/marks are
// still loading, so a quick Quit preserves prior state instead of clearing it.
std::optional<bool> HasActiveBackgroundWork(Profile* profile) {
  if (!profile || profile->IsOffTheRecord() || !profile->IsRegularProfile())
    return false;
  bool has_pinned_or_app = false;
  ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
      [&](BrowserWindowInterface* browser) {
        if (browser->GetProfile() != profile) return true;
        const auto type = browser->GetType();
        if (type == BrowserWindowInterface::TYPE_APP ||
            type == BrowserWindowInterface::TYPE_APP_POPUP) {
          has_pinned_or_app = true;
          return false;
        }
        if (type == BrowserWindowInterface::TYPE_NORMAL) {
          if (auto* model = browser->GetTabStripModel();
              model && model->IndexOfFirstNonPinnedTab() > 0) {
            has_pinned_or_app = true;
            return false;
          }
        }
        return true;
      });
  if (has_pinned_or_app) return true;

  if (PrefService* prefs = profile->GetPrefs();
      prefs && prefs->FindPreference(prefs::kPushMessagingAppIdentifierMap) &&
      !prefs->GetDict(prefs::kPushMessagingAppIdentifierMap).empty()) {
    return true;
  }

  if (auto* manager = g_browser_process ? g_browser_process->profile_manager()
                                        : nullptr) {
    if (const auto* entry = manager->GetProfileAttributesStorage()
                                .GetProfileAttributesWithPath(profile->GetPath());
        entry && entry->GetBackgroundStatus()) {
      return true;
    }
  }
  if (auto* registry = extensions::ExtensionRegistry::Get(profile)) {
    for (const auto& extension : registry->enabled_extensions()) {
      if (!extension ||
          extensions::Manifest::IsComponentLocation(extension->location())) {
        continue;
      }
      if (extension->permissions_data()->HasAPIPermission(
              extensions::mojom::APIPermissionID::kBackground)) {
        return true;
      }
    }
  }

  if (experiments::IsOn(profile, experiments::Experiment::kLiveFolders)) {
    auto* org = organization::OrganizationProfileServiceFactory::
        GetForProfileIfExists(profile);
    if (!org || org->loading() || !org->model()) return std::nullopt;
    auto* live_folders = AuxLiveFolders::IfExists(profile);
    if (!live_folders || !live_folders->has_loaded_marks()) return std::nullopt;
    for (const auto& [id, entry] : org->model()->snapshot().entries) {
      if (!entry.archived && live_folders->FolderMark(id) != nullptr) {
        return true;
      }
    }
  }
  return false;
}

void RecordBackgroundProfiles(PrefService& state,
                              const std::set<std::string>& deferred_profiles) {
  auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  if (!manager || !state.FindPreference(kBackgroundProfilesPref)) return;
  const std::set<std::string> previous =
      LoadProfileNameSet(state, kBackgroundProfilesPref);
  std::map<std::string, std::optional<bool>> loaded_status;
  for (Profile* profile : manager->GetLoadedProfiles()) {
    if (!profile || profile->IsOffTheRecord() || !profile->IsRegularProfile()) continue;
    const std::string name = profile->GetBaseName().AsUTF8Unsafe();
    if (name.empty() || name == organization::kDefaultGroup) continue;
    loaded_status.emplace(name, HasActiveBackgroundWork(profile));
  }
  const std::set<std::string> updated =
      UpdateBackgroundWorkProfiles(previous, loaded_status, deferred_profiles);
  base::ListValue list;
  for (const std::string& name : updated) list.Append(name);
  state.SetList(kBackgroundProfilesPref, std::move(list));
}

class RestoredFrames;
RestoredFrames* g_active_restored_frames = nullptr;
void AppendUnsettledRestoredFrames(base::ListValue& frames,
                                   const std::set<std::string>& recorded_put_away,
                                   std::set<std::string>& deferred_set);

// Keeps each frame's shown and put-away Spaces (live and deferred) in Local
// State, for the next launch. Quitting closes windows one by one; the record
// stays as it was at Quit. Full-screen, minimized, and hidden frames are kept
// too so quitting in any of those states still puts their Spaces back behind
// the shown one.
void RecordFramesImpl(bool allow_during_quit) {
  PrefService* state = g_browser_process ? g_browser_process->local_state() : nullptr;
  if (!state) return;
  if (!allow_during_quit &&
      (browser_shutdown::IsTryingToQuit() || browser_shutdown::HasShutdownStarted())) {
    return;
  }
  if (allow_during_quit && browser_shutdown::HasShutdownStarted()) return;
  NSHashTable<NSWindow*>* all_put_away = [NSHashTable weakObjectsHashTable];
  for (NSWindow* window in NSApp.windows) {
    NSHashTable<NSWindow*>* behind = objc_getAssociatedObject(window, kPutAwayKey);
    for (NSWindow* hidden in behind.allObjects) [all_put_away addObject:hidden];
  }
  base::ListValue frames;
  std::set<std::string> deferred_set;
  std::set<std::string> recorded_put_away;
  for (NSWindow* shown in NSApp.windows) {
    NSHashTable<NSWindow*>* windows = objc_getAssociatedObject(shown, kPutAwayKey);
    NSMutableOrderedSet<NSString*>* deferred =
        objc_getAssociatedObject(shown, kDeferredPutAwayKey);
    if ((!windows.count && !deferred.count) || [all_put_away containsObject:shown]) continue;
    const std::string space = SpaceOf(shown);
    if (space.empty()) continue;
    base::ListValue put_away;
    std::set<std::string> seen;
    for (NSWindow* window in windows.allObjects) {
      std::string name = SpaceOf(window);
      if (!name.empty() && name != space && seen.insert(name).second) {
        recorded_put_away.insert(name);
        put_away.Append(std::move(name));
      }
    }
    for (NSString* entry in deferred.array) {
      std::string name = entry ? std::string(entry.UTF8String) : std::string();
      if (!name.empty() && name != space && IsValidStoredProfile(name) &&
          !HasNormalBrowserForSpace(name) && seen.insert(name).second) {
        deferred_set.insert(name);
        recorded_put_away.insert(name);
        put_away.Append(std::move(name));
      }
    }
    const NSRect frame = WholeFrame(shown);
    if (!put_away.empty()) {
      frames.Append(
          base::DictValue()
              .Set("shown", space)
              .Set("put_away", std::move(put_away))
              .Set("full_screen", (shown.styleMask & NSWindowStyleMaskFullScreen) != 0)
              .Set("frame", base::ListValue()
                                .Append(static_cast<int>(NSMinX(frame)))
                                .Append(static_cast<int>(NSMinY(frame)))
                                .Append(static_cast<int>(NSWidth(frame)))
                                .Append(static_cast<int>(NSHeight(frame)))));
    }
  }
  AppendUnsettledRestoredFrames(frames, recorded_put_away, deferred_set);
  for (const std::string& pending : StartupPendingDeferred()) {
    if (IsValidStoredProfile(pending) && !HasNormalBrowserForSpace(pending)) {
      deferred_set.insert(pending);
    }
  }
  state->SetList(kFramesPref, std::move(frames));
  RecordBackgroundProfiles(*state, deferred_set);
}

void RecordFrames() {
  RecordFramesImpl(/*allow_during_quit=*/false);
}

std::vector<RecordedFrame> LoadRecordedFrames(const PrefService& state) {
  std::vector<RecordedFrame> frames;
  for (const base::Value& entry : state.GetList(kFramesPref)) {
    const base::DictValue* dict = entry.GetIfDict();
    const std::string* shown = dict ? dict->FindString("shown") : nullptr;
    const base::ListValue* put_away = dict ? dict->FindList("put_away") : nullptr;
    const base::ListValue* rect = dict ? dict->FindList("frame") : nullptr;
    if (!shown || shown->empty() || !put_away) continue;
    RecordedFrame frame;
    frame.shown = *shown;
    frame.full_screen = dict->FindBool("full_screen").value_or(false);
    if (rect && rect->size() == 4 &&
        std::ranges::all_of(*rect, &base::Value::is_int)) {
      frame.rect = {(*rect)[0].GetInt(), (*rect)[1].GetInt(),
                    (*rect)[2].GetInt(), (*rect)[3].GetInt()};
    }
    std::set<std::string> seen;
    for (const base::Value& space : *put_away) {
      if (space.is_string() && !space.GetString().empty() &&
          space.GetString() != *shown && seen.insert(space.GetString()).second) {
        frame.put_away.push_back(space.GetString());
      }
    }
    if (!frame.put_away.empty()) frames.push_back(std::move(frame));
  }
  return frames;
}

// A shown window moved or changed size: the windows put away behind it take
// its frame, so their own saved bounds follow, and the record is written with
// it. Both halves: the next launch knows a put-away window by its Space and
// the rectangle it comes back at (RestoredFrames::WasPutAway).
void FollowShownFrames() {
  for (NSWindow* shown in NSApp.windows) {
    NSHashTable<NSWindow*>* windows = objc_getAssociatedObject(shown, kPutAwayKey);
    if (!shown.visible || !windows.count || (shown.styleMask & NSWindowStyleMaskFullScreen) != 0)
      continue;
    const NSRect frame = shown.frame;
    for (NSWindow* window in windows.allObjects) {
      // One still leaving full screen is put away at the frame's size later.
      if (window.visible || (window.styleMask & NSWindowStyleMaskFullScreen) != 0 ||
          NSEqualRects(window.frame, frame)) {
        continue;
      }
      [window setFrame:frame display:NO];
    }
  }
  RecordFrames();
}

// A drag or a live resize reports many times; the frames follow once it rests.
void FollowShownFramesSoon() {
  static base::NoDestructor<base::OneShotTimer> quiet;
  quiet->Start(FROM_HERE, kFollowQuiet, base::BindOnce(&FollowShownFrames));
}

// A window a swap is about to open: invisible, with no opening zoom, until
// it has settled the frame its own startup gives it and takes over.
class PrepareObserver : public BrowserCollectionObserver {
 public:
  PrepareObserver(Profile& profile, NSWindow* shown)
      : profile_(profile.GetWeakPtr()), shown_(shown) {
    observation_.Observe(GlobalBrowserCollection::GetInstance());
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce(&PrepareObserver::Stop, weak_.GetWeakPtr()), base::Seconds(15));
  }
  void OnBrowserCreated(BrowserWindowInterface* browser) override {
    if (!profile_ || browser->GetProfile() != profile_.get() ||
        browser->GetType() != BrowserWindowInterface::TYPE_NORMAL) {
      return;
    }
    if (NSWindow* window = NativeWindow(*browser)) {
      window.alphaValue = 0;
      HoldBehavior(window);
      if (NSWindow* shown = shown_) {
        JoinFrame(shown, window);
        [window setFrame:shown.frame display:NO];
      }
      objc_setAssociatedObject(window, kUnsettledKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    delete this;
  }
  base::WeakPtr<PrepareObserver> GetWeakPtr() { return weak_.GetWeakPtr(); }
  void Stop() { delete this; }

 private:
  base::WeakPtr<Profile> profile_;
  NSWindow* __weak shown_;
  base::ScopedObservation<GlobalBrowserCollection, BrowserCollectionObserver> observation_{this};
  base::WeakPtrFactory<PrepareObserver> weak_{this};
};
}  // namespace

// One frame's swaps (SM-45): runs WindowSwapMachine's effects on its windows
// and reports what happened back to it.
class FrameSwaps {
 public:
  using Done = base::OnceCallback<void(BrowserWindowInterface*)>;
  using Machine = WindowSwapMachine;

  explicit FrameSwaps(BrowserWindowInterface& shown) : shown_(shown.GetWeakPtr()) {}
  ~FrameSwaps() {
    StopPresenting();
    // Posted: this goes with its window, from inside AppKit.
    for (auto& [id, done] : waiters_)
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce([](Done done) { std::move(done).Run(nullptr); }, std::move(done)));
  }

  static FrameSwaps& For(BrowserWindowInterface& browser, NSWindow* window) {
    NSWindow* shown = ShownWindowOf(window);
    if (FrameSwaps* swaps = Of(shown)) return *swaps;
    BrowserWindowInterface* owner = shown == window ? &browser : BrowserFor(shown);
    AuxFrameSwapsHolder* holder = [[AuxFrameSwapsHolder alloc]
        initWithSwaps:std::make_unique<FrameSwaps>(owner ? *owner : browser)];
    objc_setAssociatedObject(shown, kSwapsKey, holder, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    return *[holder swaps];
  }
  static FrameSwaps* Of(NSWindow* shown) {
    AuxFrameSwapsHolder* holder = objc_getAssociatedObject(shown, kSwapsKey);
    return holder ? [holder swaps] : nullptr;
  }

  void Request(const std::string& target, AuxSwapResolver resolve, Done done) {
    const int waiter = ++next_waiter_;
    waiters_.emplace(waiter, std::move(done));
    resolvers_[target] = std::move(resolve);
    const auto alive = weak_.GetWeakPtr();
    Dispatch({Machine::EventType::kRequested, 0, target, waiter});
    // A request that joined the swap in flight needs no resolver of its own;
    // only a queued one keeps it. One made while a step runs waits its turn.
    if (alive && !dispatching_ && machine_.queued() != target) resolvers_.erase(target);
  }
  void FrameClosing() { Dispatch({Machine::EventType::kFrameClosed}); }

 private:
  void Dispatch(Machine::Event event) {
    events_.push_back(std::move(event));
    if (dispatching_) return;
    dispatching_ = true;
    const auto alive = weak_.GetWeakPtr();
    while (!events_.empty()) {
      const auto next = std::move(events_.front());
      events_.pop_front();
      for (const auto& effect : machine_.Transition(next)) {
        Run(effect);
        if (!alive) return;
      }
    }
    dispatching_ = false;
  }
  void Report(Machine::EventType type, uint64_t attempt) { Dispatch({type, attempt}); }
  base::OnceClosure ReportLater(Machine::EventType type, uint64_t attempt) {
    return base::BindOnce(&FrameSwaps::Report, weak_.GetWeakPtr(), type, attempt);
  }

  void Run(const Machine::Effect& effect) {
    switch (effect.type) {
      case Machine::EffectType::kResolve:
        return Resolve(effect.attempt, effect.target);
      case Machine::EffectType::kSettle:
        return Settle(effect.attempt);
      case Machine::EffectType::kPresent:
        return Present(effect.attempt);
      case Machine::EffectType::kTakeOver:
        return TakeOverFrame(effect.attempt);
      case Machine::EffectType::kPutAway:
        return PutAwayWindow(effect.attempt);
      case Machine::EffectType::kFinish: {
        // A queued swap that was replaced never resolves.
        if (effect.attempt == 0) resolvers_.erase(effect.target);
        const auto alive = weak_.GetWeakPtr();
        for (int waiter : effect.waiters) {
          auto found = waiters_.find(waiter);
          if (found == waiters_.end()) continue;
          auto done = std::move(found->second);
          waiters_.erase(found);
          std::move(done).Run(effect.success ? shown_.get() : nullptr);
          if (!alive) return;
        }
        return;
      }
    }
  }

  BrowserWindowInterface* IncomingOf(uint64_t attempt) const {
    const auto found = windows_.find(attempt);
    return found == windows_.end() ? nullptr : found->second.get();
  }
  NSWindow* WindowOf(uint64_t attempt) const {
    auto* browser = IncomingOf(attempt);
    return browser ? NativeWindow(*browser) : nil;
  }

  void Resolve(uint64_t attempt, const std::string& target) {
    auto resolve = resolvers_.find(target);
    if (resolve == resolvers_.end() || !shown_) return Report(Machine::EventType::kResolveFailed, attempt);
    auto run = std::move(resolve->second);
    resolvers_.erase(resolve);
    std::move(run).Run(*shown_, base::BindOnce(&FrameSwaps::Resolved, weak_.GetWeakPtr(), attempt));
  }
  void Resolved(uint64_t attempt, BrowserWindowInterface* window) {
    NSWindow* next = window ? NativeWindow(*window) : nil;
    if (!next) return Report(Machine::EventType::kResolveFailed, attempt);
    if (window != shown_.get()) windows_[attempt] = window->GetWeakPtr();
    Machine::Event event{Machine::EventType::kResolved, attempt};
    event.shown = window == shown_.get();
    event.opened = objc_getAssociatedObject(next, kUnsettledKey) != nil;
    Dispatch(std::move(event));
  }

  void Settle(uint64_t attempt) {
    NSWindow* next = WindowOf(attempt);
    if (!next) return Report(Machine::EventType::kLost, attempt);
    NSWindow* shown = shown_ ? NativeWindow(*shown_) : nil;
    std::optional<NSRect> expected_frame;
    if (shown && (shown.styleMask & NSWindowStyleMaskFullScreen) == 0) {
      expected_frame = shown.frame;
    }
    // Opened for this swap: its startup frame changes (restored bounds, zoom)
    // finish out of sight first.
    FrameSettle::Start(next, expected_frame, base::BindOnce(
        [](base::WeakPtr<FrameSwaps> swaps, uint64_t attempt) {
          if (!swaps) return;
          NSWindow* next = swaps->WindowOf(attempt);
          if (next) objc_setAssociatedObject(next, kUnsettledKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
          swaps->Report(next ? Machine::EventType::kSettled : Machine::EventType::kLost, attempt);
        }, weak_.GetWeakPtr(), attempt));
  }

  void Present(uint64_t attempt) {
    NSWindow* shown = shown_ ? NativeWindow(*shown_) : nil;
    NSWindow* next = WindowOf(attempt);
    auto* to = IncomingOf(attempt);
    if (!shown || !next) return Report(Machine::EventType::kLost, attempt);
    JoinFrame(shown, next);
    MatchAuxWindowLayout(*shown_, *to);
    presenting_ = attempt;
    full_screen_ = false;
    if ((shown.styleMask & NSWindowStyleMaskFullScreen) != 0) {
      if ((next.styleMask & NSWindowStyleMaskFullScreen) != 0)
        return Report(Machine::EventType::kPresented, attempt);
      // A full-screen window has its own Space: the incoming window takes a
      // full screen of its own, then the old one leaves full screen.
      full_screen_ = true;
      Report(Machine::EventType::kEnteringFullScreen, attempt);
      const base::WeakPtr<FrameSwaps> weak = weak_.GetWeakPtr();
      entered_ = [NSNotificationCenter.defaultCenter
          addObserverForName:NSWindowDidEnterFullScreenNotification
                      object:next
                       queue:nil
                  usingBlock:^(NSNotification*) {
                    if (weak) weak->Report(Machine::EventType::kPresented, attempt);
                  }];
      timeout_.Start(FROM_HERE, kFullScreenWait, ReportLater(Machine::EventType::kTimedOut, attempt));
      [next orderWindow:NSWindowBelow relativeTo:shown.windowNumber];
      [next toggleFullScreen:nil];
      return;
    }
    // Put away in full screen earlier; it comes back as a normal window.
    if ((next.styleMask & NSWindowStyleMaskFullScreen) != 0) [next toggleFullScreen:nil];
    [next setFrame:shown.frame display:NO];
    // No zoom as it comes in (TakeOver puts the window's own behavior back).
    HoldBehavior(next);
    // Behind the shown window it counts as hidden, and a hidden page isn't
    // drawn: it would come in empty and fill in a moment later. Its page keeps
    // drawing, as a captured page does, until it has taken over.
    content::WebContents* page =
        to->GetTabStripModel() ? to->GetTabStripModel()->GetActiveWebContents() : nullptr;
    keep_drawing_ = page ? page->IncrementCapturerCount(gfx::Size(), /*stay_hidden=*/false,
                                                        /*stay_awake=*/true, /*is_activity=*/false)
                         : base::ScopedClosureRunner();
    [next orderWindow:NSWindowBelow relativeTo:shown.windowNumber];
    if (auto* widget = WidgetOf(*to); widget && widget->GetCompositor()) {
      widget->GetRootView()->SchedulePaint();
      // The first frame after the page wakes may still embed its old, empty
      // surface; the one after carries what it drew.
      widget->GetCompositor()->RequestSuccessfulPresentationTimeForNextFrame(base::BindOnce(
          [](base::WeakPtr<views::Widget> widget, base::OnceClosure drawn,
             const viz::FrameTimingDetails&) {
            ui::Compositor* compositor = widget ? widget->GetCompositor() : nullptr;
            if (!compositor) return std::move(drawn).Run();
            compositor->ScheduleFullRedraw();
            compositor->RequestSuccessfulPresentationTimeForNextFrame(base::BindOnce(
                [](base::OnceClosure drawn, const viz::FrameTimingDetails&) {
                  std::move(drawn).Run();
                }, std::move(drawn)));
          },
          widget->GetWeakPtr(), ReportLater(Machine::EventType::kPresented, attempt)));
    }
    timeout_.Start(FROM_HERE, kDrawWait, ReportLater(Machine::EventType::kTimedOut, attempt));
  }
  void StopPresenting() {
    presenting_ = 0;
    timeout_.Stop();
    keep_drawing_.RunAndReset();
    if (entered_) [NSNotificationCenter.defaultCenter removeObserver:entered_];
    entered_ = nil;
  }

  void TakeOverFrame(uint64_t attempt) {
    // The frame as it is now, not as it was when the swap was asked for.
    NSWindow* shown = shown_ ? NativeWindow(*shown_) : nil;
    NSWindow* next = WindowOf(attempt);
    base::WeakPtr<BrowserWindowInterface> to;
    if (const auto found = windows_.find(attempt); found != windows_.end()) to = found->second;
    const bool full_screen = full_screen_;
    StopPresenting();
    if (!shown || !next || !shown.visible) return Report(Machine::EventType::kLost, attempt);
    PresentFrame(next);
    if (full_screen && (shown.styleMask & NSWindowStyleMaskFullScreen) != 0) {
      // The old window leaves full screen out of sight and is put away,
      // unless a swap back has made it the shown window again meanwhile.
      // The tokens hold the block and the block holds them, until it has run:
      // once, when the window has left full screen or closes before it does.
      // The window itself is held weakly.
      NSMutableArray* tokens = [NSMutableArray array];
      __weak NSWindow* leaving = shown;
      auto left = ^(NSNotification* note) {
        for (id token in tokens) [NSNotificationCenter.defaultCenter removeObserver:token];
        [tokens removeAllObjects];
        NSWindow* window = leaving;
        if (window && [note.name isEqualToString:NSWindowDidExitFullScreenNotification] && !Of(window))
          [window orderOut:nil];
      };
      for (NSNotificationName name : {NSWindowDidExitFullScreenNotification, NSWindowWillCloseNotification})
        [tokens addObject:[NSNotificationCenter.defaultCenter addObserverForName:name
                                                                           object:shown
                                                                            queue:nil
                                                                       usingBlock:left]];
      next.alphaValue = 1;
      RestoreBehavior(next);
      [shown toggleFullScreen:nil];
      PutBehind(shown, next);
    } else {
      if ((shown.styleMask & NSWindowStyleMaskFullScreen) == 0 && !NSEqualRects(next.frame, shown.frame))
        [next setFrame:shown.frame display:NO];
      TakeOver(shown, next);
    }
    windows_.erase(attempt);
    // The swaps move with the frame to the window now shown.
    AuxFrameSwapsHolder* holder = objc_getAssociatedObject(shown, kSwapsKey);
    objc_setAssociatedObject(next, kSwapsKey, holder, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    objc_setAssociatedObject(shown, kSwapsKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    shown_ = to;
    RecordFrames();
    Report(Machine::EventType::kTookOver, attempt);
  }

  void PutAwayWindow(uint64_t attempt) {
    if (attempt == presenting_) StopPresenting();
    const auto found = windows_.find(attempt);
    if (found == windows_.end()) return;
    const auto window = found->second;
    windows_.erase(found);
    NSWindow* next = window ? NativeWindow(*window) : nil;
    if (!next || window.get() == shown_.get()) return;
    objc_setAssociatedObject(next, kUnsettledKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    RestoreBehavior(next);
    [next orderOut:nil];
    next.alphaValue = 1;
    next.excludedFromWindowsMenu = YES;
    if (NSWindow* shown = shown_ ? NativeWindow(*shown_) : nil) {
      // One window to the person: it closes with the frame.
      [PutAway(shown) addObject:next];
      RecordFrames();
    } else if (window->GetWindow()) {
      // The frame it was coming into has gone.
      window->GetWindow()->Close();
    }
  }

  base::WeakPtr<BrowserWindowInterface> shown_;
  Machine machine_;
  std::deque<Machine::Event> events_;
  bool dispatching_ = false;
  int next_waiter_ = 0;
  std::map<int, Done> waiters_;
  std::map<std::string, AuxSwapResolver> resolvers_;
  // Each attempt's incoming window, until it takes over or is put away.
  std::map<uint64_t, base::WeakPtr<BrowserWindowInterface>> windows_;
  // The attempt whose window is being presented, and what that holds.
  uint64_t presenting_ = 0;
  bool full_screen_ = false;
  base::ScopedClosureRunner keep_drawing_;
  id __strong entered_ = nil;
  base::OneShotTimer timeout_;
  base::WeakPtrFactory<FrameSwaps> weak_{this};
};

namespace {
// Clears a deferred Space from every window's deferred list once any path
// (swap, external link routing, macOS notification click, AppleScript) opens
// a normal browser window for its profile.
class DeferredHydrationWatcher final : public BrowserCollectionObserver {
 public:
  DeferredHydrationWatcher() {
    observation_.Observe(GlobalBrowserCollection::GetInstance());
  }
  void OnBrowserCreated(BrowserWindowInterface* browser) override {
    if (browser->GetType() != BrowserWindowInterface::TYPE_NORMAL || !browser->GetProfile()) {
      return;
    }
    const std::string space = browser->GetProfile()->GetBaseName().AsUTF8Unsafe();
    if (space.empty()) return;
    RemoveStartupPendingDeferred(space);
    bool removed = false;
    for (NSWindow* window in NSApp.windows) {
      removed |= RemoveDeferredFromWindow(window, space);
    }
    if (removed) {
      // Defer the check one turn so PrepareObserver (registered after this
      // watcher) can mark swap-opened windows unsettled before deciding whether
      // this was a non-swap open (external link routing, notification, script).
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(
                         [](base::WeakPtr<BrowserWindowInterface> opened) {
                           NSWindow* window = opened ? NativeWindow(*opened) : nil;
                           if (!window ||
                               objc_getAssociatedObject(window, kUnsettledKey) == nil) {
                             RecordFrames();
                           }
                         },
                         browser->GetWeakPtr()));
    }
  }

 private:
  base::ScopedObservation<GlobalBrowserCollection, BrowserCollectionObserver> observation_{this};
};

void EnsureDeferredWatcher() {
  static base::NoDestructor<DeferredHydrationWatcher> watcher;
  (void)watcher.get();
}

// One window to the person: what it put away closes with it, each through its
// browser's own close, so leave prompts and unload handlers run. A window
// whose page has a leave prompt to show comes back in the frame's place first,
// with the rest behind it: its prompt shows there, and Stay keeps it. (No
// download warning is skipped: on the Mac a regular profile's downloads carry
// on after its windows close.)
void ClosePutAway(NSArray<NSWindow*>* windows,
                  NSArray<NSString*>* deferred,
                  NSRect frame) {
  NSMutableArray<NSWindow*>* rest = [windows mutableCopy];
  while (rest.count) {
    NSWindow* window = rest.firstObject;
    [rest removeObjectAtIndex:0];
    if (window.visible) continue;
    BrowserWindowInterface* browser = BrowserFor(window);
    if (!browser || !browser->GetWindow()) {
      [window close];
      continue;
    }
    bool prompts = false;
    if (auto* model = browser->GetTabStripModel()) {
      for (int i = 0; i < model->count() && !prompts; ++i)
        prompts = model->GetWebContentsAt(i)->NeedToFireBeforeUnload();
    }
    if (prompts) {
      NSHashTable<NSWindow*>* behind = PutAway(window);
      for (NSWindow* other in rest) [behind addObject:other];
      NSMutableOrderedSet<NSString*>* kept_deferred = DeferredPutAway(window);
      for (NSString* name in deferred) [kept_deferred addObject:name];
      RestoreBehavior(window);
      window.alphaValue = 1;
      window.excludedFromWindowsMenu = NO;
      [window setFrame:frame display:NO];
      [window makeKeyAndOrderFront:nil];
      browser->GetWindow()->Close();
      return;
    }
    browser->GetWindow()->Close();
  }
}

void WatchClosing() {
  EnsureDeferredWatcher();
  static bool watching = false;
  if (watching) return;
  watching = true;
  [NSNotificationCenter.defaultCenter
      addObserverForName:NSWindowWillCloseNotification
                  object:nil
                   queue:nil
              usingBlock:^(NSNotification* note) {
                NSWindow* closing = note.object;
                // A swap in flight puts its window away first, so it closes too.
                if (FrameSwaps* swaps = FrameSwaps::Of(closing)) swaps->FrameClosing();
                NSHashTable<NSWindow*>* windows = objc_getAssociatedObject(closing, kPutAwayKey);
                NSMutableOrderedSet<NSString*>* deferred =
                    objc_getAssociatedObject(closing, kDeferredPutAwayKey);
                // Quitting closes every window through its own browser already.
                if ((!windows.count && !deferred.count) ||
                    browser_shutdown::IsTryingToQuit() ||
                    browser_shutdown::HasShutdownStarted())
                  return;
                NSArray<NSWindow*>* put_away = windows.allObjects;
                // A leave prompt can restore a parked window independently.
                for (NSWindow* parked in put_away) {
                  BrowserFrame(parked).auxPresentedWindow = nil;
                  BrowserFrame(parked).auxFrameWindow = nil;
                }
                NSArray<NSString*>* deferred_names = deferred.array;
                const NSRect frame = closing.frame;
                [windows removeAllObjects];
                [deferred removeAllObjects];
                // After this close, never inside it.
                dispatch_async(dispatch_get_main_queue(), ^{
                  ClosePutAway(put_away, deferred_names, frame);
                  RecordFrames();
                  if (auto* manager = g_browser_process ? g_browser_process->profile_manager()
                                                        : nullptr) {
                    manager->RefreshSavedActiveProfiles();
                  }
                });
              }];
  // A frame's put-away windows and its record follow the shown window as it
  // moves, changes size, or enters/exits full screen (a zoom or a tile resizes
  // with no live resize).
  for (NSNotificationName name : {NSWindowDidMoveNotification, NSWindowDidResizeNotification,
                                  NSWindowDidEndLiveResizeNotification,
                                  NSWindowDidEnterFullScreenNotification,
                                  NSWindowDidExitFullScreenNotification}) {
    [NSNotificationCenter.defaultCenter
        addObserverForName:name
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification* note) {
                  NSWindow* moved = note.object;
                  NSHashTable<NSWindow*>* windows = objc_getAssociatedObject(moved, kPutAwayKey);
                  NSMutableOrderedSet<NSString*>* deferred =
                      objc_getAssociatedObject(moved, kDeferredPutAwayKey);
                  if (windows.count || deferred.count) FollowShownFramesSoon();
                }];
  }
}
// Puts the last session's restored Space windows back as they were at Quit
// (PutAwayRestoredWindows). An eager put-away Space's window is kept unseen
// from the moment restore creates it; once its frame's shown window is on
// screen it goes behind that one, as a swap would have left it. Deferred
// put-away Spaces are never held and attach to their frame's shown window so
// swaps and Quit preserve them. Owns itself until settled or the wait runs out.
class RestoredFrames : public BrowserCollectionObserver {
 public:
  explicit RestoredFrames(std::vector<StartupRestoreFrame> frames)
      : frames_(std::move(frames)), first_back_(frames_.size()) {
    g_active_restored_frames = this;
    observation_.Observe(GlobalBrowserCollection::GetInstance());
    const base::WeakPtr<RestoredFrames> weak = weak_.GetWeakPtr();
    auto trigger = ^(NSNotification*) {
      if (weak) weak->ScheduleSettle();
    };
    for (NSNotificationName name : {
             NSWindowDidBecomeKeyNotification,
             NSWindowDidBecomeMainNotification,
             NSWindowDidExposeNotification,
             NSWindowDidMiniaturizeNotification,
             NSWindowDidDeminiaturizeNotification,
             NSWindowDidMoveNotification,
             NSWindowDidResizeNotification,
             NSWindowDidChangeOcclusionStateNotification,
             NSWindowWillCloseNotification,
         }) {
      [observers_ addObject:[NSNotificationCenter.defaultCenter
                                addObserverForName:name
                                            object:nil
                                             queue:nil
                                        usingBlock:trigger]];
    }
    poll_.Start(FROM_HERE, kRestoreFallbackPoll,
                base::BindRepeating(&RestoredFrames::Settle, base::Unretained(this)));
    limit_.Start(FROM_HERE, kRestoreLimit,
                 base::BindOnce(&RestoredFrames::Finish, base::Unretained(this)));
    ScheduleSettle();
  }
  ~RestoredFrames() override {
    for (id observer in observers_) {
      [NSNotificationCenter.defaultCenter removeObserver:observer];
    }
    [observers_ removeAllObjects];
    if (g_active_restored_frames == this) g_active_restored_frames = nullptr;
  }

  void AppendUnsettled(base::ListValue& out_frames,
                       const std::set<std::string>& recorded_put_away,
                       std::set<std::string>& deferred_set) const {
    for (const StartupRestoreFrame& frame : frames_) {
      if (frame.eager.shown.empty()) continue;
      base::ListValue put_away;
      std::set<std::string> seen;
      for (const std::string& space : frame.eager.put_away) {
        if (!space.empty() && space != frame.eager.shown &&
            !recorded_put_away.contains(space) && seen.insert(space).second) {
          put_away.Append(space);
        }
      }
      for (const std::string& space : frame.deferred_put_away) {
        if (!space.empty() && space != frame.eager.shown &&
            !recorded_put_away.contains(space) && IsValidStoredProfile(space) &&
            !HasNormalBrowserForSpace(space) && seen.insert(space).second) {
          deferred_set.insert(space);
          put_away.Append(space);
        }
      }
      if (put_away.empty()) continue;
      out_frames.Append(
          base::DictValue()
              .Set("shown", frame.eager.shown)
              .Set("put_away", std::move(put_away))
              .Set("full_screen", frame.eager.full_screen)
              .Set("frame", base::ListValue()
                                .Append(frame.eager.rect.x)
                                .Append(frame.eager.rect.y)
                                .Append(frame.eager.rect.width)
                                .Append(frame.eager.rect.height)));
    }
  }

  void OnBrowserCreated(BrowserWindowInterface* browser) override {
    if (browser->GetType() != BrowserWindowInterface::TYPE_NORMAL || !browser->GetProfile()) return;
    const std::string space = browser->GetProfile()->GetBaseName().AsUTF8Unsafe();
    NSWindow* window = NativeWindow(*browser);
    if (window && ShouldHoldRestoredWindow(EagerFrames(), space, FrameRectOf(window))) {
      window.alphaValue = 0;
      HoldBehavior(window);
      objc_setAssociatedObject(window, kRestoredHeldKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      [held_ addObject:window];
    }
    ScheduleSettle();
  }

 private:
  struct Snapshot {
    std::vector<RestoredWindowCandidate> candidates;
    std::map<uint64_t, NSWindow*> windows;
  };

  std::vector<RecordedFrame> EagerFrames() const {
    std::vector<RecordedFrame> eager;
    eager.reserve(frames_.size());
    for (const StartupRestoreFrame& frame : frames_) eager.push_back(frame.eager);
    return eager;
  }

  Snapshot LiveCandidates() const {
    Snapshot snapshot;
    for (NSWindow* window in NSApp.windows) {
      if (!window.visible && !window.miniaturized) continue;
      if ([finished_shown_ containsObject:window]) continue;
      std::string space = SpaceOf(window);
      if (space.empty()) continue;
      const uint64_t id = reinterpret_cast<uintptr_t>((__bridge void*)window);
      snapshot.candidates.push_back(
          {id, std::move(space), FrameRectOf(window),
           [held_ containsObject:window]});
      snapshot.windows.emplace(id, window);
    }
    return snapshot;
  }

  void Release(NSWindow* window) {
    window.alphaValue = 1;
    RestoreBehavior(window);
    objc_setAssociatedObject(window, kRestoredHeldKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    [held_ removeObject:window];
  }

  void AttachDeferred(NSWindow* shown, StartupRestoreFrame& frame) {
    if (!shown || frame.deferred_put_away.empty()) return;
    const std::string shown_space = SpaceOf(shown);
    NSMutableOrderedSet<NSString*>* deferred = DeferredPutAway(shown);
    for (const std::string& space : frame.deferred_put_away) {
      RemoveStartupPendingDeferred(space);
      if (space.empty() || space == shown_space || !IsValidStoredProfile(space) ||
          HasNormalBrowserForSpace(space)) {
        continue;
      }
      if (NSString* key = [[NSString alloc] initWithBytes:space.data()
                                                   length:space.size()
                                                 encoding:NSUTF8StringEncoding]) {
        [deferred addObject:key];
      }
    }
    frame.deferred_put_away.clear();
    WatchClosing();
  }

  void PutBehindShown(NSWindow* shown, NSWindow* window) {
    BrowserWindowInterface* from = BrowserFor(shown);
    BrowserWindowInterface* to = BrowserFor(window);
    if (from && to) MatchAuxWindowLayout(*from, *to);
    if ((shown.styleMask & NSWindowStyleMaskFullScreen) == 0 &&
        (window.styleMask & NSWindowStyleMaskFullScreen) == 0) {
      [window setFrame:shown.frame display:NO];
    }
    JoinFrame(shown, window);
    const BOOL was_key = window.isKeyWindow;
    [window orderOut:nil];
    Release(window);
    window.excludedFromWindowsMenu = YES;
    [PutAway(shown) addObject:window];
    if (was_key && NSApp.isActive && shown.visible) {
      [shown makeKeyAndOrderFront:nil];
    }
    WatchClosing();
  }

  void ScheduleSettle() {
    if (finished_ || settling_ || settle_scheduled_) return;
    settle_scheduled_ = true;
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(&RestoredFrames::RunScheduledSettle, weak_.GetWeakPtr()));
  }

  void RunScheduledSettle() {
    settle_scheduled_ = false;
    if (finished_) return;
    Settle();
  }

  // Puts away each frame's restored windows once its shown window is up.
  void Settle() {
    if (finished_ || settling_) return;
    base::AutoReset<bool> settling(&settling_, true);
    const Snapshot snapshot = LiveCandidates();
    const base::TimeTicks now = base::TimeTicks::Now();
    base::TimeTicks earliest_shown_wait;
    std::set<uint64_t> claimed;
    for (size_t i = 0; i < frames_.size();) {
      const std::vector<RecordedFrame> eager_frames = EagerFrames();
      StartupRestoreFrame& frame = frames_[i];
      auto shown_id = MatchRestoredShownWindow(eager_frames, i, snapshot.candidates, claimed);
      NSWindow* shown = shown_id ? snapshot.windows.at(*shown_id) : nil;
      if (!shown) {
        std::optional<uint64_t> fallback_id;
        auto back = std::ranges::find_if(frame.eager.put_away, [&](const std::string& space) {
          fallback_id = MatchRestoredPutAwayWindow(eager_frames, i, space, snapshot.candidates,
                                                   claimed, 0);
          return fallback_id.has_value();
        });
        if (back != frame.eager.put_away.end() && first_back_[i].is_null())
          first_back_[i] = now;
        if (back != frame.eager.put_away.end() && now - first_back_[i] >= kShownWait) {
          frame.eager.shown = *back;
          shown_id = fallback_id;
          shown = snapshot.windows.at(*shown_id);
          Release(shown);
          frame.eager.put_away.erase(back);
        } else if (back != frame.eager.put_away.end() && !first_back_[i].is_null()) {
          if (earliest_shown_wait.is_null() || first_back_[i] < earliest_shown_wait) {
            earliest_shown_wait = first_back_[i];
          }
        }
      }
      if (shown && ![held_ containsObject:shown]) {
        claimed.insert(*shown_id);
        AttachDeferred(shown, frame);
        std::erase_if(frame.eager.put_away, [&](const std::string& space) {
          if (space == frame.eager.shown) return true;
          const auto put_id = MatchRestoredPutAwayWindow(
              eager_frames, i, space, snapshot.candidates, claimed, *shown_id);
          if (!put_id) return false;
          claimed.insert(*put_id);
          PutBehindShown(shown, snapshot.windows.at(*put_id));
          return true;
        });
      }
      if (frame.eager.put_away.empty() && frame.deferred_put_away.empty()) {
        if (shown) [finished_shown_ addObject:shown];
        frames_.erase(frames_.begin() + static_cast<ptrdiff_t>(i));
        first_back_.erase(first_back_.begin() + static_cast<ptrdiff_t>(i));
      } else {
        ++i;
      }
    }
    if (frames_.empty()) {
      Finish();
      return;
    }
    if (!earliest_shown_wait.is_null()) {
      const base::TimeDelta delay =
          std::max(base::TimeDelta(), (earliest_shown_wait + kShownWait) - now);
      shown_wait_timer_.Start(
          FROM_HERE, delay,
          base::BindOnce(&RestoredFrames::Settle, base::Unretained(this)));
    } else {
      shown_wait_timer_.Stop();
    }
  }

  // The wait is over: a frame whose shown Space never came back shows the
  // first of its windows that did, with the rest behind it.
  void Finish() {
    if (finished_) return;
    finished_ = true;
    poll_.Stop();
    shown_wait_timer_.Stop();
    limit_.Stop();
    weak_.InvalidateWeakPtrs();
    for (id observer in observers_) {
      [NSNotificationCenter.defaultCenter removeObserver:observer];
    }
    [observers_ removeAllObjects];
    const Snapshot snapshot = LiveCandidates();
    const std::vector<RecordedFrame> eager_frames = EagerFrames();
    std::set<uint64_t> claimed;
    NSWindow* fallback_shown = nil;
    for (const auto& candidate : snapshot.candidates) {
      if (!candidate.held) {
        fallback_shown = snapshot.windows.at(candidate.id);
        break;
      }
    }
    for (size_t i = 0; i < frames_.size(); ++i) {
      StartupRestoreFrame& frame = frames_[i];
      auto shown_id = MatchRestoredShownWindow(eager_frames, i, snapshot.candidates, claimed);
      NSWindow* shown = shown_id ? snapshot.windows.at(*shown_id) : nil;
      if (shown) {
        claimed.insert(*shown_id);
        if ([held_ containsObject:shown]) Release(shown);
      }
      for (const std::string& space : frame.eager.put_away) {
        const auto put_id = MatchRestoredPutAwayWindow(
            eager_frames, i, space, snapshot.candidates, claimed, shown_id.value_or(0));
        if (!put_id) continue;
        NSWindow* window = snapshot.windows.at(*put_id);
        claimed.insert(*put_id);
        if (!shown) {
          shown_id = put_id;
          shown = window;
          Release(shown);
        } else {
          PutBehindShown(shown, window);
        }
      }
      if (!shown) shown = fallback_shown;
      if (shown) {
        AttachDeferred(shown, frame);
      } else {
        for (const std::string& space : frame.deferred_put_away) {
          RemoveStartupPendingDeferred(space);
        }
        frame.deferred_put_away.clear();
      }
    }
    StartupPendingDeferred().clear();
    for (NSWindow* window in held_.allObjects) Release(window);
    observation_.Reset();
    if (g_active_restored_frames == this) g_active_restored_frames = nullptr;
    RecordFrames();
    if (auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr) {
      manager->RefreshSavedActiveProfiles();
    }
    // The timers may be running this call; this goes on the next task.
    base::SingleThreadTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, this);
  }

  std::vector<StartupRestoreFrame> frames_;
  std::vector<base::TimeTicks> first_back_;
  NSHashTable<NSWindow*>* __strong held_ = [NSHashTable weakObjectsHashTable];
  NSHashTable<NSWindow*>* __strong finished_shown_ = [NSHashTable weakObjectsHashTable];
  NSMutableArray* __strong observers_ = [NSMutableArray array];
  bool finished_ = false;
  bool settling_ = false;
  bool settle_scheduled_ = false;
  base::RepeatingTimer poll_;
  base::OneShotTimer shown_wait_timer_;
  base::OneShotTimer limit_;
  base::ScopedObservation<GlobalBrowserCollection, BrowserCollectionObserver> observation_{this};
  base::WeakPtrFactory<RestoredFrames> weak_{this};
};

void AppendUnsettledRestoredFrames(base::ListValue& frames,
                                   const std::set<std::string>& recorded_put_away,
                                   std::set<std::string>& deferred_set) {
  if (g_active_restored_frames) {
    g_active_restored_frames->AppendUnsettled(frames, recorded_put_away, deferred_set);
  }
}
}  // namespace

void RegisterWindowSwapLocalStatePrefs(PrefRegistrySimple* registry) {
  registry->RegisterListPref(kFramesPref);
  registry->RegisterListPref(kBackgroundProfilesPref);
  registry->RegisterListPref(kAlwaysEagerProfilesPref);
}

void PutAwayRestoredWindows() {
  if (g_active_restored_frames) return;
  PrefService* state = g_browser_process ? g_browser_process->local_state() : nullptr;
  if (!state) return;
  std::vector<RecordedFrame> frames = LoadRecordedFrames(*state);
  // Drop put-away entries whose profile was deleted so RestoredFrames never
  // polls for a Space that cannot open.
  for (RecordedFrame& frame : frames) {
    std::erase_if(frame.put_away,
                  [](const std::string& space) { return !IsValidStoredProfile(space); });
  }
  std::erase_if(frames, [](const RecordedFrame& frame) { return frame.put_away.empty(); });
  if (frames.empty()) {
    StartupPendingDeferred().clear();
    return;
  }
  const std::set<std::string> deferred(StartupPendingDeferred().begin(),
                                       StartupPendingDeferred().end());
  auto split = SplitRestoredFramesForStartup(frames, deferred);
  if (split.empty()) {
    StartupPendingDeferred().clear();
    return;
  }
  EnsureDeferredWatcher();
  new RestoredFrames(std::move(split));
}

std::vector<std::string> SelectStartupProfilesForAux(
    const PrefService& local_state,
    const std::vector<std::string>& last_active_profiles,
    std::string_view last_used_profile) {
  // Only defer put-away Spaces during startup / zero-window restore, never when
  // windows are already open (preserves mid-session callers & browsertests).
  if (last_active_profiles.empty() ||
      GlobalBrowserCollection::GetInstance()->GetSize() > 0) {
    return last_active_profiles;
  }
  const std::vector<RecordedFrame> frames = LoadRecordedFrames(local_state);
  if (frames.empty()) {
    StartupPendingDeferred().clear();
    return last_active_profiles;
  }
  const bool background_recorded =
      local_state.HasPrefPath(kBackgroundProfilesPref);
  const std::set<std::string> background_profiles =
      LoadEagerBackgroundProfiles(local_state);
  const StartupProfilePlan plan = ComputeStartupProfilePlan(
      last_active_profiles, last_used_profile, frames, background_profiles,
      background_recorded);
  StartupPendingDeferred().clear();
  for (const std::string& name : plan.deferred) {
    if (IsValidStoredProfile(name)) {
      StartupPendingDeferred().push_back(name);
    }
  }
  if (!StartupPendingDeferred().empty()) {
    EnsureDeferredWatcher();
  }
  return plan.eager;
}

bool HasPendingStartupDeferredSpaces() {
  return !StartupPendingDeferred().empty();
}

std::vector<std::string> GetDeferredPutAwayProfilesForAux() {
  NSHashTable<NSWindow*>* all_put_away = [NSHashTable weakObjectsHashTable];
  for (NSWindow* window in NSApp.windows) {
    NSHashTable<NSWindow*>* behind = objc_getAssociatedObject(window, kPutAwayKey);
    for (NSWindow* hidden in behind.allObjects) [all_put_away addObject:hidden];
  }
  std::vector<std::string> result;
  std::set<std::string> seen;
  auto add = [&](const std::string& name) {
    if (!name.empty() && IsValidStoredProfile(name) &&
        !HasNormalBrowserForSpace(name) && seen.insert(name).second) {
      result.push_back(name);
    }
  };
  for (NSWindow* shown in NSApp.windows) {
    if ([all_put_away containsObject:shown]) continue;
    NSMutableOrderedSet<NSString*>* deferred =
        objc_getAssociatedObject(shown, kDeferredPutAwayKey);
    for (NSString* entry in deferred.array) {
      if (entry && entry.UTF8String) add(entry.UTF8String);
    }
  }
  for (const std::string& name : StartupPendingDeferred()) add(name);
  return result;
}

void RecordWindowSwapStateBeforeQuit() {
  if (auto* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr) {
    for (Profile* profile : manager->GetLoadedProfiles()) {
      if (profile && !profile->IsOffTheRecord() && profile->IsRegularProfile()) {
        organization::SyncSpaceDirectoryColors(*profile);
      }
    }
  }
  RecordFramesImpl(/*allow_during_quit=*/true);
}

bool IsAuxWindowPutAway(BrowserWindowInterface& browser) {
  NSWindow* window = NativeWindow(browser);
  if (!window) return false;
  if (objc_getAssociatedObject(window, kRestoredHeldKey) != nil) return true;
  for (NSWindow* shown in NSApp.windows) {
    if ([objc_getAssociatedObject(shown, kPutAwayKey) containsObject:window]) {
      return true;
    }
  }
  return false;
}

std::vector<Profile*> OrderStartupProfilesForAux(
    const std::vector<Profile*>& profiles,
    Profile* last_used_profile) {
  if (profiles.size() <= 1) return profiles;
  PrefService* state = g_browser_process ? g_browser_process->local_state() : nullptr;
  const std::vector<RecordedFrame> frames =
      state ? LoadRecordedFrames(*state) : std::vector<RecordedFrame>();
  std::vector<std::string> names;
  names.reserve(profiles.size());
  for (Profile* profile : profiles) {
    names.push_back(profile ? profile->GetBaseName().AsUTF8Unsafe() : std::string());
  }
  const std::string last_used =
      last_used_profile ? last_used_profile->GetBaseName().AsUTF8Unsafe() : std::string();
  const std::vector<size_t> indices =
      OrderStartupProfileIndices(names, last_used, frames);
  std::vector<Profile*> ordered;
  ordered.reserve(indices.size());
  for (size_t index : indices) ordered.push_back(profiles[index]);
  return ordered;
}

base::ScopedClosureRunner PrepareAuxGroupWindow(BrowserWindowInterface& from, Profile& to) {
  NSWindow* shown = NativeWindow(from);
  if (!shown) return base::ScopedClosureRunner();
  auto* observer = new PrepareObserver(to, shown);
  return base::ScopedClosureRunner(base::BindOnce(
      [](base::WeakPtr<PrepareObserver> observer) {
        if (observer) observer->Stop();
      }, observer->GetWeakPtr()));
}

BrowserWindowInterface* FindAuxGroupWindow(BrowserWindowInterface& shown, Profile& profile) {
  if (shown.GetProfile() == &profile) return &shown;
  NSWindow* frame = NativeWindow(shown);
  if (!frame) return nullptr;
  for (NSWindow* parked in PutAway(frame)) {
    auto* browser = BrowserFor(parked);
    if (browser && browser->GetProfile() == &profile &&
        browser->GetType() == BrowserWindowInterface::TYPE_NORMAL)
      return browser;
  }
  return nullptr;
}

void MatchAuxWindowLayoutPrefs(BrowserWindowInterface& from, Profile& to) {
  PrefService* source = from.GetProfile()->GetPrefs();
  PrefService* target = to.GetPrefs();
  if (!source || !target || source == target) return;
  for (const char* name : kLayoutPrefs) {
    const base::Value* value = source->GetUserPrefValue(name);
    if (value) target->Set(name, *value);
    else target->ClearPref(name);
  }
}

void MatchAuxWindowLayout(BrowserWindowInterface& from, BrowserWindowInterface& to) {
  if (&from == &to || !to.GetProfile()) return;
  // Snap, don't animate: the window being matched isn't the one on screen.
  gfx::ScopedAnimationDurationScaleMode snap(gfx::ScopedAnimationDurationScaleMode::ZERO_DURATION);
  MatchAuxWindowLayoutPrefs(from, *to.GetProfile());
  auto* source = tabs::VerticalTabStripStateController::From(&from);
  auto* target = tabs::VerticalTabStripStateController::From(&to);
  if (!source || !target) return;
  if (target->GetUncollapsedWidth() != source->GetUncollapsedWidth())
    target->SetUncollapsedWidth(source->GetUncollapsedWidth());
  if (target->IsCollapsed() != source->IsCollapsed()) target->RequestCollapse(source->IsCollapsed());
  if (auto* widget = WidgetOf(to)) widget->LayoutRootViewIfNecessary();
}

void RequestAuxWindowSwap(BrowserWindowInterface& from, const std::string& target,
                          AuxSwapResolver resolve,
                          base::OnceCallback<void(BrowserWindowInterface*)> done) {
  NSWindow* window = NativeWindow(from);
  if (!window) {
    std::move(done).Run(nullptr);
    return;
  }
  WatchClosing();
  FrameSwaps::For(from, window).Request(target, std::move(resolve), std::move(done));
}
}  // namespace aux

@implementation AuxFrameSwapsHolder {
  std::unique_ptr<aux::FrameSwaps> _swaps;
}
- (instancetype)initWithSwaps:(std::unique_ptr<aux::FrameSwaps>)swaps {
  if ((self = [super init])) _swaps = std::move(swaps);
  return self;
}
- (aux::FrameSwaps*)swaps {
  return _swaps.get();
}
@end
