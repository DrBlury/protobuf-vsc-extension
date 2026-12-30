import { runInNewContext } from 'node:vm';
import { PlaygroundManager } from '../playgroundManager';
import { ProtovalidatePlaygroundManager } from '../protovalidatePlaygroundManager';

// Exercise the emitted scripts and messages without launching grpcurl or a VS Code host.
function runView(html: string) {
  function element() {
    return {
      value: '',
      disabled: false,
      innerHTML: '',
      style: {},
      classList: { add: jest.fn(), remove: jest.fn() },
      addEventListener: jest.fn(),
      appendChild: jest.fn(),
      replaceChildren: jest.fn(),
    };
  }
  const elements = new Map(Array.from(html.matchAll(/ id="([^"]+)"/g), ([, id]) => [id, element()]));
  const get = (id: string) => elements.get(id)!;
  const postMessage = jest.fn();
  const window = { addEventListener: jest.fn() };
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], {
    acquireVsCodeApi: () => ({ postMessage }),
    document: { getElementById: get, createElement: element, querySelectorAll: () => [] },
    window,
  });
  const receive = (data: unknown) =>
    window.addEventListener.mock.calls.find(([name]) => name === 'message')![1]({ data });
  const fire = (id: string, event: string) =>
    get(id).addEventListener.mock.calls.find(([name]) => name === event)![1]();
  return { receive, get, fire, postMessage };
}

describe('Playground webviews', () => {
  it('only enables gRPC requests with a loaded service', () => {
    const { get, fire, receive, postMessage } = runView(PlaygroundManager.prototype['getHtmlContent']());
    receive({ command: 'setFile', file: '/workspace/schema.proto' });
    expect(get('sendBtn').disabled).toBe(true);
    receive({ command: 'servicesLoaded', services: ['example.Request'] });
    expect(get('sendBtn').disabled).toBe(false);
    fire('refreshServicesBtn', 'click');
    expect(postMessage).toHaveBeenLastCalledWith({ command: 'listServices', file: '/workspace/schema.proto' });
    expect(get('sendBtn').disabled).toBe(true);
    receive({ command: 'servicesLoaded', services: [] });
    expect(get('sendBtn').disabled).toBe(true);
    receive({ command: 'error', message: 'Unavailable' });
    expect(get('sendBtn').disabled).toBe(true);
  });

  it('invalidates validation results when the active rule or JSON value changes', () => {
    const { get, fire, receive, postMessage } = runView(ProtovalidatePlaygroundManager.prototype['getHtmlContent']());
    receive({ command: 'setRule', rule: { ruleText: 'min_len = 2' } });
    get('jsonInput').value = '"abc"';
    fire('validateBtn', 'click');
    const requestId = postMessage.mock.calls.at(-1)![0].data.requestId;
    const pass = { command: 'validationResult', requestId, result: { valid: true } };
    receive(pass);
    expect(get('resultOutput').innerHTML).toContain('Validation passed');
    receive({ ...pass, result: { valid: null, info: 'This rule requires a runtime.' } });
    expect(get('resultOutput').innerHTML).toContain('result-info');
    expect(get('resultOutput').innerHTML).not.toContain('Validation passed');
    receive({ command: 'setRule', rule: { ruleText: 'min_len = 10' } });
    expect(get('resultOutput').innerHTML).not.toContain('Validation passed');
    receive(pass);
    expect(get('resultOutput').innerHTML).not.toContain('Validation passed');

    fire('validateBtn', 'click');
    receive({ ...pass, requestId: postMessage.mock.calls.at(-1)![0].data.requestId, result: { valid: false } });
    expect(get('resultOutput').innerHTML).toContain('result-invalid');
    get('jsonInput').value = '"long enough"';
    fire('jsonInput', 'input');
    expect(get('resultOutput').innerHTML).not.toContain('result-invalid');
  });
});
