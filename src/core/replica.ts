import { namedTunnelConfig } from '../core/named-workflow.js';
import type { OriginOptions } from './origin-options.js';

/**
 * Files that run a second connector ("replica") for a custom-domain tunnel on another machine, so the hostname
 * stays up while this computer sleeps. Cloudflare spreads requests over every connector of a tunnel, so the
 * replica must reach a working copy of the app: the same app on that machine, or a server that stays on.
 */
export interface ReplicaInput { name: string; uuid: string; hostname: string; origin: string; originOptions?: OriginOptions; cloudflaredVersion?: string; }

export function replicaSlug(name: string): string { return name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'tunnel'; }

/** Where the files live on the other machine: Docker mounts the folder here, and systemd reads it in place. */
export function replicaDir(name: string): string { return `/etc/cloudflared/${replicaSlug(name)}`; }

export function replicaFiles(input: ReplicaInput): Record<string, string> {
  const slug = replicaSlug(input.name); const dir = replicaDir(input.name);
  const image = `cloudflare/cloudflared:${input.cloudflaredVersion && /^\d{4}\.\d+\.\d+$/.test(input.cloudflaredVersion) ? input.cloudflaredVersion : 'latest'}`;
  const config = `# Replica connector for ${input.hostname}, made by cftunnel. Requests go to whichever connector is up.\n`
    + namedTunnelConfig({ uuid: input.uuid, credentialsPath: `${dir}/credentials.json`, hostname: input.hostname, localUrl: input.origin, origin: input.originOptions })
    + 'no-autoupdate: true\n';
  const compose = `# docker compose up -d   (in this folder)\n# Host networking lets ${input.origin} mean this machine. On Docker Desktop, use http://host.docker.internal:PORT in config.yml instead.\nservices:\n  cloudflared-${slug}:\n    image: ${image}\n    command: tunnel --config ${dir}/config.yml run\n    network_mode: host\n    restart: unless-stopped\n    # The image runs as user 65532; give it the credentials: sudo chown 65532 credentials.json\n    volumes:\n      - ./config.yml:${dir}/config.yml:ro\n      - ./credentials.json:${dir}/credentials.json:ro\n`;
  const unit = `# sudo cp -r . ${dir} && sudo cp cloudflared-${slug}.service /etc/systemd/system/ && sudo systemctl enable --now cloudflared-${slug}\n[Unit]\nDescription=cloudflared replica for ${input.hostname}\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nExecStart=/usr/bin/env cloudflared tunnel --config ${dir}/config.yml run\nRestart=on-failure\nRestartSec=5s\n\n[Install]\nWantedBy=multi-user.target\n`;
  const readme = `Replica connector for ${input.hostname}
=============================================

Run this on a second machine that stays on (a server, a NAS, a Raspberry Pi). Cloudflare then sends
${input.hostname} to whichever connector is up, so the site keeps working while this computer sleeps.

Requests go to ${input.origin} on that machine. The app must run there too (or change "service" in
config.yml to a server that machine can reach). If it cannot answer, visitors routed through the
replica get an error even while this computer is fine.

credentials.json lets anyone run this tunnel. Copy the folder over SSH or a USB stick, never through
chat or a git repository. If it leaks, delete and recreate the tunnel.

Docker:   docker compose up -d
systemd:  see the first line of cloudflared-${slug}.service
Check:    cftunnel connectors ${input.name}   (on this computer: lists both connectors)
Remove:   docker compose down   or   sudo systemctl disable --now cloudflared-${slug}
`;
  return { 'config.yml': config, 'compose.yaml': compose, [`cloudflared-${slug}.service`]: unit, 'README.txt': readme };
}
