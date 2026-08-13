import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createGitHubClient } from '@pr-reviewer/core';
import { buildServer, type WritePolicy } from './build-server.js';
import { logger } from './logger.js';

// The only place in this package that knows credentials come from
// GITHUB_TOKEN. buildServer() takes an opaque per-call context getter, so a
// future remote adapter supplies one backed by an OAuth-authenticated
// request instead, and nothing in build-server.ts changes.
const token = process.env['GITHUB_TOKEN'];
if (!token) {
  logger.error('GITHUB_TOKEN is not set.');
  process.exit(1);
}

const github = createGitHubClient({ token });

// Same reasoning as the token: read once, here, from the environment the
// orchestrator started this process with. Unset or unrecognised values fall
// back to 'dry-run' — a server that can post for real requires an explicit
// opt-in, never an accident of a missing env var.
const writePolicyEnv = process.env['PR_REVIEWER_WRITE_POLICY'];
const writePolicy: WritePolicy =
  writePolicyEnv === 'confirm' || writePolicyEnv === 'deny' ? writePolicyEnv : 'dry-run';
if (writePolicyEnv !== undefined && writePolicy !== writePolicyEnv) {
  logger.error(`PR_REVIEWER_WRITE_POLICY="${writePolicyEnv}" is not valid; defaulting to dry-run.`);
}

// The factory is cheap and side-effect-free, as serveStdio requires: it just
// closes over the already-built client/policy and wires the current call's
// signal into a fresh OperationContext.
const handle = serveStdio(() => buildServer((signal) => ({ github, signal }), () => writePolicy), {
  onerror: (error) => logger.error(`transport error: ${error.message}`),
});

logger.info('pr-reviewer MCP server listening on stdio');

async function shutdown(signal: string): Promise<void> {
  logger.info(`received ${signal}, shutting down`);
  await handle.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
