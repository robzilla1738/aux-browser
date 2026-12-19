// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
//
// AuxActor over CDP, as the daemon drives it. See AuxActor.pdl for the wire format.

#include <algorithm>
#include <functional>
#include <map>
#include <memory>
#include <set>
#include <optional>
#include <string>
#include <vector>

#include "base/base64.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/memory/ref_counted.h"
#include "base/numerics/safe_conversions.h"
#include "base/run_loop.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/test/run_until.h"
#include "base/test/scoped_feature_list.h"
#include "base/test/test_future.h"
#include "base/values.h"
#include "chrome/browser/actor/actor_keyed_service.h"
#include "chrome/browser/aux/actor/agent_surface.h"
#include "chrome/browser/browser_actuator/browser_actuator_service_factory.h"
#include "chrome/browser/browser_actuator/transport/transport_service_factory.h"
#include "chrome/browser/history/history_service_factory.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/aux/page_identity.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/test/base/in_process_browser_test.h"
#include "chrome/test/base/ui_test_utils.h"
#include "components/browser_actuator/public/features.h"
#include "components/optimization_guide/proto/features/common_quality_data.pb.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/file_select_listener.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/visibility.h"
#include "content/public/browser/web_contents.h"
#include "third_party/blink/public/mojom/page/page_visibility_state.mojom.h"
#include "content/public/test/browser_test.h"
#include "content/public/test/browser_test_utils.h"
#include "net/dns/mock_host_resolver.h"
#include "net/test/embedded_test_server/embedded_test_server.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/base/clipboard/clipboard.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "ui/gfx/codec/png_codec.h"

namespace aux::actor {
namespace {

constexpr char kChat[] = "chat-a";

class RecordingFileChooser final : public content::FileSelectListener {
 public:
  void FileSelected(
      std::vector<blink::mojom::FileChooserFileInfoPtr> files,
      const base::FilePath&,
      blink::mojom::FileChooserParams::Mode) override {
    for (const auto& file : files) {
      selected.push_back(file->get_native_file()->file_path);
    }
  }

  void FileSelectionCanceled() override { cancelled = true; }

  std::vector<base::FilePath> selected;
  bool cancelled = false;

 private:
  ~RecordingFileChooser() override = default;
};

// The daemon's side of the CDP connection, attached to the browser target.
class CdpClient : public content::DevToolsAgentHostClient {
 public:
  explicit CdpClient(bool authenticated)
      : CdpClient(authenticated,
                  content::DevToolsAgentHost::CreateForBrowser(
                      nullptr,
                      content::DevToolsAgentHost::CreateServerSocketCallback())) {}
  CdpClient(bool authenticated, scoped_refptr<content::DevToolsAgentHost> host)
      : authenticated_(authenticated), host_(std::move(host)) {
    host_->AttachClient(this);
  }
  ~CdpClient() override {
    if (host_) {
      host_->DetachClient(this);
    }
  }

  // Detaching is the session closing.
  void Close() {
    host_->DetachClient(this);
    host_ = nullptr;
  }

  // Sends without waiting; returns the message id.
  int Post(const std::string& method, base::DictValue params) {
    const int id = ++last_id_;
    base::DictValue message;
    message.Set("id", id);
    message.Set("method", method);
    message.Set("params", std::move(params));
    std::string json;
    base::JSONWriter::Write(message, &json);
    host_->DispatchProtocolMessage(this, base::as_byte_span(json));
    return id;
  }

  // The full response: {"result": ...} or {"error": ...}.
  base::DictValue Await(int id) {
    EXPECT_TRUE(base::test::RunUntil([&] { return responses_.contains(id); }))
        << id;
    base::DictValue response = std::move(responses_[id]);
    responses_.erase(id);
    return response;
  }

  base::DictValue Send(const std::string& method, base::DictValue params) {
    return Await(Post(method, std::move(params)));
  }

  base::DictValue Result(const std::string& method, base::DictValue params) {
    base::DictValue response = Send(method, std::move(params));
    EXPECT_FALSE(response.contains("error"))
        << method << ": " << *response.FindDict("error");
    base::DictValue* result = response.FindDict("result");
    return result ? std::move(*result) : base::DictValue();
  }

  // The error message, which is the contract's code.
  std::string ErrorCode(const std::string& method, base::DictValue params) {
    base::DictValue response = Send(method, std::move(params));
    const std::string* message = response.FindStringByDottedPath("error.message");
    return message ? *message : std::string();
  }

  std::vector<base::DictValue> Events(const std::string& method) {
    std::vector<base::DictValue> out;
    for (const base::DictValue& event : events_) {
      if (*event.FindString("method") == method) {
        out.push_back(event.FindDict("params")->Clone());
      }
    }
    return out;
  }

  // content::DevToolsAgentHostClient:
  void DispatchProtocolMessage(content::DevToolsAgentHost*,
                               base::span<const uint8_t> message) override {
    std::optional<base::Value> value =
        base::JSONReader::Read(base::as_string_view(message), base::JSON_PARSE_RFC);
    ASSERT_TRUE(value && value->is_dict());
    base::DictValue dict = std::move(value->GetDict());
    if (std::optional<int> id = dict.FindInt("id")) {
      responses_[*id] = std::move(dict);
    } else {
      events_.push_back(std::move(dict));
    }
  }
  void AgentHostClosed(content::DevToolsAgentHost*) override {}
  bool IsTrusted() override { return true; }
  bool IsAuthenticatedRemoteDebuggingSession() override {
    return authenticated_;
  }

 private:
  const bool authenticated_;
  scoped_refptr<content::DevToolsAgentHost> host_;
  int last_id_ = 0;
  std::map<int, base::DictValue> responses_;
  std::vector<base::DictValue> events_;
};

base::DictValue Params(std::initializer_list<std::pair<const char*, base::Value>> entries) {
  base::DictValue params;
  for (const auto& [key, value] : entries) {
    params.Set(key, value.Clone());
  }
  return params;
}

url::Origin Origin(const base::DictValue& event) {
  return url::Origin::Create(GURL(*event.FindString("origin")));
}

optimization_guide::proto::AnnotatedPageContent Apc(const base::DictValue& observation) {
  std::string bytes;
  EXPECT_TRUE(base::Base64Decode(*observation.FindString("apc"), &bytes));
  optimization_guide::proto::AnnotatedPageContent apc;
  EXPECT_TRUE(apc.ParseFromString(bytes));
  return apc;
}

// The ref of the first form control whose field name is `name`.
std::string RefFor(const optimization_guide::proto::AnnotatedPageContent& apc,
                   const std::string& name) {
  const std::string document =
      apc.main_frame_data().document_identifier().serialized_token();
  std::string found;
  std::function<void(const optimization_guide::proto::ContentNode&)> visit =
      [&](const optimization_guide::proto::ContentNode& node) {
        const auto& attributes = node.content_attributes();
        if (found.empty() && attributes.has_form_control_data() &&
            attributes.form_control_data().field_name() == name) {
          found = base::StrCat(
              {document, ":",
               base::NumberToString(attributes.common_ancestor_dom_node_id())});
        }
        for (const auto& child : node.children_nodes()) {
          visit(child);
        }
      };
  visit(apc.root_node());
  return found;
}

class AuxActorBrowserTest : public InProcessBrowserTest {
 public:
  AuxActorBrowserTest() {
    // Turning on Google's cloud actuation must change nothing.
    features_.InitWithFeatures({browser_actuator::kBrowserActuator,
                                browser_actuator::kBrowserActuatorInternals},
                               {});
  }

  void SetUpOnMainThread() override {
    host_resolver()->AddRule("*", "127.0.0.1");
    ASSERT_TRUE(embedded_test_server()->Start());
    cdp_ = std::make_unique<CdpClient>(/*authenticated=*/true);
  }
  void TearDownOnMainThread() override { cdp_.reset(); }

  GURL Page(const std::string& host, const std::string& path) {
    return embedded_test_server()->GetURL(host, path);
  }

