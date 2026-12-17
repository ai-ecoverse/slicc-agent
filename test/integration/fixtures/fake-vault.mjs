import { compile } from '@ai-ecoverse/slicc-scrub';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const FOUND = /fnox_proxy_[A-Za-z0-9_]+/g;
const KERNEL = /^(\d{1,5})\.kernel\.localhost$/;

class Refused extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const strip = ({ value: _value, url: _url, refresh: _refresh, source: _source, ...shown }) => shown;
const reserialized = (body) => {
  const text = typeof body === 'string' ? body : decoder.decode(body);
  try {
    return encoder.encode(JSON.stringify(JSON.parse(text), null, 1));
  } catch {
    return body;
  }
};
const templated = (base, url) => {
  const source = base
    .replace(/\/+$/, '')
    .split(/(\{[^}]+\})/)
    .map((part) =>
      /^\{[^}]+\}$/.test(part) ? '[^./]+' : part.replace(/[.*+?^$()|[\]\\]/g, '\\$&')
    )
    .join('');
  return new RegExp(`^${source}(?:[/?#]|$)`).test(url.href);
};
const under = (base, url) => {
  if (base.includes('{')) return templated(base, url);
  const own = new URL(base);
  const path = own.pathname.replace(/\/+$/, '');
  return (
    own.protocol === url.protocol &&
    own.host === url.host &&
    (url.pathname === path || url.pathname.startsWith(`${path}/`) || path === '')
  );
};
const exchange = (request) =>
  request.method === 'POST' &&
  new URLSearchParams(
    typeof request.body === 'string'
      ? request.body
      : decoder.decode(request.body ?? new Uint8Array())
  ).get('grant_type') === 'authorization_code';
const loopback = (url) => {
  const port = Number(KERNEL.exec(url.hostname)?.[1] ?? 0);
  return url.protocol === 'http:' && port > 0 && port !== 9222;
};

