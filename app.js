// ================= SUPABASE & PRICING CONFIGURATION =================
const SUPABASE_URL = 'https://zswccqobhewumsjfakpr.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_GgAV3pnRfiJm65wSuxA31g_uJt61WwB';

// Adjust DAILY_RATE_PHP anytime to change your Peso daily rate
const BASE_PRICE_PHP = 0;    // No base/setup fee
const DAILY_RATE_PHP = 50;   // ₱50 per day

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

function calcPricePhp(days) {
  const d = Math.max(1, Math.min(365, parseInt(days, 10) || 1));
  return BASE_PRICE_PHP + d * DAILY_RATE_PHP;
}

function fmtPhp(amount) {
  return `₱${Number(amount || 0).toLocaleString('en-PH')}`;
}

const PESO_PRESETS = [
  {
    name: '3-Day Short Pass',
    days: 3,
    description: 'Ideal for short stays, exams, or weekend locker storage.',
    features: ['1 assigned smart locker', 'Admin-issued RFID card', 'Admin-assigned default PIN', 'Live locker status view'],
    popular: false
  },
  {
    name: '7-Day Weekly',
    days: 7,
    description: 'Most popular for regular weekly campus or gym access.',
    features: ['1 assigned smart locker', 'Admin-issued RFID card', 'Admin-assigned default PIN', 'Live status & recent activity', 'Easy in-person renewal'],
    popular: true
  },
  {
    name: '30-Day Monthly',
    days: 30,
    description: 'Best for full-month continuous locker protection.',
    features: ['1 assigned smart locker', 'Admin-issued RFID card', 'Admin-assigned default PIN', 'Live status & recent activity', 'Priority Admin desk support'],
    popular: false
  }
];

// ================= GLOBAL STATE =================
let currentUser = null;
let currentProfile = null;
let authMode = 'login';
let userLocker = null;
let userSubscription = null;
let userPendingSubscription = null;
let userLogs = [];
let adminData = { users: [], lockers: [], alerts: [], logs: [], subs: [], cards: [] };
let realtimeChannel = null;
let subscribedLockerId = null;
let adminRealtimeChannel = null;
let isSubmittingRequest = false;
let selectedLandingDays = null;
let activeScanLockerId = null;

function clearRoleViews() {
  ['u-recent-logs', 'u-all-logs', 'u-rfid-list',
   'a-users-table', 'a-lockers-table', 'a-logs-table', 'a-alerts-table',
   'a-overview-pending-table', 'a-users-pending-table', 'a-overview-activity', 'a-overview-alerts']
    .forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '';
    });
}

function resetAppState() {
  if (realtimeChannel) { sb.removeChannel(realtimeChannel); realtimeChannel = null; }
  if (adminRealtimeChannel) { sb.removeChannel(adminRealtimeChannel); adminRealtimeChannel = null; }
  subscribedLockerId = null;
  currentUser = null;
  currentProfile = null;
  userLocker = null;
  userSubscription = null;
  userPendingSubscription = null;
  userLogs = [];
  adminData = { users: [], lockers: [], alerts: [], logs: [], subs: [], cards: [] };
  isSubmittingRequest = false;
  clearRoleViews();
}

function isAdminUser() {
  return Boolean(currentUser && currentProfile && currentProfile.role === 'admin');
}

function requireAdmin() {
  if (isAdminUser()) return true;
  showToast('Access denied: Administrator privileges required.', 'error');
  if (currentUser && currentProfile) {
    routeAuthenticatedUser(currentUser);
  } else {
    signOut();
  }
  return false;
}

function requireClient() {
  if (!currentUser || !currentProfile) {
    showToast('Please sign in to continue.', 'error');
    showAuth('login');
    return false;
  }
  if (currentProfile.role === 'admin') {
    showToast('Administrators must use the Admin dashboard.', 'error');
    routeAuthenticatedUser(currentUser);
    return false;
  }
  return true;
}

// ================= CRYPTO & FORMAT HELPERS =================
async function hashPin(pin) {
  const clean = String(pin || '').trim();
  if (!/^\d{4,8}$/.test(clean)) throw new Error('PIN must be 4 to 8 digits.');
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(clean), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, keyMaterial, 256);
  const toHex = (buf) => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `pbkdf2$${toHex(salt)}$${toHex(bits)}`;
}

async function sha256Hex(input) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function fmtRelative(iso) {
  if (!iso) return 'Never';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 30) return 'Just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtShortDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' });
}

function isOnline(lastSeen) {
  if (!lastSeen) return false;
  return (Date.now() - new Date(lastSeen).getTime()) <= 5 * 60 * 1000;
}

