/**
 * Renders infra/app.yml into the CloudFormation template of the application stack.
 *
 *   bun scripts/cfn-template.ts --out FILE [--zip FILE] [--allow-placeholders]
 *
 * Settings come from the environment (the GitHub repository variables of the same names):
 * AWS_DEPLOYMENT_BUCKET_NAME, AWS_EXECUTION_ROLE_ARN, AUTH_KEYRING_PARAMETER,
 * WILDDUCK_DOT_AS_PLUS (default false) and WILDDUCK_STRIP_REPLY_SUFFIX (default true).
 * With --allow-placeholders a missing setting gets a value that scripts/cfn-deploy.ts
 * refuses, so that a pull request without repository variables can still render and lint.
 *
 * Uses only Bun and Node built-ins: the deploy job runs without installed packages.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

export const STACK_NAME = 'wildduck-mcp-prod';
export const REGION = 'us-west-2';
/** The stack's own tags. CloudFormation copies them to every taggable resource, the table included. */
export const STACK_TAGS: Readonly<Record<string, string>> = { Project: 'wildduck-mcp', STAGE: 'prod' };
export const FUNCTION_ID = 'ApiLambdaFunction';
export const DEFAULT_ZIP = 'dist/function.zip';
const AUTH_KEYRING_PARAMETER = '/wildduck-mcp/prod/auth-keyring';
/** Inside the only prefix that the CI role may read and write (GitHubDeployRole in infra/bootstrap.yml). */
const ARTIFACT_PREFIX = 'serverless/wildduck-mcp/prod/sha256/';
const PLACEHOLDER_BUCKET = 'wildduck-mcp-artifacts-unconfigured';
const PLACEHOLDER_ACCOUNT = '000000000000';
const ROLE_ARN = /^arn:aws:iam::(\d{12}):role\/wildduck-mcp-prod-execution$/u;

export type JsonObject = { [key: string]: unknown };
export interface Template extends JsonObject { Description: string; Resources: Record<string, JsonObject>; Outputs: Record<string, JsonObject> }
export interface Settings { bucket: string; roleArn: string; keyringParameter: string; dotAsPlus: string; stripReplySuffix: string }

export const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);
export const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
/** Every path at which two JSON values differ. The order of object keys does not matter. */
export function differences(live: unknown, rendered: unknown, path = ''): string[] {
    if (Array.isArray(live) && Array.isArray(rendered) && live.length === rendered.length) {
        return live.flatMap((value, index) => differences(value, rendered[index], `${path}[${index}]`));
    }
    if (isObject(live) && isObject(rendered)) {
        return [...new Set([...Object.keys(live), ...Object.keys(rendered)])].flatMap(key => differences(live[key], rendered[key], path ? `${path}.${key}` : key));
    }
    return Object.is(live, rendered) ? [] : [`${path}: live ${JSON.stringify(live) ?? '(absent)'}, rendered ${JSON.stringify(rendered) ?? '(absent)'}`];
}
/** The S3 key of the zip whose bytes have this sha256. */
export const artifactKey = (sha256: string): string => `${ARTIFACT_PREFIX}${sha256}.zip`;

/** Reads and checks the deployment settings. */
export function readSettings(env: Readonly<Record<string, string | undefined>>, allowPlaceholders = false): Settings {
    const required = (name: string, placeholder: string): string => {
        const value = env[name];
        if (value) { return value; }
        if (allowPlaceholders) { return placeholder; }
        throw new Error(`${name} is not set`);
    };
    const flag = (name: string, fallback: string): string => {
        const value = env[name] || fallback;
        if (value !== 'true' && value !== 'false') { throw new Error(`${name} must be true or false`); }
        return value;
    };
    const settings: Settings = {
        bucket: required('AWS_DEPLOYMENT_BUCKET_NAME', PLACEHOLDER_BUCKET),
        roleArn: required('AWS_EXECUTION_ROLE_ARN', `arn:aws:iam::${PLACEHOLDER_ACCOUNT}:role/wildduck-mcp-prod-execution`),
        keyringParameter: required('AUTH_KEYRING_PARAMETER', ''),
        dotAsPlus: flag('WILDDUCK_DOT_AS_PLUS', 'false'),
        stripReplySuffix: flag('WILDDUCK_STRIP_REPLY_SUFFIX', 'true'),
    };
    if (!ROLE_ARN.test(settings.roleArn)) { throw new Error('AWS_EXECUTION_ROLE_ARN is not the ARN of the role wildduck-mcp-prod-execution'); }
    if (settings.keyringParameter !== AUTH_KEYRING_PARAMETER && settings.keyringParameter !== '') { throw new Error('Unexpected auth keyring parameter name'); }
    return settings;
}

