/**
 * Updates the existing application stack through one change set, which it executes only after
 * scripts/cfn-gate.ts has accepted every change in it. It never creates a stack.
 *
 *   bun scripts/cfn-deploy.ts [--plan]                       deploy dist/function.zip with the current settings
 *   bun scripts/cfn-deploy.ts --artifact SHA256 [--plan]     deploy an earlier zip from the artifact bucket (rollback)
 *   bun scripts/cfn-deploy.ts --takeover LIVE.json [--plan]  take over the stack from the Serverless Framework
 *   bun scripts/cfn-deploy.ts --template FILE --template-sha256 HEX --zip FILE --zip-sha256 HEX
 *                                                            deploy exactly these files (CI)
 *
 * --plan prints the verdict on the change set, deletes it and uploads nothing.
 * Settings: see scripts/cfn-template.ts. Exit codes: 0 done; 1 refused or failed; 124 outcome
 * unknown, the update may still be running. Uses only Bun and Node built-ins and the AWS CLI.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { compareTemplates, differences, LEGACY_OUTPUT, readLiveTemplate, renderTakeover } from './cfn-equivalence';
import { ARN_DEPENDENTS, gate } from './cfn-gate';
import { artifactKey, DEFAULT_ZIP, isObject, type JsonObject, readSettings, REGION, render, serialize, sha256Hex, STACK_NAME, STACK_TAGS, targetOf } from './cfn-template';

export interface AwsResult { code: number; stdout: string; stderr: string; timedOut: boolean }
/** Everything the deployment needs from outside; the tests pass a fake AWS CLI and clock. */
export interface Runtime {
    /** Runs `aws <args>` and never rejects. */
    aws(args: readonly string[], timeoutMs: number): Promise<AwsResult>;
    now(): number;
    sleep(ms: number): Promise<void>;
    out(line: string): void;
    err(line: string): void;
    env: Readonly<Record<string, string | undefined>>;
    /** Recorded with an uploaded artifact, so that an operator can find it again. */
    release(): { version: string; commit: string };
}

const CALL_TIMEOUT_MS = 120_000;
const POLL_MS = 5_000;
const CHANGE_SET_TIMEOUT_MS = 5 * 60_000;
const UPDATE_TIMEOUT_MS = 15 * 60_000;
const MAX_READ_FAILURES = 3;
const URL_OUTPUT = 'ApiLambdaFunctionUrl';
const UPDATABLE = ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'];
const FAILED = ['UPDATE_ROLLBACK_COMPLETE', 'UPDATE_ROLLBACK_FAILED', 'UPDATE_FAILED'];
/** CloudFormation's complete reasons for a change set that would change nothing. */
const EMPTY_REASONS = ['The submitted information didn\'t contain changes. Submit different information to create a change set.', 'No updates are to be performed.'];
/** Answers to execute-change-set which prove that no update was started. */
const EXECUTE_REFUSED = /An error occurred \((?:ValidationError|InvalidChangeSetStatus|ChangeSetNotFound|ChangeSetNotFoundException|AccessDenied|AccessDeniedException|InsufficientCapabilitiesException)\)/u;

class Stop extends Error {
    constructor(message: string, readonly exitCode = 1) { super(message); }
}

/** What to deploy: the template's exact text and, for new code, the zip to upload. */
interface Plan { template: string; takeover: boolean; zip?: { path: string; sha256: string } }

async function call(rt: Runtime, ...args: string[]): Promise<JsonObject> {
    const result = await rt.aws(args, CALL_TIMEOUT_MS);
    const name = args.slice(0, 2).join(' ');
    if (result.code !== 0 || result.timedOut) { throw new Stop(`aws ${name} ${result.timedOut ? 'timed out' : `failed: ${result.stderr.trim()}`}`); }
    try {
        const parsed: unknown = result.stdout.trim() === '' ? {} : JSON.parse(result.stdout);
        if (isObject(parsed)) { return parsed; }
    } catch { /* reported below */ }
    throw new Stop(`aws ${name} did not print a JSON object`);
}

