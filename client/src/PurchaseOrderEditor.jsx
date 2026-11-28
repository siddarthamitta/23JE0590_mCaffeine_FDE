import { useEffect, useRef, useState } from 'react';
import { requestJson } from './api.js';
import { OriginalPdf, PdfUpload } from './OriginalPdf.jsx';
import PoStatus from './PoStatus.jsx';
import { ActionHistory, PurchaseOrderFields } from './PurchaseOrderDetails.jsx';
import { buildPoPatch, emptyLineItem, formFromPo } from './purchaseOrderForm.js';

export default function PurchaseOrderEditor({ poId, onBack, onSessionExpired }) {
  const path = `/api/pos/${encodeURIComponent(poId)}`;
  const [record, setRecord] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [working, setWorking] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});
  const [warnings, setWarnings] = useState([]);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const nextItemKey = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    requestJson(path, { signal: controller.signal }).then(
      (po) => {
        if (!controller.signal.aborted) setRecord({ po, form: formFromPo(po) });
      },
      (requestError) => {
        if (controller.signal.aborted) return;
        if (requestError.status === 401) onSessionExpired();
        else setLoadError(requestError.message);
      },
    );
    return () => controller.abort();
  }, [path, attempt, onSessionExpired]);

  const po = record?.po;
  const form = record?.form;
  const editable = po?.status === 'DRAFT' || po?.status === 'REJECTED';
  const isResubmission = po?.status === 'REJECTED';
  const visibleWarnings = warnings.length || !po || editable || po.items.length
    ? warnings
    : ['Line items not checked'];

  function updateForm(update, clearErrorsAt) {
    setRecord((current) => ({ ...current, form: update(current.form) }));
    setFieldErrors((current) => Object.fromEntries(
      Object.entries(current).filter(([key]) => !key.startsWith(clearErrorsAt)),
    ));
    setFeedback('');
  }

  function addItem() {
    const item = emptyLineItem(`new-${nextItemKey.current++}`);
    updateForm((current) => ({ ...current, items: [...current.items, item] }), 'items.');
    setWarnings([]);
  }

  function removeItem(key) {
    updateForm((current) => ({
      ...current,
      items: current.items.filter((item) => item.key !== key),
    }), 'items.');
    setWarnings([]);
  }

  function changeHeader(field, value, errorKey) {
    updateForm((current) => ({
      ...current,
      header: { ...current.header, [field]: value },
    }), errorKey);
  }

  function changeItem(key, field, value, errorKey) {
    updateForm((current) => ({
      ...current,
      items: current.items.map((row) => row.key === key ? { ...row, [field]: value } : row),
    }), errorKey);
  }

  async function uploadPdf(file) {
    if (!editable || working) return;
    setWorking('upload');
    try {
      const attachment = await requestJson(`${path}/pdf`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/pdf' },
        body: file,
      });
      setRecord((current) => ({
        ...current,
        po: { ...current.po, has_pdf: attachment.has_pdf },
      }));
    } catch (requestError) {
      if (requestError.status === 401) onSessionExpired();
      else throw requestError;
    } finally {
      setWorking(null);
    }
  }

  async function save(shouldSubmit) {
    if (!editable || working) return;
    const draft = buildPoPatch(form, formFromPo(po));
    setError('');
    setFeedback('');
    setWarnings([]);
    setFieldErrors(draft.fieldErrors);
    if (Object.keys(draft.fieldErrors).length) {
      setError('Check the highlighted fields.');
      return;
    }

    const hasEdits = Object.keys(draft.patch).length > 0;
    setWorking(shouldSubmit ? 'submit' : 'save');
    try {
      let savedPo = po;
      if (hasEdits) {
        const updated = await requestJson(path, { method: 'PATCH', json: draft.patch });
        savedPo = { ...po, ...updated };
        setRecord({ po: savedPo, form: formFromPo(savedPo) });
      }

      if (!shouldSubmit) {
        setFeedback(hasEdits ? 'Changes saved.' : 'No changes to save.');
        return;
      }

      const submitted = await requestJson(`${path}/submit`, { method: 'POST' });
      const nextPo = { ...savedPo, ...submitted };
      setRecord({ po: nextPo, form: formFromPo(nextPo) });
      setWarnings(submitted.warnings ?? []);
      setFeedback(isResubmission ? 'PO resubmitted.' : 'PO submitted.');

      try {
        const refreshed = await requestJson(path);
        setRecord({ po: refreshed, form: formFromPo(refreshed) });
      } catch (refreshError) {
        if (refreshError.status === 401) onSessionExpired();
        else setError('Could not refresh the action history. Reopen the PO to reload it.');
      }
    } catch (requestError) {
      if (requestError.status === 401) {
        onSessionExpired();
        return;
      }
      setError(requestError.message);
      setFieldErrors(requestError.details?.field_errors ?? {});
      setWarnings(requestError.details?.warnings ?? []);
    } finally {
      setWorking(null);
    }
  }

  return (
    <section aria-labelledby="editor-title">
      <button className="back-link" type="button" onClick={onBack} disabled={Boolean(working)}>
        <span aria-hidden="true">←</span> Purchase orders
      </button>
      <div className="section-heading editor-heading">
        <h1 id="editor-title">{po?.po_number || 'Purchase order'}</h1>
        {po && <PoStatus status={po.status} />}
      </div>

      {loadError ? (
        <div className="orders-panel notice">
          <p role="alert">{loadError}</p>
          <button className="button-secondary" type="button" onClick={() => {
            setLoadError('');
            setAttempt((current) => current + 1);
          }}>Try again</button>
        </div>
      ) : !po ? (
        <p className="orders-panel panel-message" role="status">Loading purchase order…</p>
      ) : (
        <>
          {visibleWarnings.length > 0 && (
            <ul className="editor-warnings" aria-label="PO warnings">
              {visibleWarnings.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>
          )}
          <OriginalPdf href={`${path}/pdf`} hasPdf={po.has_pdf}>
            {editable && <PdfUpload hasPdf={po.has_pdf} working={working} onUpload={uploadPdf} />}
          </OriginalPdf>
          <form onSubmit={(event) => {
            event.preventDefault();
            void save(false);
          }}>
            <fieldset className="editor-fields" disabled={Boolean(working)}>
              <PurchaseOrderFields
                form={form}
                fieldErrors={fieldErrors}
                edit={editable ? { changeHeader, changeItem, addItem, removeItem } : undefined}
              />

              {error && <p className="form-error editor-feedback" role="alert">{error}</p>}
              {feedback && <p className="editor-feedback save-feedback" role="status">{feedback}</p>}
              {editable && (
                <div className="editor-actions">
                  <button className="button-secondary" type="submit">
                    {working === 'save' ? 'Saving…' : 'Save changes'}
                  </button>
                  <button className="button-primary" type="button" onClick={() => void save(true)}>
                    {working === 'submit' ? 'Submitting…' : isResubmission ? 'Resubmit' : 'Submit'}
                  </button>
                </div>
              )}
            </fieldset>
          </form>
          <ActionHistory history={po.history ?? []} />
        </>
      )}
    </section>
  );
}
