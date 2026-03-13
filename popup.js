/**
 * EvilMail Chrome Extension — Popup Controller
 *
 * Features:
 *   - Temp email creation, deletion, and session management
 *   - Custom searchable domain dropdown with grouped categories
 *   - Inbox count polling (content never shown — users visit site to read)
 *   - 12-language support with in-extension language switcher
 *   - API key authentication for customer domains
 *   - Quick notes (saved locally, never transmitted)
 *   - Badge notifications via background service worker
 *
 * All API calls use fetch() — XMLHttpRequest is unavailable in MV3.
 */

'use strict';

// ─────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────

const API_BASE       = 'https://evilmail.pro';
const INBOX_POLL_MS  = 5_000;
const TOAST_MS       = 2_500;
const COPY_RESET_MS  = 2_000;
const NOTES_DEBOUNCE = 500;

// ─────────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────────

let session         = null;   // Active email session object
let freeDomains     = [];     // Free domains from API
let premiumDomains  = [];     // Premium domains (locked, CTA to upgrade)
let customerDomains = [];     // Customer's verified domains (via API key)
let selectedTTL     = 60;
let selectedDomain  = '';
let currentLocale   = 'en';   // Active UI language
let timerHandle     = null;
let inboxHandle     = null;
let notesTimer      = null;
let lastInboxCount  = -1;     // Track message count for sound trigger
let themePreference = 'system'; // 'light' | 'dark' | 'system'

// ─────────────────────────────────────────────────────────────
// DOM Helpers
// ─────────────────────────────────────────────────────────────

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);

/** Translate a key using the embedded LOCALES object from locales.js */
function t(key, fallback) {
  return LOCALES[currentLocale]?.[key] || LOCALES.en?.[key] || fallback || key;
}

// ─────────────────────────────────────────────────────────────
// Initialization
// ─────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', init);

async function init() {
  // Inject version from manifest (single source of truth)
  const ver = `v${chrome.runtime.getManifest().version}`;
  $('#ext-version').textContent = ver;
  $('#ext-version-footer').textContent = ver;

  await loadPersistedState();
  applyTheme();
  localizeDOM();
  buildLanguageMenu();
  bindEvents();

  await loadStoredSession();
  await fetchAllDomains();
  updateDomainTriggers();

  if (session) {
    const valid = await validateSession(session.sessionToken);
    valid ? showActiveView() : resetSession();
  } else {
    showGeneratorView();
  }
}

// ─────────────────────────────────────────────────────────────
// i18n — Internationalization
// ─────────────────────────────────────────────────────────────

/** Replace all data-i18n, data-i18n-placeholder, data-i18n-title attributes */
function localizeDOM() {
  $$('[data-i18n]').forEach((el) => {
    const msg = t(el.dataset.i18n);
    if (msg) el.textContent = msg;
  });
  $$('[data-i18n-placeholder]').forEach((el) => {
    const msg = t(el.dataset.i18nPlaceholder);
    if (msg) el.placeholder = msg;
  });
  $$('[data-i18n-title]').forEach((el) => {
    const msg = t(el.dataset.i18nTitle);
    if (msg) el.title = msg;
  });
  // Update locale-dependent links
  const apiLink = $('#link-apikey');
  if (apiLink) apiLink.href = `${API_BASE}/${currentLocale}/dashboard`;
  // Re-apply API key status with current locale translation
  updateKeyStatus($('#api-key')?.value?.trim());
}

/** Build the language dropdown menu from LANGUAGES array (locales.js) */
function buildLanguageMenu() {
  const menu = $('#lang-menu');
  menu.innerHTML = LANGUAGES.map((lang) => `
    <button class="lang-option ${lang.code === currentLocale ? 'active' : ''}" data-lang="${lang.code}">
      <span>${lang.name}</span>
      ${lang.code === currentLocale ? '<span class="lang-check">✓</span>' : ''}
    </button>
  `).join('');

  // Bind clicks
  menu.querySelectorAll('.lang-option').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentLocale = btn.dataset.lang;
      chrome.storage.local.set({ locale: currentLocale });
      localizeDOM();
      buildLanguageMenu();
      updateDomainTriggers(); // Re-render domain labels + TTL pill tooltips
      $('#lang-menu').classList.add('hidden');
    });
  });
}

// ─────────────────────────────────────────────────────────────
// Event Binding
// ─────────────────────────────────────────────────────────────

