// Settings uses one mark at both sizes. The selected section takes the Space's accent.
import {BookMarked, ChartNoAxesColumn, ScanEye, PanelsTopLeft, Mic, Archive, AtSign, AudioLines, Bell, BookOpen, Box, CircleUserRound, Contrast, Folder, FolderOpen, Globe, Heart, History, Lasso, Layers, LayoutGrid, Link, Lock, MessagesSquare, Monitor, MonitorSmartphone, PanelBottom, Puzzle, Repeat, Rss, Settings, Shapes, ShieldCheck, SlidersHorizontal, Sparkle, SquareTerminal, TestTubeDiagonal, UsersRound, type LucideIcon} from 'lucide-react';
import {createContext, use} from 'react';

/** The menu's glyphs (section 3a); the outline form serves both states. */
const ICONS: Record<string, LucideIcon> = {
  webkit: Globe, widgets: PanelsTopLeft, statistics: ChartNoAxesColumn, 'context-awareness': ScanEye, playbooks: BookMarked,
  general: Settings, appearance: Contrast, notifications: Bell, shortcuts: SlidersHorizontal, account: CircleUserRound, spaces: Shapes, shared: Link, 'live-folders': Rss, privacy: Lock, agents: Sparkle, permissions: ShieldCheck, 'computer-use': Monitor, projects: Layers, model: Box, voice: AudioLines, plugins: AtSign,
  memories: Folder, 'memories/files': LayoutGrid, 'memories/histories': History, 'memories/settings': SlidersHorizontal,
  recordings: Mic, communication: MessagesSquare, routines: Repeat, channels: MonitorSmartphone, developers: SquareTerminal, 'mini-popup': PanelBottom, lasso: Lasso, experiments: TestTubeDiagonal, 'archived-chats': Archive, extensions: Puzzle, docs: BookOpen, community: UsersRound,
  'support-aux': Heart,
};

export function SectionMark({id, size = 'menu', isOpen = false, isCurrent = false}: {id: string; size?: 'menu' | 'page'; isOpen?: boolean; isCurrent?: boolean}) {
  const Icon = id === 'memories' && isOpen ? FolderOpen : (ICONS[id] ?? Globe);
  return (
    <span className="settings-mark" data-section={id} data-size={size} data-current={isCurrent || size === 'page' || undefined} aria-hidden>
      <Icon size={size === 'page' ? 22 : 13} strokeWidth={size === 'page' ? 1.75 : 2} />
    </span>
  );
}

/** The menu item of the page shown (routes.ts `currentItem`), for the page's header. */
export const PageItem = createContext<string | undefined>(undefined);
export const usePageItem = () => use(PageItem);
