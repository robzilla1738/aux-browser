// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_element_popout_feed.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <tuple>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/memory/read_only_shared_memory_region.h"
#include "base/no_destructor.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/page.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "media/base/limits.h"
#include "media/base/video_frame.h"
#include "media/base/video_types.h"
#include "media/capture/mojom/video_capture_buffer.mojom.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "third_party/skia/include/core/SkColorSpace.h"
#include "third_party/skia/include/core/SkImageInfo.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/gfx/geometry/size_conversions.h"

namespace aux {
namespace {

// As smooth as the eye needs for a part of a page; the page paints no faster
// for it.
constexpr base::TimeDelta kFramePeriod = base::Seconds(1) / 30;
// How long a part may take to show (on the page as it loads again, say)
// before the pop-out says it is gone; it still comes back after.
constexpr base::TimeDelta kFindingTime = base::Seconds(3);
constexpr char kWorld[] = "Aux Pop Out";

// The follower, in Aux's own world in the page. `send` is the report
// binding. A part is followed by its element, the one chosen in Capture's
// picker (or the one in its place in the document, after a re-render or a
// reload), or by an area of the document. Whenever the page could have moved
// it (a change to the document, a resize, a scroll, the visual viewport, a
// transition or animation around it, fonts or images arriving) it is measured
// on the next frame and, if it moved, reported: in the document's CSS pixels
// for a part that scrolls with the page, in the viewport's for a fixed or
// sticky one. A part not on the page is reported without a box.
constexpr char kFollowerScript[] = R"JS((send) => {
  if (globalThis.__auxPopOut) return;
  const followed = new Map();
  const busy = new Set();
  let pending = 0;
  const viewport = () => {
    const v = window.visualViewport;
    return v ? [v.offsetLeft, v.offsetTop, v.scale] : [0, 0, 1];
  };
  const up = (e) => e.parentElement ||
      (e.getRootNode() instanceof ShadowRoot ? e.getRootNode().host : null);
  const pinned = (e) => {
    for (let n = e; n; n = up(n)) {
      const position = getComputedStyle(n).position;
      if (position === 'fixed' || position === 'sticky') return true;
    }
    return false;
  };
  const placeOf = (e) => {
    if (e.getRootNode() !== document) return null;
    const steps = [];
    for (let n = e; n && n !== document.documentElement; n = n.parentElement) {
      if (n.id) {
        const id = '#' + CSS.escape(n.id);
        if (document.querySelectorAll(id).length === 1) {
          steps.unshift(id);
          return steps.join(' > ');
        }
      }
      let nth = 1;
      for (let s = n.previousElementSibling; s; s = s.previousElementSibling) {
        if (s.localName === n.localName) nth++;
      }
      steps.unshift(CSS.escape(n.localName) + ':nth-of-type(' + nth + ')');
    }
    return steps.length ? ':root > ' + steps.join(' > ') : null;
  };
  // A part's place is looked for again only at the address it was found at:
  // what sits there on another route is another part. A fragment is the same
  // page.
  const address = () => location.href.split('#')[0];
  const sizes = new ResizeObserver(() => schedule());
  const take = (f, e) => {
    const old = f.el;
    f.el = e;
    if (e) sizes.observe(e);
    if (old && old !== e &&
        ![...followed.values()].some((g) => g.el === old)) {
      sizes.unobserve(old);
    }
  };
  const again = (f) => {
    if (!f.place || address() !== f.href) return null;
    try {
      return document.querySelector(f.place);
    } catch {
      return null;
    }
  };
  const measure = (f) => {
    if (f.document) return {d: f.document};
    if (!f.el || !f.el.isConnected) take(f, again(f));
    const e = f.el;
    if (!e || (e.checkVisibility && !e.checkVisibility({
          visibilityProperty: true}))) {
      return null;
    }
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    if (!pinned(e)) return {d: [r.left + scrollX, r.top + scrollY, r.width, r.height]};
    return {c: [r.left, r.top, r.width, r.height], v: viewport()};
  };
  const run = () => {
    pending = 0;
    // A part taken out mid-move never says it ended.
    for (const t of busy) {
      if (!t.isConnected) busy.delete(t);
    }
    const out = [];
    for (const [id, f] of followed) {
      const m = measure(f);
      const report = m ? {id, ...m, dpr: devicePixelRatio} : {id};
      const key = JSON.stringify(report);
      if (key === f.last) continue;
      f.last = key;
      out.push(report);
    }
    if (out.length) send(JSON.stringify(out));
    if (busy.size) schedule();
  };
  const schedule = () => {
    if (!pending) pending = requestAnimationFrame(run);
  };
  const around = (t) => [...followed.values()].some(
      (f) => f.el && t instanceof Node && (f.el.contains(t) || t.contains(f.el)));
  new MutationObserver(schedule).observe(document, {
    subtree: true, childList: true, attributes: true, characterData: true});
  sizes.observe(document.documentElement);
  addEventListener('scroll', schedule, {capture: true, passive: true});
  addEventListener('resize', schedule);
  addEventListener('load', schedule, true);
  window.visualViewport?.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('scroll', schedule);
  document.fonts?.addEventListener('loadingdone', schedule);
  for (const type of ['transitionrun', 'animationstart']) {
    addEventListener(type, (e) => {
      if (!around(e.target)) return;
      busy.add(e.target);
      schedule();
    }, true);
  }
  for (const type of ['transitionend', 'transitioncancel', 'animationend',
                      'animationcancel']) {
    addEventListener(type, (e) => {
      if (busy.delete(e.target)) schedule();
    }, true);
  }
  const follow = (id, f) => {
    const was = followed.get(id);
    followed.set(id, f);
    if (was) take(was, null);
    schedule();
  };
  globalThis.__auxPopOut = {
    // `e`: the element chosen, handed over by DevTools (PopOutTarget::node).
    element(id, e) {
      if (!(e instanceof Element)) return null;
      const f = {place: placeOf(e), href: address()};
      follow(id, f);
      take(f, e);
      return {place: f.place};
    },
    area(id, box, dsf) {
      const [vx, vy, vs] = viewport();
      const k = devicePixelRatio / dsf * vs;
      const d = [vx + box.x / k + scrollX, vy + box.y / k + scrollY,
                 box.width / k, box.height / k];
      follow(id, {document: d});
      return {document: d};
    },
    place(id, place) {
      follow(id, {place, href: address()});
    },
    document(id, d) {
      follow(id, {document: d});
    },
    drop(id) {
      const f = followed.get(id);
      followed.delete(id);
      if (f) take(f, null);
    },
  };
})JS";

