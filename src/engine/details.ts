/**
 * src/engine/details.ts
 *
 * Pure, deterministic builders for the "Exhibits" detail view.
 * No network, no env, no DOM. Feed it the data you already fetch.
 *
 * Design rules:
 *  - Evidence, not verdicts. Nothing here ranks or scores a person.
 *  - Every exhibit carries its sample size so the UI can print it.
 *  - Radar axes are raw SHARES (0..1) of the statutes, not skill scores.
 *
 * The input interfaces are minimal structural types. Your own GitHubBundle
 * types should be assignable to them; adjust field names if they differ.
 */

import { isOptedOut } from '../optout.js';
import { isVagueCommitMessage, parseAuthorLocalTime } from './charges.js';

const DAY_MS = 86_400_000;
const MIN_RELIABLE = 5;

// ---------- input shapes ----------

export interface DetailUser {
  login: string;
  type: string; // 'User' | 'Organization' | 'Bot'
  created_at: string;
  followers: number;
  public_repos: number;
}

export interface DetailRepo {
  name: string;
  fork: boolean;
  archived?: boolean; // optional: proxy may not return it yet
  stargazers_count: number;
  language?: string | null; // optional: proxy may not return it yet
  license: unknown | null;
  created_at: string;
  pushed_at: string | null;
}

export interface DetailCommit {
  commit: { message: string; author: { date: string } | null };
}

export interface DetailEvent {
  type: string;
  created_at: string;
}

/** One day from the GraphQL contributionCalendar (fetched in api/detail.ts). */
export interface CalendarDay {
  date: string; // YYYY-MM-DD
  count: number;
}

export interface GraphQLRepoNode {
  name: string;
  nameWithOwner?: string;
  fork?: boolean;
  isArchived?: boolean;
  stargazerCount: number;
  forkCount?: number;
  diskUsage?: number;
  createdAt?: string;
  pushedAt?: string | null;
  licenseInfo?: { spdxId?: string | null; name?: string | null } | null;
  primaryLanguage?: { name: string } | null;
  languages?: {
    totalSize?: number;
    edges?: Array<{
      size: number;
      node?: { name?: string | null; color?: string | null } | null;
    }>;
  } | null;
}

export interface GraphQLCommitRepoSlice {
  repository: {
    name: string;
    nameWithOwner?: string;
    isPrivate?: boolean;
    stargazerCount?: number;
    primaryLanguage?: { name: string } | null;
  };
  contributions: { totalCount: number };
}

export interface GraphQLWorkMix {
  commits: number;
  prs: number;
  reviews: number;
  issues: number;
  reposCreated: number;
  restrictedPrivate: number;
}

export interface GraphQLRateLimit {
  limit: number;
  remaining: number;
  cost: number;
  resetAt: string;
}

export interface GraphQLExtras {
  nodeId?: string;
  name?: string | null;
  bio?: string | null;
  company?: string | null;
  location?: string | null;
  websiteUrl?: string | null;
  twitterUsername?: string | null;
  status?: {
    emoji?: string | null;
    message?: string | null;
    indicatesLimitedAvailability?: boolean;
  } | null;
  followersCount?: number;
  followingCount?: number;
  starredCount?: number;
  gistsCount?: number;
  sponsorsCount?: number;
  sponsoringCount?: number;
  socialAccounts?: Array<{ provider: string; url: string }>;
  organizations?: {
    totalCount: number;
    nodes: Array<{ login: string; name?: string | null }>;
  };
  pinnedItems?: Array<{
    name: string;
    nameWithOwner?: string;
    stargazerCount: number;
    primaryLanguage?: string | null;
  }>;
  contributedTo?: {
    totalCount: number;
    nodes: Array<{
      nameWithOwner: string;
      stargazerCount: number;
      primaryLanguage?: string | null;
    }>;
  };
  pullRequests?: {
    totalCount: number;
    mergedCount: number;
    openCount: number;
    closedCount: number;
    recentAdditions: number;
    recentDeletions: number;
    recentCount: number;
  };
  issues?: {
    totalCount: number;
    openCount: number;
    closedCount: number;
  };
  workMix?: GraphQLWorkMix;
  rateLimit?: GraphQLRateLimit | null;
}

export interface AuthoredChurnReport {
  additions: number;
  deletions: number;
  netLines: number;
  commitsSampled: number;
  reposSampled: number;
  truncated: boolean;
  timedOut?: boolean;
  skippedQuota?: boolean;
}