const tagMap = (tags: unknown): JsonObject => Object.fromEntries((Array.isArray(tags) ? tags : []).filter(isObject).map(tag => [String(tag.Key), tag.Value]));
const outputsOf = (stack: JsonObject): JsonObject => Object.fromEntries((Array.isArray(stack.Outputs) ? stack.Outputs : []).filter(isObject).map(output => [String(output.OutputKey), output.OutputValue]));

async function describeStack(rt: Runtime, name: string): Promise<JsonObject> {
    const { Stacks: stacks } = await call(rt, 'cloudformation', 'describe-stacks', '--stack-name', name);
    const stack: unknown = Array.isArray(stacks) && stacks.length === 1 ? stacks[0] : undefined;
    if (!isObject(stack)) { throw new Stop(`describe-stacks did not return exactly one stack for ${name}`); }
    return stack;
}

interface Live {
    id: string;
    url: string;
    /** Whether the Serverless Framework still owns the stack. */
    legacy: boolean;
    template: JsonObject;
    /** Everything that another update of the stack would change. */
    state: JsonObject;
}

/** The stack and its template as they are now, once the stack and its tags are the expected ones. */
async function readLive(rt: Runtime, account: string, nameOrId: string): Promise<Live> {
    const stack = await describeStack(rt, nameOrId);
    const id = String(stack.StackId);
    if (!id.startsWith(`arn:aws:cloudformation:${REGION}:${account}:stack/${STACK_NAME}/`)) { throw new Stop(`unexpected stack id ${id}`); }
    if (!UPDATABLE.includes(String(stack.StackStatus))) { throw new Stop(`the stack is ${String(stack.StackStatus)}; an update starts only from ${UPDATABLE.join(', ')}`); }
    if (stack.RoleARN !== undefined) { throw new Stop('the stack has a CloudFormation service role, which is not expected'); }
    if (stack.ParentId !== undefined || stack.RootId !== undefined) { throw new Stop('the stack is nested, which is not expected'); }
    const tags = differences(tagMap(stack.Tags), STACK_TAGS, 'tag');
    if (tags.length > 0) { throw new Stop(`the stack's tags are not the expected ones, and a tag change would touch every resource: ${tags.join('; ')}`); }
    const outputs = outputsOf(stack);
    const url = outputs[URL_OUTPUT];
    if (typeof url !== 'string' || url === '') { throw new Stop(`the stack has no ${URL_OUTPUT} output`); }
    const { TemplateBody: body } = await call(rt, 'cloudformation', 'get-template', '--stack-name', id, '--template-stage', 'Original');
    let template: unknown;
    try { template = typeof body === 'string' ? JSON.parse(body) : body; } catch { /* refused below */ }
    if (!isObject(template)) { throw new Stop('get-template did not return a JSON template'); }
    const state = { StackStatus: stack.StackStatus, LastUpdatedTime: stack.LastUpdatedTime, Tags: tagMap(stack.Tags), Outputs: outputs, Template: template };
    return { id, url, legacy: LEGACY_OUTPUT in outputs, template, state };
}

/**
 * Compares the resources with those of the stack's current template, independently of the change
 * set: refuses an edit of the credentials table, the Function URL or its permissions, and in a
 * takeover any edit. Returns whether any resource differs.
 */
function checkAgainstLive(live: JsonObject, template: JsonObject, takeover: boolean): boolean {
    if (!isObject(live.Resources) || !isObject(template.Resources)) { throw new Stop('the live or the rendered template has no resources'); }
    for (const id of ['CredentialTable', ...Object.keys(ARN_DEPENDENTS)]) {
        if (!isObject(live.Resources[id]) || !isObject(template.Resources[id])) { throw new Stop(`${id} is missing from the live or the rendered template`); }
        const edits = differences(live.Resources[id], template.Resources[id], id);
        if (edits.length > 0) { throw new Stop(`the template edits ${id}, which no deployment may change: ${edits.join('; ')}`); }
    }
    const edits = differences(live.Resources, template.Resources, 'Resources');
    if (takeover && edits.length > 0) { throw new Stop(`the takeover would change a resource of the live stack:\n  ${edits.join('\n  ')}`); }
    return edits.length > 0;
}