std::map<const content::WebContents*, std::unique_ptr<PopOutFeed>>& Feeds() {
  static base::NoDestructor<
      std::map<const content::WebContents*, std::unique_ptr<PopOutFeed>>>
      feeds;
  return *feeds;
}

std::string NewBindingName() {
  static int count = 0;
  return base::StrCat({"__auxPopOutReport", base::NumberToString(++count)});
}

GURL Address(const GURL& url) {
  return url.GetWithoutRef();
}

std::optional<gfx::RectF> RectFrom(const base::ListValue* list) {
  if (!list || list->size() != 4) return std::nullopt;
  std::array<double, 4> values;
  for (size_t i = 0; i < values.size(); ++i) {
    const std::optional<double> value = (*list)[i].GetIfDouble();
    if (!value || !std::isfinite(*value)) return std::nullopt;
    values[i] = *value;
  }
  if (values[2] <= 0 || values[3] <= 0) return std::nullopt;
  return gfx::RectF(values[0], values[1], values[2], values[3]);
}

base::ListValue ListFrom(const gfx::RectF& rect) {
  return base::ListValue()
      .Append(rect.x())
      .Append(rect.y())
      .Append(rect.width())
      .Append(rect.height());
}

base::DictValue BoxFrom(const gfx::RectF& rect) {
  return base::DictValue()
      .Set("x", rect.x())
      .Set("y", rect.y())
      .Set("width", rect.width())
      .Set("height", rect.height());
}

std::string Json(const base::ValueView value) {
  std::optional<std::string> json = base::WriteJson(value);
  CHECK(json);
  return std::move(*json);
}

