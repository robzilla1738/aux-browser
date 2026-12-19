import type {CursorAction, Point} from './agent-cursor-motion.ts';

export type AgentCursorMessage =
  | {type: 'aux-cursor:action'; action: CursorAction; zoomFactor?: number; animate?: boolean}
  | {type: 'aux-cursor:browsing'; active: boolean}
  | {type: 'aux-cursor:zoom'; zoomFactor: number}
  | {type: 'aux-cursor:hide'}
  | {type: 'aux-cursor:suspend'}
  | {type: 'aux-cursor:resume'};

export type CursorEnv = {
  document: Document;
  window: {
    innerWidth: number;
    innerHeight: number;
    addEventListener: Window['addEventListener'];
    removeEventListener: Window['removeEventListener'];
    matchMedia?: Window['matchMedia'];
  };
  now?: () => number;
  raf?: (callback: (timestamp: number) => void) => number;
  cancelRaf?: (id: number) => void;
  setTimeout?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
};

export type AgentCursorController = {
  handle(message: AgentCursorMessage): Promise<{ok: true}> | {ok: true};
  hide(immediate?: boolean): void;
  dispose(): void;
  readonly isShown: boolean;
  readonly position: Point | null;
};

/** Disabled no-op controller: zero DOM injection, zero CSS, zero rAF. */
export function createAgentCursorController(_env?: CursorEnv): AgentCursorController {
  return {
    handle(_message: AgentCursorMessage): {ok: true} {
      return {ok: true};
    },
    hide(_immediate?: boolean) {},
    dispose() {},
    get isShown() {
      return false;
    },
    get position() {
      return null;
    },
  };
}
