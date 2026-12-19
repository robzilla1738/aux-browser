// Setup's art: one of getaux.co's glow tiles (aux-web components/home/home.tsx, "Six things, one window") beside every
// step. Soft light in the step's colour, airy at the edges and deepest at its heart, with the little moving light of
// the part of Aux the step sets up: the twelve words lit in turn for the recovery key, things arriving for Import, warm curtains for passwords, a sidebar swapping Spaces
// for the look, a page being read for the Mac's permissions, a field of points for the models. The tile stays while
// the steps change, and its colour moves from one step's to the next (setup.css); only its motif is new. Decoration:
// the step names itself in words beside it.
import {ArtTile, type ArtMotif} from '../kit/ArtTile.tsx';
import {HeroMark} from './Frame.tsx';
import type {Step} from './steps.ts';

const MOTIFS: Record<Step, ArtMotif> = {glance: 'mark', 'recovery-key': 'seal', restore: 'binary', 'import-browser': 'comets', 'import-password': 'streaks', 'make-it-yours': 'spaces', permissions: 'read', ai: 'dots', 'bring-work': 'comets', support: 'heart', done: 'mark'};

/** The tile beside the steps (kit/ArtTile.tsx); its hue is the page's (SetupApp.tsx), and the mark builds itself here. */
export function StepArt({step}: {step: Step}) {
  const motif = MOTIFS[step];
  return (
    <ArtTile className="setup-art" motif={motif} motifKey={step}>
      {motif === 'mark' ? <HeroMark /> : undefined}
    </ArtTile>
  );
}
