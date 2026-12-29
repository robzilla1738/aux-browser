// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/views/frame/aux_capture.h"
#include "chrome/browser/ui/views/frame/aux_display_clock.h"

#include <algorithm>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

#include "base/containers/span.h"
#include "base/containers/unique_ptr_adapters.h"
#include "base/functional/bind.h"
#include "base/i18n/number_formatting.h"
#include "base/i18n/rtl.h"
#include "base/json/json_reader.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/raw_ref.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/scoped_observation.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_view_util.h"
#include "base/task/bind_post_task.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/aux/aux_experiments.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/views/frame/aux_capture_card.h"
#include "chrome/browser/ui/views/frame/aux_element_popout.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_mouse_down_monitor.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_smart_copy.h"
#include "chrome/browser/ui/views/frame/aux_smart_copy_format.h"
#include "chrome/browser/ui/views/frame/browser_view.h"
#include "chrome/browser/ui/views/theme_copying_widget.h"
#include "chrome/grit/generated_resources.h"
#include "components/policy/core/common/policy_pref_names.h"
#include "components/prefs/pref_service.h"
#include "components/tabs/public/tab_interface.h"
#include "components/vector_icons/vector_icons.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/render_widget_host.h"
#include "content/public/browser/render_widget_host_observer.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/visibility.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/blink/public/common/input/web_mouse_event.h"
#include "third_party/blink/public/common/input/web_mouse_wheel_event.h"
#include "third_party/inspector_protocol/crdtp/chromium/protocol_traits.h"
#include "third_party/inspector_protocol/crdtp/json.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/base/cursor/cursor.h"
#include "ui/base/cursor/mojom/cursor_type.mojom-shared.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/models/image_model.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/display/screen.h"
#include "ui/events/blink/web_input_event.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/animation_delegate.h"
#include "ui/gfx/animation/slide_animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/point_conversions.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/size_conversions.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/strings/grit/ui_strings.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/highlight_path_generator.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/style/typography.h"
#include "ui/views/style/typography_provider.h"
#include "ui/views/view.h"
#include "ui/views/view_observer.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_observer.h"

namespace aux {
namespace {

// The page under capture, and more so around what will be taken.
constexpr SkAlpha kDimIdle = 0x2E;
constexpr SkAlpha kDimAround = 0x73;
constexpr SkAlpha kElementTint = 0x1A;
// A press that travels this far is a drag for an area.
constexpr int kDragSlop = 4;
// A ⇧⌘ press on the page that travels this far is capture's drag; less is
// a click the page keeps.
constexpr float kPressSlop = 8;
// The bar's distance from the page's top, and its row.
constexpr int kBarTop = 12;
constexpr int kBarRow = 28;
constexpr int kGlyph = 16;
constexpr base::TimeDelta kFade = base::Milliseconds(140);
constexpr base::TimeDelta kGlide = base::Milliseconds(120);
// After the last turn of the wheel, a fresh look at what is under the pointer.
constexpr base::TimeDelta kSettle = base::Milliseconds(80);
constexpr base::TimeDelta kCopyTimeout = base::Seconds(10);
// A whole page can be tall.
constexpr base::TimeDelta kRenderTimeout = base::Seconds(60);
// Large script replies are decoded off the UI thread.
constexpr size_t kParseInline = 64 * 1024;

// The element under the pointer, as the page's isolated world sees it. Its
// box, `x`, `y`, `width`, `height`, is in the view's DIPs (where it is drawn);
// `clip` is the document's CSS pixels at the page zoom, as
// Page.captureScreenshot wants it; `ref` names the element, for `held`, which
// hands the very element outlined to a pop-out (CaptureSession::Hold).
// Elements smaller than a fingertip give way to the one around them; the
// document and body are the page itself.
constexpr char kElementScript[] = R"JS((() => {
  let current = null;
  const trail = [];
  // The last few outlined, by ref: one answer may be on its way past the one
  // on screen.
  const refs = new Map();
  let last = 0;
  const outer = (e) => !e || e === document.documentElement ||
      e === document.body;
  const parent = (e) => e.parentElement ||
      (e.getRootNode() instanceof ShadowRoot ? e.getRootNode().host : null);
  const viewport = () => {
    const v = window.visualViewport;
    return v ? {x: v.offsetLeft, y: v.offsetTop, s: v.scale} :
               {x: 0, y: 0, s: 1};
  };
  const measure = (e, dsf) => {
    if (!e || !e.isConnected) return null;
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    const zoom = devicePixelRatio / dsf, v = viewport();
    return {r, zoom, v, k: zoom * v.s};
  };
  const box = (measured) => {
    if (!measured) return null;
    const {r, zoom, v, k} = measured;
    return {
      x: (r.left - v.x) * k, y: (r.top - v.y) * k,
      width: r.width * k, height: r.height * k,
      clip: {
        x: (r.left + scrollX) * zoom, y: (r.top + scrollY) * zoom,
        width: r.width * zoom, height: r.height * zoom,
      },
    };
  };
  const big = (measured) => measured &&
      measured.r.width * measured.k >= 16 && measured.r.height * measured.k >= 16;
  const dataTable = (e) => {
    if (!e || !e.isConnected) return null;
    const t = e.closest('table');
    if (!t) return null;
    const role = (t.getAttribute('role') || '').trim().toLowerCase();
    if (role === 'presentation' || role === 'none') return null;
    let cells = 0;
    for (const r of t.rows) {
      cells += r.cells.length;
      if (cells >= 2) break;
    }
    if (cells < 2) return null;
    // A cell holding a nested table means `t` is a layout wrapper, not the
    // hovered data table.
    const cell = e.closest('td, th');
    if (cell && cell.closest('table') === t && cell.querySelector('table')) {
      return null;
    }
    return t;
  };
  const shown = (e, measured) => {
    const b = box(measured);
    if (!b) return null;
    b.ref = ++last;
    b.table = Boolean(dataTable(e));
    refs.set(b.ref, e);
    if (refs.size > 8) refs.delete(refs.keys().next().value);
    return b;
  };
  const settle = (e, dsf) => {
    for (; !outer(e); e = parent(e)) {
      const measured = measure(e, dsf);
      if (big(measured)) return {element: e, measured};
    }
    return null;
  };
  const SKIP = new Set(['script', 'style', 'template', 'noscript', 'button',
      'input', 'select', 'textarea', 'svg', 'img', 'canvas', 'video', 'audio',
      'iframe', 'object']);
  const FOOTNOTE = /^\s*\[[^\]]+\]\s*$/;
  const readTable = (e) => {
    const tableEl = dataTable(e);
    if (!tableEl) return null;
    const styles = new Map();
    const style = (el) => {
      let s = styles.get(el);
      if (!s) {
        s = getComputedStyle(el);
        styles.set(el, s);
      }
      return s;
    };
    const cellText = (cell) => {
      const out = [''];
      const visit = (n) => {
        if (n.nodeType === Node.TEXT_NODE) {
          const p = n.parentElement;
          if (!p || style(p).visibility !== 'visible') return;
          out[out.length - 1] += n.nodeValue;
          return;
        }
        if (n.nodeType !== Node.ELEMENT_NODE) return;
        let block = false;
        if (n !== cell) {
          const s = style(n);
          if (SKIP.has(n.localName) || s.display === 'none') return;
          if (n.localName === 'sup' && FOOTNOTE.test(n.textContent)) return;
          if (n.localName === 'br') { out.push(''); return; }
          block = !s.display.startsWith('inline') &&
              !/^(contents|none|table-cell)$/.test(s.display);
        }
        if (block) out.push('');
        for (let c = n.firstChild; c; c = c.nextSibling) visit(c);
        if (block) out.push('');
      };
      visit(cell);
      return out.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
    };
    const vis = (n) => n.getClientRects().length > 0;
    let rows = Array.from(tableEl.rows);
    const anyVis = rows.some(vis);
    if (anyVis) rows = rows.filter(vis);
    const own = rows.map((r) => Array.from(r.cells).filter((c) => !anyVis || vis(c)));
    const grid = rows.map(() => []);
    own.forEach((cells, r) => {
      let c = 0;
      for (const cell of cells) {
        while (grid[r][c]) c++;
        const down = cell.rowSpan === 0 ? rows.length - r :
            Math.min(Math.max(1, cell.rowSpan), rows.length - r);
        const across = Math.max(1, cell.colSpan);
        for (let i = 0; i < down; i++) {
          for (let j = 0; j < across; j++) {
            if (!grid[r + i][c + j]) grid[r + i][c + j] = cell;
          }
        }
        c += across;
      }
    });
    const width = grid.reduce((w, row) => Math.max(w, row.length), 0);
    const cols = [];
    for (let j = 0; j < width; j++) {
      if (grid.some((row) => row[j] && row[j] !== row[j - 1])) cols.push(j);
    }
    const kept = [];
    grid.forEach((row, r) => {
      const cells = cols.map((j) => row[j]);
      const above = r > 0 ? cols.map((j) => grid[r - 1][j]) : [];
      if (cells.some((cell, k) => cell && cell !== above[k])) kept.push(r);
    });
    while (kept.length > 1 && cols.length > 1 &&
           cols.every((j) => grid[kept[0]][j] === grid[kept[0]][cols[0]])) {
      kept.shift();
    }
    const heading = (r) =>
        (rows[r].parentElement && rows[r].parentElement.localName === 'thead') ||
        (own[r].length > 0 && own[r].every((c) => c.localName === 'th'));
    let header = 0;
    while (header < kept.length && heading(kept[header])) header++;
    if (header >= kept.length) header = kept.length > 1 ? 1 : 0;
    const texts = new Map();
    const text = (cell) => {
      if (!cell) return '';
      if (!texts.has(cell)) texts.set(cell, cellText(cell));
      return texts.get(cell);
    };
    const out = kept.map((r) => cols.map((j) => text(grid[r][j])));
    return out.length && cols.length ? JSON.stringify({kind: 'table', header, rows: out}) : null;
  };
  globalThis.__auxCapture = {
    at(x, y, dsf) {
      const zoom = devicePixelRatio / dsf, v = viewport(), k = zoom * v.s;
      const found = settle(
          document.elementFromPoint(v.x + x / k, v.y + y / k), dsf);
      current = found ? found.element : null;
      trail.length = 0;
      return shown(current, found?.measured);
    },
    up(dsf) {
      const next = current && settle(parent(current), dsf);
      if (next) {
        trail.push(current);
        current = next.element;
        return shown(current, next.measured);
      }
      return shown(current, measure(current, dsf));
    },
    down(dsf) {
      if (trail.length) {
        current = trail.pop();
      } else if (current) {
        for (const child of current.children) {
          const measured = measure(child, dsf);
          if (!big(measured)) continue;
          current = child;
          return shown(current, measured);
        }
      }
      return shown(current, measure(current, dsf));
    },
    held(ref) {
      const e = refs.get(ref);
      return e && e.isConnected ? e : null;
    },
    table(ref) {
      return readTable(refs.get(ref));
    },
  };
})())JS";

