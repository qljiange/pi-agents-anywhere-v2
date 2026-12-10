'use strict';

/**
 * Agents Anywhere Remote for PI-Desktop — Agent Server 2.2.0 protocol.
 *
 * Handshake: POST /api/v2/connector/auth (Authorization: Connector <id>:<token>)
 *            -> accessToken
 *            -> wss://<host>/api/v2/connector/ws (Authorization: Bearer <token>)
 * Frames:    request  {id, type:"request", method, params}
 *            response {id, type:"response", ok, result|error}
 *            notify   {type:"notification", method, params}
 */

const { requestJson, WsClient } = require('./ws-client.js');
const crypto = require('crypto');

const DEFAULT_CONFIG = {
  serverUrl: 'https://web.agents-anywhere.com',
  connectorId: '',
  connectorToken: '',
  deviceName: 'My-Pi-Desktop',
};

let config = { ...DEFAULT_CONFIG };
let connector = null;
const logHistory = [];

function log(msg) {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  console.log('[AgentsAnywhereV2] ' + msg);
  logHistory.unshift(line);
  if (logHistory.length > 60) logHistory.pop();
}

function baseUrl() {
  return (config.serverUrl || DEFAULT_CONFIG.serverUrl).replace(/\/+$/, '');
}

function wsUrl() {
  return baseUrl().replace(/^http/, 'ws') + '/api/v2/connector/ws';
}

async function desktopInvoke(operation, args) {
  try {
    if (typeof pi.desktop?.invoke === 'function') {
      return await pi.desktop.invoke({ operation, args: args || [{}] });
    }
  } catch (e) {
    log('desktop.invoke 失败: ' + (e?.message || e));
  }
  return null;
}

/** Like desktopInvoke but propagates errors so callers can react to them. */
async function desktopCall(operation, args) {
  if (typeof pi === 'undefined' || typeof pi.desktop?.invoke !== 'function') {
    throw new Error('pi.desktop.invoke 不可用');
  }
  return await pi.desktop.invoke({ operation, args: args || [{}] });
}

/**
 * Runtime config schema advertised on `runtime.discover`.
 * The device page hides every runtime type whose `schema` is null,
 * so this object is required for the type to appear under "可添加".
 */
function runtimeConfigSchema() {
  return {
    revision: 1,
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    uiSchema: {},
    defaults: {},
    metadata: {},
  };
}

/** Canonical identity JSON, identical to the Agent Server's canonical identity. */
function canonicalIdentityJson(identity) {
  const parts = Object.keys(identity).sort().map((key) => {
    const value = identity[key] === undefined ? null : identity[key];
    return JSON.stringify(key) + ':' + JSON.stringify(value);
  });
  return '{' + parts.join(',') + '}';
}

/**
 * Protocol selection id, identical to the Agent Server's
 * protocol_selection_id(): "sel_<type>_<base64url(sha256(raw))[:24]>"
 * with raw = "1:<runtime>:<type>:<canonical identity JSON>".
 */
function protocolSelectionId(runtime, catalogType, identity) {
  const raw = `1:${runtime}:${catalogType}:${canonicalIdentityJson(identity)}`;
  const digest = crypto.createHash('sha256').update(raw, 'utf8').digest('base64');
  const urlSafe = digest.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `sel_${catalogType}_${urlSafe.slice(0, 24)}`;
}

const REASONING_LABELS = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
};

function reasoningLabel(level) {
  const key = String(level).toLowerCase();
  return REASONING_LABELS[key] || String(level);
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Normalize host model rows from `pi.models.list()` into catalog entries.
 * Host rows look like:
 *   { key: "provider/model", providerId, providerName, modelId, label,
 *     alias, isDefault, supportsReasoning, thinkingLevels }
 * Legacy shapes (id/name/displayName, wrapped in models/items) still work.
 */
function normalizeModels(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw?.models) ? raw.models : (Array.isArray(raw?.items) ? raw.items : []));
  const out = [];
  const seen = new Set();
  for (const m of arr) {
    if (!m || typeof m !== 'object') continue;
    const providerId = firstString(m.providerId, m.provider);
    const modelId = firstString(m.modelId, m.id);
    const id = firstString(m.key)
      || (providerId && modelId ? `${providerId}/${modelId}` : '')
      || modelId
      || '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      displayName: firstString(m.alias, m.label, m.displayName, m.name, m.title) || id,
      providerId,
      providerName: firstString(m.providerName) || providerId,
      modelId: modelId || id,
      alias: firstString(m.alias),
      description: firstString(m.description),
      default: m.default === true || m.isDefault === true,
      supportsReasoning: m.supportsReasoning === true,
      thinkingLevels: Array.isArray(m.thinkingLevels)
        ? m.thinkingLevels.filter((level) => typeof level === 'string' && level.trim())
        : [],
    });
    if (out.length >= 200) break;
  }
  if (out.length && !out.some((model) => model.default)) out[0].default = true;
  return out;
}


const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Short, safe JSON preview for the panel log. */
function brief(value) {
  try {
    return JSON.stringify(value).slice(0, 300);
  } catch (e) {
    return '[unserializable]';
  }
}
const os = require('os');
const fs = require('fs');
const path = require('path');

function sessionsDir() {
  return path.join(os.homedir(), '.pi-desktop', 'sessions');
}

/** On-disk high-water mark for timeline orderSeq, stable across reloads. */
function orderStorePath() {
  return path.join(os.homedir(), '.pi-desktop', 'agents-anywhere-v2', 'order-store.json');
}

/** Baseline that keeps assistant items above legacy low orderSeq values. */
const ORDER_BASELINE = 100000;

function loadOrderStore() {
  try {
    const data = JSON.parse(fs.readFileSync(orderStorePath(), 'utf8'));
    if (data && typeof data.counter === 'number' && data.map && typeof data.map === 'object') {
      if (data.counter >= ORDER_BASELINE) return { counter: data.counter, map: data.map };
      return { counter: ORDER_BASELINE, map: {} };
    }
  } catch (e) {}
  return { counter: ORDER_BASELINE, map: {} };
}

