#!/usr/bin/env node
/**
 * `npx hennesey <command>`: a thin forwarder to the CLI (@hennesey/cli), so the shortest command works
 * (`npx hennesey init`). The SDK itself stays dependency-light; the CLI is fetched by npx on demand.
 */
import { spawn } from 'node:child_process';

const win = process.platform === 'win32';
const child = spawn(win ? 'npx.cmd' : 'npx', ['-y', '@hennesey/cli@latest', ...process.argv.slice(2)], { stdio: 'inherit', shell: win });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
child.on('error', (e) => {
  process.stderr.write(`hennesey: could not start the CLI (${e.message}). Run \`npx @hennesey/cli ${process.argv.slice(2).join(' ')}\` instead.\n`);
  process.exit(5);
});
