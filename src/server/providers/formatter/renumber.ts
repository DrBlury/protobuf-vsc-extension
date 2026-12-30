/** Share the AST-based renumbering path with explicit renumber commands. */
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ProtoParser } from '../../core/parser';
import { NumberRangeError, RenumberProvider } from '../renumber';
import { logger } from '../../utils/logger';
import type { FormatterSettings } from './types';

export function renumberFields(text: string, settings: FormatterSettings): string {
  const uri = 'untitled:format.proto';
  // Recovery may omit an incomplete declaration that already has a tag.
  // Never reuse its number while formatting the rest of the file.
  const file = new ProtoParser().parse(text, uri);
  if (file.syntaxErrors?.length) {
    return text;
  }
  const provider = new RenumberProvider({ parse: () => file });
  provider.updateSettings({
    startNumber: settings.renumberStartNumber ?? 1,
    increment: settings.renumberIncrement ?? 1,
    preserveReserved: settings.preserveReserved ?? true,
    skipReservedRange: settings.skipInternalRange ?? true,
  });
  try {
    const edits = provider.renumberDocument(text, uri, false);
    return TextDocument.applyEdits(TextDocument.create(uri, 'proto', 1, text), edits);
  } catch (error) {
    if (error instanceof NumberRangeError) {
      logger.warn('Skipping automatic renumbering: ' + error.message);
      return text;
    }
    throw error;
  }
}
