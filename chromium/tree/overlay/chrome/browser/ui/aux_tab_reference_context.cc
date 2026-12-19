#include "chrome/browser/ui/aux_tab_reference_context.h"

#include <algorithm>
#include <map>
#include <string>
#include <utility>
#include <vector>

#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/supports_user_data.h"
#include <memory>
#include <optional>
#include "base/functional/bind.h"
#include "base/uuid.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/aux/profile_identity.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "components/sessions/core/session_id.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "components/security_interstitials/content/security_interstitial_tab_helper.h"
#include "content/public/browser/aux_ghost_partition.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/weak_document_ptr.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_user_data.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace {
constexpr size_t kMaxReferences = 500;
constexpr size_t kMaxRetainedReferences = 2000;
// Who holds a capability: the composer document that captured it (`sender`),
// or, for the owner's active tab the Agent's worker captured by the owner's
// focus, the profile itself (`profile`, with no sender).
struct CapabilityHolder {
  base::WeakPtr<content::WebContents> sender;
  base::WeakPtr<Profile> profile;
};
using CapabilityOwners = std::map<std::string, CapabilityHolder>;
CapabilityOwners& CapabilityIndex() {
  static base::NoDestructor<CapabilityOwners> index;
  return *index;
}

base::DictValue Failure(const char* message) {
  return base::DictValue().Set("success", false).Set("error", message);
}

bool IsNativeTab(Profile* profile, content::WebContents* contents) {
  for (auto* browser : GetAllBrowserWindowInterfaces()) {
    if (browser->GetProfile() != profile) continue;
    auto* tabs = browser->GetTabStripModel();
    if (tabs && tabs->GetIndexOfWebContents(contents) != TabStripModel::kNoTab)
      return true;
  }
  return false;
}

// The profile's own tab behind `target_id` while a reference can stay on
// it: an http(s) or local file:// page, or Chromium's own error page for one
// (a host that can't be reached and the like), whatever navigation is under
// way. A security interstitial isn't: what the person decides there stays
// theirs. Which document it shows is the reference's to check (IsCurrent()).
content::WebContents* HeldTab(Profile* profile, const std::string& target_id) {
  auto target = content::DevToolsAgentHost::GetForId(target_id);
  auto* contents = target ? target->GetWebContents() : nullptr;
  if (!contents || contents->GetBrowserContext() != profile ||
      aux::ghost::IsGhost(contents) ||
      !IsNativeTab(profile, contents) ||
      !(contents->GetLastCommittedURL().SchemeIsHTTPOrHTTPS() ||
        contents->GetLastCommittedURL().SchemeIsFile()) ||
      !contents->GetPrimaryMainFrame()) return nullptr;
  auto* interstitial =
      security_interstitials::SecurityInterstitialTabHelper::FromWebContents(contents);
  return interstitial && interstitial->IsDisplayingInterstitial() ? nullptr : contents;
}

// A tab that can be taken now: held, settled (no navigation pending) and not
// an error page. A reference starts only on the page the person sees.
content::WebContents* ResolveTab(Profile* profile, const std::string& target_id) {
  auto* contents = HeldTab(profile, target_id);
  return contents && !contents->GetController().GetPendingEntry() &&
      !contents->GetPrimaryMainFrame()->IsErrorDocument() ? contents : nullptr;
}

// Capture and rebind name the URL the caller sees; the tab must show it now.
content::WebContents* ResolveTabAt(Profile* profile, const std::string& target_id,
                                   const std::string& url) {
  auto* contents = ResolveTab(profile, target_id);
  return contents && contents->GetLastCommittedURL().spec() == url ? contents : nullptr;
}

struct Reference {
  std::string target_id;
  // The same for every capability rebinding carries a reference to: the tab
  // the person chose, across its documents (TabHeld()).
  std::string lineage;
  // The URL at capture: part of what the holder presents back, so it stays as
  // captured when the document later changes its own URL.
  std::string url;
  base::WeakPtr<content::WebContents> target;
  content::WeakDocumentPtr document;
  // Current while the tab still shows the captured document, by identity: a
  // same-document URL change (pushState, replaceState, a fragment) keeps it;
  // a navigation, reload or any other document doesn't. A document can't
  // change origin, so the origin check only asserts that.
  bool IsCurrent() const {
    auto* frame = document.AsRenderFrameHostIfValid();
    return target && frame && target->GetPrimaryMainFrame() == frame &&
        url::IsSameOriginWith(frame->GetLastCommittedURL(), GURL(url));
  }
};

