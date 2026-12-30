import * as path from 'path';
import { readFile, writeFile } from '../../utils/fsUtils';
import { fixEditionsErrors, parseEditionsErrors } from '../editionFixes';

describe('Buf editions fixes', () => {
  const output = { appendLine: jest.fn() };
  const problem = "foo.proto:2:35:field pkg.T.b: label 'optional' is not allowed in editions";
  const content = 'edition = "2023";\r\nmessage T { required int32 a = 1; optional string b = 2; } // retain\r\n';

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(readFile).mockResolvedValue(content);
  });

  it('updates only the requested field once, retaining adjacent declarations and CRLF', async () => {
    const errors = parseEditionsErrors([problem, problem].join('\n'), '/project');
    expect(errors).toHaveLength(2);
    await fixEditionsErrors(errors, output);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith(
      path.resolve('/project/foo.proto'),
      content.replace('optional string b = 2;', 'string b = 2 [features.field_presence = EXPLICIT];')
    );
  });

  it('skips stale diagnostics when name, line, or label have changed', async () => {
    const diagnostics = [
      problem.replace('T.b', 'T.old'),
      problem.replace(':2:', ':1:'),
      problem.replace('optional', 'required'),
    ];
    await fixEditionsErrors(parseEditionsErrors(diagnostics.join('\n'), '/project'), output);
    expect(writeFile).not.toHaveBeenCalled();
  });
});
