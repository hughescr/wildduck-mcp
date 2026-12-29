import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactKey, differences, type JsonObject, readSettings, render, serialize, sha256Hex, targetOf } from '../scripts/cfn-template';

const root = join(import.meta.dir, '..');
const scratch = mkdtempSync(join(tmpdir(), 'cfn-template-test-'));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

const ENV = {
    AWS_DEPLOYMENT_BUCKET_NAME: 'wildduck-mcp-artifacts-example', AWS_EXECUTION_ROLE_ARN: 'arn:aws:iam::111122223333:role/wildduck-mcp-prod-execution',
    AUTH_KEYRING_PARAMETER: '/wildduck-mcp/prod/auth-keyring', WILDDUCK_DOT_AS_PLUS: 'true', WILDDUCK_STRIP_REPLY_SUFFIX: 'true',
};
const settings = readSettings(ENV);
const SHA = 'a'.repeat(64);

/**
 * The fixture is the complete template of the live stack, with an example bucket and account. A
 * different logical id, type or property of the credentials table, the Function URL or its
 * permissions would replace that resource or be refused by the deployment.
 */
test('the render is exactly the known template', () => {
    const known = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'app-template.json'), 'utf8')) as JsonObject;
    expect(render(settings, artifactKey(SHA))).toEqual(known as ReturnType<typeof render>);
});

test('the settings reach the function', () => {
    const template = render(readSettings({ ...ENV, WILDDUCK_DOT_AS_PLUS: undefined, WILDDUCK_STRIP_REPLY_SUFFIX: 'false' }), 'key');
    expect(template.Resources.ApiLambdaFunction).toMatchObject({ Properties: { Role: ENV.AWS_EXECUTION_ROLE_ARN, Environment: { Variables: { WILDDUCK_DOT_AS_PLUS: 'false', WILDDUCK_STRIP_REPLY_SUFFIX: 'false', AUTH_KEYRING_PARAMETER: ENV.AUTH_KEYRING_PARAMETER } } } });
});

test('wrong settings are refused, with or without placeholders; missing ones only without', () => {
    for (const [name, value, message] of [
        ['AWS_EXECUTION_ROLE_ARN', 'arn:aws:iam::111122223333:role/other', 'AWS_EXECUTION_ROLE_ARN'], ['AUTH_KEYRING_PARAMETER', '/other', 'keyring'],
        ['WILDDUCK_DOT_AS_PLUS', 'yes', 'WILDDUCK_DOT_AS_PLUS'], ['WILDDUCK_STRIP_REPLY_SUFFIX', '1', 'WILDDUCK_STRIP_REPLY_SUFFIX'],
    ] as const) {
        for (const placeholders of [false, true]) { expect(() => readSettings({ ...ENV, [name]: value }, placeholders)).toThrow(message); }
    }
    for (const name of ['AWS_DEPLOYMENT_BUCKET_NAME', 'AWS_EXECUTION_ROLE_ARN', 'AUTH_KEYRING_PARAMETER']) {
        // GitHub passes a missing variable as an empty string.
        expect(() => readSettings({ ...ENV, [name]: '' })).toThrow(`${name} is not set`);
        const template = render(readSettings({ ...ENV, [name]: '' }, true), 'key');
        expect(() => targetOf(template)).toThrow();
    }
    expect(targetOf(render(settings, 'key'))).toEqual({ bucket: ENV.AWS_DEPLOYMENT_BUCKET_NAME, key: 'key', account: '111122223333' });
});

test('the code location is exactly a bucket and a key', () => {
    for (const code of [{ S3ObjectVersion: 'v1' }, { ZipFile: 'x' }, { S3Key: undefined }]) {
        const template = render(settings, 'key');
        const { Properties: properties } = template.Resources.ApiLambdaFunction as { Properties: JsonObject };
        properties.Code = { ...properties.Code as JsonObject, ...code };
        expect(() => targetOf(template)).toThrow('exactly S3Bucket and S3Key');
    }
});

test('the comparison reports every difference with its path, and ignores the order of keys', () => {
    expect(differences({ a: 1, b: [{ c: null }] }, { b: [{ c: null }], a: 1 })).toEqual([]);
    expect(differences({ a: { b: 'x' }, list: [1, { c: 2 }], gone: null }, { a: { b: 'y' }, list: [1, { c: 3 }], added: {} })).toEqual([
        'a.b: live "x", rendered "y"', 'list[1].c: live 2, rendered 3', 'gone: live null, rendered (absent)', 'added: live (absent), rendered {}',
    ]);
    expect(differences([1, 2], [1], 'Tags')).toEqual(['Tags: live [1,2], rendered [1]']);
    expect(differences({}, [], 'x')).toHaveLength(1);
});

const run = (script: string, args: string[], env: Record<string, string>) => {
    const result = Bun.spawnSync([process.execPath, '--no-install', join(root, 'scripts', script), ...args], { cwd: scratch, env });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};

test('the render command names the zip by its digest and writes the template; placeholders need the flag', () => {
    const zip = join(scratch, 'function.zip');
    const out = join(scratch, 'template.json');
    writeFileSync(zip, 'zip bytes');
    expect(run('cfn-template.ts', ['--zip', zip, '--out', out], ENV)).toMatchObject({ code: 0, err: '' });
    expect(readFileSync(out, 'utf8')).toBe(serialize(render(settings, artifactKey(sha256Hex('zip bytes')))));
    expect(run('cfn-template.ts', ['--zip', zip, '--out', out], {})).toMatchObject({ code: 1, err: 'cfn-template: AWS_DEPLOYMENT_BUCKET_NAME is not set\n' });
    expect(run('cfn-template.ts', ['--zip', zip, '--out', out, '--allow-placeholders'], {}).code).toBe(0);
});