/** The template that runs the code at `key` in the artifact bucket. */
export function render(settings: Settings, key: string): Template {
    const values: Record<string, string> = {
        ArtifactBucket: settings.bucket,
        ArtifactKey: key,
        ExecutionRoleArn: settings.roleArn,
        AuthKeyringParameter: settings.keyringParameter,
        DotAsPlus: settings.dotAsPlus,
        StripReplySuffix: settings.stripReplySuffix,
    };
    const fill = (value: unknown): unknown => {
        if (Array.isArray(value)) { return value.map(fill); }
        if (isObject(value)) { return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, fill(inner)])); }
        const name = typeof value === 'string' ? /^<<(.*)>>$/u.exec(value)?.[1] : undefined;
        if (name === undefined) { return value; }
        const replacement = values[name];
        if (replacement === undefined) { throw new Error(`infra/app.yml uses the unknown placeholder <<${name}>>`); }
        return replacement;
    };
    return fill(Bun.YAML.parse(readFileSync(join(import.meta.dir, '..', 'infra', 'app.yml'), 'utf8'))) as Template;
}

/** The artifact location and account of a template; refuses unexpected or placeholder settings. */
export function targetOf(template: JsonObject): { bucket: string; key: string; account: string } {
    const at = (value: unknown, ...path: string[]): unknown => path.reduce((inner, name) => isObject(inner) ? inner[name] : undefined, value);
    const properties = at(template, 'Resources', FUNCTION_ID, 'Properties');
    const code = at(properties, 'Code');
    // Nothing else, above all no S3ObjectVersion: the key names the bytes, and a version could select others.
    const { S3Bucket: bucket, S3Key: key, ...others } = isObject(code) ? code : {};
    if (typeof bucket !== 'string' || typeof key !== 'string' || Object.keys(others).length > 0) { throw new Error(`the Code of the template's ${FUNCTION_ID} must be exactly S3Bucket and S3Key`); }
    const account = ROLE_ARN.exec(String(at(properties, 'Role')))?.[1];
    if (account === undefined || account === PLACEHOLDER_ACCOUNT || bucket === PLACEHOLDER_BUCKET) { throw new Error('the template was rendered without the real deployment settings'); }
    if (at(properties, 'Environment', 'Variables', 'AUTH_KEYRING_PARAMETER') !== AUTH_KEYRING_PARAMETER) { throw new Error('Unexpected auth keyring parameter name'); }
    return { bucket, key, account };
}

export const serialize = (template: Template): string => `${JSON.stringify(template, null, 2)}\n`;

if (import.meta.main) {
    try {
        const { values } = parseArgs({ options: { out: { type: 'string' }, zip: { type: 'string', default: DEFAULT_ZIP }, 'allow-placeholders': { type: 'boolean', default: false } } });
        if (!values.out) { throw new Error('--out FILE is required'); }
        const text = serialize(render(readSettings(process.env, values['allow-placeholders']), artifactKey(sha256Hex(readFileSync(values.zip)))));
        writeFileSync(values.out, text);
        process.stdout.write(`Rendered ${values.out}: sha256 ${sha256Hex(text)}\n`);
    } catch (error) {
        process.stderr.write(`cfn-template: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
