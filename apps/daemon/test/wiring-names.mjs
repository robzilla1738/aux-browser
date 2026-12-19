import {registerHooks} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const REPO = path.join(import.meta.dirname, '../../..');
const ROOTS = [path.join(REPO, 'apps/daemon/src/'), path.join(REPO, 'vendor/aux-daemon/')];
// Never read here: the supplied prompts and tool text, the integration modules, the bundled packages.
const SKIPPED = [/\/vendor\/aux-daemon\/tools\//, /\/prompts\.mjs$/, /\/schemas\.mjs$/, /integration\.mjs$/, /\/own-layer\/packages\//];
// `create…` factories, and the two that take their deps under another name.
const FACTORY = /^export\s+(?:async\s+)?function\s+(create\w*|serviceEventRefreshes|sessionSharing)\s*\(/gm;

const calls = [], sources = new Map(), optionalNames = new Set();
globalThis.__wiringNames = (url, name, fn) => function (...args) {
  // The apps/daemon/src files on the way to the call, nearest first (the factory's own file left out).
  const via = [...new Error().stack.matchAll(/(file:\/\/[^\s)]+?):\d+:\d+/g)].map(match => match[1])
    .filter(frame => frame !== url && frame.includes('/apps/daemon/src/')).map(frame => path.relative(path.join(REPO, 'apps/daemon/src'), fileURLToPath(frame)));
  const call = {url, name, args, via};
  calls.push(call);
  return call.result = fn.apply(this, args);
};

let shimmed = false;
/** Lets a test import apps/daemon/src as it is: rrule's package entry is a UMD bundle whose exports node can't name, so
 * it is given them (the bundle, built by esbuild, takes rrule's ESM build). */
export function loadableSource() {
  if (shimmed) return;
  shimmed = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== 'rrule') return nextResolve(specifier, context);
      const entry = fileURLToPath(nextResolve(specifier, context).url);
      const shim = `import {createRequire} from 'node:module'; const m = createRequire(${JSON.stringify(entry)})(${JSON.stringify(entry)});
        export const {RRule, RRuleSet, rrulestr, Frequency, Weekday} = m; export default m.RRule;`;
      return {url: `data:text/javascript,${encodeURIComponent(shim)}`, shortCircuit: true};
    },
  });
}

/** From now on, wraps every exported `create…` function declaration under apps/daemon/src and vendor/aux-daemon. */
export function recordFactories() {
  loadableSource();
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (!url.startsWith('file:')) return loaded;
      const file = fileURLToPath(url);
      if (!ROOTS.some(root => file.startsWith(root)) || SKIPPED.some(pattern => pattern.test(file)) || !/\.(m?js|ts)$/.test(file)) return loaded;
      const source = String(loaded.source);
      // A type's optional member may be absent (`name?:`, `name?(`).
      if (file.endsWith('.ts')) for (const match of source.matchAll(/\b([A-Za-z_$][\w$]*)\?\s*[:(]/g)) optionalNames.add(match[1]);
      const names = [...source.matchAll(FACTORY)].map(match => match[1]);
      if (!names.length) return loaded;
      sources.set(url, codeOf(source));
      return {...loaded, source: `${source}\n${names.map(name => `${name} = globalThis.__wiringNames(import.meta.url, '${name}', ${name});`).join('\n')}\n`};
    },
  });
}

const CLOSE = {'(': ')', '[': ']', '{': '}'};
/** `source` with comments, string text and regular expressions blanked (a template's `${…}` kept): only code is read. */
export const codeOf = source => scrub(source, 0, false)[0];
/** The code from `i`; with `inside`, up to the `}` that closes a template's `${` (returned with its index). */
function scrub(source, i, inside) {
  let out = '';
  for (let depth = 0; i < source.length; i++) {
    const char = source[i];
    if (char === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end - 1;
    } else if (char === '/' && source[i + 1] === '*') i = source.indexOf('*/', i) + 1;
    else if (char === '/' && /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof)\s*$/.test(out.slice(-12))) {
      for (let inClass = false, j = i + 1; j < source.length; j++) {
        if (source[j] === '\\') j++;
        else if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        else if (source[j] === '/' && !inClass || source[j] === '\n') {
          i = j;
          break;
        }
      }
      out += '/./';
    } else if (char === '"' || char === "'") {
      for (i++; i < source.length && source[i] !== char && source[i] !== '\n'; i++) if (source[i] === '\\') i++;
      out += '""';
    } else if (char === '`') {
      out += '`';
      for (i++; i < source.length && source[i] !== '`'; i++) {
        if (source[i] === '\\') i++;
        else if (source[i] === '$' && source[i + 1] === '{') {
          const [expression, end] = scrub(source, i + 2, true);
          out += ` ${expression} `;
          i = end;
        }
      }
      out += '`';
    } else if (inside && char === '}' && depth === 0) return [out, i];
    else {
      if (char === '{') depth++;
      else if (char === '}') depth--;
      out += char;
    }
  }
  return [out, i];
}

