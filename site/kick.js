// BetterChat - the browser-side "backend": everything the former Elixir
// server did, running in the viewer's browser instead.
//
//   KickApi      - Kick's unofficial REST API (channel resolution, pinned
//                  message + recent history, user cards), with a small TTL
//                  cache. Kick answers cross-origin requests with CORS.
//   FeedRelay    - one WebSocket to the chat feed: BetterChat's /realtime
//                  relay (betterchat/relay.py), or the KickPlus extension
//                  standing in for it. Ping/pong keepalive and reconnect
//                  with backoff.
//   normalize*   - turn Kick's raw payloads into the shapes core.js works on.
//
// Loaded as a classic <script>; also require()-able from Node for tests, and
// evaluated as a plain script by the desktop app's embedded QuickJS, which has
// no fetch, WebSocket or timers of its own. KickApi and FeedRelay take those
// as options for that reason, and only fall back to the browser's globals when
// none are given - see core.js, which is what hands them over.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BetterChatKick = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------------
  // Normalization (port of chat_message.ex / chat_event.ex)
  // ---------------------------------------------------------------------

  const EV = {
    message: 'App\\Events\\ChatMessageEvent',
    deleted: 'App\\Events\\MessageDeletedEvent',
    cleared: 'App\\Events\\ChatroomClearEvent',
    banned: 'App\\Events\\UserBannedEvent',
    unbanned: 'App\\Events\\UserUnbannedEvent',
    pinCreated: 'App\\Events\\PinnedMessageCreatedEvent',
    pinDeleted: 'App\\Events\\PinnedMessageDeletedEvent',
    subscription: 'App\\Events\\SubscriptionEvent',
    gifted: 'App\\Events\\GiftedSubscriptionsEvent',
    // Kick's own frontend binds this one without the App\Events prefix, on
    // chatroom_<id> rather than chatrooms.<id>.v2 - see channels() below.
    giftedPlain: 'GiftedSubscriptionsEvent',
    // Kicks: Kick's paid gifts. Not prefixed either, and on channel_<id>.
    kicks: 'KicksGifted',
    // Channel-point reward redemptions, on the underscore chatroom_<id> feed
    // beside gifted subs. Kick binds it unprefixed; the App\Events form is
    // accepted too in case the feed ever sends it that way, the same guard
    // gifted subs already get with giftedPlain.
    reward: 'RewardRedeemedEvent',
    rewardPrefixed: 'App\\Events\\RewardRedeemedEvent',
    host: 'App\\Events\\StreamHostEvent',
    // Deliberately absent: App\Events\StreamHostedEvent, which Kick sends on
    // chatrooms.<id> for the same host it sends StreamHostEvent for on
    // chatrooms.<id>.v2 - both were captured for one host, a second apart,
    // same hoster and same 500 viewers, in different shapes (the Hosted one
    // nests a `message` {numberOfViewers, optionalMessage} and a whole `user`).
    // Now that both channels are subscribed to, mapping it too would draw
    // every host twice.
    live: 'App\\Events\\StreamerIsLive',
    offline: 'App\\Events\\StopStreamBroadcast',
  };

  const list = (v) => (Array.isArray(v) ? v : []);
  const str = (v) => (typeof v === 'string' ? v : null);

  // Kick is inconsistent about numbers-as-strings ("duration": "1200").
  function integer(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
    if (typeof v === 'string') {
      const n = parseInt(v, 10);
      return Number.isNaN(n) ? null : n;
    }
    return null;
  }

  function parseBadges(raw) {
    return list(raw)
      .filter((b) => b && typeof b.type === 'string')
      .map((b) => ({
        type: b.type,
        text: str(b.text),
        count: integer(b.count),
        sort_order: integer(b.sort_order) || 0,
      }));
  }

  // `selected: false` means the user has the badge but chose not to show it.
  function parseBadgesV2(raw) {
    return list(raw)
      .filter((b) => b && typeof b.name === 'string' && typeof b.image_url === 'string' && b.selected !== false)
      .map((b) => ({
        name: b.name,
        image_url: b.image_url,
        level: b.metadata && integer(b.metadata.level),
        sort_order: integer(b.sort_order) || 0,
      }));
  }

  function parseReply(metadata) {
    const original = metadata && metadata.original_message;
    if (!original || typeof original !== 'object') return null;
    const sender = metadata.original_sender || {};
    return {
      id: original.id != null ? String(original.id) : null,
      username: str(sender.username),
      // Kept for the same reason as sender_id below: replying to a message
      // needs the parent's sender id, and a reply line is a message someone
      // may well want to reply to in turn.
      sender_id: integer(sender.id),
      content: str(original.content),
    };
  }

  // A chat message as core.js expects it, or null for anything malformed.
  function normalizeMessage(data) {
    if (!data || typeof data !== 'object') return null;
    const sender = data.sender || {};
    if (data.id == null || typeof sender.username !== 'string' || typeof data.content !== 'string') return null;
    const identity = sender.identity || {};
    return {
      id: String(data.id),
      username: sender.username,
      // Replying needs it: Kick's send call carries the parent's sender id as
      // well as their name, and this is the only place it comes past. Null
      // where Kick did not send one, which is what stops a reply being armed
      // on a message it could not be sent for.
      sender_id: integer(sender.id),
      // Pinning hands the message back to Kick whole - sender, badges, the
      // lot - and Kick gives that to every viewer as the banner, so what is
      // sent has to be what Kick sent us rather than these fields put back
      // together. A reference to the object that is already here, not a copy,
      // and only reachable for as long as the message is.
      raw: data,
      content: data.content,
      created_at: str(data.created_at),
      color: str(identity.color),
      type: typeof data.type === 'string' ? data.type : 'message',
      reply_to: parseReply(data.metadata),
      badges: parseBadges(identity.badges),
      badges_v2: parseBadgesV2(identity.badges_v2),
    };
  }

  // Pin durations from Kick are MINUTES (default pin = 1200 = 20h); the
  // history endpoint also gives an absolute `finish_at`. `nowMs` is the clock
  // the expiry is counted from, passed in by whoever has one to hand (a test's
  // fake clock, the desktop app's); Date.now() when nobody does.
  function buildPin(data, nowMs) {
    const message = normalizeMessage(data && data.message);
    if (!message) return null;
    const durationMin = integer(data.duration);
    let expiresAt = str(data.finish_at);
    if (!expiresAt && durationMin && durationMin > 0) {
      const now = typeof nowMs === 'number' ? nowMs : Date.now();
      expiresAt = new Date(now + durationMin * 60000).toISOString();
    }
    const by = (data.pinnedBy && str(data.pinnedBy.username)) || (data.pinned_by && str(data.pinned_by.username)) || null;
    return { type: 'pin_created', message, duration_min: durationMin, expires_at: expiresAt, by };
  }

  // Non-message Kick events -> {type, ...} for core.js, or null to ignore.
  // `nowMs` only matters to a pin, whose expiry is counted from it.
  function normalizeEvent(name, data, nowMs) {
    data = data && typeof data === 'object' ? data : {};
    switch (name) {
      case EV.deleted: {
        const id = (data.message && data.message.id) || data.message_id;
        return id == null ? null : { type: 'message_deleted', message_id: String(id) };
      }
      case EV.cleared:
        return { type: 'chat_cleared' };
      case EV.banned:
        return {
          type: 'user_banned',
          username: data.user && str(data.user.username),
          permanent: data.permanent === true,
          duration_min: integer(data.duration),
          expires_at: str(data.expires_at),
          by: data.banned_by && str(data.banned_by.username),
        };
      case EV.unbanned:
        return {
          type: 'user_unbanned',
          username: data.user && str(data.user.username),
          permanent: data.permanent === true,
          by: data.unbanned_by && str(data.unbanned_by.username),
        };
      case EV.pinCreated:
        return buildPin(data, nowMs);
      case EV.pinDeleted:
        return { type: 'pin_deleted' };
      case EV.subscription:
        return { type: 'subscription', username: str(data.username), months: integer(data.months) || 1 };
      case EV.gifted:
      case EV.giftedPlain:
        return {
          type: 'gifted_subs',
          gifter: str(data.gifter_username),
          recipients: list(data.gifted_usernames).filter((u) => typeof u === 'string'),
        };
      // Captured live: {gift_transaction_id, message, sender {id, username,
      // username_color, profile_picture}, gift {gift_id, name, amount, type,
      // tier, character_limit, pinned_time}, created_at}.
      //
      // `message` sits beside `gift`, not inside it, which is easy to get
      // wrong and silent when you do. Only the larger gifts carry one: a
      // BASIC "Hell Yeah" has character_limit 0 and no message, a LEVEL_UP
      // "Rage Quit" has 150 and does.
      case EV.kicks: {
        const gift = (data && data.gift) || {};
        const sender = (data && data.sender) || {};
        return {
          type: 'kicks',
          username: str(sender.username),
          color: str(sender.username_color),
          gift: str(gift.name),
          amount: integer(gift.amount) || 0,
          tier: str(gift.tier),
          message: str(data.message),
        };
      }
      // Channel points. Kick's shape has varied - the title has come as
      // `reward_title` and, nested, as `reward.title`; what the redeemer typed
      // as `user_input`. Both spellings are read so a redemption is never
      // drawn blank. `user_input` is only present on rewards set up to require
      // it, so it is shown where there is one, the way a Kicks message is.
      case EV.reward:
      case EV.rewardPrefixed: {
        const reward = (data && data.reward) || {};
        return {
          type: 'reward',
          username: str(data.username) || (data.user && str(data.user.username)),
          reward: str(data.reward_title) || str(reward.title) || str(data.title),
          input: str(data.user_input) || str(data.input) || str(data.message),
        };
      }
      case EV.host:
        return {
          type: 'host',
          host_username: str(data.host_username),
          viewers: integer(data.number_viewers),
          message: str(data.optional_message),
        };
      case EV.live:
        return { type: 'stream_live', title: data.livestream && str(data.livestream.session_title) };
      case EV.offline:
        return { type: 'stream_offline' };
      default:
        return null;
    }
  }

  // ---------------------------------------------------------------------
  // Kick REST API
  // ---------------------------------------------------------------------

  class KickApiError extends Error {
    constructor(message, status) {
      super(message);
      this.name = 'KickApiError';
      this.status = status;
    }
  }

  const MAX_CACHE_ENTRIES = 200;

  const userCardKey = (channelSlug, username) => `user:${channelSlug}:${username}`.toLowerCase();

  // A gifting leaderboard, {week, month, all} of [{username, amount}] with the
  // biggest first, from `keys` naming each period's list in Kick's answer. A
  // period the channel has switched off is left out, and a board nobody is on
  // is null: there is nothing to draw.
  function parseBoard(raw, keys) {
    const board = {};
    for (const [period, key] of Object.entries(keys)) {
      if (!raw || raw[`${key}_enabled`] === false) continue;
      board[period] = list(raw[key])
        .filter((r) => r && str(r.username) && integer(r.quantity) > 0)
        .map((r) => ({ username: r.username, amount: integer(r.quantity) }));
    }
    return Object.values(board).some((rows) => rows.length) ? board : null;
  }

  class KickApi {
    // `fetchImpl` and `now` default to the browser's own. A host without them
    // passes its own: fetchImpl(url, init) only has to answer a GET with
    // `ok`, `status` and `json()`. Both are called as plain functions, never
    // as methods of this object, so the browser's own fetch can be passed
    // as it is.
    constructor({ baseUrl = 'https://kick.com/api/v2', fetchImpl, now } = {}) {
      this.baseUrl = baseUrl.replace(/\/+$/, '');
      const fetchFn = fetchImpl || ((...a) => fetch(...a));
      const nowFn = now || (() => Date.now());
      this.fetch = (url, init) => fetchFn(url, init);
      this.now = () => nowFn();
      this.cache = new Map(); // key -> {value, expiresAt}
    }

    get(path) {
      return this.read(`${this.baseUrl}${path}`);
    }

    async read(url) {
      const res = await this.fetch(url, { headers: { accept: 'application/json' } });
      if (res.status === 404) throw new KickApiError('not found', 404);
      if (!res.ok) throw new KickApiError(`Kick API returned ${res.status}`, res.status);
      const body = await res.json();
      if (!body || typeof body !== 'object') throw new KickApiError('unexpected response', 502);
      return body;
    }

    // Expired entries used to sit in the map forever: the TTL was only
    // checked on read, and user-card keys are unbounded (one per distinct
    // username looked up). Drop stale hits and keep the map to a fixed size,
    // oldest first - Map iterates in insertion order.
    async cached(key, ttlMs, load) {
      const hit = this.cache.get(key);
      if (hit && hit.expiresAt > this.now()) return hit.value;
      if (hit) this.cache.delete(key);
      const value = await load();
      this.cache.set(key, { value, expiresAt: this.now() + ttlMs });
      while (this.cache.size > MAX_CACHE_ENTRIES) {
        this.cache.delete(this.cache.keys().next().value);
      }
      return value;
    }

    // slug -> {slug, channel_id, chatroom_id, subscriber_badges, live}
    resolveChannel(slug) {
      slug = String(slug || '').trim().toLowerCase();
      if (!slug) return Promise.reject(new KickApiError('not found', 404));
      return this.cached(`channel:${slug}`, 5 * 60000, async () => {
        const body = await this.get(`/channels/${encodeURIComponent(slug)}`);
        if (!body.id || !body.chatroom || body.chatroom.id == null) {
          throw new KickApiError('unexpected channel shape', 502);
        }
        return {
          slug,
          channel_id: body.id,
          chatroom_id: body.chatroom.id,
          subscriber_badges: list(body.subscriber_badges)
            .filter((b) => b && Number.isInteger(b.months) && b.badge_image && typeof b.badge_image.src === 'string')
            .map((b) => ({ months: b.months, src: b.badge_image.src }))
            .sort((a, b) => a.months - b.months),
          live: !!(body.livestream && typeof body.livestream === 'object'),
        };
      });
    }

    // channel_id -> {pinned: pin_created event | null, messages: [...oldest first]}
    async pinnedAndHistory(channelId) {
      const body = await this.get(`/channels/${encodeURIComponent(channelId)}/messages`);
      const data = body.data || {};
      // Ties keep Kick's order. A browser's sort is stable and does that on its
      // own; the index makes it so wherever this runs.
      const messages = list(data.messages)
        .map(normalizeMessage)
        .filter(Boolean)
        .map((m, at) => ({ m, at }))
        .sort((a, b) => String(a.m.created_at || '').localeCompare(String(b.m.created_at || '')) || a.at - b.at)
        .map(({ m }) => m);
      const pinned = data.pinned_message && typeof data.pinned_message === 'object'
        ? buildPin(data.pinned_message, this.now())
        : null;
      return { pinned, messages };
    }

    // The data behind a user card: who they are + their relationship to the
    // channel. Merges Kick's per-channel user endpoint with the user's own
    // channel record (follower count, bio); the latter is optional.
    // Does this channel know a user by this name? Answers an "@something" in
    // a message, where "something" is just as likely to be a word as a
    // username. Only the channel-user endpoint is asked - no profile merge,
    // since nothing is displayed from it - and the answer is cached either
    // way, so a name typed over and over costs one request. A 404 is a real
    // "no"; anything else throws so a network blip is not remembered as one.
    // Resolves to Kick's own spelling of the name, or null.
    verifyUser(channelSlug, username) {
      channelSlug = String(channelSlug || '').trim().toLowerCase();
      username = String(username || '').trim();
      const key = `exists:${channelSlug}:${username.toLowerCase()}`;
      return this.cached(key, 10 * 60000, async () => {
        try {
          const user = await this.get(
            `/channels/${encodeURIComponent(channelSlug)}/users/${encodeURIComponent(username)}`
          );
          return str(user.username) || username;
        } catch (e) {
          if (e && e.status === 404) return null;
          throw e;
        }
      });
    }

    // Who gifted the most subs.
    async giftBoard(channelSlug) {
      const raw = await this.get(`/channels/${encodeURIComponent(channelSlug)}/leaderboards`);
      return parseBoard(raw, { week: 'gifts_week', month: 'gifts_month', all: 'gifts' });
    }

    // Who sent the most Kicks. Kick answers this one for kick.com alone, so it
    // comes through this page's own server (betterchat/kicks.py).
    async kicksBoard(channelId) {
      const raw = await this.read(`/api/kicks/${encodeURIComponent(channelId)}`);
      return parseBoard(raw, { week: 'kicks_gifts_week', month: 'kicks_gifts_month', all: 'kicks_gifts_lifetime' });
    }

    forgetUserCard(channelSlug, username) {
      this.cache.delete(userCardKey(channelSlug, username));
    }

    userCard(channelSlug, username) {
      channelSlug = String(channelSlug || '').trim().toLowerCase();
      username = String(username || '').trim();
      return this.cached(userCardKey(channelSlug, username), 3 * 60000, async () => {
        const user = await this.get(`/channels/${encodeURIComponent(channelSlug)}/users/${encodeURIComponent(username)}`);
        let own = {};
        try {
          own = await this.get(`/channels/${encodeURIComponent(user.slug || username)}`);
        } catch (_e) {
          /* follower count / bio are nice-to-have */
        }
        const ownUser = own.user || {};
        return {
          id: user.id,
          username: user.username,
          slug: user.slug,
          profile_pic: user.profile_pic || ownUser.profile_pic || null,
          bio: str(ownUser.bio),
          followers_count: integer(own.followers_count),
          verified: own.verified === true,
          created_at: str(user.created_at),
          following_since: str(user.following_since),
          subscribed_for: integer(user.subscribed_for),
          is_moderator: user.is_moderator === true,
          is_staff: user.is_staff === true,
          is_channel_owner: user.is_channel_owner === true,
          banned: user.banned || null,
          badges: parseBadges(user.badges),
          badges_v2: parseBadgesV2(user.badges_v2),
        };
      });
    }
  }

  // ---------------------------------------------------------------------
  // The chat feed
  //
  // Kick's realtime server only takes connections from kick.com, so this page
  // cannot hold one itself. The relay does (betterchat/relay.py) and passes
  // Kick's events on as they came, one JSON text frame each:
  //
  //   {event: 'relay:connected'}         the relay has this socket
  //   {event: 'relay:subscribed'}        Kick confirmed the chat channel
  //   {event: 'relay:unsubscribed'}      the relay lost Kick, and is back on it
  //   {event: 'relay:ping' | 'relay:pong'}
  //   {event, channel, data}             a Kick event; data usually a JSON string
  //
  // Inside the KickPlus extension the extension speaks the same frames from
  // its own connection on kick.com, through a socket app.js hands over.
  // ---------------------------------------------------------------------

  const MAX_BACKOFF_MS = 30000;
  const PONG_TIMEOUT_MS = 30000;
  // The relay pings every 25 s; a socket silent for this long gets asked.
  const ACTIVITY_TIMEOUT_MS = 60000;

  class FeedRelay {
    /**
     * @param {object} opts
     * @param {string} opts.url           the relay's address, e.g. wss://betterchat.tech/realtime
     * @param {number} opts.chatroomId    the chat
     * @param {number} [opts.channelId]   also the channel's own events (live/offline, Kicks)
     * @param {(msg) => void} opts.onMessage
     * @param {(ev) => void}  opts.onEvent
     * @param {(open: boolean) => void} [opts.onSocket]      socket opened / closed
     * @param {(ok: boolean) => void}   [opts.onSubscribed]  chatroom subscription confirmed / lost
     * @param {(name, data) => void}    [opts.onUnknown]     events we don't recognize (for debugging)
     * @param {Function} [opts.WebSocket]     socket constructor; the browser's by default
     * @param {Function} [opts.setTimeout]    timers; the global ones by default. clearTimeout
     * @param {Function} [opts.clearTimeout]  has to accept null, as the browser's does
     * @param {() => number} [opts.now]       clock for a pin's expiry; Date.now by default
     */
    constructor(opts) {
      this.o = opts;
      // The globals are looked up when called rather than here, so a page that
      // passes nothing keeps using whatever they are at the time. Given ones
      // are called as plain functions, so the browser's own can be passed.
      const setTimer = opts.setTimeout || ((fn, ms) => setTimeout(fn, ms));
      const clearTimer = opts.clearTimeout || ((t) => clearTimeout(t));
      const now = opts.now;
      this.setTimer = (fn, ms) => setTimer(fn, ms);
      this.clearTimer = (t) => clearTimer(t);
      this.clock = now ? () => now() : null;
      this.ws = null;
      this.backoffMs = 1000;
      this.closed = false;
      this.subscribed = false;
      this.pingTimer = null;
      this.pongTimer = null;
      this.reconnectTimer = null;
    }

    url() {
      const base = String(this.o.url || '');
      let url = `${base}${base.includes('?') ? '&' : '?'}chatroom=${encodeURIComponent(this.o.chatroomId)}`;
      if (this.o.channelId) url += `&channel=${encodeURIComponent(this.o.channelId)}`;
      return url;
    }

    connect() {
      if (this.closed) return;
      this.clearTimers();
      let ws;
      try {
        const Socket = this.o.WebSocket || WebSocket;
        ws = new Socket(this.url());
      } catch (_e) {
        this.scheduleReconnect();
        return;
      }
      this.ws = ws;
      ws.onopen = () => {
        this.armPing();
        if (this.o.onSocket) this.o.onSocket(true);
      };
      ws.onmessage = (e) => this.handleFrame(e.data);
      ws.onerror = () => {
        /* onclose follows */
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        // Reconnecting must not depend on the callbacks behaving: one that
        // throws would otherwise leave the chat disconnected for good.
        try {
          this.setSubscribed(false);
        } finally {
          try {
            if (this.o.onSocket) this.o.onSocket(false);
          } finally {
            this.scheduleReconnect();
          }
        }
      };
    }

    // For good: the socket is let go of entirely, so nothing it still
    // delivers - a frame already on its way, a late open - reaches anyone.
    close() {
      this.closed = true;
      this.clearTimers();
      if (this.ws) {
        const ws = this.ws;
        this.ws = null;
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        ws.close();
      }
    }

    send(obj) {
      if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
    }

    setSubscribed(ok) {
      if (this.subscribed === ok) return;
      this.subscribed = ok;
      if (this.o.onSubscribed) this.o.onSubscribed(ok);
    }

    scheduleReconnect() {
      if (this.closed) return;
      this.clearTimers();
      this.reconnectTimer = this.setTimer(() => this.connect(), this.backoffMs);
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    }

    clearTimers() {
      this.clearTimer(this.pingTimer);
      this.clearTimer(this.pongTimer);
      this.clearTimer(this.reconnectTimer);
      this.pingTimer = this.pongTimer = this.reconnectTimer = null;
    }

    // Keepalive: after a minute with no traffic we ping; if nothing comes
    // back in time the socket is considered dead and we reconnect.
    armPing() {
      this.clearTimer(this.pingTimer);
      this.clearTimer(this.pongTimer);
      this.pingTimer = this.setTimer(() => {
        this.send({ event: 'relay:ping' });
        this.pongTimer = this.setTimer(() => {
          if (this.ws) this.ws.close();
        }, PONG_TIMEOUT_MS);
      }, ACTIVITY_TIMEOUT_MS);
    }

    handleFrame(raw) {
      if (this.closed) return;
      let frame;
      try {
        frame = JSON.parse(raw);
      } catch (_e) {
        return;
      }
      if (!frame || typeof frame !== 'object') return;
      // Any traffic proves the connection is alive.
      this.armPing();

      const name = frame.event;
      let data = frame.data;
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch (_e) {
          /* leave as string */
        }
      }

      switch (name) {
        case 'relay:subscribed':
          // Here and not on open: a full relay accepts the socket, then closes it.
          this.backoffMs = 1000;
          this.setSubscribed(true);
          return;
        case 'relay:unsubscribed':
          this.setSubscribed(false);
          return;
        case 'relay:ping':
          this.send({ event: 'relay:pong' });
          return;
        case EV.message: {
          const msg = normalizeMessage(data);
          if (msg) this.o.onMessage(msg);
          return;
        }
        default: {
          if (typeof name !== 'string' || name.startsWith('relay:')) return;
          const ev = normalizeEvent(name, data, this.clock ? this.clock() : undefined);
          if (ev) this.o.onEvent(ev);
          else if (this.o.onUnknown) this.o.onUnknown(name, data);
        }
      }
    }
  }

  // ---------------------------------------------------------------------
  // Message text
  // ---------------------------------------------------------------------

  // Kick's message text embeds emotes as "[emote:<id>:<name>]" rather than
  // sending markup; kick.com's own frontend parses the placeholders, so this
  // page has to as well. Splits content into text and emote pieces, for
  // core.js to turn into message parts (and app.js, to copy a message as text).
  //
  // With `combine`, a run of the same emote - back to back, or with nothing
  // but whitespace between - becomes one piece with a count, so
  // "KEKW KEKW KEKW" is drawn once, with x3. The same emote means the same
  // id; the name is whatever the first of the run said.
  const EMOTE_TOKEN = /\[emote:(\d+):([^\]]*)\]/g;

  function parseContent(content, { combine = false } = {}) {
    const text = typeof content === 'string' ? content : '';
    const parts = [];
    let last = 0;
    for (const m of text.matchAll(EMOTE_TOKEN)) {
      const between = text.slice(last, m.index);
      const prev = parts[parts.length - 1];
      if (combine && prev && prev.type === 'emote' && prev.id === m[1] && !between.trim()) {
        prev.count += 1;
      } else {
        if (between) parts.push({ type: 'text', text: between });
        parts.push({ type: 'emote', id: m[1], name: m[2], count: 1 });
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) parts.push({ type: 'text', text: text.slice(last) });
    return parts;
  }

  return {
    EVENTS: EV,
    KickApi,
    KickApiError,
    FeedRelay,
    normalizeMessage,
    normalizeEvent,
    buildPin,
    parseBadges,
    parseBadgesV2,
    parseContent,
  };
});
