const ALARM_NAME_PREFIX = 'calert-';
const POLL_ALARM_NAME = 'calert-poll';

function ensurePollAlarm() {
  chrome.alarms.get(POLL_ALARM_NAME, (existing) => {
    if (!existing) {
      chrome.alarms.create(POLL_ALARM_NAME, { periodInMinutes: 1 });
    }
  });
}

async function pollPendingApiAlerts(settings) {
  if (!settings || !settings.isEnabled || !settings.calertApiKey) return;
  const baseUrl = (settings.serverBaseUrl || 'https://calert.crosetta.com').replace(/\/+$/, '');

  try {
    const resp = await fetch(`${baseUrl}/v1/calert/alerts/pending`, {
      headers: { 'X-Api-Key': settings.calertApiKey },
    });
    if (!resp.ok) return;

    const data = await resp.json();
    const alerts = Array.isArray(data.alerts) ? data.alerts : [];
    if (alerts.length === 0) return;

    const { shownAlertIds = [] } = await chrome.storage.local.get(['shownAlertIds']);
    const shownSet = new Set(shownAlertIds);
    let updated = false;

    for (const alert of alerts) {
      if (!alert || !alert.id || shownSet.has(alert.id)) continue;
      shownSet.add(alert.id);
      updated = true;

      const url = new URL(chrome.runtime.getURL('calert_tab.html'));
      url.searchParams.set('alertId', alert.id);
      url.searchParams.set('title', alert.title || 'Calert Alert');
      if (alert.source_system) url.searchParams.set('source_system', alert.source_system);
      if (alert.criticality_level) url.searchParams.set('criticality_level', alert.criticality_level);
      if (alert.action_required) url.searchParams.set('action_required', alert.action_required);
      if (alert.logs) url.searchParams.set('logs', alert.logs);
      if (alert.link) url.searchParams.set('hangoutLink', alert.link);
      if (Array.isArray(alert.actions) && alert.actions.length) {
        url.searchParams.set('actions', JSON.stringify(alert.actions));
      }

      chrome.tabs.create({ url: url.href, active: true });
    }

    if (updated) {
      await chrome.storage.local.set({ shownAlertIds: Array.from(shownSet).slice(-100) });
    }
  } catch (err) {
    console.warn('Calert: Failed to poll /v1/calert/alerts/pending:', err);
  }
}

/**
 * Fetches upcoming events from the selected Google Calendar, finds the next
 * valid event, and schedules a Chrome alarm to trigger a notification for it.
 */
async function scheduleNextAlarm() {
  ensurePollAlarm();

  const allAlarms = await chrome.alarms.getAll();
  allAlarms.forEach((alarm) => {
    if (alarm.name.startsWith(ALARM_NAME_PREFIX) && alarm.name !== POLL_ALARM_NAME) {
      chrome.alarms.clear(alarm.name);
    }
  });

  const { settings } = await chrome.storage.sync.get(['settings']);

  if (!settings || !settings.isEnabled) {
    return;
  }

  // Also poll incoming AI coding tool / webhook alerts
  await pollPendingApiAlerts(settings);

  if (!settings.selectedCalendarId) {
    return;
  }

  const calendarId = encodeURIComponent(settings.selectedCalendarId);
  const timeMin = new Date().toISOString();

  try {
    const accessToken = await getAuthToken();
    const response = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?timeMin=${timeMin}&maxResults=10&singleEvents=true&orderBy=startTime`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );

    if (!response.ok) {
      if (response.status === 401) {
        console.error('Calert: Unauthorized. Access token may be expired. Please re-login.');
        chrome.action.setBadgeText({ text: '!' });
        chrome.action.setBadgeBackgroundColor({ color: '#D92D20' });
      } else {
        throw new Error(`Google API request failed with status: ${response.status}`);
      }
      return;
    }

    chrome.action.setBadgeText({ text: '' });

    const data = await response.json();
    const now = new Date();

    const nextEvent = data.items?.find((event) => {
      if (!event.start?.dateTime) return false;
      return new Date(event.start.dateTime) > now;
    });

    if (nextEvent) {
      const eventStartTime = new Date(nextEvent.start.dateTime).getTime();
      const alarmInfo = {
        title: nextEvent.summary,
        startTime: new Date(nextEvent.start.dateTime).toISOString(),
        endTime: new Date(nextEvent.end.dateTime).toISOString(),
        hangoutLink: nextEvent.hangoutLink || null,
        description: nextEvent.description || null,
      };

      const alarmName = `${ALARM_NAME_PREFIX}${nextEvent.id}`;
      chrome.alarms.create(alarmName, { when: eventStartTime });
      await chrome.storage.local.set({ [alarmName]: alarmInfo });
      console.log(`Calert: Alarm scheduled for "${nextEvent.summary}" at ${new Date(eventStartTime).toLocaleString()}`);
    }
  } catch (error) {
    console.error('Calert: Error fetching calendar events:', error);
  }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === POLL_ALARM_NAME) {
    await scheduleNextAlarm();
    return;
  }
  if (!alarm.name.startsWith(ALARM_NAME_PREFIX)) return;

  const eventData = await chrome.storage.local.get(alarm.name);
  if (eventData && eventData[alarm.name]) {
    const info = eventData[alarm.name];

    const url = new URL(chrome.runtime.getURL('calert_tab.html'));
    url.searchParams.append('title', info.title || 'Calendar Event');
    url.searchParams.append('startTime', info.startTime);
    url.searchParams.append('endTime', info.endTime);
    if (info.hangoutLink) url.searchParams.append('hangoutLink', info.hangoutLink);
    if (info.description) url.searchParams.append('description', info.description);

    chrome.tabs.create({ url: url.href, active: true });
    chrome.storage.local.remove(alarm.name);
  }

  scheduleNextAlarm();
});

chrome.runtime.onStartup.addListener(scheduleNextAlarm);
chrome.runtime.onInstalled.addListener(scheduleNextAlarm);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && (changes.settings || changes.user)) {
    scheduleNextAlarm();
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'calert-reschedule') {
    scheduleNextAlarm();
  }
});

async function getAuthToken(interactive = false) {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive }, (token) => {
      if (chrome.runtime.lastError || !token) {
        const err = chrome.runtime.lastError?.message || 'No token';
        if (!interactive) {
          chrome.identity.getAuthToken({ interactive: true }, (tok2) => {
            if (chrome.runtime.lastError || !tok2) {
              reject(chrome.runtime.lastError?.message || 'No token');
            } else {
              resolve(tok2);
            }
          });
        } else {
          reject(err);
        }
      } else {
        resolve(token);
      }
    });
  });
}