/** The index of the bracket closing the one at `start`, in code (codeOf's output). */
function closing(text, start) {
  const stack = [];
  for (let i = start; i < text.length; i++) {
    if (text[i] === '"' || text[i] === "'" || text[i] === '`') {
      const quote = text[i];
      for (i++; i < text.length && text[i] !== quote; i++) if (text[i] === '\\') i++;
    } else if (CLOSE[text[i]]) stack.push(CLOSE[text[i]]);
    else if (text[i] === stack.at(-1)) {
      stack.pop();
      if (!stack.length) return i;
    }
  }
  throw new Error('unbalanced brackets');
}
/** The first top-level index of `char` in `text` (`=>` and `==` are not `=`), or -1. */
function topIndex(text, char) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] in CLOSE) i = closing(text, i);
    else if (text[i] === '=' && (text[i + 1] === '>' || text[i + 1] === '=')) i++;
    else if (text[i] === char) return i;
  }
  return -1;
}
function topLevel(text) {
  const parts = [];
  for (let at; (at = topIndex(text, ',')) !== -1; text = text.slice(at + 1)) parts.push(text.slice(0, at));
  return [...parts, text].map(part => part.trim()).filter(Boolean);
}

/** The identifiers a parameter list binds: each one's path into the arguments, and whether it has a default. */
export function parameterLeaves(list) {
  const leaves = [];
  const pattern = (text, at, defaulted) => {
    text = text.trim();
    if (text.startsWith('{')) {
      const end = closing(text, 0), isDefaulted = defaulted || topIndex(text.slice(end + 1), '=') !== -1;
      for (const property of topLevel(text.slice(1, end))) {
        if (property.startsWith('...')) continue;
        const equals = topIndex(property, '='), head = equals === -1 ? property : property.slice(0, equals), colon = topIndex(head, ':');
        const key = (colon === -1 ? head : head.slice(0, colon)).trim(), hasDefault = isDefaulted || equals !== -1;
        if (colon === -1) leaves.push({name: key, at: [...at, key], hasDefault});
        else pattern(head.slice(colon + 1), [...at, key], hasDefault);
      }
      return;
    }
    const name = text.match(/^[A-Za-z_$][\w$]*/)?.[0];
    if (name) leaves.push({name, at, hasDefault: defaulted || topIndex(text, '=') !== -1 || /^[A-Za-z_$][\w$]*\?/.test(text)});
  };
  topLevel(list).forEach((parameter, index) => pattern(parameter, [index], false));
  return leaves;
}

/** A factory's parameter list and body in its code. */
export function factoryOf(code, name) {
  const match = new RegExp(`^export\\s+(?:async\\s+)?function\\s+${name}\\s*\\(`, 'm').exec(code);
  if (!match) throw new Error(`no declaration of ${name}`);
  const open = match.index + match[0].length - 1, shut = closing(code, open);
  let at = shut + 1;
  // A return type (`): Foo<{…}> {`) is skipped: the body is the first `{` outside its brackets that follows a type's end.
  if (/^\s*:/.test(code.slice(at))) {
    for (let depth = 0, typeEnded = false; at < code.length; at++) {
      const char = code[at];
      if (char === '<' || char === '(' || char === '[') depth++;
      else if ((char === '>' && code[at - 1] !== '=') || char === ')' || char === ']') {
        depth--;
        typeEnded = depth === 0;
      } else if (char === '{' && depth === 0 && typeEnded) break;
      else if (char === '{') {
        at = closing(code, at);
        typeEnded = depth === 0;
      } else if (/[\w$]/.test(char) && depth === 0) typeEnded = true;
    }
  } else at = code.indexOf('{', at);
  return {parameters: code.slice(open + 1, shut), body: code.slice(at, closing(code, at) + 1)};
}

