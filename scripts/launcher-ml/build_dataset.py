#!/usr/bin/env python3
"""Build a clean, leak-free ~42k synthetic dataset for the 6-class CoreML intent router.

Zero user data. Uses fresh domain vocabularies, keeps the held-out benchmark (cases.json) out
and enforces multi-level anti-leakage filtering (exact, token/content Jaccard >= 0.45,
shared token 3-grams, and shared content-word 2-grams) with an end-of-build audit.
"""

import argparse
import json
import random
import re
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BENCH_CASES = HERE / 'cases.json'

INTENT_LABELS = [
    'navigate_local',     # 0
    'web_search',         # 1
    'ask_aux',            # 2
    'ask_page_context',   # 3
    'command_or_setting', # 4
    'recall',             # 5
]
APP_CATEGORIES = ('aux', 'code', 'files', 'chat', 'other')

STOPWORDS = frozenset({
    'a', 'an', 'the', 'to', 'in', 'of', 'on', 'for', 'and', 'or', 'is', 'are',
    'my', 'this', 'that', 'these', 'those', 'me', 'i', 'we', 'our', 'it', 'its',
    'from', 'with', 'about', 'by', 'at', 'as', 'into', 'how', 'what', 'which',
    'where', 'when', 'why', 'do', 'does', 'did', 'can', 'could', 'please', 'should',
    'be', 'am', 'was', 'were', 'have', 'has', 'had', 'all', 'any', 'out', 'up', 'so',
})


def normalize_query(text: str) -> str:
    return re.sub(r'\s+', ' ', text.strip().lower())


def tokenize(text: str) -> list[str]:
    return [tok for tok in re.split(r'[^a-z0-9]+', normalize_query(text)) if tok]


def content_tokens(tokens: list[str]) -> list[str]:
    return [tok for tok in tokens if tok not in STOPWORDS and len(tok) >= 2]


def ngrams(tokens: list[str], n: int) -> set[tuple[str, ...]]:
    if len(tokens) < n:
        return set()
    return {tuple(tokens[i:i + n]) for i in range(len(tokens) - n + 1)}


def format_input(surface: str, page: int, tabs: int, app_cat: str, lex: int, query: str) -> str:
    return f'[s={surface} p={page} t={tabs} a={app_cat} l={lex}] {normalize_query(query)}'


class LeakGuard:
    """Blocks exact matches and near-copies of the held-out benchmark queries."""

    def __init__(self, bench_path: Path):
        self.exact: set[str] = set()
        self.multi_all: list[frozenset[str]] = []
        self.multi_content: list[frozenset[str]] = []
        self.trigrams: set[tuple[str, ...]] = set()
        self.content_bigrams: set[tuple[str, ...]] = set()
        # Inverted index from token -> indices in multi_all/multi_content for fast O(1) candidate lookup
        self.by_token: dict[str, list[int]] = {}
        self.by_content: dict[str, list[int]] = {}

        data = json.loads(bench_path.read_text())
        seen_multi: set[str] = set()
        for c in data['cases']:
            q = normalize_query(c['query'])
            self.exact.add(q)
            toks = tokenize(q)
            if len(toks) < 2 or q in seen_multi:
                continue
            seen_multi.add(q)
            idx = len(self.multi_all)
            tset = frozenset(toks)
            ctoks = content_tokens(toks)
            cset = frozenset(ctoks)
            self.multi_all.append(tset)
            self.multi_content.append(cset)
            for t in tset:
                self.by_token.setdefault(t, []).append(idx)
            for t in cset:
                self.by_content.setdefault(t, []).append(idx)
            self.trigrams.update(ngrams(toks, 3))
            if len(ctoks) >= 2:
                self.content_bigrams.update(ngrams(ctoks, 2))

    def is_leaky(self, query: str, allow_short_command: bool = False) -> bool:
        q = normalize_query(query)
        if not q or q in self.exact:
            return True
        toks = tokenize(q)
        if len(toks) < 2:
            return False
        if self.trigrams and (ngrams(toks, 3) & self.trigrams):
            return True
        ctoks = content_tokens(toks)
        if not allow_short_command and len(ctoks) >= 2 and (ngrams(ctoks, 2) & self.content_bigrams):
            return True
        tset = frozenset(toks)
        cands: set[int] = set()
        for t in tset:
            cands.update(self.by_token.get(t, ()))
        for idx in cands:
            other = self.multi_all[idx]
            inter = len(tset & other)
            if inter / (len(tset) + len(other) - inter) >= 0.45:
                return True
        if ctoks:
            cset = frozenset(ctoks)
            ccands: set[int] = set()
            for t in cset:
                ccands.update(self.by_content.get(t, ()))
            for idx in ccands:
                other = self.multi_content[idx]
                if not other:
                    continue
                inter = len(cset & other)
                if inter / (len(cset) + len(other) - inter) >= 0.45:
                    return True
        return False


# ---- Fresh compositional vocabularies; LeakGuard drops anything close to a benchmark query ----