class ReferenceOwner : public content::WebContentsUserData<ReferenceOwner> {
 public:
  explicit ReferenceOwner(content::WebContents* contents)
      : content::WebContentsUserData<ReferenceOwner>(*contents) {}
  ~ReferenceOwner() override { Clear(); }
  void Clear() {
    for (const auto& [token, reference] : references_) CapabilityIndex().erase(token);
    references_.clear();
  }
  void RefreshDocument(content::WebContents* sender) {
    auto* frame = sender->GetPrimaryMainFrame();
    auto* profile = Profile::FromBrowserContext(sender->GetBrowserContext());
    const auto epoch = aux::GetProfileCookieBindingEpoch(profile);
    if (sender_document_.AsRenderFrameHostIfValid() != frame || owner_epoch_ != epoch) {
      owner_epoch_ = epoch;
      Clear();
      sender_document_ = frame ? frame->GetWeakDocumentPtr() : content::WeakDocumentPtr();
    }
    // A moved document's reference stays so Rebind can find it. IsCurrent()
    // refuses it at validate, capture and guard until then.
    std::erase_if(references_, [](const auto& entry) {
      if (entry.second.target) return false;
      CapabilityIndex().erase(entry.first);
      return true;
    });
  }
  void EvictStale() {
    std::erase_if(references_, [](const auto& entry) {
      if (entry.second.IsCurrent()) return false;
      CapabilityIndex().erase(entry.first);
      return true;
    });
  }
  bool OwnsCurrentDocument(content::WebContents* sender) const {
    return sender_document_.AsRenderFrameHostIfValid() == sender->GetPrimaryMainFrame();
  }
  std::map<std::string, Reference> references_;
 private:
  friend class content::WebContentsUserData<ReferenceOwner>;
  content::WeakDocumentPtr sender_document_;
  std::string owner_epoch_;
  WEB_CONTENTS_USER_DATA_KEY_DECL();
};
WEB_CONTENTS_USER_DATA_KEY_IMPL(ReferenceOwner);

// The references the worker captured for the owner's active tab, per profile.
// They belong to the tab the owner had in front, not to one document of it.
struct ProfileReferences : public base::SupportsUserData::Data {
  static constexpr char kKey[] = "aux.tab_reference.profile";
  static ProfileReferences& For(Profile* profile) {
    auto* data = static_cast<ProfileReferences*>(profile->GetUserData(kKey));
    if (!data) {
      auto owned = std::make_unique<ProfileReferences>();
      data = owned.get();
      profile->SetUserData(kKey, std::move(owned));
    }
    return *data;
  }
  ~ProfileReferences() override {
    for (const auto& [token, reference] : references) CapabilityIndex().erase(token);
  }
  void EvictGone() {
    std::erase_if(references, [](const auto& entry) {
      if (entry.second.target) return false;
      CapabilityIndex().erase(entry.first);
      return true;
    });
  }
  std::map<std::string, Reference> references;
};

// The references map a capability lives in, and its entry; null when the
// capability is unknown, expired, or another profile's.
std::pair<std::map<std::string, Reference>*, ReferenceOwner*> StoreFor(
    Profile* profile, const std::string& capability) {
  const auto index = CapabilityIndex().find(capability);
  if (index == CapabilityIndex().end()) return {nullptr, nullptr};
  const CapabilityHolder& holder = index->second;
  if (auto* sender = holder.sender.get()) {
    if (sender->GetBrowserContext() != profile) return {nullptr, nullptr};
    auto* owner = ReferenceOwner::FromWebContents(sender);
    return owner ? std::make_pair(&owner->references_, owner)
                 : std::make_pair(nullptr, nullptr);
  }
  if (holder.profile.get() != profile || !holder.profile) return {nullptr, nullptr};
  return {&ProfileReferences::For(profile).references, nullptr};
}

