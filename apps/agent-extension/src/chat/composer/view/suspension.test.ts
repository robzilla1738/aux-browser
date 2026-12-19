// Ask-first confirmation, approval, and needs-you cards (Suspension.tsx).
import assert from 'node:assert/strict';
import path from 'node:path';
import {after, test} from 'node:test';
import {Window} from 'happy-dom';
import type {ViteDevServer} from 'vite';
import {slice} from '../../../platform/slice.ts';
import type {Chat, Session} from '../../session/store.ts';

const browser = new Window({url: 'http://localhost/'});
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'getComputedStyle'] as const)
  Object.defineProperty(globalThis, name, {value: name === 'window' ? browser : browser[name as 'document'], configurable: true, writable: true});
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});

let vite: ViteDevServer;
let react: typeof import('react');
let act: typeof import('react').act;
let renderCard: (props: {chat: Chat; waiting: NonNullable<Session['suspension']>; isAnswering: boolean; readFile?: (chatId: string, file: string, limits: Record<string, string>, signal?: AbortSignal) => Promise<Response>}) => Promise<void>;
let unmount = () => {};

{
  const {createServer} = await import('vite');
  vite = await createServer({configFile: false, root: path.join(import.meta.dirname, '../../../..'), appType: 'custom', logLevel: 'error', server: {middlewareMode: true, hmr: false, ws: false}, optimizeDeps: {noDiscovery: true, include: []}});
  const {SuspensionCard} = (await vite.ssrLoadModule('/src/chat/composer/view/Suspension.tsx')) as typeof import('./Suspension.tsx');
  const {VisualChatContext, VisualHostContext} = (await vite.ssrLoadModule('/src/chat/visual/context.ts')) as typeof import('../../visual/context.ts');
  react = await import('react');
  const {createRoot} = await import('react-dom/client');
  act = react.act;
  const host = browser.document.body.appendChild(browser.document.createElement('div')) as unknown as HTMLElement;
  const root = createRoot(host);
  unmount = () => act(() => root.unmount());
  renderCard = async ({chat, waiting, isAnswering, readFile}) => {
    await act(async () =>
      root.render(
        react.createElement(
          VisualHostContext,
          {value: readFile ? {readFile} : {}},
          react.createElement(
            VisualChatContext,
            {value: chat.session.get()?.id},
            react.createElement(SuspensionCard, {chat, waiting, isAnswering}),
          ),
        ),
      ),
    );
  };
}
after(() => (unmount(), vite.close()));

function fakeChat(sessionId = 'chat-1') {
  const answers: unknown[] = [];
  const session = slice<Session | undefined>({id: sessionId, status: 'suspended', permissionMode: 'guard'});
  const chat = {
    session,
    answer: async (response: unknown) => void answers.push(response),
  } as unknown as Chat;
  return {chat, answers};
}

