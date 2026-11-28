import { useRef, useState } from 'react';

const maxPdfBytes = 5 * 1024 * 1024;

export function OriginalPdf({ href, hasPdf, children }) {
  return (
    <section className="editor-card" aria-labelledby="original-pdf-title">
      <div className="section-heading">
        <h2 id="original-pdf-title">Original PDF</h2>
        {hasPdf && (
          <a className="po-link" href={href} target="_blank" rel="noopener noreferrer">Open original PDF</a>
        )}
      </div>
      {children}
      {!hasPdf && !children && <p className="editor-empty">No PDF attached.</p>}
    </section>
  );
}

export function PdfUpload({ hasPdf, working, onUpload }) {
  const input = useRef(null);
  const [file, setFile] = useState(null);
  const [error, setError] = useState('');

  function chooseFile(event) {
    const nextFile = event.target.files[0];
    setError('');
    if (nextFile?.size > maxPdfBytes) {
      setFile(null);
      setError('PDF must be 5 MB or smaller.');
      event.target.value = '';
      return;
    }
    setFile(nextFile ?? null);
  }

  async function attach() {
    setError('');
    try {
      await onUpload(file);
      setFile(null);
      if (input.current) input.current.value = '';
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  return (
    <>
      <div className="pdf-upload">
        <div className="editor-field">
          <label htmlFor="po-pdf-file">PDF file (up to 5 MB)</label>
          <input
            id="po-pdf-file"
            type="file"
            accept=".pdf,application/pdf"
            ref={input}
            disabled={Boolean(working)}
            onChange={chooseFile}
          />
        </div>
        <button className="button-secondary" type="button" disabled={!file || Boolean(working)} onClick={attach}>
          {working === 'upload' ? 'Uploading…' : hasPdf ? 'Replace PDF' : 'Attach PDF'}
        </button>
      </div>
      {error && <p className="form-error editor-feedback" role="alert">{error}</p>}
    </>
  );
}