function wifiLabel(rssi) {
  if (rssi === null || rssi === undefined) return '—';
  if (rssi >= -55) return 'Excellent';
  if (rssi >= -70) return 'Good';
  if (rssi >= -82) return 'Fair';
  return 'Weak';
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function formatLogStatus(log) {
  const act = String(log?.action || '').toLowerCase();
  if (log?.result === 'failed') return { label: 'Denied', cls: 'badge-red' };
  if (act.includes('door opened')) return { label: 'Door Open', cls: 'badge-amber' };
  if (act.includes('door closed')) return { label: 'Door Closed', cls: 'badge-green' };
  if (act.includes('force-unlocked') || act.includes('unlocked')) return { label: 'Unlocked', cls: 'badge-teal' };
  if (act.includes('locked')) return { label: 'Locked', cls: 'badge-green' };
  if (log?.method === 'admin') return { label: 'Completed', cls: 'badge-teal' };
  return { label: 'Active', cls: 'badge-green' };
}

function renderLogStatusBadge(log) {
  const st = formatLogStatus(log);
  return `<span class="badge ${st.cls}"><span class="size-1.5 rounded-full bg-current"></span>${st.label}</span>`;
}

function refreshIcons() {
  if (window.lucide) window.lucide.createIcons();
}

function showToast(msg, type = 'success') {
  const wrap = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast-item ${type}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function toggleDarkMode() {
  document.documentElement.classList.toggle('dark');
  localStorage.setItem('ld_theme', document.documentElement.classList.contains('dark') ? 'dark' : 'light');
}

// ================= VIEW ROUTING =================
function hideAllViews() {
  ['view-landing', 'view-auth', 'view-user', 'view-admin'].forEach(id => {
    document.getElementById(id).classList.add('hidden');
  });
}

async function showLanding() {
  hideAllViews();
  document.getElementById('view-landing').classList.remove('hidden');
  const formulaEl = document.getElementById('landing-pricing-formula');
  if (formulaEl) {
    formulaEl.textContent = `${fmtPhp(DAILY_RATE_PHP)} per day. Pick 3, 7, 15, 30, or any custom number of days.`;
  }
  renderLandingPlans();
  refreshIcons();
}

function renderLandingPlans() {
  const grid = document.getElementById('landing-plans-grid');
  grid.innerHTML = PESO_PRESETS.map(plan => {
    const total = calcPricePhp(plan.days);
    return `
      <div class="price-card ${plan.popular ? 'price-card-popular' : ''}">
        ${plan.popular ? '<span class="popular-label">Most popular</span>' : ''}
        <h3>${plan.name}</h3>
        <p class="mt-2 min-h-10 text-sm text-slate-500 dark:text-slate-400">${plan.description}</p>
        <div class="mt-6 flex items-baseline gap-1.5">
          <span class="text-4xl font-extrabold tracking-[-.04em] text-navy-950 dark:text-white">${fmtPhp(total)}</span>
          <span class="text-sm text-slate-500">/ ${plan.days} days</span>
        </div>
        <p class="mt-1 text-xs text-slate-400">${plan.days} × ${fmtPhp(DAILY_RATE_PHP)}/day</p>
        <ul class="mt-5 space-y-3 border-t border-slate-100 pt-5 text-sm text-slate-600 dark:border-slate-800 dark:text-slate-300">
          ${plan.features.map(f => `<li class="flex items-center gap-2.5"><i data-lucide="check" class="size-4 text-teal-600 shrink-0"></i><span>${f}</span></li>`).join('')}
        </ul>
        <button onclick="selectLandingPlan(${plan.days})" class="${plan.popular ? 'btn-primary' : 'btn-secondary'} mt-7 w-full">
          Request ${plan.days}-day pass
        </button>
      </div>
    `;
  }).join('');
  refreshIcons();
}

function selectLandingPlan(days) {
  selectedLandingDays = days;
  showAuth('register');
}

function showAuth(mode = 'login') {
  authMode = mode;
  hideAllViews();
  document.getElementById('view-auth').classList.remove('hidden');
  updateAuthUI();
  refreshIcons();
}

function toggleAuthMode() {
  authMode = authMode === 'login' ? 'register' : 'login';
  updateAuthUI();
}

function updateAuthUI() {
  const isLogin = authMode === 'login';
  document.getElementById('auth-hero-title').textContent = isLogin ? 'Welcome back to smarter security.' : 'Your keyless future starts here.';
  document.getElementById('auth-title').textContent = isLogin ? 'Sign in to SubLock' : 'Create a client account';
  document.getElementById('auth-subtitle').textContent = isLogin ? 'Enter your details to access your locker or admin console.' : 'Register as a client, then request your locker subscription.';
  document.getElementById('auth-name-wrap').classList.toggle('hidden', isLogin);
  document.getElementById('auth-login-extras').classList.toggle('hidden', !isLogin);
  document.getElementById('auth-submit-btn').querySelector('span').textContent = isLogin ? 'Sign in securely' : 'Create client account';
  document.getElementById('auth-switch-text').textContent = isLogin ? 'New to SubLock?' : 'Already have an account?';
  document.getElementById('auth-switch-link').textContent = isLogin ? 'Create account' : 'Sign in';
  document.getElementById('auth-error').classList.add('hidden');
}

function togglePasswordVisibility() {
  const input = document.getElementById('auth-password');
  input.type = input.type === 'password' ? 'text' : 'password';
}

async function handleForgotPassword() {
  const email = document.getElementById('auth-email').value.trim();
  if (!email) return showToast('Enter your email address first.', 'error');
  const { error } = await sb.auth.resetPasswordForEmail(email);
  if (error) showToast(error.message, 'error');
  else showToast('Password reset link sent to your email.');
}

// ================= AUTHENTICATION =================
async function handleAuthSubmit(e) {
  e.preventDefault();
  const email = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-password').value;
  const fullName = document.getElementById('auth-name').value.trim();
  const errEl = document.getElementById('auth-error');
  const submitBtn = document.getElementById('auth-submit-btn');
  errEl.classList.add('hidden');
  submitBtn.disabled = true;
  submitBtn.classList.add('opacity-60', 'pointer-events-none');

  try {
    if (authMode === 'login') {
      const { data, error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
      showToast('Signed in successfully');
      await routeAuthenticatedUser(data.user);
    } else {
      if (!fullName) throw new Error('Please enter your full name.');
      const { data, error } = await sb.auth.signUp({ email, password, options: { data: { full_name: fullName } } });
      if (error) throw error;
      if (!data.session) {
        showToast('Account created! Check your email to confirm.');
        showAuth('login');
      } else {
        showToast('Account created! Request your locker days to get started.');
        await routeAuthenticatedUser(data.user);
      }
    }
  } catch (err) {
    errEl.textContent = err.message || 'Authentication failed.';
    errEl.classList.remove('hidden');
    showToast(errEl.textContent, 'error');
  } finally {
    submitBtn.disabled = false;
    submitBtn.classList.remove('opacity-60', 'pointer-events-none');
  }
}

async function signOut() {
  resetAppState();
  await sb.auth.signOut();
  showLanding();
  showToast('Signed out.');
}

async function routeAuthenticatedUser(user) {
  currentUser = user;
  let { data: profile, error } = await sb.from('profiles').select('*').eq('id', user.id).maybeSingle();
  if (error) {
    showToast(`Failed to load account profile: ${error.message}`, 'error');
    resetAppState();
    showAuth('login');
    return;
  }

  if (!profile) {
    const fallbackName = user.user_metadata?.full_name || (user.email ? user.email.split('@')[0] : 'Client');
    const { data: created, error: createErr } = await sb.from('profiles')
      .upsert({
        id: user.id,
        email: user.email,
        full_name: fallbackName,
        role: 'client'
      }, { onConflict: 'id' })
      .select('*')
      .single();

    if (createErr || !created) {
      showToast(createErr?.message || 'Account profile could not be initialized.', 'error');
      resetAppState();
      showAuth('login');
      return;
    }
    profile = created;
  }

  currentProfile = profile;
  clearRoleViews();
  hideAllViews();

  if (profile.role === 'admin') {
    document.getElementById('view-admin').classList.remove('hidden');
    document.getElementById('a-profile-name').textContent = profile.full_name || 'Admin';
    const firstAdminBtn = document.querySelector('#view-admin .side-link');
    setAdminTab('Overview', firstAdminBtn);
    await loadAdminDashboard();
  } else {
    document.getElementById('view-user').classList.remove('hidden');
    const name = profile.full_name || user.email || 'Client';
    document.getElementById('u-profile-name').textContent = name;
    const initials = name.trim().split(/\s+/).map(s => s[0]).join('').slice(0, 2).toUpperCase() || 'CL';
    document.getElementById('u-avatar').textContent = initials;
    document.getElementById('u-greeting').textContent = `Good day, ${name.split(' ')[0]}`;
    const firstUserBtn = document.querySelector('#view-user .side-link');
    setUserTab('Dashboard', firstUserBtn);
    await loadUserDashboard();
  }
  refreshIcons();
}

// ================= CLIENT DASHBOARD =================
function setUserTab(tab, btn) {
  if (!requireClient()) return;
  document.querySelectorAll('.user-tab').forEach(el => el.classList.add('hidden'));
  document.getElementById(`user-tab-${tab}`).classList.remove('hidden');
  document.querySelectorAll('#view-user .side-link').forEach(b => b.classList.remove('side-link-active'));
  if (btn) {
    btn.classList.add('side-link-active');
  } else {
    document.querySelectorAll('#view-user .side-link').forEach(b => {
      if (b.getAttribute('onclick')?.includes(`'${tab}'`)) b.classList.add('side-link-active');
    });
  }
  refreshIcons();
}

function selectRequestDays(days) {
  const input = document.getElementById('u-req-days-input');
  if (input) input.value = days;
  document.querySelectorAll('.req-day-pill').forEach(btn => {
    const active = Number(btn.dataset.days) === Number(days);
    btn.className = active
      ? 'req-day-pill rounded-lg border border-teal-500 bg-teal-50 py-1.5 text-xs font-bold text-teal-700 dark:bg-teal-950 dark:text-teal-300'
      : 'req-day-pill rounded-lg border border-slate-200 py-1.5 text-xs font-bold text-slate-600 transition hover:border-teal-500 dark:border-slate-700 dark:text-slate-300';
  });
  updateRequestPricePreview();
}

function updateRequestPricePreview() {
  const input = document.getElementById('u-req-days-input');
  const days = Math.max(1, Math.min(365, parseInt(input?.value, 10) || 1));
  const total = calcPricePhp(days);
  const formulaEl = document.getElementById('u-req-formula');
  const totalEl = document.getElementById('u-req-total-php');
  const rateLabel = document.getElementById('u-req-rate-label');
  if (formulaEl) formulaEl.textContent = `${days} × ${fmtPhp(DAILY_RATE_PHP)}/day`;
  if (totalEl) totalEl.textContent = fmtPhp(total);
  if (rateLabel) rateLabel.textContent = `${fmtPhp(DAILY_RATE_PHP)}/day • Pay Admin in person`;
}

async function handleSubmitSubscriptionRequest(customDays = null) {
  if (!requireClient()) return;
  if (isSubmittingRequest) return;
  if (userPendingSubscription) {
    showToast('You already have a pending request awaiting Admin confirmation.', 'error');
    return;
  }
  isSubmittingRequest = true;
  try {
    const rawDays = parseInt(customDays ?? document.getElementById('u-req-days-input')?.value, 10);
    if (!Number.isFinite(rawDays) || rawDays < 1 || rawDays > 365) {
      throw new Error('Please choose between 1 and 365 days.');
    }
    const days = rawDays;
    const total = calcPricePhp(days);
    const provisionalRenewal = new Date(Date.now() + days * 86400000).toISOString();

    const { error } = await sb.from('subscriptions').insert({
      user_id: currentUser.id,
      plan_id: null,
      status: 'pending',
      start_date: new Date().toISOString(),
      renewal_date: provisionalRenewal,
      requested_days: days,
      base_price_php: BASE_PRICE_PHP,
      daily_rate_php: DAILY_RATE_PHP,
      total_price_php: total
    });

    if (error) throw error;
    closeModal();
    showToast(`Request for ${days} days (${fmtPhp(total)}) submitted! Pay Admin in person to activate.`);
    await loadUserDashboard();
  } catch (err) {
    showToast(err.message || 'Could not submit request.', 'error');
  } finally {
    isSubmittingRequest = false;
  }
}

async function handleCancelPendingRequest() {
  if (!requireClient()) return;
  if (!userPendingSubscription || userPendingSubscription.status !== 'pending') return;
  const { error } = await sb.from('subscriptions')
    .update({ status: 'cancelled' })
    .eq('id', userPendingSubscription.id)
    .eq('user_id', currentUser.id);
  if (error) showToast(error.message, 'error');
  else {
    showToast('Pending request cancelled.');
    await loadUserDashboard();
  }
}

function openUserRenewModal() {
  if (!requireClient()) return;
  if (userPendingSubscription) {
    showToast('You already have a pending renewal awaiting Admin confirmation.', 'error');
    return;
  }
  openModal('Request subscription renewal', `
    <div class="space-y-4">
      <p class="text-xs leading-5 text-slate-500">Choose how many days to add. Your request will be sent to Admin for in-person payment confirmation.</p>
      <label class="field-label">
        Number of days (1–365)
        <input id="m-renew-days" type="number" min="1" max="365" value="30" class="field font-mono" oninput="updateRenewModalPrice()" />
      </label>
      <div class="rounded-xl bg-slate-50 p-3.5 dark:bg-slate-800">
        <div class="flex justify-between text-xs text-slate-500">
          <span id="m-renew-formula">30 × ${fmtPhp(DAILY_RATE_PHP)}/day</span>
          <span>Pay Admin in person</span>
        </div>
        <div class="mt-1 flex items-baseline justify-between">
          <span class="text-xs font-bold text-slate-600 dark:text-slate-300">Total due</span>
          <strong id="m-renew-total" class="text-2xl font-extrabold text-navy-950 dark:text-white">${fmtPhp(calcPricePhp(30))}</strong>
        </div>
      </div>
      <div class="flex justify-end gap-2 pt-2">
        <button type="button" class="btn-secondary" onclick="closeModal()">Cancel</button>
        <button type="button" class="btn-primary" onclick="handleSubmitSubscriptionRequest(document.getElementById('m-renew-days').value)">Submit renewal request</button>
      </div>
    </div>
  `);
}

function updateRenewModalPrice() {
  const days = Math.max(1, Math.min(365, parseInt(document.getElementById('m-renew-days')?.value, 10) || 1));
  document.getElementById('m-renew-formula').textContent = `${days} × ${fmtPhp(DAILY_RATE_PHP)}/day`;
  document.getElementById('m-renew-total').textContent = fmtPhp(calcPricePhp(days));
}

async function loadUserDashboard() {
  if (!requireClient()) return;
  try {
    const uid = currentUser.id;
    const [profileRes, lockerRes, subsRes, cardsRes, logsRes] = await Promise.all([
      sb.from('profiles').select('*').eq('id', uid).maybeSingle(),
      sb.from('lockers').select('*').eq('assigned_user_id', uid).limit(1).maybeSingle(),
      sb.from('subscriptions').select('*').eq('user_id', uid).order('created_at', { ascending: false }).limit(10),
      sb.from('rfid_cards').select('*').eq('user_id', uid).order('created_at', { ascending: false }),
      sb.from('access_logs').select('*').eq('user_id', uid).neq('method', 'admin').order('created_at', { ascending: false }).limit(15)
    ]);

    const firstErr = [profileRes, lockerRes, subsRes, cardsRes, logsRes].find(r => r.error)?.error;
    if (firstErr) throw firstErr;

    if (profileRes.data) {
      if (profileRes.data.role === 'admin') {
        await routeAuthenticatedUser(currentUser);
        return;
      }
      currentProfile = profileRes.data;
    }

    const subs = subsRes.data || [];
    const activeSub = subs.find(s => s.status === 'active' && new Date(s.renewal_date).getTime() > Date.now()) || null;
    const pendingSub = subs.find(s => s.status === 'pending') || null;
    const latestSub = subs[0] || null;

    userLocker = lockerRes.data || null;
    userSubscription = activeSub || pendingSub || latestSub;
    userPendingSubscription = pendingSub;
    userLogs = logsRes.data || [];

    // Populate Settings profile summary
    document.getElementById('u-set-fullname').textContent = currentProfile?.full_name || '—';
    document.getElementById('u-set-email').textContent = currentProfile?.email || currentUser.email || '—';
    const nickInput = document.getElementById('u-set-nickname');
    const nickBtn = document.getElementById('u-set-nickname-btn');
    const nickHint = document.getElementById('u-set-nickname-hint');
    if (nickInput && nickBtn && nickHint) {
      const canEditNick = Boolean(userLocker && activeSub);
      nickInput.disabled = !canEditNick;
      nickBtn.disabled = !canEditNick;
      nickBtn.classList.toggle('opacity-50', !canEditNick);
      nickBtn.classList.toggle('pointer-events-none', !canEditNick);
      nickHint.classList.toggle('hidden', canEditNick);
      if (!userLocker) nickInput.value = '';
    }

    // Primary Locker Status Card vs Onboarding Quick Guide
    const online = userLocker ? isOnline(userLocker.last_seen) : false;
    const hasActiveAccess = Boolean(activeSub && userLocker);
    const isSecure = userLocker && userLocker.lock_state === 'locked' && userLocker.door_state === 'closed';
    const lockerCard = document.getElementById('u-locker-card');
    const howtoCard = document.getElementById('u-howto-card');
    const recentPanel = document.getElementById('u-recent-activity-panel');
    if (lockerCard) lockerCard.classList.toggle('hidden', !hasActiveAccess);
    if (howtoCard) howtoCard.classList.toggle('hidden', hasActiveAccess);
    if (recentPanel) recentPanel.classList.toggle('hidden', !hasActiveAccess);

    const badge = document.getElementById('u-status-badge');
    const outer = document.getElementById('u-ring-outer');
    const inner = document.getElementById('u-ring-inner');
    const pill = document.getElementById('u-ring-pill');

    if (hasActiveAccess) {
      document.getElementById('u-side-subtitle').textContent = `Locker ${userLocker.locker_code} • ${userLocker.nickname || 'Primary'}`;
      document.getElementById('u-locker-title').textContent = `Locker ${userLocker.locker_code}`;
      document.getElementById('u-locker-loc').textContent = `${userLocker.nickname || 'Primary'} • ${userLocker.location || userLocker.device_id}`;
      document.getElementById('u-set-nickname').value = userLocker.nickname || '';

      badge.className = `badge ${isSecure ? 'badge-green' : 'badge-amber'}`;
      badge.innerHTML = `<span class="size-1.5 rounded-full bg-current"></span> ${userLocker.lock_state === 'locked' ? 'Locked' : 'Unlocked'} • ${userLocker.door_state}`;

      outer.className = `relative mx-auto grid size-48 place-items-center rounded-full border-[12px] bg-white shadow-inner dark:bg-slate-900 ${isSecure ? 'border-emerald-50 dark:border-emerald-950' : 'border-amber-50 dark:border-amber-950'}`;
      inner.className = `grid size-24 place-items-center rounded-full text-white ${isSecure ? 'bg-emerald-500 shadow-[0_12px_30px_rgba(16,185,129,.3)]' : 'bg-amber-500 shadow-[0_12px_30px_rgba(245,158,11,.3)]'}`;
      inner.innerHTML = `<i data-lucide="${isSecure ? 'lock-keyhole' : 'unlock'}" class="size-9"></i>`;
      pill.className = `absolute -bottom-1 rounded-full border bg-white px-3 py-1 text-xs font-bold shadow-sm dark:bg-slate-800 ${isSecure ? 'border-emerald-200 text-emerald-700 dark:border-emerald-900 dark:text-emerald-400' : 'border-amber-200 text-amber-700 dark:border-amber-900 dark:text-amber-400'}`;
      pill.textContent = isSecure ? 'SECURE' : (userLocker.door_state || 'UNLOCKED').toUpperCase();

      document.getElementById('u-headline').textContent = isSecure ? 'Your locker is securely locked' : 'Locker is currently unlocked or open';
      document.getElementById('u-subtext').textContent = 'Real-time lock and door telemetry synced from your ESP32 unit.';
      document.getElementById('u-mini-online').textContent = online ? 'Online' : 'Offline';
      document.getElementById('u-mini-online').className = `mt-1 text-sm font-bold ${online ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`;
      const doorEl = document.getElementById('u-mini-door');
      if (doorEl) {
        const isOpen = userLocker.door_state === 'open';
        doorEl.textContent = isOpen ? 'Open' : 'Closed';
        doorEl.className = `mt-1 text-sm font-bold ${isOpen ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`;
      }
      document.getElementById('u-mini-rssi').textContent = wifiLabel(userLocker.wifi_rssi);
      document.getElementById('u-mini-seen').textContent = fmtRelative(userLocker.last_seen);
      subscribeLockerRealtime(userLocker.id);
    } else {
      if (realtimeChannel) { sb.removeChannel(realtimeChannel); realtimeChannel = null; subscribedLockerId = null; }
      document.getElementById('u-side-subtitle').textContent = userLocker ? `Locker ${userLocker.locker_code} (Inactive)` : 'No locker assigned yet';
      document.getElementById('u-locker-title').textContent = userLocker ? `Locker ${userLocker.locker_code}` : 'Unassigned account';
      document.getElementById('u-locker-loc').textContent = 'Submit a subscription request & pay Admin in person';
      badge.className = 'badge badge-gray';
      badge.textContent = userLocker ? 'Access suspended' : 'Unassigned';
      outer.className = 'relative mx-auto grid size-48 place-items-center rounded-full border-[12px] border-slate-100 bg-white shadow-inner dark:border-slate-800 dark:bg-slate-900';
      inner.className = 'grid size-24 place-items-center rounded-full bg-slate-300 text-white dark:bg-slate-700';
      inner.innerHTML = '<i data-lucide="lock-keyhole" class="size-9"></i>';
      pill.className = 'absolute -bottom-1 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-bold text-slate-500 shadow-sm dark:border-slate-700 dark:bg-slate-800';
      pill.textContent = userLocker ? 'ACCESS INACTIVE' : 'PENDING SETUP';
      document.getElementById('u-headline').textContent = userLocker ? 'Locker access is currently inactive' : 'No locker assigned yet';
      document.getElementById('u-subtext').textContent = 'Request your preferred number of days on the right, then confirm and pay in person with Admin to activate your locker, RFID card, and default PIN.';
      document.getElementById('u-mini-online').textContent = '—';
      const doorEl = document.getElementById('u-mini-door');
      if (doorEl) { doorEl.textContent = '—'; doorEl.className = 'mt-1 text-sm font-bold text-navy-950 dark:text-white'; }
      document.getElementById('u-mini-rssi').textContent = '—';
      document.getElementById('u-mini-seen').textContent = '—';
    }

    // Subscription Card: Active (with optional pending renewal) / Pending / Request
    const latestStatus = latestSub?.status || 'none';
    const isLatestExpired = latestStatus === 'active' && new Date(latestSub.renewal_date).getTime() <= Date.now();
    const effectiveInactiveStatus = isLatestExpired ? 'expired' : latestStatus;

    const activeWrap = document.getElementById('u-sub-active-wrap');
    const pendingWrap = document.getElementById('u-sub-pending-wrap');
    const requestWrap = document.getElementById('u-sub-request-wrap');
    const activePendingNotice = document.getElementById('u-active-pending-notice');
    const renewBtn = document.getElementById('u-renew-btn');
    activeWrap.classList.add('hidden');
    pendingWrap.classList.add('hidden');
    requestWrap.classList.add('hidden');

    const banner = document.getElementById('u-blocked-banner');
    const stepper = document.getElementById('u-flow-stepper');
    if (stepper) {
      stepper.classList.toggle('hidden', Boolean(activeSub));
      const s1 = document.getElementById('u-step-1')?.querySelector('span');
      const s2 = document.getElementById('u-step-2')?.querySelector('span');
      if (s1 && s2) {
        const doneCls = 'grid size-7 shrink-0 place-items-center rounded-lg bg-emerald-500 text-xs font-bold text-white';
        const activeCls = 'grid size-7 shrink-0 place-items-center rounded-lg bg-teal-600 text-xs font-bold text-white';
        const idleCls = 'grid size-7 shrink-0 place-items-center rounded-lg bg-slate-200 text-xs font-bold text-slate-600 dark:bg-slate-800 dark:text-slate-300';
        s1.className = pendingSub ? doneCls : activeCls;
        s2.className = pendingSub ? activeCls : idleCls;
      }
    }

    if (activeSub) {
      activeWrap.classList.remove('hidden');
      banner.classList.add('hidden');
      const totalDays = Math.max(1, Number(activeSub.requested_days) || 30);
      const daysLeft = Math.max(0, Math.ceil((new Date(activeSub.renewal_date).getTime() - Date.now()) / 86400000));
      const pct = Math.min(100, Math.max(4, Math.round((daysLeft / totalDays) * 100)));

      document.getElementById('u-side-plan').textContent = `${totalDays}-Day Pass • ${daysLeft}d left`;
      document.getElementById('u-plan-name').textContent = `${totalDays}-Day Subscription`;
      document.getElementById('u-plan-renewal').textContent = `Valid until ${fmtShortDate(activeSub.renewal_date)} • Paid ${fmtPhp(activeSub.total_price_php || calcPricePhp(totalDays))}`;
      document.getElementById('u-days-left').textContent = `${daysLeft} days left`;
      document.getElementById('u-days-bar').style.width = `${pct}%`;

      const subBadge = document.getElementById('u-sub-badge');
      subBadge.className = 'badge badge-green';
      subBadge.innerHTML = '<span class="size-1.5 rounded-full bg-current"></span> ACTIVE';

      if (pendingSub) {
        const renDays = Number(pendingSub.requested_days) || 30;
        const renTotal = Number(pendingSub.total_price_php) || calcPricePhp(renDays);
        activePendingNotice.classList.remove('hidden');
        document.getElementById('u-active-pending-text').textContent = `+${renDays} days (${fmtPhp(renTotal)}) awaiting in-person payment confirmation.`;
        renewBtn.disabled = true;
        renewBtn.classList.add('opacity-50', 'pointer-events-none');
      } else {
        activePendingNotice.classList.add('hidden');
        renewBtn.disabled = false;
        renewBtn.classList.remove('opacity-50', 'pointer-events-none');
      }
    } else if (pendingSub) {
      pendingWrap.classList.remove('hidden');
      banner.classList.remove('hidden');
      const reqDays = Number(pendingSub.requested_days) || 30;
      const reqTotal = Number(pendingSub.total_price_php) || calcPricePhp(reqDays);

      document.getElementById('u-blocked-title').textContent = 'Waiting for Admin payment confirmation';
      document.getElementById('u-blocked-msg').textContent = `Please pay ${fmtPhp(reqTotal)} in person to Admin to activate your ${reqDays}-day locker access.`;
      document.getElementById('u-side-plan').textContent = `Pending (${reqDays} days)`;
      document.getElementById('u-pending-days').textContent = `${reqDays}-Day Locker Pass`;
      document.getElementById('u-pending-total').textContent = `${fmtPhp(reqTotal)} due in person`;
      document.getElementById('u-pending-breakdown').textContent = `${reqDays} days × ${fmtPhp(pendingSub.daily_rate_php ?? DAILY_RATE_PHP)}/day`;
    } else {
      requestWrap.classList.remove('hidden');
      if (selectedLandingDays) {
        selectRequestDays(selectedLandingDays);
        selectedLandingDays = null;
      } else {
        updateRequestPricePreview();
      }
      const showWarn = effectiveInactiveStatus === 'revoked' || effectiveInactiveStatus === 'expired';
      banner.classList.toggle('hidden', !showWarn);
      if (showWarn) {
        document.getElementById('u-blocked-title').textContent = effectiveInactiveStatus === 'revoked' ? 'Locker access revoked by Admin' : 'Your locker subscription has expired';
        document.getElementById('u-blocked-msg').textContent = effectiveInactiveStatus === 'revoked'
          ? (latestSub?.revoked_reason || 'Contact Admin in person.')
          : 'Submit a new subscription request and pay Admin in person to restore access.';
      }
      document.getElementById('u-side-plan').textContent = effectiveInactiveStatus === 'none' ? 'Not subscribed yet' : effectiveInactiveStatus;
    }

    // Read-Only RFID Cards (Admin-issued only)
    const cards = cardsRes.data || [];
    document.getElementById('u-rfid-list').innerHTML = cards.length === 0
      ? `<p class="text-sm text-slate-400">No RFID card issued yet. Admin will provide your physical card upon payment confirmation.</p>`
      : cards.map(c => {
        const cardUsable = Boolean(c.active && activeSub);
        return `
        <div class="flex items-center justify-between py-3 first:pt-0 last:pb-0">
          <div class="flex items-center gap-3">
            <span class="grid size-9 place-items-center rounded-xl bg-teal-50 text-teal-700 dark:bg-teal-950 dark:text-teal-300"><i data-lucide="tag" class="size-4"></i></span>
            <div>
              <p class="text-sm font-bold text-navy-950 dark:text-white">${escapeHtml(c.label || 'Issued RFID Card')}</p>
              <p class="font-mono text-xs text-slate-400">${escapeHtml(c.uid)}</p>
            </div>
          </div>
          <span class="badge ${cardUsable ? 'badge-green' : 'badge-gray'}">${cardUsable ? 'Active' : (c.active ? 'Inactive sub' : 'Disabled')}</span>
        </div>
      `;
      }).join('');

    // Read-Only Keypad PIN status
    const hasPin = Boolean(currentProfile?.pin_hash);
    const pinActive = Boolean(hasPin && activeSub);
    const pinBadge = document.getElementById('u-pin-status-badge');
    pinBadge.className = `badge ${pinActive ? 'badge-green' : (hasPin ? 'badge-amber' : 'badge-gray')}`;
    pinBadge.textContent = pinActive ? 'Configured' : (hasPin ? 'Suspended' : 'Not set');
    document.getElementById('u-pin-updated-text').textContent = hasPin
      ? `Default Keypad PIN is ${pinActive ? 'active' : 'on file (requires active subscription)'} (last set ${fmtDateTime(currentProfile.pin_updated_at || currentProfile.updated_at)}).`
      : 'No Keypad PIN assigned yet. Admin will provide your default PIN upon approval.';

    // Limited Client Activity Logs (latest 15, non-admin events)
    const renderLogRows = (rows) => rows.length === 0
      ? `<tr><td colspan="4" class="text-center text-slate-400">No locker activity recorded yet.</td></tr>`
      : rows.map(l => `
        <tr class="${l.result === 'failed' ? 'bg-red-50/40 dark:bg-red-950/20' : ''}">
          <td>${fmtDateTime(l.created_at)}</td>
          <td><span class="method-chip">${escapeHtml(l.method)}</span></td>
          <td class="font-medium text-navy-950 dark:text-slate-200">${escapeHtml(l.action)}</td>
          <td>${renderLogStatusBadge(l)}</td>
        </tr>
      `).join('');

    document.getElementById('u-recent-logs').innerHTML = renderLogRows(userLogs.slice(0, 5));
    document.getElementById('u-all-logs').innerHTML = renderLogRows(userLogs);
    refreshIcons();
  } catch (err) {
    showToast(err.message || 'Failed to load dashboard.', 'error');
  }
}

function subscribeLockerRealtime(lockerId) {
  if (subscribedLockerId === lockerId && realtimeChannel) return;
  if (realtimeChannel) sb.removeChannel(realtimeChannel);
  subscribedLockerId = lockerId;
  realtimeChannel = sb.channel(`locker-rt-${lockerId}`)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'lockers', filter: `id=eq.${lockerId}` }, () => loadUserDashboard())
    .subscribe();
}

async function handleUpdateNickname(e) {
  e.preventDefault();
  if (!requireClient()) return;
  if (!userLocker) return showToast('No locker assigned yet.', 'error');
  const nick = document.getElementById('u-set-nickname').value.trim();
  const { error } = await sb.from('lockers')
    .update({ nickname: nick || 'Primary' })
    .eq('id', userLocker.id)
    .eq('assigned_user_id', currentUser.id);
  if (error) showToast(error.message, 'error');
  else { showToast('Locker nickname saved'); loadUserDashboard(); }
}

// ================= ADMIN DASHBOARD =================
function setAdminTab(tab, btn) {
  if (!requireAdmin()) return;
  document.querySelectorAll('.admin-tab').forEach(el => el.classList.add('hidden'));
  document.getElementById(`admin-tab-${tab}`).classList.remove('hidden');
  document.querySelectorAll('#view-admin .side-link').forEach(b => b.classList.remove('side-link-active'));
  if (btn) {
    btn.classList.add('side-link-active');
  } else {
    document.querySelectorAll('#view-admin .side-link').forEach(b => {
      if (b.getAttribute('onclick')?.includes(`'${tab}'`)) b.classList.add('side-link-active');
    });
  }
  refreshIcons();
}

async function loadAdminDashboard() {
  if (!requireAdmin()) return;
  try {
    const [profilesRes, lockersRes, subsRes, cardsRes, alertsRes, logsRes] = await Promise.all([
      sb.from('profiles').select('*').order('created_at', { ascending: false }),
      sb.from('lockers').select('*').order('locker_code', { ascending: true }),
      sb.from('subscriptions').select('*').order('created_at', { ascending: false }),
      sb.from('rfid_cards').select('*').order('created_at', { ascending: false }),
      sb.from('alerts').select('*, locker:lockers(locker_code)').eq('resolved', false).order('created_at', { ascending: false }),
      sb.from('access_logs').select('*, locker:lockers(locker_code)').order('created_at', { ascending: false }).limit(150)
    ]);

    const firstErr = [profilesRes, lockersRes, subsRes, cardsRes, alertsRes, logsRes].find(r => r.error)?.error;
    if (firstErr) throw firstErr;

    adminData.users = profilesRes.data || [];
    adminData.lockers = lockersRes.data || [];
    adminData.subs = subsRes.data || [];
    adminData.cards = cardsRes.data || [];
    adminData.alerts = alertsRes.data || [];
    adminData.logs = logsRes.data || [];

    const onlineCount = adminData.lockers.filter(l => isOnline(l.last_seen)).length;
    const pendingSubs = adminData.subs.filter(s => s.status === 'pending');
    const criticalAlerts = adminData.alerts.filter(a => a.severity === 'critical').length;

    document.getElementById('a-kpi-lockers').textContent = onlineCount;
    document.getElementById('a-kpi-lockers-sub').textContent = `${adminData.lockers.length} total registered`;
    document.getElementById('a-kpi-pending').textContent = pendingSubs.length;
    document.getElementById('a-kpi-pending-sub').textContent = pendingSubs.length === 1 ? '1 client awaiting payment' : `${pendingSubs.length} awaiting payment & setup`;
    document.getElementById('a-kpi-events').textContent = adminData.logs.length.toLocaleString();
    document.getElementById('a-kpi-alerts').textContent = adminData.alerts.length;
    document.getElementById('a-kpi-alerts-sub').textContent = `${criticalAlerts} critical`;

    const pendingBadge = document.getElementById('a-nav-pending-count');
    pendingBadge.textContent = pendingSubs.length;
    pendingBadge.classList.toggle('hidden', pendingSubs.length === 0);

    const alertBadge = document.getElementById('a-nav-alert-count');
    alertBadge.textContent = adminData.alerts.length;
    alertBadge.classList.toggle('hidden', adminData.alerts.length === 0);

    renderAdminPendingRequests(pendingSubs);
    renderAdminCharts();
    renderAdminOverviewActivity();
    renderAdminUsers();
    renderAdminLockers();
    renderAdminAlerts();
    renderAdminLogs();
    subscribeAdminRealtime();
    refreshIcons();
  } catch (err) {
    showToast(err.message || 'Failed to load admin dashboard.', 'error');
  }
}

function subscribeAdminRealtime() {
  if (adminRealtimeChannel) return;
  adminRealtimeChannel = sb.channel('admin-live-feed')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'subscriptions' }, () => { if (isAdminUser()) loadAdminDashboard(); })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'lockers' }, () => { if (isAdminUser()) loadAdminDashboard(); })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'alerts' }, () => { if (isAdminUser()) loadAdminDashboard(); })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'access_logs' }, (payload) => {
      if (!isAdminUser()) return;
      const row = payload.new;
      if (row && String(row.method || '').toLowerCase() === 'rfid') {
        const m = String(row.action || '').match(/\(([0-9A-Fa-f:]{8,})\)/);
        if (m) {
          const uid = m[1].toUpperCase();
          const target = document.getElementById('m-app-rfid') || document.getElementById('m-admin-rfid-uid');
          if (target) {
            target.value = uid;
            showToast(`Auto-filled scanned RFID: ${uid}`);
            refreshRecentRfidScans(target.id);
          }
        }
      }
    })
    .subscribe();
}

