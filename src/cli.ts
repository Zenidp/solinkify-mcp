#!/usr/bin/env node
// Solinkify MCP server over stdio. stdout carries the MCP protocol, so every
// stray log (a dependency printing to stdout) is rerouted to stderr.
import net from 'node:net';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';

console.log = console.error;
console.info = console.error;
console.warn = console.error;
console.debug = console.error;

// Node gives each address 250 ms to connect, too short for a slow line or a
// distant RPC: payments would fail with ETIMEDOUT for nothing.
net.setDefaultAutoSelectFamilyAttemptTimeout(3000);

const server = createServer();
await server.connect(new StdioServerTransport());
console.error('[solinkify-mcp] server ready (stdio)');
