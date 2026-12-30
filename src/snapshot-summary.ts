import { createHash } from 'node:crypto'
import { supervisorNativeEntry } from './supervisor.ts'

export const SNAPSHOT_SUMMARY_VERSION = 1
const PREVIEW_LIMIT = 240
const DEFAULT_RECENT = 50
const MAX_RECENT = 200

type Row = Readonly<Record<string, unknown>>
type Entity = Row & { id: string }
export const eventIdentityFields = ['requestId', 'id', 'resolvedRequestId'] as const
export const eventIdentityRedacted = Symbol('eventIdentityRedacted')
export type SnapshotEvent = Row & {
  seq: number; taskId?: string | null; runId?: string | null; [eventIdentityRedacted]?: true
}

/** Core.snapshot() plus optional service-owned cursor metadata, captured with the same read. */
export interface SnapshotProjectionInput extends Row {
  epoch?: string
  highWaterSeq?: number
  earliestAvailableSeq?: number
  project?: Row
  tasks: readonly Entity[]
  runs: readonly Entity[]
  events?: readonly SnapshotEvent[]
  pendingRequests?: readonly Row[]
}
export interface SnapshotSummaryOptions {
  /** A fresh epoch on each service restart/rebuild; never derive it from the project path. */
  epoch?: string
  recentEventLimit?: number
  previewLimit?: number
}

const taskFields = 'title status kind parentId priority revision profileId updatedAt createdAt sourceTaskId followRunId requested dependencies latestRunId cost'
const runFields = 'taskId attemptId title status kind parentId priority revision profileId startedAt updatedAt live reportedModel adapter sessionId cwd workdir branch base target isolation isolationSource isolationReason isolationBase commitHash resumedFrom nativeTurnId candidateSessionId inheritedSessionId formalSessionId nativeLink'
const stepFields = 'id moduleId status profileId childTaskId childRunId sourceRunId runId revision readonly readOnly startedAt updatedAt finishedAt completedAt'
const profileFields = 'id name adapter model effort permissionMode approvalsReviewer isolation revision role roleId timeoutMs maxConcurrency workdir'
const projectFields = 'id name path serviceVersion desktopVersion supervisor supervisorConflict supervisorMigrationConflict supervisorControlRevision draining defaultProfileId permissionMode concurrency pendingDrain supervisorWake drainDeadline drainTimedOut policy'
const overviewFields = 'milestones lastAcceptance quota usage bridge diagnostics'
const eventDataFields = 'id requestId resolvedRequestId nativeTeamTask nativeTeamMode inputTokens outputTokens totalTokens cachedInputTokens reasoningOutputTokens amount cost currency remaining resetAt source plugin code decision roleId phase answerable expired sessionId nativeTurnId harness previousThreadId currentThreadId at windowMs'
const longFields = ['prompt', 'acceptance', 'result', 'diff', 'error'] as const

