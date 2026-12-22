const db = require('./db');

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

// Predefined palette colors allowed by Gmail API:
// Single tick: subtle gray label
const SINGLE_LABEL_COLOR = {
  textColor: '#000000',
  backgroundColor: '#cccccc'
};

// Double tick: vibrant green label (instant visual confirmation on mobile app)
const DOUBLE_LABEL_COLOR = {
  textColor: '#ffffff',
  backgroundColor: '#16a766'
};

const LABEL_SINGLE_NAME = '✓';
const LABEL_DOUBLE_NAME = '✓✓';

// In-memory label cache per user
const labelCache = new Map();

// In-memory cache of synced threads and their current label state: Map<userId:threadId, 'sent' | 'opened'>
const syncedThreadStatus = new Map();
const userLastSyncMap = new Map();
const isSyncingMap = new Map();
// Users whose OAuth token lacks gmail.modify scope (prevents endless 403 log/DB spam)
const scopeDeniedUsers = new Set();

function clearScopeDenied(userId) {
  if (!userId) return;
  scopeDeniedUsers.delete(userId);
  labelCache.delete(userId);
}

/**
 * Obtain a valid Google Access Token for the user, auto-refreshing via refresh token if expired.
 */
async function getValidAccessToken(userId) {
  const user = await db.findUserById(userId);
  if (!user) return null;

  const now = Date.now();
  const token = user.google_access_token;
  const expiry = user.google_token_expiry || 0;
  const refreshToken = user.google_refresh_token;

  // If current token is still valid (at least 60s remaining), use it
  if (token && expiry > (now + 60000)) {
    return token;
  }

  // If no refresh token, cannot refresh
  if (!refreshToken) {
    return token || null;
  }

  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) return null;

  try {
    const res = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
      })
    });

    const data = await res.json();
    if (!res.ok || !data.access_token) {
      console.warn('[GMAIL API] Token refresh failed for user:', user.email, data);
      return token || null;
    }

    const newExpiry = Date.now() + ((data.expires_in || 3600) * 1000);
    await db.saveUserGoogleTokens(userId, {
      accessToken: data.access_token,
      expiry: newExpiry
    });

    console.log('[GMAIL API] Successfully refreshed Google access token for:', user.email);
    return data.access_token;
  } catch (err) {
    console.error('[GMAIL API] Exception during token refresh:', err.message);
    return token || null;
  }
}

/**
 * Ensure the "✓" and "✓✓" labels exist in the user's Gmail account with custom colors.
 */
async function ensureLabels(userId) {
  if (scopeDeniedUsers.has(userId)) {
    return null;
  }
  if (labelCache.has(userId)) {
    return labelCache.get(userId);
  }

  const user = await db.findUserById(userId);
  if (!user) return null;

  const accessToken = await getValidAccessToken(userId);
  if (!accessToken) return null;

  try {
    // 1. Fetch user's existing labels
    const listRes = await fetch(`${GMAIL_API_BASE}/labels`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });

    if (!listRes.ok) {
      const errData = await listRes.json().catch(() => ({}));
      const errMsg = errData?.error?.message || '';
      if (listRes.status === 403 && /insufficient authentication scopes/i.test(errMsg)) {
        scopeDeniedUsers.add(userId);
        console.warn(`[GMAIL API] Pausing mobile sync for ${user.email || userId} (token missing gmail.modify scope).`);
        return null;
      }
      console.warn('[GMAIL API] Failed to list labels:', errData);
      return null;
    }

    const listData = await listRes.json();
    const labels = listData.labels || [];

    let singleLabel = labels.find(l => l.name === LABEL_SINGLE_NAME || l.id === user.gmail_single_label_id);
    let doubleLabel = labels.find(l => l.name === LABEL_DOUBLE_NAME || l.id === user.gmail_double_label_id);

    // 2. Create single checkmark label if missing, or update visibility
    if (!singleLabel) {
      singleLabel = await createLabelWithFallback(accessToken, LABEL_SINGLE_NAME, SINGLE_LABEL_COLOR);
    } else {
      updateLabelVisibilityAndColor(accessToken, singleLabel.id, LABEL_SINGLE_NAME, SINGLE_LABEL_COLOR).catch(() => {});
    }

    // 3. Create double checkmark label if missing, or update visibility
    if (!doubleLabel) {
      doubleLabel = await createLabelWithFallback(accessToken, LABEL_DOUBLE_NAME, DOUBLE_LABEL_COLOR);
    } else {
      updateLabelVisibilityAndColor(accessToken, doubleLabel.id, LABEL_DOUBLE_NAME, DOUBLE_LABEL_COLOR).catch(() => {});
    }

    if (singleLabel && doubleLabel) {
      await db.saveUserGmailLabels(userId, {
        singleLabelId: singleLabel.id,
        doubleLabelId: doubleLabel.id
      });

      const labelObj = {
        singleCheckId: singleLabel.id,
        doubleCheckId: doubleLabel.id
      };
      labelCache.set(userId, labelObj);
      console.log(`[GMAIL API] ✓ / ✓✓ Labels verified for ${user.email} (Single: ${singleLabel.id}, Double: ${doubleLabel.id})`);
      return labelObj;
    }
  } catch (err) {
    console.error('[GMAIL API] Exception ensuring labels:', err.message);
  }

  return null;
}

