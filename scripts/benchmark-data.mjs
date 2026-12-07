import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import 'fake-indexeddb/auto';
import { createSyntheticBootstrap, syntheticAttachmentBytes } from '../tests/helpers/synthetic-data.mjs';

export const PERFORMANCE_ROOT = process.env.PEOPLES_TODO_PERFORMANCE_ROOT ?? '';
export const BASELINE_ROOT = process.env.PEOPLES_TODO_BASELINE_ROOT ?? '';
const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const scriptPath = fileURLToPath(import.meta.url);

/** 限制运行产物只能写到约定的性能临时目录内，拒绝越界路径。 */
export function outputPath(relative, configuredRoot = PERFORMANCE_ROOT) {
  assert.ok(configuredRoot && path.isAbsolute(configuredRoot), '请显式设置绝对 PEOPLES_TODO_PERFORMANCE_ROOT');
  const root = path.resolve(configuredRoot);
  const result = path.resolve(root, relative);
  if (result !== root && !result.startsWith(root + path.sep)) throw new Error('性能产物路径越界');
  return result;
}

/** 用最近秩法汇总原始毫秒样本，保留中位数、尾部及极值。 */
export function summarize(samples) {
  if (!samples.length || samples.some(/* 拒绝非有限或负耗时。 */ value => !Number.isFinite(value) || value < 0)) throw new Error('无效性能样本');
  const sorted = [...samples].sort(/* 按数值递增排列样本。 */ (a, b) => a - b);
  /** 以最近秩法取分位数。 */
  const percentile = fraction => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  const middle = Math.floor(sorted.length / 2);
  return { n: sorted.length, medianMs: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95Ms: percentile(0.95), minMs: sorted[0], maxMs: sorted.at(-1) };
}

/** 核对 schema6 生成器关系并派生活动便携快照；不把 schemaVersion 当作浏览器快照版本。 */
export function prepareFixture(taskCount, seed = 20261206) {
  const source = createSyntheticBootstrap({ taskCount, seed });
  assert.equal(source.schemaVersion, 6);
  const taskIds = new Set(source.tasks.map(/* 收集任务引用目标。 */ task => task.id));
  const listIds = new Set(source.lists.map(/* 收集清单引用目标。 */ list => list.id));
  for (const task of source.tasks) {
    assert.ok(listIds.has(task.listId));
    if (task.repeatRule) assert.equal(JSON.parse(task.repeatRule).kind, 'daily');
  }
  for (const step of source.steps) assert.ok(taskIds.has(step.taskId));
  for (const attachment of source.attachments) {
    assert.ok(taskIds.has(attachment.taskId));
    assert.equal(attachment.size, syntheticAttachmentBytes(attachment).byteLength);
  }
  const activeTasks = source.tasks.filter(/* 便携导出只包含未删除任务。 */ task => !task.deletedAt);
  const activeIds = new Set(activeTasks.map(/* 为步骤过滤建立活动任务集合。 */ task => task.id));
  const portable = { format: 'peoples-todo/snapshot', version: 1, exportedAt: '2026-01-01T00:00:00.000Z',
    lists: source.lists, groups: source.groups, tasks: activeTasks,
    steps: source.steps.filter(/* 便携导出仅保留活动任务的步骤。 */ step => activeIds.has(step.taskId)), settings: source.settings };
  const memory = { lists: source.lists, groups: source.groups, tasks: source.tasks, steps: source.steps, settings: source.settings,
    syncState: { deviceId: 'synthetic-performance', settingsUpdatedAt: portable.exportedAt, groupTombstones: {},
      attachments: source.attachments.map(/* 转成数据库支持的同步附件元数据，不模拟附件文件读写。 */ attachment => ({ ...attachment, deletedAt: null })) } };
  const payload = JSON.stringify(portable);
  return { source, memory, portable, payload, contract: { schemaVersion: 6, browserSnapshotVersion: 1, seed, taskCount,
    activeTasks: activeTasks.length, deletedTasks: taskCount - activeTasks.length, steps: source.steps.length,
    activeSteps: portable.steps.length, attachmentMetadata: source.attachments.length,
    repeatTasks: source.tasks.filter(/* 统计含重复规则的任务。 */ task => task.repeatRule).length,
    payloadBytes: Buffer.byteLength(payload), inputSha256: createHash('sha256').update(JSON.stringify(source)).digest('hex'),
    portableSha256: createHash('sha256').update(payload).digest('hex') } };
}

