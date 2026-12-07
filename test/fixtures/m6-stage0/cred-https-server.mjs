#!/usr/bin/env node
// cred-https-server.mjs — 「测试凭据」探针的回环 HTTP(S) 服务。
// 仅监听 127.0.0.1，进程退出前由探针脚本负责 kill。
// 用法：
//   node cred-https-server.mjs plain <port>
//       明文 HTTP，任何请求回 200 + 短文本（用于「明文端口被说成 HTTPS」的用例）。
//   node cred-https-server.mjs basic <port> [user pass]
//       任何请求回 401 + WWW-Authenticate: Basic realm="m6-basic"；
//       若额外提供 user/pass，则该凭据匹配时回 200（仅为让 SVN 写出缓存条目、
//       借此观察 svn:realmstring 的真实格式，不用于正式用例）。
//   node cred-https-server.mjs https <port> <key.pem> <cert.pem> [user pass]
//       与 basic 相同的挑战逻辑（realm="m6-https"），但走 TLS。
// 明文数据打到 TLS 端口、TLS 数据打到明文端口时只记录 clientError，不崩溃。
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';

const args = process.argv.slice(2);
const mode = args[0];
const port = Number(args[1]);
if (!['plain', 'basic', 'https'].includes(mode) || !Number.isInteger(port)) {
  console.error('usage: node cred-https-server.mjs <plain|basic|https> <port> [key cert] [user pass]');
  process.exit(2);
}

let wantUser = null;
let wantPass = null;
let tlsOpts = null;
if (mode === 'https') {
  tlsOpts = { key: fs.readFileSync(args[2]), cert: fs.readFileSync(args[3]) };
  if (args.length >= 6) {
    wantUser = args[4];
    wantPass = args[5];
  }
} else if (mode === 'basic' && args.length >= 4) {
  wantUser = args[2];
  wantPass = args[3];
}

const realm = mode === 'basic' ? 'm6-basic' : 'm6-https';

const challenge = (req, res) => {
  const h = req.headers.authorization || '';
  let matched = false;
  if (wantUser && h.startsWith('Basic ')) {
    const dec = Buffer.from(h.slice(6), 'base64').toString();
    const idx = dec.indexOf(':');
    matched = dec.slice(0, idx) === wantUser && dec.slice(idx + 1) === wantPass;
  }
  if (matched) {
    // 返回可解析的最小 XML，确保 SVN 认证成功并落缓存条目。
    res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
    res.end('<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:"/>\n');
  } else {
    res.writeHead(401, {
      'WWW-Authenticate': `Basic realm="${realm}"`,
      'Content-Type': 'text/plain',
    });
    res.end('401 Unauthorized\n');
  }
};

let server;
if (mode === 'https') {
  server = https.createServer(tlsOpts, challenge);
  server.on('tlsClientError', (err) => {
    console.error(`[https:${port}] tlsClientError: ${err.code || ''} ${err.message}`);
  });
} else if (mode === 'basic') {
  server = http.createServer(challenge);
} else {
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('plain-http-ok\n');
  });
}

server.on('clientError', (err, socket) => {
  console.error(`[${mode}:${port}] clientError: ${err.code || ''} ${err.message}`);
  if (socket.writable) socket.end();
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[${mode}] listening on 127.0.0.1:${port} realm=${realm}`);
});