test('ConfirmationCard renders offerAlways with site, sends always: true, displays screenshot via readFile, and resets across suspensionId changes', async () => {
  const {chat, answers} = fakeChat();
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => {
    const next = `blob:shot-${createdUrls.length + 1}`;
    createdUrls.push(next);
    return next;
  };
  URL.revokeObjectURL = url => void revokedUrls.push(url);
  try {
    const readCalls: [string, string][] = [];
    const readFile = async (chatId: string, file: string) => {
      readCalls.push([chatId, file]);
      return new Response(new Blob([new Uint8Array([137, 80, 78, 71])], {type: 'image/png'}), {status: 200});
    };
    const waiting1: NonNullable<Session['suspension']> = {
      id: 's1',
      suspensionId: 's1',
      toolCallId: 'tc-shared',
      kind: 'action-confirmation',
      request: {
        title: 'Confirm click',
        message: 'Submit order',
        offerAlways: true,
        site: 'shop.example',
        artifact: {type: 'screenshot', path: 'artifacts/.confirm/confirm-123.png', alt: 'Checkout button'},
      },
    };
    await renderCard({chat, waiting: waiting1, isAnswering: false, readFile});
    await act(async () => void (await new Promise(resolve => setTimeout(resolve, 10))));

    assert.deepEqual(readCalls, [['chat-1', 'artifacts/.confirm/confirm-123.png']]);
    const img = browser.document.querySelector('.suspension__screenshot img') as unknown as HTMLImageElement;
    assert.ok(img, 'screenshot image renders');
    assert.equal(img.getAttribute('src'), 'blob:shot-1');
    assert.equal(img.getAttribute('alt'), 'Checkout button');

    const alwaysLabel = browser.document.querySelector('.suspension__always')!;
    assert.match(alwaysLabel.textContent ?? '', /Do not ask again on shop\.example/);
    const checkbox = alwaysLabel.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement;
    await act(async () => checkbox.click());
    assert.equal(checkbox.checked, true);

    const confirmBtn = [...browser.document.querySelectorAll('button')].find(btn => btn.textContent?.trim() === 'Confirm')!;
    await act(async () => (confirmBtn as unknown as HTMLButtonElement).click());
    assert.deepEqual(answers, [{verdict: 'confirm', always: true}]);

    // Sequential confirmation on the same toolCallId with a new suspensionId resets checkbox state and revokes prior blob URL.
    await renderCard({
      chat,
      waiting: {
        id: 's2',
        suspensionId: 's2',
        toolCallId: 'tc-shared',
        kind: 'action-confirmation',
        request: {title: 'Second action', offerAlways: true},
      },
      isAnswering: false,
      readFile,
    });
    const nextCheckbox = browser.document.querySelector('.suspension__always input[type="checkbox"]') as unknown as HTMLInputElement;
    assert.equal(nextCheckbox.checked, false, 'always checkbox resets for new suspensionId');
    assert.deepEqual(revokedUrls, ['blob:shot-1']);
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

test('ApprovalCard narrows ALWAYS_ASK to needs-you, fixes aria-busy, and guards shortcuts when isAnswering', async () => {
  const {chat, answers} = fakeChat();
  const consequential: NonNullable<Session['suspension']> = {
    suspensionId: 'a1',
    toolCallId: 'tc-1',
    kind: 'approval',
    request: {scope: {type: 'tool', tool: 'mac_act', args: {risk: 'consequential', action: 'Send email', site: 'mail.example'}}},
  };
  await renderCard({chat, waiting: consequential, isAnswering: false});
  assert.ok(browser.document.querySelector('.suspension__always'), 'consequential offers Do not ask again when canGrant omitted');

  // While answering: aria-busy="true" and keyboard shortcuts are ignored.
  await renderCard({chat, waiting: consequential, isAnswering: true});
  const option = browser.document.querySelector('.suspension__option')!;
  assert.equal(option.getAttribute('aria-busy'), 'true');
  const card = browser.document.querySelector('.suspension')!;
  await act(async () => void card.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true})));
  await act(async () => void card.dispatchEvent(new browser.KeyboardEvent('keydown', {key: '1', bubbles: true, cancelable: true})));
  assert.deepEqual(answers, [], 'shortcuts ignored while answering');

  // NeedsYouCard also ignores shortcuts while answering.
  const needsYou: NonNullable<Session['suspension']> = {
    suspensionId: 'n1',
    toolCallId: 'tc-1',
    kind: 'approval',
    request: {scope: {type: 'tool', tool: 'mac_act', args: {risk: 'needs-you', action: 'Complete CAPTCHA'}}},
  };
  await renderCard({chat, waiting: needsYou, isAnswering: true});
  const needsCard = browser.document.querySelector('.suspension')!;
  await act(async () => void needsCard.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', metaKey: true, bubbles: true, cancelable: true})));
  await act(async () => void needsCard.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true})));
  assert.deepEqual(answers, [], 'NeedsYouCard shortcuts ignored while answering');
});

