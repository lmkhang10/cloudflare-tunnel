export const LEGACY = 'cloudflare-tunnel-kit';
/** The last version under the old name. It has its own number: 0.5.2 was the last release under both names. */
export const FINAL_VERSION = '0.5.3';

/** What the last version under the old name says about itself: its package.json and README. */
export function legacyPackage(manifest) {
  if (manifest.name !== 'cloudflare-tool-kit') throw new Error(`Expected to pack cloudflare-tool-kit, got ${manifest.name}.`);
  return {
    manifest: { ...manifest, name: LEGACY, version: FINAL_VERSION, description: 'Renamed to cloudflare-tool-kit. This package no longer gets updates.' },
    readme: `# Cloudflare Tunnel Kit is now Cloudflare Tool Kit

**This package no longer gets updates.** Development continues in [cloudflare-tool-kit](https://www.npmjs.com/package/cloudflare-tool-kit). To switch:

\`\`\`bash
npm uninstall --global ${LEGACY}
npm install --global cloudflare-tool-kit
cftk daemon restart
\`\`\`

- Your projects, accounts, tokens and tunnels carry over. Running tunnels reconnect after a few seconds.
- The command is now \`cftk\`; \`cftunnel\` and \`cf-tunnel\` keep working.
- If the macOS app does not open after the switch, run \`cftk tray\`.

Documentation: [Cloudflare Tool Kit on GitHub](https://github.com/lmkhang10/cloudflare-tunnel#readme)
`,
  };
}
