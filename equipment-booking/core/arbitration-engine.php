<?php

declare(strict_types=1);

/**
 * arbitration-engine.php
 *
 * AI-Driven Request Arbitration Engine for PUPSYNC.
 *
 * Replaces the legacy processAutoApprove() function with a deterministic,
 * rule-based scoring engine that evaluates every new borrow request
 * automatically within the same HTTP request lifecycle.
 *
 * Entry point: ArbitrationEngine::process($conn, $request_id)
 *
 * Decision flow:
 *  1.  Load config from tbl_arbitration_config
 *  2.  Fetch request + borrower data
 *  3.  Pre-flight: overdue block
 *  4.  Pre-flight: duplicate block
 *  5.  Document check (a request letter is optional, so nothing is held for it)
 *  6.  Archived item check
 *  7.  Stock check (quantity = 0 → Declined)
 *  8.  Acquire stock lock (BEGIN + SELECT FOR UPDATE)
 *  9.  FIFO + tie-break scoring (Signatory, Role, Return History, ID)
 *  10. UPDATE tbl_requests.status
 *  11. Decrement tbl_inventory.quantity (if Approved)
 *  12. Cascade-decline remaining Waiting requests (if stock hits 0)
 *  13. INSERT into tbl_arbitration_log
 */

date_default_timezone_set('Asia/Manila');
require_once __DIR__ . '/booking-schedule.php';
require_once __DIR__ . '/../../room-reservation/core/room-rules.php';   // room open days / hours / longest reservation

class ArbitrationEngine
{
    // ── Rule identifier constants ────────────────────────────────────────────

    public const RULE_OVERDUE_BLOCK    = 'rule_overdue_block';
    public const RULE_DUPLICATE_BLOCK  = 'rule_duplicate_block';
    public const RULE_MISSING_DOC_HOLD = 'rule_missing_doc_hold';
    public const RULE_ARCHIVED         = 'rule_archived';
    public const RULE_OUT_OF_STOCK     = 'rule_out_of_stock';
    public const RULE_PAST_DATETIME    = 'rule_past_datetime';
    public const RULE_1_FIFO           = 'rule_1_fifo';
    public const RULE_2_SIGNATORY      = 'rule_2_signatory';
    public const RULE_3_ROLE           = 'rule_3_role';
    public const RULE_4_RETURN_HISTORY = 'rule_4_return_history';
    public const RULE_5_ID_ORDER       = 'rule_5_id_order';
    public const RULE_OVERRIDE         = 'override';
    public const RULE_ERROR            = 'arbitration_error';
    public const RULE_SCHEDULE_CONFLICT = 'rule_schedule_conflict';
    public const RULE_NO_SHOW           = 'rule_no_show';
    public const RULE_ITEM_LIMIT        = 'rule_item_limit';
    public const RULE_LETTER_REQUIRED   = 'rule_letter_required';

    // ── Public entry point ───────────────────────────────────────────────────

