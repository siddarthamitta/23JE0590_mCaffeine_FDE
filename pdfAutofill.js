const orderNumberLabel = /^(?:(?:p\s*\.?\s*o\.?|purchase\s+order|order)\s*(?:number\b|no\b\.?|#))\s*[:#]?\s*/i;
const orderDateLabel = /\b(?:p\s*\.?\s*o\.?|purchase\s+order|order)\s+date\b\s*:?\s*/i;
const vendorLabel = /^(?:vendor|supplier)(?:\s+name)?\b\s*:?\s*/i;
const totalLabel = /^(?:p\s*\.?\s*o\.?\s+total|grand\s+total|document\s+total)\b\s*:?\s*/i;
const groupedWhole = /^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})$/;
const itemColumnLabels = [
  /^(?:sku|item code)$/i,
  /^(?:item )?description$/i,
  /^(?:qty\.?|quantity)$/i,
  /^(?:unit (?:price|rate)|rate)(?:\s*\((?:₹|rs\.?|inr)\))?$/i,
  /^(?:line total|amount|total)(?:\s*\((?:₹|rs\.?|inr)\))?$/i,
];
const months = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

function textRows(items) {
  const runs = items
    .filter((item) => item.str?.trim())
    .map((item) => ({
      text: item.str.trim().replace(/\s+/g, ' '),
      x: item.transform[4],
      y: item.transform[5],
      height: item.height,
    }))
    .sort((a, b) => b.y - a.y || a.x - b.x);

  const rows = [];
  for (const run of runs) {
    let row = rows.at(-1);
    if (!row || row.y - run.y > 2) {
      row = { y: run.y, runs: [] };
      rows.push(row);
    }
    row.runs.push(run);
  }

  for (const row of rows) {
    row.runs.sort((a, b) => a.x - b.x);
    row.text = row.runs.map((run) => run.text).join(' ');
  }
  return rows;
}

function parseOrderNumber(value) {
  const number = value.split(orderDateLabel, 1)[0].trim();
  return /^[A-Z0-9][A-Z0-9._/-]*$/i.test(number) ? number.toUpperCase() : undefined;
}

function parseDate(value) {
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?=\s|$)/.exec(value);
  const numeric = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?=\s|$)/.exec(value);
  const named = /^(\d{1,2})\s+([a-z]+)\s+(\d{4})(?=\s|$)/i.exec(value);
  let date;

  if (iso) {
    date = iso[0];
  } else if (numeric) {
    date = `${numeric[3]}-${numeric[2].padStart(2, '0')}-${numeric[1].padStart(2, '0')}`;
  } else if (named) {
    const label = named[2].toLowerCase();
    const month = months.findIndex((name) => name === label || name.slice(0, 3) === label);
    if (month !== -1) {
      date = `${named[3]}-${String(month + 1).padStart(2, '0')}-${named[1].padStart(2, '0')}`;
    }
  }

  if (!date || date.startsWith('0000-')) return;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date) return date;
}

function parseVendor(value) {
  const name = value.split(/\s+(?=(?:delivery(?:\s+address)?|deliver\s+to|ship\s+to|payment(?:\s+terms)?)\s*:)/i, 1)[0].trim();
  return /\p{L}/u.test(name) && !name.includes('\uFFFD') ? name : undefined;
}

function parseAmountPaise(value, wholeCell = false) {
  const match = /^(?:₹|INR\b|Rs\.?)?\s*(-?)([\d,]+)(?:\.(\d{1,2}))?(?=\s|$)/i.exec(value);
  if (!match || (wholeCell && match[0] !== value)) return;

  const [, sign, whole, fraction = ''] = match;
  if (!groupedWhole.test(whole)) return;
  const amount = BigInt(whole.replaceAll(',', '')) * 100n + BigInt(fraction.padEnd(2, '0'));
  const paise = sign ? -amount : amount;
  if (paise >= -9223372036854775808n && paise <= 9223372036854775807n) return paise.toString();
}

const headerReaders = [
  ['po_number', orderNumberLabel, parseOrderNumber],
  ['po_date', orderDateLabel, parseDate],
  ['vendor_name', vendorLabel, parseVendor],
  ['document_total_paise', totalLabel, parseAmountPaise],
];

