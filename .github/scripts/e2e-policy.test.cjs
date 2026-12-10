// SPDX-FileCopyrightText: 2026 The Crossplane Authors <https://crossplane.io>
// SPDX-License-Identifier: CC0-1.0
'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync} = require('node:fs');
const {join} = require('node:path');
const {tmpdir} = require('node:os');
const {spawnSync} = require('node:child_process');
const {authorize, parseCommand, report, requirePrivateRepository} = require('./e2e-policy.cjs');

const approvedSha = 'a'.repeat(40);
const repo = {id: 42, full_name: 'gitkb/provider', fork: true, private: true, visibility: 'private'};

function fixture() {
  const calls = [];
  const outputs = {};
  const context = {
    eventName: 'issue_comment', repo: {owner: 'gitkb', repo: 'provider'},
    serverUrl: 'https://github.com', runId: 123, runNumber: 17, runAttempt: 1,
    payload: {action: 'created', repository: {...repo}, issue: {number: 7, pull_request: {}},
      comment: {body: `/test-examples="examples/zone" sha=${approvedSha}`, user: {login: 'maintainer'}}},
  };
  const pr = {number: 7, state: 'open', merged: false,
    head: {repo: {...repo}, sha: approvedSha}, base: {repo: {...repo}}};
  const tree = {truncated: false, tree: [
    {type: 'blob', mode: '100644', path: 'examples/zone/zone.yaml'},
    {type: 'blob', mode: '100644', path: 'examples/zone/config.yaml'},
    {type: 'blob', mode: '120000', path: 'examples/zone/link.yaml'},
    {type: 'blob', mode: '100644', path: 'examples/other.yaml'},
  ]};
  const grant = {permission: 'write'};
  const liveRepository = {...repo};
  const history = [];
  const github = {rest: {
    repos: {
      get: async args => {calls.push(['repository', args]); return {data: liveRepository};},
      listCommitStatusesForRef: async args => {calls.push(['statuses', args]); return {data: history};},
      getCollaboratorPermissionLevel: async args => {calls.push(['permission', args]); return {data: grant};},
      createCommitStatus: async args => {calls.push(['status', args]); history.unshift(args);},
    },
    pulls: {get: async args => {calls.push(['pr', args]); return {data: pr};}},
    git: {getTree: async args => {calls.push(['tree', args]); return {data: tree};}},
  }};
  github.paginate = async (method, args) => (await method(args)).data;
  return {github, context, core: {setOutput: (key, value) => {outputs[key] = value;}},
    calls, outputs, pr, tree, grant, liveRepository, history};
}

async function rejects(f, pattern) {
  await assert.rejects(authorize(f), pattern);
  assert.equal(f.outputs.allowed, 'false');
  assert.equal(f.outputs.head_sha, undefined);
  assert.ok(!f.calls.some(([name]) => name === 'status'));
}

test('authorized private internal PR produces immutable SHA and regular example files only', async () => {
  const f = fixture();
  await authorize(f);
  assert.equal(f.outputs.allowed, 'true');
  assert.equal(f.outputs.head_sha, approvedSha);
  assert.equal(f.outputs.example_list, 'examples/zone/config.yaml,examples/zone/zone.yaml');
  assert.match(f.outputs.status_context, /^Uptest-[a-f0-9]{16}$/);
  assert.deepEqual(f.calls.map(([name]) => name), ['repository', 'permission', 'pr', 'tree']);
  assert.equal(f.calls[3][1].tree_sha, approvedSha);
  assert.equal(f.outputs.private_repository, 'true');
});

test('explicit selector order is preserved and overlapping selections are deduplicated', async () => {
  const f = fixture();
  f.context.payload.comment.body = `/test-examples="examples/other.yaml,examples/zone,examples/zone/config.yaml" sha=${approvedSha}`;
  await authorize(f);
  assert.equal(f.outputs.allowed, 'true');
  assert.equal(f.outputs.example_list, 'examples/other.yaml,examples/zone/config.yaml,examples/zone/zone.yaml');
});

test('unrelated comments and non-PR events do not call any API', async () => {
  for (const mutate of [f => {f.context.payload.comment.body = 'please test this';},
    f => {delete f.context.payload.issue.pull_request;},
    f => {f.context.eventName = 'pull_request';},
    f => {f.context.payload.action = 'edited';}]) {
    const f = fixture(); mutate(f); await authorize(f);
    assert.equal(f.outputs.allowed, 'false'); assert.deepEqual(f.calls, []);
  }
});

test('public internal PRs, missing privacy and internal repositories require a private executor', async () => {
  for (const mutate of [
    f => {f.liveRepository.private = false; f.liveRepository.visibility = 'public'; f.context.payload.repository.private = false;},
    f => {delete f.liveRepository.private;},
    f => {delete f.liveRepository.visibility;},
    f => {f.liveRepository.visibility = 'internal';},
    f => {delete f.context.payload.repository.private;},
    f => {f.context.payload.repository.private = false;},
  ]) {
    const f = fixture(); mutate(f);
    await rejects(f, /private repository executor/);
    assert.equal(f.outputs.private_repository, 'false');
    assert.deepEqual(f.calls.map(([name]) => name), ['repository']);
  }
});

test('the live repository privacy check is mandatory and identity-bound', async () => {
  const f = fixture(); f.liveRepository.id = 99;
  await rejects(f, /live repository identity/);
  assert.deepEqual(f.calls.map(([name]) => name), ['repository']);
});

test('full explicit approval SHA is required', async () => {
  for (const body of ['/test-examples="examples/zone"', '/test-examples="examples/zone" sha=abc',
    `/test-examples="examples/zone" sha=${approvedSha}\nanything`,
    `please /test-examples="examples/zone" sha=${approvedSha}`]) {
    const f = fixture(); f.context.payload.comment.body = body;
    if (body.startsWith('please')) {await authorize(f); assert.deepEqual(f.calls, []);}
    else await rejects(f, /Use \/test-examples/);
  }
});

test('path traversal, option injection, shell syntax and arbitrary namespaces are denied', () => {
  for (const path of ['../examples', 'examples/../secret', 'examples/-exec', '-exec',
    '.github', 'examples/x;id', 'examples/a b', 'examples/a\nfoo', 'examples//zone', 'examples/zone,']) {
    assert.throws(() => parseCommand(`/test-examples="${path}" sha=${approvedSha}`));
  }
});

test('read-only and non-collaborators never reach PR lookup', async () => {
  for (const permission of ['read', 'triage', 'none', undefined]) {
    const f = fixture(); f.grant.permission = permission;
    await rejects(f, /write or admin/);
    assert.deepEqual(f.calls.map(([name]) => name), ['repository', 'permission']);
  }
});

test('fork PR is denied even with the right SHA and a maintainer command', async () => {
  for (const foreign of [{id: 43, full_name: repo.full_name}, {id: repo.id, full_name: 'attacker/provider'}]) {
    const f = fixture(); f.pr.head.repo = foreign;
    await rejects(f, /forks and deleted/);
    assert.ok(!f.calls.some(([name]) => name === 'tree'));
  }
});

test('deleted head repository, foreign base, closed or merged PR are denied', async () => {
  for (const mutate of [f => {f.pr.head.repo = null;}, f => {f.pr.base.repo.id = 99;},
    f => {f.pr.state = 'closed';}, f => {f.pr.merged = true;}, f => {f.pr.number = 8;}]) {
    const f = fixture(); mutate(f); await rejects(f, /forks and deleted|open, unmerged/);
  }
});