function renderAdminPendingRequests(pendingSubs) {
  const ovPanel = document.getElementById('a-overview-pending-panel');
  const usPanel = document.getElementById('a-users-pending-panel');
  const hasPending = pendingSubs.length > 0;
  ovPanel.classList.toggle('hidden', !hasPending);
  usPanel.classList.toggle('hidden', !hasPending);
  document.getElementById('a-overview-pending-badge').textContent = `${pendingSubs.length} pending`;

  const rowsHtml = pendingSubs.map(s => {
    const u = adminData.users.find(x => x.id === s.user_id);
    const days = Number(s.requested_days) || 30;
    const total = Number(s.total_price_php) || calcPricePhp(days);
    return `
      <tr>
        <td>
          <span class="table-primary">${escapeHtml(u?.full_name || 'Client')}</span>
          <span class="table-secondary">${escapeHtml(u?.email || '')}</span>
        </td>
        <td class="font-bold text-navy-950 dark:text-white">${days} days</td>
        <td class="font-mono font-extrabold text-teal-700 dark:text-teal-400">${fmtPhp(total)}</td>
        <td>${fmtRelative(s.created_at)}</td>
        <td class="flex flex-wrap gap-2">
          <button class="btn-primary min-h-8 px-3 text-xs" onclick="openApproveRequestModal('${s.id}')">Approve &amp; Provision</button>
          <button class="btn-secondary min-h-8 px-2.5 text-xs text-red-600" onclick="declinePendingRequest('${s.id}')">Decline</button>
        </td>
      </tr>
    `;
  }).join('');

  document.getElementById('a-overview-pending-table').innerHTML = rowsHtml;
  document.getElementById('a-users-pending-table').innerHTML = rowsHtml;
}