FRESH_APPS = [
    'Safari', 'Arc', 'Cursor', 'Windsurf', 'Zed', 'iTerm', 'Warp', 'TablePlus',
    'Postman', 'Insomnia', 'Proxyman', 'Transmit', 'Nova', 'Sketch', 'Blender',
    'Logic Pro', 'Final Cut Pro', 'Pixelmator Pro', 'Affinity Designer', 'Simulator',
    'Instruments', 'TestFlight', 'Messages', 'Discord', 'Telegram', 'Zoom', 'Pages',
    'Numbers', 'Keynote', 'Photos', 'Music', 'Podcasts', 'Books', 'Maps', 'Reminders',
    'Freeform', 'Console', 'Disk Utility', 'Keychain Access', 'QuickTime Player',
    'Font Book', 'TextEdit', 'Calculator', 'Clock', 'Stocks', 'Shortcuts', 'Automator',
    'Voice Memos', 'Screen Sharing', 'Audio MIDI Setup', 'ColorSync Utility',
    'Sublime Text', 'IntelliJ IDEA', 'PyCharm', 'WebStorm', 'DataGrip', 'Fork',
    'Tower', 'Kaleidoscope', 'CleanShot X', 'Bartender', 'BetterTouchTool', 'Alfred',
    'Roam Research', 'Logseq', 'Capacities', 'Miro', 'Whimsical', 'SketchBook',
    'DaVinci Resolve', 'OBS Studio', 'HandBrake', 'VLC', 'IINA', 'Transmission',
    'Cyberduck', 'Sequel Ace', 'DBeaver', 'OrbStack', 'UTM', 'Rectangle', 'Magnet',
    'Fantastical', 'Spark', 'Mimestream', 'Things 3', 'OmniFocus', 'Tot', 'iA Writer',
    'Ulysses', 'Typora', 'Zotero', 'Anki', 'Soulver', 'Numi', 'Kaleidoscope',
]
FRESH_ABBREVS = [
    'tp', 'qt', 'du', 'ka', 'fb', 'csx', 'btt', 'fcp', 'lp', 'pm', 'ad',
    'ij', 'pc', 'ws', 'dg', 'st', 'vm', 'it', 'tm', 'dr', 'hb', 'sa',
    'dbv', 'orb', 'rec', 'fan', 'mim', 'iaw', 'zot', 'slv', 'trm', 'pxm',
]
FRESH_DOMAINS = [
    'gitlab.com', 'bitbucket.org', 'netlify.com', 'supabase.com', 'planetscale.com',
    'render.com', 'fly.io', 'railway.app', 'grafana.net', 'prometheus.io',
    'jira.atlassian.com', 'confluence.atlassian.com', 'trello.com', 'asana.com',
    'airtable.com', 'npmjs.com', 'pypi.org', 'crates.io', 'stackoverflow.com',
    'reddit.com', 'x.com', 'youtube.com', 'netflix.com', 'amazon.com', 'wikipedia.org',
    'arxiv.org', 'dropbox.com', 'box.com', 'miro.com', 'loom.com', 'calendly.com',
    'hubspot.com', 'zendesk.com', 'intercom.com', 'twilio.com', 'sendgrid.com',
    'resend.com', 'posthog.com', 'mixpanel.com', 'amplitude.com', 'algolia.com',
    'elastic.co', 'mongodb.com', 'redis.io', 'docker.com', 'kubernetes.io',
    'terraform.io', 'hashicorp.com', 'tailscale.com', 'ngrok.com', 'replit.com',
]
FRESH_PATHS = [
    '', '/overview', '/metrics', '/alerts', '/logs', '/pipelines', '/releases',
    '/workspace', '/teams', '/members', '/tokens', '/webhooks', '/usage',
    '/clusters', '/buckets', '/queues', '/functions', '/analytics', '/events',
    '/boards/sprint-14', '/wiki/runbooks', '/guides/quickstart', '/reference/cli',
]
FRESH_LOCAL_HOSTS = [
    'localhost:3001', 'localhost:4173', 'localhost:4321', 'localhost:5000',
    'localhost:5432', 'localhost:6379', 'localhost:8000', 'localhost:8787',
    'localhost:9000', 'localhost:9090', '127.0.0.1:3000', '127.0.0.1:4000',
    '127.0.0.1:5173', '127.0.0.1:8000', '127.0.0.1:8888', '127.0.0.1:9090',
]
FRESH_SITES = [
    ('gitlab', ['merge requests', 'pipelines', 'runners', 'registry', 'billing', 'releases', 'onboarding']),
    ('grafana', ['dashboards', 'alerts', 'explore', 'loki logs', 'tempo traces', 'metrics']),
    ('supabase', ['tables', 'auth users', 'edge functions', 'storage buckets', 'sql editor', 'billing']),
    ('posthog', ['funnels', 'session replays', 'feature flags', 'cohorts', 'experiments']),
    ('jira', ['sprint board', 'epics', 'backlog', 'releases', 'velocity chart']),
    ('confluence', ['runbooks', 'architecture', 'incident log', 'onboarding', 'rfcs', 'guidelines']),
    ('airtable', ['crm base', 'content calendar', 'inventory', 'vendor tracker', 'billing']),
    ('trello', ['design board', 'launch checklist', 'hiring pipeline']),
    ('asana', ['q2 projects', 'my tasks', 'milestones', 'portfolios']),
    ('tailscale', ['machines', 'acls', 'dns console', 'exit nodes', 'admin']),
    ('resend', ['emails', 'domains', 'broadcasts', 'audiences', 'logs']),
    ('fly', ['machines', 'volumes', 'monitoring', 'certificates', 'deploys']),
    ('railway', ['services', 'variables', 'deployments', 'observability', 'billing']),
    ('twilio', ['phone numbers', 'messaging logs', 'verify', 'monitor']),
    ('zendesk', ['open tickets', 'views', 'macros', 'reports', 'customers']),
    ('dropbox', ['shared folders', 'exports', 'contracts', 'media assets']),
    ('youtube', ['watch later', 'subscriptions', 'playlists', 'studio analytics']),
    ('reddit', ['r/rust', 'r/swift', 'r/programming', 'saved posts', 'threads']),
    ('wikipedia', ['algorithms', 'cryptography', 'compiler theory', 'acoustics']),
    ('arxiv', ['cs.cl', 'cs.lg', 'recent submissions', 'reading list']),
    ('mozilla', ['web docs', 'fetch api', 'indexeddb docs', 'css reference']),
    ('mysql', ['docs', 'indexes', 'innodb reference', 'query guide']),
    ('golang', ['stdlib', 'sync package', 'http docs', 'release notes']),
    ('webkit', ['design guidelines', 'interface guide', 'bug tracker']),
]
FRESH_FILES = [
    'server.go', 'worker.rs', 'pipeline.py', 'AppDelegate.swift', 'schema.prisma',
    'Makefile', 'Dockerfile', 'docker-compose.yml', 'Cargo.toml', 'pyproject.toml',
    'tsconfig.json', 'eslint.config.mjs', 'q2-forecast.xlsx', 'payroll-march.csv',
    'vendor-agreement.pdf', 'lease-renewal.pdf', 'board-slides.key', 'wireframes.sketch',
    'podcast-edit.wav', 'product-demo.mov', 'system-diagram.svg', 'runbook.md',
    'onboarding-checklist.md', 'api-spec.yaml', 'migration-019.sql', 'metrics-dump.json',
    'Project Brief.docx', 'Draft Proposal.md', 'Budget Forecast.xlsx', 'Sprint Retro.md',
    'Expense Sheet.numbers', 'Travel Itinerary.pdf', 'Design Tokens.json', 'Release Notes.md',
]
FRESH_SPACES = ['Personal', 'Design', 'Finance', 'Reading', 'Side Projects', 'Client Ops', 'Travel', 'Learning', 'Admin', 'Studio']

# Fresh Web Search vocabulary
FRESH_TECH_QUERIES = [
    'go channel select default', 'go embed fs directive', 'go test race detector',
    'elixir genserver handle_call', 'elixir ecto preload query', 'zig comptime generics',
    'c++20 concepts requires clause', 'cmake fetchcontent git tag', 'llvm thinlto cache size',
    'clang address sanitizer macos', 'lldb watchpoint set expression', 'dtrace syscall trace macos',
    'kafka consumer group rebalance', 'nats jetstream durable consumer', 'rabbitmq dead letter exchange',
    'clickhouse materialized view', 'snowflake dynamic tables', 'bigquery partition pruning',
    'apache arrow ipc format', 'parquet row group size', 'iceberg snapshot expiration',
    'prometheus histogram_quantile', 'opentelemetry span attributes', 'envoy circuit breaker config',
    'haproxy tcp stick table', 'wireguard allowedips subnet', 'caddy reverse_proxy header_up',
    'terraform import block syntax', 'ansible become user sudo', 'helm chart values override',
    'k8s horizontal pod autoscaler', 'k8s networkpolicy egress', 'istio virtualservice timeout',
    'svelte 5 runes derived', 'vue 3 composables watchEffect', 'solidjs createResource',
    'astro content collections schema', 'remix loader defer stream', 'nextjs server actions revalidate',
    'playwright locator waitFor', 'cypress intercept stub response', 'storybook autodocs args',
    'graphql relay connection spec', 'grpc status codes deadline', 'protobuf oneof wire format',
    'avro schema evolution rules', 'msgpack binary encoding spec', 'cbor tag 24 embedded',
    'postgres logical replication slot', 'postgres pg_stat_statements top', 'postgres lock timeout',
    'mysql innodb buffer pool', 'mongodb aggregation lookup', 'redis lua script evalsha',
    'elasticsearch knn vector search', 'meilisearch typo tolerance', 'qdrant scalar quantization',
    'faiss ivf flat index', 'onnxruntime coreml ep', 'mlx lora fine tuning mac',
    'metal compute shader threadgroup', 'accelerate vdsp dot product', 'vdsp_dotpr swift example',
    'coreaudio audio unit render', 'avfoundation screen capture kit', 'vision vnrecognizetextrequest',
    'appkit nspanel floating level', 'swiftui matchedgeometryeffect', 'combine debounce scheduler',
    'coredata nspersistentcloudkitcontainer', 'storekit 2 transaction verify', 'cloudkit ckquery cursor',
    'bash parameter expansion default', 'zsh glob qualifiers modified', 'awk sum column groupby',
    'sed inplace macos bsd', 'tar zstd compress flag', 'openssl x509 subject alt name',
    'age file encryption ssh key', 'minisign verify signature', 'gpg export ascii armor',
    'git rerere enable config', 'git filter-repo path', 'jj jujutsu bookmark push',
    'tmux synchronize panes binding', 'neovim treesitter textobjects', 'helix editor multicursor',
    'alacritty font ligatures', 'kitty remote control socket', 'starship prompt git status',
    'biome linter formatter config', 'ruff python lint rules', 'mypy strict optional',
    'pytest parametrize fixture', 'polars lazyframe groupby', 'matplotlib savefig dpi tight',
    'scipy stats ks_2samp', 'scikit-learn stratifiedkfold', 'lightgbm early stopping rounds',
    'http 503 service unavailable retry', 'http 404 caching headers', 'tls 1.2 handshake cipher',
    'bluetooth 5.4 le audio codec', 'pcie 5.0 nvme lane bandwidth', 'usb 3.2 gen 2x2 cable speed',
    'swift 6.2 concurrency migration', 'python 3.14 free threaded gil', 'node 24 built in sqlite',
    'rfc 9110 http semantics status', 'ieee 754 float16 subnormal range', 'oauth 2.0 device flow',
    'k8s 1.32 sidecar container lifecycle', 'postgres 18 async io engine', 'grpc 1.68 keepalive ping',
    'http2 hpack header compression', 'ipv4 cidr subnet mask table', 'sha 512 hmac key length',
]
FRESH_TECH_MODS = ['', 'docs', 'syntax', 'example', 'tutorial', 'reference', 'flags', 'options', 'guide', 'performance', 'caveats', 'cheatsheet']

