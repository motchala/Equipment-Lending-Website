/* ================================================================
   PUPSYNC — FACILITIES TAB  (fcty-facilities.js)
   Browse Facilities:  Buildings A · B · C → Rooms → Room dialog
                                                     → Reserve / Report

   Companion to fcty-facilities.php + fcty-facilities.css.
   Data:  room-reservation/api/get-facilities.php      (building tree)
          room-reservation/api/get-room-schedule.php   (week schedule)
          room-reservation/api/poll-room-status.php    (live status)
          room-reservation/api/check-room-availability.php
          room-reservation/api/submit-faculty-reserve.php
          room-reservation/api/submit-room-issue.php
   Icons: Material Symbols Outlined only.
================================================================ */
(function () {
    'use strict';

    /* ── Display names ──────────────────────────────────────────
       The three PUP buildings, in display order. Names are applied
       here (UI only) so the database and admin side stay untouched. */
    var BUILDING_LABELS = {
        'main-building-a': 'Building A (Old)',
        'main-building-b': 'Building B (New)',
        'cite-main': 'Building C (CITE)'
    };
    var BUILDING_ORDER = ['main-building-a', 'main-building-b', 'cite-main'];

    /* ── State ──────────────────────────────────────────────── */
    var BUILDING_LIST = [];    /* ordered building entries                      */
    var BUILDINGS = {};        /* building key → entry                          */
    var ROOM_INDEX = {};       /* room_id → room object (live-updated)          */
    var LIVE_STATUS = {};      /* room_id → latest polled status (incl. Booked) */

    var activeBuildingId = null;
    var activeFloorIdx = 0;
    var onlyFree = true;
    var currentRoom = null;    /* { room, name, location } for the open dialog  */

    var loaded = false;
    var loading = false;
    var pollTimer = null;
    var POLL_MS = 30000;

    var SCHOOL_START_MIN = 7 * 60;             /* reservation hours: defaults; setRoomRules() applies */
    var SCHOOL_END_MIN = 20 * 60;              /* Settings → Arbitration → Room schedule              */
    var DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    var DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    var WEEK_ORDER = [1, 2, 3, 4, 5, 6];      /* the days rooms can be reserved, Mon → Sun (default Mon → Sat) */
    var OPEN_DOW = [1, 2, 3, 4, 5, 6];        /* the same days as getDay() numbers (Sunday = 0)               */
    var MAX_RES_MIN = 13 * 60;                /* longest single reservation                                    */
    var TL_START_MIN = 7 * 60;                 /* schedule timelines: 7 AM (classes start then) ... */
    var TL_END_MIN = 20 * 60;                  /* … 8 PM                        */
    var TL_TICKS = [[7, '7 AM', 0], [10, '10 AM', 1], [13, '1 PM', 0], [16, '4 PM', 1], [20, '8 PM', 0]];   /* [hour, label, minor] */

    var STATUS_UI = {
        'Available': { cls: 'status-available', text: 'Available' },
        'Booked': { cls: 'status-booked', text: 'In use' },
        /* The two "can't reserve" states look different on purpose:
           Maintenance (yellow)  = a normal room that is temporarily down; it comes back.
           Not bookable (gray)   = restricted to admin / staff; faculty never reserve it.
           Both stay visible, neither can be reserved. icon + note make the difference clear
           without relying on colour alone. */
        'Maintenance': { cls: 'status-maintenance', text: 'Maintenance', icon: 'construction', note: 'Temporarily unavailable' },
        'Not Bookable': { cls: 'status-static', text: 'Not bookable', icon: 'block', note: 'Admin / staff only' }
    };

    var PURPOSES = ['Lecture', 'Lab session', 'Meeting', 'Exam', 'Seminar'];

    var ISSUE_TYPES = ['Air conditioning', 'Projector / AV', 'Furniture', 'Lighting', 'Cleanliness', 'Other'];

    /* ── DOM refs (resolved in init) ────────────────────────── */
    var $ = function (id) { return document.getElementById(id); };
    var buildingsView, roomsView, panelsEl, floorTabs, roomGrid, switcherEl;
    var roomOverlay, formOverlay;

    /* ── Helpers ────────────────────────────────────────────── */
    function esc(str) {
        return String(str === null || str === undefined ? '' : str)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function decodeHtml(str) {
        var t = document.createElement('textarea');
        t.innerHTML = str;
        return t.value;
    }

    function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }

    /* Weekly classes (the imported Rooms Assigned list) come from get-room-schedule.php with kind: 'class'.
       They repeat every week and block the room exactly like an approved reservation. */
    function isClass(s) { return !!s && s.kind === 'class'; }
    /* 'COMP 017 · DIT 3-1 (Lecture) — Jane Doe' -> 'COMP 017 · DIT 3-1 (Lecture)': what the class is, not who teaches it */
    function classTitle(s) { return decodeHtml(String(s.label || '')).split(' \u2014 ')[0] || 'a class'; }
    /* What is still OPEN in a day: the gaps (at least 30 min) between everything that blocks the room.
       list = the day's classes + reservations, from/to in minutes. Returns [[startMin, endMin], ...]. */
    function freeWindows(list, from, to) {
        var out = [], cursor = from;
        sortByStart(list).forEach(function (b) {
            var s = timeToMin(b.start), e = timeToMin(b.end);
            if (e <= cursor) return;
            if (s > cursor && s - cursor >= 30) out.push([cursor, Math.min(s, to)]);
            cursor = Math.max(cursor, e);
        });
        if (to - cursor >= 30) out.push([cursor, to]);
        return out.filter(function (w) { return w[1] > w[0]; });
    }

    var DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    /* '8 AM' / '12 PM' for an hour, '8-11 AM' / '11 AM-2 PM' for a block */
    function hourLabel(h) { return (h % 12 === 0 ? 12 : h % 12) + (h >= 12 ? ' PM' : ' AM'); }
    function clockShort(m) { var h = Math.floor(m / 60), mm = m % 60; return (h % 12 === 0 ? 12 : h % 12) + (mm ? ':' + pad(mm) : ''); }
    function rangeShort(start, end) {
        var a = timeToMin(start), b = timeToMin(end), ap = a >= 720 ? 'PM' : 'AM', bp = b >= 720 ? 'PM' : 'AM';
        return clockShort(a) + (ap !== bp ? ' ' + ap : '') + '\u2013' + clockShort(b) + ' ' + bp;
    }

    function apiBase() {
        var p = window.location.pathname;
        return p.substring(0, p.lastIndexOf('/') + 1);
    }

    function csrf() {
        var m = document.querySelector('meta[name="csrf-token"]');
        return m ? m.getAttribute('content') : '';
    }

    function icon(name) {
        return '<span class="material-symbols-outlined" aria-hidden="true">' + name + '</span>';
    }

    /* Date-only values use a local calendar anchor constructed from Manila's wall clock. */
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    // Manila's fixed UTC+08 clock; the date object is only a local calendar anchor.
    function manilaNow() {
        var shifted = new Date(Date.now() + 8 * 60 * 60 * 1000);
        return {
            date: new Date(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), 12),
            minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
        };
    }
    function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
    function parseYmd(s) { var p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
    function addDays(d, n) { var x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; }
    function mondayOf(d) { return addDays(d, -((d.getDay() + 6) % 7)); }
    function longDate(d) { return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }); }
    function isClosedDay(d) { return OPEN_DOW.indexOf(d.getDay()) === -1; }
    /* "Sundays" / "Saturdays and Sundays": the days rooms are closed on */
    function closedDaysText() {
        var names = [];
        [1, 2, 3, 4, 5, 6, 0].forEach(function (n) { if (OPEN_DOW.indexOf(n) === -1) names.push(DAY_NAMES[n] + 's'); });
        return names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : (names[0] || '');
    }
    /* Reservation hours, open days and the longest reservation: Settings → Arbitration → Room schedule */
    function setRoomRules(r) {
        if (!r || !r.dayStart) return;
        SCHOOL_START_MIN = timeToMin(r.dayStart);
        SCHOOL_END_MIN = timeToMin(r.dayEnd);
        var dows = (r.openDays || []).map(function (n) { return n % 7; });   /* ISO 7 (Sunday) → 0 */
        if (dows.length) {
            OPEN_DOW = dows;
            WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0].filter(function (n) { return dows.indexOf(n) !== -1; });
        }
        MAX_RES_MIN = Math.max(60, (+r.maxHours || 13) * 60);
        TL_START_MIN = Math.min(7 * 60, SCHOOL_START_MIN);   /* the schedule also lists classes, which start at 7 AM */
        TL_END_MIN = Math.max(20 * 60, SCHOOL_END_MIN);
        if (schedule) renderSchedule();
    }
    var rulesRequested = false;
    function loadRoomRules() {
        if (rulesRequested) return;
        rulesRequested = true;
        fetch(apiBase() + 'room-reservation/api/get-room-quota.php', { credentials: 'same-origin' })
            .then(function (r) { return r.json(); })
            .then(function (q) { if (q && q.rules) setRoomRules(q.rules); })
            .catch(function () { rulesRequested = false; /* the server enforces the rules anyway */ });
    }
    /* tick labels under the reservation timeline: the opening hour, every third hour after it, and the closing hour */
    function formTicks() {
        var a = Math.ceil(SCHOOL_START_MIN / 60), b = Math.floor(SCHOOL_END_MIN / 60), t = [[a, hourLabel(a)]];
        for (var h = a + 3; h < b - 1; h += 3) t.push([h, hourLabel(h)]);
        t.push([b, hourLabel(b)]);
        return t;
    }
    function nextOpenDay(d) { while (isClosedDay(d)) d = addDays(d, 1); return d; }
    /* Monday of the week the schedule shows. Sunday is closed, so on a Sunday the
       overview rolls on to the coming week instead of listing a week that is over. */
    function scheduleMonday(d) { return mondayOf(isClosedDay(d) ? addDays(d, 1) : d); }

    function timeToMin(t) {
        var p = String(t).split(':');
        return parseInt(p[0], 10) * 60 + parseInt(p[1], 10);
    }

    function minToHHMM(m) { return pad(Math.floor(m / 60)) + ':' + pad(m % 60); }

    function minToLabel(mins) {
        var h = Math.floor(mins / 60), m = mins % 60;
        var h12 = h % 12 === 0 ? 12 : h % 12;
        return h12 + ':' + pad(m) + ' ' + (h >= 12 ? 'PM' : 'AM');
    }

    function timeRange(start, end) {
        return minToLabel(timeToMin(start)) + ' \u2013 ' + minToLabel(timeToMin(end));
    }

    function durLabel(mins) {
        var h = Math.floor(mins / 60), m = mins % 60;
        if (!h) return m + ' min';
        return h + (h === 1 ? ' hour' : ' hours') + (m ? ' ' + m + ' min' : '');
    }

    function sortByStart(list) {
        return (list || []).slice().sort(function (a, b) {
            return timeToMin(a.start) - timeToMin(b.start);
        });
    }

    function uiFor(status) { return STATUS_UI[status] || STATUS_UI.Available; }
    function displayStatus(room) { return LIVE_STATUS[room.room_id] || room.status; }

    function freeCount(b) {
        var n = 0;
        b.floors.forEach(function (f) {
            f.rooms.forEach(function (r) { if (displayStatus(r) === 'Available') n++; });
        });
        return n;
    }

    /* ══════════════════════════════════════════════════════════
       DATA LOADING
    ══════════════════════════════════════════════════════════ */
    function loadFacilities(done) {
        var xhr = new XMLHttpRequest();
        xhr.open('GET', 'room-reservation/api/get-facilities.php', true);
        xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== 4) return;
            if (xhr.status !== 200) { done(false); return; }
            try {
                ingest(JSON.parse(xhr.responseText));
                done(true);
            } catch (e) {
                console.error('[PUPSync Facilities] parse error', e);
                done(false);
            }
        };
        xhr.send();
    }

    /* Flatten campuses → one ordered list of buildings */
    function ingest(campuses) {
        BUILDING_LIST = []; BUILDINGS = {}; ROOM_INDEX = {}; LIVE_STATUS = {};
        var seq = 0;
        campuses.forEach(function (c) {
            c.buildings.forEach(function (b) {
                var rooms = 0;
                b.floor_data.forEach(function (f) {
                    f.rooms.forEach(function (r) {
                        r._building_id = b.id; // attach building key so openRoom can navigate
                        ROOM_INDEX[r.room_id] = r;
                        rooms++;
                    });
                });

                var name = BUILDING_LABELS[b.id] || b.name;
                var m = /^(.*?)\s*\((.+)\)\s*$/.exec(name);
                var base = m ? m[1] : name;
                var letter = (/Building\s+([A-Za-z])/.exec(base) || [null, base.charAt(0)])[1].toUpperCase();
                var rank = BUILDING_ORDER.indexOf(b.id);

                var entry = {
                    id: b.id, name: name, base: base, tag: m ? m[2] : '', letter: letter,
                    image: b.image, rooms: rooms, floors: b.floor_data,
                    _rank: rank === -1 ? 100 + (seq++) : rank
                };
                BUILDING_LIST.push(entry);
                BUILDINGS[b.id] = entry;
            });
        });
        BUILDING_LIST.sort(function (a, b) { return a._rank - b._rank; });
    }

    function start() {
        loadRoomRules();
        onlyFree = true;
        var onlyFreeToggle = $('fcty-only-free');
        if (onlyFreeToggle) onlyFreeToggle.checked = true;
        if (loaded) {
            if (activeBuildingId && roomsView.style.display !== 'none') renderFloor(activeFloorIdx);
            startPolling();
            return;
        }
        if (loading) return;
        loading = true;
        var err = $('fcty-load-error');
        if (err) err.hidden = true;
        loadFacilities(function (ok) {
            loading = false;
            if (!ok) {
                panelsEl.innerHTML = '';
                if (err) err.hidden = false;
                return;
            }
            loaded = true;
            renderPanels();
            startPolling();
        });
    }

    /* ══════════════════════════════════════════════════════════
       STEP 1 — THREE BUILDING PANELS
    ══════════════════════════════════════════════════════════ */
    function panelHTML(b) {
        var free = freeCount(b);
        return '<button type="button" class="fcty-panel" data-building-id="' + esc(b.id) + '" ' +
            'aria-label="' + esc(b.name) + ', ' + plural(b.rooms, 'room') + '">' +
            (b.image ? '<img class="fcty-panel-img" src="' + esc(b.image) + '" alt="">' : '') +
            '<span class="fcty-panel-shade"></span>' +
            '<span class="fcty-panel-letter" aria-hidden="true">' + esc(b.letter) + '</span>' +
            '<span class="fcty-panel-live"><span class="fcty-dot"></span><span data-live-count>' + free + ' free now</span></span>' +
            '<span class="fcty-panel-info">' +
            '<span class="fcty-panel-name"><span class="fcty-panel-name-text">' + esc(b.base) + '</span>' + (b.tag ? '<em class="fcty-tag">' + esc(b.tag) + '</em>' : '') + '</span>' +
            '<span class="fcty-panel-meta">' + plural(b.rooms, 'room') + ' \u00b7 ' + plural(b.floors.length, 'floor') + '</span>' +
            '<span class="fcty-panel-reveal"><span class="fcty-panel-floors">' +
            b.floors.map(function (f) { return '<span>' + esc(f.label) + '</span>'; }).join('') +
            '</span></span>' +
            '</span>' +
            '<span class="fcty-go" aria-hidden="true">' + icon('arrow_forward') + '</span>' +
            '</button>';
    }

    function renderPanels() {
        if (!BUILDING_LIST.length) {
            panelsEl.innerHTML = '<div class="fcty-empty" style="flex:1">' + icon('construction') +
                '<strong>No buildings yet</strong><span>Facilities are still being set up.</span></div>';
            $('fcty-landing-summary').textContent = '';
            return;
        }
        panelsEl.innerHTML = BUILDING_LIST.map(panelHTML).join('');
        panelsEl.querySelectorAll('img.fcty-panel-img').forEach(function (img) {
            img.addEventListener('error', function () { img.remove(); });
        });
        updateLiveCounts();
    }

    function updateLiveCounts() {
        var total = 0;
        BUILDING_LIST.forEach(function (b) {
            var n = freeCount(b);
            total += n;
            var el = panelsEl.querySelector('[data-building-id="' + b.id + '"] [data-live-count]');
            if (el) el.textContent = n + ' free now';
        });
        if (BUILDING_LIST.length) {
            $('fcty-landing-summary').textContent = plural(total, 'room') + ' free now';
        }
        if (activeBuildingId && roomsView.style.display !== 'none') renderHeroSummary();
    }

    function hideAllViews() {
        buildingsView.style.display = 'none';
        roomsView.style.display = 'none';
    }

    function showBuildingsView() {
        hideAllViews();
        buildingsView.style.display = '';
        activeBuildingId = null;
    }

    /* ══════════════════════════════════════════════════════════
       STEP 2 — ROOMS
    ══════════════════════════════════════════════════════════ */
    function roomCardHTML(room) {
        var shown = displayStatus(room);
        var ui = uiFor(shown);
        var locked = shown === 'Not Bookable';
        return '<button type="button" class="fcty-room ' + ui.cls + '" data-room-id="' + room.room_id + '"' +
            (locked ? ' disabled aria-disabled="true"' : '') +
            (ui.note ? ' title="' + esc(ui.note) + '"' : '') + '>' +
            '<span class="fcty-room-name">' + esc(room.name) + '</span>' +
            '<span class="fcty-room-foot">' + roomFootHTML(ui) + '</span></button>';
    }

    /* The chip (+ short note for the two unavailable states) at the bottom of a room tile.
       Shared by the first render and by the live status poll so both always match. */
    function roomFootHTML(ui) {
        return '<span class="fcty-room-status">' +
            (ui.icon ? icon(ui.icon) : '<span class="fcty-dot"></span>') +
            '<span class="fcty-room-status-text">' + ui.text + '</span></span>' +
            (ui.note ? '<span class="fcty-room-note">' + esc(ui.note) + '</span>' : '');
    }

    function renderFloor(idx) {
        var b = BUILDINGS[activeBuildingId];
        if (!b) return;
        activeFloorIdx = idx;

        floorTabs.querySelectorAll('.fcty-floor-tab').forEach(function (tab, i) {
            tab.setAttribute('aria-selected', i === idx ? 'true' : 'false');
            tab.tabIndex = i === idx ? 0 : -1;
        });

        var floor = b.floors[idx];
        var rooms = floor ? floor.rooms.filter(function (r) {
            return !onlyFree || displayStatus(r) === 'Available';
        }) : [];

        if (rooms.length) {
            roomGrid.innerHTML = rooms.map(roomCardHTML).join('');
        } else {
            roomGrid.innerHTML = '<div class="fcty-empty">' + icon('meeting_room') +
                '<strong>' + (onlyFree ? 'Nothing available on this floor' : 'No rooms on this floor') + '</strong>' +
                (onlyFree ? '<span>Try another floor or turn off the filter.</span>' : '') + '</div>';
        }
    }

    function renderHeroSummary() {
        var b = BUILDINGS[activeBuildingId];
        if (!b) return;
        $('fcty-rooms-summary').innerHTML =
            '<span>' + plural(b.rooms, 'room') + '</span>' +
            '<span>' + plural(b.floors.length, 'floor') + '</span>' +
            '<span class="fcty-live"><span class="fcty-dot"></span>' + freeCount(b) + ' free now</span>';
    }

    function renderSwitcher() {
        switcherEl.innerHTML = BUILDING_LIST.map(function (b) {
            return '<button type="button" class="fcty-sw-btn" role="tab" data-building-id="' + esc(b.id) + '" ' +
                'aria-label="' + esc(b.name) + '" aria-selected="' + (b.id === activeBuildingId ? 'true' : 'false') + '">' +
                '<span class="fcty-sw-letter">' + esc(b.letter) + '</span>' +
                '<span>' + esc(b.tag || b.base) + '</span></button>';
        }).join('');
    }

    function showRoomsView(buildingId) {
        var b = BUILDINGS[buildingId];
        if (!b) return;
        activeBuildingId = buildingId;

        $('fcty-rooms-breadcrumb-building').textContent = b.name;
        $('fcty-rooms-hero-title').innerHTML = esc(b.base) + (b.tag ? '<em class="fcty-tag">' + esc(b.tag) + '</em>' : '');
        $('fcty-hero-img').style.backgroundImage = b.image ? 'url("' + encodeURI(b.image) + '")' : 'none';
        renderHeroSummary();
        renderSwitcher();

        floorTabs.style.display = b.floors.length > 1 ? '' : 'none';
        floorTabs.innerHTML = b.floors.map(function (f, i) {
            return '<button type="button" class="fcty-floor-tab" role="tab" data-floor="' + i + '">' +
                '<span>' + esc(f.label) + '</span></button>';
        }).join('');

        /* Open on the first floor that actually has something to book */
        var first = 0;
        for (var i = 0; i < b.floors.length; i++) {
            if (b.floors[i].rooms.some(function (r) { return displayStatus(r) !== 'Not Bookable'; })) { first = i; break; }
        }
        renderFloor(first);

        hideAllViews();
        roomsView.style.display = '';
    }

    /* ══════════════════════════════════════════════════════════
       LIVE STATUS POLLING  (visual only — the arbitration engine
       always checks the database itself)
    ══════════════════════════════════════════════════════════ */
    function applyStatus(card, status) {
        var ui = uiFor(status);
        card.className = 'fcty-room ' + ui.cls;
        var foot = card.querySelector('.fcty-room-foot');
        if (foot) foot.innerHTML = roomFootHTML(ui);
        if (ui.note) card.title = ui.note; else card.removeAttribute('title');
        var locked = status === 'Not Bookable';
        card.disabled = locked;
        if (locked) card.setAttribute('aria-disabled', 'true'); else card.removeAttribute('aria-disabled');
    }

    function pollOnce() {
        return fetch(apiBase() + 'room-reservation/api/poll-room-status.php', { credentials: 'same-origin' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (statuses) {
                if (!statuses) return;
                Object.keys(statuses).forEach(function (rid) {
                    var room = ROOM_INDEX[rid];
                    var st = statuses[rid];
                    LIVE_STATUS[rid] = st;
                    /* "Booked" is a right-now display state, never stored as the admin status */
                    if (room && st !== 'Booked') room.status = st;
                });
                if (activeBuildingId && roomsView.style.display !== 'none') {
                    if (onlyFree) renderFloor(activeFloorIdx);
                    else roomGrid.querySelectorAll('.fcty-room[data-room-id]').forEach(function (card) {
                        var st = statuses[card.dataset.roomId];
                        if (st) applyStatus(card, st);
                    });
                }
                updateLiveCounts();
            })
            .catch(function () { /* polling must never break the UI */ });
    }

    function startPolling() {
        if (pollTimer) return;
        pollOnce();
        pollTimer = setInterval(pollOnce, POLL_MS);
    }

    function stopPolling() {
        clearInterval(pollTimer);
        pollTimer = null;
    }

    /* ══════════════════════════════════════════════════════════
       DIALOG PLUMBING  (focus trap, scroll lock, Escape)
    ══════════════════════════════════════════════════════════ */
    var activeOverlay = null;
    var lastFocus = null;
    var FOCUSABLE = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

    function openOverlay(el, focusSel) {
        if (document.body.style.overflow !== 'hidden') lastFocus = document.activeElement;
        activeOverlay = el;
        el.classList.add('open');
        el.setAttribute('aria-hidden', 'false');
        document.body.style.overflow = 'hidden';
        var target = focusSel ? el.querySelector(focusSel) : null;
        (target || el.querySelector('.fcty-icon-btn') || el).focus();
    }

    function closeOverlay(el, keepFocusState) {
        if (!el || !el.classList.contains('open')) return;
        if (el === roomOverlay) stopScheduleClock();
        el.classList.remove('open');
        el.setAttribute('aria-hidden', 'true');
        if (activeOverlay === el) activeOverlay = null;
        if (!activeOverlay && !keepFocusState) {
            document.body.style.overflow = '';
            if (lastFocus && lastFocus.focus) lastFocus.focus();
            lastFocus = null;
        }
    }

    function onDocKey(e) {
        if (!activeOverlay) return;
        if (e.key === 'Escape') { closeOverlay(activeOverlay); return; }
        if (e.key !== 'Tab') return;
        var items = Array.prototype.filter.call(activeOverlay.querySelectorAll(FOCUSABLE), function (n) {
            return n.offsetParent !== null;
        });
        if (!items.length) { e.preventDefault(); return; }
        var first = items[0], last = items[items.length - 1];
        if (e.shiftKey && (document.activeElement === first || !activeOverlay.contains(document.activeElement))) {
            e.preventDefault(); last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault(); first.focus();
        }
    }

    /* ══════════════════════════════════════════════════════════
       ROOM DETAILS DIALOG
    ══════════════════════════════════════════════════════════ */
    function setStatusBadge(kind, text) {
        $('fcty-modal-availability').className = 'fcty-status' + (kind ? ' is-' + kind : '');
        $('fcty-modal-availability-text').textContent = text;
    }

    function note(text) {
        return '<div class="fcty-slot vacant is-note"><span class="fcty-slot-what">' + text + '</span></div>';
    }

    /* ── Room schedule: a collapsible dropdown per day, each with an 8 AM – 8 PM timeline ──
       Reservation statuses come from the clock (reservationState). Records are only ever
       read here, never deleted, so history stays in the database when a day or week rolls over. */
    var schedule = null;       /* { monday, week, blocked } for the open room dialog */
    var schedSig = '';
    var schedTimer = null;

    function reservationState(dateStr, s, now) {
        var today = ymd(now);
        if (dateStr < today) return { cls: 'is-past', label: 'Past' };
        if (dateStr > today) return { cls: 'is-upcoming', label: 'Upcoming' };
        var m = manilaNow().minutes;
        if (m >= timeToMin(s.end)) return { cls: 'is-past', label: 'Ended' };
        if (m >= timeToMin(s.start)) return { cls: 'is-ongoing', label: 'Ongoing' };
        return { cls: 'is-upcoming', label: 'Upcoming' };
    }

    function tlPct(min) {
        var c = Math.min(TL_END_MIN, Math.max(TL_START_MIN, min));
        return (c - TL_START_MIN) / (TL_END_MIN - TL_START_MIN) * 100;
    }

    /* Positions are written as data-l / data-w here and applied through the DOM
       afterwards (positionTimeline), so no inline style="" attributes are emitted. */
    function positionTimeline(root) {
        root.querySelectorAll('[data-l]').forEach(function (el) {
            el.style.left = el.getAttribute('data-l') + '%';
            var w = el.getAttribute('data-w');
            if (w !== null) el.style.width = w + '%';
        });
        root.querySelectorAll('[data-t]').forEach(function (el) {
            el.style.top = el.getAttribute('data-t') + '%';
            var h = el.getAttribute('data-h');
            if (h !== null) el.style.height = h + '%';
        });
    }

    /* ── This week: a timetable (Mon-Sat x 7 AM-8 PM) of everything that blocks the room ──
       Classes (Rooms Assigned import) and approved reservations of every faculty, one block each,
       with who is using the room. Empty space is open time. */
    var ttSel = '';        /* selected block: 'YYYY-MM-DD|HH:MM|HH:MM' */
    var ttIndex = {};      /* key -> { s, date } for the detail line */

    function ttPct(min) {
        var c = Math.min(TL_END_MIN, Math.max(TL_START_MIN, min));
        return (c - TL_START_MIN) / (TL_END_MIN - TL_START_MIN) * 100;
    }

    function ttDetailHTML(key) {
        var it = ttIndex[key];
        if (!it) return 'Tap a block to see who is using the room.';
        var s = it.s, cls = isClass(s), st = reservationState(ymd(it.date), s, manilaNow().date);
        var state = cls && st.label === 'Ongoing' ? 'In class' : st.label;
        return '<span class="fcty-tt-tag ' + (cls ? 'is-class' : 'is-res') + '">' + (cls ? 'Class' : 'Reservation') + '</span> ' +
            '<strong>' + esc(s.title || decodeHtml(String(s.label || ''))) + '</strong>' +
            '<span class="fcty-tt-meta">' + esc(longDate(it.date)) + ' \u00b7 ' + timeRange(s.start, s.end) +
            (s.who ? ' \u00b7 ' + esc(s.who) : '') + ' \u00b7 ' + state + '</span>';
    }

    function weekTimetableHTML(monday, week, now) {
        var today = ymd(now), nowMin = manilaNow().minutes;
        var heads = '<div class="fcty-tt-corner" aria-hidden="true"></div>', cols = '', hours = '';
        ttIndex = {};
        for (var h = TL_START_MIN / 60; h < TL_END_MIN / 60; h++) {
            hours += '<span data-t="' + ttPct(h * 60) + '">' + hourLabel(h) + '</span>';
        }
        WEEK_ORDER.forEach(function (d) {
            var date = addDays(monday, (d + 6) % 7), ds = ymd(date), isToday = ds === today;
            heads += '<div class="fcty-tt-head' + (isToday ? ' is-today' : '') + (ds < today ? ' is-past' : '') + '">' +
                '<strong>' + DAY_SHORT[d] + '</strong><span>' + esc(date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })) + '</span></div>';
            var blocks = sortByStart(week[DAY_KEYS[d]]).map(function (s) {
                var key = ds + '|' + s.start + '|' + s.end, cls = isClass(s);
                ttIndex[key] = { s: s, date: date };
                var st = reservationState(ds, s, now);
                var a = ttPct(timeToMin(s.start)), b = ttPct(timeToMin(s.end));
                var mins = timeToMin(s.end) - timeToMin(s.start);
                var name = s.title || decodeHtml(String(s.label || '')), who = s.who || '';
                return '<button type="button" class="fcty-tt-block ' + (cls ? 'is-class' : 'is-res') + ' ' + st.cls +
                    (mins <= 60 ? ' is-short' : (mins <= 90 ? ' is-mid' : '')) + (key === ttSel ? ' is-selected' : '') + '" data-t="' + a + '" data-h="' + Math.max(1, b - a) +
                    '" data-key="' + esc(key) + '" title="' + esc(timeRange(s.start, s.end) + ' \u00b7 ' + name + (who ? ' \u00b7 ' + who : '')) + '">' +
                    '<span class="fcty-tt-time">' + rangeShort(s.start, s.end) + '</span>' +
                    '<span class="fcty-tt-name">' + esc(name) + '</span>' +
                    (who ? '<span class="fcty-tt-who">' + esc(who) + '</span>' : '') + '</button>';
            }).join('');
            var nowLine = isToday && nowMin >= TL_START_MIN && nowMin <= TL_END_MIN
                ? '<div class="fcty-tt-now" data-t="' + ttPct(nowMin) + '"></div>' : '';
            cols += '<div class="fcty-tt-col' + (isToday ? ' is-today' : '') + '">' + blocks + nowLine + '</div>';
        });
        return '<div class="fcty-tt" role="group" aria-label="Weekly timetable">' +
            '<div class="fcty-tt-bar"><p class="fcty-week-range">' + longDate(monday) + ' \u2013 ' + longDate(addDays(monday, 5)) + '</p>' +
            '<div class="fcty-tt-legend" aria-hidden="true"><span><i class="is-class"></i>Class</span>' +
            '<span><i class="is-res"></i>Reservation</span><span><i class="is-open"></i>Open</span></div></div>' +
            '<div class="fcty-tt-scroll"><div class="fcty-tt-grid">' + heads +
            '<div class="fcty-tt-hours" aria-hidden="true">' + hours + '</div>' + cols + '</div></div>' +
            '<div class="fcty-tt-detail" id="fcty-tt-detail" aria-live="polite">' + ttDetailHTML(ttSel) + '</div></div>';
    }

    function onTimetableClick(e) {
        var b = e.target.closest ? e.target.closest('.fcty-tt-block') : null;
        if (!b) return;
        ttSel = b.getAttribute('data-key');
        roomOverlay.querySelectorAll('.fcty-tt-block').forEach(function (x) { x.classList.toggle('is-selected', x === b); });
        var d = $('fcty-tt-detail');
        if (d) d.innerHTML = ttDetailHTML(ttSel);
    }

    /* open the Today timetable around "now" (or the first class of the day), once */
    /* Everything that changes what the schedule looks like as time passes */
    function scheduleSig(now) {
        var m = manilaNow().minutes;
        var sig = [ymd(now), m >= TL_START_MIN && m <= TL_END_MIN ? 'n' : '-'];
        var monday = parseYmd(schedule.monday);
        WEEK_ORDER.forEach(function (d) {
            var date = ymd(addDays(monday, (d + 6) % 7));
            ((schedule.week || {})[DAY_KEYS[d]] || []).forEach(function (s) {
                sig.push(reservationState(date, s, now).label);
            });
        });
        return sig.join('|');
    }

    function applyAvailabilityBadge(todays) {
        var hint = availabilityHint(todays);
        if (/^Busy/.test(hint)) setStatusBadge('booked', hint.replace('Busy', 'In use'));
        else if (/^Free/.test(hint)) setStatusBadge('', hint);
        else setStatusBadge('static', hint);   /* "Opens at …" / "Closed for today" / "Closed on Sundays" */
    }

    function renderSchedule() {
        if (!schedule) return;
        var now = manilaNow().date;
        var week = schedule.week || {};
        var todays = isClosedDay(now) ? [] : sortByStart(week[DAY_KEYS[now.getDay()]]);   /* feeds the status pill ("Free until ...") */

        var monday = parseYmd(schedule.monday);
        $('fcty-modal-weekly-grid').innerHTML = (schedule.blocked && currentRoom ? blockedNoteHTML(currentRoom.room) : '') +
            weekTimetableHTML(monday, week, now);

        positionTimeline(roomOverlay);
        if (!schedule.blocked) applyAvailabilityBadge(todays);
    }

    function loadSchedule(room, blocked) {
        var monday = ymd(scheduleMonday(manilaNow().date));
        fetchWeek(room.room_id, monday)
            .then(function (week) {
                if (!currentRoom || currentRoom.room !== room) return;   /* dialog moved on */
                schedule = { monday: monday, week: week, blocked: blocked };
                schedSig = scheduleSig(manilaNow().date);
                renderSchedule();
            })
            .catch(function () {
                if (!currentRoom || currentRoom.room !== room || schedule) return;
                $('fcty-modal-weekly-grid').innerHTML = note('Couldn\u2019t load the schedule right now.');
                if (!blocked) setStatusBadge('', 'Available');
            });
    }

    /* While the dialog is open: re-label reservations as they start / end, and move on
       to the next day or week when the date changes. */
    function scheduleTick() {
        if (!currentRoom || !schedule || !roomOverlay.classList.contains('open')) return;
        var now = manilaNow().date;
        if (ymd(scheduleMonday(now)) !== schedule.monday) {   /* the week rolled over */
            loadSchedule(currentRoom.room, schedule.blocked);
            return;
        }
        var sig = scheduleSig(now);
        if (sig !== schedSig) { schedSig = sig; renderSchedule(); return; }
        var m = manilaNow().minutes;
        roomOverlay.querySelectorAll('.fcty-dtl-now').forEach(function (n) { n.style.left = tlPct(m) + '%'; });
    }

    function startScheduleClock() {
        stopScheduleClock();
        schedTimer = setInterval(scheduleTick, 30000);
    }

    function stopScheduleClock() {
        if (schedTimer) { clearInterval(schedTimer); schedTimer = null; }
    }

    /* "Free until 2:00 PM" / "In use until 10:30 AM" — shown in the status pill */
    function availabilityHint(daySchedule) {
        var now = manilaNow().date, m = manilaNow().minutes;
        if (isClosedDay(now)) return 'Closed on ' + closedDaysText();
        if (m < SCHOOL_START_MIN) return 'Opens at ' + minToLabel(SCHOOL_START_MIN);
        if (m >= SCHOOL_END_MIN) return 'Closed for today';
        var list = sortByStart(daySchedule), i;
        for (i = 0; i < list.length; i++) {
            if (m >= timeToMin(list[i].start) && m < timeToMin(list[i].end)) return 'Busy until ' + minToLabel(timeToMin(list[i].end));
        }
        for (i = 0; i < list.length; i++) {
            if (timeToMin(list[i].start) > m) return 'Free until ' + minToLabel(timeToMin(list[i].start));
        }
        return 'Free until ' + minToLabel(SCHOOL_END_MIN);
    }

    function isBlocked(room) { return room.status === 'Maintenance' || room.status === 'Not Bookable'; }

    /* Why a room in the details dialog has no Reserve button: yellow = temporary, gray = never for faculty */
    function blockedNoteHTML(room) {
        var maint = room.status === 'Maintenance';
        return '<div class="fcty-block-note ' + (maint ? 'is-maint' : 'is-nobk') + '">' +
            icon(maint ? 'construction' : 'block') +
            '<span>' + (maint
                ? 'Under maintenance. This room can\u2019t be reserved until an admin sets it back to available.'
                : 'Reserved for admin and staff use. This room can\u2019t be reserved by faculty.') + '</span></div>';
    }

    /* Clicking a room: a room that can be reserved opens the reservation form straight away; the room's weekly
       schedule is a secondary view (the form's "View weekly schedule" link). A room that cannot be reserved
       (maintenance / not bookable) opens the room details instead, since there is nothing to reserve. */
    function enterRoom(room, locationLabel) {
        currentRoom = { room: room, name: room.name, location: locationLabel };
        if (isBlocked(room)) openRoomModal(room, locationLabel);
        else openReservationForm(room);
    }

    /* From the schedule view back to the reservation: pick up the form exactly where it was left */
    function returnToForm(room) {
        if (formOverlay.querySelector('#fcty-res-main')) {
            closeOverlay(roomOverlay, true);
            openOverlay(formOverlay, '#fcty-res-submit');
        } else {
            openReservationForm(room);
        }
    }

    /* The room's weekly schedule (secondary view) */
    function openRoomModal(room, locationLabel) {
        currentRoom = { room: room, name: room.name, location: locationLabel };

        $('fcty-modal-room-name').textContent = room.name;
        $('fcty-modal-location').textContent = locationLabel;

        var blocked = room.status === 'Maintenance' || room.status === 'Not Bookable';
        if (room.status === 'Maintenance') setStatusBadge('maintenance', 'Maintenance');
        else if (room.status === 'Not Bookable') setStatusBadge('static', 'Not bookable');
        else setStatusBadge('', 'Checking\u2026');

        schedule = null;
        ttSel = '';
        $('fcty-modal-weekly-grid').innerHTML = note('Loading schedule\u2026');

        /* the footer button leads back to the reservation (or simply closes, for a room that cannot be reserved) */
        var reserve = $('fcty-modal-reserve');
        reserve.innerHTML = blocked ? icon('close') + 'Close' : icon('arrow_back') + 'Back to reservation';
        reserve.title = blocked ? '' : 'Return to the reservation form';
        reserve.disabled = false;

        closeOverlay(formOverlay, true);
        openOverlay(roomOverlay);

        startScheduleClock();
        loadSchedule(room, blocked);
    }

    /* Week schedule with a tiny per-room cache (cleared whenever a booking is made) */
    var weekCache = {};
    function fetchWeek(roomId, weekStart) {
        var key = roomId + '|' + weekStart;
        if (weekCache[key]) return Promise.resolve(weekCache[key]);
        return fetch(apiBase() + 'room-reservation/api/get-room-schedule.php?room_id=' + encodeURIComponent(roomId) +
            '&week_start=' + encodeURIComponent(weekStart), { credentials: 'same-origin' })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (data.error || !data.week) throw new Error(data.error || 'no data');
                weekCache[key] = data.week;
                return data.week;
            });
    }

    /* ══════════════════════════════════════════════════════════
       SHARED DIALOG SHELL + ALERT HELPERS
    ══════════════════════════════════════════════════════════ */
    function dialogShell(iconName, title, roomName, bodyHTML, footHTML) {
        formOverlay.innerHTML =
            '<div class="fcty-dialog" role="dialog" aria-modal="true" aria-labelledby="fcty-form-title">' +
            '<header class="fcty-dialog-head">' +
            '<span class="fcty-tile-icon" aria-hidden="true">' + icon(iconName) + '</span>' +
            '<div class="fcty-dialog-heading"><h3 class="fcty-dialog-title" id="fcty-form-title">' + title + '</h3>' +
            '<p class="fcty-dialog-sub">' + esc(roomName) + '</p></div>' +
            '<button type="button" class="fcty-icon-btn" id="fcty-form-close" aria-label="Close">' + icon('close') + '</button>' +
            '</header>' +
            '<div class="fcty-dialog-body">' + bodyHTML + '</div>' +
            '<footer class="fcty-dialog-foot">' + footHTML + '</footer></div>';
        $('fcty-form-close').addEventListener('click', function () { closeOverlay(formOverlay); });
    }

    function backToRoom() {
        closeOverlay(formOverlay, true);
        if (!currentRoom) { closeOverlay(formOverlay); return; }
        if (isBlocked(currentRoom.room)) openRoomModal(currentRoom.room, currentRoom.location);
        else openReservationForm(currentRoom.room);
    }

    function alertHTML(id, kind) {
        return '<div class="fcty-alert is-' + kind + '" id="' + id + '" role="alert" hidden></div>';
    }

    function setAlert(el, kind, iconName, html) {
        if (!el) return;
        el.className = 'fcty-alert is-' + kind;
        el.innerHTML = icon(iconName) + '<div class="fcty-alert-text">' + html + '</div>';
        el.hidden = false;
    }

    /* At most n short sentences on one line, so a message can be read at a glance. */
    function brief(msg, n) {
        msg = String(msg == null ? '' : msg).replace(/\s+/g, ' ').trim();
        if (!msg) return '';
        /* a full stop after a title (Prof., Dr., Engr.) or an initial (Maria C. Santos) does not end a sentence */
        msg = msg.replace(/\b(Prof|Dr|Mr|Mrs|Ms|Mx|Engr|Atty|Arch|Sr|Jr|St|No|Dir|Hon|Rev|Asst|Assoc|vs)\.\s+(?=[A-Z])/g, '$1.\u0002')
                 .replace(/\b([A-Z])\.\s+(?=[A-Z])/g, '$1.\u0002');
        return msg.replace(/([.!?])\s+(?=[A-Z\u201C"])/g, '$1\u0001').split('\u0001').slice(0, n || 2).join(' ').replace(/\u0002/g, ' ');
    }

    /* Something not filled in yet is shown, not explained: it flashes red for about a second (same fade as a
       Next steps entry in My Activity, in red). The CSS animation fades it out by itself; the class is taken
       off afterwards only to tidy up, and put back from scratch on the next try. */
    var FLASH_MS = 1200;
    function flashMissing(list) {
        list = (list || []).filter(Boolean);
        if (!list.length) return;
        list.forEach(function (el) { el.classList.remove('fcty-flash'); });
        void list[0].offsetWidth;
        list.forEach(function (el) { el.classList.add('fcty-flash'); });
        setTimeout(function () { list.forEach(function (el) { el.classList.remove('fcty-flash'); }); }, FLASH_MS + 100);
        var calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (list[0].scrollIntoView) list[0].scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' });
        if (list[0].tagName === 'INPUT' && list[0].type === 'text') list[0].focus({ preventScroll: true });
    }

    function chipRow(id, labels) {
        return '<div class="fcty-chips" id="' + id + '">' + labels.map(function (l) {
            return '<button type="button" class="fcty-chip" aria-pressed="false" data-val="' + esc(l) + '">' + esc(l) + '</button>';
        }).join('') + '</div>';
    }

    function setPressed(container, test) {
        container.querySelectorAll('.fcty-chip').forEach(function (c) {
            c.setAttribute('aria-pressed', test(c) ? 'true' : 'false');
        });
    }

    /* ══════════════════════════════════════════════════════════
       RESERVE — two-pane booking experience
       Left: live summary + day timeline.  Right: guided form.
    ══════════════════════════════════════════════════════════ */
    /* disabledFn(minute) -> true greys an option out (taken by a class / reservation, or already past) */
    function timeOptions(from, to, selected, disabledFn, step) {
        var html = '';
        for (var m = from; m <= to; m += (step || 30)) {
            html += '<option value="' + minToHHMM(m) + '"' + (m === selected ? ' selected' : '') + (disabledFn && disabledFn(m) ? ' disabled' : '') + '>' + minToLabel(m) + '</option>';
        }
        return html;
    }

    function openReservationForm(room) {
        var current = manilaNow(), now = current.date;
        var nowMin = current.minutes;

        /* Smart defaults: next half-hour today, or 8 AM on the next open day if it's too late
           (or today is Sunday) */
        var st = { date: ymd(now), start: 0, end: 0, purpose: '', other: false, custom: false };   /* custom: false = pick a duration, true = pick an end time */
        if (isClosedDay(now) || nowMin >= SCHOOL_END_MIN - 60) {
            st.date = ymd(nextOpenDay(addDays(now, 1))); st.start = SCHOOL_START_MIN + 60;
        } else {
            st.start = Math.max(SCHOOL_START_MIN, Math.ceil((nowMin + 1) / 30) * 30);
        }
        st.end = Math.min(SCHOOL_END_MIN, st.start + 60);

        var firstOpenStr = ymd(nextOpenDay(now));   /* earliest bookable date: Sundays are closed */
        var weekData = null;          /* schedule for the week of st.date */
        var serverClash = false, serverClass = '';
        var availTimer = null, availCtl = null;

        /* Quick date chips: the next two open days (Sundays are skipped) */
        var chipOffsets = [], off = 0;
        while (chipOffsets.length < 2) { if (!isClosedDay(addDays(now, off))) chipOffsets.push(off); off++; }
        var dateChipsHTML = chipOffsets.map(function (o) {
            var label = o === 0 ? 'Today' : (o === 1 ? 'Tomorrow' : DAY_NAMES[addDays(now, o).getDay()]);
            return '<button type="button" class="fcty-chip" aria-pressed="false" data-day="' + o + '">' + label + '</button>';
        }).join('');

        formOverlay.innerHTML =
            '<div class="fcty-dialog fcty-dialog-wide" role="dialog" aria-modal="true" aria-labelledby="fcty-form-title">' +
            '<div class="fcty-res">' +

            /* ── Left: summary + timeline ── */
            '<aside class="fcty-res-side">' +
            '<div>' +
            '<span class="fcty-kicker">' + icon('event_available') + 'Reserve a room</span>' +
            '<h3 class="fcty-res-room">' + esc(room.name) + '</h3>' +
            '<p class="fcty-res-where">' + esc(currentRoom ? currentRoom.location : '') + '</p>' +
            '<div class="fcty-chip-row">' +
            '<span class="fcty-pill" id="fcty-quota" hidden></span>' +
            '</div>' +
            '</div>' +
            '<p class="fcty-sum" aria-live="polite">' + icon('event') + '<strong id="fcty-sum-text"></strong></p>' +
            '<div class="fcty-tl">' +
            '<div class="fcty-tl-head"><span>Room schedule</span><span id="fcty-tl-day"></span></div>' +
            '<div class="fcty-tl-track" id="fcty-tl-track"><div class="fcty-tl-pick" id="fcty-tl-pick"></div></div>' +
            '<div class="fcty-tl-ticks" aria-hidden="true">' +
            formTicks().map(function (t) {
                return '<span style="left:' + ((t[0] * 60 - SCHOOL_START_MIN) / (SCHOOL_END_MIN - SCHOOL_START_MIN) * 100) + '%">' + t[1] + '</span>';
            }).join('') +
            '</div>' +
            '<div class="fcty-tl-note" id="fcty-tl-note"></div>' +
            '<div class="fcty-open fcty-open-form" id="fcty-open" aria-live="polite"></div>' +
            '</div>' +
            '<button type="button" class="fcty-linkbtn" id="fcty-view-week">' + icon('calendar_view_week') + 'View weekly schedule' + icon('chevron_right') + '</button>' +
            '</aside>' +

            /* ── Right: form ── */
            '<section class="fcty-res-main" id="fcty-res-main">' +
            '<div class="fcty-res-top"><h4 class="fcty-res-heading" id="fcty-form-title">Booking details</h4>' +
            '<button type="button" class="fcty-icon-btn" id="fcty-form-close" aria-label="Close">' + icon('close') + '</button></div>' +
            '<div class="fcty-res-scroll">' +
            alertHTML('fcty-res-msg', 'error') +
            alertHTML('fcty-res-limit', 'warn') +

            '<div class="fcty-step">' +
            '<div class="fcty-sub"><span class="fcty-sublabel">Date</span>' +
            '<div class="fcty-chips" id="fcty-date-chips">' +
            dateChipsHTML +
            '<input type="date" id="fcty-res-date" class="fcty-input" aria-label="Pick a date" min="' + firstOpenStr + '" value="' + st.date + '">' +
            '</div></div>' +
            '<div class="fcty-row">' +
            '<div class="fcty-sub"><label class="fcty-sublabel" for="fcty-res-start">Start time</label>' +
            '<select id="fcty-res-start" class="fcty-input"></select></div>' +
            '<div class="fcty-sub"><label class="fcty-sublabel" id="fcty-end-label" for="fcty-res-dur">Duration</label>' +
            '<div class="fcty-dur-row">' +
            '<select id="fcty-res-dur" class="fcty-input"></select>' +
            '<select id="fcty-res-end" class="fcty-input" aria-label="End time" hidden></select>' +
            '<button type="button" class="fcty-gear-btn" id="fcty-res-gear" aria-pressed="false" aria-label="Pick a custom end time" title="Pick a custom end time">' + icon('settings') + '</button>' +
            '</div></div>' +
            '</div>' +
            '</div>' +

            '<div class="fcty-step">' +
            '<div class="fcty-sub"><span class="fcty-sublabel">Purpose</span>' +
            chipRow('fcty-purpose-chips', PURPOSES.concat(['Other'])) +
            '<input type="text" id="fcty-res-purpose" class="fcty-input" placeholder="What is the room for?" maxlength="200" aria-label="Purpose" hidden></div>' +
            '<div class="fcty-sub fcty-doc" id="fcty-doc-block">' +
            '<span class="fcty-sublabel fcty-doc-label">Request letter <small>(optional)</small><span class="fcty-doc-state" id="fcty-doc-state"></span></span>' +
            '<div class="pslc-pair">' +
            '<label class="fcty-drop" id="fcty-drop" for="fcty-res-doc">' + icon('upload_file') +
            '<span><strong>Upload a file</strong><small>JPG, PNG, WEBP or PDF \u00b7 max 5 MB</small></span></label>' +
            '<button type="button" class="pslc-trigger" id="fcty-doc-cam" data-letter-camera="fcty-res-doc">' + icon('photo_camera') +
            '<span class="pslc-trigger-text"><strong>Take a photo</strong><small>Use your camera</small></span></button>' +
            '</div>' +
            '<input type="file" id="fcty-res-doc" class="fcty-sr-only" accept=".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf">' +
            '<div class="fcty-file" id="fcty-file" hidden></div>' +
            '<p class="fcty-hint" id="fcty-doc-hint"></p>' +
            '</div>' +
            '</div>' +

            '</div>' +
            '<footer class="fcty-res-foot">' +
            '<button type="button" class="fcty-btn fcty-btn-ghost" id="fcty-res-report">' + icon('flag') + 'Report issue</button>' +
            '<button type="button" class="fcty-btn fcty-btn-primary" id="fcty-res-submit">' + icon('event_available') + 'Confirm reservation</button>' +
            '</footer>' +
            '</section>' +
            '</div></div>';

        closeOverlay(roomOverlay, true);
        openOverlay(formOverlay, '#fcty-date-chips .fcty-chip');
        $('fcty-form-close').addEventListener('click', function () { closeOverlay(formOverlay); });

        var elDate = $('fcty-res-date'), elStart = $('fcty-res-start'), elEnd = $('fcty-res-end');
        var elDur = $('fcty-res-dur'), elGear = $('fcty-res-gear'), elEndLabel = $('fcty-end-label');
        var elMsg = $('fcty-res-msg'), btnSubmit = $('fcty-res-submit');
        var elPurpose = $('fcty-res-purpose');
        var confirmHTML = icon('event_available') + 'Confirm reservation';

        /* ── Room limit (max 2 active reservations per account) ── */
        var quota = null;
        function isFull() { return !!quota && quota.remaining <= 0; }

        function renderQuota() {
            if (!quota) return;
            var chip = $('fcty-quota'), lim = $('fcty-res-limit');
            if (chip) {
                chip.innerHTML = icon('meeting_room') + quota.active + ' of ' + quota.max + ' rooms reserved' +
                    (quota.student_active ? ' (' + quota.student_active + ' student reservation' +
                        (quota.student_active === 1 ? '' : 's') + ')' : '');
                chip.classList.toggle('is-full', isFull());
                chip.hidden = false;
            }
            if (!lim) return;

            if (!isFull()) { lim.hidden = true; syncSubmit(); return; }

            btnSubmit.disabled = true;
            btnSubmit.title = 'Room limit reached';
            setAlert(lim, 'warn', 'warning',
                '<strong>Room limit reached</strong><br>You already have ' + quota.max +
                ' active room reservations. Wait until one ends to reserve another room.' +
                '<ul class="fcty-limit-list">' + (quota.reservations || []).map(function (r) {
                    var student = r.student_name ? ' · Student: ' + esc(r.student_name) +
                        (r.student_id ? ' (' + esc(r.student_id) + ')' : '') : '';
                    return '<li>' + esc(r.room_name) + student + ' \u00b7 ' + longDate(parseYmd(r.date)) + ' \u00b7 ' +
                        minToLabel(timeToMin(r.start)) + ' \u2013 ' + minToLabel(timeToMin(r.end)) + '</li>';
                }).join('') + '</ul>');
        }

        function loadQuota() {
            return fetch(apiBase() + 'room-reservation/api/get-room-quota.php', { credentials: 'same-origin' })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (q) { if (q && !q.error) { quota = q; renderQuota(); applyRules(); } })
                .catch(function () { /* informational only — the server enforces the limit */ });
        }

        /* Reservation rules from Settings → Arbitration (sent with the quota): how far ahead the date can be,
           and whether a request letter is required for a later date. The server enforces them too. */
        function applyRules() {
            var r = quota && quota.rules;
            if (!r) return;
            setRoomRules(r);   /* hours, open days and longest reservation (in case they arrived after the form opened) */
            elDate.max = ymd(addDays(now, r.maxAdvanceDays));
            DOC_HINT = r.letterRequired
                ? 'Required for reservations on a later date. Optional for a same-day reservation.'
                : 'Optional. You can still submit without one.';
            var tag = $('fcty-doc-block') && $('fcty-doc-block').querySelector('.fcty-doc-label small');
            if (tag) tag.textContent = r.letterRequired ? '(required for later dates)' : '(optional)';
            docMessage('');
        }
        function advanceLabel() {
            var w = Math.round(((quota && quota.rules && quota.rules.maxAdvanceDays) || 21) / 7);
            return w + (w === 1 ? ' week' : ' weeks');
        }

        /* ── Request letter: always shown. Optional, unless Settings require one for a LATER date ── */
        var docFile = null;
        var DOC_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
        var DOC_MAX = 5 * 1024 * 1024;
        var DOC_HINT = 'Optional. You can still submit without one.';
        function isLaterDate() { return st.date > ymd(now); }
        var elDoc = $('fcty-res-doc'), elDrop = $('fcty-drop'), elFile = $('fcty-file'), elDocHint = $('fcty-doc-hint'), elCam = $('fcty-doc-cam');

        function fileKind(f) {
            var n = (f.name || '').toLowerCase();
            if (f.type) return f.type;
            if (/\.pdf$/.test(n)) return 'application/pdf';
            if (/\.png$/.test(n)) return 'image/png';
            if (/\.webp$/.test(n)) return 'image/webp';
            if (/\.jpe?g$/.test(n)) return 'image/jpeg';
            return '';
        }
        function fmtSize(b) { return b < 1048576 ? Math.max(1, Math.round(b / 1024)) + ' KB' : (b / 1048576).toFixed(1) + ' MB'; }
        function docMessage(text) {
            elDocHint.textContent = text || DOC_HINT;
            elDocHint.classList.toggle('is-over', !!text);
            elDocHint.hidden = !text && !DOC_HINT;
        }
        function setDoc(f) {
            if (!f) {
                docFile = null; elDoc.value = '';
                elFile.hidden = true; elDrop.hidden = false; docMessage('');
                if (elCam) elCam.hidden = false;
                $('fcty-doc-state').textContent = '';
                return;
            }
            var kind = fileKind(f);
            if (DOC_TYPES.indexOf(kind) === -1) { elDoc.value = ''; docMessage('Please choose a JPG, PNG, WEBP or PDF file.'); return; }
            if (f.size > DOC_MAX) { elDoc.value = ''; docMessage('That file is ' + fmtSize(f.size) + '. The limit is 5 MB.'); return; }
            docFile = f; docMessage('');
            elFile.innerHTML = icon(kind === 'application/pdf' ? 'picture_as_pdf' : 'image') +
                '<span class="fcty-file-name">' + esc(f.name) + '</span>' +
                '<span class="fcty-file-size">' + fmtSize(f.size) + '</span>' +
                '<button type="button" class="fcty-icon-btn" id="fcty-file-remove" aria-label="Remove file">' + icon('close') + '</button>';
            elFile.hidden = false; elDrop.hidden = true;
            if (elCam) elCam.hidden = true;
            $('fcty-doc-state').textContent = '\u00b7 attached';
            $('fcty-file-remove').addEventListener('click', function () { setDoc(null); });
        }
        docMessage('');
        elDoc.addEventListener('change', function () { setDoc(elDoc.files && elDoc.files[0] ? elDoc.files[0] : null); });
        ['dragenter', 'dragover'].forEach(function (ev) {
            elDrop.addEventListener(ev, function (e) { e.preventDefault(); elDrop.classList.add('is-drag'); });
        });
        ['dragleave', 'drop'].forEach(function (ev) {
            elDrop.addEventListener(ev, function (e) { e.preventDefault(); elDrop.classList.remove('is-drag'); });
        });
        elDrop.addEventListener('drop', function (e) {
            var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
            if (f) setDoc(f);
        });

        /* ── Derived helpers ── */
        function dayBookings() {
            if (!weekData) return [];
            return sortByStart(weekData[DAY_KEYS[parseYmd(st.date).getDay()]] || []);
        }

        function clashes() {
            return dayBookings().filter(function (b) {
                return st.start < timeToMin(b.end) && st.end > timeToMin(b.start);
            });
        }

        /* The day's classes + reservations decide what is open: only a free slot can be reserved */
        var touched = false;   /* has the user chosen anything yet? (until then the form jumps to the first open time) */
        function isToday() { return st.date === ymd(now); }
        function earliestStart() { return isToday() ? Math.max(SCHOOL_START_MIN, Math.ceil((nowMin + 1) / 30) * 30) : SCHOOL_START_MIN; }
        function rangeFree(a, b) {
            return !dayBookings().some(function (x) { return a < timeToMin(x.end) && b > timeToMin(x.start); });
        }
        function openWindows() {
            return !weekData || isClosedDay(parseYmd(st.date)) ? [] : freeWindows(dayBookings(), earliestStart(), SCHOOL_END_MIN);
        }
        function jumpToFirstOpen() {
            var ws = openWindows().filter(function (w) { return w[1] > st.start; });
            if (!ws.length) return;
            st.start = Math.max(ws[0][0], earliestStart());
            st.end = Math.min(ws[0][1], st.start + 60);
        }
        function syncSubmit() {
            var taken = (!!weekData && clashes().length > 0) || serverClash;
            btnSubmit.disabled = isFull() || taken;
            btnSubmit.title = isFull() ? 'Room limit reached' : (taken ? 'That time is not available. Pick one of the open times.' : '');
        }
        function renderOpen() {
            var el = $('fcty-open');
            if (!el) return;
            if (!weekData || isClosedDay(parseYmd(st.date))) { el.innerHTML = ''; return; }
            var ws = openWindows();
            el.innerHTML = '<span class="fcty-open-title">' + icon('event_available') + 'Open on ' + DAY_NAMES[parseYmd(st.date).getDay()] + '</span>' +
                (ws.length
                    ? '<div class="fcty-open-chips">' + ws.map(function (w) {
                        var on = st.start >= w[0] && st.end <= w[1];
                        return '<button type="button" class="fcty-open-chip' + (on ? ' is-on' : '') + '" data-s="' + w[0] + '" data-e="' + w[1] + '">' +
                            minToLabel(w[0]) + ' \u2013 ' + minToLabel(w[1]) + '</button>';
                    }).join('') + '</div>'
                    : '<p class="fcty-open-none">Nothing open this day. Try another date.</p>');
        }

        function pct(min) {
            var c = Math.min(SCHOOL_END_MIN, Math.max(SCHOOL_START_MIN, min));
            return (c - SCHOOL_START_MIN) / (SCHOOL_END_MIN - SCHOOL_START_MIN) * 100;
        }

        /* Duration choices. A length that is not one of the presets (e.g. from an open-time chip) is listed
           too, so the field never shows something different from what will be booked. */
        var DURATIONS = [60, 120, 180, 360];
        function durationOptions(cur) {
            var list = DURATIONS.slice();
            if (list.indexOf(cur) === -1) { list.push(cur); list.sort(function (a, b) { return a - b; }); }
            return list.map(function (d) {
                var preset = DURATIONS.indexOf(d) !== -1;
                var off = preset && (st.start + d > SCHOOL_END_MIN || d > MAX_RES_MIN || !rangeFree(st.start, st.start + d));
                return '<option value="' + d + '"' + (d === cur ? ' selected' : '') + (off ? ' disabled' : '') + '>' + durLabel(d) + '</option>';
            }).join('');
        }

        /* ── Rendering ── */
        function syncControls() {
            /* Start / end selects (end must be after start) */
            elStart.innerHTML = timeOptions(SCHOOL_START_MIN, SCHOOL_END_MIN - 30, st.start, function (m) {
                return !rangeFree(m, m + 30) || (isToday() && m <= nowMin);
            });
            if (st.end <= st.start) st.end = Math.min(SCHOOL_END_MIN, st.start + 60);
            if (st.end - st.start > MAX_RES_MIN) st.end = st.start + MAX_RES_MIN;   /* the longest single reservation (Settings → Arbitration) */
            /* A custom end time is whole hours only (no :30): pull a half-hour end back to the o'clock */
            if (st.custom && st.end % 60) {
                var dn = Math.floor(st.end / 60) * 60;
                st.end = dn > st.start ? dn : Math.min(SCHOOL_END_MIN, Math.ceil(st.end / 60) * 60);
            }
            /* End time list: every o'clock after the start, up to 8 PM */
            elEnd.innerHTML = timeOptions(Math.floor(st.start / 60) * 60 + 60, SCHOOL_END_MIN, st.end, function (m) { return !rangeFree(st.start, m) || m - st.start > MAX_RES_MIN; }, 60);
            /* Duration list: 1 / 2 / 3 / 6 hours */
            elDur.innerHTML = durationOptions(st.end - st.start);
            /* The gear switches the second field between Duration and End time */
            elDur.hidden = st.custom;
            elEnd.hidden = !st.custom;
            elEndLabel.textContent = st.custom ? 'End time' : 'Duration';
            elEndLabel.setAttribute('for', st.custom ? 'fcty-res-end' : 'fcty-res-dur');
            elGear.setAttribute('aria-pressed', st.custom ? 'true' : 'false');
            elGear.classList.toggle('is-on', st.custom);
            var gearTip = st.custom ? 'Back to choosing a duration' : 'Pick a custom end time';
            elGear.title = gearTip;
            elGear.setAttribute('aria-label', gearTip);

            /* Date chips */
            var dateChips = $('fcty-date-chips');
            setPressed(dateChips, function (c) { return c.dataset.day !== undefined && st.date === ymd(addDays(now, +c.dataset.day)); });

            /* Purpose chips ("Other" reveals the text box) */
            setPressed($('fcty-purpose-chips'), function (c) {
                return c.dataset.val === 'Other' ? st.other : (!st.other && c.dataset.val === st.purpose);
            });
            elPurpose.hidden = !st.other;

        }

        function renderSummary() {
            var d = parseYmd(st.date);
            $('fcty-sum-text').textContent = longDate(d) + ' \u00b7 ' + minToLabel(st.start) + ' \u2013 ' + minToLabel(st.end) +
                ' \u00b7 ' + durLabel(st.end - st.start);
            $('fcty-tl-day').textContent = DAY_NAMES[d.getDay()];

            /* Timeline */
            var track = $('fcty-tl-track');
            track.querySelectorAll('.fcty-tl-block').forEach(function (n) { n.remove(); });
            var bookings = dayBookings();
            bookings.forEach(function (b) {
                var s = pct(timeToMin(b.start)), e = pct(timeToMin(b.end));
                var block = document.createElement('div');
                block.className = 'fcty-tl-block' + (isClass(b) ? ' is-class' : '');
                block.style.left = s + '%';
                block.style.width = Math.max(0, e - s) + '%';
                block.title = timeRange(b.start, b.end) + ' \u00b7 ' + decodeHtml(b.label);
                track.insertBefore(block, $('fcty-tl-pick'));
            });

            var clash = clashes();
            var taken = clash.length > 0 || serverClash;
            var pick = $('fcty-tl-pick');
            pick.style.left = pct(st.start) + '%';
            pick.style.width = Math.max(0, pct(st.end) - pct(st.start)) + '%';
            pick.classList.toggle('is-clash', taken);

            var noteEl = $('fcty-tl-note');
            if (!weekData) {
                noteEl.className = 'fcty-tl-note';
                noteEl.innerHTML = icon('schedule') + 'Checking the schedule\u2026';
            } else if (clash.length) {
                noteEl.className = 'fcty-tl-note is-clash';
                noteEl.innerHTML = icon('warning') + (isClass(clash[0])
                    ? 'This room has a class, ' + esc(classTitle(clash[0])) + ', ' + timeRange(clash[0].start, clash[0].end) + '. Pick another time.'
                    : 'Overlaps ' + timeRange(clash[0].start, clash[0].end) + '. Pick another time.');
            } else if (serverClash) {
                /* the server's own check (same rule as the submit) found a conflict the page did not */
                noteEl.className = 'fcty-tl-note is-clash';
                noteEl.innerHTML = icon('warning') + (serverClass
                    ? 'This room has a class at that time (' + esc(serverClass) + '). Pick another time.'
                    : 'Another reservation overlaps this time. Pick another time.');
            } else {
                noteEl.className = 'fcty-tl-note';
                noteEl.innerHTML = icon('check_circle') + 'This time is free.';
            }

            renderOpen();
            syncSubmit();
        }

        function refresh() { syncControls(); renderSummary(); }

        function loadWeek() {
            weekData = null;
            renderSummary();
            var wk = ymd(mondayOf(parseYmd(st.date)));
            fetchWeek(room.room_id, wk)
                .then(function (w) {
                    if (ymd(mondayOf(parseYmd(st.date))) !== wk) return;   /* date changed meanwhile */
                    weekData = w;
                    var jumped = false;
                    if (!touched && clashes().length) { jumpToFirstOpen(); jumped = true; }   /* start on a time that is actually open */
                    if (jumped) { serverClash = false; serverClass = ''; }   /* an answer about the old time no longer applies */
                    syncControls();
                    renderSummary();
                    if (jumped) serverCheck();
                })
                .catch(function () {
                    weekData = {};
                    syncControls();
                    renderSummary();
                });
        }

        function serverCheck() {
            if (availCtl) availCtl.abort();
            availCtl = new AbortController();
            var asked = st.date + '|' + st.start + '|' + st.end;   /* ignore an answer for a time that is no longer the one picked */
            fetch(apiBase() + 'room-reservation/api/check-room-availability.php?room_id=' + room.room_id +
                '&reservation_date=' + encodeURIComponent(st.date) +
                '&start_time=' + encodeURIComponent(minToHHMM(st.start)) +
                '&end_time=' + encodeURIComponent(minToHHMM(st.end)), {
                credentials: 'same-origin', signal: availCtl.signal
            })
                .then(function (r) { return r.ok ? r.json() : Promise.reject(r); })
                .then(function (d) {
                    if (asked !== st.date + '|' + st.start + '|' + st.end) return;
                    serverClash = !!d.conflict;
                    serverClass = d.reason === 'class' ? String(d.class_label || 'a class') : '';
                    renderSummary();
                })
                .catch(function (err) { if (!err || err.name !== 'AbortError') { serverClash = false; serverClass = ''; } });
        }

        function changed(dateChanged) {
            serverClash = false; serverClass = '';
            elMsg.hidden = true;
            touched = true;
            if (dateChanged) { weekData = null; refresh(); loadWeek(); } else refresh();
            clearTimeout(availTimer);
            availTimer = setTimeout(serverCheck, 450);
        }

        /* ── Wiring ── */
        $('fcty-date-chips').addEventListener('click', function (e) {
            var c = e.target.closest('.fcty-chip');
            if (!c) return;
            st.date = ymd(addDays(now, +c.dataset.day));
            elDate.value = st.date;
            changed(true);
        });
        elDate.addEventListener('change', function () {
            if (!elDate.value) return;
            var picked = elDate.value < firstOpenStr ? firstOpenStr : elDate.value;
            var tooFar = !!elDate.max && picked > elDate.max;
            if (tooFar) picked = elDate.max;
            var closed = isClosedDay(parseYmd(picked));
            st.date = closed ? ymd(nextOpenDay(parseYmd(picked))) : picked;   /* Sunday → next open day */
            elDate.value = st.date;
            changed(true);
            if (tooFar) setAlert(elMsg, 'warn', 'event_busy', 'Rooms can only be reserved up to ' + advanceLabel() + ' ahead. We moved you to ' + longDate(parseYmd(st.date)) + '.');
            else if (closed) setAlert(elMsg, 'warn', 'event_busy', 'Reservations are not available on ' + closedDaysText() + '. We moved you to ' + longDate(parseYmd(st.date)) + '.');
        });
        elStart.addEventListener('change', function () {
            var keep = st.end - st.start;
            st.start = timeToMin(elStart.value);
            if (st.custom) {
                /* custom end time: keep the chosen end unless the new start is at or past it */
                if (st.end <= st.start) st.end = Math.min(SCHOOL_END_MIN, Math.floor(st.start / 60) * 60 + 60);
            } else {
                /* duration: keep the same length */
                st.end = Math.min(SCHOOL_END_MIN, st.start + Math.max(30, keep));
            }
            changed(false);
        });
        elDur.addEventListener('change', function () {
            var d = parseInt(elDur.value, 10);
            if (!d) return;
            st.end = Math.min(SCHOOL_END_MIN, st.start + d);
            changed(false);
        });
        elEnd.addEventListener('change', function () {
            var v = timeToMin(elEnd.value);
            if (isNaN(v)) return;
            st.end = v;
            changed(false);
        });
        elGear.addEventListener('click', function () {
            st.custom = !st.custom;
            changed(false);
            (st.custom ? elEnd : elDur).focus();
        });
        $('fcty-open').addEventListener('click', function (e) {
            var c = e.target.closest('.fcty-open-chip');
            if (!c || c.tagName !== 'BUTTON') return;
            st.start = +c.dataset.s;
            st.end = Math.min(+c.dataset.e, st.start + 60);
            changed(false);
        });
        $('fcty-purpose-chips').addEventListener('click', function (e) {
            var c = e.target.closest('.fcty-chip');
            if (!c) return;
            if (c.dataset.val === 'Other') {
                st.other = true;
                st.purpose = elPurpose.value;
            } else {
                st.other = false;
                st.purpose = c.dataset.val;
                elPurpose.value = '';
            }
            elMsg.hidden = true;
            syncControls();
            if (st.other) elPurpose.focus();
        });
        elPurpose.addEventListener('input', function () { st.purpose = elPurpose.value; });
        /* secondary actions: the room's weekly schedule, and reporting a problem with the room */
        $('fcty-view-week').addEventListener('click', function () { openRoomModal(room, currentRoom ? currentRoom.location : ''); });
        $('fcty-res-report').addEventListener('click', function () { openReportIssueForm(room); });

        btnSubmit.addEventListener('click', function () {
            /* ONE short message, never a list */
            function fail(t) { setAlert(elMsg, 'error', 'error', esc(brief(t, 2))); elMsg.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
            elMsg.hidden = true;
            /* Not filled in yet: flash those parts red instead of showing an error */
            var purpose = String(st.purpose || '').trim();
            var missing = [];
            if (!purpose) missing.push(st.other ? elPurpose : $('fcty-purpose-chips'));
            if (quota && quota.rules && quota.rules.letterRequired && isLaterDate() && !docFile) missing.push($('fcty-drop'), $('fcty-doc-cam'));
            if (missing.length) return flashMissing(missing);
            if (st.end <= st.start) return fail('End time must be after the start time.');
            if (isClosedDay(parseYmd(st.date))) return fail('Reservations are not available on ' + closedDaysText() + '. Please choose another day.');
            if (st.end - st.start > MAX_RES_MIN) return fail('A reservation can be at most ' + (MAX_RES_MIN / 60) + (MAX_RES_MIN === 60 ? ' hour' : ' hours') + ' long.');
            if (weekData && clashes().length) return fail('That time is already taken. Pick one of the open times.');
            if (elDate.max && st.date > elDate.max) return fail('Rooms can only be reserved up to ' + advanceLabel() + ' ahead. Please pick an earlier date.');

            btnSubmit.disabled = true;
            btnSubmit.textContent = 'Submitting\u2026';

            var fd = new FormData();
            fd.append('room_id', room.room_id);
            fd.append('reservation_date', st.date);
            fd.append('start_time', minToHHMM(st.start));
            fd.append('end_time', minToHHMM(st.end));
            fd.append('purpose', purpose);
            fd.append('csrf_token', csrf());
            if (docFile) fd.append('document', docFile, docFile.name);

            fetch(apiBase() + 'room-reservation/api/submit-faculty-reserve.php', {
                method: 'POST',
                credentials: 'same-origin',
                body: fd
            })
                .then(function (r) { return r.json(); })
                .then(function (data) {
                    btnSubmit.innerHTML = confirmHTML;
                    syncSubmit();
                    if (data.error) {
                        fail(data.error);
                        if (data.limit_reached) loadQuota();   /* sync the chip + lock the button */
                        return;
                    }

                    weekCache = {};
                    document.dispatchEvent(new CustomEvent('pupsync:reservation-submitted'));

                    if (data.status === 'Declined') {
                        /* Nothing is queued or declined any more; if the server still
                           refuses a slot, just say why and refresh the week view. */
                        fail(data.reason || 'This room could not be reserved for that time.');
                        loadWeek();
                        return;
                    }
                    showDone(data);
                })
                .catch(function () {
                    btnSubmit.innerHTML = confirmHTML;
                    syncSubmit();
                    fail('Network error. Please try again.');
                });
        });

        /* Same-day request in its short review buffer: say what happens, with a live countdown. */
        function bufferNote(data) {
            var secs = Math.max(0, parseInt(data.buffer_seconds, 10) || 0);
            var t = window.PSRoomBuffer ? window.PSRoomBuffer.fmt(secs) : '';
            return '<p>An admin can approve or decline this right away. If nobody acts, it is confirmed automatically in ' +
                '<span class="rb-chip" data-buffer-until="' + esc(data.buffer_until || '') + '" data-buffer-id="' + esc(String(data.reservation_id || '')) + '">' +
                icon('timer') + '<b class="rb-time">' + t + '</b></span>' +
                ' if the room is still free. You\u2019ll see the result in My Activity.</p>';
        }

        function showDone(data) {
            /* Same-day reservations are accepted immediately. A reservation for a later date is "Waiting"
               until an admin decides it. */
            var pending = data.status === 'Waiting';
            $('fcty-tl-pick').classList.remove('is-clash');
            $('fcty-tl-note').className = 'fcty-tl-note';
            $('fcty-tl-note').innerHTML = pending ? icon('hourglass_top') + 'Request sent.' : icon('check_circle') + 'Booked for you.';
            $('fcty-res-main').innerHTML =
                '<div class="fcty-done">' +
                '<div class="fcty-done-badge' + (pending ? ' is-wait' : '') + '">' + icon(pending ? 'hourglass_top' : 'check_circle') + '</div>' +
                '<h4>' + (pending ? 'Request sent' : 'You\u2019re all set') + '</h4>' +
                '<p>' + esc(data.room_name || room.name) + ' \u00b7 ' + longDate(parseYmd(st.date)) + '<br>' +
                minToLabel(st.start) + ' \u2013 ' + minToLabel(st.end) + '</p>' +
                (pending && data.buffered ? bufferNote(data) : pending ? '<p>An admin will review this reservation. You\u2019ll see the decision in My Activity. If it isn\u2019t reviewed in time, it is automatically declined at 12:01 AM on the reservation day.</p>' : '') +
                (!pending && data.reason ? '<p>' + esc(data.reason) + '</p>' : '') +
                (data.attached ? '<p class="fcty-done-note">' + icon('attach_file') + 'Request letter attached</p>' : '') +
                (data.max ? '<p class="fcty-done-note">' + icon('meeting_room') + data.active + ' of ' + data.max + ' rooms reserved</p>' : '') +
                '<div class="fcty-done-actions">' +
                '<button type="button" class="fcty-btn fcty-btn-primary" id="fcty-done-close">Done</button>' +
                '</div></div>';
            $('fcty-done-close').addEventListener('click', function () { closeOverlay(formOverlay); });
            $('fcty-done-close').focus();
            if (quota && data.max) { quota.active = data.active; quota.remaining = Math.max(0, data.max - data.active); renderQuota(); }
        }

        refresh();
        loadWeek();
        serverCheck();
        loadQuota();
    }

    /* ══════════════════════════════════════════════════════════
       REPORT AN ISSUE
    ══════════════════════════════════════════════════════════ */
    function openReportIssueForm(room) {
        var type = '';
        dialogShell('flag', 'Report an issue', room.name,
            '<div class="fcty-form">' +
            alertHTML('fcty-issue-msg', 'error') +
            '<div class="fcty-sub"><span class="fcty-sublabel">What kind of problem?</span>' + chipRow('fcty-issue-types', ISSUE_TYPES) + '</div>' +
            '<div class="fcty-field"><label class="fcty-label" for="fcty-issue-desc">Tell us more</label>' +
            '<textarea id="fcty-issue-desc" class="fcty-input" rows="4" maxlength="950" ' +
            'placeholder="e.g. The projector won\u2019t turn on\u2026"></textarea>' +
            '<span class="fcty-count" id="fcty-issue-count">0 / 950</span></div>' +
            '<p class="fcty-hint">The admin will review your report. The room stays open for booking until they act.</p>' +
            '</div>',
            '<button type="button" class="fcty-btn fcty-btn-ghost" id="fcty-issue-back">' + icon('arrow_back') + 'Back</button>' +
            '<button type="button" class="fcty-btn fcty-btn-primary" id="fcty-issue-submit">' + icon('send') + 'Send report</button>'
        );

        closeOverlay(roomOverlay, true);
        openOverlay(formOverlay, '#fcty-issue-types .fcty-chip');

        var msg = $('fcty-issue-msg'), submit = $('fcty-issue-submit'), ta = $('fcty-issue-desc');
        var sendHTML = icon('send') + 'Send report';

        $('fcty-issue-back').addEventListener('click', backToRoom);
        $('fcty-issue-types').addEventListener('click', function (e) {
            var c = e.target.closest('.fcty-chip');
            if (!c) return;
            type = type === c.dataset.val ? '' : c.dataset.val;   /* tap again to clear */
            setPressed($('fcty-issue-types'), function (x) { return x.dataset.val === type; });
        });
        ta.addEventListener('input', function () { $('fcty-issue-count').textContent = ta.value.length + ' / 950'; });

        submit.addEventListener('click', function () {
            var desc = ta.value.trim();
            if (desc.length < 10) {
                setAlert(msg, 'error', 'error', 'Please describe the issue in at least 10 characters.');
                return;
            }
            submit.disabled = true;
            submit.textContent = 'Sending\u2026';

            fetch(apiBase() + 'room-reservation/api/submit-room-issue.php', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({
                    room_id: room.room_id,
                    description: (type ? '[' + type + '] ' : '') + desc,
                    csrf_token: csrf()
                })
            })
                .then(function (r) { return r.json(); })
                .then(function (d) {
                    submit.disabled = false;
                    submit.innerHTML = sendHTML;
                    if (d.error) { setAlert(msg, 'error', 'error', esc(d.error)); return; }
                    setAlert(msg, 'success', 'check_circle', 'Report sent. The admin will review it shortly.');
                    ta.disabled = true;
                    submit.style.display = 'none';
                })
                .catch(function () {
                    submit.disabled = false;
                    submit.innerHTML = sendHTML;
                    setAlert(msg, 'error', 'error', 'Network error. Please try again.');
                });
        });
    }

    /* ══════════════════════════════════════════════════════════
       INIT
    ══════════════════════════════════════════════════════════ */
    function init() {
        buildingsView = $('fcty-buildings-view');
        if (!buildingsView) return;   /* not on the faculty dashboard */

        roomsView = $('fcty-rooms-view');
        panelsEl = $('fcty-panels');
        floorTabs = $('fcty-floor-tabs');
        roomGrid = $('fcty-rooms-floors');
        switcherEl = $('fcty-switcher');
        roomOverlay = $('fcty-room-modal');
        formOverlay = $('fcty-reservation-panel');

        /* Dialogs live on <body> so the animated tab panel can never clip or offset them */
        document.body.appendChild(roomOverlay);
        document.body.appendChild(formOverlay);

        /* Public hook used by faculty-dashboard.js on first visit to the tab */
        window.PUPSyncFacilities = {
            start: start,

            /* Pull the live room statuses right now (used when the Facilities tab is clicked again). */
            refresh: pollOnce,

            /**
             * Deep-link entry point: navigate to a specific room and optionally
             * open the reservation form pre-filled with date/start/end.
             * Called by faculty-dashboard.js after reading URL hash params set
             * by the AI chatbot mini-form.
             *
             * @param {number|string} roomId
             * @param {string|null}   date   YYYY-MM-DD or null
             * @param {string|null}   startT HH:MM or null
             * @param {string|null}   endT   HH:MM or null
             */
            openRoom: function (roomId, date, startT, endT) {
                var rid = String(roomId);

                function doOpen() {
                    var room = ROOM_INDEX[rid];
                    if (!room) {
                        // Room not in the loaded index — just show the buildings view
                        showBuildingsView();
                        return;
                    }

                    // Navigate to the building that contains this room
                    showRoomsView(room._building_id);

                    // Find the correct floor and render it so the room card exists in the DOM
                    var b = BUILDINGS[activeBuildingId];
                    if (b) {
                        for (var fi = 0; fi < b.floors.length; fi++) {
                            var floorRooms = b.floors[fi].rooms || [];
                            for (var ri = 0; ri < floorRooms.length; ri++) {
                                if (String(floorRooms[ri].room_id) === rid) {
                                    renderFloor(fi);
                                    break;
                                }
                            }
                        }
                    }

                    // Open the room detail modal
                    var locationLabel = '';
                    if (b) {
                        var activeFloor = b.floors[activeFloorIdx];
                        locationLabel = b.name + (activeFloor ? ' \u00b7 ' + activeFloor.label : '');
                    }
                    enterRoom(room, locationLabel);

                    // If date/time provided, pre-fill the reservation form that just opened
                    if (date && startT && endT) {
                        // Wait for the form to finish rendering
                        setTimeout(function () {
                            // Pre-fill the form fields after they're created
                            setTimeout(function () {
                                var elDate = document.getElementById('fcty-res-date');
                                var elStart = document.getElementById('fcty-res-start');
                                var elEnd = document.getElementById('fcty-res-end');

                                if (elDate) {
                                    elDate.value = date;
                                    elDate.dispatchEvent(new Event('change', { bubbles: true }));
                                }
                                if (elStart) {
                                    elStart.value = startT;
                                    elStart.dispatchEvent(new Event('change', { bubbles: true }));
                                }
                                if (elEnd) {
                                    if (![].some.call(elEnd.options, function (o) { return o.value === endT; })) {
                                        var extra = document.createElement('option');
                                        extra.value = endT; extra.textContent = endT;
                                        elEnd.appendChild(extra);
                                    }
                                    elEnd.value = endT;
                                    elEnd.dispatchEvent(new Event('change', { bubbles: true }));
                                }
                            }, 80);
                        }, 50);
                    }
                }

                if (loaded) {
                    doOpen();
                } else {
                    // Facilities not loaded yet — start loading then open
                    start();
                    var waitMs = 0;
                    var waitInterval = setInterval(function () {
                        waitMs += 100;
                        if (loaded) {
                            clearInterval(waitInterval);
                            doOpen();
                        } else if (waitMs > 8000) {
                            clearInterval(waitInterval); // give up after 8 seconds
                        }
                    }, 100);
                }
            }
        };

        /* Buildings → rooms */
        panelsEl.addEventListener('click', function (e) {
            var p = e.target.closest('.fcty-panel[data-building-id]');
            if (p) showRoomsView(p.dataset.buildingId);
        });
        $('fcty-load-retry').addEventListener('click', function () {
            panelsEl.innerHTML = '<div class="fcty-panel is-skeleton"></div><div class="fcty-panel is-skeleton"></div><div class="fcty-panel is-skeleton"></div>';
            start();
        });

        /* Breadcrumb + building switcher */
        $('fcty-rooms-back-facilities').addEventListener('click', function (e) { e.preventDefault(); showBuildingsView(); });
        switcherEl.addEventListener('click', function (e) {
            var b = e.target.closest('.fcty-sw-btn');
            if (b && b.dataset.buildingId !== activeBuildingId) showRoomsView(b.dataset.buildingId);
        });

        /* Floors */
        floorTabs.addEventListener('click', function (e) {
            var tab = e.target.closest('.fcty-floor-tab');
            if (tab) renderFloor(parseInt(tab.dataset.floor, 10));
        });
        floorTabs.addEventListener('keydown', function (e) {
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
            var tabs = floorTabs.querySelectorAll('.fcty-floor-tab');
            var next = (activeFloorIdx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
            renderFloor(next);
            tabs[next].focus();
        });
        $('fcty-only-free').addEventListener('change', function () {
            onlyFree = this.checked;
            renderFloor(activeFloorIdx);
        });

        /* Rooms → details */
        roomGrid.addEventListener('click', function (e) {
            var card = e.target.closest('.fcty-room');
            if (!card || card.disabled) return;
            var room = ROOM_INDEX[card.dataset.roomId];
            if (!room) return;
            var b = BUILDINGS[activeBuildingId];
            var floor = b && b.floors[activeFloorIdx];
            enterRoom(room, b.name + (floor ? ' \u00b7 ' + floor.label : ''));
        });

        /* Room dialog */
        $('fcty-modal-close').addEventListener('click', function () { closeOverlay(roomOverlay); });
        $('fcty-modal-weekly-grid').addEventListener('click', onTimetableClick);
        $('fcty-modal-reserve').addEventListener('click', function () {
            if (!currentRoom) return;
            if (isBlocked(currentRoom.room)) closeOverlay(roomOverlay);
            else returnToForm(currentRoom.room);
        });
        $('fcty-modal-report').addEventListener('click', function () {
            if (currentRoom) openReportIssueForm(currentRoom.room);
        });

        document.addEventListener('keydown', onDocKey);

        /* Leaving the Facilities tab resets everything */
        var panel = $('panel-rooms');

        /* The page can open ALREADY on the Facilities tab (a refresh keeps the screen you were on, and the server
           prints it as the active one). faculty-dashboard.js asks this script to start when it opens the tab, but
           that happens before this init() has created window.PUPSyncFacilities, so the request is lost and the
           building panels (and their photos) would stay on their grey loading placeholders. Start here instead. */
        if (panel && panel.classList.contains('active')) start();

        if (panel && typeof MutationObserver !== 'undefined') {
            new MutationObserver(function () {
                if (panel.classList.contains('active')) return;
                stopPolling();
                closeOverlay(roomOverlay, true);
                closeOverlay(formOverlay, true);
                activeOverlay = null;
                document.body.style.overflow = '';
                showBuildingsView();
            }).observe(panel, { attributes: true, attributeFilter: ['class'] });
        }
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();