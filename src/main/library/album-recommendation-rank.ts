import type { AlbumRecommendationReason } from '../../shared/ipc/album-recommendation-channels.js';

export interface AlbumEvidence {
  readonly id: string;
  readonly size: number;
  readonly explicitTags: readonly string[];
  readonly memberTags: ReadonlyMap<string, number>;
  readonly capture: { readonly place: string; readonly count: number } | null;
}

export function rankAlbumRecommendations(
  evidence: readonly AlbumEvidence[],
): readonly { readonly id: string; readonly reason: AlbumRecommendationReason }[] {
  const ranked = evidence.flatMap((album) => {
    const signals: { score: number; reason: AlbumRecommendationReason }[] = [];
    // Large general-purpose albums need a larger cluster of distinct originals.
    const support = Math.max(2, Math.ceil(album.size / 8));
    for (const tag of album.explicitTags) signals.push({ score: 8, reason: { kind: 'album-tag', tag } });
    for (const [tag, count] of album.memberTags) {
      if (count >= support) signals.push({ score: 5 + Math.min(count, 5), reason: { kind: 'member-tag', tag, count } });
    }
    if (album.capture !== null && album.capture.count >= support) {
      const { place, count } = album.capture;
      signals.push({ score: 4 + Math.min(count, 5), reason: { kind: 'capture', place, count } });
    }
    signals.sort((left, right) => right.score - left.score);
    const best = signals[0];
    if (best === undefined) return [];
    // Several signals modestly strengthen a match without equating score to probability.
    return [{ id: album.id, reason: best.reason, score: best.score + Math.min(2, (signals.length - 1) * 0.5) }];
  });
  ranked.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : 1));
  const first = ranked[0];
  const second = ranked[1];
  if (first === undefined || (second !== undefined && first.score - second.score < 1.5)) return [];
  const third = ranked[2];
  const matches = second !== undefined && (third === undefined || second.score - third.score >= 1.5) ? [first, second] : [first];
  return matches.map(({ id, reason }) => ({ id, reason }));
}
