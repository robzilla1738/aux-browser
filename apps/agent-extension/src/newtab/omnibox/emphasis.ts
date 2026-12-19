
const SKIPPED = /[\s\-_/\\:]/;
/** One character as it is compared: no case, width or accent. */
const folded = (character: string): string => character.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().charAt(0);

/** For each character of `text`, whether it is emphasized. A word that does not match in full adds nothing. */
export function emphasized(text: string, typed: string): boolean[] {
  // Counted in UTF-16 units throughout, as `runs` cuts the text: an emoji before a match does not move its marks.
  const marks = Array.from({length: text.length}, () => false);
  const letters = text.split('').map(folded);
  for (const word of typed.split(/\s+/)) {
    const wanted = word.split('').filter(character => !SKIPPED.test(character)).map(folded);
    const found: number[] = [];
    for (let at = 0; at < letters.length && found.length < wanted.length; at++) if (!SKIPPED.test(text.charAt(at)) && letters[at] === wanted[found.length]) found.push(at);
    if (wanted.length && found.length === wanted.length) for (const at of found) marks[at] = true;
  }
  return marks;
}

/** The text cut into runs of emphasized and plain letters, for drawing. */
export function runs(text: string, typed: string): {text: string; isEmphasized: boolean}[] {
  const marks = emphasized(text, typed);
  const cut: {text: string; isEmphasized: boolean}[] = [];
  for (let at = 0; at < text.length; at++) {
    const last = cut.at(-1);
    if (last && last.isEmphasized === marks[at]) last.text += text.charAt(at);
    else cut.push({text: text.charAt(at), isEmphasized: marks[at]!});
  }
  return cut;
}
