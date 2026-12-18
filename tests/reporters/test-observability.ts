import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { parseEnv, stripVTControlCharacters } from 'node:util';
import { gzipSync } from 'node:zlib';
import type { FullConfig, Reporter, TestCase, TestResult } from '@playwright/test/reporter';

export interface TestObservabilityOptions {
  endpoint?: string;
  instanceId?: string;
  timeoutMs?: number;
  batchSize?: number;
}

type AttrValue = string | number | boolean | string[];
type Attrs = Record<string, AttrValue | undefined>;
type Severity = 'INFO' | 'WARN' | 'ERROR';

interface LogRecord {
  timeMs: number;
  severity: Severity;
  body: string;
  attributes: Attrs;
}

export interface CodeownersRule {
  regex: RegExp;
  owners: string[];
}

const SEVERITY_NUMBER: Record<Severity, number> = { INFO: 9, WARN: 13, ERROR: 17 };
const CODEOWNERS_LOCATIONS = ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS'];
const MAX_ERROR_LENGTH = 1000;
const MIN_SECRET_LENGTH = 8;
const HEALTH_TIMEOUT_MS = 3000;

class HttpStatusError extends Error {
  status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

export function mapStatus(status: TestResult['status']): 'pass' | 'fail' | 'skip' | 'interrupted' {
  switch (status) {
    case 'passed':
      return 'pass';
    case 'skipped':
      return 'skip';
    case 'interrupted':
      return 'interrupted';
    default:
      return 'fail';
  }
}

export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= MIN_SECRET_LENGTH) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out;
}

