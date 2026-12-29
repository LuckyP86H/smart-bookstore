// Plain words for the matcher's evidence. The band names come from
// public.pathb_bands (supabase) and authorVerdict (worker/src/db/pathb.ts).

export type Verdict = 'agrees' | 'close' | 'differs' | 'missing';

export interface Evidence {
  field: string;
  band: string;
  verdict: Verdict;
}

const VERDICTS: Record<string, Verdict> = {
  agree: 'agrees',
  exact: 'agrees',
  high: 'agrees',
  same: 'agrees',
  alias: 'close',
  mid: 'close',
  near: 'close',
  overlap: 'close',
  partial: 'close',
  conflict: 'differs',
  disagree: 'differs',
  disjoint: 'differs',
  distant: 'differs',
  far: 'differs',
  low: 'differs',
  none: 'differs',
};

export const VERDICT_LABELS: [Verdict, string][] = [
  ['agrees', 'Agrees'],
  ['close', 'Close'],
  ['differs', 'Differs'],
  ['missing', 'Not recorded'],
];

/** The band itself is always kept, so nothing is hidden by the grouping. */
export const toEvidence = (bands: [field: string, band: string | undefined][]): Evidence[] =>
  bands.map(([field, band]) => ({
    field,
    band: band || 'missing',
    verdict: VERDICTS[band ?? ''] ?? 'missing',
  }));

export const plainWords = (code: string): string => code.replace(/_/g, ' ');

export const vetoText = (vetoes: string[] | undefined): string => (vetoes ?? []).map(plainWords).join(', ');
