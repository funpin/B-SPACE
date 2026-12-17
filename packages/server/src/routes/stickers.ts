import type { FastifyInstance } from 'fastify';
import { and, count, desc, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_PERSONAL_STICKERS, MAX_STICKER_BYTES, MAX_STICKER_NAME_LENGTH, STICKER_ID_PATTERN, STICKER_PREFIX,
  STICKER_UPLOADS_PER_MINUTE, normalizeStickerName, type PersonalSticker,
} from '@backspace/shared/src/stickers.js';
import { getDb, schema } from '../db/index.js';
import { authenticate } from '../utils/auth.js';
import { getOurOrigin } from '../utils/federationAuth.js';
import { stickerAssetPath as assetPath } from '../utils/stickerAssets.js';
import { sendError } from '../utils/httpErrors.js';
import { createFixedWindowLimit } from '../utils/fixedWindowLimit.js';

const tokenFor = (id: string) => `${STICKER_PREFIX}${getOurOrigin()}/api/stickers/assets/${id}.webp`;
const MAX_STICKER_MB = MAX_STICKER_BYTES / (1024 * 1024);
const nameSchema = { type: 'string', minLength: 1, maxLength: MAX_STICKER_NAME_LENGTH } as const;
const idParamsSchema = {
  type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: STICKER_ID_PATTERN.source } },
} as const;
/** Stored stickers fit this box; the largest place one is shown is a 240 px message row. */
const MAX_STICKER_DIMENSION = 512;
/** Bound decoded pixels of a single frame (4096 × 4096) against decompression bombs. */
const MAX_FRAME_PIXELS = 16_777_216;
/**
 * Bound decoded pixels across all frames of an animation. libvips stacks
 * frames vertically into one image, so a normal 2-second animated WebP/GIF
 * easily exceeds MAX_FRAME_PIXELS; 268 MP matches sharp's default pixel cap.
 */
const MAX_DECODED_PIXELS = 268_402_689;
/** WebP quality tiers tried in order so re-encoding a compressed animation does not inflate past the byte cap. */
const WEBP_QUALITIES = [80, 65, 50, 35] as const;

/**
 * Uploads per account (the row id on this instance, so each federated account
 * counts on its own). Every upload is a full decode and re-encode, so the
 * budget is per account and not only the per-address HTTP limit.
 */
const uploadLimit = createFixedWindowLimit({ max: STICKER_UPLOADS_PER_MINUTE, windowMs: 60_000 });

/** Tests only: forget every account's upload window. */
export function _resetStickerUploadLimit(): void {
  uploadLimit.reset();
}

/** Thrown by `encodeSticker` for bytes that are not an accepted image. */
export class StickerImageError extends Error {
  constructor() {
    super('Not an accepted sticker image');
    this.name = 'StickerImageError';
  }
}

function collectionSize(userId: string): number {
  return getDb().select({ count: count() }).from(schema.personalStickers)
    .where(eq(schema.personalStickers.userId, userId)).get()?.count ?? 0;
}

/**
 * Add an asset to a collection, or return the entry that is already there.
 * Null when the collection is full. Synchronous from the size check to the
 * insert, so two requests from one account cannot both take the last place.
 */
function collectSticker(input: { userId: string; id: string; name: string }): PersonalSticker | null {
  const db = getDb();
  const existing = () => db.select().from(schema.personalStickers).where(and(
    eq(schema.personalStickers.userId, input.userId), eq(schema.personalStickers.stickerId, input.id),
  )).get();
  const found = existing();
  if (found) return { id: input.id, name: found.name, token: tokenFor(input.id) };
  if (collectionSize(input.userId) >= MAX_PERSONAL_STICKERS) return null;
  db.insert(schema.personalStickers).values({
    userId: input.userId, stickerId: input.id, name: input.name, createdAt: Date.now(),
  }).onConflictDoNothing().run();
  return { id: input.id, name: existing()!.name, token: tokenFor(input.id) };
}

/**
 * Re-encode instead of trusting MIME/extension; decode all frames to preserve
 * animations safely. The result fits MAX_STICKER_DIMENSION and steps down WebP
 * quality when the default setting would inflate past `maxBytes`, refusing only
 * when even the lowest tier cannot fit.
 */
