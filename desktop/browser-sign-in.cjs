const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:http');

const secret = () => randomBytes(32).toString('base64url');
const validSecret = /^[A-Za-z0-9_-]{43}$/;
const stopped = signal => new Error(signal.reason?.name === 'TimeoutError'
  ? 'Die Anmeldung hat zu lange gedauert. Starte sie in der App erneut.'
  : 'Die Anmeldung wurde abgebrochen.');

async function requestDesktopSignIn(origin, step, body, signal) {
  const response = await fetch(new URL(`/api/desktop/${step}`, origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (response.status === 503) throw Error('Die Desktop-Anmeldung ist gerade nicht verfügbar. Bitte versuche es später erneut.');
  if (!response.ok) throw Error('Die Desktop-Anmeldung konnte nicht abgeschlossen werden. Starte sie erneut.');
  return response.json();
}

async function exchangeDesktopCode(origin, attempt, code, verifier, signal) {
  const { session } = await requestDesktopSignIn(origin, 'exchange', { attempt, code, verifier }, signal);
  const bounded = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
  if (!session || !bounded(session.uid, 128) || !bounded(session.idToken, 8192) || !bounded(session.refreshToken, 8192) ||
      !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= Date.now())
    throw Error('Die Antwort zur Desktop-Anmeldung war ungültig. Starte sie erneut.');
  return { uid: session.uid, idToken: session.idToken, refreshToken: session.refreshToken, expiresAt: session.expiresAt };
}

/** The verifier and loopback listener belong to this explicit login attempt only. */
async function browserSignIn(origin, openBrowser, exchange, cancel, register = async (challenge, signal) =>
  (await requestDesktopSignIn(origin, 'start', { challenge }, signal)).attempt) {
  const signal = AbortSignal.any([AbortSignal.timeout(240_000), ...(cancel ? [cancel] : [])]);
  const state = secret();
  const verifier = secret();
  const server = createServer({ headersTimeout: 4_000, requestTimeout: 5_000, keepAliveTimeout: 500 });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const port = server.address().port;
    const host = `127.0.0.1:${port}`;
    const attempt = await register(createHash('sha256').update(verifier).digest('base64url'), signal);
    signal.throwIfAborted();
    if (typeof attempt !== 'string' || !validSecret.test(attempt)) throw Error('Die Desktop-Anmeldung konnte nicht gestartet werden.');
    const prompt = new URL('/desktop/approve', origin);
    prompt.search = new URLSearchParams({ port: String(port), state, attempt });
    // Dedicated envelope key; the URL fragment is not sent to the web server.
    prompt.hash = new URLSearchParams({ key: createHash('sha256').update(`cheatmeet:desktop-session:v1:${verifier}`).digest('base64url') });
    return await new Promise((resolve, reject) => {
      let claimed = false;
      const abort = () => reject(stopped(signal));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) return abort();
      server.on('request', (request, reply) => {
        reply.setHeader('Content-Type', 'text/plain; charset=utf-8');
        reply.setHeader('Cache-Control', 'no-store');
        reply.setHeader('Referrer-Policy', 'no-referrer');
        reply.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
        reply.setHeader('Connection', 'close');
        const send = (status, message, done) => { reply.statusCode = status; reply.end(message, done); };
        if (request.method !== 'GET' || request.headers.host !== host || !request.url?.startsWith('/desktop-auth?') || request.url.length > 512)
          return send(404, 'Diese Seite ist nicht verfügbar.');
        const callback = new URL(request.url, `http://${host}`);
        const params = callback.searchParams;
        if (params.getAll('state').length !== 1 || params.get('state') !== state)
          return send(400, 'Diese Anmeldung gehört nicht zur offenen App.');
        if (claimed || signal.aborted) return send(409, 'Diese Anmeldung ist nicht mehr offen.');
        if (params.has('cancel') && !params.has('code')) {
          claimed = true;
          return send(200, 'Anmeldung abgebrochen. Du kannst zum Programm zurückkehren.', () => reject(new Error('Die Anmeldung wurde abgebrochen.')));
        }
        const code = params.get('code');
        if (params.getAll('code').length !== 1 || !validSecret.test(code || ''))
          return send(400, 'Diese Anmeldung ist ungültig.');
        claimed = true;
        void exchange(attempt, code, verifier, signal).then(session => {
          if (!signal.aborted) send(200, 'Anmeldung bestätigt. Du kannst zu CheatMeet zurückkehren.', () => resolve(session));
        }, () => {
          if (!signal.aborted) send(400, 'Anmeldung nicht abgeschlossen. Starte sie in CheatMeet erneut.', () => reject(new Error('Die Desktop-Anmeldung konnte nicht abgeschlossen werden. Starte sie erneut.')));
        });
      });
      void Promise.resolve().then(() => { signal.throwIfAborted(); return openBrowser(prompt.href); })
        .catch(() => reject(new Error('Der Browser konnte nicht geöffnet werden. Starte die Anmeldung erneut.')));
    });
  } catch (error) {
    if (signal.aborted) throw stopped(signal);
    throw error;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

module.exports = { browserSignIn, exchangeDesktopCode };
