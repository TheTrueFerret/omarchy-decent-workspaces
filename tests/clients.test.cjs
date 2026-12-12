const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Exercise the actual model helpers without requiring a running QML engine.
const source = readFileSync(join(__dirname, '..', 'Workspaces.qml'), 'utf8');
function closing(open) {
  let depth = 1;
  let end = open + 1;
  while (depth && end < source.length) {
    if (source[end] === '{') depth++;
    if (source[end] === '}') depth--;
    end++;
  }
  return end;
}
function helper(name) {
  const start = source.indexOf(`  function ${name}(`);
  assert.notEqual(start, -1);
  return source.slice(start, closing(source.indexOf('{', start)));
}
// A binding's value, as the body of a function: a `{ ... }` block as it is,
// a plain expression (which ends at the first blank line) wrapped in a return.
function binding(name) {
  const match = source.match(new RegExp(`\\n  readonly property \\w+ ${name}: `));
  assert.ok(match);
  const start = match.index + match[0].length;
  if (source[start] === '{') return source.slice(start + 1, closing(start) - 1);
  return `return (${source.slice(start, source.indexOf('\n\n', start))})`;
}
function model() {
  const root = { liveClients: [], clientsLoaded: true, showIcons: true, maxIcons: 0, iconFor: c => c.class };
  const context = vm.createContext({ root });
  for (const name of ['clientsFor', 'hasWindows', 'iconsFor']) {
    vm.runInContext(helper(name), context);
    root[name] = context[name];
  }
  return root;
}
const client = (address, workspaceId, cls = 'app', extra = {}) => ({
  address, workspace: { id: workspaceId }, class: cls,
  mapped: true, hidden: false, ...extra
});

test('closed windows disappear even if workspace.toplevels is stale', () => {
  const root = model();
  const workspace = { id: 1, toplevels: { values: [{}, {}] } };
  root.liveClients = [client('a', 1, 'chat'), client('b', 1, 'terminal')];
  assert.equal(root.iconsFor(workspace), 'chat terminal');
  root.liveClients = [client('a', 1, 'chat')];
  assert.equal(root.iconsFor(workspace), 'chat');
  root.liveClients = [];
  assert.equal(root.iconsFor(workspace), '');
  assert.equal(root.hasWindows(workspace), false);
});

test('moves update source, destination and scratchpad occupancy', () => {
  const root = model();
  root.liveClients = [client('a', 1)];
  assert.equal(root.hasWindows({ id: 1 }), true);
  root.liveClients = [client('a', 2)];
  assert.equal(root.hasWindows({ id: 1 }), false);
  assert.equal(root.hasWindows({ id: 2 }), true);
  root.liveClients = [client('a', -99)];
  assert.equal(root.hasWindows({ id: 2 }), false);
  assert.equal(root.hasWindows({ id: -99 }), true);
});

test('filters invalid and unmapped clients', () => {
  const root = model();
  root.liveClients = [null, {}, client('a', 1),
    client('b', 1, 'app', { mapped: false }),
    client('d', 2)];
  assert.equal(root.clientsFor({ id: 1 }).length, 1);
  assert.equal(root.hasWindows(null), false);
});

test('icon limits and disabled icons retain their behavior', () => {
  const root = model();
  root.liveClients = [client('a', 1, 'chat'), client('b', 1, 'terminal')];
  root.maxIcons = 1;
  assert.equal(root.iconsFor({ id: 1 }), 'chat +1');
  root.liveClients = [client('a', 1, 'new-title-icon')];
  assert.equal(root.iconsFor({ id: 1 }), 'new-title-icon');
  root.showIcons = false;
  assert.equal(root.iconsFor({ id: 1 }), '');
  assert.equal(root.hasWindows({ id: 1 }), true);
});

test('workspace.toplevels stands in until the first snapshot', () => {
  const root = model();
  root.clientsLoaded = false;
  const workspace = { id: 1, toplevels: { values: [{ class: 'chat' }] } };
  assert.equal(root.iconsFor(workspace), 'chat');
  assert.equal(root.hasWindows({ id: 2 }), false);
  root.clientsLoaded = true;
  assert.equal(root.iconsFor(workspace), '');
});

test('hidden group tabs keep their icons and occupancy', () => {
  const root = model();
  root.liveClients = [client('a', 1, 'chat'),
    client('b', 1, 'terminal', { hidden: true, grouped: ['a', 'b'] })];
  assert.equal(root.iconsFor({ id: 1 }), 'chat terminal');
  root.liveClients = [client('b', 1, 'terminal', { hidden: true })];
  assert.equal(root.hasWindows({ id: 1 }), true);
});

