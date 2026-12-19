import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {renderToStaticMarkup} from 'react-dom/server';
import type {ViteDevServer} from 'vite';
import type {ChatItem} from './chat-row.ts';
import type {CodeStatus, ThreadSubject} from '../chat/code/code.ts';
import {standInApp} from './stand-in.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'Element',
  'Node',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'localStorage',
  'KeyboardEvent',
  'Event',
] as const) {
  Object.defineProperty(globalThis, name, {
    value: name === 'window' ? browser : (browser as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class {
    observe() {}
    disconnect() {}
    unobserve() {}
  },
  IntersectionObserver: class {
    #cb: (entries: {isIntersecting: boolean; boundingClientRect: {width: number; height: number}; intersectionRect: {width: number; height: number}}[]) => void;
    constructor(cb: (entries: {isIntersecting: boolean; boundingClientRect: {width: number; height: number}; intersectionRect: {width: number; height: number}}[]) => void) {
      this.#cb = cb;
    }
    observe() {
      this.#cb([{isIntersecting: true, boundingClientRect: {width: 400, height: 300}, intersectionRect: {width: 400, height: 300}}]);
    }
    disconnect() {}
    unobserve() {}
  },
});

let vite: ViteDevServer;
let chatsPageMod: typeof import('./ChatsPage.tsx');
let chatRowMod: typeof import('./chat-row.ts');
let chatPageMod: typeof import('./ChatPage.tsx');
let codeCardMod: typeof import('../chat/code/CodeCard.tsx');
let codePartsMod: typeof import('../chat/code/parts.tsx');
let projectDialogMod: typeof import('../settings/pages/ProjectDialog.tsx');
let developersMod: typeof import('../settings/pages/Developers.tsx');

{
  const {createServer} = await import('vite');
  vite = await createServer({
    configFile: false,
    root: path.join(import.meta.dirname, '../..'),
    appType: 'custom',
    logLevel: 'error',
    server: {middlewareMode: true, hmr: false, ws: false},
    optimizeDeps: {noDiscovery: true, include: []},
  });
  chatsPageMod = (await vite.ssrLoadModule('/src/app/ChatsPage.tsx')) as typeof import('./ChatsPage.tsx');
  chatRowMod = (await vite.ssrLoadModule('/src/app/chat-row.ts')) as typeof import('./chat-row.ts');
  chatPageMod = (await vite.ssrLoadModule('/src/app/ChatPage.tsx')) as typeof import('./ChatPage.tsx');
  codeCardMod = (await vite.ssrLoadModule('/src/chat/code/CodeCard.tsx')) as typeof import('../chat/code/CodeCard.tsx');
  codePartsMod = (await vite.ssrLoadModule('/src/chat/code/parts.tsx')) as typeof import('../chat/code/parts.tsx');
  projectDialogMod = (await vite.ssrLoadModule('/src/settings/pages/ProjectDialog.tsx')) as typeof import('../settings/pages/ProjectDialog.tsx');
  developersMod = (await vite.ssrLoadModule('/src/settings/pages/Developers.tsx')) as typeof import('../settings/pages/Developers.tsx');
}
after(() => vite.close());

async function mount(node: React.ReactNode) {
  const container = browser.document.createElement('div');
  browser.document.body.innerHTML = '';
  browser.document.body.appendChild(container);
  let root!: ReturnType<typeof createRoot>;
  await act(async () => {
    root = createRoot(container as unknown as HTMLElement);
    root.render(node);
    await new Promise(resolve => setTimeout(resolve, 40));
  });
  return {
    container,
    async settle() {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 40));
      });
    },
    async unmount() {
      await act(async () => root.unmount());
    },
  };
}

test('zero-clutter ChatsPage hides Needs you, Working shelf, Thread groups, and settle drop zone when empty', async () => {
  const idleChats: ChatItem[] = [
    {id: 'c1', title: 'Write quarterly brief', updatedAt: new Date().toISOString(), status: 'idle'},
    {id: 'c2', title: 'Review budget', updatedAt: new Date().toISOString(), status: 'idle'},
  ];
  const {env: base} = await standInApp();
  const env = {
    ...base,
    daemon: {
      ...base.daemon,
      query: async (proc: string) => {
        if (proc === 'sessions.listPreviewItems') return idleChats;
        if (proc === 'sessions.needsYou') return {items: [], count: 0};
        if (proc === 'projects.list') return [];
        return [];
      },
    },
  };

  const mounted = await mount(React.createElement(chatsPageMod.ChatsPage, {env}));
  try {
    assert.equal(browser.document.querySelector('[data-chip="needs-you"]'), null, 'Needs you pill absent when count === 0');
    assert.equal(browser.document.querySelector('.app-working-shelf'), null, 'Working shelf absent when no running chats');
    assert.equal(browser.document.querySelector('.app-thread-group'), null, 'Thread groups absent when ungrouped');
    assert.equal(browser.document.querySelector('.app-settle-drop'), null, 'Settle drop zone absent at rest');
  } finally {
    await mounted.unmount();
  }
});

