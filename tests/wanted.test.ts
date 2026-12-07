import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearWantedCache,
  fetchWantedSuspects,
  handleWantedRequest,
} from '../api/wanted';
import { PRESETS } from '../api/presets';
import type { FetchLike } from '../api/gh';
import { evaluateCharges } from '../src/engine/charges';
import { getCuratedSuspects } from '../src/engine/wanted';
import {
  PINBOARD_STORAGE_KEY,
  buildInitialPresetPins,
  computeYarnConnections,
  createPinFromVerdict,
  loadSessionPins,
  saveSessionPins,
} from '../src/ui/offenders';
import { makeSealedBundle } from '../src/optout';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

beforeEach(() => {
  clearWantedCache();
});

describe('api/wanted live wire and curated pool', () => {
  it('extracts human actors from GitHub /events, prioritizes Delete/Push, filters bots/presets/opt-out, and appends curated pool', async () => {
    const mockFetch: FetchLike = async () =>
      jsonResponse([
        {
          type: 'PushEvent',
          created_at: '2026-12-07T10:00:00Z',
          actor: {
            login: 'dependabot[bot]',
            avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4',
          },
          repo: { name: 'org/repo' },
        },
        {
          type: 'PushEvent',
          created_at: '2026-12-07T10:01:00Z',
          actor: {
            login: 'torvalds',
            avatar_url: 'https://avatars.githubusercontent.com/u/1024025?v=4',
          },
          repo: { name: 'torvalds/linux' },
        },
        {
          type: 'DeleteEvent',
          created_at: '2026-12-07T10:02:00Z',
          actor: {
            login: 'Sealed-Suspect',
            avatar_url: 'https://avatars.githubusercontent.com/u/2?v=4',
          },
          repo: { name: 'org/secret' },
        },
        {
          type: 'IssuesEvent',
          created_at: '2026-12-07T10:03:00Z',
          actor: {
            login: 'alice-dev',
            avatar_url: 'https://avatars.githubusercontent.com/u/42?v=4',
          },
          repo: { name: 'alice-dev/cli' },
        },
        {
          type: 'DeleteEvent',
          created_at: '2026-12-07T10:04:00Z',
          actor: {
            login: 'bob-ops',
            avatar_url: 'https://avatars.githubusercontent.com/u/43?v=4',
          },
          repo: { name: 'bob-ops/prod' },
        },
      ]);

    const res = await fetchWantedSuspects({ fetchImpl: mockFetch });
    expect(res.status).toBe(200);
    expect(res.body.liveCount).toBe(2);

    const wireHandles = res.body.suspects
      .filter((s) => s.source === 'wire')
      .map((s) => s.handle.toLowerCase());
    expect(wireHandles).not.toContain('dependabot[bot]');
    expect(wireHandles).not.toContain('torvalds');
    expect(wireHandles).not.toContain('sealed-suspect');

    const allHandles = res.body.suspects.map((s) => s.handle.toLowerCase());
    expect(allHandles).not.toContain('torvalds');
    expect(allHandles).not.toContain('sealed-suspect');

    // DeleteEvent suspect ranks ahead of IssuesEvent suspect
    expect(res.body.suspects[0]?.handle).toBe('bob-ops');
    expect(res.body.suspects[0]?.source).toBe('wire');
    expect(res.body.suspects[0]?.hint).toContain('Deleted ref on bob-ops/prod');
    expect(res.body.suspects[1]?.handle).toBe('alice-dev');
    // Curated pool follows live wire suspects
    expect(res.body.suspects.some((s) => s.source === 'curated')).toBe(true);
  });

  it('falls back cleanly to curated suspects on upstream 403 or network error', async () => {
    const rateLimitedFetch: FetchLike = async () =>
      jsonResponse({ message: 'rate limit' }, 403);

    const res = await handleWantedRequest(
      new Request('https://subpoena.test/api/wanted?refresh=1'),
      { fetchImpl: rateLimitedFetch },
    );
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      liveCount: number;
      suspects: Array<{ handle: string; source: string }>;
    };
    expect(payload.liveCount).toBe(0);
    expect(payload.suspects.length).toBeGreaterThan(10);
    expect(payload.suspects.every((s) => s.source === 'curated')).toBe(true);

    const throwingFetch: FetchLike = async () => {
      throw new Error('network down');
    };
    const res2 = await fetchWantedSuspects({ fetchImpl: throwingFetch });
    expect(res2.status).toBe(200);
    expect(res2.body.liveCount).toBe(0);
    expect(res2.body.suspects.length).toBeGreaterThan(10);
  });

  it('filters excluded and opted-out handles in getCuratedSuspects', () => {
    const list = getCuratedSuspects(new Set(['antfu', 'mrdoob']));
    const keys = list.map((s) => s.handle.toLowerCase());
    expect(keys).not.toContain('antfu');
    expect(keys).not.toContain('mrdoob');
    expect(keys).not.toContain('sealed-suspect');
    expect(keys).toContain('yyx990803');
  });
});