// A reference the Agent's worker holds for one of the owner's tabs (the one in
// front, or one the agent named), kept in the profile's own store: the same
// capability again while the tab still shows the document at `url`, else a
// fresh one.
base::DictValue ProfileReference(Profile* profile, const std::string& target_id,
                                 const std::string& url, content::WebContents* target) {
  auto& store = ProfileReferences::For(profile);
  store.EvictGone();
  for (const auto& [token, retained] : store.references) {
    // A document that changed its own URL since gets a capability for the
    // URL it shows now, as a composer's capture does.
    if (retained.target.get() == target && retained.url == url && retained.IsCurrent())
      return base::DictValue().Set("success", true).Set("targetId", target_id)
          .Set("url", url).Set("documentCapability", token);
  }
  if (store.references.size() >= kMaxRetainedReferences)
    return Failure("Too many retained tab references.");
  auto capability = base::Uuid::GenerateRandomV4().AsLowercaseString();
  CapabilityIndex().emplace(capability, CapabilityHolder{nullptr, profile->GetWeakPtr()});
  store.references.emplace(capability, Reference{target_id, capability, url,
      target->GetWeakPtr(), target->GetPrimaryMainFrame()->GetWeakDocumentPtr()});
  return base::DictValue().Set("success", true).Set("targetId", target_id).Set("url", url)
      .Set("documentCapability", std::move(capability));
}

ReferenceOwner* Owner(content::WebContents* sender) {
  if (!sender || !sender->GetPrimaryMainFrame()) return nullptr;
  auto* profile = Profile::FromBrowserContext(sender->GetBrowserContext());
  if (!profile || profile->IsOffTheRecord()) return nullptr;
  ReferenceOwner::CreateForWebContents(sender);
  auto* owner = ReferenceOwner::FromWebContents(sender);
  owner->RefreshDocument(sender);
  return owner;
}

// The references `holder` may still use on `target`: a composer's, while its
// document stands (Owner() clears them when it moves), or the profile's own,
// for a tab of that profile.
std::map<std::string, Reference>* HolderStore(const CapabilityHolder& holder,
                                              content::WebContents* target) {
  if (!target) return nullptr;
  if (auto* sender = holder.sender.get()) {
    if (sender->GetBrowserContext() != target->GetBrowserContext()) return nullptr;
    auto* owner = Owner(sender);
    return owner ? &owner->references_ : nullptr;
  }
  auto* profile = holder.profile.get();
  return profile && target->GetBrowserContext() == profile
      ? &ProfileReferences::For(profile).references : nullptr;
}

bool HeldOn(const Reference& reference, content::WebContents* target) {
  return reference.target.get() == target &&
      HeldTab(Profile::FromBrowserContext(target->GetBrowserContext()),
              reference.target_id) == target;
}

// A command may act through `capability` only on the document it names.
bool DocumentHeld(const CapabilityHolder& holder,
                  base::WeakPtr<content::WebContents> target,
                  const std::string& capability) {
  auto* store = HolderStore(holder, target.get());
  if (!store) return false;
  const auto found = store->find(capability);
  return found != store->end() && found->second.IsCurrent() &&
      HeldOn(found->second, target.get());
}

// The session follows the tab: true while the holder still holds a reference
// of this lineage on it, whichever document it shows and whether or not that
// reference was rebound yet. `capability` remembers the latest one found.
bool TabHeld(const CapabilityHolder& holder, base::WeakPtr<content::WebContents> target,
             const std::string& lineage, std::string* capability) {
  auto* store = HolderStore(holder, target.get());
  if (!store) return false;
  auto found = store->find(*capability);
  if (found == store->end() || found->second.lineage != lineage) {
    found = std::ranges::find_if(*store, [&](const auto& entry) {
      return entry.second.lineage == lineage;
    });
    if (found == store->end()) return false;
    *capability = found->first;
  }
  return HeldOn(found->second, target.get());
}
}  // namespace

