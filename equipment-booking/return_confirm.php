<?php
// fix for csp vulnerability. nonce is generated per request and is unique.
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
require_once __DIR__ . '/../config/session.php';
date_default_timezone_set('Asia/Manila');

// Only accessible to logged-in admins
if (empty($_SESSION['admin']) || $_SESSION['admin'] !== true) {
    header("Location: ../landing-page.php");
    exit();
}

require_once __DIR__ . '/../config/db.php';
$conn = getDB();
require_once __DIR__ . '/core/booking-schedule.php';
BookingSchedule::ensureSchema($conn);

// Activity log: make sure override_by_id exists (DDL) BEFORE the transaction starts.
require_once __DIR__ . '/../shared/core/activity-logger.php';
admin_activity_bootstrap($conn);
$acting_admin_id = admin_current_id($conn);

$token = trim($_GET['token'] ?? '');
$message = '';
$success = false;
$is_ajax = (($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '') === 'XMLHttpRequest');

$ret_row = null;
$return_error = '';   // set when a real token is refused because the item is not on loan yet

if ($token) {
    $stmt = $conn->prepare(
        "SELECT id, faculty_id, faculty_name, equipment_name, status,
                return_token, borrow_qty, stock_applied, batch_id
           FROM tbl_requests
          WHERE return_token = ? AND status IN ('On Loan','Overdue')
          LIMIT 1"
    );
    if ($stmt) {
        $stmt->bind_param('s', $token);
        $stmt->execute();
        $ret_row = $stmt->get_result()->fetch_assoc() ?: null;
        $stmt->close();
    }

    // The Return QR is handed out together with the Claim QR, but it only works while the item is actually
    // out (On Loan / Overdue). If the token is real but the item is not out yet, say why instead of "invalid".
    if (!$ret_row) {
        $why = $conn->prepare("SELECT status FROM tbl_requests WHERE return_token = ? LIMIT 1");
        if ($why) {
            $why->bind_param('s', $token);
            $why->execute();
            $why_status = (string)($why->get_result()->fetch_assoc()['status'] ?? '');
            $why->close();
            if ($why_status === 'Approved') {
                $return_error = 'This item has not been claimed yet. The Return QR only works once the item is on loan - scan its Claim QR first.';
            } elseif ($why_status === 'Waiting') {
                $return_error = 'This request is still waiting for admin approval, so there is nothing to return yet.';
            }
        }
    }

    // AJAX from QR scanner: return checklist data instead of auto-confirming
    if ($is_ajax) {
        if (!$ret_row) {
            echo json_encode(['success' => false, 'message' => $return_error !== '' ? $return_error : 'Invalid or already-used QR token.']);
            exit();
        }

        $batch_id   = trim((string)($ret_row['batch_id'] ?? ''));
        $items_list = [];

        if ($batch_id !== '') {
            // Bundle: load ALL still-active items in this batch, not just the one
            // whose token was scanned. The faculty returns some or all at once.
            $bs = $conn->prepare(
                "SELECT id, equipment_name, borrow_qty, status, return_token
                   FROM tbl_requests
                  WHERE batch_id = ? AND status IN ('On Loan','Overdue')
                  ORDER BY id"
            );
            if ($bs) {
                $bs->bind_param('s', $batch_id);
                $bs->execute();
                $res = $bs->get_result();
                while ($r = $res->fetch_assoc()) {
                    $items_list[] = [
                        'id'             => (int)$r['id'],
                        'equipment_name' => (string)$r['equipment_name'],
                        'borrow_qty'     => (int)($r['borrow_qty'] ?? 1),
                        'status'         => (string)$r['status'],
                        'return_token'   => (string)$r['return_token'],
                    ];
                }
                $bs->close();
            }
        }

        // Fall back to single-item if not a bundle or bundle query returned nothing
        if (empty($items_list)) {
            $items_list[] = [
                'id'             => (int)$ret_row['id'],
                'equipment_name' => (string)$ret_row['equipment_name'],
                'borrow_qty'     => (int)($ret_row['borrow_qty'] ?? 1),
                'status'         => (string)$ret_row['status'],
                'return_token'   => (string)$ret_row['return_token'],
            ];
        }

        echo json_encode([
            'success'   => true,
            'checklist' => true,
            'token'     => $token,
            'borrower'  => $ret_row['faculty_name'],
            'items'     => $items_list,
        ]);
        exit();
    }
}

if ($is_ajax) {
    echo json_encode(['success' => false, 'message' => 'No token provided.']);
    exit();
}