  // A surface on `url`, settled and observed. Returns {surfaceId, observation}.
  std::pair<std::string, base::DictValue> Surface(
      const GURL& url,
      const std::vector<std::string>& allowed_origins = {},
      const std::string& navigation = "scoped") {
    base::DictValue params =
        Params({{"chat", base::Value(kChat)},
                {"kind", base::Value("background-tab")},
                {"url", base::Value(url.spec())},
                {"navigation", base::Value(navigation)}});
    if (!allowed_origins.empty()) {
      base::ListValue origins;
      for (const auto& origin : allowed_origins) {
        origins.Append(origin);
      }
      params.Set("allowedOrigins", std::move(origins));
    }
    base::DictValue created = cdp_->Result(
        "AuxActor.createSurface", std::move(params));
    const std::string* id = created.FindStringByDottedPath("surface.surfaceId");
    EXPECT_TRUE(id) << created;
    const std::string surface_id = id ? *id : std::string();
    // The Agent Tabs group sits at the end of the strip.
    TabStripModel* strip = browser()->GetTabStripModel();
    EXPECT_TRUE(content::WaitForLoadStop(strip->GetWebContentsAt(strip->count() - 1)));
    base::DictValue observation =
        cdp_->Result("AuxActor.observe", Params({{"chat", base::Value(kChat)},
                                                 {"surfaceId", base::Value(surface_id)}}))
            .FindDict("observation")
            ->Clone();
    return {surface_id, std::move(observation)};
  }

  base::DictValue Act(const std::string& surface_id,
                      int observation_id,
                      const std::string& actions_json,
                      std::optional<std::string> approved_origin = std::nullopt,
                      bool since = false) {
    auto actions = base::JSONReader::Read(actions_json, base::JSON_PARSE_RFC);
    auto params =
        Params({{"chat", base::Value(kChat)},
                {"surfaceId", base::Value(surface_id)},
                {"observationId", base::Value(observation_id)},
                {"actions", std::move(*actions)}});
    if (approved_origin) {
      params.Set("approvedOrigin", *approved_origin);
    }
    if (since) {
      params.Set("since", true);
    }
    return cdp_->Result("AuxActor.act", std::move(params));
  }

  // A headless surface on `url`. Returns its surfaceId.
  std::string Headless(const GURL& url) {
    base::DictValue created = cdp_->Result(
        "AuxActor.createSurface",
        Params({{"chat", base::Value(kChat)},
                {"kind", base::Value("headless")},
                {"url", base::Value(url.spec())}}));
    const std::string* id = created.FindStringByDottedPath("surface.surfaceId");
    EXPECT_TRUE(id) << created;
    return id ? *id : std::string();
  }

  // Observes `surface_id` until its page's title is `title`.
  base::DictValue ObserveTitled(const std::string& surface_id,
                                const std::string& title) {
    base::DictValue observation;
    EXPECT_TRUE(base::test::RunUntil([&] {
      base::DictValue response = cdp_->Send(
          "AuxActor.observe", Params({{"chat", base::Value(kChat)},
                                      {"surfaceId", base::Value(surface_id)}}));
      const base::DictValue* observed =
          response.FindDictByDottedPath("result.observation");
      if (!observed) {
        return false;
      }
      observation = observed->Clone();
      return Apc(observation).main_frame_data().title() == title;
    })) << title;
    return observation;
  }

  // AuxActor.capture of `surface_id`'s observation, decoded.
  SkBitmap Capture(const std::string& surface_id,
                   const base::DictValue& observation,
                   base::DictValue params) {
    const auto listed = cdp_->Result("AuxActor.listSurfaces",
                                     Params({{"chat", base::Value(kChat)}}));
    for (const base::Value& surface : *listed.FindList("surfaces")) {
      if (*surface.GetDict().FindString("surfaceId") == surface_id) {
        params.Set("spaceId", *surface.GetDict().FindString("spaceId"));
      }
    }
    params.Set("chat", kChat);
    params.Set("surfaceId", surface_id);
    params.Set("observationId", *observation.FindInt("observationId"));
    const auto result = cdp_->Result("AuxActor.capture", std::move(params));
    const auto* encoded = result.FindString("data");
    EXPECT_TRUE(encoded) << result;
    std::string bytes;
    if (!encoded || !base::Base64Decode(*encoded, &bytes)) {
      return SkBitmap();
    }
    SkBitmap bitmap = gfx::PNGCodec::Decode(base::as_byte_span(bytes));
    EXPECT_EQ(*result.FindInt("width"), bitmap.width());
    EXPECT_EQ(*result.FindInt("height"), bitmap.height());
    return bitmap;
  }

  content::WebContents* active() {
    return browser()->GetTabStripModel()->GetActiveWebContents();
  }

  size_t windows() { return GlobalBrowserCollection::GetInstance()->GetSize(); }

 protected:
  base::test::ScopedFeatureList features_;
  std::unique_ptr<CdpClient> cdp_;
};

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, OnlyTheAuthenticatedSessionHasTheDomain) {
  CdpClient plain(/*authenticated=*/false);
  base::DictValue response = plain.Send("AuxActor.getVersion", base::DictValue());
  EXPECT_EQ(*response.FindIntByDottedPath("error.code"), -32601);

  base::DictValue version = cdp_->Result("AuxActor.getVersion", base::DictValue());
  EXPECT_EQ(*version.FindString("contract"), "aux.actor.v1");
}

// Render the AuxBench chart's PNG inside its ordinary form and mixed-weight
// macOS system text. Measure the fourth bar from the actor's cropped pixels.
IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, CapturesVisibleChartInScrollableForm) {
  ui_test_utils::SetAndWaitForBounds(*browser(), gfx::Rect(0, 0, 1024, 780));
  auto [surface, observation] =
      Surface(Page("shop.test", "/aux_actor/weekly-chart.html"));
  auto* strip = browser()->GetTabStripModel();
  auto* chart = strip->GetWebContentsAt(strip->count() - 1);
  auto geometry = content::EvalJs(chart, R"(
    (async () => {
      const image = document.getElementById('chart');
      await image.decode();
      const rect = image.getBoundingClientRect();
      return [rect.x, rect.y, rect.width, rect.height].map(Math.round);
    })()
  )");
  ASSERT_TRUE(geometry.is_ok()) << geometry;
  const auto& region = geometry.ExtractList();
  ASSERT_EQ(region.size(), 4u);
  const auto listed = cdp_->Result(
      "AuxActor.listSurfaces", Params({{"chat", base::Value(kChat)}}));
  const auto* surfaces = listed.FindList("surfaces");
  ASSERT_TRUE(surfaces && surfaces->size() == 1);
  const auto* space = surfaces->front().GetDict().FindString("spaceId");
  ASSERT_TRUE(space);
  const auto result = cdp_->Result(
      "AuxActor.capture",
      Params({{"chat", base::Value(kChat)}, {"surfaceId", base::Value(surface)},
              {"spaceId", base::Value(*space)},
              {"observationId", base::Value(*observation.FindInt("observationId"))},
              {"x", region[0].Clone()}, {"y", region[1].Clone()},
              {"width", region[2].Clone()}, {"height", region[3].Clone()}}));
  const auto* encoded = result.FindString("data");
  ASSERT_TRUE(encoded) << result;
  std::string bytes;
  ASSERT_TRUE(base::Base64Decode(*encoded, &bytes));
  SkBitmap bitmap = gfx::PNGCodec::Decode(base::as_byte_span(bytes));
  // The picture is at the display's device scale.
  const float scale = chart->GetRenderWidgetHostView()->GetDeviceScaleFactor();
  ASSERT_EQ(bitmap.width(), base::ClampRound(region[2].GetInt() * scale));
  ASSERT_EQ(bitmap.height(), base::ClampRound(360 * scale));
  EXPECT_EQ(*result.FindInt("width"), bitmap.width());
  EXPECT_EQ(*result.FindInt("height"), bitmap.height());
  const int bar_x = bitmap.width() * 342 / 640;
  int height = 0;
  for (int y = 0; y < bitmap.height(); ++y) {
    if (bitmap.getColor(bar_x, y) == SkColorSetRGB(46, 140, 150)) {
      ++height;
    }
  }
  // 68 out of the plot's 260 points.
  EXPECT_NEAR(height, 177 * scale, scale);
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, CreatesABackgroundTabInTheAgentGroup) {
  content::WebContents* before = active();
  const int tabs = browser()->GetTabStripModel()->count();
  auto [surface_id, observation] = Surface(Page("shop.test", "/title1.html"));

  // Never activated, never a new window; muted by the Agent Tabs group.
  EXPECT_EQ(active(), before);
  EXPECT_EQ(browser()->GetTabStripModel()->count(), tabs + 1);
  EXPECT_EQ(windows(), 1u);
  content::WebContents* agent = browser()->GetTabStripModel()->GetWebContentsAt(tabs);
  EXPECT_TRUE(agent->IsAudioMuted());
  EXPECT_TRUE(browser()->GetTabStripModel()->GetTabGroupForTab(tabs).has_value());
  // Runtime-owned: the Space's tab tree never adopts it, so its projection stays ready.
  ASSERT_TRUE(aux::PageIdentity::FromWebContents(agent));
  EXPECT_TRUE(aux::PageIdentity::FromWebContents(agent)->runtime_owned());
  EXPECT_EQ(*observation.FindInt("observationId"), 1);

  base::DictValue destroyed = cdp_->Result(
      "AuxActor.destroySurface",
      Params({{"chat", base::Value(kChat)}, {"surfaceId", base::Value(surface_id)}}));
  EXPECT_TRUE(*destroyed.FindBool("destroyed"));
  EXPECT_TRUE(base::test::RunUntil(
      [&] { return browser()->GetTabStripModel()->count() == tabs; }));
  EXPECT_EQ(active(), before);
}