base::DictValue CaptureAuxTabReferences(content::WebContents* sender,
                                        const base::ListValue& references) {
  auto* owner = Owner(sender);
  if (!owner || references.empty() || references.size() > kMaxReferences)
    return Failure("Tab context is unavailable.");
  auto* profile = Profile::FromBrowserContext(sender->GetBrowserContext());
  std::vector<std::pair<std::string, Reference>> pending;
  base::ListValue result;
  for (const auto& value : references) {
    const auto* input = value.GetIfDict();
    const auto* id = input ? input->FindString("targetId") : nullptr;
    const auto* url = input ? input->FindString("url") : nullptr;
    if (!id || id->empty() || id->size() > 256 || !url || url->size() > 16384)
      return Failure("Invalid tab reference.");
    auto* target = ResolveTabAt(profile, *id, *url);
    if (!target) return Failure("A selected tab changed or belongs to another profile. Select it again.");
    std::string capability;
    for (const auto& [token, retained] : owner->references_) {
      if (retained.target_id == *id && retained.url == *url &&
          retained.target.get() == target && retained.IsCurrent()) {
        capability = token;
        break;
      }
    }
    if (capability.empty()) {
      if (owner->references_.size() + pending.size() >= kMaxRetainedReferences)
        owner->EvictStale();
      if (owner->references_.size() + pending.size() >= kMaxRetainedReferences)
        return Failure("Too many retained tab references; reopen this composer.");
      capability = base::Uuid::GenerateRandomV4().AsLowercaseString();
      pending.emplace_back(capability, Reference{*id, capability, *url,
          target->GetWeakPtr(), target->GetPrimaryMainFrame()->GetWeakDocumentPtr()});
    }
    result.Append(base::DictValue().Set("targetId", *id).Set("url", *url)
        .Set("documentCapability", capability));
  }
  for (auto& [capability, reference] : pending) {
    CapabilityIndex().emplace(capability, CapabilityHolder{sender->GetWeakPtr(), nullptr});
    owner->references_.emplace(std::move(capability), std::move(reference));
  }
  return base::DictValue().Set("success", true).Set("references", std::move(result));
}

base::DictValue ValidateAuxTabReferences(content::WebContents* sender,
                                         const base::ListValue& references) {
  auto* owner = Owner(sender);
  if (!owner || references.empty() || references.size() > kMaxReferences)
    return Failure("Tab context is unavailable.");
  auto* profile = Profile::FromBrowserContext(sender->GetBrowserContext());
  base::ListValue result;
  for (const auto& value : references) {
    const auto* input = value.GetIfDict();
    const auto* id = input ? input->FindString("targetId") : nullptr;
    const auto* url = input ? input->FindString("url") : nullptr;
    const auto* capability = input ? input->FindString("documentCapability") : nullptr;
    if (!id || !url || !capability) return Failure("Select the referenced tab again before sending.");
    const auto found = owner->references_.find(*capability);
    if (found == owner->references_.end() || found->second.target_id != *id ||
        found->second.url != *url || !found->second.IsCurrent() ||
        HeldTab(profile, *id) != found->second.target.get())
      return Failure("A referenced tab changed. Remove or select it again; your draft is preserved.");
    result.Append(base::DictValue().Set("targetId", *id).Set("url", *url)
        .Set("documentCapability", *capability));
  }
  return base::DictValue().Set("success", true).Set("references", std::move(result));
}

base::DictValue ValidateAuxTabReferencesForProfile(
    Profile* profile, const base::ListValue& references) {
  if (!profile || profile->IsOffTheRecord() || references.empty() ||
      references.size() > kMaxReferences) return Failure("Tab context is unavailable.");
  base::ListValue result;
  for (const auto& input : references) {
    const auto* value = input.GetIfDict();
    const auto* capability = value ? value->FindString("documentCapability") : nullptr;
    auto found = capability ? CapabilityIndex().find(*capability) : CapabilityIndex().end();
    if (found != CapabilityIndex().end() && !found->second.sender &&
        found->second.profile.get() == profile) {
      // The owner's active tab, captured by the worker: checked in the
      // profile's own store, as a composer's are in its.
      const auto* id = value->FindString("targetId");
      const auto* url = value->FindString("url");
      auto& store = ProfileReferences::For(profile).references;
      const auto entry = store.find(*capability);
      if (!id || !url || entry == store.end() || entry->second.target_id != *id ||
          entry->second.url != *url || !entry->second.IsCurrent() ||
          HeldTab(profile, *id) != entry->second.target.get())
        return Failure("A referenced tab changed. Remove or select it again; your draft is preserved.");
      result.Append(input.Clone());
      continue;
    }
    auto* sender = found != CapabilityIndex().end() ? found->second.sender.get() : nullptr;
    if (!sender || sender->GetBrowserContext() != profile)
      return Failure("Tab context expired or belongs to another profile.");
    base::ListValue one;
    one.Append(input.Clone());
    auto checked = ValidateAuxTabReferences(sender, one);
    if (!checked.FindBool("success").value_or(false)) return checked;
    result.Append(input.Clone());
  }
  return base::DictValue().Set("success", true).Set("references", std::move(result));
}

