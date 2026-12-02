// Chrome serializes this function when it injects it into the platform tab.
export async function platformStep(step, value) {
  class PageError extends Error {}

  const create = /^create new secret key$/i;
  const submit = /^create secret key$/i;
  const save = /^save (your|this) (api |secret )?key$/i;
  const target = location.origin === 'https://platform.openai.com' &&
    /^\/api-keys\/?$/.test(location.pathname);
  const controls = 'button, [role="button"], [role="option"]';
  const popupTrigger = '[aria-controls][aria-haspopup], [role="combobox"]';
  const oneDay = /^1\s*day$/i;
  const token = /^sk-[a-z\d_-]{20,}$/i;

  const text = value => (value ?? '').replace(/\s+/g, ' ').trim();
  const visible = element => !!element?.getClientRects().length &&
    getComputedStyle(element).visibility === 'visible';
  const label = element => text(element.getAttribute('aria-label') || element.innerText || element.textContent);
  const enabled = element => visible(element) && !element.matches(':disabled, [aria-disabled="true"]');
  const button = (root, pattern) => Array.from(root.querySelectorAll(controls))
    .find(element => enabled(element) && pattern.test(label(element)));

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

  async function waitFor(read, message, milliseconds = 15000) {
    const deadline = performance.now() + milliseconds;
    do {
      const value = read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (performance.now() < deadline);
    throw new PageError(message);
  }

  function expiration(form) {
    const fieldLabel = Array.from(form.querySelectorAll('label'))
      .find(element => /^expiration$/i.test(label(element)));
    const field = fieldLabel?.control;
    if (field?.matches('select')) return field;
    return field?.closest(popupTrigger) || fieldLabel?.parentElement.querySelector(popupTrigger);
  }

  function expiresAfterOneDay(field) {
    if (field?.matches('select')) return oneDay.test(text(field.selectedOptions[0]?.textContent));
    if (!field) return false;
    const selected = value => oneDay.test(text(value.replace(/\bexpiration\b/gi, '')));
    return selected(label(field)) || selected(field.innerText ?? '');
  }

  async function selectOneDay(form) {
    const field = expiration(form);
    const message = '无法确认有效期为 1 day。';
    if (!enabled(field)) throw new PageError(message);
    if (expiresAfterOneDay(field)) return;

    if (field.matches('select')) {
      const option = Array.from(field.options).find(option => !option.disabled && oneDay.test(text(option.textContent)));
      if (!option) throw new PageError(message);
      field.value = option.value;
      field.dispatchEvent(new Event('input', {bubbles: true}));
      field.dispatchEvent(new Event('change', {bubbles: true}));
    } else {
      if (field.getAttribute('aria-expanded') !== 'true') field.click();
      const option = await waitFor(() => {
        const menu = document.getElementById(field.getAttribute('aria-controls'));
        return visible(menu) && button(menu, oneDay);
      }, message, 5000);
      option.click();
    }
    await waitFor(() => expiresAfterOneDay(expiration(form)), message, 5000);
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

  function readKey() {
    const modal = dialog(save);
    if (modal) return revealedKey(modal);
    const errors = Array.from(document.querySelectorAll('[role="alert"], [data-sonner-toast][data-type="error"]'));
    if (errors.some(element => visible(element) &&
        /error|fail|limit|too many|could not|try again|denied|unable/i.test(label(element)))) {
      throw new PageError('OpenAI 页面返回错误，请检查该页面。');
    }
    return '';
  }

  try {
    if (!target) throw new PageError('请在当前实例登录 OpenAI 并打开 API Keys 页面。');
    if (step === 'prepare') {
      let form = dialog(create);
      if (!form) {
        const open = await waitFor(() => {
          if (dialogs().length) throw new PageError('请先处理 API Keys 页面上已打开的弹窗。');
          return button(document, create);
        }, '找不到创建 Key 入口，请检查登录状态或项目权限。');
        open.click();
        form = await waitFor(() => dialog(create), '创建 Key 表单未打开。');
      }
      await selectOneDay(form);
      await waitFor(() => button(form, submit), '创建按钮不可用，请检查默认项目和表单。');
      return {};
    }

    if (step === 'submit') {
      const form = dialog(create);
      const confirm = form && button(form, submit);
      if (!confirm || !expiresAfterOneDay(expiration(form))) {
        return {error: '表单已变化，请重新确认有效期。', beforeSubmit: true};
      }
      globalThis.antOpenAIKeySubmission = value;
      confirm.click();
    }

    if (step === 'submit' || step === 'read') {
      if (globalThis.antOpenAIKeySubmission !== value) {
        throw new PageError('原提交页面已关闭或刷新，请在 OpenAI 页面确认本次提交结果。');
      }
      return {key: await waitFor(readKey, '尚未读到本次提交的完整 Key，请检查 OpenAI 页面。')};
    }

    if (step === 'close') {
      const modal = dialog(save);
      if (!modal) return {};
      if (revealedKey(modal) !== value) throw new PageError('当前弹窗与已保存的 Key 不一致。');
      const done = button(modal, /^(?:done|close)$/i);
      if (!done) throw new PageError('Key 已保存，请手动关闭 OpenAI 页面上的弹窗。');
      done.click();
      await waitFor(() => !visible(modal), 'Key 已保存，请手动关闭 OpenAI 页面上的弹窗。');
      return {};
    }

    throw new PageError('无法执行当前步骤。');
  } catch (error) {
    return {error: error instanceof PageError ? error.message : '无法操作 OpenAI 页面，请检查该页面。'};
  }
}