// A report's part, or nothing when it isn't on the page.
std::optional<PopOutGeometry> GeometryFrom(const base::DictValue& report) {
  const std::optional<double> dpr = report.FindDouble("dpr");
  if (!dpr || *dpr <= 0) return std::nullopt;
  PopOutGeometry geometry;
  geometry.dpr = *dpr;
  if (const auto document = RectFrom(report.FindList("d"))) {
    geometry.document = *document;
    return geometry;
  }
  const auto client = RectFrom(report.FindList("c"));
  const base::ListValue* viewport = report.FindList("v");
  if (!client || !viewport || viewport->size() != 3) return std::nullopt;
  const auto x = (*viewport)[0].GetIfDouble();
  const auto y = (*viewport)[1].GetIfDouble();
  const auto scale = (*viewport)[2].GetIfDouble();
  if (!x || !y || !scale || *scale <= 0) return std::nullopt;
  geometry.client = *client;
  geometry.viewport_offset = gfx::PointF(*x, *y);
  geometry.viewport_scale = *scale;
  geometry.fixed = true;
  return geometry;
}

}  // namespace

gfx::RectF PopOutGeometry::InView(const std::optional<gfx::PointF>& root_scroll,
                                  double page_scale,
                                  double dsf) const {
  const double zoom = dpr / dsf;
  gfx::RectF rect;
  if (fixed) {
    rect = client;
    rect.Offset(-viewport_offset.x(), -viewport_offset.y());
    rect.Scale(zoom * viewport_scale);
    return rect;
  }
  rect = document;
  rect.Scale(zoom);
  if (root_scroll) {
    rect.Offset(-root_scroll->x() / dsf, -root_scroll->y() / dsf);
    rect.Scale(page_scale);
  }
  return rect;
}

gfx::SizeF PopOutGeometry::Size(double dsf) const {
  gfx::SizeF size = fixed ? client.size() : document.size();
  size.Scale(dpr / dsf);
  return size;
}

struct PopOutFeed::Followed {
  Followed(Client& client, const PopOutTarget& target, int id, GURL url)
      : client(client), target(target), id(id), url(std::move(url)) {}

  const raw_ref<Client> client;
  const PopOutTarget target;
  const int id;
  // The page's address (without fragment) when this part was picked: a new
  // document at the same address is a reload of its page; another address
  // closes only the pop-outs from earlier pages.
  const GURL url;
  State state = State::kFinding;
  std::optional<PopOutGeometry> geometry;
  // The element's place in the document, to find it again after a reload.
  std::optional<std::string> place;
  // An area's box in the document, once the script has placed it there.
  std::optional<gfx::RectF> document;
  // Where the part last went in a frame, to pass over frames that left it
  // alone.
  std::optional<gfx::Rect> delivered;
};

// static
PopOutFeed& PopOutFeed::For(content::WebContents& page) {
  std::unique_ptr<PopOutFeed>& feed = Feeds()[&page];
  if (!feed) feed = base::WrapUnique(new PopOutFeed(page));
  return *feed;
}

PopOutFeed::PopOutFeed(content::WebContents& page)
    : content::WebContentsObserver(&page),
      seen_(page.IncrementCapturerCount(gfx::Size(),
                                        /*stay_hidden=*/false,
                                        /*stay_awake=*/false,
                                        /*is_activity=*/false)),
      binding_(NewBindingName()) {
  host_ = content::DevToolsAgentHost::GetOrCreateFor(&page);
  if (!host_->AttachClient(this)) host_ = nullptr;
  Install();
  Capture();
}

PopOutFeed::~PopOutFeed() {
  if (capturer_) capturer_->Stop();
  if (host_) host_->DetachClient(this);
}

void PopOutFeed::Add(Client& client, const PopOutTarget& target) {
  if (auto it = followed_.find(&client); it != followed_.end()) {
    Drop(it->second->id);
    followed_.erase(it);
  }
  const GURL url = web_contents()
                       ? Address(web_contents()->GetLastCommittedURL())
                       : GURL();
  auto followed =
      std::make_unique<Followed>(client, target, ++last_followed_, url);
  Followed& added = *followed;
  followed_.emplace(&client, std::move(followed));
  if (!capturer_) Capture();
  SetResolution();
  if (!host_) {
    SetState(added.id, State::kGone);
    return;
  }
  StartFinding();
  Follow(added);
}

