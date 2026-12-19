// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
//
// The native filter's request throttle end to end: rules saved through the
// service's own saveCustomRules, loads from a page on a.test. Each blocked
// load must end with the page still alive; before the throttle deferred its
// cancels, several of these completed loads inside ThrottlingURLLoader::Start()
// and failed CHECKs in their callers (AUX-MAC-5, -7, -8).

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <tuple>

#include "base/functional/bind.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/synchronization/lock.h"
#include "base/task/sequenced_task_runner.h"
#include "base/test/run_until.h"
#include "base/test/scoped_feature_list.h"
#include "base/test/test_future.h"
#include "base/values.h"
#include "chrome/browser/extensions/api/aux_adblock/filter_hooks.h"
#include "chrome/browser/extensions/api/aux_adblock/filter_service.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/test/base/in_process_browser_test.h"
#include "chrome/test/base/ui_test_utils.h"
#include "content/public/browser/web_contents.h"
#include "content/public/test/browser_test.h"
#include "content/public/test/browser_test_utils.h"
#include "content/public/test/test_navigation_observer.h"
#include "net/base/features.h"
#include "net/base/net_errors.h"
#include "net/dns/mock_host_resolver.h"
#include "net/http/http_status_code.h"
#include "net/test/embedded_test_server/embedded_test_server.h"
#include "net/test/embedded_test_server/http_request.h"
#include "net/test/embedded_test_server/http_response.h"
#include "url/gurl.h"

namespace aux_adblock {
namespace {

// Every path holding this is blocked; "||b.test^" blocks the other site.
constexpr char kRules[] = "/aux-blocked-\n||b.test^\n";

constexpr char kStartWorker[] = R"JS(
  new Promise(resolve => {
    const worker = new Worker($1);
    worker.onmessage = event => resolve(event.data);
    worker.onerror = event => {
      event.preventDefault();
      resolve('error');
    };
  })
)JS";

constexpr char kRegister[] = R"JS(
  (async () => {
    try {
      await navigator.serviceWorker.register($1);
      await navigator.serviceWorker.ready;
      return 'DONE';
    } catch (error) {
      return 'error';
    }
  })()
)JS";

constexpr char kUpdate[] = R"JS(
  (async () => {
    try {
      await (await navigator.serviceWorker.ready).update();
      return 'DONE';
    } catch (error) {
      return 'error';
    }
  })()
)JS";

constexpr char kFetch[] = "fetch($1).then(() => 'loaded', () => 'error')";

// A 103 hinting one blocked and one allowed script, then a page that uses
// neither, so only the Early Hints preloads ask for them.
class EarlyHintsResponse final : public net::test_server::HttpResponse {
 public:
  void SendResponse(
      base::WeakPtr<net::test_server::HttpResponseDelegate> delegate) override {
    delegate->SendResponseHeaders(
        net::HTTP_EARLY_HINTS, "Early Hints",
        {{"Link", "</aux-blocked-hint.js>; rel=preload; as=script"},
         {"Link", "</allowed-hint.js>; rel=preload; as=script"}});
    delegate->SendResponseHeaders(net::HTTP_OK, "OK",
                                  {{"Content-Type", "text/html"}});
    delegate->SendContentsAndFinish("<title>hinted</title>");
  }
};

// A response held open until the test explicitly releases it, used to verify
// in-flight subresource requests survive StoragePartition::ResetURLLoaderFactories.
class HeldResponse final : public net::test_server::HttpResponse {
 public:
  using RegisterCallback = base::OnceCallback<void(
      scoped_refptr<base::SequencedTaskRunner>,
      base::WeakPtr<net::test_server::HttpResponseDelegate>)>;
  explicit HeldResponse(RegisterCallback on_send)
      : on_send_(std::move(on_send)) {}
  void SendResponse(
      base::WeakPtr<net::test_server::HttpResponseDelegate> delegate) override {
    std::move(on_send_).Run(base::SequencedTaskRunner::GetCurrentDefault(),
                            std::move(delegate));
  }

 private:
  RegisterCallback on_send_;
};

