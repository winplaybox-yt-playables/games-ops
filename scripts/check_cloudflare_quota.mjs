#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CLOUDFLARE_GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';

export const FREE_QUOTAS = {
  workerRequestsPerDay: 100_000,
  workerCpuMsPerInvocation: 10,
  kvReadsPerDay: 100_000,
  kvWritesPerDay: 1_000,
  kvDeletesPerDay: 1_000,
  kvListsPerDay: 1_000,
};

export function buildGraphqlQuery(includeKv = false) {
  const kvSelection = includeKv
    ? `
      kvOperationsAdaptiveGroups(
        limit: 100
        filter: { date_geq: $date, date_leq: $date }
      ) {
        dimensions { actionType }
        sum { requests }
      }`
    : '';
  return `
    query GamesOpsQuotaCheck($accountTag: string!, $scriptName: string!, $start: Time!, $end: Time!${includeKv ? ', $date: Date!' : ''}) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          workersInvocationsAdaptive(
            limit: 100
            filter: { scriptName: $scriptName, datetime_geq: $start, datetime_leq: $end }
          ) {
            sum { requests }
            quantiles { cpuTimeP99 }
          }
          accountRequests: workersInvocationsAdaptive(
            limit: 100
            filter: { datetime_geq: $start, datetime_leq: $end }
          ) {
            sum { requests }
          }${kvSelection}
        }
      }
    }
  `.trim();
}

export function parseThreshold(raw) {
  const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error('Quota threshold must be a finite number in (0, 1].');
  }
  return value;
}

export function evaluateQuotas(usage, threshold = 0.8, quotas = FREE_QUOTAS) {
  const validThreshold = parseThreshold(threshold);
  const metrics = [
    {
      name: 'Workers requests / day',
      used: usage.workerRequests ?? 0,
      limit: quotas.workerRequestsPerDay,
      unit: 'req',
    },
    {
      name: 'Workers CPU p99 / invocation',
      used: usage.workerCpuP99Ms ?? 0,
      limit: quotas.workerCpuMsPerInvocation,
      unit: 'ms',
    },
  ];
  // The free request limit is shared by every Worker in the account.
  if (usage.accountRequests !== undefined) {
    metrics.push({
      name: 'Workers requests / day (all games)',
      used: usage.accountRequests,
      limit: quotas.workerRequestsPerDay,
      unit: 'req',
    });
  }
  if (usage.kv !== undefined) {
    metrics.push(
      { name: 'KV reads / day', used: usage.kv.read ?? 0, limit: quotas.kvReadsPerDay, unit: 'ops' },
      { name: 'KV writes / day', used: usage.kv.write ?? 0, limit: quotas.kvWritesPerDay, unit: 'ops' },
      { name: 'KV deletes / day', used: usage.kv.delete ?? 0, limit: quotas.kvDeletesPerDay, unit: 'ops' },
      { name: 'KV lists / day', used: usage.kv.list ?? 0, limit: quotas.kvListsPerDay, unit: 'ops' },
    );
  }
  const evaluated = metrics.map((metric) => {
    const ratio = metric.limit > 0 ? metric.used / metric.limit : 0;
    return {
      ...metric,
      pct: Math.round(ratio * 1000) / 10,
      breached: ratio >= validThreshold,
    };
  });
  return {
    thresholdPct: Math.round(validThreshold * 100),
    breached: evaluated.some((metric) => metric.breached),
    metrics: evaluated,
  };
}

export function extractUsageFromGraphql(data, includeKv = false) {
  const account = data?.viewer?.accounts?.[0];
  if (!account) throw new Error('Cloudflare GraphQL response returned no matching account.');
  const rows = account.workersInvocationsAdaptive ?? [];
  let workerRequests = 0;
  let maxCpuP99Us = 0;
  for (const row of rows) {
    workerRequests += Number(row?.sum?.requests ?? 0);
    maxCpuP99Us = Math.max(maxCpuP99Us, Number(row?.quantiles?.cpuTimeP99 ?? 0));
  }
  const usage = {
    workerRequests,
    workerCpuP99Ms: Math.round((maxCpuP99Us / 1000) * 100) / 100,
  };
  if (Array.isArray(account.accountRequests)) {
    usage.accountRequests = account.accountRequests.reduce(
      (total, row) => total + Number(row?.sum?.requests ?? 0),
      0,
    );
  }
  if (includeKv) {
    const kv = { read: 0, write: 0, delete: 0, list: 0 };
    for (const row of account.kvOperationsAdaptiveGroups ?? []) {
      const action = String(row?.dimensions?.actionType ?? '').toLowerCase();
      if (Object.hasOwn(kv, action)) kv[action] += Number(row?.sum?.requests ?? 0);
    }
    usage.kv = kv;
  }
  return usage;
}