export function redactUrlUserinfo(text: string): string {
  // Userinfo is part of the URL authority. Preserve the scheme, host and path.
  return text.replace(/(:\/\/)[^\s/\\?#<>"`]+@/g, '$1' + REDACTED + '@')
}

// === SHARED_CREDENTIAL_SCANNER_START ===
const REDACTED = '[已隐藏]'
const STORED_REDACTED = '[[已隐藏]]'
const privateKeyBlock = /-----BEGIN (?=[^-\r\n]*PRIVATE KEY)[^-\r\n]*-----[\s\S]*?(?:-----END (?=[^-\r\n]*PRIVATE KEY)[^-\r\n]*-----|(?![\s\S]))/
const credentialKey = /(?:api[_-]?key|token|password|passwd|secrets?|credentials?|private[_-]?key|authorization|cookies?|凭据)/
// Escaped JSON whitespace belongs to the separator only after a quoted key.
const assignment = new RegExp(credentialKey.source +
  /(?:\\*["'](?:(?:\s|\\+[nrt](?=[\s\\:]))*:(?:\s|\\+[nrt](?=[\s\\"'\[{]))*|\s*=\s*)|\s*[:=]\s*)/.source)
// A bare header (including a dotted field path) takes the whole line. A quoted
// JSON key has its closing quote before the colon and takes only its value.
const headerPrefix = /(?:[\w-]+\.)*(?:proxy-authorization|authorization|set-cookie|cookie|x-api-key)[ \t]*:[ \t]*/
const boundedHeaderPrefix = new RegExp(/(?<![\w.-])/.source + headerPrefix.source)
const keyAssignment = new RegExp(/(?<![\w.-])/.source + '(?!' + headerPrefix.source + ')' +
  /[\w.-]*/.source + assignment.source)
const option = /(?<!\S)--(?:api[-_]?key|[\w-]*token|password|passwd|[\w-]*secret|authorization)(?:=\s*|\s+)/
const authScheme = /\b(?:Bearer|Basic)\s+/
const authSchemeNoBasic = /\bBearer\s+/
function buildCredentialParts(includeBasic) {
  return [
    /(?<url>:\/\/)[^\s/\\?#<>"`]+@/,
    privateKeyBlock,
    new RegExp('(?<header>' + boundedHeaderPrefix.source + ')'),
    new RegExp('(?<prefix>' + keyAssignment.source +
      '|' + (includeBasic ? authScheme : authSchemeNoBasic).source + ')'),
    new RegExp('(?<option>' + option.source + ')'),
    /\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_\w{15,}|github_pat_\w{15,})/,
    /ao_sup_[0-9a-f]{64}/,
    /\b(?:AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/,
    /\[\[已隐藏\]\]/,
  ].map(pattern => pattern.source).join('|')
}
const credentialParts = buildCredentialParts(true)
const credentialPartsNoBasic = buildCredentialParts(false)
const marker = /\[\[已隐藏\]\]|\[(?:已隐藏|redacted)\]/iy
const legacyValuePrefix = '(?:' + [keyAssignment, option, authScheme, boundedHeaderPrefix].map(part=>part.source).join('|') +
  ')' + /(?:\\*["'])?/.source
const legacyValueStart = new RegExp(legacyValuePrefix + /(?=\[(?:已隐藏|redacted)\])/.source, 'i')
const markerBoundary = /[\s,;&|}`、。！？；：，）】]|(?:\\*["'])+(?=$|[\s,;&|}`\]])|[.:!?<>(){](?=$|[\s,;&|`])|$/y
const backtickCredentialStart = new RegExp(
  '(?:' + credentialKey.source + '\\s*[:=]|(?:Bearer|Basic)\\s+|--(?:api[-_]?key|[\\w-]*token|password|passwd|[\\w-]*secret|authorization)(?:=\\s*|\\s+))',
  'iy',
)
const legacyStorageBoundary = /(?:\\*["'])+(?=$|[\r\n,;&|}`\]])|[\r\n,;&|}`\]]|[.:!?](?=$|[\s,;&|`\r\n])|[。；：！？，、）\u3011]|[ \t]+(?:$|[\r\n,;&|}\]])|$/y
const legacyClosingAfter = /[\s,.;:!?&|)`\]}\u3001\u3002\uFF01\uFF1F\uFF1B\uFF1A\uFF0C\uFF09\u3011]/
const legacyWordChar = /[A-Za-z0-9]/
const privateKeyValue = new RegExp(privateKeyBlock.source, 'iy')
const privateKeyOpen = /(?<pem>-----BEGIN (?=[^-\r\n]*PRIVATE KEY)[^-\r\n]*-----)/
const headerScheme = /(?:Bearer|Basic)[ \t]+/iy
const headerEnd = /[ \t]*(?=[\r\n]|$)/y
const headerPathEnd = /[ \t]*(?=[\r\n]|$|,[ \t]*\\*"[\w.-]+\\*"[ \t]*:)/y

function trailingOnes(n) {
  let count = 0
  while ((n & 1) === 1) {
    count++
    n >>>= 1
  }
  return count
}

function trailingZeros(n) {
  let count = 0
  while (n > 0 && (n & 1) === 0) {
    count++
    n >>>= 1
  }
  return count
}

function isCommandBeforeBacktick(linePrefix) {
  if (!/\S/.test(linePrefix)) return false
  if (/^(?:[ \t]*`[^`\r\n]+`)+[ \t]*$/.test(linePrefix)) return false
  if (/^[ \t]*(?:(?:[-*+>]|#{1,6}|\d+[.)])[ \t]+)+$/.test(linePrefix)) return false
  if (/^[ \t]*(?:(?:[-*+>]|\d+[.)])[ \t]+)?[A-Za-z\u4e00-\u9fff][\w\u4e00-\u9fff-]*[:：]/.test(linePrefix)) return false
  return true
}

export function isQuotedLegacyMarker(text, start, end) {
  let left = start
  while (left < end && text[left] === '\\') left++
  if (left >= end || (text[left] !== '"' && text[left] !== "'" && text[left] !== '`')) return false
  const quote = text[left++]
  if (end - 1 <= left || text[end - 1] !== quote) return false
  let right = end - 1
  while (right > left && text[right - 1] === '\\') right--
  const inner = text.slice(left, right)
  return inner === REDACTED || inner.toLowerCase() === '[redacted]'
}

// Build quote pairs before treating any quote as a leftover closing boundary.
// Keep this scanner in sync with desktop/views/workbench-view.js.
function legacyQuoteScanner(text) {
  const quotes = []
  const balances = new Map()
  let indexed = false
  let first = 0
  return (start, stack) => {
    if (start >= text.length) return -1
    if (!indexed) {
      indexed = true
      const markers = new RegExp(legacyValuePrefix + '(?:' + marker.source + ')', 'gi')
      let nextMarker = markers.exec(text)
      let lastMarker = -1
      for (let cursor = 0; cursor < text.length;) {
        const start = cursor
        while (text[cursor] === '\\') cursor++
        const kind = text[cursor++]
        const slashes = cursor - start - 1
        if (kind === '"' || (kind === "'" && (slashes > 0 ||
          !legacyWordChar.test(text[start - 1] ?? '') || !legacyWordChar.test(text[cursor] ?? '')))) {
          while (nextMarker && nextMarker.index < start) {
            lastMarker = nextMarker.index + nextMarker[0].length
            nextMarker = markers.exec(text)
          }
          const standalone = slashes % 2 === 1 && /[ \t]/.test(text[start - 1])
            && (cursor === text.length || /[ \t]/.test(text[cursor]))
          quotes.push({ start, end: cursor, kind, slashes, depth: trailingOnes(slashes), lastMarker, standalone })
        }
      }
    }
    // Calls advance with the credential token stream. Each distinct enclosing
    // depth needs one reverse pass, bounded by the bits in a backslash run.
    while (first < quotes.length && quotes[first].start < start) first++
    if (first === quotes.length) return -1
    const top = stack.length ? stack[stack.length - 1] : -1
    let balance = balances.get(top)
    if (!balance) {
      const tails = new Int32Array(quotes.length + 1)
      const firstUnpaired = new Int32Array(quotes.length + 1)
      const doubles = []
      const singles = new Map()
      for (let i = quotes.length - 1; i >= first; i--) {
        const { start, end, kind, slashes, depth, lastMarker } = quotes[i]
        if (kind === '"' && depth <= top) {
          // An enclosing JSON quote bounds the recovery region.
          doubles.length = 0
          singles.clear()
          continue
        }
        let partner
        if (kind === '"') {
          partner = doubles[depth]
          doubles.length = depth + 1
          doubles[depth] = i
        } else {
          const escape = slashes === 0 || trailingZeros(slashes) > top + 1 ? 0 : slashes
          partner = singles.get(escape)
          singles.set(escape, i)
        }
        const next = quotes[i + 1]
        const atBoundary = end === text.length || legacyClosingAfter.test(text[end])
          || (next?.start === end && next.kind === '"' && next.depth <= top)
        let after = end
        while (text[after] === ' ' || text[after] === '\t') after++
        const separator = atBoundary && /[,;}&|\r\n]/.test(text[after] ?? '')
        const following = partner === undefined ? undefined : quotes[partner]
        const attached = !/[\s=:,;{|&(\[]/.test(text[start - 1] ?? '')
        // A separator after an attached closing quote can introduce another
        // credential fragment or a quoted argument on its own.
        const separate = following && separator && following.start > after && attached
        // A standalone escaped quote cannot close an attached fragment as a pair.
        if (partner !== undefined && !separate && !following?.standalone && !quotes[i].standalone) {
          tails[i] = tails[partner + 1]
          firstUnpaired[i] = firstUnpaired[partner + 1]
        } else {
          firstUnpaired[i] = i + 1
          const later = tails[i + 1]
          const nextFragment = (quotes[firstUnpaired[i + 1] - 1]?.lastMarker ?? -1) > lastMarker
          // A quote with no closing boundary makes the rest of the field sensitive.
          tails[i] = separator && nextFragment ? i + 1 : later || (atBoundary ? i + 1 : -(i + 1))
        }
      }
      balance = { tails, firstUnpaired }
      balances.set(top, balance)
    }
    const tail = balance.tails[first]
    const unpaired = quotes[balance.firstUnpaired[first] - 1]
    if (unpaired && unpaired.lastMarker > start) return -1
    return tail < 0 ? text.length : tail ? quotes[tail - 1].end : -1
  }
}

function backtickEscapes(text, at) {
  let start = at
  while (text[start - 1] === '`') start--
  return (at - start) % 2 === 1
}

const englishApostropheSuffix = /(?:s|t|d|m|ll|re|ve)(?![A-Za-z0-9_=:-])/iy

function hasEnglishApostropheSuffix(text, at) {
  englishApostropheSuffix.lastIndex = at + 1
  return /[A-Za-z]/.test(text[at - 1] ?? '') && englishApostropheSuffix.test(text)
}

function closesQuote(text, at, quote, start = -1) {
  if (text[at] !== quote) return false
  if (quote === '"') return !backtickEscapes(text, at)
  if (quote === "'") {
    let open = start
    if (open >= 0) {
      while (open < at && text[open] === '\\') open++
      if (open !== start) return true
    }
    let runStart = at
    while (runStart > open + 1 && text[runStart - 1] === "'") runStart--
    return (at - runStart) % 2 === 0
  }
  return true
}

function quotedValueEnd(text, start, enclosingDepth = 0) {
  let slashes = 0
  while (start + slashes < text.length && text[start + slashes] === '\\') slashes++
  const quotePos = start + slashes
  const quote = text[quotePos]
  if (quote !== '"' && quote !== "'" && quote !== '`') return start
  if (quote === '`' && (slashes > 0 || text[quotePos + 1] === '`')) return start
  const jsonDepth = ((slashes + 1) & slashes) === 0 ? trailingOnes(slashes) : -1
  const singleDepth = (quote === "'" || quote === '`') && slashes === 0 ? enclosingDepth : -1
  let cursor = quotePos + 1
  while (cursor < text.length) {
    if (/[\r\n]/.test(text[cursor])) {
      cursor = newlineEnd(text, cursor)
      guardedVerdict.lastIndex = cursor
      if (guardedVerdict.test(text)) cursor = sourceLineEnd(text, cursor)
    } else if (text[cursor] === '\\') {
      let run = 0
      while (cursor + run < text.length && text[cursor + run] === '\\') run++
      const nextPos = cursor + run
      if (nextPos < text.length && text[nextPos] === quote) {
        if (singleDepth >= 0) {
          if (trailingZeros(run) > singleDepth) return nextPos + 1
        } else if (jsonDepth >= 0) {
          const depth = trailingOnes(run)
          if (depth === jsonDepth) return nextPos + 1
          if (depth < jsonDepth) return text.length
        } else {
          if (run === slashes) return nextPos + 1
          if (run < slashes) return text.length
        }
        cursor = nextPos + 1
      } else if (singleDepth > 0 && nextPos < text.length && text[nextPos] === '"') {
        if (trailingOnes(run) < singleDepth) return text.length
        cursor = nextPos + 1
      } else {
        cursor = nextPos
      }
    } else if (text[cursor] === quote) {
      if (slashes === 0 && quote === "'" && text[cursor + 1] === "'") {
        cursor += 2
        continue
      }
      if (slashes === 0 && (quote === '"' && backtickEscapes(text, cursor) ||
          quote === "'" && hasEnglishApostropheSuffix(text, cursor))) {
        cursor++
        continue
      }
      if (slashes === 0) return cursor + 1
      // An unescaped quote inside an escaped-quote string means the inner string was unclosed.
      return text.length
    } else if (singleDepth > 0 && text[cursor] === '"') {
      // An enclosing JSON string closed before the inner single-quoted credential closed.
      return text.length
    } else {
      cursor++
    }
  }
  return text.length
}

// Array values can span lines and contain brackets inside quoted elements.
function arrayValueEnd(text, start, enclosingDepth) {
  let depth = 1
  for (let cursor = start + 1; cursor < text.length;) {
    let quotePos = cursor
    while (text[quotePos] === '\\') quotePos++
    const ch = text[quotePos]
    if (ch === '"' || ch === "'" || ch === '`') {
      if (ch === '"' && trailingOnes(quotePos - cursor) < enclosingDepth) return text.length
      const end = quotedValueEnd(text, cursor, enclosingDepth)
      if (end <= cursor) return text.length
      cursor = end
    } else {
      if ((ch === '[' || ch === ']') && quotePos !== cursor) return text.length
      if (ch === '[' && ++depth > 8192) return text.length
      if (ch === ']' && --depth === 0) return quotePos + 1
      cursor = quotePos + 1
    }
  }
  return text.length
}

// Keep in sync with the desktop timeline scanner. Openers must start in the
// discarded header text, but their separators and values can span lines.
function extendHeaderValue(text, start, end, stack, includeBasic) {
  if (start === end || end === text.length) return end
  const openers = new RegExp([privateKeyOpen, boundedHeaderPrefix, keyAssignment, option,
    includeBasic ? authScheme : authSchemeNoBasic].map(part => part.source).join('|'), 'gi')
  const depths = stack.map(depth => ({ kind: '"', depth }))
  let cursor = start
  openers.lastIndex = start
  for (let open; (open = openers.exec(text)) && open.index < end; ) {
    const value = openers.lastIndex
    advanceHosts(text, cursor, value, depths)
    const enclosingDepth = depths.length ? depths.at(-1).depth + 1 : 0
    let structureStart = value
    // A separator at the very end of the discarded line can introduce a
    // value on the next line.
    if (value === end) while (structureStart < text.length && /\s/.test(text[structureStart])) structureStart++
    let structureEnd
    privateKeyValue.lastIndex = open.groups.pem ? open.index : structureStart
    if (privateKeyValue.test(text)) {
      structureEnd = privateKeyValue.lastIndex
    } else if (open.groups.pem) {
      structureEnd = value
    } else if (text[structureStart] === '[') {
      structureEnd = arrayValueEnd(text, structureStart, enclosingDepth)
    } else {
      const quoteEnd = quotedValueEnd(text, structureStart, enclosingDepth)
      if (quoteEnd === structureStart && value > end) return end
      structureEnd = quoteEnd > structureStart ? quoteEnd : value
    }
    if (structureEnd > end) return structureEnd

    cursor = structureEnd
    openers.lastIndex = structureEnd
  }
  return end
}

// InputKind describes the source and OutputKind selects the marker representation.
// A diagnostic window is a view over the same source offsets as a document.
const InputKind = Object.freeze({ field: 'field', review: 'review', leaf: 'leaf', timeline: 'timeline' })
const OutputKind = Object.freeze({ display: 'display', storage: 'storage' })
const lineBreak = /\r\n?|\n/
const verdictStart = /^[ \t]*AO_VERDICT[ \t]+(?=\{)/m
const guardedVerdict = /[ \t]*AO_VERDICT[ \t]+(?=\{)/y
const escapedUserinfo = /(?<escapedUrl>\b[a-z][a-z0-9+.-]*(?::|\\u003a)(?:\\\/|\\u002f|\/){2})(?:[^/?#\s"<>\\]|\\u(?!002f|003f|0023|0022|0020|0009|000a|000d|0040)[0-9a-f]{4})+(?:@|\\u0040)/
const diagnosticHeader = new RegExp('(?<shellHeader>(?<!\\\\)\\\\*["\'])' + boundedHeaderPrefix.source)
const punctuationTail = /^[。；：！？，、）】][^\r\n`"']+(?=\r|\n|$)/
const clippedMarkerTail = /[ \t,;}]+[^ \t,;}\r\n]/y

function sourceLineEnd(text, start) {
  let end = start
  while (end < text.length && text[end] !== '\r' && text[end] !== '\n') end++
  return end
}

function newlineEnd(text, start) {
  return start + (text.startsWith('\r\n', start) ? 2 : 1)
}

function createCredentialState() {
  return { hosts: [], code: null, secret: null, headerPending: false, blocked: false, lineStart: 0, checkpoint: 0 }
}

function advanceHosts(text, from, to, hosts, state = null) {
  for (let cursor = from; cursor < to;) {
    const start = cursor
    while (text[cursor] === '\\') cursor++
    const slashes = cursor - start
    const ch = text[cursor++]
    const top = hosts.at(-1)
    if (ch === '\r' || ch === '\n') {
      cursor = newlineEnd(text, cursor - 1)
      if (state) {
        state.lineStart = cursor
        if (cursor < text.length && !top && !state.code && !state.secret && !state.headerPending && !state.blocked) {
          state.checkpoint = cursor
        }
      }
    } else if (ch === '`' && state && !slashes) {
      while (text[cursor] === '`') cursor++
      const fence = cursor - start
      if (state.code?.fence === fence) {
        state.code = null
      } else if (!state.code) {
        const before = text[start - 1]
        const next = text[cursor]
        const command = isCommandBeforeBacktick(text.slice(state.lineStart, start))
        backtickCredentialStart.lastIndex = start + 1
        const escape = fence === 1 && command && next && !backtickCredentialStart.test(text)
        if (fence >= 3 || ((!before || /[\s"'([{>:：，。]/.test(before)) && next && /\S/.test(next) && !escape)) {
          state.code = { fence, start, lineStart: state.lineStart, command, owner: top }
        }
      }
    } else if (ch === '"' || ch === "'") {
      if (!slashes && backtickEscapes(text, start) && (!state?.code || (ch === '"' && top?.kind === '"'))) continue
      const depth = trailingOnes(slashes)
      const width = ((slashes + 1) & slashes) === 0
      const wordBefore = legacyWordChar.test(text[start - 1] ?? '')
      const isEnglishApostrophe = ch === "'" && !slashes && hasEnglishApostropheSuffix(text, start)
      if (ch === "'" && !slashes) {
        if (top?.kind === "'" && text[cursor] === "'") {
          cursor++
          continue
        }
        if (top?.kind === "'" && !top.apostrophe && hasEnglishApostropheSuffix(text, start)) continue
        if (top?.kind === "'" && top.apostrophe) {
          hosts[hosts.length - 1] = { kind: "'", depth, start, lineStart: state?.lineStart ?? 0, apostrophe: isEnglishApostrophe }
          continue
        }
      }
      if (top?.kind === ch && top.depth === depth && (ch === '"' || width)) {
        hosts.pop()
        if (state?.code?.owner === top) state.code = null
      } else if (width && (!top || top.apostrophe || top.kind === '{' || top.kind === '[' || depth > top.depth) &&
          (ch !== "'" || !top || top.kind !== '"' || !wordBefore)) {
        hosts.push({ kind: ch, depth, start, lineStart: state?.lineStart ?? 0, apostrophe: isEnglishApostrophe })
      }
    } else if (state && !slashes && (!top || top.apostrophe || top.kind === '{' || top.kind === '[')) {
      if ((ch === '{' && /["'\s}]/.test(text[cursor] ?? ' ')) ||
          (ch === '[' && /["'{\[\s\d\]]/.test(text[cursor] ?? ' '))) hosts.push({ kind: ch, start })
      if ((ch === '}' && top?.kind === '{') || (ch === ']' && top?.kind === '[')) hosts.pop()
    }
  }
}

// The lexical frame that owns a value can survive arbitrary physical newlines.
// A same-line value may resume at its delimiter. A cross-line quote must close.
function enclosingQuote(hosts, lineStart) {
  const quotes = hosts.filter(host => host.kind === '"' || host.kind === "'")
  const real = quotes.filter(host => !host.apostrophe)
  const pool = real.length ? real : quotes
  return pool.find(host => host.lineStart < lineStart) ?? pool[0]
}

function closingQuoteStart(text, end) {
  let start = end - 1
  while (text[start - 1] === '\\') start--
  return start
}

function shellHeaderEnd(text, start, opening) {
  const quote = opening.at(-1)
  const openingSlashes = opening.length - 1
  const slashes = openingSlashes % 2 ? openingSlashes : 0
  let escapedQuote = false
  let ticks = 0
  for (let cursor = start; cursor < text.length;) {
    if (/[\r\n]/.test(text[cursor])) {
      cursor = newlineEnd(text, cursor)
      guardedVerdict.lastIndex = cursor
      if (guardedVerdict.test(text)) cursor = sourceLineEnd(text, cursor)
      escapedQuote = false
      ticks = 0
      continue
    }
    const at = cursor
    while (text[cursor] === '\\') cursor++
    const run = cursor - at
    const ch = text[cursor++]
    if (ch === '`' && !run) { ticks++; continue }
    if (ch === quote) {
      const closeRun = slashes === 0 && run % 2 === 0 ? 0 : run
      const tickEscaped = ticks % 2 && quote === '"' && run === slashes
      if (closeRun > slashes || tickEscaped) {
        escapedQuote = true
        ticks = 0
        continue
      } else if (closeRun === slashes) {
        if (escapedQuote) return text.length
        if (text.startsWith('\\'.repeat(slashes) + quote, cursor)) {
          cursor += slashes + 1
          ticks = 0
          continue
        }
        return cursor
      } else {
        return text.length
      }
    }
    escapedQuote = false
    ticks = 0
  }
  return text.length
}

function credentialSpan(text, start, state, tokenStart, policy, existing) {
  const code = state.code
  let continuation = false
  let crossedLine = false
  for (let cursor = existing ? start + existing.length : start; cursor < text.length;) {
    if (continuation) {
      guardedVerdict.lastIndex = cursor
      if (guardedVerdict.test(text)) return { end: text.length, reason: 'blocked' }
      if (/[\r\n]/.test(text[cursor])) {
        cursor = newlineEnd(text, cursor)
        continue
      }
      continuation = false
    }
    const ch = text[cursor]
    if (ch === '\\') {
      while (text[cursor] === '\\') cursor++
      if (cursor < text.length && !/[\r\n]/.test(text[cursor])) cursor++
    } else if (ch === '`') {
      let next = cursor + 1
      while (text[next] === '`') next++
      const run = next - cursor
      if (run === code?.fence) {
        const after = text.slice(next, sourceLineEnd(text, next))
        const continuation = /^[ \t][^\s,;&|}]+/.test(after)
        const adjacent = code.start + code.fence === tokenStart
        const argument = !adjacent && /^[ \t][^\s,;&|}]+[ \t]+\S/.test(after)
        const commandLine = /[\r\n]/.test(text[next] ?? '') &&
          !/^[,;&|}]/.test(text[newlineEnd(text, next)] ?? '')
        if (existing && code.command && commandLine) return { end: text.length, reason: 'blocked' }
        if (run > 1 || (!/^\S\S/.test(after) && !argument && !(code.command && (continuation || commandLine)))) {
          const ambiguousMarker = existing && continuation &&
            (policy.input === InputKind.review || policy.input === InputKind.leaf || policy.writing || policy.cropped)
          // A stored marker with a verified paired fence can preserve an ordinary suffix.
          if (ambiguousMarker && existing !== STORED_REDACTED) return { end: text.length, reason: 'blocked' }
          return { end: cursor, reason: 'closed', fenceEnd: next }
        }
        if (run === 1 && !code.command && !code.owner && code.start + 1 === tokenStart && punctuationTail.test(after)) {
          return { end: sourceLineEnd(text, next), reason: 'closed', fenceEnd: next, keepFence: true }
        }
        // The same tick can be an escape. In command context consume that
        // continuation as part of the value. Otherwise the fence is unresolved.
        state.code = null
        if (!code.command && (!argument || code.lineStart !== state.lineStart)) return { end: text.length, reason: 'blocked' }
      }
      cursor = next
      if (run % 2) {
        if (cursor >= text.length) return { end: cursor, reason: 'blocked' }
        continuation = /[\r\n]/.test(text[cursor])
        crossedLine ||= continuation
        cursor = continuation ? newlineEnd(text, cursor) : cursor + 1
      }
    } else if (ch === '&' && (!policy.maskSingleAmp || text[cursor + 1] === '&')) {
      return { end: cursor, reason: 'delimiter', crossedLine }
    } else if (/[\s,;|}]/.test(ch)) {
      if (state.code?.fence <= 2 && (existing || code.start + code.fence === tokenStart)) {
        if (existing && /[\r\n]/.test(ch)) return { end: text.length, reason: 'blocked' }
        cursor++
        continue
      }
      return { end: cursor, reason: /[\r\n]/.test(ch) ? 'line' : 'delimiter', crossedLine }
    } else {
      cursor++
    }
  }
  return { end: text.length, reason: state.code?.fence === 1 ? 'blocked' : 'delimiter' }
}

function mapVerdictFields(value, policy) {
  if (typeof value === 'string') {
    return scanCredentials(value, { ...policy, input: InputKind.leaf, retainBasic: true, transport: policy.diagnostic, window: null }).text
  }
  if (Array.isArray(value)) return value.map(item => mapVerdictFields(item, policy))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [mapVerdictFields(key, policy), mapVerdictFields(item, policy)]))
  }
  return value
}

function scanCredentials(text, policy) {
  const { input, output, includeBasic = true, cropped = false, diagnostic = false, window = null } = policy
  const replacement = output === OutputKind.storage ? STORED_REDACTED : REDACTED
  const writing = output === OutputKind.storage
  const document = input !== InputKind.leaf
  const pattern = includeBasic ? credentialParts : credentialPartsNoBasic
  const tokens = new RegExp([
    document ? '(?<verdict>' + verdictStart.source + ')' : '',
    input === InputKind.review ? /(?<bareObject>^[ \t]*\{)(?=[ \t]*")/.source : '',
    diagnostic ? diagnosticHeader.source : '', escapedUserinfo.source, pattern,
  ].filter(Boolean).join('|'), 'gim')
  const legacyQuoteEnd = legacyQuoteScanner(text)
  const state = createCredentialState()
  const parts = []
  const candidates = []
  let copied = 0
  let lexed = 0
  const emit = (from, to, safe) => {
    if (window) window(parts, text, from, to, safe)
    else parts.push(safe ?? text.slice(from, to))
  }
  for (let token; (token = tokens.exec(text));) {
    const start = token.index
    const at = tokens.lastIndex
    const { url, escapedUrl, header, prefix, option: commandOption, verdict, bareObject, shellHeader } = token.groups
    advanceHosts(text, lexed, start, state.hosts, state)
    if (verdict || bareObject) {
      if (state.hosts.some(host => host.kind !== "'") || state.code || state.secret || state.headerPending || state.blocked) {
        lexed = start
        continue
      }
      const end = sourceLineEnd(text, at)
      let value
      const jsonStart = verdict ? at : start
      try { value = JSON.parse(text.slice(jsonStart, end)) } catch { /* It remains ordinary text. */ }
      if (value && typeof value === 'object' && !Array.isArray(value) && (verdict || Array.isArray(value.evidence))) {
        const safe = mapVerdictFields(value, policy)
        emit(copied, start)
        emit(start, end, (verdict ? 'AO_VERDICT ' : '') + JSON.stringify(safe))
        candidates.push({ jsonStart, end, formal: Boolean(verdict), valid: true })
        copied = lexed = tokens.lastIndex = end
      } else {
        if (verdict) candidates.push({ jsonStart, end, formal: true, valid: false })
        lexed = start
      }
      continue
    }
    if (shellHeader) {
      const end = shellHeaderEnd(text, at, shellHeader)
      const newline = lineBreak.exec(text.slice(at, end))?.[0]
      if (newline || window || /[\r\n]/.test(text[end] ?? '')) {
        emit(copied, start)
        emit(start, end, replacement + (newline && end < text.length && !/[\r\n]/.test(text[end]) ? newline : ''))
        copied = lexed = tokens.lastIndex = end
        if (newline) state.lineStart = end
        continue
      }
      // Single-line document headers retain the common field representation.
      tokens.lastIndex = start + shellHeader.length
      lexed = start
      continue
    }
    if (!(header || prefix || commandOption)) {
      const allQuoteHosts = state.hosts.filter(h => h.kind === '"' || h.kind === "'")
      const lineEnd = sourceLineEnd(text, at)
      let winner = null
      let winnerEnd = -1
      let winnerProven = false
      for (const h of allQuoteHosts) {
        const hEnd = quotedValueEnd(text, h.start, h.depth)
        const hProvenClose = hEnd > h.start && closesQuote(text, hEnd - 1, h.kind, h.start)
        if (h.lineStart < state.lineStart || hEnd > lineEnd || !hProvenClose) {
          if (!winner || hEnd > winnerEnd || (hEnd === winnerEnd && !hProvenClose && winnerProven)) {
            winner = h
            winnerEnd = hEnd
            winnerProven = hProvenClose
          }
        }
      }
      const masked = url || escapedUrl ? (url ?? escapedUrl) + replacement + '@' : replacement
      if (winner) {
        const end = winnerProven ? winnerEnd : text.length
        const closer = winnerProven ? text.slice(closingQuoteStart(text, winnerEnd), winnerEnd) : ''
        emit(copied, start)
        emit(start, end, masked + closer)
        if (winnerProven) state.hosts.length = state.hosts.indexOf(winner)
        else state.blocked = true
        const crossed = text.lastIndexOf('\n', end - 1)
        if (end > start && crossed >= start) state.lineStart = crossed + 1
        copied = lexed = tokens.lastIndex = end
        continue
      }
      emit(copied, start)
      emit(start, at, masked)
      copied = lexed = at
      continue
    }
    state.secret = { kind: 'prefix' }
    advanceHosts(text, start, at, state.hosts, state)
    const code = state.code
    const owner = enclosingQuote(state.hosts, state.lineStart)
    const stack = state.hosts.filter(host => host.kind === '"').map(host => host.depth)
    const depth = stack.length ? stack.at(-1) + 1 : 0
    headerScheme.lastIndex = at
    const scheme = header && /authorization/i.test(header) ? headerScheme.exec(text)?.[0] : undefined
    const markerStart = at + (scheme?.length ?? 0)
    marker.lastIndex = markerStart
    const existing = marker.exec(text)?.[0]
    const markerEnd = markerStart + (existing?.length ?? 0)
    const bareLineEnd = header ? sourceLineEnd(text, at) : at
    const headerHost = header && state.hosts.findLast(host => host.kind === '"' || host.kind === "'")
    const headerClose = headerHost && (existing || headerHost !== owner) ? quotedValueEnd(text, headerHost.start, headerHost.depth) : 0
    const closedHeaderMarker = existing && headerClose > markerEnd && headerClose <= bareLineEnd && bareLineEnd < text.length &&
      closingQuoteStart(text, headerClose) === markerEnd && /^[ \t]*$/.test(text.slice(headerClose, bareLineEnd))
    const boundary = header ? (header.includes('.') ? headerPathEnd : headerEnd) : markerBoundary
    boundary.lastIndex = markerEnd
    const markerClosed = existing && boundary.test(text)
    const closedOwnerMarker = !header && owner && !owner.apostrophe && existing && markerClosed && !code && (() => {
      const ownerClose = quotedValueEnd(text, owner.start, owner.depth)
      if (!(ownerClose > markerEnd && closingQuoteStart(text, ownerClose) === markerEnd &&
        closesQuote(text, ownerClose - 1, owner.kind, owner.start))) return false
      return state.hosts.every(h => {
        if (h === owner || (h.kind !== '"' && h.kind !== "'")) return true
        const hEnd = quotedValueEnd(text, h.start, h.depth)
        return hEnd <= ownerClose && hEnd > h.start && closesQuote(text, hEnd - 1, h.kind, h.start)
      })
    })()
    const outerHost = state.hosts.find(h => h.kind === '"' || h.kind === "'")
    const closedApostropheOuterClose = !header && outerHost?.kind === "'" && outerHost.apostrophe && existing && markerClosed && !code ? (() => {
      const outerClose = quotedValueEnd(text, outerHost.start, outerHost.depth)
      return outerClose > markerEnd && closingQuoteStart(text, outerClose) === markerEnd &&
        closesQuote(text, outerClose - 1, outerHost.kind, outerHost.start) ? outerClose : 0
    })() : 0
    let structureStart = header && bareLineEnd === at ? at : markerStart
    state.headerPending = Boolean(header && bareLineEnd === at)
    if (state.headerPending) while (structureStart < text.length && /\s/.test(text[structureStart])) structureStart++
    const structure = valueStructure(text, structureStart, depth, !existing)
    let span = { end: at, reason: 'delimiter' }
    let keepScheme = false
    state.secret = span
    if (header) {
      if (state.headerPending) {
        if (structure) span = structure
      } else if (markerClosed || closedHeaderMarker) {
        const legacyEnd = closedHeaderMarker ? -1 : legacyQuoteEnd(markerEnd, stack)
        keepScheme = Boolean(scheme && legacyEnd < 0)
        span = { end: Math.max(markerEnd, legacyEnd), reason: 'line' }
      } else {
        const extended = structure?.end ?? extendHeaderValue(text, at, bareLineEnd, stack, includeBasic)
        const dottedSuffix = header.includes('.') && structure && text[extended] === ','
        const nestedContinuation = !structure && extended > bareLineEnd
        const end = dottedSuffix || nestedContinuation ? extended : sourceLineEnd(text, extended)
        span = { end, reason: structure?.reason ?? 'line' }
        if (nestedContinuation && headerHost?.lineStart === state.lineStart) {
          const close = headerClose || quotedValueEnd(text, headerHost.start, headerHost.depth)
          if (close <= bareLineEnd) {
            span = { ...span, closer: text.slice(closingQuoteStart(text, close), close), closedOwner: headerHost }
          }
        }
        keepScheme = Boolean(policy.retainBasic && /^Basic\b/i.test(scheme ?? '') && !structure &&
          /^[A-Za-z0-9._~+/-]+=*[ \t]*$/.test(text.slice(markerStart, end)))
      }
    } else if (structure) {
      const legacyEnd = structure.quoted ? legacyQuoteEnd(structure.end, stack) : -1
      span = legacyEnd >= 0 ? { end: legacyEnd, reason: 'closed' } : structure
      if (legacyEnd < 0 && isQuotedLegacyMarker(text, at, structure.end)) {
        legacyStorageBoundary.lastIndex = structure.end
        if (!legacyStorageBoundary.test(text)) span = { end: text.length, reason: 'blocked' }
      }
    } else {
      span = markerClosed && !code ? { end: markerEnd, reason: 'delimiter' }
        : credentialSpan(text, at, state, start, { input, writing, cropped, maskSingleAmp: !commandOption && policy.maskSingleAmp }, existing)
      let legacyEnd = legacyQuoteEnd(span.end, stack)
      if (existing && legacyEnd < 0) legacyEnd = legacyQuoteEnd(markerEnd, stack)
      if (span.reason !== 'blocked' && legacyEnd >= span.end && legacyEnd >= 0) span = { end: legacyEnd, reason: 'closed' }
      if (existing && existing !== STORED_REDACTED && input === InputKind.review && !code && !owner &&
          legacyEnd > markerEnd && /["'`]\s*$/.test(text.slice(markerEnd, sourceLineEnd(text, markerEnd)))) {
        span = { end: text.length, reason: 'blocked' }
      }
      if (markerClosed && existing !== STORED_REDACTED && !span.fenceEnd && span.reason !== 'blocked' && legacyEnd < 0 && !closedOwnerMarker && !closedApostropheOuterClose) {
        if (input === InputKind.review && !owner && !state.code) {
          // A standalone pre-masked document value has a physical line boundary.
          // Its ambiguous same-line suffix is still part of the masked value.
          const lineEnd = sourceLineEnd(text, markerEnd)
          if (markerEnd === lineEnd || !/[`"']/.test(text.slice(markerEnd, lineEnd))) span = { end: lineEnd, reason: 'line' }
        } else if (writing || cropped || input === InputKind.leaf) {
          span = { end: text.length, reason: 'blocked' }
        }
      }
    }
    clippedMarkerTail.lastIndex = markerEnd
    if (cropped && markerClosed && span.end === markerEnd && clippedMarkerTail.test(text)) {
      span = { end: text.length, reason: 'blocked' }
    }
    const nestedJsonValue = structure?.reason === 'closed' && /["'][ \t\r\n]*:[\s]*$/.test(token[0])
    if (closedApostropheOuterClose && !span.closedOwner && !closedHeaderMarker && span.end > at && span.end <= closedApostropheOuterClose && span.reason !== 'blocked') {
      span = { end: closedApostropheOuterClose, reason: 'closed', closer: text.slice(closingQuoteStart(text, closedApostropheOuterClose), closedApostropheOuterClose), closedOwner: outerHost }
    } else if (owner && !span.closedOwner && !closedHeaderMarker && span.end > at && span.reason !== 'blocked') {
      const allQuoteHosts = state.hosts.filter(h => h.kind === '"' || h.kind === "'")
      const quoteHosts = nestedJsonValue ? allQuoteHosts.filter(h => h.kind === "'") : allQuoteHosts
      const lineEnd = sourceLineEnd(text, at)
      let winner = null
      let winnerEnd = -1
      let winnerProven = false
      for (const h of quoteHosts) {
        const hEnd = quotedValueEnd(text, h.start, h.depth)
        const hProvenClose = hEnd > h.start && closesQuote(text, hEnd - 1, h.kind, h.start)
        const hConsumedCloser = !header && (h.kind === "'" || h.kind === '"') && hEnd === span.end && hProvenClose
        const hConsumedPsCloser = h.kind === '"' && h.depth === 0 && hEnd === span.end && text[hEnd - 2] === '`'
        const hExtendsNested = quoteHosts.length > 1 && h.kind === "'" && (hEnd > span.end || !hProvenClose)
        const hUnclosedSameLine = !hProvenClose && !span.fenceEnd && span.end < hEnd
        const hActive = h.lineStart < state.lineStart || (hEnd > lineEnd && span.end < hEnd) ||
          hUnclosedSameLine || hConsumedCloser || hConsumedPsCloser || hExtendsNested
        if (hActive && (!winner || hEnd > winnerEnd || (hEnd === winnerEnd && !hProvenClose && winnerProven))) {
          winner = h
          winnerEnd = hEnd
          winnerProven = hProvenClose
        }
      }
      if (winner) {
        // Preserve a real enclosing closer so the next pass has the same boundary.
        if (winnerProven) {
          span = { end: winnerEnd, reason: 'closed', closer: text.slice(closingQuoteStart(text, winnerEnd), winnerEnd), closedOwner: winner }
        } else span = { end: text.length, reason: 'blocked' }
      }
    }
    state.headerPending = state.headerPending && !structure && structureStart === text.length
    state.secret = null
    state.blocked = span.reason === 'blocked'
    const end = span.end
    const commandEscape = diagnostic && span.crossedLine && code?.command && code.start + code.fence === start
    if (commandEscape) {
      // The opening tick belonged to a PowerShell escape. Its raw spelling
      // would look like a fresh unclosed fence when the diagnostic is re-read.
      emit(copied, code.start)
    } else {
      emit(copied, at)
      if (keepScheme) emit(at, markerStart)
    }
    if (end > at) {
      const separator = window && span.crossedLine && !/[\r\n]/.test(text[end] ?? '') ? '\n' : ''
      marker.lastIndex = at + 1
      const pairedTick = structure?.quoted && span.reason === 'closed' && structure.end === end &&
        text[at] === '`' && text[end - 1] === '`' &&
        (policy.retainBasic && /^Basic\s/i.test(token[0]) || marker.test(text) && marker.lastIndex === end - 1)
      // For an ACP verdict leaf, retain proof of a verified value boundary if
      // the next pass would otherwise see only an old, ambiguous single marker.
      const verifiedTransport = policy.transport && !header && !code && !owner && !pairedTick &&
        (existing === STORED_REDACTED || !existing && end < text.length && span.reason !== 'blocked')
      const displayMarker = input === InputKind.timeline && existing && span.end === markerEnd && markerClosed &&
        !cropped && existing !== STORED_REDACTED ? existing : verifiedTransport ? STORED_REDACTED : replacement
      const masked = pairedTick ? '`' + displayMarker + '`' : displayMarker
      emit(commandEscape ? code.start : at, end, masked + (span.keepFence ? '`' : '') + (span.closer ?? '') + separator)
    }
    if (span.closedOwner) state.hosts.length = state.hosts.indexOf(span.closedOwner)
    if (span.keepFence) state.code = null
    if (header && end > bareLineEnd && end < text.length && !(header.includes('.') && text[end] === ',') &&
        /[\r\n]/.test(text[bareLineEnd]) && !/[\r\n]/.test(text[end])) {
      emit(end, end, text.slice(bareLineEnd, newlineEnd(text, bareLineEnd)))
    }
    const crossed = text.lastIndexOf('\n', end - 1)
    if (end > at && crossed >= at) state.lineStart = crossed + 1
    copied = lexed = tokens.lastIndex = end
  }
  advanceHosts(text, lexed, text.length, state.hosts, state)
  emit(copied, text.length)
  return { text: parts.join(''), candidates, state }
}

function valueStructure(text, at, depth, allowArray) {
  privateKeyValue.lastIndex = at
  if (privateKeyValue.test(text)) return { end: privateKeyValue.lastIndex, reason: 'closed' }
  if (allowArray && text[at] === '[') {
    const end = arrayValueEnd(text, at, depth)
    return { end, reason: end === text.length && text[end - 1] !== ']' ? 'blocked' : 'closed' }
  }
  const end = quotedValueEnd(text, at, depth)
  if (end > at) {
    const first = text.slice(at, end).match(/^[\\]*(["'`])/)?.[1]
    let inner = at
    while (text[inner] === '\\') inner++
    inner++
    marker.lastIndex = inner
    if (marker.test(text) && /[\r\n]/.test(text[marker.lastIndex] ?? '')) return { end: text.length, reason: 'blocked' }
    return { end, reason: end === text.length && !closesQuote(text, end - 1, first, at) ? 'blocked' : 'closed', quoted: true }
  }
  return null
}
// === SHARED_CREDENTIAL_SCANNER_END ===

export { STORED_REDACTED }
const eventPartBoundary = new RegExp('(?<=\\[已隐藏\\])(?=' + markerBoundary.source + ')', 'g')

export function redactForStorage(text: string): string {
  return scanCredentials(text, { input: InputKind.field, output: OutputKind.storage }).text
}

export function maskLegacyStoredTail(text: string): string {
  // Old storage could clip the closing quote. Keep the original field boundary
  // and discard everything in the record following its first legacy marker.
  const legacy = /\[(?:已隐藏|redacted)\]/i.test(text) ? legacyValueStart.exec(text) : null
  return legacy ? text.slice(0, legacy.index + legacy[0].length) + STORED_REDACTED : text
}

export function decodeStoredText(text: string): string {
  return redactText(maskLegacyStoredTail(text))
}

export function redactText(text: string): string {
  return scanCredentials(text, { input: InputKind.field, output: OutputKind.display }).text
}

export function redactTextPreserveBasic(text: string): string {
  return scanCredentials(text, { input: InputKind.field, output: OutputKind.display, includeBasic: false }).text
}

export function scanReviewDocument(text: string, output: 'display' | 'storage', diagnostic = false) {
  return scanCredentials(text, { input: diagnostic ? InputKind.field : InputKind.review, output, diagnostic, retainBasic: true })
}

export function redactAssuranceField(text: string, output: 'display' | 'storage'): string {
  return scanCredentials(text, { input: InputKind.field, output, retainBasic: true }).text
}

// Keep the raw offsets until after lexing. A dropped diagnostic line still
// supplies every quote, escape, continuation and delimiter to the scanner.
const diagnosticLabel = /^[ \t]*(?:\[[a-z]+\]|[\w\u4e00-\u9fff-]+[:：])/i
const plainDiagnosticText = /^[\w\u4e00-\u9fff \t.,!?()/:：-]*$/
const diagnosticIntroducer = new RegExp(credentialKey.source + '|' +
  /Bearer|Basic|:\/\/|-----BEGIN|gh[pousr]_|github_pat_|ao_sup_|\b(?:sk-|AIza|AKIA)/.source, 'i')

function compactPlainDiagnosticLine(line: string): string | undefined {
  const label = diagnosticLabel.exec(line)?.[0] ?? ''
  const rest = line.slice(label.length)
  if (!plainDiagnosticText.test(rest) || diagnosticIntroducer.test(line)) return undefined

  // Keep the last word and its boundary for openers split between chunks,
  // including the hyphen and colon of a partial header name.
  const body = rest.trimEnd()
  if (!body) return label + ' '
  const start = Math.max(body.lastIndexOf(' '), body.lastIndexOf('\t')) + 1
  let word = body.slice(start)
  const lookbehind = 32
  if (word.length > lookbehind + 1) {
    const middle = word.slice(1, -lookbehind)
    const punctuation = /[.,!?()/]/.test(middle) ? '.' : ''
    word = word[0] + punctuation + word.slice(-lookbehind)
  }
  const indent = /^[ \t]/.test(rest) ? ' ' : ''
  const leading = start === 0 ? '' : body.slice(0, start).trim() ? indent + 'x ' : ' '
  return label + leading + word + (body.length < rest.length ? ' ' : '')
}

const urlPrefixSource = /\b[a-z][a-z0-9+.-]*(?::\\+u003a|:|\\+u003a)(?:\\+\/|\\+u002f|\/){2}/.source
const urlAuthorityBoundary = /[/?#\s"<>`]/
const urlAuthorityEscape = /^u(?!002f|003f|0023|0022|0020|0009|000a|000d|003c|003e|0060)[0-9a-f]{4}$/i
const partialUrlAuthorityEscape = /^u[0-9a-f]{0,3}$/i
const safeUrlDomainOrLoopback = /^(?:localhost|127\.0\.0\.1|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)$/i

function escapedByBackslash(text: string, at: number): boolean {
  let start = at
  while (text[start - 1] === '\\') start--
  return (at - start) % 2 === 1
}

function* scanDiagnosticUrlAuthorities(text: string) {
  const urls = new RegExp(urlPrefixSource, 'gi')
  let activeQuote: '"' | "'" | null = null
  let cursor = 0
  for (let match; (match = urls.exec(text));) {
    const start = match.index
    for (; cursor < start; cursor++) {
      const ch = text[cursor]
      if (ch === '"' && activeQuote !== "'") {
        if (!escapedByBackslash(text, cursor) && !backtickEscapes(text, cursor)) {
          activeQuote = activeQuote === '"' ? null : '"'
        }
      } else if (ch === "'" && activeQuote === "'") {
        if (text[cursor + 1] === "'") cursor++
        else activeQuote = null
      } else if (ch === "'" && activeQuote === null) {
        if (escapedByBackslash(text, cursor) || backtickEscapes(text, cursor)) continue
        // A short option can open a quoted argument without intervening whitespace.
        let before = cursor - 1
        while (/[A-Za-z0-9]/.test(text[before] ?? '')) before--
        if (before === cursor - 1 ||
            (text[before] === '-' && (before === 0 || /[\s;|&(]/.test(text[before - 1])))) {
          activeQuote = "'"
        }
      }
    }

    const prefixEnd = urls.lastIndex
    let end = prefixEnd
    let lastAt = -1
    let lastAtEnd = -1
    let hasPartialEscape = false
    while (end < text.length) {
      const ch = text[end]
      if (urlAuthorityBoundary.test(ch)) break
      if (ch === '@') {
        lastAt = end
        lastAtEnd = ++end
      } else if (ch === '\\') {
        // Nested JSON strings double the backslashes while preserving the escape code.
        let runEnd = end + 1
        while (text[runEnd] === '\\') runEnd++
        const escape = text.slice(runEnd, runEnd + 5)
        if (!urlAuthorityEscape.test(escape)) {
          hasPartialEscape = runEnd === text.length ||
            (runEnd + escape.length === text.length && partialUrlAuthorityEscape.test(escape))
          break
        }
        if (/^u0040$/i.test(escape)) {
          lastAt = end
          lastAtEnd = runEnd + escape.length
        }
        end = runEnd + escape.length
      } else if (ch === "'" && activeQuote === "'") {
        if (text[end + 1] !== "'") break
        end += 2
      } else {
        end++
      }
    }
    yield { start, end, prefix: match[0], authority: text.slice(prefixEnd, end), lastAt, lastAtEnd, hasPartialEscape }
    cursor = urls.lastIndex = end
  }
}

function isSafeUrlAuthority(rawAuthority: string): boolean {
  const normalized = rawAuthority.replace(/\\+u003a/gi, ':')
  if (/[\s/?#@\\]/.test(normalized)) return false
  const bracketed = normalized.startsWith('[')
  const match = (bracketed ? /^(\[[^\]]+\])(?::(\d+))?$/ : /^([^:]+)(?::(\d+))?$/).exec(normalized)
  if (!match || (!bracketed && !safeUrlDomainOrLoopback.test(match[1]))) return false
  if (match[2] !== undefined) {
    const port = Number(match[2])
    if (port < 1 || port > 65535) return false
  }
  try {
    const parsed = new URL('http://' + normalized)
    return parsed.username === '' && parsed.password === '' &&
      (!bracketed || (parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']'))) &&
      parsed.pathname === '/' && parsed.search === '' && parsed.hash === ''
  } catch {
    return false
  }
}

function redactDiagnosticUrlAuthorities(text: string, commit: boolean, eof: boolean, openQuoteOffset: number): string {
  const parts: string[] = []
  let lastIndex = 0
  for (const {start, end, prefix, authority, lastAt, lastAtEnd, hasPartialEscape} of scanDiagnosticUrlAuthorities(text)) {
    const inOpenQuote = start >= openQuoteOffset
    const unfinished = !commit && (end === text.length || hasPartialEscape)
    if (lastAt >= 0) {
      const userinfo = text.slice(start + prefix.length, lastAt)
      const host = text.slice(lastAtEnd, end)
      if (!inOpenQuote && !hasPartialEscape && isSafeUrlAuthority(host) &&
          (!unfinished || eof || userinfo === REDACTED)) {
        if (userinfo !== REDACTED) {
          parts.push(text.slice(lastIndex, start), prefix, REDACTED)
          lastIndex = lastAt
        }
        continue
      }
    } else {
      if (authority === REDACTED || (!authority && !hasPartialEscape)) continue
      const maskUnfinished = unfinished && (!eof || inOpenQuote || hasPartialEscape)
      if (!maskUnfinished && isSafeUrlAuthority(authority)) continue
    }
    parts.push(text.slice(lastIndex, start), prefix, REDACTED)
    if (inOpenQuote) return parts.join('')
    lastIndex = hasPartialEscape ? text.length : end
  }
  return parts.join('') + text.slice(lastIndex)
}

export function scanDiagnosticWindow(text: string, maxLine: number, commit = false, firstLineOversized = false, eof = false) {
  const oversized: {start: number; end: number}[] = []
  const breaks = /\r\n?|\n|$/g
  let lineStart = 0
  for (let next; (next = breaks.exec(text));) {
    if (next.index - lineStart > maxLine || (lineStart === 0 && firstLineOversized)) {
      oversized.push({ start: lineStart, end: breaks.lastIndex })
    }
    lineStart = breaks.lastIndex
    if (!next[0]) break
  }
  const pieces: {from: number; to: number; safe?: string}[] = []
  const {state} = scanCredentials(text, {
    input: InputKind.field, output: OutputKind.display, diagnostic: true,
    window: (_parts, _source, from, to, safe) => pieces.push({ from, to, safe }),
  })
  const plainTail = commit && state.lineStart === state.checkpoint &&
    !state.hosts.length && !state.code && !state.secret && !state.headerPending && !state.blocked &&
    (text.length - state.lineStart > maxLine || (firstLineOversized && state.lineStart === 0))
    ? compactPlainDiagnosticLine(text.slice(state.lineStart)) : undefined
  const compacted = plainTail !== undefined && plainTail.length <= maxLine ? plainTail : undefined
  let limit = commit ? state.checkpoint : text.length
  if (commit && limit > 0) {
    for (const {start, end, authority, hasPartialEscape} of scanDiagnosticUrlAuthorities(text.slice(0, limit))) {
      if (authority !== REDACTED && (end === limit || hasPartialEscape)) {
        limit = start
        break
      }
    }
  }
  const openQuote = state.hosts.find(h => (h.kind === '"' || h.kind === "'") && !h.apostrophe)
  let openQuoteResultOffset = Infinity
  let prevEndedCr = false
  let resultLength = 0
  const output: string[] = []
  const appendResult = (segment: string) => {
    if (!segment) return
    if (prevEndedCr && segment[0] === '\n') segment = segment.slice(1)
    prevEndedCr = segment.endsWith('\r')
    const normalized = segment.replace(/\r\n?/g, '\n')
    output.push(normalized)
    resultLength += normalized.length
  }
  const recordOpenQuote = (srcStart: number, srcEnd: number, rawSegment?: string) => {
    if (!openQuote || openQuoteResultOffset !== Infinity || openQuote.start >= srcEnd) return
    if (rawSegment === undefined || openQuote.start <= srcStart) {
      openQuoteResultOffset = resultLength
      return
    }
    const before = rawSegment.slice(0, openQuote.start - srcStart)
    const trimmed = prevEndedCr && before[0] === '\n' ? before.slice(1) : before
    openQuoteResultOffset = resultLength + trimmed.replace(/\r\n?/g, '\n').length
  }
  let overflow = 0
  for (const {from, to, safe} of pieces) {
    if (from > limit || (from === limit && commit)) break
    while (oversized[overflow]?.end <= from) overflow++
    if (safe !== undefined) {
      if (to <= limit && !(oversized[overflow]?.start <= from)) {
        recordOpenQuote(from, to)
        appendResult(safe)
      }
      continue
    }
    let cursor = from
    const end = Math.min(to, limit)
    for (let i = overflow; oversized[i]?.start < end; i++) {
      const line = oversized[i]
      if (line.start > cursor) {
        const segment = text.slice(cursor, line.start)
        recordOpenQuote(cursor, line.start, segment)
        appendResult(segment)
      }
      recordOpenQuote(Math.max(cursor, line.start), Math.min(end, line.end))
      cursor = Math.max(cursor, line.end)
    }
    if (cursor < end) {
      const segment = text.slice(cursor, end)
      recordOpenQuote(cursor, end, segment)
      appendResult(segment)
    }
  }
  const resultText = redactDiagnosticUrlAuthorities(output.join(''), commit, eof, openQuoteResultOffset)
  return {
    text: resultText,
    consumed: limit,
    oversized: compacted !== undefined || oversized.some(line => line.end <= limit),
    compacted,
  }
}

export function secretKey(key: string) {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  return /(?:authorization|cookies?|password|passwd|secrets?|credentials?|apikey|privatekey|token)$/.test(normalized)
}

function crop(text: string, limit: number): string {
  if (text.length <= limit) return text
  // The contract uses JS string lengths. Do not emit half of an emoji at the edge.
  const last = text.charCodeAt(limit - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit)
}

function preview(text: string, limit: number) {
  return crop(redactText(text), limit)
}

function object(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Snapshots come from the JSON service boundary. Clone on projection; never mutate caller data.
function safe(value: unknown, limit?: number): unknown {
  if (typeof value === 'string') return limit === undefined ? redactText(value) : preview(value, limit)
  if (Array.isArray(value)) return value.map(item => safe(item, limit))
  if (object(value)) {
    return Object.fromEntries(Object.entries(value)
      .filter(([key, item]) => item !== undefined && !secretKey(key) && redactText(key) === key)
      .map(([key, item]) => [key, safe(item, limit)]))
  }
  return value
}

function pick(input: unknown, fields: string, limit?: number): Record<string, unknown> {
  if (!object(input)) return {}
  return Object.fromEntries(fields.split(' ').filter(key => Object.hasOwn(input, key) && input[key] !== undefined)
    .map(key => [key, safe(input[key], limit)]))
}

function bound(n: number | undefined, fallback: number, min: number, max: number): number {
  return n !== undefined && Number.isSafeInteger(n) ? Math.max(min, Math.min(n, max)) : fallback
}

function withTextPreviews(input: Row, result: Record<string, unknown>, limit: number) {
  let hasFullDetail = false
  for (const field of longFields) {
    const text = input[field]
    if (typeof text === 'string') {
      result[field + 'Preview'] = preview(text, limit)
      result[field + 'Length'] = text.length
      hasFullDetail = true
    } else if (text === null) {
      result[field + 'Preview'] = null
      result[field + 'Length'] = null
    }
  }
  return { ...result, hasFullDetail }
}

function summarizeTask(task: Entity, latestRunId: string | undefined, limit: number): Entity & { hasFullDetail: boolean } {
  const result = pick(task, taskFields)
  if (task.latestRunId === undefined) result.latestRunId = latestRunId ?? null
  if (Array.isArray(task.workflow)) {
    result.workflow = task.workflow.map(step => object(step)
      ? { ...withTextPreviews(step, pick(step, stepFields), limit),
        ...(object(step.snapshot) ? { snapshot: pick(step.snapshot, 'head tree commit base revision') } : {}) }
      : safe(step, limit))
  }
  if (object(task.handoff)) {
    result.handoff = pick(task.handoff, 'status phase sourceRunId sourceTaskId targetRunId latestRunId sourceProfileId targetProfileId revision createdAt updatedAt')
  }
  return { ...withTextPreviews(task, result, limit), id: task.id }
}

function summarizeRun(run: Entity, limit: number): Entity & { hasFullDetail: boolean } {
  const result = pick(run, runFields)
  if (object(run.profile)) {
    result.profile = pick(run.profile, profileFields)
    if (run.profileId === undefined && typeof run.profile.id === 'string') result.profileId = safe(run.profile.id)
  } else if (run.profile === null) result.profile = null
  if (object(run.activity)) {
    result.activity = { ...pick(run.activity, 'at'),
      ...(typeof run.activity.message === 'string' ? { message: preview(run.activity.message, limit) } : {}) }
  }
  if (Array.isArray(run.nativeTeamTasks)) {
    result.nativeTeamTasks = run.nativeTeamTasks.map(task => pick(task, 'id title owner status revision dependencies deleted'))
  }
  return { ...withTextPreviews(run, result, limit), id: run.id }
}

function eventMessage(event: SnapshotEvent): string | undefined {
  if (typeof event.message === 'string') return redactText(event.message)
}

function summarizeEvent(event: SnapshotEvent, limit: number): SnapshotEvent & { messagePreview?: string; messageLength?: number } {
  const message = eventMessage(event)
  const messagePreview = message === undefined ? undefined : crop(message, limit)
  return { ...pick(event, 'at taskId runId type'), seq: event.seq,
    ...(messagePreview === undefined ? {} : { messagePreview, messageLength: typeof event.message === 'string' ? event.message.length : messagePreview.length,
      ...eventMessageParts(messagePreview, messagePreview !== message) }),
    ...(object(event.data) ? { data: { ...pick(event.data, eventDataFields, limit),
      ...pick(event.data, 'id requestId resolvedRequestId sessionId nativeTurnId'),
      ...(event.type === 'task.accepted' && event.data.historicalOnly === true ? { historicalOnly: true } : {}) } } : {}) }
}

function pendingRequests(snapshot: SnapshotProjectionInput): Row[] {
  const requests: Row[] = []
  const seen = new Set<string>()
  function add(raw: Row, run?: Entity) {
    const row = safe(raw) as Row
    const candidate = { ...row, ...(run ? { runId: run.id, taskId: run.taskId ?? row.taskId ?? null } : {}) }
    const requestId = row.requestId ?? row.id
    const runId = run?.id ?? row.runId
    // Request IDs are scoped to their Run. Never deduplicate two anonymous interactions.
    if (typeof runId === 'string' && (typeof requestId === 'string' || typeof requestId === 'number')) {
      const key = JSON.stringify([runId, String(requestId)])
      if (seen.has(key)) return
      seen.add(key)
    }
    requests.push(candidate)
  }
  const runs = new Map(snapshot.runs.map(run => [run.id, run]))
  for (const req of snapshot.pendingRequests ?? []) add(req, typeof req.runId === 'string' ? runs.get(req.runId) : undefined)
  for (const run of snapshot.runs) {
    if (Array.isArray(run.pendingRequests)) {
      for (const req of run.pendingRequests) if (object(req)) add(req, run)
    }
  }
  return requests
}

function orderedEvents(events: readonly SnapshotEvent[] = []): SnapshotEvent[] {
  // Core's recent list can include sparse older inbox events; gaps are checked for the
  // exact interval the caller needs, not for unrelated older history.
  return events.slice().sort((a, b) => a.seq - b.seq)
}

const safeThreadId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{4,120}$/i.test(value)
const safeHarnessId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(value)

function safeExternalSupervisor(value: unknown) {
  if (!object(value)) return null
  const threadId = safeThreadId(value.threadId) ? value.threadId : null
  const harness = safeHarnessId(value.harness) ? value.harness : null
  const updatedAt = typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
    ? value.updatedAt : null
  if (!threadId || !harness || !updatedAt) return null
  const explicit = typeof value.link === 'string' && /^(?:https?|dsh):\/\//i.test(value.link)
    && redactText(value.link) === value.link ? value.link : undefined
  const native = supervisorNativeEntry({
    sessionId: threadId,
    profile: { adapter: harness },
    ...(harness !== 'codex' && harness !== 'opencodex' && explicit ? { nativeLink: explicit } : {}),
  })
  const link = typeof native?.link === 'string' && /^(?:codex|https?|dsh):\/\//i.test(native.link)
    ? redactText(native.link) : null
  return { harness, threadId, updatedAt, link }
}

function safeConcurrentNotice(value: unknown) {
  if (!object(value)) return null
  const previousThreadId = safeThreadId(value.previousThreadId) ? value.previousThreadId : null
  const currentThreadId = safeThreadId(value.currentThreadId) ? value.currentThreadId : null
  const at = typeof value.at === 'string' && Number.isFinite(Date.parse(value.at)) ? value.at : null
  if (!previousThreadId || !currentThreadId || !at) return null
  const harness = safeHarnessId(value.harness) ? value.harness : 'codex'
  const windowMs = typeof value.windowMs === 'number' && Number.isSafeInteger(value.windowMs) && value.windowMs > 0
    ? value.windowMs : 600_000
  const message = typeof value.message === 'string' ? redactText(value.message) : ''
  return {
    active: value.active !== false,
    harness,
    previousThreadId,
    currentThreadId,
    at,
    windowMs,
    message,
  }
}

function summarizeSupervisor(full: SnapshotProjectionInput) {
  const raw = Object.hasOwn(full, 'supervisor') ? full.supervisor : full.project?.supervisor
  if (raw == null) return null
  if (!object(raw)) return safe(raw)
  const base = safe(raw) as Record<string, unknown>
  if (Object.hasOwn(raw, 'lastExternalSupervisor')) {
    base.lastExternalSupervisor = safeExternalSupervisor(raw.lastExternalSupervisor)
  }
  if (Object.hasOwn(raw, 'concurrentNotice')) {
    base.concurrentNotice = safeConcurrentNotice(raw.concurrentNotice)
  }
  return base
}

function projector(full: SnapshotProjectionInput, options: SnapshotSummaryOptions) {
  const events = orderedEvents(full.events)
  const maxSeq = events.at(-1)?.seq ?? 0
  const highWaterSeq = full.highWaterSeq ?? maxSeq
  if (!Number.isSafeInteger(highWaterSeq) || highWaterSeq < 0 || highWaterSeq < maxSeq) throw RangeError('Invalid snapshot highWaterSeq')
  if (full.epoch !== undefined && options.epoch !== undefined && full.epoch !== options.epoch) throw Error('Conflicting snapshot epoch')
  // Legacy Core.snapshot() has no epoch. Show the data, but never resume such a cursor.
  const epoch = full.epoch ?? options.epoch ?? null
  if (epoch !== null && (typeof epoch !== 'string' || epoch.length === 0)) throw Error('Invalid snapshot epoch')
  const limit = bound(options.previewLimit, PREVIEW_LIMIT, 1, PREVIEW_LIMIT)
  const recentLimit = bound(options.recentEventLimit, DEFAULT_RECENT, 0, MAX_RECENT)
  const requests = pendingRequests(full)
  const latest = new Map<string, string>()
  // Existing Core.runs() returns newest first, regardless of timestamp precision.
  for (const run of full.runs) if (typeof run.taskId === 'string' && !latest.has(run.taskId)) latest.set(run.taskId, run.id)
  const overview = pick(full, overviewFields)
  const plan = full.milestones
  if (object(plan) && object(plan.ownership) &&
      !['managed','managed_sections','readonly_display','copy_to_managed'].includes(String(plan.ownership.status))) {
    overview.milestones = {ownership: pick(plan.ownership, 'status message')}
  }
  const summary = {
    version: SNAPSHOT_SUMMARY_VERSION, epoch, highWaterSeq,
    meta: {
      ...overview,
      ...(Array.isArray(full.profiles) ? { profiles: full.profiles.map(p => pick(p, profileFields)) } : {}),
      ...(Array.isArray(full.modules) ? { modules: full.modules.map(m => object(m)
        ? withTextPreviews(m, pick(m, 'id title kind core editable enabled state status description profileId trigger revision'), limit) : {}) } : {}),
      ...(Array.isArray(full.plugins) ? { plugins: full.plugins.map(p => pick(p, 'id title available enabled message version capabilities diagnostics')) } : {}),
      project: pick(full.project, projectFields),
      supervisor: summarizeSupervisor(full),
      watchdog: safe(full.watchdog ?? null),
    },
    counts: safe(full.counts ?? { tasks: full.tasks.length, runs: full.runs.length, pendingRequests: requests.length }),
    pendingRequests: requests,
    tasks: full.tasks.map(task => summarizeTask(task, latest.get(task.id), limit)),
    runs: full.runs.map(run => summarizeRun(run, limit)),
    recentEvents: (recentLimit === 0 ? [] : events.slice(-recentLimit)).map(event => summarizeEvent(event, limit)),
  }
  return { summary, events, limit }
}

type InternalSummary = ReturnType<typeof projector>['summary']
type SummaryMeta = InternalSummary['meta'] & { readonly compactHistory?: boolean }
type SummaryEnvelope = Omit<InternalSummary, 'meta'>
export type SnapshotSummary = SummaryEnvelope & SummaryMeta

export function buildSnapshotSummary(fullSnapshot: SnapshotProjectionInput, options: SnapshotSummaryOptions = {}): SnapshotSummary {
  const { summary } = projector(fullSnapshot, options)
  return flatten(summary)
}

// Only project already-redacted rows. Core budgets each candidate with its cursor.
export function* snapshotWireViews(summary: SnapshotSummary): Generator<SnapshotSummary> {
  yield summary
  const quiet = { ...summary, recentEvents: [] }
  if (summary.recentEvents.length) yield quiet

  const protectedTasks = new Set(summary.pendingRequests.map(req => req.taskId))
  const protectedRuns = new Set(summary.pendingRequests.map(req => req.runId))
  const active = new Set(['starting','running','waiting_input','waiting_user','waiting','queued','stopping'])
  for (const run of summary.runs) {
    if (run.live || active.has(String(run.status)) || protectedRuns.has(run.id)) {
      protectedRuns.add(run.id)
      protectedTasks.add(run.taskId)
    }
  }
  const history = new Set(summary.tasks.filter(task =>
    (task.status === 'done' || task.status === 'cancelled') && !protectedTasks.has(task.id)).map(task => task.id))
  function strip<T extends Row>(row: T): T {
    const copy: Record<string, unknown> = { ...row }
    for (const field of longFields) delete copy[field + 'Preview']
    return copy as T
  }
  const tasks = summary.tasks.map(task => history.has(task.id) ? {
    ...strip(task), ...(Array.isArray(task.workflow) ? {
      workflow: task.workflow.map(step => object(step) ? strip(step) : step),
    } : {}),
  } : task)
  const runs = summary.runs.map(run => history.has(String(run.taskId)) ? strip(run) : run)
  yield { ...quiet, tasks, runs }

  const latest = new Set(summary.tasks.map(task => task.latestRunId))
  const profiles = new Map(summary.profiles?.map(profile => [profile.id, profile]))
  const display = 'id name adapter model effort permissionMode'
  function compactRun(run: typeof runs[number], minimal: boolean) {
    if (!history.has(String(run.taskId))) return run
    const profile = object(run.profile) ? run.profile : undefined
    const current = profiles.get(run.profileId)
    // Inspector checks run.profile.permissionMode directly. Preserve historical
    // read-only badges and any display fields that differ from today's profile.
    const reuse = profile && profile.permissionMode !== 'read-only' && current &&
      display.split(' ').every(key => profile[key] === current[key])
    const fields = 'taskId status profileId startedAt updatedAt live reportedModel adapter isolation sessionId'
    const kept = pick(run, minimal ? fields : fields + ' cwd branch base')
    return { ...Object.fromEntries(Object.entries(kept).filter(([, value]) => value != null)),
      // Workbench requires exact equality with task detail, including explicit nulls.
      ...pick(run, 'target commitHash updatedAt status'),
      id: run.id, hasFullDetail: run.hasFullDetail,
      ...(profile && !reuse ? { profile: pick(profile, display) } : {}) }
  }
  const retained = runs.filter(run => latest.has(run.id) || protectedRuns.has(run.id))
  yield { ...quiet, tasks, runs: retained.map(run => compactRun(run, false)) }

  // Workflow history and paths remain available through task detail.
  yield { ...quiet, compactHistory: true, runs: retained.map(run => compactRun(run, true)),
    tasks: tasks.map(task => history.has(task.id) ? {
      ...pick(task, 'title status kind parentId revision profileId updatedAt latestRunId priority sourceTaskId dependencies'),
      id: task.id, hasFullDetail: task.hasFullDetail,
    } : task) }
}

function flatten({ meta, ...envelope }: InternalSummary): SnapshotSummary {
  return { ...meta, ...envelope }
}

function extractMeta(summary: SnapshotSummary): SummaryMeta {
  const { version, epoch, highWaterSeq, counts, pendingRequests, tasks, runs, recentEvents, ...meta } = summary
  return meta
}

// Digest what the client actually displays, not only SQL revision. Cost, live progress,
// run links and requests can change without a task revision or a new event.
function fingerprint(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item) => object(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return createHash('sha256').update(canonical).digest('base64url')
}

type Fingerprints = Readonly<Record<string, string>>
export interface SnapshotCursor {
  epoch: string
  seq: number
  taskRevisions?: Readonly<Record<string, number>>
  runFingerprints?: Fingerprints
  taskFingerprints?: Fingerprints
  taskOrder?: readonly string[]
  runOrder?: readonly string[]
  metaFingerprint?: string
  countsFingerprint?: string
  requestsFingerprint?: string
  recentEventOrder?: readonly number[]
  recentEventFingerprints?: Fingerprints
}

/** Clients keep one cursor per window/view. No server-side session memory is needed. */
export function snapshotCursor(summary: SnapshotSummary): SnapshotCursor | undefined {
  if (summary.epoch === null) return undefined
  return {
    epoch: summary.epoch, seq: summary.highWaterSeq,
    taskRevisions: Object.fromEntries(summary.tasks.flatMap(row => typeof row.revision === 'number' ? [[row.id, row.revision]] : [])),
    taskFingerprints: Object.fromEntries(summary.tasks.map(row => [row.id, fingerprint(row)])),
    runFingerprints: Object.fromEntries(summary.runs.map(row => [row.id, fingerprint(row)])),
    taskOrder: summary.tasks.map(row => row.id),
    runOrder: summary.runs.map(row => row.id),
    metaFingerprint: fingerprint(extractMeta(summary)),
    countsFingerprint: fingerprint(summary.counts),
    requestsFingerprint: fingerprint(summary.pendingRequests),
    recentEventOrder: summary.recentEvents.map(event => event.seq),
    recentEventFingerprints: Object.fromEntries(summary.recentEvents.map(event => [event.seq, fingerprint(event)])),
  }
}

type RebuildReason = 'initial' | 'epoch_mismatch' | 'cursor_ahead' | 'cursor_gap'
type Rebuild = { mode: 'full_rebuild'; reason: RebuildReason; summary: SnapshotSummary;
  highWaterSeq: number; epoch: string | null }
type DeltaHeader = { mode: 'delta'; fromSeq: number; highWaterSeq: number; epoch: string }
type DeltaChanges = DeltaHeader & {
  unchanged: false
  changedTasks: SummaryEnvelope['tasks']
  removedTaskIds: string[]
  changedRuns: SummaryEnvelope['runs']
  removedRunIds: string[]
  newEvents: SummaryEnvelope['recentEvents']
  pendingRequests: Row[]
  counts: SnapshotSummary['counts']
  taskOrder?: string[]
  runOrder?: string[]
  meta?: SummaryMeta
  recentEventOrder?: number[]
  changedRecentEvents?: SummaryEnvelope['recentEvents']
}
export type SnapshotDelta = Rebuild | (DeltaHeader & { unchanged: true }) | DeltaChanges

function sameOrder<T>(current: readonly T[], prior: readonly T[] | undefined) {
  return prior !== undefined && current.length === prior.length && current.every((key, i) => key === prior[i])
}

function sameFingerprint(values: Fingerprints | undefined, key: string, row: unknown) {
  return values !== undefined && Object.hasOwn(values, key) && values[key] === fingerprint(row)
}

function entityChanges<T extends Entity>(rows: readonly T[], fingerprints: Fingerprints | undefined,
  priorOrder: readonly string[] | undefined, legacyKeys?: readonly string[]) {
  const order = rows.map(row => row.id)
  const known = new Set(order)
  return {
    changed: rows.filter(row => !sameFingerprint(fingerprints, row.id, row)),
    removed: (priorOrder ?? (fingerprints ? Object.keys(fingerprints) : legacyKeys) ?? []).filter(id => !known.has(id)),
    order: sameOrder(order, priorOrder) ? undefined : order,
  }
}

export function buildSnapshotDelta(fullSnapshot: SnapshotProjectionInput, cursor?: SnapshotCursor | null,
  options: SnapshotSummaryOptions = {}): SnapshotDelta {
  const { summary, events, limit } = projector(fullSnapshot, options)
  return deltaFromWireView(flatten(summary), events, fullSnapshot.earliestAvailableSeq, limit, cursor)
}

export function deltaFromWireView(summary: SnapshotSummary, events: readonly SnapshotEvent[],
  earliestAvailableSeq: number | undefined, limit: number, cursor?: SnapshotCursor | null): SnapshotDelta {
  const { highWaterSeq, epoch } = summary
  const meta = extractMeta(summary)
  const rebuild = (reason: RebuildReason): Rebuild => ({
    mode: 'full_rebuild', reason, highWaterSeq, epoch, summary,
  })
  if (!cursor) return rebuild('initial')
  if (epoch === null || cursor.epoch !== epoch) return rebuild('epoch_mismatch')
  const fromSeq = cursor.seq
  if (fromSeq > highWaterSeq) return rebuild('cursor_ahead')
  if (!Number.isSafeInteger(fromSeq) || fromSeq < 0) return rebuild('cursor_gap')

  const newer = events.filter(event => event.seq > fromSeq)
  if (fromSeq < highWaterSeq && (earliestAvailableSeq ?? 0) > fromSeq + 1) return rebuild('cursor_gap')
  let expected = fromSeq
  for (const event of newer) if (event.seq !== ++expected) return rebuild('cursor_gap')
  if (expected !== highWaterSeq) return rebuild('cursor_gap')

  const tasks = entityChanges(summary.tasks, cursor.taskFingerprints, cursor.taskOrder,
    cursor.taskRevisions && Object.keys(cursor.taskRevisions))
  const runs = entityChanges(summary.runs, cursor.runFingerprints, cursor.runOrder)
  const metaChanged = cursor.metaFingerprint !== fingerprint(meta)
  const countsChanged = cursor.countsFingerprint !== fingerprint(summary.counts)
  const requestsChanged = cursor.requestsFingerprint !== fingerprint(summary.pendingRequests)
  const eventOrder = summary.recentEvents.map(event => event.seq)
  const eventOrderChanged = !sameOrder(eventOrder, cursor.recentEventOrder)
  const changedOldEvents = summary.recentEvents.filter(event => event.seq <= fromSeq
    && !sameFingerprint(cursor.recentEventFingerprints, String(event.seq), event))
  const header: DeltaHeader = { mode: 'delta', fromSeq, highWaterSeq, epoch }
  if (fromSeq === highWaterSeq && !tasks.changed.length && !runs.changed.length && !tasks.order && !runs.order
    && !metaChanged && !countsChanged && !requestsChanged && !eventOrderChanged && !changedOldEvents.length) {
    return { ...header, unchanged: true }
  }

  const recentBySeq = new Map(summary.recentEvents.map(event => [event.seq, event]))
  return {
    ...header, unchanged: false,
    changedTasks: tasks.changed, removedTaskIds: tasks.removed,
    changedRuns: runs.changed, removedRunIds: runs.removed,
    newEvents: newer.map(event => recentBySeq.get(event.seq) ?? summarizeEvent(event, limit)),
    pendingRequests: summary.pendingRequests, counts: summary.counts,
    ...(tasks.order ? { taskOrder: tasks.order } : {}),
    ...(runs.order ? { runOrder: runs.order } : {}),
    ...(metaChanged ? { meta } : {}),
    ...(eventOrderChanged ? { recentEventOrder: eventOrder } : {}),
    ...(changedOldEvents.length ? { changedRecentEvents: changedOldEvents } : {}),
  }
}

function applyRows<T extends Entity>(current: readonly T[], changed: readonly T[], removed: readonly string[],
  order: readonly string[] | undefined): T[] {
  const rows = new Map(current.map(row => [row.id, row]))
  for (const id of removed) rows.delete(id)
  for (const row of changed) rows.set(row.id, row)
  return order ? order.map(id => {
    const row = rows.get(id)
    if (!row) throw Error('Missing snapshot delta entity: rebuild required')
    return row
  }) : [...rows.values()]
}

/** Apply in polling order to the exact view that provided the request cursor. */
export function applySnapshotDelta(current: SnapshotSummary | null | undefined, delta: SnapshotDelta): SnapshotSummary {
  if (delta.mode === 'full_rebuild') return delta.summary
  if (!current || current.version !== SNAPSHOT_SUMMARY_VERSION || current.epoch !== delta.epoch
    || current.highWaterSeq !== delta.fromSeq) throw Error('Snapshot delta does not match this view: rebuild required')
  if (delta.unchanged) return current
  const eventOrder = delta.recentEventOrder ?? current.recentEvents.map(event => event.seq)
  const events = new Map([...current.recentEvents, ...delta.newEvents, ...(delta.changedRecentEvents ?? [])].map(event => [event.seq, event]))
  return flatten({
    meta: delta.meta ?? extractMeta(current),
    version: SNAPSHOT_SUMMARY_VERSION, epoch: delta.epoch, highWaterSeq: delta.highWaterSeq,
    counts: delta.counts, pendingRequests: delta.pendingRequests,
    tasks: applyRows(current.tasks, delta.changedTasks, delta.removedTaskIds, delta.taskOrder),
    runs: applyRows(current.runs, delta.changedRuns, delta.removedRunIds, delta.runOrder),
    recentEvents: eventOrder.map(seq => {
      const event = events.get(seq)
      if (!event) throw Error('Missing snapshot delta event: rebuild required')
      return event
    }),
  })
}

export interface EventPageOptions {
  beforeSeq?: number
  afterSeq?: number
  taskId?: string
  runId?: string
  limit?: number
}

// Mirrors the workbench timeline filter. Other usage, quota and activity stay visible.
export const ROUTINE_TIMELINE_TICKS = [
  ['quota', 'Codex rate limit update'],
  ['usage', 'Codex token usage'],
] as const

// Budget the JSON value, leaving room for the service's JSONL framing.
const EVENT_DETAIL_WIRE_LIMIT = 1024 * 1024 - 256

export interface EventPageCounts {
  /** All retained events in the requested task/Run scope, before cursor and page limits. */
  totalCount: number | null
  /** Same scope and snapshot, excluding ROUTINE_TIMELINE_TICKS. */
  visibleTotalCount: number | null
}

type EventPage = EventPageCounts & {
  items: SnapshotEvent[]
  hasMore: boolean
  nextBeforeSeq: number | null
  nextAfterSeq: number | null
}

const unknownCounts: EventPageCounts = { totalCount: null, visibleTotalCount: null }
const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')

export function eventPageLimit(limit: number | undefined) {
  return bound(limit, DEFAULT_RECENT, 1, MAX_RECENT)
}

function eventMessageParts(message: string, cropped = false) {
  // The existing IPC cleaner can shorten a balanced suffix on the whole field.
  // Split only sanitized text for transport. The workbench scans the rejoined message.
  const parts = message.split(eventPartBoundary)
  if (cropped && parts.length > 1) return { messageParts: parts }
  return parts.slice(1).some(part => /["']/.test(part)) ? { messageParts: parts } : {}
}

function compactEvent(event: SnapshotEvent, clean: SnapshotEvent, maxBytes: number): SnapshotEvent {
  const data: Record<string, string | number> = {}
  let identityOmitted = event[eventIdentityRedacted] === true
  if (object(clean.data) && object(event.data)) {
    for (const key of eventIdentityFields) {
      const original = event.data[key]
      if (typeof original !== 'string' && typeof original !== 'number') continue
      if (clean.data[key] === original) data[key] = original
      else identityOmitted = true
    }
  }
  // Even when oversized request identities must be dropped, never turn a historical receipt into a success.
  const receipt = event.type === 'task.accepted' && object(clean.data) && clean.data.historicalOnly === true
    ? { historicalOnly: true } : {}
  const minimal = { seq: event.seq, data: receipt, truncated: true }
  let summary: SnapshotEvent = { ...minimal, data: { ...data, ...receipt } }
  if (identityOmitted || (Object.keys(data).length > 0 && wireBytes(summary) > maxBytes)) {
    // Keep the identity fields together: older clients fall back from requestId to id.
    summary = { ...minimal, identityOmitted: true }
  }
  if (clean.taskId === event.taskId && clean.runId === event.runId) {
    const scoped = { ...summary, ...pick(clean, 'taskId runId') }
    if (wireBytes(scoped) <= maxBytes) summary = scoped
  }
  for (const [key, value] of Object.entries(pick(clean, 'type at'))) {
    const withContext = { ...summary, [key]: value }
    if (wireBytes(withContext) <= maxBytes) summary = withContext
  }
  const message = typeof clean.message === 'string' ? crop(clean.message, PREVIEW_LIMIT) : ''
  const withMessage = { ...summary, message, ...eventMessageParts(message, true) }
  if (wireBytes(withMessage) <= maxBytes) return withMessage
  const plainMessage = { ...summary, message }
  if (wireBytes(plainMessage) <= maxBytes) return plainMessage
  return summary
}

/** Read candidates in cursor order, including a lookahead when there are more rows.
 * Keep the returned page in ascending display order in both directions. */
export function buildEventPage(candidates: Iterable<SnapshotEvent>, options: EventPageOptions,
  counts: EventPageCounts, maxBytes = EVENT_DETAIL_WIRE_LIMIT): EventPage {
  const limit = eventPageLimit(options.limit)
  const page: EventPage = {
    items: [], hasMore: false, nextBeforeSeq: null, nextAfterSeq: null, ...counts,
  }
  if (wireBytes(page) > maxBytes) throw Error('事件分页超过单次响应大小限制')
  const forward = options.afterSeq !== undefined
  let itemsBytes = 0
  const iterator = candidates[Symbol.iterator]()
  try {
    let current = iterator.next()
    while (!current.done) {
      const event = current.value
      current = iterator.next()
      const firstSeq = page.items[0]?.seq ?? event.seq
      const nextBeforeSeq = forward ? firstSeq : event.seq
      const nextAfterSeq = forward ? event.seq : firstSeq
      const hasMore = !current.done
      const headerBytes = wireBytes({ ...page, items: [], nextBeforeSeq, nextAfterSeq, hasMore })
      const separatorBytes = page.items.length ? 1 : 0
      const remaining = maxBytes - headerBytes - itemsBytes - separatorBytes
      const { message: _message, messageParts: _messageParts, ...fields } = event
      const message = eventMessage(event)
      let item = safe(fields) as SnapshotEvent
      if (message !== undefined) item = { ...item, message, ...eventMessageParts(message) }
      let size = wireBytes(item)
      if (size > remaining) {
        if (page.items.length) break
        // The first row must advance the cursor even if only its safe summary fits.
        item = compactEvent(event, item, remaining)
        size = wireBytes(item)
        if (size > remaining) throw Error('事件分页超过单次响应大小限制')
      }
      page.items.push(item)
      itemsBytes += size + separatorBytes
      Object.assign(page, { hasMore, nextBeforeSeq, nextAfterSeq })
      if (page.items.length === limit) break
    }
  } finally {
    iterator.return?.()
  }
  if (!forward) page.items.reverse()
  return page
}

/** Exclusive cursors. A supplied array can be a truncated history, so its totals are unknown. */
export function selectEventPage(events: readonly SnapshotEvent[], options: EventPageOptions = {},
  maxBytes = EVENT_DETAIL_WIRE_LIMIT) {
  const matching = orderedEvents(events).filter(event => (
    (options.beforeSeq === undefined || event.seq < options.beforeSeq)
    && (options.afterSeq === undefined || event.seq > options.afterSeq)
    && (options.taskId === undefined || event.taskId === options.taskId)
    && (options.runId === undefined || event.runId === options.runId)
  ))
  if (options.afterSeq === undefined) matching.reverse()
  return buildEventPage(matching, options, unknownCounts, maxBytes)
}

export function buildTaskDetail(task: Entity, runs: readonly Entity[], readPage: (maxBytes: number) => EventPage) {
  const detail = { task: safe(task) as Entity, runs: runs.map(run => safe(run) as Entity) }
  const maxBytes = EVENT_DETAIL_WIRE_LIMIT - wireBytes(detail) - wireBytes('events') - 2
  if (maxBytes < 0) throw Error('工单及运行详情超过单次响应大小限制')
  return { ...detail, events: readPage(maxBytes) }
}

/** Only the requested task and its Runs. Full available detail text is redacted before serialization. */
export function selectTaskDetail(fullSnapshot: SnapshotProjectionInput, taskId: string,
  options: Omit<EventPageOptions, 'taskId'> = {}) {
  const task = fullSnapshot.tasks.find(task => task.id === taskId)
  if (!task) return null
  const runs = fullSnapshot.runs.filter(run => run.taskId === taskId)
  const ids = new Set(runs.map(run => run.id))
  const related = (fullSnapshot.events ?? []).filter(event => event.taskId === taskId
    || (event.taskId == null && event.runId != null && ids.has(event.runId)))
  return buildTaskDetail(task, runs, maxBytes => selectEventPage(related, options, maxBytes))
}