test('ChatsPage shows Needs you pill, Working shelf, Thread groups, and handles 1-9 / J / K / L triage', async () => {
  const nowIso = new Date().toISOString();
  const chats: ChatItem[] = [
    {id: 'w1', title: 'Run integration suite', updatedAt: nowIso, status: 'running'},
    {
      id: 'n1',
      title: 'Deploy staging',
      updatedAt: nowIso,
      status: 'suspended',
      suspension: {kind: 'secret-request'},
      needsYouReason: 'secret',
    },
    {id: 'n2', title: 'Fix billing PR', updatedAt: nowIso, status: 'errored', needsYouReason: 'error'},
    {id: 'g1', title: 'API schema v2', updatedAt: nowIso, status: 'idle', groupId: 'grp_rel', groupName: 'Release 1.2'},
    {id: 'g2', title: 'Migration notes', updatedAt: nowIso, status: 'idle', groupId: 'grp_rel', groupName: 'Release 1.2'},
    {id: 'settled1', title: 'Old merged PR', updatedAt: nowIso, status: 'idle', settledAt: nowIso},
  ];
  const opened: string[] = [];
  const mutations: Array<{proc: string; input: unknown}> = [];
  const {env: base} = await standInApp();
  const env = {
    ...base,
    openChat: (id: string) => {
      opened.push(id);
    },
    daemon: {
      ...base.daemon,
      query: async (proc: string) => {
        if (proc === 'sessions.listPreviewItems') return chats;
        if (proc === 'sessions.needsYou') {
          return {
            items: [
              {sessionId: 'n1', title: 'Deploy staging', projectId: null, reason: 'secret', updatedAt: nowIso},
              {sessionId: 'n2', title: 'Fix billing PR', projectId: null, reason: 'error', updatedAt: nowIso},
            ],
            count: 2,
          };
        }
        if (proc === 'projects.list') return [];
        return [];
      },
      mutate: async (proc: string, input?: unknown) => {
        mutations.push({proc, input});
        return {};
      },
    },
  };

  // Pure triage reducer checks
  assert.deepEqual(
    chatsPageMod.resolveTriageKeyAction('1', {orderedIds: ['w1', 'n1'], needsYouIds: ['n1', 'n2'], focusedId: null, inNeedsYouView: false}),
    {kind: 'open', sessionId: 'n1'},
  );
  assert.deepEqual(
    chatsPageMod.resolveTriageKeyAction('j', {orderedIds: ['n1', 'n2'], needsYouIds: ['n1', 'n2'], focusedId: 'n1', inNeedsYouView: true}),
    {kind: 'focus', sessionId: 'n2'},
  );
  assert.deepEqual(
    chatsPageMod.resolveTriageKeyAction('l', {orderedIds: ['n1', 'n2'], needsYouIds: ['n1', 'n2'], focusedId: 'n1', inNeedsYouView: true}),
    {kind: 'dismiss', sessionId: 'n1', nextFocusId: 'n2'},
  );

  // Secret request status mark check
  assert.deepEqual(chatRowMod.statusMark(chats[1]!), {kind: 'badge', text: 'Awaiting secret'});

  const mounted = await mount(React.createElement(chatsPageMod.ChatsPage, {env}));
  try {
    const needsChip = browser.document.querySelector('[data-chip="needs-you"]');
    assert.ok(needsChip, 'Needs you pill shown when N > 0');
    assert.match(needsChip.textContent ?? '', /Needs you · 2/);

    const workingShelf = browser.document.querySelector('.app-working-shelf');
    assert.ok(workingShelf, 'Working shelf shown when running threads exist');
    assert.equal(browser.document.querySelectorAll('[data-row="w1"]').length, 1, 'working thread not duplicated in day groups');

    const groupEl = browser.document.querySelector('.app-thread-group');
    assert.ok(groupEl, 'Thread group rendered when grouped threads exist');
    assert.match(groupEl.textContent ?? '', /Release 1\.2/);

    // Settled thread is hidden from active list by default
    assert.equal(browser.document.querySelector('[data-row="settled1"]'), null, 'settled thread hidden from default view');

    // Keyboard `1` opens first Needs You thread
    await act(async () => {
      browser.window.dispatchEvent(new browser.KeyboardEvent('keydown', {key: '1', bubbles: true}));
    });
    assert.deepEqual(opened, ['n1']);

    // Switch to Needs you view and verify 1-9 keycaps + `L` dismiss
    await act(async () => {
      (needsChip as unknown as HTMLButtonElement).click();
    });
    await mounted.settle();
    assert.equal(browser.document.querySelectorAll('.app-triage-key').length, 2);

    await act(async () => {
      browser.window.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'l', bubbles: true}));
    });
    await mounted.settle();
    assert.ok(mutations.some(m => m.proc === 'sessions.dismissNeedsYou'));
  } finally {
    await mounted.unmount();
  }
});

