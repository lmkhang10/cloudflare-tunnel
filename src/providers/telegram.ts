const API = 'https://api.telegram.org';
const BOT_TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const CHAT_ID = /^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/;

export interface TelegramChat { id: string; title: string; type: string; }

export function validBotToken(token: string): boolean { return BOT_TOKEN.test(token); }
export function validChatId(chatId: string): boolean { return CHAT_ID.test(chatId); }

/**
 * The webhook URL Cloudflare posts alerts to. Cloudflare's payload carries a top-level `text`, and the chat id rides
 * in the query string. The URL contains the bot token, so it is a secret: it goes to Cloudflare and is never stored here.
 */
export function telegramWebhookUrl(botToken: string, chatId: string): string {
  if (!validBotToken(botToken)) throw new Error('That does not look like a Telegram bot token (123456789:ABC...). Get one from @BotFather.');
  if (!validChatId(chatId)) throw new Error('A chat id is a number such as 123456789 or -1001234567890, or a public @channelname.');
  return `${API}/bot${botToken}/sendMessage?chat_id=${encodeURIComponent(chatId)}`;
}

export class TelegramClient {
  private readonly fetch: typeof fetch; private readonly timeoutMs: number;
  constructor(options: { fetch?: typeof fetch; timeoutMs?: number } = {}) { this.fetch = options.fetch ?? fetch; this.timeoutMs = options.timeoutMs ?? 15_000; }

  /** Chats that recently messaged the bot, so setup can offer the chat id instead of asking for it. */
  async recentChats(botToken: string): Promise<TelegramChat[]> {
    if (!validBotToken(botToken)) throw new Error('That does not look like a Telegram bot token (123456789:ABC...). Get one from @BotFather.');
    const body = await this.call(`${API}/bot${botToken}/getUpdates?limit=100`, 'GET');
    const chats = new Map<string, TelegramChat>();
    for (const update of Array.isArray(body.result) ? body.result : []) {
      const chat = (update?.message ?? update?.channel_post ?? update?.my_chat_member)?.chat;
      if (chat?.id === undefined) continue;
      const title = chat.title ?? [chat.first_name, chat.last_name].filter(Boolean).join(' ') ?? chat.username ?? '';
      chats.set(String(chat.id), { id: String(chat.id), title: String(title || chat.username || chat.id), type: String(chat.type ?? '') });
    }
    return [...chats.values()];
  }

  /**
   * Posts a payload shaped like a Cloudflare notification to the exact webhook URL Cloudflare will use, so setup fails
   * here (before anything is created in Cloudflare) if Telegram would not deliver it.
   */
  async sendLikeCloudflare(webhookUrl: string, text: string): Promise<void> {
    await this.call(webhookUrl, 'POST', { name: 'cftunnel', text, data: {}, ts: Math.floor(Date.now() / 1000), alert_type: 'tunnel_health_event' });
  }

  private async call(url: string, method: string, payload?: unknown): Promise<any> {
    let response: Response;
    try { response = await this.fetch(url, { method, headers: payload ? { 'Content-Type': 'application/json' } : undefined, body: payload ? JSON.stringify(payload) : undefined, signal: AbortSignal.timeout(this.timeoutMs) }); }
    catch (error) { throw new Error(`Could not reach Telegram: ${error instanceof Error ? error.message : String(error)}`); }
    const body = await response.json().catch(() => ({})) as { ok?: boolean; description?: string };
    if (response.ok && body.ok) return body;
    const description = body.description ?? `HTTP ${response.status}`;
    if (response.status === 401) throw new Error('Telegram rejected the bot token. Copy it again from @BotFather.');
    if (/chat not found/i.test(description)) throw new Error('Telegram does not know that chat. Send the bot a message first (or add it to the group), then try again.');
    if (/webhook is active/i.test(description)) throw new Error('This bot has its own webhook set, so its chats cannot be listed. Pass the chat id with --chat.');
    throw new Error(`Telegram refused the message: ${description}`);
  }
}