    /**
     * Evaluate a single borrow request and write the decision.
     *
     * Called synchronously from faculty-dashboard.php immediately after a
     * new tbl_requests row is inserted (status = 'Waiting').
     *
     * @param mysqli $conn       Active DB connection
     * @param int    $request_id PK of the tbl_requests row to evaluate
     */
    public static function process(mysqli $conn, int $request_id): void
    {
        $transaction_open = false;

        try {
            // ── Step 1: Load config ──────────────────────────────────────────
            $config = self::loadConfig($conn);

            // ── Step 2: Fetch request ────────────────────────────────────────
            $request = self::fetchRequest($conn, $request_id);

            if ($request === null) {
                // Request not found — nothing to process.
                error_log('ArbitrationEngine: fetchRequest returned null for request_id=' . $request_id);
                return;
            }

            // Student requests are decided only by an explicit admin action. Keep this
            // guard in the engine as well as the submission flow so reprocessing cannot approve one.
            if ((string)($request['submitted_as'] ?? '') === 'student') {
                return;
            }

            $faculty_id     = (string)$request['faculty_id'];
            $equipment_name = (string)$request['equipment_name'];

            // ── Step 3: Overdue block check ──────────────────────────────────
            if (($config['rule_overdue_block_enabled'] ?? '0') === '1') {
                if (self::checkOverdueBlock($conn, $faculty_id)) {
                    self::writeDecision(
                        $conn,
                        $request_id,
                        'Declined',
                        self::RULE_OVERDUE_BLOCK,
                        'You have an overdue item. Please return it before borrowing again.'
                    );
                    return;
                }
            }

            // ── Step 4: Duplicate block check ────────────────────────────────
            if (($config['rule_duplicate_block_enabled'] ?? '0') === '1') {
                if (self::checkDuplicateBlock($conn, $faculty_id, $equipment_name, $request_id)) {
                    self::writeDecision(
                        $conn,
                        $request_id,
                        'Declined',
                        self::RULE_DUPLICATE_BLOCK,
                        'You already have an active request for this equipment.'
                    );
                    return;
                }
            }

            // ── Step 5: Missing document check ───────────────────────────────
            $hold_note = self::checkMissingDocument($request, $config);

            if ($hold_note !== null) {
                self::writeDecision(
                    $conn,
                    $request_id,
                    'Waiting',
                    self::RULE_MISSING_DOC_HOLD,
                    $hold_note
                );
                return;
            }

            // ── Step 6: Archived item check ──────────────────────────────────
            // Leave as Waiting — do not approve or decline archived items.
            if (isset($request['is_archived']) && (int)$request['is_archived'] === 1) {
                return;
            }

            // ── Scheduled bookings (Today / Later) are decided against the SCHEDULE ──
            // (units already promised for overlapping times), not the shelf count.
            // Legacy rows (booking_mode NULL) keep the original stock-counter flow below.
            if (
                BookingSchedule::ensureSchema($conn)
                && in_array((string)($request['booking_mode'] ?? ''), ['today', 'future'], true)
            ) {
                self::processScheduled($conn, $request_id, $request);
                return;
            }

            // ── Step 7: Acquire stock lock (opens transaction) ───────────────
            $quantity = self::acquireStockLock($conn, $equipment_name);

            if ($quantity === null) {
                // Could not acquire lock — leave as Waiting (error handling in 2.13).
                error_log('ArbitrationEngine: acquireStockLock returned null for equipment=' . $equipment_name . ' request_id=' . $request_id);
                return;
            }

            $transaction_open = true;

            // ── Step 8: Stock = 0 check ──────────────────────────────────────
            if ($quantity === 0) {
                self::writeDecision(
                    $conn,
                    $request_id,
                    'Declined',
                    self::RULE_OUT_OF_STOCK,
                    'Out of stock – maximum approved requests reached.'
                );
                $conn->commit();
                $transaction_open = false;
                return;
            }

            // ── Step 9: FIFO + tie-break scoring ─────────────────────────────
            $tie_break_window = (int)($config['tie_break_window_seconds'] ?? 5);

            // Fetch all Waiting requests for the same equipment, ordered FIFO.
            $stmt = $conn->prepare(
                "SELECT r.*, u.role
                   FROM tbl_requests r
                   LEFT JOIN tbl_users u ON r.faculty_id = u.faculty_id
                  WHERE r.equipment_name = ?
                    AND r.status = 'Waiting'
                  ORDER BY r.request_date ASC, r.id ASC"
            );

            if ($stmt === false) {
                $conn->rollback();
                $transaction_open = false;
                return;
            }

            $stmt->bind_param('s', $equipment_name);

            if (!$stmt->execute()) {
                $stmt->close();
                $conn->rollback();
                $transaction_open = false;
                return;
            }

            $result            = $stmt->get_result();
            $competing         = [];

            while ($row = $result->fetch_assoc()) {
                $competing[] = $row;
            }

            $stmt->close();

            // Enrich each competing request with has_overdue and priority score.
            foreach ($competing as &$req) {
                $req['has_overdue']      = self::checkOverdueBlock($conn, (string)$req['faculty_id']);
                $doc_path                = (string)($req['document_path'] ?? '');
                $signatory_level         = ($doc_path !== '') ? self::validateDocument($doc_path) : 0;
                $req['_score']           = self::computePriorityScore($req, $config, $signatory_level);
                $req['_signatory_level'] = $signatory_level;
            }
            unset($req);

            // Determine the earliest request_date among all competing requests.
            $earliest_date = !empty($competing) ? strtotime((string)$competing[0]['request_date']) : 0;

            // Sort competing requests by priority:
            // Within the tie-break window: signatory DESC, role DESC, has_overdue ASC, id ASC
            // Outside the tie-break window: pure FIFO (already ordered by request_date ASC, id ASC)
            usort($competing, function (array $a, array $b) use ($earliest_date, $tie_break_window): int {
                $a_time = strtotime((string)$a['request_date']);
                $b_time = strtotime((string)$b['request_date']);

                $a_in_window = ($a_time - $earliest_date) <= $tie_break_window;
                $b_in_window = ($b_time - $earliest_date) <= $tie_break_window;

                // If both are within the tie-break window, apply full scoring.
                if ($a_in_window && $b_in_window) {
                    $sa = $a['_score'];
                    $sb = $b['_score'];

                    // 1. Signatory DESC (higher is better)
                    if ($sa['signatory'] !== $sb['signatory']) {
                        return $sb['signatory'] - $sa['signatory'];
                    }

                    // 2. Role DESC (higher is better)
                    if ($sa['role'] !== $sb['role']) {
                        return $sb['role'] - $sa['role'];
                    }

                    // 3. has_overdue ASC (0 beats 1 — no overdue is better)
                    $a_overdue = $sa['has_overdue'] ? 1 : 0;
                    $b_overdue = $sb['has_overdue'] ? 1 : 0;

                    if ($a_overdue !== $b_overdue) {
                        return $a_overdue - $b_overdue;
                    }

                    // 4. ID ASC (lower id wins — earliest insertion)
                    return $sa['id'] - $sb['id'];
                }

                // If only one is in the window, the one in the window wins.
                if ($a_in_window && !$b_in_window) {
                    return -1;
                }

                if (!$a_in_window && $b_in_window) {
                    return 1;
                }

                // Both outside the window — pure FIFO: earlier date first, then lower id.
                if ($a_time !== $b_time) {
                    return $a_time - $b_time;
                }

                return (int)$a['id'] - (int)$b['id'];
            });

            // The top-ranked request after sorting is the winner.
            $winner = !empty($competing) ? $competing[0] : null;

            // Determine which rule was applied.
            $applied_rule = self::RULE_1_FIFO;

            if ($winner !== null && count($competing) > 1) {
                $second      = $competing[1];
                $w_time      = strtotime((string)$winner['request_date']);
                $s_time      = strtotime((string)$second['request_date']);
                $in_window   = abs($w_time - $s_time) <= $tie_break_window;

                if ($in_window) {
                    $ws = $winner['_score'];
                    $ss = $second['_score'];

                    if ($ws['signatory'] !== $ss['signatory']) {
                        $applied_rule = self::RULE_2_SIGNATORY;
                    } elseif ($ws['role'] !== $ss['role']) {
                        $applied_rule = self::RULE_3_ROLE;
                    } elseif (($ws['has_overdue'] ? 1 : 0) !== ($ss['has_overdue'] ? 1 : 0)) {
                        $applied_rule = self::RULE_4_RETURN_HISTORY;
                    } else {
                        $applied_rule = self::RULE_5_ID_ORDER;
                    }
                }
            }

            // ── Step 10: Write decision ──────────────────────────────────────
            // Only approve if the current request is the winner.
            $current_is_winner = ($winner !== null && (int)$winner['id'] === $request_id);

            if ($current_is_winner) {
                // Approve this request.
                self::writeDecision(
                    $conn,
                    $request_id,
                    'Approved',
                    $applied_rule,
                    'Request approved via FIFO priority scoring.'
                );

                // Decrement inventory.
                $upd = $conn->prepare(
                    'UPDATE tbl_inventory SET quantity = quantity - 1 WHERE item_name = ?'
                );

                if ($upd === false) {
                    $conn->rollback();
                    $transaction_open = false;
                    return;
                }

                $upd->bind_param('s', $equipment_name);

                if (!$upd->execute()) {
                    $upd->close();
                    $conn->rollback();
                    $transaction_open = false;
                    return;
                }

                $upd->close();

                // Check new quantity — cascade-decline if stock hits 0.
                $qty_stmt = $conn->prepare(
                    'SELECT quantity FROM tbl_inventory WHERE item_name = ?'
                );

                if ($qty_stmt !== false) {
                    $qty_stmt->bind_param('s', $equipment_name);
                    $qty_stmt->execute();
                    $qty_result  = $qty_stmt->get_result();
                    $qty_row     = $qty_result->fetch_assoc();
                    $qty_stmt->close();

                    if ($qty_row !== null && (int)$qty_row['quantity'] === 0) {
                        self::cascadeDecline(
                            $conn,
                            $equipment_name,
                            'Out of stock – maximum approved requests reached.'
                        );
                    }
                }
            }
            // If the current request is not the winner, it stays Waiting
            // (the winner will be processed when its own process() call runs).

            $conn->commit();
            $transaction_open = false;
        } catch (\Throwable $e) {
            if ($transaction_open) {
                $conn->rollback();
            }

            // Requirement 2.5: Leave status as Waiting (do NOT update tbl_requests.status).
            // Log the error to PHP's error log.
            error_log(
                'ArbitrationEngine::process — unexpected error for request_id='
                    . $request_id . ': ' . $e->getMessage()
            );

            // Insert an arbitration_error entry into tbl_arbitration_log.
            // Wrapped in its own try/catch so a logging failure doesn't cause further issues.
            try {
                // Fetch borrower info using $conn->query() + real_escape_string()
                // to avoid prepared-statement issues when the connection may be in a bad state.
                $safe_id       = $conn->real_escape_string((string)$request_id);
                $log_result    = $conn->query(
                    "SELECT r.faculty_id, r.equipment_name, u.fullname AS borrower_name
                       FROM tbl_requests r
                       LEFT JOIN tbl_users u ON r.faculty_id = u.faculty_id
                      WHERE r.id = {$safe_id}
                      LIMIT 1"
                );

                $borrower_id   = '';
                $borrower_name = '';
                $equipment     = '';

                if ($log_result !== false) {
                    $log_row = $log_result->fetch_assoc();

                    if ($log_row !== null && $log_row !== false) {
                        $borrower_id   = (string)($log_row['faculty_id']    ?? '');
                        $borrower_name = (string)($log_row['borrower_name'] ?? '');
                        $equipment     = (string)($log_row['equipment_name'] ?? '');
                    }

                    $log_result->free();
                }

                $safe_request_id   = $conn->real_escape_string((string)$request_id);
                $safe_borrower_id  = $conn->real_escape_string($borrower_id);
                $safe_borrower_name = $conn->real_escape_string($borrower_name);
                $safe_equipment    = $conn->real_escape_string($equipment);
                $safe_decision     = 'Error';
                $safe_rule         = $conn->real_escape_string(self::RULE_ERROR);
                $safe_reason       = $conn->real_escape_string(
                    'Arbitration error – please contact the administrator.'
                );

                $conn->query(
                    "INSERT IGNORE INTO tbl_arbitration_log
                       (request_id, borrower_id, borrower_name, equipment_name,
                        decision, rule_applied, reason, override_by, override_reason, created_at)
                     VALUES
                       ('{$safe_request_id}', '{$safe_borrower_id}', '{$safe_borrower_name}',
                        '{$safe_equipment}', '{$safe_decision}', '{$safe_rule}',
                        '{$safe_reason}', NULL, NULL, NOW())"
                );
            } catch (\Throwable $log_e) {
                // Silently swallow — a logging failure must not propagate.
                error_log(
                    'ArbitrationEngine::process — failed to write error log for request_id='
                        . $request_id . ': ' . $log_e->getMessage()
                );
            }
        }
    }