type Artifact = Pick<ReturnType<typeof targetOf>, 'bucket' | 'key' | 'account'> & { sha256: string };

/** Downloads a stored zip and refuses it unless its bytes have the sha256 in its name. Returns its metadata. */
async function verifyStored(rt: Runtime, { bucket, key, account, sha256 }: Artifact, scratch: string): Promise<unknown> {
    const copy = join(scratch, 'function.zip');
    const { Metadata: metadata } = await call(rt, 's3api', 'get-object', '--bucket', bucket, '--key', key, '--expected-bucket-owner', account, copy);
    if (sha256Hex(readFileSync(copy)) !== sha256) { throw new Stop(`s3://${bucket}/${key} does not have the sha256 in its name`); }
    return metadata ?? {};
}

/** Stores the zip under its digest. Never overwrites: a zip that is already there is verified instead. */
async function store(rt: Runtime, artifact: Artifact, path: string, scratch: string): Promise<void> {
    const { version, commit } = rt.release();
    const stored = await rt.aws(['s3api', 'put-object', '--bucket', artifact.bucket, '--key', artifact.key, '--body', path, '--if-none-match', '*',
        '--expected-bucket-owner', artifact.account, '--checksum-sha256', Buffer.from(artifact.sha256, 'hex').toString('base64'), '--metadata', `version=${version},commit=${commit}`], CALL_TIMEOUT_MS);
    if (stored.code === 0) { return; }
    if (stored.timedOut || !stored.stderr.includes('(PreconditionFailed)')) { throw new Stop(`could not store the zip: ${stored.timedOut ? 'timed out' : stored.stderr.trim()}`); }
    rt.out(`The zip is already stored: ${JSON.stringify(await verifyStored(rt, artifact, scratch))}`);
}

/** Waits for the change set and returns every change in it, or undefined when it would change nothing at all. */
async function readChangeSet(rt: Runtime, stackId: string, changeSet: string): Promise<unknown[] | undefined> {
    const page = async (token?: string): Promise<JsonObject> => {
        const read = await call(rt, 'cloudformation', 'describe-change-set', '--change-set-name', changeSet, '--no-paginate', ...(token === undefined ? [] : ['--next-token', token]));
        if (read.ChangeSetId !== changeSet || read.StackId !== stackId) { throw new Stop('describe-change-set answered for another change set or stack'); }
        return read;
    };
    const deadline = rt.now() + CHANGE_SET_TIMEOUT_MS;
    let current = await page();
    while (current.Status === 'CREATE_PENDING' || current.Status === 'CREATE_IN_PROGRESS') {
        if (rt.now() >= deadline) { throw new Stop('the change set was not ready in time'); }
        await rt.sleep(POLL_MS);
        current = await page();
    }
    if (current.Status === 'FAILED' && EMPTY_REASONS.includes(String(current.StatusReason).trim())) { return undefined; }
    const changes: unknown[] = [];
    const tokens = new Set<string>();
    for (;;) {
        if (current.Status !== 'CREATE_COMPLETE' || current.ExecutionStatus !== 'AVAILABLE') { throw new Stop(`the change set is ${String(current.Status)}/${String(current.ExecutionStatus)}: ${String(current.StatusReason ?? 'no reason given')}`); }
        if (differences(STACK_TAGS, tagMap(current.Tags)).length > 0) { throw new Stop('the change set has other tags than the ones sent'); }
        // AWS leaves an empty list out; anything else that is not a list is not "no changes".
        if (current.Changes !== undefined && !Array.isArray(current.Changes)) { throw new Stop('the change set has a malformed page'); }
        changes.push(...current.Changes ?? []);
        const token = current.NextToken;
        if (token === undefined) { return changes; }
        if (typeof token !== 'string' || token === '' || tokens.has(token)) { throw new Stop('the change set has a malformed or repeated page token'); }
        tokens.add(token);
        current = await page(token);
    }
}

