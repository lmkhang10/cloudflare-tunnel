import { runCommand, type CommandResult } from './command-runner.js';

export interface DnsFlushResult { flushed: true; detail: string; }

const MACOS_FLUSH = ['/usr/bin/dscacheutil -flushcache', '/usr/bin/killall -HUP mDNSResponder'];

/** The command a person can run themselves when the app cannot clear the cache for them. */
export function manualFlushCommand(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return MACOS_FLUSH.map(command => `sudo ${command}`).join(' && ');
  if (platform === 'win32') return 'ipconfig /flushdns';
  return 'sudo resolvectl flush-caches';
}

/**
 * Clears the operating system's DNS cache. On macOS this needs an administrator, so macOS shows its own
 * password dialog; the password never passes through this app.
 */
export async function flushDnsCache(options: { platform?: NodeJS.Platform; run?: (executable: string, args: string[]) => Promise<CommandResult> } = {}): Promise<DnsFlushResult> {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? ((executable, args) => runCommand({ executable, args, timeoutMs: 120_000 }));
  const manual = manualFlushCommand(platform);
  let result: CommandResult;
  if (platform === 'darwin') result = await run('/usr/bin/osascript', ['-e', `do shell script ${JSON.stringify(MACOS_FLUSH.join(' && '))} with prompt "Cloudflare Tunnel Kit wants to clear the DNS cache." with administrator privileges`]);
  else if (platform === 'win32') result = await run('ipconfig', ['/flushdns']);
  else throw Object.assign(new Error(`Clearing the DNS cache from the app is not supported on this system. Run: ${manual}`), { code: 'DNS_FLUSH_UNSUPPORTED', command: manual });
  if (result.exitCode === 0) return { flushed: true, detail: 'The DNS cache was cleared.' };
  // osascript reports a cancelled password dialog as error -128.
  if (/-128/.test(result.stderr)) throw Object.assign(new Error('Clearing the DNS cache was cancelled.'), { code: 'DNS_FLUSH_CANCELLED', command: manual });
  throw Object.assign(new Error(`Could not clear the DNS cache. Run it in a terminal instead: ${manual}`), { code: 'DNS_FLUSH_FAILED', command: manual });
}