function textHash(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** Hashes of user messages the web client already stored server-side. */
function webSentPath() {
  return path.join(os.homedir(), '.pi-desktop', 'agents-anywhere-v2', 'web-sent.json');
}

function loadWebSent() {
  try {
    const data = JSON.parse(fs.readFileSync(webSentPath(), 'utf8'));
    if (Array.isArray(data)) return data.filter((h) => typeof h === 'string').slice(-500);
  } catch (e) {}
  return [];
}

function selectionsPath() {
  return path.join(os.homedir(), '.pi-desktop', 'agents-anywhere-v2', 'selections.json');
}

/** Persisted web-side selections so reloads never fall back to defaults. */
function loadSelections() {
  try {
    const data = JSON.parse(fs.readFileSync(selectionsPath(), 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const out = {};
      for (const key of Object.keys(data)) {
        const rec = data[key];
        if (rec && rec.selections && typeof rec.selections === 'object') {
          out[key] = {
            selections: rec.selections,
            metadata: rec.metadata && typeof rec.metadata === 'object' ? rec.metadata : {},
          };
        }
      }
      return out;
    }
  } catch (e) {}
  return {};
}

/** Canonical JSON with sorted keys and compact separators, like Python's
 *  json.dumps(sort_keys=True, separators=(",", ":")). */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

/** Port of the Agent Server's timeline_content_hash(). */
function timelineContentHash(itemType, status, role, content) {
  const encoded = canonicalJson({ type: itemType, status: status, role: role, content: content });
  return 'sha256:' + crypto.createHash('sha256').update(encoded, 'utf8').digest('hex');
}

/** Project a PI-Desktop session jsonl into message records. */
function readTranscript(externalId) {
  const file = path.join(sessionsDir(), externalId + '.jsonl');
  const raw = fs.readFileSync(file, 'utf8');
  const messages = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (e) {
      continue;
    }
    if (!entry || entry.type !== 'message') continue;
    // User entries are projected only when the web client did not store them
    // (desktop-originated turns); system messages stay internal.
    if (entry.role !== 'assistant' && entry.role !== 'user') continue;
    const thinkings = [];
    const texts = [];
    const tools = [];
    let blockIndex = 0;
    for (const block of Array.isArray(entry.blocks) ? entry.blocks : []) {
      blockIndex += 1;
      const type = block && block.type;
      if (type === 'thinking' || type === 'reasoning') {
        if (typeof block.text === 'string' && block.text.trim()) thinkings.push(block.text);
      } else if (type === 'tool_call' || type === 'tool-call' || type === 'tool') {
        tools.push({
          key: String(block.callId || block.id || (String(entry.id || 'msg') + ':tool:' + blockIndex)),
          name: String(block.name || block.toolName || 'tool'),
          args: block.arguments !== undefined ? block.arguments : block.args,
          isError: block.isError === true,
          status: String(block.status || ''),
        });
      } else if (type === 'text') {
        if (typeof block.text === 'string' && block.text.trim()) texts.push(block.text);
      }
    }
    if (!thinkings.length && !texts.length && !tools.length) continue;
    messages.push({
      id: String(entry.id || 'msg-' + messages.length),
      role: entry.role === 'user' ? 'user' : 'assistant',
      thinkings: thinkings,
      texts: texts,
      tools: tools,
    });
  }
  return messages;
}

/** Official item id rule: dsh_<sha256hex(externalId \0 kind \0 key)>. */
function itemDigest(externalId, kind, key) {
  return 'dsh_' + crypto.createHash('sha256')
    .update(externalId + '\u0000' + kind + '\u0000' + key, 'utf8').digest('hex');
}

/** Official tool item content shape, mirroring the DSH bridge toolContent(). */
function toolContentShape(tool) {
  let args = tool.args;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch (e) {
      args = {};
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
  const content = { kind: 'tool_call', title: tool.name, toolName: tool.name, input: args };
  if (tool.name === 'bash' || tool.name === 'pwsh') {
    content.kind = 'command';
    if (typeof args.command === 'string') content.command = args.command;
  } else if (tool.name === 'web_search') {
    content.kind = 'web_search';
    if (typeof args.query === 'string') content.query = args.query;
  }
  return content;
}

/**
 * Build the platform timeline for a transcript, mirroring the official DSH
 * bridge projection: reasoning items (type system, content kind reasoning),
 * tool items and markdown message items. User and system messages are not
 * projected: the web client already stores user messages server-side, and
 * system messages are internal. Turn lifecycle markers never go through
 * timeline.itemUpsert (unsupported_timeline_marker); turn end travels in the
 * dedicated session.turnEnded notification.
 */
function buildTimelineItems(serverSessionId, externalId, messages, includeTurnEnded, orderStore, skipHashes) {
  const items = [];
  let order = 0;
  let lastTurnId = null;
  let turnId = null;
  const makeItem = (kindKey, itemKey, type, status, role, content) => {
    const itemId = itemDigest(externalId, kindKey, itemKey);
    let ord;
    if (orderStore) {
      if (orderStore.map[itemId] === undefined) {
        orderStore.counter += 1;
        orderStore.map[itemId] = orderStore.counter;
      }
      ord = orderStore.map[itemId];
    } else {
      order += 1;
      ord = order;
    }
    return {
      id: itemId,
      sessionId: serverSessionId,
      type,
      status,
      role,
      turnId,
      orderSeq: ord,
      revision: ord,
      contentHash: timelineContentHash(type, status, role, content),
      content,
      source: {
        runtime: 'dsh',
        sessionId: externalId,
        itemId: itemKey,
        itemType: type,
        seq: ord,
        lastSeq: ord,
      },
    };
  };
  messages.forEach((message, messageIndex) => {
    turnId = itemDigest(externalId, 'turn', String(messageIndex));
    lastTurnId = turnId;
    if (message.role === 'user') {
      const text = message.texts.join('\n');
      if (skipHashes && skipHashes.includes(textHash(text))) return;
      items.push(makeItem('user', message.id + ':text', 'message', 'done', 'user', {
        kind: 'markdown',
        format: 'markdown',
        text,
      }));
      return;
    }
    message.thinkings.forEach((text, i) => {
      items.push(makeItem('reasoning', message.id + ':thinking:' + i, 'system', 'done', 'assistant', {
        kind: 'reasoning',
        text,
      }));
    });
    message.tools.forEach((tool) => {
      const content = toolContentShape(tool);
      content.callId = tool.key;
      if (tool.isError) content.isError = true;
      items.push(makeItem('tool', tool.key, 'tool', tool.isError ? 'failed' : 'done', 'assistant', content));
    });
    message.texts.forEach((text, i) => {
      items.push(makeItem('message', message.id + ':text:' + i, 'message', 'done', 'assistant', {
        kind: 'markdown',
        format: 'markdown',
        text,
      }));
    });
  });
  return { items: items, lastTurnId: lastTurnId };
}
const DEFAULT_MODEL_ID = 'pi-desktop-default';

function defaultModelItem() {
  return {
    id: DEFAULT_MODEL_ID,
    displayName: 'PI-Desktop default model',
    selectionId: protocolSelectionId('dsh', 'model', { model_id: DEFAULT_MODEL_ID, reasoning_id: null }),
    description: 'PI-Desktop decides the real model for each turn.',
    default: true,
    reasoningItems: [],
    group: null,
    metadata: { enabled: true },
  };
}

/**
 * Build the `runtime.modelCatalog` payload in the Agent Server 2.2.0 wire
 * format: models carry displayName + reasoningItems + group + selectionId,
 * matching the official dsh-bridge connector's model_catalog_payload.
 */
function modelCatalog(models) {
  const source = Array.isArray(models) && models.length ? models : null;
  if (!source) {
    return { runtime: 'dsh', runtimeId: 'pi-desktop', revision: 1, models: [defaultModelItem()] };
  }
  let defaultAssigned = false;
  const items = source.map((model) => {
    const reasoningItems = (model.supportsReasoning && model.thinkingLevels.length)
      ? model.thinkingLevels.map((level) => ({
          id: level,
          displayName: reasoningLabel(level),
          selectionId: protocolSelectionId('dsh', 'model', { model_id: model.id, reasoning_id: level }),
          description: null,
          default: false,
          metadata: {},
        }))
      : [];
    const isDefault = model.default === true && !defaultAssigned;
    if (isDefault) defaultAssigned = true;
    return {
      id: model.id,
      displayName: model.displayName,
      selectionId: reasoningItems.length
        ? null
        : protocolSelectionId('dsh', 'model', { model_id: model.id, reasoning_id: null }),
      description: model.description,
      default: isDefault,
      reasoningItems,
      group: model.providerId
        ? { id: model.providerId, displayName: model.providerName || model.providerId, itemDisplayName: null }
        : null,
      metadata: {
        enabled: true,
        ...(model.providerId ? { provider: model.providerId } : {}),
        ...(model.providerName ? { providerName: model.providerName } : {}),
        ...(model.modelId ? { model: model.modelId, modelName: model.modelId } : {}),
        ...(model.alias ? { alias: model.alias } : {}),
      },
    };
  });
  if (!items.some((item) => item.default)) items[0].default = true;
  return { runtime: 'dsh', runtimeId: 'pi-desktop', revision: 1, models: items };
}

function runtimeDescriptor() {
  return {
    runtimeType: 'dsh',
    displayName: 'PI-Desktop',
    description: 'PI-Desktop sessions bridged over the Agents Anywhere connector',
    available: true,
    reason: null,
    recommended: true,
    recommendationRank: 1,
    implementationType: 'bridge',
    configSchema: runtimeConfigSchema(),
    capabilities: {
      modelCatalog: true,
      permissionCatalog: true,
      sessionDiscovery: true,
      sessionSnapshot: true,
      sessionState: true,
      sessionNotices: false,
      createAndStartSession: true,
      startTurn: true,
      steerTurn: true,
      interruptTurn: true,
      commands: false,
      interactions: false,
      attachments: false,
    },
    metadata: {
      productName: 'PI-Desktop',
      productId: 'pi-desktop',
      connector: 'local.agents-anywhere-v2',
    },
    modelConnection: null,
    instancePolicy: 'single',
    maxInstances: 1,
  };
}

const PERMISSION_MODES = [
  { id: 'ask', displayName: '每次询问', description: '每个需要权限的操作都先询问。' },
  { id: 'accept-edits', displayName: '自动接受编辑', description: '自动接受文件编辑，其余操作仍询问。' },
  { id: 'auto', displayName: '自动执行', description: '自动执行大多数操作。' },
];

function permissionCatalogPayload() {
  return {
    runtime: 'dsh',
    runtimeId: 'pi-desktop',
    revision: 1,
    permissions: PERMISSION_MODES.map((mode, index) => ({
      id: mode.id,
      displayName: mode.displayName,
      selectionId: protocolSelectionId('dsh', 'permission', { permission_id: mode.id }),
      description: mode.description,
      default: index === 0,
      metadata: {},
    })),
  };
}

function sessionCapabilityEntries(runtimeId, sessionId) {
  // The web client checks catalog.model and catalog.permission at session
  // scope before it allows sending; omitting them fails the send with
  // "session capability is unavailable". Entries carry runtimeId and
  // sessionId so the server binds them to this session instance.
  return ['catalog.model', 'catalog.effort', 'catalog.permission', 'session.send_message', 'session.steer', 'session.interrupt'].map((id) => {
    const entry = {
      capabilityId: id,
      version: '1',
      scope: 'session',
      runtime: 'dsh',
      supported: true,
      available: true,
      allowed: true,
      metadata: {},
    };
    if (runtimeId) entry.runtimeId = runtimeId;
    if (sessionId) entry.sessionId = sessionId;
    return entry;
  });
}
const RUNTIME_CAPABILITY_MAP = [
  ['modelCatalog', 'catalog.model'],
  ['modelCatalog', 'catalog.effort'],
  ['permissionCatalog', 'catalog.permission'],
  ['startTurn', 'session.send_message'],
  ['steerTurn', 'session.steer'],
  ['interruptTurn', 'session.interrupt'],
  ['commands', 'session.commands'],
  ['interactions', 'session.interaction.approval'],
  ['attachments', 'runtime.attachment'],
];

/**
 * Mirror the Agent Server's protocol_capabilities_from_runtime_types():
 * derive the protocol capability set from the runtime descriptor so the
 * server learns that this runtime exposes catalog.model and catalog.effort.
 */
function protocolCapabilitiesUpdated(revision) {
  const descriptor = runtimeDescriptor();
  const capabilities = [];
  for (const [inventoryKey, protocolId] of RUNTIME_CAPABILITY_MAP) {
    if (!(inventoryKey in descriptor.capabilities)) continue;
    const supported = descriptor.capabilities[inventoryKey] === true;
    capabilities.push({
      capabilityId: protocolId,
      version: '1',
      scope: 'runtime',
      runtime: descriptor.runtimeType,
      supported,
      available: supported && descriptor.available === true,
      allowed: true,
    });
  }
  if (descriptor.configSchema) {
    capabilities.push({
      capabilityId: 'runtime.config',
      version: '1',
      scope: 'runtime',
      runtime: descriptor.runtimeType,
      supported: true,
      available: descriptor.available === true,
      allowed: true,
    });
  }
  return { revision, capabilities };
}

class Connector {
  constructor() {
    this.ws = null;
    this.accessToken = '';
    this.connected = false;
    this.heartbeat = null;
    this.reconnectTimer = null;
    this.stopped = false;
    this.revision = 0;
    this.modelCache = null;
    this.modelCacheAt = 0;
    // Cached default selections (model + permission) for state pushes.
    this.selectionsCache = null;
    this.selectionsCacheAt = 0;
    // Selections updated from the web composer, keyed by external session id.
    this.selectionsBySession = loadSelections();
    // Stable timeline orderSeq per item id, so re-pushes never reorder.
    this.orderStore = loadOrderStore();
    // Bound server/external session pairs polled for desktop-side changes.
    this.boundSessions = {};
    // Selection values already applied to each desktop session.
    this.desktopApplied = {};
    this.watchPoll = null;
    this.webSentHashes = loadWebSent();
    this.seededSessions = new Set();
    this.activeWatch = new Set();
    // Server-issued runtime instance id (rti_...), captured from request
    // params; ingest rejects any other non-type value.
    this.runtimeInstanceId = '';
    this.idleHeartbeat = null;
    this.heartbeatTarget = null;
    this.heartbeatTicks = 0;
  }

  async start() {
    this.stopped = false;
    if (!config.connectorId || !config.connectorToken) {
      log('等待配置：未提供 Connector ID 或 Token');
      return;
    }
    try {
      log('正在认证: ' + baseUrl() + '/api/v2/connector/auth');
      await this.authenticate();
      log('认证成功，正在建立 WebSocket 隧道');

      this.ws = new WsClient({
        url: wsUrl(),
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          'X-Device-OS': 'windows',
        },
        onOpen: () => {
          this.connected = true;
          log('WebSocket 已连接，设备在线');
          this.publishStatus();
        },
        onMessage: (msg) => { this.onMessage(msg); },
        onError: (e) => log('WebSocket 异常: ' + e.message),
        onClose: () => {
          this.connected = false;
          log('WebSocket 已关闭');
          this.scheduleReconnect();
        },
      });
      await this.ws.connect();
      this.startHeartbeat();
    } catch (e) {
      log('连接失败: ' + (e?.message || e));
      this.scheduleReconnect();
    }
  }

  async authenticate() {
    const auth = await requestJson(baseUrl() + '/api/v2/connector/auth', {
      method: 'POST',
      headers: { Authorization: `Connector ${config.connectorId}:${config.connectorToken}` },
      timeoutMs: 15000,
    });
    if (auth.status === 401) {
      throw new Error('凭据无效 (401)：请在手机端重新生成 Connector');
    }
    if (auth.status !== 200 || !auth.data || !auth.data.accessToken) {
      throw new Error('认证失败 HTTP ' + auth.status);
    }
    this.accessToken = auth.data.accessToken;
    return this.accessToken;
  }

  startHeartbeat() {
    clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => {
      if (this.connected) this.notify('connector.heartbeat', {});
    }, 20000);
  }

  publishStatus() {
    this.notify('protocol.capabilitiesUpdated', protocolCapabilitiesUpdated(++this.revision));
    this.notify('runtime.statusChanged', {
      runtime: 'dsh', runtimeId: 'pi-desktop', status: 'running',
    });
  }

  notify(method, params) {
    if (!this.connected || !this.ws) return;
    try {
      this.ws.send({ type: 'notification', method, params: params || {} });
    } catch (e) {
      log('发送通知失败: ' + (e?.message || e));
    }
  }

  respond(id, ok, result, error) {
    if (!this.ws) return;
    const payload = { id, type: 'response', ok: !!ok };
    if (ok) payload.result = result || {};
    else payload.error = error || { code: 'error', message: 'connector request failed' };
    try {
      this.ws.send(payload);
    } catch (e) {
      log('发送响应失败: ' + (e?.message || e));
    }
  }

  async onMessage(msg) {
    if (!msg || msg.type !== 'request' || typeof msg.method !== 'string') return;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    const rid = firstString(params.runtimeId);
    if (rid && rid.startsWith('rti_')) this.runtimeInstanceId = rid;
    const keys = Object.keys(params);
    log('WS 请求: ' + msg.method + (keys.length ? ' (' + keys.join(', ') + ')' : ''));
    try {
      const result = await this.dispatch(msg.method, params);
      this.respond(msg.id, true, result);
    } catch (e) {
      log('WS 请求失败: ' + msg.method + ' - ' + (e?.message || e));
      this.respond(msg.id, false, null, {
        code: 'runtime_invalid_request',
        message: e?.message || 'connector request failed',
      });
    }
  }

  async dispatch(method, params) {
    switch (method) {
      case 'runtime.discover':
        return { runtimeTypes: [runtimeDescriptor()], features: [] };

      case 'connector.deviceSettings.apply':
        return { ok: true, settings: params.settings || {} };

      case 'session.discover':
        return this.discoverSessions(params);

      case 'session.create':
        return this.createSession(params);

      case 'session.send_message':
      case 'session.steer':
        return this.sendMessage(params);

      case 'session.interrupt':
        return this.interrupt(params);

      case 'session.sync':
        // Sync runs in the background: push the session snapshot to the
        // server once the current turn finishes.
        this.watchTurn(firstString(params.sessionId), firstString(params.externalSessionId), firstString(params.title));
        return {
          accepted: true, background: true, items: 0, complete: false,
          sessionId: params.sessionId || null,
          externalSessionId: params.externalSessionId || null,
        };

      case 'session.state':
        return this.sessionState(params);

      case 'session.selections.update':
        return this.updateSelections(params);

      case 'runtime.capabilities':
        // The server polls this endpoint to decide which catalogs to fetch.
        // An empty capability set makes the phone hide model and permission
        // pickers, so report the mapped runtime capabilities here.
        return {
          capabilitySet: {
            runtime: 'dsh',
            runtimeId: firstString(params.runtimeId) || 'pi-desktop',
            revision: 1,
            capabilities: protocolCapabilitiesUpdated(1).capabilities,
            metadata: {},
          },
        };

      case 'session.capabilities': {
        const rid = firstString(params.runtimeId) || this.runtimeInstanceId || 'pi-desktop';
        const sid = firstString(params.sessionId) || null;
        return {
          capabilitySet: {
            runtime: 'dsh',
            runtimeId: rid,
            sessionId: sid,
            revision: 1,
            capabilities: sessionCapabilityEntries(rid, sid),
            metadata: {},
          },
        };
      }

      case 'session.notices':
        return { notices: [] };

      case 'runtime.commands':
      case 'session.commands':
        return { commands: [] };

      case 'runtime.configSchema':
        return { configSchema: runtimeConfigSchema() };

      case 'runtime.config':
        return {
          runtime: 'dsh',
          runtimeId: params.runtimeId || 'pi-desktop',
          running: true,
          config: params.config && typeof params.config === 'object' ? params.config : {},
        };

      case 'runtime.start':
        return {
          runtime: 'dsh',
          runtimeId: params.runtimeId || 'pi-desktop',
          status: 'running',
          instanceId: params.runtimeId || 'pi-desktop',
          configDigest: 'pi-desktop-v2',
        };

      case 'runtime.stop':
        return { runtime: 'dsh', runtimeId: params.runtimeId || 'pi-desktop', status: 'stopped' };

      case 'runtime.modelCatalog':
        return {
          catalog: await this.modelCatalogCached(),
          runtime: 'dsh',
          runtimeId: firstString(params.runtimeId) || 'pi-desktop',
        };

      case 'runtime.permissionCatalog':
        return { catalog: permissionCatalogPayload() };

      case 'fs.readDir':
        return this.readDir(params);

      case 'fs.readText':
        return { path: String(params.path || ''), text: '', truncated: false };

      case 'session.configuration.get':
      case 'session.configuration.update':
      case 'session.goal.get':
      case 'session.planning.get':
      case 'session.tree':
      case 'session.position.select':
      case 'session.close':
      case 'session.recover':
      case 'session.selections.update':
      case 'session.command.execute':
      case 'session.agent.operate':
        return {};

      default:
        log('未实现的方法: ' + method);
        return { ok: false, code: 'METHOD_NOT_FOUND', message: `Method '${method}' is not implemented` };
    }
  }

  async discoverSessions(params) {
    // The desktop channel `session/list` reads the user's sessions from any
    // context. `session/collaboration/list` only covers sessions this plugin
    // can communicate with, so it stays as a fallback.
    let list = null;
    try {
      list = await desktopCall('session/list', []);
    } catch (e) {
      log('session/list 失败: ' + (e?.message || e));
    }
    if (!Array.isArray(list) && !Array.isArray(list?.sessions) && !Array.isArray(list?.items)) {
      list = await desktopInvoke('session/collaboration/list');
    }
    const arr = Array.isArray(list)
      ? list
      : (Array.isArray(list?.sessions) ? list.sessions : (Array.isArray(list?.items) ? list.items : []));
    const limit = typeof params.limit === 'number' ? params.limit : 100;
    const sessions = arr.slice(0, limit).map((s) => {
      const id = String(s.sessionId || s.id || s.session_id || '');
      return {
        sessionId: id,
        externalSessionId: id,
        runtime: 'dsh',
        runtimeId: this.runtimeInstanceId || 'dsh',
        title: String(s.title || s.name || id || 'Session'),
        cwd: String(s.projectPath || s.cwd || ''),
        orderingTime: s.updatedAt || s.lastMessageAt || s.createdAt || new Date().toISOString(),
        metadata: {},
      };
    }).filter((s) => s.sessionId);
    this.ingestSessions(sessions);
    return { sessions, nextCursor: null };
  }

  async readAgentStatus(externalId) {
    if (!externalId) return { running: false, turnId: null };
    try {
      const r = await desktopCall('agent/getStatus', [{ sessionId: externalId }]);
      const s = (r && (r.status || r)) || {};
      return {
        running: Boolean(s.isRunning === true || s.running === true),
        turnId: firstString(s.currentTurnId, s.turnId),
      };
    } catch (e) {
      log('agent/getStatus 失败: ' + (e?.message || e));
      return { running: false, turnId: null };
    }
  }

  /**
   * Default model and permission selections for state pushes. The web
   * composer reads state.selections.model/permission plus
   * metadata.modelSelection/permissionPreset to render the pickers and
   * enable sending; empty values leave the composer read-only.
   */
  async defaultSelections() {
    if (this.selectionsCache && Date.now() - this.selectionsCacheAt < 60000) {
      return this.selectionsCache;
    }
    const catalog = await this.modelCatalogCached();
    const models = (catalog && catalog.models) || [];
    const model = models.find((item) => item.default) || models[0] || null;
    const permission = PERMISSION_MODES[0];
    let modelSelectionId = null;
    let reasoningEffort = null;
    if (model) {
      if (model.selectionId) {
        modelSelectionId = model.selectionId;
      } else if (Array.isArray(model.reasoningItems) && model.reasoningItems.length) {
        const level = model.reasoningItems.find((item) => item.default) || model.reasoningItems[0];
        modelSelectionId = level.selectionId;
        reasoningEffort = level.displayName;
      }
    }
    const result = {
      selections: {
        model: modelSelectionId,
        permission: protocolSelectionId('dsh', 'permission', { permission_id: permission.id }),
      },
      metadata: {
        modelSelection: model
          ? {
              model: model.displayName,
              provider: (model.metadata && (model.metadata.providerName || model.metadata.provider)) || null,
              ...(reasoningEffort ? { reasoningEffort } : {}),
            }
          : null,
        permissionPreset: { id: permission.id, name: permission.displayName },
        pendingSelectionScopes: [],
      },
    };
    this.selectionsCache = result;
    this.selectionsCacheAt = Date.now();
    return result;
  }

  async sessionState(params) {
    const externalId = firstString(params.externalSessionId);
    const status = await this.readAgentStatus(externalId);
    const defaults = await this.selectionsFor(externalId);
    return {
      state: {
        sessionId: firstString(params.sessionId) || null,
        runtime: 'dsh',
        runtimeId: firstString(params.runtimeId) || this.runtimeInstanceId || 'pi-desktop',
        externalSessionId: externalId || null,
        status: status.running ? 'running' : 'idle',
        selections: defaults.selections,
        statusReason: null,
        metadata: defaults.metadata,
      },
    };
  }

  /** Selections for a session: user-updated values win over computed defaults. */
  async selectionsFor(externalId) {
    const stored = externalId ? this.selectionsBySession[externalId] : null;
    if (stored) return stored;
    return this.defaultSelections();
  }

  /**
   * Handle `session.selections.update` from the web composer. Record the new
   * model/permission selections so later state pushes and the idle heartbeat
   * do not reset the user's choice back to the defaults.
   */
  async updateSelections(params) {
    const externalId = firstString(params.externalSessionId, params.sessionId) || '';
    const incoming = params.selections && typeof params.selections === 'object' ? params.selections : {};
    const current = await this.selectionsFor(externalId);
    const selections = Object.assign({}, current.selections, incoming);
    const metadata = Object.assign({}, current.metadata, { pendingSelectionScopes: [] });
    if (firstString(incoming.permission)) {
      const mode = PERMISSION_MODES.find(
        (m) => protocolSelectionId('dsh', 'permission', { permission_id: m.id }) === selections.permission,
      );
      metadata.permissionPreset = mode ? { id: mode.id, name: mode.displayName } : { id: 'custom', name: null };
    }
    if (firstString(incoming.model)) {
      const resolved = this.resolveModelSelection(selections.model);
      if (resolved) {
        const model = (this.modelCache || []).find(
          (m) => (m.providerId === resolved.providerId && m.modelId === resolved.modelId) || m.id === resolved.modelId,
        );
        metadata.modelSelection = {
          model: model ? model.displayName : resolved.modelId,
          provider: model ? (model.providerName || model.providerId) : resolved.providerId,
          ...(resolved.thinkingLevel ? { reasoningEffort: reasoningLabel(resolved.thinkingLevel) } : {}),
        };
      }
    }
    const result = { selections, metadata };
    if (externalId) {
      this.selectionsBySession[externalId] = result;
      this.saveSelections();
    }
    await this.syncDesktopSelections(externalId);
    log('选择已更新: ' + brief(selections));
    return { ok: true };
  }
  /** Push a session snapshot (meta, messages, state) to the Agent Server. */
  async pushSnapshot(serverSessionId, externalId, title, prefetched, includeTurnEnded) {
    if (!serverSessionId || !externalId) return;
    const base = {
      sessionId: serverSessionId,
      runtime: 'dsh',
      runtimeId: this.runtimeInstanceId || 'dsh',
      externalSessionId: externalId,
    };
    const notifications = [];
    const meta = Object.assign({}, base, { lastActivityAt: new Date().toISOString(), metadata: { product: 'pi-desktop' } });
    if (title) meta.title = title;
    notifications.push({ method: 'session.meta.upsert', params: meta });
    let messages = Array.isArray(prefetched) ? prefetched : null;
    if (!messages) {
      try {
        messages = readTranscript(externalId);
      } catch (e) {
        log('读取会话记录失败: ' + (e?.message || e));
        messages = [];
      }
    }
    if (!this.seededSessions.has(externalId)) {
      this.seededSessions.add(externalId);
      for (const m of messages) {
        if (m.role === 'user') this.recordWebSent(m.texts.join('\n'));
      }
    }
    const built = buildTimelineItems(serverSessionId, externalId, messages, includeTurnEnded === true, this.orderStore, this.webSentHashes);
    this.saveOrderStore();
    const items = built.items;
    if (items.length) log('timeline 项样例: ' + brief(items[0]));
    for (const item of items) {
      notifications.push({
        method: 'timeline.itemUpsert',
        params: Object.assign({}, base, { item }),
      });
    }
    const status = await this.readAgentStatus(externalId);
    const defaults = await this.selectionsFor(externalId);
    notifications.push({
      method: 'session.state.updated',
      params: Object.assign({}, base, {
        status: status.running ? 'running' : 'idle',
        selections: defaults.selections,
        metadata: defaults.metadata,
      }),
    });
    if (includeTurnEnded && !status.running && messages.length) {
      const turnEndedParams = Object.assign({}, base, { outcome: 'completed', metadata: {} });
      if (built.lastTurnId) turnEndedParams.turnId = built.lastTurnId;
      notifications.push({
        method: 'session.turnEnded',
        params: turnEndedParams,
      });
    }
    if (includeTurnEnded && !status.running) {
      // Keep re-announcing idle while the session is idle: the web client may
      // hold a stale "running" status that disables the composer.
      this.heartbeatTarget = base;
      this.heartbeatTicks = 0;
      if (!this.idleHeartbeat) {
        this.idleHeartbeat = setInterval(() => {
          if (!this.heartbeatTarget) return;
          this.heartbeatTicks += 1;
          if (this.heartbeatTicks > 120) {
            this.stopIdleHeartbeat();
            return;
          }
          const target = this.heartbeatTarget;
          this.selectionsFor(target.externalSessionId || '').then((sel) => {
            this.ingestNotifications([{
              method: 'session.state.updated',
              params: Object.assign({}, target, {
                status: 'idle',
                selections: sel.selections || {},
                metadata: sel.metadata || {},
              }),
            }]).catch(() => {});
          }).catch(() => {});
        }, 10000);
        // Never let the heartbeat hold the process open by itself.
        if (this.idleHeartbeat.unref) this.idleHeartbeat.unref();
      }
    }
    log('同步会话快照: ' + messages.length + ' 条消息');
    await this.ingestNotifications(notifications);
  }

  stopIdleHeartbeat() {
    if (this.idleHeartbeat) clearInterval(this.idleHeartbeat);
    this.idleHeartbeat = null;
    this.heartbeatTarget = null;
    this.heartbeatTicks = 0;
  }

  /**
   * Watch a turn from start to finish. The host starts the turn a beat after
   * agent/prompt returns, so "idle" on the first tick is meaningless; wait for
   * a running sample (or a grace window) before trusting idle. Push the
   * snapshot whenever the transcript grows, and end with turnEnded only once
   * an assistant reply exists and the transcript has gone quiet.
   */
  watchTurn(serverSessionId, externalId, title) {
    if (!serverSessionId || !externalId) return;
    this.registerBinding(serverSessionId, externalId, title);
    this.activeWatch.add(externalId);
    this.stopIdleHeartbeat();
    let ticks = 0;
    let started = false;
    let lastCount = -1;
    let quietTicks = 0;
    const tick = async () => {
      ticks += 1;
      try {
        const status = await this.readAgentStatus(externalId);
        if (status.running) started = true;
        if (!started && ticks >= 20) started = true;
        let messages = [];
        try {
          messages = readTranscript(externalId);
        } catch (e) {
          messages = [];
        }
        const assistantCount = messages.filter((m) => m.role === 'assistant').length;
        if (messages.length !== lastCount) {
          lastCount = messages.length;
          quietTicks = 0;
          await this.pushSnapshot(serverSessionId, externalId, title, messages, false);
        } else {
          quietTicks += 1;
        }
        const settled = started && !status.running && quietTicks >= 2;
        if (settled && assistantCount > 0) {
          await this.pushSnapshot(serverSessionId, externalId, title, messages, true);
          this.reserveOrderSlot();
          this.activeWatch.delete(externalId);
          return;
        }
        if (settled && assistantCount === 0 && ticks >= 40) {
          await this.pushSnapshot(serverSessionId, externalId, title, messages, true);
          this.reserveOrderSlot();
          this.activeWatch.delete(externalId);
          return;
        }
      } catch (e) {
        log('会话监视失败: ' + (e?.message || e));
      }
      if (ticks < 400) setTimeout(tick, 3000);
      else this.activeWatch.delete(externalId);
    };
    setTimeout(tick, 3000);
  }

  /** Remember a server/external session pair so desktop-side turns sync. */
  registerBinding(serverSessionId, externalId, title) {
    if (!serverSessionId || !externalId) return;
    this.boundSessions[externalId] = {
      serverSessionId,
      title: title || null,
      sig: null,
      settledSig: null,
      quiet: 0,
    };
    this.ensureTranscriptWatcher();
  }

  /**
   * Poll bound sessions every 4s. The desktop client can continue a session
   * without notifying the server, so growth is detected from the transcript
   * file and pushed as a snapshot.
   */
  ensureTranscriptWatcher() {
    if (this.watchPoll) return;
    this.watchPoll = setInterval(() => {
      this.pollBoundSessions().catch(() => {});
    }, 4000);
    if (this.watchPoll.unref) this.watchPoll.unref();
  }

  /** Persist the orderSeq high-water mark so reloads keep numbering. */
  saveOrderStore() {
    try {
      const file = orderStorePath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(this.orderStore));
    } catch (e) {}
  }

  /**
   * Mirror web selections onto the desktop session. Called with seed=true
   * right after session/create (the create call already carries the fields),
   * otherwise only when the recorded values differ from what was applied.
   */
  async syncDesktopSelections(externalId, seed) {
    if (!externalId) return;
    const rec = this.selectionsBySession[externalId];
    if (!rec) return;
    const mode = PERMISSION_MODES.find(
      (m) => protocolSelectionId('dsh', 'permission', { permission_id: m.id }) === firstString(rec.selections.permission),
    );
    const permission = mode ? mode.id : null;
    const resolved = firstString(rec.selections.model)
      ? this.resolveModelSelection(firstString(rec.selections.model))
      : null;
    const modelKey = resolved && resolved.providerId ? resolved.providerId + '/' + resolved.modelId : null;
    const prev = this.desktopApplied[externalId];
    if (seed || (prev && prev.permission === permission && prev.modelKey === modelKey)) {
      this.desktopApplied[externalId] = { permission, modelKey };
      return;
    }
    const cfg = { mode: 'agent' };
    if (permission) cfg.permissionMode = permission;
    if (resolved) {
      cfg.providerId = resolved.providerId;
      cfg.modelId = resolved.modelId;
      if (resolved.thinkingLevel) cfg.thinkingLevel = resolved.thinkingLevel;
    }
    try {
      await desktopCall('session/configure', [externalId, cfg]);
    } catch (e) {
      if (!cfg.providerId) {
        log('桌面会话选择同步失败: ' + (e?.message || e));
        return;
      }
      try {
        await desktopCall('session/configure', [externalId, { mode: 'agent', permissionMode: permission }]);
      } catch (e2) {
        log('桌面会话选择同步失败: ' + (e2?.message || e2));
        return;
      }
    }
    this.desktopApplied[externalId] = { permission, modelKey };
    log('桌面会话选择已同步: ' + brief(cfg));
  }

  saveSelections() {
    try {
      const file = selectionsPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(this.selectionsBySession));
    } catch (e) {}
  }

  /**
   * Adopt permission-mode changes made on the desktop side so the pushed web
   * state never contradicts the desktop session config.
   */
  async adoptDesktopPermissions(externalId) {
    try {
      const got = await desktopCall('session/get', [externalId, { messageLimit: 1 }]);
      const mode = got && got.session ? firstString(got.session.permissionMode) : null;
      if (!mode) return;
      const known = PERMISSION_MODES.find((m) => m.id === mode);
      if (!known) return;
      const rec = this.selectionsBySession[externalId];
      if (!rec) return;
      const want = protocolSelectionId('dsh', 'permission', { permission_id: known.id });
      if (rec.selections.permission === want) return;
      rec.selections = Object.assign({}, rec.selections, { permission: want });
      rec.metadata = Object.assign({}, rec.metadata, {
        permissionPreset: { id: known.id, name: known.displayName },
        pendingSelectionScopes: [],
      });
      this.saveSelections();
      const applied = this.desktopApplied[externalId];
      if (applied) applied.permission = known.id;
      log('已采纳桌面权限模式: ' + known.id);
    } catch (e) {
      log('桌面权限模式采纳失败: ' + (e?.message || e));
    }
  }

  /** Remember a user message the web client stored, so we never duplicate it. */
  recordWebSent(text) {
    const hash = textHash(text);
    if (this.webSentHashes.includes(hash)) return;
    this.webSentHashes.push(hash);
    if (this.webSentHashes.length > 500) this.webSentHashes = this.webSentHashes.slice(-500);
    try {
      const file = webSentPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(this.webSentHashes));
    } catch (e) {}
  }

  /** Reserve the slot the next web user message will take (max + 1). */
  reserveOrderSlot() {
    this.orderStore.counter += 1;
    this.saveOrderStore();
  }

  async pollBoundSessions() {
    if (!this.connected) return;
    for (const externalId of Object.keys(this.boundSessions)) {
      if (this.activeWatch.has(externalId)) continue;
      const b = this.boundSessions[externalId];
      let messages = [];
      try {
        messages = readTranscript(externalId);
      } catch (e) {
        continue;
      }
      await this.adoptDesktopPermissions(externalId, b);
      const status = await this.readAgentStatus(externalId);
      const last = messages[messages.length - 1];
      const sig = messages.length + ':' + (last ? String(last.id) : '');
      if (sig !== b.sig) {
        b.sig = sig;
        b.quiet = 0;
        b.settledSig = null;
        await this.pushSnapshot(b.serverSessionId, externalId, b.title, messages, false);
        continue;
      }
      if (status.running) {
        b.quiet = 0;
        continue;
      }
      const hasAssistant = messages.some((m) => m.role === 'assistant');
      if (b.sig && hasAssistant && b.settledSig !== b.sig) {
        b.quiet += 1;
        if (b.quiet >= 2) {
          b.settledSig = b.sig;
          await this.pushSnapshot(b.serverSessionId, externalId, b.title, messages, true);
          this.reserveOrderSlot();
        }
      }
    }
  }

  async ingestNotifications(notifications) {
    if (!notifications.length || !this.accessToken) return;
    try {
      let res = await this.postIngest({ notifications });
      if (res.status === 401) {
        log('ingest 401，访问令牌已过期，重新认证');
        await this.authenticate();
        res = await this.postIngest({ notifications });
      }
      const data = (res && res.data) || {};
      log('ingest HTTP ' + (res && res.status) + ' 响应: ' + brief(data));
      const rejected = data.rejected;
      if (Array.isArray(rejected) && rejected.length) {
        log('ingest 被拒: ' + brief(rejected[0]));
      }
    } catch (e) {
      log('ingest 失败: ' + (e?.message || e));
    }
  }

  postIngest(body) {
    return requestJson(baseUrl() + '/api/v2/connector/ingest', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + this.accessToken },
      body,
      timeoutMs: 30000,
    });
  }

  async ingestSessions(sessions) {
    if (!sessions.length || !this.accessToken) return;
    const body = {
      notifications: sessions.map((s) => ({
        method: 'session.meta.upsert',
        params: Object.assign({}, s, { runtimeId: this.runtimeInstanceId || 'dsh' }),
      })),
    };
    try {
      let res = await this.postIngest(body);
      if (res.status === 401) {
        log('会话同步 401，访问令牌已过期，重新认证');
        await this.authenticate();
        res = await this.postIngest(body);
      }
    } catch (e) {
      log('会话同步失败: ' + (e?.message || e));
    }
  }

  /**
   * Deliver a prompt to a session. `session/collaboration/send` requires an
   * active agent tool invocation, so remote messages go through
   * `agent/prompt`. The host field is `content`; a channel rename is retried
   * once with `text`.
   */
  async sendPrompt(sessionId, content) {
    const attempts = [{ sessionId, content }, { sessionId, text: content }];
    let lastError = null;
    for (const args of attempts) {
      try {
        await desktopCall('agent/prompt', [args]);
        return;
      } catch (e) {
        lastError = e;
        const code = e?.code || e?.errorCode;
        if (code !== 'INVALID_PARAMS' && code !== 'INVALID_ARGUMENT') throw e;
      }
    }
    throw lastError || new Error('agent/prompt failed');
  }

  /** Map a catalog selectionId back to provider/model/thinkingLevel. */
  resolveModelSelection(selectionId) {
    for (const model of this.modelCache || []) {
      if (protocolSelectionId('dsh', 'model', { model_id: model.id, reasoning_id: null }) === selectionId) {
        return { providerId: model.providerId, modelId: model.modelId };
      }
      if (model.supportsReasoning) {
        for (const level of model.thinkingLevels) {
          if (protocolSelectionId('dsh', 'model', { model_id: model.id, reasoning_id: level }) === selectionId) {
            return { providerId: model.providerId, modelId: model.modelId, thinkingLevel: level };
          }
        }
      }
    }
    return null;
  }
  async createSession(params) {
    // `session/create` makes a session exactly like the desktop UI; the first
    // task is delivered with `agent/prompt`, same as a normal message.
    const input = {};
    const title = firstString(params.title, params.name);
    if (title) input.title = title;
    const projectPath = firstString(params.projectPath, params.cwd, params.project);
    if (projectPath) input.projectPath = projectPath;
    // Model selection: the mobile picker sends the catalog selectionId inside
    // `selections`, or a raw key. Resolve selectionId back to provider/model.
    const selections = params.selections && typeof params.selections === 'object' ? params.selections : null;
    const picked = selections ? firstString(selections.model, selections.modelKey, selections.modelId) : null;
    if (picked && picked.startsWith('sel_')) {
      const resolved = this.resolveModelSelection(picked);
      if (resolved) {
        if (resolved.providerId) input.providerId = resolved.providerId;
        if (resolved.modelId) input.modelId = resolved.modelId;
        if (resolved.thinkingLevel) input.thinkingLevel = resolved.thinkingLevel;
      }
    } else if (picked) {
      input.modelId = picked;
    }
    const modelKey = firstString(params.modelKey, params.model, params.modelId);
    if (modelKey && modelKey.includes('/')) {
      const slash = modelKey.indexOf('/');
      input.providerId = modelKey.slice(0, slash);
      input.modelId = modelKey.slice(slash + 1);
    } else if (modelKey) {
      input.modelId = modelKey;
    }
    const providerId = firstString(params.providerId, params.provider);
    if (providerId) input.providerId = providerId;
    const thinking = firstString(params.thinkingLevel, params.reasoningLevel, params.effort);
    if (thinking && THINKING_LEVELS.includes(thinking)) input.thinkingLevel = thinking;
    const permMode = selections ? PERMISSION_MODES.find(
      (m) => protocolSelectionId('dsh', 'permission', { permission_id: m.id }) === firstString(selections.permission),
    ) : null;
    if (permMode) input.permissionMode = permMode.id;
    log('session.create params: ' + brief(params));
    const r = await desktopCall('session/create', [input]);
    log('session/create returned: ' + brief(r));
    const session = (r && (r.session || r)) || {};
    const id = String(session.id || session.sessionId || '');
    if (!id) throw new Error('session/create did not return a session id');
    if (params.selections) {
      await this.updateSelections({ externalSessionId: id, selections: params.selections });
    }
    if (params.selections) {
      await this.syncDesktopSelections(id, true);
    }
    const content = params.task || params.content || params.text || '';
    if (content) {
      this.recordWebSent(content);
      await this.sendPrompt(id, content);
    }
    this.watchTurn(firstString(params.sessionId) || id, id, title);
    log('远程创建会话: ' + id + ' (server: ' + (firstString(params.sessionId) || '-') + ')');
    // The server binds the mobile draft to its own sessionId; the connector's
    // session id travels as externalSessionId. Returning the local id as
    // sessionId fails the mobile "session binding" check.
    return {
      sessionId: firstString(params.sessionId) || id,
      externalSessionId: id,
      runtime: 'dsh',
      runtimeId: firstString(params.runtimeId) || 'pi-desktop',
    };
  }

  async sendMessage(params) {
    const id = firstString(params.externalSessionId, params.sessionId);
    if (!id) throw new Error('sessionId required');
    const content = params.content || params.text || '';
    this.recordWebSent(content);
    if (params.selections) {
      await this.updateSelections({ externalSessionId: id, selections: params.selections });
    }
    await this.sendPrompt(id, content);
    this.watchTurn(firstString(params.sessionId), id, firstString(params.title));
    log('远程发送消息到会话 ' + id);
    return { ok: true };
  }

  async interrupt(params) {
    const id = firstString(params.externalSessionId, params.sessionId, params.session_id);
    if (!id) throw new Error('sessionId required');
    await desktopCall('agent/abort', [{ sessionId: id }]);
    log('远程中止会话 ' + id);
    return { ok: true };
  }

  async modelCatalogCached() {
    const now = Date.now();
    if (this.modelCache && this.modelCache.length && now - this.modelCacheAt < 60000) {
      return modelCatalog(this.modelCache);
    }
    let raw = null;
    let haveApi = false;
    try {
      if (typeof pi !== 'undefined' && pi.models && typeof pi.models.list === 'function') {
        haveApi = true;
        raw = await pi.models.list();
      }
    } catch (e) {
      log('读取模型失败: ' + (e?.message || e));
    }
    if (!haveApi) {
      // Last resort for hosts without pi.models; usually unavailable.
      raw = await desktopInvoke('models.list', []);
    }
    const models = normalizeModels(raw);
    if (models.length) {
      this.modelCache = models;
      this.modelCacheAt = now;
      log(`模型目录已更新: ${models.length} 个模型`);
    } else {
      log('模型目录为空：宿主未返回可用模型，回退默认条目');
    }
    return modelCatalog(models);
  }

  readDir(params) {
    const fs = require('fs');
    const path = require('path');
    const raw = typeof params.path === 'string' ? params.path : '';
    if (raw === '' && process.platform === 'win32') {
      const drives = [];
      for (let c = 67; c <= 90; c += 1) {
        const root = String.fromCharCode(c) + ':\\';
        try {
          fs.accessSync(root);
          drives.push({ name: root, path: root, type: 'directory', size: null });
        } catch (e) {}
      }
      return { path: '', entries: drives, truncated: false, targetPath: '', targetType: 'directory' };
    }
    const target = raw === '' ? process.cwd() : path.resolve(raw);
    const stat = fs.existsSync(target) ? fs.statSync(target) : null;
    const targetType = stat ? (stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other') : 'missing';
    const dir = stat && stat.isDirectory() ? target : path.dirname(target);
    const entries = [];
    for (const name of fs.readdirSync(dir).sort()) {
      const child = path.join(dir, name);
      try {
        const st = fs.statSync(child);
        entries.push({ name, path: child, type: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other', size: st.isFile() ? st.size : null });
      } catch (e) {}
      if (entries.length >= 500) break;
    }
    return { path: dir, entries, truncated: entries.length >= 500, targetPath: target, targetType };
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start();
    }, 5000);
  }

  stop() {
    this.stopIdleHeartbeat();
    if (this.watchPoll) clearInterval(this.watchPoll);
    this.watchPoll = null;
    this.stopped = true;
    this.connected = false;
    clearInterval(this.heartbeat);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

function getStatus() {
  return {
    connected: !!(connector && connector.connected),
    serverUrl: config.serverUrl,
    connectorId: config.connectorId,
    deviceName: config.deviceName,
    protocol: 'Agent Server 2.2.0',
    logs: logHistory.slice(),
  };
}

async function restart() {
  if (connector) connector.stop();
  connector = new Connector();
  await connector.start();
}

async function onLoad() {
  try {
    const stored = await pi.plugin.getSettings();
    if (stored && typeof stored === 'object') {
      config = { ...DEFAULT_CONFIG, ...stored };
    }
  } catch (e) {
    log('读取设置失败，使用默认值');
  }
  try {
    if (typeof pi.commands?.register === 'function') {
      await pi.commands.register({
        id: 'anywhere-v2.open',
        title: '远程助手 v2：打开面板',
        keywords: ['anywhere', 'remote', '远程'],
        category: 'Remote',
        run: async () => { await pi.ui.openPanel(); },
      });
    }
  } catch (e) {
    log('注册命令失败: ' + (e?.message || e));
  }
  log('插件就绪 (Agent Server 2.2.0)');
  restart().catch((e) => log('启动失败: ' + (e?.message || e)));
}

async function onPanelInvoke(channel, payload) {
  if (channel === 'anywhere.getStatus') return getStatus();

  if (channel === 'anywhere.saveConfig') {
    const next = payload && typeof payload === 'object' ? payload : {};
    config = { ...DEFAULT_CONFIG, ...next };
    await pi.plugin.setSettings(config);
    await restart();
    return { success: true };
  }

  if (channel === 'anywhere.disconnect') {
    if (connector) connector.stop();
    return { success: true };
  }

  throw new Error('unsupported panel channel: ' + channel);
}

async function onUnload() {
  if (connector) connector.stop();
  try {
    if (typeof pi.commands?.unregister === 'function') {
      await pi.commands.unregister('anywhere-v2.open');
    }
  } catch {}
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  // Exposed for offline tests only; the host uses the three hooks above.
  __internals: {
    Connector,
    normalizeModels,
    modelCatalog,
    protocolSelectionId,
    runtimeDescriptor,
    protocolCapabilitiesUpdated,
    canonicalJson,
    timelineContentHash,
  },
};
