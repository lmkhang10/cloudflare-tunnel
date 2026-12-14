import type { StateStore } from '../persistence/store.js';
import type { AccountService } from './accounts.js';
import { CloudflareAlertsClient } from '../providers/cloudflare-alerts.js';
import { TelegramClient, telegramWebhookUrl, validChatId, type TelegramChat } from '../providers/telegram.js';

export interface AlertsStatus {
  accountId: string; label: string; enabled: boolean; channel?: 'telegram'; chat?: string; createdAt?: string;
  /** From Cloudflare, when it could be read. */
  remote?: { policyFound: boolean; lastSuccess?: string; lastFailure?: string }; remoteError?: string;
}

type ClientFactory = (token: string, accountTag: string) => CloudflareAlertsClient;

/**
 * Tunnel health alerts sent by Cloudflare itself, so they arrive even when this computer is asleep or offline.
 * Delivery goes to Telegram through a Cloudflare webhook destination whose URL carries the bot token.
 */
export class AlertsManager {
  private readonly store: StateStore; private readonly accounts: AccountService; private readonly clientFor: ClientFactory;
  private readonly telegram: TelegramClient; private readonly resolveAccountId: (accountId?: string) => string;

  constructor(options: { store: StateStore; accounts: AccountService; resolveAccountId: (accountId?: string) => string; clientFor?: ClientFactory; telegram?: TelegramClient }) {
    this.store = options.store; this.accounts = options.accounts; this.resolveAccountId = options.resolveAccountId;
    this.clientFor = options.clientFor ?? ((token, accountTag) => new CloudflareAlertsClient({ token, accountTag }));
    this.telegram = options.telegram ?? new TelegramClient();
  }

  /** Whether a token can manage notifications in the account: undefined when it can, else the reason. */
  async checkToken(accountId: string, token: string): Promise<string | undefined> {
    const account = this.store.getAccount(accountId);
    if (!account.accountTag) throw new Error(`${account.label} has no Cloudflare account id in its certificate. Sign in to it again first.`);
    try { await this.clientFor(token.trim(), account.accountTag).verify(); return undefined; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  }

  /** Chats that messaged the bot recently, for picking the chat id during setup. */
  recentChats(botToken: string): Promise<TelegramChat[]> { return this.telegram.recentChats(botToken.trim()); }

  /**
   * Sends a test through the exact URL Cloudflare will use, then creates the webhook destination and the
   * Tunnel Health Alert. Replaces alerts this app set up earlier for the account. Nothing secret is stored.
   */
  async setupTelegram(accountId: string | undefined, input: { botToken: string; chatId: string }): Promise<AlertsStatus> {
    const { account, client } = this.context(accountId);
    const chatId = input.chatId.trim(); const url = telegramWebhookUrl(input.botToken.trim(), chatId);
    await this.telegram.sendLikeCloudflare(url, `cftunnel: Cloudflare Tunnel health alerts for ${account.label} will arrive in this chat.`);
    if (account.alerts) await this.remove(client, account.alerts);
    const destinationId = await client.createWebhook(`cftunnel Telegram (${account.label})`.slice(0, 100), url);
    let policyId: string;
    try { policyId = await client.createTunnelHealthPolicy(`cftunnel: tunnel health → Telegram`, destinationId); }
    catch (error) { await client.deleteWebhook(destinationId).catch(() => undefined); throw error; }
    this.store.setAccountAlerts(account.id, { channel: 'telegram', destinationId, policyId, chatId, createdAt: new Date().toISOString() });
    return this.localStatus(account.id);
  }

  /** Local state, plus whether Cloudflare still has the alert and when it last delivered, when `remote` is set. */
  async status(accountId?: string, options: { remote?: boolean } = {}): Promise<AlertsStatus> {
    const status = this.localStatus(this.resolveAccountId(accountId));
    const alerts = this.store.getAccount(status.accountId).alerts;
    if (!alerts || !options.remote) return status;
    try {
      const { client } = this.context(status.accountId);
      const [policyFound, webhook] = await Promise.all([client.policyExists(alerts.policyId), client.getWebhook(alerts.destinationId)]);
      return { ...status, remote: { policyFound: policyFound && Boolean(webhook), lastSuccess: webhook?.lastSuccess, lastFailure: webhook?.lastFailure } };
    } catch (error) { return { ...status, remoteError: error instanceof Error ? error.message : String(error) }; }
  }

  async disable(accountId?: string): Promise<AlertsStatus & { removed: boolean }> {
    const id = this.resolveAccountId(accountId); const alerts = this.store.getAccount(id).alerts;
    if (!alerts) return { ...this.localStatus(id), removed: false };
    const { client } = this.context(id);
    await this.remove(client, alerts);
    this.store.setAccountAlerts(id, undefined);
    return { ...this.localStatus(id), removed: true };
  }

  private async remove(client: CloudflareAlertsClient, alerts: { policyId: string; destinationId: string }): Promise<void> {
    await client.deletePolicy(alerts.policyId);
    await client.deleteWebhook(alerts.destinationId);
  }

  private localStatus(accountId: string): AlertsStatus {
    const account = this.store.getAccount(accountId); const alerts = account.alerts;
    return { accountId: account.id, label: account.label, enabled: Boolean(alerts), channel: alerts?.channel, chat: alerts ? maskChat(alerts.chatId) : undefined, createdAt: alerts?.createdAt };
  }

  private context(accountId?: string) {
    const account = this.store.getAccount(this.resolveAccountId(accountId));
    if (!account.accountTag) throw new Error(`${account.label} has no Cloudflare account id in its certificate. Sign in to it again first.`);
    const token = this.accounts.accessToken(account.id);
    if (!token) throw new Error(`Alerts need an API token for ${account.label} with the account permission Notifications → Edit. Run \`cftunnel account token set ${account.id}\`.`);
    return { account, client: this.clientFor(token, account.accountTag) };
  }
}

/** Shows enough of the chat id to recognize it. */
export function maskChat(chatId: string): string {
  if (!validChatId(chatId) || chatId.startsWith('@')) return chatId;
  return chatId.length <= 4 ? chatId : `…${chatId.slice(-4)}`;
}
