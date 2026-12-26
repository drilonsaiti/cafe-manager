# Café Manager

Simple offline table & order app for a café/lounge. Windows 10/11. No internet, no account, no server.
Electron + React + TypeScript + SQLite (one local file).

## Build the Windows installer (on a Windows PC)

1. Install Node.js 22 LTS (22.12 or newer) from nodejs.org. It is only needed to build, not on the café PC.
2. Open a terminal in this folder and run:

       npm install
       npm run dist

3. The installer appears in `release\CafeManager-Setup.exe`. Copy it to the café PC and run it.

To try it without building: `npm run dev`.

## Daily use

1. Pick your name (enter your PIN if you have one). An admin without a PIN (or with one shorter than 6 digits) is
   asked to choose one first.
2. Tap a table (green = free, red = occupied, with a running timer and total).
3. Tap products. Every tap adds one; tapping again increases the quantity. The order is saved on every tap.
4. SAVE goes back to the tables. SAVE & PRINT prints the order first.
5. Customer wants to pay: REQUEST PAYMENT, choose CASH or CARD, PAY (or PAY & PRINT). The table turns green.
   - **Cash**: type or tap the amount received (Exact, €5, €10, ...) and the change is shown.
   - **Split bill**: choose which items this guest pays; the rest stays open on the table.

- **Move table** (top of the order): moves the order to a free table. If you pick an occupied table, the two orders are
  merged.
- **Void**: units added in the last 2 minutes can be taken off silently (a mistaken tap). Removing anything older asks
  for confirmation and is recorded under the employee (shown in Reports).
- **Delete order** (under "More" on the order): items already served are recorded as voids under the employee who
  deletes the order, stock goes back, and the order is kept as cancelled. Only admins can delete paid orders (Orders
  screen); every such deletion is recorded and shown in Reports.
- **Stock** (optional, per product in Settings -> Menu -> "Track stock"): the quantity left is shown on the product
  button and selling stops at 0. Products without stock tracking can always be sold.
- **Most used**: the 10 best sellers of the last 30 days; filled with menu items until there is enough history.
- **Switch employee** (top right) logs out; the next person picks their name and PIN.
- **Notes on an item**: tap the item name on the order (Oat milk, No sugar, Takeaway, or your own text). Notes are
  printed under the item, and a noted item stays on its own line, so "Cappuccino" and "Cappuccino, oat milk" are
  never mixed up.
- **Discount** (under the total): 5% to 100% with a reason (Regular guest, Birthday, On the house, ...). Staff can
  give discounts only up to the limit the owner sets (Settings -> General; 0 = admins only). Every discount is
  recorded with who gave it, shown on the receipt and in Reports. A split bill keeps the same discount; when two
  tables are merged, the order you move into keeps its discount, or takes the other one's if it had none.
- **Low stock**: when a tracked product reaches the warning level (Settings -> General, default 5) the till shows a
  short message, and admins see the list of low products when they log in.

## Cash drawer (Cash tab)

- **Starting cash** at the start of the day, **Cash in** (e.g. change from the bank) and **Cash out** (e.g. milk
  bought at the shop) with a reason. Everything is listed with the time and who did it.
- **Count the cash**: count all cash in the drawer and enter the total. Admins see straight away what was expected
  (starting cash + cash sales + cash in - cash out) and the difference. Staff count "blind": they never see the
  expected amount, only the owner sees their result.
- **End of day** (admins): revenue, cash and card, discounts, removed items, deleted orders, revenue per employee and
  the drawer, with a warning if orders are still open. Print it on the receipt printer with Print summary.
- **Business day** (Settings -> General): for cafés open past midnight. With 05:00, everything sold until 04:59
  counts for the evening before: in "Today" for staff, in Reports, in the drawer and in the end-of-day summary.

Admins also see Reports and Settings. Staff see Tables and Orders only, and only today's orders. Revenue per employee
counts the person who took the payment. Reports also show discounts and sales by hour (busy and quiet times). An admin who leaves the till alone is logged out after 5 minutes (Settings ->
General; 0 turns it off).

