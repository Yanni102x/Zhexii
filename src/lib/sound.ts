/** 完成任务的轻提示音：两个正弦音，不依赖音频资源文件。 */
let ctx: AudioContext | null = null;

/** 复用音频上下文播放两个错开的正弦提示音；能力缺失或同步异常时静默返回。 */
export function playCompleteChime() {
  try {
    const AudioCtor = window.AudioContext;
    if (!AudioCtor) return;
    ctx ??= new AudioCtor();
    if (ctx.state === 'suspended') void ctx.resume();

    const now = ctx.currentTime;
    const notes = [880, 1318.5];
    notes.forEach(/* 为每个频率创建振荡器与增益包络，错开起音并在短时衰减后停止。 */ (freq, index) => {
      if (!ctx) return;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const start = now + index * 0.08;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.1, start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.26);
    });
  } catch {
    /* 音频不可用就静默 */
  }
}
