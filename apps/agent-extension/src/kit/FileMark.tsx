import {Archive, File, FileText, Film, Music, Sheet} from 'lucide-react';
import {siCplusplus, siCss, siDocker, siGnubash, siGo, siHtml5, siJavascript, siJson, siMarkdown, siOpenjdk, siPython, siReact, siRuby, siRust, siSwift, siTypescript, siYaml, type SimpleIcon} from 'simple-icons';
import {MarkTile, Tile} from './ProviderLogo.tsx';

const brands: Record<string, SimpleIcon> = {
  py: siPython, pyw: siPython, pyi: siPython, js: siJavascript, mjs: siJavascript, cjs: siJavascript,
  ts: siTypescript, mts: siTypescript, cts: siTypescript, jsx: siReact, tsx: siReact, css: siCss,
  html: siHtml5, htm: siHtml5, json: siJson, jsonl: siJson, yaml: siYaml, yml: siYaml, md: siMarkdown,
  go: siGo, rs: siRust, rb: siRuby, swift: siSwift, java: siOpenjdk, cpp: siCplusplus, hpp: siCplusplus,
  sh: siGnubash, bash: siGnubash, dockerfile: siDocker,
};

export function FileMark({path, size}: {path: string; size: number}) {
  const extension = path.split('/').at(-1)?.split('.').at(-1)?.toLowerCase() ?? '';
  const brand = Object.hasOwn(brands, extension) ? brands[extension] : undefined;
  if (brand) {
    const ink = ['javascript', 'react', 'go'].includes(brand.slug) ? '#101820' : '#fff';
    return <Tile size={size} fill={`#${brand.hex}`} glyph={0.62}>
      <svg className="provider-tile__glyph" viewBox="0 0 24 24" fill={ink}><path d={brand.path} /></svg>
    </Tile>;
  }
  const icon = /^(csv|tsv|xlsx?|numbers)$/.test(extension) ? Sheet
    : /^(pdf|txt|docx?|pages|rtf)$/.test(extension) ? FileText
    : /^(mp4|mov|webm)$/.test(extension) ? Film
    : /^(mp3|wav|m4a|flac|ogg)$/.test(extension) ? Music
    : /^(zip|gz|tar|7z)$/.test(extension) ? Archive : File;
  return <MarkTile size={size} icon={icon} />;
}