    // ── Private helper methods (stubs) ───────────────────────────────────────

    /**
     * The checks that apply to EVERY equipment borrow request, whichever way it was submitted
     * (single item, cart, student with a faculty code, item code) and whether it is for today or a
     * later date. request-decision.php runs this first so the rules are identical everywhere.
     *
     *   - overdue block      (only when rule_overdue_block_enabled = 1)
     *   - duplicate block    (only when rule_duplicate_block_enabled = 1)
     *   - archived item      always: an archived item cannot be borrowed
     *   - shared points      (Settings → Arbitration): the faculty's different items + the students they authorize
     *                        share one allowance (see BookingSchedule::shareLimitError); requests are counted
     *                        in the order they were filed, so a cart's later items are the ones refused
     *   - request letter     (only when rule_missing_doc_block_enabled = 1): a faculty member's own
     *                        later-date request must carry a letter
     *
     * @return array{rule:string, reason:string}|null  null = nothing blocks it
     */
    public static function preflight(mysqli $conn, int $request_id): ?array
    {
        $config  = self::loadConfig($conn);
        $request = self::fetchRequest($conn, $request_id);
        if ($request === null) {
            return null;
        }
        $faculty_id     = (string)$request['faculty_id'];
        $equipment_name = (string)$request['equipment_name'];

        if (($config['rule_overdue_block_enabled'] ?? '0') === '1' && self::checkOverdueBlock($conn, $faculty_id)) {
            return ['rule' => self::RULE_OVERDUE_BLOCK, 'reason' => 'You have an overdue item. Please return it before borrowing again.'];
        }
        if (($config['rule_duplicate_block_enabled'] ?? '0') === '1'
            && self::checkDuplicateBlock($conn, $faculty_id, $equipment_name, $request_id)) {
            return ['rule' => self::RULE_DUPLICATE_BLOCK, 'reason' => 'You already have an active request for this equipment.'];
        }
        if (isset($request['is_archived']) && (int)$request['is_archived'] === 1) {
            return ['rule' => self::RULE_ARCHIVED, 'reason' => 'This item is no longer available for borrowing.'];
        }

        // ── Settings → Arbitration rules (live values through BookingSchedule) ──
        BookingSchedule::loadRules($conn);
        $start = (string)$request['borrow_date'] . ' ' . ((string)($request['borrow_time'] ?? '') ?: '00:00:00');
        $end   = (string)$request['return_date'] . ' ' . ((string)($request['return_time'] ?? '') ?: '23:59:59');
        $limit = BookingSchedule::shareLimitError(
            $conn,
            $faculty_id,
            $equipment_name,
            (string)($request['submitted_as'] ?? 'personal') === 'student',
            $start,
            $end,
            $request_id,
            trim((string)($request['batch_id'] ?? ''))
        );
        if ($limit !== null) {
            return ['rule' => self::RULE_ITEM_LIMIT, 'reason' => $limit];
        }
        if (($config['rule_missing_doc_block_enabled'] ?? '0') === '1'
            && (string)($request['booking_mode'] ?? '') === 'future'
            && (string)($request['submitted_as'] ?? 'personal') === 'personal'
            && trim((string)($request['document_path'] ?? '')) === '') {
            return ['rule' => self::RULE_LETTER_REQUIRED, 'reason' => 'A request letter is required for later-date requests. Please attach one.'];
        }
        return null;
    }

    /** Write a decision (status + rule + reason + arbitration log row) for a request. */
    public static function record(mysqli $conn, int $request_id, string $status, string $rule, string $reason): void
    {
        self::writeDecision($conn, $request_id, $status, $rule, $reason);
    }

    /**
     * Read all rows from tbl_arbitration_config into a key→value map.
     *
     * @param  mysqli $conn Active DB connection
     * @return array<string, string> Map of config_key → config_value
     */
    private static function loadConfig(mysqli $conn): array
    {
        $config = [];

        $result = $conn->query(
            'SELECT config_key, config_value FROM tbl_arbitration_config'
        );

        if ($result === false) {
            return $config;
        }

        while ($row = $result->fetch_assoc()) {
            $config[$row['config_key']] = $row['config_value'];
        }

        $result->free();

        return $config;
    }

    /**
     * Fetch the full request row joined with tbl_users.role.
     *
     * @param  mysqli   $conn Active DB connection
     * @param  int      $id   PK of the tbl_requests row
     * @return array<string, mixed>|null  Row data, or null if not found
     */
    private static function fetchRequest(mysqli $conn, int $id): ?array
    {
        $stmt = $conn->prepare(
            // tbl_requests.* includes submitted_as (added by the dual-borrowing-mode migration);
            // NULL for legacy rows — used by computePriorityScore() and checkMissingDocument().
            'SELECT tbl_requests.*, tbl_users.role,
                    tbl_inventory.is_archived,
                    tbl_inventory.quantity
             FROM tbl_requests
             LEFT JOIN tbl_users
                    ON tbl_requests.faculty_id = tbl_users.faculty_id
             LEFT JOIN tbl_inventory
                    ON tbl_requests.equipment_name = tbl_inventory.item_name
             WHERE tbl_requests.id = ?'
        );

        if ($stmt === false) {
            return null;
        }

        $stmt->bind_param('i', $id);
        $stmt->execute();
        $result = $stmt->get_result();
        $row    = $result->fetch_assoc();
        $stmt->close();

        return $row !== false ? $row : null;
    }

    /**
     * Return true if the borrower has one or more unresolved Overdue records.
     *
     * @param  mysqli $conn       Active DB connection
     * @param  string $faculty_id Borrower's faculty_id
     * @return bool
     */
    private static function checkOverdueBlock(mysqli $conn, string $faculty_id): bool
    {
        $stmt = $conn->prepare(
            'SELECT 1 FROM tbl_requests
              WHERE faculty_id = ? AND status = \'Overdue\'
              LIMIT 1'
        );

        if ($stmt === false) {
            return false;
        }

        $stmt->bind_param('s', $faculty_id);

        if (!$stmt->execute()) {
            $stmt->close();
            return false;
        }

        $stmt->store_result();
        $has_overdue = $stmt->num_rows > 0;
        $stmt->close();

        return $has_overdue;
    }

    /**
     * Return true if the borrower already has an Approved or Waiting request
     * for the same equipment_name.
     *
     * @param  mysqli $conn           Active DB connection
     * @param  string $faculty_id     Borrower's faculty_id
     * @param  string $equipment_name Name of the requested item
     * @return bool
     */
    private static function checkDuplicateBlock(
        mysqli $conn,
        string $faculty_id,
        string $equipment_name,
        int $request_id
    ): bool {
        $stmt = $conn->prepare(
            "SELECT 1 FROM tbl_requests
                WHERE faculty_id = ?
                    AND equipment_name = ?
                    AND status IN ('Approved', 'On Loan', 'Waiting')
                    AND id != ?
                LIMIT 1"
        );

        if ($stmt === false) {
            return false;
        }

        $stmt->bind_param('ssi', $faculty_id, $equipment_name, $request_id);

        if (!$stmt->execute()) {
            $stmt->close();
            return false;
        }

        $stmt->store_result();
        $has_duplicate = $stmt->num_rows > 0;
        $stmt->close();

        return $has_duplicate;
    }

    /**
     * Return a hold-note string if a document is required but absent,
     * or null if no document hold applies (a request letter is never required).
     *
     * @param  array<string, mixed> $request Full request row (includes borrower role)
     * @param  array<string, string> $config  Loaded arbitration config map
     * @return string|null  Hold note, or null if no hold required
     */
    private static function checkMissingDocument(array $request, array $config): ?string
    {
        // A missing letter never puts a request on hold. The "Require a request letter" setting
        // (rule_missing_doc_block_enabled) is applied at submit time instead, in preflight(): a
        // faculty member's own later-date request without a letter is declined there.
        return null;
    }