// needsWindow is only for a Space no window shows: an open agent tab doesn't
// make the window's Space look windowless (the 491a host run).
IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, ASecondSurfaceOpensWhileTheFirstIsOpen) {
  auto [first, first_observation] = Surface(Page("shop.test", "/title1.html"));
  auto [second, second_observation] = Surface(Page("shop.test", "/title2.html"));
  EXPECT_FALSE(first.empty());
  EXPECT_FALSE(second.empty());
  EXPECT_NE(first, second);
  EXPECT_EQ(windows(), 1u);
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, AnotherChatSeesNothing) {
  auto [surface_id, observation] = Surface(Page("shop.test", "/title1.html"));
  const int tabs = browser()->GetTabStripModel()->count();
  EXPECT_EQ(cdp_->ErrorCode("AuxActor.observe",
                            Params({{"chat", base::Value("chat-b")},
                                    {"surfaceId", base::Value(surface_id)}})),
            "surface-unknown");
  EXPECT_EQ(cdp_->ErrorCode("AuxActor.observe",
                            Params({{"chat", base::Value(kChat)},
                                    {"surfaceId", base::Value("guessed")}})),
            "surface-unknown");
  base::DictValue destroyed = cdp_->Result(
      "AuxActor.destroySurface",
      Params({{"chat", base::Value("chat-b")}, {"surfaceId", base::Value(surface_id)}}));
  EXPECT_FALSE(*destroyed.FindBool("destroyed"));
  EXPECT_EQ(browser()->GetTabStripModel()->count(), tabs);
  EXPECT_TRUE(cdp_->Result("AuxActor.listSurfaces",
                           Params({{"chat", base::Value("chat-b")}}))
                  .FindList("surfaces")
                  ->empty());
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, TypesAndReadsBackRedactingThePassword) {
  auto [surface_id, observation] = Surface(Page("shop.test", "/aux_actor/checkout.html"));
  const auto apc = Apc(observation);
  const std::string name = RefFor(apc, "name");
  ASSERT_FALSE(name.empty());

  base::DictValue acted = Act(
      surface_id, *observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"a","type":"type","target":{"ref":")", name,
                    R"("},"text":"Ada Lovelace"}])"}));
  const base::DictValue& result = (*acted.FindList("results"))[0].GetDict();
  EXPECT_EQ(*result.FindString("status"), "ok") << acted;
  EXPECT_TRUE(*result.FindBool("dispatched"));
  EXPECT_EQ(*result.FindStringByDottedPath("readBack.value"), "Ada Lovelace");

  // The password never leaves the browser, and it's listed; the card number
  // is read as the page shows it.
  const base::DictValue* closing = acted.FindDict("observation");
  ASSERT_TRUE(closing);
  std::string bytes;
  ASSERT_TRUE(base::Base64Decode(*closing->FindString("apc"), &bytes));
  EXPECT_NE(bytes.find("4242424242424242"), std::string::npos);
  EXPECT_EQ(bytes.find("hunter2-secret"), std::string::npos);
  bool password_listed = false;
  for (const base::Value& redaction : *closing->FindList("redactions")) {
    EXPECT_NE(*redaction.GetDict().FindString("reason"), "payment");
    password_listed |= *redaction.GetDict().FindString("reason") == "password";
  }
  EXPECT_TRUE(password_listed);
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, AnOlderObservationDispatchesNothing) {
  auto [surface_id, observation] = Surface(Page("shop.test", "/aux_actor/checkout.html"));
  const std::string name = RefFor(Apc(observation), "name");
  base::DictValue acted = Act(
      surface_id, *observation.FindInt("observationId") - 1,
      base::StrCat({R"([{"id":"a","type":"type","target":{"ref":")", name,
                    R"("},"text":"x"}])"}));
  const base::DictValue& result = (*acted.FindList("results"))[0].GetDict();
  EXPECT_EQ(*result.FindString("status"), "failed");
  EXPECT_FALSE(*result.FindBool("dispatched"));
  EXPECT_EQ(*result.FindStringByDottedPath("error.code"), "stale-ref");
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, PopupsJoinTheChatAndClipboardStaysInside) {
  ui::ScopedClipboardWriter(ui::ClipboardBuffer::kCopyPaste)
      .WriteText(u"the user's clipboard");
  auto [surface_id, observation] = Surface(Page("shop.test", "/aux_actor/side_effects.html"));
  const int tabs = browser()->GetTabStripModel()->count();
  const std::string button = RefFor(Apc(observation), "go");
  ASSERT_FALSE(button.empty());

  Act(surface_id, *observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"c","type":"click","target":{"ref":")", button, R"("}}])"}));

  // Both window.open calls became agent surfaces of the chat, in the Agent
  // Tabs group of the same window: no tab or window of the user's.
  EXPECT_TRUE(base::test::RunUntil(
      [&] { return cdp_->Events("AuxActor.popupOpened").size() == 2u; }));
  for (const base::DictValue& event : cdp_->Events("AuxActor.popupOpened")) {
    EXPECT_EQ(*event.FindString("surfaceId"), surface_id);
    EXPECT_NE(*event.FindStringByDottedPath("popup.surfaceId"), surface_id);
    EXPECT_EQ(*event.FindStringByDottedPath("popup.kind"), "background-tab");
  }
  EXPECT_EQ(browser()->GetTabStripModel()->count(), tabs + 2);
  EXPECT_EQ(windows(), 1u);
  base::DictValue listed = cdp_->Result(
      "AuxActor.listSurfaces", Params({{"chat", base::Value(kChat)}}));
  EXPECT_EQ(listed.FindList("surfaces")->size(), 3u);
  base::test::TestFuture<std::u16string> text;
  ui::Clipboard::GetForCurrentThread()->ReadText(
      ui::ClipboardBuffer::kCopyPaste, std::nullopt, text.GetCallback());
  EXPECT_EQ(text.Get(), u"the user's clipboard");
  // The page's copy went to the surface's own clipboard.
  std::string copied;
  EXPECT_TRUE(base::test::RunUntil([&] {
    copied = *cdp_->Result("AuxActor.clipboard",
                           Params({{"chat", base::Value(kChat)},
                                   {"surfaceId", base::Value(surface_id)}}))
                  .FindString("text");
    return !copied.empty();
  }));
  EXPECT_TRUE(copied == "agent text" || copied == "agent wrote this") << copied;
  for (const base::DictValue& event : cdp_->Events("AuxActor.interference")) {
    EXPECT_NE(*event.FindString("kind"), "popup");
  }
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, APopupReturnsToItsOpenerAndClosesItself) {
  auto [surface_id, observation] = Surface(Page("shop.test", "/aux_actor/popup.html"));
  content::WebContents* opener =
      browser()->GetTabStripModel()->GetWebContentsAt(
          browser()->GetTabStripModel()->count() - 1);
  const std::string button = RefFor(Apc(observation), "signin");
  ASSERT_FALSE(button.empty());
  Act(surface_id, *observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"c","type":"click","target":{"ref":")", button, R"("}}])"}));

  ASSERT_TRUE(base::test::RunUntil(
      [&] { return cdp_->Events("AuxActor.popupOpened").size() == 1u; }));
  const base::DictValue opened = cdp_->Events("AuxActor.popupOpened")[0].Clone();
  const std::string popup_id = *opened.FindStringByDottedPath("popup.surfaceId");
  EXPECT_EQ(GURL(*opened.FindString("url")).path(), "/aux_actor/popup_child.html");

  // The daemon drives the popup like any surface.
  base::DictValue popup_observation;
  ASSERT_TRUE(base::test::RunUntil([&] {
    // Until its task holds it, observe answers an error: try again.
    base::DictValue observed = cdp_->Send(
        "AuxActor.observe", Params({{"chat", base::Value(kChat)},
                                    {"surfaceId", base::Value(popup_id)}}));
    const base::DictValue* found =
        observed.FindDictByDottedPath("result.observation");
    if (!found || GURL(*found->FindString("url")).path() !=
                      "/aux_actor/popup_child.html" ||
        !found->FindBool("settled").value_or(false)) {
      return false;
    }
    popup_observation = found->Clone();
    return true;
  }));
  const std::string done = RefFor(Apc(popup_observation), "done");
  ASSERT_FALSE(done.empty());
  Act(popup_id, *popup_observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"d","type":"click","target":{"ref":")", done, R"("}}])"}));

  // The opener heard back through window.opener, and the popup closed itself.
  EXPECT_TRUE(base::test::RunUntil([&] { return opener->GetTitle() == u"returned"; }));
  EXPECT_TRUE(base::test::RunUntil([&] {
    for (const base::DictValue& event : cdp_->Events("AuxActor.surfaceClosed")) {
      if (*event.FindString("surfaceId") == popup_id) {
        return *event.FindString("reason") == "page-closed";
      }
    }
    return false;
  }));
  EXPECT_EQ(windows(), 1u);
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, NoHistoryForAgentBrowsing) {
  const GURL url = Page("shop.test", "/title2.html");
  Surface(url);
  // The user's own tab, for contrast: its visit is recorded.
  const GURL mine = Page("mine.test", "/title3.html");
  ASSERT_TRUE(ui_test_utils::NavigateToURL(browser(), mine));
  ui_test_utils::HistoryEnumerator history(browser()->GetProfile());
  EXPECT_TRUE(std::ranges::contains(history.urls(), mine));
  EXPECT_FALSE(std::ranges::contains(history.urls(), url));
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, ScopeHoldsNavigation) {
  auto [surface_id, observation] = Surface(Page("shop.test", "/aux_actor/side_effects.html"));
  base::DictValue acted = Act(
      surface_id, *observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"n","type":"navigate","url":")",
                    Page("elsewhere.test", "/title1.html").spec(), R"("}])"}));
  const base::DictValue& result = (*acted.FindList("results"))[0].GetDict();
  EXPECT_EQ(*result.FindStringByDottedPath("error.code"), "blocked-origin");
  EXPECT_FALSE(*result.FindBool("dispatched"));

  // A page-initiated navigation off scope is cancelled too.
  base::DictValue fresh = acted.FindDict("observation")->Clone();
  const std::string link = RefFor(Apc(fresh), "away");
  ASSERT_FALSE(link.empty());
  Act(surface_id, *fresh.FindInt("observationId"),
      base::StrCat({R"([{"id":"l","type":"click","target":{"ref":")", link, R"("}}])"}));
  EXPECT_TRUE(base::test::RunUntil(
      [&] { return !cdp_->Events("AuxActor.navigationBlocked").empty(); }));
  EXPECT_EQ(Origin(cdp_->Events("AuxActor.navigationBlocked")[0]),
            url::Origin::Create(Page("elsewhere.test", "/")));
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, NamedCrossOriginClickStaysBackground) {
  content::WebContents* before = active();
  const GURL source = Page("shop.test", "/aux_actor/side_effects.html");
  const GURL destination = Page("elsewhere.test", "/aux_actor/side_effects.html");
  auto [surface_id, observation] =
      Surface(source, {url::Origin::Create(source).Serialize(),
                       url::Origin::Create(destination).Serialize()});
  const std::string link = RefFor(Apc(observation), "away");
  ASSERT_FALSE(link.empty());
  base::DictValue acted = Act(
      surface_id, *observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"l","type":"click","target":{"ref":")",
                    link, R"("}}])"}));
  const base::DictValue& result = (*acted.FindList("results"))[0].GetDict();
  EXPECT_EQ(*result.FindString("status"), "ok") << acted;
  EXPECT_EQ(*acted.FindStringByDottedPath("observation.url"), destination.spec());
  EXPECT_TRUE(cdp_->Events("AuxActor.navigationBlocked").empty());
  EXPECT_EQ(active(), before);
  EXPECT_EQ(windows(), 1u);
  TabStripModel* strip = browser()->GetTabStripModel();
  EXPECT_TRUE(strip->GetWebContentsAt(strip->count() - 1)->IsAudioMuted());
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, AnyNavigationStillScopesInput) {
  const GURL source = Page("shop.test", "/aux_actor/side_effects.html");
  const GURL destination = Page("elsewhere.test", "/aux_actor/side_effects.html");
  auto [surface_id, observation] = Surface(source, {}, "any");
  const std::string link = RefFor(Apc(observation), "away");
  ASSERT_FALSE(link.empty());
  base::DictValue acted = Act(
      surface_id, *observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"l","type":"click","target":{"ref":")",
                    link, R"("}}])"}));
  EXPECT_EQ(*acted.FindStringByDottedPath("observation.url"), destination.spec());
  base::DictValue fresh = acted.FindDict("observation")->Clone();
  const std::string away = RefFor(Apc(fresh), "away");
  ASSERT_FALSE(away.empty());
  base::DictValue refused = Act(
      surface_id, *fresh.FindInt("observationId"),
      base::StrCat({R"([{"id":"x","type":"click","target":{"ref":")",
                    away, R"("}}])"}));
  const base::DictValue& result = (*refused.FindList("results"))[0].GetDict();
  EXPECT_EQ(*result.FindStringByDottedPath("error.code"), "blocked-origin");
  EXPECT_FALSE(*result.FindBool("dispatched"));
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, ApprovedNavigationDoesNotWidenScope) {
  const GURL source = Page("shop.test", "/title1.html");
  const GURL destination = Page("elsewhere.test", "/title2.html");
  auto [surface_id, observation] = Surface(source);
  const int first = *observation.FindInt("observationId");
  const std::string origin = url::Origin::Create(destination).Serialize();
  const GURL next = Page("elsewhere.test", "/title3.html");
  const auto navigate = [](const GURL& url) {
    return base::StrCat(
        {R"([{"id":"n","type":"navigate","url":")", url.spec(), R"("}])"});
  };

  const auto acted = Act(surface_id, first, navigate(destination), origin);
  ASSERT_TRUE(acted.FindList("results")) << acted;
  EXPECT_EQ(*(*acted.FindList("results"))[0].GetDict().FindString("status"),
            "ok");
  EXPECT_EQ(*acted.FindStringByDottedPath("observation.url"), destination.spec());

  const auto replay = Act(surface_id, first, navigate(destination), origin);
  EXPECT_EQ(*(*replay.FindList("results"))[0].GetDict().FindStringByDottedPath(
                "error.code"),
            "stale-ref");

  const int latest = *replay.FindIntByDottedPath("observation.observationId");
  const auto blocked = Act(surface_id, latest, navigate(next));
  const auto& result = (*blocked.FindList("results"))[0].GetDict();
  EXPECT_EQ(*result.FindStringByDottedPath("error.code"), "blocked-origin");
  EXPECT_FALSE(*result.FindBool("dispatched"));
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, StopCancelsAtTheDispatchBoundary) {
  auto [surface_id, observation] = Surface(Page("shop.test", "/title1.html"));
  std::optional<base::Value> actions = base::JSONReader::Read(base::StrCat(
      {R"([{"id":"w","type":"wait","until":"time","ms":20000},
           {"id":"n","type":"navigate","url":")",
       Page("shop.test", "/title2.html").spec(), R"("}])"}),
      base::JSON_PARSE_RFC);
  const base::TimeTicks start = base::TimeTicks::Now();
  const int act = cdp_->Post(
      "AuxActor.act",
      Params({{"chat", base::Value(kChat)},
              {"surfaceId", base::Value(surface_id)},
              {"observationId", base::Value(*observation.FindInt("observationId"))},
              {"actions", std::move(*actions)}}));
  base::DictValue stopped =
      cdp_->Result("AuxActor.stop", Params({{"chat", base::Value(kChat)}}));
  EXPECT_EQ(stopped.FindList("surfaceIds")->size(), 1u);

  base::DictValue acted = cdp_->Await(act);
  const base::ListValue& results = *acted.FindListByDottedPath("result.results");
  ASSERT_EQ(results.size(), 2u);
  EXPECT_EQ(*results[0].GetDict().FindString("status"), "cancelled");
  // The navigation after it never ran.
  EXPECT_EQ(*results[1].GetDict().FindString("status"), "cancelled");
  EXPECT_FALSE(*results[1].GetDict().FindBool("dispatched"));
  EXPECT_LT(base::TimeTicks::Now() - start, base::Seconds(15));
  // Idempotent, and the surface still works afterwards.
  cdp_->Result("AuxActor.stop", Params({{"chat", base::Value(kChat)}}));
  EXPECT_TRUE(cdp_->Result("AuxActor.observe",
                           Params({{"chat", base::Value(kChat)},
                                   {"surfaceId", base::Value(surface_id)}}))
                  .contains("observation"));
}

