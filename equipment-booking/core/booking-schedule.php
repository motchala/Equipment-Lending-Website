<?php

declare(strict_types=1);

/**
 * booking-schedule.php
 *
 * Scheduling rules for equipment borrowing (the Borrow modal on the faculty Equipment tab).
 *
 *  - Today bookings:  hourly start time (7:00 AM through 7:00 PM) + duration in hours
 *                     (1 / 2 / 3 / 6). No request letter.
 *  - Later bookings:  borrow date + start time + duration in hours (1 / 2 / 3 / 6)
 *                     + quantity + an optional (recommended) request letter.
 *  - Later bookings are checked against the SCHEDULE (overlapping approved
 *    bookings versus the item's total stock), not against what happens to be on
 *    the shelf right now. Today bookings need the item to be available right now.
 *  - Bookings end by 8:00 PM and can start at most MAX_ADVANCE_DAYS days from today;
 *    Sundays are not bookable.
 *
 * "Total stock" is the stock the admin set. tbl_inventory.quantity only holds what is
 * on the shelf right now (approvals subtract, returns add back), so the total is
 * quantity + the units currently out on loan.
 *
 * New tbl_requests columns (added automatically by ensureSchema(), or run
 * database/migrations/2026_10_borrow_scheduling.sql yourself):
 *   borrow_time, return_time, borrow_qty, room_id, booking_mode, stock_applied
 *   submitted_by_course
 * (the quantity column is deliberately NOT called "quantity": the arbitration engine
 *  joins tbl_inventory.quantity and the two names would collide.)
 */

require_once __DIR__ . '/../../shared/core/arbitration-config.php';

date_default_timezone_set('Asia/Manila');

final class BookingSchedule
{
    public const OVERDUE_GRACE_MINUTES = 60;

    // ── Default rules ────────────────────────────────────────────────────────
    // These are only the DEFAULTS. The live values come from Settings → Arbitration
    // (tbl_arbitration_config, via ArbitrationConfig) and are read through the getters
    // below: dayStart(), dayEnd(), lastStart(), maxAhead(), graceMin(), durations() ...
    public const DAY_START            = '07:00';   // earliest start time
    public const LAST_START            = '19:00';   // latest start time
    public const DAY_END              = '20:00';   // bookings must end by this time
    public const SLOT_MINUTES         = 60;        // start-time step
    public const MAX_ADVANCE_DAYS     = 14;        // how far ahead a booking may start (2 weeks)
    public const IMMEDIATE_GRACE_MIN  = 15;        // a "today" booking starting within this many minutes takes stock right away
    public const DURATION_HOURS       = [1, 2, 3, 6];

    private static ?bool $ready = null;

    // ═════════════════════════════════════════════════════════════════════════
    // Live rules (Settings → Arbitration)
    // ═════════════════════════════════════════════════════════════════════════

    /** @var array<string,mixed>|null */
    private static ?array $rules = null;

    /** Reads the Arbitration settings once per request. Safe to call again. */
    public static function loadRules(mysqli $conn): void
    {
        if (self::$rules !== null) {
            return;
        }
        self::$rules = self::buildRules(ArbitrationConfig::all($conn));
    }

    /** @param array<string,mixed> $c typed ArbitrationConfig values */
    private static function buildRules(array $c): array
    {
        $startH = (int)substr((string)$c['equip_day_start'], 0, 2);
        $endH   = (int)substr((string)$c['equip_day_end'], 0, 2);
        return [
            'dayStart'        => (string)$c['equip_day_start'],
            'dayEnd'          => (string)$c['equip_day_end'],
            // the last start is one slot before closing, so a booking is at least one hour
            'lastStart'       => sprintf('%02d:00', max($startH, $endH - 1)),
            'maxAhead'        => (int)$c['equip_max_advance_days'],
            'graceMin'        => (int)$c['equip_immediate_grace_min'],
            'durations'       => array_values(array_map('intval', (array)$c['equip_durations'])),
            'maxBorrowDays'   => (int)$c['max_borrow_days'],
            'maxItems'        => (int)$c['max_items_per_borrower'],
            'maxStudentSlots' => (int)$c['max_student_slots'],
            'maxSharedPoints' => (int)$c['max_shared_points'],
            'maxStudentItems' => (int)$c['max_items_per_student'],
            'maxExtensions'   => (int)$c['max_extensions'],
            'cancelCutoffMin' => (int)$c['equip_cancel_cutoff_min'],
            'overdueBlock'    => (bool)$c['rule_overdue_block_enabled'],
            'letterRequired'  => (bool)$c['rule_missing_doc_block_enabled'],
        ];
    }

    /** @return array<string,mixed> */
    private static function liveRules(): array
    {
        return self::$rules ?? self::buildRules(ArbitrationConfig::defaults());
    }

    public static function dayStart(): string
    {
        return (string)self::liveRules()['dayStart'];
    }
    public static function dayEnd(): string
    {
        return (string)self::liveRules()['dayEnd'];
    }
    public static function lastStart(): string
    {
        return (string)self::liveRules()['lastStart'];
    }
    public static function maxAhead(): int
    {
        return (int)self::liveRules()['maxAhead'];
    }
    public static function graceMin(): int
    {
        return (int)self::liveRules()['graceMin'];
    }
    /** @return list<int> */
    public static function durations(): array
    {
        return self::liveRules()['durations'];
    }
    public static function maxBorrowDays(): int
    {
        return (int)self::liveRules()['maxBorrowDays'];
    }
    /** Different items a faculty member can hold at a time (their own points). */
    public static function maxItems(): int
    {
        return (int)self::liveRules()['maxItems'];
    }
    /** Students a faculty member can authorize per day. */
    public static function maxStudentSlots(): int
    {
        return (int)self::liveRules()['maxStudentSlots'];
    }
    /** The combined ceiling: different items held + students authorized that day. */
    public static function maxSharedPoints(): int
    {
        return (int)self::liveRules()['maxSharedPoints'];
    }
    /** Different items in ONE student request. */
    public static function maxStudentItems(): int
    {
        return (int)self::liveRules()['maxStudentItems'];
    }
    public static function maxExtensions(): int
    {
        return (int)self::liveRules()['maxExtensions'];
    }
    public static function cancelCutoffSeconds(): int
    {
        return (int)self::liveRules()['cancelCutoffMin'] * 60;
    }
    public static function overdueBlock(): bool
    {
        return (bool)self::liveRules()['overdueBlock'];
    }
    public static function letterRequired(): bool
    {
        return (bool)self::liveRules()['letterRequired'];
    }