export interface DetailInput {
  user: DetailUser;
  repos: DetailRepo[];
  commits: DetailCommit[] | null;
  events: DetailEvent[] | null;
  searchIncomplete?: boolean;
  calendarDays?: CalendarDay[] | null;
  multiYearDays?: CalendarDay[] | null;
  graphqlRepos?: GraphQLRepoNode[] | null;
  graphqlTotalPublicOwnedRepos?: number | null;
  commitRepos?: GraphQLCommitRepoSlice[] | null;
  extras?: GraphQLExtras | null;
  authoredChurn?: AuthoredChurnReport | null;
  now?: Date | undefined; // inject for tests
}

export interface DetailOptions {
  /** Reuse the engine's own rule so charges and exhibits never disagree. */
  isVague: (message: string) => boolean;
  isAbandonedFork?: (repo: DetailRepo) => boolean;
}

// ---------- output shapes ----------

export interface CalendarCell {
  date: string;
  count: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface CalendarExhibit {
  weeks: (CalendarCell | null)[][]; // columns of 7, Sunday first
  total: number;
  activeDays: number;
  longestStreak: number;
  longestGap: number;
  busiest: { date: string; count: number } | null;
}

export interface PunchCardExhibit {
  grid: number[][]; // [weekday 0=Sun][hour 0..23]
  sample: number;
  peakHour: number | null;
  nightShare: number; // 01:00-04:59
  weekendShare: number;
  fridayEveningShare: number; // Friday >= 16:00
  timeBasis: 'local' | 'mixed' | 'utc';
}

export interface LanguageSlice {
  language: string;
  repos: number;
  share: number;
}

export interface LanguageMetricSlice {
  language: string;
  repos: number;
  repoShare: number;
  stars: number;
  starShare: number;
  commits: number;
  commitShare: number;
  bytes: number;
  estimatedLoc: number;
  byteShare: number;
}

export interface QuarterlyPoint {
  quarter: string; // YYYY-Q1..Q4
  count: number;
}

export interface TopCommittedRepo {
  name: string;
  commits: number;
  language: string | null;
  stars: number;
}

export interface CodeVolumeLanguageSlice {
  language: string;
  bytes: number;
  estimatedLoc: number;
  share: number;
}

export interface CodeVolumeRepoSlice {
  name: string;
  bytes: number;
  estimatedLoc: number;
  primaryLanguage: string | null;
}

export interface CodeVolumeExhibit {
  estimatedTotalLoc: number;
  totalBytes: number;
  totalDiskKb: number;
  inspectedRepos: number;
  totalPublicOwnedRepos: number;
  truncated: boolean;
  byLanguage: CodeVolumeLanguageSlice[];
  largestRepos: CodeVolumeRepoSlice[];
  authoredChurn: AuthoredChurnReport | null;
}

export interface RepoShapeExhibit {
  inspected: number;
  truncated: boolean;
  ownedOriginal: number;
  forks: number;
  archived: number | null; // null when the data source lacks the field
  zeroStar: number;
  noLicense: number;
  totalStars: number;
  followers: number;
  topStarred: { name: string; stars: number }[];
}

export interface YearsExhibit {
  accountAgeYears: number;
  reposCreatedByYear: Record<string, number>;
  dormantRepos: number; // owned, not pushed for 2+ years
  daysSinceLastPush: number | null;
}

export interface RadarAxis {
  id: string;
  label: string;
  value: number; // share 0..1
  numerator: number;
  denominator: number;
  reliable: boolean; // denominator >= MIN_RELIABLE
  basis: string; // e.g. "recent public commits found"
}

export interface DetailReport {
  handle: string;
  sample: {
    commits: number;
    events: number;
    repos: number;
    searchIncomplete: boolean;
    notes: string[];
  };
  calendar: CalendarExhibit | null;
  punchCard: PunchCardExhibit | null;
  years: YearsExhibit;
  languages: LanguageSlice[];
  languageMetrics?: LanguageMetricSlice[];
  quarterlyActivity?: QuarterlyPoint[];
  topStarredExtended?: { name: string; stars: number; language: string | null }[];
  topCommittedRepos?: TopCommittedRepo[];
  codeVolume?: CodeVolumeExhibit | null;
  extras?: GraphQLExtras | null;
  repoShape: RepoShapeExhibit;
  radar: RadarAxis[];
}

// ---------- helpers ----------

interface ParsedCommit {
  weekday: number;
  hour: number;
  hasOffset: boolean;
  message: string;
}

function parseCommits(commits: DetailCommit[] | null, now: Date): ParsedCommit[] {
  if (!commits) return [];
  const out: ParsedCommit[] = [];
  for (const c of commits) {
    const iso = c.commit.author?.date;
    if (!iso) continue;
    const p = parseAuthorLocalTime(iso);
    if (!p) continue;
    if (p.epochMs > now.getTime() + DAY_MS) continue; // spoofed future dates
    out.push({
      weekday: p.dayOfWeek,
      hour: p.hour,
      hasOffset: p.hasExplicitOffset,
      message: (c.commit.message ?? '').split('\n')[0] ?? '',
    });
  }
  return out;
}

function ratio(num: number, den: number) {
  return den > 0 ? num / den : 0;
}

function dow(date: string) {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

const BYTES_PER_LINE_BY_LANG: Record<string, number> = {
  python: 32,
  ruby: 32,
  lua: 32,
  shell: 32,
  bash: 32,
  sh: 32,
  c: 36,
  'c++': 36,
  cpp: 36,
  rust: 38,
  go: 38,
  javascript: 38,
  typescript: 38,
  tsx: 38,
  jsx: 38,
  zig: 38,
  swift: 38,
  kotlin: 38,
  dart: 38,
  java: 42,
  'c#': 42,
  csharp: 42,
  scala: 42,
  php: 42,
  html: 46,
  css: 46,
  scss: 46,
  vue: 46,
  svelte: 46,
  json: 46,
  yaml: 46,
  toml: 46,
  markdown: 48,
};

export function estimateLocFromBytes(bytes: number, language?: string | null): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const key = (language ?? '').trim().toLowerCase();
  const divisor = BYTES_PER_LINE_BY_LANG[key] ?? 40;
  return Math.max(1, Math.round(bytes / divisor));
}

export function buildQuarterlyActivity(
  days: CalendarDay[] | null | undefined,
  maxQuarters = 24,
): QuarterlyPoint[] {
  if (!days || days.length === 0) return [];
  const byQuarter = new Map<string, number>();
  for (const d of days) {
    if (!d.date || d.date.length < 7) continue;
    const yr = Number.parseInt(d.date.slice(0, 4), 10);
    const mo = Number.parseInt(d.date.slice(5, 7), 10);
    if (!Number.isFinite(yr) || !Number.isFinite(mo) || mo < 1 || mo > 12) continue;
    const q = Math.ceil(mo / 3);
    const key = `${yr}-Q${q}`;
    byQuarter.set(key, (byQuarter.get(key) ?? 0) + Math.max(0, d.count));
  }
  if (byQuarter.size === 0) return [];

  const keys = [...byQuarter.keys()].sort();
  const parseIdx = (k: string): number => {
    const yr = Number.parseInt(k.slice(0, 4), 10);
    const q = Number.parseInt(k.slice(6, 7), 10);
    return yr * 4 + (q - 1);
  };
  const formatIdx = (idx: number): string => {
    const yr = Math.floor(idx / 4);
    const q = (idx % 4) + 1;
    return `${yr}-Q${q}`;
  };

  const firstIdx = parseIdx(keys[0]!);
  const lastIdx = parseIdx(keys[keys.length - 1]!);
  const startIdx = Math.max(firstIdx, lastIdx - Math.max(1, maxQuarters) + 1);
  const out: QuarterlyPoint[] = [];
  for (let idx = startIdx; idx <= lastIdx; idx++) {
    const qKey = formatIdx(idx);
    out.push({ quarter: qKey, count: byQuarter.get(qKey) ?? 0 });
  }
  return out;
}

export function buildLanguageMetrics(
  graphqlRepos: GraphQLRepoNode[] | null | undefined,
  commitRepos: GraphQLCommitRepoSlice[] | null | undefined,
): LanguageMetricSlice[] {
  const hasRepos = Array.isArray(graphqlRepos) && graphqlRepos.length > 0;
  const hasCommits = Array.isArray(commitRepos) && commitRepos.length > 0;
  if (!hasRepos && !hasCommits) return [];

  const acc = new Map<
    string,
    { repos: number; stars: number; commits: number; bytes: number; estimatedLoc: number }
  >();
  const ensure = (lang: string) => {
    let cur = acc.get(lang);
    if (!cur) {
      cur = { repos: 0, stars: 0, commits: 0, bytes: 0, estimatedLoc: 0 };
      acc.set(lang, cur);
    }
    return cur;
  };

  if (hasRepos) {
    for (const r of graphqlRepos) {
      if (r.fork) continue;
      const primary = r.primaryLanguage?.name ?? 'Unlabelled';
      const pBucket = ensure(primary);
      pBucket.repos += 1;
      pBucket.stars += Math.max(0, r.stargazerCount ?? 0);

      const edges = r.languages?.edges ?? [];
      let edgeSum = 0;
      for (const edge of edges) {
        const name = edge.node?.name?.trim() || primary;
        const size = Math.max(0, edge.size ?? 0);
        if (size <= 0) continue;
        edgeSum += size;
        const lBucket = ensure(name);
        lBucket.bytes += size;
        lBucket.estimatedLoc += estimateLocFromBytes(size, name);
      }
      const totalSize = Math.max(0, r.languages?.totalSize ?? 0);
      if (totalSize > edgeSum) {
        const rem = totalSize - edgeSum;
        const oBucket = ensure('Other');
        oBucket.bytes += rem;
        oBucket.estimatedLoc += estimateLocFromBytes(rem, 'Other');
      }
    }
  }

  if (hasCommits) {
    for (const c of commitRepos) {
      const count = Math.max(0, c.contributions?.totalCount ?? 0);
      if (count <= 0) continue;
      const lang = c.repository?.primaryLanguage?.name ?? 'Unlabelled';
      ensure(lang).commits += count;
    }
  }

  let totalRepos = 0;
  let totalStars = 0;
  let totalCommits = 0;
  let totalBytes = 0;
  for (const v of acc.values()) {
    totalRepos += v.repos;
    totalStars += v.stars;
    totalCommits += v.commits;
    totalBytes += v.bytes;
  }

  const sorted = [...acc.entries()].sort((a, b) => {
    const scoreA = a[1].bytes > 0 ? a[1].bytes : a[1].commits * 1000 + a[1].repos * 100;
    const scoreB = b[1].bytes > 0 ? b[1].bytes : b[1].commits * 1000 + b[1].repos * 100;
    return (
      b[1].bytes - a[1].bytes ||
      b[1].commits - a[1].commits ||
      b[1].repos - a[1].repos ||
      scoreB - scoreA ||
      (a[0] < b[0] ? -1 : 1)
    );
  });

  const primary = sorted.slice(0, 6);
  const rest = sorted.slice(6);
  const slices: LanguageMetricSlice[] = primary.map(([language, v]) => ({
    language,
    repos: v.repos,
    repoShare: ratio(v.repos, totalRepos),
    stars: v.stars,
    starShare: ratio(v.stars, totalStars),
    commits: v.commits,
    commitShare: ratio(v.commits, totalCommits),
    bytes: v.bytes,
    estimatedLoc: v.estimatedLoc,
    byteShare: ratio(v.bytes, totalBytes),
  }));

  if (rest.length > 0) {
    const tail = rest.reduce(
      (s, [, v]) => ({
        repos: s.repos + v.repos,
        stars: s.stars + v.stars,
        commits: s.commits + v.commits,
        bytes: s.bytes + v.bytes,
        estimatedLoc: s.estimatedLoc + v.estimatedLoc,
      }),
      { repos: 0, stars: 0, commits: 0, bytes: 0, estimatedLoc: 0 },
    );
    slices.push({
      language: 'Other',
      repos: tail.repos,
      repoShare: ratio(tail.repos, totalRepos),
      stars: tail.stars,
      starShare: ratio(tail.stars, totalStars),
      commits: tail.commits,
      commitShare: ratio(tail.commits, totalCommits),
      bytes: tail.bytes,
      estimatedLoc: tail.estimatedLoc,
      byteShare: ratio(tail.bytes, totalBytes),
    });
  }

  return slices;
}

/** Merges Stage 2 commit-by-repo counts into Stage 1 language metrics without refetching repos. */
export function mergeCommitCountsIntoLanguageMetrics(
  existing: LanguageMetricSlice[],
  commitRepos: GraphQLCommitRepoSlice[] | null | undefined,
): LanguageMetricSlice[] {
  if (!commitRepos || commitRepos.length === 0) return existing;
  const byLang = new Map<string, number>();
  let totalCommits = 0;
  for (const c of commitRepos) {
    const count = Math.max(0, c.contributions?.totalCount ?? 0);
    if (count <= 0) continue;
    const lang = c.repository?.primaryLanguage?.name ?? 'Unlabelled';
    byLang.set(lang, (byLang.get(lang) ?? 0) + count);
    totalCommits += count;
  }
  if (totalCommits === 0) return existing;

  if (existing.length === 0) {
    return buildLanguageMetrics([], commitRepos);
  }

  let matchedSum = 0;
  const updated = existing.map((slice) => {
    if (slice.language === 'Other') return slice;
    const commits = byLang.get(slice.language) ?? 0;
    matchedSum += commits;
    return {
      ...slice,
      commits,
      commitShare: ratio(commits, totalCommits),
    };
  });

  const otherIdx = updated.findIndex((s) => s.language === 'Other');
  if (otherIdx >= 0 && totalCommits > matchedSum) {
    const otherCommits = totalCommits - matchedSum;
    const prev = updated[otherIdx]!;
    updated[otherIdx] = {
      ...prev,
      commits: otherCommits,
      commitShare: ratio(otherCommits, totalCommits),
    };
  }
  return updated;
}

export function buildTopCommittedRepos(
  commitRepos: GraphQLCommitRepoSlice[] | null | undefined,
  maxItems = 5,
): TopCommittedRepo[] {
  if (!commitRepos || commitRepos.length === 0) return [];
  const merged = new Map<string, TopCommittedRepo>();
  for (const item of commitRepos) {
    const repoName = item.repository?.nameWithOwner || item.repository?.name;
    const commits = Math.max(0, item.contributions?.totalCount ?? 0);
    if (!repoName || commits <= 0) continue;
    const displayName = item.repository?.isPrivate ? 'private/repo' : repoName;
    const existing = merged.get(displayName);
    if (existing) {
      existing.commits += commits;
    } else {
      merged.set(displayName, {
        name: displayName,
        commits,
        language: item.repository?.primaryLanguage?.name ?? null,
        stars: Math.max(0, item.repository?.stargazerCount ?? 0),
      });
    }
  }
  return [...merged.values()]
    .sort((a, b) => b.commits - a.commits || (a.name < b.name ? -1 : 1))
    .slice(0, maxItems);
}

export function buildCodeVolume(
  graphqlRepos: GraphQLRepoNode[] | null | undefined,
  totalPublicOwnedRepos?: number | null,
  authoredChurn?: AuthoredChurnReport | null,
): CodeVolumeExhibit | null {
  const owned = (graphqlRepos ?? []).filter((r) => !r.fork);
  if (owned.length === 0 && !authoredChurn) return null;

  const langBytes = new Map<string, { bytes: number; loc: number }>();
  const repoSizes: CodeVolumeRepoSlice[] = [];
  let totalBytes = 0;
  let estimatedTotalLoc = 0;
  let totalDiskKb = 0;

  for (const r of owned) {
    totalDiskKb += Math.max(0, r.diskUsage ?? 0);
    const edges = r.languages?.edges ?? [];
    const totalRepoBytes = Math.max(
      0,
      r.languages?.totalSize ?? edges.reduce((s, e) => s + Math.max(0, e.size ?? 0), 0),
    );
    let repoLoc = 0;
    let edgeSum = 0;

    for (const edge of edges) {
      const sz = Math.max(0, edge.size ?? 0);
      if (sz <= 0) continue;
      edgeSum += sz;
      const lang = edge.node?.name?.trim() || r.primaryLanguage?.name || 'Unlabelled';
      const loc = estimateLocFromBytes(sz, lang);
      repoLoc += loc;
      const cur = langBytes.get(lang) ?? { bytes: 0, loc: 0 };
      cur.bytes += sz;
      cur.loc += loc;
      langBytes.set(lang, cur);
    }

    if (totalRepoBytes > edgeSum) {
      const rem = totalRepoBytes - edgeSum;
      const fallbackLang = r.primaryLanguage?.name ?? 'Other';
      const loc = estimateLocFromBytes(rem, fallbackLang);
      repoLoc += loc;
      const cur = langBytes.get(fallbackLang) ?? { bytes: 0, loc: 0 };
      cur.bytes += rem;
      cur.loc += loc;
      langBytes.set(fallbackLang, cur);
    }

    totalBytes += totalRepoBytes;
    estimatedTotalLoc += repoLoc;
    if (totalRepoBytes > 0) {
      repoSizes.push({
        name: r.name,
        bytes: totalRepoBytes,
        estimatedLoc: repoLoc,
        primaryLanguage: r.primaryLanguage?.name ?? null,
      });
    }
  }

  if (totalBytes === 0 && !authoredChurn) return null;

  const sortedLangs = [...langBytes.entries()].sort(
    (a, b) => b[1].bytes - a[1].bytes || (a[0] < b[0] ? -1 : 1),
  );
  const topLangs = sortedLangs.slice(0, 6);
  const restLangs = sortedLangs.slice(6);
  const byLanguage: CodeVolumeLanguageSlice[] = topLangs.map(([language, v]) => ({
    language,
    bytes: v.bytes,
    estimatedLoc: v.loc,
    share: ratio(v.bytes, totalBytes),
  }));
  if (restLangs.length > 0) {
    const restSum = restLangs.reduce(
      (s, [, v]) => ({ bytes: s.bytes + v.bytes, loc: s.loc + v.loc }),
      { bytes: 0, loc: 0 },
    );
    byLanguage.push({
      language: 'Other',
      bytes: restSum.bytes,
      estimatedLoc: restSum.loc,
      share: ratio(restSum.bytes, totalBytes),
    });
  }

  const largestRepos = repoSizes
    .sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1))
    .slice(0, 4);

  const expectedTotal = Math.max(owned.length, totalPublicOwnedRepos ?? owned.length);

  return {
    estimatedTotalLoc,
    totalBytes,
    totalDiskKb,
    inspectedRepos: owned.length,
    totalPublicOwnedRepos: expectedTotal,
    truncated: expectedTotal > owned.length,
    byLanguage,
    largestRepos,
    authoredChurn: authoredChurn ?? null,
  };
}

