// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/renderer/aux_copy_reader.h"

#include <iterator>

#include "chrome/common/chrome_isolated_world_ids.h"
#include "third_party/blink/public/platform/scheduler/web_agent_group_scheduler.h"
#include "third_party/blink/public/platform/web_string.h"
#include "third_party/blink/public/web/web_local_frame.h"
#include "third_party/blink/public/web/web_node.h"
#include "third_party/blink/public/web/web_script_source.h"
#include "v8/include/v8-context.h"
#include "v8/include/v8-function.h"
#include "v8/include/v8-isolate.h"
#include "v8/include/v8-local-handle.h"
#include "v8/include/v8-microtask-queue.h"
#include "v8/include/v8-primitive.h"

namespace aux {
namespace {

// Called with ("selection" | "table" | "code", the context menu's node).
//
// Code is read as the page shows it, without what code viewers draw around it:
// elements a reader can't select (user-select: none, how most viewers mark
// line numbers and prompts), a gutter element holding nothing but counting
// numbers, and a number in its own element first on every line when the lines
// count up. Each of those goes only when the block has other text, so a block
// that is a list of numbers stays one.
//
// A table is read as a grid: a cell that spans rows or columns repeated into
// every place it covers, columns and rows that only spans fill left out, a
// full-width title row above the table left out, footnote marks like [1] left
// out of the cells, and the headings the leading <thead> or all-<th> rows.
constexpr char kReader[] = R"JS((function(source, contextNode) {
  'use strict';
  const NONE = '{"kind":"none"}';
  const styles = new Map();
  const style = el => {
    let s = styles.get(el);
    if (!s) {
      s = getComputedStyle(el);
      styles.set(el, s);
    }
    return s;
  };
  const hasText = text => /\S/.test(text);
  const elementOf = n =>
      !n ? null : n.nodeType === Node.ELEMENT_NODE ? n : n.parentElement;
  const unselectable = el => {
    const s = style(el);
    return s.userSelect === 'none' || s.webkitUserSelect === 'none';
  };
  // Whether `el` holds nothing but numbers counting up, a line each.
  const counting = el => {
    const n = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      for (const part of t.nodeValue.split('\n')) {
        const s = part.trim();
        if (!s) continue;
        if (!/^\d+$/.test(s)) return false;
        n.push(Number(s));
      }
    }
    return n.length >= 2 && n.every((v, i) => i === 0 || v === n[i - 1] + 1);
  };
  const codeRoot = n => {
    const el = elementOf(n);
    const root = el && (el.closest('pre') || el.closest('code'));
    if (!root || !counting(root)) return root;
    // The gutter column of a two-column code table: the code is beside it.
    const row = root.closest('tr');
    const code = row && Array.from(row.querySelectorAll('pre, code'))
        .find(c => !c.contains(root) && !counting(c));
    return code || root;
  };
  const SKIP = new Set(['script', 'style', 'template', 'noscript', 'button',
      'input', 'select', 'textarea', 'svg', 'img', 'canvas', 'video', 'audio',
      'iframe', 'object']);
  const FOOTNOTE = /^\s*\[[^\]]+\]\s*$/;
  const isBlock = el => {
    const d = style(el).display;
    return !d.startsWith('inline') && !/^(contents|none|table-cell)$/.test(d);
  };
  const besideBlock = node => [node.previousSibling, node.nextSibling].some(
      n => n && n.nodeType === Node.ELEMENT_NODE && isBlock(n));
  const selectedPart = (node, range) => {
    let text = node.nodeValue;
    if (!range) return text;
    if (node === range.endContainer) text = text.slice(0, range.endOffset);
    if (node === range.startContainer) text = text.slice(range.startOffset);
    return text;
  };

  // The text under `root` (within `range` when given) as pieces: text with
  // the element that holds it, or {soft: true} where a block starts or ends.
  const collect = (root, range, options) => {
    const pieces = [];
    const rootUnselectable = unselectable(root);
    const visit = (node, gutter) => {
      if (range && !range.intersectsNode(node)) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const parent = node.parentElement;
        if (!parent || style(parent).visibility !== 'visible') return;
        let text = selectedPart(node, range);
        // Space between blocks is markup, not text.
        if (!hasText(text) && besideBlock(node)) return;
        const s = style(parent);
        const collapse = s.whiteSpaceCollapse ||
            (/^(normal|nowrap)$/.test(s.whiteSpace) ? 'collapse' :
             s.whiteSpace === 'pre-line' ? 'preserve-breaks' : 'preserve');
        if (collapse === 'collapse') text = text.replace(/[ \t\n\r\f]+/g, ' ');
        if (collapse === 'preserve-breaks') text = text.replace(/[ \t]+/g, ' ');
        if (text) pieces.push({text, el: parent === root ? null : parent, gutter});
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      let block = false;
      if (el !== root) {
        if (SKIP.has(el.localName) || style(el).display === 'none') return;
        if (options.code && !rootUnselectable && unselectable(el)) return;
        if (options.footnotes && el.localName === 'sup' &&
            FOOTNOTE.test(el.textContent)) {
          return;
        }
        if (el.localName === 'br') {
          pieces.push({text: '\n', el: null, gutter});
          return;
        }
        if (options.code && !gutter && counting(el)) gutter = true;
        block = isBlock(el);
      }
      if (block) pieces.push({soft: true, gutter});
      for (let c = el.firstChild; c; c = c.nextSibling) visit(c, gutter);
      if (block) pieces.push({soft: true, gutter});
    };
    visit(root, false);
    return pieces;
  };

  // Pieces as lines of pieces: a block's edge ends a line that has text.
  const lines = pieces => {
    const out = [[]];
    for (const p of pieces) {
      if (p.soft) {
        if (out[out.length - 1].length) out.push([]);
        continue;
      }
      p.text.split('\n').forEach((part, i) => {
        if (i > 0) out.push([]);
        if (part) out[out.length - 1].push({text: part, el: p.el});
      });
    }
    return out;
  };

  const codeText = (root, range) => {
    let pieces = collect(root, range, {code: true});
    if (pieces.some(p => !p.soft && !p.gutter && hasText(p.text))) {
      pieces = pieces.filter(p => !p.gutter);
    }
    const rows = lines(pieces);
    const lead = rows.map(row => {
      const i = row.findIndex(p => hasText(p.text));
      if (i < 0) return null;
      const p = row[i];
      return p.el && /^\s*\d+\s*$/.test(p.text) &&
              p.el.textContent.trim() === p.text.trim() ?
          {i, n: Number(p.text)} : undefined;
    });
    const marked = lead.filter(x => x !== null);
    const numbered = marked.length >= 2 &&
        marked.every((x, k) => x && (k === 0 || x.n === marked[k - 1].n + 1)) &&
        rows.some((row, r) =>
            lead[r] && row.slice(lead[r].i + 1).some(p => hasText(p.text)));
    return rows
        .map((row, r) => (numbered && lead[r] ? row.slice(lead[r].i + 1) : row)
            .map(p => p.text).join(''))
        .join('\n');
  };

  // The one code block every selected character is in, if there is one.
  const selectedCodeRoot = range => {
    const common = codeRoot(range.commonAncestorContainer);
    if (common) return common;
    let root = null;
    const walker = document.createTreeWalker(
        range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!range.intersectsNode(n) || !hasText(selectedPart(n, range))) continue;
      const r = codeRoot(n);
      if (!r || (root && r !== root)) return null;
      root = r;
    }
    return root;
  };

  // The direct <td>/<th> of `tableEl` containing `el`, if any.
  const cellIn = (el, tableEl) => {
    for (let c = el && el.closest('td, th'); c;
         c = c.parentElement && c.parentElement.closest('td, th')) {
      if (c.closest('table') === tableEl) return c;
    }
    return null;
  };

  // The one table every selected character is in when the selection spans at
  // least two cells (so selecting a phrase inside one cell still copies a
  // quote).
  const selectedTable = range => {
    const commonEl = elementOf(range.commonAncestorContainer);
    let tableEl = commonEl && commonEl.closest('table');
    const cells = new Set();
    const visit = n => {
      if (!range.intersectsNode(n) || !hasText(selectedPart(n, range))) {
        return true;
      }
      const el = elementOf(n);
      if (!tableEl) {
        let top = el && el.closest('table');
        while (top && top.parentElement &&
               range.commonAncestorContainer.contains(top.parentElement) &&
               top.parentElement.closest('table')) {
          top = top.parentElement.closest('table');
        }
        tableEl = top;
      }
      if (!tableEl) return false;
      const cell = cellIn(el, tableEl);
      if (!cell) {
        const cap = el && el.closest('caption');
        return Boolean(cap && cap.closest('table') === tableEl);
      }
      cells.add(cell);
      return true;
    };
    if (range.commonAncestorContainer.nodeType === Node.TEXT_NODE) {
      if (!visit(range.commonAncestorContainer)) return null;
    } else {
      const walker = document.createTreeWalker(
          range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!visit(n)) return null;
      }
    }
    return tableEl && cells.size >= 2 ? {tableEl, cells} : null;
  };

  const selection = () => {
    const sel = getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return NONE;
    const active = document.activeElement;
    if (active && /^(input|textarea)$/.test(active.localName)) return NONE;
    const range = sel.getRangeAt(0);
    const root = selectedCodeRoot(range);
    if (root) {
      const text = codeText(root, range);
      if (hasText(text)) return JSON.stringify({kind: 'code', text});
    }
    const tbl = selectedTable(range);
    if (tbl) {
      const out = table(tbl.tableEl, tbl.cells);
      if (out !== NONE) return out;
    }
    const text = sel.toString();
    return hasText(text) ? JSON.stringify({kind: 'text', text}) : NONE;
  };

  const code = node => {
    const root = codeRoot(node);
    const text = root ? codeText(root, null) : '';
    return hasText(text) ? JSON.stringify({kind: 'code', text}) : NONE;
  };

  const cellText = cell => lines(collect(cell, null, {footnotes: true}))
      .map(row => row.map(p => p.text).join('').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');

  const table = (node, selectedCells = null) => {
    const el = elementOf(node);
    const tableEl = el && el.closest('table');
    if (!tableEl) return NONE;
    const shown = n => n.getClientRects().length > 0;
    let rows = Array.from(tableEl.rows);
    const anyShown = rows.some(shown);
    if (anyShown) rows = rows.filter(shown);
    const own = rows.map(row => Array.from(row.cells)
        .filter(cell => !anyShown || shown(cell)));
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
    let columns = [];
    for (let j = 0; j < width; j++) {
      if (grid.some(row => row[j] && row[j] !== row[j - 1])) columns.push(j);
    }
    let kept = [];
    grid.forEach((row, r) => {
      const cells = columns.map(j => row[j]);
      const above = r > 0 ? columns.map(j => grid[r - 1][j]) : [];
      if (cells.some((cell, k) => cell && cell !== above[k])) kept.push(r);
    });
    if (selectedCells) {
      columns = columns.filter(
          j => kept.some(r => grid[r][j] && selectedCells.has(grid[r][j])));
      kept = kept.filter(
          r => columns.some(j => grid[r][j] && selectedCells.has(grid[r][j])));
    }
    // A title row, one cell across the whole table, is the table's caption.
    while (kept.length > 1 && columns.length > 1 &&
           columns.every(j => grid[kept[0]][j] === grid[kept[0]][columns[0]])) {
      kept.shift();
    }
    const heading = r => rows[r].parentElement.localName === 'thead' ||
        (own[r].length > 0 && own[r].every(cell => cell.localName === 'th'));
    let header = 0;
    while (header < kept.length && heading(kept[header])) header++;
    if (header >= kept.length) header = kept.length > 1 ? 1 : 0;
    const texts = new Map();
    const text = cell => {
      if (!cell) return '';
      if (!texts.has(cell)) texts.set(cell, cellText(cell));
      return texts.get(cell);
    };
    const out = kept.map(r => columns.map(j => text(grid[r][j])));
    return out.length && columns.length ?
        JSON.stringify({kind: 'table', header, rows: out}) : NONE;
  };

  if (source === 'selection') return selection();
  if (source === 'table') return table(contextNode);
  if (source === 'code') return code(contextNode);
  return NONE;
}))JS";