let previousView = 'generator'; // Track which view to return to from sub-views

function bindEvents() {
  // Home & Theme toggle
  $('#btn-home').addEventListener('click', () => switchView(session ? 'active' : 'generator'));
  $('#btn-theme').addEventListener('click', toggleTheme);

  // Header navigation
  $('#btn-lang').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#lang-menu').classList.toggle('hidden');
  });
  $('#btn-notes').addEventListener('click', () => switchView('notes'));
  $('#btn-settings').addEventListener('click', () => switchView('settings'));
  $('#btn-notes-back').addEventListener('click', () => switchView(session ? 'active' : 'generator'));
  $('#btn-settings-back').addEventListener('click', () => switchView(session ? 'active' : 'generator'));

  // Domain triggers → open picker view
  $('#domain-trigger-1').addEventListener('click', openDomainPicker);
  $('#domain-trigger-2').addEventListener('click', openDomainPicker);
  $('#btn-domains-back').addEventListener('click', closeDomainPicker);
  $('#picker-search').addEventListener('input', (e) => renderPickerList(e.target.value.trim().toLowerCase()));

  // Generator
  $('#btn-generate').addEventListener('click', handleGenerate);
  $('#link-signin').addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: `${API_BASE}/${currentLocale}/login` });
  });

  // Active email
  $('#btn-copy').addEventListener('click', handleCopy);
  $('#btn-inbox').addEventListener('click', handleOpenInbox);
  $('#btn-new').addEventListener('click', handleNewEmail);
  $('#btn-delete').addEventListener('click', handleDelete);

  // TTL pills are dynamically rendered by updateTTLPills()

  // Notes
  $('#notes-textarea').addEventListener('input', handleNotesInput);

  // Settings
  $('#api-key').addEventListener('change', handleApiKeyChange);
  $('#btn-toggle-key').addEventListener('click', () => {
    const inp = $('#api-key');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });
  $('#pref-autocopy').addEventListener('change', saveSettings);
  $('#pref-badge').addEventListener('change', saveSettings);
  $('#pref-sound').addEventListener('change', saveSettings);

  // Modal
  $('#confirm-cancel').addEventListener('click', hideModal);
  $('#confirm-modal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) hideModal();
  });

  // Close language menu on outside click
  document.addEventListener('click', (e) => {
    if (!$('#lang-wrap').contains(e.target)) {
      $('#lang-menu').classList.add('hidden');
    }
  });
}

// ─────────────────────────────────────────────────────────────
// Domain Picker (inline view with 2-column grid)
// ─────────────────────────────────────────────────────────────

const CHECK_SVG = '<svg class="pk-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
const LOCK_SVG = '<svg class="pk-lock" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>';
const CROWN_SVG = '<svg class="pk-crown" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4l3 12h14l3-12-6 7-4-9-4 9-6-7z"/><path d="M3 20h18"/></svg>';

/** Check if the selected domain is a customer domain */
function isCustomerDomain() {
  return customerDomains.includes(selectedDomain);
}

/** Update both domain trigger buttons with the current selectedDomain */
function updateDomainTriggers() {
  $$('.dt-domain').forEach((el) => { el.textContent = selectedDomain; });
  updateTTLPills();
}

/** Dynamically render TTL pills based on whether a customer domain is selected */
function updateTTLPills() {
  const isCust = isCustomerDomain();
  const options = isCust
    ? [{ ttl: 10, label: '10m' }, { ttl: 30, label: '30m' }, { ttl: 60, label: '1h' }, { ttl: 0, label: '∞' }]
    : [{ ttl: 10, label: '10m' }, { ttl: 30, label: '30m' }, { ttl: 60, label: '1h' }, { ttl: 360, label: '6h' }, { ttl: 1440, label: '24h' }];

  // If switching from customer to free and TTL is 0, reset to 60
  if (!isCust && selectedTTL === 0) selectedTTL = 60;

  ['#ttl-pills', '#ttl-pills-2'].forEach((sel) => {
    const container = $(sel);
    container.innerHTML = options.map((o) =>
      `<button class="pill ${o.ttl === selectedTTL ? 'active' : ''}${o.ttl === 0 ? ' permanent' : ''}" data-ttl="${o.ttl}"${o.ttl === 0 ? ` title="${t('permanent', 'Permanent')}"` : ''}>${o.label}</button>`
    ).join('');
    container.querySelectorAll('.pill').forEach((p) =>
      p.addEventListener('click', () => { selectedTTL = +p.dataset.ttl; syncTTLPills(); })
    );
  });
}

