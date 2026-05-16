export function getBearerToken(request) {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (match) return match[1];

  const url = new URL(request.url);
  const queryToken = url.searchParams.get('admin_token') || url.searchParams.get('token');
  if (queryToken) return queryToken;

  const protocol = request.headers.get('Sec-WebSocket-Protocol') || '';
  const protocolToken = protocol
    .split(',')
    .map((part) => part.trim())
    .find((part) => part.startsWith('bearer.'));
  return protocolToken ? protocolToken.slice('bearer.'.length) : null;
}

async function constantTimeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) {
    return false;
  }

  const encoder = new TextEncoder();
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(left)),
    crypto.subtle.digest('SHA-256', encoder.encode(right))
  ]);
  const leftBytes = new Uint8Array(leftHash);
  const rightBytes = new Uint8Array(rightHash);
  let diff = leftBytes.length ^ rightBytes.length;
  for (let i = 0; i < Math.max(leftBytes.length, rightBytes.length); i += 1) {
    diff |= (leftBytes[i] || 0) ^ (rightBytes[i] || 0);
  }
  return diff === 0;
}

export async function requireIngestAuth(request, env) {
  const token = getBearerToken(request);
  if (!(await constantTimeEqual(token, env?.INGEST_TOKEN))) {
    return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'Unauthorized' } }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  return null;
}

export async function requireAdminAuth(request, env) {
  if (!env?.ADMIN_API_TOKEN) {
    return new Response(JSON.stringify({ error: { code: 'admin_auth_not_configured', message: 'ADMIN_API_TOKEN is not configured on this Worker' } }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  const token = getBearerToken(request);
  if (!(await constantTimeEqual(token, env.ADMIN_API_TOKEN))) {
    return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'Unauthorized' } }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  return null;
}