describe('offenders pinboard helpers', () => {
  it('builds initial preset pins synchronously with verdicts and avatars', () => {
    const pins = buildInitialPresetPins(new Date('2026-11-16T12:00:00Z'));
    expect(pins).toHaveLength(4);
    expect(pins[0]?.handle).toBe('torvalds');
    expect(pins[0]?.booked).toBe(true);
    expect(pins[0]?.verdict).toBe('GUILTY');
    expect(pins[0]?.caseNumber).toMatch(/^GH-/);
    expect(pins[0]?.avatarUrl).toMatch(/^https:\/\//);
  });

  it('persists session pins safely and strips presets, opted-out, and unsafe URLs', () => {
    const storage = makeMemoryStorage();
    const torvaldsVerdict = evaluateCharges(PRESETS.torvalds);
    const torvaldsPin = createPinFromVerdict(torvaldsVerdict, PRESETS.torvalds);

    const customBundle = {
      ...PRESETS.torvalds,
      handle: 'antfu',
      preset: false,
      user: { ...PRESETS.torvalds.user!, login: 'antfu' },
    };
    const antfuVerdict = evaluateCharges(customBundle);
    const antfuPin = createPinFromVerdict(antfuVerdict, customBundle, 'session');

    saveSessionPins([torvaldsPin, antfuPin], storage);
    const rawSaved = JSON.parse(storage.getItem(PINBOARD_STORAGE_KEY) ?? '[]') as unknown[];
    expect(rawSaved).toHaveLength(1);

    // Inject unsafe avatar URL and opted-out entry directly into storage
    storage.setItem(
      PINBOARD_STORAGE_KEY,
      JSON.stringify([
        {
          handle: 'antfu',
          avatarUrl: 'javascript:alert(1)',
          verdict: 'GUILTY',
          caseNumber: 'GH-26-1111',
          bail: '$42,000',
          hint: 'Pushed directly to main',
          pinnedAt: 1000,
        },
        {
          handle: 'sealed-suspect',
          avatarUrl: 'https://avatars.githubusercontent.com/u/99',
          verdict: 'GUILTY',
          pinnedAt: 1001,
        },
      ]),
    );

    const loaded = loadSessionPins(storage);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.handle).toBe('antfu');
    expect(loaded[0]?.avatarUrl).toBeNull();
  });

  it('redacts avatar on sealed records and computes red yarn connections', () => {
    const sealedBundle = makeSealedBundle('sealed-suspect');
    const sealedVerdict = evaluateCharges(sealedBundle);
    const sealedPin = createPinFromVerdict(sealedVerdict, sealedBundle, 'session');
    expect(sealedPin.verdict).toBe('RECORD SEALED');
    expect(sealedPin.avatarUrl).toBeNull();

    const pins = buildInitialPresetPins(new Date('2026-11-16T12:00:00Z'));
    const edges = computeYarnConnections(pins);
    expect(edges.length).toBeGreaterThan(0);
    for (const edge of edges) {
      expect(edge.fromKey).not.toBe(edge.toKey);
    }
  });
});
