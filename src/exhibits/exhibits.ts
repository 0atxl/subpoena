import type { VerdictReport } from '../engine/charges.js';
import {
  buildDetailReport,
  detailInputFromBundle,
  mergeCommitCountsIntoLanguageMetrics,
  type AuthoredChurnReport,
  type BundleLike,
  type CodeVolumeExhibit,
  type GraphQLCommitRepoSlice,
  type GraphQLExtras,
  type GraphQLRateLimit,
  type LanguageMetricSlice,
  type QuarterlyPoint,
  type TopCommittedRepo,
} from '../engine/details.js';
import { isOptedOut } from '../optout.js';
import type { CanvasContext2DLike } from '../canvas/paper.js';
import { CARD_HEIGHT, CARD_WIDTH } from '../canvas/paper.js';
import { canvasToPngBlob } from '../lib/export-png.js';
import { renderExhibit } from './draw-exhibits.js';
import {
  EXHIBIT_IDS,
  isExhibitWithheld,
  type ExhibitDossier,
  type ExhibitId,
  type ExhibitRenderResult,
  type ExhibitRepoInfo,
} from './frame.js';

export interface ExhibitsOpenOptions {
  mountEl: HTMLElement;
  verdict: VerdictReport;
  repos?: readonly ExhibitRepoInfo[];
  bundle?: BundleLike;
  getPresetBundle: (handle: string) => BundleLike | null;
  openLightboxWithCanvas: (
    sourceCanvas: HTMLCanvasElement,
    altText: string,
    returnFocusTo?: HTMLElement | null,
  ) => Promise<void>;
  setActionStatus: (msg: string) => void;
  onSoundTick?: () => void;
}

interface CorePayload {
  kind: 'ok';
  dossierPatch: Partial<ExhibitDossier>;
  nodeId: string | null;
  repoCandidates: string[];
  contributionYears: number[];
  rateLimit: GraphQLRateLimit | null;
  orgOrUnavailable: boolean;
  fromFallback?: boolean;
  timedOut?: boolean;
  partialTimedOut?: boolean;
}

type CoreFetchResult =
  | CorePayload
  | { kind: 'sealed'; handle: string }
  | { kind: 'error'; message: string; timedOut?: boolean };

interface ChurnFetchResult {
  churn: AuthoredChurnReport | null;
  timedOut: boolean;
  skippedQuota: boolean;
  quarterlyActivity?: QuarterlyPoint[];
  topCommittedRepos?: TopCommittedRepo[];
  commitRepos?: GraphQLCommitRepoSlice[];
  contributedTo?: GraphQLExtras['contributedTo'];
}

const TAB_LABELS: Record<ExhibitId, string> = {
  A: 'A · CONTRIB',
  B: 'B · PUNCH CARD',
  C: 'C · STATUTES',
  D: 'D · TIME SERVED',
  E: 'E · LANGUAGES',
  F: 'F · LOCKER',
  G: 'G · CODE VOLUME',
};

const STAGE_TIMEOUT_MS = 12_000;
const sessionCoreCache = new Map<string, Promise<CoreFetchResult>>();
const sessionChurnCache = new Map<string, Promise<ChurnFetchResult>>();

function normalizeKey(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

function buildLocalStageZeroDossier(
  verdict: VerdictReport,
  bundle: BundleLike,
  fromFallback = false,
): ExhibitDossier | null {
  const input = detailInputFromBundle(bundle, null);
  if (!input) return null;
  const report = buildDetailReport(input);
  return {
    ...report,
    calendarUnit: 'contributions',
    verdict,
    menaceScore: verdict.menaceScore,
    bail: verdict.bail,
    bailAmount: verdict.bailAmount,
    missing: fromFallback ? { user: 403 } : {},
  };
}

function isTimeoutLike(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'TimeoutError') ||
    (err instanceof Error && err.name === 'TimeoutError')
  );
}

