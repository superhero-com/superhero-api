import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { normalizePubkey } from '@/token-gated-rooms/nostr/pubkey';
import { ProjectionScope } from './social-graph-projection.service';
import { decimal } from './social-graph-reader';

@Injectable()
export class SocialGraphQueryService {
  constructor(private readonly db: DataSource) {}
  async ready(network: string, contract: string): Promise<ProjectionScope> {
    // The newest generation controls availability: never fall back to stale data.
    // Qualify the bigint column: the selected generation::text alias sorts lexically.
    const rows = await this.db.query(
      `SELECT generation::text,state FROM social_graph_projection_scopes
      WHERE network=$1 AND contract=$2 ORDER BY social_graph_projection_scopes.generation DESC LIMIT 1`,
      [network, contract],
    );
    if (rows[0]?.state !== 'ready')
      throw new ServiceUnavailableException(
        'Social graph projection is not ready',
      );
    return { network, contract, generation: rows[0].generation };
  }
  async status(network: string, contract: string) {
    const rows = await this.db.query(
      `SELECT generation::text,state,snapshot_height::text,synced_height::text AS completed_height,synced_hash AS completed_hash,
      sync_last_height::text AS pending_height,sync_last_position::text AS pending_position,(sync_end_height IS NOT NULL) AS catching_up,
      source_contract,source_cutoff::text,activation_height::text,migration_evidence
      FROM social_graph_projection_scopes WHERE network=$1 AND contract=$2 ORDER BY social_graph_projection_scopes.generation DESC LIMIT 1`,
      [network, contract],
    );
    return {
      network,
      contract,
      ...(rows[0] ?? {
        generation: null,
        state: 'uninitialized',
        snapshot_height: null,
        completed_height: null,
        completed_hash: null,
        pending_height: null,
        pending_position: null,
        catching_up: false,
        source_contract: null,
        source_cutoff: null,
        activation_height: null,
        migration_evidence: null,
      }),
    };
  }