// Non-AJAX path: build $items_list_html the same way the AJAX branch does.
$items_list_html = [];
if ($ret_row) {
    $noajax_batch_id = trim((string)($ret_row['batch_id'] ?? ''));
    if ($noajax_batch_id !== '') {
        $bs2 = $conn->prepare(
            "SELECT id, equipment_name, borrow_qty, status, return_token
               FROM tbl_requests
              WHERE batch_id = ? AND status IN ('On Loan','Overdue')
              ORDER BY id"
        );
        if ($bs2) {
            $bs2->bind_param('s', $noajax_batch_id);
            $bs2->execute();
            $res2 = $bs2->get_result();
            while ($r2 = $res2->fetch_assoc()) {
                $items_list_html[] = [
                    'id'             => (int)$r2['id'],
                    'equipment_name' => (string)$r2['equipment_name'],
                    'borrow_qty'     => (int)($r2['borrow_qty'] ?? 1),
                    'status'         => (string)$r2['status'],
                    'return_token'   => (string)$r2['return_token'],
                ];
            }
            $bs2->close();
        }
    }
    if (empty($items_list_html)) {
        $items_list_html[] = [
            'id'             => (int)$ret_row['id'],
            'equipment_name' => (string)$ret_row['equipment_name'],
            'borrow_qty'     => (int)($ret_row['borrow_qty'] ?? 1),
            'status'         => (string)$ret_row['status'],
            'return_token'   => (string)$ret_row['return_token'],
        ];
    }
}
?>
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Return Checklist — PUPSync</title>
    <!-- Favicon: the PUPSync logo mark (maroon square + layers) -->
    <link rel="icon" href="../shared/assets/images/favicon.ico" sizes="32x32">
    <link rel="icon" type="image/svg+xml" href="../shared/assets/images/favicon.svg">
    <link rel="icon" type="image/png" sizes="192x192" href="../shared/assets/images/favicon-192.png">
    <link rel="apple-touch-icon" href="../shared/assets/images/apple-touch-icon.png">
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
    <link href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined" rel="stylesheet">
    <style nonce="<?php echo $csp_nonce; ?>">
        *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

        body {
            font-family: Inter, sans-serif;
            background: #f5f0f0;
            min-height: 100vh;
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
            padding-bottom: 5rem;
        }

        /* ── Status pill ─────────────────────────────────────────────── */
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
        .pill--blue   { background: #e3f2fd; color: #1565c0; }
        .pill--orange { background: #fff3e0; color: #e65100; }

        /* ── Info block ─────────────────────────────────────────────── */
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
            padding: .9rem 1rem;
        }
        .item-card-top {
            display: flex;
            align-items: center;
            gap: .75rem;
            margin-bottom: .65rem;
        }
        .item-card-icon {
            font-family: 'Material Symbols Outlined';
            font-size: 1.3rem;
            color: #800000;
            flex-shrink: 0;
            line-height: 1;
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
        .item-meta {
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
        .chip--on-loan  { background: #e3f2fd; color: #1565c0; }
        .chip--overdue  { background: #fdecea; color: #b71c1c; }

        /* Condition select row */
        .condition-row {
            display: flex;
            flex-direction: column;
            gap: .3rem;
        }
        .condition-label {
            font-size: .72rem;
            font-weight: 600;
            color: #666;
            text-transform: uppercase;
            letter-spacing: .04em;
        }
        .condition-select {
            width: 100%;
            padding: .65rem .9rem;
            border: 1px solid #d1d5db;
            border-radius: 8px;
            font-size: .95rem;
            font-family: Inter, sans-serif;
            background: #fff;
            color: #1a1a1a;
            cursor: pointer;
            appearance: none;
            -webkit-appearance: none;
            background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24'%3E%3Cpath fill='%23666' d='M7 10l5 5 5-5z'/%3E%3C/svg%3E");
            background-repeat: no-repeat;
            background-position: right .75rem center;
            padding-right: 2.5rem;
        }
        .condition-select:focus {
            outline: none;
            border-color: #800000;
            box-shadow: 0 0 0 3px rgba(128,0,0,.12);
        }

        /* ── Notice / hint ───────────────────────────────────────────── */
        .hint {
            display: flex;
            align-items: flex-start;
            gap: .5rem;
            font-size: .82rem;
            color: #666;
            background: #fafafa;
            border: 1px solid #ede5e5;
            border-radius: 10px;
            padding: .7rem .9rem;
            margin-bottom: .9rem;
            line-height: 1.5;
        }
        .hint .hint-icon {
            font-family: 'Material Symbols Outlined';
            font-size: 1rem;
            flex-shrink: 0;
            line-height: 1;
            margin-top: .1rem;
            color: #888;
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
            display: block;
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

        /* ── Desktop: center card when wide ─────────────────────────── */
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

<?php if (!$ret_row): ?>
    <!-- ── Error state ── -->
    <div class="page-header">
        <span class="header-icon">assignment_return</span>
        <div class="header-text">
            <h1>Return Checklist</h1>
            <p>PUPSync Equipment Lending</p>
        </div>
    </div>
    <div class="page-content">
        <div class="error-state">
            <span class="error-icon">error_outline</span>
            <h2>Cannot process return</h2>
            <p><?php echo htmlspecialchars($return_error !== '' ? $return_error : 'Invalid or already-used return token.'); ?></p>
            <a href="../admin-dashboard.php" class="btn-outline">Back to Dashboard</a>
        </div>
    </div>

<?php else: ?>
    <!-- ── Page header ── -->
    <div class="page-header">
        <span class="header-icon">assignment_return</span>
        <div class="header-text">
            <h1>Return Checklist</h1>
            <p>Record each item's condition</p>
        </div>
    </div>

    <div class="page-content">

        <!-- Status pill -->
        <div class="status-bar">
            <?php
                $has_overdue = false;
                foreach ($items_list_html as $it) {
                    if ($it['status'] === 'Overdue') { $has_overdue = true; break; }
                }
            ?>
            <?php if ($has_overdue): ?>
                <span class="pill pill--orange"><span class="pill-icon">warning</span> Overdue</span>
            <?php else: ?>
                <span class="pill pill--blue"><span class="pill-icon">assignment_return</span> Return Checklist</span>
            <?php endif; ?>
        </div>

        <!-- Borrower info block -->
        <div class="info-block">
            <div class="info-row">
                <span class="info-icon">person</span>
                <div>
                    <div class="info-label">Returning from</div>
                    <div class="info-value"><?php echo htmlspecialchars($ret_row['faculty_name']); ?></div>
                </div>
            </div>
        </div>

        <!-- Item list with condition selects -->
        <form id="returnForm" method="POST" action="../equipment-booking/api/partial-return.php">
            <input type="hidden" name="csrf_token" value="<?php echo htmlspecialchars($_SESSION['csrf_token'] ?? csrf_token()); ?>">
            <input type="hidden" name="token" value="<?php echo htmlspecialchars($token); ?>">

            <p class="section-label">Items</p>
            <div class="item-list">
                <?php foreach ($items_list_html as $item): ?>
                    <div class="item-card">
                        <div class="item-card-top">
                            <span class="item-card-icon">inventory_2</span>
                            <div class="item-info">
                                <div class="item-name"><?php echo htmlspecialchars($item['equipment_name']); ?></div>
                                <div class="item-meta">Qty: <?php echo (int)$item['borrow_qty']; ?></div>
                            </div>
                            <span class="status-chip <?php echo $item['status'] === 'Overdue' ? 'chip--overdue' : 'chip--on-loan'; ?>">
                                <?php echo htmlspecialchars($item['status']); ?>
                            </span>
                        </div>
                        <input type="hidden" name="item_token[<?php echo (int)$item['id']; ?>]" value="<?php echo htmlspecialchars($item['return_token'] !== '' ? $item['return_token'] : $token); ?>">
                        <div class="condition-row">
                            <span class="condition-label">Condition</span>
                            <select name="condition[<?php echo (int)$item['id']; ?>]" class="condition-select">
                                <option value="Good">Good</option>
                                <option value="Fair">Fair</option>
                                <option value="Damaged">Damaged</option>
                                <option value="Missing">Missing</option>
                            </select>
                        </div>
                    </div>
                <?php endforeach; ?>
            </div>

        </form>

        <div class="hint">
            <span class="hint-icon">info</span>
            <span>"Damaged" or "Missing" is recorded on this return and the faculty is sent a notice.</span>
        </div>

        <div id="returnResult" class="result" role="status"></div>

    </div><!-- .page-content -->

    <!-- Sticky action bar -->
    <div class="action-bar">
        <button type="submit" class="btn-primary" id="returnBtn" form="returnForm">Confirm Return</button>
        <a href="../admin-dashboard.php" class="back-link">Cancel — Back to Dashboard</a>
    </div>

<?php endif; ?>

</div><!-- .page-wrapper -->

<script nonce="<?php echo $csp_nonce; ?>">
(function () {
    var form = document.getElementById('returnForm');
    if (!form) return;
    var btn  = document.getElementById('returnBtn');
    var out  = document.getElementById('returnResult');
    form.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!btn) return;
        btn.disabled = true; btn.textContent = 'Saving...';
        fetch(form.action, { method: 'POST', credentials: 'same-origin', body: new FormData(form) })
            .then(function (r) { return r.json(); })
            .then(function (d) {
                if (d && d.success) {
                    out.className = 'result ok';
                    out.textContent = '✅ ' + (d.returned || 1) + ' item(s) marked as returned.';
                    form.style.display = 'none';
                } else {
                    out.className = 'result bad';
                    out.textContent = (d && (d.error || d.message)) || 'Could not process return.';
                    btn.disabled = false; btn.textContent = 'Confirm Return';
                }
            })
            .catch(function () {
                out.className = 'result bad';
                out.textContent = 'Network error. Please try again.';
                btn.disabled = false; btn.textContent = 'Confirm Return';
            });
    });
})();
</script>
</body>
</html>
