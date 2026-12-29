import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareTemplates, renderTakeover } from '../scripts/cfn-equivalence';
import { artifactKey, type JsonObject, readSettings, render, serialize, sha256Hex, targetOf } from '../scripts/cfn-template';

const root = join(import.meta.dir, '..');
const scratch = mkdtempSync(join(tmpdir(), 'cfn-template-test-'));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

const ENV = {
    AWS_DEPLOYMENT_BUCKET_NAME: 'wildduck-mcp-artifacts-example', AWS_EXECUTION_ROLE_ARN: 'arn:aws:iam::111122223333:role/wildduck-mcp-prod-execution',
    AUTH_KEYRING_PARAMETER: '/wildduck-mcp/prod/auth-keyring', WILDDUCK_DOT_AS_PLUS: 'true', WILDDUCK_STRIP_REPLY_SUFFIX: 'true',
};
const settings = readSettings(ENV);
const SHA = 'a'.repeat(64);
const liveFile = join(import.meta.dir, 'fixtures', 'live-template.json');
/** A fresh copy of the template that the Serverless Framework deployed (account and bucket name replaced). */
const liveTemplate = () => JSON.parse(readFileSync(liveFile, 'utf8')) as { Description: string; Resources: Record<string, { Type: string; Properties: JsonObject }>; Outputs: Record<string, JsonObject> };

test('a normal render holds the live resources with the new code location, without a published version or exports', () => {
    const template = render(settings, artifactKey(SHA));
    const live = liveTemplate();
    const expected = Object.fromEntries(Object.entries(live.Resources).filter(([, resource]) => resource.Type !== 'AWS::Lambda::Version')) as typeof live.Resources;
    (expected.ApiLambdaFunction as { Properties: JsonObject }).Properties.Code = { S3Bucket: ENV.AWS_DEPLOYMENT_BUCKET_NAME, S3Key: `serverless/wildduck-mcp/prod/sha256/${SHA}.zip` };
    expect(template.Resources).toEqual(expected);
    expect(Object.keys(template.Outputs).sort()).toEqual(['ApiLambdaFunctionUrl', 'CredentialTableName', 'PublicBaseUrl']);
    expect(Object.values(template.Outputs).filter(output => 'Export' in output)).toEqual([]);
    expect(serialize(template)).not.toContain('<<');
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

test('the takeover render differs from the live template only in what is expected', () => {
    const live = liveTemplate();
    const takeover = renderTakeover(settings, live);
    expect(takeover.Resources).toEqual(live.Resources);
    expect(takeover.Outputs.ApiLambdaFunctionQualifiedArn).toEqual(live.Outputs.ApiLambdaFunctionQualifiedArn);
    expect(compareTemplates(live, takeover)).toEqual({ differences: [], notes: [
        'output ServerlessDeploymentBucketName is dropped, with its export', 'output ApiLambdaFunctionUrl stays, without its export', 'the Description changes',
    ] });
});

test('the comparison reports every other difference with its path', () => {
    const different = (edit: (live: ReturnType<typeof liveTemplate>) => void, env: Record<string, string> = ENV) => {
        const live = liveTemplate();
        edit(live);
        return compareTemplates(live, renderTakeover(readSettings(env), live)).differences;
    };
    const table = (live: ReturnType<typeof liveTemplate>) => live.Resources.CredentialTable as { Properties: JsonObject; DeletionPolicy?: string };
    expect(different(live => { table(live).Properties.TableName = 'other'; })).toEqual(['Resources.CredentialTable.Properties.TableName: live "other", rendered "wildduck-mcp-prod-state"']);
    expect(different(live => { delete table(live).DeletionPolicy; })).toEqual(['Resources.CredentialTable.DeletionPolicy: live (absent), rendered "Retain"']);
    expect(different(live => { live.Resources.Extra = { Type: 'AWS::SNS::Topic', Properties: {} }; })).toHaveLength(1);
    expect(different(live => { live.Outputs.Extra = { Value: 'x' }; })).toHaveLength(1);
    expect(different(live => { (live as JsonObject).Parameters = {}; })).toHaveLength(1);
    // A GitHub variable that differs from the live setting.
    expect(different(() => undefined, { ...ENV, WILDDUCK_DOT_AS_PLUS: 'false' })).toEqual(['Resources.ApiLambdaFunction.Properties.Environment.Variables.WILDDUCK_DOT_AS_PLUS: live "true", rendered "false"']);
    expect(() => different(() => undefined, { ...ENV, AWS_DEPLOYMENT_BUCKET_NAME: 'other' })).toThrow('not the bucket of the live template');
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

test('the equivalence command succeeds only without an unexpected difference', () => {
    expect(run('cfn-equivalence.ts', [liveFile], ENV)).toMatchObject({ code: 0, err: '' });
    const changed = run('cfn-equivalence.ts', [liveFile], { ...ENV, WILDDUCK_STRIP_REPLY_SUFFIX: 'false' });
    expect(changed.code).toBe(1);
    expect(changed.err).toContain('WILDDUCK_STRIP_REPLY_SUFFIX');
});
