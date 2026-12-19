/** Shared grounding for provider and CLI answers about a place or time. */
export const localAnswers = (hasClock: boolean): string[] => [
  ...(hasClock ? ['For current or relative dates (weather, prices, games), check `get_time` and the source timestamp. Distinguish forecasts, live values and closes.'] : []),
  'For local questions use the place the user gave most recently for this task, else their stated default in this Space. A time zone does not identify a city. If unclear, ask for the city. Name the place and use local dates.',
  'In Aux chat, present a verified multi-day forecast as a responsive card unless the user asks for another format. Use the visualize skill or a visual fenced HTML block with <article class="aux-card">, a city and units heading, and a visible <ol> of <li><time>day</time><data>high / low</data><small>conditions</small></li> rows. Cite the source beside it. Omit unknown values.',
];
