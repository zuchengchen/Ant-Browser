// Chrome runs this in the main frame's MAIN world. The site submits the form
// with Axios/XHR and its success toast omits the ID returned by that request.
// Observe that one form submission without making a second network request.
export function creationReceipt(action, runId, expectedKey, name, tier) {
  const slot = '__antAzOpenAIChannelReceipt';
  const endpoint = '/api/third-party/channel';
  const previous = window[slot];

  if (action === 'take') {
    if (previous?.runId !== runId) return null;
    const id = previous.id;
    previous.finish();
    return id;
  }
  if (action !== 'arm' || location.origin !== 'https://llm.azopenai.com' ||
      location.pathname.replace(/\/$/, '') !== '/console/third-party-channel' ||
      typeof expectedKey !== 'string' || !expectedKey || /\s/.test(expectedKey)) return false;

  if (previous?.finish) previous.finish();
  const prototype = XMLHttpRequest.prototype;
  const open = prototype.open;
  const send = prototype.send;
  const candidates = new WeakSet();
  const receipt = { runId, id: null, finish };
  let watching = true;
  let pending;
  let expiry;

  function isCreationURL(url) {
    const parsed = new URL(url, location.href);
    return parsed.origin === location.origin && parsed.pathname.replace(/\/$/, '') === endpoint;
  }

  function onOpen(method, url) {
    if (watching) {
      candidates.delete(this);
      try {
        if (String(method).toUpperCase() === 'POST' && isCreationURL(url)) candidates.add(this);
      } catch { /* Leave native open to handle invalid arguments. */ }
    }
    return open.apply(this, arguments);
  }

  function matchesForm(body) {
    if (typeof body !== 'string') return false;
    try {
      const request = JSON.parse(body);
      const channel = request?.channel;
      if (request.mode !== 'single' || channel?.key !== expectedKey || channel.name !== name || channel.type !== 1) return false;
      const settings = typeof channel.settings === 'string' ? JSON.parse(channel.settings) : channel.settings;
      return settings?.openai_tier === tier;
    } catch {
      return false;
    }
  }

  function onSend(body) {
    if (watching && candidates.has(this) && matchesForm(body)) {
      pending = this;
      pending.addEventListener('load', onLoad, { once: true });
      release();
    }
    return send.apply(this, arguments);
  }

  function onLoad() {
    if (this.status < 200 || this.status >= 300) return;
    try {
      if (!isCreationURL(this.responseURL)) return;
      const response = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
      const id = response?.data?.id;
      if (response?.success === true && Number.isSafeInteger(id) && id > 0) receipt.id = id;
    } catch { /* The panel can still report a creation with an unknown ID. */ }
  }

  function release() {
    watching = false;
    expectedKey = '';
    if (prototype.open === onOpen) prototype.open = open;
    if (prototype.send === onSend) prototype.send = send;
  }

  function finish() {
    release();
    pending?.removeEventListener('load', onLoad);
    clearTimeout(expiry);
    if (window[slot] === receipt) delete window[slot];
  }

  prototype.open = onOpen;
  prototype.send = onSend;
  window[slot] = receipt;
  expiry = setTimeout(finish, 180000);
  return true;
}
