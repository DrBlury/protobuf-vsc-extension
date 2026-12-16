/**
 * Renumber commands share one preview and a single, version-checked write.
 */
import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import type { TextEdit } from 'vscode-languageserver/node';
import { REQUEST_METHODS, VALIDATION_MESSAGES } from '../../server/utils/constants';
import { createWorkspaceEditFromTextEdits, isDocumentUnchanged, textEditToVSCodeRange } from '../utils/textEditHelpers';

type DocumentTarget = string | vscode.Uri;
type Position = { line: number; character: number };
const APPLY = 'Apply changes';
const REVIEW = 'Review changes';

async function getTargetDocument(uri?: DocumentTarget): Promise<vscode.TextDocument | undefined> {
  const active = vscode.window.activeTextEditor?.document;
  const document =
    !uri || active?.uri.toString() === uri.toString()
      ? active
      : await vscode.workspace.openTextDocument(typeof uri === 'string' ? vscode.Uri.parse(uri) : uri);
  if (!document || document.languageId !== 'proto') {
    vscode.window.showWarningMessage(VALIDATION_MESSAGES.NO_PROTO_FILE);
    return undefined;
  }
  return document;
}

function describeChange(document: vscode.TextDocument, edit: TextEdit) {
  const { start, end } = edit.range;
  if (
    start.line < 0 ||
    start.line >= document.lineCount ||
    start.line !== end.line ||
    start.character < 0 ||
    !/^-?\d+$/.test(edit.newText)
  ) {
    return undefined;
  }
  const line = document.lineAt(start.line).text;
  const before = line.slice(start.character, end.character);
  if (
    end.character <= start.character ||
    end.character > line.length ||
    !/^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(before)
  ) {
    return undefined;
  }
  const name = /([A-Za-z_]\w*)\s*=\s*$/.exec(line.slice(0, start.character))?.[1];
  return {
    label: (name ? name + '   ' : '') + before + ' → ' + edit.newText,
    description: 'Line ' + (start.line + 1),
    range: textEditToVSCodeRange(edit),
  };
}

// A preview never alters the document. Selecting a row takes the developer
// to the original tag, and dismissing either view cancels the command.
async function confirmChanges(document: vscode.TextDocument, version: number, scope: string, edits: TextEdit[]) {
  const rows = [];
  for (const edit of edits) {
    const row = describeChange(document, edit);
    if (!row) {
      vscode.window.showErrorMessage(
        'Could not match the proposed numbers to the current document. Run the command again.'
      );
      return false;
    }
    rows.push(row);
  }
  const count = rows.length;
  const title = 'Renumber ' + scope + '?';
  const detail = [
    document.fileName + ' · ' + count + (count === 1 ? ' change' : ' changes'),
    'Changing field tags or enum numbers can break clients and change how stored data is read.',
    '',
    ...rows.slice(0, 5).map(row => row.description + '   ' + row.label),
  ];
  if (count > 5) {
    detail.push('… and ' + (count - 5) + ' more');
  }
  const decision = await vscode.window.showWarningMessage(
    title,
    { modal: true, detail: detail.join('\n') },
    APPLY,
    REVIEW
  );
  if (!isDocumentUnchanged(document, version)) {
    return false;
  }
  if (decision === REVIEW) {
    const selected = await vscode.window.showQuickPick(rows, {
      title: 'Review ' + count + (count === 1 ? ' change' : ' changes'),
      placeHolder: 'Filter by name or number. Choose a line to inspect without applying edits.',
      matchOnDescription: true,
    });
    if (selected && isDocumentUnchanged(document, version)) {
      await vscode.window.showTextDocument(document, { selection: selected.range });
    }
  }
  return decision === APPLY;
}

async function renumber(
  client: LanguageClient,
  document: vscode.TextDocument,
  version: number,
  method: string,
  params: { messageName?: string; enumName?: string; position?: Position },
  scope: string,
  empty: string
) {
  if (!isDocumentUnchanged(document, version)) {
    return;
  }
  const edits = await client.sendRequest<TextEdit[]>(method, { uri: document.uri.toString(), ...params });
  if (!isDocumentUnchanged(document, version)) {
    return;
  }
  if (!Array.isArray(edits) || edits.length === 0) {
    vscode.window.showInformationMessage(empty);
    return;
  }
  edits.sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
  if (!(await confirmChanges(document, version, scope, edits)) || !isDocumentUnchanged(document, version)) {
    return;
  }
  const edit = createWorkspaceEditFromTextEdits(document.uri, edits);
  if (!(await vscode.workspace.applyEdit(edit))) {
    vscode.window.showErrorMessage('Could not apply the proposed numbers. Check the document and try again.');
    return;
  }
  vscode.window.showInformationMessage(
    'Renumbered ' + scope + ' · ' + edits.length + (edits.length === 1 ? ' change' : ' changes')
  );
}

