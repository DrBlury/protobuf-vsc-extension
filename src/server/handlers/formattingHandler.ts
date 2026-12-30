/**
 * Formatting Handler
 * Handles document formatting requests
 */

import type { DocumentFormattingParams, DocumentRangeFormattingParams, TextEdit } from 'vscode-languageserver/node';

import type { TextDocuments } from 'vscode-languageserver/node';
import type { TextDocument } from 'vscode-languageserver-textdocument';

import type { ProtoFormatter } from '../providers/formatter';
import type { Settings } from '../utils/types';
import { isTextProtoDocument } from '../utils/constants';

/**
 * Handle document formatting request
 */
export function handleDocumentFormatting(
  params: DocumentFormattingParams,
  documents: TextDocuments<TextDocument>,
  formatterProvider: ProtoFormatter,
  settings: Settings
): Promise<TextEdit[]> {
  return format(params, documents, formatterProvider, settings);
}

/**
 * Handle document range formatting request
 */
export function handleRangeFormatting(
  params: DocumentRangeFormattingParams,
  documents: TextDocuments<TextDocument>,
  formatterProvider: ProtoFormatter,
  settings: Settings
): Promise<TextEdit[]> {
  return format(params, documents, formatterProvider, settings);
}

async function format(
  params: DocumentFormattingParams | DocumentRangeFormattingParams,
  documents: TextDocuments<TextDocument>,
  formatterProvider: ProtoFormatter,
  settings: Settings
): Promise<TextEdit[]> {
  if (!settings.protobuf.formatter.enabled) {
    return [];
  }

  const uri = params.textDocument.uri;
  const document = documents.get(uri);
  if (!document) {
    return [];
  }

  const range = 'range' in params ? params.range : undefined;
  if (range && range.start.line === range.end.line && range.start.character === range.end.character) {
    return [];
  }
  const version = document.version;
  const text = document.getText();
  let edits: TextEdit[];
  if (isTextProtoDocument(document)) {
    edits = await formatterProvider.formatTextProto(text, uri, range);
  } else if (range) {
    edits = await formatterProvider.formatRange(text, range, uri);
  } else {
    edits = await formatterProvider.formatDocument(text, uri);
  }

  // LSP edits have no document version. A slow external formatter must not
  // overwrite typing or apply edits to another document opened at this URI.
  return documents.get(uri) === document && document.version === version ? edits : [];
}
