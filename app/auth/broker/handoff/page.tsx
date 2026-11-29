'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { webApi } from '@/lib/api';
import { saveBrokerSession } from '@/lib/session';
import ZLoadingIndicator from '@/components/ZLoadingIndicator';
import { COLORS } from '@/lib/theme';

export default function BrokerHandoffPage() {
  const router = useRouter();
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;

    async function exchange() {
      // The token travels in the URL hash so it is never sent to a server in
      // an HTTP request or leaked through Referer headers.
      const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const handoffToken = params.get('handoff') || params.get('handoffToken');

      if (!handoffToken) {
        setError('This sign-in link is missing its handoff token. Open the broker dashboard from your customer portal to get a new one.');
        return;
      }

      try {
        const data = await webApi.brokerHandoff(handoffToken);
        if (cancelled) return;
        saveBrokerSession(data);
        // Clear the hash so the token cannot be reused from browser history.
        window.history.replaceState(null, '', window.location.pathname);
        router.replace('/dashboard/broker');
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'We could not sign you in to the broker dashboard.');
        }
      }
    }

    void exchange();
    return () => {
      cancelled = true;
    };
  }, [router]);

  if (error) {
    return (
      <main className="flex min-h-screen items-center justify-center px-4">
        <div className="w-full max-w-md rounded-3xl border border-[var(--zcanopy-border)] bg-[var(--zcanopy-surface)] p-6 shadow-[var(--zcanopy-shadow)]">
          <p className="zc-kicker">Broker console</p>
          <h1 className="mt-1 text-2xl text-[var(--zcanopy-card-brown)]">Could not open the broker dashboard</h1>
          <p className="mt-3 text-sm text-[var(--zcanopy-muted)]">{error}</p>
          <div className="mt-6 flex flex-wrap gap-3">
            <Link
              href="/"
              className="rounded-xl px-5 py-3 text-sm font-semibold text-white"
              style={{ backgroundColor: COLORS.primary }}
            >
              Broker sign in
            </Link>
            <a
              href="https://www.zcanopy.com/customer?view=broker-dashboard"
              className="rounded-xl border border-[var(--zcanopy-border)] px-5 py-3 text-sm font-semibold text-[var(--zcanopy-card-brown)]"
            >
              Back to customer portal
            </a>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center">
      <ZLoadingIndicator size={72} color={COLORS.primary} label="Opening broker dashboard" />
    </main>
  );
}