test('events during a running query schedule one follow-up', () => {
  let starts = 0;
  const root = { clientsPending: false };
  const clientsProc = { running: true };
  const clientsDebounce = { start() { starts++; } };
  const context = vm.createContext({ root, clientsProc, clientsDebounce });
  vm.runInContext(helper('refreshClients'), context);
  for (let i = 0; i < 100; i++) context.refreshClients();
  assert.equal(root.clientsPending, true);
  assert.equal(starts, 0);
  clientsProc.running = false;
  const proc = source.slice(source.indexOf('id: clientsProc'));
  const handler = proc.match(/onRunningChanged: \{([\s\S]*?)\n    \}/)[1];
  context.running = false;
  vm.runInContext(handler, context);
  assert.equal(root.clientsPending, false);
  assert.equal(starts, 1);
  context.refreshClients();
  assert.equal(clientsProc.running, true);
});

// Omarchy's per-monitor blocks: one bar, on the monitor named screenName, runs
// the real visibleIds binding. Every monitor that appears is plugged in and
// shows the first workspace listed on it.
function bar(screenName, { state, workspaces, rules = [] }) {
  const names = [...new Set([screenName, ...workspaces.map(w => w.monitor.name)])];
  const monitors = names.map(name => ({
    name, activeWorkspace: workspaces.find(w => w.monitor.name === name) || null,
  }));
  const root = {
    screenName, perMonitor: true, showEmpty: true, omarchyMonitorBlocks: true, maxWorkspaceId: 10,
    blockSize: 10, revision: 0, workspaceRules: rules, rulesLoaded: true,
    hasWindows: workspace => workspace.windows > 0,
  };
  const Hyprland = {
    workspaces: { values: workspaces }, monitors: { values: monitors }, focusedWorkspace: null,
  };
  const context = vm.createContext({ root, Hyprland });
  for (const name of ['readBlocks', 'blockOf', 'blockOwnerOf', 'blockUnplugged', 'monitorNameOf',
    'ruleMonitorMatches', 'resolveRuleMonitor', 'ruleOwnerById', 'compareIds']) {
    vm.runInContext(helper(name), context);
    root[name] = context[name];
  }
  for (const name of ['hyprMonitor', 'activeId', 'effectiveMaxId', 'ownBlock', 'visibleIds']) {
    const value = new Function('root', 'Hyprland', binding(name));
    Object.defineProperty(root, name, { get: () => value(root, Hyprland) });
  }
  root.readBlocks(state);
  return root;
}
const ws = (id, monitor, windows = 1) => ({ id, monitor: { name: monitor }, windows });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test('only an unplugged monitor\'s block is left off the bars', () => {
  const state = '0\teDP-1\tPanel A\n1\t\tMonitor B\n2\tDP-2\tMonitor C\n';
  const workspaces = [ws(3, 'eDP-1'), ws(21, 'DP-2')];
  assert.deepEqual(bar('eDP-1', { state, workspaces }).visibleIds, range(1, 10));
  assert.deepEqual(bar('DP-2', { state, workspaces }).visibleIds, range(21, 30));
  // Without a state file, numbers still go to the nearest live workspace below.
  const loose = [ws(1, 'eDP-1'), ws(6, 'DP-2')];
  assert.deepEqual(bar('eDP-1', { state: '', workspaces: loose }).visibleIds, range(1, 5));
});

test('live workspaces and rules still show inside an unplugged block', () => {
  const state = '0\teDP-1\tPanel A\n1\t\tMonitor B\n';
  const workspaces = [ws(3, 'eDP-1'), ws(12, 'eDP-1', 0)];
  const rules = [{ id: 15, monitor: 'eDP-1' }];
  assert.deepEqual(bar('eDP-1', { state, workspaces, rules }).visibleIds, [...range(1, 10), 12, 15]);
});

test('Omarchy 4.6\'s state file wins, the old one stands in', () => {
  const root = { blocksText: '', legacyBlocksText: '' };
  const context = vm.createContext({ root });
  for (const name of ['readBlocks', 'readBlockFiles']) {
    vm.runInContext(helper(name), context);
    root[name] = context[name];
  }
  root.legacyBlocksText = '0\teDP-1\tPanel A\n';
  root.readBlockFiles();
  assert.deepEqual({ ...root.blockByMonitor }, { 'eDP-1': 0 });
  root.blocksText = '0\teDP-1\tPanel A\n1\tHDMI-A-1\tMonitor B\n';
  root.readBlockFiles();
  assert.deepEqual({ ...root.blockByMonitor }, { 'eDP-1': 0, 'HDMI-A-1': 1 });
});