base::DictValue RebindAuxTabReferenceForProfile(Profile* profile,
                                                const base::DictValue& input) {
  const auto* id = input.FindString("targetId");
  const auto* url = input.FindString("url");
  const auto* capability = input.FindString("documentCapability");
  if (!profile || profile->IsOffTheRecord() || input.size() != 3 || !id || !url || !capability)
    return Failure("Invalid tab reference.");
  const auto index = CapabilityIndex().find(*capability);
  if (index == CapabilityIndex().end())
    return Failure("Tab context expired or belongs to another profile.");
  const CapabilityHolder holder = index->second;
  if (auto* sender = holder.sender.get()) {
    // Not Owner(): a sender that moved has to refuse here, not clear and go on.
    auto* owner = ReferenceOwner::FromWebContents(sender);
    if (sender->GetBrowserContext() != profile || !owner || !owner->OwnsCurrentDocument(sender))
      return Failure("Tab context expired or belongs to another profile.");
  } else if (!holder.profile || holder.profile.get() != profile) {
    return Failure("Tab context expired or belongs to another profile.");
  }
  auto [store, owner] = StoreFor(profile, *capability);
  const auto found = store ? store->find(*capability) : decltype(store->find(*capability)){};
  if (!store || found == store->end() || found->second.target_id != *id)
    return Failure("A referenced tab changed. Select it again.");
  // The owner attached the tab, not one document of it: wherever that same
  // tab goes (a click, a redirect, a reload, another site, before or after
  // the agent first reads it), its reference follows. Only the same tab, by
  // its own live WebContents, in this profile, for a holder that still owns
  // its document: a page can't move a reference to another tab, and only the
  // Agent's worker holds the capability that asks. The URL the caller read
  // adds nothing to that, and matching it refused a tab whose redirect landed
  // a moment later or whose address the tabs API spells differently; the
  // fresh reference takes the tab's own committed URL and document instead,
  // and the reply says where the tab is. That document may be Chromium's error
  // page for the address (HeldTab()), and another navigation may already be
  // under way: the reference follows each document the tab commits.
  auto* target = HeldTab(profile, *id);
  if (!target || target != found->second.target.get())
    return Failure("A referenced tab changed. Select it again.");
  const std::string committed = target->GetLastCommittedURL().spec();
  auto fresh = base::Uuid::GenerateRandomV4().AsLowercaseString();
  std::string lineage = std::move(found->second.lineage);
  CapabilityIndex().erase(index);
  store->erase(found);
  CapabilityIndex().emplace(fresh, holder);
  store->emplace(fresh, Reference{*id, std::move(lineage), committed, target->GetWeakPtr(),
      target->GetPrimaryMainFrame()->GetWeakDocumentPtr()});
  return base::DictValue().Set("success", true).Set("targetId", *id).Set("url", committed)
      .Set("documentCapability", std::move(fresh));
}