function mergeStagePatch(
  base: ExhibitDossier,
  patch: Partial<ExhibitDossier>,
  fallbackBundle?: BundleLike,
): ExhibitDossier {
  const merged: ExhibitDossier = {
    ...base,
    ...patch,
    verdict: patch.verdict ?? base.verdict,
    repos: base.repos ?? patch.repos,
    // Keep Stage 0 REST languages & repoShape if GraphQL core didn't include REST arrays
    languages:
      patch.languages && patch.languages.length > 0
        ? patch.languages
        : base.languages,
    punchCard: patch.punchCard ?? base.punchCard,
    radar: patch.radar && patch.radar.length > 0 ? patch.radar : base.radar,
    years: patch.years ?? base.years,
    repoShape: patch.repoShape ?? base.repoShape,
    sample: patch.sample ?? base.sample,
  };

  if (
    !merged.punchCard &&
    fallbackBundle?.commits &&
    fallbackBundle.commits.items.length > 0
  ) {
    const recoveredInput = detailInputFromBundle(fallbackBundle, null);
    if (recoveredInput) {
      const recovered = buildDetailReport(recoveredInput);
      const filteredNotes = merged.sample.notes.filter(
        (n) => !/No commit sample available/i.test(n),
      );
      if (
        fallbackBundle.commits.incomplete_results &&
        !filteredNotes.some((n) => /incomplete results/i.test(n))
      ) {
        filteredNotes.unshift(
          'GitHub search reported incomplete results; counts are of recent commits found.',
        );
      }
      merged.punchCard = recovered.punchCard;
      merged.radar = recovered.radar;
      merged.sample = {
        ...merged.sample,
        commits: recovered.sample.commits,
        searchIncomplete:
          merged.sample.searchIncomplete || recovered.sample.searchIncomplete,
        notes: filteredNotes,
      };
    }
  }
  return merged;
}