    /**
     * Parse the uploaded file at $document_path and return the Signatory_Level.
     *
     * Signatory levels:
     *   3 — Director signature found
     *   2 — Department Head / Dept. Head signature found
     *   0 — No match, no file, or image file (no OCR)
     *
     * @param  string $document_path Path to the uploaded file (relative to project root)
     * @return int  0, 2, or 3
     */
    private static function validateDocument(string $document_path): int
    {
        // Step 1: Reject empty path immediately.
        if ($document_path === '') {
            return 0;
        }

        // Step 2: Build absolute path (document_path is relative to project root).
        $absolute_path = __DIR__ . '/../../' . $document_path;

        if (!file_exists($absolute_path)) {
            return 0;
        }

        // Step 3: Detect MIME type from actual file bytes.
        $finfo     = finfo_open(FILEINFO_MIME_TYPE);
        $mime_type = finfo_file($finfo, $absolute_path);
        finfo_close($finfo);

        // Step 4: Images — no OCR capability, return 0 immediately.
        if (in_array($mime_type, ['image/jpeg', 'image/png', 'image/webp'], true)) {
            return 0;
        }

        // Step 5: PDF — keyword-match on raw bytes.
        if ($mime_type === 'application/pdf') {
            $contents = file_get_contents($absolute_path);

            if ($contents === false) {
                return 0;
            }

            // Director takes highest priority (Signatory_Level 3).
            if (stripos($contents, 'Director') !== false) {
                return 3;
            }

            // Department Head / Dept. Head → Signatory_Level 2.
            if (
                stripos($contents, 'Department Head') !== false
                || stripos($contents, 'Dept. Head') !== false
            ) {
                return 2;
            }

            // No matching keyword found.
            return 0;
        }

        // Step 6: Any other file type — unsupported, return 0.
        return 0;
    }

    // ── Priority tie-break for the review-window settlers ─────────────────────
    // The equipment buffer (request-buffer.php) and the room buffer (room-buffer.php) decide requests one by
    // one when their review window ends, which used to be strictly first-come-first-served. These helpers
    // apply the same rule as the arbitration above: requests filed within tie_break_window_seconds of each
    // other are ranked by Signatory, then Role weight (including the Priority faculty picked in
    // Settings -> Arbitration), then overdue history; everything else stays first-come-first-served.

    /** Seconds within which two requests count as filed "at the same time". */
    public static function tieWindow(mysqli $conn): int
    {
        return max(0, (int)(self::loadConfig($conn)['tie_break_window_seconds'] ?? 5));
    }

    /**
     * @param  array<string, mixed>  $row    needs id, faculty_id; uses submitted_as, role, document_path when present
     * @param  array<string, string> $config
     * @return array{signatory: int, role: int, has_overdue: bool, id: int}
     */
    private static function tieRank(mysqli $conn, array $row, array $config): array
    {
        $row['has_overdue'] = self::checkOverdueBlock($conn, (string)($row['faculty_id'] ?? ''));
        $doc = (string)($row['document_path'] ?? '');
        return self::computePriorityScore($row, $config, $doc !== '' ? self::validateDocument($doc) : 0);
    }

    /** Negative when $a ranks better than $b. $useId = false compares only the three rules, never the id. */
    private static function tieCompare(array $a, array $b, bool $useId = true): int
    {
        if ($a['signatory'] !== $b['signatory']) {
            return $b['signatory'] - $a['signatory'];
        }
        if ($a['role'] !== $b['role']) {
            return $b['role'] - $a['role'];
        }
        $ao = $a['has_overdue'] ? 1 : 0;
        $bo = $b['has_overdue'] ? 1 : 0;
        if ($ao !== $bo) {
            return $ao - $bo;
        }
        return $useId ? $a['id'] - $b['id'] : 0;
    }

    /**
     * Puts rows that were filed within the tie-break window of each other in priority order.
     * Rows must already be in first-come-first-served order and carry request_date.
     *
     * @param  array<int, array<string, mixed>> $rows
     * @return array<int, array<string, mixed>>
     */
    public static function tieSort(mysqli $conn, array $rows): array
    {
        if (count($rows) < 2) {
            return $rows;
        }
        $config  = self::loadConfig($conn);
        $window  = max(0, (int)($config['tie_break_window_seconds'] ?? 5));
        $out     = [];
        $cluster = [];
        $start   = 0;
        $flush = static function () use (&$out, &$cluster, $conn, $config): void {
            if (count($cluster) > 1) {
                foreach ($cluster as $i => $c) {
                    $cluster[$i]['_rank'] = self::tieRank($conn, $c, $config);
                }
                usort($cluster, static fn (array $a, array $b): int => self::tieCompare($a['_rank'], $b['_rank']));
            }
            foreach ($cluster as $c) {
                unset($c['_rank']);
                $out[] = $c;
            }
            $cluster = [];
        };
        foreach ($rows as $r) {
            $t = strtotime((string)$r['request_date']);
            if ($cluster && ($t - $start) > $window) {
                $flush();
            }
            if (!$cluster) {
                $start = $t;
            }
            $cluster[] = $r;
        }
        $flush();
        return $out;
    }

    /**
     * True when one of $others (requests still inside their review window) was filed within the tie-break
     * window of $row AND beats it on Signatory, Role weight or overdue history. The settler then leaves $row
     * for its next pass, a few seconds later, so the higher-ranked request is decided first.
     *
     * @param array<string, mixed>             $row
     * @param array<int, array<string, mixed>> $others
     */
    public static function outrankedBy(mysqli $conn, array $row, array $others): bool
    {
        if (!$others) {
            return false;
        }
        $config = self::loadConfig($conn);
        $window = max(0, (int)($config['tie_break_window_seconds'] ?? 5));
        $t      = strtotime((string)$row['request_date']);
        $mine   = null;
        foreach ($others as $o) {
            if (abs(strtotime((string)$o['request_date']) - $t) > $window) {
                continue;
            }
            $mine ??= self::tieRank($conn, $row, $config);
            if (self::tieCompare(self::tieRank($conn, $o, $config), $mine, false) < 0) {
                return true;
            }
        }
        return false;
    }