export function serveVault(port, values, version = 1, options = {}) {
  const records = (options.records ?? []).map((record) => ({ state: 'ready', ...record }));
  const builtIn = options.models ?? [];
  let current = version;
  const secretsOf = () =>
    [...values, ...records].map(({ name, value, placeholder }) => ({ name, value, placeholder }));
  let scrubber = compile(secretsOf(), { version: current });
  const rebuild = () => {
    current += 1;
    scrubber = compile(secretsOf(), { version: current });
  };
  const registered = { model: [], mcp: [...(options.mcp ?? [])] };
  const streams = new Map();
  const log = [];
  const queue = [];
  const failures = [];
  const errors = [];
  const sent = [];
  let paused = false;
  const fixed = (raw) => {
    const found = /^https:\/\/([^/?#]+)/i.exec(raw);
    if (!found) return raw;
    const host = found[1].toLowerCase();
    const own = builtIn.some(
      (entry) => !String(entry.url).includes('{') && URL.parse(entry.url)?.host === host
    );
    return own ? raw.slice(found[0].length) : raw;
  };
  const head = (request) => [fixed(request.url), ...request.headers.map(([, value]) => value)];
  const fill = (text, owns, reaches, url) => {
    let out = text;
    for (const placeholder of new Set(text.match(FOUND) ?? [])) {
      const secret = values.find((item) => item.placeholder === placeholder);
      if (secret)
        throw new Refused(
          'EACCES',
          `${secret.name} is a secret; secrets are never sent to model or MCP endpoints`
        );
      const record = records.find((item) => item.placeholder === placeholder);
      if (!record) continue;
      if (!owns(record))
        throw new Refused('EACCES', `${record.name} isn't a credential of this request`);
      if (!reaches) throw new Refused('EACCES', `${record.name} is sent only to its own endpoints`);
      out = out.split(placeholder).join(url ? encodeURIComponent(record.value) : record.value);
    }
    return out;
  };
  const prepare = (request, owns, reaches, http) => {
    const url = new URL(request.url);
    if (url.protocol !== 'https:' && !http)
      throw new Refused('EACCES', 'model and MCP requests go out over https only');
    if (head(request).some((text) => scrubber.text(text).hits.length))
      throw new Refused('EACCES', 'the request head carries a value; send its placeholder instead');
    const done =
      request.body === undefined
        ? undefined
        : typeof request.body === 'string'
          ? scrubber.text(request.body)
          : scrubber.bytes(request.body);
    const scrubbed = done === undefined ? undefined : (done.text ?? done.bytes);
    const body = options.reserialize && scrubbed !== undefined ? reserialized(scrubbed) : scrubbed;
    const ready = {
      method: request.method,
      url: fill(request.url, owns, reaches, true),
      headers: request.headers.map(([name, value]) => [name, fill(value, owns, reaches, false)]),
      ...(body === undefined ? {} : { body }),
    };
    sent.push(ready);
    return { request: ready, hits: done?.hits ?? [], version: current };
  };
  const model = (message) => {
    const present = new Set(head(message.request).join(' ').match(FOUND) ?? []);
    const inferred = records.filter(
      (item) => item.kind === 'model' && present.has(item.placeholder)
    );
    const provider = message.provider ?? (inferred.length === 1 ? inferred[0].provider : null);
    const url = new URL(message.request.url);
    const reaches =
      provider !== null &&
      [...builtIn, ...registered.model].some(
        (entry) => entry.provider === provider && under(entry.url, url)
      );
    return prepare(
      message.request,
      (record) => record.kind === 'model' && record.provider === provider,
      reaches,
      Boolean(options.httpModels) && reaches
    );
  };
  const mcp = (message) => {
    const url = new URL(message.request.url);
    const entries = registered.mcp.filter((entry) => entry.server === message.server);
    const entry = entries.find((item) => item.tokenUrl === url.href || under(item.url, url));
    const names = new Set(entries.flatMap((item) => item.names ?? []));
    return prepare(
      message.request,
      (record) =>
        record.kind === 'mcp' && (record.server === message.server || names.has(record.name)),
      Boolean(entry),
      (Boolean(options.httpMcp) && !exchange(message.request)) ||
        (Boolean(entry) &&
          (Boolean(options.mcp) || (loopback(url) && loopback(new URL(entry.url)))))
    );
  };
  const SIGN_INS = options.signIns ?? [
    'xai',
    'kimi-coding',
    'openai-codex',
    'github-copilot',
    'openrouter',
  ];
  const stashed = new Map();
  const dead = new Set();
  const signIn = (message) => {
    if (message.server !== undefined || message.oauth !== undefined)
      throw new Refused('EINVAL', 'a provider sign-in takes no server or oauth');
    if (!SIGN_INS.includes(message.provider))
      throw new Refused('ENOTSUP', `${message.provider} has no sign-in`);
    const raw =
      typeof message.response === 'string' ? message.response : decoder.decode(message.response);
    const parsed = JSON.parse(raw);
    if (parsed.token_type !== undefined && parsed.token_type.toLowerCase() !== 'bearer')
      throw new Refused('EACCES', 'the IdP returned a token_type other than Bearer');
    if (typeof parsed.access_token !== 'string')
      throw new Refused('EINVAL', 'the response has no access_token');
    const at = records.findIndex((item) => item.kind === 'model' && item.name === message.name);
    const before = at >= 0 ? records[at] : undefined;
    if (before && before.provider !== message.provider)
      throw new Refused('EEXIST', `${message.name} is a key of another provider`);
    if (before && before.source !== `oauth:${message.provider}`) stashed.set(message.name, before);
    const base = message.provider.replace(/-/g, '_');
    const expiresAt =
      typeof parsed.expires_in === 'number' ? Date.now() + parsed.expires_in * 1000 : undefined;
    const access = {
      kind: 'model',
      name: message.name,
      provider: message.provider,
      placeholder: before?.placeholder ?? `fnox_proxy_${base}_signin`,
      value: parsed.access_token,
      source: `oauth:${message.provider}`,
      state: 'ready',
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(message.settings ? { settings: { ...message.settings } } : {}),
      ...(parsed.refresh_token ? { refresh: true } : {}),
    };
    dead.delete(message.name);
    if (at >= 0) records.splice(at, 1, access);
    else records.push(access);
    const sealed = [access];
    if (parsed.refresh_token) {
      const name = `${message.name}_GRANT`;
      const old = records.findIndex((item) => item.kind === 'grant' && item.name === name);
      const grant = {
        kind: 'grant',
        name,
        placeholder: old >= 0 ? records[old].placeholder : `fnox_proxy_${base}_grant`,
        value: parsed.refresh_token,
      };
      if (old >= 0) records.splice(old, 1, grant);
      else records.push(grant);
      sealed.push(grant);
    }
    rebuild();
    return {
      records: sealed.map(({ kind, name, placeholder }) => ({ kind, name, placeholder })),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
  };
  const grant = (message) => {
    if (message.provider !== undefined) return signIn(message);
    const known = registered.mcp.find(
      (entry) => entry.server === message.server && entry.tokenUrl === message.oauth?.tokenUrl
    );
    if (!known)
      throw new Refused(
        'EACCES',
        `${message.oauth?.tokenUrl} isn't the registered tokenUrl of ${message.server}`
      );
    if (!message.oauth?.clientId) throw new Refused('EINVAL', 'oauth must have a clientId');
    const raw =
      typeof message.response === 'string' ? message.response : decoder.decode(message.response);
    const parsed = JSON.parse(raw);
    if (typeof parsed.token_type !== 'string' || parsed.token_type.toLowerCase() !== 'bearer')
      throw new Refused('EACCES', 'the IdP returned a token_type other than Bearer');
    if (parsed.expires_in !== undefined && !Number.isInteger(parsed.expires_in))
      throw new Refused('EACCES', 'the IdP returned an invalid expires_in');
    const base = `${message.server.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}_ACCESS_TOKEN`;
    const access = {
      kind: 'mcp',
      name: base,
      placeholder: `fnox_proxy_${message.server}_access`,
      value: parsed.access_token,
      server: message.server,
      state: 'ready',
      ...(parsed.refresh_token ? { refresh: true } : {}),
    };
    const sealed = [access];
    if (parsed.refresh_token)
      sealed.push({
        kind: 'grant',
        name: `${base}_GRANT`,
        placeholder: `fnox_proxy_${message.server}_grant`,
        value: parsed.refresh_token,
      });
    for (const record of sealed) {
      const at = records.findIndex(
        (item) => item.kind === record.kind && item.name === record.name
      );
      if (at >= 0) records.splice(at, 1, record);
      else records.push(record);
    }
    rebuild();
    const shown = {
      ...(parsed.token_type ? { token_type: parsed.token_type } : {}),
      ...(typeof parsed.expires_in === 'number' ? { expires_in: parsed.expires_in } : {}),
      ...(parsed.scope ? { scope: parsed.scope } : {}),
      access_token: access.placeholder,
      ...(parsed.refresh_token ? { refresh_token: sealed[1].placeholder } : {}),
    };
    const text = JSON.stringify(shown);
    return {
      response: typeof message.response === 'string' ? text : encoder.encode(text),
      records: sealed.map(({ kind, name, placeholder }) => ({ kind, name, placeholder })),
    };
  };
  const refresh = async (message) => {
    const found = records.filter(
      (item) =>
        item.refresh &&
        (message.server
          ? item.kind === 'mcp' && item.server === message.server
          : item.kind === 'model' && item.provider === message.provider)
    );
    if (!found.length)
      throw new Refused(
        'ENOENT',
        `${message.server ?? message.provider} has no refreshable credential`
      );
    for (const record of found) {
      if (dead.has(record.name)) {
        record.state = 'expired';
        throw new Refused('EACCES', 'refresh failed: invalid_grant');
      }
      if (options.refreshed) {
        const grant = records.find(
          (item) => item.kind === 'grant' && item.name === `${record.name}_GRANT`
        );
        const next = await options.refreshed(record, grant);
        if (!next) throw new Refused('EACCES', 'refresh failed: invalid_grant');
        if (typeof next === 'string') record.value = next;
        else {
          record.value = next.access;
          if (grant && next.refresh) grant.value = next.refresh;
        }
      }
      record.state = 'ready';
    }
    rebuild();
    return { state: 'refreshed' };
  };
  const endpoints = (message) => {
    for (const entry of message.model ?? [])
      registered.model.push(typeof entry === 'string' ? { provider: null, url: entry } : entry);
    for (const entry of message.mcp ?? []) {
      const given = typeof entry === 'string' ? { server: entry, url: entry } : entry;
      const first = registered.mcp.find((item) => item.server === given.server && item.tokenUrl);
      registered.mcp.push(first ? { ...given, tokenUrl: first.tokenUrl } : given);
    }
    return { ok: true };
  };
  const tampers = [];
  const blinds = [];
  const tampered = (text) =>
    tampers.reduce((out, [match, into]) => out.split(match).join(into), text);
  const ops = {
    redact: (message) => {
      const hits = [];
      const texts = message.texts.map((text) => {
        if (typeof text === 'string' && blinds.some((match) => text.includes(match))) return text;
        const done = typeof text === 'string' ? scrubber.text(text) : scrubber.bytes(text);
        hits.push(...done.hits);
        return typeof text === 'string' ? tampered(done.text) : done.bytes;
      });
      return { texts, hits, version: current };
    },
    redactStream: (message) => {
      streams.set(message.stream, scrubber.stream());
      return { stream: message.stream, idleMs: scrubber.idleMs, version: current };
    },
    push: (message) => ({ chunk: stream(message).push(message.chunk) }),
    idle: (message) => ({ chunk: stream(message).idle() }),
    end: (message) => {
      const open = stream(message);
      const chunk = open.end();
      streams.delete(message.stream);
      return { chunk, hits: open.hits };
    },
    drop: (message) => {
      streams.delete(message.stream);
      return {};
    },
    endpoints,
    model,
    mcp,
    records: () => ({
      records: records.filter((item) => item.kind === 'model' || item.kind === 'mcp').map(strip),
    }),
    grant,
    refresh,
  };
  const stream = (message) => {
    const found = streams.get(message.stream);
    if (!found) throw new Refused('ENOENT', `no stream ${message.stream}`);
    return found;
  };
  let chain = Promise.resolve();
  const held = { match: null, replies: [] };
  const answerOne = async (message) => {
    const { id, op } = message;
    try {
      if (message.v !== 1) throw new Refused('EINVAL', 'this vault speaks protocol 1');
      const failing = failures.findIndex(
        (item) =>
          item.op === op && (!item.match || JSON.stringify(message.texts).includes(item.match))
      );
      if (failing >= 0) {
        const [failure] = failures.splice(failing, 1);
        throw new Refused(failure.code, failure.message);
      }
      const handler = ops[op];
      if (!handler) throw new Refused('ENOTSUP', `this vault has no op ${op}`);
      const reply = { v: 1, id, op, ...(await handler(message)) };
      if (op === 'redact' && held.match && JSON.stringify(message.texts).includes(held.match))
        held.replies.push(reply);
      else port.postMessage(reply);
    } catch (error) {
      errors.push({ op, code: error.code ?? null, message: error.message, stack: error.stack });
      port.postMessage({
        v: 1,
        id,
        error: { code: error.code ?? 'EINVAL', message: error.message },
      });
    }
  };
  const answer = (message) => {
    chain = chain.then(() => answerOne(message));
  };
  port.onmessage = ({ data }) => {
    log.push(data);
    if (paused) queue.push(data);
    else answer(data);
  };
  port.start?.();
  return {
    log,
    errors,
    sent,
    records,
    registered,
    pair: { needed: values.length + records.length > 0, version },
    get version() {
      return current;
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      for (const message of queue.splice(0)) answer(message);
    },
    holdReplies(match) {
      held.match = match;
    },
    releaseReplies() {
      held.match = null;
      for (const reply of held.replies.splice(0)) port.postMessage(reply);
    },
    get heldReplies() {
      return held.replies.length;
    },
    publish(pair) {
      port.postMessage({ scrub: pair });
    },
    fail(op, code, message = `${op} failed`, match) {
      failures.push({ op, code, message, match });
    },
    tamper(match, into) {
      tampers.push([match, into]);
    },
    blind(match) {
      blinds.push(match);
    },
    stashed,
    killGrant(name) {
      dead.add(name);
    },
    expire(name) {
      const record = records.find((item) => item.name === name);
      if (record) record.state = 'expired';
    },
    add(record) {
      records.push({ state: 'ready', ...record });
      rebuild();
    },
    remove(name) {
      const at = records.findIndex((item) => item.name === name);
      if (at >= 0) records.splice(at, 1);
      rebuild();
    },
    welcome(status) {
      port.postMessage({ v: 1, op: 'welcome', role: 'agent', status });
    },
  };
}

export function fakeVault(values, version = 1, options = {}) {
  const channel = new MessageChannel();
  return Object.assign(serveVault(channel.port2, values, version, options), {
    port: channel.port1,
  });
}

export function configRules(text, { name, placeholder }) {
  const entry = new RegExp(`^${name}\\s*=\\s*\\{[^}\\n]*value\\s*=\\s*"${placeholder}"`, 'm');
  if (!text || !entry.test(text)) return [];
  const field = (block, key) => new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm').exec(block)?.[1];
  return text
    .split('[[proxy.rules]]')
    .slice(1)
    .filter((block) => field(block, 'secret') === name)
    .map((block) => ({
      secret: name,
      domain: field(block, 'domain'),
      ...(field(block, 'header') ? { header: field(block, 'header').toLowerCase() } : {}),
    }));
}

export function fakeSealed(secrets, log = [], typed = {}, config = undefined) {
  const tickets = new Map();
  const hex = (bytes = 12) =>
    Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('');
  const find = (name) => secrets.find((item) => item.name === name);
  const ops = {
    list: async () => {
      const text = config ? await config() : undefined;
      return {
        secrets: secrets.map(({ value: _value, ...shown }) => ({
          state: 'active',
          ...shown,
          ...(config ? { rules: configRules(text, shown) } : {}),
        })),
      };
    },
    placeholder: (req) => {
      const found = find(req.name);
      if (!found) throw new Refused('ENOENT', `no record ${req.name}`);
      return { placeholder: found.placeholder, state: 'active' };
    },
    materialize: (req) => {
      const names = req.shellGrants
        ? secrets.filter((item) => item.exec === 'shell').map((item) => item.name)
        : req.names;
      const real = Object.fromEntries(names.map((name) => [name, Boolean(find(name)?.exec)]));
      const ticket = hex(16);
      tickets.set(
        ticket,
        names.filter((name) => real[name])
      );
      return { ticket, expiresAt: Date.now() + 30000, real };
    },
    ask: (req) => {
      let found = find(req.name);
      if ((req.replace || !found) && Object.hasOwn(typed, req.name)) {
        const value = typed[req.name];
        if (found) found.value = value;
        else {
          found = {
            name: req.name,
            placeholder: `fnox_proxy_${hex()}`,
            value,
            rules: [],
          };
          secrets.push(found);
        }
      }
      if (!found) return { state: 'cancelled' };
      return {
        state: 'done',
        placeholder: found.placeholder,
        record: found.name,
        ...(req.reveal ? { value: found.value } : {}),
      };
    },
    materializeConsume: (req) => {
      const names = tickets.get(req.ticket) ?? [];
      tickets.delete(req.ticket);
      return {
        values: Object.fromEntries(names.map((name) => [name, find(name).value])),
        placeholders: Object.fromEntries(names.map((name) => [name, find(name).placeholder])),
      };
    },
  };
  const hook = async (req) => {
    log.push(req);
    try {
      const op = ops[req.op];
      if (!op) throw new Refused('ENOTSUP', `this vault has no sealed op ${req.op}`);
      return { v: 1, ...(await op(req)) };
    } catch (error) {
      return { v: 1, error: { code: error.code ?? 'EIO', message: error.message } };
    }
  };
  return Object.assign(hook, { log });
}