## Printing (Settings -> Café & printing)

- **Windows printer**: any installed printer through its normal Windows driver. Pick the printer, and optionally tick
  "Print without the Windows dialog".
- **Thermal receipt printer (ESC/POS)**: sends raw commands. Printer address can be
    - a network printer's IP: `192.168.1.50` (port 9100) or `192.168.1.50:9100`
    - a USB printer shared in Windows: `\\localhost\ShareName`
    - a serial port: `COM3`
      Choose 80 mm or 58 mm paper. Characters like ë and ç and the € sign are supported; Cyrillic is not.
- Use "Save & print test page" to check it.

## Your data

- Database: `%APPDATA%\Cafe Manager\cafe.db`
- Automatic backups every ~3 hours: `%APPDATA%\Cafe Manager\backups\` (last 30 days)
- Settings -> Backup database / Restore database for manual copies (a USB stick is a good idea).
- A full safety copy is saved in the backups folder before every Restore and before "Delete business data"
  (`before-restore-*.db`, `before-reset-*.db`, newest 10 of each kept).
- Backups are written under a temporary name and renamed when complete, so a crash never leaves a broken copy.
- **Restoring on another PC** (or a new Windows user): PINs are protected with a key that only the original PC's
  Windows user can read, and that key is not part of any backup. On the new PC every employee simply chooses a new
  PIN at their next login (recorded in the audit log). All other data comes back unchanged.
- Updating the app never touches the database.

## Notes

- Prices are stored in cents; paid orders keep the product names and prices from the time of sale.
- Demo data (tables 1-10, a small menu, "Demo Employee" with admin rights) is created on first launch. On the first
  login the demo admin must choose a PIN (6-8 digits). Add your own employees, then deactivate the demo one.
- PINs tell employees apart and keep staff out of Settings; they do not protect the data file itself (see Security).

## Look and screen sizes

- Works from a 1024×640 till screen up to full HD and larger. On big screens everything is scaled up automatically so
  buttons and prices stay large; change it in Settings → General → Screen size (Automatic, 100–150%).
- Occupied tables are shown in brass with their total and time; a table open for over an hour shows its time in red.
- Font: Onest (bundled, works offline; covers Albanian and Macedonian). Light and dark mode.

## Security

- **Who is logged in is decided by the app core, not the screen.** Staff cannot reach admin functions (settings, menu,
  employees, reports, backup/restore) even if the UI is tampered with. Orders, voids and payments are always recorded
  under the logged-in employee. Reloading the window logs everyone out.
- **PINs**: admins 6-8 digits, staff 4-8. Stored salted and hashed (scrypt, computed off the main thread) and mixed
  with a secret key that Windows keeps for this user (DPAPI via Electron `safeStorage`, file `pin.key`, never in a
  backup). A copied database or backup alone therefore cannot be used to find PINs (people often reuse their bank-card
  PIN). Older PIN hashes are upgraded automatically at the next login.
- **Lockout**: after 5 wrong tries an employee is locked out for 30 seconds, doubling on repeated failures, kept in the
  database (a restart does not reset it). Every attempt is counted before the PIN is checked, so guesses sent at the
  same time cannot slip past it.
- **PIN re-entry**: restore, full backup, "Delete business data", deleting a paid order and changing admins or PINs ask
  for the admin's PIN again (valid for 2 minutes). Changing your own PIN needs the current one.
- The data file itself is not encrypted: anyone with Windows access to the PC can read sales data. Use a Windows
  account password and BitLocker if the PC is not under your control.
- **Idle admin sessions end by themselves** (enforced by the app core, default 5 minutes).
- **Nothing disappears without a trace**: deleting an open order records its served items as voids; deleting a paid
  order or clearing business data is written to an audit log (deleted paid orders appear in Reports).
- **Hardened window**: sandboxed, no Node access from the screen, no navigation, no pop-ups, no DevTools or reload menu
  in the installed app, a strict Content Security Policy. Only the app's own page can talk to the core, and only
  through a fixed list of functions.
- **Inputs are validated** in the core: ids, prices, text length, control characters, printer address (IP/host and
  port, a printer share on this PC only, or a COM port), currency, print mode. A share on another computer is refused
  because Windows would send it the user's login hash. Settings are checked again when they are read and right before
  printing, so a value from an older version or a restored backup cannot get around this.
- **SQL**: every value is passed as a parameter; no user input is ever part of an SQL statement.
- **Deleted data is really gone**: deleted rows are overwritten (`secure_delete`), and "Delete business data" rebuilds
  the file (`VACUUM`). Only the safety copy made just before (`before-reset-*.db`) still has it.
- **CSV export** neutralises names that start with `=`, `+`, `-` or `@` so Excel never runs them as formulas.
- **Restore** only accepts an intact file that has exactly this app's tables, with no triggers or views, and saves a
  safety copy first. Table definitions in a restored file may not call functions (`trusted_schema = OFF`).
- Dependencies: Electron 44.13 (includes the fix for GHSA-jr5w-w6x2-84p9), better-sqlite3 13.2 (SQLite 3.54). Electron
  only supports its newest three major versions: move to 45 before 44 stops getting security fixes. Run plain `npm audit`
  (not `--omit=dev`: Electron is a dev dependency but it is what ships). The remaining advisories are inside
  electron-builder's own build tooling (glob, minimatch, semver, tar) on the build PC, with no fixed release yet.
- Build-time hardening: Electron "fuses" disable `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` and inspector flags, only load
  code from the packaged app, and check `app.asar` against a hash embedded in the .exe at every start (a modified
  app does not run). Signing the installer with a code-signing certificate is still recommended (SmartScreen, tamper
  evidence); electron-builder signs it when `CSC_LINK`/`CSC_KEY_PASSWORD` are set.

## Performance notes

- **Database**: statements are prepared once and reused. A new index on `payments(order_id)` is added automatically on
  first start after the update (schema version 2). It only adds an index, never touches your data; on a database with
  270,000 orders it took about 85 ms. Without it, history and reports got dramatically slower as orders accumulated.
- **Durability**: the database runs with `synchronous=FULL`, so an order change that was acknowledged survives a power
  cut. If a very slow disk makes taps feel slow, `NORMAL` (in `src/main/db.ts`, function `openDb`) is faster and still
  cannot corrupt the database in WAL mode, but the last second or so of changes can be lost in a power cut.
- **Table board** does not poll. It is loaded once after login and each order change updates only its own table. Timers
  show `1h 24m` and refresh every 20 seconds.
- **Orders list** shows the newest 300 orders of the chosen period with the real total; Export CSV in Reports always
  contains everything.
- **Reports and CSV export run in a background thread** on their own read-only connection, so a year-long report never
  freezes the order screen.
- **Printing** reuses one hidden print window (queued), instead of creating a window per receipt.
- CSV amounts use a decimal comma (`2,50`), matching the `;` separator, so Excel reads them as numbers.
- The menu is cached on the screen and only re-sent when it was edited. Adding a product and "+" on an order line appear
  immediately and are confirmed by the database a moment later; paying is never optimistic and always waits for pending
  changes.

## Development

    npm install        # never runs package install scripts (see .npmrc), so no Visual Studio is needed
    npm run dev        # run the app (downloads the Electron binary the first time)
    npm test           # core tests + 30 everyday scenarios (10 guests, 10 owners, 10 employees)
    npm run typecheck
    npm run dist       # checks + Windows installer

`.npmrc` turns off package install scripts: better-sqlite3 ships ready-made binaries, but npm 11 would otherwise try
to compile it from source whenever a lockfile exists. If Electron is ever reported missing, run `npm run electron:install`.

GitHub Actions (`.github/workflows/ci.yml`) runs typecheck, tests and the build on Windows for every push and pull request.
