import { expect, test } from 'bun:test';
import type { LambdaEvent, LambdaContext } from '@hono/aws-lambda';
import { createApp } from '../src/app';
import { createLambdaHandler, handler } from '../src/handler';
import { loadConfig } from '../src/config';
export function lambdaEvent(path: string, method = 'GET', body?: string): Extract<LambdaEvent, { rawPath: string }> {
    const url = new URL(path, 'https://service.example');
    return { version: '2.0', routeKey: '$default', rawPath: url.pathname, rawQueryString: url.search.slice(1), headers: { host: 'service.example', 'content-type': 'application/json' }, requestContext: { accountId: 'test', apiId: 'test', authentication: null, authorizer: {}, domainName: 'service.example', domainPrefix: 'example', requestId: 'test', routeKey: '$default', stage: '$default', time: '', timeEpoch: 0, http: { method, path: url.pathname, protocol: 'HTTP/1.1', sourceIp: '127.0.0.1', userAgent: 'test' } }, isBase64Encoded: false, body: body ?? null };
}
test('unconfigured production Lambda fails closed without consulting AWS', async () => {
    expect((await handler(lambdaEvent('/healthz'), {} as LambdaContext)).statusCode).toBe(200);
    for (const path of ['/readyz', '/mcp', '/authorize', '/.well-known/oauth-authorization-server']) { expect((await handler(lambdaEvent(path), {} as LambdaContext)).statusCode).toBe(503); }
});
test('configured discovery and missing bearer need no secret access', async () => {
    const app = createApp({ config: { publicBaseUrl: 'https://service.example' }, runtime: async () => { throw new Error('must not load'); } });
    expect((await app.request('/.well-known/oauth-authorization-server')).status).toBe(200);
    const supported = (await (await app.request('/.well-known/oauth-protected-resource/mcp')).json()).scopes_supported.join(' '); expect(supported).toBe('profile mail:read mail:modify mail:draft mail:send');
    const metadata = 'resource_metadata="https://service.example/.well-known/oauth-protected-resource/mcp"'; const scope = `scope="${supported}"`;
    // An error is named only when a Bearer token was sent; the body always repeats the header.
    for (const [authorization, expected] of [[undefined, `Bearer ${metadata}, ${scope}`], ['Basic dXNlcjpwYXNz', `Bearer ${metadata}, ${scope}`], ['Bearer', `Bearer ${metadata}, ${scope}`], ['Bearer not a token', `Bearer ${metadata}, error="invalid_token", ${scope}`]] as const) {
        for (const method of ['GET', 'POST', 'DELETE']) {
            const result = await app.request('/mcp', { method, headers: authorization === undefined ? {} : { authorization } });
            expect([method, authorization, result.status, result.headers.get('www-authenticate')]).toEqual([method, authorization, 401, expected]);
            expect(await result.json()).toEqual({ error: 'invalid_token', _meta: { 'mcp/www_authenticate': [expected] } });
        }
    }
});
test('a method other than POST with a token is answered 405 without secrets, database or upstream work', async () => {
    let loads = 0; const app = createApp({ config: { publicBaseUrl: 'https://service.example' }, runtime: async () => { loads++; throw new Error('must not load'); } });
    const invoke = createLambdaHandler(app);
    for (const method of ['GET', 'DELETE', 'PUT']) {
        const event = lambdaEvent('/mcp', method); event.headers['authorization'] = 'Bearer any-token'; event.headers['accept'] = 'text/event-stream';
        const result = await invoke(event); expect([method, result.statusCode, result.headers?.['allow'], result.headers?.['access-control-allow-origin']]).toEqual([method, 405, 'POST', '*']);
        expect(JSON.parse(result.body)).toEqual({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
    }
    expect(loads).toBe(0);
});
test('oversized MCP bodies are bounded', async () => { expect((await createApp().request('/mcp', { method: 'POST', body: 'x'.repeat(5 * 1024 * 1024 + 1) })).status).toBe(413); });
test.each(['http://example.com', 'https://user:password@example.com', 'https://example.com/path', 'https://example.com?secret=value'])('reject unsafe issuer %s', value => { expect(() => loadConfig({ PUBLIC_BASE_URL: value })).toThrow(); });
