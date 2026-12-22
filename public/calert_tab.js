import { marked } from './vendor/marked.esm.js';
import { SERVER_BASE_URL, APP_TOKEN } from './config.js';

document.addEventListener('DOMContentLoaded', async () => {
  const params = new URLSearchParams(window.location.search);
  const alertId = params.get('alertId');
  const title = params.get('title');
  const startTimeStr = params.get('startTime');
  const endTimeStr = params.get('endTime');
  const hangoutLink = params.get('hangoutLink');
  const description = params.get('description');
  const sourceSystem = params.get('source_system');
  const criticality = params.get('criticality_level');
  const actionRequired = params.get('action_required');
  const logs = params.get('logs');
  const rawActions = params.get('actions');

  const eventTitleEl = document.getElementById('event-title');
  const eventTimeEl = document.getElementById('event-time');
  const actionsContainer = document.getElementById('actions');
  const joinButton = document.getElementById('join-button');
  const dismissButton = document.getElementById('dismiss-button');
  const briefingButton = document.getElementById('briefing-button');
  const briefingButtonText = document.getElementById('briefing-button-text');
  const briefingContainer = document.getElementById('briefing-container');

  eventTitleEl.textContent = title || 'Calendar Event';

  const formatTime = (date) => date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  if (startTimeStr && endTimeStr) {
    eventTimeEl.textContent = `${formatTime(new Date(startTimeStr))} - ${formatTime(new Date(endTimeStr))}`;
  } else if (sourceSystem || criticality) {
    eventTimeEl.textContent = [sourceSystem, criticality, actionRequired].filter(Boolean).join(' · ');
  }

  let serverBaseUrl = SERVER_BASE_URL;
  let calertApiKey = '';

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
    const { settings } = await chrome.storage.sync.get(['settings']);
    if (settings?.serverBaseUrl) serverBaseUrl = settings.serverBaseUrl;
    if (settings?.calertApiKey) calertApiKey = settings.calertApiKey;
  }

  async function ackAndClose(decision) {
    if (alertId && calertApiKey) {
      try {
        await fetch(`${serverBaseUrl.replace(/\/+$/, '')}/v1/calert/alerts/${encodeURIComponent(alertId)}/ack`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': calertApiKey,
          },
          body: JSON.stringify({ decision }),
        });
      } catch (err) {
        console.warn('Failed to acknowledge alert:', err);
      }
    }
    if (typeof chrome !== 'undefined' && chrome.tabs) {
      chrome.tabs.getCurrent((tab) => {
        if (tab && tab.id) chrome.tabs.remove(tab.id);
        else window.close();
      });
    } else {
      window.close();
    }
  }

  if (hangoutLink) {
    joinButton.classList.remove('hidden');
    joinButton.addEventListener('click', () => {
      window.open(hangoutLink, '_blank');
      ackAndClose('opened_link');
    });
  }

  // Render custom HITL action buttons (e.g., Approve / Reject) for API alerts
  if (alertId && rawActions) {
    try {
      const parsedActions = JSON.parse(rawActions);
      if (Array.isArray(parsedActions)) {
        parsedActions.forEach((label) => {
          const btn = document.createElement('button');
          btn.className = 'action-button';
          btn.textContent = String(label);
          btn.addEventListener('click', () => ackAndClose(String(label)));
          actionsContainer.insertBefore(btn, dismissButton);
        });
      }
    } catch {
      // ignore invalid actions JSON
    }
  }

  dismissButton.addEventListener('click', () => ackAndClose('Dismiss'));

  // Gemini Briefing / AI Triage Feature
  const BRIEFING_USAGE_KEY = 'calert_briefing_usage';
  const BRIEFING_LIMIT_FREE = 5;
  let usageData = { count: 0, month: new Date().getMonth() };
  let isPro = false;
  let briefingEntitlement = { canBrief: false, limitReached: false, remaining: 0 };

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
    const { user, [BRIEFING_USAGE_KEY]: storedUsage } = await chrome.storage.sync.get([
      'user',
      BRIEFING_USAGE_KEY,
    ]);

    if (user && (user.tier === 'pro' || user.tier === 'teams')) {
      isPro = true;
    }

    if (storedUsage) {
      if (storedUsage.month !== new Date().getMonth()) {
        usageData = { count: 0, month: new Date().getMonth() };
        await chrome.storage.sync.set({ [BRIEFING_USAGE_KEY]: usageData });
      } else {
        usageData = storedUsage;
      }
    }
  }

  if (isPro) {
    briefingEntitlement = { canBrief: true, limitReached: false, remaining: Infinity };
  } else {
    const remaining = BRIEFING_LIMIT_FREE - usageData.count;
    briefingEntitlement = {
      canBrief: remaining > 0,
      limitReached: remaining <= 0,
      remaining: Math.max(0, remaining),
    };
  }

  const hasContext = (description && description.trim()) || (logs && logs.trim());
  if (hasContext) {
    briefingButton.classList.remove('hidden');

    if (briefingEntitlement.limitReached && !calertApiKey) {
      briefingButton.disabled = true;
      briefingButtonText.textContent = 'Limit Reached';
      briefingButton.title = 'You have used all 5 free briefings this month. Upgrade to Pro for unlimited access.';
    } else {
      briefingButton.addEventListener('click', handleGetBriefing);
      if (logs && logs.trim()) {
        briefingButtonText.textContent = 'AI Triage';
      } else if (!isPro) {
        briefingButtonText.textContent = `Get Briefing (${briefingEntitlement.remaining} left)`;
      }
    }
  }

  async function handleGetBriefing() {
    briefingButton.disabled = true;
    briefingContainer.classList.remove('hidden');
    briefingContainer.innerHTML = '<div class="loader"></div>';

    try {
      // If this is an API/system alert with a Calert API key, use /v1/calert/triage
      if (calertApiKey && (logs || alertId)) {
        const triageResp = await fetch(`${serverBaseUrl.replace(/\/+$/, '')}/v1/calert/triage`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': calertApiKey,
          },
          body: JSON.stringify({ title, logs: logs || description || '', source_system: sourceSystem }),
        });
        const triageJson = await triageResp.json();
        if (triageResp.status === 402) {
          briefingContainer.innerHTML = `<p style="color:#fecaca;">Free AI Triage limit reached. <a href="${triageJson.checkout_url}" target="_blank" style="color:#93c5fd;text-decoration:underline;">Top up credits or upgrade via Razorpay</a></p>`;
          briefingButton.disabled = false;
          return;
        }
        if (!triageResp.ok) throw new Error(triageJson.error || `HTTP ${triageResp.status}`);
        const md = triageJson.triage?.summary
          ? triageJson.triage.summary
          : `**Root Cause:** ${triageJson.triage?.root_cause}\n\n**Blast Radius:** ${triageJson.triage?.blast_radius}\n\n**Command:** \`${triageJson.triage?.recommended_command}\``;
        briefingContainer.innerHTML = marked.parse(md);
        return;
      }

      if (!APP_TOKEN) {
        briefingContainer.innerHTML =
          '<p style="color: #ffcdd2;">Backend auth is not configured. Please add a Calert API key in Extension Settings.</p>';
        return;
      }

      const apiResponse = await fetch(`${serverBaseUrl.replace(/\/+$/, '')}/api/briefing`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-App-Token': APP_TOKEN,
        },
        body: JSON.stringify({ title, description }),
      });

      if (!apiResponse.ok) {
        const errorText = await apiResponse.text();
        throw new Error(`Server responded with status: ${apiResponse.status}. ${errorText}`);
      }

      const briefingMarkdown = await apiResponse.text();
      briefingContainer.innerHTML = marked.parse(briefingMarkdown);

      if (!isPro) {
        usageData.count++;
        await chrome.storage.sync.set({ [BRIEFING_USAGE_KEY]: usageData });
      }
    } catch (error) {
      console.error('Error getting meeting briefing:', error);
      briefingContainer.innerHTML =
        '<p style="color: #ffcdd2;">Sorry, I could not generate a briefing. Please try again later.</p>';
      briefingButton.disabled = false;
    }
  }
});
