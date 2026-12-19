const statusText = document.querySelector('p');
function report(error) {
  statusText.textContent = error.message;
}
async function checkWindow() {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  const title = await chrome.tabs.sendMessage(tab.id, {surface: document.title});
  statusText.textContent = document.title + ' reached ' + title;
  const button = document.querySelector('button');
  if (button) {
    button.disabled = false;
    button.onclick = () => chrome.sidePanel.open({tabId: tab.id}).catch(report);
  }
}
checkWindow().catch(report);
