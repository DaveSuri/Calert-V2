const CLIENT_ID = '318294354261-cpjuna36447pq0e8ni4i8fq2ke5kv0uh.apps.googleusercontent.com';
const FALLBACK_EXTENSION_ID = 'acllinilfdeogkeepgbkkpokkknjmlgb';

let accessToken = null;
let calendars = [];
let selectedCalendarId = null;

const statusEl = document.getElementById('status');
const loginBtn = document.getElementById('loginBtn');
const troubleshootBtn = document.getElementById('troubleshootBtn');
const loadCalendarsBtn = document.getElementById('loadCalendarsBtn');
const saveSettingsBtn = document.getElementById('saveSettingsBtn');
const calendarsEl = document.getElementById('calendars');
const calendarListEl = document.getElementById('calendarList');
const enableToggle = document.getElementById('enableToggle');
const serverBaseUrlInput = document.getElementById('serverBaseUrl');
const calertApiKeyInput = document.getElementById('calertApiKey');
const debugContentEl = document.getElementById('debugContent');

const manifest = typeof chrome !== 'undefined' && chrome.runtime?.getManifest ? chrome.runtime.getManifest() : null;
const activeVersion = manifest?.version || '1.0.4';
const activeClientId = manifest?.oauth2?.client_id || CLIENT_ID;
const activeExtensionId = (typeof chrome !== 'undefined' && chrome.runtime?.id) || FALLBACK_EXTENSION_ID;

document.getElementById('extVersion').textContent = activeVersion;
document.getElementById('extClientId').textContent = activeClientId;
document.getElementById('extId').textContent = activeExtensionId;

chrome.storage.sync.get(['settings'], (result) => {
  if (result.settings) {
    enableToggle.checked = result.settings.isEnabled || false;
    selectedCalendarId = result.settings.selectedCalendarId || null;
    serverBaseUrlInput.value = result.settings.serverBaseUrl || 'https://calert.crosetta.com';
    calertApiKeyInput.value = result.settings.calertApiKey || '';
    if (result.settings.calertApiKey || selectedCalendarId) {
      saveSettingsBtn.disabled = false;
    }
  }
  updateStatus();
});

loginBtn.addEventListener('click', async () => {
  try {
    loginBtn.textContent = 'Logging in...';
    accessToken = await getAuthToken();
    loadCalendarsBtn.disabled = false;
    loginBtn.textContent = '✓ Logged in';
    updateStatus();
  } catch (error) {
    updateStatus('error', 'Login failed: ' + error);
    loginBtn.textContent = 'Login with Google';
  }
});

troubleshootBtn.addEventListener('click', () => {
  updateStatus(
    'warning',
    `Ensure Chrome is signed into Google and OAuth Client ID (${activeClientId}) allows Extension ID ${activeExtensionId}.`,
  );
});

loadCalendarsBtn.addEventListener('click', async () => {
  try {
    loadCalendarsBtn.textContent = 'Loading...';
    await loadCalendars();
    loadCalendarsBtn.textContent = '✓ Calendars loaded';
    saveSettingsBtn.disabled = false;
  } catch (error) {
    updateStatus('error', 'Failed to load calendars: ' + error);
    loadCalendarsBtn.textContent = 'Load calendars';
  }
});

calertApiKeyInput.addEventListener('input', () => {
  if (calertApiKeyInput.value.trim()) saveSettingsBtn.disabled = false;
  updateStatus();
});

saveSettingsBtn.addEventListener('click', () => {
  const settings = {
    isEnabled: enableToggle.checked,
    selectedCalendarId,
    serverBaseUrl: (serverBaseUrlInput.value || 'https://calert.crosetta.com').trim().replace(/\/+$/, ''),
    calertApiKey: calertApiKeyInput.value.trim(),
  };

  chrome.storage.sync.set({ settings }, () => {
    updateStatus('success', 'Settings saved! Calert monitoring is active.');
    saveSettingsBtn.textContent = '✓ Saved';
    chrome.runtime.sendMessage({ type: 'calert-reschedule' });
  });
});

function getAuthToken() {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive: true }, (token) => {
      if (chrome.runtime.lastError || !token) {
        reject(chrome.runtime.lastError?.message || 'No token');
      } else {
        resolve(token);
      }
    });
  });
}

async function loadCalendars() {
  const response = await fetch('https://www.googleapis.com/calendar/v3/users/me/calendarList', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new Error(`API request failed: ${response.status}`);

  const data = await response.json();
  calendars = data.items || [];
  calendarListEl.innerHTML = '';

  calendars.forEach((calendar) => {
    const item = document.createElement('div');
    item.className = 'calendar-item';
    item.innerHTML = `<strong>${calendar.summary}</strong>${calendar.primary ? ' <span style="color:#4f46e5;font-size:12px;">(Primary)</span>' : ''}`;
    if (calendar.id === selectedCalendarId) item.classList.add('selected');

    item.addEventListener('click', () => {
      document.querySelectorAll('.calendar-item').forEach((el) => el.classList.remove('selected'));
      item.classList.add('selected');
      selectedCalendarId = calendar.id;
      saveSettingsBtn.disabled = false;
      updateStatus();
    });
    calendarListEl.appendChild(item);
  });

  calendarsEl.style.display = 'block';
}

function updateStatus(type = null, message = null) {
  const hasApiKey = !!calertApiKeyInput.value.trim();

  if (type && message) {
    statusEl.className = `status ${type}`;
    statusEl.textContent = message;
  } else if (((accessToken && selectedCalendarId) || hasApiKey) && enableToggle.checked) {
    statusEl.className = 'status success';
    statusEl.textContent = '✓ Extension configured and ready!';
  } else if ((accessToken && selectedCalendarId) || hasApiKey) {
    statusEl.className = 'status warning';
    statusEl.textContent = 'Configuration complete. Enable Calert monitoring below.';
  } else if (accessToken) {
    statusEl.className = 'status warning';
    statusEl.textContent = 'Logged in. Load and select a calendar (or enter a Calert API key).';
  } else {
    statusEl.className = 'status warning';
    statusEl.textContent = 'Extension not configured. Complete the steps below to get started.';
  }

  debugContentEl.innerHTML = `
    Access Token: ${accessToken ? 'Present' : 'None'}<br>
    Selected Calendar: ${selectedCalendarId || 'None'}<br>
    Calert API Key: ${hasApiKey ? 'Configured' : 'None'}<br>
    Monitoring Enabled: ${enableToggle.checked ? 'Yes' : 'No'}<br>
    Calendars Loaded: ${calendars.length}<br>
    Client ID: ${activeClientId}<br>
    Extension ID: ${activeExtensionId}
  `;
}

enableToggle.addEventListener('change', updateStatus);
