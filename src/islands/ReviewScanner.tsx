import { useEffect, useState } from 'preact/hooks';
import {
  apiFetch,
  errorMessage,
  redirectIfUnauthorized,
  subscribeAuthLogout,
} from '../client/api.ts';
import type { MeDto } from '../shared/contract.ts';
import { ScanConsole } from './Scanner.tsx';

export function ReviewScanner() {
  const [me, setMe] = useState<MeDto | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeAuthLogout(() => location.replace('/review/login'));
    apiFetch<MeDto>('/api/me')
      .then(({ data }) => {
        if (active) setMe(data);
      })
      .catch((e) => {
        if (active && !redirectIfUnauthorized(e, '/scan'))
          setError(errorMessage(e, 'Unable to check this account.'));
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  if (error)
    return (
      <p role="alert">
        {error} <a href="/review/scan">Retry</a>
      </p>
    );
  if (!me) return <p>Checking the test gates…</p>;
  return (
    <div class="stack-3">
      <div class="review-instructions stack-2">
        <strong>Test check-in</strong>
        <p>
          Open test doors in <a href="/review/ops">Operations</a>. Pick the other gate first to try
          a wrong gate. Choose Next guest, switch to the gate printed on your pass and scan twice to
          verify duplicate protection.
        </p>
        {!me.doors && (
          <a class="btn btn-primary" href="/review/ops">
            Test doors closed · Go to Operations
          </a>
        )}
      </div>
      <ScanConsole
        me={me}
        device={null}
        mayEnroll={false}
        onSetup={() => {}}
        onRecord={() => {}}
        onLock={() => {}}
      />
    </div>
  );
}
