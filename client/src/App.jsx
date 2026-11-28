import { useCallback, useEffect, useState } from 'react';

const statusLabels = {
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  REJECTED: 'Rejected',
  APPROVED: 'Approved',
};

async function requestJson(path, options = {}) {
  let response;
  try {
    response = await fetch(path, { credentials: 'same-origin', ...options });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new Error('Could not reach the server. Try again.');
  }

  if (response.status === 204) return;

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error || 'The request failed. Try again.');
    error.status = response.status;
    throw error;
  }
  if (data === null) {
    throw new Error('The server returned an unexpected response.');
  }
  return data;
}

function RetryNotice({ message, onRetry }) {
  return (
    <div className="notice">
      <p role="alert">{message}</p>
      <button className="button-secondary" type="button" onClick={onRetry}>Try again</button>
    </div>
  );
}

function LoginForm({ onSignedIn }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPending(true);
    setError('');

    try {
      await requestJson('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: fields.get('username'), password: fields.get('password') }),
      });
      onSignedIn(await requestJson('/api/auth/me'));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="sign-in-card" aria-labelledby="sign-in-title">
      <h1 id="sign-in-title">Sign in</h1>
      <form className="sign-in-form" onSubmit={handleSubmit}>
        <label>
          Username
          <input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} required />
        </label>
        <label>
          Password
          <input name="password" type="password" autoComplete="current-password" required />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="button-primary" type="submit" disabled={pending}>
          {pending ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </section>
  );
}

function PurchaseOrderList({ onSessionExpired }) {
  const [list, setList] = useState({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    requestJson('/api/pos', { signal: controller.signal }).then(
      (orders) => {
        if (!controller.signal.aborted) setList({ status: 'ready', orders });
      },
      (error) => {
        if (controller.signal.aborted) return;
        if (error.status === 401) {
          onSessionExpired();
          return;
        }
        setList({ status: 'error', message: error.message });
      },
    );
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  function retry() {
    setList({ status: 'loading' });
    setAttempt((current) => current + 1);
  }

  return (
    <section aria-labelledby="orders-title">
      <h1 id="orders-title">Your purchase orders</h1>
      <div className="orders-panel">
        {list.status === 'loading' && <p className="panel-message" role="status">Loading purchase orders…</p>}
        {list.status === 'error' && <RetryNotice message={list.message} onRetry={retry} />}
        {list.status === 'ready' && (
          list.orders.length === 0 ? (
            <p className="panel-message">No purchase orders yet.</p>
          ) : (
            <table aria-labelledby="orders-title">
              <thead>
                <tr>
                  <th scope="col">PO number</th>
                  <th scope="col">Vendor</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {list.orders.map((po) => (
                  <tr key={po.id}>
                    <td className="po-number">{po.po_number || '—'}</td>
                    <td>{po.vendor_name || '—'}</td>
                    <td>
                      <span className={`po-status po-status--${po.status.toLowerCase()}`}>
                        {statusLabels[po.status] ?? po.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        )}
      </div>
    </section>
  );
}

export default function App() {
  const [session, setSession] = useState({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState('');

  const endSession = useCallback(() => {
    setLogoutError('');
    setSession({ status: 'signed-out' });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    requestJson('/api/auth/me', { signal: controller.signal }).then(
      (user) => {
        if (!controller.signal.aborted) setSession({ status: 'signed-in', user });
      },
      (error) => {
        if (controller.signal.aborted) return;
        if (error.status === 401) {
          endSession();
          return;
        }
        setSession({ status: 'error', message: error.message });
      },
    );
    return () => controller.abort();
  }, [attempt, endSession]);

  function retrySession() {
    setSession({ status: 'loading' });
    setAttempt((current) => current + 1);
  }

  async function handleLogout() {
    setLoggingOut(true);
    setLogoutError('');
    try {
      await requestJson('/api/auth/logout', { method: 'POST' });
      endSession();
    } catch (error) {
      setLogoutError(error.message);
    } finally {
      setLoggingOut(false);
    }
  }

  const user = session.user;
  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <span className="wordmark">mCaffeine</span>
            <span className="product-name">Purchase orders</span>
          </div>
          {user && (
            <div className="account">
              <span className="account-name">{user.username}</span>
              <button className="button-secondary" type="button" onClick={handleLogout} disabled={loggingOut}>
                {loggingOut ? 'Logging out…' : 'Log out'}
              </button>
            </div>
          )}
        </div>
      </header>

      <main className={user ? 'workspace' : 'session-page'}>
        {session.status === 'loading' && <p className="session-message" role="status">Checking your session…</p>}
        {session.status === 'error' && (
          <div className="sign-in-card">
            <h1>Could not check your session</h1>
            <RetryNotice message={session.message} onRetry={retrySession} />
          </div>
        )}
        {session.status === 'signed-out' && (
          <LoginForm onSignedIn={(signedInUser) => setSession({ status: 'signed-in', user: signedInUser })} />
        )}
        {user && (
          <>
            {logoutError && <p className="form-error logout-error" role="alert">{logoutError}</p>}
            {user.roles.includes('CREATOR') ? (
              <PurchaseOrderList key={user.username} onSessionExpired={endSession} />
            ) : (
              <section>
                <h1>Purchase orders</h1>
                <p className="panel-message orders-panel">The PO list is available to creators.</p>
              </section>
            )}
          </>
        )}
      </main>
    </>
  );
}
