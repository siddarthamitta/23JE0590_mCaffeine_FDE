import { createClient } from '@supabase/supabase-js';
import { PDFDocument } from 'pdf-lib';

export const maxPdfBytes = 5 * 1024 * 1024;
const pdfHeader = Buffer.from('%PDF-');
const storageTimeoutMs = 15_000;

let storage;

export async function isValidPdf(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.subarray(0, pdfHeader.length).equals(pdfHeader)) {
    return false;
  }

  try {
    const document = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      throwOnInvalidObject: true,
      updateMetadata: false,
    });
    return document.getPageCount() > 0;
  } catch {
    return false;
  }
}

export async function getPrivatePdfBucket() {
  const bucketName = process.env.SUPABASE_STORAGE_BUCKET?.trim();
  if (!storage) {
    const url = process.env.SUPABASE_URL?.trim();
    const secretKey = process.env.SUPABASE_SECRET_KEY?.trim();
    if (!url || !secretKey || !bucketName) {
      throw new Error('Supabase PDF storage is not configured');
    }

    storage = createClient(url, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        fetch: (resource, options) => {
          const deadline = AbortSignal.timeout(storageTimeoutMs);
          const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
          return fetch(resource, { ...options, signal });
        },
      },
    }).storage;
  }

  const { data, error } = await storage.getBucket(bucketName);
  if (error) throw error;
  if (data?.public !== false) {
    throw new Error('The PO PDF bucket must be private');
  }
  return storage.from(bucketName);
}