/** 在不改冻结源码的前提下按被测树解析别名，依赖统一来自当前离线 node_modules。 */
function installSourceLoader(root) {
  const sourceRoot = pathToFileURL(path.join(root, 'src') + path.sep);
  const require = createRequire(path.join(projectRoot, 'package.json'));
  registerHooks({
    /** 将别名和相对引用解析到被测源码，裸依赖复用同一安装版本。 */
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('@/') || (specifier.startsWith('.') && context.parentURL?.startsWith(sourceRoot.href))) {
        const base = specifier.startsWith('@/') ? new URL(specifier.slice(2), sourceRoot) : new URL(specifier, context.parentURL);
        for (const suffix of ['', '.ts', '.tsx']) {
          const candidate = new URL(base.href + suffix);
          if (existsSync(candidate)) return { url: candidate.href, shortCircuit: true };
        }
      }
      if (context.parentURL?.startsWith(sourceRoot.href) && !specifier.startsWith('.') && !specifier.startsWith('file:') && !specifier.startsWith('node:')) {
        return { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    /** 在内存中以相同编译选项转译两份源码，不生成 dist 或编译文件。 */
    load(url, context, nextLoad) {
      if (/\.tsx?$/.test(url)) return { format: 'module', shortCircuit: true,
        source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX }, fileName: fileURLToPath(url),
        }).outputText };
      return nextLoad(url, context);
    },
  });
}

/** 摘要被测源码与依赖版本，便于检测并发修改和复算运行来源。 */
function sourceIdentity(root) {
  const files = ['src/data/selectors.ts', 'src/data/backendBrowser.ts', 'src/data/browserDatabase.ts', 'src/data/privacy.ts',
    'src/data/repeat.ts', 'src/data/syncProtocol.ts', 'src/data/crypto.ts', 'src/data/state/appState.ts', 'src/lib/date.ts', 'src/lib/i18n.ts'];
  return Object.fromEntries(files.map(/* 逐文件计算内容摘要。 */ file => [file, createHash('sha256').update(readFileSync(path.join(root, file))).digest('hex')]));
}

/** 执行预热和定量采样；准备、GC、验证与结果序列化均不计入操作耗时。 */
async function measure(name, operation, { warmup, samples, batch = 1, verify = null, prepare = null }) {
  for (let index = 0; index < warmup; index++) {
    if (prepare) await prepare();
    for (let repeat = 0; repeat < batch; repeat++) await operation();
  }
  const raw = [];
  for (let index = 0; index < samples; index++) {
    if (prepare) await prepare();
    globalThis.gc?.();
    const memoryBefore = process.memoryUsage();
    const start = performance.now();
    let result;
    for (let repeat = 0; repeat < batch; repeat++) result = await operation();
    const elapsedMs = performance.now() - start;
    const memoryAfter = process.memoryUsage();
    if (verify) await verify(result);
    raw.push({ index, batch, elapsedMs, msPerOperation: elapsedMs / batch, memoryBefore, memoryAfter });
  }
  const memory = {};
  for (const field of ['rss', 'heapUsed', 'external', 'arrayBuffers']) {
    const values = raw.map(/* 汇总每个样本结束时的内存字节数，不作为GUI内存。 */ sample => sample.memoryAfter[field]);
    const stats = summarize(values);
    memory[field] = { unit: 'bytes', median: stats.medianMs, p95: stats.p95Ms, max: stats.maxMs };
  }
  return { name, unit: 'ms/operation', batch, warmup, ...summarize(raw.map(/* 以每次操作耗时汇总而不丢弃原始批次耗时。 */ sample => sample.msPerOperation)), memory, raw };
}

