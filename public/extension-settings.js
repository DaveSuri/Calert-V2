let accessToken = null;
let calendars = [];
let selectedCalendarId = null;

const statusEl = document.getElementById('status');
const loginBtn = document.getElementById('loginBtn');
const loadCalendarsBtn = document.getElementById('loadCalendarsBtn');
const saveSettingsBtn = document.getElementById('saveSettingsBtn');
const calendarsEl = document.getElementById('calendars');
const calendarListEl = document.getElementById('calendarList');
const enableToggle = document.getElementById('enableToggle');
const serverBaseUrlInput = document.getElementById('serverBaseUrl');
const calertApiKeyInput = document.getElementById('calertApiKey');
const debugEl = document.getElementById('debug');
const debugContentEl = document.getElementById('debugContent');

chrome.storage.sync.get(['settings'], (result) => {
  if (result.settings) {
    enableToggle.checked = result.settings.isEnabled || false;
    selectedCalendarId = result.settings.selectedCalendarId || null;
    if (serverBaseUrlInput) {
      serverBaseUrlInput.value = result.settings.serverBaseUrl || 'https://calert.crosetta.com';
    }
    if (calertApiKeyInput) {
      calertApiKeyInput.value = result.settings.calertApiKey || '';
    }
    if (result.settings.calertApiKey) {
      saveSettingsBtn.disabled = false;
    }
    updateStatus();
  }
});

loginBtn.addEventListener('click', async () => {
  try {
    loginBtn.innerHTML = '<span class="loading"></span> Logging in...';
    accessToken = await getAuthToken();
    updateStatus();
    loadCalendarsBtn.disabled = false;
    loginBtn.textContent = '✓ Logged in';
  } catch (error) {
    console.error('Login failed:', error);
    updateStatus('error', 'Login failed: ' + error);
    loginBtn.textContent = '1. Login with Google';
  }
});

loadCalendarsBtn.addEventListener('click', async () => {
  try {
    loadCalendarsBtn.innerHTML = '<span class="loading"></span> Loading...';
    await loadCalendars();
    loadCalendarsBtn.textContent = '✓ Calendars loaded';
    saveSettingsBtn.disabled = false;
  } catch (error) {
    console.error('Failed to load calendars:', error);
    updateStatus('error', 'Failed to load calendars: ' + error);
    loadCalendarsBtn.textContent = '2. Load Calendars';
  }
});

if (calertApiKeyInput) {
  calertApiKeyInput.addEventListener('input', () => {
    if (calertApiKeyInput.value.trim()) {
      saveSettingsBtn.disabled = false;
    }
    updateStatus();
  });
}

saveSettingsBtn.addEventListener('click', () => {
  const settings = {
    isEnabled: enableToggle.checked,
    selectedCalendarId: selectedCalendarId,
    serverBaseUrl: (serverBaseUrlInput?.value || 'https://calert.crosetta.com').trim().replace(/\/+$/, ''),
    calertApiKey: (calertApiKeyInput?.value || '').trim(),
  };

  chrome.storage.sync.set({ settings }, () => {
    updateStatus('success', 'Settings saved! Extension is now active.');
    saveSettingsBtn.textContent = '✓ Settings saved';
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

  if (!response.ok) {
    throw new Error(`API request failed: ${response.status}`);
  }

  const data = await response.json();
  calendars = data.items || [];

  calendarListEl.innerHTML = '';
  calendars.forEach((calendar) => {
    const item = document.createElement('div');
    item.className = 'calendar-item';
    item.innerHTML = `
      <strong>${calendar.summary}</strong>
      ${calendar.primary ? '<span style="color: #4f46e5; font-size: 12px;"> (Primary)</span>' : ''}
    `;

    if (calendar.id === selectedCalendarId) {
      item.classList.add('selected');
    }

    item.addEventListener('click', () => {
      document.querySelectorAll('.calendar-item').forEach((el) => el.classList.remove('selected'));
      item.classList.add('selected');
      selectedCalendarId = calendar.id;
      updateStatus();
    });

    calendarListEl.appendChild(item);
  });

  calendarsEl.style.display = 'block';
}

function updateStatus(type = null, message = null) {
  if (type && message) {
    statusEl.className = `status ${type}`;
    statusEl.textContent = message;
    return;
  }

  const hasApiKey = !!(calertApiKeyInput && calertApiKeyInput.value.trim());

  if (((accessToken && selectedCalendarId) || hasApiKey) && enableToggle.checked) {
    statusEl.className = 'status success';
    statusEl.textContent = '✓ Extension configured and ready!';
  } else if ((accessToken && selectedCalendarId) || hasApiKey) {
    statusEl.className = 'status warning';
    statusEl.textContent = 'Configuration complete. Enable monitoring above.';
  } else if (accessToken) {
    statusEl.className = 'status warning';
    statusEl.textContent = 'Logged in. Please select a calendar or enter a Calert API key.';
  } else {
    statusEl.className = 'status warning';
    statusEl.textContent = 'Extension not configured. Please complete setup below.';
  }

  debugContentEl.innerHTML = `
    Access Token: ${accessToken ? 'Present' : 'None'}<br>
    Selected Calendar: ${selectedCalendarId || 'None'}<br>
    Calert API Key: ${hasApiKey ? 'Configured' : 'None'}<br>
    Monitoring Enabled: ${enableToggle.checked}<br>
    Calendars Loaded: ${calendars.length}
  `;
  debugEl.style.display = 'block';
}

enableToggle.addEventListener('change', updateStatus);