void PopOutFeed::Remove(Client& client) {
  auto it = followed_.find(&client);
  if (it == followed_.end()) return;
  Drop(it->second->id);
  followed_.erase(it);
  if (!followed_.empty()) {
    SetResolution();
    return;
  }
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&PopOutFeed::EndIfUnused, GetWeakPtr()));
}

void PopOutFeed::Resized(Client& client) {
  SetResolution();
  auto it = followed_.find(&client);
  if (it == followed_.end()) return;
  it->second->delivered.reset();
  Deliver(/*fresh=*/false);
}

std::optional<gfx::RectF> PopOutFeed::InView(const Client& client) const {
  const Followed* followed = Find(client);
  if (!followed || !followed->geometry) return std::nullopt;
  return followed->geometry->InView(frame_scroll_, frame_page_scale_, Dsf());
}

// static
void PopOutFeed::EndIfUnused(base::WeakPtr<PopOutFeed> feed) {
  if (!feed || !feed->followed_.empty() || !feed->web_contents()) return;
  Feeds().erase(feed->web_contents());
}

void PopOutFeed::Install() {
  context_.reset();
  const int generation = ++generation_;
  if (!host_) return;
  Send("Page.getFrameTree", base::DictValue(),
       base::BindOnce(&PopOutFeed::FrameFound, GetWeakPtr(), generation));
}

void PopOutFeed::FrameFound(int generation,
                            std::optional<base::DictValue> result) {
  if (generation != generation_) return;
  const std::string* frame =
      result ? result->FindStringByDottedPath("frameTree.frame.id") : nullptr;
  if (!frame) return InstallFailed(generation);
  Send("Page.createIsolatedWorld",
       base::DictValue().Set("frameId", *frame).Set("worldName", kWorld),
       base::BindOnce(&PopOutFeed::WorldMade, GetWeakPtr(), generation));
}

void PopOutFeed::WorldMade(int generation,
                           std::optional<base::DictValue> result) {
  if (generation != generation_) return;
  const std::optional<int> context =
      result ? result->FindInt("executionContextId") : std::nullopt;
  if (!context) return InstallFailed(generation);
  Send("Runtime.addBinding",
       base::DictValue()
           .Set("name", binding_)
           .Set("executionContextId", *context),
       base::BindOnce(&PopOutFeed::BindingAdded, GetWeakPtr(), generation,
                      *context));
}

void PopOutFeed::BindingAdded(int generation,
                              int context,
                              std::optional<base::DictValue> result) {
  if (generation != generation_) return;
  if (!result) return InstallFailed(generation);
  Send("Runtime.evaluate",
       base::DictValue()
           .Set("expression",
                base::StrCat({"(", kFollowerScript, ")(globalThis[",
                              Json(base::Value(binding_)), "])"}))
           .Set("contextId", context)
           .Set("silent", true),
       base::BindOnce(&PopOutFeed::ScriptReady, GetWeakPtr(), generation,
                      context));
}

void PopOutFeed::ScriptReady(int generation,
                             int context,
                             std::optional<base::DictValue> result) {
  if (generation != generation_) return;
  if (!result || result->Find("exceptionDetails"))
    return InstallFailed(generation);
  context_ = context;
  std::vector<int> ids;
  for (const auto& [client, followed] : followed_) ids.push_back(followed->id);
  for (int id : ids) {
    if (Followed* followed = Find(id)) Follow(*followed);
  }
}

// The page can't be followed (one DevTools can't reach): what is still
// looked for is gone.
void PopOutFeed::InstallFailed(int generation) {
  if (generation != generation_) return;
  GiveUpFinding();
}