// ---------- exhibits ----------

export function buildCalendar(days: CalendarDay[] | null | undefined): CalendarExhibit | null {
  if (!days || days.length === 0) return null;
  const sorted = [...days].sort((a, b) => (a.date < b.date ? -1 : 1));

  const nonzero = sorted.map((d) => d.count).filter((n) => n > 0).sort((a, b) => a - b);
  const q = (p: number) => nonzero[Math.min(nonzero.length - 1, Math.floor(nonzero.length * p))] ?? 0;
  const t1 = q(0.25);
  const t2 = q(0.5);
  const t3 = q(0.75);
  const level = (n: number): 0 | 1 | 2 | 3 | 4 => (n <= 0 ? 0 : n <= t1 ? 1 : n <= t2 ? 2 : n <= t3 ? 3 : 4);

  const weeks: (CalendarCell | null)[][] = [];
  let col: (CalendarCell | null)[] = [];
  const first = sorted[0];
  if (!first) return null;
  for (let i = 0; i < dow(first.date); i++) col.push(null);

  let total = 0;
  let activeDays = 0;
  let streak = 0;
  let longestStreak = 0;
  let gap = 0;
  let longestGap = 0;
  let busiest: { date: string; count: number } | null = null;

  for (const d of sorted) {
    col.push({ date: d.date, count: d.count, level: level(d.count) });
    if (col.length === 7) {
      weeks.push(col);
      col = [];
    }
    total += d.count;
    if (d.count > 0) {
      activeDays++;
      streak++;
      gap = 0;
      longestStreak = Math.max(longestStreak, streak);
      if (!busiest || d.count > busiest.count) busiest = { date: d.date, count: d.count };
    } else {
      gap++;
      streak = 0;
      longestGap = Math.max(longestGap, gap);
    }
  }
  if (col.length > 0) weeks.push(col);

  return { weeks, total, activeDays, longestStreak, longestGap, busiest };
}

