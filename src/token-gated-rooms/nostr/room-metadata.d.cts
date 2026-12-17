import type { EditMetadataOptions } from './nip29';

export function metadataTags(
  groupId: string,
  desired: EditMetadataOptions,
): string[][];
export function roomVisibility(tags: string[][] | null): boolean | null;
export function matchesRoomMetadata(
  tags: string[][] | null,
  desired: EditMetadataOptions,
): boolean;
export function reconcileRoomMetadata(options: {
  read: () => Promise<string[][] | null>;
  load: () =>
    EditMetadataOptions | undefined | Promise<EditMetadataOptions | undefined>;
  beforeEdit?: () => Promise<void>;
  edit: (desired: EditMetadataOptions) => Promise<void>;
}): Promise<'unchanged' | 'updated' | 'cancelled'>;