test('SubjectChip renders 0 bytes when unlinked and compact monochrome chip for PR and Issue', () => {
  const emptyHtml = renderToStaticMarkup(
    React.createElement(chatPageMod.SubjectChip, {subject: null, onOpen: () => {}}),
  );
  assert.equal(emptyHtml, '', 'unlinked subject renders zero pixels');

  const prSubject: ThreadSubject = {
    kind: 'pull',
    number: 412,
    title: 'Add stacked rebase',
    url: 'https://github.com/o/r/pull/412',
    state: 'open',
    checks: 'passing',
    review: 'approved',
    unresolvedComments: 2,
  };
  const prHtml = renderToStaticMarkup(
    React.createElement(chatPageMod.SubjectChip, {subject: prSubject, onOpen: () => {}}),
  );
  assert.match(prHtml, /#412/);
  assert.match(prHtml, /Approved/);
  assert.match(prHtml, />2</);

  const issueSubject: ThreadSubject = {
    kind: 'issue',
    number: 88,
    title: 'Dark mode polish',
    url: 'https://github.com/o/r/issues/88',
    state: 'open',
  };
  const issueHtml = renderToStaticMarkup(
    React.createElement(chatPageMod.SubjectChip, {subject: issueSubject, onOpen: () => {}}),
  );
  assert.match(issueHtml, /#88/);
});

test('CodeCard hides Stack actions when unstacked, shows Stack Rebase/Merge when stacked, and offers Recreate worktree on missing folder', async () => {
  const renderCardWithStatus = async (status: CodeStatus, sessionId: string) => {
    const mutated: Array<{proc: string; input: unknown}> = [];
    const host = {
      api: {
        query: async (proc: string) => {
          if (proc === 'status') return status;
          if (proc === 'changes') return {since: 'turn', files: []};
          if (proc === 'openTargets') return {targets: []};
          return {};
        },
        mutate: async (proc: string, input: unknown) => {
          mutated.push({proc, input});
          if (proc === 'stackRebase') {
            return {ok: false, rebased: [], conflict: {branch: 'feat/part-2', onto: 'feat/part-1', files: ['src/app.ts'], message: 'conflict'}, skipped: []};
          }
          return {cwd: '/tmp/recreated', branch: 'feat/lost', recreated: true};
        },
      },
      sessionId,
      chat: {session: {get: () => ({id: sessionId, projectId: null, incognito: false})}, whileReading: async <T,>(w: Promise<T>) => w},
      toast() {},
      confirm() {},
      openTab() {},
      openBeside() {},
    };
    const mounted = await mount(
      React.createElement(
        codePartsMod.CodeHostContext.Provider,
        {value: host as never},
        React.createElement(codeCardMod.CodeCard, {isEnabled: true, isAgentBusy: false}),
      ),
    );
    return {mounted, mutated};
  };

  // Unstacked branch -> zero Stack menu actions (even when gitMenu is opened)
  const openMenus = () => act(() => {
    for (const menu of browser.document.querySelectorAll('.kit-menu[popover]')) {
      menu.dispatchEvent(Object.assign(new browser.Event('beforetoggle'), {newState: 'open'}) as never);
    }
  });
  const unstacked = await renderCardWithStatus({repo: true, root: '/repo', cwd: '/repo', branch: 'feat/solo', base: 'main', dirty: 0, ahead: 0, behind: 0}, 's-unstacked');
  try {
    await openMenus();
    assert.doesNotMatch(browser.document.body.innerHTML, /Stack rebase|Stack merge/);
  } finally {
    await unstacked.mounted.unmount();
  }

  // Stacked branch -> Stack rebase & Stack merge appear in gitMenu
  const stacked = await renderCardWithStatus(
    {
      repo: true,
      root: '/repo',
      cwd: '/repo',
      branch: 'feat/part-2',
      base: 'feat/part-1',
      dirty: 0,
      ahead: 1,
      behind: 0,
      stack: {
        stacked: true,
        rootBase: 'main',
        currentBranch: 'feat/part-2',
        layers: [
          {branch: 'feat/part-1', base: 'main', headSha: 'aaa', ahead: 1, behind: 0, isCurrent: false, worktreePath: null, pr: null},
          {branch: 'feat/part-2', base: 'feat/part-1', headSha: 'bbb', ahead: 1, behind: 0, isCurrent: true, worktreePath: '/repo', pr: null},
        ],
      },
    },
    's-stacked',
  );
  try {
    await openMenus();
    await stacked.mounted.settle();
    assert.match(browser.document.body.textContent ?? '', /Stack · 2 branches/);
    assert.match(browser.document.body.textContent ?? '', /Stack rebase/);
    assert.match(browser.document.body.textContent ?? '', /Stack merge/);
  } finally {
    await stacked.mounted.unmount();
  }

  // Missing worktree -> Recreate <branch> button calls recoverWorktree
  const missing = await renderCardWithStatus(
    {
      repo: false,
      missing: {cwd: '/repo/.git/aux-worktrees/s-missing', checkout: '/repo'},
      missingRecovery: {
        cwd: '/repo/.git/aux-worktrees/s-missing',
        checkout: '/repo',
        reason: 'folder-missing',
        originalBranch: 'feat/lost',
        branchExists: true,
        remoteBranchExists: false,
        baseBranch: 'main',
        prunable: true,
      },
    },
    's-missing',
  );
  try {
    const buttons = [...browser.document.querySelectorAll('button')];
    const recreateBtn = buttons.find(b => /Recreate feat\/lost/.test(b.textContent ?? ''));
    assert.ok(recreateBtn, 'Recreate worktree button rendered');
    await act(async () => (recreateBtn as unknown as HTMLButtonElement).click());
    await missing.mounted.settle();
    assert.ok(missing.mutated.some(m => m.proc === 'recoverWorktree'));
  } finally {
    await missing.mounted.unmount();
  }
});

test('mergeWorkspaceFolders merges existing .code-workspace roots and Developers renders Git & workflow settings', async () => {
  const merged = projectDialogMod.mergeWorkspaceFolders(['/work/existing'], {
    name: 'Platform',
    folders: [
      {path: '/work/existing', name: 'existing', exists: true},
      {path: '/work/web', name: 'web', exists: true},
      {path: '/work/gone', name: 'gone', exists: false},
    ],
    missing: ['/work/gone'],
    hasAuxJson: true,
  });
  assert.deepEqual(merged, {folders: ['/work/existing', '/work/web'], added: 1, missingCount: 1});

  const saved: Array<{key: string; value: unknown}> = [];
  const settingsData: Record<string, unknown> = {
    stripAiCoAuthoredBy: true,
    threadLifecycle: {autoSettleOnPrMerge: true, autoSettleIdleDays: 14},
  };
  const emptyPending = new Set<string>();
  const env = {
    settings: {
      settings: {get: () => settingsData, subscribe: () => () => {}},
      pending: {get: () => emptyPending, subscribe: () => () => {}},
      set: async (key: string, value: unknown) => {
        saved.push({key, value});
        settingsData[key] = value;
      },
    },
    daemon: {
      binding: async () => ({accountId: 0}),
      query: async (proc: string) => {
        if (proc === 'developers.checkCliInstallation') return {installed: false, updateAvailable: false, platform: 'darwin'};
        if (proc === 'developers.auxMcpStatus') return {agents: []};
        if (proc === 'remoteControl.status') return {status: 'disabled'};
        if (proc === 'accounts.get') return {mode: 'local'};
        return {};
      },
      mutate: async () => ({}),
    },
    host: {cliPictureUrl: ''},
    toaster: {show() {}},
    copy: async () => {},
    saveFile() {},
    open() {},
    navigate() {},
  };

  const mounted = await mount(React.createElement(developersMod.Developers, {env: env as never}));
  try {
    const text = browser.document.body.textContent ?? '';
    assert.match(text, /Git & workflow/);
    assert.match(text, /Strip AI Co-Authored-By on merge/);
    assert.match(text, /Auto-settle when PR merges/);
    assert.match(text, /Auto-settle idle threads/);
    const stripSwitch = browser.document.querySelector('input[role="switch"][aria-label="Strip AI Co-Authored-By on merge"]') as unknown as HTMLInputElement | null;
    assert.ok(stripSwitch);
    await act(async () => stripSwitch.click());
    await mounted.settle();
    assert.deepEqual(saved[0], {key: 'stripAiCoAuthoredBy', value: false});
  } finally {
    await mounted.unmount();
  }
});
