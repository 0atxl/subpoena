import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  evaluateCharges,
  isVagueCommitMessage,
  type VerdictReport,
} from '../src/engine/charges.js';
import {
  buildDetailReport,
  detailInputFromBundle,
  flattenContributionWeeks,
  type AuthoredChurnReport,
  type CalendarDay,
  type CodeVolumeExhibit,
  type DetailReport,
  type GraphQLCommitRepoSlice,
  type GraphQLExtras,
  type GraphQLRateLimit,
  type GraphQLRepoNode,
  type LanguageMetricSlice,
  type QuarterlyPoint,
  type TopCommittedRepo,
} from '../src/engine/details.js';
import { isOptedOut } from '../src/optout.js';
import {
  CACHE_CONTROL_COMPLETE,
  CACHE_CONTROL_PARTIAL,
  cleanGitHubHandle,
  fetchGitHubBundle,
  getCachedBundle,
  getPreset,
  isProductionMissingToken,
  isValidGitHubHandle,
  resolveGitHubToken,
  type FetchBundleOptions,
  type FetchLike,
} from './gh.js';
import type { GitHubBundle, MissingParts } from './presets.js';

const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql';
const GRAPHQL_TIMEOUT_MS = 4_500;
const CHURN_TIMEOUT_MS = 4_500;
const REPO_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NODE_ID_RE = /^[A-Za-z0-9_=+-]{4,120}$/;

const CONTRIBUTION_CALENDAR_QUERY = `
  query($login: String!) {
    user(login: $login) {
      contributionsCollection {
        contributionCalendar {
          weeks {
            contributionDays {
              date
              contributionCount
            }
          }
        }
      }
    }
  }
`;

const DETAIL_CORE_QUERY = `
  query($login: String!) {
    user(login: $login) {
      id
      login
      name
      bio
      company
      location
      websiteUrl
      twitterUsername
      status {
        emoji
        message
        indicatesLimitedAvailability
      }
      followers { totalCount }
      following { totalCount }
      starredRepositories { totalCount }
      gists { totalCount }
      sponsors { totalCount }
      sponsoring { totalCount }
      socialAccounts(first: 5) {
        nodes {
          provider
          url
        }
      }
      organizations(first: 10) {
        totalCount
        nodes {
          login
          name
        }
      }
      pinnedItems(first: 6, types: [REPOSITORY, GIST]) {
        nodes {
          ... on Repository {
            name
            nameWithOwner
            stargazerCount
            primaryLanguage { name }
          }
          ... on Gist {
            name
            stargazerCount
          }
        }
      }
      contributionYears
      contributionsCollection {
        totalCommitContributions
        totalIssueContributions
        totalPullRequestContributions
        totalPullRequestReviewContributions
        totalRepositoryContributions
        restrictedContributionsCount
        contributionCalendar {
          weeks {
            contributionDays {
              date
              contributionCount
            }
          }
        }
        commitContributionsByRepository(maxRepositories: 100) {
          repository {
            name
            nameWithOwner
            isPrivate
            stargazerCount
            primaryLanguage { name }
          }
          contributions { totalCount }
        }
      }
      repositories(
        first: 100
        ownerAffiliations: OWNER
        isFork: false
        privacy: PUBLIC
        orderBy: { field: STARGAZERS, direction: DESC }
      ) {
        totalCount
        nodes {
          name
          nameWithOwner
          isFork
          isArchived
          stargazerCount
          forkCount
          diskUsage
          createdAt
          pushedAt
          licenseInfo { spdxId name }
          primaryLanguage { name }
          languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
            totalSize
            edges {
              size
              node { name color }
            }
          }
        }
      }
      repositoriesContributedTo(
        first: 30
        privacy: PUBLIC
        includeUserRepositories: false
        contributionTypes: [COMMIT, PULL_REQUEST]
      ) {
        totalCount
        nodes {
          nameWithOwner
          stargazerCount
          primaryLanguage { name }
        }
      }
      pullRequests(first: 50, orderBy: { field: CREATED_AT, direction: DESC }) {
        totalCount
        nodes {
          state
          additions
          deletions
          mergedAt
        }
      }
      mergedPrs: pullRequests(states: [MERGED]) { totalCount }
      openPrs: pullRequests(states: [OPEN]) { totalCount }
      closedPrs: pullRequests(states: [CLOSED]) { totalCount }
      issues { totalCount }
      openIssues: issues(states: [OPEN]) { totalCount }
      closedIssues: issues(states: [CLOSED]) { totalCount }
    }
    rateLimit {
      limit
      remaining
      cost
      resetAt
    }
  }
`;

