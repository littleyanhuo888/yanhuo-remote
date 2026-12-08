const { createRequire } = require('node:module');
const path = require('node:path');

const token = process.argv[2];
const base = process.argv[3] || 'http://127.0.0.1:4881';
if (!token) {
  console.error('usage: node scripts/verify-trpc-client.cjs <session-token> [base-url]');
  process.exit(2);
}

const desktopPackage = path.resolve(__dirname, '../../paradev-build/apps/desktop/package.json');
const requireFromDesktop = createRequire(desktopPackage);
const { createTRPCUntypedClient, httpBatchLink, httpBatchStreamLink } = requireFromDesktop('@trpc/client');
const superjson = requireFromDesktop('superjson');

async function run(name, link) {
  const client = createTRPCUntypedClient({
    links: [
      link({
        url: `${base}/api/trpc`,
        transformer: superjson,
        headers() {
          return {
            authorization: `Bearer ${token}`,
            'x-superset-client': 'yanhuo-v2-verification',
          };
        },
      }),
    ],
  });
  const [orgs, me, channels] = await Promise.all([
    client.query('organization.list'),
    client.query('user.me'),
    client.query('channel.list'),
  ]);
  if (!Array.isArray(orgs) || !me?.id || !Array.isArray(channels)) {
    throw new Error(`${name} returned the wrong result shape`);
  }
  if (!(me.createdAt instanceof Date)) {
    throw new Error(`${name} did not revive user.me.createdAt as a Date`);
  }
  console.log(`${name} OK`, JSON.stringify({
    organizations: orgs.length,
    user: me.email,
    createdAtType: Object.prototype.toString.call(me.createdAt),
    channels: channels.length,
  }));
}

(async () => {
  try {
    await run('httpBatchLink', httpBatchLink);
    await run('httpBatchStreamLink', httpBatchStreamLink);
  } catch (error) {
    console.error(error?.stack || error?.message || error);
    process.exitCode = 1;
  }
})();