test('a shell command card in Auto offers the exact command in its Project beside "this action", one or the other', async () => {
  const {chat, answers} = fakeChat();
  const command = (suspensionId: string, extra: Record<string, unknown>): NonNullable<Session['suspension']> => ({
    suspensionId, toolCallId: 'tc-1', kind: 'approval',
    request: {scope: {type: 'tool', tool: 'bash', args: {command: 'git push origin main', auxApproval: {source: 'cli', kind: 'command'}}}, ...extra},
  });
  await renderCard({chat, waiting: command('e1', {reason: 'Publish the changes', exactCommand: {command: 'git push origin main', project: 'Atlas'}}), isAnswering: false});
  const summary = browser.document.querySelector('.suspension__top')!;
  assert.equal(summary.getAttribute('tabindex'), '0');
  assert.ok(summary.textContent.indexOf('git push origin main') < summary.textContent.indexOf('Publish the changes'));
  await act(async () => void (summary.querySelector('button[aria-haspopup="dialog"]') as unknown as HTMLButtonElement).click());
  const dialog = summary.querySelector('dialog[open]')!;
  assert.equal(dialog.querySelector('pre')!.textContent, 'git push origin main');
  await act(async () => void dialog.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true})));
  assert.deepEqual(answers, [], 'viewing the full command never answers the card');
  await act(async () => void (dialog.querySelector('button') as unknown as HTMLButtonElement).click());
  const rows = [...browser.document.querySelectorAll('.suspension__always')];
  assert.deepEqual(rows.map(row => row.textContent), ['Do not ask again for this action', 'Do not ask again for git push origin main in Atlas'], 'the older option stays as it was');
  const [broad, exact] = rows.map(row => row.querySelector('input') as unknown as HTMLInputElement);
  await act(async () => void broad!.click());
  await act(async () => void exact!.click());
  assert.deepEqual([broad!.checked, exact!.checked], [false, true], 'picking one clears the other');
  await act(async () => void (browser.document.querySelector('.suspension__option') as unknown as HTMLButtonElement).click());
  assert.deepEqual(answers.at(-1), {verdict: 'allow', always: false, grant: 'command'});
  await act(async () => void (browser.document.querySelectorAll('.suspension__option')[1] as unknown as HTMLButtonElement).click());
  assert.deepEqual(answers.at(-1), {verdict: 'deny', always: false}, 'Deny keeps nothing');

  await renderCard({chat, waiting: command('e2', {exactCommand: {command: 'npm test', project: null}}), isAnswering: false});
  assert.equal(browser.document.querySelectorAll('.suspension__always')[1]?.textContent, 'Do not ask again for npm test in this chat');
  // A request answered once (a sub-agent's, a hand-off) offers neither.
  await renderCard({chat, waiting: command('e3', {once: true, exactCommand: {command: 'npm test', project: null}}), isAnswering: false});
  assert.equal(browser.document.querySelectorAll('.suspension__always').length, 0);
});

