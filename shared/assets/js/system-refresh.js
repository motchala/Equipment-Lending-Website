(function () {
    'use strict';

    var marker = document.querySelector('meta[name="ps-system-refresh-token"]');
    if (!marker || !window.fetch) return;

    var initialToken = marker.getAttribute('content') || '';
    var checking = false;
    var reloading = false;
    var lastFailureLogged = false;

    function checkForRefresh() {
        if (checking || reloading || document.hidden) return;
        checking = true;

        fetch('sse/api/system-refresh.php', {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { Accept: 'application/json' }
        })
            .then(function (response) {
                if (!response.ok) throw new Error('Refresh check failed: HTTP ' + response.status);
                return response.json();
            })
            .then(function (data) {
                if (!data || data.status !== 'success' || typeof data.token !== 'string') {
                    throw new Error('Refresh check returned an invalid response.');
                }
                lastFailureLogged = false;
                if (data.token !== initialToken) {
                    reloading = true;
                    window.location.reload();
                }
            })
            .catch(function (error) {
                if (!lastFailureLogged) {
                    console.error('[PUPSync] Could not check for system updates.', error);
                    lastFailureLogged = true;
                }
            })
            .finally(function () {
                checking = false;
            });
    }

    window.setInterval(checkForRefresh, 5000);
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden) checkForRefresh();
    });
    checkForRefresh();
})();
