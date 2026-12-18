import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ebay, consentUrl, loadEbayConfig } from './ebay.mjs';

const path = resolve(process.env.SHELFLINE_EBAY_CONFIG || fileURLToPath(new URL('ebay.local.json', import.meta.url)));
const command = process.argv[2];

try {
  const config = await loadEbayConfig(path);
  if (!config) throw new Error('Copy ebay.example.json to ebay.local.json and enter the eBay developer settings.');
  const ebay = new Ebay(config);
  if (command === 'authorize') {
    const state = randomBytes(24).toString('hex');
    console.log('Open this eBay sign-in link in your browser:\n' + consentUrl(config, state));
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const reply = new URL((await prompt.question('Paste the full accepted redirect URL here: ')).trim());
      const code = reply.searchParams.get('code');
      if (!code || reply.searchParams.get('state') !== state) throw new Error('The redirect does not match this consent request.');
      const tokens = await ebay.grant({ grant_type: 'authorization_code', code, redirect_uri: config.ruName });
      if (!tokens.refresh_token) throw new Error('eBay did not issue a refresh token.');
      config.refreshToken = tokens.refresh_token;
      config.accessToken = '';
      await writeFile(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
      console.log('Authorization saved locally. Restart Shelfline.');
    } finally {
      prompt.close();
    }
  } else if (command === 'location') {
    const key = await ebay.createLocation(process.argv[3] ?? '');
    console.log('Inventory location created: ' + key);
  } else {
    throw new Error('Use node ebay-setup.mjs authorize or node ebay-setup.mjs location <shipping ZIP>.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
