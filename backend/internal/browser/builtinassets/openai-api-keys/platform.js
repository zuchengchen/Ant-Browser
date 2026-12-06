// Chrome serializes this function when it injects it into the platform tab.
export async function platformStep(step, value) {
  class PageError extends Error {
    constructor(message, recovery = {}) {
      super(message);
      this.recovery = recovery;
    }
  }

  const create = /^create new secret key$/i;
  const submit = /^create secret key$/i;
  const save = /^save (your|this) (api |secret )?key$/i;
  const target = location.origin === 'https://platform.openai.com' &&
    /^\/api-keys\/?$/.test(location.pathname);
  const controls = 'button, [role="button"], [role="option"]';
  const popupTrigger = '[aria-controls][aria-haspopup], [role="combobox"]';
  const requiredExpiration = /^7\s*days$/i;
  const token = /^sk-[a-z\d_-]{20,}$/i;
  const alertSelector = '[role="alert"], [data-sonner-toast][data-type="error"]';
  const throttled = /\b(?:rate[- ]limited|rate[- ]limits? (?:exceeded|reached)|too many requests)\b/i;
  const rejectedKey = /\b(?:(?:could not|failed to|unable to|cannot) create(?: \w+){0,3} (?:api|secret) key|(?:api|secret) key creation failed)\b/i;
  const restrictions = [
    /\b(?:unauthorized|forbidden|access denied|not (?:authorized|allowed)|sign in|log in|session expired)\b/i,
    /\b(?:permission denied|(?:missing|insufficient|do not have|don't have|lack) (?:the )?(?:required )?permissions?)\b/i,
    /\b(?:quota|(?:api|secret) keys? limit|maximum (?:number of )?(?:(?:api|secret) )?keys)\b/i,
    /\b(?:(?:project|organization) (?:is )?(?:invalid|disabled|unavailable)|(?:invalid|unsupported) expiration)\b/i,
  ];

  const text = value => (value ?? '').replace(/\s+/g, ' ').trim();
  const visible = element => !!element?.getClientRects().length &&
    getComputedStyle(element).visibility === 'visible';
  const label = element => text(element.getAttribute('aria-label') || element.innerText || element.textContent);
  const enabled = element => visible(element) && !element.matches(':disabled, [aria-disabled="true"]');
  const button = (root, pattern) => Array.from(root.querySelectorAll(controls))
    .find(element => enabled(element) && pattern.test(label(element)));
  const alerts = () => Array.from(document.querySelectorAll(alertSelector));
  const isBlocked = message => restrictions.some(pattern => pattern.test(message));
  const blockedError = () => new PageError('OpenAI 暂不能创建 Key，请检查登录状态、项目权限、有效期或额度。');

  function dialogs() {
    return Array.from(document.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]'))
      .filter(visible);
  }

  function dialog(pattern) {
    return dialogs().find(element => {
      const heading = document.getElementById(element.getAttribute('aria-labelledby')) ||
        element.querySelector('h1, h2, h3, [role="heading"]');
      return pattern.test(heading ? label(heading) : label(element));
    });
  }

  function pointerEvent(element, type) {
    const {left, top, width, height} = element.getBoundingClientRect();
    element.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerType: 'mouse', isPrimary: true,
      pointerId: 1, button: 0, buttons: type === 'pointerdown' ? 1 : 0,
      clientX: left + width / 2, clientY: top + height / 2,
    }));
  }

  async function openPopup(trigger) {
    if (trigger.getAttribute('aria-expanded') === 'true') return;
    const settle = () => new Promise(resolve => setTimeout(resolve, 100));
    pointerEvent(trigger, 'pointerdown');
    await settle();
    if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
    await settle();
    if (trigger.getAttribute('aria-expanded') === 'true') return;
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', {
      key: ' ', code: 'Space', bubbles: true, cancelable: true,
    }));
  }

  async function waitFor(read, message, milliseconds = 15000, recovery) {
    const deadline = performance.now() + milliseconds;
    for (;;) {
      const value = read();
      if (value) return value;
      if (performance.now() >= deadline) throw new PageError(message, recovery);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  function expiration(form) {
    const fieldLabel = Array.from(form.querySelectorAll('label'))
      .find(element => /^expiration$/i.test(label(element)));
    const field = fieldLabel?.control;
    if (field?.matches('select')) return field;
    return field?.closest(popupTrigger) || fieldLabel?.parentElement.querySelector(popupTrigger);
  }

  function hasRequiredExpiration(field) {
    if (field?.matches('select')) return requiredExpiration.test(text(field.selectedOptions[0]?.textContent));
    if (!field) return false;
    const selected = value => requiredExpiration.test(text(value.replace(/\bexpiration\b/gi, '')));
    return selected(label(field)) || selected(field.innerText ?? '');
  }

  async function selectExpiration(form) {
    const message = '无法确认有效期为 7 天。';
    const field = await waitFor(() => {
      const current = expiration(form);
      return enabled(current) && current;
    }, message, 5000, {retry: 'safe'});
    if (hasRequiredExpiration(field)) return;

    if (field.matches('select')) {
      const option = Array.from(field.options)
        .find(option => !option.disabled && requiredExpiration.test(text(option.textContent)));
      if (!option) throw new PageError(message);
      field.value = option.value;
      field.dispatchEvent(new Event('input', {bubbles: true}));
      field.dispatchEvent(new Event('change', {bubbles: true}));
    } else {
      await openPopup(field);
      const option = await waitFor(() => {
        if (field.getAttribute('aria-expanded') !== 'true') return;
        const menu = document.getElementById(field.getAttribute('aria-controls'));
        return visible(menu) && button(menu, requiredExpiration);
      }, message, 5000, {retry: 'safe'});
      pointerEvent(option, 'pointerup');
      await new Promise(resolve => setTimeout(resolve, 100));
      if (field.getAttribute('aria-expanded') === 'true' && option.isConnected) option.click();
    }
    await waitFor(() => hasRequiredExpiration(expiration(form)), message, 5000, {retry: 'safe'});
  }

  function revealedKey(modal) {
    const matches = new Set();
    const add = value => {
      const candidate = value?.trim();
      if (candidate && token.test(candidate)) matches.add(candidate);
    };
    for (const field of modal.querySelectorAll('input, textarea, code, pre')) {
      if (visible(field)) add(field.value ?? field.textContent);
    }
    const walker = document.createTreeWalker(modal, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (visible(walker.currentNode.parentElement)) add(walker.currentNode.textContent);
    }
    return matches.size === 1 ? Array.from(matches)[0] : '';
  }

  function readKey(submission) {
    if (submission.key) return submission.key;
    const modal = dialog(save);
    if (modal) {
      const key = revealedKey(modal);
      if (key && typeof submission === 'object') submission.key = key;
      return key;
    }
    if (!submission.alerts) return '';
    for (const element of alerts().filter(visible)) {
      const message = label(element);
      if (submission.alerts.has(message.toLowerCase())) continue;
      if (isBlocked(message)) throw blockedError();
      // A rate-limit notice may also come from another request on the page.
      if (throttled.test(message) &&
          ((visible(submission.form) && submission.form.contains(element)) || rejectedKey.test(message))) {
        throw new PageError('OpenAI 暂时限制请求频率。', {retry: 'safe', reload: true});
      }
    }
    return '';
  }

  const submission = globalThis.antOpenAIKeySubmission;
  const matchesSubmission = () => typeof value === 'string' &&
    globalThis.antOpenAIKeySubmission === submission && (submission === value || submission?.id === value);
  const unknownResult = () => new PageError('原提交页面已关闭或刷新，请在 OpenAI 页面确认本次提交结果。');
  let beforeSubmit = false;
  try {
    if (!target) throw new PageError('请在当前实例登录 OpenAI 并打开 API Keys 页面。');
    if (step === 'prepare') {
      if (dialog(save)) throw new PageError('请先处理 API Keys 页面上待保存的 Key。');
      const checkAvailability = () => {
        if (alerts().some(element => visible(element) && isBlocked(label(element)))) throw blockedError();
      };
      checkAvailability();
      let form = dialog(create);
      if (!form) {
        const missingEntry = '找不到创建 Key 入口，请检查登录状态或项目权限。';
        const open = await waitFor(() => {
          checkAvailability();
          if (dialogs().length) throw new PageError('请先处理 API Keys 页面上已打开的弹窗。');
          return button(document, create) || button(document, /^api key actions$/i);
        }, missingEntry, 15000, {retry: 'safe'});
        if (open.matches('[aria-haspopup="menu"]')) {
          await openPopup(open);
          const item = await waitFor(() => {
            checkAvailability();
            const menu = document.getElementById(open.getAttribute('aria-controls'));
            const scope = visible(menu) ? menu : document;
            return Array.from(scope.querySelectorAll('[role="menuitem"]'))
              .find(element => enabled(element) && create.test(label(element)));
          }, missingEntry, 15000, {retry: 'safe'});
          item.click();
        } else {
          open.click();
        }
        form = await waitFor(() => {
          checkAvailability();
          return dialog(create);
        }, '创建 Key 表单未打开。', 15000, {retry: 'safe'});
      }
      await selectExpiration(form);
      await waitFor(() => {
        checkAvailability();
        return button(form, submit);
      }, '创建按钮暂不可用，请检查默认项目和表单。', 15000, {retry: 'safe'});
      if (typeof value === 'string' && value) {
        globalThis.antOpenAIKeySubmission = {id: value, submitted: false};
      }
      return {};
    }

    if (step === 'submit' || step === 'read') {
      if (!matchesSubmission()) throw unknownResult();
      if (submission.failure) return submission.failure;
      if (submission.submitted === false) {
        beforeSubmit = true;
        if (step === 'read') throw new PageError('表单尚未提交。', {retry: 'safe'});
        if (dialog(save)) throw new PageError('请先处理 API Keys 页面上待保存的 Key。');
        const form = dialog(create);
        if (!form) throw new PageError('创建 Key 表单已关闭。', {retry: 'safe'});
        const confirm = button(form, submit);
        if (!confirm || !hasRequiredExpiration(expiration(form))) {
          throw new PageError('表单已变化，请检查默认项目并确认有效期为 7 天。');
        }
        submission.form = form;
        submission.alerts = new Set(alerts().map(element => label(element).toLowerCase()));
        submission.submitted = true;
        beforeSubmit = false;
        confirm.click();
      }
      return {key: await waitFor(
        () => {
          if (!matchesSubmission()) throw unknownResult();
          return readKey(submission);
        },
        '尚未读到本次提交的完整 Key。',
        15000, {retry: 'read'},
      )};
    }

    if (step === 'close') {
      const modal = dialog(save);
      if (!modal) return {};
      if (revealedKey(modal) !== value) throw new PageError('当前弹窗与已保存的 Key 不一致。');
      const done = button(modal, /^(?:done|close)$/i);
      const closing = 'Key 已保存，OpenAI 页面上的弹窗尚未关闭。';
      if (!done) throw new PageError(closing, {retry: 'safe'});
      done.click();
      await waitFor(() => !visible(modal), closing, 15000, {retry: 'safe'});
      if (submission?.key === value) delete submission.key;
      return {};
    }

    throw new PageError('无法执行当前步骤。');
  } catch (error) {
    const failure = error instanceof PageError
      ? {error: error.message, ...error.recovery}
      : {error: '无法操作 OpenAI 页面，请检查该页面。'};
    if (beforeSubmit) failure.beforeSubmit = true;
    // Preserve proof that no key was created until the worker clears pending.
    if ((beforeSubmit || failure.reload) && matchesSubmission() && typeof submission === 'object') {
      submission.failure = failure;
    }
    return failure;
  }
}
