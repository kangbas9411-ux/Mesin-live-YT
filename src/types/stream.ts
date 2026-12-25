export type StreamStatusCode =
  | 'SIAP'
  | 'MEMERIKSA'
  | 'LINK VALID'
  | 'LIVE'
  | 'BERHENTI'
  | 'GAGAL';

export type SubscriptionStatus = 'trial' | 'pending_payment' | 'active' | 'expired';

export interface AppConfigDoc {
  monthlyPriceIdr: number;
  trialSecondsLimit: number;
  qrisMerchantName: string;
  qrisMerchantSubtitle: string;
  qrisImageUrl: string;
  adminWhatsapp: string;
}

export const DEFAULT_APP_CONFIG: AppConfigDoc = {
  monthlyPriceIdr: 50000,
  trialSecondsLimit: 120,
  qrisMerchantName: 'LEMARI KANGBAS',
  qrisMerchantSubtitle: 'QRIS Nasional · admin@kangbas.my.id',
  qrisImageUrl: '/qris-lemari-kangbas.jpg',
  adminWhatsapp: '6282360815136',
};

export interface UserAccountDoc {
  uid: string;
  email: string;
  displayName: string;
  trialSecondsUsed: number;
  trialExhausted: boolean;
  subscriptionStatus: SubscriptionStatus;
  subscriptionExpiresAt: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface PaymentRequestDoc {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  amountIdr: number;
  senderName: string;
  note: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewedBy: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type StreamHealthLevel = 'idle' | 'connecting' | 'good' | 'poor';

export type StreamLifecycleStatus =
  | 'LIVE AKTIF'
  | 'MEMULIHKAN SESI'
  | 'PERSIAPAN AUTO-RESTART'
  | 'AUTO-RESTART BERHASIL'
  | 'AUTO-RESTART GAGAL'
  | 'STOP MANUAL';

export interface StreamMonitoringSnapshot {
  youtubeConnection?: string | null;
  streamStatus?: string | null;
  lifecycleStatus?: StreamLifecycleStatus | string | null;
  activeTier?: string | null;
  resolution?: string | null;
  fps?: number | null;
  bitrateKbps?: number | null;
  bufsizeKbps?: number | null;
  speed?: number | null;
  uploadMbps?: number | null;
  cpuPercent?: number | null;
  ramUsedMb?: number | null;
  ramTotalMb?: number | null;
  ramUsedPercent?: number | null;
  reconnectAttempts?: number | null;
  dropFrames?: number | null;
  sessionStartedAtMs?: number | null;
  cycleStartedAtMs?: number | null;
  nextRestartAtMs?: number | null;
  remainingRestartSeconds?: number | null;
  autoRestartEnabled?: boolean | null;
  autoRestartIntervalMs?: number | null;
  autoRestartCount?: number | null;
  autoRestartState?: 'idle' | 'preparing' | 'restarting' | 'succeeded' | 'failed' | string | null;
  lastRestartAtMs?: number | null;
  lastRestartError?: string | null;
  ffmpegRunning?: boolean | null;
  ffmpegPid?: number | null;
  relayReachable?: boolean | null;
}

export interface ServerAutoRestartSettings {
  autoRestartEnabled: boolean;
  autoRestartIntervalMs: number;
  autoRestartIntervalHours: number;
  autoRestartIntervalSeconds: number;
}

export interface LiveSessionDoc {
  uid: string;
  driveUrl: string;
  qualityMode: 'auto' | '480p' | '720p' | '1080p';
  relayStreamId: string;
  relayActive: boolean;
  streamStatus: 'preparing' | 'connecting' | 'live';
  startedAtMs: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}
