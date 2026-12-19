chrome.runtime.onMessage.addListener((request, sender, reply) => {
  if (!sender.tab || (request !== 'popup' && request !== 'panel')) return;
  const result = request === 'popup'
    ? chrome.action.openPopup({windowId: sender.tab.windowId})
    : chrome.sidePanel.open({tabId: sender.tab.id});
  result.then(() => reply(null), error => reply(error.message));
  return true;
});
