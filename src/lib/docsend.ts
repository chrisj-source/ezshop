import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { readStream } from './storage';

/**
 * Every shop has its own database, so document 57 exists in each of them and
 * /api/documents/57 is a different picture after switching location. These were
 * sent as `immutable` for a year, so the browser showed the other location's
 * picture without asking.
 *
 * The browser may keep a copy, and must ask before using it. The file's random
 * storage key is what tells one picture from another, so an unchanged one costs
 * a 304 and no bytes. Call this after the permission checks, never before.
 */
export function sendStored(req: FastifyRequest, reply: FastifyReply, key: string): FastifyReply {
  const tag = `"${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}"`;
  reply.header('cache-control', 'private, no-cache');
  reply.header('etag', tag);
  const have = String(req.headers['if-none-match'] ?? '').split(',').map(t => t.trim().replace(/^W\//, ''));
  if (have.includes(tag)) return reply.code(304).send();
  return reply.send(readStream(key));
}

/**
 * A short mark for the picture's address (`?v=`), different for every file in
 * every shop. It keeps pages off the copies browsers saved before this.
 */
export const DOC_MARK = 'LEFT(SHA2(storage_key, 256), 12) AS v';
