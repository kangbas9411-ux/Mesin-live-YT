import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, LogIn, LogOut, Radio, ShieldCheck } from 'lucide-react';
import {
  getRedirectResult,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import type { DriveInspectResult, StreamQualityMode } from '../shared/mediaHandlers';
import { AdminPanel } from './components/AdminPanel';
import { ControlPanel } from './components/ControlPanel';
import { PreviewPanel } from './components/PreviewPanel';
import { QrisPaywallModal } from './components/QrisPaywallModal';
import {
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  isAdminEmail,
  OperationType,
} from './firebase';
import {
  DEFAULT_APP_CONFIG,
  type AppConfigDoc,
  type PaymentRequestDoc,
  type StreamStatusCode,
  type UserAccountDoc,
} from './types/stream';

type ActiveView = 'panel' | 'admin';

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState('');
  const [showOpenTabFallback, setShowOpenTabFallback] = useState(false);

  const [appConfig, setAppConfig] = useState<AppConfigDoc>(DEFAULT_APP_CONFIG);
  const [userDoc, setUserDoc] = useState<UserAccountDoc | null>(null);
  const [pendingRequest, setPendingRequest] = useState<PaymentRequestDoc | null>(null);

  const [activeView, setActiveView] = useState<ActiveView>('panel');
  const [driveUrl, setDriveUrl] = useState('');
  const [streamKey, setStreamKey] = useState('');
  const [qualityMode, setQualityMode] = useState<StreamQualityMode>('auto');
  const [testingLink, setTestingLink] = useState(false);
  const [startingLive, setStartingLive] = useState(false);
  const [stoppingLive, setStoppingLive] = useState(false);
  const [isLive, setIsLive] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [statusCode, setStatusCode] = useState<StreamStatusCode>('SIAP');
  const [statusDetail, setStatusDetail] = useState('');
  const [previewError, setPreviewError] = useState('');
  const [driveResult, setDriveResult] = useState<DriveInspectResult | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const trialSecondsRef = useRef(0);
  const activeRelayStreamIdRef = useRef<string | null>(null);
  const relayActiveRef = useRef(false);

  const isAdmin = isAdminEmail(firebaseUser?.email, firebaseUser?.emailVerified);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 2600);
  }, []);

  // Auth listener & redirect result handler
  useEffect(() => {
    getRedirectResult(auth).catch((error: unknown) => {
      const msg =
        error instanceof Error
          ? error.message
          : 'Gagal menyelesaikan login Google dari pengalihan.';
      setAuthError(msg);
      setSigningIn(false);
    });

    const unsub = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthReady(true);
      setSigningIn(false);
      if (!user) {
        setUserDoc(null);
        setPendingRequest(null);
        setIsLive(false);
        setActiveView('panel');
      }
    });
    return unsub;
  }, []);

  // Firestore listeners (only active when signed in)
  useEffect(() => {
    if (!firebaseUser) return;

    const configRef = doc(db, 'appConfig', 'settings');
    const unsubConfig = onSnapshot(
      configRef,
      (snap) => {
        if (snap.exists()) {
          const raw = snap.data() as Partial<AppConfigDoc>;
          const normalizedWa = raw.adminWhatsapp?.replace(/\D/g, '');
          const safeWa =
            normalizedWa === '6285266709411' || normalizedWa === '085266709411'
              ? DEFAULT_APP_CONFIG.adminWhatsapp
              : raw.adminWhatsapp;
          setAppConfig({
            ...DEFAULT_APP_CONFIG,
            ...raw,
            ...(safeWa !== undefined ? { adminWhatsapp: safeWa } : {}),
          });
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'appConfig/settings');
      }
    );

    const userRef = doc(db, 'users', firebaseUser.uid);
    const unsubUser = onSnapshot(
      userRef,
      async (snap) => {
        if (snap.exists()) {
          const data = snap.data() as UserAccountDoc;
          setUserDoc(data);
          trialSecondsRef.current = Math.max(trialSecondsRef.current, data.trialSecondsUsed || 0);
        } else {
          try {
            const initialDoc: UserAccountDoc = {
              uid: firebaseUser.uid,
              email: firebaseUser.email || 'user@unknown.com',
              displayName:
                firebaseUser.displayName || firebaseUser.email?.split('@')[0] || 'Pengguna',
              trialSecondsUsed: 0,
              trialExhausted: false,
              subscriptionStatus: 'trial',
              subscriptionExpiresAt: 0,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            };
            await setDoc(userRef, initialDoc);
          } catch (error) {
            handleFirestoreError(error, OperationType.CREATE, `users/${firebaseUser.uid}`);
          }
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, `users/${firebaseUser.uid}`);
      }
    );

    const reqQuery = query(
      collection(db, 'paymentRequests'),
      where('uid', '==', firebaseUser.uid)
    );
    const unsubReq = onSnapshot(
      reqQuery,
      (snap) => {
        if (!snap.empty) {
          const list = snap.docs
            .map((d) => d.data() as PaymentRequestDoc)
            .sort((a, b) => b.id.localeCompare(a.id));
          setPendingRequest(list[0]);
        } else {
          setPendingRequest(null);
        }
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'paymentRequests');
      }
    );

    return () => {
      unsubConfig();
      unsubUser();
      unsubReq();
    };
  }, [firebaseUser]);

  const hasActiveSubscription =
    Boolean(userDoc) &&
    userDoc!.subscriptionStatus === 'active' &&
    userDoc!.subscriptionExpiresAt > Date.now();

  const isTrialExempt = isAdmin || hasActiveSubscription;

  const isPaywallLocked =
    Boolean(firebaseUser) &&
    Boolean(userDoc) &&
    !isTrialExempt &&
    (userDoc!.trialExhausted || userDoc!.trialSecondsUsed >= appConfig.trialSecondsLimit);

  const syncTrialProgress = useCallback(
    async (secondsUsed: number, exhausted: boolean) => {
      if (!firebaseUser || isTrialExempt) return;
      const userRef = doc(db, 'users', firebaseUser.uid);
      try {
        await updateDoc(userRef, {
          trialSecondsUsed: secondsUsed,
          trialExhausted: exhausted,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `users/${firebaseUser.uid}`);
      }
    },
    [firebaseUser, isTrialExempt]
  );

  // Elapsed live timer + automatic 2-minute cutoff for non-admin/non-subscribed users
  useEffect(() => {
    if (!isLive || statusCode !== 'LIVE') return;

    const timer = window.setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);

      if (!isTrialExempt && firebaseUser && userDoc) {
        const nextTrial = trialSecondsRef.current + 1;
        trialSecondsRef.current = nextTrial;

        if (nextTrial >= appConfig.trialSecondsLimit) {
          // Stop live completely at 2 minutes
          window.clearInterval(timer);
          const streamIdToStop = activeRelayStreamIdRef.current;
          activeRelayStreamIdRef.current = null;
          relayActiveRef.current = false;
          fetch('/api/stream/stop', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId: firebaseUser.uid,
              relayStreamId: streamIdToStop,
            }),
          }).catch(() => {});
          setIsLive(false);
          setStatusCode('BERHENTI');
          setStatusDetail(
            `Sesi siaran telah berakhir. Aktifkan langganan bulanan Rp ${appConfig.monthlyPriceIdr.toLocaleString(
              'id-ID'
            )} untuk melanjutkan.`
          );
          void syncTrialProgress(appConfig.trialSecondsLimit, true);
        } else if (nextTrial % 10 === 0) {
          void syncTrialProgress(nextTrial, false);
        }
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [
    isLive,
    statusCode,
    isTrialExempt,
    firebaseUser,
    userDoc,
    appConfig.trialSecondsLimit,
    appConfig.monthlyPriceIdr,
    syncTrialProgress,
  ]);

  // Monitor FFmpeg health while live/preparing so disconnects never leave a fake LIVE badge
  useEffect(() => {
    if (!isLive || !relayActiveRef.current) return;

    const pollIntervalMs = statusCode !== 'LIVE' ? 4000 : 10000;
    const healthTimer = window.setInterval(async () => {
      const params = new URLSearchParams({
        sessionId: firebaseUser?.uid || 'default',
      });
      if (activeRelayStreamIdRef.current) {
        params.set('relayStreamId', activeRelayStreamIdRef.current);
      }

      try {
        const res = await fetch(`/api/stream/health?${params.toString()}`);
        if (!res.ok) return;
        const data = (await res.json()) as {
          alive?: boolean | null;
          status?: string | null;
          detail?: string | null;
          error?: string | null;
        };
        if (data.alive === false) {
          activeRelayStreamIdRef.current = null;
          relayActiveRef.current = false;
          setIsLive(false);
          setStatusCode('GAGAL');
          const msg =
            data.error ||
            'Koneksi streaming FFmpeg terputus atau berhenti. Periksa koneksi / Stream Key YouTube Anda.';
          setStatusDetail(msg);
          notify('Siaran terputus di server.');
          if (!isTrialExempt && firebaseUser) {
            await syncTrialProgress(trialSecondsRef.current, false);
          }
          return;
        }

        if (data.status === 'preparing' || data.status === 'connecting') {
          if (data.detail) {
            setStatusDetail(data.detail);
          }
          return;
        }

        if (data.alive === true) {
          if (statusCode !== 'LIVE') {
            setStatusCode('LIVE');
            setElapsedSeconds(0);
            notify('Siaran langsung aktif ke YouTube.');
          }
          if (data.detail) {
            setStatusDetail(data.detail);
          }
        }
      } catch {
        // Ignore transient browser network hiccup
      }
    }, pollIntervalMs);

    return () => {
      window.clearInterval(healthTimer);
    };
  }, [isLive, statusCode, firebaseUser, isTrialExempt, notify, syncTrialProgress]);

  const handleGoogleSignIn = async () => {
    setAuthError('');
    setShowOpenTabFallback(false);
    setSigningIn(true);
    const isMobile = /iPhone|iPad|iPod|Android|wv|WebView/i.test(navigator.userAgent);
    let isInIframe = false;
    try {
      isInIframe = window.self !== window.top;
    } catch {
      isInIframe = true;
    }

    try {
      if (isMobile && !isInIframe) {
        await signInWithRedirect(auth, googleProvider);
        return;
      }
      await signInWithPopup(auth, googleProvider);
      setSigningIn(false);
    } catch (error: unknown) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code)
          : '';

      if (isInIframe) {
        if (
          code === 'auth/popup-blocked' ||
          code === 'auth/operation-not-supported-in-this-environment'
        ) {
          setShowOpenTabFallback(true);
          setAuthError(
            'Browser HP memblokir jendela login Google di dalam iframe. Izinkan pop-up atau buka aplikasi di tab baru untuk login.'
          );
        } else if (code === 'auth/popup-closed-by-user') {
          setAuthError('Jendela login Google ditutup sebelum selesai.');
        } else {
          const msg =
            error instanceof Error ? error.message : 'Gagal masuk dengan Google. Coba lagi.';
          setAuthError(msg);
          setShowOpenTabFallback(true);
        }
        setSigningIn(false);
        return;
      }

      if (code === 'auth/popup-blocked' || code === 'auth/popup-closed-by-user') {
        try {
          await signInWithRedirect(auth, googleProvider);
          return;
        } catch (redirectError: unknown) {
          const msg =
            redirectError instanceof Error
              ? redirectError.message
              : 'Gagal masuk dengan Google. Coba lagi.';
          setAuthError(msg);
        }
      } else {
        const msg =
          error instanceof Error ? error.message : 'Gagal masuk dengan Google. Coba lagi.';
        setAuthError(msg);
      }
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    if (isLive) {
      const streamIdToStop = activeRelayStreamIdRef.current;
      activeRelayStreamIdRef.current = null;
      relayActiveRef.current = false;
      fetch('/api/stream/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: firebaseUser?.uid || 'default',
          relayStreamId: streamIdToStop,
        }),
      }).catch(() => {});
      setIsLive(false);
    }
    await signOut(auth);
  };

  const handleTestLink = async (): Promise<DriveInspectResult | null> => {
    if (isPaywallLocked) return null;
    setTestingLink(true);
    setStatusCode('MEMERIKSA');
    setStatusDetail('');
    setPreviewError('');

    try {
      const res = await fetch('/api/drive/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: driveUrl }),
      });
      const data = await res.json();

      if (!res.ok) {
        const msg = data.error || 'Tautan Google Drive tidak valid.';
        setStatusCode('GAGAL');
        setStatusDetail(msg);
        setPreviewError(msg);
        setDriveResult(null);
        return null;
      }

      const result = data as DriveInspectResult;
      setDriveResult(result);
      setStatusCode(result.isPubliclyAccessible ? 'LINK VALID' : 'GAGAL');
      setStatusDetail(
        result.isPubliclyAccessible
          ? `File "${result.name}" terdeteksi dan pratinjau siap diputar.`
          : 'File terdeteksi, tetapi akses link belum diatur ke Siapa saja yang memiliki link – Pelihat (Viewer).'
      );
      if (!result.isPubliclyAccessible) {
        setPreviewError(
          'Pastikan izin berbagi Google Drive diatur menjadi: Siapa saja yang memiliki link - Pelihat (Viewer).'
        );
      }
      return result;
    } catch {
      const msg = 'Gagal memeriksa tautan Google Drive. Periksa koneksi internet.';
      setStatusCode('GAGAL');
      setStatusDetail(msg);
      setPreviewError(msg);
      return null;
    } finally {
      setTestingLink(false);
    }
  };

  const handleStartLive = async () => {
    if (isPaywallLocked) return;
    if (!driveUrl.trim() || !streamKey.trim()) return;
    setStartingLive(true);

    try {
      let inspected = driveResult;
      if (!inspected) {
        inspected = await handleTestLink();
      }
      if (!inspected) {
        setStartingLive(false);
        return;
      }

      const res = await fetch('/api/stream/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          driveUrl,
          streamKey,
          qualityMode,
          sessionId: firebaseUser?.uid || 'default',
        }),
      });
      const data = await res.json();

      if (!res.ok) {
        setStatusCode('GAGAL');
        setStatusDetail(data.error || 'Gagal memulai siaran.');
        notify(data.error || 'Gagal memulai siaran.');
        return;
      }

      activeRelayStreamIdRef.current =
        typeof data.relayStreamId === 'string' && data.relayStreamId ? data.relayStreamId : null;
      relayActiveRef.current = Boolean(data.relayActive);
      const isPreparing =
        data.streamStatus === 'preparing' || data.streamStatus === 'connecting';
      setIsLive(true);
      setElapsedSeconds(0);
      setStatusCode(isPreparing ? 'MEMERIKSA' : 'LIVE');
      setStatusDetail(data.message || 'Siaran aktif.');
      notify(isPreparing ? 'Menyiapkan video & koneksi YouTube...' : 'Siaran dimulai.');
    } catch {
      setStatusCode('GAGAL');
      setStatusDetail('Gagal menghubungi endpoint mulai siaran.');
    } finally {
      setStartingLive(false);
    }
  };

  const handleStopLive = async () => {
    setStoppingLive(true);
    const streamIdToStop = activeRelayStreamIdRef.current;
    activeRelayStreamIdRef.current = null;
    relayActiveRef.current = false;
    try {
      const res = await fetch('/api/stream/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: firebaseUser?.uid || 'default',
          relayStreamId: streamIdToStop,
        }),
      });
      const data = await res.json();
      setIsLive(false);
      setStatusCode('BERHENTI');
      setStatusDetail(data.message || 'Siaran dihentikan.');
      if (!isTrialExempt && firebaseUser) {
        await syncTrialProgress(trialSecondsRef.current, false);
      }
      notify('Siaran dihentikan.');
    } catch {
      setIsLive(false);
      setStatusCode('BERHENTI');
      setStatusDetail('Siaran dihentikan.');
    } finally {
      setStoppingLive(false);
    }
  };

  const handleSubmitPayment = async (senderName: string, note: string) => {
    if (!firebaseUser || !userDoc) return;
    const reqId = `pay_${firebaseUser.uid}_${Date.now()}`;
    const reqRef = doc(db, 'paymentRequests', reqId);
    const userRef = doc(db, 'users', firebaseUser.uid);

    try {
      await setDoc(reqRef, {
        id: reqId,
        uid: firebaseUser.uid,
        email: userDoc.email,
        displayName: userDoc.displayName,
        amountIdr: appConfig.monthlyPriceIdr,
        senderName,
        note,
        status: 'pending',
        reviewedBy: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      await updateDoc(userRef, {
        subscriptionStatus: 'pending_payment',
        updatedAt: serverTimestamp(),
      });
      notify('Konfirmasi pembayaran dicatat. Silakan kirim pesan WA ke admin.');
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `paymentRequests/${reqId}`);
    }
  };

  // 1. Loading Auth
  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#0B1120] text-slate-100 flex items-center justify-center p-6">
        <div className="flex items-center gap-3 text-sm text-slate-300">
          <Loader2 className="w-5 h-5 animate-spin text-blue-400" />
          <span>Memuat sesi AMAN LIVE YOUTUBE...</span>
        </div>
      </div>
    );
  }

  // 2. Mandatory Login Gate
  if (!firebaseUser) {
    return (
      <div className="min-h-screen bg-[#0B1120] text-slate-100 flex flex-col">
        <header className="h-14 md:h-16 bg-[#111827] border-b border-slate-800 px-4 sm:px-6">
          <div className="max-w-5xl mx-auto h-full flex items-center justify-between">
            <span className="text-base sm:text-lg font-bold tracking-tight text-white">
              AMAN LIVE YOUTUBE
            </span>
          </div>
        </header>

        <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
          <section className="w-full max-w-md bg-[#151E2E] border border-slate-700 rounded-2xl p-5 sm:p-6 space-y-4 text-center shadow-xl">
            <div className="w-12 h-12 rounded-2xl bg-[#090F1C] border border-slate-600 flex items-center justify-center mx-auto">
              <Radio className="w-6 h-6 text-blue-400" />
            </div>

            <div className="space-y-1.5">
              <h1 className="text-xl font-bold tracking-tight text-white">
                Masuk ke AMAN LIVE STREAM
              </h1>
              <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                Silakan masuk dengan akun Google Anda terlebih dahulu untuk mengakses pratinjau Google Drive dan panel kontrol siaran YouTube.
              </p>
            </div>

            <div className="p-3.5 rounded-xl bg-[#090F1C] border border-slate-700 text-left text-xs text-slate-200 space-y-1.5">
              <div>· Siarkan live dengan nyaman dan aman langsung dari Google Drive.</div>
              <div>· Cek pratinjau video lebih dulu sebelum menekan mulai live.</div>
              <div>· Stream Key tidak disimpan permanen demi keamanan akun Anda.</div>
            </div>

            {authError && (
              <div className="p-3 rounded-xl bg-[#4D111B] border border-[#E11D48] text-xs text-red-200 space-y-2">
                <div>{authError}</div>
                {showOpenTabFallback && (
                  <a
                    href={window.location.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center px-3 py-1.5 rounded-lg bg-white text-slate-950 font-semibold hover:bg-slate-100 transition-colors"
                  >
                    Buka di Tab Baru untuk Login
                  </a>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={handleGoogleSignIn}
              disabled={signingIn}
              className="w-full min-h-[48px] inline-flex items-center justify-center gap-2.5 px-5 py-3 text-sm font-semibold text-slate-950 bg-white hover:bg-slate-100 disabled:opacity-50 rounded-xl transition-colors"
            >
              {signingIn ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <LogIn className="w-4 h-4" />
              )}
              <span>{signingIn ? 'Menghubungkan Google...' : 'Masuk dengan Google'}</span>
            </button>
          </section>
        </main>
      </div>
    );
  }

  const accessLabel = isAdmin
    ? 'Akses Admin Penuh'
    : hasActiveSubscription
    ? 'Langganan Bulanan Aktif'
    : 'Siap Siaran';

  return (
    <div className="min-h-screen flex flex-col bg-[#090E1A] text-white">
      {/* Top Bar: solid tanpa tombol Deploy di pojok kanan atas */}
      <header className="sticky top-0 z-30 h-14 bg-[#111927] border-b border-slate-700 px-4 sm:px-6 lg:px-8">
        <div className="max-w-7xl mx-auto h-full flex items-center justify-between gap-4">
          <a
            href="#panel"
            onClick={(e) => {
              e.preventDefault();
              setActiveView('panel');
            }}
            className="text-base sm:text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0"
          >
            AMAN LIVE YOUTUBE
          </a>

          <div className="flex items-center gap-2.5 shrink-0">
            {isAdmin && (
              <button
                type="button"
                onClick={() => setActiveView(activeView === 'panel' ? 'admin' : 'panel')}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                {activeView === 'panel' ? 'Panel Admin' : 'Kembali ke Siaran'}
              </button>
            )}

            <button
              type="button"
              onClick={handleSignOut}
              aria-label="Keluar akun"
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-800 hover:bg-slate-700 border border-slate-600 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Keluar</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 w-full max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-4 lg:py-6">
        {isAdmin && activeView === 'admin' ? (
          <AdminPanel
            adminEmail={firebaseUser.email || ''}
            config={appConfig}
            onNotify={notify}
          />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4 md:gap-5 lg:gap-6 items-start">
            <div className="md:col-span-7 min-w-0 md:sticky md:top-20">
              <PreviewPanel
                driveResult={driveResult}
                testingLink={testingLink}
                errorMsg={previewError}
              />
            </div>

            <div className="md:col-span-5 min-w-0">
              <ControlPanel
                driveUrl={driveUrl}
                onChangeDriveUrl={(v) => {
                  setDriveUrl(v);
                  if (statusCode !== 'SIAP') setStatusCode('SIAP');
                }}
                streamKey={streamKey}
                onChangeStreamKey={setStreamKey}
                qualityMode={qualityMode}
                onChangeQualityMode={setQualityMode}
                onTestLink={handleTestLink}
                onStartLive={handleStartLive}
                onStopLive={handleStopLive}
                testingLink={testingLink}
                startingLive={startingLive}
                stoppingLive={stoppingLive}
                isLive={isLive}
                statusCode={statusCode}
                statusDetail={statusDetail}
                elapsedSeconds={elapsedSeconds}
                accessLabel={accessLabel}
              />
            </div>
          </div>
        )}
      </main>

      <footer className="border-t border-slate-700 bg-[#111927] px-4 sm:px-6 lg:px-8 py-3 text-xs text-slate-300">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
          <span>AMAN LIVE YOUTUBE · {firebaseUser.email}</span>
          <span className="font-mono">v1.0</span>
        </div>
      </footer>

      {/* Non-skippable QRIS Paywall when 2-minute trial expires */}
      {isPaywallLocked && userDoc && (
        <QrisPaywallModal
          config={appConfig}
          userDoc={userDoc}
          pendingRequest={pendingRequest}
          onSubmitPayment={handleSubmitPayment}
          onSignOut={handleSignOut}
        />
      )}

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 bg-slate-800 text-white text-xs font-medium px-4 py-2.5 rounded-xl shadow-lg border border-slate-700"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
