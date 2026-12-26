import { setTimeout as delay } from 'node:timers/promises';

import { currentMuseUi } from './muse-ui.mjs';
import { runAccessibilityHelper } from './accessibility.mjs';

const SNAPSHOT_ARGS = ['20', '10000'];

function failed(data, fallback) {
  if (data?.ok) {
    return null;
  }
  const error = new Error(data?.error?.message ?? fallback);
  error.code = data?.error?.code ?? 'muse_action_failed';
  return error;
}

async function snapshot(helper) {
  const data = await helper('snapshot', SNAPSHOT_ARGS);
  const error = failed(data, 'Muse snapshot failed.');
  if (error) throw error;
  return currentMuseUi(data.snapshot);
}

function findLabel(node, suffix) {
  if (!node) return null;
  for (const value of [node.title, node.description]) {
    if (typeof value === 'string' && value.endsWith(suffix)) return value;
  }
  for (const child of node.children ?? []) {
    const match = findLabel(child, suffix);
    if (match) return match;
  }
  return null;
}

const COMPOSER_LABELS = ['메시지 보내기', 'Send a message', 'Send message', 'Message'];
const SEND_LABELS = ['보내기', '전송', 'Send', 'Send message'];
const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

function sameText(shown, sent) {
  const a = squash(shown);
  const b = squash(sent);
  return a === b || (b.length >= 40 && a.slice(0, 40) === b.slice(0, 40));
}

function findNode(node, test) {
  if (!node) return null;
  if (test(node)) return node;
  for (const child of node.children ?? []) {
    const match = findNode(child, test);
    if (match) return match;
  }
  return null;
}

const isComposer = (node) => node.role === 'AXTextArea' && typeof node.title === 'string' &&
  (COMPOSER_LABELS.includes(node.title) || node.title.startsWith('Message in ') || node.title.endsWith('메시지 보내기'));
const isSendButton = (node) => node.role === 'AXButton' && node.enabled !== false &&
  [node.title, node.description].some((label) => SEND_LABELS.includes(label));

// Sets the composer through AXValue and presses the send button, so Muse does not have
// to be the frontmost app. The upstream 'submit' path activates Muse, clicks and types,
// which fails ("Could not type in the focused Muse composer") whenever another app has focus.
async function submitWithoutFocus(text, helper) {
  let data = await helper('snapshot', SNAPSHOT_ARGS);
  let error = failed(data, 'Muse snapshot failed.');
  if (error) throw error;
  const composer = findNode(data.snapshot, isComposer);
  if (!composer) {
    const dialog = findNode(data.snapshot, (node) => node.subrole === 'AXApplicationDialog');
    if (dialog) {
      const name = dialog.title || dialog.description || 'dialog';
      throw Object.assign(new Error(`A Muse dialog is open (${name}). Close it first. Nothing sent.`), { code: 'muse_dialog_open' });
    }
    throw Object.assign(new Error('Muse composer was not found in the window.'), { code: 'composer_not_found' });
  }
  if ((composer.value ?? '') !== '') {
    throw Object.assign(new Error('Existing draft or unreadable composer. Nothing sent.'), { code: 'composer_not_empty' });
  }
  data = await helper('set-value', [composer.title], { input: text });
  error = failed(data, 'Muse composer did not accept the message.');
  if (error) throw error;

  let sendLabel = null;
  for (let attempt = 0; attempt < 16 && !sendLabel; attempt += 1) {
    await delay(attempt === 0 ? 0 : 150);
    data = await helper('snapshot', SNAPSHOT_ARGS);
    if (!data?.ok) continue;
    const filled = findNode(data.snapshot, isComposer);
    if (!filled || !sameText(filled.value, text)) continue;
    const button = findNode(data.snapshot, isSendButton);
    sendLabel = button ? [button.title, button.description].find((label) => SEND_LABELS.includes(label)) : null;
  }
  if (!sendLabel) {
    throw Object.assign(new Error('Muse send button did not appear. The text may be left as a draft in the composer.'), {
      code: 'send_button_not_found',
    });
  }
  data = await helper('press', [sendLabel]);
  error = failed(data, 'Muse send button could not be pressed.');
  if (error) throw error;
}

