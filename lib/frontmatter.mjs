/**
 * 兼容读取层：对外仍返回旧的 `frontmatterOf` 形状。
 *
 * 解析本体在 `note-format.mjs`（严格检查器与统一解析器共用），这里只做
 * 字段投影与本项目的显示兼容（`description` 视同 `summary`、`tags` 去重）。
 * 非法头部不会阻止读取，诊断放在 `issues`（对象数组，不回显正文）。
 */
import { firstH1, inspectNote, isManagedNotePath, toLf } from './note-format.mjs'

export { firstH1, toLf }

export const EMPTY_FM = { tags: [], summary: '', date: '', title: '', bodyStart: 0 }

export function frontmatterOf(raw, { path } = {}) {
  if (typeof raw !== 'string') return { ...EMPTY_FM, tags: [] }
  const inspected = inspectNote(raw)
  const out = {
    tags: [...inspected.metadata.tags],
    summary: inspected.metadata.summary,
    date: inspected.metadata.date,
    title: inspected.metadata.title,
    project: inspected.metadata.project,
    bodyStart: inspected.bodyStart,
  }
  if (inspected.issues.length && (path === undefined || isManagedNotePath(path))) out.issues = inspected.issues
  return out
}

// 兼容旧调用方可能引用的常量；真正的默认值集中在 note-format。
export const EMPTY_FRONTMATTER = EMPTY_FM
