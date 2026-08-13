import { describe, expect, it } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { OperationError, getFileContentsOutputSchema, getPrDiffOutputSchema, type GitHubClient } from '@pr-reviewer/core';
import { buildServer, type WritePolicy } from '../src/build-server.js';
import {
  commentPayload,
  commentRoute,
  contentsRoute,
  fakeGitHub,
  fileContentsPayload,
  filePayload,
  filesRoute,
  prRoute,
  pullRequestPayload,
} from './helpers/fake-github.js';

const VALID_ARGS = { owner: 'acme', repo: 'widgets', prNumber: 42 };
const VALID_COMMENT_ARGS = { ...VALID_ARGS, body: 'Looks good to me.' };

// 'dry-run' is production's own safe default (see server.ts) — matching it
// here means a test that doesn't care about write policy still exercises
// the same posture a real, unconfigured server would.
async function connectedClient(github: GitHubClient, writePolicy: WritePolicy = 'dry-run') {
  const server = buildServer(
    () => ({ github }),
    () => writePolicy,
  );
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

  it('lists get_file_contents with a schema in place', async () => {
    const client = await connectedClient(fakeGitHub([]));

    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'get_file_contents');

    expect(tool).toBeDefined();
    expect(tool?.inputSchema).toBeDefined();
    expect(tool?.outputSchema).toBeDefined();
  });

  it('returns file content satisfying the declared output schema', async () => {
    const github = fakeGitHub([contentsRoute(fileContentsPayload('const x = 1;\nconst y = 2;\n'))]);
    const client = await connectedClient(github);

    const result = await client.callTool({
      name: 'get_file_contents',
      arguments: { ...VALID_ARGS, path: 'src/x.ts', ref: 'a'.repeat(40) },
    });

    expect(result.isError).toBeFalsy();
    expect(() => getFileContentsOutputSchema.parse(result.structuredContent)).not.toThrow();
  });

  it('funnels a get_file_contents failure into a structured tool failure, not a crash', async () => {
    const github = fakeGitHub([
      {
        match: (req) => req.path.includes('/contents/'),
        respond: () => {
          throw new OperationError('not_found', 'File not found');
        },
      },
    ]);
    const client = await connectedClient(github);

    const result = await client.callTool({
      name: 'get_file_contents',
      arguments: { ...VALID_ARGS, path: 'missing.ts', ref: 'a'.repeat(40) },
    });

    expect(result.isError).toBe(true);
    const block = result.content[0] as { type: string; text: string };
    expect(block.type).toBe('text');
    expect(JSON.parse(block.text)).toMatchObject({
      error: { code: 'not_found', retryable: false },
    });
  });

  it('lists post_pr_comment with a schema in place', async () => {
    const client = await connectedClient(fakeGitHub([]));

    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'post_pr_comment');

    expect(tool).toBeDefined();
    expect(tool?.inputSchema).toBeDefined();
    expect(tool?.outputSchema).toBeDefined();
    // dryRun must never be part of what the model is told it can set.
    expect(JSON.stringify(tool?.inputSchema)).not.toContain('dryRun');
  });

  it('defaults to dry run and never calls GitHub for real', async () => {
    const github = fakeGitHub([commentRoute(commentPayload())]);
    const client = await connectedClient(github, 'dry-run');

    const result = await client.callTool({ name: 'post_pr_comment', arguments: VALID_COMMENT_ARGS });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ posted: false, dryRun: true });
    expect(github.calls).toHaveLength(0);
  });

  it('denies posting under a deny policy without touching core or GitHub', async () => {
    const github = fakeGitHub([commentRoute(commentPayload())]);
    const client = await connectedClient(github, 'deny');

    const result = await client.callTool({ name: 'post_pr_comment', arguments: VALID_COMMENT_ARGS });

    expect(result.isError).toBe(true);
    expect(github.calls).toHaveLength(0);
  });

  it('posts for real under a confirm policy', async () => {
    const github = fakeGitHub([commentRoute(commentPayload())]);
    const client = await connectedClient(github, 'confirm');

    const result = await client.callTool({ name: 'post_pr_comment', arguments: VALID_COMMENT_ARGS });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ posted: true, dryRun: false });
    expect(github.calls).toHaveLength(1);
  });
});
