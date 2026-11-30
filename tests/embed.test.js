const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  EMBED_PROTOCOL_VERSION,
  parentOrigin,
  plainText,
  lineEntry,
  deletedEntry,
  envelope,
} = require('../site/embed.js');

test('parentOrigin validation and origin matching', () => {
  // Accepts https origin matching ancestorOrigins[0]
  assert.equal(
    parentOrigin('https://viewmux.anisabdellatif.me', ['https://viewmux.anisabdellatif.me'], null),
    'https://viewmux.anisabdellatif.me'
  );

  // Rejects mismatched ancestor
  assert.equal(
    parentOrigin('https://viewmux.anisabdellatif.me', ['https://evil.com'], 'https://viewmux.anisabdellatif.me'),
    null
  );

  // Falls back to referrer when ancestorOrigins is undefined or empty
  assert.equal(
    parentOrigin('https://viewmux.anisabdellatif.me', undefined, 'https://viewmux.anisabdellatif.me/kick/xqc'),
    'https://viewmux.anisabdellatif.me'
  );
  assert.equal(
    parentOrigin('https://viewmux.anisabdellatif.me', [], 'https://viewmux.anisabdellatif.me/kick/xqc'),
    'https://viewmux.anisabdellatif.me'
  );

  // Rejects when neither present
  assert.equal(parentOrigin('https://viewmux.anisabdellatif.me', undefined, null), null);
  assert.equal(parentOrigin('https://viewmux.anisabdellatif.me', [], ''), null);

  // Rejects invalid, non-origin, or malicious params
  assert.equal(parentOrigin('https://a.com/', ['https://a.com/']), null);
  assert.equal(parentOrigin('https://a.com/path', ['https://a.com/path']), null);
  assert.equal(parentOrigin('javascript:alert(1)', ['javascript:alert(1)']), null);
  assert.equal(parentOrigin('*', ['*']), null);
  assert.equal(parentOrigin('', ['']), null);
  assert.equal(parentOrigin(null, [null]), null);
  assert.equal(parentOrigin('http://evil.com', ['http://evil.com']), null);

  // Accepts http://localhost:5000 with matching ancestor
  assert.equal(
    parentOrigin('http://localhost:5000', ['http://localhost:5000'], null),
    'http://localhost:5000'
  );
  assert.equal(
    parentOrigin('http://127.0.0.1:8080', ['http://127.0.0.1:8080'], null),
    'http://127.0.0.1:8080'
  );
});

test('plainText formatting', () => {
  const parts = [
    { t: 'text', text: 'hello ' },
    { t: 'emote', name: 'LUL', count: 1 },
    { t: 'text', text: ' ' },
    { t: 'emote', name: 'KEKW', count: 3 },
    { t: 'text', text: ' ' },
    { t: 'mention', name: 'ann' },
  ];
  assert.equal(plainText(parts), 'hello LUL KEKW ×3 @ann');
  assert.equal(plainText(null), '');
  assert.equal(plainText('not an array'), '');
});