struct Box {
  gfx::RectF view;
  gfx::RectF clip;
  int ref = 0;
  bool is_table = false;
};

std::optional<gfx::RectF> RectFrom(const base::DictValue* value) {
  if (!value) return std::nullopt;
  const auto x = value->FindDouble("x");
  const auto y = value->FindDouble("y");
  const auto width = value->FindDouble("width");
  const auto height = value->FindDouble("height");
  if (!x || !y || !width || !height || *width <= 0 || *height <= 0)
    return std::nullopt;
  return gfx::RectF(*x, *y, *width, *height);
}

std::optional<Box> BoxFrom(const base::DictValue* value) {
  if (!value) return std::nullopt;
  const auto view = RectFrom(value);
  const auto clip = RectFrom(value->FindDict("clip"));
  const std::optional<int> ref = value->FindInt("ref");
  if (!view || !clip || !ref) return std::nullopt;
  return Box{*view, *clip, *ref, value->FindBool("table").value_or(false)};
}

std::u16string SizeText(const gfx::SizeF& size) {
  return l10n_util::GetStringFUTF16(
      IDS_AUX_CAPTURE_SIZE, base::FormatNumber(std::lround(size.width())),
      base::FormatNumber(std::lround(size.height())));
}

// `pop_out`: the element taken, for the card's Pop out.
// `table`: the HTML table containing it, for the card's Copy Table As.
void ShowCard(base::WeakPtr<content::WebContents> page,
              std::optional<PopOutTarget> pop_out,
              std::optional<smart_copy::Table> table,
              CapturedPicture picture) {
  if (!page) return;
  if (picture.png) {
    picture.pop_out = pop_out;
    picture.table = std::move(table);
  }
  ShowAuxCaptureCard(*page, std::move(picture));
}

void Copied(base::OnceCallback<void(CapturedPicture)> show,
            float scale,
            const content::CopyFromSurfaceResult& result) {
  if (!result.has_value() || result->bitmap.drawsNothing()) {
    std::move(show).Run(CapturedPicture());
    return;
  }
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::TaskPriority::USER_BLOCKING},
      base::BindOnce(&PictureFromBitmap, result->bitmap, scale),
      std::move(show));
}

void CopyRect(content::RenderWidgetHostView& view, const gfx::Rect& rect,
              base::OnceCallback<void(CapturedPicture)> show) {
  const float scale = view.GetDeviceScaleFactor();
  view.CopyFromSurface(
      rect, gfx::ScaleToCeiledSize(rect.size(), scale), kCopyTimeout,
      base::BindPostTaskToCurrentDefault(
          base::BindOnce(&Copied, std::move(show), scale)));
}

// The envelope holds a borrowed view of the result. Only the callback for
// the matching request reads it, and the PNG never becomes base64 or JSON.
struct ProtocolReply : crdtp::DeserializableProtocolObject<ProtocolReply> {
  int id = 0;
  std::unique_ptr<crdtp::DeferredMessage> result;
  std::unique_ptr<crdtp::DeferredMessage> error;
  DECLARE_DESERIALIZATION_SUPPORT();
};

CRDTP_BEGIN_DESERIALIZER(ProtocolReply)
  CRDTP_DESERIALIZE_FIELD_OPT("error", error),
  CRDTP_DESERIALIZE_FIELD("id", id),
  CRDTP_DESERIALIZE_FIELD_OPT("result", result),
CRDTP_END_DESERIALIZER()

struct ScreenshotResult : crdtp::DeserializableProtocolObject<ScreenshotResult> {
  crdtp::Binary data;
  DECLARE_DESERIALIZATION_SUPPORT();
};

CRDTP_BEGIN_DESERIALIZER(ScreenshotResult)
  CRDTP_DESERIALIZE_FIELD("data", data),
CRDTP_END_DESERIALIZER()

crdtp::Binary ReadScreenshot(const ProtocolReply& response) {
  if (!response.result || response.error) return {};
  auto result = ScreenshotResult::ReadFrom(*response.result);
  return result.ok() ? result.value()->data : crdtp::Binary();
}

std::optional<base::DictValue> ReadDictionary(crdtp::DeserializerState state) {
  // Preserve the released bounded parser for renderer-supplied script values.
  const auto* tokenizer = state.tokenizer();
  if (tokenizer->TokenTag() != crdtp::cbor::CBORTokenTag::ENVELOPE)
    return std::nullopt;
  std::vector<uint8_t> json;
  if (!crdtp::json::ConvertCBORToJSON(tokenizer->GetEnvelope(), &json).ok())
    return std::nullopt;
  return base::JSONReader::ReadDict(base::as_string_view(json),
                                  base::JSON_PARSE_RFC);
}

std::optional<base::DictValue> ReadOwnedResult(std::vector<uint8_t> bytes) {
  return ReadDictionary(crdtp::DeserializerState(std::move(bytes)));
}

CapturedPicture PictureFromProtocolPng(crdtp::Binary data, float scale) {
  return PictureFromPng(static_cast<base::span<const uint8_t>>(data), scale);
}

content::WebContents* PageOf(BrowserWindowInterface* browser) {
  tabs::TabInterface* tab = browser ? browser->GetActiveTabInterface() : nullptr;
  return tab ? tab->GetContents() : nullptr;
}

bool Capturable(content::WebContents* page) {
  if (!page || page->IsCrashed() ||
      page->GetVisibility() != content::Visibility::VISIBLE ||
      page->GetContainerBounds().IsEmpty()) {
    return false;
  }
  content::RenderWidgetHostView* view = page->GetRenderWidgetHostView();
  if (!view || !view->IsSurfaceAvailableForCopy()) return false;
  // Screenshots turned off by policy are off here too.
  return !Profile::FromBrowserContext(page->GetBrowserContext())
              ->GetPrefs()
              ->GetBoolean(policy::policy_prefs::kDisableScreenshots);
}

// A line in the pane's ink.
class SurfaceLabel final : public views::Label {
  METADATA_HEADER(SurfaceLabel, views::Label)

 public:
  explicit SurfaceLabel(const std::u16string& text)
      : views::Label(text,
                     views::style::CONTEXT_LABEL,
                     views::style::STYLE_SECONDARY) {
    SetAutoColorReadabilityEnabled(false);
  }

 private:
  void OnThemeChanged() override {
    views::Label::OnThemeChanged();
    SetEnabledColor(GetPopupSurface(*this).secondary);
  }
};
BEGIN_METADATA(SurfaceLabel)
END_METADATA

// A choice on the bar, a word or a glyph: quiet at rest, a row's fill under
// the pointer.
class BarButton final : public views::LabelButton {
  METADATA_HEADER(BarButton, views::LabelButton)

 public:
  BarButton(PressedCallback pressed, const std::u16string& text)
      : views::LabelButton(std::move(pressed), text) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 10)));
    SetLabelStyle(views::style::STYLE_BODY_4_MEDIUM);
    Init();
  }
  BarButton(PressedCallback pressed,
            const std::u16string& name,
            const gfx::VectorIcon& icon)
      : views::LabelButton(std::move(pressed)), icon_(&icon) {
    SetBorder(views::CreateEmptyBorder(gfx::Insets::VH(0, 6)));
    SetTooltipText(name);
    GetViewAccessibility().SetName(name);
    Init();
  }

 private:
  void Init() {
    SetHorizontalAlignment(gfx::ALIGN_CENTER);
    SetMinSize(gfx::Size(kBarRow, kBarRow));
    // The bar's window never takes focus; the keyboard has its own keys.
    SetFocusBehavior(FocusBehavior::NEVER);
    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
                                                  PopupRowRadius());
  }
  void OnThemeChanged() override {
    views::LabelButton::OnThemeChanged();
    const PopupSurface surface = GetPopupSurface(*this);
    SetEnabledTextColors(surface.text);
    SetTextColor(STATE_DISABLED, surface.secondary);
    if (icon_) {
      SetImageModel(STATE_NORMAL, ui::ImageModel::FromVectorIcon(
                                      *icon_, surface.secondary, kGlyph));
      for (auto state : {STATE_HOVERED, STATE_PRESSED}) {
        SetImageModel(state, ui::ImageModel::FromVectorIcon(
                                 *icon_, surface.text, kGlyph));
      }
    }
  }
  void StateChanged(ButtonState old_state) override {
    views::LabelButton::StateChanged(old_state);
    SchedulePaint();
  }
  void OnPaintBackground(gfx::Canvas* canvas) override {
    if (GetState() != STATE_HOVERED && GetState() != STATE_PRESSED) return;
    const PopupSurface surface = GetPopupSurface(*this);
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(GetState() == STATE_PRESSED ? surface.row_pressed
                                               : surface.row);
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), PopupRowRadius(),
                          flags);
  }

  raw_ptr<const gfx::VectorIcon> icon_ = nullptr;
};
BEGIN_METADATA(BarButton)
END_METADATA

