import { runInNewContext } from 'node:vm';
import * as vscode from 'vscode';
import { BinaryDecoderProvider } from '../binaryDecoder';

function renderInspector(rawDecode: string, schemaPath: string) {
  const provider = new BinaryDecoderProvider(
    { extensionUri: vscode.Uri.file('/extension') } as vscode.ExtensionContext,
    {} as vscode.OutputChannel
  );
  const type = 'example.Request';
  const hexDump = '00000000  08 01  |..|\n';
  const html = provider['getHtmlForWebview'](
    { asWebviewUri: uri => uri } as vscode.Webview,
    { rawDecode, hexDump, isNamed: true, decodedAs: type },
    '/data/request.pb',
    [type],
    type,
    { [type]: schemaPath }
  );

  // Run the script as delivered to the webview, including the outer template's escaping.
  const element = (textContent = '') => ({
    textContent,
    value: '',
    disabled: false,
    innerHTML: '',
    dataset: {},
    classList: { add: jest.fn(), remove: jest.fn(), contains: () => false },
    addEventListener: jest.fn(),
    getAttribute: () => 'json',
  });
  const elements = new Map(Array.from(html.matchAll(/ id="([^"]+)"/g), ([, id]) => [id, element()]));
  const get = (id: string) => elements.get(id)!;
  get('rawDecode').textContent = rawDecode;
  get('rawHex').textContent = hexDump;
  get('decodedAsLabel').textContent = type;
  get('typeInput').value = type;
  get('schema-data').textContent = html.match(/id="schema-data">([\s\S]*?)<\/script>/)![1];
  const jsonTab = element();
  const postMessage = jest.fn();
  const writeText = jest.fn().mockResolvedValue(undefined);
  const window = { addEventListener: jest.fn() };
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], {
    acquireVsCodeApi: () => ({ postMessage }),
    document: {
      getElementById: get,
      querySelector: () => null,
      querySelectorAll: () => [jsonTab],
      addEventListener: jest.fn(),
    },
    window,
    navigator: { clipboard: { writeText } },
    setTimeout: jest.fn(),
    TextDecoder: globalThis.TextDecoder,
  });
  const click = (el: ReturnType<typeof element>) =>
    el.addEventListener.mock.calls.find(([name]) => name === 'click')![1]();
  const receive = (data: unknown) =>
    window.addEventListener.mock.calls.find(([name]) => name === 'message')![1]({ data });
  return { get, click, jsonTab, postMessage, writeText, receive };
}

describe('Binary Inspector webview', () => {
  it('renders the tree and hex view, sends decode requests and opens the original schema path', () => {
    const schemaPath = String.raw`C:\users\example\a&b\request.proto`;
    const { get, click, postMessage } = renderInspector('child {\n  record_id: 7\n}\n', schemaPath);
    expect(get('treeOutput').innerHTML).toContain('>record_id</span>');
    expect(get('treeOutput').innerHTML).toContain('>message</span>');
    expect(get('hexOutput').innerHTML).toContain('<span class="hex-ascii">|..|</span>');
    click(get('openSchemaLink'));
    expect(postMessage).toHaveBeenCalledWith({ command: 'openSchema', messageType: 'example.Request', schemaPath });
    click(get('decodeBtn'));
    expect(postMessage).toHaveBeenCalledWith({ command: 'decode', messageType: 'example.Request' });
  });

  it('preserves repeated nested messages, large integer digits and escaped strings in copied JSON', () => {
    const { get, click, jsonTab, writeText } = renderInspector(
      'items {\n  id: 18446744073709551615\n  label: "a\\nb\\344\\275\\240\\345\\245\\275"\n  constructor: true\n}\nitems {\n  id: 42\n  constructor: true\n}\n',
      '/workspace/request.proto'
    );
    expect(get('jsonOutput').innerHTML).toContain('18446744073709551615');
    click(jsonTab);
    click(get('copyBtn'));
    expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({
      items: [
        { id: '18446744073709551615', label: 'a\nb你好', constructor: true },
        { id: 42, constructor: true },
      ],
    });
  });

  it('retains extension field names and distinguishes enum spellings from boolean literals', () => {
    const { get, click, jsonTab, writeText } = renderInspector(
      'type: TRUE\nchild {\n}\n[demo.extra]: "example"\n[demo.struct] {\n  label: "inner"\n}\nflag: true\n',
      '/workspace/example.proto'
    );
    expect(get('treeOutput').innerHTML).toContain('>[demo.extra]</span>');
    click(jsonTab);
    click(get('copyBtn'));
    expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({
      type: 'TRUE',
      child: {},
      '[demo.extra]': 'example',
      '[demo.struct]': { label: 'inner' },
      flag: true,
    });
  });

  it('clears stale results on a pending or failed decode before allowing another copy', () => {
    const { get, click, jsonTab, writeText, receive } = renderInspector('old_value: 7\n', '/workspace/previous.proto');
    click(jsonTab);
    click(get('decodeBtn'));
    expect(get('jsonOutput').innerHTML).not.toContain('old_value');
    expect(get('hexOutput').innerHTML).not.toContain('00000000');
    expect(get('copyBtn').disabled).toBe(true);
    receive({ command: 'error', message: 'File removed' });
    expect(get('jsonOutput').innerHTML).toBe('');
    expect(get('hexOutput').innerHTML).toBe('');
    expect(get('copyBtn').disabled).toBe(true);
    click(get('copyBtn'));
    expect(writeText).not.toHaveBeenCalled();
    receive({
      command: 'updateContent',
      data: { rawDecode: 'new_value: 8', hexDump: 'AB', isNamed: true, decodedAs: 'example.New' },
    });
    expect(get('copyBtn').disabled).toBe(false);
    click(get('copyBtn'));
    expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({ new_value: 8 });
  });
});
