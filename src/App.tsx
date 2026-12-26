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
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  isValidStreamKey,
  normalizeStreamQualityMode,
  type DriveInspectResult,
  type StreamQualityMode,
} from '../shared/mediaHandlers';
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
  type LiveSessionDoc,
  type PaymentRequestDoc,
  type StreamHealthLevel,
  type StreamLifecycleStatus,
  type StreamMonitoringSnapshot,
  type StreamStatusCode,
  type UserAccountDoc,
} from './types/stream';

type ActiveView = 'panel' | 'admin';

function removeLegacyLocalLiveSession(uid: string): void {
  try {
    window.localStorage.removeItem(`amanlive_active_session_v1_${uid}`);
  } catch {
    // Ignore storage errors
  }
}

function normalizeLifecycleStatus(raw: unknown): StreamLifecycleStatus | null {
  switch (raw) {
    case 'LIVE AKTIF':
    case 'MEMULIHKAN SESI':
    case 'PERSIAPAN AUTO-RESTART':
    case 'AUTO-RESTART BERHASIL':
    case 'AUTO-RESTART GAGAL':
    case 'STOP MANUAL':
      return raw;
    default:
      return null;
  }
}

function evaluateStreamHealth(
  isLive: boolean,
  statusCode: StreamStatusCode,
  monitoring: StreamMonitoringSnapshot | null
): { level: StreamHealthLevel; hint: string } {
  if (!isLive) {
    return { level: 'idle', hint: '' };
  }
  if (statusCode !== 'LIVE') {
    return {
      level: 'connecting',
      hint: 'Menunggu aliran frame pertama ke YouTube Live...',
    };
  }
  if (!monitoring) {
    return {
      level: 'good',
      hint: 'Aliran siaran aktif ke YouTube.',
    };
  }

  const reasons: string[] = [];
  if (typeof monitoring.speed === 'number' && monitoring.speed < 0.92) {
    reasons.push(`Speed FFmpeg lambat (${monitoring.speed.toFixed(2)}x)`);
  }
  if (
    (monitoring.reconnectAttempts ?? 0) > 0 ||
    /menyambung ulang|terputus/i.test(monitoring.youtubeConnection || '')
  ) {
    reasons.push(monitoring.youtubeConnection || 'Koneksi sedang menyambung ulang');
  }
  if (
    typeof monitoring.bitrateKbps === 'number' &&
    monitoring.bitrateKbps > 0 &&
    monitoring.bitrateKbps < 350
  ) {
    reasons.push(`Bitrate video terlalu rendah (${monitoring.bitrateKbps} kbps)`);
  }
  if (
    typeof monitoring.uploadMbps === 'number' &&
    monitoring.uploadMbps > 0 &&
    typeof monitoring.bitrateKbps === 'number' &&
    monitoring.bitrateKbps / 1000 > monitoring.uploadMbps * 0.9
  ) {
    reasons.push(`Bitrate mendekati batas upload (${monitoring.uploadMbps} Mbps)`);
  }
  if (
    typeof monitoring.cpuPercent === 'number' &&
    monitoring.cpuPercent >= 95 &&
    typeof monitoring.speed === 'number' &&
    monitoring.speed < 0.98
  ) {
    reasons.push(`CPU server penuh (${monitoring.cpuPercent}%)`);
  }
  if (typeof monitoring.dropFrames === 'number' && monitoring.dropFrames > 30) {
    reasons.push(`Frame drop tinggi (${monitoring.dropFrames})`);
  }

  if (reasons.length > 0) {
    return {
      level: 'poor',
      hint: reasons.join(' · '),
    };
  }

  const okParts = [
    typeof monitoring.bitrateKbps === 'number' && monitoring.bitrateKbps > 0
      ? `${monitoring.bitrateKbps} kbps`
      : null,
    typeof monitoring.fps === 'number' && monitoring.fps > 0
      ? `${monitoring.fps} fps`
      : null,
    typeof monitoring.speed === 'number' ? `Speed ${monitoring.speed.toFixed(2)}x` : null,
  ].filter(Boolean);

  return {
    level: 'good',
    hint:
      okParts.length > 0
        ? `Koneksi lancar ke YouTube (${okParts.join(' · ')})`
        : 'Koneksi stabil ke YouTube.',
  };
}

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
  const [monitoring, setMonitoring] = useState<StreamMonitoringSnapshot | null>(null);
  const [lifecycleStatus, setLifecycleStatus] = useState<StreamLifecycleStatus | null>(null);
  const [sessionStartedAtMs, setSessionStartedAtMs] = useState<number | null>(null);
  const [backendWarning, setBackendWarning] = useState('');
  const [toast, setToast] = useState<string | null>(null);

  const trialSecondsRef = useRef(0);
  const activeRelayStreamIdRef = useRef<string | null>(null);
  const relayActiveRef = useRef(false);
  const liveStartedAtMsRef = useRef<number | null>(null);
  const restoredUidRef = useRef<string | null>(null);

  const isAdmin = isAdminEmail(firebaseUser?.email, firebaseUser?.emailVerified);

  const getAuthToken = useCallback(async (): Promise<string | null> => {
    const user = auth.currentUser || firebaseUser;
    if (!user) return null;
    try {
      return await user.getIdToken();
    } catch {
      return null;
    }
  }, [firebaseUser]);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 2600);
  }, []);

  const persistActiveLiveSession = useCallback(
    async (
      uid: string,
      payload: {
        driveUrl: string;
        qualityMode: StreamQualityMode;
        relayStreamId: string;
        relayActive: boolean;
        streamStatus: 'preparing' | 'connecting' | 'live';
        startedAtMs: number;
      }
    ) => {
      removeLegacyLocalLiveSession(uid);
      const sessionRef = doc(db, 'liveSessions', uid);
      try {
        await deleteDoc(sessionRef).catch(() => {});
        await setDoc(sessionRef, {
          uid,
          driveUrl: payload.driveUrl.trim().slice(0, 1000),
          qualityMode: payload.qualityMode,
          relayStreamId: payload.relayStreamId.slice(0, 80),
          relayActive: payload.relayActive,
          streamStatus: payload.streamStatus,
          startedAtMs: payload.startedAtMs,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, `liveSessions/${uid}`);
      }
    },
    []
  );

  const clearActiveLiveSession = useCallback(async (uid?: string | null) => {
    if (!uid) return;
    removeLegacyLocalLiveSession(uid);
    const sessionRef = doc(db, 'liveSessions', uid);
    try {
      await deleteDoc(sessionRef);
    } catch {
      // Ignore if metadata doc was already absent
    }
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
        restoredUidRef.current = null;
        activeRelayStreamIdRef.current = null;
        relayActiveRef.current = false;
        liveStartedAtMsRef.current = null;
        setUserDoc(null);
        setPendingRequest(null);
        setIsLive(false);
        setElapsedSeconds(0);
        setSessionStartedAtMs(null);
        setDriveUrl('');
        setStreamKey('');
        setQualityMode('auto');
        setDriveResult(null);
        setStatusCode('SIAP');
        setStatusDetail('');
        setPreviewError('');
        setMonitoring(null);
        setLifecycleStatus(null);
        setBackendWarning('');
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

  // Restore active live session from backend/relay on refresh or re-login with the same Firebase account
  useEffect(() => {
    const uid = firebaseUser?.uid;
    if (!uid || restoredUidRef.current === uid) return;
    restoredUidRef.current = uid;
    let cancelled = false;
    removeLegacyLocalLiveSession(uid);

    (async () => {
      setLifecycleStatus('MEMULIHKAN SESI');
      const token = await getAuthToken();
      if (!token || cancelled) {
        if (!cancelled) setLifecycleStatus(null);
        return;
      }

      try {
        const res = await fetch('/api/stream/active', {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (cancelled) return;

        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          active?: boolean;
          relayActive?: boolean;
          backendUnavailable?: boolean;
          error?: string;
          session?: {
            id?: string;
            driveUrl?: string;
            streamKey?: string;
            qualityMode?: string;
            status?: string;
            lifecycleStatus?: string;
            sessionStartedAtMs?: number;
            cycleStartedAtMs?: number;
            nextRestartAtMs?: number | null;
            remainingRestartSeconds?: number | null;
            autoRestartEnabled?: boolean;
            autoRestartIntervalMs?: number;
            autoRestartCount?: number;
            autoRestartState?: string;
            lastRestartAtMs?: number | null;
            lastRestartError?: string | null;
            ffmpegRunning?: boolean;
            ffmpegPid?: number | null;
            youtubeConnection?: string;
            activeTier?: string | null;
            resolution?: string;
            fps?: number;
            videoBitrateKbps?: number;
            reconnectAttempts?: number;
            lastLog?: string;
            metrics?: {
              fps?: number | null;
              bitrateKbps?: number | null;
              bufsizeKbps?: number | null;
              speed?: number | null;
              dropFrames?: number | null;
            };
            system?: {
              cpuPercent?: number;
              ramUsedMb?: number;
              ramTotalMb?: number;
              ramUsedPercent?: number;
              uploadMbps?: number | null;
            } | null;
          } | null;
        };

        if (res.status === 503 || data.backendUnavailable) {
          setBackendWarning(
            data.error ||
              'Server relay sedang tidak terjangkau — data sesi aktif tidak dihapus. Muat ulang saat server relay menyala.'
          );
          try {
            const snap = await getDoc(doc(db, 'liveSessions', uid));
            if (snap.exists() && !cancelled) {
              const meta = snap.data() as LiveSessionDoc;
              setDriveUrl(meta.driveUrl || '');
              setQualityMode(normalizeStreamQualityMode(meta.qualityMode));
              setSessionStartedAtMs(meta.startedAtMs || null);
              setLifecycleStatus('MEMULIHKAN SESI');
              setStatusCode('MEMERIKSA');
              setStatusDetail(
                'Sesi live tercatat aktif sebelumnya, menunggu koneksi server relay kembali normal.'
              );
              return;
            }
          } catch {
            // Keep non-destructive warning
          }
          if (!cancelled) setLifecycleStatus(null);
          return;
        }

        if (!res.ok) {
          setLifecycleStatus(null);
          return;
        }

        setBackendWarning('');

        if (!data.active || !data.session || !isValidStreamKey(data.session.streamKey || '')) {
          activeRelayStreamIdRef.current = null;
          relayActiveRef.current = false;
          liveStartedAtMsRef.current = null;
          setIsLive(false);
          setElapsedSeconds(0);
          setSessionStartedAtMs(null);
          setDriveUrl('');
          setStreamKey('');
          setDriveResult(null);
          setMonitoring(null);
          setLifecycleStatus(null);
          setStatusCode('SIAP');
          setStatusDetail('');
          await clearActiveLiveSession(uid);
          return;
        }

        const s = data.session;
        const startedMs =
          typeof s.sessionStartedAtMs === 'number' && s.sessionStartedAtMs > 0
            ? s.sessionStartedAtMs
            : Date.now();
        const restoredQuality = normalizeStreamQualityMode(s.qualityMode);
        const restoredStatus = s.status || 'live';
        const isPrep =
          restoredStatus === 'preparing' ||
          restoredStatus === 'connecting' ||
          restoredStatus === 'starting';

        activeRelayStreamIdRef.current = s.id || null;
        relayActiveRef.current = Boolean(data.relayActive);
        liveStartedAtMsRef.current = startedMs;

        setDriveUrl(s.driveUrl || '');
        setStreamKey(s.streamKey || '');
        setQualityMode(restoredQuality);
        setSessionStartedAtMs(startedMs);
        setIsLive(true);
        setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedMs) / 1000)));
        setStatusCode(isPrep ? 'MEMERIKSA' : 'LIVE');
        setLifecycleStatus(
          normalizeLifecycleStatus(s.lifecycleStatus) ||
            (isPrep ? 'MEMULIHKAN SESI' : 'LIVE AKTIF')
        );
        setStatusDetail(
          s.lastLog ||
            (isPrep
              ? 'Melanjutkan koneksi siaran ke server YouTube...'
              : 'Sesi siaran live dipulihkan dari server dan masih berjalan.')
        );

        setMonitoring({
          youtubeConnection: s.youtubeConnection || (isPrep ? 'Menghubungkan' : 'Terhubung'),
          streamStatus: restoredStatus,
          lifecycleStatus: s.lifecycleStatus || 'LIVE AKTIF',
          activeTier: s.activeTier || null,
          resolution: s.resolution || null,
          fps: s.metrics?.fps ?? s.fps ?? null,
          bitrateKbps: s.metrics?.bitrateKbps ?? s.videoBitrateKbps ?? null,
          bufsizeKbps: s.metrics?.bufsizeKbps ?? null,
          speed: s.metrics?.speed ?? null,
          uploadMbps: s.system?.uploadMbps ?? null,
          cpuPercent: s.system?.cpuPercent ?? null,
          ramUsedMb: s.system?.ramUsedMb ?? null,
          ramTotalMb: s.system?.ramTotalMb ?? null,
          ramUsedPercent: s.system?.ramUsedPercent ?? null,
          reconnectAttempts: s.reconnectAttempts ?? 0,
          dropFrames: s.metrics?.dropFrames ?? 0,
          sessionStartedAtMs: startedMs,
          cycleStartedAtMs: s.cycleStartedAtMs ?? startedMs,
          nextRestartAtMs: s.nextRestartAtMs ?? null,
          remainingRestartSeconds: s.remainingRestartSeconds ?? null,
          autoRestartEnabled: s.autoRestartEnabled ?? true,
          autoRestartIntervalMs: s.autoRestartIntervalMs ?? 36000000,
          autoRestartCount: s.autoRestartCount ?? 0,
          autoRestartState: s.autoRestartState ?? 'idle',
          lastRestartAtMs: s.lastRestartAtMs ?? null,
          lastRestartError: s.lastRestartError ?? null,
          ffmpegRunning: Boolean(s.ffmpegRunning),
          ffmpegPid: s.ffmpegPid ?? null,
          relayReachable: true,
        });

        if (s.driveUrl) {
          fetch('/api/drive/inspect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: s.driveUrl }),
          })
            .then((r) => (r.ok ? r.json() : null))
            .then((inspected: DriveInspectResult | null) => {
              if (!cancelled && inspected) {
                setDriveResult(inspected);
              }
            })
            .catch(() => {});
        }
      } catch {
        if (!cancelled) {
          setBackendWarning(
            'Tidak dapat menghubungi server untuk memeriksa sesi aktif — data sesi di server tidak dihapus.'
          );
          setLifecycleStatus(null);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (restoredUidRef.current === uid) {
        restoredUidRef.current = null;
      }
    };
  }, [firebaseUser?.uid, getAuthToken, clearActiveLiveSession]);

  // Elapsed live timer + automatic 2-minute cutoff for non-admin/non-subscribed users
  useEffect(() => {
    if (!isLive) return;

    if (!liveStartedAtMsRef.current) {
      liveStartedAtMsRef.current = Date.now();
    }

    const timer = window.setInterval(() => {
      if (liveStartedAtMsRef.current) {
        setElapsedSeconds(
          Math.max(0, Math.floor((Date.now() - liveStartedAtMsRef.current) / 1000))
        );
      } else {
        setElapsedSeconds((prev) => prev + 1);
      }

      if (statusCode === 'LIVE' && !isTrialExempt && firebaseUser && userDoc) {
        const nextTrial = trialSecondsRef.current + 1;
        trialSecondsRef.current = nextTrial;

        if (nextTrial >= appConfig.trialSecondsLimit) {
          window.clearInterval(timer);
          const streamIdToStop = activeRelayStreamIdRef.current;
          activeRelayStreamIdRef.current = null;
          relayActiveRef.current = false;
          liveStartedAtMsRef.current = null;
          void (async () => {
            const token = await getAuthToken();
            fetch('/api/stream/stop', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
              },
              body: JSON.stringify({
                relayStreamId: streamIdToStop,
              }),
            }).catch(() => {});
          })();
          setIsLive(false);
          setElapsedSeconds(0);
          setSessionStartedAtMs(null);
          setDriveUrl('');
          setStreamKey('');
          setDriveResult(null);
          setMonitoring(null);
          setLifecycleStatus('STOP MANUAL');
          setStatusCode('BERHENTI');
          setStatusDetail(
            `Sesi siaran telah berakhir. Aktifkan langganan bulanan Rp ${appConfig.monthlyPriceIdr.toLocaleString(
              'id-ID'
            )} untuk melanjutkan.`
          );
          void clearActiveLiveSession(firebaseUser.uid);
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
    getAuthToken,
    syncTrialProgress,
    clearActiveLiveSession,
  ]);

  // Monitor FFmpeg health & auto-restart lifecycle while live/preparing
  useEffect(() => {
    if (!isLive || !firebaseUser) return;

    const pollIntervalMs = statusCode !== 'LIVE' ? 4000 : 10000;
    const healthTimer = window.setInterval(async () => {
      const token = await getAuthToken();
      if (!token) return;

      const params = new URLSearchParams();
      if (activeRelayStreamIdRef.current) {
        params.set('relayStreamId', activeRelayStreamIdRef.current);
      }

      try {
        const res = await fetch(`/api/stream/health?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          backendUnavailable?: boolean;
          alive?: boolean | null;
          status?: string | null;
          lifecycleStatus?: string | null;
          detail?: string | null;
          error?: string | null;
          monitoring?: StreamMonitoringSnapshot | null;
        };

        if (!res.ok || data.backendUnavailable) {
          setBackendWarning(
            'Koneksi ke server relay terganggu sementara — sesi aktif di server tidak dihapus.'
          );
          setMonitoring((prev) => (prev ? { ...prev, relayReachable: false } : prev));
          return;
        }

        setBackendWarning('');

        if (data.alive === false) {
          activeRelayStreamIdRef.current = null;
          relayActiveRef.current = false;
          liveStartedAtMsRef.current = null;
          setIsLive(false);
          setElapsedSeconds(0);
          setSessionStartedAtMs(null);
          setDriveUrl('');
          setStreamKey('');
          setDriveResult(null);
          setMonitoring(null);
          const nextLifecycle =
            normalizeLifecycleStatus(data.lifecycleStatus) ||
            (data.status === 'error' ? 'AUTO-RESTART GAGAL' : 'STOP MANUAL');
          setLifecycleStatus(nextLifecycle);
          setStatusCode(data.status === 'error' ? 'GAGAL' : 'BERHENTI');
          const msg =
            data.error ||
            'Koneksi streaming FFmpeg terputus atau berhenti. Silakan periksa dan mulai ulang.';
          setStatusDetail(msg);
          notify('Siaran terputus di server.');
          void clearActiveLiveSession(firebaseUser.uid);
          if (!isTrialExempt) {
            await syncTrialProgress(trialSecondsRef.current, false);
          }
          return;
        }

        if (data.monitoring) {
          setMonitoring(data.monitoring);
          if (data.monitoring.sessionStartedAtMs) {
            liveStartedAtMsRef.current = data.monitoring.sessionStartedAtMs;
            setSessionStartedAtMs(data.monitoring.sessionStartedAtMs);
          }
        }

        const nextLifecycle = normalizeLifecycleStatus(
          data.lifecycleStatus || data.monitoring?.lifecycleStatus
        );
        if (nextLifecycle) {
          setLifecycleStatus(nextLifecycle);
        }

        if (data.status === 'preparing' || data.status === 'connecting' || data.status === 'starting') {
          if (statusCode === 'LIVE' && nextLifecycle === 'PERSIAPAN AUTO-RESTART') {
            setStatusCode('MEMERIKSA');
          }
          if (data.detail) {
            setStatusDetail(data.detail);
          }
          return;
        }

        if (data.alive === true) {
          if (statusCode !== 'LIVE') {
            if (!liveStartedAtMsRef.current) {
              liveStartedAtMsRef.current = Date.now();
              setElapsedSeconds(0);
              setSessionStartedAtMs(liveStartedAtMsRef.current);
            }
            setStatusCode('LIVE');
            notify('Siaran langsung aktif ke YouTube.');
            updateDoc(doc(db, 'liveSessions', firebaseUser.uid), {
              streamStatus: 'live',
              updatedAt: serverTimestamp(),
            }).catch(() => {});
          }
          if (data.detail) {
            setStatusDetail(data.detail);
          }
        }
      } catch {
        setBackendWarning(
          'Koneksi ke backend terganggu sementara — sesi aktif di server tidak dihapus.'
        );
      }
    }, pollIntervalMs);

    return () => {
      window.clearInterval(healthTimer);
    };
  }, [
    isLive,
    statusCode,
    firebaseUser,
    isTrialExempt,
    getAuthToken,
    notify,
    syncTrialProgress,
    clearActiveLiveSession,
  ]);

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
    // Jika keluar saat masih LIVE (tanpa menekan STOP), jangan hentikan siaran & jangan hapus sesi tersimpan
    // agar saat akun yang sama masuk lagi, link Drive & Stream Key tetap tampil dan live tetap berjalan.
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

    const initialUser = auth.currentUser || firebaseUser;
    const initialOwnerUid = typeof initialUser?.uid === 'string' ? initialUser.uid.trim() : '';
    if (!initialOwnerUid) {
      const loginMsg =
        'Anda belum login. Silakan masuk dengan akun Google terlebih dahulu sebelum memulai LIVE.';
      setStatusCode('GAGAL');
      setStatusDetail(loginMsg);
      notify(loginMsg);
      return;
    }

    setStartingLive(true);
    setBackendWarning('');

    try {
      let inspected = driveResult;
      if (!inspected) {
        inspected = await handleTestLink();
      }
      if (!inspected) {
        setStartingLive(false);
        return;
      }

      const activeUser = auth.currentUser || firebaseUser;
      const ownerUid = typeof activeUser?.uid === 'string' ? activeUser.uid.trim() : '';
      if (!ownerUid) {
        const loginMsg =
          'Anda belum login. Silakan masuk dengan akun Google terlebih dahulu sebelum memulai LIVE.';
        setStatusCode('GAGAL');
        setStatusDetail(loginMsg);
        notify(loginMsg);
        return;
      }

      const token = await getAuthToken();
      if (!token) {
        const sessionMsg = 'Sesi login Google Anda berakhir. Silakan masuk kembali.';
        setStatusCode('GAGAL');
        setStatusDetail(sessionMsg);
        notify(sessionMsg);
        return;
      }

      const res = await fetch('/api/stream/start', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ownerUid,
          driveUrl: driveUrl.trim(),
          streamKey: streamKey.trim(),
          sessionId: ownerUid,
          qualityMode,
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
      const nextStreamStatus: 'preparing' | 'connecting' | 'live' =
        data.streamStatus === 'preparing'
          ? 'preparing'
          : data.streamStatus === 'connecting'
          ? 'connecting'
          : 'live';
      const startedAtMs =
        typeof data.sessionStartedAtMs === 'number' && data.sessionStartedAtMs > 0
          ? data.sessionStartedAtMs
          : Date.now();
      liveStartedAtMsRef.current = startedAtMs;
      setSessionStartedAtMs(startedAtMs);

      setIsLive(true);
      setElapsedSeconds(0);
      setStatusCode(isPreparing ? 'MEMERIKSA' : 'LIVE');
      setLifecycleStatus(
        normalizeLifecycleStatus(data.lifecycleStatus) ||
          (isPreparing ? 'MEMULIHKAN SESI' : 'LIVE AKTIF')
      );
      setMonitoring({
        streamStatus: nextStreamStatus,
        lifecycleStatus: data.lifecycleStatus || (isPreparing ? 'MEMULIHKAN SESI' : 'LIVE AKTIF'),
        sessionStartedAtMs: startedAtMs,
        cycleStartedAtMs: data.cycleStartedAtMs ?? startedAtMs,
        nextRestartAtMs: data.nextRestartAtMs ?? null,
        remainingRestartSeconds: data.remainingRestartSeconds ?? null,
        autoRestartEnabled: data.autoRestartEnabled ?? true,
        autoRestartIntervalMs: data.autoRestartIntervalMs ?? 36000000,
        autoRestartCount: data.autoRestartCount ?? 0,
        ffmpegRunning: !isPreparing,
        relayReachable: true,
      });
      setStatusDetail(data.message || 'Siaran aktif.');
      notify(isPreparing ? 'Menyiapkan video & koneksi YouTube...' : 'Siaran dimulai.');

      if (firebaseUser?.uid) {
        await persistActiveLiveSession(firebaseUser.uid, {
          driveUrl: driveUrl.trim(),
          qualityMode,
          relayStreamId: activeRelayStreamIdRef.current || '',
          relayActive: relayActiveRef.current,
          streamStatus: nextStreamStatus,
          startedAtMs,
        });
      }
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
    try {
      const token = await getAuthToken();
      if (!token) {
        setBackendWarning('Token login Google diperlukan untuk mengonfirmasi STOP di server.');
        return;
      }

      const res = await fetch('/api/stream/stop', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          relayStreamId: streamIdToStop,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        lifecycleStatus?: string;
        message?: string;
      };

      if (!res.ok || !data.ok) {
        const errMsg =
          data.error ||
          'Server relay belum mengonfirmasi STOP. Data sesi tidak dihapus sebelum FFmpeg dipastikan berhenti.';
        setBackendWarning(errMsg);
        notify(errMsg);
        return;
      }

      activeRelayStreamIdRef.current = null;
      relayActiveRef.current = false;
      liveStartedAtMsRef.current = null;
      setSessionStartedAtMs(null);
      setIsLive(false);
      setElapsedSeconds(0);
      setMonitoring(null);
      setBackendWarning('');
      setLifecycleStatus(normalizeLifecycleStatus(data.lifecycleStatus) || 'STOP MANUAL');
      setStatusCode('BERHENTI');
      setStatusDetail(
        'Siaran dihentikan manual. Link Drive dan Stream Key tetap tampil selama Anda masih di halaman ini, dan akan terhapus otomatis saat keluar atau membuka ulang aplikasi.'
      );
      if (firebaseUser?.uid) {
        await clearActiveLiveSession(firebaseUser.uid);
      }
      if (!isTrialExempt && firebaseUser) {
        await syncTrialProgress(trialSecondsRef.current, false);
      }
      notify('Siaran dihentikan. Form tetap tersimpan sementara di halaman ini.');
    } catch {
      const errMsg =
        'Gagal menghubungi server relay untuk STOP. Periksa koneksi Anda lalu tekan STOP lagi.';
      setBackendWarning(errMsg);
      notify(errMsg);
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
              <div>· Stream Key disimpan terenkripsi hanya selama LIVE aktif dan dihapus saat STOP.</div>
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

  const streamHealth = evaluateStreamHealth(isLive, statusCode, monitoring);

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
            getAuthToken={getAuthToken}
          />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4 md:gap-5 lg:gap-6 items-start">
            <div className="md:col-span-7 min-w-0 md:sticky md:top-20">
              <PreviewPanel
                driveResult={driveResult}
                testingLink={testingLink}
                errorMsg={previewError}
                isLive={isLive}
                healthLevel={streamHealth.level}
                healthHint={streamHealth.hint}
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
                healthLevel={streamHealth.level}
                healthHint={streamHealth.hint}
                lifecycleStatus={lifecycleStatus}
                sessionStartedAtMs={sessionStartedAtMs}
                monitoring={monitoring}
                backendWarning={backendWarning}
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
