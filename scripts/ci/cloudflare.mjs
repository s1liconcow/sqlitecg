// Cloudflare Code Mode supplies accountId for a single authorized account.
// The token is only used as a bearer header, never in the code sent to MCP.
export async function execute(token, account, code) {
  const headers = {
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    Authorization: 'Bearer ' + token,
  };
  async function rpc(id, method, params) {
    const response = await fetch('https://mcp.cloudflare.com/mcp', {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      redirect: 'error', signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`Cloudflare MCP ${method} failed (HTTP ${response.status})`);
    const session = response.headers.get('mcp-session-id');
    if (session) headers['Mcp-Session-Id'] = session;
    const raw = await response.text();
    if (!id) return;
    const message = response.headers.get('content-type')?.includes('text/event-stream')
      ? raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)))
        .find(event => event.id === id)
      : JSON.parse(raw);
    if (!message?.result || message.result.isError) {
      throw new Error(`Cloudflare MCP ${method} failed: ` +
        (message?.error?.message ?? message?.result?.content?.[0]?.text ?? 'No response'));
    }
    return message.result;
  }
  const init = await rpc(1, 'initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sqlitecg', version: '1' },
  });
  headers['MCP-Protocol-Version'] = init.protocolVersion;
  await rpc(undefined, 'notifications/initialized', {});
  const result = await rpc(2, 'tools/call', { name: 'execute', arguments: { code, account_id: account || undefined } });
  return JSON.parse(result.content[0].text);
}

export async function createPublicBucket(token, account, bucket) {
  return execute(token, account, `async () => {
    const path = '/accounts/' + accountId + '/r2/buckets';
    const name = ${JSON.stringify(bucket)};
    const list = await cloudflare.request({ method: 'GET', path, query: { name_contains: name } });
    if (!list.success || list.result.buckets.length || list.result_info?.cursor) {
      throw new Error('Choose an unused R2 bucket name. Existing buckets will not be made public.');
    }
    const created = await cloudflare.request({ method: 'POST', path, body: { name } });
    if (!created.success || created.result.name !== name) throw new Error('Bucket creation failed');
    const managed = await cloudflare.request({
      method: 'PUT', path: path + '/' + name + '/domains/managed', body: { enabled: true }
    });
    if (!managed.success || !managed.result.enabled) throw new Error('Public access failed');
    return { accountId, domain: managed.result.domain };
  }`);
}
