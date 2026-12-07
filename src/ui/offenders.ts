import { PRESETS, PRESET_HANDLES, type GitHubBundle } from '../../api/presets.js';
import { STAMP_COLORS } from '../canvas/stamps.js';
import {
  evaluateCharges,
  type VerdictKind,
  type VerdictReport,
} from '../engine/charges.js';
import { createRng, hashHandle, normalizeHandle } from '../engine/hash.js';
import type { StatuteId } from '../engine/voice.js';
import {
  getCuratedSuspects,
  type WantedResponsePayload,
  type WantedSuspect,
} from '../engine/wanted.js';
import { sfx } from '../lib/sfx.js';
import { isOptedOut } from '../optout.js';

export type PinSource = 'preset' | 'session' | 'wire' | 'curated';
export type PinColor = 'red' | 'brass' | 'blue' | 'ink';
export type BoardFilter = 'all' | 'booked' | 'flagged' | 'wire';

export interface OffenderPin {
  handle: string;
  avatarUrl: string | null;
  source: PinSource;
  booked: boolean;
  caseNumber?: string;
  verdict?: VerdictKind;
  bail?: string;
  topStatute?: string;
  topStatuteId?: StatuteId;
  hint: string;
  eventType?: string;
  pinnedAt: number;
}

export interface PinStyle {
  tiltDeg: number;
  pinColor: PinColor;
}

export interface PinBoardControllerOptions {
  deckMountEl: HTMLElement;
  dialogEl: HTMLDialogElement;
  onSelectHandle: (handle: string) => void;
  onStatus?: (message: string) => void;
}

export interface PinBoardController {
  recordBooked: (verdict: VerdictReport, bundle: GitHubBundle) => void;
  setActiveHandle: (handle: string | null) => void;
  openBoard: () => void;
  dealColdCase: () => void;
}

export const PINBOARD_STORAGE_KEY = 'subpoena.pinboard.v1';
const MAX_SESSION_PINS = 24;
const PIN_COLORS: readonly PinColor[] = ['red', 'brass', 'blue', 'ink'];
const PRESET_SET = new Set<string>(PRESET_HANDLES.map((h) => h.toLowerCase()));
const VALID_VERDICTS = new Set<VerdictKind>([
  'GUILTY',
  'WANTED',
  'SUSPICIOUS',
  'ACQUITTED',
  'INSUFFICIENT EVIDENCE',
  'RECORD SEALED',
]);

const SVG_NS = 'http://www.w3.org/2000/svg';

function sanitizeAvatarUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('https://')) return null;
  return trimmed;
}

export function getDeterministicPinStyle(handle: string): PinStyle {
  const rng = createRng(hashHandle(handle, 'pin-style'));
  const tiltDeg = Number((-2.8 + rng() * 5.6).toFixed(2));
  const pinColor = PIN_COLORS[Math.floor(rng() * PIN_COLORS.length)] ?? 'red';
  return { tiltDeg, pinColor };
}

export function createPinFromVerdict(
  verdict: VerdictReport,
  bundle: GitHubBundle,
  sourceOverride?: PinSource,
): OffenderPin {
  const key = normalizeHandle(verdict.handle);
  const source: PinSource =
    sourceOverride ?? (PRESET_SET.has(key) ? 'preset' : 'session');
  const sealed = verdict.verdict === 'RECORD SEALED' || isOptedOut(verdict.handle);
  const topCharge = verdict.charges[0];

  return {
    handle: verdict.handle,
    avatarUrl: sealed ? null : sanitizeAvatarUrl(bundle.user?.avatar_url),
    source,
    booked: true,
    caseNumber: verdict.caseNumber,
    verdict: verdict.verdict,
    bail: verdict.bail,
    topStatute: topCharge ? topCharge.label : verdict.alibi?.title,
    topStatuteId: topCharge?.statute,
    hint: sealed
      ? 'Record sealed by request'
      : (topCharge?.sting ?? verdict.verdictSting),
    pinnedAt: Date.now(),
  };
}

export function buildInitialPresetPins(now?: Date): OffenderPin[] {
  return PRESET_HANDLES.map((handle, index) => {
    const bundle = PRESETS[handle];
    const verdict = evaluateCharges(bundle, now);
    const pin = createPinFromVerdict(verdict, bundle, 'preset');
    pin.pinnedAt = index + 1;
    return pin;
  });
}

export function pinFromWantedSuspect(suspect: WantedSuspect): OffenderPin {
  return {
    handle: suspect.handle,
    avatarUrl: sanitizeAvatarUrl(suspect.avatarUrl),
    source: suspect.source,
    booked: false,
    hint: suspect.hint,
    eventType: suspect.eventType,
    pinnedAt: Date.now(),
  };
}

function getDefaultStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function loadSessionPins(storage: Storage | undefined = getDefaultStorage()): OffenderPin[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(PINBOARD_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const pins: OffenderPin[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const handle = typeof obj.handle === 'string' ? obj.handle.trim() : '';
      const key = normalizeHandle(handle);
      if (!key || PRESET_SET.has(key) || seen.has(key) || isOptedOut(handle)) {
        continue;
      }
      seen.add(key);
      const verdictVal =
        typeof obj.verdict === 'string' && VALID_VERDICTS.has(obj.verdict as VerdictKind)
          ? (obj.verdict as VerdictKind)
          : undefined;
      pins.push({
        handle,
        avatarUrl:
          verdictVal === 'RECORD SEALED' ? null : sanitizeAvatarUrl(obj.avatarUrl),
        source: 'session',
        booked: true,
        caseNumber: typeof obj.caseNumber === 'string' ? obj.caseNumber : undefined,
        verdict: verdictVal,
        bail: typeof obj.bail === 'string' ? obj.bail : undefined,
        topStatute: typeof obj.topStatute === 'string' ? obj.topStatute : undefined,
        topStatuteId:
          typeof obj.topStatuteId === 'string'
            ? (obj.topStatuteId as StatuteId)
            : undefined,
        hint:
          typeof obj.hint === 'string' && obj.hint.trim().length > 0
            ? obj.hint.trim()
            : 'Session dossier on file',
        pinnedAt:
          typeof obj.pinnedAt === 'number' && Number.isFinite(obj.pinnedAt)
            ? obj.pinnedAt
            : Date.now(),
      });
      if (pins.length >= MAX_SESSION_PINS) break;
    }
    return pins;
  } catch {
    return [];
  }
}

export function saveSessionPins(
  pins: readonly OffenderPin[],
  storage: Storage | undefined = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    const sessionOnly = pins
      .filter((p) => p.source === 'session' && p.booked && !PRESET_SET.has(normalizeHandle(p.handle)))
      .slice(0, MAX_SESSION_PINS);
    storage.setItem(PINBOARD_STORAGE_KEY, JSON.stringify(sessionOnly));
  } catch {
    // Storage quota or privacy mode: fail silently
  }
}

export interface YarnConnection {
  fromKey: string;
  toKey: string;
  reason: string;
}

export function computeYarnConnections(
  pins: readonly OffenderPin[],
  maxConnections = 8,
): YarnConnection[] {
  const byStatute = new Map<string, string[]>();
  const byVerdict = new Map<string, string[]>();

  for (const pin of pins) {
    const key = normalizeHandle(pin.handle);
    if (pin.topStatuteId) {
      const list = byStatute.get(pin.topStatuteId) ?? [];
      list.push(key);
      byStatute.set(pin.topStatuteId, list);
    } else if (pin.verdict === 'GUILTY' || pin.verdict === 'WANTED') {
      const list = byVerdict.get(pin.verdict) ?? [];
      list.push(key);
      byVerdict.set(pin.verdict, list);
    }
  }

  const edges: YarnConnection[] = [];
  const seenPairs = new Set<string>();

  const addPair = (a: string, b: string, reason: string) => {
    if (edges.length >= maxConnections || a === b) return;
    const pairKey = a < b ? `${a}::${b}` : `${b}::${a}`;
    if (seenPairs.has(pairKey)) return;
    seenPairs.add(pairKey);
    edges.push({ fromKey: a, toKey: b, reason });
  };

  for (const [statute, handles] of byStatute) {
    for (let i = 0; i + 1 < handles.length; i++) {
      const a = handles[i];
      const b = handles[i + 1];
      if (a && b) addPair(a, b, statute);
    }
  }

  for (const [verdict, handles] of byVerdict) {
    for (let i = 0; i + 1 < handles.length; i++) {
      const a = handles[i];
      const b = handles[i + 1];
      if (a && b) addPair(a, b, verdict);
    }
  }

  return edges;
}

function verdictStampColor(verdict: VerdictKind | undefined): string {
  if (!verdict) return '#2f4a7a';
  return STAMP_COLORS[verdict] ?? '#2a2a28';
}

function shortVerdictLabel(pin: OffenderPin): string {
  if (pin.verdict) {
    if (pin.verdict === 'INSUFFICIENT EVIDENCE') return 'INSUFFICIENT';
    if (pin.verdict === 'RECORD SEALED') return 'SEALED';
    return pin.verdict;
  }
  return pin.source === 'wire' ? 'LIVE LEAD' : 'COLD CASE';
}

function createSilhouetteSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 64 76');
  svg.setAttribute('class', 'mug-silhouette');
  svg.setAttribute('aria-hidden', 'true');

  const lines = [16, 32, 48];
  for (const y of lines) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', '0');
    line.setAttribute('x2', '64');
    line.setAttribute('y1', String(y));
    line.setAttribute('y2', String(y));
    line.setAttribute('stroke', 'rgba(23,21,15,0.22)');
    line.setAttribute('stroke-width', '1');
    svg.appendChild(line);
  }

  const body = document.createElementNS(SVG_NS, 'path');
  body.setAttribute('d', 'M10 74 C14 52, 24 48, 32 48 C40 48, 50 52, 54 74 Z');
  body.setAttribute('fill', '#17150f');
  svg.appendChild(body);

  const head = document.createElementNS(SVG_NS, 'ellipse');
  head.setAttribute('cx', '32');
  head.setAttribute('cy', '30');
  head.setAttribute('rx', '10');
  head.setAttribute('ry', '12');
  head.setAttribute('fill', '#2b2820');
  svg.appendChild(head);

  const brim = document.createElementNS(SVG_NS, 'rect');
  brim.setAttribute('x', '16');
  brim.setAttribute('y', '18');
  brim.setAttribute('width', '32');
  brim.setAttribute('height', '4');
  brim.setAttribute('rx', '1');
  brim.setAttribute('fill', '#17150f');
  svg.appendChild(brim);

  const crown = document.createElementNS(SVG_NS, 'path');
  crown.setAttribute('d', 'M22 18 L24 9 L40 9 L42 18 Z');
  crown.setAttribute('fill', '#17150f');
  svg.appendChild(crown);

  return svg;
}

function createMugThumb(pin: OffenderPin): HTMLElement {
  const frame = document.createElement('div');
  frame.className = 'mug-thumb';
  frame.appendChild(createSilhouetteSvg());

  if (pin.avatarUrl) {
    const img = document.createElement('img');
    img.src = pin.avatarUrl;
    img.alt = `@${pin.handle} mugshot`;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.addEventListener('load', () => {
      frame.classList.add('has-avatar');
    });
    img.addEventListener('error', () => {
      img.remove();
      frame.classList.remove('has-avatar');
    });
    frame.appendChild(img);
  }

  return frame;
}

function createPushpinEl(pinColor: PinColor): HTMLSpanElement {
  const tack = document.createElement('span');
  tack.className = `pushpin pin-${pinColor}`;
  tack.setAttribute('aria-hidden', 'true');
  return tack;
}

let cachedDisplayTransitionSupport: boolean | undefined;
function canTransitionDisplay(): boolean {
  if (cachedDisplayTransitionSupport !== undefined) {
    return cachedDisplayTransitionSupport;
  }
  if (
    typeof window === 'undefined' ||
    !window.CSS?.supports?.('transition-behavior', 'allow-discrete') ||
    !document.body
  ) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText =
    'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  cachedDisplayTransitionSupport = getComputedStyle(probe).display === 'block';
  probe.remove();
  return cachedDisplayTransitionSupport;
}

function supportsTopLayerExit(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.CSS?.supports?.('overlay', 'auto')) &&
    canTransitionDisplay()
  );
}

async function closeTopLayerDialog(dialog: HTMLDialogElement): Promise<void> {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const animations =
      typeof dialog.getAnimations === 'function'
        ? dialog.getAnimations({ subtree: true })
        : [];
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((resolve) => setTimeout(resolve, 400)),
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  if (dialog.open) {
    dialog.close();
  }
}