FRESH_CITIES = [
    'boston', 'denver', 'miami', 'nashville', 'atlanta', 'dallas', 'phoenix', 'minneapolis',
    'raleigh', 'charlotte', 'vancouver', 'montreal', 'dublin', 'edinburgh', 'amsterdam',
    'munich', 'vienna', 'prague', 'lisbon', 'barcelona', 'milan', 'osaka', 'seoul',
    'taipei', 'melbourne', 'auckland', 'san diego', 'salt lake city', 'boise', 'savannah',
]
FRESH_PRODUCTS = [
    'carbon steel wok', 'dutch oven enameled', 'pour over gooseneck kettle', 'burr coffee grinder',
    'ergonomic split keyboard', 'vertical mouse wireless', 'usb4 nvme enclosure', 'thunderbolt 4 cable',
    '5k retina display', 'open back studio headphones', 'carry on hardshell suitcase', 'trail running shoes',
    'japanese gyuto knife', 'hepa air purifier', 'smart dimmer switch', 'oled tv 65 inch',
    'mac mini m4', 'ipad air m3', 'apple watch ultra 3', 'garmin fenix 8', 'fuji x100vi',
    'ricoh gr iii x', 'leica q3', 'arcteryx atom hoody', 'smartwool base layer', 'hoka clifton',
    'kindle scribe', 'remarkable paper pro', 'bambu lab p1s', 'prusa mk4s', 'shure sm7db',
]
FRESH_STORES = ['target', 'ikea', 'home depot', 'lowes', 'whole foods', 'best buy', 'nordstrom', 'patagonia', 'apple store', 'walmart']
FRESH_AIRLINES = ['united', 'american airlines', 'southwest', 'alaska airlines', 'jetblue', 'lufthansa', 'british airways', 'jal', 'air canada']
FRESH_FLIGHTS = ['ua412', 'aa908', 'wn215', 'as640', 'b6104', 'lh455', 'ba178', 'jl005', 'ac756']
FRESH_FOODS = ['brisket', 'neapolitan pizza', 'brioche dough', 'cold brew concentrate', 'roast duck', 'pork belly', 'chicken thighs', 'focaccia', 'ramen broth']
FRESH_SPORTS = ['nfl', 'mlb', 'nhl', 'premier league', 'champions league', 'formula 1', 'pga tour', 'atp tennis', 'mls']
FRESH_TOOLS = ['jj', 'helix', 'neovim', 'tmux', 'caddy', 'age', 'minisign', 'polars', 'ruff', 'biome', 'playwright', 'k9s', 'stern', 'bat', 'eza']
FRESH_CONCEPTS = [
    'lsm tree compaction', 'bloom filter false positive', 'consistent hashing ring',
    'raft leader election', 'paxos quorum intersection', 'mvcc snapshot isolation',
    'crdt state merge', 'merkle tree proof', 'zero knowledge snark', 'elliptic curve diffie hellman',
    'hnsw graph search', 'product quantization', 'roc auc curve', 'brier score calibration',
    'kalman filter update', 'fast fourier transform', 'skip list complexity', 'red black tree',
]
FRESH_WEB_TEMPLATES = [
    'weather {city}', 'weather {city} 10 day', 'humidity {city} today',
    'best {product} 2026', '{product} teardown review', '{product} dimensions weight',
    '{product} vs {product2}', '{product} price history', 'affordable {product}',
    '{city} specialty coffee roasters', '{city} best tacos', '{city} museum hours',
    '{city} public transit pass', 'state parks near {city}', 'boutique hotels {city}',
    '{store} return window', '{store} curbside pickup hours', '{store} warranty coverage',
    '{airline} carry on size', '{airline} seat selection fee', 'flight status {flight}',
    '{food} internal temperature', '{food} brine ratio', '{food} smoking time per pound',
    '{sport} playoff bracket', '{sport} standings eastern', '{sport} schedule sunday',
    'how to install {tool} mac', 'how to upgrade {tool}', '{tool} configuration file',
    'what is {concept}', '{concept} time complexity', '{concept} diagram',
    'fedex two day shipping rates', 'ups ground transit time map', 'global entry interview locations',
    'passport photo size inches', 'notary public near {city}', 'dmv title transfer checklist',
    'piano chord voicing minor 9', 'ableton sidechain compressor', 'davinci resolve color space transform',
    'lightroom denoise raw shortcut', 'cad fusion 360 fillet rule', '3d print petg nozzle temp',
    '{tool} show verbose headers', '{tool} list all options', 'css media query {css_mq}',
    'http cipher suites list', 'openssl show certificate chain', 'git log show stat format',
    'docker ps show full command', 'lsof list open ports macos', 'sqlite list tables command',
]
CSS_MQS = ['prefers-color-scheme', 'hover hover', 'pointer coarse', 'min-width container', 'forced-colors active', 'prefers-contrast more']
FRESH_SINGLE_WEB = [
    'golang', 'elixir', 'zig', 'haskell', 'ocaml', 'clojure', 'kotlin', 'scala',
    'kafka', 'nats', 'rabbitmq', 'clickhouse', 'snowflake', 'bigquery', 'polars',
    'prometheus', 'envoy', 'haproxy', 'wireguard', 'caddy', 'terraform', 'ansible',
    'svelte', 'astro', 'solidjs', 'playwright', 'graphql', 'grpc', 'protobuf',
    'neovim', 'tmux', 'starship', 'biome', 'ruff', 'pytest', 'qdrant', 'faiss',
    'origami', 'astronomy', 'woodworking', 'gardening', 'cycling', 'swimming', 'chess',
]