/** 运行单个版本及规模的隔离进程，只接触合成内存数据库和指定产物目录。 */
async function worker(options) {
  assert.ok(globalThis.gc, '请用 --expose-gc 运行基准');
  const root = options.variant === 'frozen' ? BASELINE_ROOT : projectRoot;
  assert.ok(root && path.isAbsolute(root), '请显式设置绝对 PEOPLES_TODO_BASELINE_ROOT');
  installSourceLoader(root);
  const beforeIdentity = sourceIdentity(root);
  const source = pathToFileURL(path.join(root, 'src') + path.sep);
  const fixture = prepareFixture(options.size);
  const storage = new Map();
  globalThis.localStorage = {
    getItem: /** 仅读取合成内存设置，不访问真实浏览器存储。 */ key => storage.get(key) ?? null,
    setItem: /** 把测试设置保存在内存中。 */ (key, value) => storage.set(key, String(value)),
    removeItem: /** 清除内存测试设置。 */ key => storage.delete(key),
  };
  const selectors = await import(new URL('data/selectors.ts', source));
  const { createInitialState } = await import(new URL('data/state/appState.ts', source));
  const { browserBackend } = await import(new URL('data/backendBrowser.ts', source));
  const { BrowserDatabase, browserDatabase, validateBrowserMemory } = await import(new URL('data/browserDatabase.ts', source));
  const state = { ...createInitialState(), ...fixture.source, status: 'ready', selected: [], view: { kind: 'search', query: '不存在的词' } };
  const metrics = [];
  /** 使用固定采样配置收集一个操作的结果。 */
  const collect = async (name, operation, extra = {}) => metrics.push(await measure(name, operation, { ...options, ...extra }));
  const listId = fixture.source.tasks.find(/* 选确实含活动未完成任务的清单，避免固定种子使默认清单为空。 */ task => !task.deletedAt && !task.completedAt).listId;
  const views = [ ['list', { kind: 'list', listId }], ['planned', { kind: 'planned' }],
    ['search-title', { kind: 'search', query: '合成任务' }], ['search-step', { kind: 'search', query: '合成步骤' }],
    ['search-miss', { kind: 'search', query: '不存在的词' }] ];
  const selectorCounts = {};
  for (const [name, view] of views) {
    selectorCounts[name] = selectors.tasksForView(state, view).length;
    if (name !== 'search-miss') assert.ok(selectorCounts[name] > 0, `工作负载为空：${name}`);
    await collect(`selectors.${name}`, /* 调用真实视图选择器，包含筛选及默认排序。 */ () => selectors.tasksForView(state, view), { batch: 3 });
  }
  await collect('selectors.counts', /* 计算真实侧栏计数。 */ () => selectors.countsOf(state), { batch: 30 });
  const rows = fixture.source.tasks.filter(/* 选择可见行的未完成活动任务。 */ task => !task.deletedAt && !task.completedAt).slice(0, 100);
  await collect('selectors.rows100', /* 计算一百个搜索行的订阅字段；这不是渲染或帧耗时。 */ () => rows.map(
    /* 调用真实任务行选择器以包含步骤、附件和选择状态开销。 */ task => selectors.taskRowState(state, task.id, task.listId, true)), { batch: 3 });
  const db = new BrowserDatabase(`performance-full-${options.variant}-${options.size}`);
  try {
    const validated = validateBrowserMemory(fixture.memory, true);
    await db.run(/* 只在计时外种入完整数据，包括墓碑和附件同步元数据。 */ memory => Object.assign(memory, validated));
    await collect('database.read-full', /* 读取并校验完整合成数据库。 */ () => db.read(), {
      verify: /** 验证读回规模与元数据，避免只计空数据库。 */ value => {
        assert.equal(value.tasks.length, options.size); assert.equal(value.syncState.attachments.length, fixture.source.attachments.length);
      },
    });
    let changed = false;
    await collect('database.run-one-full', /* 在全量快照中修改一个任务并完成修订号条件提交。 */ () => db.run(
      /* 交替写入标题，确保每次样本包含真实修改。 */ memory => { changed = !changed; memory.tasks[0].title = changed ? '性能测试 A' : '性能测试 B'; }));
    // 浏览器可接受的是自身 version1 便携快照；schema6 原始输入另存并单测拒绝路径。
    await browserBackend.snapshotImport(fixture.payload);
    await collect('backend.snapshotImport-active', /* 执行真实 JSON 解析、便携验证及数据库替换。 */ () => browserBackend.snapshotImport(fixture.payload));
    await collect('backend.bootstrap-active', /* 从实际后端读取、过滤并克隆活动任务和步骤。 */ () => browserBackend.bootstrap(), {
      verify: /** 断言后端确实返回全部活动数据且遵守附件契约。 */ value => {
        assert.equal(value.tasks.length, fixture.contract.activeTasks); assert.equal(value.steps.length, fixture.contract.activeSteps); assert.equal(value.attachments.length, 0);
      },
    });
    await collect('backend.bootstrap-reopen-active', /* 重新打开内存IDB连接并执行真实启动读取，不包含模块编译或OS磁盘启动。 */ () => browserBackend.bootstrap(), {
      prepare: /** 在计时外关闭连接，使每个样本都重新打开数据库连接。 */ () => browserDatabase.close(),
      verify: /** 检查重新打开后仍返回完整活动任务。 */ value => assert.equal(value.tasks.length, fixture.contract.activeTasks),
    });
    const original = fixture.portable.tasks.find(/* 选无重复规则的未完成任务用于普通编辑。 */ task => !task.completedAt && !task.repeatRule);
    let revision = 0;
    await collect('backend.taskPut-one', /* 保存一次真实任务编辑，包含完整快照读写成本。 */ () => browserBackend.taskPut({ ...original, title: `性能编辑 ${++revision}` }, original));
    const bulk = fixture.portable.tasks.slice(0, 100);
    await collect('backend.tasksPut100', /* 使用后端批量接口提交一百项变更。 */ () => browserBackend.tasksPut(bulk.map(
      /* 为每项生成确实发生变化的新标题。 */ task => ({ ...task, title: `性能批量 ${++revision}` })), bulk));
    const saved = await browserDatabase.read();
    assert.equal(saved.tasks.length, fixture.contract.activeTasks);
    for (const task of bulk) assert.ok(saved.tasks.find(/* 检查批量编辑确实持久化到对应记录。 */ value => value.id === task.id).title.startsWith('性能批量'));
    const boot = await browserBackend.bootstrap();
    assert.equal(boot.steps.length, fixture.contract.activeSteps);
    assert.deepEqual(sourceIdentity(root), beforeIdentity, '测量期间源码变动，请重跑');
    const retainedMemoryBeforeGc = process.memoryUsage();
    globalThis.gc();
    const retainedMemoryAfterGc = process.memoryUsage();
    const result = { version: 1, timestamp: new Date().toISOString(), variant: options.variant, root, mode: 'Node TypeScript transpile ES2022; fake-indexeddb memory; no GUI',
      config: options, environment: { node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model,
        cpuCount: os.cpus().length, totalMemory: os.totalmem(), typescript: ts.version,
        fakeIndexeddb: JSON.parse(readFileSync(path.join(projectRoot, 'node_modules/fake-indexeddb/package.json'), 'utf8')).version,
        execArgv: process.execArgv },
      harnessIdentity: Object.fromEntries(['scripts/benchmark-data.mjs', 'tests/helpers/synthetic-data.mjs', 'pnpm-lock.yaml'].map(
        /* 固定测试驱动、输入生成器与共用依赖锁的来源。 */ file => [file, createHash('sha256').update(readFileSync(path.join(projectRoot, file))).digest('hex')])),
      sourceIdentity: beforeIdentity, contract: fixture.contract, selectorCounts, retainedMemoryBeforeGc, retainedMemoryAfterGc, metrics };
    const target = outputPath(`${options.run}/${options.variant}-${options.size}.json`);
    writeFileSync(target, JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ variant: options.variant, size: options.size, path: target, metrics: metrics.length }));
  } finally { await db.close(); await browserDatabase.close(); }
}

