import { t } from './i18n.js';

/** The text for an error code of the server ("exists", "unauthorized", ...); the code itself when it has no translation. */
const describe = (code) => {
  const key = 'api.error.' + code;
  const text = t(key);
  return text === key ? code : text;
};

export class ApiError extends Error {
  constructor(status, body) {
    super(typeof body?.error === 'string' ? describe(body.error) : 'HTTP ' + status);
    this.status = status;
    this.body = body;
  }
}

export async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, { error: 'offline' }); // the server stopped or the network is down
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

/** Follows a job live (Server-Sent Events). Returns a function that stops listening. */
export function followJob(id, { onOutput, onStatus }) {
  const es = new EventSource('/api/jobs/' + id + '/events');
  es.addEventListener('output', (e) => onOutput(JSON.parse(e.data)));
  es.addEventListener('status', (e) => {
    const status = JSON.parse(e.data);
    onStatus(status);
    if (status !== 'running') es.close();
  });
  return () => es.close();
}