class AuxFilterBrowserTest : public InProcessBrowserTest {
 protected:
  AuxFilterBrowserTest() {
    feature_list_.InitAndEnableFeature(
        net::features::kEnableEarlyHintsOnHttp11);
  }

  void SetUpOnMainThread() override {
    InProcessBrowserTest::SetUpOnMainThread();
    // The filter skips localhost, so the pages are on a.test and b.test.
    host_resolver()->AddRule("*", "127.0.0.1");
    server_.SetSSLConfig(net::EmbeddedTestServer::CERT_TEST_NAMES);
    server_.RegisterRequestHandler(base::BindRepeating(
        &AuxFilterBrowserTest::Handle, base::Unretained(this)));
    ASSERT_TRUE(server_.Start());
    SaveRules(kRules);
    ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Url("/page.html")));
  }

  void TearDownOnMainThread() override {
    ReleaseHeldResponse("");
    InProcessBrowserTest::TearDownOnMainThread();
  }

  // Saves `rules` as the custom rules and waits until they decide loads.
  void SaveRules(const std::string& rules, const std::string& now_blocked =
                                               "/aux-blocked-probe.js") {
    FilterService* service = FilterService::Get(browser()->GetProfile());
    ASSERT_TRUE(base::test::RunUntil([&] { return service->loaded(); }));
    base::test::TestFuture<std::optional<base::Value>, std::string> saved;
    base::ListValue args;
    args.Append(base::DictValue().Set("rules", rules));
    service->Invoke("saveCustomRules", std::move(args), saved.GetCallback());
    ASSERT_EQ("", std::get<1>(saved.Take()));
    const Request probe = MakeFilterRequest(
        Url(now_blocked), Url("/page.html"), "script");
    ASSERT_TRUE(base::test::RunUntil(
        [&] { return service->Evaluate(probe).block; }));
  }

  GURL Url(const std::string& path) const {
    return server_.GetURL("a.test", path);
  }

  GURL HostUrl(const std::string& host, const std::string& path) const {
    return server_.GetURL(host, path);
  }

  GURL BlockedSiteUrl(const std::string& path) const {
    return server_.GetURL("b.test", path);
  }

  content::WebContents* web_contents() {
    return browser()->GetTabStripModel()->GetActiveWebContents();
  }

  int Requests(const std::string& path) {
    base::AutoLock hold(lock_);
    const auto found = requests_.find(path);
    return found == requests_.end() ? 0 : found->second;
  }

  bool HasHeldResponse() {
    base::AutoLock hold(lock_);
    return held_runner_ != nullptr;
  }

  void ReleaseHeldResponse(std::string body) {
    scoped_refptr<base::SequencedTaskRunner> runner;
    base::WeakPtr<net::test_server::HttpResponseDelegate> delegate;
    {
      base::AutoLock hold(lock_);
      runner = std::move(held_runner_);
      delegate = std::move(held_delegate_);
    }
    if (!runner) {
      return;
    }
    runner->PostTask(
        FROM_HERE,
        base::BindOnce(
            [](base::WeakPtr<net::test_server::HttpResponseDelegate> delegate,
               std::string body) {
              if (!delegate) {
                return;
              }
              delegate->SendResponseHeaders(
                  net::HTTP_OK, "OK", {{"Content-Type", "text/plain"}});
              delegate->SendContentsAndFinish(body);
            },
            std::move(delegate), std::move(body)));
  }

  // The page still answers: no CHECK took the browser or renderer down.
  void ExpectAlive() { EXPECT_EQ(2, content::EvalJs(web_contents(), "1 + 1")); }

 private:
  void StoreHeldResponse(
      scoped_refptr<base::SequencedTaskRunner> runner,
      base::WeakPtr<net::test_server::HttpResponseDelegate> delegate) {
    base::AutoLock hold(lock_);
    held_runner_ = std::move(runner);
    held_delegate_ = std::move(delegate);
  }

  std::unique_ptr<net::test_server::HttpResponse> Handle(
      const net::test_server::HttpRequest& request) {
    const std::string path = request.GetURL().GetPath();
    {
      base::AutoLock hold(lock_);
      ++requests_[path];
    }
    if (path == "/early-hints") {
      return std::make_unique<EarlyHintsResponse>();
    }
    if (path == "/held.txt") {
      return std::make_unique<HeldResponse>(base::BindOnce(
          &AuxFilterBrowserTest::StoreHeldResponse, base::Unretained(this)));
    }
    auto response = std::make_unique<net::test_server::BasicHttpResponse>();
    if (path == "/redirect-worker.js") {
      response->set_code(net::HTTP_FOUND);
      response->AddCustomHeader("Location", "/aux-blocked-target.js");
      return response;
    }
    if (path == "/quirks.html") {
      response->set_content_type("text/html");
      response->set_content(
          "<title>quirks</title>"
          "<div id='gen-mixedid'>id</div>"
          "<div id='cls-el' class='gen-mixedcase'>cls</div>"
          "<div id='keep-el' class='regular'>keep</div>");
    } else if (path.ends_with(".html")) {
      response->set_content_type("text/html");
      response->set_content("<!doctype html><title>page</title>");
    } else if (path.find("sw") != std::string::npos) {
      response->set_content_type("text/javascript");
      response->set_content("self.addEventListener('fetch', () => {});");
    } else if (path.ends_with(".js")) {
      response->set_content_type("text/javascript");
      response->set_content("postMessage('ready');");
    } else {
      response->set_content_type("text/plain");
      response->set_content("data");
    }
    return response;
  }

  base::test::ScopedFeatureList feature_list_;
  net::EmbeddedTestServer server_{net::EmbeddedTestServer::TYPE_HTTPS};
  base::Lock lock_;
  std::map<std::string, int> requests_;
  scoped_refptr<base::SequencedTaskRunner> held_runner_;
  base::WeakPtr<net::test_server::HttpResponseDelegate> held_delegate_;
};

IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest, BlocksSubresource) {
  EXPECT_EQ("error", content::EvalJs(web_contents(),
                                     content::JsReplace(
                                         kFetch, "/aux-blocked-data.txt")));
  EXPECT_EQ("loaded", content::EvalJs(web_contents(),
                                      content::JsReplace(
                                          kFetch, "/allowed-data.txt")));
  EXPECT_EQ(0, Requests("/aux-blocked-data.txt"));
  EXPECT_EQ(1, Requests("/allowed-data.txt"));

  // A frame from a blocked site fails with the filter's error.
  content::TestNavigationObserver frame(web_contents(), 1);
  EXPECT_TRUE(content::ExecJs(
      web_contents(),
      content::JsReplace("const f = document.createElement('iframe');"
                         "f.src = $1; document.body.appendChild(f);",
                         BlockedSiteUrl("/page.html"))));
  frame.Wait();
  EXPECT_EQ(net::ERR_BLOCKED_BY_CLIENT, frame.last_net_error_code());
  ExpectAlive();
}

IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest, BlocksDedicatedWorkerScript) {
  EXPECT_EQ("error",
            content::EvalJs(web_contents(),
                            content::JsReplace(kStartWorker,
                                               "/aux-blocked-worker.js")));
  EXPECT_EQ("ready", content::EvalJs(web_contents(),
                                     content::JsReplace(kStartWorker,
                                                        "/allowed-worker.js")));
  EXPECT_EQ(0, Requests("/aux-blocked-worker.js"));
  ExpectAlive();
}

// The throttle's redirect check: the worker script redirects to a blocked
// URL, which is cancelled before it is requested.
IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest, BlocksRedirectTarget) {
  EXPECT_EQ("error",
            content::EvalJs(web_contents(),
                            content::JsReplace(kStartWorker,
                                               "/redirect-worker.js")));
  EXPECT_EQ(1, Requests("/redirect-worker.js"));
  EXPECT_EQ(0, Requests("/aux-blocked-target.js"));
  ExpectAlive();
}

IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest, BlocksServiceWorkerRegistration) {
  EXPECT_EQ("error",
            content::EvalJs(web_contents(),
                            content::JsReplace(kRegister, "/aux-blocked-sw.js")));
  EXPECT_EQ(0, Requests("/aux-blocked-sw.js"));
  EXPECT_EQ("DONE", content::EvalJs(web_contents(),
                                    content::JsReplace(kRegister, "/sw.js")));
  ExpectAlive();
}

IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest, BlocksServiceWorkerUpdateCheck) {
  EXPECT_EQ("DONE", content::EvalJs(web_contents(),
                                    content::JsReplace(kRegister,
                                                       "/sw-update.js")));
  const int fetched = Requests("/sw-update.js");
  ASSERT_GE(fetched, 1);

  SaveRules(std::string(kRules) + "/sw-update.js\n", "/sw-update.js");
  EXPECT_EQ("error", content::EvalJs(web_contents(), kUpdate));
  EXPECT_EQ(fetched, Requests("/sw-update.js"));
  ExpectAlive();
}

IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest, BlocksEarlyHintsPreload) {
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Url("/early-hints")));
  // The allowed hint shows the preloads ran; the blocked one never left.
  ASSERT_TRUE(
      base::test::RunUntil([&] { return Requests("/allowed-hint.js") > 0; }));
  EXPECT_EQ(0, Requests("/aux-blocked-hint.js"));
  ExpectAlive();
  // The browser still navigates: the preload bookkeeping is intact.
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Url("/page.html")));
  ExpectAlive();
}

IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest, PauseResumeAndDisableLiveOnOpenPage) {
  FilterService* service = FilterService::Get(browser()->GetProfile());
  // Navigate while paused so MaybeProxyURLLoaderFactory bypasses ProxyFactory.
  service->SetPaused("a.test", true);
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Url("/page.html")));
  EXPECT_EQ("loaded", content::EvalJs(web_contents(),
                                      content::JsReplace(
                                          kFetch, "/aux-blocked-paused.txt")));

  // Resuming resets bypassed factories so filtering resumes live without reload.
  service->SetPaused("a.test", false);
  ASSERT_TRUE(base::test::RunUntil([&] {
    return content::EvalJs(web_contents(),
                           content::JsReplace(kFetch, "/aux-blocked-resumed.txt"))
               .ExtractString() == "error";
  }));

  // Navigate while globally disabled (again bypassing ProxyFactory), then
  // re-enable live without reload.
  base::test::TestFuture<std::optional<base::Value>, std::string> off;
  service->Invoke("setEnabled", base::ListValue().Append(false),
                  off.GetCallback());
  ASSERT_EQ("", std::get<1>(off.Take()));
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Url("/page.html")));
  EXPECT_EQ("loaded", content::EvalJs(web_contents(),
                                      content::JsReplace(
                                          kFetch, "/aux-blocked-off.txt")));

  base::test::TestFuture<std::optional<base::Value>, std::string> on;
  service->Invoke("setEnabled", base::ListValue().Append(true),
                  on.GetCallback());
  ASSERT_EQ("", std::get<1>(on.Take()));
  ASSERT_TRUE(base::test::RunUntil([&] {
    return content::EvalJs(web_contents(),
                           content::JsReplace(kFetch, "/aux-blocked-on.txt"))
               .ExtractString() == "error";
  }));
  ExpectAlive();
}

IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest, ConcurrentSubresourceBurst) {
  const std::string script = R"JS(
    Promise.all(Array.from({length: 24}, (_, i) =>
      fetch(i % 2 === 0 ? '/aux-blocked-burst-' + i + '.txt'
                        : '/allowed-burst-' + i + '.txt')
        .then(() => 'ok', () => 'blocked')
    )).then(results => results.filter((r, i) =>
      r === (i % 2 === 0 ? 'blocked' : 'ok')).length)
  )JS";
  EXPECT_EQ(24, content::EvalJs(web_contents(), script));
  ExpectAlive();
}

IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest, CosmeticCssAndProceduralApplyAndCleanUp) {
  SaveRules(std::string(kRules) +
            "a.test##.aux-ad-box\n"
            "a.test##.aux-promo:has-text(Sponsored)\n");
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Url("/page.html")));
  EXPECT_TRUE(content::ExecJs(
      web_contents(),
      "document.body.innerHTML = "
      "'<div id=ad class=aux-ad-box>ad</div>"
      "<div id=promo class=aux-promo>Sponsored deal</div>"
      "<div id=keep class=aux-promo>Regular content</div>';"));
  ASSERT_TRUE(base::test::RunUntil([&] {
    return content::EvalJs(
               web_contents(),
               "getComputedStyle(document.getElementById('ad')).display === 'none' && "
               "getComputedStyle(document.getElementById('promo')).display === 'none' && "
               "getComputedStyle(document.getElementById('keep')).display !== 'none'")
        .ExtractBool();
  }));

  // Pausing removes both user-stylesheet CSS and procedural hiding live.
  FilterService::Get(browser()->GetProfile())->SetPaused("a.test", true);
  ASSERT_TRUE(base::test::RunUntil([&] {
    return content::EvalJs(
               web_contents(),
               "getComputedStyle(document.getElementById('ad')).display !== 'none' && "
               "getComputedStyle(document.getElementById('promo')).display !== 'none'")
        .ExtractBool();
  }));
  ExpectAlive();
}

IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest,
                       InFlightSubresourceSurvivesFactoryReset) {
  EXPECT_TRUE(content::ExecJs(
      web_contents(),
      "window.__held = fetch('/held.txt').then("
      "  r => r.ok ? r.text() : 'http-' + r.status,"
      "  () => 'aborted');"));
  ASSERT_TRUE(base::test::RunUntil([&] { return HasHeldResponse(); }));

  // Pausing and resuming another site invokes ResetURLLoaderFactories(),
  // disconnecting ProxyFactory's target URLLoaderFactory pipe while /held.txt
  // is still in flight on a.test.
  FilterService* service = FilterService::Get(browser()->GetProfile());
  service->SetPaused("other.test", true);
  service->SetPaused("other.test", false);

  // Subsequent allowed + blocked loads complete through a fresh ProxyFactory,
  // ensuring the Network Service has processed ResetURLLoaderFactories().
  EXPECT_EQ("loaded",
            content::EvalJs(web_contents(),
                            content::JsReplace(
                                kFetch, "/allowed-after-reset.txt")));
  EXPECT_EQ("error",
            content::EvalJs(web_contents(),
                            content::JsReplace(
                                kFetch, "/aux-blocked-after-reset.txt")));

  // The already-started in-flight request must complete normally.
  ReleaseHeldResponse("survived");
  EXPECT_EQ("survived", content::EvalJs(web_contents(), "window.__held"));
  ExpectAlive();
}

