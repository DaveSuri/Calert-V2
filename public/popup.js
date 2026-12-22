const statusEl = document.getElementById('status');
const dot = document.querySelector('.dot');

function setStatus(active) {
  statusEl.textContent = active ? 'Monitoring active' : 'Monitoring inactive';
  statusEl.classList.toggle('status-on', active);
  statusEl.classList.toggle('status-off', !active);
  dot.classList.toggle('on', active);
}

chrome.storage.sync.get(['settings'], ({ settings }) => {
  const active = !!(
    settings &&
    settings.isEnabled &&
    (settings.selectedCalendarId || settings.calertApiKey)
  );
  setStatus(active);
});

document.getElementById('openSettings').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('extension-settings.html') });
});

document.getElementById('reschedule').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'calert-reschedule' });
  window.close();
});
