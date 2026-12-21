// tools/ai/rl/browser-recorder-resume-check.mjs — 断点续跑的「启动前校验」独立子进程（只读）。
//
// 由 browser-recorder.mjs 在 `--resume-attempt N --round R` 启动时 spawn：
//   node tools/ai/rl/browser-recorder-resume-check.mjs <outDir> <attempt> <round>
// 本进程里像 version match host 一样加载 act3autochess@V3_1_1 的数据（setData + installOfficialBounds），用录制时的
// playerId 重放旧 attempt 的保留前缀到目标回合的第一个可交互边界，并以 compareCheckpoint 对照 checkpoint。
// 最后一行 stdout 是 JSON（ok:true + 摘要 / ok:false + error）。不写任何文件、不占端口、不碰运行中的进程。

import path from 'node:path';
import { isProcessEntry } from '../../../server/http/boot.js';

export const RESUME_VERSION = 'act3autochess@V3_1_1';
const quietLog = { info() {}, debug() {}, warn() {}, error() {} };

/** 在已加载版本数据的进程里运行校验（供本脚本与测试复用）。 */
export async function runResumeCheck(outDir, attempt, round) {
  const { getVersionData, setData } = await import('../../../server/data.js');
  const { installOfficialBounds, officialBoundsOf } = await import('../../../shared/plugins/officialBounds.js');
  const DATA = getVersionData(RESUME_VERSION, { log: quietLog });
  setData(DATA);
  installOfficialBounds(officialBoundsOf(DATA));
  const { preflightResume } = await import('./browser-recorder-match.mjs');
  return preflightResume({ outDir: path.resolve(outDir), fromAttempt: Number(attempt), targetRound: Number(round), data: DATA, log: quietLog });
}

async function main() {
  const [outDir, attempt, round] = process.argv.slice(2);
  if (!outDir || attempt == null || round == null) {
    console.log(JSON.stringify({ ok: false, error: 'usage: browser-recorder-resume-check.mjs <outDir> <attempt> <round>' }));
    process.exitCode = 2;
    return;
  }
  try {
    const r = await runResumeCheck(outDir, attempt, round);
    console.log(JSON.stringify({ ok: true, ...r }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
    process.exitCode = 1;
  }
}

if (isProcessEntry(import.meta.url)) await main();
