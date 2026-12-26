# New features

- **Item notes**: Oat milk, No sugar, Takeaway or free text, on screen and on the printed order. A noted item stays
  on its own line.
- **Discounts** per order (5-100%) with a reason and who gave it. Owner sets the staff limit (default: admins
  only). Shown on receipts, in Reports and in the CSV export (two new columns at the end). Split bills keep it;
  merged tables keep the target's discount, or take the moved one's.
- **Cash drawer** (new Cash tab): starting cash, cash in/out with reasons, cash counts with expected and difference
  for admins and blind counts for staff.
- **End of day** summary for admins, on screen and printed on the receipt printer.
- **Low stock warnings** on the till and when an admin logs in (level in Settings -> General, 0 = off).
- **Business day start hour** for cafés open past midnight (staff "today", reports, drawer, summary).
- **Sales by hour** chart and a discount line in Reports.
- Database version 7 (adds the new columns and the cash tables; existing data is kept, migration runs once).
- 30 new scenario tests (10 guests, 10 owners, 10 employees); 68 tests in total.

# Install fix

- `.npmrc` with `ignore-scripts=true`: `npm install` no longer tries to compile better-sqlite3 (npm 11 does that
  whenever a lockfile exists, which needs Visual Studio). No third-party install scripts run at all.
- `npm run dev` first makes sure the Electron binary is downloaded (`scripts/ensure-electron.cjs`); also available
  as `npm run electron:install`.

# UI refresh

- **Responsive**: the top bar never wraps (labels give way on small screens); Settings → Menu product rows use a fixed
  grid and never get cut off (categories stack above products on small screens); order lines keep the remove button
  visible; on short screens the payment dialog shows bill and payment side by side.
- **Big screens**: automatic scaling (1920×1080 looks like a larger 1440 layout instead of tiny tiles), with a
  "Screen size" setting (Automatic, 100%, 115%, 130%, 150%).
- **Look**: new palette (stone background, bottle-green actions, brass for occupied tables, red only for errors and
  delete), bundled Onest font with aligned figures, theme toggle as an icon, tables open over an hour flagged.
- Dark mode reworked on the same palette.

# Audit fixes (round 2)

Schema version 5 -> 6, applied automatically on first start (about 0.3 s on two years of data).

## Security
- **PIN lockout race fixed.** Every PIN attempt is counted before the (async) check; 200 parallel guesses now stop
  after 5. Same for the new PIN re-entry prompt. Covered by a test.
- **PINs are useless without this PC.** PIN hashes are mixed with a key kept by Windows (DPAPI via `safeStorage`,
  `pin.key`, not in backups). Old hashes upgrade at the next login. On another PC (restored backup), employees choose
  new PINs at their next login; recorded in the audit log.
- **Admin PINs are 6-8 digits** (staff 4-8). Admins with a shorter PIN choose a new one at their next login.
- **PIN re-entry for dangerous actions**: restore, full backup, delete business data, delete a paid order, changing
  admins or PINs (valid 2 minutes). Changing your own PIN needs the current one. One prompt with a keypad for the app.
- **Settings are validated on read and before printing**, not only when saved (old values, restored backups).
- `trusted_schema = OFF` on all connections and when checking a backup file.
- Deleted rows are overwritten (`secure_delete = FAST`); "Delete business data" also rebuilds the file (`VACUUM`).
- Preload and core only accept a fixed list of function names (test keeps it in sync).
- CSP adds `object-src 'none'; base-uri 'none'; form-action 'none'`.
- Fuse `enableEmbeddedAsarIntegrityValidation`: a modified `app.asar` does not start.

## Performance
- "Most used" is rebuilt at most every 10 minutes after payments, after the reply (was: after every payment).
- Covering index `order_items(order_id, product_id, qty)` replaces `idx_items_order`; new index `voids(order_id)`.

## Reliability
- Backups are written as `*.partial` and renamed when complete.

## Dependencies
- better-sqlite3 13.0.3 -> 13.2.0 (SQLite 3.54.1).

# Review fixes

Everything from the code review, grouped like the review. Database schema goes from version 4 to 5; the upgrade runs
automatically on first start, in one transaction, and never removes data.

## Critical

- **Deleting an open order can no longer erase the record.** Served items are logged as voids under the employee who
  deletes the order; existing voids are kept; the order stays as CANCELLED. Only an order with nothing served
  disappears. Deleting a paid order is admin-only, keeps its voids and is written to a new `audit_log` table (shown in
  Reports as "Paid orders deleted by an admin").
- **Stock no longer blocks sales by surprise.** New per-product "Track stock" switch, off by default (also for existing
  products after the upgrade). Only tracked products stop at 0. The + button on an order line now checks stock too.
  The quantity left is shown on the product buttons ("3 left" / "Sold out").
- **Admins must have a PIN.** Saving an admin without a PIN is refused. An admin without a PIN (e.g. the demo
  employee) must choose one right after logging in; the core blocks everything else until then.
- **Idle admin sessions end** after 5 minutes (setting, 0 = off), enforced in the core and on screen.
- **"Delete business data" saves a full backup first** (`backups/before-reset-*.db`) and is audit-logged.
- **Electron updated to 44.13.3** (GHSA-jr5w-w6x2-84p9); `npm audit fix` applied (cross-spawn, fast-uri).

## Bugs

- Database upgrade is one transaction and every step checks whether it already happened, so a crash half-way can no
  longer leave the app unable to start.
- Restore: if copying the backup fails, the current database is reopened and the app keeps working.
- CSV export: numbers are written as numbers (negative profit no longer becomes text), with a decimal comma.
- Voids: the 2-minute grace now counts per unit. Units just added to an old line can be taken back without a void;
  units served earlier are still voided.
- Orders and Reports ignore a slower answer for a period you already left, and show errors instead of failing silently.
- Editing your own employee record updates the session at once (demoted -> loses admin; deactivated -> logged out).
- All error messages from the core are translated (Albanian, Macedonian).
- Safety copies made before restore/reset are pruned (newest 10 of each kept).

## Security

- Printer shares must be on this PC (`\\localhost`, `127.0.0.1` or the PC name).
- Control characters are stripped from names and settings, and never reach the ESC/POS printer.
- PIN lockout is stored in the database (survives a restart).
- PIN hashing is async (scrypt), so a login never freezes the app; legacy hash compare is constant-time.
- Only the app's exact page may call the core (exact file path / dev server origin), permission checks denied,
  webviews blocked.

## Performance

- Reports and CSV export run in a worker thread with a read-only connection.
- One reusable hidden print window with a queue, instead of a new window per receipt.
- Index on `voids(at)`; deleting an order no longer forces the menu to be re-sent.

## UI/UX

- Payment: cash "received -> change" calculator with quick amounts; split bill (pay chosen items, rest stays open).
- Delete order moved into a "More" menu.
- Payment, move, confirmation and delete dialogs don't close on a stray tap outside; focus moves into dialogs and
  stays there; only the top dialog reacts to Escape; the pay dialog does not pop up the on-screen keyboard.
- Orders list rows and menu categories work with the keyboard; PIN pad labels translated.

## Project

- Vitest tests for the core (`npm test`), GitHub Actions CI on Windows, `.idea/` removed from git.
