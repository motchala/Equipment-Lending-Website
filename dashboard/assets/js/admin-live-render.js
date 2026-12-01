/* ==========================================================================
   admin-live-render.js
   Real-time re-rendering for the admin dashboard.
   Polls ajax/poll-requests-data.php every 8 s and surgically updates
   only the DOM nodes that changed — zero page reloads, zero tab resets.
   
   HOW TO USE:
   Add this script tag at the bottom of admin-dashboard.php, AFTER
   admin-dashboard.js:
       <script src="admin-live-render.js"></script>
========================================================================== */

(function () {
    'use strict';

    const INTERVAL = 8000; // poll every 8 seconds
    let lastReturnTimestamp = null; // tracks last seen returned_at value

    /* ── Helpers ─────────────────────────────────────────────────────────── */

    function esc(str) {
        // Safely escape HTML — mirrors PHP htmlspecialchars
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    // A faculty who has not set their Faculty ID yet is stored under an internal
    // NOTSET-... placeholder (see shared/core/faculty-id.php): never show it.
    function fid(id) {
        return (!id || String(id).indexOf('NOTSET-') === 0) ? 'Not set' : id;
    }

    function fmtDate(dateStr) {
        // "2025-06-01" → "Jun 01, 2025"
        if (!dateStr) return '—';
        const d = new Date(dateStr + 'T00:00:00');
        return d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });
    }

    function isPast(dateStr, today) {
        return dateStr < today;
    }

    function showAdminToast(msg) {
        // Same pop-up alert as every other admin message (showToast in admin-dashboard.js);
        // a leading ✅ / ⚠️ / 🔔 in the text picks its colour and icon.
        if (typeof window.showToast === 'function') { window.showToast(msg); return; }
        // Fallback only if admin-dashboard.js has not loaded
        const t = document.getElementById('app-toast');
        if (!t) return;
        t.textContent = msg;
        t.classList.add('show');
        setTimeout(() => t.classList.remove('show'), 4500);
    }

    /* ── Row builders — produce the exact same HTML as admin-dashboard.php ─ */

    function buildOverrideBtn(id, status, equipment, borrower) {
        return `
        <button class="btn-action btn-override-req" data-action="open-override"
            data-request-id="${esc(id)}"
            data-request-status="${esc(status)}"
            data-equipment="${esc(equipment)}"
            data-borrower="${esc(borrower)}"
            title="Override this request">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" stroke-width="2" stroke-linecap="round"
                stroke-linejoin="round" width="14" height="14">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
            </svg>
        </button>`;
    }

    function buildEmptyRow(colspan, message, icon) {
        const svg = icon === 'clock'
            ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="40" height="40" style="display:block;margin:0 auto 10px;opacity:0.3;"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`
            : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="40" height="40" style="display:block;margin:0 auto 10px;opacity:0.3;"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 .49-3.51"/></svg>`;
        return `<tr><td colspan="${colspan}" class="text-muted" style="text-align:center;padding:3rem;">${svg}${esc(message)}</td></tr>`;
    }

    /* ── waiting-body ────────────────────────────────────────────────────── */
    function renderWaitingBody(rows, today) {
        if (!rows.length) return buildEmptyRow(7, 'No pending requests.', 'clock');

        return rows.map(r => {
            const past = isPast(r.borrow_date, today);
            const dateStyle = past ? 'color:var(--danger);font-weight:600;' : '';
            const pastLabel = past ? '<br><small style="font-size:0.68rem;">(Date Passed)</small>' : '';
            return `
            <tr>
                <td>${esc(fid(r.faculty_id))}</td>
                <td class="fw-bold">${esc(r.faculty_name)}</td>
                <td>${esc(r.equipment_name)}</td>
                <td style="${dateStyle}">${fmtDate(r.borrow_date)}${pastLabel}</td>
                <td>${fmtDate(r.return_date)}</td>
                <td><span class="status-pill pill-waiting">Pending</span></td>
                <td>${buildOverrideBtn(r.id, 'Waiting', r.equipment_name, r.faculty_name)}</td>
            </tr>`;
        }).join('');
    }

    /* ── return-body (Approved + Overdue items awaiting return) ─────────── */
    function renderReturnBody(rows) {
        if (!rows.length) return buildEmptyRow(8, 'No items awaiting return confirmation.', 'return');

        return rows.map(r => {
            const actualStatus = r.status === 'Overdue' ? 'Overdue' : 'Approved';
            const overdue = actualStatus === 'Overdue';
            const dueDateStyle = overdue ? 'color:var(--danger);font-weight:600;' : '';
            const overdueLabel = overdue ? '<br><small style="font-size:0.68rem;">(Overdue)</small>' : '';
            const pillClass = overdue ? 'pill-overdue' : 'pill-approved';
            const pillText = overdue ? 'Overdue' : 'Out on Loan';
            // Extended by the faculty member after it was due: keep that visible next to the new date
            const extN = Number(r.extension_count || 0);
            const extLabel = extN > 0
                ? `<br><small style="font-size:0.68rem;font-weight:400;" title="${esc('Originally due ' + (r.original_return_date ? fmtDate(r.original_return_date) : ''))}">Extended \u00d7${extN}</small>`
                : '';
            const confirmMsg = `Confirm that ${r.faculty_name.replace(/'/g, "\\'")} has returned the ${r.equipment_name.replace(/'/g, "\\'")}?`;

            return `
            <tr>
                <td>${esc(fid(r.faculty_id))}</td>
                <td class="fw-bold">${esc(r.faculty_name)}</td>
                <td>${esc(r.equipment_name)}</td>
                <td>${fmtDate(r.borrow_date)}</td>
                <td style="${dueDateStyle}">${fmtDate(r.return_date)}${overdueLabel}${extLabel}</td>
                <td><span class="status-pill ${pillClass}">${pillText}</span></td>
                <td class="action-cell">
                    <div class="action-btns">
                        <button type="button"
                            class="btn-return-confirm"
                            data-action="return-confirm"
                            data-request-id="${esc(r.id)}"
                            data-confirm-msg="${esc(confirmMsg)}"
                            title="Confirm item has been returned">
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"
                                stroke="currentColor" stroke-width="2.5" stroke-linecap="round"
                                stroke-linejoin="round" width="13" height="13">
                                <polyline points="1 4 1 10 7 10"/>
                                <path d="M3.51 15a9 9 0 1 0 .49-3.51"/>
                            </svg>
                            Returned
                        </button>
                    </div>
                </td>
                <td>${buildOverrideBtn(r.id, actualStatus, r.equipment_name, r.faculty_name)}</td>
            </tr>`;
        }).join('');
    }

    /* ── approved-list (Borrow History > Approved tab) ───────────────────── */
    function renderApprovedList(rows, today) {
        if (!rows.length) return buildEmptyRow(7, 'No approved requests.', 'return');

        return rows.map(r => `
            <tr>
                <td>${esc(fid(r.faculty_id))}</td>
                <td class="fw-bold">${esc(r.faculty_name)}</td>
                <td>${esc(r.equipment_name)}</td>
                <td>${fmtDate(r.borrow_date)}</td>
                <td>${fmtDate(r.return_date)}</td>
                <td><span class="status-pill pill-approved">Approved</span></td>
                <td>${buildOverrideBtn(r.id, 'Approved', r.equipment_name, r.faculty_name)}</td>
            </tr>`
        ).join('');
    }

    /* ── declined-list ───────────────────────────────────────────────────── */
    function renderDeclinedList(rows) {
        if (!rows.length) return buildEmptyRow(8, 'No declined requests.', 'return');

        return rows.map(r => `
            <tr>
                <td>${esc(fid(r.faculty_id))}</td>
                <td class="fw-bold">${esc(r.faculty_name)}</td>
                <td>${esc(r.equipment_name)}</td>
                <td>${fmtDate(r.borrow_date)}</td>
                <td>${fmtDate(r.return_date)}</td>
                <td><span class="status-pill pill-declined">Declined</span></td>
                <td class="text-muted" style="font-size:0.78rem;">${esc(r.reason ?? '—')}</td>
                <td>${buildOverrideBtn(r.id, 'Declined', r.equipment_name, r.faculty_name)}</td>
            </tr>`
        ).join('');
    }

    /* ── stat card values ────────────────────────────────────────────────── */
    function renderStats(stats) {
        // Stat values are plain text inside .stat-value divs.
        // We query them by their position within .stat-card and by the
        // adjacent .stat-label text — no IDs needed.
        document.querySelectorAll('.stat-card').forEach(card => {
            const label = (card.querySelector('.stat-label') || {}).textContent?.trim();
            const val = card.querySelector('.stat-value');
            if (!val) return;

            const map = {
                'Pending': stats.waiting,
                'Approved': stats.approved,
                'Overdue': stats.overdue,
                'Inventory Items': stats.inv_total,
                'Low Stock': stats.inv_low,
                'Total Requests': stats.total_req,
            };

            if (label in map && val.textContent.trim() !== String(map[label])) {
                // Briefly highlight the card to show it updated
                val.textContent = map[label];
                card.style.transition = 'box-shadow 0.3s';
                card.style.boxShadow = '0 0 0 2px var(--accent-maroon)';
                setTimeout(() => card.style.boxShadow = '', 1200);
            }
        });

        // Also update the "Pending Requests" badge in the Quick Actions panel
        const qaBadge = document.querySelector('.qa-btn[data-lending="waiting"] span');
        if (qaBadge) qaBadge.textContent = stats.waiting;
    }

    /* ── recent activity feed ────────────────────────────────────────────── */
    function renderActivity(activity) {
        const container = document.querySelector('.activity-container');
        if (!container) return;

        const dotMap = {
            Approved: 'dot-approved',
            Declined: 'dot-declined',
            Overdue: 'dot-overdue',
            Waiting: 'dot-waiting',
            Returned: 'dot-returned',
        };

        const items = activity.map(r => {
            const dotClass = dotMap[r.status] || 'dot-waiting';
            const dateLabel = new Date(r.request_date + 'T00:00:00')
                .toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
            return `
            <div class="activity-item">
                <div class="activity-dot ${dotClass}"></div>
                <div class="activity-info">
                    <h4>${esc(r.faculty_name)}</h4>
                    <p>${esc(r.equipment_name)} &mdash; ${esc(r.status)}</p>
                </div>
                <span class="activity-time">${dateLabel}</span>
            </div>`;
        }).join('');

        // Replace only the activity items, keep the heading
        const heading = container.querySelector('h3');
        container.innerHTML = '';
        if (heading) container.appendChild(heading);
        container.insertAdjacentHTML('beforeend', items || '<p style="color:var(--text-light);font-size:0.83rem;text-align:center;padding:1rem;">No activity yet.</p>');
    }

    /* ── Master render — called every poll cycle if data changed ─────────── */
    function applyUpdate(data) {
        const today = data.today;

        // 1. Update all four table bodies
        const waitingBody = document.getElementById('waiting-body');
        const returnBody = document.getElementById('return-body');
        const approvedList = document.getElementById('approved-list');
        const declinedList = document.getElementById('declined-list');

        if (waitingBody) waitingBody.innerHTML = renderWaitingBody(data.waiting, today);
        if (returnBody) returnBody.innerHTML = renderReturnBody(data.approved);
        if (approvedList) approvedList.innerHTML = renderApprovedList(data.approved, today);
        if (declinedList) declinedList.innerHTML = renderDeclinedList(data.declined);

        // 2. Update stat cards and quick-action badge
        renderStats(data.stats);

        // 3. Update the recent activity feed on the dashboard panel
        renderActivity(data.activity);
    }

    /* ── Polling loop ────────────────────────────────────────────────────── */
    function startPolling() {
        let pollBusy = false;      // never let slow responses pile up
        let pollAgain = false;     // retain live updates requested during an in-flight poll
        let lastSseAt = 0;         // when the SSE stream last pushed an update
        let lastPollAt = 0;        // when the data poll last ran
        let pollErrorLogged = false;

        function doPoll() {
            if (pollBusy) { pollAgain = true; return; }
            pollBusy = true;
            lastPollAt = Date.now();
            fetch('equipment-booking/api/poll-requests-data.php', {
                method: 'GET',
                credentials: 'same-origin',
                cache: 'no-store'
            })
                .then(function (r) {
                    if (r.status === 401) return null;
                    if (!r.ok) throw new Error('Admin data poll failed: HTTP ' + r.status);
                    return r.json();
                })
                .then(function (data) {
                    if (!data) return;
                    if (data.error || !data.stats) throw new Error('Admin data poll returned an invalid response.');
                    pollErrorLogged = false;

                    const prev = window._adminLastStats || {};
                    const curr = data.stats;

                    applyUpdate(data);

                    // Equipment > Loans is built by the server, not by this script: re-read it whenever
                    // request data changes so every loan status table stays current.
                    const sig = [curr.waiting, curr.approved, curr.overdue, curr.declined, curr.total_req, data.last_return || '', data.loans_sig || ''].join('|');
                    if (window._adminLoansSig === undefined) {
                        // The page can become stale between its PHP render and this first poll. Keep the
                        // signature unset until the live table has been refreshed successfully.
                        if (!document.hidden && typeof window.psRefreshLoansTable === 'function') {
                            window.psRefreshLoansTable().then(function (ok) {
                                if (ok) window._adminLoansSig = sig;
                            });
                        }
                    } else if (sig !== window._adminLoansSig && !document.hidden
                        && typeof window.psRefreshLoansTable === 'function') {
                        // Remember this state only once the table really refreshed, so a failed
                        // or skipped refresh is retried on the next poll instead of being lost.
                        window.psRefreshLoansTable().then(function (ok) { if (ok) window._adminLoansSig = sig; });
                    }

                    if (prev.waiting !== undefined && curr.waiting > prev.waiting) {
                        showAdminToast('🔔 A new borrow request was submitted.');
                    }
                    if (prev.approved !== undefined && curr.approved < prev.approved) {
                        showAdminToast('✅ An item was returned. Tables updated.');
                    }

                    // Refresh the inventory catalog when stock counts change (add/edit/archive)
                    const invSig = [curr.inv_total, curr.inv_low].join('|');
                    if (window._adminInvSig === undefined) {
                        window._adminInvSig = invSig;
                    } else if (invSig !== window._adminInvSig && !document.hidden
                        && typeof window.psRefreshInventoryTbody === 'function') {
                        window._adminInvSig = invSig;
                        window.psRefreshInventoryTbody();
                    }

                    window._adminLastStats = curr;
                })
                .catch(function (error) {
                    if (!pollErrorLogged) {
                        console.error('[PUPSync] Could not refresh admin equipment data.', error);
                        pollErrorLogged = true;
                    }
                })
                .then(function () {
                    pollBusy = false;
                    if (pollAgain) {
                        pollAgain = false;
                        doPoll();
                    }
                });
        }

        window.adminDoPoll = doPoll;   // expose globally for inventory/faculty AJAX callers

        // ── Live updates ──────────────────────────────────────────────────
        // SSE pushes changes the moment they happen. It can silently stop delivering on some hosts
        // (buffering, proxies, a stream that opens and then dies), and the browser will not report that
        // as a failure — so a timer ALWAYS runs as a safety net. While SSE is clearly alive (a healthy
        // stream pushes an update at every reconnect, at least once a minute) the timer stays quiet.
        // With the live hub (admin-live.js) a stream event just means "check what changed now"
        function onSseUpdate() {
            lastSseAt = Date.now();
            if (window._pupsyncAdminLive && typeof window._pupsyncAdminLive.nudge === 'function') window._pupsyncAdminLive.nudge();
            else doPoll();
        }

        if (window.PupSyncSSE && !window.PupSyncSSE.fallback) {
            PupSyncSSE.init({
                streams: [{ url: 'sse/api/admin-equipment.php', onUpdate: onSseUpdate }]
            });
        }

        setInterval(function () {
            if (document.hidden) return;                               // nobody is looking
            if (lastSseAt && Date.now() - lastSseAt < 75000) return;   // SSE is delivering
            // The live hub (admin-live.js) already reacts to every change; this slower pass only keeps the
            // time-based numbers (overdue counts, countdowns) honest. Without the hub it runs as before.
            var hub = window._pupsyncAdminLive;
            if (hub && typeof hub.healthy === 'function' && hub.healthy() && Date.now() - lastPollAt < 30000) return;
            doPoll();
        }, INTERVAL);

        // Coming back to the tab (or the window): catch up immediately
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) doPoll();
        });
        window.addEventListener('focus', function () { doPoll(); });

        doPoll();              // ← fire immediately on page load (always runs regardless of SSE)
    }

    /* ── Delegated handler for return-confirm buttons (rendered dynamically by renderReturnBody) ── */
    document.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-action="return-confirm"]');
        if (!btn) return;
        var reqId = btn.dataset.requestId;
        var msg = btn.dataset.confirmMsg || 'Confirm this item has been returned?';
        if (!confirm(msg)) return;
        btn.disabled = true;
        fetch('admin-dashboard.php?action=return_confirm&id=' + encodeURIComponent(reqId) + '&ajax=1', {
            credentials: 'same-origin'
        })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                btn.disabled = false;
                if (data.status === 'success') {
                    showAdminToast('✅ Return confirmed.');
                    if (typeof window.adminDoPoll === 'function') window.adminDoPoll(); // refresh the return-body table immediately
                } else {
                    showAdminToast('⚠️ ' + (data.message || 'Could not confirm return.'));
                }
            })
            .catch(function () {
                btn.disabled = false;
                showAdminToast('⚠️ Network error. Please try again.');
            });
    });

    // Kick off after the page is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startPolling);
    } else {
        startPolling();
    }

})();