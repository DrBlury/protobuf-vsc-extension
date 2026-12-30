/**
 * Tests for formatting handler
 */

import { handleDocumentFormatting, handleRangeFormatting } from '../formattingHandler';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TextDocuments } from 'vscode-languageserver/node';
import { ProtoFormatter } from '../../providers/formatter';
import type { BufFormatProvider } from '../../services/bufFormat';
import type { ClangFormatProvider } from '../../services/clangFormat';
import { DocumentFormattingParams, DocumentRangeFormattingParams } from 'vscode-languageserver/node';
import { Settings } from '../../utils/types';

describe('FormattingHandler', () => {
  let documents: jest.Mocked<TextDocuments<TextDocument>>;
  let formatterProvider: jest.Mocked<ProtoFormatter>;

  beforeEach(() => {
    documents = {
      get: jest.fn(),
    } as any;
    formatterProvider = {
      formatDocument: jest.fn(),
      formatRange: jest.fn(),
    } as any;
  });

  describe.each(['document', 'range'])('%s formatting safeguards', mode => {
    const settings = { protobuf: { formatter: { enabled: true } } } as Settings;
    const range = { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } };
    const format = (uri: string, provider: ProtoFormatter) => {
      const params = { textDocument: { uri }, options: { insertSpaces: true, tabSize: 2 } };
      return mode === 'document'
        ? handleDocumentFormatting(params, documents, provider, settings)
        : handleRangeFormatting({ ...params, range }, documents, provider, settings);
    };

    it.each(['edited', 'closed', 'reopened'])('drops results after the document is %s', async state => {
      const uri = 'file:///test.proto';
      const doc = TextDocument.create(uri, 'proto', 1, 'message A {\nstring id=1;\n}');
      documents.get.mockReturnValue(doc);
      const edits = [{ range, newText: '  string id = 1;\n' }];
      formatterProvider.formatDocument.mockResolvedValue(edits);
      formatterProvider.formatRange.mockResolvedValue(edits);
      const pending = format(uri, formatterProvider);
      if (state === 'edited') {
        TextDocument.update(doc, [{ text: 'message New {}' }], 2);
      } else {
        documents.get.mockReturnValue(state === 'closed' ? undefined : TextDocument.create(uri, 'proto', 1, ''));
      }
      await expect(pending).resolves.toEqual([]);
    });

    it.each(['textproto', 'pbtxt', 'prototxt', 'txtpb', 'textpb', 'pb.txt', 'custom'])(
      'formats .%s data without applying schema edits or invoking Buf',
      async extension => {
        const uri = 'file:///sample.' + extension;
        const source = 'value < # {\r\nname: "a # b }"  # [\r\nnumber: 12\r\n>\r\n';
        const doc = TextDocument.create(uri, extension === 'custom' ? 'textproto' : 'proto', 1, source);
        documents.get.mockReturnValue(doc);
        const buf = { format: jest.fn().mockResolvedValue('incorrect schema output') };
        const formatter = new ProtoFormatter(undefined, buf as unknown as BufFormatProvider);
        formatter.updateSettings({ preset: 'buf', renumberOnFormat: true });

        const result = TextDocument.applyEdits(doc, await format(uri, formatter));

        expect(buf.format).not.toHaveBeenCalled();
        const number = mode === 'document' ? '  number:' : 'number:';
        expect(result).toBe(source.replace('name:', '  name:').replace('number:', number));
      }
    );

    it('tells clang-format to use TextProto for pbtxt and falls back to safe indentation on failure', async () => {
      const uri = 'file:///project%20dir/example.pbtxt';
      const source = 'list: [\n42,\n]\n';
      const doc = TextDocument.create(uri, 'textproto', 1, source);
      documents.get.mockReturnValue(doc);
      const clang = { formatRange: jest.fn().mockResolvedValue(null) };
      const formatter = new ProtoFormatter(clang as unknown as ClangFormatProvider);
      formatter.updateSettings({ preset: 'google' });
      const edits = await format(uri, formatter);
      expect(clang.formatRange).toHaveBeenCalledWith(
        source,
        mode === 'document' ? expect.any(Object) : range,
        expect.stringMatching(/project dir[\\/].*\.textproto$/)
      );
      expect(TextDocument.applyEdits(doc, edits)).toBe('list: [\n  42,\n]\n');
    });

    it('honors explicit clang-format results on textproto data even when Buf is the preset', async () => {
      const uri = 'file:///settings.textproto';
      const source = 'list: [\n42,\n]\n';
      documents.get.mockReturnValue(TextDocument.create(uri, 'textproto', 1, source));
      const clang = { formatRange: jest.fn().mockResolvedValue([]) };
      const formatter = new ProtoFormatter(clang as unknown as ClangFormatProvider);
      formatter.setClangFormatEnabled(true);
      formatter.updateSettings({ preset: 'buf' });
      await expect(format(uri, formatter)).resolves.toEqual([]);
      expect(clang.formatRange).toHaveBeenCalledWith(
        source,
        expect.any(Object),
        expect.stringMatching(/[\\/]settings\.textproto$/)
      );
    });
  });

  describe('handleDocumentFormatting', () => {
    it('should return empty array when formatter is disabled', async () => {
      const params: DocumentFormattingParams = {
        textDocument: { uri: 'file:///test.proto' },
        options: { tabSize: 2, insertSpaces: true },
      };
      const settings: Settings = {
        protobuf: {
          formatter: { enabled: false },
        },
      } as Settings;

      const result = await handleDocumentFormatting(params, documents, formatterProvider, settings);
      expect(result).toEqual([]);
      expect(formatterProvider.formatDocument).not.toHaveBeenCalled();
    });

    it('should return empty array when document not found', async () => {
      const params: DocumentFormattingParams = {
        textDocument: { uri: 'file:///nonexistent.proto' },
        options: { tabSize: 2, insertSpaces: true },
      };
      const settings: Settings = {
        protobuf: {
          formatter: { enabled: true },
        },
      } as Settings;

      documents.get.mockReturnValue(undefined);

      const result = await handleDocumentFormatting(params, documents, formatterProvider, settings);
      expect(result).toEqual([]);
      expect(formatterProvider.formatDocument).not.toHaveBeenCalled();
    });

    it('should return formatted text edits', async () => {
      const content = 'syntax="proto3";';
      const uri = 'file:///test.proto';
      const doc = TextDocument.create(uri, 'proto', 1, content);
      documents.get.mockReturnValue(doc);

      const params: DocumentFormattingParams = {
        textDocument: { uri },
        options: { tabSize: 2, insertSpaces: true },
      };
      const settings: Settings = {
        protobuf: {
          formatter: { enabled: true },
        },
      } as Settings;

      const textEdits = [
        { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 17 } }, newText: 'syntax = "proto3";' },
      ];
      formatterProvider.formatDocument.mockResolvedValue(textEdits);

      const result = await handleDocumentFormatting(params, documents, formatterProvider, settings);

      expect(formatterProvider.formatDocument).toHaveBeenCalledWith(content, uri);
      expect(result).toEqual(textEdits);
    });
  });

  describe('handleRangeFormatting', () => {
    it('does not send an empty selection to an external tool that might format the surrounding code', async () => {
      const uri = 'file:///sample.proto';
      const position = { line: 0, character: 2 };
      documents.get.mockReturnValue(TextDocument.create(uri, 'proto', 1, 'message A{}'));
      const edits = await handleRangeFormatting(
        {
          textDocument: { uri },
          options: { tabSize: 2, insertSpaces: true },
          range: { start: position, end: position },
        },
        documents,
        formatterProvider,
        { protobuf: { formatter: { enabled: true } } } as Settings
      );
      expect(edits).toEqual([]);
      expect(formatterProvider.formatRange).not.toHaveBeenCalled();
    });

    it('should return empty array when formatter is disabled', async () => {
      const params: DocumentRangeFormattingParams = {
        textDocument: { uri: 'file:///test.proto' },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 17 } },
        options: { tabSize: 2, insertSpaces: true },
      };
      const settings: Settings = {
        protobuf: {
          formatter: { enabled: false },
        },
      } as Settings;

      const result = await handleRangeFormatting(params, documents, formatterProvider, settings);
      expect(result).toEqual([]);
      expect(formatterProvider.formatRange).not.toHaveBeenCalled();
    });

    it('should return empty array when document not found', async () => {
      const params: DocumentRangeFormattingParams = {
        textDocument: { uri: 'file:///nonexistent.proto' },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 17 } },
        options: { tabSize: 2, insertSpaces: true },
      };
      const settings: Settings = {
        protobuf: {
          formatter: { enabled: true },
        },
      } as Settings;

      documents.get.mockReturnValue(undefined);

      const result = await handleRangeFormatting(params, documents, formatterProvider, settings);
      expect(result).toEqual([]);
      expect(formatterProvider.formatRange).not.toHaveBeenCalled();
    });

    it('should return range formatted text edits', async () => {
      const content = 'syntax = "proto3";';
      const uri = 'file:///test.proto';
      const doc = TextDocument.create(uri, 'proto', 1, content);
      documents.get.mockReturnValue(doc);

      const params: DocumentRangeFormattingParams = {
        textDocument: { uri },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 17 } },
        options: { tabSize: 2, insertSpaces: true },
      };
      const settings: Settings = {
        protobuf: {
          formatter: { enabled: true },
        },
      } as Settings;

      const textEdits = [
        { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 17 } }, newText: 'syntax = "proto3";' },
      ];
      formatterProvider.formatRange.mockResolvedValue(textEdits);

      const result = await handleRangeFormatting(params, documents, formatterProvider, settings);

      expect(formatterProvider.formatRange).toHaveBeenCalledWith(content, params.range, uri);
      expect(result).toEqual(textEdits);
    });
  });
});
