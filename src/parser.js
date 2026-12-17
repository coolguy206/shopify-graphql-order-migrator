import xlsx from 'xlsx';

const STATE_MAP = {
  ALABAMA: 'AL', ALASKA: 'AK', ARIZONA: 'AZ', ARKANSAS: 'AR', CALIFORNIA: 'CA',
  COLORADO: 'CO', CONNECTICUT: 'CT', DELAWARE: 'DE', FLORIDA: 'FL', GEORGIA: 'GA',
  HAWAII: 'HI', IDAHO: 'ID', ILLINOIS: 'IL', INDIANA: 'IN', IOWA: 'IA',
  KANSAS: 'KS', KENTUCKY: 'KY', LOUISIANA: 'LA', MAINE: 'ME', MARYLAND: 'MD',
  MASSACHUSETTS: 'MA', MICHIGAN: 'MI', MINNESOTA: 'MN', MISSISSIPPI: 'MS',
  MISSOURI: 'MO', MONTANA: 'MT', NEBRASKA: 'NE', NEVADA: 'NV', 'NEW HAMPSHIRE': 'NH',
  'NEW JERSEY': 'NJ', 'NEW MEXICO': 'NM', 'NEW YORK': 'NY', 'NORTH CAROLINA': 'NC',
  'NORTH DAKOTA': 'ND', OHIO: 'OH', OKLAHOMA: 'OK', OREGON: 'OR', PENNSYLVANIA: 'PA',
  'RHODE ISLAND': 'RI', 'SOUTH CAROLINA': 'SC', 'SOUTH DAKOTA': 'SD', TENNESSEE: 'TN',
  TEXAS: 'TX', UTAH: 'UT', VERMONT: 'VT', VIRGINIA: 'VA', WASHINGTON: 'WA',
  'WEST VIRGINIA': 'WV', WISCONSIN: 'WI', WYOMING: 'WY', 'DISTRICT OF COLUMBIA': 'DC'
};

function normalizeState(rawState) {
  if (!rawState) return '';
  const cleaned = String(rawState).trim().toUpperCase();
  return STATE_MAP[cleaned] || cleaned;
}

function normalizeCountry(rawCountry) {
  if (!rawCountry) return 'US';
  const cleaned = String(rawCountry).trim().toUpperCase();
  if (cleaned === 'UNITED STATES' || cleaned === 'USA' || cleaned === 'US') return 'US';
  if (cleaned === 'CANADA' || cleaned === 'CA') return 'CA';
  return cleaned.slice(0, 2);
}

function toIsoDate(rawDate) {
  if (!rawDate) return new Date().toISOString();

  // Handle Excel numeric date serials (e.g., 42695.815613425926)
  if (typeof rawDate === 'number') {
    const parsedExcel = xlsx.SSF.parse_date_code(rawDate);
    if (parsedExcel) {
      const dt = new Date(
        Date.UTC(
          parsedExcel.y,
          parsedExcel.m - 1,
          parsedExcel.d,
          parsedExcel.H || 0,
          parsedExcel.M || 0,
          Math.floor(parsedExcel.S || 0)
        )
      );
      if (!Number.isNaN(dt.getTime())) return dt.toISOString();
    }
  }

  // Fallback for string dates ("YYYY-MM-DD HH:mm:ss")
  const str = String(rawDate).trim();
  const formatted = str.includes('T') ? str : str.replace(' ', 'T') + 'Z';
  const parsed = new Date(formatted);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}


function toMoney(val) {
  const num = parseFloat(String(val ?? '0').trim());
  return Number.isFinite(num) ? Number(num.toFixed(2)) : 0;
}

function cleanString(val) {
  return val == null ? '' : String(val).trim();
}

export function parseOrdersFromExcel(filePath) {
  const workbook = xlsx.readFile(filePath);
  const firstSheetName = workbook.SheetNames[0];
  const rows = xlsx.utils.sheet_to_json(workbook.Sheets[firstSheetName], { defval: '' });

  const ordersMap = new Map();

  for (const row of rows) {
    const legacyOrderId = cleanString(row.order_id);
    if (!legacyOrderId) continue;

    if (!ordersMap.has(legacyOrderId)) {
      const shippingAddress = {
        firstName: cleanString(row.ship_to_first_name) || cleanString(row.customer_first_name),
        lastName: cleanString(row.ship_to_last_name) || cleanString(row.customer_last_name),
        address1: cleanString(row.ship_to_address1),
        address2: cleanString(row.ship_to_address2),
        city: cleanString(row.ship_to_city),
        provinceCode: normalizeState(row.ship_to_state_name),
        zip: cleanString(row.ship_to_zip),
        countryCode: normalizeCountry(row.ship_to_country),
        phone: cleanString(row.ship_to_phone)
      };

      const hasBilling = cleanString(row.cardholder_address1).length > 0;
      const billingAddress = hasBilling
        ? {
            firstName: cleanString(row.cardholder_first_name) || cleanString(row.customer_first_name),
            lastName: cleanString(row.cardholder_last_name) || cleanString(row.customer_last_name),
            address1: cleanString(row.cardholder_address1),
            address2: cleanString(row.cardholder_address2),
            city: cleanString(row.cardholder_city),
            provinceCode: normalizeState(row.cardholder_state),
            zip: cleanString(row.cardholder_zip),
            countryCode: normalizeCountry(row.ship_to_country),
            phone: cleanString(row.cardholder_phone)
          }
        : { ...shippingAddress };

      ordersMap.set(legacyOrderId, {
        legacyOrderId,
        email: cleanString(row.email).toLowerCase(),
        processedAt: toIsoDate(row.created),
        currency: cleanString(row.currency) || 'USD',
        taxTotal: toMoney(row.tax),
        shippingPrice: toMoney(row.shipping_price),
        shippingTitle: cleanString(row.ship_to_shipping_title) || 'Standard Shipping',
        trackingNumber: cleanString(row.tracking_number),
        shippingCarrier: cleanString(row.shipping_metho),
        shippingAddress,
        billingAddress,
        lineItems: []
      });
    }

    const order = ordersMap.get(legacyOrderId);
    const sku = cleanString(row.sku);

    // Skip virtual gift message rows
    if (!sku || sku === 'GIFT_MESSAGE-999-NS' || cleanString(row.item_class) === 'gift') {
      continue;
    }

    const quantity = Math.max(1, parseInt(row.Sum_quantity, 10) || 1);
    const lineSubtotal = toMoney(row.Sum_total);
    const rawDiscount = toMoney(row.Sum_coupon_total_discount);
    const lineDiscount = Math.min(lineSubtotal, rawDiscount);
    const unitPrice = Number((lineSubtotal / quantity).toFixed(2));


    order.lineItems.push({
      sku,
      title: `Legacy Item (${sku})`,
      quantity,
      unitPrice,
      lineDiscount
    });
  }

  // Filter out any edge-case orders that only had skipped gift rows
  return Array.from(ordersMap.values()).filter((o) => o.lineItems.length > 0);
}
