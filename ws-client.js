'use strict';

const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');

function requestJson(urlStr, options = {}) {
  const { method = 'GET', headers = {}, body, timeoutMs = 15000, retries = 1 } = options;
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const attempt = (left) => {
      const opts = {
        method,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        headers: { ...headers },
        timeout: timeoutMs,
      };
      if (payload !== null) {
        opts.headers['Content-Type'] = 'application/json';
        opts.headers['Content-Length'] = Buffer.byteLength(payload);
      }
      const req = mod.request(opts, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try { data = text ? JSON.parse(text) : null; } catch { data = text; }
          resolve({ status: res.statusCode, headers: res.headers, data, text });
        });
      });
      req.on('timeout', () => req.destroy(new Error('request timeout')));
      req.on('error', (err) => {
        if (left > 0) setTimeout(() => attempt(left - 1), 1000);
        else reject(err);
      });
      if (payload !== null) req.write(payload);
      req.end();
    };
    attempt(retries);
  });
}

class WsClient {
  constructor(options) {
    this.url = options.url;
    this.headers = options.headers || {};
    this.onMessage = options.onMessage || (() => {});
    this.onClose = options.onClose || (() => {});
    this.onError = options.onError || (() => {});
    this.onOpen = options.onOpen || (() => {});
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragOpcode = 0;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const u = new URL(this.url);
      const mod = u.protocol === 'wss:' ? https : http;
      const key = crypto.randomBytes(16).toString('base64');
      const req = mod.request({
        hostname: u.hostname,
        port: u.port || (u.protocol === 'wss:' ? 443 : 80),
        path: u.pathname + u.search,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
          ...this.headers,
        },
      });
      req.on('upgrade', (res, socket, head) => {
        this.socket = socket;
        socket.setNoDelay(true);
        socket.on('data', (chunk) => this._onData(chunk));
        socket.on('error', (err) => this.onError(err));
        socket.on('close', () => { this.closed = true; this.onClose(); });
        if (head && head.length) this._onData(head);
        this.onOpen();
        resolve();
      });
      req.on('response', (res) => {
        reject(new Error('Unexpected server response: ' + res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (true) {
      const b = this.buffer;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(b.readBigUInt64BE(2));
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (b.length < offset + 4) return;
        mask = b.slice(offset, offset + 4);
        offset += 4;
      }
      if (b.length < offset + len) return;
      let payload = Buffer.from(b.slice(offset, offset + len));
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      this.buffer = b.slice(offset + len);
      this._frame(fin, opcode, payload);
    }
  }

  _frame(fin, opcode, payload) {
    if (opcode === 0x8) {
      this._sendFrame(0x8, Buffer.alloc(0));
      this.close();
      return;
    }
    if (opcode === 0x9) {
      this._sendFrame(0xa, payload);
      return;
    }
    if (opcode === 0xa) return;
    if (opcode === 0x0) {
      this.fragments.push(payload);
      if (!fin) return;
      const full = Buffer.concat(this.fragments);
      this.fragments = [];
      this._dispatch(this.fragOpcode, full);
      return;
    }
    if (!fin) {
      this.fragOpcode = opcode;
      this.fragments = [payload];
      return;
    }
    this._dispatch(opcode, payload);
  }

  _dispatch(opcode, payload) {
    if (opcode !== 0x1) return;
    const text = payload.toString('utf8');
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    this.onMessage(msg);
  }

  _sendFrame(opcode, payload) {
    if (!this.socket || this.closed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const mask = crypto.randomBytes(4);
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  send(obj) {
    this._sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket && this.socket.end(); } catch {}
  }
}

module.exports = { requestJson, WsClient };
