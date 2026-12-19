// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
// The Agent's tab references: the owner attached a tab, not one document of
// it, so its reference follows the tab across any navigation, onto Chromium's
// error page too, and the session's events follow it before it is rebound;
// the tab in front is captured by the owner's focus; neither reaches another
// tab, and neither stays on a security interstitial. A session bound to a
// reference answers only what its rules allow, the browser's own answers and
// its child sessions' events included, and never reaches an interstitial.
#include "chrome/browser/ui/aux_tab_reference_context.h"

#include <map>
#include <memory>
#include <string>
#include <vector>

#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/run_loop.h"
#include "base/strings/string_number_conversions.h"
#include "base/test/run_until.h"
#include "base/task/single_thread_task_runner.h"
#include "base/test/test_timeouts.h"
#include "base/values.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/safe_browsing/safe_browsing_service.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_tabstrip.h"
#include "chrome/browser/ui/tabs/tab_enums.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/test/base/in_process_browser_test.h"
#include "chrome/test/base/ui_test_utils.h"
#include "components/safe_browsing/content/browser/ui_manager.h"
#include "components/security_interstitials/core/unsafe_resource.h"
#include "components/security_interstitials/core/unsafe_resource_locator.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/back_forward_cache.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/test/browser_test.h"
#include "content/public/test/back_forward_cache_util.h"
#include "content/public/test/browser_test_utils.h"
#include "content/public/test/test_navigation_observer.h"
#include "net/dns/mock_host_resolver.h"
#include "net/test/embedded_test_server/embedded_test_server.h"
#include "ui/base/page_transition_types.h"
#include "ui/base/window_open_disposition.h"

namespace {

constexpr char kChanged[] = "Referenced tab document changed; select it again.";
constexpr char kCertificatesStayThePersons[] =
    "Certificate errors on a tab the person chose are theirs to decide.";
constexpr char kFlattenedOnly[] =
    "A session on a tab the person chose attaches targets flattened only.";

// A debugger client of the kind Aux's worker is: it may send a tab reference's
// capability beside a command, as `auxDocumentCapability`.
class AuxClient : public content::DevToolsAgentHostClient {
 public:
  explicit AuxClient(content::WebContents* contents)
      : AuxClient(content::DevToolsAgentHost::GetOrCreateFor(contents),
                  /*trusted=*/false) {}
  // A browser-wide client, as remote debugging's is.
  static std::unique_ptr<AuxClient> ForBrowser() {
    return std::make_unique<AuxClient>(
        content::DevToolsAgentHost::CreateForBrowser(
            nullptr, content::DevToolsAgentHost::CreateServerSocketCallback()),
        /*trusted=*/true);
  }
  AuxClient(scoped_refptr<content::DevToolsAgentHost> host, bool trusted)
      : host_(std::move(host)), trusted_(trusted) {
    host_->AttachClient(this);
  }
  ~AuxClient() override {
    if (!closed_) host_->DetachClient(this);
  }
  // Sends one command and waits for its answer (none once the session is
  // detached). An empty `capability` sends the command without one.
  base::DictValue Send(const std::string& method, base::DictValue params,
                       const std::string& capability,
                       const std::string& session = std::string(),
                       std::optional<int> id = std::nullopt) {
    return Answer(Post(method, std::move(params), capability, session, id));
  }
  // Sends one command without waiting; returns its id.
  int Post(const std::string& method, base::DictValue params,
           const std::string& capability,
           const std::string& session = std::string(),
           std::optional<int> id = std::nullopt) {
    const int call = id.value_or(++last_id_);
    base::DictValue command;
    command.Set("id", call);
    command.Set("method", method);
    command.Set("params", std::move(params));
    if (!capability.empty()) command.Set("auxDocumentCapability", capability);
    if (!session.empty()) command.Set("sessionId", session);
    answers_.erase(call);
    host_->DispatchProtocolMessage(
        this, base::as_byte_span(base::WriteJson(command).value_or("")));
    return call;
  }
  // The answer to call `id`, waiting.
  base::DictValue Answer(int id) {
    EXPECT_TRUE(base::test::RunUntil(
        [&] { return closed_ || answers_.contains(id); }));
    auto found = answers_.find(id);
    return found == answers_.end() ? base::DictValue() : std::move(found->second);
  }
  // The first event `method` of `session` ("" for the tab's own), waiting.
  base::DictValue Await(const std::string& method, const std::string& session) {
    base::DictValue* found = nullptr;
    EXPECT_TRUE(base::test::RunUntil([&] { return !!(found = Find(method, session)); }));
    return found ? found->Clone() : base::DictValue();
  }
  base::DictValue* Find(const std::string& method, const std::string& session) {
    for (auto& event : events_) {
      const auto* name = event.FindString("method");
      const auto* from = event.FindString("sessionId");
      if (name && *name == method && (from ? *from : std::string()) == session)
        return &event;
    }
    return nullptr;
  }
  void ClearEvents() { events_.clear(); }
  bool closed() const { return closed_; }

