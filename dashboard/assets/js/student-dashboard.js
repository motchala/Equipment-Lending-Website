/* ================================================================
   PUPSYNC — STUDENT PORTAL  (student-dashboard.js)

   Flow (one page, with a building/floor/room picker for equipment):
     Home ─ pick a service   (a refresh keeps you on the same screen: see "KEEP THE SCREEN ON REFRESH")
       └─ Details ─ faculty code + name + course, in a pop-up (modal) over Home   (verify)
            ├─ Borrow, faculty code → photo grid → Continue → "Where and when" pop-up (room picker, date, time) → submit → receipt + QR
            └─ Facility             → building → floor → room  → reserve → result

   API contracts are unchanged:
     equipment-booking/api/verify-faculty-code.php
     equipment-booking/api/student-room-options.php
     equipment-booking/api/submit-student-borrow.php
     room-reservation/api/verify-room-code.php       submit-student-reserve.php
================================================================ */
(function () {
    'use strict';

    /* ── Constants ───────────────────────────────────────────── */
    /* Must match STUDENT_COURSES in shared/core/student-courses.php */
    var COURSES = ['BSIT', 'BSCpE', 'BSIE', 'BSBA', 'BSEEd', 'BSEd', 'BSPSY', 'DIT', 'DCET'];
    var OPEN_MIN = 7 * 60;       /* room reservations open at 7:00 AM (loadBorrowRules() applies Settings → Arbitration → Room schedule) */
    var CLOSE_MIN = 20 * 60;     /* … 8:00 PM (server enforces the same) */
    var BORROW_OPEN_MIN = 7 * 60;
    var BORROW_LAST_START_MIN = 19 * 60;
    var STEP_MIN = 60;
    var BORROW_HOURS = [1, 2, 3, 6];
    var BORROW_ADVANCE_DAYS = 14;
    var MAX_STUDENT_ITEMS = 0;   /* most DIFFERENT items in one request (Settings → Arbitration); 0 = not known, no limit shown */
    var ROOM_ADVANCE_DAYS = 21;       /* how far ahead a room can be reserved (Settings → Arbitration; loadBorrowRules() updates it) */
    var BORROW_CLOSE_MIN = 20 * 60;   /* borrowing closes (equipment only; rooms use CLOSE_MIN) */
    /* The six values above are only defaults: loadBorrowRules() replaces them with the booking
       window from Settings → Arbitration, so the pickers match what the server accepts. */
    var EQ_PAGE_SIZE = 20;
    var PURPOSES = ['Lecture', 'Lab session', 'Meeting', 'Exam', 'Seminar'];
    /* Room reservation inputs follow the faculty reservation form (room-reservation/assets/js/fcty-facilities.js) */
    var ROOM_END_MIN = 20 * 60;               /* rooms close at 8:00 PM */
    var ROOM_OPEN_DOW = [1, 2, 3, 4, 5, 6];   /* the days rooms can be reserved, as getDay() numbers (Sunday = 0) */
    var ROOM_MAX_MIN = 13 * 60;               /* longest single reservation */
    var ROOM_STEP_MIN = 30;                   /* start times every 30 minutes */
    var ROOM_DURATIONS = [60, 120, 180, 360]; /* 1 / 2 / 3 / 6 hours */
    var DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    var QR_SRC = 'https://cdn.jsdelivr.net/npm/qrcode/build/qrcode.min.js';
    var RECEIPT_KEY = 'pup_last_receipt';
    var ROOM_RECEIPT_KEY = 'pup_last_room_receipt';
    var SNAP_KEY = 'pup_student_view';   /* sessionStorage: the screen + entries to bring back after a refresh */
    /* Longest name the Student Portal accepts (spaces count, runs of spaces count once). Validation only: the form
       shows no hint. Keep equal to STUDENT_NAME_MAX_LENGTH in shared/core/student-name.php. */
    var STUDENT_NAME_MAX = 50;

    var URLS = {
        verifyFaculty: 'equipment-booking/api/verify-faculty-code.php',
        verifyRoom: 'room-reservation/api/verify-room-code.php',
        studentRooms: 'equipment-booking/api/student-room-options.php',
        borrowRules: 'equipment-booking/api/borrow-rules.php',
        borrow: 'equipment-booking/api/submit-student-borrow.php',
        requestStatus: 'equipment-booking/api/student-request-status.php',
        reserve: 'room-reservation/api/submit-student-reserve.php',
        roomStatus: 'room-reservation/api/student-room-status.php',
        roomSchedule: 'room-reservation/api/student-room-schedule.php',
        slotStatus: 'equipment-booking/api/student-slot-status.php'
    };

    /* ── Small helpers ───────────────────────────────────────── */
    function $(id) { return document.getElementById(id); }
    function esc(s) {
        return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    /* A random UUID-shaped id that ties the items of one request together */
    function newBatchId() {
        var b = new Uint8Array(16);
        try { (window.crypto || window.msCrypto).getRandomValues(b); }
        catch (e) { for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256); }
        b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
        var h = Array.prototype.map.call(b, function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join('');
        return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
    }
    function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }
    function pad(n) { return n < 10 ? '0' + n : '' + n; }
    // Manila's fixed UTC+08 clock; the date object is only a local calendar anchor.
    function manilaNow() {
        var shifted = new Date(Date.now() + 8 * 60 * 60 * 1000);
        return {
            date: new Date(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), 12),
            minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
        };
    }
    function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
    function todayStr() { return ymd(manilaNow().date); }
    function addDays(d, n) { var x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; }
    function parseYmd(s) { var p = String(s).split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
    function niceDate(s) {
        var d = parseYmd(s);
        return isNaN(d.getTime()) ? s : d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    }
    function minToHHMM(m) { return pad(Math.floor(m / 60)) + ':' + pad(m % 60); }
    function minToLabel(m) {
        var h = Math.floor(m / 60), mm = m % 60;
        return ((h % 12) || 12) + ':' + pad(mm) + ' ' + (h >= 12 ? 'PM' : 'AM');
    }
    function hhmmToMin(t) { var p = String(t).split(':'); return (+p[0]) * 60 + (+p[1]); }
    function nowMin() { return manilaNow().minutes; }
    function icon(name) { return '<span class="material-symbols-outlined" aria-hidden="true">' + name + '</span>'; }
    function toInt(v, d) { var n = parseInt(v, 10); return isNaN(n) ? (d || 0) : n; }
    function isSunday(dateStr) { return parseYmd(dateStr).getDay() === 0; }
    function borrowClockLabel(min) {
        var h = Math.floor(min / 60) % 24, m = min % 60;
        return ((h % 12) || 12) + ':' + pad(m) + ' ' + (h < 12 ? 'AM' : 'PM');
    }
    function borrowClosedMsg() {
        return 'Same-day borrowing is unavailable after ' + borrowClockLabel(BORROW_LAST_START_MIN) + '. Choose a later date.';
    }
    function borrowAheadMsg() {
        return 'Choose today or a non-Sunday date within the next ' + BORROW_ADVANCE_DAYS + ' days.';
    }
    function loadBorrowRules() {
        if (!window.fetch) return Promise.resolve();
        return fetch(URLS.borrowRules, { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {
            if (!j || !j.ok || !j.rules) return;
            var r = j.rules;
            BORROW_OPEN_MIN = hhmmToMin(r.dayStart);
            BORROW_LAST_START_MIN = hhmmToMin(r.lastStart);
            BORROW_CLOSE_MIN = hhmmToMin(r.dayEnd);
            if (r.durationHours && r.durationHours.length) BORROW_HOURS = r.durationHours.map(Number);
            if (r.maxAhead) BORROW_ADVANCE_DAYS = +r.maxAhead;
            if (r.roomMaxAdvanceDays) ROOM_ADVANCE_DAYS = +r.roomMaxAdvanceDays;
            if (r.roomDayStart) OPEN_MIN = hhmmToMin(r.roomDayStart);
            if (r.roomDayEnd) ROOM_END_MIN = hhmmToMin(r.roomDayEnd);
            if (r.roomOpenDays && r.roomOpenDays.length) ROOM_OPEN_DOW = r.roomOpenDays.map(function (n) { return n % 7; });
            if (r.roomMaxHours) ROOM_MAX_MIN = +r.roomMaxHours * 60;
            if (r.maxStudentItems) MAX_STUDENT_ITEMS = +r.maxStudentItems;
            if ($('eqSummary')) updateSummary();   /* the grid may already be on screen: show the limit on it */
        }).catch(function () { /* keep the defaults */ });
    }
    /* Latest date a room can be reserved (Settings → Arbitration → Book ahead) */
    function roomMaxDate() { return ymd(addDays(manilaNow().date, ROOM_ADVANCE_DAYS)); }
    function roomAdvanceMsg() {
        var w = Math.round(ROOM_ADVANCE_DAYS / 7);
        return 'Rooms can only be reserved up to ' + w + (w === 1 ? ' week' : ' weeks') + ' ahead.';
    }
    function borrowDates() {
        var dates = [];
        for (var offset = 0; offset <= BORROW_ADVANCE_DAYS; offset++) {
            var date = ymd(addDays(manilaNow().date, offset));
            if (offset > 0 && isSunday(date)) continue;
            var available = offset !== 0 || (!isSunday(date) && nowMin() <= BORROW_LAST_START_MIN);
            dates.push({
                value: date,
                available: available,
                label: offset === 0 ? 'Today · ' + niceDate(date) : niceDate(date)
            });
        }
        return dates;
    }
    function studentStartTimes(dateStr, duration) {
        var isToday = dateStr === todayStr();
        var start = isToday ? Math.max(BORROW_OPEN_MIN, Math.ceil(nowMin() / STEP_MIN) * STEP_MIN) : BORROW_OPEN_MIN;
        var times = [];
        for (var minute = start; minute <= BORROW_LAST_START_MIN && minute + duration * 60 <= BORROW_CLOSE_MIN; minute += STEP_MIN) {
            times.push(minToHHMM(minute));
        }
        return times;
    }
    function studentDateOptions() {
        var dates = borrowDates();
        var firstAvailable = dates.find(function (date) { return date.available; });
        return '<option value="" disabled' + (!firstAvailable ? ' selected' : '') + '>Choose a borrowing date</option>' +
            dates.map(function (date) {
                return '<option value="' + date.value + '"' + (date.available ? '' : ' disabled') +
                    (firstAvailable === date ? ' selected' : '') + '>' + esc(date.label) + '</option>';
            }).join('');
    }
    function studentTimeOptions(dateStr, duration, selected) {
        var times = dateStr ? studentStartTimes(dateStr, duration) : [];
        var chosen = times.indexOf(selected) !== -1 ? selected : (times[0] || '');
        var html = '<option value="" disabled' + (!chosen ? ' selected' : '') + '>Choose a start time</option>';
        return html + times.map(function (time) {
            return '<option value="' + time + '"' + (chosen === time ? ' selected' : '') + '>' + esc(minToLabel(hhmmToMin(time))) + '</option>';
        }).join('');
    }
    function studentDurationOptions(dateStr, time, selected) {
        var start = time ? hhmmToMin(time) : BORROW_OPEN_MIN;
        return '<option value="" disabled' + (!selected ? ' selected' : '') + '>Choose duration</option>' +
            BORROW_HOURS.map(function (hours) {
                var disabled = !dateStr || start + hours * 60 > BORROW_CLOSE_MIN;
                return '<option value="' + hours + '"' + (selected === hours ? ' selected' : '') +
                    (disabled ? ' disabled' : '') + '>' + hours + ' ' + (hours === 1 ? 'hour' : 'hours') + '</option>';
            }).join('');
    }
    function scheduleFields(prefix) {
        return '<div class="st-row st-borrow-schedule">' +
            '<div class="st-field"><label for="' + prefix + 'Date">Borrow date <span class="st-star">*</span>' +
            ' <span class="material-symbols-outlined st-borrow-info" id="' + prefix + 'TodayInfo" title="" aria-label="" tabindex="0" hidden>error</span>' +
            '</label><select class="st-input" id="' + prefix + 'Date">' + studentDateOptions() + '</select></div>' +
            '<div class="st-field"><label for="' + prefix + 'StartTime">Start time <span class="st-star">*</span></label>' +
            '<select class="st-input" id="' + prefix + 'StartTime"></select></div>' +
            '<div class="st-field"><label for="' + prefix + 'Duration">Duration <span class="st-star">*</span></label>' +
            '<select class="st-input" id="' + prefix + 'Duration">' + studentDurationOptions(todayStr(), '', 1) + '</select></div>' +
            '</div>';
    }
    function syncStudentSchedule(prefix) {
        var date = $(prefix + 'Date');
        if (!date) return;
        var today = borrowDates()[0];
        var reason = isSunday(today.value) ? 'sunday' : nowMin() > BORROW_LAST_START_MIN ? 'closed' : '';
        var state = today.value + ':' + reason;
        if (date.getAttribute('data-schedule-state') === state) {
            refreshStudentSchedule(prefix);
            return;
        }
        var selected = date.value;
        date.innerHTML = studentDateOptions();
        var selectedDate = borrowDates().find(function (entry) { return entry.value === selected; });
        if (selectedDate && selectedDate.available) date.value = selected;
        date.setAttribute('data-schedule-state', state);
        var info = $(prefix + 'TodayInfo');
        if (info) {
            var message = reason === 'sunday'
                ? 'Same-day borrowing is unavailable on Sundays. Choose a later date.'
                : borrowClosedMsg();
            info.hidden = !reason;
            info.title = reason ? message : '';
            info.setAttribute('aria-label', reason ? message : '');
        }
        refreshStudentSchedule(prefix);
    }
    function refreshStudentSchedule(prefix) {
        var date = $(prefix + 'Date');
        var time = $(prefix + 'StartTime');
        var duration = $(prefix + 'Duration');
        if (!date || !time || !duration) return;
        var previousTime = time.value;
        var previousDuration = toInt(duration.value);
        time.innerHTML = studentTimeOptions(date.value, previousDuration || 1, previousTime);
        var selectedTime = time.value;
        duration.innerHTML = studentDurationOptions(date.value, selectedTime, previousDuration);
        if (duration.value === '' && duration.options.length > 1) {
            duration.value = duration.options[1].value;
        }
    }
    function scheduleReturn(date, time, duration) {
        var endMinutes = hhmmToMin(time) + duration * 60;
        return date + ' ' + minToHHMM(endMinutes);
    }
    function scheduleMode(date) { return date === todayStr() ? 'today' : 'future'; }

    /* Image paths come from the database as "uploads/…", "assets/…", or Cloudinary URLs. */
    function safeImg(p) {
        p = String(p == null ? '' : p).trim();
        if (!p) return '';
        // Cloudinary absolute URLs are the only allowed external URLs
        if (/^https:\/\/res\.cloudinary\.com\//i.test(p)) return p;
        // Block absolute paths, traversal, and any other protocol
        if (p.charAt(0) === '/' || p.indexOf('\\') !== -1 || p.indexOf('..') !== -1 ||
            /^[a-z][a-z0-9+.\-]*:/i.test(p)) return '';
        return encodeURI(p);
    }
    /* Photo layered over a placeholder icon: if the file is missing the <img> removes itself
       (see the capture-phase error listener in init) and the placeholder shows through. */
    function photo(path, alt, ph) {
        /* An equipment item with no photo (e.g. imported from the sheet) shows the shared default picture */
        var src = safeImg(path) || ((!ph || ph === 'inventory_2') ? safeImg('uploads/default.png') : '');
        return '<span class="st-ph">' + icon(ph || 'inventory_2') + '</span>' +
            (src ? '<img src="' + esc(src) + '" alt="' + esc(alt || '') + '" loading="lazy" data-fallback="1">' : '');
    }

    function readReply(r) {
        return r.text().then(function (t) {
            try { return JSON.parse(t); }
            catch (e) { return { error: 'The server sent an unexpected reply. Please try again.' }; }
        });
    }
    function netError() {
        return { error: 'Network error. Please check your connection and try again.' };
    }

    function post(url, body) {
        return fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            credentials: 'same-origin'
        }).then(readReply).catch(netError);
    }

    /* Same as post(), but sends the optional request letter along (multipart) when there is one. */
    function postWithLetter(url, body, file) {
        if (!file) return post(url, body);
        var fd = new FormData();
        Object.keys(body).forEach(function (k) { fd.append(k, String(body[k])); });
        fd.append('document', file, file.name);
        return fetch(url, { method: 'POST', body: fd, credentials: 'same-origin' }).then(readReply).catch(netError);
    }

    /* Request letter: optional, recommended only for a later date. Returns { file, error }. */
    var LETTER_HTML = function (id, text, always) {
        /* always = shown for every date (the room reservation form); otherwise only for a later date.
           Two icon buttons side by side: pick a file (the hidden file input) or take a photo (letter-camera.js). */
        return '<div class="st-field" id="' + id + 'Wrap"' + (always ? ' data-always="1"' : ' hidden') + '>' +
            '<span class="st-label">Request letter <span class="st-hint" style="display:inline">(' + (always ? 'optional' : 'recommended') + ')</span></span>' +
            '<div class="st-letter-pair">' +
            '<button type="button" class="st-letter-btn" id="' + id + 'Pick" data-action="letter-pick" data-for="' + id + '" aria-label="Upload a file" title="Upload a file">' + icon('upload_file') + '</button>' +
            '<button type="button" class="st-letter-btn" id="' + id + 'Cam" data-letter-camera="' + id + '" aria-label="Take a photo of the letter" title="Take a photo of the letter">' + icon('photo_camera') + '</button>' +
            '</div>' +
            '<input type="file" class="st-sr-only" id="' + id + '" tabindex="-1" accept=".pdf,.jpg,.jpeg,.png,.webp">' +
            '<div class="st-letter-file" id="' + id + 'File" hidden></div>' +
            '<p class="st-hint">' + text + ' PDF, JPG, PNG or WEBP, up to 5 MB.</p></div>';
    };
    /* Shows the chosen file's name (with a remove button) under the two icons */
    function letterShow(id) {
        var input = $(id), box = $(id + 'File');
        if (!input || !box) return;
        var f = input.files && input.files[0];
        box.hidden = !f;
        box.innerHTML = f ? icon('description') + '<span class="st-letter-name">' + esc(f.name) + '</span>' +
            '<button type="button" class="st-icon-btn" data-action="letter-clear" data-for="' + id + '" aria-label="Remove the file" title="Remove the file">' + icon('close') + '</button>' : '';
    }
    function syncLetter(id, dateStr) {
        var wrap = $(id + 'Wrap'), input = $(id);
        if (!wrap || wrap.hasAttribute('data-always')) return;
        var later = !!dateStr && dateStr > todayStr();
        wrap.hidden = !later;
        if (!later && input) { input.value = ''; letterShow(id); }   /* a same-day request never carries a letter */
    }
    function pickLetter(id, dateStr) {
        var input = $(id);
        var wrapEl = $(id + 'Wrap'), always = !!(wrapEl && wrapEl.hasAttribute('data-always'));
        if (!input || !input.files || !input.files[0] || (!always && !(dateStr > todayStr()))) return { file: null, error: '' };
        var f = input.files[0];
        if (!/\.(pdf|jpe?g|png|webp)$/i.test(f.name)) return { file: null, error: 'The request letter must be a PDF, JPG, PNG or WEBP file.' };
        if (f.size > 5 * 1024 * 1024) return { file: null, error: 'The request letter is too large. Maximum size is 5 MB.' };
        return { file: f, error: '' };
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

    /* Something not filled in yet is shown, not explained: the field flashes red for about a second (same
       fade as a Next steps entry in the faculty My Activity, in red). The CSS animation fades it out by itself;
       the class is taken off afterwards only to tidy up, and put back from scratch on the next try. */
    var FLASH_MS = 1200;
    function flashFields(list) {
        list = (list || []).filter(Boolean);
        if (!list.length) return;
        list.forEach(function (el) { el.classList.remove('st-flash'); });
        void list[0].offsetWidth;
        list.forEach(function (el) { el.classList.add('st-flash'); });
        setTimeout(function () { list.forEach(function (el) { el.classList.remove('st-flash'); }); }, FLASH_MS + 100);
        var calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (list[0].scrollIntoView) list[0].scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' });
        if (list[0].tagName === 'INPUT' && list[0].type === 'text') list[0].focus({ preventScroll: true });
    }

    /* The one error line of a form: one to two sentences, never a list. */
    function showAlert(id, msg) {
        var el = $(id);
        if (!el) return;
        if (id === 'flowError') slotNote('');   /* one red banner at a time: the slot warning gives way to the real error */
        el.innerHTML = icon('error') + '<span></span>';
        el.lastChild.textContent = brief(msg, 2);
        el.hidden = false;
        if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    function hideAlert(id) { var el = $(id); if (el) el.hidden = true; }

    function setBusy(btn, busy, label) {
        if (!btn) return;
        if (busy) {
            if (btn.getAttribute('data-html') == null) btn.setAttribute('data-html', btn.innerHTML);
            btn.disabled = true;
            btn.innerHTML = '<span class="st-spin"></span>' + esc(label);
        } else {
            btn.disabled = false;
            if (btn.getAttribute('data-html') != null) {
                btn.innerHTML = btn.getAttribute('data-html');
                btn.removeAttribute('data-html');
            }
        }
    }

    /* ══════════════════════════════════════════════════════════
       STATE
    ══════════════════════════════════════════════════════════ */
    var st = fresh();
    var nav = { screen: 'home' };   /* which screen is showing (+ what it needs to be redrawn); saved for refresh */

    function fresh() {
        return {
            service: null,      /* 'borrow' | 'facility'                          */
            kind: null,         /* 'faculty' | 'room' (what the code was)           */
            verified: null,     /* verify response + the student's own details     */
            vKey: '',           /* identifies the inputs that produced `verified`  */
            inv: [],            /* equipment list (faculty-code borrow)            */
            invMap: {},         /* item_name → item                                */
            cart: {},           /* item_name → quantity                            */
            eqPage: 1,          /* current equipment-grid page                       */
            done: [],           /* requests already accepted by the server          */
            batchId: '',        /* shared by every item of one request (one Claim QR) */
            where: null,        /* room / dates locked in after the first accept   */
            query: '',
            cat: '',
            fac: { buildings: [], bid: null, floor: 0, room: null },
            roomPicker: { rooms: null, buildings: [], bid: null, floor: 0, target: '' },
            receipt: null
        };
    }

    /* ══════════════════════════════════════════════════════════
       VIEWS + STEPS
    ══════════════════════════════════════════════════════════ */
    var VIEWS = ['home', 'details', 'flow'];

    function setStep(n) {
        var ol = $('steps');
        if (!ol) return;
        ol.hidden = !n;
        for (var i = 0; i < ol.children.length; i++) {
            var li = ol.children[i];
            li.classList.toggle('is-active', i === n - 1);
            li.classList.toggle('is-done', i < n - 1);
            if (i === n - 1) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
        }
    }

    function show(name, step) {
        if (name !== 'flow') nav = { screen: name };
        /* The details form is a pop-up (modal) over the home screen; every other screen replaces the one before it */
        var popup = (name === 'details');
        VIEWS.forEach(function (v) { $('view-' + v).hidden = popup ? (v === 'flow') : (v !== name); });
        document.body.classList.toggle('st-modal-open', popup);
        setStep(popup ? 0 : (step || 0));
        window.scrollTo(0, 0);
        var h = $('view-' + name).querySelector('h1, h2');
        if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
        if (name !== 'home') pushFlowEntry();
        schedulePersist();
    }

    function flow(html, step) {
        $('view-flow').innerHTML = html;
        show('flow', step);
    }

    function goHome(fromBrowserBack) {
        st = fresh();
        $('detailsForm').reset();
        hideAlert('detailsError');
        show('home', 0);
        loadReceiptBanner();
        if (!fromBrowserBack) popFlowEntry();
    }

    /* ══════════════════════════════════════════════════════════
       HOME + DETAILS
    ══════════════════════════════════════════════════════════ */
    function startService(service) {
        st = fresh();
        st.service = service;
        applyService(service);
        hideAlert('detailsError');
        show('details', 1);
        var code = $('facultyCode');
        if (code) setTimeout(function () { code.focus({ preventScroll: true }); }, 60);
    }

    function applyService(service) {
        var borrow = service === 'borrow';
        $('detailsTitle').textContent = borrow ? 'Borrow equipment' : 'Reserve a facility';
        $('detailsIcon').textContent = borrow ? 'inventory_2' : 'meeting_room';
        $('codeLabel').textContent = 'Faculty code';
        $('codeHint').textContent = 'Ask your faculty for their one-time code.';
        $('stepChooseLabel').textContent = borrow ? 'Equipment' : 'Facility';
    }

    function onVerify(e) {
        e.preventDefault();
        hideAlert('detailsError');
        var code = $('facultyCode').value.trim();
        var name = $('studentName').value.trim();
        var id = '';
        var course = $('studentCourse').value.trim();
        /* Not filled in yet: those fields flash red (no message), all at once */
        var missing = [];
        if (!code) missing.push($('facultyCode'));
        if (!name) missing.push($('studentName'));
        if (!course) missing.push($('studentCourse'));
        if (missing.length) return flashFields(missing);
        if (Array.from(name.replace(/\s+/g, ' ')).length > STUDENT_NAME_MAX) return showAlert('detailsError', 'Your name is too long. Please check it and try again.');

        /* Facilities and equipment both take the faculty code (the facility one goes to its own check). */
        var kind = st.service === 'facility' ? 'room' : 'faculty';
        var key = [kind, code, name, id, course].join('|');

        /* Coming back to this form and pressing Verify again with the same details re-uses the earlier
           result, so the faculty is not emailed a second "student is about to borrow" notice. */
        if (st.verified && st.vKey === key) { enterChoose(); return; }

        var url = kind === 'room' ? URLS.verifyRoom : URLS.verifyFaculty;
        var btn = $('btnVerifyCode');
        setBusy(btn, true, 'Verifying…');

        post(url, { code: code, student_name: name, student_course: course }).then(function (data) {
            setBusy(btn, false);
            if (data.error) return showAlert('detailsError', data.error);
            st.kind = kind;
            st.vKey = key;
            st.verified = {};
            Object.keys(data).forEach(function (k) { st.verified[k] = data[k]; });
            st.verified.student_name = name;
            st.verified.student_course = course;
            enterChoose();
        });
    }

    function enterChoose() {
        if (st.kind === 'room') renderFacility();
        else renderBorrow();
    }

    /* ══════════════════════════════════════════════════════════
       BORROW — faculty code → photo grid
    ══════════════════════════════════════════════════════════ */
    function renderBorrow() {
        nav = { screen: 'borrow' };
        var v = st.verified;
        st.inv = Array.isArray(v.inventory) ? v.inventory : [];
        st.invMap = {};
        st.inv.forEach(function (i) { st.invMap[i.item_name] = i; });
        st.query = '';
        st.cat = '';
        st.eqPage = 1;

        var cats = [];
        st.inv.forEach(function (i) { if (i.category && cats.indexOf(i.category) === -1) cats.push(i.category); });
        cats.sort();

        var tools = '';
        if (st.inv.length) {
            tools = '<div class="st-tools">' +
                '<label class="st-search">' + icon('search') +
                '<input type="search" id="eqSearch" placeholder="Search equipment" autocomplete="off" aria-label="Search equipment"></label>' +
                (cats.length > 1
                    ? '<div class="st-chips" id="eqCats" role="group" aria-label="Categories">' +
                    '<button type="button" class="st-chip" data-action="eq-cat" data-cat="" aria-pressed="true">All</button>' +
                    cats.map(function (c) {
                        return '<button type="button" class="st-chip" data-action="eq-cat" data-cat="' + esc(c) + '" aria-pressed="false">' + esc(c) + '</button>';
                    }).join('') + '</div>'
                    : '') +
                '</div>';
        }

        flow(
            '<div class="st-pagehead">' +
            '<button type="button" class="st-link" data-action="back-details">' + icon('arrow_back') + 'Back</button>' +
            '<h2 class="st-h2">Choose equipment</h2>' +
            '<p class="st-sub">Authorized by <strong>' + esc(v.faculty_name) + '</strong> &middot; tap <em>Add</em> on what you need.</p>' +
            '</div>' +
            tools +
            '<div class="st-eq-grid" id="eqGrid"></div>' +
            '<div class="st-pagination" id="eqPagination" hidden>' +
            '<div class="st-pagination-info" id="eqPageInfo" aria-live="polite"></div>' +
            '<nav class="st-pagination-controls" aria-label="Equipment pages">' +
            '<button type="button" class="st-pagination-btn" data-action="eq-page-prev" aria-label="Previous page">' + icon('chevron_left') + '</button>' +
            '<div class="st-pagination-numbers" id="eqPageNumbers"></div>' +
            '<button type="button" class="st-pagination-btn" data-action="eq-page-next" aria-label="Next page">' + icon('chevron_right') + '</button>' +
            '</nav></div>' +
            '<div class="st-submitbar">' +
            '<div class="st-submit-sum" id="eqSummary"></div>' +
            '<button type="button" class="st-btn st-btn-primary" id="btnOpenBorrow" data-action="open-borrow-modal">Continue' + icon('arrow_forward') + '</button>' +
            '</div>' +
            /* "Where and when" is a pop-up (modal) form opened by Continue */
            '<div class="st-modal" id="borrowModal" role="dialog" aria-modal="true" aria-labelledby="borrowModalTitle" hidden>' +
            '<form class="st-modal-card is-wide" id="borrowForm" novalidate>' +
            '<div class="st-card-head"><span class="st-tile" aria-hidden="true">' + icon('event') + '</span>' +
            '<div><h3 class="st-h2" id="borrowModalTitle">Where and when</h3><p class="st-sub">Tell us where you will use it and for how long.</p></div>' +
            '<button type="button" class="st-icon-btn st-modal-close" data-action="close-borrow-modal" aria-label="Close" title="Close">' + icon('close') + '</button></div>' +
            '<div class="st-alert is-error" id="flowError" role="alert" hidden></div>' +
            '<div class="st-field"><label for="borrowRoomPicker">Room / location <span class="st-star">*</span></label>' +
            '<input type="hidden" id="borrowRoomId"><input type="hidden" id="borrowRoom">' +
            '<button type="button" class="st-room-choice" id="borrowRoomPicker" data-action="open-student-room-picker" data-target="borrow">' +
            icon('location_on') + '<span id="borrowRoomLabel">Choose a building and room</span>' + icon('expand_more') + '</button></div>' +
            scheduleFields('borrow') +
            '<div class="st-alert is-error" id="slotNote" role="status" aria-live="polite" hidden></div>' +
            LETTER_HTML('borrowLetter', 'Recommended when borrowing on a later date. You can still submit without one.') +
            '<div class="st-alert is-note">' + icon('info') + '<span>Each item creates its own request. Your faculty will be notified.</span></div>' +
            '<div class="st-actions">' +
            '<button type="button" class="st-btn st-btn-ghost" data-action="close-borrow-modal">Cancel</button>' +
            '<button type="submit" class="st-btn st-btn-primary" id="btnSubmitBorrow">' + icon('send') + 'Submit request</button>' +
            '</div>' +
            '</form></div>' +
            roomPickerHTML(), 2);

        refreshStudentSchedule('borrow');
        syncStudentSchedule('borrow');
        renderEqGrid();
        updateSummary();
    }

    function eqCardHTML(item) {
        var name = item.item_name;
        var max = toInt(item.quantity);
        var isDone = isDoneName(name);
        var qty = st.cart[name] || 0;
        var selected = isDone || qty > 0;
        var foot;
        if (isDone) {
            foot = '<span class="st-eq-done">' + icon('check_circle') + 'Submitted</span>';
        } else if (qty > 0) {
            foot = '<div class="st-stepper">' +
                '<button type="button" class="st-step-btn" data-action="eq-dec" aria-label="One less"' + (qty <= 1 ? ' disabled' : '') + '>&minus;</button>' +
                '<input type="number" class="st-step-input" data-eq-qty min="1" max="' + max + '" value="' + qty + '" inputmode="numeric" aria-label="Quantity of ' + esc(name) + '">' +
                '<button type="button" class="st-step-btn" data-action="eq-inc" aria-label="One more"' + (qty >= max ? ' disabled' : '') + '>+</button>' +
                '</div>' +
                '<button type="button" class="st-icon-btn" data-action="eq-remove" aria-label="Remove ' + esc(name) + '">' + icon('delete') + '</button>';
        } else {
            var limited = atItemLimit();
            foot = '<button type="button" class="st-btn st-btn-soft st-btn-block st-btn-sm" data-action="eq-add"' +
                (limited ? ' disabled title="' + esc(limitTitle()) + '"' : '') + '>' + addBtnHTML(limited) + '</button>';
        }
        return '<article class="st-eq' + (selected ? ' is-selected' : '') + '" data-name="' + esc(name) + '">' +
            '<div class="st-eq-img">' + photo(item.image_path, name, 'inventory_2') +
            '<span class="st-eq-stock">' + icon('check_circle') + max + ' available</span>' +
            '<span class="st-eq-tick">' + icon('check') + '</span></div>' +
            '<div class="st-eq-body"><h3 class="st-eq-name">' + esc(name) + '</h3>' +
            '<p class="st-eq-cat">' + esc(item.category || 'Equipment') + '</p></div>' +
            '<div class="st-eq-foot">' + foot + '</div></article>';
    }

    function renderEqGrid() {
        var grid = $('eqGrid');
        if (!grid) return;
        var q = st.query.trim().toLowerCase();
        var list = st.inv.filter(function (i) {
            if (st.cat && i.category !== st.cat) return false;
            return !q || String(i.item_name).toLowerCase().indexOf(q) !== -1 ||
                String(i.category || '').toLowerCase().indexOf(q) !== -1;
        });
        if (!list.length) {
            grid.innerHTML = '<div class="st-empty">' + icon('inventory_2') +
                '<strong>' + (st.inv.length ? 'No equipment matches your search' : 'No equipment available right now') + '</strong>' +
                '<span>' + (st.inv.length ? 'Try a different word or category.' : 'Please check with the Admin Office.') + '</span></div>';
            renderEqPagination(0, 0, 1);
            return;
        }
        var pages = Math.ceil(list.length / EQ_PAGE_SIZE);
        st.eqPage = Math.min(Math.max(st.eqPage, 1), pages);
        var start = (st.eqPage - 1) * EQ_PAGE_SIZE;
        var end = Math.min(start + EQ_PAGE_SIZE, list.length);
        grid.innerHTML = list.slice(start, end).map(eqCardHTML).join('');
        renderEqPagination(list.length, start, end);
    }

    function renderEqPagination(total, start, end) {
        var pager = $('eqPagination');
        var info = $('eqPageInfo');
        var numbers = $('eqPageNumbers');
        var previous = document.querySelector('[data-action="eq-page-prev"]');
        var next = document.querySelector('[data-action="eq-page-next"]');
        if (!pager || !numbers) return;
        var pages = Math.max(1, Math.ceil(total / EQ_PAGE_SIZE));
        pager.hidden = total <= 10;
        if (info) info.textContent = total
            ? 'Showing ' + (start + 1) + '\u2013' + end + ' of ' + total
            : 'No results';
        if (previous) previous.disabled = st.eqPage <= 1;
        if (next) next.disabled = st.eqPage >= pages;
        numbers.textContent = '';
        var pageList = [1, pages, st.eqPage - 1, st.eqPage, st.eqPage + 1]
            .filter(function (page, index, list) {
                return page >= 1 && page <= pages && list.indexOf(page) === index;
            })
            .sort(function (a, b) { return a - b; });
        var last = 0;
        pageList.forEach(function (page) {
            if (page - last > 1) {
                var gap = document.createElement('span');
                gap.className = 'st-pagination-gap';
                gap.textContent = '\u2026';
                numbers.appendChild(gap);
            }
            var button = document.createElement('button');
            button.type = 'button';
            button.className = 'st-pagination-number' + (page === st.eqPage ? ' is-active' : '');
            button.setAttribute('data-action', 'eq-page');
            button.setAttribute('data-page', String(page));
            button.setAttribute('aria-label', 'Page ' + page);
            button.textContent = String(page);
            if (page === st.eqPage) {
                button.setAttribute('aria-current', 'page');
            }
            numbers.appendChild(button);
            last = page;
        });
    }

    function findCard(name) {
        var grid = $('eqGrid');
        if (!grid) return null;
        var cards = grid.querySelectorAll('.st-eq');
        for (var i = 0; i < cards.length; i++) {
            if (cards[i].getAttribute('data-name') === name) return cards[i];
        }
        return null;
    }

    /* Re-draw ONE card (the other photos and the scroll position stay untouched) and, if asked,
       put keyboard focus back on a control inside the new card. */
    function refreshCard(name, focusSel) {
        var grid = $('eqGrid'), item = st.invMap[name], old = findCard(name);
        if (!grid || !item || !old) { updateSummary(); return; }
        var tmp = document.createElement('div');
        tmp.innerHTML = eqCardHTML(item);
        var fresh = tmp.firstChild;
        if (old.parentNode === grid) grid.replaceChild(fresh, old);
        updateSummary();
        if (focusSel) {
            var f = fresh.querySelector(focusSel);
            if (f) f.focus({ preventScroll: true });
        }
    }

    function setQty(name, qty) {
        var item = st.invMap[name];
        if (!item || isDoneName(name)) return;
        var max = toInt(item.quantity, 1);
        if (!st.cart[name] && atItemLimit()) return;   /* a new, different item past the limit */
        qty = Math.max(1, Math.min(max, toInt(qty, 1)));
        var had = !!st.cart[name];
        st.cart[name] = qty;
        var card = findCard(name);
        var input = card && card.querySelector('[data-eq-qty]');
        if (had && input) {
            /* already in the cart: adjust the stepper in place (no re-render, focus is kept) */
            input.value = qty;
            card.querySelector('[data-action="eq-dec"]').disabled = qty <= 1;
            card.querySelector('[data-action="eq-inc"]').disabled = qty >= max;
            updateSummary();
        } else {
            refreshCard(name, '[data-eq-qty]');
        }
    }

    function pendingItems() {
        var out = [];
        Object.keys(st.cart).forEach(function (n) { if (!isDoneName(n)) out.push({ name: n, qty: st.cart[n] }); });
        return out;
    }
    function isDoneName(n) { return st.done.some(function (d) { return d.equipment === n; }); }

    /* The most DIFFERENT items one student request can hold. Items already submitted from this cart count too
       (the server counts the whole bundle), so the limit is checked against everything in the cart. */
    function atItemLimit() { return MAX_STUDENT_ITEMS > 0 && Object.keys(st.cart).length >= MAX_STUDENT_ITEMS; }
    function limitTitle() { return 'Up to ' + plural(MAX_STUDENT_ITEMS, 'different item') + ' per request'; }
    function addBtnHTML(limited) { return limited ? icon('block') + 'Limit reached' : icon('add') + 'Add'; }
    /* Cards that are not in the cart: switch their Add button off / on as the cart reaches / leaves the limit */
    function syncItemLimit() {
        var limited = atItemLimit();
        Array.prototype.forEach.call(document.querySelectorAll('#eqGrid .st-eq:not(.is-selected) [data-action="eq-add"]'), function (b) {
            if (b.disabled === limited) return;
            b.disabled = limited;
            b.innerHTML = addBtnHTML(limited);
            if (limited) b.setAttribute('title', limitTitle()); else b.removeAttribute('title');
        });
    }

    function updateSummary() {
        var el = $('eqSummary'), btn = $('btnSubmitBorrow'), openBtn = $('btnOpenBorrow');
        if (!el) return;
        var items = pendingItems();
        var units = items.reduce(function (s, i) { return s + i.qty; }, 0);
        el.innerHTML = items.length
            ? '<strong>' + plural(items.length, 'item') + ' selected</strong><span>' + plural(units, 'unit') + ' in total' + (atItemLimit() ? ' \u00b7 limit reached' : '') + '</span>'
            : '<strong>No items selected</strong><span>Add at least one item to continue' + (MAX_STUDENT_ITEMS > 0 ? ' (up to ' + MAX_STUDENT_ITEMS + ' different items)' : '') + '.</span>';
        syncItemLimit();
        if (btn && btn.getAttribute('data-html') == null) btn.disabled = !items.length;
        if (openBtn) openBtn.disabled = !items.length;
    }

    /* Slot warning: before the student fills in the rest, ask whether their faculty still has a student slot
       (and shared points) for the day and time they picked. Only a warning: the real check is at Submit. */
    var slotCheck = { key: '', tok: 0, timer: 0 };

    function slotNote(msg) {
        var el = $('slotNote');
        if (!el) return;
        msg = brief(msg, 2);
        if (!msg) { el.hidden = true; el.textContent = ''; return; }
        hideAlert('flowError');   /* one red banner at a time: the newest message wins */
        el.innerHTML = icon('event_busy') + '<span></span>';
        el.lastChild.textContent = msg;
        el.hidden = false;
    }

    function queueSlotCheck(force) {
        var m = $('borrowModal');
        var v = st.verified;
        if (!m || m.hidden || !v || !v.code_db_id) return;
        var date = $('borrowDate') ? $('borrowDate').value : '';
        var start = $('borrowStartTime') ? $('borrowStartTime').value : '';
        var dur = $('borrowDuration') ? toInt($('borrowDuration').value) : 0;
        if (!date || !start || !dur) { slotNote(''); slotCheck.key = ''; return; }
        var key = [v.code_db_id, date, start, dur].join('|');
        if (!force && key === slotCheck.key) return;
        slotCheck.key = key;
        window.clearTimeout(slotCheck.timer);
        var token = ++slotCheck.tok;
        slotCheck.timer = window.setTimeout(function () {
            post(URLS.slotStatus, { code_db_id: v.code_db_id, date: date, start: start, duration: dur }).then(function (d) {
                if (token !== slotCheck.tok) return;   /* the student picked something else meanwhile */
                slotNote(d && d.success && d.ok === false ? d.message : '');
            });
        }, 350);
    }

    /* "Where and when" pop-up: Continue opens it, Cancel / X / Esc close it */
    function openBorrowModal() {
        var m = $('borrowModal');
        if (!m || !pendingItems().length) return;
        hideAlert('flowError');
        m.hidden = false;
        document.body.classList.add('st-modal-open');
        nav.modal = true;
        queueSlotCheck(true);
        var first = $('borrowRoomPicker');
        if (first) first.focus({ preventScroll: true });
        schedulePersist();
    }

    function closeBorrowModal() {
        var m = $('borrowModal');
        if (!m) return;
        var submit = $('btnSubmitBorrow');
        if (submit && submit.getAttribute('data-html') != null) return;   /* a request is being sent */
        m.hidden = true;
        document.body.classList.remove('st-modal-open');
        delete nav.modal;
        var back = $('btnOpenBorrow');
        if (back) back.focus({ preventScroll: true });
        schedulePersist();
    }

    function lockWhere(lock) {
        ['borrowRoomId', 'borrowRoom', 'borrowRoomPicker', 'borrowDate', 'borrowStartTime', 'borrowDuration', 'borrowLetter', 'borrowLetterPick', 'borrowLetterCam'].forEach(function (id) { var e = $(id); if (e) e.disabled = lock; });
    }

    function submitBorrow() {
        hideAlert('flowError');
        var v = st.verified;
        if (!v) return showAlert('flowError', 'Session expired. Please go back and verify again.');

        var items = pendingItems();
        if (!items.length) return showAlert('flowError', 'Please add at least one item.');

        var room = st.where ? st.where.room : $('borrowRoom').value.trim();
        var roomId = st.where ? st.where.roomId : toInt($('borrowRoomId').value);
        var borrow = st.where ? st.where.borrow : $('borrowDate').value;
        var startTime = st.where ? st.where.startTime : $('borrowStartTime').value;
        var duration = st.where ? st.where.duration : toInt($('borrowDuration').value);
        var ret = st.where ? st.where.ret : scheduleReturn(borrow, startTime, duration);

        /* Not filled in yet: those fields flash red (no message), all at once */
        var missing = [];
        if (!roomId || !room) missing.push($('borrowRoomPicker'));
        if (!borrow) missing.push($('borrowDate'));
        if (!startTime) missing.push($('borrowStartTime'));
        if (!duration) missing.push($('borrowDuration'));
        if (missing.length) return flashFields(missing);

        for (var k = 0; k < items.length; k++) {
            var it = st.invMap[items[k].name];
            var max = it ? toInt(it.quantity) : 0;
            if (!items[k].qty || items[k].qty < 1 || items[k].qty > max) {
                return showAlert('flowError', items[k].name + ': please enter a quantity between 1 and ' + max + '.');
            }
        }
        if (borrow < todayStr() || !borrowDates().some(function (date) { return date.value === borrow; })) {
            return showAlert('flowError', borrowAheadMsg());
        }
        var selectedDate = borrowDates().find(function (date) { return date.value === borrow; });
        if (selectedDate && !selectedDate.available) {
            return showAlert('flowError', isSunday(borrow)
                ? 'Same-day borrowing is unavailable on Sundays. Choose a later date.'
                : borrowClosedMsg());
        }
        if (isSunday(borrow)) return showAlert('flowError', 'Equipment borrowing is unavailable on Sundays.');
        if (!studentStartTimes(borrow, duration).includes(startTime)) {
            return showAlert('flowError', 'Choose a start time that allows the selected borrowing duration.');
        }
        var letter = pickLetter('borrowLetter', borrow);
        if (letter.error) return showAlert('flowError', letter.error);

        /* Several items = ONE request: they share a batch id, so they share ONE Claim QR (and the admin sees them as a bundle) */
        if (items.length > 1 || st.batchId) st.batchId = st.batchId || newBatchId();

        var btn = $('btnSubmitBorrow');
        setBusy(btn, true, 'Submitting…');
        lockWhere(true);

        /* One request per item. The faculty code is only marked used when the LAST item goes through
           (is_last_item). Items the server already accepted are remembered in st.done, so a retry after
           a failure never books the same item twice. */
        var i = 0;
        (function next() {
            if (i >= items.length) return finishBorrow(room, borrow, ret);
            var cur = items[i];
            var last = (i === items.length - 1);
            postWithLetter(URLS.borrow, {
                code_db_id: v.code_db_id,
                faculty_id: v.faculty_id,
                faculty_name: v.faculty_name,
                student_name: v.student_name,
                student_course: v.student_course,
                equipment_name: cur.name,
                quantity: cur.qty,
                room_id: roomId,
                booking_mode: scheduleMode(borrow),
                borrow_date: borrow,
                start_time: startTime,
                duration: duration,
                is_last_item: last,
                batch_id: st.batchId || ''
            }, letter.file).then(function (d) {
                /* The server can answer success:true with status "Declined" (the request was refused on the spot and
                   NOT saved). That must never look like a submitted request, or the admin never sees it. */
                if (!d.error && d.status === 'Declined') d = { error: d.reason || 'This request could not be accepted.' };
                if (d.error) {
                    setBusy(btn, false);
                    updateSummary();
                    if (st.done.length) {
                        st.where = { room: room, roomId: roomId, borrow: borrow, startTime: startTime, duration: duration, ret: ret };
                    } else {
                        lockWhere(false);
                    }
                    pendingNamesRefresh();
                    showAlert('flowError', st.done.length
                        ? brief(cur.name + ': ' + d.error, 1) + ' Items already submitted are kept.'
                        : cur.name + ': ' + d.error);
                    return;
                }
                st.done.push({
                    equipment: cur.name, qty: cur.qty, request_id: d.request_id,
                    status: d.status || 'Waiting', reason: d.reason || '',
                    claim_token: d.claim_token || '', return_token: d.return_token || '',
                    status_key: d.status_key || '', batch_id: st.batchId || '',
                    buffer_until: d.buffer_until || ''   /* same-day request: when the system decides it if no admin does */
                });
                st.where = { room: room, roomId: roomId, borrow: borrow, startTime: startTime, duration: duration, ret: ret };
                i++;
                next();
            });
        })();
    }

    function pendingNamesRefresh() {
        st.done.forEach(function (d) { refreshCard(d.equipment); });
    }

    function finishBorrow(room, borrow, ret) {
        var v = st.verified;
        var receipt = {
            kind: 'borrow',
            student_name: v.student_name, faculty_name: v.faculty_name,
            room: room, borrow_date: borrow, return_date: ret,
            requested_at: nowStamp(),
            items: st.done.slice()
        };
        st.verified = null; st.vKey = '';
        saveReceipt(receipt);
        showReceipt(receipt);
    }

    /* ══════════════════════════════════════════════════════════
       FACILITY — building → floor → room → reserve
    ══════════════════════════════════════════════════════════ */
    function buildBuildings(rooms) {
        var map = {}, list = [];
        rooms.forEach(function (r) {
            var key = r.building_key || r.building_name || 'building';
            var b = map[key];
            if (!b) {
                var name = r.building_name || 'Building';
                var m = /^(.*?)\s*\((.+)\)\s*$/.exec(name);
                var base = m ? m[1] : name;
                var lm = /Building\s+([A-Za-z])/.exec(base);
                b = map[key] = {
                    id: key, name: name, base: base, tag: m ? m[2] : '',
                    letter: ((lm ? lm[1] : base.charAt(0)) || 'B').toUpperCase(),
                    image: r.building_image || '', floors: {}, rooms: 0
                };
                list.push(b);
            }
            var fk = r.floor_number != null ? 'n' + r.floor_number : 'l' + r.floor_label;
            var f = b.floors[fk];
            if (!f) {
                f = b.floors[fk] = {
                    num: r.floor_number != null ? toInt(r.floor_number) : 999,
                    label: r.floor_label || (r.floor_number != null ? r.floor_number + 'F' : 'Floor'),
                    rooms: []
                };
            }
            f.rooms.push(r);
            b.rooms++;
        });
        list.forEach(function (b) {
            b.floorList = Object.keys(b.floors).map(function (k) { return b.floors[k]; })
                .sort(function (a, c) { return a.num - c.num; });
        });
        list.sort(function (a, c) { return a.name.localeCompare(c.name); });
        return list;
    }

    function renderFacility() {
        var v = st.verified;
        st.fac = { buildings: buildBuildings(Array.isArray(v.rooms) ? v.rooms : []), bid: null, floor: 0, room: null };
        if (st.fac.buildings.length === 1) { openBuilding(st.fac.buildings[0].id); return; }
        renderBuildings();
    }

    function renderBuildings() {
        nav = { screen: 'buildings' };
        var v = st.verified;
        var bs = st.fac.buildings;
        var total = bs.reduce(function (s, b) { return s + b.rooms; }, 0);
        var body;
        if (!bs.length) {
            body = '<div class="st-empty">' + icon('construction') +
                '<strong>No rooms are open for booking</strong><span>Please check with the Admin Office.</span></div>';
        } else {
            body = '<div class="st-panels">' + bs.map(function (b) {
                var src = safeImg(b.image);
                return '<button type="button" class="st-panel" data-action="building" data-id="' + esc(b.id) + '"' +
                    ' aria-label="' + esc(b.name) + ', ' + plural(b.rooms, 'room') + ' available">' +
                    (src ? '<img class="st-panel-img" src="' + esc(src) + '" alt="" data-fallback="panel">' : '') +
                    '<span class="st-panel-shade"></span>' +
                    '<span class="st-panel-letter" aria-hidden="true">' + esc(b.letter) + '</span>' +
                    '<span class="st-panel-info"><span class="st-panel-name">' + esc(b.base) +
                    (b.tag ? '<em class="st-tag">' + esc(b.tag) + '</em>' : '') + '</span>' +
                    '<span class="st-panel-meta">' + plural(b.rooms, 'room') + ' available &middot; ' + plural(b.floorList.length, 'floor') + '</span></span>' +
                    '<span class="st-panel-go" aria-hidden="true">' + icon('arrow_forward') + '</span></button>';
            }).join('') + '</div>';
        }
        flow(
            '<div class="st-pagehead"><button type="button" class="st-link" data-action="back-details">' + icon('arrow_back') + 'Back</button>' +
            '<div class="st-headrow"><div><h2 class="st-h2">Choose a building</h2>' +
            '<p class="st-sub">Authorized by <strong>' + esc(v.faculty_name) + '</strong></p></div>' +
            (total ? '<span class="st-pill"><span class="st-dot"></span>' + plural(total, 'room') + ' available</span>' : '') +
            '</div></div>' + body, 2);
    }

    function currentBuilding() {
        var bs = st.fac.buildings;
        for (var i = 0; i < bs.length; i++) if (bs[i].id === st.fac.bid) return bs[i];
        return null;
    }

    function openBuilding(id) {
        st.fac.bid = id;
        var b = currentBuilding();
        if (!b) return;
        /* open on the first floor that has rooms */
        st.fac.floor = 0;
        renderRooms();
    }

    function renderRooms() {
        var b = currentBuilding();
        if (!b) return renderBuildings();
        nav = { screen: 'rooms' };
        var floor = b.floorList[st.fac.floor] || b.floorList[0];
        var src = safeImg(b.image);
        var single = st.fac.buildings.length === 1;

        var tabs = b.floorList.length > 1
            ? '<div class="st-floors" role="tablist" aria-label="Floors">' + b.floorList.map(function (f, i) {
                return '<button type="button" class="st-floor" role="tab" data-action="floor" data-i="' + i + '" aria-selected="' + (i === st.fac.floor ? 'true' : 'false') + '">' +
                    '<span>' + esc(f.label) + '</span></button>';
            }).join('') + '</div>'
            : '';

        var tiles = floor && floor.rooms.length
            ? '<div class="st-rooms" role="tabpanel" aria-label="Rooms on this floor">' + floor.rooms.map(function (r) {
                var seats = r.seating_capacity != null && toInt(r.seating_capacity) > 0 ? ' &middot; ' + plural(toInt(r.seating_capacity), 'seat') : '';
                return '<button type="button" class="st-room" data-action="room" data-id="' + toInt(r.room_id) + '">' +
                    '<span class="st-room-name">' + esc(r.room_name) + '</span>' +
                    '<span class="st-room-meta"><span class="st-dot"></span>Available' + seats + '</span></button>';
            }).join('') + '</div>'
            : '<div class="st-empty">' + icon('meeting_room') + '<strong>No rooms on this floor</strong></div>';

        flow(
            '<nav class="st-crumbs" aria-label="Breadcrumb">' +
            (single
                ? '<button type="button" data-action="back-details">' + icon('arrow_back') + 'Back</button>'
                : '<button type="button" data-action="back-buildings">Buildings</button>' + icon('chevron_right')) +
            '<span aria-current="page">' + esc(b.name) + '</span></nav>' +
            '<header class="st-hero-b">' +
            (src ? '<img class="st-panel-img" src="' + esc(src) + '" alt="" data-fallback="panel">' : '') +
            '<span class="st-panel-shade"></span>' +
            '<div class="st-hero-b-text"><h2>' + esc(b.base) + (b.tag ? '<em class="st-tag">' + esc(b.tag) + '</em>' : '') + '</h2>' +
            '<p>' + plural(b.rooms, 'room') + ' available &middot; ' + plural(b.floorList.length, 'floor') + '</p></div></header>' +
            tabs + tiles, 2);
    }

    function findRoom(id) {
        var b = currentBuilding();
        if (!b) return null;
        for (var f = 0; f < b.floorList.length; f++) {
            for (var r = 0; r < b.floorList[f].rooms.length; r++) {
                if (toInt(b.floorList[f].rooms[r].room_id) === id) return { room: b.floorList[f].rooms[r], floor: b.floorList[f] };
            }
        }
        return null;
    }

    function roomPickerHTML() {
        return '<div class="st-room-picker" id="studentRoomPicker" role="dialog" aria-modal="true" aria-labelledby="studentRoomPickerTitle" hidden>' +
            '<div class="st-room-picker-card">' +
            '<div class="st-room-picker-head"><div><h2 id="studentRoomPickerTitle">Choose a room</h2>' +
            '<p class="st-sub">Select a building, floor, and room.</p></div>' +
            '<button type="button" class="st-icon-btn" data-action="close-student-room-picker" aria-label="Close room selector">' + icon('close') + '</button></div>' +
            '<div class="st-room-picker-content" id="studentRoomPickerContent" aria-live="polite"></div>' +
            '</div></div>';
    }

    function openStudentRoomPicker(target) {
        if (target !== 'borrow' && target !== 'item') return;
        st.roomPicker.target = target;
        st.roomPicker.bid = null;
        st.roomPicker.floor = 0;
        st.roomPicker.rooms = null;
        var modal = $('studentRoomPicker');
        if (!modal) return;
        modal.hidden = false;
        document.body.classList.add('st-room-picker-open');
        modal.querySelector('[data-action="close-student-room-picker"]').focus();
        $('studentRoomPickerContent').innerHTML = '<div class="st-room-picker-status"><span class="st-spin"></span><span>Loading available rooms…</span></div>';
        fetch(URLS.studentRooms, { credentials: 'same-origin' })
            .then(readReply)
            .then(function (data) {
                if (data.error) throw new Error(data.error);
                st.roomPicker.rooms = Array.isArray(data.rooms) ? data.rooms : [];
                st.roomPicker.buildings = buildBuildings(st.roomPicker.rooms);
                renderStudentRoomPicker();
            })
            .catch(function (error) {
                $('studentRoomPickerContent').innerHTML =
                    '<div class="st-room-picker-status is-error"><span>' + esc(error.message || 'Could not load available rooms.') + '</span>' +
                    '<button type="button" class="st-btn st-btn-soft st-btn-sm" data-action="retry-student-room-picker">' + icon('refresh') + 'Try again</button></div>';
            });
    }

    function renderStudentRoomPicker() {
        var content = $('studentRoomPickerContent');
        if (!content) return;
        var bs = st.roomPicker.buildings;
        if (!bs.length) {
            content.innerHTML = '<div class="st-empty">' + icon('meeting_room') +
                '<strong>No rooms are currently available</strong><span>Please check with the Admin Office.</span></div>';
            return;
        }
        var building = null;
        for (var i = 0; i < bs.length; i++) {
            if (bs[i].id === st.roomPicker.bid) { building = bs[i]; break; }
        }
        if (!building) {
            content.innerHTML = '<p class="st-room-picker-label">Choose a building</p><div class="st-panels">' + bs.map(function (b) {
                var src = safeImg(b.image);
                return '<button type="button" class="st-panel" data-action="student-room-building" data-id="' + esc(b.id) + '">' +
                    (src ? '<img class="st-panel-img" src="' + esc(src) + '" alt="" data-fallback="panel">' : '') +
                    '<span class="st-panel-shade"></span><span class="st-panel-letter" aria-hidden="true">' + esc(b.letter) + '</span>' +
                    '<span class="st-panel-info"><span class="st-panel-name">' + esc(b.base) +
                    (b.tag ? '<em class="st-tag">' + esc(b.tag) + '</em>' : '') + '</span>' +
                    '<span class="st-panel-meta">' + plural(b.rooms, 'room') + ' available · ' + plural(b.floorList.length, 'floor') + '</span></span>' +
                    '<span class="st-panel-go" aria-hidden="true">' + icon('arrow_forward') + '</span></button>';
            }).join('') + '</div>';
            return;
        }

        var floor = building.floorList[st.roomPicker.floor] || building.floorList[0];
        var tabs = building.floorList.length > 1
            ? '<div class="st-floors" role="tablist" aria-label="Floors">' + building.floorList.map(function (f, index) {
                return '<button type="button" class="st-floor" role="tab" data-action="student-room-floor" data-i="' + index +
                    '" aria-selected="' + (index === st.roomPicker.floor ? 'true' : 'false') + '">' +
                    '<span>' + esc(f.label) + '</span></button>';
            }).join('') + '</div>'
            : '';
        content.innerHTML = '<button type="button" class="st-link st-room-picker-back" data-action="student-room-back">' +
            icon('arrow_back') + 'Buildings</button><h3 class="st-room-picker-label">' + esc(building.name) + '</h3>' +
            tabs + '<div class="st-rooms" role="tabpanel" aria-label="Rooms on this floor">' +
            (floor ? floor.rooms.map(function (room) {
                var seats = room.seating_capacity != null && toInt(room.seating_capacity) > 0
                    ? ' · ' + plural(toInt(room.seating_capacity), 'seat') : '';
                return '<button type="button" class="st-room" data-action="student-room-select" data-id="' + toInt(room.room_id) + '">' +
                    '<span class="st-room-name">' + esc(room.room_name) + '</span>' +
                    '<span class="st-room-meta"><span class="st-dot"></span>Available' + seats + '</span></button>';
            }).join('') : '') + '</div>';
    }

    function selectStudentRoom(roomId) {
        var room = null;
        for (var i = 0; i < st.roomPicker.rooms.length; i++) {
            if (toInt(st.roomPicker.rooms[i].room_id) === roomId) { room = st.roomPicker.rooms[i]; break; }
        }
        if (!room) return;
        var prefix = st.roomPicker.target === 'borrow' ? 'borrow' : 'item';
        $(prefix + 'RoomId').value = String(room.room_id);
        $(prefix + 'Room').value = room.room_name;
        $(prefix + 'RoomPicker').querySelector('span:nth-child(2)').textContent =
            room.building_name + ' · ' + room.room_name;
        closeStudentRoomPicker();
    }

    function closeStudentRoomPicker() {
        var modal = $('studentRoomPicker');
        if (modal) modal.hidden = true;
        document.body.classList.remove('st-room-picker-open');
        var target = st.roomPicker.target === 'borrow' ? 'borrow' : 'item';
        var trigger = $(target + 'RoomPicker');
        if (trigger) trigger.focus();
    }

    /* ── Reservation inputs (same fields and rules as the faculty reservation form) ──
       Date: Today / Tomorrow chips + date picker (Sundays skipped) · Start time: every 30 min ·
       Duration 1/2/3/6 h, or the gear for a custom whole-hour End time · Purpose: chips + "Other" */
    var resDay = { key: '', blocks: null, state: 'loading' };   /* the room's blocked time for the chosen date */
    var resDayCache = {};                                       /* 'roomId|date' -> { at, blocks } (kept for a minute) */
    var resState = null;   /* { date, start, end (minutes; start is null when no time is left today), custom, other, purpose } */

    /* Days rooms are closed on (Settings → Arbitration → Room schedule) */
    function isClosedDay(d) { return ROOM_OPEN_DOW.indexOf(d.getDay()) === -1; }
    function roomClosedList() {
        var names = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'], closed = [];
        [1, 2, 3, 4, 5, 6, 0].forEach(function (n) { if (ROOM_OPEN_DOW.indexOf(n) === -1) closed.push(names[n]); });
        return closed.length > 1 ? closed.slice(0, -1).join(', ') + ' and ' + closed[closed.length - 1] : (closed[0] || '');
    }
    /* "Open 7:00 AM – 8:00 PM, Monday to Saturday." — built from the saved room schedule, never typed by hand */
    function roomOpenDaysLabel() {
        var names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        var days = [1, 2, 3, 4, 5, 6, 0].filter(function (n) { return ROOM_OPEN_DOW.indexOf(n) !== -1; });
        var runs = [];
        days.forEach(function (n, i) {
            var prev = days[i - 1];
            var next = n === 0 ? 7 : n;   /* Sunday sits after Saturday */
            var prevN = i && (prev === 0 ? 7 : prev);
            if (i && next === prevN + 1) runs[runs.length - 1][1] = n; else runs.push([n, n]);
        });
        var parts = [];
        runs.forEach(function (r) {
            var a = r[0], b = r[1], an = a === 0 ? 7 : a, bn = b === 0 ? 7 : b;
            if (a === b) parts.push(names[a]);
            else if (bn === an + 1) { parts.push(names[a]); parts.push(names[b]); }
            else parts.push(names[a] + ' to ' + names[b]);
        });
        return parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1] : (parts[0] || '');
    }
    function roomOpenHint() {
        return 'Open ' + minToLabel(OPEN_MIN) + ' \u2013 ' + minToLabel(ROOM_END_MIN) + ', ' + roomOpenDaysLabel() + '.';
    }
    function roomMaxLengthMsg() {
        var h = ROOM_MAX_MIN / 60;
        return 'A reservation can be at most ' + h + (h === 1 ? ' hour' : ' hours') + ' long.';
    }
    function nextOpenDay(d) { while (isClosedDay(d)) d = addDays(d, 1); return d; }
    function durLabel(mins) {
        var h = Math.floor(mins / 60), m = mins % 60;
        if (!h) return m + ' min';
        return h + (h === 1 ? ' hour' : ' hours') + (m ? ' ' + m + ' min' : '');
    }
    function resEarliestStart(dateStr) {
        if (dateStr !== todayStr()) return OPEN_MIN;
        return Math.max(OPEN_MIN, Math.ceil((nowMin() + 1) / ROOM_STEP_MIN) * ROOM_STEP_MIN);
    }
    function resSetPressed(containerId, test) {
        var box = $(containerId);
        if (!box) return;
        Array.prototype.forEach.call(box.querySelectorAll('.st-chip'), function (c) {
            c.setAttribute('aria-pressed', test(c) ? 'true' : 'false');
        });
    }

    /* ── Availability bar (thin version of the faculty form's "Room schedule" timeline) ──
       Open time is green, classes and approved reservations are hatched, the chosen time is the outlined box. */
    /* The bar spans the room opening hours (OPEN_MIN ... ROOM_END_MIN, set in Settings → Arbitration → Room schedule) */
    function tlPct(m) { return Math.max(0, Math.min(100, (m - OPEN_MIN) / (ROOM_END_MIN - OPEN_MIN) * 100)); }
    function tlLabel(m) { return m % 60 ? minToLabel(m) : (m / 60 % 12 || 12) + (m < 12 * 60 ? ' AM' : ' PM'); }
    function tlTickMins() {                       /* opening time, every 3 hours, closing time (7 AM, 10 AM, 1 PM, 4 PM, 8 PM by default) */
        var out = [];
        for (var m = OPEN_MIN; m < ROOM_END_MIN - 120; m += 180) out.push(m);
        out.push(ROOM_END_MIN);
        return out;
    }

    function tlHTML() {
        return '<div class="st-tl" id="reserveTl">' +
            '<div class="st-tl-head"><span>Room availability &middot; <strong id="reserveTlDay"></strong></span>' +
            '<span class="st-tl-legend"><i class="st-tl-key is-free"></i>Free<i class="st-tl-key is-busy"></i>Booked<i class="st-tl-key is-pick"></i>Yours</span></div>' +
            '<div class="st-tl-bar" role="img" aria-label="Room availability for the chosen day">' +
            '<div class="st-tl-track" id="reserveTlTrack"></div><div class="st-tl-pick" id="reserveTlPick" hidden></div></div>' +
            '<div class="st-tl-ticks" id="reserveTlTicks" aria-hidden="true"></div>' +
            '<p class="st-tl-note" id="reserveTlNote" aria-live="polite"></p></div>';
    }

    function tlDrawTicks() {
        var box = $('reserveTlTicks');
        if (!box) return;
        box.innerHTML = '';
        tlTickMins().forEach(function (m) {
            var el = document.createElement('span');
            el.textContent = tlLabel(m);
            el.style.left = tlPct(m) + '%';
            box.appendChild(el);
        });
    }

    function tlNote(kind, iconName, text) {
        var n = $('reserveTlNote');
        n.className = 'st-tl-note' + (kind ? ' is-' + kind : '');
        n.innerHTML = iconName ? icon(iconName) + '<span>' + esc(text) + '</span>' : '';
    }

    function tlRange(b) { return minToLabel(hhmmToMin(b.start)) + ' \u2013 ' + minToLabel(hhmmToMin(b.end)); }

    /* Draws the blocked time, the chosen time and a one-line verdict from resState + resDay */
    function resTimeline() {
        var s = resState, track = $('reserveTlTrack'), pick = $('reserveTlPick');
        if (!s || !track || !pick) return;
        $('reserveTlDay').textContent = DAY_NAMES[parseYmd(s.date).getDay()];
        tlDrawTicks();

        Array.prototype.forEach.call(track.querySelectorAll('.st-tl-block'), function (n) { n.remove(); });
        var blocks = resDay.state === 'ok' ? resDay.blocks : [];
        blocks.forEach(function (b) {
            var a = tlPct(hhmmToMin(b.start)), e = tlPct(hhmmToMin(b.end));
            var el = document.createElement('div');
            el.className = 'st-tl-block' + (b.kind === 'class' ? ' is-class' : '');
            el.style.left = a + '%';
            el.style.width = Math.max(0, e - a) + '%';
            el.title = tlRange(b) + ' \u00b7 ' + (b.title || 'Reserved');
            track.appendChild(el);
        });

        if (s.start == null) { pick.hidden = true; tlNote('', '', ''); return; }
        pick.hidden = false;
        pick.style.left = tlPct(s.start) + '%';
        pick.style.width = Math.max(0, tlPct(s.end) - tlPct(s.start)) + '%';

        var clash = blocks.filter(function (b) { return hhmmToMin(b.start) < s.end && hhmmToMin(b.end) > s.start; });
        pick.classList.toggle('is-clash', clash.length > 0);
        if (resDay.state === 'loading') tlNote('wait', 'schedule', 'Checking the schedule\u2026');
        else if (resDay.state === 'error') tlNote('wait', 'info', 'Could not load the schedule. It is checked again when you submit.');
        else if (clash.length) {
            tlNote('clash', 'warning', clash[0].kind === 'class'
                ? 'This room has a class, ' + clash[0].title + ', ' + tlRange(clash[0]) + '. Pick another time.'
                : 'Already reserved ' + tlRange(clash[0]) + '. Pick another time.');
        } else tlNote('', 'check_circle', 'This time is free.');
    }

    function resLoadDay() {
        var s = resState, room = st.fac && st.fac.room;
        if (!s || !room) return;
        var key = room.room_id + '|' + s.date;
        var hit = resDayCache[key];
        if (hit && Date.now() - hit.at < 60000) {
            resDay = { key: key, blocks: hit.blocks, state: 'ok' };
            return resTimeline();
        }
        resDay = { key: key, blocks: null, state: 'loading' };
        resTimeline();
        fetch(URLS.roomSchedule + '?room_id=' + encodeURIComponent(room.room_id) + '&date=' + encodeURIComponent(s.date), { credentials: 'same-origin' })
            .then(readReply)
            .then(function (d) {
                if (!d || d.error || !Array.isArray(d.blocks)) throw new Error('schedule');
                resDayCache[key] = { at: Date.now(), blocks: d.blocks };
                if (resDay.key === key) { resDay = { key: key, blocks: d.blocks, state: 'ok' }; resTimeline(); }
            })
            .catch(function () {
                if (resDay.key === key) { resDay = { key: key, blocks: null, state: 'error' }; resTimeline(); }
            });
    }

    /* Redraws every reservation control from resState */
    function resSync() {
        var s = resState;
        if (!s || !$('reserveStart')) return;
        var lastStart = ROOM_END_MIN - ROOM_STEP_MIN;
        var earliest = resEarliestStart(s.date);
        var wasNone = s.start == null;

        if (earliest > lastStart) s.start = null;                          /* nothing left today */
        else if (s.start == null || s.start < earliest) s.start = earliest;
        if (s.start != null) {
            if (wasNone || s.end <= s.start) s.end = Math.min(ROOM_END_MIN, s.start + 60);
            if (s.end - s.start > ROOM_MAX_MIN) s.end = s.start + ROOM_MAX_MIN;   /* the longest single reservation */
            /* a custom end time is whole hours only: pull a half-hour end back to the o'clock */
            if (s.custom && s.end % 60) {
                var dn = Math.floor(s.end / 60) * 60;
                s.end = dn > s.start ? dn : Math.min(ROOM_END_MIN, Math.ceil(s.end / 60) * 60);
            }
        }

        var startHtml = s.start == null ? '<option value="" selected disabled>No times left today</option>' : '';
        for (var m = OPEN_MIN; m <= lastStart; m += ROOM_STEP_MIN) {
            startHtml += '<option value="' + minToHHMM(m) + '"' + (m === s.start ? ' selected' : '') +
                (m < earliest ? ' disabled' : '') + '>' + minToLabel(m) + '</option>';
        }
        $('reserveStart').innerHTML = startHtml;

        var durHtml = '', endHtml = '';
        if (s.start != null) {
            var cur = s.end - s.start, list = ROOM_DURATIONS.slice();
            if (list.indexOf(cur) === -1) { list.push(cur); list.sort(function (x, y) { return x - y; }); }
            durHtml = list.map(function (d) {
                var off = ROOM_DURATIONS.indexOf(d) !== -1 && (s.start + d > ROOM_END_MIN || d > ROOM_MAX_MIN);
                return '<option value="' + d + '"' + (d === cur ? ' selected' : '') + (off ? ' disabled' : '') + '>' + durLabel(d) + '</option>';
            }).join('');
            for (var e = Math.floor(s.start / 60) * 60 + 60; e <= ROOM_END_MIN && e - s.start <= ROOM_MAX_MIN; e += 60) {
                endHtml += '<option value="' + minToHHMM(e) + '"' + (e === s.end ? ' selected' : '') + '>' + minToLabel(e) + '</option>';
            }
        }
        $('reserveDuration').innerHTML = durHtml;
        $('reserveEnd').innerHTML = endHtml;

        /* the gear swaps the second field between Duration and End time */
        $('reserveDuration').hidden = s.custom;
        $('reserveEnd').hidden = !s.custom;
        $('reserveEndText').textContent = s.custom ? 'End time' : 'Duration';
        $('reserveEndLabel').setAttribute('for', s.custom ? 'reserveEnd' : 'reserveDuration');
        var gear = $('reserveGear'), tip = s.custom ? 'Back to choosing a duration' : 'Pick a custom end time';
        gear.setAttribute('aria-pressed', s.custom ? 'true' : 'false');
        gear.setAttribute('title', tip);
        gear.setAttribute('aria-label', tip);

        $('reserveDate').value = s.date;
        resSetPressed('reserveDateChips', function (c) {
            return c.getAttribute('data-day') != null && s.date === ymd(addDays(manilaNow().date, +c.getAttribute('data-day')));
        });
        resSetPressed('reservePurposeChips', function (c) {
            var v = c.getAttribute('data-v');
            return v === 'Other' ? s.other : (!s.other && v === s.purpose);
        });
        $('reservePurpose').hidden = !s.other;

        var room = st.fac && st.fac.room;
        if (room && resDay.key !== room.room_id + '|' + s.date) resLoadDay();   /* new date: fetch that day */
        else resTimeline();
    }

    function resOnChange(t) {
        var s = resState;
        if (!s) return;
        hideAlert('flowError');
        var note = '';
        if (t.id === 'reserveDate') {
            if (!t.value) return;
            var firstOpen = ymd(nextOpenDay(manilaNow().date)), maxDate = roomMaxDate();
            var picked = t.value < firstOpen ? firstOpen : t.value;
            var tooFar = picked > maxDate;
            if (tooFar) picked = maxDate;
            var closed = isClosedDay(parseYmd(picked));
            if (closed) {                                   /* Sunday → next open day (or the one before if that is past the limit) */
                var nd = ymd(nextOpenDay(parseYmd(picked)));
                if (nd > maxDate) { var back = parseYmd(picked); while (isClosedDay(back)) back = addDays(back, -1); nd = ymd(back); }
                picked = nd;
            }
            s.date = picked;
            if (tooFar) note = roomAdvanceMsg() + ' We moved you to ' + niceDate(s.date) + '.';
            else if (closed) note = 'Reservations are not available on ' + roomClosedList() + '. We moved you to ' + niceDate(s.date) + '.';
        } else if (t.id === 'reserveStart') {
            var keep = s.end - s.start;
            s.start = hhmmToMin(t.value);
            if (s.custom) {
                if (s.end <= s.start) s.end = Math.min(ROOM_END_MIN, Math.floor(s.start / 60) * 60 + 60);   /* keep the chosen end */
            } else {
                s.end = Math.min(ROOM_END_MIN, s.start + Math.max(30, keep));                                /* keep the same length */
            }
        } else if (t.id === 'reserveDuration') {
            var d = parseInt(t.value, 10);
            if (!d) return;
            s.end = Math.min(ROOM_END_MIN, s.start + d);
        } else if (t.id === 'reserveEnd') {
            var v = hhmmToMin(t.value);
            if (isNaN(v)) return;
            s.end = v;
        }
        resSync();
        if (note) showAlert('flowError', note);
    }

    function renderReserve(roomId) {
        var hit = findRoom(roomId);
        if (!hit) return renderRooms();
        nav = { screen: 'reserve', roomId: roomId };
        var b = currentBuilding();
        st.fac.room = hit.room;
        var r = hit.room;
        /* Smart defaults (same as the faculty form): next half-hour today, or 8 AM on the next open day */
        var now = manilaNow(), nowD = now.date, nowM = now.minutes;
        resState = { date: ymd(nowD), start: 0, end: 0, custom: false, other: false, purpose: '' };
        if (isClosedDay(nowD) || nowM >= ROOM_END_MIN - 60) {
            resState.date = ymd(nextOpenDay(addDays(nowD, 1)));
            resState.start = OPEN_MIN + 60;
        } else {
            resState.start = Math.max(OPEN_MIN, Math.ceil((nowM + 1) / ROOM_STEP_MIN) * ROOM_STEP_MIN);
        }
        resState.end = Math.min(ROOM_END_MIN, resState.start + 60);
        var firstOpenStr = ymd(nextOpenDay(nowD));
        /* Quick date chips: the next two open days (Sundays are skipped) */
        var chipOffsets = [], off = 0;
        while (chipOffsets.length < 2) { if (!isClosedDay(addDays(nowD, off))) chipOffsets.push(off); off++; }
        var dateChips = chipOffsets.map(function (o) {
            var label = o === 0 ? 'Today' : (o === 1 ? 'Tomorrow' : DAY_NAMES[addDays(nowD, o).getDay()]);
            return '<button type="button" class="st-chip" aria-pressed="false" data-action="res-day" data-day="' + o + '">' + label + '</button>';
        }).join('');
        var seats = r.seating_capacity != null && toInt(r.seating_capacity) > 0 ? ' &middot; ' + plural(toInt(r.seating_capacity), 'seat') : '';
        resDay = { key: '', blocks: null, state: 'loading' };

        flow(
            '<div class="st-pagehead st-narrow"><button type="button" class="st-link" data-action="back-rooms">' + icon('arrow_back') + 'Back to rooms</button>' +
            '<h2 class="st-h2">Reserve a room</h2>' +
            '<p class="st-sub">Authorized by <strong>' + esc(st.verified.faculty_name) + '</strong></p></div>' +
            '<form class="st-card st-narrow" id="reserveForm" novalidate>' +
            '<div class="st-picked"><span class="st-tile" aria-hidden="true">' + icon('meeting_room') + '</span>' +
            '<div class="st-picked-text"><p class="st-picked-name">' + esc(r.room_name) + '</p>' +
            '<p class="st-picked-sub">' + esc(b.name) + ' &middot; ' + esc(hit.floor.label) + seats + '</p></div>' +
            '<button type="button" class="st-btn st-btn-ghost st-btn-sm" data-action="back-rooms">Change</button></div>' +
            '<div class="st-alert is-error" id="flowError" role="alert" hidden></div>' +
            tlHTML() +
            '<div class="st-field"><span class="st-label">Date <span class="st-star">*</span></span>' +
            '<div class="st-chiprow" id="reserveDateChips">' + dateChips +
            '<input type="date" class="st-input" id="reserveDate" aria-label="Pick a date" min="' + firstOpenStr + '" max="' + roomMaxDate() + '" value="' + resState.date + '">' +
            '</div></div>' +
            '<div class="st-row">' +
            '<div class="st-field"><label for="reserveStart">Start time <span class="st-star">*</span></label>' +
            '<select class="st-input" id="reserveStart"></select></div>' +
            '<div class="st-field"><label id="reserveEndLabel" for="reserveDuration"><span id="reserveEndText">Duration</span> <span class="st-star">*</span></label>' +
            '<div class="st-dur-row">' +
            '<select class="st-input" id="reserveDuration"></select>' +
            '<select class="st-input" id="reserveEnd" aria-label="End time" hidden></select>' +
            '<button type="button" class="st-gear" id="reserveGear" data-action="res-gear" aria-pressed="false" aria-label="Pick a custom end time" title="Pick a custom end time">' + icon('settings') + '</button>' +
            '</div></div>' +
            '</div>' +
            '<p class="st-hint" style="margin:-8px 0 16px">' + esc(roomOpenHint()) + '</p>' +
            '<div class="st-field"><span class="st-label">Purpose <span class="st-star">*</span></span>' +
            '<div class="st-chiprow" id="reservePurposeChips">' + PURPOSES.concat(['Other']).map(function (p) {
                return '<button type="button" class="st-chip" aria-pressed="false" data-action="res-purpose" data-v="' + esc(p) + '">' + esc(p) + '</button>';
            }).join('') + '</div>' +
            '<input type="text" class="st-input" id="reservePurpose" placeholder="What is the room for?" maxlength="200" aria-label="Purpose" autocomplete="off" hidden></div>' +
            LETTER_HTML('reserveLetter', 'Optional. You can still submit without one.', true) +
            '<div class="st-actions">' +
            '<button type="button" class="st-btn st-btn-ghost" data-action="back-rooms">Back</button>' +
            '<button type="submit" class="st-btn st-btn-primary" id="btnSubmitRoom">' + icon('event_available') + 'Reserve room</button>' +
            '</div></form>', 2);
        resSync();
    }

    function submitReserve() {
        hideAlert('flowError');
        var v = st.verified, room = st.fac.room;
        if (!v || !room) return showAlert('flowError', 'Session expired. Please go back and verify again.');

        var s = resState;
        if (!s) return showAlert('flowError', 'Session expired. Please go back and verify again.');
        var date = s.date;
        var start = s.start == null ? '' : minToHHMM(s.start);
        var end = minToHHMM(s.end);
        var purpose = (s.other ? $('reservePurpose').value : s.purpose).trim();

        /* Not filled in yet: those parts flash red (no message), all at once */
        var missing = [];
        if (!date) missing.push($('reserveDate'));
        if (date && !start && date !== todayStr()) missing.push($('reserveStart'));
        if (!purpose) missing.push(s.other ? $('reservePurpose') : $('reservePurposeChips'));
        if (missing.length) return flashFields(missing);

        if (date < todayStr()) return showAlert('flowError', 'Reservation date and time cannot be in the past.');
        if (isClosedDay(parseYmd(date))) return showAlert('flowError', 'Reservations are not available on ' + roomClosedList() + '. Please choose another day.');
        if (!start) return showAlert('flowError', 'No start times are left today. Please choose another date.');
        if (end <= start) return showAlert('flowError', 'End time must be after start time.');
        if (s.end - s.start > ROOM_MAX_MIN) return showAlert('flowError', roomMaxLengthMsg());
        var letter = pickLetter('reserveLetter', date);
        if (letter.error) return showAlert('flowError', letter.error);

        var btn = $('btnSubmitRoom');
        setBusy(btn, true, 'Submitting…');

        var form = {
            student_name: v.student_name, faculty_name: v.faculty_name,
            reservation_date: date, start_time: start, end_time: end, purpose: purpose,
            building: currentBuilding() ? currentBuilding().name : ''
        };

        postWithLetter(URLS.reserve, {
            code_db_id: v.code_db_id,
            faculty_id: v.faculty_id,
            faculty_name: v.faculty_name,
            student_name: v.student_name,
            room_id: toInt(room.room_id),
            reservation_date: date,
            start_time: start,
            end_time: end,
            purpose: purpose
        }, letter.file).then(function (d) {
            setBusy(btn, false);
            /* A conflict (room taken, past time, …) comes back as an error and the code is NOT used,
               so the student can simply pick another slot with the same code. */
            if (d.error) return showAlert('flowError', d.error);
            st.verified = null; st.vKey = '';
            resDayCache = {};
            showRoomResult(d, form);
        });
    }

    function showRoomResult(res, f) {
        nav = { screen: 'roomResult', res: res, f: f };
        stopRoomPoll();
        var status = res.status || '';
        var approved = status === 'Approved';
        var declined = status === 'Declined' || status === 'Cancelled';
        var waiting = status === 'Waiting';
        var later = !!f.reservation_date && f.reservation_date > todayStr();
        var note = waiting
            ? (later
                ? 'This reservation is for a later date, so an admin has to approve it. If it is not reviewed before the reservation time has ended, it is automatically declined.'
                : 'An admin has to approve your reservation first. If it is not reviewed before the reservation time has ended, it is automatically declined.')
            : (res.reason ? res.reason : '');
        var title = approved ? 'Reservation approved'
            : (declined ? 'Reservation ' + esc(status)
            : (waiting ? 'Request sent — pending admin review' : 'Reservation ' + esc(status || 'received')));
        flow(
            '<div class="st-result"><div class="st-result-top" role="status" aria-live="polite">' +
            '<span class="st-result-icon' + (waiting ? ' is-wait' : '') + '">' + icon(approved ? 'check_circle' : (waiting ? 'hourglass_top' : (declined ? 'cancel' : 'info'))) + '</span>' +
            '<h2 class="st-h2">' + esc(title) + '</h2>' +
            '<p>Room reservation #' + esc(String(res.reservation_id)) + '</p>' +
            (note ? '<p>' + esc(note) + '</p>' : '') + '</div>' +
            '<div class="st-card"><dl class="st-summary">' +
            row('Student', f.student_name) +
            row('Authorized by', f.faculty_name) +
            row('Room', (res.room_name || '') + (f.building ? ' — ' + f.building : '')) +
            row('Date', niceDate(f.reservation_date)) +
            row('Time', minToLabel(hhmmToMin(f.start_time)) + ' – ' + minToLabel(hhmmToMin(f.end_time))) +
            row('Purpose', f.purpose) +
            '</dl></div>' +
            '<div class="st-actions st-result-actions"><button type="button" class="st-btn st-btn-primary" data-action="home">Done</button></div></div>', 3);
        if (waiting && res.reservation_id && res.status_key) startRoomPoll();
    }

    function row(k, v) { return '<div><dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd></div>'; }

    /* When the request was sent, as Philippine time, e.g. "2026-11-18 15:05" (shown with fmtWhen) */
    function nowStamp() {
        try { return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Manila' }).slice(0, 16); } catch (e) { return ''; }
    }

    /* ══════════════════════════════════════════════════════════
       RECEIPT (borrow) — summary + a claim QR and a return QR per request
    ══════════════════════════════════════════════════════════ */
    function normReceipt(r) {
        if (!r || typeof r !== 'object') return null;
        if (Array.isArray(r.items) && r.items.length) return r;
        var items = [];
        if (Array.isArray(r.all_results) && r.all_results.length) {            /* older multi-item shape */
            items = r.all_results.map(function (x) {
                return { equipment: x.equipment, qty: x.qty || 1, request_id: x.request_id, claim_token: x.claim_token || '', return_token: x.return_token || '' };
            });
        } else if (r.request_id) {                                              /* older single-item shape */
            items = [{ equipment: r.equipment, qty: 1, request_id: r.request_id, claim_token: r.claim_token || '', return_token: r.return_token || '' }];
        }
        if (!items.length) return null;
        r.items = items;
        return r;
    }

    function saveReceipt(r) {
        st.receipt = r;
        try { sessionStorage.setItem(RECEIPT_KEY, JSON.stringify(r)); } catch (e) { }
    }

    function loadReceiptBanner() {
        var banner = $('receiptBanner');
        if (!banner) return;
        var r = null;
        try { r = normReceipt(JSON.parse(sessionStorage.getItem(RECEIPT_KEY) || 'null')); } catch (e) { }
        if (!r) { banner.hidden = true; return; }
        // Hide the banner once every item has reached a terminal state — nothing left to act on.
        var TERMINAL = ['Returned', 'Declined', 'Cancelled', 'Missing'];
        var allDone = r.items.every(function (i) { return TERMINAL.indexOf(itemStatus(i)) !== -1; });
        if (allDone) { banner.hidden = true; sessionStorage.removeItem(RECEIPT_KEY); return; }
        st.receipt = r;
        var names = r.items.map(function (i) { return (i.qty > 1 ? i.qty + '× ' : '') + i.equipment; }).join(', ');
        var bt = $('receiptBanner').querySelector('strong');
        if (bt) bt.textContent = r.items.some(function (i) { return itemStatus(i) === 'Approved'; })
            ? 'Your claim QR is ready' : (r.items.some(function (i) { return itemStatus(i) === 'Waiting'; })
                ? 'Your borrow request is pending admin review' : 'You have an active borrow request');
        $('receiptBannerSub').textContent = names + ' · ' + (r.requested_at ? 'Requested ' + fmtWhen(r.requested_at) + ' · ' : '') +
            'Return by ' + fmtWhen(r.return_date);
        banner.hidden = false;
        startReceiptPoll();
    }

    /* "2026-11-07" -> "Sat, Nov 7, 2026"   |   "2026-11-05 15:30" -> "Thu, Nov 5, 2026 · 3:30 PM" */
    function fmtWhen(s) {
        s = String(s == null ? '' : s);
        var m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/.exec(s);
        if (!m) return s;
        return m[2] ? niceDate(m[1]) + ' · ' + minToLabel(hhmmToMin(m[2])) : niceDate(m[1]);
    }

    function claimUrl(token) { return new URL('equipment-booking/claim_confirm.php?token=' + encodeURIComponent(token), window.location.href).href; }
    function returnUrl(token) { return new URL('equipment-booking/return_confirm.php?token=' + encodeURIComponent(token), window.location.href).href; }

    /* The Return QR is shown together with the Claim QR from the moment the request is sent, but it only
       WORKS while the item is out (On Loan / Overdue) - the server refuses it before that (return_confirm.php). */
    var RETURN_SHOWN = ['Waiting', 'Approved', 'On Loan', 'Overdue'];
    function returnShown(status) { return RETURN_SHOWN.indexOf(status) !== -1; }
    function returnLive(status) { return status === 'On Loan' || status === 'Overdue'; }

    /* The Return QR of a bundle: use the token of an item that is already out, so one scan always works */
    function bundleReturnItem(items) {
        for (var i = 0; i < items.length; i++) { if (returnLive(itemStatus(items[i]))) return items[i]; }
        return items[0];
    }

    /* The real outcome of one request. Receipts saved before status was recorded: a QR means it was approved. */
    function itemStatus(it) {
        return it.status || (it.claim_token ? 'Approved' : 'Waiting');
    }

    /* How each request status reads on the receipt: label, icon, tone (ok / wait / bad / info) */
    var STATUS_VIEW = {
        'Waiting': { label: 'Waiting for admin review', icon: 'hourglass_top', tone: 'wait' },
        'Approved': { label: 'Approved – ready for pick up', icon: 'check_circle', tone: 'ok' },
        'On Loan': { label: 'Claimed – on loan', icon: 'inventory_2', tone: 'ok' },
        'Overdue': { label: 'Overdue – please return it', icon: 'error', tone: 'bad' },
        'Returned': { label: 'Returned', icon: 'task_alt', tone: 'ok' },
        'Declined': { label: 'Declined', icon: 'cancel', tone: 'bad' },
        'Cancelled': { label: 'Cancelled', icon: 'cancel', tone: 'bad' },
        'Missing': { label: 'No longer on record', icon: 'info', tone: 'bad' }
    };
    function statusView(status) { return STATUS_VIEW[status] || { label: status, icon: 'info', tone: 'info' }; }
    /* Short wording for the status pill on each request row */
    var PILL_LABEL = { 'Waiting': 'Waiting', 'Approved': 'Approved', 'On Loan': 'On loan', 'Overdue': 'Overdue',
        'Returned': 'Returned', 'Declined': 'Declined', 'Cancelled': 'Cancelled', 'Missing': 'Not on record' };

    function showReceipt(r) {
        nav = { screen: 'receipt', r: r };
        var many = r.items.length > 1;
        var n = function (s) { return r.items.filter(function (it) { return itemStatus(it) === s; }).length; };
        var nWaiting = n('Waiting'), nReady = n('Approved');
        var canWatch = r.items.some(function (it) { return it.status_key && receiptItemOpen(it); });
        /* Items of one request share ONE Claim QR (same token) and ONE Return QR (same batch): draw each once,
           in a bundle card, instead of once per item. Each item keeps its own status, so an admin can still
           approve or decline them one by one; the shared QR only ever lists the approved ones. */
        var claimGroups = {}, retGroups = {};
        r.items.forEach(function (it) {
            var s = itemStatus(it);
            if (it.claim_token && (s === 'Approved' || s === 'Waiting')) (claimGroups[it.claim_token] = claimGroups[it.claim_token] || []).push(it);
            if (it.return_token && it.batch_id && returnShown(s)) (retGroups[it.batch_id] = retGroups[it.batch_id] || []).push(it);
        });
        var sharedClaim = Object.keys(claimGroups).filter(function (k) { return claimGroups[k].length > 1; });
        var sharedRet = Object.keys(retGroups).filter(function (k) { return retGroups[k].length > 1; });
        function inSharedClaim(it) { return !!it.claim_token && sharedClaim.indexOf(it.claim_token) !== -1 && (itemStatus(it) === 'Approved' || itemStatus(it) === 'Waiting'); }
        function inSharedRet(it) { return !!it.batch_id && sharedRet.indexOf(it.batch_id) !== -1 && !!it.return_token && returnShown(itemStatus(it)); }

        /* Compact request rows. Items that share one set of QR codes live together in ONE card (rows on top, the
           QR codes once at the bottom); any other item gets a small card of its own. */
        /* Same-day request in its 10-minute approval buffer: live countdown (equipment-buffer-countdown.js) */
        function bufferChip(it) {
            var until = Date.parse(it.buffer_until || '');
            if (isNaN(until)) return '';
            var left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
            return '<span class="eqb-chip" data-eqbuf-until="' + esc(it.buffer_until) + '" title="An admin can approve or decline it now; otherwise it is decided automatically.">' +
                icon('timer') + 'Decided automatically in <b class="eqb-time">' + Math.floor(left / 60) + ':' + (left % 60 < 10 ? '0' : '') + (left % 60) + '</b></span>';
        }
        function itemRowHtml(it) {
            var status = itemStatus(it), v = statusView(status);
            return '<div class="st-rq-row"><div class="st-rq-main"><span class="st-rq-name">' +
                (it.qty > 1 ? esc(it.qty) + '× ' : '') + esc(it.equipment) + '</span>' +
                '<span class="st-rq-id">Request #' + esc(String(it.request_id)) + '</span>' +
                (status === 'Waiting' && it.buffer_until ? bufferChip(it) : '') + '</div>' +
                '<span class="st-rq-pill is-' + v.tone + '">' + icon(v.icon) + esc(PILL_LABEL[status] || v.label) + '</span></div>';
        }
        function claimBox(tok, sub) {
            return '<div class="st-qr-box"><p class="st-qr-title">Claim QR<span>' + sub + '</span></p>' +
                '<div class="st-qr" data-qr="' + esc(claimUrl(tok)) + '" data-color="#800000"></div></div>';
        }
        function returnBox(tok, live, subLive, subLocked) {
            return '<div class="st-qr-box' + (live ? '' : ' is-locked') + '"><p class="st-qr-title">Return QR<span>' +
                (live ? subLive : subLocked) + '</span></p>' +
                '<div class="st-qr is-return" data-qr="' + esc(returnUrl(tok)) + '" data-color="#444444"></div>' +
                '<p class="st-qr-hint">' + icon('photo_camera') + 'Take a screenshot or photo of this QR code so you can return the item later.</p></div>';
        }
        function reqCard(head, rows, note, qrs, cls) {
            return '<div class="st-card st-req' + (cls || '') + '">' + head + '<div class="st-rq-rows">' + rows + '</div>' +
                (note ? '<p class="st-req-note">' + esc(note) + '</p>' : '') +
                (qrs ? '<div class="st-qrs">' + qrs + '</div>' : '') + '</div>';
        }

        var bundled = {}, bundleCards = '', usedRet = {};
        function bundleCard(claimItems, retItems) {
            var all = [], seen = {};
            (claimItems || []).concat(retItems || []).forEach(function (it) {
                if (!seen[it.request_id]) { seen[it.request_id] = 1; all.push(it); bundled[it.request_id] = 1; }
            });
            var qrs = '';
            /* Part of the batch may already be on loan while another part is still waiting to be picked up:
               that part keeps its Claim QR next to the shared Return QR */
            if (!claimItems && retItems) {
                var pending = retItems.filter(function (it) {
                    var st2 = itemStatus(it);
                    return !!it.claim_token && (st2 === 'Approved' || st2 === 'Waiting');
                });
                if (pending.length) claimItems = pending;
            }
            if (claimItems) {
                var allWaiting = claimItems.every(function (it) { return itemStatus(it) === 'Waiting'; });
                qrs += claimBox(claimItems[0].claim_token, allWaiting ? 'Valid once an admin approves' : 'Show this to pick up the approved items');
            }
            if (retItems) {
                qrs += returnBox(bundleReturnItem(retItems).return_token,
                    retItems.some(function (it) { return returnLive(itemStatus(it)); }),
                    'One scan returns them all', 'Works once you have claimed the items');
            }
            var note = '';
            return reqCard('<p class="st-bundle-head">' + all.length + ' items · one set of QR codes</p>',
                all.map(itemRowHtml).join(''), note, qrs, ' st-bundle');
        }
        sharedClaim.forEach(function (tok) {
            var group = claimGroups[tok], ret = null;
            for (var g = 0; g < group.length && !ret; g++) {
                if (inSharedRet(group[g])) { ret = retGroups[group[g].batch_id]; usedRet[group[g].batch_id] = 1; }
            }
            bundleCards += bundleCard(group, ret);
        });
        sharedRet.forEach(function (bid) { if (!usedRet[bid]) bundleCards += bundleCard(null, retGroups[bid]); });

        var singles = r.items.filter(function (it) { return !bundled[it.request_id]; }).map(function (it) {
            var status = itemStatus(it);
            var qrs = '';
            /* The Claim QR is shown from the start; it only works once an admin approves the request */
            if ((status === 'Approved' || status === 'Waiting') && it.claim_token) {
                qrs += claimBox(it.claim_token, status === 'Waiting' ? 'Valid once an admin approves' : 'Show this to pick it up');
            }
            /* The Return QR is shown from the start too; it only works once the item is on loan */
            if (it.return_token && returnShown(status)) {
                qrs += returnBox(it.return_token, returnLive(status), 'Show this when returning', 'Works once you have claimed the item');
            }
            var note = '';
            if (status === 'Waiting') {
                note = it.claim_token ? '' : (it.reason || '');
            } else if (status !== 'Approved' && it.reason) {
                note = (status === 'Declined' || status === 'Cancelled') ? 'Reason: ' + it.reason : it.reason;
            }
            return reqCard('', itemRowHtml(it), note, qrs, '');
        }).join('');
        var reqs = bundleCards + singles;

        var title, lead, tone = 'wait', ic = 'hourglass_top';
        if (nReady === r.items.length) {
            title = many ? 'Requests approved' : 'Request approved';
            lead = (many ? plural(r.items.length, 'item') + ' approved.' : 'Approved.') + ' Show the Claim QR below to the admin to pick it up.';
            tone = 'ok'; ic = 'check_circle';
        } else if (nReady > 0) {
            title = 'Requests updated';
            lead = nReady + ' of ' + r.items.length + ' approved (show their Claim QR to the admin).' +
                (nWaiting ? ' The rest are still waiting for an admin to review.' : '');
            tone = nWaiting ? 'wait' : 'ok'; ic = nWaiting ? 'hourglass_top' : 'check_circle';
        } else if (nWaiting) {
            var buffered = r.items.some(function (it) { return itemStatus(it) === 'Waiting' && it.buffer_until; });
            title = buffered ? 'Request sent — decided within 10 minutes' : 'Request sent — pending admin review';
            lead = buffered
                ? 'An admin can approve or decline ' + (many ? 'these requests' : 'this request') + ' right away. If nobody does within 10 minutes, ' + (many ? 'they are' : 'it is') + ' approved automatically when the equipment is free for that time, otherwise declined. This page updates by itself.'
                : r.items.some(function (it) { return it.claim_token; })
                ? 'Your Claim QR is below. Show it to the admin to pick up your ' + (many ? 'items' : 'item') + ' once ' + (many ? 'they are' : 'it is') + ' approved.'
                : 'An admin will approve or decline ' + (many ? 'these requests' : 'this request') + '. Check with your faculty or the admin office for the decision.';
        } else {
            title = many ? 'Your requests' : 'Your request';
            lead = r.items.some(function (it) { return itemStatus(it) === 'Declined' || itemStatus(it) === 'Cancelled'; })
                ? 'See the details below.' : 'Here is where your request stands.';
            tone = 'ok'; ic = 'info';
        }

        flow(
            '<div class="st-result"><div class="st-result-top" role="status" aria-live="polite">' +
            '<span class="st-result-icon' + (tone === 'ok' ? '' : ' is-wait') + '">' + icon(ic) + '</span>' +
            '<h2 class="st-h2">' + esc(title) + '</h2>' +
            '<p>' + esc(lead) + '</p></div>' +
            '<div class="st-card st-summary-card"><dl class="st-summary is-grid">' +
            row('Student', r.student_name) +
            row('Authorized by', r.faculty_name) +
            row('Room', r.room) +
            (r.requested_at ? row('Requested', fmtWhen(r.requested_at)) : '') +
            row('Borrow', fmtWhen(r.borrow_date)) +
            row('Return by', fmtWhen(r.return_date)) +
            '</dl></div>' +
            '<div class="st-req-list">' + reqs + '</div>' +
            '<div class="st-actions st-result-actions">' +
            (canWatch && nWaiting ? '<button type="button" class="st-btn st-btn-ghost" data-action="receipt-refresh">' + icon('refresh') + 'Check status</button>' : '') +
            '<button type="button" class="st-btn st-btn-primary" data-action="done">Done</button></div></div>', 3);

        drawQrs($('view-flow'));
        startReceiptPoll();
    }

    /* ── Live status: an admin's decision reaches the receipt without a refresh ───────────────
       A request is "open" while something can still change (waiting, approved but not claimed, on loan).
       While the page is visible the receipt asks the server every few seconds, and when a status or QR
       changes it saves the new receipt and redraws it (or the home banner). Only requests that came
       with a status_key can be asked about; older saved receipts simply stay as they were. */
    var POLL_MS = 6000, pollTimer = 0, pollBusy = false;

    function receiptItemOpen(it) {
        var s = itemStatus(it);
        return s === 'Waiting' || s === 'Approved' || s === 'On Loan' || s === 'Overdue';
    }
    function receiptWatchable(r) {
        return !!(r && r.items && r.items.some(function (it) { return it.status_key && receiptItemOpen(it); }));
    }
    function stopReceiptPoll() { if (pollTimer) { clearTimeout(pollTimer); pollTimer = 0; } }
    function startReceiptPoll() {
        stopReceiptPoll();
        if (!receiptWatchable(st.receipt)) return;
        pollTimer = setTimeout(function () { pollReceipt(false); }, POLL_MS);
    }

    function pollReceipt(manual) {
        stopReceiptPoll();
        var r = st.receipt;
        if (!receiptWatchable(r)) return Promise.resolve();
        if (document.hidden && !manual) { startReceiptPoll(); return Promise.resolve(); }
        if (pollBusy) return Promise.resolve();
        pollBusy = true;
        var ask = r.items.filter(function (it) { return it.status_key; })
            .map(function (it) { return { request_id: it.request_id, key: it.status_key }; });
        return post(URLS.requestStatus, { items: ask }).then(function (d) {
            pollBusy = false;
            if (!d || d.error || !Array.isArray(d.items)) return;
            var cur = st.receipt;
            if (!cur || cur !== r) return;              /* a different receipt took over meanwhile */
            var changed = false;
            d.items.forEach(function (u) {
                cur.items.forEach(function (it) {
                    if (String(it.request_id) !== String(u.request_id)) return;
                    var tok = u.claim_token || '', ret = u.return_token || '';
                    if (u.batch_id) it.batch_id = u.batch_id;
                    if ((it.buffer_until || '') !== (u.buffer_until || '')) { it.buffer_until = u.buffer_until || ''; changed = true; }
                    if (it.status !== u.status || (it.claim_token || '') !== tok || (it.return_token || '') !== ret ||
                        (u.reason && it.reason !== u.reason)) {
                        it.status = u.status;
                        it.claim_token = tok;
                        it.return_token = ret;
                        if (u.reason || u.status !== 'Waiting') it.reason = u.reason || '';
                        changed = true;
                    }
                });
            });
            if (changed) {
                saveReceipt(cur);
                if (nav && nav.screen === 'receipt') {
                    var y = window.scrollY;
                    showReceipt(cur);
                    window.scrollTo(0, y);
                    return;
                }
                loadReceiptBanner();
                return;
            }
        }).catch(function () { pollBusy = false; }).then(function () {
            if (!pollTimer) startReceiptPoll();
        });
    }
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden && receiptWatchable(st.receipt)) pollReceipt(true);
        if (!document.hidden && roomResultWatchable()) pollRoom(true);
    });
    /* ── Room reservation live status polling ───────────────────── */
    var roomPollTimer = 0, roomPollBusy = false;
    function roomResultWatchable() {
        return !!(nav && nav.screen === 'roomResult' && nav.res && nav.res.reservation_id &&
                  nav.res.status_key && nav.res.status === 'Waiting');
    }
    function stopRoomPoll() { if (roomPollTimer) { clearTimeout(roomPollTimer); roomPollTimer = 0; } }
    function startRoomPoll() {
        stopRoomPoll();
        if (!roomResultWatchable()) return;
        roomPollTimer = setTimeout(function () { pollRoom(false); }, POLL_MS);
    }
    function pollRoom(manual) {
        stopRoomPoll();
        if (!roomResultWatchable()) return;
        if (document.hidden && !manual) { startRoomPoll(); return; }
        if (roomPollBusy) return;
        roomPollBusy = true;
        var res = nav.res;
        post(URLS.roomStatus, { reservation_id: res.reservation_id, key: res.status_key })
            .then(function (d) {
                roomPollBusy = false;
                if (!d || d.error || !d.success) return;
                if (!nav || nav.screen !== 'roomResult' || nav.res !== res) return;
                var newStatus = d.status || '';
                if (newStatus === res.status) return;
                /* Status changed — update the stored result and re-render the screen */
                res.status = newStatus;
                res.reason = d.reason || '';
                if (d.room_name && !res.room_name) res.room_name = d.room_name;
                var y = window.scrollY;
                showRoomResult(res, nav.f);
                window.scrollTo(0, y);
            })
            .catch(function () { roomPollBusy = false; })
            .then(function () { if (!roomPollTimer) startRoomPoll(); });
    }

    /* ── QR codes (library loaded on demand) ───────────────────── */
    var qrState = 'idle', qrQueue = [];
    function withQr(cb) {
        if (window.QRCode) return cb(true);
        qrQueue.push(cb);
        if (qrState === 'loading') return;
        qrState = 'loading';
        var s = document.createElement('script');
        s.src = QR_SRC;
        s.onload = function () { qrState = 'ready'; var q = qrQueue; qrQueue = []; q.forEach(function (f) { f(!!window.QRCode); }); };
        s.onerror = function () { qrState = 'idle'; var q = qrQueue; qrQueue = []; q.forEach(function (f) { f(false); }); };
        document.head.appendChild(s);
    }
    function drawQrs(root) {
        var holders = root.querySelectorAll('[data-qr]');
        if (!holders.length) return;
        withQr(function (ok) {
            Array.prototype.forEach.call(holders, function (h) {
                if (!ok) { h.innerHTML = '<span class="st-qr-fail">QR could not load.<br>Show the request number instead.</span>'; return; }
                h.innerHTML = '';
                var c = document.createElement('canvas');
                h.appendChild(c);
                try {
                    var p = window.QRCode.toCanvas(c, h.getAttribute('data-qr'), {
                        width: 160, margin: 2, color: { dark: h.getAttribute('data-color') || '#800000', light: '#ffffff' }
                    });
                    if (p && p.catch) p.catch(function () { h.innerHTML = '<span class="st-qr-fail">QR could not be drawn.</span>'; });
                } catch (e) { h.innerHTML = '<span class="st-qr-fail">QR could not be drawn.</span>'; }
            });
        });
    }

    /* ══════════════════════════════════════════════════════════
       KEEP THE SCREEN ON REFRESH
       The current screen and what was typed/chosen are kept in sessionStorage (one browser tab only),
       so a reload lands back on the same screen. Closing the tab clears it; so do the Back buttons:
       the on-screen Back / Done / Cancel, "Back to Portal", and the browser's Back button (which
       returns to the first screen, "What do you need today?"). Attached letter files cannot be kept.
    ══════════════════════════════════════════════════════════ */
    var SNAP_MAX_AGE = 12 * 60 * 60 * 1000;   /* ignore a saved screen older than this */
    var FIELD_IDS = ['facultyCode', 'studentName', 'studentCourse', 'borrowRoomId', 'borrowRoom', 'itemQty', 'itemRoomId', 'itemRoom', 'reservePurpose'];
    var persistTimer = 0, restoring = false, leaving = false;

    /* One extra history entry while inside a service, so the browser's Back button returns to the first screen */
    function pushFlowEntry() {
        try { if (!(history.state && history.state.psFlow)) history.pushState({ psFlow: 1 }, '', window.location.href); } catch (e) { }
    }
    function popFlowEntry() {
        try { if (history.state && history.state.psFlow) history.back(); } catch (e) { }
    }

    function collectFields() {
        var f = {};
        FIELD_IDS.forEach(function (id) { var el = $(id); if (el && 'value' in el) f[id] = el.value; });
        ['borrow', 'item'].forEach(function (p) {
            ['Date', 'StartTime', 'Duration'].forEach(function (k) { var el = $(p + k); if (el) f[p + k] = el.value; });
            var label = $(p + 'RoomLabel');
            if (label) f[p + 'RoomLabel'] = label.textContent;
        });
        return f;
    }

    function persistNow() {
        window.clearTimeout(persistTimer);
        persistTimer = 0;
        if (restoring || leaving) return;
        try {
            if (nav.screen === 'home') { sessionStorage.removeItem(SNAP_KEY); return; }
            sessionStorage.setItem(SNAP_KEY, JSON.stringify({
                v: 1, at: Date.now(), nav: nav, fields: collectFields(),
                scroll: window.pageYOffset || 0,
                res: nav.screen === 'reserve' ? resState : null,
                st: {
                    service: st.service, kind: st.kind, verified: st.verified, vKey: st.vKey,
                    cart: st.cart, eqPage: st.eqPage, query: st.query, cat: st.cat,
                    done: st.done, batchId: st.batchId, where: st.where, receipt: st.receipt,
                    fac: { bid: st.fac.bid, floor: st.fac.floor }
                }
            }));
        } catch (e) { /* storage full or blocked: the portal still works, it just will not remember */ }
    }

    function schedulePersist() {
        if (restoring || leaving) return;
        window.clearTimeout(persistTimer);
        persistTimer = window.setTimeout(persistNow, 150);
    }

    function clearSnap() {
        try { sessionStorage.removeItem(SNAP_KEY); } catch (e) { }
    }

    function readSnap() {
        try {
            var s = JSON.parse(sessionStorage.getItem(SNAP_KEY) || 'null');
            if (!s || s.v !== 1 || !s.nav || !s.nav.screen || s.nav.screen === 'home') return null;
            if (Date.now() - (s.at || 0) > SNAP_MAX_AGE) { clearSnap(); return null; }
            return s;
        } catch (e) { return null; }
    }

    function setSelect(sel, v) {
        if (!sel || v == null || v === '') return;
        for (var i = 0; i < sel.options.length; i++) {
            if (sel.options[i].value === v && !sel.options[i].disabled) { sel.value = v; return; }
        }
    }

    function restoreSchedule(prefix, f) {
        if (!$(prefix + 'Date')) return;
        setSelect($(prefix + 'Date'), f[prefix + 'Date']);
        refreshStudentSchedule(prefix);
        setSelect($(prefix + 'StartTime'), f[prefix + 'StartTime']);
        refreshStudentSchedule(prefix);
        setSelect($(prefix + 'Duration'), f[prefix + 'Duration']);
        syncStudentSchedule(prefix);
        if (prefix === 'borrow') syncLetter('borrowLetter', $('borrowDate').value);
    }

    function restoreRoom(prefix, f) {
        if (!f[prefix + 'RoomId'] || !$(prefix + 'RoomId')) return;
        $(prefix + 'RoomId').value = f[prefix + 'RoomId'];
        $(prefix + 'Room').value = f[prefix + 'Room'] || '';
        if ($(prefix + 'RoomLabel') && f[prefix + 'RoomLabel']) $(prefix + 'RoomLabel').textContent = f[prefix + 'RoomLabel'];
    }

    function rebuildFacility(bid, floor) {
        var rooms = st.verified && Array.isArray(st.verified.rooms) ? st.verified.rooms : [];
        st.fac = { buildings: buildBuildings(rooms), bid: bid || null, floor: floor || 0, room: null };
    }

    /* Redraws the saved screen exactly as it was. Anything that cannot be restored falls back to the first screen. */
    function restoreView(snap) {
        var s = snap.st || {}, n = snap.nav, f = snap.fields || {};
        restoring = true;
        try {
            st = fresh();
            ['service', 'kind', 'verified', 'vKey', 'where', 'receipt'].forEach(function (k) {
                if (s[k] !== undefined && s[k] !== null) st[k] = s[k];
            });
            st.cart = s.cart && typeof s.cart === 'object' ? s.cart : {};
            st.done = Array.isArray(s.done) ? s.done : [];
            st.batchId = typeof s.batchId === 'string' ? s.batchId : '';
            var fac = s.fac || {};

            if (n.screen === 'details') {
                if (!st.service) throw new Error('no service');
                applyService(st.service);
                ['facultyCode', 'studentName', 'studentCourse'].forEach(function (id) {
                    if ($(id) && f[id] != null) $(id).value = f[id];
                });
                show('details', 1);
            } else if (n.screen === 'receipt') {
                var r = normReceipt(n.r);
                if (!r) throw new Error('no receipt');
                showReceipt(r);
            } else if (n.screen === 'roomResult') {
                if (!n.res || !n.f) throw new Error('no result');
                showRoomResult(n.res, n.f);
            } else {
                if (!st.verified) throw new Error('not verified');
                if (n.screen === 'borrow') {
                    renderBorrow();
                    st.query = s.query || '';
                    st.cat = s.cat || '';
                    st.eqPage = s.eqPage || 1;
                    if ($('eqSearch')) $('eqSearch').value = st.query;
                    Array.prototype.forEach.call(document.querySelectorAll('#eqCats .st-chip'), function (c) {
                        c.setAttribute('aria-pressed', (c.getAttribute('data-cat') || '') === st.cat ? 'true' : 'false');
                    });
                    renderEqGrid();
                    updateSummary();
                    restoreRoom('borrow', f);
                    restoreSchedule('borrow', f);
                    if (st.where) lockWhere(true);
                    if (n.modal) openBorrowModal();
                } else if (n.screen === 'buildings') {
                    rebuildFacility();
                    renderBuildings();
                } else if (n.screen === 'rooms') {
                    rebuildFacility(fac.bid, fac.floor);
                    renderRooms();
                } else if (n.screen === 'reserve') {
                    rebuildFacility(fac.bid, fac.floor);
                    renderReserve(toInt(n.roomId));
                    var rs = snap.res;
                    if (nav.screen === 'reserve' && resState && rs && typeof rs.end === 'number' &&
                        rs.date >= ymd(nextOpenDay(manilaNow().date)) && rs.date <= roomMaxDate() && !isClosedDay(parseYmd(rs.date))) {
                        resState.date = rs.date;
                        resState.start = typeof rs.start === 'number' ? rs.start : resState.start;
                        resState.end = rs.end;
                        resState.custom = !!rs.custom;
                        resState.other = !!rs.other;
                        resState.purpose = String(rs.purpose || '');
                        if (resState.other && $('reservePurpose')) $('reservePurpose').value = resState.purpose;
                        resSync();
                    }
                } else {
                    throw new Error('unknown screen');
                }
            }
            window.setTimeout(function () { window.scrollTo(0, snap.scroll || 0); }, 0);
        } catch (err) {
            restoring = false;
            clearSnap();
            goHome();
            return;
        }
        restoring = false;
        schedulePersist();
    }

    /* ══════════════════════════════════════════════════════════
       EVENTS
    ══════════════════════════════════════════════════════════ */
    function nameOfCard(el) {
        var card = el.closest('.st-eq');
        return card ? card.getAttribute('data-name') : null;
    }

    function onClick(e) {
        if (e.target.id === 'studentRoomPicker') return closeStudentRoomPicker();
        if (e.target.closest && e.target.closest('.st-back-link')) {
            leaving = true;
            clearSnap();
            window.setTimeout(function () { leaving = false; }, 4000);
            return;
        }
        var t = e.target.closest('[data-action]');
        if (!t) return;
        var a = t.getAttribute('data-action');
        var name;

        switch (a) {
            case 'service': return startService(t.getAttribute('data-service'));
            case 'home': case 'done': return goHome();
            case 'back-details':
                hideAlert('detailsError');
                return show('details', 1);
            case 'open-receipt':
                if (st.receipt) showReceipt(st.receipt);
                return;
            case 'receipt-refresh':
                setBusy(t, true, 'Checking…');
                return pollReceipt(true).then(function () { if (document.body.contains(t)) setBusy(t, false); });

            /* equipment */
            case 'eq-cat':
                st.cat = t.getAttribute('data-cat') || '';
                st.eqPage = 1;
                Array.prototype.forEach.call($('eqCats').querySelectorAll('.st-chip'), function (c) {
                    c.setAttribute('aria-pressed', c === t ? 'true' : 'false');
                });
                return renderEqGrid();
            case 'eq-add': name = nameOfCard(t); if (name) setQty(name, 1); return;
            case 'eq-inc': name = nameOfCard(t); if (name) setQty(name, (st.cart[name] || 1) + 1); return;
            case 'eq-dec': name = nameOfCard(t); if (name) setQty(name, (st.cart[name] || 1) - 1); return;
            case 'eq-remove':
                name = nameOfCard(t);
                if (name) { delete st.cart[name]; refreshCard(name, '[data-action="eq-add"]'); }
                return;
            case 'open-borrow-modal': return openBorrowModal();
            case 'close-borrow-modal': return closeBorrowModal();
            case 'eq-page-prev':
                st.eqPage = Math.max(1, st.eqPage - 1);
                return renderEqGrid();
            case 'eq-page-next':
                st.eqPage++;
                return renderEqGrid();
            case 'eq-page':
                st.eqPage = toInt(t.getAttribute('data-page'), 1);
                return renderEqGrid();
            case 'open-student-room-picker': return openStudentRoomPicker(t.getAttribute('data-target'));
            case 'close-student-room-picker': return closeStudentRoomPicker();
            case 'retry-student-room-picker': return openStudentRoomPicker(st.roomPicker.target);
            case 'student-room-building':
                st.roomPicker.bid = t.getAttribute('data-id');
                st.roomPicker.floor = 0;
                return renderStudentRoomPicker();
            case 'student-room-back':
                st.roomPicker.bid = null;
                return renderStudentRoomPicker();
            case 'student-room-floor':
                st.roomPicker.floor = toInt(t.getAttribute('data-i'));
                return renderStudentRoomPicker();
            case 'student-room-select': return selectStudentRoom(toInt(t.getAttribute('data-id')));

            /* facility */
            case 'building': return openBuilding(t.getAttribute('data-id'));
            case 'back-buildings': return renderBuildings();
            case 'floor': st.fac.floor = toInt(t.getAttribute('data-i')); return renderRooms();
            case 'room': return renderReserve(toInt(t.getAttribute('data-id')));
            case 'back-rooms': return renderRooms();
            case 'letter-pick':
                if ($(t.getAttribute('data-for'))) $(t.getAttribute('data-for')).click();
                return;
            case 'letter-clear':
                if ($(t.getAttribute('data-for'))) { $(t.getAttribute('data-for')).value = ''; letterShow(t.getAttribute('data-for')); }
                return;
            case 'res-day':
                if (!resState) return;
                hideAlert('flowError');
                resState.date = ymd(addDays(manilaNow().date, toInt(t.getAttribute('data-day'))));
                return resSync();
            case 'res-gear':
                if (!resState) return;
                hideAlert('flowError');
                resState.custom = !resState.custom;
                resSync();
                $(resState.custom ? 'reserveEnd' : 'reserveDuration').focus();
                return;
            case 'res-purpose':
                if (!resState) return;
                hideAlert('flowError');
                if (t.getAttribute('data-v') === 'Other') {
                    resState.other = true;
                    resState.purpose = $('reservePurpose').value;
                } else {
                    resState.other = false;
                    resState.purpose = t.getAttribute('data-v');
                    $('reservePurpose').value = '';
                }
                resSync();
                if (resState.other) $('reservePurpose').focus();
                return;
        }
    }

    function onInput(e) {
        var t = e.target;
        if (t.id === 'eqSearch') { st.query = t.value; st.eqPage = 1; renderEqGrid(); }
        else if (t.id === 'reservePurpose' && resState) resState.purpose = t.value;
    }

    function onChange(e) {
        var t = e.target;
        if (t.hasAttribute && t.hasAttribute('data-eq-qty')) {
            var name = nameOfCard(t);
            if (name) setQty(name, t.value);
        } else if (t.id === 'borrowDate') {
            syncLetter('borrowLetter', t.value);
            syncStudentSchedule('borrow');
            queueSlotCheck();
        } else if (t.id === 'borrowStartTime' || t.id === 'borrowDuration') {
            syncStudentSchedule('borrow');
            queueSlotCheck();
        } else if (t.id === 'reserveDate' || t.id === 'reserveStart' || t.id === 'reserveDuration' || t.id === 'reserveEnd') {
            resOnChange(t);
        } else if (t.type === 'file') {
            letterShow(t.id);   /* the chosen (or photographed) request letter */
        }
    }

    function onSubmit(e) {
        var f = e.target;
        if (!f || !f.id) return;
        if (f.id === 'borrowForm') { e.preventDefault(); submitBorrow(); }
        else if (f.id === 'reserveForm') { e.preventDefault(); submitReserve(); }
    }

    function onKeyDown(e) {
        var picker = $('studentRoomPicker');
        if (picker && !picker.hidden) {
            if (e.key === 'Escape') closeStudentRoomPicker();
            return;
        }
        if (document.querySelector('.pslc-overlay:not([hidden])')) return;   /* the letter camera handles its own keys */
        var modal = null;
        ['view-details', 'borrowModal'].forEach(function (id) { var m = $(id); if (m && !m.hidden) modal = m; });
        if (!modal) return;
        if (e.key === 'Escape') {                       /* closes the open pop-up */
            if (modal.id === 'borrowModal') closeBorrowModal(); else goHome();
            return;
        }
        if (e.key === 'Tab') {                          /* keep keyboard focus inside the pop-up */
            var items = Array.prototype.filter.call(
                modal.querySelectorAll('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])'),
                function (el) { return !el.disabled && !el.hidden && el.offsetParent !== null; }
            );
            if (!items.length) return;
            var first = items[0], last = items[items.length - 1];
            if (!modal.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
            else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
            else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
    }

    /* ══════════════════════════════════════════════════════════
       INIT
    ══════════════════════════════════════════════════════════ */
    function init() {
        var snap = readSnap();
        if (snap) $('view-home').hidden = true;   /* no flash of the first screen while the saved one is redrawn */
        var rules = loadBorrowRules();
        var course = $('studentCourse');
        COURSES.forEach(function (c) {
            var o = document.createElement('option');
            o.value = c; o.textContent = c;
            course.appendChild(o);
        });

        $('detailsForm').addEventListener('submit', onVerify);
        document.addEventListener('click', onClick);
        document.addEventListener('input', onInput);
        document.addEventListener('change', onChange);
        document.addEventListener('submit', onSubmit);
        document.addEventListener('keydown', onKeyDown);
        window.setInterval(function () {
            syncStudentSchedule('borrow');
        }, 30000);

        /* A photo that fails to load removes itself; the placeholder icon underneath shows instead.
           (error events do not bubble, so this listens in the capture phase.) */
        document.addEventListener('error', function (e) {
            var t = e.target;
            if (t && t.tagName === 'IMG' && t.hasAttribute('data-fallback')) t.remove();
        }, true);

        loadReceiptBanner();

        /* Keep the current screen across a refresh (see KEEP THE SCREEN ON REFRESH) */
        ['click', 'input', 'change'].forEach(function (ev) { document.addEventListener(ev, schedulePersist); });
        window.addEventListener('pagehide', persistNow);
        window.addEventListener('beforeunload', persistNow);
        document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') persistNow(); });
        window.addEventListener('pageshow', function (e) { if (e.persisted) leaving = false; });
        window.addEventListener('popstate', function () {     /* the browser's Back button → first screen */
            if (nav.screen === 'home') return;
            document.body.classList.remove('st-room-picker-open');
            goHome(true);
        });
        if (snap) {
            var restore = function () { restoreView(snap); };
            /* wait briefly for the booking window so the date/time lists match, then redraw */
            Promise.race([rules, new Promise(function (resolve) { window.setTimeout(resolve, 2500); })]).then(restore, restore);
        }
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();