# Fresh Ask Aux vocabularies (topics, artifacts and bugs)
ASK_TEMPLATES = [
    'draft a {tone} {artifact} about {topic}',
    'write a {tone} {artifact} explaining {topic}',
    'help me write a {artifact} for {audience} covering {topic}',
    'compose a {tone} {artifact} regarding {topic}',
    'rewrite this {artifact} so it reads {style}',
    'tighten this {artifact} to half the length while keeping {keep_part}',
    'write a {lang} script to {code_task}',
    'write a {lang} helper function that {code_task}',
    'implement a clean {lang} module that {code_task}',
    'help me debug why {bug}',
    'troubleshoot why {bug} in production',
    'why would {bug} and how should I isolate it',
    'refactor {refactor_target} so it {refactor_goal}',
    'convert {refactor_target} to {refactor_goal}',
    'compare {pair_a} and {pair_b} when building {scenario}',
    'explain the pros and cons of {pair_a} versus {pair_b} for {scenario}',
    'help me choose between {pair_a} and {pair_b} for {scenario}',
    'explain how {mechanism} works under the hood with a small example',
    'walk me through why {phenom} happens and how to prevent it',
    'design a {design_obj} for {scenario}',
    'propose a clean {design_obj} that handles {edge_case}',
    'outline a {doc_type} for {initiative}',
    'plan a {trip_len} trip to {city} centered around {trip_focus}',
    'create a {routine_type} tailored for {routine_goal}',
    'brainstorm {cnt} {brainstorm_obj} for {venture}',
    'suggest {cnt} practical ways to {goal_verb}',
    'generate {cnt} tricky unit tests for {test_target}',
    'how should I sequence {work_items} given {limit}',
    'help me think through {dilemma}',
    'review {review_obj} and highlight potential race conditions or edge cases',
    'give me a concise rubric for evaluating {eval_subject}',
    'turn these rough bullet notes into a clear {artifact} for {audience}',
    'suggest {cnt} quick {meal_kind} ideas I can make in {mins} minutes',
    'help me plan {cnt} simple {meal_kind} I can prep this week',
    'can you help me fix my {bug}',
    'how can I improve my {goal_verb}',
]
MEAL_KINDS = ['weeknight dinner', 'breakfast', 'post-workout snack', 'salad bowl', 'one-pan pasta', 'soup']
ASK_TONES = ['calm', 'candid', 'direct', 'friendly', 'diplomatic', 'brief', 'constructive', 'clear', 'warm', 'tactful']
ASK_ARTIFACTS = [
    'status memo', 'announcement post', 'handoff note', 'customer email', 'investor update',
    'project kickoff brief', 'retrospective summary', 'onboarding letter', 'support response',
    'rfc overview', 'migration notice', 'partner introduction', 'quarterly newsletter',
    'team update', 'release blog post', 'escalation message', 'recruiting outreach',
]
ASK_AUDIENCES = ['an executive sponsor', 'external beta testers', 'a new backend engineer', 'an enterprise customer', 'our design team', 'open source contributors']
ASK_TOPICS = [
    'moving our billing webhooks to idempotent queues',
    'sunsetting legacy v1 rest endpoints next quarter',
    'switching our ci fleet from hosted runners to local mac minis',
    'cutting p99 api latency after rewriting connection pooling',
    'rolling out regional read replicas in europe',
    'pausing feature work for a two-week reliability sprint',
    'upgrading our desktop database engine without downtime',
    'simplifying our pricing tiers from five plans down to two',
    'adopting strict schema validation at every service boundary',
    'shipping offline synchronization with conflict-free merges',
]
ASK_STYLES = [
    'natural and plainspoken with zero buzzwords',
    'confident and brief enough to read on a phone screen',
    'empathetic while stating the policy boundary clearly',
    'structured with clear headings and concrete next steps',
]
ASK_KEEP = ['the exact dates', 'the contractual caveats', 'the benchmark numbers', 'the polite closing']
ASK_LANGS = ['go', 'rust', 'python', 'typescript', 'swift', 'elixir', 'bash', 'sql', 'zig', 'c++']
ASK_CODE_TASKS = [
    'parse multipart form uploads with a strict per-file byte limit',
    'stream ndjson records over http and backpressure slow consumers',
    'rotate log files daily and compress archived segments with gzip',
    'diff two yaml configuration trees and highlight removed keys',
    'compute sliding window p50 p95 and p99 latencies in O(1) memory',
    'validate webhook hmac-sha256 signatures in constant time',
    'batch database upserts into groups of 500 inside a single transaction',
    'watch a folder for new pdf invoices and rename them by extracted date',
    'merge two sorted iterators while deduplicating identical keys',
    'crawl a local markdown wiki and report every broken relative link',
    'implement a token bucket rate limiter keyed by client ip',
    'encode and decode varint integers for a compact binary wire format',
    'run up to four shell commands concurrently and stop on first failure',
    'verify ed25519 signatures on a downloaded release manifest',
    'convert camelcase json keys into snakecase recursively without mutating input',
]
ASK_BUGS = [
    'my go http server leaks goroutines when clients disconnect mid-stream',
    'postgres skips my composite b-tree index when filtering on the second column',
    'redis memory keeps climbing even though every key has a ttl',
    'kafka consumers keep triggering rebalances every five minutes',
    'my swiftui scrollview jumps back to the top whenever an item updates',
    'nginx returns 502 bad gateway on large websocket upgrade frames',
    'a rust tokio select loop starves one branch under heavy traffic',
    'git submodule status stays dirty inside ci builds on macos',
    'safari blocks third-party storage inside an embedded iframe widget',
    'my python multiprocessing pool deadlocks after logging inside a fork',
    'tailscale magicdns stops resolving after my laptop wakes from sleep',
    'an svg mask looks blurry on 2x retina displays in chromium',
]
ASK_REFACTOR_TARGETS = [
    'this giant switch statement', 'this recursive directory scanner', 'this manual sql query builder',
    'this polling background worker', 'this shared mutable cache', 'this monolithic express router',
]
ASK_REFACTOR_GOALS = [
    'separates pure parsing from disk io for easy unit testing',
    'cancels cleanly when a context deadline expires',
    'uses bounded queues so memory stays flat under burst load',
    'eliminates duplicate error handling branches across handlers',
    'streams results incrementally instead of buffering the whole payload',
]
ASK_PAIRS = [
    ('nats jetstream', 'kafka'), ('clickhouse', 'timescaledb'), ('grpc', 'connectrpc'),
    ('caddy', 'nginx'), ('polars', 'pandas'), ('biome', 'eslint plus prettier'),
    ('tailscale', 'wireguard manual mesh'), ('qdrant', 'pgvector'), ('svelte', 'solidjs'),
    ('elixir phoenix', 'go chi'), ('fly.io', 'railway'), ('age encryption', 'gpg'),
    ('protobuf', 'cbor'), ('hnsw', 'ivf-pq'), ('monorepo', 'polyrepo'),
]
ASK_SCENARIOS = [
    'a small team processing 50 million telemetry events per day',
    'a local-first desktop app syncing encrypted notes across devices',
    'an internal developer portal serving 400 engineers',
    'a high-throughput webhook ingestion pipeline with strict ordering',
    'a lightweight cli binary distributed via homebrew',
    'a multi-region saas app with strict tenant isolation',
]
ASK_MECHS = [
    'raft log replication', 'hnsw approximate nearest neighbor search', 'tcp congestion control bbr',
    'mvcc vacuuming in postgresql', 'copy-on-write b-trees in apfs', 'constant-time hmac comparison',
    'consistent hashing with virtual nodes', 'ed25519 deterministic signatures', 'bloom filter sizing math',
]
ASK_PHENOMS = [
    'tail latency spikes during garbage collection pauses',
    'cache stampedes overwhelm databases when hot keys expire simultaneously',
    'floating point summation loses precision across millions of terms',
    'tcp head-of-line blocking hurts multiplexed streams on lossy wifi',
    'clock skew breaks naive distributed locks',
    'subword tokenizers fragment numbers and camelcase identifiers',
]
ASK_DESIGNS = ['data model', 'retry policy', 'caching layer', 'backpressure protocol', 'audit log format', 'permission model', 'plugin lifecycle']
ASK_EDGES = ['partial network partitions', 'duplicate webhook deliveries', 'clock rollbacks', 'out-of-order events', 'corrupted disk writes', 'sudden process kills']
ASK_DOCS = ['onboarding playbook', 'rollout runbook', 'security threat model', 'disaster recovery drill', 'api deprecation guide', 'capacity plan']
ASK_INITS = ['migrating from mysql to postgres', 'enabling end-to-end encryption for user backups', 'rebuilding our search indexer in rust', 'splitting a regional cluster into active-active']
ASK_TRIP_FOCUSES = ['bookstores parks and neighborhood bakeries', 'coastal drives seafood and lighthouses', 'live jazz vinyl shops and museums', 'alpine hikes trains and cozy cafes', 'street food markets temples and galleries']
ASK_ROUTINES = ['30-minute morning mobility routine', '4-week half-marathon taper schedule', 'sunday evening weekly review template', '3-month piano practice plan', 'beginner espresso dialing workflow']
ASK_ROUTINE_GOALS = ['busy parents with limited equipment', 'someone recovering from tight hamstrings', 'staying organized across three active engineering projects', 'building jazz chord sight-reading fluency']
ASK_BRAINSTORM = ['names', 'taglines', 'workshop exercises', 'demo scenarios', 'customer interview questions', 'blog post angles']
ASK_VENTURES = ['an offline markdown journal for mac', 'a lightweight uptime monitor for indie devs', 'a local podcast audio cleaner', 'a calm family calendar app', 'a fast csv explorer']
ASK_GOALS = ['shorten our ci test feedback loop', 'keep pull requests small and reviewable', 'make error messages actionable for first-time users', 'cut memory usage in a long-running daemon', 'improve keyboard discoverability without visual clutter']
ASK_TEST_TARGETS = ['a cron expression evaluator', 'a url canonicalizer', 'a token bucket rate limiter', 'a markdown table parser', 'an lru eviction cache', 'a semver range matcher']
ASK_WORK_ITEMS = ['these six tech debt tickets', 'our upcoming schema migrations', 'three customer escalations and a security patch']
ASK_LIMITS = ['two engineers before the end of the month', 'strict zero-downtime maintenance windows', 'a frozen public api contract']
ASK_DILEMMAS = ['whether to build our own billing portal or use hosted checkout', 'how much telemetry to keep strictly local on device', 'when to split a growing library into separate packages', 'how to price a desktop utility fairly without subscriptions']
ASK_REVIEWS = ['this sql migration script', 'this concurrent queue implementation', 'this oauth callback handler', 'this backup retention policy']
ASK_EVALS = ['candidate system design interviews', 'vendor observability tools', 'open source embedding models', 'local speech-to-text engines']