void PopOutFeed::Follow(Followed& followed) {
  if (!context_) return;
  const std::string id = base::NumberToString(followed.id);
  std::string expression;
  if (followed.document) {
    expression = base::StrCat({"__auxPopOut.document(", id, ",",
                               Json(ListFrom(*followed.document)), ")"});
  } else if (followed.place) {
    expression = base::StrCat({"__auxPopOut.place(", id, ",",
                               Json(base::Value(*followed.place)), ")"});
  } else if (followed.target.kind == PopOutTarget::Kind::kElement) {
    // The element chosen, in this world: nothing is looked for by its box.
    if (!followed.target.node) {
      SetState(followed.id, State::kGone);
      return;
    }
    Send("DOM.resolveNode",
         base::DictValue()
             .Set("backendNodeId", *followed.target.node)
             .Set("executionContextId", *context_),
         base::BindOnce(&PopOutFeed::Resolved, GetWeakPtr(), generation_,
                        followed.id));
    return;
  } else {
    expression = base::StrCat({"__auxPopOut.area(", id, ",",
                               Json(BoxFrom(followed.target.box)), ",",
                               base::NumberToString(Dsf()), ")"});
  }
  Send("Runtime.evaluate",
       base::DictValue()
           .Set("expression", std::move(expression))
           .Set("contextId", *context_)
           .Set("returnByValue", true)
           .Set("silent", true),
       base::BindOnce(&PopOutFeed::Following, GetWeakPtr(), generation_,
                      followed.id));
}

void PopOutFeed::Resolved(int generation,
                          int id,
                          std::optional<base::DictValue> result) {
  if (generation != generation_ || !Find(id)) return;
  const std::string* object =
      result ? result->FindStringByDottedPath("object.objectId") : nullptr;
  if (!object) {
    // The element left the document before the pop-out reached it.
    SetState(id, State::kGone);
    return;
  }
  Send("Runtime.callFunctionOn",
       base::DictValue()
           .Set("objectId", *object)
           .Set("functionDeclaration",
                "function(id) { return globalThis.__auxPopOut.element(id, "
                "this); }")
           .Set("arguments",
                base::ListValue().Append(base::DictValue().Set("value", id)))
           .Set("returnByValue", true)
           .Set("silent", true),
       base::BindOnce(&PopOutFeed::Following, GetWeakPtr(), generation, id));
  Send("Runtime.releaseObject", base::DictValue().Set("objectId", *object),
       base::DoNothing());
}

void PopOutFeed::Following(int generation,
                           int id,
                           std::optional<base::DictValue> result) {
  if (generation != generation_) return;
  Followed* followed = Find(id);
  if (!followed) return;
  const base::Value* value =
      result && !result->Find("exceptionDetails")
          ? result->FindByDottedPath("result.value")
          : nullptr;
  const base::DictValue* found = value ? value->GetIfDict() : nullptr;
  if (!found) {
    // Asked to place or follow an area, the script answers nothing; handed
    // an element, nothing means it wasn't one.
    if (!followed->document && !followed->place) SetState(id, State::kGone);
    return;
  }
  if (const std::string* place = found->FindString("place")) {
    followed->place = *place;
  }
  if (const auto document = RectFrom(found->FindList("document"))) {
    followed->document = *document;
  }
}

void PopOutFeed::Drop(int id) {
  if (!context_) return;
  Send("Runtime.evaluate",
       base::DictValue()
           .Set("expression", base::StrCat({"__auxPopOut.drop(",
                                            base::NumberToString(id), ")"}))
           .Set("contextId", *context_)
           .Set("silent", true),
       base::DoNothing());
}

void PopOutFeed::Reported(const std::string& payload) {
  std::optional<base::Value> reports =
      base::JSONReader::Read(payload, base::JSON_PARSE_RFC);
  if (!reports || !reports->is_list()) return;
  std::vector<std::pair<int, std::optional<PopOutGeometry>>> moves;
  for (const base::Value& item : reports->GetList()) {
    const base::DictValue* report = item.GetIfDict();
    const std::optional<int> id =
        report ? report->FindInt("id") : std::nullopt;
    if (id) moves.emplace_back(*id, GeometryFrom(*report));
  }
  const float dsf = Dsf();
  for (auto& [id, geometry] : moves) {
    Followed* followed = Find(id);
    if (!followed) continue;
    followed->geometry = geometry;
    if (!geometry) {
      // One still looked for has a moment to come (finding_).
      if (followed->state != State::kFinding) SetState(id, State::kGone);
      continue;
    }
    followed->client->OnPopOutSized(geometry->Size(dsf));
    SetState(id, State::kLive);
  }
  SetResolution();
  Deliver(/*fresh=*/false);
}