/** Every `leaf.a.b…` read in `body`, and the reads the body guards (`typeof`, `!`, `if (`, `?.`, `??`, `&&`, a ternary). */
export function chains(body, leaf) {
  const found = [], guarded = new Set();
  for (const match of body.matchAll(new RegExp(`(?<![\\w$.])${leaf.replace(/\$/g, '\\$')}((?:\\??\\.[A-Za-z_$][\\w$]*)+)`, 'g'))) {
    const steps = [...match[1].matchAll(/(\?)?\.([A-Za-z_$][\w$]*)/g)].map(([, optional, key]) => ({key, optional: !!optional}));
    const before = body.slice(Math.max(0, match.index - 10), match.index), after = body.slice(match.index + match[0].length, match.index + match[0].length + 4);
    if (/(?:typeof\s+|!\s*|if\s*\(\s*)$/.test(before) || /^\s*(?:\?\.|\?\?|&&|\|\||\?(?![.?])|[!=]==?\s*undefined)/.test(after)) guarded.add(steps.map(step => step.key).join('.'));
    found.push(steps);
  }
  return {found, guarded};
}

/** Whether `body` checks `leaf` itself before relying on it (`if (leaf`, `&& leaf`, `leaf ?? …`, `typeof leaf`): it may be absent. */
const leafGuarded = (body, leaf) => new RegExp(`(?:\\bif\\s*\\(\\s*!?\\s*|&&\\s*!?\\s*|\\|\\|\\s*|typeof\\s+)${leaf}\\b(?!\\s*\\.)|(?<![\\w$.])${leaf}\\s*(?:\\?\\?|\\?\\.|&&|\\|\\||\\?(?![.?]))`).test(body);

/** Whether `leaf` is bound again inside `body` (a parameter, a const or let, a catch): its reads there may be another value's. */
const rebound = (body, leaf) => new RegExp(`(?:\\b(?:const|let|var)\\s+(?:\\{[^}]*\\b)?${leaf}\\b|[(,]\\s*${leaf}\\s*[,)=]|(?<![\\w$.])${leaf}\\s*=>|\\bcatch\\s*\\(\\s*${leaf}\\b)`).test(body);

/** Each recorded call's missing names: a leaf with no value and no default, or a chain its body reads that does not resolve. */
export function missingNames() {
  const out = [], seen = new Set();
  for (const {url, name, args, via} of calls) {
    const file = path.relative(REPO, fileURLToPath(url)), optional = url.endsWith('.ts') ? optionalNames : new Set();
    const report = label => {
      const key = `${file}:${name}:${label}:${via[0]}`;
      if (!seen.has(key)) seen.add(key) && out.push({file, factory: name, name: label, via});
    };
    let factory;
    try {
      factory = factoryOf(sources.get(url), name);
    } catch (error) {
      report(`(unread: ${error.message})`);
      continue;
    }
    for (const leaf of parameterLeaves(factory.parameters)) {
      let bound = args;
      for (const step of leaf.at) bound = bound?.[step];
      if (bound === undefined) {
        if (!leaf.hasDefault && !optional.has(String(leaf.at.at(-1))) && !leafGuarded(factory.body, leaf.name)) report(leaf.name);
        continue;
      }
      if (rebound(factory.body, leaf.name)) continue;
      const {found, guarded} = chains(factory.body, leaf.name);
      for (const steps of found) {
        let value = bound;
        for (const [index, {key, optional: step}] of steps.entries()) {
          if (value === null || (typeof value !== 'object' && typeof value !== 'function')) break;
          if (value[key] === undefined) {
            const label = steps.slice(0, index + 1).map(entry => entry.key).join('.');
            if (!step && !guarded.has(label) && !optional.has(key)) report(`${leaf.name}.${label}`);
            break;
          }
          value = value[key];
        }
      }
    }
  }
  return out;
}

const callsOf = factory => calls.filter(call => `${path.relative(REPO, fileURLToPath(call.url))}#${call.name}` === factory);
/** The arguments of each recorded call of `<file under the repository>#<name>`. */
export const argumentsOf = factory => callsOf(factory).map(call => call.args);
/** What each recorded call of `<file under the repository>#<name>` made. */
export const resultsOf = factory => callsOf(factory).map(call => call.result);

/** The members a type literal starting at `open` (`{`) declares, the optional ones (`name?`) left out. */
function members(code, open) {
  const inner = code.slice(open + 1, closing(code, open)), parts = [];
  let from = 0;
  for (let i = 0, depth = 0; i <= inner.length; i++) {
    const char = inner[i];
    if (char === '=' && inner[i + 1] === '>') i++;
    else if ('([{<'.includes(char)) depth++;
    else if (')]}>'.includes(char)) depth--;
    else if (i === inner.length || (depth === 0 && (char === ';' || char === ',' || char === '\n'))) {
      parts.push(inner.slice(from, i));
      from = i + 1;
    }
  }
  return parts.map(part => part.trim().match(/^(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*(\??)\s*[:(<]/)).filter(match => match && !match[2]).map(match => match[1]);
}
/** The block (`{…}`) that holds index `at` in `code`. */
function blockAround(code, at) {
  for (let depth = 0, i = at; i >= 0; i--) {
    if (code[i] === '}') depth++;
    else if (code[i] === '{' && depth-- === 0) return code.slice(i, closing(code, i) + 1);
  }
  return code;
}

/** Every store a src file names by an alias (`const store = chats(…)`, `const {store} = routineStore(…)`) or reads directly
 * (`chats(daemon, bindings).get(…)`): each read as a path from what the store's expression made (`['get']`,
 * `['store', 'getRoutine']`), from the alias's block, and each member a cast says it has. `kinds` maps a store's kind to the
 * pattern of the call that makes it (ending at its open parenthesis). */
export function storeReads(code, kinds, types = () => undefined) {
  const reads = [];
  const castAt = (text, at) => text.slice(at).match(/^\s*as\s+unknown\s+as\s+\{/);
  // The members of the named types a cast's type text joins (`as unknown as ServerChatStore`, `as Store & ChatSyncMembers`).
  // Only the type's top level: each `&`/`|` part that is a type literal, or a bare name (not `Record<…>`, `ReturnType<…>`).
  const named = typeText => {
    const out = [];
    for (let at = 0; at < typeText.length;) {
      at += typeText.slice(at).match(/^[\s&|]*/)[0].length;
      if (typeText[at] === '{') {
        out.push(...members(typeText, at));
        at = closing(typeText, at) + 1;
        continue;
      }
      const name = typeText.slice(at).match(/^[A-Za-z_$][\w$.]*/)?.[0];
      if (!name) break;
      at += name.length;
      if (typeText[at] === '<') for (let depth = 0; at < typeText.length; at++) {
        if (typeText[at] === '<') depth++;
        else if (typeText[at] === '>' && typeText[at - 1] !== '=' && --depth === 0) {
          at++;
          break;
        }
      } else out.push(...types(name) ?? []);
    }
    return out;
  };
  for (const [kind, {made}] of Object.entries(kinds)) {
    const declared = new RegExp(`(?:\\b(?:const|let)\\s+|,\\s*)(\\{[^}]*\\}|[A-Za-z_$][\\w$]*)\\s*=\\s*(?:await\\s+)?\\(?\\s*(?:${made.source})`, 'g');
    for (const match of code.matchAll(declared)) {
      // The alias is the store only when nothing is called on it first (`x = (createProjectStore(…) as …).get(…)` is a project).
      const end = closing(code, match.index + match[0].length - 1), rest = code.slice(end + 1);
      const cast = rest.match(/^\s*as\s+(?:unknown\s+as\s+)?/), after = cast ? afterType(rest, cast[0].length) : rest;
      if (/^\s*\)?\s*[.([]/.test(after)) continue;
      const block = blockAround(code, match.index), scope = block.slice(Math.max(0, block.indexOf(match[0])));
      const aliases = match[1].startsWith('{') ? parameterLeaves(match[1]).map(leaf => ({alias: leaf.name, at: leaf.at.slice(1)})) : [{alias: match[1], at: []}];
      if (cast && !match[1].startsWith('{')) for (const name of named(rest.slice(cast[0].length, rest.length - after.length))) reads.push({kind, alias: match[1], path: [name], cast: true});
      for (const {alias, at} of aliases) {
        if (kinds[kind].aliases && !kinds[kind].aliases.includes(alias)) continue;
        const {found, guarded} = chains(scope, alias);
        for (const steps of found) {
          const cut = steps.findIndex((step, index) => step.optional || guarded.has(steps.slice(0, index + 1).map(entry => entry.key).join('.')));
          reads.push({kind, alias, path: [...at, ...steps.slice(0, cut === -1 ? steps.length : cut).map(step => step.key)]});
        }
        for (const cast of scope.matchAll(new RegExp(`(?<![\\w$.])${alias}\\s+as\\s+unknown\\s+as\\s+\\{`, 'g'))) {
          for (const name of members(scope, cast.index + cast[0].length - 1)) reads.push({kind, alias, path: [...at, name], cast: true});
        }
      }
    }
    // Read on the expression itself: `chats(daemon, bindings).get(…)`, `routineStore(…).store as unknown as {getRoutine(…)}`.
    for (const match of code.matchAll(new RegExp(made.source, 'g'))) {
      if (/\b(?:function|import)\s*$/.test(code.slice(Math.max(0, match.index - 12), match.index))) continue;
      const end = closing(code, match.index + match[0].length - 1), chain = code.slice(end + 1).match(/^(?:\s*\.[A-Za-z_$][\w$]*)*/)[0];
      const steps = [...chain.matchAll(/\.([A-Za-z_$][\w$]*)/g)].map(step => step[1]), cast = castAt(code, end + 1 + chain.length);
      if (steps.length) reads.push({kind, alias: null, path: steps});
      if (cast) for (const name of members(code, end + chain.length + cast[0].length)) reads.push({kind, alias: null, path: [...steps, name], cast: true});
      const typed = !steps.length && code.slice(end + 1).match(/^\s*as\s+(?:unknown\s+as\s+)?(?!\{)/);
      if (typed) {
        const rest = code.slice(end + 1);
        for (const name of named(rest.slice(typed[0].length, rest.length - afterType(rest, typed[0].length).length))) reads.push({kind, alias: null, path: [name], cast: true});
      }
    }
  }
  return reads;
}

/** The text after the type that starts at `at` in `text` (a type literal, a name with its generics, joined by `&` or `|`). */
function afterType(text, at) {
  for (;;) {
    at += text.slice(at).match(/^\s*/)[0].length;
    if (text[at] === '{') at = closing(text, at) + 1;
    else {
      at += (text.slice(at).match(/^[A-Za-z_$][\w$.]*/) ?? [''])[0].length;
      if (text[at] === '<') for (let depth = 0; at < text.length; at++) {
        if (text[at] === '<') depth++;
        else if (text[at] === '>' && text[at - 1] !== '=' && --depth === 0) break;
      }
      if (text[at] === '>') at++;
      if (text[at] === '(') at = closing(text, at) + 1;
    }
    const join = text.slice(at).match(/^\s*[&|]\s*/);
    if (!join) return text.slice(at);
    at += join[0].length;
  }
}

/** The first step of `path` that does not resolve on `value`, or undefined when all do. */
export function unresolved(value, path) {
  for (const [index, key] of path.entries()) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined;
    if (value[key] === undefined) return path.slice(0, index + 1).join('.');
    value = value[key];
  }
  return undefined;
}

/** The members of every object type declared in `files` (`interface Name {…}`, `type Name = {…}`): `lookup(file)(name)`
 * gives the file's own declaration first, else any file's. */
export function typeMembers(files) {
  const own = new Map(), any = new Map();
  for (const {file, code} of files) {
    const here = new Map();
    for (const match of code.matchAll(/\b(?:interface\s+([A-Z][\w$]*)(?:<[^>{]*>)?(?:\s+extends\s+[^{]*)?\s*\{|type\s+([A-Z][\w$]*)(?:<[^>=]*>)?\s*=\s*\{)/g)) {
      const names = members(code, match.index + match[0].length - 1);
      here.set(match[1] ?? match[2], names);
      any.set(match[1] ?? match[2], names);
    }
    own.set(file, here);
  }
  return file => name => own.get(file)?.get(name) ?? any.get(name);
}

/** Every src file's code, read through the same scrubber (comments and strings blanked). */
export async function sourceCode() {
  const {readdirSync, readFileSync} = await import('node:fs');
  const root = path.join(REPO, 'apps/daemon/src');
  return readdirSync(root, {recursive: true}).filter(file => file.endsWith('.ts')).map(file => ({file, code: codeOf(readFileSync(path.join(root, file), 'utf8'))}));
}

/** The factories called so far, as `<file under the repository>#<name>`. */
export const recorded = () => new Set(calls.map(call => `${path.relative(REPO, fileURLToPath(call.url))}#${call.name}`));
