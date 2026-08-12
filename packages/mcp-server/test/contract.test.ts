import { describe, expect, it } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { OperationError, getPrDiffOutputSchema, type GitHubClient } from '@pr-reviewer/core';
import { buildServer } from '../src/build-server.js';
import { fakeGitHub, filePayload, filesRoute, prRoute, pullRequestPayload } from './helpers/fake-github.js';

const VALID_ARGS = { owner: 'acme', repo: 'widgets', prNumber: 42 };

async function connectedClient(github: GitHubClient) {
  const server = buildServer(() => ({ github }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

describe('mcp-server contract', () => {
  it('lists get_pr_diff with a schema in place', async () => {
    const client = await connectedClient(fakeGitHub([]));

    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'get_pr_diff');

    expect(tool).toBeDefined();
    expect(tool?.inputSchema).toBeDefined();
    expect(tool?.outputSchema).toBeDefined();
  });

  it('returns structuredContent satisfying the declared output schema', async () => {
    const github = fakeGitHub([prRoute(pullRequestPayload()), filesRoute([filePayload()])]);
    const client = await connectedClient(github);

    const result = await client.callTool({ name: 'get_pr_diff', arguments: VALID_ARGS });

    expect(result.isError).toBeFalsy();
    expect(() => getPrDiffOutputSchema.parse(result.structuredContent)).not.toThrow();
  });

  it('funnels an OperationError from GitHub into a structured tool failure, not a crash', async () => {
    const github = fakeGitHub([
      {
        match: (req) => /\/pulls\/\d+$/.test(req.path),
        respond: () => {
          throw new OperationError('not_found', 'PR not found');
        },
      },
    ]);
    const client = await connectedClient(github);

    const result = await client.callTool({ name: 'get_pr_diff', arguments: VALID_ARGS });

    expect(result.isError).toBe(true);
    const block = result.content[0] as { type: string; text: string };
    expect(block.type).toBe('text');
    expect(JSON.parse(block.text)).toMatchObject({
      error: { code: 'not_found', retryable: false },
    });
  });

  it('surfaces schema-invalid input as a structured failure, not a crash', async () => {
    const client = await connectedClient(fakeGitHub([]));

    const result = await client.callTool({ name: 'get_pr_diff', arguments: { owner: 'acme' } });

    expect(result.isError).toBe(true);
  });
});
