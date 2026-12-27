import { z } from 'zod';

const defineChannel = <Request extends z.ZodType, Response extends z.ZodType>(name: string, request: Request, response: Response) => ({
  name,
  request,
  response,
});

export const ALBUM_REVIEW_PAGE_SIZE = 24;
const id = z.string().min(1).max(200);
const scope = z.object({ libraryId: id, epoch: z.number().int().nonnegative() });
const photoIds = z.array(id).min(1).max(ALBUM_REVIEW_PAGE_SIZE);
const reason = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('album-tag'), tag: z.string() }),
  z.object({ kind: z.literal('member-tag'), tag: z.string(), count: z.number().int().positive() }),
  z.object({ kind: z.literal('capture'), place: z.string(), count: z.number().int().positive() }),
]);
const match = z.object({ albumId: id, name: z.string(), path: z.array(z.string()), reason });
const result = z.object({ photoId: id, fileName: z.string(), matches: z.array(match).max(2) });

export type AlbumRecommendation = z.output<typeof match>;
export type AlbumRecommendationReason = z.output<typeof reason>;
export type AlbumRecommendationResult = z.output<typeof result>;
export type AlbumRecommendationScope = z.output<typeof scope>;

export const albumRecommendationChannels = {
  albumRecommendations: defineChannel(
    'album:recommendations',
    z.object({ libraryId: id, photoIds, scope: scope.optional() }),
    z.object({ scope: scope.nullable(), results: z.array(result).max(ALBUM_REVIEW_PAGE_SIZE) }),
  ),
  albumRecommendationAdd: defineChannel(
    'album:recommendation-add',
    z.object({ scope, albumId: id, name: z.string(), photoIds, mode: z.enum(['inspector', 'review']) }),
    z.object({ added: z.number().int().nonnegative(), skipped: z.number().int().nonnegative(), undoId: id.nullable() }),
  ),
  albumRecommendationDismiss: defineChannel(
    'album:recommendation-dismiss',
    z.object({ scope, photoId: id, albumId: id, dismissed: z.boolean() }),
    z.object({ changed: z.boolean() }),
  ),
  albumRecommendationUndo: defineChannel(
    'album:recommendation-undo',
    z.object({ scope, recordId: id }),
    z.object({ applied: z.boolean() }),
  ),
} as const;
