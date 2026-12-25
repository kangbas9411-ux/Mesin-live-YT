import { useState } from 'react';
import {
  AlertTriangle,
  Eye,
  EyeOff,
  Loader2,
  Play,
  Radio,
  Search,
  Square,
} from 'lucide-react';
import type { StreamQualityMode } from '../../shared/mediaHandlers';
import type {
  StreamHealthLevel,
  StreamLifecycleStatus,
  StreamMonitoringSnapshot,
  StreamStatusCode,
} from '../types/stream';

interface ControlPanelProps {
  driveUrl: string;
  onChangeDriveUrl: (value: string) => void;
  streamKey: string;
  onChangeStreamKey: (value: string) => void;
  qualityMode: StreamQualityMode;
  onChangeQualityMode: (value: StreamQualityMode) => void;
  onTestLink: () => void;
  onStartLive: () => void;
  onStopLive: () => void;
  testingLink: boolean;
  startingLive: boolean;
  stoppingLive: boolean;
  isLive: boolean;
  statusCode: StreamStatusCode;
  statusDetail: string;
  elapsedSeconds: number;
  accessLabel: string;
  healthLevel?: StreamHealthLevel;
  healthHint?: string;
  lifecycleStatus?: StreamLifecycleStatus | null;
  sessionStartedAtMs?: number | null;
  monitoring?: StreamMonitoringSnapshot | null;
  backendWarning?: string;
}

function formatDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, '0')).join(':');
}

