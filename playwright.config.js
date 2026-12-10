import { defineConfig } from '@playwright/test';
import fs from 'node:fs';

// 沙箱环境缺少 Chromium 依赖的系统库时，若已在 /tmp/pwlibs 解出用户态库，
// 自动注入 LD_LIBRARY_PATH；正常机器上该目录不存在，不影响运行。
const LIBDIRS = [
  '/tmp/pwlibs/usr/lib/aarch64-linux-gnu',
  '/tmp/pwlibs/lib/aarch64-linux-gnu',
  '/tmp/pwlibs/usr/lib/x86_64-linux-gnu',
  '/tmp/pwlibs/lib/x86_64-linux-gnu',
];
if (LIBDIRS.some((d) => fs.existsSync(d))) {
  const present = LIBDIRS.filter((d) => fs.existsSync(d));
  process.env.LD_LIBRARY_PATH = present.concat(
    process.env.LD_LIBRARY_PATH ? [process.env.LD_LIBRARY_PATH] : []
  ).join(':');
}

export default defineConfig({
  testDir: './test',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:8787',
    headless: true,
    ignoreHTTPSErrors: true,
  },
  webServer: {
    command: 'node server.js',
    url: 'http://localhost:8787/api/directory',
    reuseExistingServer: true,
    timeout: 20_000,
    env: { PORT: '8787' },
  },
});
