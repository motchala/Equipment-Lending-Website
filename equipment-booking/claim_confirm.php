<?php
// claim_confirm.php — Admin scans Claim QR → shows per-item checklist for handover
header_remove('X-Powered-By');
header('Server: Web Server');
header('X-Content-Type-Options: nosniff');
$csp_nonce = base64_encode(random_bytes(16));
// HSTS: only sent over HTTPS to avoid breaking plain-HTTP local dev
if ((!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') || (!empty($_SERVER['HTTP_X_FORWARDED_PROTO']) && $_SERVER['HTTP_X_FORWARDED_PROTO'] === 'https')) {
    header('Strict-Transport-Security: max-age=31536000; includeSubDomains');
}
header("Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-{$csp_nonce}' https://cdn.jsdelivr.net; style-src 'self' 'nonce-{$csp_nonce}' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'self';");
header("X-Frame-Options: DENY");
// CORS lockdown: remove any Access-Control-Allow-Origin header the host may inject.
header_remove('Access-Control-Allow-Origin');
header_remove('Access-Control-Allow-Methods');
header_remove('Access-Control-Allow-Headers');
header_remove('Access-Control-Allow-Credentials');
header_remove('Access-Control-Expose-Headers');
header_remove('Access-Control-Max-Age');

require_once __DIR__ . '/../config/db.php';
require_once __DIR__ . '/../config/csrf.php';
$conn = getDB();
require_once __DIR__ . '/core/booking-schedule.php';
BookingSchedule::ensureSchema($conn);
require_once __DIR__ . '/../shared/core/activity-logger.php';
admin_activity_bootstrap($conn);

$token    = trim($_GET['token'] ?? '');
$is_ajax  = (($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '') === 'XMLHttpRequest');
$items    = [];
$borrower = '';
$collector = '';
$collector_role = 'requester';   // 'pickup' = a faculty's own request where a student was named to collect it

// Everything the admin needs to see BEFORE handing anything over: what was requested, how many, and its state.
// Waiting items are included on purpose: a student's Claim QR is issued at submission, so it is scanned
// before an admin has approved the request. The admin must be able to see it (and approve it) at that point.
$cols = "id, faculty_id, faculty_name, equipment_name, borrow_qty, status, room,
         borrow_date, borrow_time, return_date, return_time, submitted_by_name, submitted_as";

if ($token !== '') {
    // ── Try bundle token first ────────────────────────────────────────────
    $s = $conn->prepare(
        "SELECT $cols FROM tbl_requests
          WHERE bundle_claim_token = ? AND status IN ('Waiting', 'Approved')
          ORDER BY id"
    );
    if ($s) {
        $s->bind_param('s', $token);
        $s->execute();
        $res = $s->get_result();
        while ($r = $res->fetch_assoc()) $items[] = $r;
        $s->close();
    }

    // ── Fall back to individual claim token ───────────────────────────────
    if (empty($items)) {
        $s = $conn->prepare(
            "SELECT $cols FROM tbl_requests
              WHERE claim_token = ? AND status IN ('Waiting', 'Approved')
              LIMIT 1"
        );
        if ($s) {
            $s->bind_param('s', $token);
            $s->execute();
            $row = $s->get_result()->fetch_assoc();
            $s->close();
            if ($row) $items[] = $row;
        }
    }
}

function cc_when(?string $d, ?string $t): string
{
    $raw = trim((string)$d . ' ' . (string)$t);
    $ts  = $raw !== '' ? strtotime($raw) : false;
    return $ts ? date('M j, Y g:i A', $ts) : $raw;
}

$waiting_n  = 0;
$approved_n = 0;
$units_n    = 0;
foreach ($items as $it) {
    if ($it['status'] === 'Waiting') $waiting_n++;
    if ($it['status'] === 'Approved') $approved_n++;
    $units_n += max(1, (int)($it['borrow_qty'] ?? 1));
}
$room_label   = '';
$borrow_start = '';
$return_by    = '';
if (!empty($items)) {
    $borrower     = (string)$items[0]['faculty_name'];
    $collector    = trim((string)($items[0]['submitted_by_name'] ?? ''));
    if ($collector !== '' && (string)($items[0]['submitted_as'] ?? '') !== 'student') {
        $collector_role = 'pickup';   // the faculty borrowed it; the named student only picks it up
    }
    $room_label   = trim((string)($items[0]['room'] ?? ''));
    $borrow_start = cc_when($items[0]['borrow_date'] ?? '', $items[0]['borrow_time'] ?? '');
    $return_by    = cc_when($items[0]['return_date'] ?? '', $items[0]['return_time'] ?? '');
}

// ── AJAX from QR scanner: return the request details + checklist data as JSON ──
if ($is_ajax) {
    header('Content-Type: application/json');
    if (empty($items)) {
        echo json_encode(['success' => false, 'message' => 'Invalid or already-used claim token.']);
    } else {
        echo json_encode([
            'success'        => true,
            'checklist'      => true,
            'token'          => $token,
            'borrower'       => $borrower,
            'collector'      => $collector,
            'collector_role' => $collector_role,
            'room'           => $room_label,
            'borrow_start'   => $borrow_start,
            'return_by'      => $return_by,
            'total_units'    => $units_n,
            'waiting_count'  => $waiting_n,
            'approved_count' => $approved_n,
            'items'          => array_map(fn($r) => [
                'id'             => (int)$r['id'],
                'equipment_name' => $r['equipment_name'],
                'borrow_qty'     => (int)($r['borrow_qty'] ?? 1),
                'status'         => (string)$r['status'],
            ], $items),
        ]);
    }
    exit();
}
?>
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Claim Checklist — PUPSync</title>
    <link rel="icon" href="../shared/assets/images/favicon.ico" sizes="32x32">
    <link rel="icon" type="image/svg+xml" href="../shared/assets/images/favicon.svg">
    <link rel="icon" type="image/png" sizes="192x192" href="../shared/assets/images/favicon-192.png">
    <link rel="apple-touch-icon" href="../shared/assets/images/apple-touch-icon.png">
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
    <link href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined" rel="stylesheet">
    <style nonce="<?= $csp_nonce ?>">
        *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

        body {
            font-family: Inter, sans-serif;
            background: #f5f0f0;
            min-height: 100vh;
            /* On mobile: stack vertically, no centering flex so sticky footer works */
            display: flex;
            flex-direction: column;
        }

        /* ── Page header ────────────────────────────────────────────── */
        .page-header {
            background: #600302;
            color: #fff;
            padding: 1.25rem 1rem 1rem;
            display: flex;
            align-items: flex-start;
            gap: .75rem;
        }
        .page-header .header-icon {
            font-family: 'Material Symbols Outlined';
            font-size: 2rem;
            line-height: 1;
            flex-shrink: 0;
            margin-top: .1rem;
        }
        .page-header .header-text h1 {
            font-size: 1.1rem;
            font-weight: 600;
            line-height: 1.2;
        }
        .page-header .header-text p {
            font-size: .82rem;
            opacity: .85;
            margin-top: .2rem;
        }

        /* ── Scrollable content area ────────────────────────────────── */
        .page-content {
            flex: 1;
            overflow-y: auto;
            padding: 1rem 1rem 0;
            /* Bottom padding added dynamically via JS / or just pad enough for sticky bar */
            padding-bottom: 5rem;
        }

        /* ── Status pill row under header ───────────────────────────── */
        .status-bar {
            display: flex;
            align-items: center;
            gap: .5rem;
            margin-bottom: .9rem;
            flex-wrap: wrap;
        }
        .pill {
            display: inline-flex;
            align-items: center;
            gap: .3rem;
            padding: .28rem .75rem;
            border-radius: 20px;
            font-size: .75rem;
            font-weight: 600;
        }
        .pill .pill-icon {
            font-family: 'Material Symbols Outlined';
            font-size: .95rem;
            line-height: 1;
        }
        .pill--green  { background: #e8f5e9; color: #2e7d32; }
        .pill--amber  { background: #fff3cd; color: #856404; }
        .pill--red    { background: #fdecea; color: #b71c1c; }
        .pill--blue   { background: #e3f2fd; color: #1565c0; }

        /* ── Info block (borrower / room / schedule) ─────────────────── */
        .info-block {
            background: #fff;
            border-radius: 14px;
            border: 1px solid #ede5e5;
            overflow: hidden;
            margin-bottom: .9rem;
        }
        .info-row {
            display: flex;
            align-items: flex-start;
            gap: .6rem;
            padding: .7rem 1rem;
            border-bottom: 1px solid #f3eded;
        }
        .info-row:last-child { border-bottom: none; }
        .info-icon {
            font-family: 'Material Symbols Outlined';
            font-size: 1.15rem;
            color: #800000;
            flex-shrink: 0;
            margin-top: .1rem;
            line-height: 1;
        }
        .info-label {
            font-size: .72rem;
            color: #888;
            text-transform: uppercase;
            letter-spacing: .03em;
            line-height: 1;
            margin-bottom: .15rem;
        }
        .info-value {
            font-size: .9rem;
            font-weight: 500;
            color: #1a1a1a;
            line-height: 1.35;
        }

        /* ── Notice banner ───────────────────────────────────────────── */
        .notice {
            display: flex;
            align-items: flex-start;
            gap: .6rem;
            font-size: .84rem;
            color: #856404;
            background: #fff8e1;
            border: 1px solid #ffe69c;
            border-radius: 10px;
            padding: .75rem 1rem;
            margin-bottom: .9rem;
        }
        .notice .notice-icon {
            font-family: 'Material Symbols Outlined';
            font-size: 1.1rem;
            flex-shrink: 0;
            margin-top: .05rem;
            line-height: 1;
        }

        /* ── Item list ───────────────────────────────────────────────── */
        .section-label {
            font-size: .72rem;
            font-weight: 600;
            color: #888;
            text-transform: uppercase;
            letter-spacing: .05em;
            margin-bottom: .4rem;
        }
        .item-list {
            display: flex;
            flex-direction: column;
            gap: .5rem;
            margin-bottom: .6rem;
        }
        .item-card {
            background: #fff;
            border-radius: 12px;
            border: 1px solid #ede5e5;
            display: flex;
            align-items: center;
            gap: .75rem;
            padding: .85rem 1rem;
            cursor: pointer;
            transition: border-color .15s;
        }
        .item-card:active { background: #faf7f7; }
        .item-card.is-locked { cursor: default; opacity: .78; }
        .item-card input[type=checkbox] {
            width: 20px;
            height: 20px;
            accent-color: #800000;
            flex-shrink: 0;
            cursor: pointer;
        }
        .item-info { flex: 1; min-width: 0; }
        .item-name {
            font-size: .95rem;
            font-weight: 600;
            color: #1a1a1a;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .item-qty {
            font-size: .78rem;
            color: #888;
            margin-top: .15rem;
        }
        .status-chip {
            font-size: .72rem;
            font-weight: 600;
            padding: .25rem .65rem;
            border-radius: 20px;
            white-space: nowrap;
            flex-shrink: 0;
        }
        .chip--approved { background: #e8f5e9; color: #2e7d32; }
        .chip--waiting  { background: #fff3cd; color: #856404; }

        .items-meta {
            font-size: .78rem;
            color: #888;
            margin-bottom: .9rem;
        }
        .hint {
            font-size: .82rem;
            color: #666;
            margin-bottom: .9rem;
            line-height: 1.5;
        }

        /* ── Result message ──────────────────────────────────────────── */
        .result {
            font-size: .9rem;
            text-align: center;
            font-weight: 600;
            padding: .5rem 0;
        }
        .result.ok  { color: #2e7d32; }
        .result.bad { color: #b71c1c; }

        /* ── Sticky footer action bar ────────────────────────────────── */
        .action-bar {
            position: fixed;
            bottom: 0;
            left: 0;
            right: 0;
            background: #fff;
            border-top: 1px solid #ede5e5;
            padding: .75rem 1rem;
            padding-bottom: calc(.75rem + env(safe-area-inset-bottom, 0px));
            display: flex;
            flex-direction: column;
            gap: .5rem;
            z-index: 100;
        }
        .btn-primary {
            width: 100%;
            background: #600302;
            color: #fff;
            border: none;
            padding: .9rem;
            border-radius: 10px;
            font-size: 1rem;
            font-weight: 600;
            cursor: pointer;
            transition: background .15s;
            font-family: Inter, sans-serif;
        }
        .btn-primary:hover  { background: #800000; }
        .btn-primary:active { background: #4a0201; }
        .btn-primary:disabled { opacity: .6; cursor: default; }
        .back-link {
            text-align: center;
            font-size: .84rem;
            color: #600302;
            text-decoration: none;
            padding: .2rem 0;
        }
        .back-link:hover { text-decoration: underline; }

        /* ── Error / empty state ─────────────────────────────────────── */
        .error-state {
            display: flex;
            flex-direction: column;
            align-items: center;
            text-align: center;
            padding: 2rem 1rem;
            gap: .75rem;
        }
        .error-icon {
            font-family: 'Material Symbols Outlined';
            font-size: 3.5rem;
            color: #c62828;
            line-height: 1;
        }
        .error-state h2 { font-size: 1.1rem; color: #b71c1c; }
        .error-state p  { font-size: .88rem; color: #555; line-height: 1.6; }
        .error-state .note { font-size: .78rem; color: #aaa; }
        .btn-outline {
            display: inline-block;
            padding: .7rem 1.75rem;
            border: 2px solid #600302;
            color: #600302;
            border-radius: 10px;
            text-decoration: none;
            font-weight: 600;
            font-size: .9rem;
            margin-top: .25rem;
        }
        .btn-outline:hover { background: #faf0f0; }

        /* ── Desktop: center card when wide ────────────────────────────── */
        @media (min-width: 600px) {
            body {
                align-items: center;
                justify-content: flex-start;
                padding: 2rem 1rem;
            }
            .page-wrapper {
                background: #fff;
                border-radius: 20px;
                box-shadow: 0 4px 24px rgba(0,0,0,.1);
                overflow: hidden;
                width: 100%;
                max-width: 540px;
                margin: 0 auto;
                display: flex;
                flex-direction: column;
            }
            .page-content {
                padding-bottom: 1rem;
            }
            .action-bar {
                position: static;
                border-top: 1px solid #f0f0f0;
                border-radius: 0 0 20px 20px;
            }
        }
    </style>
</head>
<body>
<div class="page-wrapper">

<?php if (empty($items)): ?>
    <!-- ── Empty / error state ── -->
    <div class="page-header">
        <span class="header-icon">inventory_2</span>
        <div class="header-text">
            <h1>Claim Checklist</h1>
            <p>PUPSync Equipment Lending</p>
        </div>
    </div>
    <div class="page-content">
        <div class="error-state">
            <span class="error-icon">error_outline</span>
            <h2>Nothing left to claim</h2>
            <p>All items linked to this QR code have already been handed over, or this code is no longer valid.</p>
            <p class="note">If some items are still pending, ask the faculty to open My Activity — each remaining item will show its own Claim QR.</p>
            <a href="../admin-dashboard.php" class="btn-outline">Back to Dashboard</a>
        </div>
    </div>

<?php else: ?>
    <!-- ── Page header ── -->
    <div class="page-header">
        <span class="header-icon">inventory_2</span>
        <div class="header-text">
            <h1>Claim Checklist</h1>
            <p>Confirm items being handed over</p>
        </div>
    </div>

    <div class="page-content">

        <!-- Status pill -->
        <div class="status-bar">
            <?php if ($approved_n > 0): ?>
                <span class="pill pill--green"><span class="pill-icon">check_circle</span> <?= $approved_n ?> Approved</span>
            <?php endif; ?>
            <?php if ($waiting_n > 0): ?>
                <span class="pill pill--amber"><span class="pill-icon">schedule</span> <?= $waiting_n ?> Waiting</span>
            <?php endif; ?>
        </div>

        <!-- Borrower / room / schedule info block -->
        <div class="info-block">
            <?php if ($collector !== '' && $collector_role === 'pickup'): ?>
                <div class="info-row">
                    <span class="info-icon">person</span>
                    <div>
                        <div class="info-label">Borrowed by (Faculty)</div>
                        <div class="info-value"><?= htmlspecialchars($borrower) ?></div>
                    </div>
                </div>
                <div class="info-row">
                    <span class="info-icon">person</span>
                    <div>
                        <div class="info-label">Pick-up by (Student)</div>
                        <div class="info-value"><?= htmlspecialchars($collector) ?></div>
                    </div>
                </div>
            <?php elseif ($collector !== ''): ?>
                <div class="info-row">
                    <span class="info-icon">person</span>
                    <div>
                        <div class="info-label">Requested by</div>
                        <div class="info-value"><?= htmlspecialchars($collector) ?></div>
                    </div>
                </div>
                <div class="info-row">
                    <span class="info-icon">badge</span>
                    <div>
                        <div class="info-label">Faculty</div>
                        <div class="info-value"><?= htmlspecialchars($borrower) ?></div>
                    </div>
                </div>
            <?php else: ?>
                <div class="info-row">
                    <span class="info-icon">person</span>
                    <div>
                        <div class="info-label">Borrower</div>
                        <div class="info-value"><?= htmlspecialchars($borrower) ?></div>
                    </div>
                </div>
            <?php endif; ?>

            <?php if ($room_label !== ''): ?>
                <div class="info-row">
                    <span class="info-icon">meeting_room</span>
                    <div>
                        <div class="info-label">Room</div>
                        <div class="info-value"><?= htmlspecialchars($room_label) ?></div>
                    </div>
                </div>
            <?php endif; ?>

            <?php if ($borrow_start !== ''): ?>
                <div class="info-row">
                    <span class="info-icon">schedule</span>
                    <div>
                        <div class="info-label">Borrow period</div>
                        <div class="info-value"><?= htmlspecialchars($borrow_start) ?><?= $return_by !== '' ? ' → ' . htmlspecialchars($return_by) : '' ?></div>
                    </div>
                </div>
            <?php endif; ?>
        </div>

        <!-- Warning notice when some items are waiting -->
        <?php if ($waiting_n > 0): ?>
            <div class="notice">
                <span class="notice-icon">warning</span>
                <span><?= $approved_n > 0
                    ? 'Some items are still waiting for admin approval. Only approved items can be handed over now.'
                    : 'This request is still waiting for admin approval. Approve it first (use Scan QR in the admin dashboard, or the Equipment requests list), then hand the items over.' ?></span>
            </div>
        <?php endif; ?>

        <!-- Item checklist -->
        <form id="claimForm" method="POST" action="../equipment-booking/api/partial-claim.php">
            <?= csrf_field() ?>
            <input type="hidden" name="token" value="<?= htmlspecialchars($token) ?>">

            <p class="section-label">Items</p>
            <div class="item-list">
                <?php foreach ($items as $item): $q = max(1, (int)($item['borrow_qty'] ?? 1)); ?>
                    <?php if ($item['status'] === 'Approved'): ?>
                        <label class="item-card">
                            <input type="checkbox" name="give_qty[<?= (int)$item['id'] ?>]" value="<?= $q ?>" checked>
                            <div class="item-info">
                                <div class="item-name"><?= htmlspecialchars($item['equipment_name']) ?></div>
                                <div class="item-qty">Qty: <?= $q ?></div>
                            </div>
                            <span class="status-chip chip--approved">Approved</span>
                        </label>
                    <?php else: ?>
                        <div class="item-card is-locked">
                            <div class="item-info">
                                <div class="item-name"><?= htmlspecialchars($item['equipment_name']) ?></div>
                                <div class="item-qty">Qty: <?= $q ?></div>
                            </div>
                            <span class="status-chip chip--waiting">Waiting</span>
                        </div>
                    <?php endif; ?>
                <?php endforeach; ?>
            </div>

            <p class="items-meta"><?= count($items) ?> item<?= count($items) === 1 ? '' : 's' ?> · <?= $units_n ?> unit<?= $units_n === 1 ? '' : 's' ?> requested</p>

            <?php if ($approved_n > 0): ?>
                <p class="hint">Tick every item you are physically handing over right now. Unticked items stay <em>Approved</em> and can be claimed later.</p>
            <?php endif; ?>

        </form><!-- form ends here; button is in action-bar below and targets this form via form= -->

        <div id="claimResult" class="result" role="status"></div>

    </div><!-- .page-content -->

    <!-- Sticky action bar -->
    <div class="action-bar">
        <?php if ($approved_n > 0): ?>
            <button type="submit" class="btn-primary" id="claimBtn" form="claimForm">Confirm Handover</button>
        <?php endif; ?>
        <a href="../admin-dashboard.php" class="back-link">Cancel — Back to Dashboard</a>
    </div>

<?php endif; ?>

</div><!-- .page-wrapper -->

<script nonce="<?= $csp_nonce ?>">
(function () {
    var form = document.getElementById('claimForm');
    if (!form) return;
    var btn = document.getElementById('claimBtn');
    var out = document.getElementById('claimResult');
    form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!btn) return;
        if (!form.querySelector('input[type=checkbox]:checked')) {
            out.className = 'result bad'; out.textContent = 'Tick at least one item to hand over.'; return;
        }
        btn.disabled = true; btn.textContent = 'Saving...';
        fetch(form.action, { method: 'POST', credentials: 'same-origin', body: new FormData(form) })
            .then(function (r) { return r.json(); })
            .then(function (d) {
                if (d && d.success && d.claimed > 0) {
                    out.className = 'result ok'; out.textContent = '✅ ' + d.claimed + ' item(s) handed over.';
                    form.style.display = 'none';
                } else {
                    out.className = 'result bad'; out.textContent = (d && (d.error || d.message)) || 'Nothing was handed over.';
                    btn.disabled = false; btn.textContent = 'Confirm Handover';
                }
            })
            .catch(function () {
                out.className = 'result bad'; out.textContent = 'Network error. Please try again.';
                btn.disabled = false; btn.textContent = 'Confirm Handover';
            });
    });
})();
</script>
</body>
</html>
