import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createOpsServer } from './server';

// stdout carries the protocol, so nothing else may be written to it.
createOpsServer()
  .connect(new StdioServerTransport())
  .catch((err) => {
    process.stderr.write(`ops-mcp failed: ${err.message}\n`);
    process.exit(1);
  });