function renderAdminOverviewActivity() {
  const rows = adminData.logs.slice(0, 6);
  document.getElementById('a-overview-activity').innerHTML = rows.length === 0
    ? `<tr><td colspan="4" class="text-center text-slate-400">No locker activity yet.</td></tr>`
    : rows.map(l => `
      <tr class="${l.result === 'failed' ? 'bg-red-50/40 dark:bg-red-950/20' : ''}">
        <td>
          <span class="table-primary">${escapeHtml(l.actor_name || 'Unknown')}</span>
          <span class="table-secondary">${escapeHtml(l.action)} (${escapeHtml(l.method)})</span>
        </td>
        <td class="font-mono font-semibold">${escapeHtml(l.locker?.locker_code || '—')}</td>
        <td class="text-xs">${fmtRelative(l.created_at)}</td>
        <td>${renderLogStatusBadge(l)}</td>
      </tr>
    `).join('');
}

function renderAdminCharts() {
  // 7-day Access Bar Chart
  const now = new Date();
  const buckets = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000);
    buckets.push({ key: d.toISOString().slice(0, 10), label: d.toLocaleDateString('en-US', { weekday: 'short' }), ok: 0, fail: 0 });
  }
  adminData.logs.forEach(l => {
    const b = buckets.find(x => x.key === new Date(l.created_at).toISOString().slice(0, 10));
    if (b) { if (l.result === 'failed') b.fail++; else b.ok++; }
  });
  const maxVal = Math.max(1, ...buckets.map(b => b.ok + b.fail));
  document.getElementById('a-7day-chart').innerHTML = buckets.map(b => {
    const okH = Math.round((b.ok / maxVal) * 120);
    const failH = Math.round((b.fail / maxVal) * 120);
    return `
      <div class="flex flex-1 flex-col items-center gap-2">
        <div class="flex h-32 w-full max-w-[34px] flex-col justify-end gap-0.5 rounded-t-lg bg-slate-100/70 p-1 dark:bg-slate-800/50">
          ${failH > 0 ? `<div class="w-full rounded-sm bg-red-400" style="height:${Math.max(4, failH)}px" title="Failed: ${b.fail}"></div>` : ''}
          ${okH > 0 ? `<div class="w-full rounded-sm bg-teal-500" style="height:${Math.max(4, okH)}px" title="Success: ${b.ok}"></div>` : ''}
        </div>
        <span class="text-[11px] font-semibold text-slate-400">${b.label}</span>
      </div>
    `;
  }).join('');

  // Subscription Status Donut Chart
  const activeCount = adminData.subs.filter(s => s.status === 'active' && new Date(s.renewal_date).getTime() > Date.now()).length;
  const pendingCount = adminData.subs.filter(s => s.status === 'pending').length;
  const inactiveCount = adminData.subs.filter(s => ['expired', 'revoked', 'cancelled'].includes(s.status) || (s.status === 'active' && new Date(s.renewal_date).getTime() <= Date.now())).length;

  const items = [
    { name: 'Active', count: activeCount, color: '#0d9488' },
    { name: 'Pending', count: pendingCount, color: '#f59e0b' },
    { name: 'Expired / Revoked', count: inactiveCount, color: '#64748b' }
  ];
  const total = Math.max(1, activeCount + pendingCount + inactiveCount);
  let offset = 0;
  const radius = 44;
  const circ = 2 * Math.PI * radius;
  const circles = items.map(it => {
    const len = (it.count / total) * circ;
    const seg = `<circle cx="60" cy="60" r="${radius}" fill="transparent" stroke="${it.color}" stroke-width="14" stroke-dasharray="${len} ${circ}" stroke-dashoffset="${-offset}" />`;
    offset += len;
    return seg;
  }).join('');

  document.getElementById('a-donut-wrap').innerHTML = `
    <div class="relative size-32">
      <svg viewBox="0 0 120 120" class="-rotate-90 size-32">${circles}</svg>
      <div class="absolute inset-0 flex flex-col items-center justify-center">
        <strong class="text-xl font-extrabold text-navy-950 dark:text-white">${activeCount}</strong>
        <span class="text-[10px] font-semibold text-slate-400">Active</span>
      </div>
    </div>
  `;
  document.getElementById('a-plan-legend').innerHTML = items.map(it => `
    <div class="flex items-center text-sm">
      <span class="mr-2 size-2 rounded-full" style="background:${it.color}"></span>
      <span class="flex-1 text-slate-500">${it.name}</span>
      <strong class="text-navy-950 dark:text-white">${it.count}</strong>
    </div>
  `).join('');
}

