import type { MailMessage } from './types.js';

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Every value put into an HTML message goes through this: names and addresses come from people. */
export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c);

/** Removes line breaks and control characters, so a value cannot add a header or a line to a message. */
export const oneLine = (value: string): string =>
  Array.from(value)
    .filter((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) !== 0x7f)
    .join('')
    .trim();

/** The last line of every email the hub sends. */
export const SIGNATURE = 'Cross Repo AI Review - Hardi Solutions';

/**
 * Puts the signature at the end of a message, in the text and in the HTML. The mail service does
 * this for every message it sends, so a new kind of email cannot go out without it, and a message
 * that already ends with it is left alone.
 */
export function withSignature(message: MailMessage): MailMessage {
  const text = message.text.trimEnd();
  const html = message.html.trimEnd();
  return {
    ...message,
    text: text.endsWith(SIGNATURE) ? text : `${text}\n\n${SIGNATURE}`,
    html: html.endsWith(`<p>${SIGNATURE}</p>`) ? html : `${html}\n<p>${SIGNATURE}</p>`,
  };
}

/** The message an admin sends to check that email works. It carries no secret. */
export function renderTestMessage(input: {
  to: string;
  hubUrl: string;
  sentBy: string;
}): MailMessage {
  const hub = oneLine(input.hubUrl);
  const by = oneLine(input.sentBy);
  const text = [
    'This is a test message from your Cross-Repo AI Review hub.',
    '',
    'If you can read it, the mail server settings work: the hub will be able to send people their',
    'temporary passwords.',
    '',
    `Sent by ${by} from ${hub}.`,
  ].join('\n');
  const html = [
    '<p>This is a test message from your Cross-Repo AI Review hub.</p>',
    '<p>If you can read it, the mail server settings work: the hub will be able to send people their temporary passwords.</p>',
    `<p>Sent by ${escapeHtml(by)} from ${escapeHtml(hub)}.</p>`,
  ].join('\n');
  return { to: input.to, subject: 'Cross-Repo AI Review: test message', text, html };
}

const dateText = (d: Date): string => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * The message that gives a person their temporary password: when an admin adds them (`welcome`) and
 * when an admin sends a new one (`reset`). It is the only place the password is written out; the
 * caller hands the finished message to the transport and keeps nothing of it.
 */
export function renderCredentialsMessage(input: {
  kind: 'welcome' | 'reset';
  to: string;
  name?: string;
  username: string;
  temporaryPassword: string;
  signInUrl: string;
  expiresAt: Date;
}): MailMessage {
  const greeting = input.name === undefined ? 'Hello,' : `Hello ${oneLine(input.name)},`;
  const username = oneLine(input.username);
  const url = oneLine(input.signInUrl);
  const expires = dateText(input.expiresAt);
  const lead =
    input.kind === 'welcome'
      ? 'An admin has given you access to Cross-Repo AI Review.'
      : 'An admin has sent you a new temporary password for Cross-Repo AI Review.';
  const subject =
    input.kind === 'welcome'
      ? 'Your Cross-Repo AI Review account'
      : 'Your new temporary password for Cross-Repo AI Review';
  const text = [
    greeting,
    '',
    lead,
    '',
    `Sign in at: ${url}`,
    `Username:   ${username}`,
    `Password:   ${input.temporaryPassword}`,
    '',
    `The password works until ${expires}. You will be asked to choose your own password`,
    'as soon as you sign in, and the temporary one stops working then.',
    '',
    'If you did not expect this message, ignore it and tell the admin who manages your team.',
  ].join('\n');
  const html = [
    `<p>${escapeHtml(greeting)}</p>`,
    `<p>${escapeHtml(lead)}</p>`,
    `<p>Sign in at: <a href="${escapeHtml(url)}">${escapeHtml(url)}</a><br>`,
    `Username: <strong>${escapeHtml(username)}</strong><br>`,
    `Password: <code>${escapeHtml(input.temporaryPassword)}</code></p>`,
    `<p>The password works until ${escapeHtml(expires)}. You will be asked to choose your own password as soon as you sign in, and the temporary one stops working then.</p>`,
    '<p>If you did not expect this message, ignore it and tell the admin who manages your team.</p>',
  ].join('\n');
  return { to: input.to, subject, text, html };
}