function fetchCoreOnce(
  handle: string,
  verdict: VerdictReport,
  hasLocalBundle: boolean,
  getPresetBundle: (handle: string) => BundleLike | null,
  forceRetry = false,
): Promise<CoreFetchResult> {
  const key = normalizeKey(handle);
  if (!key || isOptedOut(key)) {
    return Promise.resolve({ kind: 'sealed', handle });
  }

  if (!forceRetry) {
    const cached = sessionCoreCache.get(key);
    if (cached) return cached;
  }

  const query = hasLocalBundle
    ? `/api/detail?u=${encodeURIComponent(handle)}&mode=core`
    : `/api/detail?u=${encodeURIComponent(handle)}`;

  const task = (async (): Promise<CoreFetchResult> => {
    try {
      const signal =
        typeof AbortSignal?.timeout === 'function'
          ? AbortSignal.timeout(STAGE_TIMEOUT_MS)
          : undefined;
      const res = await fetch(query, signal ? { signal } : undefined);
      const text = await res.text();
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = null;
      }

      if (
        res.status === 404 &&
        json &&
        (json.sealed === true || json.verdict === 'RECORD SEALED')
      ) {
        return { kind: 'sealed', handle };
      }

      if (res.ok && json && typeof json.handle === 'string') {
        // Detect whether this is a compact `mode=core` response or a full `DetailResponseBody`
        const isFullDossier =
          'repoShape' in json && 'radar' in json && 'years' in json;

        if (isFullDossier) {
          const full = json as unknown as ExhibitDossier;
          if (!full.verdict) full.verdict = verdict;
          return {
            kind: 'ok',
            dossierPatch: full,
            nodeId: full.extras?.nodeId ?? null,
            repoCandidates: [],
            contributionYears: [],
            rateLimit: full.extras?.rateLimit ?? null,
            orgOrUnavailable: false,
          };
        }

        const core = json as unknown as {
          handle: string;
          orgOrUnavailable?: boolean;
          partialTimedOut?: boolean;
          calendar: ExhibitDossier['calendar'];
          languageMetrics?: LanguageMetricSlice[];
          quarterlyActivity?: QuarterlyPoint[];
          topStarredExtended?: { name: string; stars: number; language: string | null }[];
          topCommittedRepos?: TopCommittedRepo[];
          codeVolume?: CodeVolumeExhibit | null;
          extras?: GraphQLExtras | null;
          repoCandidates?: string[];
          contributionYears?: number[];
          nodeId?: string | null;
          rateLimit?: GraphQLRateLimit | null;
        };

        const patch: Partial<ExhibitDossier> = {
          calendar: core.calendar ?? null,
          ...(core.languageMetrics && core.languageMetrics.length > 0
            ? { languageMetrics: core.languageMetrics }
            : {}),
          ...(core.quarterlyActivity && core.quarterlyActivity.length > 0
            ? { quarterlyActivity: core.quarterlyActivity }
            : {}),
          ...(core.topStarredExtended && core.topStarredExtended.length > 0
            ? { topStarredExtended: core.topStarredExtended }
            : {}),
          ...(core.topCommittedRepos && core.topCommittedRepos.length > 0
            ? { topCommittedRepos: core.topCommittedRepos }
            : {}),
          ...(core.codeVolume !== undefined ? { codeVolume: core.codeVolume } : {}),
          ...(core.extras !== undefined ? { extras: core.extras } : {}),
        };

        return {
          kind: 'ok',
          dossierPatch: patch,
          nodeId: core.nodeId ?? null,
          repoCandidates: Array.isArray(core.repoCandidates)
            ? core.repoCandidates
            : [],
          contributionYears: Array.isArray(core.contributionYears)
            ? core.contributionYears
            : [],
          rateLimit: core.rateLimit ?? null,
          orgOrUnavailable: Boolean(core.orgOrUnavailable),
          partialTimedOut: Boolean(core.partialTimedOut),
        };
      }

      if ((res.status === 403 || res.status >= 500) && !hasLocalBundle) {
        const fallbackBundle = getPresetBundle(handle);
        if (fallbackBundle) {
          const d = buildLocalStageZeroDossier(verdict, fallbackBundle, true);
          if (d) {
            return {
              kind: 'ok',
              dossierPatch: d,
              nodeId: null,
              repoCandidates: [],
              contributionYears: [],
              rateLimit: null,
              orgOrUnavailable: false,
              fromFallback: true,
            };
          }
        }
      }

      const timedOut =
        res.status === 504 ||
        res.status === 408 ||
        Boolean(json && json.timedOut === true);
      const msg =
        (json && typeof json.error === 'string' && json.error) ||
        'Could not retrieve archived exhibits.';
      return {
        kind: 'error',
        message: msg,
        timedOut,
      };
    } catch (err) {
      const timedOut = isTimeoutLike(err);
      const fallbackBundle = getPresetBundle(handle);
      if (fallbackBundle && !hasLocalBundle) {
        const d = buildLocalStageZeroDossier(verdict, fallbackBundle, true);
        if (d) {
          return {
            kind: 'ok',
            dossierPatch: d,
            nodeId: null,
            repoCandidates: [],
            contributionYears: [],
            rateLimit: null,
            orgOrUnavailable: false,
            fromFallback: true,
          };
        }
      }
      return {
        kind: 'error',
        message: timedOut
          ? 'GraphQL ledger timed out — showing local record.'
          : 'Could not reach detail archive. Try again shortly.',
        timedOut,
      };
    }
  })();

  sessionCoreCache.set(key, task);
  task.then((res) => {
    if (res.kind === 'error' || (res.kind === 'ok' && res.partialTimedOut)) {
      sessionCoreCache.delete(key);
    }
  });
  return task;
}

