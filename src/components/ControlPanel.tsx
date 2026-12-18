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
import type { StreamStatusCode } from '../types/stream';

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
}

function formatDuration(totalSeconds: number): string {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, '0')).join(':');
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
          <div className="text-sm text-slate-200 min-w-0">
            <span>Status: </span>
            <span className={`font-bold ${statusColorClass}`}>{statusCode}</span>
          </div>
          {isLive && (
            <span className="font-mono tabular-nums text-xs font-bold text-emerald-400 shrink-0">
              {formatDuration(elapsedSeconds)}
            </span>
          )}
        </div>

        {statusDetail && (
          <p className="text-xs text-slate-200 leading-relaxed">{statusDetail}</p>
        )}

        <p className="text-xs font-semibold text-emerald-400">
          Stream Key tidak disimpan permanen.
        </p>
      </div>
    </section>
  );
}
