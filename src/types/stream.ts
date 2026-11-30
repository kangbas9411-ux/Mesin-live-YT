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
  monthlyPriceIdr: 20000,
  trialSecondsLimit: 120,
  qrisMerchantName: 'LEMARI KANGBAS',
  qrisMerchantSubtitle: 'QRIS Nasional · admin@kangbas.my.id',
  qrisImageUrl: '/qris-lemari-kangbas.jpg',
  adminWhatsapp: '6285266709411',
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
