// =========================================================================
// PWA BOOTSTRAP — service worker registration + install / cache controls
// =========================================================================
let deferredInstallPrompt = null;

function isStandalonePwa() {
    return window.matchMedia?.('(display-mode: standalone)').matches
        || navigator.standalone === true;
}

function updatePwaStatus() {
    const label = document.getElementById('pwa-install-label');
    const btn = document.getElementById('pwa-install-btn');
    const status = document.getElementById('pwa-status-text');
    const standalone = isStandalonePwa();
    const secure = /^https?:$/.test(location.protocol);

    if (label) {
        label.textContent = standalone
            ? 'Đã cài đặt ✓'
            : (deferredInstallPrompt ? 'Cài app ra màn hình chính' : 'Hướng dẫn cài đặt (menu trình duyệt)');
    }
    if (btn) btn.classList.toggle('opacity-70', standalone);
    if (status) {
        status.textContent = !secure
            ? '⚠️ Service Worker cần chạy qua http(s) — mở bằng localhost hoặc domain https để cài app & dùng offline.'
            : (standalone
                ? '✅ App đang chạy ở chế độ đã cài đặt (standalone).'
                : 'Bản offline lưu app shell + font/icon; tiến trình học luôn nằm trên thiết bị.');
    }
}

// Backwards-compatible alias
function updateInstallButton() {
    updatePwaStatus();
}

async function promptInstallApp() {
    if (isStandalonePwa()) {
        showToast('✅ MochiIELTS đã được cài đặt trên thiết bị này.');
        return;
    }
    if (!deferredInstallPrompt) {
        showToast('💡 Mở menu trình duyệt → "Cài đặt ứng dụng" / "Thêm vào màn hình chính".');
        return;
    }
    deferredInstallPrompt.prompt();
    try {
        const choice = await deferredInstallPrompt.userChoice;
        if (choice?.outcome === 'accepted') {
            showToast('🎉 Đã cài MochiIELTS ra màn hình chính!');
        }
    } catch (error) {
        console.error('PWA install prompt error:', error);
    }
    deferredInstallPrompt = null;
    updatePwaStatus();
}

async function clearAppCacheAndReload() {
    try {
        if ('caches' in window) {
            const keys = await caches.keys();
            await Promise.all(keys.map(key => caches.delete(key)));
        }
        const registrations = (await navigator.serviceWorker?.getRegistrations?.()) || [];
        await Promise.all(registrations.map(reg => reg.unregister()));
        showToast('🧹 Đã xoá cache — đang tải lại...');
        setTimeout(() => window.location.reload(), 600);
    } catch (error) {
        console.error('Clear cache error:', error);
        showToast('⚠️ Không xoá được cache, hãy thử tải lại trang.');
    }
}

function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (!/^https?:$/.test(location.protocol)) {
        // file:// cannot host a service worker — PWA features need http(s)
        console.info('[PWA] Service worker requires http(s); skipping on', location.protocol);
        return;
    }

    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./service-worker.js', { scope: './' })
            .then(registration => {
                console.info('[PWA] Service worker registered:', registration.scope);
                registration.addEventListener('updatefound', () => {
                    const worker = registration.installing;
                    if (!worker) return;
                    worker.addEventListener('statechange', () => {
                        if (worker.state === 'installed' && navigator.serviceWorker.controller) {
                            showToast('🔄 Có bản cập nhật mới — tải lại trang để dùng phiên bản mới nhất.');
                        }
                    });
                });
            })
            .catch(error => console.warn('[PWA] Service worker registration failed:', error));
    });
}

window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    updatePwaStatus();
});

window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    updatePwaStatus();
    showToast('🎉 MochiIELTS đã được cài đặt! Bạn có thể học cả khi không có mạng.');
});

window.addEventListener('online', () => {
    if (window.cloudPersistence?.isConnected()) {
        window.cloudPersistence.syncNow?.();
    }
});

registerServiceWorker();
window.addEventListener('DOMContentLoaded', updatePwaStatus);