IN_PROC_BROWSER_TEST_F(
    AuxFilterBrowserTest,
    GenericCosmeticTokenHidingDynamicShadowIframeAndExceptions) {
  SaveRules(std::string(kRules) +
            "##.gen-ad-class\n"
            "###gen-ad-id\n"
            "##.gen-wrap > .gen-nested\n"
            "##[data-aux-unindexed=\"1\"]\n"
            "##.gen-excepted\n"
            "a.test#@#.gen-excepted\n"
            "##[data-aux-unindexed-exc=\"1\"]\n"
            "a.test#@#[data-aux-unindexed-exc=\"1\"]\n"
            "##.gen-global-exc\n"
            "#@#.gen-global-exc\n");
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Url("/page.html")));

  // Initial + dynamic DOM elements, class/id mutations, complex selector,
  // unindexed attribute rule, Shadow DOM (attached & pre-populated), and #@#
  // exceptions on a.test.
  EXPECT_TRUE(content::ExecJs(
      web_contents(),
      R"JS(
        document.body.innerHTML =
          '<div id="cls" class="gen-ad-class">ad</div>' +
          '<div id="gen-ad-id">id-ad</div>' +
          '<div id="wrap"><div id="nested" class="gen-nested">nested</div></div>' +
          '<div id="unidx" data-aux-unindexed="1">attr-ad</div>' +
          '<div id="exc" class="gen-excepted">kept-exc</div>' +
          '<div id="unidx-exc" data-aux-unindexed-exc="1">kept-unidx-exc</div>' +
          '<div id="global-exc" class="gen-global-exc">kept-global</div>' +
          '<div id="mut-cls">mut-cls</div>' +
          '<div id="mut-id">mut-id</div>' +
          '<div id="clean" class="clean-item">clean</div>' +
          '<div id="sh1"></div>';
        const sr1 = document.getElementById('sh1').attachShadow({mode: 'open'});
        sr1.innerHTML = '<div id="s-ad" class="gen-ad-class">s1</div>' +
                        '<div id="s-ok" class="clean-item">s1-ok</div>';
        // Disconnected host with populated ShadowRoot connected afterward.
        const sh2 = document.createElement('div');
        sh2.id = 'sh2';
        const sr2 = sh2.attachShadow({mode: 'open'});
        sr2.innerHTML = '<div id="s-ad2" class="gen-ad-class">s2</div>';
        document.body.appendChild(sh2);
      )JS"));

  ASSERT_TRUE(base::test::RunUntil([&] {
    return content::EvalJs(
               web_contents(),
               R"JS(
                 getComputedStyle(document.getElementById('cls')).display === 'none' &&
                 getComputedStyle(document.getElementById('gen-ad-id')).display === 'none' &&
                 getComputedStyle(document.getElementById('nested')).display !== 'none' &&
                 getComputedStyle(document.getElementById('unidx')).display === 'none' &&
                 getComputedStyle(document.getElementById('exc')).display !== 'none' &&
                 getComputedStyle(document.getElementById('unidx-exc')).display !== 'none' &&
                 getComputedStyle(document.getElementById('global-exc')).display !== 'none' &&
                 getComputedStyle(document.getElementById('clean')).display !== 'none' &&
                 getComputedStyle(document.getElementById('sh1').shadowRoot.getElementById('s-ad')).display === 'none' &&
                 getComputedStyle(document.getElementById('sh1').shadowRoot.getElementById('s-ok')).display !== 'none' &&
                 getComputedStyle(document.getElementById('sh2').shadowRoot.getElementById('s-ad2')).display === 'none'
               )JS")
        .ExtractBool();
  }));

  // Synchronous dynamic mutations must hide immediately on the very next
  // getComputedStyle read (zero FOUC, zero MutationObserver delay).
  EXPECT_EQ(
      true,
      content::EvalJs(
          web_contents(),
          R"JS(
            const mc = document.getElementById('mut-cls');
            mc.classList.add('gen-ad-class');
            const mi = document.getElementById('mut-id');
            mi.id = 'gen-ad-id';
            document.getElementById('wrap').classList.add('gen-wrap');
            getComputedStyle(mc).display === 'none' &&
              getComputedStyle(mi).display === 'none' &&
              getComputedStyle(document.getElementById('nested')).display === 'none'
          )JS"));

  // Same-origin iframe on a.test exercises same-renderer cached_generic_id
  // elision + AuxCosmeticIndexCache / AuxSharedStyleSheetCache reuse while
  // honoring a.test#@# exceptions.
  content::TestNavigationObserver same_origin_nav(web_contents(), 1);
  EXPECT_TRUE(content::ExecJs(
      web_contents(),
      content::JsReplace(
          "const f = document.createElement('iframe');"
          "f.id = 'same-origin-child'; f.src = $1; document.body.appendChild(f);",
          Url("/page.html"))));
  same_origin_nav.Wait();
  content::RenderFrameHost* same_origin_child =
      content::ChildFrameAt(web_contents()->GetPrimaryMainFrame(), 0);
  ASSERT_NE(nullptr, same_origin_child);
  EXPECT_TRUE(content::ExecJs(
      same_origin_child,
      "document.body.innerHTML = "
      "'<div id=s-ad class=gen-ad-class>a</div>"
      "<div id=s-exc class=gen-excepted>b</div>"
      "<div id=s-uexc data-aux-unindexed-exc=1>c</div>';"));
  ASSERT_TRUE(base::test::RunUntil([&] {
    return content::EvalJs(
               same_origin_child,
               "getComputedStyle(document.getElementById('s-ad')).display === 'none' && "
               "getComputedStyle(document.getElementById('s-exc')).display !== 'none' && "
               "getComputedStyle(document.getElementById('s-uexc')).display !== 'none'")
        .ExtractBool();
  }));

  // Cross-origin OOPIF iframe on c.test (no a.test#@# exceptions) must hide
  // BOTH .gen-ad-class and .gen-excepted and [data-aux-unindexed-exc="1"],
  // while still honoring global #@#.
  content::TestNavigationObserver iframe_nav(web_contents(), 1);
  EXPECT_TRUE(content::ExecJs(
      web_contents(),
      content::JsReplace(
          "const f = document.createElement('iframe');"
          "f.id = 'child'; f.src = $1; document.body.appendChild(f);",
          HostUrl("c.test", "/page.html"))));
  iframe_nav.Wait();
  content::RenderFrameHost* child =
      content::ChildFrameAt(web_contents()->GetPrimaryMainFrame(), 1);
  ASSERT_NE(nullptr, child);
  EXPECT_TRUE(content::ExecJs(
      child,
      "document.body.innerHTML = "
      "'<div id=c-ad class=gen-ad-class>a</div>"
      "<div id=c-exc class=gen-excepted>b</div>"
      "<div id=c-uexc data-aux-unindexed-exc=1>c</div>"
      "<div id=c-gexc class=gen-global-exc>d</div>';"));
  ASSERT_TRUE(base::test::RunUntil([&] {
    return content::EvalJs(
               child,
               "getComputedStyle(document.getElementById('c-ad')).display === 'none' && "
               "getComputedStyle(document.getElementById('c-exc')).display === 'none' && "
               "getComputedStyle(document.getElementById('c-uexc')).display === 'none' && "
               "getComputedStyle(document.getElementById('c-gexc')).display !== 'none'")
        .ExtractBool();
  }));

  // Live pause un-hides all generic rules (indexed, unindexed, shadow);
  // live resume re-hides them without resending the generic bundle.
  FilterService* service = FilterService::Get(browser()->GetProfile());
  service->SetPaused("a.test", true);
  ASSERT_TRUE(base::test::RunUntil([&] {
    return content::EvalJs(
               web_contents(),
               "getComputedStyle(document.getElementById('cls')).display !== 'none' && "
               "getComputedStyle(document.getElementById('unidx')).display !== 'none' && "
               "getComputedStyle(document.getElementById('sh1').shadowRoot.getElementById('s-ad')).display !== 'none'")
        .ExtractBool();
  }));
  service->SetPaused("a.test", false);
  ASSERT_TRUE(base::test::RunUntil([&] {
    return content::EvalJs(
               web_contents(),
               "getComputedStyle(document.getElementById('cls')).display === 'none' && "
               "getComputedStyle(document.getElementById('unidx')).display === 'none' && "
               "getComputedStyle(document.getElementById('sh1').shadowRoot.getElementById('s-ad')).display === 'none'")
        .ExtractBool();
  }));
  ExpectAlive();
}

IN_PROC_BROWSER_TEST_F(AuxFilterBrowserTest,
                       GenericCosmeticQuirksModeCaseInsensitive) {
  SaveRules(std::string(kRules) +
            "##.gen-mixedCase\n"
            "###gen-mixedId\n");
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), Url("/quirks.html")));
  EXPECT_EQ("BackCompat",
            content::EvalJs(web_contents(), "document.compatMode"));
  ASSERT_TRUE(base::test::RunUntil([&] {
    return content::EvalJs(
               web_contents(),
               "getComputedStyle(document.getElementById('gen-mixedid')).display === 'none' && "
               "getComputedStyle(document.getElementById('cls-el')).display === 'none' && "
               "getComputedStyle(document.getElementById('keep-el')).display !== 'none'")
        .ExtractBool();
  }));
  ExpectAlive();
}

}  // namespace
}  // namespace aux_adblock
