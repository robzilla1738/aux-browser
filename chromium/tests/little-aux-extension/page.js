// Only the local test page carries these controls.
const statusLabel = document.querySelector('[data-aux-window-check]');
if (statusLabel) {
  statusLabel.textContent = 'Content script ready';
  chrome.runtime.onMessage.addListener(({surface}, sender, reply) => {
    if (surface !== 'Popup' && surface !== 'Panel') return;
    statusLabel.textContent = surface + ' reached ' + document.title;
    reply(document.title);
  });
  for (const button of document.querySelectorAll('button[data-request]')) {
    button.onclick = async () => {
      statusLabel.textContent = 'Requesting ' + button.dataset.request;
      const error = await chrome.runtime.sendMessage(button.dataset.request);
      if (error) statusLabel.textContent = error;
    };
  }
}
