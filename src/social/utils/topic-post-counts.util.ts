import { EntityManager } from 'typeorm';

/**
 * Recounts the posts of `topicIds`. The topics are locked before the count, so
 * of two posts saved at once the later one counts both, and in id order, so
 * posts sharing several topics can't deadlock.
 *
 * Inside an open transaction this runs in a savepoint: a caller may catch a
 * failure and still commit the rest.
 */
export async function refreshTopicPostCounts(
  manager: EntityManager,
  topicIds: string[],
): Promise<void> {
  if (topicIds.length === 0) return;

  await manager.transaction(async (tx) => {
    await tx.query(
      `SELECT id FROM topics WHERE id = ANY($1::uuid[])
       ORDER BY id FOR NO KEY UPDATE`,
      [topicIds],
    );
    await tx.query(
      `UPDATE topics
       SET post_count = (
             SELECT COUNT(*) FROM post_topics WHERE topic_id = topics.id
           ),
           updated_at = CURRENT_TIMESTAMP(6)
       WHERE id = ANY($1::uuid[])`,
      [topicIds],
    );
  });
}