 private:
  void DispatchProtocolMessage(content::DevToolsAgentHost*,
                               base::span<const uint8_t> message) override {
    auto parsed = base::JSONReader::ReadDict(
        std::string_view(reinterpret_cast<const char*>(message.data()), message.size()),
        base::JSON_PARSE_CHROMIUM_EXTENSIONS);
    ASSERT_TRUE(parsed);
    if (auto id = parsed->FindInt("id")) {
      answers_[*id] = std::move(*parsed);
    } else {
      events_.push_back(std::move(*parsed));
    }
  }
  void AgentHostClosed(content::DevToolsAgentHost*) override { closed_ = true; }
  bool MayUseAuxDocumentCapabilities() override { return true; }
  bool IsTrusted() override { return trusted_; }

  scoped_refptr<content::DevToolsAgentHost> host_;
  const bool trusted_;
  std::map<int, base::DictValue> answers_;
  std::vector<base::DictValue> events_;
  int last_id_ = 0;
  bool closed_ = false;
};

const std::string* ErrorOf(const base::DictValue& answer) {
  return answer.FindStringByDottedPath("error.message");
}

class AuxTabReferenceBrowserTest : public InProcessBrowserTest {
 protected:
  void SetUpOnMainThread() override {
    host_resolver()->AddRule("*", "127.0.0.1");
    ASSERT_TRUE(embedded_test_server()->Start());
  }
  GURL Page(const std::string& host) {
    return embedded_test_server()->GetURL(host, "/title1.html");
  }
  Profile* profile() { return browser()->GetProfile(); }
  content::WebContents* tab() { return browser()->GetTabStripModel()->GetActiveWebContents(); }
  content::DevToolsAgentHost* host() {
    host_ = content::DevToolsAgentHost::GetOrCreateFor(tab());
    return host_.get();
  }
  base::DictValue Rebind(const base::DictValue& reference, const GURL& url) {
    base::DictValue request;
    request.Set("targetId", *reference.FindString("targetId"));
    request.Set("url", url.spec());
    request.Set("documentCapability", *reference.FindString("documentCapability"));
    return RebindAuxTabReferenceForProfile(profile(), request);
  }
  bool Validates(const base::DictValue& reference) {
    base::ListValue list;
    list.Append(reference.Clone());
    return ValidateAuxTabReferencesForProfile(profile(), list)
        .FindBool("success")
        .value_or(false);
  }
  std::string Capability() {
    auto reference = CaptureActiveAuxTabReferenceForProfile(profile(), std::nullopt);
    EXPECT_TRUE(reference.FindBool("success").value_or(false));
    const auto* capability = reference.FindString("documentCapability");
    return capability ? *capability : std::string();
  }
  scoped_refptr<content::DevToolsAgentHost> host_;
};

IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, ActiveTabFollowsAnyNavigation) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  auto reference = CaptureActiveAuxTabReferenceForProfile(profile(), std::nullopt);
  ASSERT_TRUE(reference.FindBool("success").value_or(false));
  EXPECT_TRUE(Validates(reference));

  // The owner clicks to another site before the agent reads the tab: the
  // document changed, and the same tab's reference is rebound to it.
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("b.test")));
  EXPECT_FALSE(Validates(reference));
  auto rebound = Rebind(reference, Page("b.test"));
  ASSERT_TRUE(rebound.FindBool("success").value_or(false));
  EXPECT_EQ(*rebound.FindString("targetId"), *reference.FindString("targetId"));
  EXPECT_NE(*rebound.FindString("documentCapability"), *reference.FindString("documentCapability"));
  EXPECT_TRUE(Validates(rebound));
  // The old capability is spent.
  EXPECT_FALSE(Rebind(reference, Page("b.test")).FindBool("success").value_or(false));
}

IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, ReferenceNeverReachesAnotherTab) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  auto reference = CaptureActiveAuxTabReferenceForProfile(profile(), std::nullopt);
  ASSERT_TRUE(reference.FindBool("success").value_or(false));
  ASSERT_TRUE(ui_test_utils::NavigateToURLWithDisposition(
      browser(), Page("c.test"), WindowOpenDisposition::kNewForegroundTab,
      ui_test_utils::BROWSER_TEST_WAIT_FOR_LOAD_STOP));
  content::WebContents* other = browser()->GetTabStripModel()->GetActiveWebContents();
  base::DictValue moved;
  moved.Set("targetId", content::DevToolsAgentHost::GetOrCreateFor(other)->GetId());
  moved.Set("url", Page("c.test").spec());
  moved.Set("documentCapability", *reference.FindString("documentCapability"));
  EXPECT_FALSE(RebindAuxTabReferenceForProfile(profile(), moved).FindBool("success").value_or(false));
  // The tab in front now is the new one, captured afresh by the owner's focus.
  auto front = CaptureActiveAuxTabReferenceForProfile(profile(), std::nullopt);
  ASSERT_TRUE(front.FindBool("success").value_or(false));
  EXPECT_EQ(*front.FindString("targetId"), *moved.FindString("targetId"));
}

IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, SameDocumentUrlChangeStaysCurrent) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  auto reference = CaptureActiveAuxTabReferenceForProfile(profile(), std::nullopt);
  ASSERT_TRUE(reference.FindBool("success").value_or(false));
  content::WebContents* tab = browser()->GetTabStripModel()->GetActiveWebContents();
  auto guard = GetAuxTabDocumentGuard(content::DevToolsAgentHost::GetOrCreateFor(tab).get(),
                                      *reference.FindString("documentCapability"));
  ASSERT_TRUE(guard);
  // A single-page app changes its own URL: still the referenced document.
  content::TestNavigationObserver push(tab);
  ASSERT_TRUE(content::ExecJs(tab, "history.pushState({}, '', '/i/chat/requests')"));
  push.Wait();
  EXPECT_TRUE(guard.Run());
  EXPECT_TRUE(Validates(reference));
  // The same URL loaded again is another document.
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  EXPECT_FALSE(guard.Run());
  EXPECT_FALSE(Validates(reference));
}

IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, NamedTabOfTheProfileOnly) {
  // A background tab the agent named (attachBrowserTab of a listed tab).
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  content::WebContents* named = browser()->GetTabStripModel()->GetActiveWebContents();
  const std::string id = content::DevToolsAgentHost::GetOrCreateFor(named)->GetId();
  ASSERT_TRUE(ui_test_utils::NavigateToURLWithDisposition(
      browser(), Page("b.test"), WindowOpenDisposition::kNewForegroundTab,
      ui_test_utils::BROWSER_TEST_WAIT_FOR_LOAD_STOP));
  auto reference = CaptureNamedAuxTabReferenceForProfile(profile(), id);
  ASSERT_TRUE(reference.FindBool("success").value_or(false));
  EXPECT_EQ(*reference.FindString("targetId"), id);
  EXPECT_EQ(*reference.FindString("url"), Page("a.test").spec());
  EXPECT_TRUE(Validates(reference));
  // Named again while it shows the same document: the same capability.
  EXPECT_EQ(*CaptureNamedAuxTabReferenceForProfile(profile(), id).FindString("documentCapability"),
            *reference.FindString("documentCapability"));

  // A private tab, a page that isn't a web page, and an unknown id are refused.
  BrowserWindowInterface* incognito = CreateIncognitoBrowser();
  ASSERT_TRUE(ui_test_utils::NavigateToURL(incognito, Page("c.test")));
  content::WebContents* hidden = incognito->GetTabStripModel()->GetActiveWebContents();
  EXPECT_FALSE(CaptureNamedAuxTabReferenceForProfile(
      profile(), content::DevToolsAgentHost::GetOrCreateFor(hidden)->GetId())
      .FindBool("success").value_or(false));
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), GURL("chrome://version")));
  content::WebContents* internal = browser()->GetTabStripModel()->GetActiveWebContents();
  EXPECT_FALSE(CaptureNamedAuxTabReferenceForProfile(
      profile(), content::DevToolsAgentHost::GetOrCreateFor(internal)->GetId())
      .FindBool("success").value_or(false));
  EXPECT_FALSE(CaptureNamedAuxTabReferenceForProfile(profile(), "no-such-target")
      .FindBool("success").value_or(false));
}

IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, SessionFollowsTheTabCommandsStayOnTheDocument) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  auto reference = CaptureActiveAuxTabReferenceForProfile(profile(), std::nullopt);
  ASSERT_TRUE(reference.FindBool("success").value_or(false));
  const std::string capability = *reference.FindString("documentCapability");
  auto document = GetAuxTabDocumentGuard(host(), capability);
  auto session = GetAuxTabSessionGuard(host(), capability);
  ASSERT_TRUE(document);
  ASSERT_TRUE(session);

  // The tab moves to another site (the agent's own Page.navigate, a link):
  // a command meant for the old document is refused, while the session's
  // events and that navigation's own answer still reach the holder.
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("b.test")));
  EXPECT_FALSE(document.Run());
  EXPECT_TRUE(session.Run());
  // Rebinding gives the new document its capability; the session goes on.
  auto rebound = Rebind(reference, Page("b.test"));
  ASSERT_TRUE(rebound.FindBool("success").value_or(false));
  EXPECT_TRUE(session.Run());
  EXPECT_FALSE(document.Run());
  EXPECT_TRUE(GetAuxTabDocumentGuard(host(), *rebound.FindString("documentCapability")).Run());
  // A spent capability starts nothing.
  EXPECT_FALSE(GetAuxTabSessionGuard(host(), capability));

  // A page that isn't a web page ends the session's hold on the tab.
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), GURL("chrome://version")));
  EXPECT_FALSE(session.Run());
  EXPECT_FALSE(Rebind(rebound, GURL("chrome://version")).FindBool("success").value_or(false));
}

IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, ErrorPageKeepsTheTab) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  auto reference = CaptureActiveAuxTabReferenceForProfile(profile(), std::nullopt);
  ASSERT_TRUE(reference.FindBool("success").value_or(false));
  auto session = GetAuxTabSessionGuard(host(), *reference.FindString("documentCapability"));
  ASSERT_TRUE(session);

  // A host that can't be reached: Chromium's own error page for the address.
  const GURL unreachable = embedded_test_server()->GetURL("gone.test", "/close-socket");
  EXPECT_FALSE(content::NavigateToURL(tab(), unreachable));
  ASSERT_TRUE(tab()->GetPrimaryMainFrame()->IsErrorDocument());
  EXPECT_TRUE(session.Run());
  auto rebound = Rebind(reference, unreachable);
  ASSERT_TRUE(rebound.FindBool("success").value_or(false));
  EXPECT_EQ(*rebound.FindString("url"), unreachable.spec());
  EXPECT_TRUE(Validates(rebound));
  EXPECT_TRUE(GetAuxTabDocumentGuard(host(), *rebound.FindString("documentCapability")).Run());
  // A new reference still starts only on a page that loaded.
  EXPECT_FALSE(CaptureActiveAuxTabReferenceForProfile(profile(), std::nullopt)
      .FindBool("success").value_or(false));

  // And on from the error page.
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("b.test")));
  EXPECT_TRUE(session.Run());
  EXPECT_TRUE(Rebind(rebound, Page("b.test")).FindBool("success").value_or(false));
}

IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, SecurityInterstitialIsNotHeld) {
  net::EmbeddedTestServer mismatched(net::EmbeddedTestServer::TYPE_HTTPS);
  mismatched.SetSSLConfig(net::EmbeddedTestServer::CERT_MISMATCHED_NAME);
  mismatched.AddDefaultHandlers(GetChromeTestDataDir());
  ASSERT_TRUE(mismatched.Start());
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  auto reference = CaptureActiveAuxTabReferenceForProfile(profile(), std::nullopt);
  ASSERT_TRUE(reference.FindBool("success").value_or(false));
  auto session = GetAuxTabSessionGuard(host(), *reference.FindString("documentCapability"));
  ASSERT_TRUE(session);

  const GURL warned = mismatched.GetURL("warned.test", "/title1.html");
  EXPECT_FALSE(content::NavigateToURL(tab(), warned));
  EXPECT_FALSE(session.Run());
  EXPECT_FALSE(Rebind(reference, warned).FindBool("success").value_or(false));
}

// An answer Chrome's own handlers make (Page.setAdBlockingEnabled here; also
// printToPDF, Autofill, Storage, Target, PWA, Extensions) goes through the
// session's guard as content's do: its call is ended, so the same id can be
// used again, and a stale capability is refused.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, EmbedderAnswersGoThroughTheGuard) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  const std::string capability = Capability();
  AuxClient client(tab());
  EXPECT_FALSE(ErrorOf(client.Send("Page.enable", {}, capability)));
  for (int round = 0; round < 2; ++round) {
    auto answer = client.Send("Page.setAdBlockingEnabled",
                              base::DictValue().Set("enabled", false), capability,
                              std::string(), /*id=*/100);
    EXPECT_FALSE(ErrorOf(answer)) << *ErrorOf(answer);
  }
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("b.test")));
  auto stale = client.Send("Page.setAdBlockingEnabled",
                           base::DictValue().Set("enabled", false), capability);
  ASSERT_TRUE(ErrorOf(stale));
  EXPECT_EQ(*ErrorOf(stale), kChanged);
}

// A navigation answers across the document it replaced; any other command is
// only for the document its capability names.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, OnlyAMoveAnswersAcrossDocuments) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  auto reference = CaptureActiveAuxTabReferenceForProfile(profile(), std::nullopt);
  const std::string capability = *reference.FindString("documentCapability");
  AuxClient client(tab());
  content::TestNavigationObserver moved(tab());
  auto navigated = client.Send(
      "Page.navigate", base::DictValue().Set("url", Page("b.test").spec()), capability);
  EXPECT_FALSE(ErrorOf(navigated));
  EXPECT_TRUE(navigated.FindStringByDottedPath("result.frameId"));
  moved.Wait();
  auto screenshot = client.Send("Page.captureScreenshot", {}, capability);
  ASSERT_TRUE(ErrorOf(screenshot));
  EXPECT_EQ(*ErrorOf(screenshot), kChanged);
  auto rebound = Rebind(reference, Page("b.test"));
  ASSERT_TRUE(rebound.FindBool("success").value_or(false));
  EXPECT_FALSE(ErrorOf(client.Send("Page.captureScreenshot", {},
                                   *rebound.FindString("documentCapability"))));
}

// A script the session set to run on each new document runs on the pages the
// tab moves to, and never on a security interstitial: the session is detached
// before that document commits.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, InterstitialDetachesTheSessionFirst) {
  net::EmbeddedTestServer mismatched(net::EmbeddedTestServer::TYPE_HTTPS);
  mismatched.SetSSLConfig(net::EmbeddedTestServer::CERT_MISMATCHED_NAME);
  mismatched.AddDefaultHandlers(GetChromeTestDataDir());
  ASSERT_TRUE(mismatched.Start());
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  const std::string capability = Capability();
  AuxClient client(tab());
  EXPECT_FALSE(ErrorOf(client.Send("Page.enable", {}, capability)));
  EXPECT_FALSE(ErrorOf(client.Send("Page.addScriptToEvaluateOnNewDocument",
      base::DictValue().Set("source", "window.auxRan = true;"), capability)));
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("c.test")));
  EXPECT_EQ(true, content::EvalJs(tab(), "!!window.auxRan"));
  EXPECT_FALSE(client.closed());

  content::TestNavigationObserver warned(tab());
  tab()->GetController().LoadURL(mismatched.GetURL("warned.test", "/title1.html"),
                                 content::Referrer(), ui::PAGE_TRANSITION_TYPED,
                                 std::string());
  warned.Wait();
  EXPECT_TRUE(client.closed());
  EXPECT_TRUE(tab()->GetPrimaryMainFrame()->IsErrorDocument());
  EXPECT_EQ(false, content::EvalJs(tab(), "!!window.auxRan"));
}