/** 依次执行隔离子进程并保存原始输入、日志和可直接复算的汇总。 */
function main() {
  const args = process.argv.slice(2);
  /** 从命令行读取一个具名选项。 */
  const option = (name, fallback) => { const index = args.indexOf(`--${name}`); return index < 0 ? fallback : args[index + 1]; };
  const config = { warmup: Number(option('warmup', '3')), samples: Number(option('samples', '15')),
    order: option('order', 'balanced'), run: option('run', `run-${new Date().toISOString().replace(/[:.]/g, '-')}`) };
  assert.ok(['balanced', 'reverse'].includes(config.order));
  assert.ok(Number.isSafeInteger(config.warmup) && config.warmup >= 1);
  assert.ok(Number.isSafeInteger(config.samples) && config.samples >= 3);
  const directory = outputPath(config.run);
  assert.ok(!existsSync(directory), '运行目录已存在，请换 --run，保留历史证据');
  mkdirSync(directory, { recursive: true });
  for (const size of [1000, 10000]) {
    const fixture = prepareFixture(size);
    writeFileSync(path.join(directory, `input-schema6-${size}.json`), JSON.stringify(fixture.source));
    writeFileSync(path.join(directory, `portable-v1-${size}.json`), fixture.payload);
    const variants = size === 1000 ? ['frozen', 'current'] : ['current', 'frozen'];
    if (config.order === 'reverse') variants.reverse();
    for (const variant of variants) {
      const childOptions = { ...config, size, variant };
      const result = spawnSync(process.execPath, ['--expose-gc', scriptPath, '--worker', JSON.stringify(childOptions)], {
        cwd: projectRoot, encoding: 'utf8', env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory }, maxBuffer: 8 * 1024 * 1024,
      });
      writeFileSync(path.join(directory, `${variant}-${size}.log`), `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
      if (result.status !== 0) throw new Error(`基准失败，见 ${variant}-${size}.log: ${result.stderr}`);
      console.log(result.stdout.trim());
    }
  }
  const comparisons = [];
  for (const size of [1000, 10000]) {
    const frozen = JSON.parse(readFileSync(path.join(directory, `frozen-${size}.json`), 'utf8'));
    const current = JSON.parse(readFileSync(path.join(directory, `current-${size}.json`), 'utf8'));
    assert.deepEqual(current.contract, frozen.contract);
    assert.deepEqual(current.selectorCounts, frozen.selectorCounts);
    for (const metric of current.metrics) {
      const previous = frozen.metrics.find(/* 按稳定名称匹配同一操作。 */ entry => entry.name === metric.name);
      comparisons.push({ size, name: metric.name, frozenMedianMs: previous.medianMs, currentMedianMs: metric.medianMs,
        ratio: metric.medianMs / previous.medianMs, frozenP95Ms: previous.p95Ms, currentP95Ms: metric.p95Ms,
        frozenMaxMs: previous.maxMs, currentMaxMs: metric.maxMs });
    }
  }
  writeFileSync(path.join(directory, 'summary.json'), JSON.stringify({ config, comparisons }, null, 2));
  console.log(`原始样本与汇总：${directory}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(scriptPath)) {
  if (process.argv[2] === '--worker') await worker(JSON.parse(process.argv[3]));
  else main();
}
