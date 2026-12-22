import {applyDocumentDirection} from '../strings/dir.ts';
import {t} from '../strings/t.ts';

/** The words of aux-studio.html, by each element's `data-text`. */
const words: Record<string, string> = {
  hide: t('Hide'), style: t('Style'), code: t('Code'),
  detached: t('Return to this site in the original tab to keep editing. You can still copy your code.'),
  conflict: t('Another window changed this site. Which settings should Site Studio use?'),
  latest: t('Use saved'), mine: t('Save mine'),
  site: t('This site'), page: t('This page'),
  pick: t('Pick an element'), introTitle: t('Hide any element'),
  typeface: t('Typeface'), original: t('Original'), system: t('System'), rounded: t('Rounded'), serif: t('Serif'), mono: t('Monospace'),
  resetStyle: t('Reset appearance'),
  css: t('Custom CSS'), scripts: t('Scripts run in an isolated world on the next page load. Only use code you trust with this site’s data.'),
  permission: t('Allow Aux user scripts'), reload: t('Reload site'), apply: t('Save code'),
  reset: t('Reset site'), resetTitle: t('Reset this site?'), cancel: t('Cancel'),
};

export function writePage() {
  applyDocumentDirection();
  for (const node of document.querySelectorAll<HTMLElement>('[data-text]')) node.textContent = words[node.dataset.text!]!;
  document.getElementById('enabled')!.ariaLabel = t('Apply site changes');
  document.querySelector('nav')!.ariaLabel = t('Tools');
  const scope = document.getElementById('scope')!;
  scope.ariaLabel = scope.title = t('Hide on');
  const undo = document.getElementById('undo')!;
  undo.ariaLabel = t('Undo');
  undo.title = t('Undo last change (⌘Z)');
  // The page menu's command, named as the browser names it.
  const zap = document.createElement('strong');
  zap.textContent = 'Zap element';
  const [before, after] = t('Pick an element to hide it or similar items. You can also right-click on the page and choose {1}.').split('{1}');
  document.getElementById('introDetail')!.append(before!, zap, after!);
}
