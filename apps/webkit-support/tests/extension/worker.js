chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id === chrome.runtime.id && message === 'first-document') reply('ready');
});
chrome.action.onClicked.addListener(tab => chrome.tabs.sendMessage(tab.id, 'action'));
