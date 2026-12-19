#!/usr/bin/env node

// Select local storage before loading the CLI. The WASM relaunch and worker
// processes inherit the selection. Daemon sockets are scoped to the local catalog.
process.env.SPANNERCG_BACKEND = 'sqlite';
process.env.SPANNERCG_NO_UPDATE_CHECK = '1';
require('./codegraph');
