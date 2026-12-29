/** The default-deny check of a CloudFormation change set for the application stack. */
import { FUNCTION_ID, isObject, type JsonObject } from './cfn-template';

/**
 * Resources that take the function's ARN through Fn::GetAtt, and the property that does. When
 * the function is modified in place, CloudFormation cannot tell before the update that the ARN
 * stays the same, so it lists each of them as a conditional replacement.
 */
export const ARN_DEPENDENTS: Readonly<Record<string, { type: string; property: string }>> = {
    ApiLambdaFunctionUrl: { type: 'AWS::Lambda::Url', property: 'TargetFunctionArn' },
    ApiLambdaPermissionFnUrl: { type: 'AWS::Lambda::Permission', property: 'FunctionName' },
    ApiLambdaPermissionFnUrlInvokeFunction: { type: 'AWS::Lambda::Permission', property: 'FunctionName' },
};

export interface Verdict { summary: string; refusal?: string }

const recordOf = (entry: unknown): JsonObject | undefined => isObject(entry) && entry.Type === 'Resource' && isObject(entry.ResourceChange) ? entry.ResourceChange : undefined;
const detailsOf = (change: JsonObject): unknown[] => Array.isArray(change.Details) ? change.Details : [];
const targetOf = (detail: unknown): JsonObject => isObject(detail) && isObject(detail.Target) ? detail.Target : {};

/** A detail that says what it changes (a property is named; tags and the like are not), and that is not the function's name. */
function leavesNameAlone(detail: unknown): boolean {
    const { Attribute: attribute, Name: name } = targetOf(detail);
    return typeof attribute === 'string' && (attribute !== 'Properties' || typeof name === 'string') && name !== 'FunctionName';
}

/** An in-place change of the function that leaves its name, and therefore its ARN, alone. */
function modifiesFunctionInPlace(change: JsonObject): boolean {
    return change.LogicalResourceId === FUNCTION_ID && change.ResourceType === 'AWS::Lambda::Function'
        && change.Action === 'Modify' && change.Replacement === 'False' && change.PolicyAction === undefined
        && detailsOf(change).length > 0 && detailsOf(change).every(leavesNameAlone);
}

/** CloudFormation's re-evaluation of the function's ARN in a dependent, and nothing else. */
function onlyReevaluatesArn(change: JsonObject, property: string): boolean {
    const details = detailsOf(change);
    return change.Action === 'Modify' && change.Replacement === 'Conditional' && change.PolicyAction === undefined
        && Array.isArray(change.Scope) && change.Scope.length === 1 && change.Scope[0] === 'Properties'
        && details.length > 0
        && details.every(detail => isObject(detail) && detail.Evaluation === 'Dynamic' && detail.ChangeSource === 'ResourceAttribute'
            && detail.CausingEntity === `${FUNCTION_ID}.Arn` && targetOf(detail).Attribute === 'Properties' && targetOf(detail).Name === property);
}

/** Why this change is not allowed, or undefined when it is one of the few that are. */
function refusalOf(change: JsonObject, functionStays: boolean): string | undefined {
    const { Action: action, LogicalResourceId: id, ResourceType: type } = change;
    if (type === 'AWS::Lambda::Version') {
        return action === 'Remove' && change.PolicyAction === 'Retain' ? undefined : 'a published version may only leave the stack, with policy action Retain';
    }
    if (type === 'AWS::Lambda::Function' && id === FUNCTION_ID) {
        return modifiesFunctionInPlace(change) ? undefined : 'the function may only be modified in place, without a change to its name';
    }
    if (type === 'AWS::Logs::LogGroup' && id === 'ApiLogGroup') {
        return action === 'Modify' && change.Replacement === 'False' && change.PolicyAction === undefined ? undefined : 'the log group may only be modified in place';
    }
    const dependent = typeof id === 'string' && Object.hasOwn(ARN_DEPENDENTS, id) ? ARN_DEPENDENTS[id] : undefined;
    if (dependent && type === dependent.type) {
        return functionStays && onlyReevaluatesArn(change, dependent.property) ? undefined : 'only a re-evaluation of the ARN of a function that is modified in place is allowed here';
    }
    return 'no change to this resource is allowed';
}

/**
 * Judges the complete list of changes, one verdict each. Allowed: modifying the function or its
 * log group in place, CloudFormation's re-evaluation of the function's ARN in ARN_DEPENDENTS,
 * and removing a published version that is retained. Everything else is refused, whatever it is;
 * with `noResourceChanges` every change is.
 */
export function gate(changes: readonly unknown[], noResourceChanges: boolean): Verdict[] {
    const functionChanges = changes.map(recordOf).filter(change => change?.LogicalResourceId === FUNCTION_ID);
    const functionStays = functionChanges.length === 1 && functionChanges.every(change => change !== undefined && modifiesFunctionInPlace(change));
    return changes.map((entry) => {
        const change = recordOf(entry);
        if (change === undefined) { return { summary: JSON.stringify(entry) ?? 'undefined', refusal: 'not a resource change record' }; }
        const text = (value: unknown): string => typeof value === 'string' ? value : '?';
        const summary = [text(change.Action), text(change.LogicalResourceId), text(change.ResourceType), `Replacement=${text(change.Replacement)}`, `PolicyAction=${text(change.PolicyAction)}`].join(' ');
        const refusal = noResourceChanges ? 'no resource may change in the takeover' : refusalOf(change, functionStays);
        return refusal === undefined ? { summary } : { summary, refusal };
    });
}