void PopOutFeed::Send(std::string_view method,
                      base::DictValue params,
                      Reply reply) {
  if (!host_) {
    std::move(reply).Run(std::nullopt);
    return;
  }
  const int id = ++last_id_;
  replies_.emplace(id, std::move(reply));
  const std::string message = Json(base::DictValue()
                                       .Set("id", id)
                                       .Set("method", method)
                                       .Set("params", std::move(params)));
  host_->DispatchProtocolMessage(this, base::as_byte_span(message));
}

void PopOutFeed::Received(std::optional<base::DictValue> message) {
  if (!message) return;
  if (const std::string* method = message->FindString("method")) {
    if (*method != "Runtime.bindingCalled") return;
    const base::DictValue* params = message->FindDict("params");
    const std::string* name = params ? params->FindString("name") : nullptr;
    const std::string* payload =
        params ? params->FindString("payload") : nullptr;
    const std::optional<int> context =
        params ? params->FindInt("executionContextId") : std::nullopt;
    if (name && *name == binding_ && payload && context && context_ &&
        *context == *context_) {
      Reported(*payload);
    }
    return;
  }
  const std::optional<int> id = message->FindInt("id");
  auto it = id ? replies_.find(*id) : replies_.end();
  if (it == replies_.end()) return;
  Reply reply = std::move(it->second);
  replies_.erase(it);
  base::DictValue* result =
      message->Find("error") ? nullptr : message->FindDict("result");
  std::move(reply).Run(result ? std::optional<base::DictValue>(
                                    std::move(*result))
                              : std::nullopt);
}

void PopOutFeed::SetState(int id, State state) {
  Followed* followed = Find(id);
  if (!followed || followed->state == state) return;
  followed->state = state;
  if (state != State::kLive) followed->delivered.reset();
  followed->client->OnPopOutState(state);
}

// Every client hears; one may leave as it does.
void PopOutFeed::SetEveryState(State state) {
  std::vector<int> ids;
  for (const auto& [client, followed] : followed_) ids.push_back(followed->id);
  for (int id : ids) SetState(id, state);
}

void PopOutFeed::StartFinding() {
  finding_.Start(FROM_HERE, kFindingTime,
                 base::BindOnce(&PopOutFeed::GiveUpFinding,
                                base::Unretained(this)));
}

void PopOutFeed::GiveUpFinding() {
  std::vector<int> ids;
  for (const auto& [client, followed] : followed_) {
    if (followed->state == State::kFinding) ids.push_back(followed->id);
  }
  for (int id : ids) SetState(id, State::kGone);
}

void PopOutFeed::Capture() {
  if (capturer_) {
    capturer_->Stop();
    capturer_.reset();
  }
  frame_ = SkBitmap();
  frame_counter_.reset();
  max_size_ = gfx::Size();
  content::RenderWidgetHostView* view =
      web_contents() ? web_contents()->GetRenderWidgetHostView() : nullptr;
  if (!view) return;
  capturer_ = view->CreateVideoCapturer();
  // Shown only on this screen, as the page itself is.
  capturer_->SetIsSecure(true);
  capturer_->SetFormat(media::PIXEL_FORMAT_ARGB);
  capturer_->SetAutoThrottlingEnabled(false);
  capturer_->SetMinSizeChangePeriod(base::TimeDelta());
  capturer_->SetMinCapturePeriod(kFramePeriod);
  SetResolution();
  capturer_->Start(this, viz::mojom::BufferFormatPreference::kDefault);
}

// The page at the screen's pixels, or a smaller share of them while every
// pop-out is drawn smaller than its part is on the page: a step of an eighth,
// so a pop-out resized by a point doesn't restart the capture.
void PopOutFeed::SetResolution() {
  content::RenderWidgetHostView* view =
      web_contents() ? web_contents()->GetRenderWidgetHostView() : nullptr;
  if (!capturer_ || !view) return;
  const gfx::Size source = gfx::ScaleToCeiledSize(
      view->GetViewBounds().size(), view->GetDeviceScaleFactor());
  if (source.IsEmpty()) return;
  double needed = 1.0 / 8;
  for (const auto& [client, followed] : followed_) {
    if (!followed->geometry) continue;
    const PopOutGeometry& geometry = *followed->geometry;
    const double pinch =
        geometry.fixed ? geometry.viewport_scale : frame_page_scale_;
    const double part = geometry.Size(1).width() * pinch;
    if (part > 0) {
      needed = std::max(needed, client->PopOutDrawnWidth() / part);
    }
  }
  needed = std::min(1.0, std::ceil(needed * 8) / 8);
  gfx::Size max = gfx::ScaleToCeiledSize(source, needed);
  max.SetToMax(gfx::Size(1, 1));
  max.SetToMin(
      gfx::Size(media::limits::kMaxDimension, media::limits::kMaxDimension));
  if (max == max_size_) return;
  max_size_ = max;
  capturer_->SetResolutionConstraints(gfx::Size(1, 1), max,
                                      /*use_fixed_aspect_ratio=*/false);
}

