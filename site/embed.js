// BetterChat - embed bridge: moderation events posted to a framing page.
//
// When running in an iframe with ?embed=1 and a validated parent origin,
// BetterChat posts moderation actions (bans, timeouts, unbans, clears, deletes)
// to the embedder via window.parent.postMessage. Contract in docs/embed-protocol.md.
// Mappings mirror Viewmux desktop's ModLogEntry.fromLine and its deletion rule
// so desktop and web moderation logs stay in exact agreement.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BetterChatEmbed = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const EMBED_PROTOCOL_VERSION = 1;

  function parentOrigin(param, ancestorOrigins, referrer) {
    if (typeof param !== 'string' || !param) return null;
    let u;
    try {
      u = new URL(param);
    } catch (_e) {
      return null;
    }
    if (u.origin !== param) return null;
    const isHttps = u.protocol === 'https:';
    const isLocalHttp = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    if (!isHttps && !isLocalHttp) return null;

    if (ancestorOrigins && ancestorOrigins.length > 0) {
      return ancestorOrigins[0] === param ? param : null;
    }
    if (typeof referrer === 'string' && referrer) {
      try {
        return new URL(referrer).origin === param ? param : null;
      } catch (_e) {
        return null;
      }
    }
    return null;
  }

  function plainText(parts) {
    if (!Array.isArray(parts)) return '';
    return parts
      .map((p) => {
        if (!p || typeof p !== 'object') return '';
        if (p.t === 'text') return p.text || '';
        if (p.t === 'emote') {
          const count = p.count;
          return count > 1 ? `${p.name} ×${count}` : p.name || '';
        }
        if (p.t === 'mention') return `@${p.name || ''}`;
        return '';
      })
      .join('');
  }

  function lineEntry(row) {
    if (!row || row.kind !== 'line' || row.style !== 'mod') return null;
    const segs = Array.isArray(row.segs) ? row.segs : [];
    const users = segs.filter((s) => s && s.t === 'user').map((s) => s.name);
    const target = users[0] ?? null;
    const moderator = users[1] ?? null;
    const texts = segs.filter((s) => s && s.t === 'text').map((s) => s.text || '').join('');

    switch (row.icon) {
      case '🔨':
        return { action: 'banned', target, moderator, duration: null, text: null };
      case '⏳': {
        const firstUserIdx = segs.findIndex((s) => s && s.t === 'user');
        const textSeg =
          firstUserIdx !== -1
            ? segs.slice(firstUserIdx + 1).find((s) => s && s.t === 'text')
            : segs.find((s) => s && s.t === 'text');
        let d = (textSeg && textSeg.text) || '';
        const prefix = ' was timed out for ';
        if (d.startsWith(prefix)) d = d.slice(prefix.length);
        d = d.trim();
        if (d.endsWith(' by')) d = d.slice(0, -3).trim();
        return { action: 'timedOut', target, moderator, duration: d === '' ? null : d, text: null };
      }
      case '🔓': {
        const action = texts.includes('timeout was lifted') ? 'timeoutLifted' : 'unbanned';
        return { action, target, moderator, duration: null, text: null };
      }
      case '🧹':
        return { action: 'chatCleared', target: null, moderator: null, duration: null, text: null };
      default:
        return null;
    }
  }

  function deletedEntry(row) {
    return {
      action: 'deleted',
      target: typeof row.username === 'string' ? row.username : null,
      moderator: null,
      duration: null,
      text: plainText(row.parts),
    };
  }

  function envelope(type, extra) {
    return {
      source: 'betterchat',
      type,
      v: EMBED_PROTOCOL_VERSION,
      ...extra,
    };
  }

  return {
    EMBED_PROTOCOL_VERSION,
    parentOrigin,
    plainText,
    lineEntry,
    deletedEntry,
    envelope,
  };
});
