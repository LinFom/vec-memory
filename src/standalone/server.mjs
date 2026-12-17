import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createService } from './service.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const LOOPBACK_ADDR = address => {
  const value = String(address || '').replace(/^::ffff:/, '');
  return value === '127.0.0.1' || value === '::1';
};
/** 免凭据模式只能挂在回环地址上；否则开关等于把管理面交给局域网。 */
export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || '').toLowerCase());
}

export function createStandaloneServer(options) {
  if(options.embedOrigins!=null&&!Array.isArray(options.embedOrigins))throw Error('Embedding origins must be an array');
  const embedOrigins=[...new Set((options.embedOrigins||[]).map(value=>{
    let url;try{url=new URL(value);}catch{throw Error('Invalid embedding origin');}
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('Invalid embedding origin');
    return url.origin;
  }))];
  const service = createService({...options, localAdmin: options.localAdmin === true});
  const server = http.createServer(async (req, res) => {
    const local = LOOPBACK_ADDR(req.socket.remoteAddress);
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health') {
        if(embedOrigins.includes(req.headers.origin)){res.setHeader('access-control-allow-origin',req.headers.origin);res.setHeader('vary','Origin');}
        return send(200, { status: 'ok', service: 'vec-memory', protocolVersion: 1 });
      }
      // Static pages live on a fixed allowlist so no arbitrary file is reachable.
      const ASSETS=['recall-review.js','person-names.js','review.js','continuity-page.js','galaxy-page.mjs','galaxy-renderer.mjs','galaxy-layout.mjs','galaxy.css','vendor/three/three.module.js','vendor/three/three.core.js','vendor/three/OrbitControls.js'];
      const asset=ASSETS.find(a=>url.pathname==='/'+a);
      const pages = new Map([['/', 'standalone.html'], ['/standalone.html', 'standalone.html'], ['/standalone-raw.html', 'standalone-raw.html'], ['/person.html', 'standalone-person.html'], ['/review.html', 'standalone-review.html']]);
      const file = asset || pages.get(url.pathname);
      if (file && req.method === 'GET') {
        const diskPath = fileURLToPath(new URL('../../web/' + file, import.meta.url));
        const stat = fs.statSync(diskPath, {bigint:true});
        const etag = `W/"${stat.size}-${stat.mtimeNs}"`;
        const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : 'text/javascript';
        res.setHeader('Content-Type', type + '; charset=utf-8');
        res.setHeader('Cache-Control', 'private, no-cache');
        res.setHeader('ETag', etag);
        if (type === 'text/html') {
          const ancestors = embedOrigins.length ? "'self' " + embedOrigins.join(' ') : "'none'";
          res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors " + ancestors);
        }
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304);
          return res.end();
        }
        return res.end(fs.readFileSync(diskPath));
      }
      if (req.headers.origin) {
        const expected = `${req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers.host}`;
        if (req.headers.origin !== expected) return send(403, { ok: false, code: 'ORIGIN_DENIED', error: 'Same-origin requests required' });
      }
      let body = {};
      if (req.method === 'POST' && url.pathname === '/api/v1/admin/backups' && String(req.headers['content-type']).startsWith('application/octet-stream')) {
        const token = /^Bearer (\S+)$/i.exec(req.headers.authorization || '')?.[1];
        const auth = await service.handle({method:'GET',path:'/api/v1/admin/spaces',token,local});
        if (auth.status !== 200) return send(auth.status,auth.body);
        // 上传也不再整体进内存：先流式落到临时文件，服务层校验通过才改成正式文件名。
        const dir = path.join(options.root, 'backups'); fs.mkdirSync(dir, {recursive:true});
        const uploadPath = path.join(dir, '.upload-' + randomUUID() + '.part');
        const out = fs.createWriteStream(uploadPath, {flags:'wx', mode:0o600});
        let size = 0, overflow = false;
        try {
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 8 * 1024 * 1024 * 1024) { overflow = true; break; }
            if (!out.write(chunk)) await new Promise(resolve => out.once('drain', resolve));
          }
          await new Promise((resolve, reject) => { out.once('error', reject); out.end(resolve); });
        } catch (error) {
          out.destroy(); fs.rmSync(uploadPath, {force:true});
          return send(500, {ok:false, code:'UPLOAD_FAILED', error:'Upload failed: ' + error.message});
        }
        if (overflow) { fs.rmSync(uploadPath, {force:true}); return send(413,{ok:false,code:'BODY_TOO_LARGE',error:'Maximum backup size is 8 GiB'}); }
        // Passwords travel in a request header, never in a URL or access log.
        const result=await service.handle({method:'POST',path:url.pathname,token,local,body:{uploadPath,password:req.headers['x-backup-password']?Buffer.from(req.headers['x-backup-password'],'base64').toString('utf8'):undefined}});
        if (result.status !== 200) fs.rmSync(uploadPath, {force:true});
        return send(result.status,result.body);
      }
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return send(415, { ok: false, code: 'JSON_REQUIRED', error: 'application/json required' });
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 4 * 1024 * 1024) { send(413, { ok: false, code: 'BODY_TOO_LARGE', error: 'Maximum body size is 4 MiB' }); return; } chunks.push(chunk); }
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON' }); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { ok: false, code: 'INVALID_ARGUMENT', error: 'JSON object required' });
      }
      const token = /^Bearer (\S+)$/i.exec(req.headers.authorization || '')?.[1];
      const result = await service.handle({ method: req.method, path: req.url, body, token, local });
      if (result.stream) {
        res.writeHead(result.status,{'content-type':'application/octet-stream','content-disposition':`attachment; filename="${result.filename}"`,'content-length':result.size,'cache-control':'no-store'});
        const stream = result.stream();
        stream.on('error', () => res.destroy());
        return stream.pipe(res);
      }
      if (result.binary) {res.writeHead(result.status,{'content-type':'application/octet-stream','content-disposition':`attachment; filename="${result.filename}"`,'cache-control':'no-store'});return res.end(result.binary);}
      send(result.status, result.body);
    } catch { if (!res.headersSent) send(500, { ok: false, code: 'INTERNAL_ERROR', error: 'Internal service error' }); else res.end(); }
  });
  server.on('close', () => void service.close());
  return { server, service, async close() { await new Promise(resolve => server.close(resolve)); await service.close(); } };
}