int BarRadius() {
  return std::min(frame_metrics::PopoverRadius(), (kBarRow + 2 * kPopupInset) / 2);
}

// The bar at the top of the page: what to do, and the two captures that need
// no pointing. A pane of its own window, blurring the page under it.
class Bar final : public views::View {
  METADATA_HEADER(Bar, views::View)

 public:
  // `pop_out`: capture to pop out, which takes no picture of the visible
  // area or the whole page.
  Bar(base::RepeatingClosure visible,
      base::RepeatingClosure full_page,
      bool can_full_page,
      bool pop_out,
      base::RepeatingClosure close) {
    auto* row = SetLayoutManager(std::make_unique<views::BoxLayout>(
        views::BoxLayout::Orientation::kHorizontal,
        gfx::Insets::TLBR(kPopupInset, kPopupInset + 10, kPopupInset,
                          kPopupInset),
        2));
    row->set_cross_axis_alignment(
        views::BoxLayout::CrossAxisAlignment::kCenter);
    auto* hint = AddChildView(std::make_unique<SurfaceLabel>(
        l10n_util::GetStringUTF16(pop_out ? IDS_AUX_POPOUT_HINT
                                          : IDS_AUX_CAPTURE_HINT)));
    hint->SetProperty(views::kMarginsKey, gfx::Insets::TLBR(0, 0, 0, 8));
    // In a page narrower than the bar (BarBounds) the hint gives way, cut
    // short with its whole text in the tooltip; the buttons keep their size.
    hint->SetElideBehavior(gfx::ELIDE_TAIL);
    row->SetFlexForView(hint, 1);
    if (!pop_out) {
      AddChildView(std::make_unique<BarButton>(
          std::move(visible),
          l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_VISIBLE)));
      AddChildView(std::make_unique<BarButton>(
                       std::move(full_page),
                       l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_FULL_PAGE)))
          ->SetEnabled(can_full_page);
    }
    AddChildView(std::make_unique<BarButton>(
        std::move(close), l10n_util::GetStringUTF16(IDS_APP_CLOSE),
        vector_icons::kCloseIcon));
    GetViewAccessibility().SetRole(ax::mojom::Role::kToolbar);
  }

 private:
  void OnPaint(gfx::Canvas* canvas) override {
    const PopupSurface surface = GetPopupSurface(*this);
    const gfx::RectF bounds(GetLocalBounds());
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(surface.fill);
    canvas->DrawRoundRect(bounds, BarRadius(), fill);
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1);
    edge.setColor(surface.hairline);
    gfx::RectF line = bounds;
    line.Inset(0.5f);
    canvas->DrawRoundRect(line, BarRadius() - 0.5f, edge);
  }
};
BEGIN_METADATA(Bar)
END_METADATA

// What the overlay asks of its session.
class Capturer {
 public:
  virtual void Hover(const gfx::Point& point) = 0;
  virtual void Climb(bool up) = 0;
  virtual void Scrolled(const blink::WebMouseWheelEvent& event) = 0;
  virtual void DragStarted() = 0;
  virtual void DragCanceled() = 0;
  virtual void CaptureArea(const gfx::Rect& area) = 0;
  virtual void CaptureElement() = 0;
  virtual void CaptureVisible() = 0;
  virtual void CaptureFullPage() = 0;
  // Pops out the dragged `area`, or else the outlined element.
  virtual void PopOut(const std::optional<gfx::Rect>& area) = 0;
  // Offers Markdown / CSV / JSON copy for the outlined HTML table.
  virtual void OpenTableMenu(const gfx::Point& screen_point) = 0;
  // Copies the outlined HTML table directly in `format`.
  virtual void CopyTable(smart_copy::TableFormat format) = 0;
  virtual void Cancel() = 0;

 protected:
  virtual ~Capturer() = default;
};

// Over the page, in its own window: the dimmed page, the hole that will be
// taken with its outline and size, and the crosshair.
class Overlay final : public views::View, public gfx::AnimationDelegate {
  METADATA_HEADER(Overlay, views::View)

 public:
  Overlay(Capturer& capturer, bool pop_out)
      : capturer_(capturer), pop_out_(pop_out) {
    SetFocusBehavior(FocusBehavior::ALWAYS);
    GetViewAccessibility().SetRole(ax::mojom::Role::kPane);
    GetViewAccessibility().SetName(
        l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_ACCESSIBLE));
    glide_.SetSlideDuration(kGlide);
    glide_.SetTweenType(gfx::Tween::EASE_OUT);
  }

  const std::optional<Box>& hover() const { return hover_; }

  // A press at `point`, on the overlay or followed on the page under it.
  void Press(const gfx::Point& point) { press_ = point; }

  // The press goes on to `point`: past the slop, a drag for an area.
  void DragTo(const gfx::Point& point) {
    if (!press_) return;
    const gfx::Vector2d travel = point - *press_;
    if (!area_ && std::max(std::abs(travel.x()), std::abs(travel.y())) <
                      kDragSlop) {
      return;
    }
    if (!area_) {
      hover_.reset();
      capturer_->DragStarted();
    }
    gfx::Rect area = gfx::BoundingRect(*press_, point);
    area.Intersect(GetLocalBounds());
    if (area_ == area) return;
    area_ = area;
    PaintHoleDelta();
  }

  // The press ends: the dragged area is taken, or the element under it.
  void Release() {
    if (!press_) return;
    press_.reset();
    if (!area_) {
      capturer_->CaptureElement();
      return;
    }
    const gfx::Rect area = *area_;
    if (area.IsEmpty()) {
      area_.reset();
      PaintHoleDelta();
      capturer_->DragCanceled();
      return;
    }
    capturer_->CaptureArea(area);
  }

  // The element under the pointer, gliding there from the last one.
  void SetHover(std::optional<Box> box) {
    if (area_) return;
    if (hover_ && box && hover_->view == box->view) {
      hover_ = std::move(box);
      return;
    }
    const std::optional<gfx::RectF> was = Hole();
    hover_ = std::move(box);
    // Reduce Motion: the outline is placed on the next element, not moved.
    const bool moves = gfx::Animation::ShouldRenderRichAnimation() &&
                       !gfx::Animation::PrefersReducedMotion();
    if (!was || !hover_ || !moves) {
      glide_.Reset(1);
    } else {
      from_ = *was;
      glide_.Reset(0);
      glide_.Show();
    }
    PaintHoleDelta();
  }

 private:
  void PaintHoleDelta() {
    const auto hole = Hole();
    const gfx::RectF bounds(GetLocalBounds());
    gfx::Rect current;
    if (hole) {
      gfx::RectF shown(*hole);
      shown.Intersect(bounds);
      if (!shown.IsEmpty()) {
        gfx::RectF ink = shown;
        // The outline extends two points beyond the hole plus antialiasing.
        ink.Outset(3);
        ink.Union(PillRect(bounds, shown, SizeText(hole->size()), PillFont()));
        current = gfx::ToEnclosingRect(ink);
      }
    }
    // Appearing or disappearing changes the alpha of the entire veil.
    if (hole.has_value() != painted_hole_present_) {
      SchedulePaint();
    } else {
      gfx::Rect dirty = current;
      dirty.Union(painted_hole_dirty_);
      if (!dirty.IsEmpty()) {
        SchedulePaintInRect(dirty);
      }
    }
    painted_hole_present_ = hole.has_value();
    painted_hole_dirty_ = current;
  }

  // What will be taken, in view coordinates: the dragged area, or the
  // hovered element on its way to where it is.
  std::optional<gfx::RectF> Hole() const {
    if (area_) return gfx::RectF(*area_);
    if (!hover_) return std::nullopt;
    return glide_.is_animating()
               ? gfx::Tween::RectFValueBetween(glide_.GetCurrentValue(), from_,
                                               hover_->view)
               : hover_->view;
  }

  // views::View:
  void OnBoundsChanged(const gfx::Rect& previous_bounds) override {
    // A resize may move the pill even when the drag produces the same area.
    if (previous_bounds.size() != size()) PaintHoleDelta();
  }

  void OnPaint(gfx::Canvas* canvas) override {
    const gfx::RectF bounds(GetLocalBounds());
    const std::optional<gfx::RectF> hole = Hole();
    cc::PaintFlags dim;
    dim.setColor(SkColorSetA(SK_ColorBLACK, hole ? kDimAround : kDimIdle));
    if (!hole) {
      canvas->DrawRect(bounds, dim);
      return;
    }
    gfx::RectF shown = *hole;
    shown.Intersect(bounds);
    // Around the hole, in four bands: the hole stays the page itself.
    canvas->DrawRect(gfx::RectF(0, 0, bounds.width(), shown.y()), dim);
    canvas->DrawRect(gfx::RectF(0, shown.bottom(), bounds.width(),
                                bounds.height() - shown.bottom()),
                     dim);
    canvas->DrawRect(gfx::RectF(0, shown.y(), shown.x(), shown.height()), dim);
    canvas->DrawRect(gfx::RectF(shown.right(), shown.y(),
                                bounds.width() - shown.right(), shown.height()),
                     dim);
    if (shown.IsEmpty()) return;

    const SkColor accent = GetColorProvider()->GetColor(ui::kColorAccent);
    if (!area_) {
      cc::PaintFlags tint;
      tint.setColor(SkColorSetA(accent, kElementTint));
      canvas->DrawRect(shown, tint);
    }
    // The outline sits just outside the hole, off what will be taken.
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(2);
    edge.setColor(accent);
    gfx::RectF line = shown;
    line.Outset(1);
    canvas->DrawRect(line, edge);

    PaintSize(canvas, bounds, shown, hole->size());
  }

  // The size of all that will be taken, beyond the window's edges too, in
  // points, on a dark tag with a control's corner under the hole's trailing
  // corner (inside it when there is no room below). It stays dark in both
  // modes: it sits on the dimmed page, which a pane's veil can't blur from
  // this window.
  static const gfx::FontList& PillFont() {
    return views::TypographyProvider::Get().GetFont(
        views::style::CONTEXT_LABEL, views::style::STYLE_SECONDARY);
  }

  static gfx::RectF PillRect(const gfx::RectF& bounds,
                             const gfx::RectF& shown,
                             const std::u16string& text,
                             const gfx::FontList& font) {
    const gfx::Size text_size(gfx::Canvas::GetStringWidth(text, font),
                              font.GetHeight());
    gfx::RectF pill(gfx::SizeF(text_size.width() + 14, text_size.height() + 6));
    constexpr float kGap = 6;
    const float most_x = std::max(kGap, bounds.width() - pill.width() - kGap);
    pill.set_x(std::clamp(base::i18n::IsRTL() ? shown.x()
                                              : shown.right() - pill.width(),
                          kGap, most_x));
    float y = shown.bottom() + kGap;
    if (y + pill.height() > bounds.bottom() - kGap)
      y = shown.bottom() - pill.height() - kGap;
    pill.set_y(std::max(kGap, y));
    return pill;
  }

  void PaintSize(gfx::Canvas* canvas,
                 const gfx::RectF& bounds,
                 const gfx::RectF& shown,
                 const gfx::SizeF& size) {
    const gfx::FontList& font = PillFont();
    const std::u16string text = SizeText(size);
    const gfx::RectF pill = PillRect(bounds, shown, text, font);
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SkColorSetA(SK_ColorBLACK, 0xB8));
    canvas->DrawRoundRect(
        pill,
        std::min<float>(frame_metrics::ControlRadius(), pill.height() / 2),
        fill);
    canvas->DrawStringRectWithFlags(text, font, SK_ColorWHITE,
                                    gfx::ToEnclosingRect(pill),
                                    gfx::Canvas::TEXT_ALIGN_CENTER);
  }

  ui::Cursor GetCursor(const ui::MouseEvent&) override {
    return ui::mojom::CursorType::kCross;
  }

  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (!pop_out_ && !area_ && hover_ && hover_->is_table &&
        event.IsOnlyRightMouseButton()) {
      gfx::Point screen = event.location();
      views::View::ConvertPointToScreen(this, &screen);
      capturer_->OpenTableMenu(screen);
      return true;
    }
    if (!event.IsOnlyLeftMouseButton()) return false;
    Press(event.location());
    return true;
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    if (!press_) return false;
    DragTo(event.location());
    return true;
  }
  void OnMouseReleased(const ui::MouseEvent&) override { Release(); }
  void OnMouseCaptureLost() override {
    if (!press_) return;
    press_.reset();
    if (area_) {
      area_.reset();
      PaintHoleDelta();
      capturer_->DragCanceled();
    }
  }
  void OnMouseMoved(const ui::MouseEvent& event) override {
    capturer_->Hover(event.location());
  }
  void OnMouseEntered(const ui::MouseEvent& event) override {
    capturer_->Hover(event.location());
  }
  // The page scrolls under the overlay as it would without it.
  void OnScrollEvent(ui::ScrollEvent* event) override {
    if (press_ || event->type() != ui::EventType::kScroll) return;
    capturer_->Scrolled(ui::MakeWebMouseWheelEvent(*event));
    event->SetHandled();
  }
  bool OnMouseWheel(const ui::MouseWheelEvent& event) override {
    if (press_) return false;
    capturer_->Scrolled(ui::MakeWebMouseWheelEvent(event));
    return true;
  }

  bool OnKeyPressed(const ui::KeyEvent& event) override {
    if (event.IsCommandDown() || event.IsControlDown() || event.IsAltDown())
      return false;
    switch (event.key_code()) {
      case ui::VKEY_ESCAPE:
        capturer_->Cancel();
        return true;
      case ui::VKEY_RETURN:
        if (area_) {
          capturer_->CaptureArea(*area_);
        } else {
          capturer_->CaptureElement();
        }
        return true;
      case ui::VKEY_V:
        capturer_->CaptureVisible();
        return true;
      case ui::VKEY_F:
        capturer_->CaptureFullPage();
        return true;
      case ui::VKEY_P:
        capturer_->PopOut(area_);
        return true;
      case ui::VKEY_T:
        if (!pop_out_ && !area_ && hover_ && hover_->is_table) {
          capturer_->CopyTable(smart_copy::TableFormat::kMarkdown);
          return true;
        }
        return false;
      case ui::VKEY_UP:
      case ui::VKEY_DOWN:
        if (!area_) capturer_->Climb(event.key_code() == ui::VKEY_UP);
        return true;
      default:
        return false;
    }
  }

  // gfx::AnimationDelegate:
  void AnimationProgressed(const gfx::Animation*) override { PaintHoleDelta(); }
  void AnimationEnded(const gfx::Animation*) override { PaintHoleDelta(); }

  const raw_ref<Capturer> capturer_;
  const bool pop_out_;
  std::optional<Box> hover_;
  std::optional<gfx::Point> press_;
  std::optional<gfx::Rect> area_;
  gfx::Rect painted_hole_dirty_;
  bool painted_hole_present_ = false;
  gfx::RectF from_;
  gfx::SlideAnimation glide_{this};
  aux::DisplayClock clock_{*this, {raw_ref<gfx::Animation>(glide_)}};
};
BEGIN_METADATA(Overlay)
END_METADATA