// Selecting an agent tab only shows it: the agent keeps acting. Taking over is
// explicit (pause reason user): an act then fails with `paused` and dispatches
// nothing, and resume hands the tab back.
IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, SelectingTheAgentTabKeepsItActing) {
  auto [surface_id, observation] = Surface(Page("shop.test", "/title1.html"));
  TabStripModel* strip = browser()->GetTabStripModel();
  strip->ActivateTabAt(strip->count() - 1);
  base::RunLoop().RunUntilIdle();
  EXPECT_TRUE(cdp_->Events("AuxActor.taskStateChanged").empty());
  const base::DictValue watched = Act(
      surface_id, *observation.FindInt("observationId"),
      R"([{"id":"w","type":"wait","until":"settled","ms":1000}])");
  EXPECT_EQ(*(*watched.FindList("results"))[0].GetDict().FindString("status"),
            "ok")
      << watched;
  observation = watched.FindDict("observation")->Clone();

  cdp_->Result("AuxActor.pause", Params({{"chat", base::Value(kChat)},
                                         {"reason", base::Value("user")}}));
  const base::DictValue paused = cdp_->Events("AuxActor.taskStateChanged")[0].Clone();
  EXPECT_EQ(*paused.FindString("surfaceId"), surface_id);
  EXPECT_EQ(*paused.FindString("state"), "paused-user");
  EXPECT_EQ(*paused.FindString("reason"), "paused");
  const base::DictValue listed =
      cdp_->Result("AuxActor.listSurfaces", Params({{"chat", base::Value(kChat)}}));
  EXPECT_EQ(*(*listed.FindList("surfaces"))[0].GetDict().FindString("state"),
            "paused-user");

  const std::string navigate = base::StrCat(
      {R"([{"id":"n","type":"navigate","url":")",
       Page("shop.test", "/title2.html").spec(), R"("}])"});
  base::DictValue refused =
      Act(surface_id, *observation.FindInt("observationId"), navigate);
  const base::DictValue& result = (*refused.FindList("results"))[0].GetDict();
  EXPECT_EQ(*result.FindString("status"), "failed") << refused;
  EXPECT_EQ(*result.FindStringByDottedPath("error.code"), "paused");
  EXPECT_FALSE(*result.FindBool("dispatched"));
  EXPECT_EQ(active()->GetLastCommittedURL(), Page("shop.test", "/title1.html"));

  base::DictValue resumed =
      cdp_->Result("AuxActor.resume", Params({{"chat", base::Value(kChat)}}));
  EXPECT_EQ(resumed.FindList("surfaceIds")->size(), 1u);
  const std::vector<base::DictValue> changes = cdp_->Events("AuxActor.taskStateChanged");
  ASSERT_EQ(changes.size(), 2u);
  EXPECT_EQ(*changes[1].FindString("state"), "idle");
  EXPECT_EQ(*changes[1].FindString("reason"), "resumed");
  base::DictValue acted = Act(
      surface_id, *refused.FindIntByDottedPath("observation.observationId"), navigate);
  EXPECT_EQ(*(*acted.FindList("results"))[0].GetDict().FindString("status"), "ok")
      << acted;
}

