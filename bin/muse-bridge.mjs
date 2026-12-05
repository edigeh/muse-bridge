#!/usr/bin/env node
import { ConnectionManager } from '../src/rpc.mjs';
import { redactSecrets } from '../src/auth.mjs';
import * as operations from '../src/operations.mjs';
import { runCli } from '../src/cli.mjs';

const connectionManager = new ConnectionManager();
try {
  process.exitCode = await runCli(process.argv.slice(2), {
    connectionManager,
    operations,
    stdout: process.stdout,
    stderr: process.stderr,
    redact: redactSecrets,
  });
} finally {
  connectionManager.close();
}
