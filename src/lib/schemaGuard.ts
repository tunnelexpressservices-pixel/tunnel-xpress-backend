import { execFile } from 'child_process';
import path from 'path';
import { Prisma } from '@prisma/client';

/**
 * Puts back parts of the database that go missing while the server is running.
 *
 * Why this exists: an older copy of this server (the personal Render service,
 * tunnel-express-api.onrender.com) is still connected to the same database. Each time it wakes,
 * its start-up pushes its own older schema and drops every column added since. Requests here then
 * fail with "column does not exist": sign-in codes, rider verification, earnings, payouts.
 *
 * When that error is seen, the current schema is pushed again. Only additions are made: a change
 * that would lose data is refused by Prisma and nothing happens. It takes a few seconds, and the
 * request that noticed is asked to try again.
 *
 * The values that were in the dropped columns are gone; this only brings the columns back.
 * Remove this file once the old service has been deleted.
 */

const ROOT = path.join(__dirname, '../..');
/** After a repair that worked, another is not tried for this long (requests already in flight still report the old error). */
const QUIET_AFTER_SUCCESS = 10_000;
/** After a repair that failed, wait this long: whatever is wrong is not something a push fixes. */
const QUIET_AFTER_FAILURE = 5 * 60_000;

let running: Promise<boolean> | null = null;
let quietUntil = 0;
const afterRepair: Array<() => void> = [];

/** True for the errors a missing column or table gives. */
export function isMissingSchema(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && (err.code === 'P2022' || err.code === 'P2021');
}

/** Something to do each time the database has been repaired (e.g. rebuild what was in the lost columns). */
export function onSchemaRepaired(task: () => void): void {
  afterRepair.push(task);
}

function push(): Promise<boolean> {
  return new Promise((resolve) => {
    // No --accept-data-loss: this may only add what is missing.
    execFile(
      process.execPath,
      [require.resolve('prisma/build/index.js'), 'db', 'push', '--skip-generate'],
      { cwd: ROOT, timeout: 120_000, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) console.error('[schema] repair failed:', String(stderr || stdout || error.message).trim().slice(-400));
        resolve(!error);
      },
    );
  });
}

/**
 * Pushes the current schema to the database, once at a time. Resolves true when the database
 * matches the schema again. Safe to call on every failing request: it does nothing while a repair
 * is running or has just run.
 */
export function repairSchema(): Promise<boolean> {
  if (running) return running;
  if (Date.now() < quietUntil) return Promise.resolve(false);
  console.error('[schema] part of the database is missing; pushing the current schema again');
  running = push()
    .then((ok) => {
      quietUntil = Date.now() + (ok ? QUIET_AFTER_SUCCESS : QUIET_AFTER_FAILURE);
      if (ok) {
        console.log('[schema] repaired');
        for (const task of afterRepair) {
          try {
            task();
          } catch (err) {
            console.error('[schema] follow-up failed:', (err as Error).message);
          }
        }
      }
      return ok;
    })
    .finally(() => {
      running = null;
    });
  return running;
}
