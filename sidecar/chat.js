// chat.js — sidecar for the 0G Compute Chat app.
//
// Sends a chat message through 0G's decentralized inference network
// (not OpenAI/Anthropic directly) and prints the response as JSON.
//
// Usage: node chat.js <message-text> [provider-address]
//
// First run will auto-fund the ledger with a small amount if balance
// is too low. Funding happens automatically as needed.

import 'dotenv/config';
import { ethers } from 'ethers';
import { createZGComputeNetworkBroker } from '@0gfoundation/0g-compute-ts-sdk';

const RPC_URL = process.env.RPC_URL || 'https://evmrpc-testnet.0g.ai';

// Official 0G testnet providers (verified against docs.0g.ai / official starter kit)
const PROVIDERS = {
  'llama-3.3-70b': '0xf07240Efa67755B5311bc75784a061eDB47165Dd',
  'deepseek-r1-70b': '0x3feE5a4dd5FDb8a32dDA97Bed899830605dBD9D3',
};

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name} in .env — copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

async function ensureFunded(broker, minBalance = 0.1) {
  try {
    const account = await broker.ledger.getLedger();
    const balance = parseFloat(ethers.formatEther(account.totalBalance));
    console.error(`Existing ledger found. Balance: ${balance} 0G`);
    if (balance < minBalance) {
      console.error(`Balance below ${minBalance} — depositing more...`);
      await broker.ledger.depositFund(0.5);
      console.error('Waiting for deposit to confirm on-chain...');
      await new Promise((r) => setTimeout(r, 8000));
    }
  } catch (e) {
    const msg = (e && e.message) || String(e);
    console.error('getLedger() failed:', msg);

    if (msg.toLowerCase().includes('account') && msg.toLowerCase().includes('not')) {
      console.error('STATUS:first-time-setup');
      console.error('No account found — this is your first time using Trustnet.');
      console.error('Creating your 0G compute account with the required 3 0G minimum deposit...');
      await broker.ledger.addLedger(3);
      console.error('Account created. Waiting ~10s for the transaction to confirm on-chain before continuing...');
      await new Promise((r) => setTimeout(r, 10000));
      console.error('STATUS:setup-complete');
    } else {
      console.error('Unexpected error checking ledger — attempting to continue anyway.');
    }
  }
}

async function chat(message, providerKey) {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const wallet = new ethers.Wallet(requireEnv('PRIVATE_KEY'), provider);
  const broker = await createZGComputeNetworkBroker(wallet);

  await ensureFunded(broker);

  // Get the REAL current list of services before doing anything else
  let services = [];
  try {
    services = await broker.inference.listService();
    console.error('=== AVAILABLE SERVICES ===');
    console.error(JSON.stringify(services, null, 2));
    console.error('==========================');
  } catch (e) {
    console.error('listService() failed:', e.message || e);
  }

  let providerAddress = PROVIDERS[providerKey] || PROVIDERS['llama-3.3-70b'];

  // If our hardcoded address isn't in the live list, fall back to
  // whatever the network actually has available right now
  if (services.length > 0) {
    const stillExists = services.some(
      (s) => (s.provider || s.providerAddress || '').toLowerCase() === providerAddress.toLowerCase()
    );
    if (!stillExists) {
      console.error(`Hardcoded provider ${providerAddress} not found in live list — using first available service instead.`);
      providerAddress = services[0].provider || services[0].providerAddress;
      console.error('Falling back to:', providerAddress);
    }
  }

  // Must acknowledge the provider on-chain before first use
  try {
    await broker.inference.acknowledgeProviderSigner(providerAddress);
    console.error('Provider acknowledged successfully.');
  } catch (e) {
    // Only ignore the specific "already acknowledged" case -- surface
    // anything else, since silently swallowing real errors here is what
    // caused this exact bug to go unnoticed.
    const msg = (e && e.message) || String(e);
    if (msg.toLowerCase().includes('already')) {
      console.error('Provider already acknowledged, continuing.');
    } else {
      console.error('acknowledgeProviderSigner failed:', msg);
      throw e;
    }
  }

  const { endpoint, model } = await broker.inference.getServiceMetadata(providerAddress);

  const messages = [{ role: 'user', content: message }];
  const headers = await broker.inference.getRequestHeaders(providerAddress, JSON.stringify(messages));

  const response = await fetch(`${endpoint}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ messages, model }),
  });

  const data = await response.json();

  if (!data.choices || !data.choices[0]) {
    throw new Error('No response from provider: ' + JSON.stringify(data));
  }

  const answer = data.choices[0].message.content;
  const chatID = data.id;

  let verified = null;
  try {
    verified = await broker.inference.processResponse(providerAddress, answer, chatID);
  } catch (e) {
    verified = null; // verification not available for this provider/response
  }

  console.log('RESULT_JSON:' + JSON.stringify({
    answer,
    model,
    provider: providerAddress,
    verified,
  }));
}

const message = process.argv[2];
const providerKey = process.argv[3];

if (!message) {
  console.error('Usage: node chat.js "<message>" [provider-key]');
  process.exit(1);
}

chat(message, providerKey).catch((err) => {
  console.error(err);
  process.exit(1);
});