void PopOutFeed::Deliver(bool fresh) {
  if (frame_.drawsNothing() || frame_source_.IsEmpty()) return;
  const double to_frame_x =
      frame_dsf_ * frame_content_.width() / frame_source_.width();
  const double to_frame_y =
      frame_dsf_ * frame_content_.height() / frame_source_.height();
  std::vector<int> ids;
  for (const auto& [client, followed] : followed_) ids.push_back(followed->id);
  for (int id : ids) {
    Followed* followed = Find(id);
    if (!followed || !followed->geometry || followed->state != State::kLive)
      continue;
    gfx::RectF in_frame =
        followed->geometry->InView(frame_scroll_, frame_page_scale_, frame_dsf_);
    in_frame.Scale(to_frame_x, to_frame_y);
    in_frame.Offset(frame_content_.OffsetFromOrigin());
    const gfx::Rect whole = gfx::ToEnclosingRectIgnoringError(in_frame, 0.01f);
    if (whole.IsEmpty()) continue;
    const gfx::Rect shown = gfx::IntersectRects(whole, frame_content_);
    const bool same_place = followed->delivered == whole;
    if (same_place && (!fresh || (frame_update_ &&
                                  !frame_update_->Intersects(shown)))) {
      continue;
    }
    followed->delivered = whole;
    // The client draws its piece straight into its own picture, at its
    // window's size: nothing the size of the part is made.
    followed->client->OnPopOutPicture(frame_, shown, whole);
  }
}

PopOutFeed::Followed* PopOutFeed::Find(int id) {
  for (auto& [client, followed] : followed_) {
    if (followed->id == id) return followed.get();
  }
  return nullptr;
}

const PopOutFeed::Followed* PopOutFeed::Find(const Client& client) const {
  auto it = followed_.find(&client);
  return it == followed_.end() ? nullptr : it->second.get();
}

float PopOutFeed::Dsf() const {
  content::RenderWidgetHostView* view =
      web_contents() ? web_contents()->GetRenderWidgetHostView() : nullptr;
  return view ? view->GetDeviceScaleFactor() : 1.f;
}

void PopOutFeed::DispatchProtocolMessage(content::DevToolsAgentHost*,
                                         base::span<const uint8_t> message) {
  Received(base::JSONReader::ReadDict(base::as_string_view(message),
                                      base::JSON_PARSE_RFC));
}

void PopOutFeed::AgentHostClosed(content::DevToolsAgentHost*) {
  host_ = nullptr;
  context_.reset();
  auto replies = std::move(replies_);
  replies_.clear();
  for (auto& [id, reply] : replies) std::move(reply).Run(std::nullopt);
}

// A new document: the page at the same address again (a reload) is followed
// afresh, each part by its place; another page takes the pop-outs with it.
// A route within the page (a fragment, or a single-page app's history) is no
// new document: each part is followed through it, live where the route keeps
// it (a player that stays as the site changes route) and gone where it
// doesn't, until the page shows it again.
void PopOutFeed::PrimaryPageChanged(content::Page& page) {
  const GURL url = Address(page.GetMainDocument().GetLastCommittedURL());
  std::vector<int> left;
  std::vector<int> reloaded;
  for (auto& [client, followed] : followed_) {
    if (followed->url != url) {
      left.push_back(followed->id);
    } else {
      followed->geometry.reset();
      reloaded.push_back(followed->id);
    }
  }
  for (int id : left) SetState(id, State::kLeft);
  if (reloaded.empty()) return;
  for (int id : reloaded) SetState(id, State::kFinding);
  StartFinding();
  Install();
}

