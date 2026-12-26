'use strict';

// Node 22+ treats "node --test test/" as a single module. Keep the documented
// directory command in sync with CI without loading tests twice on discovery.
const { readdirSync } = require('node:fs');
const path = require('node:path');
if (path.resolve(process.argv[1]) === __dirname) {
  const files = readdirSync(__dirname).filter(name => name.endsWith('.test.js')).sort();
  if (!files.length) throw new Error('No test files found');
  for (const file of files) require(path.join(__dirname, file));
}