export interface DetailRequestOptions extends FetchBundleOptions {
  bundle?: GitHubBundle;
  calendarDays?: CalendarDay[] | null;
  fallback?: boolean;
  graphqlTimeoutMs?: number;
  churnTimeoutMs?: number;
}

export interface DetailCoreResponseBody {
  handle: string;
  orgOrUnavailable?: boolean;
  calendar: DetailReport['calendar'];
  calendarUnit: 'contributions';
  languageMetrics: LanguageMetricSlice[];
  quarterlyActivity: QuarterlyPoint[];
  topStarredExtended: { name: string; stars: number; language: string | null }[];
  topCommittedRepos: TopCommittedRepo[];
  codeVolume: CodeVolumeExhibit | null;
  extras: GraphQLExtras | null;
  repoCandidates: string[];
  nodeId: string | null;
  rateLimit: GraphQLRateLimit | null;
}

export interface DetailChurnResponseBody {
  handle: string;
  churn: AuthoredChurnReport | null;
  timedOut: boolean;
  skippedQuota: boolean;
}

export interface DetailResponseBody extends DetailReport {
  calendarUnit: 'contributions';
  verdict: VerdictReport;
  menaceScore: number;
  bail: string;
  bailAmount: number;
  missing: MissingParts;
}

export interface DetailErrorBody {
  error: string;
  verdict?: 'RECORD SEALED';
  sealed?: boolean;
  handle: string;
  missing?: MissingParts;
}

export interface FetchDetailResponse {
  status: number;
  headers: Record<string, string>;
  body: DetailResponseBody | DetailErrorBody;
}

interface GraphQLWeek {
  contributionDays: { date: string; contributionCount: number }[];
}

interface GraphQLRawUser {
  id?: string;
  login?: string;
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
  followers?: { totalCount?: number } | null;
  following?: { totalCount?: number } | null;
  starredRepositories?: { totalCount?: number } | null;
  gists?: { totalCount?: number } | null;
  sponsors?: { totalCount?: number } | null;
  sponsoring?: { totalCount?: number } | null;
  socialAccounts?: { nodes?: Array<{ provider?: string; url?: string } | null> } | null;
  organizations?: {
    totalCount?: number;
    nodes?: Array<{ login?: string; name?: string | null } | null>;
  } | null;
  pinnedItems?: {
    nodes?: Array<{
      name?: string;
      nameWithOwner?: string;
      stargazerCount?: number;
      primaryLanguage?: { name?: string } | null;
    } | null>;
  } | null;
  contributionYears?: number[];
  contributionsCollection?: {
    totalCommitContributions?: number;
    totalIssueContributions?: number;
    totalPullRequestContributions?: number;
    totalPullRequestReviewContributions?: number;
    totalRepositoryContributions?: number;
    restrictedContributionsCount?: number;
    contributionCalendar?: {
      weeks?: GraphQLWeek[];
    };
    commitContributionsByRepository?: GraphQLCommitRepoSlice[];
  } | null;
  repositories?: {
    totalCount?: number;
    nodes?: Array<GraphQLRepoNode & { isFork?: boolean }>;
  } | null;
  repositoriesContributedTo?: {
    totalCount?: number;
    nodes?: Array<{
      nameWithOwner?: string;
      stargazerCount?: number;
      primaryLanguage?: { name?: string } | null;
    } | null>;
  } | null;
  pullRequests?: {
    totalCount?: number;
    nodes?: Array<{
      state?: string;
      additions?: number;
      deletions?: number;
      mergedAt?: string | null;
    } | null>;
  } | null;
  mergedPrs?: { totalCount?: number } | null;
  openPrs?: { totalCount?: number } | null;
  closedPrs?: { totalCount?: number } | null;
  issues?: { totalCount?: number } | null;
  openIssues?: { totalCount?: number } | null;
  closedIssues?: { totalCount?: number } | null;
}

interface GraphQLResponseShape {
  data?: {
    user?: GraphQLRawUser | null;
    rateLimit?: GraphQLRateLimit | null;
  } & Record<string, unknown>;
  user?: GraphQLRawUser | null;
  errors?: unknown[];
}

interface DetailGraphQLResult {
  calendarDays: CalendarDay[] | null;
  multiYearDays: CalendarDay[] | null;
  graphqlRepos: GraphQLRepoNode[] | null;
  totalPublicOwnedRepos: number | null;
  commitRepos: GraphQLCommitRepoSlice[] | null;
  extras: GraphQLExtras | null;
  repoCandidates: string[];
}

function makeSealedResponse(handle: string): FetchDetailResponse {
  return {
    status: 404,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': CACHE_CONTROL_COMPLETE,
    },
    body: {
      error: 'RECORD SEALED',
      verdict: 'RECORD SEALED',
      sealed: true,
      handle,
    },
  };
}

