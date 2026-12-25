import { useEffect, useState } from 'react';
import {
  Check,
  Loader2,
  RotateCcw,
  Save,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import {
  collection,
  doc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import type {
  AppConfigDoc,
  PaymentRequestDoc,
  UserAccountDoc,
} from '../types/stream';

interface AdminPanelProps {
  adminEmail: string;
  config: AppConfigDoc;
  onNotify: (msg: string) => void;
  getAuthToken: () => Promise<string | null>;
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function formatExpiry(ms: number): string {
  if (!ms || ms <= 0) return 'Belum aktif';
  return new Date(ms).toLocaleDateString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function AdminPanel({ adminEmail, config, onNotify, getAuthToken }: AdminPanelProps) {
  const [users, setUsers] = useState<UserAccountDoc[]>([]);
  const [requests, setRequests] = useState<PaymentRequestDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);

  const [autoRestartEnabled, setAutoRestartEnabled] = useState(true);
  const [autoRestartHours, setAutoRestartHours] = useState('10');
  const [autoRestartSecondsTest, setAutoRestartSecondsTest] = useState('0');
  const [savingAutoRestart, setSavingAutoRestart] = useState(false);
  const [autoRestartStatusMsg, setAutoRestartStatusMsg] = useState('');

  const [priceIdr, setPriceIdr] = useState(String(config.monthlyPriceIdr));
  const [trialSeconds, setTrialSeconds] = useState(String(config.trialSecondsLimit));
  const [merchantName, setMerchantName] = useState(config.qrisMerchantName);
  const [merchantSubtitle, setMerchantSubtitle] = useState(config.qrisMerchantSubtitle);
  const [qrisImageUrl, setQrisImageUrl] = useState(config.qrisImageUrl);
  const [adminWhatsapp, setAdminWhatsapp] = useState(config.adminWhatsapp);

  useEffect(() => {
    setPriceIdr(String(config.monthlyPriceIdr));
    setTrialSeconds(String(config.trialSecondsLimit));
    setMerchantName(config.qrisMerchantName);
    setMerchantSubtitle(config.qrisMerchantSubtitle);
    setQrisImageUrl(config.qrisImageUrl);
    setAdminWhatsapp(config.adminWhatsapp);
  }, [config]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const token = await getAuthToken();
      if (!token || cancelled) return;
      try {
        const res = await fetch('/api/stream/settings', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          settings?: {
            autoRestartEnabled?: boolean;
            autoRestartIntervalHours?: number;
            autoRestartIntervalSeconds?: number;
          };
        };
        if (data.settings && !cancelled) {
          setAutoRestartEnabled(data.settings.autoRestartEnabled !== false);
          const hrs = data.settings.autoRestartIntervalHours ?? 10;
          const secs = data.settings.autoRestartIntervalSeconds ?? 36000;
          setAutoRestartHours(String(hrs >= 1 ? hrs : 10));
          setAutoRestartSecondsTest(secs < 3600 ? String(secs) : '0');
        }
      } catch {
        // Ignore initial relay settings read failure
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getAuthToken]);

  useEffect(() => {
    const unsubUsers = onSnapshot(
      collection(db, 'users'),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as UserAccountDoc);
        list.sort((a, b) => a.email.localeCompare(b.email));
        setUsers(list);
        setLoading(false);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'users');
      }
    );

    const reqQuery = query(
      collection(db, 'paymentRequests'),
      orderBy('createdAt', 'desc')
    );
    const unsubReqs = onSnapshot(
      reqQuery,
      (snap) => {
        const list = snap.docs.map((d) => d.data() as PaymentRequestDoc);
        setRequests(list);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'paymentRequests');
      }
    );

    return () => {
      unsubUsers();
      unsubReqs();
    };
  }, []);

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const numericPrice = Math.max(1000, Number(priceIdr) || 50000);
    const numericTrial = Math.min(3600, Math.max(30, Number(trialSeconds) || 120));

    setSavingConfig(true);
    try {
      await setDoc(doc(db, 'appConfig', 'settings'), {
        monthlyPriceIdr: numericPrice,
        trialSecondsLimit: numericTrial,
        qrisMerchantName: merchantName.trim() || 'LEMARI KANGBAS',
        qrisMerchantSubtitle:
          merchantSubtitle.trim() || 'QRIS Nasional · admin@kangbas.my.id',
        qrisImageUrl: qrisImageUrl.trim() || '/qris-lemari-kangbas.jpg',
        adminWhatsapp: adminWhatsapp.trim(),
        updatedAt: serverTimestamp(),
      });
      onNotify('Pengaturan aplikasi disimpan.');
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'appConfig/settings');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSaveAutoRestart = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingAutoRestart(true);
    setAutoRestartStatusMsg('');
    try {
      const token = await getAuthToken();
      if (!token) {
        setAutoRestartStatusMsg('Token autentikasi tidak tersedia.');
        return;
      }
      const testSec = Number(autoRestartSecondsTest);
      const hrs = Math.max(0.25, Number(autoRestartHours) || 10);
      const payload =
        Number.isFinite(testSec) && testSec >= 15
          ? { autoRestartEnabled, autoRestartIntervalSeconds: Math.round(testSec) }
          : { autoRestartEnabled, autoRestartIntervalHours: hrs };

      const res = await fetch('/api/stream/settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        settings?: {
          autoRestartIntervalHours?: number;
          autoRestartIntervalSeconds?: number;
        };
      };
      if (!res.ok) {
        setAutoRestartStatusMsg(data.error || 'Gagal menyimpan pengaturan auto-restart server.');
        return;
      }
      const msg =
        data.settings && (data.settings.autoRestartIntervalSeconds ?? 36000) < 3600
          ? `Pengaturan auto-restart server disimpan (${data.settings.autoRestartIntervalSeconds} detik).`
          : `Pengaturan auto-restart server disimpan (${data.settings?.autoRestartIntervalHours ?? hrs} jam).`;
      setAutoRestartStatusMsg(msg);
      onNotify(msg);
    } catch {
      setAutoRestartStatusMsg('Gagal menghubungi server untuk menyimpan pengaturan auto-restart.');
    } finally {
      setSavingAutoRestart(false);
    }
  };

  const handleApproveRequest = async (req: PaymentRequestDoc) => {
    try {
      const expiresAt = Date.now() + THIRTY_DAYS_MS;
      await updateDoc(doc(db, 'paymentRequests', req.id), {
        status: 'approved',
        reviewedBy: adminEmail,
        updatedAt: serverTimestamp(),
      });
      await updateDoc(doc(db, 'users', req.uid), {
        subscriptionStatus: 'active',
        subscriptionExpiresAt: expiresAt,
        updatedAt: serverTimestamp(),
      });
      onNotify(`Langganan 30 hari diaktifkan untuk ${req.email}.`);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `paymentRequests/${req.id}`);
    }
  };

  const handleRejectRequest = async (req: PaymentRequestDoc) => {
    try {
      await updateDoc(doc(db, 'paymentRequests', req.id), {
        status: 'rejected',
        reviewedBy: adminEmail,
        updatedAt: serverTimestamp(),
      });
      await updateDoc(doc(db, 'users', req.uid), {
        subscriptionStatus: 'expired',
        updatedAt: serverTimestamp(),
      });
      onNotify(`Permintaan ${req.email} ditolak.`);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `paymentRequests/${req.id}`);
    }
  };

  const handleActivateUser30Days = async (user: UserAccountDoc) => {
    try {
      const base =
        user.subscriptionExpiresAt > Date.now() ? user.subscriptionExpiresAt : Date.now();
      await updateDoc(doc(db, 'users', user.uid), {
        subscriptionStatus: 'active',
        subscriptionExpiresAt: base + THIRTY_DAYS_MS,
        updatedAt: serverTimestamp(),
      });
      onNotify(`Akses 30 hari diaktifkan untuk ${user.email}.`);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${user.uid}`);
    }
  };

  const handleResetTrialUser = async (user: UserAccountDoc) => {
    try {
      await updateDoc(doc(db, 'users', user.uid), {
        trialSecondsUsed: 0,
        trialExhausted: false,
        subscriptionStatus: 'trial',
        subscriptionExpiresAt: 0,
        updatedAt: serverTimestamp(),
      });
      onNotify(`Masa coba 2 menit direset untuk ${user.email}.`);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${user.uid}`);
    }
  };

  const pendingRequests = requests.filter((r) => r.status === 'pending');

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-400">
            <ShieldCheck className="w-4 h-4" />
            <span>Akses Admin Terverifikasi · {adminEmail}</span>
          </div>
          <h1 className="mt-1 text-2xl font-bold text-white tracking-tight">
            Panel Manajemen Admin
          </h1>
          <p className="mt-1 text-xs sm:text-sm text-slate-400">
            Hanya kangbas9411@gmail.com dan tomyabdy@gmail.com yang dapat menyetujui pembayaran QRIS dan mengatur aplikasi ini.
          </p>
        </div>
      </div>

      {/* Antrean Konfirmasi Pembayaran QRIS */}
      <section className="bg-[#161F30] border border-slate-800 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-bold text-white">
              Konfirmasi Pembayaran QRIS Masuk
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Setujui setelah dana Rp {config.monthlyPriceIdr.toLocaleString('id-ID')} masuk ke {config.qrisMerchantName}.
            </p>
          </div>
          <span className="font-mono tabular-nums text-xs font-semibold text-amber-400">
            {pendingRequests.length} menunggu
          </span>
        </div>

        {pendingRequests.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-400">
            Belum ada permintaan konfirmasi pembayaran baru saat ini.
          </div>
        ) : (
          <div className="divide-y divide-slate-800">
            {pendingRequests.map((req) => (
              <div
                key={req.id}
                className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="space-y-1 min-w-0">
                  <div className="text-sm font-semibold text-white truncate">
                    {req.senderName} ·{' '}
                    <span className="font-mono text-emerald-400">
                      Rp {req.amountIdr.toLocaleString('id-ID')}
                    </span>
                  </div>
                  <div className="text-xs text-slate-400 truncate">
                    Akun: {req.email} {req.note ? `· Catatan: ${req.note}` : ''}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleApproveRequest(req)}
                    className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-xl transition-colors whitespace-nowrap"
                  >
                    <Check className="w-3.5 h-3.5" />
                    Aktifkan 30 Hari
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRejectRequest(req)}
                    className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-300 bg-red-950/60 hover:bg-red-900/60 border border-red-800/60 rounded-xl transition-colors whitespace-nowrap"
                  >
                    <X className="w-3.5 h-3.5" />
                    Tolak
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Daftar Pengguna & Masa Aktif */}
      <section className="bg-[#161F30] border border-slate-800 rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <h2 className="text-sm font-bold text-white">Daftar Pengguna Terdaftar</h2>
          <span className="font-mono tabular-nums text-xs text-slate-400">
            {users.length} akun
          </span>
        </div>

        {loading ? (
          <div className="p-6 text-center text-xs text-slate-400">Memuat data pengguna...</div>
        ) : users.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-400">
            Belum ada pengguna lain yang masuk.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-[#0F172A] border-b border-slate-800 text-slate-400 font-semibold">
                  <th className="py-3 px-5">Email Pengguna</th>
                  <th className="py-3 px-4">Pemakaian Trial</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Berlaku Hingga</th>
                  <th className="py-3 px-5 text-right">Kontrol Admin</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800 text-slate-200">
                {users.map((u) => {
                  const activeValid =
                    u.subscriptionStatus === 'active' && u.subscriptionExpiresAt > Date.now();
                  return (
                    <tr key={u.uid} className="hover:bg-slate-800/30">
                      <td className="py-3 px-5 font-mono">{u.email}</td>
                      <td className="py-3 px-4 font-mono tabular-nums">
                        {u.trialSecondsUsed}s / {config.trialSecondsLimit}s
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`font-semibold ${
                            activeValid
                              ? 'text-emerald-400'
                              : u.subscriptionStatus === 'pending_payment'
                              ? 'text-amber-400'
                              : u.trialExhausted
                              ? 'text-red-400'
                              : 'text-slate-300'
                          }`}
                        >
                          {activeValid
                            ? 'Aktif'
                            : u.subscriptionStatus === 'pending_payment'
                            ? 'Menunggu ACC'
                            : u.trialExhausted
                            ? 'Terkunci QRIS'
                            : 'Masa Coba'}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-mono tabular-nums text-slate-300">
                        {activeValid ? formatExpiry(u.subscriptionExpiresAt) : '—'}
                      </td>
                      <td className="py-3 px-5 text-right">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleActivateUser30Days(u)}
                            className="min-h-[36px] inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg transition-colors whitespace-nowrap"
                          >
                            <UserCheck className="w-3.5 h-3.5" />
                            +30 Hari
                          </button>
                          <button
                            type="button"
                            onClick={() => handleResetTrialUser(u)}
                            className="min-h-[36px] inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-200 bg-[#0F172A] border border-slate-700 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            Reset
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Pengaturan Harga, Durasi Trial, dan QRIS */}
      <form
        onSubmit={handleSaveConfig}
        className="bg-[#161F30] border border-slate-800 rounded-2xl p-5 sm:p-6 space-y-4"
      >
        <h2 className="text-sm font-bold text-white">Pengaturan Langganan &amp; QRIS</h2>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="cfg-price" className="block text-xs font-semibold text-slate-300">
              Harga Bulanan (IDR)
            </label>
            <input
              id="cfg-price"
              type="number"
              min={1000}
              value={priceIdr}
              onChange={(e) => setPriceIdr(e.target.value)}
              className="mt-1 w-full min-h-[42px] px-3 py-2 text-sm font-mono bg-[#0F172A] border border-slate-700 rounded-xl text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label htmlFor="cfg-trial" className="block text-xs font-semibold text-slate-300">
              Batas Waktu Uji Coba (Detik · 120 = 2 Menit)
            </label>
            <input
              id="cfg-trial"
              type="number"
              min={30}
              max={3600}
              value={trialSeconds}
              onChange={(e) => setTrialSeconds(e.target.value)}
              className="mt-1 w-full min-h-[42px] px-3 py-2 text-sm font-mono bg-[#0F172A] border border-slate-700 rounded-xl text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label htmlFor="cfg-merchant" className="block text-xs font-semibold text-slate-300">
              Nama Merchant QRIS
            </label>
            <input
              id="cfg-merchant"
              type="text"
              value={merchantName}
              onChange={(e) => setMerchantName(e.target.value)}
              className="mt-1 w-full min-h-[42px] px-3 py-2 text-sm bg-[#0F172A] border border-slate-700 rounded-xl text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label htmlFor="cfg-sub" className="block text-xs font-semibold text-slate-300">
              Subjudul Merchant QRIS
            </label>
            <input
              id="cfg-sub"
              type="text"
              value={merchantSubtitle}
              onChange={(e) => setMerchantSubtitle(e.target.value)}
              className="mt-1 w-full min-h-[42px] px-3 py-2 text-sm bg-[#0F172A] border border-slate-700 rounded-xl text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label htmlFor="cfg-qris-url" className="block text-xs font-semibold text-slate-300">
              URL Gambar QRIS
            </label>
            <input
              id="cfg-qris-url"
              type="text"
              value={qrisImageUrl}
              onChange={(e) => setQrisImageUrl(e.target.value)}
              className="mt-1 w-full min-h-[42px] px-3 py-2 text-sm font-mono bg-[#0F172A] border border-slate-700 rounded-xl text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label htmlFor="cfg-wa" className="block text-xs font-semibold text-slate-300">
              No. WhatsApp Konfirmasi (Opsional, contoh: 62812...)
            </label>
            <input
              id="cfg-wa"
              type="text"
              value={adminWhatsapp}
              onChange={(e) => setAdminWhatsapp(e.target.value)}
              placeholder="62812xxxxxxxx"
              className="mt-1 w-full min-h-[42px] px-3 py-2 text-sm font-mono bg-[#0F172A] border border-slate-700 rounded-xl text-white focus:outline-none focus:border-blue-500"
            />
          </div>
        </div>

        <button
          type="submit"
          disabled={savingConfig}
          className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-xs font-semibold text-white bg-[#3B76B8] hover:bg-[#4A88CC] disabled:opacity-50 rounded-xl transition-colors"
        >
          {savingConfig ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Simpan Pengaturan Admin
        </button>
      </form>

      {/* Pengaturan Batas Auto-Restart Server (Default 10 Jam) */}
      <form
        onSubmit={handleSaveAutoRestart}
        className="bg-[#161F30] border border-slate-800 rounded-2xl p-5 sm:p-6 space-y-4"
      >
        <div>
          <h2 className="text-sm font-bold text-white">Pengaturan Batas Auto-Restart Server</h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Timer berjalan penuh di server relay agar live 10 jam tetap ter-restart bersih meski browser ditutup.
          </p>
        </div>

        <label className="inline-flex items-center gap-2.5 text-xs font-semibold text-slate-200 cursor-pointer">
          <input
            type="checkbox"
            checked={autoRestartEnabled}
            onChange={(e) => setAutoRestartEnabled(e.target.checked)}
            className="w-4 h-4 rounded border-slate-600 bg-[#0F172A] text-emerald-500"
          />
          <span>Aktifkan Auto-Restart Sesi Berkala</span>
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="cfg-restart-hrs" className="block text-xs font-semibold text-slate-300">
              Batas Durasi Auto-Restart (Jam · Default 10)
            </label>
            <input
              id="cfg-restart-hrs"
              type="number"
              step="0.5"
              min={0.5}
              max={168}
              value={autoRestartHours}
              onChange={(e) => setAutoRestartHours(e.target.value)}
              className="mt-1 w-full min-h-[42px] px-3 py-2 text-sm font-mono bg-[#0F172A] border border-slate-700 rounded-xl text-white focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label htmlFor="cfg-restart-sec" className="block text-xs font-semibold text-slate-300">
              Override Uji Cepat (Detik · Min 15, 0 = Pakai Jam)
            </label>
            <input
              id="cfg-restart-sec"
              type="number"
              min={0}
              max={86400}
              value={autoRestartSecondsTest}
              onChange={(e) => setAutoRestartSecondsTest(e.target.value)}
              className="mt-1 w-full min-h-[42px] px-3 py-2 text-sm font-mono bg-[#0F172A] border border-slate-700 rounded-xl text-white focus:outline-none focus:border-blue-500"
            />
          </div>
        </div>

        {autoRestartStatusMsg && (
          <p className="text-xs text-emerald-300">{autoRestartStatusMsg}</p>
        )}

        <button
          type="submit"
          disabled={savingAutoRestart}
          className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 rounded-xl transition-colors"
        >
          {savingAutoRestart ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          Simpan Batas Auto-Restart
        </button>
      </form>
    </div>
  );
}
