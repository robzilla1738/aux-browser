// Reply only to this synthetic package's two probes.
QA_API.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== QA_API.runtime.id || message?.run !== 'QA_RUN') return;
  if (message.source !== 'popup' && message.source !== 'content') return;
  reply({family: 'QA_FAMILY', source: message.source, nonce: message.nonce});
});
