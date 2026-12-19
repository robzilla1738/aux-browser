#import <AppKit/AppKit.h>
#include "AuxCliOpenCommand.h"
#include "AuxCliOpenArguments.h"
#include "chrome/browser/aux/ordinary_startup_build.h"
#include "chrome/browser/aux/routing/routing_service.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "AuxCliManualProfileApproval.h"
#include "base/process/mac/aux_browser_descendant_cli_membership.h"
#include "chrome/browser/aux/cli/AuxCliIngress.h"
#include "chrome/browser/aux/cli/AuxCliWire.h"
#include "chrome/browser/aux/AuxSelectedStateHome.h"
#include "chrome/browser/aux/profile_identity.h"
#include "base/callback_list.h"
#include "base/functional/bind.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/notreached.h"
#include "base/scoped_observation.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/supports_user_data.h"
#include "base/task/single_thread_task_runner.h"
#include "base/threading/thread.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/aux/actor/aux_actor_window.h"
#include "chrome/browser/aux/aux_startup_marks.h"
#include "chrome/browser/aux/browser_platform.h"
#include "chrome/browser/aux/organization/space_directory.h"
#include "base/files/file_path.h"
#include "chrome/browser/extensions/webstore_install_with_prompt.h"
#include "chrome/browser/supervised_user/supervised_user_browser_utils.h"
#include "chrome/common/pref_names.h"
#include "components/crx_file/id_util.h"
#include "components/prefs/pref_service.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/browser/unpacked_installer.h"
#include "extensions/common/extension.h"
#include "extensions/common/manifest.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/browser/profiles/profile_attributes_storage.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "chrome/browser/profiles/profile_observer.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/navigator/browser_navigator.h"
#include "chrome/browser/ui/navigator/browser_navigator_params.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/frame/aux_native_task_feed.h"
#include "chrome/browser/ui/views/frame/aux_setup_window.h"
#include "components/sessions/content/session_tab_helper.h"
#include "components/sessions/core/session_id.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents.h"
#include "ui/base/base_window.h"
#include "ui/base/window_open_disposition.h"
#include "ui/base/page_transition_types.h"
#include "url/gurl.h"
#include "ui/gfx/native_ui_types.h"
#include <signal.h>
#include <unistd.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <map>
#include <memory>
#include <set>
#include <utility>
#include <vector>
namespace aux::cli {
class NativeOpenOperation;
namespace {
const pid_t kProcess = getpid();
constexpr size_t kPendingLimit = 64;
constexpr std::array<const char*, 6> kDaemonStates = {
    "stopped", "starting", "authenticating", "ready", "failed", "stopping"};
std::map<NativeOpenOperation*,std::shared_ptr<NativeOpenOperation>>& Pending(){
  static auto* pending = new std::map<NativeOpenOperation*,std::shared_ptr<NativeOpenOperation>>;
  return *pending;
}
bool admission_closed = true;  // Actual admission mutation stays on UI.
struct OpenCounters {
  std::atomic_bool started{false},closed{true},receiver_running{false};
  std::atomic_uint64_t queued{0},profile_operations{0};
};
OpenCounters& Counters(){static auto* counters=new OpenCounters;return *counters;}
bool ActualNativeReady(){
  const auto state=aux::peer::InspectNativeBrowserShutdown();
  return getpid()==kProcess && !state.wrong_process && !state.admission_closed &&
      !state.sequence_uncertain && state.admitted_generation &&
      aux::peer::ReadNativeSelectedStateHome().route==aux::peer::SelectedStateHomeRoute::current;
}
// The first ActualNativeReady() condition that fails, or empty when ready.
// Only refusals call it, so a refused query can say which guard held.
std::string_view NativeNotReadyReason(){
  const auto state=aux::peer::InspectNativeBrowserShutdown();
  if(getpid()!=kProcess||state.wrong_process)return "wrong-process";
  if(state.admission_closed)return "browser-admission-closed";
  if(state.sequence_uncertain)return "sequence-uncertain";
  if(!state.admitted_generation)return "not-admitted";
  switch(aux::peer::ReadNativeSelectedStateHome().route){
    case aux::peer::SelectedStateHomeRoute::current:return {};
    case aux::peer::SelectedStateHomeRoute::unselected:return "state-home-unselected";
    case aux::peer::SelectedStateHomeRoute::unavailable:return "state-home-unavailable";
    case aux::peer::SelectedStateHomeRoute::closed:return "state-home-closed";
    case aux::peer::SelectedStateHomeRoute::wrongProcess:return "state-home-wrong-process";
  }
  return "state-home-unknown";
}
bool UsableWindow(BrowserWindowInterface* window){
  return window && window->GetType()==BrowserWindowInterface::TYPE_NORMAL &&
      window->GetProfile() && window->GetProfile()->IsRegularProfile() &&
      !window->GetProfile()->IsOffTheRecord() && window->GetWindow() &&
      window->GetWindow()->IsVisible();
}
base::WeakPtr<BrowserWindowInterface> SelectActualWindow(const std::string& selector){
  auto* collection=GlobalBrowserCollection::GetInstance();
  if(!collection || !g_browser_process || !g_browser_process->profile_manager())return{};
  if(selector.empty()){
    auto* active=collection->GetActiveBrowser();
    return UsableWindow(active)?active->GetWeakPtr():base::WeakPtr<BrowserWindowInterface>();
  }
  // The one data group `selector` names as aux list prints it (a group's or a
  // Space's id or name); a name more than one group answers to names none.
  const auto id=aux::routing::ChooseCliProfile(selector,nullptr);
  if(id.empty())return{};
  base::WeakPtr<BrowserWindowInterface> found;
  // Creation order only chooses among windows of that one native Profile.
  collection->ForEach([&](BrowserWindowInterface* window){
    if(!UsableWindow(window)||aux::GetProfileId(window->GetProfile())!=id)return true;
    found=window->GetWeakPtr();return false;
  },BrowserCollection::Order::kCreation);
  return found;
}
// Distinct string key so -fmerge-all-constants never collides with another
// zero-valued SupportsUserData key on Profile.
constexpr char kCliProfileFeedKey[] = "aux.cli.profile_feed";
// Shared per-Profile AuxNativeTaskFeed owned via Profile UserData (UI sequence
// only). Reuses verified feed state across CLI/MCP queries and aux eval while
// observing ProfileObserver::OnProfileWillBeDestroyed and invalidating active
// borrowers immediately on profile/binding/daemon epoch change or teardown.
class CliProfileFeed final : public base::SupportsUserData::Data,
                             public ProfileObserver {
 public:
  using SnapshotCallback = base::OnceCallback<void(const AuxNativeTaskFeed::Snapshot&)>;

  CliProfileFeed(Profile* profile,std::string profile_id,std::string binding_epoch,uint64_t daemon_epoch)
      :profile_(profile->GetWeakPtr()),profile_id_(std::move(profile_id)),
       binding_epoch_(std::move(binding_epoch)),daemon_epoch_(daemon_epoch){
    LiveFeeds().insert(this);
    profile_observation_.Observe(profile);
    CreateFeed();
  }
  ~CliProfileFeed() override {
    LiveFeeds().erase(this);
    TearDown(u"profile closed");
  }
  void OnProfileWillBeDestroyed(Profile* profile) override {
    profile_observation_.Reset();
    TearDown(u"profile closed");
    if(profile)profile->RemoveUserData(kCliProfileFeedKey);
  }
  static CliProfileFeed* For(Profile* profile){
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    if(!profile||profile->IsOffTheRecord())return nullptr;
    const auto profile_id=aux::GetProfileId(profile);
    const auto binding_epoch=aux::GetProfileCookieBindingEpoch(profile);
    const uint64_t daemon_epoch=aux::BrowserPlatform::Get().daemon_epoch();
    if(auto* existing=static_cast<CliProfileFeed*>(profile->GetUserData(kCliProfileFeedKey))){
      if(existing->torn_down_)return nullptr;
      if(existing->profile_id_==profile_id&&existing->binding_epoch_==binding_epoch&&
         existing->daemon_epoch_==daemon_epoch)return existing;
      existing->Reset(profile_id,binding_epoch,daemon_epoch);
      return existing;
    }
    auto created=std::make_unique<CliProfileFeed>(profile,profile_id,binding_epoch,daemon_epoch);
    auto* raw=created.get();
    profile->SetUserData(kCliProfileFeedKey,std::move(created));
    return raw;
  }
  static void InvalidateFor(Profile* profile){
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    if(!profile)return;
    if(auto* existing=static_cast<CliProfileFeed*>(profile->GetUserData(kCliProfileFeedKey)))existing->ready_=false;
  }
  static void ClearAll(){
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    auto live=LiveFeeds();
    for(CliProfileFeed* entry:live){
      if(!LiveFeeds().contains(entry))continue;
      if(auto* profile=entry->profile_.get())profile->RemoveUserData(kCliProfileFeedKey);
      else entry->TearDown(u"admission closed");
    }
  }
  bool IsReady()const{
    return !torn_down_&&ready_&&feed_&&feed_->snapshot().state==AuxNativeTaskFeed::State::kReady;
  }
  base::WeakPtr<AuxNativeTaskFeed> GetFeed(){return !torn_down_&&feed_?feed_->GetWeakPtr():nullptr;}
  base::CallbackListSubscription ObserveInvalidation(base::RepeatingClosure callback){
    return invalidated_.Add(std::move(callback));
  }
  // RPC queries (chats, mcp list, eval) reuse a ready feed and let Rpc()
  // perform its own live VerifySecurity() check before hitting the daemon.
  void EnsureReady(SnapshotCallback callback){
    if(torn_down_||!feed_){
      std::move(callback).Run(AuxNativeTaskFeed::Snapshot{.state=AuxNativeTaskFeed::State::kUnbound,.error=u"profile closed"});
      return;
    }
    if(IsReady()){
      const AuxNativeTaskFeed::Snapshot copy=feed_->snapshot();
      std::move(callback).Run(copy);
      return;
    }
    ready_waiters_.push_back(std::move(callback));
    feed_->Refresh();
  }
  // Status always requests a fresh snapshot (coalescing concurrent calls) and
  // reports kConnecting immediately while the daemon is still starting up.
  void RefreshForStatus(SnapshotCallback callback){
    if(torn_down_||!feed_){
      std::move(callback).Run(AuxNativeTaskFeed::Snapshot{.state=AuxNativeTaskFeed::State::kUnbound,.error=u"profile closed"});
      return;
    }
    if(DaemonConnecting()){
      feed_->Refresh();
      std::move(callback).Run(AuxNativeTaskFeed::Snapshot{.state=AuxNativeTaskFeed::State::kConnecting});
      return;
    }
    refresh_waiters_.push_back(std::move(callback));
    feed_->Refresh();
  }
 private:
  static std::set<CliProfileFeed*>& LiveFeeds(){
    static auto* feeds=new std::set<CliProfileFeed*>;
    return *feeds;
  }
  static bool DaemonConnecting(){
    auto& platform=aux::BrowserPlatform::Get();
    using DaemonState=aux::DaemonSupervisor::State;
    const auto state=platform.daemon_state();
    return platform.authorization().empty()&&
           (state==DaemonState::kStarting||state==DaemonState::kAuthenticating);
  }
  static void Notify(std::vector<SnapshotCallback> waiters,const AuxNativeTaskFeed::Snapshot& snapshot){
    for(auto& waiter:waiters)if(waiter)std::move(waiter).Run(snapshot);
  }
  void CreateFeed(){
    feed_=std::make_unique<AuxNativeTaskFeed>(profile_.get(),base::BindRepeating(
        &CliProfileFeed::OnFeedUpdated,weak_factory_.GetWeakPtr()));
  }
  void TearDown(std::u16string reason){
    if(torn_down_)return;
    torn_down_=true;ready_=false;
    profile_observation_.Reset();
    weak_factory_.InvalidateWeakPtrs();
    feed_.reset();
    const AuxNativeTaskFeed::Snapshot unavailable{
        .state=AuxNativeTaskFeed::State::kUnbound,.error=std::move(reason)};
    Notify(std::exchange(refresh_waiters_,{}),unavailable);
    Notify(std::exchange(ready_waiters_,{}),unavailable);
    invalidated_.Notify();
  }
  void Reset(std::string profile_id,std::string binding_epoch,uint64_t daemon_epoch){
    profile_id_=std::move(profile_id);binding_epoch_=std::move(binding_epoch);daemon_epoch_=daemon_epoch;
    ready_=false;weak_factory_.InvalidateWeakPtrs();
    // Drop the previous feed before creating its replacement, then fail all
    // pending waiters and in-flight borrowers immediately instead of letting
    // dropped SimpleURLLoader callbacks hang until deadline.
    feed_.reset();
    CreateFeed();
    const AuxNativeTaskFeed::Snapshot changed{
        .state=AuxNativeTaskFeed::State::kUnbound,.error=u"profile binding changed"};
    Notify(std::exchange(refresh_waiters_,{}),changed);
    Notify(std::exchange(ready_waiters_,{}),changed);
    invalidated_.Notify();
  }
  void OnFeedUpdated(const AuxNativeTaskFeed::Snapshot& snapshot){
    // Copy by value: a callback in `refreshes` may re-entrantly Reset() or
    // TearDown() `feed_`, which would otherwise dangle `snapshot`.
    const AuxNativeTaskFeed::Snapshot copy=snapshot;
    if(copy.state==AuxNativeTaskFeed::State::kConnecting){
      ready_=false;
      Notify(std::exchange(refresh_waiters_,{}),copy);
      return;
    }
    ready_=copy.state==AuxNativeTaskFeed::State::kReady;
    auto refreshes=std::exchange(refresh_waiters_,{});
    auto ready=std::exchange(ready_waiters_,{});
    Notify(std::move(refreshes),copy);
    Notify(std::move(ready),copy);
  }
  base::WeakPtr<Profile> profile_;
  base::ScopedObservation<Profile,ProfileObserver> profile_observation_{this};
  std::string profile_id_,binding_epoch_;
  uint64_t daemon_epoch_=0;
  std::unique_ptr<AuxNativeTaskFeed> feed_;
  bool ready_=false,torn_down_=false;
  std::vector<SnapshotCallback> ready_waiters_,refresh_waiters_;
  base::RepeatingClosureList invalidated_;
  base::WeakPtrFactory<CliProfileFeed> weak_factory_{this};
};
}
class NativeOpenOperation final : public std::enable_shared_from_this<NativeOpenOperation> {
 public:
  static void Begin(std::unique_ptr<Invocation> invocation){
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    if(!invocation)return;
    const auto arguments=ParseNativeOpenArguments(invocation->arguments().argv);
    const GURL url(arguments.url);
    if(admission_closed || !ActualNativeReady() || Pending().size()>=kPendingLimit ||
       arguments.status!=OpenParseStatus::accepted || !arguments.space.empty() || !url.is_valid() ||
       !url.SchemeIsHTTPOrHTTPS() || url.has_username() || url.has_password()){
      invocation->CompleteAfterNativeOpenResult(64);return;
    }
    auto window=SelectActualWindow(arguments.profile);
    if(!window || !invocation->Current()){
      invocation->CompleteAfterNativeOpenResult(78);return;
    }
    auto operation=std::shared_ptr<NativeOpenOperation>(new NativeOpenOperation(std::move(invocation),window,url));
    if(!operation->TargetCurrent()){
      operation->invocation_->CompleteAfterNativeOpenResult(78);return;
    }
    // Register the exact native Profile BEFORE activation, permission callback,
    // or navigation. The three native switch/restore gates consult this record.
    Pending().emplace(operation.get(),operation);
    Counters().profile_operations.fetch_add(1);
    operation->focus_deadline_=base::TimeTicks::Now()+base::Seconds(3);
    window->GetWindow()->Activate();
    operation->focus_.Start(FROM_HERE,base::Milliseconds(50),
        base::BindRepeating([](std::weak_ptr<NativeOpenOperation> weak){
          if(auto operation=weak.lock())operation->FocusThenApprove();
        },std::weak_ptr<NativeOpenOperation>(operation)));
    operation->FocusThenApprove();
  }
  Profile* profile()const{return profile_.get();}
  void Cancel(int code=130){
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    if(phase_==Phase::finished)return;
    if(phase_==Phase::navigating){canceled_during_navigation_=true;return;}
    Finish(code);
  }
 private:
  enum class Phase{focusing,approving,navigating,finished};
  NativeOpenOperation(std::unique_ptr<Invocation> invocation,
      base::WeakPtr<BrowserWindowInterface> window,GURL url)
      :invocation_(std::move(invocation)),window_(window),profile_(window->GetProfile()->GetWeakPtr()),url_(std::move(url)),
       profile_id_(aux::GetProfileId(profile_.get())),
       binding_epoch_(aux::GetProfileCookieBindingEpoch(profile_.get())),
       restore_epoch_(aux::GetProfileCookieRestoreEpoch(profile_.get())),
       generation_(aux::peer::InspectNativeBrowserShutdown().admitted_generation){}
  bool TargetCurrent()const{
    return !admission_closed && ActualNativeReady() && window_ && profile_ &&
        window_->GetProfile()==profile_.get() && UsableWindow(window_.get()) &&
        !profile_id_.empty() && !binding_epoch_.empty() && !restore_epoch_.empty() &&
        aux::GetProfileId(profile_.get())==profile_id_ &&
        aux::GetProfileCookieBindingEpoch(profile_.get())==binding_epoch_ &&
        aux::GetProfileCookieRestoreEpoch(profile_.get())==restore_epoch_ &&
        !aux::IsProfileCookieRestorePending(profile_.get()) &&
        aux::peer::InspectNativeBrowserShutdown().admitted_generation==generation_;
  }
  void FocusThenApprove(){
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    auto keep=shared_from_this();
    if(phase_!=Phase::focusing)return;
    if(!TargetCurrent() || !invocation_ || !invocation_->Current() ||
       base::TimeTicks::Now()>=focus_deadline_){Finish(78);return;}
    const int signal=invocation_->PollSignal(0);
    if(signal==SIGINT || signal==SIGTERM || signal==SIGHUP){Finish(130);return;}
    auto* native=window_->GetWindow()->GetNativeWindow().GetNativeNSWindow();
    if(!native || ![native isKeyWindow] || !NSApp.active)return;
    focus_.Stop();phase_=Phase::approving;
    request_=ManualProfileApprovalRequest::BeginForActualWindow(*window_,std::move(invocation_),
        base::BindOnce([](std::weak_ptr<NativeOpenOperation> weak,std::unique_ptr<ApprovedCliInvocation> approval){
          if(auto operation=weak.lock())operation->Approved(std::move(approval));
        },std::weak_ptr<NativeOpenOperation>(keep)));
    if(!request_)Finish(78);
  }
  void Approved(std::unique_ptr<ApprovedCliInvocation> approval){
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    auto keep=shared_from_this();
    if(phase_!=Phase::approving)return;
    if(!approval || !TargetCurrent() || approval->RevalidatedNativeProfile()!=profile_.get()){
      Finish(78);return;
    }
    auto retained_profile=ScopedProfileKeepAlive::TryAcquire(profile_.get(),ProfileKeepAliveOrigin::kBrowserWindow);
    if(!retained_profile){Finish(78);return;}
    invocation_=approval->ConsumeForNativeOpen(profile_.get());
    if(!invocation_ || !invocation_->Current() || !TargetCurrent()){Finish(78);return;}
    // The 15-second OS approval is now consumed. It is never used as a timer
    // for active navigation ownership, cancellation or lifecycle settlement.
    approval.reset();request_.reset();phase_=Phase::navigating;
    NavigateParams params(window_.get(),url_,ui::PAGE_TRANSITION_TYPED);
    params.disposition=WindowOpenDisposition::kNewForegroundTab;
    params.should_trigger_session_restore=false;
    auto navigation=Navigate(&params);
    bool started=false;
    // Navigate has returned to the same UI sequence. A live handle plus actual
    // parented WebContents proves native start/handoff, not network/page success.
    if(navigation && TargetCurrent() && params.browser==window_.get()){
      auto* contents=navigation->GetWebContents();
      started=contents && contents==params.navigated_or_inserted_contents &&
          contents->GetBrowserContext()==profile_.get() &&
          window_->GetTabStripModel()->GetIndexOfWebContents(contents)!=TabStripModel::kNoTab;
    }
    const int result=started&&!canceled_during_navigation_?0:75;
    Finish(result);
  }
  void Finish(int code){
    auto keep=shared_from_this();
    if(phase_==Phase::finished)return;
    phase_=Phase::finished;focus_.Stop();
    if(request_)request_->Cancel();
    request_.reset();
    if(invocation_)invocation_->CompleteAfterNativeOpenResult(code);
    invocation_.reset();
    if(Pending().erase(this)==1)Counters().profile_operations.fetch_sub(1);
  }
  std::unique_ptr<Invocation> invocation_;
  base::WeakPtr<BrowserWindowInterface> window_;
  base::WeakPtr<Profile> profile_;
  const GURL url_;
  const std::string profile_id_,binding_epoch_,restore_epoch_;
  const uint64_t generation_;
  Phase phase_=Phase::focusing;
  bool canceled_during_navigation_=false;
  base::TimeTicks focus_deadline_;
  base::RepeatingTimer focus_;
  std::unique_ptr<ManualProfileApprovalRequest> request_;
};
class NativeOpenService final : public std::enable_shared_from_this<NativeOpenService> {
 public:
  NativeOpenService():receiver_("Aux native CLI open"){}
  bool Start(){
    ui_=base::SingleThreadTaskRunner::GetCurrentDefault();ingress_=Ingress::CreateForActualBrowser();
    if(!ingress_){closing_.store(true);return false;}
    if(!receiver_.Start()){ingress_->CloseAdmission();closing_.store(true);return false;}
    running_.store(true);Counters().receiver_running.store(true);auto self=shared_from_this();
    if(!receiver_.task_runner()->PostTask(FROM_HERE,base::BindOnce(&NativeOpenService::ReceiveNext,self))){
      closing_.store(true);ingress_->CloseAdmission();receiver_.Stop();running_.store(false);Counters().receiver_running.store(false);return false;
    }
    return true;
  }
  void Close(){
    if(closing_.exchange(true))return;
    ingress_->CloseAdmission();receiver_.Stop();running_.store(false);Counters().receiver_running.store(false);
  }
  // UI sequence. Answers every in-flight chats/status query with a refusal.
  static void CancelReadOnlyQueries();
  static bool InstallingFor(Profile* profile);
 private:
  static void Refuse(Invocation* invocation,int code){
    if(invocation->IsReadOnlyQuery())invocation->CompleteReadOnlyQuery(R"({"ok":false,"error":"query-unavailable"})",code);
    else invocation->CompleteAfterNativeOpenResult(code);
  }
  // The owner a read-only query was admitted against: a visible normal window,
  // its Profile and cookie binding epoch, and the admitted native generation.
  // Every query rechecks it after reading, so a changed owner always refuses.
  // A headless owner is a Project task's data group with no window of its Space.
  struct QueryOwner{
    base::WeakPtr<BrowserWindowInterface> window;
    base::WeakPtr<Profile> profile;
    std::string epoch;
    uint64_t generation=0;
    bool headless=false;
    static QueryOwner For(base::WeakPtr<BrowserWindowInterface> window){
      QueryOwner owner;owner.window=window;
      owner.profile=window?window->GetProfile()->GetWeakPtr():base::WeakPtr<Profile>();
      owner.epoch=owner.profile?aux::GetProfileCookieBindingEpoch(owner.profile.get()):std::string();
      owner.generation=aux::peer::InspectNativeBrowserShutdown().admitted_generation;
      return owner;
    }
    static QueryOwner ForProfile(Profile* profile){
      QueryOwner owner;owner.headless=true;owner.profile=profile->GetWeakPtr();
      owner.epoch=aux::GetProfileCookieBindingEpoch(profile);
      owner.generation=aux::peer::InspectNativeBrowserShutdown().admitted_generation;
      return owner;
    }
    // Empty when the service can still answer `invocation`, whatever its owner.
    static std::string_view Admission(const NativeOpenService& service,const Invocation& invocation){
      if(service.closing_.load())return "service-closing";
      if(admission_closed)return "cli-admission-closed";
      if(!ActualNativeReady()){const auto reason=NativeNotReadyReason();return reason.empty()?"native-not-ready":reason;}
      if(!invocation.Current())return "invocation-stale";
      return {};
    }
    // Empty when the owner is current; otherwise the first condition that failed.
    std::string_view Refusal(const NativeOpenService& service,const Invocation& invocation)const{
      if(const auto refusal=Admission(service,invocation);!refusal.empty())return refusal;
      if(!headless&&(!window||!profile||!UsableWindow(window.get())))return kNoVisibleNormalWindow;
      if(!profile)return "profile-closed";
      if(!headless&&window->GetProfile()!=profile.get())return "window-profile-changed";
      if(epoch.empty()||aux::GetProfileCookieBindingEpoch(profile.get())!=epoch)return "profile-binding-changed";
      if(aux::IsProfileCookieRestorePending(profile.get()))return "cookie-restore-pending";
      if(aux::peer::InspectNativeBrowserShutdown().admitted_generation!=generation)return "generation-changed";
      return {};
    }
    bool Current(const NativeOpenService& service,const Invocation& invocation)const{
      return Refusal(service,invocation).empty();
    }
  };
  static void CompleteQuery(Invocation& invocation,const base::DictValue& result,int code){
    auto json=base::WriteJson(result);
    if(!json||json->size()>kPayloadLimit){json=R"({"ok":false,"error":"query-result-too-large"})";code=75;}
    invocation.CompleteReadOnlyQuery(*json,code);
  }
  // The command came from the person's own terminal, not from a process Aux
  // started: a chat's command is a managed descendant of the browser.
  static bool FromOwnerTerminal(const Invocation& invocation){
    return aux::browser_descendants::InspectActualCliClient(invocation.KernelPeerForNativeAdmission())!=
           aux::browser_descendants::CliClientMembership::managed;
  }
  // Rows stop well under the reply limit and say so, rather than fail the query.
  static constexpr size_t kRowBudget=kPayloadLimit-2048;
  static std::string Clip(std::string_view text,size_t bytes){
    return std::string(base::TruncateUTF8ToByteSize(text,bytes));
  }
  // Narrows routing state profiles to the one data group `selector` names, as
  // aux list prints it: a group's or a Space's id or name (routing ChooseProfile).
  static bool SelectProfile(base::ListValue& profiles,const std::string& selector){
    if(selector.empty())return true;
    std::vector<aux::routing::ProfileRow> rows;
    for(const auto& value:profiles){
      const auto& dict=value.GetDict();
      aux::routing::ProfileRow row;
      if(const auto* id=dict.FindString("id"))row.id=*id;
      if(const auto* name=dict.FindString("name"))row.name=*name;
      if(const auto* spaces=dict.FindList("spaces"))for(const auto& space:*spaces){
        const auto* id=space.GetDict().FindString("id");
        const auto* name=space.GetDict().FindString("name");
        if(id&&name)row.spaces.emplace_back(*id,*name);
      }
      rows.push_back(std::move(row));
    }
    const auto selected=aux::routing::ChooseProfile(rows,selector,{},{});
    if(selected.empty())return false;
    profiles.EraseIf([&](const base::Value& value){const auto* id=value.GetDict().FindString("id");return !id||*id!=selected;});
    return true;
  }
  static base::DictValue Failure(std::string_view error){return base::DictValue().Set("ok",false).Set("error",error);}
  // The browser's own view of its daemon; no Profile or window is read.
  static base::DictValue DaemonStatus(){
    auto& platform=aux::BrowserPlatform::Get();
    return base::DictValue()
        .Set("authorized",!platform.authorization().empty())
        .Set("state",kDaemonStates[static_cast<unsigned>(platform.daemon_state())])
        .Set("authenticationStep",platform.daemon_authentication_step())
        .Set("requestGeneration",static_cast<double>(platform.daemon_request_generation()))
        .Set("detail",platform.daemon_detail());
  }
  // Loaded tabs of every visible normal window whose Profile is in `profiles`.
  static base::DictValue Tabs(const base::ListValue& profiles){
    std::set<std::string> ids;
    for(const auto& value:profiles)if(const auto* id=value.GetDict().FindString("id"))ids.insert(*id);
    base::ListValue tabs;size_t bytes=0;bool truncated=false;
    GlobalBrowserCollection::GetInstance()->ForEach([&](BrowserWindowInterface* window){
      if(!UsableWindow(window))return true;
      const auto profile=aux::GetProfileId(window->GetProfile());
      if(!ids.contains(profile))return true;
      auto* strip=window->GetTabStripModel();
      for(int i=0;strip&&i<strip->count();++i){
        auto* contents=strip->GetWebContentsAt(i);
        if(!contents||aux::ghost::IsGhost(contents))continue;
        auto row=base::DictValue().Set("profileId",profile).Set("windowId",window->GetSessionID().id())
            .Set("tabId",sessions::SessionTabHelper::IdForTab(contents).id())
            .Set("index",i).Set("active",i==strip->active_index()).Set("pinned",strip->IsTabPinned(i))
            .Set("muted",contents->IsAudioMuted())
            .Set("title",Clip(base::UTF16ToUTF8(contents->GetTitle()),256))
            .Set("url",Clip(contents->GetVisibleURL().spec(),2048));
        const auto size=base::WriteJson(row).value_or(std::string()).size()+1;
        if(bytes+size>kRowBudget){truncated=true;return false;}
        bytes+=size;tabs.Append(std::move(row));
      }
      return true;
    },BrowserCollection::Order::kActivation);
    return base::DictValue().Set("ok",true).Set("tabs",std::move(tabs)).Set("truncated",truncated);
  }
  // One agent turn for aux ask or exec, on the same profile-bound feed and
  // browser-held daemon authorization as the queries around it. The prompt goes
  // in as the command bar's Ask does, so Aux's approval rules decide what runs.
  class AgentTurn final : public std::enable_shared_from_this<AgentTurn> {
   public:
    static void Begin(std::shared_ptr<NativeOpenService> service,std::unique_ptr<Invocation> invocation,
                      QueryOwner owner,AgentCommand command){
      auto keep_alive=ScopedProfileKeepAlive::TryAcquire(owner.profile.get(),ProfileKeepAliveOrigin::kBrowserWindow);
      if(!keep_alive){CompleteQuery(*invocation,Failure("routing-authority-unavailable").Set("reason","profile-keep-alive-unavailable"),78);return;}
      std::string controller=DetectCliToolController(command.client,invocation->arguments().environment);
      auto turn=std::shared_ptr<AgentTurn>(new AgentTurn(std::move(service),std::move(invocation),std::move(owner),std::move(command),std::move(controller)));
      turn->keep_alive_=std::move(keep_alive);
      Turns().emplace(turn.get(),turn);
      std::weak_ptr<AgentTurn> weak=turn;
      turn->deadline_.Start(FROM_HERE,base::Minutes(30),base::BindOnce([](std::weak_ptr<AgentTurn> weak){
        if(auto turn=weak.lock())turn->Finish(Failure("turn-timed-out"),75);
      },weak));
      if(turn->command_.evaluate){
        turn->evaluation_watch_.Start(FROM_HERE,base::Milliseconds(250),base::BindRepeating(
            [](std::weak_ptr<AgentTurn> weak){if(auto turn=weak.lock())turn->CheckEvaluation();},weak));
        auto* profile_feed=CliProfileFeed::For(turn->owner_.profile.get());
        if(!profile_feed||!profile_feed->GetFeed()){turn->Finish(Failure("agent-locked-or-unbound"),69);return;}
        turn->feed_=profile_feed->GetFeed();
        turn->feed_invalidation_=profile_feed->ObserveInvalidation(base::BindRepeating(
            [](std::weak_ptr<AgentTurn> weak){if(auto turn=weak.lock())turn->OnFeedInvalidated();},weak));
        turn->used_cached_ready_=profile_feed->IsReady();
        profile_feed->EnsureReady(base::BindOnce(
            [](std::weak_ptr<AgentTurn> weak,const AuxNativeTaskFeed::Snapshot& snapshot){
              if(auto turn=weak.lock())turn->Received(snapshot);
            },weak));
      }else{
        turn->owned_feed_=std::make_unique<AuxNativeTaskFeed>(turn->owner_.profile.get(),base::BindRepeating(
            [](std::weak_ptr<AgentTurn> weak,const AuxNativeTaskFeed::Snapshot& snapshot){
              if(auto turn=weak.lock())turn->Received(snapshot);
            },weak));
        turn->feed_=turn->owned_feed_->GetWeakPtr();
        turn->owned_feed_->Refresh();
      }
    }
    static void CancelAll(){
      auto actual=Turns();
      for(auto& [identity,turn]:actual)turn->Finish(Failure("query-unavailable"),78);
    }
    static bool AnyAwaitingApproval(){
      return std::ranges::any_of(Turns(),[](const auto& entry){return entry.second->awaiting_approval_;});
    }
   private:
    using Step=void(AgentTurn::*)(const base::Value&);
    AgentTurn(std::shared_ptr<NativeOpenService> service,std::unique_ptr<Invocation> invocation,
              QueryOwner owner,AgentCommand command,std::string controller)
        :service_(std::move(service)),invocation_(std::move(invocation)),owner_(std::move(owner)),
         command_(std::move(command)),controller_(std::move(controller)){}
    static std::map<AgentTurn*,std::shared_ptr<AgentTurn>>& Turns(){
      static auto* turns=new std::map<AgentTurn*,std::shared_ptr<AgentTurn>>;
      return *turns;
    }
    base::DictValue Session()const{return base::DictValue().Set("sessionId",session_);}
    void OnFeedInvalidated(){
      if(done_)return;
      // The shared feed was reset or torn down while an RPC (or replClose) was
      // in flight; fail immediately so keep_alive_ is never leaked.
      session_.clear();repl_closing_=false;feed_.reset();
      Finish(Failure("query-unavailable"),78);
    }
    bool RetryAfterRefresh(){
      if(!used_cached_ready_||retried_after_refresh_||done_||!owner_.profile)return false;
      retried_after_refresh_=true;used_cached_ready_=false;started_=false;
      CliProfileFeed::InvalidateFor(owner_.profile.get());
      auto* profile_feed=CliProfileFeed::For(owner_.profile.get());
      if(done_)return true;
      if(!profile_feed||!profile_feed->GetFeed())return false;
      feed_=profile_feed->GetFeed();
      std::weak_ptr<AgentTurn> weak=weak_from_this();
      feed_invalidation_=profile_feed->ObserveInvalidation(base::BindRepeating(
          [](std::weak_ptr<AgentTurn> weak){if(auto turn=weak.lock())turn->OnFeedInvalidated();},weak));
      profile_feed->EnsureReady(base::BindOnce(
          [](std::weak_ptr<AgentTurn> weak,const AuxNativeTaskFeed::Snapshot& snapshot){
            if(auto turn=weak.lock())turn->Received(snapshot);
          },weak));
      return true;
    }
    void Call(const char* method,bool mutation,base::DictValue input,Step step){
      if(!feed_){Finish(Failure("agent-locked-or-unbound"),69);return;}
      feed_->Rpc(method,mutation,std::move(input),base::BindOnce(
          [](std::weak_ptr<AgentTurn> weak,Step step,std::string method,base::expected<base::Value,std::string> value){
            auto turn=weak.lock();
            if(!turn)return;
            if(!value.has_value()){
              if(turn->command_.evaluate&&method=="cli.replStart"&&turn->RetryAfterRefresh())return;
              turn->Finish(Failure("agent-request-failed").Set("detail",method+": "+value.error()),75);return;
            }
            ((*turn).*step)(*value);
          },weak_from_this(),step,std::string(method)));
    }
    void Received(const AuxNativeTaskFeed::Snapshot& snapshot){
      using State=AuxNativeTaskFeed::State;
      if(started_||snapshot.state==State::kConnecting)return;
      if(snapshot.state!=State::kReady){
        Finish(Failure("agent-locked-or-unbound").Set("detail",base::UTF16ToUTF8(snapshot.error)),69);return;
      }
      started_=true;
      if(command_.project){
        QueryProjectTask();
      }else if(command_.evaluate){
        auto input=base::DictValue();
        const auto profile=aux::GetProfileId(owner_.profile.get());
        if(profile.empty()){Finish(Failure("profile-missing-or-ambiguous"),69);return;}
        input.Set("profileId",profile);
        if(!controller_.empty())input.Set("controller",controller_);
        Call("cli.replStart",true,std::move(input),&AgentTurn::OnReplStarted);
      }else if(command_.exec)Create(&AgentTurn::OnCreated);
      else Call("settings.agentGet",false,base::DictValue(),&AgentTurn::OnAgent);
    }
    // A task begun in a window stays with the Space that window shows; a headless one has no window to lose.
    bool ProjectScopeCurrent() const {
      return owner_.Current(*service_, *invocation_) &&
             (owner_.headless || aux::actor::WindowShowsSpace(owner_.window.get(), command_.project->space));
    }
    // The window that shows the task's Space: the one it began in, else a visible one of its data group that has
    // opened the Space since, which the daemon then binds the chat to.
    BrowserWindowInterface* ProjectWindow() const {
      if (!owner_.headless) return owner_.window.get();
      const auto space = aux::actor::FindSpaceWindow(command_.project->space, std::nullopt);
      return space && space->window && UsableWindow(space->window) &&
                     space->window->GetProfile() == owner_.profile.get()
                 ? space->window.get()
                 : nullptr;
    }
    void QueryProjectTask() {
      if (!ProjectScopeCurrent()) { Finish(Failure("project-space-changed"), 69); return; }
      const auto& task = *command_.project;
      auto input = base::DictValue().Set("profileId", aux::GetProfileId(owner_.profile.get())).Set("spaceId", task.space);
      if (auto* window = ProjectWindow()) input.Set("windowId", window->GetSessionID().id());
      if (!task.project.empty()) input.Set("projectId", task.project);
      if (!task.session.empty()) input.Set("sessionId", task.session);
      if (!task.cursor.empty()) input.Set("cursor", task.cursor);
      switch (task.operation) {
        case ProjectOperation::projects:
          Call("cli.projectTaskProjects", false, std::move(input), &AgentTurn::OnProjectTask);
          break;
        case ProjectOperation::models:
          Call("cli.projectTaskModels", false, std::move(input), &AgentTurn::OnProjectTask);
          break;
        case ProjectOperation::launch:
          input.Set("prompt", command_.prompt);
          // Absent, the daemon makes both; given, they keep a retried launch to one chat.
          if (!task.request_id.empty()) input.Set("requestId", task.request_id);
          if (!task.requested_at.empty()) input.Set("requestedAt", task.requested_at);
          if (!command_.model.empty())
            input.Set("model", base::DictValue().Set("provider", command_.provider)
                .Set("modelId", command_.model));
          Call("cli.projectTaskLaunch", true, std::move(input), &AgentTurn::OnProjectTask);
          break;
        case ProjectOperation::read:
        case ProjectOperation::wait:
          Call("cli.projectTaskRead", false, std::move(input), &AgentTurn::OnProjectTask);
          break;
        case ProjectOperation::stop:
          Call("cli.projectTaskStop", true, std::move(input), &AgentTurn::OnProjectTask);
          break;
      }
    }
    void OnProjectTask(const base::Value& value) {
      if (!ProjectScopeCurrent()) { Finish(Failure("project-space-changed"), 69); return; }
      const auto* result = value.GetIfDict();
      if (!result) { Finish(Failure("invalid-project-task-response"), 75); return; }
      if (command_.project->operation == ProjectOperation::wait) {
        const int signal = invocation_->PollSignal(0);
        if (signal == SIGINT || signal == SIGTERM || signal == SIGHUP) {
          Finish(Failure("interrupted"), 130);
          return;
        }
        const auto* status = result->FindString("status");
        const auto* turn_status = result->FindString("turnStatus");
        if (status && (*status == "running" || *status == "loading" || *status == "queued") &&
            (!turn_status || *turn_status != "waiting")) {
          poll_.Start(FROM_HERE, base::Seconds(1),
                      base::BindOnce(&AgentTurn::QueryProjectTask, shared_from_this()));
          return;
        }
      }
      Finish(result->Clone().Set("ok", true), 0);
    }
    void OnReplStarted(const base::Value& session){
      if(!TakeSession(session))return;
      if(evaluation_stop_code_){FinishEvaluationStop();return;}
      Call("cli.replRun",true,base::DictValue().Set("id",session_).Set("code",command_.prompt),&AgentTurn::OnEvaluated);
    }
    void FinishEvaluationStop(){
      Finish(Failure(evaluation_stop_code_==130?"interrupted":"query-owner-changed"),evaluation_stop_code_);
    }
    void CheckEvaluation(){
      if(done_||repl_closing_||evaluation_stop_code_)return;
      const int signal=invocation_->PollSignal(0);
      if(signal==SIGINT||signal==SIGTERM||signal==SIGHUP)evaluation_stop_code_=130;
      else if(!owner_.Current(*service_,*invocation_))evaluation_stop_code_=78;
      if(!evaluation_stop_code_)return;
      evaluation_watch_.Stop();
      // If allocation is in flight, take its id before closing it. Never start its code.
      if(!started_||!session_.empty())FinishEvaluationStop();
    }
    // aux eval prints the daemon's own answer: the step's value, console, error and notes apart,
    // at most 40 KB, with cut, fullBytes and fullResultPath when it saved the whole answer to a file.
    void OnEvaluated(const base::Value& result){
      const auto* data=result.GetIfDict();
      const auto* answer=data?data->FindDict("eval"):nullptr;
      if(!answer){Finish(Failure("invalid-repl-response"),75);return;}
      Finish(answer->Clone(),answer->FindBool("ok").value_or(false)?0:1);
    }
    void OnAgent(const base::Value& agent){
      const auto* home=agent.is_dict()?agent.GetDict().FindString("homeSessionId"):nullptr;
      if(!home){Create(&AgentTurn::OnCreatedHome);return;}
      session_=*home;
      ReadBaseline(agent);
    }
    // A chat for the CLI, bound to a browser the way the daemon binds CLI chats.
    // exec's is ephemeral; the first ask's becomes the home thread.
    void Create(Step step){
      auto trigger=base::DictValue().Set("type","user").Set("source","cli");
      if(!controller_.empty())trigger.Set("controller",controller_);
      auto input=base::DictValue().Set("trigger",std::move(trigger));
      // The profile this command resolved (--profile, or the one Aux would use): the daemon binds
      // the chat to that profile's window, and can't pick one itself when several are open.
      if(const auto profile=aux::GetProfileId(owner_.profile.get());!profile.empty())
        input.Set("browserBinding",base::DictValue().Set("profileId",profile));
      if(command_.exec){input.Set("title","Aux CLI");input.Set("ephemeral",true);}
      // Strict: a model that isn't available fails the turn instead of taking the default.
      if(!command_.model.empty()){
        input.Set("model",base::DictValue().Set("provider",command_.provider).Set("modelId",command_.model).Set("thinkingLevel","high"));
        input.Set("runtimeConfig",base::DictValue().Set("strictModelSelection",true));
      }
      Call("sessions.create",true,std::move(input),step);
    }
    bool TakeSession(const base::Value& session){
      const auto* id=session.is_dict()?session.GetDict().FindString("id"):nullptr;
      if(!id){Finish(Failure("agent-request-failed"),75);return false;}
      session_=*id;
      return true;
    }
    void OnCreated(const base::Value& session){if(TakeSession(session))ReadBaseline(session);}
    void OnCreatedHome(const base::Value& session){
      if(TakeSession(session))Call("settings.agentSetHome",true,Session(),&AgentTurn::ReadBaseline);
    }
    // Whatever turn is newest now isn't this one, even if it's still running.
    void ReadBaseline(const base::Value&){
      Call("sessions.turns.list",false,Session().Set("limit",1),&AgentTurn::OnBaseline);
    }
    static const base::DictValue* LatestTurn(const base::Value& overview){
      const auto* turns=overview.is_dict()?overview.GetDict().FindList("turns"):nullptr;
      return turns&&!turns->empty()?turns->back().GetIfDict():nullptr;
    }
    void OnBaseline(const base::Value& overview){
      const auto* latest=LatestTurn(overview);
      const auto* id=latest?latest->FindString("id"):nullptr;
      if(id)baseline_=*id;
      Call("sessions.queue",true,Session().Set("prompt",command_.prompt),&AgentTurn::OnPrompted);
    }
    void OnPrompted(const base::Value&){Poll();}
    void Wait(){poll_.Start(FROM_HERE,base::Seconds(1),base::BindOnce(&AgentTurn::Poll,shared_from_this()));}
    void Poll(){
      if(owner_.Current(*service_,*invocation_)){
        Call("sessions.turns.list",false,Session().Set("limit",1),&AgentTurn::OnTurns);
      }else if(command_.exec){
        Call("sessions.abort",true,Session(),&AgentTurn::OnAborted);
      }else Finish(Failure("query-owner-changed"),78);
    }
    void OnAborted(const base::Value&){Finish(Failure("query-owner-changed"),78);}
    void OnTurns(const base::Value& overview){
      const auto* latest=LatestTurn(overview);
      const auto* id=latest?latest->FindString("id"):nullptr;
      const auto* status=latest?latest->FindString("status"):nullptr;
      if(!id||!status||*id==baseline_){Wait();return;}
      awaiting_approval_=*status=="waiting"&&!command_.exec;
      if(*status=="completed")Reply(*latest);
      else if(*status=="interrupted"){
        const auto* error=latest->FindString("error");
        Finish(Failure("turn-interrupted").Set("detail",error?*error:std::string()),75);
      }else if(*status=="waiting"&&command_.exec)Call("sessions.get",false,Session(),&AgentTurn::OnWaiting);
      else Wait();
    }
    // The name --allow uses: a tool's own name, else what kind of access it is.
    static std::string ApprovalName(const base::DictValue* scope){
      const auto* type=scope?scope->FindString("type"):nullptr;
      if(!type)return std::string();
      const char* detail=*type=="tool"?"tool":*type=="file"?"mode":*type=="browser"?"action":nullptr;
      const auto* value=detail?scope->FindString(detail):nullptr;
      return !value?*type:*type=="tool"?*value:*type+":"+*value;
    }
    // What --allow may approve for a caller Aux can't place: reading a file, and
    // a tool call the daemon itself marks read-only. From the person's own
    // terminal (OwnerTerminal) --allow approves exactly what it names, writes and
    // actions too: they typed it for this one command.
    static bool PreApprovable(const base::DictValue* request){
      const auto* scope=request?request->FindDict("scope"):nullptr;
      const auto* type=scope?scope->FindString("type"):nullptr;
      if(!type)return false;
      if(*type=="file"){
        const auto* mode=scope->FindString("mode");
        return mode&&*mode=="read";
      }
      return *type=="tool"&&(request->FindBool("readOnly").value_or(false)||
                             scope->FindBool("readOnly").value_or(false));
    }
    // A managed descendant (a chat's command) could otherwise widen its own
    // chat's access by naming tools in --allow.
    bool OwnerTerminal()const{return invocation_&&FromOwnerTerminal(*invocation_);}
    void OnWaiting(const base::Value& session){
      const auto* suspension=session.is_dict()?session.GetDict().FindDict("suspension"):nullptr;
      const auto* tool_call=suspension?suspension->FindString("toolCallId"):nullptr;
      const auto* kind=suspension?suspension->FindString("kind"):nullptr;
      if(!tool_call||!kind||answered_.contains(*tool_call)){Wait();return;}
      answered_.insert(*tool_call);
      if(*kind!="approval"){
        refused_.Append(*kind);
        auto input=Session().Set("toolCallId",*tool_call).Set("error","aux exec has no one to answer this.");
        if(const auto* id=suspension->FindString("suspensionId"))input.Set("suspensionId",*id);
        Call("sessions.rejectSuspension",true,std::move(input),&AgentTurn::OnPrompted);
        return;
      }
      const auto* request=suspension->FindDict("request");
      const auto name=ApprovalName(request?request->FindDict("scope"):nullptr);
      const bool listed=!name.empty()&&std::ranges::contains(command_.allowed,name);
      // Naming something in --allow approves it when the person ran the
      // command themselves; for anything Aux started (a chat's command), only
      // what cannot change anything. The daemon grants whatever this sends.
      const bool allowed=listed&&(OwnerTerminal()||PreApprovable(request));
      if(listed&&!allowed&&!std::ranges::contains(not_pre_approvable_,base::Value(name)))not_pre_approvable_.Append(name);
      if(!feed_){Finish(Failure("agent-locked-or-unbound"),69);return;}
      feed_->ResolveApproval(session_,*tool_call,allowed,
          base::BindOnce([](std::weak_ptr<AgentTurn> weak,std::string name,std::optional<std::u16string> error,bool granted){
            auto turn=weak.lock();
            if(!turn)return;
            if(error){turn->Finish(Failure("agent-request-failed").Set("detail",base::UTF16ToUTF8(*error)),75);return;}
            (granted?turn->approved_:turn->refused_).Append(std::move(name));
            turn->Poll();
          },weak_from_this(),name));
    }
    void Reply(const base::DictValue& latest){
      const auto* messages=latest.FindList("finalMessage");
      const auto* message=messages&&!messages->empty()?messages->back().GetIfDict():nullptr;
      const auto* content=message?message->FindList("content"):nullptr;
      std::string text;
      if(content)for(const auto& part:*content){
        const auto* row=part.GetIfDict();
        const auto* type=row?row->FindString("type"):nullptr;
        const auto* value=row?row->FindString("text"):nullptr;
        if(type&&*type=="text"&&value)text+=*value;
      }
      const bool truncated=text.size()>kRowBudget;
      text=Clip(text,kRowBudget);
      if(command_.exec){
        Finish(base::DictValue().Set("ok",true).Set("sessionId",session_).Set("reply",text).Set("truncated",truncated)
            .Set("approved",std::move(approved_)).Set("refused",refused_.Clone())
            .Set("notPreApprovable",not_pre_approvable_.Clone()),refused_.empty()?0:77);
        return;
      }
      if(truncated)text+="\n[Cut short; the rest is in the chat in Aux.]";
      Finish(base::DictValue(),0,text.empty()?"(The agent sent no text.)":text);
    }
    // `text` is what aux ask prints; everything else is JSON.
    void Finish(base::DictValue result,int code,std::string text=std::string()){
      auto keep=shared_from_this();
      if(done_)return;
      evaluation_watch_.Stop();
      if(command_.evaluate&&!session_.empty()&&feed_){
        if(repl_closing_)return;
        repl_closing_=true;
        feed_->Rpc("cli.replClose",true,base::DictValue().Set("id",session_).Set("closeMode",code?"cancel-owned-tabs":"close-owned-tabs"),base::BindOnce(
            [](std::weak_ptr<AgentTurn> weak,base::DictValue result,int code,std::string text,
               base::expected<base::Value,std::string> closed){
              auto turn=weak.lock();
              if(!turn)return;
              turn->session_.clear();turn->repl_closing_=false;
              if(!closed.has_value()){
                result.Set("ok",false);result.Set("cleanupError",closed.error());
                if(!code)code=75;
              }
              turn->Finish(std::move(result),code,std::move(text));
            },weak_from_this(),std::move(result),code,std::move(text)));
        return;
      }
      done_=true;deadline_.Stop();poll_.Stop();feed_invalidation_={};
      if(!owner_.Current(*service_,*invocation_))CompleteQuery(*invocation_,Failure("query-owner-changed"),78);
      else if(!text.empty())invocation_->CompleteReadOnlyQuery(text,code);
      else CompleteQuery(*invocation_,result,code);
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,base::BindOnce(
          [](std::unique_ptr<AuxNativeTaskFeed> feed,std::unique_ptr<ScopedProfileKeepAlive>){feed.reset();},
          std::move(owned_feed_),std::move(keep_alive_)));
      Turns().erase(this);
    }
    bool awaiting_approval_=false;
    const std::shared_ptr<NativeOpenService> service_;
    const std::unique_ptr<Invocation> invocation_;
    const QueryOwner owner_;
    const AgentCommand command_;
    const std::string controller_;
    std::string session_,baseline_;
    std::set<std::string> answered_;
    base::ListValue approved_,refused_;
    // Named in --allow and asked for, but not something --allow may approve.
    base::ListValue not_pre_approvable_;
    std::unique_ptr<ScopedProfileKeepAlive> keep_alive_;
    std::unique_ptr<AuxNativeTaskFeed> owned_feed_;
    base::WeakPtr<AuxNativeTaskFeed> feed_;
    base::CallbackListSubscription feed_invalidation_;
    base::OneShotTimer deadline_,poll_;
    base::RepeatingTimer evaluation_watch_;
    int evaluation_stop_code_=0;
    bool started_=false,done_=false,repl_closing_=false,used_cached_ready_=false,retried_after_refresh_=false;
  };
  // One-shot account-scoped chat read through the same profile-bound feed as
  // the sidebar: Vault/binding checks before and after, browser-held daemon
  // authorization, never another profile's account. It reads; it never acts.
  class FeedQuery final : public std::enable_shared_from_this<FeedQuery> {
   public:
    static void Begin(std::shared_ptr<NativeOpenService> service,std::unique_ptr<Invocation> invocation,
                      QueryOwner owner,ReadOnlyQueryKind kind,base::DictValue status,int limit=0,int offset=0,
                      std::string call=std::string(),OpenArguments destination={}){
      auto keep_alive=ScopedProfileKeepAlive::TryAcquire(owner.profile.get(),ProfileKeepAliveOrigin::kBrowserWindow);
      if(!keep_alive){CompleteQuery(*invocation,Failure("routing-authority-unavailable").Set("reason","profile-keep-alive-unavailable"),78);return;}
      auto query=std::shared_ptr<FeedQuery>(new FeedQuery(std::move(service),std::move(invocation),std::move(owner),kind,std::move(status)));
      query->keep_alive_=std::move(keep_alive);
      query->limit_=limit;query->offset_=offset;query->call_=std::move(call);query->destination_=std::move(destination);
      Queries().emplace(query.get(),query);
      std::weak_ptr<FeedQuery> weak=query;
      query->deadline_.Start(FROM_HERE,base::Seconds(15),base::BindOnce([](std::weak_ptr<FeedQuery> weak){
        if(auto query=weak.lock())query->Finish(Failure("query-timed-out"),75);
      },weak));
      auto* profile_feed=CliProfileFeed::For(query->owner_.profile.get());
      if(!profile_feed||!profile_feed->GetFeed()){query->Finish(Failure("agent-locked-or-unbound"),69);return;}
      query->feed_=profile_feed->GetFeed();
      query->feed_invalidation_=profile_feed->ObserveInvalidation(base::BindRepeating(
          [](std::weak_ptr<FeedQuery> weak){if(auto query=weak.lock())query->OnFeedInvalidated();},weak));
      auto on_snapshot=base::BindOnce(
          [](std::weak_ptr<FeedQuery> weak,const AuxNativeTaskFeed::Snapshot& snapshot){
            if(auto query=weak.lock())query->Received(snapshot);
          },weak);
      if(kind==ReadOnlyQueryKind::status){
        profile_feed->RefreshForStatus(std::move(on_snapshot));
      }else{
        query->used_cached_ready_=profile_feed->IsReady();
        profile_feed->EnsureReady(std::move(on_snapshot));
      }
    }
    static void CancelAll(){
      auto actual=Queries();
      for(auto& [identity,query]:actual)query->Finish(Failure("query-unavailable"),78);
    }
   private:
    FeedQuery(std::shared_ptr<NativeOpenService> service,std::unique_ptr<Invocation> invocation,
              QueryOwner owner,ReadOnlyQueryKind kind,base::DictValue status)
        :service_(std::move(service)),invocation_(std::move(invocation)),owner_(std::move(owner)),kind_(kind),status_(std::move(status)){}
    static std::map<FeedQuery*,std::shared_ptr<FeedQuery>>& Queries(){
      static auto* queries=new std::map<FeedQuery*,std::shared_ptr<FeedQuery>>;
      return *queries;
    }
    void Received(const AuxNativeTaskFeed::Snapshot& snapshot){
      using State=AuxNativeTaskFeed::State;
      const bool connecting=snapshot.state==State::kConnecting;
      if(connecting&&kind_!=ReadOnlyQueryKind::status)return;
      const bool ready=snapshot.state==State::kReady;
      const auto detail=base::UTF16ToUTF8(snapshot.error);
      if(kind_==ReadOnlyQueryKind::mcp){
        if(!ready||!feed_){Finish(Failure("agent-locked-or-unbound").Set("detail",detail),69);return;}
        if(mcp_requested_)return;
        mcp_requested_=true;
        std::weak_ptr<FeedQuery> weak=weak_from_this();
        feed_->Rpc("settings.get",false,base::DictValue().Set("key","mcp"),base::BindOnce(
            [](std::weak_ptr<FeedQuery> weak,base::expected<base::Value,std::string> value){
              auto query=weak.lock();
              if(!query)return;
              if(!value.has_value()&&query->RetryAfterRefresh())return;
              query->Servers(value.has_value()?std::make_optional(std::move(value).value()):std::nullopt);
            },weak));
        return;
      }
      if(kind_==ReadOnlyQueryKind::terminal_session||kind_==ReadOnlyQueryKind::terminal_call){
        if(!ready||!feed_){Finish(Failure("agent-locked-or-unbound").Set("detail",detail),69);return;}
        if(terminal_requested_)return;
        terminal_requested_=true;
        if(kind_==ReadOnlyQueryKind::terminal_session)TerminalSession();else TerminalCall();
        return;
      }
      if(kind_==ReadOnlyQueryKind::open){
        if(!ready||!feed_){Finish(Failure("agent-locked-or-unbound").Set("detail",detail),69);return;}
        if(open_requested_)return;
        open_requested_=true;
        OpenToolTab();
        return;
      }
      if(kind_==ReadOnlyQueryKind::chats){
        if(!ready||!feed_){Finish(Failure(snapshot.state==State::kError?"chats-unavailable":"agent-locked-or-unbound").Set("detail",detail),69);return;}
        // The sidebar feed is only what the sidebar shows (pinned and a few recents); the list is the Library's.
        if(chats_requested_)return;
        chats_requested_=true;
        ReadChats();
        return;
      }
      size_t working=0,waiting=0,unread=0;
      for(const auto& task:snapshot.tasks){
        working+=task.status=="running";
        waiting+=task.pending_action.has_value()||task.status=="suspended";
        unread+=task.unread;
      }
      auto agent=base::DictValue().Set("state",ready?"ready":connecting?"connecting":snapshot.state==State::kError?"error":"locked-or-unbound");
      if(ready){
        agent.Set("chats",static_cast<int>(snapshot.tasks.size()));agent.Set("working",static_cast<int>(working));
        agent.Set("waiting",static_cast<int>(waiting));agent.Set("unread",static_cast<int>(unread));
      }else if(!connecting)agent.Set("detail",detail);
      agent.Set("cliTurnAwaitingApproval",AgentTurn::AnyAwaitingApproval());
      status_.Set("daemon",DaemonStatus());
      status_.Set("startupMarks",aux::StartupMarksToDict());
      status_.Set("agent",std::move(agent));
      Finish(std::move(status_),0);
    }
    void OnFeedInvalidated(){
      if(done_)return;
      feed_.reset();
      Finish(Failure("query-unavailable"),78);
    }
    bool RetryAfterRefresh(){
      if(!used_cached_ready_||retried_after_refresh_||done_||!owner_.profile)return false;
      retried_after_refresh_=true;used_cached_ready_=false;
      mcp_requested_=false;chats_requested_=false;terminal_requested_=false;open_requested_=false;
      CliProfileFeed::InvalidateFor(owner_.profile.get());
      auto* profile_feed=CliProfileFeed::For(owner_.profile.get());
      if(done_)return true;
      if(!profile_feed||!profile_feed->GetFeed())return false;
      feed_=profile_feed->GetFeed();
      std::weak_ptr<FeedQuery> weak=weak_from_this();
      feed_invalidation_=profile_feed->ObserveInvalidation(base::BindRepeating(
          [](std::weak_ptr<FeedQuery> weak){if(auto query=weak.lock())query->OnFeedInvalidated();},weak));
      profile_feed->EnsureReady(base::BindOnce(
          [](std::weak_ptr<FeedQuery> weak,const AuxNativeTaskFeed::Snapshot& snapshot){
            if(auto query=weak.lock())query->Received(snapshot);
          },weak));
      return true;
    }
    void OpenToolTab(){
      if(owner_.headless||!owner_.window){Finish(Failure("no-visible-window"),69);return;}
      if(!feed_){Finish(Failure("agent-locked-or-unbound"),69);return;}
      auto input=base::DictValue().Set("operation","open").Set("url",destination_.url);
      if(const auto profile=aux::GetProfileId(owner_.profile.get());!profile.empty())
        input.Set("profile",profile);
      if(!destination_.space.empty())
        input.Set("space",destination_.space);
      const auto controller=DetectCliToolController(destination_.client,invocation_->arguments().environment);
      if(!controller.empty())
        input.Set("controller",controller);
      feed_->Rpc("cli.browserRoute",true,std::move(input),base::BindOnce(
          [](std::weak_ptr<FeedQuery> weak,base::expected<base::Value,std::string> value){
            auto query=weak.lock();
            if(!query)return;
            if(!value.has_value()&&query->RetryAfterRefresh())return;
            const auto* dict=value.has_value()?value->GetIfDict():nullptr;
            if(!dict){
              query->Finish(Failure("open-failed").Set("detail",value.has_value()?std::string("unexpected reply"):value.error()),69);
              return;
            }
            query->Finish(dict->Clone(),dict->FindBool("ok").value_or(true)?0:69);
          },weak_from_this()));
    }
    // The Library's order and filters, with compact rows. One extra row indicates another page.
    void ReadChats(){
      if(!feed_){Finish(Failure("agent-locked-or-unbound"),69);return;}
      const int wanted=limit_+1-static_cast<int>(chats_.size());
      const int asked=std::min(wanted,kChatsLargestAnswer);
      auto input=base::DictValue().Set("projection","preview").Set("order","desc").Set("routines","include").Set("limit",asked);
      if(const int cursor=offset_+static_cast<int>(chats_.size()))input.Set("cursor",cursor);
      feed_->Rpc("sessions.list",false,std::move(input),base::BindOnce(
          [](std::weak_ptr<FeedQuery> weak,int asked,base::expected<base::Value,std::string> value){
            auto query=weak.lock();
            if(!query)return;
            if(!value.has_value()&&query->chats_.empty()&&query->RetryAfterRefresh())return;
            const auto* rows=value.has_value()?value->GetIfList():nullptr;
            if(!rows){query->Finish(Failure("chats-unavailable").Set("detail",value.has_value()?std::string("unexpected reply"):value.error()),69);return;}
            for(const auto& row:*rows)query->chats_.Append(row.Clone());
            if(static_cast<int>(query->chats_.size())>query->limit_||static_cast<int>(rows->size())<asked)query->Chats();
            else query->ReadChats();
          },weak_from_this(),asked));
    }
    void Chats(){
      const bool more=static_cast<int>(chats_.size())>limit_;
      base::ListValue chats;size_t bytes=0;bool truncated=false;int listed=0;
      for(const auto& item:chats_){
        if(listed==limit_)break;
        const auto* chat=item.GetIfDict();
        const auto* id=chat?chat->FindString("id"):nullptr;
        if(!id){++listed;continue;}
        const auto text=[&](const char* key){const auto* found=chat->FindString(key);return found?*found:std::string();};
        const auto status=text("status");
        const auto* suspension=chat->FindDict("suspension");
        const auto* kind=status=="suspended"&&suspension?suspension->FindString("kind"):nullptr;
        auto row=base::DictValue().Set("id",*id).Set("title",Clip(text("title"),256))
            .Set("status",status).Set("unread",chat->FindBool("unread").value_or(false))
            .Set("pinned",chat->FindBool("pinned").value_or(false))
            .Set("needsYou",kind?base::Value(*kind):base::Value()).Set("updatedAt",text("updatedAt"));
        if(const auto* routine=chat->FindDict("routine"))if(const auto* name=routine->FindString("name"))row.Set("routine",Clip(*name,128));
        if(const auto* project=chat->FindString("projectId"))row.Set("projectId",*project);
        const auto size=base::WriteJson(row).value_or(std::string()).size()+1;
        if(bytes+size>kRowBudget){truncated=true;break;}
        bytes+=size;chats.Append(std::move(row));++listed;
      }
      // Where the next page starts: after the rows listed here, whether the limit or the reply's size ended them.
      auto result=base::DictValue().Set("ok",true).Set("profileId",aux::GetProfileId(owner_.profile.get()))
          .Set("chats",std::move(chats)).Set("offset",offset_).Set("hasMore",more||truncated).Set("truncated",truncated);
      if(more||truncated)result.Set("nextOffset",offset_+listed);
      Finish(std::move(result),0);
    }
    // The native aux's terminal client talks to the daemon with a session of
    // its own, a 'cli' token the daemon mints for an hour (cli.terminalSession)
    // and only for the browser's own loopback session. It goes only to the
    // person's terminal: a process Aux started (a chat's command, or the shell
    // in Aux's own terminal) holds no daemon session, so it can't answer its
    // own chat's approvals; for it the browser runs the client's few calls
    // (TerminalCall) and the chat opens in Aux.
    void TerminalSession(){
      if(!FromOwnerTerminal(*invocation_)){Finish(base::DictValue().Set("ok",true).Set("calls",true).Set("profileId",aux::GetProfileId(owner_.profile.get())),0);return;}
      feed_->Rpc("cli.terminalSession",true,base::DictValue(),base::BindOnce(
          [](std::weak_ptr<FeedQuery> weak,base::expected<base::Value,std::string> value){
            auto query=weak.lock();
            if(!query)return;
            if(!value.has_value()&&query->RetryAfterRefresh())return;
            auto* session=value.has_value()?value->GetIfDict():nullptr;
            if(!session||!session->FindString("token")||!session->FindInt("port")||!session->FindInt("accountId")){
              query->Finish(Failure("terminal-session-unavailable").Set("detail",value.has_value()?std::string("unexpected reply"):value.error()),69);
              return;
            }
            // The data group this terminal acts for: its chats open and browse there.
            query->Finish(session->Clone().Set("ok",true).Set("profileId",aux::GetProfileId(query->owner_.profile.get())),0);
          },weak_from_this()));
    }
    // What a terminal Aux started may ask for: making, continuing and opening a
    // chat, and listing the sessions it can continue. Each is the browser's call
    // under this profile's account; the procedure and its kind are the browser's,
    // the request names only which one and its input.
    void TerminalCall(){
      static constexpr std::array<std::pair<std::string_view,bool>,4> kCalls{{
          {"cli.code",true},{"cli.continue",true},{"cli.open",true},{"cli.sessions",false}}};
      auto request=base::JSONReader::ReadDict(call_,base::JSON_PARSE_RFC);
      const auto* name=request?request->FindString("call"):nullptr;
      const auto* input=request?request->FindDict("input"):nullptr;
      const auto found=name?std::ranges::find(kCalls,std::string_view(*name),&std::pair<std::string_view,bool>::first):kCalls.end();
      if(!input||found==kCalls.end()){Finish(Failure("invalid-terminal-call"),64);return;}
      // The chat opens in Aux: there is no terminal client to show it here.
      auto body=input->Clone();
      body.Remove("here");
      body.Remove("accountId");
      // Its chat opens and browses in the data group this query acts for.
      if(found->first!="cli.sessions")body.Set("profileId",aux::GetProfileId(owner_.profile.get()));
      feed_->Rpc(std::string(found->first),found->second,std::move(body),base::BindOnce(
          [](std::weak_ptr<FeedQuery> weak,base::expected<base::Value,std::string> value){
            auto query=weak.lock();
            if(!query)return;
            if(!value.has_value()){query->Finish(Failure("terminal-call-failed").Set("detail",value.error()),69);return;}
            query->Finish(base::DictValue().Set("ok",true).Set("result",std::move(value).value()),0);
          },weak_from_this()));
    }
    // Names and shape only: a server's command, env, URL and auth stay in Aux.
    void Servers(const std::optional<base::Value>& value){
      const auto* mcp=value?value->GetIfDict():nullptr;
      const auto* servers=mcp?mcp->FindDict("servers"):nullptr;
      if(!servers){Finish(Failure("mcp-unavailable"),69);return;}
      const auto* inventories=mcp->FindDict("inventories");
      base::ListValue rows;
      for(const auto [name,server]:*servers){
        if(!server.is_dict())continue;
        const auto* transport=server.GetDict().FindString("transport");
        auto row=base::DictValue().Set("name",name).Set("enabled",server.GetDict().FindBool("enabled").value_or(true))
            .Set("transport",transport?*transport:std::string());
        const auto* inventory=inventories?inventories->FindDict(name):nullptr;
        if(const auto* tools=inventory?inventory->FindList("tools"):nullptr)row.Set("tools",static_cast<int>(tools->size()));
        rows.Append(std::move(row));
      }
      Finish(base::DictValue().Set("ok",true).Set("profileId",aux::GetProfileId(owner_.profile.get())).Set("servers",std::move(rows)),0);
    }
    void Finish(base::DictValue result,int code){
      auto keep=shared_from_this();
      if(done_)return;
      done_=true;deadline_.Stop();feed_invalidation_={};
      if(!owner_.Current(*service_,*invocation_)){result=Failure("query-owner-changed");code=78;}
      CompleteQuery(*invocation_,result,code);
      // Keep the Profile alive until the active feed callback unwinds; the
      // shared CliProfileFeed itself remains attached to the Profile.
      base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,base::BindOnce(
          [](std::unique_ptr<ScopedProfileKeepAlive>){},std::move(keep_alive_)));
      Queries().erase(this);
    }
    const std::shared_ptr<NativeOpenService> service_;
    const std::unique_ptr<Invocation> invocation_;
    const QueryOwner owner_;
    const ReadOnlyQueryKind kind_;
    base::DictValue status_;
    std::unique_ptr<ScopedProfileKeepAlive> keep_alive_;
    base::WeakPtr<AuxNativeTaskFeed> feed_;
    base::CallbackListSubscription feed_invalidation_;
    base::OneShotTimer deadline_;
    bool done_=false,mcp_requested_=false,chats_requested_=false,terminal_requested_=false,open_requested_=false,used_cached_ready_=false,retried_after_refresh_=false;
    int limit_=0,offset_=0;
    base::ListValue chats_;
    std::string call_;
    OpenArguments destination_;
  };
  // Only the signed local CLI can ask for an installation. This is a separate
  // command on the argv transport, never a URL handler, MCP or metadata query.
  static std::string StoreExtensionId(const std::string& source) {
    if (crx_file::id_util::IdIsValid(source))
      return base::ToLowerASCII(source);
    const GURL url(source);
    if (!url.is_valid() || !url.SchemeIs("https") || url.has_username() ||
        url.has_password() || url.has_port())
      return {};
    std::string_view path = url.path();
    if (url.host() == "chromewebstore.google.com" && path.starts_with("/detail/"))
      path.remove_prefix(sizeof("/detail/") - 1);
    else if (url.host() == "chrome.google.com" && path.starts_with("/webstore/detail/"))
      path.remove_prefix(sizeof("/webstore/detail/") - 1);
    else
      return {};
    if (path.ends_with('/'))
      path.remove_suffix(1);
    const size_t slash = path.find('/');
    if (slash == 0)
      return {};
    if (slash != std::string_view::npos)
      path.remove_prefix(slash + 1);
    return crx_file::id_util::IdIsValid(path) ? base::ToLowerASCII(path) : std::string();
  }

  // The callback owns the lease until the real installer settles. This also
  // keeps the selected profile out of cookie restore and shutdown drain.
  struct InstallLease {
    InstallLease(std::shared_ptr<NativeOpenService> service,
                 std::unique_ptr<Invocation> invocation, QueryOwner owner,
                 std::unique_ptr<ScopedProfileKeepAlive> keep_alive)
        : service(std::move(service)), invocation(std::move(invocation)),
          owner(std::move(owner)), keep_alive(std::move(keep_alive)) {
      Active().insert(this);
      Counters().profile_operations.fetch_add(1);
    }
    ~InstallLease() {
      // Chromium can drop a pending callback during shutdown. Never leave a
      // live terminal waiting or treat a lost answer as a rejected install.
      if (invocation->Current())
        CompleteQuery(*invocation, Failure("extension-install-unconfirmed"), 75);
      Active().erase(this);
      Counters().profile_operations.fetch_sub(1);
    }
    static std::set<InstallLease*>& Active() {
      static base::NoDestructor<std::set<InstallLease*>> active;
      return *active;
    }
    bool Current() const { return owner.Current(*service, *invocation); }
    bool StoreTarget(const std::string& id) const {
      if (!Current()) return false;
      auto* registry = extensions::ExtensionRegistry::Get(owner.profile.get());
      if (!registry) return false;
      const auto* installed = registry->GetInstalledExtension(id);
      return !installed || (installed->from_webstore() &&
          !extensions::Manifest::IsUnpackedLocation(installed->location()));
    }
    std::shared_ptr<NativeOpenService> service;
    std::unique_ptr<Invocation> invocation;
    QueryOwner owner;
    std::unique_ptr<ScopedProfileKeepAlive> keep_alive;
    base::RepeatingClosure cancel;
  };

  class StoreInstall final : public extensions::WebstoreInstallWithPrompt {
   public:
    StoreInstall(const std::string& id, Profile* profile, gfx::NativeWindow parent,
                 std::weak_ptr<InstallLease> lease, Callback done)
        : WebstoreInstallWithPrompt(id, profile, parent, std::move(done)),
          lease_(std::move(lease)), id_(id) {}

    void Start() {
      auto cancel = base::BindRepeating(&StoreInstall::Cancel, weak_.GetWeakPtr());
      lease_.lock()->cancel = cancel;
      // The terminal can disappear while a permission dialog is open.
      watch_.Start(FROM_HERE, base::Milliseconds(500), base::BindRepeating(
          &StoreInstall::CheckTerminal, weak_.GetWeakPtr()));
      BeginInstall();
    }
   private:
    ~StoreInstall() override = default;
    bool CheckRequestorAlive() const override {
      auto lease = lease_.lock();
      return lease && lease->StoreTarget(id_) && WebstoreInstallWithPrompt::CheckRequestorAlive();
    }
    void CheckTerminal() {
      if (!CheckRequestorAlive()) Cancel();
    }
    void Cancel() {
      watch_.Stop();
      // Cancellation is possible through the prompt only. After dispatch the
      // install still owns its lease and must report its actual result.
      CancelPendingInstall();
    }
    std::weak_ptr<InstallLease> lease_;
    const std::string id_;
    base::RepeatingTimer watch_;
    base::WeakPtrFactory<StoreInstall> weak_{this};
  };

  void InstallExtension(std::unique_ptr<Invocation> invocation,
                        ExtensionInstall request, std::optional<QueryOwner> owner) {
    if (!owner || !owner->Current(*this, *invocation)) {
      CompleteQuery(*invocation, Failure("extension-profile-unavailable"), 78);
      return;
    }
    Profile* profile = owner->profile.get();
    auto keep_alive = ScopedProfileKeepAlive::TryAcquire(
        profile, ProfileKeepAliveOrigin::kBrowserWindow);
    if (!keep_alive) {
      CompleteQuery(*invocation, Failure("profile-closing"), 78);
      return;
    }
    const bool unpacked = request.unpacked;
    auto id = unpacked ? std::string() : StoreExtensionId(request.source);
    if (!unpacked && id.empty()) {
      CompleteQuery(*invocation, Failure("invalid-extension-source").Set(
          "detail", "Use an extension ID or a Chrome Web Store detail URL."), 64);
      return;
    }
    if (unpacked) {
      if (!base::FilePath(request.source).IsAbsolute()) {
        CompleteQuery(*invocation, Failure("invalid-extension-directory"), 64);
        return;
      }
      // Match Load unpacked in Extensions. Never change the person's preferences.
      if (supervised_user::AreExtensionsPermissionsEnabled(profile) ||
          !profile->GetPrefs()->GetBoolean(prefs::kExtensionsUIDeveloperMode)) {
        CompleteQuery(*invocation, Failure("extension-developer-mode-required").Set(
            "detail", "Loading an unpacked folder requires Developer mode in Extensions for this Space."), 77);
        return;
      }
    }
    auto lease = std::make_shared<InstallLease>(shared_from_this(), std::move(invocation),
                                                 *owner, std::move(keep_alive));
    if (!unpacked && !lease->StoreTarget(id)) {
      CompleteQuery(*lease->invocation, Failure("extension-source-conflict").Set("id", id), 1);
      return;
    }
    const auto directory = unpacked ? base::FilePath(request.source) : base::FilePath();
    auto finish = base::BindOnce(
        [](std::shared_ptr<InstallLease> lease, base::FilePath directory,
           std::string id, std::string error) {
          const auto& invocation = lease->invocation;
          const auto& owner = lease->owner;
          auto* profile = owner.profile.get();
          const bool unpacked = !directory.empty();
          if (!profile || aux::GetProfileCookieBindingEpoch(profile) != owner.epoch) {
            CompleteQuery(*invocation, Failure("extension-install-unconfirmed"), 75);
            return;
          }
          if (id.empty()) {
            CompleteQuery(*invocation, Failure("extension-install-failed").Set("detail", error), 1);
            return;
          }
          auto* registry = extensions::ExtensionRegistry::Get(profile);
          const auto* extension = registry ? registry->GetInstalledExtension(id) : nullptr;
          if (!extension || extensions::Manifest::IsUnpackedLocation(extension->location()) != unpacked ||
              (unpacked ? extension->path() != directory : !extension->from_webstore())) {
            CompleteQuery(*invocation, Failure("extension-install-unconfirmed").Set("id", id), 75);
            return;
          }
          const bool enabled = registry->enabled_extensions().Contains(id);
          auto result = base::DictValue().Set("ok", enabled).Set("enabled", enabled)
              .Set("profileId", aux::GetProfileId(profile)).Set("id", id)
              .Set("name", extension->name()).Set("version", extension->VersionString())
              .Set("source", unpacked ? "unpacked" : "webstore");
          if (!enabled)
            result.Set("error", "extension-installed-but-disabled");
          CompleteQuery(*invocation, result, enabled ? 0 : 1);
        }, lease, directory);

    if (unpacked) {
      auto installer = extensions::UnpackedInstaller::Create(profile);
      installer->set_be_noisy_on_failure(false);
      installer->set_before_install(base::BindOnce(
          [](std::shared_ptr<InstallLease> lease, base::FilePath directory,
             const extensions::Extension& extension) -> std::u16string {
            if (!lease->Current() || directory != extension.path())
              return u"The requesting terminal, profile or extension folder changed.";
            Profile* profile = lease->owner.profile.get();
            if (!profile->GetPrefs()->GetBoolean(prefs::kExtensionsUIDeveloperMode) ||
                supervised_user::AreExtensionsPermissionsEnabled(profile))
              return u"Developer mode is unavailable for this Space.";
            auto* registry = extensions::ExtensionRegistry::Get(profile);
            if (!registry) return u"Extensions are unavailable.";
            const auto* prior = registry->GetInstalledExtension(extension.id());
            if (prior && (!extensions::Manifest::IsUnpackedLocation(prior->location()) ||
                          prior->path() != directory))
              return u"An extension from another source already uses this ID.";
            return {};
          }, lease, directory));
      installer->set_completion_callback(base::BindOnce(
          [](base::OnceCallback<void(std::string, std::string)> done,
             const extensions::Extension* extension, const base::FilePath&,
             const std::u16string& error) {
            std::move(done).Run(extension ? extension->id() : std::string(), base::UTF16ToUTF8(error));
          }, std::move(finish)));
      installer->Load(base::FilePath(request.source));
      return;
    }
    const auto parent = owner->window ? owner->window->GetWindow()->GetNativeWindow() : gfx::NativeWindow();
    auto installer = base::MakeRefCounted<StoreInstall>(
        id, profile, parent, lease, base::BindOnce(
            [](base::OnceCallback<void(std::string, std::string)> done, std::string id,
               bool success, const std::string& error, extensions::webstore_install::Result) {
              std::move(done).Run(success ? id : std::string(), error);
            }, std::move(finish), id));
    installer->Start();
  }

  void ReadOnlyQuery(std::unique_ptr<Invocation> invocation){
    DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
    const auto parsed=ParseNativeReadOnlyQuery(invocation->arguments().argv);
    auto agent=ParseNativeAgentCommand(invocation->arguments().argv);
    // A terminal query does not activate Aux. Retain a visible normal window
    // in activation order; GetActiveBrowser() is null while Terminal is active.
    base::WeakPtr<BrowserWindowInterface> window;
    if(auto* collection=GlobalBrowserCollection::GetInstance()){
      collection->ForEach([&](BrowserWindowInterface* candidate){
        if(!UsableWindow(candidate))return true;
        window=candidate->GetWeakPtr();return false;
      },BrowserCollection::Order::kActivation);
    }
    const auto owner=QueryOwner::For(window);
    if (auto install = ParseExtensionInstall(invocation->arguments().argv)) {
      if (!QueryOwner::Admission(*this, *invocation).empty()) {
        CompleteQuery(*invocation, Failure("routing-authority-unavailable"), 78);
        return;
      }
      const auto profile_id = aux::routing::ChooseCliProfile(install->profile, owner.profile.get());
      if (profile_id.empty()) {
        CompleteQuery(*invocation, Failure("profile-missing-or-ambiguous").Set(
            "detail", "Run aux list to choose a Space or data group."), 69);
        return;
      }
      OwnerOf(profile_id, base::BindOnce(&NativeOpenService::InstallExtension,
          shared_from_this(), std::move(invocation), std::move(*install)));
      return;
    }
    if(!parsed&&!agent){CompleteQuery(*invocation,Failure("invalid-query"),64);return;}
    if(agent&&agent->project){ProjectTask(std::move(invocation),std::move(*agent));return;}
    if(const auto refusal=owner.Refusal(*this,*invocation);!refusal.empty()){
      // Status answers before any browser window exists (setup) and with every
      // window closed: it names that state, and no Profile, chat or tab.
      if(const auto browser=parsed?WindowlessStatusBrowserState(*parsed,refusal,aux::SetupWindowOpen()):std::nullopt){
        CompleteQuery(*invocation,base::DictValue().Set("ok",true).Set("browser",*browser).Set("daemon",DaemonStatus())
            .Set("windows",0).Set("tabs",0)
            .Set("startupMarks",aux::StartupMarksToDict())
            .Set("agent",base::DictValue().Set("state","unavailable")
                .Set("detail",*browser=="setup"?"Aux is in setup":"No Aux window is open")
                .Set("cliTurnAwaitingApproval",AgentTurn::AnyAwaitingApproval())),0);
        return;
      }
      // A command for one data group needs no window of it: with none open,
      // it acts for the main group, as tasks with no profile named always have.
      if(!(agent||ProfileScoped(parsed->kind))||refusal!=kNoVisibleNormalWindow||
         !QueryOwner::Admission(*this,*invocation).empty()){
        CompleteQuery(*invocation,Failure("routing-authority-unavailable").Set("reason",refusal),78);return;
      }
    }
    if(agent||ProfileScoped(parsed->kind)){
      // The data group named, as aux list prints it; else the front window's,
      // else the main one. Several Spaces open is never a reason to refuse.
      const auto& selector=agent?agent->profile:parsed->destination.profile;
      const auto chosen=aux::routing::ChooseCliProfile(selector,owner.window&&owner.profile?owner.profile.get():nullptr);
      if(chosen.empty()){
        CompleteQuery(*invocation,Failure("profile-missing-or-ambiguous").Set("detail",selector.empty()
            ?std::string("Aux has no data group to answer"):"aux list shows no one data group or Space named \""+selector+"\""),69);
        return;
      }
      OwnerOf(chosen,base::BindOnce(&NativeOpenService::RunProfileScoped,shared_from_this(),std::move(invocation),
                                    std::move(parsed),std::move(agent)));
      return;
    }
    const auto& destination=parsed->destination;
    auto* profile=owner.profile.get();
    base::DictValue result;
    int code=0;
    switch(parsed->kind){
      case ReadOnlyQueryKind::resolve:
        result=aux::routing::Resolve(profile,{.url=GURL(destination.url),.profile=destination.profile,.space=destination.space,.authority=aux::routing::Authority::kExternal});
        if(!result.FindBool("ok").value_or(false))code=69;
        break;
      case ReadOnlyQueryKind::open:
      case ReadOnlyQueryKind::chats:
      case ReadOnlyQueryKind::mcp:
      case ReadOnlyQueryKind::terminal_session:
      case ReadOnlyQueryKind::terminal_call:
      case ReadOnlyQueryKind::status:
        NOTREACHED();
      case ReadOnlyQueryKind::list:
      case ReadOnlyQueryKind::spaces:
      case ReadOnlyQueryKind::tabs:{
        auto state=aux::routing::GetState(profile);
        auto* profiles=state.FindList("profiles");
        if(!state.FindBool("ok").value_or(false)||!profiles){result=std::move(state);code=69;break;}
        if(!SelectProfile(*profiles,destination.profile)){result=Failure("profile-missing-or-ambiguous");code=69;break;}
        if(parsed->kind==ReadOnlyQueryKind::list){
          result=base::DictValue().Set("ok",true).Set("profiles",std::move(*profiles)).Set("spacesAreLoadedOnly",true);
        }else if(parsed->kind==ReadOnlyQueryKind::tabs){
          result=Tabs(*profiles);
        }else{
          base::ListValue spaces;
          for(const auto& value:*profiles){
            const auto* id=value.GetDict().FindString("id");
            const auto* rows=value.GetDict().FindList("spaces");
            if(!id||!rows)continue;
            for(const auto& space:*rows)spaces.Append(space.GetDict().Clone().Set("profileId",*id));
          }
          result=base::DictValue().Set("ok",true).Set("spaces",std::move(spaces)).Set("spacesAreLoadedOnly",true);
        }
        break;
      }
    }
    if(!owner.Current(*this,*invocation)){result=Failure("query-owner-changed");code=78;}
    CompleteQuery(*invocation,result,code);
  }
  // What acts for one data group's account: its chats, MCP servers and status,
  // the terminal client's session and calls, and ask, exec and eval.
  static bool ProfileScoped(ReadOnlyQueryKind kind){
    return kind==ReadOnlyQueryKind::open||kind==ReadOnlyQueryKind::chats||kind==ReadOnlyQueryKind::mcp||
           kind==ReadOnlyQueryKind::status||kind==ReadOnlyQueryKind::terminal_session||
           kind==ReadOnlyQueryKind::terminal_call;
  }
  // The owner of the data group with this id: its front-most visible window,
  // else the group itself, headless, loaded first when it isn't.
  static void OwnerOf(const std::string& id,base::OnceCallback<void(std::optional<QueryOwner>)> done){
    base::WeakPtr<BrowserWindowInterface> window;
    GlobalBrowserCollection::GetInstance()->ForEach([&](BrowserWindowInterface* candidate){
      if(!UsableWindow(candidate)||aux::GetProfileId(candidate->GetProfile())!=id)return true;
      window=candidate->GetWeakPtr();return false;
    },BrowserCollection::Order::kActivation);
    if(window){std::move(done).Run(QueryOwner::For(window));return;}
    const auto path=aux::routing::ProfilePath(id);
    auto* manager=g_browser_process?g_browser_process->profile_manager():nullptr;
    if(path.empty()||!manager){std::move(done).Run(std::nullopt);return;}
    manager->LoadProfileByPath(path,false,base::BindOnce(
        [](std::string id,base::OnceCallback<void(std::optional<QueryOwner>)> done,Profile* profile){
          if(!profile||!profile->IsRegularProfile()||aux::GetProfileId(profile)!=id){std::move(done).Run(std::nullopt);return;}
          std::move(done).Run(QueryOwner::ForProfile(profile));
        },id,std::move(done)));
  }
  void RunProfileScoped(std::unique_ptr<Invocation> invocation,std::optional<aux::cli::ReadOnlyQuery> parsed,
                        std::optional<AgentCommand> agent,std::optional<QueryOwner> target){
    if(!target){CompleteQuery(*invocation,Failure("profile-missing-or-ambiguous").Set("detail","its data group couldn't be opened"),69);return;}
    if(const auto refusal=target->Refusal(*this,*invocation);!refusal.empty()){
      CompleteQuery(*invocation,Failure("routing-authority-unavailable").Set("reason",refusal),78);return;
    }
    if(agent){AgentTurn::Begin(shared_from_this(),std::move(invocation),std::move(*target),std::move(*agent));return;}
    if(parsed->kind==ReadOnlyQueryKind::open&&target->headless){
      CompleteQuery(*invocation,Failure("no-visible-window"),69);return;
    }
    if(parsed->kind!=ReadOnlyQueryKind::status){
      FeedQuery::Begin(shared_from_this(),std::move(invocation),std::move(*target),parsed->kind,base::DictValue(),parsed->limit,parsed->offset,parsed->call,parsed->destination);return;
    }
    size_t windows=0,tabs=0;
    GlobalBrowserCollection::GetInstance()->ForEach([&](BrowserWindowInterface* candidate){
      if(!UsableWindow(candidate))return true;
      ++windows;
      if(auto* strip=candidate->GetTabStripModel()){
        for(int i=0;i<strip->count();++i){
          if(!aux::ghost::IsGhost(strip->GetWebContentsAt(i)))++tabs;
        }
      }
      return true;
    },BrowserCollection::Order::kActivation);
    auto status=base::DictValue().Set("ok",true).Set("browser","ready").Set("daemon",DaemonStatus())
        .Set("profileId",aux::GetProfileId(target->profile.get()))
        .Set("windows",static_cast<int>(windows)).Set("tabs",static_cast<int>(tabs));
    FeedQuery::Begin(shared_from_this(),std::move(invocation),std::move(*target),parsed->kind,std::move(status));
  }
  // A Project task runs in its Space's data group. A visible window that shows
  // the Space owns it; with none, the group carries it headless (loaded first
  // when no window has it open), and the daemon binds the chat to the Space's
  // window once one shows it.
  void ProjectTask(std::unique_ptr<Invocation> invocation,AgentCommand agent){
    if(const auto refusal=QueryOwner::Admission(*this,*invocation);!refusal.empty()){
      CompleteQuery(*invocation,Failure("routing-authority-unavailable").Set("reason",refusal),78);return;
    }
    const auto& space_id=agent.project->space;
    const auto directory=aux::organization::ReadSpaceDirectory();
    const auto space=std::ranges::find(directory,space_id,&aux::organization::DirectorySpace::id);
    if(space==directory.end()){CompleteQuery(*invocation,Failure("project-space-not-found"),69);return;}
    if(const auto shown=aux::actor::FindSpaceWindow(space_id,std::nullopt);shown&&shown->window&&UsableWindow(shown->window)){
      StartProjectTask(std::move(invocation),QueryOwner::For(shown->window->GetWeakPtr()),std::move(agent));return;
    }
    auto* manager=g_browser_process->profile_manager();
    if(!manager){CompleteQuery(*invocation,Failure("project-space-unavailable"),69);return;}
    manager->LoadProfileByPath(aux::organization::GroupPath(space->group),false,base::BindOnce(
        [](std::shared_ptr<NativeOpenService> service,std::unique_ptr<Invocation> invocation,AgentCommand agent,Profile* profile){
          if(!profile||!profile->IsRegularProfile()){CompleteQuery(*invocation,Failure("project-space-unavailable"),69);return;}
          service->StartProjectTask(std::move(invocation),QueryOwner::ForProfile(profile),std::move(agent));
        },shared_from_this(),std::move(invocation),std::move(agent)));
  }
  void StartProjectTask(std::unique_ptr<Invocation> invocation,QueryOwner owner,AgentCommand agent){
    if(const auto refusal=owner.Refusal(*this,*invocation);!refusal.empty()){
      CompleteQuery(*invocation,Failure("routing-authority-unavailable").Set("reason",refusal),78);return;
    }
    AgentTurn::Begin(shared_from_this(),std::move(invocation),std::move(owner),std::move(agent));
  }
  void ReceiveNext(){
    if(closing_.load())return;
    // Close wakes the wait at once, so it can be long: the browser no longer
    // wakes four times a second for its whole life.
    auto invocation=ingress_->ReceiveOne(30'000);
    if(invocation){
      if(closing_.load() || queued_.load()>=kPendingLimit)Refuse(invocation.get(),78);
      else{
        queued_.fetch_add(1);Counters().queued.fetch_add(1);auto self=shared_from_this();
        // A shared native receiver state survives a shutdown until every
        // actually posted UI request reports no-start or hands off natively.
        auto delivery=std::make_shared<std::unique_ptr<Invocation>>(std::move(invocation));
        if(!ui_->PostTask(FROM_HERE,base::BindOnce([](std::shared_ptr<NativeOpenService> service,
            std::shared_ptr<std::unique_ptr<Invocation>> actual){
          service->queued_.fetch_sub(1);Counters().queued.fetch_sub(1);
          if(service->closing_.load()){
            if(*actual)Refuse(actual->get(),78);
          }else if(*actual&&(*actual)->IsReadOnlyQuery())service->ReadOnlyQuery(std::move(*actual));
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP) && AUX_BROWSER_ONLY_NATIVE_STARTUP
          else if(*actual)(*actual)->CompleteAfterNativeOpenResult(64);
#else
          else NativeOpenOperation::Begin(std::move(*actual));
#endif
        },self,delivery))){
          queued_.fetch_sub(1);Counters().queued.fetch_sub(1);if(*delivery)Refuse(delivery->get(),78);
        }
      }
    }
    if(!closing_.load())receiver_.task_runner()->PostTask(FROM_HERE,
        base::BindOnce(&NativeOpenService::ReceiveNext,shared_from_this()));
  }
  std::unique_ptr<Ingress> ingress_;
  base::Thread receiver_;
  scoped_refptr<base::SingleThreadTaskRunner> ui_;
  std::atomic_bool closing_{false},running_{false};
  std::atomic_uint64_t queued_{0};
};
bool NativeOpenService::InstallingFor(Profile* profile) {
  for (const auto* lease : InstallLease::Active())
    if (lease->owner.profile.get() == profile) return true;
  return false;
}
void NativeOpenService::CancelReadOnlyQueries() {
  FeedQuery::CancelAll();
  AgentTurn::CancelAll();
  std::vector<base::RepeatingClosure> pending;
  for (const auto* lease : InstallLease::Active())
    if (lease->cancel) pending.push_back(lease->cancel);
  for (const auto& cancel : pending) cancel.Run();
}
namespace {
std::shared_ptr<NativeOpenService>& RetainedService(){
  // Actual Close/join and retained counters remain explicit. Static teardown
  // must not destroy a service/thread or manufacture a settled observation.
  static base::NoDestructor<std::shared_ptr<NativeOpenService>> service;
  return *service;
}
bool start_attempted=false;
}
bool StartNativeOpenServiceAtActualBrowserStartup(){
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if(getpid()!=kProcess || start_attempted)return false;
  if(!ActualNativeReady()){
    const auto state=aux::peer::InspectNativeBrowserShutdown();
    LOG(ERROR)<<"Aux CLI service not started: generation "<<state.admitted_generation
              <<", route "<<static_cast<int>(aux::peer::ReadNativeSelectedStateHome().route);
    return false;
  }
  auto& service=RetainedService();
  start_attempted=true;Counters().started.store(true);service=std::make_shared<NativeOpenService>();
  if(!service->Start()){LOG(ERROR)<<"Aux CLI service failed to register";return false;}
  admission_closed=false;Counters().closed.store(false);return true;
}
void CloseNativeOpenServiceAdmission(){
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if(getpid()!=kProcess)return;
  auto& service=RetainedService();
  admission_closed=true;Counters().closed.store(true);if(service)service->Close();
  // Tear down shared CLI feeds first so in-flight eval/query borrowers finish
  // immediately without starting a doomed replClose or leaking keep_alive_.
  CliProfileFeed::ClearAll();
  NativeOpenService::CancelReadOnlyQueries();
  // Cancellation can reenter this map through the actual OS reply callback.
  auto actual=Pending();for(auto& [identity,operation]:actual)operation->Cancel(78);
}
NativeOpenObservation InspectNativeOpenService(){
  if(getpid()!=kProcess){NativeOpenObservation invalid;invalid.wrong_process=true;return invalid;}
  auto& actual=Counters();
  return{actual.started.load(),actual.closed.load(),actual.receiver_running.load(),false,
         actual.queued.load(),actual.profile_operations.load()};
}
bool IsNativeCliOpenPendingForProfile(Profile* profile){
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if(getpid()!=kProcess || !profile)return true;
  if (NativeOpenService::InstallingFor(profile)) return true;
  for(const auto& [identity,operation]:Pending())if(operation->profile()==profile)return true;
  return false;
}
}