// pause holds a batch at the dispatch boundary: a wait in flight ends, and the
// rest come back cancelled with `paused`, undispatched.
IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, PauseHoldsTheRestOfABatch) {
  auto [surface_id, observation] = Surface(Page("shop.test", "/title1.html"));
  EXPECT_EQ(cdp_->ErrorCode("AuxActor.pause",
                            Params({{"chat", base::Value(kChat)},
                                    {"reason", base::Value("later")}})),
            "invalid-params: reason");
  std::optional<base::Value> actions = base::JSONReader::Read(base::StrCat(
      {R"([{"id":"w","type":"wait","until":"time","ms":20000},
           {"id":"n","type":"navigate","url":")",
       Page("shop.test", "/title2.html").spec(), R"("}])"}),
      base::JSON_PARSE_RFC);
  const base::TimeTicks start = base::TimeTicks::Now();
  const int act = cdp_->Post(
      "AuxActor.act",
      Params({{"chat", base::Value(kChat)},
              {"surfaceId", base::Value(surface_id)},
              {"observationId", base::Value(*observation.FindInt("observationId"))},
              {"actions", std::move(*actions)}}));
  base::DictValue paused = cdp_->Result(
      "AuxActor.pause",
      Params({{"chat", base::Value(kChat)}, {"reason", base::Value("approval")}}));
  EXPECT_EQ(paused.FindList("surfaceIds")->size(), 1u);
  base::DictValue acted = cdp_->Await(act);
  const base::ListValue& results = *acted.FindListByDottedPath("result.results");
  ASSERT_EQ(results.size(), 2u);
  for (const base::Value& entry : results) {
    EXPECT_EQ(*entry.GetDict().FindString("status"), "cancelled") << acted;
    EXPECT_EQ(*entry.GetDict().FindStringByDottedPath("error.code"), "paused");
  }
  EXPECT_FALSE(*results[1].GetDict().FindBool("dispatched"));
  EXPECT_LT(base::TimeTicks::Now() - start, base::Seconds(15));
  EXPECT_EQ(*cdp_->Events("AuxActor.taskStateChanged")[0].FindString("state"),
            "paused-approval");
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, ReleasesSurfacesWhenTheSessionCloses) {
  auto [surface_id, observation] = Surface(Page("shop.test", "/title1.html"));
  const int tabs = browser()->GetTabStripModel()->count();
  content::WebContents* agent = browser()->GetTabStripModel()->GetWebContentsAt(tabs - 1);
  cdp_->Close();
  // The tab stays, now an ordinary tab, and no new session can reach it.
  EXPECT_EQ(browser()->GetTabStripModel()->count(), tabs);
  EXPECT_FALSE(IsAgentSurface(agent));
  // Still runtime-owned, so the released tab doesn't hold the Space's projection unready.
  EXPECT_TRUE(aux::PageIdentity::FromWebContents(agent)->runtime_owned());
  CdpClient next(/*authenticated=*/true);
  EXPECT_EQ(next.ErrorCode("AuxActor.observe",
                           Params({{"chat", base::Value(kChat)},
                                   {"surfaceId", base::Value(surface_id)}})),
            "surface-unknown");
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, PendingAndUnknownValuesAreTyped) {
  auto [surface_id, observation] = Surface(Page("shop.test", "/title1.html"));
  EXPECT_EQ(cdp_->ErrorCode("AuxActor.createSurface",
                            Params({{"chat", base::Value(kChat)},
                                    {"kind", base::Value("window")}})),
            "invalid-params: kind");
  EXPECT_EQ(cdp_->ErrorCode("AuxActor.describe",
                            Params({{"chat", base::Value(kChat)},
                                    {"surfaceId", base::Value(surface_id)},
                                    {"observationId", base::Value(1)},
                                    {"targets", base::Value(base::ListValue())}})),
            "unsupported: describe");
}

