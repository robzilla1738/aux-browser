import Foundation

/// The script the agent drives pages with. It runs in its own content world, so page scripts
/// can't see or tamper with it, while the DOM and events it touches are the page's own.
///
/// `__auxDriver.run(op, args, tint)` returns a JSON string: `{ok: true, ...}` or `{ok: false, error}`.
/// An element keeps its number for as long as it stays on the page, so several actions can be
/// planned from one snapshot. Each tab and frame document has a distinct numeric owner.
enum PageDriverScript {
    static let source = #"""
    if ((window.__auxFrameID || '') !== frameID || (requiresOwner && window.__auxDriver?.owner !== owner)) {
      return JSON.stringify({ ok: false, staleFrame: true, error: 'The frame changed. Read the new page state.' });
    }
    if (window.__auxDriver?.owner !== owner) window.__auxDriver = (() => {
      const ROLES = new Set(['button','link','checkbox','radio','tab','menuitem','menuitemcheckbox','menuitemradio','option','switch','combobox','textbox','searchbox','slider','spinbutton','listbox','treeitem']);
      const SKIP = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','HEAD','META','LINK','svg','SVG','PATH','CANVAS','VIDEO','AUDIO','MAP','AUX-AGENT-OVERLAY']);
      const BLOCK = /^(block|flex|grid|table|list-item|table-row|table-cell|flow-root)/;
      const ids = new WeakMap();
      const refs = new Map();
      let counter = 0;

      const clean = s => (s || '').replace(/\s+/g, ' ').trim();
      const clip = (s, n) => s.length > n ? s.slice(0, n - 1) + '…' : s;
      const styleOf = el => el.ownerDocument.defaultView.getComputedStyle(el);
      const classOf = el => String(el.getAttribute && el.getAttribute('class') || '');
      // Off-screen tabs get no animation frames, so don't wait on one for long.
      const frame = () => new Promise(r => { requestAnimationFrame(() => r()); setTimeout(r, 60); });
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

      // The agent's presence on the page: a hairline ring that glides to each control it uses, a
      // glass chip saying what it's doing, and a touch dot that presses. It lives in a closed shadow
      // root above everything, ignores touches, and is left out of snapshots. It's built with DOM
      // calls and a constructed stylesheet so pages with Trusted Types or a strict CSP accept it.
      const UI = (() => {
        const CSS = `
          :host { all: initial; }
          * { box-sizing: border-box; }
          .box { position: fixed; left: 0; top: 0; width: 0; height: 0; opacity: 0; transition: opacity .2s ease; will-change: transform, width, height; }
          .box.on { opacity: 1; }
          .ring { position: absolute; inset: 0; border-radius: 10px; border: 1.5px solid var(--a);
            box-shadow: 0 0 0 3px color-mix(in srgb, var(--a) 18%, transparent), 0 2px 10px color-mix(in srgb, var(--a) 20%, transparent); }
          .chip { position: fixed; left: 0; top: 0; display: flex; align-items: center; gap: 6px; height: 26px; max-width: min(70vw, 300px);
            padding: 0 11px 0 9px; border-radius: 13px; white-space: nowrap; opacity: 0; transition: opacity .18s ease;
            font: 500 12px/26px -apple-system, system-ui, sans-serif; letter-spacing: -0.01em; color: rgba(255,255,255,.72);
            background: rgba(24,24,28,.74); -webkit-backdrop-filter: blur(20px) saturate(180%); backdrop-filter: blur(20px) saturate(180%);
            box-shadow: inset 0 0 0 .5px rgba(255,255,255,.16), 0 6px 20px rgba(0,0,0,.2); will-change: transform; }
          .chip.on { opacity: 1; }
          .chip i { width: 6px; height: 6px; flex: none; border-radius: 50%; background: var(--a); box-shadow: 0 0 6px var(--a); animation: breathe 1.4s ease-in-out infinite; }
          .chip b { font-weight: 600; color: #fff; flex: none; }
          .chip span { overflow: hidden; text-overflow: ellipsis; }
          .dot { position: fixed; left: 0; top: 0; width: 24px; height: 24px; margin: -12px 0 0 -12px; border-radius: 50%; opacity: 0;
            background: rgba(255,255,255,.3); box-shadow: inset 0 0 0 1.5px rgba(255,255,255,.92), 0 0 0 .5px rgba(0,0,0,.28), 0 2px 8px rgba(0,0,0,.18);
            transition: opacity .2s ease; will-change: transform; }
          .dot.on { opacity: 1; }
          .wave { position: fixed; left: 0; top: 0; width: 24px; height: 24px; margin: -12px 0 0 -12px; border-radius: 50%; border: 1px solid var(--a); }
          @keyframes breathe { 50% { opacity: .4; } }
        `;
        let host, layer, box, ring, chip, verbEl, detailEl, dot;
        let colors = ['#8E8E93'];
        let target = null, cur = null, cpos = null, raf = 0, lastT = 0, visible = false, arrived = false, aimEnd = false;
        let radius = 10, chipW = 0, hideTimer = 0, hiddenAt = 0;

        function make(tag, cls, parent) {
          const el = document.createElement(tag);
          if (cls) el.className = cls;
          if (parent) parent.appendChild(el);
          return el;
        }

        function ensure() {
          if (host && host.isConnected) return true;
          if (!document.documentElement) return false;
          host = document.createElement('aux-agent-overlay');
          host.setAttribute('aria-hidden', 'true');
          const hs = host.style;
          hs.setProperty('all', 'initial');
          hs.setProperty('position', 'fixed');
          hs.setProperty('inset', '0');
          hs.setProperty('pointer-events', 'none');
          hs.setProperty('z-index', '2147483647');
          const root = host.attachShadow({ mode: 'closed' });
          try {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(CSS);
            root.adoptedStyleSheets = [sheet];
          } catch (e) {
            make('style', null, root).textContent = CSS;
          }
          layer = make('div', 'layer', root);
          box = make('div', 'box', layer);
          ring = make('div', 'ring', box);
          chip = make('div', 'chip', layer);
          make('i', null, chip);
          verbEl = make('b', null, chip);
          detailEl = make('span', null, chip);
          dot = make('div', 'dot', layer);
          document.documentElement.appendChild(host);
          cur = null; cpos = null; visible = false; chipW = 0;
          paint();
          return true;
        }

        function paint() {
          if (host) host.style.setProperty('--a', colors[0]);
        }

        function tint(list) {
          if (!Array.isArray(list) || !list.length) return;
          const next = list.filter(c => /^#[0-9a-f]{6}$/i.test(c)).slice(0, 1);
          if (next.length && next.join() !== colors.join()) { colors = next; paint(); }
        }

        function rectOf(el) {
          // A little room around the control so the ring frames it instead of covering it.
          const r = el.getBoundingClientRect();
          let ox = 0, oy = 0;
          let win = el.ownerDocument && el.ownerDocument.defaultView;
          while (win && win !== window) {
            let fe = null;
            try { fe = win.frameElement; } catch (e) { break; }
            if (!fe) break;
            const fr = fe.getBoundingClientRect();
            ox += fr.left + (fe.clientLeft || 0);
            oy += fr.top + (fe.clientTop || 0);
            win = win.parent;
          }
          const w = Math.max(r.width + 8, 28), h = Math.max(r.height + 8, 28);
          return { x: ox + r.left + r.width / 2 - w / 2, y: oy + r.top + r.height / 2 - h / 2, w, h };
        }

        // The ring follows the control's own corners: pills stay pills, square buttons stay square.
        function cornerOf(el) {
          let r = 0;
          try { r = parseFloat(styleOf(el).borderTopLeftRadius) || 0; } catch (e) {}
          return Math.max(6, r + 4);
        }

        // Critically damped follow: glides to a new control, then sticks to it while the page scrolls.
        function step(now) {
          raf = 0;
          if (!visible) return;
          const dt = lastT ? Math.min(64, now - lastT) : 16;
          lastT = now;
          const instant = reduced();
          const k = instant ? 1 : 1 - Math.exp(-dt / 30);
          const kc = instant ? 1 : 1 - Math.exp(-dt / 38);
          if (target && target.isConnected) {
            const vw = innerWidth, vh = innerHeight;
            const t = rectOf(target);
            if (!cur) cur = { ...t };
            cur.x += (t.x - cur.x) * k; cur.y += (t.y - cur.y) * k;
            cur.w += (t.w - cur.w) * k; cur.h += (t.h - cur.h) * k;
            box.style.transform = `translate3d(${cur.x}px, ${cur.y}px, 0)`;
            box.style.width = `${cur.w}px`;
            box.style.height = `${cur.h}px`;
            ring.style.borderRadius = `${Math.min(radius, cur.h / 2, cur.w / 2)}px`;
            // The chip sits above the ring, or below it near the top, and never leaves the screen.
            if (!chipW) chipW = chip.offsetWidth || 120;
            let cy = cur.y >= 48 ? cur.y - 34 : cur.y + cur.h + 8;
            cy = Math.min(Math.max(cy, 8), vh - 34);
            const cx = Math.min(Math.max(cur.x, 8), Math.max(8, vw - chipW - 8));
            chip.style.transform = `translate3d(${cx}px, ${cy}px, 0)`;
            // While typing, the touch dot rests at the field's end so the text stays readable.
            const tx = aimEnd ? t.x + t.w - 16 : t.x + t.w / 2, ty = t.y + t.h / 2;
            if (!cpos) cpos = { x: vw / 2, y: vh - 40 };
            cpos.x += (tx - cpos.x) * kc; cpos.y += (ty - cpos.y) * kc;
            dot.style.transform = `translate3d(${cpos.x}px, ${cpos.y}px, 0)`;
            arrived = Math.abs(t.x - cur.x) + Math.abs(t.y - cur.y) + Math.abs(t.w - cur.w) < 3 && Math.hypot(tx - cpos.x, ty - cpos.y) < 5;
          }
          raf = requestAnimationFrame(step);
        }

        function point(el, verb, text, end = false) {
          if (!el || !ensure()) return;
          aimEnd = end;
          clearTimeout(hideTimer);
          const fresh = !visible && (performance.now() - hiddenAt > 2500 || !cur);
          if (fresh) { cur = null; cpos = null; }
          if (target !== el) radius = cornerOf(el);
          target = el;
          arrived = false;
          say(verb, text);
          if (!visible) {
            visible = true;
            lastT = 0;
            box.classList.add('on');
            chip.classList.add('on');
            dot.classList.add('on');
          }
          if (!raf) raf = requestAnimationFrame(step);
          if (fresh && !reduced()) {
            ring.animate([{ transform: 'scale(1.06)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
          }
        }

        function say(verb, text) {
          if (!verbEl) return;
          verbEl.textContent = verb || '';
          detailEl.textContent = text || '';
          detailEl.style.display = text ? '' : 'none';
          chipW = 0;
        }

        // Waits for the ring and touch dot to reach the control, so people see where it's going.
        async function land(cap = 140) {
          const start = performance.now();
          while (visible && !arrived && performance.now() - start < cap) await sleep(16);
        }

        function press() {
          if (!visible || !cpos || reduced()) return;
          dot.animate([{ scale: '1' }, { scale: '.8', offset: .35 }, { scale: '1' }], { duration: 260, easing: 'ease-out' });
          const wave = make('div', 'wave', layer);
          wave.style.transform = `translate3d(${cpos.x}px, ${cpos.y}px, 0)`;
          wave.animate([{ scale: '1', opacity: .7 }, { scale: '2.6', opacity: 0 }], { duration: 460, easing: 'cubic-bezier(.2,.8,.2,1)' }).onfinish = () => wave.remove();
        }

        function rest(ms = 1200) {
          clearTimeout(hideTimer);
          hideTimer = setTimeout(hide, ms);
        }

        function hide() {
          clearTimeout(hideTimer);
          if (!visible) return;
          visible = false;
          hiddenAt = performance.now();
          box.classList.remove('on');
          chip.classList.remove('on');
          dot.classList.remove('on');
        }

        // The overlay is decoration: if a page breaks it, the action still runs.
        const api = { tint, point, say, land, press, rest, hide };
        const safe = {};
        for (const [key, fn] of Object.entries(api)) {
          safe[key] = (...args) => {
            try {
              const result = fn(...args);
              return result && typeof result.catch === 'function' ? result.catch(() => {}) : result;
            } catch (e) {}
          };
        }
        return safe;
      })();

      // A secret by the page's own markup: a password field, or the autocomplete tokens for sign-in codes.
      // Typing into one takes the person's yes (or their "never ask" setting); see `type`.
      function secret(el) {
        if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') return false;
        const type = (el.type || '').toLowerCase();
        const auto = (el.getAttribute('autocomplete') || '').toLowerCase();
        return type === 'password' || auto.split(/\s+/).some(token =>
          token === 'current-password' || token === 'new-password' || token === 'one-time-code');
      }

      // Only structural password and one-time-code fields hide their values (matching desktop 717).
      function sensitive(el) {
        return secret(el);
      }

      const CONTROLS = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch]';
      const FIELDS = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]),select,textarea,[role=combobox],[role=textbox],[role=checkbox],[role=radio],[role=switch],[role=radiogroup]';

      // Shadow hosts under each root, found once per operation since finding them walks every element.
      let hosts = new Map();

      // Everything matching `selector` under `root`, including inside open shadow roots.
      function deepAll(root, selector) {
        const out = Array.from(root.querySelectorAll(selector));
        let list = hosts.get(root);
        if (!list) {
          list = Array.from(root.querySelectorAll('*')).filter(el => el.shadowRoot);
          hosts.set(root, list);
        }
        for (const el of list) out.push(...deepAll(el.shadowRoot, selector));
        return out;
      }

      function shown(el) {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        const s = styleOf(el);
        return s.visibility !== 'hidden' && s.display !== 'none';
      }

      // Native controls and ARIA roles say what they are. A div that only looks clickable
      // (pointer cursor, onclick) is a wrapper when it holds real controls: number those instead.
      function weak(el) {
        const tag = el.tagName;
        return !['A','BUTTON','SELECT','TEXTAREA','SUMMARY','INPUT'].includes(tag) && !(el.getAttribute('role') && ROLES.has(el.getAttribute('role'))) && !el.isContentEditable;
      }

      function interactive(el, style) {
        const tag = el.tagName;
        if (weak(el) && el.querySelector(CONTROLS)) return false;
        if (tag === 'A') return el.hasAttribute('href') || el.hasAttribute('onclick');
        if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
        if (tag === 'INPUT') return (el.type || '').toLowerCase() !== 'hidden';
        const role = el.getAttribute('role');
        if (role && ROLES.has(role)) return true;
        if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return true;
        if (el.hasAttribute('onclick')) return true;
        if (style.cursor === 'pointer') {
          const parent = el.parentElement;
          if (parent && styleOf(parent).cursor === 'pointer') return false;
          const tabindex = el.getAttribute('tabindex');
          return (tabindex !== null && +tabindex >= 0) || clean(el.textContent).length > 0 || !!el.querySelector('img[alt]');
        }
        return false;
      }

      function byId(el, id) {
        const root = el.getRootNode && el.getRootNode();
        if (root && typeof root.getElementById === 'function') {
          const found = root.getElementById(id);
          if (found) return found;
        }
        return el.ownerDocument.getElementById(id);
      }

      function deepElementFromPoint(root, x, y) {
        let hit = root && typeof root.elementFromPoint === 'function' ? root.elementFromPoint(x, y) : null;
        while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
          const inner = hit.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === hit) break;
          hit = inner;
        }
        return hit;
      }

      function deepContains(container, node) {
        for (let cur = node; cur; ) {
          if (cur === container) return true;
          if (cur.parentNode) cur = cur.parentNode;
          else if (cur.host) cur = cur.host;
          else break;
        }
        return false;
      }

      function name(el) {
        const aria = clean(el.getAttribute('aria-label'));
        if (aria) return aria;
        const by = el.getAttribute('aria-labelledby');
        if (by) {
          const text = clean(by.split(/\s+/).map(id => byId(el, id)).filter(Boolean).map(n => n.innerText || n.textContent).join(' '));
          if (text) return text;
        }
        const tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
          const type = (el.type || '').toLowerCase();
          if (['submit', 'button', 'reset'].includes(type)) return clean(el.value) || 'Submit';
          if (type === 'image') return clean(el.alt) || 'Submit';
          if (el.labels && el.labels.length) {
            const text = clean(Array.from(el.labels).map(l => l.innerText || l.textContent).join(' '));
            if (text) return text;
          }
          return clean(el.placeholder || el.title || el.getAttribute('name') || '');
        }
        let text = clean(el.innerText || el.textContent);
        if (!text) { const img = el.querySelector('img[alt]'); if (img) text = clean(img.alt); }
        if (!text) text = clean(el.title || '');
        return text;
      }