function itemColumnBoundaries(row) {
  const anchors = itemColumnLabels.map((label) => row.runs.find((run, index) => {
    const nextRun = row.runs[index + 1];
    return label.test(run.text) || (nextRun && label.test(`${run.text} ${nextRun.text}`));
  })?.x);
  if (anchors.some((x, index) => x === undefined || (index > 0 && x <= anchors[index - 1]))) return;

  const [sku, description, quantity, unitPrice, lineTotal] = anchors;
  return [
    (sku + description) / 2,
    // Leave room for descriptions that span several text runs.
    quantity - Math.min(24, (quantity - description) / 5),
    (quantity + unitPrice) / 2,
    (unitPrice + lineTotal) / 2,
  ];
}

function splitItemCells(row, boundaries) {
  const columns = Array.from({ length: boundaries.length + 1 }, () => []);
  for (const run of row.runs) {
    const index = boundaries.findIndex((boundary) => run.x < boundary);
    (index === -1 ? columns.at(-1) : columns[index]).push(run.text);
  }
  return columns.map((column) => column.join(' '));
}

function parseQuantity(value) {
  const match = /^(-?)([\d,]+)(\.\d{1,3})?$/.exec(value);
  if (!match || !groupedWhole.test(match[2])) return;

  const [, sign, whole, fraction = ''] = match;
  const digits = whole.replaceAll(',', '');
  if (digits.replace(/^0+/, '').length <= 11) return `${sign}${digits}${fraction}`;
}

function extractLineItems(pages) {
  const items = [];
  let boundaries;

  for (const rows of pages) {
    const headerIndex = rows.findIndex((row) => itemColumnBoundaries(row));
    if (headerIndex !== -1) boundaries = itemColumnBoundaries(rows[headerIndex]);
    if (!boundaries) continue;

    let previousRowY;
    for (const row of rows.slice(headerIndex + 1)) {
      if (totalLabel.test(row.text)) return items;

      const [sku, description, quantityText, priceText, totalText] = splitItemCells(row, boundaries);
      if (description && !sku && !quantityText && !priceText && !totalText) {
        const maxGap = row.runs.reduce((gap, run) => Math.max(gap, run.height * 2), 18);
        if (previousRowY === undefined || previousRowY - row.y > maxGap || description.includes('\uFFFD')) {
          return [];
        }
        items.at(-1).description += ` ${description}`;
        previousRowY = row.y;
        continue;
      }

      const quantity = parseQuantity(quantityText);
      const unitPrice = parseAmountPaise(priceText, true);
      const lineTotal = parseAmountPaise(totalText, true);
      if (
        !/^[A-Z0-9][A-Z0-9._/-]*$/i.test(sku) ||
        !description || description.includes('\uFFFD') ||
        quantity === undefined || unitPrice === undefined || lineTotal === undefined
      ) {
        // Preserve the printed amounts, including mismatches, but do not suggest an incomplete table.
        return [];
      }

      items.push({
        line_number: items.length + 1,
        sku,
        description,
        quantity,
        unit_price_paise: unitPrice,
        line_total_paise: lineTotal,
      });
      previousRowY = row.y;
    }
  }

  return items;
}

function manualEntry() {
  return {
    extraction_method: 'manual',
    fields: {},
    items: [],
    message: 'This PDF could not be read automatically. Enter the PO details by hand.',
  };
}

export async function extractPurchaseOrder(bytes) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: bytes, isEvalSupported: false, verbosity: 0 });
  const fields = {};
  const pages = [];

  try {
    const pdf = await task.promise;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const { items } = await page.getTextContent();
      const rows = textRows(items);
      pages.push(rows);
      for (const { text } of rows) {
        for (const [field, label, readValue] of headerReaders) {
          if (Object.hasOwn(fields, field)) continue;
          const match = label.exec(text);
          if (!match) continue;
          const value = readValue(text.slice(match.index + match[0].length));
          if (value !== undefined) fields[field] = value;
        }
      }
    }
  } catch {
    return manualEntry();
  } finally {
    await task.destroy().catch(() => {});
  }

  const items = extractLineItems(pages);
  // A single plausible label can occur by chance in garbled or unrelated text.
  if (Object.keys(fields).length < 2 && !items.length) return manualEntry();
  return { extraction_method: 'text_layer', fields, items };
}