const char* SourceName(chrome::mojom::AuxCopySource source) {
  switch (source) {
    case chrome::mojom::AuxCopySource::kSelection:
      return "selection";
    case chrome::mojom::AuxCopySource::kContextTable:
      return "table";
    case chrome::mojom::AuxCopySource::kContextCode:
      return "code";
  }
  return "";
}

}  // namespace

std::string ReadForCopy(blink::WebLocalFrame* frame,
                        chrome::mojom::AuxCopySource source) {
  v8::Isolate* isolate = frame->GetAgentGroupScheduler()->Isolate();
  v8::HandleScope handle_scope(isolate);
  v8::Local<v8::Value> reader = frame->ExecuteScriptInIsolatedWorldAndReturnValue(
      ISOLATED_WORLD_ID_CHROME_INTERNAL,
      blink::WebScriptSource(blink::WebString::FromUtf8(kReader)),
      blink::BackForwardCacheAware::kAllow);
  if (reader.IsEmpty() || !reader->IsFunction()) {
    return std::string();
  }
  v8::Local<v8::Context> context =
      reader.As<v8::Function>()->GetCreationContextChecked();
  v8::Context::Scope context_scope(context);
  v8::MicrotasksScope microtasks(isolate, context->GetMicrotaskQueue(),
                                 v8::MicrotasksScope::kDoNotRunMicrotasks);
  // The node's wrapper in this isolated world, not the page's.
  blink::WebNode node = source == chrome::mojom::AuxCopySource::kSelection
                            ? blink::WebNode()
                            : frame->ContextMenuNode();
  v8::Local<v8::Value> args[] = {
      v8::String::NewFromUtf8(isolate, SourceName(source)).ToLocalChecked(),
      node.IsNull() ? v8::Null(isolate).As<v8::Value>()
                    : node.ToV8Value(isolate)};
  v8::Local<v8::Value> result;
  if (!frame
           ->CallFunctionEvenIfScriptDisabled(reader.As<v8::Function>(),
                                              v8::Undefined(isolate),
                                              std::size(args), args)
           .ToLocal(&result) ||
      !result->IsString()) {
    return std::string();
  }
  v8::String::Utf8Value json(isolate, result);
  return *json ? std::string(*json, json.length()) : std::string();
}

}  // namespace aux