export function initPinBoard(
  options: PinBoardControllerOptions,
): PinBoardController {
  const { deckMountEl, dialogEl, onSelectHandle, onStatus } = options;

  const presetPins = buildInitialPresetPins();
  const sessionPins = loadSessionPins();
  let pins: OffenderPin[] = [...sessionPins, ...presetPins];
  let leads: OffenderPin[] = getCuratedSuspects(
    new Set(pins.map((p) => normalizeHandle(p.handle))),
  ).map(pinFromWantedSuspect);
  let liveWireLoaded = false;
  let liveWireLoading = false;
  let liveWireCount = 0;

  let activeHandleKey: string | null = null;
  let deckIndex = 0;
  let activeFilter: BoardFilter = 'all';
  let dealCounter = 0;
  let yarnRafId = 0;

  const mobileQuery =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 760px)')
      : null;
  let isMobileLayout = mobileQuery?.matches ?? false;

  // Build rail deck shell
  deckMountEl.replaceChildren();
  deckMountEl.className = 'pin-deck';

  const deckHeader = document.createElement('div');
  deckHeader.className = 'pin-deck-head';

  const deckTitle = document.createElement('h3');
  deckTitle.textContent = 'KNOWN OFFENDERS';

  const deckCount = document.createElement('span');
  deckCount.className = 'pin-deck-count';

  deckHeader.append(deckTitle, deckCount);

  const deckStage = document.createElement('div');
  deckStage.className = 'deck-stage';

  const backCard1 = document.createElement('div');
  backCard1.className = 'deck-back deck-back-1';
  backCard1.setAttribute('aria-hidden', 'true');

  const backCard2 = document.createElement('div');
  backCard2.className = 'deck-back deck-back-2';
  backCard2.setAttribute('aria-hidden', 'true');

  const deckList = document.createElement('ul');
  deckList.className = 'deck-list';
  deckList.setAttribute('aria-label', 'Known offenders deck');

  deckStage.append(backCard1, backCard2, deckList);

  const deckControls = document.createElement('div');
  deckControls.className = 'deck-controls';

  const navRow = document.createElement('div');
  navRow.className = 'deck-nav';

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'deck-nav-btn';
  prevBtn.setAttribute('aria-label', 'Previous suspect card');
  prevBtn.textContent = '◂';

  const posLabel = document.createElement('span');
  posLabel.className = 'deck-pos';

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'deck-nav-btn';
  nextBtn.setAttribute('aria-label', 'Next suspect card');
  nextBtn.textContent = '▸';

  navRow.append(prevBtn, posLabel, nextBtn);

  const actionRow = document.createElement('div');
  actionRow.className = 'deck-actions';

  const coldCaseBtn = document.createElement('button');
  coldCaseBtn.type = 'button';
  coldCaseBtn.id = 'btn-cold-case';
  coldCaseBtn.className = 'deck-action-btn is-cold';
  coldCaseBtn.textContent = 'COLD CASE';

  const openBoardBtn = document.createElement('button');
  openBoardBtn.type = 'button';
  openBoardBtn.id = 'btn-open-board';
  openBoardBtn.className = 'deck-action-btn is-board';
  openBoardBtn.textContent = 'PIN BOARD';

  actionRow.append(coldCaseBtn, openBoardBtn);
  deckControls.append(navRow, actionRow);
  deckMountEl.append(deckHeader, deckStage, deckControls);

  // Build modal pin board shell
  dialogEl.replaceChildren();

  const boardShell = document.createElement('div');
  boardShell.className = 'pinboard-shell';

  const boardHeader = document.createElement('header');
  boardHeader.className = 'pinboard-header';

  const boardTitleWrap = document.createElement('div');
  boardTitleWrap.className = 'pinboard-title-wrap';

  const boardTitle = document.createElement('h1');
  boardTitle.id = 'pinboard-title';
  boardTitle.textContent = 'EVIDENCE PIN BOARD';

  const boardSub = document.createElement('p');
  boardSub.className = 'pinboard-sub';

  boardTitleWrap.append(boardTitle, boardSub);

  const boardTopBtns = document.createElement('div');
  boardTopBtns.className = 'pinboard-top-btns';

  const boardColdBtn = document.createElement('button');
  boardColdBtn.type = 'button';
  boardColdBtn.className = 'board-slip-btn is-cold';
  boardColdBtn.textContent = 'DEAL COLD CASE';

  const boardWireBtn = document.createElement('button');
  boardWireBtn.type = 'button';
  boardWireBtn.className = 'board-slip-btn';
  boardWireBtn.textContent = 'REFRESH WIRE';

  const boardClearBtn = document.createElement('button');
  boardClearBtn.type = 'button';
  boardClearBtn.className = 'board-slip-btn is-danger';
  boardClearBtn.textContent = 'CLEAR LOG';

  const boardCloseBtn = document.createElement('button');
  boardCloseBtn.type = 'button';
  boardCloseBtn.className = 'board-slip-btn is-close';
  boardCloseBtn.textContent = 'CLOSE';
  boardCloseBtn.setAttribute('autofocus', '');

  boardTopBtns.append(boardColdBtn, boardWireBtn, boardClearBtn, boardCloseBtn);
  boardHeader.append(boardTitleWrap, boardTopBtns);

  const filterBar = document.createElement('div');
  filterBar.className = 'pinboard-filters';
  filterBar.setAttribute('role', 'group');
  filterBar.setAttribute('aria-label', 'Filter evidence board');

  const filterMeta: Array<{ id: BoardFilter; label: string }> = [
    { id: 'all', label: 'ALL FILES' },
    { id: 'booked', label: 'BOOKED' },
    { id: 'flagged', label: 'GUILTY / WANTED' },
    { id: 'wire', label: 'LIVE WIRE' },
  ];

  const filterButtons = new Map<BoardFilter, HTMLButtonElement>();
  for (const f of filterMeta) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'board-filter-btn';
    btn.textContent = f.label;
    btn.setAttribute('aria-pressed', String(f.id === activeFilter));
    btn.addEventListener('click', () => {
      activeFilter = f.id;
      sfx.pin();
      renderBoardGrid();
    });
    filterButtons.set(f.id, btn);
    filterBar.appendChild(btn);
  }

  const corkStage = document.createElement('div');
  corkStage.className = 'corkboard-stage';

  const yarnSvg = document.createElementNS(SVG_NS, 'svg');
  yarnSvg.setAttribute('class', 'board-yarn');
  yarnSvg.setAttribute('aria-hidden', 'true');

  const boardGrid = document.createElement('ul');
  boardGrid.className = 'board-grid';
  boardGrid.setAttribute('aria-label', 'Pinned suspect dossiers');

  const boardEmpty = document.createElement('p');
  boardEmpty.className = 'board-empty';
  boardEmpty.hidden = true;

  corkStage.append(yarnSvg, boardGrid, boardEmpty);
  boardShell.append(boardHeader, filterBar, corkStage);
  dialogEl.appendChild(boardShell);

  function getKnownHandleSet(): Set<string> {
    const set = new Set<string>();
    for (const p of pins) set.add(normalizeHandle(p.handle));
    return set;
  }

  async function ensureLiveWire(forceRefresh = false): Promise<void> {
    if (liveWireLoading) return;
    if (liveWireLoaded && !forceRefresh) return;
    liveWireLoading = true;
    boardWireBtn.disabled = true;
    boardWireBtn.textContent = 'SCANNING...';
    try {
      const url = forceRefresh ? '/api/wanted?refresh=1' : '/api/wanted';
      const res = await fetch(url);
      if (res.ok) {
        const data = (await res.json()) as WantedResponsePayload;
        if (Array.isArray(data.suspects)) {
          const bookedKeys = getKnownHandleSet();
          const nextLeads: OffenderPin[] = [];
          const seen = new Set<string>();
          for (const s of data.suspects) {
            const key = normalizeHandle(s.handle);
            if (!key || seen.has(key) || bookedKeys.has(key) || isOptedOut(s.handle)) {
              continue;
            }
            seen.add(key);
            nextLeads.push(pinFromWantedSuspect(s));
          }
          leads = nextLeads;
          liveWireCount = Number(data.liveCount ?? 0);
          liveWireLoaded = true;
        }
      }
    } catch {
      // Keep curated fallback leads silently
    } finally {
      liveWireLoading = false;
      boardWireBtn.disabled = false;
      boardWireBtn.textContent = 'REFRESH WIRE';
      updateBoardSubtitle();
      if (dialogEl.open) {
        renderBoardGrid();
      }
    }
  }

  function updateBoardSubtitle(): void {
    const bookedCount = pins.length;
    const wireText =
      liveWireCount > 0
        ? `${liveWireCount} LIVE WIRE LEADS`
        : `${leads.length} COLD LEADS`;
    boardSub.textContent = `${bookedCount} PINNED DOSSIERS · ${wireText}`;
    const hasSession = pins.some((p) => p.source === 'session');
    boardClearBtn.hidden = !hasSession;
  }

  function createRailCardElement(pin: OffenderPin, isFront: boolean): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'deck-item';
    if (!isMobileLayout && !isFront) {
      li.hidden = true;
    }

    const style = getDeterministicPinStyle(pin.handle);
    const key = normalizeHandle(pin.handle);
    const isActive = activeHandleKey !== null && activeHandleKey === key;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'deck-card';
    if (isActive) btn.classList.add('is-active');
    if (isFront) btn.classList.add('is-front');
    btn.style.setProperty('--pin-tilt', `${style.tiltDeg}deg`);
    btn.style.setProperty('--stamp-color', verdictStampColor(pin.verdict));

    btn.appendChild(createPushpinEl(style.pinColor));

    const topRow = document.createElement('div');
    topRow.className = 'deck-card-top';
    topRow.appendChild(createMugThumb(pin));

    const meta = document.createElement('div');
    meta.className = 'deck-card-meta';

    const handleEl = document.createElement('span');
    handleEl.className = 'deck-handle';
    handleEl.textContent = `@${pin.handle}`;

    const stampRow = document.createElement('div');
    stampRow.className = 'deck-stamp-row';

    const stampEl = document.createElement('span');
    stampEl.className = 'mini-verdict';
    stampEl.textContent = shortVerdictLabel(pin);
    stampRow.appendChild(stampEl);

    if (isActive) {
      const deskTag = document.createElement('span');
      deskTag.className = 'on-desk-tag';
      deskTag.textContent = 'ON DESK';
      stampRow.appendChild(deskTag);
    }

    const caseLine = document.createElement('span');
    caseLine.className = 'deck-case-line';
    caseLine.textContent = pin.caseNumber
      ? `${pin.caseNumber} · ${pin.bail ?? '$0'}`
      : 'UNBOOKED LEAD';

    meta.append(handleEl, stampRow, caseLine);
    topRow.appendChild(meta);

    const noteEl = document.createElement('span');
    noteEl.className = 'deck-note';
    noteEl.textContent = pin.hint;

    btn.append(topRow, noteEl);

    btn.addEventListener('click', () => {
      sfx.pin();
      onSelectHandle(pin.handle);
    });

    li.appendChild(btn);
    return li;
  }

  function renderRailDeck(animateDeal = false): void {
    if (pins.length === 0) return;
    if (deckIndex >= pins.length) deckIndex = 0;
    if (deckIndex < 0) deckIndex = pins.length - 1;

    deckCount.textContent = String(pins.length);
    posLabel.textContent = `${deckIndex + 1} / ${pins.length}`;
    openBoardBtn.textContent = `BOARD (${pins.length + leads.length})`;

    deckList.replaceChildren();
    pins.forEach((pin, idx) => {
      const li = createRailCardElement(pin, idx === deckIndex);
      if (animateDeal && idx === deckIndex) {
        li.classList.add('is-dealing');
      }
      deckList.appendChild(li);
    });
  }

  function getFilteredItems(): OffenderPin[] {
    if (activeFilter === 'booked') return [...pins];
    if (activeFilter === 'flagged') {
      return pins.filter(
        (p) => p.verdict === 'GUILTY' || p.verdict === 'WANTED' || p.verdict === 'SUSPICIOUS',
      );
    }
    if (activeFilter === 'wire') return [...leads];
    return [...pins, ...leads.slice(0, 8)];
  }

  function scheduleYarnRedraw(): void {
    if (yarnRafId) cancelAnimationFrame(yarnRafId);
    yarnRafId = requestAnimationFrame(() => {
      yarnRafId = 0;
      drawBoardYarn();
    });
  }

  function drawBoardYarn(): void {
    if (!dialogEl.open) return;
    const stageRect = corkStage.getBoundingClientRect();
    const w = Math.max(1, Math.round(corkStage.scrollWidth));
    const h = Math.max(1, Math.round(corkStage.scrollHeight));
    yarnSvg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    yarnSvg.setAttribute('width', String(w));
    yarnSvg.setAttribute('height', String(h));
    yarnSvg.replaceChildren();

    const items = getFilteredItems();
    const connections = computeYarnConnections(items);
    if (connections.length === 0) return;

    const pinAnchors = new Map<string, { x: number; y: number }>();
    const cardEls = boardGrid.querySelectorAll<HTMLElement>('[data-pin-key]');
    for (const card of cardEls) {
      const key = card.dataset.pinKey;
      if (!key) continue;
      const tack = card.querySelector<HTMLElement>('.pushpin') ?? card;
      const rect = tack.getBoundingClientRect();
      pinAnchors.set(key, {
        x: rect.left - stageRect.left + corkStage.scrollLeft + rect.width / 2,
        y: rect.top - stageRect.top + corkStage.scrollTop + rect.height / 2,
      });
    }

    const connectedKeys = new Set<string>();
    for (const conn of connections) {
      const a = pinAnchors.get(conn.fromKey);
      const b = pinAnchors.get(conn.toKey);
      if (!a || !b) continue;
      connectedKeys.add(conn.fromKey);
      connectedKeys.add(conn.toKey);

      const midX = (a.x + b.x) / 2;
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const sameRow = Math.abs(b.y - a.y) < 30;
      const midY = sameRow
        ? Math.max(4, (a.y + b.y) / 2 - Math.min(20, Math.max(10, dist * 0.08)))
        : (a.y + b.y) / 2 + Math.min(44, Math.max(16, dist * 0.12));

      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute(
        'd',
        `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${midX.toFixed(1)} ${midY.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`,
      );
      path.setAttribute('class', 'yarn-thread');
      yarnSvg.appendChild(path);
    }

    for (const key of connectedKeys) {
      const pt = pinAnchors.get(key);
      if (!pt) continue;
      const knot = document.createElementNS(SVG_NS, 'circle');
      knot.setAttribute('cx', pt.x.toFixed(1));
      knot.setAttribute('cy', pt.y.toFixed(1));
      knot.setAttribute('r', '2.3');
      knot.setAttribute('class', 'yarn-knot');
      yarnSvg.appendChild(knot);
    }
  }

  function renderBoardGrid(): void {
    updateBoardSubtitle();
    for (const [id, btn] of filterButtons) {
      btn.setAttribute('aria-pressed', String(id === activeFilter));
    }

    const items = getFilteredItems();
    boardGrid.replaceChildren();

    if (items.length === 0) {
      boardEmpty.hidden = false;
      boardEmpty.textContent =
        activeFilter === 'flagged'
          ? 'No flagged GUILTY/WANTED dossiers match yet. Book more suspects!'
          : 'No suspects in this filter right now.';
      yarnSvg.replaceChildren();
      return;
    }
    boardEmpty.hidden = true;

    for (const pin of items) {
      const li = document.createElement('li');
      li.className = 'board-item';
      const key = normalizeHandle(pin.handle);
      li.dataset.pinKey = key;

      const style = getDeterministicPinStyle(pin.handle);
      const isActive = activeHandleKey !== null && activeHandleKey === key;

      const cardBtn = document.createElement('button');
      cardBtn.type = 'button';
      cardBtn.className = 'pin-polaroid';
      if (isActive) cardBtn.classList.add('is-active');
      if (!pin.booked) cardBtn.classList.add('is-lead');
      cardBtn.style.setProperty('--pin-tilt', `${style.tiltDeg}deg`);
      cardBtn.style.setProperty('--stamp-color', verdictStampColor(pin.verdict));

      cardBtn.appendChild(createPushpinEl(style.pinColor));

      const photoWrap = document.createElement('div');
      photoWrap.className = 'polaroid-photo';
      const tapeSliver = document.createElement('span');
      tapeSliver.className = 'polaroid-tape';
      tapeSliver.setAttribute('aria-hidden', 'true');
      photoWrap.append(tapeSliver, createMugThumb(pin));

      const stamp = document.createElement('span');
      stamp.className = 'polaroid-stamp';
      stamp.textContent = shortVerdictLabel(pin);
      photoWrap.appendChild(stamp);

      const caption = document.createElement('div');
      caption.className = 'polaroid-caption';

      const handleEl = document.createElement('span');
      handleEl.className = 'polaroid-handle';
      handleEl.textContent = `@${pin.handle}`;

      const metaLine = document.createElement('span');
      metaLine.className = 'polaroid-meta';
      if (pin.booked && pin.caseNumber) {
        metaLine.textContent = `${pin.caseNumber} · BAIL ${pin.bail ?? '$0'}`;
      } else {
        metaLine.textContent =
          pin.source === 'wire' ? 'LIVE GITHUB WIRE' : 'CURATED LEAD';
      }

      const clue = document.createElement('span');
      clue.className = 'polaroid-clue';
      clue.textContent = pin.hint;

      caption.append(handleEl, metaLine, clue);
      if (isActive) {
        const badge = document.createElement('span');
        badge.className = 'on-desk-tag is-polaroid';
        badge.textContent = 'ON DESK';
        photoWrap.appendChild(badge);
      }

      cardBtn.appendChild(photoWrap);
      cardBtn.appendChild(caption);

      cardBtn.addEventListener('click', () => {
        sfx.pin();
        void closeTopLayerDialog(dialogEl);
        onSelectHandle(pin.handle);
      });

      li.appendChild(cardBtn);

      if (pin.source === 'session') {
        const unpinBtn = document.createElement('button');
        unpinBtn.type = 'button';
        unpinBtn.className = 'pin-unpin-btn';
        unpinBtn.setAttribute('aria-label', `Unpin @${pin.handle} from board`);
        unpinBtn.textContent = '×';
        unpinBtn.addEventListener('click', () => {
          sfx.pin();
          pins = pins.filter((p) => normalizeHandle(p.handle) !== key);
          saveSessionPins(pins);
          if (deckIndex >= pins.length) deckIndex = Math.max(0, pins.length - 1);
          renderRailDeck();
          renderBoardGrid();
          onStatus?.(`Unpinned @${pin.handle} from board.`);
        });
        li.appendChild(unpinBtn);
      }

      boardGrid.appendChild(li);
    }

    scheduleYarnRedraw();
  }

  function stepDeck(delta: number): void {
    if (pins.length === 0) return;
    deckIndex = (deckIndex + delta + pins.length) % pins.length;
    sfx.pin();
    renderRailDeck(true);
  }

  function pickColdCaseCandidate(): OffenderPin | null {
    const candidates: OffenderPin[] = [];
    const seen = new Set<string>();

    // Prefer fresh unbooked live wire + curated leads first
    for (const lead of leads) {
      const key = normalizeHandle(lead.handle);
      if (key === activeHandleKey || seen.has(key)) continue;
      seen.add(key);
      candidates.push(lead);
    }

    // Fallback to curated pool if leads were cleared
    if (candidates.length === 0) {
      for (const s of getCuratedSuspects()) {
        const key = normalizeHandle(s.handle);
        if (key === activeHandleKey || seen.has(key)) continue;
        seen.add(key);
        candidates.push(pinFromWantedSuspect(s));
      }
    }

    // Fallback to other pinned suspects
    if (candidates.length === 0) {
      for (const p of pins) {
        const key = normalizeHandle(p.handle);
        if (key === activeHandleKey || seen.has(key)) continue;
        seen.add(key);
        candidates.push(p);
      }
    }

    if (candidates.length === 0) return null;
    // Pick from live wire items first when available, rotating/randomizing across them
    const wireOnes = candidates.filter((c) => c.source === 'wire');
    const pool = wireOnes.length > 0 && dealCounter % 2 === 0 ? wireOnes : candidates;
    dealCounter++;
    const idx = Math.floor(Math.random() * pool.length);
    return pool[idx] ?? pool[0] ?? null;
  }

  async function dealColdCase(): Promise<void> {
    coldCaseBtn.disabled = true;
    boardColdBtn.disabled = true;
    sfx.pin();

    if (!liveWireLoaded) {
      await ensureLiveWire(false);
    }

    const picked = pickColdCaseCandidate();
    coldCaseBtn.disabled = false;
    boardColdBtn.disabled = false;

    if (!picked) {
      onStatus?.('No cold cases left on the wire right now.');
      return;
    }

    // Show the dealt card at the front of the deck immediately while booking loads
    const key = normalizeHandle(picked.handle);
    const existingIdx = pins.findIndex((p) => normalizeHandle(p.handle) === key);
    if (existingIdx >= 0) {
      deckIndex = existingIdx;
    } else {
      pins = [picked, ...pins];
      leads = leads.filter((l) => normalizeHandle(l.handle) !== key);
      deckIndex = 0;
    }
    renderRailDeck(true);
    if (dialogEl.open) {
      void closeTopLayerDialog(dialogEl);
    }
    onSelectHandle(picked.handle);
  }

  function openBoard(): void {
    sfx.pin();
    renderBoardGrid();
    if (!dialogEl.open) {
      dialogEl.showModal();
    }
    void ensureLiveWire(false);
    scheduleYarnRedraw();
  }

  // Event wiring
  prevBtn.addEventListener('click', () => stepDeck(-1));
  nextBtn.addEventListener('click', () => stepDeck(1));
  coldCaseBtn.addEventListener('click', () => void dealColdCase());
  boardColdBtn.addEventListener('click', () => void dealColdCase());
  openBoardBtn.addEventListener('click', () => openBoard());
  boardWireBtn.addEventListener('click', () => {
    sfx.pin();
    void ensureLiveWire(true);
  });
  boardClearBtn.addEventListener('click', () => {
    sfx.pin();
    pins = pins.filter((p) => p.source === 'preset');
    saveSessionPins(pins);
    deckIndex = 0;
    renderRailDeck();
    renderBoardGrid();
    onStatus?.('Cleared session suspects from the pin board.');
  });
  boardCloseBtn.addEventListener('click', () => {
    void closeTopLayerDialog(dialogEl);
  });

  dialogEl.addEventListener('cancel', (event) => {
    event.preventDefault();
    void closeTopLayerDialog(dialogEl);
  });

  // Fallback for browsers without native dialog `closedby="any"` support (e.g. Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outsideDialog = (e: PointerEvent) => {
      const r = dialogEl.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    let pressedOutside = false;
    dialogEl.addEventListener('pointerdown', (e) => {
      pressedOutside = outsideDialog(e);
    });
    dialogEl.addEventListener('pointerup', (e) => {
      if (pressedOutside && outsideDialog(e)) {
        void closeTopLayerDialog(dialogEl);
      }
      pressedOutside = false;
    });
  }

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (dialogEl.open) scheduleYarnRedraw();
    });
    ro.observe(corkStage);
  }

  mobileQuery?.addEventListener('change', (e) => {
    isMobileLayout = e.matches;
    renderRailDeck();
  });

  renderRailDeck();

  return {
    recordBooked(verdict: VerdictReport, bundle: GitHubBundle): void {
      const key = normalizeHandle(verdict.handle);
      if (!key) return;
      activeHandleKey = key;

      const existingIdx = pins.findIndex((p) => normalizeHandle(p.handle) === key);
      const source: PinSource = PRESET_SET.has(key) ? 'preset' : 'session';
      const updatedPin = createPinFromVerdict(verdict, bundle, source);

      if (existingIdx >= 0) {
        const next = [...pins];
        next[existingIdx] = updatedPin;
        pins = next;
        deckIndex = existingIdx;
      } else {
        pins = [updatedPin, ...pins.filter((p) => p.booked)].slice(
          0,
          MAX_SESSION_PINS + PRESET_HANDLES.length,
        );
        deckIndex = 0;
      }

      leads = leads.filter((l) => normalizeHandle(l.handle) !== key);
      saveSessionPins(pins);
      renderRailDeck();
      if (dialogEl.open) {
        renderBoardGrid();
      }
    },
    setActiveHandle(handle: string | null): void {
      activeHandleKey = handle ? normalizeHandle(handle) : null;
      if (!handle) {
        pins = pins.filter((p) => p.booked);
      }
      renderRailDeck();
      if (dialogEl.open) {
        renderBoardGrid();
      }
    },
    openBoard,
    dealColdCase: () => {
      void dealColdCase();
    },
  };
}
