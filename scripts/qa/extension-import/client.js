(async () => {
  const family = 'QA_FAMILY';
  const run = 'QA_RUN';
  const popup = location.pathname === '/popup.html';
  const card = document.getElementById(family);
  if (!card || document.body.dataset.run !== run) return;

  const show = (state, message) => {
    card.dataset.state = state;
    card.querySelector('strong').textContent = state;
    card.querySelector('output').textContent = message;
  };

  let stage = 'Background message';
  try {
    const nonce = crypto.randomUUID();
    const source = popup ? 'popup' : 'content';
    const response = await QA_API.runtime.sendMessage({run, nonce, source});
    if (response?.family !== family || response.nonce !== nonce || response.source !== source) {
      throw new Error('Unexpected response');
    }

    stage = 'Local storage';
    const {visits = 0} = await QA_API.storage.local.get('visits');
    if (!popup) await QA_API.storage.local.set({visits: visits + 1});
    const saved = (await QA_API.storage.local.get('visits')).visits ?? 0;
    if (saved !== visits + (popup ? 0 : 1)) throw new Error('Visit count did not persist');
    card.dataset.visits = saved;
    show('Passed', 'Background replied · Saved visits ' + saved);
  } catch (error) {
    show('Failed', stage + ' — ' + error.message);
  }
})();