async function updateLabelVisibilityAndColor(accessToken, labelId, name, color) {
  try {
    const res = await fetch(`${GMAIL_API_BASE}/labels/${labelId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        labelListVisibility: 'labelShow',
        messageListVisibility: 'show',
        color
      })
    });
    if (res.ok) return await res.json();
  } catch (e) {}
  return null;
}

async function createLabelWithFallback(accessToken, name, color) {
  // Try first with official color
  try {
    const res = await fetch(`${GMAIL_API_BASE}/labels`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name,
        labelListVisibility: 'labelShow',
        messageListVisibility: 'show',
        color
      })
    });

    if (res.ok) {
      return await res.json();
    }

    // If color rejected, fallback without color
    const fallbackRes = await fetch(`${GMAIL_API_BASE}/labels`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name,
        labelListVisibility: 'labelShow',
        messageListVisibility: 'show'
      })
    });

    if (fallbackRes.ok) {
      return await fallbackRes.json();
    }
  } catch (e) {
    console.error('[GMAIL API] Error creating label:', name, e.message);
  }
  return null;
}

/**
 * Search for an email message and thread in Gmail by tracking ID or subject
 */
async function findThreadForEmail(userId, emailId, subject = null, recipient = null) {
  const accessToken = await getValidAccessToken(userId);
  if (!accessToken) return null;

  try {
    // 1. Search directly by unique 40-character tracking ID (embedded in beacon HTML)
    const query = encodeURIComponent(`"${emailId}"`);
    const searchRes = await fetch(`${GMAIL_API_BASE}/messages?q=${query}&maxResults=1`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });

    if (searchRes.ok) {
      const data = await searchRes.json();
      if (data.messages && data.messages.length > 0) {
        const msg = data.messages[0];
        await db.updateEmailThreadId(emailId, { threadId: msg.threadId, messageId: msg.id });
        return { threadId: msg.threadId, messageId: msg.id };
      }
    }

    // 2. Fallback search by subject if unique ID search returned 0
    if (subject && subject !== 'No Subject') {
      const cleanSub = subject.replace(/["\\]/g, '').trim();
      const subQuery = encodeURIComponent(`from:me subject:"${cleanSub}" newer_than:7d`);
      const subRes = await fetch(`${GMAIL_API_BASE}/messages?q=${subQuery}&maxResults=5`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });

      if (subRes.ok) {
        const data = await subRes.json();
        if (data.messages && data.messages.length > 0) {
          const msg = data.messages[0];
          await db.updateEmailThreadId(emailId, { threadId: msg.threadId, messageId: msg.id });
          return { threadId: msg.threadId, messageId: msg.id };
        }
      }
    }

    // 3. Fallback search by recipient
    if (recipient && recipient.includes('@')) {
      const cleanRec = recipient.split(/[,;\s]+/)[0].replace(/[<>]/g, '').trim().toLowerCase();
      const recQuery = encodeURIComponent(`from:me to:${cleanRec} newer_than:7d`);
      const recRes = await fetch(`${GMAIL_API_BASE}/messages?q=${recQuery}&maxResults=5`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });

      if (recRes.ok) {
        const data = await recRes.json();
        if (data.messages && data.messages.length > 0) {
          const msg = data.messages[0];
          await db.updateEmailThreadId(emailId, { threadId: msg.threadId, messageId: msg.id });
          return { threadId: msg.threadId, messageId: msg.id };
        }
      }
    }

    // 4. Fallback: inspect the latest 15 sent messages
    const sentRes = await fetch(`${GMAIL_API_BASE}/messages?q=from:me+newer_than:7d&maxResults=15`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });

    if (sentRes.ok) {
      const sentData = await sentRes.json();
      if (sentData.messages && sentData.messages.length > 0) {
        for (const m of sentData.messages) {
          const detailRes = await fetch(`${GMAIL_API_BASE}/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=To`, {
            headers: { Authorization: `Bearer ${accessToken}` }
          });
          if (detailRes.ok) {
            const detail = await detailRes.json();
            const headers = detail.payload && detail.payload.headers ? detail.payload.headers : [];
            const subHeader = headers.find(h => h.name && h.name.toLowerCase() === 'subject');
            const subVal = subHeader ? subHeader.value : '';
            if (subject && subVal && (subVal.trim().toLowerCase() === subject.trim().toLowerCase() || subVal.includes(subject) || subject.includes(subVal))) {
              await db.updateEmailThreadId(emailId, { threadId: detail.threadId, messageId: detail.id });
              return { threadId: detail.threadId, messageId: detail.id };
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('[GMAIL API] Exception searching email:', err.message);
  }

  return null;
}

/**
 * Apply Single Checkmark "✓" label when email is sent
 */
async function applySentLabel(userId, emailId, threadId = null, attempt = 1) {
  const user = await db.findUserById(userId);
  if (!user) return;

  let userSettings = {};
  try { userSettings = JSON.parse(user.settings || '{}'); } catch {}
  if (userSettings.mobileAlerts === false) return; // User turned off mobile sync

  const emailRecord = await db.getEmailForBeacon(emailId);

  // If email was already opened, ensure double checkmark is applied instead of downgrading
  if (emailRecord && (emailRecord.status === 'opened' || (emailRecord.opens && emailRecord.opens.length > 0))) {
    return applyOpenedLabel(userId, emailId);
  }

  const labels = await ensureLabels(userId);
  if (!labels) return;

  let targetThreadId = threadId;
  let targetMessageId = null;

  if (!targetThreadId && emailRecord && emailRecord.threadId) {
    targetThreadId = emailRecord.threadId;
    targetMessageId = emailRecord.gmailMessageId;
  }

  if (!targetThreadId) {
    const found = await findThreadForEmail(userId, emailId, emailRecord ? emailRecord.subject : null, emailRecord ? emailRecord.recipient : null);
    if (found) {
      targetThreadId = found.threadId;
      targetMessageId = found.messageId;
    }
  }

  // If email was just sent via browser, Gmail may take 2-4 seconds to index into Sent box
  if (!targetThreadId && attempt < 6) {
    const delays = [2000, 4000, 8000, 15000, 30000];
    const delay = delays[attempt - 1] || 5000;
    setTimeout(() => {
      applySentLabel(userId, emailId, null, attempt + 1);
    }, delay);
    return;
  }

  if (!targetThreadId) {
    console.log(`[GMAIL MOBILE SYNC] Could not locate thread for "${emailRecord?.subject}" (${emailId}) after ${attempt} attempts, will auto-sync later.`);
    return;
  }

  const accessToken = await getValidAccessToken(userId);
  if (!accessToken) return;

  try {
    // Apply single checkmark to thread
    const res = await fetch(`${GMAIL_API_BASE}/threads/${targetThreadId}/modify`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        addLabelIds: [labels.singleCheckId],
        removeLabelIds: [labels.doubleCheckId]
      })
    });

    if (res.ok) {
      syncedThreadStatus.set(`${userId}:${targetThreadId}`, 'sent');
    }

    if (targetMessageId) {
      await fetch(`${GMAIL_API_BASE}/messages/${targetMessageId}/modify`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          addLabelIds: [labels.singleCheckId],
          removeLabelIds: [labels.doubleCheckId]
        })
      });
    }

    console.log(`[GMAIL MOBILE SYNC] ✓ Single checkmark applied to thread ${targetThreadId} ("${emailRecord?.subject}")`);
  } catch (err) {
    console.error('[GMAIL MOBILE SYNC] Error applying sent label:', err.message);
  }
}

/**
 * Apply Double Checkmark "✓✓" label when recipient opens email
 */
async function applyOpenedLabel(userId, emailId) {
  const user = await db.findUserById(userId);
  if (!user) return;

  let userSettings = {};
  try { userSettings = JSON.parse(user.settings || '{}'); } catch {}
  if (userSettings.mobileAlerts === false) return;

  const labels = await ensureLabels(userId);
  if (!labels) return;

  const emailRecord = await db.getEmailForBeacon(emailId);
  let targetThreadId = emailRecord?.threadId;
  let targetMessageId = emailRecord?.gmailMessageId;

  if (!targetThreadId) {
    const found = await findThreadForEmail(userId, emailId, emailRecord ? emailRecord.subject : null, emailRecord ? emailRecord.recipient : null);
    if (found) {
      targetThreadId = found.threadId;
      targetMessageId = found.messageId;
    }
  }

  if (!targetThreadId) {
    console.log(`[GMAIL MOBILE SYNC] Thread for opened email ${emailId} not yet indexed, scheduling auto-sync retry...`);
    setTimeout(() => {
      autoSyncUserThrottled(userId, true);
    }, 3500);
    return;
  }

  const accessToken = await getValidAccessToken(userId);
  if (!accessToken) return;

  try {
    // Swap single checkmark to double checkmark on thread
    const res = await fetch(`${GMAIL_API_BASE}/threads/${targetThreadId}/modify`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        addLabelIds: [labels.doubleCheckId],
        removeLabelIds: [labels.singleCheckId]
      })
    });

    if (targetMessageId) {
      await fetch(`${GMAIL_API_BASE}/messages/${targetMessageId}/modify`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          addLabelIds: [labels.doubleCheckId],
          removeLabelIds: [labels.singleCheckId]
        })
      });
    }

    if (res.ok) {
      syncedThreadStatus.set(`${userId}:${targetThreadId}`, 'opened');
      console.log(`\n======================================================`);
      console.log(`🔥 [GMAIL MOBILE SYNC ACTIVE] ✓✓ DOUBLE CHECKMARK APPLIED!`);
      console.log(`   Thread: ${targetThreadId} | Email: "${emailRecord?.subject}"`);
      console.log(`   Mobile Gmail app now shows green [✓✓] checkmarks!`);
      console.log(`======================================================\n`);
    } else {
      const err = await res.json().catch(() => ({}));
      console.warn('[GMAIL MOBILE SYNC] Modify thread response error:', err);
    }
  } catch (err) {
    console.error('[GMAIL MOBILE SYNC] Error applying opened label:', err.message);
  }
}

/**
 * Sync all recent tracked emails to Gmail labels (retroactive & automatic sync)
 */
async function syncAllRecentEmails(userId, forceAll = false) {
  const user = await db.findUserById(userId);
  if (!user) return { success: false, error: 'User not found' };

  let userSettings = {};
  try { userSettings = JSON.parse(user.settings || '{}'); } catch {}
  if (userSettings.mobileAlerts === false) return { success: false, error: 'Mobile sync disabled by user' };

  const labels = await ensureLabels(userId);
  if (!labels) return { success: false, error: 'Gmail API not connected or permissions missing' };

  const emails = (await db.getUserEmails(userId)).slice(0, 50);
  let syncedCount = 0;

  for (const email of emails) {
    try {
      let threadId = email.threadId;
      if (!threadId) {
        const found = await findThreadForEmail(userId, email.id, email.subject, email.recipient);
        if (found) threadId = found.threadId;
      }

      if (threadId) {
        const isOpened = email.status === 'opened' || (email.opens && email.opens.length > 0);
        const desiredState = isOpened ? 'opened' : 'sent';
        const cacheKey = `${userId}:${threadId}`;

        // If not forced and already marked with this state, skip redundant API call
        if (!forceAll && syncedThreadStatus.get(cacheKey) === desiredState) {
          syncedCount++;
          continue;
        }

        const accessToken = await getValidAccessToken(userId);
        if (accessToken) {
          const res = await fetch(`${GMAIL_API_BASE}/threads/${threadId}/modify`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              addLabelIds: [isOpened ? labels.doubleCheckId : labels.singleCheckId],
              removeLabelIds: [isOpened ? labels.singleCheckId : labels.doubleCheckId]
            })
          });

          if (res.ok) {
            syncedThreadStatus.set(cacheKey, desiredState);
            syncedCount++;
          }
        }
      }
    } catch (e) {
      // Continue next email
    }
  }

  return { success: true, count: syncedCount, total: emails.length };
}

/**
 * Throttled background auto-sync for a single user (runs non-blocking)
 */
async function autoSyncUserThrottled(userId, force = false) {
  if (!userId) return;
  const now = Date.now();
  const lastSync = userLastSyncMap.get(userId) || 0;

  // Throttle: minimum 15 seconds between runs per user (or 3 seconds if force)
  if (!force && (now - lastSync < 15000)) return;
  if (force && (now - lastSync < 3000)) return;
  if (isSyncingMap.get(userId)) return;

  isSyncingMap.set(userId, true);
  userLastSyncMap.set(userId, now);

  try {
    const res = await syncAllRecentEmails(userId, force);
    if (res && res.success && res.count > 0) {
      console.log(`[GMAIL AUTO-SYNC] Automatically synced ${res.count}/${res.total} emails to mobile for user ${userId}`);
    }
  } catch (err) {
    console.warn('[GMAIL AUTO-SYNC] Background sync notice:', err.message);
  } finally {
    isSyncingMap.delete(userId);
  }
}

/**
 * Auto-sync all connected users (invoked by background timer)
 */
async function autoSyncAllUsers() {
  try {
    const users = await db.getUsersWithGoogleTokens();
    for (const u of users) {
      await autoSyncUserThrottled(u.id);
    }
  } catch (err) {
    console.warn('[GMAIL AUTO-SYNC] Exception in autoSyncAllUsers:', err.message);
  }
}

/**
 * Return current Gmail sync connection status for user
 */
async function getConnectionStatus(userId) {
  const user = await db.findUserById(userId);
  if (!user) return { connected: false, error: 'User not found' };

  let userSettings = {};
  try { userSettings = JSON.parse(user.settings || '{}'); } catch {}

  const hasTokens = !!(user.google_refresh_token || user.google_access_token);
  let labelsExist = !!(user.gmail_single_label_id && user.gmail_double_label_id);
  let apiWorking = false;

  if (hasTokens) {
    if (labelsExist) {
      apiWorking = true;
    } else {
      // Test if user actually has granted gmail.modify scope by attempting to ensure labels
      const labels = await ensureLabels(userId);
      if (labels && labels.singleCheckId && labels.doubleCheckId) {
        apiWorking = true;
        labelsExist = true;
      }
    }
  }

  // Refetch user if ensureLabels saved newly created labels
  const freshUser = labelsExist && !user.gmail_single_label_id ? await db.findUserById(userId) : user;

  return {
    connected: apiWorking && labelsExist,
    hasGmailScopes: apiWorking && labelsExist,
    email: freshUser.email,
    mobileEnabled: userSettings.mobileAlerts !== false,
    hasRefreshToken: !!freshUser.google_refresh_token,
    singleLabelId: freshUser.gmail_single_label_id,
    doubleLabelId: freshUser.gmail_double_label_id
  };
}

module.exports = {
  getValidAccessToken,
  ensureLabels,
  findThreadForEmail,
  applySentLabel,
  applyOpenedLabel,
  syncAllRecentEmails,
  autoSyncUserThrottled,
  autoSyncAllUsers,
  clearScopeDenied,
  getConnectionStatus,
  LABEL_SINGLE_NAME,
  LABEL_DOUBLE_NAME
};
