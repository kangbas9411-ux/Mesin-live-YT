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
import type { StreamStatusCode } from '../types/stream';

interface ControlPanelProps {
  driveUrl: string;
  onChangeDriveUrl: (value: string) => void;
  streamKey: string;
  onChangeStreamKey: (value: string) => void;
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
    <section className="bg-[#161F30] border border-slate-800 rounded-2xl p-5 sm:p-6 space-y-5">
      {/* Peringatan Penting Google Drive */}
      <div className="bg-[#45121B]/90 border border-red-500/80 rounded-xl p-4 text-center space-y-1.5">
        <div className="inline-flex items-center justify-center gap-2 text-sm font-bold text-red-400">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>PENTING! WAJIB DIPERHATIKAN</span>
        </div>
        <p className="text-xs sm:text-sm font-semibold text-red-300 leading-snug">
          LINK GOOGLE DRIVE HARUS DIATUR MENJADI:
          <br />
          SIAPA SAJA YANG MEMILIKI LINK – PELIHAT (VIEWER)
        </p>
        <p className="text-xs text-red-200/90 leading-relaxed">
          Jika tidak, video tidak dapat diakses dan siaran bisa gagal.
        </p>
      </div>

      {/* Header Panel */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <Radio className="w-6 h-6 text-slate-200 shrink-0" />
            <h1 className="text-xl font-bold tracking-tight text-white">AMAN LIVE STREAM</h1>
          </div>
          <p className="text-xs text-slate-400">Panel kontrol siaran YouTube</p>
        </div>

        <div className="text-xs text-slate-300 font-medium">
          <span>{accessLabel}</span>
        </div>
      </div>

      {/* URL Video Google Drive */}
      <div className="space-y-2.5">
        <label
          htmlFor="drive-url-input"
          className="block text-xs font-semibold tracking-wide text-slate-200"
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
          className="w-full min-h-[46px] px-3.5 py-2.5 text-sm font-mono bg-[#0F172A] border border-slate-700 rounded-xl text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500 disabled:opacity-60"
        />

        <button
          type="button"
          onClick={onTestLink}
          disabled={testingLink || !driveUrl.trim()}
          className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-[#3B76B8] hover:bg-[#4A88CC] disabled:opacity-50 disabled:cursor-not-allowed rounded-xl transition-colors"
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
          className="block text-xs font-semibold tracking-wide text-slate-200"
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
            className="flex-1 min-w-0 min-h-[46px] px-3.5 py-2.5 text-sm font-mono bg-[#0F172A] border border-slate-700 rounded-xl text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500 disabled:opacity-60"
          />
          <button
            type="button"
            onClick={() => setShowKey((prev) => !prev)}
            aria-label={showKey ? 'Sembunyikan Stream Key' : 'Tampilkan Stream Key'}
            className="min-w-[48px] min-h-[46px] inline-flex items-center justify-center bg-[#334155] hover:bg-[#475569] text-slate-100 rounded-xl transition-colors shrink-0"
          >
            {showKey ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Tombol Mulai Live & Stop */}
      <div className="grid grid-cols-2 gap-3 pt-1">
        <button
          type="button"
          onClick={onStartLive}
          disabled={isLive || startingLive || !driveUrl.trim() || !streamKey.trim()}
          className="min-h-[48px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-[#169B56] hover:bg-[#1BB163] disabled:opacity-45 disabled:cursor-not-allowed rounded-xl transition-colors whitespace-nowrap"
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
          className="min-h-[48px] inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-[#C83737] hover:bg-[#DC4343] disabled:opacity-45 disabled:cursor-not-allowed rounded-xl transition-colors whitespace-nowrap"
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
      <div className="space-y-2.5">
        <div className="bg-[#0F172A] border border-slate-800 rounded-xl px-4 py-3 flex items-center justify-between gap-3">
          <div className="text-sm text-slate-300 min-w-0">
            <span>Status: </span>
            <span className={`font-bold ${statusColorClass}`}>{statusCode}</span>
          </div>
          {isLive && (
            <span className="font-mono tabular-nums text-xs font-semibold text-emerald-400 shrink-0">
              {formatDuration(elapsedSeconds)}
            </span>
          )}
        </div>

        {statusDetail && (
          <p className="text-xs text-slate-400 leading-relaxed">{statusDetail}</p>
        )}

        <p className="text-xs font-medium text-emerald-400">
          Stream Key tidak disimpan permanen.
        </p>
      </div>
    </section>
  );
}
