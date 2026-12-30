import * as path from 'path';
import type { OutputChannel } from 'vscode';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { editionFields } from '../../shared/editionFields';
import { readFile, writeFile } from '../utils/fsUtils';

interface EditionError {
  filePath: string;
  line: number;
  fieldName: string;
  label: string;
}

/** Buf emits file.proto:43:9:field package.Message.field_name: label 'optional' is not allowed in editions. */
export function parseEditionsErrors(stderr: string, cwd: string): EditionError[] {
  const pattern =
    /^(.+?):(\d+):\d+:field\s+[\w.]+\.(\w+):\s+label\s+'(optional|required)'\s+is\s+not\s+allowed\s+in\s+editions/gm;
  return Array.from(stderr.matchAll(pattern), match => ({
    filePath: path.resolve(cwd, match[1]!),
    line: Number(match[2]),
    fieldName: match[3]!,
    label: match[4]!,
  }));
}

/** Apply only matching Buf diagnostics, once per declaration, to the original document. */
export async function fixEditionsErrors(
  errors: EditionError[],
  output: Pick<OutputChannel, 'appendLine'>
): Promise<void> {
  const byFile = new Map<string, Set<string>>();
  for (const { filePath, line, fieldName, label } of errors) {
    const targets = byFile.get(filePath) ?? new Set<string>();
    targets.add(`${line}:${fieldName}:${label}`);
    byFile.set(filePath, targets);
  }
  for (const [filePath, targets] of byFile) {
    try {
      const content = await readFile(filePath);
      const edits = editionFields(content)
        .filter(field => targets.has(`${field.remove.range.start.line + 1}:${field.name}:${field.label}`))
        .map(field => field.convert ?? field.remove);
      if (!edits.length) {
        output.appendLine(`  WARNING: No matching fields in ${filePath}`);
        continue;
      }
      const document = TextDocument.create(filePath, 'proto', 0, content);
      await writeFile(filePath, TextDocument.applyEdits(document, edits));
      output.appendLine(`  Saved: ${filePath} (${edits.length} fixes applied)`);
    } catch (error) {
      throw new Error(`Failed to fix ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
