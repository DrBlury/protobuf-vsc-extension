import { runInNewContext } from 'node:vm';
import { graphControls } from '../schemaGraphControls';
import type { SchemaGraph, SchemaGraphEdge, SchemaGraphNode } from '../../../shared/schemaGraph';

function symbol(id: string, kind: SchemaGraphNode['kind'] = 'message', file = '/src/types.proto'): SchemaGraphNode {
  return { id, label: id, file, kind, package: 'shipping' };
}

function edge(from: string, to: string, kind: SchemaGraphEdge['kind'] = 'field'): SchemaGraphEdge {
  return { from, to, kind, label: 'item' };
}

// Execute the actual webview controls without a browser dependency. Only the
// DOM elements used by the controls under test are modeled here.
function controls(graph: Pick<SchemaGraph, 'nodes' | 'edges'>, query = '') {
  const elements = new Map<string, { value: string; replaceChildren: jest.Mock; textContent?: string }>();
  const getElementById = (id: string) => {
    if (!elements.has(id)) {
      elements.set(id, { value: id === 'search-box' ? query : '', replaceChildren: jest.fn() });
    }
    return elements.get(id)!;
  };
  const postMessage = jest.fn();
  const context = {
    acquireVsCodeApi: () => ({ postMessage }),
    document: { getElementById },
    Option: class {
      constructor(
        public text: string,
        public value: string
      ) {}
    },
    innerWidth: 1024,
    matchMedia: () => ({ matches: false }),
    paintState: jest.fn(),
    centerNode: jest.fn(),
    graph,
    enter: { key: 'Enter', ctrlKey: true, preventDefault: jest.fn(), target: { matches: () => true } },
  };
  runInNewContext(
    graphControls +
      '\nvisible=graph.nodes; byId=new Map(visible.map(n=>[n.id,n])); enter.target=search; search.matches=()=>true;',
    context
  );
  return {
    run: (source: string) => runInNewContext(source, context),
    getElementById,
    postMessage,
    centerNode: context.centerNode,
  };
}

describe('schema graph webview', () => {
  it('finds shortest paths through cycles and respects the direction of references', () => {
    const { run } = controls({
      nodes: ['A', 'B', 'C', 'D', 'E'].map(id => symbol(id)),
      edges: [edge('A', 'B'), edge('B', 'C'), edge('C', 'A'), edge('C', 'E'), edge('A', 'D'), edge('D', 'E')],
    });
    expect(run("findPath('A','E',graph.edges)")).toEqual(['A', 'D', 'E']);
    expect(run("findPath('E','A',graph.edges)")).toEqual([]);
    expect(run("findPath('A','A',graph.edges)")).toEqual(['A']);
  });

  it('counts RPC dependencies while excluding services, nesting and self-links from the inbound test', () => {
    const { run } = controls({
      nodes: [symbol('Shipping', 'service'), symbol('Request'), symbol('Event'), symbol('Child'), symbol('Tree')],
      edges: [
        edge('Shipping', 'Request', 'rpcRequest'),
        edge('Shipping', 'Event', 'rpcResponse'),
        edge('Event', 'Child', 'nested'),
        edge('Tree', 'Tree'),
      ],
    });
    expect(run('Array.from(getOrphanIds(graph.nodes,graph.edges))')).toEqual(['Child', 'Tree']);
  });

  it('keeps duplicate basenames selectable and clears a filter only when its file leaves the scope', () => {
    const { run, getElementById } = controls({
      nodes: [symbol('Rocket', 'message', '/one/types.proto'), symbol('Ship', 'message', '/two/types.proto')],
      edges: [],
    });
    run("selectedFile='/two/types.proto';populateFilters(graph);");
    const file = getElementById('filter-file');
    expect(file.value).toBe('/two/types.proto');
    expect(file.replaceChildren.mock.calls[0]).toEqual([
      { text: 'All Files', value: '' },
      { text: '/one/types.proto', value: '/one/types.proto' },
      { text: '/two/types.proto', value: '/two/types.proto' },
    ]);
    run('populateFilters({nodes:graph.nodes.slice(0,1)});');
    expect(file.value).toBe('');
    expect(file.replaceChildren.mock.calls[1][1]).toEqual({ text: 'types.proto', value: '/one/types.proto' });
  });

  it('cycles backwards, matches fields once per symbol and opens the correct member', () => {
    const { run, getElementById, postMessage, centerNode } = controls(
      {
        nodes: [
          { ...symbol('Request'), fields: [{ name: 'tracking_id', type: 'string', kind: 'field' }] },
          {
            ...symbol('Order'),
            fields: [
              { name: 'reference', type: 'string', kind: 'field' },
              { name: 'tracking_id', type: 'string', kind: 'field' },
              { name: 'tracking_link', type: 'string', kind: 'field' },
            ],
          },
          symbol('Carrier'),
        ],
        edges: [],
      },
      'TRack'
    );
    run('searchMatches();');
    expect(getElementById('matches').textContent).toBe('2 of 3');
    run('searchNext(-1);keyAction(enter);');
    expect(centerNode).toHaveBeenLastCalledWith('Order', false);
    expect(postMessage).toHaveBeenCalledWith({ type: 'navigate', id: 'Order', field: 1 });
    run('searchNext(1);');
    expect(getElementById('matches').textContent).toBe('1 / 2');
    expect(centerNode).toHaveBeenLastCalledWith('Request', false);
  });
});
