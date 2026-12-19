const root = document.documentElement;
root.dataset.extension = chrome.runtime.id;
// The first document must reach the background worker before any toolbar
// action or later visit has had a chance to wake it up.
browser.runtime.sendMessage('first-document').then(answer => {
  root.dataset.worker = answer === 'ready' ? answer : 'missing';
}, error => { root.dataset.worker = error.message; });
root.dataset.count = Number(root.dataset.count || 0) + 1;
chrome.runtime.onMessage.addListener(message => {
  if (message === 'action') root.dataset.action = 'clicked';
});
browser.storage.local.get('marker').then(async ({marker}) => {
  await browser.storage.local.set({marker: 'saved'});
  root.dataset.storage = marker || 'fresh';
}).catch(error => { root.dataset.storage = error.message; });
