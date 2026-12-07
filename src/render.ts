import type { Part } from './v0'

const editLabels = { create: '新建', update: '修改', delete: '删除', rename: '重命名', patch: '修改' }

function inlineCode(value: string) {
  const line = value.replace(/\s+/g, ' ').slice(0, 240)
  let width = 1
  for (const match of line.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1)
  const fence = '`'.repeat(width)
  return `${fence}${width > 1 ? ` ${line} ` : line}${fence}`
}

function step(part: Part) {
  switch (part.type) {
    case 'file-edit': return part.path ? `- 📝 ${editLabels[part.operation] ?? '编辑'} ${inlineCode(part.path)}${part.toPath ? ` → ${inlineCode(part.toPath)}` : ''}` : ''
    case 'file-read': return part.paths?.length ? `- 📖 读取 ${part.paths.map(inlineCode).join('、')}` : ''
    case 'search': return part.query ? `- 🔍 ${part.scope === 'web' ? '网页搜索' : '搜索'} ${inlineCode(part.query)}` : ''
    case 'bash': return part.command ? `- 💻 ${inlineCode(part.command)}${part.exitCode ? `（退出码 ${part.exitCode}）` : ''}` : ''
    case 'tool-call': return part.name ? `- 🔧 ${inlineCode(part.name)}${part.suggestedPermissions?.length ? '（等待授权）' : part.status === 'error' ? '（失败）' : ''}` : ''
    case 'agent-action': return part.summary ? `- ⚙️ ${part.summary.replace(/\s+/g, ' ')}` : ''
    default: return ''
  }
}

export function renderContent(parts: Part[], summary: string) {
  let content = ''
  let hasProse = false
  let previous: 'text' | 'step' | undefined
  for (const part of parts) {
    const prose = part.type === 'text'
    const text = prose ? part.text : step(part)
    if (!text) continue
    const block = prose ? 'text' : 'step'
    if (previous) content += previous === 'step' && block === 'step' ? '\n' : '\n\n'
    content += text
    previous = block
    hasProse ||= prose
  }
  // Older or incomplete snapshots can carry the closing prose only in content.
  if (!hasProse && summary) content += (content ? '\n\n' : '') + summary
  return content
}

export class ReasoningStream {
  private cursor = 0
  private sent = ''
  private hasReasoning = false

  update(parts: Part[]) {
    let delta = ''
    for (; this.cursor < parts.length; this.cursor++) {
      const part = parts[this.cursor]!
      if (part.type === 'thinking' && typeof part.text === 'string' && part.text.startsWith(this.sent)) {
        const suffix = part.text.slice(this.sent.length)
        if (suffix) {
          if (this.hasReasoning && !this.sent) delta += '\n\n'
          delta += suffix
          this.sent = part.text
          this.hasReasoning = true
        }
      }
      if (this.cursor === parts.length - 1) break
      this.sent = ''
    }
    return delta
  }
}

export function pendingTask(parts: Part[]) {
  const questions: string[] = []
  let waiting = false
  for (const part of parts) {
    if (part.type === 'tool-call' && part.suggestedPermissions?.length) waiting = true
    if (part.type !== 'agent-action') continue
    switch (part.name) {
      case 'ask_user_questions':
        waiting = true
        for (const item of part.data?.questions ?? []) {
          questions.push(`- ${item.question}${item.options?.length ? `：${item.options.map(option => option.label).join(' / ')}` : ''}`)
        }
        break
      case 'exit_plan_mode': case 'get_or_request_integration': case 'configure_vercel_connect':
        if (part.data) waiting = true
        break
    }
  }
  if (!waiting) return ''
  return `> v0 正在等待输入或授权，请到 v0.app 处理。${questions.length ? `\n\n${questions.join('\n')}` : ''}`
}
