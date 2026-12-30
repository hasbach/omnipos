// Online monitor: words must stay readable. The monitor's backgrounds are light theme colors, so text on
// them has to use the theme's ink. A fixed white there is white on white, as the email sign-in once was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const FIXED_WHITE = /(^|\s)text-white(\s|$)/;
const THEME_BACKGROUND = /(^|\s)bg-(app-bg|app-surface|bg|surface|surface-2)(\s|$)/;
const screens = ['src/MonitorApp.tsx', 'src/pages/LiveMonitorWeb.tsx', 'src/pages/OnlineSale.tsx', 'src/pages/SuperAdminWeb.tsx',
  ...readdirSync('src/pages/monitor').map((f) => `src/pages/monitor/${f}`)];

test('no monitor screen puts fixed white text on a theme background', () => {
  const bad = screens.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/className="([^"]*)"/g)]
    .filter(([, c]) => FIXED_WHITE.test(c) && THEME_BACKGROUND.test(c)).map(([, c]) => `${file}: ${c}`));
  assert.deepEqual(bad, []);
});

test('the page itself does not hand white text down to what opens on top of it', () => {
  const body = readFileSync('monitor.html', 'utf8').match(/<body class="([^"]*)"/);
  assert.ok(body, 'monitor.html has a body with classes');
  assert.doesNotMatch(body[1], FIXED_WHITE);
});