    /**
     * Compute the priority score tuple for a request.
     *
     * @param  array<string, mixed>  $request         Full request row
     * @param  array<string, string> $config           Loaded arbitration config map
     * @param  int                   $signatory_level  Result of validateDocument()
     * @return array{signatory: int, role: int, has_overdue: bool, id: int}
     */
    private static function computePriorityScore(
        array $request,
        array $config,
        int $signatory_level
    ): array {
        // ── Signatory: pass through the validated document level (0, 2, or 3) ──
        $signatory = $signatory_level;

        // ── Role_Priority: map borrower role to a numeric rank ────────────────
        //
        // Primary path: use submitted_as when it is present (non-NULL).
        // Fallback path: use the legacy u.role switch for Legacy_Request rows
        // (submitted_as = NULL) so their behaviour is entirely unchanged.
        //
        // Weights come from Settings → Arbitration → Role weights:
        //   Priority            the faculty the Super Admin marked (up to 10, setting priority_faculty),
        //                       whichever way their request came in
        //   Regular faculty     a faculty member's own request
        //   Student representative  a request a student filed with a faculty code
        // "Priority" replaces the old Director weight (role_priority_director is still read as its fallback).
        $w_student  = (int)($config['role_priority_student'] ?? 1);
        $w_faculty  = (int)($config['role_priority_faculty'] ?? 2);
        $w_priority = (int)($config['role_priority_priority'] ?? ($config['role_priority_director'] ?? 4));
        $priority_ids = array_filter(array_map('trim', explode(',', (string)($config['priority_faculty'] ?? ''))), 'strlen');
        $req_faculty  = trim((string)($request['faculty_id'] ?? ''));

        $submitted_as = isset($request['submitted_as']) ? (string)$request['submitted_as'] : null;

        if ($req_faculty !== '' && in_array($req_faculty, $priority_ids, true)) {
            $role = $w_priority;
        } elseif ($submitted_as !== null) {
            // submitted_as-first branch (Requirements 6.1, 6.2, 6.4, 6.6)
            if ($submitted_as === 'personal') {
                $role = $w_faculty;
            } elseif ($submitted_as === 'student') {
                $role = $w_student;
            } else {
                // Unknown value — treat as personal and log for investigation.
                $role = $w_faculty;
                error_log('ArbitrationEngine: unknown submitted_as value: ' . $submitted_as . ' for request_id=' . $request['id']);
            }
        } else {
            // Legacy fallback: u.role switch (Requirement 6.3 — NULL submitted_as rows
            // must produce the same decision as before this feature shipped).
            $role_name = $request['role'] ?? null;

            switch ($role_name) {
                case 'Director':
                    $role = $w_priority;
                    break;
                case 'Regular Faculty':
                    $role = $w_faculty;
                    break;
                case 'Student Representative':
                    $role = $w_student;
                    break;
                default:
                    $role = 1; // lowest priority for any unknown/null role
                    break;
            }
        }

        // ── has_overdue: use pre-populated flag from the request array ─────────
        // The caller is responsible for setting $request['has_overdue'] when
        // building the competing-requests list (e.g. via checkOverdueBlock()).
        $has_overdue = (bool)($request['has_overdue'] ?? false);

        // ── id: tie-break of last resort — lower id wins ──────────────────────
        $id = (int)$request['id'];

        return [
            'signatory'   => $signatory,
            'role'        => $role,
            'has_overdue' => $has_overdue,
            'id'          => $id,
        ];
    }

    /**
     * Begin a transaction and acquire a SELECT FOR UPDATE lock on the
     * inventory row for $equipment_name.
     *
     * Returns the current quantity on success, or null if the lock could
     * not be acquired or the item does not exist.
     *
     * @param  mysqli $conn           Active DB connection
     * @param  string $equipment_name Name of the item to lock
     * @return int|null  Current quantity, or null on error
     */
    private static function acquireStockLock(mysqli $conn, string $equipment_name): ?int
    {
        $equipment_name = trim($equipment_name);
        // Step 1: Begin the transaction. Caller is responsible for COMMIT/ROLLBACK.
        if (!$conn->begin_transaction()) {
            return null;
        }

        // Step 2: Prepare the SELECT FOR UPDATE statement to lock the inventory row.
        $stmt = $conn->prepare(
            'SELECT quantity FROM tbl_inventory WHERE item_name = ? FOR UPDATE'
        );

        if ($stmt === false) {
            $conn->rollback();
            return null;
        }

        // Step 3: Bind, execute, and fetch the result.
        $stmt->bind_param('s', $equipment_name);

        if (!$stmt->execute()) {
            $stmt->close();
            $conn->rollback();
            return null;
        }

        $result   = $stmt->get_result();
        $row      = $result->fetch_assoc();
        $stmt->close();

        // Step 4: Return null if the item does not exist in tbl_inventory.
        if ($row === null || $row === false) {
            $conn->rollback();
            return null;
        }

        // Step 5: Return the current quantity as an integer.
        // NOTE: Transaction remains open — caller (process()) must COMMIT or ROLLBACK.
        return (int)$row['quantity'];
    }

    /**
     * Write the arbitration decision:
     *   - UPDATE tbl_requests SET status, arbitration_rule, reason
     *   - INSERT into tbl_arbitration_log
     *
     * @param  mysqli  $conn       Active DB connection
     * @param  int     $request_id PK of the tbl_requests row
     * @param  string  $status     'Approved', 'Declined', or 'Waiting'
     * @param  string  $rule       Rule identifier constant (e.g. self::RULE_1_FIFO)
     * @param  string  $reason     Human-readable reason string
     */
    private static function writeDecision(
        mysqli $conn,
        int $request_id,
        string $status,
        string $rule,
        string $reason
    ): void {
        // ── Step 1: UPDATE tbl_requests ──────────────────────────────────────
        $stmt = $conn->prepare(
            'UPDATE tbl_requests SET status = ?, arbitration_rule = ?, reason = ? WHERE id = ?'
        );

        if ($stmt === false) {
            error_log(
                "ArbitrationEngine::writeDecision — prepare UPDATE failed for request_id={$request_id}: "
                    . $conn->error
            );
            return;
        }

        $stmt->bind_param('sssi', $status, $rule, $reason, $request_id);

        if (!$stmt->execute()) {
            error_log(
                "ArbitrationEngine::writeDecision — execute UPDATE failed for request_id={$request_id}: "
                    . $stmt->error
            );
            $stmt->close();
            return;
        }

        $stmt->close();

        // ── Step 2: Fetch request data needed for the log ────────────────────
        // Join tbl_requests with tbl_users to get borrower_id, borrower_name,
        // and equipment_name. tbl_users.fullname is the name column.
        $stmt = $conn->prepare(
            'SELECT r.faculty_id, r.equipment_name, u.fullname AS borrower_name
               FROM tbl_requests r
               LEFT JOIN tbl_users u ON r.faculty_id = u.faculty_id
              WHERE r.id = ?'
        );

        if ($stmt === false) {
            error_log(
                "ArbitrationEngine::writeDecision — prepare SELECT failed for request_id={$request_id}: "
                    . $conn->error
            );
            return;
        }

        $stmt->bind_param('i', $request_id);

        if (!$stmt->execute()) {
            error_log(
                "ArbitrationEngine::writeDecision — execute SELECT failed for request_id={$request_id}: "
                    . $stmt->error
            );
            $stmt->close();
            return;
        }

        $result = $stmt->get_result();
        $row    = $result->fetch_assoc();
        $stmt->close();

        if ($row === null || $row === false) {
            error_log(
                "ArbitrationEngine::writeDecision — request row not found for request_id={$request_id}"
            );
            return;
        }

        $borrower_id   = (string)$row['faculty_id'];
        $borrower_name = (string)($row['borrower_name'] ?? '');
        $equipment     = (string)$row['equipment_name'];

        // ── Step 3: INSERT into tbl_arbitration_log ──────────────────────────
        // Use INSERT IGNORE so a duplicate request_id (re-evaluation) doesn't
        // throw a fatal exception — the status UPDATE above already recorded
        // the new decision on tbl_requests.
        $stmt = $conn->prepare(
            'INSERT INTO tbl_arbitration_log
            (request_id, borrower_id, borrower_name, equipment_name,
                decision, rule_applied, reason, override_by, override_reason, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NOW())
            ON DUPLICATE KEY UPDATE
            decision = VALUES(decision),
            rule_applied = VALUES(rule_applied),
            reason = VALUES(reason),
            created_at = NOW()'
        );

        if ($stmt === false) {
            error_log(
                "ArbitrationEngine::writeDecision — prepare INSERT log failed for request_id={$request_id}: "
                    . $conn->error
            );
            return;
        }

        $stmt->bind_param(
            'issssss',
            $request_id,
            $borrower_id,
            $borrower_name,
            $equipment,
            $status,
            $rule,
            $reason
        );

        if (!$stmt->execute()) {
            error_log(
                "ArbitrationEngine::writeDecision — execute INSERT log failed for request_id={$request_id}: "
                    . $stmt->error
            );
        }

        $stmt->close();
    }

