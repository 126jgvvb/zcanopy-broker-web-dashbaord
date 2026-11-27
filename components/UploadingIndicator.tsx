'use client';

import { Loader2, UploadCloud } from 'lucide-react';

/**
 * Indeterminate upload indicator.
 *
 * Byte-level progress is unreliable on the web: signed PUTs frequently report
 * no length, and the video pipeline keeps working after the bytes have landed
 * (the gateway re-encodes the file). A percentage therefore tends to jump to
 * 100 and stall, which reads as a broken progress bar. This shows a calm,
 * continuous animation instead — no numbers, no false precision.
 */
export default function UploadingIndicator({
  title,
  hint,
  processing = false,
  className = '',
}: {
  /** Short line describing what is happening, e.g. "Uploading your video". */
  title: string;
  /** Optional supporting line. */
  hint?: string;
  /** True once the bytes are sent and the server is still working on the file. */
  processing?: boolean;
  className?: string;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className={`rounded-2xl border border-[var(--zcanopy-border)] bg-[var(--zcanopy-table-head)] p-4 ${className}`}
    >
      <div className="flex items-center gap-3">
        <span className="relative flex h-10 w-10 shrink-0 items-center justify-center" aria-hidden>
          <span className="absolute inset-0 rounded-full bg-[var(--zcanopy-primary)]/15 zc-upload-halo" />
          {processing ? (
            <Loader2 className="relative h-5 w-5 animate-spin text-[var(--zcanopy-primary)]" />
          ) : (
            <UploadCloud className="relative h-5 w-5 zc-upload-float text-[var(--zcanopy-primary)]" />
          )}
        </span>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-[var(--zcanopy-card-brown)]">{title}…</p>
          {hint ? (
            <p className="mt-0.5 text-xs leading-relaxed text-[var(--zcanopy-muted)]">{hint}</p>
          ) : null}
        </div>
      </div>

      <div className="zc-upload-track mt-3 h-1.5 w-full rounded-full bg-[var(--zcanopy-border)]" aria-hidden>
        <span className="zc-upload-sweep" />
      </div>

      <span className="sr-only">{processing ? 'Finishing upload' : 'Upload in progress'}</span>
    </div>
  );
}