test('NeedsYouCard moves DOM focus with ArrowDown/ArrowUp so highlight and keyboard focus always agree (U3)', async () => {
  const {chat, answers} = fakeChat();
  const needsYou: NonNullable<Session['suspension']> = {
    suspensionId: 'n-focus',
    toolCallId: 'tc-focus',
    kind: 'approval',
    request: {scope: {type: 'tool', tool: 'mac_act', args: {risk: 'needs-you', action: 'Sign in to continue'}}},
  };
  await renderCard({chat, waiting: needsYou, isAnswering: false});
  const card = browser.document.querySelector('.suspension')!;
  const [doneBtn, skipBtn] = [...browser.document.querySelectorAll('button.suspension__option--choice')];
  assert.ok(doneBtn instanceof browser.HTMLButtonElement && skipBtn instanceof browser.HTMLButtonElement);
  assert.equal(doneBtn.getAttribute('data-chosen'), 'true');
  assert.equal(skipBtn.getAttribute('data-chosen'), null);

  // ArrowDown highlights AND focuses "Skip this step".
  await act(async () => void doneBtn.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true, cancelable: true})));
  assert.equal(browser.document.activeElement, skipBtn);
  assert.equal(skipBtn.getAttribute('data-chosen'), 'true');
  assert.equal(doneBtn.getAttribute('data-chosen'), null);

  // Activating the focused button sends SKIP, matching the visual highlight.
  await act(async () => void skipBtn.click());
  assert.deepEqual(answers.at(-1), {verdict: 'deny', always: false, decision: 'decline'});

  // ArrowUp highlights AND focuses "Done, continue".
  await act(async () => void skipBtn.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'ArrowUp', bubbles: true, cancelable: true})));
  assert.equal(browser.document.activeElement, doneBtn);
  assert.equal(doneBtn.getAttribute('data-chosen'), 'true');
  assert.equal(skipBtn.getAttribute('data-chosen'), null);

  // Command+Enter still triggers DONE and Escape still triggers SKIP.
  await act(async () => void card.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', metaKey: true, bubbles: true, cancelable: true})));
  assert.deepEqual(answers.at(-1), {verdict: 'allow', always: false, decision: 'once'});
  await act(async () => void card.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true})));
  assert.deepEqual(answers.at(-1), {verdict: 'deny', always: false, decision: 'decline'});

  // Typing in the reply field ignores ArrowDown/ArrowUp and submits on Enter.
  const replyInput = browser.document.querySelector('.suspension__reply-field');
  assert.ok(replyInput instanceof browser.HTMLInputElement);
  await act(async () => {
    replyInput.focus();
    Object.getOwnPropertyDescriptor(browser.HTMLInputElement.prototype, 'value')!.set!.call(replyInput, 'Use guest mode');
    replyInput.dispatchEvent(new browser.Event('input', {bubbles: true}));
  });
  await act(async () => void replyInput.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true, cancelable: true})));
  assert.equal(browser.document.activeElement, replyInput);
  await act(async () => void replyInput.dispatchEvent(new browser.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true})));
  assert.deepEqual(answers.at(-1), {verdict: 'deny', always: false, decision: 'reply', message: 'Use guest mode'});
});

test('duplicate secret labels keep their indices across Back, password digits do not pick, and typed answers preserve whitespace', async () => {
  const {chat, answers} = fakeChat();
  const options = (...labels: string[]) => labels.map(label => ({label}));
  const questions = [
    {header: 'Route', question: 'Which?', options: options('Same', 'Same', 'Third'), secret: true},
    {header: 'Title', question: 'Title?', options: options('Alpha', 'Beta')},
  ];
  await renderCard({chat, waiting: {id: 'duplicate-secret', toolCallId: 'form', kind: 'ask-user-question', request: {questions}}, isAnswering: false});
  const click = async (selector: string, index = 0) => act(async () => {
    (browser.document.querySelectorAll(selector)[index] as unknown as HTMLButtonElement).click();
  });
  await act(async () => {
    browser.document.querySelector('input[type=password]')!.dispatchEvent(new browser.KeyboardEvent('keydown', {key: '1', bubbles: true}));
  });
  assert.equal(browser.document.querySelectorAll('[role=radio]').length, 3);
  await click('[role=radio]', 1);
  assert.deepEqual([...browser.document.querySelectorAll('[role=radio]')].map(row => row.textContent), ['1Alpha', '2Beta']);
  const field = browser.document.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '  Alpha  ');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}));
  });
  await click('[role=radio]', 1);
  assert.equal(browser.document.querySelectorAll('[role=radio]')[1]?.getAttribute('aria-checked'), 'true');
  assert.deepEqual(answers, [], 'switching from a written draft waits for explicit submission');
  await click('.suspension__response > button');
  assert.equal(browser.document.querySelector('textarea')?.value, '  Alpha  ');
  await click('.suspension__back');
  assert.equal(browser.document.querySelectorAll('[role=radio]')[1]?.getAttribute('aria-checked'), 'true');
  await click('.suspension__submit');
  await click('.suspension__submit');
  assert.deepEqual(answers, [{answers: [
    {header: 'Route', answer: 'Same', selectedIndices: [1]},
    {header: 'Title', answer: '  Alpha  ', selectedIndices: []},
  ]}]);
});