export async function encodeSticker(bytes: Buffer, maxBytes = MAX_STICKER_BYTES): Promise<Buffer> {
  if (!bytes.length || bytes.length > maxBytes) throw new StickerImageError();
  try {
    const probe = sharp(bytes, { animated: true, limitInputPixels: MAX_DECODED_PIXELS });
    const metadata = await probe.metadata();
    if (!metadata.format || !['png', 'jpeg', 'webp', 'gif'].includes(metadata.format)) {
      throw new StickerImageError();
    }
    const frameWidth = metadata.width ?? 0;
    const frameHeight = metadata.pageHeight ?? metadata.height ?? 0;
    if (!frameWidth || !frameHeight || frameWidth * frameHeight > MAX_FRAME_PIXELS) {
      throw new StickerImageError();
    }
    const isAnimated = (metadata.pages ?? 1) > 1;
    for (const [index, quality] of WEBP_QUALITIES.entries()) {
      let pipeline = index === 0
        ? probe
        : sharp(bytes, { animated: true, limitInputPixels: MAX_DECODED_PIXELS });
      // EXIF orientation belongs to still frames; rotating a multi-frame stack would turn the whole strip sideways.
      if (!isAnimated) pipeline = pipeline.rotate();
      const encoded = await pipeline
        .resize(MAX_STICKER_DIMENSION, MAX_STICKER_DIMENSION, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality })
        .toBuffer();
      if (encoded.length <= maxBytes) return encoded;
    }
  } catch (error) {
    // Sharp's own messages name decoder internals; the caller only needs to know the image was refused.
    if (error instanceof StickerImageError) throw error;
    throw new StickerImageError();
  }
  throw new StickerImageError();
}

