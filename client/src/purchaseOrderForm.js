export function paiseToRupees(value) {
  if (value === null || value === undefined) return '';
  const paise = BigInt(value);
  const absolute = paise < 0n ? -paise : paise;
  const sign = paise < 0n ? '-' : '';
  const fractional = String(absolute % 100n).padStart(2, '0');
  return `${sign}${absolute / 100n}.${fractional}`;
}

function rupeesToPaise(value) {
  const match = /^(-?)(\d*)(?:\.(\d{0,2}))?$/.exec(value);
  if (!match || (!match[2] && !match[3])) {
    throw new Error('Enter rupees with up to two decimal places.');
  }
  const [, sign, whole, fraction = ''] = match;
  const amount = BigInt(whole || '0') * 100n + BigInt(fraction.padEnd(2, '0'));
  const paise = sign ? -amount : amount;
  if (paise < -9223372036854775808n || paise > 9223372036854775807n) {
    throw new Error('This amount is outside the supported range.');
  }
  return paise.toString();
}

function dateToIso(value) {
  const parts = /^(\d{2})-(\d{2})-(\d{4})$/.exec(value);
  const iso = parts ? `${parts[3]}-${parts[2]}-${parts[1]}` : value;
  const date = new Date(`${iso}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(iso) ||
    iso.startsWith('0000-') ||
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== iso
  ) {
    throw new Error('Enter a valid date in DD-MM-YYYY format.');
  }
  return iso;
}

function validateQuantity(value) {
  if (!/^-?(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(value)) {
    throw new Error('Enter a quantity with up to three decimal places.');
  }
  const wholeDigits = value.replace(/^-?0*/, '').split('.')[0];
  if (wholeDigits.length > 11) {
    throw new Error('This quantity is outside the supported range.');
  }
  return value;
}

export const headerFields = [
  { name: 'po_number', label: 'PO number' },
  { name: 'po_date', label: 'PO date', placeholder: 'DD-MM-YYYY', encode: dateToIso },
  { name: 'vendor_name', label: 'Vendor' },
  { name: 'document_total_rupees', apiName: 'document_total_paise', label: 'PO total (₹)', inputMode: 'decimal', encode: rupeesToPaise },
];

export const itemFields = [
  { name: 'sku', label: 'SKU' },
  { name: 'description', label: 'Description' },
  { name: 'quantity', label: 'Quantity', inputMode: 'decimal', encode: validateQuantity },
  { name: 'unit_price_rupees', apiName: 'unit_price_paise', label: 'Unit price (₹)', inputMode: 'decimal', encode: rupeesToPaise },
  { name: 'line_total_rupees', apiName: 'line_total_paise', label: 'Line total (₹)', inputMode: 'decimal', encode: rupeesToPaise },
];

export function formFromPo(po) {
  return {
    extractionMethod: po.extraction_method ?? 'manual',
    header: {
      po_number: po.po_number ?? '',
      po_date: po.po_date?.split('-').reverse().join('-') ?? '',
      vendor_name: po.vendor_name ?? '',
      document_total_rupees: paiseToRupees(po.document_total_paise),
    },
    items: po.items.map((item) => ({
      key: `line-${item.line_number}`,
      sku: item.sku ?? '',
      description: item.description ?? '',
      quantity: item.quantity == null ? '' : String(item.quantity),
      unit_price_rupees: paiseToRupees(item.unit_price_paise),
      line_total_rupees: paiseToRupees(item.line_total_paise),
    })),
  };
}

export function pdfSuggestionsForForm(form, { fields, items }) {
  const suggestions = formFromPo({ ...fields, items: form.items.length ? [] : items ?? [] });
  return {
    header: Object.fromEntries(
      Object.entries(suggestions.header).filter(([name, value]) => value && !form.header[name].trim()),
    ),
    items: suggestions.items,
  };
}

export function emptyLineItem(key) {
  return { key, ...Object.fromEntries(itemFields.map(({ name }) => [name, ''])) };
}

export function encodePoForm(form, previousForm) {
  const fields = {};
  const fieldErrors = {};

  function encodeField(target, field, value, path = '') {
    const apiName = field.apiName ?? field.name;
    const text = value.trim();
    try {
      target[apiName] = text ? (field.encode ? field.encode(text) : text) : null;
    } catch (error) {
      fieldErrors[`${path}${apiName}`] = error.message;
    }
  }

  for (const field of headerFields) {
    const value = form.header[field.name];
    if (!previousForm || value !== previousForm.header[field.name]) encodeField(fields, field, value);
  }

  if (!previousForm || JSON.stringify(form.items) !== JSON.stringify(previousForm.items)) {
    fields.items = form.items.map((item, index) => {
      const row = {};
      for (const field of itemFields) encodeField(row, field, item[field.name], `items.${index}.`);
      return row;
    });
  }

  return { fields, fieldErrors };
}

export function buildPoPatch(form, previousForm) {
  const { fields: patch, fieldErrors } = encodePoForm(form, previousForm);
  if (form.extractionMethod !== previousForm.extractionMethod) {
    patch.extraction_method = form.extractionMethod;
  }
  return { patch, fieldErrors };
}
