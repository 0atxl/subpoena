import type { IncomingMessage, ServerResponse } from 'node:http';
import { PRESET_HANDLES } from './presets.js';
import {
  GITHUB_API_BASE,
  buildGitHubHeaders,
  isValidGitHubHandle,
  resolveGitHubToken,
  safeFetchGitHub,
  type FetchLike,
} from './gh.js';
import { isOptedOut } from '../src/optout.js';
import {
  getCuratedSuspects,
  type WantedResponsePayload,
  type WantedSuspect,
} from '../src/engine/wanted.js';

export interface FetchWantedOptions {
  token?: string;
  fetchImpl?: FetchLike;
  now?: Date;
  bypassCache?: boolean;
  upstreamTimeoutMs?: number;
}

export interface FetchWantedResponse {
  status: number;
  headers: Record<string, string>;
  body: WantedResponsePayload;
}

const CACHE_TTL_MS = 120_000;
const WANTED_TIMEOUT_MS = 3_500;
const PRESET_SET = new Set<string>(PRESET_HANDLES.map((h) => h.toLowerCase()));

const EVENT_PRIORITY: Record<string, { score: number; verb: string }> = {
  DeleteEvent: { score: 5, verb: 'Deleted ref on' },
  PushEvent: { score: 4, verb: 'Pushed directly to' },
  ForcePushEvent: { score: 5, verb: 'Force-pushed to' },
  CreateEvent: { score: 3, verb: 'Created branch/tag in' },
  ReleaseEvent: { score: 3, verb: 'Shipped release in' },
  PullRequestEvent: { score: 2, verb: 'Opened PR in' },
  IssuesEvent: { score: 1, verb: 'Filed issue in' },
};

let wantedCache: {
  expiresAt: number;
  payload: WantedResponsePayload;
} | null = null;

export function clearWantedCache(): void {
  wantedCache = null;
}

interface RawPublicEvent {
  type?: unknown;
  created_at?: unknown;
  actor?: {
    login?: unknown;
    avatar_url?: unknown;
  } | null;
  repo?: {
    name?: unknown;
  } | null;
}

function formatEventHint(type: string, repoName: string): string {
  const meta = EVENT_PRIORITY[type];
  const shortRepo = repoName.includes('/')
    ? repoName.split('/').slice(0, 2).join('/')
    : repoName;
  if (meta && shortRepo) return `${meta.verb} ${shortRepo}`;
  if (shortRepo) return `Spotted in ${shortRepo}`;
  return 'Live public activity';
}

export async function fetchWantedSuspects(
  options: FetchWantedOptions = {},
): Promise<FetchWantedResponse> {
  const now = options.now ?? new Date();
  const canUseCache =
    !options.bypassCache &&
    options.fetchImpl === undefined &&
    options.now === undefined &&
    options.token === undefined;

  if (canUseCache && wantedCache && Date.now() < wantedCache.expiresAt) {
    return {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, s-maxage=120, stale-while-revalidate=300',
      },
      body: wantedCache.payload,
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const token = resolveGitHubToken(options.token);
  const headers = buildGitHubHeaders(token);
  const timeoutMs = options.upstreamTimeoutMs ?? WANTED_TIMEOUT_MS;

  const eventsRes = await safeFetchGitHub<RawPublicEvent[]>(
    `${GITHUB_API_BASE}/events?per_page=60`,
    headers,
    fetchImpl,
    timeoutMs,
  );

  const wireByHandle = new Map<string, { score: number; suspect: WantedSuspect }>();

  if (eventsRes.ok && Array.isArray(eventsRes.data)) {
    for (const ev of eventsRes.data) {
      const login = typeof ev.actor?.login === 'string' ? ev.actor.login.trim() : '';
      if (!login || !isValidGitHubHandle(login)) continue;
      const key = login.toLowerCase();
      // Skip automated bots and already-bundled presets so the live wire surfaces real new handles
      if (key.endsWith('[bot]') || PRESET_SET.has(key) || isOptedOut(login)) {
        continue;
      }

      const eventType = typeof ev.type === 'string' ? ev.type : 'PublicEvent';
      const repoName = typeof ev.repo?.name === 'string' ? ev.repo.name : '';
      const rawAvatar =
        typeof ev.actor?.avatar_url === 'string' ? ev.actor.avatar_url : null;
      const avatarUrl =
        rawAvatar && rawAvatar.startsWith('https://')
          ? `${rawAvatar}${rawAvatar.includes('?') ? '&' : '?'}s=120`
          : null;
      const priority = EVENT_PRIORITY[eventType]?.score ?? 0;
      const existing = wireByHandle.get(key);
      if (existing && existing.score >= priority) continue;

      wireByHandle.set(key, {
        score: priority,
        suspect: {
          handle: login,
          avatarUrl,
          source: 'wire',
          hint: formatEventHint(eventType, repoName),
          eventType,
          repo: repoName || undefined,
          seenAt:
            typeof ev.created_at === 'string' ? ev.created_at : now.toISOString(),
        },
      });
    }
  }

  const wireSuspects = [...wireByHandle.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map((entry) => entry.suspect);

  const excludeSet = new Set<string>(PRESET_SET);
  for (const s of wireSuspects) {
    excludeSet.add(s.handle.toLowerCase());
  }
  const curated = getCuratedSuspects(excludeSet);

  const payload: WantedResponsePayload = {
    fetchedAt: now.toISOString(),
    liveCount: wireSuspects.length,
    suspects: [...wireSuspects, ...curated],
  };

  if (canUseCache && wireSuspects.length > 0) {
    wantedCache = {
      expiresAt: Date.now() + CACHE_TTL_MS,
      payload,
    };
  }

  return {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control':
        wireSuspects.length > 0
          ? 'public, s-maxage=120, stale-while-revalidate=300'
          : 'public, s-maxage=30',
    },
    body: payload,
  };
}

export async function handleWantedRequest(
  request: Request,
  options: FetchWantedOptions = {},
): Promise<Response> {
  const url = new URL(request.url);
  const bypassCache = url.searchParams.get('refresh') === '1';
  const result = await fetchWantedSuspects({ ...options, bypassCache });
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: result.headers,
  });
}

type NodeRequest = IncomingMessage & {
  query?: Record<string, string | string[] | undefined>;
};

type NodeResponse = ServerResponse & {
  status?: (code: number) => NodeResponse;
  json?: (payload: unknown) => void;
};

export default async function handler(
  req: NodeRequest | Request,
  res?: NodeResponse,
): Promise<Response | void> {
  if (typeof Request !== 'undefined' && req instanceof Request) {
    return handleWantedRequest(req);
  }

  const nodeReq = req as NodeRequest;
  const host = nodeReq.headers.host ?? 'localhost';
  const rawUrl = nodeReq.url ?? '/api/wanted';
  const fullUrl = new URL(rawUrl, `https://${host}`);
  if (!fullUrl.searchParams.has('refresh') && nodeReq.query?.refresh) {
    const qVal = Array.isArray(nodeReq.query.refresh)
      ? nodeReq.query.refresh[0]
      : nodeReq.query.refresh;
    if (qVal) fullUrl.searchParams.set('refresh', qVal);
  }

  const webResp = await handleWantedRequest(new Request(fullUrl.toString()));
  if (!res) return webResp;

  res.statusCode = webResp.status;
  webResp.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  res.end(await webResp.text());
}