function renderAdminUsers() {
  const q = (document.getElementById('a-user-search').value || '').toLowerCase();
  const filter = document.getElementById('a-user-filter')?.value || 'clients';
  const rows = adminData.users.filter(u => {
    const matchesQuery = (u.full_name || '').toLowerCase().includes(q) || (u.email || '').toLowerCase().includes(q);
    if (!matchesQuery) return false;
    if (filter === 'all') return true;
    if (u.role === 'admin') return false;
    if (filter === 'clients') return true;
    const hasPending = adminData.subs.some(s => s.user_id === u.id && s.status === 'pending');
    const hasActive = adminData.subs.some(s => s.user_id === u.id && s.status === 'active' && new Date(s.renewal_date).getTime() > Date.now());
    if (filter === 'pending') return hasPending;
    if (filter === 'active') return hasActive;
    if (filter === 'inactive') return !hasActive && !hasPending;
    return true;
  });
  document.getElementById('a-users-table').innerHTML = rows.map(u => {
    const isAdmin = u.role === 'admin';
    const locker = adminData.lockers.find(l => l.assigned_user_id === u.id);
    const activeSub = adminData.subs.find(s => s.user_id === u.id && s.status === 'active' && new Date(s.renewal_date).getTime() > Date.now());
    const pendingSub = adminData.subs.find(s => s.user_id === u.id && s.status === 'pending');
    const latestSub = adminData.subs.find(s => s.user_id === u.id);
    const sub = activeSub || pendingSub || latestSub;
    const isSubExpired = Boolean(sub && sub.status === 'active' && new Date(sub.renewal_date).getTime() <= Date.now());
    const effectiveSubStatus = !sub ? null : (isSubExpired ? 'expired' : sub.status);
    const userCards = adminData.cards.filter(c => c.user_id === u.id && c.active);
    const subDays = sub ? (Number(sub.requested_days) || 30) : 0;
    const subTotal = sub ? (Number(sub.total_price_php) || calcPricePhp(subDays)) : 0;
    const subBadgeCls = !effectiveSubStatus ? 'badge-gray' : effectiveSubStatus === 'active' ? 'badge-green' : effectiveSubStatus === 'pending' ? 'badge-amber' : 'badge-red';

    return `
      <tr>
        <td>
          <span class="table-primary">${escapeHtml(u.full_name || '—')} ${isAdmin ? '<span class="ml-1 badge badge-teal">admin</span>' : ''}</span>
          <span class="table-secondary">${escapeHtml(u.email)}</span>
        </td>
        <td class="font-mono font-semibold">${locker ? escapeHtml(locker.locker_code) : '<span class="text-slate-400 font-sans font-normal">Unassigned</span>'}</td>
        <td>
          ${isAdmin
            ? '<span class="text-xs text-slate-400">System Administrator</span>'
            : sub
              ? `<div class="flex flex-col gap-1">
                  <span class="badge ${subBadgeCls}">${escapeHtml(effectiveSubStatus)} • ${subDays}d (${fmtPhp(subTotal)})</span>
                  <span class="text-[11px] text-slate-400">${effectiveSubStatus === 'active' ? `Until ${fmtShortDate(sub.renewal_date)}` : isSubExpired ? `Expired ${fmtShortDate(sub.renewal_date)}` : fmtRelative(sub.created_at)}</span>
                  ${activeSub && pendingSub ? `<span class="badge badge-amber">+${Number(pendingSub.requested_days) || 30}d renewal pending</span>` : ''}
                 </div>`
              : '<span class="text-xs text-slate-400">No subscription</span>'}
        </td>
        <td>
          ${isAdmin
            ? '<span class="text-xs text-slate-400">—</span>'
            : `<div class="flex flex-col gap-1 text-xs">
                <span class="${u.pin_hash ? 'font-semibold text-emerald-700 dark:text-emerald-400' : 'text-slate-400'}">PIN: ${u.pin_hash ? 'Set' : 'Not set'}</span>
                <span class="text-slate-500">RFID: ${userCards.length} active</span>
              </div>`}
        </td>
        <td class="flex flex-wrap gap-2">
          ${isAdmin
            ? '<span class="text-xs text-slate-400">Protected</span>'
            : `${pendingSub ? `<button class="btn-primary min-h-8 px-2.5 text-xs" onclick="openApproveRequestModal('${pendingSub.id}')">Approve</button>` : ''}
               <button class="btn-secondary min-h-8 px-2.5 text-xs" onclick="openManageCredentialsModal('${u.id}')">PIN &amp; RFID</button>
               ${activeSub ? `<button class="btn-secondary min-h-8 px-2.5 text-xs text-red-600" onclick="openRevokeSubModal('${activeSub.id}', '${u.id}')">Revoke</button>` : ''}
               ${!activeSub && locker ? `<button class="btn-secondary min-h-8 px-2.5 text-xs text-amber-700 dark:text-amber-400" onclick="adminUnassignLocker('${locker.id}')">Release locker</button>` : ''}`}
        </td>
      </tr>
    `;
  }).join('');
}

function renderAdminLockers() {
  document.getElementById('a-lockers-table').innerHTML = adminData.lockers.map(l => {
    const owner = adminData.users.find(u => u.id === l.assigned_user_id);
    return `
      <tr>
        <td><span class="table-primary font-mono">${escapeHtml(l.locker_code)}</span></td>
        <td class="font-mono text-xs">${escapeHtml(l.device_id)}</td>
        <td>${owner ? escapeHtml(owner.full_name || owner.email) : '<span class="text-slate-400">Unassigned</span>'}</td>
        <td><span class="badge ${l.lock_state === 'locked' ? 'badge-green' : 'badge-amber'}">${escapeHtml(l.lock_state)} • ${escapeHtml(l.door_state)}</span></td>
        <td class="font-mono">${l.wifi_rssi ? `${l.wifi_rssi} dBm` : '—'}</td>
        <td>${fmtRelative(l.last_seen)}</td>
        <td class="flex flex-wrap gap-2">
          <button class="btn-primary min-h-8 px-2.5 text-xs" onclick="adminForceOpenLocker('${l.id}')">Force Open</button>
          ${l.assigned_user_id
            ? `<button class="btn-secondary min-h-8 px-2.5 text-xs text-amber-700 dark:text-amber-400" onclick="adminUnassignLocker('${l.id}')">Unassign</button>`
            : `<button class="btn-secondary min-h-8 px-2.5 text-xs text-teal-700 dark:text-teal-400" onclick="openAssignLockerModal('${l.id}')">Assign</button>`}
          <button class="btn-secondary min-h-8 px-2.5 text-xs" onclick="openEditLockerModal('${l.id}')">Edit</button>
        </td>
      </tr>
    `;
  }).join('');
}

function renderAdminAlerts() {
  const renderRows = (list, withAction) => list.length === 0
    ? `<tr><td colspan="5" class="text-center text-slate-400">No unresolved alerts.</td></tr>`
    : list.map(a => `
      <tr>
        <td>${withAction ? fmtDateTime(a.created_at) : `<span class="table-primary capitalize">${escapeHtml((a.type || 'alert').replace(/_/g, ' '))}</span>`}</td>
        <td class="font-mono">${escapeHtml(a.locker?.locker_code || '—')}</td>
        ${withAction
          ? `<td><span class="badge ${a.severity === 'critical' ? 'badge-red' : 'badge-amber'}">${escapeHtml(a.severity)}</span></td><td class="max-w-xs truncate">${escapeHtml(a.message)}</td><td><button class="btn-secondary min-h-8 px-3 text-xs" onclick="resolveAlert('${a.id}')">Resolve</button></td>`
          : `<td class="max-w-xs truncate">${escapeHtml(a.message)}</td><td>${fmtRelative(a.created_at)}</td><td><span class="badge ${a.severity === 'critical' ? 'badge-red' : 'badge-amber'}">${escapeHtml(a.severity)}</span></td>`}
      </tr>
    `).join('');

  document.getElementById('a-overview-alerts').innerHTML = renderRows(adminData.alerts.slice(0, 5), false);
  document.getElementById('a-alerts-table').innerHTML = renderRows(adminData.alerts, true);
}

function renderAdminLogs() {
  const f = document.getElementById('a-log-filter').value;
  const rows = adminData.logs.filter(l => f === 'all' || l.result === f);
  document.getElementById('a-logs-table').innerHTML = rows.map(l => `
    <tr class="${l.result === 'failed' ? 'bg-red-50/40 dark:bg-red-950/20' : ''}">
      <td>${fmtDateTime(l.created_at)}</td>
      <td class="font-semibold text-navy-950 dark:text-white">${escapeHtml(l.actor_name || '—')}</td>
      <td class="font-mono">${escapeHtml(l.locker?.locker_code || '—')}</td>
      <td><span class="method-chip">${escapeHtml(l.method)}</span></td>
      <td>${escapeHtml(l.action)}</td>
      <td>${renderLogStatusBadge(l)}</td>
    </tr>
  `).join('');
}

// ================= ADMIN: APPROVE PAYMENT & PROVISION LOCKER/RFID/PIN =================
function getRecentScannedRfidUids() {
  const seen = new Set();
  const list = [];
  for (const l of adminData.logs) {
    if (String(l.method || '').toLowerCase() !== 'rfid') continue;
    const m = String(l.action || '').match(/\(([0-9A-Fa-f:]{8,})\)/);
    if (!m) continue;
    const uid = m[1].toUpperCase();
    if (!seen.has(uid)) {
      seen.add(uid);
      list.push({ uid, when: fmtRelative(l.created_at) });
      if (list.length >= 3) break;
    }
  }
  return list;
}

async function requestLockerScanMode(lockerId) {
  if (!requireAdmin()) return;
  if (activeScanLockerId && activeScanLockerId !== lockerId) {
    await sb.from('lockers').update({ scan_requested: false }).eq('id', activeScanLockerId);
  }
  activeScanLockerId = lockerId || null;
  const hint = document.getElementById('rfid-scan-status');
  if (!lockerId) {
    if (hint) hint.textContent = '';
    return;
  }
  const locker = adminData.lockers.find(l => l.id === lockerId);
  const { error } = await sb.from('lockers').update({ scan_requested: true }).eq('id', lockerId);
  if (error) {
    if (hint) hint.textContent = '';
    return;
  }
  if (hint) {
    hint.textContent = `Locker ${locker?.locker_code || ''} ready — tap RFID card on reader to auto-fill.`;
  }
}