test('confirmation shortcuts work from initial focus and respect the custom answer field', async () => {
  const {chat, answers} = fakeChat();
  const waiting = {id: 'keys', toolCallId: 'confirm', kind: 'action-confirmation', request: {offerAlways: true}};
  await renderCard({chat, waiting, isAnswering: false});
  const card = browser.document.querySelector('.suspension')!;
  const key = async (value: string, init = {}) => act(async () => {
    browser.document.activeElement!.dispatchEvent(new browser.KeyboardEvent('keydown', {key: value, bubbles: true, cancelable: true, ...init}));
  });
  assert.equal(browser.document.activeElement, card);
  await key('Enter');
  await key('Escape');
  assert.deepEqual(answers, [{verdict: 'confirm'}, {verdict: 'deny'}]);
  const write = () => act(async () => {
    [...card.querySelectorAll('button')].find(button => button.textContent === 'Custom answer')!.click();
  });
  await write();
  await key('Enter');
  await key('Escape');
  assert.equal(card.querySelector('textarea'), null);
  assert.equal(browser.document.activeElement, card);
  await write();
  const field = card.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '  use preview  ');
    field.dispatchEvent(new browser.Event('input', {bubbles: true}));
  });
  await key('Enter', {shiftKey: true});
  assert.equal(answers.length, 2);
  await key('Enter');
  assert.deepEqual(answers.at(-1), {verdict: 'deny', instruction: 'use preview'});
});

test('MCP questions expose the server and web link and accept a numbered answer immediately', async () => {
  const {chat, answers} = fakeChat();
  const questions = [{question: 'Ready?', header: 'Ready', options: [{label: 'I opened it'}, {label: 'Not now'}]}];
  async function render(mode: 'url' | 'form', url: string) {
    await renderCard({chat, isAnswering: false, waiting: {
      id: mode + url, kind: 'ask-user-question', toolCallId: 'mcp', request: {questions,
        mcpElicitation: {server: 'Docs', mode, message: 'Review the request', url}},
    }});
  }
  await render('url', 'https://example.com/request');
  const card = browser.document.querySelector('.suspension')!;
  assert.equal(browser.document.activeElement, card);
  assert.match(card.textContent, /MCP · Docs/);
  assert.match(card.textContent, /Review the request/);
  const link = card.querySelector('a')!;
  assert.equal(link.href, 'https://example.com/request');
  assert.equal(link.target, '_blank');
  assert.match(link.rel, /noopener/);
  await act(async () => void card.dispatchEvent(new browser.KeyboardEvent('keydown', {key: '1', bubbles: true})));
  assert.deepEqual(answers, [{answers: [{header: 'Ready', answer: 'I opened it', selectedIndices: [0]}]}]);
  await render('url', 'javascript:alert(1)');
  assert.equal(browser.document.querySelector('.suspension a'), null);
  await render('form', 'https://example.com/request');
  assert.equal(browser.document.querySelector('.suspension a'), null);
});

test('repository hook approval identifies the repository, file, and each command before granting trust', async () => {
  const {chat, answers} = fakeChat();
  await renderCard({chat, isAnswering: false, waiting: {
    id: 'hooks', kind: 'approval', toolCallId: 'hooks', request: {scope: {tool: 'user_hooks', args: {
      action: 'Load hooks', workspaceRoot: '/project', hooksFile: '.aux/hooks.json', hookCount: 2, commands: ['build', 'check'],
    }}},
  }});
  const card = browser.document.querySelector('.suspension')!;
  assert.equal(browser.document.activeElement, card);
  assert.deepEqual([...card.querySelectorAll('code')].map(el => el.textContent), ['/project', '.aux/hooks.json', 'build', 'check']);
  assert.equal(card.querySelector('label')?.textContent, 'Always trust hooks in this repository');
  await act(async () => void card.querySelector('input')!.click());
  await act(async () => void card.dispatchEvent(new browser.KeyboardEvent('keydown', {key: '1', bubbles: true})));
  assert.deepEqual(answers, [{verdict: 'allow', always: true}]);
});