# Fresh Ask Page Context templates (deictic references to current page / selected tabs)
PAGE_SINGLE = [
    'summarize this {doc}',
    'summarize this {doc} in {n} short points',
    'give me the executive summary of this {doc}',
    'tldr of this {doc}',
    'break down this {doc} for a beginner',
    'what is the core takeaway of this {doc}',
    'what does this {doc} conclude',
    'walk me through the {part} on this {doc}',
    'explain the {part} shown here',
    'translate this {doc} to {lang}',
    'rewrite this {doc} in simpler language',
    'extract every {item} from this {doc}',
    'pull all {items} out of this {doc}',
    'find where this {doc} mentions {topic}',
    'does this {doc} cover {topic}',
    'check the {detail} listed on this {doc}',
    'what limitations does this {doc} acknowledge',
    'spot any logical flaws in this {doc}',
    'verify the numbers cited in this {doc}',
    'turn the instructions on this {doc} into a {fmt}',
    'export the data table on this {doc} as {tbl}',
    'draft a thoughtful comment on this {target}',
    'compose a brief reply to this {target}',
    'list every requirement mentioned in this {doc}',
    'what dependencies does this {doc} assume',
    'highlight any gotchas or warnings in this {doc}',
    'summarize the reader discussion on this {doc}',
    'what is the author recommending in this {doc}',
    'are there any hidden fees mentioned on this {doc}',
    'give me three follow-up questions to ask about this {doc}',
]
PAGE_MULTI = [
    'compare these {tabs}',
    'compare the {attr} across these {tabs}',
    'which of these {tabs} offers the strongest {attr}',
    'synthesize the arguments across these {tabs}',
    'find where these {tabs} disagree',
    'build a comparison matrix from these {tabs}',
    'combine the checklists from these {tabs}',
    'rank these {tabs} by {attr}',
    'summarize what all of these {tabs} have in common',
    'pick the best option among these {tabs} for a small team',
]
P_DOCS = ['webpage', 'blog post', 'whitepaper', 'spec', 'rfc', 'tutorial', 'documentation', 'announcement', 'case study', 'manual', 'policy page', 'faq', 'newsletter', 'issue thread', 'diff']
P_PARTS = ['sequence diagram', 'benchmark graph', 'yaml snippet', 'math equation', 'pricing grid', 'stack trace', 'timeline', 'config example', 'state machine']
P_LANGS = ['english', 'spanish', 'french', 'german', 'italian', 'portuguese', 'korean', 'plain language']
P_ITEMS = ['statistics', 'timestamps', 'code commands', 'hyperlinks', 'open questions', 'milestones', 'risks', 'definitions', 'authors', 'footnotes']
P_ITEM_SG = ['command', 'url', 'date', 'fee', 'risk', 'assumption', 'definition', 'shortcut']
P_TOPICS = ['offline sync', 'arm64 builds', 'sso login', 'data retention', 'billing limits', 'custom domains', 'self hosting', 'audit logs']
P_DETAILS = ['shipping window', 'sla uptime', 'seat minimum', 'renewal term', 'license type', 'deprecation date', 'support email', 'storage cap']
P_FMTS = ['numbered checklist', 'quick reference card', 'flashcard set', 'action plan', 'markdown outline']
P_TBLS = ['json array', 'csv rows', 'markdown table', 'sql inserts']
P_TARGETS = ['discussion thread', 'code review', 'support ticket', 'rfc proposal', 'announcement post', 'message']
P_TABS = ['tabs', 'pages', 'open tabs', 'selected tabs', 'vendors', 'docs', 'candidates', 'listings']
P_ATTRS = ['latency', 'pricing', 'ergonomics', 'security model', 'durability', 'ease of setup', 'api coverage', 'total cost']

# Fresh Commands & Settings: both natural short 1-3 word command/setting forms AND action phrases
# (all filtered strictly through LeakGuard so 0 exact and 0 near-duplicate leaks exist!).
CMD_ACTIONS = [
    # Short 1-3 word commands & browser actions (crucial for real launcher usage!)
    'split horizontally', 'split vertically', 'split window', 'stacked panes', 'vertical split',
    'incognito', 'incognito mode', 'private session', 'private mode', 'guest window',
    'clear storage', 'erase cookies', 'delete cache', 'wipe history', 'browsing data',
    'mute audio', 'unmute audio', 'unmute tab', 'mute browser', 'sound off', 'audio off',
    'unpin tab', 'pin active tab', 'duplicate tab', 'close current tab', 'close tab',
    'close other tabs', 'close right tabs', 'restore tab', 'reopen tab', 'undo close tab',
    'blank tab', 'new browser window', 'downloads', 'downloads shelf', 'recent downloads',
    'bypass cache', 'refresh cleanly', 'reload ignoring cache', 'hard refresh', 'empty cache reload',
    'add bookmark', 'bookmark manager', 'bookmarks', 'browsing history', 'full history',
    'sidebar', 'collapse sidebar', 'expand sidebar', 'full screen', 'fullscreen mode',
    'zoom in', 'zoom out', 'reset zoom', 'find on page', 'print page', 'copy link', 'copy url',
    'screen capture', 'capture full page', 'region capture', 'area capture', 'page screenshot',
    'web inspector', 'inspector', 'javascript console', 'browser console', 'dev tools', 'inspect page',
    'floating player', 'pip mode', 'video popout', 'popout video', 'mini player',
    'extensions', 'extension manager', 'unpacked extensions', 'dev mode', 'developer mode',
    'tidy tabs', 'organize tabs', 'sort tabs', 'group tabs', 'submit feedback', 'report bug',
    # Short 1-3 word settings names & topics (distinct browser/settings vocabulary — no generic app/tab nouns!)
    'settings', 'preferences', 'browser preferences',
    'general settings', 'search provider', 'search engine', 'aux updates', 'software update', 'auto updates',
    'background updates', 'link routing', 'space routing', 'tab cleanup', 'auto archive',
    'display language', 'language settings', 'spell checker', 'spellcheck', 'confirm quit', 'quit prompt',
    'download naming', 'smart downloads', 'clear ranking', 'ranking reset', 'search learning reset',
    'appearance', 'light theme', 'dark theme', 'dark appearance', 'theme colors', 'aura theme',
    'accent color', 'frosted glass', 'glass blur', 'blur radius', 'vertical tabs', 'horizontal tabs',
    'tab layout', 'app icon', 'custom icon', 'font size',
    'shortcuts', 'keyboard bindings', 'key bindings', 'global hotkeys', 'hotkey map', 'export shortcuts',
    'privacy', 'ad blocking', 'tracker blocker', 'block trackers', 'third party cookies', 'cookie rules',
    'site permissions', 'camera permission', 'microphone permission', 'security settings',
    'agent settings', 'agent access', 'access level', 'full access', 'ask first', 'read only',
    'reasoning effort', 'default effort', 'sandbox', 'sandbox mode', 'approval rules', 'auto approve',
    'model settings', 'ai models', 'model catalog', 'ai providers', 'provider key', 'api key', 'secret keys',
    'local ollama', 'lm studio', 'custom endpoints', 'default model', 'claude cli', 'codex cli',
    'memory settings', 'local memory', 'memory index', 'rebuild index', 'context awareness', 'memory files',
    'memory dreaming', 'dreaming schedule',
    'mini launcher', 'mini popup', 'popup shortcut', 'launcher hotkey', 'global shortcut',
    'browser import', 'firefox import', 'setup wizard', 'run setup', 'browser onboarding',
    'routine settings', 'scheduled routines', 'new routine', 'agent skills', 'skill settings',
    'mcp servers', 'add mcp', 'remote control', 'mobile pairing', 'pair phone',
    'connected devices', 'developer settings', 'pairing code', 'account settings', 'sign in', 'sign out',
    'member badge', 'archived chats', 'usage statistics', 'lasso settings', 'channel settings',
    'inbox settings', 'project settings', 'troubleshoot aux', 'browser diagnostics',
    'dev tools', 'web devtools', 'picture-in-picture', 'pip toggle', 'adblock', 'ad-blocker', 'block adverts', 'snip screen', 'snip tool',
    # Multi-word natural command/setting actions
    'stack tabs vertically', 'split window horizontally', 'enter split view', 'exit split view',
    'open private window', 'start incognito session', 'launch private browsing',
    'delete browsing cookies', 'erase cached images', 'clear site storage', 'wipe browser history',
    'unmute current tab', 'silence active tab', 'mute audio on site', 'toggle tab sound',
    'unpin current tab', 'duplicate current tab', 'close tabs to the right', 'close duplicate tabs',
    'pin this tab', 'unpin this tab', 'mute this tab', 'unmute this tab', 'duplicate this tab',
    'reload this tab', 'close this tab', 'bookmark this tab', 'move this tab to new window',
    'reopen last closed tab', 'restore previous tab', 'open blank tab', 'create new browser window',
    'open downloads shelf', 'show recent downloads', 'bypass browser cache', 'save page to bookmarks',
    'open bookmark manager', 'browse full history', 'collapse left sidebar', 'toggle full screen mode',
    'reset page zoom to 100', 'capture full page image', 'capture visible region', 'open web inspector',
    'toggle javascript console', 'pop video into floating player', 'toggle picture in picture',
    'open extension manager', 'toggle unpacked developer mode', 'organize open tabs', 'tidy workspace tabs',
    'send product feedback', 'open troubleshooting diagnostics', 'copy current page link',
    'open browser preferences', 'change default search provider', 'check for aux updates',
    'toggle automatic background updates', 'configure link routing', 'adjust automatic tab cleanup',
    'set preferred display languages', 'enable spell checking', 'toggle confirm before quitting',
    'enable smart download naming', 'clear learned search weights', 'reset launcher ranking history',
    'switch to light theme', 'enable dark appearance', 'customize aura colors', 'adjust frosted glass blur',
    'switch to vertical sidebar tabs', 'switch to horizontal top tabs', 'choose custom app icon',
    'customize keyboard bindings', 'reassign global hotkeys', 'export keyboard shortcuts',
    'configure ad and tracker blocker', 'manage third party cookies', 'review site permissions',
    'configure agent access level', 'switch agent to full access', 'set agent to ask first',
    'set agent to read only', 'choose default reasoning effort', 'configure sandbox behavior',
    'configure ai model providers', 'update provider api key', 'connect local ollama server',
    'configure lm studio endpoint', 'manage custom provider endpoints', 'select default chat model',
    'configure local memory indexing', 'rebuild local memory index', 'toggle context awareness capture',
    'inspect memory markdown files', 'configure memory dreaming schedule',
    'enable global mini launcher', 'change mini popup hotkey', 'disable mini popup shortcut',
    'import bookmarks from firefox', 'import browser history', 'launch onboarding setup wizard',
    'manage scheduled routines', 'create new automated routine', 'browse installed agent skills',
    'configure mcp server connections', 'add new mcp server', 'enable remote control access',
    'pair mobile companion app', 'manage connected devices', 'open developer pairing settings',
    'manage aux account sign in', 'view member badge', 'browse archived conversations',
    'view usage statistics', 'configure lasso overlay', 'manage messaging channels', 'manage workspaces and projects',
]
CMD_TOPICS_SHORT = [
    'theme', 'dark theme', 'light theme', 'appearance', 'blur', 'sidebar', 'shortcuts',
    'hotkeys', 'keybindings', 'privacy', 'cookies', 'trackers', 'ad blocker', 'permissions',
    'sandbox', 'agent', 'models', 'providers', 'api key', 'ollama', 'memory', 'dreaming',
    'mini popup', 'launcher', 'updates', 'languages', 'spell check', 'link routing',
    'tab cleanup', 'search engine', 'extensions', 'developer mode', 'routines', 'skills',
    'mcp', 'remote control', 'account', 'channels', 'lasso', 'projects', 'downloads',
]
CMD_SUFFIXES = [' settings', ' preferences', ' options', ' toggle', ' panel', ' config']
CMD_VERBS = ['open ', 'go to ', 'show ', 'configure ', 'change ', 'edit ', 'manage ', 'toggle ', 'enable ', 'disable ', 'turn on ', 'turn off ', 'switch to ']