      function kind(el) {
        const tag = el.tagName;
        if (tag === 'INPUT') {
          const type = (el.type || 'text').toLowerCase();
          if (type === 'checkbox' || type === 'radio') return type;
          if (['submit', 'button', 'reset', 'image'].includes(type)) return 'button';
          return type === 'text' ? 'input' : 'input:' + type;
        }
        if (tag === 'TEXTAREA') return 'textarea';
        if (tag === 'SELECT') return 'select';
        const role = el.getAttribute('role');
        if (role) return role;
        if (tag === 'A') return 'link';
        if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
        if (el.isContentEditable) return 'editable';
        return 'clickable';
      }

      function isField(el) {
        return el.matches && el.matches(FIELDS);
      }

      function isRequired(el) {
        if (el.required || el.getAttribute('aria-required') === 'true') return true;
        return /\*\s*$|\(required\)/i.test(name(el));
      }

      function radioGroup(el) {
        if (!el.name) return [el];
        const scope = el.form || el.getRootNode();
        return Array.from(scope.querySelectorAll('input[type=radio]')).filter(r => r.name === el.name);
      }

      function isEmpty(el) {
        const tag = el.tagName, type = (el.type || '').toLowerCase();
        if (tag === 'INPUT' && type === 'checkbox') return !el.checked;
        if (tag === 'INPUT' && type === 'radio') return !radioGroup(el).some(r => r.checked);
        if (tag === 'SELECT') { const o = el.options[el.selectedIndex]; return !o || o.value === '' || o.disabled; }
        if (tag === 'INPUT' || tag === 'TEXTAREA') return !String(el.value || '').trim();
        const role = el.getAttribute('role');
        if (role === 'checkbox' || role === 'switch' || role === 'radio') return el.getAttribute('aria-checked') !== 'true';
        if (role === 'radiogroup') return !el.querySelector('[aria-checked=true],input:checked');
        return !clean(el.value || el.getAttribute('aria-valuetext') || el.innerText || '');
      }

