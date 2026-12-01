<?php

declare(strict_types=1);

/**
 * equipment-booking/core/borrow-extension.php
 *
 * "Extend" for a borrowed item that has reached its return time (faculty My Activity).
 *
 * WHO CAN EXTEND
 *   The faculty member who holds the loan, ONCE per loan, in either of these two situations:
 *     - NEAR DUE: the loan is On Loan (collected) and its return moment is at most
 *       EXTEND_WINDOW_SECONDS (15 minutes) away, so asking in time is never recorded as late;
 *     - OVERDUE: the loan is Overdue (or On Loan after its return moment plus the one-hour grace).
 *   An Approved booking that was never collected cannot be extended: nothing is out (it can be
 *   cancelled instead). (return moment = return_date + return_time, end of that day when no time was set.)
 *
 * HOW LONG
 *   - OVERDUE loan: one choice, until the next open day at the loan's usual return time of day
 *     (tomorrow, or Monday when tomorrow is a Sunday; the office is closed on Sundays).
 *   - NEAR-DUE hourly ("today") loan: +1 / 2 / 3 / 5 hours counted from the return moment, rounded up
 *     to the next 5 minutes, never past closing time (BookingSchedule::dayEnd()).
 *   - NEAR-DUE day loan: +1 day from the return date, keeping the return time of day (one day at most).
 *
 * AVAILABILITY (the same ledger the Borrow form and the arbitration engine use)
 *   The units already in the faculty member's hands stay theirs; what must hold is that no
 *   OTHER commitment needs them during the extra period [now, new return moment):
 *     total stock  -  units promised to other Approved bookings that overlap the period
 *                     (today's and future bookings alike) and to other people's Overdue loans
 *     must be  >=  the quantity this faculty member holds.
 *   Pending (Waiting) requests are not commitments here, exactly as in BookingSchedule::occupancy().
 *   If the loan is going to a room, another faculty's reservation of that room during the period
 *   also blocks the extension (same rule as the Borrow form: BookingSchedule::roomConflictMessage()).
 *
 * LIMIT
 *   ONE extension per loan, always (MAX_EXTENSIONS). The admin setting "Extensions per loan" can only
 *   turn extensions off (0); it can never allow more than one. After that the item has to be returned.
 *
 * WHEN IT IS ALLOWED
 *   The request row keeps its stock (nothing is returned or re-taken), gets the NEW return date and
 *   time and goes (back) to On Loan, whatever it was before (near due or Overdue): the earlier due time,
 *   and any overdue status that came with it, is REPLACED, not kept. From then on the loan is judged
 *   against the new return moment: it is active again, no longer blocks new borrowing, and only counts
 *   as late if it is not returned by the new time. extension_count goes up to 1. The decision is made
 *   inside a transaction that locks the item's inventory row, like every other stock decision, so two
 *   people can never be given the same units.
 *
 * ADMIN TRAIL
 *   Every granted extension writes one row to tbl_request_events (who, until when, whether it was
 *   already overdue and what the previous return time was). The admin Activity feed reads that table.
 *   (The trail is a log; it does not change how the loan is judged.)
 *
 * tbl_requests columns and table (added automatically by ensureSchema()):
 *   extension_count         INT NOT NULL DEFAULT 0
 *   original_return_date    DATE NULL      only on loans extended under the older rule (kept for them)
 *   original_return_time    TIME NULL      only on loans extended under the older rule (kept for them)
 *   extension_late_seconds  INT UNSIGNED NOT NULL DEFAULT 0   only on loans extended under the older rule
 *   tbl_request_events      one row per granted extension
 */

require_once __DIR__ . '/booking-schedule.php';
require_once __DIR__ . '/../../room-reservation/core/room-quota.php';   // fact_day_label(), fact_time()

final class BorrowExtension
{
    /** Extensions allowed per loan: one, always. */
    public const MAX_EXTENSIONS = 1;
    /** How long before the return time a loan can already be extended (so asking in time is never "late"). */
    public const EXTEND_WINDOW_SECONDS = 900;
    /** The one choice an overdue loan gets ("until tomorrow"); not one of the hour / day lengths below. */
    public const OVERDUE_CHOICE = 24;
    private const EXTENSION_DAY_START = '07:00';
    private const EXTENSION_HOURS = [1, 2, 3, 5];
    private const EXTENSION_DAYS = [1];   // an extension adds one day at most