function fetchChurnOnce(
  handle: string,
  nodeId: string,
  repoCandidates: string[],
  contributionYears: number[],
  forceRetry = false,
): Promise<ChurnFetchResult> {
  const key = normalizeKey(handle);
  if (!forceRetry) {
    const cached = sessionChurnCache.get(key);
    if (cached) return cached;
  }

  const params = new URLSearchParams({
    u: handle,
    mode: 'churn',
    nodeId,
    enrich: '1',
  });
  if (repoCandidates.length > 0) {
    params.set('repos', repoCandidates.slice(0, 8).join(','));
  }
  if (contributionYears.length > 0) {
    params.set('years', contributionYears.slice(0, 8).join(','));
  }

  const task = (async (): Promise<ChurnFetchResult> => {
    try {
      const signal =
        typeof AbortSignal?.timeout === 'function'
          ? AbortSignal.timeout(STAGE_TIMEOUT_MS)
          : undefined;
      const res = await fetch(
        `/api/detail?${params.toString()}`,
        signal ? { signal } : undefined,
      );
      if (!res.ok) {
        return {
          churn: null,
          timedOut: res.status === 504 || res.status === 408,
          skippedQuota: false,
        };
      }
      const json = (await res.json()) as {
        churn?: AuthoredChurnReport | null;
        timedOut?: boolean;
        skippedQuota?: boolean;
        quarterlyActivity?: QuarterlyPoint[];
        topCommittedRepos?: TopCommittedRepo[];
        commitRepos?: GraphQLCommitRepoSlice[];
        contributedTo?: GraphQLExtras['contributedTo'];
      };
      return {
        churn: json.churn ?? null,
        timedOut: Boolean(json.timedOut || json.churn?.timedOut),
        skippedQuota: Boolean(json.skippedQuota || json.churn?.skippedQuota),
        ...(json.quarterlyActivity && json.quarterlyActivity.length > 0
          ? { quarterlyActivity: json.quarterlyActivity }
          : {}),
        ...(json.topCommittedRepos && json.topCommittedRepos.length > 0
          ? { topCommittedRepos: json.topCommittedRepos }
          : {}),
        ...(json.commitRepos && json.commitRepos.length > 0
          ? { commitRepos: json.commitRepos }
          : {}),
        ...(json.contributedTo ? { contributedTo: json.contributedTo } : {}),
      };
    } catch (err) {
      return {
        churn: null,
        timedOut: isTimeoutLike(err),
        skippedQuota: false,
      };
    }
  })();

  sessionChurnCache.set(key, task);
  task.then((res) => {
    if (res.timedOut) {
      sessionChurnCache.delete(key);
    }
  });
  return task;
}

async function ensureFontsReady(): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts) return;
  try {
    await document.fonts.ready;
  } catch {
    // Non-fatal fallback
  }
}