function renderRfidQuickPickHtml(targetInputId) {
  const scans = getRecentScannedRfidUids();
  const pills = scans.length === 0
    ? '<span class="text-[11px] text-slate-400">Tap a card on the selected locker to auto-fill.</span>'
    : scans.map(s => `<button type="button" onclick="document.getElementById('${targetInputId}').value='${s.uid}'" class="rounded-lg border border-teal-300 bg-teal-50 px-2 py-1 font-mono text-[11px] font-bold text-teal-800 hover:bg-teal-100 dark:border-teal-800 dark:bg-teal-950 dark:text-teal-300">${s.uid} <span class="font-sans font-normal opacity-75">(${s.when})</span></button>`).join('');
  return `
    <p id="rfid-scan-status" class="mt-1.5 text-[11px] font-semibold text-teal-700 dark:text-teal-400"></p>
    <div id="rfid-quick-pick-${targetInputId}" class="mt-1.5 flex flex-wrap items-center gap-1.5">
      ${pills}
      <button type="button" onclick="refreshRecentRfidScans('${targetInputId}')" class="rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300">↻ Refresh scans</button>
    </div>
  `;
}

async function refreshRecentRfidScans(targetInputId) {
  if (!requireAdmin()) return;
  const { data, error } = await sb.from('access_logs').select('*, locker:lockers(locker_code)').order('created_at', { ascending: false }).limit(150);
  if (error) return showToast(error.message, 'error');
  adminData.logs = data || [];
  const wrap = document.getElementById(`rfid-quick-pick-${targetInputId}`);
  if (wrap) wrap.outerHTML = renderRfidQuickPickHtml(targetInputId);
}

function openApproveRequestModal(subId) {
  if (!requireAdmin()) return;
  const sub = adminData.subs.find(s => s.id === subId);
  if (!sub || sub.status !== 'pending') {
    showToast('This request is no longer pending.', 'error');
    return;
  }
  const client = adminData.users.find(u => u.id === sub.user_id);
  const currentLocker = adminData.lockers.find(l => l.assigned_user_id === sub.user_id);
  const existingCards = adminData.cards.filter(c => c.user_id === sub.user_id && c.active);
  const availableLockersCount = adminData.lockers.filter(l => !l.assigned_user_id || l.assigned_user_id === sub.user_id).length;
  const activeSub = adminData.subs.find(s => s.user_id === sub.user_id && s.status === 'active' && new Date(s.renewal_date).getTime() > Date.now());
  const days = Number(sub.requested_days) || 30;

  // Sort lockers: currently assigned to this user first, then unassigned, then others (disabled)
  const sortedLockers = [...adminData.lockers].sort((a, b) => {
    const score = (l) => l.assigned_user_id === sub.user_id ? 0 : (!l.assigned_user_id ? 1 : 2);
    return score(a) - score(b);
  });

  const lockerOptions = sortedLockers.map(l => {
    const owner = adminData.users.find(u => u.id === l.assigned_user_id);
    const takenByOther = Boolean(l.assigned_user_id && l.assigned_user_id !== sub.user_id);
    const label = l.assigned_user_id === sub.user_id
      ? `${l.locker_code} (Currently assigned to this client)`
      : !l.assigned_user_id
        ? `${l.locker_code} — Available`
        : `${l.locker_code} — Assigned to ${owner?.full_name || owner?.email || 'another user'} (Unavailable)`;
    return `<option value="${l.id}" ${currentLocker?.id === l.id ? 'selected' : ''} ${takenByOther ? 'disabled' : ''}>${escapeHtml(label)}</option>`;
  }).join('');

  openModal(`Approve & Provision — ${escapeHtml(client?.full_name || client?.email || 'Client')}`, `
    <form class="space-y-4" onsubmit="submitApproveRequest(event, '${sub.id}', '${sub.user_id}')">
      ${activeSub ? `<div class="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
        <strong>Renewal:</strong> Client has an active plan until <strong>${fmtShortDate(activeSub.renewal_date)}</strong>. Approved days will extend from that date.
      </div>` : ''}
      <div class="rounded-xl bg-teal-50/70 p-3.5 text-xs dark:bg-teal-950/40">
        <div class="flex justify-between text-slate-600 dark:text-slate-300">
          <span id="m-app-formula">${days} × ${fmtPhp(DAILY_RATE_PHP)}/day</span>
          <span>In-person payment</span>
        </div>
        <div class="mt-1 flex items-baseline justify-between">
          <span class="font-bold text-navy-950 dark:text-white">Confirmed amount paid</span>
          <strong id="m-app-total" class="text-xl font-extrabold text-teal-700 dark:text-teal-400">${fmtPhp(calcPricePhp(days))}</strong>
        </div>
      </div>

      <label class="field-label">
        Confirmed days
        <input id="m-app-days" type="number" min="1" max="365" value="${days}" class="field font-mono" required oninput="updateApproveModalPrice()" />
      </label>

      <label class="field-label">
        Assign Locker
        <select id="m-app-locker" class="field" required onchange="requestLockerScanMode(this.value)">
          <option value="">-- Select an available locker --</option>
          ${lockerOptions}
        </select>
        ${availableLockersCount === 0 ? '<span class="mt-1 block text-[11px] font-normal text-red-600">No available lockers! Register a new locker or release an expired one first.</span>' : ''}
      </label>

      <label class="field-label">
        Issue Physical RFID Card UID ${existingCards.length > 0 ? '(optional — client already has active card)' : currentLocker ? '(optional if keeping existing card)' : '(recommended)'}
        <input id="m-app-rfid" class="field font-mono uppercase" placeholder="e.g. DE:AD:BE:EF" />
        ${existingCards.length > 0 ? `<span class="mt-1 block text-[11px] font-normal text-slate-400">Active on file: ${existingCards.map(c => escapeHtml(c.uid)).join(', ')}</span>` : ''}
      </label>
      ${renderRfidQuickPickHtml('m-app-rfid')}

      <label class="field-label">
        Set Default Keypad PIN (4–8 digits) ${client?.pin_hash ? '(leave blank to keep existing PIN)' : '(required for keypad)'}
        <input id="m-app-pin" class="field font-mono" inputmode="numeric" minlength="4" maxlength="8" placeholder="e.g. 4821" ${client?.pin_hash ? '' : 'required'} />
      </label>

      <div class="flex justify-end gap-2 pt-2">
        <button type="button" class="btn-secondary" onclick="closeModal()">Cancel</button>
        <button type="submit" class="btn-primary">Confirm Payment &amp; Activate</button>
      </div>
    </form>
  `);
  if (currentLocker?.id) requestLockerScanMode(currentLocker.id);
}

function updateApproveModalPrice() {
  const days = Math.max(1, Math.min(365, parseInt(document.getElementById('m-app-days')?.value, 10) || 1));
  document.getElementById('m-app-formula').textContent = `${days} × ${fmtPhp(DAILY_RATE_PHP)}/day`;
  document.getElementById('m-app-total').textContent = fmtPhp(calcPricePhp(days));
}