/** Open the domain picker as inline view */
function openDomainPicker() {
  previousView = session ? 'active' : 'generator';
  $('#picker-search').value = '';
  renderPickerList('');
  switchView('domains');
  setTimeout(() => $('#picker-search').focus(), 100);
}

/** Close the domain picker and return to previous view */
function closeDomainPicker() {
  if (previousView === 'active' && session) {
    showActiveView();
  } else {
    showGeneratorView();
  }
}

/** Render the grouped, 2-column domain grid filtered by query */
function renderPickerList(query) {
  const listEl = $('#picker-list');
  let html = '';
  let hasResults = false;

  // ── Customer domains (if available)
  if (customerDomains.length > 0) {
    const filtered = customerDomains.filter((d) => !query || d.includes(query));
    if (filtered.length > 0) {
      hasResults = true;
      html += `<div class="pk-group customer">${t('yourDomains', 'Your Domains')}</div>`;
      html += '<div class="pk-grid">';
      filtered.forEach((d) => {
        const sel = d === selectedDomain ? 'selected' : '';
        html += `<button class="pk-item ${sel}" data-domain="${d}">
          <span class="pk-item-text"><span class="pk-at">@</span>${d}</span>${CHECK_SVG}
        </button>`;
      });
      html += '</div>';
    }
  }

  // ── Free domains
  const filteredFree = freeDomains.filter((d) => !query || d.includes(query));
  if (filteredFree.length > 0) {
    hasResults = true;
    html += `<div class="pk-group">${t('freeDomains', 'Free Domains')}</div>`;
    html += '<div class="pk-grid">';
    filteredFree.forEach((d) => {
      const sel = d === selectedDomain ? 'selected' : '';
      html += `<button class="pk-item ${sel}" data-domain="${d}">
        <span class="pk-item-text"><span class="pk-at">@</span>${d}</span>${CHECK_SVG}
      </button>`;
    });
    html += '</div>';
  }

  // ── Premium domains (locked, with upgrade CTA)
  const filteredPremium = premiumDomains.filter((d) => !query || d.includes(query));
  if (filteredPremium.length > 0) {
    hasResults = true;
    html += `<div class="pk-group premium">${CROWN_SVG} ${t('premiumDomains', 'Premium Domains')}</div>`;
    html += `<div class="pk-premium-hint">
      ${CROWN_SVG}
      <span>${t('premiumHint', 'Upgrade to use premium domains')}</span>
      <a href="${API_BASE}/${currentLocale}/pricing" target="_blank" rel="noopener">Upgrade →</a>
    </div>`;
    html += '<div class="pk-grid">';
    filteredPremium.forEach((d) => {
      html += `<button class="pk-item locked" data-premium="true">
        <span class="pk-item-text"><span class="pk-at">@</span>${d}</span>${LOCK_SVG}
      </button>`;
    });
    html += '</div>';
  }

  if (!hasResults) {
    html = `<div class="pk-empty">${t('noDomains', 'No matching domains')}</div>`;
  }

  listEl.innerHTML = html;

  // Bind selectable item clicks (not locked/premium)
  listEl.querySelectorAll('.pk-item:not(.locked)').forEach((item) => {
    item.addEventListener('click', () => {
      selectedDomain = item.dataset.domain;
      updateDomainTriggers();
      // Return to previous view
      if (previousView === 'active' && session) {
        switchView('active');
      } else {
        switchView('generator');
      }
    });
  });
}

// ─────────────────────────────────────────────────────────────
// TTL Pill Sync
// ─────────────────────────────────────────────────────────────

function syncTTLPills() {
  ['#ttl-pills', '#ttl-pills-2'].forEach((sel) => {
    $$(sel + ' .pill').forEach((p) => {
      p.classList.toggle('active', +p.dataset.ttl === selectedTTL);
    });
  });
}

// ─────────────────────────────────────────────────────────────
// View Management
// ─────────────────────────────────────────────────────────────

function switchView(view) {
  ['loading', 'generator', 'active', 'notes', 'settings', 'domains'].forEach((v) => {
    const el = $(`#view-${v}`);
    if (el) el.classList.toggle('hidden', v !== view);
  });
  $('#btn-notes').classList.toggle('active', view === 'notes');
  $('#btn-settings').classList.toggle('active', view === 'settings');
}

