import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { parseOrdersFromExcel } from './parser.js';
import { ShopifyClient } from './shopifyClient.js';

const SANDBOX_DELAY_MS = 13000; // Shopify dev/trial stores allow 5 orderCreate calls per minute
const LOGS_DIR = path.resolve('./logs');
const IMPORTED_CACHE_PATH = path.join(LOGS_DIR, 'imported-ids.json');

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureLogsDir() {
    if (!fs.existsSync(LOGS_DIR)) {
        fs.mkdirSync(LOGS_DIR, { recursive: true });
    }
}

function loadImportedCache() {
    try {
        if (!fs.existsSync(IMPORTED_CACHE_PATH)) return {};
        const raw = fs.readFileSync(IMPORTED_CACHE_PATH, 'utf-8');
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

function saveImportedCache(cache) {
    ensureLogsDir();
    fs.writeFileSync(IMPORTED_CACHE_PATH, JSON.stringify(cache, null, 2), 'utf-8');
}

function writeErrorReport(failedRecords) {
    if (failedRecords.length === 0) return null;

    ensureLogsDir();
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const reportPath = path.join(LOGS_DIR, `failed-orders-${timestamp}.json`);
    fs.writeFileSync(reportPath, JSON.stringify(failedRecords, null, 2), 'utf-8');
    return reportPath;
}

async function run() {
    const args = process.argv.slice(2);
    const isDryRun = args.includes('--import')
        ? false
        : args.includes('--dry-run') || process.env.DRY_RUN !== 'false';

    const filePath = path.resolve(process.env.EXCEL_FILE_PATH || './data/sample-orders.xlsx');

    console.log(`\n📂 Reading Excel file: ${filePath}`);
    const orders = parseOrdersFromExcel(filePath);
    console.log(`✅ Parsed ${orders.length} unique orders.\n`);

    if (isDryRun) {
        console.log('🧪 DRY RUN MODE ENABLED (No Shopify mutations will be executed)\n');
        console.dir(orders[0], { depth: null });
        console.log(`\nℹ️  Run "npm run import" to execute live migration.`);
        return;
    }

    const client = new ShopifyClient({
        domain: process.env.SHOPIFY_STORE_DOMAIN,
        accessToken: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN,
        clientId: process.env.SHOPIFY_CLIENT_ID,
        clientSecret: process.env.SHOPIFY_CLIENT_SECRET,
        apiVersion: process.env.SHOPIFY_API_VERSION || '2026-10'
    });

    const importedCache = loadImportedCache();
    let createdCount = 0;
    let skippedCount = 0;
    const failedRecords = [];

    for (let i = 0; i < orders.length; i++) {
        const order = orders[i];
        const prefix = `[${i + 1}/${orders.length}] Legacy ${order.legacyOrderId}`;

        try {
            // Layer 1: Local cache check (zero API calls)
            if (importedCache[order.legacyOrderId]) {
                const cached = importedCache[order.legacyOrderId];
                console.log(`${prefix} -> ⏭️  Skipped via local cache (${cached.shopifyOrderName})`);
                skippedCount++;
                continue;
            }

            // Layer 2: Remote Shopify tag check (cross-machine safety)
            const existing = await client.findOrderByLegacyTag(order.legacyOrderId);
            if (existing) {
                console.log(`${prefix} -> ⏭️  Skipped via Shopify tag (${existing.name})`);
                importedCache[order.legacyOrderId] = {
                    shopifyOrderId: existing.id,
                    shopifyOrderName: existing.name,
                    archivedAt: existing.closedAt || new Date().toISOString()
                };
                saveImportedCache(importedCache);
                skippedCount++;
                continue;
            }

            // Step 1: Create historical order
            const created = await client.createOrder(order);
            console.log(`${prefix} -> ✨ Created ${created.name} (${created.id})`);

            // Step 2: Archive (close) order
            const archived = await client.archiveOrder(created.id);
            console.log(`${prefix} -> 📦 Archived at ${archived.closedAt}`);

            // Record in local state ledger immediately so partial runs are resumable
            importedCache[order.legacyOrderId] = {
                shopifyOrderId: created.id,
                shopifyOrderName: created.name,
                archivedAt: archived.closedAt
            };
            saveImportedCache(importedCache);
            createdCount++;

            // Respect Shopify sandbox throttle limit (5 orders/min)
            if (i < orders.length - 1) {
                console.log(`   ⏳ Waiting ${SANDBOX_DELAY_MS / 1000}s for sandbox rate limit...`);
                await sleep(SANDBOX_DELAY_MS);
            }
        } catch (err) {
            console.error(`${prefix} -> ❌ Error: ${err.message}`);
            failedRecords.push({
                legacyOrderId: order.legacyOrderId,
                email: order.email,
                error: err.message,
                timestamp: new Date().toISOString(),
                payload: order
            });

            if (i < orders.length - 1) {
                console.log(`   ⏳ Waiting ${SANDBOX_DELAY_MS / 1000}s before next attempt...`);
                await sleep(SANDBOX_DELAY_MS);
            }
        }

    }

    const errorReportPath = writeErrorReport(failedRecords);

    console.log('\n==============================');
    console.log('🏁 Migration Summary');
    console.log(`   Created & Archived: ${createdCount}`);
    console.log(`   Skipped (Existing): ${skippedCount}`);
    console.log(`   Failed:             ${failedRecords.length}`);
    if (errorReportPath) {
        console.log(`   Error Report:       ${errorReportPath}`);
    }
    console.log('==============================\n');
}

run().catch((err) => {
    console.error('Fatal error:', err);
    process.exit(1);
});