test('a push after approval cannot substitute the new head', async () => {
  const f = fixture(); f.pr.head.sha = 'b'.repeat(40);
  await rejects(f, /not the current PR head/);
  assert.ok(!f.calls.some(([name]) => name === 'tree'));
});

test('missing event repository identity is denied', async () => {
  const f = fixture(); delete f.context.payload.repository.id;
  await rejects(f, /repository identity/); assert.deepEqual(f.calls, []);
});

test('truncated trees, symlink-only paths and absent paths are denied', async () => {
  const truncated = fixture(); truncated.tree.truncated = true;
  await rejects(truncated, /complete approved commit tree/);
  for (const path of ['examples/zone/link.yaml', 'examples/missing']) {
    const f = fixture(); f.context.payload.comment.body = `/test-examples="${path}" sha=${approvedSha}`;
    await rejects(f, /No regular YAML/);
  }
});

test('unsafe tree filenames cannot become uptest arguments', async () => {
  const f = fixture(); f.tree.tree.push({type: 'blob', mode: '100644', path: 'examples/zone/a,b.yaml'});
  await rejects(f, /filename cannot safely/);
});

test('API errors fail closed', async () => {
  const f = fixture(); f.github.rest.pulls.get = async () => {throw new Error('API unavailable');};
  await rejects(f, /API unavailable/);
});

test('reporting targets only the approved SHA and one stable selection context', async () => {
  const f = fixture();
  await report({...f, headSha: approvedSha, statusContext: 'Uptest-0123456789abcdef', state: 'failure'});
  assert.deepEqual(f.calls, [
    ['repository', {owner: 'gitkb', repo: 'provider'}],
    ['statuses', {owner: 'gitkb', repo: 'provider', ref: approvedSha, per_page: 100}],
    ['status', {owner: 'gitkb', repo: 'provider', sha: approvedSha,
      context: 'Uptest-0123456789abcdef', state: 'failure',
      target_url: 'https://github.com/gitkb/provider/actions/runs/123', description: 'E2E run 17: Failed'}],
  ]);
  for (const bad of [{headSha: 'main'}, {statusContext: 'untrusted\ncontext'}, {state: 'skipped'}]) {
    await assert.rejects(report({...f, headSha: approvedSha, statusContext: 'Uptest-0123456789abcdef', state: 'success', ...bad}), /Invalid approved/);
  }
});

test('a fresh successful approval clears an earlier failure in the combined status', async () => {
  const f = fixture();
  const approval = {headSha: approvedSha, statusContext: 'Uptest-0123456789abcdef'};
  await report({...f, ...approval, state: 'failure'});
  const newer = {...f.context, runId: 124, runNumber: 18};
  await report({...f, ...approval, context: newer, state: 'pending'});
  await report({...f, ...approval, context: newer, state: 'success'});
  assert.equal(new Set(f.history.map(status => status.context)).size, 1);
  assert.equal(f.history[0].state, 'success');
  assert.equal(f.history[0].description, 'E2E run 18: Passed');
});

test('late pending and result reports from older approvals cannot replace a newer owner', async () => {
  const f = fixture();
  const approval = {headSha: approvedSha, statusContext: 'Uptest-0123456789abcdef'};
  await report({...f, ...approval, context: {...f.context, runId: 124, runNumber: 18}, state: 'pending'});
  for (const state of ['pending', 'success', 'failure', 'error']) {
    const result = await report({...f, ...approval, state});
    assert.equal(result.published, false);
    assert.equal(result.owner, 18);
  }
  assert.equal(f.history.length, 1);
  assert.equal(f.history[0].state, 'pending');
});

test('result-only retries and duplicate attempts finish the same pending status', async () => {
  const f = fixture();
  const approval = {headSha: approvedSha, statusContext: 'Uptest-0123456789abcdef'};
  await report({...f, ...approval, state: 'pending'});
  await report({...f, ...approval, context: {...f.context, runAttempt: 2}, state: 'success'});
  await report({...f, ...approval, context: {...f.context, runAttempt: 3}, state: 'pending'});
  await report({...f, ...approval, context: {...f.context, runAttempt: 3}, state: 'success'});
  assert.equal(new Set(f.history.map(status => status.context)).size, 1);
  assert.equal(f.history[0].state, 'success');
  assert.ok(f.history.every(status => status.description.length <= 140));
});

test('public or unknown live repository privacy blocks status reads and writes', async () => {
  for (const mutate of [f => {f.liveRepository.private = false;}, f => {delete f.liveRepository.private;},
    f => {f.liveRepository.visibility = 'internal';}, f => {delete f.liveRepository.visibility;}]) {
    const f = fixture(); mutate(f);
    await assert.rejects(report({...f, headSha: approvedSha, statusContext: 'Uptest-0123456789abcdef', state: 'success'}), /private repository executor/);
    assert.deepEqual(f.calls.map(([name]) => name), ['repository']);
    assert.deepEqual(f.history, []);
  }
});

test('status-read and malformed prior-ownership failures cannot publish', async () => {
  const approval = {headSha: approvedSha, statusContext: 'Uptest-0123456789abcdef', state: 'success'};
  const unavailable = fixture();
  unavailable.github.rest.repos.listCommitStatusesForRef = async () => {throw new Error('Status API unavailable');};
  await assert.rejects(report({...unavailable, ...approval}), /Status API unavailable/);
  assert.deepEqual(unavailable.history, []);
  const invalid = fixture();
  invalid.history.push({context: approval.statusContext, description: 'E2E run 9007199254740993: Passed'});
  await assert.rejects(report({...invalid, ...approval}), /prior E2E status ownership/);
  assert.equal(invalid.history.length, 1);
});

