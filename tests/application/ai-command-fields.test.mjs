import test from 'node:test';
import assert from 'node:assert/strict';
import { planNetworkToolCommands } from '@hyd/application';
import { builder } from '../fixtures/E04A/graphs.mjs';

test('invalid creation batches identify the offending command even when design and input indices differ', () => {
  const project = builder('manual-json').finish();
  const tank = {
    kind: 'add-component',
    id: 'reservoir',
    label: '油箱',
    definitionId: 'teaching:tank',
    definitionVersion: 1,
    x: 200,
    y: 200,
  };
  const node = { kind: 'add-node', id: 'return', label: '回油', x: 200, y: 120 };
  const link = {
    kind: 'connect',
    id: 'drain',
    from: { kind: 'port', componentId: tank.id, portId: 'T' },
    to: { kind: 'node', nodeId: node.id },
    pipe: null,
  };
  function refuses(command, field) {
    const result = planNetworkToolCommands(project, [tank, node, command]);
    assert.equal(result.ok, false, field);
    assert.equal(result.diagnostics[0].field, '/commands/2/' + field);
    assert.equal(project.design.components.length, 0);
    assert.equal(project.design.nodes.length, 0);
    assert.equal(project.design.connections.length, 0);
  }
  refuses(tank, 'id');
  refuses(node, 'id');
  refuses({ ...tank, definitionId: 'teaching:unknown' }, 'definitionId');
  refuses({ ...tank, definitionVersion: 999 }, 'definitionVersion');
  refuses({ ...tank, definitionVersion: '1' }, 'definitionVersion');
  refuses({ ...link, from: { ...link.from, componentId: 'absent' } }, 'from/componentId');
  refuses({ ...link, from: { ...link.from, portId: 'absent' } }, 'from/portId');
  refuses({ ...link, to: { ...link.to, nodeId: 'absent' } }, 'to/nodeId');
  const accepted = planNetworkToolCommands(project, [tank, node, link]);
  assert.ok(accepted.ok, JSON.stringify(accepted.diagnostics));
  assert.deepEqual(accepted.value.commands, [tank, node, link]);
});