void PopOutFeed::RenderFrameHostChanged(content::RenderFrameHost*,
                                        content::RenderFrameHost* new_host) {
  if (new_host && new_host->IsInPrimaryMainFrame()) Capture();
}

void PopOutFeed::RenderViewReady() {
  Capture();
}

void PopOutFeed::PrimaryMainFrameRenderProcessGone(base::TerminationStatus) {
  ++generation_;
  context_.reset();
  finding_.Stop();
  if (capturer_) {
    capturer_->Stop();
    capturer_.reset();
  }
  frame_ = SkBitmap();
  SetEveryState(State::kStopped);
}

void PopOutFeed::WebContentsDestroyed() {
  // Its count goes with it.
  std::ignore = seen_.Release();
  auto& feeds = Feeds();
  auto it = feeds.find(web_contents());
  Observe(nullptr);
  if (capturer_) {
    capturer_->Stop();
    capturer_.reset();
  }
  SetEveryState(State::kLeft);
  if (it == feeds.end() || it->second.get() != this) return;
  std::unique_ptr<PopOutFeed> self = std::move(it->second);
  feeds.erase(it);
  base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE,
                                                             std::move(self));
}

void PopOutFeed::OnFrameCaptured(
    ::media::mojom::VideoBufferHandlePtr data,
    ::media::mojom::VideoFrameInfoPtr info,
    const gfx::Rect& content_rect,
    mojo::PendingRemote<::viz::mojom::FrameSinkVideoConsumerFrameCallbacks>
        callbacks) {
  mojo::Remote<::viz::mojom::FrameSinkVideoConsumerFrameCallbacks> done(
      std::move(callbacks));
  if (!data->is_read_only_shmem_region() || content_rect.IsEmpty()) return;
  base::ReadOnlySharedMemoryRegion& region =
      data->get_read_only_shmem_region();
  if (!region.IsValid()) return;
  base::ReadOnlySharedMemoryMapping mapping = region.Map();
  if (!mapping.IsValid() ||
      mapping.size() < media::VideoFrame::AllocationSize(info->pixel_format,
                                                         info->coded_size)) {
    return;
  }
  const SkImageInfo image = SkImageInfo::MakeN32(
      content_rect.right(), content_rect.bottom(), kPremul_SkAlphaType,
      info->color_space.ToSkColorSpace());
  const size_t row_bytes =
      media::VideoFrame::RowBytes(media::VideoFrame::Plane::kARGB,
                                  info->pixel_format, info->coded_size.width());
  if (mapping.size() < image.computeByteSize(row_bytes)) return;
  // The frame's memory stays the capturer's until the last copy of the
  // bitmap goes: then it is unmapped and handed back.
  struct Pinned {
    base::ReadOnlySharedMemoryMapping mapping;
    mojo::PendingRemote<::viz::mojom::FrameSinkVideoConsumerFrameCallbacks>
        done;
  };
  void* const pixels = const_cast<uint8_t*>(mapping.data());
  SkBitmap frame;
  if (!frame.installPixels(
          image, pixels, row_bytes,
          [](void*, void* pinned) { delete static_cast<Pinned*>(pinned); },
          new Pinned{std::move(mapping), done.Unbind()})) {
    return;
  }
  frame.setImmutable();

  const media::VideoFrameMetadata& metadata = info->metadata;
  const std::optional<int> counter = metadata.capture.counter;
  const bool next = counter && frame_counter_ && *counter == *frame_counter_ + 1;
  frame_update_ = next ? metadata.capture.update_rect : std::nullopt;
  frame_counter_ = counter;
  frame_ = std::move(frame);
  frame_content_ = content_rect;
  frame_dsf_ = static_cast<float>(metadata.device_scale_factor.value_or(Dsf()));
  frame_page_scale_ = metadata.page_scale_factor.value_or(1);
  frame_scroll_ =
      metadata.root_scroll_offset_x && metadata.root_scroll_offset_y
          ? std::optional<gfx::PointF>(
                gfx::PointF(*metadata.root_scroll_offset_x,
                            *metadata.root_scroll_offset_y))
          : std::nullopt;
  frame_source_ = metadata.capture.source_size.value_or(content_rect.size());
  Deliver(/*fresh=*/true);
}

}  // namespace aux