function showGeneratorView() {
  stopTimers();
  switchView('generator');
}

function showActiveView() {
  switchView('active');
  renderEmailDisplay();
  startCountdown();
  checkInbox();
  if (inboxHandle) clearInterval(inboxHandle);
  inboxHandle = setInterval(checkInbox, INBOX_POLL_MS);
}

// ─────────────────────────────────────────────────────────────
// API Layer (all fetch-based, MV3 compliant)
// ─────────────────────────────────────────────────────────────

/** Fetch domains — uses authenticated endpoint if API key is saved */
async function fetchAllDomains() {
  try {
    const settings = await getSettings();
    const headers = {};
    let url = `${API_BASE}/api/ext/domains`;

    // If API key is configured, use authenticated endpoint
    if (settings.apiKey) {
      headers['X-API-Key'] = settings.apiKey;
      url = `${API_BASE}/api/ext/customer-domains`;
    }

    const res = await fetch(url, { headers });
    const data = await res.json();

    if (data.status === 'success') {
      freeDomains = data.data.free || [];
      premiumDomains = data.data.premium || [];
      customerDomains = data.data.customer || [];
      if (!selectedDomain) {
        selectedDomain = customerDomains[0] || freeDomains[0] || 'evilmail.pro';
      }
    }
  } catch {
    freeDomains = ['evilmail.pro', 'evilmail.cloud'];
    premiumDomains = [];
    if (!selectedDomain) selectedDomain = freeDomains[0];
  }
}

/** Create a new temp email via the appropriate endpoint */
async function createEmailAPI() {
  const settings = await getSettings();
  const headers = { 'Content-Type': 'application/json' };
  let url = `${API_BASE}/api/ext/temp-email`;

  if (settings.apiKey) {
    headers['X-API-Key'] = settings.apiKey;
    url = `${API_BASE}/api/temp-email`;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ domain: selectedDomain, ttlMinutes: selectedTTL }),
  });
  return res.json();
}

/** Validate a session token is still active on the server */
async function validateSession(token) {
  try {
    const res = await fetch(`${API_BASE}/api/ext/temp-email?token=${encodeURIComponent(token)}`);
    const data = await res.json();
    if (data.status === 'success') {
      session.expiresAt = data.data.expiresAt;
      return true;
    }
    return false;
  } catch {
    return session && new Date(session.expiresAt) > new Date();
  }
}

/** Delete a session on the server */
async function deleteSessionAPI(token) {
  return fetch(`${API_BASE}/api/ext/temp-email?token=${encodeURIComponent(token)}`, { method: 'DELETE' }).then((r) => r.json());
}

/** Fetch inbox messages (metadata only — content never shown in extension) */
async function fetchInboxAPI(token) {
  try {
    const res = await fetch(`${API_BASE}/api/temp-email/${encodeURIComponent(token)}`);
    const data = await res.json();
    return data.status === 'success' ? (data.data.messages || []) : [];
  } catch {
    return [];
  }
}

// ─────────────────────────────────────────────────────────────
// Core Actions
// ─────────────────────────────────────────────────────────────

/**
 * Shared session creation logic used by both generate and new-email flows.
 * @param {HTMLElement} btn - Button element for loading state
 * @param {object} toasts - {copied, created} toast message keys
 * @param {Function} [beforeCreate] - Optional async hook (e.g. delete old session)
 */
async function createSession(btn, toasts, beforeCreate) {
  setLoading(btn, true);
  try {
    if (beforeCreate) await beforeCreate();
    const data = await createEmailAPI();
    if (data.status === 'success') {
      session = data.data;
      lastInboxCount = 0;
      await chrome.storage.local.set({ session });
      chrome.runtime.sendMessage({ type: 'reset-known-ids' });
      const settings = await getSettings();
      if (settings.autoCopy) {
        await copyToClipboard(session.email);
        showToast(t(toasts.copied), 'success');
      } else {
        showToast(t(toasts.created), 'success');
      }
      chrome.runtime.sendMessage({ type: 'update-badge' });
      showActiveView();
    } else {
      showToast(data.message || t('toastCreateFailed'), 'error');
    }
  } catch {
    showToast(t('toastNetworkError'), 'error');
  } finally {
    setLoading(btn, false);
  }
}

