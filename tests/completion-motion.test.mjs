import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fadeCompletedTask } from '../src/lib/completionMotion.ts';

test('completion fades and collapses a mounted task in 220ms and releases the animation', /* 验证已挂载任务完成后淡出收起并释放动画资源 */ async () => {
  let cancelled = false;
  let options;
  let frames;
  await fadeCompletedTask({ isConnected: true, getBoundingClientRect: /** 返回固定高度的测试矩形，使完成动画按可见行高度生成收起关键帧 */ () => ({ height: 64 }), animate: /** 捕获动画关键帧与时长并返回可控动画对象，供用例检查完成效果和取消释放 */ (next, config) => {
    frames = next; options = config;
    return { finished: Promise.resolve(), cancel: /** 记录动画取消调用，以确认完成动画结束后释放资源 */ () => { cancelled = true; } };
  } });
  assert.equal(options.duration, 220);
  assert.equal(frames[0].height, '64px');
  assert.equal(frames[1].opacity, 0);
  assert.equal(frames[1].height, '0px');
  assert.equal(cancelled, true);
});

test('reduced motion, detached rows and older animation APIs never delay completion', /* 验证减少动态效果、脱离文档的行及旧动画接口均不阻塞完成 */ async () => {
  const old = globalThis.matchMedia;
  let calls = 0;
  globalThis.matchMedia = /* 模拟系统启用减少动态效果的偏好，以验证动画回退路径 */ () => ({ matches: true });
  try { await fadeCompletedTask({ isConnected: true, animate: /** 捕获动画关键帧与时长并返回可控动画对象，供用例检查完成效果和取消释放 */ () => { calls++; } }); }
  finally { if (old) globalThis.matchMedia = old; else delete globalThis.matchMedia; }
  await fadeCompletedTask(null);
  await fadeCompletedTask({ isConnected: false });
  await fadeCompletedTask({ isConnected: true });
  assert.equal(calls, 0);
});
