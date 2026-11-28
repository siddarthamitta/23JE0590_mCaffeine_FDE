import { useRef, useState } from 'react';

const maxPdfBytes = 5 * 1024 * 1024;

export function OriginalPdf({ href, hasPdf, extractionMethod, children }) {
  return (
    <section className="editor-card" aria-labelledby="original-pdf-title">
      <div className="section-heading">
        <h2 id="original-pdf-title">Original PDF</h2>
        {hasPdf && (
          <a className="po-link" href={href} target="_blank" rel="noopener noreferrer">Open original PDF</a>
        )}
      </div>
      {extractionMethod && (
        <p className="pdf-extraction">
          Extraction method <strong>{extractionMethod === 'text_layer' ? 'PDF text layer' : 'Manual entry'}</strong>
        </p>
      )}
      {children}
      {!hasPdf && !children && <p className="editor-empty">No PDF attached.</p>}
    </section>
  );
}

export function PdfUpload({ hasPdf, filename, working, onUpload }) {
  const input = useRef(null);
  const [file, setFile] = useState(null);
  const [error, setError] = useState('');
  const displayedFilename = hasPdf ? (filename || 'PDF attached') : (file?.name || 'No file chosen');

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
          <span className="editor-label" id="po-pdf-file-label">PDF file (up to 5 MB)</span>
          <div className="pdf-file-picker">
            <input
              id="po-pdf-file"
              type="file"
              accept=".pdf,application/pdf"
              ref={input}
              hidden
              disabled={Boolean(working)}
              onChange={chooseFile}
            />
            <button
              className="button-secondary"
              type="button"
              disabled={Boolean(working)}
              aria-describedby="po-pdf-file-label po-pdf-file-name"
              onClick={() => input.current?.click()}
            >Choose file</button>
            <span className="pdf-file-name" id="po-pdf-file-name" aria-live="polite">{displayedFilename}</span>
          </div>
        </div>
        <button className="button-secondary" type="button" disabled={!file || Boolean(working)} onClick={attach}>
          {working === 'upload' ? 'Uploading…' : hasPdf ? 'Replace PDF' : 'Attach PDF'}
        </button>
      </div>
      {error && <p className="form-error editor-feedback" role="alert">{error}</p>}
    </>
  );
}