export function registerRenumberCommands(
  _context: vscode.ExtensionContext,
  client: LanguageClient
): vscode.Disposable[] {
  function register<T>(command: string, run: (document: vscode.TextDocument, argument?: T) => Promise<void>) {
    return vscode.commands.registerCommand(command, async (uri?: DocumentTarget, argument?: T) => {
      try {
        const document = await getTargetDocument(uri);
        if (document) {
          await run(document, argument);
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const exhausted = reason.match(/No available (?:field|enum) number remains within the valid protobuf range\./);
        vscode.window.showErrorMessage(
          exhausted?.[0] ?? 'Could not renumber this schema. Check the Protobuf output for details.'
        );
      }
    });
  }
  return [
    register('protobuf.renumberDocument', document =>
      renumber(
        client,
        document,
        document.version,
        REQUEST_METHODS.RENUMBER_DOCUMENT,
        {},
        'all fields and enum values',
        VALIDATION_MESSAGES.NO_FIELDS_TO_RENUMBER
      )
    ),
    register<string>('protobuf.renumberMessage', async (document, messageName) => {
      const version = document.version;
      const uri = document.uri.toString();
      const editor = vscode.window.activeTextEditor;
      if (!messageName && editor?.document.uri.toString() === uri) {
        const { line, character } = editor.selection.active;
        messageName = await client.sendRequest<string | undefined>(REQUEST_METHODS.GET_MESSAGE_AT_POSITION, {
          uri,
          position: { line, character },
          text: document.getText(),
        });
      }
      if (!messageName) {
        const messages = await client.sendRequest<string[]>(REQUEST_METHODS.GET_MESSAGES, {
          uri,
          text: document.getText(),
        });
        if (!messages?.length) {
          vscode.window.showWarningMessage(VALIDATION_MESSAGES.NO_MESSAGES_FOUND);
          return;
        }
        messageName = await vscode.window.showQuickPick(messages, { placeHolder: 'Select a message to renumber' });
      }
      if (messageName) {
        await renumber(
          client,
          document,
          version,
          REQUEST_METHODS.RENUMBER_MESSAGE,
          { messageName },
          'fields in ' + messageName,
          VALIDATION_MESSAGES.NO_FIELDS_TO_RENUMBER
        );
      }
    }),
    register<Position>('protobuf.renumberFromCursor', async (document, position) => {
      const version = document.version;
      if (!position) {
        const active = vscode.window.activeTextEditor;
        const editor =
          active?.document.uri.toString() === document.uri.toString()
            ? active
            : await vscode.window.showTextDocument(document);
        const { line, character } = editor.selection.active;
        position = { line, character };
      }
      await renumber(
        client,
        document,
        version,
        REQUEST_METHODS.RENUMBER_FROM_POSITION,
        { position },
        'fields from line ' + (position.line + 1),
        VALIDATION_MESSAGES.NO_FIELDS_FROM_POSITION
      );
    }),
    register<string>('protobuf.renumberEnum', async (document, enumName) => {
      const version = document.version;
      if (!enumName) {
        const enums = await client.sendRequest<string[]>(REQUEST_METHODS.GET_ENUMS, { uri: document.uri.toString() });
        if (!enums?.length) {
          vscode.window.showWarningMessage(VALIDATION_MESSAGES.NO_ENUMS_FOUND);
          return;
        }
        enumName = await vscode.window.showQuickPick(enums, { placeHolder: 'Select an enum to renumber' });
      }
      if (enumName) {
        await renumber(
          client,
          document,
          version,
          REQUEST_METHODS.RENUMBER_ENUM,
          { enumName },
          'values in ' + enumName,
          VALIDATION_MESSAGES.NO_VALUES_TO_RENUMBER
        );
      }
    }),
  ];
}
