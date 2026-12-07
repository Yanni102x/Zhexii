export interface WriteRecoveryAction {
  label: string;
  retry: (assertCurrent: () => void) => Promise<unknown>;
}

export interface FailedWrite {
  id: number;
  error: unknown;
  action?: WriteRecoveryAction;
}

/** 记录未恢复写入；用户重试期间暂缓新写入，防止旧恢复请求覆盖后来的编辑。 */
export class WriteRecovery {
  readonly pending = new Set<Promise<unknown>>();
  private failures = new Map<number, FailedWrite>();
  private sequence = 0;
  private generation = 0;
  private tail: Promise<void> | null = null;
  private retryJob: Promise<void> | null = null;

  private readonly changed: (failures: FailedWrite[]) => void;

  /** 接收只用于界面状态同步的变更回调。 */
  constructor(changed: (failures: FailedWrite[]) => void) { this.changed = changed; }

  /** 按用户提交顺序列出尚未恢复的失败，不暴露待重试函数给界面。 */
  snapshot(): FailedWrite[] {
    return [...this.failures.values()].sort(/* 按提交序号排列，优先恢复较早的父记录。 */ (a, b) => a.id - b.id);
  }

  /** 发布当前失败快照；正常成功不会擅自清除其他提交的失败。 */
  private publish() { this.changed(this.snapshot()); }

  /** 登记惰性写入；仅在恢复队列存在时串行等待，通常写入保持原来的并发方式。 */
  run<T>(operation: (assertCurrent: () => void) => Promise<T>, action?: WriteRecoveryAction, preserveUnsaved = true): Promise<T> {
    const id = ++this.sequence;
    const generation = this.generation;
    /** 异步等待后的每次后端提交均可复查所属数据集，不能只检查队列入口。 */
    const assertCurrent = () => {
      if (generation !== this.generation) throw new Error('数据集已替换，旧写入已取消。');
    };
    /** 旧数据集排队中的请求不得写入重置后的数据集。 */
    const execute = () => {
      assertCurrent();
      return operation(assertCurrent);
    };
    let job: Promise<T>;
    if (this.tail) {
      job = this.tail.then(execute);
      const tail = job.then(/* 成功后允许下一个排队请求继续。 */ () => undefined, /* 失败不阻塞后续独立写入。 */ () => undefined);
      this.tail = tail;
      void tail.then(/* 只有最后一个排队请求能释放串行尾部。 */ () => { if (this.tail === tail) this.tail = null; });
    } else {
      try { job = Promise.resolve(execute()); }
      catch (error) { job = Promise.reject(error); }
    }
    this.pending.add(job);
    void job.then(/* 成功写入只移除自身待处理项。 */ () => { this.pending.delete(job); }, /* 保留失败记录，不依赖短暂提示的生命周期。 */ error => {
      this.pending.delete(job);
      if (preserveUnsaved && generation === this.generation) {
        this.failures.set(id, { id, error, action });
        this.publish();
      }
    });
    return job;
  }

  /** 合并重复点击；先等原有写入结算，再逐项执行明确允许的恢复，新编辑在屏障后按序保存。 */
  retry(preceding: Promise<unknown>[] = []): Promise<void> {
    if (this.retryJob) return this.retryJob;
    const generation = this.generation;
    const pending = [...this.pending, ...preceding];
    let release!: () => void;
    const gate = new Promise<void>(/* 由本次恢复结束时释放排队屏障。 */ resolve => { release = resolve; });
    this.tail = gate;
    const job = (/* 等待旧提交后恢复失败项；单项再次失败不阻止其他独立项恢复。 */ async () => {
      try {
        await Promise.allSettled(pending);
        for (const entry of this.snapshot()) {
          if (generation !== this.generation) break;
          if (!entry.action) continue;
          try {
            await entry.action.retry(/* 恢复动作每次等待后须在真正写入前复查代次。 */ () => {
              if (generation !== this.generation) throw new Error('数据集已替换，旧恢复已取消。');
            });
            if (generation === this.generation && this.failures.get(entry.id) === entry) this.failures.delete(entry.id);
          } catch (error) {
            if (generation === this.generation && this.failures.get(entry.id) === entry) this.failures.set(entry.id, { ...entry, error });
          }
          this.publish();
        }
      } finally {
        release();
        if (this.tail === gate) this.tail = null;
        this.retryJob = null;
        this.publish();
      }
    })();
    this.retryJob = job;
    return job;
  }

  /** 仅供已成功替换整个数据集的流程清除旧失败，并使旧排队请求失效。 */
  reset() {
    this.generation++;
    this.failures.clear();
    this.publish();
  }
}
