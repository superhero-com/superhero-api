import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, EntityManager } from 'typeorm';
import { randomUUID } from 'crypto';
import { Topic } from '@/social/entities/topic.entity';
import { normalizeTopicName } from '@/social/utils/topic-name.util';
import { refreshTopicPostCounts } from '@/social/utils/topic-post-counts.util';
import { POST_SYNC_VERSION } from '@/social/config/post-contracts.config';

@Injectable()
export class TopicManagementService {
  private readonly logger = new Logger(TopicManagementService.name);

  constructor(
    @InjectRepository(Topic)
    private readonly topicRepository: Repository<Topic>,
  ) {}

  /**
   * One bulk upsert plus one read instead of a findOne+save per name; same
   * approach as `PostService.createOrGetTopics`, which this was ported from.
   * DO NOTHING so a racing insert never clobbers an accumulated post_count.
   * Inserted by name, or two posts with the same new topics could deadlock.
   */
  async createOrGetTopics(topicNames: string[]): Promise<Topic[]> {
    const normalizedNames = [
      ...new Set(
        (topicNames || [])
          .filter((topicName) => topicName && topicName.trim().length > 0)
          .map((topicName) => normalizeTopicName(topicName)),
      ),
    ];

    if (normalizedNames.length === 0) {
      return [];
    }

    await this.topicRepository.query(
      `
        INSERT INTO topics (id, name, post_count, version, created_at, updated_at)
        SELECT unnest($1::uuid[]), unnest($2::text[]), 0, $3, CURRENT_TIMESTAMP(6), CURRENT_TIMESTAMP(6)
        ON CONFLICT (name) DO NOTHING
      `,
      [
        normalizedNames.map(() => randomUUID()),
        [...normalizedNames].sort(),
        POST_SYNC_VERSION,
      ],
    );

    const topics = await this.topicRepository.find({
      where: { name: In(normalizedNames) },
    });

    const topicByName = new Map(topics.map((topic) => [topic.name, topic]));
    const orderedTopics = normalizedNames
      .map((name) => topicByName.get(name))
      .filter((topic): topic is Topic => Boolean(topic));

    if (orderedTopics.length !== normalizedNames.length) {
      this.logger.warn('Some topics could not be created or found', {
        requested: normalizedNames,
        resolved: orderedTopics.map((topic) => topic.name),
      });
    }

    return orderedTopics;
  }

  /**
   * Updates the post counts of topics inside the caller's transaction. A
   * failure is only logged: a stale count must not cost the post.
   */
  async updateTopicPostCounts(
    topics: Topic[],
    manager: EntityManager,
  ): Promise<void> {
    try {
      await refreshTopicPostCounts(
        manager,
        topics.map((topic) => topic.id),
      );
    } catch (error) {
      this.logger.error('Failed to update topic post counts', {
        topics: topics.map((topic) => topic.name),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