export async function stickerRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/stickers', { preHandler: authenticate }, async (request) => {
    const rows = getDb().select().from(schema.personalStickers)
      .where(eq(schema.personalStickers.userId, request.userId))
      .orderBy(desc(schema.personalStickers.createdAt)).all();
    return rows.map(row => ({ id: row.stickerId, name: row.name, token: tokenFor(row.stickerId) }));
  });

  // JSON uses the existing authenticated API client; the body limit accounts for base64 expansion.
  app.post<{ Body: { name: string; image: string } }>('/api/stickers', {
    preHandler: authenticate,
    bodyLimit: Math.ceil(MAX_STICKER_BYTES / 3) * 4 + 4096,
    schema: { body: { type: 'object', required: ['name', 'image'], additionalProperties: false,
      properties: { name: nameSchema, image: { type: 'string', minLength: 4 } } } },
  }, async (request, reply) => {
    const { image } = request.body;
    const name = normalizeStickerName(request.body.name);
    if (name === undefined) return sendError(reply, 400, 'sticker_name_invalid', { max: MAX_STICKER_NAME_LENGTH });
    if (!uploadLimit.consume(request.userId)) return sendError(reply, 429, 'rate_limited');
    // Refused before the decode; collectSticker checks again where the row is written.
    if (collectionSize(request.userId) >= MAX_PERSONAL_STICKERS) {
      return sendError(reply, 409, 'sticker_collection_full', { max: MAX_PERSONAL_STICKERS });
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(image)) return sendError(reply, 400, 'validation_failed');
    const bytes = Buffer.from(image, 'base64');
    if (bytes.toString('base64') !== image) return sendError(reply, 400, 'validation_failed');
    // Only decode failures become validation errors; filesystem/database failures stay server errors.
    let encoded: Buffer;
    try { encoded = await encodeSticker(bytes); }
    catch (error) {
      if (error instanceof StickerImageError) return sendError(reply, 400, 'sticker_invalid_image', { max: MAX_STICKER_MB });
      throw error;
    }
    const id = createHash('sha256').update(encoded).digest('hex');
    // The row is written, or made fresh again, before the file: the janitor
    // never removes an asset inside its grace period, so it cannot delete this
    // file between the write below and the collection entry after it.
    const now = Date.now();
    getDb().insert(schema.stickerAssets).values({ id, createdAt: now })
      .onConflictDoUpdate({ target: schema.stickerAssets.id, set: { createdAt: now } }).run();
    await mkdir(path.dirname(assetPath(id)), { recursive: true });
    // Publish atomically: concurrent duplicate uploads must never expose a truncated image.
    const temporaryPath = `${assetPath(id)}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, encoded);
    await rename(temporaryPath, assetPath(id));
    const sticker = collectSticker({ userId: request.userId, id, name });
    if (!sticker) return sendError(reply, 409, 'sticker_collection_full', { max: MAX_PERSONAL_STICKERS });
    return sticker;
  });

  app.post<{ Params: { id: string }; Body: { token: string; name: string } }>('/api/stickers/:id/collect', {
    preHandler: authenticate,
    schema: { body: { type: 'object', required: ['token', 'name'], additionalProperties: false, properties: {
      token: { type: 'string', maxLength: 2048 },
      // The collecting client names the entry in its own language; the server stores no wording of its own.
      name: nameSchema,
    } },
      params: idParamsSchema },
  }, async (request, reply) => {
    if (request.body.token !== tokenFor(request.params.id)) return sendError(reply, 400, 'sticker_not_local');
    const asset = getDb().select().from(schema.stickerAssets).where(eq(schema.stickerAssets.id, request.params.id)).get();
    if (!asset) return sendError(reply, 404, 'sticker_not_found');
    const name = normalizeStickerName(request.body.name);
    if (name === undefined) return sendError(reply, 400, 'sticker_name_invalid', { max: MAX_STICKER_NAME_LENGTH });
    const sticker = collectSticker({ userId: request.userId, id: asset.id, name });
    if (!sticker) return sendError(reply, 409, 'sticker_collection_full', { max: MAX_PERSONAL_STICKERS });
    return sticker;
  });

  app.delete<{ Params: { id: string } }>('/api/stickers/:id', { preHandler: authenticate }, async (request) => {
    getDb().delete(schema.personalStickers).where(and(
      eq(schema.personalStickers.userId, request.userId), eq(schema.personalStickers.stickerId, request.params.id),
    )).run();
    return { success: true };
  });

  // Renames only the caller's own entry. Other entries for the same asset keep their names.
  app.patch<{ Params: { id: string }; Body: { name: string } }>('/api/stickers/:id', {
    preHandler: authenticate,
    schema: {
      body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: nameSchema } },
      params: idParamsSchema,
    },
  }, async (request, reply) => {
    const name = normalizeStickerName(request.body.name);
    if (name === undefined) return sendError(reply, 400, 'sticker_name_invalid', { max: MAX_STICKER_NAME_LENGTH });
    const result = getDb().update(schema.personalStickers).set({ name }).where(and(
      eq(schema.personalStickers.userId, request.userId), eq(schema.personalStickers.stickerId, request.params.id),
    )).run();
    if (!result.changes) return sendError(reply, 404, 'sticker_not_found');
    return { id: request.params.id, name, token: tokenFor(request.params.id) } satisfies PersonalSticker;
  });

  // Same public-link access policy as existing uploads. Never accept a filesystem path or remote URL.
  app.get<{ Params: { filename: string } }>('/api/stickers/assets/:filename', async (request, reply) => {
    const id = request.params.filename.replace(/\.webp$/, '');
    if (!STICKER_ID_PATTERN.test(id) || request.params.filename !== `${id}.webp`) {
      return sendError(reply, 404, 'sticker_not_found');
    }
    const asset = getDb().select().from(schema.stickerAssets).where(eq(schema.stickerAssets.id, id)).get();
    // Resolve from the canonical stored key, never from the request path parameter.
    if (!asset || !STICKER_ID_PATTERN.test(asset.id)) return sendError(reply, 404, 'sticker_not_found');
    let bytes: Buffer;
    try {
      bytes = await readFile(assetPath(asset.id));
    } catch (error) {
      // A row whose file is gone (removed by hand, or lost with a restore) is a missing sticker, not a server fault.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return sendError(reply, 404, 'sticker_not_found');
      throw error;
    }
    // The same sandbox as a served upload (routes/uploads.ts): the bytes are
    // always a re-encoded WebP, but the response never runs as a document.
    return reply.type('image/webp')
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'")
      .header('X-Frame-Options', 'DENY')
      .send(bytes);
  });
}