# Fresh Recall vocabularies
RECALL_TOPICS = [
    'redis ttl memory leak', 'postgres partition migration', 'envoy timeout tuning',
    'lisbon bakery itinerary', 'home renovation budget', 'go goroutine leak fix',
    'ed25519 manifest signing', 'tailscale acl rules', 'bambu lab filament profile',
    'mortgage refinance rates', 'dental insurance claim', 'bike fitting measurements',
    'podcast microphone gain', 'studio lighting diagram', 'espresso water chemistry',
    'focaccia fermentation times', 'summer camp registration', 'car tire rotation log',
    'tax accountant checklist', 'health savings receipts', 'stock option vesting',
    'kubernetes ingress rewrite', 'terraform state import', 'clickhouse schema design',
    'grafana alert thresholds', 'posthog funnel setup', 'resend domain dkim',
    'safari iframe storage bug', 'swiftui scroll position', 'metal shader pipeline',
    'vision ocr benchmark', 'coreaudio buffer size', 'playwright flaky test fix',
    'svelte runes migration', 'astro blog layout', 'graphql cursor schema',
    'webhook hmac verification', 'rate limiter token bucket', 'dns failover plan',
    'on-call handoff checklist', 'hiring scorecard template', 'board deck narrative',
    'beta feedback themes', 'pricing tier experiment', 'customer churn analysis',
    'annual reading highlights', 'winter jacket sizing', 'running shoe mileage',
    'coffee bean tasting notes', 'garden soil amendment', 'woodshop dust collection',
]
RECALL_TFS = ['yesterday', 'last week', 'earlier', 'a few days ago', 'last month', 'previously', 'this morning', 'last tuesday', 'earlier today']
RECALL_TMPLS = [
    '{topic} chat',
    'find my chat about {topic}',
    'open my past conversation on {topic}',
    'previous chat covering {topic}',
    'old thread where we worked on {topic}',
    'earlier discussion regarding {topic}',
    'which conversation mentioned {topic}',
    'locate the chat from {tf} about {topic}',
    'what did we conclude about {topic} {tf}',
    'what did we talk through for {topic}',
    'remember my notes about {topic}',
    'recall what I wrote down for {topic}',
    'search my memory for {topic}',
    'look up {topic} in my memory',
    'my memory entry about {topic}',
    'what did I save in memory regarding {topic}',
    'what did I tell aux regarding {topic}',
    'find the saved memory on {topic}',
    'remind me of our decision on {topic}',
    'my saved notes covering {topic}',
    'my recorded preference on {topic}',
    'that {topic} post I read {tf}',
    'that {topic} page from {tf}',
    'what was the {topic} link I saw {tf}',
    'where did I store {topic}',
    'where is my {topic} document from {tf}',
    'find that {topic} file I opened {tf}',
    'what did I bookmark for {topic}',
    'recall the {topic} guide I visited {tf}',
    'what was inside the {topic} note',
]


NAV_SYNTH_APP_PREFIXES = ['Code', 'Note', 'Data', 'Time', 'Mail', 'Photo', 'Video', 'Audio', 'Net', 'Git', 'Sql', 'File', 'Cloud', 'Task', 'Desk', 'Font', 'Color', 'Wave', 'Beam', 'Pixel', 'Frame', 'Sound', 'Sketch', 'Chart', 'Vault', 'Sync', 'Quick', 'Hyper', 'Nova', 'Pulse', 'Craft', 'Focus']
NAV_SYNTH_APP_SUFFIXES = ['Pad', 'Box', 'Lab', 'Pro', 'Flow', 'View', 'Watch', 'Studio', 'Kit', 'Deck', 'Forge', 'Pilot', 'Works', 'Hub', 'Cast', 'Edit', 'Scan', 'Dock', 'Base', 'Trace', 'Board', 'Craft', 'Note', 'List', 'Mate', 'Tool', 'Guard', 'Calc']
NAV_GENERIC_SERVICES = [
    'acme', 'globex', 'initech', 'umbrella', 'waystar', 'hooli', 'piedpiper', 'soylent',
    'datadog', 'buildbot', 'sentry', 'launchdarkly', 'segment', 'algolia', 'fastmail',
    'backblaze', 'hetzner', 'vultr', 'linode', 'heroku', 'dokku', 'rancher', 'argocd',
    'sonarqube', 'codecov', 'chromatic', 'percy', 'browserstack', 'saucelabs', 'checkly',
    'statuspage', 'opsgenie', 'victorops', 'chronosphere', 'lightstep', 'newrelic', 'splunk',
    'sumologic', 'logtail', 'axiom', 'upstash', 'turso', 'cockroachdb', 'timescale', 'fauna',
]
NAV_TAB_NOUNS = [
    'dashboard', 'console', 'billing', 'invoices', 'alerts', 'incidents', 'traces', 'logs',
    'metrics', 'pipelines', 'workflows', 'deploys', 'deployments', 'releases', 'issues',
    'pulls', 'commits', 'branches', 'tables', 'clusters', 'droplets', 'buckets', 'queues',
    'docs', 'reference', 'indexes', 'guidelines', 'onboarding', 'wiki', 'roadmap', 'errors',
    'typeerror', 'checkout', 'staging', 'prod', 'dictionary', 'monitors', 'analytics', 'webhooks',
]


def sample_surface(rng: random.Random, p_mini: float = 0.5) -> str:
    return 'mini' if rng.random() < p_mini else 'cmd-t'


def sample_app_cat(rng: random.Random, surface: str) -> str:
    if surface == 'cmd-t':
        return 'aux'
    return rng.choices(APP_CATEGORIES, weights=[0.25, 0.3, 0.2, 0.15, 0.1])[0]