      const ERRORISH = /(^|[\s_-])(error|errors|invalid|is-invalid|has-error|field-error|danger)([\s_-]|$)/i;

      // Why a field won't be accepted, as the page says it: an error tied to the field, a
      // browser validation message for what was typed, or error styling with text nearby.
      function problem(el) {
        const invalid = el.getAttribute('aria-invalid');
        const refsText = attr => {
          for (const id of (el.getAttribute(attr) || '').split(/\s+/).filter(Boolean)) {
            const n = byId(el, id);
            if (n && shown(n)) { const t = clean(n.innerText || n.textContent); if (t) return t; }
          }
          return '';
        };
        if (invalid === 'true') return clip(refsText('aria-errormessage') || refsText('aria-describedby') || nearbyError(el) || 'marked invalid', 100);
        if (el.validity && !el.validity.valid && !el.validity.valueMissing && String(el.value || '').length) return clip(el.validationMessage || 'not accepted', 100);
        if (invalid !== 'false' && (ERRORISH.test(classOf(el)) || (el.parentElement && ERRORISH.test(classOf(el.parentElement))))) {
          const near = nearbyError(el);
          if (near) return clip(near, 100);
        }
        return null;
      }

      function nearbyError(el) {
        let box = el.parentElement;
        for (let i = 0; box && i < 3; i++, box = box.parentElement) {
          for (const n of box.querySelectorAll('[role=alert],[class*=error i],[class*=invalid i]')) {
            if (n === el || n.contains(el) || n.querySelector('input,select,textarea')) continue;
            const t = clean(n.innerText);
            if (t && t.length <= 160 && shown(n)) return t;
          }
        }
        return '';
      }

      function describe(el) {
        const parts = [kind(el)];
        const label = clip(name(el), 90);
        parts.push(JSON.stringify(label));
        const tag = el.tagName;
        if ((tag === 'INPUT' || tag === 'TEXTAREA') && !['checkbox', 'radio', 'submit', 'button', 'reset', 'image'].includes((el.type || '').toLowerCase())) {
          if (sensitive(el)) parts.push(el.value ? '(filled; private)' : '(private, empty)');
          else if (el.value) parts.push('value=' + JSON.stringify(clip(el.value, 500)));
          else parts.push('(empty)');
        }
        if (tag === 'SELECT') {
          const opts = Array.from(el.options).map(o => clean(o.text));
          const chosen = el.selectedIndex >= 0 ? clean(el.options[el.selectedIndex].text) : '';
          parts.push('= ' + JSON.stringify(chosen) + ' options: ' + opts.slice(0, 100).join(' | ') + (opts.length > 100 ? ` | …${opts.length - 100} more` : ''));
        }
        const checked = (el.type === 'checkbox' || el.type === 'radio') ? el.checked : el.getAttribute('aria-checked') === 'true';
        if (checked) parts.push('checked');
        if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') === 'true' || el.getAttribute('aria-current') === 'page') parts.push('selected');
        const expanded = el.getAttribute('aria-expanded');
        if (expanded) parts.push(expanded === 'true' ? 'expanded' : 'collapsed');
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
        if (isField(el)) {
          if (isRequired(el)) parts.push('required');
          const p = problem(el);
          if (p) parts.push('invalid: ' + JSON.stringify(p));
        }
        if (tag === 'A' && !label) {
          try { const u = new URL(el.href); parts.push('→ ' + clip(u.pathname + u.search, 60)); } catch (e) {}
        }
        return parts.join(' ');
      }

      // Required fields that are still empty, and fields the page rejects, anywhere on the page.
      function needed(root) {
        const out = [];
        for (const el of deepAll(root, FIELDS)) {
          if (out.length >= 30) break;
          if (el.disabled) continue;
          // Styled checkboxes and radios hide the input itself; their label shows instead.
          const toggle = el.type === 'checkbox' || el.type === 'radio';
          if (!(shown(el) || toggle && (el.getClientRects().length || Array.from(el.labels || []).some(shown)))) continue;
          if (el.type === 'radio' && radioGroup(el)[0] !== el) continue;
          const p = problem(el);
          const missing = isRequired(el) && isEmpty(el);
          if (!p && !missing) continue;
          out.push(`[${refFor(el)}] ${JSON.stringify(clip(name(el) || kind(el), 40))} ${p ? 'invalid: ' + JSON.stringify(p) : 'empty'}`);
        }
        return out;
      }

