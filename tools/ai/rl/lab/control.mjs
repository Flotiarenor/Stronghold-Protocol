// tools/ai/rl/lab/control.mjs — shared plumbing for the AI lab's local HTTP control plane.
//
// The legacy /__rec and /__lab routes stay owned by their launchers. This module removes the duplicated
// JSON/body/match-proxy plumbing and adds one opt-in adapter (/__ai/status and /__ai/action) for new panels.

export function sendJson(res, code, value) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

export async function readBody(req, limit = 4096) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw new Error('body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Call a method on the live match, through the version host's generic proxy when the room is hosted. */
export async function callMatch(room, method, args) {
  if (!room || !room.match) return { error: 'WRONG_PHASE', detail: 'no running match' };
  const m = room.match;
  try {
    if (m.hosted === true && typeof m._request === 'function') return await m._request(method, args);
    if (typeof m[method] === 'function') return await m[method](...args);
    return { error: 'WRONG_PHASE', detail: 'match does not expose this control method' };
  } catch (e) {
    return { error: 'INTERNAL', detail: String((e && e.message) || e) };
  }
}

export function publicAiLab(mode, actions) {
  return { schema: 'sp-ai-public/1', mode, actions: [...actions] };
}

const AI_PREFIX = '/__ai';

/**
 * Mount /__ai/status and /__ai/action in front of whatever request listeners the server already has.
 * Returns true from a handler when it owns the request. Old prefixes are delegated unchanged.
 *
 * `actions` maps an action name (not user-supplied code) to an async (args, body) => result function.
 * Authorisation remains the match host's job: callers must validate phase/seat and return the legacy
 * { error, detail } shape on refusal. The public capability list is display-only.
 */
export function mountAiApi(srv, { getStatus, actions = {} } = {}) {
  const previous = srv.server.listeners('request');
  srv.server.removeAllListeners('request');
  srv.server.on('request', (req, res) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { /* ignore */ }
    if (pathname !== AI_PREFIX && !pathname.startsWith(`${AI_PREFIX}/`)) {
      for (const h of previous) h.call(srv.server, req, res);
      return;
    }
    (async () => {
      try {
        if (pathname === `${AI_PREFIX}/status`) {
          if (req.method !== 'GET') { sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }); return; }
          sendJson(res, 200, await getStatus());
          return;
        }
        if (pathname === `${AI_PREFIX}/action`) {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' }); return; }
          let body;
          try { body = JSON.parse((await readBody(req)) || '{}'); }
          catch { sendJson(res, 400, { error: 'BAD_MSG', detail: 'invalid JSON body' }); return; }
          const action = body && body.action;
          if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(actions, action)) {
            sendJson(res, 400, { error: 'UNKNOWN_ACTION', detail: String(action || '') });
            return;
          }
          try {
            sendJson(res, 200, await actions[action](body.args && typeof body.args === 'object' ? body.args : {}, body));
          } catch (e) {
            sendJson(res, 500, { error: 'INTERNAL', detail: String((e && e.message) || e).slice(0, 600) });
          }
          return;
        }
        sendJson(res, 404, { error: 'NOT_FOUND' });
      } catch (e) {
        try { sendJson(res, 500, { error: 'INTERNAL', detail: String((e && e.message) || e) }); } catch { /* ignore */ }
      }
    })();
  });
}