  private account(address: string) {
    if (!/^ak_[1-9A-HJ-NP-Za-km-z]+$/.test(address))
      throw new BadRequestException('Invalid account');
  }
  async counts(scope: ProjectionScope, address: string) {
    this.account(address);
    const rows = await this.db.query(
      `SELECT COALESCE(c.followers,0)::text AS followers,
      COALESCE(c.following,0)::text AS following,COALESCE(c.blocked,0)::text AS blocked,
      s.synced_height::text AS completed_height,s.synced_hash AS completed_hash,s.sync_last_height::text AS pending_height,
      s.sync_last_position::text AS pending_position,(s.sync_end_height IS NOT NULL) AS catching_up
      FROM social_graph_projection_scopes s LEFT JOIN social_graph_projection_counts c
      ON c.network=s.network AND c.contract=s.contract AND c.generation=s.generation AND c.address=$4
      WHERE s.network=$1 AND s.contract=$2 AND s.generation=$3 AND s.state='ready' AND NOT EXISTS(SELECT 1 FROM social_graph_projection_scopes newer WHERE newer.network=s.network AND newer.contract=s.contract AND newer.generation>s.generation)`,
      [scope.network, scope.contract, scope.generation, address],
    );
    if (!rows.length)
      throw new ServiceUnavailableException(
        'Social graph projection is not ready',
      );
    return { ...scope, address, ...rows[0] };
  }
  followingSubquery(scope: ProjectionScope, address: string) {
    this.account(address);
    return {
      sql: `SELECT to_address FROM social_graph_projection_edges
      WHERE network=:graphNetwork AND contract=:graphContract AND generation=:graphGeneration
      AND from_address=:graphFollower AND kind='follow'`,
      params: {
        graphNetwork: scope.network,
        graphContract: scope.contract,
        graphGeneration: scope.generation,
        graphFollower: address,
      },
    };
  }
  async connections(
    scope: ProjectionScope,
    address: string,
    direction: 'followers' | 'following',
    limit: number,
    token?: string,
    search?: string,
  ) {
    this.account(address);
    if (
      !['followers', 'following'].includes(direction) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new BadRequestException('Invalid page request');
    if (search != null && (typeof search !== 'string' || search.length > 100))
      throw new BadRequestException('Search must be at most 100 characters');
    const normalizedSearch = search?.trim() ?? '';
    const before = this.decodeCursor(
      scope,
      address,
      direction,
      normalizedSearch,
      token,
    );
    return this.db.transaction('REPEATABLE READ', async (m) => {
      const state = await this.readyState(m, scope);
      const owner = direction === 'followers' ? 'to_address' : 'from_address';
      const other = direction === 'followers' ? 'from_address' : 'to_address';
      const rows = await m.query(
        `SELECT id::text,${other} AS address FROM social_graph_projection_edges
        WHERE network=$1 AND contract=$2 AND generation=$3 AND ${owner}=$4 AND kind='follow'
        ${before ? 'AND id<$6' : ''} ORDER BY social_graph_projection_edges.id DESC LIMIT $5`,
        [
          scope.network,
          scope.contract,
          scope.generation,
          address,
          limit + 1,
          ...(before ? [before] : []),
        ],
      );
      const more = rows.length > limit,
        items = rows.slice(0, limit);
      // Search only the bounded edge page. Empty search results still carry
      // its continuation, avoiding unbounded scans over a celebrity's followers.
      let addresses: string[] = items.map((r) => r.address);
      if (normalizedSearch && addresses.length) {
        const matches = await m.query(
          `SELECT candidate.address FROM unnest($1::text[]) candidate(address)
          LEFT JOIN accounts a ON a.address=candidate.address
          LEFT JOIN profile_cache p ON p.address=candidate.address
          WHERE candidate.address ILIKE $2 OR a.chain_name ILIKE $2
          OR p.public_name ILIKE $2 OR p.username ILIKE $2 OR p.fullname ILIKE $2`,
          [addresses, `%${normalizedSearch}%`],
        );
        const allowed = new Set(matches.map((row) => row.address));
        addresses = addresses.filter((item) => allowed.has(item));
      }
      return {
        ...scope,
        account: address,
        ...state,
        addresses,
        next_cursor: more
          ? this.encodeCursor(
              scope,
              address,
              direction,
              normalizedSearch,
              items[items.length - 1].id,
            )
          : null,
      };
    });
  }

  /**
   * Accounts that `address` follows and that follow it back, with the Nostr
   * key each one linked. The key is the indexer's copy: clients must verify it
   * on-chain before encrypting to it.
   */
  async mutual(
    scope: ProjectionScope,
    address: string,
    limit: number,
    token?: string,
  ) {
    this.account(address);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new BadRequestException('Invalid page request');
    const before = this.decodeCursor(scope, address, 'mutual', '', token);
    return this.db.transaction('REPEATABLE READ', async (m) => {
      await this.readyState(m, scope);
      // Driven by the caller's capped following list; keys are read after the
      // LIMIT so a page never scans accounts. Blocking unfollows both ways
      // on-chain, so the block checks only guard the projection.
      const rows: { id: string; address: string; nostr: string | null }[] =
        await m.query(
          `SELECT p.id::text,p.address,(SELECT a.links->>'nostr' FROM accounts a WHERE a.address=p.address) AS nostr
          FROM (SELECT f.id,f.to_address AS address FROM social_graph_projection_edges f
            WHERE f.network=$1 AND f.contract=$2 AND f.generation=$3 AND f.from_address=$4 AND f.kind='follow'
            AND EXISTS(SELECT 1 FROM social_graph_projection_edges r WHERE r.network=f.network AND r.contract=f.contract
              AND r.generation=f.generation AND r.from_address=f.to_address AND r.to_address=f.from_address AND r.kind='follow')
            AND NOT EXISTS(SELECT 1 FROM social_graph_projection_edges b WHERE b.network=f.network AND b.contract=f.contract
              AND b.generation=f.generation AND b.from_address=f.from_address AND b.to_address=f.to_address AND b.kind='block')
            AND NOT EXISTS(SELECT 1 FROM social_graph_projection_edges b WHERE b.network=f.network AND b.contract=f.contract
              AND b.generation=f.generation AND b.from_address=f.to_address AND b.to_address=f.from_address AND b.kind='block')
            ${before ? 'AND f.id<$6' : ''} ORDER BY f.id DESC LIMIT $5) p
          ORDER BY p.id DESC`,
          [
            scope.network,
            scope.contract,
            scope.generation,
            address,
            limit + 1,
            ...(before ? [before] : []),
          ],
        );
      const more = rows.length > limit,
        items = rows.slice(0, limit);
      return {
        friends: items.map((row) => ({
          address: row.address,
          nostr_pubkey: normalizePubkey(row.nostr) ?? null,
        })),
        next_cursor: more
          ? this.encodeCursor(
              scope,
              address,
              'mutual',
              '',
              items[items.length - 1].id,
            )
          : null,
      };
    });
  }

  private decodeCursor(
    scope: ProjectionScope,
    address: string,
    direction: CursorDirection,
    search: string,
    token?: string,
  ): string | undefined {
    if (!token) return undefined;
    try {
      if (token.length > 2048) throw new Error();
      const c = JSON.parse(Buffer.from(token, 'base64url').toString());
      if (
        c.network !== scope.network ||
        c.contract !== scope.contract ||
        c.generation !== scope.generation ||
        c.account !== address ||
        c.direction !== direction ||
        (c.search ?? '') !== search
      )
        throw new Error();
      const before = decimal(c.before);
      if (BigInt(before) > 9223372036854775807n) throw new Error();
      return before;
    } catch {
      throw new BadRequestException('Invalid projection cursor');
    }
  }

  private encodeCursor(
    scope: ProjectionScope,
    address: string,
    direction: CursorDirection,
    search: string,
    before: string,
  ) {
    return Buffer.from(
      JSON.stringify({ ...scope, account: address, direction, search, before }),
    ).toString('base64url');
  }

  private async readyState(m: EntityManager, scope: ProjectionScope) {
    const rows = await m.query(
      'SELECT state,synced_height::text AS completed_height,synced_hash AS completed_hash,sync_last_height::text AS pending_height,sync_last_position::text AS pending_position,(sync_end_height IS NOT NULL) AS catching_up FROM social_graph_projection_scopes s WHERE network=$1 AND contract=$2 AND generation=$3 AND NOT EXISTS(SELECT 1 FROM social_graph_projection_scopes newer WHERE newer.network=s.network AND newer.contract=s.contract AND newer.generation>s.generation)',
      [scope.network, scope.contract, scope.generation],
    );
    if (rows[0]?.state !== 'ready')
      throw new ServiceUnavailableException(
        'Social graph projection is not ready',
      );
    const [row] = rows;
    return {
      completed_height: row.completed_height as string | null,
      completed_hash: row.completed_hash as string | null,
      pending_height: row.pending_height as string | null,
      pending_position: row.pending_position as string | null,
      catching_up: row.catching_up as boolean,
    };
  }
}

type CursorDirection = 'followers' | 'following' | 'mutual';
