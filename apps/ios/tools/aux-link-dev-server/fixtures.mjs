// DEVELOPMENT FIXTURES. None of this is real browser state; it only gives the phone
// something realistic to render while the desktop side of Aux Link is being built.

// Desktop's designed themes: the swatch, plus each mode's own shades and accent in `modes`.
const designed = (swatch, light, dark) => ({
  tint: swatch[0], colors: swatch.length > 1 ? swatch : [], grain: 0, tintStrength: 1, mode: 'auto',
  modes: { light: { colors: light[0], accent: light[1] }, dark: { colors: dark[0], accent: dark[1] } },
});
const themes = {
  ocean: designed(['#1F7AE0', '#2BC0B4'], [['#CFE4F7', '#CDEDEA'], '#125FA8'], [['#10263F', '#0C2F35'], '#6DABDD']),
  graphite: designed(['#5B6270'], [['#E8E9EC'], '#4B5160'], [['#22252B'], '#AEB6C4']),
  aurora: designed(['#2FD69A', '#5B8DEF'], [['#CFEFE1', '#D6E0F8'], '#00695A'], [['#0C2B26', '#172145'], '#6EF2B8']),
};

const minutesAgo = (now, minutes) => new Date(now.getTime() - minutes * 60_000);

/** Deterministic for a given `now`, so test vectors stay stable. */
export function createDevState(now = new Date()) {
  const spaces = [
    { id: 'space-personal', name: 'Personal', icon: '🏠', theme: themes.ocean, order: 0 },
    { id: 'space-work', name: 'Work', icon: '💼', theme: themes.graphite, order: 1 },
    { id: 'space-research', name: 'Research', icon: '🔬', theme: themes.aurora, order: 2 },
  ];

  const pin = (id, spaceID, title, url, order) => ({ id, spaceID, title, url, order });
  const pins = [
    pin('pin-gmail', 'space-personal', 'Gmail', 'https://mail.google.com/mail/u/0/', 0),
    pin('pin-calendar', 'space-personal', 'Calendar', 'https://calendar.google.com/', 1),
    pin('pin-hn', 'space-personal', 'Hacker News', 'https://news.ycombinator.com/', 2),
    pin('pin-github', 'space-work', 'GitHub', 'https://github.com/', 0),
    pin('pin-linear', 'space-work', 'Linear', 'https://linear.app/', 1),
    pin('pin-figma', 'space-work', 'Figma', 'https://www.figma.com/files/recent', 2),
    pin('pin-vercel', 'space-work', 'Vercel', 'https://vercel.com/dashboard', 3),
    pin('pin-arxiv', 'space-research', 'arXiv', 'https://arxiv.org/list/cs.AI/recent', 0),
    pin('pin-wikipedia', 'space-research', 'Wikipedia', 'https://en.wikipedia.org/', 1),
  ];

  const tab = (id, spaceID, title, url, minutes, isActive = false) => ({
    id, spaceID, title, url, lastActiveAt: minutesAgo(now, minutes), isActive,
  });
  const tabs = [
    tab('tab-1', 'space-work', 'Pull requests · example/field-notes', 'https://github.com/pulls', 2, true),
    tab('tab-2', 'space-work', 'AUX-142 Aux Link pairing · Linear', 'https://issues.example.org/notes/142', 9),
    tab('tab-3', 'space-work', 'Phone companion – Figma', 'https://design.example.org/phone', 31),
    tab('tab-4', 'space-personal', 'Inbox (3) - Gmail', 'https://mail.google.com/mail/u/0/#inbox', 14),
    tab('tab-5', 'space-personal', 'Hacker News', 'https://news.ycombinator.com/', 47),
    tab('tab-6', 'space-personal', 'Weather - Birmingham, AL', 'https://weather.com/weather/today/l/Birmingham+AL', 180),
    tab('tab-7', 'space-research', 'Noise protocol framework', 'https://noiseprotocol.org/noise.html', 65),
    tab('tab-8', 'space-research', 'RFC 5869 - HKDF', 'https://www.rfc-editor.org/rfc/rfc5869', 66),
  ];

  const chats = [
    { id: 'chat-1', title: 'Summarize the Aux Link PR', updatedAt: minutesAgo(now, 4), status: 'working' },
    { id: 'chat-2', title: 'Book a table for Friday', updatedAt: minutesAgo(now, 22), status: 'needsApproval' },
    { id: 'chat-3', title: 'Compare HKDF and PBKDF2', updatedAt: minutesAgo(now, 95), status: 'unread' },
  ];

  const message = (id, role, text, minutes, citations = []) => ({ id, role, text, createdAt: minutesAgo(now, minutes), citations });
  const messages = {
    'chat-1': [
      message('msg-1', 'user', 'Summarize the open Aux Link pull request.', 5),
      message('msg-2', 'assistant', '(Dev fixture) The PR adds an encrypted phone link with QR pairing. I am still reading the diff.', 4),
    ],
    'chat-2': [
      message('msg-3', 'user', 'Book a table for two on Friday at 7.', 23),
      message('msg-4', 'assistant', '(Dev fixture) I found a table at 7:15. Approve and I will confirm it.', 22),
    ],
    'chat-3': [
      message('msg-5', 'user', 'How is HKDF different from PBKDF2?', 96),
      message('msg-6', 'assistant', '(Dev fixture) HKDF expands key material that is already strong; PBKDF2 stretches weak passwords. [1]', 95, [
        { id: 1, title: 'RFC 5869 - HKDF', url: 'https://www.rfc-editor.org/rfc/rfc5869' },
      ]),
    ],
  };

  return {
    revision: 1,
    spaces,
    pins,
    tabs,
    agent: { name: 'Aux', look: 'ocean' },
    chats,
    messages,
  };
}

export function snapshotOf(state, isoDate) {
  return {
    revision: state.revision,
    spaces: state.spaces,
    pins: state.pins,
    tabs: state.tabs.map((t) => ({ ...t, lastActiveAt: isoDate(t.lastActiveAt) })),
    agent: state.agent,
    chats: state.chats.map((c) => ({ ...c, updatedAt: isoDate(c.updatedAt) })),
  };
}

export function messagesOf(state, chatID, isoDate) {
  return state.messages[chatID]?.map((m) => ({ ...m, createdAt: isoDate(m.createdAt) }));
}
