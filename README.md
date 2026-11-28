# mCaffeine purchase orders

**Siddartha Mitta · 23JE0590**

Operations creates a purchase order (PO), attaches the supplier’s PDF, and sends it to Finance. Finance can approve it or send it back with a reason. The creator fixes and resubmits the same PO, so the original document and the decision history are still on one page.

## Try the app

[Live app on Render](https://two3je0590-mcaffeine-fde.onrender.com/)

| Username | Demo password | Access |
| --- | --- | --- |
| `creator1` | `creator1@2026` | Creator |
| `creator2` | `creator2@2026` | Creator |
| `approver1` | `approver1@2026` | Approver |
| `lead1` | `lead1@2026` | Creator and approver |

Start as `creator1`, click **New PO**, and attach a PDF from the assignment pack. Use **Autofill from PDF**, review the fields, and click **Check details** before submitting. Then sign in as `approver1` and open it from the Finance queue. To see the full history, reject it with a reason, correct and resubmit it as the creator, then approve it as Finance.

## PDF reading

Both Part 1 levels are implemented. **L1** suggests the PO number, date, vendor, and printed total. **L2** suggests SKU, description, quantity, unit price, and line total. Suggestions fill blank header fields and an empty line-item table. You can edit them before saving, and the PO shows the saved extraction method.

The clean sample gives five rows totaling ₹2,54,200, including the wrapped description on `MC-027`. The mismatch sample keeps the printed ₹1,42,500 even though its rows add up to ₹1,24,500. **Check details** flags that difference before submit. The signed resend hits the duplicate check if its PO number is already saved. The garbled sample falls back to manual entry.

## How it fits together

```mermaid
flowchart TB
    Browser["Creator or Finance browser"]
    App["Express on Render<br/>Serves React and runs PDF.js"]
    DB[("Supabase Postgres<br/>POs, accounts, history and PDF keys")]
    Storage["Supabase Storage<br/>Original PDFs in private po-pdfs bucket"]

    Browser -->|HTTPS| App
    App -->|Read and save records| DB
    App -->|Upload and read PDFs| Storage
    Browser -. View via signed URL .-> Storage
```

1. **Attach PDF** sends the file and its original name to `PUT /api/pos/:id/pdf`. Express checks the session, creator role, ownership, and editable status. `pdf-lib` checks the file structure, and Express limits the upload to 5 MB.
2. Express uploads the PDF under a generated key in the private bucket. It locks and rechecks the PO, saves the key and filename together in Postgres, then returns the attachment details to the browser. If the database write fails, the server attempts to clean up the new upload.
3. **Autofill from PDF** fetches the saved file on the server. PDF.js reads its text layer, and the browser gets editable suggestions. **Open original PDF** checks access before redirecting to a short-lived signed link.

The project started with a small Express server. The React client uses Vite and plain CSS. Express serves the built client alongside the API on one origin so the app can use an HttpOnly session cookie. Passwords are hashed with bcrypt. Amounts are stored in paise, which lets the server apply the ₹1 tolerance without floating-point rounding. Postgres enforces unique PO numbers and records each action in the same transaction as its status change.

`/health` runs `SELECT 1` and returns `503` if the database is unreachable. Server errors appear with timestamps in Render’s logs.

## Access rules

| Response | When it’s used |
| --- | --- |
| `401` | `requireAuth` rejects a missing, invalid, or expired session. |
| `403` | `requireCreator` and `requireApprover` guard their routes. `decidePo` also blocks `lead1` and any other approver from deciding on their own PO. |
| `404` | `readOwnedPo` and the creator detail and PDF routes query by PO ID and owner. An order owned by another creator looks the same as a missing order. Finance detail and PDF routes look up submitted POs only. |

The [server routes](server.js) also lock edits after submission. Rejection requires a reason, and only draft and rejected POs can be changed. **Submit** runs the checks again against the saved data.

## Run it locally

1. From the repo root, use Node.js 24 and run `npm ci --include=dev`. Copy [`.env.example`](.env.example) to `.env`.
2. In a fresh Supabase project, run the [initial schema](db/migrations/20261127000000_initial_po_schema.sql) and the [filename migration](db/migrations/20261128000000_add_po_pdf_original_filename.sql) in that order. Create a private `po-pdfs` bucket.
3. Set `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `SUPABASE_STORAGE_BUCKET`, `JWT_SECRET`, and the four `*_PASSWORD` values in `.env`. If your connection string uses `sslrootcert`, point it to the CA certificate on your machine.

```sh
node --env-file=.env seed.js
npm run build
node --env-file=.env server.js
```

Open [localhost:3000](http://localhost:3000). The seed script creates the demo accounts and roles.

## Where extraction stops

The [parser](pdfAutofill.js) looks for plausible values beside known PO labels and uses the table header positions to find the item columns. A readable table or at least two plausible header fields is enough to offer suggestions. Scans, garbled text, and unfamiliar layouts can leave fields or the whole table for manual entry.

I’d add OCR as a fallback by rendering unreadable pages to images and passing the recognized text and positions to the same parser. The creator would still review the suggestions, especially quantities and prices where a misread digit can change the total.