function isTimeoutError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'TimeoutError') ||
    (err instanceof Error && err.name === 'TimeoutError')
  );
}

function buildGraphQLHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'subpoena-rap-sheet',
  };
  if (token && token.trim().length > 0) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

async function runGraphQLPost(
  query: string,
  variables: Record<string, unknown>,
  options: { token?: string; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<{ ok: boolean; timedOut: boolean; parsed: GraphQLResponseShape | null }> {
  const token = resolveGitHubToken(options.token);
  if (!token && !options.fetchImpl) {
    return { ok: false, timedOut: false, parsed: null };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = buildGraphQLHeaders(token);
  const timeoutMs = options.timeoutMs ?? GRAPHQL_TIMEOUT_MS;

  try {
    const signal =
      timeoutMs > 0 && typeof AbortSignal?.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
    const res = await fetchImpl(GITHUB_GRAPHQL_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      return { ok: false, timedOut: res.status === 504, parsed: null };
    }
    const parsed = (await res.json()) as GraphQLResponseShape;
    return { ok: true, timedOut: false, parsed };
  } catch (err) {
    return { ok: false, timedOut: isTimeoutError(err), parsed: null };
  }
}

function mergeCalendarDays(dayLists: CalendarDay[][]): CalendarDay[] {
  const byDate = new Map<string, number>();
  for (const list of dayLists) {
    for (const d of list) {
      if (!d.date) continue;
      const prev = byDate.get(d.date);
      if (prev === undefined || d.count > prev) {
        byDate.set(d.date, d.count);
      }
    }
  }
  return [...byDate.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, count]) => ({ date, count }));
}

async function fetchMultiYearCalendarDays(
  handle: string,
  years: number[],
  now: Date,
  options: { token?: string; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<CalendarDay[] | null> {
  const currentYear = now.getUTCFullYear();
  const targetYears = [...new Set(years)]
    .filter((y) => Number.isFinite(y) && y >= 2005 && y <= currentYear)
    .sort((a, b) => b - a)
    .slice(0, 8);
  if (targetYears.length === 0) return null;

  const aliases = targetYears
    .map((yr, idx) => {
      const from = `${yr}-01-01T00:00:00Z`;
      const to =
        yr === currentYear ? now.toISOString() : `${yr}-12-31T23:59:59Z`;
      return `y${idx}: contributionsCollection(from: "${from}", to: "${to}") {
        contributionCalendar {
          weeks {
            contributionDays {
              date
              contributionCount
            }
          }
        }
      }`;
    })
    .join('\n');

  const query = `query($login: String!) { user(login: $login) { ${aliases} } }`;
  const res = await runGraphQLPost(query, { login: handle }, options);
  if (!res.ok || !res.parsed) return null;
  const userObj = (res.parsed.data?.user ?? res.parsed.user) as
    | Record<string, { contributionCalendar?: { weeks?: GraphQLWeek[] } } | null>
    | null
    | undefined;
  if (!userObj) return null;

  const collected: CalendarDay[][] = [];
  for (let idx = 0; idx < targetYears.length; idx++) {
    const slice = userObj[`y${idx}`];
    const weeks = slice?.contributionCalendar?.weeks;
    if (Array.isArray(weeks)) {
      collected.push(flattenContributionWeeks(weeks));
    }
  }
  return collected.length > 0 ? mergeCalendarDays(collected) : null;
}

function parseGraphQLUserExtras(
  rawUser: GraphQLRawUser,
  rateLimit: GraphQLRateLimit | null,
): GraphQLExtras | null {
  const hasExtended =
    rawUser.id !== undefined ||
    rawUser.contributionsCollection?.totalCommitContributions !== undefined ||
    rawUser.repositories !== undefined ||
    rawUser.pinnedItems !== undefined ||
    rawUser.organizations !== undefined ||
    rawUser.pullRequests !== undefined ||
    rateLimit !== null;
  if (!hasExtended) return null;

  const cc = rawUser.contributionsCollection;
  const prNodes = (rawUser.pullRequests?.nodes ?? []).filter(
    (n): n is NonNullable<typeof n> => Boolean(n),
  );
  const recentAdditions = prNodes.reduce(
    (sum, p) => sum + Math.max(0, p.additions ?? 0),
    0,
  );
  const recentDeletions = prNodes.reduce(
    (sum, p) => sum + Math.max(0, p.deletions ?? 0),
    0,
  );

  return {
    ...(rawUser.id ? { nodeId: rawUser.id } : {}),
    ...(rawUser.name !== undefined ? { name: rawUser.name } : {}),
    ...(rawUser.bio !== undefined ? { bio: rawUser.bio } : {}),
    ...(rawUser.company !== undefined ? { company: rawUser.company } : {}),
    ...(rawUser.location !== undefined ? { location: rawUser.location } : {}),
    ...(rawUser.websiteUrl !== undefined ? { websiteUrl: rawUser.websiteUrl } : {}),
    ...(rawUser.twitterUsername !== undefined
      ? { twitterUsername: rawUser.twitterUsername }
      : {}),
    ...(rawUser.status !== undefined ? { status: rawUser.status } : {}),
    ...(rawUser.followers?.totalCount !== undefined
      ? { followersCount: rawUser.followers.totalCount }
      : {}),
    ...(rawUser.following?.totalCount !== undefined
      ? { followingCount: rawUser.following.totalCount }
      : {}),
    ...(rawUser.starredRepositories?.totalCount !== undefined
      ? { starredCount: rawUser.starredRepositories.totalCount }
      : {}),
    ...(rawUser.gists?.totalCount !== undefined
      ? { gistsCount: rawUser.gists.totalCount }
      : {}),
    ...(rawUser.sponsors?.totalCount !== undefined
      ? { sponsorsCount: rawUser.sponsors.totalCount }
      : {}),
    ...(rawUser.sponsoring?.totalCount !== undefined
      ? { sponsoringCount: rawUser.sponsoring.totalCount }
      : {}),
    ...(Array.isArray(rawUser.socialAccounts?.nodes)
      ? {
          socialAccounts: rawUser.socialAccounts.nodes
            .filter((n): n is { provider: string; url: string } =>
              Boolean(n && n.provider && n.url),
            ),
        }
      : {}),
    ...(rawUser.organizations
      ? {
          organizations: {
            totalCount: rawUser.organizations.totalCount ?? 0,
            nodes: (rawUser.organizations.nodes ?? [])
              .filter((n): n is { login: string; name?: string | null } =>
                Boolean(n && n.login),
              )
              .map((n) => ({ login: n.login, name: n.name ?? null })),
          },
        }
      : {}),
    ...(Array.isArray(rawUser.pinnedItems?.nodes)
      ? {
          pinnedItems: rawUser.pinnedItems.nodes
            .filter((n): n is NonNullable<typeof n> => Boolean(n && n.name))
            .map((n) => ({
              name: n.name!,
              ...(n.nameWithOwner ? { nameWithOwner: n.nameWithOwner } : {}),
              stargazerCount: n.stargazerCount ?? 0,
              primaryLanguage: n.primaryLanguage?.name ?? null,
            })),
        }
      : {}),
    ...(rawUser.repositoriesContributedTo
      ? {
          contributedTo: {
            totalCount: rawUser.repositoriesContributedTo.totalCount ?? 0,
            nodes: (rawUser.repositoriesContributedTo.nodes ?? [])
              .filter((n): n is NonNullable<typeof n> =>
                Boolean(n && n.nameWithOwner),
              )
              .map((n) => ({
                nameWithOwner: n.nameWithOwner!,
                stargazerCount: n.stargazerCount ?? 0,
                primaryLanguage: n.primaryLanguage?.name ?? null,
              })),
          },
        }
      : {}),
    ...(rawUser.pullRequests
      ? {
          pullRequests: {
            totalCount: rawUser.pullRequests.totalCount ?? 0,
            mergedCount: rawUser.mergedPrs?.totalCount ?? 0,
            openCount: rawUser.openPrs?.totalCount ?? 0,
            closedCount: rawUser.closedPrs?.totalCount ?? 0,
            recentAdditions,
            recentDeletions,
            recentCount: prNodes.length,
          },
        }
      : {}),
    ...(rawUser.issues
      ? {
          issues: {
            totalCount: rawUser.issues.totalCount ?? 0,
            openCount: rawUser.openIssues?.totalCount ?? 0,
            closedCount: rawUser.closedIssues?.totalCount ?? 0,
          },
        }
      : {}),
    ...(cc && cc.totalCommitContributions !== undefined
      ? {
          workMix: {
            commits: cc.totalCommitContributions ?? 0,
            prs: cc.totalPullRequestContributions ?? 0,
            reviews: cc.totalPullRequestReviewContributions ?? 0,
            issues: cc.totalIssueContributions ?? 0,
            reposCreated: cc.totalRepositoryContributions ?? 0,
            restrictedPrivate: cc.restrictedContributionsCount ?? 0,
          },
        }
      : {}),
    rateLimit,
  };
}

export async function fetchDetailGraphQL(
  handle: string,
  options: {
    token?: string;
    fetchImpl?: FetchLike;
    now?: Date;
    timeoutMs?: number;
  } = {},
): Promise<DetailGraphQLResult | null> {
  const res = await runGraphQLPost(
    DETAIL_CORE_QUERY,
    { login: handle },
    options,
  );
  if (!res.ok || !res.parsed) {
    return null;
  }

  const parsed = res.parsed;
  const rawUser = parsed.data?.user ?? parsed.user;
  if (!rawUser) {
    return null;
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0 && !rawUser.contributionsCollection) {
    return null;
  }

  const weeks = rawUser.contributionsCollection?.contributionCalendar?.weeks;
  const calendarDays = Array.isArray(weeks) ? flattenContributionWeeks(weeks) : null;

  const rawRepoNodes = rawUser.repositories?.nodes;
  const graphqlRepos: GraphQLRepoNode[] | null = Array.isArray(rawRepoNodes)
    ? rawRepoNodes.map((r) => ({
        ...r,
        fork: Boolean(r.isFork ?? r.fork),
      }))
    : null;
  const totalPublicOwnedRepos = rawUser.repositories?.totalCount ?? null;
  const commitRepos = Array.isArray(
    rawUser.contributionsCollection?.commitContributionsByRepository,
  )
    ? rawUser.contributionsCollection.commitContributionsByRepository
    : null;
  const rateLimit = parsed.data?.rateLimit ?? null;
  const extras = parseGraphQLUserExtras(rawUser, rateLimit);

  // Build up to 8 public repo candidates for Stage 2 authored churn
  const repoSet = new Set<string>();
  const addCandidate = (fullName?: string, isPrivate?: boolean) => {
    if (isPrivate || !fullName || !REPO_FULL_NAME_RE.test(fullName)) return;
    if (!repoSet.has(fullName) && repoSet.size < 8) {
      repoSet.add(fullName);
    }
  };
  for (const cr of commitRepos ?? []) {
    addCandidate(cr.repository?.nameWithOwner, cr.repository?.isPrivate);
  }
  for (const r of graphqlRepos ?? []) {
    addCandidate(r.nameWithOwner, false);
  }

  let multiYearDays: CalendarDay[] | null = null;
  const years = rawUser.contributionYears;
  const quotaSafe = !rateLimit || rateLimit.remaining >= 150;
  if (Array.isArray(years) && years.length > 0 && quotaSafe) {
    const extraDays = await fetchMultiYearCalendarDays(
      handle,
      years,
      options.now ?? new Date(),
      options,
    );
    if (extraDays && extraDays.length > 0) {
      multiYearDays = calendarDays
        ? mergeCalendarDays([extraDays, calendarDays])
        : extraDays;
    }
  }

  return {
    calendarDays,
    multiYearDays,
    graphqlRepos,
    totalPublicOwnedRepos,
    commitRepos,
    extras,
    repoCandidates: [...repoSet],
  };
}

export async function fetchAuthoredChurn(
  handle: string,
  options: {
    nodeId?: string | null;
    repoCandidates?: string[];
    token?: string;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
  } = {},
): Promise<AuthoredChurnReport & { timedOut: boolean; skippedQuota: boolean }> {
  const timeoutMs = options.timeoutMs ?? CHURN_TIMEOUT_MS;
  let nodeId =
    options.nodeId && NODE_ID_RE.test(options.nodeId) ? options.nodeId : null;
  let candidates = (options.repoCandidates ?? [])
    .filter((r) => REPO_FULL_NAME_RE.test(r))
    .slice(0, 8);

  if (!nodeId || candidates.length === 0) {
    const prepQuery = `
      query($login: String!) {
        user(login: $login) {
          id
          contributionsCollection {
            commitContributionsByRepository(maxRepositories: 8) {
              repository { nameWithOwner isPrivate }
            }
          }
          repositories(first: 8, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC, orderBy: { field: PUSHED_AT, direction: DESC }) {
            nodes { nameWithOwner }
          }
        }
        rateLimit { remaining }
      }
    `;
    const prep = await runGraphQLPost(prepQuery, { login: handle }, {
      token: options.token,
      fetchImpl: options.fetchImpl,
      timeoutMs,
    });
    if (prep.timedOut) {
      return {
        additions: 0,
        deletions: 0,
        netLines: 0,
        commitsSampled: 0,
        reposSampled: 0,
        truncated: true,
        timedOut: true,
        skippedQuota: false,
      };
    }
    const rem = prep.parsed?.data?.rateLimit?.remaining;
    if (typeof rem === 'number' && rem < 250) {
      return {
        additions: 0,
        deletions: 0,
        netLines: 0,
        commitsSampled: 0,
        reposSampled: 0,
        truncated: true,
        timedOut: false,
        skippedQuota: true,
      };
    }
    const u = prep.parsed?.data?.user ?? prep.parsed?.user;
    if (!u?.id) {
      return {
        additions: 0,
        deletions: 0,
        netLines: 0,
        commitsSampled: 0,
        reposSampled: 0,
        truncated: false,
        timedOut: false,
        skippedQuota: false,
      };
    }
    nodeId = u.id;
    const set = new Set<string>(candidates);
    for (const cr of u.contributionsCollection?.commitContributionsByRepository ?? []) {
      if (!cr.repository?.isPrivate && cr.repository?.nameWithOwner && REPO_FULL_NAME_RE.test(cr.repository.nameWithOwner)) {
        set.add(cr.repository.nameWithOwner);
      }
    }
    for (const r of u.repositories?.nodes ?? []) {
      if (r.nameWithOwner && REPO_FULL_NAME_RE.test(r.nameWithOwner)) {
        set.add(r.nameWithOwner);
      }
    }
    candidates = [...set].slice(0, 8);
  }

  if (!nodeId || candidates.length === 0) {
    return {
      additions: 0,
      deletions: 0,
      netLines: 0,
      commitsSampled: 0,
      reposSampled: 0,
      truncated: false,
      timedOut: false,
      skippedQuota: false,
    };
  }

  const repoAliases = candidates
    .map((fullName, idx) => {
      const [owner, name] = fullName.split('/');
      return `r${idx}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
        defaultBranchRef {
          target {
            ... on Commit {
              history(first: 40, author: { id: $authorId }) {
                totalCount
                nodes {
                  additions
                  deletions
                }
              }
            }
          }
        }
      }`;
    })
    .join('\n');

  const query = `query($authorId: ID!) { ${repoAliases} rateLimit { remaining } }`;
  const res = await runGraphQLPost(
    query,
    { authorId: nodeId },
    { token: options.token, fetchImpl: options.fetchImpl, timeoutMs },
  );

  if (res.timedOut) {
    return {
      additions: 0,
      deletions: 0,
      netLines: 0,
      commitsSampled: 0,
      reposSampled: 0,
      truncated: true,
      timedOut: true,
      skippedQuota: false,
    };
  }

  const dataObj = (res.parsed?.data ?? {}) as Record<
    string,
    {
      defaultBranchRef?: {
        target?: {
          history?: {
            totalCount?: number;
            nodes?: Array<{ additions?: number; deletions?: number } | null>;
          };
        } | null;
      } | null;
    } | null
  >;

  let additions = 0;
  let deletions = 0;
  let commitsSampled = 0;
  let reposSampled = 0;
  let truncated = false;

  for (let idx = 0; idx < candidates.length; idx++) {
    const history = dataObj[`r${idx}`]?.defaultBranchRef?.target?.history;
    if (!history || !Array.isArray(history.nodes)) continue;
    const nodes = history.nodes.filter(
      (n): n is { additions?: number; deletions?: number } => Boolean(n),
    );
    if (nodes.length === 0) continue;
    reposSampled++;
    commitsSampled += nodes.length;
    if ((history.totalCount ?? 0) > nodes.length) {
      truncated = true;
    }
    for (const c of nodes) {
      additions += Math.max(0, c.additions ?? 0);
      deletions += Math.max(0, c.deletions ?? 0);
    }
  }

  return {
    additions,
    deletions,
    netLines: additions - deletions,
    commitsSampled,
    reposSampled,
    truncated,
    timedOut: false,
    skippedQuota: false,
  };
}

export async function fetchContributionCalendar(
  handle: string,
  options: { token?: string; fetchImpl?: FetchLike } = {},
): Promise<CalendarDay[] | null> {
  const res = await runGraphQLPost(
    CONTRIBUTION_CALENDAR_QUERY,
    { login: handle },
    options,
  );
  if (!res.ok || !res.parsed) return null;
  const parsed = res.parsed;
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    return null;
  }
  const weeks =
    parsed.data?.user?.contributionsCollection?.contributionCalendar?.weeks ??
    parsed.user?.contributionsCollection?.contributionCalendar?.weeks;
  if (!Array.isArray(weeks)) {
    return null;
  }
  return flattenContributionWeeks(weeks);
}

export async function fetchDetail(
  rawHandle: string,
  options: DetailRequestOptions = {},
): Promise<FetchDetailResponse> {
  const handle = cleanGitHubHandle(rawHandle);
  const now = options.now ?? new Date();

  if (isOptedOut(handle)) {
    return makeSealedResponse(handle);
  }

  let bundle: GitHubBundle | null = null;
  let bundleStatus = 200;
  let prefetchedGraphql: DetailGraphQLResult | null | undefined;

  if (options.fallback) {
    bundle = getPreset(handle);
  }

  if (!bundle && options.bundle) {
    bundle = options.bundle;
  }

  if (!bundle) {
    const cached = getCachedBundle(handle);
    if (cached) {
      bundle = cached.body;
      bundleStatus = cached.status;
    } else if (options.calendarDays === undefined) {
      const [fetched, gql] = await Promise.all([
        fetchGitHubBundle(handle, options),
        fetchDetailGraphQL(handle, {
          token: options.token,
          fetchImpl: options.fetchImpl,
          now,
          timeoutMs: options.graphqlTimeoutMs,
        }),
      ]);
      bundle = fetched.body;
      bundleStatus = fetched.status;
      prefetchedGraphql = gql;
    } else {
      const fetched = await fetchGitHubBundle(handle, options);
      bundle = fetched.body;
      bundleStatus = fetched.status;
    }
  }

  if (
    bundle.sealed ||
    isOptedOut(bundle.handle) ||
    (bundle.user && isOptedOut(bundle.user.login))
  ) {
    return makeSealedResponse(bundle.handle || handle);
  }

  if (!bundle.user) {
    const status = bundleStatus !== 200 ? bundleStatus : 502;
    return {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': CACHE_CONTROL_PARTIAL,
      },
      body: {
        error: status === 404 ? 'User not found.' : 'Upstream GitHub error.',
        handle: bundle.handle,
        missing: { ...bundle.missing },
      },
    };
  }

  let calendarDays: CalendarDay[] | null;
  let gqlResult: DetailGraphQLResult | null = null;
  if (options.calendarDays !== undefined) {
    calendarDays = options.calendarDays;
  } else if (bundle.user.type === 'Organization') {
    calendarDays = null;
  } else if (prefetchedGraphql !== undefined) {
    gqlResult = prefetchedGraphql;
    calendarDays = gqlResult?.calendarDays ?? null;
  } else {
    gqlResult = await fetchDetailGraphQL(bundle.user.login, {
      token: options.token,
      fetchImpl: options.fetchImpl,
      now,
      timeoutMs: options.graphqlTimeoutMs,
    });
    calendarDays = gqlResult?.calendarDays ?? null;
  }

  const baseInput = detailInputFromBundle(bundle, calendarDays, now);
  if (!baseInput) {
    return makeSealedResponse(bundle.handle || handle);
  }

  const detailInput = gqlResult
    ? {
        ...baseInput,
        multiYearDays: gqlResult.multiYearDays,
        graphqlRepos: gqlResult.graphqlRepos,
        graphqlTotalPublicOwnedRepos: gqlResult.totalPublicOwnedRepos,
        commitRepos: gqlResult.commitRepos,
        extras: gqlResult.extras,
      }
    : baseInput;

  const report = buildDetailReport(detailInput, {
    isVague: isVagueCommitMessage,
  });
  const verdict = evaluateCharges(bundle, now);

  const isPartial =
    Object.keys(bundle.missing).length > 0 || calendarDays === null;
  const cacheControl = isPartial
    ? CACHE_CONTROL_PARTIAL
    : CACHE_CONTROL_COMPLETE;

  return {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
    },
    body: {
      ...report,
      calendarUnit: 'contributions',
      verdict,
      menaceScore: verdict.menaceScore,
      bail: verdict.bail,
      bailAmount: verdict.bailAmount,
      missing: { ...bundle.missing },
    },
  };
}