// An out-of-process frame's session keeps its parent's rules: its events stop
// once the tab is no longer held.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, ChildSessionEventsStopWithTheTab) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  const std::string capability = Capability();
  AuxClient client(tab());
  EXPECT_FALSE(ErrorOf(client.Send("Target.setAutoAttach",
      base::DictValue().Set("autoAttach", true).Set("waitForDebuggerOnStart", false)
          .Set("flatten", true), capability)));
  ASSERT_TRUE(content::ExecJs(tab(), content::JsReplace(
      "const frame = document.createElement('iframe'); frame.src = $1;"
      "document.body.appendChild(frame);"
      "new Promise(resolve => frame.onload = resolve);", Page("b.test"))));
  auto attached = client.Await("Target.attachedToTarget", std::string());
  const std::string child = *attached.FindStringByDottedPath("params.sessionId");
  EXPECT_FALSE(ErrorOf(client.Send("Runtime.enable", {}, capability, child)));
  content::RenderFrameHost* frame = content::ChildFrameAt(tab(), 0);
  ASSERT_TRUE(frame);
  ASSERT_TRUE(frame->IsCrossProcessSubframe());

  client.ClearEvents();
  ASSERT_TRUE(content::ExecJs(frame, "console.log('held')"));
  client.Await("Runtime.consoleAPICalled", child);

  // The tab leaves the profile's tabs (another tab keeps the window open).
  chrome::AddTabAt(browser(), GURL("about:blank"), -1, false);
  auto* tabs = browser()->GetTabStripModel();
  content::WebContents* chosen = tab();
  auto lent = tabs->DetachWebContentsAtForInsertion(tabs->GetIndexOfWebContents(chosen));
  client.ClearEvents();
  ASSERT_TRUE(content::ExecJs(content::ChildFrameAt(lent.get(), 0), "console.log('let go')"));
  base::RunLoop wait;
  base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
      FROM_HERE, wait.QuitClosure(), TestTimeouts::tiny_timeout());
  wait.Run();
  EXPECT_FALSE(client.Find("Runtime.consoleAPICalled", child));
  tabs->InsertWebContentsAt(0, std::move(lent), AddTabTypes::ADD_NONE);
}

// A Safe Browsing warning shown after the page committed (client-side
// detection here; also a late async check or a delayed warning) is tied to its
// navigation before that begins: the session is detached before the warning
// commits, and nothing of the session's runs there.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, SafeBrowsingWarningAfterCommitDetachesFirst) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  const std::string capability = Capability();
  AuxClient client(tab());
  EXPECT_FALSE(ErrorOf(client.Send("Page.enable", {}, capability)));
  EXPECT_FALSE(ErrorOf(client.Send("Page.addScriptToEvaluateOnNewDocument",
      base::DictValue().Set("source", "window.auxRan = true;"), capability)));

  content::RenderFrameHost* shown = tab()->GetPrimaryMainFrame();
  security_interstitials::UnsafeResource resource;
  resource.url = Page("a.test");
  resource.original_url = resource.url;
  resource.threat_type = safe_browsing::SBThreatType::SB_THREAT_TYPE_URL_CLIENT_SIDE_PHISHING;
  resource.threat_source = safe_browsing::ThreatSource::CLIENT_SIDE_DETECTION;
  resource.rfh_locator =
      security_interstitials::UnsafeResourceLocator::CreateForRenderFrameToken(
          shown->GetGlobalId().child_id.value(), shown->GetFrameToken().value());
  content::TestNavigationObserver warned(tab());
  g_browser_process->safe_browsing_service()->ui_manager()->DisplayBlockingPage(resource);
  warned.Wait();
  EXPECT_TRUE(client.closed());
  EXPECT_TRUE(tab()->GetPrimaryMainFrame()->IsErrorDocument());
  EXPECT_EQ(false, content::EvalJs(tab(), "!!window.auxRan"));
}

// While a session holds the tab, its certificate questions stay the person's:
// the session can't set itself up to decide them, no debugger answers them
// (a setting made before the hold, or a browser-wide one), and the warning
// shows. Other tabs keep ordinary DevTools behaviour.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, CertificateErrorsStayThePersons) {
  net::EmbeddedTestServer mismatched(net::EmbeddedTestServer::TYPE_HTTPS);
  mismatched.SetSSLConfig(net::EmbeddedTestServer::CERT_MISMATCHED_NAME);
  mismatched.AddDefaultHandlers(GetChromeTestDataDir());
  ASSERT_TRUE(mismatched.Start());
  const GURL warned_url = mismatched.GetURL("warned.test", "/title1.html");
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  const std::string capability = Capability();
  AuxClient client(tab());
  auto browser_wide = AuxClient::ForBrowser();
  const auto ignore = [] { return base::DictValue().Set("ignore", true); };
  EXPECT_FALSE(ErrorOf(client.Send("Security.setIgnoreCertificateErrors", ignore(),
                                   std::string())));
  EXPECT_FALSE(ErrorOf(browser_wide->Send("Security.setIgnoreCertificateErrors", ignore(),
                                          std::string())));

  EXPECT_FALSE(ErrorOf(client.Send("Security.enable", {}, capability)));
  const auto refusal = [&](const std::string& method, base::DictValue params) {
    auto answer = client.Send(method, std::move(params), capability);
    return ErrorOf(answer) ? *ErrorOf(answer) : std::string();
  };
  EXPECT_EQ(refusal("Security.setIgnoreCertificateErrors", ignore()),
            kCertificatesStayThePersons);
  EXPECT_EQ(refusal("Security.setOverrideCertificateErrors",
                    base::DictValue().Set("override", true)),
            kCertificatesStayThePersons);
  EXPECT_EQ(refusal("Security.handleCertificateError",
                    base::DictValue().Set("eventId", 1).Set("action", "continue")),
            kCertificatesStayThePersons);

  content::TestNavigationObserver warned(tab());
  tab()->GetController().LoadURL(warned_url, content::Referrer(),
                                 ui::PAGE_TRANSITION_TYPED, std::string());
  warned.Wait();
  EXPECT_TRUE(tab()->GetPrimaryMainFrame()->IsErrorDocument());
  EXPECT_TRUE(client.closed());

  // A tab no session holds: the browser-wide setting still answers.
  ASSERT_TRUE(ui_test_utils::NavigateToURLWithDisposition(
      browser(), Page("b.test"), WindowOpenDisposition::kNewForegroundTab,
      ui_test_utils::BROWSER_TEST_WAIT_FOR_LOAD_STOP));
  // DevTools is asked about a tab's certificate errors once it has a host.
  const auto debugged = content::DevToolsAgentHost::GetOrCreateFor(tab());
  EXPECT_TRUE(content::NavigateToURL(tab(), warned_url));
  EXPECT_FALSE(tab()->GetPrimaryMainFrame()->IsErrorDocument());
}

