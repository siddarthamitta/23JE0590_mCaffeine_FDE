import { useEffect, useRef, useState } from 'react';
import { requestJson } from './api.js';
import { OriginalPdf, PdfUpload } from './OriginalPdf.jsx';
import PoStatus from './PoStatus.jsx';
import { ActionHistory, PurchaseOrderFields } from './PurchaseOrderDetails.jsx';
import { buildPoPatch, emptyLineItem, encodePoForm, formFromPo, pdfSuggestionsForForm } from './purchaseOrderForm.js';

const noItemsWarning = 'Line items not checked';
const reviewIcons = { success: '✓', warning: '!', error: '!' };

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
  const [review, setReview] = useState(null);
  const [autofillNotice, setAutofillNotice] = useState(null);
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
  const visibleWarnings = form?.items.length === 0 && !warnings.includes(noItemsWarning)
    ? [...warnings, noItemsWarning]
    : warnings;

  function updateForm(update, clearErrorsAt) {
    setRecord((current) => ({ ...current, form: update(current.form) }));
    setFieldErrors((current) => Object.fromEntries(
      Object.entries(current).filter(([key]) => !key.startsWith(clearErrorsAt)),
    ));
    setFeedback('');
    setReview(null);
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
        headers: {
          'Content-Type': 'application/pdf',
          'X-PDF-Filename': encodeURIComponent(file.name),
        },
        body: file,
      });
      setRecord((current) => ({
        ...current,
        po: {
          ...current.po,
          has_pdf: attachment.has_pdf,
          pdf_original_filename: attachment.pdf_original_filename,
        },
      }));
      setAutofillNotice(null);
    } catch (requestError) {
      if (requestError.status === 401) onSessionExpired();
      else throw requestError;
    } finally {
      setWorking(null);
    }
  }

  async function reviewPo(candidate) {
    const { fields, fieldErrors: formatErrors } = encodePoForm(candidate);
    setError('');
    setFeedback('');
    setReview(null);
    try {
      const result = await requestJson(`${path}/check`, { method: 'POST', json: fields });
      const issues = { ...result.field_errors, ...formatErrors };
      setFieldErrors(issues);
      setWarnings(result.warnings);
      const [firstIssue] = Object.values(issues);
      if (firstIssue) {
        setReview({
          tone: 'error',
          title: 'Review the highlighted fields',
          message: issues.document_total_paise ?? firstIssue,
        });
      } else if (result.warnings.length) {
        setReview({ tone: 'warning', title: 'Header checks passed', message: result.warnings.join('. ') });
      } else {
        setReview({ tone: 'success', title: 'All checks passed' });
      }
    } catch (requestError) {
      if (requestError.status === 401) {
        onSessionExpired();
        return;
      }
      setFieldErrors((current) => ({ ...current, ...formatErrors }));
      setReview({ tone: 'error', title: 'Could not check details', message: requestError.message });
    }
  }

  async function checkDetails() {
    if (!editable || working) return;
    setWorking('check');
    try {
      await reviewPo(form);
    } finally {
      setWorking(null);
    }
  }

  async function autofill() {
    if (!editable || !po.has_pdf || working) return;
    setWorking('autofill');
    setAutofillNotice(null);
    setReview(null);
    try {
      const result = await requestJson(`${path}/autofill`, { method: 'POST' });
      if (result.extraction_method === 'manual') {
        setAutofillNotice({ message: result.message });
        await reviewPo(form);
        return;
      }

      const suggestions = pdfSuggestionsForForm(form, result);
      const header = { ...form.header, ...suggestions.header };
      const items = suggestions.items.length ? suggestions.items : form.items;
      const messages = [];
      let reviewedForm = form;

      if (Object.keys(suggestions.header).length || suggestions.items.length) {
        reviewedForm = { ...form, header, items, extractionMethod: result.extraction_method };
        setRecord((current) => ({ ...current, form: reviewedForm }));
        if (suggestions.items.length) {
          setWarnings((current) => current.filter((warning) => warning !== noItemsWarning));
        }
        messages.push('Review the autofilled details, then save your changes.');
      }
      if (Object.values(header).some((value) => !value.trim())) {
        messages.push('Enter any missing header details by hand.');
      }
      if (!items.length) {
        messages.push('Line items could not be read reliably. Enter them by hand.');
      }
      setAutofillNotice({ message: messages.join(' ') || 'Your existing entries were kept.' });
      await reviewPo(reviewedForm);
    } catch (requestError) {
      if (requestError.status === 401) onSessionExpired();
      else setAutofillNotice({ message: requestError.message, isError: true });
    } finally {
      setWorking(null);
    }
  }

  async function save(shouldSubmit) {
    if (!editable || working) return;
    const draft = buildPoPatch(form, formFromPo(po));
    setError('');
    setFeedback('');
    setReview(null);
    if (Object.keys(draft.fieldErrors).length) {
      setFieldErrors((current) => ({ ...current, ...draft.fieldErrors }));
      setError('Check the highlighted fields.');
      return;
    }
    if (shouldSubmit) {
      setWarnings([]);
      setFieldErrors({});
    }

    const hasEdits = Object.keys(draft.patch).length > 0;
    setWorking(shouldSubmit ? 'submit' : 'save');
    try {
      let savedPo = po;
      if (hasEdits) {
        const updated = await requestJson(path, { method: 'PATCH', json: draft.patch });
        savedPo = { ...po, ...updated };
        setRecord({ po: savedPo, form: formFromPo(savedPo) });
        setAutofillNotice(null);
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
      if (requestError.details?.field_errors) setFieldErrors(requestError.details.field_errors);
      if (requestError.details?.warnings) setWarnings(requestError.details.warnings);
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
          {review?.tone !== 'warning' && visibleWarnings.length > 0 && (
            <ul className="editor-warnings" aria-label="PO warnings">
              {visibleWarnings.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>
          )}
          <OriginalPdf href={`${path}/pdf`} hasPdf={po.has_pdf} extractionMethod={form.extractionMethod}>
            {editable && (
              <PdfUpload
                hasPdf={po.has_pdf}
                filename={po.pdf_original_filename}
                working={working}
                onUpload={uploadPdf}
              />
            )}
            {editable && po.has_pdf && (
              <div className="pdf-autofill">
                <button className="button-secondary" type="button" disabled={Boolean(working)} onClick={autofill}>
                  {working === 'autofill' ? 'Reading PDF…' : 'Autofill from PDF'}
                </button>
                {autofillNotice && (
                  <p
                    className={autofillNotice.isError ? 'form-error' : 'pdf-extraction'}
                    role={autofillNotice.isError ? 'alert' : 'status'}
                  >{autofillNotice.message}</p>
                )}
              </div>
            )}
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
              {review && (
                <div className={`review-feedback review-feedback--${review.tone}`} role={review.tone === 'error' ? 'alert' : 'status'}>
                  <span className="review-feedback-icon" aria-hidden="true">{reviewIcons[review.tone]}</span>
                  <div>
                    <strong>{review.title}</strong>
                    {review.message && <p>{review.message}</p>}
                  </div>
                </div>
              )}
              {editable && (
                <div className="editor-actions">
                  <button className="button-secondary" type="button" onClick={checkDetails}>
                    {working === 'check' ? 'Checking…' : 'Check details'}
                  </button>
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