class CaptureSession;

// The window's capture, if one is on (or fading away), by browser widget.
std::map<const views::Widget*, std::unique_ptr<CaptureSession>>& Sessions() {
  static base::NoDestructor<
      std::map<const views::Widget*, std::unique_ptr<CaptureSession>>>
      sessions;
  return *sessions;
}

// Captures the page is rendering (a whole page, or an element past the
// window's edges): out of their window's slot, so a new capture can start
// there, each kept until its picture or its failure is on a card.
std::set<std::unique_ptr<CaptureSession>, base::UniquePtrComparator>&
Rendering() {
  static base::NoDestructor<
      std::set<std::unique_ptr<CaptureSession>, base::UniquePtrComparator>>
      rendering;
  return *rendering;
}

// One capture of one page: its overlay and bar, and the in-process DevTools
// connection that finds elements and renders beyond the window's edges.
class CaptureSession final : public Capturer,
                             public content::DevToolsAgentHostClient,
                             public content::WebContentsObserver,
                             public views::WidgetObserver,
                             public views::ViewObserver,
                             public gfx::AnimationDelegate {
 public:
  using Reply = base::OnceCallback<void(std::optional<base::DictValue>)>;
  using RenderReply = base::OnceCallback<void(crdtp::Binary)>;
  using PendingReply = std::variant<Reply, RenderReply>;

  // `pop_out`: capture to pop out (ToggleAuxPopOut).
  CaptureSession(BrowserView& browser, content::WebContents& page, bool pop_out)
      : content::WebContentsObserver(&page),
        browser_widget_(browser.GetWidget()),
        corner_(browser.IsFullscreen() ? 0 : frame_metrics::CardRadius()),
        pop_out_(pop_out) {
    browser_observation_.Observe(browser_widget_);
    if (views::View* container = browser.contents_container())
      container_observation_.Observe(container);
  }

  ~CaptureSession() override {
    Release();
    if (host_) host_->DetachClient(this);
    bar_.reset();
    overlay_.reset();
  }

  bool ending() const { return ending_; }
  bool pop_out() const { return pop_out_; }

  base::WeakPtr<CaptureSession> GetWeakPtr() {
    return weak_factory_.GetWeakPtr();
  }

  // A press that began on the page and is travelling (PressFollower): the
  // overlay takes its drag from `press`, now at `at`.
  void FollowDrag(const gfx::Point& press, const gfx::Point& at) {
    if (ending_) return;
    overlay_view_->Press(press);
    overlay_view_->DragTo(at);
  }
  void FollowTo(const gfx::Point& at) {
    if (!ending_) overlay_view_->DragTo(at);
  }
  void FollowRelease() {
    if (!ending_) overlay_view_->Release();
  }

  void Start() {
    host_ = content::DevToolsAgentHost::GetOrCreateFor(web_contents());
    if (!host_->AttachClient(this)) host_ = nullptr;

    views::Widget::InitParams params(
        views::Widget::InitParams::CLIENT_OWNS_WIDGET,
        views::Widget::InitParams::TYPE_POPUP);
    params.parent = browser_widget_->GetNativeView();
    params.bounds = web_contents()->GetContainerBounds();
    params.activatable = views::Widget::InitParams::Activatable::kYes;
    params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
    params.shadow_type = views::Widget::InitParams::ShadowType::kNone;
    params.rounded_corners = gfx::RoundedCornersF(corner_);
    params.animation_enabled = false;
    params.name = "AuxCapture";
    overlay_ = std::make_unique<ThemeCopyingWidget>(browser_widget_);
    overlay_->Init(std::move(params));
    overlay_->SetColorModeOverride(browser_widget_->GetColorMode());
    overlay_view_ =
        overlay_->SetContentsView(std::make_unique<Overlay>(*this, pop_out_));
    overlay_observation_.Observe(overlay_.get());

    auto bar = std::make_unique<Bar>(
        base::BindRepeating(&CaptureSession::CaptureVisible,
                            base::Unretained(this)),
        base::BindRepeating(&CaptureSession::CaptureFullPage,
                            base::Unretained(this)),
        !!host_, pop_out_,
        base::BindRepeating(&CaptureSession::Cancel, base::Unretained(this)));
    views::Widget::InitParams bar_params(
        views::Widget::InitParams::CLIENT_OWNS_WIDGET,
        views::Widget::InitParams::TYPE_POPUP);
    bar_params.parent = overlay_->GetNativeView();
    bar_params.bounds = BarBounds(bar->GetPreferredSize());
    bar_params.activatable = views::Widget::InitParams::Activatable::kNo;
    bar_params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
    bar_params.shadow_type = views::Widget::InitParams::ShadowType::kDrop;
    bar_params.rounded_corners = gfx::RoundedCornersF(BarRadius());
    bar_params.glass_pane = true;
    bar_params.animation_enabled = false;
    bar_params.name = "AuxCaptureBar";
    bar_ = std::make_unique<ThemeCopyingWidget>(browser_widget_);
    bar_->Init(std::move(bar_params));
    bar_->SetColorModeOverride(browser_widget_->GetColorMode());
    bar_->SetContentsView(std::move(bar));

    // Any press in the app outside the overlay and its bar puts capture
    // away, and still does what it was for. The menu bar's presses have no
    // window: its Take Screenshot puts capture away by itself.
    outside_press_ = std::make_unique<MouseDownMonitor>(base::BindRepeating(
        [](CaptureSession* session, gfx::NativeWindow window,
           const gfx::Point&) {
          if (session->table_menu_) return;
          if (window && window != session->overlay_->GetNativeWindow() &&
              window != session->bar_->GetNativeWindow()) {
            session->Cancel();
          }
        },
        base::Unretained(this)));

    fades_ = gfx::Animation::ShouldRenderRichAnimation();
    fade_.SetSlideDuration(kFade);
    bar_fade_.SetSlideDuration(kFade);
    clock_.emplace(*overlay_view_, std::initializer_list<raw_ref<gfx::Animation>>{raw_ref<gfx::Animation>(fade_), raw_ref<gfx::Animation>(bar_fade_)});
    bar_fade_.Reset(1);
    if (fades_) {
      overlay_->SetOpacity(0);
      bar_->SetOpacity(0);
    }
    overlay_->Show();
    bar_->ShowInactive();
    overlay_view_->RequestFocus();
    if (fades_) {
      fade_.SetTweenType(gfx::Tween::EASE_OUT);
      fade_.Show();
    }
    overlay_view_->GetViewAccessibility().AnnouncePolitely(
        l10n_util::GetStringUTF16(IDS_AUX_CAPTURE_ACCESSIBLE));

    // Where the pointer already is, once the page can say what is there.
    const gfx::Point cursor = display::Screen::Get()->GetCursorScreenPoint() -
                              overlay_->GetWindowBoundsInScreen().OffsetFromOrigin();
    if (overlay_view_->GetLocalBounds().Contains(cursor)) pointer_ = cursor;
    if (host_) {
      Send("Page.getFrameTree", base::DictValue(),
           base::BindOnce(&CaptureSession::FrameFound,
                          weak_factory_.GetWeakPtr()));
    }
  }

  // Capturer:
  void Cancel() override { End(); }

  void Hover(const gfx::Point& point) override {
    pointer_ = point;
    if (table_menu_) return;
    Query({.kind = QueryKind::kAt, .scale = Scale(), .point = point});
  }

  void Climb(bool up) override {
    if (!overlay_view_->hover()) return;
    Query({.kind = up ? QueryKind::kUp : QueryKind::kDown, .scale = Scale()});
  }

  void Scrolled(const blink::WebMouseWheelEvent& event) override {
    if (content::RenderWidgetHostView* view =
            web_contents()->GetRenderWidgetHostView()) {
      view->GetRenderWidgetHost()->ForwardWheelEvent(event);
    }
    // What is under the pointer changes as the page moves.
    if (pointer_) {
      Hover(*pointer_);
      settle_.Start(FROM_HERE, kSettle,
                    base::BindOnce(&CaptureSession::Hover,
                                   base::Unretained(this), *pointer_));
    }
  }

  // The bar steps out of the way of a drag and comes back if it is let go
  // empty, fading as capture itself comes and goes.
  void DragStarted() override {
    next_query_.reset();
    if (!fades_) {
      bar_->Hide();
      return;
    }
    bar_fade_.SetTweenType(gfx::Tween::EASE_IN);
    bar_fade_.Hide();
  }
  void DragCanceled() override {
    bar_->ShowInactive();
    if (!fades_) return;
    bar_fade_.SetTweenType(gfx::Tween::EASE_OUT);
    bar_fade_.Show();
  }

  void CaptureArea(const gfx::Rect& area) override {
    if (pop_out_) return PopOut(area);
    gfx::Rect rect = area;
    rect.Intersect(overlay_view_->GetLocalBounds());
    if (!rect.IsEmpty()) CaptureRect(rect);
  }

  // The hovered element, all of it: from the window's pixels when it is all
  // in view, rendered by the page when it reaches past the window.
  void CaptureElement() override {
    if (pop_out_) return PopOut(std::nullopt);
    if (holding_) return;
    const std::optional<Box>& box = overlay_view_->hover();
    if (!box) {
      CaptureVisible();
      return;
    }
    Hold(*box, base::BindOnce(&CaptureSession::CaptureHeld,
                              weak_factory_.GetWeakPtr(), *box));
  }

  // The element `box` outlines, named for the card's Pop out (`node`; none,
  // and the card has no Pop out, if it left the page).
  void CaptureHeld(const Box& box, std::optional<int> node) {
    if (box.is_table && context_ && host_) {
      ReadTable(box.ref,
                base::BindOnce(&CaptureSession::CaptureWithTable,
                               weak_factory_.GetWeakPtr(), box, node));
      return;
    }
    CaptureWithTable(box, node, std::nullopt);
  }

  void CaptureWithTable(const Box& box,
                        std::optional<int> node,
                        std::optional<smart_copy::Table> table) {
    std::optional<PopOutTarget> element;
    if (node) {
      element = PopOutTarget{PopOutTarget::Kind::kElement, box.clip, node};
    }
    gfx::RectF in_view(overlay_view_->GetLocalBounds());
    in_view.Outset(1);
    if (in_view.Contains(box.view) || !host_) {
      gfx::Rect rect = gfx::ToEnclosingRect(box.view);
      rect.Intersect(overlay_view_->GetLocalBounds());
      if (!rect.IsEmpty()) CaptureRect(rect, element, std::move(table));
      return;
    }
    CaptureRendered(base::DictValue().Set(
                        "clip", base::DictValue()
                                    .Set("x", box.clip.x())
                                    .Set("y", box.clip.y())
                                    .Set("width", box.clip.width())
                                    .Set("height", box.clip.height())
                                    .Set("scale", 1)),
                    element, std::move(table));
  }

  void CaptureVisible() override {
    if (pop_out_) return PopOut(overlay_view_->GetLocalBounds());
    CaptureRect(overlay_view_->GetLocalBounds());
  }

  void CaptureFullPage() override {
    if (host_ && !pop_out_) CaptureRendered(base::DictValue());
  }

  // What is outlined lifts into a pop-out (aux_element_popout.h), and
  // capture goes: an area as it is, an element as the very one outlined.
  void PopOut(const std::optional<gfx::Rect>& area) override {
    if (capturing_ || ending_ || holding_) return;
    if (!area) {
      if (const std::optional<Box>& box = overlay_view_->hover()) {
        Hold(*box, base::BindOnce(&CaptureSession::PopOutHeld,
                                  weak_factory_.GetWeakPtr(), *box));
      }
      return;
    }
    gfx::Rect rect = *area;
    rect.Intersect(overlay_view_->GetLocalBounds());
    if (rect.IsEmpty()) return;
    PopOutAux(*web_contents(),
              PopOutTarget{PopOutTarget::Kind::kArea, gfx::RectF(rect)});
    End();
  }

  void PopOutHeld(const Box& box, std::optional<int> node) {
    if (!node) {
      overlay_view_->SetHover(std::nullopt);
      if (pointer_) Hover(*pointer_);
      return;
    }
    PopOutAux(*web_contents(),
              PopOutTarget{PopOutTarget::Kind::kElement, box.clip, node});
    End();
  }

  class TableMenu final : public ui::SimpleMenuModel::Delegate {
   public:
    enum Command { kMarkdown = 1, kCsv, kJson };
    TableMenu(base::WeakPtr<CaptureSession> session, int ref)
        : session_(std::move(session)), ref_(ref) {
      model_.AddTitleWithStringId(IDS_AUX_COPY_TABLE_AS);
      model_.AddItemWithStringId(kMarkdown, IDS_AUX_COPY_TABLE_MARKDOWN);
      model_.AddItemWithStringId(kCsv, IDS_AUX_COPY_TABLE_CSV);
      model_.AddItemWithStringId(kJson, IDS_AUX_COPY_TABLE_JSON);
    }

    void Run(views::Widget* widget, const gfx::Point& screen_point) {
      runner_ = std::make_unique<views::MenuRunner>(
          &model_,
          views::MenuRunner::CONTEXT_MENU | views::MenuRunner::HAS_MNEMONICS,
          base::BindRepeating(&TableMenu::Closed, base::Unretained(this)));
      runner_->RunMenuAt(widget, nullptr, gfx::Rect(screen_point, gfx::Size()),
                         views::MenuAnchorPosition::kTopLeft,
                         ui::mojom::MenuSourceType::kMouse);
    }

    void ExecuteCommand(int command, int) override {
      if (!session_) return;
      using Format = smart_copy::TableFormat;
      const Format format = command == kCsv    ? Format::kCsv
                            : command == kJson ? Format::kJson
                                               : Format::kMarkdown;
      // Post out of the menu runner's dispatch stack before ending capture.
      base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(&CaptureSession::CopyTableRef, session_,
                                    ref_, format));
    }

   private:
    void Closed() {
      if (!session_) return;
      base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
          FROM_HERE, base::BindOnce(
                         [](base::WeakPtr<CaptureSession> session) {
                           if (!session) return;
                           session->table_menu_.reset();
                           session->ActivationSettled();
                         },
                         session_));
    }

    base::WeakPtr<CaptureSession> session_;
    const int ref_;
    ui::SimpleMenuModel model_{this};
    std::unique_ptr<views::MenuRunner> runner_;
  };

  void OpenTableMenu(const gfx::Point& screen_point) override {
    if (pop_out_ || capturing_ || ending_ || holding_ || table_menu_ ||
        !overlay_) {
      return;
    }
    const std::optional<Box>& box = overlay_view_->hover();
    if (!box || !box->is_table) return;
    table_menu_ =
        std::make_unique<TableMenu>(weak_factory_.GetWeakPtr(), box->ref);
    table_menu_->Run(overlay_.get(), screen_point);
  }

  void CopyTable(smart_copy::TableFormat format) override {
    if (pop_out_ || capturing_ || ending_ || holding_) return;
    const std::optional<Box>& box = overlay_view_->hover();
    if (!box || !box->is_table) return;
    CopyTableRef(box->ref, format);
  }

  void CopyTableRef(int ref, smart_copy::TableFormat format) {
    if (pop_out_ || capturing_ || ending_ || holding_) return;
    ReadTable(ref, base::BindOnce(&CaptureSession::CopyTableRead,
                                  weak_factory_.GetWeakPtr(), format));
  }

  void CopyTableRead(smart_copy::TableFormat format,
                     std::optional<smart_copy::Table> table) {
    if (!table) {
      overlay_view_->SetHover(std::nullopt);
      if (pointer_) Hover(*pointer_);
      if (!overlay_->IsActive()) ActivationSettled();
      return;
    }
    BrowserView* view = browser_widget_
                            ? BrowserView::GetBrowserViewForNativeWindow(
                                  browser_widget_->GetNativeWindow())
                            : nullptr;
    CopyParsedTable(view ? view->browser() : nullptr, *table, format);
    End();
  }

  // Ends capture: fades away when put away, at once when it took a picture.
  // One rendering goes on to its card whatever happens to the window or the
  // page meanwhile (Rendered).
  void End() {
    if (ending_ || rendering_) return;
    ending_ = true;
    Release();
    if (!capturing_ && fades_ && overlay_->IsVisible()) {
      fade_.SetTweenType(gfx::Tween::EASE_IN);
      fade_.Hide();
      return;
    }
    Destroy();
  }

  // Lets go of the session's map entry; it is deleted on a fresh task, out of
  // whatever call it is in.
  void Destroy() {
    auto& sessions = Sessions();
    auto it = sessions.find(browser_widget_);
    if (it == sessions.end() || it->second.get() != this) return;
    if (overlay_) overlay_->Hide();
    if (bar_) bar_->Hide();
    std::unique_ptr<CaptureSession> self = std::move(it->second);
    sessions.erase(it);
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(
        FROM_HERE, std::move(self));
  }

 private:
  enum class QueryKind { kAt, kUp, kDown };
  struct ElementQuery {
    QueryKind kind;
    float scale;
    gfx::Point point = {};
  };

  float Scale() const {
    content::RenderWidgetHostView* view =
        web_contents() ? web_contents()->GetRenderWidgetHostView() : nullptr;
    return view ? view->GetDeviceScaleFactor() : 1.f;
  }

  gfx::Rect BarBounds(const gfx::Size& size) const {
    const gfx::Rect page = overlay_ ? overlay_->GetWindowBoundsInScreen()
                                    : web_contents()->GetContainerBounds();
    const int width = std::min(size.width(), page.width() - 2 * kBarTop);
    return gfx::Rect(page.x() + (page.width() - width) / 2, page.y() + kBarTop,
                     width, size.height());
  }

  // Follows the page as the window or the chrome around it changes.
  void Place() {
    if (ending_ || !overlay_) return;
    if (!web_contents()) {
      End();
      return;
    }
    const gfx::Rect page = web_contents()->GetContainerBounds();
    if (page.IsEmpty()) {
      End();
      return;
    }
    if (page == overlay_->GetWindowBoundsInScreen()) return;
    overlay_->SetBounds(page);
    bar_->SetBounds(BarBounds(bar_->GetContentsView()->GetPreferredSize()));
    overlay_view_->SetHover(std::nullopt);
  }

  // Hides the overlay for the picture; the window shows the page alone.
  void BeginCapturing() {
    capturing_ = true;
    next_query_.reset();
    settle_.Stop();
    // A press elsewhere no longer stops what was asked for.
    outside_press_.reset();
    overlay_->Hide();
    bar_->Hide();
  }

  // The window's own pixels, at the screen's scale; `pop_out` is the element
  // they show, for the card.
  void CaptureRect(const gfx::Rect& rect,
                   std::optional<PopOutTarget> pop_out = std::nullopt,
                   std::optional<smart_copy::Table> table = std::nullopt) {
    if (capturing_ || ending_ || holding_) return;
    content::RenderWidgetHostView* view =
        web_contents()->GetRenderWidgetHostView();
    BeginCapturing();
    if (!view) {
      ShowCard(web_contents()->GetWeakPtr(), std::nullopt, std::nullopt,
               CapturedPicture());
    } else {
      CopyRect(*view, rect, base::BindOnce(&ShowCard, web_contents()->GetWeakPtr(),
                                           pop_out, std::move(table)));
    }
    End();
  }

  // Rendered by the page beyond the window's edges: the whole page, or a
  // `clip` of it (the element `pop_out`). The session waits for the picture;
  // the overlay is gone and the window is free for another capture.
  void CaptureRendered(base::DictValue params,
                       std::optional<PopOutTarget> pop_out = std::nullopt,
                       std::optional<smart_copy::Table> table = std::nullopt) {
    if (capturing_ || ending_ || holding_ || !host_) return;
    BeginCapturing();
    rendering_ = true;
    Release();
    auto& sessions = Sessions();
    if (auto it = sessions.find(browser_widget_);
        it != sessions.end() && it->second.get() == this) {
      Rendering().insert(std::move(it->second));
      sessions.erase(it);
    }
    // The window may close before the picture comes; the page may move to
    // another one.
    browser_widget_ = nullptr;
    params.Set("format", "png");
    params.Set("fromSurface", true);
    params.Set("captureBeyondViewport", true);
    render_timeout_.Start(
        FROM_HERE, kRenderTimeout,
        base::BindOnce(&CaptureSession::Rendered, base::Unretained(this), 1.f,
                       std::nullopt, std::nullopt, crdtp::Binary()));
    Send("Page.captureScreenshot", std::move(params),
         base::BindOnce(&CaptureSession::Rendered, weak_factory_.GetWeakPtr(),
                        Scale(), pop_out, std::move(table)));
  }

  // The picture, or its failure, on a card over the page wherever it is now;
  // then the session goes. Nothing shows for a page that went (Finished).
  void Rendered(float scale,
                std::optional<PopOutTarget> pop_out,
                std::optional<smart_copy::Table> table,
                crdtp::Binary data) {
    if (!rendering_) return;
    rendering_ = false;
    render_timeout_.Stop();
    replies_.clear();
    base::WeakPtr<content::WebContents> page =
        web_contents() ? web_contents()->GetWeakPtr() : nullptr;
    if (data.size() == 0) {
      ShowCard(page, std::nullopt, std::nullopt, CapturedPicture());
    } else {
      base::ThreadPool::PostTaskAndReplyWithResult(
          FROM_HERE, {base::TaskPriority::USER_BLOCKING},
          base::BindOnce(&PictureFromProtocolPng, std::move(data), scale),
          base::BindOnce(&ShowCard, page, pop_out, std::move(table)));
    }
    Finished();
  }

  // A rendering session lets go of itself, on a fresh task.
  void Finished() {
    auto& rendering = Rendering();
    auto it = rendering.find(this);
    if (it == rendering.end()) return;
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(
        FROM_HERE, std::move(rendering.extract(it).value()));
  }

  // The page's frame, a world of Aux's own in it, and the element finder in
  // that world, out of the page's sight.
  void FrameFound(std::optional<base::DictValue> result) {
    const std::string* frame =
        result ? result->FindStringByDottedPath("frameTree.frame.id") : nullptr;
    if (!frame) return;
    Send("Page.createIsolatedWorld",
         base::DictValue().Set("frameId", *frame).Set("worldName",
                                                      "Aux Capture"),
         base::BindOnce(&CaptureSession::WorldMade,
                        weak_factory_.GetWeakPtr()));
  }
  void WorldMade(std::optional<base::DictValue> result) {
    const std::optional<int> context =
        result ? result->FindInt("executionContextId") : std::nullopt;
    if (!context) return;
    Send("Runtime.evaluate",
         base::DictValue()
             .Set("expression", kElementScript)
             .Set("contextId", *context)
             .Set("silent", true),
         base::BindOnce(&CaptureSession::FinderReady,
                        weak_factory_.GetWeakPtr(), *context));
  }
  void FinderReady(int context, std::optional<base::DictValue> result) {
    if (!result || result->Find("exceptionDetails")) return;
    context_ = context;
    if (pointer_ && !capturing_) Hover(*pointer_);
  }

  // The element `box` outlines, by its DevTools node, for `then`; nothing if
  // it left the page. The outline holds still meanwhile, and a capture or
  // pop-out waits on it (holding_).
  void Hold(const Box& box,
            base::OnceCallback<void(std::optional<int>)> then) {
    if (!context_ || !host_) {
      std::move(then).Run(std::nullopt);
      return;
    }
    holding_ = true;
    settle_.Stop();
    next_query_.reset();
    Send("Runtime.evaluate",
         base::DictValue()
             .Set("expression",
                  base::StrCat({"globalThis.__auxCapture.held(",
                                base::NumberToString(box.ref), ")"}))
             .Set("contextId", *context_)
             .Set("silent", true),
         base::BindOnce(&CaptureSession::Holding, weak_factory_.GetWeakPtr(),
                        std::move(then)));
  }
  void ReadTable(
      int ref,
      base::OnceCallback<void(std::optional<smart_copy::Table>)> then) {
    if (!context_ || !host_) {
      std::move(then).Run(std::nullopt);
      return;
    }
    holding_ = true;
    settle_.Stop();
    next_query_.reset();
    Send("Runtime.evaluate",
         base::DictValue()
             .Set("expression",
                  base::StrCat({"globalThis.__auxCapture.table(",
                                base::NumberToString(ref), ")"}))
             .Set("contextId", *context_)
             .Set("returnByValue", true)
             .Set("silent", true),
         base::BindOnce(&CaptureSession::TableRead, weak_factory_.GetWeakPtr(),
                        std::move(then)));
  }
  void TableRead(
      base::OnceCallback<void(std::optional<smart_copy::Table>)> then,
      std::optional<base::DictValue> result) {
    holding_ = false;
    if (capturing_ || ending_) return;
    const std::string* json =
        result && !result->Find("exceptionDetails")
            ? result->FindStringByDottedPath("result.value")
            : nullptr;
    smart_copy::PageCopy copy =
        json ? smart_copy::ParsePageCopy(*json) : smart_copy::PageCopy();
    std::move(then).Run(
        copy.kind == smart_copy::PageCopy::Kind::kTable
            ? std::optional<smart_copy::Table>(std::move(copy.table))
            : std::nullopt);
  }
  void Holding(base::OnceCallback<void(std::optional<int>)> then,
               std::optional<base::DictValue> result) {
    const std::string* object =
        result ? result->FindStringByDottedPath("result.objectId") : nullptr;
    if (!object) return Held(std::move(then), std::nullopt);
    Send("DOM.describeNode", base::DictValue().Set("objectId", *object),
         base::BindOnce(&CaptureSession::Held, weak_factory_.GetWeakPtr(),
                        std::move(then)));
    Send("Runtime.releaseObject", base::DictValue().Set("objectId", *object),
         Reply(base::DoNothing()));
  }
  void Held(base::OnceCallback<void(std::optional<int>)> then,
            std::optional<base::DictValue> result) {
    holding_ = false;
    if (capturing_ || ending_) return;
    std::move(then).Run(result ? result->FindIntByDottedPath(
                                     "node.backendNodeId")
                               : std::nullopt);
  }

  // Asks the finder; one question at a time, the latest one waiting.
  void Query(ElementQuery query) {
    if (!context_ || capturing_ || ending_ || holding_) return;
    if (query_in_flight_) {
      next_query_ = query;
      return;
    }
    const std::string scale = base::NumberToString(query.scale);
    std::string expression;
    if (query.kind == QueryKind::kAt) {
      expression = base::StrCat({"globalThis.__auxCapture.at(",
                                 base::NumberToString(query.point.x()), ",",
                                 base::NumberToString(query.point.y()), ",",
                                 scale, ")"});
    } else {
      expression = base::StrCat({"globalThis.__auxCapture.",
                                 query.kind == QueryKind::kUp ? "up(" : "down(",
                                 scale, ")"});
    }
    query_in_flight_ = true;
    Send("Runtime.evaluate",
         base::DictValue()
             .Set("expression", std::move(expression))
             .Set("contextId", *context_)
             .Set("returnByValue", true)
             .Set("silent", true),
         base::BindOnce(&CaptureSession::Answered, weak_factory_.GetWeakPtr()));
  }
  void Answered(std::optional<base::DictValue> result) {
    query_in_flight_ = false;
    if (result && !result->Find("exceptionDetails") && !capturing_) {
      overlay_view_->SetHover(
          BoxFrom(result->FindDictByDottedPath("result.value")));
    }
    if (next_query_) {
      const ElementQuery next = *next_query_;
      next_query_.reset();
      Query(next);
    }
  }

  void Send(std::string_view method, base::DictValue params, PendingReply reply) {
    if (!host_) {
      FailReply(std::move(reply));
      return;
    }
    const int id = ++last_id_;
    replies_.emplace(id, std::move(reply));
    std::vector<uint8_t> message;
    crdtp::ContainerSerializer command(&message,
                                       crdtp::cbor::EncodeIndefiniteLengthMapStart());
    command.AddField(crdtp::MakeSpan("id"), id);
    command.AddField(crdtp::MakeSpan("method"), std::string(method));
    command.AddField(crdtp::MakeSpan("params"), params);
    command.EncodeStop();
    host_->DispatchProtocolMessage(this, message);
  }

  static void FailReply(PendingReply reply) {
    std::visit([](auto&& callback) { std::move(callback).Run({}); },
               std::move(reply));
  }

  void Received(int id, std::optional<base::DictValue> result) {
    auto it = replies_.find(id);
    if (it == replies_.end()) return;
    Reply reply = std::get<Reply>(std::move(it->second));
    replies_.erase(it);
    std::move(reply).Run(std::move(result));
  }

  // Stops listening to everything but the replies a capture waits for.
  void Release() {
    table_menu_.reset();
    settle_.Stop();
    outside_press_.reset();
    browser_observation_.Reset();
    overlay_observation_.Reset();
    container_observation_.Reset();
    if (!capturing_) replies_.clear();
  }

  // content::DevToolsAgentHostClient:
  bool UsesBinaryProtocol() override { return true; }

  void DispatchProtocolMessage(content::DevToolsAgentHost*,
                               base::span<const uint8_t> message) override {
    crdtp::DeserializerState state(nullptr, crdtp::SpanFrom(message));
    ProtocolReply response;
    if (!ProtocolReply::Deserialize(&state, &response)) return;
    auto it = replies_.find(response.id);
    if (it == replies_.end()) return;
    if (auto* render_reply = std::get_if<RenderReply>(&it->second)) {
      auto reply = std::move(*render_reply);
      replies_.erase(it);
      // The transport's span is borrowed. Binary owns the single copy of
      // the compact PNG payload needed by the worker after this call returns.
      std::move(reply).Run(ReadScreenshot(response));
      return;
    }
    if (!response.result || response.error) {
      Received(response.id, std::nullopt);
    } else if (message.size() < kParseInline) {
      Received(response.id, ReadDictionary(response.result->MakeDeserializer()));
    } else {
      base::ThreadPool::PostTaskAndReplyWithResult(
          FROM_HERE, {base::TaskPriority::USER_BLOCKING},
          base::BindOnce(&ReadOwnedResult, response.result->Serialize()),
          base::BindOnce(&CaptureSession::Received, weak_factory_.GetWeakPtr(),
                         response.id));
    }
  }
  void AgentHostClosed(content::DevToolsAgentHost*) override {
    host_ = nullptr;
    context_.reset();
    // Whatever waited for the page waits no longer.
    auto replies = std::move(replies_);
    replies_.clear();
    for (auto& [id, reply] : replies) FailReply(std::move(reply));
  }

  // content::WebContentsObserver: the page went, or isn't the one shown.
  void PrimaryPageChanged(content::Page&) override { End(); }
  void OnVisibilityChanged(content::Visibility visibility) override {
    if (visibility != content::Visibility::VISIBLE && !capturing_) End();
  }
  void PrimaryMainFrameRenderProcessGone(base::TerminationStatus) override {
    if (rendering_) {
      return Rendered(1.f, std::nullopt, std::nullopt, crdtp::Binary());
    }
    End();
  }
  // A page gone takes its card with it: there is nothing left to show it on.
  void WebContentsDestroyed() override {
    Observe(nullptr);
    if (rendering_) {
      rendering_ = false;
      return Finished();
    }
    End();
    Destroy();
  }

  // views::WidgetObserver:
  void OnWidgetBoundsChanged(views::Widget* widget, const gfx::Rect&) override {
    if (widget == browser_widget_) Place();
  }
  void OnWidgetDestroying(views::Widget* widget) override {
    if (widget == browser_widget_) browser_observation_.Reset();
    if (widget == overlay_.get()) overlay_observation_.Reset();
    End();
  }
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override {
    if (widget != overlay_.get() || active) return;
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&CaptureSession::ActivationSettled,
                                  weak_factory_.GetWeakPtr()));
  }
  // Keys stay with capture while its window is in front: the browser window
  // takes them back as a popup over it closes (the site panel whose tile
  // started capture), and capture takes them again. Another window or app
  // in front puts capture away.
  void ActivationSettled() {
    if (ending_ || capturing_ || holding_ || table_menu_ ||
        overlay_->IsActive()) {
      return;
    }
    if (browser_widget_ && browser_widget_->IsActive()) {
      overlay_->Activate();
      overlay_view_->RequestFocus();
      return;
    }
    End();
  }

  // views::ViewObserver: the page area moved within the window.
  void OnViewBoundsChanged(views::View*) override { Place(); }
  void OnViewIsDeleting(views::View*) override {
    container_observation_.Reset();
    End();
  }

  // gfx::AnimationDelegate: capture's fade in and out, and the bar's own
  // around a drag.
  void AnimationProgressed(const gfx::Animation*) override {
    const float opacity = static_cast<float>(fade_.GetCurrentValue());
    overlay_->SetOpacity(opacity);
    bar_->SetOpacity(opacity * static_cast<float>(bar_fade_.GetCurrentValue()));
  }
  void AnimationEnded(const gfx::Animation* animation) override {
    AnimationProgressed(animation);
    if (animation == &bar_fade_) {
      // Faded out, it takes no presses either.
      if (bar_fade_.GetCurrentValue() == 0) bar_->Hide();
      return;
    }
    if (ending_) Destroy();
  }
  void AnimationCanceled(const gfx::Animation* animation) override {
    AnimationEnded(animation);
  }

  // Null once rendering, out of the window's slot (CaptureRendered).
  raw_ptr<views::Widget> browser_widget_;
  const int corner_;
  scoped_refptr<content::DevToolsAgentHost> host_;
  std::unique_ptr<views::Widget> overlay_;
  std::unique_ptr<views::Widget> bar_;
  raw_ptr<Overlay> overlay_view_ = nullptr;
  std::unique_ptr<TableMenu> table_menu_;
  std::unique_ptr<MouseDownMonitor> outside_press_;
  int last_id_ = 0;
  std::map<int, PendingReply> replies_;
  std::optional<int> context_;
  bool query_in_flight_ = false;
  std::optional<ElementQuery> next_query_;
  std::optional<gfx::Point> pointer_;
  bool capturing_ = false;
  // The element to take is being named (Hold).
  bool holding_ = false;
  bool rendering_ = false;
  bool ending_ = false;
  const bool pop_out_;
  bool fades_ = false;
  gfx::SlideAnimation fade_{this};
  gfx::SlideAnimation bar_fade_{this};
  std::optional<aux::DisplayClock> clock_;
  base::OneShotTimer settle_;
  base::OneShotTimer render_timeout_;
  base::ScopedObservation<views::Widget, views::WidgetObserver>
      browser_observation_{this};
  base::ScopedObservation<views::Widget, views::WidgetObserver>
      overlay_observation_{this};
  base::ScopedObservation<views::View, views::ViewObserver>
      container_observation_{this};
  base::WeakPtrFactory<CaptureSession> weak_factory_{this};
};