// A capability guards the session it was sent on, and the frames and workers
// that session attached: a browser-wide client's flattened sessions to two
// tabs keep apart.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, GuardsStayWithTheirSession) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  content::WebContents* first = tab();
  const std::string first_id = content::DevToolsAgentHost::GetOrCreateFor(first)->GetId();
  ASSERT_TRUE(ui_test_utils::NavigateToURLWithDisposition(
      browser(), Page("b.test"), WindowOpenDisposition::kNewForegroundTab,
      ui_test_utils::BROWSER_TEST_WAIT_FOR_LOAD_STOP));
  const std::string second_id = content::DevToolsAgentHost::GetOrCreateFor(tab())->GetId();
  const auto first_reference = CaptureNamedAuxTabReferenceForProfile(profile(), first_id);
  ASSERT_TRUE(first_reference.FindBool("success").value_or(false));
  const std::string first_capability = *first_reference.FindString("documentCapability");
  const std::string second_capability = Capability();

  auto client = AuxClient::ForBrowser();
  const auto attach = [&](const std::string& target) {
    auto answer = client->Send("Target.attachToTarget",
        base::DictValue().Set("targetId", target).Set("flatten", true), std::string());
    const auto* session = answer.FindStringByDottedPath("result.sessionId");
    return session ? *session : std::string();
  };
  const std::string a = attach(first_id);
  const std::string b = attach(second_id);
  ASSERT_FALSE(a.empty());
  ASSERT_FALSE(b.empty());
  const auto evaluate = [&](const std::string& capability, const std::string& session) {
    return client->Send("Runtime.evaluate", base::DictValue().Set("expression", "1"),
                        capability, session);
  };

  EXPECT_FALSE(ErrorOf(evaluate(first_capability, a)));
  // The person moves the first tab on.
  ASSERT_TRUE(content::NavigateToURL(first, Page("c.test")));
  // The second tab's session has no guard of the first's...
  EXPECT_FALSE(ErrorOf(evaluate(std::string(), b)));
  // ...and its own capability doesn't replace the first's.
  EXPECT_FALSE(ErrorOf(evaluate(second_capability, b)));
  auto stale = evaluate(std::string(), a);
  ASSERT_TRUE(ErrorOf(stale));
  EXPECT_EQ(*ErrorOf(stale), kChanged);
  // The browser's own session has none.
  EXPECT_FALSE(ErrorOf(client->Send("Target.getTargets", {}, std::string())));
}

// A repeating synthetic scroll stops, failing, once the page it started on is
// gone: its repeats never scroll the next one.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, RepeatingScrollStopsWithItsPage) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  // The page it started on goes away (not kept for back): the gesture under
  // way ends with it, and the repeat comes after the swap.
  content::DisableBackForwardCacheForTesting(
      tab(), content::BackForwardCache::TEST_REQUIRES_NO_CACHING);
  const std::string capability = Capability();
  AuxClient client(tab());
  const int scroll = client.Post("Input.synthesizeScrollGesture",
      base::DictValue().Set("x", 10).Set("y", 10).Set("yDistance", -100)
          .Set("repeatCount", 2).Set("repeatDelayMs", 3000),
      capability);
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("b.test")));
  ASSERT_TRUE(content::ExecJs(tab(),
      "document.body.style.height = '5000px';"
      "window.auxScrolled = false;"
      "addEventListener('scroll', () => window.auxScrolled = true);"));
  auto answer = client.Answer(scroll);
  ASSERT_TRUE(ErrorOf(answer));
  EXPECT_EQ(*ErrorOf(answer), "The page changed before the scroll was repeated.");
  EXPECT_EQ(false, content::EvalJs(tab(), "window.auxScrolled"));
  EXPECT_EQ(0, content::EvalJs(tab(), "scrollY"));
}

