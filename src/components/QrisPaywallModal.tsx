import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  Download,
  ImagePlus,
  Loader2,
  LogOut,
  MessageCircle,
  QrCode,
  Share2,
  Trash2,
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
  if (!digits) return '6282360815136';
  const normalized = digits.startsWith('0') ? `62${digits.slice(1)}` : digits;
  if (normalized === '6285266709411') return '6282360815136';
  return normalized;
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
  const [proofFile, setProofFile] = useState<File | null>(null);
  const [proofPreviewUrl, setProofPreviewUrl] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const formattedPrice = `Rp ${config.monthlyPriceIdr.toLocaleString('id-ID')}`;
  const isPending =
    userDoc.subscriptionStatus === 'pending_payment' || pendingRequest?.status === 'pending';

  const waTarget = normalizeWaNumber(config.adminWhatsapp || '6282360815136');
  const displayWa = waTarget.startsWith('62') ? `0${waTarget.slice(2)}` : waTarget;

  const defaultWaMessage = `Halo Admin, saya sudah membayar ${formattedPrice} lewat QRIS ${config.qrisMerchantName} untuk perpanjang akses AMAN LIVE YOUTUBE.\n\nEmail Akun: ${userDoc.email}\nNama Pengirim: ${pendingRequest?.senderName || senderName || userDoc.displayName}\nBukti Pembayaran: ${pendingRequest?.note || note || '-'}`;

  const [waMessage, setWaMessage] = useState(defaultWaMessage);

  useEffect(() => {
    return () => {
      if (proofPreviewUrl) {
        URL.revokeObjectURL(proofPreviewUrl);
      }
    };
  }, [proofPreviewUrl]);

  const handleProofFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setSubmitError('File bukti pembayaran harus berupa gambar (JPG/PNG/Screenshot).');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setSubmitError('Ukuran gambar maksimal 10 MB.');
      return;
    }
    if (proofPreviewUrl) {
      URL.revokeObjectURL(proofPreviewUrl);
    }
    setSubmitError('');
    setProofFile(file);
    setProofPreviewUrl(URL.createObjectURL(file));
  };

  const handleClearProofFile = () => {
    if (proofPreviewUrl) {
      URL.revokeObjectURL(proofPreviewUrl);
    }
    setProofFile(null);
    setProofPreviewUrl(null);
  };

  const handleDownloadQris = () => {
    const anchor = document.createElement('a');
    anchor.href = config.qrisImageUrl;
    anchor.download = `QRIS-LEMARI-KANGBAS-${config.monthlyPriceIdr}.jpg`;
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
    if (!proofFile && !note.trim()) {
      setSubmitError('Lampirkan foto bukti pembayaran atau isi catatan referensi transfer.');
      return;
    }

    const proofSummaryRaw = proofFile
      ? note.trim()
        ? `[Bukti: ${proofFile.name}] ${note.trim()}`
        : `Bukti Foto: ${proofFile.name}`
      : note.trim();
    const safeNote = proofSummaryRaw.slice(0, 300);

    setSubmitError('');
    setSubmitting(true);
    try {
      await onSubmitPayment(senderName.trim().slice(0, 100), safeNote);
      setWaMessage(
        `Halo Admin, saya sudah membayar ${formattedPrice} lewat QRIS ${config.qrisMerchantName} untuk aktivasi bulanan AMAN LIVE YOUTUBE.\n\nEmail Akun: ${userDoc.email}\nNama Pengirim: ${senderName.trim()}\nBukti Pembayaran: ${safeNote}\n(Screenshot bukti pembayaran terlampir)`
      );
    } catch {
      setSubmitError('Gagal mengirim konfirmasi. Silakan coba lagi.');
    } finally {
      setSubmitting(false);
    }
  };

  const canNativeShareFile =
    Boolean(proofFile) &&
    typeof navigator !== 'undefined' &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [proofFile!] });

  const handleShareWithImage = async () => {
    if (!proofFile || typeof navigator.share !== 'function') return;
    try {
      await navigator.share({
        title: `Bukti Bayar ${formattedPrice} - AMAN LIVE YOUTUBE`,
        text: waMessage,
        files: [proofFile],
      });
    } catch {
      // User cancelled share sheet
    }
  };

  const whatsappHref = `https://wa.me/${waTarget}?text=${encodeURIComponent(waMessage)}`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="paywall-title"
      className="fixed inset-0 z-50 bg-[#050A14] overflow-y-auto flex items-center justify-center p-4 sm:p-5"
    >
      <div className="w-full max-w-md bg-[#0E1A18] border-2 border-emerald-500 rounded-2xl p-5 space-y-4 shadow-2xl my-auto">
        {/* Header tanpa tombol tutup / lewati */}
        <div className="text-center space-y-1.5">
          <div className="inline-flex items-center gap-1.5 text-xs font-bold text-amber-400">
            <QrCode className="w-4 h-4" />
            <span>Aktivasi Akses Bulanan Diperlukan</span>
          </div>
          <h2 id="paywall-title" className="text-xl font-bold text-white tracking-tight">
            Bayar {formattedPrice} untuk Melanjutkan
          </h2>
          <p className="text-xs text-slate-200 leading-relaxed">
            Sesi siaran telah berhenti. Silakan scan QRIS di bawah sebesar{' '}
            <span className="font-bold text-emerald-400 font-mono">{formattedPrice}</span> / bulan untuk melanjutkan siaran dengan nyaman dan aman tanpa batas.
          </p>
        </div>

        {/* Kartu QRIS */}
        <div className="bg-white rounded-2xl p-4 text-center space-y-2">
          <div className="text-sm font-bold text-slate-900">{config.qrisMerchantName}</div>
          <div className="text-xs text-slate-600">{config.qrisMerchantSubtitle}</div>
          <div className="mx-auto w-52 max-w-full rounded-xl overflow-hidden border border-slate-200 bg-white">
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
          className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-bold text-white bg-[#172D28] hover:bg-[#1F3C35] border border-emerald-500 rounded-xl transition-colors"
        >
          <Download className="w-4 h-4" />
          Simpan QRIS
        </button>

        {isPending ? (
          <div className="p-4 rounded-xl bg-[#0D2620] border border-emerald-500 space-y-3">
            <div className="text-center space-y-1">
              <div className="inline-flex items-center gap-1.5 text-sm font-bold text-emerald-300">
                <Clock className="w-4 h-4" />
                <span>Menunggu Verifikasi Admin</span>
              </div>
              <p className="text-xs text-slate-200 leading-relaxed">
                Kirim pesan &amp; bukti pembayaran di bawah lewat WhatsApp ke{' '}
                <span className="font-mono font-bold text-white">{displayWa}</span> agar akun Anda segera diaktifkan.
              </p>
            </div>

            {proofPreviewUrl && (
              <div className="p-2.5 rounded-xl bg-[#060D0C] border border-slate-600 flex items-center gap-3">
                <img
                  src={proofPreviewUrl}
                  alt="Preview bukti pembayaran"
                  className="w-14 h-14 object-cover rounded-lg border border-slate-500 shrink-0"
                />
                <div className="min-w-0 text-xs">
                  <div className="font-bold text-emerald-300">Bukti Pembayaran Siap</div>
                  <div className="text-slate-300 truncate">{proofFile?.name}</div>
                </div>
              </div>
            )}

            <div>
              <label htmlFor="wa-message-box" className="block text-xs font-bold text-white">
                Kotak Pesan Konfirmasi WhatsApp
              </label>
              <textarea
                id="wa-message-box"
                rows={4}
                value={waMessage}
                onChange={(e) => setWaMessage(e.target.value)}
                className="mt-1.5 w-full px-3 py-2 text-xs bg-[#060D0C] border border-slate-500 rounded-xl text-white caret-white focus:outline-none focus:border-emerald-400 leading-relaxed"
              />
            </div>

            {canNativeShareFile && (
              <button
                type="button"
                onClick={handleShareWithImage}
                className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-bold text-white bg-[#172D28] hover:bg-[#1F3C35] border border-emerald-400 rounded-xl transition-colors"
              >
                <Share2 className="w-4 h-4" />
                <span>Bagikan Foto Bukti + Pesan ke WA</span>
              </button>
            )}

            <a
              href={whatsappHref}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs sm:text-sm font-bold text-slate-950 bg-emerald-500 hover:bg-emerald-400 rounded-xl transition-colors"
            >
              <MessageCircle className="w-4 h-4" />
              <span>Kirim Pesan WA ke {displayWa}</span>
            </a>

            <p className="text-[11px] text-slate-300 text-center leading-relaxed">
              Jangan lupa lampirkan screenshot bukti transfer di chat WhatsApp jika tidak terkirim otomatis.
            </p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3 pt-1">
            <div>
              <label htmlFor="pay-sender" className="block text-xs font-bold text-white">
                Nama Pengirim (E-Wallet / Rekening)
              </label>
              <input
                id="pay-sender"
                type="text"
                value={senderName}
                onChange={(e) => setSenderName(e.target.value)}
                maxLength={100}
                placeholder="Nama akun yang mentransfer"
                className="mt-1 w-full min-h-[44px] px-3.5 py-2 text-xs bg-[#060D0C] border border-slate-500 rounded-xl text-white caret-white placeholder:text-slate-400 focus:outline-none focus:border-emerald-400"
              />
            </div>

            {/* Kolom Bukti Pembayaran */}
            <div className="space-y-1.5">
              <label htmlFor="pay-proof-file" className="block text-xs font-bold text-white">
                Bukti Pembayaran (Foto / Screenshot Transfer)
              </label>
              {proofPreviewUrl ? (
                <div className="p-2.5 rounded-xl bg-[#060D0C] border border-emerald-500 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <img
                      src={proofPreviewUrl}
                      alt="Preview bukti pembayaran"
                      className="w-12 h-12 object-cover rounded-lg border border-slate-600 shrink-0"
                    />
                    <div className="min-w-0 text-xs">
                      <div className="font-bold text-emerald-300">Bukti Dipilih</div>
                      <div className="text-slate-300 truncate">{proofFile?.name}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleClearProofFile}
                    aria-label="Hapus foto bukti pembayaran"
                    className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg bg-[#4D111B] border border-red-500 text-red-200 hover:bg-red-900 shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <label
                  htmlFor="pay-proof-file"
                  className="w-full min-h-[46px] px-3.5 py-2.5 rounded-xl bg-[#060D0C] border border-dashed border-slate-500 hover:border-emerald-400 flex items-center justify-center gap-2 text-xs font-semibold text-white cursor-pointer transition-colors"
                >
                  <ImagePlus className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>Pilih Foto / Screenshot Bukti Pembayaran</span>
                </label>
              )}
              <input
                id="pay-proof-file"
                type="file"
                accept="image/*"
                onChange={handleProofFileChange}
                className="sr-only"
              />
            </div>

            <div>
              <label htmlFor="pay-note" className="block text-xs font-bold text-white">
                No. Referensi / Detail Bukti (Opsional)
              </label>
              <input
                id="pay-note"
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={240}
                placeholder="Contoh: DANA / Ref QRIS 123456 / 0812xxxx"
                className="mt-1 w-full min-h-[44px] px-3.5 py-2 text-xs bg-[#060D0C] border border-slate-500 rounded-xl text-white caret-white placeholder:text-slate-400 focus:outline-none focus:border-emerald-400"
              />
            </div>

            {submitError && <p className="text-xs font-semibold text-red-400">{submitError}</p>}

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

        <div className="pt-2 border-t border-slate-800 flex items-center justify-between text-xs text-slate-300">
          <span className="truncate max-w-[220px]">{userDoc.email}</span>
          <button
            type="button"
            onClick={onSignOut}
            className="inline-flex items-center gap-1 text-slate-200 hover:text-white whitespace-nowrap shrink-0"
          >
            <LogOut className="w-3.5 h-3.5" />
            Ganti Akun
          </button>
        </div>
      </div>
    </div>
  );
}
