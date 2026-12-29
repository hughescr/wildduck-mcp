/**
 * The takeover of the stack that the Serverless Framework deployed: renders infra/app.yml with
 * the live template's own code location and published version, and shows that this changes no
 * resource.
 *
 *   bun scripts/cfn-equivalence.ts LIVE.json
 *
 * LIVE.json is the TemplateBody that `aws cloudformation get-template` returns. Expected
 * differences are printed as notes; any other difference fails.
 */
import { readFileSync } from 'node:fs';
import { isObject, type JsonObject, readSettings, render, type Settings, targetOf, type Template } from './cfn-template';

/** An output that only the Serverless Framework adds: while the stack has it, the stack has not been taken over. */
export const LEGACY_OUTPUT = 'ServerlessDeploymentBucketName';
const VERSION_OUTPUT = 'ApiLambdaFunctionQualifiedArn';
const URL_OUTPUT = 'ApiLambdaFunctionUrl';

/** The render that keeps the live code, published version and version output. The next normal deployment drops the last two. */
export function renderTakeover(settings: Settings, live: JsonObject): Template {
    const { bucket, key } = targetOf(live);
    if (bucket !== settings.bucket) { throw new Error('AWS_DEPLOYMENT_BUCKET_NAME is not the bucket of the live template'); }
    const versions = Object.entries(isObject(live.Resources) ? live.Resources : {}).filter(([, resource]) => isObject(resource) && resource.Type === 'AWS::Lambda::Version');
    const versionOutput = isObject(live.Outputs) ? live.Outputs[VERSION_OUTPUT] : undefined;
    const template = render(settings, key);
    return {
        ...template,
        Resources: { ...template.Resources, ...Object.fromEntries(versions) as Record<string, JsonObject> },
        Outputs: { ...template.Outputs, ...isObject(versionOutput) ? { [VERSION_OUTPUT]: versionOutput } : {} },
    };
}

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

/** Compares everything except the expected differences, which are returned as notes. */
export function compareTemplates(live: JsonObject, rendered: Template): { differences: string[]; notes: string[] } {
    const notes: string[] = [];
    const outputs: JsonObject = isObject(live.Outputs) ? { ...live.Outputs } : {};
    if (outputs[LEGACY_OUTPUT] !== undefined) {
        notes.push(`output ${LEGACY_OUTPUT} is dropped, with its export`);
        delete outputs[LEGACY_OUTPUT];
    }
    const url = outputs[URL_OUTPUT];
    if (isObject(url) && url.Export !== undefined) {
        const { Export: _export, ...kept } = url;
        notes.push(`output ${URL_OUTPUT} stays, without its export`);
        outputs[URL_OUTPUT] = kept;
    }
    if (live.Description !== rendered.Description) { notes.push('the Description changes'); }
    return { differences: differences({ ...live, Description: null, Outputs: outputs }, { ...rendered, Description: null }), notes };
}

export function readLiveTemplate(file: string): JsonObject {
    const live: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isObject(live) || !isObject(live.Resources)) { throw new Error(`${file} is not a template: save the TemplateBody of get-template`); }
    return live;
}

if (import.meta.main) {
    try {
        const file = process.argv[2];
        if (!file) { throw new Error('usage: bun scripts/cfn-equivalence.ts LIVE.json'); }
        const live = readLiveTemplate(file);
        const result = compareTemplates(live, renderTakeover(readSettings(process.env), live));
        for (const note of result.notes) { process.stdout.write(`expected: ${note}\n`); }
        for (const difference of result.differences) { process.stderr.write(`DIFFERENT: ${difference}\n`); }
        process.stdout.write(result.differences.length === 0 ? 'No unexpected difference: the takeover changes no resource.\n' : `${result.differences.length} unexpected difference(s).\n`);
        process.exitCode = result.differences.length === 0 ? 0 : 1;
    } catch (error) {
        process.stderr.write(`cfn-equivalence: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}
