import { isOptedOut } from '../optout.js';

export type SuspectSource = 'wire' | 'curated';

export interface WantedSuspect {
  handle: string;
  avatarUrl: string | null;
  source: SuspectSource;
  hint: string;
  eventType?: string;
  repo?: string;
  seenAt?: string;
}

export interface WantedResponsePayload {
  fetchedAt: string;
  liveCount: number;
  suspects: WantedSuspect[];
}

export const CURATED_HANDLES: readonly { handle: string; hint: string }[] = [
  { handle: 'antfu', hint: 'Prolific ecosystem maintainer' },
  { handle: 'mrdoob', hint: 'Graphics & shader suspect' },
  { handle: 'yyx990803', hint: 'Framework architect on file' },
  { handle: 'tj', hint: 'Serial package publisher' },
  { handle: 'Rich-Harris', hint: 'Compiler & bundler person of interest' },
  { handle: 'rauchg', hint: 'Deployment regular' },
  { handle: 'mitchellh', hint: 'Infrastructure & terminal veteran' },
  { handle: 'dtolnay', hint: 'Rust macro & crate mastermind' },
  { handle: 'BurntSushi', hint: 'CLI & regex enforcer' },
  { handle: 'tpope', hint: 'Plugin & dotfile repeat offender' },
  { handle: 'shadcn', hint: 'Component library suspect' },
  { handle: 'kentcdodds', hint: 'Testing & react circuit regular' },
  { handle: 'wesbos', hint: 'Midnight repo tinkerer' },
  { handle: 'jaredpalmer', hint: 'Monorepo tooling suspect' },
  { handle: 'geohot', hint: 'Low-level kernel & ML maverick' },
  { handle: 'vercel', hint: 'Corporate entity on watch' },
  { handle: 'rust-lang', hint: 'Systems guild under review' },
  { handle: 'denoland', hint: 'Runtime syndicate dossier' },
  { handle: 'sveltejs', hint: 'Compiler collective on file' },
  { handle: 'dependabot[bot]', hint: 'Automated PR accomplice' },
];

export function getCuratedSuspects(
  excludeHandles: ReadonlySet<string> = new Set(),
): WantedSuspect[] {
  const results: WantedSuspect[] = [];
  for (const item of CURATED_HANDLES) {
    const key = item.handle.toLowerCase();
    if (excludeHandles.has(key) || isOptedOut(item.handle)) continue;
    results.push({
      handle: item.handle,
      avatarUrl: item.handle.endsWith('[bot]')
        ? null
        : `https://github.com/${encodeURIComponent(item.handle)}.png?size=120`,
      source: 'curated',
      hint: item.hint,
    });
  }
  return results;
}