CaptureSession* ActiveSession(const views::Widget* browser_widget) {
  auto& sessions = Sessions();
  auto it = sessions.find(browser_widget);
  return it != sessions.end() && !it->second->ending() ? it->second.get()
                                                        : nullptr;
}

// Pop Out switched on in Settings › Experiments: off, no picker starts for a
// pop-out (one under way still puts itself away).
bool PopOutOn(content::WebContents& page) {
  return experiments::IsOn(Profile::FromBrowserContext(page.GetBrowserContext()),
                           experiments::Experiment::kPopOutSmartCopy);
}

// Capture over `page`, in its window, started, to pop out or not; one already
// on over it for the same stays, one over the window's other page or for the
// other goes.
CaptureSession* Begin(content::WebContents& page, bool pop_out) {
  tabs::TabInterface* tab = tabs::TabInterface::MaybeGetFromContents(&page);
  BrowserView* view =
      tab ? BrowserView::GetBrowserViewForBrowser(
                tab->GetBrowserWindowInterface())
          : nullptr;
  views::Widget* widget = view ? view->GetWidget() : nullptr;
  if (!widget) return nullptr;
  if (CaptureSession* active = ActiveSession(widget)) {
    if (active->web_contents() == &page && active->pop_out() == pop_out)
      return active;
    active->End();
  }
  if (!Capturable(&page)) return nullptr;
  // One still fading away goes at once.
  if (auto it = Sessions().find(widget); it != Sessions().end())
    it->second->Destroy();
  CloseAuxCaptureCard(page);
  auto session = std::make_unique<CaptureSession>(*view, page, pop_out);
  CaptureSession* started = session.get();
  Sessions().emplace(widget, std::move(session));
  started->Start();
  return started;
}

