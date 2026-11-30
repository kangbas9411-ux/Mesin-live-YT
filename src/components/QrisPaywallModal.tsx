import { useState } from 'react';
import {
  CheckCircle2,
  Clock,
  Download,
  Loader2,
  LogOut,
  MessageCircle,
  QrCode,
} from 'lucide-react';
import type { AppConfigDoc, PaymentRequestDoc, UserAccountDoc } from '../types/stream';

interface QrisPaywallModalProps {
  config: AppConfigDoc;
  userDoc: UserAccountDoc;
  pendingRequest: PaymentRequestDoc | null;
  onSubmitPayment: (senderName: string, note: string) => Promise<void>;
  onSignOut: () => void;
}

function normalizeWaNumber(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '6285266709411';
  if (digits.startsWith('0')) return `62${digits.slice(1)}`;
  return digits;
}

export function QrisPaywallModal({
  config,
  userDoc,
  pendingRequest,
  onSubmitPayment,
  onSignOut,
}: QrisPaywallModalProps) {
  const [senderName, setSenderName] = useState(
    pendingRequest?.senderName || userDoc.displayName || ''
  );
  const [note, setNote] = useState(pendingRequest?.note || '');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const formattedPrice = `Rp ${config.monthlyPriceIdr.toLocaleString('id-ID')}`;
  const isPending =
    userDoc.subscriptionStatus === 'pending_payment' || pendingRequest?.status === 'pending';

  const waTarget = normalizeWaNumber(config.adminWhatsapp || '6285266709411');
  const displayWa = waTarget.startsWith('62') ? `0${waTarget.slice(2)}` : waTarget;

  const defaultWaMessage = `Halo Admin, saya sudah membayar ${formattedPrice} lewat QRIS ${config.qrisMerchantName} untuk perpanjang akses AMAN LIVE YOUTUBE.\n\nEmail Akun: ${userDoc.email}\nNama Pengirim: ${pendingRequest?.senderName || senderName || userDoc.displayName}\nCatatan: ${pendingRequest?.note || note || '-'}`;

  const [waMessage, setWaMessage] = useState(defaultWaMessage);

  const handleDownloadQris = () => {
    const anchor = document.createElement('a');
    anchor.href = config.qrisImageUrl;
    anchor.download = 'QRIS-LEMARI-KANGBAS-20000.jpg';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!senderName.trim()) {
      setSubmitError('Masukkan nama pengirim sesuai akun e-wallet/bank Anda.');
      return;
    }
    setSubmitError('');
    setSubmitting(true);
    try {
      await onSubmitPayment(senderName.trim(), note.trim());
      setWaMessage(
        `Halo Admin, saya sudah membayar ${formattedPrice} lewat QRIS ${config.qrisMerchantName} untuk aktivasi bulanan AMAN LIVE YOUTUBE.\n\nEmail Akun: ${userDoc.email}\nNama Pengirim: ${senderName.trim()}\nCatatan: ${note.trim() || '-'}`
      );
    } catch {
      setSubmitError('Gagal mengirim konfirmasi. Silakan coba lagi.');
    } finally {
      setSubmitting(false);
    }
  };

  const whatsappHref = `https://wa.me/${waTarget}?text=${encodeURIComponent(waMessage)}`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="paywall-title"
      className="fixed inset-0 z-50 bg-[#050A14]/95 backdrop-blur-md overflow-y-auto flex items-center justify-center p-4 sm:p-6"
    >
      <div className="w-full max-w-md bg-[#0E1A18] border border-emerald-500/40 rounded-2xl p-5 sm:p-6 space-y-5 shadow-2xl my-auto">
        {/* Header tanpa tombol tutup / lewati */}
        <div className="text-center space-y-1.5">
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-400">
            <QrCode className="w-4 h-4" />
            <span>Aktivasi Akses Bulanan Diperlukan</span>
          </div>
          <h2 id="paywall-title" className="text-xl font-bold text-white tracking-tight">
            Bayar {formattedPrice} untuk Melanjutkan
          </h2>
          <p className="text-xs text-slate-300 leading-relaxed">
            Sesi siaran telah berhenti. Silakan scan QRIS di bawah sebesar{' '}
            <span className="font-bold text-emerald-400 font-mono">{formattedPrice}</span> / bulan untuk melanjutkan siaran dengan nyaman dan aman tanpa batas.
          </p>
        </div>

        {/* Kartu QRIS */}
        <div className="bg-white rounded-2xl p-4 text-center space-y-2">
          <div className="text-sm font-bold text-slate-900">{config.qrisMerchantName}</div>
          <div className="text-xs text-slate-500">{config.qrisMerchantSubtitle}</div>
          <div className="mx-auto w-52 max-w-full rounded-xl overflow-hidden border border-slate-100 bg-white">
            <img
              src={config.qrisImageUrl}
              alt={`QRIS ${config.qrisMerchantName}`}
              referrerPolicy="no-referrer"
              className="w-full h-auto object-contain block"
            />
          </div>
          <div className="pt-1 text-sm font-bold font-mono tabular-nums text-emerald-700">
            Nominal Wajib: {formattedPrice} / 30 Hari
          </div>
        </div>

        <button
          type="button"
          onClick={handleDownloadQris}
          className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold text-slate-100 bg-[#162623] hover:bg-[#1E332F] border border-emerald-500/30 rounded-xl transition-colors"
        >
          <Download className="w-4 h-4" />
          Simpan QRIS
        </button>

        {isPending ? (
          <div className="p-4 rounded-xl bg-emerald-950/60 border border-emerald-500/40 space-y-3">
            <div className="text-center space-y-1">
              <div className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-300">
                <Clock className="w-4 h-4" />
                <span>Menunggu Verifikasi Admin</span>
              </div>
              <p className="text-xs text-slate-300 leading-relaxed">
                Kirim pesan konfirmasi di bawah lewat WhatsApp ke{' '}
                <span className="font-mono font-semibold text-white">{displayWa}</span> agar akun Anda segera diaktifkan.
              </p>
            </div>

            <div>
              <label htmlFor="wa-message-box" className="block text-xs font-semibold text-slate-200">
                Kotak Pesan Konfirmasi WhatsApp
              </label>
              <textarea
                id="wa-message-box"
                rows={4}
                value={waMessage}
                onChange={(e) => setWaMessage(e.target.value)}
                className="mt-1.5 w-full px-3 py-2 text-xs bg-[#08100F] border border-slate-700 rounded-xl text-white focus:outline-none focus:border-emerald-500 leading-relaxed"
              />
            </div>

            <a
              href={whatsappHref}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs sm:text-sm font-bold text-slate-950 bg-emerald-500 hover:bg-emerald-400 rounded-xl transition-colors"
            >
              <MessageCircle className="w-4 h-4" />
              <span>Kirim Pesan WA ke {displayWa}</span>
            </a>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3 pt-1">
            <div>
              <label htmlFor="pay-sender" className="block text-xs font-semibold text-slate-200">
                Nama Pengirim (E-Wallet / Rekening)
              </label>
              <input
                id="pay-sender"
                type="text"
                value={senderName}
                onChange={(e) => setSenderName(e.target.value)}
                maxLength={100}
                placeholder="Nama akun yang mentransfer"
                className="mt-1 w-full min-h-[44px] px-3.5 py-2 text-xs bg-[#08100F] border border-slate-700 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div>
              <label htmlFor="pay-note" className="block text-xs font-semibold text-slate-200">
                No. WhatsApp / Catatan Referensi (Opsional)
              </label>
              <input
                id="pay-note"
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={300}
                placeholder="Contoh: 0812xxxx / ShopeePay"
                className="mt-1 w-full min-h-[44px] px-3.5 py-2 text-xs bg-[#08100F] border border-slate-700 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
              />
            </div>

            {submitError && <p className="text-xs text-red-400">{submitError}</p>}

            <button
              type="submit"
              disabled={submitting}
              className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs sm:text-sm font-bold text-slate-950 bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 rounded-xl transition-colors"
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <CheckCircle2 className="w-4 h-4" />
              )}
              <span>Saya Sudah Bayar {formattedPrice}</span>
            </button>
          </form>
        )}

        <div className="pt-2 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
          <span className="truncate max-w-[220px]">{userDoc.email}</span>
          <button
            type="button"
            onClick={onSignOut}
            className="inline-flex items-center gap-1 text-slate-300 hover:text-white whitespace-nowrap shrink-0"
          >
            <LogOut className="w-3.5 h-3.5" />
            Ganti Akun
          </button>
        </div>
      </div>
    </div>
  );
}
