const RAZORPAY_PRICING_URL = 'https://calert.crosetta.com/pricing/#api-usage';

const statusEl = document.getElementById('status');
const dot = document.querySelector('.dot');
const subBanner = document.getElementById('subBanner');
const upgradeBtn = document.getElementById('upgradeBtn');

function setStatus(active) {
  statusEl.textContent = active ? 'Monitoring active' : 'Monitoring inactive';
  statusEl.classList.toggle('status-on', active);
  statusEl.classList.toggle('status-off', !active);
  dot.classList.toggle('on', active);
}

chrome.storage.sync.get(['settings'], async ({ settings }) => {
  const active = !!(
    settings &&
    settings.isEnabled &&
    (settings.selectedCalendarId || settings.calertApiKey)
  );
  setStatus(active);

  if (settings?.calertApiKey) {
    const baseUrl = (settings.serverBaseUrl || 'https://calert.crosetta.com').replace(/\/+$/, '');
    try {
      const resp = await fetch(`${baseUrl}/v1/calert/usage`, {
        headers: { 'X-Api-Key': settings.calertApiKey },
      });
      if (resp.ok) {
        const usage = await resp.json();
        subBanner.classList.remove('error');
        subBanner.textContent = `Plan: ${usage.tier.toUpperCase()} · ${usage.alertsRemainingFree}/${usage.alertsFreeLimit} free alerts left · Credits: $${(usage.creditsCents / 100).toFixed(2)}`;
        if (usage.alertsRemainingFree === 0 && usage.creditsCents === 0 && usage.tier === 'free') {
          subBanner.classList.add('error');
          upgradeBtn.textContent = 'Upgrade required';
        }
      }
    } catch {
      subBanner.classList.add('error');
      subBanner.textContent = 'Subscription status unavailable. Open settings to refresh.';
    }
  }
});

document.getElementById('openSettings').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('extension-settings.html') });
});

upgradeBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: RAZORPAY_PRICING_URL });
});

document.getElementById('supportBtn').addEventListener('click', () => {
  chrome.tabs.create({ url: RAZORPAY_PRICING_URL });
});