    private static ?bool $ready = null;

    /**
     * Adds the extension columns and the events table if they are missing.
     * Call it BEFORE opening a transaction (ALTER ends one).
     */
    public static function ensureSchema(mysqli $conn): bool
    {
        if (self::$ready !== null) {
            return self::$ready;
        }
        $defs = [
            'extension_count'        => 'INT NOT NULL DEFAULT 0',
            'original_return_date'   => 'DATE NULL DEFAULT NULL',
            'original_return_time'   => 'TIME NULL DEFAULT NULL',
            'extension_late_seconds' => 'INT UNSIGNED NOT NULL DEFAULT 0',
        ];
        try {
            $columns = static function () use ($conn): array {
                $have = [];
                $res  = $conn->query('SHOW COLUMNS FROM tbl_requests');
                while ($res && ($row = $res->fetch_assoc())) {
                    $have[$row['Field']] = true;
                }
                return $have;
            };
            $have = $columns();
            $adds = [];
            foreach ($defs as $col => $def) {
                if (!isset($have[$col])) {
                    $adds[] = "ADD COLUMN `{$col}` {$def}";
                }
            }
            if ($adds) {
                $conn->query('ALTER TABLE tbl_requests ' . implode(', ', $adds));
                $have = $columns();
            }

            // Same table the admin Activity feed creates (shared/core/activity-logger.php), so either side can be first
            $conn->query(
                "CREATE TABLE IF NOT EXISTS `tbl_request_events` (
                    `id`             int(11) NOT NULL AUTO_INCREMENT,
                    `request_id`     int(11) NOT NULL,
                    `borrower_id`    varchar(50) NOT NULL,
                    `borrower_name`  varchar(100) NOT NULL DEFAULT '',
                    `equipment_name` varchar(100) NOT NULL DEFAULT '',
                    `event`          varchar(30) NOT NULL,
                    `detail`         varchar(255) NOT NULL DEFAULT '',
                    `created_at`     datetime NOT NULL DEFAULT current_timestamp(),
                    PRIMARY KEY (`id`),
                    KEY `idx_request` (`request_id`),
                    KEY `idx_time` (`created_at`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci"
            );

            self::$ready = true;
            foreach ($defs as $col => $_) {
                if (!isset($have[$col])) {
                    self::$ready = false;
                }
            }
        } catch (\Throwable $e) {
            error_log('BorrowExtension::ensureSchema — ' . $e->getMessage());
            self::$ready = false;
        }
        return self::$ready;
    }

    /** Extensions allowed per loan: 1, or 0 when the admin turned extensions off (Settings → Arbitration). */
    public static function maxExtensions(): int
    {
        return min(self::MAX_EXTENSIONS, BookingSchedule::maxExtensions());
    }

    /** True when this loan has used up its extensions (always true when extensions are turned off). */
    public static function atLimit(array $row): bool
    {
        return (int)($row['extension_count'] ?? 0) >= self::maxExtensions();
    }

    private static function limitMessage(): string
    {
        if (self::maxExtensions() === 0) {
            return 'Extensions are turned off. Please return the item to the Admin Office.';
        }
        return 'This item has already been extended once, which is the limit. Please return it to the Admin Office.';
    }

    /** "3 hours" / "1 day" — how long a loan had been overdue. */
    private static function duration(int $seconds): string
    {
        $minutes = intdiv(max(0, $seconds), 60);
        if ($minutes < 60) {
            $n = max(1, $minutes);
            return $n . ($n === 1 ? ' minute' : ' minutes');
        }
        $hours = intdiv($minutes, 60);
        if ($hours < 24) {
            return $hours . ($hours === 1 ? ' hour' : ' hours');
        }
        $days = intdiv($hours, 24);
        return $days . ($days === 1 ? ' day' : ' days');
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Rules that need no database
    // ═════════════════════════════════════════════════════════════════════════

    private static function tz(): DateTimeZone
    {
        return new DateTimeZone('Asia/Manila');
    }

    /** The moment the loan is due back. */
    public static function dueAt(array $row): DateTimeImmutable
    {
        $time = trim((string)($row['return_time'] ?? ''));
        return new DateTimeImmutable(
            (string)$row['return_date'] . ' ' . ($time !== '' ? $time : '23:59:59'),
            self::tz()
        );
    }

    /**
     * 'today' (hourly) or 'future' (days). Requests made on the Borrow form carry their mode; older requests and
     * counter loans (a student using a faculty item code: borrowed and returned the same day, no mode stored)
     * are hourly when they start and end on the same date, and day loans otherwise.
     */
    public static function mode(array $row): string
    {
        $mode = (string)($row['booking_mode'] ?? '');
        if ($mode === 'today' || $mode === 'future') {
            return $mode;
        }
        $from = (string)($row['borrow_date'] ?? '');
        return ($from !== '' && $from === (string)($row['return_date'] ?? '')) ? 'today' : 'future';
    }

    /** True when the loan is out and its return moment plus the overdue grace has passed. */
    public static function isLate(array $row, DateTimeImmutable $now): bool
    {
        $status = (string)($row['status'] ?? '');
        if ($status === 'Overdue') {
            return true;
        }
        return $status === 'On Loan'
            && self::dueAt($row)->modify('+' . BookingSchedule::OVERDUE_GRACE_MINUTES . ' minutes') <= $now;
    }

    /**
     * True when this loan can be extended right now: overdue, or within the 15-minute window before
     * its due time or the one-hour grace after it. (The one-extension limit is checked separately.)
     */
    public static function isExtendable(array $row, DateTimeImmutable $now): bool
    {
        if (self::isLate($row, $now)) {
            return true;
        }
        return (string)($row['status'] ?? '') === 'On Loan'
            && $now >= self::dueAt($row)->modify('-' . self::EXTEND_WINDOW_SECONDS . ' seconds');
    }

    /** True when the next open day after $now is a Monday because tomorrow is a Sunday. */
    private static function skipsSunday(DateTimeImmutable $now): bool
    {
        return (int)$now->modify('+1 day')->format('w') === 0;
    }

    /** The new return moment for an overdue loan: the next open day, at the loan's usual return time of day. */
    public static function nextOpenDue(array $row, DateTimeImmutable $now): DateTimeImmutable
    {
        $day = $now->modify(self::skipsSunday($now) ? '+2 days' : '+1 day');
        $time = substr(trim((string)($row['return_time'] ?? '')), 0, 5);
        if ($time === '') {
            $time = BookingSchedule::dayEnd();
        }
        $time = max(self::EXTENSION_DAY_START, min(BookingSchedule::dayEnd(), $time));
        return new DateTimeImmutable($day->format('Y-m-d') . ' ' . $time . ':00', $now->getTimezone());
    }

    /**
     * The extension choices this loan has, each with its new return moment.
     * Overdue: exactly one (until the next open day). Before overdue, hours (hourly loans) or days
     * (day loans), counted from the return moment or now during the grace period. May be empty (for
     * example hourly loans when it is too late in the day).
     *
     * @return list<array{length:int, unit:string, label:string, due:DateTimeImmutable}>
     */
    public static function options(array $row, DateTimeImmutable $now): array
    {
        $tz  = $now->getTimezone();
        $out = [];

        if (self::isLate($row, $now)) {
            return [[
                'length' => self::OVERDUE_CHOICE,
                'unit'   => 'tomorrow',
                'label'  => self::skipsSunday($now) ? 'Until Monday' : 'Until tomorrow',
                'due'    => self::nextOpenDue($row, $now),
            ]];
        }

        // Before overdue: count from the return moment, or from now during the grace period.
        $dueAt = self::dueAt($row);
        $from  = $dueAt > $now ? $dueAt : $now;

        if (self::mode($row) === 'today') {
            // Hourly loan: more hours today (office hours only)
            $day   = $from->format('Y-m-d');
            $open  = new DateTimeImmutable($day . ' ' . self::EXTENSION_DAY_START . ':00', $tz);
            $close = new DateTimeImmutable($day . ' ' . BookingSchedule::dayEnd() . ':00', $tz);
            $base  = $from < $open ? $open : $from;
            $base  = (new DateTimeImmutable('@' . (int)(ceil($base->getTimestamp() / 300) * 300)))->setTimezone($tz);

            foreach (self::EXTENSION_HOURS as $hours) {
                $hours = (int)$hours;
                $due   = $base->modify('+' . $hours . ' hours');
                if ($due > $close) {
                    continue;
                }
                $out[] = ['length' => $hours, 'unit' => 'hours', 'label' => '+' . $hours . ($hours === 1 ? ' hour' : ' hours'), 'due' => $due];
            }
            return $out;
        }

        // Day loan (or an older request without a mode): more days, same return time of day
        $time = substr(trim((string)($row['return_time'] ?? '')), 0, 5);
        if ($time === '') {
            $time = BookingSchedule::dayEnd();
        }
        $time = max(self::EXTENSION_DAY_START, min(BookingSchedule::dayEnd(), $time));

        foreach (self::EXTENSION_DAYS as $days) {
            $days  = (int)$days;
            $due   = new DateTimeImmutable($from->modify('+' . $days . ' days')->format('Y-m-d') . ' ' . $time . ':00', $tz);
            $out[] = ['length' => $days, 'unit' => 'days', 'label' => '+' . $days . ($days === 1 ? ' day' : ' days'), 'due' => $due];
        }
        return $out;
    }

    /** "Today, 5:30 PM" / "Tomorrow, 5:00 PM" / "Oct 22, 5:00 PM" */
    public static function label(DateTimeImmutable $due, DateTimeImmutable $now): string
    {
        return fact_day_label($now, $due) . ', ' . fact_time($due->format('H:i:s'));
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Availability
    // ═════════════════════════════════════════════════════════════════════════

    /**
     * Why this extension cannot be granted, or null when it can.
     * Call it with the item's inventory row locked when the answer is about to be acted on.
     */
    public static function denial(mysqli $conn, array $row, DateTimeImmutable $due, DateTimeImmutable $now): ?string
    {
        $item  = (string)$row['equipment_name'];
        $qty   = max(1, (int)($row['borrow_qty'] ?? 1));
        $until = self::label($due, $now);
        $from  = $now->format('Y-m-d H:i:s');
        $to    = $due->format('Y-m-d H:i:s');
        $id    = (int)$row['id'];

        // The item has to still exist in the catalogue
        $total = BookingSchedule::totalStockMap($conn)[$item] ?? null;
        if ($total === null) {
            return '"' . $item . '" is no longer available for borrowing, so it cannot be extended. Please return it to the Admin Office.';
        }

        // Other bookings (today and future) that need these units before the new return time
        $free = $total - BookingSchedule::occupancy($conn, $item, $from, $to, $id);
        if ($free < $qty) {
            return $free <= 0
                ? 'Another booking needs "' . $item . '" before ' . $until . ', so it cannot be kept that long.'
                : 'Another booking needs "' . $item . '" before ' . $until . ', so only ' . $free . ' of your ' . $qty . ' unit(s) could be kept that long.';
        }

        // Equipment cannot stay in a room another faculty has reserved for that time
        $roomId = (int)($row['room_id'] ?? 0);
        if ($roomId > 0 && BookingSchedule::roomConflictMessage($conn, $roomId, $from, $to, (string)$row['faculty_id']) !== null) {
            return 'The room this equipment is in is reserved by another faculty before ' . $until . ', so it cannot stay there that long.';
        }

        return null;
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Preview (read only) and apply
    // ═════════════════════════════════════════════════════════════════════════

    /** @return array<string,mixed>|null the request, only when it belongs to this faculty member */
    private static function fetch(mysqli $conn, int $requestId, string $facultyId, bool $lock): ?array
    {
        $stmt = $conn->prepare(
            'SELECT id, faculty_id, faculty_name, equipment_name, borrow_qty, room, room_id, booking_mode, status,
                    borrow_date, borrow_time, return_date, return_time,
                    extension_count, original_return_date, original_return_time, extension_late_seconds
               FROM tbl_requests WHERE id = ? AND faculty_id = ? LIMIT 1' . ($lock ? ' FOR UPDATE' : '')
        );
        if (!$stmt) {
            return null;
        }
        $stmt->bind_param('is', $requestId, $facultyId);
        $stmt->execute();
        $row = $stmt->get_result()->fetch_assoc();
        $stmt->close();
        return $row ?: null;
    }

    private static function notDueMessage(array $row): string
    {
        return match ((string)$row['status']) {
            'On Loan'  => 'You can extend this item during the last ' . intdiv(self::EXTEND_WINDOW_SECONDS, 60) . ' minutes before it is due, or after.',
            'Approved' => 'This item has not been collected yet, so there is nothing to extend.',
            'Returned' => 'This item has already been returned.',
            default    => 'This item is not currently on loan, so it cannot be extended.',
        };
    }

    /**
     * What the Extend dialog shows: the loan, and every length with whether it can be granted.
     *
     * @return array<string,mixed>
     */
    public static function preview(mysqli $conn, string $facultyId, int $requestId): array
    {
        BookingSchedule::loadRules($conn);
        $ready = self::ensureSchema($conn);
        $now   = new DateTimeImmutable('now', self::tz());
        $row   = $ready ? self::fetch($conn, $requestId, $facultyId, false) : null;
        if (!$row) {
            return ['ok' => false, 'error' => 'We could not find that borrowed item.'];
        }
        // An item that is still out and was already extended says so (rather than "come back near the due time")
        if (in_array((string)$row['status'], ['On Loan', 'Overdue'], true) && self::atLimit($row)) {
            return ['ok' => false, 'error' => self::limitMessage()];
        }
        if (!self::isExtendable($row, $now)) {
            return ['ok' => false, 'error' => self::notDueMessage($row)];
        }

        $late    = self::isLate($row, $now);
        $due     = self::dueAt($row);
        $inGrace = (string)$row['status'] === 'On Loan' && $now >= $due && !$late;
        $options = [];
        foreach (self::options($row, $now) as $o) {
            $why = self::denial($conn, $row, $o['due'], $now);
            $options[] = [
                'length'    => $o['length'],
                'label'     => $o['label'],
                'until'     => self::label($o['due'], $now),
                'available' => $why === null,
                'reason'    => $why ?? '',
            ];
        }

        $out = [
            'ok'        => true,
            'item'      => (string)$row['equipment_name'],
            'qty'       => max(1, (int)$row['borrow_qty']),
            'status'    => (string)$row['status'],
            'due'       => fact_day_label($now, $due, false)
                . (trim((string)($row['return_time'] ?? '')) !== '' ? ', ' . fact_time((string)$row['return_time']) : ''),
            'extended'  => (int)($row['extension_count'] ?? 0),
            'used'      => (int)($row['extension_count'] ?? 0),
            'max'       => self::maxExtensions(),
            'kind'      => $late ? 'overdue' : 'soon',
            'hint'      => $late
                ? 'You can extend once. It is checked against other bookings first, and the loan is no longer overdue once extended.'
                : ($inGrace
                    ? 'You can extend once during the one-hour grace period. The extension is counted from now and checked against other bookings first.'
                    : 'You can extend once. It is counted from the return time and checked against other bookings first.'),
            'options'   => $options,
        ];
        if (!$options) {
            $out['error'] = self::mode($row) === 'today'
                ? 'It is too late in the day to extend this item (the office closes at ' . fact_time(BookingSchedule::dayEnd() . ':00') . '). Please return it to the Admin Office.'
                : 'No extension length is available for this item.';
        }
        return $out;
    }

    /**
     * Grants the extension or says why not. Nothing changes unless it is granted.
     *
     * @return array{ok:bool, error?:string, message?:string, until?:string}
     */
    public static function extend(mysqli $conn, string $facultyId, int $requestId, int $length): array
    {
        BookingSchedule::loadRules($conn);
        $ready = self::ensureSchema($conn);          // before the transaction
        $now   = new DateTimeImmutable('now', self::tz());
        $peek  = $ready ? self::fetch($conn, $requestId, $facultyId, false) : null;
        if (!$peek) {
            return ['ok' => false, 'error' => 'We could not find that borrowed item.'];
        }

        // Same order as the arbitration engine: lock the item's inventory row first, then decide
        if (!$conn->begin_transaction()) {
            return ['ok' => false, 'error' => 'Something went wrong. Please try again.'];
        }
        try {
            $lock = $conn->prepare('SELECT quantity FROM tbl_inventory WHERE item_name = ? FOR UPDATE');
            if ($lock) {
                $name = (string)$peek['equipment_name'];
                $lock->bind_param('s', $name);
                $lock->execute();
                $lock->close();
            }

            // Re-read under the lock: it may have been returned or extended a moment ago
            $row = self::fetch($conn, $requestId, $facultyId, true);
            if (!$row) {
                $conn->rollback();
                return ['ok' => false, 'error' => 'We could not find that borrowed item.'];
            }
            if (in_array((string)$row['status'], ['On Loan', 'Overdue'], true) && self::atLimit($row)) {
                $conn->rollback();
                return ['ok' => false, 'error' => self::limitMessage()];
            }
            if (!self::isExtendable($row, $now)) {
                $conn->rollback();
                return ['ok' => false, 'error' => self::notDueMessage($row)];
            }

            $chosen = null;
            foreach (self::options($row, $now) as $o) {
                if ($o['length'] === $length) {
                    $chosen = $o;
                    break;
                }
            }
            if ($chosen === null) {
                $conn->rollback();
                return ['ok' => false, 'error' => 'That extension length is not available for this item.'];
            }

            $why = self::denial($conn, $row, $chosen['due'], $now);
            if ($why !== null) {
                $conn->rollback();
                return ['ok' => false, 'error' => $why];
            }

            $until   = self::label($chosen['due'], $now);
            $note    = 'Borrowing extended until ' . $chosen['due']->format('M j, g:i A') . '.';
            $newDate = $chosen['due']->format('Y-m-d');
            $newTime = $chosen['due']->format('H:i:s');

            // The new return moment REPLACES the old one (and any overdue status that came with it)
            $wasLate = self::isLate($row, $now);
            $dueAt = self::dueAt($row);
            $overdueAt = $dueAt->modify('+' . BookingSchedule::OVERDUE_GRACE_MINUTES . ' minutes');
            $lateNow = max(0, $now->getTimestamp() - $overdueAt->getTimestamp());
            $overdueDuration = $lateNow < 60 ? 'less than a minute' : self::duration($lateNow);
            $timingDetail = $wasLate
                ? 'Was overdue for ' . $overdueDuration . '; '
                : ($now < $dueAt ? 'Asked before it was due; ' : 'Asked during the one-hour grace period; ');
            $nth     = (int)($row['extension_count'] ?? 0) + 1;

            $upd = $conn->prepare(
                "UPDATE tbl_requests
                    SET return_date = ?, return_time = ?, status = 'On Loan',
                        extension_count = extension_count + 1, reason = ?
                  WHERE id = ? AND faculty_id = ? AND status IN ('Overdue','On Loan')"
            );
            if (!$upd) {
                throw new \RuntimeException('prepare update failed: ' . $conn->error);
            }
            $upd->bind_param('sssis', $newDate, $newTime, $note, $requestId, $facultyId);
            $upd->execute();
            $changed = $upd->affected_rows > 0;
            $upd->close();
            if (!$changed) {
                $conn->rollback();
                return ['ok' => false, 'error' => 'This item changed while you were extending it. Please check My Activity and try again.'];
            }

            // Admin trail (same transaction: it exists if and only if the extension does)
            $previous = $dueAt->format('M j, g:i A');
            $detail = 'Until ' . $chosen['due']->format('M j, g:i A') . ' (' . $chosen['label'] . ', extension ' . $nth . ' of ' . self::maxExtensions() . '). '
                . $timingDetail
                . 'previous return ' . $previous . '.';
            $ev = $conn->prepare(
                "INSERT INTO tbl_request_events (request_id, borrower_id, borrower_name, equipment_name, `event`, detail, created_at)
                 VALUES (?, ?, ?, ?, 'extended', ?, NOW())"
            );
            if ($ev) {
                $bid    = (string)$row['faculty_id'];
                $bname  = (string)($row['faculty_name'] ?? '');
                $item   = (string)$row['equipment_name'];
                $detail = function_exists('mb_substr') ? mb_substr($detail, 0, 250) : substr($detail, 0, 250);
                $ev->bind_param('issss', $requestId, $bid, $bname, $item, $detail);
                $ev->execute();
                $ev->close();
            }

            $conn->commit();
            return ['ok' => true, 'message' => 'Extended until ' . $until . '.', 'until' => $until];
        } catch (\Throwable $e) {
            $conn->rollback();
            error_log('BorrowExtension::extend — ' . $e->getMessage());
            return ['ok' => false, 'error' => 'Something went wrong while extending. Please try again.'];
        }
    }
}
