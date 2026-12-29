import { EntityManager } from 'typeorm';
import { postDigest } from './post-digest.util';
import { PostCall, RELAYED_POST_FUNCTION } from './post-author.util';

/**
 * Whether a relayed post copies one that was scheduled here. A post signature
 * has no expiry, so a leaked one can be sent early, twice or after a cancel.
 * Once an author scheduled a text here, only our own transaction may show it.
 *
 * The chain still accepts such a copy and other apps can show it. Relayed posts
 * of texts that were never scheduled here are not affected.
 */
export async function isRelayedCopy(
  manager: Pick<EntityManager, 'query'>,
  call: PostCall & { hash: string; author: string; time: Date },
): Promise<boolean> {
  if (call.function !== RELAYED_POST_FUNCTION) return false;
  const title = call.arguments?.[0]?.value;
  const media = call.arguments?.[1]?.value;
  if (typeof title !== 'string') return false;
  const digest = postDigest(
    title,
    (Array.isArray(media) ? media : []).map((entry) =>
      String(entry?.value ?? entry),
    ),
  ).toString('hex');
  const [row] = await manager.query(
    `SELECT EXISTS (
       SELECT 1 FROM scheduled_post_digests
       WHERE author = $1 AND digest = $2 AND first_at <= $3
     ) AND NOT EXISTS (
       SELECT 1 FROM scheduled_posts WHERE publish_hash = $4
     ) AS copied`,
    [call.author, digest, call.time, call.hash],
  );
  return row?.copied === true;
}