      // Alerts, live regions and error text the page is showing.
      function messages(root) {
        const out = [], seen = new Set();
        const add = (el, text) => {
          text = clip(clean(text), 160);
          if (text.length < 3 || seen.has(text)) return;
          seen.add(text);
          const field = fieldNear(el);
          out.push(JSON.stringify(text) + (field ? ` (at [${refFor(field)}])` : ''));
        };
        for (const el of deepAll(root, '[role=alert],[aria-live=assertive],[aria-live=polite],[role=status]')) {
          if (out.length >= 12) break;
          if (!shown(el)) continue;
          const t = clean(el.innerText);
          if (t && t.length <= 300) add(el, t);
        }
        for (const el of deepAll(root, '[class*=error i],[id*=error i],[class*=invalid i],[class*=warning i],[data-error]')) {
          if (out.length >= 12) break;
          if (/^(INPUT|SELECT|TEXTAREA|BUTTON|FORM|BODY|HTML|MAIN|LABEL)$/.test(el.tagName)) continue;
          if (el.querySelector('input,select,textarea,button')) continue;
          if (!shown(el)) continue;
          const t = clean(el.innerText);
          if (t.length >= 3 && t.length <= 200) add(el, t);
        }
        return out;
      }

      function fieldNear(el) {
        let box = el.parentElement;
        for (let i = 0; box && i < 4; i++, box = box.parentElement) {
          const found = box.querySelectorAll('input:not([type=hidden]),select,textarea');
          if (found.length === 1) return found[0];
          if (found.length > 1) return null;
        }
        return null;
      }

      // A checkout or sign-up stepper: "Cart ✓ › Shipping (current) › Payment".
      function steps(root) {
        const itemsOf = el => Array.from(el.querySelectorAll(':scope > li, :scope > * > li, :scope > [role=listitem], :scope > [role=tab], :scope > a, :scope > button, :scope > div'))
          .filter(k => clean(k.innerText) && clean(k.innerText).length <= 40);
        let current = deepAll(root, '[aria-current=step]').find(shown) || null;
        let list = current ? current.closest('ol,ul,nav,[role=list],[role=tablist]') : null;
        if (!list) {
          for (const el of deepAll(root, '[class*=step i],[class*=progress i]')) {
            if (!/^(OL|UL|NAV|DIV)$/.test(el.tagName) || !shown(el)) continue;
            const items = itemsOf(el);
            if (items.length < 2 || items.length > 8) continue;
            const cur = items.find(i => /(^|[\s_-])(active|current|is-active|is-current|selected)([\s_-]|$)/i.test(classOf(i)) || i.querySelector('[aria-current]'));
            if (!cur) continue;
            list = el; current = cur;
            break;
          }
        }
        if (!list) return '';
        const items = itemsOf(list);
        if (items.length < 2 || items.length > 8) return '';
        return items.map(i => {
          const t = clip(clean(i.innerText), 30);
          if (i === current || i.contains(current)) return t + ' (current)';
          const done = /(complete|completed|done|visited|finished|success|passed)/i.test(classOf(i));
          return t + (done ? ' ✓' : '');
        }).join(' › ');
      }