function globToRegex(pattern: string): RegExp {
  const anchored = pattern.startsWith('/') || pattern.slice(0, -1).includes('/');
  const glob = pattern.replace(/^\//, '').replace(/\/$/, '');
  let body = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          body += '(?:.*/)?';
          i += 2;
        } else {
          body += '.*';
          i += 1;
        }
      } else {
        body += '[^/]*';
      }
    } else if (c === '?') {
      body += '[^/]';
    } else {
      body += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${body}(?:/.*)?$`);
}

export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const [pattern, ...owners] = line.split(/\s+/);
    rules.push({ regex: globToRegex(pattern), owners });
  }
  return rules;
}

export function ownersFor(rules: CodeownersRule[], filePath: string): string[] {
  let owners: string[] = [];
  for (const rule of rules) {
    if (rule.regex.test(filePath)) {
      owners = rule.owners;
    }
  }
  return owners;
}

function loadCodeowners(root: string): CodeownersRule[] {
  try {
    const found = CODEOWNERS_LOCATIONS.map((p) => join(root, p)).find((p) => existsSync(p));
    return found ? parseCodeowners(readFileSync(found, 'utf8')) : [];
  } catch {
    return [];
  }
}

function loadCredentials(root: string): { token?: string; secrets: string[] } {
  let fileValues: Record<string, string> = {};
  try {
    fileValues = parseEnv(readFileSync(join(root, '.env'), 'utf8')) as Record<string, string>;
  } catch {}
  const token = process.env.TESTOBS_TOKEN || fileValues.TESTOBS_TOKEN || undefined;
  const secrets = [...Object.values(fileValues), token].filter((v): v is string => !!v);
  return { token, secrets };
}

function toValue(value: AttrValue) {
  if (typeof value === 'string') {
    return { stringValue: value };
  }
  if (typeof value === 'boolean') {
    return { boolValue: value };
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  return { arrayValue: { values: value.map((stringValue) => ({ stringValue })) } };
}

function toKeyValues(attrs: Attrs) {
  return Object.entries(attrs)
    .filter((entry): entry is [string, AttrValue] => entry[1] !== undefined && entry[1] !== '')
    .map(([key, value]) => ({ key, value: toValue(value) }));
}

function toUnixNano(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

// GITHUB_SHA is the temporary merge commit on pull_request events
function headRevision(): string | undefined {
  try {
    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (eventPath) {
      const event = JSON.parse(readFileSync(eventPath, 'utf8')) as { pull_request?: { head?: { sha?: unknown } } };
      const sha = event.pull_request?.head?.sha;
      if (typeof sha === 'string' && sha) {
        return sha;
      }
    }
  } catch {}
  return process.env.GITHUB_SHA;
}

function describeError(error: unknown): string {
  if (error instanceof HttpStatusError) {
    return String(error.status);
  }
  return error instanceof Error ? error.name : 'unknown error';
}

export default class TestObservabilityReporter implements Reporter {
  private readonly options: TestObservabilityOptions;
  private enabled = false;
  private root = process.cwd();
  private frameworkVersion?: string;
  private token?: string;
  private secrets: string[] = [];
  private rules: CodeownersRule[] = [];
  private records: LogRecord[] = [];
  private grafanaVersion?: Promise<string | undefined>;

  constructor(options: TestObservabilityOptions = {}) {
    this.options = options;
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config: FullConfig): void {
    try {
      this.root = config.configFile ? dirname(config.configFile) : process.cwd();
      this.frameworkVersion = config.version;
      const { token, secrets } = loadCredentials(this.root);
      this.token = token;
      this.secrets = secrets;
      this.enabled = !!(token && this.options.endpoint && this.options.instanceId);
      if (!this.enabled) {
        return;
      }
      this.rules = loadCodeowners(this.root);
      this.grafanaVersion = this.fetchGrafanaVersion();
    } catch {
      this.enabled = false;
    }
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    if (!this.enabled) {
      return;
    }
    try {
      this.records.push(this.toRecord(test, result));
    } catch {}
  }

  async onEnd(): Promise<void> {
    if (!this.enabled) {
      console.log('test-observability: no token, skipping');
      return;
    }
    try {
      const grafanaVersion = await this.grafanaVersion;
      const sent = await this.send(grafanaVersion);
      console.log(`test-observability: sent ${sent} records`);
    } catch (error) {
      console.log(`test-observability: send failed (${describeError(error)})`);
    }
  }

  private async fetchGrafanaVersion(): Promise<string | undefined> {
    try {
      const base = process.env.GRAFANA_URL || 'http://localhost:3000';
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      const { version } = (await res.json()) as { version?: unknown };
      return typeof version === 'string' ? version : undefined;
    } catch {
      return undefined;
    }
  }

  private toRecord(test: TestCase, result: TestResult): LogRecord {
    const status = mapStatus(result.status);
    const filePath = relative(this.root, test.location.file).split(sep).join('/');
    const titlePath = test.titlePath().slice(3);
    const project = test.parent.project()?.name ?? '';
    const attempt = result.retry + 1;
    const rawError = result.errors[0]?.message ?? result.error?.message;
    const errorMessage =
      status === 'fail' && rawError
        ? redact(stripVTControlCharacters(rawError), this.secrets).slice(0, MAX_ERROR_LENGTH)
        : undefined;
    const testId = createHash('sha256')
      .update([filePath, ...titlePath, project].join('\u0000'))
      .digest('hex')
      .slice(0, 8);

    return {
      timeMs: result.startTime.getTime(),
      severity: status === 'pass' ? 'INFO' : status === 'fail' ? 'ERROR' : 'WARN',
      body: `${test.title}: ${status} (attempt ${attempt})`,
      attributes: {
        'test.suite.name': basename(test.location.file),
        'test.case.name': titlePath.join(' > '),
        'test.case.result.status': status,
        'code.file.path': filePath,
        'code.line.number': test.location.line,
        'testobs.project': project,
        'testobs.expected_status': test.expectedStatus,
        'testobs.test.id': testId,
        'testobs.attempt': attempt,
        'testobs.duration_ms': result.duration,
        'testobs.owners': ownersFor(this.rules, filePath),
        'testobs.error.message': errorMessage,
      },
    };
  }

  private resourceAttributes(grafanaVersion?: string): Attrs {
    const env = process.env;
    const repository = env.GITHUB_REPOSITORY;
    return {
      'service.name': repository ? repository.split('/').pop() : basename(this.root),
      'vcs.repository.name': repository,
      'vcs.ref.head.name': env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME,
      'vcs.ref.head.revision': headRevision(),
      'cicd.pipeline.run.id': env.GITHUB_RUN_ID,
      'cicd.pipeline.run.url.full':
        env.GITHUB_SERVER_URL && repository && env.GITHUB_RUN_ID
          ? `${env.GITHUB_SERVER_URL}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`
          : undefined,
      'testobs.run.attempt': env.GITHUB_RUN_ATTEMPT,
      'testobs.event': env.GITHUB_EVENT_NAME,
      'testobs.job': env.GITHUB_JOB,
      'testobs.framework': 'playwright',
      'testobs.framework.version': this.frameworkVersion,
      'testobs.configuration': grafanaVersion ? `grafanaVersion=${grafanaVersion}` : undefined,
      'testobs.source': env.CI ? 'ci' : 'local',
    };
  }

  private async send(grafanaVersion?: string): Promise<number> {
    const { endpoint, instanceId, timeoutMs = 10000, batchSize = 500 } = this.options;
    const resource = { attributes: toKeyValues(this.resourceAttributes(grafanaVersion)) };
    const authorization = `Basic ${Buffer.from(`${instanceId}:${this.token}`).toString('base64')}`;
    let sent = 0;

    for (let i = 0; i < this.records.length; i += batchSize) {
      const logRecords = this.records.slice(i, i + batchSize).map((record) => ({
        timeUnixNano: toUnixNano(record.timeMs),
        severityNumber: SEVERITY_NUMBER[record.severity],
        severityText: record.severity,
        body: { stringValue: record.body },
        attributes: toKeyValues(record.attributes),
      }));
      const payload = { resourceLogs: [{ resource, scopeLogs: [{ logRecords }] }] };
      const res = await fetch(`${endpoint}/v1/logs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          Authorization: authorization,
        },
        body: gzipSync(JSON.stringify(payload)),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new HttpStatusError(res.status);
      }
      sent += logRecords.length;
    }
    return sent;
  }
}
