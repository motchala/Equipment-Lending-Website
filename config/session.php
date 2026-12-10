<?php

/**
 * session.php
 *
 * Centralized session bootstrap. Configures the PHPSESSID cookie with
 * security flags BEFORE calling session_start(), so the Set-Cookie header
 * always carries:
 *   HttpOnly  — cookie is inaccessible to JavaScript (fixes ZAP alert
 *               "Cookie No HttpOnly Flag")
 *   SameSite  — mitigates CSRF via cookie
 *   Secure    — sent over HTTPS only (applied when the request is HTTPS)
 *
 * USAGE: replace every bare `session_start();` with:
 *   require_once __DIR__ . '/session.php';
 *   (or require_once '<path>/config/session.php';)
 * Do NOT call session_start() separately afterwards; this file does it.
 */

if (session_status() === PHP_SESSION_NONE) {
    $is_https = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || (!empty($_SERVER['HTTP_X_FORWARDED_PROTO']) && $_SERVER['HTTP_X_FORWARDED_PROTO'] === 'https');

    // Layer 1: ini_set — forces cookie flags at the PHP engine level.
    // On shared hosting (e.g. InfinityFree), the server php.ini may ignore
    // session_set_cookie_params(), so ini_set is used as a stronger override.
    ini_set('session.cookie_httponly', '1');   // fixes "Cookie No HttpOnly Flag"
    ini_set('session.cookie_samesite', 'Strict');
    ini_set('session.cookie_secure',   $is_https ? '1' : '0');
    ini_set('session.cookie_lifetime', '0');
    ini_set('session.cookie_path',     '/');
    ini_set('session.use_strict_mode', '1');   // reject unrecognized session IDs

    // Layer 2: session_set_cookie_params — redundant safety net for hosts
    // that honour this function but not ini_set.
    session_set_cookie_params([
        'lifetime' => 0,
        'path'     => '/',
        'domain'   => '',
        'secure'   => $is_https,
        'httponly' => true,
        'samesite' => 'Strict',
    ]);

    session_start();
}

// ── Server-side idle timeout ─────────────────────────────────────────────
// Enforces session expiry on the server regardless of browser cookie behaviour.
// This prevents browser session-restore from keeping admin sessions alive
// indefinitely when the user did not tick "Stay logged in for 30 days".
//
// Rules:
//   • Admin / Super Admin : idle timeout = 2 hours  (privileged access)
//   • Faculty             : idle timeout = 8 hours  (normal working day)
//   • No session at all   : skip (nothing to expire)
//   • Remember-me cookie present : skip (token-based auth handles its own expiry)
//
// The timeout only fires when there is NO remember-me cookie.
// If the cookie exists, remember_me_restore() below will re-establish the
// session from the token, which carries its own 30-day expiry.

if (empty($_COOKIE[REMEMBER_ME_COOKIE ?? 'pupsync_remember'])) {
    $now = time();

        if (!empty($_SESSION['admin'])) {
        $idle_limit = 2 * 3600; // 2 hours for admin/Super Admin
    } elseif (!empty($_SESSION['faculty_id'])) {
        $idle_limit = 8 * 3600; // 8 hours for faculty
    } else {
        $idle_limit = null;
    }

    if ($idle_limit !== null) {
        $last_activity = (int)($_SESSION['_last_activity'] ?? $now);
        if (($now - $last_activity) > $idle_limit) {
            // Session has been idle too long — destroy it cleanly.
            // Do NOT call session_start() again here: on some shared hosts
            // (InfinityFree) a second session_start() in the same request
            // causes a fatal error. The empty session is enough — every
            // authenticated page checks for the session variables and
            // redirects to the sign-in page when they are missing.
            session_unset();
            session_destroy();
        } else {
            $_SESSION['_last_activity'] = $now; // refresh the timestamp
        }
    } elseif (isset($_SESSION)) {
        // No role yet (login page, etc.) — still track last activity
        // so the timestamp is ready the moment a role is set
        $_SESSION['_last_activity'] = $now;
    }
}

// ── Admin session re-validation ─────────────────────────────────────────
// Ends admin sessions whose account was deleted, locked, or had its
// credentials changed by a Super Admin. No-op for visitors/faculty/students.
require_once __DIR__ . '/../auth/core/remember-me.php';
require_once __DIR__ . '/../auth/core/admin-auth.php';
require_once __DIR__ . '/../shared/core/faculty-id.php';

if (!empty($_COOKIE[REMEMBER_ME_COOKIE]) && empty($_SESSION['admin']) && empty($_SESSION['faculty_id'])) {
    require_once __DIR__ . '/db.php';
    try {
        remember_me_restore(getDB());
    } catch (Throwable $e) {
        // Restoration failed (e.g. DB unavailable, session write error on shared host).
        // Log it and clear the broken cookie so the next page load falls back to the
        // login form rather than looping through failed restore attempts.
        error_log('[PUPSync] remember_me_restore failed: ' . $e->getMessage());
        remember_me_clear_cookie();
    }
}

admin_session_guard();

// ── Faculty session re-validation ───────────────────────────────────────
// Ends faculty sessions whose account was deactivated by a Super Admin (or no longer exists).
// No-op for visitors/students/admins.
faculty_session_guard();