      // Headings above and below the part of the page in the state, so the model knows what's there.
      function outline(root, vh) {
        const above = [], below = [], seen = new Set();
        for (const el of deepAll(root, 'h1,h2,h3,h4,legend,[role=heading]')) {
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) continue;
          const text = clip(clean(el.innerText), 40);
          if (!text || seen.has(text)) continue;
          const level = /^H[1-6]$/.test(el.tagName) ? +el.tagName[1] : 3;
          const entry = '#'.repeat(level) + ' ' + text;
          if (r.bottom <= -vh * 0.5) { seen.add(text); above.push(entry); }
          else if (r.top >= vh * 2.5) { seen.add(text); below.push(entry); }
        }
        return { above: above.slice(-8), below: below.slice(0, 8) };
      }

      // The topmost dialog actually showing. A modal one (or one that fills the screen) is all
      // the user can reach; a non-modal one is shown first, then the page. Dialogs parked off
      // screen or under other content, like closed menus, don't count.
      function openDialog() {
        const vw = innerWidth, vh = innerHeight;
        let found = null;
        for (const el of deepAll(document, 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')) {
          const r = el.getBoundingClientRect();
          if (r.width <= 40 || r.height <= 40) continue;
          if (r.right < 8 || r.left > vw - 8 || r.bottom < 8 || r.top > vh - 8) continue;
          const s = styleOf(el);
          if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) <= 0.1) continue;
          const x = Math.min(Math.max(r.left + r.width / 2, 1), vw - 1), y = Math.min(Math.max(r.top + Math.min(r.height / 2, 40), 1), vh - 1);
          const hit = deepElementFromPoint(document, x, y);
          if (!hit || !deepContains(el, hit)) continue;
          let modal = el.getAttribute('aria-modal') === 'true' || el.getAttribute('role') === 'alertdialog';
          try { modal = modal || el.matches('dialog:modal'); } catch (e) {}
          const visibleArea = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
          modal = modal || visibleArea >= vw * vh * 0.85;
          if (modal) return { el, modal: true };
          if (!found) found = { el, modal: false };
        }
        return found;
      }

      // A fixed layer over most of the screen with no dialog role: cookie walls, "open in app"
      // interstitials, sign-up nags. A site's own full-screen app shell has lots of text; skip those.
      function cover() {
        const vw = innerWidth, vh = innerHeight;
        let el = document.elementFromPoint(vw / 2, vh / 2), best = null;
        while (el && el !== document.body && el !== document.documentElement) {
          if (styleOf(el).position === 'fixed') {
            const r = el.getBoundingClientRect();
            if (r.width * r.height >= vw * vh * 0.5) best = el;
          }
          el = el.parentElement;
        }
        if (!best || clean(best.innerText).length > 1500 || !best.querySelector(CONTROLS)) return null;
        return best;
      }

      const CLOSE = /^(close|dismiss|no,? thanks|not now|maybe later|skip|×|✕|x|accept( all)?( cookies)?|reject( all)?( cookies)?|decline|got it|ok(ay)?|continue( to site| shopping| browsing)?|i agree|agree|stay on (the )?(web|website|site))$/i;

      function closeHint(container) {
        for (const el of container.querySelectorAll(CONTROLS)) {
          const label = clean(name(el));
          if (!(CLOSE.test(label) || /close|dismiss/i.test(el.getAttribute('aria-label') || ''))) continue;
          if (!shown(el)) continue;
          return ` To close it: [${refFor(el)}] ${describe(el)}.`;
        }
        return '';
      }

      function refFor(el) {
        let ref = ids.get(el);
        if (!ref) {
          // Cantor pairing keeps public refs compact without reserving a fixed range per document.
          const diagonal = owner + counter++;
          ref = diagonal * (diagonal + 1) / 2 + owner;
          if (!Number.isSafeInteger(ref)) throw new Error('This document ran out of exact element numbers.');
          ids.set(el, ref);
        }
        refs.set(ref, el);
        return ref;
      }

      function hostOf(src) {
        try { return new URL(src, location.href).hostname; } catch (e) { return ''; }
      }

      function snapshot(args) {
        args = args || {};
        const budget = args.maxChars || 9000;
        const vh = window.innerHeight, vw = window.innerWidth;
        for (const [ref, el] of refs) if (!el.isConnected) refs.delete(ref);
        let count = 0, size = 0, truncated = false, above = 0, below = 0, password = false, captcha = false;
        const lines = [];
        const frames = [];
        const listed = new Set();
        let line = '';
        const near = r => r.bottom > -vh * 0.5 && r.top < vh * 2.5 && r.right > 0 && r.left < vw;
        const push = text => {
          if (truncated) return;
          if (size + text.length > budget) { truncated = true; return; }
          lines.push(text); size += text.length + 1;
        };
        const flush = () => { const t = clean(line); if (t) push(clip(t, 220)); line = ''; };

        function visit(node, inside, skip) {
          if (truncated) return;
          if (node.nodeType === 3) {
            if (inside) return;
            const parent = node.parentElement;
            if (!parent) return;
            const text = node.textContent;
            if (!text || !text.trim()) return;
            const r = parent.getBoundingClientRect();
            if (r.width < 1 || r.height < 1 || !near(r)) return;
            line += (line && !/\s$/.test(line) ? ' ' : '') + text;
            return;
          }
          if (node.nodeType !== 1) return;
          const el = node;
          if (el === skip || SKIP.has(el.tagName)) return;
          if (el.tagName === 'IFRAME') {
            const rawSrc = el.src || el.getAttribute('src') || '';
            const src = rawSrc.toLowerCase();
            if (/recaptcha|hcaptcha|turnstile|challenges\.cloudflare|arkoselabs|funcaptcha/.test(src)) captcha = true;
            let doc = null;
            try { doc = el.contentDocument; } catch (e) {}
            if (doc && doc.body) { visit(doc.body, inside, skip); return; }
            const r = el.getBoundingClientRect();
            const host = hostOf(rawSrc);
            if (host && r.width >= 60 && r.height >= 24 && near(r) && styleOf(el).visibility !== 'hidden') {
              frames.push(host);
              flush();
              push(`(Embedded frame from ${host}; its contents follow the page.)`);
            }
            return;
          }
          if (el.getAttribute('aria-hidden') === 'true' && !el.matches('input,select,textarea,button')) return;
          const style = styleOf(el);
          if (style.display === 'none') return;
          const block = BLOCK.test(style.display) || /^H[1-6]$/.test(el.tagName) || el.tagName === 'BR';
          if (block) flush();
          let now = inside;
          if (!inside && style.visibility !== 'hidden' && interactive(el, style)) {
            const r = el.getBoundingClientRect();
            const toggle = el.tagName === 'INPUT' && /^(checkbox|radio)$/i.test(el.type);
            // Sites often lay a transparent input over a styled label (Amazon's Add to Cart), so
            // native controls count even when see-through.
            const native = /^(INPUT|BUTTON|SELECT)$/.test(el.tagName);
            const visible = r.width >= 2 && r.height >= 2 && (parseFloat(style.opacity) >= 0.05 || toggle || native);
            if (visible) {
              if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password') password = true;
              if (near(r)) {
                flush();
                count++;
                listed.add(el);
                push(`[${refFor(el)}] ${describe(el)}`);
              } else if (r.bottom <= -vh * 0.5) above++;
              else below++;
              now = true;
            }
          }
          if (/^H[1-6]$/.test(el.tagName) && !now && !el.querySelector('a[href],button,input,select,[role="button"],[role="link"]')) {
            const text = clean(el.innerText);
            const r = el.getBoundingClientRect();
            if (text && near(r)) { push('#'.repeat(+el.tagName[1]) + ' ' + clip(text, 160)); }
            return;
          }
          if (el.tagName === 'SELECT') return;
          if (el.shadowRoot) for (const child of el.shadowRoot.childNodes) visit(child, now, skip);
          for (const child of el.childNodes) visit(child, now, skip);
          if (block) flush();
        }

        const body = document.body || document.documentElement;
        const dialog = openDialog();
        if (dialog && dialog.modal) {
          visit(dialog.el, false);
        } else if (dialog) {
          visit(dialog.el, false);
          flush();
          push('(The page behind the popup:)');
          visit(body, false, dialog.el);
        } else {
          visit(body, false);
        }
        flush();

        const scope = dialog && dialog.modal ? dialog.el : body;
        const header = [];
        if (!args.frame) {
          const scrollY = Math.round(window.scrollY);
          const height = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
          header.push(
            `URL: ${location.href}`,
            `Title: ${clip(clean(document.title), 120)}`,
            `Scroll: ${scrollY}px of ${height}px; screen is ${vh}px tall.` + (scrollY > 8 ? '' : ' At the top.') + (scrollY + vh >= height - 8 ? ' At the bottom.' : ''),
          );
        }
        if (dialog) {
          const what = JSON.stringify(clip(name(dialog.el), 80));
          header.push((dialog.modal ? `A dialog is open (${what}); only it is shown below. Close it to reach the page.` : `A popup is open (${what}); it's shown first, then the page.`) + closeHint(dialog.el));
        } else if (!args.frame) {
          const layer = cover();
          if (layer) header.push(`Something covers most of the screen (${JSON.stringify(clip(clean(layer.innerText), 80))}).` + closeHint(layer));
        }
        if (password) header.push('This page asks for a password. Unless the user gave you one for this site, ask them to sign in (ask_user with kind "sign_in").');
        if (captcha) header.push('This page shows a CAPTCHA or bot check. Ask the user to complete it (ask_user with kind "verify").');
        const progress = steps(scope);
        if (progress) header.push('Steps: ' + progress);
        const said = messages(scope);
        if (said.length) header.push('Page messages:\n' + said.map(m => '- ' + m).join('\n'));
        const missing = needed(scope);
        if (missing.length) header.push('Still needed (required and empty, or rejected): ' + missing.join('; '));

        const footer = [];
        if (truncated) footer.push('(More below: scroll or use find_text to reach it.)');
        const map = outline(scope, vh);
        if (above || map.above.length) footer.push('Above: ' + (map.above.length ? map.above.join(' · ') : '') + (above ? ` (${above} more controls)` : ''));
        if (below || map.below.length) footer.push('Further down: ' + (map.below.length ? map.below.join(' · ') : '') + (below ? ` (${below} more controls)` : ''));
        // Fields outside the state, so a form's earlier or later parts are never a surprise.
        const fields = deepAll(scope, FIELDS).filter(el => !listed.has(el) && shown(el) && (el.type || '').toLowerCase() !== 'search');
        const many = fields.length > 30;
        const off = fields.filter(el => !many || isRequired(el) || !/^(checkbox|radio)$/i.test(el.type || el.getAttribute('role') || ''));
        if (off.length) {
          const rows = off.slice(0, 60).map(el => `[${refFor(el)}] ${describe(el)} (${el.getBoundingClientRect().top < 0 ? 'above' : 'below'})`);
          footer.push('Form fields off screen:\n' + rows.join('\n') + (off.length > 60 ? `\n(…${off.length - 60} more)` : ''));
        }
        const tail = footer.length ? '\n' + footer.join('\n') : '';
        const head = header.length ? header.join('\n') + '\n---\n' : '';
        const out = { ok: true, elements: count, password, captcha, frames, fid: window.__auxFrameID || null };
        return { ...out, text: head + lines.join('\n') + tail };
      }

      function get(ref) {
        const el = refs.get(+ref);
        if (!el) throw new Error(`There's no element [${ref}] on this page. Use a number from the newest page state.`);
        if (!el.isConnected) { refs.delete(+ref); throw new Error(`Element [${ref}] is gone; the page changed. Use the newest page state.`); }
        return el;
      }

      // Waits until `el` stops moving: a smooth scroll has finished, or there was nothing to scroll.
      async function still(el, cap) {
        const start = performance.now();
        let last = null, calm = 0;
        while (performance.now() - start < cap) {
          await frame();
          const r = el.getBoundingClientRect();
          if (last && Math.abs(r.top - last.top) < 0.5 && Math.abs(r.left - last.left) < 0.5) { if (++calm >= 2) return; } else calm = 0;
          last = r;
        }
      }

      async function reveal(el) {
        const r = el.getBoundingClientRect();
        if (r.top >= 70 && r.bottom <= window.innerHeight - 130 && r.left >= 0 && r.right <= window.innerWidth) return;
        // Short hops glide; long ones jump, since a long smooth scroll only adds waiting.
        const far = Math.abs(r.top - window.innerHeight / 2) > window.innerHeight * 1.2;
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: reduced() || far ? 'instant' : 'smooth' });
        await still(el, far ? 120 : 320);
      }

      // Points at the control, scrolls it into view while the ring follows, and waits for both to land.
      async function approach(el, verb, text, end = false) {
        UI.point(el, verb, text, end);
        await reveal(el);
        await UI.land();
      }

      function orderTotal() {
        const body = clean(document.body ? document.body.innerText : '');
        const total = body.match(/(order total|grand total|total \(|total:|you pay|amount due)[^$€£¥]{0,30}[$€£¥]\s?[\d.,]+/i);
        return total ? clean(total[0]) : null;
      }

      // A form that takes a card: submitting it pays, whatever language its button is in.
      function pays(form) {
        return !!form && Array.from(form.elements || []).some(field => {
          const auto = (field.getAttribute('autocomplete') || '').toLowerCase();
          const hint = [field.name, field.id, field.getAttribute('aria-label'), field.placeholder].join(' ').toLowerCase();
          return /cc-(number|csc|exp)/.test(auto) || /(cvv|cvc|card.?number|security.?code)/.test(hint);
        });
      }

      const SUBMITS = 'button[type=submit],input[type=submit],input[type=image],button:not([type])';

      function isSubmitButton(el) {
        return !!el && ((el.tagName === 'BUTTON' && el.type === 'submit') ||
          (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'image')));
      }

      // HTML's default button for a form: the first submit button in tree order whose form owner is `form`,
      // including external buttons linked with the `form` attribute.
      function defaultSubmitter(form) {
        const root = (form.getRootNode && form.getRootNode()) || document;
        if (root && typeof root.querySelectorAll === 'function') {
          for (const candidate of root.querySelectorAll('button,input')) {
            if (candidate.form === form && isSubmitButton(candidate)) return candidate;
          }
        }
        return Array.from(form.elements || []).find(isSubmitButton) || null;
      }

      const formOwner = el => el && ('form' in el ? el.form : el.closest?.('form'));

      function resolveSubmission(el) {
        const form = formOwner(el);
        if (!form) return { form: null, submitter: null, canSubmit: false };
        if (isSubmitButton(el)) return { form, submitter: el, canSubmit: !el.matches(':disabled') };
        if (el.tagName === 'BUTTON' || (el.tagName === 'INPUT' && /^(button|reset)$/i.test(el.type || ''))) {
          return { form, submitter: null, canSubmit: false };
        }
        const submitter = defaultSubmitter(form);
        if (submitter) return { form, submitter, canSubmit: !submitter.matches(':disabled') };
        return { form, submitter: null, canSubmit: true };
      }

      // A control that opens a menu or a composer (Reply that opens a box) rather than sending.
      function opens(el) {
        const popup = (el.getAttribute('aria-haspopup') || '').toLowerCase();
        return (popup !== '' && popup !== 'false') || el.hasAttribute('aria-expanded');
      }

      // A control that acts when pressed: a button or a menu item. A link navigates instead (X's sidebar "Post").
      function actionable(el) {
        const role = (el.getAttribute('role') || '').toLowerCase();
        if (role === 'link' || (el.tagName === 'A' && !role)) return false;
        return el.tagName === 'BUTTON' || el.matches('input[type=submit],input[type=button],input[type=image]')
          || ['button', 'menuitem', 'menuitemradio', 'menuitemcheckbox'].includes(role);
      }

      // Whether a control sits with a message field (a comment box, a chat's composer), where Submit sends.
      function nearComposer(el) {
        for (let node = el.parentElement, depth = 0; node && depth < 6; node = node.parentElement, depth++) {
          if (node.querySelector('textarea,[contenteditable=""],[contenteditable=true],[role=textbox]')) return true;
        }
        return false;
      }

      function inspect({ ref }) {
        const el = get(ref);
        return {
          ok: true,
          label: clip(name(el), 120),
          kind: kind(el),
          sensitive: sensitive(el),
          secret: secret(el),
          disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'),
          url: location.href,
          title: clip(clean(document.title), 120),
          total: orderTotal(),
          pays: el.matches(SUBMITS) && pays(el.form),
          submits: !!(el.form && el.matches(SUBMITS)),
          opens: opens(el),
          actionable: actionable(el),
          inComposer: nearComposer(el),
        };
      }

      // Keep destination details in the isolated content world. A disabled button
      // can become enabled while typing without changing what was inspected.
      const inspections = new WeakMap();
      let nextInspection = 0;
      function submissionAction(form, button) {
        if (!form) return null;
        // A named control can shadow form.action or form.method.
        const readForm = key => Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, key).get.call(form);
        const action = button?.hasAttribute('formaction') ? button.formAction : readForm('action');
        const method = button?.hasAttribute('formmethod') ? button.formMethod : readForm('method');
        return JSON.stringify([action, method, button?.name, button?.value]);
      }

      // What Enter in this field (or the focused one) would submit: the form's resolved submitter stands in for the key.
      function submitting({ ref }) {
        const el = ref == null ? document.activeElement : get(ref);
        const resolved = resolveSubmission(el);
        const button = resolved.submitter;
        const inspection = ++nextInspection;
        if (el) inspections.set(el, { inspection, form: resolved.form, button, action: submissionAction(resolved.form, button) });
        if (!resolved.form || (!button && !resolved.canSubmit)) return { ok: true, form: false, inspection };
        return { ok: true, form: true, submits: true, inspection, formRef: refFor(resolved.form), submitterRef: button ? refFor(button) : null,
          label: button ? clip(name(button), 120) : '', opens: button ? opens(button) : false,
          actionable: true, inComposer: button ? nearComposer(button) : false, pays: pays(resolved.form), url: location.href, total: orderTotal() };
      }

      // What's at the control's center, when it's something else laid over it.
      function coveringAt(el) {
        const r = el.getBoundingClientRect();
        const top = el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!top || top === el || el.contains(top) || top.contains(el)) return null;
        const label = top.closest('label');
        if (label && (label.control === el || label.contains(el))) return null;
        return top;
      }

      async function click({ ref }) {
        const el = get(ref);
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
          const missing = needed(document.body || document.documentElement);
          throw new Error(`[${ref}] “${clip(name(el), 40)}” is disabled, so tapping it does nothing.` + (missing.length
            ? ` The page still needs: ${missing.join('; ')}.`
            : ' It usually waits on an earlier step: look above for an unfinished field, option or section, and read Page messages.'));
        }
        await approach(el, 'Tap', clip(name(el), 34));
        if (el.tagName === 'A' && el.target && el.target !== '_self') el.target = '_self';
        let over = coveringAt(el);
        if (over) {
          // Sticky headers and bottom bars cover controls near the edges; centering usually clears them.
          el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          await frame();
          over = coveringAt(el);
        }
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const top = el.ownerDocument.elementFromPoint(x, y);
        const target = top && (top === el || el.contains(top)) ? top : el;
        let covered = null;
        if (over) {
          const layer = over.closest('[role=dialog],[aria-modal=true],dialog') || over;
          covered = clip(name(over) || over.tagName.toLowerCase(), 60) + closeHint(layer.parentElement || layer);
        }
        const base = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0 };
        const pointer = { ...base, pointerId: 1, pointerType: 'touch', isPrimary: true };
        const link = target.closest('a[href]');
        const navigation = window.navigation;
        let navigates = false;
        const onNavigate = event => { if (!event.hashChange && !event.downloadRequest) navigates = true; };
        navigation?.addEventListener('navigate', onNavigate);
        UI.press();
        try {
          target.dispatchEvent(new PointerEvent('pointerdown', pointer));
          target.dispatchEvent(new MouseEvent('mousedown', base));
          if (typeof el.focus === 'function') el.focus({ preventScroll: true });
          target.dispatchEvent(new PointerEvent('pointerup', pointer));
          target.dispatchEvent(new MouseEvent('mouseup', base));
          if (typeof target.click === 'function') target.click();
          else target.dispatchEvent(new MouseEvent('click', base));
          await Promise.resolve();
        } finally {
          navigation?.removeEventListener('navigate', onNavigate);
          UI.rest();
        }
        // Older WebKit does not expose Navigation. The link itself still tells us to
        // look for a load rather than return an unchanged snapshot of the old page.
        if (link && !link.hasAttribute('download') && /^https?:/i.test(link.href)) {
          const destination = new URL(link.href);
          const current = new URL(location.href);
          if (destination.origin !== current.origin || destination.pathname !== current.pathname
              || destination.search !== current.search || !destination.hash) navigates = true;
        }
        // Toggles and text fields don't load pages, so there's no navigation to wait for.
        const stays = (el.tagName === 'INPUT' && !/^(submit|image)$/i.test(el.type)) || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
          || (el.tagName === 'LABEL' && !!el.control && !/^(submit|image)$/i.test(el.control.type || ''));
        return { ok: true, label: clip(name(el), 80), covered, stays, navigates };
      }

      function setValue(el, value) {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      }

      function key(target, key) {
        const mapped = key === 'Space' ? ' ' : key;
        const codes = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, Home: 36, End: 35, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, ' ': 32 };
        const init = { key: mapped, code: mapped === ' ' ? 'Space' : mapped, keyCode: codes[mapped] || 0, which: codes[mapped] || 0, bubbles: true, cancelable: true, composed: true };
        const down = target.dispatchEvent(new KeyboardEvent('keydown', init));
        const press = down && (mapped === 'Enter' || mapped === ' ') ? target.dispatchEvent(new KeyboardEvent('keypress', init)) : true;
        target.dispatchEvent(new KeyboardEvent('keyup', init));
        return down && press;
      }

      function triggerFormSubmit(el, submitterRef, formRef, inspection) {
        const resolved = resolveSubmission(el);
        // An inspected form with no submit button uses its own action. A button added
        // during typing must not replace that action or receive a synthetic click.
        const form = formRef == null ? resolved.form : refs.get(+formRef);
        const submitter = submitterRef != null ? refs.get(+submitterRef) : formRef == null ? resolved.submitter : null;
        const inspected = inspections.get(el);
        function checkInspection() {
          if (inspection == null) return;
          if (inspected?.inspection !== inspection || inspected.form !== form || inspected.button !== submitter ||
              inspected.action !== submissionAction(form, submitter) || formOwner(el) !== form ||
              (submitter && (!submitter.isConnected || submitter.form !== form))) {
            throw new Error('The form action changed. Inspect it again before submitting.');
          }
        }
        // A changed form can have its own Enter listener. Check before dispatch
        // and again after the page's keyboard handlers, before synthesizing a click.
        checkInspection();
        let alreadySubmitted = false, alreadyClicked = false, navigated = false;
        const onSubmit = () => { alreadySubmitted = true; };
        const onClick = () => { alreadyClicked = true; };
        const onNavigate = event => { if (!event.hashChange && !event.downloadRequest) navigated = true; };
        const navigation = window.navigation;
        resolved.form?.addEventListener('submit', onSubmit, true);
        submitter?.addEventListener('click', onClick, true);
        navigation?.addEventListener('navigate', onNavigate);
        let allowed = true;
        try {
          allowed = key(el, 'Enter');
        } finally {
          resolved.form?.removeEventListener('submit', onSubmit, true);
          submitter?.removeEventListener('click', onClick, true);
          navigation?.removeEventListener('navigate', onNavigate);
        }
        if (alreadySubmitted || alreadyClicked || navigated) return true;
        if (!allowed) return false;
        checkInspection();
        if (!form?.isConnected || form !== resolved.form || formOwner(el) !== form) return false;
        if (submitter || submitterRef != null) {
          if (!submitter?.isConnected || !isSubmitButton(submitter) || submitter.form !== resolved.form ||
              submitter.matches(':disabled')) return false;
          submitter.click();
        } else if (formRef != null || resolved.canSubmit) {
          HTMLFormElement.prototype.requestSubmit.call(form);
        } else {
          return false;
        }
        return true;
      }

      // Types in a few quick bursts so it reads as typing, in about a tenth of a second.
      async function typeInto(el, value, append) {
        const start = append ? el.value : '';
        const bursts = reduced() ? 1 : Math.min(value.length, 5);
        let done = 0;
        if (!value.length) {
          setValue(el, start);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
        }
        for (let i = 1; i <= bursts; i++) {
          const upto = Math.round(value.length * i / bursts);
          const chunk = value.slice(done, upto);
          done = upto;
          setValue(el, start + value.slice(0, upto));
          el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: chunk }));
          if (i < bursts) await sleep(16);
        }
        const last = value.slice(-1);
        if (last) el.dispatchEvent(new KeyboardEvent('keyup', { key: last, bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }

      // Key by key, for fields that build their value from key events and undo anything else.
      function typeByKeys(el, value, append) {
        if (!append) {
          setValue(el, '');
          el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
        }
        for (const ch of value) {
          const init = { key: ch, bubbles: true, cancelable: true, composed: true };
          if (!el.dispatchEvent(new KeyboardEvent('keydown', init))) continue;
          el.dispatchEvent(new KeyboardEvent('keypress', init));
          if (el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: ch }))) {
            setValue(el, el.value + ch);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: ch }));
          }
          el.dispatchEvent(new KeyboardEvent('keyup', init));
        }
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }

      // Letters and digits only, so a field that formats what's typed ("(555) 123-4567") still matches.
      const essence = s => String(s || '').replace(/[^\p{L}\p{N}@.]/gu, '').toLowerCase();

      async function type({ ref, text, clear, append: appendFlag, submit, allowSecret, submitterRef, formRef, inspection }) {
        const el = get(ref);
        const privateField = secret(el);
        if (privateField && allowSecret !== true) throw new Error('That field is private (a password or sign-in code) and the user said no to typing into it. Ask them to fill it.');
        const value = String(text == null ? '' : text);
        await approach(el, 'Type', privateField ? '“•••”' : `“${clip(value, 30)}”`, true);
        el.focus({ preventScroll: true });
        let shows = null;
        const append = clear === false || appendFlag === true;
        if (el.isContentEditable) {
          const doc = el.ownerDocument;
          const win = doc.defaultView || window;
          const before = append ? (el.innerText || el.textContent || '') : '';
          const sel = win.getSelection && win.getSelection();
          if (sel) {
            const range = doc.createRange();
            range.selectNodeContents(el);
            if (append) range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          if (!append) doc.execCommand('selectAll', false);
          doc.execCommand('insertText', false, value);
          await sleep(0);
          const want = essence(before + value);
          const actual = () => el.innerText || el.textContent || '';
          if (want && !essence(actual()).includes(want)) {
            const inputType = append ? 'insertText' : 'insertReplacementText';
            const ok = el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType, data: value }));
            if (ok && !essence(actual()).includes(want)) {
              if (append) el.appendChild(doc.createTextNode(value));
              else el.textContent = value;
              el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
            }
            await sleep(0);
          }
          if (want && !essence(actual()).includes(want)) shows = clip(actual(), 80);
        } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
          const before = append ? el.value : '';
          await typeInto(el, value, append);
          await sleep(0);
          const want = essence(before + value);
          if (want && !essence(el.value).includes(want)) {
            typeByKeys(el, value, append);
            await sleep(0);
          }
          if (want && !essence(el.value).includes(want)) shows = clip(el.value, 80);
        } else {
          UI.hide();
          throw new Error(`[${ref}] isn't a text field. Click it first if it opens one.`);
        }
        let submitted = false;
        if (submit) {
          await sleep(20);
          UI.say('Enter');
          UI.press();
          submitted = triggerFormSubmit(el, submitterRef, formRef, inspection);
        }
        UI.rest();
        const privateMismatch = shows != null && (privateField || sensitive(el));
        return { ok: true, label: clip(name(el), 80), submitted, privateMismatch,
          shows: privateMismatch ? null : shows, stays: !submit };
      }

      async function choose({ ref, option }) {
        const el = get(ref);
        if (el.tagName !== 'SELECT') throw new Error(`[${ref}] isn't a dropdown list. Click it to open it, then click the option in the new page state.`);
        const want = clean(String(option)).toLowerCase();
        const opts = Array.from(el.options);
        const match = opts.find(o => o.value.toLowerCase() === want || clean(o.text).toLowerCase() === want)
          || opts.find(o => clean(o.text).toLowerCase().startsWith(want))
          || opts.find(o => clean(o.text).toLowerCase().includes(want));
        if (!match) throw new Error(`No option matches "${option}". The options are: ${opts.map(o => clean(o.text)).slice(0, 100).join(' | ')}`);
        await approach(el, 'Choose', clip(clean(match.text), 30));
        UI.press();
        el.focus({ preventScroll: true });
        setValue(el, match.value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        UI.rest();
        return { ok: true, label: clip(name(el), 60), chose: clean(match.text) };
      }

      function scrollable(el, horizontal = false) {
        const s = styleOf(el);
        return horizontal
          ? /(auto|scroll)/.test(s.overflowX) && el.scrollWidth > el.clientWidth + 20
          : /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 20;
      }

      async function scroll({ direction, ref }) {
        if (ref != null) {
          const el = get(ref);
          await approach(el, 'Here', clip(name(el), 34));
          UI.rest();
          return { ok: true, stays: true, scrolled: true };
        }
        UI.hide();
        const horizontal = direction === 'left' || direction === 'right';
        const sign = (direction === 'up' || direction === 'left') ? -1 : 1;
        const behavior = reduced() ? 'instant' : 'smooth';
        const dialog = openDialog();
        let target = null;
        if (dialog && dialog.modal) target = [dialog.el, ...deepAll(dialog.el, '*')].find(el => scrollable(el, horizontal)) || null;
        if (horizontal) {
          const beforeX = window.scrollX;
          let scrolledEl = target;
          if (!scrolledEl && (sign > 0 || window.scrollX > 0)) {
            if (sign < 0 && window.scrollX < 2) window.scrollTo({ left: 0, behavior: 'instant' });
            else window.scrollBy({ left: sign * window.innerWidth * 0.8, behavior });
            await frame(); await frame();
          }
          let beforeElX = 0;
          if (scrolledEl || Math.abs(window.scrollX - beforeX) < 0.5) {
            let el = scrolledEl || deepElementFromPoint(document, window.innerWidth / 2, window.innerHeight / 2);
            while (el && el !== document.body && !scrollable(el, true)) el = el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
            if (el && scrollable(el, true)) {
              scrolledEl = el;
              beforeElX = el.scrollLeft;
              el.scrollBy({ left: sign * el.clientWidth * 0.8, behavior });
            } else {
              scrolledEl = null;
            }
          }
          const start = performance.now();
          let last = -1, calm = 0;
          while (performance.now() - start < 600) {
            await frame();
            const x = scrolledEl ? scrolledEl.scrollLeft : window.scrollX;
            if (Math.abs(x - last) < 0.5) { if (++calm >= 2) break; } else calm = 0;
            last = x;
          }
          const moved = scrolledEl ? Math.abs(scrolledEl.scrollLeft - beforeElX) > 0.01 : Math.abs(window.scrollX - beforeX) > 0.01;
          return { ok: true, stays: true, scrolled: moved };
        }
        const beforeY = window.scrollY;
        let beforeTargetY = target ? target.scrollTop : 0;
        if (!target && (sign > 0 || window.scrollY > 0)) {
          if (sign < 0 && window.scrollY < 2) window.scrollTo({ top: 0, behavior: 'instant' });
          else window.scrollBy({ top: sign * window.innerHeight * 0.8, behavior });
          await frame(); await frame();
          if (Math.abs(window.scrollY - beforeY) <= 0.01) {
            let el = deepElementFromPoint(document, window.innerWidth / 2, window.innerHeight / 2);
            while (el && !scrollable(el)) el = el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
            target = el;
            beforeTargetY = target ? target.scrollTop : 0;
          }
        }
        if (target) target.scrollBy({ top: sign * target.clientHeight * 0.8, behavior });
        const start = performance.now();
        let last = -1, calm = 0;
        while (performance.now() - start < 600) {
          await frame();
          const y = target ? target.scrollTop : window.scrollY;
          if (Math.abs(y - last) < 0.05) { if (++calm >= 2) break; } else calm = 0;
          last = y;
        }
        const moved = target ? Math.abs(target.scrollTop - beforeTargetY) > 0.01 : Math.abs(window.scrollY - beforeY) > 0.01;
        return { ok: true, scrolled: moved };
      }

      async function press({ key: name, submitterRef, formRef, inspection }) {
        const target = document.activeElement || document.body;
        if (target !== document.body) { UI.point(target, 'Press', name); await UI.land(100); UI.press(); }
        if (name === 'Enter') {
          triggerFormSubmit(target, submitterRef, formRef, inspection);
        } else {
          key(target, name);
        }
        UI.rest(900);
        return { ok: true };
      }

      function* walkTextNodes(root) {
        if (!root) return;
        for (const child of root.childNodes) {
          if (child.nodeType === 3) {
            yield child;
          } else if (child.nodeType === 1 && !SKIP.has(child.tagName)) {
            if (child.tagName === 'IFRAME') {
              let doc = null;
              try { doc = child.contentDocument; } catch (e) {}
              if (doc && doc.body) yield* walkTextNodes(doc.body);
              continue;
            }
            if (child.shadowRoot) yield* walkTextNodes(child.shadowRoot);
            yield* walkTextNodes(child);
          }
        }
      }

      async function find({ text }) {
        const want = clean(String(text)).toLowerCase();
        if (!want) throw new Error('Nothing to find.');
        for (const node of walkTextNodes(document.body || document.documentElement)) {
          const content = clean(node.textContent);
          if (!content.toLowerCase().includes(want)) continue;
          const parent = node.parentElement || (node.getRootNode && node.getRootNode().host) || null;
          if (!parent) continue;
          const r = parent.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) continue;
          await approach(parent, 'Found', `“${clip(clean(String(text)), 30)}”`);
          UI.rest(1800);
          let context = parent;
          while (context.parentElement && clean(context.innerText).length < 160) context = context.parentElement;
          return { ok: true, found: true, context: clip(clean(context.innerText || context.textContent), 500) };
        }
        return { ok: true, found: false };
      }

      async function signInField() {
        const fields = deepAll(document, 'input');
        const visible = el => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2 && styleOf(el).visibility !== 'hidden'; };
        const user = fields.find(el => visible(el) && /(username|email)/.test((el.getAttribute('autocomplete') || '') + ' ' + el.type + ' ' + el.name + ' ' + el.id));
        const pass = fields.find(el => visible(el) && el.type === 'password');
        const el = user || pass;
        if (el) {
          await approach(el, 'Sign in here');
          UI.rest(8000);
        }
        return { ok: true, found: !!el };
      }

      // Shows the overlay on a control without acting, for previews.
      async function point({ ref, verb, text }) {
        const el = get(ref);
        await approach(el, verb || 'Tap', text == null ? clip(name(el), 34) : text);
        return { ok: true, stays: true };
      }

      // Resolves once the document is parsed and has stopped changing for `quiet` ms.
      async function settle({ quiet, timeout }) {
        const deadline = performance.now() + (timeout || 2000);
        while (document.readyState === 'loading' && performance.now() < deadline) await sleep(40);
        const left = Math.max(0, deadline - performance.now());
        return new Promise(resolve => {
          let timer;
          const done = () => { observer.disconnect(); clearTimeout(timer); clearTimeout(hard); resolve({ ok: true }); };
          const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(done, quiet || 300); });
          observer.observe(document, { subtree: true, childList: true, characterData: true });
          timer = setTimeout(done, quiet || 300);
          const hard = setTimeout(done, left);
        });
      }

      const ops = { snapshot, inspect, submitting, click, type, choose, scroll, press, find, signInField, point, settle };
      return {
        owner,
        async run(op, args, tint) {
          try {
            hosts = new Map();
            UI.tint(tint);
            const fn = ops[op];
            if (!fn) throw new Error('Unknown operation ' + op);
            return JSON.stringify(await fn(args || {}));
          } catch (error) {
            return JSON.stringify({ ok: false, error: String(error && error.message || error) });
          }
        },
      };
    })();
    """#
}
