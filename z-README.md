# PUPSync

PUPSync is a website for **PUP Biñan Campus** where faculty borrow equipment and reserve rooms, students do the same with a code from their faculty, and admins keep track of everything in one place.

This guide has two parts: **[Set it up](#set-it-up-on-a-computer)** (no coding needed) and **[Notes for developers](#notes-for-developers)** at the bottom.

---

## Who uses it

| Who | How they get in | What they do |
|---|---|---|
| **Student** | No account. They enter a code from their faculty on the Student Portal. | Borrow equipment or reserve a facility |
| **Faculty** | Account created by a Super Admin, with a generated password they must replace on first sign-in | Borrow equipment, reserve rooms, track everything in My Activity, give codes to students |
| **Admin** | Account created by a Super Admin | Review requests, scan QR codes, manage equipment and facilities |
| **Super Admin** | Seed account or created by another Super Admin | Everything an Admin does, plus faculty and admin accounts, imports and rules |

Everyone signs in on the same page (`landing-page.php`). The system works out whether you are faculty or admin from your email. Students use the **Continue as Student** option instead.

## What it does

**Equipment**
- Faculty pick items, a room (or "Outside") and a time: today or a later date up to 14 days ahead, for 1, 2, 3 or 6 hours (hourly start times, Monday to Saturday, 7:00 AM to 8:00 PM). Faculty can also borrow for 1 to 3 whole days (the *Longest loan* setting, default 3). A Super Admin can change these limits in Settings.
- A **same-day** request goes through a **10-minute approval buffer**. It is checked right away: if it simply cannot be done (out right now, not enough free units, a borrowing limit such as *Items per borrower*) the faculty member is told why at once and nothing is saved. Otherwise it is saved as *Pending*. During the 10 minutes an admin can **approve or decline** it at any time. If nobody does, the system decides when the 10 minutes are up: it is **approved automatically** when every requested item is in stock and has **no overlapping booking** for that time, otherwise it is **declined automatically** with the reason (the declined request stays in My Activity). A cart of several items is decided as a whole: all approved (one shared Claim QR) or all declined. This is the same for faculty and students. Approving never needs a typed reason (a default one is logged); every decline needs a reason of at least 5 characters. Before an admin approves a same-day or later-date request (a single one, a whole cart, or an override), the system checks that the item is still free for that exact time, so an approval can no longer overbook an item. A **later-date** request is never approved automatically: it waits for an admin, can carry a request letter (recommended, never required), and is **declined automatically at 12:01 AM on the borrow date** if nobody decides, so the faculty knows with the whole day left.
- Once approved, the faculty gets a **Claim QR** in *My Activity*. The admin scans it at the Admin Office and the item becomes *On Loan*.
- On return, the faculty shows a **Return QR** and the admin scans it. The stock goes back automatically. Admins can also record a manual return without a QR.
- A collected item that is not back by its return time becomes *Overdue* (only items that are actually out can be overdue). Optionally, the *overdue block* rule (Super Admin > rules, off by default) stops that faculty from borrowing more until it is returned. They can *Extend* an item that is due soon or overdue **once** per loan (by 1, 2, 3 or 5 hours, or by 1 day for a day loan) if nobody else needs it.
- An approved booking that is never collected (still *Ready for Pick Up*) ends as *Cancelled* (a no-show) once its end date and time have passed, and its units go back on the shelf.
- Students with a faculty code follow the **same booking rules as faculty** (by the hour only, no day-long loans), including the 10-minute approval buffer for same-day requests (or are told right away why not if it cannot be done). A later-date request waits for an admin and is declined automatically at 12:01 AM on that date if nobody decides. A student's name is limited to 50 characters (the same limit applies to the student name a faculty member types when a student will collect).

**Rooms (Facilities)**
- Rooms are organised by campus, building and floor. Booking hours are 7:00 AM to 8:00 PM, Monday to Saturday.
- A **same-day** faculty booking is checked right away (hours, open days, length, how far ahead, the active limit, assigned classes and any overlap; if it fails the faculty member is told why and nothing is saved) and then waits in a **10-minute review window** with a live countdown. An admin can approve or decline it during that time; if nobody does, the system approves it when the room is still free (no class, no overlap) or declines it with the reason. The first request keeps the slot, there is no priority bumping. A **later-date** booking waits for an admin and is declined automatically at 12:01 AM on that date if nobody decides. A request letter can be attached to a later-date booking (recommended, never required).
- **Student** room requests (made with a faculty code) are never approved automatically. They wait for an admin and are declined automatically only after the reservation's **end time** has passed. Overdue equipment blocks a student from using that faculty member's code.
- Each faculty can hold up to 2 active reservations.
- Faculty can report room problems, join a waitlist for taken slots, and ask the built-in **room assistant** (an AI chat limited to 20 messages per day for each faculty member, and 60 per day shared by everyone).

**For admins**
- A **Dashboard** with what needs attention, an **Activity** timeline of every decision, notifications, and exports.
- **Equipment** (catalog and loans) and **Facilities** (rooms, reservations, issues, archive).
- Super Admin only: **Faculty** accounts (the password is generated automatically, with a copy button), **Admins** (up to 5), and **Imports** (sidebar, under Data) for the faculty registry and the **Rooms Assigned** class schedule (an XLSX with each class's faculty, room and meeting times; it is separate from the registry and blocks those rooms for reservations). The **Equipment Inventory** import card is there too, but it is not built yet.
- Both portals have a built-in **Help & Support** page inside Settings.

---

## Set it up on a computer

These steps use **XAMPP on Windows**. Mac and Linux work the same way (use XAMPP, MAMP or any Apache + PHP + MySQL/MariaDB setup).

### What you need
- **XAMPP** with PHP 8.0 or newer (download it from apachefriends.org). It includes Apache, MySQL and phpMyAdmin.
- An internet connection when using the site (fonts, icons and the QR scripts load from the internet).

### Steps

1. **Start the servers.** Open the XAMPP Control Panel and click **Start** next to **Apache** and **MySQL**.

2. **Put the project in `htdocs`.** Copy the whole `Equipment-Lending-Website` folder into `C:\xampp\htdocs\`.

3. **Load the database.**
   - Open `http://localhost/phpmyadmin` in your browser.
   - Click the **Import** tab, choose `database/lending_db.sql` from the project, and click **Import** at the bottom.
   - You do not need to create the database first. The file creates one called `lending_db`. If one already exists, it is replaced.

4. **Create your two settings files.** In the project folder, make a copy of each file and rename the copy:

   | Copy this | To this |
   |---|---|
   | `.env.example` | `.env` |
   | `config/db.example.php` | `config/db.php` |

   Tip for Windows: turn on **View → File name extensions** in File Explorer so the copy is not accidentally named `.env.txt`.

5. **Check the database settings in `.env`.** For a normal XAMPP install you can leave them as they are:

   ```
   DB_HOST=localhost
   DB_USER=root
   DB_PASS=
   DB_NAME=lending_db
   ```

6. **Open the site.** Go to `http://localhost/Equipment-Lending-Website/` and sign in.

### Signing in the first time

The database comes with two admin accounts: **`main@admin.edu`** (Super Admin) and **`chico@admin.edu`** (Admin). The passwords are not written anywhere in the project, so set a new one for the account you want to use:

1. Open the XAMPP **Shell** and run (change the password text first):
   ```
   php -r "echo password_hash('MyNewPassword1!', PASSWORD_DEFAULT);"
   ```
2. Copy the long text it prints.
3. In phpMyAdmin, open `lending_db` → `tbl_accounts`, click **Edit** on the account, paste the text into the `password` box, and click **Go**.
4. Sign in with that email and your new password.

### Things to set up after signing in
As a Super Admin, go to **Imports** (sidebar, under Data) and import the official **Faculty Registry**. Then use the **Faculty** tab to create faculty accounts (it looks up each person in the registry). Add your equipment under **Equipment → Catalog** and your rooms under **Facilities**.

---

## Using it from other devices

To let other computers or phones on the **same Wi-Fi** open the site:

1. Find the host computer's IP address (in Windows, run `ipconfig` and look for *IPv4 Address*, for example `192.168.1.20`).
2. On the other device, open `http://192.168.1.20/Equipment-Lending-Website/`.
3. If it will not load, allow **Apache** through the Windows Firewall when Windows asks.

The QR codes the system creates already use the host computer's network address, so they work from other devices. Note that most browsers only allow camera access (used by **Scan return** on the admin Dashboard) on the host computer itself (`localhost`) or on an `https://` site, so scan on the host computer or use a secure address.

## Optional settings

Open `.env` to turn these on. The system still works without them.

**Email notices** (for example, cancellation notices and waitlist alerts) use a Gmail account:
```
MAIL_USERNAME=your.address@gmail.com
MAIL_PASSWORD=your-16-letter-app-password
MAIL_FROM_NAME=PUPSync Notifications
```
`MAIL_PASSWORD` must be a Google **App Password** (Google Account → Security → 2-Step Verification → App passwords), not your normal Gmail password.

**Room assistant (AI chat).** Add one or more Google Gemini keys, with an optional Groq key as a backup:
```
AI_API_KEY=
AI_API_KEY2=
AI_API_KEY3=
GROQ_API_KEY=
```
Without a key, the room assistant will not answer.

## If something goes wrong

| What you see | What to try |
|---|---|
| "Service temporarily unavailable" | The database is not reachable. Check that MySQL is started and that `.env` and `config/db.php` both exist with the right `DB_` values. |
| Blank page or a missing-file error | `config/db.php` or `.env` is missing. Redo step 4. |
| Page looks plain (no fonts or icons) | The computer is offline. Fonts, icons and the QR scripts come from the internet. |
| `404` or `403` error | Open the exact address `http://localhost/Equipment-Lending-Website/` and check the folder name matches. |
| Error 500 right after setup | The first lines of `.htaccess` block `.env`. If your server does not support them, delete that `<Files ".env">` block. |
| Photos or letters will not upload | The `uploads` folder must be writable. On Mac/Linux run `chmod -R 775 uploads`. |
| Emails are not arriving | Check the Gmail App Password in `.env`. The system keeps working if email fails. |
| Locked out after wrong passwords | Repeated wrong passwords lock sign-in for a few minutes. Wait and try again. |

---

## Notes for developers

### Tech stack
- **PHP 8+** (needs `mysqli`, `mbstring`, `fileinfo` and `zip`), MySQL/MariaDB through **MySQLi** with prepared statements.
- Server-rendered PHP with plain JavaScript and CSS. There is **no build step and no Composer/npm**. New PHP libraries are vendored under `vendor/` (PHPMailer is already there).
- QR codes: `qrcode.js` (create) and `jsQR` (scan) from a CDN.
- Sign-in uses native PHP sessions with hardened cookies, an optional 30-day "remember me", and escalating lockouts for repeated failures.

### Folder layout

```
├── landing-page.php          # Sign-in page
├── student-dashboard.php     # Student Portal (code-based, no account)
├── faculty-dashboard.php     # Faculty portal entry
├── admin-dashboard.php       # Admin / Super Admin entry
│
├── auth/                     # Login, logout, rate limiter, remember-me, role splash
├── dashboard/                # Dashboard data and screens, plus the portal CSS/JS
├── equipment-booking/        # Borrowing, loans, QR claim/return, extensions, cancellations
├── room-reservation/         # Rooms, reservations, waitlist, issues, room assistant
├── account-management/       # Faculty and admin accounts, registry uploads
├── notifications/            # Notification feeds
├── activity/                 # Activity feeds and My Activity
├── settings/                 # Profile, preferences, imports, Help & Support
├── shared/                   # Shared helpers, page shells, logout dialog
│
├── config/                   # db, env, session, csrf, security headers
├── database/lending_db.sql   # Full schema and starting data (never deploy this folder)
├── vendor/PHPMailer/         # Vendored library
├── uploads/                  # User-uploaded files
└── .github/workflows/deploy.yml
```

Each feature folder follows the same shape: `api/` (small endpoints that return JSON), `core/` (logic, include-only), `views/` (page pieces, include-only) and `assets/` (that module's CSS/JS). `core/` and `views/` are blocked from direct web access by a `.htaccess`.

### How decisions are made
- **Equipment requests**: a same-day request first passes the blockers in `ArbitrationEngine::preflight()` and the "impossible right now" check (refused on the spot, not saved), then waits in a **10-minute buffer** (`equipment-booking/core/request-buffer.php`, column `tbl_requests.buffer_until`, rule `rule_eq_buffer_hold`). An admin may decide it meanwhile; if not, `eq_buffer_settle()` (run lazily through `shared/core/pseudo-cron.php`, see "Scheduled work" below; there is no cron) approves it through `ArbitrationEngine::process()` when every item has stock and no overlapping Approved / On Loan / Overdue booking, otherwise declines it and keeps the row. A cart is decided as a whole. A later-date request is stored as *Waiting* and decided by an admin (`admin-override.php`, `approve-borrow-bundle.php`); both call `equipment_approval_blocker()` (`equipment-booking/core/approval-check.php`), which checks the item's free units for that exact time before approving. Student borrows made with a code follow the same flow as faculty (same-day buffer, later dates wait for an admin). Status flow: Waiting → Approved → On Loan → Returned, with Overdue, Declined and Cancelled as side paths.
- **Room reservations** use `equipment-booking/core/arbitration-engine.php` for the checks. A same-day faculty booking is held in a **10-minute buffer** (`room-reservation/core/room-buffer.php`, column `tbl_room_reservations.buffer_until`): an admin may decide it meanwhile, otherwise `ps_room_settle_buffers()` approves it (no class, no overlap, room available) or declines it. Later dates and every student request are held as *Waiting* for an admin. `room-expiry.php` declines undecided later-date requests at 12:01 AM (setting), and student requests only after their end time has passed. A request that overlaps an approved or pending one is refused at submit (first come, first served).
- Scheduled work (there is no cron job on the current hosting): `shared/core/pseudo-cron.php` runs `ps_room_expire_unreviewed()` (room buffers, 12:01 AM declines, and declines of student requests once the reservation has ended) and `equipment_auto_approve_tick()`, throttled to once per 5 seconds across all users. It is called by every `sse/api/*` stream, by `poll-reservations.php` and `poll-requests-data.php`, so any signed-in page acts as the clock. `shared/cron-tick.php` is a token-protected URL (`CRON_TOKEN` in `.env`) for a real scheduler on a host that has one.
- Plain-language guides for each role are in `docs/` and `system-documents/` (rules and a simple guide for equipment and rooms).
- Booking limits (hours, advance days, extension counts) live in `equipment-booking/core/booking-schedule.php` and `borrow-extension.php`. Room limits live in `room-reservation/core/room-quota.php`.
- Notifications are computed from the current data on each load; only read/deleted state is saved.

### Database changes
The Organization Adviser role was removed, together with its code. A fresh import of `lending_db.sql` has no organization table or columns. A database imported before that change may still carry `tbl_organizations` and the `organization_id` and `allow_org_borrowing` columns of `tbl_users`; nothing reads them any more, so they can stay as they are or be dropped after a backup.

Several files check for missing columns/tables on first use and add them (`ensureSchema()` and similar), so an older database catches up by itself. Keep schema changes additive and guarded the same way, and don't assume the SQL file was freshly imported.

When you export a new `lending_db.sql` from phpMyAdmin, make sure these lines are at the very top so it imports cleanly on another computer:

```sql
DROP DATABASE IF EXISTS `lending_db`;
CREATE DATABASE `lending_db`
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_general_ci;
USE `lending_db`;
```

### First sign-in lock (new faculty accounts)
The Faculty tab generates a random temporary password in the browser (Web Crypto) and saves the account with `tbl_users.must_change_password = 1`. While that flag is set, `faculty_session_guard()` (`auth/core/admin-auth.php`, runs on every request) sends pages to `faculty-setup.php` and answers API calls with a 403 (`setup_required`). The setup screen has two steps (new password, then department) and saves them together through `account-management/api/first-login-setup.php`, which also clears the flag, so it is never asked again. Only `faculty-setup.php`, that endpoint and `auth/api/logout.php` stay open while locked (`FACULTY_FIRST_LOGIN_ALLOWED` in `account-management/core/faculty-first-login.php`). Accounts that existed before this feature keep the default `0` and are never locked. The generated password is shown on the "Account created" card until the Super Admin presses Done. A forgotten password is reset by a Super Admin (see `docs/Faculty-Password-Reset-Guide.md`).

### Security rules to keep
- A Content-Security-Policy is set on every page (with a nonce for inline scripts) or by `config/security-headers.php`. Avoid inline `style=""` and inline event handlers in new code.
- Every state-changing request must check the CSRF token (`csrf_verify()` or the `X-CSRF-TOKEN` header).
- Use prepared statements (`bind_param`) for anything that touches user input.
- Never commit `.env` or `config/db.php` (both are in `.gitignore`).

### Deployment
`.github/workflows/deploy.yml` uploads the project to InfinityFree over FTP on every push to `main` (it uses the `FTP_HOST`, `FTP_USER` and `FTP_PASS` repository secrets). It skips `.env`, `config/db.php` and `database/`, so after the first deploy create those on the host by hand. There is no staging site: treat `main` as live.