async function downloadExhibitPng(
  canvas: HTMLCanvasElement,
  handle: string,
  id: ExhibitId,
): Promise<void> {
  const blob = await canvasToPngBlob(canvas);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeName = normalizeKey(handle).replace(/[^a-z0-9-]/gi, '') || 'suspect';
  a.href = url;
  a.download = `subpoena-${safeName}-exhibit-${id}.png`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let activeOpenSeq = 0;

function renderIntelStrip(
  stripEl: HTMLElement,
  dossier: ExhibitDossier,
): void {
  const extras = dossier.extras;
  if (!extras) {
    stripEl.hidden = true;
    stripEl.replaceChildren();
    return;
  }

  const items: Array<{ label: string; value: string }> = [];
  if (extras.status?.message) {
    items.push({
      label: 'STATUS',
      value: extras.status.message.slice(0, 48),
    });
  } else if (extras.bio) {
    items.push({
      label: 'BIO',
      value: extras.bio.replace(/\s+/g, ' ').trim().slice(0, 60),
    });
  }
  if (extras.organizations && extras.organizations.totalCount > 0) {
    const names = extras.organizations.nodes
      .slice(0, 3)
      .map((o) => o.login)
      .join(', ');
    items.push({
      label: 'ORGS',
      value: `${extras.organizations.totalCount}${names ? ` (${names})` : ''}`,
    });
  }
  if (extras.pinnedItems && extras.pinnedItems.length > 0) {
    items.push({
      label: 'PINNED',
      value: extras.pinnedItems
        .slice(0, 3)
        .map((p) => p.name)
        .join(', '),
    });
  }
  if (extras.pullRequests) {
    items.push({
      label: 'PRS / ISSUES',
      value: `${extras.pullRequests.mergedCount}/${extras.pullRequests.totalCount} merged · ${extras.issues?.totalCount ?? 0} issues`,
    });
  }
  if (extras.rateLimit) {
    items.push({
      label: 'GRAPHQL QUOTA',
      value: `${extras.rateLimit.remaining.toLocaleString('en-US')} / ${extras.rateLimit.limit.toLocaleString('en-US')}`,
    });
  }

  if (items.length === 0) {
    stripEl.hidden = true;
    stripEl.replaceChildren();
    return;
  }

  const nodes = items.map((it) => {
    const chip = document.createElement('span');
    chip.className = 'exhibit-intel-item';
    const b = document.createElement('b');
    b.textContent = `${it.label}: `;
    const val = document.createElement('span');
    val.textContent = it.value;
    chip.append(b, val);
    return chip;
  });

  stripEl.replaceChildren(...nodes);
  stripEl.hidden = false;
}

export async function openExhibitsCaseFile(
  opts: ExhibitsOpenOptions,
): Promise<{ ok: boolean; statusMessage?: string }> {
  const { mountEl, verdict } = opts;

  if (verdict.verdict === 'RECORD SEALED' || isOptedOut(verdict.handle)) {
    closeExhibitsCaseFile(mountEl);
    return { ok: false, statusMessage: 'RECORD SEALED' };
  }

  const seq = ++activeOpenSeq;
  const isCurrent = () => seq === activeOpenSeq;
  const isOrg = verdict.accountKind === 'Organization';

  // Stage 0: Instant dossier from already-fetched bundle if available
  const stageZero = opts.bundle
    ? buildLocalStageZeroDossier(verdict, opts.bundle)
    : null;

  if (!stageZero) {
    const coreRes = await fetchCoreOnce(
      verdict.handle,
      verdict,
      false,
      opts.getPresetBundle,
    );
    if (!isCurrent()) return { ok: false };
    if (coreRes.kind === 'sealed') {
      closeExhibitsCaseFile(mountEl);
      return { ok: false, statusMessage: 'RECORD SEALED' };
    }
    if (coreRes.kind === 'error') {
      opts.setActionStatus(coreRes.message);
      return { ok: false, statusMessage: coreRes.message };
    }
  }

  await ensureFontsReady();
  if (!isCurrent()) return { ok: false };

  let dossier: ExhibitDossier =
    stageZero ??
    ({
      handle: verdict.handle,
      sample: { commits: 0, events: 0, repos: 0, searchIncomplete: false, notes: [] },
      calendar: null,
      punchCard: null,
      years: {
        accountAgeYears: verdict.priorsYears ?? 0,
        reposCreatedByYear: {},
        dormantRepos: 0,
        daysSinceLastPush: null,
      },
      languages: [],
      repoShape: {
        inspected: 0,
        truncated: false,
        ownedOriginal: 0,
        forks: 0,
        archived: null,
        zeroStar: 0,
        noLicense: 0,
        totalStars: 0,
        followers: 0,
        topStarred: [],
      },
      radar: [],
      verdict,
    } as ExhibitDossier);

  if (opts.repos && !dossier.repos) {
    dossier = { ...dossier, repos: opts.repos };
  }

  // If Stage 0 exists and this is not an Organization, Stage 1 loads progressively in background
  const shouldFetchCore = !isOrg;
  if (stageZero && shouldFetchCore) {
    dossier = { ...dossier, loadingCore: true };
  }

  let activeId: ExhibitId = 'A';

  mountEl.replaceChildren();
  mountEl.hidden = false;

  const panel = document.createElement('div');
  panel.className = 'exhibits-casefile';

  // Header strip with progress indicator + retry button + close button
  const headerBar = document.createElement('div');
  headerBar.className = 'exhibits-bar';

  const titleSpan = document.createElement('span');
  titleSpan.className = 'exhibits-case-label';
  titleSpan.textContent = `CASE FILE: ${verdict.caseNumber} · @${dossier.handle}`;

  const controlsWrap = document.createElement('div');
  controlsWrap.className = 'exhibits-bar-controls';

  const spinnerEl = document.createElement('progress');
  spinnerEl.className = 'exhibits-spinner';
  spinnerEl.setAttribute('aria-label', 'Loading GraphQL ledger');
  spinnerEl.hidden = true;

  const stageStatusEl = document.createElement('span');
  stageStatusEl.className = 'exhibits-stage-status';

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'exhibits-retry-btn';
  retryBtn.textContent = 'RETRY';
  retryBtn.hidden = true;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'exhibits-close-btn';
  closeBtn.textContent = 'CLOSE FILE';
  closeBtn.addEventListener('click', () => {
    closeExhibitsCaseFile(mountEl);
    opts.onSoundTick?.();
  });

  controlsWrap.append(spinnerEl, stageStatusEl, retryBtn, closeBtn);
  headerBar.append(titleSpan, controlsWrap);

  const intelStrip = document.createElement('div');
  intelStrip.className = 'exhibits-intel';
  intelStrip.hidden = true;

  // Paper index tabs A..G (single-row horizontal scroll on narrow viewports)
  const tabRow = document.createElement('div');
  tabRow.className = 'exhibit-tabs';
  tabRow.setAttribute('role', 'tablist');
  tabRow.setAttribute('aria-label', 'Docket exhibits A to G');

  const tabButtons = new Map<ExhibitId, HTMLButtonElement>();
  const syncTabStates = () => {
    for (const id of EXHIBIT_IDS) {
      const btn = tabButtons.get(id);
      if (!btn) continue;
      const isPending = Boolean(
        (id === 'A' || id === 'G') && dossier.loadingCore,
      );
      const withheld = !isPending && isExhibitWithheld(id, dossier);
      btn.classList.toggle('is-withheld', withheld);
      btn.classList.toggle('is-loading', isPending);

      const oldTag = btn.querySelector('.tab-withheld-tag');
      if (oldTag) oldTag.remove();

      if (isPending) {
        btn.title = `Retrieving Exhibit ${id} from GraphQL...`;
        const tag = document.createElement('span');
        tag.className = 'tab-withheld-tag is-pending';
        tag.textContent = 'LOADING';
        btn.appendChild(tag);
      } else if (withheld) {
        btn.title = `Exhibit ${id} data withheld / unavailable`;
        const tag = document.createElement('span');
        tag.className = 'tab-withheld-tag';
        tag.textContent = 'WITHHELD';
        btn.appendChild(tag);
      } else {
        btn.removeAttribute('title');
      }
    }
  };

  for (const id of EXHIBIT_IDS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'exhibit-tab';
    btn.setAttribute('role', 'tab');
    btn.id = `exhibit-tab-${id}`;
    btn.dataset.exhibit = id;

    const labelSpan = document.createElement('span');
    labelSpan.textContent = TAB_LABELS[id];
    btn.appendChild(labelSpan);

    const selected = id === activeId;
    btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    btn.tabIndex = selected ? 0 : -1;
    if (selected) btn.classList.add('is-active');
    btn.addEventListener('click', () => {
      if (activeId === id) return;
      activeId = id;
      opts.onSoundTick?.();
      updateActiveExhibit(true);
    });
    tabButtons.set(id, btn);
    tabRow.appendChild(btn);
  }

  // Accessible keyboard arrow navigation for tablist
  tabRow.addEventListener('keydown', (e) => {
    const idx = EXHIBIT_IDS.indexOf(activeId);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % EXHIBIT_IDS.length;
    else if (e.key === 'ArrowLeft')
      nextIdx = (idx - 1 + EXHIBIT_IDS.length) % EXHIBIT_IDS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = EXHIBIT_IDS.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextId = EXHIBIT_IDS[nextIdx]!;
    activeId = nextId;
    opts.onSoundTick?.();
    updateActiveExhibit(true);
    tabButtons.get(nextId)?.focus();
  });

  // Canvas frame
  const canvasFrame = document.createElement('div');
  canvasFrame.className = 'exhibit-frame';
  canvasFrame.tabIndex = 0;
  canvasFrame.setAttribute('role', 'button');

  const exhibitCanvas = document.createElement('canvas');
  exhibitCanvas.id = 'exhibit-canvas';
  exhibitCanvas.className = 'card-canvas';
  exhibitCanvas.width = CARD_WIDTH;
  exhibitCanvas.height = CARD_HEIGHT;
  canvasFrame.appendChild(exhibitCanvas);

  // Tap hint on mobile (reuses lightbox)
  const tapHint = document.createElement('p');
  tapHint.className = 'tap-hint exhibit-tap-hint';
  tapHint.textContent = 'TAP EXHIBIT TO ENLARGE';

  // Footer controls with own DOWNLOAD PNG slip
  const footerBar = document.createElement('div');
  footerBar.className = 'exhibit-actions';

  const metaEl = document.createElement('span');
  metaEl.className = 'exhibit-meta';
  metaEl.id = 'exhibit-meta';

  const downloadBtn = document.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.id = 'btn-exhibit-download';
  downloadBtn.className = 'exhibit-download-slip';
  downloadBtn.textContent = 'DOWNLOAD PNG';

  footerBar.append(metaEl, downloadBtn);
  panel.append(headerBar, intelStrip, tabRow, canvasFrame, tapHint, footerBar);
  mountEl.appendChild(panel);

  let lastResult: ExhibitRenderResult | null = null;
  const ctx = exhibitCanvas.getContext('2d') as unknown as CanvasContext2DLike | null;

  const updateActiveExhibit = (scrollTabIntoView = false) => {
    syncTabStates();
    for (const [id, btn] of tabButtons.entries()) {
      const selected = id === activeId;
      btn.classList.toggle('is-active', selected);
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.tabIndex = selected ? 0 : -1;
      if (selected && scrollTabIntoView) {
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
    renderIntelStrip(intelStrip, dossier);
    if (!ctx) return;
    lastResult = renderExhibit(ctx, activeId, dossier);
    canvasFrame.setAttribute(
      'aria-label',
      `Enlarge Exhibit ${activeId}: ${lastResult.title} for @${dossier.handle}`,
    );
    metaEl.textContent =
      `EXHIBIT ${activeId} — ${lastResult.title}` +
      (lastResult.withheld ? ' [WITHHELD]' : '');
  };

  downloadBtn.addEventListener('click', async () => {
    try {
      await downloadExhibitPng(exhibitCanvas, dossier.handle, activeId);
      const safe = normalizeKey(dossier.handle).replace(/[^a-z0-9-]/gi, '') || 'suspect';
      opts.setActionStatus(`Downloaded subpoena-${safe}-exhibit-${activeId}.png`);
    } catch {
      opts.setActionStatus('Exhibit PNG export failed.');
    }
  });

  const triggerLightbox = () => {
    const label = lastResult
      ? `Exhibit ${lastResult.id} — ${lastResult.title} for @${dossier.handle}`
      : `Exhibit ${activeId} for @${dossier.handle}`;
    void opts.openLightboxWithCanvas(exhibitCanvas, label, canvasFrame);
  };

  canvasFrame.addEventListener('click', triggerLightbox);
  canvasFrame.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      triggerLightbox();
    }
  });
  tapHint.addEventListener('click', triggerLightbox);

  const setStageStatus = (loading: boolean, text: string, showRetry = false) => {
    spinnerEl.hidden = !loading;
    stageStatusEl.textContent = text;
    retryBtn.hidden = !showRetry;
  };

  let lastCorePayload: CorePayload | null = null;
  let retryMode: 'core' | 'churn' | null = null;

  const runStage2Churn = async (core: CorePayload, forceRetry = false) => {
    if (!core.nodeId) return;
    if (core.repoCandidates.length === 0 && core.contributionYears.length === 0) return;
    if (core.rateLimit && core.rateLimit.remaining < 250) {
      dossier = { ...dossier, loadingChurn: false, churnSkippedQuota: true };
      updateActiveExhibit();
      return;
    }

    dossier = { ...dossier, loadingChurn: true, churnTimedOut: false };
    setStageStatus(true, 'SCANNING DIFFS & HISTORY...');
    updateActiveExhibit();

    const churnRes = await fetchChurnOnce(
      verdict.handle,
      core.nodeId,
      core.repoCandidates,
      core.contributionYears,
      forceRetry,
    );
    if (!isCurrent()) return;

    const mergedLanguageMetrics =
      churnRes.commitRepos && dossier.languageMetrics
        ? mergeCommitCountsIntoLanguageMetrics(
            dossier.languageMetrics,
            churnRes.commitRepos,
          )
        : dossier.languageMetrics;

    const mergedExtras =
      churnRes.contributedTo && dossier.extras
        ? { ...dossier.extras, contributedTo: churnRes.contributedTo }
        : dossier.extras;

    if (churnRes.timedOut) {
      retryMode = core.partialTimedOut ? 'core' : 'churn';
      dossier = {
        ...dossier,
        loadingChurn: false,
        churnTimedOut: true,
        ...(mergedLanguageMetrics ? { languageMetrics: mergedLanguageMetrics } : {}),
        ...(churnRes.quarterlyActivity ? { quarterlyActivity: churnRes.quarterlyActivity } : {}),
        ...(churnRes.topCommittedRepos ? { topCommittedRepos: churnRes.topCommittedRepos } : {}),
        ...(mergedExtras ? { extras: mergedExtras } : {}),
        codeVolume: dossier.codeVolume
          ? { ...dossier.codeVolume, authoredChurn: churnRes.churn }
          : dossier.codeVolume,
      };
      setStageStatus(false, 'DIFF SAMPLE TIMED OUT', true);
      updateActiveExhibit();
      return;
    }

    dossier = {
      ...dossier,
      loadingChurn: false,
      churnTimedOut: false,
      churnSkippedQuota: churnRes.skippedQuota,
      ...(mergedLanguageMetrics ? { languageMetrics: mergedLanguageMetrics } : {}),
      ...(churnRes.quarterlyActivity ? { quarterlyActivity: churnRes.quarterlyActivity } : {}),
      ...(churnRes.topCommittedRepos ? { topCommittedRepos: churnRes.topCommittedRepos } : {}),
      ...(mergedExtras ? { extras: mergedExtras } : {}),
      codeVolume: dossier.codeVolume
        ? { ...dossier.codeVolume, authoredChurn: churnRes.churn }
        : dossier.codeVolume,
    };
    if (core.partialTimedOut) {
      retryMode = 'core';
      setStageStatus(false, 'PARTIAL LEDGER — SOME DATA TIMED OUT', true);
    } else {
      retryMode = null;
      setStageStatus(false, '');
    }
    updateActiveExhibit();
  };

  const runStage1Core = async (forceRetry = false) => {
    if (!shouldFetchCore) {
      setStageStatus(false, 'ORGANIZATION RECORD');
      return;
    }
    dossier = { ...dossier, loadingCore: true };
    retryMode = null;
    setStageStatus(true, 'PULLING GRAPHQL LEDGER...');
    updateActiveExhibit();

    const coreRes = await fetchCoreOnce(
      verdict.handle,
      verdict,
      Boolean(stageZero),
      opts.getPresetBundle,
      forceRetry,
    );
    if (!isCurrent()) return;

    if (coreRes.kind === 'sealed') {
      closeExhibitsCaseFile(mountEl);
      opts.setActionStatus('RECORD SEALED');
      return;
    }

    if (coreRes.kind === 'error') {
      dossier = { ...dossier, loadingCore: false };
      retryMode = 'core';
      setStageStatus(
        false,
        coreRes.timedOut ? 'GRAPHQL TIMED OUT' : 'GRAPHQL UNAVAILABLE',
        true,
      );
      updateActiveExhibit();
      opts.setActionStatus(coreRes.message);
      return;
    }

    dossier = mergeStagePatch(
      { ...dossier, loadingCore: false },
      coreRes.dossierPatch,
      opts.bundle,
    );
    lastCorePayload = coreRes;
    updateActiveExhibit();

    if (
      coreRes.nodeId &&
      (coreRes.repoCandidates.length > 0 || coreRes.contributionYears.length > 0)
    ) {
      await runStage2Churn(coreRes, forceRetry);
    } else if (coreRes.partialTimedOut) {
      retryMode = 'core';
      setStageStatus(false, 'PARTIAL LEDGER — SOME DATA TIMED OUT', true);
    } else {
      setStageStatus(false, coreRes.fromFallback ? 'ARCHIVED DOSSIER' : '');
    }
  };

  retryBtn.addEventListener('click', () => {
    opts.onSoundTick?.();
    if (retryMode === 'churn' && lastCorePayload) {
      void runStage2Churn(lastCorePayload, true);
    } else {
      void runStage1Core(true);
    }
  });

  // Render Stage 0 immediately before kicking off Stage 1 GraphQL fetch
  updateActiveExhibit();

  if (shouldFetchCore) {
    void runStage1Core(false);
  } else {
    setStageStatus(false, 'ORGANIZATION RECORD');
  }

  return {
    ok: true,
    statusMessage: stageZero
      ? `Case file opened for @${dossier.handle}.`
      : `Case file exhibits ready for @${dossier.handle}.`,
  };
}

export function closeExhibitsCaseFile(mountEl: HTMLElement): void {
  activeOpenSeq++;
  mountEl.hidden = true;
  mountEl.replaceChildren();
}