// A ⇧⌘ press on the page, followed through the page's own input until the
// button comes up. Capture's overlay is a window of its own, but a press
// stays with the view it began in: once it travels with ⇧⌘ still held, its
// drag is taken from the page and handed to the overlay, and the page's own
// press is cancelled (pointercancel, lostpointercapture, :active cleared;
// never a mouseup, which would be a ⇧⌘-click). The press is the browser's
// own record of the one the page holds, so the page can't choose where the
// drag begins. Capture starts on a fresh task, out of the page's input
// dispatch.
class PressFollower final : public content::WebContentsObserver,
                            public content::RenderWidgetHostObserver {
 public:
  PressFollower(content::WebContents& page,
                content::RenderWidgetHost& host,
                const gfx::Point& press)
      : content::WebContentsObserver(&page), host_(&host), press_(press) {
    host_observation_.Observe(&host);
    host.AddMouseEventCallback(follow_);
  }
  PressFollower(const PressFollower&) = delete;
  PressFollower& operator=(const PressFollower&) = delete;
  ~PressFollower() override {
    if (host_) host_->RemoveMouseEventCallback(follow_);
  }

 private:
  // Every mouse event for the page's view; true takes it from the page.
  bool Follow(const blink::WebMouseEvent& event) {
    if (done_) return false;
    const gfx::Point at = gfx::ToRoundedPoint(event.PositionInWidget());
    switch (event.GetType()) {
      case blink::WebInputEvent::Type::kMouseMove:
        // Let go before the press was followed: it was the page's.
        if (!(event.GetModifiers() & blink::WebInputEvent::kLeftButtonDown))
          break;
        if (!travelling_) {
          if ((at - press_).Length() < kPressSlop) return false;
          // Only a ⇧⌘ drag: any other is the page's.
          constexpr int kKeys = blink::WebInputEvent::kShiftKey |
                                blink::WebInputEvent::kMetaKey;
          if ((event.GetModifiers() & kKeys) != kKeys) break;
          travelling_ = true;
          if (host_) host_->CancelMousePress();
        }
        Post(base::BindOnce(&PressFollower::MoveTo,
                            weak_factory_.GetWeakPtr(), at));
        return true;
      case blink::WebInputEvent::Type::kMouseUp:
        if (!travelling_) break;
        Post(base::BindOnce(&PressFollower::LetGo,
                            weak_factory_.GetWeakPtr()));
        done_ = true;
        return true;
      case blink::WebInputEvent::Type::kMouseDown:
        break;
      default:
        return travelling_;
    }
    Forget();
    return false;
  }

  void MoveTo(const gfx::Point& at) {
    if (began_) {
      if (session_) session_->FollowTo(at);
      return;
    }
    began_ = true;
    if (CaptureSession* session =
            web_contents() ? Begin(*web_contents(), /*pop_out=*/false)
                           : nullptr) {
      session_ = session->GetWeakPtr();
      session->FollowDrag(press_, at);
    }
  }

  void LetGo() {
    if (session_) session_->FollowRelease();
    Forget();
  }

  void Post(base::OnceClosure task) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
                                                             std::move(task));
  }

  // Lets go of the page's input; the follower goes on a fresh task, out of
  // the callback list it is in.
  void Forget();

  // content::WebContentsObserver:
  void PrimaryPageChanged(content::Page&) override { Forget(); }
  void WebContentsDestroyed() override {
    Observe(nullptr);
    Forget();
  }

  // content::RenderWidgetHostObserver:
  void RenderWidgetHostDestroyed(content::RenderWidgetHost* host) override {
    host_observation_.Reset();
    host_->RemoveMouseEventCallback(follow_);
    host_ = nullptr;
    Forget();
  }

  raw_ptr<content::RenderWidgetHost> host_;
  const gfx::Point press_;
  bool travelling_ = false;
  bool began_ = false;
  bool done_ = false;
  base::WeakPtr<CaptureSession> session_;
  const content::RenderWidgetHost::MouseEventCallback follow_ =
      base::BindRepeating(&PressFollower::Follow, base::Unretained(this));
  base::ScopedObservation<content::RenderWidgetHost,
                          content::RenderWidgetHostObserver>
      host_observation_{this};
  base::WeakPtrFactory<PressFollower> weak_factory_{this};
};

