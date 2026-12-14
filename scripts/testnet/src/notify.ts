/**
 * Where the monitor's notifications go besides stdout, the JSONL log and a
 * Slack/Discord webhook: Telegram (a message to a chat) and PagerDuty (an
 * incident that pages whoever is on call and resolves itself).
 *
 * Builders are pure and return the HTTP requests, so they are tested without a
 * network. Secrets come from the environment only (never a flag, which would
 * show in a process list) and are never printed.
 *
 *   AEGIS_MONITOR_TELEGRAM_TOKEN, AEGIS_MONITOR_TELEGRAM_CHAT
 *   AEGIS_MONITOR_PAGERDUTY_KEY   (an Events API v2 integration/routing key)
 */
import type { Notification } from './monitor-core.ts';
import { formatNotification } from './monitor-core.ts';

export interface HttpRequest {
  url: string;
  body: string;
}

export const TELEGRAM_LIMIT = 4_000;
export const PAGERDUTY_URL = 'https://events.pagerduty.com/v2/enqueue';

export function validTelegramToken(t: string): boolean {
  return /^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(t);
}

export function validTelegramChat(c: string): boolean {
  return /^(-?\d{3,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/.test(c);
}

/** One message per call, cut at the Telegram limit with a pointer to the log. */
export function telegramRequest(token: string, chat: string, notifications: Notification[]): HttpRequest {
  const text = `AegisFi monitor\n${notifications.map(formatNotification).join('\n')}`;
  const short = text.length > TELEGRAM_LIMIT ? `${text.slice(0, TELEGRAM_LIMIT)}\n… (${notifications.length} notifications, see the log)` : text;
  return { url: `https://api.telegram.org/bot${token}/sendMessage`, body: JSON.stringify({ chat_id: chat, text: short, disable_web_page_preview: true }) };
}

/** The same finding keeps one incident: the dedup key is the finding's code and subject. */
export function pagerDutyDedupKey(n: Pick<Notification, 'code' | 'subject'>): string {
  return `aegisfi:${n.code}:${n.subject}`;
}

/**
 * Alerts page; a resolved finding resolves its incident; warnings and info do
 * not page anyone (they stay in the log, the webhook and Telegram).
 */
export function pagerDutyRequests(routingKey: string, notifications: Notification[]): HttpRequest[] {
  const out: HttpRequest[] = [];
  for (const n of notifications) {
    if (n.kind === 'resolved') {
      out.push({ url: PAGERDUTY_URL, body: JSON.stringify({ routing_key: routingKey, event_action: 'resolve', dedup_key: pagerDutyDedupKey(n) }) });
    } else if (n.severity === 'alert') {
      out.push({
        url: PAGERDUTY_URL,
        body: JSON.stringify({
          routing_key: routingKey,
          event_action: 'trigger',
          dedup_key: pagerDutyDedupKey(n),
          payload: { summary: `${n.code} (${n.subject}): ${n.message}`.slice(0, 1_000), source: 'aegisfi-monitor', severity: 'critical', timestamp: n.at, custom_details: { code: n.code, subject: n.subject, kind: n.kind, ledger: n.ledger } },
        }),
      });
    }
  }
  return out;
}

async function post(req: HttpRequest, fetchFn: typeof fetch): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await fetchFn(req.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: req.body, signal: AbortSignal.timeout(10_000) });
      if (r.ok) return;
      if (attempt === 2) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (attempt === 2) throw e instanceof Error ? new Error(e.message.replaceAll(/bot\d+:[\w-]+/g, 'bot<token>')) : e;
    }
  }
}

export interface Sink {
  name: string;
  send(notifications: Notification[], fetchFn?: typeof fetch): Promise<void>;
}

export function telegramSink(token: string, chat: string): Sink {
  return { name: 'telegram', send: (n, f = fetch) => (n.length === 0 ? Promise.resolve() : post(telegramRequest(token, chat, n), f)) };
}

export function pagerDutySink(routingKey: string): Sink {
  return {
    name: 'pagerduty',
    async send(n, f = fetch) {
      for (const req of pagerDutyRequests(routingKey, n)) await post(req, f);
    },
  };
}

/** The sinks the environment configures; an invalid value is an error, not a silent skip. */
export function sinksFromEnv(env: Record<string, string | undefined>): Sink[] {
  const sinks: Sink[] = [];
  const token = env['AEGIS_MONITOR_TELEGRAM_TOKEN'] ?? '';
  const chat = env['AEGIS_MONITOR_TELEGRAM_CHAT'] ?? '';
  if (token !== '' || chat !== '') {
    if (!validTelegramToken(token) || !validTelegramChat(chat)) throw new Error('AEGIS_MONITOR_TELEGRAM_TOKEN and AEGIS_MONITOR_TELEGRAM_CHAT must both be set and valid (chat: a number or @channel)');
    sinks.push(telegramSink(token, chat));
  }
  const key = env['AEGIS_MONITOR_PAGERDUTY_KEY'] ?? '';
  if (key !== '') {
    if (!/^[A-Za-z0-9]{32}$/.test(key)) throw new Error('AEGIS_MONITOR_PAGERDUTY_KEY must be a 32-character Events API v2 integration key');
    sinks.push(pagerDutySink(key));
  }
  return sinks;
}
