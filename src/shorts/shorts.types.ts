export type DemoActor = string;
export interface ShortRecord {
  /** Identity of the original file committed on-chain. */
  original: import('./shorts-original-content').ShortsOriginalIdentity;
  /** Separate, versioned playback inputs. Never substitute this CID on-chain. */
  derivatives: import('./shorts-original-content').ShortsDerivedMedia;
  /** Internal only. Kept immutable with the accepted prepared package. */
  privateMedia?: {
    version: 1;
    fence: string;
    source: import('./shorts-metadata.service').IngestionInput;
    files: Record<
      string,
      import('./shorts-private-objects.service').PrivateObjectRef
    >;
  };
  publication?: 'pending' | 'published' | 'withdrawn';
  /** Reversible admin restriction, independent of review and chain publication. */
  adminHidden?: boolean;
  visibilityHistory?: {
    at: number;
    operator: string;
    databaseRole: string;
    reason: string;
    hidden: boolean;
  }[];
  safety?: import('./shorts-safety.service').VisualSafety;
  automaticApproval?: {
    policy: 'visual-review-v1' | 'nsfw-viewer-v1';
    evidenceHash: string;
    sourceSha256: string;
    at: number;
  };
  visualReviewHash?: string;
  scanGeneration?: string;
  description?: string;
  language?: string;
  synthetic?: boolean;
  sponsored?: boolean;
  captions?: boolean;
  classification?: import('./shorts-labels.service').Classification;
  reviewReason?: string;
  reviewedTopic?: string;
  reviewHistory?: {
    at: number;
    operator: string;
    reason: string;
    approved: boolean;
    topic: string;
  }[];
  appeal?: { message: string; at: number; status: 'pending' | 'resolved' };
  reportDetails?: { id: string; reason: string; detail: string; at: number }[];
  id: string;
  creator: string;
  title: string;
  topic: string;
  cid: string;
  bytes: number;
  duration: number;
  createdAt: number;
  moderation: 'pending' | 'approved' | 'rejected';
  files: { name: string; bytes: number; sha256: string }[];
  views: string[];
  reports: number;
}
export interface LocalReceipt {
  actor: string;
  action: string;
  tx: string;
  at: number;
}
export interface LocalState {
  contract?: string;
  sourceHash?: string;
  shorts: ShortRecord[];
  receipts: LocalReceipt[];
}