test('lineEntry for hand-built rows of each icon', () => {
  // 🔨 Banned
  const banRow = {
    kind: 'line',
    style: 'mod',
    icon: '🔨',
    segs: [
      { t: 'user', name: 'badactor' },
      { t: 'text', text: ' was banned' },
      { t: 'text', text: ' by ' },
      { t: 'user', name: 'mod' },
    ],
  };
  assert.deepEqual(lineEntry(banRow), {
    action: 'banned',
    target: 'badactor',
    moderator: 'mod',
    duration: null,
    text: null,
  });

  // ⏳ Timeout with moderator (duration '10 minutes')
  const timeoutWithMod = {
    kind: 'line',
    style: 'mod',
    icon: '⏳',
    segs: [
      { t: 'user', name: 'spammer' },
      { t: 'text', text: ' was timed out for 10 minutes' },
      { t: 'text', text: ' by ' },
      { t: 'user', name: 'mod' },
    ],
  };
  assert.deepEqual(lineEntry(timeoutWithMod), {
    action: 'timedOut',
    target: 'spammer',
    moderator: 'mod',
    duration: '10 minutes',
    text: null,
  });

  // ⏳ Timeout without moderator (duration '10 minutes')
  const timeoutWithoutMod = {
    kind: 'line',
    style: 'mod',
    icon: '⏳',
    segs: [
      { t: 'user', name: 'spammer' },
      { t: 'text', text: ' was timed out for 10 minutes' },
    ],
  };
  assert.deepEqual(lineEntry(timeoutWithoutMod), {
    action: 'timedOut',
    target: 'spammer',
    moderator: null,
    duration: '10 minutes',
    text: null,
  });

  // 🔓 Unbanned vs timeout lifted
  const unbanRow = {
    kind: 'line',
    style: 'mod',
    icon: '🔓',
    segs: [
      { t: 'user', name: 'user1' },
      { t: 'text', text: ' was unbanned' },
      { t: 'text', text: ' by ' },
      { t: 'user', name: 'mod' },
    ],
  };
  assert.deepEqual(lineEntry(unbanRow), {
    action: 'unbanned',
    target: 'user1',
    moderator: 'mod',
    duration: null,
    text: null,
  });

  const timeoutLiftedRow = {
    kind: 'line',
    style: 'mod',
    icon: '🔓',
    segs: [
      { t: 'user', name: 'user1' },
      { t: 'text', text: "'s timeout was lifted" },
      { t: 'text', text: ' by ' },
      { t: 'user', name: 'mod' },
    ],
  };
  assert.deepEqual(lineEntry(timeoutLiftedRow), {
    action: 'timeoutLifted',
    target: 'user1',
    moderator: 'mod',
    duration: null,
    text: null,
  });

  // 🧹 Chat cleared
  const clearRow = {
    kind: 'line',
    style: 'mod',
    icon: '🧹',
    segs: [{ t: 'text', text: 'Chat was cleared by a moderator' }],
  };
  assert.deepEqual(lineEntry(clearRow), {
    action: 'chatCleared',
    target: null,
    moderator: null,
    duration: null,
    text: null,
  });

  // 'system' line -> null
  assert.equal(
    lineEntry({ kind: 'line', style: 'system', icon: 'ℹ', segs: [{ t: 'text', text: 'connected' }] }),
    null
  );

  // unknown icon -> null
  assert.equal(lineEntry({ kind: 'line', style: 'mod', icon: '❓', segs: [] }), null);

  // message row -> null
  assert.equal(lineEntry({ kind: 'message', username: 'alice', parts: [] }), null);
});

test('deletedEntry on a message row', () => {
  const msgRow = {
    kind: 'message',
    username: 'bob',
    parts: [
      { t: 'text', text: 'bad message ' },
      { t: 'emote', name: 'KEKW', count: 1 },
    ],
  };
  assert.deepEqual(deletedEntry(msgRow), {
    action: 'deleted',
    target: 'bob',
    moderator: null,
    duration: null,
    text: 'bad message KEKW',
  });
});

test('envelope structure', () => {
  assert.deepEqual(envelope('ready', {}), {
    source: 'betterchat',
    type: 'ready',
    v: EMBED_PROTOCOL_VERSION,
  });
});

test('agreement with the real core scenario fixtures', () => {
  const scenariosDir = path.join(__dirname, 'fixtures', 'scenarios');
  const files = fs.readdirSync(scenariosDir).filter((f) => f.endsWith('.expected.json'));

  function findModLines(obj, results = []) {
    if (!obj || typeof obj !== 'object') return results;
    if (Array.isArray(obj)) {
      for (const item of obj) findModLines(item, results);
      return results;
    }
    if (obj.op === 'append' && obj.row && obj.row.kind === 'line' && obj.row.style === 'mod') {
      results.push(obj.row);
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') findModLines(val, results);
    }
    return results;
  }

  const allowedActions = ['banned', 'timedOut', 'unbanned', 'timeoutLifted', 'chatCleared'];
  const allModLines = [];

  for (const file of files) {
    const content = JSON.parse(fs.readFileSync(path.join(scenariosDir, file), 'utf8'));
    findModLines(content, allModLines);
  }

  assert.ok(allModLines.length > 0, 'at least one mod line row must be found across scenarios');

  for (const row of allModLines) {
    const entry = lineEntry(row);
    assert.notEqual(entry, null, `expected lineEntry to parse row: ${JSON.stringify(row)}`);
    assert.ok(allowedActions.includes(entry.action), `action ${entry.action} must be in allowed list`);
    if (entry.action === 'chatCleared') {
      assert.equal(entry.target, null);
    } else {
      assert.ok(
        typeof entry.target === 'string' && entry.target.length > 0,
        `target must be non-empty string for ${entry.action}`
      );
    }
    if (entry.action === 'timedOut') {
      assert.ok(
        typeof entry.duration === 'string' && entry.duration.length > 0,
        `duration must be non-empty string for timedOut`
      );
      assert.ok(!entry.duration.startsWith(' was'), `duration must not start with " was": ${entry.duration}`);
    }
  }
});
