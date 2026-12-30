import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import { expandWorkspaceVariables, workspaceSourceRoot } from '../../shared/workspaceFileDiscovery';
import { parsePathMapping, splitProtoPathOptions } from '../../server/utils/protoPaths';
import { fileExists } from '../utils/fsUtils';

// grpcurl may return a successful listing with the text "(No services)".
function parseServices(output: string, reflection = false): string[] {
  return output
    .split('\n')
    .map(line => line.trim())
    .filter(
      name =>
        /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name) &&
        !(reflection && /^grpc\.reflection\.v1(?:alpha)?\.ServerReflection$/.test(name))
    );
}

export class PlaygroundManager {
  private panel: vscode.WebviewPanel | undefined;
  private readonly viewType = 'protobufPlayground';
  private outputChannel: vscode.OutputChannel;
  private grpcurlPath: string | undefined;
  private target: vscode.Uri | undefined;
  private panelReady = false;
  private serviceVersion = 0;
  private requestVersion = 0;

  constructor(
    private context: vscode.ExtensionContext,
    outputChannel: vscode.OutputChannel
  ) {
    this.outputChannel = outputChannel;

    const configListener = vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('protobuf.grpcurl.path') || event.affectsConfiguration('protobuf.grpcurl')) {
        this.grpcurlPath = undefined;
        this.outputChannel.appendLine('grpcurl path changed; re-detecting on next use');
      }
    });
    context.subscriptions.push(configListener);
  }

  /**
   * Get the grpcurl binary path from configuration or auto-detect.
   */
  private async getGrpcurlPath(resource?: vscode.Uri): Promise<string> {
    const config = vscode.workspace.getConfiguration('protobuf.grpcurl', resource);
    const configuredPath = config.get<string>('path');
    if (configuredPath && configuredPath !== 'grpcurl') {
      const root = resource && vscode.workspace.getWorkspaceFolder(resource)?.uri.fsPath;
      const expanded = expandWorkspaceVariables(configuredPath, root || '');
      return root && /[\\/]/.test(expanded) ? path.resolve(root, expanded) : expanded;
    }
    // Return cached path if available
    if (this.grpcurlPath) {
      return this.grpcurlPath;
    }

    const ext = os.platform() === 'win32' ? '.exe' : '';
    const binaryName = 'grpcurl' + ext;

    // 2. Check managed path (installed by extension)
    const managedPath = path.join(this.context.globalStorageUri.fsPath, 'bin', binaryName);
    if (await fileExists(managedPath)) {
      this.grpcurlPath = managedPath;
      this.outputChannel.appendLine(`Using managed grpcurl: ${managedPath}`);
      return managedPath;
    }

    // 3. Check common paths
    const commonPaths = this.getCommonPaths();
    for (const dir of commonPaths) {
      const fullPath = path.join(dir, binaryName);
      if (await fileExists(fullPath)) {
        this.grpcurlPath = fullPath;
        this.outputChannel.appendLine(`Found grpcurl in common path: ${fullPath}`);
        return fullPath;
      }
    }

    // 4. Fall back to PATH lookup
    this.outputChannel.appendLine(`Using grpcurl from PATH`);
    return binaryName;
  }

  private getCommonPaths(): string[] {
    const platform = os.platform();
    if (platform === 'win32') {
      const localAppData = process.env['LOCALAPPDATA'] || path.join(os.homedir(), 'AppData', 'Local');
      return [
        path.join(localAppData, 'grpcurl'),
        path.join(os.homedir(), 'scoop', 'shims'),
        path.join(os.homedir(), 'go', 'bin'),
      ];
    } else if (platform === 'darwin') {
      return [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(os.homedir(), '.local', 'bin'),
        path.join(os.homedir(), 'go', 'bin'),
      ];
    } else {
      return [
        '/usr/local/bin',
        '/usr/bin',
        '/snap/bin',
        path.join(os.homedir(), '.local', 'bin'),
        path.join(os.homedir(), 'go', 'bin'),
      ];
    }
  }

  public openPlayground() {
    // Creating or revealing the panel can transfer focus away from the editor.
    const document = vscode.window.activeTextEditor?.document;
    const target = document?.languageId === 'proto' ? document.uri : undefined;
    if (target) {
      this.target = target;
    }
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Two);
      if (target && this.panelReady) {
        void this.loadTarget();
      }
      return;
    }

    this.panel = vscode.window.createWebviewPanel(this.viewType, 'Protobuf Playground', vscode.ViewColumn.Two, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.file(path.join(this.context.extensionPath, 'out'))],
    });

    this.panel.webview.html = this.getHtmlContent();
    this.context.subscriptions.push(this.panel);

    this.panel.onDidDispose(() => {
      this.panel = undefined;
      this.target = undefined;
      this.panelReady = false;
      this.serviceVersion++;
      this.requestVersion++;
    });

    this.panel.webview.onDidReceiveMessage(async message => {
      if (!message || typeof message.command !== 'string') {
        return;
      }
      switch (message.command) {
        case 'ready':
          this.panelReady = true;
          await this.loadTarget();
          break;
        case 'runRequest':
          if (this.validateRequest(message.data, true)) {
            await this.runRequest(message.data);
          }
          break;
        case 'listServices':
          await this.listServices(message.file);
          break;
        case 'listServicesViaReflection':
          await this.listServicesViaReflection(message.address);
          break;
        case 'runRequestViaReflection':
          if (this.validateRequest(message.data, false)) {
            await this.runRequestViaReflection(message.data);
          }
          break;
      }
    });
  }

  private async loadTarget(): Promise<void> {
    if (!this.target) {
      return;
    }
    const file = this.target.fsPath;
    this.requestVersion++;
    this.panel?.webview.postMessage({ command: 'setFile', file });
    await this.listServices(file);
  }

  private getImportArgs(filePath: string): string[] {
    const uri = vscode.Uri.file(filePath);
    const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath || path.dirname(filePath);
    const config = vscode.workspace.getConfiguration('protobuf', uri);
    const includes = config.get<string[]>('includes') ?? [];
    const sourceRoot = workspaceSourceRoot(root, config.get<string>('protoSrcsDir') ?? '');
    const protoPaths = splitProtoPathOptions(config.get<string[]>('protoc.options')).paths;
    const paths = new Set<string>();
    for (const include of [...protoPaths, ...includes]) {
      const expanded = expandWorkspaceVariables(include, root);
      if (expanded) {
        paths.add(path.resolve(root, parsePathMapping(expanded)?.actual ?? expanded));
      }
    }
    paths.add(sourceRoot);
    paths.add(path.dirname(filePath));
    paths.add(root);
    return [...paths].flatMap(include => ['-import-path', include]);
  }

  private validateRequest(data: unknown, needsFile: boolean): boolean {
    try {
      const request = data as Record<string, unknown> | undefined;
      if (
        !request ||
        ['address', 'service', 'method'].some(
          key => typeof request[key] !== 'string' || !request[key].trim() || request[key].startsWith('-')
        )
      ) {
        throw new Error('Enter a server address, service, and method.');
      }
      if (needsFile && (typeof request.filePath !== 'string' || !request.filePath)) {
        throw new Error('Open a .proto file before sending a request.');
      }
      if (typeof request.jsonBody !== 'string') {
        throw new Error('Enter a JSON request body.');
      }
      JSON.parse(request.jsonBody);
      return true;
    } catch (error) {
      // A late successful request cannot supersede a newer invalid submission.
      this.requestVersion++;
      this.panel?.webview.postMessage({ command: 'responseError', error: String(error) });
      return false;
    }
  }

  private async listServices(filePath: string) {
    const reply = this.createReply('services');
    const cwd = path.dirname(filePath);

    const args = this.getImportArgs(filePath);
    args.push('-proto', filePath);
    args.push('list'); // List services

    try {
      const grpcurlCmd = await this.getGrpcurlPath(vscode.Uri.file(filePath));
      const output = await this.runGrpcurl(grpcurlCmd, args, cwd);
      const services = parseServices(output);
      reply({ command: 'servicesLoaded', services });
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      this.outputChannel.appendLine(`Failed to list services: ${errorMsg}`);

      // Check if this is an editions-related error from grpcurl
      if (/editions? (?:are |is )?not (?:yet )?supported/i.test(errorMsg)) {
        const editionsErrorMsg =
          'grpcurl does not support Protobuf Editions syntax. ' +
          'Use server reflection by connecting to a running gRPC server, or convert to proto3 syntax.';
        reply({ command: 'error', message: editionsErrorMsg });

        vscode.window
          .showWarningMessage(
            'grpcurl does not support Protobuf Editions. Use server reflection instead.',
            'Use Server Reflection'
          )
          .then(action => {
            if (action === 'Use Server Reflection') {
              reply({
                command: 'editionsWarning',
                message: 'Enter server address and use reflection to discover services',
                useReflection: true,
              });
            }
          });
        return;
      }

      // Check if grpcurl is not installed and provide helpful message
      if (errorMsg.includes('command not found') || errorMsg.includes('ENOENT')) {
        const action = await vscode.window.showErrorMessage(
          'grpcurl is not installed or not found. Would you like to install it?',
          'Install grpcurl',
          'Configure Path',
          'Cancel'
        );
        if (action === 'Install grpcurl') {
          vscode.commands.executeCommand('protobuf.toolchain.manage');
        } else if (action === 'Configure Path') {
          vscode.commands.executeCommand('workbench.action.openSettings', 'protobuf.grpcurl.path');
        }
      }

      // Send error to webview
      reply({ command: 'error', message: `Failed to list services: ${errorMsg}` });
    }
  }

  private async runRequest(data: {
    service: string;
    method: string;
    address: string;
    jsonBody: string;
    filePath: string;
  }) {
    const reply = this.createReply('request');
    const cwd = path.dirname(data.filePath);

    const args = this.getImportArgs(data.filePath);
    args.push('-proto', data.filePath);
    args.push('-d', '@');
    args.push('-plaintext'); // Assume plaintext for local dev, make configurable later
    args.push(data.address);
    args.push(`${data.service}/${data.method}`);

    try {
      const grpcurlCmd = await this.getGrpcurlPath(vscode.Uri.file(data.filePath));
      this.outputChannel.appendLine(`Running: ${grpcurlCmd} ${args.join(' ')}`);
      const output = await this.runGrpcurl(grpcurlCmd, args, cwd, data.jsonBody);
      reply({ command: 'response', output });
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      // Check if grpcurl is not installed and provide helpful message
      if (errorMsg.includes('command not found') || errorMsg.includes('ENOENT')) {
        vscode.window
          .showErrorMessage(
            'grpcurl is not installed. Use "Protobuf: Manage Toolchain" to install it.',
            'Install grpcurl'
          )
          .then(action => {
            if (action === 'Install grpcurl') {
              vscode.commands.executeCommand('protobuf.toolchain.manage');
            }
          });
      }
      reply({ command: 'responseError', error: errorMsg });
    }
  }

  /**
   * List services using server reflection (no proto file needed)
   */
  private async listServicesViaReflection(address: string) {
    const reply = this.createReply('services');
    const args = ['-plaintext', address, 'list'];

    try {
      const grpcurlCmd = await this.getGrpcurlPath(this.target);
      this.outputChannel.appendLine(`Listing services via reflection: ${grpcurlCmd} ${args.join(' ')}`);
      const output = await this.runGrpcurl(grpcurlCmd, args, process.cwd());
      const services = parseServices(output, true);
      reply({ command: 'servicesLoaded', services });
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      this.outputChannel.appendLine(`Failed to list services via reflection: ${errorMsg}`);

      if (errorMsg.includes('reflection') || errorMsg.includes('Unimplemented')) {
        reply({
          command: 'error',
          message:
            'Server reflection is not enabled on the target server. Enable reflection in your gRPC server configuration.',
        });
      } else if (errorMsg.includes('connection refused') || errorMsg.includes('dial tcp')) {
        reply({
          command: 'error',
          message: `Cannot connect to ${address}. Make sure the gRPC server is running.`,
        });
      } else {
        reply({ command: 'error', message: `Failed to list services: ${errorMsg}` });
      }
    }
  }

  /**
   * Run a gRPC request using server reflection (no proto file needed)
   */
  private async runRequestViaReflection(data: { service: string; method: string; address: string; jsonBody: string }) {
    const reply = this.createReply('request');
    const args = ['-plaintext', '-d', '@', data.address, `${data.service}/${data.method}`];

    try {
      const grpcurlCmd = await this.getGrpcurlPath(this.target);
      this.outputChannel.appendLine(`Running via reflection: ${grpcurlCmd} ${args.join(' ')}`);
      const output = await this.runGrpcurl(grpcurlCmd, args, process.cwd(), data.jsonBody);
      reply({ command: 'response', output });
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : String(e);
      reply({ command: 'responseError', error: errorMsg });
    }
  }

  private createReply(kind: 'services' | 'request'): (message: unknown) => void {
    const panel = this.panel;
    const version = kind === 'services' ? ++this.serviceVersion : ++this.requestVersion;
    return message => {
      const currentVersion = kind === 'services' ? this.serviceVersion : this.requestVersion;
      if (panel && panel === this.panel && version === currentVersion) {
        void panel.webview.postMessage(message);
      }
    };
  }

  private runGrpcurl(grpcurlCmd: string, args: string[], cwd: string, body?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      // Don't use shell: true as it breaks paths with spaces
      const proc = spawn(grpcurlCmd, args, { cwd });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      proc.stdout.on('data', d => stdout.push(d));
      proc.stderr.on('data', d => stderr.push(d));

      proc.on('close', code => {
        if (code === 0) {
          resolve(Buffer.concat(stdout).toString('utf8'));
        } else {
          reject(new Error(Buffer.concat(stderr).toString('utf8') || `Exited with code ${code}`));
        }
      });

      proc.on('error', err => {
        // Provide more helpful error messages
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new Error(`grpcurl command not found. Install grpcurl or configure the path in settings.`));
        } else {
          reject(err);
        }
      });
      // Keep arbitrary JSON bodies out of the command line and extension log.
      // An early CLI exit may close stdin before the entire body is consumed.
      proc.stdin.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EPIPE') {
          reject(err);
        }
      });
      proc.stdin.end(body);
    });
  }

  private getHtmlContent(): string {
    return `<!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Protobuf Playground</title>
        <style>
            body { font-family: sans-serif; padding: 20px; color: var(--vscode-editor-foreground); background-color: var(--vscode-editor-background); }
            input, select, textarea, button { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 5px; margin-bottom: 10px; width: 100%; box-sizing: border-box; }
            button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); cursor: pointer; width: auto; }
            button:enabled:hover { background: var(--vscode-button-hoverBackground); }
            button:disabled { opacity: 0.6; cursor: default; }
            pre { background: var(--vscode-editor-inactiveSelectionBackground); padding: 10px; overflow: auto; }
            .row { display: flex; gap: 10px; }
            .col { flex: 1; }
            .warning { background: var(--vscode-inputValidation-warningBackground); border: 1px solid var(--vscode-inputValidation-warningBorder); padding: 10px; margin-bottom: 10px; border-radius: 4px; display: none; }
            .warning.show { display: block; }
            .mode-toggle { display: flex; gap: 10px; margin-bottom: 15px; align-items: center; }
            .mode-toggle input[type="checkbox"] { width: auto; margin: 0; }
            .mode-toggle label { margin: 0; cursor: pointer; }
            .hidden { display: none; }
        </style>
    </head>
    <body>
        <h2>Protobuf Request Playground</h2>

        <div id="editionsWarning" class="warning">
            ⚠️ Proto Editions syntax is not supported by grpcurl. Using server reflection mode instead.
            <br><small>Make sure your gRPC server has reflection enabled.</small>
        </div>

        <div class="mode-toggle">
            <input type="checkbox" id="reflectionMode">
            <label for="reflectionMode">Use Server Reflection (required for Editions syntax)</label>
            <button id="refreshServicesBtn" style="margin-left: auto;">Refresh Services</button>
        </div>

        <div class="row">
            <div class="col" id="filePathRow">
                <label>Target File</label>
                <input type="text" id="filePath" readonly placeholder="Open a .proto file">
            </div>
            <div class="col">
                 <label>Server Address</label>
                 <input type="text" id="address" value="localhost:50051" placeholder="localhost:50051">
            </div>
        </div>

        <div class="row">
            <div class="col">
                <label>Service</label>
                <select id="serviceSelect" disabled></select>
            </div>
             <div class="col">
                <label>Method</label>
                <input type="text" id="methodInput" placeholder="MethodName">
            </div>
        </div>

        <label>Request Body (JSON)</label>
        <textarea id="jsonBody" rows="10">{}</textarea>

        <button id="sendBtn" disabled>Send Request</button>

        <h3>Response</h3>
        <pre id="responseOutput">Waiting...</pre>

        <script>
            const vscode = acquireVsCodeApi();
            const serviceSelect = document.getElementById('serviceSelect');
            const methodInput = document.getElementById('methodInput');
            const filePathInput = document.getElementById('filePath');
            const filePathRow = document.getElementById('filePathRow');
            const addressInput = document.getElementById('address');
            const jsonBodyInput = document.getElementById('jsonBody');
            const sendBtn = document.getElementById('sendBtn');
            const responseOutput = document.getElementById('responseOutput');
            const reflectionMode = document.getElementById('reflectionMode');
            const editionsWarning = document.getElementById('editionsWarning');
            const refreshServicesBtn = document.getElementById('refreshServicesBtn');

            let useReflection = false;
            const noFile = 'Open a .proto file or use server reflection';

            function showServiceStatus(text) {
                const placeholder = document.createElement('option');
                placeholder.value = '';
                placeholder.textContent = text;
                serviceSelect.replaceChildren(placeholder);
                serviceSelect.disabled = true;
                sendBtn.disabled = true;
            }

            function setReflectionMode(enabled) {
                useReflection = enabled;
                reflectionMode.checked = enabled;
                if (enabled) {
                    filePathRow.classList.add('hidden');
                } else {
                    filePathRow.classList.remove('hidden');
                }
            }

            function refreshServices() {
                showServiceStatus(useReflection || filePathInput.value ? 'Loading...' : noFile);
                if (useReflection) {
                    vscode.postMessage({ command: 'listServicesViaReflection', address: addressInput.value });
                } else if (filePathInput.value) {
                    vscode.postMessage({ command: 'listServices', file: filePathInput.value });
                }
            }

            reflectionMode.addEventListener('change', (e) => {
                setReflectionMode(e.target.checked);
                if (!e.target.checked) {
                    editionsWarning.classList.remove('show');
                }
                refreshServices();
            });

            refreshServicesBtn.addEventListener('click', refreshServices);

            window.addEventListener('message', event => {
                const message = event.data;
                switch (message.command) {
                    case 'setFile':
                        setReflectionMode(false);
                        editionsWarning.classList.remove('show');
                        responseOutput.innerText = 'Waiting...';
                        filePathInput.value = message.file;
                        showServiceStatus('Loading...');
                        break;
                    case 'servicesLoaded':
                        if (!useReflection && !filePathInput.value) break;
                        if (message.services.length === 0) {
                            showServiceStatus('No services found');
                        } else {
                            serviceSelect.replaceChildren();
                            message.services.forEach(s => {
                                const opt = document.createElement('option');
                                opt.value = s;
                                opt.innerText = s;
                                serviceSelect.appendChild(opt);
                            });
                            serviceSelect.disabled = false;
                            sendBtn.disabled = false;
                        }
                        break;
                    case 'response':
                        responseOutput.innerText = message.output;
                        break;
                    case 'responseError':
                        responseOutput.innerText = 'Error: ' + message.error;
                        break;
                    case 'error':
                        showServiceStatus('Error loading services');
                        responseOutput.innerText = 'Error: ' + message.message;
                        break;
                    case 'editionsWarning':
                        editionsWarning.classList.add('show');
                        if (message.useReflection) {
                            setReflectionMode(true);
                        }
                        break;
                }
            });

            sendBtn.addEventListener('click', () => {
                responseOutput.innerText = 'Sending...';
                if (useReflection) {
                    vscode.postMessage({
                        command: 'runRequestViaReflection',
                        data: {
                            address: addressInput.value,
                            service: serviceSelect.value,
                            method: methodInput.value,
                            jsonBody: jsonBodyInput.value
                        }
                    });
                } else {
                    vscode.postMessage({
                        command: 'runRequest',
                        data: {
                            filePath: filePathInput.value,
                            address: addressInput.value,
                            service: serviceSelect.value,
                            method: methodInput.value,
                            jsonBody: jsonBodyInput.value
                        }
                    });
                }
            });
            showServiceStatus(noFile);
            vscode.postMessage({ command: 'ready' });
        </script>
    </body>
    </html>`;
  }
}