    /** The rules the Borrow Request screens (JS) need. */
    public static function metaRules(): array
    {
        $r = self::liveRules();
        return [
            'dayStart'       => $r['dayStart'],
            'lastStart'      => $r['lastStart'],
            'dayEnd'         => $r['dayEnd'],
            'slot'           => self::SLOT_MINUTES,
            'maxAhead'       => $r['maxAhead'],
            'durationHours'  => $r['durations'],
            'graceMin'       => $r['graceMin'],
            'maxBorrowDays'  => $r['maxBorrowDays'],
            'letterRequired' => $r['letterRequired'],
            'maxStudentItems' => $r['maxStudentItems'],   // different items in ONE student request
        ];
    }

    /** "1, 2, 3 or 6 hours" */
    public static function durationsLabel(): string
    {
        $d = array_map('strval', self::durations());
        $last = array_pop($d);
        return ($d ? implode(', ', $d) . ' or ' : '') . $last . ' hours';
    }

    /** "8:00 PM" for an HH:MM string */
    private static function clock(string $hhmm): string
    {
        $ts = strtotime('2000-01-01 ' . $hhmm . ':00');
        return $ts ? date('g:i A', $ts) : $hhmm;
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Schema
    // ═════════════════════════════════════════════════════════════════════════

    /** Adds the scheduling columns if they are missing. Returns true when they all exist. */
    public static function ensureSchema(mysqli $conn): bool
    {
        self::loadRules($conn);
        if (self::$ready !== null) {
            return self::$ready;
        }

        $defs = [
            'borrow_time'   => 'TIME NULL DEFAULT NULL',
            'return_time'   => 'TIME NULL DEFAULT NULL',
            'borrow_qty'    => 'INT NOT NULL DEFAULT 1',
            'room_id'       => 'INT NULL DEFAULT NULL',
            'booking_mode'  => 'VARCHAR(10) NULL DEFAULT NULL',
            'stock_applied' => 'TINYINT(1) NOT NULL DEFAULT 1',
            'submitted_by_course' => 'VARCHAR(50) NULL DEFAULT NULL',
            'batch_id'      => 'CHAR(36) NULL DEFAULT NULL',
            'bundle_claim_token' => 'VARCHAR(64) NULL DEFAULT NULL',
            // secret handed only to the student who submitted the request, so the Student Portal can ask
            // "was it approved yet?" and receive the Claim QR without a login (see student-request-status.php)
            'student_key'   => 'VARCHAR(64) NULL DEFAULT NULL',
            // end of the 10-minute approval buffer of a same-day request (see core/request-buffer.php)
            'buffer_until'  => 'DATETIME NULL DEFAULT NULL',
        ];

        try {
            $have = [];
            $res = $conn->query('SHOW COLUMNS FROM tbl_requests');
            while ($res && ($row = $res->fetch_assoc())) {
                $have[$row['Field']] = true;
            }

            $adds = [];
            foreach ($defs as $col => $def) {
                if (!isset($have[$col])) {
                    $adds[] = "ADD COLUMN `{$col}` {$def}";
                }
            }
            if ($adds) {
                $conn->query('ALTER TABLE tbl_requests ' . implode(', ', $adds));
                // re-check
                $have = [];
                $res = $conn->query('SHOW COLUMNS FROM tbl_requests');
                while ($res && ($row = $res->fetch_assoc())) {
                    $have[$row['Field']] = true;
                }
            }

            self::$ready = true;
            foreach ($defs as $col => $_) {
                if (!isset($have[$col])) {
                    self::$ready = false;
                }
            }

            try {
                $indexes = [];
                $indexResult = $conn->query('SHOW INDEX FROM tbl_requests');
                while ($indexResult && ($indexRow = $indexResult->fetch_assoc())) {
                    $indexes[(string)$indexRow['Key_name']] = true;
                }
                $indexAdds = [];
                if (!isset($indexes['idx_batch_id'])) {
                    $indexAdds[] = 'ADD KEY `idx_batch_id` (`batch_id`)';
                }
                if (!isset($indexes['idx_bundle_claim_token'])) {
                    $indexAdds[] = 'ADD KEY `idx_bundle_claim_token` (`bundle_claim_token`)';
                }
                if ($indexAdds) {
                    $conn->query('ALTER TABLE tbl_requests ' . implode(', ', $indexAdds));
                }
            } catch (\Throwable $e) {
                error_log('BookingSchedule::ensureSchema index setup — ' . $e->getMessage());
            }
        } catch (\Throwable $e) {
            error_log('BookingSchedule::ensureSchema — ' . $e->getMessage());
            self::$ready = false;
        }

        return self::$ready;
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Housekeeping (runs on dashboard loads / polls)
    // ═════════════════════════════════════════════════════════════════════════

    /**
     * Housekeeping on every dashboard load / poll:
     *   - a loan that is OUT (On Loan) and past its return moment plus the grace period becomes Overdue;
     *   - an Approved booking nobody collected, whose borrow period is over, ends as a no-show;
     *   - Approved bookings that start now take their units off the shelf.
     */
    public static function tick(mysqli $conn): void
    {
        $ready = self::ensureSchema($conn);

        try {
            self::markOverdue($conn, $ready);
            self::expireNoShows($conn, $ready);
            if ($ready) {
                self::activateDue($conn);
            }
        } catch (\Throwable $e) {
            error_log('BookingSchedule::tick - ' . $e->getMessage());
        }
    }

    /**
     * SQL condition (no leading AND) that is true when the return moment has passed.
     * Time-aware when the booking columns exist: the return time on the return date, or the end of
     * that day when no time was set. Always three string parameters: today, today, now.
     */
    private static function pastReturnSql(bool $ready): string
    {
        return $ready
            ? '(return_date < ? OR (return_date = ? AND return_time IS NOT NULL AND return_time < ?))'
            : '(return_date < ? AND ? = ? )';
    }

    /** SQL condition for an On Loan item whose due moment plus the overdue grace has passed. */
    private static function overdueAfterGraceSql(bool $ready): string
    {
        return $ready
            ? "TIMESTAMP(return_date, COALESCE(return_time, '23:59:59')) <= ?"
            : "TIMESTAMP(return_date, '23:59:59') <= ?";
    }

    /**
     * Only a loan that is physically OUT (status On Loan: the admin scanned the Claim QR) can be
     * overdue. Before the On Loan status existed this flagged Approved rows instead, which meant an
     * item nobody collected showed as overdue while a real unreturned loan never did.
     */
    public static function markOverdue(mysqli $conn, ?bool $ready = null): void
    {
        $ready = $ready ?? self::ensureSchema($conn);
        $cutoff = (new DateTimeImmutable('now', new DateTimeZone('Asia/Manila')))
            ->modify('-' . self::OVERDUE_GRACE_MINUTES . ' minutes')
            ->format('Y-m-d H:i:s');
        $stmt = $conn->prepare(
            "UPDATE tbl_requests SET status = 'Overdue' WHERE status = 'On Loan' AND " . self::overdueAfterGraceSql($ready)
        );
        if ($stmt) {
            $stmt->bind_param('s', $cutoff);
            $stmt->execute();
            $stmt->close();
        }
    }

    /**
     * An Approved booking that was never collected and whose borrow period is now over is a
     * no-show: it is Cancelled with that reason (not "Overdue": nothing is out), and any units it
     * had taken off the shelf go back.
     *
     * @return int how many bookings were closed by this call
     */
    public static function expireNoShows(mysqli $conn, ?bool $ready = null): int
    {
        $ready  = $ready ?? self::ensureSchema($conn);
        $today  = date('Y-m-d');
        $now    = date('H:i:s');
        $reason = 'Not collected – the borrow period ended before it was picked up.';
        $rule   = 'rule_no_show';
        $closed = 0;

        $sel = $conn->prepare(
            "SELECT id, equipment_name, borrow_qty, stock_applied FROM tbl_requests
              WHERE status = 'Approved' AND " . self::pastReturnSql($ready)
        );
        if (!$sel) {
            return 0;
        }
        $a = $today;
        $b = $ready ? $today : 'x';
        $c = $ready ? $now : 'x';
        $sel->bind_param('sss', $a, $b, $c);
        $sel->execute();
        $rows = $sel->get_result()->fetch_all(MYSQLI_ASSOC);
        $sel->close();

        foreach ($rows as $row) {
            $id  = (int)$row['id'];
            $upd = $conn->prepare(
                "UPDATE tbl_requests SET status = 'Cancelled', arbitration_rule = ?, reason = ?, stock_applied = 0
                  WHERE id = ? AND status = 'Approved'"
            );
            if (!$upd) {
                continue;
            }
            $upd->bind_param('ssi', $rule, $reason, $id);
            $upd->execute();
            $won = $upd->affected_rows === 1;
            $upd->close();
            if (!$won) {
                continue;   // collected or cancelled a moment ago
            }
            $closed++;
            if ((int)($row['stock_applied'] ?? 0) === 1) {
                $back = $conn->prepare('UPDATE tbl_inventory SET quantity = quantity + ? WHERE item_name = ?');
                if ($back) {
                    $q    = max(1, (int)$row['borrow_qty']);
                    $name = (string)$row['equipment_name'];
                    $back->bind_param('is', $q, $name);
                    $back->execute();
                    $back->close();
                }
            }
        }
        return $closed;
    }

    /**
     * Approved bookings that were scheduled for later take their units off the shelf
     * the moment they start (until then the equipment stays available to others).
     */
    public static function activateDue(mysqli $conn): void
    {
        if (!self::ensureSchema($conn)) {
            return;
        }
        $nowTs = date('Y-m-d H:i:s');
        try {
            $stmt = $conn->prepare(
                "SELECT id, equipment_name, borrow_qty
                   FROM tbl_requests
                  WHERE status = 'Approved' AND stock_applied = 0
                    AND booking_mode IN ('today','future')
                    AND TIMESTAMP(borrow_date, COALESCE(borrow_time, '00:00:00')) <= ?"
            );
            if (!$stmt) {
                return;
            }
            $stmt->bind_param('s', $nowTs);
            $stmt->execute();
            $due = $stmt->get_result()->fetch_all(MYSQLI_ASSOC);
            $stmt->close();

            foreach ($due as $row) {
                $claim = $conn->prepare('UPDATE tbl_requests SET stock_applied = 1 WHERE id = ? AND stock_applied = 0');
                if (!$claim) {
                    continue;
                }
                $rid = (int)$row['id'];
                $claim->bind_param('i', $rid);
                $claim->execute();
                $won = $claim->affected_rows > 0;   // idempotent: only one caller applies the stock
                $claim->close();
                if (!$won) {
                    continue;
                }
                $q   = max(1, (int)$row['borrow_qty']);
                $dec = $conn->prepare('UPDATE tbl_inventory SET quantity = GREATEST(quantity - ?, 0) WHERE item_name = ?');
                if ($dec) {
                    $name = (string)$row['equipment_name'];
                    $dec->bind_param('is', $q, $name);
                    $dec->execute();
                    $dec->close();
                }
            }
        } catch (\Throwable $e) {
            error_log('BookingSchedule::activateDue — ' . $e->getMessage());
        }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Rooms (same tables / ordering as the Facilities section)
    // ═════════════════════════════════════════════════════════════════════════

    private static function ordinalFloor(int $n): string
    {
        if ($n === 0) {
            return 'Ground Floor';
        }
        $suffix = 'th';
        if ($n % 100 < 11 || $n % 100 > 13) {
            $suffix = [1 => 'st', 2 => 'nd', 3 => 'rd'][$n % 10] ?? 'th';
        }
        return $n . $suffix . ' Floor';
    }

    /**
     * Non-archived rooms grouped building > floor > room.
     * $availableOnly = true leaves out rooms the admin set to Maintenance / Not Bookable
     * (the Borrow Request room picker only offers rooms equipment can actually go to).
     * @return array<int, array<string,mixed>>
     */
    public static function roomsTree(mysqli $conn, bool $availableOnly = false): array
    {
        $out = [];
        $statusSql = $availableOnly ? "AND r.status = 'Available'" : '';
        $res = $conn->query(
            "SELECT r.room_id, r.room_name, r.floor_number, r.floor_label, r.status,
                    b.building_id, b.building_key, b.image_path AS building_image,
                    b.name AS building_name, b.wing, c.campus_name
               FROM tbl_rooms r
               JOIN tbl_buildings b ON b.building_id = r.building_id
               JOIN tbl_campuses  c ON c.campus_id   = b.campus_id
              WHERE r.is_archived = 0 $statusSql
              ORDER BY b.campus_id ASC, b.sort_order ASC, b.building_id ASC,
                       r.floor_number ASC, r.sort_order ASC, r.room_id ASC"
        );
        while ($res && ($row = $res->fetch_assoc())) {
            $bid = (int)$row['building_id'];
            $fn  = (int)$row['floor_number'];
            if (!isset($out[$bid])) {
                $out[$bid] = [
                    'building_id' => $bid,
                    'name'        => $row['building_name'],
                    'key'         => (string)($row['building_key'] ?? ''),
                    'image'       => (string)($row['building_image'] ?? ''),
                    'wing'        => (string)($row['wing'] ?? ''),
                    'campus'      => (string)$row['campus_name'],
                    'floors'      => [],
                ];
            }
            if (!isset($out[$bid]['floors'][$fn])) {
                $out[$bid]['floors'][$fn] = [
                    'floor' => $fn,
                    'label' => !empty($row['floor_label']) ? $row['floor_label'] : self::ordinalFloor($fn),
                    'rooms' => [],
                ];
            }
            $out[$bid]['floors'][$fn]['rooms'][] = [
                'room_id' => (int)$row['room_id'],
                'name'    => $row['room_name'],
                'status'  => $row['status'],
            ];
        }
        // JSON-friendly (lists, not maps)
        foreach ($out as &$b) {
            $b['floors'] = array_values($b['floors']);
        }
        unset($b);
        return array_values($out);
    }

    /** One non-archived room with its building + floor names, or null. */
    public static function findRoom(mysqli $conn, int $room_id): ?array
    {
        if ($room_id <= 0) {
            return null;
        }
        $stmt = $conn->prepare(
            "SELECT r.room_id, r.room_name, r.floor_number, r.floor_label, r.status,
                    b.name AS building_name
               FROM tbl_rooms r
               JOIN tbl_buildings b ON b.building_id = r.building_id
              WHERE r.room_id = ? AND r.is_archived = 0
              LIMIT 1"
        );
        if (!$stmt) {
            return null;
        }
        $stmt->bind_param('i', $room_id);
        $stmt->execute();
        $row = $stmt->get_result()->fetch_assoc();
        $stmt->close();
        if (!$row) {
            return null;
        }
        $row['floor_text'] = !empty($row['floor_label']) ? $row['floor_label'] : self::ordinalFloor((int)$row['floor_number']);
        return $row;
    }

    /** Text stored in tbl_requests.room (always built from the live room record). */
    public static function roomLabel(array $room): string
    {
        $label = $room['room_name'] . ' · ' . $room['building_name'] . ' · ' . $room['floor_text'];
        return mb_substr($label, 0, 100);
    }

    /**
     * Turns what the form sent into a room: a live room id, or "outside" (no room).
     * @return array{ok:bool,error?:string,label?:string,id?:?int}
     */
    public static function resolveRoom(mysqli $conn, string $input): array
    {
        $input = trim($input);
        if ($input === 'outside') {
            return ['ok' => true, 'label' => 'Outside', 'id' => null];
        }
        $row = ctype_digit($input) ? self::findRoom($conn, (int)$input) : null;
        if (!$row) {
            return ['ok' => false, 'error' => 'Please choose a room.'];
        }
        if ($row['status'] === 'Maintenance') {
            return ['ok' => false, 'error' => 'That room is under maintenance. Please choose another room.'];
        }
        if ($row['status'] === 'Not Bookable') {
            return ['ok' => false, 'error' => 'That room is not available for equipment. Please choose another room.'];
        }
        return ['ok' => true, 'label' => self::roomLabel($row), 'id' => (int)$row['room_id']];
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Room reservations (tbl_room_reservations) versus equipment going to a room
    // ═════════════════════════════════════════════════════════════════════════

    /**
     * Approved room reservations that overlap [startTs, endTs).
     * @return array<int, array{room_id:int,faculty_id:string,start:string,end:string}>
     */
    public static function reservationsIn(mysqli $conn, string $startTs, string $endTs): array
    {
        $stmt = $conn->prepare(
            "SELECT room_id, faculty_id,
                    TIMESTAMP(reservation_date, start_time) AS s_ts,
                    TIMESTAMP(reservation_date, end_time)   AS e_ts
               FROM tbl_room_reservations
              WHERE status = 'Approved'
                AND TIMESTAMP(reservation_date, start_time) < ?
                AND TIMESTAMP(reservation_date, end_time)   > ?"
        );
        if (!$stmt) {
            return [];
        }
        $stmt->bind_param('ss', $endTs, $startTs);
        $stmt->execute();
        $rows = $stmt->get_result()->fetch_all(MYSQLI_ASSOC);
        $stmt->close();
        return array_map(fn($r) => [
            'room_id'    => (int)$r['room_id'],
            'faculty_id' => (string)$r['faculty_id'],
            'start'      => (string)$r['s_ts'],
            'end'        => (string)$r['e_ts'],
        ], $rows);
    }

    /**
     * Rooms that are reserved by SOMEONE ELSE during the window (equipment cannot go there),
     * and rooms the given faculty reserved themselves (good suggestions).
     * 'info' says WHEN each blocked room is taken (time range only, never who) so the room
     * picker can show "Reserved 9:00 - 11:00 AM" on hover.
     * @return array{reserved:int[],mine:int[],info:array<int,array<int,array{start:string,end:string}>>}
     */
    public static function roomsByReservation(mysqli $conn, string $startTs, string $endTs, string $facultyId): array
    {
        $reserved = [];
        $mine     = [];
        $info     = [];
        foreach (self::reservationsIn($conn, $startTs, $endTs) as $r) {
            if ($r['faculty_id'] === $facultyId) {
                $mine[$r['room_id']] = true;
            } else {
                $reserved[$r['room_id']] = true;
                $info[$r['room_id']][] = ['start' => $r['start'], 'end' => $r['end']];
            }
        }
        // a room both reserved by me and by someone else stays blocked
        return [
            'reserved' => array_keys($reserved),
            'mine'     => array_values(array_diff(array_keys($mine), array_keys($reserved))),
            'info'     => (object)$info,
        ];
    }

    /** Error text when another faculty holds a reservation on this room during the window, else null. */
    public static function roomConflictMessage(mysqli $conn, int $roomId, string $startTs, string $endTs, string $facultyId): ?string
    {
        $map = self::roomsByReservation($conn, $startTs, $endTs, $facultyId);
        if (!in_array($roomId, $map['reserved'], true)) {
            return null;
        }
        $room = self::findRoom($conn, $roomId);
        return ($room ? $room['room_name'] : 'That room') . ' is reserved by another faculty for that time. Choose another room or time.';
    }

    /**
     * The faculty member's own approved room reservations that are still running or coming up
     * (within the booking window): the room picker recommends these first (using now / later today /
     * another day).
     * @return array<int, array<string,mixed>>
     */
    public static function myUpcomingReservations(mysqli $conn, string $facultyId, int $limit = 12): array
    {
        $stmt = $conn->prepare(
            "SELECT rr.room_id, r.room_name, b.name AS building_name,
                    CONCAT(rr.reservation_date, ' ', rr.start_time) AS start_at,
                    CONCAT(rr.reservation_date, ' ', rr.end_time)   AS end_at
               FROM tbl_room_reservations rr
               JOIN tbl_rooms     r ON r.room_id     = rr.room_id AND r.is_archived = 0
               JOIN tbl_buildings b ON b.building_id = r.building_id
              WHERE rr.faculty_id = ? AND rr.status = 'Approved'
                AND TIMESTAMP(rr.reservation_date, rr.end_time) > NOW()
                AND rr.reservation_date <= DATE_ADD(CURDATE(), INTERVAL " . (int)self::maxAhead() . " DAY)
              ORDER BY rr.reservation_date ASC, rr.start_time ASC
              LIMIT " . (int)$limit
        );
        if (!$stmt) {
            return [];
        }
        $stmt->bind_param('s', $facultyId);
        $stmt->execute();
        $rows = $stmt->get_result()->fetch_all(MYSQLI_ASSOC);
        $stmt->close();
        return array_map(fn($r) => [
            'room_id'  => (int)$r['room_id'],
            'name'     => $r['room_name'],
            'building' => $r['building_name'],
            'start'    => $r['start_at'],
            'end'      => $r['end_at'],
        ], $rows);
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Stock & schedule
    // ═════════════════════════════════════════════════════════════════════════

    /**
     * @return array<string,int> item_name => total stock (shelf + out on loan)
     *
     * One figure per item NAME: the booking system is name-based (a request stores only the equipment
     * name), and the same name can exist once per campus (the sheet sync keeps one row per
     * name + campus). The shelf quantities of those rows are added up, and the units that are out are
     * counted once, so a second campus's row can no longer overwrite the first one's figures.
     */
    public static function totalStockMap(mysqli $conn): array
    {
        $map = [];
        if (self::ensureSchema($conn)) {
            $sql = "SELECT i.item_name, SUM(i.quantity) + COALESCE(MAX(x.out_qty), 0) AS total
                      FROM tbl_inventory i
                      LEFT JOIN (SELECT equipment_name, SUM(borrow_qty) AS out_qty
                                   FROM tbl_requests
                                  WHERE status IN ('Approved','On Loan','Overdue') AND stock_applied = 1
                                  GROUP BY equipment_name) x ON x.equipment_name = i.item_name
                     WHERE i.is_archived = 0
                     GROUP BY i.item_name";
        } else {
            $sql = "SELECT i.item_name, SUM(i.quantity) + COALESCE(MAX(x.out_qty), 0) AS total
                      FROM tbl_inventory i
                      LEFT JOIN (SELECT equipment_name, COUNT(*) AS out_qty
                                   FROM tbl_requests
                                  WHERE status IN ('Approved','On Loan','Overdue')
                                  GROUP BY equipment_name) x ON x.equipment_name = i.item_name
                     WHERE i.is_archived = 0
                     GROUP BY i.item_name";
        }
        $res = $conn->query($sql);
        while ($res && ($row = $res->fetch_assoc())) {
            $map[$row['item_name']] = max(0, (int)$row['total']);
        }
        return $map;
    }

    public static function totalStock(mysqli $conn, string $item): int
    {
        $map = self::totalStockMap($conn);
        return $map[$item] ?? 0;
    }

    /** Units already promised to other approved bookings that overlap [startTs, endTs). */
    public static function occupancy(mysqli $conn, string $item, string $startTs, string $endTs, int $excludeId = 0): int
    {
        $tomorrow = date('Y-m-d 00:00:00', strtotime('+1 day'));
        $stmt = $conn->prepare(
            "SELECT COALESCE(SUM(borrow_qty), 0) AS used
               FROM tbl_requests
              WHERE equipment_name = ? AND id <> ?
                AND (
                      (status IN ('Approved','On Loan')
                        AND TIMESTAMP(borrow_date, COALESCE(borrow_time, '00:00:00')) < ?
                        AND TIMESTAMP(return_date, COALESCE(return_time, '23:59:59')) > ?)
                   OR (status = 'Overdue' AND ? < ?)
                    )"
        );
        if (!$stmt) {
            return 0;
        }
        $stmt->bind_param('sissss', $item, $excludeId, $endTs, $startTs, $startTs, $tomorrow);
        $stmt->execute();
        $used = (int)($stmt->get_result()->fetch_assoc()['used'] ?? 0);
        $stmt->close();
        return $used;
    }

    public static function freeUnits(mysqli $conn, string $item, string $startTs, string $endTs, int $excludeId = 0): int
    {
        $total = self::totalStock($conn, $item);
        return max(0, $total - self::occupancy($conn, $item, $startTs, $endTs, $excludeId));
    }

    /** Current shelf quantity (null when the item does not exist / is archived). */
    public static function shelfQuantity(mysqli $conn, string $item): ?int
    {
        $stmt = $conn->prepare('SELECT quantity FROM tbl_inventory WHERE item_name = ? AND is_archived = 0 LIMIT 1');
        if (!$stmt) {
            return null;
        }
        $stmt->bind_param('s', $item);
        $stmt->execute();
        $row = $stmt->get_result()->fetch_assoc();
        $stmt->close();
        return $row ? (int)$row['quantity'] : null;
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Parsing & validation
    // ═════════════════════════════════════════════════════════════════════════

    /** Allowed booking durations, in hours, for both today and future dates. */
    public static function allowedLengths(string $mode): array
    {
        return self::durations();
    }

    /**
     * The moment a day loan ends: closing time (dayEnd) on the Nth OPEN day, counting the start
     * day as day 1 and skipping Sundays (nobody can take the item back on a Sunday).
     */
    public static function dayLoanEnd(string $startDate, int $days): int
    {
        $d    = $startDate;
        $left = max(1, $days) - 1;
        while ($left > 0) {
            $d = date('Y-m-d', strtotime($d . ' +1 day'));
            if ((int)date('w', strtotime($d)) !== 0) {
                $left--;
            }
        }
        return strtotime($d . ' ' . self::dayEnd() . ':00');
    }

    /**
     * Turns the form values into a booking window (no database access; call loadRules() first).
     *
     * $unit = 'hours' : $length hours from the start time, finishing the same day.
     * $unit = 'days'  : $length open days (1 .. Settings "Longest loan"), returned by closing time
     *                   on the last day.
     *
     * @return array{ok:bool,error?:string,data?:array<string,mixed>}
     */
    public static function window(string $mode, string $date, string $time, int $length, string $unit = 'hours'): array
    {
        $unit = $unit === 'days' ? 'days' : 'hours';

        if (!in_array($mode, ['today', 'future'], true)) {
            return ['ok' => false, 'error' => 'Please choose when you need the equipment.'];
        }
        if (!preg_match('/^([01]\d|2[0-3]):[0-5]\d$/', $time)) {
            return ['ok' => false, 'error' => 'Please choose a start time.'];
        }
        if ($time < self::dayStart() || $time > self::lastStart()) {
            return ['ok' => false, 'error' => 'Start time must be between ' . self::dayStart() . ' and ' . self::lastStart() . '.'];
        }
        if (substr($time, 3, 2) !== '00') {
            return ['ok' => false, 'error' => 'Start times are available on the hour only.'];
        }
        if ($unit === 'hours') {
            if (!in_array($length, self::allowedLengths($mode), true)) {
                return ['ok' => false, 'error' => 'Please choose a duration of ' . self::durationsLabel() . '.'];
            }
        } else {
            $maxDays = self::maxBorrowDays();
            if ($length < 1 || $length > $maxDays) {
                return ['ok' => false, 'error' => 'Equipment can be borrowed for up to ' . $maxDays . ' day' . ($maxDays === 1 ? '' : 's') . '.'];
            }
        }

        $today = date('Y-m-d');
        if ($mode === 'today') {
            if ((int)date('w') === 0) {
                return ['ok' => false, 'error' => 'Borrowing equipment today is unavailable on Sundays. Please choose a later date.'];
            }
            if (date('H:i') > self::lastStart()) {
                return ['ok' => false, 'error' => 'Same-day borrowing is unavailable after ' . self::clock(self::lastStart()) . '. Please choose a later date.'];
            }
            $startDate = $today;
            $startTs   = strtotime($startDate . ' ' . $time . ':00');
            if ($startTs < time() - 10 * 60) {
                return ['ok' => false, 'error' => 'That start time has already passed.'];
            }
        } else {
            if (
                !preg_match('/^(\d{4})-(\d{2})-(\d{2})$/', $date, $dateParts) ||
                !checkdate((int)$dateParts[2], (int)$dateParts[3], (int)$dateParts[1])
            ) {
                return ['ok' => false, 'error' => 'Please choose a borrow date.'];
            }
            $startDate = $date;
            $tomorrow  = date('Y-m-d', strtotime('+1 day'));
            $latest    = date('Y-m-d', strtotime('+' . self::maxAhead() . ' days'));
            if ($startDate < $tomorrow) {
                return ['ok' => false, 'error' => 'Later bookings start tomorrow or after. Use "Today" for same-day use.'];
            }
            if ($startDate > $latest) {
                return ['ok' => false, 'error' => 'You can only book up to ' . self::maxAhead() . ' days ahead (latest start: ' . date('M j, Y', strtotime($latest)) . ').'];
            }
            if ((int)date('w', strtotime($startDate)) === 0) {
                return ['ok' => false, 'error' => 'Equipment borrowing is unavailable on Sundays. Please choose another date.'];
            }
            $startTs = strtotime($startDate . ' ' . $time . ':00');
        }

        if ($unit === 'days') {
            $endTs = self::dayLoanEnd($startDate, $length);
        } else {
            $endTs = $startTs + $length * 3600;
            if ($endTs > strtotime($startDate . ' ' . self::dayEnd() . ':00')) {
                return ['ok' => false, 'error' => ($mode === 'today' ? 'Today bookings' : 'Bookings') . ' must end by ' . self::dayEnd() . '.'];
            }
        }

        return ['ok' => true, 'data' => [
            'mode'        => $mode,
            'unit'        => $unit,
            'length'      => $length,
            'borrow_date' => date('Y-m-d', $startTs),
            'borrow_time' => date('H:i:s', $startTs),
            'return_date' => date('Y-m-d', $endTs),
            'return_time' => date('H:i:s', $endTs),
            'start_ts'    => date('Y-m-d H:i:s', $startTs),
            'end_ts'      => date('Y-m-d H:i:s', $endTs),
            'immediate'   => $mode === 'today' && $startTs <= time() + self::graceMin() * 60,
        ]];
    }

    /**
     * Full server-side validation for one item: window + quantity + stock rules.
     * @return array{ok:bool,error?:string,data?:array<string,mixed>}
     */
    public static function parse(mysqli $conn, array $post, string $item, int $qty): array
    {
        self::loadRules($conn);
        $mode   = (string)($post['booking_mode'] ?? '');
        $length = (int)($post['duration'] ?? 0);
        $unit   = (string)($post['duration_unit'] ?? 'hours');
        $w = self::window($mode, trim((string)($post['borrow_date'] ?? '')), trim((string)($post['start_time'] ?? '')), $length, $unit);
        if (!$w['ok']) {
            return $w;
        }

        $shelf = self::shelfQuantity($conn, $item);
        if ($shelf === null) {
            return ['ok' => false, 'error' => '"' . $item . '" is not available for borrowing.'];
        }

        if ($mode === 'today') {
            if ($shelf < $qty) {
                $available = max(0, $shelf);
                return ['ok' => false, 'error' => '"' . $item . '" only has ' . $available . ' unit(s) available right now.'];
            }
        } else {
            $total = self::totalStock($conn, $item);
            if ($qty < 1) {
                return ['ok' => false, 'error' => 'Quantity must be at least 1.'];
            }
            if ($qty > $total) {
                return ['ok' => false, 'error' => 'Only ' . $total . ' of "' . $item . '" exist in stock.'];
            }
        }

        $w['data']['qty'] = $qty;
        return $w;
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Shared borrowing points: a faculty member + the students they authorize
    // ═════════════════════════════════════════════════════════════════════════
    //
    // The faculty member is always responsible for what their students borrow, so the two share one
    // allowance instead of two separate ones. Each point is a whole thing, never a quantity:
    //
    //   - every DIFFERENT item the faculty borrows costs 1 point. Quantity is free (a class can need 20+),
    //     so 25 projectors is still 1 point; it is limited by stock and, for a same-day request, by the
    //     stock-health rules in request-decision.php;
    //   - every student the faculty authorizes for a day costs 1 point. A student's cart (all the items
    //     that share one batch_id) is ONE student, however many items are in it.
    //
    // Three numbers (Settings → Arbitration) decide how the points can be spent:
    //   max_items_per_borrower  different items the faculty holds at a time        (default 5)
    //   max_student_slots       students the faculty can authorize per day         (default 3)
    //   max_shared_points       items held + students authorized that day, together (default 7)
    // plus max_items_per_student (different items in one student's request, default 2) so a single
    // student cannot take everything.
    //
    // What counts:
    //   items    the faculty's OWN requests that are Waiting, Approved or On Loan and overlap the new time,
    //            plus any Overdue item (it is still out, whatever the date). Returned frees the point.
    //   students requests the students filed with this faculty's code on the same borrow DATE that are
    //            Waiting, Approved, On Loan, Overdue or Returned. A Declined or Cancelled (including a
    //            no-show) request frees its slot; a loan returned early keeps it for that day.
    // Everything is counted in the order it was filed ($beforeId), so the items of one cart are judged one
    // after another and a later one is the one that is refused.

    /** The statuses that keep a student slot in use for its day. */
    private const STUDENT_SLOT_STATUSES = "'Waiting','Approved','On Loan','Overdue','Returned'";

    /** Dates (Y-m-d) the window touches, at most a week of them. @return list<string> */
    private static function windowDates(string $startTs, string $endTs): array
    {
        $from = strtotime(substr($startTs, 0, 10));
        $to   = strtotime(substr(date('Y-m-d H:i:s', max(strtotime($startTs), strtotime($endTs) - 1)), 0, 10));
        $out  = [];
        for ($d = $from; $d !== false && $d <= $to && count($out) < 7; $d = strtotime('+1 day', $d)) {
            $out[] = date('Y-m-d', $d);
        }
        return $out ?: [date('Y-m-d', $from)];
    }

    /**
     * The different items this faculty holds in their OWN requests (not a student's) at the same time as the
     * window: Waiting / Approved / On Loan and overlapping it, plus any Overdue item.
     * @return list<string>
     */
    private static function ownItemsHeld(mysqli $conn, string $facultyId, string $startTs, string $endTs, ?int $beforeId): array
    {
        $sql = "SELECT DISTINCT equipment_name FROM tbl_requests
                 WHERE faculty_id = ?
                   AND COALESCE(submitted_as, 'personal') <> 'student'
                   AND (
                         (status IN ('Waiting','Approved','On Loan')
                           AND TIMESTAMP(borrow_date, COALESCE(borrow_time, '00:00:00')) < ?
                           AND TIMESTAMP(return_date, COALESCE(return_time, '23:59:59')) > ?)
                      OR status = 'Overdue'
                       )" . ($beforeId !== null ? ' AND id < ?' : '');
        $st = $conn->prepare($sql);
        if (!$st) {
            return [];
        }
        if ($beforeId !== null) {
            $st->bind_param('sssi', $facultyId, $endTs, $startTs, $beforeId);
        } else {
            $st->bind_param('sss', $facultyId, $endTs, $startTs);
        }
        $st->execute();
        $out = [];
        $res = $st->get_result();
        while ($res && ($r = $res->fetch_assoc())) {
            $out[] = (string)$r['equipment_name'];
        }
        $st->close();
        return $out;
    }

    /**
     * The student slots used on one day: one key per student request (a cart's items share a batch id and are
     * one slot; a single item without a batch is its own slot).
     * @return list<string>
     */
    private static function studentSlotsOn(mysqli $conn, string $facultyId, string $date, ?int $beforeId): array
    {
        $sql = "SELECT DISTINCT COALESCE(NULLIF(batch_id, ''), CONCAT('r', id)) AS slot
                  FROM tbl_requests
                 WHERE faculty_id = ? AND submitted_as = 'student' AND borrow_date = ?
                   AND status IN (" . self::STUDENT_SLOT_STATUSES . ')'
             . ($beforeId !== null ? ' AND id < ?' : '');
        $st = $conn->prepare($sql);
        if (!$st) {
            return [];
        }
        if ($beforeId !== null) {
            $st->bind_param('ssi', $facultyId, $date, $beforeId);
        } else {
            $st->bind_param('ss', $facultyId, $date);
        }
        $st->execute();
        $out = [];
        $res = $st->get_result();
        while ($res && ($r = $res->fetch_assoc())) {
            $out[] = (string)$r['slot'];
        }
        $st->close();
        return $out;
    }

    /** The different items already in one student's cart (same batch id). @return list<string> */
    private static function studentCartItems(mysqli $conn, string $facultyId, string $batchId, ?int $beforeId): array
    {
        $sql = "SELECT DISTINCT equipment_name FROM tbl_requests
                 WHERE faculty_id = ? AND submitted_as = 'student' AND batch_id = ?
                   AND status IN (" . self::STUDENT_SLOT_STATUSES . ')'
             . ($beforeId !== null ? ' AND id < ?' : '');
        $st = $conn->prepare($sql);
        if (!$st) {
            return [];
        }
        if ($beforeId !== null) {
            $st->bind_param('ssi', $facultyId, $batchId, $beforeId);
        } else {
            $st->bind_param('ss', $facultyId, $batchId);
        }
        $st->execute();
        $out = [];
        $res = $st->get_result();
        while ($res && ($r = $res->fetch_assoc())) {
            $out[] = (string)$r['equipment_name'];
        }
        $st->close();
        return $out;
    }

    /**
     * Would this request go over the faculty member's shared points? Returns the message to show (written for
     * whoever is asking: the faculty member, or the student), or null when it fits.
     *
     * @param bool   $isStudent a student's request (filed with the faculty's code) rather than the faculty's own
     * @param ?int   $beforeId  count only requests filed BEFORE this one (the request being decided passes its own id)
     * @param string $batchId   the student's cart id ('' for a single item or a faculty request)
     * @param list<string> $alsoHeld  items already in the SAME cart that will be filed before this one (the live
     *                          pre-check passes them, so a cart is judged as a whole before it is submitted)
     */
    public static function shareLimitError(
        mysqli $conn,
        string $facultyId,
        string $item,
        bool $isStudent,
        string $startTs,
        string $endTs,
        ?int $beforeId = null,
        string $batchId = '',
        array $alsoHeld = []
    ): ?string {
        self::loadRules($conn);
        $maxOwn   = self::maxItems();
        $maxSlots = self::maxStudentSlots();
        $maxPts   = self::maxSharedPoints();
        $maxStu   = self::maxStudentItems();
        $own      = self::ownItemsHeld($conn, $facultyId, $startTs, $endTs, $beforeId);
        foreach ($alsoHeld as $extra) {
            $extra = trim((string)$extra);
            $known = $extra === '';
            foreach ($own as $held) {
                if (strcasecmp($held, $extra) === 0) {
                    $known = true;
                    break;
                }
            }
            if (!$known) {
                $own[] = $extra;
            }
        }

        if (!$isStudent) {
            // The faculty member's own item. One they already hold at that time adds no variety.
            foreach ($own as $held) {
                if (strcasecmp($held, $item) === 0) {
                    return null;
                }
            }
            $ownAfter = count($own) + 1;
            if ($ownAfter > $maxOwn) {
                $word = $maxOwn === 1 ? 'item' : 'different items';
                return count($own) > 0
                    ? 'You can borrow at most ' . $maxOwn . ' ' . $word . ' at a time, and you already have ' . count($own) . ' booked or requested for that time.'
                    : 'You can borrow at most ' . $maxOwn . ' ' . $word . ' at a time.';
            }
            foreach (self::windowDates($startTs, $endTs) as $day) {
                $students = count(self::studentSlotsOn($conn, $facultyId, $day, $beforeId));
                if ($ownAfter + $students > $maxPts) {
                    return 'Your ' . $maxPts . '-point allowance for ' . date('D, M j', strtotime($day)) . ' would be over: '
                        . $ownAfter . ' item' . ($ownAfter === 1 ? '' : 's') . ' + ' . $students . ' student' . ($students === 1 ? '' : 's')
                        . ' you authorized (each item and each student uses 1 point).';
                }
            }
            return null;
        }

        // A student's request. First: how many different items one student may take.
        if ($batchId !== '') {
            $cart = self::studentCartItems($conn, $facultyId, $batchId, $beforeId);
            foreach ($cart as $held) {
                if (strcasecmp($held, $item) === 0) {
                    return null;
                }
            }
            if (count($cart) + 1 > $maxStu) {
                return 'One student request can include at most ' . $maxStu . ' different item' . ($maxStu === 1 ? '' : 's') . '.';
            }
        }
        // Then: is there still a student slot that day? A cart whose earlier items are already counted is the
        // same student, so it takes no new slot.
        $date  = substr($startTs, 0, 10);
        $slots = self::studentSlotsOn($conn, $facultyId, $date, $beforeId);
        if ($batchId !== '' && in_array($batchId, $slots, true)) {
            return null;
        }
        $label = date('D, M j', strtotime($date));
        if (count($slots) + 1 > $maxSlots) {
            return 'Your faculty has already authorized the most students allowed for ' . $label . ' (' . $maxSlots
                . '). Please choose another date, or ask your faculty.';
        }
        if (count($own) + count($slots) + 1 > $maxPts) {
            return 'Your faculty has used up their borrowing allowance for ' . $label
                . ' (the items they hold plus the students they authorize). Please choose another date, or ask your faculty.';
        }
        return null;
    }

    /**
     * What the faculty member's allowance looks like for a window, for the "points used" line in the Borrow
     * form. $cartNames are the items of the request being filled in (only the ones that are available), so the
     * line shows "held + this request" before anything is submitted.
     *
     * @param list<string> $cartNames
     * @return array{day:string,own_held:int,own_new:int,own_max:int,students:int,students_max:int,points_used:int,points_max:int}
     */
    public static function pointsSummary(mysqli $conn, string $facultyId, string $startTs, string $endTs, array $cartNames = []): array
    {
        self::loadRules($conn);
        $held = self::ownItemsHeld($conn, $facultyId, $startTs, $endTs, null);
        $new  = [];
        foreach ($cartNames as $n) {
            $n = trim((string)$n);
            if ($n === '') {
                continue;
            }
            $known = false;
            foreach (array_merge($held, $new) as $h) {
                if (strcasecmp($h, $n) === 0) {
                    $known = true;
                    break;
                }
            }
            if (!$known) {
                $new[] = $n;
            }
        }
        // The busiest day the window touches decides the student side (a multi-day loan covers several days).
        $worstDay = '';
        $students = 0;
        foreach (self::windowDates($startTs, $endTs) as $day) {
            $s = count(self::studentSlotsOn($conn, $facultyId, $day, null));
            if ($worstDay === '' || $s > $students) {
                $worstDay = $day;
                $students = $s;
            }
        }
        return [
            'day'          => date('D, M j', strtotime($worstDay)),
            'own_held'     => count($held),
            'own_new'      => count($new),
            'own_max'      => self::maxItems(),
            'students'     => $students,
            'students_max' => self::maxStudentSlots(),
            'points_used'  => count($held) + count($new) + $students,
            'points_max'   => self::maxSharedPoints(),
        ];
    }

    /**
     * Would one more student fit under this faculty member on that day and time? Used by the student form to warn
     * BEFORE the student fills in everything. message is '' when there is room, otherwise the same student-facing
     * text the submit would give.
     *
     * @return array{message:string}
     */
    public static function studentSlotStatus(mysqli $conn, string $facultyId, string $startTs, string $endTs): array
    {
        $msg = self::shareLimitError($conn, $facultyId, '', true, $startTs, $endTs, null, 'slot-preview');
        return ['message' => (string)($msg ?? '')];
    }

    /** First start date (on/after $fromDate, within the booking window) where $qty units are free. */
    public static function earliestFreeDate(mysqli $conn, string $item, int $qty, string $time, int $length, string $fromDate, string $unit = 'hours'): ?string
    {
        $latest = date('Y-m-d', strtotime('+' . self::maxAhead() . ' days'));
        for ($d = $fromDate; $d <= $latest; $d = date('Y-m-d', strtotime($d . ' +1 day'))) {
            if ((int)date('w', strtotime($d)) === 0) {
                continue;
            }
            $start = strtotime($d . ' ' . $time . ':00');
            $end   = $unit === 'days' ? self::dayLoanEnd($d, $length) : $start + $length * 3600;
            if (self::freeUnits($conn, $item, date('Y-m-d H:i:s', $start), date('Y-m-d H:i:s', $end)) >= $qty) {
                return $d;
            }
        }
        return null;
    }

    // ═════════════════════════════════════════════════════════════════════════
    // Display helpers
    // ═════════════════════════════════════════════════════════════════════════

    public static function fmtTime(?string $t): string
    {
        if ($t === null || $t === '') {
            return '';
        }
        $ts = strtotime('2000-01-01 ' . $t);
        return $ts ? date('g:i A', $ts) : '';
    }
}
