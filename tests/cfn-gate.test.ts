import { describe, expect, test } from 'bun:test';
import { gate } from '../scripts/cfn-gate';

type Change = Record<string, unknown>;
type Detail = { Target: Record<string, unknown>; [key: string]: unknown };

const wrap = (change: Change) => ({ Type: 'Resource', ResourceChange: change });
const codeDetail: Detail = { Target: { Attribute: 'Properties', Name: 'Code', RequiresRecreation: 'Never' }, Evaluation: 'Static', ChangeSource: 'DirectModification' };
const lambda = (over: Change = {}): Change => ({ Action: 'Modify', LogicalResourceId: 'ApiLambdaFunction', ResourceType: 'AWS::Lambda::Function', Replacement: 'False', Scope: ['Properties'], Details: [codeDetail], ...over });
const logGroup = (over: Change = {}): Change => ({ Action: 'Modify', LogicalResourceId: 'ApiLogGroup', ResourceType: 'AWS::Logs::LogGroup', Replacement: 'False', Scope: ['Properties'], Details: [], ...over });
const arnDetail = (property: string, over: Change = {}, target: Change = {}): Detail => ({ Target: { Attribute: 'Properties', Name: property, RequiresRecreation: 'Always', ...target }, Evaluation: 'Dynamic', ChangeSource: 'ResourceAttribute', CausingEntity: 'ApiLambdaFunction.Arn', ...over });
const dependents = [
    ['ApiLambdaFunctionUrl', 'AWS::Lambda::Url', 'TargetFunctionArn'],
    ['ApiLambdaPermissionFnUrl', 'AWS::Lambda::Permission', 'FunctionName'],
    ['ApiLambdaPermissionFnUrlInvokeFunction', 'AWS::Lambda::Permission', 'FunctionName'],
] as const;
const dependent = ([id, type, property]: typeof dependents[number], over: Change = {}): Change => ({ Action: 'Modify', LogicalResourceId: id, ResourceType: type, Replacement: 'Conditional', Scope: ['Properties'], Details: [arnDetail(property)], ...over });

/** Which of the changes the gate accepts. */
const accepted = (changes: Change[]) => gate(changes.map(wrap)).map(verdict => verdict.refusal === undefined);

test('accepts a code deployment, with or without a change of the log group', () => {
    const code = [lambda(), ...dependents.map(entry => dependent(entry))];
    expect(accepted(code)).toEqual([true, true, true, true]);
    expect(accepted([...code, logGroup()])).toEqual([true, true, true, true, true]);
    expect(accepted([])).toEqual([]);
});

describe('the function and its log group change only in place', () => {
    for (const [name, change] of [['function', lambda], ['log group', logGroup]] as const) {
        test.each([
            ['Replacement True', { Replacement: 'True' }], ['Replacement Conditional', { Replacement: 'Conditional' }], ['no Replacement', { Replacement: undefined }],
            ['a policy action', { PolicyAction: 'ReplaceAndDelete' }], ['Add', { Action: 'Add' }], ['Remove', { Action: 'Remove' }], ['Import', { Action: 'Import' }],
            ['Dynamic', { Action: 'Dynamic' }], ['an unknown action', { Action: 'Rename' }], ['another logical id', { LogicalResourceId: 'Other' }], ['another type', { ResourceType: 'AWS::Lambda::Alias' }],
        ])(`${name}: refuses %s`, (_label, over) => {
            expect(accepted([change(over)])).toEqual([false]);
        });
    }
});

test.each([
    ['ApiLambdaFunction', 'AWS::Lambda::Function'], ['ApiLogGroup', 'AWS::Logs::LogGroup'], ['CredentialTable', 'AWS::DynamoDB::Table'],
    ...dependents.map(([id, type]) => [id, type] as const), ['ApiLambdaVersion', 'AWS::Lambda::Version'],
])('refuses the removal of %s (%s), also when it is retained', (LogicalResourceId, ResourceType) => {
    for (const PolicyAction of ['Retain', 'Delete', undefined]) {
        expect(accepted([{ Action: 'Remove', LogicalResourceId, ResourceType, PolicyAction }])).toEqual([false]);
    }
});