def gen_class_rows(rng: random.Random, label: int, target_unique: int, guard: LeakGuard) -> list[tuple[str, int]]:
    rows: list[tuple[str, int]] = []
    seen_formatted: set[str] = set()
    attempts = 0
    max_attempts = target_unique * 25

    while len(rows) < target_unique and attempts < max_attempts:
        attempts += 1
        q = ''
        surface = sample_surface(rng)
        page = 1 if (surface == 'cmd-t' or rng.random() < 0.3) else 0
        tabs = rng.choices([0, 1, 2], weights=[0.75, 0.18, 0.07])[0] if page else 0
        app_cat = sample_app_cat(rng, surface)
        lex = 0
        allow_short_cmd = False

        if label == 0:  # navigate_local
            kind = rng.choices(
                ['url', 'localhost', 'app', 'abbrev', 'site_multi', 'file', 'space', 'quick_answer', 'verb_local'],
                weights=[0.16, 0.08, 0.20, 0.10, 0.22, 0.10, 0.04, 0.06, 0.04],
            )[0]
            surface = sample_surface(rng, 0.58 if kind in ('app', 'file', 'abbrev') else 0.45)
            page = 1 if (surface == 'cmd-t' or rng.random() < 0.3) else 0
            app_cat = sample_app_cat(rng, surface)
            lex = 2
            if kind == 'url':
                dom = rng.choice(FRESH_DOMAINS)
                pth = rng.choice(FRESH_PATHS)
                scheme = 'https://' if rng.random() < 0.25 else ''
                q = f'{scheme}{dom}{pth}'
                lex = 2
            elif kind == 'localhost':
                q = f'{rng.choice(FRESH_LOCAL_HOSTS)}{rng.choice(["", "/status", "/v1", "/admin", "/graphql", "/ui"])}'
                lex = 2
            elif kind == 'app':
                if rng.random() < 0.55:
                    app = rng.choice(FRESH_APPS)
                    q = app[:rng.randint(3, min(len(app) - 1, 9))] if (rng.random() < 0.35 and len(app) > 4) else app
                else:
                    # Synthetic proper-noun Mac apps so the router generalizes to ANY unseen app name at l=2!
                    q = rng.choice(NAV_SYNTH_APP_PREFIXES) + rng.choice(NAV_SYNTH_APP_SUFFIXES)
                lex = 2
            elif kind == 'abbrev':
                if rng.random() < 0.6:
                    q = rng.choice(FRESH_ABBREVS)
                else:
                    letters = 'bcdfghklmnprstvwxz'
                    q = ''.join(rng.choices(letters, k=rng.choice([2, 3, 4])))
                lex = rng.choices([0, 1, 2], weights=[0.70, 0.20, 0.10])[0]
            elif kind == 'site_multi':
                if rng.random() < 0.5:
                    site, words = rng.choice(FRESH_SITES)
                    w = rng.choice(words)
                else:
                    site = rng.choice(NAV_GENERIC_SERVICES)
                    w = rng.choice(NAV_TAB_NOUNS)
                q = f'{w} {site}' if rng.random() < 0.4 else f'{site} {w}'
                # Local tabs/bookmarks match Stage-0 at tier 3-4 (l=1) or tier 5-6 (l=2)!
                lex = rng.choices([1, 2], weights=[0.70, 0.30])[0]
            elif kind == 'file':
                fname = rng.choice(FRESH_FILES)
                if rng.random() < 0.35 and '.' in fname:
                    q = fname.rsplit('.', 1)[0]
                else:
                    q = fname
                lex = rng.choices([1, 2], weights=[0.35, 0.65])[0]
            elif kind == 'space':
                sp = rng.choice(FRESH_SPACES)
                q = sp if rng.random() < 0.45 else f'{sp} space'
                lex = rng.choices([0, 1, 2], weights=[0.20, 0.30, 0.50])[0]
            elif kind == 'quick_answer':
                sub = rng.choice(['math', 'unit', 'tz', 'epoch', 'base', 'pct'])
                if sub == 'math':
                    a, b = rng.randint(3, 980), rng.randint(2, 95)
                    op = rng.choice(['+', '-', '*', '/', '×'])
                    q = f'{a} {op} {b}' if rng.random() < 0.8 else f'{rng.randint(5, 85)}% of {rng.randint(40, 900)}'
                elif sub == 'unit':
                    v = rng.randint(2, 800)
                    u1, u2 = rng.choice([('km', 'mi'), ('mi', 'km'), ('lb', 'kg'), ('kg', 'lb'), ('c', 'f'), ('f', 'c'), ('gb', 'mb'), ('ml', 'fl oz'), ('ft', 'm'), ('m/s', 'mph'), ('tb', 'gb'), ('oz', 'g')])
                    q = f'{v} {u1} {rng.choice(["to", "in"])} {u2}'
                elif sub == 'tz':
                    hr = rng.randint(1, 12)
                    z1, z2 = rng.sample(['EST', 'PST', 'CST', 'MST', 'UTC', 'GMT', 'JST', 'CET', 'IST', 'Paris', 'Berlin', 'Sydney', 'Denver', 'Seoul'], 2)
                    q = f'{hr}{rng.choice(["am", "pm"])} {z1} {rng.choice(["to", "in"])} {z2}' if rng.random() < 0.78 else f'time in {z1}'
                elif sub == 'epoch':
                    ts = rng.randint(1550000000, 1790000000)
                    q = rng.choice([f'epoch {ts}', f'unix {ts}', f'{ts} to iso', f'2025-{rng.randint(1,12):02d}-{rng.randint(1,28):02d} to unix'])
                elif sub == 'base':
                    n = rng.randint(17, 65000)
                    q = rng.choice([hex(n), bin(n), oct(n), f'{n} to hex', f'{n} in binary', f'{n} to octal'])
                else:
                    a, b = rng.randint(15, 600), rng.randint(15, 600)
                    if a == b:
                        b += 13
                    q = rng.choice([f'{a} to {b} in %', f'{a} to {b} in percent', f'percent change {a} to {b}'])
                lex = 2
            else:
                q = rng.choice([
                    'Project Brief', 'Draft Proposal', 'Budget Forecast', 'Sprint Retro',
                    'Expense Sheet', 'Travel Itinerary', 'Design Tokens', 'Release Notes',
                    'Merge requests', 'Grafana Alerts', 'Runbooks', 'Write.md', 'Plan Q3.md',
                    'Help Desk', 'Summary Deck.key', 'Review Queue', 'Prompt Catalog',
                ])
                lex = 2

        elif label == 1:  # web_search
            kind = rng.choices(['tech', 'everyday', 'single', 'lookup'], weights=[0.46, 0.34, 0.10, 0.10])[0]
            surface = sample_surface(rng, 0.45)
            page = 1 if (surface == 'cmd-t' or rng.random() < 0.3) else 0
            app_cat = sample_app_cat(rng, surface)
            # Real web searches have no local match in Stage-0 (l=0 overwhelmingly!)
            lex = rng.choices([0, 1], weights=[0.97, 0.03])[0]
            if kind == 'tech':
                mod = rng.choice(FRESH_TECH_MODS)
                q = f'{rng.choice(FRESH_TECH_QUERIES)} {mod}'.strip() if mod else rng.choice(FRESH_TECH_QUERIES)
            elif kind == 'everyday':
                p1, p2 = rng.sample(FRESH_PRODUCTS, 2)
                q = rng.choice(FRESH_WEB_TEMPLATES).format(
                    city=rng.choice(FRESH_CITIES), product=p1, product2=p2,
                    store=rng.choice(FRESH_STORES), airline=rng.choice(FRESH_AIRLINES),
                    flight=rng.choice(FRESH_FLIGHTS), food=rng.choice(FRESH_FOODS),
                    sport=rng.choice(FRESH_SPORTS), tool=rng.choice(FRESH_TOOLS),
                    concept=rng.choice(FRESH_CONCEPTS), css_mq=rng.choice(CSS_MQS),
                )
            elif kind == 'single':
                w = rng.choice(FRESH_SINGLE_WEB)
                q = w if rng.random() < 0.45 else f'{w} {rng.choice(["docs", "guide", "2026", "tutorial", "comparison", "pricing", "examples"])}'
            else:
                q = rng.choice([
                    f'how to install {rng.choice(FRESH_TOOLS)}',
                    f'what is {rng.choice(FRESH_CONCEPTS)}',
                    f'{rng.choice(FRESH_PRODUCTS)} specs',
                    f'{rng.choice(FRESH_CITIES)} airport code',
                    f'{rng.choice(FRESH_FOODS)} recipe ratio',
                    f'{rng.choice(FRESH_TOOLS)} vs {rng.choice(FRESH_TOOLS)}',
                ])

        elif label == 2:  # ask_aux
            surface = sample_surface(rng, 0.5)
            page = 1 if (surface == 'cmd-t' or rng.random() < 0.25) else 0
            app_cat = sample_app_cat(rng, surface)
            lex = rng.choices([0, 1, 2], weights=[0.78, 0.18, 0.04])[0]
            pair_a, pair_b = rng.choice(ASK_PAIRS)
            q = rng.choice(ASK_TEMPLATES).format(
                tone=rng.choice(ASK_TONES), artifact=rng.choice(ASK_ARTIFACTS),
                audience=rng.choice(ASK_AUDIENCES), topic=rng.choice(ASK_TOPICS),
                style=rng.choice(ASK_STYLES), keep_part=rng.choice(ASK_KEEP),
                lang=rng.choice(ASK_LANGS), code_task=rng.choice(ASK_CODE_TASKS),
                bug=rng.choice(ASK_BUGS), refactor_target=rng.choice(ASK_REFACTOR_TARGETS),
                refactor_goal=rng.choice(ASK_REFACTOR_GOALS), pair_a=pair_a, pair_b=pair_b,
                scenario=rng.choice(ASK_SCENARIOS), mechanism=rng.choice(ASK_MECHS),
                phenom=rng.choice(ASK_PHENOMS), design_obj=rng.choice(ASK_DESIGNS),
                edge_case=rng.choice(ASK_EDGES), doc_type=rng.choice(ASK_DOCS),
                initiative=rng.choice(ASK_INITS), trip_len=rng.choice(['3-day', '4-day', '5-day', 'long weekend']),
                city=rng.choice(FRESH_CITIES), trip_focus=rng.choice(ASK_TRIP_FOCUSES),
                routine_type=rng.choice(ASK_ROUTINES), routine_goal=rng.choice(ASK_ROUTINE_GOALS),
                cnt=rng.choice(['4', '5', '6', '8', '10']), brainstorm_obj=rng.choice(ASK_BRAINSTORM),
                venture=rng.choice(ASK_VENTURES), goal_verb=rng.choice(ASK_GOALS),
                test_target=rng.choice(ASK_TEST_TARGETS), work_items=rng.choice(ASK_WORK_ITEMS),
                limit=rng.choice(ASK_LIMITS), dilemma=rng.choice(ASK_DILEMMAS),
                review_obj=rng.choice(ASK_REVIEWS), eval_subject=rng.choice(ASK_EVALS),
                meal_kind=rng.choice(MEAL_KINDS), mins=rng.choice(['10', '15', '20', '25']),
            )
            if rng.random() < 0.14:
                q = rng.choice(['please ', 'can you ', 'could you ']) + q

        elif label == 3:  # ask_page_context
            surface = sample_surface(rng, 0.45)
            is_multi = rng.random() < 0.28
            page = 1
            tabs = 2 if is_multi else rng.choices([0, 1], weights=[0.7, 0.3])[0]
            app_cat = 'aux' if surface == 'cmd-t' else rng.choices(['aux', 'other', 'code'], weights=[0.7, 0.2, 0.1])[0]
            lex = rng.choices([0, 1, 2], weights=[0.80, 0.16, 0.04])[0]
            if is_multi:
                q = rng.choice(PAGE_MULTI).format(tabs=rng.choice(P_TABS), attr=rng.choice(P_ATTRS))
            else:
                q = rng.choice(PAGE_SINGLE).format(
                    doc=rng.choice(P_DOCS), n=rng.choice(['3', '4', '5', 'three', 'five']),
                    part=rng.choice(P_PARTS), lang=rng.choice(P_LANGS),
                    item=rng.choice(P_ITEM_SG), items=rng.choice(P_ITEMS),
                    topic=rng.choice(P_TOPICS), detail=rng.choice(P_DETAILS),
                    fmt=rng.choice(P_FMTS), tbl=rng.choice(P_TBLS), target=rng.choice(P_TARGETS),
                )
            if rng.random() < 0.12:
                q = rng.choice(['please ', 'can you ']) + q

        elif label == 4:  # command_or_setting
            surface = sample_surface(rng, 0.5)
            page = 1 if (surface == 'cmd-t' or rng.random() < 0.3) else 0
            app_cat = 'aux' if surface == 'cmd-t' else rng.choices(APP_CATEGORIES, weights=[0.5, 0.15, 0.15, 0.1, 0.1])[0]
            lex = rng.choices([0, 1, 2], weights=[0.30, 0.35, 0.35])[0]
            if rng.random() < 0.55:
                base = rng.choice(CMD_ACTIONS)
                prefix = rng.choice(CMD_VERBS) if rng.random() < 0.35 else ''
                if prefix and base.startswith(prefix.strip()):
                    prefix = ''
                q = f'{prefix}{base}'.strip()
            else:
                topic = rng.choice(CMD_TOPICS_SHORT)
                # Always pair a short topic with a command verb or setting suffix so bare generic nouns stay distinct from apps/tabs
                mode = rng.choice(['verb', 'suffix', 'both'])
                verb = rng.choice(CMD_VERBS) if mode in ('verb', 'both') else ''
                suf = rng.choice(CMD_SUFFIXES) if mode in ('suffix', 'both') else ''
                q = f'{verb}{topic}{suf}'.strip()
            allow_short_cmd = False

        else:  # recall
            surface = sample_surface(rng, 0.5)
            page = 1 if (surface == 'cmd-t' or rng.random() < 0.25) else 0
            tabs = rng.choices([0, 1], weights=[0.85, 0.15])[0] if page else 0
            app_cat = sample_app_cat(rng, surface)
            lex = rng.choices([0, 1, 2], weights=[0.45, 0.35, 0.20])[0]
            q = rng.choice(RECALL_TMPLS).format(topic=rng.choice(RECALL_TOPICS), tf=rng.choice(RECALL_TFS))
            if rng.random() < 0.12:
                q = rng.choice(['can you ', 'please ']) + q

        if guard.is_leaky(q, allow_short_command=allow_short_cmd):
            continue
        formatted = format_input(surface, page, tabs, app_cat, lex, q)
        if formatted in seen_formatted:
            continue
        seen_formatted.add(formatted)
        rows.append((formatted, label))

    return rows


