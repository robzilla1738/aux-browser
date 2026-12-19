/* See THIRD_PARTY.md for applicable source credits. */
import {Box, SquareTerminal, type LucideIcon} from 'lucide-react';
import type {CSSProperties, ReactNode} from 'react';
import './provider-logo.css';
import antigravity from '@lobehub/icons-static-svg/icons/antigravity.svg?url';
import antigravityColour from '@lobehub/icons-static-svg/icons/antigravity-color.svg?url';
import claude from '@lobehub/icons-static-svg/icons/claude.svg?url';
import cloudflare from '@lobehub/icons-static-svg/icons/cloudflare.svg?url';
import cloudflareColour from '@lobehub/icons-static-svg/icons/cloudflare-color.svg?url';
import commandcode from '@lobehub/icons-static-svg/icons/commandcode.svg?url';
import cursor from '@lobehub/icons-static-svg/icons/cursor.svg?url';
import deepseek from '@lobehub/icons-static-svg/icons/deepseek.svg?url';
import gemini from '@lobehub/icons-static-svg/icons/gemini.svg?url';
import geminiColour from '@lobehub/icons-static-svg/icons/gemini-color.svg?url';
import githubcopilot from '@lobehub/icons-static-svg/icons/githubcopilot.svg?url';
import google from '@lobehub/icons-static-svg/icons/google.svg?url';
import googleColour from '@lobehub/icons-static-svg/icons/google-color.svg?url';
import grok from '@lobehub/icons-static-svg/icons/grok.svg?url';
import groq from '@lobehub/icons-static-svg/icons/groq.svg?url';
import kimi from '@lobehub/icons-static-svg/icons/kimi.svg?url';
import kiro from '@lobehub/icons-static-svg/icons/kiro.svg?url';
import lmstudio from '@lobehub/icons-static-svg/icons/lmstudio.svg?url';
import meta from '@lobehub/icons-static-svg/icons/meta.svg?url';
import minimax from '@lobehub/icons-static-svg/icons/minimax.svg?url';
import minimaxColour from '@lobehub/icons-static-svg/icons/minimax-color.svg?url';
import mistral from '@lobehub/icons-static-svg/icons/mistral.svg?url';
import mistralColour from '@lobehub/icons-static-svg/icons/mistral-color.svg?url';
import moonshot from '@lobehub/icons-static-svg/icons/moonshot.svg?url';
import ollama from '@lobehub/icons-static-svg/icons/ollama.svg?url';
import openai from '@lobehub/icons-static-svg/icons/openai.svg?url';
import opencode from '@lobehub/icons-static-svg/icons/opencode.svg?url';
import openrouter from '@lobehub/icons-static-svg/icons/openrouter.svg?url';
import qwen from '@lobehub/icons-static-svg/icons/qwen.svg?url';
import qwenColour from '@lobehub/icons-static-svg/icons/qwen-color.svg?url';
import vercel from '@lobehub/icons-static-svg/icons/vercel.svg?url';
import xai from '@lobehub/icons-static-svg/icons/xai.svg?url';
import xiaomimimo from '@lobehub/icons-static-svg/icons/xiaomimimo.svg?url';
import zai from '@lobehub/icons-static-svg/icons/zai.svg?url';
import factory from './logos/factory.svg?url';
import fx from './logos/fx.svg?url';
import opencodeColour from './logos/opencode.svg?url';
import pi from './logos/pi.svg?url';
import t3 from './logos/t3.svg?url';

/** A brand's tile: `mark` is its one-colour glyph (also the plain glyph), drawn in `ink` on `tile`; `colour`, when the
 * mark is drawn in its own colours instead. `scale` is the glyph's share of the tile, set by eye so every mark has the
 * same optical weight. */
type Brand = {mark: string; tile: string; ink?: string; colour?: string; scale?: number};

const brand = (mark: string, tile: string, ink: string, scale?: number): Brand => ({mark, tile, ink, ...(scale ? {scale} : {})});
const inColour = (mark: string, colour: string, tile: string, scale?: number): Brand => ({mark, colour, tile, ...(scale ? {scale} : {})});

const WHITE = '#ffffff', BLACK = '#000000';
const OPENAI = brand(openai, WHITE, BLACK);
const CLAUDE = brand(claude, '#d97757', WHITE);
const META = brand(meta, '#0064e0', WHITE, 0.66);
const OPENCODE = inColour(opencode, opencodeColour, '#131010', 0.56);
const COPILOT = brand(githubcopilot, '#0d1117', WHITE);
const MIMO = brand(xiaomimimo, '#ff6900', WHITE, 0.84);
const XAI = brand(xai, BLACK, WHITE, 0.54);