async function submitApproveRequest(e, subId, userId) {
  e.preventDefault();
  if (!requireAdmin()) return;
  try {
    const days = Math.max(1, Math.min(365, parseInt(document.getElementById('m-app-days').value, 10) || 1));
    const lockerId = document.getElementById('m-app-locker').value;
    const rfidUid = document.getElementById('m-app-rfid').value.trim().toUpperCase();
    const rawPin = document.getElementById('m-app-pin').value.trim();
    const total = calcPricePhp(days);

    if (!lockerId) throw new Error('Please select an available locker to assign.');

    const selectedLocker = adminData.lockers.find(l => l.id === lockerId);
    if (!selectedLocker) throw new Error('Selected locker not found.');
    if (selectedLocker.assigned_user_id && selectedLocker.assigned_user_id !== userId) {
      throw new Error(`Locker ${selectedLocker.locker_code} is already assigned to another client.`);
    }

    if (rfidUid) {
      const conflictCard = adminData.cards.find(c => c.uid.toUpperCase() === rfidUid && c.active && c.user_id !== userId);
      if (conflictCard) {
        throw new Error(`RFID UID ${rfidUid} is already active on another client's account.`);
      }
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // If client already has an active subscription, extend from its renewal_date and retire the old row
    const existingActiveSub = adminData.subs.find(
      s => s.user_id === userId && s.id !== subId && s.status === 'active' && new Date(s.renewal_date).getTime() > nowMs
    );
    const baseMs = existingActiveSub ? Math.max(nowMs, new Date(existingActiveSub.renewal_date).getTime()) : nowMs;
    const renewalIso = new Date(baseMs + days * 86400000).toISOString();

    if (existingActiveSub) {
      const { error: oldSubErr } = await sb.from('subscriptions').update({ status: 'expired' }).eq('id', existingActiveSub.id);
      if (oldSubErr) throw oldSubErr;
    }

    // 1. Activate subscription
    const { error: subErr } = await sb.from('subscriptions').update({
      status: 'active',
      start_date: existingActiveSub ? existingActiveSub.start_date : nowIso,
      renewal_date: renewalIso,
      requested_days: Math.min(365, existingActiveSub ? (Number(existingActiveSub.requested_days || 0) + days) : days),
      base_price_php: BASE_PRICE_PHP,
      daily_rate_php: DAILY_RATE_PHP,
      total_price_php: total,
      approved_by: currentUser.id,
      approved_at: nowIso
    }).eq('id', subId);
    if (subErr) throw subErr;

    // 2. Unassign previous locker if client switched lockers, then assign new locker
    const oldLocker = adminData.lockers.find(l => l.assigned_user_id === userId && l.id !== lockerId);
    if (oldLocker) {
      const { error: unassignErr } = await sb.from('lockers').update({ assigned_user_id: null }).eq('id', oldLocker.id);
      if (unassignErr) throw unassignErr;
    }
    const { error: lockErr } = await sb.from('lockers').update({
      assigned_user_id: userId,
      scan_requested: false,
      provision_notice: true
    }).eq('id', lockerId);
    if (lockErr) throw lockErr;

    // 3. Issue or reactivate RFID card if provided
    if (rfidUid) {
      const existingCard = adminData.cards.find(c => c.uid.toUpperCase() === rfidUid);
      if (existingCard) {
        const { error: rfidErr } = await sb.from('rfid_cards').update({
          user_id: userId,
          locker_id: lockerId,
          label: existingCard.label || 'Issued RFID Card',
          active: true
        }).eq('id', existingCard.id);
        if (rfidErr) throw rfidErr;
      } else {
        const { error: rfidErr } = await sb.from('rfid_cards').insert({
          user_id: userId,
          locker_id: lockerId,
          label: 'Issued RFID Card',
          uid: rfidUid,
          active: true
        });
        if (rfidErr) throw rfidErr;
      }
    }

    // 4. Set Default Keypad PIN directly on profiles.pin_hash (verified by device-auth)
    if (rawPin) {
      const hashed = await hashPin(rawPin);
      const { error: pinErr } = await sb.from('profiles').update({
        pin_hash: hashed,
        pin_updated_at: nowIso
      }).eq('id', userId);
      if (pinErr) throw pinErr;
    }

    // 5. Append audit log
    await sb.from('access_logs').insert({
      user_id: userId,
      locker_id: lockerId,
      actor_name: currentProfile?.full_name || 'Admin',
      method: 'admin',
      action: `${existingActiveSub ? 'Renewed' : 'Approved'} ${days}d subscription (${fmtPhp(total)}) & provisioned locker`,
      result: 'success'
    });

    closeModal();
    showToast(`Approved! Locker activated for ${days} days.`);
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function declinePendingRequest(subId) {
  if (!requireAdmin()) return;
  const { error } = await sb.from('subscriptions').update({ status: 'cancelled' }).eq('id', subId).eq('status', 'pending');
  if (error) showToast(error.message, 'error');
  else {
    showToast('Pending request declined.');
    await loadAdminDashboard();
  }
}

// ================= ADMIN: MANAGE CLIENT CREDENTIALS (PIN & RFID) =================
function openManageCredentialsModal(userId) {
  if (!requireAdmin()) return;
  const u = adminData.users.find(x => x.id === userId);
  if (!u) return;
  if (u.role === 'admin') {
    showToast('Cannot manage client credentials on an Administrator account.', 'error');
    return;
  }
  const locker = adminData.lockers.find(l => l.assigned_user_id === userId);
  const cards = adminData.cards.filter(c => c.user_id === userId);

  const cardsHtml = cards.length === 0
    ? '<p class="text-xs text-slate-400">No RFID cards issued to this client yet.</p>'
    : cards.map(c => `
      <div class="flex items-center justify-between rounded-xl border border-slate-200 px-3 py-2 dark:border-slate-700">
        <div>
          <p class="text-xs font-bold text-navy-950 dark:text-white">${escapeHtml(c.label || 'RFID Card')} <span class="ml-1 badge ${c.active ? 'badge-green' : 'badge-gray'}">${c.active ? 'Active' : 'Disabled'}</span></p>
          <p class="font-mono text-[11px] text-slate-400">${escapeHtml(c.uid)}</p>
        </div>
        <div class="flex items-center gap-1">
          <button type="button" class="btn-secondary min-h-7 px-2 text-[11px]" onclick="openEditRfidModal('${c.id}', '${userId}')">Edit</button>
          <button type="button" class="btn-secondary min-h-7 px-2 text-[11px]" onclick="adminToggleRfid('${c.id}', '${userId}', ${!c.active})">${c.active ? 'Disable' : 'Enable'}</button>
          <button type="button" class="icon-button size-8 text-red-500 hover:bg-red-50" onclick="adminDeleteRfid('${c.id}', '${userId}')" title="Remove card">
            <i data-lucide="trash-2" class="size-3.5"></i>
          </button>
        </div>
      </div>
    `).join('');

  openModal(`Manage PIN & RFID — ${escapeHtml(u.full_name || u.email)}`, `
    <div class="space-y-5">
      <!-- Keypad PIN Section (Admin Only) -->
      <form class="space-y-3 rounded-2xl border border-slate-200 p-4 dark:border-slate-700" onsubmit="submitAdminResetPin(event, '${userId}')">
        <div class="flex items-center justify-between">
          <h4 class="text-sm font-bold text-navy-950 dark:text-white">Keypad PIN</h4>
          <span class="badge ${u.pin_hash ? 'badge-green' : 'badge-gray'}">${u.pin_hash ? 'Set' : 'Not set'}</span>
        </div>
        <label class="field-label">
          New 4–8 digit PIN
          <input id="m-admin-pin" class="field font-mono" inputmode="numeric" minlength="4" maxlength="8" required placeholder="e.g. 4821" />
        </label>
        <div class="flex gap-2">
          <button type="submit" class="btn-primary flex-1">Save Keypad PIN</button>
          ${u.pin_hash ? `<button type="button" class="btn-secondary text-red-600" onclick="adminClearPin('${userId}')">Clear PIN</button>` : ''}
        </div>
      </form>

      <!-- RFID Cards Section (Admin Only) -->
      <div class="space-y-3 rounded-2xl border border-slate-200 p-4 dark:border-slate-700">
        <h4 class="text-sm font-bold text-navy-950 dark:text-white">Issued RFID Cards</h4>
        <div class="space-y-2">${cardsHtml}</div>
        <form class="mt-3 space-y-2 border-t border-slate-100 pt-3 dark:border-slate-800" onsubmit="submitAdminAddRfid(event, '${userId}', '${locker?.id || ''}')">
          <div class="grid grid-cols-2 gap-2">
            <input id="m-admin-rfid-label" class="field mt-0" placeholder="Label (e.g. Primary)" value="Issued RFID Card" required />
            <input id="m-admin-rfid-uid" class="field mt-0 font-mono uppercase" placeholder="UID (DE:AD:BE:EF)" required />
          </div>
          ${renderRfidQuickPickHtml('m-admin-rfid-uid')}
          <button type="submit" class="btn-secondary w-full"><i data-lucide="plus" class="size-4"></i> Issue RFID card</button>
        </form>
      </div>
    </div>
  `);
  if (locker?.id) requestLockerScanMode(locker.id);
}

async function submitAdminResetPin(e, userId) {
  e.preventDefault();
  if (!requireAdmin()) return;
  try {
    const hashed = await hashPin(document.getElementById('m-admin-pin').value);
    const { error } = await sb.from('profiles').update({
      pin_hash: hashed,
      pin_updated_at: new Date().toISOString()
    }).eq('id', userId);
    if (error) throw error;

    const locker = adminData.lockers.find(l => l.assigned_user_id === userId);
    await sb.from('access_logs').insert({
      user_id: userId,
      locker_id: locker?.id || null,
      actor_name: currentProfile?.full_name || 'Admin',
      method: 'admin',
      action: 'Updated client Keypad PIN',
      result: 'success'
    });

    closeModal();
    showToast('Client Keypad PIN updated!');
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function adminClearPin(userId) {
  if (!requireAdmin()) return;
  try {
    const { error } = await sb.from('profiles').update({
      pin_hash: null,
      pin_updated_at: new Date().toISOString()
    }).eq('id', userId);
    if (error) throw error;

    const locker = adminData.lockers.find(l => l.assigned_user_id === userId);
    await sb.from('access_logs').insert({
      user_id: userId,
      locker_id: locker?.id || null,
      actor_name: currentProfile?.full_name || 'Admin',
      method: 'admin',
      action: 'Cleared client Keypad PIN',
      result: 'success'
    });

    showToast('Client Keypad PIN cleared');
    await loadAdminDashboard();
    openManageCredentialsModal(userId);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function submitAdminAddRfid(e, userId, lockerId) {
  e.preventDefault();
  if (!requireAdmin()) return;
  try {
    const uid = document.getElementById('m-admin-rfid-uid').value.trim().toUpperCase();
    const label = document.getElementById('m-admin-rfid-label').value.trim() || 'Issued RFID Card';
    const conflict = adminData.cards.find(c => c.uid.toUpperCase() === uid && c.active && c.user_id !== userId);
    if (conflict) throw new Error(`RFID UID ${uid} is already active on another client.`);

    const existingCard = adminData.cards.find(c => c.uid.toUpperCase() === uid);
    if (existingCard) {
      const { error } = await sb.from('rfid_cards').update({
        user_id: userId,
        locker_id: lockerId || null,
        label,
        active: true
      }).eq('id', existingCard.id);
      if (error) throw error;
    } else {
      const { error } = await sb.from('rfid_cards').insert({
        user_id: userId,
        locker_id: lockerId || null,
        label,
        uid,
        active: true
      });
      if (error) throw error;
    }

    await sb.from('access_logs').insert({
      user_id: userId,
      locker_id: lockerId || null,
      actor_name: currentProfile?.full_name || 'Admin',
      method: 'admin',
      action: `Issued RFID card (${uid})`,
      result: 'success'
    });

    showToast('RFID card issued!');
    await loadAdminDashboard();
    openManageCredentialsModal(userId);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function adminToggleRfid(cardId, userId, nextActive) {
  if (!requireAdmin()) return;
  const { error } = await sb.from('rfid_cards').update({ active: nextActive }).eq('id', cardId);
  if (error) showToast(error.message, 'error');
  else {
    showToast(`RFID card ${nextActive ? 'enabled' : 'disabled'}`);
    await loadAdminDashboard();
    openManageCredentialsModal(userId);
  }
}

function openEditRfidModal(cardId, userId) {
  if (!requireAdmin()) return;
  const card = adminData.cards.find(c => c.id === cardId);
  if (!card) return;
  openModal('Edit RFID Card', `
    <form class="space-y-4" onsubmit="submitEditRfid(event, '${card.id}', '${userId}')">
      <label class="field-label">
        Card Label
        <input id="m-edit-rfid-label" class="field" value="${escapeHtml(card.label || 'Issued RFID Card')}" required />
      </label>
      <label class="field-label">
        RFID UID (e.g. DE:AD:BE:EF)
        <input id="m-edit-rfid-uid" class="field font-mono uppercase" value="${escapeHtml(card.uid)}" required />
      </label>
      <div class="flex justify-end gap-2 pt-2">
        <button type="button" class="btn-secondary" onclick="openManageCredentialsModal('${userId}')">Back</button>
        <button type="submit" class="btn-primary">Save RFID Card</button>
      </div>
    </form>
  `);
}

async function submitEditRfid(e, cardId, userId) {
  e.preventDefault();
  if (!requireAdmin()) return;
  try {
    const label = document.getElementById('m-edit-rfid-label').value.trim() || 'Issued RFID Card';
    const uid = document.getElementById('m-edit-rfid-uid').value.trim().toUpperCase();
    if (!uid) throw new Error('RFID UID is required.');

    const conflict = adminData.cards.find(c => c.id !== cardId && c.uid.toUpperCase() === uid);
    if (conflict) throw new Error(`RFID UID ${uid} is already assigned in the system.`);

    const { error } = await sb.from('rfid_cards').update({ label, uid }).eq('id', cardId);
    if (error) throw error;

    const locker = adminData.lockers.find(l => l.assigned_user_id === userId);
    await sb.from('access_logs').insert({
      user_id: userId,
      locker_id: locker?.id || null,
      actor_name: currentProfile?.full_name || 'Admin',
      method: 'admin',
      action: `Updated RFID card UID to ${uid}`,
      result: 'success'
    });

    showToast('RFID card updated!');
    await loadAdminDashboard();
    openManageCredentialsModal(userId);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function adminDeleteRfid(cardId, userId) {
  if (!requireAdmin()) return;
  const { error } = await sb.from('rfid_cards').delete().eq('id', cardId);
  if (error) showToast(error.message, 'error');
  else {
    const locker = adminData.lockers.find(l => l.assigned_user_id === userId);
    await sb.from('access_logs').insert({
      user_id: userId,
      locker_id: locker?.id || null,
      actor_name: currentProfile?.full_name || 'Admin',
      method: 'admin',
      action: 'Removed RFID card',
      result: 'success'
    });
    showToast('RFID card removed');
    await loadAdminDashboard();
    openManageCredentialsModal(userId);
  }
}

function openRevokeSubModal(subId, userId) {
  if (!requireAdmin()) return;
  const u = adminData.users.find(x => x.id === userId);
  openModal(`Revoke Access — ${escapeHtml(u?.full_name || u?.email || 'Client')}`, `
    <form class="space-y-4" onsubmit="adminRevokeSub(event, '${subId}', '${userId}')">
      <p class="text-xs leading-5 text-slate-500">Revoking this subscription will immediately unassign the client's locker, disable their RFID cards, and clear their Keypad PIN.</p>
      <label class="field-label">
        Reason (shown to client)
        <input id="m-revoke-reason" class="field" value="Revoked by administrator" required />
      </label>
      <div class="flex justify-end gap-2 pt-2">
        <button type="button" class="btn-secondary" onclick="closeModal()">Cancel</button>
        <button type="submit" class="btn-primary bg-red-600 hover:bg-red-700 dark:bg-red-600 dark:hover:bg-red-500">Revoke Access</button>
      </div>
    </form>
  `);
}

async function adminRevokeSub(e, subId, userId) {
  e.preventDefault();
  if (!requireAdmin()) return;
  try {
    const reason = document.getElementById('m-revoke-reason')?.value.trim() || 'Revoked by administrator';
    const locker = adminData.lockers.find(l => l.assigned_user_id === userId);

    const { error: subErr } = await sb.from('subscriptions').update({
      status: 'revoked',
      revoked_reason: reason,
      revoked_by: currentUser.id,
      revoked_at: new Date().toISOString()
    }).eq('id', subId);
    if (subErr) throw subErr;

    if (locker) {
      const { error: lockErr } = await sb.from('lockers').update({ assigned_user_id: null }).eq('id', locker.id);
      if (lockErr) throw lockErr;
    }

    const { error: rfidErr } = await sb.from('rfid_cards').update({ active: false }).eq('user_id', userId);
    if (rfidErr) throw rfidErr;

    const { error: pinErr } = await sb.from('profiles').update({ pin_hash: null, pin_updated_at: new Date().toISOString() }).eq('id', userId);
    if (pinErr) throw pinErr;

    await sb.from('access_logs').insert({
      user_id: userId,
      locker_id: locker?.id || null,
      actor_name: currentProfile?.full_name || 'Admin',
      method: 'admin',
      action: `Revoked subscription (${reason})`,
      result: 'success'
    });

    closeModal();
    showToast('Subscription revoked & locker unassigned');
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function adminForceOpenLocker(lockerId) {
  if (!requireAdmin()) return;
  const locker = adminData.lockers.find(l => l.id === lockerId);
  if (!locker) return;
  openModal(`Force Open Locker ${escapeHtml(locker.locker_code)}`, `
    <div class="space-y-4">
      <p class="text-xs leading-5 text-slate-500">Send a remote unlock command to <strong>${escapeHtml(locker.locker_code)}</strong>? The physical solenoid will unlock within a few seconds when the ESP32 polls.</p>
      <div class="flex justify-end gap-2 pt-2">
        <button type="button" class="btn-secondary" onclick="closeModal()">Cancel</button>
        <button type="button" class="btn-primary" onclick="confirmForceOpenLocker('${lockerId}')">Force Open Now</button>
      </div>
    </div>
  `);
}

async function confirmForceOpenLocker(lockerId) {
  if (!requireAdmin()) return;
  try {
    const locker = adminData.lockers.find(l => l.id === lockerId);
    const { error } = await sb.from('lockers').update({ remote_unlock_requested: true }).eq('id', lockerId);
    if (error) throw error;

    await sb.from('access_logs').insert({
      user_id: locker?.assigned_user_id || null,
      locker_id: lockerId,
      actor_name: currentProfile?.full_name || 'Admin',
      method: 'admin',
      action: `Admin force-unlocked Locker ${locker?.locker_code || ''}`.trim(),
      result: 'success'
    });

    closeModal();
    showToast(`Force Open command queued for Locker ${locker?.locker_code || ''}`);
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function adminUnassignLocker(lockerId) {
  if (!requireAdmin()) return;
  const locker = adminData.lockers.find(l => l.id === lockerId);
  if (!locker || !locker.assigned_user_id) return;
  const owner = adminData.users.find(u => u.id === locker.assigned_user_id);

  openModal(`Unassign Locker ${escapeHtml(locker.locker_code)}`, `
    <div class="space-y-4">
      <p class="text-xs leading-5 text-slate-500">Unassign <strong>${escapeHtml(locker.locker_code)}</strong> from <strong>${escapeHtml(owner?.full_name || owner?.email || 'this client')}</strong>? Their RFID cards linked to this locker will be disabled.</p>
      <div class="flex justify-end gap-2 pt-2">
        <button type="button" class="btn-secondary" onclick="closeModal()">Cancel</button>
        <button type="button" class="btn-primary bg-amber-600 hover:bg-amber-700" onclick="confirmUnassignLocker('${lockerId}', '${locker.assigned_user_id}')">Unassign Locker</button>
      </div>
    </div>
  `);
}

function openAssignLockerModal(lockerId) {
  if (!requireAdmin()) return;
  const locker = adminData.lockers.find(l => l.id === lockerId);
  if (!locker || locker.assigned_user_id) return;

  const eligibleClients = adminData.users.filter(u => {
    if (u.role === 'admin') return false;
    const hasActiveSub = adminData.subs.some(s => s.user_id === u.id && s.status === 'active' && new Date(s.renewal_date).getTime() > Date.now());
    const hasLocker = adminData.lockers.some(l => l.assigned_user_id === u.id);
    return hasActiveSub && !hasLocker;
  });

  if (eligibleClients.length === 0) {
    showToast('No active clients without a locker. Approve a client request first.', 'error');
    return;
  }

  const options = eligibleClients.map(u => `<option value="${u.id}">${escapeHtml(u.full_name || u.email)} (${escapeHtml(u.email)})</option>`).join('');

  openModal(`Assign Locker ${escapeHtml(locker.locker_code)}`, `
    <form class="space-y-4" onsubmit="submitAssignLocker(event, '${lockerId}')">
      <p class="text-xs leading-5 text-slate-500">Select a client with an active subscription who currently has no locker assigned.</p>
      <label class="field-label">
        Active Client
        <select id="m-assign-client" class="field" required>
          <option value="">-- Select client --</option>
          ${options}
        </select>
      </label>
      <div class="flex justify-end gap-2 pt-2">
        <button type="button" class="btn-secondary" onclick="closeModal()">Cancel</button>
        <button type="submit" class="btn-primary">Assign Locker</button>
      </div>
    </form>
  `);
}

async function submitAssignLocker(e, lockerId) {
  e.preventDefault();
  if (!requireAdmin()) return;
  try {
    const userId = document.getElementById('m-assign-client').value;
    if (!userId) throw new Error('Please select a client.');

    const { error } = await sb.from('lockers').update({ assigned_user_id: userId }).eq('id', lockerId);
    if (error) throw error;

    await sb.from('access_logs').insert({
      user_id: userId,
      locker_id: lockerId,
      actor_name: currentProfile?.full_name || 'Admin',
      method: 'admin',
      action: 'Assigned locker to active client',
      result: 'success'
    });

    closeModal();
    showToast('Locker assigned');
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function confirmUnassignLocker(lockerId, userId) {
  if (!requireAdmin()) return;
  try {
    const { error: lockErr } = await sb.from('lockers').update({ assigned_user_id: null }).eq('id', lockerId);
    if (lockErr) throw lockErr;

    await sb.from('rfid_cards').update({ active: false }).eq('locker_id', lockerId);
    await sb.from('access_logs').insert({
      user_id: userId,
      locker_id: lockerId,
      actor_name: currentProfile?.full_name || 'Admin',
      method: 'admin',
      action: 'Unassigned locker from client',
      result: 'success'
    });

    closeModal();
    showToast('Locker unassigned');
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openRegisterLockerModal() {
  if (!requireAdmin()) return;
  openModal('Register ESP32 locker', `
    <form class="space-y-4" onsubmit="submitRegisterLocker(event)">
      <label class="field-label">Locker code<input id="m-lock-code" class="field font-mono" placeholder="e.g. A-15" required /></label>
      <label class="field-label">Location (optional)<input id="m-lock-loc" class="field" placeholder="e.g. Main Lobby • Floor 1" /></label>
      <label class="field-label">ESP32 Device ID<input id="m-lock-dev" class="field font-mono" placeholder="e.g. LD-ESP32-A15-01" required /></label>
      <label class="field-label">Device API Key<input id="m-lock-key" class="field font-mono" placeholder="e.g. ld_dev_A15_secret" required /></label>
      <div class="flex justify-end gap-2 pt-2">
        <button type="button" class="btn-secondary" onclick="closeModal()">Cancel</button>
        <button type="submit" class="btn-primary">Register locker</button>
      </div>
    </form>
  `);
}

async function submitRegisterLocker(e) {
  e.preventDefault();
  if (!requireAdmin()) return;
  try {
    const api_key_hash = await sha256Hex(document.getElementById('m-lock-key').value.trim());
    const location = document.getElementById('m-lock-loc').value.trim();
    const { error } = await sb.from('lockers').insert({
      locker_code: document.getElementById('m-lock-code').value.trim(),
      location: location || null,
      device_id: document.getElementById('m-lock-dev').value.trim(),
      api_key_hash
    });
    if (error) throw error;
    closeModal();
    showToast('Locker registered');
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openEditLockerModal(lockerId) {
  if (!requireAdmin()) return;
  const l = adminData.lockers.find(x => x.id === lockerId);
  if (!l) return;
  openModal(`Edit Locker ${escapeHtml(l.locker_code)}`, `
    <form class="space-y-4" onsubmit="submitEditLocker(event, '${l.id}')">
      <label class="field-label">Locker code<input id="m-edit-lock-code" class="field font-mono" value="${escapeHtml(l.locker_code)}" required /></label>
      <label class="field-label">Location<input id="m-edit-lock-loc" class="field" value="${escapeHtml(l.location || '')}" placeholder="e.g. Main Lobby • Floor 1" /></label>
      <label class="field-label">ESP32 Device ID<input id="m-edit-lock-dev" class="field font-mono" value="${escapeHtml(l.device_id)}" required /></label>
      <label class="field-label">Rotate Device API Key (leave blank to keep current)<input id="m-edit-lock-key" class="field font-mono" placeholder="New secret key..." /></label>
      <div class="flex justify-end gap-2 pt-2">
        <button type="button" class="btn-secondary" onclick="closeModal()">Cancel</button>
        <button type="submit" class="btn-primary">Save changes</button>
      </div>
    </form>
  `);
}

async function submitEditLocker(e, lockerId) {
  e.preventDefault();
  if (!requireAdmin()) return;
  try {
    const payload = {
      locker_code: document.getElementById('m-edit-lock-code').value.trim(),
      location: document.getElementById('m-edit-lock-loc').value.trim() || null,
      device_id: document.getElementById('m-edit-lock-dev').value.trim()
    };
    const newKey = document.getElementById('m-edit-lock-key').value.trim();
    if (newKey) payload.api_key_hash = await sha256Hex(newKey);

    const { error } = await sb.from('lockers').update(payload).eq('id', lockerId);
    if (error) throw error;
    closeModal();
    showToast('Locker updated');
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function resolveAlert(id) {
  if (!requireAdmin()) return;
  const { error } = await sb.from('alerts').update({ resolved: true, resolved_at: new Date().toISOString() }).eq('id', id);
  if (error) showToast(error.message, 'error');
  else {
    showToast('Alert resolved');
    await loadAdminDashboard();
  }
}

function exportAdminLogsCSV() {
  if (!requireAdmin()) return;
  let csv = 'Timestamp,Actor,Locker,Method,Action,Result\n';
  adminData.logs.forEach(l => {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    csv += `${esc(l.created_at)},${esc(l.actor_name)},${esc(l.locker?.locker_code)},${esc(l.method)},${esc(l.action)},${esc(l.result)}\n`;
  });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = 'sublock_audit_logs.csv';
  a.click();
}

// ================= MODALS =================
function openModal(title, bodyHtml) {
  document.getElementById('modal-box').innerHTML = `
    <div class="mb-5 flex items-center justify-between">
      <h3 class="text-xl font-bold text-navy-950 dark:text-white">${title}</h3>
      <button class="icon-button" onclick="closeModal()" type="button"><i data-lucide="x" class="size-[18px]"></i></button>
    </div>
    ${bodyHtml}
  `;
  document.getElementById('modal-container').classList.remove('hidden');
  refreshIcons();
}

function closeModal() {
  if (activeScanLockerId && isAdminUser()) {
    sb.from('lockers').update({ scan_requested: false }).eq('id', activeScanLockerId);
    activeScanLockerId = null;
  }
  document.getElementById('modal-container').classList.add('hidden');
}

// ================= BOOTSTRAP =================
(async function init() {
  if (localStorage.getItem('ld_theme') === 'dark') {
    document.documentElement.classList.add('dark');
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
  });

  sb.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') {
      resetAppState();
      showLanding();
    }
  });

  const { data } = await sb.auth.getSession();
  if (data?.session?.user) {
    await routeAuthenticatedUser(data.session.user);
  } else {
    await showLanding();
  }
})();