/** Follows this update's own events (its request token) to its end; throws unless it completed. */
async function waitForUpdate(rt: Runtime, stackId: string, requestToken: string): Promise<void> {
    const unknown = (why: string): Stop => new Stop(`${why}: the update MAY STILL BE RUNNING. Check the stack before another deployment: aws cloudformation describe-stacks --stack-name ${STACK_NAME} --region ${REGION}`, 124);
    const deadline = rt.now() + UPDATE_TIMEOUT_MS;
    let readFailures = 0;
    while (rt.now() < deadline) {
        await rt.sleep(POLL_MS);
        let events: JsonObject[];
        try {
            // The newest page is enough: an update of this small stack has far fewer events than one page holds.
            const { StackEvents: read } = await call(rt, 'cloudformation', 'describe-stack-events', '--stack-name', stackId, '--no-paginate');
            events = (Array.isArray(read) ? read : []).filter(isObject).filter(event => event.ClientRequestToken === requestToken);
            readFailures = 0;
        } catch (error) {
            readFailures += 1;
            if (readFailures >= MAX_READ_FAILURES) { throw unknown(error instanceof Error ? error.message : String(error)); }
            continue;
        }
        const status = String(events.find(event => event.PhysicalResourceId === stackId)?.ResourceStatus);
        if (status === 'UPDATE_COMPLETE') { return; }
        if (FAILED.includes(status)) {
            const reasons = events.filter(event => String(event.ResourceStatus).endsWith('_FAILED')).map(event => `\n  ${String(event.LogicalResourceId)} ${String(event.ResourceStatus)}: ${String(event.ResourceStatusReason ?? '')}`);
            throw new Stop(`the update failed and ended ${status}${reasons.join('')}`);
        }
    }
    throw unknown('the update did not finish in time');
}

