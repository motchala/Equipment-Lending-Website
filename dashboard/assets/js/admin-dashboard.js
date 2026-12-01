(function () {
    'use strict';

    /* ── CSRF — reads the token already embedded in the page (emitted by
       PHP's csrf_field()) for fetch() calls that don't submit a real <form> ── */
    function getCsrfToken() {
        const el = document.querySelector('input[name="csrf_token"]');
        return el ? el.value : '';
    }

    /* ── localStorage helper ─────────────────────────────────── */
    const LS = {
        get: k => { try { return localStorage.getItem('adm_' + k); } catch (e) { return null; } },
        set: (k, v) => { try { localStorage.setItem('adm_' + k, String(v)); } catch (e) { } },
        del: k => { try { localStorage.removeItem('adm_' + k); } catch (e) { } },
        getJ: k => { try { return JSON.parse(localStorage.getItem('adm_' + k) || 'null'); } catch (e) { return null; } },
        setJ: (k, v) => { try { localStorage.setItem('adm_' + k, JSON.stringify(v)); } catch (e) { } }
    };

    /* ── Toast / pop-up alert ────────────────────────────────────
       Every admin snackbar is this one alert: a card at the bottom-centre of the
       screen (same design as the faculty "Borrowing Blocked" alert) with an icon,
       the message and a close button. It fades up, stays ~4.5 s, then disappears.
         showToast(msg)                        → type is worked out from the message
         showToast(msg, 'success' | 'error' | 'warning' | 'info')
         showToast(msg, ms) / showToast(msg, type, ms)   → custom time on screen
       A leading ✅ ⚠️ ❌ 🔔 in the message picks the type and is dropped (the alert
       draws its own icon). */
    let toastTimer;
    const TOAST_MS = 4500;
    const TOAST_ICONS = { info: 'info', success: 'check_circle', error: 'error', warning: 'warning', login: 'waving_hand' };

    function hideToast() {
        const t = document.getElementById('app-toast');
        if (!t) return;
        clearTimeout(toastTimer);
        t.classList.remove('show');
    }

    function showToast(msg, a, b) {
        const t = document.getElementById('app-toast');
        if (!t) return;

        let type = '', ms = TOAST_MS;
        [a, b].forEach(function (v) {
            if (typeof v === 'number') ms = v;
            else if (typeof v === 'string') type = v.toLowerCase();
        });
        // Older callers pass labels like 't-danger'
        if (type === 't-danger' || type === 'danger') type = 'error';
        else if (type === 'warn') type = 'warning';
        if (!TOAST_ICONS[type]) type = '';

        let text = String(msg == null ? '' : msg);
        const lead = text.match(/^\s*(✅|⚠️?|❌|🔔|ℹ️?)\s*/);
        if (lead) {
            text = text.slice(lead[0].length);
            if (!type) type = lead[1] === '✅' ? 'success' : (lead[1] === '❌' ? 'error' : (lead[1][0] === '⚠' ? 'warning' : 'info'));
        }
        if (!type) {
            if (/^(overdue alert|warning)\b/i.test(text)) type = 'warning';
            else if (/^error\b|^(could not|couldn[’']t|failed|network error|invalid|something went wrong)|\b(cannot be empty|is required|are allowed|please try again|please reload)\b/i.test(text)) type = 'error';
            else if (/\bsuccessfully\b/i.test(text)) type = 'success';
            else type = 'info';
        }

        t.textContent = '';
        t.dataset.type = type;
        t.setAttribute('role', (type === 'error' || type === 'warning') ? 'alert' : 'status');

        const ico = document.createElement('span');
        ico.className = 'material-symbols-outlined app-toast__icon';
        ico.setAttribute('aria-hidden', 'true');
        ico.textContent = TOAST_ICONS[type];

        const txt = document.createElement('span');
        txt.className = 'app-toast__text';
        txt.textContent = text;

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'app-toast__close';
        close.setAttribute('aria-label', 'Close');
        const closeIco = document.createElement('span');
        closeIco.className = 'material-symbols-outlined';
        closeIco.setAttribute('aria-hidden', 'true');
        closeIco.textContent = 'close';
        close.appendChild(closeIco);
        close.addEventListener('click', hideToast);

        t.appendChild(ico);
        t.appendChild(txt);
        t.appendChild(close);

        t.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(hideToast, ms);
    }

    let _notifToastQueue = [];
    let _notifToastActive = false;
    let _notifConnectionIssue = '';
    let _notifPolling = false;
    // Seed from the server-rendered feed and retain keys for this page session.
    const _notifToastSeenKeys = new Set(
        Array.from(document.querySelectorAll('#notifList .notif-item[data-notif-key]'))
            .map(card => card.dataset.notifKey)
            .filter(Boolean)
    );

    function _anQueueNotificationToasts(notifications) {
        notifications.forEach(n => {
            if (n && n.title) _notifToastQueue.push(String(n.title));
        });
        _anShowNextNotificationToast();
    }

    function _anShowNextNotificationToast() {
        if (_notifToastActive || !_notifToastQueue.length) return;
        _notifToastActive = true;
        showToast('New notification: ' + _notifToastQueue.shift(), 'info', 4500);
        setTimeout(() => {
            _notifToastActive = false;
            _anShowNextNotificationToast();
        }, 4800);
    }

    function _anReportNotificationIssue(error, forcedOffline) {
        const status = error && error.status;
        const issue = forcedOffline || (!navigator.onLine)
            ? 'offline'
            : error && error.name === 'AbortError' ? 'timeout'
                : status ? 'http-' + status : 'network';
        if (_notifConnectionIssue === issue) return;
        _notifConnectionIssue = issue;
        const message = issue === 'offline'
            ? 'You are offline. Notifications cannot be refreshed until your connection returns.'
            : issue === 'timeout'
                ? 'The notification request timed out. Check your connection and try again.'
                : status
                    ? 'Could not load notifications (HTTP ' + status + '). Please try again.'
                    : 'Could not connect to notifications. Check your connection and try again.';
        showToast(message, 'error');
    }

    function _anFetchWithTimeout(url, options) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        return fetch(url, Object.assign({}, options, { signal: controller.signal }))
            .finally(() => clearTimeout(timer));
    }

    /* -- Toast queue (welcome, overdue alert, room save/archive/restore results) --
       The server renders #toast-queue only when there is something to say:
       once after a real sign-in, or after a room redirect (?room_added=1 …).
       Messages are shown one after another through the normal toast, and the
       login splash (~4s) is waited out first. */
    (function initToastQueue() {
        const src = document.getElementById('toast-queue');
        if (!src) return;
        const msgs = Array.from(src.querySelectorAll('[data-msg]'))
            .map(function (n) {
                return {
                    text: n.getAttribute('data-msg'),
                    type: n.getAttribute('data-type') || '',
                    duration: Number(n.getAttribute('data-duration')) || 0
                };
            })
            .filter(function (message) { return Boolean(message.text); });
        const strip = (src.getAttribute('data-strip') || '').split(',').filter(Boolean);
        src.remove();

        // init() below (initView) still needs ?room_archived / ?room_restored to open the
        // right sub-panel, so only drop the params AFTER it has run — otherwise a refresh
        // would repeat the message. (Same timing trick as fixInventoryTab() in the PHP.)
        function afterInit(fn) {
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', function () { setTimeout(fn, 0); });
            } else {
                setTimeout(fn, 0);
            }
        }
        if (strip.length) {
            afterInit(function () {
                const p = new URLSearchParams(window.location.search);
                let changed = false;
                strip.forEach(function (k) { if (p.has(k)) { p.delete(k); changed = true; } });
                if (!changed) return;
                const qs = p.toString();
                window.history.replaceState(window.history.state, '',
                    window.location.pathname + (qs ? '?' + qs : '') + window.location.hash);
            });
        }

        if (!msgs.length) return;
        let i = 0;
        function next() {
            if (i >= msgs.length) return;
            const message = msgs[i++];
            const ms = message.duration || Math.min(5000, Math.max(4000, message.text.length * 45)); // queued login welcome toast stays longer
            showToast(message.text, message.type || ms, message.type ? ms : undefined);
            setTimeout(next, ms + 800); // let the toast fade out before the next one
        }
        let waited = 0;
        (function whenSplashGone() {
            if (document.getElementById('roleSplash') && waited < 7000) {
                waited += 150;
                setTimeout(whenSplashGone, 150);
                return;
            }
            setTimeout(next, 350);
        })();
    })();

    window.showToast = showToast; // exposed globally — inline <script> blocks
    // elsewhere in admin-dashboard.php (which run outside this closure) need
    // to call this too, e.g. to report a failed upload after a redirect.

    /* ── Theme DOM helpers ───────────────────────────────────── */
    function _applyThemeDOM(theme) {
        if (theme !== 'light' && theme !== 'dark') theme = 'light';   // Light / Dark only (High Contrast removed)
        document.documentElement.setAttribute('data-theme', theme);
        document.documentElement.style.removeProperty('--section-tint-start');
        document.documentElement.style.removeProperty('--section-tint-end');
        const map = { light: 'light', dark: 'dark', 'high-contrast': 'hc' };
        ['light', 'dark', 'hc'].forEach(k => {
            const el = document.getElementById('tp-' + k);
            if (el) el.classList.remove('sett-theme-sel');
        });
        const key = map[theme] || theme;
        const el = document.getElementById('tp-' + key);
        if (el) el.classList.add('sett-theme-sel');
    }

    function _applyAccentDOM(color, light) {
        document.querySelectorAll('.c-dot').forEach(d => d.classList.remove('selected'));
        const dot = document.querySelector('.c-dot[data-color="' + color + '"]');
        if (dot) dot.classList.add('selected');
        document.documentElement.style.setProperty('--accent-maroon', color);
        document.documentElement.style.setProperty('--accent-light', light);
        const r = parseInt(color.slice(1, 3), 16), g = parseInt(color.slice(3, 5), 16), b = parseInt(color.slice(5, 7), 16);
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        const alpha = isDark ? 0.13 : 0.09;
        document.documentElement.style.setProperty('--section-tint-start', `rgba(${r},${g},${b},${alpha})`);
        document.documentElement.style.setProperty('--section-tint-end', `rgba(${r},${g},${b},0)`);
    }

    /* ── Restore persisted state ─────────────────────────────── */
    function restoreState() {
        let theme = LS.get('theme');
        // High Contrast was removed: anyone who had it saved falls back to Light.
        if (theme && theme !== 'light' && theme !== 'dark') { theme = 'light'; LS.set('theme', theme); }
        if (theme && theme !== 'light') _applyThemeDOM(theme);

        const ac = LS.get('accentColor'), al = LS.get('accentLight');
        if (ac) _applyAccentDOM(ac, al || '#f3e5e6');

        // Notification Preferences are saved on the server per admin account now
        // (notifications/assets/js/notif-prefs.js + notifications/api/notif-prefs.php);
        // this only clears what the old browser-only toggles left behind.
        _applyNotifPrefsDOM();

        // Notification read/unread state is no longer a client-side guess —
        // it's rendered straight from tbl_notif_state on page load (see
        // notif-functions.php) and kept in sync via the notif-*.php AJAX
        // endpoints from here on. See the "Notifications (server-backed)"
        // section further down for markRead/delete/poll wiring.
    }

    /* ── Mobile sidebar drawer ───────────────────────────────── */
    function _closeMobileSidebar() {
        document.body.classList.remove('sidebar-open');
        const toggleBtn = document.getElementById('sidebarToggleBtn');
        if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
    }

    /* ── Phone view: desktop-only screens ────────────────────────
       On a phone (<html class="rx-mobile">, see the head script in admin-shell-top.php) these screens are not offered.
       Every road to them (sidebar, Dashboard shortcuts, ?view=, #tab-, refresh restore) ends in _switchTabDOM or
       switchSettMainTab, so the guard lives here. It is a convenience, not security: the server still checks the role
       on every request. admin-dashboard-mobile.js owns the wording (window.psDesktopOnlyNotice). */
    const PS_DESKTOP_ONLY_TABS = ['faculty', 'admins', 'imports', 'reports'];
    const PS_DESKTOP_ONLY_SETT = ['sett-arbitration', 'sett-data', 'sett-ratings'];
    function _psIsPhone() { return document.documentElement.classList.contains('rx-mobile'); }
    function _psDesktopOnlyNotice(what) {
        if (typeof window.psDesktopOnlyNotice === 'function') window.psDesktopOnlyNotice(what);
    }

    /* ── Tab switcher ────────────────────────────────────────── */
    function _switchTabDOM(tabName, clickedEl) {
        if (_psIsPhone() && PS_DESKTOP_ONLY_TABS.indexOf(tabName) !== -1) {
            // a real tap gets a short explanation; a silent restore (clickedEl === false) just lands on the Dashboard
            if (clickedEl !== false) _psDesktopOnlyNotice(tabName);
            tabName = 'dashboard';
            if (clickedEl !== false) clickedEl = null;
        }
        const panel = document.getElementById('panel-' + tabName);
        if (!panel) return;
        // A real tab switch ends the "restored screen" state (see admin-shell-bottom.php), so the new screen slides in as usual
        if (clickedEl !== false) document.documentElement.classList.remove('ps-restored');
        // Remember the screen for a soft refresh (backup for the #tab- part of the URL; see admin-shell-top.php)
        try { sessionStorage.setItem('adminCurrentTab', tabName); } catch (_) { }
        _syncBridgeCookies(tabName);
        // If the pre-paint script already activated this panel (no flash), skip
        // the remove-all/re-add cycle so the slideIn animation doesn't re-fire.
        const alreadyActive = panel && panel.classList.contains('active');
        if (!alreadyActive || clickedEl !== false) {
            document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
            if (panel) panel.classList.add('active');
        }
        document.querySelectorAll('.nav-item[data-tab]').forEach(b => b.classList.remove('active'));
        // Highlight the specific element that was clicked, or fall back to first match
        const btn = clickedEl || document.querySelector('.nav-item[data-tab="' + tabName + '"]');
        if (btn) btn.classList.add('active');
        // Settings lives inside the account menu, so mark the account toggle as the
        // current item too (it stays visually quiet while the menu is open).
        const acctToggle = document.getElementById('navAccountToggle');
        if (acctToggle) acctToggle.classList.toggle('active', tabName === 'settings');
        _closeMobileSidebar();
        // Write hash for F5 persistence. clickedEl === false signals a popstate / initView
        // restore — skip rewriting so we don't redundantly overwrite the hash or trigger loops.
        if (clickedEl !== false) {
            var newHash = '#tab-' + tabName;
            if (window.location.hash !== newHash) {
                history.replaceState(history.state, '', window.location.pathname + window.location.search + newHash);
            }
        }
    }

    /* ── Lending sub-nav ─────────────────────────────────────── */
    function switchLendingSub(subName) {
        document.querySelectorAll('.lending-sub').forEach(s => s.classList.remove('active'));
        document.querySelectorAll('.lending-nav-btn').forEach(b => b.classList.remove('active'));
        const sub = document.getElementById('lending-' + subName);
        const btn = document.querySelector('.lending-nav-btn[data-lending-nav="' + subName + '"]');
        if (sub) sub.classList.add('active');
        if (btn) btn.classList.add('active');
    }

    /* openOverlay/closeOverlay removed — Notifications (their last use)
       is now a proper ps-modal (see psOpenModal/psCloseModal below and
       the 'open-notif-modal' case in the click delegation switch). */

    /* ── Edit mode helpers ───────────────────────────────────── */
    function _enterEditMode() {
        const tableCard = document.getElementById('inv-table-card');
        if (tableCard) tableCard.classList.add('hidden');
        const regToggle = document.getElementById('registry-toggle-wrap');
        if (regToggle) regToggle.style.display = 'none';
        // Hide active registry panel so form is the only thing visible
        const regActive = document.getElementById('history-reg-active');
        if (regActive) regActive.classList.remove('active');
        const regArchived = document.getElementById('history-reg-archived');
        if (regArchived) regArchived.classList.remove('active');
        const addBtn = document.querySelector('.btn-add-item');
        if (addBtn) addBtn.style.display = 'none';
        const formWrap = document.getElementById('item-form-wrap');
        if (formWrap) { formWrap.classList.remove('hidden'); formWrap.classList.add('edit-mode'); }
    }

    function _exitEditMode() {
        const tableCard = document.getElementById('inv-table-card');
        if (tableCard) tableCard.classList.remove('hidden');
        const regToggle = document.getElementById('registry-toggle-wrap');
        if (regToggle) regToggle.style.display = '';
        const regActive = document.getElementById('history-reg-active');
        if (regActive) regActive.classList.add('active');
        const addBtn = document.querySelector('.btn-add-item');
        if (addBtn) addBtn.style.display = '';
        const formWrap = document.getElementById('item-form-wrap');
        if (formWrap) { formWrap.classList.remove('edit-mode'); formWrap.classList.add('hidden'); }
    }

    /* ── Account menu (sidebar footer) ───────────────────────────
       The avatar + name tab expands Scan Return / Notifications /
       Settings inline, directly under itself and above Log Out. */
    function setAccountMenuOpen(open) {
        const toggle = document.getElementById('navAccountToggle');
        const menu = document.getElementById('navAccountMenu');
        if (!toggle || !menu) return;
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        menu.classList.toggle('open', open);
    }

    /* ── Account / Help sub-tabs (nested inside the Settings tab) ── */
    /* switchHcTab (Help & FAQ sub-nav) removed — Help & FAQ is now a
       flat view (Common Questions + Contact Support), no nested
       Start/FAQ/Guides/About navigation. */

    /* switchAccTab (My Account sub-nav) removed — the account tab is
       now a single flat view with no nested Overview/Security/Sessions
       navigation. */

    /* ── Settings mega sub-tabs (My Account / Preferences / Borrowing
       Rules / Help & FAQ) — the streamlined consolidation of what used
       to be the Account overlay, Arbitration tab, and Help Center
       overlay. Scoped to #panel-settings so it never touches other
       tabs' sub-panels. ── */
    function switchSettMainTab(panelId) {
        const settPanel = document.getElementById('panel-settings');
        if (!settPanel) return;
        if (_psIsPhone() && PS_DESKTOP_ONLY_SETT.indexOf(panelId) !== -1) {
            _psDesktopOnlyNotice(panelId);
            panelId = 'sett-account';
        }
        settPanel.querySelectorAll(':scope > .rq-sub-panel').forEach(p => p.classList.remove('active'));
        const tabsWrap = document.getElementById('settMainTabs');
        if (tabsWrap) tabsWrap.querySelectorAll('.rq-sub-tab').forEach(t => t.classList.remove('active'));
        const panel = document.getElementById(panelId);
        if (panel) panel.classList.add('active');
        const btn = tabsWrap && tabsWrap.querySelector('[data-sett-panel="' + panelId + '"]');
        if (btn) btn.classList.add('active');
        if (panel) _saveSubView('settings', panelId);
    }

    /* ── Sub-tab memory for a soft refresh (F5) ─────────────────
       Settings and Facilities keep their open sub-tab per browser tab.
       Cleared by a hard refresh (see the head script in admin-shell-top.php). */
    function _saveSubView(key, val) {
        try {
            const s = JSON.parse(sessionStorage.getItem('adminSubView') || '{}');
            s[key] = val;
            sessionStorage.setItem('adminSubView', JSON.stringify(s));
        } catch (_) { }
        _syncBridgeCookies();
    }

    /* Cookies the server reads to paint the right screen from the first frame after a refresh (see the top of
       admin-shell-top.php). They only mirror the sessionStorage values above; a hard refresh clears them. */
    function _syncBridgeCookies(tab) {
        try {
            const s = JSON.parse(sessionStorage.getItem('adminSubView') || '{}');
            const secure = location.protocol === 'https:' ? '; Secure' : '';
            const put = function (name, value) {
                document.cookie = name + '=' + (value || '') + '; path=/; SameSite=Lax' + secure + (value ? '' : '; Max-Age=0');
            };
            if (tab) put('ps_admin_tab', tab);
            put('ps_sub_rooms', s.rooms);
            put('ps_sub_settings', s.settings);
        } catch (_) { }
    }

    function _restoreSubViews(tab) {
        try {
            const s = JSON.parse(sessionStorage.getItem('adminSubView') || '{}');
            if (tab === 'settings' && s.settings && document.getElementById(s.settings)) switchSettMainTab(s.settings);
            if (tab === 'rooms' && s.rooms && document.getElementById(s.rooms + '-panel')) switchRoomsTab(s.rooms);
        } catch (_) { }
    }

    /* ── Borrow History toggle ───────────────────────────────── */
    function switchHistoryTab(tabName) {
        document.querySelectorAll('.history-panel').forEach(p => p.classList.remove('active'));
        document.querySelectorAll('.history-toggle-btn').forEach(b => b.classList.remove('active'));
        const panel = document.getElementById('history-' + tabName);
        const btn = document.querySelector('.history-toggle-btn[data-history-tab="' + tabName + '"]');
        if (panel) panel.classList.add('active');
        if (btn) btn.classList.add('active');
    }

    /* ── Rooms Registry toggle (scoped to #panel-rooms) ─────────
       Separate from switchHistoryTab to avoid cross-tab interference —
       equipment and rooms live on different tabs so using global
       querySelectorAll('.history-panel') would deactivate the wrong panels. */
    function switchRoomsTab(tabName) {
        const roomsPanel = document.getElementById('panel-rooms');
        if (!roomsPanel) return;
        roomsPanel.querySelectorAll('.rooms-sub-panel').forEach(p => p.classList.remove('active'));
        roomsPanel.querySelectorAll('[data-rooms-tab]').forEach(b => b.classList.remove('active'));
        const activePanel = document.getElementById(tabName + '-panel');
        const activeBtn = roomsPanel.querySelector('[data-rooms-tab="' + tabName + '"]');
        if (activePanel) activePanel.classList.add('active');
        if (activeBtn) activeBtn.classList.add('active');
        if (activePanel) _saveSubView('rooms', tabName);
    }
    /* The Dashboard cards (a later script block) need to reach this helper. */
    window.switchRoomsTab = switchRoomsTab;

    /* switchSettTab (legacy Settings-overlay tab helper) removed —
       the overlay it served no longer exists; Settings navigation
       now goes through switchSettMainTab(). */

    /* ════════════════════════════════════════════════════════════
       NOTIFICATIONS (server-backed)
       The feed itself (which notifications exist) is computed live
       server-side from tbl_requests / tbl_room_issues / tbl_inventory
       — see notif-functions.php. This section only handles: marking
       read/deleted (persisted via equipment-booking/api/notif-*.php),
       filtering the visible list, navigating to the right screen when
       a notification is opened, and short-polling for new ones.
    ════════════════════════════════════════════════════════════════ */
    /* Select / bulk-action state for the Notifications modal (see the
       NOTIF-SELECT region below). Declared up here so every helper in this
       section can safely read it. */
    let _anSelectMode = false;   // "Select" mode on: rows toggle a checkbox instead of expanding
    let _anPending = null;       // { keys, text } while the inline delete confirmation is open
    let _anLastAnchor = null;    // last row clicked, for shift-click range select
    let _anBusy = 0;             // in-flight bulk requests (polling pauses while > 0)
    const _anSelected = new Set();

    function _anIsUnread(notification) {
        return notification.is_read !== true && notification.is_read !== 1 && notification.is_read !== '1';
    }

    function _getUnreadCount() {
        return document.querySelectorAll('#notifList .notif-item.unread').length;
    }

    function _updateBadges(count) {
        const uc = document.getElementById('unreadCount');
        if (uc) uc.textContent = count + ' unread';
        const up = document.getElementById('unreadPlural');
        if (up) up.textContent = count === 1 ? '' : 's';
        const markAllBtn = document.querySelector('[data-action="mark-all-read"]');
        if (markAllBtn) markAllBtn.disabled = (count === 0);
        const navDot = document.getElementById('navNotifDot');
        if (navDot) navDot.hidden = count <= 0;
        const unreadLabel = count > 0 ? ' \u2014 ' + count + ' unread' : '';
        const acctToggleEl = document.getElementById('navAccountToggle');
        if (acctToggleEl) acctToggleEl.setAttribute('aria-label', 'Account menu' + unreadLabel);
        document.querySelectorAll('.notif-btn-badge,.notif-badge').forEach(b => {
            const prev = parseInt(b.textContent, 10) || 0;
            if (count === 0) {
                b.style.display = 'none';
            } else {
                b.style.display = '';
                b.textContent = count;
                if (count > prev) {
                    b.classList.remove('notif-badge-pulse');
                    void b.offsetWidth; // restart animation
                    b.classList.add('notif-badge-pulse');
                }
            }
        });
    }

    /* Cheap, local recount of the filter-pill numbers (no network round-trip).
       Called after any local action (read / unread / delete / mark-all-read) and
       after every poll, so the numbers never lag behind what is in the list.
       Cards that are mid-removal, or in a category muted under Settings ->
       Notification Preferences, are not counted. */
    function _anMutedCats() {
        // Muted categories are filtered out on the server (they never reach the list),
        // so there is nothing to hide here any more.
        return [];
    }

    function _updateChipCounts() {
        const bar = document.getElementById('notifFilterChips');
        if (!bar) return;
        const muted = _anMutedCats();
        const counts = { all: 0, unread: 0, request: 0, overdue: 0, room: 0 };
        document.querySelectorAll('#notifList .notif-item[data-notif-key]:not(.notif-removing)').forEach(item => {
            if (muted.indexOf(item.dataset.cat) !== -1) return;
            counts.all++;
            if (item.classList.contains('unread')) counts.unread++;
            if (counts.hasOwnProperty(item.dataset.cat)) counts[item.dataset.cat]++;
        });
        const labels = { all: 'All', unread: 'Unread', request: 'Requests', overdue: 'Overdue', room: 'Facilities' };
        Object.keys(labels).forEach(cat => {
            const chip = bar.querySelector('.rq-filter-chip[data-notif-filter="' + cat + '"]');
            if (chip) chip.innerHTML = _esc(labels[cat]) + (counts[cat] > 0 ? ' <span class="notif-chip-count">' + counts[cat] + '</span>' : '');
        });
        _anRefreshChrome();
    }

    function _markCardRead(card) {
        if (!card.classList.contains('unread')) return;
        const key = card.dataset.notifKey;
        if (key) _anSetRead([key], true);
    }

    function _deleteCard(card) {
        const key = card.dataset.notifKey;
        if (key) _anDelete([key]);
    }

    function _showEmptyState() {
        const list = document.getElementById('notifList');
        if (!list || document.getElementById('notifEmptyState')) return;
        const div = document.createElement('div');
        div.className = 'ps-empty-state notif-empty-state';
        div.id = 'notifEmptyState';
        div.innerHTML = '<span class="material-symbols-outlined">notifications_off</span><p>You\'re all caught up. No notifications right now.</p>';
        list.appendChild(div);
    }

    /* ── Navigate to the screen a notification is about ─────────
       Different categories go different places on purpose:
         overdue  → Equipment > On Loan, Overdue filter, flash the row
         request  → Equipment > On Loan, Waiting filter, opens the exact
                     request's detail modal (same one the table uses)
         room     → Rooms tab, Issues sub-tab, opens the exact
                     issue's review modal
         system   → Inventory tab, scrolls to + flashes that item  */
    function _notifGoto(card) {
        const tab = card.dataset.linkTab;
        if (!tab) return;
        _markCardRead(card);
        psCloseModal('notifOverlay');

        if (tab === 'faculty') {
            // Password-reset request (Super Admin): open that faculty's account on its Reset password panel.
            _switchTabDOM('faculty');
            const email = card.dataset.linkEmail;
            if (email) setTimeout(() => { if (window.psFacOpenResetFor) window.psFacOpenResetFor(email); }, 150);
            return;
        }

        if (tab === 'rooms') {
            _switchTabDOM('rooms');
            if (card.dataset.linkSub) switchRoomsTab(card.dataset.linkSub);

            const issueId = card.dataset.linkIssueId;
            if (!issueId) return;
            setTimeout(() => {
                const reviewBtn = document.querySelector('[data-action="open-issue-review"][data-issue-id="' + issueId + '"]');
                if (reviewBtn) {
                    reviewBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    const row = reviewBtn.closest('tr');
                    if (row) {
                        row.classList.add('notif-target-flash');
                        setTimeout(() => row.classList.remove('notif-target-flash'), 1800);
                    }
                    setTimeout(() => reviewBtn.click(), 280);
                }
            }, 120);
        } else if (tab === 'inventory') {
            _switchTabDOM('inventory');
            if (card.dataset.linkSub === 'eq-onloan') {
                setTimeout(() => {
                    const loanPanel = document.querySelector('#eqTabs .rq-filter-chip[data-eq-panel="eq-onloan"]');
                    if (loanPanel) loanPanel.click();
                    const filter = document.querySelector('#eqLoanFilter [data-loan-filter="' + card.dataset.linkChip + '"]');
                    if (filter) filter.click();

                    const requestId = card.dataset.linkRequestId;
                    if (!requestId) return;
                    const row = document.querySelector('#eq-loan-table tr.eq-loan-row[data-id="' + requestId + '"]');
                    if (!row) return;
                    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    row.classList.add('notif-target-flash');
                    setTimeout(() => row.classList.remove('notif-target-flash'), 1800);
                    const trigger = row.querySelector('[data-eq-review]') || row.querySelector('[data-modal="ps-req-detail-modal"]');
                    if (card.dataset.linkChip === 'waiting' && trigger) setTimeout(() => trigger.click(), 280);
                }, 120);
                return;
            }
            const itemId = card.dataset.linkItemId;
            if (!itemId) return;
            setTimeout(() => {
                if (typeof window.psInventoryRevealRow === 'function') window.psInventoryRevealRow(itemId);
                const row = document.querySelector('.inv-row-item[data-item-id="' + itemId + '"]');
                if (!row) return;
                row.scrollIntoView({ behavior: 'smooth', block: 'center' });
                row.classList.add('notif-target-flash');
                setTimeout(() => row.classList.remove('notif-target-flash'), 1800);
            }, 120);
        }
    }

    function initNotifCards() {
        document.querySelectorAll('.notif-card').forEach(card => {
            if (card.dataset.notifWired) return;
            card.dataset.notifWired = '1';

            const mainRow = card.querySelector('.notif-card-main');
            if (mainRow) {
                mainRow.addEventListener('click', (e) => {
                    if (_anSelectMode) { _anToggleSelect(card, e.shiftKey); return; }
                    const isExpanded = card.classList.contains('expanded');
                    document.querySelectorAll('#notifList .notif-card.expanded').forEach(c => c.classList.remove('expanded'));
                    if (!isExpanded) {
                        card.classList.add('expanded');
                        _markCardRead(card);
                    }
                });
                mainRow.addEventListener('keydown', e => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); mainRow.click(); }
                });
            }
            const gotoBtn = card.querySelector('[data-notif-goto]');
            if (gotoBtn) {
                gotoBtn.addEventListener('click', e => { e.stopPropagation(); _notifGoto(card); });
            }
            const toggleBtn = card.querySelector('[data-notif-toggle-read]');
            if (toggleBtn) {
                toggleBtn.addEventListener('click', e => {
                    e.stopPropagation();
                    // currently unread -> mark read; currently read -> mark unread
                    _anSetRead([card.dataset.notifKey], card.classList.contains('unread'), true);
                });
            }
            const deleteBtn = card.querySelector('[data-notif-delete]');
            if (deleteBtn) {
                deleteBtn.addEventListener('click', e => { e.stopPropagation(); _deleteCard(card); });
            }
        });
    }

    const ANOTIF_BATCH_SIZE = 15;
    let _anLazyShown = ANOTIF_BATCH_SIZE;
    let _anLoadMoreButton = null;
    let _anLazyObserver = null;

    function _anLoadMore() {
        if (!_anLoadMoreButton || _anLoadMoreButton.hidden) return;
        _anLazyShown += ANOTIF_BATCH_SIZE;
        filterNotifs(_anActiveFilter(), true);
    }

    function _anEnsureLoadMore() {
        const list = document.getElementById('notifList');
        if (!list) return;
        _anLoadMoreButton = document.getElementById('notifLoadMore');
        if (!_anLoadMoreButton) {
            _anLoadMoreButton = document.createElement('button');
            _anLoadMoreButton.type = 'button';
            _anLoadMoreButton.id = 'notifLoadMore';
            _anLoadMoreButton.className = 'notif-load-more';
            _anLoadMoreButton.textContent = 'Load more notifications';
            _anLoadMoreButton.addEventListener('click', _anLoadMore);
            list.appendChild(_anLoadMoreButton);
        }
        if ('IntersectionObserver' in window && !_anLazyObserver) {
            _anLazyObserver = new IntersectionObserver(entries => {
                if (entries.some(entry => entry.isIntersecting)) _anLoadMore();
            }, { root: list, rootMargin: '0px 0px 140px 0px' });
            _anLazyObserver.observe(_anLoadMoreButton);
        }
    }

    function filterNotifs(cat, keepSelection) {
        const previousFilter = _anActiveFilter();
        // A selection / pending delete must never silently follow you to a different pill.
        if (!keepSelection) {
            _anSelected.clear();
            _anLastAnchor = null;
            _anPending = null;
        }
        document.querySelectorAll('.notif-filter-chips .rq-filter-chip').forEach(t => t.classList.remove('active'));
        const btn = document.querySelector('.notif-filter-chips .rq-filter-chip[data-notif-filter="' + cat + '"]');
        if (btn) btn.classList.add('active');
        else {
            // The active filter's chip vanished (its category emptied out
            // since it was picked) — fall back to "All" rather than showing
            // a stuck, unlabeled filter.
            cat = 'all';
            const allBtn = document.querySelector('.notif-filter-chips .rq-filter-chip[data-notif-filter="all"]');
            if (allBtn) allBtn.classList.add('active');
        }

        if (previousFilter !== cat) _anLazyShown = ANOTIF_BATCH_SIZE;
        const matches = _anCards().filter(item => {
            if (cat === 'all') return true;
            if (cat === 'unread') return item.classList.contains('unread');
            return item.dataset.cat === cat;
        });
        const visibleKeys = new Set(matches.slice(0, _anLazyShown).map(item => item.dataset.notifKey));
        const anyCardVisible = visibleKeys.size > 0;
        document.querySelectorAll('#notifList .notif-item').forEach(item => {
            const show = visibleKeys.has(item.dataset.notifKey);
            item.style.display = show ? '' : 'none';
        });
        document.querySelectorAll('#notifList .notif-group-label').forEach(label => {
            let anyVisible = false;
            let sib = label.nextElementSibling;
            while (sib && sib.classList.contains('notif-item')) {
                if (sib.style.display !== 'none') anyVisible = true;
                sib = sib.nextElementSibling;
            }
            label.style.display = anyVisible ? '' : 'none';
        });

        _anEnsureLoadMore();
        if (_anLoadMoreButton) {
            _anLoadMoreButton.hidden = matches.length <= _anLazyShown;
            _anLoadMoreButton.textContent = 'Load more notifications (' + Math.max(0, matches.length - _anLazyShown) + ' remaining)';
        }

        const filterEmpty = document.getElementById('notifFilterEmptyState');
        const hasAnyCardAtAll = !!document.querySelector('#notifList .notif-item');
        if (filterEmpty) filterEmpty.style.display = (hasAnyCardAtAll && !anyCardVisible) ? '' : 'none';
        _anRefreshChrome();
    }

    /* Keep the filter pills honest against live data after a poll. (Every pill
       is always rendered now, so this only has to refresh the numbers.) */
    function _syncFilterChips() {
        _updateChipCounts();
    }

    function markAllRead() {
        const keys = _anCards().filter(card => card.classList.contains('unread')).map(card => card.dataset.notifKey);
        if (!keys.length) { showToast('You\u2019re all caught up.'); return; }
        _anSetRead(keys, true).then(ok => { if (ok) showToast('All notifications marked as read.'); });
    }

    /* ▼ NOTIF-SELECT-BEGIN ───────────────────────────────────────────────────
       Select · Select all · Mark read / unread · Delete selected · Delete all
       Same behaviour as the faculty Notifications modal, working on the
       server-rendered cards above. Bulk writes go to api/notif-bulk.php. */
    function _anPlural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

    function _anCards() {
        return Array.from(document.querySelectorAll('#notifList .notif-item[data-notif-key]:not(.notif-removing)'));
    }

    function _anActiveFilter() {
        const a = document.querySelector('.notif-filter-chips .rq-filter-chip.active');
        return a ? a.dataset.notifFilter : 'all';
    }

    /* The cards the current pill is showing (muted categories never count). */
    function _anMatches() {
        const f = _anActiveFilter();
        const muted = _anMutedCats();
        return _anCards().filter(c => {
            if (muted.indexOf(c.dataset.cat) !== -1) return false;
            if (f === 'all') return true;
            if (f === 'unread') return c.classList.contains('unread');
            return c.dataset.cat === f;
        });
    }

    function _anReapplyFilter() { filterNotifs(_anActiveFilter(), true); }

    function _anBulk(action, keys) {
        const body = new URLSearchParams();
        body.set('action', action);
        body.set('csrf_token', getCsrfToken());
        keys.forEach(k => body.append('keys[]', k));
        _anBusy++;
        return _anFetchWithTimeout('notifications/api/notif-bulk.php', { method: 'POST', body: body, credentials: 'same-origin' })
            .then(r => r.json().catch(() => ({})).then(j => {
                if (!r.ok) {
                    const error = new Error(j.message || j.error || 'Request failed');
                    error.status = r.status;
                    throw error;
                }
                if (j.status !== 'success') throw new Error(j.message || j.error || 'Request failed');
                _notifConnectionIssue = '';
                return j;
            }))
            .finally(() => { _anBusy--; });
    }

    function _anApplyReadState(card, read) {
        card.classList.toggle('unread', !read);
        const dot = card.querySelector('.unread-dot');
        if (dot) dot.style.display = '';
        const btn = card.querySelector('[data-notif-toggle-read]');
        if (btn) {
            const ic = btn.querySelector('.material-symbols-outlined');
            if (ic) ic.textContent = read ? 'mark_email_unread' : 'drafts';
            const lb = btn.querySelector('[data-notif-toggle-label]');
            if (lb) lb.textContent = read ? 'Mark as unread' : 'Mark as read';
        }
    }

    /* Optimistic: the list updates instantly, the server follows. */
    function _anSetRead(keys, read) {
        const cards = _anCards().filter(c => keys.indexOf(c.dataset.notifKey) !== -1 && c.classList.contains('unread') === read);
        if (!cards.length) return Promise.resolve(true);
        cards.forEach(c => _anApplyReadState(c, read));
        _updateBadges(_getUnreadCount());
        _updateChipCounts();
        _anReapplyFilter();
        return _anBulk(read ? 'mark_read' : 'mark_unread', cards.map(c => c.dataset.notifKey))
            .then(() => true)
            .catch(error => {
                cards.forEach(c => _anApplyReadState(c, !read));
                _updateBadges(_getUnreadCount());
                _updateChipCounts();
                _anReapplyFilter();
                _anReportNotificationIssue(error);
                _notifPoll();
                return false;
            });
    }

    function _anDelete(keys) {
        const doomed = _anCards().filter(c => keys.indexOf(c.dataset.notifKey) !== -1);
        if (!doomed.length) return Promise.resolve(true);
        const gone = new Set(doomed.map(c => c.dataset.notifKey));
        const unreadLeft = _anCards().filter(c => !gone.has(c.dataset.notifKey) && c.classList.contains('unread')).length;
        gone.forEach(k => _anSelected.delete(k));
        doomed.forEach(c => _deleteCardSilent(c));
        _updateBadges(unreadLeft);
        _updateChipCounts();
        return _anBulk('delete', Array.from(gone))
            .then(() => {
                showToast(gone.size === 1 ? 'Notification deleted.' : _anPlural(gone.size, 'notification') + ' deleted.');
                return true;
            })
            .catch(error => {
                doomed.forEach(card => {
                    if (card._notifRemoveTimer) clearTimeout(card._notifRemoveTimer);
                    card._notifRemoveTimer = null;
                    card.classList.remove('notif-removing');
                });
                _anReapplyFilter();
                _updateChipCounts();
                _anReportNotificationIssue(error);
                _notifPoll();
                return false;
            });
    }

    function _anToggleSelect(card, range) {
        const key = card.dataset.notifKey;
        if (range && _anLastAnchor) {
            const list = _anMatches();
            const a = list.findIndex(c => c.dataset.notifKey === _anLastAnchor);
            const b = list.findIndex(c => c.dataset.notifKey === key);
            if (a > -1 && b > -1) {
                for (let i = Math.min(a, b); i <= Math.max(a, b); i++) _anSelected.add(list[i].dataset.notifKey);
                _anRefreshChrome();
                return;
            }
        }
        if (_anSelected.has(key)) _anSelected.delete(key); else _anSelected.add(key);
        _anLastAnchor = key;
        _anRefreshChrome();
    }

    function _anEnterSelect() {
        _anSelectMode = true;
        _anPending = null;
        document.querySelectorAll('#notifList .notif-card.expanded').forEach(c => c.classList.remove('expanded'));
        _anRefreshChrome();
    }

    function _anExitSelect() {
        _anSelectMode = false;
        _anSelected.clear();
        _anLastAnchor = null;
        _anPending = null;
        _anRefreshChrome();
    }

    function _anSelectAll() {
        const list = _anMatches();
        const all = list.length > 0 && list.every(c => _anSelected.has(c.dataset.notifKey));
        list.forEach(c => { if (all) _anSelected.delete(c.dataset.notifKey); else _anSelected.add(c.dataset.notifKey); });
        _anRefreshChrome();
    }

    function _anAskDelete(keys, text) {
        if (!keys.length) return;
        _anPending = { keys: keys.slice(), text: text };
        _anRefreshChrome();
    }

    /* Everything outside the cards that depends on the data: footer buttons,
       selection bar, confirm strip, row checkboxes. Cheap -- safe to call often. */
    function _anRefreshChrome() {
        const list = document.getElementById('notifList');
        if (!list) return;
        const muted = _anMutedCats();
        const cards = _anCards().filter(c => muted.indexOf(c.dataset.cat) === -1);

        if (_anSelectMode && cards.length === 0) { _anSelectMode = false; _anSelected.clear(); _anPending = null; }
        const live = new Set(_anCards().map(c => c.dataset.notifKey));
        Array.from(_anSelected).forEach(k => { if (!live.has(k)) _anSelected.delete(k); });

        const matches = _anMatches();
        const matchKeys = new Set(matches.map(c => c.dataset.notifKey));
        const selCount = matches.filter(c => _anSelected.has(c.dataset.notifKey)).length;

        list.classList.toggle('is-selecting', _anSelectMode);
        _anCards().forEach(c => {
            const on = _anSelectMode && _anSelected.has(c.dataset.notifKey) && matchKeys.has(c.dataset.notifKey);
            c.classList.toggle('is-selected', on);
            const row = c.querySelector('.notif-card-main');
            if (row) {
                if (_anSelectMode) {
                    row.setAttribute('role', 'checkbox');
                    row.setAttribute('aria-checked', on ? 'true' : 'false');
                } else {
                    row.setAttribute('role', 'button');
                    row.removeAttribute('aria-checked');
                }
            }
        });

        const selectBtn = document.getElementById('notifSelectBtn');
        if (selectBtn) {
            selectBtn.disabled = !_anSelectMode && cards.length === 0;
            selectBtn.setAttribute('aria-pressed', _anSelectMode ? 'true' : 'false');
            const lbl = document.getElementById('notifSelectLbl');
            if (lbl) lbl.textContent = _anSelectMode ? 'Done' : 'Select';
            const ic = selectBtn.querySelector('.material-symbols-outlined');
            if (ic) ic.textContent = _anSelectMode ? 'close' : 'select_all';
        }
        const delAll = document.getElementById('notifDeleteAllBtn');
        if (delAll) {
            delAll.hidden = !_anSelectMode;
            delAll.disabled = matches.length === 0;
            const tail = delAll.lastChild;
            if (tail && tail.nodeType === 3) tail.nodeValue = ' Delete all' + (_anActiveFilter() === 'all' ? '' : ' (' + matches.length + ')');
        }
        const selBar = document.getElementById('notifSelBar');
        if (selBar) selBar.hidden = !_anSelectMode;
        const selCountEl = document.getElementById('notifSelCount');
        if (selCountEl) selCountEl.textContent = selCount + ' selected';
        const selAll = document.getElementById('notifSelectAll');
        if (selAll) {
            selAll.checked = matches.length > 0 && selCount === matches.length;
            selAll.indeterminate = selCount > 0 && selCount < matches.length;
            selAll.disabled = matches.length === 0;
        }
        document.querySelectorAll('#notifSelBar [data-needs-sel]').forEach(b => { b.disabled = selCount === 0; });

        const conf = document.getElementById('notifConfirm');
        if (conf) {
            conf.hidden = !_anPending;
            const ct = document.getElementById('notifConfirmText');
            if (ct && _anPending) ct.textContent = _anPending.text;
        }
    }

    (function initNotifSelect() {
        const overlay = document.getElementById('notifOverlay');
        if (!overlay) return;

        overlay.addEventListener('click', function (e) {
            const b = e.target.closest('[data-nbar]');
            if (!b || b.disabled) return;
            const matches = _anMatches();
            const selKeys = matches.filter(c => _anSelected.has(c.dataset.notifKey)).map(c => c.dataset.notifKey);
            switch (b.dataset.nbar) {
                case 'select':
                    if (_anSelectMode) _anExitSelect(); else _anEnterSelect();
                    break;
                case 'mark-read':
                    _anSetRead(selKeys, true).then(ok => { if (ok) showToast(_anPlural(selKeys.length, 'notification') + ' marked as read.'); });
                    break;
                case 'mark-unread':
                    _anSetRead(selKeys, false).then(ok => { if (ok) showToast(_anPlural(selKeys.length, 'notification') + ' marked as unread.'); });
                    break;
                case 'delete-selected':
                    _anAskDelete(selKeys, 'Delete ' + (selKeys.length === 1 ? 'the selected notification' : selKeys.length + ' selected notifications') + '? This can\u2019t be undone.');
                    break;
                case 'delete-all': {
                    const keys = matches.map(c => c.dataset.notifKey);
                    const f = _anActiveFilter();
                    const scope = f === 'all' ? '' : ' ' + f;
                    _anAskDelete(keys, 'Delete all ' + (keys.length === 1 ? '1' + scope + ' notification' : keys.length + scope + ' notifications') + '? This can\u2019t be undone.');
                    break;
                }
                case 'confirm-cancel':
                    _anPending = null;
                    _anRefreshChrome();
                    break;
                case 'confirm-ok': {
                    if (!_anPending) break;
                    const keys = _anPending.keys;
                    _anPending = null;
                    _anRefreshChrome();
                    _anDelete(keys);
                    break;
                }
            }
        });

        const selAllBox = document.getElementById('notifSelectAll');
        if (selAllBox) selAllBox.addEventListener('change', _anSelectAll);

        // Shift-click selects a range -- don't start a text selection while doing it
        const listEl = document.getElementById('notifList');
        if (listEl) {
            listEl.addEventListener('mousedown', function (e) { if (e.shiftKey && _anSelectMode) e.preventDefault(); });
        }

        // Esc: close the delete confirmation first, then leave Select mode, before anything else sees it
        document.addEventListener('keydown', function (e) {
            if (e.key !== 'Escape' || !overlay.classList.contains('ps-modal-open')) return;
            if (_anPending) { e.preventDefault(); e.stopPropagation(); _anPending = null; _anRefreshChrome(); }
            else if (_anSelectMode) { e.preventDefault(); e.stopPropagation(); _anExitSelect(); }
        }, true);

        // However the modal gets closed (X, backdrop, navigating to a notification), leave Select mode behind
        if (typeof MutationObserver === 'function') {
            new MutationObserver(function () {
                if (!overlay.classList.contains('ps-modal-open') && (_anSelectMode || _anPending || _anSelected.size)) _anExitSelect();
            }).observe(overlay, { attributes: true, attributeFilter: ['class'] });
        }

        _anRefreshChrome();
    })();
    /* ▲ NOTIF-SELECT-END ──────────────────────────────────────────────────── */

    /* ── Poll for genuinely new notifications (new request submitted,
       item went overdue, room issue reported, stock dropped, etc.)
       without a full page reload. Only adds/removes cards + updates
       badges; never disturbs a card the admin has expanded. ── */
    function _buildNotifCardEl(n) {
        const wrap = document.createElement('div');
        const unread = _anIsUnread(n);
        wrap.className = 'notif-item notif-card notif-fresh' + (n.urgent ? ' notif-urgent' : '') + (unread ? ' unread' : '');
        wrap.dataset.cat = n.cat;
        wrap.dataset.notifKey = n.key;
        wrap.dataset.notifSig = n.sig || '';
        wrap.dataset.linkTab = (n.link && n.link.tab) || '';
        wrap.dataset.linkChip = (n.link && n.link.chip) || '';
        wrap.dataset.linkSub = (n.link && n.link.sub) || '';
        wrap.dataset.linkRequestId = (n.link && n.link.request_id) || '';
        wrap.dataset.linkIssueId = (n.link && n.link.issue_id) || '';
        wrap.dataset.linkEmail = (n.link && n.link.email) || '';
        wrap.dataset.linkItemId = (n.link && n.link.item_id) || '';

        const detailRows = (n.detail || []).map(d =>
            '<div class="ps-detail-item"><div class="ps-detail-label">' + _esc(d.label) +
            '</div><div class="ps-detail-value"' + (d.danger ? ' style="color:var(--danger);font-weight:700;"' : '') +
            '>' + _esc(String(d.value)) + '</div></div>'
        ).join('');

        wrap.innerHTML =
            '<div class="notif-card-main" role="button" tabindex="0">' +
            '<span class="anotif-check" aria-hidden="true"><span class="material-symbols-outlined">check</span></span>' +
            '<div class="notif-icon ' + _esc(n.icon_class) + '"><span class="material-symbols-outlined">' + _esc(n.icon) + '</span></div>' +
            '<div class="notif-body-wrap"><h4>' + _esc(n.title) + '</h4><p>' + n.body + '</p></div>' +
            '<div class="notif-meta"><span class="notif-time">' + _esc(n.time_label) + '</span><div class="unread-dot"></div>' +
            '<span class="material-symbols-outlined notif-chevron">expand_more</span></div>' +
            '</div>' +
            '<div class="notif-card-detail"><div class="ps-detail-grid">' + detailRows + '</div>' +
            '<div class="notif-card-actions">' +
            '<button type="button" class="ps-btn ps-btn--primary ps-btn--sm" data-notif-goto><span class="material-symbols-outlined">visibility</span>' + _esc(n.view_label) + '</button>' +
            '<button type="button" class="ps-btn ps-btn--ghost ps-btn--sm notif-toggle-read-btn" data-notif-toggle-read><span class="material-symbols-outlined">' + (unread ? 'drafts' : 'mark_email_unread') + '</span><span data-notif-toggle-label>' + (unread ? 'Mark as read' : 'Mark as unread') + '</span></button>' +
            '<button type="button" class="ps-btn ps-btn--ghost ps-btn--sm notif-delete-btn" data-notif-delete title="Delete notification"><span class="material-symbols-outlined">delete</span>Delete</button>' +
            '</div></div>';
        return wrap;
    }

    function _esc(s) {
        const d = document.createElement('div');
        d.textContent = s == null ? '' : s;
        return d.innerHTML;
    }

    function _notifPoll() {
        // Don't reshuffle the list under the admin's hands: pause while a bulk
        // action is in flight or a delete confirmation is open.
        if (_anBusy > 0 || _anPending || _notifPolling) return;
        _notifPolling = true;
        _anFetchWithTimeout('notifications/api/notif-list.php', { cache: 'no-store', credentials: 'same-origin' })
            .then(r => r.json().catch(() => null).then(data => {
                if (!r.ok) {
                    const error = new Error('Notification request failed.');
                    error.status = r.status;
                    throw error;
                }
                if (!data || data.status !== 'success' || !Array.isArray(data.notifications)) {
                    throw new Error('Notification response was invalid.');
                }
                return data;
            }))
            .then(data => {
                _notifConnectionIssue = '';
                const list = document.getElementById('notifList');
                if (!list) return;

                const serverKeys = new Set(data.notifications.map(n => n.key));
                const domCards = list.querySelectorAll('.notif-item[data-notif-key]');

                // Remove cards for notifications that no longer exist server-side
                // (e.g. the request was approved/declined by another admin tab,
                // or the item's stock was replenished) — but never touch one the
                // admin currently has expanded, mid-review.
                domCards.forEach(card => {
                    if (!serverKeys.has(card.dataset.notifKey) && !card.classList.contains('expanded')) {
                        _deleteCardSilent(card);
                    }
                });

                // A merged card whose content changed (e.g. "2 items" -> "3 items") is rebuilt in place,
                // unless the admin has it expanded.
                let addedAny = false;
                data.notifications.forEach(n => {
                    const card = list.querySelector('.notif-item[data-notif-key="' + n.key + '"]');
                    if (card && n.sig && card.dataset.notifSig !== n.sig && !card.classList.contains('expanded') && !card.classList.contains('notif-removing')) {
                        card.replaceWith(_buildNotifCardEl(n));
                        addedAny = true;
                    }
                });

                // Add cards for genuinely new notifications, newest group-appropriate spot.
                const existingKeys = new Set(Array.from(list.querySelectorAll('.notif-item[data-notif-key]')).map(c => c.dataset.notifKey));
                const newNotifications = [];
                data.notifications.forEach(n => {
                    if (!n || !n.key) return;
                    if (!_notifToastSeenKeys.has(n.key)) newNotifications.push(n);
                    _notifToastSeenKeys.add(n.key);
                });
                data.notifications.forEach(n => {
                    if (existingKeys.has(n.key)) return;
                    addedAny = true;
                    const el = _buildNotifCardEl(n);
                    const groupLabel = Array.from(list.querySelectorAll('.notif-group-label')).find(g => g.textContent.trim().indexOf(n.group_label) === 0);
                    if (groupLabel) {
                        groupLabel.insertAdjacentElement('afterend', el);
                    } else {
                        const div = document.createElement('div');
                        div.className = 'notif-group-label' + (n.group_danger ? ' notif-group-label--danger' : '');
                        div.innerHTML = '<span class="material-symbols-outlined">' + _esc(n.group_icon) + '</span>' + _esc(n.group_label);
                        list.insertBefore(div, list.firstChild);
                        div.insertAdjacentElement('afterend', el);
                    }
                });
                data.notifications.forEach(n => {
                    const card = list.querySelector('.notif-item[data-notif-key="' + n.key + '"]');
                    if (!card || card.classList.contains('notif-removing')) return;
                    const unread = _anIsUnread(n);
                    if (card.classList.contains('unread') !== unread) _anApplyReadState(card, !unread);
                });
                _syncFilterChips(data.notifications);
                if (addedAny) {
                    const empty = document.getElementById('notifEmptyState');
                    if (empty) empty.remove();
                    initNotifCards();
                }
                const activeFilter = document.querySelector('.notif-filter-chips .rq-filter-chip.active');
                filterNotifs(activeFilter ? activeFilter.dataset.notifFilter : 'all', true);

                _updateBadges(data.unread_count);
                _anQueueNotificationToasts(newNotifications);
            })
            .catch(error => _anReportNotificationIssue(error))
            .finally(() => { _notifPolling = false; });
    }

    function _deleteCardSilent(card) {
        card.classList.add('notif-removing');
        card._notifRemoveTimer = setTimeout(() => {
            card._notifRemoveTimer = null;
            const group = card.previousElementSibling && card.previousElementSibling.classList.contains('notif-group-label')
                ? card.previousElementSibling : null;
            card.remove();
            if (group) {
                const next = group.nextElementSibling;
                if (!next || !next.classList.contains('notif-item')) group.remove();
            }
            if (!document.querySelector('#notifList .notif-item')) _showEmptyState();
            _anReapplyFilter();
            _updateChipCounts();
        }, 220);
    }

    /* ── Settings ────────────────────────────────────────────── */
    function applyTheme(theme) { _applyThemeDOM(theme); LS.set('theme', theme); showToast('Theme: ' + theme.charAt(0).toUpperCase() + theme.slice(1)); }
    function applyAccent(color, light) { _applyAccentDOM(color, light); LS.set('accentColor', color); LS.set('accentLight', light); showToast('Accent color updated!'); }
    /* Notification Preferences used to be browser-only (localStorage + an injected
       stylesheet that merely hid cards). They are now saved per admin on the server and
       applied there, so this just removes the old stylesheet and stored keys, otherwise a
       stale 'off' from the old toggles would keep hiding cards the server still sends. */
    function _applyNotifPrefsDOM() {
        const s = document.getElementById('notifPrefStyle');
        if (s) s.remove();
        ['notifPrefRequests', 'notifPrefOverdue', 'notifPrefRoom'].forEach(k => LS.del(k));
    }

    function resetAllSettings() {
        applyTheme('light');

        // Notification preferences live on the server: put every switch back on there.
        if (window.PSNotifPrefs) window.PSNotifPrefs.reset();
        _applyNotifPrefsDOM();

        LS.del('showAssetIds'); LS.del('verboseErrors');

        applyAccent('#600302', '#f3e5e6');
        ['theme', 'accentColor', 'accentLight', 'fontSize', 'reduceMotion', 'focusRing'].forEach(k => LS.del(k));
        document.documentElement.style.removeProperty('font-size');
        showToast('All settings reset to defaults.');
    }

    /* ── Profile edit ────────────────────────────────────────── */
    function _computeInitials(name) {
        const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
        if (!parts.length) return '';
        let ini = parts[0].charAt(0).toUpperCase();
        if (parts.length > 1) ini += parts[parts.length - 1].charAt(0).toUpperCase();
        return ini;
    }

    function toggleProfileEdit() {
        const eb = document.getElementById('editProfileBtn');
        const sb = document.getElementById('saveProfileBtn');
        const cb = document.getElementById('cancelProfileBtn');
        if (eb) eb.style.display = 'none';
        if (sb) sb.style.display = 'flex';
        if (cb) cb.style.display = 'flex';
        document.querySelectorAll('[data-profile-edit-gated]').forEach(button => {
            button.disabled = false;
            button.removeAttribute('aria-hidden');
            button.removeAttribute('tabindex');
        });
        const card = document.getElementById('profileInfoCard');
        if (card) card.dataset.editing = 'true';
        document.querySelectorAll('[data-field]').forEach(span => {
            const key = span.dataset.field;
            const input = document.querySelector('[data-input="' + key + '"]');
            if (!input) return;
            input.disabled = false;
            if (span.classList.contains('empty')) input.value = '';
        });
    }

    function cancelProfileEdit() {
        const eb = document.getElementById('editProfileBtn');
        const sb = document.getElementById('saveProfileBtn');
        const cb = document.getElementById('cancelProfileBtn');
        if (eb) eb.style.display = 'flex';
        if (sb) sb.style.display = 'none';
        if (cb) cb.style.display = 'none';
        document.querySelectorAll('[data-profile-edit-gated]').forEach(button => {
            button.disabled = true;
            button.setAttribute('aria-hidden', 'true');
            button.setAttribute('tabindex', '-1');
        });
        const card = document.getElementById('profileInfoCard');
        if (card) delete card.dataset.editing;
        document.querySelectorAll('[data-input]').forEach(input => {
            input.disabled = true;
        });
    }

    function saveProfileEdit() {
        const nameInput = document.querySelector('[data-input="admin_name"]');
        const emailInput = document.querySelector('[data-input="admin_email"]');
        const saveBtn = document.getElementById('saveProfileBtn');

        const name = nameInput ? nameInput.value.trim() : '';
        const email = emailInput ? emailInput.value.trim() : '';

        if (!name) { showToast('Display name cannot be empty.'); return; }
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showToast('Please enter a valid email address.'); return; }

        if (saveBtn) saveBtn.disabled = true;

        const fd = new FormData();
        fd.append('ajax_action', 'update_profile');
        fd.append('admin_name', name);
        fd.append('admin_email', email);
        fd.append('csrf_token', getCsrfToken());

        fetch('admin-dashboard.php', { method: 'POST', body: fd })
            .then(r => r.json())
            .then(data => {
                if (data.status === 'success') {
                    const nameSpan = document.querySelector('[data-field="admin_name"]');
                    if (nameSpan) { nameSpan.textContent = data.admin_name; nameSpan.classList.remove('empty'); }
                    const emailSpan = document.querySelector('[data-field="admin_email"]');
                    if (emailSpan) { emailSpan.textContent = data.admin_email; emailSpan.classList.remove('empty'); }

                    // Reflect the change everywhere else the admin's name/initials
                    // appear on this page (sidebar, hero, greeting) without
                    // requiring a reload.
                    document.querySelectorAll('.u-name, .dd-name, .nav-account-name, .ov-hero-name').forEach(el => { el.textContent = data.admin_name; });
                    const greetEl = document.getElementById('greetName');
                    if (greetEl) greetEl.textContent = (data.admin_name || '').split(' ')[0] || greetEl.textContent;
                    const initials = _computeInitials(data.admin_name);
                    if (initials) {
                        document.querySelectorAll('.nav-account-avatar, .dd-avatar, #dashAvatarBtn').forEach(el => { el.textContent = initials; });
                    }

                    // The database is now the source of truth for these fields —
                    // drop any stale locally-cached copy from before this fix.
                    LS.del('prof_admin_name');
                    LS.del('prof_admin_email');

                    cancelProfileEdit();
                    showToast('Profile updated successfully!');
                } else {
                    showToast(data.message || 'Could not save changes. Please try again.');
                }
            })
            .catch(() => showToast('Network error — please check your connection and try again.'))
            .finally(() => { if (saveBtn) saveBtn.disabled = false; });
    }

    /* ── Image upload handlers ───────────────────────────────── */
    function initImageUpload(ids) {
        ids = ids || {};
        const dropZone = document.getElementById(ids.dropZone || 'dropZone');
        const fileInput = document.getElementById(ids.fileInput || 'itemImageInput');
        const preview = document.getElementById(ids.preview || 'imagePreview');
        const removeBtn = document.getElementById(ids.removeBtn || 'removeImageBtn');
        // Optional — only present on the Edit modal, where there's a saved
        // image on the server that "Remove" needs to actually clear.
        const removeFlag = ids.removeFlag ? document.getElementById(ids.removeFlag) : null;

        function handleFile(file) {
            if (file.type !== 'image/jpeg' && file.type !== 'image/png') {
                showToast('Only JPG and PNG images are allowed.');
                return;
            }
            const reader = new FileReader();
            reader.onload = e => { if (preview) { preview.src = e.target.result; preview.style.display = 'block'; } };
            reader.readAsDataURL(file);
            if (fileInput) { const dt = new DataTransfer(); dt.items.add(file); fileInput.files = dt.files; }
            if (removeBtn) removeBtn.classList.remove('hidden');
            if (removeFlag) removeFlag.value = '0'; // picking a new file cancels any pending "remove"
        }

        if (dropZone) {
            dropZone.addEventListener('click', () => fileInput && fileInput.click());
            ['dragenter', 'dragover'].forEach(ev => dropZone.addEventListener(ev, e => { e.preventDefault(); dropZone.style.borderColor = 'var(--accent-maroon)'; }));
            ['dragleave', 'drop'].forEach(ev => dropZone.addEventListener(ev, e => { e.preventDefault(); dropZone.style.borderColor = ''; }));
            dropZone.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) handleFile(f); });
        }
        if (fileInput) fileInput.addEventListener('change', () => { if (fileInput.files[0]) handleFile(fileInput.files[0]); });
        document.addEventListener('paste', e => {
            if (!dropZone || dropZone.offsetParent === null) return; // ignore paste unless this zone is visible
            const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image'));
            if (item) handleFile(item.getAsFile());
        });
        if (removeBtn) {
            removeBtn.addEventListener('click', e => {
                e.stopPropagation();
                if (preview) { preview.src = ''; preview.style.display = 'none'; }
                if (fileInput) fileInput.value = '';
                removeBtn.classList.add('hidden');
                // Tell the backend the saved image should actually be
                // cleared (reverted to default) — just hiding the preview
                // client-side never reached the server before.
                if (removeFlag) removeFlag.value = '1';
            });
        }
    }

    /* ── Live Search ─────────────────────────────────────────── */
    function setupLiveSearch(inputId, tbodyId, section) {
        const input = document.getElementById(inputId);
        const tbody = document.getElementById(tbodyId);
        if (!input || !tbody) return;
        input.addEventListener('keyup', function () {
            const q = this.value.trim();
            fetch(`equipment-booking/api/live-search.php?q=${encodeURIComponent(q)}&section=${section}`)
                .then(r => r.text())
                .then(data => { tbody.innerHTML = data; })
                .catch(() => { tbody.innerHTML = "<tr><td colspan='10' class='text-muted' style='text-align:center;padding:1.5rem;'>Error fetching data.</td></tr>"; });
        });
    }

    /* ── Equipment list: client-side search + pagination ─────────
       NOTE: this intentionally does NOT use setupLiveSearch(). That
       helper replaces the container's innerHTML with whatever
       live-search.php's ?section=inventory case returns (old
       Bootstrap markup), which garbled the list. The inventory tbody
       is rendered by PHP and may be refreshed in place; this function
       filters and paginates those rows while retaining the current
       search and page across refreshes. */
    const inventoryListState = {
        rows: [],
        query: '',
        parsed: null,
        parsedFor: null,
        page: 1,
        initialized: false,
        render: null
    };

    function setupInventoryList() {
        const PAGE_SIZE = 10;
        const body = document.getElementById('inventory-body');
        if (!body) return;

        const input = document.getElementById('inventorySearch');
        const rows = Array.from(body.querySelectorAll('tr.inv-row-item'));
        const noMatch = document.getElementById('inv-nomatch-row');
        const pager = document.getElementById('inv-pager');
        const info = document.getElementById('inv-pager-info');
        const ctl = document.getElementById('inv-pager-ctl');
        const nums = document.getElementById('inv-pg-nums');
        const prevBtn = document.getElementById('inv-pg-prev');
        const nextBtn = document.getElementById('inv-pg-next');
        const state = inventoryListState;
        state.rows = rows;
        state.query = input ? input.value.trim().toLowerCase() : state.query;

        // Thumbnail fallback (replaces the old inline onerror handler).
        rows.forEach(function (row) {
            const img = row.querySelector('.inv-thumb img');
            if (!img) return;
            const thumb = img.closest('.inv-thumb');
            const broken = function () { if (thumb) thumb.classList.add('is-broken'); };
            img.addEventListener('error', broken);
            if (img.complete && img.naturalWidth === 0) broken();
        });

        // data-fallback fallback: for any img with data-fallback, swap src on error (no inline handler needed).
        rows.forEach(function (row) {
            row.querySelectorAll('img[data-fallback]').forEach(function (img) {
                const fb = img.dataset.fallback;
                if (!fb) return;
                img.addEventListener('error', function () { if (img.src !== fb) img.src = fb; }, { once: true });
                if (img.complete && img.naturalWidth === 0 && img.src !== fb) img.src = fb;
            });
        });

        /* The search box is also a filter. A row matches when EVERY word of the query matches something on it:
             name / category / condition  - the text itself        (laptop, cables, good, fair, "for repair")
             stock status                 - the Stock column pill  ("in stock", "low stock", "no stock", "out of stock")
             stock number                 - the quantity            (0, 5, or <3  <=2  >5  >=10  =4)
           so "low stock", "for repair", "projector good" or "cables no stock" all narrow the list.
           Stock status follows the pill in the Stock column: 0 = No stock, 1 up to the Low-stock warning = Low stock, above it = In stock
           (same rule as admin-equipment-screen.php / admin-equipment-fragment.php). */
        function lowStockLimit() {   /* Settings → Arbitration → Low-stock warning, put on the table by the server */
            const t = document.getElementById('inv-list-table');
            const n = t ? parseInt(t.dataset.lowStock, 10) : NaN;
            return isNaN(n) ? 2 : n;
        }
        function stockStatus(qty) { return qty <= 0 ? 'no stock' : (qty <= lowStockLimit() ? 'low stock' : 'in stock'); }

        const STATUS_PHRASES = [
            ['out of stock', 'no stock'], ['out-of-stock', 'no stock'],
            ['no stock', 'no stock'], ['low stock', 'low stock'], ['in stock', 'in stock']
        ];

        // "low stock no stock" = either status (same filter), everything else must match as well
        function parseQuery(q) {
            let rest = ' ' + q.replace(/\s+/g, ' ').trim() + ' ';
            const statuses = [];
            let repair = false;
            STATUS_PHRASES.forEach(function (p) {
                const needle = ' ' + p[0] + ' ';
                if (rest.indexOf(needle) !== -1) { statuses.push(p[1]); rest = rest.replace(needle, ' '); }
            });
            if (rest.indexOf(' for repair ') !== -1) { repair = true; rest = rest.replace(' for repair ', ' '); }
            return { statuses: statuses, repair: repair, tokens: rest.split(' ').filter(Boolean) };
        }

        function parsedQuery() {
            if (state.parsedFor !== state.query) {
                state.parsed = parseQuery(state.query);
                state.parsedFor = state.query;
            }
            return state.parsed;
        }

        function tokenMatches(t, name, cat, cond, qty, status) {
            const cmp = /^(<=|>=|<|>|=)(\d+)$/.exec(t);
            if (cmp) {
                const n = parseInt(cmp[2], 10);
                switch (cmp[1]) {
                    case '<': return qty < n;
                    case '<=': return qty <= n;
                    case '>': return qty > n;
                    case '>=': return qty >= n;
                    default: return qty === n;
                }
            }
            if (name.indexOf(t) !== -1 || cat.indexOf(t) !== -1 || cond.indexOf(t) !== -1) return true;
            if (/^\d+$/.test(t) && qty === parseInt(t, 10)) return true;
            return status.split(' ').some(function (w) { return w.indexOf(t) === 0; });
        }

        function matches(row) {
            if (!state.query) return true;
            const q = parsedQuery();
            const d = row.dataset;
            const name = (d.itemName || '').toLowerCase();
            const cat = (d.itemCategory || '').toLowerCase();
            const cond = (d.itemCondition || '').toLowerCase();
            const qty = parseInt(d.itemQuantity, 10) || 0;
            const status = stockStatus(qty);
            if (q.statuses.length && q.statuses.indexOf(status) === -1) return false;
            if (q.repair && cond.indexOf('for repair') === -1) return false;
            return q.tokens.every(function (t) { return tokenMatches(t, name, cat, cond, qty, status); });
        }

        // 1 … 4 5 6 … 12 — always first, last and the current page ±1.
        function pageList(total, current) {
            const keep = new Set([1, total, current - 1, current, current + 1]);
            const list = [];
            let last = 0;
            Array.from(keep).filter(function (n) { return n >= 1 && n <= total; })
                .sort(function (x, y) { return x - y; })
                .forEach(function (n) {
                    if (n - last > 1) list.push('gap');
                    list.push(n);
                    last = n;
                });
            return list;
        }

        state.render = function () {
            const hits = state.rows.filter(matches);
            const total = hits.length;
            const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
            state.page = Math.min(Math.max(state.page, 1), pages);
            const start = (state.page - 1) * PAGE_SIZE;
            const end = Math.min(start + PAGE_SIZE, total);
            const visible = new Set(hits.slice(start, end));

            state.rows.forEach(function (row) {
                row.classList.toggle('inv-row-hidden', !visible.has(row));
            });
            if (noMatch) noMatch.classList.toggle('inv-row-hidden', !(state.rows.length > 0 && total === 0));

            if (!pager) return;
            pager.hidden = state.rows.length === 0;
            if (info) {
                info.textContent = total
                    ? 'Showing ' + (start + 1) + '\u2013' + end + ' of ' + total
                    : 'No results';
            }
            if (ctl) ctl.hidden = pages <= 1;
            if (prevBtn) prevBtn.disabled = state.page <= 1;
            if (nextBtn) nextBtn.disabled = state.page >= pages;
            if (nums) {
                nums.textContent = '';
                pageList(pages, state.page).forEach(function (n) {
                    if (n === 'gap') {
                        const gap = document.createElement('span');
                        gap.className = 'inv-pager-gap';
                        gap.textContent = '\u2026';
                        nums.appendChild(gap);
                        return;
                    }
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'inv-pager-btn' + (n === state.page ? ' is-active' : '');
                    btn.dataset.page = String(n);
                    btn.textContent = String(n);
                    btn.setAttribute('aria-label', 'Page ' + n);
                    if (n === state.page) btn.setAttribute('aria-current', 'page');
                    nums.appendChild(btn);
                });
            }
        };

        if (!state.initialized && input) {
            input.addEventListener('input', function () {
                state.query = this.value.trim().toLowerCase();
                state.page = 1;
                state.render();
            });
        }
        if (!state.initialized && prevBtn) {
            prevBtn.addEventListener('click', function () { state.page--; state.render(); });
        }
        if (!state.initialized && nextBtn) {
            nextBtn.addEventListener('click', function () { state.page++; state.render(); });
        }
        if (!state.initialized && nums) {
            nums.addEventListener('click', function (e) {
                const btn = e.target.closest('[data-page]');
                if (!btn) return;
                state.page = parseInt(btn.dataset.page, 10) || 1;
                state.render();
            });
        }
        state.initialized = true;

        // Lets notification deep-links open the page that holds a given item
        // (clears any search so the row is guaranteed to be listed).
        window.psInventoryRevealRow = function (itemId) {
            state.query = '';
            if (input) input.value = '';
            const pos = state.rows.findIndex(function (r) { return r.dataset.itemId === String(itemId); });
            if (pos < 0) return null;
            state.page = Math.floor(pos / PAGE_SIZE) + 1;
            state.render();
            return state.rows[pos];
        };

        state.render();
    }

    /* ── Faculty list: client-side search + pagination (20 per page) ──
       Mirrors setupInventoryList(): every <tr[data-faculty-id]> is rendered by
       PHP (or swapped in by adminRefreshFacultyList, or re-rendered by psFacRender
       when an account is edited / deactivated / reactivated) and this only shows/hides
       them: filter by the search box, then show
       20 rows per page. A MutationObserver re-renders whenever rows are added or
       removed, so none of that other code needs to know the list is paged. */
    function setupFacultyList() {
        const PAGE_SIZE = 20;
        const body = document.getElementById('faculty-list-tbody');
        if (!body) return;

        const input = document.getElementById('fac-search-input');
        const noMatch = document.getElementById('fac-nomatch');
        const pager = document.getElementById('fac-pager');
        const info = document.getElementById('fac-pager-info');
        const ctl = document.getElementById('fac-pager-ctl');
        const nums = document.getElementById('fac-pg-nums');
        const prevBtn = document.getElementById('fac-pg-prev');
        const nextBtn = document.getElementById('fac-pg-next');
        let query = '';
        let page = 1;

        // Rows are looked up on every render: the tbody's contents get replaced after
        // an account is created and removed after one is deleted.
        function getRows() {
            return Array.from(body.querySelectorAll('tr[data-faculty-id]'));
        }

        function matches(row) {
            return !query || row.textContent.toLowerCase().includes(query);
        }

        // 1 … 4 5 6 … 12 — always first, last and the current page ±1.
        function pageList(total, current) {
            const keep = new Set([1, total, current - 1, current, current + 1]);
            const list = [];
            let last = 0;
            Array.from(keep).filter(function (n) { return n >= 1 && n <= total; })
                .sort(function (x, y) { return x - y; })
                .forEach(function (n) {
                    if (n - last > 1) list.push('gap');
                    list.push(n);
                    last = n;
                });
            return list;
        }

        function render() {
            const rows = getRows();
            const hits = rows.filter(matches);
            const total = hits.length;
            const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
            page = Math.min(Math.max(page, 1), pages);
            const start = (page - 1) * PAGE_SIZE;
            const end = Math.min(start + PAGE_SIZE, total);
            const visible = new Set(hits.slice(start, end));

            rows.forEach(function (row) {
                row.classList.toggle('inv-row-hidden', !visible.has(row));
                row.classList.remove('fac-row-last');
            });
            if (visible.size) hits[end - 1].classList.add('fac-row-last');   // last row on the page: no bottom rule above the footer
            if (noMatch) noMatch.hidden = !(rows.length > 0 && total === 0);

            if (!pager) return;
            pager.hidden = false;
            if (info) {
                info.textContent = total
                    ? 'Showing ' + (start + 1) + '\u2013' + end + ' of ' + total
                    : 'No results';
            }
            if (ctl) ctl.hidden = false;
            if (prevBtn) prevBtn.disabled = page <= 1;
            if (nextBtn) nextBtn.disabled = page >= pages;
            if (nums) {
                nums.textContent = '';
                pageList(pages, page).forEach(function (n) {
                    if (n === 'gap') {
                        const gap = document.createElement('span');
                        gap.className = 'inv-pager-gap';
                        gap.textContent = '\u2026';
                        nums.appendChild(gap);
                        return;
                    }
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'inv-pager-btn' + (n === page ? ' is-active' : '');
                    btn.dataset.page = String(n);
                    btn.textContent = String(n);
                    btn.setAttribute('aria-label', 'Page ' + n);
                    if (n === page) {
                        btn.setAttribute('aria-current', 'page');
                        btn.disabled = pages <= 1;
                    }
                    nums.appendChild(btn);
                });
            }
        }

        if (input) {
            input.addEventListener('input', function () {
                query = this.value.trim().toLowerCase();
                page = 1;
                render();
            });
        }
        if (prevBtn) prevBtn.addEventListener('click', function () { page--; render(); });
        if (nextBtn) nextBtn.addEventListener('click', function () { page++; render(); });
        if (nums) {
            nums.addEventListener('click', function (e) {
                const btn = e.target.closest('[data-page]');
                if (!btn) return;
                page = parseInt(btn.dataset.page, 10) || 1;
                render();
            });
        }

        // Rows added / removed (account created, account deleted, list refreshed):
        // re-page. Only class changes happen while rendering, so this can't loop.
        if (window.MutationObserver) {
            new MutationObserver(render).observe(body, { childList: true });
        }

        // After a refresh, show the page that holds the account(s) that weren't there
        // before (a new account is sorted by name, so it may sit on any page). Clears
        // any search so the new row is guaranteed to be listed.
        window.psFacultyListRevealNew = function (previousEmails) {
            const before = new Set((previousEmails || []).map(function (e) { return String(e || '').toLowerCase(); }));
            const pos = getRows().findIndex(function (r) { return !before.has(String(r.dataset.email || '').toLowerCase()); });
            if (pos >= 0) {
                query = '';
                if (input) input.value = '';
                page = Math.floor(pos / PAGE_SIZE) + 1;
            }
            render();
        };

        render();
    }

    /* ── Master event delegation ─────────────────────────────── */
    document.addEventListener('click', function (e) {
        const el = e.target.closest('[data-action]');
        if (!el) return;
        const action = el.dataset.action;
        try {
            switch (action) {
                case 'open-notif-modal':
                    filterNotifs('all');
                    psOpenModal('notifOverlay');
                    _closeMobileSidebar();
                    break;

                case 'open-account-settings': {
                    // Dashboard header avatar → Settings (My Account). The sidebar no longer has a
                    // Settings item, so switch the tab directly.
                    _switchTabDOM('settings', null);
                    break;
                }

                case 'open-change-pass': {
                    const modal = document.getElementById('changePassModal');
                    if (modal) {
                        modal.style.display = 'flex';
                        const form = document.getElementById('changePasswordForm');
                        form.reset();
                        // Privacy: don't leave a password visible from a previous open.
                        form.querySelectorAll('input.form-control-custom').forEach(inp => { inp.type = 'password'; });
                        form.querySelectorAll('.fac-pw-toggle').forEach(btn => {
                            btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:17px">visibility</span>';
                        });
                        document.getElementById('cp-alert').style.display = 'none';
                    }
                    break;
                }
                case 'close-change-pass': {
                    const modal = document.getElementById('changePassModal');
                    if (modal) modal.style.display = 'none';
                    break;
                }

                case 'dismiss-alert': {
                    const t = document.getElementById(el.dataset.target);
                    if (t) t.style.display = 'none'; break;
                }
                case 'hc-go': {
                    const hcTab = el.dataset.tab;
                    if (hcTab) {
                        _switchTabDOM(hcTab, true);
                    }
                    break;
                }
                case 'go-lending': {
                    // NOTE: this used to jump to a standalone "Lending" panel
                    // (Borrow Requests / Equipment Registry / Raw Data /
                    // Arbitration Log) that's since been removed. Request
                    // handling now lives under Equipment > On Loan.
                    const dest = el.dataset.lending || 'waiting';
                    if (dest === 'inventory') {
                        _switchTabDOM('inventory');
                        // Open the Add Equipment form directly, matching a
                        // click on the real "+ Add Equipment" button.
                        const fw = document.getElementById('item-form-wrap');
                        if (fw && fw.classList.contains('hidden')) {
                            const regToggle = document.getElementById('registry-toggle-wrap');
                            const regActive = document.getElementById('history-reg-active');
                            const regArchived = document.getElementById('history-reg-archived');
                            const addBtn = document.querySelector('.btn-add-item');
                            fw.classList.remove('hidden');
                            if (regToggle) regToggle.style.display = 'none';
                            if (regActive) regActive.classList.remove('active');
                            if (regArchived) regArchived.classList.remove('active');
                            if (addBtn) addBtn.style.display = 'none';
                        }
                        if (fw) fw.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    } else {
                        // "waiting" (Review Requests / View All) — show pending
                        // requests in Equipment > On Loan.
                        _switchTabDOM('inventory');
                        const eqTab = document.querySelector('#eqTabs .rq-filter-chip[data-eq-panel="eq-onloan"]');
                        if (eqTab) eqTab.click();
                        const filter = document.querySelector('#eqLoanFilter [data-loan-filter="waiting"]');
                        if (filter) filter.click();
                    }
                    break;
                }
                case 'go-rooms':
                    _switchTabDOM('rooms');
                    break;
                case 'go-faculty':
                    _switchTabDOM('faculty');
                    break;
                case 'show-add-form': {
                    const fw = document.getElementById('item-form-wrap');
                    const regToggle = document.getElementById('registry-toggle-wrap');
                    const regActive = document.getElementById('history-reg-active');
                    const regArchived = document.getElementById('history-reg-archived');
                    const addBtn = document.querySelector('.btn-add-item');
                    if (fw) {
                        const isHidden = fw.classList.contains('hidden');
                        fw.classList.toggle('hidden');
                        if (isHidden) {
                            // Showing form — hide table elements
                            if (regToggle) regToggle.style.display = 'none';
                            if (regActive) regActive.classList.remove('active');
                            if (regArchived) regArchived.classList.remove('active');
                            if (addBtn) addBtn.style.display = 'none';
                        } else {
                            // Hiding form — restore table elements
                            if (regToggle) regToggle.style.display = '';
                            if (regActive) regActive.classList.add('active');
                            if (addBtn) addBtn.style.display = '';
                        }
                    }
                    break;
                }
                case 'hide-item-form': {
                    // Drop any ?edit_item= param from the URL without reloading.
                    const editParam = new URLSearchParams(window.location.search).get('edit_item');
                    if (editParam) {
                        const p2 = new URLSearchParams(window.location.search);
                        p2.delete('edit_item');
                        const qs2 = p2.toString();
                        history.replaceState({ tab: 'inventory' }, '',
                            window.location.pathname + (qs2 ? '?' + qs2 : '') + window.location.hash);
                    }
                    _exitEditMode();
                    const fw = document.getElementById('item-form-wrap');
                    if (fw) fw.classList.add('hidden');
                    break;
                }
                case 'show-room-form': {
                    const rfw = document.getElementById('room-form-wrap');
                    const addRoomBtn = document.getElementById('addRoomBtn');
                    if (rfw) {
                        rfw.classList.remove('hidden');
                        if (addRoomBtn) addRoomBtn.style.display = 'none';
                        rfw.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    }
                    break;
                }
                case 'hide-room-form': {
                    const editRoomParam = new URLSearchParams(window.location.search).get('edit_room');
                    if (editRoomParam) {
                        const p3 = new URLSearchParams(window.location.search);
                        p3.delete('edit_room');
                        const qs3 = p3.toString();
                        history.replaceState({ tab: 'rooms' }, '',
                            window.location.pathname + (qs3 ? '?' + qs3 : '') + window.location.hash);
                    }
                    const rfw = document.getElementById('room-form-wrap');
                    const addRoomBtn = document.getElementById('addRoomBtn');
                    if (rfw) rfw.classList.add('hidden');
                    if (addRoomBtn) addRoomBtn.style.display = '';
                    if (window.psResetRoomForm) window.psResetRoomForm();
                    break;
                }
                case 'apply-theme':
                    applyTheme(el.dataset.theme); break;
                case 'apply-accent':
                    applyAccent(el.dataset.color, el.dataset.light); break;
                case 'reset-settings':
                    resetAllSettings(); break;
                case 'profile-edit':
                    toggleProfileEdit(); break;
                case 'profile-save':
                    saveProfileEdit(); break;
                case 'profile-cancel':
                    cancelProfileEdit(); break;
                case 'logout-all':
                    if (window.PSLogout && typeof window.PSLogout.openAll === 'function') {
                        window.PSLogout.openAll(el);
                    } else if (confirm('Log out on this device and all other devices?')) {
                        const fd = new FormData();
                        fd.append('csrf_token', getCsrfToken());
                        fetch('auth/api/logout-all.php', { method: 'POST', body: fd, credentials: 'same-origin' })
                            .then(r => {
                                if (!r.ok) throw new Error('Could not end all sessions.');
                                window.location.replace('landing-page.php');
                            })
                            .catch(() => showToast('Could not end all sessions. Please try again.'));
                    }
                    break;
                case 'mark-all-read':
                    markAllRead(); break;
                case 'toast':
                    showToast(el.dataset.msg || ''); break;
                case 'logout':
                    e.preventDefault();
                    _closeMobileSidebar();
                    if (window.PSLogout) window.PSLogout.open(el);
                    else if (confirm('Confirm Logout?')) window.location.href = 'auth/api/logout.php'; // fallback only if logout-modal.js failed to load
                    break;

                /* \u2500\u2500 ps-modal \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 */
                case 'ps-open-modal':
                    psOpenModal(el.dataset.modal);
                    break;
                case 'ps-close-modal':
                    psCloseModal(el.dataset.modal);
                    break;
                case 'ps-switch-modal':
                    psCloseModal(el.dataset.close);
                    psOpenModal(el.dataset.open);
                    break;
            }
        } catch (err) { console.warn('Action "' + action + '" failed:', err); }
    });

    /* ── Faculty: XSS helper and row builder ─────────────────── */
    function _esc(str) {
        const d = document.createElement('div');
        d.textContent = str || '';
        return d.innerHTML;
    }

    /* The faculty-list row is rendered in ONE place so the create form and the edit
       modal produce rows identical to the ones the server prints (admin-dashboard.php).
       An id starting with NOTSET- is the internal placeholder for "no Faculty ID yet"
       (see shared/core/faculty-id.php) and is shown as "Not set yet".
       d.is_active (1/0) says whether the account is active; when it is left out the row keeps
       the state it already had (so saving an edit never changes it). A deactivated account is
       shown with a "Deactivated" badge and a muted look, and is never removed from the list. */
    window.psFacRender = function (tr, d) {
        const idUnset = !d.faculty_id || String(d.faculty_id).indexOf('NOTSET-') === 0;
        const init = ((d.fullname || 'F').trim().charAt(0) || 'F').toUpperCase();
        const active = (d.is_active === undefined)
            ? tr.dataset.active !== '0'
            : !(d.is_active === 0 || d.is_active === '0' || d.is_active === false);

        tr.dataset.fullname = d.fullname || '';
        tr.dataset.email = d.email || '';
        tr.dataset.facultyId = d.faculty_id || '';
        tr.dataset.init = init;
        tr.dataset.active = active ? '1' : '0';
        tr.classList.toggle('fac-row-inactive', !active);

        tr.innerHTML =
            '<td><div class="fac-person">' +
            '<span class="fac-avatar">' + _esc(init) + '</span>' +
            '<div class="fac-person-text">' +
            '<div class="fac-person-name">' + _esc(d.fullname) +
            (active ? '' : ' <span class="fac-status-off">Deactivated</span>') + '</div>' +
            '<div class="fac-person-sub">' + _esc(d.email) + '</div>' +
            '</div></div></td>' +
            '<td>' + (idUnset
                ? '<span class="fac-id-pending">Not set yet</span>'
                : '<span class="fac-id">' + _esc(d.faculty_id) + '</span>') + '</td>' +
            '<td class="fac-actions"><button class="ps-btn ps-btn--ghost ps-btn--sm fac-edit-btn" aria-label="Edit account">' +
            '<span class="material-symbols-outlined">edit</span></button></td>';
        return tr;
    };

    /* ── Faculty: registry lookup ────────────────────────────── */
    const facLookupBtn = document.getElementById('fac-lookup-btn');
    const facLookupAlert = document.getElementById('fac-lookup-alert');
    const facDisambig = document.getElementById('fac-disambiguation');
    const facDisambigSel = document.getElementById('fac-disambig-select');

    /* "juan  dela cruz" -> "Juan Dela Cruz": every space- or hyphen-separated word starts with a capital
       (the server applies the same rule when the account is saved). */
    function _facCapitalizeName(v) {
        return String(v || '').replace(/\s+/g, ' ').trim()
            .replace(/(^|[\s-])(\p{L})/gu, function (m, sep, ch) { return sep + ch.toLocaleUpperCase(); });
    }
    // Reads both name fields, shows them capitalised in the form, and returns them.
    function _facReadNames() {
        var fEl = document.getElementById('fac-first');
        var lEl = document.getElementById('fac-last');
        var first = _facCapitalizeName(fEl ? fEl.value : '');
        var last = _facCapitalizeName(lEl ? lEl.value : '');
        if (fEl) fEl.value = first;
        if (lEl) lEl.value = last;
        return { first: first, last: last };
    }

    // Stores the currently confirmed registry match {faculty_id, email_preview, full_name}
    // null means no successful lookup yet — submit is blocked until set.
    let _facRegistryMatch = null;

    let _facLookupAlertTimer = null;

    // autoHideMs (optional): hide the message by itself after that many milliseconds.
    function _showLookupAlert(msg, isError, autoHideMs) {
        if (!facLookupAlert) return;
        clearTimeout(_facLookupAlertTimer);
        facLookupAlert.className = 'alert-banner ' + (isError ? 'alert-danger' : 'alert-success');
        facLookupAlert.textContent = msg;
        facLookupAlert.classList.remove('hidden');
        if (autoHideMs > 0) _facLookupAlertTimer = setTimeout(_clearLookupAlert, autoHideMs);
    }
    function _clearLookupAlert() {
        if (!facLookupAlert) return;
        clearTimeout(_facLookupAlertTimer);
        facLookupAlert.classList.add('hidden');
        facLookupAlert.textContent = '';
    }

    // True once the admin has typed in the email field themselves. Only then is the email sent
    // to the server (otherwise the server derives it, exactly as before). The Faculty ID is
    // read-only and is never sent: the server always takes it from the registry.
    let _facEmailEdited = false;
    (function () {
        const emailEl = document.getElementById('fac-email');
        if (emailEl) emailEl.addEventListener('input', function () { _facEmailEdited = true; });
    })();

    function _applyRegistryMatch(match) {
        _facRegistryMatch = match;
        const emailEl = document.getElementById('fac-email');
        const idEl = document.getElementById('fac-faculty-id');
        if (emailEl) emailEl.value = match.email_preview || '';
        if (idEl) idEl.value = match.faculty_id || '';
        _facEmailEdited = false; // a fresh suggestion replaces whatever was typed before
    }

    function _clearRegistryPreview() {
        _facRegistryMatch = null;
        _facEmailEdited = false;
        const emailEl = document.getElementById('fac-email');
        const idEl = document.getElementById('fac-faculty-id');
        if (emailEl) emailEl.value = '';
        if (idEl) idEl.value = '';
        if (facDisambig) facDisambig.style.display = 'none';
        if (facDisambigSel) facDisambigSel.innerHTML = '';
        _clearLookupAlert();
    }

    // Clear the preview whenever name fields change
    ['fac-first', 'fac-last'].forEach(function (id) {
        var el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', _clearRegistryPreview);
        el.addEventListener('blur', _facReadNames); // tidy the capitals as soon as the admin leaves the field
    });

    // Disambiguation select → apply the chosen match
    if (facDisambigSel) {
        facDisambigSel.addEventListener('change', function () {
            try {
                const data = JSON.parse(this.value || 'null');
                if (data) _applyRegistryMatch(data);
            } catch (e) { }
        });
    }

    if (facLookupBtn) {
        facLookupBtn.addEventListener('click', function () {
            _clearRegistryPreview();
            const _nm = _facReadNames();
            const firstName = _nm.first;
            const lastName = _nm.last;
            if (!firstName || !lastName) {
                _showLookupAlert('Enter both first name and last name before looking up.', true);
                return;
            }

            facLookupBtn.disabled = true;
            facLookupBtn.innerHTML = '<span class="material-symbols-outlined" style="animation:spin 0.8s linear infinite">progress_activity</span> Looking up...';

            const body = new URLSearchParams({
                csrf_token: getCsrfToken(),
                first_name: firstName,
                last_name: lastName,
            });

            fetch('account-management/api/lookup-faculty-registry.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: body.toString(),
            })
                .then(r => r.json())
                .then(data => {
                    if (data.status === 'no_registry') {
                        // This is a warning, not a successful lookup; creation remains allowed.
                        _showLookupAlert(
                            'No faculty registry has been uploaded yet. Account will be created without ID validation.',
                            true
                        );
                        // Allow submit without a registry match
                        _facRegistryMatch = { faculty_id: '', email_preview: '' };
                        return;
                    }
                    if (data.status === 'not_found') {
                        let msg = firstName + ' ' + lastName + ' was not found in the registry. ';
                        const hints = Array.isArray(data.hints) ? data.hints : [];
                        if (hints.length) {
                            // e.g. "Cruz" typed for "Edmundo B. Dela Cruz": show how to enter it so it matches
                            msg += 'Did you mean ' + hints.map(function (h) {
                                return '\u201C' + h.full_name + '\u201D (First name \u201C' + h.first + '\u201D, Last name \u201C' + h.last + '\u201D)';
                            }).join(' or ') + '?';
                        } else {
                            msg += 'Check the spelling and type the full surname (e.g. Dela Cruz) under Last name.';
                        }
                        // the short "not found" note fades away after 5 seconds; the "Did you mean" one stays,
                        // because the admin needs it to correct the name
                        _showLookupAlert(msg, true, hints.length ? 0 : 5000);
                        return;
                    }
                    if (data.status === 'found' && data.matches && data.matches.length === 1) {
                        const m = data.matches[0];
                        if (m.is_newly_hired) {
                            _showLookupAlert(
                                firstName + ' ' + lastName + ' is listed as newly hired and does not have a Faculty ID yet. ' +
                                'Upload an updated registry once their ID is assigned.',
                                true
                            );
                            return;
                        }
                        _applyRegistryMatch(m);
                        _showLookupAlert('Registry match found. Review the details below, then complete the form.', false);
                        return;
                    }
                    if (data.status === 'found' && data.matches && data.matches.length > 1) {
                        // Show disambiguation picker
                        if (facDisambig && facDisambigSel) {
                            facDisambigSel.innerHTML =
                                '<option value="">— Select the correct faculty member —</option>' +
                                data.matches.map(m =>
                                    '<option value=\'' + JSON.stringify(m).replace(/'/g, '&#39;') + '\'>' +
                                    m.full_name + (m.faculty_id ? ' (' + m.faculty_id + ')' : ' — Newly Hired') +
                                    '</option>'
                                ).join('');
                            facDisambig.style.display = '';
                            _showLookupAlert('Multiple matches found. Select the correct faculty member above.', false);
                        }
                        return;
                    }
                    _showLookupAlert('Unexpected response. Please try again.', true);
                })
                .catch(() => {
                    _showLookupAlert('Network error. Please try again.', true);
                })
                .finally(() => {
                    facLookupBtn.disabled = false;
                    facLookupBtn.innerHTML = '<span class="material-symbols-outlined">manage_search</span> Look up in Faculty Registry';
                });
        });
    }

    /* ── Faculty: create-account submit ──────────────────────── */
    const facSubmitBtn = document.getElementById('fac-submit-btn');
    const facFormAlert = document.getElementById('fac-form-alert');
    const facPasswordInput = document.getElementById('fac-password');

    /* ── Auto-generate a strong temporary password ──────────────────────────
       The fac-password field is read-only; the admin never types in it.
       It is empty until the admin taps Generate (and again after an account is created).
       The password must pass the server's strength check (level >= 2 / "Fair"):
       ≥12 chars, upper + lower + digit + symbol, no trivial runs.          */
    function _facGeneratePassword() {
        const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';   // no I/O to avoid confusion
        const lower = 'abcdefghjkmnpqrstuvwxyz';    // no i/l/o
        const digits = '23456789';                    // no 0/1
        const syms = '!@#$%^&*-_=+';
        const all = upper + lower + digits + syms;

        // Use crypto.getRandomValues when available (all modern browsers + InfinityFree).
        function rand(max) {
            if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
                var arr = new Uint32Array(1);
                crypto.getRandomValues(arr);
                return arr[0] % max;
            }
            return Math.floor(Math.random() * max);
        }

        var pw;
        // Keep generating until the result passes the same strength rules the
        // server uses (level >= 2).  Typically succeeds on the first try.
        do {
            var chars = [
                upper[rand(upper.length)],
                upper[rand(upper.length)],
                lower[rand(lower.length)],
                lower[rand(lower.length)],
                digits[rand(digits.length)],
                digits[rand(digits.length)],
                syms[rand(syms.length)],
            ];
            // Pad to 14 chars from the full alphabet
            while (chars.length < 14) {
                chars.push(all[rand(all.length)]);
            }
            // Fisher-Yates shuffle
            for (var i = chars.length - 1; i > 0; i--) {
                var j = rand(i + 1);
                var tmp = chars[i]; chars[i] = chars[j]; chars[j] = tmp;
            }
            pw = chars.join('');
        } while (!_facPasswordAcceptable(pw));

        return pw;
    }

    /* Returns true when the password will pass the server-side strength gate. */
    function _facPasswordAcceptable(pw) {
        if (pw.length < 12) return false;
        if (!/[a-z]/.test(pw)) return false;
        if (!/[A-Z]/.test(pw)) return false;
        if (!/[0-9]/.test(pw)) return false;
        if (!/[^A-Za-z0-9]/.test(pw)) return false;
        // Reject trivial runs (same char repeated 4+ times)
        if (/(.)\1{3,}/i.test(pw)) return false;
        return true;
    }

    /* The field starts empty. A password only appears when the admin taps Generate, and the field is
       emptied again after an account is created. The Copy button and the Generate / Regenerate label
       follow whether the field has a password. */
    var facPwCopyBtn = document.getElementById('fac-pw-copy');
    var facPwRegenText = document.getElementById('fac-pw-regen-text');

    function _facSyncPasswordUi() {
        const has = !!(facPasswordInput && facPasswordInput.value);
        if (facPwCopyBtn) facPwCopyBtn.disabled = !has;
        if (facPwRegenText) facPwRegenText.textContent = has ? 'Regenerate' : 'Generate';
        const regen = document.getElementById('fac-pw-regen');
        if (regen) {
            const t = has ? 'Generate a different password' : 'Generate a password';
            regen.title = t;
            regen.setAttribute('aria-label', t);
        }
    }

    function _facSetGeneratedPassword(pw) {
        if (!facPasswordInput) return;
        facPasswordInput.value = pw;
        // Flash the input briefly so the admin notices the change on regen
        facPasswordInput.classList.remove('fac-gen-flash');
        void facPasswordInput.offsetWidth; // reflow to restart animation
        facPasswordInput.classList.add('fac-gen-flash');
        _facSyncPasswordUi();
    }

    function _facClearGeneratedPassword() {
        if (facPasswordInput) {
            facPasswordInput.value = '';
            facPasswordInput.classList.remove('fac-gen-flash');
        }
        _facSyncPasswordUi();
    }

    // Wire up the generate button
    var facPwRegenBtn = document.getElementById('fac-pw-regen');
    if (facPwRegenBtn) {
        facPwRegenBtn.addEventListener('click', function () {
            _facSetGeneratedPassword(_facGeneratePassword());
        });
    }

    // Wire up the copy button
    if (facPwCopyBtn) {
        facPwCopyBtn.addEventListener('click', function () {
            if (!facPasswordInput || !facPasswordInput.value) return;
            var pw = facPasswordInput.value;
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(pw).then(function () {
                    var orig = facPwCopyBtn.innerHTML;
                    facPwCopyBtn.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">check</span>';
                    setTimeout(function () { facPwCopyBtn.innerHTML = orig; }, 1500);
                }).catch(function () { _facCopyFallback(pw); });
            } else {
                _facCopyFallback(pw);
            }
        });
    }

    function _facCopyFallback(text) {
        try {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.top = '-9999px';
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            if (facPwCopyBtn) {
                var orig = facPwCopyBtn.innerHTML;
                facPwCopyBtn.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">check</span>';
                setTimeout(function () { facPwCopyBtn.innerHTML = orig; }, 1500);
            }
        } catch (e) { /* silent */ }
    }

    // Start empty (a browser may restore an old value when the page is reloaded)
    _facClearGeneratedPassword();

    function _updateFacPasswordStrength() { /* no-op: password is auto-generated, no strength bar needed */ }
    function _getFacPasswordStrength(password) {
        if (!password || password.length < 8) return null;
        return { level: 4, label: 'Very strong' }; // generated passwords always pass
    }

    function _showFacAlert(msg, isError) {
        if (!facFormAlert) return;
        facFormAlert.className = 'alert-banner ' +
            (isError ? 'alert-danger' : 'alert-success');
        facFormAlert.textContent = msg;
        facFormAlert.classList.remove('hidden');
    }

    function _clearFacAlert() {
        if (!facFormAlert) return;
        facFormAlert.classList.add('hidden');
        facFormAlert.textContent = '';
    }

    /* After a successful create: show a small "Account created" overlay for a moment, then
       load the Faculty tab fresh so the form, the list and its count are all back to a clean
       state (the new account is simply part of the server-printed list).
       FAC_CREATED_OVERLAY_MS must match the .fac-created-bar animation (2s) in admin-dashboard.css. */
    const FAC_CREATED_OVERLAY_MS = 2000;
    let _facReloading = false;

    // Put the Create Account button back to its normal, clickable state.
    function _facResetSubmitBtn() {
        if (!facSubmitBtn) return;
        facSubmitBtn.disabled = false;
        facSubmitBtn.innerHTML = '<span class="material-symbols-outlined">person_add</span> Create Account';
    }

    function _facAccountCreated(fullname) {
        _facReloading = true;

        // Empty the form right away so no browser can restore typed values (the password
        // included) after the reload.
        ['fac-email', 'fac-faculty-id', 'fac-first', 'fac-last']
            .forEach(id => {
                const el = document.getElementById(id);
                if (el) el.value = '';
            });
        _facClearGeneratedPassword();
        _clearFacAlert();
        _clearRegistryPreview();

        const ov = document.createElement('div');
        ov.className = 'fac-created-overlay';
        ov.setAttribute('role', 'status');
        ov.setAttribute('aria-live', 'polite');
        ov.innerHTML =
            '<div class="fac-created-card">' +
            '<span class="fac-created-icon"><span class="material-symbols-outlined">check</span></span>' +
            '<div class="fac-created-title">Account created</div>' +
            '<div class="fac-created-sub"></div>' +
            '<span class="fac-created-bar"></span>' +
            '</div>';
        ov.querySelector('.fac-created-sub').textContent = fullname; // text, never parsed as HTML
        document.body.appendChild(ov);

        setTimeout(function () {
            // Unlock the button first: the click handler's .finally() skips its reset while
            // _facReloading is true, so nothing else ever re-enables it. Doing it up front
            // also means an error further down can never leave it stuck on "Creating...".
            _facReloading = false;
            _facResetSubmitBtn();
            // Switch to Faculty tab in-place — no page reload needed.
            document.body.removeChild(ov);
            _switchTabDOM('faculty');
            // Reset the create-account form so it's blank for the next account.
            var form = document.getElementById('fac-create-form') || document.getElementById('facCreateForm');
            if (form) form.reset();
            // Leave the password empty for the next account: the admin taps Generate when they need one
            _facClearGeneratedPassword();
            // Refresh the faculty list from the server so the new account appears immediately.
            if (typeof window.adminRefreshFacultyList === 'function') window.adminRefreshFacultyList();
        }, FAC_CREATED_OVERLAY_MS);
    }

    if (facSubmitBtn) {
        facSubmitBtn.addEventListener('click', function () {
            _clearFacAlert();

            const email = (document.getElementById('fac-email')?.value || '').trim();
            const facultyId = (document.getElementById('fac-faculty-id')?.value || '').trim();
            const _nm = _facReadNames();
            const firstName = _nm.first;
            const lastName = _nm.last;
            const password = document.getElementById('fac-password')?.value || '';

            // Client-side pre-checks
            if (!_facRegistryMatch) {
                _showFacAlert('Please look up the faculty member in the registry first.', true); return;
            }
            if (!firstName) {
                _showFacAlert('First name is required.', true); return;
            }
            if (!lastName) {
                _showFacAlert('Last name is required.', true); return;
            }
            if (!password) {
                _showFacAlert('Tap Generate to create a temporary password first.', true);
                const regenBtn = document.getElementById('fac-pw-regen');
                if (regenBtn) regenBtn.focus();
                return;
            }
            if (_facEmailEdited && email && !/^[^\s@]+@pupsync\.edu$/i.test(email)) {
                _showFacAlert('The PUPSync email must be a valid address ending in @pupsync.edu.', true);
                return;
            }

            facSubmitBtn.disabled = true;
            facSubmitBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="16" height="16" style="vertical-align:middle;margin-right:6px;animation:spin 0.8s linear infinite;"><line x1="12" y1="2" x2="12" y2="6"/><line x1="12" y1="18" x2="12" y2="22"/><line x1="4.93" y1="4.93" x2="7.76" y2="7.76"/><line x1="16.24" y1="16.24" x2="19.07" y2="19.07"/><line x1="2" y1="12" x2="6" y2="12"/><line x1="18" y1="12" x2="22" y2="12"/><line x1="4.93" y1="19.07" x2="7.76" y2="16.24"/><line x1="16.24" y1="7.76" x2="19.07" y2="4.93"/></svg> Creating...';

            const body = new URLSearchParams({
                csrf_token: getCsrfToken(),
                first_name: firstName,
                last_name: lastName,
                password: password,
            });
            // Only an email the admin changed by hand is sent; otherwise the server derives it.
            if (_facEmailEdited && email) body.append('pupsync_email', email);

            fetch('account-management/api/create-faculty-account.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: body.toString()
            })
                .then(res => res.json())
                .then(data => {
                    if (data.status === 'success') {
                        _facAccountCreated([firstName, lastName].filter(Boolean).join(' '));
                    } else {
                        _showFacAlert(data.message || 'An error occurred.', true);
                    }
                })
                .catch(() => {
                    _showFacAlert('Network error. Please try again.', true);
                })
                .finally(() => {
                    if (_facReloading) return; // stay locked until the "Account created" overlay finishes
                    _facResetSubmitBtn();
                });
        });
    }

    /* ── Faculty: password show/hide toggles ────────────────── */
    /* Also powers Settings → Change Password. data-target may list more
       than one input id, comma-separated, so one button can reveal several
       linked fields at once (New Password + Confirm New Password share a
       single eye state); Current Password keeps its own independent target. */
    document.querySelectorAll('.fac-pw-toggle').forEach(function (btn) {
        btn.addEventListener('click', function () {
            const targetIds = (this.dataset.target || '').split(',').map(s => s.trim()).filter(Boolean);
            if (!targetIds.length) return;
            const firstInput = document.getElementById(targetIds[0]);
            if (!firstInput) return;
            const isHidden = firstInput.type === 'password';
            const newType = isHidden ? 'text' : 'password';
            targetIds.forEach(function (id) {
                const inp = document.getElementById(id);
                if (inp) inp.type = newType;
            });

            const eyeOffSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="16" height="16"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
            const eyeSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="16" height="16"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
            const newIcon = isHidden ? eyeOffSvg : eyeSvg;

            // Keep this button's icon, and any other toggle button that shares
            // at least one of the same target ids, in sync with the new state.
            document.querySelectorAll('.fac-pw-toggle').forEach(function (otherBtn) {
                const otherIds = (otherBtn.dataset.target || '').split(',').map(s => s.trim()).filter(Boolean);
                const shared = otherIds.some(function (id) { return targetIds.includes(id); });
                if (shared) otherBtn.innerHTML = newIcon;
            });
        });
    });

    /* ── Account tab (sidebar footer): expands / collapses inline ── */
    const navAccountToggle = document.getElementById('navAccountToggle');
    if (navAccountToggle) {
        navAccountToggle.addEventListener('click', function () {
            setAccountMenuOpen(navAccountToggle.getAttribute('aria-expanded') !== 'true');
        });
    }

    /* ── Click the screen you are already on → refresh it in place ──────
       Same as most apps and sites: tapping the active tab reloads its data. The screen, filters,
       sub-tab and scroll position stay put, and a thin bar at the top shows that it is working.
       Dashboard, Equipment, Faculty and Activity refresh in place. Facilities and Admins have no
       in-place refresh yet, so they fall back to a normal soft refresh (which returns to the same screen).
       Settings and Imports hold forms, so they only scroll back to the top. */
    let _psRefreshBusy = false;

    function _psRefreshBar(on) {
        let bar = document.getElementById('ps-refresh-bar');
        if (on) {
            if (!bar) {
                bar = document.createElement('div');
                bar.id = 'ps-refresh-bar';
                bar.setAttribute('role', 'progressbar');
                bar.setAttribute('aria-label', 'Refreshing');
                document.body.appendChild(bar);
            }
            void bar.offsetWidth;
            bar.classList.add('on');
        } else if (bar) {
            bar.classList.remove('on');
        }
    }

    /* The current admin page, fetched in the background and parsed (scripts in it do not run). */
    function _psFetchPageDoc() {
        return fetch('admin-dashboard.php', {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'X-Requested-With': 'fetch' }
        }).then(function (r) {
            if (r.redirected || !r.ok) throw new Error('HTTP ' + r.status);   // signed out, or a server error
            return r.text();
        }).then(function (html) {
            return new DOMParser().parseFromString(html, 'text/html');
        });
    }

    /* The Loans table and its tab counts, re-read from the server (keeps the active filter + page). */
    let _psLoansBusy = false;
    function _psRefreshLoansTable() {
        if (_psLoansBusy) return Promise.resolve(false);
        _psLoansBusy = true;
        return _psFetchPageDoc().then(function (doc) {
            const fresh = doc.querySelector('#eq-loan-table tbody');
            const live = document.querySelector('#eq-loan-table tbody');
            if (!fresh || !live) return false;
            live.innerHTML = fresh.innerHTML;
            doc.querySelectorAll('#eqLoanFilter [data-loan-filter]').forEach(function (f) {
                const key = f.getAttribute('data-loan-filter');
                const cur = document.querySelector('#eqLoanFilter [data-loan-filter="' + key + '"] .eq-loan-tab-count');
                const nw = f.querySelector('.eq-loan-tab-count');
                if (cur && nw) { cur.textContent = nw.textContent; cur.className = nw.className; }
            });
            if (typeof window.psRefreshEquipmentLoans === 'function') window.psRefreshEquipmentLoans(true);   // keeps filter + page
            return true;
        }).then(function (ok) { _psLoansBusy = false; return ok === true; }, function (e) { _psLoansBusy = false; throw e; });
    }
    // The live poller (admin-live-render.js) calls this when a request arrives or changes, so a new
    // student / faculty request shows up in Equipment > Loans without anyone reloading the page.
    window.psRefreshLoansTable = function () { return _psRefreshLoansTable().catch(function () { return false; /* try again on the next poll */ }); };

    /* Facilities > Reservations: re-read the rows from the server and merge them into the table that is on screen.
       Rows that already exist keep their element (an open drawer or dialog still points at it) and only get the new
       data-* values and cell contents; new reservations are added, removed ones dropped. The table script
       (admin-rooms-reservations-table.js) then re-sorts, re-filters and re-counts on "rr:rows-changed", so the active
       tab, search, sort and page stay where they were. Used by the live hub (admin-live.js). */
    let _psRoomsBusy = false;
    function _psRefreshRoomReservations() {
        const live = document.querySelector('#rrTable tbody');
        if (!live) return Promise.resolve(true);          // Facilities screen not on this page
        if (_psRoomsBusy) return Promise.resolve(false);
        _psRoomsBusy = true;
        return _psFetchPageDoc().then(function (doc) {
            const fresh = doc.querySelector('#rrTable tbody');
            if (!fresh) return;
            const freshRows = Array.prototype.slice.call(fresh.querySelectorAll('tr.ps-rr-row'));
            // The table script keeps hold of the hidden "No reservations match" row (#rrNoMatch) inside this tbody,
            // so it must never be removed or replaced. Only the "No reservations yet" placeholder is ours to manage.
            const placeholder = function (root) {
                return Array.prototype.filter.call(root.children, function (r) {
                    return r.id !== 'rrNoMatch' && !r.classList.contains('ps-rr-row') && r.querySelector('td.rm-empty-cell');
                })[0] || null;
            };
            const liveById = {};
            Array.prototype.forEach.call(live.querySelectorAll('tr.ps-rr-row'), function (r) { liveById[r.getAttribute('data-rr-id')] = r; });
            const keep = {};
            freshRows.forEach(function (fr) {
                const id = fr.getAttribute('data-rr-id');
                keep[id] = true;
                const lr = liveById[id];
                if (!lr) {                                 // a new reservation
                    live.insertBefore(document.importNode(fr, true), live.firstElementChild);
                    return;
                }
                // existing row: same element, new values
                Array.prototype.slice.call(lr.attributes).forEach(function (a) {
                    if (a.name.indexOf('data-') === 0 && !fr.hasAttribute(a.name)) lr.removeAttribute(a.name);
                });
                Array.prototype.forEach.call(fr.attributes, function (a) {
                    if (a.name.indexOf('data-') === 0 && lr.getAttribute(a.name) !== a.value) lr.setAttribute(a.name, a.value);
                });
                const lc = lr.children, fc = fr.children;
                for (let i = 0; i < fc.length && i < lc.length; i++) {
                    if (lc[i].innerHTML !== fc[i].innerHTML) lc[i].innerHTML = fc[i].innerHTML;
                }
            });
            Object.keys(liveById).forEach(function (id) { if (!keep[id]) liveById[id].remove(); });
            const livePh = placeholder(live);
            if (freshRows.length) {
                if (livePh) livePh.remove();
            } else if (!livePh) {
                const freshPh = placeholder(fresh);
                if (freshPh) live.insertBefore(document.importNode(freshPh, true), live.firstElementChild);
            }
            document.dispatchEvent(new CustomEvent('rr:rows-changed'));   // re-sort, re-filter, re-count, re-draw statuses
        }).then(function () { _psRoomsBusy = false; return true; }, function (e) { _psRoomsBusy = false; throw e; });
    }
    window.psRefreshRoomReservations = function () { return _psRefreshRoomReservations().catch(function () { return false; }); };

    /* Equipment: Catalog numbers (fragment endpoint) + the Loans table and its tab counts. */
    function _psRefreshEquipment() {
        const catalog = new Promise(function (resolve) {
            if (typeof window.psRefreshInventoryTbody !== 'function') { resolve(); return; }
            window.psRefreshInventoryTbody(resolve);
            setTimeout(resolve, 15000);   // never leave the loading bar hanging
        });
        return Promise.all([catalog, _psRefreshLoansTable()]);
    }

    window.psRefreshActiveTab = function (tab) {
        // back to the top, like most apps do when you tap the tab you are on
        try {
            const m = document.getElementById('app-main');
            if (m && m.scrollTop > 0) m.scrollTo({ top: 0, behavior: 'smooth' });
            if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: 'smooth' });
        } catch (_) { }
        if (tab === 'settings' || tab === 'imports' || tab === 'reports') return;   // forms: nothing to reload
        if (_psRefreshBusy) return;

        let job = null;
        if (tab === 'dashboard' && typeof window.psRefreshDashboard === 'function') job = window.psRefreshDashboard;
        else if (tab === 'inventory') job = _psRefreshEquipment;
        else if (tab === 'faculty' && typeof window.adminRefreshFacultyList === 'function') job = window.adminRefreshFacultyList;
        else if (tab === 'activity' && typeof window.psActivityRefresh === 'function') job = window.psActivityRefresh;

        if (!job) { window.location.reload(); return; }   // Facilities, Admins: a normal soft refresh

        _psRefreshBusy = true;
        const started = Date.now();
        _psRefreshBar(true);
        Promise.resolve().then(job).catch(function () {
            if (typeof showToast === 'function') showToast('Could not refresh. Please check your connection.');
        }).then(function () {
            // keep the bar up for a moment so a very quick refresh still reads as "refreshed"
            setTimeout(function () { _psRefreshBar(false); _psRefreshBusy = false; }, Math.max(0, 450 - (Date.now() - started)));
        });
    };

    /* ── Sidebar nav items ────────────────────────────────────── */
    document.querySelectorAll('.nav-item[data-tab]').forEach(btn => {
        btn.addEventListener('click', function (e) {
            e.preventDefault();
            const tab = this.dataset.tab;
            const cur = document.querySelector('.tab-panel.active');
            // A real click on the tab you are already on refreshes it. Clicks made by code
            // (e.g. a Dashboard card jumping to a screen) are not real clicks and still just open the screen.
            if (e.isTrusted && cur && cur.id === 'panel-' + tab) {
                _closeMobileSidebar();
                window.psRefreshActiveTab(tab);
                return;
            }
            _switchTabDOM(tab, this);
        });
    });

    /* ── Mobile sidebar drawer: hamburger toggle + backdrop + Esc ── */
    const sidebarToggleBtn = document.getElementById('sidebarToggleBtn');
    const sidebarBackdrop = document.getElementById('sidebarBackdrop');
    if (sidebarToggleBtn) {
        sidebarToggleBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            const isOpen = document.body.classList.toggle('sidebar-open');
            sidebarToggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        });
    }
    if (sidebarBackdrop) {
        sidebarBackdrop.addEventListener('click', _closeMobileSidebar);
    }
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') _closeMobileSidebar();
    });

    /* ── Desktop sidebar collapse (icon-rail): the toggle in the sidebar's
       brand row. Independent of the mobile drawer above — this
       only resizes the always-inline desktop sidebar; #app-main
       (flex:1) naturally expands into the freed width. Preference
       persists across reloads via localStorage. ── */
    const sidebarCollapseBtn = document.getElementById('sidebarCollapseBtn');
    function _setSidebarCollapsed(collapsed) {
        document.body.classList.toggle('sidebar-collapsed', collapsed);
        if (sidebarCollapseBtn) {
            sidebarCollapseBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
            sidebarCollapseBtn.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
        }
        LS.set('sidebarCollapsed', collapsed ? '1' : '0');
    }
    if (sidebarCollapseBtn) {
        sidebarCollapseBtn.addEventListener('click', function () {
            if (window.innerWidth <= 768) { _closeMobileSidebar(); return; }   // phones: close the drawer
            if (window.innerWidth <= 1024) return;                             // tablets: always an icon rail
            _setSidebarCollapsed(!document.body.classList.contains('sidebar-collapsed'));
        });
        // Restore the person's last preference on load.
        if (LS.get('sidebarCollapsed') === '1') _setSidebarCollapsed(true);
    }

    /* ── Lending sub-nav ─────────────────────────────────────── */
    document.querySelectorAll('.lending-nav-btn').forEach(btn => {
        btn.addEventListener('click', function () { switchLendingSub(this.dataset.lendingNav); });
    });

    /* ── Borrow History toggle ───────────────────────────────── */
    document.querySelectorAll('.history-toggle-btn').forEach(btn => {
        btn.addEventListener('click', function () {
            const tabName = this.dataset.historyTab;
            if (tabName === 'reg-archived') {
                // Single standalone button (not part of a mutually-exclusive
                // pair like Pending/Return or Approved/Declined) — so unlike
                // switchHistoryTab, this one should collapse on a second click.
                const panel = document.getElementById('history-' + tabName);
                const isOpen = this.classList.contains('active');
                if (isOpen) {
                    this.classList.remove('active');
                    if (panel) panel.classList.remove('active');
                } else {
                    this.classList.add('active');
                    if (panel) panel.classList.add('active');
                }
            } else {
                switchHistoryTab(tabName);
            }
        });
    });

    /* ── Rooms Registry toggle ───────────────────────────────── */
    document.querySelectorAll('[data-rooms-tab]').forEach(btn => {
        btn.addEventListener('click', function () { switchRoomsTab(this.dataset.roomsTab); });
    });

    /* ── Settings sub-tabs ───────────────────────────────────── */
    document.querySelectorAll('#settMainTabs .rq-sub-tab').forEach(btn => {
        btn.addEventListener('click', function () { switchSettMainTab(this.dataset.settPanel); });
    });

    /* ▼ ADMIN-ACCOUNTS-PANEL-BEGIN ───────────────────────────────────────────
       Sidebar → Admins (Super Admin only).
       Left: list of admin accounts. Right: the selected admin's details,
       actions (edit · lock · unlock · delete) and activity history.
       Talks to api/manage-admin-account.php, api/create-admin-account.php and
       api/admin-activity.php; the server re-checks every rule. */

    const ADM_API = 'account-management/api/manage-admin-account.php';
    const ADM_CREATE_API = 'account-management/api/create-admin-account.php';
    const ADM_ACTIVITY_API = 'activity/api/admin-activity.php';
    const ADM_MAX_DAYS = 30;
    const ADM_TZ = 'Asia/Manila';

    function admEl(tag, cls, text) {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
    }

    /* Hide every password field inside `root` again and put the eye buttons back to
       their initial icon, so a revealed password never stays on screen the next time
       a dialog is shown. */
    function admResetPwEyes(root) {
        if (!root) return;
        root.querySelectorAll('.fac-pw-toggle').forEach(function (btn) {
            (btn.dataset.target || '').split(',').forEach(function (id) {
                const inp = document.getElementById(id.trim());
                if (inp) inp.type = 'password';
            });
            btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:17px">visibility</span>';
        });
    }

    function admIcon(name) {
        const s = admEl('span', 'material-symbols-outlined', name);
        s.setAttribute('aria-hidden', 'true');
        return s;
    }

    /* ── Rules for NEW admin accounts ─────────────────────────────
       create-admin-account.php enforces the same rules on the server; these only give instant feedback. */
    const ADM_EMAIL_DOMAIN = '@admin.edu';

    /* '' when the email is fine, otherwise the message to show. `email` is already trimmed + lower-cased. */
    function admEmailError(email) {
        if (!email) return 'Admin email is required.';
        if (email.slice(-ADM_EMAIL_DOMAIN.length) !== ADM_EMAIL_DOMAIN) {
            return 'Admin emails must end in ' + ADM_EMAIL_DOMAIN + ' (e.g. name' + ADM_EMAIL_DOMAIN + ').';
        }
        const local = email.slice(0, -ADM_EMAIL_DOMAIN.length);
        if (!local) return 'Add a name before ' + ADM_EMAIL_DOMAIN + ' (e.g. name' + ADM_EMAIL_DOMAIN + ').';
        if (local.length > 64) return 'The part before ' + ADM_EMAIL_DOMAIN + ' can be at most 64 characters.';
        if (!/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(local) || local.indexOf('..') !== -1) {
            return 'Before ' + ADM_EMAIL_DOMAIN + ', use only letters, numbers, dots, hyphens or underscores (start and end with a letter or number).';
        }
        return '';
    }

    /* Which password rules are met + a strength level for the meter:
       0 empty · 1 Weak · 2 Fair · 3 Good (all rules met) · 4 Strong (all rules met and 12+ characters). */
    function admPasswordInfo(pw) {
        const rules = {
            len: pw.length >= 8,
            upper: /[A-Z]/.test(pw),
            lower: /[a-z]/.test(pw),
            num: /[0-9]/.test(pw),
            sym: /[^A-Za-z0-9\s]/.test(pw)
        };
        const met = Object.keys(rules).filter(function (k) { return rules[k]; }).length;
        const ok = met === 5 && pw.length <= 72;
        let level = 0;
        if (pw) level = met <= 2 ? 1 : (met < 5 ? 2 : (pw.length >= 12 ? 4 : 3));
        return { rules: rules, met: met, ok: ok, level: level, label: ['Enter a password', 'Weak', 'Fair', 'Good', 'Strong'][level] };
    }

    /* The message to show when a password is rejected (same wording as the server). */
    function admPasswordError(pw) {
        if (!pw) return 'Password is required.';
        if (pw.length < 8) return 'Password must be at least 8 characters.';
        if (pw.length > 72) return 'Password can be at most 72 characters.';
        const r = admPasswordInfo(pw).rules, missing = [];
        if (!r.upper) missing.push('an uppercase letter');
        if (!r.lower) missing.push('a lowercase letter');
        if (!r.num) missing.push('a number');
        if (!r.sym) missing.push('a special character (for example ! @ # $ %)');
        return missing.length ? 'Password must include ' + missing.join(', ') + '.' : '';
    }

    /* "Oct 7" — day shown in the status tag (campus timezone) */
    function admShortDate(ts) {
        return new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: ADM_TZ });
    }

    function overdueDuration(seconds) {
        var minutes = Math.max(1, Math.floor(Math.max(0, Number(seconds) || 0) / 60));
        if (minutes < 60) return minutes + ' ' + (minutes === 1 ? 'minute' : 'minutes');
        var hours = Math.floor(minutes / 60);
        if (hours < 24) return hours + ' ' + (hours === 1 ? 'hour' : 'hours');
        var days = Math.floor(hours / 24);
        return days + ' ' + (days === 1 ? 'day' : 'days');
    }

    /* "Oct 7, 2026, 3:00 PM" */
    function admLongDate(ts) {
        return new Date(ts * 1000).toLocaleString('en-US', {
            month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: ADM_TZ
        });
    }

    /* ── Shared activity timeline ─────────────────────────────────
       One renderer for the Activity page and the per-admin timeline in the
       Admins panel. Both read api/admin-activity.php, so they always agree. */
    function actDayKey(ts) {
        return new Date(ts * 1000).toLocaleDateString('en-CA', { timeZone: ADM_TZ }); // YYYY-MM-DD
    }
    function actDayLabel(ts) {
        const key = actDayKey(ts);
        const nowSec = Date.now() / 1000;
        if (key === actDayKey(nowSec)) return 'Today';
        if (key === actDayKey(nowSec - 86400)) return 'Yesterday';
        return new Date(ts * 1000).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: ADM_TZ });
    }
    function actTimeLabel(ts) {
        return new Date(ts * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: ADM_TZ });
    }

    /* cfg: { feed, pager, params(): {actor, filter, range}, showActor: bool, onTotals(n) }
       Shows ONE page (15 events) at a time; the server counts the total and caps paging at the
       3,000 most recent events, so a huge log can never slow the page down. */
    function createActivityFeed(cfg) {
        let page = 1;
        let token = 0;        // ignores answers that arrive after the filters changed
        let lastKey = '';
        let lastList = null;

        const pg = cfg.pager;
        const infoEl = pg.querySelector('.act-pager-info');
        const ctlEl = pg.querySelector('.act-pager-ctl');
        const numsEl = pg.querySelector('.act-pager-nums');
        const prevBtn = pg.querySelector('[data-pg="prev"]');
        const nextBtn = pg.querySelector('[data-pg="next"]');

        function message(icon, text, retry) {
            cfg.feed.textContent = '';
            const box = admEl('div', 'act-feed-msg');
            box.appendChild(admIcon(icon));
            box.appendChild(admEl('p', '', text));
            if (retry) {
                const b = admEl('button', 'ps-btn ps-btn--ghost ps-btn--sm', 'Try again');
                b.type = 'button';
                b.addEventListener('click', function () { fetchPage(); });
                box.appendChild(b);
            }
            cfg.feed.appendChild(box);
        }

        function appendEvents(events) {
            events.forEach(function (ev) {
                const key = actDayKey(ev.ts);
                if (key !== lastKey) {
                    cfg.feed.appendChild(admEl('h5', 'act-day', actDayLabel(ev.ts)));
                    lastList = admEl('ul', 'act-events');
                    cfg.feed.appendChild(lastList);
                    lastKey = key;
                }
                const li = admEl('li', 'act-event act-event--' + (ev.tone || 'neutral'));
                const ico = admEl('span', 'act-event-icon');
                ico.appendChild(admIcon(ev.icon || 'history'));
                li.appendChild(ico);

                const body = admEl('div', 'act-event-body');
                body.appendChild(admEl('div', 'act-event-text', ev.text));
                if (ev.meta) body.appendChild(admEl('div', 'act-event-meta', ev.meta)); // e.g. the rule that applied
                if (ev.ref_type && ev.ref_id) {
                    const jump = admEl('button', 'act-event-jump');
                    jump.type = 'button';
                    jump.setAttribute('data-ref-type', ev.ref_type);
                    jump.setAttribute('data-ref-id', String(ev.ref_id));
                    var labelText = 'View ' + (ev.ref_type === 'reservation' ? 'reservation' : (ev.ref_type === 'room' ? 'facility' : 'request')) + ' #' + ev.ref_id;
                    jump.appendChild(document.createTextNode(labelText));
                    const jumpIco = admIcon('open_in_new');
                    jumpIco.style.fontSize = '12px';
                    jumpIco.style.marginLeft = '4px';
                    jump.appendChild(jumpIco);
                    body.appendChild(jump);
                }
                li.appendChild(body);
                if (cfg.showActor) {
                    // "Who" gets its own column so a wide timeline stays easy to scan.
                    li.classList.add('act-event--who');
                    const who = admEl('div', 'act-event-who');
                    if (ev.actor_type === 'auto') who.appendChild(admEl('span', 'act-pill', 'Automatic'));
                    else {
                        who.appendChild(document.createTextNode(ev.actor_name));
                        if (ev.actor_label) who.appendChild(admEl('span', 'act-no', ev.actor_label));
                    }
                    li.appendChild(who);
                }
                li.appendChild(admEl('time', 'act-event-time', actTimeLabel(ev.ts)));
                lastList.appendChild(li);
            });
        }

        /* 1 … 4 5 6 … 12 — always first, last and the current page ±1 */
        function pageList(total, current) {
            const keep = new Set([1, total, current - 1, current, current + 1]);
            const list = [];
            let last = 0;
            Array.from(keep).filter(function (n) { return n >= 1 && n <= total; })
                .sort(function (x, y) { return x - y; })
                .forEach(function (n) {
                    if (n - last > 1) list.push('gap');
                    list.push(n);
                    last = n;
                });
            return list;
        }

        function renderPager(d) {
            if (!d.total) { pg.hidden = true; return; }
            pg.hidden = false;
            const start = (d.page - 1) * d.per_page + 1;
            const end = Math.min(d.page * d.per_page, d.total);
            infoEl.textContent = 'Showing ' + start.toLocaleString() + '\u2013' + end.toLocaleString() + ' of ' + d.total.toLocaleString() +
                (d.capped ? ' most recent \u2014 narrow the filters or Export for older activity' : '');
            ctlEl.hidden = d.pages <= 1;
            prevBtn.disabled = d.page <= 1;
            nextBtn.disabled = d.page >= d.pages;
            numsEl.textContent = '';
            pageList(d.pages, d.page).forEach(function (n) {
                if (n === 'gap') { numsEl.appendChild(admEl('span', 'act-pager-gap', '\u2026')); return; }
                const btn = admEl('button', 'act-pager-btn' + (n === d.page ? ' is-active' : ''), String(n));
                btn.type = 'button';
                btn.setAttribute('data-page', String(n));
                btn.setAttribute('aria-label', 'Page ' + n);
                if (n === d.page) btn.setAttribute('aria-current', 'page');
                numsEl.appendChild(btn);
            });
        }

        function fetchPage(scroll, showLoading) {
            const p = cfg.params();
            const myToken = ++token;
            lastKey = '';
            lastList = null;
            if (showLoading !== false) message('hourglass_top', 'Loading activity\u2026');
            const url = ADM_ACTIVITY_API + '?actor=' + encodeURIComponent(p.actor) +
                '&filter=' + encodeURIComponent(p.filter) + '&range=' + encodeURIComponent(p.range) + '&page=' + page;
            return fetch(url, { credentials: 'same-origin' })
                .then(function (res) { return res.json().catch(function () { return {}; }).then(function (j) { return { ok: res.ok, status: res.status, data: j }; }); })
                .then(function (r) {
                    if (myToken !== token) return; // the user moved on
                    if (!r.ok || r.data.status !== 'success') {
                        pg.hidden = true;
                        message('error', (r.data && r.data.message) || ('Something went wrong (server code ' + (r.status || 'none') + '). Please try again.'), true);
                        return;
                    }
                    const d = r.data;
                    page = d.page; // the server clamps out-of-range pages
                    cfg.feed.textContent = '';
                    if (cfg.onTotals && d.totals && typeof d.totals.all === 'number') cfg.onTotals(d.totals.all);
                    if (!d.items.length) {
                        pg.hidden = true;
                        message('history', p.filter === 'all' ? 'No activity for this selection yet.' : 'Nothing here for this filter yet.');
                        return;
                    }
                    appendEvents(d.items);
                    renderPager(d);
                    if (scroll && cfg.feed.getBoundingClientRect().top < 0) cfg.feed.scrollIntoView({ behavior: 'smooth', block: 'start' });
                })
                .catch(function () {
                    if (myToken !== token) return;
                    pg.hidden = true;
                    message('wifi_off', 'Couldn\u2019t load activity. Check your connection.', true);
                });
        }

        function go(n) { page = n; fetchPage(true); }

        prevBtn.addEventListener('click', function () { go(page - 1); });
        nextBtn.addEventListener('click', function () { go(page + 1); });
        numsEl.addEventListener('click', function (e) {
            const btn = e.target.closest('[data-page]');
            if (btn) go(parseInt(btn.getAttribute('data-page'), 10) || 1);
        });

        /* load(true) = filters changed → back to page 1 */
        function load(resetPage, showLoading) {
            if (resetPage) page = 1;
            return fetchPage(false, showLoading);
        }

        return { load: load };
    }

    (function initAdminAccountsPanel() {
        const list = document.getElementById('am-list');
        const editModal = document.getElementById('admEditModal');
        if (!list || !editModal) return; // not a Super Admin — nothing rendered

        const addModal = document.getElementById('amAddModal');
        const dormantModal = document.getElementById('admDormantModal'); // the "Lock account" dialog
        const deleteModal = document.getElementById('admDeleteModal');
        const detail = document.getElementById('am-detail');
        const detailBody = document.getElementById('am-detail-body');
        const detailEmpty = document.getElementById('am-detail-empty');
        const feed = document.getElementById('am-feed');
        const pager = document.getElementById('am-pager');
        const listEmpty = document.getElementById('am-list-empty');
        const addBtn = document.getElementById('am-add-btn');

        let current = null;   // the selected .am-item
        let busy = false;
        let filter = 'all';

        const items = function () { return Array.from(list.querySelectorAll('.am-item')); };

        /* ── modal plumbing ───────────────────────────────────── */
        function openModal(m) { m.classList.add('ps-modal-open'); }
        function closeModal(m) { m.classList.remove('ps-modal-open'); busy = false; }

        function showAlert(id, msg) {
            const el = document.getElementById(id);
            if (!el) return;
            el.textContent = msg;
            el.className = 'alert-banner alert-error';
        }
        function clearAlert(id) {
            const el = document.getElementById(id);
            if (el) { el.textContent = ''; el.className = 'alert-banner hidden'; }
        }
        function resetPasswordFields(ids, modal) {
            ids.forEach(function (i) {
                const f = document.getElementById(i);
                if (!f) return;
                f.value = '';
                f.type = 'password';
            });
            admResetPwEyes(modal);
        }

        document.querySelectorAll('[data-adm-close]').forEach(function (b) {
            b.addEventListener('click', function () {
                closeModal(document.getElementById(b.getAttribute('data-adm-close')));
            });
        });
        document.addEventListener('keydown', function (e) {
            if (e.key !== 'Escape') return;
            [addModal, editModal, dormantModal, deleteModal].forEach(function (m) {
                if (m && m.classList.contains('ps-modal-open')) closeModal(m);
            });
        });

        /* One POST helper for edit / lock / unlock / delete */
        function call(fields) {
            const fd = new FormData();
            Object.keys(fields).forEach(function (k) { fd.append(k, fields[k]); });
            fd.append('csrf_token', getCsrfToken());
            return fetch(ADM_API, { method: 'POST', body: fd, credentials: 'same-origin' })
                .then(function (res) {
                    return res.json().catch(function () { return {}; }).then(function (j) {
                        return { ok: res.ok, data: j };
                    });
                });
        }
        function msgOf(r) {
            return (r.data && (r.data.message || r.data.error)) || 'Something went wrong. Please try again.';
        }
        function setBusy(btn, on, html) {
            btn.disabled = on;
            if (html !== undefined) btn.innerHTML = html;
        }

        /* ── seats (header counter + Add button) ──────────────── */
        /* The Activity page's "Who" list mirrors the admin accounts, so changes here show up there at once. */
        function adminLabel(role, no) {
            const n = parseInt(no, 10) || 0;
            return n > 0 ? (role === 'Super Admin' ? 'Super Admin ' : 'Admin ') + n : role;
        }

        function syncActorOption(id, name, adminNo, role) {
            const sel = document.getElementById('act-actor');
            if (!sel || !id) return;
            let opt = Array.from(sel.options).find(function (o) { return o.value === String(id); });
            if (name === null) { if (opt) opt.remove(); return; }
            if (!opt) { opt = document.createElement('option'); opt.value = String(id); sel.appendChild(opt); }
            opt.textContent = name + (parseInt(adminNo, 10) > 0 ? ' (' + adminLabel(role, adminNo) + ')' : '');
        }

        function updateSeats(count, remaining) {
            const text = document.getElementById('am-seats-text');
            if (text) {
                text.textContent = '';
                text.appendChild(admEl('strong', '', count + ' of 5'));
                text.appendChild(document.createTextNode(' seats used'));
            }
            if (addBtn) {
                addBtn.disabled = remaining <= 0;
                if (remaining <= 0) addBtn.title = 'All 5 seats are in use. Delete an account to free one.';
                else addBtn.removeAttribute('title');
            }
        }

        /* ── list ─────────────────────────────────────────────── */
        function initials(name) {
            const parts = String(name || '').trim().split(/\s+/);
            let out = (parts[0] || '?').charAt(0).toUpperCase();
            if (parts.length > 1) out += parts[parts.length - 1].charAt(0).toUpperCase();
            return out;
        }

        function buildItem(a) {
            const b = admEl('button', 'am-item');
            b.type = 'button';
            b.setAttribute('role', 'option');
            b.setAttribute('aria-selected', 'false');
            b.setAttribute('data-id', String(a.id || ''));
            b.setAttribute('data-name', a.name);
            b.setAttribute('data-email', a.email);
            b.setAttribute('data-role', a.role);
            b.setAttribute('data-admin-no', a.adminNo ? String(a.adminNo) : '');
            b.setAttribute('data-created', a.created || '');
            b.setAttribute('data-last-login', '');
            b.setAttribute('data-locked-until', '0');
            b.setAttribute('data-you', '0');
            b.setAttribute('data-manage', a.role === 'Admin' ? '1' : '0');
            b.appendChild(admEl('span', 'am-avatar', initials(a.name)));
            const main = admEl('span', 'am-item-main');
            main.appendChild(admEl('span', 'am-item-name', a.name));
            main.appendChild(admEl('span', 'am-item-email', a.email));
            b.appendChild(main);
            const lock = admEl('span', 'material-symbols-outlined am-item-lock', 'lock');
            lock.hidden = true;
            lock.title = 'Locked';
            b.appendChild(lock);
            return b;
        }

        function syncItemLock(item) {
            const lock = item.querySelector('.am-item-lock');
            if (lock) lock.hidden = !(parseInt(item.getAttribute('data-locked-until'), 10) > 0);
        }

        function refreshListEmpty() {
            const visible = items().filter(function (i) { return !i.hidden; }).length;
            listEmpty.hidden = visible > 0;
            listEmpty.textContent = items().length ? 'No admins match your search.' : 'No accounts found.';
        }

        document.getElementById('am-search').addEventListener('input', function () {
            const q = this.value.trim().toLowerCase();
            items().forEach(function (i) {
                const hay = (i.getAttribute('data-name') + ' ' + i.getAttribute('data-email')).toLowerCase();
                i.hidden = q !== '' && hay.indexOf(q) === -1;
            });
            refreshListEmpty();
        });

        list.addEventListener('click', function (e) {
            const item = e.target.closest('.am-item');
            if (item) select(item, true);
        });

        /* ↑ / ↓ move through the list */
        list.addEventListener('keydown', function (e) {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            const shown = items().filter(function (i) { return !i.hidden; });
            const idx = shown.indexOf(document.activeElement);
            if (idx === -1) return;
            const next = shown[idx + (e.key === 'ArrowDown' ? 1 : -1)];
            if (next) { e.preventDefault(); next.focus(); select(next, false); }
        });

        /* ── detail ───────────────────────────────────────────── */
        function setTag(el, text, kind, icon) {
            el.className = 'am-tag' + (kind ? ' am-tag--' + kind : '');
            el.textContent = '';
            if (icon) el.appendChild(admIcon(icon));
            el.appendChild(document.createTextNode(text));
        }

        function renderDetail(item) {
            const name = item.getAttribute('data-name');
            const role = item.getAttribute('data-role');
            const until = parseInt(item.getAttribute('data-locked-until'), 10) || 0;
            const you = item.getAttribute('data-you') === '1';
            const manage = item.getAttribute('data-manage') === '1';

            document.getElementById('am-d-avatar').textContent = initials(name);
            document.getElementById('am-d-name').textContent = name;
            document.getElementById('am-d-email').textContent = item.getAttribute('data-email');
            // One badge: "Super Admin 1" / "Admin 2" (just the role when the account has no number)
            setTag(document.getElementById('am-d-role'), adminLabel(role, item.getAttribute('data-admin-no')), role === 'Super Admin' ? 'super' : '');
            if (until) setTag(document.getElementById('am-d-status'), 'Locked until ' + admShortDate(until), 'locked', 'lock');
            else setTag(document.getElementById('am-d-status'), 'Active', 'active');

            document.getElementById('am-f-login').textContent = item.getAttribute('data-last-login') || 'Never';
            document.getElementById('am-f-created').textContent = item.getAttribute('data-created') || '—';
            document.getElementById('am-f-total').textContent = '—';

            const actions = document.getElementById('am-d-actions');
            const note = document.getElementById('am-d-note');
            actions.hidden = !manage;
            note.hidden = manage;
            if (!manage) {
                document.getElementById('am-d-note-text').textContent = you
                    ? 'This is your account. Change your own details from Settings → My Account.'
                    : 'Super Admin accounts are protected and can\u2019t be edited, locked or deleted here.';
            }
            document.getElementById('am-lock-icon').textContent = until ? 'lock_open' : 'lock';
            document.getElementById('am-lock-label').textContent = until ? 'Unlock' : 'Lock';
        }

        function select(item, scrollOnMobile) {
            items().forEach(function (i) {
                const on = i === item;
                i.classList.toggle('is-selected', on);
                i.setAttribute('aria-selected', on ? 'true' : 'false');
            });
            current = item;
            detailEmpty.hidden = true;
            detailBody.hidden = false;
            renderDetail(item);
            resetFeedFilter();
            adminFeed.load(true);
            if (scrollOnMobile && window.matchMedia('(max-width: 900px)').matches) {
                detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        }

        function clearSelection() {
            current = null;
            items().forEach(function (i) { i.classList.remove('is-selected'); i.setAttribute('aria-selected', 'false'); });
            detailBody.hidden = true;
            detailEmpty.hidden = false;
        }

        /* Who shows when the panel opens: your own account (the signed-in Super Admin), else any Super Admin,
           else the first manageable admin, else the first row. */
        function defaultItem() {
            const all = items();
            return all.find(function (i) { return i.getAttribute('data-you') === '1'; })
                || all.find(function (i) { return i.getAttribute('data-role') === 'Super Admin'; })
                || all.find(function (i) { return i.getAttribute('data-manage') === '1'; })
                || all[0];
        }

        function ensureSelected() {
            if (current && document.body.contains(current)) return;
            const first = defaultItem();
            if (first) select(first, false);
        }

        /* Clicking Admins in the sidebar always lands on your own account. */
        function showDefault() {
            const first = defaultItem();
            if (first) select(first, false);
        }

        const navAdmins = document.querySelector('.nav-item[data-tab="admins"]');
        if (navAdmins) navAdmins.addEventListener('click', showDefault);
        if (document.getElementById('panel-admins').classList.contains('active')) ensureSelected();
        window.psAdminsPanelReady = ensureSelected; // lets ?view=admins open it with someone selected

        /* ── activity timeline (shared renderer) ──────────────── */
        const adminFeed = createActivityFeed({
            feed: feed,
            pager: pager,
            showActor: false, // the whole timeline belongs to the selected admin
            params: function () {
                return { actor: current ? current.getAttribute('data-id') : '0', filter: filter, range: 'all' };
            },
            onTotals: function (n) { document.getElementById('am-f-total').textContent = String(n); }
        });

        function resetFeedFilter() {
            filter = 'all';
            document.querySelectorAll('#am-chips .act-chip').forEach(function (c) {
                c.classList.toggle('active', c.getAttribute('data-filter') === 'all');
            });
        }

        document.getElementById('am-chips').addEventListener('click', function (e) {
            const chip = e.target.closest('.act-chip');
            if (!chip || !current) return;
            filter = chip.getAttribute('data-filter');
            document.querySelectorAll('#am-chips .act-chip').forEach(function (c) { c.classList.toggle('active', c === chip); });
            adminFeed.load(true, false);
        });

        document.getElementById('am-open-activity').addEventListener('click', function () {
            if (current && typeof window.psActivityOpen === 'function') window.psActivityOpen({ actor: current.getAttribute('data-id') });
        });

        /* ── actions on the selected admin ────────────────────── */
        document.getElementById('am-d-actions').addEventListener('click', function (e) {
            const btn = e.target.closest('[data-am-action]');
            if (!btn || busy || !current) return;
            const action = btn.getAttribute('data-am-action');
            if (action === 'edit') openEdit(current);
            else if (action === 'delete') openDelete(current);
            else if (action === 'lock') {
                if (parseInt(current.getAttribute('data-locked-until'), 10) > 0) doUnlock(current, btn);
                else openLock(current);
            }
        });

        function setLocked(item, until) {
            item.setAttribute('data-locked-until', String(until || 0));
            syncItemLock(item);
            if (item === current) renderDetail(item);
        }

        /* ── ADD ──────────────────────────────────────────────── */
        const submitBtn = document.getElementById('adm-submit-btn');

        /* Live feedback while typing: email convention + password strength */
        const admEmailInput = document.getElementById('adm-email');
        const admEmailHint = document.getElementById('adm-email-hint');
        const admEmailHintDefault = admEmailHint ? admEmailHint.innerHTML : '';
        const admPwInput = document.getElementById('adm-password');
        const admPwMeter = document.getElementById('adm-pw-meter');
        const admPwLabel = document.getElementById('adm-pw-label');
        const admPwRules = document.getElementById('adm-pw-rules');

        function showEmailHint(state) {   // state: '' (neutral) | 'ok' | 'bad'
            if (!admEmailHint) return;
            const v = admEmailInput.value.trim().toLowerCase();
            const err = v ? admEmailError(v) : '';
            admEmailHint.classList.remove('is-ok', 'is-bad');
            if (state === 'bad' && err) { admEmailHint.textContent = err; admEmailHint.classList.add('is-bad'); }
            else if (v && !err) { admEmailHint.textContent = 'Looks good.'; admEmailHint.classList.add('is-ok'); }
            else admEmailHint.innerHTML = admEmailHintDefault;
        }
        function renderPasswordStrength() {
            if (!admPwInput || !admPwMeter) return;
            const info = admPasswordInfo(admPwInput.value);
            admPwMeter.setAttribute('data-level', String(info.level));
            admPwLabel.textContent = info.label;
            admPwRules.querySelectorAll('li[data-rule]').forEach(function (li) {
                li.classList.toggle('is-met', !!info.rules[li.getAttribute('data-rule')]);
            });
        }
        if (admEmailInput) {
            admEmailInput.addEventListener('input', function () { showEmailHint(''); });   // quiet while typing, green once valid
            admEmailInput.addEventListener('blur', function () { showEmailHint('bad'); }); // spell out the problem when they leave the field
        }
        if (admPwInput) admPwInput.addEventListener('input', renderPasswordStrength);

        if (addBtn) {
            addBtn.addEventListener('click', function () {
                if (addBtn.disabled) return;
                clearAlert('adm-form-alert');
                ['adm-fullname', 'adm-email'].forEach(function (id) { document.getElementById(id).value = ''; });
                document.getElementById('adm-role').value = 'Admin';
                resetPasswordFields(['adm-password', 'adm-confirm'], addModal);
                showEmailHint('');
                renderPasswordStrength();
                openModal(addModal);
                document.getElementById('adm-fullname').focus();
            });
        }

        submitBtn.addEventListener('click', function () {
            if (busy) return;
            clearAlert('adm-form-alert');

            const fullName = document.getElementById('adm-fullname').value.trim();
            const email = document.getElementById('adm-email').value.trim().toLowerCase();
            const role = document.getElementById('adm-role').value || 'Admin';
            const password = document.getElementById('adm-password').value;
            const confirm = document.getElementById('adm-confirm').value;

            /* Client-side pre-flight (mirrors the server checks) */
            if (!fullName) return showAlert('adm-form-alert', 'Full name is required.');
            if (!email) return showAlert('adm-form-alert', 'Admin email is required.');
            const emailErr = admEmailError(email);
            if (emailErr) return showAlert('adm-form-alert', emailErr);
            const pwErr = admPasswordError(password);
            if (pwErr) return showAlert('adm-form-alert', pwErr);
            if (password !== confirm) return showAlert('adm-form-alert', 'Passwords do not match.');

            busy = true;
            const orig = submitBtn.innerHTML;
            setBusy(submitBtn, true, '<span class="material-symbols-outlined">hourglass_top</span> Creating…');

            const fd = new FormData();
            fd.append('csrf_token', getCsrfToken());
            fd.append('full_name', fullName);
            fd.append('email', email);
            fd.append('role', role);
            fd.append('password', password);
            fd.append('confirm_password', confirm);

            fetch(ADM_CREATE_API, { method: 'POST', body: fd, credentials: 'same-origin' })
                .then(function (r) { return r.json(); })
                .then(function (data) {
                    busy = false;
                    setBusy(submitBtn, false, orig);
                    if (data.status !== 'success') {
                        return showAlert('adm-form-alert', data.message || 'Something went wrong. Please try again.');
                    }
                    const item = buildItem({
                        id: data.id, name: fullName, email: email, role: role, adminNo: data.admin_no,
                        created: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: ADM_TZ })
                    });
                    list.insertBefore(item, listEmpty);
                    syncActorOption(data.id, fullName, data.admin_no, role);
                    refreshListEmpty();
                    if (typeof data.accounts_remaining === 'number') updateSeats(5 - data.accounts_remaining, data.accounts_remaining);
                    closeModal(addModal);
                    showToast('✅ ' + data.message);
                    select(item, true);
                })
                .catch(function () {
                    busy = false;
                    setBusy(submitBtn, false, orig);
                    showAlert('adm-form-alert', 'Network error — please check your connection and try again.');
                });
        });

        /* ── EDIT ─────────────────────────────────────────────── */
        function openEdit(item) {
            clearAlert('adm-edit-alert');
            document.getElementById('adm-edit-name').value = item.getAttribute('data-name') || '';
            document.getElementById('adm-edit-email').value = item.getAttribute('data-email') || '';
            resetPasswordFields(['adm-edit-pw', 'adm-edit-pw2', 'adm-edit-reauth'], editModal);
            openModal(editModal);
            document.getElementById('adm-edit-name').focus();
        }

        document.getElementById('adm-edit-save').addEventListener('click', function () {
            if (busy || !current) return;
            const btn = this;
            const item = current;
            const name = document.getElementById('adm-edit-name').value.trim();
            const email = document.getElementById('adm-edit-email').value.trim().toLowerCase();
            const pw = document.getElementById('adm-edit-pw').value;
            const pw2 = document.getElementById('adm-edit-pw2').value;
            const reauth = document.getElementById('adm-edit-reauth').value;

            clearAlert('adm-edit-alert');
            if (!name) return showAlert('adm-edit-alert', 'Full name is required.');
            if (!/^[^\s@]+@admin\.edu$/i.test(email)) return showAlert('adm-edit-alert', 'Admin emails must end in @admin.edu.');
            if (pw && pw.length < 8) return showAlert('adm-edit-alert', 'New password must be at least 8 characters.');
            if (pw !== pw2) return showAlert('adm-edit-alert', 'New passwords do not match.');
            if (!reauth) return showAlert('adm-edit-alert', 'Enter your own password to confirm.');

            busy = true;
            const orig = btn.innerHTML;
            setBusy(btn, true, '<span class="material-symbols-outlined">hourglass_top</span> Saving…');
            call({
                action: 'update', id: item.getAttribute('data-id'),
                full_name: name, email: email,
                new_password: pw, confirm_password: pw2, current_password: reauth
            }).then(function (r) {
                busy = false;
                setBusy(btn, false, orig);
                if (!r.ok || r.data.status !== 'success') {
                    document.getElementById('adm-edit-reauth').value = '';
                    return showAlert('adm-edit-alert', msgOf(r));
                }
                item.setAttribute('data-name', r.data.full_name);
                item.setAttribute('data-email', r.data.email);
                item.querySelector('.am-avatar').textContent = initials(r.data.full_name);
                item.querySelector('.am-item-name').firstChild.textContent = r.data.full_name;
                item.querySelector('.am-item-email').textContent = r.data.email;
                syncActorOption(item.getAttribute('data-id'), r.data.full_name, item.getAttribute('data-admin-no'), item.getAttribute('data-role'));
                if (item === current) renderDetail(item);
                closeModal(editModal);
                showToast(r.data.signed_out ? 'Saved. They have been signed out everywhere.' : 'Admin details saved.', 'success');
            }).catch(function () {
                busy = false;
                setBusy(btn, false, orig);
                showAlert('adm-edit-alert', 'Network error — please check your connection and try again.');
            });
        });

        /* ── LOCK ─────────────────────────────────────────────── */
        const customWrap = document.getElementById('adm-custom-days');
        const customInput = document.getElementById('adm-dormant-custom');
        const untilText = document.getElementById('adm-dormant-until-text');

        function selectedDays() {
            const chosen = document.querySelector('input[name="adm-dormant-days"]:checked');
            if (!chosen) return null;
            const raw = chosen.value === 'custom' ? customInput.value.trim() : chosen.value;
            if (!/^\d+$/.test(raw)) return null;
            const n = parseInt(raw, 10);
            return (n >= 1 && n <= ADM_MAX_DAYS) ? n : null;
        }

        function refreshUntil() {
            const chosen = document.querySelector('input[name="adm-dormant-days"]:checked');
            customWrap.hidden = !(chosen && chosen.value === 'custom');
            const n = selectedDays();
            untilText.textContent = n
                ? 'Locked until ' + admLongDate(Math.floor(Date.now() / 1000) + n * 86400)
                : 'Pick 1 to ' + ADM_MAX_DAYS + ' days (maximum ' + ADM_MAX_DAYS + ').';
        }

        document.querySelectorAll('input[name="adm-dormant-days"]').forEach(function (r) {
            r.addEventListener('change', function () {
                refreshUntil();
                if (r.value === 'custom' && r.checked) customInput.focus();
            });
        });
        customInput.addEventListener('input', refreshUntil);

        function openLock(item) {
            clearAlert('adm-dormant-alert');
            document.getElementById('adm-dormant-name').textContent = item.getAttribute('data-name') || 'This admin';
            const def = document.querySelector('input[name="adm-dormant-days"][value="7"]');
            if (def) def.checked = true;
            customInput.value = '';
            refreshUntil();
            openModal(dormantModal);
        }

        document.getElementById('adm-dormant-save').addEventListener('click', function () {
            if (busy || !current) return;
            const btn = this;
            const item = current;
            const days = selectedDays();
            clearAlert('adm-dormant-alert');
            if (!days) return showAlert('adm-dormant-alert', 'Choose between 1 and ' + ADM_MAX_DAYS + ' days.');

            busy = true;
            const orig = btn.innerHTML;
            setBusy(btn, true, '<span class="material-symbols-outlined">hourglass_top</span> Saving…');
            call({ action: 'dormant', id: item.getAttribute('data-id'), days: days }).then(function (r) {
                busy = false;
                setBusy(btn, false, orig);
                if (!r.ok || r.data.status !== 'success') return showAlert('adm-dormant-alert', msgOf(r));
                setLocked(item, r.data.dormant_until);
                closeModal(dormantModal);
                showToast(r.data.message, 'success');
            }).catch(function () {
                busy = false;
                setBusy(btn, false, orig);
                showAlert('adm-dormant-alert', 'Network error — please check your connection and try again.');
            });
        });

        /* ── UNLOCK (reversible, so no confirmation dialog) ───── */
        function doUnlock(item, btn) {
            busy = true;
            btn.disabled = true;
            call({ action: 'reactivate', id: item.getAttribute('data-id') }).then(function (r) {
                busy = false;
                btn.disabled = false;
                if (!r.ok || r.data.status !== 'success') return showToast(msgOf(r), 'error');
                setLocked(item, 0);
                showToast('Account unlocked.', 'success');
            }).catch(function () {
                busy = false;
                btn.disabled = false;
                showToast('Network error — please try again.', 'error');
            });
        }

        /* ── DELETE ───────────────────────────────────────────── */
        function openDelete(item) {
            clearAlert('adm-delete-alert');
            document.getElementById('adm-delete-name').textContent = item.getAttribute('data-name') || 'this admin';
            resetPasswordFields(['adm-delete-reauth'], deleteModal);
            openModal(deleteModal);
            document.getElementById('adm-delete-reauth').focus();
        }

        document.getElementById('adm-delete-confirm').addEventListener('click', function () {
            if (busy || !current) return;
            const btn = this;
            const item = current;
            const reauth = document.getElementById('adm-delete-reauth').value;
            clearAlert('adm-delete-alert');
            if (!reauth) return showAlert('adm-delete-alert', 'Enter your own password to confirm.');

            busy = true;
            const orig = btn.innerHTML;
            setBusy(btn, true, '<span class="material-symbols-outlined">hourglass_top</span> Deleting…');
            call({ action: 'delete', id: item.getAttribute('data-id'), current_password: reauth }).then(function (r) {
                busy = false;
                setBusy(btn, false, orig);
                if (!r.ok || r.data.status !== 'success') {
                    document.getElementById('adm-delete-reauth').value = '';
                    return showAlert('adm-delete-alert', msgOf(r));
                }
                const all = items();
                const pos = all.indexOf(item);
                syncActorOption(item.getAttribute('data-id'), null);
                item.remove();
                if (typeof r.data.accounts_count === 'number') updateSeats(r.data.accounts_count, r.data.accounts_remaining);
                closeModal(deleteModal);
                refreshListEmpty();
                const left = items();
                if (left.length) select(left[Math.min(pos, left.length - 1)], false);
                else clearSelection();
                showToast('Admin account deleted. A seat is free for a new admin.', 'success');
            }).catch(function () {
                busy = false;
                setBusy(btn, false, orig);
                showAlert('adm-delete-alert', 'Network error — please check your connection and try again.');
            });
        });
    })();
    /* ▲ ADMIN-ACCOUNTS-PANEL-END ───────────────────────────────────────────── */

    /* ▼ ACTIVITY-PAGE-BEGIN ──────────────────────────────────────────────────
       Sidebar → Activity (every admin). Filter chips (type) + Who + When,
       all served by api/admin-activity.php. */
    (function initActivityPage() {
        const feedEl = document.getElementById('act-feed');
        const panel = document.getElementById('panel-activity');
        if (!feedEl || !panel) return;

        const actorSel = document.getElementById('act-actor');
        const rangeSel = document.getElementById('act-range');
        const chipsEl = document.getElementById('act-chips');
        let filter = 'all';
        let loaded = false;

        const feed = createActivityFeed({
            feed: feedEl,
            pager: document.getElementById('act-pager'),
            showActor: true,
            params: function () { return { actor: actorSel.value, filter: filter, range: rangeSel.value }; }
        });

        function setChip(value) {
            filter = value;
            chipsEl.querySelectorAll('.act-chip').forEach(function (c) {
                c.classList.toggle('active', c.getAttribute('data-filter') === value);
            });
        }

        chipsEl.addEventListener('click', function (e) {
            const chip = e.target.closest('.act-chip');
            if (!chip) return;
            setChip(chip.getAttribute('data-filter'));
            feed.load(true, false);
        });
        actorSel.addEventListener('change', function () { feed.load(true); });
        rangeSel.addEventListener('change', function () { feed.load(true); });

        function ensureLoaded() {
            if (loaded) return;
            loaded = true;
            feed.load(true);
        }

        const nav = document.querySelector('.nav-item[data-tab="activity"]');
        if (nav) nav.addEventListener('click', ensureLoaded);
        if (panel.classList.contains('active')) ensureLoaded();
        window.psActivityReady = ensureLoaded; // lets ?view=activity open it with data
        /* Re-fetch the page you are on (same filters), without the "Loading…" message. Used by the click-the-active-tab refresh. */
        window.psActivityRefresh = function () { loaded = true; return feed.load(false, false); };

        /* Open Activity with a preset — used by the Admins panel and My Account.
           opts: { actor: 'all' | 'auto' | 'me' | <admin id>, filter: chip key, range: today | 7d | 30d | all } */
        window.psActivityOpen = function (opts) {
            opts = opts || {};
            const actor = opts.actor ? String(opts.actor) : 'all';
            actorSel.value = Array.from(actorSel.options).some(function (o) { return o.value === actor; }) ? actor : 'all';
            rangeSel.value = opts.range || 'all';
            setChip(opts.filter || 'all');
            loaded = true;
            if (nav) nav.click();
            feed.load(true, false);
        };

        /* Links elsewhere in the portal: <button data-act-open="auto|me"> */
        document.addEventListener('click', function (e) {
            const link = e.target.closest('[data-act-open]');
            if (!link) return;
            const which = link.getAttribute('data-act-open');
            if (which === 'auto') window.psActivityOpen({ actor: 'auto', filter: 'requests', range: '30d' });
            else if (which === 'me') window.psActivityOpen({ actor: 'me', range: '30d' });
        });

        /* Jump from Activity feed event back to source record */
        window.psJumpToRecord = function (type, id) {
            if (!type || !id) return;
            if (type === 'request') {
                const nav = document.querySelector('.nav-item[data-tab="inventory"]');
                if (nav) nav.click();
                setTimeout(function () {
                    const loanPanel = document.querySelector('#eqTabs .rq-filter-chip[data-eq-panel="eq-onloan"]');
                    if (loanPanel) loanPanel.click();
                    const filterAll = document.querySelector('#eqLoanFilter [data-loan-filter="all"]');
                    if (filterAll) filterAll.click();
                    setTimeout(function () {
                        const row = document.querySelector('#eq-loan-table tr.eq-loan-row[data-id="' + id + '"]');
                        if (row) {
                            row.scrollIntoView({ behavior: 'smooth', block: 'center' });
                            row.classList.add('notif-target-flash');
                            setTimeout(function () { row.classList.remove('notif-target-flash'); }, 2000);
                            const trigger = row.querySelector('[data-modal="ps-req-detail-modal"]') || row.querySelector('button');
                            if (trigger) trigger.click();
                        } else if (typeof showToast === 'function') {
                            showToast('Request #' + id + ' not found in current records.');
                        }
                    }, 120);
                }, 80);
            } else if (type === 'reservation') {
                const nav = document.querySelector('.nav-item[data-tab="rooms"]');
                if (nav) nav.click();
                setTimeout(function () {
                    if (typeof switchRoomsTab === 'function') switchRoomsTab('rooms-reservations');
                    const tabAll = document.querySelector('#rrTabs [data-rr-tab="all"]');
                    if (tabAll) tabAll.click();
                    setTimeout(function () {
                        const row = document.querySelector('tr.ps-rr-row[data-rr-id="' + id + '"]');
                        if (row) {
                            row.scrollIntoView({ behavior: 'smooth', block: 'center' });
                            row.classList.add('notif-target-flash');
                            setTimeout(function () { row.classList.remove('notif-target-flash'); }, 2000);
                            const trigger = row.querySelector('[data-rr-detail]');
                            if (trigger) trigger.click();
                        } else if (typeof showToast === 'function') {
                            showToast('Reservation #' + id + ' not found in current records.');
                        }
                    }, 120);
                }, 80);
            } else if (type === 'room') {
                const nav = document.querySelector('.nav-item[data-tab="rooms"]');
                if (nav) nav.click();
                setTimeout(function () {
                    if (typeof switchRoomsTab === 'function') switchRoomsTab('rooms-active');
                }, 80);
            } else if (type === 'equipment' || type === 'item') {
                const nav = document.querySelector('.nav-item[data-tab="inventory"]');
                if (nav) nav.click();
                setTimeout(function () {
                    if (typeof window.psInventoryRevealRow === 'function') window.psInventoryRevealRow(id);
                }, 80);
            }
        };

        document.addEventListener('click', function (e) {
            const jump = e.target.closest('.act-event-jump');
            if (jump) {
                e.preventDefault();
                window.psJumpToRecord(jump.getAttribute('data-ref-type'), jump.getAttribute('data-ref-id'));
            }
        });

        /* Export exactly what the filters are showing (the server applies the same visibility rules). */
        document.getElementById('act-export').addEventListener('click', function () {
            const p = { actor: actorSel.value, filter: filter, range: rangeSel.value };
            window.location.href = ADM_ACTIVITY_API + '?format=csv&actor=' + encodeURIComponent(p.actor) +
                '&filter=' + encodeURIComponent(p.filter) + '&range=' + encodeURIComponent(p.range);
        });
    })();
    /* ▲ ACTIVITY-PAGE-END ───────────────────────────────────────────────────── */


    /* ── Admin Cancel Reservation Modal ─────────────────────── */
    function openAdminCancelRrModal(rrId, roomName, facultyName, waitlistCount) {
        const modal = document.getElementById('adminCancelRrModal');
        const desc = document.getElementById('adminCancelRrDesc');
        const alertEl = document.getElementById('admin-cancel-rr-alert');
        const wlNote = document.getElementById('adminCancelRrWlNote');
        document.getElementById('adminCancelRrId').value = rrId;
        alertEl.style.display = 'none';
        desc.textContent = 'Cancel reservation for ' + facultyName + ' in ' + roomName + '?';
        if (wlNote) {
            var wn = parseInt(waitlistCount, 10) || 0;
            if (wn > 0) {
                wlNote.textContent = wn + (wn === 1 ? ' faculty member is' : ' faculty members are') + ' on the waitlist for this slot and will be notified by email.';
                wlNote.style.display = '';
            } else {
                wlNote.textContent = 'No faculty are currently on the waitlist for this slot.';
                wlNote.style.display = '';
            }
        }
        modal.style.display = 'flex';
    }

    function closeAdminCancelRrModal() {
        const modal = document.getElementById('adminCancelRrModal');
        if (modal) modal.style.display = 'none';
    }

    document.addEventListener('click', function (e) {
        const btn = e.target.closest('[data-action="admin-cancel-reservation"]');
        if (!btn) return;
        // waitlist count lives on the nearest table row
        var row = btn.closest('tr[data-rr-id]');
        var wc = row ? (row.dataset.waitlistCount || '0') : '0';
        openAdminCancelRrModal(
            btn.dataset.rrId,
            btn.dataset.roomName,
            btn.dataset.facultyName,
            wc
        );
    });

    const closeAdminCancelRrBtn = document.getElementById('closeAdminCancelRrModal');
    if (closeAdminCancelRrBtn) closeAdminCancelRrBtn.addEventListener('click', closeAdminCancelRrModal);
    const cancelAdminCancelRrBtn = document.getElementById('cancelAdminCancelRrBtn');
    if (cancelAdminCancelRrBtn) cancelAdminCancelRrBtn.addEventListener('click', closeAdminCancelRrModal);
    const adminCancelRrBackdrop = document.getElementById('adminCancelRrBackdrop');
    if (adminCancelRrBackdrop) adminCancelRrBackdrop.addEventListener('click', closeAdminCancelRrModal);

    const submitAdminCancelRrBtn = document.getElementById('submitAdminCancelRrBtn');
    if (submitAdminCancelRrBtn) {
        submitAdminCancelRrBtn.addEventListener('click', function () {
            const rrId = document.getElementById('adminCancelRrId').value;
            const alertEl = document.getElementById('admin-cancel-rr-alert');
            this.disabled = true;
            this.textContent = 'Cancelling…';

            fetch('room-reservation/api/cancel-reservation.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({
                    reservation_id: parseInt(rrId, 10),
                    csrf_token: getCsrfToken(),
                }),
            })
                .then(r => r.json())
                .then(data => {
                    this.disabled = false;
                    this.textContent = 'Confirm Cancellation';
                    if (data.error) {
                        alertEl.style.display = 'block';
                        alertEl.style.background = '#ffeaea';
                        alertEl.style.color = 'var(--danger)';
                        alertEl.textContent = data.error;
                        return;
                    }
                    closeAdminCancelRrModal();
                    var wn = parseInt(data.waitlist_notified, 10) || 0;
                    var toastMsg = 'Reservation cancelled.';
                    if (wn > 0) {
                        toastMsg += ' ' + wn + (wn === 1 ? ' waitlisted faculty was' : ' waitlisted faculty were') + ' notified.';
                    }
                    showToast(toastMsg);
                    // Reservations table: this row becomes Cancelled now (handled in admin-rooms-reservations-table.js)
                    document.dispatchEvent(new CustomEvent('rr:cancelled', { detail: { id: parseInt(rrId, 10) } }));
                    if (typeof window.adminDoPoll === 'function') window.adminDoPoll();
                })
                .catch(() => {
                    this.disabled = false;
                    this.textContent = 'Confirm Cancellation';
                    alertEl.style.display = 'block';
                    alertEl.style.background = '#ffeaea';
                    alertEl.style.color = 'var(--danger)';
                    alertEl.textContent = 'Network error. Please try again.';
                });
        });
    }

    /* ── Admin Reschedule Reservation Modal ──────────────────── */
    function openAdminRescheduleRrModal(data) {
        const modal = document.getElementById('adminRescheduleRrModal');
        if (!modal) return;
        const desc = document.getElementById('adminRescheduleRrDesc');
        const alertEl = document.getElementById('admin-reschedule-rr-alert');
        const idInp = document.getElementById('adminRescheduleRrId');
        const roomSel = document.getElementById('adminRescheduleRoomId');
        const dateInp = document.getElementById('adminRescheduleDate');
        const startInp = document.getElementById('adminRescheduleStartTime');
        const endInp = document.getElementById('adminRescheduleEndTime');
        const notesInp = document.getElementById('adminRescheduleNotes');

        alertEl.style.display = 'none';
        idInp.value = data.rrId || '';
        desc.textContent = 'Reschedule reservation for ' + (data.facultyName || 'faculty') + ' (' + (data.roomName || '') + ')';
        if (roomSel && data.roomId) roomSel.value = data.roomId;
        if (dateInp) dateInp.value = data.date || '';
        if (startInp) startInp.value = (data.startTime || '').substring(0, 5);
        if (endInp) endInp.value = (data.endTime || '').substring(0, 5);
        if (notesInp) notesInp.value = data.notes || '';

        modal.style.display = 'flex';
    }

    function closeAdminRescheduleRrModal() {
        const modal = document.getElementById('adminRescheduleRrModal');
        if (modal) modal.style.display = 'none';
    }

    document.addEventListener('click', function (e) {
        const btn = e.target.closest('[data-action="admin-reschedule-reservation"]');
        if (!btn) return;
        const row = btn.closest('tr[data-rr-id]');
        const d = row ? row.dataset : btn.dataset;
        openAdminRescheduleRrModal({
            rrId: btn.dataset.rrId || (d ? d.rrId : ''),
            roomId: btn.dataset.roomId || (row ? row.getAttribute('data-room-id') : ''),
            roomName: btn.dataset.roomName || (d ? d.room : ''),
            facultyName: btn.dataset.facultyName || (d ? d.who : ''),
            date: btn.dataset.date || (d ? d.isoDate : ''),
            startTime: btn.dataset.startTime || (d ? d.startTime : ''),
            endTime: btn.dataset.endTime || (d ? d.endTime : ''),
            notes: btn.dataset.notes || (d ? d.notes : '')
        });
    });

    const closeAdminRescheduleRrBtn = document.getElementById('closeAdminRescheduleRrModal');
    if (closeAdminRescheduleRrBtn) closeAdminRescheduleRrBtn.addEventListener('click', closeAdminRescheduleRrModal);
    const cancelAdminRescheduleRrBtn = document.getElementById('cancelAdminRescheduleRrBtn');
    if (cancelAdminRescheduleRrBtn) cancelAdminRescheduleRrBtn.addEventListener('click', closeAdminRescheduleRrModal);
    const adminRescheduleRrBackdrop = document.getElementById('adminRescheduleRrBackdrop');
    if (adminRescheduleRrBackdrop) adminRescheduleRrBackdrop.addEventListener('click', closeAdminRescheduleRrModal);

    const submitAdminRescheduleRrBtn = document.getElementById('submitAdminRescheduleRrBtn');
    if (submitAdminRescheduleRrBtn) {
        submitAdminRescheduleRrBtn.addEventListener('click', function () {
            const rrId = document.getElementById('adminRescheduleRrId').value;
            const roomId = document.getElementById('adminRescheduleRoomId').value;
            const resDate = document.getElementById('adminRescheduleDate').value;
            const startTime = document.getElementById('adminRescheduleStartTime').value;
            const endTime = document.getElementById('adminRescheduleEndTime').value;
            const notes = document.getElementById('adminRescheduleNotes').value.trim();
            const alertEl = document.getElementById('admin-reschedule-rr-alert');

            if (!resDate || !startTime || !endTime) {
                alertEl.style.display = 'block';
                alertEl.style.background = '#ffeaea';
                alertEl.style.color = 'var(--danger)';
                alertEl.textContent = 'Please fill in date, start time, and end time.';
                return;
            }
            if (startTime >= endTime) {
                alertEl.style.display = 'block';
                alertEl.style.background = '#ffeaea';
                alertEl.style.color = 'var(--danger)';
                alertEl.textContent = 'Start time must be before end time.';
                return;
            }

            this.disabled = true;
            this.textContent = 'Saving…';

            fetch('room-reservation/api/edit-reservation.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({
                    reservation_id: parseInt(rrId, 10),
                    room_id: parseInt(roomId, 10),
                    reservation_date: resDate,
                    start_time: startTime,
                    end_time: endTime,
                    notes: notes,
                    csrf_token: getCsrfToken()
                })
            })
                .then(r => r.json())
                .then(data => {
                    this.disabled = false;
                    this.textContent = 'Save & Notify';
                    if (data.status !== 'success') {
                        alertEl.style.display = 'block';
                        alertEl.style.background = '#ffeaea';
                        alertEl.style.color = 'var(--danger)';
                        alertEl.textContent = data.message || data.error || 'Failed to reschedule.';
                        return;
                    }
                    closeAdminRescheduleRrModal();
                    showToast('Reservation rescheduled. Faculty member notified.');
                    const row = document.querySelector('tr.ps-rr-row[data-rr-id="' + rrId + '"]');
                    if (row && data.reservation) {
                        const r = data.reservation;
                        row.dataset.isoDate = r.date;
                        row.dataset.startTime = r.start_time;
                        row.dataset.endTime = r.end_time;
                        row.dataset.room = r.room_name;
                        row.dataset.notes = r.notes;
                        const dateCell = row.querySelector('[data-col="datetime"]');
                        if (dateCell) {
                            dateCell.innerHTML = '<div class="eq-cell-name">' + r.date_fmt + '</div><div class="eq-cell-sub rm-nowrap">' + r.time_fmt + '</div>';
                        }
                        const facCell = row.querySelector('[data-col="facility"] .eq-cell-name');
                        if (facCell) facCell.textContent = r.room_name;
                        const reschedBtn = row.querySelector('.btn-reschedule-rr-admin');
                        if (reschedBtn) {
                            reschedBtn.dataset.roomId = r.room_id;
                            reschedBtn.dataset.roomName = r.room_name;
                            reschedBtn.dataset.date = r.date;
                            reschedBtn.dataset.startTime = r.start_time;
                            reschedBtn.dataset.endTime = r.end_time;
                            reschedBtn.dataset.notes = r.notes;
                        }
                    }
                    if (typeof window.adminDoPoll === 'function') window.adminDoPoll();
                    document.dispatchEvent(new CustomEvent('rr:rows-changed'));
                })
                .catch(() => {
                    this.disabled = false;
                    this.textContent = 'Save & Notify';
                    alertEl.style.display = 'block';
                    alertEl.style.background = '#ffeaea';
                    alertEl.style.color = 'var(--danger)';
                    alertEl.textContent = 'Network error. Please try again.';
                });
        });
    }

    /* ── Issue Review Modal ─────────────────────────────────── */
    function openIssueReviewModal(issueId, roomName, reporter, description) {
        const modal = document.getElementById('issueReviewModal');
        const desc = document.getElementById('issueReviewDesc');
        const alertEl = document.getElementById('issue-review-alert');
        document.getElementById('issueReviewId').value = issueId;
        document.getElementById('issueAdminNotes').value = '';
        document.getElementById('issueSetMaintenance').checked = false;
        alertEl.style.display = 'none';
        desc.innerHTML = '<strong>' + _escAdm(roomName) + '</strong> — reported by '
            + _escAdm(reporter) + '<br>'
            + '<span style="font-size:.82rem;color:var(--text-light);">'
            + _escAdm(description) + '</span>';
        modal.style.display = 'flex';
    }

    function closeIssueReviewModal() {
        const modal = document.getElementById('issueReviewModal');
        if (modal) modal.style.display = 'none';
    }

    function _escAdm(str) {
        return String(str || '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function _submitIssueResolution(resolution) {
        const issueId = document.getElementById('issueReviewId').value;
        const adminNotes = document.getElementById('issueAdminNotes').value.trim();
        const setMaint = document.getElementById('issueSetMaintenance').checked;
        const alertEl = document.getElementById('issue-review-alert');

        fetch('room-reservation/api/resolve-room-issue.php', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({
                issue_id: parseInt(issueId, 10),
                resolution: resolution,
                admin_notes: adminNotes,
                set_maintenance: setMaint,
                csrf_token: getCsrfToken(),
            }),
        })
            .then(r => r.json())
            .then(data => {
                document.getElementById('resolveIssueBtn').disabled = false;
                document.getElementById('resolveIssueBtn').textContent = 'Mark Resolved';
                document.getElementById('dismissIssueBtn').disabled = false;
                document.getElementById('dismissIssueBtn').textContent = 'Dismiss';
                if (data.error) {
                    alertEl.style.display = 'block';
                    alertEl.style.background = '#ffeaea';
                    alertEl.style.color = 'var(--danger)';
                    alertEl.textContent = data.error;
                    return;
                }
                closeIssueReviewModal();
                showToast('Issue report ' + resolution.toLowerCase() + '.');
                if (typeof window.adminDoPoll === 'function') window.adminDoPoll();
            })
            .catch(() => {
                document.getElementById('resolveIssueBtn').disabled = false;
                document.getElementById('resolveIssueBtn').textContent = 'Mark Resolved';
                document.getElementById('dismissIssueBtn').disabled = false;
                document.getElementById('dismissIssueBtn').textContent = 'Dismiss';
                alertEl.style.display = 'block';
                alertEl.style.background = '#ffeaea';
                alertEl.style.color = 'var(--danger)';
                alertEl.textContent = 'Network error. Please try again.';
            });
    }

    document.addEventListener('click', function (e) {
        const btn = e.target.closest('[data-action="open-issue-review"]');
        if (!btn) return;
        openIssueReviewModal(
            btn.dataset.issueId,
            btn.dataset.roomName,
            btn.dataset.reporter,
            btn.dataset.description
        );
    });

    const closeIssueReviewBtn = document.getElementById('closeIssueReviewModal');
    if (closeIssueReviewBtn) closeIssueReviewBtn.addEventListener('click', closeIssueReviewModal);
    const cancelIssueReviewBtn = document.getElementById('cancelIssueReviewBtn');
    if (cancelIssueReviewBtn) cancelIssueReviewBtn.addEventListener('click', closeIssueReviewModal);
    const issueReviewBackdrop = document.getElementById('issueReviewModalBackdrop');
    if (issueReviewBackdrop) issueReviewBackdrop.addEventListener('click', closeIssueReviewModal);

    const resolveIssueBtn = document.getElementById('resolveIssueBtn');
    if (resolveIssueBtn) {
        resolveIssueBtn.addEventListener('click', function () {
            this.disabled = true; this.textContent = 'Resolving…';
            document.getElementById('dismissIssueBtn').disabled = true;
            _submitIssueResolution('Resolved');
        });
    }
    const dismissIssueBtn = document.getElementById('dismissIssueBtn');
    if (dismissIssueBtn) {
        dismissIssueBtn.addEventListener('click', function () {
            this.disabled = true; this.textContent = 'Dismissing…';
            document.getElementById('resolveIssueBtn').disabled = true;
            _submitIssueResolution('Dismissed');
        });
    }

    /* ── Room form field-tip icons: toggle on click/tap ────────
       Hover is handled by pure CSS (:hover). This JS layer adds
       click/tap toggling for older users who can't hover precisely.
       One delegated listener on #room-form-wrap keeps it scoped.   */
    (function () {
        const wrap = document.getElementById('room-form-wrap');
        if (!wrap) return;

        wrap.addEventListener('click', function (e) {
            const tip = e.target.closest('.field-tip');

            if (tip) {
                e.stopPropagation();
                const isOpen = tip.classList.contains('tip-open');
                /* Close any other open tips first */
                wrap.querySelectorAll('.field-tip.tip-open').forEach(t => t.classList.remove('tip-open'));
                if (!isOpen) tip.classList.add('tip-open');
                return;
            }

            /* Click anywhere outside a tip closes all open tips */
            wrap.querySelectorAll('.field-tip.tip-open').forEach(t => t.classList.remove('tip-open'));
        });

        /* Keyboard support: Enter/Space toggles the tip; Escape closes all */
        wrap.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') {
                const tip = e.target.closest('.field-tip');
                if (tip) {
                    e.preventDefault();
                    const isOpen = tip.classList.contains('tip-open');
                    wrap.querySelectorAll('.field-tip.tip-open').forEach(t => t.classList.remove('tip-open'));
                    if (!isOpen) tip.classList.add('tip-open');
                }
            }
            if (e.key === 'Escape') {
                wrap.querySelectorAll('.field-tip.tip-open').forEach(t => t.classList.remove('tip-open'));
            }
        });

        /* Close tips when clicking outside the form entirely */
        document.addEventListener('click', function (e) {
            if (!wrap.contains(e.target)) {
                wrap.querySelectorAll('.field-tip.tip-open').forEach(t => t.classList.remove('tip-open'));
            }
        });
    }());

    /* Account sub-nav (.acc-nav-btn) removed — My Account is now a
       single flat view. */

    /* Help Center sub-nav (.hc-nav-btn) removed — Help & FAQ is now a
       single flat view. */

    /* Legacy Settings-overlay sub-nav (.s-nav-item) removed with
       switchSettTab — the overlay no longer exists. */

    /* ── Notification filter chips ───────────────────────────── */
    document.querySelectorAll('.notif-filter-chips .rq-filter-chip').forEach(btn => {
        btn.addEventListener('click', function () {
            filterNotifs(this.dataset.notifFilter);
            if (this.dataset.notifFilter === 'unread') _notifPoll();
        });
    });


    /* ── Change Password Form Handler ───────────────────────── */
    const cpForm = document.getElementById('changePasswordForm');
    if (cpForm) {
        cpForm.addEventListener('submit', function (e) {
            e.preventDefault();
            const alertBox = document.getElementById('cp-alert');
            const submitBtn = this.querySelector('button[type="submit"]');

            const formData = new FormData(this);
            formData.append('ajax_action', 'change_password');

            // Quick Front-end check
            if (formData.get('new_password') !== formData.get('confirm_password')) {
                alertBox.style.display = 'block';
                alertBox.style.backgroundColor = '#ffeaea';
                alertBox.style.color = 'var(--danger)';
                alertBox.innerHTML = '⚠️ Passwords do not match.';
                return;
            }

            // UX: Disable button while processing
            submitBtn.disabled = true;
            submitBtn.textContent = 'Updating...';

            fetch('admin-dashboard.php', {
                method: 'POST',
                body: formData
            })
                .then(res => res.json())
                .then(data => {
                    alertBox.style.display = 'block';
                    if (data.status === 'success') {
                        alertBox.style.backgroundColor = '#e3fcef';
                        alertBox.style.color = '#00875a';
                        alertBox.innerHTML = '✅ ' + data.message;

                        const lastChangedEl = document.getElementById('pwLastChangedVal');
                        if (lastChangedEl && data.last_pw_change) {
                            const d = new Date(data.last_pw_change.replace(' ', 'T'));
                            if (!isNaN(d.getTime())) {
                                lastChangedEl.textContent = d.toLocaleString('en-US', {
                                    month: 'short', day: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true
                                }).replace(',', ' ·');
                                lastChangedEl.classList.remove('pw-change-untracked');
                            }
                        }

                        setTimeout(() => {
                            document.getElementById('changePassModal').style.display = 'none';
                            showToast('Password updated successfully');
                            cpForm.reset();
                        }, 1500);
                    } else {
                        alertBox.style.backgroundColor = '#ffeaea';
                        alertBox.style.color = 'var(--danger)';
                        alertBox.innerHTML = '⚠️ ' + data.message;
                    }
                })
                .catch(err => {
                    alertBox.style.display = 'block';
                    alertBox.style.backgroundColor = '#ffeaea';
                    alertBox.style.color = 'var(--danger)';
                    alertBox.innerHTML = '⚠️ Network error. Please try again.';
                })
                .finally(() => {
                    submitBtn.disabled = false;
                    submitBtn.textContent = 'Update';
                });
        });
    }

    /* ── Handle URL view param on load ──────────────────────── */
    function initView() {
        // Refresh handling lives in the head script (admin-shell-top.php): a hard refresh
        // (Ctrl+Shift+R / Ctrl+F5) and a soft refresh with an edit form open both reload
        // the page once more with a clean URL, so there is nothing to restore here.
        if (window._adminLeaving) return;

        const params = new URLSearchParams(window.location.search);
        const view = params.get('view');
        const editItem = params.get('edit_item');

        // ── Hash-based restore (F5 / normal reload) ───────────────────────
        const hash = window.location.hash; // e.g. '#tab-inventory'
        const hashTab = hash.startsWith('#tab-') ? hash.slice(5) : null;

        // Soft refresh: the screen you were on (hash) beats leftover URL params, and its sub-tab comes back too.
        const restoreTab = window._adminIsReload ? (hashTab || window._adminStoredTab) : null;
        if (restoreTab) {
            if (restoreTab !== 'dashboard') {
                _switchTabDOM(restoreTab, false);
                if (restoreTab === 'activity' && typeof window.psActivityReady === 'function') window.psActivityReady();
                if (restoreTab === 'admins' && typeof window.psAdminsPanelReady === 'function') window.psAdminsPanelReady();
                _restoreSubViews(restoreTab);
                history.replaceState({ tab: restoreTab }, '', window.location.pathname + window.location.search + '#tab-' + restoreTab);
            } else {
                history.replaceState({ tab: 'dashboard' }, '');
            }
            return;
        }

        // URL params take priority over hash (they come from PHP redirects/links
        // and carry more context, e.g. edit_item). Hash is the F5 restore path.
        if (editItem) {
            _switchTabDOM('inventory', false);
            _enterEditMode();
            history.replaceState({ tab: 'inventory', editItem: editItem }, '');
        } else if (view === 'inventory') {
            _switchTabDOM('inventory', false);
            history.replaceState({ tab: 'inventory' }, '');
        } else if (view === 'faculty') {
            _switchTabDOM('faculty');
            history.replaceState({ tab: 'faculty' }, '');
        } else if (view === 'activity') {
            _switchTabDOM('activity');
            if (typeof window.psActivityReady === 'function') window.psActivityReady();
            history.replaceState({ tab: 'activity' }, '');
        } else if (view === 'admins') {
            _switchTabDOM('admins');
            if (typeof window.psAdminsPanelReady === 'function') window.psAdminsPanelReady();
            history.replaceState({ tab: 'admins' }, '');
        } else {
            // Check for rooms tab param
            const tab = params.get('tab');
            const editRoom = params.get('edit_room');
            if (tab === 'rooms') {
                _switchTabDOM('rooms', false);
                if (editRoom) {
                    const rfw = document.getElementById('room-form-wrap');
                    const addRoomBtn = document.getElementById('addRoomBtn');
                    if (rfw) { rfw.classList.remove('hidden'); }
                    if (addRoomBtn) addRoomBtn.style.display = 'none';
                }
                // Auto-open archived sub-panel when redirected back from archive/restore
                const roomArchived = params.get('room_archived');
                const roomRestored = params.get('room_restored');
                if (roomArchived || roomRestored) {
                    switchRoomsTab('rooms-archived');
                }
                history.replaceState({ tab: 'rooms' }, '');
            } else if (hashTab && hashTab !== 'dashboard') {
                // Hash restore: covers rooms, inventory, faculty, activity, admins, settings, lending, requests, etc.
                _switchTabDOM(hashTab, false);
                if (hashTab === 'activity' && typeof window.psActivityReady === 'function') window.psActivityReady();
                if (hashTab === 'admins' && typeof window.psAdminsPanelReady === 'function') window.psAdminsPanelReady();
                history.replaceState({ tab: hashTab }, '');
            } else {
                history.replaceState({ tab: 'dashboard' }, '');
            }
        }
    }

    /* ── popstate: back/forward support ─────────────────────── */
    window.addEventListener('popstate', function (e) {
        const state = e.state;
        if (!state) { _switchTabDOM('dashboard', false); return; }
        if (state.tab) _switchTabDOM(state.tab, false);
        if (state.sub) {
            switchLendingSub(state.sub, false);
        } else if (state.tab === 'lending') {
            switchLendingSub('waiting', false);
        }
        if (!state.editItem) _exitEditMode();
    });

    /* ── Init ────────────────────────────────────────────────── */
    function init() {
        // Expose helpers for inline AJAX scripts in admin-dashboard.php
        window._setupInventoryListFn = setupInventoryList;
        window._exitEditModeFn = _exitEditMode;

        restoreState();

        initView();
        initImageUpload(); // Add-equipment form (left column)
        initImageUpload({ // Edit-equipment modal
            dropZone: 'eqm-dropZone',
            fileInput: 'eqm-itemImageInput',
            preview: 'eqm-imagePreview',
            removeBtn: 'eqm-removeImageBtn',
            removeFlag: 'eqm-remove-image-flag'
        });
        initNotifCards();
        _anEnsureLoadMore();
        filterNotifs('all', true);
        // Poll for new notifications (new requests, overdue items, room
        // issues, stock drops) every 25s without a full page reload.
        setInterval(() => { if (!document.hidden) _notifPoll(); }, 25000);
        window.addEventListener('offline', () => _anReportNotificationIssue(null, true));
        window.addEventListener('online', () => {
            _notifConnectionIssue = '';
            showToast('Connection restored. Notifications are syncing.', 'success');
            _notifPoll();
        });
        if (!navigator.onLine) _anReportNotificationIssue(null, true);
        // A Notification Preferences switch was flipped (Settings): pull the feed right away so
        // the bell, its badge and the cards match what the server will now send.
        document.addEventListener('pupsync:notif-prefs-changed', function () { _notifPoll(); });
        // Timers are throttled in background tabs, so also refresh the bell
        // the moment the admin comes back to this tab or window.
        // (Throttled: returning to a tab fires both events at once.)
        let _lastResumePoll = 0;
        function _pollOnResume() {
            const now = Date.now();
            if (document.hidden || now - _lastResumePoll < 2000) return;
            _lastResumePoll = now;
            _notifPoll();
        }
        document.addEventListener('visibilitychange', _pollOnResume);
        window.addEventListener('focus', _pollOnResume);

        // Live search
        setupLiveSearch('waitingSearch', 'waiting-body', 'waiting');
        setupLiveSearch('returnSearch', 'return-body', 'approved');
        setupLiveSearch('approvedSearch', 'approved-list', 'approved');
        setupLiveSearch('declinedSearch', 'declined-list', 'declined');
        setupInventoryList(); // client-side search + 10-per-page pagination — see note near its definition
        setupFacultyList(); // same for the Faculty list
        setupLiveSearch('rawSearch', 'raw-data-body', 'raw');

        // ── Arbitration log search (client-side filter) ──────────────────
        const arbLogSearchInput = document.getElementById('arbLogSearch');
        if (arbLogSearchInput) {
            // Client-side filter — avoids a full page reload for every keystroke.
            let arbLogTimer;
            arbLogSearchInput.addEventListener('keyup', function () {
                clearTimeout(arbLogTimer);
                const q = this.value.trim().toLowerCase();
                arbLogTimer = setTimeout(function () {
                    const tbody = document.getElementById('arb-log-body');
                    if (!tbody) return;
                    tbody.querySelectorAll('tr').forEach(function (row) {
                        const text = row.textContent.toLowerCase();
                        row.style.display = (q === '' || text.includes(q)) ? '' : 'none';
                    });
                    // Update URL param silently so a refresh re-applies the filter.
                    const url = new URL(window.location.href);
                    if (q) { url.searchParams.set('arb_log_search', q); }
                    else { url.searchParams.delete('arb_log_search'); }
                    history.replaceState(history.state, '', url.toString());
                }, 300);
            });
            // Pre-fill from URL param and apply immediately
            const urlParams2 = new URLSearchParams(window.location.search);
            const existingSearch = urlParams2.get('arb_log_search');
            if (existingSearch) {
                arbLogSearchInput.value = existingSearch;
                arbLogSearchInput.dispatchEvent(new Event('keyup'));
            }
        }

    }

    // ── Override Modal ────────────────────────────────────────────────────────
    function openOverrideModal(requestId, currentStatus, equipment, borrower) {
        const modal = document.getElementById('overrideModal');
        const desc = document.getElementById('overrideDesc');
        const statusGroup = document.getElementById('overrideStatusGroup');
        const contextInfo = document.getElementById('overrideContextInfo');
        const reasonInput = document.getElementById('overrideReason');
        const alertBox = document.getElementById('override-alert');
        const submitBtn = document.getElementById('submitOverrideBtn');

        document.getElementById('overrideRequestId').value = requestId;
        document.getElementById('overrideCurrentStatus').value = currentStatus;
        reasonInput.value = '';
        alertBox.style.display = 'none';
        submitBtn.disabled = true;

        desc.textContent = 'Override for: ' + borrower + ' \u2014 ' + equipment;

        // Configure modal based on current status direction rules
        if (currentStatus === 'Waiting') {
            // Admin can choose Approved or Declined — show dropdown
            statusGroup.style.display = '';
            document.getElementById('overrideNewStatus').value = 'Approved';
            contextInfo.style.display = 'none';
        } else if (currentStatus === 'Approved' || currentStatus === 'Overdue') {
            // Fixed direction: Approved/Overdue → Declined only (item is out on loan)
            statusGroup.style.display = 'none';
            contextInfo.style.display = 'block';
            contextInfo.style.background = '#fff3e0';
            contextInfo.style.color = '#b45309';
            contextInfo.style.border = '1px solid #fcd34d';
            contextInfo.textContent = 'This will change the status from ' + currentStatus + ' to Declined and return 1 unit to inventory.';
        } else if (currentStatus === 'Declined') {
            // Fixed direction: Declined → Approved only
            statusGroup.style.display = 'none';
            contextInfo.style.display = 'block';
            contextInfo.style.background = '#ecfdf5';
            contextInfo.style.color = '#065f46';
            contextInfo.style.border = '1px solid #6ee7b7';
            contextInfo.textContent = 'This will change the status from Declined to Approved and decrement 1 unit from inventory.';
        } else {
            statusGroup.style.display = 'none';
            contextInfo.style.display = 'none';
        }

        modal.style.display = 'flex';
    }

    function closeOverrideModal() {
        const modal = document.getElementById('overrideModal');
        if (modal) modal.style.display = 'none';
    }

    // Enable/disable submit based on reason length (min 10 chars)
    const overrideReasonInput = document.getElementById('overrideReason');
    if (overrideReasonInput) {
        overrideReasonInput.addEventListener('input', function () {
            const submitBtn = document.getElementById('submitOverrideBtn');
            if (submitBtn) submitBtn.disabled = this.value.trim().length < 5;
        });
    }

    // Wire open-override data-action
    document.addEventListener('click', function (e) {
        const btn = e.target.closest('[data-action="open-override"]');
        if (btn) {
            openOverrideModal(
                btn.dataset.requestId,
                btn.dataset.requestStatus,
                btn.dataset.equipment,
                btn.dataset.borrower
            );
        }
    });

    const closeOverrideBtn = document.getElementById('closeOverrideModal');
    if (closeOverrideBtn) closeOverrideBtn.addEventListener('click', closeOverrideModal);
    const cancelOverrideBtn = document.getElementById('cancelOverrideBtn');
    if (cancelOverrideBtn) cancelOverrideBtn.addEventListener('click', closeOverrideModal);
    const overrideModalBackdrop = document.getElementById('overrideModalBackdrop');
    if (overrideModalBackdrop) overrideModalBackdrop.addEventListener('click', closeOverrideModal);

    const submitOverrideBtn = document.getElementById('submitOverrideBtn');
    if (submitOverrideBtn) {
        submitOverrideBtn.addEventListener('click', function () {
            const requestId = document.getElementById('overrideRequestId').value;
            const currentStatus = document.getElementById('overrideCurrentStatus').value;
            const reason = document.getElementById('overrideReason').value.trim();
            const alertBox = document.getElementById('override-alert');

            // Determine new status based on direction rules
            let newStatus;
            if (currentStatus === 'Approved' || currentStatus === 'Overdue') {
                newStatus = 'Declined';
            } else if (currentStatus === 'Declined') {
                newStatus = 'Approved';
            } else {
                // Waiting — use dropdown selection
                newStatus = document.getElementById('overrideNewStatus').value;
            }

            if (reason.length < 5) {
                alertBox.style.display = 'block';
                alertBox.style.backgroundColor = '#ffeaea';
                alertBox.style.color = 'var(--danger)';
                alertBox.textContent = 'Override reason is required.';
                return;
            }

            submitOverrideBtn.disabled = true;
            submitOverrideBtn.textContent = 'Applying...';

            const formData = new FormData();
            formData.append('request_id', requestId);
            formData.append('new_status', newStatus);
            formData.append('override_reason', reason);
            formData.append('csrf_token', getCsrfToken());

            fetch('equipment-booking/api/admin-override.php', { method: 'POST', body: formData })
                .then(function (r) {
                    if (r.status === 409) {
                        return r.json().then(function (d) {
                            throw { status: 409, message: d.message || 'Cannot override: item is out of stock.' };
                        });
                    }
                    if (r.status === 422) {
                        return r.json().then(function (d) {
                            throw { status: 422, message: d.message || 'Invalid status transition.' };
                        });
                    }
                    if (r.status === 400) {
                        return r.json().then(function (d) {
                            throw { status: 400, message: d.message || 'Override reason is required.' };
                        });
                    }
                    return r.json();
                })
                .then(function (data) {
                    if (data.status === 'success') {
                        closeOverrideModal();
                        showToast('Override applied successfully.');
                    } else {
                        alertBox.style.display = 'block';
                        alertBox.style.backgroundColor = '#ffeaea';
                        alertBox.style.color = 'var(--danger)';
                        alertBox.textContent = data.message || 'Override failed.';
                    }
                })
                .catch(function (err) {
                    alertBox.style.display = 'block';
                    alertBox.style.backgroundColor = '#ffeaea';
                    alertBox.style.color = 'var(--danger)';
                    alertBox.textContent = (err && err.message) ? err.message : 'Network error. Please try again.';
                })
                .finally(function () {
                    submitOverrideBtn.disabled = reason.trim().length < 5;
                    submitOverrideBtn.textContent = 'Apply Override';
                });
        });
    }

    /* ════════════════════════════════════════════════════════════
       REQUESTS PANEL (redesigned) — Approve / Decline / Detail
       Populates the ps-approve-modal / ps-decline-modal /
       ps-req-detail-modal from the clicked row's data-* attributes
       and submits to the existing admin-override.php endpoint —
       the same one the Arbitration "Override" flow already uses.
       A manual Approve/Decline from this tab is logged as an admin
       override (requires a reason, min. 5 chars), same as it is
       everywhere else in the app.
    ════════════════════════════════════════════════════════════════ */
    (function () {
        let reqCtx = null;

        const approveConfirmBtn = document.getElementById('ps-approve-confirm-btn');
        const declineConfirmBtn = document.getElementById('ps-decline-confirm-btn');
        const declinePicker = document.getElementById('decline-reason-picker');   // one-tap reasons (shared/assets/js/admin-decline-reasons.js)

        function rowCtx(el) {
            // Fast path: Approve/Decline buttons carry data-req-id directly
            const directId = el.dataset && el.dataset.reqId;
            // The review drawer's Approve / Decline buttons sit outside the table, so look the row up by that id
            const tr = el.closest('tr[data-id]')
                || (directId ? document.querySelector('#eq-loan-table tr.eq-loan-row[data-id="' + directId + '"]') : null);
            if (!tr && !directId) return null;
            const d = tr ? tr.dataset : {};
            return {
                id: directId || d.id, status: d.status, condition: d.condition, borrower: d.borrower, idNumber: d.idNumber,
                reqType: d.reqType, equipment: d.equipment, instructor: d.instructor,
                submittedAs: d.submittedAs, studentName: d.studentName, studentCourse: d.studentCourse,
                pickupName: d.pickupName,
                room: d.room, submitted: d.submitted, dateNeeded: d.dateNeeded,
                returnDate: d.returnDate, returnDateDisplay: d.returnDateDisplay,
                arbRule: d.arbRule,
                autoOk: d.autoOk === '1'   // meets every automatic-approval rule: approve without reason / internal note
            };
        }

        function reqNo(id) { return '#R-' + String(id || 0).padStart(4, '0'); }

        function clearAlert(id) {
            const el = document.getElementById(id);
            if (el) { el.style.display = 'none'; el.textContent = ''; }
        }

        function showAlert(id, msg) {
            const el = document.getElementById(id);
            if (!el) return;
            el.style.display = 'block';
            el.style.background = '#ffeaea';
            el.style.color = 'var(--danger)';
            el.textContent = msg;
        }

        function fillApprove(ctx) {
            var safeId = (ctx.id && ctx.id !== '0') ? ctx.id : '';
            document.getElementById('approve-request-id').value = safeId;
            document.getElementById('ps-approve-reqno').textContent = reqNo(safeId);
            document.getElementById('approve-borrower').textContent =
                ctx.submittedAs === 'student' && ctx.studentName ? ctx.studentName : (ctx.borrower || '—');
            document.getElementById('approve-equipment').textContent = ctx.equipment || '—';
            document.getElementById('approve-date-needed').textContent = ctx.dateNeeded || '—';
            const dd = document.getElementById('approve-due-date');
            if (dd) dd.value = ctx.returnDate || '';
            if (approveConfirmBtn) approveConfirmBtn.disabled = false;   // approving needs no reason or note
            clearAlert('ps-approve-alert');
        }

        function fillDecline(ctx) {
            document.getElementById('decline-request-id').value = ctx.id;
            document.getElementById('ps-decline-reqno').textContent = reqNo(ctx.id);
            document.getElementById('decline-borrower').textContent =
                ctx.submittedAs === 'student' && ctx.studentName ? ctx.studentName : (ctx.borrower || '—');
            document.getElementById('decline-equipment').textContent = ctx.equipment || '—';
            if (declinePicker && window.PSReasonPicker) window.PSReasonPicker.reset(declinePicker);
            if (declineConfirmBtn) declineConfirmBtn.disabled = true;
            clearAlert('ps-decline-alert');
        }

        function fillDetail(ctx) {
            document.getElementById('detail-request-id').value = ctx.id;
            document.getElementById('detail-submitted').textContent = ctx.submitted || '—';
            const studentRequest = ctx.submittedAs === 'student' && ctx.studentName;
            document.getElementById('detail-requester').textContent = studentRequest ? ctx.studentName : (ctx.borrower || '—');
            document.getElementById('detail-req-type').textContent = studentRequest ? 'Student (faculty-authorized)' : (ctx.reqType || 'Faculty');
            const studentCourseItem = document.getElementById('detail-student-course-item');
            const studentCourse = document.getElementById('detail-student-course');
            if (studentCourseItem) studentCourseItem.hidden = !studentRequest || !ctx.studentCourse;
            if (studentCourse) studentCourse.textContent = studentRequest ? (ctx.studentCourse || '—') : '—';
            const authorizerItem = document.getElementById('detail-authorizer-item');
            const authorizer = document.getElementById('detail-authorizer');
            if (authorizerItem) authorizerItem.hidden = !studentRequest;
            if (authorizer) authorizer.textContent = studentRequest ? ctx.borrower + ' (' + ctx.idNumber + ')' : '—';
            // The faculty borrowed it; this student only collects it
            const pickupItem = document.getElementById('detail-pickup-item');
            const pickupEl = document.getElementById('detail-pickup');
            if (pickupItem) pickupItem.hidden = !ctx.pickupName;
            if (pickupEl) pickupEl.textContent = ctx.pickupName || '—';
            document.getElementById('detail-room').textContent = ctx.room || '—';
            document.getElementById('detail-equipment').textContent = ctx.equipment || '—';
            document.getElementById('detail-date-needed').textContent = ctx.dateNeeded || '—';
            document.getElementById('detail-return-by').textContent = ctx.returnDateDisplay || '—';
            document.getElementById('detail-instructor').textContent = ctx.instructor || '—';

            const badgeMap = {
                Waiting: ['ps-badge--waiting', 'Waiting for Approval'],
                Approved: ['ps-badge--active', 'Active / Approved'],
                Scheduled: ['ps-badge--scheduled', 'Scheduled (approved)'],
                Overdue: ['ps-badge--overdue', 'Overdue'],
                Returned: ['ps-badge--returned', 'Returned'],
                Declined: ['ps-badge--returned', 'Declined']
            };
            const info = badgeMap[ctx.status] || ['ps-badge--waiting', ctx.status || '—'];
            const badge = document.getElementById('detail-status-badge');
            if (badge) {
                badge.className = 'ps-badge ps-badge--dot ' + info[0];
                badge.style.fontSize = '12px';
                badge.style.padding = '4px 12px';
                badge.textContent = info[1];
            }

            const condMap = {
                Good: 'ps-badge--active',
                Fair: 'ps-badge--waiting',
                'For Repair': 'ps-badge--overdue'
            };
            const condBadge = document.getElementById('detail-condition-badge');
            if (condBadge) {
                const condClass = condMap[ctx.condition] || 'ps-badge--active';
                condBadge.className = 'ps-badge ps-badge--dot ' + condClass;
                condBadge.textContent = ctx.condition || 'Good';
            }

            const arbEl = document.getElementById('detail-arb-status');
            if (arbEl) {
                arbEl.textContent = ctx.arbRule === 'override'
                    ? 'Manually overridden by an admin.'
                    : (ctx.status === 'Waiting'
                        ? (ctx.arbRule === 'rule_eq_buffer_hold'
                            ? 'Pending \u2013 decided automatically after 10 minutes unless an admin decides first.'
                            : 'Pending review.')
                        : 'Processed — rule: ' + (ctx.arbRule || 'n/a'));
            }

            // Only a Waiting request can be approved/declined from the detail view
            const declineBtn = document.getElementById('ps-detail-decline-btn');
            const approveBtn = document.getElementById('ps-detail-approve-btn');
            const showActions = ctx.status === 'Waiting';
            if (declineBtn) declineBtn.style.display = showActions ? '' : 'none';
            if (approveBtn) approveBtn.style.display = showActions ? '' : 'none';
        }

        document.addEventListener('click', function (e) {
            const trigger = e.target.closest('[data-modal="ps-approve-modal"], [data-modal="ps-decline-modal"], [data-modal="ps-req-detail-modal"], [data-open="ps-approve-modal"], [data-open="ps-decline-modal"]');
            if (!trigger) return;

            // Row click carries fresh context; the detail modal's own footer
            // Approve/Decline buttons have no row, so fall back to what was
            // last loaded into the detail view.
            const ctx = rowCtx(trigger) || reqCtx;
            if (!ctx) return;
            reqCtx = ctx;

            // Normalise: data-open (ps-switch-modal) and data-modal both name the target modal
            const modalId = trigger.dataset.modal || trigger.dataset.open;
            if (modalId === 'ps-approve-modal') fillApprove(ctx);
            else if (modalId === 'ps-decline-modal') fillDecline(ctx);
            else if (modalId === 'ps-req-detail-modal') fillDetail(ctx);
        });


        if (declinePicker && declineConfirmBtn) {
            declinePicker.addEventListener('psreason:change', function (e) {
                declineConfirmBtn.disabled = !e.detail.ok;
            });
        }

        function submitDecision(requestId, newStatus, reason, alertId, btn, busyLabel, adminNotes) {
            btn.disabled = true;
            btn.dataset.origLabel = btn.innerHTML;
            btn.textContent = busyLabel;
            clearAlert(alertId);

            const formData = new FormData();
            formData.append('request_id', requestId);
            formData.append('new_status', newStatus);
            formData.append('override_reason', reason);
            if (adminNotes) formData.append('admin_notes', adminNotes);
            formData.append('csrf_token', getCsrfToken());

            fetch('equipment-booking/api/admin-override.php', { method: 'POST', body: formData })
                .then(function (r) { return r.json().then(function (d) { return d; }); })
                .then(function (data) {
                    if (data && data.status === 'success') {
                        showToast(newStatus === 'Approved' ? 'Request approved.' : 'Request declined.');
                        btn.disabled = false;
                        btn.innerHTML = btn.dataset.origLabel;
                        psCloseModal('ps-approve-modal');
                        psCloseModal('ps-decline-modal');
                        psCloseModal('ps-req-detail-modal');
                        reqCtx = null; // clear stale context so next action reads from the correct row

                        // Live update: update the row in-place without a page reload
                        var loanTable = document.getElementById('eq-loan-table');
                        if (loanTable && requestId) {
                            var tr = loanTable.querySelector('tr.eq-loan-row[data-id="' + requestId + '"]');
                            if (tr) {
                                if (newStatus === 'Approved') {
                                    // Move from waiting to active — update state attributes and status badge
                                    tr.classList.remove('is-waiting');
                                    tr.classList.add('is-ok');
                                    tr.dataset.loanState = 'ok';
                                    tr.dataset.status = 'Approved';
                                    var statusCell = tr.querySelector('.ps-badge--waiting, .ps-badge--dot');
                                    if (statusCell) {
                                        statusCell.className = 'ps-badge ps-badge--approved';
                                        statusCell.textContent = 'Approved';
                                    }
                                    // Remove the Approve/Decline buttons, replace with Manual Return
                                    var actionCell = tr.querySelector('td:last-child > div');
                                    if (actionCell) {
                                        actionCell.innerHTML = '<button type="button" class="ps-btn ps-btn--ghost ps-btn--sm" data-action="ps-open-modal" data-modal="ps-return-modal"><span class="material-symbols-outlined">assignment_return</span> Manual Return</button>';
                                    }
                                } else {
                                    // Declined — remove the row entirely
                                    var idx = (typeof rows !== 'undefined') ? rows.indexOf(tr) : -1;
                                    if (idx !== -1) rows.splice(idx, 1);
                                    tr.parentNode && tr.parentNode.removeChild(tr);
                                }

                                // Update the Waiting count chip
                                var tabBar = document.getElementById('eqLoanFilter');
                                if (tabBar) {
                                    var waitChip = tabBar.querySelector('[data-loan-filter="waiting"] .eq-loan-tab-count');
                                    if (waitChip) {
                                        waitChip.textContent = String(Math.max(0, (parseInt(waitChip.textContent, 10) || 0) - 1));
                                    }
                                }
                                if (typeof window.psRefreshEquipmentLoans === 'function') window.psRefreshEquipmentLoans();
                            }
                        }

                        if (typeof window.adminDoPoll === 'function') window.adminDoPoll();
                    } else {
                        showAlert(alertId, (data && data.message) || 'Action failed. Please try again.');
                        btn.disabled = false;
                        btn.innerHTML = btn.dataset.origLabel;
                    }
                })
                .catch(function () {
                    showAlert(alertId, 'Network error. Please try again.');
                    btn.disabled = false;
                    btn.innerHTML = btn.dataset.origLabel;
                });
        }

        if (approveConfirmBtn) {
            approveConfirmBtn.addEventListener('click', function () {
                const id = document.getElementById('approve-request-id').value
                    || (reqCtx && reqCtx.id && reqCtx.id !== '0' ? reqCtx.id : '');
                submitDecision(id, 'Approved', '', 'ps-approve-alert', approveConfirmBtn, 'Approving…');
            });
        }
        if (declineConfirmBtn) {
            declineConfirmBtn.addEventListener('click', function () {
                const id = document.getElementById('decline-request-id').value
                    || (reqCtx && reqCtx.id && reqCtx.id !== '0' ? reqCtx.id : '');
                const pick = window.PSReasonPicker ? window.PSReasonPicker.read(declinePicker) : { ok: false, error: 'Please pick a reason.' };
                if (!pick.ok) {
                    showAlert('ps-decline-alert', pick.error || 'Please pick a reason.');
                    return;
                }
                submitDecision(id, 'Declined', pick.reason, 'ps-decline-alert', declineConfirmBtn, 'Declining…');
            });
        }
    })();

    (function initBundleApproval() {
        var modal = document.getElementById('eq-bundle-approve-modal');
        var batchInput = document.getElementById('eq-bundle-approve-id');
        var itemsBox = document.getElementById('eq-bundle-approve-items');
        var alertBox = document.getElementById('eq-bundle-approve-alert');
        var confirmButton = document.getElementById('eq-bundle-approve-confirm');
        if (!modal || !batchInput || !itemsBox || !confirmButton) return;

        var pendingRows = [];
        function showError(message) {
            alertBox.textContent = message;
            alertBox.style.display = 'block';
            alertBox.style.background = '#ffeaea';
            alertBox.style.color = 'var(--danger)';
        }
        function clearError() {
            alertBox.textContent = '';
            alertBox.style.display = 'none';
        }

        // Opens the "Approve Bundle" screen for one cart. autoOk = the whole cart meets the automatic-approval
        // rules (no reason needed). show = false prepares it without displaying it (used for the one-click approve).
        function openBundleModal(batchId, autoOk, show) {
            batchInput.value = batchId || '';
            confirmButton.disabled = true;
            clearError();
            itemsBox.textContent = '';
            pendingRows = waitingRowsOf(batchInput.value);
            pendingRows.forEach(function (row) {
                var line = document.createElement('div');
                line.className = 'ps-req-sum-row';
                var name = document.createElement('span');
                name.className = 'ps-rsl';
                name.textContent = row.dataset.equipment || 'Equipment';
                var qty = document.createElement('span');
                qty.className = 'ps-rsv';
                qty.textContent = '\u00d7 ' + (row.dataset.qty || '1');
                line.appendChild(name);
                line.appendChild(qty);
                itemsBox.appendChild(line);
            });
            if (pendingRows.length < 2) {
                showError('At least two requests in this bundle must still be pending.');
            }
            confirmButton.disabled = pendingRows.length < 2;
            if (show !== false && typeof psOpenModal === 'function') psOpenModal('eq-bundle-approve-modal');
        }

        function waitingRowsOf(batchId) {
            return Array.prototype.filter.call(
                document.querySelectorAll('#eq-loan-table tbody tr.eq-loan-row'),
                function (row) {
                    return row.dataset.batchId === batchId && row.dataset.loanState === 'waiting';
                }
            );
        }

        // ── Clicking Approve on one item of a multi-item request first asks whether to approve all of them ──
        // "No, approve individually" is remembered for the rest of this browser session (per request), so
        // the admin is not asked again for that request's other items.
        var SKIP_KEY = 'eqBundleApproveIndividually';
        function skippedBundles() {
            try { return JSON.parse(sessionStorage.getItem(SKIP_KEY) || '[]'); } catch (_) { return []; }
        }
        function rememberSkip(batchId) {
            try {
                var list = skippedBundles();
                if (list.indexOf(batchId) === -1) list.push(batchId);
                sessionStorage.setItem(SKIP_KEY, JSON.stringify(list));
            } catch (_) { }
        }

        var choiceModal = document.getElementById('eq-bundle-choice-modal');
        var choiceItems = document.getElementById('eq-bundle-choice-items');
        var choiceYes = document.getElementById('eq-bundle-choice-yes');
        var choiceNo = document.getElementById('eq-bundle-choice-no');
        var choice = { batchId: '', autoOk: false, trigger: null };

        if (choiceModal && choiceItems && choiceYes && choiceNo) {
            // Registered on window (capture) so it runs before the normal Approve handling
            window.addEventListener('click', function (e) {
                var trigger = e.target.closest ? e.target.closest('button[data-modal="ps-approve-modal"]') : null;
                if (!trigger) return;
                var row = trigger.closest('tr.eq-loan-row');
                if (!row && trigger.dataset && trigger.dataset.reqId) {
                    // the review drawer's Approve button: use the request the drawer is showing
                    row = document.querySelector('#eq-loan-table tr.eq-loan-row[data-id="' + trigger.dataset.reqId + '"]');
                }
                if (!row) {
                    // the request detail screen's own Approve button: use the request it is showing
                    var shown = document.getElementById('detail-request-id');
                    row = shown && shown.value
                        ? document.querySelector('#eq-loan-table tr.eq-loan-row[data-id="' + shown.value + '"]')
                        : null;
                }
                if (!row) return;
                var batchId = row.dataset.batchId || '';
                if (!batchId || row.dataset.loanState !== 'waiting') return;
                if (skippedBundles().indexOf(batchId) !== -1) return;
                var items = waitingRowsOf(batchId);
                if (items.length < 2) return;

                e.preventDefault();
                e.stopImmediatePropagation();
                choice = { batchId: batchId, autoOk: row.dataset.autoOk === '1', trigger: trigger };
                if (typeof psCloseModal === 'function') psCloseModal('ps-loan-drawer');   // one screen at a time
                choiceItems.textContent = '';
                items.forEach(function (item) {
                    var li = document.createElement('li');
                    li.className = 'eqbc-item';
                    var name = document.createElement('span');
                    name.className = 'eqbc-item-name';
                    name.textContent = item.dataset.equipment || 'Equipment';
                    var qty = document.createElement('span');
                    qty.className = 'eqbc-item-qty';
                    qty.textContent = '\u00d7' + (item.dataset.qty || '1');
                    li.appendChild(name);
                    li.appendChild(qty);
                    choiceItems.appendChild(li);
                });
                if (typeof psOpenModal === 'function') psOpenModal('eq-bundle-choice-modal');
            }, true);

            choiceNo.addEventListener('click', function () {
                rememberSkip(choice.batchId);
                if (typeof psCloseModal === 'function') psCloseModal('eq-bundle-choice-modal');
                // carry on with the normal single-item Approve screen (no more questions for this request)
                if (choice.trigger) choice.trigger.click();
            });

            choiceYes.addEventListener('click', function () {
                if (typeof psCloseModal === 'function') {
                    psCloseModal('eq-bundle-choice-modal');
                    psCloseModal('ps-req-detail-modal');
                }
                if (choice.autoOk) {
                    // every item already meets the automatic-approval rules: approve straight away, no reason needed
                    openBundleModal(choice.batchId, true, false);
                    submitBundle(true);
                } else {
                    openBundleModal(choice.batchId, false, true);   // shows the bundle once more for a final confirm
                }
            });
        }

        confirmButton.addEventListener('click', function () { submitBundle(false); });

        function submitBundle(modalIsHidden) {
            if (pendingRows.length < 2) {
                showError('At least two requests in this bundle must still be pending.');
                return;
            }
            confirmButton.disabled = true;
            confirmButton.dataset.originalText = confirmButton.innerHTML;
            confirmButton.textContent = 'Approving bundle…';
            clearError();
            var body = new FormData();
            body.append('batch_id', batchInput.value);
            body.append('override_reason', '');
            body.append('csrf_token', getCsrfToken());

            fetch('equipment-booking/api/approve-borrow-bundle.php', { method: 'POST', body: body })
                .then(function (response) {
                    return response.json().then(function (data) {
                        if (!response.ok || data.status !== 'success') {
                            var failure = new Error(data.message || 'Bundle approval failed.');
                            throw failure;
                        }
                        return data;
                    });
                })
                .then(function (data) {
                    var approvedIds = new Set((data.request_ids || []).map(String));
                    var changed = pendingRows.filter(function (row) {
                        return approvedIds.has(String(row.dataset.id));
                    });
                    changed.forEach(function (row) {
                        row.classList.remove('is-waiting');
                        row.classList.add('is-ok');
                        row.dataset.loanState = 'ok';
                        row.dataset.status = 'Approved';
                        var status = row.querySelector('td:nth-child(5) .ps-badge');
                        if (status) {
                            status.className = 'ps-badge ps-badge--active';
                            status.textContent = 'Approved';
                        }
                        var actionCell = row.querySelector('td:last-child > div');
                        if (actionCell) {
                            actionCell.innerHTML = '<button type="button" class="ps-btn ps-btn--ghost ps-btn--sm" data-action="ps-open-modal" data-modal="ps-return-modal"><span class="material-symbols-outlined">assignment_return</span> Manual Return</button>';
                        }
                    });
                    var waitingChip = document.querySelector('#eqLoanFilter [data-loan-filter="waiting"] .eq-loan-tab-count');
                    if (waitingChip) {
                        waitingChip.textContent = String(Math.max(0, (parseInt(waitingChip.textContent, 10) || 0) - changed.length));
                    }
                    if (typeof window.psRefreshEquipmentLoans === 'function') window.psRefreshEquipmentLoans();
                    if (typeof psCloseModal === 'function') psCloseModal('eq-bundle-approve-modal');
                    if (typeof window.showToast === 'function') window.showToast(data.message);
                    if (typeof window.adminDoPoll === 'function') window.adminDoPoll();
                })
                .catch(function (error) {
                    showError(error.message || 'Network error. Please try again.');
                    // approved in one click without the screen showing: show it now so the problem can be read / fixed
                    if (modalIsHidden && typeof psOpenModal === 'function') psOpenModal('eq-bundle-approve-modal');
                })
                .finally(function () {
                    confirmButton.disabled = pendingRows.length < 2;
                    confirmButton.innerHTML = confirmButton.dataset.originalText || '<span class="material-symbols-outlined">done_all</span> Approve Bundle';
                });
        }
    })();

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    /* The server may have painted the expected screen from the first frame (html[data-ps-tab] / [data-ps-sub], see
       admin-shell.css). Once start-up above has put the real classes in place, drop it. Registered after init, so it runs
       after it, and again on load as a safety net. */
    (function () {
        var dropBridge = function () {
            document.documentElement.removeAttribute('data-ps-tab');
            document.documentElement.removeAttribute('data-ps-sub');
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', dropBridge);
        else dropBridge();
        window.addEventListener('load', dropBridge);
    })();


    /* ================================================================
   QR RETURN SCANNER
   Uses jsQR (loaded dynamically) + Camera API.
   Works on phones, laptops, and desktop PCs with a webcam.
================================================================ */
    (function initQrScanner() {
        const openBtn = document.getElementById('openQrScannerBtn');
        const modal = document.getElementById('qrScannerModal');
        const closeBtn = document.getElementById('closeQrScanner');
        const video = document.getElementById('qrVideo');
        const status = document.getElementById('qrScanStatus');
        if (!openBtn || !modal || !video) return;

        let stream = null;
        let animFrame = null;
        let scanning = false;
        let scannedCount = 0;

        /* ---- Camera helpers (used by startScanner() and resumeCamera()) ----
           Ask for a 1280x720 picture. It is averaged down to 640 wide before decoding, which smooths out sensor
           noise: a default 640x480 stream reads the long Return/Claim QR far less reliably. Falls back to any camera. */
        function requestCamera() {
            return navigator.mediaDevices.getUserMedia({
                video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
                audio: false
            }).catch(function (err) {
                if (err && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
                    return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
                }
                throw err;
            });
        }

        /* iPhones / Safari only play a camera stream inline when the video is muted + playsinline */
        function playVideo() {
            video.muted = true;
            video.setAttribute('playsinline', '');
            const p = video.play();
            if (p && p.catch) p.catch(function (e) { console.warn('Video play blocked:', e); });
        }

        function cameraErrorText(err) {
            const n = err && err.name;
            if (n === 'NotAllowedError' || n === 'SecurityError') return '❌ Camera access denied. Please allow camera permission.';
            if (n === 'NotFoundError') return '❌ No camera found on this device.';
            if (n === 'NotReadableError') return '❌ The camera is in use by another app. Close it and try again.';
            return '❌ Could not start the camera.';
        }

        /* Native QR reader (Chrome / Android, Samsung Internet ...). Far better than jsQR with blur and glare.
           Where the browser has none this stays idle and jsQR does all the work, exactly as before. */
        let nativeDetector = null, nativeBusy = false, nativeHit = null;
        if ('BarcodeDetector' in window) {
            try { nativeDetector = new window.BarcodeDetector({ formats: ['qr_code'] }); } catch (e) { nativeDetector = null; }
        }
        function runNativeDetect() {
            if (!nativeDetector || nativeBusy) return;
            nativeBusy = true;
            nativeDetector.detect(video).then(function (found) {
                if (found && found.length && found[0].rawValue) nativeHit = { data: found[0].rawValue, at: Date.now() };
            }).catch(function () { }).then(function () { nativeBusy = false; });
        }
        function takeNativeHit() {
            const h = nativeHit; nativeHit = null;
            return (h && Date.now() - h.at < 700) ? { data: h.data } : null;   // ignore a stale sighting
        }

        function stopScanner() {
            scanning = false;
            if (animFrame) cancelAnimationFrame(animFrame);
            if (stream) stream.getTracks().forEach(t => t.stop());
            stream = null;
            modal.style.display = 'none';
            if (scannedCount > 0) {
                showToast(`✅ ${scannedCount} return${scannedCount > 1 ? 's' : ''} confirmed this session. Refresh to see updated tables.`);
            }
            scannedCount = 0;
        }

        /* The camera is switched OFF as soon as a scan succeeds (the request's status is shown instead) and is
           only switched back on when the admin chooses to scan another QR. */
        function closeCamera() {
            scanning = false;
            if (animFrame) { cancelAnimationFrame(animFrame); animFrame = null; }
            if (stream) stream.getTracks().forEach(t => t.stop());
            stream = null;
            try { video.pause(); } catch (e) { }
            video.srcObject = null;
        }

        function resumeCamera() {
            if (stream) { scanning = true; tick(); return; }
            status.textContent = 'Starting camera...';
            status.style.color = '#888';
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                status.textContent = '❌ Camera not available. Close the scanner and open it again.';
                status.style.color = '#e53e3e';
                return;
            }
            requestCamera()
                .then(s => {
                    if (modal.style.display === 'none') { s.getTracks().forEach(t => t.stop()); return; }   // closed meanwhile
                    stream = s;
                    video.srcObject = s;
                    playVideo();
                    scanning = true;
                    status.textContent = 'Point camera at the next QR code.';
                    status.style.color = '#888';
                    tick();
                })
                .catch(err => {
                    status.textContent = cameraErrorText(err);
                    status.style.color = '#e53e3e';
                    console.warn('Camera error:', err);
                });
        }

        /* One line telling the admin where the scanned request stands */
        function statusBannerHtml(items) {
            const count = function (st) { return items.filter(function (i) { return i.status === st; }).length; };
            const kinds = [
                ['Overdue', 'overdue', 'Overdue', '#fdecea', '#b3261e'],
                ['On Loan', 'on loan', 'On loan', '#e8f5e9', '#2e7d32'],
                ['Waiting', 'waiting', 'Waiting for approval', '#fff3cd', '#856404'],
                ['Approved', 'approved', 'Approved — ready for pick-up', '#e8f5e9', '#2e7d32']
            ].filter(function (k) { return count(k[0]) > 0; });
            if (!kinds.length) return '';
            let label, bg, fg;
            if (kinds.length === 1) {
                label = kinds[0][2]; bg = kinds[0][3]; fg = kinds[0][4];
            } else {
                label = kinds.map(function (k) { return count(k[0]) + ' ' + k[1]; }).join(' · ');
                bg = kinds[0][3]; fg = kinds[0][4];
            }
            return '<div style="display:flex;align-items:center;gap:.5rem;padding:.6rem 1rem;background:' + bg + ';color:' + fg +
                ';font-size:.85rem;font-weight:600;border-bottom:1px solid rgba(0,0,0,.06);">' +
                '<span style="font-weight:500;opacity:.8;">Request status:</span> ' + label + '</div>';
        }

        function processFrame(canvas, ctx) {
            if (!scanning) return;
            if (video.readyState === video.HAVE_ENOUGH_DATA) {
                // Downscale to max 640px — jsQR doesn't need full camera resolution
                const MAX_W = 640;
                const scale = Math.min(1, MAX_W / video.videoWidth);
                const w = Math.floor(video.videoWidth * scale);
                const h = Math.floor(video.videoHeight * scale);

                // Only reset canvas dimensions when they actually change (not every frame)
                if (canvas.width !== w || canvas.height !== h) {
                    canvas.width = w;
                    canvas.height = h;
                }

                ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(video, 0, 0, w, h);
                const imageData = ctx.getImageData(0, 0, w, h);
                let code = window.jsQR(imageData.data, w, h, { inversionAttempts: 'attemptBoth' });
                if (!code) code = takeNativeHit();   // native reader's sighting from the previous frame, if any
                runNativeDetect();
                if (code) {
                    scanning = false;
                    status.textContent = '✅ QR detected — processing...';
                    status.style.color = '#22c55e';

                    // Extract token from the URL in the QR
                    let token = null;
                    try {
                        const url = new URL(code.data);
                        token = url.searchParams.get('token');
                    } catch (e) {
                        token = null;
                    }

                    if (!token) {
                        status.textContent = '❌ Invalid QR code. Not a PUPSync return token.';
                        status.style.color = '#e53e3e';
                        setTimeout(() => { scanning = true; tick(); }, 2500);
                        return;
                    }

                    // Detect QR type by the endpoint path encoded in the QR URL itself.
                    // Claim QRs point to claim_confirm.php; Return QRs point to return_confirm.php.
                    // This prevents a used Claim QR from accidentally triggering a return.
                    const isClaimQr = code.data.includes('claim_confirm.php');
                    const endpoint = isClaimQr
                        ? 'equipment-booking/claim_confirm.php?token=' + encodeURIComponent(token)
                        : 'equipment-booking/return_confirm.php?token=' + encodeURIComponent(token);

                    const scanFetchOpts = {
                        credentials: 'same-origin',
                        headers: { 'X-Requested-With': 'XMLHttpRequest' }
                    };

                    function scanEsc(v) {
                        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
                            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
                        });
                    }

                    function backToCamera() {
                        document.getElementById('qrChecklistConfirm').disabled = false;
                        document.getElementById('qrChecklistConfirm').textContent = 'Confirm';
                        document.getElementById('qrChecklistView').style.display = 'none';
                        document.getElementById('qrCameraView').style.display = '';
                        document.getElementById('qrScannerTitle').textContent = 'Scan QR Code';
                        document.getElementById('qrScannerSubtitle').textContent = 'Point the camera at the faculty member\'s QR code.';
                        document.getElementById('qrChecklistCancel').textContent = 'Back';
                        status.textContent = 'Point camera at the next QR code.';
                        status.style.color = '#888';
                        resumeCamera();
                    }

                    /* STEP 1 of a Claim QR: show WHAT was requested (who, which items, how many, state) before
                       anything is handed over. Waiting items can be approved right here; the Claim QR the
                       student already holds stays the same, so it keeps working after approval. */
                    function showClaimSummary(data) {
                        const confirmBtn = document.getElementById('qrChecklistConfirm');
                        const cancelBtn = document.getElementById('qrChecklistCancel');
                        const itemsEl = document.getElementById('qrChecklistItems');
                        const hintEl = document.getElementById('qrChecklistHint');
                        const waiting = data.items.filter(function (i) { return i.status === 'Waiting'; });
                        const units = data.items.reduce(function (n, i) { return n + (i.borrow_qty || 1); }, 0);

                        document.getElementById('qrCameraView').style.display = 'none';
                        document.getElementById('qrChecklistView').style.display = '';
                        document.getElementById('qrScannerTitle').textContent = 'Request Details';
                        document.getElementById('qrScannerSubtitle').textContent = 'Review what was requested before handing over.';

                        // A faculty's own request with a student named to collect it: the faculty is the borrower and the
                        // student only picks it up. A student's own request keeps "Requested by" + "Faculty".
                        const who = data.collector
                            ? (data.collector_role === 'pickup'
                                ? '<div><b>Borrowed by (faculty):</b> ' + scanEsc(data.borrower) + '</div>' +
                                '<div><b>Pick-up by (student):</b> ' + scanEsc(data.collector) + '</div>'
                                : '<div><b>Requested by:</b> ' + scanEsc(data.collector) + '</div>' +
                                '<div><b>Faculty:</b> ' + scanEsc(data.borrower) + '</div>')
                            : '<div><b>Borrower:</b> ' + scanEsc(data.borrower) + '</div>';
                        const meta = (data.room ? '<div><b>Room:</b> ' + scanEsc(data.room) + '</div>' : '') +
                            (data.borrow_start ? '<div><b>Borrow:</b> ' + scanEsc(data.borrow_start) + (data.return_by ? ' → ' + scanEsc(data.return_by) : '') + '</div>' : '');

                        cancelBtn.textContent = 'Back';
                        itemsEl.innerHTML = statusBannerHtml(data.items) + '<div style="padding:.75rem 1rem;background:#faf7f7;border-bottom:1px solid #efe6e6;font-size:.84rem;line-height:1.6;color:#444;">' + who + meta + '</div>';
                        data.items.forEach(function (item, idx) {
                            const ok = item.status === 'Approved';
                            const row = document.createElement('div');
                            row.style.cssText = 'display:flex;align-items:center;gap:.65rem;padding:.75rem 1rem;border-bottom:1px solid #f0f0f0;background:' + (idx % 2 === 0 ? '#fff' : '#fafafa') + ';';
                            row.innerHTML =
                                '<span style="flex:1;"><strong style="display:block;font-size:.9rem;">' + scanEsc(item.equipment_name) + '</strong>' +
                                '<span style="font-size:.78rem;color:#888;">Quantity: ' + item.borrow_qty + '</span></span>' +
                                '<span style="font-size:.75rem;padding:2px 10px;border-radius:12px;white-space:nowrap;background:' + (ok ? '#e8f5e9' : '#fff3cd') + ';color:' + (ok ? '#2e7d32' : '#856404') + ';">' + (ok ? 'Approved' : 'Waiting') + '</span>';
                            itemsEl.appendChild(row);
                        });

                        hintEl.textContent = data.items.length + (data.items.length === 1 ? ' item' : ' items') + ' · ' + units + (units === 1 ? ' unit' : ' units') + ' requested.' +
                            (waiting.length ? ' ' + waiting.length + ' still waiting for approval.' : '');

                        confirmBtn.disabled = false;
                        confirmBtn.textContent = waiting.length ? (waiting.length === data.items.length ? 'Approve & Continue' : 'Approve Waiting & Continue') : 'Continue to Handover';
                        cancelBtn.onclick = backToCamera;
                        confirmBtn.onclick = function () {
                            confirmBtn.disabled = true;
                            if (!waiting.length) { handleScanData(data, true); return; }
                            confirmBtn.textContent = 'Approving...';
                            const csrf = (document.querySelector('input[name="csrf_token"]') || {}).value || '';
                            function approveNext(i) {
                                if (i >= waiting.length) {
                                    // Approved: reload the same QR, then go straight to the handover step.
                                    return fetch(endpoint, scanFetchOpts).then(function (r) { return r.json(); }).then(function (fresh) {
                                        if (fresh.success && fresh.checklist) { handleScanData(fresh, true); }
                                        else { throw new Error(fresh.message || 'Could not reload the request.'); }
                                    });
                                }
                                function send() {
                                    const fd = new FormData();
                                    fd.append('request_id', waiting[i].id);
                                    fd.append('new_status', 'Approved');
                                    fd.append('override_reason', '');
                                    fd.append('csrf_token', csrf);
                                    return fetch('equipment-booking/api/admin-override.php', { method: 'POST', credentials: 'same-origin', body: fd })
                                        .then(function (r) { return r.json(); });
                                }
                                return send().then(function (res) {
                                    if (res.status !== 'success') { throw new Error(res.message || 'Could not approve.'); }
                                    return approveNext(i + 1);
                                });
                            }
                            approveNext(0).catch(function (err) {
                                confirmBtn.disabled = false;
                                confirmBtn.textContent = waiting.length === data.items.length ? 'Approve & Continue' : 'Approve Waiting & Continue';
                                if (err && err.message && err.message !== '__cancel__') { showToast('❌ ' + err.message); }
                            });
                        };
                    }

                    function handleScanData(data, skipSummary) {
                        if (data && data.success) closeCamera();   // valid QR: the camera is no longer needed
                        if (isClaimQr && data.success && data.checklist && Array.isArray(data.items)) {
                            if (!skipSummary) { showClaimSummary(data); return; }
                            // Handover only covers items an admin has approved.
                            data.items = data.items.filter(function (i) { return !i.status || i.status === 'Approved'; });
                            if (!data.items.length) { showToast('❌ Nothing approved to hand over yet.'); backToCamera(); return; }
                            document.getElementById('qrChecklistConfirm').disabled = false;
                            document.getElementById('qrChecklistConfirm').textContent = 'Confirm';
                        }
                        if (data.success && data.checklist) {
                            // Show inline checklist inside the scanner modal
                            scanning = false;
                            const cameraView = document.getElementById('qrCameraView');
                            const checklistView = document.getElementById('qrChecklistView');
                            const itemsEl = document.getElementById('qrChecklistItems');
                            const hintEl = document.getElementById('qrChecklistHint');
                            const confirmBtn = document.getElementById('qrChecklistConfirm');
                            const cancelBtn = document.getElementById('qrChecklistCancel');
                            const titleEl = document.getElementById('qrScannerTitle');
                            const subtitleEl = document.getElementById('qrScannerSubtitle');

                            // Switch view
                            cameraView.style.display = 'none';
                            checklistView.style.display = '';
                            titleEl.textContent = isClaimQr ? 'Claim Checklist' : 'Return Checklist';
                            subtitleEl.textContent = isClaimQr
                                ? 'Hand over to ' + (data.collector || data.borrower)
                                : 'Return from ' + data.borrower;

                            // Build item rows (the request's status first)
                            cancelBtn.textContent = 'Back';
                            itemsEl.innerHTML = '';
                            itemsEl.insertAdjacentHTML('beforeend', statusBannerHtml(data.items));
                            const CONDITIONS = ['Good', 'Fair', 'Damaged', 'Missing'];
                            data.items.forEach(function (item, idx) {
                                const bg = idx % 2 === 0 ? '#fff' : '#fafafa';
                                const row = document.createElement('div');
                                row.style.cssText = 'display:flex;align-items:center;gap:.65rem;padding:.75rem 1rem;background:' + bg + ';border-bottom:1px solid #f0f0f0;';
                                if (isClaimQr) {
                                    // Claim row: qty spinner (how many units actually handed over)
                                    // + condition for units NOT handed over.
                                    // Admin sets actual_qty = how many go with faculty.
                                    // Remainder = borrow_qty - actual_qty stays in cabinet.
                                    const maxQty = item.borrow_qty;
                                    const notHandedOpts = ['Good', 'Damaged', 'Missing'].map(c =>
                                        '<option value="' + c + '">' + c + '</option>'
                                    ).join('');
                                    row.innerHTML =
                                        '<span style="flex:1;"><strong style="display:block;font-size:.9rem;">' + item.equipment_name + '</strong>' +
                                        '<span style="font-size:.78rem;color:#888;">Requested: ' + maxQty + '</span></span>' +
                                        '<div style="display:flex;align-items:center;gap:.4rem;flex-shrink:0;">' +
                                        '<span style="font-size:.78rem;color:#555;white-space:nowrap;">Give:</span>' +
                                        '<button type="button" data-claim-dec data-req-id="' + item.id + '" ' +
                                        'style="width:26px;height:26px;border:1px solid #d1d5db;border-radius:6px;background:#f9f9f9;font-size:1rem;cursor:pointer;line-height:1;">−</button>' +
                                        '<input type="number" data-claim-qty data-req-id="' + item.id + '" data-max-qty="' + maxQty + '" ' +
                                        'value="' + maxQty + '" min="0" max="' + maxQty + '" ' +
                                        'style="width:42px;text-align:center;border:1px solid #d1d5db;border-radius:6px;padding:.25rem;font-size:.9rem;">' +
                                        '<button type="button" data-claim-inc data-req-id="' + item.id + '" ' +
                                        'style="width:26px;height:26px;border:1px solid #d1d5db;border-radius:6px;background:#f9f9f9;font-size:1rem;cursor:pointer;line-height:1;">+</button>' +
                                        '</div>' +
                                        '<select data-claim-cond data-req-id="' + item.id + '" ' +
                                        'title="Condition of units NOT given" ' +
                                        'style="padding:.3rem .5rem;border:1px solid #d1d5db;border-radius:6px;font-size:.82rem;background:#fff;cursor:pointer;display:none;" >' +
                                        notHandedOpts + '</select>';
                                } else {
                                    const opts = CONDITIONS.map(c =>
                                        '<option value="' + c + '">' + c + '</option>'
                                    ).join('');
                                    const itemToken = item.return_token || token;
                                    // Checkbox: admin ticks only the items being returned RIGHT NOW.
                                    // Unticked items stay On Loan — their Return QR remains valid.
                                    row.innerHTML =
                                        '<input type="checkbox" data-req-id="' + item.id + '" checked ' +
                                        'style="width:17px;height:17px;accent-color:#800000;flex-shrink:0;cursor:pointer;">' +
                                        '<span style="flex:1;"><strong style="display:block;font-size:.9rem;">' + item.equipment_name + '</strong>' +
                                        '<span style="font-size:.78rem;color:#888;">Qty: ' + item.borrow_qty + ' · ' + item.status + '</span></span>' +
                                        '<select data-req-id="' + item.id + '" data-return-token="' + itemToken + '" ' +
                                        'style="padding:.35rem .6rem;border:1px solid #d1d5db;border-radius:6px;font-size:.85rem;background:#fff;">' +
                                        opts + '</select>';
                                }
                                itemsEl.appendChild(row);
                            });

                            // Wire qty +/- buttons and condition dropdown visibility
                            if (isClaimQr) {
                                itemsEl.onclick = function (e) {
                                    var dec = e.target.closest('[data-claim-dec]');
                                    var inc = e.target.closest('[data-claim-inc]');
                                    var btn = dec || inc;
                                    if (!btn) return;
                                    var rid = btn.dataset.reqId || btn.getAttribute('data-req-id');
                                    var inp = itemsEl.querySelector('input[data-claim-qty][data-req-id="' + rid + '"]');
                                    var cond = itemsEl.querySelector('select[data-claim-cond][data-req-id="' + rid + '"]');
                                    if (!inp) return;
                                    var max = parseInt(inp.dataset.maxQty || inp.max, 10);
                                    var v = parseInt(inp.value, 10);
                                    if (dec) v = Math.max(0, v - 1);
                                    if (inc) v = Math.min(max, v + 1);
                                    inp.value = v;
                                    // Show condition dropdown only when some units are withheld
                                    if (cond) cond.style.display = (v < max) ? '' : 'none';
                                };
                                itemsEl.onchange = function (e) {
                                    var inp = e.target.closest('input[data-claim-qty]');
                                    if (!inp) return;
                                    var max = parseInt(inp.dataset.maxQty || inp.max, 10);
                                    var v = Math.max(0, Math.min(max, parseInt(inp.value, 10) || 0));
                                    inp.value = v;
                                    var rid = inp.getAttribute('data-req-id');
                                    var cond = itemsEl.querySelector('select[data-claim-cond][data-req-id="' + rid + '"]');
                                    if (cond) cond.style.display = (v < max) ? '' : 'none';
                                };
                            }

                            hintEl.textContent = isClaimQr
                                ? 'Set how many units to give. If less than requested, choose why (Damaged/Missing/Good). A reason is required.'
                                : 'Tick only items being returned now. Unticked items stay On Loan. "Damaged" or "Missing" flags the record.';

                            // Confirm handler
                            confirmBtn.onclick = function () {
                                confirmBtn.disabled = true;
                                confirmBtn.textContent = 'Saving...';

                                const formData = new FormData();
                                formData.append('token', token);

                                // Get CSRF from the page
                                const csrfInput = document.querySelector('input[name="csrf_token"]');
                                if (csrfInput) formData.append('csrf_token', csrfInput.value);

                                if (isClaimQr) {
                                    // Collect actual qty per item from the spinners
                                    const claimRows = [];
                                    itemsEl.querySelectorAll('input[data-claim-qty][data-req-id]').forEach(function (inp) {
                                        const rid = inp.getAttribute('data-req-id');
                                        const maxQty = parseInt(inp.dataset.maxQty || inp.max, 10);
                                        const giveQty = Math.max(0, Math.min(maxQty, parseInt(inp.value, 10) || 0));
                                        const condSel = itemsEl.querySelector('select[data-claim-cond][data-req-id="' + rid + '"]');
                                        const held = maxQty - giveQty;
                                        const cond = (held > 0 && condSel) ? condSel.value : 'Good';
                                        claimRows.push({ id: rid, give: giveQty, max: maxQty, withheld: held, condition: cond });
                                    });

                                    // Reason required only when a GOOD-condition item is withheld.
                                    // Damaged / Missing are self-explanatory — automatic reason applied.
                                    const needReason = claimRows.filter(function (r) { return r.withheld > 0 && r.condition === 'Good'; });
                                    if (needReason.length > 0) {
                                        const lines = needReason.map(function (r) {
                                            const inp2 = itemsEl.querySelector('input[data-claim-qty][data-req-id="' + r.id + '"]');
                                            const prev = inp2 ? inp2.closest('div') : null;
                                            const nameEl = prev ? prev.previousElementSibling.querySelector('strong') : null;
                                            const name = nameEl ? nameEl.textContent : 'Item #' + r.id;
                                            return name + ': giving ' + r.give + ' of ' + r.max;
                                        }).join('\n');
                                        const reason = window.prompt(
                                            'You are withholding a Good-condition item:\n' + lines +
                                            '\n\nReason is required (e.g. "Reserved for another faculty"):',
                                            ''
                                        );
                                        if (reason === null || reason.trim() === '') {
                                            confirmBtn.disabled = false;
                                            confirmBtn.textContent = 'Confirm';
                                            return;
                                        }
                                        needReason.forEach(function (r) {
                                            formData.append('reason[' + r.id + ']', reason.trim());
                                        });
                                    }

                                    // Damaged / Missing: automatic reason, no prompt needed
                                    claimRows.filter(function (r) { return r.withheld > 0 && r.condition !== 'Good'; }).forEach(function (r) {
                                        formData.append('reason[' + r.id + ']', r.condition + ' at handover — item kept in cabinet.');
                                    });

                                    claimRows.forEach(function (r) {
                                        formData.append('give_qty[' + r.id + ']', r.give);
                                        if (r.withheld > 0) {
                                            formData.append('withheld_qty[' + r.id + ']', r.withheld);
                                            formData.append('withheld_cond[' + r.id + ']', r.condition);
                                        }
                                    });

                                    fetch('equipment-booking/api/partial-claim.php', {
                                        method: 'POST', credentials: 'same-origin', body: formData
                                    }).then(function (r) { return r.json(); })
                                        .then(function (result) {
                                            if (!result || !result.success) {
                                                showToast('❌ ' + ((result && (result.error || result.message)) || 'Could not save the handover.'));
                                                confirmBtn.disabled = false;
                                                confirmBtn.textContent = 'Confirm';
                                                return;
                                            }
                                            const msg = (result.claimed || 0) + ' item(s) handed over' +
                                                (result.withheld > 0 ? ', ' + result.withheld + ' unit(s) withheld.' : '.');
                                            showToast('✅ ' + msg);
                                            showResult('Handover complete', (result.claimed || 0) > 0 ? 'On loan' : 'No items handed over',
                                                (result.claimed || 0) > 0 ? '#2e7d32' : '#856404',
                                                (result.claimed || 0) + (result.claimed === 1 ? ' item' : ' items') + ' handed over to ' + (data.collector || data.borrower) +
                                                (result.withheld > 0 ? ' · ' + result.withheld + ' unit(s) withheld.' : '.'));
                                            if (typeof window.adminDoPoll === 'function') window.adminDoPoll();
                                        }).catch(function () {
                                            showToast('Network error. Please try again.');
                                            confirmBtn.disabled = false;
                                            confirmBtn.textContent = 'Confirm';
                                        });

                                } else {
                                    // Only process items whose checkbox is ticked
                                    const rowsTotal = itemsEl.querySelectorAll('input[type="checkbox"][data-req-id]').length;
                                    itemsEl.querySelectorAll('input[type="checkbox"]:checked[data-req-id]').forEach(function (cb) {
                                        const rid = cb.dataset.reqId;
                                        const sel = itemsEl.querySelector('select[data-req-id="' + rid + '"]');
                                        if (sel) {
                                            formData.append('condition[' + rid + ']', sel.value);
                                            if (sel.dataset.returnToken) {
                                                formData.append('item_token[' + rid + ']', sel.dataset.returnToken);
                                            }
                                        }
                                    });
                                    fetch('equipment-booking/api/partial-return.php', {
                                        method: 'POST', credentials: 'same-origin', body: formData
                                    }).then(function (r) { return r.json(); })
                                        .then(function (result) {
                                            if (!result || result.success === false) {
                                                showToast('❌ ' + ((result && (result.error || result.message)) || 'Could not save the return.'));
                                                confirmBtn.disabled = false;
                                                confirmBtn.textContent = 'Confirm';
                                                return;
                                            }
                                            const n = result.returned || 0;
                                            showToast('✅ ' + n + ' item' + (n === 1 ? '' : 's') + ' marked as returned.');
                                            const stillOut = Math.max(0, rowsTotal - n);
                                            showResult(n > 0 ? 'Return recorded' : 'Nothing was returned', n > 0 ? 'Returned' : 'Still on loan',
                                                n > 0 ? '#2e7d32' : '#856404',
                                                n + (n === 1 ? ' item' : ' items') + ' marked as returned' +
                                                (stillOut > 0 ? ' · ' + stillOut + ' still on loan.' : '.'));
                                            if (typeof window.adminDoPoll === 'function') window.adminDoPoll();
                                        }).catch(function () {
                                            showToast('Network error. Please try again.');
                                            confirmBtn.disabled = false;
                                            confirmBtn.textContent = 'Confirm';
                                        });
                                }
                            };

                            // Cancel — go back to camera view
                            cancelBtn.onclick = resetToCamera;

                            function resetToCamera() {
                                confirmBtn.disabled = false;
                                confirmBtn.textContent = 'Confirm';
                                checklistView.style.display = 'none';
                                cameraView.style.display = '';
                                titleEl.textContent = 'Scan QR Code';
                                subtitleEl.textContent = 'Point the camera at the faculty member\'s QR code.';
                                cancelBtn.textContent = 'Back';
                                status.textContent = 'Point camera at the next QR code.';
                                status.style.color = '#888';
                                resumeCamera();
                            }

                            /* After the handover / return is saved: show the request's new status (camera stays off) */
                            function showResult(title, statusLabel, color, detail) {
                                titleEl.textContent = 'Request Status';
                                subtitleEl.textContent = title;
                                itemsEl.innerHTML =
                                    '<div style="padding:1.5rem 1rem;text-align:center;">' +
                                    '<div style="font-size:.78rem;color:#888;margin-bottom:.35rem;">Request status</div>' +
                                    '<div style="display:inline-block;padding:.4rem 1.1rem;border-radius:999px;font-weight:700;font-size:1rem;background:#f5f5f5;color:' + color + ';">' + statusLabel + '</div>' +
                                    '<p style="margin:.85rem 0 0;font-size:.88rem;color:#555;">' + scanEsc(detail) + '</p></div>';
                                hintEl.textContent = '';
                                confirmBtn.disabled = false;
                                confirmBtn.textContent = 'Scan Another';
                                confirmBtn.onclick = resetToCamera;
                                cancelBtn.textContent = 'Close';
                                cancelBtn.onclick = stopScanner;
                            }

                        } else if (data.success) {
                            scannedCount++;
                            status.textContent = isClaimQr ? '✅ Claim confirmed!' : '✅ Return confirmed!';
                            status.style.color = '#22c55e';
                            showToast(isClaimQr ? '✅ Equipment claim confirmed.' : '✅ Equipment return confirmed via QR.');
                            setTimeout(() => {
                                status.textContent = scannedCount > 1
                                    ? `Point camera at the next QR code. (${scannedCount} confirmed this session)`
                                    : 'Point camera at the next QR code.';
                                status.style.color = '#888';
                                resumeCamera();
                            }, 1500);
                        } else {
                            status.textContent = '❌ ' + (data.message || 'Invalid or already-used QR token.');
                            status.style.color = '#e53e3e';
                            setTimeout(() => {
                                status.textContent = 'Point camera at a valid QR code.';
                                status.style.color = '#888';
                                scanning = true;
                                tick();
                            }, 2500);
                        }
                    }

                    function onScanFail(err) {
                        status.textContent = (err && err.message === 'session')
                            ? '❌ Your session expired. Refresh the page and sign in again.'
                            : '❌ Network error. Please try again.';
                        status.style.color = '#e53e3e';
                        setTimeout(() => {
                            status.textContent = 'Point camera at a valid QR code.';
                            status.style.color = '#888';
                            scanning = true;
                            tick();
                        }, 2500);
                    }

                    fetch(endpoint, scanFetchOpts)
                        .then(r => { if (r.redirected) throw new Error('session'); return r.json(); })
                        .then(d => handleScanData(d, false))
                        .catch(onScanFail);
                    return;
                }
            }
            tick();
        }

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });

        function tick() {
            animFrame = requestAnimationFrame(() => processFrame(canvas, ctx));
        }

        function startScanner() {
            modal.style.display = 'flex';
            status.textContent = 'Initializing camera...';
            status.style.color = '#888';
            scanning = false;
            // start on the camera, not on the details of a previous scan
            document.getElementById('qrChecklistView').style.display = 'none';
            document.getElementById('qrCameraView').style.display = '';
            document.getElementById('qrScannerTitle').textContent = 'Scan QR Code';
            document.getElementById('qrScannerSubtitle').textContent = 'Point camera at a Claim QR or Return QR.';

            // Load jsQR once
            function beginScan() {
                if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                    status.textContent = window.isSecureContext === false
                        ? '❌ The camera needs a secure connection. Open PUPSync with its https:// address.'
                        : '❌ The camera is not available on this device or browser.';
                    status.style.color = '#e53e3e';
                    return;
                }
                requestCamera()   // rear cam on phone, webcam on laptop
                    .then(s => {
                        stream = s;
                        video.srcObject = s;
                        playVideo();
                        scanning = true;
                        status.textContent = 'Point camera at the QR code.';
                        tick();
                    })
                    .catch(err => {
                        status.textContent = cameraErrorText(err);
                        status.style.color = '#e53e3e';
                        console.warn('Camera error:', err);
                    });
            }

            if (window.jsQR) {
                beginScan();
            } else {
                const script = document.createElement('script');
                script.src = 'assets/js/vendor/jsQR.min.js';
                script.onload = beginScan;
                script.onerror = () => {
                    status.textContent = '❌ Failed to load QR library. Check your internet connection.';
                    status.style.color = '#e53e3e';
                };
                document.head.appendChild(script);
            }
        }

        openBtn.addEventListener('click', function () {
            _closeMobileSidebar();
            startScanner();
        });
        closeBtn.addEventListener('click', stopScanner);
        modal.addEventListener('click', e => { if (e.target === modal) stopScanner(); });
    })();
})();

/* ════════════════════════════════════════════════════════════════
   PHASE 3 — ARBITRATION + EXPORT HELPERS
════════════════════════════════════════════════════════════════ */

/* Export format button selector */
function psSelectFmt(btn) {
    var row = btn.closest('.ps-export-fmt-row');
    if (!row) return;
    row.querySelectorAll('.ps-export-fmt-btn').forEach(function (b) { b.classList.remove('active'); });
    btn.classList.add('active');
}


/* ═══════════════════════════════════════════════════════════════
   EQUIPMENT > LOANS — one request drawer for every row (#ps-loan-drawer)
   Additive block. It replaces the old separate "review" and "view" drawers, so a
   waiting request and any other loan look the same: request letter, equipment,
   schedule, borrower, and (only when there is something to say) handling.
   Opened by: the Review button, the #ID, and the View button of a row, and by the
   notification's "View in Loans" (which clicks the Review button).
   Only the footer differs. Approve / Decline are shown for a WAITING request only;
   they carry data-action="ps-open-modal" and the request's id (data-req-id), so they
   open the existing approve / decline confirm screens (same fields, same multi-item
   question, same admin-override.php call). This block only fills in the id and closes
   the drawer so just one screen is on top.
   ═══════════════════════════════════════════════════════════════ */
(function () {
    var drawer = document.getElementById('ps-loan-drawer');
    if (!drawer) return;
    var currentId = null;

    function el(id) { return document.getElementById(id); }
    function has(v) { return v !== undefined && v !== null && String(v).trim() !== ''; }
    function formatOverdueDuration(seconds) {
        var minutes = Math.max(1, Math.floor(Math.max(0, Number(seconds) || 0) / 60));
        if (minutes < 60) return minutes + ' ' + (minutes === 1 ? 'minute' : 'minutes');
        var hours = Math.floor(minutes / 60);
        if (hours < 24) return hours + ' ' + (hours === 1 ? 'hour' : 'hours');
        var days = Math.floor(hours / 24);
        return days + ' ' + (days === 1 ? 'day' : 'days');
    }
    function txt(id, v) {
        var n = el(id);
        if (n) n.textContent = has(v) ? v : '\u2014';
    }
    // An optional row: shown only when it has something to say
    function opt(rowId, valId, v) {
        var row = el(rowId);
        if (!row) return;
        row.hidden = !has(v);
        if (has(v)) txt(valId, v);
    }

    function openFor(row) {
        var d = row.dataset;
        var state = d.loanState || '';
        var waiting = state === 'waiting';
        currentId = d.id;

        // ── header: status + when it was submitted ─────────────────────
        var overdueBy = formatOverdueDuration((Date.now() / 1000) - Number(d.dueTs));
        var labels = {
            scheduled: 'Scheduled', returned: 'Returned',
            overdue: 'Overdue by ' + overdueBy,
            due: 'Due today', pickup: 'Ready for pickup', waiting: 'Pending review', ok: 'Active'
        };
        var classes = {
            scheduled: 'ps-badge--scheduled', returned: 'ps-badge--returned', overdue: 'ps-badge--overdue',
            due: 'ps-badge--waiting', pickup: 'ps-badge--waiting', waiting: 'ps-badge--waiting', ok: 'ps-badge--active'
        };
        var badge = el('ps-ld-status');
        if (badge) {
            badge.className = 'ps-badge ps-badge--dot ' + (classes[state] || 'ps-badge--active');
            badge.textContent = labels[state] || d.status || '\u2014';
        }
        txt('ps-ld-no', '#' + String(d.id || 0).padStart(4, '0'));
        txt('ps-ld-submitted', d.submitted);

        // ── request letter: always for a waiting request (so a missing one is flagged), otherwise only if attached ──
        var hasDoc = has(d.docUrl);
        var docSec = el('ps-ld-doc-sec'), card = el('ps-ld-doc'), none = el('ps-ld-doc-none'), prev = el('ps-ld-doc-preview');
        if (docSec) docSec.hidden = !hasDoc && !waiting;
        if (card) card.hidden = !hasDoc;
        if (none) none.hidden = hasDoc || !waiting;
        if (prev) prev.hidden = true;
        if (hasDoc) {
            var kind = d.docKind || 'file';
            var name = d.docName || 'Request letter';
            var fileExt = (name.split('.').pop() || '').toUpperCase();
            txt('ps-ld-doc-name', name);
            var hasExt = fileExt && fileExt !== name.toUpperCase();
            txt('ps-ld-doc-kind', kind === 'pdf' ? 'PDF document'
                : kind === 'image' ? 'Image' + (hasExt ? ' \u00b7 ' + fileExt : '')
                : (hasExt ? fileExt + ' file' : 'File'));
            el('ps-ld-doc-icon').textContent = kind === 'pdf' ? 'picture_as_pdf' : (kind === 'image' ? 'image' : 'draft');
            el('ps-ld-doc-open').setAttribute('href', d.docOpenUrl || d.docUrl);
            var dl = el('ps-ld-doc-dl');
            dl.setAttribute('href', d.docUrl);
            dl.setAttribute('download', name);
            // Inline preview and download use the original file URL; Open uses the branded document viewer.
            if (kind === 'image' && prev) {
                el('ps-ld-doc-img').setAttribute('src', d.docUrl);
                prev.hidden = false;
            }
        }

        // ── equipment ───────────────────────────────────────────────────
        txt('ps-ld-item', d.equipment + (Number(d.qty) > 1 ? ' \u00d7' + d.qty : ''));
        txt('ps-ld-room', d.room);
        opt('ps-ld-cond-row', 'ps-ld-cond', waiting ? '' : d.condition);

        // ── schedule: the duration the borrower picked is already stored as the real return time ──
        txt('ps-ld-start', d.startLabel || d.dateNeeded);
        txt('ps-ld-due', d.dueLabel || d.returnDateDisplay);
        var extCount = parseInt(d.extensions || '0', 10);
        opt('ps-ld-ext-row', 'ps-ld-ext', extCount > 0
            ? (extCount === 1 ? 'Once' : extCount + ' times') + (has(d.originalReturn) ? ' \u00b7 was ' + d.originalReturn : '')
            : '');
        opt('ps-ld-returned-row', 'ps-ld-returned', state === 'returned' ? (d.returnedAtDisplay || 'Not recorded') : '');

        // ── borrower: ONE person. A student request shows the student, authorized by the faculty account.
        //    (The old "Instructor" field is dropped: new requests always store the faculty's own name in it.) ──
        var student = d.submittedAs === 'student' && has(d.studentName);
        txt('ps-ld-who', student ? d.studentName : d.borrower);
        opt('ps-ld-course-row', 'ps-ld-course', student ? d.studentCourse : '');
        opt('ps-ld-auth-row', 'ps-ld-auth', student ? d.borrower : '');
        opt('ps-ld-pickup-row', 'ps-ld-pickup', student ? '' : d.pickupName);

        // ── handling: only what exists. Nothing for a request still waiting. ──
        var by = waiting ? '' : d.handledBy;
        var nCount = parseInt(d.noticeCount || '0', 10);
        var note = (d.adminNote || '').trim();
        txt('ps-ld-by-label', state === 'returned' ? 'Return handled by' : 'Approved by');
        opt('ps-ld-by-row', 'ps-ld-by', by);
        opt('ps-ld-notice-row', 'ps-ld-notice', nCount > 0
            ? nCount + ' sent' + (has(d.noticeLast) ? ' \u00b7 last ' + d.noticeLast : '') : '');
        opt('ps-ld-note-row', 'ps-ld-note', note);
        var handling = el('ps-ld-handling-sec');
        if (handling) handling.hidden = !(has(by) || nCount > 0 || note !== '');

        // ── footer: Approve / Decline only for a waiting request ─────────
        Array.prototype.forEach.call(drawer.querySelectorAll('[data-appr-decide]'), function (b) {
            b.hidden = !waiting;
            b.setAttribute('data-req-id', waiting ? (d.id || '') : '');
        });

        var body = drawer.querySelector('.ps-drawer-body');
        if (body) body.scrollTop = 0;
        if (typeof psOpenModal === 'function') psOpenModal('ps-loan-drawer');
    }

    // Capture phase: runs before the generic data-action handler, so every way into a loan row
    // (Review, View, the #ID) opens this drawer rather than the old detail modal.
    document.addEventListener('click', function (e) {
        var t = e.target.closest(
            '#eq-loan-table [data-eq-review], ' +
            '#eq-loan-table [data-action="eq-open-loan-detail"], ' +
            '#eq-loan-table tr.eq-loan-row [data-modal="ps-req-detail-modal"]');
        if (!t) return;
        var row = t.closest('tr.eq-loan-row');
        if (!row) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        openFor(row);
    }, true);

    // Approve / Decline in the drawer: the buttons open the confirm screens themselves (see the header).
    // Here we only make sure the request is still waiting, then close the drawer.
    drawer.addEventListener('click', function (e) {
        var b = e.target.closest('[data-appr-decide]');
        if (!b) return;
        var id = b.getAttribute('data-req-id') || currentId;
        var row = id ? document.querySelector('#eq-loan-table tr.eq-loan-row[data-loan-state="waiting"][data-id="' + id + '"]') : null;
        if (!row) {
            // decided meanwhile (another admin, or the 10-minute buffer ran out): don't open a confirm screen for it
            e.stopPropagation();
            if (typeof psCloseModal === 'function') psCloseModal('ps-loan-drawer');
            if (typeof window.showToast === 'function') window.showToast('This request is no longer waiting.');
            return;
        }
        if (typeof psCloseModal === 'function') psCloseModal('ps-loan-drawer');
    });

    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && drawer.classList.contains('ps-modal-open') && typeof psCloseModal === 'function') {
            psCloseModal('ps-loan-drawer');
        }
    });
})();


/* ═══════════════════════════════════════════════════════════════
   ROOMS — reservation details drawer (Rooms > Reservations table)
   Additive block. One drawer, one layout, for every row (same label-left / value-right rows
   as the Equipment > Loans drawer). "Cancel reservation" and "Reschedule" in the drawer click
   the row's own buttons, so the existing cancel / reschedule modals + APIs are reused.
   Waiting reservations show Approve / Decline buttons: Approve saves straight away, Decline opens
   its own reason form; the decision goes to room-reservation/api/review-room-reservation.php (any admin).
   ═══════════════════════════════════════════════════════════════ */
(function () {
    var drawer = document.getElementById('ps-room-drawer');
    if (!drawer) return;
    var currentRow = null;

    function el(id) { return document.getElementById(id); }
    function has(v) { return v !== undefined && v !== null && String(v).trim() !== ''; }
    function txt(id, v) {
        var n = el(id);
        if (n) n.textContent = has(v) ? v : '\u2014';
    }
    // An optional row: shown only when it has something to say
    function opt(rowId, valId, v) {
        var row = el(rowId);
        if (!row) return;
        row.hidden = !has(v);
        if (has(v)) txt(valId, v);
    }

    // Plain wording for the rule behind an automatic decision (same wording faculty see in their notifications)
    var RULE_LABELS = {
        'rule_1_fifo': 'First come, first served',
        'rule_2_signatory': 'Signatory priority',
        'rule_3_role': 'Role priority',
        'rule_4_return_history': 'Return history',
        'rule_5_id_order': 'Tie-break by ID order',
        'rule_past_datetime': 'Date or time already passed',
        'rule_archived': 'Facility not available',
        'rule_missing_doc_hold': 'Request letter missing',
        'rule_schedule_conflict': 'Schedule conflict',
        'rule_expired_unreviewed': 'Not reviewed in time',
        'rule_buffer_approved': 'Approved when the 10-minute review ended',
        'rule_buffer_declined': 'Declined when the 10-minute review ended'
    };
    function ruleLabel(rule) {
        return RULE_LABELS[rule] || rule.replace(/^rule_\d+_/, '').replace(/^rule_/, '').replace(/_/g, ' ')
            .replace(/^\w/, function (c) { return c.toUpperCase(); });
    }

    var reasonBox = el('ps-rr-review-reason');   // (no reason box in the drawer any more; Decline has its own form)
    var reviewErr = el('ps-rr-review-err');
    var decideBtns = Array.prototype.slice.call(drawer.querySelectorAll('[data-rr-decide]'));

    function showReviewError(msg) {
        if (!reviewErr) return;
        reviewErr.textContent = msg;
        reviewErr.hidden = false;
    }

    function setReviewUI(on) {
        decideBtns.forEach(function (b) { b.hidden = !on; b.disabled = false; });
        if (reasonBox) reasonBox.value = '';
        if (reviewErr) { reviewErr.hidden = true; reviewErr.textContent = ''; }
    }

    function openFor(row) {
        var d = row.dataset;
        currentRow = row;
        var status = d.status;

        // ── header: status (same name + colour as the table row) and when it was submitted ──
        txt('ps-rr-no', '#' + d.rrId);
        txt('ps-rr-submitted', d.submitted);
        var badge = el('ps-rr-status');
        var cls = { Approved: 'ps-badge--active', Declined: 'ps-badge--overdue', Cancelled: 'ps-badge--cancelled', Waiting: 'ps-badge--waiting' };
        // (the table script sets data-phase / data-phase-label)
        var phaseCls = { pending: 'ps-badge--waiting', upcoming: 'ps-badge--scheduled', live: 'ps-badge--active', completed: 'ps-badge--returned', cancelled: 'ps-badge--cancelled', declined: 'ps-badge--overdue' };
        badge.className = 'ps-badge ps-badge--dot ' + (phaseCls[d.phase] || cls[status] || 'ps-badge--returned');
        badge.textContent = d.phaseLabel || status;

        // ── request letter: only when one is attached ──
        var hasDoc = has(d.docUrl);
        el('ps-rr-doc-sec').hidden = !hasDoc;
        var prev = el('ps-rr-doc-preview');
        if (prev) prev.hidden = true;
        if (hasDoc) {
            var kind = d.docKind || 'file';
            var name = d.docName || 'Request letter';
            var fileExt = (name.split('.').pop() || '').toUpperCase();
            var hasExt = fileExt && fileExt !== name.toUpperCase();
            txt('ps-rr-doc-name', name);
            txt('ps-rr-doc-kind', kind === 'pdf' ? 'PDF document'
                : kind === 'image' ? 'Image' + (hasExt ? ' \u00b7 ' + fileExt : '')
                : (hasExt ? fileExt + ' file' : 'File'));
            el('ps-rr-doc-icon').textContent = kind === 'pdf' ? 'picture_as_pdf' : (kind === 'image' ? 'image' : 'draft');
            el('ps-rr-doc-open').setAttribute('href', d.docOpenUrl || d.docUrl);
            var dl = el('ps-rr-doc-dl');
            dl.setAttribute('href', d.docUrl);
            dl.setAttribute('download', name);
            if (kind === 'image' && prev) {
                el('ps-rr-doc-img').setAttribute('src', d.docUrl);
                prev.hidden = false;
            }
        }

        // ── reservation + schedule ──
        txt('ps-rr-room', d.room);
        txt('ps-rr-where', d.where);
        txt('ps-rr-purpose', d.purpose);
        opt('ps-rr-attendees-row', 'ps-rr-attendees', Number(d.attendees) > 0 ? d.attendees : '');
        txt('ps-rr-date', d.date);
        txt('ps-rr-time', d.time);

        // ── requested by: ONE person. A student request shows the student, authorized by the faculty account.
        //    (The old "Type" row is gone: the ID label says Faculty or Student.) ──
        var student = d.isStudent === '1' || (d.whoSub || '').indexOf('Student via') === 0;
        var facultyName = d.facultyName || (d.whoSub || '').replace(/^Student via /, '');
        txt('ps-rr-who', d.who);
        opt('ps-rr-auth-row', 'ps-rr-auth', student ? facultyName : '');

        // ── footer: Cancel / Reschedule only for an Approved reservation that has not ended (same rule as the table) ──
        el('ps-rr-cancel-btn').hidden = d.cancellable !== '1';
        var rBtn = el('ps-rr-reschedule-btn');
        if (rBtn) rBtn.hidden = d.cancellable !== '1';

        // Review controls: Waiting requests (the table only flags the rows this admin may decide).
        setReviewUI(status === 'Waiting' && d.canReview === '1');

        // ── decision: who decided, in one line. Nothing while a request is still waiting. ──
        // The room decision log records the rule behind an automatic decision; 'override' / 'manual' is an admin.
        var arbRule = d.arbRule || '';
        var manual = arbRule === 'override' || arbRule === 'manual';
        var heading = 'Decision', byLabel = '', byVal = '', reasonVal = '', whenVal = '';
        if (status === 'Cancelled') {
            heading = 'Cancellation';
            byLabel = 'Cancelled by';
            byVal = d.cancelledBy === 'requester' ? 'Requester' : (d.cancelledBy === 'admin' ? 'Admin' : '');
            whenVal = d.cancelledAt;
        } else if (status === 'Approved' || status === 'Declined') {
            byLabel = status + ' by';
            byVal = manual ? 'Admin' : (arbRule ? 'Automatic \u00b7 ' + ruleLabel(arbRule) : '');
            // An approval always carries the same standard wording, so only a decline shows a reason
            if (status === 'Declined') reasonVal = d.arbReason || d.reason;
        }
        txt('ps-rr-decision-h', heading);
        txt('ps-rr-by-label', byLabel);
        opt('ps-rr-by-row', 'ps-rr-by', byVal);
        opt('ps-rr-reason-row', 'ps-rr-reason', reasonVal);
        opt('ps-rr-when-row', 'ps-rr-when', whenVal);
        el('ps-rr-decision-sec').hidden = !(has(byVal) || has(reasonVal) || has(whenVal));

        var body = drawer.querySelector('.ps-drawer-body');
        if (body) body.scrollTop = 0;
        if (typeof psOpenModal === 'function') psOpenModal('ps-room-drawer');
    }

    /* Reflect an approved/declined decision in the table row without a reload */
    function applyDecision(row, decision, reason) {
        var d = row.dataset;
        d.status = decision;
        d.reason = reason;
        d.arbRule = 'override';
        d.arbReason = reason;
        d.canReview = '0';

        var badge = row.querySelector('.ps-badge');
        if (badge) {
            badge.className = 'ps-badge ps-badge--dot ' + (decision === 'Approved' ? 'ps-badge--active' : 'ps-badge--overdue');
            badge.textContent = decision;
        }
        var viewBtn = row.querySelector('[data-rr-detail]');
        if (viewBtn) viewBtn.textContent = 'View';

        // An approved reservation that has not ended yet can be cancelled, like any other
        var endMs = Date.parse((d.isoDate || '') + 'T' + (d.endTime || '') + '+08:00'); // Asia/Manila
        var cancellable = decision === 'Approved' && endMs > Date.now();
        d.cancellable = cancellable ? '1' : '0';
        if (cancellable && viewBtn && !row.querySelector('.btn-cancel-rr-admin')) {
            var rb = document.createElement('button');
            rb.type = 'button';
            rb.className = 'pr-tbl-btn btn-reschedule-rr-admin';
            rb.style.cssText = 'background:#f3f4f6;color:#374151;border:1px solid #d1d5db;';
            rb.setAttribute('data-action', 'admin-reschedule-reservation');
            rb.setAttribute('data-rr-id', d.rrId);
            rb.setAttribute('data-room-id', d.roomId || '');
            rb.setAttribute('data-room-name', d.room || '');
            rb.setAttribute('data-faculty-name', d.who || '');
            rb.setAttribute('data-date', d.isoDate || '');
            rb.setAttribute('data-start-time', d.startTime || '');
            rb.setAttribute('data-end-time', d.endTime || '');
            rb.setAttribute('data-notes', d.notes || '');
            rb.textContent = 'Reschedule';
            viewBtn.parentNode.insertBefore(rb, viewBtn);

            var cb = document.createElement('button');
            cb.type = 'button';
            cb.className = 'pr-tbl-btn cancel-r btn-cancel-rr-admin';
            cb.setAttribute('data-action', 'admin-cancel-reservation');
            cb.setAttribute('data-rr-id', d.rrId);
            cb.setAttribute('data-room-name', d.room || '');
            cb.setAttribute('data-faculty-name', d.who || '');
            cb.title = 'Cancel this reservation';
            cb.textContent = 'Cancel';
            viewBtn.parentNode.insertBefore(cb, viewBtn);
        }
        // Lets the table script re-sort, refresh the tab counts and re-apply the filter
        document.dispatchEvent(new CustomEvent('rr:rows-changed'));
    }

    // Sends one decision to the server; resolves with the server's answer or rejects with a readable error.
    function postDecision(row, decision, reason) {
        var tokenEl = document.querySelector('input[name="csrf_token"]');
        return fetch('room-reservation/api/review-room-reservation.php', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                reservation_id: parseInt(row.dataset.rrId, 10),
                decision: decision,
                reason: reason,
                csrf_token: tokenEl ? tokenEl.value : ''
            })
        })
            .then(function (r) {
                return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, j: j }; });
            })
            .then(function (res) {
                if (!res.ok || res.j.status !== 'success') {
                    var err = new Error(res.j.message || 'Could not save the decision.');
                    err.fromServer = true;
                    throw err;
                }
                return res.j;
            });
    }

    // Approve: no reason needed (the server saves a default note). Declining is done in its own form, which requires one.
    var APPROVED_NOTE = 'Approved by an admin.';
    function submitDecision(decision, btn) {
        if (!currentRow) return;
        var row = currentRow;
        var reason = reasonBox ? reasonBox.value.trim() : '';
        if (decision !== 'Approved' && reason.length < 5) {
            showReviewError('Please enter a reason of at least 5 characters.');
            if (reasonBox) reasonBox.focus();
            return;
        }
        if (decision === 'Approved' && !reason) reason = APPROVED_NOTE;
        var idleHtml = btn.innerHTML;
        if (reviewErr) reviewErr.hidden = true;
        decideBtns.forEach(function (b) { b.disabled = true; });
        btn.textContent = decision === 'Approved' ? 'Approving\u2026' : 'Declining\u2026';

        postDecision(row, decision, reason)
            .then(function (j) {
                applyDecision(row, decision, reason);
                if (typeof psCloseModal === 'function') psCloseModal('ps-room-drawer');
                if (typeof window.showToast === 'function') window.showToast(j.message || (decision === 'Approved' ? 'Reservation approved.' : 'Reservation declined.'));
            })
            .catch(function (err) {
                showReviewError(err && err.fromServer ? err.message : 'Network error. Please try again.');
                decideBtns.forEach(function (b) { b.disabled = false; });
                btn.innerHTML = idleHtml;
            });
    }

    // Decline: its own small form (same layout as the equipment "Decline Request" modal) with one-tap reasons
    var declineModal = el('ps-rr-decline-modal');
    var declinePicker = el('rr-decline-reason-picker');
    var declineConfirm = el('ps-rr-decline-confirm');
    var declineAlert = el('ps-rr-decline-alert');

    function setDeclineError(msg) {
        if (!declineAlert) return;
        declineAlert.textContent = msg || '';
        declineAlert.hidden = !msg;
    }

    function openDecline() {
        if (!currentRow || !declineModal) return;
        var d = currentRow.dataset;
        txt('ps-rr-decline-no', '#' + d.rrId);
        txt('ps-rr-decline-who', d.who);
        txt('ps-rr-decline-room', d.room);
        txt('ps-rr-decline-when', [d.date, d.time].filter(Boolean).join(' \u00b7 '));
        if (declinePicker && window.PSReasonPicker) window.PSReasonPicker.reset(declinePicker);
        if (declineConfirm) declineConfirm.disabled = true;
        setDeclineError('');
        if (typeof psOpenModal === 'function') psOpenModal('ps-rr-decline-modal');
    }

    if (declinePicker && declineConfirm) {
        declinePicker.addEventListener('psreason:change', function (e) {
            declineConfirm.disabled = !e.detail.ok;
        });
        declineConfirm.addEventListener('click', function () {
            if (!currentRow || !window.PSReasonPicker) return;
            var pick = window.PSReasonPicker.read(declinePicker);
            if (!pick.ok) {
                setDeclineError(pick.error || 'Please pick a reason.');
                return;
            }
            var row = currentRow;
            var idleHtml = declineConfirm.innerHTML;
            setDeclineError('');
            declineConfirm.disabled = true;
            declineConfirm.textContent = 'Declining\u2026';
            postDecision(row, 'Declined', pick.reason)
                .then(function (j) {
                    applyDecision(row, 'Declined', pick.reason);
                    if (typeof psCloseModal === 'function') {
                        psCloseModal('ps-rr-decline-modal');
                        psCloseModal('ps-room-drawer');
                    }
                    if (typeof window.showToast === 'function') window.showToast(j.message || 'Reservation declined.');
                })
                .catch(function (err) {
                    setDeclineError(err && err.fromServer ? err.message : 'Network error. Please try again.');
                    declineConfirm.disabled = false;
                    declineConfirm.innerHTML = idleHtml;
                });
        });
    }

    document.addEventListener('click', function (e) {
        var t = e.target.closest('[data-rr-detail]');
        if (!t) return;
        var row = t.closest('tr.ps-rr-row');
        if (!row) return;
        e.preventDefault();
        openFor(row);
    });

    drawer.addEventListener('click', function (e) {
        var decideBtn = e.target.closest('[data-rr-decide]');
        if (decideBtn) {
            if (decideBtn.getAttribute('data-rr-decide') === 'Declined') openDecline();
            else submitDecision('Approved', decideBtn);
            return;
        }
        if (e.target.closest('[data-rr-reschedule]') && currentRow) {
            var rBtn = currentRow.querySelector('.btn-reschedule-rr-admin');
            if (rBtn) {
                if (typeof psCloseModal === 'function') psCloseModal('ps-room-drawer');
                rBtn.click();
            }
            return;
        }
        if (!e.target.closest('[data-rr-cancel]') || !currentRow) return;
        var btn = currentRow.querySelector('.btn-cancel-rr-admin');
        if (!btn) return;
        if (typeof psCloseModal === 'function') psCloseModal('ps-room-drawer');
        btn.click();
    });

    document.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape' || typeof psCloseModal !== 'function') return;
        if (declineModal && declineModal.classList.contains('ps-modal-open')) {
            psCloseModal('ps-rr-decline-modal');
            return;
        }
        if (drawer.classList.contains('ps-modal-open')) psCloseModal('ps-room-drawer');
    });
})();

/* ================================================================
   PUPSYNC ADMIN — Dashboard tab behaviour
   ----------------------------------------------------------------
   1. Draws the "Demand & decisions" bar chart (plain SVG, no library
      — the page's CSP only allows scripts from this site + jsDelivr).
   2. Makes stat cards / "needs attention" rows / "Manage" links jump
      to the right tab (and filter chip) by clicking the real sidebar
      item, so the tab switch, drawer-close and history logic that
      already exist in admin-dashboard.js are reused, not copied.
   3. Keeps the panel live: every 15 s it fetches
      admin-dashboard.php?fragment=dashboard (same markup PHP
      rendered) and swaps it in, pausing while the tab is hidden or
      the Dashboard tab isn't the one being viewed.

   The header (greeting, action buttons, bell, avatar) is outside the
   swapped region on purpose: admin-dashboard.js binds to those ids.
================================================================ */
(function () {
    'use strict';

    var root = document.getElementById('dash');
    var live = document.getElementById('dashLive');
    if (!root || !live) return;

    var POLL_MS = 15000;
    var state = { set: 'equipment', range: 14, more: false };   // more = "See more" panel open
    var lastHtml = null;
    var inflight = false;
    var stopped = false;

    // The entrance animation is first-paint only.
    setTimeout(function () { root.classList.remove('dash-intro'); }, 900);

    /* ── helpers ─────────────────────────────────────────────── */
    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function parseYmd(s) {
        var p = s.split('-');
        return new Date(+p[0], +p[1] - 1, +p[2]);
    }
    var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var DOWF = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    function shortDate(s) { var d = parseYmd(s); return MON[d.getMonth()] + ' ' + d.getDate(); }
    function longDate(s) { var d = parseYmd(s); return DOW[d.getDay()] + ', ' + MON[d.getMonth()] + ' ' + d.getDate(); }
    function sum(a) { return a.reduce(function (x, y) { return x + y; }, 0); }

    /* ── context under the chart ─────────────────────────────── */
    function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
    function share(a, b) { return b ? Math.round(a / b * 100) : 0; }
    function rangeSum(vals, a, b) { var t = 0; for (var i = a; i < b; i++) t += vals[i] || 0; return t; }
    function span(from, to) {
        var a = parseYmd(from), b = parseYmd(to);
        return shortDate(from) + ' – ' + (a.getMonth() === b.getMonth() ? b.getDate() : shortDate(to));
    }
    function trendChip(cur, prev, unitWord) {
        // cur / prev: numbers; returns '' when there is nothing to compare
        if (prev == null) return '';
        if (prev === 0) return cur > 0 ? { dir: 'up', text: 'new' } : '';
        var d = Math.round((cur - prev) / prev * 100);
        return { dir: d > 0 ? 'up' : (d < 0 ? 'down' : 'flat'), text: d === 0 ? 'no change' : Math.abs(d) + '%' };
    }
    function chipHtml(t, tail) {
        if (!t) return '';
        var icon = t.dir === 'up' ? 'trending_up' : (t.dir === 'down' ? 'trending_down' : 'trending_flat');
        return '<em class="dash-delta is-' + t.dir + '"><span class="material-symbols-outlined" aria-hidden="true">' + icon + '</span>' +
            esc(t.text) + (tail ? ' <small>' + esc(tail) + '</small>' : '') + '</em>';
    }

    /* Busiest day(s) for 7D / 14D, busiest week for 30D (also returned as "bands" so the chart can
       mark them), and a short "See more" pair of facts. */
    function insightsHtml(c) {
        var unit = c.set.unit, units = unit + 's', n = c.n, N = c.N;
        var lead = '', rows = '', heading = '', hint = '', bands = [];

        /* one horizontal bar as SVG (no inline styles) */
        function bar(pct) {
            return '<span class="dash-rank-bar"><svg viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true" focusable="false">' +
                '<rect x="0" y="0" width="' + pct + '" height="1"/></svg></span>';
        }
        function rankRow(name, small, t, base, total, isTop) {
            return '<li' + (isTop ? ' class="is-top"' : '') + '><span class="dash-rank-name">' + esc(name) +
                (small ? '<small>' + esc(small) + '</small>' : '') + '</span>' +
                bar(base ? Math.round(t / base * 100) : 0) +
                '<span class="dash-rank-val"><b>' + t + '</b><small>' + share(t, total) + '%</small></span></li>';
        }

        if (n <= 14) {
            heading = 'Busiest days';
            var order = [];
            c.totals.forEach(function (t, i) { if (t > 0) order.push({ i: i, t: t }); });
            order.sort(function (a, b) { return b.t - a.t || b.i - a.i; });   // ties: most recent first
            var top = order[0].t;
            var tied = order.filter(function (x) { return x.t === top; });
            // 7D: plain weekday names ("Tuesday"); 14D: "Tue, Oct 14" (a weekday alone would be ambiguous)
            var nm = function (i) {
                var d = parseYmd(c.labels[i]);
                var base = n <= 7 ? DOWF[d.getDay()] : longDate(c.labels[i]);
                return i === n - 1 ? 'Today (' + base + ')' : base;
            };
            if (top < 2) {
                lead = 'Activity was light: no day had more than one ' + unit + '.';
            } else if (tied.length > 3) {
                // too many to name: say so, and mark every tied day on the chart instead
                lead = '<b>' + tied.length + ' days</b> tied for busiest, with ' + plural(top, unit) + ' each (marked on the chart).';
                tied.forEach(function (p) { bands.push({ from: p.i, to: p.i + 1, labels: ['Busiest'], top: true }); });
            } else {
                var picks;
                if (tied.length >= 2) {
                    picks = tied.slice();            // an exact tie for first place: name every tied day (2 or 3)
                } else {
                    picks = [order[0]];
                    // a lone leader gets a runner-up only if it is close (at least 60% of it, and 2+)
                    if (order[1] && order[1].t >= Math.max(2, Math.ceil(top * 0.6))) picks.push(order[1]);
                }
                var pt = picks.reduce(function (a, p) { return a + p.t; }, 0);
                var chrono = picks.slice().sort(function (a, b) { return a.i - b.i; });
                var names = chrono.map(function (p) { return '<b>' + esc(nm(p.i)) + '</b>'; });
                lead = (names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0]) +
                    (picks.length > 1 ? ' were the busiest days: ' + plural(pt, unit) + ' together' : ' was the busiest day: ' + plural(pt, unit)) +
                    ', ' + share(pt, c.grand) + '% of all ' + units + '.';
                rows = chrono.map(function (p) {
                    var d = parseYmd(c.labels[p.i]);
                    return rankRow(n <= 7 ? DOWF[d.getDay()] : longDate(c.labels[p.i]),
                        (n <= 7 ? shortDate(c.labels[p.i]) : '') + (p.i === n - 1 ? (n <= 7 ? ' · today' : 'today') : ''),
                        p.t, top, c.grand, true);
                }).join('');
                chrono.forEach(function (p) { bands.push({ from: p.i, to: p.i + 1, labels: ['Busiest'], top: true }); });
            }
        } else {
            heading = 'Busiest week';
            hint = 'Last 28 days, in 7-day blocks';
            var wk = [], wsum = 0, wmax = 0;
            for (var w = 0; w < 4; w++) {
                var st = n - 28 + w * 7, en = st + 7, tot = rangeSum(c.totals, st, en);
                wk.push({ w: w + 1, t: tot, st: st, en: en, from: c.labels[st], to: c.labels[en - 1] });
                wsum += tot; if (tot > wmax) wmax = tot;
            }
            var best = wk.filter(function (x) { return x.t === wmax; });
            var emphasise = wsum > 0 && best.length <= 2;     // 3+ way tie = nothing to single out
            if (wsum === 0) {
                lead = 'No ' + units + ' in the last 4 weeks.';
            } else if (best.length === 1) {
                lead = '<b>Week ' + best[0].w + '</b> (' + esc(span(best[0].from, best[0].to)) + ') was the busiest: ' +
                    plural(wmax, unit) + ', ' + share(wmax, wsum) + '% of the last 4 weeks.';
            } else if (best.length === 2) {
                lead = '<b>Weeks ' + best[0].w + ' and ' + best[1].w + '</b> tied for busiest, with ' + plural(wmax, unit) + ' each.';
            } else {
                lead = 'Activity was spread evenly across the weeks.';
            }
            if (wsum > 0) {
                rows = wk.map(function (x) {
                    return rankRow('Week ' + x.w, span(x.from, x.to) + (x.w === 4 ? ' · latest' : ''), x.t, wmax, wsum, emphasise && x.t === wmax);
                }).join('');
                wk.forEach(function (x) {
                    var isTop = emphasise && x.t === wmax;
                    bands.push({
                        from: x.st, to: x.en, top: isTop, sep: x.st > 0,   // a boundary wherever a week doesn't start at the left edge
                        labels: isTop ? ['Week ' + x.w + ' · busiest', 'Week ' + x.w, 'W' + x.w] : ['Week ' + x.w, 'W' + x.w]
                    });
                });
            }
        }

        /* "See more": two facts only */
        var ap = 0, de = 0;
        c.set.series.forEach(function (s) {
            if (s.key === 'approved') ap = rangeSum(s.values, N - n, N);
            if (s.key === 'declined') de = rangeSum(s.values, N - n, N);
        });
        var rate = (ap + de) > 0 ? Math.round(ap / (ap + de) * 100) : null;
        var facts = '';
        function fact(label, value, sub, isText) {
            facts += '<div class="dash-fact"><dt>' + esc(label) + '</dt><dd><span class="dash-fact-val' + (isText ? ' is-text' : '') + '">' +
                esc(value) + '</span>' + (sub ? '<span class="dash-fact-sub">' + esc(sub) + '</span>' : '') + '</dd></div>';
        }
        fact('Approval rate', rate == null ? '—' : rate + '%', rate == null ? 'Nothing decided yet' : ap + ' of ' + (ap + de) + ' decided');

        var ex = c.data.extras && c.data.extras[state.set];
        if (ex) {
            var bestRow = null, bestSum = 0;
            (ex.rows || []).forEach(function (r) {
                var t = rangeSum(r.values, N - n, N);
                if (t > bestSum) { bestSum = t; bestRow = r; }
            });
            if (state.set === 'equipment') {
                if (de === 0) fact(ex.title, 'None', 'Nothing was declined', true);
                else if (bestRow) fact(ex.title, bestRow.label, bestSum + ' of ' + de + ' declined', true);
            } else if (bestRow) {
                fact(ex.title, bestRow.label, bestSum + ' of ' + plural(ap, 'booking') + (bestRow.sub ? ' · ' + bestRow.sub : ''), true);
            }
        }

        var open = !!state.more;
        return {
            bands: bands,
            html: '<section class="dash-ins-main"><div class="dash-ins-head"><h3>' + esc(heading) + '</h3>' +
                (hint ? '<span class="dash-ins-hint">' + esc(hint) + '</span>' : '') + '</div>' +
                '<p class="dash-ins-lead">' + lead + '</p>' +
                (rows ? '<ul class="dash-rank">' + rows + '</ul>' : '') + '</section>' +
                '<div class="dash-ins-more" id="dashInsMore" aria-expanded="' + open + '"><dl class="dash-facts">' + facts + '</dl></div>' +
                '<div class="dash-ins-foot"><button type="button" class="dash-ins-toggle" aria-expanded="' + open + '" aria-controls="dashInsMore">' +
                '<span class="dash-ins-toggle-label">' + (open ? 'See less' : 'See more') + '</span>' +
                '<span class="material-symbols-outlined" aria-hidden="true">expand_more</span></button></div>'
        };
    }

    /* ── chart ───────────────────────────────────────────────── */
    function drawChart(wrap) {
        var data = wrap._data;
        if (!data) return;
        var set = data.sets[state.set] || data.sets.equipment;
        var n = state.range;
        var labels = data.labels.slice(-n);
        var series = set.series.map(function (s) {
            return { key: s.key, label: s.label, values: s.values.slice(-n) };
        });
        var totals = labels.map(function (_, i) {
            return series.reduce(function (t, s) { return t + (s.values[i] || 0); }, 0);
        });
        var grand = sum(totals);

        var chartEl = wrap.querySelector('[data-dash-chart]');
        var sumEl = wrap.querySelector('[data-dash-summary]');
        var insEl = wrap.querySelector('[data-dash-insights]');
        var N = data.labels.length;

        /* tallest day: only used to pick a sensible (invisible) scale for the bars */
        var peak = 0;
        totals.forEach(function (t) { if (t > peak) peak = t; });

        /* summary: ONE headline number, then how it was decided.
           (The old approval-rate / daily-average / busiest-day tiles and the
           separate legend are gone; per-day detail is still on hover.) */
        var parts = series.map(function (s) {
            return { key: s.key, label: s.label.toLowerCase(), n: sum(s.values) };
        });
        var unit = set.unit + (grand === 1 ? '' : 's');
        var splitHtml = '';
        if (grand > 0) {
            var sx = 0;
            splitHtml = '<div class="dash-split"><svg viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true" focusable="false">';
            parts.forEach(function (p) {
                if (!p.n) return;
                var w = p.n / grand * 100;
                splitHtml += '<rect class="dash-s-' + esc(p.key) + '" x="' + sx + '" y="0" width="' + w + '" height="1"/>';
                sx += w;
            });
            splitHtml += '</svg></div>';
        }
        /* how the headline compares with the period just before it (needs 2n days of history) */
        var prevTotal = null;
        if (N >= 2 * n) {
            prevTotal = 0;
            set.series.forEach(function (s) { prevTotal += rangeSum(s.values, N - 2 * n, N - n); });
        }
        sumEl.innerHTML =
            '<div class="dash-sum-head"><strong>' + grand + '</strong><span>' + esc(unit) + ' <small>in the last ' + n + ' days</small></span>' +
            chipHtml(trendChip(grand, prevTotal), 'vs previous ' + n + ' days') + '</div>' +
            splitHtml +
            (grand > 0
                ? '<ul class="dash-sum-legend">' + parts.map(function (p) {
                    return '<li' + (p.n ? '' : ' class="is-zero"') + '><i class="k-' + esc(p.key) + '"></i><b>' + p.n + '</b> ' + esc(p.label) + '</li>';
                }).join('') + '</ul>'
                : '');

        chartEl.setAttribute('aria-label', set.title + ', last ' + n + ' days: ' + grand + ' total' +
            (grand > 0 ? ' (' + parts.map(function (p) { return p.n + ' ' + p.label; }).join(', ') + ')' : '') + '.');

        if (grand === 0) {
            chartEl.innerHTML = '<div class="dash-chart-empty">No ' + esc(set.unit) + 's in the last ' + n + ' days.</div>';
            if (insEl) insEl.innerHTML = '';
            return;
        }

        var ins = insightsHtml({ data: data, set: set, n: n, N: N, labels: labels, totals: totals, grand: grand });
        if (insEl) insEl.innerHTML = ins.html;

        /* geometry */
        var W = Math.max(240, chartEl.clientWidth || 600);
        var H = Math.max(120, chartEl.clientHeight || 150);
        var m = { l: 4, r: 4, t: ins.bands.length ? 26 : 8, b: 24 };   // extra room on top for the band labels
        var pw = W - m.l - m.r, ph = H - m.t - m.b;
        var step = Math.max(1, Math.ceil(peak / 4));
        var top = step * 4;
        var slot = pw / n;
        var bw = Math.max(4, Math.min(30, slot * 0.64));
        var every = n <= 7 ? 1 : (n <= 14 ? 7 : 10);   // 7D: every day · 14D / 30D: just a few dates

        var out = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-hidden="true" focusable="false">';

        /* just a baseline: bar heights are relative, exact counts show on hover */
        out += '<line class="dash-baseline" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + (m.t + ph) + '" y2="' + (m.t + ph) + '"/>';

        /* context bands: the busiest day(s), or the four weeks with the busiest one highlighted */
        ins.bands.forEach(function (bd) {
            var bx = m.l + slot * bd.from, bwid = slot * (bd.to - bd.from);
            out += '<g class="dash-band' + (bd.top ? ' is-top' : '') + '">';
            if (bd.top) out += '<rect class="dash-band-fill" x="' + (bx + 1) + '" y="2" width="' + (bwid - 2) + '" height="' + (m.t + ph - 2) + '" rx="8"/>';
            if (bd.sep) out += '<line class="dash-band-sep" x1="' + bx + '" x2="' + bx + '" y1="6" y2="' + (m.t + ph) + '"/>';
            var lab = '';                                   // longest label that fits the band's width
            for (var li = 0; li < bd.labels.length; li++) {
                if (bd.labels[li].length * 6.4 <= bwid - 4) { lab = bd.labels[li]; break; }
            }
            if (lab) out += '<text class="dash-band-label" x="' + (bx + bwid / 2) + '" y="16" text-anchor="middle">' + esc(lab) + '</text>';
            out += '</g>';
        });

        labels.forEach(function (lab, i) {
            var gx = m.l + slot * i;
            var x = gx + (slot - bw) / 2;
            var yCursor = m.t + ph;
            out += '<g class="dash-bar-group" data-i="' + i + '"><rect class="dash-bar-hit" x="' + gx + '" y="' + m.t + '" width="' + slot + '" height="' + ph + '" rx="6"/>';
            series.forEach(function (s) {
                var v = s.values[i] || 0;
                if (!v) return;
                var h = Math.max(2, v / top * ph);
                yCursor -= h;
                out += '<rect class="dash-s-' + esc(s.key) + '" x="' + x + '" y="' + yCursor + '" width="' + bw + '" height="' + h + '" rx="2"/>';
            });
            out += '</g>';
            if ((n - 1 - i) % every === 0) {
                var isToday = i === n - 1;
                out += '<text class="dash-axis-text' + (isToday ? ' dash-today-text' : '') + '" x="' + (gx + slot / 2) + '" y="' + (H - 6) + '" text-anchor="middle">' + esc(isToday ? 'Today' : (n <= 7 ? DOW[parseYmd(lab).getDay()] : shortDate(lab))) + '</text>';
            }
        });
        out += '</svg><div class="dash-tip" role="presentation"></div>';
        chartEl.innerHTML = out;

        /* tooltip */
        var tip = chartEl.querySelector('.dash-tip');
        function showTip(i, groupEl) {
            var rows = series.map(function (s) {
                return '<span><span><i class="k-' + esc(s.key) + '"></i>' + esc(s.label) + '</span><b>' + (s.values[i] || 0) + '</b></span>';
            }).join('');
            tip.innerHTML = '<b>' + esc(longDate(labels[i])) + '</b>' + rows;
            var bx = (m.l + slot * i + slot / 2) / W * chartEl.clientWidth;
            var tw = tip.offsetWidth || 140;
            var left = Math.min(Math.max(4, bx - tw / 2), chartEl.clientWidth - tw - 4);
            tip.style.left = left + 'px';
            tip.style.top = '4px';
            tip.classList.add('on');
            Array.prototype.forEach.call(chartEl.querySelectorAll('.dash-bar-group.is-active'), function (el) { el.classList.remove('is-active'); });
            if (groupEl) groupEl.classList.add('is-active');
        }
        function hideTip() {
            tip.classList.remove('on');
            Array.prototype.forEach.call(chartEl.querySelectorAll('.dash-bar-group.is-active'), function (el) { el.classList.remove('is-active'); });
        }
        chartEl.onpointermove = function (e) {
            var gEl = e.target.closest && e.target.closest('.dash-bar-group');
            if (gEl) showTip(+gEl.getAttribute('data-i'), gEl); else hideTip();
        };
        chartEl.onpointerleave = hideTip;
    }

    function initCharts() {
        Array.prototype.forEach.call(live.querySelectorAll('.dash-chart-wrap'), function (wrap) {
            try { wrap._data = JSON.parse(wrap.getAttribute('data-chart')); } catch (e) { wrap._data = null; }
            syncControls();
            drawChart(wrap);
        });
    }
    function syncControls() {
        Array.prototype.forEach.call(live.querySelectorAll('[data-dash-set]'), function (b) {
            var on = b.getAttribute('data-dash-set') === state.set;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        Array.prototype.forEach.call(live.querySelectorAll('[data-dash-range]'), function (b) {
            var on = +b.getAttribute('data-dash-range') === state.range;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
    }

    /* toggle "See more" in the insights panel (remembered, so redraws / live refreshes keep it open) */
    root.addEventListener('click', function (e) {
        var btn = e.target.closest('.dash-ins-toggle');
        if (!btn) return;
        state.more = btn.getAttribute('aria-expanded') !== 'true';
        var box = btn.closest('.dash-insights');
        var more = box && box.querySelector('.dash-ins-more');
        btn.setAttribute('aria-expanded', state.more ? 'true' : 'false');
        if (more) more.setAttribute('aria-expanded', state.more ? 'true' : 'false');
        btn.querySelector('.dash-ins-toggle-label').textContent = state.more ? 'See less' : 'See more';
    });

    /* redraw when the card's width changes (sidebar collapse, rotate, resize) */
    if (window.ResizeObserver) {
        var lastW = 0;
        new ResizeObserver(function () {
            var el = live.querySelector('[data-dash-chart]');
            if (!el) return;
            var w = el.clientWidth;
            if (Math.abs(w - lastW) < 2) return;
            lastW = w;
            var wrap = el.closest('.dash-chart-wrap');
            if (wrap) drawChart(wrap);
        }).observe(root);
    }

    /* ── clicks (delegated, so they survive live swaps) ──────── */
    root.addEventListener('click', function (e) {
        var go = e.target.closest('[data-dash-go]');
        if (go) {
            var tab = go.getAttribute('data-dash-go');
            var nav = document.querySelector('.nav-item[data-tab="' + tab + '"]');
            if (nav) {
                var loanFilter = go.getAttribute('data-dash-loan-filter');
                var roomsTab = go.getAttribute('data-dash-rooms-tab');
                var roomsFilter = go.getAttribute('data-dash-rooms-filter');
                // Facilities cards: choose the target sub-screen (and its filter chip) BEFORE the tab opens,
                // while #panel-rooms is still hidden, so the tab appears already on Reservations (or wherever
                // the card points). Doing this after nav.click() flashed the default sub-tab first.
                if (roomsTab) {
                    var roomsSubBtn = document.querySelector('#panel-rooms [data-rooms-tab="' + roomsTab + '"]');
                    if (typeof window.switchRoomsTab === 'function') window.switchRoomsTab(roomsTab);
                    else if (roomsSubBtn) roomsSubBtn.click();
                    if (roomsFilter) {
                        var tabBtn = document.querySelector('#rrTabs [data-rr-tab="' + roomsFilter + '"]');
                        if (tabBtn) tabBtn.click();
                    }
                }
                nav.click();
                if (loanFilter) {
                    // Equipment cards: wait for the tab panel to activate (next tick), then open Loans and apply the filter chip.
                    setTimeout(function () {
                        var loanPanel = document.querySelector('#eqTabs .rq-filter-chip[data-eq-panel="eq-onloan"]');
                        if (loanPanel) loanPanel.click();
                        setTimeout(function () {
                            var loanTab = document.querySelector('#eqLoanFilter [data-loan-filter="' + loanFilter + '"]');
                            if (loanTab) loanTab.click();
                        }, 80);
                    }, 80);
                }
            }
            return;
        }
        var setBtn = e.target.closest('[data-dash-set]');
        if (setBtn) {
            state.set = setBtn.getAttribute('data-dash-set');
            syncControls();
            var w1 = live.querySelector('.dash-chart-wrap'); if (w1) drawChart(w1);
            return;
        }
        var rangeBtn = e.target.closest('[data-dash-range]');
        if (rangeBtn) {
            state.range = +rangeBtn.getAttribute('data-dash-range') || 14;
            syncControls();
            var w2 = live.querySelector('.dash-chart-wrap'); if (w2) drawChart(w2);
        }
    });

    /* ── live refresh ────────────────────────────────────────── */
    function dashboardVisible() {
        var panel = document.getElementById('panel-dashboard');
        return !!panel && panel.classList.contains('active') && !document.hidden;
    }
    function refresh() {
        if (stopped || inflight || !dashboardVisible()) return Promise.resolve();
        inflight = true;
        return fetch(window.location.pathname + '?fragment=dashboard', {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'X-Requested-With': 'fetch' }
        }).then(function (r) {
            // session ended -> the server redirects to the login page: stop quietly instead of swapping it in
            if (r.redirected || r.status === 401) { stopped = true; return null; }
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.text();
        }).then(function (html) {
            if (html == null) return;
            if (html.indexOf('dash-kpis') === -1) { stopped = true; return; }
            if (html === lastHtml) return;
            lastHtml = html;

            // keep keyboard focus on a chart toggle across the swap
            var ae = document.activeElement, refocus = '';
            if (ae && live.contains(ae)) {
                if (ae.hasAttribute('data-dash-set')) refocus = '[data-dash-set="' + ae.getAttribute('data-dash-set') + '"]';
                else if (ae.hasAttribute('data-dash-range')) refocus = '[data-dash-range="' + ae.getAttribute('data-dash-range') + '"]';
            }
            live.innerHTML = html;
            initCharts();
            if (refocus) { var f = live.querySelector(refocus); if (f) f.focus({ preventScroll: true }); }
        }).catch(function () { /* transient network error: try again next tick */ })
            .then(function () { inflight = false; });
    }

    setInterval(refresh, POLL_MS);
    window.psRefreshDashboard = refresh;   // used by the click-the-active-tab refresh
    document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });
    // coming back to the Dashboard tab -> refresh right away (after admin-dashboard.js flips the panel)
    document.addEventListener('click', function (e) {
        if (e.target.closest && e.target.closest('.nav-item[data-tab="dashboard"]')) setTimeout(refresh, 80);
    });

    initCharts();
})();


/* ───────────────────────────────────────────────────────────────
   ROOMS -- building / floor pills + clickable tiles
   Additive block. The original Building / Floor / Status <select>s
   and the filter module in admin-dashboard.php stay the single
   source of truth: the pills below only READ their options and
   WRITE their value (then fire "change"), so searching, filtering,
   the live refresh after add / edit / archive, and the schedule
   modal all keep working exactly as before. Without JS the plain
   dropdowns stay visible. Status is a plain dropdown (no pills).
   ─────────────────────────────────────────────────────────────── */
(function () {
    function install() {
        var tb = document.getElementById('rmToolbar');
        var table = document.getElementById('roomsRegistryTable');
        var bld = document.getElementById('roomBuildingSelect');
        var flr = document.getElementById('roomFloorSelect');
        var st = document.getElementById('roomStatusSelect');
        var search = document.getElementById('roomSearchInput');
        var pillsEl = document.getElementById('rmBuildingPills');
        var floorsEl = document.getElementById('rmFloorChips');
        if (!tb || !table || !bld || !flr || !st || !search || !pillsEl || !floorsEl) return;

        var lastPillSig = '';

        function setSelect(sel, value) {
            if (sel.value === value) return;
            sel.value = value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
        }

        function roomRows() { return table.querySelectorAll('tbody tr.pr-room-row'); }

        function el(tag, cls, text) {
            var n = document.createElement(tag);
            if (cls) n.className = cls;
            if (text !== undefined) n.textContent = text;
            return n;
        }

        function pill(cls, value, label, pressed) {
            var b = el('button', cls, label);
            b.type = 'button';
            b.dataset.value = value;
            b.setAttribute('aria-pressed', pressed ? 'true' : 'false');
            return b;
        }

        function buildPills() {
            var opts = Array.prototype.map.call(bld.options, function (o) {
                return [o.value, o.value === 'all' ? 'All' : o.textContent.replace(/\s+/g, ' ').trim()];
            });
            var sig = opts.map(function (o) { return o.join('|'); }).join('~');
            if (sig !== lastPillSig) {
                pillsEl.textContent = '';
                opts.forEach(function (o) { pillsEl.appendChild(pill('rm-bld', o[0], o[1], false)); });
                lastPillSig = sig;
            }
            Array.prototype.forEach.call(pillsEl.children, function (b) {
                b.setAttribute('aria-pressed', b.dataset.value === bld.value ? 'true' : 'false');
            });
        }

        function buildFloors() {
            floorsEl.textContent = '';
            var floorRow = document.getElementById('rmFloorRow');
            /* only worth showing when a building is picked and it has 2+ floors */
            if (flr.disabled || flr.options.length < 3) {
                if (floorRow) floorRow.hidden = true;
                return;
            }
            if (floorRow) floorRow.hidden = false;
            Array.prototype.forEach.call(flr.options, function (o) {
                floorsEl.appendChild(pill('rm-chip rm-chip--sm', o.value,
                    o.value === 'all' ? 'All floors' : o.textContent.trim(), flr.value === o.value));
            });
        }

        function sync() {
            var rows = roomRows(), shown = 0;
            rows.forEach(function (r) { if (r.style.display !== 'none') shown++; });
            buildPills();
            buildFloors();

            var searching = (search.value || '').trim().length > 0;
            tb.classList.toggle('rm-searching', searching);
            /* one building on screen -> its name is dropped from every floor heading */
            table.classList.toggle('rm-one-bld', bld.value !== 'all' && !searching);
            updateFloorCounts();
            tb.classList.add('rm-enhanced');
        }

        /* "6 rooms" / "2 of 6 rooms" after each floor name, counted from the rows the filters left visible */
        function updateFloorCounts() {
            var cur = null, shown = 0, total = 0;
            function flush() {
                if (!cur) return;
                var c = cur.querySelector('.pr-floor-count');
                if (!c) return;
                var noun = total === 1 ? ' facility' : ' facilities';
                c.textContent = shown === total ? total + noun : shown + ' of ' + total + noun;
            }
            table.querySelectorAll('tbody tr.pr-floor-divider, tbody tr.pr-room-row').forEach(function (r) {
                if (r.classList.contains('pr-floor-divider')) { flush(); cur = r; shown = 0; total = 0; return; }
                total++;
                if (r.style.display !== 'none') shown++;
            });
            flush();
        }

        /* pills / chips -> write to the real selects */
        tb.addEventListener('click', function (e) {
            var c = e.target.closest('.rm-chip, .rm-bld');
            if (!c || !tb.contains(c)) return;
            if (c.closest('#rmBuildingPills')) setSelect(bld, c.dataset.value);
            else if (c.closest('#rmFloorChips')) setSelect(flr, c.dataset.value);
        });

        /* keep in step with every change the filter module reacts to
           (our listeners are added later, so they run after its own) */
        bld.addEventListener('change', sync);
        flr.addEventListener('change', sync);
        st.addEventListener('change', sync);
        search.addEventListener('input', sync);

        /* the live refresh after add / edit / archive swaps in new rows */
        var orig = window.psRefreshRoomsRegistry;
        if (typeof orig === 'function' && !orig.__rmWrapped) {
            var wrapped = function () { var r = orig.apply(this, arguments); sync(); return r; };
            wrapped.__rmWrapped = true;
            window.psRefreshRoomsRegistry = wrapped;
        }

        /* a click anywhere on a tile (except its own buttons) opens that room's schedule */
        table.addEventListener('click', function (e) {
            var row = e.target.closest('tr.pr-room-row');
            if (!row || e.target.closest('a, button, .pr-row-actions')) return;
            var btn = row.querySelector('[data-action="open-room-schedule"]');
            if (btn) btn.click();
        });

        sync();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install);
    else install();
})();


/* ═══════════════════════════════════════════════════════════════
   EQUIPMENT › sub-tabs (Catalog | On Loan) + On Loan filter/search
   Additive block. Scoped to #eqTabs / #eq-onloan; nothing else is touched.
   window.psOpenEquipmentTab('eq-onloan') can be called from deep links.
   ═══════════════════════════════════════════════════════════════ */
(function () {
    function install() {
        var tabs = document.getElementById('eqTabs');
        if (!tabs) return;

        /* Overdue warning for the On Loan tab. This used to be a banner at the top of the
           tab; it is now the bottom-centre pop-up alert and goes away on its own. */
        function announceOverdue() {
            var n = document.querySelectorAll('#eq-loan-table tbody tr.eq-loan-row[data-loan-state="overdue"]').length;
            // Skipped when this admin turned off Overdue equipment (or all) notifications.
            if (n > 0 && typeof window.showToast === 'function' && (!window.PSNotifPrefs || window.PSNotifPrefs.isOn('overdue'))) {
                window.showToast(n + ' item(s) are overdue. Contact the borrowers.', 'warning');
            }
        }

        function openPanel(panelId) {
            var chip = null;
            var loanPanel = document.getElementById('eq-onloan');
            var wasOnLoan = !!(loanPanel && loanPanel.classList.contains('active'));
            tabs.querySelectorAll('.rq-filter-chip').forEach(function (c) {
                var on = c.getAttribute('data-eq-panel') === panelId;
                c.classList.toggle('active', on);
                if (on) chip = c;
            });
            if (!chip) return;
            document.querySelectorAll('#panel-inventory .eq-sub-panel').forEach(function (p) {
                p.classList.toggle('active', p.id === panelId);
            });
            if (panelId === 'eq-onloan' && !wasOnLoan) announceOverdue();
        }
        window.psOpenEquipmentTab = openPanel;

        tabs.addEventListener('click', function (e) {
            var chip = e.target.closest('.rq-filter-chip[data-eq-panel]');
            if (chip) openPanel(chip.getAttribute('data-eq-panel'));
        });

        /* On Loan: status tabs + live search + sort + pagination (20 per page) */
        var table = document.getElementById('eq-loan-table');
        var search = document.getElementById('eq-loan-search');
        var tabBar = document.getElementById('eqLoanFilter');
        var sortSel = document.getElementById('eqLoanSort');
        var sortDir = document.getElementById('eqLoanSortDir');
        var titleEl = document.getElementById('eqLoanTitle');
        var pager = document.getElementById('eq-loan-pager');
        var pgInfo = document.getElementById('eq-loan-pager-info');
        var pgCtl = document.getElementById('eq-loan-pager-ctl');
        var pgNums = document.getElementById('eq-loan-pg-nums');
        var pgPrev = document.getElementById('eq-loan-pg-prev');
        var pgNext = document.getElementById('eq-loan-pg-next');
        if (!table) return;

        var PAGE_SIZE = 20;
        var TITLES = {
            all: 'All Loans',
            waiting: 'Pending & Scheduled',
            pickup: 'Ready for Pickup',
            active: 'Active Borrowings',
            overdue: 'Overdue Items',
            returned: 'Returned Equipment'
        };
        var rows = Array.prototype.slice.call(table.querySelectorAll('tbody tr.eq-loan-row'));
        var noMatch = table.querySelector('tr.eq-loan-nomatch');
        var mode = 'all';
        var query = '';
        var page = 1;
        var dir = 'desc'; // desc = newest first, asc = oldest first
        var removedAny = false;   /* a row was removed this session (e.g. a cancelled booking) */

        /* ── Sort ──────────────────────────────────────────────────────────
           recent : request_date (data-submitted-ts on the row)
           due    : due date / return date (data-due-ts)                   */
        function sortComparator() {
            var sign = dir === 'asc' ? 1 : -1;
            var byDue = sortSel && sortSel.value === 'due';
            return function (a, b) {
                var ax = a.dataset, bx = b.dataset;
                var av = byDue ? (+ax.dueTs || 0) : (+ax.submittedTs || 0);
                var bv = byDue ? (+bx.dueTs || 0) : (+bx.submittedTs || 0);
                var r = av - bv;
                if (!r) r = (+ax.id || 0) - (+bx.id || 0);
                return r * sign;
            };
        }

        function sortRows() {
            var tbody = table.tBodies[0];
            if (!tbody) return;
            rows.sort(sortComparator());
            var frag = document.createDocumentFragment();
            rows.forEach(function (r) { frag.appendChild(r); });
            if (noMatch) frag.appendChild(noMatch);
            tbody.appendChild(frag);
        }

        function syncSortDir() {
            if (!sortDir) return;
            var asc = dir === 'asc';
            var byDue = sortSel && sortSel.value === 'due';
            var label = byDue
                ? (asc ? 'Earliest due first' : 'Latest due first')
                : (asc ? 'Oldest requests first' : 'Newest requests first');
            sortDir.setAttribute('data-dir', dir);
            sortDir.title = label + ' (click to reverse)';
            sortDir.setAttribute('aria-label', 'Sort direction: ' + label.toLowerCase() + '. Click to reverse.');
            var ico = sortDir.querySelector('.material-symbols-outlined');
            if (ico) ico.textContent = asc ? 'arrow_upward' : 'arrow_downward';
        }

        function groupRows(sourceRows) {
            var groups = [];
            var groupByKey = new Map();
            sourceRows.forEach(function (row) {
                var batchId = row.dataset.batchId || '';
                var key = batchId ? 'bundle:' + batchId : 'row:' + row.dataset.id;
                var group = groupByKey.get(key);
                if (!group) {
                    group = { batchId: batchId, rows: [] };
                    groupByKey.set(key, group);
                    groups.push(group);
                }
                group.rows.push(row);
            });
            return groups;
        }

        function orderRowsTogether() {
            var tbody = table.tBodies[0];
            if (!tbody) return;
            var groups = groupRows(rows);
            rows = [];
            groups.forEach(function (group) {
                group.rows.forEach(function (row) {
                    rows.push(row);
                    tbody.appendChild(row);
                });
            });
            if (noMatch) tbody.appendChild(noMatch);
            sortRows();
        }

        function matchesMode(state) {
            if (mode === 'all') return true;
            if (mode === 'pickup') return state === 'pickup';
            if (mode === 'active') return state === 'ok' || state === 'due';
            if (mode === 'waiting') return state === 'waiting' || state === 'scheduled';
            return state === mode; /* overdue | returned */
        }

        function matchesQuery(row) {
            if (!query) return true;
            var d = row.dataset;
            var hay = [d.borrower, d.equipment, d.idNumber, '#' + String(d.id || '').padStart(4, '0')].join(' ').toLowerCase();
            return hay.indexOf(query) !== -1;
        }

        /* 1 … 4 5 6 … 12 — always first, last and the current page ±1 (same as the Equipment list) */
        function pageList(total, current) {
            var keep = [1, total, current - 1, current, current + 1];
            var list = [], last = 0;
            keep.filter(function (n, i) { return n >= 1 && n <= total && keep.indexOf(n) === i; })
                .sort(function (x, y) { return x - y; })
                .forEach(function (n) {
                    if (n - last > 1) list.push('gap');
                    list.push(n);
                    last = n;
                });
            return list;
        }

        function render() {
            var hits = rows.filter(function (r) { return matchesMode(r.dataset.loanState) && matchesQuery(r); });
            var total = hits.length;
            var groups = groupRows(hits);
            var pages = [[]];
            var pageSize = 0;
            rows.forEach(function (row) {
                row.classList.remove('eq-bundle-link-start', 'eq-bundle-link-middle', 'eq-bundle-link-end');
            });
            groups.forEach(function (group) {
                if (group.batchId && group.rows.length > 1) {
                    group.rows.forEach(function (row, index) {
                        row.classList.add(index === 0 ? 'eq-bundle-link-start' :
                            (index === group.rows.length - 1 ? 'eq-bundle-link-end' : 'eq-bundle-link-middle'));
                    });
                }
                if (pageSize > 0 && pageSize + group.rows.length > PAGE_SIZE) {
                    pages.push([]);
                    pageSize = 0;
                }
                Array.prototype.push.apply(pages[pages.length - 1], group.rows);
                pageSize += group.rows.length;
            });
            if (pages.length > 1 && pages[pages.length - 1].length === 0) pages.pop();
            var pageCount = Math.max(1, pages.length);
            page = Math.min(Math.max(page, 1), pageCount);
            var visible = pages[page - 1] || [];
            var start = 0;
            for (var previousPage = 0; previousPage < page - 1; previousPage++) {
                start += pages[previousPage].length;
            }
            var end = start + visible.length;

            rows.forEach(function (r) { r.style.display = visible.indexOf(r) !== -1 ? '' : 'none'; });
            if (noMatch) noMatch.hidden = !((rows.length > 0 || removedAny) && total === 0);

            if (!pager) return;
            pager.hidden = rows.length === 0;
            if (pgInfo) pgInfo.textContent = total ? 'Showing ' + (start + 1) + '\u2013' + end + ' of ' + total : 'No results';
            if (pgCtl) pgCtl.hidden = pageCount <= 1;
            if (pgPrev) pgPrev.disabled = page <= 1;
            if (pgNext) pgNext.disabled = page >= pageCount;
            if (pgNums) {
                pgNums.textContent = '';
                pageList(pageCount, page).forEach(function (n) {
                    if (n === 'gap') {
                        var gap = document.createElement('span');
                        gap.className = 'inv-pager-gap';
                        gap.textContent = '\u2026';
                        pgNums.appendChild(gap);
                        return;
                    }
                    var btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'inv-pager-btn' + (n === page ? ' is-active' : '');
                    btn.dataset.page = String(n);
                    btn.textContent = String(n);
                    btn.setAttribute('aria-label', 'Page ' + n);
                    if (n === page) btn.setAttribute('aria-current', 'page');
                    pgNums.appendChild(btn);
                });
            }
        }

        window.psRefreshEquipmentLoans = function (keepPage) {
            rows = Array.prototype.slice.call(table.querySelectorAll('tbody tr.eq-loan-row'));
            orderRowsTogether();
            if (!keepPage) page = 1;
            render();
        };

        if (tabBar) {
            tabBar.addEventListener('click', function (e) {
                var b = e.target.closest('.eq-loan-tab');
                if (!b) return;
                mode = b.getAttribute('data-loan-filter') || 'all';
                tabBar.querySelectorAll('.eq-loan-tab').forEach(function (t) {
                    var on = t === b;
                    t.classList.toggle('active', on);
                    t.setAttribute('aria-selected', on ? 'true' : 'false');
                });
                if (titleEl) titleEl.textContent = TITLES[mode] || TITLES.all;
                // Swap the visible thead to match the active tab
                table.querySelectorAll('thead[data-loan-head]').forEach(function (h) {
                    h.hidden = h.getAttribute('data-loan-head') !== mode;
                });
                // Update colspan on empty/nomatch rows to match the active thead column count
                var activeCols = (table.querySelector('thead[data-loan-head="' + mode + '"] tr') || {}).cells;
                var colCount = activeCols ? activeCols.length : 7;
                table.querySelectorAll('.eq-loan-empty-cell, .eq-loan-nomatch-cell').forEach(function (td) {
                    td.colSpan = colCount;
                });
                // Show the scheduled-section divider only on "all" and "waiting" tabs
                var showDivider = (mode === 'all' || mode === 'waiting');
                table.querySelectorAll('tr[data-section-divider]').forEach(function (tr) {
                    tr.style.display = showDivider ? '' : 'none';
                });
                page = 1;
                render();
            });
        }
        if (search) {
            search.addEventListener('input', function () {
                query = this.value.trim().toLowerCase();
                page = 1;
                render();
            });
        }
        if (sortSel) {
            sortSel.addEventListener('change', function () {
                page = 1;
                syncSortDir();
                sortRows();
                render();
            });
        }
        if (sortDir) {
            sortDir.addEventListener('click', function () {
                dir = dir === 'asc' ? 'desc' : 'asc';
                page = 1;
                syncSortDir();
                sortRows();
                render();
            });
        }
        if (pgPrev) pgPrev.addEventListener('click', function () { page--; render(); });
        if (pgNext) pgNext.addEventListener('click', function () { page++; render(); });
        if (pgNums) {
            pgNums.addEventListener('click', function (e) {
                var btn = e.target.closest('[data-page]');
                if (!btn) return;
                page = parseInt(btn.dataset.page, 10) || 1;
                render();
            });
        }

        /* ── In-place action helpers (Manual Return / Send Notice / Cancel Booking) ──────────
           The buttons show a spinner while the request runs, the row dims, and when the server
           answers the row / counts are updated right here. No page reload. */
        var SPIN_HTML = '<span class="material-symbols-outlined" style="animation:spin 0.8s linear infinite">progress_activity</span> ';

        function btnBusy(btn, label) {
            if (!btn) return;
            if (btn.getAttribute('aria-busy') !== 'true') btn.dataset.idleHtml = btn.innerHTML;
            btn.disabled = true;
            btn.setAttribute('aria-busy', 'true');
            btn.innerHTML = SPIN_HTML + label;
        }
        function btnIdle(btn) {
            if (!btn) return;
            if (btn.dataset.idleHtml) btn.innerHTML = btn.dataset.idleHtml;
            btn.removeAttribute('aria-busy');
            btn.disabled = false;
        }
        function rowBusy(tr, on) {
            if (!tr) return;
            tr.style.transition = 'opacity .15s';
            tr.style.opacity = on ? '.5' : '';
            tr.style.pointerEvents = on ? 'none' : '';
        }
        function loanRow(id) {
            return table.querySelector('tr.eq-loan-row[data-id="' + id + '"]');
        }
        function toast(msg, type, ms) {
            if (typeof window.showToast === 'function') window.showToast(msg, type, ms);
        }
        /* POST as an AJAX call. Always resolves to { ok, data } (data is {} if the reply was not JSON);
           rejects on a network error or after 25 s so a button can never stay stuck on a spinner. */
        function postAjax(url, fd) {
            var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
            var timer = ctl ? setTimeout(function () { ctl.abort(); }, 25000) : null;
            return fetch(url, {
                method: 'POST',
                body: fd,
                credentials: 'same-origin',
                headers: { 'X-Requested-With': 'XMLHttpRequest' },
                signal: ctl ? ctl.signal : undefined
            }).then(function (r) {
                return r.json().catch(function () { return {}; }).then(function (data) {
                    return { ok: r.ok, data: data || {} };
                });
            }).then(function (res) {
                if (timer) clearTimeout(timer);
                return res;
            }, function (err) {
                if (timer) clearTimeout(timer);
                throw err;
            });
        }
        /* +/- the little number on a status tab (Waiting / Pickup / Active / Overdue) */
        function bumpTab(key, delta) {
            var chip = tabBar ? tabBar.querySelector('[data-loan-filter="' + key + '"] .eq-loan-tab-count') : null;
            if (!chip) return;
            var n = Math.max(0, (parseInt(chip.textContent, 10) || 0) + delta);
            chip.textContent = String(n);
            if (key !== 'active') chip.classList.toggle('has', n > 0);
        }
        function afterLoanChange() {
            if (typeof window.adminDoPoll === 'function') window.adminDoPoll();   /* dashboard numbers */
        }

        /* A loan that was just returned: turn the row into a "Returned" row (same cells the server draws). */
        function markRowReturned(tr, d) {
            var prev = tr.dataset.loanState;
            tr.className = tr.className.replace(/\bis-\S+/g, '').trim() + ' is-returned';
            tr.dataset.loanState = 'returned';
            tr.dataset.status = 'Returned';
            tr.dataset.returnedAtDisplay = d.returned_at_label || '';
            tr.dataset.handledBy = d.handled_by || '';

            var c4 = tr.querySelector('td[data-col="col4"]');
            if (c4) {
                c4.removeAttribute('style');
                c4.textContent = d.returned_date || '';
                var sub = document.createElement('div');
                sub.className = 'eq-cell-sub';
                sub.textContent = d.returned_time || '';
                c4.appendChild(sub);
            }
            var c5 = tr.querySelector('td[data-col="col5"]');
            if (c5) {
                c5.textContent = '';
                var wrap = document.createElement('span');
                wrap.className = 'ps-decider';
                var nm = document.createElement('span');
                nm.className = 'ps-decider-name';
                nm.textContent = d.handled_by || '';
                var when = document.createElement('span');
                when.className = 'ps-decider-sub';
                when.textContent = d.handled_label || '';
                wrap.appendChild(nm);
                wrap.appendChild(when);
                c5.appendChild(wrap);
            }
            var act = tr.querySelector('td[data-col="actions"] > div');
            if (act) act.innerHTML = '<button type="button" class="ps-btn ps-btn--ghost ps-btn--sm" data-action="eq-open-loan-detail">View</button>';

            bumpTab(prev === 'overdue' ? 'overdue' : (prev === 'pickup' ? 'pickup' : 'active'), -1);
        }

        /* A faculty member can be noticed once per day; keep locked buttons clickable to explain why. */
        var NOTICE_LOCK_TIP = 'This faculty member has already been notified today. Please try again tomorrow.';
        table.addEventListener('click', function (event) {
            var target = event.target;
            var btn = target && target.closest ? target.closest('[data-notice-btn][data-notice-locked="1"]') : null;
            if (!btn || !table.contains(btn)) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            toast(NOTICE_LOCK_TIP, 'warning', 3000);
        }, true);
        function noticeIcon(name) {
            return '<span class="material-symbols-outlined" style="font-size:14px;">' + name + '</span> ';
        }
        function lockNoticeBtn(btn, unlockTs) {
            if (!btn) return;
            btn.removeAttribute('aria-busy');
            btn.disabled = false;
            btn.setAttribute('aria-disabled', 'true');
            btn.dataset.noticeLocked = '1';
            btn.dataset.unlockTs = String(unlockTs || 0);
            btn.classList.remove('ps-btn--outline');
            btn.classList.add('ps-btn--ghost');
            btn.title = NOTICE_LOCK_TIP;
            btn.innerHTML = noticeIcon('mark_email_read') + 'Sent today';
        }
        function unlockNoticeBtn(btn) {
            var tr = btn.closest('tr.eq-loan-row');
            var n = tr ? (parseInt(tr.dataset.noticeCount || '0', 10) || 0) : 0;
            delete btn.dataset.unlockTs;
            delete btn.dataset.noticeLocked;
            btn.removeAttribute('aria-busy');
            btn.removeAttribute('aria-disabled');
            btn.disabled = false;
            btn.classList.toggle('ps-btn--ghost', n > 0);
            btn.classList.toggle('ps-btn--outline', n === 0);
            btn.title = n > 0 ? 'Notice already sent (' + n + 'x). Click to send another.' : 'Send overdue notice';
            btn.innerHTML = noticeIcon(n > 0 ? 'mark_email_read' : 'mail') + (n > 0 ? 'Notice (' + n + ')' : 'Notice');
        }
        function lockFacultyNotices(facultyKey, unlockTs) {
            table.querySelectorAll('tr.eq-loan-row[data-loan-state="overdue"]').forEach(function (tr) {
                if (facultyKey && tr.dataset.facultyKey !== facultyKey) return;
                lockNoticeBtn(tr.querySelector('[data-notice-btn]'), unlockTs);
            });
        }
        function unlockExpiredNotices() {
            var now = Date.now();
            table.querySelectorAll('[data-notice-btn][data-unlock-ts]').forEach(function (btn) {
                if (now >= (parseInt(btn.dataset.unlockTs, 10) || 0) * 1000) unlockNoticeBtn(btn);
            });
        }
        setInterval(unlockExpiredNotices, 60000);
        document.addEventListener('visibilitychange', function () { if (!document.hidden) unlockExpiredNotices(); });

        function markNoticeSent(d) {
            var tr = loanRow(d.request_id);
            if (tr) {
                tr.dataset.noticeCount = String(d.notice_count || 1);
                tr.dataset.noticeLast = d.last_label || '';
            }
            lockFacultyNotices(d.faculty_id, d.unlock_ts);
        }

        /* ── Scheduled (later-date) bookings: cancel / revoke before they start ──
           They are approved by default, so an admin can still revoke one here. Uses the existing
           admin-override endpoint (Approved → Declined, reason required). A booking that has not
           started never took stock off the shelf, so nothing has to be given back. */
        var cModal = document.getElementById('ps-cancel-booking-modal');
        var cId = document.getElementById('cancel-booking-id');
        var cReason = document.getElementById('cancel-booking-reason');
        var cBtn = document.getElementById('ps-cancel-booking-confirm-btn');
        var cAlert = document.getElementById('ps-cancel-booking-alert');

        function cText(id, v) {
            var el = document.getElementById(id);
            if (el) el.textContent = v || '\u2014';
        }
        function cClearAlert() {
            if (cAlert) { cAlert.style.display = 'none'; cAlert.textContent = ''; }
        }
        function cShowAlert(msg) {
            if (!cAlert) return;
            cAlert.style.display = 'block';
            cAlert.style.background = '#ffeaea';
            cAlert.style.color = 'var(--danger)';
            cAlert.textContent = msg;
        }

        if (cModal && cBtn) {
            /* fill the modal from the clicked row (the generic ps-open-modal handler opens it) */
            document.addEventListener('click', function (e) {
                var trigger = e.target.closest('#eq-loan-table [data-modal="ps-cancel-booking-modal"]');
                if (!trigger) return;
                var tr = trigger.closest('tr[data-id]');
                if (!tr) return;
                var d = tr.dataset;
                if (cId) cId.value = d.id || '';
                cText('ps-cancel-booking-reqno', '#R-' + String(d.id || 0).padStart(4, '0'));
                cText('cancel-booking-borrower', d.borrower);
                cText('cancel-booking-equipment', d.equipment);
                cText('cancel-booking-start', d.startLabel);
                cText('cancel-booking-due', d.dueLabel);
                if (cReason) cReason.value = '';
                cBtn.disabled = true;
                cClearAlert();
            });

            if (cReason) {
                cReason.addEventListener('input', function () {
                    cBtn.disabled = this.value.trim().length < 5;
                });
            }

            cBtn.addEventListener('click', function () {
                var id = cId ? cId.value : '';
                var reason = cReason ? cReason.value.trim() : '';
                if (!id) return;
                if (reason.length < 5) {
                    cShowAlert('Please enter a reason (min. 5 characters).');
                    return;
                }
                var orig = cBtn.innerHTML;
                var cRow = loanRow(id);
                btnBusy(cBtn, 'Cancelling\u2026');
                rowBusy(cRow, true);
                cClearAlert();

                var tok = document.querySelector('input[name="csrf_token"]');
                var fd = new FormData();
                fd.append('request_id', id);
                fd.append('new_status', 'Declined');
                fd.append('override_reason', reason);
                fd.append('csrf_token', tok ? tok.value : '');

                fetch('equipment-booking/api/admin-override.php', { method: 'POST', body: fd })
                    .then(function (r) { return r.json(); })
                    .then(function (data) {
                        if (data && data.status === 'success') {
                            if (typeof window.showToast === 'function') window.showToast('Booking cancelled.');
                            cModal.classList.remove('ps-modal-open');
                            btnIdle(cBtn);
                            cBtn.disabled = true;   /* the next booking starts with an empty reason */

                            /* take the row out of the table and update the Waiting count */
                            var tr = table.querySelector('tr.eq-loan-row[data-id="' + id + '"]');
                            var idx = rows.indexOf(tr);
                            if (idx !== -1) rows.splice(idx, 1);
                            if (tr && tr.parentNode) tr.parentNode.removeChild(tr);
                            removedAny = true;
                            var cnt = tabBar ? tabBar.querySelector('[data-loan-filter="waiting"] .eq-loan-tab-count') : null;
                            if (cnt) cnt.textContent = String(Math.max(0, (parseInt(cnt.textContent, 10) || 0) - 1));
                            render();
                            afterLoanChange();
                        } else {
                            rowBusy(cRow, false);
                            cShowAlert((data && data.message) || 'Action failed. Please try again.');
                            btnIdle(cBtn);
                            cBtn.disabled = cReason ? cReason.value.trim().length < 5 : false;
                        }
                    })
                    .catch(function () {
                        rowBusy(cRow, false);
                        cShowAlert('Network error. Please try again.');
                        btnIdle(cBtn);
                        cBtn.disabled = cReason ? cReason.value.trim().length < 5 : false;
                    });
            });
        }

        /* Manual Return records a return verified by an administrator. It is
           deliberately independent of the faculty member's QR return token. */
        var returnModal = document.getElementById('ps-return-modal');
        var returnId = document.getElementById('manual-return-request-id');
        var returnCondition = document.getElementById('manual-return-condition');
        var returnConditionValue = document.getElementById('manual-return-condition-value');
        var returnNotes = document.getElementById('manual-return-notes');
        var returnBtn = document.getElementById('manual-return-confirm-btn');
        var returnForm = document.getElementById('manual-return-form');

        function setReturnSummary(index, value) {
            var cells = returnModal ? returnModal.querySelectorAll('.ps-req-summary .ps-rsv') : [];
            if (cells[index]) cells[index].textContent = value || '\u2014';
        }

        if (returnModal && returnBtn && returnForm) {
            document.addEventListener('click', function (e) {
                var trigger = e.target.closest('#eq-loan-table [data-modal="ps-return-modal"]');
                if (!trigger) return;
                var tr = trigger.closest('tr.eq-loan-row');
                if (!tr) return;
                var d = tr.dataset;
                if (returnId) returnId.value = d.id || '';
                var borrowerDisplay = (d.submittedAs === 'student' && d.studentName) ? d.studentName + ' (via ' + d.borrower + ')' : d.borrower;
                setReturnSummary(0, borrowerDisplay);
                setReturnSummary(1, d.equipment + (d.qty && d.qty !== '1' ? ' \u00d7' + d.qty : ''));
                setReturnSummary(2, d.dueLabel);
                if (returnCondition) returnCondition.selectedIndex = 0;
                if (returnNotes) returnNotes.value = '';
            });

            var returnBusy = false;
            returnForm.addEventListener('submit', function (e) {
                e.preventDefault();
                if (returnBusy) return;
                var id = returnId ? returnId.value : '';
                if (!id) {
                    toast('Select a loan to return first.');
                    return;
                }
                var selected = returnCondition && returnCondition.options[returnCondition.selectedIndex];
                if (returnConditionValue) {
                    returnConditionValue.value = selected ? selected.text.split(/\s+/)[0] : 'Good';
                }
                var tr = loanRow(id);
                returnBusy = true;
                btnBusy(returnBtn, 'Recording\u2026');
                rowBusy(tr, true);

                postAjax('equipment-booking/api/manual-return.php', new FormData(returnForm))
                    .then(function (res) {
                        if (res.ok && res.data.status === 'success') {
                            if (typeof psCloseModal === 'function') psCloseModal('ps-return-modal');
                            toast('Manual return recorded.');
                            var row = loanRow(id);
                            if (row) markRowReturned(row, res.data);
                            if (typeof window.psRefreshEquipmentLoans === 'function') window.psRefreshEquipmentLoans(true);
                            afterLoanChange();
                            /* the returned units are back in stock: refresh the Catalog numbers too */
                            if (typeof window.psRefreshInventoryTbody === 'function') window.psRefreshInventoryTbody();
                        } else {
                            toast(res.data.message || 'Could not record the return. Please try again.');
                        }
                    })
                    .catch(function () {
                        toast('Network error. The return may not have been saved, so check the list before trying again.');
                    })
                    .then(function () {
                        returnBusy = false;
                        btnIdle(returnBtn);
                        rowBusy(loanRow(id), false);
                    });
            });
        }

        /* Send Notice: delivers an administrator-authored message to the
           borrower’s PUPSync notification inbox. */
        var noticeModal = document.getElementById('ps-notice-modal');
        var noticeForm = document.getElementById('overdue-notice-form');
        var noticeId = document.getElementById('overdue-notice-request-id');
        var noticePreview = document.getElementById('overdue-notice-preview');
        var noticeBtn = document.getElementById('overdue-notice-send-btn');

        function setNoticeSummary(index, value) {
            var cells = noticeModal ? noticeModal.querySelectorAll('.ps-req-summary .ps-rsv') : [];
            if (cells[index]) cells[index].textContent = value || '\u2014';
        }

        if (noticeModal && noticeForm && noticeBtn) {
            document.addEventListener('click', function (e) {
                var trigger = e.target.closest('#eq-loan-table [data-modal="ps-notice-modal"]');
                if (!trigger) return;
                var tr = trigger.closest('tr.eq-loan-row');
                if (!tr) return;
                var d = tr.dataset;
                var overdueBy = overdueDuration((Date.now() / 1000) - Number(d.dueTs));
                var due = d.dueLabel || d.returnDateDisplay || 'the due date';
                if (noticeId) noticeId.value = d.id || '';
                var noticeBorrowerDisplay = (d.submittedAs === 'student' && d.studentName) ? d.studentName + ' (via ' + d.borrower + ')' : d.borrower;
                setNoticeSummary(0, noticeBorrowerDisplay);
                setNoticeSummary(1, d.equipment + (d.qty && d.qty !== '1' ? ' \u00d7' + d.qty : ''));
                setNoticeSummary(2, overdueBy);

                // Show "notice already sent" warning banner inside the modal
                var histAlert = document.getElementById('overdue-notice-history-alert');
                var histText = document.getElementById('overdue-notice-history-text');
                var nCount = parseInt(d.noticeCount || '0', 10);
                if (histAlert && histText) {
                    if (nCount > 0) {
                        var nLast = d.noticeLast || '';
                        histText.textContent = nCount === 1
                            ? 'A notice was already sent to this borrower on ' + nLast + '. Sending another will deliver a second reminder.'
                            : nCount + ' notices have already been sent to this borrower (last: ' + nLast + '). Sending another will deliver another reminder.';
                        histAlert.style.display = '';
                    } else {
                        histAlert.style.display = 'none';
                        histText.textContent = '';
                    }
                }

                if (noticePreview) {
                    noticePreview.textContent = 'Dear ' + (d.borrower || 'Borrower') + ',\n\n'
                        + 'This is an official overdue-return notice from PUPSync Admin. '
                        + (d.equipment || 'The borrowed equipment') + ' was due on ' + due + ' and is now '
                        + 'overdue by ' + overdueBy + '.\n\n'
                        + 'Please return this equipment to the Admin Office immediately. '
                        + 'Your borrowing access remains blocked until the return is recorded.\n\n'
                        + 'PUPSync Admin';
                }
            });

            var noticeBusy = false;
            noticeForm.addEventListener('submit', function (e) {
                e.preventDefault();
                if (noticeBusy) return;
                if (!noticeId || !noticeId.value) {
                    toast('Select an overdue loan first.');
                    return;
                }
                var id = noticeId.value;
                var tr = loanRow(id);
                noticeBusy = true;
                btnBusy(noticeBtn, 'Sending\u2026');
                rowBusy(tr, true);

                postAjax('equipment-booking/api/send-overdue-notice.php', new FormData(noticeForm))
                    .then(function (res) {
                        var d = res.data;
                        if (res.ok && d.status === 'success') {
                            if (typeof psCloseModal === 'function') psCloseModal('ps-notice-modal');
                            toast(d.message || 'Overdue notice sent to the borrower.');
                            markNoticeSent(d);
                        } else if (d.code === 'already_sent_today') {
                            /* once per faculty per day: another admin (or an earlier click) already noticed them */
                            if (typeof psCloseModal === 'function') psCloseModal('ps-notice-modal');
                            toast(NOTICE_LOCK_TIP, 'warning', 3000);
                            lockFacultyNotices(d.faculty_id, d.unlock_ts);
                        } else {
                            toast(d.message || 'Could not send the overdue notice. Please try again.');
                        }
                    })
                    .catch(function () {
                        toast('Network error. Please try again.');
                    })
                    .then(function () {
                        noticeBusy = false;
                        btnIdle(noticeBtn);
                        rowBusy(loanRow(id), false);
                    });
            });
        }

        /* ── Manual Claim ──────────────────────────────────────────────────
           Lets an admin record an equipment handover without the borrower's
           QR code. Shown as a small "Manual" button on every pickup-tab row. */
        var mcModal = document.getElementById('ps-manual-claim-modal');
        var mcReqId = document.getElementById('manual-claim-request-id');
        var mcAlert = document.getElementById('ps-manual-claim-alert');
        var mcBorrower = document.getElementById('mc-borrower');
        var mcEquipment = document.getElementById('mc-equipment');
        var mcDue = document.getElementById('mc-due');
        var mcQtyInp = document.getElementById('mc-qty');
        var mcQtyOf = document.getElementById('mc-qty-of');
        var mcWrap = document.getElementById('mc-withheld-wrap');
        var mcCondSel = document.getElementById('mc-withheld-cond');
        var mcReasonWrap = document.getElementById('mc-reason-wrap');
        var mcReasonInp = document.getElementById('mc-reason');
        var mcConfirm = document.getElementById('manual-claim-confirm-btn');
        var mcMaxQty = 1;
        var mcCurrentId = '';

        function mcUpdateUI() {
            if (!mcQtyInp) return;
            var give = Math.max(0, Math.min(mcMaxQty, parseInt(mcQtyInp.value, 10) || 0));
            var keep = mcMaxQty - give;
            mcQtyInp.value = give;
            if (mcWrap) mcWrap.style.display = keep > 0 ? '' : 'none';
            if (mcReasonWrap) {
                var cond = mcCondSel ? mcCondSel.value : 'Good';
                mcReasonWrap.style.display = (keep > 0 && cond === 'Good') ? '' : 'none';
            }
        }

        if (mcModal) {
            // Open: populate from the clicked row
            document.addEventListener('click', function (e) {
                var trigger = e.target.closest('#eq-loan-table [data-modal="ps-manual-claim-modal"]');
                if (!trigger) return;
                var tr = trigger.closest('tr.eq-loan-row');
                if (!tr) return;
                var d = tr.dataset;
                if (mcReqId) mcReqId.value = d.id || '';
                mcMaxQty = Math.max(1, parseInt(d.qty, 10) || 1);
                mcCurrentId = d.id || '';   // closure-level backup
                if (mcBorrower) mcBorrower.textContent = d.borrower || '—';
                if (mcEquipment) mcEquipment.textContent = d.equipment + (mcMaxQty > 1 ? ' \u00d7' + mcMaxQty : '');
                if (mcDue) mcDue.textContent = d.dueLabel || '—';
                if (mcQtyInp) { mcQtyInp.max = mcMaxQty; mcQtyInp.value = mcMaxQty; }
                if (mcQtyOf) mcQtyOf.textContent = 'of ' + mcMaxQty;
                if (mcCondSel) mcCondSel.selectedIndex = 0;
                if (mcReasonInp) mcReasonInp.value = '';
                if (mcAlert) { mcAlert.style.display = 'none'; mcAlert.textContent = ''; }
                if (mcConfirm) { mcConfirm.disabled = false; mcConfirm.innerHTML = '<span class="material-symbols-outlined">check</span> Record Handover'; }
                mcUpdateUI();
            });

            // +/- buttons
            document.getElementById('mc-qty-dec') && document.getElementById('mc-qty-dec').addEventListener('click', function () {
                if (!mcQtyInp) return;
                mcQtyInp.value = Math.max(0, (parseInt(mcQtyInp.value, 10) || 0) - 1);
                mcUpdateUI();
            });
            document.getElementById('mc-qty-inc') && document.getElementById('mc-qty-inc').addEventListener('click', function () {
                if (!mcQtyInp) return;
                mcQtyInp.value = Math.min(mcMaxQty, (parseInt(mcQtyInp.value, 10) || 0) + 1);
                mcUpdateUI();
            });
            if (mcQtyInp) mcQtyInp.addEventListener('input', mcUpdateUI);
            if (mcCondSel) mcCondSel.addEventListener('change', mcUpdateUI);

            // Submit
            if (mcConfirm) {
                mcConfirm.addEventListener('click', function () {
                    var id = (mcReqId && mcReqId.value) ? mcReqId.value : mcCurrentId;
                    if (!id) { if (typeof window.showToast === 'function') window.showToast('No loan selected.'); return; }
                    var give = Math.max(0, Math.min(mcMaxQty, parseInt(mcQtyInp ? mcQtyInp.value : '1', 10) || 0));
                    var keep = mcMaxQty - give;
                    var cond = mcCondSel ? mcCondSel.value : 'Good';
                    var reason = mcReasonInp ? mcReasonInp.value.trim() : '';
                    if (keep > 0 && cond === 'Good' && reason === '') {
                        if (mcAlert) { mcAlert.textContent = 'Please explain why units in good condition are being withheld.'; mcAlert.style.display = ''; mcAlert.style.background = '#fef3c7'; mcAlert.style.color = '#92400e'; }
                        return;
                    }
                    mcConfirm.disabled = true;
                    mcConfirm.textContent = 'Recording\u2026';
                    if (mcAlert) mcAlert.style.display = 'none';
                    var body = new URLSearchParams();
                    body.set('csrf_token', (document.querySelector('input[name="csrf_token"]') || {}).value || '');
                    body.set('request_id', id);
                    body.set('give_qty', give);
                    body.set('withheld_cond', cond);
                    body.set('withheld_reason', reason);
                    fetch('equipment-booking/api/manual-claim.php', { method: 'POST', body: body, credentials: 'same-origin' })
                        .then(function (r) { return r.json(); })
                        .then(function (j) {
                            if (j.status === 'success') {
                                if (typeof psCloseModal === 'function') psCloseModal('ps-manual-claim-modal');
                                if (typeof window.showToast === 'function') window.showToast('\u2705 ' + j.message);
                                // Move the row to On Loan: update its state and refresh the table
                                var table2 = document.getElementById('eq-loan-table');
                                var row = table2 ? table2.querySelector('tr.eq-loan-row[data-id="' + id + '"]') : null;
                                if (row) {
                                    if (give > 0) {
                                        row.className = row.className.replace(/\bis-\S+/g, '').trim() + ' is-ok';
                                        row.dataset.loanState = 'ok';
                                        row.dataset.status = 'On Loan';
                                        var actionCell = row.querySelector('td:last-child > div');
                                        if (actionCell) actionCell.innerHTML = '<button type="button" class="ps-btn ps-btn--ghost ps-btn--sm" data-action="ps-open-modal" data-modal="ps-return-modal"><span class="material-symbols-outlined">assignment_return</span> Return</button>';
                                    } else {
                                        // 0 units → row is declined, remove it from the live list
                                        if (row.parentNode) row.parentNode.removeChild(row);
                                    }
                                    window.psRefreshEquipmentLoans && window.psRefreshEquipmentLoans();
                                }
                            } else {
                                if (mcAlert) { mcAlert.textContent = j.message || 'Could not record the handover.'; mcAlert.style.display = ''; mcAlert.style.background = '#fee2e2'; mcAlert.style.color = '#991b1b'; }
                                if (mcConfirm) { mcConfirm.disabled = false; mcConfirm.innerHTML = '<span class="material-symbols-outlined">check</span> Record Handover'; }
                            }
                        })
                        .catch(function () {
                            if (mcAlert) { mcAlert.textContent = 'Network error. Please try again.'; mcAlert.style.display = ''; }
                            if (mcConfirm) { mcConfirm.disabled = false; mcConfirm.innerHTML = '<span class="material-symbols-outlined">check</span> Record Handover'; }
                        });
                });
            }
        }

        syncSortDir();
        window.psRefreshEquipmentLoans();
        try {
            if (sessionStorage.getItem('openManualReturnLoanTab') === '1' || sessionStorage.getItem('openOverdueLoanTab') === '1') {
                sessionStorage.removeItem('openManualReturnLoanTab');
                sessionStorage.removeItem('openOverdueLoanTab');
                var onLoanTab = document.querySelector('#eqTabs .rq-filter-chip[data-eq-panel="eq-onloan"]');
                if (onLoanTab) onLoanTab.click();
                var overdueTab = tabBar ? tabBar.querySelector('[data-loan-filter="overdue"]') : null;
                if (overdueTab) overdueTab.click();
            }
        } catch (_) { }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install);
    else install();
})();

/* ================================================================
   EQUIPMENT › ON LOAN › "Delete All"  (Super Admin only)
   1) the button opens a dialog; the server counts what is in the list
      (equipment-booking/api/delete-all-loans.php, dry_run=1) and the dialog
      lists exactly that
   2) the Super Admin types their own password and confirms
   3) the same endpoint re-checks role + password, puts back the stock of
      loans still out, deletes every record, then the page reloads on the
      On Loan tab. The password is wiped from the field as soon as it is sent
      or the dialog closes.
   ================================================================ */
(function () {
    'use strict';

    function $(id) { return document.getElementById(id); }
    function csrfToken() {
        var el = document.querySelector('input[name="csrf_token"]');
        return el ? el.value : '';
    }
    function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

    function init() {
        var btn = $('eq-loan-wipe-btn');
        var modal = $('eq-loan-wipe-modal');
        if (!btn || !modal) return;   // not a Super Admin

        var summary = $('eq-loan-wipe-summary');
        var note = $('eq-loan-wipe-note');
        var pw = $('eq-loan-wipe-pw');
        var toggle = $('eq-loan-wipe-pw-toggle');
        var errBox = $('eq-loan-wipe-error');
        var okBtn = $('eq-loan-wipe-confirm');
        var okHtml = okBtn.innerHTML;

        var counted = false;      // the server has told us there is something to delete
        var busy = false;
        var leaving = false;      // success: the page is about to reload
        var loadSeq = 0;          // ignores a late "count" reply after the dialog was closed/reopened

        function isOpen() { return modal.classList.contains('ps-modal-open'); }
        function closeModal() { modal.classList.remove('ps-modal-open'); }
        function setError(msg) { errBox.textContent = msg; errBox.classList.remove('hidden'); }
        function clearError() { errBox.textContent = ''; errBox.classList.add('hidden'); }

        function resetForm() {
            pw.value = '';
            pw.type = 'password';
            toggle.querySelector('.material-symbols-outlined').textContent = 'visibility';
            clearError();
            note.textContent = '';
            note.classList.add('hidden');
            counted = false;
            busy = false;
            okBtn.disabled = true;
            okBtn.innerHTML = okHtml;
        }

        function line(text, num, cls) {
            var li = document.createElement('li');
            if (cls) li.className = cls;
            var a = document.createElement('span');
            a.textContent = text;
            var b = document.createElement('span');
            b.className = 'eq-wipe-num';
            b.textContent = String(num);
            li.appendChild(a);
            li.appendChild(b);
            return li;
        }

        function renderCounts(c) {
            summary.textContent = '';
            if (!c || !c.total) {
                var li = document.createElement('li');
                li.className = 'eq-wipe-loading';
                li.textContent = 'The loan list is already empty — there is nothing to delete.';
                summary.appendChild(li);
                counted = false;
                okBtn.disabled = true;
                return;
            }
            if (c.waiting) summary.appendChild(line('Pending requests (waiting for review)', c.waiting));
            if (c.scheduled) summary.appendChild(line('Scheduled (later-date) bookings', c.scheduled));
            if (c.out) summary.appendChild(line('Loans currently out (active or overdue)', c.out));
            if (c.returned) summary.appendChild(line('Returned loans (history)', c.returned));
            summary.appendChild(line('Total records to delete', c.total, 'is-total'));

            if (c.restore_units > 0) {
                note.textContent = plural(c.restore_units, 'unit', 'units') +
                    ' of equipment that are still out will be added back to the Catalog stock.';
                note.classList.remove('hidden');
            }
            counted = true;
            okBtn.disabled = false;
        }

        function open() {
            resetForm();
            summary.textContent = '';
            var loading = document.createElement('li');
            loading.className = 'eq-wipe-loading';
            loading.textContent = 'Counting records…';
            summary.appendChild(loading);
            modal.classList.add('ps-modal-open');

            var seq = ++loadSeq;
            fetch('equipment-booking/api/delete-all-loans.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ csrf_token: csrfToken(), dry_run: '1' }).toString()
            })
                .then(function (res) {
                    return res.json().catch(function () { return { status: 'error', message: 'Unexpected response from the server.' }; });
                })
                .then(function (data) {
                    if (seq !== loadSeq || !isOpen()) return;
                    if (data && data.status === 'success' && data.counts) {
                        renderCounts(data.counts);
                    } else {
                        summary.textContent = '';
                        setError((data && data.message) || 'Could not count the loan records. Please try again.');
                    }
                })
                .catch(function () {
                    if (seq !== loadSeq || !isOpen()) return;
                    summary.textContent = '';
                    setError('Network error. Please try again.');
                });

            setTimeout(function () { pw.focus(); }, 50);
        }

        function confirm() {
            if (busy || !counted) return;
            var pass = pw.value;
            if (pass === '') { setError('Enter your password to continue.'); pw.focus(); return; }

            busy = true;
            okBtn.disabled = true;
            okBtn.innerHTML = '<span class="material-symbols-outlined" style="animation:spin 0.8s linear infinite">progress_activity</span> Deleting…';
            clearError();

            fetch('equipment-booking/api/delete-all-loans.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ csrf_token: csrfToken(), current_password: pass }).toString()
            })
                .then(function (res) {
                    return res.json().catch(function () { return { status: 'error', message: 'Unexpected response from the server. Please try again.' }; });
                })
                .then(function (data) {
                    if (data && data.status === 'success') {
                        leaving = true;
                        pw.value = '';                // wipe the password straight away
                        closeModal();
                        try { sessionStorage.setItem('openLoanListTab', '1'); } catch (_) { }
                        // Reload so the table, tab counts, stock and dashboard figures all come from the server.
                        window.location.href = window.location.pathname + '?view=inventory&loans_cleared=1#tab-inventory';
                        return;
                    }
                    setError((data && data.message) || 'Could not delete the loan list. Please try again.');
                    if (data && data.code === 'bad_password') { pw.value = ''; pw.focus(); }
                })
                .catch(function () {
                    setError('Network error. Nothing was deleted. Please try again.');
                })
                .finally(function () {
                    if (leaving) return;
                    busy = false;
                    okBtn.innerHTML = okHtml;
                    okBtn.disabled = !counted;
                });
        }

        btn.addEventListener('click', open);
        okBtn.addEventListener('click', confirm);
        [$('eq-loan-wipe-close'), $('eq-loan-wipe-cancel')].forEach(function (el) {
            if (el) el.addEventListener('click', closeModal);
        });
        pw.addEventListener('input', clearError);
        pw.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { e.preventDefault(); okBtn.click(); }
        });
        toggle.addEventListener('click', function () {
            var hidden = pw.type === 'password';
            pw.type = hidden ? 'text' : 'password';
            toggle.querySelector('.material-symbols-outlined').textContent = hidden ? 'visibility_off' : 'visibility';
        });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && isOpen() && !busy) closeModal();
        });

        // However the dialog gets closed (buttons, Esc, backdrop click) nothing stays in the field.
        new MutationObserver(function () {
            if (!isOpen()) { loadSeq++; pw.value = ''; pw.type = 'password'; }
        }).observe(modal, { attributes: true, attributeFilter: ['class'] });

        // After the reload, land back on the On Loan tab.
        try {
            if (sessionStorage.getItem('openLoanListTab') === '1') {
                sessionStorage.removeItem('openLoanListTab');
                setTimeout(function () {
                    if (typeof window.psOpenEquipmentTab === 'function') window.psOpenEquipmentTab('eq-onloan');
                }, 0);
            }
        } catch (_) { }
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    /* ── Admin inventory form: filter category options by selected campus ── */
    (function () {
        var campusSel = document.getElementById('inv-campus');
        var categorySel = document.getElementById('inv-category');
        if (!campusSel || !categorySel) return;

        function syncCategoryOptions() {
            var cid = campusSel.value;
            var firstVisible = null;
            Array.from(categorySel.querySelectorAll('optgroup')).forEach(function (grp) {
                var show = !cid || String(grp.dataset.campusId) === cid;
                grp.hidden = !show;
                if (show && !firstVisible) firstVisible = grp.querySelector('option');
            });
            // If current selection belongs to a hidden group, reset
            var selected = categorySel.querySelector('option:checked');
            if (selected && selected.value && selected.dataset.campusId && String(selected.dataset.campusId) !== cid) {
                categorySel.value = '';
            }
        }

        campusSel.addEventListener('change', syncCategoryOptions);
        syncCategoryOptions(); // run once on page load for the edit form
        window._syncCategoryOptions = syncCategoryOptions; // expose for post-sync rebuild
    }());

    // ── Live sync poller (always active — not gated on the Settings tab) ────────
    // Checks every 5 s whether the Google Sheet changed; if yes, runs sync and
    // swaps the inventory tbody in-place without a page reload.
    (function startLiveSync() {
        var syncing = false;
        var syncToastInterval = 3 * 60 * 1000;
        var lastSyncToastAt = 0;
        try { lastSyncToastAt = Number(localStorage.getItem('adm_inventorySyncToastAt')) || 0; } catch (e) { }

        var csrfTokenForSync = (function () {
            var m = document.querySelector('meta[name="csrf-token"]');
            if (m) return m.content;
            var i = document.querySelector('input[name="csrf_token"]');
            return i ? i.value : '';
        }());

        function refreshInventoryTable() {
            fetch('admin-dashboard.php?fragment=inventory-tbody', {
                credentials: 'same-origin',
                cache: 'no-store'
            })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (frag) {
                    if (!frag || frag.status !== 'success') return;
                    var tbody = document.getElementById('inventory-body');
                    if (tbody) {
                        tbody.innerHTML = frag.active_html;
                        if (typeof window._setupInventoryListFn === 'function') {
                            window._setupInventoryListFn();
                        }
                    }
                })
                .catch(function () { });
        }

        function poll() {
            if (syncing) return;
            fetch('equipment-booking/api/check-sheet-modified.php', {
                credentials: 'same-origin',
                cache: 'no-store'
            })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (d) {
                    if (!d || !d.changed) return;
                    syncing = true;
                    var fd = new FormData();
                    fd.append('csrf_token', csrfTokenForSync);
                    fetch('equipment-booking/api/sync-inventory.php', {
                        method: 'POST',
                        credentials: 'same-origin',
                        body: fd
                    })
                        .then(function (r) { return r.json(); })
                        .then(function (syncData) {
                            syncing = false;
                            if (!syncData || syncData.status !== 'success') return;
                            var s = syncData.summary;
                            // Always refresh the table when the sheet was detected as changed —
                            // even if added/updated/archived are all 0 (Google export cache may
                            // lag behind Ctrl+Z / Ctrl+Y for a cycle or two, but the DB is still
                            // re-read fresh so the next render will reflect the true state).
                            refreshInventoryTable();
                            var parts = [];
                            if (s.added > 0) parts.push(s.added + ' added');
                            if (s.updated > 0) parts.push(s.updated + ' updated');
                            if (s.archived > 0) parts.push(s.archived + ' archived');
                            var now = Date.now();
                            if (parts.length > 0 && now - lastSyncToastAt >= syncToastInterval
                                && typeof window.showToast === 'function') {
                                lastSyncToastAt = now;
                                try { localStorage.setItem('adm_inventorySyncToastAt', String(now)); } catch (e) { }
                                window.showToast('Inventory synced: ' + parts.join(', ') + '.', 'success');
                            }
                        })
                        .catch(function () { syncing = false; });
                })
                .catch(function () { });
        }

        setInterval(poll, 5000);
        setTimeout(poll, 2000);
    }());

})();