    /**
     * Decide a Today / Later booking.
     *
     *  - Later: approved when enough of the item's TOTAL stock is free for the whole
     *    window. The shelf count is irrelevant (it will change before the booking
     *    starts), so an item that is out right now can still be booked ahead.
     *  - Today: same schedule check, plus at least one unit must be on the shelf now.
     *  - Approval does NOT touch the shelf unless the booking starts right now; later
     *    bookings take their units off the shelf when they start (BookingSchedule::tick).
     */
    private static function processScheduled(mysqli $conn, int $request_id, array $request): void
    {
        $item    = (string)$request['equipment_name'];
        $qty     = max(1, (int)($request['borrow_qty'] ?? 1));
        $mode    = (string)$request['booking_mode'];
        $startTs = $request['borrow_date'] . ' ' . (!empty($request['borrow_time']) ? $request['borrow_time'] : '00:00:00');
        $endTs   = $request['return_date'] . ' ' . (!empty($request['return_time']) ? $request['return_time'] : '23:59:59');

        $shelf = self::acquireStockLock($conn, $item);   // opens the transaction + locks the inventory row
        if ($shelf === null) {
            error_log('ArbitrationEngine: acquireStockLock returned null for equipment=' . $item . ' request_id=' . $request_id);
            return;
        }

        try {
            $total     = BookingSchedule::totalStock($conn, $item);
            $occupied  = BookingSchedule::occupancy($conn, $item, $startTs, $endTs, $request_id);
            $free      = $total - $occupied;
            $immediate = ($mode === 'today')
                && strtotime($startTs) <= time() + BookingSchedule::graceMin() * 60;

            if ($mode === 'today' && $shelf < 1) {
                self::writeDecision(
                    $conn,
                    $request_id,
                    'Declined',
                    self::RULE_OUT_OF_STOCK,
                    'Out right now – book it for a later date instead.'
                );
                $conn->commit();
                return;
            }

            if ($free < $qty) {
                $why = $free <= 0
                    ? 'Already fully booked for the requested schedule.'
                    : 'Only ' . $free . ' unit(s) are free for the requested schedule (' . $qty . ' requested).';
                self::writeDecision($conn, $request_id, 'Declined', self::RULE_SCHEDULE_CONFLICT, $why);
                $conn->commit();
                return;
            }

            self::writeDecision(
                $conn,
                $request_id,
                'Approved',
                self::RULE_1_FIFO,
                'Approved: the equipment is free for the requested schedule.'
            );

            if ($immediate) {
                $dec = $conn->prepare('UPDATE tbl_inventory SET quantity = quantity - ? WHERE item_name = ? AND quantity >= ?');
                if ($dec === false) {
                    throw new \RuntimeException('prepare inventory decrement failed');
                }
                $dec->bind_param('isi', $qty, $item, $qty);
                $dec->execute();
                $dec->close();

                $mark = $conn->prepare('UPDATE tbl_requests SET stock_applied = 1 WHERE id = ?');
                if ($mark) {
                    $mark->bind_param('i', $request_id);
                    $mark->execute();
                    $mark->close();
                }
            }

            $conn->commit();
        } catch (\Throwable $e) {
            $conn->rollback();
            throw $e;
        }
    }

    /**
     * Decline all remaining Waiting requests for $equipment_name with $reason.
     *
     * Called after an approval causes stock to reach 0.
     *
     * @param  mysqli $conn           Active DB connection
     * @param  string $equipment_name Name of the now-out-of-stock item
     * @param  string $reason         Decline reason string
     */
    private static function cascadeDecline(
        mysqli $conn,
        string $equipment_name,
        string $reason
    ): void {
        // Step 1: Fetch all Waiting request IDs for this equipment.
        // Join tbl_users so writeDecision() can pull borrower info from the log.
        // Scheduled (Today / Later) bookings are decided on their own schedule and
        // must never be swept up by a shelf count that reaches 0.
        $only_legacy = BookingSchedule::ensureSchema($conn)
            ? " AND (tbl_requests.booking_mode IS NULL OR tbl_requests.booking_mode = '')"
            : '';
        $stmt = $conn->prepare(
            "SELECT tbl_requests.id
               FROM tbl_requests
               LEFT JOIN tbl_users
                      ON tbl_requests.faculty_id = tbl_users.faculty_id
              WHERE tbl_requests.equipment_name = ?
                AND tbl_requests.status = 'Waiting'" . $only_legacy
        );

        if ($stmt === false) {
            error_log(
                "ArbitrationEngine::cascadeDecline — prepare failed for equipment='{$equipment_name}': "
                    . $conn->error
            );
            return;
        }

        $stmt->bind_param('s', $equipment_name);

        if (!$stmt->execute()) {
            error_log(
                "ArbitrationEngine::cascadeDecline — execute failed for equipment='{$equipment_name}': "
                    . $stmt->error
            );
            $stmt->close();
            return;
        }

        $result = $stmt->get_result();
        $ids    = [];

        while ($row = $result->fetch_assoc()) {
            $ids[] = (int)$row['id'];
        }

        $stmt->close();

        // Step 2: Decline each Waiting request individually.
        foreach ($ids as $id) {
            self::writeDecision(
                $conn,
                $id,
                'Declined',
                self::RULE_OUT_OF_STOCK,
                $reason
            );
        }
    }

    // ════════════════════════════════════════════════════════════════════════
    // ROOM RESERVATION ARBITRATION
    // Same engine, different entry point. Reuses all private helpers above.
    // No inventory to decrement — conflict is determined by time overlap.
    // ════════════════════════════════════════════════════════════════════════

