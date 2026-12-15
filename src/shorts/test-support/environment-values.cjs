const { readFileSync, statSync } = require('node:fs');
const { isAbsolute } = require('node:path');

// Existing test artifacts remain files; runtime settings receive their contents.
// Nonexistent paths are deliberately returned so invalid-value tests reach config validation.
exports.fixtureValue = value => {
  if (typeof value !== 'string' || !isAbsolute(value)) return value;
  try { if (statSync(value).isFile()) return readFileSync(value, 'utf8'); } catch {}
  return value;
};