// The press being followed, if one is.
std::unique_ptr<PressFollower>& Follower() {
  static base::NoDestructor<std::unique_ptr<PressFollower>> follower;
  return *follower;
}

void PressFollower::Forget() {
  done_ = true;
  Post(base::BindOnce(
      [](base::WeakPtr<PressFollower> follower) {
        if (follower && Follower().get() == follower.get()) Follower().reset();
      },
      weak_factory_.GetWeakPtr()));
}

}  // namespace

bool CanStartAuxCapture(BrowserWindowInterface* browser) {
  BrowserView* view = BrowserView::GetBrowserViewForBrowser(browser);
  if (!view || !view->GetWidget()) return false;
  return ActiveSession(view->GetWidget()) || Capturable(PageOf(browser));
}

bool ToggleAuxCapture(BrowserWindowInterface* browser) {
  BrowserView* view = BrowserView::GetBrowserViewForBrowser(browser);
  views::Widget* widget = view ? view->GetWidget() : nullptr;
  if (!widget) return false;
  if (CaptureSession* active = ActiveSession(widget)) {
    active->End();
    return true;
  }
  content::WebContents* page = PageOf(browser);
  return page && Begin(*page, /*pop_out=*/false);
}

bool StartAuxCapture(content::WebContents& page) {
  return Begin(page, /*pop_out=*/false);
}

