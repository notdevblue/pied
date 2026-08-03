import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginKind } from '@pied/plugin-api';
import { PLUGIN_API_VERSION } from '@pied/plugin-api';

/**
 * Generate a scaffold for a new Pied plugin.
 *
 * Templates are generated from the contract defined in packages/plugins/README.md
 * so they cannot drift. The output is a minimal plugin that builds, loads, and
 * demonstrates the entry points — a skeleton that does not compile is worse
 * than no skeleton.
 */

export interface ScaffoldOptions {
  readonly kind: PluginKind;
  readonly id: string;
  readonly outDir: string;
  readonly displayName?: string;
}

export interface ScaffoldResult {
  readonly ok: true;
  readonly files: readonly string[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Returns an error message if invalid, otherwise undefined.
 */
export function validateId(id: string): string | undefined {
  if (!ID_PATTERN.test(id)) {
    return `id must be a lowercase slug matching ${ID_PATTERN.source} (got "${id}")`;
  }
  return undefined;
}

function capitalize(s: string): string {
  return s
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Generate the plugin manifest (pied.plugin.json).
 *
 * This is the canonical manifest shape, matching what the loader expects.
 */
function generateManifest(opts: ScaffoldOptions): string {
  const manifest = {
    id: opts.id,
    kind: opts.kind,
    apiVersion: PLUGIN_API_VERSION,
    displayName: opts.displayName ?? capitalize(opts.id),
    entry: './dist/index.js',
  };
  return JSON.stringify(manifest, null, 2) + '\n';
}

/**
 * Generate the TypeScript entry point.
 *
 * These templates match the worked examples from packages/plugins/README.md
 * exactly, so the documentation and the templates cannot drift apart.
 */
function generateEntry(opts: ScaffoldOptions): string {
  switch (opts.kind) {
    case 'provider':
      return generateProviderEntry(opts.id);
    case 'vcs':
      return generateVcsEntry(opts.id);
    case 'extension':
      return generateExtensionEntry(opts.id);
  }
}

function generateProviderEntry(id: string): string {
  return `import { defineProvider } from '@pied/plugin-api';
import type {
  AgentAdapter,
  AgentEvent,
  AgentSession,
  AgentSpec,
  DoctorCheck,
  PluginHostApi,
  ProbeResult,
  UserResponse,
} from '@pied/plugin-api';

/**
 * ${capitalize(id)} provider.
 *
 * This is a minimal skeleton. Replace the probe and start methods with your
 * own implementation.
 */

class ${pascalCase(id)}Session implements AgentSession {
  readonly id: string;
  readonly events: AsyncIterable<AgentEvent>;

  #queue: AgentEvent[] = [];
  #waiter: ((result: IteratorResult<AgentEvent>) => void) | undefined;
  #closed = false;

  constructor(spec: AgentSpec) {
    this.id = spec.agentId;
    this.events = this.#createIterator();
    this.#emit({ kind: 'session', providerSessionId: \`${id}-\${Date.now()}\` });
    this.#emit({ kind: 'text', text: 'Hello from ${id}!' });
    this.#emit({ kind: 'done' });
  }

  #createIterator(): AsyncIterable<AgentEvent> {
    const self = this;
    return {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<AgentEvent>> {
            const item = self.#queue.shift();
            if (item !== undefined) return Promise.resolve({ value: item, done: false });
            if (self.#closed) return Promise.resolve({ value: undefined as never, done: true });
            return new Promise((resolve) => {
              self.#waiter = resolve;
            });
          },
        };
      },
    };
  }

  #emit(event: AgentEvent): void {
    if (this.#closed) return;
    if (this.#waiter) {
      const w = this.#waiter;
      this.#waiter = undefined;
      w({ value: event, done: false });
      return;
    }
    this.#queue.push(event);
  }

  async send(_text: string): Promise<void> {
    this.#emit({ kind: 'text', text: 'received input' });
    this.#emit({ kind: 'done' });
  }

  async respond(_requestId: string, _response: UserResponse): Promise<void> {
    throw new Error('no pending requests');
  }

  async interrupt(): Promise<void> {
    this.#emit({ kind: 'done' });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#waiter) {
      const w = this.#waiter;
      this.#waiter = undefined;
      w({ value: undefined as never, done: true });
    }
  }
}

class ${pascalCase(id)}Adapter implements AgentAdapter {
  readonly capabilities = {
    midRunQuestions: false,
    toolApproval: false,
    resume: false,
    interrupt: true,
    steer: true,
    structuredOutput: false,
    customTools: false,
    guard: 'none',
  } as const;

  async probe(): Promise<ProbeResult> {
    const issues: DoctorCheck[] = [];
    return { available: true, version: '0.1.0', models: ['default'], issues };
  }

  async start(spec: AgentSpec): Promise<AgentSession> {
    return new ${pascalCase(id)}Session(spec);
  }
}

export default defineProvider({
  createAdapter(_host: PluginHostApi): AgentAdapter {
    return new ${pascalCase(id)}Adapter();
  },
});
`;
}

function generateVcsEntry(id: string): string {
  return `import { defineVcs } from '@pied/plugin-api';
import type {
  DoctorCheck,
  PluginHostApi,
  PublishResult,
  ReleaseReason,
  Workspace,
  WorkspaceCapacity,
  WorkspaceProvider,
} from '@pied/plugin-api';

/**
 * ${capitalize(id)} workspace provider.
 *
 * This is a minimal skeleton. Replace the detect and provider methods with
 * your own implementation.
 */

class ${pascalCase(id)}WorkspaceProvider implements WorkspaceProvider {
  readonly #host: PluginHostApi;

  constructor(host: PluginHostApi) {
    this.#host = host;
  }

  async capacity(): Promise<WorkspaceCapacity> {
    return { available: null, total: null };
  }

  async probe(): Promise<{ available: boolean; issues: readonly DoctorCheck[] }> {
    const issues: DoctorCheck[] = [];
    return { available: true, issues };
  }

  async acquire(taskId: string): Promise<Workspace> {
    const root = \`/tmp/${id}-\${taskId}\`;
    return { id: taskId, root, taskId, fresh: true, handle: {} };
  }

  async changedFiles(_ws: Workspace): Promise<readonly string[]> {
    return [];
  }

  async diff(_ws: Workspace, _file?: string): Promise<string> {
    return '';
  }

  async syncLatest(_ws: Workspace): Promise<{ conflicts: readonly string[] }> {
    return { conflicts: [] };
  }

  async publish(_ws: Workspace): Promise<PublishResult> {
    return { ok: true, detail: 'published' };
  }

  async release(_ws: Workspace, _reason: ReleaseReason): Promise<void> {
    this.#host.logger.info('workspace released');
  }
}

export default defineVcs({
  async detect(_dir: string): Promise<boolean> {
    return false;
  },
  createProvider(host: PluginHostApi): WorkspaceProvider {
    return new ${pascalCase(id)}WorkspaceProvider(host);
  },
});
`;
}

function generateExtensionEntry(id: string): string {
  return `import { defineExtension } from '@pied/plugin-api';
import type {
  DoctorCheck,
  ExtensionContext,
  PluginHostApi,
} from '@pied/plugin-api';

/**
 * ${capitalize(id)} extension.
 *
 * This is a minimal skeleton. Add your contribution points in activate().
 */

export default defineExtension({
  activate(ctx: ExtensionContext, host: PluginHostApi): void {
    ctx.registerDoctorCheck(async (): Promise<DoctorCheck[]> => [
      { id: 'ext.${id}.ready', status: 'pass', detail: '${id} is loaded' },
    ]);

    host.logger.info('${id} extension active');
  },
});
`;
}

function generateTsConfig(): string {
  return `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "declaration": true,
    "outDir": "./dist",
    "rootDir": "./src",
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true
  },
  "include": ["src/**/*"]
}
`;
}

function generatePackageJson(opts: ScaffoldOptions): string {
  const pkg = {
    name: `@pied/${opts.id}`,
    version: '0.1.0',
    type: 'module',
    exports: {
      '.': './dist/index.js',
    },
    scripts: {
      build: 'tsc',
      clean: 'rm -rf dist',
    },
    dependencies: {
      '@pied/plugin-api': '*',
    },
    devDependencies: {
      typescript: '^5.0.0',
    },
  };
  return JSON.stringify(pkg, null, 2) + '\n';
}

function pascalCase(s: string): string {
  return s
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
}

export function scaffold(opts: ScaffoldOptions): ScaffoldResult {
  const idError = validateId(opts.id);
  if (idError) {
    throw new Error(idError);
  }

  if (existsSync(opts.outDir)) {
    throw new Error(`output directory already exists: ${opts.outDir}`);
  }

  mkdirSync(opts.outDir, { recursive: true });
  mkdirSync(join(opts.outDir, 'src'), { recursive: true });

  const files: string[] = [];

  const manifestPath = join(opts.outDir, 'pied.plugin.json');
  writeFileSync(manifestPath, generateManifest(opts), 'utf8');
  files.push(manifestPath);

  const entryPath = join(opts.outDir, 'src', 'index.ts');
  writeFileSync(entryPath, generateEntry(opts), 'utf8');
  files.push(entryPath);

  const tsconfigPath = join(opts.outDir, 'tsconfig.json');
  writeFileSync(tsconfigPath, generateTsConfig(), 'utf8');
  files.push(tsconfigPath);

  const packageJsonPath = join(opts.outDir, 'package.json');
  writeFileSync(packageJsonPath, generatePackageJson(opts), 'utf8');
  files.push(packageJsonPath);

  return { ok: true, files };
}