async function handleGenerate() {
  await createSession($('#btn-generate'), {
    copied: 'toastCreatedCopied',
    created: 'toastCreated',
  });
}

function handleNewEmail() {
  if (!session) return;

  const doCreate = () => createSession(
    $('#btn-new'),
    { copied: 'toastNewCreatedCopied', created: 'toastNewCreated' },
    () => deleteSessionAPI(session.sessionToken),
  );

  // Permanent sessions → skip confirmation, go directly
  if (session.ttlMinutes === 0) {
    doCreate();
  } else {
    showModal(t('confirmNewTitle'), t('confirmNewDesc'), doCreate);
  }
}

function handleDelete() {
  if (!session) return;
  showModal(t('confirmDeleteTitle'), t('confirmDeleteDesc'), async () => {
    const btn = $('#btn-delete');
    setLoading(btn, true);
    try {
      await deleteSessionAPI(session.sessionToken);
      await resetSession();
      showToast(t('toastDeleted'), 'info');
    } catch {
      showToast(t('toastDeleteFailed'), 'error');
    } finally {
      setLoading(btn, false);
    }
  });
}

async function handleCopy() {
  if (!session) return;
  await copyToClipboard(session.email);
  const btn = $('#btn-copy');
  btn.classList.add('copied');
  btn.querySelector('.icon-copy').classList.add('hidden');
  btn.querySelector('.icon-check').classList.remove('hidden');
  showToast(t('toastCopied'), 'success');
  setTimeout(() => {
    btn.classList.remove('copied');
    btn.querySelector('.icon-copy').classList.remove('hidden');
    btn.querySelector('.icon-check').classList.add('hidden');
  }, COPY_RESET_MS);
}

function handleOpenInbox() {
  if (!session) return;
  chrome.tabs.create({
    url: `${API_BASE}/api/ext/restore-session?token=${encodeURIComponent(session.sessionToken)}&locale=${currentLocale}`,
  });
}

// ─────────────────────────────────────────────────────────────
// Countdown Timer
// ─────────────────────────────────────────────────────────────

function startCountdown() {
  if (timerHandle) clearInterval(timerHandle);
  updateCountdown();
  timerHandle = setInterval(updateCountdown, 1000);
}

