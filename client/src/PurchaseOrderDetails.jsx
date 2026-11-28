import { headerFields, itemFields } from './purchaseOrderForm.js';

const actionLabels = {
  SUBMIT: 'Submitted',
  REJECT: 'Rejected',
  RESUBMIT: 'Resubmitted',
  APPROVE: 'Approved',
};
const historyDateFormat = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

function FieldInput({ field, id, value, error, onChange, accessibleName }) {
  if (!onChange) {
    return <span className="editor-readonly">{value || '—'}</span>;
  }

  return (
    <>
      <input
        className="editor-input"
        id={id}
        aria-label={accessibleName}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        inputMode={field.inputMode}
        placeholder={field.placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {error && <p className="field-error" id={`${id}-error`}>{error}</p>}
    </>
  );
}

export function PurchaseOrderFields({ form, fieldErrors = {}, edit, creatorUsername }) {
  return (
    <>
      <section className="editor-card" aria-labelledby="header-title">
        <h2 id="header-title">PO details</h2>
        <div className="editor-grid">
          {headerFields.map((field) => {
            const apiName = field.apiName ?? field.name;
            const id = `po-${field.name}`;
            return (
              <div className="editor-field" key={field.name}>
                {edit ? <label htmlFor={id}>{field.label}</label> : (
                  <span className="editor-label">{field.label}</span>
                )}
                <FieldInput
                  field={field}
                  id={id}
                  value={form.header[field.name]}
                  error={fieldErrors[apiName]}
                  onChange={edit && ((value) => edit.changeHeader(field.name, value, apiName))}
                />
              </div>
            );
          })}
          {creatorUsername && (
            <div className="editor-field">
              <span className="editor-label">Created by</span>
              <span className="editor-readonly">{creatorUsername}</span>
            </div>
          )}
        </div>
      </section>

      <section className="editor-card" aria-labelledby="items-title">
        <div className="section-heading">
          <h2 id="items-title">Line items</h2>
          {edit && <button className="button-secondary" type="button" onClick={edit.addItem}>Add item</button>}
        </div>
        {form.items.length === 0 ? (
          <p className="editor-empty">No line items.</p>
        ) : (
          <div className="line-items-scroll">
            <table className="line-items-table" aria-labelledby="items-title">
              <thead>
                <tr>
                  {itemFields.map((field) => <th key={field.name} scope="col">{field.label}</th>)}
                  {edit && <th scope="col"><span className="sr-only">Row actions</span></th>}
                </tr>
              </thead>
              <tbody>
                {form.items.map((item, index) => (
                  <tr key={item.key}>
                    {itemFields.map((field) => {
                      const errorKey = `items.${index}.${field.apiName ?? field.name}`;
                      return (
                        <td key={field.name}>
                          <FieldInput
                            field={field}
                            id={`po-${item.key}-${field.name}`}
                            accessibleName={`Line ${index + 1} ${field.label}`}
                            value={item[field.name]}
                            error={fieldErrors[errorKey]}
                            onChange={edit && ((value) => edit.changeItem(item.key, field.name, value, errorKey))}
                          />
                        </td>
                      );
                    })}
                    {edit && (
                      <td>
                        <button
                          className="remove-item"
                          type="button"
                          aria-label={`Remove line ${index + 1}`}
                          title="Remove line"
                          onClick={() => edit.removeItem(item.key)}
                        >
                          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v6m4-6v6" />
                          </svg>
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

export function ActionHistory({ history }) {
  return (
    <section className="editor-card" aria-labelledby="history-title">
      <h2 id="history-title">Action history</h2>
      {history.length === 0 ? (
        <p className="editor-empty">No actions yet.</p>
      ) : (
        <ol className="history-list">
          {history.map((entry) => (
            <li key={entry.id}>
              <div className="history-entry">
                <strong>{actionLabels[entry.action] ?? entry.action}</strong>
                <span>{entry.actor_username}</span>
                <time dateTime={entry.acted_at}>{historyDateFormat.format(new Date(entry.acted_at))}</time>
              </div>
              {entry.remark && (
                <p className="history-remark">
                  {entry.action === 'REJECT' && <strong>Reason </strong>}
                  {entry.remark}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
