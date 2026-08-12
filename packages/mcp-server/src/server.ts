import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createGitHubClient } from '@pr-reviewer/core';
import { buildServer } from './build-server.js';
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

// The factory is cheap and side-effect-free, as serveStdio requires: it just
// closes over the already-built client and wires the current call's signal
// into a fresh OperationContext.
const handle = serveStdio(() => buildServer((signal) => ({ github, signal })), {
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
