import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import type { FullConfig, TestCase, TestResult } from '@playwright/test/reporter';
import Reporter, { mapStatus, ownersFor, parseCodeowners, redact } from './test-observability.ts';

const TOKEN = 'glc_test_token_value_123';

interface CapturedRequest {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

interface TestServer {
  url: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

async function startServer(ingest: (res: import('node:http').ServerResponse) => void): Promise<TestServer> {
  const requests: CapturedRequest[] = [];
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/api/health') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ version: '12.3.0' }));
        return;
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      ingest(res);
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
}

const ok = (res: import('node:http').ServerResponse) => {
  res.statusCode = 200;
  res.end('{}');
};

function makeRoot(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'testobs-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

function makeConfig(root: string): FullConfig {
  return { configFile: join(root, 'playwright.config.ts'), version: '1.66.0' } as unknown as FullConfig;
}

function makeTest(
  root: string,
  over: { file?: string; titles?: string[]; project?: string; line?: number; expectedStatus?: string } = {}
): TestCase {
  const { file = 'tests/a.spec.ts', titles = ['suite', 'works'], project = 'chromium', line = 12 } = over;
  const fullFile = join(root, file);
  return {
    title: titles[titles.length - 1],
    titlePath: () => ['', project, file.split('/').pop(), ...titles],
    location: { file: fullFile, line, column: 1 },
    expectedStatus: over.expectedStatus ?? 'passed',
    parent: { project: () => ({ name: project }) },
  } as unknown as TestCase;
}

function makeResult(
  over: { status?: TestResult['status']; retry?: number; duration?: number; message?: string } = {}
): TestResult {
  return {
    status: over.status ?? 'passed',
    retry: over.retry ?? 0,
    duration: over.duration ?? 250,
    startTime: new Date('2026-12-18T10:00:00.123Z'),
    errors: over.message ? [{ message: over.message }] : [],
  } as unknown as TestResult;
}

function payloadOf(request: CapturedRequest) {
  return JSON.parse(gunzipSync(request.body).toString('utf8'));
}

function attrsOf(attributes: Array<{ key: string; value: Record<string, unknown> }>) {
  return Object.fromEntries(
    attributes.map(({ key, value }) => {
      const [kind] = Object.keys(value);
      const raw = value[kind];
      return [
        key,
        kind === 'arrayValue'
          ? (raw as { values: Array<{ stringValue: string }> }).values.map((v) => v.stringValue)
          : raw,
      ];
    })
  );
}

async function runReporter(
  root: string,
  options: ConstructorParameters<typeof Reporter>[0],
  attempts: Array<{ test: TestCase; result: TestResult }>
) {
  const reporter = new Reporter(options);
  reporter.onBegin(makeConfig(root));
  for (const { test: t, result } of attempts) {
    reporter.onTestEnd(t, result);
  }
  await reporter.onEnd();
}

describe('test-observability reporter', () => {
  let envSnapshot: NodeJS.ProcessEnv;
  let roots: string[];
  let servers: TestServer[];
  let logs: string[];

  beforeEach(() => {
    envSnapshot = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GITHUB_') || key === 'CI' || key === 'TESTOBS_TOKEN' || key === 'GRAFANA_URL') {
        delete process.env[key];
      }
    }
    roots = [];
    servers = [];
    logs = [];
    mock.method(console, 'log', (...args: unknown[]) => {
      logs.push(args.join(' '));
    });
  });

  afterEach(async () => {
    mock.restoreAll();
    process.env = envSnapshot;
    roots.forEach((root) => rmSync(root, { recursive: true, force: true }));
    await Promise.all(servers.map((server) => server.close()));
  });

  const newRoot = (files?: Record<string, string>) => {
    const root = makeRoot(files);
    roots.push(root);
    return root;
  };

  const newServer = async (ingest = ok) => {
    const server = await startServer(ingest);
    servers.push(server);
    process.env.GRAFANA_URL = server.url;
    return server;
  };

  const optionsFor = (server: TestServer, extra = {}) => ({
    endpoint: `${server.url}/otlp`,
    instanceId: '12345',
    ...extra,
  });

  test('sends one record for a passing test', async () => {
    const root = newRoot({ CODEOWNERS: '* @team-a\n' });
    const server = await newServer();
    process.env.TESTOBS_TOKEN = TOKEN;

    await runReporter(root, optionsFor(server), [{ test: makeTest(root), result: makeResult() }]);

    assert.equal(server.requests.length, 1);
    const [record] = payloadOf(server.requests[0]).resourceLogs[0].scopeLogs[0].logRecords;
    assert.equal(record.severityText, 'INFO');
    assert.equal(record.body.stringValue, 'works: pass (attempt 1)');
    assert.equal(record.timeUnixNano, '1797588000123000000');
    assert.deepEqual(attrsOf(record.attributes), {
      'test.suite.name': 'a.spec.ts',
      'test.case.name': 'suite > works',
      'test.case.result.status': 'pass',
      'code.file.path': 'tests/a.spec.ts',
      'code.line.number': '12',
      'testobs.project': 'chromium',
      'testobs.expected_status': 'passed',
      'testobs.test.id': attrsOf(record.attributes)['testobs.test.id'],
      'testobs.attempt': '1',
      'testobs.duration_ms': '250',
      'testobs.owners': ['@team-a'],
    });
    assert.match(String(attrsOf(record.attributes)['testobs.test.id']), /^[0-9a-f]{8}$/);
    assert.deepEqual(logs, ['test-observability: sent 1 records']);
  });

  test('a fail then pass gives two records with attempts 1 and 2', async () => {
    const root = newRoot();
    const server = await newServer();
    process.env.TESTOBS_TOKEN = TOKEN;
    const t = makeTest(root);

    await runReporter(root, optionsFor(server), [
      { test: t, result: makeResult({ status: 'failed', retry: 0, message: 'boom' }) },
      { test: t, result: makeResult({ status: 'passed', retry: 1 }) },
    ]);

    const records = payloadOf(server.requests[0]).resourceLogs[0].scopeLogs[0].logRecords;
    assert.equal(records.length, 2);
    const [first, second] = records.map((r: { attributes: never }) => attrsOf(r.attributes));
    assert.equal(first['testobs.attempt'], '1');
    assert.equal(first['test.case.result.status'], 'fail');
    assert.equal(first['testobs.error.message'], 'boom');
    assert.equal(second['testobs.attempt'], '2');
    assert.equal(second['test.case.result.status'], 'pass');
    assert.equal(second['testobs.error.message'], undefined);
    assert.equal(first['testobs.test.id'], second['testobs.test.id']);
    assert.equal(records[0].severityText, 'ERROR');
  });

  test('a skipped test gives a skip record with WARN severity', async () => {
    const root = newRoot();
    const server = await newServer();
    process.env.TESTOBS_TOKEN = TOKEN;

    await runReporter(root, optionsFor(server), [{ test: makeTest(root), result: makeResult({ status: 'skipped' }) }]);

    const [record] = payloadOf(server.requests[0]).resourceLogs[0].scopeLogs[0].logRecords;
    assert.equal(record.severityText, 'WARN');
    assert.equal(attrsOf(record.attributes)['test.case.result.status'], 'skip');
  });

  test('maps Playwright statuses', () => {
    assert.equal(mapStatus('passed'), 'pass');
    assert.equal(mapStatus('failed'), 'fail');
    assert.equal(mapStatus('timedOut'), 'fail');
    assert.equal(mapStatus('skipped'), 'skip');
    assert.equal(mapStatus('interrupted'), 'interrupted');
  });

  test('strips ANSI codes, cuts errors to 1000 characters and redacts .env values', async () => {
    const root = newRoot({ '.env': 'OTHER_SECRET=supersecretvalue\nSHORT=abc\n' });
    const server = await newServer();
    process.env.TESTOBS_TOKEN = TOKEN;
    const message = `\u001b[31mfailed with supersecretvalue and ${TOKEN} and abc\u001b[39m ${'x'.repeat(2000)}`;

    await runReporter(root, optionsFor(server), [
      { test: makeTest(root), result: makeResult({ status: 'timedOut', message }) },
    ]);

    const [record] = payloadOf(server.requests[0]).resourceLogs[0].scopeLogs[0].logRecords;
    const error = String(attrsOf(record.attributes)['testobs.error.message']);
    assert.equal(error.length, 1000);
    assert.ok(error.startsWith('failed with [redacted] and [redacted] and abc '));
    assert.ok(!error.includes('\u001b'));
    assert.ok(!gunzipSync(server.requests[0].body).toString().includes(TOKEN));
  });

  test('redact ignores values shorter than 8 characters', () => {
    assert.equal(redact('abc1234 and abc12345', ['abc1234', 'abc12345']), 'abc1234 and [redacted]');
  });

  test('matches CODEOWNERS patterns with last match winning', () => {
    const rules = parseCodeowners(
      [
        '# comment',
        '* @everyone',
        '*.md @docs',
        '/src/ @frontend # trailing comment',
        'tests/** @e2e',
        'tests/reporters/ @reporters @e2e',
        '/build/',
        'web/ @web',
      ].join('\n')
    );
    assert.deepEqual(ownersFor(rules, 'package.json'), ['@everyone']);
    assert.deepEqual(ownersFor(rules, 'docs/guide.md'), ['@docs']);
    assert.deepEqual(ownersFor(rules, 'src/a/b.ts'), ['@frontend']);
    assert.deepEqual(ownersFor(rules, 'nested/src/b.ts'), ['@everyone']);
    assert.deepEqual(ownersFor(rules, 'tests/a.spec.ts'), ['@e2e']);
    assert.deepEqual(ownersFor(rules, 'tests/reporters/x.ts'), ['@reporters', '@e2e']);
    assert.deepEqual(ownersFor(rules, 'build/out.js'), []);
    assert.deepEqual(ownersFor(rules, 'a/b/web/c.ts'), ['@web']);
  });

  test('sends the OTLP payload gzipped with Basic auth and resource attributes', async () => {
    const root = newRoot();
    const server = await newServer();
    Object.assign(process.env, {
      TESTOBS_TOKEN: TOKEN,
      CI: 'true',
      GITHUB_REPOSITORY: 'grafana/some-plugin',
      GITHUB_HEAD_REF: 'feature-branch',
      GITHUB_SHA: 'abc123',
      GITHUB_RUN_ID: '999',
      GITHUB_RUN_ATTEMPT: '2',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_JOB: 'e2e',
    });

    await runReporter(root, optionsFor(server), [{ test: makeTest(root), result: makeResult() }]);

    const [request] = server.requests;
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/otlp/v1/logs');
    assert.equal(request.headers['content-type'], 'application/json');
    assert.equal(request.headers['content-encoding'], 'gzip');
    assert.equal(request.headers.authorization, `Basic ${Buffer.from(`12345:${TOKEN}`).toString('base64')}`);

    const resource = attrsOf(payloadOf(request).resourceLogs[0].resource.attributes);
    assert.deepEqual(resource, {
      'service.name': 'some-plugin',
      'vcs.repository.name': 'grafana/some-plugin',
      'vcs.ref.head.name': 'feature-branch',
      'vcs.ref.head.revision': 'abc123',
      'cicd.pipeline.run.id': '999',
      'cicd.pipeline.run.url.full': 'https://github.com/grafana/some-plugin/actions/runs/999',
      'testobs.run.attempt': '2',
      'testobs.event': 'workflow_dispatch',
      'testobs.job': 'e2e',
      'testobs.framework': 'playwright',
      'testobs.framework.version': '1.66.0',
      'testobs.configuration': 'grafanaVersion=12.3.0',
      'testobs.source': 'ci',
    });
  });

  test('uses the pull request head SHA instead of the merge commit SHA', async () => {
    const root = newRoot({ 'event.json': JSON.stringify({ pull_request: { head: { sha: 'headsha1' } } }) });
    const server = await newServer();
    Object.assign(process.env, {
      TESTOBS_TOKEN: TOKEN,
      GITHUB_SHA: 'mergesha1',
      GITHUB_EVENT_PATH: join(root, 'event.json'),
    });

    await runReporter(root, optionsFor(server), [{ test: makeTest(root), result: makeResult() }]);

    const resource = attrsOf(payloadOf(server.requests[0]).resourceLogs[0].resource.attributes);
    assert.equal(resource['vcs.ref.head.revision'], 'headsha1');
  });

  test('falls back to GITHUB_SHA when the event file is missing or has no pull request', async () => {
    const root = newRoot({ 'event.json': JSON.stringify({ ref: 'refs/heads/main' }) });
    const server = await newServer();
    Object.assign(process.env, {
      TESTOBS_TOKEN: TOKEN,
      GITHUB_SHA: 'pushsha1',
      GITHUB_EVENT_PATH: join(root, 'event.json'),
    });

    await runReporter(root, optionsFor(server), [{ test: makeTest(root), result: makeResult() }]);
    process.env.GITHUB_EVENT_PATH = join(root, 'missing.json');
    await runReporter(root, optionsFor(server), [{ test: makeTest(root), result: makeResult() }]);

    for (const request of server.requests) {
      const resource = attrsOf(payloadOf(request).resourceLogs[0].resource.attributes);
      assert.equal(resource['vcs.ref.head.revision'], 'pushsha1');
    }
    assert.equal(server.requests.length, 2);
  });

  test('sends records in batches', async () => {
    const root = newRoot();
    const server = await newServer();
    process.env.TESTOBS_TOKEN = TOKEN;
    const attempts = Array.from({ length: 5 }, () => ({ test: makeTest(root), result: makeResult() }));

    await runReporter(root, optionsFor(server, { batchSize: 2 }), attempts);

    assert.deepEqual(
      server.requests.map((r) => payloadOf(r).resourceLogs[0].scopeLogs[0].logRecords.length),
      [2, 2, 1]
    );
    assert.deepEqual(logs, ['test-observability: sent 5 records']);
  });

  test('reads the token from .env without changing process.env', async () => {
    const root = newRoot({ '.env': `TESTOBS_TOKEN=${TOKEN}\nFROM_ENV_FILE=leaky-value-here\n` });
    const server = await newServer();

    await runReporter(root, optionsFor(server), [{ test: makeTest(root), result: makeResult() }]);

    assert.equal(server.requests.length, 1);
    assert.match(String(server.requests[0].headers.authorization), /^Basic /);
    assert.equal(process.env.TESTOBS_TOKEN, undefined);
    assert.equal(process.env.FROM_ENV_FILE, undefined);
  });

  test('does nothing without a token', async () => {
    const root = newRoot();
    const server = await newServer();

    await runReporter(root, optionsFor(server), [{ test: makeTest(root), result: makeResult() }]);

    assert.equal(server.requests.length, 0);
    assert.deepEqual(logs, ['test-observability: no token, skipping']);
  });

  test('does nothing without an endpoint or instance ID', async () => {
    const root = newRoot();
    process.env.TESTOBS_TOKEN = TOKEN;

    await runReporter(root, {}, [{ test: makeTest(root), result: makeResult() }]);

    assert.deepEqual(logs, ['test-observability: no token, skipping']);
  });

  test('does not throw when the server returns 500', async () => {
    const root = newRoot();
    const server = await newServer((res) => {
      res.statusCode = 500;
      res.end('nope');
    });
    process.env.TESTOBS_TOKEN = TOKEN;

    await runReporter(root, optionsFor(server), [{ test: makeTest(root), result: makeResult() }]);

    assert.deepEqual(logs, ['test-observability: send failed (500)']);
  });

  test('does not throw when the server hangs past the timeout', async () => {
    const root = newRoot();
    const server = await newServer(() => {});
    process.env.TESTOBS_TOKEN = TOKEN;

    await runReporter(root, optionsFor(server, { timeoutMs: 200 }), [{ test: makeTest(root), result: makeResult() }]);

    assert.deepEqual(logs, ['test-observability: send failed (TimeoutError)']);
  });

  test('does not throw when the endpoint is unreachable', async () => {
    const root = newRoot();
    const server = await newServer();
    process.env.TESTOBS_TOKEN = TOKEN;

    await runReporter(root, { endpoint: 'http://127.0.0.1:1', instanceId: '1', timeoutMs: 500 }, [
      { test: makeTest(root), result: makeResult() },
    ]);

    assert.equal(server.requests.length, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^test-observability: send failed \(/);
  });

  test('printsToStdio is false', () => {
    assert.equal(new Reporter().printsToStdio(), false);
  });
});