// A headless page takes the pointer (no window, no cursor of the user's to
// capture); an agent tab, which the user's window shows, still can't.
IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, OnlyHeadlessPagesTakeThePointer) {
  const std::string headless = Headless(Page("shop.test", "/aux_actor/pointer_lock.html"));
  base::DictValue observation = ObserveTitled(headless, "unlocked");
  const std::string pad = RefFor(Apc(observation), "pad");
  ASSERT_FALSE(pad.empty());
  base::DictValue acted = Act(
      headless, *observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"c","type":"click","target":{"ref":")", pad, R"("}}])"}));
  EXPECT_EQ(*(*acted.FindList("results"))[0].GetDict().FindString("status"), "ok")
      << acted;
  ObserveTitled(headless, "locked");

  auto [tab, tab_observation] =
      Surface(Page("shop.test", "/aux_actor/pointer_lock.html"));
  const std::string tab_pad = RefFor(Apc(tab_observation), "pad");
  Act(tab, *tab_observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"c","type":"click","target":{"ref":")", tab_pad, R"("}}])"}));
  ObserveTitled(tab, "refused");
}

// Every pure red pixel of the picture: the long form's password fields.
int RedPixels(const SkBitmap& bitmap) {
  int red = 0;
  for (int y = 0; y < bitmap.height(); ++y) {
    for (int x = 0; x < bitmap.width(); ++x) {
      red += bitmap.getColor(x, y) == SK_ColorRED;
    }
  }
  return red;
}

// A full-page picture is the document from its origin. Each password is
// painted over where the document shows it, above, below or over the
// viewport, scrolled or not; the rest is the page's own pixels.
IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, FullPagePicturesPaintOverEveryPassword) {
  ui_test_utils::SetAndWaitForBounds(*browser(), gfx::Rect(0, 0, 1024, 780));
  auto [surface, observation] = Surface(Page("shop.test", "/aux_actor/long_form.html"));
  auto* strip = browser()->GetTabStripModel();
  auto* page = strip->GetWebContentsAt(strip->count() - 1);
  const float scale = page->GetRenderWidgetHostView()->GetDeviceScaleFactor();
  const int width = page->GetRenderWidgetHostView()->GetViewBounds().width();

  for (int scrolled : {0, 1500}) {
    ASSERT_TRUE(content::ExecJs(
        page, base::StrCat({"window.scrollTo(0, ", base::NumberToString(scrolled), ")"})));
    base::DictValue now =
        cdp_->Result("AuxActor.observe", Params({{"chat", base::Value(kChat)},
                                                 {"surfaceId", base::Value(surface)}}))
            .FindDict("observation")
            ->Clone();
    SkBitmap whole =
        Capture(surface, now, Params({{"fullPage", base::Value(true)}}));
    ASSERT_EQ(whole.width(), base::ClampRound(width * scale)) << scrolled;
    ASSERT_EQ(whole.height(), base::ClampRound(4000 * scale)) << scrolled;
    EXPECT_EQ(RedPixels(whole), 0) << scrolled;
    // The marker is where the document has it, whatever the scroll.
    EXPECT_EQ(whole.getColor(base::ClampRound(600 * scale),
                             base::ClampRound(2050 * scale)),
              SK_ColorBLUE)
        << scrolled;
    // A region is the document's too.
    SkBitmap marker = Capture(
        surface, now,
        Params({{"fullPage", base::Value(true)}, {"x", base::Value(500)},
                {"y", base::Value(2000)}, {"width", base::Value(200)},
                {"height", base::Value(100)}}));
    ASSERT_EQ(marker.width(), base::ClampRound(200 * scale));
    EXPECT_EQ(marker.getColor(marker.width() / 2, marker.height() / 2),
              SK_ColorBLUE);
  }
}

