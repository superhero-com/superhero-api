import { EntityManager } from 'typeorm';

/**
 * Attaches stored tips to the post they name, or to every post when no id is
 * given. A tip and its post are indexed independently, so each side calls this
 * after its own commit: whichever comes second finds the other.
 *
 * Any spend can name any post, so only a tip that paid the author counts.
 */
export async function linkTipsToPosts(
  manager: EntityManager,
  postId?: string,
): Promise<void> {
  await manager.query(
    `UPDATE tips
     SET post_id = posts.id
     FROM posts
     WHERE tips.post_id IS NULL
       AND tips.type = 'TIP_POST:' || posts.id
       AND tips.receiver_address = posts.sender_address
       AND ($1::varchar IS NULL OR posts.id = $1)`,
    [postId ?? null],
  );
}
