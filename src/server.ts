import http from 'http';
import app from './app';
import { config } from './config';
import { initializeSocketIO } from './socket';
import prisma from './lib/prisma';
import { runDataFixes } from './lib/dataFixes';
import { checkWaitingRiders } from './lib/documentCheck';
import { startWithdrawalChecks } from './lib/withdrawals';
import { startOrderPaymentChecks } from './lib/orderPayment';
import { onSchemaRepaired } from './lib/schemaGuard';
import { notifyAdmins } from './socket';
import { roadsAnswer } from './lib/roadDistance';

const server = http.createServer(app);

// Initialize Socket.IO for real-time features
initializeSocketIO(server);

// When missing parts of the database have been put back (lib/schemaGuard): the document check
// results were in the lost columns, so they are built again, and the admins are told (at most
// once every six hours).
let adminsToldAt = 0;
onSchemaRepaired(() => {
  setTimeout(checkWaitingRiders, 5_000).unref();
  if (Date.now() - adminsToldAt < 6 * 3_600_000) return;
  adminsToldAt = Date.now();
  void notifyAdmins({
    type: 'SYSTEM',
    title: 'The database was repaired automatically',
    body: 'Parts of the database had gone missing and were put back within seconds. Requests made just before that may have failed, and document check results are being rebuilt. The usual cause is the old server (tunnel-express-api.onrender.com) waking up: it is still connected to this database. Delete that service on Render to stop it.',
  }).catch((err) => console.error('[schema] could not tell the admins:', (err as Error).message));
});

// Ensure uploads directory exists
import fs from 'fs';
import path from 'path';
const uploadsDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Start server
async function main() {
  try {
    await prisma.$connect();
    console.log('✓ Database connected');
    // Live-data clean-ups (idempotent; failures are logged, never fatal).
    runDataFixes();
    // Document checks for riders still waiting, once the server has settled.
    setTimeout(checkWaitingRiders, 30_000).unref();
    // Rider withdrawals that have no final answer from Paystack yet are followed up every few minutes.
    startWithdrawalChecks();
    // Riders waiting for a customer's payment are let go after the time allowed, and unpaid orders
    // nobody took are closed.
    startOrderPaymentChecks();
    // Can prices use the distance by road? Said on the health page, and in the admin console.
    void roadsAnswer().then((ok) => { if (!ok) console.warn('[pricing] road distances are not available: the straight line times 1.4 is used'); });

    server.listen(config.port, () => {
      console.log(`✓ Server running on port ${config.port}`);
      console.log(`  Environment: ${config.env}`);
      console.log(`  API: http://localhost:${config.port}/api`);
      console.log(`  Health: http://localhost:${config.port}/api/health`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('SIGTERM received. Shutting down...');
  server.close();
  await prisma.$disconnect();
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('SIGINT received. Shutting down...');
  server.close();
  await prisma.$disconnect();
  process.exit(0);
});

main();