export async function sendCurrentMuseMessage(message, {
  helper = runAccessibilityHelper,
  attempts = 12,
  intervalMs = 250,
} = {}) {
  const text = message.trim();
  if (!text) throw Object.assign(new Error('Message must not be empty.'), { code: 'missing_input' });

  const before = await snapshot(helper);
  await submitWithoutFocus(text, helper);

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const current = await snapshot(helper);
    const userIndex = current.messages.findLastIndex((item) => item.role === 'user' && sameText(item.content, text));
    if (userIndex >= 0 && current.messages.length > before.messages.length) {
      return { ok: true, accepted: true, agent: current.agent, message: current.messages[userIndex] };
    }
    if (attempt + 1 < attempts) await delay(intervalMs);
  }
  throw Object.assign(new Error('Muse did not show the submitted message before verification timed out.'), {
    code: 'message_not_confirmed',
  });
}

export async function waitForMuseResponse({
  helper = runAccessibilityHelper,
  timeoutMs = 120_000,
  intervalMs = 1_000,
  stableMs = 4_000,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let latest = await snapshot(helper);
  let seen = null;
  let seenAt = 0;
  const userIndex = latest.messages.findLastIndex((item) => item.role === 'user');
  if (userIndex < 0) {
    throw Object.assign(new Error('No visible user message is available to wait on.'), { code: 'user_message_not_found' });
  }

  while (true) {
    const response = latest.messages.slice(userIndex + 1).findLast((item) => item.role === 'assistant');
    // Muse 20.1 has no reliable "generating" control, so a response only counts as
    // finished once its text has stopped changing for stableMs.
    if (response && latest.status !== 'running') {
      if (seen !== response.content) {
        seen = response.content;
        seenAt = Date.now();
      }
      if (Date.now() - seenAt >= stableMs) {
        return { ok: true, completed: true, agent: latest.agent, response };
      }
    } else {
      seen = null;
    }
    if (Date.now() >= deadline) {
      return { ok: true, completed: false, agent: latest.agent, response: null };
    }
    await delay(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
    latest = await snapshot(helper);
  }
}

export async function openNewMuseSideChat({ helper = runAccessibilityHelper } = {}) {
  let data = await helper('snapshot', SNAPSHOT_ARGS);
  let error = failed(data, 'Muse snapshot failed.');
  if (error) throw error;

  const newChatButton = (node) => {
    if (!node) return null;
    if (node.role === 'AXButton') {
      return [node.title, node.description].find(label => ['New side chat', '새로운 사이드 채팅'].includes(label)) ?? null;
    }
    for (const child of node.children ?? []) {
      const label = newChatButton(child);
      if (label) return label;
    }
    return null;
  };
  let createLabel = newChatButton(data.snapshot);
  if (!createLabel) {
    const chatsLabel = findLabel(data.snapshot, 'Open chat and side chats');
    if (!chatsLabel) {
      throw Object.assign(new Error('Muse Chats control was not found.'), { code: 'chats_control_not_found' });
    }
    data = await helper('press', [chatsLabel]);
    error = failed(data, 'Muse chat panel could not be opened.');
    if (error) throw error;
    await delay(300);
    data = await helper('snapshot', SNAPSHOT_ARGS);
    createLabel = newChatButton(data.snapshot);
    if (!createLabel) throw new Error('New side chat button not found.');
  }
  data = await helper('press', [createLabel]);
  error = failed(data, 'Muse could not create a side chat.');
  if (error) throw error;
  if (createLabel === '새로운 사이드 채팅') {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await delay(250);
      const fresh = await helper('snapshot', SNAPSHOT_ARGS);
      if (!fresh.ok || fresh.truncated) continue;
      const ready = (node) => node?.role === 'AXTextArea' && node.title === '메시지 보내기' && node.value === '' ||
        node?.children?.some(ready);
      if (ready(fresh.snapshot) && currentMuseUi(fresh.snapshot).messages.length === 0) {
        return { ok: true, created: true };
      }
    }
    throw new Error('New Muse conversation not confirmed. Nothing sent.');
  }
  return { ok: true, created: true };
}
