import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import * as Paradex from '@paradex/sdk';
import { ethers } from 'ethers';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createServer, type ViteDevServer } from 'vite';

/** A wallet whose key stays in Node: the page only sees its signatures. */
export interface TestWallet {
  readonly address: string;
  /** Makes the next prompts fail the way a user pressing Reject does. */
  reject: boolean;
  request: (method: string, params: readonly unknown[]) => Promise<unknown>;
}

interface TypedData {
  domain: ethers.TypedDataDomain;
  types: Record<string, ethers.TypedDataField[]>;
  message: Record<string, unknown>;
}

const SEPOLIA = '0xaa36a7';

export function testWallet(privateKey: string): TestWallet {
  const signer = new ethers.Wallet(privateKey);
  const wallet: TestWallet = {
    address: signer.address,
    reject: false,
    request: async (method, params) => {
      switch (method) {
        case 'eth_requestAccounts':
        case 'eth_accounts':
          return [signer.address];
        case 'eth_chainId':
          return SEPOLIA;
        case 'eth_signTypedData_v4': {
          if (wallet.reject) return { rejected: true };
          const data = JSON.parse(String(params[1])) as TypedData;
          const { EIP712Domain: _, ...types } = data.types;
          return await signer.signTypedData(data.domain, types, data.message);
        }
        case 'personal_sign':
          if (wallet.reject) return { rejected: true };
          return await signer.signMessage(ethers.getBytes(String(params[0])));
        default:
          throw new Error(`Test wallet does not support ${method}`);
      }
    },
  };
  return wallet;
}

export function env(name: string): string {
  const value = process.env[name] ?? '';
  if (value === '') throw new Error(`Set ${name} in .env.local`);
  return value;
}

// A string, because tsx adds helpers to functions that the page does not have.
const INJECTED_WALLET = `
  window.ethereum = {
    request: async ({ method, params }) => {
      const result = await window.__walletRequest(method, params ?? []);
      if (result?.rejected === true) {
        throw Object.assign(new Error('User rejected'), { code: 4001 });
      }
      return result;
    },
    on: (event, handler) => {
      if (event === 'accountsChanged') window.__accountsChanged = handler;
    },
  };
`;

export interface Rig {
  readonly page: Page;
  readonly shot: (name: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

let server: ViteDevServer | undefined;
let browser: Browser | undefined;

export async function openApp(
  wallet: TestWallet | undefined,
  path = '/',
): Promise<Rig> {
  server ??= await (await createServer()).listen();
  browser ??= await chromium.launch({ channel: 'chrome' });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 2,
  });
  if (wallet != null) {
    await context.exposeFunction(
      '__walletRequest',
      async (method: string, params: unknown[]) =>
        await wallet.request(method, params),
    );
    await context.addInitScript({ content: INJECTED_WALLET });
  }
  const page = await context.newPage();
  page.on('pageerror', (e) => {
    console.log('PAGE ERROR', e.message);
  });
  await page.goto(`http://localhost:5199${path}`);
  return {
    page,
    shot: async (name) => {
      const dir = process.env.SCREENSHOT_DIR || 'screenshots';
      await mkdir(dir, { recursive: true });
      await page.screenshot({ path: join(dir, `${name}.png`) });
    },
    close: async () => {
      await context.close();
    },
  };
}

export async function stop(): Promise<void> {
  await browser?.close();
  await server?.close();
}

/** Waits until the running action ends, and returns what the page says. */
export async function settled(page: Page): Promise<string> {
  await page.waitForFunction(
    "document.querySelector('button:disabled') == null",
    undefined,
    { timeout: 60_000 },
  );
  return (await page.locator('#message').textContent()) ?? '';
}

/** Like `settled`, for a step that must work. */
export async function ok(page: Page): Promise<string> {
  const text = await settled(page);
  if ((await page.locator('#message.error').count()) > 0) {
    throw new Error(`The app shows an error: ${text}`);
  }
  return text;
}

/** The SDK with the test key in Node, for what the app itself cannot do. */
export async function connectTrader(
  privateKey: string,
  maxFeeRate = '0.001',
): Promise<Paradex.BuilderApp> {
  return await Paradex.BuilderApp.connect({
    environment: 'testnet',
    wallet: Paradex.Wallet.fromEthers({
      signer: new ethers.Wallet(privateKey),
      chainId: 11155111,
    }),
    builder: {
      account: env('VITE_BUILDER_ACCOUNT'),
      feeRate: '0.0005',
      maxFeeRate,
    },
  });
}
