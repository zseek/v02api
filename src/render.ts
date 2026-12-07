import type { Part } from './v0'

type Delta = { content?: string; reasoning_content?: string }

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

export class Renderer {
  private cursor = 0
  private sent = ''
  private hasReasoning = false
  private block: 'text' | 'step' | undefined
  private warned = false;

  *update(parts: Part[], final: boolean): Iterable<Delta> {
    while (this.cursor < parts.length) {
      const part = parts[this.cursor]!
      const settled = final || this.cursor < parts.length - 1
      if (part.type === 'text' || part.type === 'thinking') {
        const { text } = part
        if (typeof text === 'string' && text.startsWith(this.sent)) {
          const tail = text.slice(this.sent.length)
          if (tail) {
            const first = !this.sent
            this.sent = text
            if (part.type === 'thinking') {
              const separator = first && this.hasReasoning ? '\n\n' : ''
              this.hasReasoning = true
              yield { reasoning_content: separator + tail }
            } else {
              const separator = first && this.block ? '\n\n' : ''
              this.block = 'text'
              yield { content: separator + tail }
            }
          }
        } else if (!this.warned) {
          this.warned = true
          console.warn('v0 changed an already-streamed part; cannot retract OpenAI deltas')
        }
      } else {
        if (!settled) break
        const line = step(part)
        if (line) {
          const separator = this.block === 'step' ? '\n' : this.block ? '\n\n' : ''
          this.block = 'step'
          yield { content: separator + line }
        }
      }
      if (!settled) break
      this.cursor++
      this.sent = ''
    }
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
