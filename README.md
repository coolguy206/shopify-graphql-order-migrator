# Shopify GraphQL Order Migrator

A zero-framework Node.js ETL and GraphQL ingestion pipeline that parses legacy non-Shopify Excel (.xlsx) order exports, resolves catalog SKUs, backfills historical orders with original order IDs and timestamps, and archives them in Shopify via the Admin GraphQL API.
Built for cross-platform e-commerce re-platforming workflows where historical customer order records must be preserved cleanly without triggering customer notifications or duplicate entries.

## Key Features

- Legacy .xlsx Normalization (src/parser.js):
  - Groups flat, multi-row database exports by order_id into structured order payloads.
  - Converts Excel numeric date serials (SSF.parse_date_code) and string timestamps into UTC ISO-8601 processedAt dates.
  - Normalizes full U.S. state names (e.g., CALIFORNIA → CA), country codes, currency amounts, and missing billing addresses.
  - Filters out non-merchandise virtual rows (such as GIFT_MESSAGE-999-NS).
- OAuth Client Credentials Token Exchange (src/shopifyClient.js):
  - Automatically exchanges **SHOPIFY_CLIENT_ID** and **SHOPIFY_CLIENT_SECRET** via /admin/oauth/access_token for 24-hour expiring offline Admin API tokens (with optional direct **SHOPIFY_ADMIN_ACCESS_TOKEN** support).
- Hybrid Catalog Resolution & Fulfillment Fallbacks:
  - Queries productVariants by sku (with in-memory caching) to attach existing Shopify variantIds, falling back to custom line items for discontinued legacy SKUs.
  - Preserves original legacy order prefixes (e.g., M..., WS...) in Shopify's name field to prevent collisions with native Shopify order numbers.
  - Automatically resolves the store's primary locationId for fulfillment tracking and gracefully retries without a fulfillment block (preserving tracking numbers in order notes) if a legacy catalog variant is unstocked at that location.
- Two-Layer Idempotency & Fault Tolerance (src/index.js):
  - Layer 1 (Local State Ledger): Checks logs/imported-ids.json before making API calls so interrupted runs resume immediately without consuming rate-limit quota.
  - Layer 2 (Remote Tag Verification): Queries Shopify for tag:"legacy-order:`<id>`" for cross-machine duplicate protection.
  - Structured Error Reporting: Captures failed mutations and full payloads into timestamped logs/failed-orders-`<timestamp>`.json reports.
  - Sandbox Throttle Pacing: Enforces pacing delays to respect Shopify development/trial store limits (5 orderCreate mutations/minute).

## Project Structure

```text...
shopify-graphql-order-migrator/
├── data/
│   └── sample-orders.xlsx      # Anonymized sample spreadsheet for dry-run testing
├── logs/                       # Git-ignored runtime state (imported-ids.json & error reports)
├── src/
│   ├── index.js                # CLI entry point, idempotency orchestration & rate-limit pacing
│   ├── parser.js               # Excel parsing, multi-row order grouping & field normalization
│   └── shopifyClient.js        # Native fetch GraphQL client, OAuth exchange, orderCreate & orderClose
├── .env.example                # Environment variable template
├── .gitignore
├── package.json
└── README.md
```

## Prerequisites & Shopify App Setup

1. Node.js 18+ (uses built-in native fetch).
2. Create a custom app in your Shopify Dev Dashboard and enable the following Admin API scopes:
   - write_orders (includes read_orders)
   - read_products
   - read_locations
3. Under Protected customer data, enable Level 1 access and select Name, Email, Phone, and Address so orderCreate can write historical customer details.
4. Install the app on your Shopify store and copy your Client ID and Client Secret.

## Installation & Configuration

1. ### Clone the repository and install dependencies

```bash
   git clone https://github.com/coolguy206/shopify-graphql-order-migrator.git
   cd shopify-graphql-order-migrator
   npm install
```

2. ### Configure environment variables

   ```bash
   cp .env.example .env
   ```

   Update `.env` with your store credentials:

   ```env
   SHOPIFY_STORE_DOMAIN="your_store_domain.myshopify.com"
   SHOPIFY_CLIENT_ID="your_app_client_id"
   SHOPIFY_CLIENT_SECRET="your_app_client_secret"
   SHOPIFY_API_VERSION="2026-10"
   EXCEL_FILE_PATH="./data/sample-orders.xlsx"
   DRY_RUN=true
   ```

## Usage

1. ### Dry Run (Parse & Preview Only)

   Parses the Excel file, groups line items, and prints a formatted sample payload to the console without executing any Shopify mutations:

   ```bash
   npm run dry-run
   ```

2. ### Live Migration & Archiving

   Creates each order via `orderCreate` (`sendReceipt: false`, `inventoryBehaviour: BYPASS`) and immediately closes it via `orderClose` so it appears as **Archived** in Shopify Admin:

   ```bash
   npm run import
   ```

   > **Note:** In Shopify Admin, go to **Orders** and select the **Closed** (or **All**) filter tab to view archived orders.