// Once the tab is let go (here it stops showing a web page), its certificate
// questions are ordinary DevTools' again, but never the agent's session's: an
// ignore it set before the hold, or tries to set after, doesn't answer them.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, LetGoTabCertificatesAreDevToolsAgain) {
  net::EmbeddedTestServer mismatched(net::EmbeddedTestServer::TYPE_HTTPS);
  mismatched.SetSSLConfig(net::EmbeddedTestServer::CERT_MISMATCHED_NAME);
  mismatched.AddDefaultHandlers(GetChromeTestDataDir());
  ASSERT_TRUE(mismatched.Start());
  const GURL warned_url = mismatched.GetURL("warned.test", "/title1.html");
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  const std::string capability = Capability();
  AuxClient client(tab());
  const auto ignore = [] { return base::DictValue().Set("ignore", true); };
  EXPECT_FALSE(ErrorOf(client.Send("Security.setIgnoreCertificateErrors", ignore(),
                                   std::string())));
  auto held = client.Send("Security.setIgnoreCertificateErrors", ignore(), capability);
  ASSERT_TRUE(ErrorOf(held));
  EXPECT_EQ(*ErrorOf(held), kCertificatesStayThePersons);

  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), GURL("chrome://version")));
  ASSERT_FALSE(client.closed());
  EXPECT_TRUE(ErrorOf(client.Send("Security.setIgnoreCertificateErrors", ignore(),
                                  std::string())));
  content::TestNavigationObserver warned(tab());
  tab()->GetController().LoadURL(warned_url, content::Referrer(),
                                 ui::PAGE_TRANSITION_TYPED, std::string());
  warned.Wait();
  EXPECT_TRUE(tab()->GetPrimaryMainFrame()->IsErrorDocument());

  // Another debugger (the person's own, a browser-wide one) answers again.
  auto browser_wide = AuxClient::ForBrowser();
  EXPECT_FALSE(ErrorOf(browser_wide->Send("Security.setIgnoreCertificateErrors", ignore(),
                                          std::string())));
  EXPECT_TRUE(content::NavigateToURL(tab(), warned_url));
  EXPECT_FALSE(tab()->GetPrimaryMainFrame()->IsErrorDocument());
}

// An override the session set before the hold never takes a certificate
// question once the tab is let go: no muted event holds the page, and the
// person gets the warning.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, EarlierOverrideNeverStallsThePage) {
  net::EmbeddedTestServer mismatched(net::EmbeddedTestServer::TYPE_HTTPS);
  mismatched.SetSSLConfig(net::EmbeddedTestServer::CERT_MISMATCHED_NAME);
  mismatched.AddDefaultHandlers(GetChromeTestDataDir());
  ASSERT_TRUE(mismatched.Start());
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  const std::string capability = Capability();
  AuxClient client(tab());
  EXPECT_FALSE(ErrorOf(client.Send("Security.enable", {}, std::string())));
  EXPECT_FALSE(ErrorOf(client.Send("Security.setOverrideCertificateErrors",
      base::DictValue().Set("override", true), std::string())));
  EXPECT_FALSE(ErrorOf(client.Send("Runtime.evaluate",
      base::DictValue().Set("expression", "1"), capability)));

  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), GURL("chrome://version")));
  ASSERT_FALSE(client.closed());
  client.ClearEvents();
  content::TestNavigationObserver warned(tab());
  tab()->GetController().LoadURL(mismatched.GetURL("warned.test", "/title1.html"),
                                 content::Referrer(), ui::PAGE_TRANSITION_TYPED,
                                 std::string());
  warned.Wait();
  EXPECT_TRUE(tab()->GetPrimaryMainFrame()->IsErrorDocument());
  EXPECT_FALSE(client.Find("Security.certificateError", std::string()));
}

// A certificate error already waiting on the session's override when it
// first holds the tab goes back to the person: Chromium's own path runs and the
// warning shows, instead of the page waiting on an answer the session may no
// longer give.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, OverrideWaitingAtTheHoldGoesToThePerson) {
  net::EmbeddedTestServer mismatched(net::EmbeddedTestServer::TYPE_HTTPS);
  mismatched.SetSSLConfig(net::EmbeddedTestServer::CERT_MISMATCHED_NAME);
  mismatched.AddDefaultHandlers(GetChromeTestDataDir());
  ASSERT_TRUE(mismatched.Start());
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  const std::string capability = Capability();
  AuxClient client(tab());
  EXPECT_FALSE(ErrorOf(client.Send("Security.enable", {}, std::string())));
  EXPECT_FALSE(ErrorOf(client.Send("Security.setOverrideCertificateErrors",
      base::DictValue().Set("override", true), std::string())));

  content::TestNavigationObserver warned(tab());
  tab()->GetController().LoadURL(mismatched.GetURL("warned.test", "/title1.html"),
                                 content::Referrer(), ui::PAGE_TRANSITION_TYPED,
                                 std::string());
  const auto waiting = client.Await("Security.certificateError", std::string());
  const auto event_id = waiting.FindIntByDottedPath("params.eventId");
  ASSERT_TRUE(event_id);

  EXPECT_FALSE(ErrorOf(client.Send("Runtime.evaluate",
      base::DictValue().Set("expression", "1"), capability)));
  warned.Wait();
  EXPECT_TRUE(tab()->GetPrimaryMainFrame()->IsErrorDocument());
  EXPECT_TRUE(client.closed());
}