export function buildPunchCard(parsed: ParsedCommit[]): PunchCardExhibit | null {
  if (parsed.length === 0) return null;
  const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const byHour = new Array<number>(24).fill(0);
  let night = 0;
  let weekend = 0;
  let fridayEve = 0;
  let withOffset = 0;

  for (const c of parsed) {
    const row = grid[c.weekday];
    if (row) row[c.hour] = (row[c.hour] ?? 0) + 1;
    byHour[c.hour] = (byHour[c.hour] ?? 0) + 1;
    if (c.hour >= 1 && c.hour <= 4) night++;
    if (c.weekday === 0 || c.weekday === 6) weekend++;
    if (c.weekday === 5 && c.hour >= 16) fridayEve++;
    if (c.hasOffset) withOffset++;
  }
  const max = Math.max(...byHour);
  const n = parsed.length;
  return {
    grid,
    sample: n,
    peakHour: max > 0 ? byHour.indexOf(max) : null,
    nightShare: night / n,
    weekendShare: weekend / n,
    fridayEveningShare: fridayEve / n,
    timeBasis: withOffset === n ? 'local' : withOffset === 0 ? 'utc' : 'mixed',
  };
}

export function buildLanguages(repos: DetailRepo[]): LanguageSlice[] {
  if (!repos.some((r) => r.language !== undefined)) return []; // field not provided
  const owned = repos.filter((r) => !r.fork);
  const counts = new Map<string, number>();
  for (const r of owned) {
    const k = r.language ?? 'Unlabelled';
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const top = sorted.slice(0, 6);
  const rest = sorted.slice(6).reduce((s, [, n]) => s + n, 0);
  const total = owned.length;
  const out = top.map(([language, n]) => ({ language, repos: n, share: ratio(n, total) }));
  if (rest > 0) out.push({ language: 'Other', repos: rest, share: ratio(rest, total) });
  return out;
}

export function buildRepoShape(user: DetailUser, repos: DetailRepo[]): RepoShapeExhibit {
  const owned = repos.filter((r) => !r.fork);
  return {
    inspected: repos.length,
    truncated: user.public_repos > repos.length,
    ownedOriginal: owned.length,
    forks: repos.length - owned.length,
    archived: repos.some((r) => r.archived !== undefined)
      ? repos.filter((r) => r.archived === true).length
      : null,
    zeroStar: owned.filter((r) => r.stargazers_count === 0).length,
    noLicense: owned.filter((r) => !r.license).length,
    totalStars: owned.reduce((s, r) => s + r.stargazers_count, 0),
    followers: user.followers,
    topStarred: [...owned]
      .sort((a, b) => b.stargazers_count - a.stargazers_count || (a.name < b.name ? -1 : 1))
      .slice(0, 3)
      .map((r) => ({ name: r.name, stars: r.stargazers_count })),
  };
}

export function buildYears(user: DetailUser, repos: DetailRepo[], now: Date): YearsExhibit {
  const owned = repos.filter((r) => !r.fork);
  const byYear: Record<string, number> = {};
  for (const r of owned) {
    const y = r.created_at.slice(0, 4);
    byYear[y] = (byYear[y] ?? 0) + 1;
  }
  const pushes = repos
    .map((r) => (r.pushed_at ? Date.parse(r.pushed_at) : NaN))
    .filter((n) => Number.isFinite(n));
  const lastPush = pushes.length ? Math.max(...pushes) : null;
  const twoYearsAgo = now.getTime() - 2 * 365 * DAY_MS;
  return {
    accountAgeYears: Math.max(0, (now.getTime() - Date.parse(user.created_at)) / (365.25 * DAY_MS)),
    reposCreatedByYear: byYear,
    dormantRepos: owned.filter((r) => !r.pushed_at || Date.parse(r.pushed_at) < twoYearsAgo).length,
    daysSinceLastPush: lastPush === null ? null : Math.floor((now.getTime() - lastPush) / DAY_MS),
  };
}

export function buildRadar(
  input: DetailInput,
  parsed: ParsedCommit[],
  opts: DetailOptions,
): RadarAxis[] {
  const owned = input.repos.filter((r) => !r.fork);
  const forks = input.repos.filter((r) => r.fork);
  const abandoned =
    opts.isAbandonedFork ??
    ((r: DetailRepo) => !r.pushed_at || Date.parse(r.pushed_at) <= Date.parse(r.created_at) + DAY_MS);
  const events = input.events ?? [];

  const axis = (
    id: string,
    label: string,
    num: number,
    den: number,
    basis: string,
  ): RadarAxis => ({
    id,
    label,
    value: Math.min(1, ratio(num, den)),
    numerator: num,
    denominator: den,
    reliable: den >= MIN_RELIABLE,
    basis,
  });

  const commitBasis = input.searchIncomplete
    ? 'recent public commits found'
    : 'of the last public commits';

  return [
    axis('vague', 'Vague messages', parsed.filter((c) => opts.isVague(c.message)).length, parsed.length, commitBasis),
    axis('night', 'Odd hours (1-5 AM)', parsed.filter((c) => c.hour >= 1 && c.hour <= 4).length, parsed.length, commitBasis),
    axis('friday', 'Friday evenings', parsed.filter((c) => c.weekday === 5 && c.hour >= 16).length, parsed.length, commitBasis),
    axis('graveyard', 'Zero-star repos', owned.filter((r) => r.stargazers_count === 0).length, owned.length, 'inspected owned repos'),
    axis('licenseless', 'No license', owned.filter((r) => !r.license).length, owned.length, 'inspected owned repos'),
    axis('forks', 'Untouched forks', forks.filter(abandoned).length, forks.length, 'inspected forks'),
    axis('deletes', 'Branch deleter', events.filter((e) => e.type === 'DeleteEvent').length, events.length, 'recent public events'),
  ];
}

// ---------- entry point ----------

export function buildDetailReport(
  input: DetailInput,
  opts: DetailOptions = { isVague: isVagueCommitMessage },
): DetailReport {
  const now = input.now ?? new Date();
  const parsed = parseCommits(input.commits, now);
  const calendar = buildCalendar(input.calendarDays);
  const punchCard = buildPunchCard(parsed);
  const repoShape = buildRepoShape(input.user, input.repos);
  const languageMetrics = buildLanguageMetrics(input.graphqlRepos, input.commitRepos);
  const quarterlyActivity = buildQuarterlyActivity(
    input.multiYearDays && input.multiYearDays.length > 0
      ? input.multiYearDays
      : input.calendarDays,
  );
  const topCommittedRepos = buildTopCommittedRepos(input.commitRepos, 5);
  const codeVolume = buildCodeVolume(
    input.graphqlRepos,
    input.graphqlTotalPublicOwnedRepos,
    input.authoredChurn,
  );
  const topStarredExtended = (input.graphqlRepos ?? [])
    .filter((r) => !r.fork)
    .sort((a, b) => b.stargazerCount - a.stargazerCount || (a.name < b.name ? -1 : 1))
    .slice(0, 5)
    .map((r) => ({
      name: r.name,
      stars: r.stargazerCount,
      language: r.primaryLanguage?.name ?? null,
    }));

  const notes: string[] = [];
  if (input.commits === null) notes.push('No commit sample available; commit-based exhibits are omitted.');
  if (input.searchIncomplete) notes.push('GitHub search reported incomplete results; counts are of recent commits found.');
  if (repoShape.truncated) notes.push(`Only ${repoShape.inspected} of ${input.user.public_repos} public repos were inspected.`);
  if (punchCard && punchCard.timeBasis !== 'local') {
    notes.push(punchCard.timeBasis === 'utc' ? 'Commit times are UTC, not the author\'s local time.' : 'Some commit times are UTC, not local.');
  }
  if (parsed.length > 0 && parsed.length < 30) notes.push(`Small commit sample (${parsed.length}); treat shapes as rough.`);
  if (!calendar) notes.push('Contribution calendar unavailable.');
  if (!input.repos.some((r) => r.language !== undefined)) notes.push('Language data unavailable.');

  return {
    handle: input.user.login,
    sample: {
      commits: parsed.length,
      events: input.events?.length ?? 0,
      repos: input.repos.length,
      searchIncomplete: Boolean(input.searchIncomplete),
      notes,
    },
    calendar,
    punchCard,
    years: buildYears(input.user, input.repos, now),
    languages: buildLanguages(input.repos),
    ...(languageMetrics.length > 0 ? { languageMetrics } : {}),
    ...(quarterlyActivity.length > 0 ? { quarterlyActivity } : {}),
    ...(topStarredExtended.length > 0 ? { topStarredExtended } : {}),
    ...(topCommittedRepos.length > 0 ? { topCommittedRepos } : {}),
    ...(codeVolume !== undefined ? { codeVolume } : {}),
    ...(input.extras !== undefined ? { extras: input.extras } : {}),
    repoShape,
    radar: buildRadar(input, parsed, opts),
  };
}

// ---------- adapters for the real bundle shape ----------

/** Structural view of our GitHubBundle (api/presets.ts). */
export interface BundleLike {
  handle: string;
  sealed?: boolean;
  user: DetailUser | null;
  repos: DetailRepo[];
  events: DetailEvent[];
  commits: { items: DetailCommit[]; incomplete_results?: boolean } | null;
}

/** Returns null for sealed (opted-out) handles or when /users failed. */
export function detailInputFromBundle(
  b: BundleLike,
  calendarDays?: CalendarDay[] | null,
  now?: Date,
): DetailInput | null {
  if (b.sealed || isOptedOut(b.handle) || (b.user && isOptedOut(b.user.login)) || !b.user) {
    return null;
  }
  return {
    user: b.user,
    repos: b.repos,
    events: b.events,
    commits: b.commits ? b.commits.items : null,
    searchIncomplete: b.commits?.incomplete_results === true,
    calendarDays: calendarDays ?? null,
    now,
  };
}

/** GraphQL contributionCalendar.weeks -> flat days. */
export function flattenContributionWeeks(
  weeks: { contributionDays: { date: string; contributionCount: number }[] }[],
): CalendarDay[] {
  return weeks.flatMap((w) => w.contributionDays.map((d) => ({ date: d.date, count: d.contributionCount })));
}