/** Creates, checks and (unless `planOnly`) executes the change set for a plan. */
async function deploy(rt: Runtime, plan: Plan, planOnly: boolean, scratch: string): Promise<void> {
    const template: unknown = JSON.parse(plan.template);
    if (!isObject(template)) { throw new Stop('the template is not a JSON object'); }
    const target = targetOf(template);
    if (plan.zip && target.key !== artifactKey(plan.zip.sha256)) { throw new Stop('the template was not rendered for this zip'); }
    const caller = await call(rt, 'sts', 'get-caller-identity');
    if (caller.Account !== target.account) { throw new Stop(`the AWS credentials are for account ${String(caller.Account)}, not ${target.account}`); }
    const stack = await readLive(rt, target.account, STACK_NAME);
    if (stack.legacy && !plan.takeover) { throw new Stop(`the stack still has the output ${LEGACY_OUTPUT}: take it over from the Serverless Framework first (README, "Deployment and rollback")`); }
    if (plan.takeover) { rt.out('Takeover from the Serverless Framework: no resource may change.'); }
    const resourcesDiffer = checkAgainstLive(stack.template, template, plan.takeover);

    const name = `deploy-${randomUUID()}`;
    // Named, not by the ARN in the answer, so that it also works when that answer was lost.
    const discardChangeSet = async (): Promise<boolean> => {
        const deleted = await rt.aws(['cloudformation', 'delete-change-set', '--change-set-name', name, '--stack-name', stack.id], CALL_TIMEOUT_MS);
        if (deleted.code !== 0) { rt.err(`WARNING: could not delete the unexecuted change set ${name} of ${STACK_NAME}; delete it by hand: ${deleted.stderr.trim()}`); }
        return deleted.code === 0;
    };
    let unexecuted = true;
    /** Ends a run that executes nothing: it succeeds only if its change set is gone. */
    const finishUnexecuted = async (message: string): Promise<void> => {
        unexecuted = false;
        if (!await discardChangeSet()) { throw new Stop('nothing was executed, but the change set still exists'); }
        rt.out(message);
    };
    try {
        const { Id: changeSet, StackId: changedStack } = await call(rt, 'cloudformation', 'create-change-set', '--stack-name', stack.id, '--change-set-type', 'UPDATE',
            '--change-set-name', name, '--description', `template sha256 ${sha256Hex(plan.template)}`,
            '--template-body', plan.template, '--tags', JSON.stringify(Object.entries(STACK_TAGS).map(([Key, Value]) => ({ Key, Value }))));
        if (typeof changeSet !== 'string' || !changeSet.startsWith(`arn:aws:cloudformation:${REGION}:${target.account}:changeSet/${name}/`) || changedStack !== stack.id) {
            throw new Stop('create-change-set did not return this change set of this stack');
        }
        const changes = await readChangeSet(rt, stack.id, changeSet);
        if (changes === undefined) {
            if (resourcesDiffer) { throw new Stop('CloudFormation reports nothing to change, but the template changes a resource'); }
            if (stack.legacy) { throw new Stop(`CloudFormation reports nothing to change, but the stack still has the output ${LEGACY_OUTPUT}: it is not taken over`); }
            await finishUnexecuted('Nothing to change: the stack already matches the template.');
            return;
        }
        const verdicts = gate(changes, plan.takeover);
        rt.out(`${changes.length} resource change(s).`);
        for (const { summary, refusal } of verdicts) { rt.out(refusal === undefined ? `  ok       ${summary}` : `  REFUSED  ${summary}: ${refusal}`); }
        if (verdicts.some(verdict => verdict.refusal !== undefined)) { throw new Stop('the change set was refused'); }
        if (changes.length === 0 && resourcesDiffer) { throw new Stop('the change set lists no resource change, but the template changes a resource'); }
        // The checks above hold only for the stack as it was before the change set. An update that
        // starts after this one makes the change set obsolete, and CloudFormation refuses to execute it.
        const concurrent = differences(stack.state, (await readLive(rt, target.account, stack.id)).state);
        if (concurrent.length > 0) { throw new Stop(`the stack changed while this deployment was being checked: ${concurrent.join('; ')}`); }
        if (planOnly) {
            await finishUnexecuted('Plan accepted; nothing was executed.');
            return;
        }
        if (plan.zip) { await store(rt, { ...target, sha256: plan.zip.sha256 }, plan.zip.path, scratch); }
        const requestToken = `deploy-${randomUUID()}`;
        unexecuted = false;
        const executed = await rt.aws(['cloudformation', 'execute-change-set', '--change-set-name', changeSet, '--client-request-token', requestToken], CALL_TIMEOUT_MS);
        if (executed.code !== 0 && !executed.timedOut && EXECUTE_REFUSED.test(executed.stderr)) {
            unexecuted = true;
            throw new Stop(`CloudFormation refused to execute the change set: ${executed.stderr.trim()}`);
        }
        // After any other failure the update may have started, and then its events show it.
        if (executed.code !== 0 || executed.timedOut) { rt.err(`execute-change-set gave no clear answer (${executed.stderr.trim()}); looking for the update`); }
        await waitForUpdate(rt, stack.id, requestToken);
    } catch (error) {
        if (unexecuted) { await discardChangeSet(); }
        throw error;
    }
    const after = outputsOf(await describeStack(rt, stack.id));
    const url = after[URL_OUTPUT];
    if (url !== stack.url) { throw new Stop(`THE FUNCTION URL CHANGED from ${stack.url} to ${String(url)}. CloudFront still points at the old one: update FunctionUrlOrigin in the bootstrap stack now`); }
    if (LEGACY_OUTPUT in after) { throw new Stop(`the update completed, but the stack still has the output ${LEGACY_OUTPUT}: it is not taken over`); }
    rt.out(`Deployed s3://${target.bucket}/${target.key}`);
}

