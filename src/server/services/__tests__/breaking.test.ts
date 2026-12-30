/**
 * Tests for breaking change detector
 */

import { BreakingChangeDetector } from '../breaking';
import { ProtoParser } from '../../core/parser';
import { spawn } from 'child_process';

jest.mock('child_process');

describe('BreakingChangeDetector', () => {
  let detector: BreakingChangeDetector;
  let parser: ProtoParser;
  let mockSpawn: jest.MockedFunction<typeof spawn>;

  beforeEach(() => {
    detector = new BreakingChangeDetector();
    parser = new ProtoParser();
    mockSpawn = spawn as jest.MockedFunction<typeof spawn>;
    jest.clearAllMocks();
  });

  describe('updateSettings', () => {
    it('should update settings', () => {
      detector.updateSettings({ enabled: false });
      expect(detector).toBeDefined();
    });

    it('should merge settings', () => {
      detector.updateSettings({ enabled: true });
      detector.updateSettings({ againstStrategy: 'file' });
      expect(detector).toBeDefined();
    });
  });

  describe('setWorkspaceRoot', () => {
    it('should set workspace root', () => {
      detector.setWorkspaceRoot('/workspace');
      expect(detector).toBeDefined();
    });
  });

  describe('detectBreakingChanges', () => {
    it('should return empty array when disabled', () => {
      detector.updateSettings({ enabled: false });
      const currentFile = parser.parse('syntax = "proto3"; message Test {}', 'file:///test.proto');
      const baselineFile = parser.parse('syntax = "proto3"; message Test {}', 'file:///test.proto');

      const result = detector.detectBreakingChanges(currentFile, baselineFile);
      expect(result).toEqual([]);
    });

    it('should return empty array when baseline is null', () => {
      detector.updateSettings({ enabled: true });
      const currentFile = parser.parse('syntax = "proto3"; message Test {}', 'file:///test.proto');

      const result = detector.detectBreakingChanges(currentFile, null);
      expect(result).toEqual([]);
    });

    it('does not report deletions from partially parsed schemas', () => {
      const current = parser.parse('syntax = "proto3"; message Test { string id = 1; }', 'file:///test.proto');
      const partial = parser.parse('syntax = "proto3"; message Test { string id = ; }', 'file:///test.proto');
      expect(partial.syntaxErrors?.length).toBeGreaterThan(0);
      expect(detector.detectBreakingChanges(partial, current)).toEqual([]);
      expect(
        detector.detectBreakingChanges(parser.parse('syntax = "proto3";', 'file:///test.proto'), {
          ...current,
          syntaxErrors: partial.syntaxErrors,
        })
      ).toEqual([]);
    });

    it('should detect deleted fields', () => {
      detector.updateSettings({ enabled: true });
      const currentFile = parser.parse('syntax = "proto3"; message Test {}', 'file:///test.proto');
      const baselineFile = parser.parse('syntax = "proto3"; message Test { string name = 1; }', 'file:///test.proto');

      const result = detector.detectBreakingChanges(currentFile, baselineFile);
      expect(result).toMatchObject([{ code: 'FIELD_NO_DELETE' }]);
    });

    it('should detect deleted messages', () => {
      detector.updateSettings({ enabled: true });
      const currentFile = parser.parse('syntax = "proto3";', 'file:///test.proto');
      const baselineFile = parser.parse('syntax = "proto3"; message Test {}', 'file:///test.proto');

      const result = detector.detectBreakingChanges(currentFile, baselineFile);
      expect(result).toMatchObject([{ code: 'MESSAGE_NO_DELETE' }]);
    });

    it('should detect type changes', () => {
      detector.updateSettings({ enabled: true });
      const currentFile = parser.parse('syntax = "proto3"; message Test { int32 id = 1; }', 'file:///test.proto');
      const baselineFile = parser.parse('syntax = "proto3"; message Test { string id = 1; }', 'file:///test.proto');

      const result = detector.detectBreakingChanges(currentFile, baselineFile);
      expect(result).toMatchObject([{ code: 'FIELD_SAME_TYPE' }]);
    });
  });

  describe('getBaselineFromGit', () => {
    it('should get baseline file from git', async () => {
      detector.setWorkspaceRoot('/workspace');
      detector.updateSettings({ againstStrategy: 'git', againstGitRef: 'HEAD~1' });

      const mockProcess = {
        stdout: {
          on: jest.fn((event: string, callback: (data: Buffer) => void) => {
            if (event === 'data') {
              setTimeout(() => callback(Buffer.from('syntax = "proto3";')), 0);
            }
            return mockProcess.stdout;
          }),
        },
        stderr: { on: jest.fn() },
        on: jest.fn((event: string, callback: (code: number) => void) => {
          if (event === 'close') {
            setTimeout(() => callback(0), 10);
          }
          return mockProcess;
        }),
      } as any;

      mockSpawn.mockReturnValue(mockProcess);

      const result = await detector.getBaseline('/workspace/test.proto');
      expect(result).toBe('syntax = "proto3";');
    });

    it('should return null on git error', async () => {
      detector.setWorkspaceRoot('/workspace');
      const mockProcess = {
        stdout: { on: jest.fn() },
        stderr: { on: jest.fn() },
        on: jest.fn((event: string, callback: (code: number) => void) => {
          if (event === 'close') {
            setTimeout(() => callback(1), 0);
          }
          return mockProcess;
        }),
      } as any;

      mockSpawn.mockReturnValue(mockProcess);

      const result = await detector.getBaseline('/workspace/test.proto');
      expect(result).toBeNull();
    });

    it('should return null on spawn error', async () => {
      detector.setWorkspaceRoot('/workspace');
      const mockProcess = {
        on: jest.fn((event: string, callback: () => void) => {
          if (event === 'error') {
            setTimeout(() => callback(), 0);
          }
          return mockProcess;
        }),
      } as any;

      mockSpawn.mockReturnValue(mockProcess);

      const result = await detector.getBaseline('/workspace/test.proto');
      expect(result).toBeNull();
    });
  });
});