function updateCountdown() {
  if (!session) return;

  // Permanent session — no countdown
  if (session.ttlMinutes === 0) {
    const bar = $('#timer-bar');
    bar.style.width = '100%';
    bar.classList.remove('warning', 'critical');
    bar.classList.add('permanent');
    $('#timer-text').textContent = `∞ ${t('permanent', 'Permanent')}`;
    return;
  }

  const now = Date.now();
  const exp = new Date(session.expiresAt).getTime();
  const total = session.ttlMinutes * 60 * 1000;
  const rem = Math.max(0, exp - now);
  const pct = (rem / total) * 100;

  const bar = $('#timer-bar');
  bar.style.width = pct + '%';
  bar.classList.remove('warning', 'critical', 'permanent');
  if (pct < 15) bar.classList.add('critical');
  else if (pct < 35) bar.classList.add('warning');

  const s = Math.floor(rem / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  $('#timer-text').textContent = h > 0
    ? `${h}h ${String(m).padStart(2, '0')}m ${String(sec).padStart(2, '0')}s`
    : `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;

  if (rem <= 0) {
    resetSession();
    showToast(t('toastExpired'), 'info');
  }
}

function stopTimers() {
  if (timerHandle) { clearInterval(timerHandle); timerHandle = null; }
  if (inboxHandle) { clearInterval(inboxHandle); inboxHandle = null; }
}

// ─────────────────────────────────────────────────────────────
// Inbox Polling (count only)
// ─────────────────────────────────────────────────────────────

async function checkInbox() {
  if (!session) return;
  const msgs = await fetchInboxAPI(session.sessionToken);
  const unread = msgs.filter((m) => !m.seen).length;
  const total = msgs.length;
  const dot = $('#inbox-dot');
  const text = $('#inbox-count-text');

  const settings = await getSettings();

  // New email arrived → play sound
  if (lastInboxCount >= 0 && total > lastInboxCount) {
    if (settings.soundEnabled !== false) {
      playNotificationSound();
    }
  }
  lastInboxCount = total;

  // Update badge count in real-time (respects user setting)
  if (settings.badgeEnabled === false) {
    chrome.action.setBadgeText({ text: '' });
  } else if (unread > 0) {
    chrome.action.setBadgeText({ text: String(unread) });
    chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }

  if (total === 0) {
    dot.classList.remove('active');
    text.textContent = t('noEmails');
  } else if (unread > 0) {
    dot.classList.add('active');
    text.textContent = `${unread} ${unread === 1 ? t('newEmail') : t('newEmails')}`;
  } else {
    dot.classList.remove('active');
    text.textContent = `${total} ${total === 1 ? t('emailAllRead') : t('emailsAllRead')}`;
  }
}

/** Play notification sound via pre-loaded DOM audio element */
function playNotificationSound() {
  const el = document.getElementById('notify-sound');
  if (el) {
    el.currentTime = 0;
    el.volume = 0.6;
    el.play().catch(() => {});
  }
}

// ─────────────────────────────────────────────────────────────
// Display Helpers
// ─────────────────────────────────────────────────────────────

function renderEmailDisplay() {
  if (!session) return;
  $('#email-text').textContent = session.email;
  selectedDomain = session.domain;
  updateDomainTriggers();
}

// ─────────────────────────────────────────────────────────────
// Notes (local only)
// ─────────────────────────────────────────────────────────────

function handleNotesInput() {
  const ta = $('#notes-textarea');
  $('#notes-count').textContent = `${ta.value.length} / 2000`;
  $('#notes-saved').classList.add('hidden');
  if (notesTimer) clearTimeout(notesTimer);
  notesTimer = setTimeout(async () => {
    await chrome.storage.local.set({ notes: ta.value });
    const el = $('#notes-saved');
    el.classList.remove('hidden');
    setTimeout(() => el.classList.add('hidden'), 2000);
  }, NOTES_DEBOUNCE);
}

// ─────────────────────────────────────────────────────────────
// Theme (Dark / Light)
// ─────────────────────────────────────────────────────────────

/** Apply the current theme based on stored preference or system default */
function applyTheme() {
  const resolved = getResolvedTheme();
  document.documentElement.setAttribute('data-theme', resolved);
  updateThemeIcon(resolved);
  updateSigninHint();
}

/** Get the resolved theme ('light' or 'dark') based on preference */
function getResolvedTheme() {
  const pref = themePreference; // from loadPersistedState
  if (pref === 'dark' || pref === 'light') return pref;
  // System default
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** Toggle between light and dark */
async function toggleTheme() {
  const current = getResolvedTheme();
  const next = current === 'dark' ? 'light' : 'dark';
  themePreference = next;
  document.documentElement.setAttribute('data-theme', next);
  updateThemeIcon(next);
  const { settings: stored } = await chrome.storage.local.get(['settings']);
  chrome.storage.local.set({ settings: { ...stored, theme: next } });
}

/** Update the sun/moon icon visibility */
function updateThemeIcon(theme) {
  const sun = $('#icon-sun');
  const moon = $('#icon-moon');
  if (theme === 'dark') {
    sun.classList.add('hidden');
    moon.classList.remove('hidden');
  } else {
    sun.classList.remove('hidden');
    moon.classList.add('hidden');
  }
}

// ─────────────────────────────────────────────────────────────
// Settings
// ─────────────────────────────────────────────────────────────

async function getSettings() {
  const data = await chrome.storage.local.get(['settings']);
  return data.settings || { apiKey: '', autoCopy: true, badgeEnabled: true, soundEnabled: true };
}

async function loadPersistedState() {
  const data = await chrome.storage.local.get(['settings', 'notes', 'locale']);

  // Language
  if (data.locale && LOCALES[data.locale]) {
    currentLocale = data.locale;
  } else {
    // Detect from browser
    const bl = chrome.i18n.getUILanguage().split('-')[0];
    currentLocale = LOCALES[bl] ? bl : 'en';
  }

  // Settings
  const s = data.settings || {};
  $('#api-key').value = s.apiKey || '';
  $('#pref-autocopy').checked = s.autoCopy !== false;
  $('#pref-badge').checked = s.badgeEnabled !== false;
  $('#pref-sound').checked = s.soundEnabled !== false;
  themePreference = s.theme || 'system';
  updateKeyStatus(s.apiKey);

  // Notes
  if (data.notes) {
    $('#notes-textarea').value = data.notes;
    $('#notes-count').textContent = `${data.notes.length} / 2000`;
  }
}

async function saveSettings() {
  const s = {
    apiKey: $('#api-key').value.trim(),
    autoCopy: $('#pref-autocopy').checked,
    badgeEnabled: $('#pref-badge').checked,
    soundEnabled: $('#pref-sound').checked,
    theme: themePreference,
  };
  await chrome.storage.local.set({ settings: s });
  updateKeyStatus(s.apiKey);
}

/** When API key changes, save and re-fetch domains */
async function handleApiKeyChange() {
  await saveSettings();
  await fetchAllDomains();
  updateDomainTriggers();
  updateSigninHint();
}

function updateKeyStatus(key) {
  const dot = $('#api-key-status');
  const text = $('#api-key-status-text');
  if (key) {
    dot.className = 'status-dot connected';
    text.textContent = t('keySaved');
  } else {
    dot.className = 'status-dot disconnected';
    text.textContent = t('notConnected');
  }
  updateSigninHint();
}

/** Hide sign-in hint when API key is configured */
function updateSigninHint() {
  const hint = $('.signin-hint');
  if (!hint) return;
  const key = $('#api-key')?.value?.trim();
  hint.style.display = key ? 'none' : '';
}

// ─────────────────────────────────────────────────────────────
// Session Storage
// ─────────────────────────────────────────────────────────────

async function loadStoredSession() {
  const data = await chrome.storage.local.get(['session']);
  if (data.session && new Date(data.session.expiresAt) > new Date()) {
    session = data.session;
    selectedDomain = session.domain;
    selectedTTL = session.ttlMinutes;
  } else if (data.session) {
    await chrome.storage.local.remove(['session']);
  }
}

async function resetSession() {
  session = null;
  await chrome.storage.local.remove(['session']);
  chrome.runtime.sendMessage({ type: 'clear-badge' });
  stopTimers();
  showGeneratorView();
}

// ─────────────────────────────────────────────────────────────
// UI Utilities
// ─────────────────────────────────────────────────────────────

function setLoading(btn, on) {
  btn.disabled = on;
  const txt = btn.querySelector('.btn-text');
  const ico = btn.querySelector('.btn-icon');
  const spn = btn.querySelector('.btn-spinner');
  if (on) { txt?.classList.add('hidden'); ico?.classList.add('hidden'); spn?.classList.remove('hidden'); }
  else    { txt?.classList.remove('hidden'); ico?.classList.remove('hidden'); spn?.classList.add('hidden'); }
}

/** SVG icons for toast notifications — wrapped in bordered frame */
const TOAST_ICONS = {
  success: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  error: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  info: '<svg class="toast-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="16" x2="12" y2="12"/><circle cx="12" cy="8" r="0.5" fill="currentColor" stroke="none"/></svg>',
};

let toastTimeout = null;

function showToast(msg, type = 'info') {
  if (toastTimeout) clearTimeout(toastTimeout);
  const el = $('#toast');
  const iconSvg = TOAST_ICONS[type] || TOAST_ICONS.info;
  el.className = `toast ${type}`;
  // Build DOM safely — textContent prevents XSS from server responses
  el.innerHTML = `<div class="toast-icon-wrap">${iconSvg}</div><span class="toast-msg"></span>`;
  el.querySelector('.toast-msg').textContent = msg;
  // Force reflow then expand — pushes content down smoothly
  void el.offsetHeight;
  el.classList.add('show');
  toastTimeout = setTimeout(() => {
    el.classList.remove('show');
    toastTimeout = null;
  }, TOAST_MS);
}

async function copyToClipboard(text) {
  await navigator.clipboard.writeText(text);
}

// ─────────────────────────────────────────────────────────────
// Confirm Modal (callback captured before hide to prevent null)
// ─────────────────────────────────────────────────────────────

let pendingAction = null;

function showModal(title, desc, cb) {
  $('#confirm-title').textContent = title;
  $('#confirm-desc').textContent = desc;
  pendingAction = cb;
  $('#confirm-modal').classList.remove('hidden');
  const okBtn = $('#confirm-ok');
  const handler = () => {
    okBtn.removeEventListener('click', handler);
    const fn = pendingAction;
    hideModal();
    if (fn) fn();
  };
  okBtn.addEventListener('click', handler);
}

function hideModal() {
  $('#confirm-modal').classList.add('hidden');
  pendingAction = null;
}