export async function handleDetailRequest(
  request: Request,
  options: DetailRequestOptions = {},
): Promise<Response> {
  if (isProductionMissingToken(options.token)) {
    return new Response(
      JSON.stringify({
        error: 'Server misconfigured: GITHUB_TOKEN is required in production.',
      }),
      {
        status: 500,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      },
    );
  }

  const url = new URL(request.url);
  const rawHandle = url.searchParams.get('u') ?? '';
  const wantFallback = url.searchParams.get('fallback') === '1';
  const mode = url.searchParams.get('mode') ?? '';

  if (!isValidGitHubHandle(rawHandle)) {
    return new Response(
      JSON.stringify({
        error: 'Invalid or missing GitHub handle (?u=username).',
      }),
      {
        status: 400,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      },
    );
  }

  const handle = cleanGitHubHandle(rawHandle);
  if (isOptedOut(handle)) {
    const sealed = makeSealedResponse(handle);
    return new Response(JSON.stringify(sealed.body), {
      status: sealed.status,
      headers: sealed.headers,
    });
  }

  if (mode === 'core') {
    const now = options.now ?? new Date();
    const gql = wantFallback
      ? null
      : await fetchDetailGraphQL(handle, {
          token: options.token,
          fetchImpl: options.fetchImpl,
          now,
          timeoutMs: options.graphqlTimeoutMs,
        });
    if (!gql) {
      const body: DetailCoreResponseBody = {
        handle,
        orgOrUnavailable: true,
        calendar: null,
        calendarUnit: 'contributions',
        languageMetrics: [],
        quarterlyActivity: [],
        topStarredExtended: [],
        topCommittedRepos: [],
        codeVolume: null,
        extras: null,
        repoCandidates: [],
        nodeId: null,
        rateLimit: null,
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': CACHE_CONTROL_PARTIAL,
        },
      });
    }

    const cal = buildDetailReport(
      {
        user: {
          login: handle,
          type: 'User',
          created_at: now.toISOString(),
          followers: gql.extras?.followersCount ?? 0,
          public_repos: gql.totalPublicOwnedRepos ?? 0,
        },
        repos: [],
        commits: null,
        events: null,
        calendarDays: gql.calendarDays,
        multiYearDays: gql.multiYearDays,
        graphqlRepos: gql.graphqlRepos,
        graphqlTotalPublicOwnedRepos: gql.totalPublicOwnedRepos,
        commitRepos: gql.commitRepos,
        extras: gql.extras,
        now,
      },
      { isVague: isVagueCommitMessage },
    );

    const body: DetailCoreResponseBody = {
      handle,
      calendar: cal.calendar,
      calendarUnit: 'contributions',
      languageMetrics: cal.languageMetrics ?? [],
      quarterlyActivity: cal.quarterlyActivity ?? [],
      topStarredExtended: cal.topStarredExtended ?? [],
      topCommittedRepos: cal.topCommittedRepos ?? [],
      codeVolume: cal.codeVolume ?? null,
      extras: cal.extras ?? null,
      repoCandidates: gql.repoCandidates,
      nodeId: gql.extras?.nodeId ?? null,
      rateLimit: gql.extras?.rateLimit ?? null,
    };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': gql.calendarDays ? CACHE_CONTROL_COMPLETE : CACHE_CONTROL_PARTIAL,
      },
    });
  }

  if (mode === 'churn') {
    const nodeId = url.searchParams.get('nodeId');
    const rawRepos = url.searchParams.get('repos') ?? '';
    const repoCandidates = rawRepos
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const churn = wantFallback
      ? {
          additions: 0,
          deletions: 0,
          netLines: 0,
          commitsSampled: 0,
          reposSampled: 0,
          truncated: false,
          timedOut: false,
          skippedQuota: false,
        }
      : await fetchAuthoredChurn(handle, {
          nodeId,
          repoCandidates,
          token: options.token,
          fetchImpl: options.fetchImpl,
          timeoutMs: options.churnTimeoutMs,
        });
    const body: DetailChurnResponseBody = {
      handle,
      churn,
      timedOut: Boolean(churn.timedOut),
      skippedQuota: Boolean(churn.skippedQuota),
    };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control':
          churn.timedOut || churn.skippedQuota
            ? 'no-store'
            : CACHE_CONTROL_COMPLETE,
      },
    });
  }

  const result = await fetchDetail(rawHandle, {
    ...options,
    fallback: options.fallback ?? wantFallback,
  });
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: result.headers,
  });
}

export const handleRequest = handleDetailRequest;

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
    return handleDetailRequest(req);
  }

  const nodeReq = req as NodeRequest;
  const host = nodeReq.headers.host ?? 'localhost';
  const rawUrl = nodeReq.url ?? '/';
  const fullUrl = new URL(rawUrl, `https://${host}`);
  if (!fullUrl.searchParams.has('u') && nodeReq.query?.u) {
    const qVal = Array.isArray(nodeReq.query.u)
      ? nodeReq.query.u[0]
      : nodeReq.query.u;
    if (qVal) fullUrl.searchParams.set('u', qVal);
  }
  if (!fullUrl.searchParams.has('fallback') && nodeReq.query?.fallback) {
    const fVal = Array.isArray(nodeReq.query.fallback)
      ? nodeReq.query.fallback[0]
      : nodeReq.query.fallback;
    if (fVal) fullUrl.searchParams.set('fallback', fVal);
  }

  const webResp = await handleDetailRequest(new Request(fullUrl.toString()));
  if (!res) {
    return webResp;
  }

  res.statusCode = webResp.status;
  webResp.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const text = await webResp.text();
  res.end(text);
}
