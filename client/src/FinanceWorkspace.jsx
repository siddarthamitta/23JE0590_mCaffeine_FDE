import { useEffect, useState } from 'react';
import { requestJson } from './api.js';
import { OriginalPdf } from './OriginalPdf.jsx';
import PoStatus from './PoStatus.jsx';
import { ActionHistory, PurchaseOrderFields } from './PurchaseOrderDetails.jsx';
import { formFromPo, paiseToRupees } from './purchaseOrderForm.js';

function useApprovalData(path, onSessionExpired) {
  const [resource, setResource] = useState({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    requestJson(path, { signal: controller.signal }).then(
      (data) => {
        if (!controller.signal.aborted) setResource({ status: 'ready', data });
      },
      (error) => {
        if (controller.signal.aborted) return;
        if (error.status === 401) onSessionExpired();
        else setResource({ status: 'error', message: error.message });
      },
    );
    return () => controller.abort();
  }, [path, attempt, onSessionExpired]);

  function retry() {
    setResource({ status: 'loading' });
    setAttempt((current) => current + 1);
  }

  return { resource, retry };
}

function FinanceLoadError({ message, onRetry }) {
  return (
    <div className="notice">
      <p role="alert">{message}</p>
      <button className="button-secondary" type="button" onClick={onRetry}>Try again</button>
    </div>
  );
}

function FinanceQueue({ onOpen, onSessionExpired, feedback }) {
  const { resource, retry } = useApprovalData('/api/approvals', onSessionExpired);

  return (
    <section aria-labelledby="finance-title">
      <h1 id="finance-title">Finance queue</h1>
      {feedback && <p className="editor-feedback save-feedback" role="status">{feedback}</p>}
      <div className="orders-panel">
        {resource.status === 'loading' && <p className="panel-message" role="status">Loading submitted POs…</p>}
        {resource.status === 'error' && <FinanceLoadError message={resource.message} onRetry={retry} />}
        {resource.status === 'ready' && (
          resource.data.length === 0 ? (
            <p className="panel-message">No POs are waiting for a decision.</p>
          ) : (
            <table aria-labelledby="finance-title">
              <thead>
                <tr>
                  <th scope="col">PO number</th>
                  <th scope="col">Vendor</th>
                  <th scope="col">Created by</th>
                  <th scope="col">PO total (₹)</th>
                </tr>
              </thead>
              <tbody>
                {resource.data.map((po) => (
                  <tr key={po.id}>
                    <td className="po-number">
                      <button className="po-link" type="button" onClick={() => onOpen(po.id)}>{po.po_number}</button>
                    </td>
                    <td>{po.vendor_name}</td>
                    <td>{po.creator_username}</td>
                    <td>{paiseToRupees(po.document_total_paise)}</td>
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

function FinancePo({ poId, username, onBack, onDecided, onSessionExpired }) {
  const path = `/api/approvals/${encodeURIComponent(poId)}`;
  const { resource, retry } = useApprovalData(path, onSessionExpired);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(null);

  const po = resource.data;
  const isOwnPo = po?.creator_username === username;
  const decisionDisabled = isOwnPo || Boolean(pending);

  async function decide(action) {
    if (!po || decisionDisabled) return;
    setError('');
    setReasonError('');

    const isRejection = action === 'reject';
    const trimmedReason = reason.trim();
    if (isRejection && !trimmedReason) {
      setReasonError('Enter a rejection reason.');
      return;
    }

    setPending(action);
    try {
      await requestJson(`${path}/${action}`, {
        method: 'POST',
        json: isRejection ? { reason: trimmedReason } : undefined,
      });
      onDecided(action);
    } catch (requestError) {
      if (requestError.status === 401) onSessionExpired();
      else setError(requestError.message);
    } finally {
      setPending(null);
    }
  }

  return (
    <section aria-labelledby="finance-po-title">
      <button className="back-link" type="button" onClick={onBack} disabled={Boolean(pending)}>
        <span aria-hidden="true">←</span> Finance queue
      </button>
      <div className="section-heading editor-heading">
        <h1 id="finance-po-title">{po?.po_number || 'Purchase order'}</h1>
        {po && <PoStatus status={po.status} />}
      </div>

      {resource.status === 'loading' && <p className="orders-panel panel-message" role="status">Loading purchase order…</p>}
      {resource.status === 'error' && (
        <div className="orders-panel">
          <FinanceLoadError message={resource.message} onRetry={retry} />
        </div>
      )}
      {po && (
        <>
          <PurchaseOrderFields form={formFromPo(po)} creatorUsername={po.creator_username} />
          <OriginalPdf href={`${path}/pdf`} hasPdf={po.has_pdf} extractionMethod={po.extraction_method} />
          <ActionHistory history={po.history ?? []} />

          <section className="editor-card" aria-labelledby="decision-title">
            <h2 id="decision-title">Decision</h2>
            {isOwnPo && <p className="editor-empty">You created this PO. Another approver must decide it.</p>}
            <form className="decision-form" onSubmit={(event) => {
              event.preventDefault();
              void decide('reject');
            }}>
              <div className="editor-field">
                <label htmlFor="rejection-reason">Rejection reason</label>
                <textarea
                  id="rejection-reason"
                  className="editor-input"
                  value={reason}
                  disabled={decisionDisabled}
                  aria-invalid={reasonError ? true : undefined}
                  aria-describedby={reasonError ? 'rejection-reason-error' : undefined}
                  onChange={(event) => {
                    setReason(event.target.value);
                    setReasonError('');
                  }}
                />
                {reasonError && <p className="field-error" id="rejection-reason-error" role="alert">{reasonError}</p>}
              </div>
              {error && <p className="form-error" role="alert">{error}</p>}
              <div className="editor-actions">
                <button className="button-secondary button-reject" type="submit" disabled={decisionDisabled}>
                  {pending === 'reject' ? 'Rejecting…' : 'Reject'}
                </button>
                <button className="button-primary" type="button" onClick={() => void decide('approve')} disabled={decisionDisabled}>
                  {pending === 'approve' ? 'Approving…' : 'Approve'}
                </button>
              </div>
            </form>
          </section>
        </>
      )}
    </section>
  );
}

export default function FinanceWorkspace({ username, onSessionExpired }) {
  const [poId, setPoId] = useState(null);
  const [feedback, setFeedback] = useState('');

  if (poId) {
    return (
      <FinancePo
        key={poId}
        poId={poId}
        username={username}
        onBack={() => setPoId(null)}
        onDecided={(action) => {
          setFeedback(action === 'approve' ? 'PO approved.' : 'PO rejected.');
          setPoId(null);
        }}
        onSessionExpired={onSessionExpired}
      />
    );
  }

  return (
    <FinanceQueue
      feedback={feedback}
      onOpen={(id) => {
        setFeedback('');
        setPoId(id);
      }}
      onSessionExpired={onSessionExpired}
    />
  );
}
