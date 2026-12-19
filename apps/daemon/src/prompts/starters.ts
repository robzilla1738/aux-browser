import {lines} from './text.ts';

/** "Set up memory": learn about me from what you may use, save it organised, check it is enough for three tasks. */
export const NEW_TAB_SET_UP_MEMORY = lines(
  'Get to know me so you can help with less explaining. Use everything you have access to: your built-in skills, my browsing history, my chats and saved memories in other AI services, and web search.',
  'Save what you learn to your memory, organised by subject, so that you could:',
  '- write a message in my voice,',
  '- buy something for me on a site I haven\'t used before,',
  '- review a document and sign it for me.',
  'Before you save, judge whether what you found is enough for those three. If it isn\'t, fill the gaps first.',
  'You can save personal details such as my name, address, phone number and ID numbers: your memory stays on this Mac and is encrypted whenever it syncs.',
);

/** "Automate routines": find repeated manual work worth automating, suggest only strong candidates, offer to create one. */
export const NEW_TAB_AUTOMATE_ROUTINES = lines(
  'Look over my recent work for things I do by hand that you could take over as a routine. Good candidates are work I did at least twice in the last 30 days, with the same kind of inputs, steps I repeat the same way and a clear result or point where it\'s done; or a check, report, reminder or monitor that should run on a schedule.',
  'Judge each candidate and suggest only the strong ones, saying for each what it would do and when it would run.',
  'Routines can run on a schedule or start from a web push notification.',
  'End by offering to create one.',
);
