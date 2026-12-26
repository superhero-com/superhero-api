import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PrivateObjectRef } from '../shorts/shorts-private-objects.service';
import { ShortsServiceTransport } from '../shorts/shorts-service-transport';
import {
  PROFILE_MEDIA_CONFIG,
  IMAGE_PART_BYTES,
  ProfileMediaConfig,
  imageAddress,
  imageCid,
  MediaRole,
} from './profile-media.config';
import { IMAGE_POLICY, screeningStatus } from './image-screening';

interface ImageFile {
  name: string;
  bytes: number;
  sha256: string;
}
export interface ImageJob {
  id: string;
  address: string;
  role: MediaRole;
  bytes: number;
  sha256: string;
  parts: Record<string, { complete: boolean; object: PrivateObjectRef }>;
}
const digest = (s: unknown) =>
  typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const invalid = () =>
  new ServiceUnavailableException('Image worker unavailable');

function validFiles(files: ImageFile[], count: 2 | 3) {
  return (
    Array.isArray(files) &&
    files.length === count &&
    files.every(
      (file, i) =>
        file?.name === ['image.webp', 'thumb.webp', 'manifest.json'][i] &&
        Number.isSafeInteger(file.bytes) &&
        file.bytes > 0 &&
        file.bytes <= [3145728, 49152, 4096][i] &&
        digest(file.sha256),
    ) &&
    files[0].bytes + files[1].bytes <= 3145728
  );
}

/** All storage operations use the same authenticated, environment-bound Shorts connection. */
@Injectable()
export class ProfileMediaRemote {
  constructor(
    @Inject(PROFILE_MEDIA_CONFIG) private readonly config: ProfileMediaConfig,
    @Optional() private readonly transport?: ShortsServiceTransport,
  ) {}
  private async request(operation: string, data: object = {}, timeout = 20000) {
    if (!this.config.enabled || !this.transport) throw invalid();
    const result = await this.transport.request(
      '/internal/media/profile-images/v1',
      {
        version: 1,
        operation,
        network: this.config.network,
        storageContract: this.config.storageContract || this.config.contract,
        contract: this.config.contract,
        ...data,
      },
      undefined,
      timeout,
    );
    if (result?.version !== 1) throw invalid();
    return result;
  }
  private lastHealth?: { until: number; ready: Promise<boolean> };
  healthy() {
    if (!this.lastHealth || this.lastHealth.until < Date.now())
      this.lastHealth = { until: Date.now() + 10000, ready: this.probe() };
    return this.lastHealth.ready;
  }
  private async probe() {
    try {
      const health = await this.request('health', {}, 5000);
      return health.ready === true && health.imagePolicy === IMAGE_POLICY;
    } catch {
      return false;
    }
  }
  async prepare(job: ImageJob) {
    const { id, address, role, bytes, sha256 } = job;
    const parts = Array.from(
      { length: Math.ceil(bytes / IMAGE_PART_BYTES) },
      (_, i) => {
        const part = job.parts[i];
        if (!part?.complete) throw invalid();
        return part.object;
      },
    );
    const { cid, files, ticket, screening } = await this.request(
      'prepare',
      { job: { id, address, role, bytes, sha256, parts } },
      110000,
    );
    const status = screeningStatus(screening);
    if (!imageCid(cid) || !digest(ticket) || !validFiles(files, 3))
      throw invalid();
    return { cid, files: files as ImageFile[], ticket, status };
  }
  async articleCover(cid: string, authors: string[]) {
    const result = await this.request('article-cover', { cid, authors }, 95000);
    if (
      result.cid !== cid ||
      !imageAddress(result.owner) ||
      !authors.includes(result.owner) ||
      !validFiles(result.files, 2)
    )
      throw invalid();
    return {
      address: result.owner as string,
      files: result.files as ImageFile[],
      screen_policy: IMAGE_POLICY,
      screen_status: screeningStatus(result.screening),
    };
  }
  async discard(cid: string, ticket: string) {
    // Staged bytes also expire automatically if this best-effort release is lost.
    await this.request('discard', { cid, ticket }, 3000).catch(() => {});
  }
  async pin(cid: string, ticket: string) {
    const result = await this.request('pin', { cid, ticket }, 100000);
    if (result.cid !== cid || result.verified !== true) throw invalid();
  }
  async screen(cid: string, files: ImageFile[]) {
    const image = files.find((file) => file.name === 'image.webp');
    const thumb = files.find((file) => file.name === 'thumb.webp');
    if (!image || !thumb) throw invalid();
    const result = await this.request('screen', { cid, image, thumb }, 95000);
    if (result.cid !== cid) throw invalid();
    return screeningStatus(result.screening);
  }

  async location(cid: string, file: ImageFile, restricted = false) {
    const { ticket, keyId } = await this.request('delivery', {
      cid,
      file,
      ...(restricted
        ? { viewerPolicy: IMAGE_POLICY }
        : { clearedPolicy: IMAGE_POLICY }),
    });
    if (
      !digest(ticket) ||
      typeof keyId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(keyId)
    )
      throw invalid();
    return (
      this.transport!.config.origin + '/profile-images/' + keyId + '/' + ticket
    );
  }
  /** Never redirect a viewer to a reusable public ticket for a flagged asset. */
  async restrictedImage(cid: string, file: ImageFile) {
    const url = await this.location(cid, file, true);
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (
      !response.ok ||
      Number(response.headers.get('content-length')) !== file.bytes ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 1 ||
      file.bytes > 3145728
    ) {
      await response.body?.cancel();
      throw invalid();
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (
      data.length !== file.bytes ||
      createHash('sha256').update(data).digest('hex') !== file.sha256
    )
      throw invalid();
    return data;
  }

  async blocks(cid: string) {
    const { blocks } = await this.request('inventory', { cid }, 35000);
    if (
      !Array.isArray(blocks) ||
      blocks.length > 64 ||
      blocks.at(-1) !== cid ||
      blocks.some(
        (b) => typeof b !== 'string' || !/^baf[yk][a-z2-7]{55}$/.test(b),
      )
    )
      throw invalid();
    return blocks;
  }
  async remove(cid: string, blocks: string[]) {
    if (
      (await this.request('remove', { cid, blocks }, 110000)).removed !== true
    )
      throw invalid();
  }
  async removeSource(id: string, index: string, ref: PrivateObjectRef) {
    if (
      (await this.request('remove-source', { id, index, ref })).removed !== true
    )
      throw invalid();
  }
}