def audit_leakage(rows: list[tuple[str, int]], guard: LeakGuard) -> dict:
    exact_hits = 0
    near_hits = 0
    for text, _ in rows:
        q = text.split('] ', 1)[1]
        if q in guard.exact:
            exact_hits += 1
        elif guard.is_leaky(q):
            near_hits += 1
    return {'exactLeaks': exact_hits, 'nearDuplicateLeaks': near_hits}


def build_dataset(out_dir: Path, seed: int = 42):
    rng = random.Random(seed)
    guard = LeakGuard(BENCH_CASES)
    print(f'LeakGuard armed with {len(guard.exact)} exact, {len(guard.multi_all)} multi-word, {len(guard.trigrams)} trigrams, {len(guard.content_bigrams)} content bigrams.')

    # Target ~42,000 deduplicated (context, query) rows across all 6 classes
    targets = {0: 7500, 1: 7500, 2: 7500, 3: 6500, 4: 6500, 5: 6500}
    all_rows: list[tuple[str, int]] = []
    for label, count in targets.items():
        cls_rows = gen_class_rows(rng, label, count, guard)
        print(f'  class {label} ({INTENT_LABELS[label]}): generated {len(cls_rows)} / {count} clean unique rows')
        all_rows.extend(cls_rows)

    # Group by normalized query text so identical query text NEVER spans both train and val!
    by_query: dict[str, list[tuple[str, int]]] = {}
    for text, label in all_rows:
        q = text.split('] ', 1)[1]
        by_query.setdefault(q, []).append((text, label))

    queries = list(by_query.keys())
    rng.shuffle(queries)
    val_cut = int(len(queries) * 0.14)
    val_queries = set(queries[:val_cut])

    train_rows, val_rows = [], []
    for q, items in by_query.items():
        if q in val_queries:
            val_rows.extend(items)
        else:
            train_rows.extend(items)

    rng.shuffle(train_rows)
    rng.shuffle(val_rows)

    audit_train = audit_leakage(train_rows, guard)
    audit_val = audit_leakage(val_rows, guard)
    assert audit_train['exactLeaks'] == 0 and audit_train['nearDuplicateLeaks'] == 0, f'Train leak: {audit_train}'
    assert audit_val['exactLeaks'] == 0 and audit_val['nearDuplicateLeaks'] == 0, f'Val leak: {audit_val}'
    total_rows = len(train_rows) + len(val_rows)
    assert total_rows >= 40000, f'Expected >= 40,000 deduplicated rows, got {total_rows}'

    out_dir.mkdir(parents=True, exist_ok=True)
    for split_name, split_rows in (('train', train_rows), ('val', val_rows)):
        path = out_dir / f'{split_name}.jsonl'
        with path.open('w', encoding='utf-8') as f:
            for text, label in split_rows:
                f.write(json.dumps({'text': text, 'label': label}, ensure_ascii=False) + '\n')

    stats = {
        'seed': seed,
        'totalRows': total_rows,
        'heldoutExcluded': len(guard.exact),
        'leakAudit': {'train': audit_train, 'val': audit_val},
        'train': {'total': len(train_rows), 'byClass': {INTENT_LABELS[k]: v for k, v in sorted(Counter(l for _, l in train_rows).items())}},
        'val': {'total': len(val_rows), 'byClass': {INTENT_LABELS[k]: v for k, v in sorted(Counter(l for _, l in val_rows).items())}},
        'uniqueQueriesTrain': len(queries) - len(val_queries),
        'uniqueQueriesVal': len(val_queries),
    }
    (out_dir / 'dataset-stats.json').write_text(json.dumps(stats, indent=2) + '\n')
    print(json.dumps(stats, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, default=ROOT / 'out/launcher-ml/dataset')
    parser.add_argument('--seed', type=int, default=42)
    args = parser.parse_args()
    build_dataset(args.out.resolve(), args.seed)


if __name__ == '__main__':
    main()