    /**
     * Evaluate a single room reservation and write the decision.
     *
     * Called synchronously after a new tbl_room_reservations row is inserted
     * (status defaults to 'Approved' — this method may flip it to 'Declined').
     *
     * Decision flow:
     *  1.  Load config
     *  2.  Fetch reservation + room + borrower data
     *  3.  Pre-flight: overdue block (checks tbl_requests for equipment overdue)
     *  4.  Pre-flight: room status check (Maintenance / Not Bookable → Declined)
     *  5.  Document check (a request letter is optional, so nothing is declined for it)
     *  6.  Time conflict check + FIFO/priority scoring
     *  7.  Write decision + log
     *
     * @param mysqli $conn           Active DB connection
     * @param int    $reservation_id PK of the tbl_room_reservations row
     */
    public static function processRoomReservation(mysqli $conn, int $reservation_id, bool $hold_for_review = false): void
    {
        try {
            // ── Step 1: Load config ──────────────────────────────────────────
            $config = self::loadConfig($conn);

            // ── Step 2: Fetch reservation + room + borrower ──────────────────
            $stmt = $conn->prepare(
                "SELECT rr.*,
                        r.room_name, r.status AS room_status,
                        u.role
                   FROM tbl_room_reservations rr
                   JOIN tbl_rooms r ON r.room_id = rr.room_id
                   LEFT JOIN tbl_users u ON u.faculty_id = rr.faculty_id
                  WHERE rr.id = ?
                  LIMIT 1"
            );
            if ($stmt === false) return;
            $stmt->bind_param('i', $reservation_id);
            $stmt->execute();
            $reservation = $stmt->get_result()->fetch_assoc();
            $stmt->close();

            if ($reservation === null) {
                error_log('ArbitrationEngine::processRoomReservation — not found: id=' . $reservation_id);
                return;
            }

            // Student room reservations always require an explicit admin decision, regardless
            // of which submission path called the engine or the room same-day setting.
            $hold_for_review = $hold_for_review || (string)($reservation['submitted_as'] ?? '') === 'student';

            $faculty_id   = (string)$reservation['faculty_id'];
            $room_id      = (int)$reservation['room_id'];
            $room_name    = (string)$reservation['room_name'];
            $res_date     = (string)$reservation['reservation_date'];
            $start_time   = (string)$reservation['start_time'];
            $end_time     = (string)$reservation['end_time'];

            // ── Step 2b: Past datetime check ────────────────────────────────
            // Reject any reservation whose date+start_time is already in the past
            // (Asia/Manila timezone, matching the project's timezone convention).
            $now_manila   = new \DateTime('now', new \DateTimeZone('Asia/Manila'));
            $req_datetime = \DateTime::createFromFormat(
                'Y-m-d H:i',
                $res_date . ' ' . substr($start_time, 0, 5),
                new \DateTimeZone('Asia/Manila')
            );
            if ($req_datetime === false || $req_datetime <= $now_manila) {
                self::writeRoomDecision(
                    $conn,
                    $reservation_id,
                    $room_id,
                    $room_name,
                    $faculty_id,
                    (string)$reservation['faculty_name'],
                    'Declined',
                    self::RULE_PAST_DATETIME,
                    'This reservation date and time has already passed.'
                );
                return;
            }

            // ── Step 3: (removed) Overdue-equipment block ───────────────────
            // Policy: a faculty member may reserve a room even while equipment
            // is still out or overdue. The overdue block therefore applies to
            // EQUIPMENT requests only (see process()). Overdue history is still
            // used as a late tie-break when two reservations clash (Step 6).

            // ── Step 4: Room status check ────────────────────────────────────
            $room_status = (string)$reservation['room_status'];
            if ($room_status === 'Maintenance') {
                self::writeRoomDecision(
                    $conn,
                    $reservation_id,
                    $room_id,
                    $room_name,
                    $faculty_id,
                    (string)$reservation['faculty_name'],
                    'Declined',
                    self::RULE_ARCHIVED,
                    'This facility is currently under maintenance and cannot be reserved.'
                );
                return;
            }
            if ($room_status === 'Not Bookable') {
                self::writeRoomDecision(
                    $conn,
                    $reservation_id,
                    $room_id,
                    $room_name,
                    $faculty_id,
                    (string)$reservation['faculty_name'],
                    'Declined',
                    self::RULE_ARCHIVED,
                    'This facility is not available for reservation.'
                );
                return;
            }

            // ── Step 4b: Room schedule rules (Settings → Arbitration → Room schedule) ──
            // Reservation hours, open days and the longest single reservation, whichever route
            // the reservation came in by.
            RoomRules::load($conn);
            $schedule_err = RoomRules::hoursError($start_time, $end_time)
                ?? RoomRules::closedDayError($res_date)
                ?? RoomRules::lengthError($start_time, $end_time);
            if ($schedule_err !== null) {
                self::writeRoomDecision(
                    $conn,
                    $reservation_id,
                    $room_id,
                    $room_name,
                    $faculty_id,
                    (string)$reservation['faculty_name'],
                    'Declined',
                    self::RULE_ARCHIVED,
                    $schedule_err
                );
                return;
            }

            // ── Step 5: Missing document check ───────────────────────────────
            // A request letter is optional, so checkMissingDocument() currently never holds a room.
            $hold_note = self::checkMissingDocument($reservation, $config);
            if ($hold_note !== null) {
                self::writeRoomDecision(
                    $conn,
                    $reservation_id,
                    $room_id,
                    $room_name,
                    $faculty_id,
                    (string)$reservation['faculty_name'],
                    'Declined',
                    self::RULE_MISSING_DOC_HOLD,
                    $hold_note
                );
                return;
            }

            // ── Step 5b: Class meeting check ─────────────────────────────────
            // A room that has a class (imported timetable) at this time is not free, whoever asks.
            // A class is never bumped by priority and never approved over. Applies on every route,
            // including hold-for-review (later-date) reservations.
            try {
                require_once __DIR__ . '/../../room-reservation/core/class-schedule.php';
                $class_hits = cs_room_conflicts($conn, $room_id, $res_date, $start_time, $end_time);
            } catch (Throwable $e) {
                error_log('ArbitrationEngine::processRoomReservation class check - ' . $e->getMessage());
                $class_hits = [];
            }
            if (!empty($class_hits)) {
                $class_row = $class_hits[0];
                self::writeRoomDecision(
                    $conn,
                    $reservation_id,
                    $room_id,
                    $room_name,
                    $faculty_id,
                    (string)$reservation['faculty_name'],
                    'Declined',
                    self::RULE_SCHEDULE_CONFLICT,
                    'This facility is assigned to a class at that time (' . cs_class_label($class_row) . ', '
                        . $class_row['start_hm'] . '-' . $class_row['end_hm'] . '). Please choose another time.'
                );
                return;
            }

            // ── Step 6: Time conflict check + FIFO/priority scoring ──────────
            // Fetch all Approved reservations for this room/date that overlap
            // the requested time window (strict inequality — adjacency is allowed).
            $conflict_stmt = $conn->prepare(
                "SELECT rr.*, u.role
                   FROM tbl_room_reservations rr
                   LEFT JOIN tbl_users u ON u.faculty_id = rr.faculty_id
                  WHERE rr.room_id          = ?
                    AND rr.reservation_date = ?
                    AND rr.start_time       < ?
                    AND rr.end_time         > ?
                    AND rr.status           = 'Approved'
                    AND rr.id              != ?
                  ORDER BY rr.request_date ASC, rr.id ASC"
            );
            if ($conflict_stmt === false) return;
            $conflict_stmt->bind_param('isssi', $room_id, $res_date, $end_time, $start_time, $reservation_id);
            $conflict_stmt->execute();
            $conflict_result = $conflict_stmt->get_result();
            $conflicts       = [];
            while ($row = $conflict_result->fetch_assoc()) {
                $conflicts[] = $row;
            }
            $conflict_stmt->close();

            // Hold-for-review (a reservation for a LATER DATE): every check above still applies, but the
            // engine never approves it and never bumps an existing booking. A clash with an Approved
            // reservation is refused on the spot; otherwise the row simply stays Waiting for an admin.
            if ($hold_for_review) {
                if (!empty($conflicts)) {
                    self::writeRoomDecision(
                        $conn,
                        $reservation_id,
                        $room_id,
                        $room_name,
                        $faculty_id,
                        (string)$reservation['faculty_name'],
                        'Declined',
                        self::RULE_SCHEDULE_CONFLICT,
                        'This facility is already reserved for that time. Please choose another time.'
                    );
                }
                return;
            }

            if (empty($conflicts)) {
                // No conflict — approve immediately.
                self::writeRoomDecision(
                    $conn,
                    $reservation_id,
                    $room_id,
                    $room_name,
                    $faculty_id,
                    (string)$reservation['faculty_name'],
                    'Approved',
                    self::RULE_1_FIFO,
                    'Facility reservation approved — no time conflict.'
                );
                return;
            }

            // Conflict exists — run FIFO + priority scoring to decide winner.
            $tie_break_window = (int)($config['tie_break_window_seconds'] ?? 5);

            // Build competing set: all Approved conflicts + this new reservation.
            $competing = $conflicts;
            $competing[] = $reservation; // add the new one

            foreach ($competing as &$req) {
                $req['has_overdue']  = self::checkOverdueBlock($conn, (string)$req['faculty_id']);
                $doc_path            = (string)($req['document_path'] ?? '');
                $signatory_level     = $doc_path !== '' ? self::validateDocument($doc_path) : 0;
                $req['_score']       = self::computePriorityScore($req, $config, $signatory_level);
            }
            unset($req);

            $earliest_date = !empty($competing) ? strtotime((string)$competing[0]['request_date']) : 0;

            usort($competing, function (array $a, array $b) use ($earliest_date, $tie_break_window): int {
                $a_time = strtotime((string)$a['request_date']);
                $b_time = strtotime((string)$b['request_date']);
                $a_in   = ($a_time - $earliest_date) <= $tie_break_window;
                $b_in   = ($b_time - $earliest_date) <= $tie_break_window;

                if ($a_in && $b_in) {
                    $sa = $a['_score'];
                    $sb = $b['_score'];
                    if ($sa['signatory'] !== $sb['signatory']) return $sb['signatory'] - $sa['signatory'];
                    if ($sa['role']      !== $sb['role'])      return $sb['role']      - $sa['role'];
                    $ao = $sa['has_overdue'] ? 1 : 0;
                    $bo = $sb['has_overdue'] ? 1 : 0;
                    if ($ao !== $bo) return $ao - $bo;
                    return $sa['id'] - $sb['id'];
                }
                if ($a_in && !$b_in) return -1;
                if (!$a_in && $b_in) return 1;
                if ($a_time !== $b_time) return $a_time - $b_time;
                return (int)$a['id'] - (int)$b['id'];
            });

            $winner = !empty($competing) ? $competing[0] : null;

            // Determine applied rule
            $applied_rule = self::RULE_1_FIFO;
            if ($winner !== null && count($competing) > 1) {
                $second    = $competing[1];
                $w_time    = strtotime((string)$winner['request_date']);
                $s_time    = strtotime((string)$second['request_date']);
                $in_window = abs($w_time - $s_time) <= $tie_break_window;
                if ($in_window) {
                    $ws = $winner['_score'];
                    $ss = $second['_score'];
                    if ($ws['signatory'] !== $ss['signatory'])                             $applied_rule = self::RULE_2_SIGNATORY;
                    elseif ($ws['role'] !== $ss['role'])                                   $applied_rule = self::RULE_3_ROLE;
                    elseif (($ws['has_overdue'] ? 1 : 0) !== ($ss['has_overdue'] ? 1 : 0)) $applied_rule = self::RULE_4_RETURN_HISTORY;
                    else                                                                    $applied_rule = self::RULE_5_ID_ORDER;
                }
            }

            $current_is_winner = ($winner !== null && (int)$winner['id'] === $reservation_id);

            if ($current_is_winner) {
                // This reservation beats all conflicts — decline the losers.
                foreach ($conflicts as $loser) {
                    self::writeRoomDecision(
                        $conn,
                        (int)$loser['id'],
                        $room_id,
                        $room_name,
                        (string)$loser['faculty_id'],
                        (string)$loser['faculty_name'],
                        'Declined',
                        $applied_rule,
                        'A higher-priority reservation was submitted for the same time slot.'
                    );
                }
                self::writeRoomDecision(
                    $conn,
                    $reservation_id,
                    $room_id,
                    $room_name,
                    $faculty_id,
                    (string)$reservation['faculty_name'],
                    'Approved',
                    $applied_rule,
                    'Facility reservation approved via priority scoring.'
                );
            } else {
                // A higher-priority reservation already holds this slot.
                self::writeRoomDecision(
                    $conn,
                    $reservation_id,
                    $room_id,
                    $room_name,
                    $faculty_id,
                    (string)$reservation['faculty_name'],
                    'Declined',
                    $applied_rule,
                    'This time slot is already reserved by a higher-priority request.'
                );
            }
        } catch (\Throwable $e) {
            error_log(
                'ArbitrationEngine::processRoomReservation — unexpected error for reservation_id='
                    . $reservation_id . ': ' . $e->getMessage()
            );
        }
    }