export function formatMarkdownReport(result, dateUtc) {
  const lines = [
    `## Cloudflare free-tier quota check (${dateUtc} UTC)`,
    '',
    `Alert threshold: **${result.thresholdPct}%**`,
    '',
    '| Metric | Used | Free limit | Usage | Status |',
    '|---|---:|---:|---:|---|',
  ];
  for (const metric of result.metrics) {
    lines.push(
      `| ${metric.name} | ${metric.used} ${metric.unit} | ${metric.limit} ${metric.unit} | ${metric.pct}% | ${metric.breached ? 'ALERT' : 'OK'} |`,
    );
  }
  return lines.join('\n');
}

async function queryWindow({
  accountId,
  apiToken,
  workerName,
  includeKv,
  dateUtc,
  start,
  end,
  threshold,
  fetchImpl,
}) {
  const query = buildGraphqlQuery(includeKv);
  const variables = {
    accountTag: accountId,
    scriptName: workerName,
    start,
    end,
    ...(includeKv ? { date: dateUtc } : {}),
  };
  const response = await fetchImpl(CLOUDFLARE_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new Error(`Cloudflare GraphQL API returned HTTP ${response.status}.`);
  const body = await response.json();
  if (Array.isArray(body?.errors) && body.errors.length > 0) {
    throw new Error('Cloudflare GraphQL query failed.');
  }
  const usage = extractUsageFromGraphql(body.data, includeKv);
  return { dateUtc, usage, ...evaluateQuotas(usage, threshold) };
}

export async function checkCloudflareQuota({
  accountId,
  apiToken,
  workerName,
  includeKv = false,
  threshold = 0.8,
  now = new Date(),
  fetchImpl = fetch,
}) {
  if (!accountId || !apiToken || !workerName) {
    throw new Error('Account ID, API token, and worker name are required.');
  }
  const validThreshold = parseThreshold(threshold);
  const todayUtc = now.toISOString().slice(0, 10);
  const yesterday = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - 1,
  ));
  const yesterdayUtc = yesterday.toISOString().slice(0, 10);
  const [previousDay, currentDay] = await Promise.all([
    queryWindow({
      accountId,
      apiToken,
      workerName,
      includeKv,
      dateUtc: yesterdayUtc,
      start: `${yesterdayUtc}T00:00:00Z`,
      end: `${yesterdayUtc}T23:59:59Z`,
      threshold: validThreshold,
      fetchImpl,
    }),
    queryWindow({
      accountId,
      apiToken,
      workerName,
      includeKv,
      dateUtc: todayUtc,
      start: `${todayUtc}T00:00:00Z`,
      end: now.toISOString(),
      threshold: validThreshold,
      fetchImpl,
    }),
  ]);
  const currentReport = { thresholdPct: currentDay.thresholdPct, metrics: currentDay.metrics };
  const previousReport = { thresholdPct: previousDay.thresholdPct, metrics: previousDay.metrics };
  return {
    dateUtc: todayUtc,
    workerName,
    thresholdPct: currentDay.thresholdPct,
    breached: previousDay.breached || currentDay.breached,
    metrics: currentDay.metrics,
    previousDay,
    currentDay,
    markdown: `${formatMarkdownReport(currentReport, todayUtc)}\n\n${formatMarkdownReport(previousReport, yesterdayUtc)}`,
  };
}

export function parseArgs(argv) {
  const args = { worker: '', threshold: 0.8, includeKv: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--include-kv') {
      args.includeKv = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value.`);
    if (flag === '--worker') args.worker = value;
    else if (flag === '--threshold') args.threshold = parseThreshold(value);
    else throw new Error(`Unknown argument: ${flag}`);
    index += 1;
  }
  if (!args.worker) throw new Error('--worker is required.');
  return args;
}

async function main() {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !apiToken) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required.');
  }
  const args = parseArgs(process.argv.slice(2));
  const report = await checkCloudflareQuota({
    accountId,
    apiToken,
    workerName: args.worker,
    includeKv: args.includeKv,
    threshold: args.threshold,
  });
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report.markdown}\n`);
  }
  console.log(JSON.stringify({
    dateUtc: report.dateUtc,
    workerName: report.workerName,
    thresholdPct: report.thresholdPct,
    breached: report.breached,
    metrics: report.metrics,
  }));
  if (report.breached) process.exitCode = 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Cloudflare quota check failed.');
    process.exitCode = 1;
  });
}