// The same holds for one waiting on another debugger (here a browser-wide
// session's override): at the hold it goes back to the person, and an answer
// from that debugger sent right behind the hold finds nothing to decide.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, BrowserWideOverrideWaitingAtTheHoldGoesToThePerson) {
  net::EmbeddedTestServer mismatched(net::EmbeddedTestServer::TYPE_HTTPS);
  mismatched.SetSSLConfig(net::EmbeddedTestServer::CERT_MISMATCHED_NAME);
  mismatched.AddDefaultHandlers(GetChromeTestDataDir());
  ASSERT_TRUE(mismatched.Start());
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  const std::string capability = Capability();
  AuxClient client(tab());
  auto browser_wide = AuxClient::ForBrowser();
  EXPECT_FALSE(ErrorOf(browser_wide->Send("Security.enable", {}, std::string())));
  EXPECT_FALSE(ErrorOf(browser_wide->Send("Security.setOverrideCertificateErrors",
      base::DictValue().Set("override", true), std::string())));

  content::TestNavigationObserver warned(tab());
  tab()->GetController().LoadURL(mismatched.GetURL("warned.test", "/title1.html"),
                                 content::Referrer(), ui::PAGE_TRANSITION_TYPED,
                                 std::string());
  const auto waiting = browser_wide->Await("Security.certificateError", std::string());
  const auto event_id = waiting.FindIntByDottedPath("params.eventId");
  ASSERT_TRUE(event_id);

  // The answer comes right behind the capability, before anything else runs.
  const int held = client.Post("Runtime.evaluate",
      base::DictValue().Set("expression", "1"), capability);
  auto late = browser_wide->Send("Security.handleCertificateError",
      base::DictValue().Set("eventId", *event_id).Set("action", "continue"),
      std::string());
  ASSERT_TRUE(ErrorOf(late));
  EXPECT_EQ(*ErrorOf(late), "Unknown event id: " + base::NumberToString(*event_id));
  EXPECT_FALSE(ErrorOf(client.Answer(held)));
  warned.Wait();
  EXPECT_TRUE(tab()->GetPrimaryMainFrame()->IsErrorDocument());
  EXPECT_TRUE(client.closed());
}

// A guarded session's guards reach only its own tab's targets: another tab it
// attaches keeps its own rules. And it attaches flattened only, so nothing it
// attaches escapes them; before the hold it is ordinary DevTools.
IN_PROC_BROWSER_TEST_F(AuxTabReferenceBrowserTest, GuardsReachOnlyTheirOwnTab) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Page("a.test")));
  content::WebContents* first = tab();
  ASSERT_TRUE(ui_test_utils::NavigateToURLWithDisposition(
      browser(), Page("b.test"), WindowOpenDisposition::kNewForegroundTab,
      ui_test_utils::BROWSER_TEST_WAIT_FOR_LOAD_STOP));
  const std::string second_id = content::DevToolsAgentHost::GetOrCreateFor(tab())->GetId();
  const auto first_reference = CaptureNamedAuxTabReferenceForProfile(
      profile(), content::DevToolsAgentHost::GetOrCreateFor(first)->GetId());
  ASSERT_TRUE(first_reference.FindBool("success").value_or(false));
  const std::string capability = *first_reference.FindString("documentCapability");

  AuxClient client(content::DevToolsAgentHost::GetOrCreateFor(first), /*trusted=*/true);
  const auto attach = [&](bool flatten) {
    return client.Send("Target.attachToTarget",
        base::DictValue().Set("targetId", second_id).Set("flatten", flatten),
        std::string());
  };
  // Before the hold: ordinary DevTools.
  auto unflattened = attach(false);
  EXPECT_FALSE(ErrorOf(unflattened));
  ASSERT_TRUE(unflattened.FindStringByDottedPath("result.sessionId"));
  EXPECT_FALSE(ErrorOf(client.Send("Target.detachFromTarget",
      base::DictValue().Set("sessionId",
          *unflattened.FindStringByDottedPath("result.sessionId")),
      std::string())));

  EXPECT_FALSE(ErrorOf(client.Send("Runtime.evaluate",
      base::DictValue().Set("expression", "1"), capability)));
  auto refused = attach(false);
  ASSERT_TRUE(ErrorOf(refused));
  EXPECT_EQ(*ErrorOf(refused), kFlattenedOnly);
  auto refused_auto = client.Send("Target.setAutoAttach",
      base::DictValue().Set("autoAttach", true).Set("waitForDebuggerOnStart", false)
          .Set("flatten", false), capability);
  ASSERT_TRUE(ErrorOf(refused_auto));
  EXPECT_EQ(*ErrorOf(refused_auto), kFlattenedOnly);

  auto other = attach(true);
  const auto* other_session = other.FindStringByDottedPath("result.sessionId");
  ASSERT_TRUE(other_session);
  // The person moves the held tab on: the other tab's session keeps working,
  // and its events keep coming once the held tab is let go.
  ASSERT_TRUE(content::NavigateToURL(first, Page("c.test")));
  EXPECT_FALSE(ErrorOf(client.Send("Runtime.enable", {}, std::string(), *other_session)));
  ASSERT_TRUE(content::NavigateToURL(first, GURL("chrome://version")));
  client.ClearEvents();
  ASSERT_TRUE(content::ExecJs(tab(), "console.log('still mine')"));
  client.Await("Runtime.consoleAPICalled", *other_session);
}

}  // namespace