describe('a re-evaluation of the function ARN: each condition is needed', () => {
    for (const entry of dependents) {
        const property = entry[2];
        test.each<[string, Change]>([
            ['Replacement True', { Replacement: 'True' }],
            ['no Replacement', { Replacement: undefined }],
            ['a policy action', { PolicyAction: 'ReplaceAndDelete' }],
            ['Add', { Action: 'Add' }],
            ['Remove', { Action: 'Remove' }],
            ['another scope', { Scope: ['Tags'] }],
            ['an additional scope', { Scope: ['Properties', 'Tags'] }],
            ['no scope', { Scope: undefined }],
            ['no details', { Details: undefined }],
            ['empty details', { Details: [] }],
            ['a static detail', { Details: [arnDetail(property, { Evaluation: 'Static' })] }],
            ['a direct modification', { Details: [arnDetail(property, { ChangeSource: 'DirectModification' })] }],
            ['another cause', { Details: [arnDetail(property, { CausingEntity: 'CredentialTable.Arn' })] }],
            ['no cause', { Details: [arnDetail(property, { CausingEntity: undefined })] }],
            ['another property', { Details: [arnDetail(property, {}, { Name: 'AuthType' })] }],
            ['another attribute', { Details: [arnDetail(property, {}, { Attribute: 'Metadata' })] }],
            ['a second detail that is an edit', { Details: [arnDetail(property), { ...codeDetail, Target: { Attribute: 'Properties', Name: 'AuthType' } }] }],
            ['another logical id', { LogicalResourceId: `${entry[0]}2` }],
            ['another type', { ResourceType: 'AWS::Lambda::EventInvokeConfig' }],
        ])(`${entry[0]}: refuses %s`, (_label, over) => {
            expect(accepted([lambda(), dependent(entry, over)])).toEqual([true, false]);
        });

        test(`${entry[0]}: refuses it unless the function itself is modified in place under the same name`, () => {
            expect(accepted([dependent(entry)])).toEqual([false]);
            const renamed: Detail = { ...codeDetail, Target: { Attribute: 'Properties', Name: 'FunctionName', RequiresRecreation: 'Always' } };
            const unreadable = [undefined, [], renamed, [codeDetail, null], [codeDetail, {}], [{ Target: {} }], [{ Target: { Attribute: 'Properties' } }], [{ Target: { Name: 'Code' } }]];
            for (const over of [{ Replacement: 'True' }, { Replacement: 'Conditional' }, { Action: 'Add' }, { PolicyAction: 'ReplaceAndRetain' }, { Details: [codeDetail, renamed] }, ...unreadable.map(Details => ({ Details }))]) {
                expect(accepted([lambda(over), dependent(entry)])).toEqual([false, false]);
            }
            expect(accepted([lambda(), lambda({ Replacement: 'True' }), dependent(entry)])).toEqual([true, false, false]);
        });
    }
});

test.each([
    ['CredentialTable', 'AWS::DynamoDB::Table'], ['Role', 'AWS::IAM::Role'], ['Other', 'AWS::Lambda::Permission'], ['Other', 'AWS::Lambda::Url'], ['Other', 'AWS::Lambda::Version'], ['Other', 'AWS::S3::Bucket'], ['toString', 'AWS::Lambda::Url'],
])('refuses every change to %s (%s)', (LogicalResourceId, ResourceType) => {
    for (const Action of ['Add', 'Modify', 'Remove', 'Import', 'Dynamic', 'SyncWithActual']) {
        expect(accepted([lambda(), { Action, LogicalResourceId, ResourceType, Replacement: 'False', Scope: ['Properties'], Details: [] }])).toEqual([true, false]);
    }
});

test('refuses what is not a resource change record', () => {
    for (const entry of [null, 'x', {}, { Type: 'Resource' }, { Type: 'Stack', ResourceChange: lambda() }, { Type: 'Resource', ResourceChange: [] }, { Type: 'Resource', ResourceChange: {} }]) {
        expect(gate([entry])[0]?.refusal).toBeString();
    }
});
