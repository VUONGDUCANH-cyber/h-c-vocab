// =========================================================================
// CLOUD SYNC (Firebase) — local-first storage + optional multi-device sync
// localStorage stays the primary buffer; Firestore mirrors it in the
// background so the UI responds instantly and keeps working offline.
// =========================================================================
const CLOUD_CONFIG_KEY = 'mochiielts_cloud_config_v1';
const CLOUD_APP_ID = (typeof __app_id !== 'undefined' && __app_id) || 'mochiielts';
const FIREBASE_SDK_VERSION = '11.6.1';

let cloudModules = null;
let cloudApp = null;
let cloudAuth = null;
let cloudDb = null;
let cloudUser = null;
let cloudListeners = [];
let cloudFlushTimer = null;
let cloudBooted = false;
let cloudInitialPullDone = false;
let cloudStatus = 'local'; // local | loading | online | saving | error
let cloudLastError = '';
let authTabMode = 'login';
const cloudAuthSubscribers = [];

const pendingWrites = { progress: {}, customWords: {}, stats: null };

// -------------------------------------------------------------------------
// Config storage (paste a Firebase web config as JSON or JS object)
// -------------------------------------------------------------------------
function parseCloudConfigText(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;

    const tryParse = candidate => {
        try {
            const value = JSON.parse(candidate);
            return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
        } catch (error) {
            return null;
        }
    };

    let parsed = tryParse(text);
    if (!parsed) {
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start !== -1 && end > start) {
            const body = text.slice(start, end + 1);
            parsed = tryParse(body) || tryParse(
                body
                    .replace(/\/\/[^\n]*/g, '')
                    .replace(/'/g, '"')
                    .replace(/([,{]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
                    .replace(/,\s*}/g, '}')
            );
        }
    }

    if (!parsed) {
        const grab = key => {
            const match = text.match(new RegExp(`${key}\\s*:\\s*["']([^"']+)["']`, 'i'));
            return match ? match[1] : '';
        };
        const fallback = {
            apiKey: grab('apiKey'),
            authDomain: grab('authDomain'),
            projectId: grab('projectId'),
            appId: grab('appId')
        };
        if (!fallback.apiKey || !fallback.projectId) return null;
        parsed = fallback;
    }

    if (!parsed.apiKey || !parsed.projectId) return null;
    return parsed;
}

function getCloudConfig() {
    try {
        const saved = JSON.parse(localStorage.getItem(CLOUD_CONFIG_KEY) || 'null');
        if (saved && typeof saved === 'object' && saved.apiKey && saved.projectId) return saved;
    } catch (error) {
        console.warn('Cloud config parse error:', error);
    }
    if (typeof __firebase_config !== 'undefined' && __firebase_config) {
        try {
            const injected = typeof __firebase_config === 'string'
                ? JSON.parse(__firebase_config)
                : __firebase_config;
            if (injected && injected.apiKey) return injected;
        } catch (error) {
            console.warn('Injected firebase config invalid:', error);
        }
    }
    const fallback = window.DEFAULT_FIREBASE_CONFIG;
    if (fallback && fallback.apiKey && fallback.projectId) return fallback;
    return null;
}

// 'custom' = user pasted their own config, 'default' = js/firebase-config.js
function getCloudConfigSource() {
    try {
        const saved = JSON.parse(localStorage.getItem(CLOUD_CONFIG_KEY) || 'null');
        if (saved && saved.apiKey && saved.projectId) return 'custom';
    } catch (error) { /* ignore */ }
    if (typeof __firebase_config !== 'undefined' && __firebase_config) return 'custom';
    return window.DEFAULT_FIREBASE_CONFIG ? 'default' : 'none';
}

function hasCloudConfig() {
    return Boolean(getCloudConfig());
}

// Firebase Auth/Firestore cannot run from file://
function canUseCloudSdk() {
    return /^https?:$/.test(location.protocol);
}

// -------------------------------------------------------------------------
// Status rendering (header pill + account modal)
// -------------------------------------------------------------------------
function setCloudStatus(status, message = '') {
    cloudStatus = status;
    if (message) cloudLastError = message;
    renderSyncStatus();
    if (typeof renderHeaderStats === 'function') renderHeaderStats();
}

function getDisplayName(user = cloudUser) {
    if (!user) return '';
    return user.displayName || (user.email ? user.email.split('@')[0] : 'Học viên');
}

function getInitials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function renderAvatar(el, user) {
    if (!el) return;
    if (user?.photoURL) {
        el.innerHTML = `<img src="${user.photoURL}" alt="" class="w-full h-full object-cover">`;
    } else {
        el.textContent = user ? getInitials(getDisplayName(user)) : '?';
    }
}

function renderSyncStatus() {
    const icon = document.getElementById('cloud-sync-icon');
    const text = document.getElementById('cloud-sync-text');
    const pill = document.getElementById('account-pill');
    const headerAvatar = document.getElementById('account-avatar');

    const icons = { local: '💾', loading: '⏳', online: '☁️', saving: '🔄', error: '⚠️' };
    const colors = {
        local: 'text-emerald-700',
        loading: 'text-amber-700',
        online: 'text-emerald-700',
        saving: 'text-amber-700',
        error: 'text-rose-700'
    };

    if (icon) icon.textContent = icons[cloudStatus] || icons.local;
    if (text) {
        text.className = `hidden sm:inline font-display font-bold text-xs max-w-[9rem] truncate ${colors[cloudStatus] || colors.local}`;
        text.textContent = cloudStatus === 'local'
            ? 'Chỉ trên máy'
            : cloudStatus === 'loading'
                ? 'Đang kết nối...'
                : cloudStatus === 'saving'
                    ? 'Đang lưu...'
                    : cloudStatus === 'error'
                        ? 'Lỗi đồng bộ'
                        : (cloudUser ? getDisplayName() : 'Đã đồng bộ');
    }
    if (pill) {
        pill.title = cloudStatus === 'error'
            ? `Lỗi đồng bộ: ${cloudLastError || 'không xác định'}`
            : (cloudUser ? `Đồng bộ: ${cloudUser.email || getDisplayName()}` : 'Tài khoản & đồng bộ đa thiết bị');
    }

    if (headerAvatar) {
        const loggedIn = Boolean(cloudUser);
        headerAvatar.classList.toggle('hidden', !loggedIn);
        headerAvatar.classList.toggle('flex', loggedIn);
        if (loggedIn) renderAvatar(headerAvatar, cloudUser);
    }

    // Modal
    const statusEl = document.getElementById('sync-status-text');
    if (statusEl) {
        const labels = {
            local: '💾 Chỉ lưu trên thiết bị này (local-first). Đăng nhập để đồng bộ đa thiết bị.',
            loading: '⏳ Đang kết nối Firebase...',
            online: '☁️ Đã kết nối — tiến trình tự đồng bộ giữa các thiết bị.',
            saving: '🔄 Đang đồng bộ thay đổi...',
            error: `⚠️ Lỗi đồng bộ${cloudLastError ? `: ${cloudLastError}` : ''}`
        };
        statusEl.textContent = labels[cloudStatus] || labels.local;
    }

    const guest = document.getElementById('sync-guest');
    const signedIn = document.getElementById('sync-signed-in');
    if (guest) guest.classList.toggle('hidden', Boolean(cloudUser));
    if (signedIn) signedIn.classList.toggle('hidden', !cloudUser);

    const emailLabel = document.getElementById('sync-signed-email');
    if (emailLabel) {
        emailLabel.textContent = cloudUser?.isAnonymous
            ? 'Khách ẩn danh'
            : (cloudUser?.email || (cloudUser ? 'Đã đăng nhập' : ''));
    }
    const displayInput = document.getElementById('sync-display-name-edit');
    if (displayInput && cloudUser && !displayInput.value) displayInput.value = cloudUser.displayName || '';
    renderAvatar(document.getElementById('account-modal-avatar'), cloudUser);

    const configStatus = document.getElementById('sync-config-status');
    if (configStatus) {
        const cfg = getCloudConfig();
        const source = getCloudConfigSource();
        if (!cfg) {
            configStatus.textContent = '⚠️ Chưa có cấu hình Firebase — app chạy ở chế độ chỉ lưu trên máy.';
        } else if (source === 'default') {
            configStatus.textContent = `☁️ Đang dùng cấu hình mặc định của dự án "${cfg.projectId}". Dán cấu hình khác bên dưới nếu muốn dùng project riêng.`;
        } else {
            configStatus.textContent = `✅ Đang dùng cấu hình riêng: project "${cfg.projectId}".`;
        }
    }

    const authSubmit = document.getElementById('auth-submit-btn');
    if (authSubmit) authSubmit.textContent = authTabMode === 'signup' ? 'Đăng ký' : 'Đăng nhập';
    const loginTab = document.getElementById('auth-tab-login');
    const signupTab = document.getElementById('auth-tab-signup');
    if (loginTab && signupTab) {
        const active = 'py-2 rounded-xl font-display font-extrabold text-xs transition-all bg-white text-gray-900 shadow-sm';
        const idle = 'py-2 rounded-xl font-display font-extrabold text-xs transition-all text-amber-800';
        loginTab.className = authTabMode === 'login' ? active : idle;
        signupTab.className = authTabMode === 'signup' ? active : idle;
    }
    const nameWrap = document.getElementById('auth-display-name-wrap');
    if (nameWrap) nameWrap.classList.toggle('hidden', authTabMode !== 'signup');

    if (typeof updateAiSettingsIndicator === 'function') updateAiSettingsIndicator();
}

function renderAccountPill() {
    renderSyncStatus();
}

function openAccountModal() {
    renderSyncStatus();
    document.getElementById('account-modal')?.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
}

function closeAccountModal() {
    document.getElementById('account-modal')?.classList.add('hidden');
}

function setAuthTab(mode) {
    authTabMode = mode === 'signup' ? 'signup' : 'login';
    renderSyncStatus();
}

function submitAccountAuth() {
    if (authTabMode === 'signup') {
        cloudSignUp();
    } else {
        cloudSignIn();
    }
}

function saveCloudConfigFromForm(event) {
    event?.preventDefault?.();
    const input = document.getElementById('sync-config-input');
    const config = parseCloudConfigText(input?.value);
    if (!config) {
        showToast('⚠️ Không đọc được cấu hình. Hãy dán đúng object firebaseConfig (có apiKey & projectId).');
        return;
    }
    localStorage.setItem(CLOUD_CONFIG_KEY, JSON.stringify(config));
    if (input) input.value = '';
    showToast(`☁️ Đã lưu cấu hình Firebase cho project "${config.projectId}".`);
    cloudBooted = false;
    bootCloudSync();
    renderSyncStatus();
}

function clearCloudConfig() {
    localStorage.removeItem(CLOUD_CONFIG_KEY);
    cloudBooted = false;
    const cfg = getCloudConfig();
    setCloudStatus('local');
    showToast(cfg
        ? `↩️ Đã xoá cấu hình riêng — quay lại cấu hình mặc định (project "${cfg.projectId}").`
        : '🧹 Đã xoá cấu hình đồng bộ. Dữ liệu vẫn được lưu trên thiết bị.');
    if (cfg && canUseCloudSdk()) {
        cloudBooted = false;
        bootCloudSync();
    }
}

// -------------------------------------------------------------------------
// Firebase bootstrap
// -------------------------------------------------------------------------
async function loadFirebaseModules() {
    if (cloudModules) return cloudModules;
    const base = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}`;
    const [appSdk, authSdk, firestoreSdk] = await Promise.all([
        import(`${base}/firebase-app.js`),
        import(`${base}/firebase-auth.js`),
        import(`${base}/firebase-firestore.js`)
    ]);
    cloudModules = { ...appSdk, ...authSdk, ...firestoreSdk };
    return cloudModules;
}

let cloudBootPromise = null;

async function bootCloudSync() {
    const config = getCloudConfig();
    if (!config || !canUseCloudSdk()) {
        setCloudStatus('local');
        return false;
    }
    if (cloudAuth) return true;
    if (cloudBootPromise) return cloudBootPromise;

    cloudBooted = true;
    setCloudStatus('loading');

    cloudBootPromise = (async () => {
        try {
            cloudModules = await loadFirebaseModules();
            const sdk = cloudModules;
            cloudApp = sdk.getApps().length ? sdk.getApp() : sdk.initializeApp(config);
            cloudAuth = sdk.getAuth(cloudApp);
            cloudDb = sdk.getFirestore(cloudApp);

            // Complete a pending Google redirect (PWA / blocked popup flow)
            try {
                const result = await sdk.getRedirectResult(cloudAuth);
                if (result?.user) showToast(`👋 Chào mừng ${getDisplayName(result.user)}!`);
            } catch (error) {
                console.warn('Redirect sign-in result:', error);
            }

            sdk.onAuthStateChanged(cloudAuth, handleAuthState);
            return true;
        } catch (error) {
            console.error('Cloud init failed:', error);
            cloudBooted = false;
            setCloudStatus('error', error.message);
            return false;
        } finally {
            cloudBootPromise = null;
        }
    })();

    return cloudBootPromise;
}

async function ensureCloudBooted() {
    if (cloudAuth) return true;
    return bootCloudSync();
}

async function handleAuthState(user) {
    detachCloudListeners();
    cloudUser = user || null;
    cloudInitialPullDone = false;

    if (!user) {
        setCloudStatus('local');
    } else {
        setCloudStatus('online');
        attachCloudListeners(user.uid);
    }

    cloudAuthSubscribers.forEach(cb => {
        try { cb(cloudUser); } catch (error) { console.error(error); }
    });
    if (typeof window.rankingOnAuthChanged === 'function') {
        window.rankingOnAuthChanged(cloudUser);
    }
}

function detachCloudListeners() {
    cloudListeners.forEach(unsubscribe => {
        try { unsubscribe(); } catch (error) { /* ignore */ }
    });
    cloudListeners = [];
}

// -------------------------------------------------------------------------
// Firestore <-> localStorage merge
// -------------------------------------------------------------------------
function progressDocPayload(prog) {
    const record = normalizeProgressRecord(prog);
    return {
        level: record.level,
        nextReviewAt: record.nextReviewAt,
        nextReview: record.nextReviewAt,
        interval: record.interval,
        ease: record.ease,
        reps: record.reps,
        lapses: record.lapses,
        lastQuality: record.lastQuality,
        hibernated: record.hibernated,
        learnedAt: record.learnedAt,
        updatedAt: record.updatedAt
    };
}

function applyRemoteProgress(wordId, data) {
    const remote = normalizeProgressRecord({
        ...data,
        nextReviewAt: data.nextReviewAt || data.nextReview
    });
    const local = state.progress[wordId];

    if (!local) {
        state.progress[wordId] = remote;
        return true;
    }
    if ((remote.updatedAt || 0) > (local.updatedAt || 0)) {
        state.progress[wordId] = remote;
        return true;
    }
    if ((local.updatedAt || 0) > (remote.updatedAt || 0)) {
        pendingWrites.progress[wordId] = { ...local };
        scheduleFlush();
    }
    return false;
}

function mergeRemoteStats(data) {
    if (!data) return;
    const localTime = state.lastStudyDate ? (Date.parse(state.lastStudyDate) || 0) : 0;
    const remoteTime = data.lastStudyDate ? (Date.parse(data.lastStudyDate) || 0) : 0;
    let changed = false;

    if (remoteTime > localTime) {
        state.streak = Math.max(1, Number(data.streak) || 1);
        state.lastStudyDate = data.lastStudyDate || null;
        if (typeof data.soundEnabled === 'boolean') state.soundEnabled = data.soundEnabled;
        changed = true;
    } else if (remoteTime === localTime) {
        const merged = Math.max(state.streak, Number(data.streak) || 1);
        if (merged !== state.streak) {
            state.streak = merged;
            changed = true;
        }
    } else {
        pendingWrites.stats = {
            streak: state.streak,
            lastStudyDate: state.lastStudyDate,
            soundEnabled: state.soundEnabled
        };
        scheduleFlush();
    }

    if (changed) {
        if (window.persistLocalState) window.persistLocalState();
        if (typeof updateStreakCheck === 'function') updateStreakCheck();
        refreshCloudViews();
    }
}

function attachCloudListeners(uid) {
    const sdk = cloudModules;
    if (!sdk || !cloudDb) return;
    const { doc, collection, onSnapshot } = sdk;

    const statsRef = doc(cloudDb, 'artifacts', CLOUD_APP_ID, 'users', uid, 'profile', 'stats');
    cloudListeners.push(onSnapshot(statsRef, snap => {
        if (!cloudAuth?.currentUser) return;
        if (snap.exists()) {
            mergeRemoteStats(snap.data());
        } else {
            pendingWrites.stats = {
                streak: state.streak,
                lastStudyDate: state.lastStudyDate,
                soundEnabled: state.soundEnabled
            };
            scheduleFlush();
        }
        setCloudStatus('online');
    }, error => {
        console.error('Stats listener error:', error);
        setCloudStatus('error', error.message);
    }));

    const progressCol = collection(cloudDb, 'artifacts', CLOUD_APP_ID, 'users', uid, 'progress');
    cloudListeners.push(onSnapshot(progressCol, snapshot => {
        if (!cloudAuth?.currentUser) return;
        const seen = new Set();
        snapshot.forEach(docSnap => {
            seen.add(docSnap.id);
            applyRemoteProgress(docSnap.id, docSnap.data());
        });

        if (!cloudInitialPullDone) {
            cloudInitialPullDone = true;
            Object.entries(state.progress).forEach(([wordId, prog]) => {
                if (seen.has(wordId)) return;
                pendingWrites.progress[wordId] = { ...prog };
            });
            scheduleFlush();
        }

        if (window.persistLocalState) window.persistLocalState();
        refreshCloudViews();
        setCloudStatus('online');
        if (typeof window.rankingQueueUpsert === 'function') window.rankingQueueUpsert();
    }, error => {
        console.error('Progress listener error:', error);
        setCloudStatus('error', error.message);
    }));

    const customCol = collection(cloudDb, 'artifacts', CLOUD_APP_ID, 'users', uid, 'customWords');
    cloudListeners.push(onSnapshot(customCol, snapshot => {
        if (!cloudAuth?.currentUser) return;
        const remoteWords = [];
        snapshot.forEach(docSnap => remoteWords.push({ ...docSnap.data(), id: docSnap.id }));

        const localCustom = state.vocabulary.filter(word => String(word.id).startsWith('custom_'));
        const byId = new Map(localCustom.map(word => [word.id, word]));
        let changed = false;
        remoteWords.forEach(word => {
            if (!byId.has(word.id)) {
                byId.set(word.id, word);
                changed = true;
            }
        });
        if (!changed && remoteWords.length === 0) return;

        const sortNewestFirst = (a, b) => {
            const tA = Number(String(a.id).replace('custom_', '')) || 0;
            const tB = Number(String(b.id).replace('custom_', '')) || 0;
            return tB - tA;
        };
        const baseWords = state.vocabulary.filter(word => !String(word.id).startsWith('custom_'));
        state.vocabulary = [...[...byId.values()].sort(sortNewestFirst), ...baseWords];

        const remoteIds = new Set(remoteWords.map(word => word.id));
        localCustom.forEach(word => {
            if (!remoteIds.has(word.id)) pendingWrites.customWords[word.id] = { ...word };
        });
        scheduleFlush();

        if (window.persistLocalState) window.persistLocalState();
        refreshCloudViews();
    }, error => {
        console.error('Custom words listener error:', error);
    }));
}

function refreshCloudViews() {
    try {
        if (typeof renderDashboard === 'function') renderDashboard();
        if (typeof renderTopics === 'function' && !document.getElementById('view-topics')?.classList.contains('hidden')) renderTopics();
        if (typeof renderNotebook === 'function' && !document.getElementById('view-notebook')?.classList.contains('hidden')) renderNotebook();
    } catch (error) {
        console.error('Cloud view refresh error:', error);
    }
}

// -------------------------------------------------------------------------
// Write queue (400ms debounce)
// -------------------------------------------------------------------------
function scheduleFlush() {
    if (!window.cloudPersistence?.isConnected()) return;
    setCloudStatus('saving');
    if (cloudFlushTimer) clearTimeout(cloudFlushTimer);
    cloudFlushTimer = setTimeout(() => { flushCloudWrites(); }, 400);
}

async function flushCloudWrites() {
    const sdk = cloudModules;
    if (!sdk || !cloudDb || !cloudAuth?.currentUser) return;

    const progressEntries = Object.entries(pendingWrites.progress);
    const customEntries = Object.entries(pendingWrites.customWords);
    const statsSnapshot = pendingWrites.stats;
    pendingWrites.progress = {};
    pendingWrites.customWords = {};
    pendingWrites.stats = null;

    if (progressEntries.length === 0 && customEntries.length === 0 && !statsSnapshot) {
        setCloudStatus('online');
        return;
    }

    const uid = cloudAuth.currentUser.uid;
    const { doc, setDoc } = sdk;
    try {
        const tasks = [];
        progressEntries.forEach(([wordId, prog]) => {
            const ref = doc(cloudDb, 'artifacts', CLOUD_APP_ID, 'users', uid, 'progress', String(wordId));
            tasks.push(setDoc(ref, progressDocPayload(prog), { merge: true }));
        });
        customEntries.forEach(([wordId, word]) => {
            const ref = doc(cloudDb, 'artifacts', CLOUD_APP_ID, 'users', uid, 'customWords', String(wordId));
            tasks.push(setDoc(ref, word, { merge: true }));
        });
        if (statsSnapshot) {
            const ref = doc(cloudDb, 'artifacts', CLOUD_APP_ID, 'users', uid, 'profile', 'stats');
            tasks.push(setDoc(ref, {
                streak: Number(statsSnapshot.streak || 1),
                lastStudyDate: statsSnapshot.lastStudyDate || null,
                soundEnabled: statsSnapshot.soundEnabled !== false,
                updatedAt: Date.now()
            }, { merge: true }));
        }
        await Promise.all(tasks);
        setCloudStatus('online');
        if (typeof window.rankingQueueUpsert === 'function') window.rankingQueueUpsert();
    } catch (error) {
        console.error('Cloud write error:', error);
        setCloudStatus('error', error.message);
        // Keep the payloads so a later flush can retry
        progressEntries.forEach(([k, v]) => {
            if (!pendingWrites.progress[k]) pendingWrites.progress[k] = v;
        });
        customEntries.forEach(([k, v]) => {
            if (!pendingWrites.customWords[k]) pendingWrites.customWords[k] = v;
        });
        if (statsSnapshot) pendingWrites.stats = pendingWrites.stats || statsSnapshot;
    }
}

// -------------------------------------------------------------------------
// Auth actions
// -------------------------------------------------------------------------
function isStandaloneMode() {
    return typeof isStandalonePwa === 'function'
        ? isStandalonePwa()
        : window.matchMedia?.('(display-mode: standalone)').matches;
}

async function ensureCloudReady() {
    if (!getCloudConfig()) {
        showToast('⚠️ Hãy lưu cấu hình Firebase trước khi đăng nhập.');
        return false;
    }
    if (!cloudAuth) {
        await bootCloudSync();
    }
    if (!cloudAuth) {
        showToast('⚠️ Không khởi tạo được Firebase, kiểm tra lại cấu hình.');
        return false;
    }
    return true;
}

async function cloudSignInWithGoogle() {
    if (!(await ensureCloudReady())) return;
    const sdk = cloudModules;
    const provider = new sdk.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });

    if (isStandaloneMode()) {
        // Popups are blocked in installed PWAs -> redirect flow
        await sdk.signInWithRedirect(cloudAuth, provider);
        return;
    }

    try {
        await sdk.signInWithPopup(cloudAuth, provider);
        closeAccountModal();
    } catch (error) {
        const code = error?.code || '';
        const retryWithRedirect = [
            'auth/popup-blocked',
            'auth/popup-closed-by-user',
            'auth/cancelled-popup-request',
            'auth/operation-not-supported-in-this-environment',
            'auth/web-storage-unsupported'
        ].includes(code);
        if (retryWithRedirect) {
            try {
                await sdk.signInWithRedirect(cloudAuth, provider);
                return;
            } catch (redirectError) {
                showToast(`⚠️ Không đăng nhập được Google: ${redirectError.message}`);
                return;
            }
        }
        showToast(`⚠️ Đăng nhập Google thất bại: ${error.message}`);
    }
}

async function cloudSignIn() {
    if (!(await ensureCloudReady())) return;
    const email = document.getElementById('sync-email')?.value.trim();
    const password = document.getElementById('sync-password')?.value || '';
    if (!email || password.length < 6) {
        showToast('Nhập email và mật khẩu (tối thiểu 6 ký tự).');
        return;
    }
    try {
        await cloudModules.signInWithEmailAndPassword(cloudAuth, email, password);
        closeAccountModal();
    } catch (error) {
        showToast(`⚠️ Đăng nhập thất bại: ${error.message}`);
    }
}

async function cloudSignUp() {
    if (!(await ensureCloudReady())) return;
    const email = document.getElementById('sync-email')?.value.trim();
    const password = document.getElementById('sync-password')?.value || '';
    const displayName = document.getElementById('sync-display-name')?.value.trim();
    if (!email || password.length < 6) {
        showToast('Nhập email và mật khẩu (tối thiểu 6 ký tự).');
        return;
    }
    try {
        const credential = await cloudModules.createUserWithEmailAndPassword(cloudAuth, email, password);
        if (displayName && credential?.user) {
            await cloudModules.updateProfile(credential.user, { displayName });
            cloudUser = cloudAuth.currentUser;
            renderSyncStatus();
        }
        showToast('🎉 Đã tạo tài khoản! Tiến trình trên máy này sẽ được đẩy lên đám mây.');
        closeAccountModal();
    } catch (error) {
        showToast(`⚠️ Không tạo được tài khoản: ${error.message}`);
    }
}

async function cloudSaveDisplayName() {
    if (!cloudUser) return;
    const input = document.getElementById('sync-display-name-edit');
    const name = (input?.value || '').trim();
    if (!name) {
        showToast('Tên hiển thị không được để trống.');
        return;
    }
    try {
        await cloudModules.updateProfile(cloudUser, { displayName: name });
        await cloudUser.reload?.();
        cloudUser = cloudAuth.currentUser || cloudUser;
        renderSyncStatus();
        if (typeof window.rankingQueueUpsert === 'function') window.rankingQueueUpsert();
        showToast('✅ Đã cập nhật tên hiển thị.');
    } catch (error) {
        showToast(`⚠️ Không lưu được tên: ${error.message}`);
    }
}

async function cloudSignOut() {
    if (!cloudAuth) return;
    try {
        await cloudModules.signOut(cloudAuth);
        closeAccountModal();
        showToast('👋 Đã đăng xuất. Dữ liệu vẫn được lưu trên thiết bị này.');
    } catch (error) {
        showToast(`⚠️ Lỗi đăng xuất: ${error.message}`);
    }
}

async function cloudSyncNow() {
    if (!window.cloudPersistence.isConnected()) {
        showToast('Chưa kết nối tài khoản đồng bộ. Hãy cấu hình Firebase và đăng nhập.');
        return;
    }
    Object.entries(state.progress).forEach(([wordId, prog]) => {
        pendingWrites.progress[wordId] = { ...prog };
    });
    pendingWrites.stats = {
        streak: state.streak,
        lastStudyDate: state.lastStudyDate,
        soundEnabled: state.soundEnabled
    };
    await flushCloudWrites();
    showToast('☁️ Đã đẩy toàn bộ tiến trình hiện tại lên đám mây.');
}

// -------------------------------------------------------------------------
// Public API (used by saveState / reading analyzer / ranking)
// -------------------------------------------------------------------------
window.cloudPersistence = {
    isConnected: () => Boolean(cloudAuth?.currentUser && cloudDb),
    isConfigured: hasCloudConfig,
    getUser: () => cloudUser,
    getContext: () => (cloudDb && cloudModules ? { db: cloudDb, sdk: cloudModules, user: cloudUser } : null),
    onAuthChange: cb => { if (typeof cb === 'function') cloudAuthSubscribers.push(cb); },
    queueProgressSave: (wordId, progData) => {
        if (!window.cloudPersistence.isConnected()) return;
        pendingWrites.progress[wordId] = { ...progData };
        scheduleFlush();
    },
    queueCustomWordSave: (wordObj) => {
        if (!window.cloudPersistence.isConnected()) return;
        pendingWrites.customWords[wordObj.id] = { ...wordObj };
        scheduleFlush();
    },
    queueStatsSave: (statsObj) => {
        if (!window.cloudPersistence.isConnected()) return;
        pendingWrites.stats = { ...statsObj };
        scheduleFlush();
    },
    syncNow: cloudSyncNow,
    openSettings: openAccountModal
};

window.addEventListener('DOMContentLoaded', () => {
    renderSyncStatus();
    // Defer the Firebase SDK download so the first paint stays fast
    const startBoot = () => { bootCloudSync(); };
    if ('requestIdleCallback' in window) {
        requestIdleCallback(startBoot, { timeout: 2500 });
    } else {
        setTimeout(startBoot, 1200);
    }
});
