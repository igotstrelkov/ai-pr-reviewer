/**
 * stdout is the MCP wire — a stray console.log corrupts the JSON-RPC stream
 * for whichever client is talking to this process over stdio. Every log
 * line goes to stderr instead, unconditionally.
 */
function write(level: 'INFO' | 'ERROR', message: string): void {
  process.stderr.write(`[${new Date().toISOString()}] ${level} ${message}\n`);
}

export const logger = {
  info: (message: string): void => write('INFO', message),
  error: (message: string): void => write('ERROR', message),
};
