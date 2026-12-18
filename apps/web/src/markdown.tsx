import { Fragment, useState, type ReactNode } from 'react'
import { Overlay, UiIcon } from './common'

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  const re =
    /(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*)/g
  let last = 0
  let match: RegExpExecArray | null
  let key = 0

  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(<Fragment key={key++}>{text.slice(last, match.index)}</Fragment>)
    }
    if (match[2] && match[3]) {
      nodes.push(
        <a
          key={key++}
          href={match[3]}
          target="_blank"
          rel="noreferrer"
          className="underline text-[var(--hud-cyan)] hover:opacity-80 break-all"
        >
          {match[2]}
        </a>,
      )
    } else if (match[4]) {
      nodes.push(
        <code
          key={key++}
          className="px-1 py-0.5 rounded bg-[var(--surface-sunken)] font-mono text-[11px]"
        >
          {match[4]}
        </code>,
      )
    } else if (match[5]) {
      nodes.push(<strong key={key++}>{match[5]}</strong>)
    } else if (match[6]) {
      nodes.push(<em key={key++}>{match[6]}</em>)
    }
    last = re.lastIndex
  }
  if (last < text.length) {
    nodes.push(<Fragment key={key++}>{text.slice(last)}</Fragment>)
  }
  return nodes
}

function parseTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())
}

/**
 * Pure-React, zero-dangerouslySetInnerHTML Markdown renderer.
 * Supports headings, lists, blockquotes, fenced code blocks, tables, bold/italic/code, and http(s) links.
 */
export function MarkdownView({ content }: { content: string }) {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  let key = 0

  while (i < lines.length) {
    const line = lines[i]

    // Fenced code block
    const fence = line.match(/^```([\w.+-]*)\s*$/)
    if (fence) {
      const lang = fence[1]
      const codeLines: string[] = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      blocks.push(
        <div
          key={key++}
          className="my-1.5 rounded-md overflow-hidden border border-[var(--code-border)] bg-[var(--code-bg)] text-[var(--code-ink)]"
        >
          {lang && (
            <div className="px-2.5 py-1 text-[10px] font-mono uppercase tracking-wider text-[var(--ink-muted)] border-b border-[var(--code-border)]">
              {lang}
            </div>
          )}
          <pre className="p-2.5 overflow-x-auto text-[11px] font-mono leading-relaxed m-0">
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>,
      )
      continue
    }

    // Blank line
    if (!line.trim()) {
      i++
      continue
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push(<hr key={key++} className="my-2 border-[var(--hairline)]" />)
      i++
      continue
    }

    // Heading
    const heading = line.match(/^(#{1,4})\s+(.+)$/)
    if (heading) {
      const level = heading[1].length
      const cls =
        level === 1
          ? 'text-sm font-bold mt-2 mb-1'
          : level === 2
            ? 'text-[13px] font-bold mt-2 mb-1'
            : 'text-xs font-semibold mt-1.5 mb-0.5'
      blocks.push(
        <div key={key++} className={cls}>
          {renderInline(heading[2])}
        </div>,
      )
      i++
      continue
    }

    // Markdown Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      const headers = parseTableRow(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(parseTableRow(lines[i]))
        i++
      }
      blocks.push(
        <div key={key++} className="my-1.5 overflow-x-auto rounded border border-[var(--hairline)]">
          <table className="w-full text-[11px] border-collapse">
            <thead>
              <tr className="bg-[var(--surface-sunken)]">
                {headers.map((h, hi) => (
                  <th
                    key={hi}
                    className="text-left px-2 py-1 font-semibold border-b border-[var(--hairline)]"
                  >
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri} className="border-b border-[var(--hairline)] last:border-b-0">
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-2 py-1">
                      {renderInline(r[ci] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i++
      }
      blocks.push(
        <blockquote
          key={key++}
          className="my-1.5 pl-2.5 border-l-2 border-[var(--brand)] text-[var(--ink-secondary)]"
        >
          {quoteLines.map((ql, qi) => (
            <div key={qi}>{renderInline(ql)}</div>
          ))}
        </blockquote>,
      )
      continue
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, ''))
        i++
      }
      blocks.push(
        <ul key={key++} className="my-1 pl-4 list-disc space-y-0.5">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it)}</li>
          ))}
        </ul>,
      )
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i++
      }
      blocks.push(
        <ol key={key++} className="my-1 pl-4 list-decimal space-y-0.5">
          {items.map((it, idx) => (
            <li key={idx}>{renderInline(it)}</li>
          ))}
        </ol>,
      )
      continue
    }

    // Regular paragraph
    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i])
    ) {
      para.push(lines[i])
      i++
    }
    blocks.push(
      <p key={key++} className="my-1 leading-relaxed break-words">
        {para.map((pl, pi) => (
          <Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl)}
          </Fragment>
        ))}
      </p>,
    )
  }

  return <div className="space-y-0.5">{blocks}</div>
}

/**
 * Strictly sandboxed HTML preview iframe (NO allow-same-origin) so untrusted
 * Muse-generated HTML can render safely without touching localhost APIs.
 */
export function SandboxedHtmlPreview({
  html,
  title = 'HTML 产物预览',
  height = 240,
}: {
  html: string
  title?: string
  height?: number
}) {
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="mt-1.5 rounded-lg border border-[var(--hairline)] overflow-hidden bg-white">
      <div className="flex items-center justify-between px-2.5 py-1.5 bg-[var(--surface-sunken)] border-b border-[var(--hairline)] text-[11px]">
        <span className="inline-flex items-center gap-1 font-medium text-[var(--ink)] truncate">
          <UiIcon icon="lucide:code-2" size={12} />
          {title}
        </span>
        <button type="button" className="tiny-btn" onClick={() => setExpanded(true)}>
          <UiIcon icon="lucide:maximize-2" size={10} />
          放大预览
        </button>
      </div>
      <iframe
        title={title}
        sandbox="allow-scripts"
        srcDoc={html}
        style={{ width: '100%', height, border: 0, display: 'block', background: '#fff' }}
      />
      {expanded && (
        <Overlay title={title} subtitle="安全沙箱渲染（已隔离本地控制面权限）" close={() => setExpanded(false)} wide>
          <iframe
            title={title + ' 全屏'}
            sandbox="allow-scripts"
            srcDoc={html}
            style={{
              width: '100%',
              height: '72vh',
              border: '1px solid var(--hairline)',
              borderRadius: 8,
              background: '#fff',
            }}
          />
        </Overlay>
      )}
    </div>
  )
}
