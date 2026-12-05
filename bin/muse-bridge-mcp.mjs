#!/usr/bin/env node
import { ConnectionManager } from '../src/rpc.mjs';
import { redactSecrets } from '../src/auth.mjs';
import * as operations from '../src/operations.mjs';
import { McpServer } from '../src/mcp.mjs';

// stdout carries JSON-RPC only: route any console output from dependencies to stderr, redacted.
for (const level of ['log', 'info', 'debug', 'warn']) {
  console[level] = (...args) => {
    const text = args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(redactSecrets(arg)))).join(' ');
    process.stderr.write(`${redactSecrets(text)}\n`);
  };
}

const connectionManager = new ConnectionManager();
const server = new McpServer({ connectionManager, operations, redactSecrets });
const session = server.attachStdio(process.stdin, process.stdout, process.stderr);

let signalled = null;
const onSignal = (signal) => {
  signalled = signal;
  session.close();
};
process.once('SIGINT', onSignal);
process.once('SIGTERM', onSignal);

try {
  await session.done;
} finally {
  try {
    connectionManager.close();
  } catch (err) {
    process.stderr.write(`[muse-bridge-mcp] close failed: ${redactSecrets(String(err?.message ?? err))}\n`);
  }
}

if (signalled) process.exit(signalled === 'SIGINT' ? 130 : 143);
