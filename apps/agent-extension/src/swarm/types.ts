
export type SwarmRole = 'coordinator' | 'worker' | 'narrator' | 'monitor';
export type MemberState = 'working' | 'waiting' | 'stopped' | 'killed';
export type SwarmStatus = 'working' | 'waiting' | 'stopped' | 'done';
export type MessageKind = 'message' | 'brief' | 'system' | 'control' | 'user';

export type SwarmMessage = {
  seq: number;
  agent: string;
  text: string;
  time: string;
  channel: string;
  kind: MessageKind;
  mentions: string[];
  channelMentions: string[];
  all: boolean;
  control?: {op: string; channel: string; topic?: string; members?: string[]};
};

export type SwarmCounts = {working: number; waiting: number; stopped: number; killed: number; total: number};

export type SwarmSummary = {
  swarmId: string;
  coordinatorId: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  head: number;
  done: boolean;
  /** Stop all held it, until a wake or the person's message in the coordinator's chat. */
  stopped: boolean;
  /** Put away from the Swarms list; nothing of it was deleted. */
  archivedAt: string | null;
  status: SwarmStatus;
  counts: SwarmCounts;
  lastMessage: SwarmMessage | null;
};

export type WorkspaceMode = 'inherit' | 'share' | 'branch';

export type SwarmMember = {
  name: string;
  role: SwarmRole;
  sessionId: string;
  state: MemberState;
  wakeMode: 'mentions' | 'anything';
  model: {provider: string; modelId: string} | null;
  channels: string[];
  workspace: {mode: WorkspaceMode; path: string; branch?: string};
  addedBy: string;
  lastReadSeq: number;
  lastPostSeq: number | null;
  waitSince: string | null;
  createdAt: string;
  killedAt: string | null;
  /** The narrator's two to five words for what this member is doing. */
  now: string | null;
  /** Parked on a usage or rate limit until its model is switched or the limit lifts. */
  quotaPaused?: boolean;
  /** A chat that joined from a swarm of its own. */
  joined?: boolean;
};

export type SwarmChannel = {name: string; topic: string; creator: string; subscribers: string[]; archived: boolean; createdAt: string};

/** A place a narrator's item points to: a board post, or a member. */
export type ViewRef = {seq?: number; member?: string};
export type ViewShort = {title?: string; line?: string};
export type ViewItem = {id: string; kind?: string; severity?: string; title: string; line?: string; refs: ViewRef[]};
export type ViewWorkstream = {id: string; title: string; owners: string[]; state: string; note?: string; progress?: {done: number; total: number}; refs: ViewRef[]};
export type ViewThread = {id: string; title: string; goal?: string; now?: string; workstreams: ViewWorkstream[]; attention: ViewItem[]};

/** The narrator's Overview, read defensively (model.ts `viewOf`): every field may be absent. */
export type SwarmView = {
  asOfSeq: number;
  updatedAt?: string;
  headline?: string;
  goal?: {title: string; line?: string};
  runningSummary?: string;
  phase?: {label: string; index: number; total: number};
  progress?: {done: number; total: number};
  now: Record<string, string>;
  attention: ViewItem[];
  workstreams: ViewWorkstream[];
  threads: ViewThread[];
  milestones: ViewItem[];
  risks: ViewItem[];
};

export type GraphEdge = {from: string; to: string; count: number};

export type SwarmDetail = {
  storagePressure?: {availableGB: number; area: 'aux' | 'project'};
  swarm: SwarmSummary;
  members: SwarmMember[];
  channels: SwarmChannel[];
  /** The view.json as written; `viewOf` reads it. */
  view: unknown;
  graph: {edges: GraphEdge[]};
};

export type BoardPage = {head: number; messages: SwarmMessage[]; hasEarlier: boolean};

export type SwarmMembership = {swarmId: string | null; member: string | null; coordinatorId: string | null};

export type SwarmEvent = {accountId: number | string; swarmId: string; coordinatorId: string; reason: 'message' | 'member' | 'state' | 'channel' | 'title' | 'view' | (string & {}); head: number; message?: SwarmMessage};

/** `swarm.post`'s reply: the post as it went on the board, and the board's head after it. */
export type PostReply = {message: SwarmMessage; head: number};

/** `swarm.addMember`'s input after the swarm. `provider` and `model` go together; `fork` names the member whose chat it
 * starts from. */
export type AddMemberInput = {name: string; brief: string; model?: string; provider?: string; workspace?: WorkspaceMode; channels?: readonly string[]; fork?: string};
export type AddMemberReply = {added: string[]; branches?: unknown; workspaces?: unknown; live_cap: number; head: number};