// A click reads back the ARIA states it changed, on elements that aren't
// form controls' checkboxes: a toggle button, a disclosure, a tab and a
// tri-state checkbox.
IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, ClicksReadBackAriaStates) {
  auto [surface, observation] = Surface(Page("shop.test", "/aux_actor/toggles.html"));
  const auto apc = Apc(observation);
  std::string actions = "[";
  for (const char* name : {"mute", "more", "tab", "all"}) {
    const std::string ref = RefFor(apc, name);
    ASSERT_FALSE(ref.empty()) << name;
    base::StrAppend(&actions, {actions.size() > 1 ? "," : "", R"({"id":")", name,
                               R"(","type":"click","target":{"ref":")", ref,
                               R"("}})"});
  }
  actions += "]";
  base::DictValue acted =
      Act(surface, *observation.FindInt("observationId"), actions);
  const base::ListValue& results = *acted.FindList("results");
  ASSERT_EQ(results.size(), 4u) << acted;
  for (const base::Value& result : results) {
    EXPECT_EQ(*result.GetDict().FindString("status"), "ok") << acted;
  }
  EXPECT_EQ(results[0].GetDict().FindBoolByDottedPath("readBack.pressed"), true);
  EXPECT_EQ(results[1].GetDict().FindBoolByDottedPath("readBack.expanded"), true);
  EXPECT_EQ(results[2].GetDict().FindBoolByDottedPath("readBack.selected"), true);
  EXPECT_EQ(results[3].GetDict().FindBoolByDottedPath("readBack.mixed"), true);
  EXPECT_FALSE(results[3].GetDict().FindBoolByDottedPath("readBack.checked"));
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, RebindsTargetsBetweenActions) {
  auto [surface, observation] =
      Surface(Page("shop.test", "/aux_actor/action_identity.html"));
  const auto apc = Apc(observation);
  const std::string replace = RefFor(apc, "replace");
  const std::string old_ref = RefFor(apc, "before");
  ASSERT_FALSE(replace.empty());
  ASSERT_FALSE(old_ref.empty());

  const auto acted = Act(
      surface, *observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"replace","type":"click","target":{"ref":")",
                    replace,
                    R"("}},{"id":"second","type":"click","target":{"ref":")",
                    old_ref, R"(","role":"button","name":"Next"}}])"}));
  const auto* results = acted.FindList("results");
  ASSERT_TRUE(results);
  ASSERT_EQ(results->size(), 2u);
  EXPECT_EQ(*(*results)[1].GetDict().FindString("status"), "ok") << acted;
  const std::string* rebound = (*results)[1].GetDict().FindString("ref");
  ASSERT_TRUE(rebound) << acted;
  EXPECT_NE(*rebound, old_ref);

  auto* strip = browser()->GetTabStripModel();
  CdpClient page(
      /*authenticated=*/true,
      content::DevToolsAgentHost::GetOrCreateFor(
          strip->GetWebContentsAt(strip->count() - 1)));
  const auto evaluated = page.Result(
      "Runtime.evaluate", Params({{"expression", base::Value("window.pressed")}}));
  ASSERT_TRUE(evaluated.FindStringByDottedPath("result.value")) << evaluated;
  EXPECT_EQ(*evaluated.FindStringByDottedPath("result.value"), "after");
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, UploadsInBackgroundAndStopsOnFailure) {
  base::ScopedTempDir files;
  ASSERT_TRUE(files.CreateUniqueTempDir());
  const base::FilePath first_file = files.GetPath().AppendASCII("first.txt");
  const base::FilePath second_file = files.GetPath().AppendASCII("second.txt");
  ASSERT_TRUE(base::WriteFile(first_file, "first receipt"));
  ASSERT_TRUE(base::WriteFile(second_file, "second receipt"));

  auto* strip = browser()->GetTabStripModel();
  auto* foreground = strip->GetActiveWebContents();
  auto [surface, observation] =
      Surface(Page("shop.test", "/aux_actor/upload.html"));
  auto* background = strip->GetWebContentsAt(strip->count() - 1);
  ASSERT_NE(foreground, background);
  const auto apc = Apc(observation);
  const std::string first_ref = RefFor(apc, "first");
  const std::string second_ref = RefFor(apc, "second");
  const std::string inert_ref = RefFor(apc, "inert");
  const std::string submit_ref = RefFor(apc, "submit");
  ASSERT_FALSE(first_ref.empty());
  ASSERT_FALSE(second_ref.empty());
  ASSERT_FALSE(inert_ref.empty());
  ASSERT_FALSE(submit_ref.empty());

  base::ListValue actions;
  const auto upload = [&actions](const std::string& id, const std::string& ref,
                                 const base::FilePath& path) {
    actions.Append(base::DictValue()
                       .Set("id", id)
                       .Set("type", "upload")
                       .Set("target", base::DictValue().Set("ref", ref))
                       .Set("files", base::ListValue().Append(path.AsUTF8Unsafe())));
  };
  upload("first", first_ref, first_file);
  upload("second", second_ref, second_file);
  upload("no-chooser", inert_ref, first_file);
  actions.Append(base::DictValue()
                     .Set("id", "submit")
                     .Set("type", "click")
                     .Set("target", base::DictValue().Set("ref", submit_ref)));
  base::DictValue acted = cdp_->Result(
      "AuxActor.act",
      base::DictValue()
          .Set("chat", kChat)
          .Set("surfaceId", surface)
          .Set("observationId", *observation.FindInt("observationId"))
          .Set("actions", std::move(actions))
          .Set("stopOnFailure", true));
  const auto* results = acted.FindList("results");
  ASSERT_TRUE(results);
  ASSERT_EQ(results->size(), 4u) << acted;
  for (size_t i = 0; i < 2; ++i) {
    const auto& result = (*results)[i].GetDict();
    EXPECT_EQ(*result.FindString("status"), "ok") << acted;
    const auto* names = result.FindListByDottedPath("readBack.files");
    ASSERT_TRUE(names) << acted;
    ASSERT_EQ(names->size(), 1u);
    EXPECT_EQ((*names)[0].GetString(), i == 0 ? "first.txt" : "second.txt");
  }
  EXPECT_EQ(*(*results)[2].GetDict().FindStringByDottedPath("error.code"),
            "no-effect");
  EXPECT_EQ(*(*results)[3].GetDict().FindString("status"), "skipped");
  EXPECT_EQ(content::EvalJs(background, R"(
      (async () => {
        const first = await document.querySelector('#first').files[0].text();
        const second = await document.querySelector('#second').files[0].text();
        return first + ':' + second + ':' + document.title;
      })()
    )"), "first receipt:second receipt:Receipts");
  EXPECT_EQ(strip->GetActiveWebContents(), foreground);
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, UploadsBindToTheResolvedDocument) {
  Surface(Page("shop.test", "/aux_actor/upload.html"));
  auto* strip = browser()->GetTabStripModel();
  auto* contents = strip->GetWebContentsAt(strip->count() - 1);
  ASSERT_TRUE(content::ExecJs(
      contents, content::JsReplace(R"(
        Promise.all([$1, $2].map((source, index) => new Promise(resolve => {
          const frame = document.createElement('iframe');
          frame.id = index === 0 ? 'upload-child' : 'same-process-child';
          frame.onload = () => resolve();
          frame.src = source;
          document.body.append(frame);
        })))
      )", Page("other.test", "/aux_actor/upload.html").spec(),
                          Page("shop.test", "/aux_actor/upload.html").spec())));
  auto* main_frame = contents->GetPrimaryMainFrame();
  auto* child_frame = content::ChildFrameAt(main_frame, 0);
  ASSERT_TRUE(child_frame);
  auto* same_process_child = content::ChildFrameAt(main_frame, 1);
  ASSERT_TRUE(same_process_child);
  ASSERT_EQ(same_process_child->GetProcess(), main_frame->GetProcess());
  auto* agent = AgentSurface::From(contents);
  ASSERT_TRUE(agent);
  base::ScopedTempDir directory;
  ASSERT_TRUE(directory.CreateUniqueTempDir());
  const std::vector<base::FilePath> files{
      directory.GetPath().AppendASCII("fixture.txt")};
  auto params = blink::mojom::FileChooserParams::New();

  agent->ArmFiles(*main_frame, files);
  auto wrong = base::MakeRefCounted<RecordingFileChooser>();
  agent->RunFileChooser(*child_frame, wrong, *params);
  EXPECT_TRUE(wrong->cancelled);
  EXPECT_TRUE(wrong->selected.empty());
  EXPECT_FALSE(agent->HasChosenFiles());

  auto correct = base::MakeRefCounted<RecordingFileChooser>();
  agent->RunFileChooser(*main_frame, correct, *params);
  EXPECT_FALSE(correct->cancelled);
  EXPECT_EQ(correct->selected, files);
  ASSERT_TRUE(agent->TakeChosenFiles());

  auto abandoned = base::MakeRefCounted<RecordingFileChooser>();
  bool request_is_live = true;
  agent->RunFileChooser(
      *main_frame, abandoned, *params,
      base::BindRepeating([](const bool* live) { return *live; },
                          &request_is_live));
  EXPECT_FALSE(abandoned->cancelled);

  auto blocked = base::MakeRefCounted<RecordingFileChooser>();
  agent->RunFileChooser(*same_process_child, blocked, *params);
  EXPECT_TRUE(blocked->cancelled);
  EXPECT_TRUE(blocked->selected.empty());
  EXPECT_FALSE(abandoned->cancelled);

  request_is_live = false;
  auto held = base::MakeRefCounted<RecordingFileChooser>();
  agent->RunFileChooser(*same_process_child, held, *params);
  EXPECT_TRUE(abandoned->cancelled);
  EXPECT_TRUE(abandoned->selected.empty());
  ASSERT_TRUE(agent->AnswerFileChooser(std::string(), &files));
  EXPECT_EQ(held->selected, files);

  auto stale = base::MakeRefCounted<RecordingFileChooser>();
  agent->RunFileChooser(*child_frame, stale, *params);
  ASSERT_TRUE(content::NavigateIframeToURL(
      contents, "upload-child", Page("next.test", "/aux_actor/upload.html")));
  EXPECT_FALSE(agent->AnswerFileChooser(std::string(), &files));
  EXPECT_TRUE(stale->cancelled);
  EXPECT_TRUE(stale->selected.empty());
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, ClickCountsAndPrivateObservations) {
  auto [surface, observation] =
      Surface(Page("shop.test", "/aux_actor/action_identity.html"));
  const std::string ref = RefFor(Apc(observation), "click");
  ASSERT_FALSE(ref.empty());

  const std::string target = base::StrCat(
      {R"("target":{"ref":")", ref,
       R"(","role":"button","name":"Click target"})"});
  const auto clicks = Act(
      surface, *observation.FindInt("observationId"),
      base::StrCat({R"([{"id":"middle","type":"click",)", target,
                    R"(,"button":"middle"},{"id":"triple","type":"click",)",
                    target, R"(,"count":3}])"}));
  const auto* results = clicks.FindList("results");
  ASSERT_TRUE(results);
  ASSERT_EQ(results->size(), 2u);
  for (const auto& result : *results) {
    EXPECT_EQ(*result.GetDict().FindString("status"), "ok") << clicks;
  }

  auto* strip = browser()->GetTabStripModel();
  auto* contents = strip->GetWebContentsAt(strip->count() - 1);
  EXPECT_EQ(content::EvalJs(contents, "window.mouseEvents.join(',')"),
            "1:1,0:1,0:2,0:3");
  const auto& after_clicks = *clicks.FindDict("observation");
  const auto hover = Act(
      surface, *after_clicks.FindInt("observationId"),
      base::StrCat({R"([{"id":"hover","type":"hover","target":{"ref":")",
                    ref, R"(","role":"button","name":"Click target"}}])"}),
      std::nullopt, /*since=*/true);
  EXPECT_EQ(hover.FindBoolByDottedPath("observation.unchanged"), true) << hover;
  EXPECT_EQ(hover.FindIntByDottedPath("observation.observationId"),
            after_clicks.FindInt("observationId"));
}

IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest, BrowserActuatorStaysOff) {
  Profile* profile = browser()->GetProfile();
  EXPECT_TRUE(::actor::ActorKeyedService::Get(profile));
  EXPECT_FALSE(browser_actuator::BrowserActuatorServiceFactory::GetForProfile(profile));
  EXPECT_FALSE(
      browser_actuator::transport::TransportServiceFactory::GetForProfile(profile));
}

// Active Aux agent tabs and headless surfaces keep Visibility::VISIBLE (via
// ActorTask's capturer lock) so SPAs hydrate, run rAF, populate titles, paint
// Live View frames, and answer screenshots cleanly; stopping releases capture.
IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest,
                       ActiveAgentSurfacesStayVisibleForHydrationAndCapture) {
  auto [surface, observation] = Surface(Page("shop.test", "/title1.html"));
  TabStripModel* strip = browser()->GetTabStripModel();
  content::WebContents* bg = strip->GetWebContentsAt(strip->count() - 1);
  ASSERT_NE(bg, active());
  EXPECT_EQ(bg->GetVisibility(), content::Visibility::VISIBLE);
  EXPECT_TRUE(bg->IsBeingCaptured());
  EXPECT_EQ(bg->GetPrimaryMainFrame()->GetVisibilityState(),
            blink::mojom::PageVisibilityState::kVisible);

  const base::DictValue acted = Act(
      surface, *observation.FindInt("observationId"),
      R"([{"id":"w","type":"wait","until":"settled","ms":1000}])");
  ASSERT_TRUE(acted.FindDict("observation")) << acted;
  EXPECT_EQ(bg->GetVisibility(), content::Visibility::VISIBLE);
  EXPECT_TRUE(bg->IsBeingCaptured());

  SkBitmap captured =
      Capture(surface, *acted.FindDict("observation"), base::DictValue());
  EXPECT_FALSE(captured.empty());

  const std::string headless_id = Headless(Page("shop.test", "/title1.html"));
  const auto listed = cdp_->Result(
      "AuxActor.listSurfaces", Params({{"chat", base::Value(kChat)}}));
  std::string headless_target_id;
  for (const base::Value& entry : *listed.FindList("surfaces")) {
    if (*entry.GetDict().FindString("surfaceId") == headless_id) {
      headless_target_id = *entry.GetDict().FindString("targetId");
    }
  }
  ASSERT_FALSE(headless_target_id.empty());
  auto headless_host = content::DevToolsAgentHost::GetForId(headless_target_id);
  ASSERT_TRUE(headless_host);
  content::WebContents* headless_contents = headless_host->GetWebContents();
  ASSERT_TRUE(headless_contents);
  EXPECT_EQ(headless_contents->GetVisibility(), content::Visibility::VISIBLE);
  EXPECT_TRUE(headless_contents->IsBeingCaptured());
  EXPECT_EQ(headless_contents->GetPrimaryMainFrame()->GetVisibilityState(),
            blink::mojom::PageVisibilityState::kVisible);
}

// Scoped row identity verifies the enclosing row at dispatch time, rebinds
// only within that exact row, and never clicks an identical control in another.
IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest,
                       ScopedRowIdentityVerifiesAndRebindsWithinRow) {
  auto [surface, observation] = Surface(Page("shop.test", "/title1.html"));
  TabStripModel* strip = browser()->GetTabStripModel();
  content::WebContents* page = strip->GetWebContentsAt(strip->count() - 1);
  ASSERT_TRUE(content::ExecJs(page, R"JS(
    window.clicked = [];
    document.body.innerHTML = `
      <table>
        <tr id="r1"><td>Order #1</td><td><button name="b1" onclick="window.clicked.push('r1')">Delete</button></td></tr>
        <tr id="r2"><td>Order #2</td><td><button name="b2" onclick="window.clicked.push('r2')">Delete</button></td></tr>
      </table>`;
  )JS"));
  base::DictValue fresh =
      cdp_->Result("AuxActor.observe",
                   Params({{"chat", base::Value(kChat)},
                           {"surfaceId", base::Value(surface)}}))
          .FindDict("observation")
          ->Clone();
  const std::string row2_ref = RefFor(Apc(fresh), "b2");
  ASSERT_FALSE(row2_ref.empty());

  // Replace row 2's button with a fresh DOM node; scoped rebind finds it inside
  // Order #2 only.
  ASSERT_TRUE(content::ExecJs(page, R"JS(
    const td = document.querySelector('#r2 td:last-child');
    td.innerHTML = '<button name="b2new" onclick="window.clicked.push(\'r2new\')">Delete</button>';
  )JS"));
  const base::DictValue rebound = Act(
      surface, *fresh.FindInt("observationId"),
      base::StrCat({R"([{"id":"d","type":"click","target":{"ref":")", row2_ref,
                    R"(","role":"button","name":"Delete","scopeRole":"row","scopeText":"Order #2"}}])"}));
  const base::DictValue& rebound_result =
      (*rebound.FindList("results"))[0].GetDict();
  EXPECT_EQ(*rebound_result.FindString("status"), "ok") << rebound;
  EXPECT_EQ(content::EvalJs(page, "window.clicked.join(',')"), "r2new");

  // Remove row 2's button: must fail with target-moved and NEVER click row 1.
  const base::DictValue* after_rebound = rebound.FindDict("observation");
  ASSERT_TRUE(after_rebound);
  const std::string row2_new_ref = RefFor(Apc(*after_rebound), "b2new");
  ASSERT_FALSE(row2_new_ref.empty());
  ASSERT_TRUE(content::ExecJs(page, R"(
    document.querySelector('#r2').remove();
  )"));
  const base::DictValue missed = Act(
      surface, *after_rebound->FindInt("observationId"),
      base::StrCat({R"([{"id":"d2","type":"click","target":{"ref":")",
                    row2_new_ref,
                    R"(","role":"button","name":"Delete","scopeRole":"row","scopeText":"Order #2"}}])"}));
  const base::DictValue& missed_result =
      (*missed.FindList("results"))[0].GetDict();
  EXPECT_EQ(*missed_result.FindStringByDottedPath("error.code"), "target-moved")
      << missed;
  EXPECT_FALSE(*missed_result.FindBool("dispatched"));
  EXPECT_EQ(content::EvalJs(page, "window.clicked.join(',')"), "r2new");
}

// AuxActor.observeTarget reads an ordinary user tab with apc_redaction active
// without attaching a debugger session to that tab (preserving BFCache).
IN_PROC_BROWSER_TEST_F(AuxActorBrowserTest,
                       ObserveTargetReadsOrdinaryTabRedactedWithoutDebugger) {
  ASSERT_TRUE(
      ui_test_utils::NavigateToURL(browser(), Page("shop.test", "/title1.html")));
  content::WebContents* user_tab = active();
  ASSERT_TRUE(content::ExecJs(user_tab, R"(
    document.body.innerHTML =
        '<main><p>Visible hello</p><input type="password" name="pw" value="hunter2"></main>';
  )"));
  auto host = content::DevToolsAgentHost::GetOrCreateFor(user_tab);
  ASSERT_FALSE(host->IsAttached());

  const base::DictValue reply = cdp_->Result(
      "AuxActor.observeTarget",
      Params({{"targetId", base::Value(host->GetId())}}));
  const base::DictValue* observed = reply.FindDict("observation");
  ASSERT_TRUE(observed) << reply;
  EXPECT_FALSE(host->IsAttached());

  const auto apc = Apc(*observed);
  EXPECT_EQ(apc.SerializeAsString().find("hunter2"), std::string::npos);
  const base::ListValue* redactions = observed->FindList("redactions");
  ASSERT_TRUE(redactions);
  ASSERT_EQ(redactions->size(), 1u);
  EXPECT_EQ(*(*redactions)[0].GetDict().FindString("reason"), "password");
}

}  // namespace
}  // namespace aux::actor