function formatStartTimestamp(ms?: number | null): string {
  if (!ms || ms <= 0) return '—';
  return new Date(ms).toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function getLifecycleBadgeClass(status?: StreamLifecycleStatus | string | null): string {
  switch (status) {
    case 'LIVE AKTIF':
    case 'AUTO-RESTART BERHASIL':
      return 'bg-emerald-950/70 border-emerald-500/50 text-emerald-300';
    case 'MEMULIHKAN SESI':
    case 'PERSIAPAN AUTO-RESTART':
      return 'bg-amber-950/70 border-amber-400/50 text-amber-300';
    case 'AUTO-RESTART GAGAL':
      return 'bg-red-950/70 border-red-500/60 text-red-300';
    case 'STOP MANUAL':
      return 'bg-slate-800 border-slate-600 text-slate-300';
    default:
      return 'bg-slate-800 border-slate-600 text-slate-200';
  }
}

export function ControlPanel({
  driveUrl,
  onChangeDriveUrl,
  streamKey,
  onChangeStreamKey,
  qualityMode,
  onChangeQualityMode,
  onTestLink,
  onStartLive,
  onStopLive,
  testingLink,
  startingLive,
  stoppingLive,
  isLive,
  statusCode,
  statusDetail,
  elapsedSeconds,
  accessLabel,
  healthLevel = 'idle',
  healthHint = '',
  lifecycleStatus = null,
  sessionStartedAtMs = null,
  monitoring = null,
  backendWarning = '',
}: ControlPanelProps) {
  const [showKey, setShowKey] = useState(false);

  const statusColorClass =
    statusCode === 'LIVE'
      ? 'text-emerald-400'
      : statusCode === 'LINK VALID'
      ? 'text-blue-400'
      : statusCode === 'GAGAL'
      ? 'text-red-400'
      : statusCode === 'BERHENTI'
      ? 'text-amber-400'
      : 'text-white';

  const effectiveStartMs = monitoring?.sessionStartedAtMs ?? sessionStartedAtMs;
  const effectiveNextRestartMs = monitoring?.nextRestartAtMs ?? null;
  const remainingRestartSec =
    monitoring?.autoRestartEnabled === false
      ? null
      : typeof effectiveNextRestartMs === 'number' && effectiveNextRestartMs > 0
      ? Math.max(0, Math.ceil((effectiveNextRestartMs - Date.now()) / 1000))
      : typeof monitoring?.remainingRestartSeconds === 'number'
      ? Math.max(0, monitoring.remainingRestartSeconds)
      : null;

  return (
    <section className="bg-[#151E2E] border border-slate-700 rounded-2xl p-4 sm:p-5 space-y-4 shadow-lg">
      {/* Peringatan Penting Google Drive */}
      <div className="bg-[#4D111B] border-2 border-[#E11D48] rounded-xl p-3.5 text-center space-y-1">
        <div className="inline-flex items-center justify-center gap-2 text-sm font-bold text-[#FF6B7A]">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>PENTING! WAJIB DIPERHATIKAN</span>
        </div>
        <p className="text-xs sm:text-sm font-bold text-[#FF99A4] leading-snug">
          LINK GOOGLE DRIVE HARUS DIATUR MENJADI:
          <br />
          SIAPA SAJA YANG MEMILIKI LINK – PELIHAT (VIEWER)
        </p>
        <p className="text-xs text-[#FFD4D8] leading-relaxed">
          Jika tidak, video tidak dapat diakses dan siaran bisa gagal.
        </p>
      </div>

      {/* Header Panel */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Radio className="w-5 h-5 text-white shrink-0" />
            <h1 className="text-lg sm:text-xl font-bold tracking-tight text-white">AMAN LIVE STREAM</h1>
          </div>
          <p className="text-xs text-slate-300">Panel kontrol siaran YouTube</p>
        </div>

        <div className="text-xs text-slate-200 font-semibold">
          <span>{accessLabel}</span>
        </div>
      </div>

      {/* URL Video Google Drive */}
      <div className="space-y-2">
        <label
          htmlFor="drive-url-input"
          className="block text-xs font-bold tracking-wide text-white"
        >
          URL VIDEO GOOGLE DRIVE
        </label>
        <input
          id="drive-url-input"
          type="text"
          value={driveUrl}
          onChange={(e) => onChangeDriveUrl(e.target.value)}
          disabled={isLive}
          placeholder="Tempel tautan Google Drive"
          className="w-full min-h-[46px] px-3.5 py-2.5 text-sm font-mono bg-[#090F1C] border border-slate-500 rounded-xl text-white caret-white placeholder:text-slate-400 focus:outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-500/35 disabled:bg-[#0D1526] disabled:text-white"
        />

        <button
          type="button"
          onClick={onTestLink}
          disabled={testingLink || !driveUrl.trim()}
          className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-bold text-white bg-[#3B76B8] hover:bg-[#4A88CC] disabled:bg-[#2F5D91] disabled:text-slate-100 disabled:cursor-not-allowed rounded-xl transition-colors"
        >
          {testingLink ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Search className="w-4 h-4" />
          )}
          <span>{testingLink ? 'MEMERIKSA LINK...' : 'TES LINK VIDEO'}</span>
        </button>
      </div>

      {/* YouTube Stream Key */}
      <div className="space-y-2">
        <label
          htmlFor="yt-stream-key"
          className="block text-xs font-bold tracking-wide text-white"
        >
          YOUTUBE STREAM KEY
        </label>
        <div className="flex items-center gap-2">
          <input
            id="yt-stream-key"
            type={showKey ? 'text' : 'password'}
            value={streamKey}
            onChange={(e) => onChangeStreamKey(e.target.value)}
            disabled={isLive}
            autoComplete="off"
            placeholder="Masukkan Stream Key YouTube"
            className="flex-1 min-w-0 min-h-[46px] px-3.5 py-2.5 text-sm font-mono bg-[#090F1C] border border-slate-500 rounded-xl text-white caret-white placeholder:text-slate-400 focus:outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-500/35 disabled:bg-[#0D1526] disabled:text-white"
          />
          <button
            type="button"
            onClick={() => setShowKey((prev) => !prev)}
            aria-label={showKey ? 'Sembunyikan Stream Key' : 'Tampilkan Stream Key'}
            className="min-w-[48px] min-h-[46px] inline-flex items-center justify-center bg-[#3B495E] hover:bg-[#4B5C75] text-white border border-slate-500 rounded-xl transition-colors shrink-0"
          >
            {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Kualitas Streaming */}
      <div className="space-y-1.5">
        <label
          htmlFor="stream-quality-select"
          className="block text-xs font-bold tracking-wide text-white"
        >
          KUALITAS STREAMING
        </label>
        <select
          id="stream-quality-select"
          value={qualityMode}
          onChange={(e) => onChangeQualityMode(e.target.value as StreamQualityMode)}
          disabled={isLive}
          className="w-full min-h-[44px] px-3.5 py-2 text-xs sm:text-sm bg-[#090F1C] border border-slate-500 rounded-xl text-white focus:outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-500/35 disabled:bg-[#0D1526] disabled:text-slate-300"
        >
          <option value="auto">Otomatis Adaptif (Pertahankan Kualitas Asli)</option>
          <option value="480p">480p Ringan &amp; Hemat Upload (854x480 · 25 FPS · 1000 kbps)</option>
          <option value="720p">720p HD (1280x720 · 30 FPS · 2500 kbps)</option>
          <option value="1080p">1080p Full HD (1920x1080 · 30 FPS · 4500 kbps)</option>
        </select>
      </div>

      {/* Tombol Mulai Live & Stop */}
      <div className="grid grid-cols-2 gap-3">
        <button
          type="button"
          onClick={onStartLive}
          disabled={isLive || startingLive || !driveUrl.trim() || !streamKey.trim()}
          className="min-h-[46px] inline-flex items-center justify-center gap-2 px-3 sm:px-4 py-2.5 text-sm font-bold text-white bg-[#169B56] hover:bg-[#1BB163] disabled:bg-[#157543] disabled:text-emerald-50 disabled:cursor-not-allowed rounded-xl transition-colors whitespace-nowrap"
        >
          {startingLive ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Play className="w-4 h-4 fill-current" />
          )}
          <span>MULAI LIVE</span>
        </button>

        <button
          type="button"
          onClick={onStopLive}
          disabled={!isLive || stoppingLive}
          className="min-h-[46px] inline-flex items-center justify-center gap-2 px-3 sm:px-4 py-2.5 text-sm font-bold text-white bg-[#C83737] hover:bg-[#DC4343] disabled:bg-[#8E2B2B] disabled:text-red-50 disabled:cursor-not-allowed rounded-xl transition-colors whitespace-nowrap"
        >
          {stoppingLive ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Square className="w-4 h-4 fill-current" />
          )}
          <span>STOP</span>
        </button>
      </div>

      {/* Status Box */}
      <div className="space-y-2">
        <div className="bg-[#090F1C] border border-slate-600 rounded-xl px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <div className="text-sm text-slate-200">
              <span>Status: </span>
              <span className={`font-bold ${statusColorClass}`}>{statusCode}</span>
            </div>
            {lifecycleStatus && (
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded border ${getLifecycleBadgeClass(
                  lifecycleStatus
                )}`}
              >
                {lifecycleStatus}
              </span>
            )}
          </div>
          {isLive && (
            <span className="font-mono tabular-nums text-xs font-bold text-emerald-400 shrink-0">
              {formatDuration(elapsedSeconds)}
            </span>
          )}
        </div>

        {backendWarning && (
          <div className="rounded-xl px-3.5 py-2.5 border bg-amber-950/45 border-amber-400/55 text-xs text-amber-200">
            {backendWarning}
          </div>
        )}

        {isLive && healthLevel !== 'idle' && (
          <div
            className={`rounded-xl px-3.5 py-2.5 border flex items-center justify-between gap-3 ${
              healthLevel === 'good'
                ? 'bg-emerald-950/35 border-emerald-500/45'
                : healthLevel === 'poor'
                ? 'bg-amber-950/40 border-amber-400/55'
                : 'bg-[#090F1C] border-slate-600'
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <span
                aria-hidden="true"
                className={`w-3 h-3 rounded-full shrink-0 ${
                  healthLevel === 'good'
                    ? 'bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.95)]'
                    : healthLevel === 'poor'
                    ? 'bg-amber-400 shadow-[0_0_10px_rgba(251,191,36,0.95)] animate-pulse'
                    : 'bg-blue-400 animate-pulse'
                }`}
              />
              <div className="min-w-0">
                <div className="text-xs font-bold text-white flex items-center gap-1.5">
                  <span>Kesehatan Live YouTube:</span>
                  <span
                    className={
                      healthLevel === 'good'
                        ? 'text-emerald-400'
                        : healthLevel === 'poor'
                        ? 'text-amber-300'
                        : 'text-blue-300'
                    }
                  >
                    {healthLevel === 'good'
                      ? 'BAGUS'
                      : healthLevel === 'poor'
                      ? 'BURUK'
                      : 'MENGHUBUNGKAN'}
                  </span>
                </div>
                {healthHint && (
                  <p className="text-[11px] text-slate-300 truncate">{healthHint}</p>
                )}
              </div>
            </div>
          </div>
        )}

        {isLive && (
          <div className="bg-[#090F1C] border border-slate-700 rounded-xl px-3.5 py-2.5 space-y-1.5 text-[11px] text-slate-300">
            <div className="grid grid-cols-2 gap-x-3 gap-y-1">
              <div>
                <span className="text-slate-400">Mulai Sesi: </span>
                <span className="font-mono text-slate-100">{formatStartTimestamp(effectiveStartMs)}</span>
              </div>
              <div>
                <span className="text-slate-400">Durasi Live: </span>
                <span className="font-mono text-emerald-300">{formatDuration(elapsedSeconds)}</span>
              </div>
              <div>
                <span className="text-slate-400">Auto-Restart: </span>
                <span className="font-mono text-amber-300">
                  {monitoring?.autoRestartEnabled === false
                    ? 'Nonaktif'
                    : remainingRestartSec !== null
                    ? formatDuration(remainingRestartSec)
                    : 'Menghitung...'}
                </span>
              </div>
              <div>
                <span className="text-slate-400">Jumlah Restart: </span>
                <span className="font-mono text-slate-100">{monitoring?.autoRestartCount ?? 0}x</span>
              </div>
              <div className="col-span-2 flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <span>
                  <span className="text-slate-400">FFmpeg: </span>
                  <span className={monitoring?.ffmpegRunning ? 'text-emerald-300' : 'text-amber-300'}>
                    {monitoring?.ffmpegRunning ? 'Berjalan' : 'Menyiapkan'}
                  </span>
                </span>
                <span>
                  <span className="text-slate-400">Relay: </span>
                  <span
                    className={
                      monitoring?.relayReachable === false ? 'text-amber-300' : 'text-emerald-300'
                    }
                  >
                    {monitoring?.relayReachable === false ? 'Tidak Terjangkau' : 'Terhubung'}
                  </span>
                </span>
              </div>
            </div>
            {monitoring?.lastRestartError && (
              <p className="text-[11px] text-red-300">
                Error auto-restart: {monitoring.lastRestartError}
              </p>
            )}
            <p className="text-[10px] text-slate-400 leading-snug">
              Catatan: Saat siklus auto-restart 10 jam berjalan, koneksi RTMP ke YouTube direset sebentar sehingga siaran dapat mengalami jeda sesaat dan penonton mungkin perlu memuat ulang.
            </p>
          </div>
        )}

        {statusDetail && (
          <p className="text-xs text-slate-200 leading-relaxed">{statusDetail}</p>
        )}

        <p className="text-xs font-semibold text-emerald-400">
          Stream Key hanya disimpan terenkripsi di server saat LIVE aktif dan dihapus permanen saat STOP.
        </p>
      </div>
    </section>
  );
}
