/**
 * 写前守卫（beforeSend）：DSH 宿主里「写已排队、请求还没发出」的窗口内，设置页
 * 可能已经改了配置。请求发送前的最后一步必须用 fresh 体检重新核对配置签名：
 * 不一致就先退役旧后端实例（pool.reset()，退役语义由 lib/backend.mjs 负责）、
 * 再取消本次写入 —— 旧实例准备好的请求绝不能发往旧目标，也不能被转发到新目标
 * （spec「切换配置时正在排队的写」；WebDAV 与 Obsidian 在变更请求前执行守卫）。
 *
 * 独立成文件的原因：index.js 顶层 import 了 @deepseek-ai/schemastery 与
 * @deepseek-ai/dsh-tools，不能被 node:test 直接加载；这个纯模块只依赖
 * lib/config.mjs 与 lib/paths.mjs，可以脱离 DSH 宿主单测。
 */
import { LibraryError } from './paths.mjs'
import { signatureOf } from './config.mjs'

/**
 * 构造一个同步 beforeSend 守卫。
 *
 * @param {object} deps
 * @param {({fresh?: boolean}) => {ok: boolean, effective?: object|null}} deps.currentInspection
 *        宿主的当前配置体检；`fresh:true` 跳过缓存（DSH 的 2 秒 settingsRow 缓存）。
 * @param {{reset?: () => void}} deps.pool BackendPool；reset 退役旧实例。
 * @param {string} deps.signature 写入排队时生效配置的签名（signatureOf(effective)）。
 * @returns {(ctx?: object) => void} 同步守卫：通过则静默返回；否则先 pool.reset()
 *          再抛 `OBSIDIAN_WRITE_CANCELLED`（LibraryError 契约码，由入口折成 ok:false）。
 */
export function makeWriteBeforeSend({ currentInspection, pool, signature, resolveSignature, mode }) {
  const assertCurrent = (found) => {
    if (found === signature) return
    try {
      pool?.reset?.(signature)
    } catch {
      /* 退役失败不吞掉取消信号 */
    }
    throw new LibraryError(
      mode === 'cloud' ? 'CLOUD_WRITE_CANCELLED' : 'OBSIDIAN_WRITE_CANCELLED',
      '配置或凭据在写入排队期间发生变化，本次写入已取消；重新用 library_status 确认后再试',
    )
  }
  if (resolveSignature) {
    return async () => {
      let found
      try {
        const inspection = currentInspection({ fresh: true })
        if (inspection?.ok && inspection.effective) found = await resolveSignature(inspection.effective)
      } catch {
        // 无法确认当前组合，拒绝发送，而不是重试或换用其他凭据。
      }
      assertCurrent(found)
    }
  }
  return () => {
    let inspection = null
    try {
      inspection = currentInspection({ fresh: true })
    } catch {
      inspection = null // 体检本身失败按「配置已变」处理，fail-closed
    }
    assertCurrent(inspection?.ok && inspection.effective ? signatureOf(inspection.effective) : undefined)
  }
}
