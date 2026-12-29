import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type AwsResult, main } from '../scripts/cfn-deploy';
import { artifactKey, type JsonObject, readSettings, render, serialize, sha256Hex } from '../scripts/cfn-template';

/** scripts/cfn-deploy.ts against a fake AWS CLI and a fake clock: no network, no AWS, no waiting. */
const root = join(import.meta.dir, '..');
const scratch = mkdtempSync(join(tmpdir(), 'cfn-deploy-test-'));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

const ACCOUNT = '111122223333';
const BUCKET = 'wildduck-mcp-artifacts-example';
const ENV = { AWS_DEPLOYMENT_BUCKET_NAME: BUCKET, AWS_EXECUTION_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/wildduck-mcp-prod-execution`, AUTH_KEYRING_PARAMETER: '/wildduck-mcp/prod/auth-keyring', WILDDUCK_DOT_AS_PLUS: 'true' };
const STACK_ID = `arn:aws:cloudformation:us-west-2:${ACCOUNT}:stack/wildduck-mcp-prod/11111111-2222-3333-4444-555555555555`;
/** The fake fills in the name that this run gave its change set. */
const CHANGE_SET = `arn:aws:cloudformation:us-west-2:${ACCOUNT}:changeSet/THIS SET/1`;
const URL = 'https://abc.lambda-url.us-west-2.on.aws/';
const TAGS = [{ Key: 'STAGE', Value: 'prod' }, { Key: 'Project', Value: 'wildduck-mcp' }];
const EMPTY = 'The submitted information didn\'t contain changes. Submit different information to create a change set.';

const zipFile = join(scratch, 'function.zip');
const templateFile = join(scratch, 'template.json');
const ZIP = 'zip bytes';
const ZIP_SHA = sha256Hex(ZIP);
const TEMPLATE = serialize(render(readSettings(ENV), artifactKey(ZIP_SHA)));
writeFileSync(zipFile, ZIP);
writeFileSync(templateFile, TEMPLATE);
const files = (over: Record<string, string> = {}) => Object.entries({ '--template': templateFile, '--template-sha256': sha256Hex(TEMPLATE), '--zip': zipFile, '--zip-sha256': ZIP_SHA, ...over }).flat();

const stack = (over: JsonObject = {}, url: string | undefined = URL): JsonObject => ({
    Stacks: [{ StackId: STACK_ID, StackName: 'wildduck-mcp-prod', StackStatus: 'UPDATE_COMPLETE', Tags: TAGS, Outputs: url === undefined ? [] : [{ OutputKey: 'ApiLambdaFunctionUrl', OutputValue: url }], ...over }],
});
const codeChange = { Type: 'Resource', ResourceChange: { Action: 'Modify', LogicalResourceId: 'ApiLambdaFunction', ResourceType: 'AWS::Lambda::Function', Replacement: 'False', Scope: ['Properties'], Details: [{ Target: { Attribute: 'Properties', Name: 'Code' } }] } };
const urlChange = { Type: 'Resource', ResourceChange: { Action: 'Modify', LogicalResourceId: 'ApiLambdaFunctionUrl', ResourceType: 'AWS::Lambda::Url', Replacement: 'Conditional', Scope: ['Properties'], Details: [{ Target: { Attribute: 'Properties', Name: 'TargetFunctionArn' }, Evaluation: 'Dynamic', ChangeSource: 'ResourceAttribute', CausingEntity: 'ApiLambdaFunction.Arn' }] } };
const tableChange = { Type: 'Resource', ResourceChange: { Action: 'Remove', LogicalResourceId: 'CredentialTable', ResourceType: 'AWS::DynamoDB::Table', PolicyAction: 'Retain' } };
const changeSet = (over: JsonObject = {}): JsonObject => ({ ChangeSetId: CHANGE_SET, StackId: STACK_ID, Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Tags: TAGS, Changes: [codeChange, urlChange], ...over });
/** CloudFormation's answer when a change set would change nothing, and the live template for which that is right. */
const noChange = (StatusReason = EMPTY): Script => ({ 'cloudformation describe-change-set': [changeSet({ Status: 'FAILED', ExecutionStatus: 'UNAVAILABLE', StatusReason, Changes: [] })] });
const upToDate: Script = { 'cloudformation get-template': [{ TemplateBody: JSON.parse(TEMPLATE) as JsonObject }] };
/** An event of the update that this run started; the fake fills in its request token. */
const stackEvent = (status: string, over: JsonObject = {}): JsonObject => ({ PhysicalResourceId: STACK_ID, LogicalResourceId: 'wildduck-mcp-prod', ResourceStatus: status, ClientRequestToken: 'THIS RUN', ...over });
const events = (...list: JsonObject[]): JsonObject => ({ StackEvents: list });

type Reply = JsonObject | { fail: string } | { timeout: true };
/** The answers to one aws operation, in order; the last one repeats. */
type Script = Record<string, Reply[]>;
const happy: Script = {
    'sts get-caller-identity': [{ Account: ACCOUNT }],
    'cloudformation describe-stacks': [stack()],
    'cloudformation get-template': [{ TemplateBody: render(readSettings(ENV), artifactKey('0'.repeat(64))) }],
    'cloudformation create-change-set': [{ Id: CHANGE_SET, StackId: STACK_ID }],
    'cloudformation describe-change-set': [changeSet({ Status: 'CREATE_IN_PROGRESS', ExecutionStatus: 'UNAVAILABLE' }), changeSet()],
    'cloudformation delete-change-set': [{}],
    'cloudformation execute-change-set': [{}],
    'cloudformation describe-stack-events': [events(stackEvent('UPDATE_IN_PROGRESS')), events(stackEvent('UPDATE_COMPLETE'), stackEvent('UPDATE_IN_PROGRESS'))],
    's3api put-object': [{}],
};

/** The value of a flag that the call must have. */
function flag(args: readonly string[], name: string): string {
    const value = args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    if (!value || value.startsWith('--')) { throw new Error(`aws ${args.slice(0, 2).join(' ')} was called without a value for ${name}`); }
    return value;
}

async function deploy(argv: string[], script: Script = {}, env: Record<string, string> = ENV, stored = ZIP) {
    const answers: Script = { ...happy, ...script };
    const seen: Record<string, number> = {};
    const calls: string[][] = [];
    const out: string[] = [];
    const err: string[] = [];
    let clock = 0;
    let requestToken = '';
    let changeSetName = '';
    let template = '';
    const code = await main(argv, {
        aws: (args): Promise<AwsResult> => {
            calls.push([...args]);
            const operation = args.slice(0, 2).join(' ');
            const replies = answers[operation];
            if (!replies) { throw new Error(`unexpected aws call: ${args.join(' ')}`); }
            const index = seen[operation] ?? 0;
            seen[operation] = index + 1;
            const reply = replies[Math.min(index, replies.length - 1)] ?? {};
            if (operation === 'cloudformation execute-change-set') { requestToken = flag(args, '--client-request-token'); }
            if (operation === 'cloudformation create-change-set') {
                changeSetName = flag(args, '--change-set-name');
                const file = /^file:\/\/(\/.*)$/u.exec(flag(args, '--template-body'))?.[1];
                if (file === undefined) { throw new Error('the template was not passed as a file'); }
                // Read now, as aws does: the file is gone after the run.
                template = readFileSync(file, 'utf8');
                expect([dirname(file), file].map(path => statSync(path).mode & 0o777)).toEqual([0o700, 0o600]);
            }
            if ('timeout' in reply) { return Promise.resolve({ code: 137, stdout: '', stderr: '', timedOut: true }); }
            if (typeof reply.fail === 'string') { return Promise.resolve({ code: 254, stdout: '', stderr: reply.fail, timedOut: false }); }
            if (operation === 's3api get-object') { writeFileSync(args.at(-1) ?? '', stored); }
            return Promise.resolve({ code: 0, stdout: JSON.stringify(reply).replaceAll('THIS RUN', requestToken).replaceAll('THIS SET', changeSetName), stderr: '', timedOut: false });
        },
        now: () => clock,
        sleep: (ms) => { clock += ms; return Promise.resolve(); },
        out: (line) => { out.push(line); },
        err: (line) => { err.push(line); },
        env,
        release: () => ({ version: '9.8.7', commit: 'abc123' }),
    });
    const operations = calls.map(args => args[1] ?? '');
    const argument = (operation: string, name: string) => flag(calls.find(entry => entry[1] === operation) ?? [], name);
    return { code, out: out.join('\n'), err: err.join('\n'), calls, operations, argument, template };
}
type Run = Awaited<ReturnType<typeof deploy>>;
/** The change set was made and deleted, and nothing was uploaded or executed. */
const expectDiscarded = (run: Run) => {
    expect(run.operations).toContain('create-change-set');
    expect(run.operations).not.toContain('execute-change-set');
    expect(run.operations).not.toContain('put-object');
    expect(run.operations.at(-1)).toBe('delete-change-set');
};
/** Refused for this reason after the change set was made. */
const expectRefused = (run: Run, reason: string) => {
    expect(run.err).toContain(reason);
    expect(run.code).toBe(1);
    expectDiscarded(run);
};
/** Accepted with this verdict, without an execution. */
const expectAccepted = (run: Run, verdict: string) => {
    expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });
    expect(run.out).toContain(verdict);
    expectDiscarded(run);
};

describe('a deployment', () => {
    test('sends the verified template, uploads the zip under its digest, and executes the change set that it checked', async () => {
        const run = await deploy(files());
        expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });
        expect(run.operations).toEqual([
            'get-caller-identity', 'describe-stacks', 'get-template', 'create-change-set', 'describe-change-set', 'describe-change-set',
            'describe-stacks', 'get-template', 'put-object','execute-change-set', 'describe-stack-events', 'describe-stack-events', 'describe-stacks',
        ]);
        expect(run.template).toBe(TEMPLATE);
        expect(existsSync(run.argument('create-change-set', '--template-body').slice('file://'.length))).toBe(false);
        expect(run.argument('create-change-set', '--stack-name')).toBe(STACK_ID);
        expect(run.argument('create-change-set', '--change-set-type')).toBe('UPDATE');
        expect(JSON.parse(run.argument('create-change-set', '--tags') ?? '')).toEqual([{ Key: 'Project', Value: 'wildduck-mcp' }, { Key: 'STAGE', Value: 'prod' }]);
        expect(run.argument('put-object', '--key')).toBe(`serverless/wildduck-mcp/prod/sha256/${ZIP_SHA}.zip`);
        expect(Buffer.from(run.argument('put-object', '--checksum-sha256') ?? '', 'base64').toString('hex')).toBe(ZIP_SHA);
        expect(run.argument('put-object', '--body')).toBe(zipFile);
        expect(run.argument('put-object', '--metadata')).toBe('version=9.8.7,commit=abc123');
        expect(run.argument('put-object', '--if-none-match')).toBe('*');
        expect(run.argument('execute-change-set', '--change-set-name')).toBe(CHANGE_SET.replace('THIS SET', run.argument('create-change-set', '--change-set-name')));
        // The token identifies this update's own events, so no two runs may share one.
        expect((await deploy(files())).argument('execute-change-set', '--client-request-token')).not.toBe(run.argument('execute-change-set', '--client-request-token'));
    });

    test('a zip that is already stored is verified, not overwritten', async () => {
        const exists = { fail: 'An error occurred (PreconditionFailed) when calling the PutObject operation: At least one of the pre-conditions you specified did not hold' };
        const script = { 's3api put-object': [exists], 's3api get-object': [{ Metadata: { version: '1.2.3' } }] };
        const run = await deploy(files(), script);
        expect(run.code).toBe(0);
        expect(run.argument('get-object', '--key')).toBe(artifactKey(ZIP_SHA));
        expect(run.operations.indexOf('get-object')).toBeLessThan(run.operations.indexOf('execute-change-set'));
        // The usual reason: an earlier deploy of the same zip was rolled back.
        const rolledBack = stack({ StackStatus: 'UPDATE_ROLLBACK_COMPLETE' });
        const retry = await deploy(files(), { ...script, 'cloudformation describe-stacks': [rolledBack, rolledBack, stack()] });
        expect({ code: retry.code, err: retry.err }).toEqual({ code: 0, err: '' });
        expect(retry.operations).toContain('execute-change-set');
        const damaged = await deploy(files(), script, ENV, 'other bytes');
        expect(damaged.code).toBe(1);
        expect(damaged.err).toContain('does not have the sha256 in its name');
        expect(damaged.operations).not.toContain('execute-change-set');
        expect(damaged.operations.at(-1)).toBe('delete-change-set');
    });

    const changed = 'the stack changed while this deployment was being checked: ';
    test.each<[string, { stack?: JsonObject; template?: JsonObject }, string]>([
        ['a later update', { stack: stack({ LastUpdatedTime: '2026-12-28T00:00:00Z' }) }, `${changed}LastUpdatedTime`],
        ['an update in progress', { stack: stack({ StackStatus: 'UPDATE_IN_PROGRESS' }) }, 'the stack is UPDATE_IN_PROGRESS'],
        ['a service role', { stack: stack({ RoleARN: 'arn:aws:iam::111122223333:role/x' }) }, 'service role'],
        ['other tags', { stack: stack({ Tags: [] }) }, 'tags are not the expected ones'],
        ['another Function URL', { stack: stack({}, 'https://new.lambda-url.us-west-2.on.aws/') }, `${changed}Outputs.ApiLambdaFunctionUrl`],
        ['another template', { template: render(readSettings(ENV), artifactKey('1'.repeat(64))) }, `${changed}Template.Resources.ApiLambdaFunction.Properties.Code.S3Key`],
    ])('stops when the stack has %s after its change set was checked, also when that would change nothing', async (_label, after, reason) => {
        for (const [script, before] of [[{}, happy['cloudformation get-template']?.[0]], [noChange(), { TemplateBody: TEMPLATE }]] as const) {
            for (const argv of [files(), [...files(), '--plan']]) {
                const run = await deploy(argv, {
                    ...script, 'cloudformation describe-stacks': [stack(), after.stack ?? stack()],
                    'cloudformation get-template': [before ?? {}, after.template ? { TemplateBody: after.template } : before ?? {}],
                });
                expectRefused(run, reason);
                expect(run.calls.filter(args => args[1] === 'describe-stacks').map(args => flag(args, '--stack-name'))).toEqual(['wildduck-mcp-prod', STACK_ID]);
            }
        }
    });

    test('is refused when the change set lists no change although a resource differs', async () => {
        const run = await deploy(files(), { 'cloudformation describe-change-set': [changeSet({ Changes: undefined })] });
        expectRefused(run, 'lists no resource change');
        // Without a difference it is an update of the outputs or the Description only.
        const outputsOnly = { 'cloudformation describe-change-set': [changeSet({ Changes: undefined })], 'cloudformation get-template': [{ TemplateBody: TEMPLATE }] };
        expect((await deploy(files(), outputsOnly)).operations).toContain('execute-change-set');
    });

    test('a plan whose change set cannot be deleted fails and names it', async () => {
        // Also when the change set turned out to be empty, with or without --plan.
        for (const [argv, script] of [[[...files(), '--plan'], {}], [[...files(), '--plan'], { ...noChange(), ...upToDate }], [files(), { ...noChange(), ...upToDate }]] as const) {
            const run = await deploy([...argv], { ...script, 'cloudformation delete-change-set': [{ fail: 'Throttling' }] });
            expect(run.code).toBe(1);
            expect(run.err).toContain(`could not delete the unexecuted change set ${run.argument('create-change-set', '--change-set-name')}`);
            expect(run.operations.filter(operation => operation === 'delete-change-set')).toHaveLength(1);
            expect(run.operations).not.toContain('execute-change-set');
        }
    });

    const notThisOne = 'create-change-set did not return this change set of this stack';
    test.each<[string, Reply, string]>([
        ['a lost answer', { timeout: true }, 'create-change-set timed out'],
        ['the answer of another change set', { Id: CHANGE_SET.replace('THIS SET', 'other'), StackId: STACK_ID }, notThisOne],
        ['the answer of another stack', { Id: CHANGE_SET, StackId: 'other' }, notThisOne],
    ])('%s to the creation stops it, and the change set is deleted by its name', async (_label, reply, reason) => {
        const run = await deploy(files(), { 'cloudformation create-change-set': [reply] });
        expectRefused(run, reason);
        expect(run.argument('delete-change-set', '--change-set-name')).toBe(run.argument('create-change-set', '--change-set-name'));
        expect(run.argument('delete-change-set', '--stack-name')).toBe(STACK_ID);
    });

    test('a repeated page token, or a later page of a change set that is no longer available, stops it', async () => {
        for (const [later, reason] of [[{ NextToken: 'two' }, 'repeated page token'], [{ ExecutionStatus: 'OBSOLETE' }, 'CREATE_COMPLETE/OBSOLETE'], [{ Tags: [] }, 'other tags than the ones sent']] as const) {
            expectRefused(await deploy(files(), { 'cloudformation describe-change-set': [changeSet({ NextToken: 'two' }), changeSet(later)] }), reason);
        }
    });

    test('--plan checks everything, deletes the change set and uploads nothing', async () => {
        expectAccepted(await deploy([...files(), '--plan']), 'Plan accepted');
        expectRefused(await deploy([...files(), '--plan'], { 'cloudformation describe-change-set': [changeSet({ Changes: [tableChange] })] }), 'the change set was refused');
    });

    test('without options it deploys dist/function.zip of the current directory', async () => {
        const checkout = mkdtempSync(join(scratch, 'manual-'));
        mkdirSync(join(checkout, 'dist'));
        const start = process.cwd();
        process.chdir(checkout);
        try {
            const missing = await deploy([]);
            expect(missing).toMatchObject({ code: 1, calls: [] });
            expect(missing.err).toContain('dist/function.zip');
            writeFileSync(join(checkout, 'dist', 'function.zip'), 'default zip');
            const run = await deploy([]);
            expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });
            expect(run.template).toBe(serialize(render(readSettings(ENV), artifactKey(sha256Hex('default zip')))));
            expect(run.argument('put-object', '--body')).toBe('dist/function.zip');
            expect(run.argument('put-object', '--key')).toBe(artifactKey(sha256Hex('default zip')));
            expect(run.operations).toContain('execute-change-set');
            expectAccepted(await deploy(['--plan']), 'Plan accepted');
        } finally {
            process.chdir(start);
        }
    });

    test.each([EMPTY, 'No updates are to be performed.'])('deploying what is already live is a success: %s', async (reason) => {
        for (const argv of [files(), [...files(), '--plan']]) {
            expectAccepted(await deploy(argv, { ...noChange(reason), ...upToDate }), 'Nothing to change');
        }
    });

    test('an empty change set is an error when the live template has other code', async () => {
        expectRefused(await deploy(files(), noChange()), 'nothing to change, but the template changes a resource');
    });

    test('any other failed change set is an error', async () => {
        const run = await deploy(files(), { 'cloudformation describe-change-set': [changeSet({ Status: 'FAILED', ExecutionStatus: 'UNAVAILABLE', StatusReason: `Hook failed. ${EMPTY}` })] });
        expectRefused(run, 'Hook failed');
    });

    test('a change set that never becomes ready is given up', async () => {
        const run = await deploy(files(), { 'cloudformation describe-change-set': [changeSet({ Status: 'CREATE_PENDING' })] });
        expectRefused(run, 'not ready in time');
    });

    test('reads every page: a refused change on the last page stops it', async () => {
        const run = await deploy(files(), { 'cloudformation describe-change-set': [changeSet({ NextToken: 'two' }), changeSet({ Changes: undefined, NextToken: 'three' }), changeSet({ Changes: [tableChange] })] });
        expect(run.out).toContain('REFUSED  Remove CredentialTable');
        expect(run.calls.filter(args => args[1] === 'describe-change-set').map(args => args.at(-1))).toEqual(['--no-paginate', 'two', 'three']);
        expectRefused(run, 'the change set was refused');
    });

    test.each<[string, JsonObject, string]>([
        ['a list of changes that is not a list', { Changes: {} }, 'malformed page'], ['a null list of changes', { Changes: null }, 'malformed page'], ['a malformed page token', { NextToken: '' }, 'malformed or repeated page token'],
        ['another change set', { ChangeSetId: 'other' }, 'another change set or stack'], ['another stack', { StackId: 'other' }, 'another change set or stack'],
        ['other tags', { Tags: [] }, 'other tags than the ones sent'], ['an unavailable change set', { ExecutionStatus: 'OBSOLETE' }, 'CREATE_COMPLETE/OBSOLETE'],
    ])('refuses %s', async (_label, over, reason) => {
        expectRefused(await deploy(files(), { 'cloudformation describe-change-set': [changeSet(over)] }), reason);
    });

    test('a failed upload stops it before execution', async () => {
        const run = await deploy(files(), { 's3api put-object': [{ fail: 'An error occurred (BadDigest)' }] });
        expect(run.code).toBe(1);
        expect(run.err).toContain('could not store the zip: An error occurred (BadDigest)');
        expect(run.operations).not.toContain('execute-change-set');
        expect(run.operations.at(-1)).toBe('delete-change-set');
    });
});

describe('before any change set', () => {
    test.each<[string, Script, string]>([
        ['credentials of another account', { 'sts get-caller-identity': [{ Account: '999999999999' }] }, '999999999999'],
        ['a missing stack', { 'cloudformation describe-stacks': [{ fail: 'Stack with id wildduck-mcp-prod does not exist' }] }, 'does not exist'],
        ['a stack in another region', { 'cloudformation describe-stacks': [stack({ StackId: STACK_ID.replace('us-west-2', 'eu-west-1') })] }, 'unexpected stack id'],
        ['a busy stack', { 'cloudformation describe-stacks': [stack({ StackStatus: 'UPDATE_IN_PROGRESS' })] }, 'UPDATE_IN_PROGRESS'],
        ['a failed creation', { 'cloudformation describe-stacks': [stack({ StackStatus: 'ROLLBACK_COMPLETE' })] }, 'ROLLBACK_COMPLETE'],
        ['a service role', { 'cloudformation describe-stacks': [stack({ RoleARN: 'arn:aws:iam::111122223333:role/x' })] }, 'service role'],
        ['a nested stack', { 'cloudformation describe-stacks': [stack({ ParentId: 'x' })] }, 'nested'],
        ['other stack tags', { 'cloudformation describe-stacks': [stack({ Tags: [...TAGS, { Key: 'Owner', Value: 'x' }] })] }, 'tag.Owner'],
        ['no Function URL output', { 'cloudformation describe-stacks': [stack({ Outputs: [] })] }, 'ApiLambdaFunctionUrl'],
        ['a call that times out', { 'sts get-caller-identity': [{ timeout: true }] }, 'timed out'],
    ])('refuses %s', async (_label, script, message) => {
        const run = await deploy(files(), script);
        expect(run.code).toBe(1);
        expect(run.err).toContain(message);
        expect(run.operations).not.toContain('create-change-set');
    });

    test.each(['CredentialTable', 'ApiLambdaFunctionUrl', 'ApiLambdaPermissionFnUrl', 'ApiLambdaPermissionFnUrlInvokeFunction'])('refuses an edit of %s', async (id) => {
        const live = JSON.parse(TEMPLATE) as { Resources: Record<string, { Properties: JsonObject }> };
        (live.Resources[id] as { Properties: JsonObject }).Properties.Extra = 'x';
        const run = await deploy(files(), { 'cloudformation get-template': [{ TemplateBody: live }] });
        expect(run.code).toBe(1);
        expect(run.err).toContain(`${id}.Properties.Extra`);
        expect(run.operations).not.toContain('create-change-set');
        delete live.Resources[id];
        const missing = await deploy(files(), { 'cloudformation get-template': [{ TemplateBody: live }] });
        expect(missing.code).toBe(1);
        expect(missing.err).toContain(`${id} is missing`);
    });

    test('accepts the live template as text and refuses one that is not JSON', async () => {
        expect((await deploy(files(), { 'cloudformation get-template': [{ TemplateBody: TEMPLATE }] })).code).toBe(0);
        const refused = await deploy(files(), { 'cloudformation get-template': [{ TemplateBody: 'Resources: {}' }] });
        expect(refused.code).toBe(1);
        expect(refused.err).toContain('did not return a JSON template');
    });

    test('refuses files that are not the verified ones, without calling AWS', async () => {
        const other = join(scratch, 'other');
        writeFileSync(other, `${TEMPLATE} `);
        for (const [over, message] of [
            [{ '--template': other }, 'the template is not the verified one'], [{ '--zip': other }, 'the zip is not the verified one'],
            [{ '--template-sha256': '' }, 'the template is not the verified one'], [{ '--zip-sha256': '' }, 'the zip is not the verified one'],
            // Both digests are right, but the template names other code.
            [{ '--zip': other, '--zip-sha256': sha256Hex(`${TEMPLATE} `) }, 'the template was not rendered for this zip'],
        ] as const) {
            const run = await deploy(files(over));
            expect({ code: run.code, calls: run.calls }).toEqual({ code: 1, calls: [] });
            expect(run.err).toContain(message);
        }
    });

    test('refuses a template with placeholders, and incomplete or conflicting options', async () => {
        const text = serialize(render(readSettings({}, true), artifactKey(ZIP_SHA)));
        const placeholder = join(scratch, 'placeholder.json');
        writeFileSync(placeholder, text);
        const run = await deploy(files({ '--template': placeholder, '--template-sha256': sha256Hex(text) }));
        expect(run).toMatchObject({ code: 1, calls: [] });
        expect(run.err).toContain('without the real deployment settings');
        for (const [argv, reason] of [
            [files().slice(0, 6), 'use one of'], [[...files(), '--artifact', ZIP_SHA], 'use one of'], [['--artifact', ZIP_SHA, '--zip', zipFile], 'use one of'],
            [['--unknown'], '--unknown'], [['--artifact', 'latest'], '64 lower-case'],
        ] as const) {
            const refused = await deploy([...argv]);
            expect(refused).toMatchObject({ code: 1, calls: [] });
            expect(refused.err).toContain(reason);
        }
    });
});

describe('following the update', () => {
    test('a rolled-back update fails and shows why', async () => {
        const run = await deploy(files(), { 'cloudformation describe-stack-events': [
            events(stackEvent('UPDATE_ROLLBACK_IN_PROGRESS')),
            events(stackEvent('UPDATE_ROLLBACK_COMPLETE'), stackEvent('UPDATE_FAILED', { PhysicalResourceId: 'fn', LogicalResourceId: 'ApiLambdaFunction', ResourceStatusReason: 'no such key' })),
        ] });
        expect(run.code).toBe(1);
        expect(run.err).toContain('UPDATE_ROLLBACK_COMPLETE');
        expect(run.err).toContain('ApiLambdaFunction UPDATE_FAILED: no such key');
        expect(run.operations).not.toContain('delete-change-set');
    });

    test('the end of another update does not count; without its own end the outcome is unknown', async () => {
        const run = await deploy(files(), { 'cloudformation describe-stack-events': [events(stackEvent('UPDATE_COMPLETE', { ClientRequestToken: 'another run' }))] });
        expect(run.code).toBe(124);
        expect(run.err).toContain('MAY STILL BE RUNNING');
    });

    test('two failed reads in a row are tolerated, three are not', async () => {
        const fail = { fail: 'Could not connect' };
        expect((await deploy(files(), { 'cloudformation describe-stack-events': [fail, fail, events(stackEvent('UPDATE_IN_PROGRESS')), fail, fail, events(stackEvent('UPDATE_COMPLETE'))] })).code).toBe(0);
        expect((await deploy(files(), { 'cloudformation describe-stack-events': [fail] })).code).toBe(124);
    });

    test('a refused execution deletes the change set; an unclear one looks for the update', async () => {
        for (const code of ['InvalidChangeSetStatus', 'Throttling', 'ThrottlingException']) {
            const refused = await deploy(files(), { 'cloudformation execute-change-set': [{ fail: `An error occurred (${code}) when calling the ExecuteChangeSet operation: x` }] });
            expect(refused.code).toBe(1);
            expect(refused.err).toContain(`CloudFormation refused to execute the change set: An error occurred (${code})`);
            expect(refused.operations.at(-1)).toBe('delete-change-set');
        }
        for (const reply of [{ timeout: true as const }, { fail: 'Read timeout on endpoint URL' }]) {
            const started = await deploy(files(), { 'cloudformation execute-change-set': [reply] });
            expect(started.code).toBe(0);
            const unknown = await deploy(files(), { 'cloudformation execute-change-set': [reply], 'cloudformation describe-stack-events': [events()] });
            expect(unknown.code).toBe(124);
            expect(unknown.operations).not.toContain('delete-change-set');
        }
    });

    test.each([['another URL', stack({}, 'https://new.lambda-url.us-west-2.on.aws/')], ['no URL', stack({ Outputs: [] })]])('fails loudly when the stack ends with %s', async (_label, after) => {
        const run = await deploy(files(), { 'cloudformation describe-stacks': [stack(), stack(), after] });
        expect(run.code).toBe(1);
        expect(run.err).toContain('THE FUNCTION URL CHANGED');
    });
});

describe('a rollback to a stored artifact', () => {
    test('verifies the stored bytes and deploys them through the same gate, without an upload', async () => {
        const run = await deploy(['--artifact', ZIP_SHA], { 's3api get-object': [{ Metadata: { version: '1.2.3' } }] });
        expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });
        expect(run.argument('get-object', '--key')).toBe(artifactKey(ZIP_SHA));
        expect(run.template).toBe(TEMPLATE);
        expect(run.out).toContain('1.2.3');
        expect(run.operations).not.toContain('put-object');
        expect(run.operations).toContain('execute-change-set');
        const refused = await deploy(['--artifact', ZIP_SHA], { 's3api get-object': [{}], 'cloudformation describe-change-set': [changeSet({ Changes: [tableChange] })] });
        expectRefused(refused, 'the change set was refused');
    });

    test('is refused when the artifact is missing or its bytes differ', async () => {
        const missing = await deploy(['--artifact', ZIP_SHA], { 's3api get-object': [{ fail: 'An error occurred (NoSuchKey)' }] });
        expect(missing.code).toBe(1);
        expect(missing.err).toContain('NoSuchKey');
        const damaged = await deploy(['--artifact', ZIP_SHA], { 's3api get-object': [{}] }, ENV, 'other bytes');
        expect(damaged.code).toBe(1);
        expect(damaged.err).toContain('does not have the sha256 in its name');
        for (const run of [missing, damaged]) { expect(run.operations).toEqual(['get-object']); }
    });
});

test('only the execution of a change set is sent without retries', () => {
    const bin = join(scratch, 'attempts');
    mkdirSync(bin);
    writeFileSync(join(bin, 'aws'), '#!/bin/sh\necho "$2 $AWS_MAX_ATTEMPTS" >> "$AWS_LOG"\n');
    chmodSync(join(bin, 'aws'), 0o755);
    const log = join(bin, 'aws.log');
    const code = `const { awsCli } = await import(${JSON.stringify(join(root, 'scripts', 'cfn-deploy.ts'))});
        for (const operation of ['create-change-set', 'execute-change-set', 'delete-change-set']) { await awsCli(['cloudformation', operation], 10_000); }`;
    const run = Bun.spawnSync([process.execPath, '-e', code], { env: { PATH: `${bin}:/usr/bin:/bin`, TMPDIR: scratch, AWS_LOG: log, AWS_MAX_ATTEMPTS: '7' } });
    expect({ code: run.exitCode, err: run.stderr.toString() }).toEqual({ code: 0, err: '' });
    expect(readFileSync(log, 'utf8')).toBe('create-change-set 7\nexecute-change-set 1\ndelete-change-set 7\n');
});

test('the command runs without installed packages and passes region, output formats and an empty pager to aws', () => {
    const copy = join(scratch, 'checkout');
    mkdirSync(join(copy, 'bin'), { recursive: true });
    for (const directory of ['scripts', 'infra']) { cpSync(join(root, directory), join(copy, directory), { recursive: true }); }
    const aws = join(copy, 'bin', 'aws');
    writeFileSync(aws, '#!/bin/sh\necho "$* pager=[$AWS_PAGER] errors=[$AWS_CLI_ERROR_FORMAT]" >> "$AWS_LOG"\necho \'{"Account":"999999999999"}\'\n');
    chmodSync(aws, 0o755);
    const log = join(copy, 'aws.log');
    const run = (path: string) => Bun.spawnSync([process.execPath, '--no-install', 'scripts/cfn-deploy.ts', ...files()], { cwd: copy, env: { PATH: path, TMPDIR: scratch, AWS_LOG: log, AWS_PAGER: 'less', AWS_CLI_ERROR_FORMAT: 'json' } });
    const wrongAccount = run(`${join(copy, 'bin')}:/usr/bin:/bin`);
    expect(wrongAccount.stderr.toString()).toBe(`cfn-deploy: the AWS credentials are for account 999999999999, not ${ACCOUNT}\n`);
    expect(wrongAccount.exitCode).toBe(1);
    expect(readFileSync(log, 'utf8')).toBe('sts get-caller-identity --region us-west-2 --output json pager=[] errors=[legacy]\n');
    const noCli = run(join(copy, 'empty'));
    expect(noCli.stderr.toString()).toContain('cannot run aws');
    expect(noCli.exitCode).toBe(1);
});
