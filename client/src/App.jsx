import { useCallback, useEffect, useState } from 'react';
import { requestJson } from './api.js';
import FinanceWorkspace from './FinanceWorkspace.jsx';
import PoStatus from './PoStatus.jsx';
import PurchaseOrderEditor from './PurchaseOrderEditor.jsx';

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
        json: { username: fields.get('username'), password: fields.get('password') },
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

function PurchaseOrderList({ onOpen, onSessionExpired }) {
  const [list, setList] = useState({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');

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

  async function createDraft() {
    setCreating(true);
    setCreateError('');
    try {
      const draft = await requestJson('/api/pos', { method: 'POST', json: {} });
      onOpen(draft.id);
    } catch (error) {
      if (error.status === 401) onSessionExpired();
      else setCreateError(error.message);
    } finally {
      setCreating(false);
    }
  }

  return (
    <section aria-labelledby="orders-title">
      <div className="section-heading">
        <h1 id="orders-title">Your purchase orders</h1>
        <button className="button-primary" type="button" onClick={createDraft} disabled={creating}>
          {creating ? 'Creating…' : 'New PO'}
        </button>
      </div>
      {createError && <p className="form-error editor-feedback" role="alert">{createError}</p>}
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
                    <td className="po-number">
                      <button className="po-link" type="button" onClick={() => onOpen(po.id)} disabled={creating}>
                        {po.po_number || 'Open draft'}
                      </button>
                    </td>
                    <td>{po.vendor_name || '—'}</td>
                    <td><PoStatus status={po.status} /></td>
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

function CreatorPurchaseOrders({ onSessionExpired }) {
  const [poId, setPoId] = useState(null);

  if (poId) {
    return (
      <PurchaseOrderEditor
        key={poId}
        poId={poId}
        onBack={() => setPoId(null)}
        onSessionExpired={onSessionExpired}
      />
    );
  }

  return <PurchaseOrderList onOpen={setPoId} onSessionExpired={onSessionExpired} />;
}

function SignedInWorkspace({ user, onSessionExpired }) {
  const canCreate = user.roles.includes('CREATOR');
  const canApprove = user.roles.includes('APPROVER');
  const [financeSelected, setFinanceSelected] = useState(false);
  const showFinance = canApprove && (!canCreate || financeSelected);

  return (
    <>
      {canCreate && canApprove && (
        <nav className="workspace-nav" aria-label="PO workspaces">
          <button type="button" aria-pressed={!showFinance} onClick={() => setFinanceSelected(false)}>
            My POs
          </button>
          <button type="button" aria-pressed={showFinance} onClick={() => setFinanceSelected(true)}>
            Finance queue
          </button>
        </nav>
      )}
      {showFinance && <FinanceWorkspace username={user.username} onSessionExpired={onSessionExpired} />}
      {!showFinance && canCreate && <CreatorPurchaseOrders onSessionExpired={onSessionExpired} />}
      {!canCreate && !canApprove && (
        <section>
          <h1>Purchase orders</h1>
          <p className="panel-message orders-panel">This account has no purchase order role.</p>
        </section>
      )}
    </>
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
            <SignedInWorkspace key={user.username} user={user} onSessionExpired={endSession} />
          </>
        )}
      </main>
    </>
  );
}