base::DictValue CaptureActiveAuxTabReferenceForProfile(Profile* profile,
                                                       std::optional<int> window_id) {
  if (!profile || profile->IsOffTheRecord()) return Failure("Tab context is unavailable.");
  // The tab in front of the chat's window, else of the owner's most recently
  // used window: chosen by the owner's own focus, never by an id a page gave.
  BrowserWindowInterface* window = nullptr;
  const auto usable = [&](BrowserWindowInterface* candidate) {
    return candidate && candidate->GetProfile() == profile &&
        candidate->GetType() == BrowserWindowInterface::Type::TYPE_NORMAL &&
        (!window_id || candidate->GetSessionID().id() == *window_id);
  };
  if (window_id) {
    for (auto* candidate : GetAllBrowserWindowInterfaces())
      if (usable(candidate)) window = candidate;
  } else if (auto* last = GlobalBrowserCollection::GetInstance()->GetLastActiveBrowser();
             usable(last)) {
    window = last;
  } else {
    // The profile's own most recent window, when another profile's was last.
    ForEachCurrentBrowserWindowInterfaceOrderedByActivation(
        [&](BrowserWindowInterface* candidate) {
          if (!usable(candidate)) return true;
          window = candidate;
          return false;
        });
  }
  auto* tabs = window ? window->GetTabStripModel() : nullptr;
  auto* contents = tabs ? tabs->GetActiveWebContents() : nullptr;
  if (!contents || aux::ghost::IsGhost(contents)) return Failure("No active tab to attach.");
  auto host = content::DevToolsAgentHost::GetOrCreateFor(contents);
  const std::string url = contents->GetLastCommittedURL().spec();
  auto* target = host ? ResolveTabAt(profile, host->GetId(), url) : nullptr;
  if (!target) return Failure("The active tab isn't a web page that can be attached.");
  return ProfileReference(profile, host->GetId(), url, target);
}

base::DictValue CaptureNamedAuxTabReferenceForProfile(Profile* profile,
                                                      const std::string& target_id) {
  if (!profile || profile->IsOffTheRecord() || target_id.empty() || target_id.size() > 256)
    return Failure("Tab context is unavailable.");
  // ResolveTab holds the tab to this profile's own tab strips (never an
  // off-the-record tab, whose browser context is another, nor another
  // profile's), to an http(s) page with no navigation pending, and to a
  // document that isn't an error page; the tab is in a normal window, as the
  // active tab's is.
  auto* target = ResolveTab(profile, target_id);
  bool in_normal_window = false;
  for (auto* browser : GetAllBrowserWindowInterfaces()) {
    auto* tabs = browser->GetProfile() == profile &&
        browser->GetType() == BrowserWindowInterface::Type::TYPE_NORMAL
        ? browser->GetTabStripModel() : nullptr;
    if (target && tabs && tabs->GetIndexOfWebContents(target) != TabStripModel::kNoTab)
      in_normal_window = true;
  }
  if (!in_normal_window)
    return Failure("The tab isn't a web page of this profile that can be attached.");
  return ProfileReference(profile, target_id, target->GetLastCommittedURL().spec(), target);
}

base::RepeatingCallback<bool()> GetAuxTabDocumentGuard(
    content::DevToolsAgentHost* actual_target, std::string_view capability) {
  const auto found = CapabilityIndex().find(std::string(capability));
  auto* target = actual_target ? actual_target->GetWebContents() : nullptr;
  if (found == CapabilityIndex().end() || !HolderStore(found->second, target)) return {};
  auto guard = base::BindRepeating(&DocumentHeld, found->second, target->GetWeakPtr(),
                                   std::string(capability));
  return guard.Run() ? guard : base::RepeatingCallback<bool()>();
}

bool AuxSessionMayFollowNavigation(content::NavigationHandle* navigation) {
  auto* interstitial = security_interstitials::SecurityInterstitialTabHelper::
      FromWebContents(navigation->GetWebContents());
  return !interstitial || !interstitial->IsInterstitialPendingForNavigation(
                              navigation->GetNavigationId());
}

base::RepeatingCallback<bool()> GetAuxTabSessionGuard(
    content::DevToolsAgentHost* actual_target, std::string_view capability) {
  const auto found = CapabilityIndex().find(std::string(capability));
  auto* target = actual_target ? actual_target->GetWebContents() : nullptr;
  auto* store = found != CapabilityIndex().end() ? HolderStore(found->second, target) : nullptr;
  const auto entry = store ? store->find(std::string(capability))
                           : decltype(store->find(std::string(capability))){};
  if (!store || entry == store->end()) return {};
  auto guard = base::BindRepeating(&TabHeld, found->second, target->GetWeakPtr(),
      entry->second.lineage, base::Owned(std::make_unique<std::string>(capability)));
  return guard.Run() ? guard : base::RepeatingCallback<bool()>();
}