/** Runs the command line; returns the exit code. */
export async function main(argv: readonly string[], rt: Runtime): Promise<number> {
    const scratch = mkdtempSync(join(tmpdir(), 'cfn-deploy-'));
    try {
        const { values } = parseArgs({ args: [...argv], options: {
            plan: { type: 'boolean', default: false }, takeover: { type: 'string' }, artifact: { type: 'string' },
            template: { type: 'string' }, 'template-sha256': { type: 'string' }, zip: { type: 'string' }, 'zip-sha256': { type: 'string' },
        } });
        const files = [values.template, values['template-sha256'], values.zip, values['zip-sha256']];
        const given = files.filter(value => value !== undefined).length;
        if ((given !== 0 && given !== 4) || [given === 4, values.takeover !== undefined, values.artifact !== undefined].filter(Boolean).length > 1) {
            throw new Stop('use one of: no option, --artifact, --takeover, or all of --template, --template-sha256, --zip and --zip-sha256');
        }
        const plan = await (async (): Promise<Plan> => {
            if (values.template !== undefined && values.zip !== undefined) {
                const template = readFileSync(values.template, 'utf8');
                const zip = sha256Hex(readFileSync(values.zip));
                if (sha256Hex(template) !== values['template-sha256']) { throw new Stop('the template is not the verified one: its sha256 differs'); }
                if (zip !== values['zip-sha256']) { throw new Stop('the zip is not the verified one: its sha256 differs'); }
                return { template, takeover: false, zip: { path: values.zip, sha256: zip } };
            }
            const settings = readSettings(rt.env);
            if (values.takeover !== undefined) {
                const live = readLiveTemplate(values.takeover);
                const template = renderTakeover(settings, live);
                const unexpected = compareTemplates(live, template).differences;
                if (unexpected.length > 0) { throw new Stop(`the takeover would change the stack:\n  ${unexpected.join('\n  ')}`); }
                return { template: serialize(template), takeover: true };
            }
            if (values.artifact !== undefined) {
                if (!/^[0-9a-f]{64}$/u.test(values.artifact)) { throw new Stop('--artifact needs a sha256 of 64 lower-case hexadecimal digits'); }
                const template = render(settings, artifactKey(values.artifact));
                const metadata = await verifyStored(rt, { ...targetOf(template), sha256: values.artifact }, scratch);
                rt.out(`Artifact ${values.artifact}: ${JSON.stringify(metadata)}`);
                return { template: serialize(template), takeover: false };
            }
            const zip = sha256Hex(readFileSync(DEFAULT_ZIP));
            return { template: serialize(render(settings, artifactKey(zip))), takeover: false, zip: { path: DEFAULT_ZIP, sha256: zip } };
        })();
        await deploy(rt, plan, values.plan, scratch);
        return 0;
    } catch (error) {
        rt.err(`cfn-deploy: ${error instanceof Error ? error.message : String(error)}`);
        return error instanceof Stop ? error.exitCode : 1;
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

async function awsCli(args: readonly string[], timeoutMs: number): Promise<AwsResult> {
    try {
        const child = Bun.spawn(['aws', ...args, '--region', REGION, '--output', 'json'], {
            // The legacy error format holds the code in parentheses, "(PreconditionFailed)", which is how this script recognises errors.
            stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, AWS_PAGER: '', AWS_CLI_ERROR_FORMAT: 'legacy' }, timeout: timeoutMs, killSignal: 'SIGKILL',
        });
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { code, stdout, stderr, timedOut: child.signalCode !== null };
    } catch (error) {
        return { code: 127, stdout: '', stderr: `cannot run aws: ${error instanceof Error ? error.message : String(error)}`, timedOut: false };
    }
}

function checkedOutRelease(): { version: string; commit: string } {
    const root = join(import.meta.dir, '..');
    const git = Bun.spawnSync(['git', 'describe', '--always', '--dirty', '--abbrev=40', '--exclude=*'], { cwd: root });
    const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
    return { version, commit: git.success ? git.stdout.toString().trim() : 'unknown' };
}

if (import.meta.main) {
    process.exitCode = await main(process.argv.slice(2), {
        aws: awsCli, now: Date.now, sleep: Bun.sleep, env: process.env, release: checkedOutRelease,
        out: (line) => { process.stdout.write(`${line}\n`); },
        err: (line) => { process.stderr.write(`${line}\n`); },
    });
}