/* See THIRD_PARTY.md for applicable source credits. */
const BRANDS: Readonly<Record<string, Brand>> = {
  openai: OPENAI,
  'openai-codex': OPENAI,
  anthropic: CLAUDE,
  'claude-code': CLAUDE,
  'cursor-cli': brand(cursor, BLACK, '#f2f2f2'),
  'cursor-sdk': brand(cursor, BLACK, '#f2f2f2'),
  'grok-cli': brand(grok, BLACK, WHITE),
  xai: XAI,
  'opencode-cli': OPENCODE,
  opencode: OPENCODE,
  'opencode-go': OPENCODE,
  'muse-cli': META,
  meta: META,
  'meta-muse': META,
  'fx-cli': brand(fx, BLACK, WHITE, 0.6),
  'droid-cli': brand(factory, BLACK, WHITE, 0.62),
  'pi-cli': brand(pi, '#111111', '#f6f6f6', 0.52),
  't3-code': brand(t3, BLACK, WHITE, 0.62),
  'vercel-ai-gateway': brand(vercel, BLACK, WHITE, 0.52),
  'cloudflare-ai-gateway': inColour(cloudflare, cloudflareColour, WHITE, 0.7),
  'gemini-cli': inColour(gemini, geminiColour, WHITE),
  google: inColour(google, googleColour, WHITE, 0.56),
  'antigravity-cli': inColour(antigravity, antigravityColour, WHITE),
  'github-copilot': COPILOT,
  'copilot-cli': COPILOT,
  'kiro-cli': brand(kiro, '#9046ff', WHITE),
  openrouter: brand(openrouter, '#03080a', '#c8ff00'),
  deepseek: brand(deepseek, '#4d6bfe', WHITE, 0.66),
  mistral: inColour(mistral, mistralColour, BLACK, 0.56),
  minimax: inColour(minimax, minimaxColour, WHITE),
  moonshotai: brand(moonshot, BLACK, WHITE),
  'kimi-coding': brand(kimi, BLACK, WHITE),
  zai: brand(zai, BLACK, WHITE, 0.52),
  groq: brand(groq, '#f43e01', WHITE),
  'qwen-token-plan': inColour(qwen, qwenColour, WHITE),
  commandcode: brand(commandcode, BLACK, WHITE, 0.5),
  xiaomi: MIMO,
  ollama: brand(ollama, WHITE, BLACK, 0.66),
  'lm-studio': brand(lmstudio, 'linear-gradient(135deg, #6b74ed, #5018c0)', WHITE),
};

/** A saved local server is `<preset>-<uuid>` and a MiMo plan `xiaomi-token-plan-<region>`: each takes its maker's brand. */
function brandOf(provider: string): Brand | undefined {
  if (/^openai-codex-login-[\da-f]{12}$/.test(provider)) return OPENAI;
  const maker = /^(ollama|lm-studio)-/.exec(provider)?.[1] ?? (provider.startsWith('xiaomi-token-plan-') ? 'xiaomi' : provider);
  return BRANDS[maker];
}

export const hasLogo = (provider: string): boolean => brandOf(provider) !== undefined || provider === 'local-agent-cli';

const GLYPH_SCALE = 0.6;
const ICON_SCALE = 0.62;
/** A small tile's mark takes a little more of it (optical sizing). */
const SMALL_TILE_GROWTH = 1.1;

/** A tile in Aux's own neutral colours, for a row without a brand (Custom agents, Connect, an API key). */
export function MarkTile({size, icon: Icon}: {size: number; icon: LucideIcon}) {
  return (
    <Tile size={size} glyph={ICON_SCALE}>
      <Icon className="provider-tile__glyph" strokeWidth={size >= 24 ? 1.75 : 2} aria-hidden />
    </Tile>
  );
}

/** The tile (provider-logo.css .provider-tile) `size` high, in `fill` or Aux's own neutral fill; its glyph is `glyph` of its height
 * (provider-logo.css sizes it; a tile under 24 gives it a tenth more, so a menu's marks read as well as a list's). */
export function Tile({size, fill, glyph, children}: {size: number; fill?: string; glyph?: number; children: ReactNode}) {
  const share = glyph === undefined ? undefined : glyph * (size < 24 ? SMALL_TILE_GROWTH : 1);
  const style = {'--aux-tile-size': `${size}px`, ...(fill ? {'--aux-tile-fill': fill} : {}), ...(share ? {'--aux-tile-glyph': share} : {})} as CSSProperties;
  return <span className="provider-tile" style={style} aria-hidden>{children}</span>;
}

/** The provider's tile; `isPlain` draws only its glyph in the text colour, for a mark that sits in a line of text. A
 * provider without a brand shows a neutral tile with a box, or nothing when plain. */
export function ProviderLogo({provider, size, isPlain = false}: {provider: string; size: number; isPlain?: boolean}) {
  if (provider === 'local-agent-cli') return isPlain ? <SquareTerminal className="provider-logo--glyph" size={size} strokeWidth={1.75} aria-hidden /> : <MarkTile size={size} icon={SquareTerminal} />;
  const found = brandOf(provider);
  if (!found) return isPlain ? null : <MarkTile size={size} icon={Box} />;
  if (isPlain) return <span className="provider-logo" style={{width: size, height: size, maskImage: `url("${found.mark}")`}} aria-hidden />;
  return (
    <Tile size={size} fill={found.tile} glyph={found.scale ?? GLYPH_SCALE}>
      {found.colour
        ? <img className="provider-tile__glyph" src={found.colour} alt="" draggable={false} />
        : <span className="provider-logo provider-tile__glyph" style={{maskImage: `url("${found.mark}")`, background: found.ink}} />}
    </Tile>
  );
}
