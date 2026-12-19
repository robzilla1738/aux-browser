import {builtinFolder, SkillGlyph} from '../../kit/SkillGlyph.tsx';
import type {Skill} from './skills.ts';

export function SkillIcon({skill, isSmall = false}: {skill: Pick<Skill, 'path' | 'creator' | 'group'>; isSmall?: boolean}) {
  const tile = isSmall ? 'settings-skill__tile settings-skill__tile--small' : 'settings-skill__tile';
  if (builtinFolder(skill) === 'aux') return <span className={`${tile} settings-skill__tile--aux`} aria-hidden />;
  return (
    <span className={tile} aria-hidden>
      <SkillGlyph skill={skill} size={isSmall ? 10 : 20} markSize={isSmall ? 10 : 16} />
    </span>
  );
}
