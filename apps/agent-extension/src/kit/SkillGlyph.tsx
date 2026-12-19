// A skill's glyph, in the current colour: a brand's own mark from simple-icons (CC0, pinned) or Slack's media kit, a
// lucide glyph for what a built-in does, the Aux mark for Aux's own, and the skill glyph for a skill of the person's own.
// Settings draws it on a tile (settings/pages/SkillIcon.tsx); a skill's pill in a chat draws it bare.
import {AppWindow, Bell, ChartColumn, Eye, FilePen, FileText, FileType, Globe, ImagePlus, KeyRound, Network, Presentation, Puzzle, Radio, ScanSearch, Search, Sheet, ShieldCheck, WandSparkles, type LucideIcon} from 'lucide-react';
import {si1password, siBitwarden, siDashlane, siGmail, siGoogle, siGoogledocs, siGooglesheets, siImessage, siKakaotalk, siLastpass, siNotion, siX, siYoutube} from 'simple-icons';
import {SLACK_PATHS, SLACK_VIEWBOX} from './logos/slack.ts';

const MARKS: Readonly<Record<string, {path: string}>> = {
  '1password': si1password,
  bitwarden: siBitwarden,
  dashlane: siDashlane,
  'google-accounts': siGoogle,
  'google-docs': siGoogledocs,
  'google-gmail': siGmail,
  'google-sheets': siGooglesheets,
  imessage: siImessage,
  kakaotalk: siKakaotalk,
  lastpass: siLastpass,
  notion: siNotion,
  'x-twitter': siX,
  youtube: siYoutube,
};

const GLYPHS: Readonly<Record<string, LucideIcon>> = {
  'apple-passwords': KeyRound,
  chrome: AppWindow,
  'captcha-solver': ShieldCheck,
  channel: Radio,
  docx: FileText,
  'draft-preview': FilePen,
  'google-search': Search,
  'image-search': ScanSearch,
  imagegen: ImagePlus,
  'notification-activation': Bell,
  'password-manager': KeyRound,
  pdf: FileType,
  pptx: Presentation,
  'site-specific': Globe,
  'skill-creator': WandSparkles,
  swarm: Network,
  'visual-browse': Eye,
  visualize: ChartColumn,
  xlsx: Sheet,
};

export type SkillOfGlyph = {path: string; creator?: string | undefined};

/** The built-in folder a skill is, or undefined for one of the person's own. */
export function builtinFolder(skill: SkillOfGlyph): string | undefined {
  const isBuiltin = skill.creator === 'builtin' || skill.path.startsWith('builtin/');
  return isBuiltin ? skill.path.replace(/^builtin\//, '').split('/')[0]! : undefined;
}

/** `size` is a lucide glyph's, `markSize` a brand mark's, which fills more of its box. Aux's own skill is drawn by the
 * caller (it is a mask in the caller's styles), so it is not here. */
export function SkillGlyph({skill, size, markSize}: {skill: SkillOfGlyph; size: number; markSize: number}) {
  const folder = builtinFolder(skill);
  const mark = folder ? MARKS[folder] : undefined;
  const Glyph = (folder && GLYPHS[folder]) || Puzzle;
  if (folder === 'slack')
    return (
      <svg width={markSize} height={markSize} viewBox={SLACK_VIEWBOX} aria-hidden>
        {SLACK_PATHS.map(path => (
          <path key={path.d} d={path.d} fill="currentColor" />
        ))}
      </svg>
    );
  if (mark)
    return (
      <svg width={markSize} height={markSize} viewBox="0 0 24 24" aria-hidden>
        <path d={mark.path} fill="currentColor" />
      </svg>
    );
  return <Glyph size={size} strokeWidth={1.75} aria-hidden />;
}
