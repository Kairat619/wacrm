import { afterEach, describe, expect, it } from 'vitest';
import { skladAiConfig, stockIsLive } from './store-live';

afterEach(() => {
  delete process.env.SHARAPAT_SKLAD_AI_KEY;
  delete process.env.SHARAPAT_SKLAD_AI_URL;
  delete process.env.SHARAPAT_STOCK_IS_LIVE;
});

describe('skladAiConfig', () => {
  it('needs both the URL and the key', () => {
    process.env.SHARAPAT_SKLAD_AI_KEY = 'gw-key';
    expect(skladAiConfig()).toBeNull();
    delete process.env.SHARAPAT_SKLAD_AI_KEY;
    process.env.SHARAPAT_SKLAD_AI_URL = 'https://sklad.test/api';
    expect(skladAiConfig()).toBeNull();
  });

  it('trims the trailing slash', () => {
    process.env.SHARAPAT_SKLAD_AI_KEY = 'gw-key';
    process.env.SHARAPAT_SKLAD_AI_URL = 'https://sklad.test/api/';
    expect(skladAiConfig()).toEqual({
      baseUrl: 'https://sklad.test/api',
      key: 'gw-key',
    });
  });

  it('keeps stock off without a URL, even when switched on', () => {
    process.env.SHARAPAT_STOCK_IS_LIVE = 'true';
    process.env.SHARAPAT_SKLAD_AI_KEY = 'gw-key';
    expect(stockIsLive()).toBe(false);
  });
});