    /**
     * "Declined" is never kept for a NEW submission.
     *
     * Call right after process(). If the engine declined the request that was just inserted
     * (stock, schedule clash, overdue borrower, duplicate, missing document ...), the row, its
     * arbitration-log entries and its uploaded letter are removed and the decline reason is
     * returned so the caller can tell the user on the spot. Returns null when the row was kept
     * (Approved / Waiting), so callers carry on as before.
     */
    public static function discardIfDeclined(mysqli $conn, int $request_id): ?string
    {
        $s = $conn->prepare("SELECT status, reason, document_path FROM tbl_requests WHERE id = ? LIMIT 1");
        if ($s === false) return null;
        $s->bind_param('i', $request_id);
        $s->execute();
        $row = $s->get_result()->fetch_assoc();
        $s->close();
        if (!$row || (string)$row['status'] !== 'Declined') return null;

        $reason = trim((string)($row['reason'] ?? ''));
        if ($reason === '') $reason = 'This request could not be accepted.';

        foreach (
            [
                'DELETE FROM tbl_arbitration_log WHERE request_id = ?',
                'DELETE FROM tbl_requests WHERE id = ?',
            ] as $sql
        ) {
            $d = $conn->prepare($sql);
            if ($d === false) continue;
            $d->bind_param('i', $request_id);
            $d->execute();
            $d->close();
        }
        self::discardUpload($conn, 'tbl_requests', (string)($row['document_path'] ?? ''));
        return $reason;
    }

    /**
     * Room version of discardIfDeclined(): call right after processRoomReservation().
     * Returns the decline reason (row removed) or null (row kept).
     */
    public static function discardRoomIfDeclined(mysqli $conn, int $reservation_id): ?string
    {
        $s = $conn->prepare("SELECT status, reason, document_path FROM tbl_room_reservations WHERE id = ? LIMIT 1");
        if ($s === false) return null;
        $s->bind_param('i', $reservation_id);
        $s->execute();
        $row = $s->get_result()->fetch_assoc();
        $s->close();
        if (!$row || (string)$row['status'] !== 'Declined') return null;

        $reason = trim((string)($row['reason'] ?? ''));
        if ($reason === '') $reason = 'This facility could not be reserved for that time.';

        foreach (
            [
                'DELETE FROM tbl_room_arbitration_log WHERE reservation_id = ?',
                'DELETE FROM tbl_room_reservations WHERE id = ?',
            ] as $sql
        ) {
            $d = $conn->prepare($sql);
            if ($d === false) continue;
            $d->bind_param('i', $reservation_id);
            $d->execute();
            $d->close();
        }
        self::discardUpload($conn, 'tbl_room_reservations', (string)($row['document_path'] ?? ''));
        return $reason;
    }

    /** Remove an uploaded letter once no remaining row points at it (batch requests share one file). */
    private static function discardUpload(mysqli $conn, string $table, string $rel): void
    {
        if ($rel === '' || strpos($rel, '..') !== false || strpos($rel, 'uploads/') !== 0) return;
        $c = $conn->prepare("SELECT COUNT(*) AS n FROM {$table} WHERE document_path = ?");
        if ($c === false) return;
        $c->bind_param('s', $rel);
        $c->execute();
        $n = (int)($c->get_result()->fetch_assoc()['n'] ?? 0);
        $c->close();
        if ($n === 0) {
            $abs = dirname(__DIR__, 2) . '/' . $rel;
            if (is_file($abs)) @unlink($abs);
        }
    }

    /**
     * Return true if both times fall within operating hours (07:00–20:00).
     * Uses string comparison — valid for 'HH:MM' or 'HH:MM:SS' TIME values.
     *
     * @param  string $start_time  'HH:MM' or 'HH:MM:SS'
     * @param  string $end_time    'HH:MM' or 'HH:MM:SS'
     * @return bool
     */
    private static function checkOperatingHours(string $start_time, string $end_time): bool
    {
        // Normalise to 'HH:MM' for reliable string comparison
        // Now follows Settings → Arbitration → Room schedule (RoomRules)
        return RoomRules::hoursError($start_time, $end_time) === null;
    }

    /**
     * Write a room reservation decision: UPDATE tbl_room_reservations + INSERT log.
     */
    private static function writeRoomDecision(
        mysqli $conn,
        int    $reservation_id,
        int    $room_id,
        string $room_name,
        string $borrower_id,
        string $borrower_name,
        string $decision,
        string $rule,
        string $reason
    ): void {
        $upd = $conn->prepare(
            "UPDATE tbl_room_reservations SET status = ?, reason = ? WHERE id = ?"
        );
        if ($upd !== false) {
            $upd->bind_param('ssi', $decision, $reason, $reservation_id);
            $upd->execute();
            $upd->close();
        }

        $log = $conn->prepare(
            "INSERT INTO tbl_room_arbitration_log
               (reservation_id, room_id, room_name, borrower_id, borrower_name,
                decision, rule_applied, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        );
        if ($log !== false) {
            $log->bind_param(
                'iissssss',
                $reservation_id,
                $room_id,
                $room_name,
                $borrower_id,
                $borrower_name,
                $decision,
                $rule,
                $reason
            );
            $log->execute();
            $log->close();
        }
    }
}