void CaptureAuxPage(content::WebContents& page, PageCapture mode) {
  if (mode == PageCapture::kFullPage) {
    if (auto* session = Begin(page, /*pop_out=*/false))
      session->CaptureFullPage();
    return;
  }
  // A viewport copy needs neither the selection overlay nor a debugger.
  if (!Capturable(&page)) return;
  auto* view = page.GetRenderWidgetHostView();
  CopyRect(*view, gfx::Rect(view->GetViewBounds().size()),
           base::BindOnce(
               [](base::WeakPtr<content::WebContents> page, bool framed,
                  CapturedPicture picture) {
                 if (page) ShowAuxCaptureCard(*page, std::move(picture), framed);
               },
               page.GetWeakPtr(), mode == PageCapture::kFramed));
}

bool ToggleAuxPopOut(BrowserWindowInterface* browser) {
  BrowserView* view = BrowserView::GetBrowserViewForBrowser(browser);
  views::Widget* widget = view ? view->GetWidget() : nullptr;
  if (!widget) return false;
  CaptureSession* active = ActiveSession(widget);
  if (active && active->pop_out()) {
    active->End();
    return true;
  }
  content::WebContents* page = PageOf(browser);
  return page && PopOutOn(*page) && Begin(*page, /*pop_out=*/true);
}

bool StartAuxPopOut(content::WebContents& page) {
  return PopOutOn(page) && Begin(page, /*pop_out=*/true);
}

bool FollowAuxCapturePress(content::WebContents& page) {
  content::RenderWidgetHostView* view = page.GetRenderWidgetHostView();
  if (!view || !Capturable(&page) ||
      !tabs::TabInterface::MaybeGetFromContents(&page)) {
    return false;
  }
  content::RenderWidgetHost& host = *view->GetRenderWidgetHost();
  const blink::WebMouseEvent* press = host.GetHeldMousePress();
  constexpr int kKeys =
      blink::WebInputEvent::kShiftKey | blink::WebInputEvent::kMetaKey;
  if (!press || (press->GetModifiers() & kKeys) != kKeys) return false;
  // The press before goes as this one starts.
  Follower() = std::make_unique<PressFollower>(
      page, host, gfx::ToRoundedPoint(press->PositionInWidget()));
  return true;
}

}  // namespace aux
