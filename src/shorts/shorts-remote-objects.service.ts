import { SHORTS_ORIGINAL_HARD_LIMIT } from './shorts-media-file';
import {
  ShortsAvailabilityService,
  shortsStartup,
} from './shorts-availability.service';
import {
  Optional,
  BadRequestException,
  Injectable,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { ShortsServiceTransport } from './shorts-service-transport';
import {
  storageRelease,
  loadShortsRelease,
  ShortsRelease,
} from './shorts-release';
import type { PrivateObjectRef } from './shorts-private-objects.service';
import type { ShortsScope } from './shorts-metadata.service';
import { SHORTS_MAX_SOURCE_PARTS } from './shorts-upload-policy';
const digest = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');

@Injectable()
export class ShortsRemoteObjectsService implements OnModuleInit {
  private activeReads = 0;
  private release!: ShortsRelease;
  private capabilities!: {
    prefix: string;
    activeKeyId: string;
    keyIds: string[];
    directUploads: boolean;
  };
  constructor(
    private readonly transport: ShortsServiceTransport,
    @Optional() private readonly availability?: ShortsAvailabilityService,
  ) {}
  async onModuleInit() {
    await shortsStartup(
      this.availability,
      'ShortsRemoteObjectsService',
      async () => {
        for (const name of [
          'SHORTS_PRIVATE_S3_CREDENTIALS_JSON',
          'SHORTS_PRIVATE_ENCRYPTION_KEYS_JSON',
        ])
          if (process.env[name])
            throw new Error(
              'Media storage credentials belong on the media host',
            );
        this.release = storageRelease(await loadShortsRelease());
        const value = await this.call(
          { network: this.release.network, contract: this.release.contract },
          'capabilities',
          [],
        );
        if (
          value?.version !== 1 ||
          value.network !== this.release.network ||
          value.contract !== this.release.contract ||
          value.sourceHash !== this.release.sourceHash ||
          !/^[a-zA-Z0-9_-]{1,80}$/.test(value.prefix) ||
          !Array.isArray(value.keyIds) ||
          value.keyIds.length > 64 ||
          !value.keyIds.includes(value.activeKeyId) ||
          value.keyIds.some((id: string) => !/^[a-zA-Z0-9_-]{1,32}$/.test(id))
        )
          throw new Error('Media storage deployment does not match the API');
        this.capabilities = value;
      },
    );
  }
  private allowed(scope: ShortsScope) {
    return (
      scope?.network === this.release.network &&
      (scope?.contract === this.release.contract ||
        (process.env.PROFILE_MEDIA_ENABLED === 'true' &&
          scope?.contract === process.env.PROFILE_MEDIA_STORAGE_CONTRACT))
    );
  }
  private call(
    scope: ShortsScope,
    operation: string,
    args: unknown[],
    signal?: AbortSignal,
  ) {
    if (!this.allowed(scope))
      throw new BadRequestException('Invalid media scope');
    return this.transport.request(
      '/internal/media/objects/v1/operations',
      { scope, operation, args },
      signal,
      operation === 'capabilities' ? 20000 : 120000,
    );
  }
  assertDirectUploadsConfigured() {
    if (!this.capabilities?.directUploads)
      throw new ServiceUnavailableException('Direct uploads unavailable');
  }
  private prefix(scope: ShortsScope) {
    if (!this.allowed(scope))
      throw new BadRequestException('Invalid media scope');
    return `${this.capabilities.prefix}/${digest(JSON.stringify([scope.network, scope.contract]))}/`;
  }
  validateReference(scope: ShortsScope, ref: PrivateObjectRef) {
    if (
      !ref ||
      typeof ref.key !== 'string' ||
      ref.key.length > 512 ||
      !ref.key.startsWith(this.prefix(scope)) ||
      !/^[a-zA-Z0-9_/-]+$/.test(ref.key) ||
      ref.key.includes('//') ||
      !this.capabilities.keyIds.includes(ref.keyId) ||
      !/^[a-f0-9]{64}$/.test(ref.sha256) ||
      !ref.key.endsWith(`/${ref.keyId}/${ref.sha256}`) ||
      !Number.isSafeInteger(ref.bytes) ||
      ref.bytes < 1 ||
      ref.bytes > SHORTS_ORIGINAL_HARD_LIMIT
    )
      throw new BadRequestException('Invalid private object reference');
  }
  directReference(
    scope: ShortsScope,
    id: string,
    index: number,
    bytes: number,
    sha256: string,
  ): PrivateObjectRef {
    this.assertDirectUploadsConfigured();
    if (
      !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= SHORTS_MAX_SOURCE_PARTS ||
      bytes > 1048576
    )
      throw new BadRequestException('Invalid direct upload part');
    const keyId = this.capabilities.activeKeyId;
    const ref = {
      key: `${this.prefix(scope)}${id}/direct-part/${index}/${keyId}/${sha256}`,
      keyId,
      bytes,
      sha256,
    };
    this.validateReference(scope, ref);
    return ref;
  }
  plannedReference(
    scope: ShortsScope,
    id: string,
    slot: string,
    identity: Pick<PrivateObjectRef, 'bytes' | 'sha256'>,
  ) {
    if (
      !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
      !/^[a-z0-9_-]{1,40}(\/[a-z0-9_-]{1,40}){0,3}$/.test(slot)
    )
      throw new BadRequestException('Invalid media object');
    const keyId = this.capabilities.activeKeyId;
    const ref = {
      ...identity,
      keyId,
      key: `${this.prefix(scope)}${id}/${slot}/${keyId}/${identity.sha256}`,
    };
    this.validateReference(scope, ref);
    return ref;
  }
  directEncryption(scope: ShortsScope, ref: PrivateObjectRef, iv: string) {
    return this.call(scope, 'direct-encryption', [ref, iv]);
  }
  directUrl(
    scope: ShortsScope,
    ref: PrivateObjectRef,
    checksum: string,
    expiresAt: number,
  ) {
    return this.call(scope, 'direct-url', [ref, checksum, expiresAt]);
  }
  verifyDirect(
    scope: ShortsScope,
    ref: PrivateObjectRef,
    checksum: string,
    signal?: AbortSignal,
  ) {
    return this.call(scope, 'verify-direct', [ref, checksum], signal);
  }
  put(
    scope: ShortsScope,
    id: string,
    slot: string,
    bytes: Buffer,
    signal?: AbortSignal,
  ) {
    return this.putPlanned(
      scope,
      this.plannedReference(scope, id, slot, {
        bytes: bytes.length,
        sha256: digest(bytes),
      }),
      bytes,
      signal,
    );
  }
  putPlanned(
    scope: ShortsScope,
    ref: PrivateObjectRef,
    bytes: Buffer,
    signal?: AbortSignal,
  ) {
    this.validateReference(scope, ref);
    if (
      !Buffer.isBuffer(bytes) ||
      bytes.length > 1048576 ||
      bytes.length !== ref.bytes ||
      digest(bytes) !== ref.sha256
    )
      throw new BadRequestException('Invalid staging bytes');
    return this.call(
      scope,
      'put-planned',
      [ref, bytes.toString('base64')],
      signal,
    );
  }
  verifyStoredVersion(
    scope: ShortsScope,
    ref: PrivateObjectRef,
    version: string,
    signal?: AbortSignal,
  ) {
    return this.call(scope, 'verify-version', [ref, version], signal);
  }
  verifyVersionCopies(
    scope: ShortsScope,
    ref: PrivateObjectRef,
    candidate: string,
    signal?: AbortSignal,
  ) {
    return this.call(scope, 'verify-copies', [ref, candidate], signal);
  }
  private async consume(
    scope: ShortsScope,
    ref: PrivateObjectRef,
    write: (bytes: Buffer) => Promise<void>,
    signal?: AbortSignal,
  ) {
    this.validateReference(scope, ref);
    if (this.activeReads >= 4)
      throw new ServiceUnavailableException('Media read capacity reached');
    this.activeReads++;
    try {
      const target = '/internal/media/objects/v1/read';
      const body = Buffer.from(JSON.stringify({ scope, ref }));
      const response = await fetch(`${this.transport.config.origin}${target}`, {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          ...this.transport.headers('POST', target, body),
        },
        redirect: 'error',
        signal: AbortSignal.any([
          AbortSignal.timeout(120000),
          ...(signal ? [signal] : []),
        ]),
      });
      if (
        !response.ok ||
        !response.body ||
        response.headers.get('content-length') !== String(ref.bytes)
      ) {
        await response.body?.cancel();
        throw new ServiceUnavailableException('Media read unavailable');
      }
      const reader = response.body.getReader();
      const hash = createHash('sha256');
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > ref.bytes) throw new Error('Media length mismatch');
          const part = Buffer.from(value);
          hash.update(part);
          await write(part);
        }
        if (size !== ref.bytes || hash.digest('hex') !== ref.sha256)
          throw new Error('Media identity mismatch');
      } finally {
        await reader.cancel().catch(() => {});
      }
    } finally {
      this.activeReads--;
    }
  }
  async get(scope: ShortsScope, ref: PrivateObjectRef, signal?: AbortSignal) {
    if (ref?.bytes > 41943040)
      throw new BadRequestException('Use streamed media retrieval');
    const chunks: Buffer[] = [];
    await this.consume(
      scope,
      ref,
      async (bytes) => {
        chunks.push(bytes);
      },
      signal,
    );
    return Buffer.concat(chunks);
  }
  async getToFile(
    scope: ShortsScope,
    ref: PrivateObjectRef,
    path: string,
    signal?: AbortSignal,
  ) {
    const file = await open(path, 'wx', 0o600);
    try {
      await this.consume(
        scope,
        ref,
        (bytes) => file.writeFile(bytes, { signal }),
        signal,
      );
      await file.close();
      return { path, bytes: ref.bytes, sha256: ref.sha256 };
    } catch (error) {
      await file.close();
      await rm(path, { force: true });
      throw error;
    }
  }
}
