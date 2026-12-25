import { useState } from 'react';
import { Download, ExternalLink, Film, RefreshCw } from 'lucide-react';
import type { DriveInspectResult } from '../../shared/mediaHandlers';
import type { StreamHealthLevel } from '../types/stream';

interface PreviewPanelProps {
  driveResult: DriveInspectResult | null;
  testingLink: boolean;
  errorMsg: string;
  isLive?: boolean;
  healthLevel?: StreamHealthLevel;
  healthHint?: string;
}

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return 'Tersedia di Drive';
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

export function PreviewPanel({
  driveResult,
  testingLink,
  errorMsg,
  isLive = false,
  healthLevel = 'idle',
  healthHint = '',
}: PreviewPanelProps) {
  const [reloadNonce, setReloadNonce] = useState(0);

  return (
    <section className="bg-[#151E2E] border border-slate-700 rounded-2xl overflow-hidden flex flex-col shadow-lg">
      {/* Header Pratinjau */}
      <div className="px-4 py-3 border-b border-slate-700 flex items-center justify-between gap-3 bg-[#182235]">
        <div className="min-w-0">
          <h2 className="text-sm font-bold text-white">Pratinjau Video Google Drive</h2>
          <p className="text-xs text-slate-300 truncate mt-0.5">
            {driveResult
              ? `${driveResult.name} · ${driveResult.mimeType}`
              : 'Tempel tautan Google Drive di bawah lalu tekan TES LINK VIDEO'}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isLive && healthLevel !== 'idle' && (
            <div
              title={healthHint || 'Status koneksi live ke YouTube'}
              className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border text-xs font-bold whitespace-nowrap ${
                healthLevel === 'good'
                  ? 'bg-emerald-950/70 border-emerald-500/60 text-emerald-300'
                  : healthLevel === 'poor'
                  ? 'bg-amber-950/70 border-amber-400/70 text-amber-300'
                  : 'bg-slate-900 border-slate-600 text-slate-200'
              }`}
            >
              <span
                className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                  healthLevel === 'good'
                    ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]'
                    : healthLevel === 'poor'
                    ? 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.95)] animate-pulse'
                    : 'bg-blue-400 animate-pulse'
                }`}
              />
              <span>
                {healthLevel === 'good'
                  ? 'Bagus'
                  : healthLevel === 'poor'
                  ? 'Buruk'
                  : 'Menghubungkan'}
              </span>
            </div>
          )}

          {driveResult && (
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              aria-label="Muat ulang pratinjau"
              className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center px-3 py-1.5 text-xs font-medium bg-[#090F1C] border border-slate-600 text-white rounded-lg hover:bg-slate-800 transition-colors shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* 16:9 Preview Viewport */}
      <div className="relative aspect-video max-h-[380px] w-full bg-[#090F1C]">
        {testingLink ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-5 text-center">
            <div className="w-9 h-9 rounded-full border-2 border-blue-400 border-t-transparent animate-spin mb-3" />
            <p className="text-sm font-bold text-white">Memeriksa tautan Google Drive...</p>
            <p className="mt-1 text-xs text-slate-300">
              Mengambil nama file, tipe media, dan status izin Viewer.
            </p>
          </div>
        ) : errorMsg ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-5 text-center">
            <Film className="w-9 h-9 text-red-400 mb-2" />
            <p className="text-sm font-bold text-red-300">Tautan Belum Dapat Dipratinjau</p>
            <p className="mt-1 text-xs text-slate-200 max-w-md leading-relaxed">{errorMsg}</p>
          </div>
        ) : driveResult ? (
          <iframe
            key={`${driveResult.fileId}-${reloadNonce}`}
            src={`${driveResult.previewUrl}?_r=${reloadNonce}`}
            title={`Pratinjau ${driveResult.name}`}
            className="w-full h-full border-0"
            allow="autoplay; encrypted-media; fullscreen"
            referrerPolicy="strict-origin-when-cross-origin"
            allowFullScreen
          />
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-5 text-center">
            <Film className="w-9 h-9 text-slate-300 mb-2" />
            <p className="text-sm font-bold text-white">
              Belum Ada Pratinjau Video
            </p>
            <p className="mt-1 text-xs text-slate-300 max-w-md leading-relaxed">
              Tempel URL video Google Drive pada panel kontrol lalu tekan{' '}
              <span className="font-bold text-blue-400">TES LINK VIDEO</span> untuk memutar pratinjau langsung di sini.
            </p>
          </div>
        )}
      </div>

      {/* File Metadata & Actions (tanpa RTMP/FFmpeg) */}
      {driveResult && (
        <div className="px-5 py-4 border-t border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-300">
            <span>
              ID: <span className="font-mono text-slate-100">{driveResult.fileId}</span>
            </span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span className="font-mono tabular-nums">{formatBytes(driveResult.sizeBytes)}</span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span
              className={`font-semibold ${
                driveResult.isPubliclyAccessible ? 'text-emerald-400' : 'text-amber-400'
              }`}
            >
              {driveResult.isPubliclyAccessible
                ? 'Akses Publik (Siap Diputar)'
                : 'Perlu Izin Viewer'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <a
              href={driveResult.directDownloadUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#0F172A] border border-slate-700 text-slate-200 rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              Unduh File
            </a>

            <a
              href={driveResult.openUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#0F172A] border border-slate-700 text-slate-200 rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Buka di Drive
            </a>
          </div>
        </div>
      )}
    </section>
  );
}