test('malformed trusted run identity is denied before reporting', async () => {
  for (const field of ['runId', 'runNumber']) {
    for (const value of [undefined, 0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const f = fixture(); f.context[field] = value;
      await assert.rejects(report({...f, headSha: approvedSha, statusContext: 'Uptest-0123456789abcdef', state: 'success'}), /Invalid approved/);
      assert.deepEqual(f.calls, []);
    }
  }
});

test('workflow isolates trusted policy/reporting code from PR execution', () => {
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', `file://${__filename}`), 'utf8');
  const admission = workflow.split('  authorize:\n')[1].split('\n  pending:\n')[0];
  const pending = workflow.split('  pending:\n')[1].split('\n  uptest:\n')[0];
  const execution = workflow.split('  uptest:\n')[1].split('\n  result:\n')[0];
  const result = workflow.split('  result:\n')[1];
  for (const trusted of [admission, pending, result]) {
    assert.match(trusted, /ref: \$\{\{ github\.workflow_sha \}\}/);
    assert.doesNotMatch(trusted, /make |gh pr checkout|submodules: true/);
    assert.match(trusted, /persist-credentials: false/);
  }
  assert.match(execution, /ref: \$\{\{ needs\.authorize\.outputs\.head_sha \}\}/);
  const trustedCheckout = execution.indexOf('ref: ${{ github.workflow_sha }}');
  const privacyCheck = execution.indexOf('await requirePrivateRepository({github, context});');
  const approvedCheckout = execution.indexOf('ref: ${{ needs.authorize.outputs.head_sha }}');
  const credentials = execution.indexOf('UPTEST_CLOUD_CREDENTIALS:');
  assert.ok(trustedCheckout >= 0 && trustedCheckout < privacyCheck &&
    privacyCheck < approvedCheckout && approvedCheckout < credentials,
  'execution must recheck live privacy from trusted code before PR checkout and credentials');
  assert.match(execution.slice(0, privacyCheck), /persist-credentials: false/);
  assert.doesNotMatch(execution.slice(0, privacyCheck), /submodules: true|make |secrets\./);
  const approvedCheckoutStep = execution.split('      - name: Checkout the approved internal commit\n')[1].split('\n      - name:')[0];
  assert.match(approvedCheckoutStep, /ref: \$\{\{ needs\.authorize\.outputs\.head_sha \}\}/);
  assert.match(approvedCheckoutStep, /persist-credentials: false/);
  assert.match(execution, /permissions:\n      contents: read/);
  assert.doesNotMatch(execution, /statuses: write|pull-requests: write|GH_TOKEN:|GITHUB_TOKEN:|gh pr checkout/);
  assert.match(execution, /concurrency:\n      group: privileged-e2e-\$\{\{ github\.repository \}\}\n      cancel-in-progress: false\n      queue: max/);
  assert.doesNotMatch(workflow, /^concurrency:/m);
  assert.doesNotMatch(admission, /concurrency:/);
  for (const privileged of [pending, execution, result]) {
    assert.match(privileged, /github\.event\.repository\.private == true/);
    assert.match(privileged, /needs\.authorize\.outputs\.private_repository == 'true'/);
  }
  for (const reporter of [pending, result]) {
    assert.match(reporter, /group: privileged-e2e-status-\$\{\{ github\.repository \}\}-\$\{\{ needs\.authorize\.outputs\.head_sha \}\}-\$\{\{ needs\.authorize\.outputs\.status_context \}\}/);
    assert.match(reporter, /cancel-in-progress: false\n      queue: max/);
  }
  assert.match(execution, /timeout-minutes: 360/);
  assert.doesNotMatch(workflow, /echo "\$\{\{ secrets\./);
});

test('the actual queued or retried execution rechecks privacy after successful admission and pending', async () => {
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', `file://${__filename}`), 'utf8');
  const execution = workflow.split('  uptest:\n')[1].split('\n  result:\n')[0];
  const block = execution.split('          script: |\n')[1].split('\n      - name:')[0];
  const script = block.trimEnd().split('\n').map(line => line.slice(12)).join('\n');
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const run = new AsyncFunction('require', 'github', 'context', script);
  const mockRequire = path => {
    assert.equal(path, './.github/scripts/e2e-policy.cjs');
    return {requirePrivateRepository};
  };
  for (const [mutate, expected] of [
    [() => {}, null],
    [f => {f.liveRepository.private = false; f.liveRepository.visibility = 'public';}, /private repository executor/],
    [f => {f.liveRepository.visibility = 'internal';}, /private repository executor/],
    [f => {delete f.liveRepository.private;}, /private repository executor/],
    [f => {delete f.liveRepository.visibility;}, /private repository executor/],
    [f => {f.liveRepository.id = 99;}, /live repository identity/],
    [f => {f.github.rest.repos.get = async () => {throw new Error('Repository API unavailable');};}, /Repository API unavailable/],
  ]) {
    const f = fixture();
    await authorize(f);
    await report({...f, headSha: approvedSha, statusContext: f.outputs.status_context, state: 'pending'});
    mutate(f);
    f.context.runAttempt = 2;
    f.calls.length = 0;
    assert.equal(f.outputs.allowed, 'true');
    assert.equal(f.outputs.private_repository, 'true');
    assert.equal(f.context.payload.repository.private, true);
    if (expected) await assert.rejects(run(mockRequire, f.github, f.context), expected);
    else await run(mockRequire, f.github, f.context);
    assert.ok(f.calls.every(([name]) => name === 'repository'));
    if (!expected) assert.deepEqual(f.calls.map(([name]) => name), ['repository']);
    assert.equal(f.history.length, 1);
    assert.equal(f.history[0].state, 'pending');
  }
});


test('the actual result job distinguishes test outcomes from incomplete execution', async () => {
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', `file://${__filename}`), 'utf8');
  const resultJob = workflow.split('  result:\n')[1];
  assert.ok(resultJob, 'trusted result job must exist');
  const block = resultJob.split('          script: |\n')[1];
  assert.ok(block, 'trusted result GitHubScript must exist');
  const script = block.trimEnd().split('\n').map(line => line.slice(12)).join('\n');
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const run = new AsyncFunction('require', 'github', 'context', 'core', 'process', script);
  assert.match(workflow, /private_executor_result: \$\{\{ steps\.private_executor\.outcome \}\}/);
  assert.match(workflow, /test_result: \$\{\{ steps\.uptest\.outcome \}\}/);
  assert.match(workflow, /name: Recheck live private executor before PR checkout\n        id: private_executor/);
  assert.match(workflow, /name: Run Uptest\n        id: uptest/);
  assert.match(resultJob, /E2E_PRIVATE_EXECUTOR_RESULT: \$\{\{ needs\.uptest\.outputs\.private_executor_result \}\}/);
  assert.match(resultJob, /E2E_TEST_RESULT: \$\{\{ needs\.uptest\.outputs\.test_result \}\}/);
  for (const step of ['dump', 'artifact', 'cleanup']) {
    assert.match(workflow, new RegExp(`${step}_result: \\$\\{\\{ steps\\.${step}\\.outcome \\}\\}`));
    assert.match(resultJob, new RegExp(`E2E_${step.toUpperCase()}_RESULT: \\$\\{\\{ needs\\.uptest\\.outputs\\.${step}_result \\}\\}`));
  }
  for (const [executionResult, privateExecutorResult, testResult, expected, postResults = {}] of [
    ['success', 'success', 'success', 'success'],
    ['failure', 'success', 'failure', 'failure'],
    ['failure', 'failure', 'skipped', 'error'],
    ['failure', 'skipped', 'skipped', 'error'],
    ['failure', '', '', 'error'],
    ['failure', 'success', 'skipped', 'error'],
    ['failure', 'success', 'success', 'error'],
    ['cancelled', 'success', 'cancelled', 'error'],
    ['cancelled', 'success', 'success', 'error'],
    ['cancelled', 'success', 'failure', 'error'],
    ['skipped', '', '', 'error'],
    ...['DUMP', 'ARTIFACT', 'CLEANUP'].flatMap(step =>
      ['failure', 'skipped', 'cancelled', ''].map(outcome =>
        ['failure', 'success', 'failure', 'error', {[`E2E_${step}_RESULT`]: outcome}])),
    ['failure', 'success', 'success', 'error', {E2E_ARTIFACT_RESULT: 'failure'}],
  ]) {
    const reports = [];
    const statusContext = 'Uptest-0123456789abcdef';
    const env = {
      APPROVED_SHA: approvedSha, E2E_HEAD_SHA: approvedSha,
      STATUS_CONTEXT: statusContext, E2E_STATUS_CONTEXT: statusContext,
      EXECUTION_RESULT: executionResult, E2E_RESULT: executionResult,
      E2E_PRIVATE_EXECUTOR_RESULT: privateExecutorResult, E2E_TEST_RESULT: testResult,
      E2E_DUMP_RESULT: 'success', E2E_ARTIFACT_RESULT: 'success', E2E_CLEANUP_RESULT: 'success',
      PENDING_RESULT: 'failure', E2E_PENDING_RESULT: 'failure',
      ...postResults,
    };
    const mockRequire = path => {
      assert.equal(path, './.github/scripts/e2e-policy.cjs');
      return {report: async args => {reports.push(args); return {published: true, owner: 17};}};
    };
    await run(mockRequire, {}, {}, {info: () => {}}, {env});
    assert.equal(reports.length, 1);
    assert.equal(reports[0].headSha, approvedSha);
    assert.equal(reports[0].statusContext, statusContext);
    assert.equal(reports[0].state, expected, executionResult);
  }
});

test('a failed execution privacy API followed by reporter recovery publishes incomplete, not failed tests', async () => {
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', `file://${__filename}`), 'utf8');
  const execution = workflow.split('  uptest:\n')[1].split('\n  result:\n')[0];
  const executionBlock = execution.split('          script: |\n')[1].split('\n      - name:')[0];
  const resultBlock = workflow.split('  result:\n')[1].split('          script: |\n')[1];
  const unindent = block => block.trimEnd().split('\n').map(line => line.slice(12)).join('\n');
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runExecution = new AsyncFunction('require', 'github', 'context', unindent(executionBlock));
  const runResult = new AsyncFunction('require', 'github', 'context', 'core', 'process', unindent(resultBlock));
  const mockRequire = path => {
    assert.equal(path, './.github/scripts/e2e-policy.cjs');
    return {requirePrivateRepository, report};
  };
  const f = fixture();
  await authorize(f);
  await report({...f, headSha: approvedSha, statusContext: f.outputs.status_context, state: 'pending'});
  const liveRepository = f.github.rest.repos.get;
  f.github.rest.repos.get = async () => {throw new Error('Repository API unavailable');};
  await assert.rejects(runExecution(mockRequire, f.github, f.context), /Repository API unavailable/);
  f.github.rest.repos.get = liveRepository;
  await runResult(mockRequire, f.github, f.context, {info: () => {}}, {env: {
    E2E_HEAD_SHA: approvedSha, E2E_STATUS_CONTEXT: f.outputs.status_context,
    APPROVED_SHA: approvedSha, STATUS_CONTEXT: f.outputs.status_context,
    E2E_RESULT: 'failure', E2E_PRIVATE_EXECUTOR_RESULT: 'failure', E2E_TEST_RESULT: 'skipped',
    EXECUTION_RESULT: 'failure', E2E_PENDING_RESULT: 'success', PENDING_RESULT: 'success',
  }});
  assert.deepEqual(f.history.map(status => status.state), ['error', 'pending']);
  assert.match(f.history[0].description, /Could not complete$/);
});

test('actual workflow setup failures skip the measured test and report incomplete execution', async () => {
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', `file://${__filename}`), 'utf8');
  const execution = workflow.split('  uptest:\n')[1].split('\n  result:\n')[0];
  const preparation = execution.split('      - name: Prepare Uptest\n')[1].split('\n      - name:')[0];
  const testStep = execution.split('      - name: Run Uptest\n')[1].split('\n      - name:')[0];
  const unindent = block => block.trimEnd().split('\n').map(line => line.slice(10)).join('\n');
  const deployment = execution.split('      - name: Deploy and prepare the provider\n')[1].split('\n      - name:')[0];
  const setupScript = unindent(preparation.split('        run: |\n')[1]) + '\n' + unindent(deployment.split('        run: |\n')[1]);
  const testCommand = testStep.match(/\n        run: (.+)/)[1];
  assert.match(testCommand, /^make uptest UPTEST_SETUP_SCRIPT= KIND_CLUSTER_NAME="\$KIND_CLUSTER_NAME" KUBECONFIG="\$KUBECONFIG" E2E_KUBE_CONTEXT="\$E2E_KUBE_CONTEXT"$/);
  assert.match(setupScript, /make uptest\.render[\s\S]*for target in uptest\.setup controlplane\.context\.prepare controlplane\.dump\.required[\s\S]*make --question "\$target"[\s\S]*make local-deploy [^\n]*\nmake uptest\.setup /);
  assert.doesNotMatch(preparation, /id: uptest/);
  assert.match(preparation, /UPTEST_CLOUD_CREDENTIALS: \$\{\{ secrets\.UPTEST_CLOUD_CREDENTIALS \}\}/);
  assert.doesNotMatch(testStep, /make e2e|make local-deploy|mkdir |printf /);
  const makefile = readFileSync(new URL('../../Makefile', `file://${__filename}`), 'utf8');
  assert.match(makefile, /^uptest\.prepare: \$\(UPTEST\) \$\(KUBECTL\) \$\(CHAINSAW\) \$\(CROSSPLANE_CLI\)$/m);
  assert.match(makefile, /^uptest: uptest\.prepare$/m);
  const resultBlock = workflow.split('  result:\n')[1].split('          script: |\n')[1];
  const resultScript = resultBlock.trimEnd().split('\n').map(line => line.slice(12)).join('\n');
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runResult = new AsyncFunction('require', 'github', 'context', 'core', 'process', resultScript);
  const directory = mkdtempSync(join(tmpdir(), 'e2e-policy-'));
  try {
    mkdirSync(join(directory, 'bin'));
    writeFileSync(join(directory, 'bin/make'), '#!/bin/sh\nif [ "$1" = --question ]; then\n  echo "question-$2" >> "$MAKE_TRACE"\n  exit "$SETUP_TARGET_STATUS"\nfi\nfor target in "$@"; do\n  case "$target" in *=*) continue;; esac\n  echo "$target" >> "$MAKE_TRACE"\n  if [ "$target" = "$FAIL_TARGET" ]; then\n    echo "$PRIVATE_DIAGNOSTIC"\n    echo "$PRIVATE_DIAGNOSTIC" >&2\n    exit 42\n  fi\ndone\n', {mode: 0o755});
    const prepared = ['uptest.render', 'question-uptest.setup', 'question-controlplane.context.prepare', 'question-controlplane.dump.required'];
    for (const [failTarget, expectedTargets, expected, credentials = 'synthetic-fixture', queryStatus = '1'] of [
      ['uptest.render', ['uptest.render'], 'error'],
      ['', ['uptest.render', 'question-uptest.setup'], 'error', 'synthetic-fixture', '2'],
      ['', [], 'error', ''],
      ['local-deploy', [...prepared, 'local-deploy'], 'error'],
      ['uptest.setup', [...prepared, 'local-deploy', 'uptest.setup'], 'error'],
      ['uptest', [...prepared, 'local-deploy', 'uptest.setup', 'uptest'], 'failure'],
      ['', [...prepared, 'local-deploy', 'uptest.setup', 'uptest'], 'success'],
      ['', [...prepared, 'local-deploy', 'uptest.setup', 'uptest'], 'success', 'synthetic-fixture', '0'],
    ]) {
      const trace = join(directory, 'trace');
      writeFileSync(trace, '');
      rmSync(join(directory, '.work'), {recursive: true, force: true});
      const env = {...process.env, PATH: `${join(directory, 'bin')}:${process.env.PATH}`,
        MAKE_TRACE: trace, FAIL_TARGET: failTarget, RUNNER_TEMP: directory,
        SETUP_TARGET_STATUS: queryStatus, PRIVATE_DIAGNOSTIC: 'synthetic-private-render-diagnostic',
        UPTEST_DATASOURCE: failTarget === 'uptest.render' ? 'x: [' : 'fixture-data',
        UPTEST_CLOUD_CREDENTIALS: credentials};
      const setup = spawnSync('bash', ['-e', '-c', setupScript], {cwd: directory, env, encoding: 'utf8'});
      assert.ifError(setup.error);
      if (failTarget === 'uptest.render') assert.doesNotMatch(setup.stdout + setup.stderr, /synthetic-private-render-diagnostic/);
      const tests = setup.status === 0 ? spawnSync('bash', ['-e', '-c', testCommand],
        {cwd: directory, env, encoding: 'utf8'}) : null;
      if (tests) assert.ifError(tests.error);
      const called = readFileSync(trace, 'utf8').trim();
      assert.deepEqual(called ? called.split('\n') : [], expectedTargets);
      if (credentials) assert.equal(readFileSync(join(directory, '.work/uptest-datasource.yaml'), 'utf8'), env.UPTEST_DATASOURCE + '\n');
      const testResult = !tests ? 'skipped' : tests.status === 0 ? 'success' : 'failure';
      const executionResult = setup.status === 0 && tests.status === 0 ? 'success' : 'failure';
      const reports = [];
      await runResult(() => ({report: async args => {reports.push(args); return {published: true};}}), {}, {},
        {info: () => {}}, {env: {APPROVED_SHA: approvedSha, E2E_HEAD_SHA: approvedSha,
          STATUS_CONTEXT: 'Uptest-0123456789abcdef', E2E_STATUS_CONTEXT: 'Uptest-0123456789abcdef',
          EXECUTION_RESULT: executionResult, E2E_RESULT: executionResult,
          E2E_PRIVATE_EXECUTOR_RESULT: 'success', E2E_TEST_RESULT: testResult,
          E2E_DUMP_RESULT: 'success', E2E_ARTIFACT_RESULT: 'success', E2E_CLEANUP_RESULT: 'success'}});
      assert.equal(reports[0].state, expected, failTarget);
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('workflow preparation rejects legacy capabilities before deployment', () => {
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', `file://${__filename}`), 'utf8');
  const preparation = workflow.split('      - name: Prepare Uptest\n')[1].split('\n      - name:')[0];
  const script = preparation.split('        run: |\n')[1].trimEnd().split('\n').map(line => line.slice(10)).join('\n');
  const directory = mkdtempSync(join(tmpdir(), 'e2e-legacy-'));
  try {
    const marker = join(directory, 'deployed');
    for (const render of ['', 'uptest.render:\n\t@true\n', 'uptest.render uptest.setup:\n\t@true\n', 'uptest.render uptest.setup controlplane.context.prepare:\n\t@true\n']) {
      writeFileSync(join(directory, 'Makefile'), render + 'local-deploy:\n\t@touch "$(DEPLOY_MARKER)"\n');
      const result = spawnSync('bash', ['-e', '-c', script], {cwd: directory, encoding: 'utf8',
        env: {...process.env, RUNNER_TEMP: directory, DEPLOY_MARKER: marker,
          UPTEST_CLOUD_CREDENTIALS: 'synthetic-fixture', UPTEST_DATASOURCE: 'fixture: value'}});
      assert.ifError(result.error);
      assert.notEqual(result.status, 0);
      assert.throws(() => readFileSync(marker), {code: 'ENOENT'});
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('private preparation preserves the deployment umask and removes private render files', () => {
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', 'file://' + __filename), 'utf8');
  const preparation = workflow.split('      - name: Prepare Uptest\n')[1].split('\n      - name:')[0];
  const deployment = workflow.split('      - name: Deploy and prepare the provider\n')[1].split('\n      - name:')[0];
  const script = [preparation, deployment].map(step => step.split('        run: |\n')[1].trimEnd().split('\n').map(line => line.slice(10)).join('\n')).join('\n');
  const directory = mkdtempSync(join(tmpdir(), 'e2e-umask-'));
  try {
    writeFileSync(join(directory, 'Makefile'), [
      '.PHONY: uptest.render uptest.setup controlplane.context.prepare controlplane.dump.required',
      'uptest.render:\n\t@printf "%s\\n" "$$UPTEST_TEST_DIR" > "$(RENDER_TRACE)"',
      'uptest.setup controlplane.context.prepare controlplane.dump.required:\n\t@true',
      'local-deploy:\n\t@"$(NODE_BINARY)" -e \'const fs=require("node:fs");fs.closeSync(fs.openSync(process.env.BUILD_ARTIFACT,"w",0o777))\'',
    ].join('\n'));
    for (const mask of ['022', '002']) {
      const binary = join(directory, 'provider-' + mask);
      const trace = join(directory, 'render-trace');
      const result = spawnSync('bash', ['-e', '-c', 'umask ' + mask + '\n' + script], {cwd: directory, encoding: 'utf8',
        env: {...process.env, RUNNER_TEMP: directory, NODE_BINARY: process.execPath, BUILD_ARTIFACT: binary,
          RENDER_TRACE: trace, UPTEST_CLOUD_CREDENTIALS: 'synthetic-fixture', UPTEST_DATASOURCE: 'fixture: value'}});
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(statSync(binary).mode & 0o777, 0o777 & ~Number.parseInt(mask, 8));
      assert.equal(statSync(join(directory, '.work/uptest-datasource.yaml')).mode & 0o777, 0o600);
      assert.throws(() => statSync(readFileSync(trace, 'utf8').trim()), {code: 'ENOENT'});
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('required collection attempts every command and propagates real failures to the reporter', async () => {
  const makefile = readFileSync(new URL('../../Makefile', 'file://' + __filename), 'utf8');
  const target = makefile.slice(makefile.indexOf('controlplane.dump.required:'), makefile.indexOf('\nlocal-deploy:'));
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', 'file://' + __filename), 'utf8');
  const dumpStep = workflow.split('      - name: Collect Cluster Dump\n')[1].split('\n      - name:')[0];
  assert.match(dumpStep, /run: make controlplane\.dump\.required/);
  const resultBlock = workflow.split('  result:\n')[1].split('          script: |\n')[1];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runResult = new AsyncFunction('require', 'github', 'context', 'core', 'process',
    resultBlock.trimEnd().split('\n').map(line => line.slice(12)).join('\n'));
  const directory = mkdtempSync(join(tmpdir(), 'e2e-dump-'));
  try {
    const kubectl = join(directory, 'kubectl');
    const trace = join(directory, 'trace');
    writeFileSync(kubectl, '#!/bin/sh\n[ "$1" = --kubeconfig ] && [ "$2" = "$EXPECTED_CONFIG" ] && [ "$3" = --context ] && [ "$4" = kind-local-dev ] || exit 97\nshift 4\nif [ "$1" = cluster-info ]; then key=cluster; elif [ "$4" = -o ]; then key=yaml; else key=text; fi\necho "$key" >> "$COLLECT_TRACE"\nif [ "$key" = "$FAIL_COLLECTION" ]; then exit 42; fi\necho synthetic-dump\n', {mode: 0o755});
    const kubeconfig = join(directory, 'job.kubeconfig');
    writeFileSync(kubeconfig, 'synthetic-kind-config');
    writeFileSync(join(directory, 'Makefile'), 'KUBECTL := ' + kubectl + '\nKIND_CLUSTER_NAME := local-dev\nKUBECONFIG := ' + kubeconfig + '\nE2E_KUBE_CONTEXT := kind-local-dev\nCONTROLPLANE_DUMP_DIRECTORY := ' + join(directory, 'dump') + '\n' + target);
    for (const failure of ['', 'cluster', 'text', 'yaml']) {
      writeFileSync(trace, '');
      const collected = spawnSync('make', ['--no-print-directory', 'controlplane.dump.required'], {cwd: directory, encoding: 'utf8',
        env: {...process.env, COLLECT_TRACE: trace, FAIL_COLLECTION: failure, EXPECTED_CONFIG: kubeconfig}});
      assert.ifError(collected.error);
      assert.equal(collected.status === 0, failure === '', collected.stderr);
      assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'), ['cluster', 'text', 'yaml']);
      for (const testResult of ['success', 'failure']) {
        const reports = [];
        await runResult(() => ({report: async args => {reports.push(args); return {published: true};}}), {}, {}, {info: () => {}},
          {env: {APPROVED_SHA: approvedSha, STATUS_CONTEXT: 'Uptest-0123456789abcdef',
            EXECUTION_RESULT: failure || testResult === 'failure' ? 'failure' : 'success',
            E2E_PRIVATE_EXECUTOR_RESULT: 'success', E2E_TEST_RESULT: testResult,
            E2E_DUMP_RESULT: collected.status === 0 ? 'success' : 'failure',
            E2E_ARTIFACT_RESULT: 'success', E2E_CLEANUP_RESULT: 'success'}});
        assert.equal(reports[0].state, failure ? 'error' : testResult);
      }
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('trusted setup preserves the configured runner cluster and derives its context once', () => {
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', 'file://' + __filename), 'utf8');
  const setup = workflow.split('      - name: Isolate the E2E kubeconfig\n')[1].split('\n      - name:')[0];
  const lines = setup.split('        run: |\n')[1].trimEnd().split('\n');
  const end = lines.findIndex(line => line.trim() && !line.startsWith('          '));
  const script = (end < 0 ? lines : lines.slice(0, end)).map(line => line.slice(10)).join('\n');
  const directory = mkdtempSync(join(tmpdir(), 'e2e-runner-cluster-'));
  try {
    const output = join(directory, 'github-env');
    const kubeconfig = join(directory, 'job.kubeconfig');
    for (const [configured, valid] of [[undefined, true], ['runner.e2e-dedicated', true],
      ['', false], ['invalid cluster', false], ['Runner', false], ['runner\nKIND_CLUSTER_NAME=local-dev', false]]) {
      writeFileSync(output, '');
      const env = {...process.env, E2E_KUBECONFIG: kubeconfig, GITHUB_ENV: output,
        E2E_KUBE_CONTEXT: 'unrelated-runner-context'};
      if (configured === undefined) delete env.KIND_CLUSTER_NAME;
      else env.KIND_CLUSTER_NAME = configured;
      const result = spawnSync('bash', ['-e', '-c', script], {cwd: directory, env, encoding: 'utf8'});
      assert.ifError(result.error);
      assert.equal(result.status === 0, valid, result.stderr);
      const cluster = configured ?? 'local-dev';
      assert.equal(readFileSync(output, 'utf8'), valid ?
        'KUBECONFIG=' + kubeconfig + '\nKIND_CLUSTER_NAME=' + cluster + '\nE2E_KUBE_CONTEXT=kind-' + cluster + '\n' : '');
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('cluster context proof gates post-test actions and binds them to the isolated Kind configuration', async () => {
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', 'file://' + __filename), 'utf8');
  const makefile = readFileSync(new URL('../../Makefile', 'file://' + __filename), 'utf8');
  const step = name => workflow.split('      - name: ' + name + '\n')[1].split('\n      - name:')[0].split('\n  result:\n')[0];
  const shell = name => {
    const body = step(name);
    const inline = body.match(/\n        run: (.+)/)[1];
    if (inline !== '|') return inline;
    const lines = body.split('        run: |\n')[1].trimEnd().split('\n');
    const end = lines.findIndex(line => line.trim() && !line.startsWith('          '));
    return (end < 0 ? lines : lines.slice(0, end)).map(line => line.slice(10)).join('\n');
  };
  for (const name of ['Collect Cluster Dump', 'Upload Cluster Dump', 'Cleanup']) {
    assert.match(step(name), /if: always\(\) && steps\.cluster_context\.outputs\.ready == 'true'/);
    assert.doesNotMatch(step(name), /steps\.checkout\.outcome/);
  }
  assert.match(step('Isolate the E2E kubeconfig'), /E2E_KUBECONFIG: \$\{\{ runner\.temp \}\}\/cloudflare-e2e-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}\.kubeconfig/);
  assert.ok(workflow.indexOf('name: Isolate the E2E kubeconfig') < workflow.indexOf('name: Checkout trusted execution policy'));
  const bootstrap = shell('Establish the Kind test context');
  assert.doesNotMatch(bootstrap, /local-deploy|uptest\.setup/);
  const targets = makefile.slice(makefile.indexOf('.PHONY: controlplane.context.prepare'), makefile.indexOf('\nlocal-deploy:'));
  const resultBlock = workflow.split('  result:\n')[1].split('          script: |\n')[1];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const reportResult = new AsyncFunction('require', 'github', 'context', 'core', 'process',
    resultBlock.trimEnd().split('\n').map(line => line.slice(12)).join('\n'));
  const directory = mkdtempSync(join(tmpdir(), 'e2e-context-'));
  try {
    const kind = join(directory, 'kind');
    const kubectl = join(directory, 'kubectl');
    const kubeconfig = join(directory, 'cloudflare-e2e-123-1.kubeconfig');
    const output = join(directory, 'github-output');
    const environment = join(directory, 'github-env');
    const trace = join(directory, 'trace');
    const home = join(directory, 'foreign-home');
    mkdirSync(join(home, '.kube'), {recursive: true});
    const foreignConfig = join(home, '.kube/config');
    writeFileSync(kind, String.raw`#!/bin/sh
printf 'kind:%s\n' "$*" >> "$CALL_TRACE"
if [ "$1 $2" = 'get clusters' ]; then
  [ "$FAIL_BOOTSTRAP" != discovery ] || exit 42
  if [ "$EXPECTED_CLUSTER" != local-dev ]; then echo local-dev; fi
  if [ "$EXISTING_KIND" = 1 ]; then echo "$EXPECTED_CLUSTER"; fi
  exit 0
fi
if [ "$1 $2" = 'create cluster' ]; then
  [ "$3" = --name ] && [ "$4" = "$EXPECTED_CLUSTER" ] && [ "$5" = --kubeconfig ] && [ "$6" = "$EXPECTED_CONFIG" ] || exit 97
  [ "$FAIL_BOOTSTRAP" != create ] || exit 42
  exit 0
fi
if [ "$1 $2" = 'get kubeconfig' ]; then
  [ "$3" = --name ] && [ "$4" = "$EXPECTED_CLUSTER" ] || exit 97
  [ "$FAIL_BOOTSTRAP" != kubeconfig ] || exit 42
  if [ "$FAIL_BOOTSTRAP" = context ]; then echo unrelated-context; else echo "$EXPECTED_CONTEXT"; fi
  exit 0
fi
exit 98
`, {mode: 0o755});
    writeFileSync(kubectl, String.raw`#!/bin/sh
printf 'kubectl:%s\n' "$*" >> "$CALL_TRACE"
[ "$1" = --kubeconfig ] && [ "$2" = "$EXPECTED_CONFIG" ] && [ -s "$2" ] || exit 97
config=$2
shift 2
if [ "$1 $2" = 'config use-context' ]; then
  [ "$3" = "$EXPECTED_CONTEXT" ] && grep -Fx "$EXPECTED_CONTEXT" "$config" >/dev/null || exit 96
  printf '%s\n' "$EXPECTED_CONTEXT" "current-context=$EXPECTED_CONTEXT" > "$config"
  exit 0
fi
[ "$1" = --context ] && [ "$2" = "$EXPECTED_CONTEXT" ] || exit 95
grep -Fx "$EXPECTED_CONTEXT" "$config" >/dev/null || exit 96
shift 2
if [ "$1" = cluster-info ] && [ "$2" != dump ]; then
  [ "$FAIL_BOOTSTRAP" != probe ] || exit 42
  exit 0
fi
if [ "$1 $2" = 'cluster-info dump' ]; then
  [ "$3" = --output-directory ] || exit 94
  mkdir -p "$4"
  echo synthetic-dump > "$4/cluster-info.txt"
  exit 0
fi
if [ "$1 $2" = 'get crossplane' ]; then echo synthetic-dump; exit 0; fi
if [ "$1 $2 $3" = 'delete managed --all' ]; then exit 0; fi
exit 98
`, {mode: 0o755});
    writeFileSync(join(directory, 'Makefile'), [
      'KIND := ' + kind, 'KUBECTL := ' + kubectl,
      'CONTROLPLANE_DUMP_DIRECTORY := ' + join(directory, '_output/controlplane-dump'),
      '.PHONY: uptest.render uptest.setup local-deploy uptest build.vars',
      'uptest.render:\n\t@echo stage:render >> "$(CALL_TRACE)"\n\t@test "$$FAIL_RENDER" != 1',
      'local-deploy:\n\t@test "$(KUBECONFIG)" = "$$EXPECTED_CONFIG"\n\t@echo stage:helm >> "$(CALL_TRACE)"\n\t@test "$$FAIL_LATE" != helm\n\t@echo stage:provider >> "$(CALL_TRACE)"\n\t@test "$$FAIL_LATE" != provider',
      'uptest.setup:\n\t@echo stage:setup >> "$(CALL_TRACE)"\n\t@test "$$FAIL_LATE" != setup',
      'uptest:\n\t@echo stage:test >> "$(CALL_TRACE)"\n\t@test "$$FAIL_LATE" != test',
      'build.vars:\n\t@printf "KIND=%s\\nKUBECTL=%s\\n" "$(KIND)" "$(KUBECTL)"', targets,
    ].join('\n'));
    const scenarios = [
      {name: 'render', render: true},
      {name: 'discovery', bootstrap: 'discovery'},
      {name: 'create-failure', bootstrap: 'create', existing: false},
      {name: 'kubeconfig', bootstrap: 'kubeconfig'},
      {name: 'wrong-context', bootstrap: 'context'},
      {name: 'unreachable-context', bootstrap: 'probe'},
      ...['helm', 'provider', 'setup', 'test'].map(late => ({name: late, late, ready: true})),
      {name: 'existing-cluster', ready: true},
      {name: 'new-cluster', existing: false, ready: true},
      {name: 'changed-current-contexts', changed: true, ready: true},
      {name: 'missing-isolated-config', missing: 'config', ready: true},
      {name: 'missing-explicit-context', missing: 'context', ready: true},
    ];
    for (const scenario of [undefined, 'runner.e2e-dedicated'].flatMap(configuredCluster =>
      scenarios.map(scenario => ({...scenario, configuredCluster})))) {
      const {configuredCluster} = scenario;
      const expectedCluster = configuredCluster ?? 'local-dev';
      const expectedContext = 'kind-' + expectedCluster;
      writeFileSync(trace, '');
      writeFileSync(output, '');
      writeFileSync(environment, '');
      writeFileSync(foreignConfig, 'unrelated-runner-current-context');
      rmSync(kubeconfig, {force: true});
      const env = {...process.env, HOME: home, RUNNER_TEMP: directory,
        KUBECONFIG: foreignConfig, E2E_KUBECONFIG: kubeconfig, E2E_KUBE_CONTEXT: 'unrelated-runner-context',
        EXPECTED_CLUSTER: expectedCluster, EXPECTED_CONTEXT: expectedContext,
        EXPECTED_CONFIG: kubeconfig, GITHUB_OUTPUT: output, GITHUB_ENV: environment, CALL_TRACE: trace,
        EXISTING_KIND: scenario.existing === false ? '0' : '1', FAIL_BOOTSTRAP: scenario.bootstrap || '',
        FAIL_RENDER: scenario.render ? '1' : '0', FAIL_LATE: scenario.late || '',
        UPTEST_CLOUD_CREDENTIALS: 'synthetic-fixture', UPTEST_DATASOURCE: 'fixture: value'};
      if (configuredCluster === undefined) delete env.KIND_CLUSTER_NAME;
      else env.KIND_CLUSTER_NAME = configuredCluster;
      const run = (script, environment = env) => {
        const result = spawnSync('bash', ['-e', '-c', script], {cwd: directory, env: environment, encoding: 'utf8'});
        assert.ifError(result.error);
        return result;
      };
      const isolated = run(shell('Isolate the E2E kubeconfig'));
      assert.equal(isolated.status, 0, isolated.stderr);
      const exported = readFileSync(environment, 'utf8');
      assert.equal(exported, 'KUBECONFIG=' + kubeconfig + '\nKIND_CLUSTER_NAME=' + expectedCluster + '\nE2E_KUBE_CONTEXT=' + expectedContext + '\n');
      Object.assign(env, Object.fromEntries(exported.trimEnd().split('\n').map(line => {
        const separator = line.indexOf('=');
        return [line.slice(0, separator), line.slice(separator + 1)];
      })));
      const prepared = run(shell('Prepare Uptest'));
      const bound = prepared.status === 0 ? run(bootstrap) : null;
      const ready = readFileSync(output, 'utf8').includes('ready=true\n');
      assert.equal(ready, Boolean(scenario.ready), scenario.name + ': context proof');
      const deployed = bound?.status === 0 ? run(shell('Deploy and prepare the provider')) : null;
      const tests = deployed?.status === 0 ? run(shell('Run Uptest')) : null;
      if (scenario.changed) {
        writeFileSync(foreignConfig, 'changed-unrelated-runner-current-context');
        writeFileSync(kubeconfig, expectedContext + '\ncurrent-context=unrelated-context\n');
      }
      const foreignBeforePost = readFileSync(foreignConfig, 'utf8');
      const postEnv = {...env};
      if (scenario.missing === 'config') rmSync(kubeconfig);
      if (scenario.missing === 'context') postEnv.E2E_KUBE_CONTEXT = '';
      const beforePost = readFileSync(trace, 'utf8');
      const dumped = ready ? run(shell('Collect Cluster Dump'), postEnv) : null;
      if (ready) writeFileSync(trace, readFileSync(trace, 'utf8') + 'artifact-upload\n');
      const cleaned = ready ? run(shell('Cleanup'), postEnv) : null;
      const afterPost = readFileSync(trace, 'utf8');
      const postCalls = afterPost.slice(beforePost.length).trim().split('\n').filter(Boolean);
      assert.equal(readFileSync(foreignConfig, 'utf8'), foreignBeforePost, scenario.name + ': default config untouched');
      if (!ready) {
        assert.deepEqual(postCalls, [], scenario.name + ': no post-test actions without proof');
        assert.equal(deployed, null);
      } else if (scenario.missing) {
        assert.notEqual(dumped.status, 0);
        assert.notEqual(cleaned.status, 0);
        assert.deepEqual(postCalls, ['artifact-upload'], scenario.name + ': missing binding cannot invoke kubectl');
      } else {
        assert.equal(dumped.status, 0, dumped.stderr);
        assert.equal(cleaned.status, 0, cleaned.stderr);
        assert.equal(postCalls.filter(call => call.startsWith('kubectl:')).length, 4);
        for (const call of postCalls.filter(call => call.startsWith('kubectl:'))) {
          assert.ok(call.startsWith('kubectl:--kubeconfig ' + kubeconfig + ' --context ' + expectedContext + ' '), call);
        }
        assert.ok(postCalls.some(call => call.endsWith(' delete managed --all')));
        assert.equal(statSync(kubeconfig).mode & 0o777, 0o600);
      }
      if (configuredCluster !== undefined) {
        assert.doesNotMatch(afterPost, /--name local-dev(?: |$)|--context kind-local-dev(?: |$)/m, 'dedicated runner cluster must not touch the separate local-dev cluster');
      }
      if (scenario.existing !== false) assert.doesNotMatch(afterPost, /kind:create cluster/);
      if (scenario.render) assert.doesNotMatch(afterPost, /kind:|kubectl:/);
      if (scenario.name === 'new-cluster') assert.equal(afterPost.split('kind:create cluster').length - 1, 1);
      const reports = [];
      const testResult = !tests ? 'skipped' : tests.status === 0 ? 'success' : 'failure';
      await reportResult(() => ({report: async args => {reports.push(args); return {published: true};}}), {}, {}, {info: () => {}},
        {env: {APPROVED_SHA: approvedSha, STATUS_CONTEXT: 'Uptest-0123456789abcdef',
          EXECUTION_RESULT: tests?.status === 0 && dumped?.status === 0 && cleaned?.status === 0 ? 'success' : 'failure',
          E2E_PRIVATE_EXECUTOR_RESULT: 'success', E2E_TEST_RESULT: testResult,
          E2E_DUMP_RESULT: !dumped ? 'skipped' : dumped.status === 0 ? 'success' : 'failure',
          E2E_ARTIFACT_RESULT: ready ? 'success' : 'skipped',
          E2E_CLEANUP_RESULT: !cleaned ? 'skipped' : cleaned.status === 0 ? 'success' : 'failure'}});
      const expected = !ready || scenario.missing || ['helm', 'provider', 'setup'].includes(scenario.late) ? 'error' : scenario.late === 'test' ? 'failure' : 'success';
      assert.equal(reports[0].state, expected, expectedCluster + ': ' + scenario.name);
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('the real credential hook fails in preparation and is disabled only for the measured invocation', async () => {
  const workflow = readFileSync(new URL('../workflows/e2e.yaml', `file://${__filename}`), 'utf8');
  const execution = workflow.split('  uptest:\n')[1].split('\n  result:\n')[0];
  const preparation = execution.split('      - name: Prepare Uptest\n')[1].split('\n      - name:')[0];
  const deployment = execution.split('      - name: Deploy and prepare the provider\n')[1].split('\n      - name:')[0];
  const setupScript = [preparation, deployment].map(step => step.split('        run: |\n')[1].trimEnd().split('\n').map(line => line.slice(10)).join('\n')).join('\n');
  const testStep = execution.split('      - name: Run Uptest\n')[1].split('\n      - name:')[0];
  const testCommand = testStep.match(/\n        run: (.+)/)[1];
  const makefile = readFileSync(new URL('../../Makefile', `file://${__filename}`), 'utf8');
  const targets = makefile.slice(makefile.indexOf('UPTEST_SETUP_SCRIPT ?='), makefile.indexOf('\nlocal-deploy:'));
  assert.match(targets, /UPTEST_SETUP_SCRIPT \?= cluster\/test\/setup\.sh/);
  const resultBlock = workflow.split('  result:\n')[1].split('          script: |\n')[1];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runResult = new AsyncFunction('require', 'github', 'context', 'core', 'process',
    resultBlock.trimEnd().split('\n').map(line => line.slice(12)).join('\n'));
  const directory = mkdtempSync(join(tmpdir(), 'e2e-hook-'));
  try {
    mkdirSync(join(directory, 'bin'));
    mkdirSync(join(directory, 'cluster/test'), {recursive: true});
    writeFileSync(join(directory, 'cluster/test/setup.sh'),
      readFileSync(new URL('../../cluster/test/setup.sh', `file://${__filename}`), 'utf8'));
    writeFileSync(join(directory, 'bin/kubectl'), '#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = apply ]; then\n    cat >/dev/null\n    echo apply >> "$KUBECTL_TRACE"\n    if [ "$FAIL_SETUP" = 1 ]; then exit 42; fi\n    exit 0\n  fi\ndone\necho kubectl >> "$KUBECTL_TRACE"\n', {mode: 0o755});
    writeFileSync(join(directory, 'bin/uptest'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$UPTEST_TRACE"\n', {mode: 0o755});
    writeFileSync(join(directory, 'Makefile'), [
      `UPTEST := ${join(directory, 'bin/uptest')}`,
      `KUBECTL := ${join(directory, 'bin/kubectl')}`,
      `CHAINSAW := ${join(directory, 'bin/uptest')}`,
      `CROSSPLANE_CLI := ${join(directory, 'bin/uptest')}`,
      'CROSSPLANE_NAMESPACE := crossplane-system', 'PROJECT_NAME := provider-fixture',
      'INFO := true', 'OK := true', 'FAIL := false',
      'UPTEST_EXAMPLE_LIST := examples/fixture.yaml', targets, 'local-deploy:\n\t@true\n',
    ].join('\n'));
    for (const failSetup of ['1', '0']) {
      const kubectlTrace = join(directory, 'kubectl-trace');
      const uptestTrace = join(directory, 'uptest-trace');
      writeFileSync(kubectlTrace, '');
      writeFileSync(uptestTrace, '');
      const env = {...process.env, KUBECTL_TRACE: kubectlTrace, UPTEST_TRACE: uptestTrace,
        FAIL_SETUP: failSetup, RUNNER_TEMP: directory,
        UPTEST_CLOUD_CREDENTIALS: 'synthetic-fixture', UPTEST_DATASOURCE: 'fixture-data'};
      const setup = spawnSync('bash', ['-e', '-c', setupScript], {cwd: directory, env, encoding: 'utf8'});
      assert.ifError(setup.error);
      assert.equal(setup.status === 0, failSetup === '0', setup.stderr);
      assert.ok(readFileSync(kubectlTrace, 'utf8').includes('apply\n'));
      const setupCalls = readFileSync(kubectlTrace, 'utf8');
      const renderArguments = readFileSync(uptestTrace, 'utf8').split('\n');
      assert.ok(renderArguments.includes('--render-only'));
      assert.ok(renderArguments.includes('--setup-script='));
      writeFileSync(uptestTrace, '');
      const tests = setup.status === 0 ? spawnSync('bash', ['-e', '-c', testCommand],
        {cwd: directory, env, encoding: 'utf8'}) : null;
      if (tests) {assert.ifError(tests.error); assert.equal(tests.status, 0, tests.stderr);}
      assert.equal(readFileSync(kubectlTrace, 'utf8'), setupCalls, 'measured tests must not repeat credential setup');
      const runnerArguments = readFileSync(uptestTrace, 'utf8').trim().split('\n');
      if (tests) assert.ok(runnerArguments.includes('--setup-script='));
      else assert.deepEqual(runnerArguments, ['']);
      const f = fixture();
      await authorize(f);
      await report({...f, headSha: approvedSha, statusContext: f.outputs.status_context, state: 'pending'});
      const result = tests ? 'success' : 'failure';
      await runResult(() => ({report}), f.github, f.context, {info: () => {}}, {env: {
        APPROVED_SHA: approvedSha, E2E_HEAD_SHA: approvedSha,
        STATUS_CONTEXT: f.outputs.status_context, E2E_STATUS_CONTEXT: f.outputs.status_context,
        EXECUTION_RESULT: result, E2E_RESULT: result,
        E2E_PRIVATE_EXECUTOR_RESULT: 'success', E2E_TEST_RESULT: tests ? 'success' : 'skipped',
        E2E_DUMP_RESULT: 'success', E2E_ARTIFACT_RESULT: 'success', E2E_CLEANUP_RESULT: 'success',
      }});
      assert.equal(f.history[0].state, tests ? 'success' : 'error');
      if (tests) {
        writeFileSync(uptestTrace, '');
        const local = spawnSync('make', ['uptest'], {cwd: directory, env, encoding: 'utf8'});
        assert.ifError(local.error); assert.equal(local.status, 0, local.stderr);
        assert.ok(readFileSync(uptestTrace, 'utf8').split('\n').includes('--setup-script=cluster/test/setup.sh'),
          'local callers must retain the default hook');
      }
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});
