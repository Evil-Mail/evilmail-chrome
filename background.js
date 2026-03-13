/**
 * EvilMail Chrome Extension — Background Service Worker
 *
 * Responsibilities:
 * - Periodic inbox polling via chrome.alarms + fast setTimeout chain
 * - Badge count management (unread email indicator)
 * - Desktop notifications when new emails arrive
 * - Audio playback via offscreen document (MV3 service workers have no DOM)
 * - Message handling from popup
 */

'use strict';

console.log(
  '%c EvilMail %c Service Worker Active ',
  'background:#dc2626;color:#fff;font-weight:bold;padding:2px 6px;border-radius:3px 0 0 3px',
  'background:#1a1a2e;color:#fff;padding:2px 6px;border-radius:0 3px 3px 0'
);

const API_BASE = 'https://evilmail.pro';
const ALARM_NAME = 'evilmail-inbox-check';
const POLL_INTERVAL_MIN = 1;
const FAST_POLL_MS = 5000;
const NOTIF_ID_PREFIX = 'evilmail-new-';

// ─────────────────────────────────────────────────────────────
// Alarm Setup — periodic inbox check
// ─────────────────────────────────────────────────────────────

chrome.alarms.create(ALARM_NAME, {
  periodInMinutes: POLL_INTERVAL_MIN,
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) {
    await refreshBadge();
  }
});

chrome.runtime.onStartup.addListener(() => {
  startFastPolling();
});
chrome.runtime.onInstalled.addListener(() => {
  startFastPolling();
});

// ─────────────────────────────────────────────────────────────
// Fast Polling — 5-second setTimeout chain
// ─────────────────────────────────────────────────────────────

let fastPollTimer = null;

function startFastPolling() {
  if (fastPollTimer) clearTimeout(fastPollTimer);
  scheduleFastPoll();
}

function scheduleFastPoll() {
  fastPollTimer = setTimeout(async () => {
    await refreshBadge();
    scheduleFastPoll();
  }, FAST_POLL_MS);
}

startFastPolling();

// ─────────────────────────────────────────────────────────────
// Audio Playback — fresh offscreen document per notification
// ─────────────────────────────────────────────────────────────

/**
 * Play notification sound by creating a fresh offscreen document.
 * The document auto-plays on load via a pre-loaded <audio> element.
 * Chrome closes idle offscreen docs, so we create fresh each time.
 * If popup is open, skip — popup handles its own sound via DOM audio.
 */
async function playNotificationSound(force) {
  if (!force) {
    try {
      const popups = await chrome.runtime.getContexts({ contextTypes: ['POPUP'] });
      if (popups.length > 0) return;
    } catch {}
  }

  try {
    try { await chrome.offscreen.closeDocument(); } catch {}

    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Play notification sound when new email arrives',
    });

    // Keep service worker alive while offscreen loads and plays audio
    await new Promise((r) => setTimeout(r, 3000));
  } catch {
    // Offscreen unavailable — desktop notification still shows
  }
}

// ─────────────────────────────────────────────────────────────
// Badge & Notification Management
// ─────────────────────────────────────────────────────────────

let refreshing = false;

async function refreshBadge() {
  if (refreshing) return;
  refreshing = true;
  try {
    const { settings, session } = await chrome.storage.local.get(['settings', 'session']);

    if (!session || !session.sessionToken) {
      chrome.action.setBadgeText({ text: '' });
      return;
    }

    if (new Date(session.expiresAt) < new Date()) {
      chrome.action.setBadgeText({ text: '' });
      await chrome.storage.local.remove(['session']);
      return;
    }

    const res = await fetch(
      `${API_BASE}/api/temp-email/${encodeURIComponent(session.sessionToken)}`
    );
    const data = await res.json();

    if (data.status === 'success' && Array.isArray(data.data.messages)) {
      const messages = data.data.messages;
      const unread = messages.filter((m) => !m.seen).length;

      if (settings && settings.badgeEnabled === false) {
        chrome.action.setBadgeText({ text: '' });
      } else if (unread > 0) {
        chrome.action.setBadgeText({ text: String(unread) });
        chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
      } else {
        chrome.action.setBadgeText({ text: '' });
      }

      await checkForNewMessages(messages, session.email, settings);
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch {
    // Network errors — fail silently
  } finally {
    refreshing = false;
  }
}

async function checkForNewMessages(messages, email, settings) {
  if (messages.length === 0) return;

  const maxUid = messages.reduce((max, m) => Math.max(max, m.uid), 0);
  const { lastMaxId } = await chrome.storage.local.get(['lastMaxId']);

  await chrome.storage.local.set({ lastMaxId: maxUid });

  if (settings && settings.soundEnabled === false) return;

  if (lastMaxId != null && maxUid > lastMaxId) {
    const newMessages = messages.filter((m) => m.uid > lastMaxId);
    fireNotification(newMessages, email);
    await playNotificationSound();
  }
}

function fireNotification(newMessages, email) {
  const count = newMessages.length;
  const latest = newMessages[0];
  const from = latest?.from || 'Unknown';
  const subject = latest?.subject || '(No subject)';

  const notifId = NOTIF_ID_PREFIX + Date.now();

  chrome.notifications.create(notifId, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: count === 1
      ? `New email for ${email}`
      : `${count} new emails for ${email}`,
    message: count === 1
      ? `From: ${from}\n${subject}`
      : `Latest from: ${from} — ${subject}`,
    priority: 2,
    requireInteraction: false,
  });

  setTimeout(() => chrome.notifications.clear(notifId), 8000);
}

chrome.notifications.onClicked.addListener(async (notifId) => {
  if (notifId.startsWith(NOTIF_ID_PREFIX)) {
    const { session, locale } = await chrome.storage.local.get(['session', 'locale']);
    const lang = locale || 'en';
    if (session?.sessionToken) {
      chrome.tabs.create({
        url: `${API_BASE}/api/ext/restore-session?token=${encodeURIComponent(session.sessionToken)}&locale=${lang}`,
      });
    }
    chrome.notifications.clear(notifId);
  }
});

// ─────────────────────────────────────────────────────────────
// Message Handling (from popup.js)
// ─────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.type) {
    case 'update-badge':
      startFastPolling();
      refreshBadge().then(() => sendResponse({ ok: true }));
      return true;

    case 'clear-badge':
      chrome.action.setBadgeText({ text: '' });
      sendResponse({ ok: true });
      break;

    case 'reset-known-ids':
      chrome.storage.local.set({ lastMaxId: 0 });
      startFastPolling();
      sendResponse({ ok: true });
      break;

    case 'test-sound':
      playNotificationSound(true).then(() => sendResponse({ ok: true }));
      return true;
  }
});
