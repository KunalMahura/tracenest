'use strict';

const http = require('http');
const { safeFetch, checkUrlSyntax, isPrivateIp } = require('../src/utils/safeFetch');

let server, port;
const hits = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/redirect') { res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }); return res.end(); }
    res.writeHead(200).end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

describe('isPrivateIp', () => {
  it.each([
    '127.0.0.1', '10.0.0.5', '172.16.3.4', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.1.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::a9fe:a9fe',
  ])('blocks %s', (ip) => expect(isPrivateIp(ip)).toBe(true));

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('allows public %s', (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });
});

describe('checkUrlSyntax (validation when a webhook is saved)', () => {
  it('rejects non-http schemes, credentials, internal names and private IP literals', () => {
    expect(checkUrlSyntax('file:///etc/passwd')).toMatch(/http/);
    expect(checkUrlSyntax('gopher://x.com')).toMatch(/http/);
    expect(checkUrlSyntax('https://user:pass@x.com')).toMatch(/Credentials/);
    expect(checkUrlSyntax('http://localhost:6379')).toMatch(/Internal/);
    expect(checkUrlSyntax('http://redis.internal/')).toMatch(/Internal/);
    expect(checkUrlSyntax('http://[::1]:3000/')).toMatch(/Private/);
    // Alternate encodings of 127.0.0.1 are normalized by the URL parser and still blocked
    expect(checkUrlSyntax('http://2130706433/')).toMatch(/Private/);
    expect(checkUrlSyntax('http://0x7f.1/')).toMatch(/Private/);
    expect(checkUrlSyntax('https://hooks.slack.com/services/T/B/x')).toBeNull();
  });
});

describe('safeFetch', () => {
  it('blocks a private IP literal before connecting', async () => {
    await expect(safeFetch(`http://127.0.0.1:${port}/x`)).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    expect(hits).not.toContain('/x');
  });

  it('blocks a public-looking hostname that RESOLVES to a private IP', async () => {
    const lookup = async () => [{ address: '10.0.0.7', family: 4 }];
    await expect(safeFetch('https://totally-legit.example.com/hook', { lookup })).rejects.toThrow(/private\/internal address \(10\.0\.0\.7\)/);
  });

  it('blocks if ANY resolved address is private (mixed DNS answers)', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }];
    await expect(safeFetch('https://mixed.example.com/', { lookup })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
  });

  it('connects to the exact IP that was checked (DNS pinning, no rebinding)', async () => {
    // The hostname would not resolve at all; the request still lands on our server,
    // proving the socket uses the validated address from our lookup.
    const lookup = async () => [{ address: '127.0.0.1', family: 4 }];
    const res = await safeFetch(`http://pinned.invalid:${port}/pinned`, { lookup, allowPrivate: true, body: '{}' });
    expect(res.status).toBe(200);
    expect(hits).toContain('/pinned');
  });

  it('does not follow redirects (could point at an internal address)', async () => {
    const res = await safeFetch(`http://127.0.0.1:${port}/redirect`, { allowPrivate: true });
    expect(res.status).toBe(302);
    expect(hits.filter((h) => h.includes('meta-data'))).toHaveLength(0);
  });

  it('times out slow endpoints', async () => {
    const slow = http.createServer(() => { /* never responds */ }).listen(0, '127.0.0.1');
    await new Promise((r) => slow.once('listening', r));
    await expect(safeFetch(`http://127.0.0.1:${slow.address().port}/`, { allowPrivate: true, timeoutMs: 200 })).rejects.toThrow(/Timed out/);
    slow.close();
  });
});
